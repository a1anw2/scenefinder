/** LanceDB integration for embedded vector storage and retrieval */
import * as lancedb from '@lancedb/lancedb';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    parseImageFileName,
    videoKeysMatchingSlug,
} from '../image-name.js';
import { config } from '../config/index.js';

const STATUS_TABLE = 'ingest_status';
const FAILED_TABLE = 'failed_frames';

export interface CompletionMarker {
    videoPath: string;
    fileSize: number;
    fileMtimeMs: number;
    markedAt: string;
    /** ffprobe duration recorded when the movie finished, null when unknown. */
    durationSeconds: number | null;
}

export class LanceDBClient {
    private connection: lancedb.Connection | null = null;
    private table: lancedb.Table | null = null;
    private statusTable: lancedb.Table | null = null;
    private failedTable: lancedb.Table | null = null;

    /**
     * Open (or create, seeded with one typed row then emptied) a small metadata table. The seed
     * exists so the schema is inferred from real data: an empty-schema createTable leaves a
     * dataset that cannot be queried until rows are added.
     */
    private async ensureTable(
        name: string,
        seed: Record<string, string | number>,
    ): Promise<lancedb.Table> {
        if (!this.connection) {
            throw new Error('LanceDB connection not initialized');
        }
        const names = await this.connection.tableNames();
        if (!names.includes(name)) {
            try {
                const table = await this.connection.createTable(name, [seed]);
                const key = Object.keys(seed)[0];
                const value = String(seed[key]).replace(/'/g, "''");
                await table.delete(`${key} = '${value}'`);
                return table;
            } catch {
                // Another process may have created the table concurrently; fall back.
            }
        }
        return this.connection.openTable(name);
    }

    constructor() {
        if (!config.lancedb.path) {
            throw new Error('LanceDB requires a local path for embedded mode');
        }
    }

    async init() {
        const dbPath = this.getDbPath();
        this.connection = await lancedb.connect(dbPath);
        const tableNames = await this.connection.tableNames();
        if (!tableNames.includes(config.lancedb.tableName)) {
            try {
                // Create the table seeded with one typed row so the schema (including the vector
                // field) is inferred from real data, then delete the seed. An empty-schema
                // createTable leaves a dataset that cannot be queried until rows are added.
                this.table = await this.connection.createTable(config.lancedb.tableName, [{
                    id: '__seed__',
                    vector: new Float32Array(config.embedding.dimensions),
                    description: '',
                    video_path: '',
                    start_seconds: 0,
                    end_seconds: 0,
                    offset_seconds: 0,
                }]);
                await this.table.delete("id = '__seed__'");
            }
            catch {
                // Another process may have created the table concurrently; fall back.
                this.table = await this.connection.openTable(config.lancedb.tableName);
            }
        }
        else {
            this.table = await this.connection.openTable(config.lancedb.tableName);
            const schema = await this.table.schema();
            const fields = schema.fields.map((f) => f.name);
            if (!fields.includes('start_seconds') || !fields.includes('end_seconds')) {
                throw new Error(
                    `LanceDB table "${config.lancedb.tableName}" has an outdated schema (no start_seconds/end_seconds). ` +
                    `Delete ${dbPath} and re-index to rebuild it with scene segments.`,
                );
            }
        }

        // Separate table recording videos whose ingestion finished cleanly, so a later pass can
        // skip them without re-reading the whole table (and without re-sending credits frames to
        // the vision model). Kept apart from the scenes table so per-movie scene writes never
        // touch the marker.
        this.statusTable = await this.ensureTable(STATUS_TABLE, {
            video_path: '__seed__',
            file_size: 0,
            file_mtime_ms: 0,
            marked_at: '',
            duration_seconds: 0,
        });
        // Tables created before durations were recorded lack the column: add it in place so
        // existing markers stay valid (their duration reads as unknown).
        const statusFields = (await this.statusTable.schema()).fields.map(
            (f) => f.name,
        );
        if (!statusFields.includes('duration_seconds')) {
            await this.statusTable.addColumns([
                { name: 'duration_seconds', valueSql: 'CAST(0 AS DOUBLE)' },
            ]);
        }
        // Table of frame offsets that failed during ingestion (e.g. an LM Studio outage), so a
        // later pass retries exactly those frames instead of resuming past them and leaving a
        // permanent hole in the movie.
        this.failedTable = await this.ensureTable(FAILED_TABLE, {
            video_path: '__seed__',
            offset_seconds: 0,
        });
        await this.ensureVectorIndex();
    }

    /**
     * Build an IVF-PQ index on `vector` when the table has rows but no vector index yet. Skipped on
     * an empty table until the first optimize/startup after data exists.
     */
    private async ensureVectorIndex(): Promise<void> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const indices = await this.table.listIndices();
        if (indices.some((index) => index.name === 'vector_idx')) {
            return;
        }
        const count = await this.table.countRows();
        if (count === 0) {
            return;
        }
        console.log(
            `Building vector index on "${config.lancedb.tableName}" (${count} rows; first startup may take a while)...`,
        );
        await this.table.createIndex('vector');
        console.log('Vector index ready.');
    }

    /**
     * Reopen the status and failed-frame tables so rows written by another process (e.g. the
     * indexer while the server is answering searches) become visible.
     */
    async refreshStatusTable(): Promise<void> {
        if (!this.connection) {
            throw new Error('LanceDB connection not initialized');
        }
        this.statusTable = await this.connection.openTable(STATUS_TABLE);
        this.failedTable = await this.connection.openTable(FAILED_TABLE);
    }

    /**
     * Reopen the table so reads see rows written by another process (e.g. the indexer) after this
     * client was initialized. A LanceDB table handle is a snapshot: writes committed by a different
     * process are invisible to an already-open handle until it is reopened. Cheap — reads the
     * dataset manifest, not the row data.
     */
    async refreshTable(): Promise<void> {
        if (!this.connection) {
            throw new Error('LanceDB connection not initialized');
        }
        this.table = await this.connection.openTable(config.lancedb.tableName);
    }

    /**
     * Insert a batch of scene segments in a single write, producing one Lance fragment/version
     * instead of one per row. offset_seconds is stored as the segment start: the frame the
     * description was captured from, used for seeking and thumbnails.
     */
    async upsertScenes(rows: Array<{ description: string; videoPath: string; startSeconds: number; endSeconds: number; embedding: number[] }>) {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        if (rows.length === 0) {
            return [];
        }
        const records = rows.map((row) => ({
            id: `scene_${crypto.randomUUID()}`,
            vector: new Float32Array(row.embedding),
            description: row.description,
            video_path: row.videoPath,
            start_seconds: row.startSeconds,
            end_seconds: row.endSeconds,
            offset_seconds: row.startSeconds,
        }));
        await this.table.add(records);
        return records.map((record) => record.id);
    }

    async searchScenes(query: string, embedding: number[], limit = 5, offset = 0) {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const vector = new Float32Array(embedding);
        const results = await this.table.search(vector).limit(limit).offset(offset).toArray();
        return results;
    }

    /**
     * Vector search with same-video dedup: over-fetches a candidate pool, then drops hits from a
     * video whose segment starts within `windowSeconds` of a kept (better-ranked) hit. Segments
     * never overlap, so comparing starts is enough. With windowSeconds <= 0 this is a plain
     * search. An optional `videoPath` restricts the search to one movie via a LanceDB prefilter.
     *
     * Paging note: the query always starts at raw row 0 and dedup runs over the whole window,
     * then `offset`/`limit` select from the *deduped* list. Passing offset straight to the raw
     * query would double-apply it (skipping rows), and counting raw rows for `nextOffset` would
     * repeat hits already merged into earlier pages.
     */
    async searchScenesDeduped(embedding: number[], limit = 5, offset = 0, windowSeconds: number = config.search.dedupWindowSeconds, videoPath?: string): Promise<{ results: Array<Record<string, unknown>>; hasMore: boolean; collapsedCount: number }> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        if (windowSeconds <= 0) {
            const rows = await this.searchScenesFiltered(embedding, offset + limit + 1, 0, videoPath);
            return {
                results: rows.slice(offset, offset + limit),
                hasMore: rows.length > offset + limit,
                collapsedCount: 0,
            };
        }
        // Over-fetch so that collapsing near-duplicates still leaves enough distinct scenes to
        // cover the requested page. The window reaches past offset + limit by the dedup factor;
        // capped so a huge limit can't blow up the query.
        const window = Math.min(Math.max((offset + limit) * 8, offset + limit + 50), 2000);
        const rows = await this.searchScenesFiltered(embedding, window, 0, videoPath);
        const kept: Array<Record<string, unknown>> = [];
        // How many dropped rows collapsed into each kept hit. collapsedCount then reports only
        // the duplicates that hid hits from the page actually returned, instead of every
        // duplicate anywhere in the (up to 8x) over-fetch window.
        const collapsedInto = new Map<number, number>();
        for (const row of rows) {
            const video = row.video_path as string;
            const offsetSeconds = row.offset_seconds as number;
            let target = -1;
            for (let j = 0; j < kept.length; j++) {
                const k = kept[j];
                if (k.video_path === video &&
                    Math.abs((k.offset_seconds as number) - offsetSeconds) < windowSeconds) {
                    target = j;
                    break;
                }
            }
            if (target === -1) {
                kept.push(row);
            } else {
                collapsedInto.set(target, (collapsedInto.get(target) ?? 0) + 1);
            }
        }
        const results = kept.slice(offset, offset + limit);
        let collapsedCount = 0;
        for (let j = offset; j < offset + limit && j < kept.length; j++) {
            collapsedCount += collapsedInto.get(j) ?? 0;
        }
        return {
            results,
            // If the window was truncated at its cap the raw pool may continue past it, so more
            // may exist even when this page looks full. The results.length guard stops an empty
            // page from claiming more data forever (infinite paging loop in clients).
            hasMore: kept.length > offset + limit || (rows.length === window && results.length > 0),
            collapsedCount,
        };
    }

    /** Vector search with an optional single-movie prefilter on video_path. */
    private async searchScenesFiltered(embedding: number[], limit: number, offset: number, videoPath?: string): Promise<Array<Record<string, unknown>>> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const vector = new Float32Array(embedding);
        let query = this.table.search(vector);
        if (videoPath) {
            const escapedPath = videoPath.replace(/'/g, "''");
            query = query.where(`video_path = '${escapedPath}'`);
        }
        return query.limit(limit).offset(offset).toArray();
    }

    /** Per-video summary of the table: segment count and time range (first start to last end). */
    async listVideos(): Promise<Array<{ videoPath: string; count: number; minOffset: number; maxOffset: number }>> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const rows = await this.table.query().select(['video_path', 'start_seconds', 'end_seconds']).toArray();
        const byVideo = new Map<string, { count: number; minOffset: number; maxOffset: number }>();
        for (const row of rows) {
            const video = row.video_path as string;
            const start = row.start_seconds as number;
            const end = row.end_seconds as number;
            const entry = byVideo.get(video);
            if (entry) {
                entry.count += 1;
                entry.minOffset = Math.min(entry.minOffset, start);
                entry.maxOffset = Math.max(entry.maxOffset, end);
            }
            else {
                byVideo.set(video, { count: 1, minOffset: start, maxOffset: end });
            }
        }
        return Array.from(byVideo.entries())
            .map(([videoPath, stats]) => ({ videoPath, ...stats }))
            .sort((a, b) => a.videoPath.localeCompare(b.videoPath));
    }

    /** Delete every row belonging to a video key (and any completion marker / failed-frame record). Returns the number of scene rows deleted. */
    async deleteVideo(videoPath: string): Promise<number> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const result = await this.table.delete(`video_path = '${escapedPath}'`);
        await this.clearCompletionMarker(videoPath);
        await this.clearFailedFrames(videoPath);
        return result.numDeletedRows;
    }

    /**
     * Record that ingestion of `videoPath` finished cleanly, along with the file's size and
     * mtime so a later edit can invalidate the marker. Replaces the old "is the last scene
     * close to the end?" heuristic, which could never be true for videos whose credits/tail
     * frames are all skipped.
     */
    async markVideoComplete(videoPath: string, fileSize: number, fileMtimeMs: number, durationSeconds: number | null = null): Promise<void> {
        if (!this.statusTable) {
            throw new Error('LanceDB status table not initialized');
        }
        await this.statusTable.mergeInsert(['video_path'])
            .whenMatchedUpdateAll()
            .whenNotMatchedInsertAll()
            .execute([{
                video_path: videoPath,
                file_size: fileSize,
                file_mtime_ms: fileMtimeMs,
                marked_at: new Date().toISOString(),
                // 0 stands for unknown: an all-null column value cannot be typed on insert.
                duration_seconds: durationSeconds ?? 0,
            }]);
    }

    /** The completion marker for `videoPath`, or null if never marked complete. */
    async getCompletionMarker(videoPath: string): Promise<CompletionMarker | null> {
        if (!this.statusTable) {
            throw new Error('LanceDB status table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const rows = await this.statusTable.query().where(`video_path = '${escapedPath}'`).limit(1).toArray();
        if (rows.length === 0) {
            return null;
        }
        const row = rows[0];
        return {
            videoPath: row.video_path as string,
            fileSize: Number(row.file_size),
            fileMtimeMs: Number(row.file_mtime_ms),
            markedAt: row.marked_at as string,
            durationSeconds: Number(row.duration_seconds) > 0 ? Number(row.duration_seconds) : null,
        };
    }

    /** Every completion marker, keyed by video key: one scan instead of a query per video. */
    async listCompletionMarkers(): Promise<Map<string, CompletionMarker>> {
        if (!this.statusTable) {
            throw new Error('LanceDB status table not initialized');
        }
        const markers = new Map<string, CompletionMarker>();
        for (const row of await this.statusTable.query().toArray()) {
            markers.set(row.video_path as string, {
                videoPath: row.video_path as string,
                fileSize: Number(row.file_size),
                fileMtimeMs: Number(row.file_mtime_ms),
                markedAt: row.marked_at as string,
                durationSeconds: Number(row.duration_seconds) > 0 ? Number(row.duration_seconds) : null,
            });
        }
        return markers;
    }

    /** Drop the completion marker for `videoPath` (e.g. when its rows are deleted). */
    async clearCompletionMarker(videoPath: string): Promise<void> {
        if (!this.statusTable) {
            throw new Error('LanceDB status table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        try {
            await this.statusTable.delete(`video_path = '${escapedPath}'`);
        }
        catch {
            // Deleting a non-existent predicate value can error on some versions; a missing
            // marker is the desired end state either way.
        }
    }

    /**
     * Replace the recorded failed-frame offsets for `videoPath` with `offsets` (seconds into the
     * movie). Called at the end of every ingestion run with the frames that failed in it, so a
     * clean run clears stale records and a partial run leaves exactly the frames to retry.
     */
    async recordFailedFrames(videoPath: string, offsets: number[]): Promise<void> {
        if (!this.failedTable) {
            throw new Error('LanceDB failed-frames table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        await this.failedTable.delete(`video_path = '${escapedPath}'`);
        if (offsets.length > 0) {
            await this.failedTable.add(
                offsets.map((offsetSeconds) => ({
                    video_path: videoPath,
                    offset_seconds: offsetSeconds,
                })),
            );
        }
    }

    /** Number of failed frames waiting to be retried, across all videos. */
    async countFailedFrames(): Promise<number> {
        if (!this.failedTable) {
            throw new Error('LanceDB failed-frames table not initialized');
        }
        return this.failedTable.countRows();
    }

    /** Offsets (seconds into the movie) of frames that failed in the video's last run. */
    async getFailedFrameOffsets(videoPath: string): Promise<number[]> {
        if (!this.failedTable) {
            throw new Error('LanceDB failed-frames table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const rows = await this.failedTable
            .query()
            .where(`video_path = '${escapedPath}'`)
            .select(['offset_seconds'])
            .toArray();
        return rows.map((row) => Number(row.offset_seconds));
    }

    /** Drop the failed-frame record for `videoPath`. */
    async clearFailedFrames(videoPath: string): Promise<void> {
        if (!this.failedTable) {
            throw new Error('LanceDB failed-frames table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        try {
            await this.failedTable.delete(`video_path = '${escapedPath}'`);
        }
        catch {
            // Best effort: a missing record is the desired end state either way.
        }
    }

    /** Look up a single scene row by its LanceDB id (e.g. "scene_<uuid>"), or null if not found. */
    async getSceneById(id: string): Promise<Record<string, unknown> | null> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedId = id.replace(/'/g, "''");
        const rows = await this.table.query().where(`id = '${escapedId}'`).limit(1).toArray();
        return rows.length > 0 ? rows[0] : null;
    }

    /** Resolve a human-readable image file name to a scene row, or null. */
    async findSceneByImageFileName(
        fileName: string,
    ): Promise<Record<string, unknown> | null> {
        const parsed = parseImageFileName(fileName);
        if (!parsed || !this.table) {
            return null;
        }
        const keys = videoKeysMatchingSlug(
            (await this.listVideos()).map((video) => video.videoPath),
            parsed.slug,
        );
        if (keys.length !== 1) {
            return null;
        }
        const escapedPath = keys[0].replace(/'/g, "''");
        const rows = await this.table
            .query()
            .where(`video_path = '${escapedPath}'`)
            .toArray();
        for (const row of rows) {
            if (Math.round(row.offset_seconds as number) === parsed.seconds) {
                return row;
            }
        }
        return null;
    }

    async optimize() {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        await this.ensureVectorIndex();
        // No deleteUnverified: it is only safe when no other process is reading the dataset, and
        // the shared-connection search server (daemon) may be mid-query. cleanupOlderThan is kept
        // ~10 minutes in the past so versions younger than that — including the one an in-flight
        // search may be reading — retain their files; the next movie's compaction reclaims them.
        const options = { cleanupOlderThan: new Date(Date.now() - 10 * 60_000) };
        const result = await this.table.optimize(options);
        // The marker and failed-frame tables gain a fragment per finished movie. Left alone they
        // reached ~1,700 fragments and every lookup scanned them all (~350 ms each).
        for (const small of [this.statusTable, this.failedTable]) {
            await small?.optimize(options);
        }
        return result;
    }

    async videoIndexed(videoPath: string): Promise<boolean> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const count = await this.table.countRows(`video_path = '${escapedPath}'`);
        return count > 0;
    }

    /** Every stored segment's [start, end) span for a video key. */
    async getSegments(videoPath: string): Promise<Array<{ startSeconds: number; endSeconds: number }>> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const rows = await this.table.query().where(`video_path = '${escapedPath}'`).select(['start_seconds', 'end_seconds']).toArray();
        return rows.map((row) => ({ startSeconds: Number(row.start_seconds), endSeconds: Number(row.end_seconds) }));
    }

    /**
     * How far ingestion of one video got: segment count and the largest end_seconds stored.
     * Returns null when the video has no rows. Used by ingest to resume interrupted runs.
     */
    async getVideoProgress(videoPath: string): Promise<{ count: number; maxOffset: number } | null> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const rows = await this.table.query().where(`video_path = '${escapedPath}'`).select(['end_seconds']).toArray();
        if (rows.length === 0) {
            return null;
        }
        let maxOffset = -Infinity;
        for (const row of rows) {
            maxOffset = Math.max(maxOffset, row.end_seconds as number);
        }
        return { count: rows.length, maxOffset };
    }

    async getStats() {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const count = await this.table.countRows();
        return { count, name: config.lancedb.tableName };
    }

    getDbPath(): string {
        if (config.lancedb.path) {
            const __dirname = path.dirname(fileURLToPath(import.meta.url));
            return path.isAbsolute(config.lancedb.path)
                ? config.lancedb.path
                : path.resolve(__dirname, '..', '..', config.lancedb.path);
        }
        throw new Error('LanceDB requires a local path for embedded mode');
    }
}

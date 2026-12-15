/** LanceDB integration for embedded vector storage and retrieval */
import * as lancedb from '@lancedb/lancedb';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../config/index.js';

export class LanceDBClient {
    private connection: lancedb.Connection | null = null;
    private table: lancedb.Table | null = null;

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
     */
    async searchScenesDeduped(embedding: number[], limit = 5, offset = 0, windowSeconds: number = config.search.dedupWindowSeconds, videoPath?: string): Promise<{ results: Array<Record<string, unknown>>; hasMore: boolean; collapsedCount: number }> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        if (windowSeconds <= 0) {
            const rows = await this.searchScenesFiltered(embedding, limit + 1, offset, videoPath);
            return {
                results: rows.slice(0, limit),
                hasMore: rows.length > limit,
                collapsedCount: 0,
            };
        }
        // Over-fetch so that collapsing near-duplicates still leaves `limit` distinct scenes
        // when the raw pool is clustered. Capped so a huge limit can't blow up the query.
        const overfetch = Math.min(Math.max(limit * 8, limit + 50), 2000);
        const rows = await this.searchScenesFiltered(embedding, offset + overfetch, offset, videoPath);
        const candidates = rows.slice(offset);
        const kept: Array<Record<string, unknown>> = [];
        for (const row of candidates) {
            const video = row.video_path as string;
            const offsetSeconds = row.offset_seconds as number;
            const tooClose = kept.some((k) => k.video_path === video &&
                Math.abs((k.offset_seconds as number) - offsetSeconds) < windowSeconds);
            if (!tooClose) {
                kept.push(row);
            }
        }
        const results = kept.slice(0, limit);
        return {
            results,
            hasMore: kept.length > limit || rows.length === overfetch,
            collapsedCount: Math.max(kept.length - results.length, 0),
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

    /** Delete every row belonging to a video key. Returns the number of rows deleted. */
    async deleteVideo(videoPath: string): Promise<number> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const result = await this.table.delete(`video_path = '${escapedPath}'`);
        return result.numDeletedRows;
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

    async optimize() {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        // deleteUnverified is safe only because this client is the sole writer (embedded, single-process).
        // Ingest calls this after every movie so the table stays compact through multi-week library
        // runs; without it, compacted-away fragments and old versions stay on disk for 7 days
        // regardless of cleanupOlderThan. Avoid running `npm run search`/`npm run compact` while this
        // is in flight — with per-movie optimize, that window now recurs once per movie.
        return this.table.optimize({ cleanupOlderThan: new Date(), deleteUnverified: true });
    }

    async videoIndexed(videoPath: string): Promise<boolean> {
        if (!this.table) {
            throw new Error('LanceDB table not initialized');
        }
        const escapedPath = videoPath.replace(/'/g, "''");
        const count = await this.table.countRows(`video_path = '${escapedPath}'`);
        return count > 0;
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

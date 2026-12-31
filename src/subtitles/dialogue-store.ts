/** LanceDB tables for movie dialogue and for which movies have had their subtitles indexed. */
import crypto from 'node:crypto';
import * as lancedb from '@lancedb/lancedb';
import type { Cue } from './parse.js';
import type { DialogueChunk } from './chunk.js';
import {
    mergeHits,
    type DialogueHit,
    type DialogueRow,
} from './dialogue-search.js';

const DIALOGUE_TABLE = 'dialogue';
const STATUS_TABLE = 'subtitle_status';
const MAX_POOL = 1000;

export type SubtitleState = 'indexed' | 'not_found' | 'rejected';
export type SubtitleSource =
    'sidecar' | 'embedded' | 'subsource' | 'manual' | '';
/** 'exact': the track came with the file. 'unverified': made for a release that may differ. */
export type SubtitleSync = 'exact' | 'unverified' | '';

export interface SubtitleStatus {
    videoPath: string;
    fileSize: number;
    fileMtimeMs: number;
    state: SubtitleState;
    source: SubtitleSource;
    sync: SubtitleSync;
    /** Why nothing was indexed; empty when something was. */
    reason: string;
    checkedAt: string;
    indexVersion: number;
}

export interface DialogueCounts {
    indexed: number;
    withoutSubtitles: number;
    bySource: Record<string, number>;
}

export interface EmbeddedChunk extends DialogueChunk {
    embedding: number[];
}

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

async function openOrCreate(
    connection: lancedb.Connection,
    name: string,
    seed: Record<string, unknown>,
    prepare?: (table: lancedb.Table) => Promise<void>,
): Promise<lancedb.Table> {
    if (!(await connection.tableNames()).includes(name)) {
        try {
            // The seed row gives the table its column types.
            const table = await connection.createTable(name, [seed]);
            await prepare?.(table);
            await table.delete(`video_path = '__seed__'`);
            return table;
        } catch (error) {
            // Another process may have created it at the same moment.
            if (!(await connection.tableNames()).includes(name)) {
                throw error;
            }
        }
    }
    return connection.openTable(name);
}

export class DialogueStore {
    private constructor(
        private readonly connection: lancedb.Connection,
        private dialogue: lancedb.Table,
        private status: lancedb.Table,
    ) {}

    static async open(
        dbPath: string,
        dimensions: number,
    ): Promise<DialogueStore> {
        const connection = await lancedb.connect(dbPath);
        const dialogue = await openOrCreate(
            connection,
            DIALOGUE_TABLE,
            {
                id: '__seed__',
                vector: new Float32Array(dimensions),
                text: 'seed',
                video_path: '__seed__',
                start_seconds: 0.5,
                end_seconds: 0.5,
                cues_json: '',
                sync: '',
            },
            (table) =>
                table.createIndex('text', {
                    // Positions make exact quotes searchable; stop words are most of many quotes.
                    config: lancedb.Index.fts({
                        withPosition: true,
                        stem: false,
                        removeStopWords: false,
                    }),
                }),
        );
        const status = await openOrCreate(connection, STATUS_TABLE, {
            video_path: '__seed__',
            file_size: 0,
            file_mtime_ms: 0.5,
            state: '',
            source: '',
            sync: '',
            reason: '',
            checked_at: '',
            index_version: 0,
        });
        return new DialogueStore(connection, dialogue, status);
    }

    /** Reopen the tables so rows written by another process become visible. */
    async refresh(): Promise<void> {
        this.dialogue = await this.connection.openTable(DIALOGUE_TABLE);
        this.status = await this.connection.openTable(STATUS_TABLE);
    }

    /** Replace a movie's dialogue. Old rows go first, so a repeated run never duplicates them. */
    async replaceDialogue(
        videoPath: string,
        chunks: EmbeddedChunk[],
        sync: SubtitleSync,
    ): Promise<void> {
        await this.dialogue.delete(`video_path = ${quote(videoPath)}`);
        if (chunks.length === 0) {
            return;
        }
        await this.dialogue.add(
            chunks.map((chunk) => ({
                id: `dlg_${crypto.randomUUID()}`,
                vector: new Float32Array(chunk.embedding),
                text: chunk.text,
                video_path: videoPath,
                start_seconds: chunk.startSeconds,
                end_seconds: chunk.endSeconds,
                cues_json: JSON.stringify(chunk.cues),
                sync,
            })),
        );
    }

    async setStatus(status: SubtitleStatus): Promise<void> {
        await this.status
            .mergeInsert(['video_path'])
            .whenMatchedUpdateAll()
            .whenNotMatchedInsertAll()
            .execute([
                {
                    video_path: status.videoPath,
                    file_size: status.fileSize,
                    file_mtime_ms: status.fileMtimeMs,
                    state: status.state,
                    source: status.source,
                    sync: status.sync,
                    reason: status.reason,
                    checked_at: status.checkedAt,
                    index_version: status.indexVersion,
                },
            ]);
    }

    async listStatus(): Promise<Map<string, SubtitleStatus>> {
        const rows = await this.status.query().toArray();
        return new Map(
            rows.map((row) => [
                row.video_path as string,
                {
                    videoPath: row.video_path as string,
                    fileSize: Number(row.file_size),
                    fileMtimeMs: Number(row.file_mtime_ms),
                    state: row.state as SubtitleState,
                    source: row.source as SubtitleSource,
                    sync: row.sync as SubtitleSync,
                    reason: row.reason as string,
                    checkedAt: row.checked_at as string,
                    indexVersion: Number(row.index_version),
                },
            ]),
        );
    }

    /** Movies with and without dialogue, for the status page. */
    async countMovies(): Promise<DialogueCounts> {
        const counts: DialogueCounts = {
            indexed: 0,
            withoutSubtitles: 0,
            bySource: {},
        };
        for (const { state, source } of (await this.listStatus()).values()) {
            if (state === 'indexed') {
                counts.indexed++;
                counts.bySource[source] = (counts.bySource[source] ?? 0) + 1;
            } else {
                counts.withoutSubtitles++;
            }
        }
        return counts;
    }

    /** Forget a movie entirely. */
    async removeMovie(videoPath: string): Promise<void> {
        await this.dialogue.delete(`video_path = ${quote(videoPath)}`);
        await this.status.delete(`video_path = ${quote(videoPath)}`);
    }

    async getById(id: string): Promise<DialogueRow | null> {
        const rows = await this.dialogue
            .query()
            .where(`id = ${quote(id)}`)
            .limit(1)
            .toArray();
        return (rows[0] as DialogueRow | undefined) ?? null;
    }

    /**
     * Frame offset for a cue whose start time matches `seconds` (rounded) within one movie.
     */
    async findFrameOffset(
        videoPath: string,
        seconds: number,
    ): Promise<number | null> {
        const rows = await this.dialogue
            .query()
            .where(`video_path = ${quote(videoPath)}`)
            .toArray();
        for (const row of rows) {
            const cues = JSON.parse(row.cues_json as string) as Cue[];
            for (const cue of cues) {
                if (Math.round(cue.startSeconds) === seconds) {
                    return (cue.startSeconds + cue.endSeconds) / 2;
                }
            }
        }
        return null;
    }

    async search(
        query: string,
        embedding: number[],
        limit: number,
        offset: number,
        videoPath?: string,
    ): Promise<{ hits: DialogueHit[]; hasMore: boolean }> {
        const pool = Math.min(Math.max((offset + limit + 1) * 4, 50), MAX_POOL);
        const run = async (q: lancedb.Query | lancedb.VectorQuery) => {
            const filtered = videoPath
                ? q.where(`video_path = ${quote(videoPath)}`)
                : q;
            return (await filtered.limit(pool).toArray()) as DialogueRow[];
        };
        const text = (q: lancedb.FullTextQuery) =>
            run(this.dialogue.query().fullTextSearch(q));
        const [phrase, keyword, vector] = await Promise.all([
            text(new lancedb.PhraseQuery(query, 'text')),
            text(new lancedb.MatchQuery(query, 'text')),
            run(this.dialogue.query().nearestTo(new Float32Array(embedding))),
        ]);
        const merged = mergeHits(phrase, keyword, vector);
        return {
            hits: merged.slice(offset, offset + limit),
            hasMore: merged.length > offset + limit,
        };
    }

    /** Compact both tables and fold new rows into the text index. */
    async optimize(): Promise<void> {
        // Ten minutes back, so a version a running search still reads keeps its files.
        const options = { cleanupOlderThan: new Date(Date.now() - 600_000) };
        await this.dialogue.optimize(options);
        await this.status.optimize(options);
    }
}

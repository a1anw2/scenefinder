/** MCP tool that searches what is said in the movies, over the indexed subtitles. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { config } from '../config/index.js';
import { buildImageFileName, buildImageUrl } from '../image-name.js';
import { generateEmbedding } from '../pipeline/embedding.js';
import { bestCue, type DialogueHit } from '../subtitles/dialogue-search.js';
import type { DialogueStore } from '../subtitles/dialogue-store.js';
import type { Cue } from '../subtitles/parse.js';
import { formatTime } from '../utils/index.js';

/** The one movie with dialogue whose key contains `needle`; throws when none or several do. */
async function resolveMovie(
    store: DialogueStore,
    needle: string,
): Promise<string> {
    const lower = needle.toLowerCase();
    const matches = [...(await store.listStatus()).values()].filter((s) =>
        s.videoPath.toLowerCase().includes(lower),
    );
    const indexed = matches.filter((s) => s.state === 'indexed');
    if (indexed.length === 1) {
        return indexed[0].videoPath;
    }
    if (indexed.length > 1) {
        throw new Error(
            `Movie name "${needle}" matches several movies; please be more specific: ${indexed
                .map((s) => s.videoPath)
                .join(', ')}`,
        );
    }
    throw new Error(
        matches.length > 0
            ? `No subtitles were found for "${matches[0].videoPath}", so its dialogue cannot be searched.`
            : `No movie with indexed dialogue matches "${needle}".`,
    );
}

function toResult({ row, exact }: DialogueHit, query: string) {
    const cues = JSON.parse(row.cues_json) as Cue[];
    const index = bestCue(cues, query);
    const line = cues[index];
    return {
        video_path: row.video_path,
        timestamp: formatTime(line.startSeconds),
        offset_seconds: line.startSeconds,
        line: line.text,
        context: row.text,
        match: exact ? 'exact' : 'related',
        timing: row.sync,
        image_file: buildImageFileName(row.video_path, line.startSeconds),
        image_url: buildImageUrl(
            buildImageFileName(row.video_path, line.startSeconds),
        ),
    };
}

export function registerDialogueTool(server: McpServer, store: DialogueStore) {
    server.registerTool(
        'search_dialogue',
        {
            description:
                'Search what characters say in the movies: an exact quote, a half-remembered line, or a topic of conversation. Results marked match "exact" contain the query word for word and come first; "related" ones share words or meaning. `line` is the best matching line, spoken at `timestamp`; `context` is the surrounding dialogue. When `timing` is "unverified" the timestamp may be some seconds off. Movies without subtitles are not covered.',
            inputSchema: {
                query: z
                    .string()
                    .trim()
                    .min(1)
                    .describe('The quote, or what is being talked about'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(50)
                    .default(5)
                    .describe('Number of results to return'),
                offset: z
                    .number()
                    .int()
                    .min(0)
                    .max(200)
                    .default(0)
                    .describe('Number of results to skip, for paging'),
                video: z
                    .string()
                    .optional()
                    .describe(
                        'Optional movie name to search in, matched case-insensitively as a substring of its path',
                    ),
            },
        },
        async ({ query, limit, offset, video }) => {
            let videoPath: string | undefined;
            try {
                videoPath = video
                    ? await resolveMovie(store, video)
                    : undefined;
            } catch (err) {
                return {
                    content: [{ type: 'text', text: (err as Error).message }],
                    isError: true,
                };
            }
            const embedding = await generateEmbedding(query, config);
            const { hits, hasMore } = await store.search(
                query,
                embedding,
                limit,
                offset,
                videoPath,
            );
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({
                            results: hits.map((hit) => toResult(hit, query)),
                            nextOffset: hasMore ? offset + limit : null,
                        }),
                    },
                ],
            };
        },
    );
}

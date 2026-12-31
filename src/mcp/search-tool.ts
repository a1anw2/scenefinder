/** MCP tools exposing scene search (with paging) over the LanceDB table. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { config } from '../config/index.js';
import { buildImageFileName, buildImageUrl } from '../image-name.js';
import type { LanceDBClient } from '../pipeline/lancedb.js';
import { generateEmbedding } from '../pipeline/embedding.js';
import { formatTime } from '../utils/index.js';

export { buildImageUrl };

/** Case-insensitive substring match of movie titles against indexed videos. */
async function matchMovies(db: LanceDBClient, needle: string) {
    const videos = await db.listVideos();
    const lower = needle.toLowerCase();
    return videos.filter((v) => v.videoPath.toLowerCase().includes(lower));
}

/**
 * Resolve a user-supplied movie name against the indexed videos by substring match.
 * Returns the full video_path, or throws with a helpful message when nothing or several match.
 */
async function resolveVideo(db: LanceDBClient, video: string): Promise<string> {
    const matches = await matchMovies(db, video);
    if (matches.length === 0) {
        throw new Error(
            `No indexed movie matches "${video}". Call the list_indexed_movies tool to see what is available.`,
        );
    }
    if (matches.length > 1) {
        throw new Error(
            `Movie name "${video}" matches several indexed movies; please be more specific: ${matches
                .map((m) => m.videoPath)
                .join(', ')}`,
        );
    }
    return matches[0].videoPath;
}

export function registerSearchTool(server: McpServer, db: LanceDBClient) {
    server.registerTool(
        'list_indexed_movies',
        {
            description:
                'List all movies currently indexed, with their full paths and scene counts. Use to check whether a movie is in the library before searching it.',
            inputSchema: {},
        },
        async () => {
            const videos = await db.listVideos();
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({
                            movies: videos.map((v) => ({ video_path: v.videoPath, scenes: v.count })),
                        }),
                    },
                ],
            };
        },
    );

    server.registerTool(
        'search_movies',
        {
            description:
                'Search indexed movies by name (case-insensitive substring match against the indexed path/filename). Use to check whether a movie exists in the library, e.g. "Apollo 13", before searching it.',
            inputSchema: {
                query: z.string().describe('Movie name or partial title to search for, e.g. "Apollo 13"'),
            },
        },
        async ({ query }) => {
            const matches = await matchMovies(db, query);
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({
                            found: matches.length > 0,
                            movies: matches.map((m) => ({ video_path: m.videoPath, scenes: m.count })),
                        }),
                    },
                ],
            };
        },
    );

    server.registerTool(
        'search_scene',
        {
            description:
                'Search indexed movie scenes by what is seen on screen, in natural language, with paging. For spoken lines or quotes use search_dialogue when it is available. Each result is a scene segment with a time range (start_seconds/end_seconds); offset_seconds/timestamp is the representative frame to seek to. Optionally restrict to one movie with `video` (substring-matched against indexed titles, e.g. "Apollo 13").',
            inputSchema: {
                query: z.string().describe('Natural language description of the scene to search for'),
                limit: z.number().int().min(1).max(50).default(5).describe('Number of results to return'),
                offset: z.number().int().min(0).default(0).describe('Number of results to skip, for paging'),
                video: z
                    .string()
                    .optional()
                    .describe(
                        'Optional movie name to restrict the search to, matched case-insensitively as a substring of the indexed video path',
                    ),
            },
        },
        async ({ query, limit, offset, video }) => {
            let videoPath: string | undefined;
            try {
                if (video) {
                    videoPath = await resolveVideo(db, video);
                }
            } catch (err) {
                return {
                    content: [{ type: 'text', text: (err as Error).message }],
                    isError: true,
                };
            }

            const embedding = await generateEmbedding(query, config);
            const { results: rows, hasMore } = await db.searchScenesDeduped(embedding, limit, offset, undefined, videoPath);
            const results = rows.map((row) => {
                const id = row.id as string;
                const videoPath = row.video_path as string;
                const startSeconds = row.start_seconds as number;
                const endSeconds = row.end_seconds as number;
                const offsetSeconds = row.offset_seconds as number;
                const isRange = endSeconds - startSeconds > config.ffmpeg.captureInterval;
                const imageFileName = buildImageFileName(videoPath, offsetSeconds);
                return {
                    id,
                    video_path: videoPath,
                    start_seconds: startSeconds,
                    end_seconds: endSeconds,
                    offset_seconds: offsetSeconds,
                    timestamp: formatTime(offsetSeconds),
                    ...(isRange ? { time_range: `${formatTime(startSeconds)} \u2013 ${formatTime(endSeconds)}` } : {}),
                    description: row.description as string,
                    image_file: imageFileName,
                    image_url: buildImageUrl(imageFileName),
                };
            });
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({ results, nextOffset: hasMore ? offset + limit : null }),
                    },
                ],
            };
        },
    );
}
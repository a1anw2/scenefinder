/**
 * HTTP entry point: serves the search_scene MCP tool at /mcp and cached/extracted frame images
 * at /image/:id. Auth (Authorization: Bearer / ?token=) is enforced only when
 * config.server.authToken is set — it's opt-in, not required. /status and /status.json
 * accept either form, since they show the movie list, recent scene descriptions and errors.
 *
 * Exports startServer(db) so the daemon (src/daemon.ts) can host the server in-process; when run
 * directly (`npm run server`) it starts a standalone server on its own LanceDBClient.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config/index.js';
import { LanceDBClient } from './pipeline/lancedb.js';
import { sweepExpiredFrames } from './pipeline/frame-cache.js';
import { registerSearchTool } from './mcp/search-tool.js';
import { registerDialogueTool } from './mcp/dialogue-tool.js';
import { handleImageRequest } from './image-route.js';
import { renderStatusPage } from './status-page.js';
import { DialogueStore } from './subtitles/dialogue-store.js';
import { getSubtitleProgress } from './subtitles/pass.js';
import {
    computeStatusReport,
    type RuntimeStatus,
    type StatusSnapshot,
} from './status.js';
import { normalizeVideoPath } from './pipeline/video-path.js';

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function tokensMatch(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorized(provided: string | undefined): boolean {
    if (!config.server.authToken) {
        return true;
    }
    return provided != null && tokensMatch(provided, config.server.authToken);
}

function bearerToken(req: http.IncomingMessage): string | undefined {
    const authHeader = req.headers.authorization;
    return authHeader?.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length)
        : undefined;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf-8');
    return raw.length > 0 ? JSON.parse(raw) : undefined;
}

function jsonRpcError(
    res: http.ServerResponse,
    status: number,
    code: number,
    message: string,
) {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
            jsonrpc: '2.0',
            error: { code, message },
            id: null,
        }),
    );
}

async function handleMcpPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
) {
    if (!isAuthorized(bearerToken(req))) {
        jsonRpcError(res, 401, -32001, 'Unauthorized');
        return;
    }
    // The index may also be written by other processes (e.g. `npm run manage reindex`), so pick up
    // rows added since this server started. Cheap no-op refresh when nothing changed.
    try {
        await db.refreshTable();
        await dialogue?.refresh();
    } catch (error) {
        console.error(
            'Failed to refresh table — serving possibly stale index:',
            error instanceof Error ? error.message : String(error),
        );
    }
    const server = new McpServer(
        { name: 'scenefinder', version: '1.0.0' },
        { capabilities: {} },
    );
    registerSearchTool(server, db);
    if (dialogue) {
        registerDialogueTool(server, dialogue);
    }
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    res.on('close', () => {
        transport.close();
        void server.close();
    });
    try {
        const body = await readJsonBody(req);
        await transport.handleRequest(req, res, body);
    } catch (err) {
        console.error(
            'Error handling MCP request:',
            err instanceof Error ? err.message : String(err),
        );
        if (!res.headersSent) {
            jsonRpcError(res, 500, -32603, 'Internal server error');
        }
    }
}

export interface ServerHandle {
    /** Stops accepting connections and clears the frame-cache sweep interval. */
    close(): Promise<void>;
    /** The underlying HTTP server (e.g. to check the bound port). */
    httpServer: http.Server;
}

export interface ServerOptions {
    /**
     * Live indexing state (provided by the daemon): merged into /status at request time, so it
     * is never stale even when the disk/index report is cached.
     */
    getRuntime?: () => RuntimeStatus | null;
    /** Shared dialogue store; opened here when subtitles are enabled and none is given. */
    dialogue?: DialogueStore | null;
}

/** Serves /status and /status.json. The caller checks auth: the report includes scene descriptions. */
async function handleStatusRequest(
    res: http.ServerResponse,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
    asJson: boolean,
    getRuntime?: () => RuntimeStatus | null,
) {
    try {
        const report = await computeStatusReport(db);
        const rt = getRuntime?.() ?? null;
        // runtime.currentVideo is an absolute file path (what ffmpeg gets); the page compares it
        // against the stored `_movies/<year>/<name>` key — normalize so the row highlight matches.
        const snapshot: StatusSnapshot = {
            ...report,
            runtime: rt
                ? {
                      ...rt,
                      currentVideo: rt.currentVideo
                          ? normalizeVideoPath(rt.currentVideo)
                          : rt.currentVideo,
                  }
                : null,
            subtitles: dialogue
                ? {
                      ...(await dialogue.countMovies()),
                      progress: getSubtitleProgress(),
                  }
                : null,
        };
        if (asJson) {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(
                JSON.stringify(snapshot),
            );
        } else {
            const html = renderStatusPage(snapshot);
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
            }).end(html);
        }
    } catch (err) {
        console.error(
            'Failed to build status report:',
            err instanceof Error ? err.message : String(err),
        );
        res.writeHead(500).end('Status unavailable');
    }
}

/** Starts the MCP + image HTTP server against the given (already initialized) database client. */
export async function startServer(
    db: LanceDBClient,
    options: ServerOptions = {},
): Promise<ServerHandle> {
    if (!config.server.authToken) {
        console.warn(
            'server.authToken is not set — /mcp and /image are running without auth.',
        );
    }

    const dialogue = config.subtitles.enabled
        ? (options.dialogue ??
          (await DialogueStore.open(
              db.getDbPath(),
              config.embedding.dimensions,
          )))
        : null;

    await sweepExpiredFrames();
    const sweepInterval = setInterval(() => {
        void sweepExpiredFrames();
    }, SWEEP_INTERVAL_MS);

    const httpServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');

        if (url.pathname === '/mcp') {
            if (req.method === 'POST') {
                void handleMcpPost(req, res, db, dialogue);
            } else {
                jsonRpcError(res, 405, -32000, 'Method not allowed.');
            }
            return;
        }

        const imageMatch = url.pathname.match(/^\/image\/([^/]+)$/);
        if (imageMatch && req.method === 'GET') {
            if (!isAuthorized(url.searchParams.get('token') ?? undefined)) {
                res.writeHead(401).end('Unauthorized');
                return;
            }
            void handleImageRequest(imageMatch[1], res, db, dialogue);
            return;
        }

        if (url.pathname === '/status' || url.pathname === '/status.json') {
            if (req.method === 'GET') {
                // Browsers can't set a header on a plain page load, so ?token= works too.
                const token = bearerToken(req) ?? url.searchParams.get('token');
                if (!isAuthorized(token ?? undefined)) {
                    res.writeHead(401).end('Unauthorized');
                    return;
                }
                void handleStatusRequest(
                    res,
                    db,
                    dialogue,
                    url.pathname === '/status.json',
                    options.getRuntime,
                );
            } else {
                res.writeHead(405).end('Method not allowed');
            }
            return;
        }

        res.writeHead(404).end('Not found');
    });

    await new Promise<void>((listenResolve, listenReject) => {
        httpServer.once('error', listenReject);
        httpServer.listen(config.server.port, config.server.host, () => {
            httpServer.off('error', listenReject);
            console.log(
                `scenefinder server listening on ${config.server.host}:${config.server.port} (public URL: ${config.server.publicUrl})`,
            );
            listenResolve();
        });
    });

    return {
        httpServer,
        close: () =>
            new Promise<void>((closeResolve) => {
                clearInterval(sweepInterval);
                httpServer.close(() => closeResolve());
            }),
    };
}

const isDirectRun =
    process.argv[1] != null &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
    const db = new LanceDBClient();
    await db.init();
    const handle = await startServer(db);

    const shutdown = (signal: string) => {
        console.log(`\nReceived ${signal} — shutting down...`);
        void handle.close().then(() => process.exit(0));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

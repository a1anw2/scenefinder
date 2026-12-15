/**
 * HTTP entry point: serves the search_scene MCP tool at /mcp and cached/extracted frame images
 * at /image/:id. Auth (Authorization: Bearer / ?token=) is enforced only when
 * config.server.authToken is set — it's opt-in, not required.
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
import {
    readCachedFrame,
    extractAndCacheFrame,
    sweepExpiredFrames,
} from './pipeline/frame-cache.js';
import { registerSearchTool } from './mcp/search-tool.js';
import {
    computeStatusReport,
    type RuntimeStatus,
    type StatusSnapshot,
} from './status.js';
import { normalizeVideoPath } from './pipeline/video-path.js';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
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
) {
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length)
        : undefined;
    if (!isAuthorized(bearerToken)) {
        jsonRpcError(res, 401, -32001, 'Unauthorized');
        return;
    }
    // The index may also be written by other processes (e.g. `npm run manage reindex`), so pick up
    // rows added since this server started. Cheap no-op refresh when nothing changed.
    try {
        await db.refreshTable();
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

async function handleImageRequest(
    id: string,
    token: string | null,
    res: http.ServerResponse,
    db: LanceDBClient,
) {
    if (!isAuthorized(token ?? undefined)) {
        res.writeHead(401).end('Unauthorized');
        return;
    }
    if (!SAFE_ID.test(id)) {
        res.writeHead(400).end('Invalid id');
        return;
    }
    try {
        const cached = await readCachedFrame(id);
        if (cached) {
            res.writeHead(200, {
                'Content-Type': 'image/jpeg',
                'Content-Length': cached.length,
            });
            res.end(cached);
            return;
        }
        // Same as /mcp: a scene indexed after startup must be servable without a restart.
        await db.refreshTable();
        const row = await db.getSceneById(id);
        if (!row) {
            res.writeHead(404).end('Scene not found');
            return;
        }
        const frame = await extractAndCacheFrame(
            id,
            row.video_path as string,
            row.offset_seconds as number,
        );
        res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': frame.length,
        });
        res.end(frame);
    } catch (err) {
        console.error(
            `Failed to serve frame for ${id}:`,
            err instanceof Error ? err.message : String(err),
        );
        res.writeHead(500).end('Failed to extract frame');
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
}

function renderStatusPage(snap: StatusSnapshot): string {
    const data = JSON.stringify(snap);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scene Finder — Status</title>
<style>
  :root { color-scheme: dark; }
  body { font: 14px/1.5 system-ui, sans-serif; background: #14161a; color: #e6e6e6; margin: 0; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .meta { color: #8b929e; font-size: 12px; margin-bottom: 16px; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
  .chip { background: #1e222a; border: 1px solid #2c313a; border-radius: 8px; padding: 8px 14px; }
  .chip b { display: block; font-size: 18px; }
  .chip.indexed b { color: #6fce7d; } .chip.partial b { color: #e0b64f; }
  .chip.not-started b { color: #6fa8dc; } .chip.missing b { color: #e06c6c; }
  .runtime { background: #1e222a; border: 1px solid #2c313a; border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; }
  .runtime .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; }
  .dot.run { background: #e0b64f; } .dot.idle { background: #6fce7d; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #2c313a; }
  th { color: #8b929e; font-weight: 600; font-size: 12px; text-transform: uppercase; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr.current { background: #232a1e; }
  .badge { border-radius: 6px; padding: 2px 8px; font-size: 12px; }
  .badge.indexed { background: #1d3323; color: #6fce7d; }
  .badge.partial { background: #3a2f14; color: #e0b64f; }
  .badge.not-started { background: #1c2b3a; color: #6fa8dc; }
  .badge.missing { background: #3a1c1c; color: #e06c6c; }
</style>
</head>
<body>
<h1>Scene Finder</h1>
<div class="meta" id="meta">Loading…</div>
<div class="runtime" id="runtime"></div>
<div class="chips" id="chips"></div>
<table>
  <thead><tr><th>State</th><th>Movie</th><th style="text-align:right">Scenes</th><th style="text-align:right">Indexed through</th><th style="text-align:right">Duration</th></tr></thead>
  <tbody id="rows"></tbody>
</table>
<script>
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (s) => {
  if (s == null) return '—';
  const t = Math.floor(s), h = Math.floor(t/3600), m = Math.floor((t%3600)/60), sec = t%60;
  return h > 0 ? h + 'h ' + String(m).padStart(2,'0') + 'm' : m + 'm ' + String(sec).padStart(2,'0') + 's';
};
function render(snap) {
  document.getElementById('meta').textContent =
    'Library: ' + (snap.libraryPath || '<not configured>') +
    ' · generated ' + new Date(snap.generatedAt).toLocaleTimeString() +
    ' · refreshes every 15 s';
  const rt = snap.runtime;
  document.getElementById('runtime').innerHTML = !rt
    ? '<span class="dot idle"></span>Standalone server — no indexing runtime attached.'
    : rt.passRunning
      ? '<span class="dot run"></span><b>Indexing pass running (' + esc(rt.reason || '') + ')</b>' +
        (rt.currentVideo ? ' — processing ' + (rt.currentIndex ?? '?') + '/' + (rt.currentCount ?? '?') + ': ' + esc(rt.currentVideo) : '')
      : '<span class="dot idle"></span>No pass running.' +
        (rt.nextPassAt ? ' Next nightly pass: ' + new Date(rt.nextPassAt).toLocaleString() : ' Scheduling disabled.') +
        (rt.lastPassFinishedAt ? '<br><span style="color:#8b929e">Last pass: ' + esc(rt.lastPassSummary || '') + ' (' + new Date(rt.lastPassFinishedAt).toLocaleString() + ')</span>' : '');
  const t = snap.totals;
  document.getElementById('chips').innerHTML =
    '<div class="chip"><b>' + t.videos + '</b>videos</div>' +
    '<div class="chip indexed"><b>' + t.indexed + '</b>indexed</div>' +
    '<div class="chip partial"><b>' + t.partial + '</b>partial</div>' +
    '<div class="chip not-started"><b>' + t.notStarted + '</b>not started</div>' +
    '<div class="chip missing"><b>' + t.missing + '</b>missing</div>' +
    '<div class="chip"><b>' + t.scenes + '</b>scene segments</div>';
  const cur = rt && rt.passRunning ? rt.currentVideo : null;
  document.getElementById('rows').innerHTML = snap.videos.map((v) =>
    '<tr' + (cur && v.videoPath === cur ? ' class="current"' : '') + '>' +
    '<td><span class="badge ' + v.state + '">' + esc({indexed:'indexed',partial:'partial','not-started':'not started',missing:'missing'}[v.state]) + '</span></td>' +
    '<td>' + esc(v.videoPath) + '</td>' +
    '<td class="num">' + v.scenes + '</td>' +
    '<td class="num">' + fmt(v.indexedThrough) + '</td>' +
    '<td class="num">' + fmt(v.durationSeconds) + '</td></tr>').join('');
}
async function refresh() {
  try {
    const r = await fetch('status.json' + location.search);
    if (r.ok) render(await r.json());
  } catch (e) { /* keep last good render */ }
}
render(JSON.parse(document.getElementById('boot').textContent));
setInterval(refresh, 15000);
</script>
<script type="application/json" id="boot">${data.replace(/</g, '\\u003c')}</script>
</body>
</html>`;
}

async function handleStatusRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    db: LanceDBClient,
    asJson: boolean,
    getRuntime?: () => RuntimeStatus | null,
) {
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length)
        : undefined;
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (
        !isAuthorized(bearerToken ?? url.searchParams.get('token') ?? undefined)
    ) {
        res.writeHead(401).end('Unauthorized');
        return;
    }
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

    await sweepExpiredFrames();
    const sweepInterval = setInterval(() => {
        void sweepExpiredFrames();
    }, SWEEP_INTERVAL_MS);

    const httpServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');

        if (url.pathname === '/mcp') {
            if (req.method === 'POST') {
                void handleMcpPost(req, res, db);
            } else {
                jsonRpcError(res, 405, -32000, 'Method not allowed.');
            }
            return;
        }

        const imageMatch = url.pathname.match(/^\/image\/([^/]+)$/);
        if (imageMatch && req.method === 'GET') {
            void handleImageRequest(
                imageMatch[1],
                url.searchParams.get('token'),
                res,
                db,
            );
            return;
        }

        if (url.pathname === '/status' || url.pathname === '/status.json') {
            if (req.method === 'GET') {
                void handleStatusRequest(
                    req,
                    res,
                    db,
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

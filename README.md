# Scene Finder

A scene-level semantic search service for a personal movie library. Videos are indexed once:
frames are extracted with FFmpeg, described by a vision model, embedded, and stored in LanceDB.
From then on, any scene can be found by natural language — "a car driving through a city at
night" — and the matching frame is served on demand.

The primary interface is the **daemon** (`npm run daemon`): one process that runs the MCP server
and the indexer together, indexing new library additions every night. The MCP server alone
(`npm run server`) and the search/manage CLIs remain available for ad-hoc use.

## Prerequisites

| Requirement | Purpose |
|-------------|---------|
| [Node.js](https://nodejs.org/) ≥ 18 | Runtime |
| [TypeScript](https://www.typescriptlang.org/) ≥ 6 | Build tool |
| [FFmpeg](https://ffmpeg.org/) | Extract frames from video |
| [LM Studio](https://lmstudio.ai/) (or compatible OpenAI API) | Vision model for scene description |

### LM Studio setup

1. Install and start LM Studio.
2. Load a **vision-capable** model (e.g. `gemma-4-12b-qat` or any model with image support).
3. Start the local server (default: `http://localhost:1234`).
4. Verify it works: `curl http://localhost:1234/v1/models`

## Installation

```bash
npm install
```

## Configuration

Settings live in `config.json` at the project root, which is deep-merged over the built-in defaults
in `src/config/index.ts` — you only need to specify keys you want to override. A
[`config-sample.json`](config-sample.json) is provided as a starting point:

```bash
cp config-sample.json config.json
```

```json
{
  "ai": {
    "url": "http://localhost:1234/v1/chat/completions",
    "model": "google/gemma-4-12b-qat"
  },
  "embedding": {
    "model": "Xenova/all-MiniLM-L6-v2",
    "dimensions": 384,
    "cacheDir": "./cache/hf"
  },
  "lancedb": {
    "path": "./lancedb.db",
    "tableName": "scenes"
  },
  "media": {
    "root": "/path/to/movies/mount"
  },
  "ffmpeg": {
    "path": "/usr/bin/ffmpeg",
    "outputDir": "./output",
    "captureInterval": 20
  },
  "server": {
    "host": "0.0.0.0",
    "port": 19720,
    "publicUrl": "http://localhost:19720",
    "authToken": ""
  },
  "cache": {
    "dir": "./cache/frames",
    "maxAgeHours": 24
  },
  "search": {
    "dedupWindowSeconds": 40
  },
  "ingest": {
    "duplicateThreshold": 10,
    "completionToleranceSeconds": 300
  },
  "scheduler": {
    "enabled": true,
    "time": "03:00",
    "indexOnStartup": true,
    "libraryPath": "",
    "lockFile": "./scenefinder-daemon.pid"
  }
}
```

### Key settings

| Setting | Description |
|---------|-------------|
| `ai.url` | LM Studio (or OpenAI-compatible) API base URL — only the host/port is used; the chat-completions path is appended automatically |
| `ai.model` | Model name loaded in LM Studio |
| `media.root` | Mount root that stored `_movies/<year>/<name>` video keys are resolved against to find files for FFmpeg (required for frame extraction/search) |
| `ffmpeg.path` | Path to the FFmpeg binary |
| `ffmpeg.captureInterval` | Seconds between extracted frames (lower = more detail, slower) |
| `ffmpeg.keyframesOnly` | Decode only keyframes when indexing (default true). Each frame is the last keyframe before the middle of its interval, so up to half an interval after its timestamp, and extraction uses about 1/40 of the CPU of a full decode |
| `ffmpeg.outputDir` | Where extracted frames are written during indexing |
| `lancedb.path` | Path to the LanceDB vector database file |
| `lancedb.batchSize` | Scenes per batched LanceDB write |
| `search.dedupWindowSeconds` | Two hits from the same video whose segments start closer together than this collapse to the better-ranked one (default 40, ~2x captureInterval; set to 0 to disable) |
| `ingest.duplicateThreshold` | Mean pixel difference (0-255, 16x16 grayscale signature) below which a frame extends the open scene segment instead of starting a new one — no vision call, no extra embedding (default 10; higher = faster ingest, 0 disables) |
| `ingest.completionToleranceSeconds` | How close the last indexed scene must be to the movie's end for it to count as fully indexed (default 300; smaller = less slack for skipped end credits, larger = resumes sooner) |
| `ingest.extractAhead` | How many movies ffmpeg may extract ahead of the one being described (default 2). Frames are described while ffmpeg is still extracting them, and the next movies are extracted in the background so the vision model never waits between movies. Each extracted movie uses roughly 50 MB in `ffmpeg.outputDir` |
| `server.host` / `server.port` | Bind address/port for the MCP + image server (default `0.0.0.0:19720`) |
| `server.publicUrl` | Base URL clients can actually reach (e.g. `http://your-server.example.ts.net:19720`) — embedded in `image_url`s returned by the `search_scene` tool |
| `server.authToken` | Shared secret for `/mcp`, `/image` and `/status`. Leave empty to run without auth |
| `subtitles.enabled` | Daemon indexes subtitles, and the server offers `search_dialogue` (default false) |
| `subtitles.subsource.apiKey` | SubSource API key. Empty: only subtitles already on disk are indexed |
| `subtitles.dir` / `subtitles.retryDays` | Where fetched subtitles are kept (default `./data/subtitles`) / days before a movie without subtitles is looked up again (default 30) |
| `cache.dir` / `cache.maxAgeHours` | Where extracted frames are cached, and how long before they're evicted |
| `embedding.cacheDir` | Where the HuggingFace embedding model is downloaded to |
| `scheduler.enabled` | Nightly indexing on/off for the daemon (`npm run daemon`) |
| `scheduler.time` | Local time (24h `HH:MM`) the nightly pass runs (default `03:00`) |
| `scheduler.indexOnStartup` | Also run a full pass once at daemon startup (cheap when the library is fully indexed — completed movies are skipped) |
| `scheduler.libraryPath` | Directory the passes scan; empty defaults to `<media.root>/_movies` |
| `scheduler.lockFile` | Pid lock file preventing two daemons from fighting over the server port; empty disables |

## Usage

### Build

```bash
npm run build
```

### Index videos (extract frames, describe, embed)

```bash
npm run dev <path>
# or after build:
npm start <path>
```

`<path>` can be:
- A **video file** (e.g. `movie.mp4`)
- A **directory** (recursively finds all `.mp4`, `.mov`, `.mpv`, `.avi`, `.mkv`, `.webm`; year
  folders like `_movies/<year>/` are processed newest year first, so recently added movies are
  indexed soonest, and re-running over the library fills gaps latest-first)

The pipeline:
1. Extracts frames at the configured interval via FFmpeg.
2. Builds **scene segments**: a frame is sent to LM Studio for description (credits are
   auto-detected and skipped); a frame nearly identical to the previous one (MAD below
   `ingest.duplicateThreshold`) skips the model and extends the open segment instead. The
   movie's title and year are parsed from its `_movies/<year>/<name>` key and passed to the
   model as grounding context — it may name a character or actor only when highly confident,
   and never invents plot that isn't on screen.
3. Generates one embedding per segment (not per duplicate frame).
4. Stores one LanceDB row per segment: `start_seconds`/`end_seconds` span the scene in the movie,
   and `offset_seconds` (the segment start, i.e. the frame the description came from) is what
   seeking and thumbnails use. Videos are stored under a mount-independent `_movies/<year>/<name>`
   key, so the index keeps working when your media library's mount point changes (see `media.root`).

**Two queues:** extraction and description run side by side. The ffmpeg queue walks the library in
order, skips movies that are already indexed, and extracts the rest into a folder per movie under
`ffmpeg.outputDir`, staying up to `ingest.extractAhead` movies ahead. The vision-model queue
describes each movie's frames in order as soon as ffmpeg has written them, so the model starts on
a movie seconds after its extraction begins and moves straight on to the next movie when one
finishes. Frame folders left behind by a crashed run are removed on the next start.

**Resume:** indexing is restart-safe. When a video's ingestion finishes cleanly, a completion marker is written to LanceDB (keyed on the file's size and mtime); later passes skip marked videos without re-extracting frames or re-sending credits to the model, and any edit to the file invalidates the marker. Videos without a valid marker resume from the first frame past the end of the last stored segment, and ffmpeg seeks straight to that point instead of decoding the movie from the start — as a fallback, one is also treated as done when its last segment is within `ingest.completionToleranceSeconds` (default 300 s) of its ffprobe-reported duration. Frames that failed during a run (e.g. an LM Studio outage partway through a movie) are recorded in LanceDB with their offset in the movie and retried on the next pass even though they fall inside the already-indexed range; while any retry is pending, the completion shortcuts above are disabled until the movie goes through cleanly. Use `manage reindex` to force a full re-ingest from scratch.

### Search scenes

```bash
npm run search -- "a car driving through a city at night"
npm run search -- "the protagonist confronts the villain" --limit 10
```

> Note the `--` separator: without it npm swallows flags like `--limit` as its own arguments.
> `npm run manage` commands take no flags, so they don't need it.

Results are deduplicated twice over: near-duplicate frames never become separate rows (they extend
the segment built at ingest), and any remaining hits from the same video that start within
`search.dedupWindowSeconds` (default 40) of a better-ranked hit collapse at query time. The CLI
notes when hits were collapsed.

### Search dialogue

With subtitles indexed, movies can also be searched by what is said:

```bash
npm run search -- --dialogue "failure is not an option"
```

Exact quotes come first, then lines that share words or meaning.

Subtitles come from a `.srt` beside the movie, then an English text track inside the file, then
[SubSource](https://subsource.net) (free account; create an API key in its dashboard and set
`subtitles.subsource.apiKey`). A movie found in none of them is skipped and looked up again after
`subtitles.retryDays`. Fetched subtitles are kept in `subtitles.dir`, so re-indexing never downloads
them again.

```bash
npm run subtitles -- backfill --dry-run     # count where subtitles would come from
npm run subtitles -- backfill --limit 20    # try 20 movies
npm run subtitles -- backfill               # the whole library; safe to stop and run again
npm run subtitles -- backfill --video "apollo 13"   # look again for one movie
npm run subtitles -- status                 # movies without subtitles, and why
npm run subtitles -- import "apollo 13" file.srt    # use a file of your own
```

Set `subtitles.enabled` to `true` to have the daemon run the same pass at startup and every night,
and to offer the `search_dialogue` MCP tool. SubSource is limited to 7,200 requests a day, about
2,400 movies at three requests each; a pass that hits the limit continues at the next one.
Subtitles from SubSource or a `.srt` file may have been made for another release of the movie, so
their timing is reported as `unverified`. Extracting an embedded track reads the whole movie file.

### Manage the index

The index is no longer write-only. `npm run manage` provides:

```bash
npm run manage list                 # indexed videos: scene counts + time ranges
npm run manage check                # verify each indexed video's file still exists at media.root
npm run manage remove <video>       # delete a video's rows (file deleted/renamed on the NAS)
npm run manage reindex <video>      # remove, then re-ingest the resolved file
```

`<video>` is matched as a case-insensitive substring of the stored `_movies/<year>/<name>` key;
if it matches more than one video, the candidates are listed and nothing is deleted until you
narrow the match. Use `manage check` after moving or pruning your library to find entries whose
files have gone missing.

## MCP server

`src/server.ts` exposes the same search index over the network for MCP clients: a `search_scene`
tool (with paging and an optional per-movie filter), a `search_movies` tool for checking whether a
movie is in the library, a `list_indexed_movies` tool for browsing the full catalog, and an image
endpoint that lazily extracts and caches the corresponding frame the first time it's requested.

### Daemon: server + nightly indexer in one process

```bash
npm run daemon
```

The daemon bundles both sides into a single instance:

- **One shared LanceDB client** serves the server and the indexer, so there is no cross-process
  staleness to manage. The server still refreshes its table handle per request, so rows written by
  other processes (e.g. `npm run manage reindex`) become searchable immediately too.
- **Startup pass** (`scheduler.indexOnStartup`): scans the library once at boot and fills any gaps,
  newest year first. Movies already fully indexed are skipped, so a healthy library costs seconds.
- **Nightly pass** (`scheduler.time`, local time): rescans the library the same way, picking up new
  movies and resuming interrupted ones. Passes never overlap; if LM Studio is unreachable at pass
  time, the pass is skipped and retried at the next scheduled run.
- **Pid lock** (`scheduler.lockFile`): a second daemon refuses to start rather than fighting over
  `server.port`. Stale locks from crashed runs are cleaned up automatically.

On `SIGINT`/`SIGTERM` the daemon flushes any pending scene batch, closes the HTTP server, and
removes the lock file.

To keep it running across reboots, install [deploy/scenefinder.service](deploy/scenefinder.service)
as a systemd user service (no root needed). Edit `WorkingDirectory` and the node path in
`ExecStart` for your machine, then:

```bash
cp deploy/scenefinder.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now scenefinder
loginctl enable-linger "$USER"     # start at boot without logging in
journalctl --user -u scenefinder -f
```

### Deploy an update

On the server, in the service's checkout and as the service's user:

```bash
npm run deploy
```

This runs [deploy/deploy.sh](deploy/deploy.sh): `git pull --ff-only`, `npm install`,
`npm run build`, restart the systemd user service, then wait for `/status.json` to answer. If the
pull, install or build fails, the service is not restarted. Changes to
`deploy/scenefinder.service` are not installed automatically; copy the file again if it changed.

### Status page

```bash
# open in a browser (or curl it):
http://<server.publicUrl>/status
```

`/status` is a self-refreshing HTML page showing where the library stands: how many videos are
indexed, partially indexed, not started, or missing from disk, plus per-movie scene counts,
how far each is indexed, and its duration. While the daemon is indexing it also shows the live
pass state (reason, which movie is being processed, position in the pass) and when the next
nightly pass is due. For the movie in progress it shows the stage (extracting frames,
describing, saving), frames done out of total, new scenes, near-duplicates, credits skipped and
failures, the rate and an estimated finish time. Panels below list the latest scene
descriptions, recently finished movies and recent errors. The page refreshes every 5 s. Movies
are listed in the order the indexer works through them: newest year first. A movie counts as "indexed" when it carries a valid completion marker (or,
for videos indexed before markers existed, when its last scene is within
`ingest.completionToleranceSeconds` of its ffprobe-reported duration) — everything else with rows
is "partial" and will be resumed. `missing` means rows exist but the file is no longer at its
library path (pruned, renamed, or moved — see `npm run manage check`).

The same data as JSON lives at `/status.json` (used by the page itself). When `server.authToken` is
set, both require it: they show the movie list, recent scene descriptions and errors. Open
`/status?token=<token>` in a browser, or send an `Authorization: Bearer <token>` header.
Disk/index data is cached for 30 s; the daemon runtime state is always fresh. The
standalone server (`npm run server`) serves the page too, without the runtime section.

### Standalone server

```bash
npm run server
```

Runs just the HTTP server (no indexing) against the same LanceDB database — useful when indexing
happens elsewhere or via the CLIs.

This binds `server.host:server.port` (default `0.0.0.0:19720`). Set `server.publicUrl` in
`config.json` to a host/port your MCP client can actually reach — `0.0.0.0` isn't a valid
client-facing address, so this is used to build the `image_url` in tool results (e.g.
`http://your-server.example.ts.net:19720`).

If `server.authToken` is set, these endpoints require it:
- `/mcp` — `Authorization: Bearer <token>` header
- `/image/:id` — `?token=<token>` query parameter (so the URL is self-contained for whatever
  fetches it)
- `/status` and `/status.json` — either form; in a browser, open `/status?token=<token>`

Leaving `server.authToken` empty runs the server with no auth. Since it binds `0.0.0.0` by
default and can serve files from your media library, only do this on a trusted network.

### Wire up an MCP client

Point any Streamable HTTP–capable MCP client at `http://<server.publicUrl>/mcp`. For Claude Code,
add it via the CLI:

```bash
claude mcp add --transport http scenefinder http://your-server.example.ts.net:19720/mcp \
  --header "Authorization: Bearer <token>"
```

or drop it directly into `.mcp.json`:

```json
{
  "mcpServers": {
    "scenefinder": {
      "type": "http",
      "url": "http://your-server.example.ts.net:19720/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Omit the `headers`/`--header` block entirely if `server.authToken` is unset.

Once connected, calling `search_scene` (args: `query`, optional `limit`/`offset`/`video`) returns
each match's `video_path`, scene segment times (`start_seconds`/`end_seconds`, plus a `time_range`
string when the segment spans more than one frame), a representative `timestamp`/`offset_seconds`
to seek to, `description`, and an `image_url` — fetching that URL
returns the JPEG frame the description was written from (picked with the same FFmpeg sampling as
indexing, so up to half a `captureInterval` after `offset_seconds`), extracting it on first request
and serving the cached copy afterward.

The optional `video` argument restricts the search to one movie. It is matched case-insensitively
as a substring of the indexed video path, so `"apollo 13"` finds
`_movies/1995/Apollo 13 {tmdb-8916}.mp4` without spelling out the full filename. Zero or
multiple matches return an error listing what is available. Call `list_indexed_movies` (no args)
to see every indexed movie and its scene count.

This is designed to chain with other MCP servers: e.g. a movie-database MCP can resolve "Tom Hanks
walking in an airport" into candidate titles, each can be checked against the library with
`search_movies` (args: `query` — case-insensitive substring match, returns matching titles with
scene counts and a `found` flag), and confirmed ones passed to `search_scene` via `video` alongside
the scene query.

## Project structure

```
src/
  index.ts           # Indexing CLI entry point
  search.ts          # Search CLI entry point
  subtitles-cli.ts   # Subtitle CLI (backfill/status/import)
  image-route.ts     # /image/:id handler
  status-page.ts     # /status HTML
  manage.ts          # Index lifecycle CLI (list/check/remove/reindex)
  server.ts          # MCP + image server (startServer; standalone via direct run)
  daemon.ts          # Bundled daemon: server + nightly indexing in one process
  config/index.ts    # Configuration interface + defaults
  mcp/
    search-tool.ts   # search_scene, search_movies, list_indexed_movies MCP tools
    dialogue-tool.ts # search_dialogue MCP tool
  subtitles/         # Find, parse, chunk, store and search subtitles; pass.ts is the backfill
  pipeline/
    ingest.ts        # Frame extraction + describe + embed orchestration (shared by index/manage)
    embedding.ts     # Embedding generation (HuggingFace Transformers)
    image-processor.ts # Frame extraction helpers (indexing pipeline)
    frame-extractor.ts # On-demand single-frame extraction (search/server)
    frame-sampling.ts # Which frame stands for a timestamp (shared by indexing and /image)
    frame-cache.ts   # On-disk frame cache + eviction sweep
    lancedb.ts       # LanceDB vector store client
    lm-studio.ts     # LM Studio vision API client
    video-path.ts    # Mount-independent video path <-> key helpers
```

## Troubleshooting

- **"LM Studio is not reachable"** — Ensure LM Studio is running and the model is loaded. Check `ai.url` in `config.json`.
- **"No frames extracted"** — Verify FFmpeg is installed and `ffmpeg.path` points to the correct binary.
- **Empty search results** — Run the indexing pipeline first. The LanceDB database starts empty.
- **"Video file not found" at search time** — The stored `_movies/...` key could not be resolved. Check `media.root` in `config.json` points at the current mount of your movie library.

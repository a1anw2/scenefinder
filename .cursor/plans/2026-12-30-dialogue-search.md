# Dialogue search from subtitles

Date: 2026-12-30
Status: built; backfill not yet run on the server

## Goal

Find a moment in a movie by what is said ("Houston, we have a problem", or "the one where he
explains the heist plan") and get back the movie, the timestamp, the lines and a frame. English
subtitles are fetched once per movie, kept on disk, and indexed in LanceDB. A movie with no
subtitles on disk or on SubSource is simply not searchable by dialogue.

Out of scope: speaker names (subtitles rarely carry them), other languages, transcribing audio.

## Where subtitles come from

Try in order and stop at the first usable one:

1. **Sidecar file** next to the movie (`<name>.srt`, `<name>.en.srt`).
2. **Embedded text track**, read with ffprobe and extracted with ffmpeg (`subrip`, `ass`,
   `mov_text`). Already in sync with the file. Image tracks (PGS, VobSub) are skipped: they need OCR.
3. **SubSource API**, for everything else. If it has nothing, record `not_found` and move on.

No other provider (decided 2026-12-30).

### SubSource calls

Base `https://api.subsource.net/api/v1`, key in the `X-API-Key` header. Three requests per movie:

1. `GET /movies/search?searchType=text&q=<title>`: accept only a result whose title matches after
   normalizing case and punctuation and whose `releaseYear` equals our folder year. If none or
   several match, record `not_found` with the reason; never guess.
2. `GET /subtitles?movieId=<id>&language=english&limit=100`
3. `GET /subtitles/<id>/download`: an archive. Read it in memory with size limits, take the `.srt`,
   and never write paths taken from the archive.

The API can also search by IMDb id, which is more exact, but our filenames carry TMDB ids. Add a
TMDB lookup to convert them only if title and year miss too many movies.

### Choosing and checking a download

- Prefer files whose frame rate matches the movie. Rank `foreignParts` files last instead of skipping
  them: SubSource sets it on complete subtitles too. Prefer ones that are not for the hearing impaired.
- Reject a file with cues past the end of the movie (ffprobe duration), or with very few cues, and
  try the next candidate, up to 3.
- Our filenames do not say which release a movie is, so timings may be offset or drift (a 25 fps
  subtitle on a 23.976 fps movie ends about 4% early). Store `sync: exact` for embedded tracks and
  `unverified` for the rest, and return it in results.

## Backfill

The backfill and the nightly update are the same pass: walk the library newest year first, skip
movies that `subtitle_status` says are done, process the rest. The first run is the backfill; later
runs pick up new movies and retry old `not_found` ones.

- **Scope:** every movie file in the library, including those whose scenes are already fully
  indexed.
- **Two stages:** first index everything already on disk (no API calls), then go to SubSource for
  what is left.
- **Speed:** the free limits are reported as 60 requests a minute, 1,800 an hour and 7,200 a day. At
  three requests a movie that is at most 600 movies an hour and 2,400 a day. The client paces itself
  under all three limits, and on a 429 waits until the reset time or ends the pass.
- **Restartable:** status is written after each movie, so a stop or crash loses at most one movie.
  Replace a movie's old dialogue rows before writing new ones, so a retry never duplicates them.
- **Outage is not "not found":** network errors, bad keys and rate limits leave the movie pending.
  Stop the pass after 5 such errors in a row.
- **Commands:** `npm run subtitles -- backfill --dry-run` counts movies by where their subtitles
  would come from (sidecar, embedded, needs SubSource) without calling the API or writing.
  `--limit 20` does a trial batch. `backfill` alone runs it all; otherwise the daemon does it.
- A lock file stops the command and the daemon from running the pass at the same time.

## Storage

- **Raw files:** `data/subtitles/`, one normalized UTF-8 `.srt` per movie, added to `.gitignore`.
  Changing the chunking later must never cost a second download.
- **`dialogue` table:** `id` (`dlg_<uuid>`), `vector` (384, same MiniLM model), `text`,
  `video_path` (same `_movies/<year>/<name>` key as scenes), `start_seconds`, `end_seconds`,
  `cues_json` (each line with its own start time), `sync`.
- **`subtitle_status` table:** `video_path`, file size and mtime, `state`
  (`indexed | not_found | rejected | error`), `source`, `sync`, `provider_file_id`, `checked_at`,
  `reason`, `index_version`. `not_found` is retried after 30 days. A changed movie file is checked again.
  Raising `index_version` re-chunks from the files on disk.

**Chunks:** join consecutive cues up to about 20 seconds or 60 words, breaking at a pause over 4
seconds. Repeat the last cue at the start of the next chunk, unless there was a pause, so a quote
that crosses the boundary is still found. Strip markup, sound descriptions (`[door slams]`), lyric
marks and subtitle-site adverts.

**Indexes:** full-text on `text` with word positions, no stemming, stop words kept (otherwise "to be
or not to be" disappears).

## Search

New MCP tool `search_dialogue(query, limit, offset, video?)`:

1. Exact phrase matches first.
2. Then keyword and vector results merged by rank, for misremembered quotes and "talks about X".
3. Collapse overlapping chunks from the same movie.

Each result has the movie, the matching line's own timestamp, surrounding lines, `sync`, and an
`image_url`. `search_scene` stays as it is; its description will point to the new tool for quotes.
CLI: `npm run search -- --dialogue "..."`.

Checked on 2026-12-30 with the installed `@lancedb/lancedb` 0.42.1 on a four-row table: phrase
search, keyword search with a movie filter, and finding rows added after the index was built all
work. The hybrid query ran, but its row order did not follow its scores, so sort explicitly or
merge the two lists in our own code.

## Code changes

New files, because `ingest.ts` (1,312 lines), `lancedb.ts` (520) and `server.ts` (514) are already
over the 400-line limit:

| File | Job |
|---|---|
| `src/subtitles/local-source.ts` | Sidecar and embedded tracks |
| `src/subtitles/subsource.ts` | API client: search, list, download, pacing |
| `src/subtitles/candidates.ts` | Match the movie, choose and check a subtitle |
| `src/subtitles/parse.ts` | SRT to clean cues |
| `src/subtitles/chunk.ts` | Cues to chunks |
| `src/subtitles/dialogue-store.ts` | The two tables and their queries |
| `src/subtitles/pass.ts` | Backfill and nightly pass: find, check, save, index |
| `src/subtitles-cli.ts` | `npm run subtitles` |
| `src/mcp/dialogue-tool.ts` | `search_dialogue` |

Changes to existing code:

- **Daemon:** run the subtitle pass on the same startup and nightly triggers, but as its own job.
  The scene pass skips movies already marked complete and gives up when LM Studio is down; neither
  should stop subtitles. It must stop cleanly on shutdown.
- **`/image/:id`:** look up `dlg_` ids in the dialogue table and extract the frame at the line's
  time. Move the image handler out of `server.ts` in the same change.
- **Manage:** `remove` also deletes dialogue and the saved file. `reindex` rebuilds scenes only and
  keeps dialogue. Add `subtitles <video>` to retry one movie, or index a given `.srt` by hand.
- **Optimize:** compact the two new tables after a pass.
- **Status page:** counts by state and source, backfill progress, last error.
- **Config:** `subtitles: { enabled, language: "en", dir, retryDays, subsource: { apiKey } }`.
  Off by default. The key stays in `config.json`, which is gitignored, and never appears in logs or
  on the status page. With no key, only subtitles already on disk are indexed.

## Steps

1. **Subtitles on disk, end to end.** Parser, chunker, tables, `search_dialogue`, images, CLI, and
   `backfill --dry-run`. Works without an API key.
2. **SubSource.** Client, matching, checks, pacing. Run `backfill --limit 20` on the server and
   compare timings with the videos by hand.
3. **Full backfill,** then turn on the daemon job. Status page, manage commands, README.

Tests: parser (encodings, markup, adverts), chunker (pauses, overlap), movie matching (same title in
different years, punctuation), candidate choice and rejection, archive limits, pacing and 429,
backfill stop and resume without duplicates, and search on a small real LanceDB table (exact quote
first, movie filter, paging).

## Confirmed with a real key (2026-12-30)

- Limits are 60 a minute, 1,800 an hour and 7,200 a day; downloads show no separate cap.
- Downloads are zip files holding an `.srt`. Listings include frame rate, rating and download count.
- `tmdbId` is filled in for some movies only, so it is used when present and title and year otherwise.

Not confirmed: whether SubSource's terms allow a bulk backfill (its site blocks automated reading).

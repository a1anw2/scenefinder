/** Renders the self-refreshing /status HTML page from a status snapshot. */
import type { StatusSnapshot } from './status.js';

export function renderStatusPage(snap: StatusSnapshot): string {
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
  .badge.incomplete, .badge.error, .badge.no-frames { background: #3a1c1c; color: #e06c6c; }
  .muted { color: #8b929e; }
  .bar { height: 8px; background: #2c313a; border-radius: 4px; overflow: hidden; margin: 6px 0; }
  .bar { position: relative; }
  .bar > div { position: absolute; left: 0; top: 0; height: 100%; background: #e0b64f; }
  .bar > div.ready { background: #5b4a22; }
  .sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; margin-top: 10px; padding-top: 10px; border-top: 1px solid #2c313a; }
  .side h3 { font-size: 12px; text-transform: uppercase; color: #8b929e; margin: 0 0 4px; }
  .side .title { font-weight: 600; }
  ul.queue { list-style: none; margin: 6px 0 0; padding: 0; }
  ul.queue li { padding: 4px 0; font-size: 13px; }
  .stats { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 13px; }
  .activity { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .panel { background: #1e222a; border: 1px solid #2c313a; border-radius: 8px; padding: 10px 14px; }
  .panel h2 { font-size: 12px; text-transform: uppercase; color: #8b929e; margin: 0 0 6px; }
  .panel ul { list-style: none; margin: 0; padding: 0; }
  .panel li { padding: 4px 0; border-bottom: 1px solid #262b33; font-size: 13px; }
  .panel li:last-child { border-bottom: 0; }
  .err { color: #e06c6c; }
</style>
</head>
<body>
<h1>Scene Finder</h1>
<div class="meta" id="meta">Loading…</div>
<div class="runtime" id="runtime"></div>
<div class="chips" id="chips"></div>
<div id="subtitles"></div>
<div class="activity" id="activity"></div>
<table>
  <thead><tr><th>State</th><th>Movie</th><th style="text-align:right">Scenes</th><th style="text-align:right">Indexed through</th><th style="text-align:right">Duration</th></tr></thead>
  <tbody id="rows"></tbody>
</table>
<!-- The data must come before the script that reads it: an inline script runs as soon as it is
     parsed, before any later element exists. -->
<script type="application/json" id="boot">${data.replace(/</g, '\\u003c')}</script>
<script>
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (s) => {
  if (s == null) return '—';
  const t = Math.floor(s), h = Math.floor(t/3600), m = Math.floor((t%3600)/60), sec = t%60;
  return h > 0 ? h + 'h ' + String(m).padStart(2,'0') + 'm' : m + 'm ' + String(sec).padStart(2,'0') + 's';
};
const pct = (a, b) => (b > 0 ? Math.min(100, Math.round((a / b) * 100)) : 0);
const bar = (p) => '<div class="bar"><div style="width:' + p + '%"></div></div>';
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
const since = (iso, now) => (iso ? Math.max(0, (now - new Date(iso).getTime()) / 1000) : 0);
const STAGES = { 'waiting-for-frames': 'Waiting for ffmpeg', describing: 'Describing frames', saving: 'Saving scenes' };
const bar2 = (done, ready) => '<div class="bar"><div class="ready" style="width:' + ready + '%"></div><div style="width:' + done + '%"></div></div>';
function renderMovie(m, now) {
  if (!m) return '<div class="side"><h3>Vision model</h3><div class="muted">Idle — waiting for ffmpeg to queue a movie.</div></div>';
  const mins = since(m.startedAt, now) / 60;
  const rate = mins > 0.25 && m.framesDone > 0 ? m.framesDone / mins : null;
  const left = rate ? Math.max(0, m.framesTotal - m.framesDone) / rate * 60 : null;
  const approx = m.framesTotalExact ? '' : '~';
  return '<div class="side"><h3>Vision model</h3><div class="title">' + esc(m.videoPath) + '</div>' +
    '<div class="muted">' + esc(STAGES[m.stage] || m.stage) + ' · started ' + clock(m.startedAt) +
    ' (' + fmt(since(m.startedAt, now)) + ' ago)' +
    (m.durationSeconds ? ' · length ' + fmt(m.durationSeconds) : '') +
    (m.resumeFromSeconds != null ? ' · resumed from ' + fmt(m.resumeFromSeconds) : '') + '</div>' +
    bar2(pct(m.framesDone, m.framesTotal), pct(m.framesExtracted, m.framesTotal)) +
    '<div class="stats"><span><b>' + m.framesDone + '</b> of ' + approx + m.framesTotal + ' frames described</span>' +
    '<span>' + m.framesExtracted + ' extracted</span>' +
    '<span>' + m.scenes + ' new scenes</span><span>' + m.nearDuplicates + ' near-duplicates</span>' +
    '<span>' + m.credits + ' credits skipped</span>' +
    '<span' + (m.failed ? ' class="err"' : '') + '>' + m.failed + ' failed</span>' +
    (rate ? '<span>' + rate.toFixed(1) + ' frames/min</span>' : '') +
    (left != null ? '<span>about ' + fmt(left) + ' left (done ~' + clock(new Date(now + left * 1000).toISOString()) + ')</span>' : '') +
    '</div></div>';
}
function renderQueue(rt, now) {
  const q = rt.extractQueue || [];
  const items = q.map((e, i) => {
    const pos = e.durationSeconds && e.throughSeconds != null ? pct(e.throughSeconds, e.durationSeconds) : 0;
    const state = e.state === 'extracting'
      ? 'extracting — ' + fmt(e.throughSeconds) + (e.durationSeconds ? ' of ' + fmt(e.durationSeconds) + ' (' + pos + '%)' : '') + ', ' + e.frames + ' frames'
      : e.state === 'extracted'
        ? 'extracted — ' + e.frames + ' frames ready'
        : '<span class="err">failed: ' + esc(e.error || '') + '</span>';
    return '<li><span class="muted">' + (i === 0 ? 'with model' : 'queued #' + i) + '</span> · ' + esc(e.videoPath.split('/').slice(-2).join('/')) +
      '<br><span class="muted">' + state + '</span>' + (e.state === 'extracting' ? bar(pos) : '') + '</li>';
  }).join('');
  const extracting = q.some((e) => e.state === 'extracting');
  const full = q.length > (rt.extractAhead ?? 0);
  const status = extracting ? 'Running' : full ? 'Paused — ' + (rt.extractAhead ?? 0) + ' movie(s) ready ahead of the model' : 'Finding the next movie to extract…';
  return '<div class="side"><h3>ffmpeg queue</h3><div class="muted">' + status + '</div><ul class="queue">' + items + '</ul></div>';
}
function renderActivity(a) {
  if (!a) return '';
  const scenes = a.recentScenes.map((s) =>
    '<li><span class="muted">' + clock(s.at) + ' · ' + esc(s.videoPath.split('/').pop()) + ' @ ' + fmt(s.offsetSeconds) + '</span><br>' +
    esc(s.description.length > 220 ? s.description.slice(0, 220) + '…' : s.description) + '</li>').join('');
  const movies = a.recentMovies.map((m) =>
    '<li><span class="badge ' + esc(m.outcome) + '">' + esc(m.outcome) + '</span> ' + esc(m.videoPath.split('/').slice(-2).join('/')) +
    '<br><span class="muted">' + clock(m.finishedAt) + ' · ' + m.scenes + ' new scenes · ' + fmt(m.elapsedSeconds) +
    (m.failedFrames ? ' · <span class="err">' + m.failedFrames + ' failed frames</span>' : '') + '</span></li>').join('');
  const errors = a.recentErrors.map((e) =>
    '<li><span class="muted">' + clock(e.at) + ' · ' + esc(e.videoPath.split('/').pop()) + '</span><br><span class="err">' + esc(e.message) + '</span></li>').join('');
  return '<div class="panel"><h2>Latest scenes</h2><ul>' + (scenes || '<li class="muted">None yet in this run.</li>') + '</ul></div>' +
    '<div class="panel"><h2>Finished movies</h2><ul>' + (movies || '<li class="muted">None yet in this run.</li>') + '</ul></div>' +
    (errors ? '<div class="panel"><h2>Recent errors</h2><ul>' + errors + '</ul></div>' : '');
}
function renderSubtitles(s) {
  if (!s) return '';
  const p = s.progress;
  const sources = Object.entries(s.bySource).map(([k, n]) => n + ' ' + esc(k)).join(', ');
  return '<div class="runtime"><span class="dot ' + (p.running ? 'run' : 'idle') + '"></span><b>Dialogue</b> — ' +
    s.indexed + ' movies searchable' + (sources ? ' (' + sources + ')' : '') + ', ' + s.withoutSubtitles + ' without subtitles' +
    (p.running ? '<br><span class="muted">' + (p.stage === 'subsource' ? 'Fetching from SubSource' : 'Reading subtitles on disk') +
      ' · ' + p.done + ' of ' + p.total + ' done · ' + esc(p.currentVideo || '') + '</span>' : '') +
    (p.lastError ? '<br><span class="err">' + p.failed + ' failed, last: ' + esc(p.lastError) + '</span>' : '') + '</div>';
}
function render(snap) {
  const now = new Date(snap.generatedAt).getTime();
  document.getElementById('meta').textContent =
    'Library: ' + (snap.libraryPath || '<not configured>') +
    ' · updated ' + new Date(snap.generatedAt).toLocaleTimeString() +
    ' · refreshes every 5 s';
  const rt = snap.runtime;
  const ps = rt && rt.passStats;
  const passLine = ps
    ? '<div class="muted">This pass (started ' + clock(rt.passStartedAt) + '): ' + ps.indexed + ' indexed, ' +
      ps.alreadyIndexed + ' already indexed, ' + ps.incomplete + ' incomplete, ' + ps.failed + ' failed</div>'
    : '';
  document.getElementById('runtime').innerHTML = !rt
    ? '<span class="dot idle"></span>Standalone server — no indexing runtime attached.'
    : rt.passRunning
      ? '<span class="dot run"></span><b>Indexing pass running (' + esc(rt.reason || '') + ')</b>' +
        (rt.currentIndex ? ' — movie ' + rt.currentIndex + ' of ' + (rt.currentCount ?? '?') : '') +
        passLine + '<div class="sides">' + renderMovie(rt.movie, now) + renderQueue(rt, now) + '</div>'
      : '<span class="dot idle"></span>No pass running.' +
        (rt.nextPassAt ? ' Next nightly pass: ' + new Date(rt.nextPassAt).toLocaleString() : ' Scheduling disabled.') +
        (rt.lastPassFinishedAt ? '<br><span class="muted">Last pass: ' + esc(rt.lastPassSummary || '') + ' (' + new Date(rt.lastPassFinishedAt).toLocaleString() + ')</span>' : '') +
        passLine;
  document.getElementById('subtitles').innerHTML = renderSubtitles(snap.subtitles);
  document.getElementById('activity').innerHTML = renderActivity(rt && rt.activity);
  const t = snap.totals;
  document.getElementById('chips').innerHTML =
    '<div class="chip"><b>' + t.videos + '</b>videos</div>' +
    '<div class="chip indexed"><b>' + t.indexed + '</b>indexed</div>' +
    '<div class="chip partial"><b>' + t.partial + '</b>partial</div>' +
    '<div class="chip not-started"><b>' + t.notStarted + '</b>not started</div>' +
    '<div class="chip missing"><b>' + t.missing + '</b>missing</div>' +
    '<div class="chip"><b>' + t.scenes + '</b>scene segments</div>' +
    '<div class="chip' + (t.failedFrames ? ' missing' : '') + '"><b>' + (t.failedFrames ?? 0) + '</b>failed frames to retry</div>';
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
setInterval(refresh, 5000);
</script>
</body>
</html>`;
}

'use strict';

/* ============================================================================
   Fortnite 2D replay viewer -- front end.
   Talks to /api, then renders the parsed model on a canvas with playback.
   ==========================================================================*/

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, u) => a + (b - a) * u;
const fmtTime = (s) => {
  s = Math.max(0, Math.round(s));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
};

const fmtGriefTime = (s) => {
  const seconds = Math.max(0, Math.round(s));
  return `${fmtTime(seconds)} (${seconds}s)`;
};

/* The clock. Fortnite's own replay viewer starts its timeline back in the pre-game lobby, so the game itself begins
   ~30 s in (33 s in one real replay; how long the lobby lasts varies per game). Our timeline starts at the game
   start instead (model.time.begin). Every time in the model is on the match clock (demo time + meta.clockOffset),
   so the replay viewer's clock is simply t - clockOffset: show THAT everywhere (HUD, scrubber, kill lists, jump-to-
   time, graph), so "13:44" here is "13:44" in the Fortnite replay. */
const clockOffset = () => (model && model.meta && model.meta.clockOffset) || 0;
const gameClock = (t) => t - clockOffset();
/** The scrubber's left edge: the game start (older models without it start at the first player). */
const beginT = () => (model.time.begin != null ? model.time.begin : model.time.start);

/* The map image (Chapter 7 "Hera" island, the current 2048px render from
   fortnite-api.com) and its calibration to build-42 world coordinates. These
   bounds span the image edge-to-edge. The X and Y world spans differ (the map
   render is NOT square in world units) -- calibrating with one scale for both
   axes leaves a drift that grows with distance. Fitted per-axis through two
   user-verified points (Green Hill Zone and a SW launch pad). If Fortnite
   changes the map, refit these by hand: take two landmarks far apart in BOTH x
   and y, note a player's world position at each, and solve each axis
   separately. NOTE: the storm `Radius` value is on a different scale than
   positions -- don't derive map scale from it. */
const MAP_SRC = '/maps/hera.png'; // absolute: deep links live at /<code>/<who>
const MAP_BOUNDS = { minX: -141696, maxX: 159672, minY: -149469, maxY: 150677 };

/* Death-cause codes -> short labels (EDeathCause). Best-effort; unknowns show
   the number. Only used for the kill feed wording. */
const DEATH_CAUSE = {
  0: 'default', 1: 'fall', 2: 'pistol', 3: 'shotgun', 4: 'AR', 5: 'SMG', 6: 'sniper',
  7: 'melee', 8: 'explosive', 14: 'storm', 15: 'fall', 22: 'melee', 23: 'bleed out',
  24: 'gas', 25: 'trap', 34: 'car', 41: 'DBNO timeout',
};

let model = null;
let mapImg = new Image();
let mapReady = false;

/* Map picture registry (src/maps.js): one background image per Fortnite build, uploaded from the
   admin Maps panel. Calibration (MAP_BOUNDS above) never changes with it -- only the picture does,
   so player dots land in the same place on every build's image. Fetched once; startLoad() awaits
   it before the first replay opens so the right picture is there from the start. */
let mapRegistry = { maps: [] };
const mapRegistryReady = fetch('/api/maps').then((r) => r.json()).then((j) => { mapRegistry = j; }).catch(() => {});

/** Build strings compare numerically part-by-part ("42.9" < "42.20"), not as plain text. */
function cmpBuild(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** The map picture for this replay's Fortnite build: an exact admin-uploaded match, else the
 *  closest OLDER one (the picture that was actually live then, so it still changes at the right
 *  point instead of jumping straight to the newest upload), else -- if the replay predates every
 *  upload -- the oldest one we have. Only when NOTHING has ever been uploaded does this fall back
 *  to the single bundled default, so once the admin starts curating builds it's always used. */
function mapSrcFor(meta) {
  const maps = mapRegistry.maps || [];
  if (!maps.length) return MAP_SRC;
  const urlFor = (m) => `/api/maps/${encodeURIComponent(m.build)}/image`;
  const build = meta && meta.build;
  if (build) {
    const exact = maps.find((x) => x.build === build);
    if (exact) return urlFor(exact);
    const older = maps.filter((x) => cmpBuild(x.build, build) <= 0).sort((a, b) => cmpBuild(b.build, a.build))[0];
    if (older) return urlFor(older);
  }
  return urlFor(maps.slice().sort((a, b) => cmpBuild(a.build, b.build))[0]);
}

/* ---------------------------------------------------------------------------
   Loading a replay -- shared by the board (board.js) and #<code> deep links.
   The home screen itself (the board) lives in board.js.
   ------------------------------------------------------------------------- */
let loadingCode = null;

/* One shared error toast for every screen (sign-in, guest, board, loading). */
let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 7000);
}
window.showToast = showToast;

/* ---- Site switches (server: /api/settings, set by the admin in the Accounts panel) ----------------------------------
   Right now just one: whether everyone gets the Detect Griefing button. Switched off, only admins keep it (its own title
   says so). The detection runs in this page, so this hides the feature -- it doesn't police it. */
let features = { griefingEnabled: true, admin: false };
const griefingAvailable = () => features.griefingEnabled || features.admin;
function applyFeatures() {
  const b = $('btn-wkey');
  const adminOnly = !features.griefingEnabled && features.admin;
  b.hidden = !griefingAvailable();
  b.classList.toggle('admin-only', adminOnly);
  b.title = adminOnly
    ? 'Detect suspected griefing — switched off for everyone else (Accounts panel)'
    : 'Detect suspected griefing: w-keying, and third partying off spawn';
  if (!griefingAvailable() && wkOpen) setWkOpen(false);
}
async function loadFeatures() {
  try {
    const r = await fetch('/api/settings');
    if (r.ok) {
      const j = await r.json();
      features = { griefingEnabled: j.griefingEnabled !== false, admin: !!j.admin };
    }
  } catch { /* offline / old server: keep what we had */ }
  applyFeatures();
}
window.refreshFeatures = loadFeatures;
loadFeatures();

async function startLoad(rawCode) {
  const code = String(rawCode || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  if (!/^[0-9a-f]{32}$/.test(code)) {
    showToast('That code should be 32 hex characters.');
    return;
  }
  if (loadingCode) return; // one at a time
  loadingCode = code;
  $('toast').hidden = true;
  $('loading').hidden = false;
  setLoading(2, 'Requesting…');

  try {
    const r = await fetch('/api/replays', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'request failed');

    // Poll
    for (;;) {
      const s = await fetch(`/api/replays/${code}/status`).then((x) => x.json());
      setLoading(s.progress, phaseLabel(s));
      if (s.status === 'done') break;
      if (s.status === 'error') throw new Error(s.error || 'parse failed');
      await new Promise((res) => setTimeout(res, 700));
    }

    setLoading(100, 'Loading model…');
    const m = await fetch(`/api/replays/${code}/model`).then((x) => x.json());
    m.__code = code;
    await mapRegistryReady;
    enterViewer(m);
    recentRemember(localStorage,code,m.meta,Date.now());
  } catch (err) {
    $('loading').hidden = true;
    loadingCode = null;
    showToast(String(err.message || err));
  }
}
window.startLoad = startLoad;

function phaseLabel(s) {
  if (s.status === 'downloading') return `Downloading replay… ${s.progress}%`;
  if (s.status === 'parsing') return s.progress < 16
    ? 'Building the parser (first run only, ~30–60s)…'
    : `Parsing replay… ${s.progress}%`;
  return s.phase || s.status;
}
function setLoading(pct, text) {
  $('loading-bar').style.width = `${clamp(pct, 0, 100)}%`;
  $('loading-phase').textContent = text;
}
$('loading-cancel').onclick = () => location.reload();

// Deep link: #<code> -- on first load and whenever the hash changes to a code
// while we're still on the home screen.
function tryHashLoad() {
  const h = location.hash.replace('#', '').trim().toLowerCase();
  if (/^[0-9a-f]{32}$/.test(h) && $('viewer').hidden) startLoad(h);
}
tryHashLoad();
window.addEventListener('hashchange', tryHashLoad);

/* Deep link: /<replay code> or /<replay code>/<epic id or name>.
   The server (server.js) hands the app to any such path; here we start the download + parse right away and remember who
   to look for. When the replay opens (enterViewer) that player is selected and followed from the moment they land. */
const DEEP_LINK = /^\/([0-9a-f]{32})(?:\/([^/]+))?\/?$/i;
const deepLink = location.pathname.match(DEEP_LINK);
let pendingFocus = null;
if (deepLink) {
  pendingFocus = deepLink[2] ? decodeURIComponent(deepLink[2]).trim() : null;
  startLoad(deepLink[1].toLowerCase());
}

/* ---------------------------------------------------------------------------
   Viewer
   ------------------------------------------------------------------------- */
const cv = $('stage');
const ctx = cv.getContext('2d');
let W = 0, H = 0, DPR = 1;

const cam = { x: 0, y: 0, zoom: 1 };
let camTween = null; // a fly-to in progress: { t0, dur, from, to }
let holdCam = false; // set by a jump-to-kill: don't drift back toward the storm circle
let cal = null; // {ox, oy, wppuX, wppuY}: where the map image sits, in world units
const play = { t: 0, playing: false, speed: 1, follow: null };
let selected = null;
let hovered = null;
const ui = { names: true, shots: true }; // both start on (the ⚙ switches are synced to this below); Shots turns itself off for a replay with no fire data

function defaultCal() {
  const iw = mapImg.naturalWidth || 2048;
  const ih = mapImg.naturalHeight || 2048;
  const b = MAP_BOUNDS;
  return {
    ox: (b.minX + b.maxX) / 2,
    oy: (b.minY + b.maxY) / 2,
    wppuX: (b.maxX - b.minX) / iw,
    wppuY: (b.maxY - b.minY) / ih,
  };
}

function enterViewer(m) {
  model = m;
  window.MODEL = m; // handy for debugging
  window.DBG = { get cam() { return cam; }, get cal() { return cal; }, get play() { return play; },
    get selected() { return selected; }, get ui() { return ui; },
    stormAt: (t) => stormAt(t), posAt: (p, t) => posAt(p, t), worldToScreen,
    pick: (sx, sy) => pickPlayer(sx, sy), select: (p) => selectPlayer(p),
    swap: (dir) => swapTeammate(dir),
    render: () => { try { frame(performance.now()); } catch (e) { console.error(e); } },
    lockView: (x, y, z) => { framePending = false; cam.x = x; cam.y = y; cam.zoom = z; } };

  // Index / normalize
  m.players.forEach((p) => {
    p.endT = p.track.length ? p.track[p.track.length - 1][0] : 0;
    // "gone" = eliminated, or (no death recorded) the moment their data stops.
    p.goneT = p.death ? p.death.t : p.endT + 2;
    p.spawnT = p.track.length ? p.track[0][0] : Infinity;
  });
  m.byId = new Map(m.players.map((p) => [p.id, p]));
  findReboots(m);
  m.storm.sort((a, b) => a.startShrink - b.startShrink);

  // Cumulative damage-taken track per player (needs storm + tracks, both ready).
  m.players.forEach((p) => { p.dmg = computeDamage(p); });

  // Team grouping. `team` is the replay's TeamIndex. Bots are dropped from the
  // viewer entirely (they're AI filler, not players).
  m.roster = m.players.filter((p) => !p.isBot);
  m.botIds = new Set(m.players.filter((p) => p.isBot).map((p) => p.id));
  m.teams = new Map();
  for (const p of m.roster) {
    const key = p.team ?? -1;
    if (!m.teams.has(key)) m.teams.set(key, []);
    m.teams.get(key).push(p);
  }
  m.maxTeamSize = Math.max(1, ...[...m.teams.values()].map((a) => a.length));
  m.isSolo = m.maxTeamSize <= 1 || /solo/i.test(m.meta.playlist || '');
  annotateKills(m);
  restoreDropMap();

  // Shots need the parser's per-player `shots` (models parsed before that existed
  // are re-parsed by the server, so this only comes up for a replay with no fire data).
  const anyShots = m.roster.some((p) => p.shots && p.shots.length);
  $('btn-shots').disabled = !anyShots;
  $('btn-shots').title = anyShots
    ? 'Show a yellow line for half a second whenever someone fires'
    : 'This replay has no weapon-fire data';
  if (!anyShots && ui.shots) setShots(false);

  // Detect Griefing: W-Keying (team modes by knocks, solos by damage) and Third Partying offspawn.
  m.wk = null;
  m.os = null;
  m.osAims = null;
  m.hasShots = anyShots;
  applyFeatures(); // (sets the Detect Griefing button's title / visibility)
  loadFeatures();  // ...and re-read the switch, in case the admin changed it since this page loaded
  $('gr-tab-os').disabled = !anyShots; // both offspawn and "didn't fire" need the shot data
  const strict = [...$('wk-level').options].find((o) => o.value === 'strict');
  strict.disabled = !anyShots; // "didn't fire" needs the shot data
  if (!anyShots && $('wk-level').value === 'strict') $('wk-level').value = 'normal';
  const hasWindow = !!wkTimeWindow();
  $('wk-time').disabled = !hasWindow; // needs the storm data for zones 2 and 5
  $('wk-time-label').title = hasWindow
    ? `Only flag between Zone ${WK_ZONES.from} opening and Zone ${WK_ZONES.to} closing`
    : `This replay doesn't have Zone ${WK_ZONES.from} and Zone ${WK_ZONES.to} data, so the time rules can't apply`;

  focusKill = null;
  camTween = null;
  holdCam = false;
  setKillsOpen(false);
  setWkOpen(false);
  setGrTab('wkey');
  setTimeModalOpen(false);
  setSearchModalOpen(false);
  setSettingsOpen(false);
  surgeKey = null;

  ['home', 'auth', 'guest'].forEach((id) => { $(id).hidden = true; });
  $('loading').hidden = true;
  loadingCode = null;
  $('viewer').hidden = false;

  const mapSrc = mapSrcFor(m.meta);
  if (!mapImg.src.endsWith(mapSrc)) { mapReady = false; mapImg.src = mapSrc; }
  cal = defaultCal();
  play.t = beginT();
  play.playing = false;
  selected = null;

  $('mi-playlist').textContent = prettyPlaylist(m.meta.playlist);
  $('t-tot').textContent = fmtTime(gameClock(m.time.end));
  $('scrub').max = String(Math.round((m.time.end - beginT()) * 10));

  model.bus = computeBus(m);
  renderTimelineMarks();

  resize();
  frameFit();
  requestAnimationFrame(loop);
  // Autoplay a touch after the first drop.
  setPlaying(true);

  if (pendingFocus) { const who = pendingFocus; pendingFocus = null; focusFromLink(who); }

  // Feed what we just learned back to the board card (playlist, length, date).
  if (m.__code && window.Board) {
    window.Board.enrich(m.__code, {
      playlist: prettyPlaylist(m.meta.playlist),
      lengthMs: Number.isFinite(m.meta.lengthMs) ? m.meta.lengthMs : null,
      date: m.meta.utcMatchStart || m.meta.recordedUtc || null,
      players: Number.isFinite(m.meta.playerCount) ? m.meta.playerCount : null,
    });
  }
}

function prettyPlaylist(s) {
  if (!s) return 'Replay';
  return s.replace(/^Playlist_?/, '').replace(/_/g, ' ').replace(/\bFN\b/g, '').replace(/\s+/g, ' ').trim();
}

/* ---- sizing / camera ---- */
function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = cv.clientWidth; H = cv.clientHeight;
  cv.width = W * DPR; cv.height = H * DPR;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}
window.addEventListener('resize', resize);

function worldToScreen(x, y) {
  return [(x - cam.x) * cam.zoom + W / 2, (y - cam.y) * cam.zoom + H / 2];
}
function screenToWorld(sx, sy) {
  return [(sx - W / 2) / cam.zoom + cam.x, (sy - H / 2) / cam.zoom + cam.y];
}

/* Fit the view to the initial storm circle with a little margin. */
let framePending = false;
function frameFit() {
  if (W <= 1 || H <= 1) { framePending = true; return; }
  framePending = false;
  camTween = null;
  holdCam = false;
  // Fit the map image (plus a little margin) into the view.
  const mw = (mapImg.naturalWidth || 2048) * cal.wppuX;
  const mh = (mapImg.naturalHeight || 2048) * cal.wppuY;
  cam.x = cal.ox;
  cam.y = cal.oy;
  cam.zoom = Math.min(W / (mw * 1.04), H / (mh * 1.04));
}

/* ---------------------------------------------------------------------------
   Storm geometry at a given match-clock time
   ------------------------------------------------------------------------- */
function stormAt(t) {
  const ph = model.storm;
  if (!ph.length) return null;

  // Current (enforced) circle: piecewise between keyframes.
  let cur = { x: ph[0].center[0], y: ph[0].center[1], r: ph[0].radius };
  for (let i = 0; i < ph.length; i++) {
    const p = ph[i];
    if (t <= p.startShrink) break;
    if (t >= p.finishShrink) {
      cur = { x: p.nextCenter[0], y: p.nextCenter[1], r: p.nextRadius };
      continue;
    }
    const u = (t - p.startShrink) / (p.finishShrink - p.startShrink);
    cur = {
      x: lerp(p.center[0], p.nextCenter[0], u),
      y: lerp(p.center[1], p.nextCenter[1], u),
      r: lerp(p.radius, p.nextRadius, u),
    };
    break;
  }

  // Next circle preview + timer: the first phase not yet finished.
  let next = null, timerTo = null, shrinking = false, phaseNo = ph.length;
  for (let i = 0; i < ph.length; i++) {
    const p = ph[i];
    if (t < p.finishShrink) {
      next = { x: p.nextCenter[0], y: p.nextCenter[1], r: p.nextRadius };
      phaseNo = p.phase;
      if (t < p.startShrink) { timerTo = p.startShrink - t; shrinking = false; }
      else { timerTo = p.finishShrink - t; shrinking = true; }
      break;
    }
  }
  return { cur, next, timerTo, shrinking, phaseNo };
}

/* ---------------------------------------------------------------------------
   Storm Surge -- too many players left alive as a zone closes in. Not in the
   replay data at all (the game doesn't send a "surge is active" flag we can
   read); computed purely from zone timings + alive count, from rules the user
   supplied:
     - 5 s after zone N starts shrinking, if alive count > that zone's
       threshold, the WARNING shows. If the count is already at/under the
       threshold at that moment it stays off for zone N (can still trigger on
       a later zone).
     - 3 s after zone N finishes shrinking, if still above the threshold, it
       goes ACTIVE (ticks 25 dmg / 5 s in the real game) until enough players
       die to bring the count back to/under the threshold.
   Zone 1 never surges. This is a display-only indicator -- it doesn't feed the
   damage counters, which already reflect the replay's real recorded
   health/shield drops. */
const SURGE_THRESHOLD = { 2: 90, 3: 90, 4: 75, 5: 60, 6: 50 }; // zone -> alive-count threshold; 7+ below
const SURGE_WARN_DELAY = 5;  // seconds after a zone starts shrinking
const SURGE_ACTIVE_DELAY = 3; // seconds after a zone finishes shrinking
const surgeThreshold = (zone) => SURGE_THRESHOLD[zone] ?? (zone >= 7 ? 40 : null);

/** { state: 'warning'|'active', zone, threshold, alive } for time t, or null. */
function stormSurgeAt(t) {
  let result = null;
  for (const ph of model.storm) {
    const threshold = surgeThreshold(ph.phase);
    if (threshold == null) continue; // zone 1, or no rule for it
    if (t >= ph.startShrink + SURGE_WARN_DELAY && t < ph.finishShrink) {
      const alive = aliveCount(t);
      result = alive > threshold ? { state: 'warning', zone: ph.phase, threshold, alive } : null;
    } else if (t >= ph.finishShrink + SURGE_ACTIVE_DELAY) {
      const alive = aliveCount(t);
      result = alive > threshold ? { state: 'active', zone: ph.phase, threshold, alive } : null;
    }
  }
  return result;
}

let surgeKey = null; // `${zone}:${state}` of whatever's currently shown, so we can tell a genuinely new alert (incl. warning -> active) from a same-state re-render and only pop for the former
function renderSurgeBanner(t) {
  const s = stormSurgeAt(t);
  const el = $('surge-banner');
  const key = s ? `${s.zone}:${s.state}` : null;
  el.hidden = !s;
  if (!s) { surgeKey = null; return; }
  $('surge-title').textContent = s.state === 'active' ? 'Storm Surge Active' : 'Storm Surge Warning';
  el.title = `Zone ${s.zone} · ${s.alive} alive, above the ${s.threshold}-player threshold`;
  if (key !== surgeKey) {
    el.classList.remove('pop');
    void el.offsetWidth; // restart the CSS animation
    el.classList.add('pop');
  }
  surgeKey = key;
}

/* ---------------------------------------------------------------------------
   Battle bus -- inferred. Build-42 replays don't replicate the aircraft, but
   every player's highest-altitude sample right after their track starts sits
   on the bus at the moment they jumped. The bus flies a straight line at a
   constant speed, so a linear fit of x(t) and y(t) through those points
   reconstructs the whole flight path (fits at r^2 ~ 1.0 in practice).
   ------------------------------------------------------------------------- */
function linFit(pairs) {
  const n = pairs.length;
  if (n < 3) return null;
  let st = 0, sv = 0, stt = 0, stv = 0;
  for (const [t, v] of pairs) { st += t; sv += v; stt += t * t; stv += t * v; }
  const denom = n * stt - st * st;
  if (Math.abs(denom) < 1e-9) return null;
  const m = (n * stv - st * sv) / denom;
  return { m, c: (sv - m * st) / n };
}

function computeBus(m) {
  const pts = [];
  for (const p of m.players) {
    const tr = p.track;
    if (!tr || !tr.length) continue;
    const cut = tr[0][0] + 6;
    let hi = tr[0];
    for (const s of tr) { if (s[0] > cut) break; if (s[3] > hi[3]) hi = s; }
    pts.push(hi); // [t, x, y, z, flags, yaw]
  }
  if (pts.length < 6) return null;

  // Keep only the samples near bus altitude (drop anyone already gliding low,
  // or auto-dropped at the end of the route).
  const maxZ = Math.max(...pts.map((p) => p[3]));
  const near = pts.filter((p) => p[3] > maxZ - 12000);
  const ts = near.map((p) => p[0]);
  if (near.length < 5 || Math.max(...ts) - Math.min(...ts) < 3) return null;

  const fx = linFit(near.map((p) => [p[0], p[1]]));
  const fy = linFit(near.map((p) => [p[0], p[2]]));
  if (!fx || !fy) return null;
  const speed = Math.hypot(fx.m, fy.m);
  if (speed < 2000 || speed > 20000) return null; // Fortnite bus ~7500 u/s

  // Time range while the bus is over a generously padded map rectangle
  // (parametric slab clip). One axis can be near-flat -> its bounds go to
  // +/-Infinity and the other axis constrains, which is correct.
  const b = MAP_BOUNDS, pad = 70000;
  const sx = [(b.minX - pad - fx.c) / fx.m, (b.maxX + pad - fx.c) / fx.m].sort((a, c) => a - c);
  const sy = [(b.minY - pad - fy.c) / fy.m, (b.maxY + pad - fy.c) / fy.m].sort((a, c) => a - c);
  const tIn = Math.max(sx[0], sy[0]);
  const tOut = Math.min(sx[1], sy[1]);
  if (!Number.isFinite(tIn) || !Number.isFinite(tOut) || tOut <= tIn) return null;

  return {
    at: (t) => [fx.m * t + fx.c, fy.m * t + fy.c],
    tIn, tOut, speed,
    heading: Math.atan2(fy.m, fx.m),
  };
}

function drawBus() {
  const bus = model.bus;
  if (!bus) return;
  const t = play.t;

  // Flight path: visible while the bus flies and briefly after it leaves.
  if (t < bus.tOut + 45) {
    const [ax, ay] = bus.at(bus.tIn);
    const [bx, by] = bus.at(bus.tOut);
    const [x0, y0] = worldToScreen(ax, ay);
    const [x1, y1] = worldToScreen(bx, by);
    ctx.save();
    ctx.setLineDash([3, 8]);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.strokeStyle = 'rgba(255, 221, 138, 0.5)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  // The bus itself, only while it's actually crossing the map.
  if (t < bus.tIn || t > bus.tOut) return;
  const [wx, wy] = bus.at(t);
  const [sx, sy] = worldToScreen(wx, wy);

  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(bus.heading); // local +x = direction of travel
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 4;
  ctx.beginPath();
  ctx.roundRect(-13, -5.5, 26, 11, 3);
  ctx.fillStyle = '#ffd23f';
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.lineWidth = 1.3;
  ctx.strokeStyle = 'rgba(0,0,0,0.65)';
  ctx.stroke();
  ctx.beginPath(); // nose
  ctx.moveTo(13, -5.5); ctx.lineTo(18.5, 0); ctx.lineTo(13, 5.5); ctx.closePath();
  ctx.fillStyle = '#ffd23f';
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  ctx.font = '600 10px system-ui';
  ctx.textAlign = 'center';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.6)';
  ctx.strokeText('BUS', sx, sy - 12);
  ctx.fillStyle = 'rgba(255, 238, 190, 0.95)';
  ctx.fillText('BUS', sx, sy - 12);
}

/* ---------------------------------------------------------------------------
   Track sampling
   ------------------------------------------------------------------------- */
/* Reboots. In team modes an eliminated player can be brought back by a teammate
   at a Reboot Van: the pawn vanishes at the elimination and a new one drops in
   minutes later, usually far away. The track has no marker for that -- just the
   last sample before, then a sample much later (far off, high up) -- so
   interpolating between the two glides the player across the map. Find each such
   gap: an elimination followed by a position update more than REBOOT_MIN_GAP
   later. (Updates lag the elimination event by up to ~1 s, hence the margin.)
   `p.away` = [[from, to], ...]: gone after `from` (the elimination), back at `to`.
   Solo replays have none. `p.death` only ever holds the LAST death, so this is
   also what makes an earlier death show up at all. */
const REBOOT_MIN_GAP = 8;
function findReboots(m) {
  for (const p of m.players) p.away = [];
  for (const e of m.events) { // time-ordered, so each player's intervals are too
    if (e.downed || e.revived) continue;
    const p = m.byId.get(e.victim);
    if (!p || !p.track.length) continue;
    const back = p.track.find((s) => s[0] > e.t + 1.5);
    if (back && back[0] - e.t > REBOOT_MIN_GAP) p.away.push([e.t, back[0]]);
  }
}

/** True while p has been eliminated but is coming back (see findReboots). */
function isOut(p, t) {
  const a = p.away;
  if (!a || !a.length) return false;
  for (const [from, to] of a) if (t > from && t < to) return true;
  return false;
}

function posAt(p, t) {
  const tr = p.track;
  if (!tr.length || t < tr[0][0] || t > p.endT) return null;
  if (isOut(p, t)) return null; // not on the map between an elimination and a reboot
  // binary search
  let lo = 0, hi = tr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tr[mid][0] <= t) lo = mid; else hi = mid - 1;
  }
  const a = tr[lo], b = tr[Math.min(lo + 1, tr.length - 1)];
  const span = b[0] - a[0];
  const u = span > 0 ? clamp((t - a[0]) / span, 0, 1) : 0;
  return {
    x: lerp(a[1], b[1], u),
    y: lerp(a[2], b[2], u),
    z: lerp(a[3], b[3], u),
    flags: a[4],
    yaw: a[5],
  };
}

/* Health/shield at time t: {hp, shield} or null. Step function (no interp). */
function hpAt(p, t) {
  if (!p.hp || !p.hp.length || t < p.hp[0][0]) return null;
  let lo = 0, hi = p.hp.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (p.hp[mid][0] <= t) lo = mid; else hi = mid - 1;
  }
  return { hp: p.hp[lo][1], shield: p.hp[lo][2] };
}

// Alive from the GAME start, not from their first position sample: for the first seconds everyone is on the bus
// (no position yet), and the HUD should read 100 alive there, not 0.
function isAlive(p, t) { return t >= Math.min(p.spawnT, beginT()) && t < p.goneT && !isOut(p, t); }

function aliveCount(t) {
  let n = 0;
  for (const p of model.roster) if (isAlive(p, t)) n++;
  return n;
}

function teamsAlive(t) {
  const s = new Set();
  for (const p of model.roster) if (isAlive(p, t)) s.add(p.team ?? -1);
  return s.size;
}

/* Is (wx,wy) outside the enforced wall at time t? */
function inStormAt(wx, wy, t) {
  const st = stormAt(t);
  if (!st || !(st.cur.r > 0)) return false;
  return Math.hypot(wx - st.cur.x, wy - st.cur.y) > st.cur.r;
}

/* Alive players inside the wall vs caught in the storm, at time t. */
function zoneCensus(t) {
  let inZone = 0, inStorm = 0;
  for (const p of model.roster) {
    if (!isAlive(p, t)) continue;
    const pos = posAt(p, t);
    if (pos && inStormAt(pos.x, pos.y, t)) inStorm++;
    else inZone++;
  }
  return { inZone, inStorm, total: inZone + inStorm };
}

/* Storm ticks land once a second as a health-only drop (the storm ignores shield), at a size
   that depends on the zone: 1-2 early, 5 mid, 10 late. Once a player has taken ~600 storm
   damage "storm sickness" TRIPLES the tick (10 -> 30, 5 -> 15; seen in a replay where a
   player died to 30-damage ticks). Anything over 12 used to be ignored, so a sickened
   player's storm counter froze under 600. A tripled tick is recognised by its signature
   instead of a bigger cap, so a genuine 30-damage bullet on a shieldless player isn't
   mistaken for one: it must arrive right after a normal tick and be exactly 3x it (or repeat
   the previous tripled tick). Returns a ticker; call it with each health-only drop that
   happened outside the wall, in time order. It returns { dmg, tripled } or null. */
const SICKNESS_GAP = 2.5; // s between ticks; they arrive every ~1 s, but a sample can be skipped
function makeStormTicker() {
  let lastT = -Infinity, base = 0, big = 0;
  return (dHp, t) => {
    if (dHp <= 12) { base = dHp; big = 0; lastT = t; return { dmg: dHp, tripled: false }; }
    if (t - lastT <= SICKNESS_GAP && (Math.abs(dHp - base * 3) <= 1 || (big && Math.abs(dHp - big) <= 1))) {
      big = dHp; lastT = t;
      return { dmg: Math.min(dHp, 120), tripled: true };
    }
    return null;
  };
}

/* A full (or near-full) health reading sandwiched between two much-lower real readings that are
   close to each other is not a real heal-then-instant-rehit -- it's a different pawn's network
   channel briefly colliding with this one (a known parser-level artifact; see README/memory on
   "channel-recycled" players). Any step touching one is dropped rather than counted as a real
   health change, in EITHER direction (vod.js's stepsOf() uses the same rule). */
function isHpSpike(hp, idx) {
  if (!hp[idx] || hp[idx][1] < 90) return false;
  const real = (v) => v[1] < 90;
  let prev = null;
  for (let j = idx - 1; j >= 0 && j >= idx - 4; j--) if (real(hp[j])) { prev = hp[j]; break; }
  let next = null;
  for (let j = idx + 1; j < hp.length && j <= idx + 4; j++) if (real(hp[j])) { next = hp[j]; break; }
  if (!prev || !next) return false;
  return hp[idx][1] - prev[1] >= 15 && hp[idx][1] - next[1] >= 15 && Math.abs(next[1] - prev[1]) <= 20;
}
function isHpNoiseStep(hp, i) { return isHpSpike(hp, i - 1) || isHpSpike(hp, i); }

/* Per-player cumulative damage taken over the match: [t, cumTotal, cumStorm]. cumTotal is
   PLAYER damage only (storm excluded) so the two numbers don't overlap -- same convention as
   vod.js's stepsOf(). Storm damage = a health-only drop (shield untouched) while the player is
   outside the wall, sized like a storm tick (see makeStormTicker). Each step is capped so a corrupt
   health sample can't blow the running total up. Precomputed once in enterViewer; dmgAt() reads it. */
function computeDamage(p) {
  const out = [];
  const hp = p.hp;
  if (!hp || hp.length < 2) return out;
  let total = 0, storm = 0;
  const tick = makeStormTicker();
  for (let i = 1; i < hp.length; i++) {
    if (isHpNoiseStep(hp, i)) continue;
    const t0 = hp[i - 1][0], t1 = hp[i][0];
    const gap = t1 - t0 > 30;
    const dHp = Math.max(0, hp[i - 1][1] - hp[i][1]);
    const dSh = Math.max(0, hp[i - 1][2] - hp[i][2]);
    const step = Math.min(dHp, 120) + Math.min(dSh, 120);
    if (step <= 0) continue;

    let stormStep = 0;
    if (dHp > 0 && dSh <= 0.5) {
      const pos = posAt(p, t1);
      if (pos && inStormAt(pos.x, pos.y, t1)) {
        const tk = tick(dHp, t1);
        if (tk) stormStep = tk.dmg;
      }
    }
    // Data gap: don't attribute some other drop across it. A storm tick is safe to accept after a quiet
    // stretch (outside the wall, health-only, tick-sized) and MUST be seen so the ticker can spot the
    // tripled sickness ticks that follow it (a player's fatal run began after 50 quiet seconds).
    if (gap && !stormStep) continue;
    total += step - stormStep;
    storm += stormStep;
    out.push([t1, total, storm]);
  }
  return out;
}

function dmgAt(p, t) {
  const a = p.dmg;
  if (!a || !a.length || t < a[0][0]) return { total: 0, storm: 0 };
  let lo = 0, hi = a.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m][0] <= t) lo = m; else hi = m - 1; }
  return { total: a[lo][1], storm: a[lo][2] };
}

/* ---------------------------------------------------------------------------
   Render loop
   ------------------------------------------------------------------------- */
let lastTs = 0;
let loopErr = 0;
let running = false;
function loop(ts) {
  running = true;
  requestAnimationFrame(loop);
  try {
    frame(ts);
  } catch (e) {
    if (loopErr++ < 3) console.error('render frame error:', e);
  }
}
// requestAnimationFrame is parked while the tab is hidden. Keep a slow fallback
// tick so a hidden/blurred viewer still updates (and un-freezes on return).
setInterval(() => {
  if (document.hidden || performance.now() - lastTs > 250) {
    try { frame(performance.now()); } catch (e) { /* logged in loop() */ }
  }
}, 200);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { lastTs = performance.now(); if (!running) requestAnimationFrame(loop); }
});
function frame(ts) {
  if (!model) return;
  const real = (ts - lastTs) / 1000 || 0;
  lastTs = ts;
  // Cap the step so a background pause (rAF throttled/parked) doesn't fast-forward
  // playback to "catch up" -- at most 0.1s of replay per rendered frame.
  const dt = Math.min(real, 0.1);

  if (play.playing) {
    play.t += dt * play.speed;
    if (play.t >= model.time.end) { play.t = model.time.end; setPlaying(false); }
  }
  if (framePending) frameFit();
  if (camTween) {
    // Fly-to (jumping to a kill): ease-out, with zoom interpolated in log space so it feels even.
    const u = clamp((ts - camTween.t0) / camTween.dur, 0, 1);
    const k = 1 - Math.pow(1 - u, 3);
    cam.x = lerp(camTween.from.x, camTween.to.x, k);
    cam.y = lerp(camTween.from.y, camTween.to.y, k);
    cam.zoom = Math.exp(lerp(Math.log(camTween.from.zoom), Math.log(camTween.to.zoom), k));
    if (u >= 1) camTween = null;
  } else if (play.follow) {
    const pos = posAt(play.follow, play.t);
    if (pos) { cam.x = lerp(cam.x, pos.x, 0.15); cam.y = lerp(cam.y, pos.y, 0.15); }
  } else if (play.playing && !holdCam) {
    // Gently keep the fight in frame while watching: if the current storm
    // circle has drifted fully out of view, ease back toward it.
    const s = stormAt(play.t);
    if (s) {
      const [sx, sy] = worldToScreen(s.cur.x, s.cur.y);
      const rs = s.cur.r * cam.zoom;
      if (sx + rs < 0 || sx - rs > W || sy + rs < 0 || sy - rs > H) {
        cam.x = lerp(cam.x, s.cur.x, 0.04);
        cam.y = lerp(cam.y, s.cur.y, 0.04);
      }
    }
  }

  render();
  updateHud();
}

function render() {
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0a0d12';
  ctx.fillRect(0, 0, W, H);

  drawMap();
  drawDropClaims();
  const storm = stormAt(play.t);
  if (storm) drawStorm(storm);
  drawBus();
  if (ui.shots) drawShots();
  drawPlayers();
  drawDeaths();
  drawFocus();
}

function drawMap() {
  if (!mapReady) return;
  const iw = mapImg.naturalWidth, ih = mapImg.naturalHeight;
  const wW = iw * cal.wppuX, wH = ih * cal.wppuY;
  const [sx, sy] = worldToScreen(cal.ox - wW / 2, cal.oy - wH / 2);
  // Use a viewport-clipped source rectangle to avoid oversized GPU draw operations.
  const scaleX = wW * cam.zoom / iw, scaleY = wH * cam.zoom / ih;
  if (!(scaleX > 0 && scaleY > 0)) return;
  const x0 = Math.max(0, Math.floor(-sx / scaleX));
  const y0 = Math.max(0, Math.floor(-sy / scaleY));
  const x1 = Math.min(iw, Math.ceil((W - sx) / scaleX));
  const y1 = Math.min(ih, Math.ceil((H - sy) / scaleY));
  if (x1 <= x0 || y1 <= y0) return;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';
  ctx.drawImage(mapImg, x0, y0, x1 - x0, y1 - y0,
    sx + x0 * scaleX, sy + y0 * scaleY,
    (x1 - x0) * scaleX, (y1 - y0) * scaleY);
  ctx.restore();
}

function drawStorm({ cur, next }) {
  const [cxs, cys] = worldToScreen(cur.x, cur.y);
  const rs = Math.max(0, cur.r * cam.zoom);

  // Darken + tint everything outside the current circle.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.moveTo(cxs + rs, cys);
  ctx.arc(cxs, cys, rs, 0, Math.PI * 2, true); // reverse winding -> hole
  ctx.fillStyle = 'rgba(150, 50, 195, 0.26)';
  ctx.fill('evenodd');
  ctx.restore();

  // Current wall, with a faint outer glow.
  ctx.save();
  ctx.beginPath();
  ctx.arc(cxs, cys, rs, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(210, 130, 255, 0.35)';
  ctx.lineWidth = 6;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(240, 225, 255, 0.95)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.restore();

  // Next circle (where the wall will close to). Dark backing stroke first so
  // the dashes read clearly over bright terrain, then a bold cyan line on top.
  if (next && next.r > 0) {
    const [nxs, nys] = worldToScreen(next.x, next.y);
    const nr = next.r * cam.zoom;
    ctx.save();
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.arc(nxs, nys, nr, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(3, 16, 32, 0.75)';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = '#3db4ff';
    ctx.lineWidth = 2.4;
    ctx.stroke();
    ctx.restore();
  }
}

/* Stable colour per team index. Evenly-spread hues; the golden-angle step keeps
   adjacent team numbers visually distinct. */
const teamColorCache = new Map();
function teamColor(team) {
  const key = team ?? -1;
  let c = teamColorCache.get(key);
  if (!c) {
    const hue = (key * 137.508) % 360;
    c = `hsl(${hue.toFixed(0)}, 62%, 60%)`;
    teamColorCache.set(key, c);
  }
  return c;
}

function drawPlayers() {
  const t = play.t;
  const selTeam = selected ? selected.team : null;
  for (const p of model.roster) {
    if (t >= p.goneT) continue;
    const pos = posAt(p, t);
    if (!pos) continue;
    const [sx, sy] = worldToScreen(pos.x, pos.y);
    if (sx < -20 || sx > W + 20 || sy < -20 || sy > H + 20) continue;

    const sel = p === selected;
    const hov = p === hovered;
    const mate = !sel && selTeam != null && p.team === selTeam;
    const airborne = pos.flags & 2 || pos.flags & 4 || pos.flags & 16; // skydive / chute / bus
    const dbno = pos.flags & 1;
    const r = sel ? 6 : mate ? 4.7 : 3.9;
    const ang = ((pos.yaw || 0) * Math.PI) / 180 + Math.PI / 2; // Unreal yaw -> canvas

    const col = teamColor(p.team);

    // selected / teammate halo (a ring, drawn before rotating)
    if (sel || mate) {
      ctx.beginPath();
      ctx.arc(sx, sy, r * 2 + (sel ? 3 : 1.5), 0, Math.PI * 2);
      ctx.strokeStyle = sel ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.5)';
      ctx.lineWidth = sel ? 2 : 1.5;
      ctx.stroke();
    }

    // the player: a dart pointing where they're facing
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(ang);

    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 3;
    tracePlayerMarker(r);
    ctx.globalAlpha = airborne ? 0.5 : 1; // airborne reads faint
    ctx.fillStyle = col;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;

    if (dbno) {
      // knocked: an orange wash over the team colour + a bold orange outline.
      tracePlayerMarker(r);
      ctx.fillStyle = 'rgba(255, 140, 55, 0.5)';
      ctx.fill();
    }

    tracePlayerMarker(r);
    ctx.lineWidth = dbno ? 1.8 : 1.1;
    ctx.strokeStyle = dbno ? '#ff7a1a' : 'rgba(0,0,0,0.6)';
    ctx.stroke();
    ctx.restore();

    const showName = sel || hov || mate || (ui.names && cam.zoom > 0.006);
    if (showName) {
      const ny = sy - r * 2 - 6;
      ctx.font = sel ? '600 12px system-ui' : '11px system-ui';
      ctx.textAlign = 'center';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.strokeText(p.name, sx, ny);
      ctx.fillStyle = sel ? '#fff' : mate ? '#e7ecf3' : 'rgba(231,236,243,0.85)';
      ctx.fillText(p.name, sx, ny);
    }
  }
}

/* A player marker: a dart pointing along local -y (the caller rotates it to the
   player's yaw). Concave tail so the direction reads at a glance. */
function tracePlayerMarker(r) {
  ctx.beginPath();
  ctx.moveTo(0, -r * 2.0);      // nose
  ctx.lineTo(r * 1.3, r * 1.4); // right wing
  ctx.lineTo(0, r * 0.5);       // tail notch
  ctx.lineTo(-r * 1.3, r * 1.4); // left wing
  ctx.closePath();
}

/* Bots / AI filler don't count. Their victim id is in model.botIds and the
   parser names them "Bot" -- either match means "skip this kill-feed row". */
function isBotEvent(e) {
  return model.botIds.has(e.victim) || e.victimName === 'Bot';
}

function drawDeaths() {
  const t = play.t;
  for (const e of model.events) {
    if (e.x == null || isBotEvent(e)) continue;
    const age = t - e.t;
    if (age < 0 || age > 6) continue;
    const [sx, sy] = worldToScreen(e.x, e.y);
    const a = 1 - age / 6;
    ctx.globalAlpha = a;
    ctx.fillStyle = e.downed ? '#ffb03d' : '#ff5964';
    ctx.beginPath();
    ctx.arc(sx, sy, 3 + (1 - a) * 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
}

/* ---------------------------------------------------------------------------
   Who shot whom -- shared by the Shots lines below (and anything else that needs
   damage credit).

   The replay has no damage attribution, but it has (a) every shot fired, with the
   shooter's facing, and (b) every health/shield drop. In a 2-player test replay the
   shooter's facing was within 3 degrees of the bearing to their target on all 12 shots
   (70-135 m away, shooting from 33 m up) and every health drop landed within ~0.5 s of
   one. Measured on a 99-player lobby the drop is often stamped up to ~0.5 s BEFORE the
   shot's own timestamp, hence the window is asymmetric-looking (HIT.FWD). So a health
   drop is credited to whoever fired at that player around it: shot within
   [drop - HIT.BACK, drop + HIT.FWD], aimed at them (yaw within a tolerance that widens
   with distance), within HIT.MAX_DIST. Two shooters lined up on one victim split it.
   Damage nobody was aiming at (falls, explosions) stays unattributed, and weapons that
   report no fire events are invisible, so this is a minimum, not exact.
   ------------------------------------------------------------------------- */
// FWD was 0.6; a real kill showed a drop stamped 0.66 s BEFORE the shot that caused it. Compared on real kills:
// 0.6 -> 76% of hits credited / killer credited 71%; 1.0 -> 78% / 75%; 1.3 gains nothing more.
const HIT = { BACK: 0.8, FWD: 1.0, MAX_DIST: 40000, AIM_MIN_DEG: 6, AIM_R: 250, AIM_PAD_DEG: 3 };

/** `drops` = one victim's [{t, dmg}] (time-sorted). Returns [{t, dmg, by:[{p, w, err, shots:[t..]}]}]. */
function attributeDrops(V, drops) {
  const shooters = model.__shooters || (model.__shooters = model.roster.filter((q) => q.shots && q.shots.length));
  const lowerBound = (arr, x) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const rows = [];
  for (const x of drops) {
    const cands = new Map(); // shooter -> { err, shots }
    for (const S of shooters) {
      if (S === V) continue;
      const sh = S.shots;
      for (let i = lowerBound(sh, x.t - HIT.BACK); i < sh.length && sh[i] <= x.t + HIT.FWD; i++) {
        const a = posAt(S, sh[i]), b = posAt(V, sh[i]);
        if (!a || !b) continue;
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
        if (d < 50 || d > HIT.MAX_DIST) continue;
        const err = Math.abs(((a.yaw - (Math.atan2(dy, dx) * 180) / Math.PI + 540) % 360) - 180);
        const tol = Math.max(HIT.AIM_MIN_DEG, (Math.atan(HIT.AIM_R / d) * 180) / Math.PI + HIT.AIM_PAD_DEG);
        if (err > tol) continue;
        let c = cands.get(S);
        if (!c) cands.set(S, (c = { err, shots: [] }));
        if (err < c.err) c.err = err;
        c.shots.push(sh[i]);
      }
    }
    // Several aimers lined up on one player: credit each in proportion to how many shots they fired at that player
    // and how tight their aim was (12 shots at 0.8 deg vs 1-2 shots at 5 deg is not a three-way tie).
    let sum = 0;
    for (const c of cands.values()) { c.raw = c.shots.length / (1 + c.err); sum += c.raw; }
    rows.push({ t: x.t, dmg: x.dmg, by: [...cands].map(([p, c]) => ({ p, w: c.raw / sum, err: c.err, shots: c.shots })) });
  }
  return rows;
}

/** One player's damage that wasn't the storm: [{t, dmg}] time-sorted (shield + health, per-step capped like
 *  computeDamage). Storm ticks are recognised by makeStormTicker and left out. Unlike computeDamage there is no
 *  "skip anything after a 30 s gap" rule (health is only logged on change, so a gap just means "untouched"), and
 *  drops before the player is on the map / the match starts (a pre-match health reset) are ignored. */
function playerDrops(V) {
  const hp = V.hp;
  const out = [];
  if (!hp || hp.length < 2) return out;
  const tick = makeStormTicker();
  for (let i = 1; i < hp.length; i++) {
    const t = hp[i][0];
    if (t < V.spawnT || t < model.time.start || t > V.goneT + 1) continue;
    const dHp = Math.max(0, hp[i - 1][1] - hp[i][1]);
    const dSh = Math.max(0, hp[i - 1][2] - hp[i][2]);
    const dmg = Math.min(dHp, 120) + Math.min(dSh, 120);
    if (dmg < 1) continue;
    if (dHp > 0 && dSh <= 0.5) {
      const q = posAt(V, t);
      if (q && inStormAt(q.x, q.y, t) && tick(dHp, t)) continue;
    }
    out.push({ t, dmg });
  }
  return out;
}

/* The damage ledger (built once per replay, on first use): for every player the non-storm damage they took with
   who was credited (attributeDrops), the damage they dealt, and a NET timeline = damage dealt - damage taken,
   counting only damage that could be credited on both sides (a hit from a weapon that reports no fire events
   would otherwise cost the victim without ever paying the attacker). This is the "net damage" that Storm Surge
   ranks players by. An estimate: it's as good as the aim matching (see attributeDrops). */
function damageLedger() {
  if (model.__ledger) return model.__ledger;
  const L = { taken: new Map(), dealt: new Map(), net: new Map(), stats: { steps: 0, attributed: 0, cands: 0 } };
  const ev = new Map(); // player id -> [{t, d}] credited net changes
  const push = (id, t, d) => { let a = ev.get(id); if (!a) ev.set(id, (a = [])); a.push({ t, d }); };
  for (const V of model.roster) {
    const rows = attributeDrops(V, playerDrops(V));
    L.taken.set(V.id, rows);
    for (const r of rows) {
      L.stats.steps++;
      if (!r.by.length) continue;
      L.stats.attributed++;
      L.stats.cands += r.by.length;
      push(V.id, r.t, -r.dmg);
      for (const bb of r.by) {
        push(bb.p.id, r.t, r.dmg * bb.w);
        let l = L.dealt.get(bb.p.id);
        if (!l) L.dealt.set(bb.p.id, (l = []));
        l.push({ t: r.t, dmg: r.dmg * bb.w, victim: V });
      }
    }
  }
  // The KILLING BLOW. The health log never records it: at the moment of death the victim's sample is the RESET
  // (100 health / 0 shield), not a drop to 0, so whatever health + shield they still had at their last real
  // reading is missing -- from the killer's "dealt" and from the victim's "taken". Credit that remainder to the
  // killer. (Found by checking a player's surge standing against the game itself: a 3-kill player read ~84
  // short of the game's number, about one kill's worth.) If the game did log the drop to 0 it is already
  // credited above, so nothing is added. Only direct eliminations with a known killer (not finishing blows on a
  // downed player, whose health data is different).
  L.stats.finals = 0; L.stats.finalDmg = 0;
  for (const e of model.events) {
    if (e.downed || e.revived || e.finish || !e.killerName || e.killer == null || e.killer === e.victim) continue;
    const K = model.byId.get(e.killer), V = model.byId.get(e.victim);
    if (!K || !V || K.isBot || V.isBot || !V.hp || !V.hp.length) continue;
    let i = V.hp.length - 1;
    while (i >= 0 && V.hp[i][0] > e.t + 0.5) i--;                 // readings after the death aren't this life's
    const near = [];                                               // samples at the death: the reset (newest first)
    while (i >= 0 && V.hp[i][0] >= e.t - 0.1) { near.push(V.hp[i]); i--; }
    if (!near.length) continue;                                    // no sample at the death: can't tell what happened
    if (near[0][1] + near[0][2] <= 5) continue;                    // the drop to zero WAS logged (and is credited above)
    const last = near.length > 1 ? near[1] : V.hp[i];              // the last real reading before the reset
    if (!last || last[0] < V.spawnT) continue;
    const R = Math.min(200, Math.max(0, last[1] + last[2]));
    if (R < 1) continue;
    const t = e.t - 0.05;                                          // just before the death, after any recorded drops
    const rows = L.taken.get(V.id);
    if (rows) rows.push({ t, dmg: R, by: [{ p: K, w: 1, err: 0, shots: [] }], final: true });
    push(V.id, t, -R);
    push(K.id, t, R);
    let l = L.dealt.get(K.id);
    if (!l) L.dealt.set(K.id, (l = []));
    l.push({ t, dmg: R, victim: V, final: true });
    L.stats.finals++; L.stats.finalDmg += R;
  }

  for (const [id, a] of ev) {
    a.sort((x, y) => x.t - y.t);
    let c = 0;
    L.net.set(id, { t: a.map((x) => x.t), v: a.map((x) => (c += x.d)) });
  }
  model.__ledger = L;
  return L;
}

/** Net damage (credited dealt - credited taken) a player has at time t. */
function netAt(p, t) {
  const n = damageLedger().net.get(p.id);
  if (!n || !n.t.length || t < n.t[0]) return 0;
  let lo = 0, hi = n.t.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (n.t[mid] <= t) lo = mid; else hi = mid - 1; }
  return n.v[lo];
}

/* Net Storm Surge: when the surge is warning/active, everyone still alive is ranked by net damage and the
   `alive - threshold` LOWEST are "below" it (verified on a real replay: 63 alive vs the Zone 5 threshold of 60
   -> the bottom 3). To get above, a player has to pass the lowest player who is currently above. */
function surgeStandings(t) {
  const sg = stormSurgeAt(t);
  if (!sg) return null;
  const list = [];
  for (const q of model.roster) if (isAlive(q, t)) list.push({ p: q, net: netAt(q, t) });
  list.sort((x, y) => x.net - y.net);
  const excess = list.length - sg.threshold;
  if (excess < 1) return null;
  return { state: sg.state, zone: sg.zone, threshold: sg.threshold, alive: list.length, excess, list,
    cut: list[excess].net,             // the lowest net among the players who are above
    topBelow: list[excess - 1].net };  // the best net among the players who are below
}

/** { below, rank, net, need } (need = damage still needed to get above) or { below:false, margin } -- or null. */
function surgeStatusFor(p, t) {
  const st = surgeStandings(t);
  if (!st) return null;
  const i = st.list.findIndex((x) => x.p === p);
  if (i < 0) return null;
  const net = st.list[i].net;
  const base = { state: st.state, zone: st.zone, rank: i + 1, of: st.list.length, excess: st.excess, net };
  return i < st.excess ? { ...base, below: true, need: Math.max(1, Math.ceil(st.cut - net + 0.01)) }
    : { ...base, below: false, margin: Math.max(0, Math.floor(net - st.topBelow)) };
}

/** shooter id -> Map(shot time -> { victim, off }): which shots landed on someone (built once per replay). */
function shotTargets() {
  if (model.__shotTargets) return model.__shotTargets;
  const map = new Map();
  for (const [vid, rows] of damageLedger().taken) {
    const V = model.byId.get(vid);
    for (const row of rows) {
      for (const b of row.by) {
        let m = map.get(b.p.id);
        if (!m) map.set(b.p.id, (m = new Map()));
        for (const ts of b.shots) { // a shot that fits two victims goes to the one whose drop is closest in time
          const off = Math.abs(row.t - ts), cur = m.get(ts);
          if (!cur || off < cur.off) m.set(ts, { victim: V, off });
        }
      }
    }
  }
  model.__shotTargets = map;
  return map;
}

/* Shots: a short yellow line for every weapon-fire event in the last SHOT_LIFE seconds.
   The replay records THAT a weapon fired and who was holding it -- not where the bullet
   went. When the shot can be matched to a health drop on someone it was aimed at (see
   attributeDrops), the line runs from the shooter to that player, with a dot where it
   landed; otherwise (a miss, or a hit we can't credit) it points the way the shooter
   faced at a fixed stand-in length. Fast bursts can collapse into fewer lines than
   bullets (the game replicates the fire time periodically). */
const SHOT_LIFE = 0.5;   // seconds a line stays on screen
const SHOT_LEN = 6000;   // world units (60 m): length of a line with no known target
const SHOT_MIN_PX = 14;  // still readable when zoomed right out

function drawShots() {
  const t = play.t;
  const targets = shotTargets();
  const offScreen = (x, y) => x < -80 || x > W + 80 || y < -80 || y > H + 80;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffd23f';
  ctx.fillStyle = '#fff3b0';
  ctx.shadowColor = 'rgba(255, 210, 60, 0.85)';
  ctx.shadowBlur = 6;
  for (const p of model.roster) {
    const sh = p.shots;
    if (!sh || t >= p.goneT) continue;
    const mine = targets.get(p.id);
    // first shot young enough to still be visible (sh is sorted)
    let lo = 0, hi = sh.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sh[mid] < t - SHOT_LIFE) lo = mid + 1; else hi = mid;
    }
    for (let i = lo; i < sh.length && sh[i] <= t; i++) {
      const pos = posAt(p, sh[i]);
      if (!pos) continue;
      const [sx, sy] = worldToScreen(pos.x, pos.y);
      const tg = mine && mine.get(sh[i]);
      const vpos = tg ? posAt(tg.victim, sh[i]) : null;
      let ex, ey;
      if (vpos) {
        [ex, ey] = worldToScreen(vpos.x, vpos.y);
      } else {
        const a = ((pos.yaw || 0) * Math.PI) / 180; // facing = (cos yaw, sin yaw) in world/screen axes
        const len = Math.max(SHOT_LEN * cam.zoom, SHOT_MIN_PX);
        ex = sx + Math.cos(a) * len; ey = sy + Math.sin(a) * len;
      }
      if (offScreen(sx, sy) && offScreen(ex, ey)) continue;
      ctx.globalAlpha = 1 - (t - sh[i]) / SHOT_LIFE;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      if (vpos) { ctx.beginPath(); ctx.arc(ex, ey, 3, 0, Math.PI * 2); ctx.fill(); }
    }
  }
  ctx.restore();
}

/* After jumping to a kill from the list: a pulsing ring on the victim (following
   them until they go down, then holding the spot) for as long as it's relevant. */
function drawFocus() {
  const f = focusKill;
  if (!f) return;
  const t = play.t, e = f.e;
  if (t < Math.min(f.from, e.t - 8) - 0.5 || t > e.t + 8) { focusKill = null; return; } // scrubbed away / moved on
  const vp = model.byId.get(e.victim);
  const live = t < e.t && vp ? posAt(vp, t) : null;
  const x = live ? live.x : f.x, y = live ? live.y : f.y;
  if (x == null) return;
  const [sx, sy] = worldToScreen(x, y);

  // The wkey list also marks who was running at them: a ring on the attacker and a dashed link.
  const ap = f.A && t < e.t + 1 ? posAt(f.A, t) : null;
  if (ap) {
    const [ax, ay] = worldToScreen(ap.x, ap.y);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(sx, sy);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(ax, ay, 11, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 170);
  const col = e.downed ? '#ffb03d' : '#ff5964';
  ctx.save();
  ctx.strokeStyle = col;
  ctx.lineWidth = 2.5;
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 4;
  ctx.beginPath();
  ctx.arc(sx, sy, 15 + pulse * 5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(sx, sy, 27 + pulse * 8, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/* ---------------------------------------------------------------------------
   HUD
   ------------------------------------------------------------------------- */
function updateHud() {
  const rel = play.t - beginT();
  $('t-cur').textContent = fmtTime(gameClock(play.t));
  if (!scrubbing) $('scrub').value = String(Math.round(rel * 10));
  $('mi-alive').textContent = String(aliveCount(play.t));
  $('mi-teams').textContent = model.isSolo ? '' : `${teamsAlive(play.t)} teams`;
  $('zi-elapsed').textContent = `${Math.max(0, Math.round(gameClock(play.t)))}s`; // the replay clock, in seconds

  const storm = stormAt(play.t);
  if (storm) {
    $('zi-phase').textContent = storm.shrinking ? `Zone ${storm.phaseNo} closing` : `Zone ${storm.phaseNo}`;
    const timerEl = $('zi-timer');
    timerEl.textContent = storm.timerTo != null ? fmtTime(storm.timerTo) : '—';
    timerEl.className = 'timer' + (storm.shrinking ? ' shrinking' : storm.timerTo < 20 ? ' warn' : '');
  }
  renderSurgeBanner(play.t);

  // kill feed: show events up to now, keep last 6
  renderFeed();
  if (killsOpen) syncKillRows();
  if (wkOpen) syncWkRows();
  if (selected) renderPanel();
  if (statsOpen) renderStats();
}

/* Wording shared by the live feed and the kill list. The replay doesn't name who
   finishes a downed player off -- those eliminations carry no killer and always
   follow a knock on the same player (see annotateKills) -- so say "finished"
   rather than guessing "storm". */
function killWho(e) {
  const cause = DEATH_CAUSE[e.cause] || '';
  if (e.finish) return '<span class="v">finished</span>';
  if (!e.killerName || e.killer === e.victim || e.killer == null) return `<span class="v">${esc(cause || 'storm')}</span>`;
  return `<span class="k">${esc(e.killerName)}</span>`;
}
const hasKiller = (e) => !!e.killerName && e.killer !== e.victim && e.killer != null;

function renderFeed() {
  const recent = model.kills.filter((e) => e.t <= play.t).slice(-6);
  const box = $('killfeed');
  const sig = recent.map((e) => e.t + '|' + e.victim).join(',');
  if (box._sig === sig) return;
  box._sig = sig;
  box.innerHTML = '';
  recent.forEach((e) => {
    const row = document.createElement('div');
    row.className = 'kf-row';
    row.innerHTML =
      killWho(e) +
      `<span class="ico">${e.downed ? '▽' : '✕'}</span>` +
      `<span class="k">${esc(e.victimName)}</span>` +
      (hasKiller(e) && e.distance ? `<span class="v">${Math.round(e.distance / 100)}m</span>` : '');
    box.appendChild(row);
  });
}
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

/* Tag eliminations that have no killer: the replay always logs a knock on that
   player first, so record who knocked them. Then build the list both feeds use:
   real players only (no bots), no revives (a revive isn't a kill). */
function annotateKills(m) {
  m.events.sort((a, b) => a.t - b.t);
  const knocks = new Map(); // victim id -> their knocks, oldest first
  for (const e of m.events) {
    if (!e.downed || e.revived) continue;
    if (!knocks.has(e.victim)) knocks.set(e.victim, []);
    knocks.get(e.victim).push(e);
  }
  for (const e of m.events) {
    if (e.downed || e.revived || e.killerName) continue;
    const k = (knocks.get(e.victim) || []).filter((x) => x.t < e.t && e.t - x.t < 180).pop();
    if (k) { e.finish = true; e.knockedBy = k.killerName || null; e.knock = k; }
  }
  m.kills = m.events.filter((e) => e.victimName && !e.revived && !isBotEvent(e));
}

/* Ticks under the scrubber: every time a zone finishes closing, and every
   elim / knock by the selected player (build-42 replays don't say who recorded
   the replay, so "my kills" follows whoever you've selected). */
function renderTimelineMarks() {
  const box = $('scrub-marks');
  if (!box || !model) return;
  const t0 = beginT();
  const span = (model.time.end - t0) || 1;
  const pct = (t) => (100 * (t - t0)) / span;
  const marks = [];

  for (const ph of model.storm) {
    const ft = ph.finishShrink;
    if (ft > t0 + 1 && ft < model.time.end) {
      marks.push(`<i class="mk mk-zone" style="left:${pct(ft).toFixed(2)}%" title="Zone ${ph.phase} fully closed"></i>`);
    }
  }

  const focus = selected;
  if (focus && focus.id != null) {
    for (const e of model.events) {
      if (e.killer !== focus.id || e.revived || isBotEvent(e)) continue;
      if (e.t <= t0 || e.t >= model.time.end) continue;
      const down = !!e.downed;
      marks.push(
        `<i class="mk mk-${down ? 'down' : 'elim'}" style="left:${pct(e.t).toFixed(2)}%" ` +
        `title="${down ? 'Knocked' : 'Eliminated'} ${esc(e.victimName || 'player')}"></i>`
      );
    }
  }
  box.innerHTML = marks.join('');
}

function renderPanel() {
  const p = selected;
  const dead = play.t >= p.goneT || isOut(p, play.t); // isOut: eliminated now, but a teammate reboots them later
  const h = dead ? { hp: 0, shield: 0 } : hpAt(p, play.t);
  const kills = model.events.filter(
    (e) => e.killer === p.id && e.t <= play.t && !e.downed && !isBotEvent(e)
  ).length;
  renderInvHud(p, dead, h, kills);
  renderTeamCards(p);
  $('pp-follow').classList.toggle('active', play.follow === p);
}

/* Real inventory at time t, from the parser's decode of the replay's own inventory (model v4):
   `p.inv` events against `model.invItems` ([game file name, kind]; kind W hotbar / R resources /
   A ammo / C currency). Hotbar [t, key, item, count, slot], others [t, key, item, count], gone [t, key];
   count = loaded ammo for weapons, else the stack. `p.equip` [t, key] = the hotbar item in hand.
   Returns { slots: [5 x {name, n, hand} | null], counts: {name: n} }, or null for a model without it. */
function invAt(p, t) {
  if (!p.inv || !model.invItems) return null;
  const items = new Map();
  for (const e of p.inv) {
    if (e[0] > t) break;
    if (e.length === 2) items.delete(e[1]); else items.set(e[1], e);
  }
  let hand = -1;
  for (const e of p.equip || []) { if (e[0] > t) break; hand = e[1]; }
  const out = { slots: [null, null, null, null, null], counts: {} };
  for (const [key, e] of items) {
    const [name, kind] = model.invItems[e[2]];
    if (kind !== 'W') out.counts[name] = (out.counts[name] || 0) + e[3];
    else if (e[4] >= 0 && e[4] < 5) out.slots[e[4]] = { name, n: e[3], hand: key === hand };
  }
  return out;
}

/* Fallback for a replay whose inventory couldn't be decoded: weapons rebuilt from pickup/drop
   events (`p.loadout` [t, ±1, shortItem]). Names only, no counts, newest 5. */
const NON_WEAPON = /^(Ammo_|Wood$|Stone$|Metal$|Wads$|Paprika_|Stimpulse$|AgileChug$|ChillBronco|Flopper|Apple$|Pepper$|DrivingNebula|AGID_|FloppingRabbit|Bandage|Bronco)/;
function loadoutAt(p, t) {
  const count = new Map();
  const order = [];
  for (const [et, d, item] of p.loadout || []) {
    if (et > t) break;
    count.set(item, (count.get(item) || 0) + d);
    if (d > 0) { const i = order.indexOf(item); if (i >= 0) order.splice(i, 1); order.push(item); }
  }
  return order.filter((it) => count.get(it) > 0 && !NON_WEAPON.test(it)).slice(-5);
}

/* Rarity from a game file name: the last rarity token, e.g. WID_Assault_AutoHigh_Athena_SR_Ore_T03 -> legendary.
   (T01..T03 are tiers, not rarities.) null when the name has none (most consumables). */
const RARITY = { c: 'common', common: 'common', uc: 'uncommon', uncommon: 'uncommon', r: 'rare', rare: 'rare',
  vr: 'epic', epic: 'epic', sr: 'legendary', legendary: 'legendary', ur: 'mythic', mythic: 'mythic', x: 'exotic' };
function rarityOf(name) {
  const parts = name.split('_');
  for (let i = parts.length - 1; i > 0; i--) { const r = RARITY[parts[i].toLowerCase()]; if (r) return r; }
  return null;
}

/* innerHTML only when it changed: these redraw every frame, and replacing the nodes mid-click eats the click. */
function setHtml(el, html) { if (el._html !== html) { el.innerHTML = html; el._html = html; } }

const AMMO_ROWS = [['AthenaAmmoDataBulletsLight', 'Light'], ['AthenaAmmoDataBulletsMedium', 'Medium'],
  ['AthenaAmmoDataBulletsHeavy', 'Heavy'], ['AthenaAmmoDataShells', 'Shells']];
const MAT_ROWS = [['Athena_WadsItemData', 'Gold'], ['WoodItemData', 'Wood'], ['StoneItemData', 'Brick'], ['MetalItemData', 'Metal']];

/* The selected player's inventory, bottom centre: health/shield, ammo by type, the 5 hotbar slots
   (game file name + rarity + loaded ammo / stack, the one in hand outlined), gold and materials. */
function renderInvHud(p, dead, h, kills) {
  $('inv-hud').hidden = false;
  const inv = dead ? null : invAt(p, play.t);
  const slots = inv ? inv.slots : [null, null, null, null, null];
  if (!inv && !dead) loadoutAt(p, play.t).forEach((name, i) => { slots[i] = { name, n: null }; });
  const counts = inv ? inv.counts : {};
  const bar = (cls, icon, v) => `<div class="ih-bar ${cls}"><i style="transform:scaleX(${h ? clamp(v / 100, 0, 1) : 0})"></i>` +
    `<span>${icon} ${h ? `${Math.round(v)} / 100` : '—'}</span></div>`;
  const side = (rows) => '<div class="ih-side">' + rows.map(([k, label]) =>
    `<div class="ih-count ih-${label.toLowerCase()}"><span>${label}</span><b>${inv ? counts[k] || 0 : '—'}</b></div>`).join('') + '</div>';
  const slot = (s) => {
    if (!s) return '<div class="ih-slot empty"></div>';
    const r = rarityOf(s.name);
    return `<div class="ih-slot r-${r || 'none'}${s.hand ? ' hand' : ''}" title="${esc(s.name)}${r ? ` — ${r}` : ''}${s.hand ? ' (in hand)' : ''}">` +
      `<span class="ih-item">${esc(s.name)}</span>${r ? `<span class="ih-rarity">${r}</span>` : ''}` +
      `${s.n != null ? `<b class="ih-n">${s.n}</b>` : ''}</div>`;
  };
  setHtml($('ih-body'),
    `<div class="ih-head"><span class="ih-name">${esc(p.name)}</span><span class="ih-elims" title="Eliminations">&#8853; ${kills}</span></div>` +
    `<div class="ih-bars">${bar('shield', '&#9960;', h && h.shield)}${bar('health', '+', h && h.hp)}</div>` +
    `<div class="ih-row">${side(AMMO_ROWS)}<div class="ih-slots">${slots.map(slot).join('')}</div>${side(MAT_ROWS)}</div>`);
}

/* The selected player's teammates, bottom left: name + shield/health; the card turns orange when
   knocked, purple in the storm, red when eliminated. Click one to switch to them. */
function renderTeamCards(p) {
  const box = $('team-cards');
  const mates = model.isSolo ? [] : (model.teams.get(p.team ?? -1) || []).filter((m) => m !== p);
  box.hidden = !mates.length;
  setHtml(box, mates.map((m) => {
    const out = isOut(m, play.t);
    const dead = play.t >= m.goneT || out;
    const pos = dead ? null : posAt(m, play.t);
    const knocked = !!(pos && pos.flags & 1);
    const storm = !!(pos && inStormAt(pos.x, pos.y, play.t));
    const state = dead ? 'dead' : knocked ? 'knocked' : storm ? 'storm' : 'ok';
    const label = { dead: out ? 'eliminated · rebooted later' : 'eliminated', knocked: 'knocked', storm: 'in the storm', ok: '' }[state];
    const h = dead ? null : hpAt(m, play.t);
    const fill = (v) => `<i style="transform:scaleX(${h ? clamp(v / 100, 0, 1) : 0})"></i>`;
    return `<button type="button" class="tc tc-${state}" data-i="${model.roster.indexOf(m)}" title="Switch to ${esc(m.name)}">` +
      `<i class="tc-swatch" style="background:${teamColor(m.team)}"></i><div class="tc-main">` +
      `<div class="tc-name">${esc(m.name)}</div>` +
      `<div class="tc-bar shield">${fill(h && h.shield)}</div><div class="tc-bar">${fill(h && h.hp)}</div>` +
      `${label ? `<div class="tc-state">${label}</div>` : ''}</div></button>`;
  }).join(''));
}

/* ---------------------------------------------------------------------------
   Interaction
   ------------------------------------------------------------------------- */
let dragging = false, dragStart = null, camStart = null, moved = false;

cv.addEventListener('mousedown', (e) => {
  if (!model) return;
  dragging = true; moved = false;
  dragStart = [e.clientX, e.clientY];
  camStart = { x: cam.x, y: cam.y };
  camTween = null; // grabbing the map cancels any fly-to
  cv.classList.add('grabbing');
});
window.addEventListener('mouseup', () => {
  dragging = false;
  cv.classList.remove('grabbing');
});
window.addEventListener('mousemove', (e) => {
  if (!model) return;
  if (dragging) {
    const dx = (e.clientX - dragStart[0]) / cam.zoom;
    const dy = (e.clientY - dragStart[1]) / cam.zoom;
    if (Math.hypot(e.clientX - dragStart[0], e.clientY - dragStart[1]) > 3) moved = true;
    cam.x = camStart.x - dx; cam.y = camStart.y - dy; play.follow = null; syncFollowBtn();
    return;
  }
  // hover (the name is drawn on the canvas so it tracks the dot during playback)
  const rect = cv.getBoundingClientRect();
  hovered = pickPlayer(e.clientX - rect.left, e.clientY - rect.top);
  cv.classList.toggle('picking', !!hovered);
});

cv.addEventListener('click', (e) => {
  if (!model || moved) return;
  const rect = cv.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  selectPlayer(pickPlayer(mx, my));
});

cv.addEventListener('dblclick', () => { if (model) { camTween = null; play.follow = null; syncFollowBtn(); frameFit(); } });

cv.addEventListener('wheel', (e) => {
  if (!model) return;
  e.preventDefault();
  const rect = cv.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const [wx, wy] = screenToWorld(mx, my);
  const factor = Math.exp(-e.deltaY * 0.0016);
  camTween = null;
  cam.zoom = clamp(cam.zoom * factor, 1e-4, 5);
  const [nwx, nwy] = screenToWorld(mx, my);
  cam.x += wx - nwx; cam.y += wy - nwy;
}, { passive: false });

function pickPlayer(sx, sy) {
  if (!model) return null;
  let best = null, bestD = 13;
  for (const p of model.roster) {
    if (play.t >= p.goneT) continue;
    const pos = posAt(p, play.t);
    if (!pos) continue;
    const [px, py] = worldToScreen(pos.x, pos.y);
    const d = Math.hypot(px - sx, py - sy);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

/** Cycle the selection to the next player on the same team (alive first). */
function swapTeammate(dir = 1) {
  if (!selected) return;
  const mates = (model.teams.get(selected.team ?? -1) || []).slice();
  if (mates.length < 2) return;
  mates.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  const i = mates.indexOf(selected);
  const order = [];
  for (let k = 1; k < mates.length; k++) order.push(mates[(i + k * dir + mates.length * mates.length) % mates.length]);
  const next = order.find((m) => isAlive(m, play.t)) || order[0];
  selectPlayer(next);
  if (play.follow) play.follow = next;
}

function selectPlayer(p) {
  selected = p;
  if (!p) { $('inv-hud').hidden = $('team-cards').hidden = true; play.follow = null; syncFollowBtn(); }
  renderTimelineMarks(); // kill ticks follow the selection
}

/* ---------------------------------------------------------------------------
   Transport
   ------------------------------------------------------------------------- */
function setPlaying(v) {
  play.playing = v;
  $('btn-play').innerHTML = v ? '&#10073;&#10073;' : '&#9654;';
}
$('btn-play').onclick = () => setPlaying(!play.playing);
document.querySelectorAll('.sp').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.sp').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    play.speed = parseFloat(b.dataset.sp);
  };
});

let scrubbing = false;
$('scrub').addEventListener('input', (e) => {
  scrubbing = true;
  play.t = beginT() + parseInt(e.target.value, 10) / 10;
});
$('scrub').addEventListener('change', () => { scrubbing = false; });

window.addEventListener('keydown', (e) => {
  if ($('land-dialog').open || $('viewer').hidden) return;
  // Typing in one of our own inputs (the jump-to-time / player-search boxes, or any
  // future one): let it type. Those inputs handle their own Escape/Enter directly.
  if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  if (e.code === 'Escape' && settingsOpen) { setSettingsOpen(false); return; }
  if (e.code === 'Space') { e.preventDefault(); setPlaying(!play.playing); }
  else if (e.code === 'ArrowRight') play.t = clamp(play.t + 5, beginT(), model.time.end);
  else if (e.code === 'ArrowLeft') play.t = clamp(play.t - 5, beginT(), model.time.end);
  else if (e.code === 'BracketRight') cycleSpeed(1);
  else if (e.code === 'BracketLeft') cycleSpeed(-1);
  else if (e.code === 'KeyF' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setSearchModalOpen(true); }
  else if (e.code === 'Home' || e.code === 'KeyF') { camTween = null; play.follow = null; syncFollowBtn(); frameFit(); }
  else if (e.code === 'Escape') selectPlayer(null);
  else if (e.code === 'Tab') { e.preventDefault(); swapTeammate(e.shiftKey ? -1 : 1); }
  else if (e.code === 'KeyT') { e.preventDefault(); setTimeModalOpen(true); }
});
function cycleSpeed(dir) {
  const sps = [0.5, 1, 2, 4, 8];
  let i = sps.indexOf(play.speed);
  i = clamp(i + dir, 0, sps.length - 1);
  document.querySelector(`.sp[data-sp="${sps[i]}"]`).click();
}

/* ---------------------------------------------------------------------------
   Jump to a time (T)
   ------------------------------------------------------------------------- */
function setTimeModalOpen(v) {
  $('time-modal').hidden = !v;
  $('time-error').hidden = true;
  if (!v || !model) return;
  $('time-modal-len').textContent = `${fmtTime(gameClock(beginT()))} to ${fmtTime(gameClock(model.time.end))}`;
  const input = $('time-input');
  input.value = String(Math.max(0, Math.round(gameClock(play.t))));
  setTimeout(() => { input.focus(); input.select(); }, 0);
}
$('btn-jump-time').onclick = () => setTimeModalOpen(true);
$('time-cancel').onclick = () => setTimeModalOpen(false);
$('time-modal').addEventListener('mousedown', (e) => { if (e.target === $('time-modal')) setTimeModalOpen(false); });
$('time-input').addEventListener('keydown', (e) => {
  e.stopPropagation(); // don't let the global shortcut handler see keystrokes typed here
  if (e.key === 'Escape') { e.preventDefault(); setTimeModalOpen(false); }
});
$('time-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = $('time-input').value.trim();
  const n = Number(raw);
  if (raw === '' || !Number.isFinite(n) || n < 0) {
    $('time-error').textContent = 'Enter a number of seconds, 0 or more.';
    $('time-error').hidden = false;
    return;
  }
  const want = n + clockOffset(); // n is seconds on the replay clock, the same one the Fortnite replay viewer shows
  play.t = clamp(want, beginT(), model.time.end);
  scrubbing = false;
  setTimeModalOpen(false);
  if (want > model.time.end) showToast(`That's past the end of the match (${fmtTime(gameClock(model.time.end))}) — jumped to the end instead.`);
  else if (want < beginT()) showToast(`The game starts at ${fmtTime(gameClock(beginT()))} — jumped there instead.`);
});

/* ---------------------------------------------------------------------------
   Search for a player (Ctrl+F) -- type-ahead, click (or Enter) to jump to them
   ------------------------------------------------------------------------- */
let psRows = []; // [{ p, el }] currently shown, in display order
let psHi = -1;    // index into psRows that's keyboard-highlighted, or -1

function setSearchModalOpen(v) {
  $('search-modal').hidden = !v;
  if (!v) return;
  $('player-search').value = '';
  renderPlayerSearch('');
  setTimeout(() => $('player-search').focus(), 0);
}
$('btn-jump-player').onclick = () => setSearchModalOpen(true);
$('search-modal').addEventListener('mousedown', (e) => { if (e.target === $('search-modal')) setSearchModalOpen(false); });

function renderPlayerSearch(query) {
  const q = query.trim().toLowerCase();
  let list = model ? model.roster : [];
  if (q) {
    list = list.filter((p) => p.name.toLowerCase().includes(q));
    list = list.slice().sort((a, b) => {
      const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
      const rank = (n) => (n.startsWith(q) ? 0 : 1);
      return rank(an) - rank(bn) || an.localeCompare(bn);
    });
  } else {
    list = list.slice().sort((a, b) => a.name.localeCompare(b.name));
  }
  list = list.slice(0, 40);

  const box = $('player-search-results');
  box.innerHTML = '';
  psRows = list.map((p) => {
    const dead = play.t >= p.goneT || isOut(p, play.t);
    const status = dead ? 'eliminated' : posAt(p, play.t)?.flags & 1 ? 'knocked' : 'alive';
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ps-row';
    row.innerHTML =
      `<span class="ps-dot" style="background:${teamColor(p.team)}"></span>` +
      `<span class="ps-name">${esc(p.name)}</span>` +
      `<span class="ps-meta">${model.isSolo ? '' : `Team ${p.team ?? '?'} · `}${status}</span>`;
    row.onclick = () => jumpToPlayer(p);
    box.appendChild(row);
    return { p, el: row };
  });
  psHi = -1;
  $('player-search-empty').hidden = psRows.length > 0;
}

function setPsHi(i) {
  if (psHi >= 0 && psRows[psHi]) psRows[psHi].el.classList.remove('hi');
  psHi = clamp(i, -1, psRows.length - 1);
  if (psHi >= 0) { psRows[psHi].el.classList.add('hi'); psRows[psHi].el.scrollIntoView({ block: 'nearest' }); }
}

/* ---- Deep link focus (see "Deep link" near the top) ---------------------------------------------------------------- */

/** The player a link means: an Epic account id (32 hex, or a unique prefix of 8+), else their name (exact, then ignoring
 *  case / punctuation, then a name that only one player's contains). Null if nobody matches. */
function findPlayerByRef(ref) {
  const raw = String(ref || '').trim();
  if (!raw) return null;
  const roster = model.roster || model.players.filter((q) => !q.isBot);
  const hex = raw.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length >= 8 && hex.length === raw.replace(/[-\s]/g, '').length) {
    const byId = roster.filter((q) => q.epicId && (hex.length === 32 ? q.epicId.toLowerCase() === hex : q.epicId.toLowerCase().startsWith(hex)));
    if (byId.length === 1) return byId[0];
  }
  const lc = raw.toLowerCase();
  const exact = roster.filter((q) => q.name.toLowerCase() === lc);
  if (exact.length === 1) return exact[0];
  const norm = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');
  const n = norm(raw);
  if (!n) return null;
  const same = roster.filter((q) => norm(q.name) === n);
  if (same.length === 1) return same[0];
  const part = roster.filter((q) => norm(q.name).includes(n));
  return part.length === 1 ? part[0] : null;
}

/** When this player touches down: the last skydive / glider sample after their jump, plus a second. */
function landingTime(p) {
  const tr = p.track;
  if (!tr.length) return null;
  let jump = null;
  for (const s of tr) if (s[4] & AIRBORNE) { jump = s[0]; break; }
  if (jump == null) return tr[0][0]; // never airborne on record: start where their data starts
  let t = jump;
  for (const s of tr) {
    if (s[0] < jump) continue;
    if (s[0] > jump + 120) break;
    if (s[4] & AIRBORNE) t = s[0];
  }
  return Math.min(t + 1, p.endT);
}

/** Open on this player at the moment they land: select them, follow them, and zoom in on the spot. */
function focusFromLink(who) {
  const p = findPlayerByRef(who);
  if (!p) { showToast(`Couldn’t find “${who}” in this replay, so it’s opened without a focus.`); return; }
  const land = landingTime(p);
  play.t = clamp(land != null ? land : p.spawnT, beginT(), model.time.end);
  scrubbing = false;
  selectPlayer(p);
  play.follow = p;
  syncFollowBtn();
  const pos = posAt(p, play.t);
  if (pos) {
    // Placed directly rather than flown to: on a fresh load the first frame's fit-to-map would otherwise cancel a fly-to.
    framePending = false;
    camTween = null;
    holdCam = true;
    cam.x = pos.x;
    cam.y = pos.y;
    cam.zoom = Math.max(cam.zoom, KILL_ZOOM);
  }
}

function jumpToPlayer(p) {
  selectPlayer(p);
  const pos = posAt(p, play.t);
  camTween = null;
  holdCam = true;
  if (pos) flyTo(pos.x, pos.y, Math.max(cam.zoom, 0.02));
  else showToast(`${p.name} isn’t on the map at the current time.`);
  setSearchModalOpen(false);
}

$('player-search').addEventListener('input', (e) => renderPlayerSearch(e.target.value));
$('player-search').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') { e.preventDefault(); setSearchModalOpen(false); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); setPsHi(psHi + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); setPsHi(psHi - 1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    const row = psRows[psHi >= 0 ? psHi : 0];
    if (row) jumpToPlayer(row.p);
  }
});

/* ---------------------------------------------------------------------------
   Settings popover -- Names / Shots / Kill list moved here out of the crowded top bar.
   Their buttons keep their ids and handlers (below); this only opens/closes the panel.
   ------------------------------------------------------------------------- */
let settingsOpen = false;
const settingSwitches = () => document.querySelectorAll('#settings-panel .set-switch');
function syncSwitchAria() { for (const b of settingSwitches()) b.setAttribute('aria-checked', String(b.classList.contains('active'))); }
function setSettingsOpen(v) {
  settingsOpen = v;
  $('settings-panel').hidden = !v;
  $('btn-settings').classList.toggle('active', v);
  if (v) syncSwitchAria();
}
$('btn-settings').onclick = () => setSettingsOpen(!settingsOpen);
$('settings-close').onclick = () => setSettingsOpen(false);
// Click anywhere else (the map, another panel) to dismiss it.
document.addEventListener('mousedown', (e) => {
  if (settingsOpen && !e.target.closest('#settings-panel, #btn-settings')) setSettingsOpen(false);
});
// Toggling a switch flips its class in the button's own handler; refresh aria-checked right after.
$('settings-panel').addEventListener('click', () => setTimeout(syncSwitchAria, 0));

/* ---------------------------------------------------------------------------
   Toolbar toggles / panels
   ------------------------------------------------------------------------- */
$('btn-names').onclick = () => {
  ui.names = !ui.names;
  $('btn-names').classList.toggle('active', ui.names);
};

/* ---- shots toggle (drawn by drawShots) ---- */
function setShots(v) {
  ui.shots = v;
  $('btn-shots').classList.toggle('active', v);
}
$('btn-shots').onclick = () => setShots(!ui.shots);
// The switches' markup starts unlit; light them to match the defaults above.
$('btn-names').classList.toggle('active', ui.names);
setShots(ui.shots);

/* ---- kills list: every kill, click one to jump to it ---- */
const KILL_LEAD = 4;    // land this many seconds before the kill, so you see it happen
const KILL_ZOOM = 0.03; // ~400 m across a typical window: close enough to read a fight
let killsOpen = false;
let focusKill = null;   // { e, x, y }: the kill we jumped to (ringed by drawFocus)
let killRows = [];      // [{ e, el }] -- what the list is currently showing
let killsUpto = -1, killsActive = null;

function setKillsOpen(v) {
  killsOpen = v;
  $('kills-panel').hidden = !v;
  $('btn-kills').classList.toggle('active', v);
  if (v && wkOpen) setWkOpen(false); // the two lists share a corner
  syncSidePanels();
  if (v) renderKillsList();
}
/* The kills list, the wkey list and the live feed all sit top-right: at most one
   list is open, and either one replaces the live feed. */
function syncSidePanels() { $('viewer').classList.toggle('kills-open', killsOpen || wkOpen); }
$('btn-kills').onclick = () => { setKillsOpen(!killsOpen); setSettingsOpen(false); }; // the list opens in the popover's corner
$('kills-close').onclick = () => setKillsOpen(false);
$('kills-knocks').onchange = () => renderKillsList();

function renderKillsList() {
  if (!killsOpen || !model) return;
  const withKnocks = $('kills-knocks').checked;
  const list = model.kills.filter((e) => withKnocks || !e.downed);
  const t0 = clockOffset(); // display only: e.t - t0 is the replay clock
  const box = $('kills-list');
  box.innerHTML = '';

  killRows = list.map((e) => {
    const cause = DEATH_CAUSE[e.cause] || '';
    const sub = [
      e.finish ? (e.knockedBy ? `knocked by ${e.knockedBy}` : '') : (hasKiller(e) ? cause : ''),
      hasKiller(e) && e.distance ? `${Math.round(e.distance / 100)}m` : '',
    ].filter(Boolean).map(esc).join(' · ');

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'kr' + (e.downed ? ' knock' : '');
    row.title = 'Jump to this kill';
    row.innerHTML =
      `<span class="kr-t">${fmtTime(e.t - t0)}</span>` +
      `<span class="kr-body"><span class="kr-main">${killWho(e)}` +
      `<span class="ico">${e.downed ? '▽' : '✕'}</span><span class="k">${esc(e.victimName)}</span></span>` +
      (sub ? `<span class="kr-sub">${sub}</span>` : '') + '</span>';
    row.onclick = () => jumpToKill(e);
    box.appendChild(row);
    return { e, el: row };
  });

  const elims = list.filter((e) => !e.downed).length;
  $('kills-title').textContent = withKnocks ? `Kills · ${elims} elims, ${list.length - elims} knocks` : `Kills · ${elims}`;
  $('kills-empty').hidden = list.length > 0;
  killsUpto = -1;
  syncKillRows();
}

/* Rows for kills that haven't happened yet at the current time are dimmed; the
   one we jumped to is outlined. Cheap enough to run every frame. */
function syncKillRows() {
  let n = 0;
  while (n < killRows.length && killRows[n].e.t <= play.t) n++;
  const active = focusKill ? focusKill.e : null;
  if (n === killsUpto && active === killsActive) return;
  killsUpto = n;
  killsActive = active;
  killRows.forEach((r, i) => {
    r.el.classList.toggle('future', i >= n);
    r.el.classList.toggle('active', r.e === active);
  });
}

/** Where a kill happened: its own location, else the victim's (or killer's) track at that moment. */
function deathSpot(e) {
  if (e.x != null && e.y != null) return { x: e.x, y: e.y };
  for (const id of [e.victim, e.killer]) {
    const p = id != null ? model.byId.get(id) : null;
    const pos = p && posAt(p, e.t);
    if (pos) return { x: pos.x, y: pos.y };
  }
  return null;
}

function flyTo(x, y, zoom) {
  camTween = {
    t0: performance.now(), dur: 450,
    from: { x: cam.x, y: cam.y, zoom: cam.zoom },
    to: { x, y, zoom: clamp(zoom, 1e-4, 5) },
  };
}

/* Seek to a few seconds before the kill (or `at`) and fly the camera to where it
   happened. Playback keeps whatever state it was in (paused stays paused).
   `attacker` additionally rings and links the killer (used by the wkey list). */
function jumpToKill(e, at = e.t - KILL_LEAD, attacker = null) {
  const spot = deathSpot(e);
  play.t = clamp(at, beginT(), model.time.end);
  scrubbing = false;
  play.follow = null;
  syncFollowBtn();
  holdCam = true;
  focusKill = { e, x: spot ? spot.x : null, y: spot ? spot.y : null, from: play.t, A: attacker };
  if (spot) flyTo(spot.x, spot.y, Math.max(cam.zoom, KILL_ZOOM));
  if (killsOpen) syncKillRows();
  if (wkOpen) syncWkRows();
}

/* ---- Detect Griefing (the "wk" panel) ------------------------------------------
   One panel, two tabs: W-Keying, and Third Partying offspawn. Everything is
   computed here from the tracks / shots / health already in the model, on first
   use (a few ms to a few hundred), so it costs the server nothing. Distances are
   world units (cm).

   -- W-Keying --------------------------------------------------------------------
   "W-keying" = holding W and running straight at someone.

   TEAM MODES. A knock / elimination (A on B, different teams) is flagged when A got
   within WK.CLOSE of B in the WK.LOOKBACK seconds before it, unless A had already
   knocked B from further away before closing in (a knock from range followed by a
   walk-up to finish isn't a w-key).

   SOLOS have no teams and no knocks, so the rule is about damage instead: you may
   not run at someone without having dealt 160+ damage to them first. The replay
   doesn't say who damaged whom (tried estimating it from shots + health drops: it
   credited the real killer with a median 4-26% of the damage, far too unreliable),
   so this uses what IS recorded: a player has 200 (100 health + 100 shield), so
   "hasn't dealt 160" ~ "the target still has more than 40 left when the runner gets
   within range". That is exact when the target started full and hasn't healed; a
   target who was already hurt by someone else, or who healed mid-fight, can make it
   wrong. A target with no usable reading (see hpLeftAt) is skipped (and counted).

   Taken alone that flags most kills -- ~70% in a real Duos replay -- because most
   fights end at close range. So the levels tighten it:
     loose   the rule above, as written
     normal  + A really ran at B: ~WK.RUN_S s before getting close A was >= WK.FROM
             away, then covered the ground in a near-straight line, moved more than
             B did, and headed at B
     strict  + A fired nothing while closing in (nothing but running)

   -- Third Partying offspawn -----------------------------------------------------
   Once players land you aren't allowed to shoot at a contested spot. Flagged: C
   fires from OS.MIN_DIST+ at a player T who is already fighting F, in a fight that
   began within the first OS.EARLY (1:30) of the game, when C isn't part of it (nobody in it shot at C
   recently, C hadn't shot at either of them before it began). Who a shot was aimed
   at comes from the shooter's facing (checked: within ~2 degrees in a real example,
   Evyn at 119-138 m on Neptune / White Toes). One-off stray shots are ignored
   (OS.MIN_SHOTS). */
const WK = { CLOSE: 1000, LOOKBACK: 15, RUN_S: 5, FROM: 2500, MIN_RUN: 1500, STRAIGHT: 1.35, HEADING: 30, STEP: 0.25 };
const WK_SOLO = { MAX_HP: 200, DAMAGE: 160, MAX_AGE: 20, AFTER: 3 }; // "dealt 160" = target has <= 40 left
const OS = { EARLY: 90, LINGER: 15, MIN_DIST: 4000, DEFEND: 30, APART: 15000, TOL_MIN: 10, MIN_SHOTS: 3, GAP: 3, SPAN: 420 };
const AIRBORNE = 2 | 4 | 16; // skydive / glider / bus: no w-key from the sky
let wkOpen = false;
let grTab = 'wkey'; // 'wkey' | 'os'
// The two lists share one shape: `rows` are the clickable flag lines, `cards` the reports holding them.
const wkList = { rows: [], cards: [], upto: -1, active: null };
const osList = { rows: [], cards: [], upto: -1, active: null };

function distAt(a, b, t) {
  const pa = posAt(a, t), pb = posAt(b, t);
  if (!pa || !pb || (pa.flags & AIRBORNE) || (pb.flags & AIRBORNE)) return null;
  return Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z);
}

/** Did A run at B in the WK.RUN_S seconds before `tc`? -> { from } (distance at the start) or null. */
function ranAtThem(A, B, tc) {
  const t0 = tc - WK.RUN_S;
  const d0 = distAt(A, B, t0);
  if (d0 == null || d0 < WK.FROM) return null;            // came from far away
  const pts = [];
  for (let t = t0; t <= tc + 0.01; t += WK.STEP) { const p = posAt(A, t); if (p) pts.push(p); }
  if (pts.length < 8) return null;
  let path = 0;
  for (let i = 1; i < pts.length; i++) path += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  const a0 = pts[0], a1 = pts[pts.length - 1];
  const disp = Math.hypot(a1.x - a0.x, a1.y - a0.y);
  if (disp < WK.MIN_RUN || path / disp > WK.STRAIGHT) return null; // not a straight run
  const b0 = posAt(B, t0), b1 = posAt(B, tc);
  if (!b0 || !b1 || disp < Math.hypot(b1.x - b0.x, b1.y - b0.y)) return null; // B did the closing
  const bearing = Math.atan2(b0.y - a0.y, b0.x - a0.x);
  const heading = Math.atan2(a1.y - a0.y, a1.x - a0.x);
  const off = Math.abs((((heading - bearing) * 180) / Math.PI + 540) % 360 - 180);
  return off <= WK.HEADING ? { from: d0 } : null;
}

/** B's health + shield at time t: the last recorded reading, if it's no older than
    WK_SOLO.MAX_AGE. Otherwise -- a target nobody touched for a while has no recent reading, the log only
    stores CHANGES -- the first reading within WK_SOLO.AFTER s AFTER t, which is what they had when the
    runner arrived (any hit only lowers it, so "more than 40 left" still holds). Else null.
    (Without this fallback the cleanest w-keys, on a target who hadn't been hit for 20 s+, were skipped
    as "health not recorded": 16 of 68 approaches in one real replay.) */
function hpLeftAt(B, t) {
  const h = B.hp;
  if (!h || !h.length) return null;
  let lo = 0, hi = h.length - 1;
  if (t >= h[0][0]) {
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (h[mid][0] <= t) lo = mid; else hi = mid - 1; }
    if (t - h[lo][0] <= WK_SOLO.MAX_AGE) return h[lo][1] + h[lo][2];
    lo++; // the first reading after t
  } else lo = 0;
  return lo < h.length && h[lo][0] - t <= WK_SOLO.AFTER ? h[lo][1] + h[lo][2] : null;
}

/** Every event that passes the loose rule, tagged with whether it was a rush and whether A fired.
    Solos also carry `hpLeft` (the target's health + shield when A got close; `unknown` if not recorded). */
function getWkeys() {
  if (model.wk) return model.wk;
  const out = [];
  for (const e of model.kills) {
    const aId = e.killer ?? (e.knock ? e.knock.killer : null); // finishing blows count for whoever knocked them
    const A = aId != null ? model.byId.get(aId) : null;
    const B = model.byId.get(e.victim);
    if (!A || !B || A === B || A.isBot || A.team === B.team) continue;

    let tc = null; // first moment in the lookback A was within range of B
    for (let t = e.t - WK.LOOKBACK; t <= e.t + 0.01; t += WK.STEP) {
      const d = distAt(A, B, t);
      if (d != null && d <= WK.CLOSE) { tc = t; break; }
    }
    if (tc == null) continue;

    const run = ranAtThem(A, B, tc);
    out.push({
      e, A, B, tc,
      rush: !!run, from: run ? run.from : null,
      fired: A.shots ? A.shots.some((s) => s >= tc - WK.RUN_S && s < tc) : null, // null = no shot data
      unknown: false,
    });
  }
  model.wk = out;
  return out;
}

/* ---- opening / tabs ---- */
function setWkOpen(v) {
  if (v && !griefingAvailable()) return; // switched off by the admin
  wkOpen = v;
  $('wk-panel').hidden = !v;
  $('btn-wkey').classList.toggle('active', v);
  if (v && killsOpen) setKillsOpen(false); // the two lists share a corner
  syncSidePanels();
  if (v) renderGrief();
}
function setGrTab(tab) {
  grTab = tab;
  $('gr-tab-wkey').classList.toggle('active', tab === 'wkey');
  $('gr-tab-os').classList.toggle('active', tab === 'os');
  $('gr-tab-wkey').setAttribute('aria-selected', String(tab === 'wkey'));
  $('gr-tab-os').setAttribute('aria-selected', String(tab === 'os'));
  $('gr-wkey').hidden = tab !== 'wkey';
  $('gr-os').hidden = tab !== 'os';
  wkList.upto = osList.upto = -1;
  syncWkRows();
}
/** Both tabs are rendered on open so each can show its count. */
function renderGrief() {
  if (!wkOpen || !model) return;
  renderWkList();
  renderOsList();
}
$('btn-wkey').onclick = () => setWkOpen(!wkOpen);
$('wk-close').onclick = () => setWkOpen(false);
$('gr-tab-wkey').onclick = () => setGrTab('wkey');
$('gr-tab-os').onclick = () => setGrTab('os');
$('wk-time').onchange = () => renderWkList();
$('gr-unreviewed').onchange = renderGrief;
$('wk-level').onchange = () => renderWkList();

/* "Time rules": only flag between Zone 2 opening and Zone 5 closing. Before that
   it's landing and looting, after it's the endgame -- close-range fights there are
   just the game. Zone N "opens" when the HUD first says "Zone N" (zone N-1 has
   finished closing); it "closes" when it finishes shrinking (the purple timeline
   tick). Returns { from, to } in match-clock seconds, or null if this replay
   didn't capture those zones. */
const WK_ZONES = { from: 2, to: 5 };
function wkTimeWindow() {
  const ph = model.storm; // sorted by startShrink
  const iFrom = ph.findIndex((p) => p.phase === WK_ZONES.from);
  const iTo = ph.findIndex((p) => p.phase === WK_ZONES.to);
  if (iFrom < 0 || iTo < 0) return null;
  return { from: iFrom > 0 ? ph[iFrom - 1].finishShrink : model.time.start, to: ph[iTo].finishShrink };
}

const WK_BLURB = {
  strict: 'Straight approaches without firing, followed by a knock or elimination.',
  normal: 'Straight approaches followed by a knock or elimination.',
  loose: 'Close contact before a knock or elimination. Check who initiated.',
};

const teamName = (t) => (t == null ? 'Unknown team' : `Team ${t}`);
const nameList = (names, max = 3) => {
  const u = [...new Set(names)];
  return u.length > max ? `${u.slice(0, max).join(', ')} +${u.length - max}` : u.join(', ');
};
const grief = (n) => `${n} grief${n === 1 ? '' : 's'}`;

/* One report per team keying another team, not one per player or per kill: if two
   players from Team 27 run at Team 30, or one of them does it three times, that is
   a single "Team 27 -> Team 30" entry (the individual flags sit underneath it).
   Direction matters: 30 running at 27 is its own report. `list` is time-ordered, so
   the groups come out ordered by their first flag. (In solos every player is their
   own team, so this is one entry per runner -> target.) */
function groupByTeams(list) {
  const groups = new Map();
  for (const w of list) {
    const key = `${w.A.team ?? -1}>${w.B.team ?? -1}`;
    if (!groups.has(key)) groups.set(key, { from: w.A.team, to: w.B.team, evs: [] });
    groups.get(key).evs.push(w);
  }
  return [...groups.values()];
}

function renderWkList() {
  if (!wkOpen || !model) return;
  const solo = model.isSolo;
  const level = $('wk-level').value;
  const win = $('wk-time').checked ? wkTimeWindow() : null; // knocks are always included
  const inWindow = getWkeys().filter((w) => !win || (w.e.t >= win.from && w.e.t <= win.to));
  const unknown = inWindow.filter((w) => w.unknown && w.rush && (level !== 'strict' || w.fired !== true)).length;
  const list = inWindow.filter((w) =>
    !w.unknown && (level === 'loose' || (w.rush && (level === 'normal' || w.fired !== true))));
  const visible = list.filter(w => showReview(wkReviewKey(w)));
  const groups = solo ? visible.map(w => ({ evs: [w] })) : groupByTeams(visible);
  const t0 = clockOffset(); // display only: x - t0 is the replay clock
  const box = $('wk-list');
  box.innerHTML = '';
  wkList.rows = [];
  wkList.cards = [];

  const bitsOf = (w) => {
    const bits = [];
    if (w.rush) bits.push(`ran at them from ${Math.round(w.from / 100)} m`);
    else bits.push(`within 10 m ${Math.max(0, Math.round(w.e.t - w.tc))} s before`);
    if (solo && w.hpLeft != null) bits.push(`target had ${Math.round(w.hpLeft)} HP left`);
    if (w.fired === false) bits.push('didn’t fire');
    else if (w.fired === true) bits.push('fired while closing in');
    return bits;
  };

  for (const g of groups) {
    const first = g.evs[0];
    const card = document.createElement('div');
    card.className = 'kg';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'kr kg-head';
    head.title = solo ? 'Jump to the approach' : 'Jump to the first flag';
    const who = solo
      ? [first.A.name, first.B.name]
      : [teamName(g.from), teamName(g.to)];
    head.innerHTML =
      `<span class="kr-t">${fmtGriefTime(first.e.t - t0)}</span>` +
      `<span class="kr-body"><span class="kr-main"><span class="k">${esc(who[0])}</span>` +
      `<span class="ico">⇢</span><span class="k">${esc(who[1])}</span>` +
      (g.evs.length > 1 ? `<span class="kg-n" title="${g.evs.length} flagged knocks / eliminations">×${g.evs.length}</span>` : '') +
      `</span><span class="kr-sub">${solo
        ? esc(bitsOf(first).join(' · '))
        : `${esc(nameList(g.evs.map((w) => w.A.name)))} → ${esc(nameList(g.evs.map((w) => w.B.name)))}`}</span></span>`;
    head.onclick = () => openWkeyLandings(first); // land before they start closing in
    card.appendChild(head);

    const addFlagTools = (box, w) => addReviewTools(box, wkReviewKey(w), w.e.t,
      w.rush ? w.tc - WK.RUN_S : w.tc, w.A, [w.B], w.rush ? 'approach' : 'close contact');
    if (solo) addFlagTools(card, first);
    if (!solo) {
      const evBox = document.createElement('div');
      evBox.className = 'kg-events';
      for (const w of g.evs) {
        const ev = document.createElement('button');
        ev.type = 'button';
        ev.className = 'kg-ev' + (w.e.downed ? ' knock' : '');
        ev.title = 'Jump to this one';
        ev.innerHTML =
          `<span class="kg-evt">${fmtGriefTime(w.e.t - t0)}</span> <span class="k">${esc(w.A.name)}</span> ` +
          `<span class="ico">${w.e.downed ? '▽' : '✕'}</span> <span class="k">${esc(w.B.name)}</span> · ${esc(bitsOf(w).join(' · '))}`;
        ev.onclick = () => openWkeyLandings(w);
        evBox.appendChild(ev);
        addFlagTools(evBox, w);
        wkList.rows.push({ e: w.e, el: ev });
      }
      card.appendChild(evBox);
    } // (solos: one flag per report, so the header is the whole entry -- the card carries the dimming / outline)
    box.appendChild(card);
    wkList.cards.push({ t: first.e.t, el: card, evs: g.evs.map((w) => w.e) });
  }

  $('wk-title').textContent = `Suspected W-Keying · ${grief(groups.length)}`;
  $('gr-n-wkey').textContent = String(groups.length);
  const skipped = unknown
    ? ` ${unknown} run${unknown === 1 ? '' : 's'} at a player whose health wasn’t recorded ${unknown === 1 ? 'was' : 'were'} skipped.`
    : '';
  $('wk-blurb').textContent = WK_BLURB[level] + ' Keying a solo is prohibited. For teams, verify a qualifying knock or danger of dying to surge once the warning is enabled.' +
    (solo ? '' : ' Grouped by team: everyone on one team running at another team is one entry.') +
    ' Suspected only — check the VOD.' +
    (win ? ` Time rules: only between Zone ${WK_ZONES.from} opening (${fmtTime(win.from - t0)}) and Zone ${WK_ZONES.to} closing (${fmtTime(win.to - t0)}).` : '') +
    skipped;
  $('wk-empty').textContent = list.length && !visible.length ? 'All matching flags have been reviewed.' : 'Nothing flagged at this strictness.';
  $('wk-empty').hidden = groups.length > 0;
  wkList.upto = -1;
  syncWkRows();
}

/* ---- Third Partying offspawn ---- */

/** Every shot in the first OS.SPAN seconds that was aimed at another player, with
    the distance: [{ t, S, T, d }], time-ordered. Positions are looked up per 0.25 s
    bucket for everyone at once (a shot's aim only needs to be right to a few degrees). */
function osAims() {
  if (model.osAims) return model.osAims;
  const t0 = model.time.start;
  const roster = model.roster;
  const snaps = new Map();
  const poses = (t) => {
    const k = Math.round(t * 4);
    let a = snaps.get(k);
    if (!a) { a = roster.map((p) => posAt(p, k / 4)); snaps.set(k, a); }
    return a;
  };
  const out = [];
  roster.forEach((S, si) => {
    for (const s of S.shots || []) {
      if (s < t0) continue;
      if (s > t0 + OS.SPAN) break;
      const all = poses(s);
      const ps = all[si];
      if (!ps || (ps.flags & AIRBORNE)) continue;
      for (let ti = 0; ti < roster.length; ti++) {
        const pt = all[ti];
        if (ti === si || !pt || (pt.flags & AIRBORNE)) continue;
        const dx = pt.x - ps.x, dy = pt.y - ps.y;
        const d = Math.hypot(dx, dy);
        if (d > 30000 || d < 100) continue;
        const off = Math.abs((((ps.yaw - (Math.atan2(dy, dx) * 180) / Math.PI)) + 540) % 360 - 180);
        if (off <= Math.max(OS.TOL_MIN, (Math.atan2(200, d) * 180) / Math.PI + 4)) out.push({ t: s, S, T: roster[ti], d });
      }
    }
  });
  out.sort((a, b) => a.t - b.t);
  model.osAims = out;
  return out;
}

/** Third-party reports for fights that began within the first OS.EARLY seconds of the game. */
function findOffspawn() {
  const t0 = model.time.start;
  const aims = osAims();
  const key = (a, b) => `${a.id}>${b.id}`;
  const by = new Map(); // "S>T" -> sorted shot times aimed at T
  for (const x of aims) {
    const k = key(x.S, x.T);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(x.t);
  }
  const recent = (a, b, t, win) => { // did a shoot at b in [t - win, t]?
    const l = by.get(key(a, b));
    if (!l) return false;
    let lo = 0, hi = l.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (l[mid] < t - win) lo = mid + 1; else hi = mid; }
    return lo < l.length && l[lo] <= t;
  };
  const firstShot = (a, b) => (by.get(key(a, b)) || [Infinity])[0];

  const flags = [];
  for (const x of aims) {
    const C = x.S, T = x.T;
    if (x.d < OS.MIN_DIST || T.team === C.team) continue;                // must be from a distance
    for (const F of model.roster) {
      if (F === C || F === T || F.team === C.team || F.team === T.team) continue;
      if (!recent(F, T, x.t, OS.LINGER) && !recent(T, F, x.t, OS.LINGER)) continue; // T and F are fighting right now
      const f0 = Math.min(firstShot(F, T), firstShot(T, F));
      if (f0 - t0 > OS.EARLY || f0 >= x.t) continue;                        // it began early, and before C joined
      if (recent(T, C, x.t, OS.DEFEND) || recent(F, C, x.t, OS.DEFEND)) continue; // they're shooting at C: C is defending
      if (firstShot(C, F) < f0 || firstShot(C, T) < f0) continue;        // C was already part of it
      const pf = posAt(F, x.t), pt = posAt(T, x.t);
      if (!pf || !pt || Math.hypot(pf.x - pt.x, pf.y - pt.y) > OS.APART) continue; // one contested spot, not two far-apart fights
      flags.push({ t: x.t, C, T, F, d: x.d, f0 });
    }
  }

  // One report per third party per connected group of fighters (shots that share a fighter).
  const byC = new Map();
  for (const f of flags) {
    if (!byC.has(f.C)) byC.set(f.C, []);
    byC.get(f.C).push(f);
  }
  const reports = [];
  for (const [C, list] of byC) {
    const clusters = [];
    for (const f of list) {
      const hit = clusters.filter((c) => c.people.has(f.T) || c.people.has(f.F));
      let c = hit[0];
      if (!c) { c = { people: new Set(), flags: [] }; clusters.push(c); }
      for (const o of hit.slice(1)) { // this shot joins two groups: merge them
        o.people.forEach((p) => c.people.add(p));
        c.flags.push(...o.flags);
        clusters.splice(clusters.indexOf(o), 1);
      }
      c.people.add(f.T);
      c.people.add(f.F);
      c.flags.push(f);
    }
    for (const c of clusters) {
      // One shot is one shot: when two fighters are lined up behind each other it matches both
      // of them, so count each moment of fire once.
      const seen = new Set();
      const shots = c.flags.filter((f) => { const k = f.t.toFixed(2); if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((a, b) => a.t - b.t);
      if (shots.length < OS.MIN_SHOTS) continue;
      // bursts: runs of fire with no gap longer than OS.GAP (the target may switch mid-burst)
      const bursts = [];
      for (const s of shots) {
        const b = bursts[bursts.length - 1];
        if (b && s.t - b.last <= OS.GAP) {
          b.n++; b.last = s.t; b.d0 = Math.min(b.d0, s.d); b.d1 = Math.max(b.d1, s.d); b.targets.add(s.T);
        } else {
          bursts.push({ t: s.t, last: s.t, T: s.T, targets: new Set([s.T]), n: 1, d0: s.d, d1: s.d });
        }
      }
      reports.push({
        C, people: [...c.people], shots, bursts,
        f0: Math.min(...c.flags.map((f) => f.f0)),
        d0: Math.min(...shots.map((s) => s.d)), d1: Math.max(...shots.map((s) => s.d)),
      });
    }
  }
  // Single aimed shots can be tags even without a contested fight or a hit.
  const represented = new Set(reports.flatMap(r => r.shots.map(s => JSON.stringify([r.C.id,s.T.id,s.t]))));
  const tags = new Map();
  for (const shot of aims) {
    if (shot.t > t0 + OS.EARLY || shot.S.team === shot.T.team ||
        represented.has(JSON.stringify([shot.S.id,shot.T.id,shot.t]))) continue;
    const id = JSON.stringify([shot.S.id,shot.T.id]);
    let report = tags.get(id);
    if (!report || shot.t - report.shots.at(-1).t > OS.GAP) {
      report = { tag: true, C: shot.S, people: [shot.T], shots: [], bursts: [],
        d0: shot.d, d1: shot.d };
      tags.set(id, report);
      reports.push(report);
      report.bursts.push({t:shot.t, T:shot.T, targets:new Set([shot.T]), n:0, d0:shot.d, d1:shot.d});
    }
    report.shots.push(shot);
    const burst = report.bursts[0];
    burst.n++;
    burst.d0 = report.d0 = Math.min(report.d0,shot.d);
    burst.d1 = report.d1 = Math.max(report.d1,shot.d);
  }
  return reports.sort((a, b) => a.shots[0].t - b.shots[0].t);
}

function renderOsList() {
  if (!wkOpen || !model) return;
  const box = $('os-list');
  box.innerHTML = '';
  osList.rows = [];
  osList.cards = [];
  const t0 = clockOffset(); // display only: x - t0 is the replay clock
  const noShots = !model.hasShots;
  if (!noShots && !model.os) model.os = findOffspawn(); // computed once, then cached
  const reports = noShots ? [] : model.os;

  for (const r of reports) {
    const bursts = r.bursts.filter(b => showReview(burstReviewKey(r, b)));
    if (!bursts.length) continue;
    const card = document.createElement('div');
    card.className = 'kg';
    const fighters = r.tag ? r.people[0].name : r.people.length === 2
      ? `${r.people[0].name} vs ${r.people[1].name}`
      : `${r.people[0].name} vs ${r.people[1].name} +${r.people.length - 2}`;
    // One stand-in "event" per burst (what the camera jump and the highlight key on); the
    // report's header and its first burst line share the same one.
    const evOf = bursts.map((b) => ({ t: b.t, victim: b.T.id, killer: r.C.id, downed: false, x: null, y: null }));

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'kr kg-head';
    head.title = 'Jump to the first shots';
    head.innerHTML =
      `<span class="kr-t">${fmtGriefTime(bursts[0].t - t0)}</span>` +
      `<span class="kr-body"><span class="kr-main"><span class="k">${esc(r.C.name)}</span>` +
      `<span class="ico">⇢</span><span class="k">${esc(fighters)}</span>` +
      (bursts.length > 1 ? `<span class="kg-n" title="${bursts.length} separate bursts of fire">×${bursts.length}</span>` : '') +
      `</span><span class="kr-sub">${Math.round(r.d0 / 100)}–${Math.round(r.d1 / 100)} m away · ${r.shots.length} shots · ${r.tag ? 'possible post-landing tag' : 'their fight began ' + fmtGriefTime(r.f0 - t0)}</span></span>`;
    head.onclick = () => jumpToKill(evOf[0], bursts[0].t - 4, r.C);
    card.appendChild(head);

    const evBox = document.createElement('div');
    evBox.className = 'kg-events';
    bursts.forEach((b, i) => {
      const ev = document.createElement('button');
      ev.type = 'button';
      ev.className = 'kg-ev';
      ev.title = 'Jump to this burst';
      const dist = Math.round(b.d0 / 100) === Math.round(b.d1 / 100) ? `${Math.round(b.d0 / 100)} m` : `${Math.round(b.d0 / 100)}–${Math.round(b.d1 / 100)} m`;
      ev.innerHTML =
        `<span class="kg-evt">${fmtGriefTime(b.t - t0)}</span> <span class="k">${esc(r.C.name)}</span> ` +
        `<span class="ico">→</span> <span class="k">${esc([...b.targets].map((p) => p.name).join(' / '))}</span> · ${dist} · ${b.n} shot${b.n === 1 ? '' : 's'}`;
      ev.onclick = () => jumpToKill(evOf[i], b.t - 4, r.C);
      evBox.appendChild(ev);
      addReviewTools(evBox, burstReviewKey(r, b), b.t, b.t, r.C, [...b.targets], 'burst');
      osList.rows.push({ e: evOf[i], el: ev });
    });
    card.appendChild(evBox);
    box.appendChild(card);
    osList.cards.push({ t: bursts[0].t, el: card, evs: evOf });
  }

  $('os-title').textContent = `Off-spawn review · ${grief(osList.cards.length)}`;
  $('gr-n-os').textContent = noShots ? '–' : String(osList.cards.length);
  $('os-blurb').textContent = noShots
    ? 'This replay has no weapon-fire data, so shots can’t be checked.'
    : `Possible tags include individual aimed shots at grounded opponents during the first 90 seconds. Verify landing, aim and drop boundaries on the replay. Third-party fights are flagged when someone fires from 40 m+ at a player who is already fighting another player, in a fight that began in the first ${fmtTime(OS.EARLY)} of the game, and isn’t part of that fight. Suspected only — check the VOD.`;
  $('os-empty').textContent = reports.length ? 'All matching bursts have been reviewed.' : 'Nothing flagged.';
  $('os-empty').hidden = osList.cards.length > 0 || noShots;
  osList.upto = -1;
  syncWkRows();
}

/** Dim what hasn't happened yet; outline the flag we jumped to (and the report it belongs to). */
function syncList(L) {
  let n = 0; // a cheap signature of "what has happened by now", so we only touch the DOM when it changes
  for (const r of L.rows) if (r.e.t <= play.t) n++;
  for (const c of L.cards) if (c.t <= play.t) n++;
  const active = focusKill ? focusKill.e : null;
  if (n === L.upto && active === L.active) return;
  L.upto = n;
  L.active = active;
  for (const r of L.rows) {
    r.el.classList.toggle('future', r.e.t > play.t);
    r.el.classList.toggle('active', r.e === active);
  }
  for (const c of L.cards) {
    c.el.classList.toggle('future', c.t > play.t);
    c.el.classList.toggle('active', c.evs.includes(active));
  }
}
function syncWkRows() { syncList(grTab === 'wkey' ? wkList : osList); }

/* ---- game stats popup ---- */
let statsOpen = false;
function setStatsOpen(v) {
  statsOpen = v;
  $('stats-panel').hidden = !v;
  $('btn-stats').classList.toggle('active', v);
  if (v) renderStats();
}
$('btn-stats').onclick = () => setStatsOpen(!statsOpen);
$('stats-close').onclick = () => setStatsOpen(false);

function renderStats() {
  if (!statsOpen || !model) return;
  const t = play.t;
  const c = zoneCensus(t);
  const s = stormAt(t);
  const zonePct = c.total ? (c.inZone / c.total) * 100 : 100;
  const zoneLabel = s ? (s.shrinking ? `Zone ${s.phaseNo} closing` : `Zone ${s.phaseNo}`) : 'Zone —';
  const zoneTimer = s && s.timerTo != null ? fmtTime(s.timerTo) : '—';
  $('sp-body').innerHTML =
    `<div class="sp-stat"><span>In the zone</span><b>${c.inZone}</b></div>` +
    `<div class="sp-stat"><span>In the storm</span><b class="in-storm">${c.inStorm}</b></div>` +
    `<div class="sp-bar" title="${c.inZone} in zone · ${c.inStorm} in storm"><i style="width:${zonePct.toFixed(1)}%"></i></div>` +
    `<div class="sp-stat"><span>Players alive</span><b>${aliveCount(t)}</b></div>` +
    (model.isSolo ? '' : `<div class="sp-stat"><span>Teams alive</span><b>${teamsAlive(t)}</b></div>`) +
    `<div class="sp-stat"><span>${zoneLabel}</span><b>${zoneTimer}</b></div>`;
  renderLeaderboard(t);
}

/* Surge leaderboard: everyone still alive, ranked by net damage (dealt - taken; see damageLedger). While a
   Storm Surge is warning/active the `alive - threshold` lowest are below the line, so the line is drawn
   between the last player above it and the first below, and those below show how much they still need.
   Rebuilt only when the ranking (or the selection / surge state) changes, so scrolling and clicking aren't
   fighting a redraw that happens every frame. */
let lbSig = '';
const fmtNet = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(Math.round(n));
const netCls = (n) => (Math.round(n) > 0 ? 'pos' : Math.round(n) < 0 ? 'neg' : 'zero');
function renderLeaderboard(t) {
  const listEl = $('lb-list');
  const st = surgeStandings(t); // null unless a surge is warning/active
  const asc = st ? st.list : model.roster.filter((q) => isAlive(q, t)).map((q) => ({ p: q, net: netAt(q, t) })).sort((a, b) => a.net - b.net);
  const sig = `${st ? st.state + st.zone + ':' + st.excess : 'off'}|${selected ? selected.id : ''}|${asc.map((x) => x.p.id + ':' + Math.round(x.net)).join(',')}`;
  if (sig === lbSig) return;
  lbSig = sig;

  const pill = $('lb-pill');
  pill.textContent = st ? `${st.state} · Zone ${st.zone}` : 'not live';
  pill.className = 'lb-pill' + (st ? ' ' + st.state : '');
  $('lb-note').textContent = !model.hasShots
    ? 'This replay has no shot data, so net damage can’t be estimated.'
    : st ? `The ${st.excess} lowest of ${asc.length} alive are below the line. To get above it you need more than ${fmtNet(st.cut)} net damage.`
      : `All ${asc.length} alive, by net damage (dealt − taken). No Storm Surge is live right now.`;

  const need = (net) => Math.max(1, Math.ceil(st.cut - net + 0.01));
  const row = (x, rank, below) =>
    `<button type="button" class="lb-row${below ? ' below' : ''}${selected === x.p ? ' sel' : ''}" data-id="${x.p.id}" title="Click to select and follow">` +
    `<span class="lb-rank">${rank}</span><span class="lb-dot" style="background:${teamColor(x.p.team)}"></span>` +
    `<span class="lb-name">${esc(x.p.name)}</span><span class="lb-need">${below ? `needs +${need(x.net)}` : ''}</span>` +
    `<b class="lb-net ${netCls(x.net)}">${fmtNet(x.net)}</b></button>`;

  // best first; the below-the-line players are the last `excess` rows
  let html = '';
  let lineDrawn = false;
  for (let i = 0; i < asc.length; i++) {
    const a = asc.length - 1 - i;            // index in ascending order
    const below = !!st && a < st.excess;
    if (below && !lineDrawn) { html += '<div class="lb-line">Surge line — below takes damage</div>'; lineDrawn = true; }
    html += row(asc[a], i + 1, below);
  }
  const top = listEl.scrollTop;
  listEl.innerHTML = html || '<div class="lb-empty">Nobody alive.</div>';
  listEl.scrollTop = top;

  // the players in danger, pinned above the full list so they aren't buried at the bottom of it
  const danger = $('lb-danger');
  danger.hidden = !st;
  if (st) {
    const worst = asc.slice(0, st.excess);
    danger.innerHTML = worst.slice(0, 6).map((x, i) => row(x, asc.length - i, true)).join('') +
      (worst.length > 6 ? `<div class="lb-empty">+${worst.length - 6} more below the line</div>` : '');
  }
}
$('lb-list').addEventListener('click', (e) => lbPick(e));
$('lb-danger').addEventListener('click', (e) => lbPick(e));
function lbPick(e) {
  const b = e.target.closest('[data-id]');
  const p = b && model.byId.get(Number(b.dataset.id));
  if (p) jumpToPlayer(p);
}

$('btn-back').onclick = () => {
  if (deepLink) { location.href = '/'; return; } // /<code>/<who> would just load the same replay again
  history.replaceState(null, '', location.pathname);
  location.reload();
};
$('team-cards').onclick = (e) => {
  const m = model.roster[e.target.closest('[data-i]')?.dataset.i];
  if (!m) return;
  selectPlayer(m);
  if (play.follow) play.follow = m;
};
$('pp-follow').onclick = () => {
  play.follow = play.follow === selected ? null : selected;
  syncFollowBtn();
};
function syncFollowBtn() { $('pp-follow').classList.toggle('active', !!play.follow && play.follow === selected); }

/* ---------------------------------------------------------------------------
   Map image
   ------------------------------------------------------------------------- */
mapImg.onload = () => {
  mapReady = true;
  // If we placed the map before the image dimensions were known, redo it now.
  if (model) cal = defaultCal();
};
mapImg.onerror = () => { mapReady = false; };
// .src is set per-replay in enterViewer() (mapSrcFor) once the map registry has loaded.

function recentRead(storage){try{const data=JSON.parse(storage.getItem('vital-mac-recent-replays-v1')||'[]');return Array.isArray(data)?data.filter(r=>r&&/^[0-9a-f]{32}$/.test(r.code)&&Number.isFinite(r.opened)).slice(0,50):[]}catch{return []}}
function recentRemember(storage,code,meta,now){
 if(!/^[0-9a-f]{32}$/.test(code))return;
 const rows=recentRead(storage).filter(r=>r.code!==code);
 const label=typeof meta?.friendlyName==='string'?meta.friendlyName.slice(0,120):'';
 const playlist=typeof meta?.playlist==='string'?meta.playlist.slice(0,120):'';
 rows.unshift({code,label,playlist,opened:now});
 try{storage.setItem('vital-mac-recent-replays-v1',JSON.stringify(rows.slice(0,50)))}catch{}
}
function renderRecentReplays(){
 const list=$('recent-list'),q=$('recent-search').value.trim().toLowerCase();
 list.replaceChildren();
 const rows=recentRead(localStorage).filter(r=>[r.code,r.label,r.playlist].join(' ').toLowerCase().includes(q));
 if(!rows.length){const p=document.createElement('p');p.className='recent-muted';p.textContent=q?'No matching replays.':'Successfully opened replays will appear here.';list.append(p);return;}
 for(const r of rows){
  const card=document.createElement('div');card.className='recent-card';
  const detail=document.createElement('div');detail.className='recent-info';
  const title=document.createElement('strong');title.textContent=r.label||r.playlist||'Fortnite replay';
  const code=document.createElement('code');code.textContent=r.code;
  const date=document.createElement('small');date.textContent='Last opened '+new Date(r.opened).toLocaleString();
  detail.append(title,code,date);
  const actions=document.createElement('div');actions.className='recent-actions';
  const open=document.createElement('button');open.type='button';open.className='chip primary';open.textContent='Open';
  open.onclick=()=>{$('recent-dialog').close();if($('viewer').hidden)startLoad(r.code);else location.assign('/'+r.code);};
  const copy=document.createElement('button');copy.type='button';copy.className='chip';copy.textContent='Copy code';copy.onclick=async()=>{try{await navigator.clipboard.writeText(r.code);copy.textContent='Copied'}catch{showToast('Select and copy the replay code.')}};
  const remove=document.createElement('button');remove.type='button';remove.className='chip';remove.textContent='Remove';remove.onclick=()=>{try{localStorage.setItem('vital-mac-recent-replays-v1',JSON.stringify(recentRead(localStorage).filter(x=>x.code!==r.code)))}catch{}renderRecentReplays()};
  actions.append(open,copy,remove);card.append(detail,actions);list.append(card);
 }
}
function recentMerge(rows,cache){const seen=new Set(rows.map(r=>r.code));const result=rows.slice();for(const r of cache){if(!r||!/^([0-9a-f]{32})$/.test(r.code)||!Number.isFinite(r.opened)||seen.has(r.code))continue;seen.add(r.code);result.push({code:r.code,opened:r.opened,label:'Previously cached replay',playlist:''})}return result.sort((a,b)=>b.opened-a.opened).slice(0,50)}
async function importRecentCache(){
 const button=$('recent-import');if(button.disabled)return;button.disabled=true;
 try{const response=await fetch('/api/recent-cached');if(!response.ok)throw Error('Cache unavailable');const cache=await response.json();if(!Array.isArray(cache))throw Error('Invalid cache');
 const existing=recentRead(localStorage);const merged=recentMerge(existing,cache);localStorage.setItem('vital-mac-recent-replays-v1',JSON.stringify(merged));localStorage.setItem('vital-mac-recent-cache-imported','1');renderRecentReplays();
 }catch{showToast('Could not import previously cached replays.');}finally{button.disabled=false;}
}
function openRecentReplays(){
 const dialog=$('recent-dialog');if(!dialog)return;
 $('recent-search').value='';renderRecentReplays();if(!dialog.open){if(!$('viewer').hidden)setPlaying(false);dialog.showModal()}$('recent-search').focus();
 try{if(!localStorage.getItem('vital-mac-recent-cache-imported'))importRecentCache()}catch{}
}
window.openRecentReplays=openRecentReplays;
for(const id of ['recent-home','recent-viewer','recent-guest'])$(id).onclick=openRecentReplays;
$('recent-close').onclick=()=>$('recent-dialog').close();
$('recent-search').oninput=renderRecentReplays;
$('recent-import').onclick=importRecentCache;
$('recent-clear').onclick=()=>{if(confirm('Clear recent replay history? Downloaded replay files are kept.')){try{localStorage.removeItem('vital-mac-recent-replays-v1');localStorage.setItem('vital-mac-recent-cache-imported','1')}catch{}renderRecentReplays()}};

/* macOS home navigation: switch synchronously, without compositor snapshots. */
(function installMacModeNavigation(){
 const home=document.getElementById('home');
 if(!home)return;
 home.classList.add('mac-home');
 const board=document.getElementById('board-columns');
 const header=home.querySelector('.home-head');
 if(header&&typeof ResizeObserver==='function')new ResizeObserver(()=>home.style.setProperty('--mac-header-bottom',Math.ceil(header.offsetTop+header.offsetHeight+4)+'px')).observe(header);
 let tournamentScroll=0;
 let boardScroll=0;
 home.addEventListener('click',event=>{
   const button=event.target.closest?.('.tm-switch button[data-mode]');
   if(!button||!home.contains(button)||!window.Tournaments)return;
   const next=button.dataset.mode;
   if(next!=='board'&&next!=='tournaments')return;
   if(button.disabled||button.closest('[hidden]'))return;
   event.preventDefault();event.stopImmediatePropagation();
   const current=window.Tournaments.mode;
   if(current===next)return;
   const scroll=home.querySelector('.tm-scroll');
   if(current==='tournaments'&&scroll)tournamentScroll=scroll.scrollTop;
   if(current==='board'&&board)boardScroll=board.scrollLeft;
   const active=document.activeElement;
   if(active&&home.contains(active)&&active.matches('input,textarea,[contenteditable=true]'))active.blur();
   window.Tournaments.setMode(next,null,true);
   if(next==='board'&&board)board.scrollLeft=boardScroll;
   if(next==='tournaments'&&scroll)scroll.scrollTop=tournamentScroll;
   button.focus({preventScroll:true});
 },true);
})();

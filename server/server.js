// Hunt KDA overlay server — no dependencies, just `node server.js`.
// - Serves the OBS overlay (/) and a control panel (/control)
// - Accepts simple GET requests from Touch Portal (/api/kill, /api/death, ...)
// - Watches Hunt's Game.log to count matches and detect extracts automatically
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const STATE_FILE = path.join(ROOT, 'state.json');

const DEFAULT_CONFIG = {
  port: 7777,
  gameLog: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Hunt Showdown 1896\\USER\\Game.log',
  // "hunt" = (kills + assists) / deaths, "kd" = kills / deaths
  kdaFormula: 'hunt',
  // Your lifetime totals from before this session (from Hunt's stats screen), for the "vs lifetime" line.
  // The line shows how tonight's kills/deaths/assists move your lifetime KDA. null = hide.
  lifetime: { kills: null, deaths: null, assists: null },
  // How deaths are counted automatically from the game log:
  //   "match"  = +1 death when a match ends with you dead (you left after dying)  [default]
  //   "downs"  = +1 for every downed screen, including ones you were revived from
  //   "manual" = never; deaths only come from Touch Portal / the control panel
  deathTracking: 'match',
};

const config = { ...DEFAULT_CONFIG, ...readJson(CONFIG_FILE, {}) };
// older config files used a true/false switch
if ('autoDeathsFromLog' in config) {
  if (config.autoDeathsFromLog === true) config.deathTracking = 'downs';
  delete config.autoDeathsFromLog;
  writeJson(CONFIG_FILE, config);
}
if (!fs.existsSync(CONFIG_FILE)) writeJson(CONFIG_FILE, config);
// HUNT_LOG lets you point at a test log without changing config.json
const GAME_LOG = process.env.HUNT_LOG || config.gameLog;

const freshSession = () => ({
  kills: 0, deaths: 0, assists: 0, matches: 0, extracts: 0,
  startedAt: new Date().toISOString(),
});
let session = { ...freshSession(), ...(readJson(STATE_FILE, {}).session || {}) };
const live = { inMatch: false, downs: 0, lastDownAt: 0, exitReason: null, logFound: false, lastResult: null };
const undoStack = [];

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ---------- derived numbers ----------
function kdaOf(k, d, a) {
  const top = config.kdaFormula === 'kd' ? k : k + a;
  return d === 0 ? top : top / d;
}
function snapshot() {
  const { kills: k, deaths: d, assists: a, matches, extracts } = session;
  const kda = kdaOf(k, d, a);
  const L = config.lifetime || {};
  const hasLifetime = [L.kills, L.deaths, L.assists].every(v => Number.isFinite(v)) && L.deaths > 0;
  // lifetime before tonight vs lifetime including tonight's numbers
  const lifetimeKda = hasLifetime ? kdaOf(L.kills, L.deaths, L.assists) : null;
  const lifetimeNow = hasLifetime ? kdaOf(L.kills + k, L.deaths + d, L.assists + a) : null;
  return {
    ...session,
    kda,
    winRate: matches ? Math.round((extracts / matches) * 100) : null,
    lifetime: { kills: L.kills ?? null, deaths: L.deaths ?? null, assists: L.assists ?? null },
    lifetimeKda,
    lifetimeNow,
    delta: hasLifetime && (k || a || d) ? lifetimeNow - lifetimeKda : null,
    live: { ...live },
    config: { kdaFormula: config.kdaFormula, deathTracking: config.deathTracking, gameLog: GAME_LOG },
  };
}

// ---------- changes + live push ----------
const clients = new Set();
function broadcast(event) {
  const payload = `data: ${JSON.stringify({ state: snapshot(), event })}\n\n`;
  for (const res of clients) res.write(payload);
}
function change(mutator, event) {
  undoStack.push(JSON.stringify(session));
  if (undoStack.length > 100) undoStack.shift();
  mutator(session);
  for (const key of ['kills', 'deaths', 'assists', 'matches', 'extracts']) session[key] = Math.max(0, session[key] | 0);
  session.extracts = Math.min(session.extracts, session.matches);
  writeJson(STATE_FILE, { session });
  broadcast(event);
}
function log(...args) { console.log(new Date().toLocaleTimeString(), ...args); }

// ---------- Game.log watcher ----------
let logOffset = null; // null = first look: skip to the end, don't replay old matches
let partial = '';
function pollLog() {
  fs.stat(GAME_LOG, (err, st) => {
    if (err) { if (live.logFound) { live.logFound = false; broadcast({ type: 'status' }); } return; }
    if (!live.logFound) { live.logFound = true; broadcast({ type: 'status' }); }
    if (logOffset === null) { logOffset = st.size; return; }
    if (st.size < logOffset) { logOffset = 0; partial = ''; log('Game.log restarted (new game launch)'); }
    if (st.size === logOffset) return;
    const stream = fs.createReadStream(GAME_LOG, { start: logOffset, end: st.size - 1, encoding: 'utf8' });
    logOffset = st.size;
    let chunk = '';
    stream.on('data', d => { chunk += d; });
    stream.on('end', () => {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop();
      lines.forEach(handleLogLine);
    });
  });
}

function handleLogLine(line) {
  if (line.includes('CMetaMissionBag state: MissionStarted')) {
    if (!live.inMatch) {
      Object.assign(live, { inMatch: true, downs: 0, lastDownAt: 0, exitReason: null });
      log('Match started');
      broadcast({ type: 'matchStart' });
    }
    return;
  }
  if (!live.inMatch) return;

  if (line.includes("Starting UI state machine 'death/StateMachine'")) {
    live.downs++; live.lastDownAt = Date.now();
    log(`Downed (${live.downs} this match)`);
    if (config.deathTracking === 'downs') change(s => { s.deaths++; }, { type: 'stat', stat: 'deaths', delta: 1, auto: true });
    else broadcast({ type: 'downed' });
    return;
  }
  const m = line.match(/Client_OnDisconnect\(.*reasonType='(\w+)'/);
  if (m) { live.exitReason = m[1]; return; }

  if (line.includes('CMetaMissionBag state: ContentsDumped')) {
    const reason = live.exitReason;
    const downedJustBefore = live.lastDownAt && Date.now() - live.lastDownAt < 30000;
    live.inMatch = false;
    let result = null;
    if (reason === 'MissionRequested' && !downedJustBefore) result = 'extract';
    else if (reason === 'UserRequested' || reason === 'MissionRequested') result = 'death';
    if (!result) { log(`Match ended with unusual reason '${reason}', not counted`); broadcast({ type: 'status' }); return; }
    live.lastResult = result;
    log(`Match ended: ${result === 'extract' ? 'EXTRACTED' : 'died'} (reason ${reason}, ${live.downs} downs)`);
    const countDeath = result === 'death' && config.deathTracking === 'match';
    change(s => { s.matches++; if (result === 'extract') s.extracts++; if (countDeath) s.deaths++; }, { type: 'matchEnd', result });
  }
}
setInterval(pollLog, 1000);
pollLog();

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const STATS = { kill: 'kills', kills: 'kills', death: 'deaths', deaths: 'deaths', assist: 'assists', assists: 'assists' };

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const q = url.searchParams;

  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
    res.write(`data: ${JSON.stringify({ state: snapshot(), event: { type: 'hello' } })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clients.delete(res); clearInterval(ping); });
    return;
  }

  if (p.startsWith('/api/')) {
    const action = p.slice(5);
    const n = Number.parseInt(q.get('n') ?? '1', 10) || 0;

    if (STATS[action]) {
      const stat = STATS[action];
      change(s => { s[stat] += n; }, { type: 'stat', stat, delta: n });
      log(`${stat} ${n >= 0 ? '+' : ''}${n} -> ${session[stat]}`);
      return send(res, 200, snapshot());
    }
    switch (action) {
      case 'state': return send(res, 200, snapshot());
      case 'extract':
      case 'win': change(s => { s.matches++; s.extracts++; }, { type: 'matchEnd', result: 'extract', manual: true }); return send(res, 200, snapshot());
      case 'loss':
      case 'died': change(s => { s.matches++; }, { type: 'matchEnd', result: 'death', manual: true }); return send(res, 200, snapshot());
      case 'undo': {
        const prev = undoStack.pop();
        if (prev) { session = JSON.parse(prev); writeJson(STATE_FILE, { session }); broadcast({ type: 'undo' }); log('Undo'); }
        return send(res, 200, snapshot());
      }
      case 'reset': change(s => Object.assign(s, freshSession()), { type: 'reset' }); log('New session'); return send(res, 200, snapshot());
      case 'set': {
        // /api/set?lifetimeKills=2140&lifetimeDeaths=1010&lifetimeAssists=630
        const lt = { kills: 'lifetimeKills', deaths: 'lifetimeDeaths', assists: 'lifetimeAssists' };
        if (Object.values(lt).some(p => q.has(p))) {
          config.lifetime = { ...(config.lifetime || {}) };
          for (const [key, param] of Object.entries(lt)) {
            if (!q.has(param)) continue;
            const v = Number.parseInt(q.get(param), 10);
            config.lifetime[key] = Number.isFinite(v) && v >= 0 ? v : null;
          }
          delete config.lifetimeKda; // replaced by lifetime totals
          writeJson(CONFIG_FILE, config);
        }
        change(s => {
          for (const key of ['kills', 'deaths', 'assists', 'matches', 'extracts']) {
            if (q.has(key)) s[key] = Number.parseInt(q.get(key), 10) || 0;
          }
        }, { type: 'set' });
        return send(res, 200, snapshot());
      }
      // Preview the extract/death stamp without changing any numbers
      case 'test': broadcast({ type: 'matchEnd', result: q.get('what') === 'death' ? 'death' : 'extract', preview: true }); return send(res, 200, { ok: true });
      default: return send(res, 404, { error: `unknown action ${action}` });
    }
  }

  const file = p === '/' ? 'overlay.html' : p === '/control' ? 'control.html' : p.slice(1);
  const full = path.join(ROOT, 'public', path.normalize(file));
  if (!full.startsWith(path.join(ROOT, 'public'))) return send(res, 403, 'forbidden', 'text/plain');
  fs.readFile(full, (err, data) => {
    if (err) return send(res, 404, 'not found', 'text/plain');
    send(res, 200, data, MIME[path.extname(full)] || 'application/octet-stream');
  });
});

server.listen(config.port, '127.0.0.1', () => {
  log(`Hunt KDA overlay running`);
  log(`  OBS overlay:    http://localhost:${config.port}/`);
  log(`  Control panel:  http://localhost:${config.port}/control`);
  log(`  Watching:       ${GAME_LOG}`);
});

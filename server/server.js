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
  //   "downs"  = +1 for every down, including being downed again after a revive (not the death screen
  //              coming back after spectating - see the combat log notes below)
  //   "manual" = never; deaths only come from Touch Portal / the control panel
  deathTracking: 'match',
  // When you open Hunt's "Last Mission Statistics" page, read "Your Kills" and "Kill Assists" off the
  // screen (Windows' built-in text recognition, nothing saved) and fix this match's kills/assists to match.
  // Needs Hunt in borderless/windowed mode on the main monitor. false = off.
  lastMissionCheck: true,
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
  // streak: +N = N extracts in a row, -N = N deaths in a row, 0 = no matches yet
  streak: 0, bestStreak: 0,
  startedAt: new Date().toISOString(),
});
// update the streak for one finished match
function recordResult(s, result) {
  if (result === 'extract') {
    s.streak = s.streak > 0 ? s.streak + 1 : 1;
    s.bestStreak = Math.max(s.bestStreak, s.streak);
  } else {
    s.streak = s.streak < 0 ? s.streak - 1 : -1;
  }
}
let session = { ...freshSession(), ...(readJson(STATE_FILE, {}).session || {}) };
const live = { inMatch: false, downs: 0, screens: 0, lastDownAt: 0, exitReason: null, logFound: false, lastResult: null };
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
  for (const key of ['kills', 'deaths', 'assists', 'matches', 'extracts', 'bestStreak']) session[key] = Math.max(0, session[key] | 0);
  session.extracts = Math.min(session.extracts, session.matches);
  session.streak |= 0;
  writeJson(STATE_FILE, { session });
  broadcast(event);
}
// everything printed in the console also goes to server.log, so a session can be checked afterwards
const LOG_FILE = path.join(ROOT, 'server.log');
try { if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, path.join(ROOT, 'server.old.log')); } catch {}
function log(...args) {
  const now = new Date();
  console.log(now.toLocaleTimeString(), ...args);
  try { fs.appendFileSync(LOG_FILE, `${now.toLocaleString()} ${args.join(' ')}\n`); } catch {}
}

// ---------- Last Mission Statistics check ----------
// The kills/assists counted for the latest match: session totals when it started, so the match's own
// numbers are always "now minus then" (Touch Portal presses, undo and earlier fixes all included).
let matchTally = null; // { kills, assists } at match start, plus ended: true once it's over

const lastMission = (() => {
  const { spawn } = require('child_process');
  const SCRIPT = path.join(ROOT, 'last-mission-read.ps1');
  const GIVE_UP_MS = 60000; // stop reading if the page stays open this long without a clean read
  let proc = null, ready = false, buf = '', failures = 0, disabled = false, blackWarned = false;
  let reading = null; // { tally, reads: [], started, timer, closing }
  let inFlight = false;
  const enabled = () => !disabled && config.lastMissionCheck !== false && process.platform === 'win32' && fs.existsSync(SCRIPT);

  function launch() {
    if (proc || !enabled()) return;
    ready = false; buf = '';
    proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { windowsHide: true });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    proc.stderr.on('data', () => {});
    proc.on('error', () => {});
    proc.on('exit', () => {
      proc = null; ready = false; inFlight = false;
      if (++failures >= 3) { disabled = true; log('Last Mission Statistics: screen reader keeps stopping, turned off until restart'); }
      if (reading) setTimeout(ask, 500);
    });
  }
  function ask() {
    if (!reading) return;
    if (!proc) return launch();
    if (ready && !inFlight) { inFlight = true; proc.stdin.write('read\n'); }
  }
  function onLine(l) {
    if (l === 'READY') { ready = true; failures = 0; return ask(); }
    inFlight = false;
    if (!reading) return;
    if (l === 'BLACK') {
      if (!blackWarned) {
        blackWarned = true;
        log('Last Mission Statistics: the screen grab is black, so the page can\'t be read. Hunt is probably in exclusive fullscreen - use borderless/windowed.');
      }
    } else if (l.startsWith('ERR')) {
      log(`Last Mission Statistics: ${l}`);
    } else if (l.startsWith('OK ')) {
      const [, k, a] = /^OK (\d+) (\d+)/.exec(l) || [];
      if (k != null) {
        reading.reads.push([+k, +a]);
        const n = reading.reads.length;
        // two reads in a row that agree = done
        if (n >= 2 && reading.reads[n - 1][0] === reading.reads[n - 2][0] && reading.reads[n - 1][1] === reading.reads[n - 2][1]) return finish();
      }
    }
    // the page closed while this read was being made: use what we have
    if (reading.closing || Date.now() - reading.started > GIVE_UP_MS) return finish();
    setTimeout(ask, 250);
  }
  // use what was read: the latest clean read, if any
  function finish() {
    const r = reading; reading = null;
    if (!r) return;
    clearTimeout(r.timer);
    const last = r.reads[r.reads.length - 1];
    if (!last) { log('Last Mission Statistics: closed before the numbers could be read, not checked'); return; }
    const [kills, assists] = last;
    log(`Last Mission Statistics: Your Kills ${kills}, Kill Assists ${assists}`);
    const t = r.tally;
    if (t !== matchTally) { log('Last Mission Statistics: a new match started meanwhile, not adjusted'); return; }
    const hadK = session.kills - t.kills, hadA = session.assists - t.assists;
    if (hadK < 0 || hadA < 0) { log('Last Mission Statistics: tonight\'s numbers were reset or set by hand since this match started, not adjusted'); return; }
    if (hadK === kills && hadA === assists) {
      log(`Match - no adjustments needed (overlay had ${kills} kills, ${assists} assists this match)`);
      return;
    }
    const parts = [];
    if (hadK !== kills) parts.push(`Your Kills ${hadK} -> ${kills} (${kills > hadK ? '+' : ''}${kills - hadK})`);
    if (hadA !== assists) parts.push(`Kill Assists ${hadA} -> ${assists} (${assists > hadA ? '+' : ''}${assists - hadA})`);
    change(s => { s.kills += kills - hadK; s.assists += assists - hadA; }, { type: 'stat', stat: 'lastMission', auto: true });
    log(`Mismatch - ${parts.join(', ')}. Tonight now: ${session.kills} kills, ${session.assists} assists`);
  }
  return {
    // warm up after a match ends, so the first read is instant when the page opens
    prepare() { launch(); },
    pageOpened() {
      if (!enabled()) return;
      if (!matchTally || !matchTally.ended) {
        log('Last Mission Statistics opened, but this server didn\'t see that match from the start - not checked');
        return;
      }
      if (reading) return;
      reading = { tally: matchTally, reads: [], started: Date.now() };
      reading.timer = setTimeout(finish, GIVE_UP_MS + 5000);
      ask();
    },
    // let a read that's already under way finish first
    pageClosed() { if (!reading) return; if (inFlight) reading.closing = true; else finish(); },
    shutdown() { if (proc) { try { proc.stdin.end('quit\n'); } catch {} proc.kill(); } },
  };
})();
process.on('exit', () => lastMission.shutdown());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => { lastMission.shutdown(); process.exit(0); });

// ---------- Game.log watcher ----------
let logOffset = null; // null = first look: skip to the end, don't replay old matches
let partial = '';
let polling = false; // one read of Game.log at a time, so lines stay in order
function pollLog() {
  if (polling) return;
  polling = true;
  fs.stat(GAME_LOG, (err, st) => {
    const done = () => { polling = false; };
    if (err) { done(); if (live.logFound) { live.logFound = false; broadcast({ type: 'status' }); } return; }
    if (!live.logFound) { live.logFound = true; broadcast({ type: 'status' }); }
    if (logOffset === null) { logOffset = st.size; return done(); }
    if (st.size < logOffset) { logOffset = 0; partial = ''; log('Game.log restarted (new game launch)'); }
    if (st.size === logOffset) return done();
    const stream = fs.createReadStream(GAME_LOG, { start: logOffset, end: st.size - 1, encoding: 'utf8' });
    logOffset = st.size;
    let chunk = '';
    stream.on('data', d => { chunk += d; });
    stream.on('end', () => {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop();
      try { lines.forEach(handleLogLine); } finally { done(); }
    });
    stream.on('error', done);
  });
}

// ---------- telling real downs from the death screen coming back ----------
// Since the Dec 2026 game update, Hunt writes "Client_OnCombatLogReceived" (the record of who downed you)
// within a second of every real down. When the death screen reopens because the teammate you were
// spectating died, or because you pressed Stop Spectating, there is no combat log. So:
//   first death screen of a match      -> always a down
//   later death screen + combat log    -> a new down (you were revived and downed again)
//   later death screen, no combat log  -> not a new down
// Game versions from before the update don't write the combat log, so there every death screen counts.
const COMBAT_WINDOW_S = 3;   // combat log this close (in log seconds) to the death screen opening
const COMBAT_WAIT_MS = 4000; // how long to wait for a combat log written just after the death screen
let combatLogSeen = false;   // this game version writes combat logs
let lastCombatSec = null;
let pendingScreen = null;    // a death screen waiting for its combat log
const logSec = line => { const m = /^<(\d\d):(\d\d):(\d\d)>/.exec(line); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };
const secApart = (a, b) => { const d = Math.abs(a - b) % 86400; return Math.min(d, 86400 - d); };

function countDown(why) {
  live.downs++; live.lastDownAt = Date.now();
  log(`Downed (${live.downs} this match)${why}`);
  if (config.deathTracking === 'downs') change(s => { s.deaths++; }, { type: 'stat', stat: 'deaths', delta: 1, auto: true });
  else broadcast({ type: 'downed' });
}
function decideScreen(combat) {
  const p = pendingScreen;
  if (!p) return;
  pendingScreen = null; clearTimeout(p.timer);
  if (p.first) return countDown(combat ? '' : '  [first death screen of the match, no combat log]');
  if (combat) return countDown('  [combat log: downed again after a revive]');
  if (combatLogSeen) {
    log('Death screen came back with no combat log - spectating/teammate died, not a new down, not counted');
    return broadcast({ type: 'status' });
  }
  // older game version without combat logs: count every death screen
  countDown('  [no combat log in this game version]');
}

function handleLogLine(line) {
  // Hunt's Last Mission Statistics page (opened from the menu after a match)
  if (line.includes("Starting UI state machine 'lastmatch/StateMachine'")) return lastMission.pageOpened();
  if (line.includes("Stopping UI state machine 'lastmatch/StateMachine'")) return lastMission.pageClosed();

  if (line.includes('CMetaMissionBag state: MissionStarted')) {
    if (!live.inMatch) {
      Object.assign(live, { inMatch: true, downs: 0, screens: 0, lastDownAt: 0, exitReason: null });
      lastMission.pageClosed();
      matchTally = { kills: session.kills, assists: session.assists, ended: false };
      decideScreen(false); lastCombatSec = null;
      log('Match started');
      broadcast({ type: 'matchStart' });
    }
    return;
  }
  if (!live.inMatch) return;

  if (line.includes('OnCombatLogReceived')) {
    combatLogSeen = true;
    lastCombatSec = logSec(line);
    if (pendingScreen && (pendingScreen.sec == null || lastCombatSec == null || secApart(lastCombatSec, pendingScreen.sec) <= COMBAT_WINDOW_S)) decideScreen(true);
    return;
  }
  if (line.includes("Starting UI state machine 'death/StateMachine'")) {
    decideScreen(false); // an earlier screen still waiting
    const sec = logSec(line);
    pendingScreen = { sec, first: live.screens === 0 };
    live.screens++;
    if (lastCombatSec != null && sec != null && secApart(lastCombatSec, sec) <= COMBAT_WINDOW_S) return decideScreen(true);
    pendingScreen.timer = setTimeout(() => decideScreen(false), COMBAT_WAIT_MS);
    return;
  }
  const m = line.match(/Client_OnDisconnect\(.*reasonType='(\w+)'/);
  if (m) { live.exitReason = m[1]; return; }

  if (line.includes('CMetaMissionBag state: ContentsDumped')) {
    decideScreen(false);
    if (matchTally) matchTally.ended = true;
    lastMission.prepare();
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
    change(s => { s.matches++; if (result === 'extract') s.extracts++; if (countDeath) s.deaths++; recordResult(s, result); }, { type: 'matchEnd', result });
  }
}
setInterval(pollLog, 250); // 4x a second: the Last Mission Statistics page is often open for only a second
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
      case 'win': change(s => { s.matches++; s.extracts++; recordResult(s, 'extract'); }, { type: 'matchEnd', result: 'extract', manual: true }); return send(res, 200, snapshot());
      case 'loss':
      case 'died': change(s => { s.matches++; recordResult(s, 'death'); }, { type: 'matchEnd', result: 'death', manual: true }); return send(res, 200, snapshot());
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
          // streak: positive = wins in a row, negative = losses in a row
          for (const key of ['kills', 'deaths', 'assists', 'matches', 'extracts', 'streak', 'bestStreak']) {
            if (q.has(key)) s[key] = Number.parseInt(q.get(key), 10) || 0;
          }
          s.bestStreak = Math.max(s.bestStreak | 0, s.streak | 0);
        }, { type: 'set' });
        return send(res, 200, snapshot());
      }
      // Preview the extract/death stamp without changing any numbers
      case 'test': broadcast({ type: 'matchEnd', result: q.get('what') === 'death' ? 'death' : 'extract', preview: true }); return send(res, 200, { ok: true });
      default: return send(res, 404, { error: `unknown action ${action}` });
    }
  }

  // /horizontal and /intermission are the same overlay page in other layouts, so all show identical data
  const file = p === '/' || p === '/horizontal' || p === '/intermission' ? 'overlay.html' : p === '/control' ? 'control.html' : p.slice(1);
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

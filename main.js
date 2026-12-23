// Hunt KDA desktop overlay: shows the KDA board in a transparent, always-on-top,
// click-through window over the game.
// - If the KDA server (start.bat / server.js) is already running, it connects to that.
// - Otherwise it starts its own copy from ./server, which also serves OBS at the same address.
const { app, BrowserWindow, globalShortcut, Tray, Menu, nativeImage, screen, shell } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

// the two board shapes: tall (same as the stream overlay) or wide; pick one in the tray or with "layout" in client-settings.json
const LAYOUTS = {
  vertical:   { size: [533, 920], path: '/',           label: 'Vertical (tall)' },
  horizontal: { size: [874, 439], path: '/horizontal', label: 'Horizontal (wide)' },
};
const SERVER_DIR = path.join(__dirname, 'server');
const SETTINGS_FILE = path.join(__dirname, 'client-settings.json');

const serverConfig = readJson(path.join(SERVER_DIR, 'config.json'), {});
const PORT = Number(serverConfig.port) || 7777;
const BASE = `http://127.0.0.1:${PORT}`;

// Hotkeys: edit these in client-settings.json. "" turns one off.
// Format: modifiers (Ctrl, Alt, Shift) + key, e.g. "Ctrl+Alt+K", "Ctrl+Shift+F8", "F9", "num5", "Up".
const DEFAULT_HOTKEYS = {
  toggleOverlay: 'Ctrl+Alt+O',
  moveMode: 'Ctrl+Alt+E',
  bigger: 'Ctrl+Alt+Up',
  smaller: 'Ctrl+Alt+Down',
  kill: 'Ctrl+Alt+K',
  assist: 'Ctrl+Alt+A',
  death: 'Ctrl+Alt+D',
  undo: 'Ctrl+Alt+Z',
};
const DEFAULTS = { layout: 'vertical', scale: 0.4, opacity: 1, visible: true, x: null, y: null };
const settings = { ...DEFAULTS, ...readJson(SETTINGS_FILE, {}) };
settings.hotkeys = { ...DEFAULT_HOTKEYS, ...(settings.hotkeys || {}) };

let win = null, tray = null, editMode = false, editCssKey = null, serverOrigin = '';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveSettings() {
  if (win && !win.isDestroyed()) {
    const b = win.getBounds();
    settings.x = b.x; settings.y = b.y;
  }
  // keep hotkeys the user typed into the file while the app was running
  const onDisk = readJson(SETTINGS_FILE, null);
  if (onDisk && onDisk.hotkeys) settings.hotkeys = { ...DEFAULT_HOTKEYS, ...onDisk.hotkeys };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

// ---------- server ----------
function ping() {
  return new Promise(resolve => {
    const req = http.get(`${BASE}/api/state`, { timeout: 800 }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
async function ensureServer() {
  if (await ping()) { serverOrigin = 'start.bat server (already running)'; return; }
  require(path.join(SERVER_DIR, 'server.js')); // starts listening on the configured port
  serverOrigin = 'built-in server';
  for (let i = 0; i < 40 && !(await ping()); i++) await new Promise(r => setTimeout(r, 250));
}
function api(action) {
  http.get(`${BASE}/api/${action}`, res => res.resume()).on('error', () => {});
}

// ---------- window ----------
const layout = () => LAYOUTS[settings.layout] || LAYOUTS.vertical;
const boardUrl = () => `${BASE}${layout().path}`;
function sizeFor(scale) {
  const [w, h] = layout().size;
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}
function defaultPosition(size) {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - size.width - 24, y: wa.y + 120 };
}

function createWindow() {
  const size = sizeFor(settings.scale);
  const pos = settings.x == null ? defaultPosition(size) : { x: settings.x, y: settings.y };
  win = new BrowserWindow({
    ...size, ...pos,
    transparent: true, frame: false, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, movable: true, skipTaskbar: true, focusable: false,
    alwaysOnTop: true, show: false,
    webPreferences: { backgroundThrottling: false },
  });
  // 'screen-saver' level keeps it above borderless/windowed-fullscreen games
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true); // clicks go straight through to the game
  win.setOpacity(settings.opacity);
  win.loadURL(boardUrl());
  win.webContents.on('did-fail-load', () => setTimeout(() => win && win.loadURL(boardUrl()), 1000));
  win.once('ready-to-show', () => { if (settings.visible) win.showInactive(); });
  win.on('moved', saveSettings);
}

function setVisible(v) {
  settings.visible = v;
  if (v) win.showInactive(); else win.hide();
  saveSettings(); buildTrayMenu();
}
function setScale(scale) {
  settings.scale = Math.min(1.5, Math.max(0.15, Math.round(scale * 100) / 100));
  const b = win.getBounds();
  win.setBounds({ x: b.x, y: b.y, ...sizeFor(settings.scale) });
  saveSettings(); buildTrayMenu();
}
function setOpacity(o) {
  settings.opacity = o; win.setOpacity(o); saveSettings(); buildTrayMenu();
}
async function setEditMode(on) {
  editMode = on;
  if (on) {
    if (!win.isVisible()) setVisible(true);
    win.setIgnoreMouseEvents(false);
    win.setFocusable(true);
    editCssKey = await win.webContents.insertCSS(`
      html { -webkit-app-region: drag; cursor: move;
             background: rgba(0,0,0,.28) !important;
             outline: 3px dashed #ff8a2a; outline-offset: -3px; }`);
  } else {
    if (editCssKey) { await win.webContents.removeInsertedCSS(editCssKey); editCssKey = null; }
    win.setIgnoreMouseEvents(true);
    win.setFocusable(false);
    saveSettings();
  }
  buildTrayMenu();
}
// switch between the tall and wide board; keeps the size % and the top-left corner
function setLayout(name) {
  if (!LAYOUTS[name] || name === settings.layout) return;
  settings.layout = name;
  const b = win.getBounds();
  win.setBounds({ x: b.x, y: b.y, ...sizeFor(settings.scale) });
  win.loadURL(boardUrl());
  saveSettings(); buildTrayMenu();
}
function resetPosition() {
  const size = sizeFor(settings.scale);
  win.setBounds({ ...size, ...defaultPosition(size) });
  saveSettings();
}

// ---------- hotkeys + tray ----------
const ACTIONS = {
  toggleOverlay: ['Show / hide overlay', () => setVisible(!win.isVisible())],
  moveMode: ['Move mode on / off', () => setEditMode(!editMode)],
  bigger: ['Bigger', () => setScale(settings.scale + 0.05)],
  smaller: ['Smaller', () => setScale(settings.scale - 0.05)],
  kill: ['Kill +1', () => api('kill')],
  assist: ['Assist +1', () => api('assist')],
  death: ['Death +1', () => api('death')],
  undo: ['Undo', () => api('undo')],
};
// action -> problem text, for keys that could not be registered
let hotkeyProblems = {};
function registerHotkeys() {
  globalShortcut.unregisterAll();
  hotkeyProblems = {};
  for (const [action, [, fn]] of Object.entries(ACTIONS)) {
    const accel = String(settings.hotkeys[action] || '').trim();
    if (!accel) continue;
    try {
      if (!globalShortcut.register(accel, fn)) hotkeyProblems[action] = 'taken by another app';
    } catch {
      hotkeyProblems[action] = 'not a valid key';
    }
  }
  for (const [action, why] of Object.entries(hotkeyProblems)) console.log(`Hotkey ${action} "${settings.hotkeys[action]}": ${why}`);
}
function reloadHotkeys() {
  const onDisk = readJson(SETTINGS_FILE, {});
  settings.hotkeys = { ...DEFAULT_HOTKEYS, ...(onDisk.hotkeys || {}) };
  registerHotkeys();
  buildTrayMenu();
  const n = Object.keys(hotkeyProblems).length;
  tray.displayBalloon({ title: 'Hunt KDA Overlay', content: n ? `Hotkeys reloaded, ${n} couldn't be set (see tray > Hotkeys)` : 'Hotkeys reloaded' });
}

function buildTrayMenu() {
  if (!tray) return;
  const pct = Math.round(settings.scale * 100);
  const menu = Menu.buildFromTemplate([
    { label: `Hunt KDA Overlay — ${serverOrigin}`, enabled: false },
    { type: 'separator' },
    { label: 'Show overlay', type: 'checkbox', checked: settings.visible, accelerator: 'Ctrl+Alt+O', click: () => setVisible(!settings.visible) },
    { label: 'Move mode (drag to reposition)', type: 'checkbox', checked: editMode, accelerator: 'Ctrl+Alt+E', click: () => setEditMode(!editMode) },
    { label: `Size: ${pct}%`, submenu: [0.25, 0.3, 0.35, 0.4, 0.5, 0.6, 0.75, 1].map(s => ({
        label: `${Math.round(s * 100)}%`, type: 'radio', checked: Math.abs(settings.scale - s) < 0.001, click: () => setScale(s) })) },
    { label: `Opacity: ${Math.round(settings.opacity * 100)}%`, submenu: [1, 0.9, 0.8, 0.7, 0.6, 0.5].map(o => ({
        label: `${Math.round(o * 100)}%`, type: 'radio', checked: Math.abs(settings.opacity - o) < 0.001, click: () => setOpacity(o) })) },
    { label: `Layout: ${layout().label}`, submenu: Object.entries(LAYOUTS).map(([name, l]) => ({
        label: l.label, type: 'radio', checked: settings.layout === name, click: () => setLayout(name) })) },
    { label: 'Reset position', click: resetPosition },
    { type: 'separator' },
    { label: 'Open control panel', click: () => shell.openExternal(`http://localhost:${PORT}/control`) },
    { label: 'Hotkeys', submenu: [
        ...Object.entries(ACTIONS).map(([action, [label]]) => {
          const accel = settings.hotkeys[action] || 'off';
          const problem = hotkeyProblems[action] ? `  ⚠ ${hotkeyProblems[action]}` : '';
          return { label: `${label}    ${accel}${problem}`, enabled: false };
        }),
        { type: 'separator' },
        { label: 'Edit hotkeys…', click: () => { saveSettings(); shell.openPath(SETTINGS_FILE); } },
        { label: 'Reload hotkeys', click: reloadHotkeys },
      ] },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(SERVER_DIR, 'public', 'board.png')).resize({ height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('Hunt KDA Overlay');
  tray.on('click', () => tray.popUpContextMenu());
  buildTrayMenu();
}

// ---------- start ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    await ensureServer();
    createWindow();
    registerHotkeys();
    createTray();
    saveSettings(); // writes client-settings.json with the hotkey list so it's there to edit
    console.log(`Overlay running (${serverOrigin}) at ${BASE}/`);

    // test hook: KDA_SNAPSHOT=file.png saves what the overlay window shows, then quits
    if (process.env.KDA_SNAPSHOT) {
      win.webContents.once('did-finish-load', () => setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.KDA_SNAPSHOT, img.toPNG());
        console.log('snapshot saved', win.getBounds());
        app.quit();
      }, 3000));
    }
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => app.quit());
}

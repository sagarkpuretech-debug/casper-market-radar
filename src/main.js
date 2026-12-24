'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, screen, shell, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const { Config } = require('./config');
const { Scheduler } = require('./scheduler');
const { Tts } = require('./tts');

let buddyWin = null;
let panelWin = null;
let tray = null;
let config = null;
let scheduler = null;
let tts = null;

const USER_DIR = path.join(app.getPath('userData'), 'data');

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */

function createBuddy() {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  const w = 460;
  const h = 560;
  const side = config.get().character.side === 'left' ? 16 : width - w - 16;

  buddyWin = new BrowserWindow({
    width: w,
    height: h,
    x: Math.round(side),
    y: Math.round(height - h + 8),
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  buddyWin.setAlwaysOnTop(true, 'screen-saver');
  buddyWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  buddyWin.loadFile(path.join(__dirname, '..', 'renderer', 'buddy.html'));
  // Idle: clicks pass through to whatever is behind. The renderer turns this
  // off while the cursor is over the character or a bubble.
  buddyWin.setIgnoreMouseEvents(true, { forward: true });
  buddyWin.on('closed', () => (buddyWin = null));
  return buddyWin;
}

function createPanel(tab = 'feed') {
  if (panelWin && !panelWin.isDestroyed()) {
    panelWin.webContents.send('panel:tab', tab);
    panelWin.show();
    panelWin.focus();
    return panelWin;
  }
  panelWin = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 720,
    minHeight: 520,
    title: 'Stock Buddy',
    backgroundColor: '#0f1117',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  panelWin.loadFile(path.join(__dirname, '..', 'renderer', 'panel.html'), { query: { tab } });
  panelWin.on('closed', () => (panelWin = null));
  panelWin.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  return panelWin;
}

function send(channel, payload) {
  for (const win of [buddyWin, panelWin]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

/* ------------------------------------------------------------------ */
/* Tray                                                               */
/* ------------------------------------------------------------------ */

function trayIcon() {
  const p = path.join(__dirname, '..', 'renderer', 'tray.png');
  if (fs.existsSync(p)) {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
  }
  return nativeImage.createEmpty();
}

function buildTray() {
  tray = new Tray(trayIcon());
  const refresh = () => {
    const cfg = config.get();
    const menu = Menu.buildFromTemplate([
      { label: 'Check news now', click: () => scheduler.poll({ speak: true }) },
      { label: 'Read me the top story', click: () => speakTop() },
      { label: 'Market briefing now', click: () => runBriefing('midday') },
      { type: 'separator' },
      { label: 'Open news feed', click: () => createPanel('feed') },
      { label: 'Settings', click: () => createPanel('settings') },
      { type: 'separator' },
      {
        label: 'Show character',
        type: 'checkbox',
        checked: !!(buddyWin && buddyWin.isVisible()),
        click: (mi) => {
          if (!buddyWin) createBuddy();
          else if (mi.checked) buddyWin.show();
          else buddyWin.hide();
        }
      },
      {
        label: 'Mute voice',
        type: 'checkbox',
        checked: cfg.voice.engine === 'off',
        click: (mi) => {
          config.save({ voice: { engine: mi.checked ? 'off' : 'sapi' } });
          tts.setConfig(config.get().voice);
          if (mi.checked) tts.stop();
          send('config:changed', config.get());
          refresh();
        }
      },
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: cfg.startWithWindows,
        click: (mi) => {
          config.save({ startWithWindows: mi.checked });
          applyAutoStart();
          refresh();
        }
      },
      { type: 'separator' },
      { label: 'Stop talking', click: () => tts.stop() },
      { label: 'Quit', click: () => app.quit() }
    ]);
    tray.setContextMenu(menu);
  };
  tray.setToolTip('Stock Buddy');
  tray.on('click', () => createPanel('feed'));
  tray.on('double-click', () => createPanel('feed'));
  refresh();
  return refresh;
}

function applyAutoStart() {
  if (process.platform !== 'win32') return;
  app.setLoginItemSettings({
    openAtLogin: !!config.get().startWithWindows,
    path: process.execPath,
    args: ['--hidden']
  });
}

/* ------------------------------------------------------------------ */
/* Actions                                                            */
/* ------------------------------------------------------------------ */

async function speakItem(item) {
  send('buddy:say', {
    text: item.line || item.title,
    title: item.title,
    impact: item.impact,
    direction: item.direction,
    securities: (item.securities || []).map((s) => s.symbol),
    url: item.url,
    source: item.source,
    isBriefing: !!item.isBriefing
  });
  await tts.say(item.line || item.title, { priority: !!item.isBriefing });
}

async function speakTop() {
  const top = scheduler.feed[0];
  if (!top) {
    send('buddy:say', { text: 'Nothing in the feed yet.' });
    return tts.say('Nothing in the feed yet.');
  }
  return speakItem(top);
}

async function runBriefing(kind) {
  const b = await scheduler.briefing(kind);
  return speakItem({ ...b, isBriefing: true, line: b.text, impact: 100, title: `${kind} briefing` });
}

/* ------------------------------------------------------------------ */
/* IPC                                                                */
/* ------------------------------------------------------------------ */

function wireIpc(refreshTray) {
  ipcMain.handle('config:get', () => config.get());
  ipcMain.handle('config:save', (_e, patch) => {
    const next = config.save(patch);
    tts.setConfig(next.voice);
    scheduler.quotes.setConfig(next.quotes);
    scheduler.llm.cfg = next.llm;
    applyAutoStart();
    refreshTray();
    send('config:changed', next);
    return next;
  });

  ipcMain.handle('feed:get', () => scheduler.feed.slice(0, 200));
  ipcMain.handle('feed:poll', async () => {
    const r = await scheduler.poll({ speak: false });
    return r.newItems.length;
  });
  ipcMain.handle('feed:clear', () => {
    scheduler.feed = [];
    scheduler.saveFeed();
    send('feed:items', []);
    return true;
  });

  ipcMain.handle('speak:item', (_e, id) => {
    const item = scheduler.feed.find((i) => i.id === id);
    if (item) return speakItem(item);
    return false;
  });
  ipcMain.handle('speak:text', (_e, text) => tts.say(text));
  ipcMain.handle('speak:stop', () => tts.stop());
  ipcMain.handle('speak:top', () => speakTop());
  ipcMain.handle('briefing:run', (_e, kind) => runBriefing(kind || 'midday'));

  ipcMain.handle('ask', async (_e, question) => {
    const res = await scheduler.answer(question);
    if (res.text) {
      send('buddy:say', { text: res.text, title: question });
      tts.say(res.text);
    }
    return res;
  });

  ipcMain.handle('quote:get', (_e, symbol) => scheduler.quotes.quote(symbol));
  ipcMain.handle('market:snapshot', () => scheduler.quotes.marketSnapshot());
  ipcMain.handle('voices:list', () => Tts.listVoices());
  ipcMain.handle('universe:refresh', () => scheduler.refreshUniverse());
  ipcMain.handle('universe:size', () => scheduler.index.size);
  ipcMain.handle('feeds:health', async () => {
    const { Collector, FEEDS } = require('./collect');
    const out = [];
    for (const f of FEEDS) {
      const c = new Collector({ feeds: [f], includeExchange: false, maxAgeHours: 24 * 14 });
      const items = await c.collect();
      out.push({ id: f.id, name: f.name, ok: items.length > 0, items: items.length, error: c.lastErrors[0] || null });
    }
    return out;
  });

  ipcMain.on('buddy:mouse', (_e, over) => {
    if (buddyWin && !buddyWin.isDestroyed()) {
      buddyWin.setIgnoreMouseEvents(!over, { forward: true });
    }
  });
  ipcMain.on('panel:open', (_e, tab) => createPanel(tab || 'feed'));
  ipcMain.on('open:external', (_e, url) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  ipcMain.on('buddy:hide', () => buddyWin && buddyWin.hide());
}

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */

const single = app.requestSingleInstanceLock();
if (!single) {
  app.quit();
} else {
  app.on('second-instance', () => createPanel('feed'));

  app.whenReady().then(async () => {
    fs.mkdirSync(USER_DIR, { recursive: true });
    config = new Config(USER_DIR);

    tts = new Tts(config.get().voice);
    tts.onStateChange = (speaking) => send('buddy:speaking', speaking);

    scheduler = new Scheduler({
      dir: USER_DIR,
      config,
      onItems: (items) => {
        send('feed:items', scheduler.feed.slice(0, 200));
        send('feed:new', items);
      },
      onSpeak: speakItem,
      onStatus: (s) => send('status', s)
    });

    createBuddy();
    const refreshTray = buildTray();
    wireIpc(refreshTray);
    applyAutoStart();

    scheduler.start();

    // Mood follows the indices, when prices are reachable.
    setInterval(async () => {
      if (!config.get().character.reactToMarket) return;
      const snap = await scheduler.quotes.marketSnapshot().catch(() => []);
      if (snap.length) send('buddy:market', snap);
    }, 5 * 60 * 1000);
  });

  app.on('window-all-closed', (e) => {
    // Tray app: closing the panel must not quit.
  });
  app.on('before-quit', () => {
    if (scheduler) scheduler.stop();
    if (tts) tts.stop();
  });
}

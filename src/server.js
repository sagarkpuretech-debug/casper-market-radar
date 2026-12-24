'use strict';
/**
 * Localhost web mode. Same pipeline as the desktop app, no Electron.
 *
 *   npm run web          -> http://localhost:4317
 *   PORT=8080 npm run web
 *
 * Voice runs in the browser via the Web Speech API, so this works on any OS
 * and needs no Windows SAPI and no API key.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { Config } = require('./config');
const { Scheduler } = require('./scheduler');
const { Tts } = require('./tts');
const { synthesizeFilingNews } = require('./collect');

const PORT = Number(process.env.PORT) || 4317;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.SB_DATA_DIR || path.join(os.homedir(), '.stock-buddy');
const READ_ONLY = process.env.CASPER_READONLY === '1' || process.env.CASPER_READONLY === 'true';

fs.mkdirSync(DATA_DIR, { recursive: true });
const SEED_DIR = path.join(__dirname, '..', 'seed-data');
if (fs.existsSync(SEED_DIR)) {
  for (const name of ['feed.json', 'securities.json', 'seen.json']) {
    const src = path.join(SEED_DIR, name);
    const dst = path.join(DATA_DIR, name);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
      console.log(`  seeded ${name} -> ${DATA_DIR}`);
    }
  }
}
const config = new Config(DATA_DIR);

function sanitizeConfig(cfg) {
  return {
    ...cfg,
    voice: { ...(cfg.voice || {}), elevenLabsKey: '' },
    llm: { ...(cfg.llm || {}), apiKey: '' },
    quotes: {
      ...(cfg.quotes || {}),
      dhanAccessToken: '',
      angelApiKey: '',
      angelPassword: '',
      angelTotpSecret: ''
    }
  };
}

function forbidden(msg = 'Disabled in read-only mode') {
  const err = new Error(msg);
  err.statusCode = 403;
  return err;
}

// Server-side speech is opt-in: by default the browser speaks, so the voice
// comes out of whichever machine has the page open.
const serverTts = new Tts(config.get().voice);
const SERVER_SPEAKS = process.env.SB_SERVER_VOICE === '1';

// Items the browser has not yet spoken. The page drains this on poll.
let speakQueue = [];

const scheduler = new Scheduler({
  dir: DATA_DIR,
  config,
  onItems: () => {},
  onSpeak: async (item) => {
    const line = item.line || item.title;
    speakQueue.push({
      id: item.id || 'briefing-' + Date.now(),
      text: line,
      title: item.title,
      impact: item.impact,
      direction: item.direction || null,
      securities: (item.securities || []).map((s) => s.symbol),
      url: item.url || null,
      source: item.source || null,
      isBriefing: !!item.isBriefing,
      at: Date.now()
    });
    speakQueue = speakQueue.slice(-20);
    if (SERVER_SPEAKS) await serverTts.say(line);
  },
  onStatus: (s) => {
    lastStatus = { ...s, at: Date.now() };
    if (s.phase === 'idle' || s.phase === 'universe-ready') {
      console.log(
        `[${new Date().toLocaleTimeString()}] ${s.phase}` +
          (s.collected != null ? ` collected=${s.collected} kept=${s.kept} spoke=${s.spoke || 0}` : '') +
          (s.universe ? ` universe=${s.universe}` : '')
      );
    }
  }
});
let lastStatus = { phase: 'starting' };

/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy(new Error('body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(new Error('bad JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, rel) {
  const root = path.join(__dirname, '..', 'renderer');
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404);
      return res.end('not found');
    }
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      ...(ext === '.html' ? { 'Cache-Control': 'no-store, must-revalidate', Pragma: 'no-cache' } : {})
    });
    res.end(buf);
  });
}

const routes = {
  'GET /api/health': async () => ({
    ok: true,
    universe: scheduler.index.size,
    feed: scheduler.feed.length,
    status: lastStatus,
    ...(READ_ONLY ? {} : { dataDir: DATA_DIR }),
    readOnly: READ_ONLY,
    serverVoice: SERVER_SPEAKS
  }),
  'GET /api/feed': async () => ({ items: scheduler.feed.slice(0, 200) }),
  'GET /api/speak-queue': async () => {
    const q = speakQueue;
    speakQueue = [];
    return { items: q };
  },
  'POST /api/poll': async () => {
    const r = await scheduler.poll({ speak: true });
    return { kept: r.newItems.length, spoke: r.spoke, items: r.newItems };
  },
  'GET /api/config': async () => (READ_ONLY ? sanitizeConfig(config.get()) : config.get()),
  'POST /api/config': async (body) => {
    if (READ_ONLY) throw forbidden();
    const next = config.save(body);
    serverTts.setConfig(next.voice);
    scheduler.quotes.setConfig(next.quotes);
    scheduler.llm.cfg = next.llm;
    return next;
  },
  'POST /api/ask': async (body) => scheduler.answer(String(body.question || '')),
  'POST /api/draft-news': async (body) => {
    const item = scheduler.feed.find((i) => i.id === body.id) || body.item;
    if (!item) throw new Error('item not found');
    const leadStock = (item.securities || []).find((s) => s.kind === 'stock');
    const quote = leadStock ? await scheduler.quotes.quote(leadStock.symbol, 'stock').catch(() => null) : null;
    const fallback = synthesizeFilingNews(item, quote);
    if (scheduler.llm.enabled) {
      try {
        const ai = await scheduler.llm.draftNews(item, quote);
        if (ai && ai.headline && ai.body) {
          return { ...fallback, headline: ai.headline, body: ai.body, quote, usedLlm: true };
        }
      } catch (_) {}
    }
    return { ...fallback, quote, usedLlm: false };
  },
  'GET /api/snapshot': async () => ({ indices: await scheduler.quotes.marketSnapshot().catch(() => []) }),
  'POST /api/briefing': async (body) => scheduler.briefing(body.kind || 'midday'),
  'POST /api/universe/refresh': async () => {
    if (READ_ONLY) throw forbidden();
    return scheduler.refreshUniverse();
  },
  'GET /api/feeds/health': async () => {
    const { Collector, FEEDS } = require('./collect');
    const out = [];
    for (const f of FEEDS) {
      const c = new Collector({ feeds: [f], includeExchange: false, maxAgeHours: 24 * 14 });
      const items = await c.collect();
      out.push({ id: f.id, name: f.name, ok: items.length > 0, items: items.length, error: c.lastErrors[0] || null });
    }
    return { feeds: out };
  },
  'POST /api/shutdown': async () => {
    if (READ_ONLY) throw forbidden();
    setTimeout(() => {
      scheduler.stop();
      serverTts.stop();
      server.close(() => process.exit(0));
    }, 150);
    return { ok: true, stopping: true };
  }
};

const AUTH_PASS = process.env.CASPER_PASS || '';
const AUTH_USER = process.env.CASPER_USER || 'casper';

function checkAuth(req, res) {
  if (!AUTH_PASS) return true;
  const hdr = req.headers.authorization || '';
  if (hdr.startsWith('Basic ')) {
    const decoded = Buffer.from(hdr.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx >= 0 && decoded.slice(0, idx) === AUTH_USER && decoded.slice(idx + 1) === AUTH_PASS) {
      return true;
    }
  }
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Casper Market Radar"' });
  res.end('Authentication required');
  return false;
}

const server = http.createServer(async (req, res) => {
  if (!checkAuth(req, res)) return;
  const url = new URL(req.url, `http://${req.headers.host}`);
  const key = `${req.method} ${url.pathname}`;

  if (url.pathname === '/' ) return serveStatic(res, 'web.html');
  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname.replace(/^\//, ''));

  const handler = routes[key];
  if (!handler) return sendJson(res, 404, { error: 'no such endpoint', endpoint: key });

  try {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const out = await handler(body, url);
    sendJson(res, 200, out);
  } catch (err) {
    sendJson(res, err.statusCode || 500, { error: err.message });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`\n  Casper is already running at http://${HOST}:${PORT}\n`);
    process.exit(0);
  }
  throw err;
});

server.listen(PORT, HOST, async () => {
  console.log(`\n  Casper Market Radar  ->  http://${HOST}:${PORT}`);
  console.log(`  data dir: ${DATA_DIR}`);
  console.log(`  voice: ${SERVER_SPEAKS ? 'server (Windows SAPI)' : 'browser (open the page to hear it)'}\n`);
  await scheduler.start();
});

process.on('SIGINT', () => {
  scheduler.stop();
  serverTts.stop();
  server.close(() => process.exit(0));
});

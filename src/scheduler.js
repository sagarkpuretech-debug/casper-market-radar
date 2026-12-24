'use strict';
/**
 * The loop that ties it together: poll, filter, decide whether to speak,
 * and fire the scheduled briefings. Market hours and quiet hours are
 * evaluated in IST regardless of the machine's timezone.
 */
const fs = require('fs');
const path = require('path');
const { Collector, FEEDS } = require('./collect');
const { SecuritiesIndex, refresh } = require('./securities');
const { filterItems } = require('./filter');
const { Llm } = require('./llm');
const { Quotes, spokenQuote } = require('./quotes');

const IST_OFFSET_MIN = 330;

function istNow(d = new Date()) {
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  return new Date(utc + IST_OFFSET_MIN * 60000);
}

function minutesOfDay(d) {
  return d.getHours() * 60 + d.getMinutes();
}

function parseHm(hm) {
  const [h, m] = String(hm || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function isWeekday(d) {
  const day = d.getDay();
  return day >= 1 && day <= 5;
}

function inMarketHours(cfg, now = istNow()) {
  if (!isWeekday(now)) return false;
  const mins = minutesOfDay(now);
  return mins >= parseHm(cfg.marketHours.start) && mins <= parseHm(cfg.marketHours.end);
}

function inQuietHours(cfg, now = istNow()) {
  if (!cfg.quietHours?.enabled) return false;
  const mins = minutesOfDay(now);
  const start = parseHm(cfg.quietHours.start);
  const end = parseHm(cfg.quietHours.end);
  return start <= end ? mins >= start && mins <= end : mins >= start || mins <= end;
}

class Scheduler {
  constructor({ dir, config, onItems, onSpeak, onStatus }) {
    this.dir = dir;
    this.config = config;
    this.onItems = onItems || (() => {});
    this.onSpeak = onSpeak || (() => {});
    this.onStatus = onStatus || (() => {});

    this.securitiesPath = path.join(dir, 'securities.json');
    this.seenPath = path.join(dir, 'seen.json');
    this.feedPath = path.join(dir, 'feed.json');

    this.seen = this.loadSeen();
    this.index = this.loadIndex();
    this.llm = new Llm(config.get().llm);
    this.quotes = new Quotes(config.get().quotes);
    this.feed = this.loadFeed();
    this.spokenTimes = [];
    this.timer = null;
    this.briefingsDone = {};
    this.running = false;
    this.lastPollAt = null;
    this.lastErrors = [];
  }

  /* ---------------- persistence ---------------- */

  loadSeen() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.seenPath, 'utf8'));
      const cutoff = Date.now() - 5 * 86400000;
      const kept = Object.entries(raw).filter(([, t]) => t > cutoff);
      this.seenMap = new Map(kept);
      return new Set(kept.map(([id]) => id));
    } catch (_) {
      this.seenMap = new Map();
      return new Set();
    }
  }

  saveSeen() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.seenPath, JSON.stringify(Object.fromEntries(this.seenMap)), 'utf8');
    } catch (_) {}
  }

  loadIndex() {
    try {
      if (fs.existsSync(this.securitiesPath)) {
        return new SecuritiesIndex(JSON.parse(fs.readFileSync(this.securitiesPath, 'utf8')));
      }
    } catch (_) {}
    return new SecuritiesIndex();
  }

  loadFeed() {
    try {
      return JSON.parse(fs.readFileSync(this.feedPath, 'utf8')).slice(0, 300);
    } catch (_) {
      return [];
    }
  }

  saveFeed() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.feedPath, JSON.stringify(this.feed.slice(0, 300)), 'utf8');
    } catch (_) {}
  }

  /* ---------------- universe ---------------- */

  async refreshUniverse() {
    this.onStatus({ phase: 'refreshing-universe' });
    try {
      const { data, log } = await refresh(fs.existsSync(this.securitiesPath) ? this.securitiesPath : undefined);
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.securitiesPath, JSON.stringify(data), 'utf8');
      this.index = new SecuritiesIndex(data);
      this.onStatus({ phase: 'universe-ready', size: this.index.size, log });
      return { size: this.index.size, log };
    } catch (err) {
      this.onStatus({ phase: 'universe-failed', error: err.message, size: this.index.size });
      return { size: this.index.size, log: [err.message] };
    }
  }

  /* ---------------- speaking policy ---------------- */

  canSpeak(now = istNow()) {
    const cfg = this.config.get();
    if (cfg.voice.engine === 'off') return false;
    if (inQuietHours(cfg, now)) return false;
    if (cfg.speakOnlyDuringMarketHours && !inMarketHours(cfg, now)) return false;
    const hourAgo = Date.now() - 3600000;
    this.spokenTimes = this.spokenTimes.filter((t) => t > hourAgo);
    return this.spokenTimes.length < (cfg.maxSpokenPerHour ?? 8);
  }

  noteSpoken() {
    this.spokenTimes.push(Date.now());
  }

  /** The sentence read aloud: the model's line when there is one, else a built one. */
  lineFor(item) {
    if (item.say) return item.say;
    const stocks = (item.securities || []).filter((s) => s.kind === 'stock').slice(0, 2);
    // Strip a leading "SYMBOL: " that exchange filings carry.
    const title = item.title.replace(/^[A-Z0-9&.\- ]{2,18}:\s*/, '').trim();
    const lower = title.toLowerCase();
    // Only name the company if the headline does not already open with it,
    // otherwise the line reads "Reliance: Reliance Q2 profit...".
    const needed = stocks.filter((s) => {
      const first = s.name.split(/\s+/)[0].toLowerCase();
      return !lower.startsWith(s.name.toLowerCase()) && !lower.startsWith(first);
    });
    const lead = needed.length ? `${needed.map((s) => s.name).join(' and ')}: ` : '';
    return `${lead}${title}`;
  }

  /* ---------------- the poll ---------------- */

  async poll({ speak = true } = {}) {
    const cfg = this.config.get();
    this.onStatus({ phase: 'polling' });

    const feeds = FEEDS.filter((f) => !(cfg.disabledFeeds || []).includes(f.id));
    const collector = new Collector({ feeds, seen: this.seen, includeExchange: true });

    let raw = [];
    try {
      raw = await collector.collect();
    } catch (err) {
      this.lastErrors = [err.message];
      this.onStatus({ phase: 'poll-failed', error: err.message });
      return { newItems: [], spoke: 0 };
    }
    this.lastErrors = collector.lastErrors;
    this.lastPollAt = new Date().toISOString();

    this.llm.cfg = cfg.llm;
    const { items } = await filterItems(raw, this.index, cfg, this.llm.enabled ? this.llm : null);

    // Mark everything collected as seen, kept or not, so it is not re-scored.
    for (const r of raw) {
      this.seen.add(r.id);
      this.seenMap.set(r.id, Date.now());
    }
    this.saveSeen();

    if (!items.length) {
      this.onStatus({
        phase: 'idle',
        collected: raw.length,
        kept: 0,
        feedErrors: this.lastErrors,
        universe: this.index.size
      });
      return { newItems: [], spoke: 0 };
    }

    const stamped = items.map((i) => ({ ...i, line: this.lineFor(i), addedAt: new Date().toISOString() }));
    this.feed = [...stamped, ...this.feed].slice(0, 300);
    this.saveFeed();
    this.onItems(stamped);

    let spoke = 0;
    if (speak) {
      const floor = cfg.speakFloor ?? 55;
      const worth = stamped.filter((i) => i.impact >= floor);
      for (const item of worth) {
        if (!this.canSpeak()) break;
        this.noteSpoken();
        spoke++;
        await this.onSpeak(item);
      }
    }

    this.onStatus({
      phase: 'idle',
      collected: raw.length,
      kept: stamped.length,
      spoke,
      feedErrors: this.lastErrors,
      universe: this.index.size,
      lastPollAt: this.lastPollAt
    });
    return { newItems: stamped, spoke };
  }

  /* ---------------- briefings ---------------- */

  async briefing(kind) {
    const cfg = this.config.get();
    const snap = await this.quotes.marketSnapshot().catch(() => []);
    const indexLine = snap.length
      ? snap.map((s) => `${s.label} ${s.changePct >= 0 ? 'up' : 'down'} ${Math.abs(s.changePct).toFixed(2)} percent`).join(', ')
      : null;

    const since = Date.now() - (kind === 'preOpen' ? 16 : 5) * 3600000;
    const top = this.feed
      .filter((i) => new Date(i.addedAt).getTime() > since)
      .sort((a, b) => b.impact - a.impact)
      .slice(0, 5);

    const opener =
      kind === 'preOpen'
        ? 'Good morning. Here is what matters before the open.'
        : kind === 'midday'
        ? 'Midday check.'
        : 'Market is closed. Here is the wrap.';

    const parts = [opener];
    if (indexLine) parts.push(indexLine + '.');
    if (!top.length) parts.push('Nothing material on the wires.');
    else top.forEach((t, n) => parts.push(`${n + 1}. ${t.line}`));

    const text = parts.join(' ');
    return { kind, text, items: top, snapshot: snap };
  }

  checkBriefings() {
    const cfg = this.config.get();
    if (!cfg.briefings?.enabled) return null;
    const now = istNow();
    if (!isWeekday(now)) return null;
    const mins = minutesOfDay(now);
    const dayKey = now.toISOString().slice(0, 10);

    for (const kind of ['preOpen', 'midday', 'close']) {
      const at = parseHm(cfg.briefings[kind]);
      const key = `${dayKey}:${kind}`;
      if (this.briefingsDone[key]) continue;
      // Fire within a 10-minute window so a sleeping laptop still gets it.
      if (mins >= at && mins <= at + 10) {
        this.briefingsDone[key] = true;
        return kind;
      }
    }
    return null;
  }

  /* ---------------- run loop ---------------- */

  async tick() {
    const cfg = this.config.get();
    try {
      const briefing = this.checkBriefings();
      if (briefing) {
        const b = await this.briefing(briefing);
        if (this.canSpeak()) {
          this.noteSpoken();
          await this.onSpeak({ ...b, isBriefing: true, line: b.text, impact: 100, title: `${briefing} briefing` });
        }
      }
      await this.poll({ speak: true });
    } catch (err) {
      this.onStatus({ phase: 'error', error: err.message });
    }
    this.schedule();
  }

  schedule() {
    if (!this.running) return;
    const cfg = this.config.get();
    const mins = inMarketHours(cfg) ? cfg.pollMinutes : cfg.pollMinutesOffHours;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), Math.max(60, mins * 60) * 1000);
    this.onStatus({ phase: 'scheduled', nextInMinutes: mins, marketOpen: inMarketHours(cfg) });
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const cfg = this.config.get();
    if (cfg.refreshSecuritiesOnStart) await this.refreshUniverse();
    await this.tick();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
  }

  /* ---------------- ad-hoc queries ---------------- */

  async answer(question) {
    const cfg = this.config.get();
    // Match the question against the full universe first; fall back to a
    // bare-symbol lookup for input like "INFY".
    const matched = this.index.match(question).filter((m) => m.kind === 'stock' || m.kind === 'index');
    const hit = matched.length
      ? this.index.lookup(matched[0].symbol)
      : this.index.lookup(question.replace(/\b(price|quote|what'?s?|how is|doing|share|stock|of|the|is|happening|with|about|any|news|on)\b/gi, '').trim());
    const priceIntent = /\b(price|quote|trading|at what|how much|doing|up or down)\b/i.test(question);

    if (hit && priceIntent) {
      const isIndex = this.index.indices.some((i) => i.symbol === hit.symbol);
      const q = await this.quotes.quote(hit.symbol, isIndex ? 'index' : 'stock');
      return { text: spokenQuote(q, hit.name), quote: q, security: hit };
    }

    if (hit) {
      const related = this.feed.filter((i) => (i.securities || []).some((s) => s.symbol === hit.symbol)).slice(0, 4);
      if (related.length && !this.llm.enabled) {
        return { text: `On ${hit.name}: ${related.map((r) => r.line).join(' ')}`, items: related, security: hit };
      }
      if (related.length) {
        const ctx = related.map((r) => `- ${r.title}`).join('\n');
        const text = await this.llm.ask(question, ctx).catch((e) => `I could not reach the model: ${e.message}`);
        return { text, items: related, security: hit };
      }
      const q = await this.quotes.quote(hit.symbol);
      return { text: `I have no recent news on ${hit.name}. ${spokenQuote(q, hit.name)}`, quote: q, security: hit };
    }

    const ctx = this.feed.slice(0, 25).map((r) => `- ${r.title}`).join('\n');
    if (!this.llm.enabled) {
      const topLines = this.feed.slice(0, 3).map((r) => r.line).join(' ');
      return { text: topLines ? `Latest I have: ${topLines}` : 'Nothing in the feed yet.' };
    }
    const text = await this.llm.ask(question, ctx).catch((e) => `I could not reach the model: ${e.message}`);
    return { text };
  }
}

module.exports = { Scheduler, istNow, inMarketHours, inQuietHours, parseHm };

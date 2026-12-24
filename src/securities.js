'use strict';
/**
 * Securities universe + entity matching.
 *
 * Covers every listed security, not a watchlist: the bundled file is a
 * fallback, and refresh() pulls the live NSE equity master (~2000 symbols)
 * plus the BSE list when the network allows. Matching is alias-based with
 * word boundaries, longest-alias-first, and a guard list for short tokens
 * that collide with ordinary English ("OIL", "ACC", "SAIL", "IT").
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const BUNDLED = path.join(__dirname, 'data', 'securities.json');

// Short symbols/aliases that are also common words. Only count these when
// they appear in caps in the source text, or next to a market cue word.
const AMBIGUOUS = new Set([
  'ACC', 'OIL', 'IOC', 'SAIL', 'ITC', 'LT', 'BSE', 'MCX', 'IT', 'GAIL',
  'IEX', 'IGL', 'MGL', 'PNB', 'REC', 'PFC', 'UPL', 'SRF', 'ABB', 'BEL',
  'HAL', 'KEI', 'NCC', 'SCI', 'OFSS', 'MOIL', 'FACT', 'AXIS', 'VI'
]);

const MARKET_CUE = /\b(shares?|stock|scrip|share price|q[1-4]|quarter|results?|profit|revenue|order|contract|bonus|dividend|split|buyback|stake|board|guidance|margin|ebitda|target price|rating|upgrade|downgrade|block deal|bulk deal|promoter|pledge|ipo|listing|fii|dii|nse|bse)\b/i;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class SecuritiesIndex {
  constructor(data) {
    this.load(data || JSON.parse(fs.readFileSync(BUNDLED, 'utf8')));
  }

  load(data) {
    this.source = data.source || 'unknown';
    this.securities = data.securities || [];
    this.indices = data.indices || [];
    this.bySymbol = new Map();
    const entries = [];

    const add = (rec, kind) => {
      this.bySymbol.set(rec.symbol.toUpperCase(), rec);
      const names = new Set([rec.symbol, rec.name, ...(rec.aliases || [])]);
      for (const raw of names) {
        if (!raw) continue;
        const alias = String(raw).trim();
        if (alias.length < 2) continue;
        entries.push({ alias, lower: alias.toLowerCase(), rec, kind });
      }
    };

    this.securities.forEach((s) => add(s, 'stock'));
    this.indices.forEach((s) => add(s, 'index'));

    // Longest alias first: "HDFC Bank" must win over "HDFC".
    entries.sort((a, b) => b.alias.length - a.alias.length);
    this.entries = entries;
    this.matchers = entries.map((e) => ({
      ...e,
      re: new RegExp(`(?<![\\w&-])${escapeRe(e.alias)}(?![\\w&-])`, 'i')
    }));
  }

  get size() {
    return this.securities.length;
  }

  /**
   * Find every security mentioned in a block of text.
   * Returns [{symbol, name, sector, kind, alias}] with no duplicates.
   */
  match(text) {
    if (!text) return [];
    const found = new Map();
    const consumed = [];

    for (const m of this.matchers) {
      if (found.has(m.rec.symbol)) continue;
      const hit = m.re.exec(text);
      if (!hit) continue;

      const start = hit.index;
      const end = start + hit[0].length;
      // Skip if this span sits inside an already-matched longer alias.
      if (consumed.some(([s, e]) => start >= s && end <= e)) continue;

      if (AMBIGUOUS.has(m.alias.toUpperCase())) {
        const literalCaps = hit[0] === m.alias.toUpperCase();
        if (!literalCaps && !MARKET_CUE.test(text)) continue;
      }

      consumed.push([start, end]);
      found.set(m.rec.symbol, {
        symbol: m.rec.symbol,
        name: m.rec.name,
        sector: m.rec.sector || null,
        kind: m.kind,
        alias: hit[0]
      });
    }
    return [...found.values()];
  }

  lookup(query) {
    if (!query) return null;
    const q = String(query).trim();
    const direct = this.bySymbol.get(q.toUpperCase());
    if (direct) return direct;
    const lower = q.toLowerCase();
    const hit =
      this.entries.find((e) => e.lower === lower) ||
      this.entries.find((e) => e.lower.startsWith(lower)) ||
      this.entries.find((e) => e.lower.includes(lower));
    return hit ? hit.rec : null;
  }
}

/* ------------------------------------------------------------------ */
/* Live refresh                                                        */
/* ------------------------------------------------------------------ */

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        timeout: 20000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          Accept: '*/*',
          ...headers
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return get(res.headers.location, headers).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  return lines.slice(1).map((line) => {
    const cells = [];
    let cur = '';
    let inQ = false;
    for (const ch of line) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    const row = {};
    head.forEach((h, i) => (row[h] = (cells[i] || '').trim()));
    return row;
  });
}

// Strip corporate suffixes so "Reliance Industries Limited" also yields
// "Reliance Industries" as a usable alias.
function aliasesFromName(name) {
  const out = new Set();
  const clean = name
    .replace(/\s+/g, ' ')
    .replace(/\b(limited|ltd\.?|ltd|private|pvt\.?|\(india\)|india ltd)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (clean.length > 3) out.add(clean);
  const noCorp = clean.replace(/\b(industries|corporation|company|enterprises|holdings|technologies|laboratories|pharmaceuticals)\b/gi, '').trim();
  if (noCorp.length > 4 && noCorp !== clean) out.add(noCorp);
  return [...out];
}

/**
 * Pull the full listed universe. Merges onto the bundled list so a failed
 * fetch never shrinks coverage.
 */
async function refresh(existingPath) {
  const base = JSON.parse(fs.readFileSync(existingPath || BUNDLED, 'utf8'));
  const bySymbol = new Map(base.securities.map((s) => [s.symbol.toUpperCase(), s]));
  const log = [];

  // NSE equity master — every listed equity symbol.
  try {
    const csv = await get('https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv');
    const rows = parseCsv(csv);
    let added = 0;
    for (const r of rows) {
      const symbol = (r['SYMBOL'] || '').toUpperCase();
      const name = r['NAME OF COMPANY'] || '';
      if (!symbol || !name) continue;
      const existing = bySymbol.get(symbol);
      if (existing) {
        const merged = new Set([...(existing.aliases || []), ...aliasesFromName(name)]);
        existing.aliases = [...merged];
      } else {
        bySymbol.set(symbol, {
          symbol,
          name: name.replace(/\s+Limited$/i, '').trim(),
          sector: null,
          aliases: aliasesFromName(name)
        });
        added++;
      }
    }
    log.push(`NSE equity master: ${rows.length} rows, ${added} new symbols`);
  } catch (err) {
    log.push(`NSE equity master unavailable (${err.message}) — keeping bundled list`);
  }

  // BSE list — catches BSE-only names.
  try {
    const json = await get(
      'https://api.bseindia.com/BseIndiaAPI/api/ListofScripData/w?Group=&Scripcode=&industry=&segment=Equity&status=Active',
      { Referer: 'https://www.bseindia.com/' }
    );
    const rows = JSON.parse(json);
    let added = 0;
    for (const r of rows) {
      const symbol = (r.Scrip_Id || '').toUpperCase();
      const name = r.Scrip_Name || '';
      if (!symbol || !name) continue;
      if (!bySymbol.has(symbol)) {
        bySymbol.set(symbol, {
          symbol,
          name: name.trim(),
          sector: r.Industry_New_Name || null,
          aliases: aliasesFromName(name)
        });
        added++;
      }
    }
    log.push(`BSE list: ${rows.length} rows, ${added} new symbols`);
  } catch (err) {
    log.push(`BSE list unavailable (${err.message})`);
  }

  const data = {
    source: 'refreshed',
    refreshedAt: new Date().toISOString(),
    securities: [...bySymbol.values()],
    indices: base.indices
  };
  return { data, log };
}

module.exports = { SecuritiesIndex, refresh, BUNDLED, aliasesFromName, parseCsv };

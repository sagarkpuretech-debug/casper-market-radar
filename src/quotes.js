'use strict';
/**
 * Live prices, for "what's Reliance doing" and for the character's mood.
 * Yahoo needs no key and is the default. Dhan and Angel One are there for
 * accuracy/latency if the keys are filled in.
 */
const https = require('https');

function getJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        timeout: 12000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          Accept: 'application/json',
          ...headers
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return getJson(res.headers.location, headers).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(new Error('bad JSON'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const INDEX_YAHOO = {
  NIFTY: '%5ENSEI',
  SENSEX: '%5EBSESN',
  BANKNIFTY: '%5ENSEBANK'
};

class Quotes {
  constructor(cfg = {}) {
    this.cfg = cfg;
    this.cache = new Map(); // symbol -> {at, quote}
    this.ttlMs = 45000;
  }

  setConfig(cfg) {
    this.cfg = cfg;
  }

  async quote(symbol, kind = 'stock') {
    const key = `${kind}:${symbol}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.quote;

    let q = null;
    try {
      if (this.cfg.provider === 'dhan' && this.cfg.dhanAccessToken) q = await this.fromDhan(symbol);
      else q = await this.fromYahoo(symbol, kind);
    } catch (err) {
      try {
        q = await this.fromYahoo(symbol, kind);
      } catch (e) {
        return { symbol, error: e.message };
      }
    }
    if (q) this.cache.set(key, { at: Date.now(), quote: q });
    return q;
  }

  async fromYahoo(symbol, kind) {
    const ticker = kind === 'index' ? INDEX_YAHOO[symbol] || `${symbol}.NS` : `${encodeURIComponent(symbol)}.NS`;
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?range=1d&interval=5m`;
    const json = await getJson(url);
    const r = json?.chart?.result?.[0];
    if (!r) throw new Error('no data');
    const meta = r.meta || {};
    const last = meta.regularMarketPrice;
    const prev = meta.chartPreviousClose ?? meta.previousClose;
    if (last == null) throw new Error('no price');
    const change = prev != null ? last - prev : null;
    return {
      symbol,
      price: Number(last.toFixed(2)),
      previousClose: prev != null ? Number(prev.toFixed(2)) : null,
      change: change != null ? Number(change.toFixed(2)) : null,
      changePct: change != null && prev ? Number(((change / prev) * 100).toFixed(2)) : null,
      currency: meta.currency || 'INR',
      exchange: meta.exchangeName || 'NSE',
      at: new Date().toISOString(),
      provider: 'yahoo'
    };
  }

  async fromDhan(symbol) {
    // Dhan v2 quote endpoint. securityId lookup is left to the instrument
    // master the user can load in Settings; symbol passthrough otherwise.
    const json = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ NSE_EQ: [symbol] });
      const req = https.request(
        {
          host: 'api.dhan.co',
          path: '/v2/marketfeed/quote',
          method: 'POST',
          timeout: 12000,
          headers: {
            'Content-Type': 'application/json',
            'access-token': this.cfg.dhanAccessToken,
            'client-id': this.cfg.dhanClientId || '',
            'Content-Length': Buffer.byteLength(body)
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (e) {
              reject(new Error('bad JSON from Dhan'));
            }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.write(body);
      req.end();
    });
    const row = json?.data?.NSE_EQ?.[symbol];
    if (!row) throw new Error('symbol not in Dhan response');
    const last = row.last_price;
    const prev = row.ohlc?.close;
    const change = prev != null ? last - prev : null;
    return {
      symbol,
      price: last,
      previousClose: prev ?? null,
      change: change != null ? Number(change.toFixed(2)) : null,
      changePct: change != null && prev ? Number(((change / prev) * 100).toFixed(2)) : null,
      currency: 'INR',
      exchange: 'NSE',
      at: new Date().toISOString(),
      provider: 'dhan'
    };
  }

  /** Index snapshot used for the character's mood and the briefings. */
  async marketSnapshot() {
    const names = [
      ['NIFTY', 'Nifty'],
      ['SENSEX', 'Sensex'],
      ['BANKNIFTY', 'Bank Nifty']
    ];
    const out = [];
    for (const [sym, label] of names) {
      const q = await this.quote(sym, 'index').catch(() => null);
      if (q && !q.error) out.push({ ...q, label });
    }
    return out;
  }
}

function spokenQuote(q, name) {
  if (!q || q.error) return `I could not get a price for ${name || q?.symbol || 'that'} just now.`;
  const dir = q.changePct == null ? '' : q.changePct > 0 ? 'up' : q.changePct < 0 ? 'down' : 'flat';
  const pct = q.changePct == null ? '' : ` ${Math.abs(q.changePct).toFixed(2)} percent`;
  return `${name || q.symbol} is at ${q.price}${dir ? `, ${dir}${pct}` : ''}.`;
}

module.exports = { Quotes, spokenQuote };

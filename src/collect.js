'use strict';
/**
 * News collection. Two kinds of source:
 *   1. Publisher RSS  — Moneycontrol, ET, Mint, Business Standard, CNBC-TV18,
 *                       Business Today, Financial Express, Reuters India.
 *   2. Exchange feeds — NSE and BSE corporate announcements. These are the
 *                       primary source: earnings, order wins, board meetings,
 *                       pledges and block deals land here before the media
 *                       writes them up.
 * No npm dependencies: the XML/JSON parsing is local.
 */

const https = require('https');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const FEEDS = [
  { id: 'mc-markets',   name: 'Moneycontrol Markets',     url: 'https://www.moneycontrol.com/rss/marketreports.xml',      weight: 1.0 },
  { id: 'mc-buzzing',   name: 'Moneycontrol Buzzing',     url: 'https://www.moneycontrol.com/rss/buzzingstocks.xml',      weight: 1.1 },
  { id: 'mc-results',   name: 'Moneycontrol Results',     url: 'https://www.moneycontrol.com/rss/results.xml',            weight: 1.2 },
  { id: 'mc-business',  name: 'Moneycontrol Business',    url: 'https://www.moneycontrol.com/rss/business.xml',           weight: 0.9 },
  { id: 'et-markets',   name: 'ET Markets',               url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms', weight: 1.0 },
  { id: 'et-stocks',    name: 'ET Stocks',                url: 'https://economictimes.indiatimes.com/markets/stocks/news/rssfeeds/2146843.cms', weight: 1.1 },
  { id: 'et-earnings',  name: 'ET Earnings',              url: 'https://economictimes.indiatimes.com/markets/stocks/earnings/rssfeeds/1977021501.cms', weight: 1.2 },
  { id: 'et-ipo',       name: 'ET IPOs',                  url: 'https://economictimes.indiatimes.com/markets/ipos/fpos/rssfeeds/14655708.cms', weight: 1.05 },
  { id: 'et-comm',      name: 'ET Commodities',           url: 'https://economictimes.indiatimes.com/markets/commodities/rssfeeds/1808152121.cms', weight: 1.0 },
  { id: 'mint-markets', name: 'Mint Markets',             url: 'https://www.livemint.com/rss/markets',                    weight: 1.0 },
  { id: 'mint-companies', name: 'Mint Companies',         url: 'https://www.livemint.com/rss/companies',                  weight: 1.0 },
  { id: 'mint-money',   name: 'Mint Money & MF',          url: 'https://www.livemint.com/rss/money',                      weight: 0.95 },
  { id: 'bs-markets',   name: 'Business Standard Markets', url: 'https://www.business-standard.com/rss/markets-106.rss',  weight: 1.0 },
  { id: 'bs-companies', name: 'Business Standard Companies', url: 'https://www.business-standard.com/rss/companies-101.rss', weight: 0.95 },
  { id: 'cnbc18-market', name: 'CNBC-TV18 Market',        url: 'https://www.cnbctv18.com/commonfeeds/v1/cne/rss/market.xml', weight: 1.0 },
  { id: 'cnbc18-comm',  name: 'CNBC-TV18 Commodities',    url: 'https://www.cnbctv18.com/commonfeeds/v1/cne/rss/commodities.xml', weight: 1.0 },
  { id: 'cnbc18-pf',    name: 'CNBC-TV18 Funds & MF',     url: 'https://www.cnbctv18.com/commonfeeds/v1/cne/rss/personal-finance.xml', weight: 0.9 },
  { id: 'bt-markets',   name: 'Business Today Markets',   url: 'https://www.businesstoday.in/rssfeeds/?id=225346',        weight: 0.9 },
  { id: 'fe-markets',   name: 'Financial Express Markets', url: 'https://www.financialexpress.com/market/feed/',          weight: 0.9 },
  { id: 'reuters-in',   name: 'Reuters India Business',   url: 'https://www.reutersagency.com/feed/?best-sectors=business-finance&post_type=best', weight: 0.9 },
  { id: 'ndtvprofit',   name: 'NDTV Profit Markets',      url: 'https://www.ndtvprofit.com/stories.rss',                  weight: 1.0 },
  // US stock market feeds
  { id: 'cnbc-us-investing', name: 'CNBC US Investing',   url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=15839069', weight: 1.05, market: 'us' },
  { id: 'cnbc-us-earnings',  name: 'CNBC US Earnings',    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=15839135', weight: 1.15, market: 'us' },
  { id: 'cnbc-us-finance',   name: 'CNBC US Finance',     url: 'https://www.cnbc.com/id/10000664/device/rss/rss.html', weight: 1.0, market: 'us' },
  { id: 'mw-topstories',     name: 'MarketWatch US',      url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', weight: 1.05, market: 'us' },
  { id: 'gnews-us-stocks',   name: 'US Stocks News',      url: 'https://news.google.com/rss/search?q=US+stocks+OR+Wall+Street+OR+Nasdaq+OR+%22S%26P+500%22+when:1d&hl=en-US&gl=US&ceid=US:en', weight: 1.0, market: 'us' }
];

/* ------------------------------------------------------------------ */
/* HTTP with a cookie jar (NSE needs one)                              */
/* ------------------------------------------------------------------ */

class Http {
  constructor() {
    this.cookies = new Map(); // host -> cookie string
  }

  request(rawUrl, opts = {}) {
    return this.requestBuffer(rawUrl, opts).then((b) => b.toString('utf8'));
  }

  requestBuffer(rawUrl, { headers = {}, timeout = 20000, redirects = 4, maxBytes = 8 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(rawUrl);
      } catch (e) {
        return reject(new Error(`bad url ${rawUrl}`));
      }
      const lib = u.protocol === 'http:' ? http : https;
      const cookie = this.cookies.get(u.host);
      const req = lib.get(
        rawUrl,
        {
          timeout,
          headers: {
            'User-Agent': UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            ...(cookie ? { Cookie: cookie } : {}),
            ...headers
          }
        },
        (res) => {
          const setCookie = res.headers['set-cookie'];
          if (setCookie) {
            const prev = this.cookies.get(u.host);
            const jar = new Map();
            if (prev) prev.split('; ').forEach((kv) => {
              const i = kv.indexOf('=');
              if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1));
            });
            setCookie.forEach((c) => {
              const first = c.split(';')[0];
              const i = first.indexOf('=');
              if (i > 0) jar.set(first.slice(0, i), first.slice(i + 1));
            });
            this.cookies.set(
              u.host,
              [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
            );
          }

          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
            res.resume();
            const next = new URL(res.headers.location, rawUrl).toString();
            return this.requestBuffer(next, { headers, timeout, redirects: redirects - 1, maxBytes }).then(resolve, reject);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          const chunks = [];
          let bytes = 0;
          res.on('data', (c) => {
            bytes += c.length;
            if (bytes > maxBytes) return req.destroy(new Error('response too large'));
            chunks.push(c);
          });
          res.on('end', () => resolve(Buffer.concat(chunks)));
        }
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }
}

/* ------------------------------------------------------------------ */
/* Minimal RSS / Atom parsing                                          */
/* ------------------------------------------------------------------ */

function decodeEntities(s) {
  if (!s) return '';
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#8211;|&ndash;/g, '-')
    .replace(/&#8217;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function tag(block, names) {
  for (const n of Array.isArray(names) ? names : [names]) {
    const m = block.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i'));
    if (m) return decodeEntities(m[1]);
    const self = block.match(new RegExp(`<${n}[^>]*?href=["']([^"']+)["']`, 'i'));
    if (self) return self[1];
  }
  return '';
}

function parseFeed(xml, feed) {
  const items = [];
  const blocks = xml.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks) {
    const title = tag(b, 'title');
    if (!title) continue;
    const link = tag(b, ['link', 'guid']);
    const summary = tag(b, ['description', 'summary', 'content:encoded', 'content']);
    const dateRaw = tag(b, ['pubDate', 'published', 'updated', 'dc:date']);
    const published = dateRaw ? new Date(dateRaw) : null;
    items.push({
      title,
      summary: summary.slice(0, 1200),
      url: link,
      publishedAt: published && !isNaN(published) ? published.toISOString() : new Date().toISOString(),
      source: feed.name,
      sourceId: feed.id,
      sourceWeight: feed.weight,
      kind: 'news',
      ...(feed.market ? { market: feed.market } : {})
    });
  }
  return items;
}

/* ------------------------------------------------------------------ */
/* Exchange feeds                                                      */
/* ------------------------------------------------------------------ */

function safeIsoDate(raw, fallback = new Date()) {
  if (!raw) return fallback.toISOString();
  const s = String(raw).trim();
  const isoLike = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (isoLike) {
    const d = new Date(`${isoLike[1]}T${isoLike[2]}+05:30`);
    if (!isNaN(d)) return d.toISOString();
  }
  const dmyMon = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}:\d{2}:\d{2})$/);
  if (dmyMon) {
    const d = new Date(`${dmyMon[1]} ${dmyMon[2]} ${dmyMon[3]} ${dmyMon[4]} +0530`);
    if (!isNaN(d)) return d.toISOString();
  }
  const d = new Date(s);
  return !isNaN(d) ? d.toISOString() : fallback.toISOString();
}

const GENERIC_FILING_DESC = /^(press release|general updates?|updates?|announcement|intimation|outcome of board meeting|board meeting|shareholders meeting|copy of newspaper publication|analysts\/institutional investor meet.*|certificate under.*|compliance.*|disclosure.*)$/i;

function cleanCompanyName(raw) {
  let s = String(raw || '').replace(/-\$|\(\d+\)\s*$/g, '').trim();
  s = s.replace(/\s+(Limited|Ltd\.?|Private Limited|Pvt\.?\s*Ltd\.?)$/i, '').trim();
  // Convert screaming ALL CAPS names to readable Title Case while keeping short acronyms.
  if (s && s === s.toUpperCase() && /[A-Z]{4,}/.test(s)) {
    s = s
      .split(/\s+/)
      .map((w) => (/^[A-Z]{2,4}$/.test(w) && !/^(AND|FOR|THE|INDIA|LTD)$/i.test(w) ? w : w[0] + w.slice(1).toLowerCase()))
      .join(' ');
  }
  return s || String(raw || '').trim();
}

function distillFilingHeadline(company, desc, bodyText) {
  const comp = cleanCompanyName(company);
  const normalizeQuotes = (v) => String(v || '').replace(/""+/g, '"').replace(/\s+/g, ' ').trim();
  const rawBody = normalizeQuotes(bodyText);
  const rawDesc = normalizeQuotes(desc);

  // 1. Prefer an explicit quoted title inside NSE/BSE press-release or update text.
  const quoted = rawBody.match(/(?:titled|captioned|subject)\s*["“']([^"”']{15,180})["”']/i);
  if (quoted) {
    const q = quoted[1].replace(/^['"“”]+|['"“”]+$/g, '').trim();
    const startsWithComp = q.toLowerCase().startsWith(comp.split(' ')[0].toLowerCase());
    return (startsWithComp ? q : `${comp}: ${q}`).slice(0, 240);
  }

  // 1b. Translate common SEBI SAST / LODR regulation filings into plain news headlines.
  const reg31 = rawBody.match(/Disclosure under Regulation 31\([12]\).*?(?:\bfor\s+([A-Z][A-Za-z.\s]{2,50}))?$/i);
  if (reg31) {
    const who = reg31[1] ? ` by ${reg31[1].trim()}` : '';
    return `${comp}: Promoter share pledge / encumbrance disclosure (Reg 31)${who}`.slice(0, 240);
  }
  const reg29 = rawBody.match(/Disclosure under Regulation 29\([12]\).*?(?:\bfor\s+([A-Z][A-Za-z.\s]{2,50}))?$/i);
  if (reg29) {
    const who = reg29[1] ? ` involving ${reg29[1].trim()}` : '';
    return `${comp}: Substantial stake acquisition / disposal disclosure (Reg 29)${who}`.slice(0, 240);
  }

  // 2. Strip SEBI LODR / exchange boilerplate from filing prose to surface the core news fact.
  let core = rawBody
    .replace(/^['"“”]+/, '')
    .replace(/^The Exchange has received (?:revised )?/i, '')
    .replace(/^.*?\bhas informed (?:the Exchange|BSE)\s+(?:regarding|about|that)\s+/i, '')
    .replace(/^.*?Ltd\.?\s*has informed (?:the Exchange|BSE)\s+(?:regarding|about|that)\s+/i, '')
    .replace(/^(?:We hereby inform you that,?\s*)?(?:in compliance with|pursuant to)\s+Regulation\s+\d+[^,]*,\s*/i, '')
    .replace(/^(?:BSE\s+)?Intimation\s+under\s+Regulation\s+\d+[^.]*?\s+(?:for|regarding)\s+/i, '')
    .replace(/^(?:Please find (?:enclosed|attached)\s+(?:herewith\s+)?)/i, '')
    .replace(/^the Board of Directors of [^,]+?(?:\([^)]+\))?\s+at (?:their|its) Meeting held [^,]*,\s*(?:has\s+)?(?:inter-?alia,?\s*)?/i, 'Board ')
    .replace(/^(?:the Company\s+)?(?:has\s+)?/i, (m) => (m.toLowerCase().includes('company') ? '' : m))
    .replace(/^['"“”]+|['"“”]+$/g, '')
    .trim();

  // Avoid tautology when desc and body carry the same generic phrase.
  const isGenericBody = !core || (rawDesc && core.toLowerCase() === rawDesc.toLowerCase()) || core.length < 18;
  let headlinePart = !isGenericBody ? core : rawDesc || core || 'Corporate announcement';

  // Split on sentence boundaries without breaking on abbreviations like Rs., Approx., w.r.t., Ltd., No.
  const sentences = headlinePart
    .replace(/\b(Rs|Approx|No|Nos|w\.r\.t|e\.g|i\.e|Dr|Mr|Mrs|Ms|Ltd|Pvt|Corp|St|Sr|Jr)\./gi, '$1\u0000')
    .split(/(?<=[.!?])\s+/);
  headlinePart = sentences[0].replace(/\u0000/g, '.').replace(/[.\s'"]+$/, '').trim();
  if (headlinePart.length > 175) headlinePart = headlinePart.slice(0, 172).replace(/\s+\S*$/, '') + '…';
  if (headlinePart) headlinePart = headlinePart[0].toUpperCase() + headlinePart.slice(1);

  return `${comp}: ${headlinePart}`.slice(0, 240);
}

function extractPdfText(buf) {
  if (!buf || buf.length < 64 || !buf.slice(0, 8).toString('latin1').includes('%PDF')) return '';
  const latin = buf.toString('latin1');
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const parts = [];
  let m;
  while ((m = streamRe.exec(latin)) !== null && parts.length < 600) {
    let raw = Buffer.from(m[1], 'latin1');
    let dec = raw;
    try {
      dec = zlib.inflateSync(raw);
    } catch (_) {
      try {
        dec = zlib.inflateRawSync(raw);
      } catch (_) {}
    }
    const s = dec.toString('latin1');
    const ops = s.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([^\]]+)\]\s*TJ/g);
    if (!ops) continue;
    for (const op of ops) {
      const lits = op.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g) || [];
      const line = lits
        .map((p) =>
          p
            .slice(1, -1)
            .replace(/\\([()\\])/g, '$1')
            .replace(/\\n|\\r/g, ' ')
            .replace(/[^\x20-\x7E]/g, ' ')
        )
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (
        line &&
        /[A-Za-z]{3,}/.test(line) &&
        !/Digitally signed by|Date:\s*\d{4}\.|Regd\.?\s*Office|Corporate\s*Office|Udyog Bhavan|CIN\s*:|Tel\s*:|Fax\s*:|Website\s*:|Email\s*:|@|www\.|\b\d{6}\b/i.test(line)
      ) {
        parts.push(line);
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
}

const SUBSTANTIVE_PDF_CUE = /\b(approv|order|contract|acquir|merg|invest|launch|profit|revenue|ebitda|dividend|buyback|bonus|split|rights|award|commenc|rating|resign|appoint|expansion|plant|patent|usfda|sebi|crore|million)\b/i;

async function enrichFilingsFromPdf(http2, items, maxDocs = 8) {
  const candidates = items
    .filter(
      (it) =>
        it.kind === 'filing' &&
        it.url &&
        /\.pdf(\?|$)/i.test(it.url) &&
        ((it.summary || '').length < 130 || GENERIC_FILING_DESC.test(it._desc || ''))
    )
    .slice(0, maxDocs);

  await Promise.all(
    candidates.map(async (it) => {
      try {
        const referer = it.sourceId === 'nse-ann' ? 'https://www.nseindia.com/' : 'https://www.bseindia.com/';
        const buf = await http2.requestBuffer(it.url, {
          headers: { Referer: referer, Accept: 'application/pdf,*/*' },
          timeout: 6000,
          maxBytes: 1500000
        });
        const text = extractPdfText(buf);
        if (text && text.length > 60 && SUBSTANTIVE_PDF_CUE.test(text)) {
          it.summary = `${it.summary ? it.summary + ' — ' : ''}Document: ${text}`.slice(0, 1200);
        }
      } catch (_) {}
    })
  );
}

async function fetchNseAnnouncements(http2) {
  // NSE hands out cookies on the HTML page; the API 403s without them.
  await http2.request('https://www.nseindia.com/companies-listing/corporate-filings-announcements').catch(() => {});
  const d = new Date();
  const from = new Date(d.getTime() - 86400000);
  const fmtNse = (dt) =>
    `${String(dt.getDate()).padStart(2, '0')}-${String(dt.getMonth() + 1).padStart(2, '0')}-${dt.getFullYear()}`;
  const headers = {
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements',
    'X-Requested-With': 'XMLHttpRequest'
  };

  let body;
  try {
    body = await http2.request(
      `https://www.nseindia.com/api/corporate-announcements?index=equities&from_date=${fmtNse(from)}&to_date=${fmtNse(d)}`,
      { headers }
    );
  } catch (_) {
    body = await http2.request('https://www.nseindia.com/api/corporate-announcements?index=equities', { headers });
  }

  const rows = JSON.parse(body);
  const list = Array.isArray(rows) ? rows : rows.data || [];
  return list.slice(0, 120).map((r) => {
    const company = r.sm_name || r.symbol || 'Company';
    const desc = (r.desc || '').toString().trim();
    const detail = (r.attchmntText || r.smIndustry || '').toString().trim();
    return {
      title: distillFilingHeadline(company, desc, detail),
      summary: (detail || desc).slice(0, 1200),
      url: r.attchmntFile || 'https://www.nseindia.com/companies-listing/corporate-filings-announcements',
      publishedAt: safeIsoDate(r.sort_date || r.an_dt),
      source: 'NSE Announcements',
      sourceId: 'nse-ann',
      sourceWeight: 1.4,
      kind: 'filing',
      symbolHint: (r.symbol || '').toUpperCase(),
      _company: company,
      _desc: desc
    };
  });
}

async function fetchBseAnnouncements(http2) {
  // Primary: BSE's public corporate announcements XML feed (reliable + direct PDF links).
  try {
    const xml = await http2.request('https://www.bseindia.com/data/xml/announcements.xml', {
      headers: { Referer: 'https://www.bseindia.com/' }
    });
    const blocks = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];
    if (blocks.length) {
      const seenPdf = new Set();
      const out = [];
      for (const b of blocks) {
        const rawTitle = tag(b, 'title');
        if (!rawTitle) continue;
        const link = tag(b, ['link', 'guid']) || 'https://www.bseindia.com/corporates/ann.html';
        // Multiple debt/CP scrips often share the exact same PDF filing; keep one clean news item.
        if (/\.pdf(\?|$)/i.test(link)) {
          if (seenPdf.has(link)) continue;
          seenPdf.add(link);
        }
        const scrip = tag(b, 'scripcode');
        const desc = tag(b, ['description', 'summary']);
        const cleanDesc = desc.replace(/\bBSE\s+Intimation\b/gi, 'Exchange intimation').replace(/\binformed\s+BSE\b/gi, 'informed the Exchange');
        const pub = tag(b, ['pubDate', 'published']);
        const company = rawTitle.replace(/\s*\(\d+\)\s*$/, '').trim();
        out.push({
          title: distillFilingHeadline(company, '', cleanDesc),
          summary: cleanDesc.slice(0, 1200),
          url: link,
          publishedAt: safeIsoDate(pub),
          source: 'BSE Announcements',
          sourceId: 'bse-ann',
          sourceWeight: 1.35,
          kind: 'filing',
          symbolHint: (scrip || '').toString(),
          _company: company,
          _desc: cleanDesc.slice(0, 80)
        });
        if (out.length >= 120) break;
      }
      return out;
    }
  } catch (_) {}

  // Fallback: BSE JSON API.
  const d = new Date();
  const fmt = (dt) =>
    `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}${String(dt.getDate()).padStart(2, '0')}`;
  const from = new Date(d.getTime() - 3 * 86400000);
  const url =
    'https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w' +
    `?pageno=1&strCat=-1&strPrevDate=${fmt(from)}&strScrip=&strSearch=P&strToDate=${fmt(d)}&strType=C&subcategory=-1`;
  const body = await http2.request(url, {
    headers: { Accept: 'application/json', Referer: 'https://www.bseindia.com/' }
  });
  const json = JSON.parse(body);
  const rows = json.Table || [];
  return rows.slice(0, 120).map((r) => {
    const company = r.SLONGNAME || r.SCRIP_CD || 'Company';
    const desc = r.NEWSSUB || r.HEADLINE || 'Announcement';
    const detail = (r.MORE || r.HEADLINE || desc).toString();
    return {
      title: distillFilingHeadline(company, desc, detail),
      summary: detail.slice(0, 1200),
      url: r.NSURL || 'https://www.bseindia.com/corporates/ann.html',
      publishedAt: safeIsoDate(r.NEWS_DT),
      source: 'BSE Announcements',
      sourceId: 'bse-ann',
      sourceWeight: 1.35,
      kind: 'filing',
      symbolHint: (r.SCRIP_CD || '').toString(),
      _company: company,
      _desc: desc
    };
  });
}

/* ------------------------------------------------------------------ */
/* Collector                                                           */
/* ------------------------------------------------------------------ */

function itemId(item) {
  const key = (item.url || '') + '|' + item.title.toLowerCase().replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
}

class Collector {
  constructor({ feeds = FEEDS, includeExchange = true, seen = new Set(), maxAgeHours = 36 } = {}) {
    this.http = new Http();
    this.feeds = feeds;
    this.includeExchange = includeExchange;
    this.seen = seen;
    this.maxAgeHours = maxAgeHours;
    this.lastErrors = [];
  }

  async collect() {
    const tasks = this.feeds.map(async (f) => {
      try {
        const xml = await this.http.request(f.url);
        return parseFeed(xml, f);
      } catch (err) {
        this.lastErrors.push(`${f.id}: ${err.message}`);
        return [];
      }
    });

    if (this.includeExchange) {
      tasks.push(
        fetchNseAnnouncements(this.http).catch((e) => {
          this.lastErrors.push(`nse-ann: ${e.message}`);
          return [];
        })
      );
      tasks.push(
        fetchBseAnnouncements(this.http).catch((e) => {
          this.lastErrors.push(`bse-ann: ${e.message}`);
          return [];
        })
      );
    }

    const settled = await Promise.all(tasks);
    const cutoff = Date.now() - this.maxAgeHours * 3600 * 1000;
    const out = [];
    const titlesSeen = new Set();
    const urlsSeen = new Set();

    for (const item of settled.flat()) {
      item.id = itemId(item);
      if (this.seen.has(item.id)) continue;
      if (new Date(item.publishedAt).getTime() < cutoff) continue;
      if (item.url && /\.pdf(\?|$)/i.test(item.url)) {
        if (urlsSeen.has(item.url)) continue;
        urlsSeen.add(item.url);
      }
      // Near-duplicate across publishers: same story, different outlet.
      const fuzzy = item.title.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).slice(0, 9).join(' ');
      if (titlesSeen.has(fuzzy)) continue;
      titlesSeen.add(fuzzy);
      out.push(item);
    }

    out.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    if (this.includeExchange && out.length) {
      await enrichFilingsFromPdf(this.http, out, 8).catch(() => {});
    }
    for (const item of out) {
      delete item._company;
      delete item._desc;
    }
    return out;
  }
}

function synthesizeFilingNews(item, quote = null) {
  const syms = (item.securities || []).filter((s) => s.kind === 'stock').map((s) => s.symbol);
  const leadName = (item.securities && item.securities[0] && item.securities[0].name) || syms[0] || item.title.split(':')[0] || 'Listed Company';
  const symLabel = syms.length ? ` (${syms.slice(0, 3).join(', ')})` : '';
  const srcLabel = item.sourceId === 'nse-ann' ? 'NSE corporate filing' : item.sourceId === 'bse-ann' ? 'BSE corporate filing' : item.source || 'exchange wire';
  const dt = item.publishedAt ? new Date(item.publishedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST' : 'Today';

  const summary = String(item.summary || '').replace(/\s+/g, ' ').trim();
  const [bodyPart, docPart] = summary.split(/\s+—\s+Document:\s*/);
  const priceLine =
    quote && !quote.error && quote.price != null
      ? `Shares of ${leadName} last traded at ₹${quote.price}${quote.changePct != null ? ` (${quote.changePct >= 0 ? '+' : ''}${quote.changePct}% on the session)` : ''}.`
      : '';
  const events = (item.events || []).length ? `Key category: ${item.events.join(', ')}.` : '';

  const lead = `${leadName}${symLabel} has reported a material corporate update via an official ${srcLabel} on ${dt}: ${item.title.replace(/^[^:]+:\s*/, '')}.`;
  const context = [bodyPart && bodyPart.length > 20 ? `Filing details: ${bodyPart}` : '', docPart ? `Document excerpt: ${docPart}` : '', priceLine, events]
    .filter(Boolean)
    .join('\n\n');

  return {
    headline: item.title,
    dateline: `${srcLabel.toUpperCase()} · ${dt}`,
    body: `${lead}${context ? '\n\n' + context : ''}`,
    sourceUrl: item.url || null
  };
}

module.exports = { Collector, FEEDS, parseFeed, decodeEntities, Http, itemId, distillFilingHeadline, extractPdfText, synthesizeFilingNews };

'use strict';
/**
 * Offline-capable pipeline check. Run it with:  npm run test:pipeline
 *
 * It hits every feed, reports which ones answered, runs the real filter over
 * whatever came back, and prints what the bot would have said. No Electron,
 * no API key. Use it to tune the thresholds before you trust the voice.
 *
 *   node src/testPipeline.js            live feeds
 *   node src/testPipeline.js --offline  built-in sample headlines
 *   node src/testPipeline.js --all      also list what was dropped and why
 */

const { Collector, FEEDS } = require('./collect');
const { SecuritiesIndex } = require('./securities');
const { filterItems, rulesPass } = require('./filter');

const args = process.argv.slice(2);
const OFFLINE = args.includes('--offline');
const SHOW_ALL = args.includes('--all');

const SAMPLE = [
  ['Reliance Industries Q2 net profit rises 12% YoY; Jio ARPU at Rs 195', 'Brokerages raised target price after the print.', 'news', 1.0],
  ['Bharat Electronics bags Rs 2,100 crore order from Ministry of Defence', 'Radar systems, 24-month execution.', 'news', 1.1],
  ['Cabinet approves Rs 12,000 crore outlay for new metro corridors', 'Union Cabinet cleared urban transit funding.', 'news', 1.0],
  ['Parliament passes new data protection bill', 'Lok Sabha cleared it today.', 'news', 1.0],
  ['Tata Motors shares slip 3% as JLR flags weaker China volumes', 'Two brokerages downgraded.', 'news', 1.0],
  ['Sun Pharma gets USFDA approval for generic oncology drug', 'Launch next quarter.', 'news', 1.0],
  ['INFY: Board meeting intimation for consideration of buyback', 'Infosys informed the exchange.', 'filing', 1.4],
  ['Gold rate today in Mumbai: check 22 carat prices', '', 'news', 0.9],
  ['Top 5 mutual funds for 2027 you should consider', '', 'news', 0.9],
  ['Suzlon Energy wins 300 MW wind order from NTPC Green', 'Execution over 18 months.', 'news', 1.0],
  ['Vodafone Idea CEO resigns; board appoints interim MD', 'Company notified exchanges.', 'news', 1.0],
  ['RBI MPC cuts repo rate by 25 bps to 6.0%', 'Stance stays neutral.', 'news', 1.0],
  ['IPL 2027 auction: full list of players sold', '', 'news', 0.9],
  ['Adani Ports promoter pledges additional shares', 'Revised pledge levels filed.', 'filing', 1.35],
  ['Nifty 50 ends 180 points higher; Bank Nifty outperforms', 'Broad market green.', 'news', 1.0]
].map(([title, summary, kind, w], n) => ({
  id: 'sample-' + n,
  title,
  summary,
  kind,
  sourceWeight: w,
  source: kind === 'filing' ? 'NSE Announcements' : 'Sample wire',
  publishedAt: new Date(Date.now() - n * 7 * 60000).toISOString(),
  url: 'https://example.com/' + n
}));

const pad = (s, n) => String(s).padEnd(n).slice(0, n);
const bar = (n) => '█'.repeat(Math.round(n / 7)).padEnd(14);

(async () => {
  const index = new SecuritiesIndex();
  console.log(`\nSecurities universe: ${index.size} symbols (bundled list; the app refreshes this from NSE/BSE on launch)\n`);

  let items = SAMPLE;

  if (!OFFLINE) {
    console.log('Checking feeds…\n');
    const results = [];
    for (const f of FEEDS) {
      const c = new Collector({ feeds: [f], includeExchange: false });
      const got = await c.collect();
      results.push({ f, n: got.length, err: c.lastErrors[0] });
      console.log(`  ${got.length ? 'ok  ' : 'FAIL'}  ${pad(f.name, 32)} ${got.length ? got.length + ' items' : c.lastErrors[0] || 'no items'}`);
    }
    const exch = new Collector({ feeds: [], includeExchange: true });
    const exchItems = await exch.collect();
    console.log(`  ${exchItems.length ? 'ok  ' : 'FAIL'}  ${pad('NSE + BSE announcements', 32)} ${exchItems.length ? exchItems.length + ' items' : exch.lastErrors.join('; ')}`);

    const live = new Collector({ feeds: FEEDS, includeExchange: true });
    items = await live.collect();
    console.log(`\nCollected ${items.length} unique items from the last 36 hours.`);
    if (!items.length) {
      console.log('No feeds reachable — falling back to the built-in sample so you can still see the filter work.\n');
      items = SAMPLE;
    }
  } else {
    console.log('Offline mode: using built-in sample headlines.\n');
  }

  const config = { watchlist: [], ruleFloor: 28, speakFloor: 50 };
  const { items: kept, dropped } = await filterItems(items, index, config, null);

  console.log('\n' + '='.repeat(96));
  console.log(`KEPT ${kept.length} of ${items.length}  —  ${kept.filter((k) => k.impact >= config.speakFloor).length} would be spoken aloud (impact >= ${config.speakFloor})`);
  console.log('='.repeat(96) + '\n');

  for (const k of kept.slice(0, 30)) {
    const speak = k.impact >= config.speakFloor ? 'SPEAK' : '  —  ';
    console.log(`${speak} ${bar(k.impact)} ${String(k.impact).padStart(3)}  ${k.title.slice(0, 74)}`);
    const syms = (k.securities || []).map((s) => s.symbol).join(', ');
    console.log(`              ${pad(k.source, 26)} ${syms ? '[' + syms + ']' : ''} ${(k.events || []).join(', ')}`);
  }

  if (SHOW_ALL) {
    console.log('\n' + '-'.repeat(96));
    console.log(`DROPPED ${dropped.length}`);
    console.log('-'.repeat(96));
    const byReason = {};
    for (const d of dropped) byReason[d.dropped] = (byReason[d.dropped] || 0) + 1;
    console.log(Object.entries(byReason).map(([k, v]) => `${k}: ${v}`).join('  |  ') + '\n');
    for (const d of dropped.slice(0, 40)) {
      console.log(`  ${pad(d.dropped, 14)} ${String(d.score).padStart(3)}  ${d.title.slice(0, 70)}`);
    }
  }

  console.log(`\nTip: raise speakFloor in Settings if it talks too much, lower ruleFloor if the feed looks thin.`);
  console.log(`     Run with --all to see everything that was dropped and why.\n`);
})();

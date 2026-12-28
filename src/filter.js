'use strict';
/**
 * Two-pass relevance filter.
 *
 * Pass 1 (rules, free, runs on everything): does this item name a listed
 * security, and does it carry a price-moving event? Pure policy/government
 * news with no named company and no listed-sector exposure is dropped here.
 *
 * Pass 2 (LLM, optional, runs only on pass-1 survivors near the threshold):
 * scores impact 0-100, direction, and writes the one-line spoken summary.
 *
 * Without an API key the app runs rules-only and still works.
 */

// Events that actually move a price. Weight = how much.
const MATERIAL = [
  [/\b(q[1-4]|quarter(ly)?)\s*(results?|numbers|earnings)\b|\bresults? (beat|miss|announced)\b/i, 26, 'earnings'],
  [/\bnet profit\b|\bPAT\b|\brevenue (rose|fell|up|down|grew)\b|\bebitda\b|\bmargin(s)? (expand|contract|at)\b/i, 22, 'earnings'],
  [/\b(bags?|bagged|wins?|won|secures?|secured|receives?|received|lands?|landed|awarded)\b[^.]{0,45}?\b(order|contract|work order|letter of award|LoA|tender|project)\b|\b(order|contract)\b[^.]{0,25}?\b(win|won|bagged|secured|awarded)\b|\baward of (?:work )?order\b|\border (inflow|book|win)\b|\bemerges? (as )?(the )?(lowest bidder|L1)\b/i, 24, 'order-win'],
  [/\b(acquire|acquisition|merger|merge|amalgamation|takeover|demerger|spin[- ]?off|hive[- ]?off)\b(?![^.]{0,40}\bRegulations?,?\s*2011\b)/i, 26, 'M&A'],
  [/\b(stake (sale|buy|purchase|acquisition)|divest(ment)?|OFS|offer for sale|block deal|bulk deal|regulation 29\(?[12]?\)?)\b/i, 22, 'stake-change'],
  [/\b(buyback|bonus issue|stock split|rights issue|dividend)\b/i, 20, 'capital-action'],
  [/\b(QIP|fund ?rais(e|ing)|preferential (issue|allotment)|NCD|raise(s|d)? (Rs|₹)|board approves.*rais)/i, 18, 'fundraise'],
  [/\b(upgrade[sd]?|downgrade[sd]?|target price|price target|initiates? coverage|rating (cut|raised)|overweight|underweight)\b/i, 18, 'analyst'],
  [/\b(guidance (cut|raised|lowered)|outlook (cut|raised|lowered)|profit warning)\b/i, 24, 'guidance'],
  [/\b(USFDA|US FDA|CDSCO|EMA) (approval|nod|observation|warning letter|form 483|inspection)\b|\bANDA\b|\bdrug approval\b/i, 24, 'regulatory-approval'],
  [/\b(SEBI|RBI|CCI|NCLT|NCLAT|ED|CBI|income tax|GST) (order|probe|penalty|fine|notice|show cause|approval|nod|raid|search)\b/i, 20, 'regulatory-action'],
  [/\b(resign\w*|steps? down|stepping down|appoint\w*|elevat\w*|quits?|exits?|sacked|removed) (of |as |the )?(CEO|CFO|MD|chairman|managing director|whole[- ]time director|chief executive|chief financial officer)\b|\b(CEO|CFO|MD|chairman|managing director|chief executive|chief financial officer)\b[^.]{0,20}?\b(resign\w*|quits?|steps? down|exits?|appointed|named|sacked|to retire)\b/i, 20, 'management'],
  [/\bpromoters?\b[^.]{0,25}?\b(pledg\w*|stake|sells?|sold|buys?|bought|increas\w*|reduc\w*|rais\w*|par(e|ed|ing))\b|\bpledg\w*\b[^.]{0,20}?\bshares\b|\bshares? pledg\w*|\bregulation 31\(?[12]?\)?\b/i, 20, 'promoter'],
  [/\b(capex|capacity expansion|new plant|greenfield|brownfield|commission(s|ed|ing)) \b/i, 16, 'capex'],
  [/\b(IPO|listing (gain|debut|day)|lists? at|grey market premium|GMP|anchor (book|investor))\b/i, 18, 'ipo'],
  [/\b(default|insolvency|bankruptcy|CIRP|debt restructuring|credit rating (cut|downgrade|upgrade))\b/i, 24, 'credit'],
  [/\b(price (hike|increase|cut|revision)|tariff (hike|cut)|toll (hike|revision))\b/i, 16, 'pricing'],
  [/\b(monthly sales|sales volume|dispatches|production (up|down|rose|fell)|subscriber (adds|base)|AUM|loan growth|deposit growth|NIM)\b/i, 16, 'operating-metric'],
  [/\b(strike|lockout|fire at|plant shutdown|shut(s|down) (plant|unit)|accident at|recall)\b/i, 20, 'disruption'],
  [/\b(stocks? to watch|buzzing stocks?|top gainers|top losers|hit (a |an )?(52[- ]week|record) (high|low)|upper circuit|lower circuit|surge[sd]?|plunge[sd]?|tank(s|ed)|rall(y|ies|ied)|jump(s|ed)|slump(s|ed)|crash(es|ed)?|slip(s|ped)?|fall(s|en)?|fell|ris(e|es|en)|rose|gain(s|ed)?|drop(s|ped)?|declin(e|es|ed)|advanc(e|es|ed)|soar(s|ed)?|spike[sd]?|tumbl(e|es|ed)|sink(s)?|sank|zoom(s|ed)?) \d*\.?\d*\s?%?\b/i, 14, 'price-move'],
  [/\b(FII|DII|foreign (investor|fund)) (buy|sell|inflow|outflow)\b/i, 12, 'flows'],
  [/\b(index inclusion|index exclusion|MSCI|FTSE) (rejig|review|inclusion|exclusion)\b/i, 20, 'index-event'],
  [/\b(JV|joint venture|partnership|tie[- ]?up|MoU) (with|signed)\b/i, 14, 'partnership']
];

// Pure-noise patterns. These drop the score hard.
const NOISE = [
  [/\b(horoscope|astrology|numerolog)/i, -100, 'astrology'],
  [/\b(how to|what is|explained|explainer|beginner'?s guide|faq|step[- ]by[- ]step)\b/i, -22, 'explainer'],
  [/\b(top \d+ (mutual funds?|sips?)|best (mutual fund|sip|fd|fixed deposit|credit card|insurance plan))\b/i, -40, 'personal-finance-promo'],
  [/\b(gold|silver) (rate|price) (today|in \w+)\b/i, -30, 'commodity-rate-page'],
  [/\b(petrol|diesel) price(s)? today\b/i, -40, 'fuel-rate-page'],
  [/\b(crossword|quiz|recipe|movie review|box office|web series|OTT release)\b/i, -100, 'entertainment'],
  [/\b(muhurat|dhanteras|rangoli|festive wishes|greetings)\b/i, -35, 'festive'],
  [/\b(sponsored|partner content|advertorial|brand (story|connect))\b/i, -60, 'sponsored'],
  [/\b(technical (view|picks?|calls?)|chart (check|pattern)|intraday (picks?|calls?)|trade setup|f&o (strategy|picks?)|option strategy|multibagger|should you buy)\b/i, -16, 'tipsheet'],
  [/\b(IPL|cricket|football|olympic|box score|match preview)\b/i, -100, 'sport'],
  [/\b(obituary|passes away|condolence)\b/i, -25, 'obituary'],
  [/\b(copy of newspaper (?:publication|advertisement)|newspaper (?:publication|advertisement) regarding|daily buyback report|special window for (?:fresh )?(?:transfer|lodgement|re-lodgement)|registrar (?:&|and) share transfer agent|change of registrar|appointment of statutory auditors?|investor presentation|outcome of investor meeting|schedule of (?:analyst|institutional investor|meet)|analyst(?:\(s\))?\/(?:institutional )?investor(?:\(s\))? meet|group call with investors|meeting conducted with institutional investors|intimation (?:regarding|of) investor meet|voting results|e-?voting results|shareholders meeting|scrutinizer['’`"]+s report|notice of (?:postal ballot|agm|egm)|closure of trading window|trading window|certificate under regulation 74|reconciliation of share capital|regulation 60\(?2\)?|payment of interest|redemption of commercial paper|certificate of payment of interest)\b/i, -38, 'routine-filing']
];

// Government / policy language. On its own this is not tradeable.
const GOVERNMENT = /\b(cabinet (approves|clears|nod)|union (budget|cabinet)|parliament|lok sabha|rajya sabha|minister|ministry|prime minister|chief minister|governor|election commission|poll(s|ing)? (result|date|schedule)|bill passed|ordinance|gazette notification|niti aayog|census|scheme (launched|approved)|yojana|subsidy (scheme|announced)|diplomat|bilateral|summit|visa policy|municipal|panchayat)\b/i;

// Policy that does move listed sectors — these rescue a government-flavoured item.
const POLICY_WITH_EXPOSURE = [
  [/\b(repo rate|CRR|SLR|MPC|monetary policy|rate (cut|hike|decision))\b/i, 34, 'rates', ['Banking', 'NBFC', 'Realty', 'Auto']],
  [/\b(GST (rate|slab|cut|hike)|customs duty|import duty|export duty|anti[- ]dumping|PLI scheme|production linked incentive)\b/i, 20, 'tax-tariff', null],
  [/\b(spectrum auction|AGR|telecom tariff|licence fee)\b/i, 20, 'telecom-policy', ['Telecom']],
  [/\b(crude (oil )?(price|rises|falls|slips|jumps)|OPEC|brent)\b/i, 20, 'crude', ['Oil & Gas', 'Aviation', 'Paints', 'Chemicals']],
  [/\b(coal (auction|allocation)|mining (auction|lease)|renewable (tender|auction)|SECI|NHAI (order|project|award))\b/i, 18, 'tender', null],
  [/\b(ethanol blending|sugar (export|quota)|MSP|fertiliser subsidy|urea subsidy)\b/i, 18, 'agri-policy', ['Sugar', 'Fertilisers', 'Agrochemicals']],
  [/\b(defence (procurement|order|budget|acquisition)|DAC (approval|clears))\b/i, 20, 'defence-policy', ['Defence']],
  [/\b(SEBI (circular|norms|rules|framework)|RBI (norms|guidelines|circular|framework)|IRDAI|basel|LCR norms)\b/i, 16, 'reg-framework', ['Banking', 'NBFC', 'Insurance', 'Broking', 'AMC', 'Exchange']]
];

// Market categories beyond single equities (rescued when no specific listed stock is named,
// provided no NOISE pattern matched).
const MARKET_CATEGORIES = [
  [/\b(IPO|FPO|DRHP|RHP|grey market premium|GMP|anchor book|subscription status|allotment|listing (?:gain|debut|day))\b/i, 26, 'ipo'],
  [/\b(mutual funds?|AMFI|NFOs?|SIP inflows?|equity funds?|debt funds?|hybrid funds?|index funds?|fund houses?|expense ratio|NAV)\b/i, 26, 'mutual-fund'],
  [/\b(ETFs?|exchange[- ]traded funds?|gold etfs?|silver etfs?|nifty bees|index etfs?)\b/i, 26, 'etf'],
  [/\b(F&O|futures? (?:&|and) options?|open interest|put[- ]call ratio|PCR|F&O ban|weekly expiry|monthly expiry|India VIX|option chain|call writing|put writing|rollover)\b/i, 24, 'fno'],
  [/\b(MCX|COMEX|bullion|crude oil|Brent|WTI|natural gas|OPEC|commodit(?:y|ies)|(?:gold|silver|copper|aluminium|aluminum|zinc|nickel) (?:futures?|prices?|rall(?:y|ies)|drops?|falls?|surges?|slips?|jumps?))\b/i, 24, 'commodity'],
  [/\b(nifty\s*50|sensex|bank nifty|nifty bank|nifty it|gift nifty|nifty midcap|nifty smallcap|benchmark indices|dalal street)\b/i, 22, 'indices'],
  [/\b(wall street|nasdaq|s&p\s*500|dow jones|nyse|us stocks?|us market(?:s)?|us equities|fed(?:eral reserve)?|fomc|apple\s+(?:inc\.?|shares?|stock|earnings|iphone|mac)|nvidia|microsoft|amazon|alphabet|meta platforms?|tesla|amd|intel|netflix|palantir|berkshire)\b/i, 24, 'us-stocks']
];

function detectCategories(text, stocks, indices, events, isUsFeed = false) {
  const cats = new Set();
  if (stocks.length) cats.add('stocks');
  if (isUsFeed) cats.add('us-stocks');
  for (const [re, , cat] of MARKET_CATEGORIES) {
    if (re.test(text)) cats.add(cat);
  }
  if (indices.length) cats.add('indices');
  if (events.includes('ipo')) cats.add('ipo');
  if (events.includes('crude')) cats.add('commodity');
  return [...cats];
}

function hoursAgo(iso) {
  return (Date.now() - new Date(iso).getTime()) / 3600000;
}

/**
 * Pass 1. Returns { keep, score, priority, categories, reasons, events, securities, sectorOnly }.
 */
function rulesPass(item, securitiesIndex, config = {}) {
  const text = `${item.title}. ${item.summary || ''}`;
  const titleText = item.title;
  const isUsFeed = item.market === 'us';

  const securities = securitiesIndex.match(text);
  const stocks = securities.filter((s) => s.kind === 'stock');
  const indices = securities.filter((s) => s.kind === 'index');

  let score = 0;
  let noiseHit = false;
  const reasons = [];
  const events = [];

  // Exchange filings start with a materiality floor: they are the company
  // telling the exchange something it is obliged to disclose.
  if (item.kind === 'filing') {
    score += 30;
    reasons.push('exchange filing (+30)');
  }

  for (const [re, w, label] of MATERIAL) {
    if (re.test(text)) {
      // An event named in the headline counts for more than one buried in the body.
      const inTitle = re.test(titleText);
      const add = inTitle ? w : Math.round(w * 0.6);
      score += add;
      events.push(label);
      reasons.push(`${label}${inTitle ? '' : ' (body)'} (+${add})`);
    }
  }

  for (const [re, w, label] of NOISE) {
    if (re.test(text)) {
      score += w;
      noiseHit = true;
      reasons.push(`${label} (${w})`);
    }
  }

  // Government gate + multi-asset category rescue.
  let sectorOnly = null;
  const govish = GOVERNMENT.test(text);
  if (!stocks.length) {
    let rescued = false;
    for (const [re, w, label, sectors] of POLICY_WITH_EXPOSURE) {
      if (re.test(text)) {
        score += w;
        events.push(label);
        reasons.push(`${label} with listed-sector exposure (+${w})`);
        sectorOnly = sectors;
        rescued = true;
      }
    }
    if (!rescued && !noiseHit && !govish) {
      for (const [re, w, cat] of MARKET_CATEGORIES) {
        if (re.test(text)) {
          score += w;
          reasons.push(`${cat} market news (+${w})`);
          rescued = true;
          break;
        }
      }
    }
    if (!rescued && !noiseHit && isUsFeed && (!govish || events.length > 0)) {
      score += 28;
      reasons.push('US stock market news (+28)');
      rescued = true;
    }
    if (!rescued) {
      if (govish) {
        return {
          keep: false,
          score: 0,
          reasons: ['government/policy news, no named listed company or exposed sector'],
          events,
          securities,
          sectorOnly: null,
          dropped: 'government'
        };
      }
      if (!indices.length) {
        return {
          keep: false,
          score: 0,
          reasons: ['no listed security, index, or market category mentioned'],
          events,
          securities,
          sectorOnly: null,
          dropped: 'no-entity'
        };
      }
      // Index-level market wrap: keep in feed under Indices (below speakFloor).
      score += noiseHit ? 10 : 28;
      reasons.push('index-level move (feed only)');
    }
  } else {
    // Named companies. One or two named is a focused story; fifteen named is a listicle.
    const n = stocks.length;
    const add = n <= 3 ? 18 : n <= 6 ? 12 : 6;
    score += add;
    reasons.push(`${n} listed compan${n === 1 ? 'y' : 'ies'} named (+${add})`);
    if (govish && !events.length) {
      score -= 12;
      reasons.push('government framing, no company event (-12)');
    }
  }

  // Source quality and freshness.
  const w = item.sourceWeight || 1;
  const srcAdj = Math.round((w - 1) * 20);
  if (srcAdj) {
    score += srcAdj;
    reasons.push(`source weight ${w} (${srcAdj > 0 ? '+' : ''}${srcAdj})`);
  }

  const age = hoursAgo(item.publishedAt);
  if (age <= 1) {
    score += 10;
    reasons.push('under 1h old (+10)');
  } else if (age <= 4) {
    score += 5;
    reasons.push('under 4h old (+5)');
  } else if (age > 18) {
    score -= 10;
    reasons.push('over 18h old (-10)');
  }

  // Watchlist is a priority boost, not a gate — coverage stays universe-wide.
  const watch = (config.watchlist || []).map((s) => s.toUpperCase());
  const onWatchlist = stocks.filter((s) => watch.includes(s.symbol));
  if (onWatchlist.length) {
    score += 25;
    reasons.push(`on your watchlist: ${onWatchlist.map((s) => s.symbol).join(', ')} (+25)`);
  }

  score = Math.max(0, Math.min(100, score));
  const floor = config.ruleFloor ?? 28;
  const priority = score >= 70 || (onWatchlist.length && score >= 50) ? 'P0' : score >= 48 ? 'P1' : 'P2';
  const categories = detectCategories(text, stocks, indices, events, isUsFeed);

  return {
    keep: score >= floor,
    score,
    priority,
    categories,
    reasons,
    events: [...new Set(events)],
    securities,
    sectorOnly,
    onWatchlist: onWatchlist.map((s) => s.symbol),
    dropped: score >= floor ? null : 'below-floor'
  };
}

/**
 * Full filter. Scores everything with rules; sends the band around the
 * threshold to the LLM when one is configured.
 */
async function filterItems(items, securitiesIndex, config = {}, llm = null) {
  const scored = items.map((item) => {
    const verdict = rulesPass(item, securitiesIndex, config);
    return { ...item, ...verdict };
  });

  const kept = scored.filter((s) => s.keep);
  const speakFloor = config.speakFloor ?? 55;

  if (!llm || !kept.length) {
    return {
      items: kept
        .map((k) => ({ ...k, impact: k.score, direction: null, llm: false }))
        .sort((a, b) => b.impact - a.impact),
      dropped: scored.filter((s) => !s.keep)
    };
  }

  // Only the uncertain band needs a model: clear winners and clear filler don't.
  const band = kept.filter((k) => k.score >= (config.ruleFloor ?? 28) && k.score < speakFloor + 25);
  const certain = kept.filter((k) => !band.includes(k));

  let judged = [];
  try {
    judged = await llm.scoreBatch(band, config);
  } catch (err) {
    judged = band.map((b) => ({ ...b, impact: b.score, direction: null, llm: false, llmError: err.message }));
  }

  const out = [
    ...certain.map((c) => ({ ...c, impact: c.score, direction: null, llm: false })),
    ...judged
  ].sort((a, b) => b.impact - a.impact);

  return { items: out, dropped: scored.filter((s) => !s.keep) };
}

module.exports = { rulesPass, filterItems, MATERIAL, NOISE, GOVERNMENT, POLICY_WITH_EXPOSURE };

# Stock Buddy — Build Specification

A complete, self-contained spec. Drop this file into an agentic IDE (Antigravity,
Cursor, Claude Code) as project context and it can build or extend the app without
further explanation. A working reference implementation ships alongside it in `src/`.

---

## 1. What it is

A desktop companion for Indian equity markets. An anime character sits on screen,
watches news, and **reads aloud only the items that can move a listed stock price**.
Everything else goes silently into a feed.

Two run targets, one shared pipeline:

| Target | Command | Serves | Voice |
|---|---|---|---|
| Localhost web | `npm run web` | `http://localhost:4317` | Browser Web Speech API |
| Windows desktop | `npm start` | Floating always-on-top window | Windows SAPI via PowerShell |

Both import the identical `scheduler.js` → `collect.js` → `filter.js` chain. Only the
shell and the speech sink differ. Add a feature to the pipeline and both get it.

### Hard requirements

1. **Coverage is every listed security on NSE and BSE.** Not a watchlist. The watchlist
   only raises priority.
2. **No government or political news.** Items with no named listed company and no
   exposed listed sector are dropped if they read as policy or politics. Policy that
   genuinely moves listed sectors (repo rate, duties, spectrum, crude, defence
   procurement) survives via an explicit allowlist.
3. **Works with zero API keys.** Rules filtering, Windows/browser speech and Yahoo
   prices all need no credentials. LLM scoring and ElevenLabs are strictly optional
   upgrades.
4. **Must not interrupt constantly.** Two thresholds plus an hourly cap.

---

## 2. Stack

- Node.js 18+. No runtime npm dependencies — HTTP, cookie handling, RSS/Atom parsing,
  CSV parsing and scoring are all hand-rolled in `src/`.
- Electron only for the desktop target (devDependency).
- Zero build step. No bundler, no TypeScript, no framework.

Keep it that way. Adding React or a bundler to this is a regression — the whole app is
under 4,000 lines and must stay greppable.

---

## 3. Module map

```
src/
  securities.js   Listed universe + entity matching + NSE/BSE master refresh
  collect.js      HTTP w/ cookie jar, RSS/Atom parser, exchange feeds, dedupe
  filter.js       Two-pass relevance filter          <- the core value
  llm.js          Optional model scoring + Q&A
  quotes.js       Live prices (Yahoo / Dhan)
  tts.js          Windows SAPI + ElevenLabs + text normalisation
  config.js       Defaults, deep-merge, load/save
  scheduler.js    Poll loop, market/quiet hours, briefings, ad-hoc answers
  server.js       Localhost HTTP target
  main.js         Electron target (windows, tray, autostart, IPC)
  preload.js      contextBridge — the only renderer surface
  testPipeline.js Terminal harness, no Electron
renderer/
  web.html        Browser UI
  buddy.html      Desktop character window
  panel.html      Desktop feed/settings window
```

Dependency direction is strictly one-way: `server.js` and `main.js` both depend on
`scheduler.js`; nothing in the pipeline imports Electron or `http`-server code.

---

## 4. Data sources

### 4.1 Exchange filings — highest value

Earnings, order wins, board meetings, pledges and block deals appear here **before**
the media writes them up. Weight them above publishers.

| Source | Endpoint | Note |
|---|---|---|
| NSE announcements | `GET https://www.nseindia.com/api/corporate-announcements?index=equities` | **Requires a cookie handshake.** Fetch `https://www.nseindia.com/companies-listing/corporate-filings-announcements` first with a browser User-Agent, keep the cookies, then call the API with `Referer` set to that page. Without this it returns 403. |
| BSE announcements | `GET https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w?pageno=1&strCat=-1&strPrevDate=YYYYMMDD&strToDate=YYYYMMDD&strType=C&strSearch=P&subcategory=-1` | Needs `Referer: https://www.bseindia.com/`. Rows under `.Table`. |

Assign `sourceWeight` 1.4 (NSE) and 1.35 (BSE), and `kind: 'filing'`.

### 4.2 Publisher RSS

Moneycontrol (marketreports, buzzingstocks, results, business), Economic Times
(markets, stocks, earnings), Mint (markets, companies), Business Standard (markets,
companies), CNBC-TV18, Business Today, Financial Express, Reuters, NDTV Profit.
Exact URLs are in `FEEDS` in `src/collect.js`. `sourceWeight` 0.9–1.2.

> **Publishers change feed URLs without notice.** Ship a health check that fetches each
> feed and reports which returned items. Never assume a hard-coded URL still works.
> Implemented at `GET /api/feeds/health` and in `npm run test:pipeline`.

### 4.3 Securities master

| Source | Endpoint |
|---|---|
| NSE equity list | `https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv` — columns `SYMBOL`, `NAME OF COMPANY` |
| BSE scrip list | `https://api.bseindia.com/BseIndiaAPI/api/ListofScripData/w?segment=Equity&status=Active` |

Merge **onto** the bundled `src/data/securities.json` (258 curated names with hand-written
aliases) so a failed fetch never shrinks coverage. Derive extra aliases by stripping
`Limited|Ltd|Private|Pvt|(India)` and then `Industries|Corporation|Company|Enterprises|
Holdings|Technologies|Laboratories|Pharmaceuticals`.

### 4.4 Prices

Yahoo `https://query1.finance.yahoo.com/v8/finance/chart/{SYMBOL}.NS?range=1d&interval=5m`
— no key. Indices: `^NSEI`, `^BSESN`, `^NSEBANK` (URL-encode the caret). Dhan v2
`POST https://api.dhan.co/v2/marketfeed/quote` optional, needs `access-token` +
`client-id`. Always fall back to Yahoo on any error. Cache 45s.

---

## 5. Entity matching

Build an alias index from `symbol + name + aliases` for every security and index.

1. **Sort aliases longest-first.** `"HDFC Bank"` must win over `"HDFC"`.
2. Match with `(?<![\w&-])ALIAS(?![\w&-])`, case-insensitive. Hyphens and ampersands
   count as word characters so `M&M` and `BAJAJ-AUTO` behave.
3. **Suppress overlaps.** Track matched `[start,end]` spans; skip a hit that falls
   wholly inside an already-matched longer alias.
4. **Ambiguity guard.** These collide with ordinary English:
   `ACC OIL IOC SAIL ITC LT BSE MCX IT GAIL IEX IGL MGL PNB REC PFC UPL SRF ABB BEL HAL KEI NCC SCI OFSS MOIL FACT AXIS VI`
   Count them only when matched **in literal caps**, or when the text contains a market
   cue word (`shares|stock|results|profit|order|dividend|stake|board|promoter|NSE|BSE|…`).

Without rule 4, "the company said it will sail through" tags SAIL. Without rule 1,
every HDFC Bank story is filed under HDFC.

---

## 6. The filter — pass 1 (rules)

Runs on everything. Free, instant, no network. Output:
`{ keep, score 0-100, reasons[], events[], securities[], dropped }`.

### 6.1 Order of operations

```
1. Match entities over "title. summary"
2. If kind === 'filing'            score += 30
3. For each MATERIAL pattern hit:  score += weight       (×0.6 if body-only, not in title)
4. For each NOISE pattern hit:     score += weight       (negative)
5. Government gate                 (see 6.4)
6. Company-count adjustment        (see 6.5)
7. Source weight                   score += round((w-1) * 20)
8. Recency                         <=1h +10, <=4h +5, >18h -10
9. Watchlist                       any match +25
10. Clamp 0..100; keep = score >= ruleFloor
```

Scoring a headline hit higher than a body hit matters: publishers bury a company name
in paragraph nine of an unrelated roundup constantly.

### 6.2 MATERIAL patterns (event → weight)

| Event | Weight | Catches |
|---|---|---|
| earnings | 26 / 22 | Q1–Q4 results, net profit, PAT, revenue, EBITDA, margins |
| M&A | 26 | acquire, merger, takeover, demerger, spin-off |
| order-win | 24 | **must allow words between verb and noun** — "bags Rs 2,100 crore order" |
| guidance | 24 | guidance/outlook cut or raised, profit warning |
| regulatory-approval | 24 | USFDA/CDSCO/EMA approval, observation, Form 483, ANDA |
| credit | 24 | default, insolvency, CIRP, rating change |
| stake-change | 22 | stake sale/buy, divestment, OFS, block deal, bulk deal |
| capital-action | 20 | buyback, bonus, split, rights issue, dividend |
| management | 20 | **both word orders** — "CEO resigns" and "resignation of CEO" |
| promoter | 20 | promoter pledge/stake change, shares pledged |
| regulatory-action | 20 | SEBI/RBI/CCI/NCLT/ED order, probe, penalty, notice |
| disruption | 20 | strike, fire, plant shutdown, recall |
| index-event | 20 | MSCI/FTSE inclusion, exclusion, rejig |
| fundraise | 18 | QIP, preferential issue, NCD, board approves raise |
| analyst | 18 | upgrade, downgrade, target price, initiates coverage |
| ipo | 18 | IPO, listing debut, GMP, anchor book |
| capex | 16 | capacity expansion, new plant, commissioning |
| pricing | 16 | price hike/cut, tariff revision |
| operating-metric | 16 | monthly sales, dispatches, subscriber adds, AUM, NIM |
| price-move | 14 | surge, plunge, slip, fall, rise, gain, hit 52-week high/low, circuit |
| partnership | 14 | JV, MoU, tie-up |
| flows | 12 | FII/DII inflow, outflow |

**Three patterns that are easy to get wrong** (all were bugs in the first build):

- `order-win` must be `\b(bags?|wins?|secures?|receives?|awarded)\b[^.]{0,45}?\b(order|contract|…)\b`.
  A strict adjacency match misses the standard Indian headline form entirely.
- `management` must handle `CEO resigns` as well as `resignation of CEO`, and `resign\w*`
  not `resign(s|ed)?` — a `\b` after an alternation fails on the plural.
- `promoter` must be `promoters?\b[^.]{0,25}?\b(pledg\w*|stake|sells?|…)\b`.

### 6.3 NOISE patterns

| Pattern | Weight |
|---|---|
| astrology, entertainment, sport | −100 |
| sponsored / partner content | −60 |
| "best mutual fund / SIP / FD / credit card" | −40 |
| petrol-diesel price today | −40 |
| festive/muhurat | −35 |
| gold/silver rate today | −30 |
| obituary | −25 |
| how-to / explainer / beginner's guide / FAQ | −22 |
| technical picks, intraday calls, multibagger, "should you buy" | −16 |

### 6.4 Government gate

```
if no listed company matched:
    if a POLICY_WITH_EXPOSURE pattern matches  -> rescue, add its weight
    else if GOVERNMENT pattern matches         -> DROP, reason 'government'
    else if no index matched                   -> DROP, reason 'no-entity'
    else                                       -> keep at +18 (feed only, never spoken)
else if GOVERNMENT matches and no event found  -> score -= 12
```

`GOVERNMENT` =
`cabinet approves|union budget|parliament|lok sabha|rajya sabha|minister|ministry|prime minister|chief minister|election commission|poll result|bill passed|ordinance|gazette|niti aayog|census|scheme launched|yojana|subsidy scheme|bilateral|summit|visa policy|municipal|panchayat`

`POLICY_WITH_EXPOSURE` (policy that *does* move listed sectors):

| Pattern | Weight | Exposed sectors |
|---|---|---|
| repo rate, CRR, SLR, MPC, monetary policy, rate cut/hike | 34 | Banking, NBFC, Realty, Auto |
| GST slab, customs/import/export duty, anti-dumping, PLI | 20 | all |
| defence procurement, DAC approval | 20 | Defence |
| spectrum auction, AGR, telecom tariff | 20 | Telecom |
| coal/mining auction, renewable tender, SECI, NHAI award | 18 | all |
| ethanol blending, sugar quota, MSP, fertiliser subsidy | 18 | Sugar, Fertilisers, Agrochemicals |
| crude price, OPEC, Brent | 20 | Oil & Gas, Aviation, Paints, Chemicals |
| SEBI/RBI/IRDAI norms, Basel, LCR | 16 | Banking, NBFC, Insurance, Broking, AMC |

A repo-rate decision is among the most market-moving events there is — weight it above
the feed floor on its own. It scored 22 in the first build and was being dropped.

### 6.5 Company-count adjustment

| Named companies | Add | Why |
|---|---|---|
| 1–3 | +18 | focused story |
| 4–6 | +12 | sector piece |
| 7+ | +6 | listicle / "stocks to watch" roundup |

---

## 7. The filter — pass 2 (LLM, optional)

Only items in the **uncertain band** go to the model:
`ruleFloor <= score < speakFloor + 25`. Clear winners and clear filler skip it, which
keeps cost near zero.

Request: batch of ≤12 items, each with source, kind, title, 320 chars of body and the
candidate symbols. Response, JSON only:

```json
{"scores":[{"i":1,"impact":72,"direction":"up","symbols":["BEL"],
  "say":"Bharat Electronics won a twenty one hundred crore defence order for radar systems."}]}
```

Scoring brief given to the model: 0–30 noise or priced in, 31–60 worth knowing, 61–80
clearly material, 81–100 trader would act. Pure government news scores 0. `say` is one
spoken sentence, max 22 words, numbers written the way a person says them.

**Blend 70% model, 30% rules.** The model judges materiality; the rules know recency,
source quality and the user's watchlist. Never let the model's score stand alone.

Providers: Anthropic `POST /v1/messages` (`x-api-key`, `anthropic-version: 2023-06-01`)
or OpenAI `POST /v1/chat/completions`. Any failure degrades to the rules score with
`llmError` recorded — never throws, never blocks the poll.

---

## 8. Scheduler

- Poll every `pollMinutes` (6) during market hours, `pollMinutesOffHours` (25) otherwise.
- Market hours, quiet hours and briefings are evaluated **in IST regardless of machine
  timezone**: shift by `getTimezoneOffset() + 330` minutes, then read local hours.
- Weekdays only for market hours and briefings.
- Briefings fire inside a 10-minute window after their time, once per day, keyed
  `YYYY-MM-DD:kind`, so a sleeping laptop still gets one on wake.
- Speak gate: `engine !== 'off'` AND not quiet hours AND (not market-hours-only OR market
  open) AND fewer than `maxSpokenPerHour` in the trailing hour.
- Dedupe: SHA1 of `url|normalised title`, persisted 5 days. Also drop near-duplicates
  within a poll by comparing the first 9 title words — the same story runs on six sites.
- Mark **everything collected** as seen, kept or not, so dropped items are never rescored.

### Spoken line construction

Use the model's `say` when present. Otherwise strip a leading `SYMBOL: ` from the title,
then prepend the company name **only if the headline does not already start with it** —
otherwise you get "Reliance: Reliance Q2 profit rises".

### Speech text normalisation

Before any TTS: `Rs`/`₹` → "rupees", `bps` → "basis points", `YoY` → "year on year",
`%` → " percent", `&` → " and ", `cr` → "crore", and letter-space the acronyms
(`USFDA` → `U S F D A`, `CEO` → `C E O`). Strip URLs and markdown. Untreated text makes
the voice read "₹" as nothing and "YoY" as "yoy".

---

## 9. Config schema

Stored at `~/.stock-buddy/config.json` (web) or `%APPDATA%/stock-buddy/data/config.json`
(desktop). Deep-merged over defaults on load, so adding a key never breaks an old file.

```jsonc
{
  "watchlist": [],                  // priority only, NOT a coverage filter
  "ruleFloor": 28,                  // below this, never reaches the feed
  "speakFloor": 50,                 // at/above this, speaks unprompted
  "pollMinutes": 6,
  "pollMinutesOffHours": 25,
  "marketHours": { "start": "09:00", "end": "15:45", "tz": "Asia/Kolkata" },
  "briefings": { "preOpen": "09:05", "midday": "12:30", "close": "15:45", "enabled": true },
  "speakOnlyDuringMarketHours": false,
  "quietHours": { "start": "22:30", "end": "07:30", "enabled": true },
  "maxSpokenPerHour": 8,
  "voice":  { "engine": "sapi", "sapiVoice": "", "rate": 1, "volume": 90,
              "elevenLabsKey": "", "elevenLabsVoiceId": "" },
  "llm":    { "provider": "none", "apiKey": "", "model": "claude-haiku-4-5", "maxBatch": 12 },
  "quotes": { "provider": "yahoo", "dhanClientId": "", "dhanAccessToken": "" },
  "character": { "mood": "cheerful", "scale": 1, "side": "right",
                 "jokesEnabled": true, "reactToMarket": true },
  "startWithWindows": true,
  "refreshSecuritiesOnStart": true,
  "disabledFeeds": []
}
```

---

## 10. HTTP API (localhost target)

Default `127.0.0.1:4317`. Override with `PORT`, `HOST`, `SB_DATA_DIR`.
`SB_SERVER_VOICE=1` makes the server speak through Windows SAPI instead of the browser.

| Method | Path | Returns |
|---|---|---|
| GET | `/` | the web UI |
| GET | `/api/health` | `{ok, universe, feed, status, dataDir, serverVoice}` |
| GET | `/api/feed` | `{items:[...]}` up to 200, newest first |
| GET | `/api/speak-queue` | `{items:[...]}` **and clears it** — the browser drains this every 5s |
| POST | `/api/poll` | `{kept, spoke, items}` |
| GET/POST | `/api/config` | full config; POST body is a partial patch |
| POST | `/api/ask` | `{question}` → `{text, quote?, items?, security?}` |
| GET | `/api/snapshot` | `{indices:[{symbol,label,price,changePct}]}` |
| POST | `/api/briefing` | `{kind}` → `{kind, text, items, snapshot}` |
| POST | `/api/universe/refresh` | `{size, log[]}` |
| GET | `/api/feeds/health` | `{feeds:[{id,name,ok,items,error}]}` |

Bind to `127.0.0.1` by default. This holds API keys in its config and has no auth —
do not expose it on `0.0.0.0` without putting auth in front of it first.

---

## 11. UI

**Web** (`renderer/web.html`): tabs Feed / Ask / Settings / Diagnostics, character
floating bottom-right with a speech bubble, light and dark via
`prefers-color-scheme`. Speech uses `window.speechSynthesis` — note browsers refuse to
speak until the user has interacted with the page, so show a one-line prompt and unlock
on first click.

**Desktop** (`renderer/buddy.html` + `panel.html`): frameless transparent always-on-top
window, `skipTaskbar`, `setIgnoreMouseEvents(true, {forward:true})` when idle. The
renderer toggles that off via IPC on `mouseenter` of the character or any open panel —
without this the window swallows every click on whatever is behind it. A separate
normal window carries the feed and settings.

**Character**: original SVG, chibi proportions, headset. CSS-driven states — idle sway,
6.4s blink on an `.eyelid` overlay, mouth swap plus `steps()` animation while speaking,
brow transforms for mood. Mood follows the Nifty: `>+0.25%` up, `<-0.25%` down.
Draw the fringe **above** the brow line or the face reads as hair.

---

## 12. Acceptance tests

`npm run test:pipeline -- --offline --all` must reproduce this. These cases are the
contract; if a refactor changes a verdict, the refactor is wrong.

| Headline | Verdict | Why |
|---|---|---|
| INFY: Board meeting intimation for consideration of buyback | **SPEAK** 86 | filing + capital-action |
| Adani Ports promoter pledges additional shares | **SPEAK** 80 | filing + promoter |
| Reliance Industries Q2 net profit rises 12% YoY | **SPEAK** 75 | earnings + analyst |
| Bharat Electronics bags Rs 2,100 crore order from Ministry of Defence | **SPEAK** 54 | order-win survives the "Ministry" wording |
| Tata Motors shares slip 3% as JLR flags weaker China volumes | **SPEAK** 53 | analyst + price-move |
| Sun Pharma gets USFDA approval for generic oncology drug | **SPEAK** 52 | regulatory-approval |
| Suzlon Energy wins 300 MW wind order from NTPC Green | feed 47 | order-win, two companies |
| Vodafone Idea CEO resigns; board appoints interim MD | feed 43 | management |
| RBI MPC cuts repo rate by 25 bps | feed 39 | policy with exposure |
| Cabinet approves Rs 12,000 crore metro outlay | **DROP** `government` | no listed company |
| Parliament passes new data protection bill | **DROP** `government` | no listed company |
| Gold rate today in Mumbai | **DROP** `no-entity` | rate page |
| Top 5 mutual funds for 2027 | **DROP** `no-entity` | listicle |
| IPL 2027 auction: full list of players sold | **DROP** `no-entity` | sport |
| Technical view: three intraday picks | **DROP** `no-entity` | tipsheet |

Also verify: a second poll over the same wire returns **0 kept** (dedupe), and
`answer("what is happening with Reliance")` resolves to RELIANCE and returns its news
rather than the generic feed.

---

## 13. Build order

Do not build the character first — it is the most fun and the least useful.

1. `securities.js` + the bundled JSON. Prove matching on the headlines in §12.
2. `collect.js`. Prove the RSS parser on a saved fixture before going near the network.
3. `filter.js`. Tune against §12 until every row matches. **This is the product.**
4. `testPipeline.js`. Now you can iterate in a terminal in one second.
5. `scheduler.js` + `config.js`. Dedupe, persistence, thresholds, briefings.
6. `tts.js`, `quotes.js`.
7. `server.js` + `web.html` — the fastest usable thing.
8. `llm.js` — optional quality layer.
9. Electron shell last.

---

## 14. Known constraints

- NSE rate-limits hard and will intermittently 403 even with correct cookies. Retry on
  the next poll; the publisher feeds cover the gap. Never hammer it.
- Corporate networks and some DNS filters block Indian financial publishers. The feed
  health check exists to diagnose exactly this.
- Yahoo's chart endpoint is undocumented and unversioned. Treat a failure as normal and
  degrade to "no price available", never crash.
- The impact score is a **relevance heuristic, not a forecast**. The app surfaces news;
  it must never render buy/sell advice. The LLM system prompt says so explicitly and
  should keep saying so.

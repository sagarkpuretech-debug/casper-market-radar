# Stock Buddy

An anime desktop companion for Windows that watches Indian market news and reads out
loud only the things that actually move a stock price. It sits on your desktop, starts
with Windows, and stays quiet until something matters.

Coverage is **every listed security on NSE and BSE** — not a fixed watchlist. The
watchlist only decides what gets priority.

---

## Install

You need [Node.js 18 or newer](https://nodejs.org) (the LTS installer is fine).

```powershell
cd stock-buddy
npm install
```

Then pick a way to run it.

### Option A — localhost website (fastest, works anywhere)

```powershell
npm run web
```

Open **http://localhost:4317**. Feed, Ask, Settings and Diagnostics in the browser, with
the character floating bottom-right. Voice plays through the browser, so it needs no
Windows speech setup and no API key. Click the page once — browsers block speech until
you interact with them.

```powershell
$env:PORT=8080; npm run web          # different port
$env:SB_SERVER_VOICE=1; npm run web  # speak from the server instead of the browser
```

Data lives in `~/.stock-buddy`. The server keeps polling whether or not the tab is open.

### Option B — desktop companion

```powershell
npm start
```

The character appears bottom-right, always on top and click-through when idle. A tray
icon appears next to the clock.

Both options run the same pipeline and share nothing but the shell — pick either, or run
the web one on a spare machine and leave it going.

### Before you install anything — sanity-check the pipeline

This runs the whole news-and-filter chain in a terminal, with no Electron and no API key:

```powershell
npm run test:pipeline            # hits the live feeds
npm run test:pipeline -- --all   # also shows everything it dropped, and why
node src/testPipeline.js --offline   # built-in sample headlines, no network
```

It prints which feeds answered, what survived the filter, and what the bot would
have said. This is the fastest way to tune the thresholds before you trust the voice.

### Build a real installer

```powershell
npm run dist
```

Produces a signed-less NSIS installer in `dist/`. Installing is optional — `npm start`
works fine day to day.

---

## What it does

**Reads news aloud.** Polls every 6 minutes during market hours, 25 minutes otherwise.
When something clears the speak threshold, the character turns to you, a bubble appears
and it says one sentence. Everything else goes quietly into the feed.

**Briefings.** Pre-open (09:05), midday (12:30) and close (15:45) — index levels plus the
five biggest stories since the last one. Toggle or retime in Settings.

**Answers questions.** Click the character → *Ask something*, or use the Ask tab.
"What's Reliance doing" gets a live price. "What's happening with Tata Motors" gets the
recent filtered news on it.

**Reacts.** Expression follows the Nifty — pleased when it's green, sour when it's red.
Idle sway, blinking, mouth moves while speaking.

---

## How the filtering works

This is the part that decides whether the thing is useful or just noise.

### Pass 1 — rules (always on, free, instant)

1. **Entity match.** The text is matched against the full listed universe, longest
   alias first, so "HDFC Bank" beats "HDFC". Short tickers that collide with English
   words (`OIL`, `ACC`, `SAIL`, `IT`) only count in caps or beside a market cue word.
2. **Government gate.** An item with no named listed company and no exposed listed
   sector is dropped outright if it reads as policy or politics — cabinet, parliament,
   ministry, elections, schemes. This is the "no government news" rule you asked for.
   Policy that *does* move listed sectors survives: repo rate, GST and duty changes,
   spectrum, crude, PLI, defence procurement, SEBI/RBI frameworks.
3. **Materiality scoring.** Earnings, order wins, M&A, stake changes, buybacks and
   dividends, fundraises, analyst actions, guidance changes, USFDA approvals,
   regulatory action, management exits, promoter pledges, capex, IPOs, credit events,
   price moves, index rejigs. An event in the headline scores more than one buried in
   the body.
4. **Noise penalties.** Listicles, tip sheets, explainers, gold-rate pages, horoscopes,
   sponsored posts, sport and entertainment are pushed below the floor.
5. **Adjustments.** Exchange filings start at +30. Source weight, recency and your
   watchlist (+25) move the rest.

Anything under `ruleFloor` (28) never reaches the feed. Anything at or over
`speakFloor` (50) is spoken.

### Pass 2 — model scoring (optional)

If you put an Anthropic or OpenAI key in Settings, items in the uncertain band get sent
to a small model, which returns an impact score, a direction, the affected symbols, and
the one spoken sentence. Final score is 70% model, 30% rules — the model judges
materiality, the rules know recency and your priorities.

Without a key, everything still works. The rules alone already drop government news
and junk; the model mainly improves the wording of what gets said.

---

## Sources

| Kind | Sources |
|---|---|
| Exchange filings | NSE corporate announcements, BSE corporate announcements |
| Publishers | Moneycontrol (markets, buzzing, results, business), Economic Times (markets, stocks, earnings), Mint (markets, companies), Business Standard (markets, companies), CNBC-TV18, Business Today, Financial Express, Reuters, NDTV Profit |

The exchange feeds matter most — earnings, order wins, board meetings, pledges and
block deals land there before the media writes them up. NSE needs a cookie handshake
before its API answers; that is handled automatically.

**Publishers change feed URLs without notice.** Settings → Diagnostics → *Check all
feeds* tells you which are live from your network. Turn off the dead ones; the rest keep
working. The same check runs from the terminal with `npm run test:pipeline`.

---

## Settings worth knowing

| Setting | Default | What it does |
|---|---|---|
| Watchlist | empty | Priority boost only. Coverage is universe-wide regardless. |
| Feed threshold | 28 | Below this, an item never appears at all. |
| Speak threshold | 50 | At or above this, it interrupts you out loud. Raise it if it talks too much. |
| Poll (market hours) | 6 min | |
| Poll (off hours) | 25 min | |
| Max spoken per hour | 8 | Hard cap, so a busy results day can't flood you. |
| Quiet hours | 22:30–07:30 | Silent, still collecting. |
| Only speak during market hours | off | |
| Voice | Windows built-in | No key needed. ElevenLabs optional for a nicer voice. |
| Prices | Yahoo | No key needed. Dhan optional if you want your broker's feed. |

Config lives in `%APPDATA%\stock-buddy\data\config.json`. API keys stay on your machine
and are sent only to the provider you chose.

---

## Controls

- **Click the character** — menu: read top story, briefing, check now, ask, feed, settings
- **Drag the bar above its head** — move it
- **Tray icon** — same actions, plus mute and start-with-Windows
- **Tray → Mute voice** or **Stop talking** — shuts it up immediately

The character window is click-through when idle, so it never blocks what's behind it.

---

## Troubleshooting

**It never speaks.** Check Settings → Voice isn't Off, you're outside quiet hours, and
`maxSpokenPerHour` hasn't been hit. Test with the *Test voice* button.

**No news at all.** Diagnostics → *Check all feeds*. If everything fails, something on
your network is blocking the publishers — corporate Wi-Fi and some DNS filters do this.

**NSE announcements fail but publishers work.** NSE rate-limits hard. It retries on the
next poll; the publisher feeds cover the gap.

**It's too chatty / too quiet.** Move the speak threshold. 60+ is "only big things",
40 is "tell me most of it".

**Wrong company matched.** Diagnostics → *Refresh from NSE + BSE* loads the full live
symbol master, which fixes most mismatches.

---

## File map

```
src/
  server.js        Localhost web server + JSON API
  main.js          Electron main: windows, tray, autostart, IPC
  preload.js       The only bridge to the renderer
  config.js        Defaults + load/save
  securities.js    Listed universe, alias matching, NSE/BSE refresh
  collect.js       RSS/Atom parsing, exchange feeds, dedupe, cookie jar
  filter.js        Two-pass relevance filter — the heart of it
  llm.js           Optional model scoring and Q&A
  tts.js           Windows SAPI via PowerShell, ElevenLabs optional
  quotes.js        Live prices (Yahoo / Dhan)
  scheduler.js     Poll loop, market hours, quiet hours, briefings
  testPipeline.js  Terminal check, no Electron needed
renderer/
  web.html         Browser UI (localhost mode)
  buddy.html       The character, bubble, quick menu (original SVG design)
  panel.html       Feed, Ask, Settings, Diagnostics
```

`BUILD-SPEC.md` is the full specification — architecture, every filter pattern and
weight, the API contract and the acceptance tests. Drop it into an agentic IDE as
project context to extend or rebuild the app.

No npm dependencies beyond Electron itself — the RSS parsing, HTTP, cookie handling and
scoring are all local.

---

## A caveat worth stating

This surfaces news and prices. It does not tell you what to buy or sell, and the impact
score is a relevance heuristic, not a forecast. Treat a spoken alert as "go look at
this", never as a signal.

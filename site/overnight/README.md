# Overnight Clearing Desk — guide for AI and developers

If you are not working on the Overnight Clearing Desk game, ignore this file and this folder. Changing these files can break the live classroom simulation.

This file is the single source of truth for working on the game: what every file does, how the pieces talk to each other, the full data model, the rules the code enforces, how to test, and how to extend it (bots, solo mode). Keep it accurate: **any change to behavior, state fields, files or workflow must update this file in the same change.**

---

## 1. What the game is

A classroom simulation of the US overnight repo market and SOFR. Each student runs the treasury desk of a bank (balance sheet of about $120B). During a trading day, customer payments move their reserves; they borrow (bid) or lend (offer) cash overnight against Treasury collateral to finish the day at or above a reserve target. At the close, SOFR prints as the volume-weighted median of the day's trades, the Fed funds any shortfall (SRF or a penalty overdraft), and each desk is scored with a bonus. The instructor drives the days, sets the Fed corridor (IORB / SRF), moves the yield curve and applies shocks. Typical class: 15–20 students, each on their own laptop.

- Live at `https://peachyhabanero.com/overnight/overnight-clearing.html` (lobby). Repo: `https://github.com/JakeVestal/peachyhabanero`, folder `site/overnight/`.
- Plain ES modules and HTML, no build step, no framework. Plotly and Firebase load from CDNs.
- Shared state lives in the Firebase Realtime Database; the instructor's browser tab is the game server ("host").

## 2. Quick start

```bash
# from the repo root
node --test site/overnight/tests/engine.test.js          # engine unit tests (seconds, no dependencies)

cd site/overnight/tests/browser && npm install           # once: installs puppeteer-core (uses your Chrome)
node e2e.mjs                                              # full multiplayer browser test, ~2 minutes, no Firebase
```

To play locally, serve `site/` (for example `cd site && python3 -m http.server`) and open `http://localhost:8000/overnight/overnight-clearing.html`. This uses the **live** Firebase project; for anything automated use the browser test's fake database instead (section 11).

## 3. Files

Everything for the game is in `site/overnight/`. Work inside it and ignore the rest of the repo.

| File | What it is |
|---|---|
| `overnight-engine.js` | **The rules.** Pure functions, no DOM or Firebase: balance sheets, reserve targets and cash-flow plans, order validation and matching, SOFR, close, scoring and firing, overnight interest, day advance, timer/tick logic, continuous mode, shocks and situation cards, yield curve and Treasury pricing, `normalize`, `diffPatch`. Both the host and the student pages use it. |
| `overnight-ui.js` | Shared browser helpers: formatting, `esc()`, balance sheet, order book, tapes, end-of-day report, market history, curve plots (`plotIfChanged`), and `fetchPublishedCurve()` (the latest Treasury curve from the site's nightly data). Rendering returns HTML strings; no state. |
| `overnight-db.js` | The only module that talks to Firebase. Re-exports `ref, onValue, get, set, update, push, remove, runTransaction`, plus `db`, `configError`, `serverNow()` (server-aligned clock) and `explainError()`. |
| `overnight-config.js` | Firebase web config (public by design; the database rules are the access control). |
| `database.rules.json` | Realtime Database rules. Not deployed by git: paste into the Firebase console (section 12). |
| `overnight.css` | Game styles, layered on the site's `../style.css`. |
| `overnight-clearing.html` | Lobby: Host a New Game (creates the session) or join one (creates your bank). |
| `overnight-clearing-instructor-view.html` | Instructor console **and the game host** (clock, matching, cash flows, close). Opened from the lobby with `?session=ID&token=TOKEN`. |
| `bank.html` | Student page: balance sheet, gap vs target, order entry, own orders, book, tapes, charts, end-of-day report. `?session=ID&stub=STUB`. |
| `how-to-play.html` | Student rules: bonus, zones, firing, Treasuries. |
| `overnight-docs.html` | "How it works" reference for instructors (game loop, balance sheets, curve, cards, ticks, book). |
| `stylizations-caveats.html` | What the game simplifies relative to the real market. |
| `overnight-background.html`, `overnight-homework-background.html` | Background reading and homework theory. Static. |
| `overnight-instructor.html` | Instructor session checklist and tips. |
| `tests/engine.test.js` | Engine unit tests (`node --test`). |
| `tests/browser/` | End-to-end test: `e2e.mjs` (runner with its own static server), `fake-db.js` (in-memory stand-in for `overnight-db.js`), `harness.html` (iframes), `yield_curve.fixture.json` (stands in for the nightly curve file), `package.json`. Not linked from the site. |
| `README.md` | This file. |

**Outside this folder:**
- `site/<page>.html` for each of the nine game pages above are **redirect stubs** to `overnight/<page>.html`, so old links and bookmarks keep working. Leave them alone; never add game code there.
- `ai_guidance/overnight-repo-game-guidance.md` only points here.
- `site/data/published/yield_curve.json` is written every night by the site's data job (`scripts/build_site_data.py` → `publish_yield_curve` in `src/cube_data.py`): the daily Treasury par yield curve since 2000. The game only reads it (section 7, "Curve"). Don't change that pipeline for the game.
- Pages link to the shared site via `../style.css`, `../index.html` and the nav pages. Don't edit shared files unless asked. Links between game files are plain relative names, so keep every game file in this folder.

Adding a file is fine when a task needs it; add it to the table above in the same change.

## 4. Architecture

### Who writes what

The instructor page is the **authoritative host**. Students write only their own orders.

| Writer | Writes | How |
|---|---|---|
| Lobby (host) | `sessions/$sid` (whole new session) | `set`, once, with `newState(now, latest published curve)` + `curveAsOf` + `hostToken` |
| Lobby (join) | `sessions/$sid/banks/$stub` | `set`, once, `newBank(name, now, rnd, gameParams, curve)` |
| Student page | `sessions/$sid/orders/$pushId` (new order) | `set(push(...))` with `ts: serverNow()` |
| Student page | `sessions/$sid/orders/$id` (update/cancel) | `runTransaction`: aborts unless the order is still `open`, so it can never undo a fill |
| Instructor page, any tab | anything (buttons, card edits) | `commit(mutate)` |
| Instructor page, **leader tab only** | ticks, cash flows, matching, auto-close, continuous transitions, late-joiner plans | `commit(...)` from `pumpTimers()` / `hostWork()` |
| Instructor page | `sessions/$sid/hostLease` | `update`, every 10 s |
| End Session | `sessions/$sid` | `remove` |

Only the host writes `banks/*` (apart from the lobby creating a bank), `trades/*`, `reservePlans`, `history` and every other session field. That is what keeps trades and balance sheets consistent.

### `commit(mutate)` and `diffPatch`

Every host change is: take the normalized state, mutate it with **engine functions**, then write only the leaves that changed:

```js
const patch = E.diffPatch(lastRaw, E.clean(state));   // { "banks/b1/cash": 3.2, "orders/x/status": "filled", "shock": null, … }
update(sessRef, patch);
```

- `lastRaw` is the session exactly as last read from Firebase, so `normalize()`'s fill-ins are persisted too.
- `diffPatch` recurses into objects down to changed leaves, writes arrays whole, writes removed keys as `null`, and never writes an object or `{}` (writing `{}` deletes a path in Firebase). So a student order pushed at the same moment, on a sibling path, is never overwritten.
- **Never** `set()` the whole session from the host and never write an empty object: either one can delete students' orders or whole collections.
- If `mutate` throws, the local state is restored and the error shown.
- The page re-renders from the `onValue` echo of its own write.

### Host lease (one clock)

If two instructor tabs both ran the clock, cash flows would be applied twice. The tab whose random `tabId` is in `hostLease.id` is the leader; it renews `hostLease.ts` every 10 s (on the clock pulse below). Another tab takes over if the lease is older than 30 s (tab closed). Only the leader runs `pumpTimers` and `hostWork`. Buttons work in every tab.

### Clock: `serverNow()`

Timestamps (`timerStart/End`, `afterHoursEnd`, order `ts` for time priority, `hostLease.ts`) use `serverNow()` = `Date.now()` + Firebase's `.info/serverTimeOffset`, so clients with a wrong laptop clock still agree. In page code, use `serverNow()`, never `Date.now()`, for anything stored or compared with stored times.

### Host loop (instructor page)

- `onValue(session)` sets `lastRaw` and `state = E.normalize(lastRaw)`, renders, then queues `hostWork()` as a microtask.
- `hostWork()` (leader): if the day's clock is running and some bank has no plan (joined mid-day), `E.ensureReservePlans`. If the market is open and `E.hasCross(state)`, `E.matchOrders`.
- `pumpTimers()` on the clock pulse, every 250 ms (and on tab focus):
  - Continuous after-hours finished → `E.startNextContinuousDay`.
  - Otherwise, while the day is running and not paused: `tick = E.tickAt(state, now)`; if it changed, `E.applyCashFlows(s, tick, now)`.
  - At `timerEnd`: `E.finishContinuousDay` (continuous mode) or `E.closeDay(s, "timer", now)`.
- **Background tabs.** Browsers throttle timers in hidden tabs: Chrome runs a hidden tab's `setInterval` only about once a minute after ~5 minutes, which would freeze the clock whenever the instructor switches to slides. So:
  - the pulse comes from a tiny inline Web Worker (`startPulse`), whose timers are not throttled;
  - matching is queued as a microtask, not a timer.

  The browser test's background scenario checks this with Chrome's real throttling.
- **Wake lock.** While a day runs (or a continuous run is active) and the tab is visible, the page holds a screen wake lock, so the laptop doesn't sleep during an unattended continuous run.

### Student page

Subscribes to the whole session (read only) and renders with `overnight-ui.js`. Order entry checks `E.validateOrder` and shows `E.corridorWarning` locally before writing. The host re-checks everything at match time: matching uses current balances and cancels orders the bank can no longer honor. The end-of-day report shows once per finished day (`E.finishedDay`) and can be dismissed. The warning letter appears on the first red day. Fired banks see a banner and a disabled form.

## 5. Session data model (`sessions/$sid`)

Units: balance-sheet amounts in **$ billions**; rates in **percent** (4.40 = 4.40%); times in **epoch ms** (server-aligned). Firebase drops `null`, empty objects and empty arrays, so **every reader calls `E.normalize()`**, which fills defaults. Every new field needs a default in `newState()` **and** in `normalize()`.

**Top level**

| Field | Meaning |
|---|---|
| `created` | creation time |
| `hostToken` | 16-char secret in the instructor URL (see section 12: readable by anyone with the session, so it is only a UI gate) |
| `hostLease` | `{ id, ts }`, the instructor tab that runs the clock |
| `day` | trading day number, from 1 |
| `phase` | `"trading"` or `"closed"`. Orders are accepted only while the market is open: phase trading **and** the day's clock started (`dayRunning(s)`, paused included). Trading without a clock = **pre-open**. |
| `rates` | `{ iorb, srf }` the Fed corridor |
| `sofr` | today's SOFR once closed (null before the close or if no trades) |
| `lastSofr` | most recent printed SOFR (used to reset floating assets; drives curve drift) |
| `closedAt`, `closedBy` | close time; `"timer"` or `"manual"` |
| `timerStart`, `timerEnd`, `timerDurationMs` | the day's clock (null = not started); `dayRunning(s)` is `phase === "trading" && timerDurationMs != null` |
| `timerPaused`, `timerRemainingMs` | pause state |
| `tick` | 0–78: 5-minute steps from 09:30 to 16:00 (`TICKS_PER_DAY`) |
| `orderBookVisible` | false = students see only their own orders |
| `gameParams` | `{ kSticky, kVolatile, fixedCushion, clustering, volStep, volProb, fractionShort }`, the reserve-target and cash-flow knobs, copied from the instructor's controls by `syncParamsFromControls` before Add Bank / Start / Advance / Recalculate |
| `banks` | `{ [stub]: Bank }` |
| `orders` | `{ [pushId]: Order }`; only the current day's are kept |
| `trades` | `{ [id]: Trade }`; all days |
| `reservePlans` | `{ [stub]: Plan }` for the current day |
| `history` | `{ "d1": DayRecord, … }` written by `advanceDay` |
| `sofrHistory` | `[{ day, sofr, volume, grossCash, pledged, available }]`, one per close |
| `curve` | `{ "1M", "6M", "1Y", "2Y", "5Y", "10Y" }` yields in %, live |
| `baseCurve` | the curve the session (or the last New Game) started on; day-to-day drift pulls back toward it |
| `curveAsOf` | `"YYYY-MM-DD"` of the published Treasury curve it started on, or null (built-in `DEFAULT_CURVE`) |
| `curveHistory` | `[{ day, curve }]`, the curve in force each finished day |
| `shock` | the last shock or card shown on every page: `{ title, text, note, cardId?, field?, perBank?: { [stub]: amount } }`, or null (cleared on advance) |
| `gameMode` | `"instructor-driven"` or `"continuous"` |
| `continuousActive`, `continuousTotalSessions`, `continuousCurrentSession`, `continuousAfterHoursMs`, `tradingDurationMs` | continuous-mode run |
| `afterHoursStart`, `afterHoursEnd`, `afterHoursDurationMs` | after-hours countdown between continuous sessions |
| `winner` | `{ name, bonusYTD }` at the end of a continuous run |

**Bank** (`banks[stub]`; stub is `"b"` + 6 random chars)

| Field | Meaning |
|---|---|
| `name`, `created` | display name (user input: always render with `esc()`) |
| Assets: `floatingAssets`, `treasuries`, `cash`, `repoLent` | `treasuries` is the **market value** of the book; `cash` is reserves at the Fed |
| Liabilities and equity: `stickyDep`, `volatile`, `repoBorrowed`, `equity`, `unrealized` | `unrealized` = mark-to-market gain/loss on Treasuries since purchase (like AOCI); counts in the balance but not in `equity` |
| `pledged` | Treasuries pledged as repo collateral; free collateral = `treasuries − pledged` |
| `treasuryBook` | `{ [tenor]: face }`, face amounts by tenor |
| `treasuryYield` | `{ [tenor]: % }`, the yields each tenor was bought at (par) |
| `closingCash` | own cash at the close, **before** the Fed top-up; this is what the bank is scored on |
| `zone`, `dayBonus`, `bonusYTD`, `redCount`, `fired` | scoring (set by `calculateDayBonus`) |
| `dayPnL`, `pnl` | last night's net interest and its breakdown `{ floating, reserves, repoIncome, deposits, repoExpense }` |

**Order**: `{ stub, name, side: "bid"|"offer", rate, volume, remaining, filled, status: "open"|"filled"|"cancelled"|"expired", day, ts, note? }`. A bid borrows cash (pledges Treasuries); an offer lends cash. Updating the price or raising the size resets `ts` (loses time priority); invariant `volume = filled + remaining`.

**Trade**: `{ day, kind, ts, rate, volume, lender, lenderName, borrower, borrowerName, bidId?, offerId? }`. `kind` is `"private"` (between banks; the only kind in SOFR), `"srf"` (Fed SRF at the close, secured), `"overdraft"` (unsecured, SRF + 100 bp) or `"iorb"` (surplus parked at the Fed; record only, no balance change). Fed legs use `lender`/`borrower` = `"FED"`. Ids come from `makeId("t" | "f", now)`.

**Plan** (`reservePlans[stub]`): `{ target, assignedNetCashFlow, jumps: [{ tick, amount, note, applied? }], tape: [{ tick, amount, note, ts }] }`. `target` is fixed for the day and is what the bank is scored against (`targetFor`). The jumps sum exactly to `assignedNetCashFlow`. `tape` is what students see.

**DayRecord** (`history["dN"]`): `{ day, sofr, floatRate, volume, trades, banks: { [stub]: { name, equity, dayPnL, cash, dayBonus, bonusYTD, zone } } }`.

## 6. Day lifecycle

```
Host a New Game ──► day 1, phase "trading", no clock = pre-open (no orders); curve = latest published Treasury curve
     │   students join any time (lobby); instructor may also Add Bank (not while the clock runs)
     ▼
Start Trading ─ startTradingDay: clock starts (market opens), plans drawn for banks that lack one
     │   every 250 ms (leader): tickAt → applyCashFlows (payments)      Pause / Resume
     │   after every update (leader): hasCross → matchOrders            cards, shocks, curve: any time
     ▼
timerEnd, or Close Market ─ closeDay → matchOrders + closeMarket:
     │   expire orders · SOFR = VW median of private trades · closingCash · SRF / overdraft / IORB legs
     │   · sofrHistory · calculateDayBonus for every bank (zone, charge, bonus, red days, firing)
     ▼  phase "closed": students see the end-of-day report
Advance to Next Day ─ advanceDay: night interest → equity and cash · repos unwind · history["dN"]
     │   · curveHistory · curve drift · day+1 · pre-open · old orders deleted · new plans (forced)
     └──► back to Start Trading
```

**Continuous mode** (instructor picks it before Start Trading): when the timer ends, `finishContinuousDay` runs close + advance in one step, holds the new day `closed` for the after-hours countdown, then `startNextContinuousDay` opens the next session automatically. After the last session, `winner` is set from `bonusYTD`.

**Resets**: `resetToDayOne` keeps the sheets but clears day, book, trades, history, plans, curve history and every score, red day and firing. `newGame` redraws every bank's sheet (same names) on the latest published curve (the instructor page fetches it; else the session's `baseCurve`), and keeps `hostToken`, `hostLease` and `gameParams`. End Session deletes the session.

## 7. Rules reference (as implemented)

- **Starting sheet** (`newBank`): assets about $120B. Floating 12–26, volatile 12–28, sticky = 110 − volatile, equity 10. Cash = target + 0.5–2.0. Treasuries take the residual, split 5/5/10/25/30/25% across 1M…10Y, bought at par on the session's current curve.
- **Target**: `max(0.5, kSticky × stickyDep + kVolatile × volatile + fixedCushion)`, defaults 0.05 / 0.28 / 1.5. Fixed in the plan at the time it's drawn.
- **Cash-flow plan**: `round(n × fractionShort)` banks (default 40%) get a net flow that leaves them 0.5–3.0 **below** target by the close if idle; the rest finish 0.5–3.0 above. The flow arrives as a random walk of jumps over ticks 1–78. Jump probability is `volProb` (0.35); size is about `volStep` (0.8). With `clustering`, the first 30% of the day leans to inflows and the last 30% to outflows. A final "Close adjustment" makes the sum exact. **Each jump moves `cash` and `volatile` together.** A bank that joins mid-day gets a walk over the remaining ticks only.
- **Orders** (`validateOrder`): market open (`dayRunning`: phase trading and the clock started, paused included), bank not fired, rate 0–25, volume 0.01–200. Bids are limited by free collateral minus open bids; offers by cash minus open offers. Soft warnings: bid above SRF, offer below IORB.
- **Matching** (`matchOrders`): only while the market is open; price-time priority. A trade happens when bid ≥ offer and prints at the **resting** (earlier `ts`) order's rate, for min(remaining sizes, lender cash, borrower free collateral). No self-trades. Fired banks' orders are cancelled. Lender: cash −, `repoLent` +. Borrower: cash +, `repoBorrowed` +, `pledged` +.
- **Close** (`closeMarket`): SOFR is the volume-weighted median of the day's **private** trades (null if none). `closingCash` is recorded. Negative cash is funded first by the SRF up to free collateral (pledged), the rest by an unsecured overdraft at SRF + 100 bp (`OVERDRAFT_PENALTY`). Positive cash gets an IORB record.
- **Scoring** (`calculateDayBonus`, on `closingCash`):
  - Zones: **green** `cash ≥ target` (×1.0) · **yellow** `≥ 0.5·target` (×0.7, equity charge 0.05) · **orange** `≥ 0` (×0.3, charge 0.15) · **red** `< 0` (×0).
  - The equity charge also cuts cash (paid out of reserves), so the sheet balances.
  - `raw = Σ private repo (volume × rate / 100, + lent / − borrowed) + max(0, cash) × IORB / 100 + comfort − charge`. `comfort = 0.02 × (cash − target)` if `cash > 1.5 × target`.
  - `dayBonus = max(0, raw) × multiplier`; `bonusYTD` is the running sum. The UI shows bonus × 1000 as dollars (`fmtBonus`). The score is stylized, not a P&L.
- **Firing** at each close: `closingCash < −2` (`FIRE_CASH_FLOOR`), or two red days in total, or `equity < 5` (`FIRE_EQUITY_FLOOR`, after the charge; `unrealized` excluded). Fired banks can't post orders. The instructor's **Reinstate** (`reinstateBank`) clears `fired` and `redCount` and, if equity is below 5, recapitalizes it to exactly 5 with a matching cash injection. A yellow or orange day right after still takes equity below 5 again (the charge), which fires it again.
- **Night interest** (`advanceDay` → `nightInterest`, all ÷ 360):
  - floating assets at `SOFR + 1.00` (SOFR = today's, else last, else IORB);
  - positive cash at IORB;
  - sticky deposits at −3.50%;
  - each private / SRF / overdraft trade at its rate.
  - Net goes to equity and cash. Then every repo unwinds and `pledged` returns to 0.
- **Curve**:
  - A new session (and New Game) starts on the latest **published Treasury par yield curve**. The site's nightly job writes `site/data/published/yield_curve.json`; `UI.fetchPublishedCurve()` reads it (same origin, 4 s timeout). `E.latestPublishedCurve()` takes the latest of the last 30 dates with all six game tenors (1M, 6M, 1Y, 2Y, 5Y, 10Y = keys `m1 m6 y1 y2 y5 y10`). If that fails, the session starts on `DEFAULT_CURVE` and `curveAsOf` stays null; the instructor page shows which.
  - Manual edits, shifts and cards apply immediately.
  - Each advance adds drift = day-on-day SOFR change (capped at ±25 bp, 0 if either day had no SOFR) × weights 1M .75, 6M .45, 1Y .25, 2Y .12, 5Y .05, 10Y .02. Plus ±4 bp noise and an 8% pull toward `baseCurve` (the starting curve), with a floor of 0.25%.
- **Treasury pricing**: each tenor is a bullet bought at its purchase yield `c`: value = `face × ((1 + c) / (1 + y))^years`. That is exactly face when `y = c`. `markToMarket` (on every curve change) sets `treasuries` to the book value and books the change to `unrealized`. `setTreasuries` (instructor edit or a "treasuries" shock) rebuys the book at par on today's curve.
- **Instructor edits** (`editBankLine`, the bank cards' Write button): only `EDITABLE_LINES` (floating assets, Treasuries, cash, sticky deposits, volatile funding, equity), each offset like `shockBank` so the sheet stays balanced. A change to any of them moves cash the opposite (asset) or same (liability/equity) way, and a change to cash moves volatile funding. Repo lines, pledged and unrealized are settled by trades and marking, so they're read-only.

## 8. Engine API (`overnight-engine.js`)

All functions are pure or mutate the `s` they are given. Anything random takes an `rnd` argument (default `Math.random`), and anything time-based takes `now`, so tests can be deterministic.

- **Constants**: `STARTING_BS`, `STICKY_DEP_RATE`, `FLOAT_SPREAD`, `OVERDRAFT_PENALTY`, `DAY_COUNT`, `FED`, `EPS` (0.005), `TICKS_PER_DAY`, `FIRE_EQUITY_FLOOR`, `FIRE_CASH_FLOOR`, `TENORS`, `TENOR_YEARS`, `DEFAULT_CURVE`, `SITUATION_CARDS`. Rounding helpers `r2` (rates, volumes) and `r6` (balances).
- **State**: `newState(now, curve)`, `newBank`, `randomStartingBS`, `normalize`, `clean`, `diffPatch`, `makeId`, `isExternal`.
- **Targets and plans**: `calculateTargetReserveBalance`, `targetFor`, `plannedGap`, `buildCashFlowWalk`, `generateReservePlans(s, rnd, force)` (all banks), `ensureReservePlans` (only banks without one).
- **Bank math**: `freeCollateral`, `totals` (→ `{ assets, liabEq, balanced }`), `openOrders`, `capacity`.
- **Orders**: `validateOrder`, `corridorWarning`, `orderName`, `matchOrders`, `hasCross`.
- **Close and scoring**: `volumeWeightedMedian`, `tradesForDay`, `marketSnapshot`, `calculateDayBonus`, `closeMarket`.
- **End of day**: `nightInterest`, `finishedDay`, `nightResult`, `advanceDay`.
- **Host loop**: `clearTimer`, `dayRunning`, `tickAt`, `applyCashFlows`, `startTradingDay`, `pauseTimer`, `resumeTimer`, `closeDay`, `pickWinner`, `finishContinuousDay`, `startNextContinuousDay`.
- **Shocks and admin**: `applySituationCard`, `rerollCash`, `systemicShock`, `shockBank(b, field, amount, curve)`, `EDITABLE_LINES`, `editBankLine(b, field, value, curve)`, `newGame(s, now, rnd, start)`, `resetToDayOne`, `reinstateBank` (→ capital injected).
- **Curve and Treasuries**: `defaultTreasuryBook`, `priceFromYield`, `parYields`, `bookValue`, `duration`, `markToMarket`, `setTreasuries`, `applyCurve`, `PUBLISHED_TENOR_KEYS`, `latestPublishedCurve(payload)` (→ `{ date, curve }` or null).

## 9. Invariants (keep these true; tests check most of them)

1. **Every balance sheet balances after every engine call**: `E.totals(b).balanced`. Anything that moves cash must move another line by the same amount (payments ↔ volatile; trades ↔ repo lines; interest ↔ equity; charges ↔ equity; Treasury price ↔ unrealized).
2. Only the host writes banks, trades, plans and history, and only through `commit()`.
3. No write ever replaces a collection or writes `{}` (the browser test checks the write log).
4. Each plan jump is applied exactly once (`applied`), and only by the leader tab.
5. A bank is scored on its own `closingCash` against its plan's `target`.
6. User strings (bank names, order names) are rendered only through `esc()`.
7. Any state shape change is backward compatible: `normalize()` must turn an old session into a valid new one (sessions live in Firebase across deploys).

## 10. Extending the game

### Checklist for any feature

- Put rules in the engine as pure functions that take `rnd` and `now`. Add unit tests, including `totals(b).balanced` when money moves.
- New state fields: default in `newState()` and `normalize()`. Decide whether `resetToDayOne` / `newGame` / `advanceDay` should clear them. Document them in section 5.
- Host-side actions: `commit((s) => E.something(s, serverNow()))`. Use `action(id, fn)` for buttons (it ignores double-clicks while a write is in flight).
- Student-side writes: only orders, via `push` (new) or `runTransaction` (change). If students need a new kind of input, model it as a request the host applies.
- Rendering: add helpers to `overnight-ui.js`; escape user text; use `plotIfChanged` for Plotly, so charts only redraw when data changes.
- Update `how-to-play.html` (student-visible rules), `overnight-docs.html` (instructor reference), `stylizations-caveats.html` (new simplifications) and this README.
- Run both test suites.

### Bots (not built yet; suggested design)

- **A bot is an ordinary bank** with a marker such as `bot: true`, created with `E.newBank`. It then gets a reserve plan, is scored, appears on the leaderboard and can be fired, with no changes to the rules. Add `bot` to the schema above.
- **Strategy as a pure module**, for example `overnight-bots.js`: `botActions(s, stub, rnd) → [{ type: "order", side, rate, volume } | { type: "cancel", id }]`, from public state only:
  - the gap `cash − targetFor(s, stub)` (not `plannedGap`: it reveals future flows that students can't see);
  - `capacity(s, stub)`, `s.rates` and the open book.
  - Strategies can vary by personality (cautious, aggressive, noise trader). Unit-test them with a seeded `rnd`.
- **Where bots run**: on the host leader only, inside `pumpTimers` after `applyCashFlows` (for example every few ticks, with some randomness), in the same `commit`:
  - write orders into `s.orders[E.makeId("o", now)] = { stub, name, side, rate, volume, remaining: volume, filled: 0, status: "open", day: s.day, ts: now }`;
  - check each with `E.validateOrder` first;
  - `hostWork` then matches them like any order.
  - Never let a non-leader tab act, or orders double.
- **`ext_` stubs are different**: an order whose stub starts with `ext_` (`isExternal`) has no bank. It skips capacity checks, matches with unlimited cash and collateral, and only the real counterparty's sheet moves; `advanceDay` skips the missing side on unwind. That suits an outside "dealer" that always quotes around the corridor. Its trades are `kind: "private"` and **do count in SOFR**, which may or may not be wanted. Bots meant to compete should not use `ext_`.

### Solo mode (not built yet; suggested design)

One student practices against bots with no instructor and no Firebase.

- Nothing in the engine needs to change: a solo page holds the session in memory and runs the same host loop (`startTradingDay`, `tickAt` + `applyCashFlows`, `matchOrders`, `closeDay`, `advanceDay`, the bots).
- Avoid duplicating the instructor page's loop: first move `pumpTimers` / `hostWork` / `startPulse` / lease logic out of `overnight-clearing-instructor-view.html` into a module (for example `overnight-host.js` exporting `createHost({ getState, commit, now, isLeader })`). Then both the instructor page and the solo page use it.
- For storage, `tests/browser/fake-db.js` is already a working in-memory implementation of the `overnight-db.js` API. A local backend with the same exports would let `bank.html`'s rendering and order code be reused unchanged.
- Solo-only choices to make: instructor actions (auto-advance like continuous mode, or a Next Day button), whether cards and shocks fire on a schedule, and whether progress is saved (`localStorage`).

### Other ideas already anticipated

- **Intraday scheduled events**: key them off `s.tick` inside `pumpTimers` (the leader applies them once, like plan jumps, with an applied flag).
- **New situation card**: add an entry to `SITUATION_CARDS` (`id, title, story, note, rates, curveShift, mode, pool`). It appears in the instructor dropdown automatically.

## 11. Testing

- **Unit tests** (`tests/engine.test.js`, run with `node --test site/overnight/tests/engine.test.js` from the repo root): every rule above, including balance after each operation, scoring and firing, MTM, curve drift, `diffPatch`, the timer/tick functions, the continuous flow and legacy-session normalization. Use the `seeded()` helper for deterministic randomness.
- **Browser test** (`tests/browser/e2e.mjs`): headless Chrome drives the real lobby, instructor and three student pages in iframes. They share an in-memory database (`fake-db.js`, served in place of `overnight-db.js` by the test's own static server; nothing is copied, Firebase is never touched). The server also serves `yield_curve.fixture.json` as the published curve. Chrome runs with its normal background throttling (Puppeteer disables it by default), with the 5-minute grace period cut to 10 s. Three scenarios:
  - instructor-driven days: published starting curve, host, join (including a script-injection name), pre-open, plans, matching at the resting rate, cancel/update transactions, cash flows, timer close, end-of-day report, advance, balanced card edit, fire/reinstate with recapitalization, day-2 manual close, reset, leaf-level writes;
  - continuous mode: two sessions with after-hours and a winner;
  - background: the instructor tab is hidden mid-day; the clock, matching and close must keep pace.

  It fails on any JavaScript error. Options: `CHROME_PATH`, `HEADED=1`, `ONLY=main|continuous|background`. Takes about two minutes.
- **Never test against the live Firebase project** (students may be in a session). To try a page by hand without Firebase, serve it the way `e2e.mjs` does.

## 12. Firebase

### Setup (already done for the live site)

1. Firebase console → create a project → **Realtime Database** → create (any region).
2. Project settings → Your apps → add a **Web app** → copy the config into `overnight-config.js` (it must include `databaseURL`).
3. Realtime Database → **Rules** → paste `database.rules.json` → Publish.

`overnight-db.js` shows a setup message on every page if the config is missing or incomplete, and explains `PERMISSION_DENIED` errors.

### Security model (current, by choice): trust the classroom

The rules allow anyone to read and write any `sessions/<6 chars>` path; nothing else is accessible. So anyone who knows a session code (all students) can technically, with browser dev tools:
- read `hostToken` and open the instructor view;
- edit any bank's numbers;
- delete the session.

The `hostToken` is a UI gate, not security. This is accepted for a classroom game.

**Upgrade path if it's ever needed:**
1. Enable Firebase **Anonymous Auth** and sign every page in.
2. Store the host's uid in the session (for example `hostUid`) and each bank's owner uid (`banks/$stub/uid`).
3. Rules:
   - only `hostUid` may write anything except `orders`;
   - a user may create an order only for a stub whose `uid` is theirs, and may change only `status`/`rate`/`remaining`/`volume`/`ts` of their own open orders;
   - validate order field types and ranges;
   - drop `hostToken` (or move it out of the readable session).
4. Update the lobby, the join flow and this README.

## 13. Deploying and repo workflow

- **Deploy = push to `main`.** GitHub Actions publishes `site/` to GitHub Pages (`pages.yml`; `nightly-data.yml` also redeploys nightly). Changes go live within minutes, including mid-class: don't push during a class session. Open pages keep the old code until reloaded, and sessions in Firebase persist across deploys (hence invariant 7).
- Commit or push only when the user asks.
- Patches: the owner sometimes applies changes as patch files. See `ai_guidance/patch-cutting-guidance.md` (naming `peachyhabanero-<n>-<note>.patch`, applied by `scripts/apply-latest-patch.sh`, recorded in `patch-record.txt`).
- Prefer small, focused changes over full-file rewrites.

## 14. Known limitations

- **The game runs in the instructor's browser.** The clock, matching and cash flows run in the leader instructor tab. A background tab is fine (section 4), but if that tab is closed or the laptop sleeps (lid closed), the day pauses. Missed ticks are caught up when a tab returns, and another open instructor tab takes over within 30 s. A future fix: let a student tab take the lease when the instructor's goes stale (section 16).
- **Student reserve chart** is sampled in the browser, so it restarts if the student reloads mid-day (the cash-flow tape is persisted).
- **Order race (rare)**: if a student raises an order's size at the same instant the host partially fills it, the host's `remaining` write can win, leaving `volume ≠ filled + remaining` for that order. Balance sheets and trades stay correct.
- Security: see section 12.

## 15. Design decisions (don't revisit without asking)

- Unrealized Treasury gains/losses are a separate equity line, excluded from the firing test (students are judged on liquidity, not on instructor curve moves).
- Firing is enforced (fired banks can't trade); the instructor can reinstate.
- Security stays trust-the-classroom for now (section 12). The owner's reasoning: to cheat, a student has to understand the concepts, which serves the teaching goal anyway. Don't push auth work unless asked.
- The market opens only when the instructor starts the day's clock (no pre-open trading), so everyone starts together and trading happens while payments arrive.
- Reinstate recapitalizes equity to the firing floor (5) with a matching cash injection.
- Instructor edits keep the sheet balanced (offsets in cash or volatile funding) rather than letting one line be overwritten freely.
- No ON RRP / non-bank participants: class size (15–20) is too small for two participant types. The caveats page notes the simplification; don't propose adding it.
- Keep the floating-rate book (SOFR + 100): it is the teaching link from SOFR to next-night income. Making that link more visible is a welcome direction; removing the book is not.
- Fixed loans were removed; their residual is folded into Treasuries (`normalize` converts old sessions).

## 16. Future work

- Bots and solo mode (section 10).
- Backup host: let a student tab take `hostLease` when the instructor's goes stale (tab closed, laptop asleep). It fits with extracting the host loop for solo mode.
- Intraday scheduled events keyed off the tick.
- More visible SOFR → floating-book income feedback for students.
- More endogenous yield-curve behavior (currently instructor-driven plus a small SOFR-linked drift).
- Bond trading / margin tracking (deferred): needs target-refresh rules after trades or curve moves, pledged-vs-free by tenor, and mid-day margin checks.
- Paying down volatile funding with cash (deferred): a real treasury decision that lowers the next target. It needs clear rules for when the target updates and how this interacts with zones.
- Firebase auth (section 12) if the classroom trust model ever stops being enough.

# Overnight Clearing Desk — Game Guidance

If this thread is not working on the Overnight Clearing Desk game, ignore the rest of this file. Do not edit any of the files listed below; changing them can break the live classroom simulation.

---

You are working on the Overnight Clearing Desk classroom simulation in the peachyhabanero repo (https://github.com/JakeVestal/peachyhabanero).

**Where the game lives:** everything for the game is in `site/overnight/` (this folder). Work inside it and ignore the rest of the repo. It is served at `peachyhabanero.com/overnight/…`.

**Allowed files (all in `site/overnight/`; touch only these unless you add a new one and update this file):**
- overnight-engine.js (pure game engine: matching, SOFR, close, advanceDay, curve, reserve plans)
- overnight-ui.js (shared rendering helpers)
- overnight-db.js (Firebase Realtime Database wrapper)
- overnight-config.js (Firebase config)
- database.rules.json (Firebase Realtime Database rules; paste into the Firebase console)
- overnight.css (game styles, layered on top of ../style.css)
- overnight-clearing.html (lobby: host or join a game)
- overnight-clearing-instructor-view.html (instructor console)
- bank.html (student bank page)
- how-to-play.html (student-facing how-to-play page with bonus rules and disclaimer)
- stylizations-caveats.html (what the game simplifies)
- overnight-docs.html (under-the-hood reference for the game loop, balance sheets, curve, cards, ticks, and order book)
- overnight-background.html (background reading on repo and SOFR)
- overnight-homework-background.html (theory and equations for the quantitative homework)
- overnight-instructor.html (instructor session checklist)
- tests/engine.test.js (engine unit tests)
- README.md (this file)

**Links to the rest of the site:** pages here use `../style.css`, `../index.html` and the shared nav pages via `../`. Do not modify those shared files unless explicitly asked. Links between game files are plain relative names (e.g. `bank.html`), so keep every game file in this folder.

**Redirect stubs (outside this folder):** `site/overnight-clearing.html`, `site/bank.html` and the other old top-level names are small redirect pages that forward old links (including `?session=…&token=…`) here. They hold no game logic; leave them alone.

**Current state (as of late 2026):**
- Pure engine in overnight-engine.js (matching, SOFR, close, advanceDay with interest + repo unwind, yield curve + treasuryBook, day-to-day SOFR-linked drift).
- Reserve plans: `generateReservePlans` runs on bank join, on Start Trading, and at the end of `advanceDay`. It assigns each bank an `assignedNetCashFlow` (~40% finish short if idle) and a random-walk of jumps that sum exactly to that flow. Existing plans are not overwritten unless forced.
- Students see a live **Reserve shortfall / surplus vs target** line (cash − target). They start the day above target. The instructor page shows each bank’s assigned net cash flow; students do not.
- Cash-flow tape (open by default) and a fixed-axis reserve chart (09:30–16:00) on the bank page.
- Bonus: raw value (repo spread + IORB + small comfort credit if cash > 1.5× target − zone charges) × zone multiplier (Green 1.0, Yellow 0.7, Orange 0.3, Red 0.0), floored at zero. YTD is the sum.
- Firing: cash < –2.0, two red days total (not consecutive), or equity < 5. Formal warning letter on the first red day.
- Instructor toggle for order-book visibility (when off, students see only their own orders).
- Game mode toggle on the instructor page (default instructor-driven; continuous runs a set number of trading sessions automatically with after-hours countdowns between them, auto close/advance/SOFR/curve/plans, and final leaderboard + winner).
- Instructor view and student bank pages show 2-D curve + 3-D surface.
- Situation cards apply relative curve shifts.
- Stylizations & caveats page and how-to-play page exist and are linked.

**Future work (explicitly out of scope or deferred)**
- ON RRP / non-bank participants: out of scope. Class size (15–20) is too small to support two distinct participant types cleanly. The caveats page already notes the simplification; do not propose adding it.
- Floating-rate book (SOFR + 100) P&L feedback: keep the line. It is a useful teaching link (higher SOFR → higher next-night interest income on that book). Next development target is to make this feedback more visible and pedagogically explicit (e.g. clearer student-facing explanation, optional live SOFR sensitivity display, or instructor controls that highlight the transmission). Do not remove the floating book.
- Intraday scheduled events keyed off the tick: architecture is ready (shared tick field); no events implemented yet.
- More endogenous yield-curve behavior: currently mostly instructor-driven + small SOFR-linked drift in advanceDay.
- Bond trading / margin tracking: deferred. Requires target-refresh rules after trades or curve moves, pledged-vs-free tracking by tenor, and mid-day margin checks. Not started.
- Early payoff / runoff management of volatile ST funding: deferred. Banks could be allowed to use cash to pay down volatile funding (reducing the reserve target on the next plan generation). This is a real treasury decision but interacts with the bonus via zone and cash; needs clear rules for when the target updates. Not started.

**Adding new files**
It is fine to add a new file when the task requires it. If you do, update this file in the same change: list the new file’s path and a one-line description of what it does. That keeps future threads from missing it.

**Rules for game work**
- Prefer small, additive patches over full-file rewrites.
- Follow the patch-cutting guidance in ai_guidance/patch-cutting-guidance.md.
- After any change, keep the existing tests passing (from the repo root: node --test site/overnight/tests/engine.test.js).
- Do not invent new Firebase paths or change the session model unless asked.

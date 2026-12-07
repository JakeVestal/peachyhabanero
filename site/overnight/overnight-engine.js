// The Overnight Clearing Desk — game engine.
//
// Pure functions only (no Firebase, no DOM) so the rules can be unit-tested
// and so the host page and the student page apply exactly the same logic.
//
// Units: balance-sheet amounts in $ billions, rates in percent (4.40 = 4.40%).
//
// Repo vocabulary used throughout ("price of cash" convention):
//   BID   = a bank wants to BORROW cash overnight. It pledges Treasuries
//           (it does a repo). Higher bid rate = more aggressive.
//   OFFER = a bank wants to LEND cash overnight. It receives Treasuries as
//           collateral (it does a reverse repo). Lower offer = more aggressive.
// A bid and an offer trade when bid rate >= offer rate. The trade prints at
// the rate of whichever order was resting in the book first.

// Balance-sheet fields every bank carries (normalize() zero-fills any that are
// missing). `unrealized` is the equity sub-line that absorbs mark-to-market
// gains/losses on the Treasury book (like AOCI): it counts in total
// liabilities + equity but NOT in `equity`, so the firing test ignores it.
export const STARTING_BS = {
  floatingAssets: 20, treasuries: 20, cash: 0, repoLent: 0,
  stickyDep: 90, volatile: 20, repoBorrowed: 0, equity: 10,
  unrealized: 0, pledged: 0,
};

export const STICKY_DEP_RATE = 3.50;   // %
export const FLOAT_SPREAD = 1.00;      // SOFR + 100 bps
export const OVERDRAFT_PENALTY = 1.00; // unsecured Fed overdraft = SRF + 100 bps
export const DAY_COUNT = 360;
export const FED = "FED";
export const EPS = 0.005;              // $5M — anything smaller is treated as zero
export const TICKS_PER_DAY = 78;       // 09:30–16:00 in 5-minute steps
export const FIRE_EQUITY_FLOOR = 5;    // equity below this at a close = fired
export const FIRE_CASH_FLOOR = -2;     // closing cash below this = fired

// ---------------------------------------------------------------- target reserve balance
// Risk-desk target set at the open of each day.
// Simplified educational formula (adjustable via game parameters):
//   target = kSticky * stickyDep + kVolatile * volatile + fixedCushion
// Higher weight on volatile (wholesale) funding reflects higher runoff risk.
// Defaults chosen so a typical mix (sticky ~90, volatile ~20) produces a target
// similar to the prior single-k formula (~12–13B).
export function calculateTargetReserveBalance(b, params = {}) {
  const kSticky   = typeof params.kSticky   === "number" ? params.kSticky   : 0.05;
  const kVolatile = typeof params.kVolatile === "number" ? params.kVolatile : 0.28;
  const cushion   = typeof params.fixedCushion === "number" ? params.fixedCushion : 1.5;
  const sticky = b.stickyDep || 0;
  const vol    = b.volatile  || 0;
  return r6(Math.max(0.5, kSticky * sticky + kVolatile * vol + cushion));
}


const num = (v, fallback) => (typeof v === "number" && isFinite(v) ? v : fallback);

// The bank's target for today: the one fixed in its reserve plan at the open
// (what the bonus is scored against), or a live calculation if it has no plan yet.
export function targetFor(s, stub) {
  const plan = s.reservePlans?.[stub];
  if (plan && typeof plan.target === "number") return plan.target;
  return s.banks[stub] ? calculateTargetReserveBalance(s.banks[stub], s.gameParams || {}) : 0;
}

// One bank's plan: the day's target and an assigned net cash flow that leaves
// the bank 0.5–3.0 below target (short) or above target (long) if it does nothing.
function makePlan(b, params, isShort, rnd, fromTick = 0) {
  const target = calculateTargetReserveBalance(b, params);
  const gap = 0.5 + rnd() * 2.5;
  const assignedNetCashFlow = r6((isShort ? target - gap : target + gap) - (b.cash || 0));
  return { target, assignedNetCashFlow, jumps: buildCashFlowWalk(assignedNetCashFlow, params, rnd, fromTick), tape: [] };
}

// Pre-computed random walk of jumps on ticks fromTick+1 … TICKS_PER_DAY that
// sums exactly to `net`. Clustering: early ticks lean to inflows, late ticks
// to outflows. A final "Close adjustment" jump absorbs any residual.
export function buildCashFlowWalk(net, params = {}, rnd = Math.random, fromTick = 0) {
  const volProb = num(params.volProb, 0.35);
  const volStep = num(params.volStep, 0.8);
  const jumps = [];
  let remaining = net;
  for (let t = fromTick + 1; t <= TICKS_PER_DAY; t++) {
    const progress = t / TICKS_PER_DAY;
    let bias = 0;
    if (params.clustering !== false) {
      if (progress < 0.3) bias = 0.4;
      else if (progress > 0.7) bias = -0.5;
    }
    const prob = volProb + bias * 0.2;
    if (rnd() < Math.max(0.05, Math.min(0.8, prob))) {
      const step = volStep * (0.6 + rnd() * 0.8);
      const noiseSign = rnd() < 0.5 ? -1 : 1;
      const drift = remaining > 0 ? 0.35 : -0.35;
      const amount = r6(noiseSign * step * 0.65 + drift * step * 0.55);
      jumps.push({ tick: t, amount, note: amount > 0 ? "Inflow" : "Outflow" });
      remaining = r6(remaining - amount);
    }
  }
  const residual = r6(net - jumps.reduce((a, j) => a + j.amount, 0));
  if (Math.abs(residual) > 0.001) {
    jumps.push({ tick: TICKS_PER_DAY, amount: residual, note: "Close adjustment" });
  }
  return jumps;
}

// Where the bank will finish vs target if it does nothing more today:
// cash now + plan jumps not yet applied − target. (Instructor view only.)
export function plannedGap(s, stub) {
  const b = s.banks[stub];
  if (!b) return 0;
  const pending = (s.reservePlans?.[stub]?.jumps || []).reduce((a, j) => a + (j.applied ? 0 : j.amount), 0);
  return r6((b.cash || 0) + pending - targetFor(s, stub));
}

// Generate the day's cash-flow plan for every bank. Exactly
// round(n × fractionShort) banks are assigned to the short cohort.
// Without force, existing plans are kept if every bank already has one;
// otherwise ALL plans are regenerated (only safe before the day's ticks run —
// for a bank that joins mid-day use ensureReservePlans).
export function generateReservePlans(s, rnd = Math.random, force = false) {
  const params = s.gameParams || {};
  const stubs = Object.keys(s.banks);
  if (!stubs.length) return;
  if (!force && s.reservePlans && stubs.every((stub) => Array.isArray(s.reservePlans[stub]?.jumps))) return;
  shuffleInPlace(stubs, rnd);
  const nShort = Math.round(stubs.length * num(params.fractionShort, 0.40));
  const shortSet = new Set(stubs.slice(0, nShort));
  const plans = {};
  for (const [stub, b] of Object.entries(s.banks)) plans[stub] = makePlan(b, params, shortSet.has(stub), rnd);
  s.reservePlans = plans;
}

// Give a plan to any bank that lacks one (a bank that joined mid-day),
// leaving every other plan untouched. The new walk only uses ticks after the
// current one, so its full net flow still lands before the close.
// Returns the stubs that received a plan.
export function ensureReservePlans(s, rnd = Math.random) {
  const params = s.gameParams || {};
  if (!s.reservePlans) s.reservePlans = {};
  const added = [];
  for (const [stub, b] of Object.entries(s.banks)) {
    if (Array.isArray(s.reservePlans[stub]?.jumps)) continue;
    const isShort = rnd() < num(params.fractionShort, 0.40);
    s.reservePlans[stub] = makePlan(b, params, isShort, rnd, Math.min(s.tick || 0, TICKS_PER_DAY - 1));
    added.push(stub);
  }
  return added;
}



export const TENORS = ["1M", "6M", "1Y", "2Y", "5Y", "10Y"];
export const TENOR_YEARS = { "1M": 1/12, "6M": 0.5, "1Y": 1, "2Y": 2, "5Y": 5, "10Y": 10 };
export const DEFAULT_CURVE = { "1M": 4.45, "6M": 4.50, "1Y": 4.55, "2Y": 4.60, "5Y": 4.70, "10Y": 4.85 };


const BS_FIELDS = Object.keys(STARTING_BS);

export const r2 = (x) => Math.round(x * 100) / 100;      // volumes, rates
export const r6 = (x) => Math.round(x * 1e6) / 1e6;      // balance-sheet values ($1k precision)

export const isExternal = (stub) => typeof stub === "string" && stub.startsWith("ext_");

// A fresh session. `curve` is the yield curve it starts on (the latest
// published Treasury curve when available, see latestPublishedCurve); banks
// buy their Treasuries at par on it, and day-to-day drift pulls back toward it.
export function newState(now = Date.now(), curve = DEFAULT_CURVE) {
  return {
    created: now,
    day: 1,
    phase: "trading",              // "trading" | "closed"
    rates: { srf: 4.50, iorb: 4.40 },
    banks: {}, orders: {}, trades: {}, history: {},
    timerEnd: null,                // epoch ms; host sets this to open a timed session
    timerStart: null,              // epoch ms when the current timed session started (or resumed)
    timerDurationMs: null,         // total real-time duration of the trading day in ms
    timerPaused: false,            // true while the countdown is paused
    timerRemainingMs: null,        // remaining ms while paused
    tick: 0,                       // number of 5-minute in-game ticks that have occurred (0 at 09:30)
    orderBookVisible: true,        // if false, students see only their own orders
    sofrHistory: [],               // [{day, sofr}] appended on each close
    curve: parYields(curve),
    baseCurve: parYields(curve),   // the starting curve; advanceDay's drift reverts toward it
    curveAsOf: null,               // "YYYY-MM-DD" of the published Treasury curve it started on (null = DEFAULT_CURVE)
    curveHistory: [],
    // Game parameters for the reserve-target / cash-flow system (instructor adjustable)
    gameParams: {
      kSticky: 0.05,
      kVolatile: 0.28,
      fixedCushion: 1.5,
      clustering: true,            // true = time-of-day clustered flows; false = uniform
      volStep: 0.8,               // typical jump size ($B)
      volProb: 0.35,              // probability a bank gets a flow on a given tick
      fractionShort: 0.40,         // fraction of banks that finish below target if idle
    },
    // Per-bank plans for the current trading day (generated when trading starts)
    // { [stub]: { target, assignedNetCashFlow, jumps: [{tick, amount, note}], tape: [] } }
    reservePlans: {},
    closedBy: null,                // "timer" | "manual" | null
    // Continuous mode (instructor-driven by default; continuous runs N sessions automatically)
    gameMode: "instructor-driven", // "instructor-driven" | "continuous"
    continuousTotalSessions: 5,
    continuousAfterHoursMs: 60 * 1000,
    continuousCurrentSession: 0,
    continuousActive: false,
    afterHoursStart: null,
    afterHoursEnd: null,
    afterHoursDurationMs: null,
    tradingDurationMs: null,       // remembered trading-day length for continuous loops
    winner: null,                  // { name, bonusYTD } set at end of continuous run
  };
}

// Uniform draw in [lo, hi). Callers round as needed.
function randBetween(rnd, lo, hi) {
  return lo + (hi - lo) * rnd();
}

// Build a starting balance sheet that still totals $120B of assets (and
// balances), but is not identical across banks. Cash is deliberately spread
// so some banks have surplus to lend and some have a funding need.
//
// Ranges are kept tight on purpose:
//   cash             4 to 12    (ample positive starting reserves; overridden in newBank)
//   treasuries      14 to 26    (base; residual is folded in later)
//   floatingAssets  12 to 26
//   volatile        12 to 28    (sticky deposits take the rest of the 110 of funding)
//   equity          fixed at 10
// Fixed loans have been removed. The residual that used to sit in fixedLoans
// is folded into Treasuries after newBank sets cash = target + cushion,
// so starting cash and the reserve-target path stay exactly as before.
export function randomStartingBS(rnd = Math.random) {
  const cash = r2(randBetween(rnd, 4, 12));   // temporary; newBank overrides
  const remaining = 120 - cash;
  let treasuries = r2(randBetween(rnd, 14, 26));
  let floatingAssets = r2(randBetween(rnd, 12, 26));
  // Residual that used to be fixedLoans is left for newBank to place into Treasuries
  // after the cash override, so we do not force a clamp here.
  const volatile = r2(randBetween(rnd, 12, 28));
  const stickyDep = r2(110 - volatile);
  const treasuryBook = defaultTreasuryBook(treasuries);
  return {
    floatingAssets, treasuries, cash, repoLent: 0,
    stickyDep, volatile, repoBorrowed: 0, equity: 10,
    unrealized: 0, pledged: 0,
    treasuryBook,
  };
}

// A new bank with a balanced ~$120B sheet, cash 0.5–2.0 above its target,
// and its Treasury book bought at par on today's `curve` (treasuryYield), so
// its Treasuries only gain or lose value when yields later move.
export function newBank(name, now = Date.now(), rnd = Math.random, params = {}, curve = DEFAULT_CURVE) {
  const bs = randomStartingBS(rnd);
  const target = calculateTargetReserveBalance(bs, params);
  const cushion = r2(0.5 + rnd() * 1.5);          // start 0.5–2.0 above target
  bs.cash = r6(target + cushion);
  // Fold the residual that used to be fixedLoans into Treasuries.
  // This keeps starting cash (and therefore reserve plans / starting surplus)
  // identical to the prior generation while preserving a balanced ~120B sheet.
  const currentAssets = (bs.floatingAssets || 0) + (bs.treasuries || 0) + bs.cash + (bs.repoLent || 0);
  const residual = r6(120 - currentAssets);
  if (residual > 0.001) {
    bs.treasuries = r6((bs.treasuries || 0) + residual);
    bs.treasuryBook = defaultTreasuryBook(bs.treasuries);
  }
  bs.treasuryYield = parYields(curve);
  return { name, created: now, ...bs };
}

// Firebase drops empty objects and null values, so anything read back from
// the database has to be filled in before the engine touches it.
export function normalize(raw) {
  const s = raw ? JSON.parse(JSON.stringify(raw)) : newState();
  s.day = s.day || 1;
  s.phase = s.phase || "trading";
  s.rates = { srf: 4.50, iorb: 4.40, ...(s.rates || {}) };
  for (const k of ["banks", "orders", "trades", "history"]) s[k] = s[k] || {};
  if (s.sofr === undefined) s.sofr = null;
  if (s.lastSofr === undefined) s.lastSofr = null;
  if (s.timerEnd === undefined) s.timerEnd = null;
  if (s.timerStart === undefined) s.timerStart = null;
  if (s.timerDurationMs === undefined) s.timerDurationMs = null;
  if (s.timerPaused === undefined) s.timerPaused = false;
  if (s.timerRemainingMs === undefined) s.timerRemainingMs = null;
  if (s.tick === undefined) s.tick = 0;
  if (s.orderBookVisible === undefined) s.orderBookVisible = true;
  if (!Array.isArray(s.sofrHistory)) s.sofrHistory = [];
  if (s.closedBy === undefined) s.closedBy = null;
  if (s.gameMode === undefined) s.gameMode = "instructor-driven";
  if (s.continuousTotalSessions === undefined) s.continuousTotalSessions = 5;
  if (s.continuousAfterHoursMs === undefined) s.continuousAfterHoursMs = 60 * 1000;
  if (s.continuousCurrentSession === undefined) s.continuousCurrentSession = 0;
  if (s.continuousActive === undefined) s.continuousActive = false;
  if (s.afterHoursStart === undefined) s.afterHoursStart = null;
  if (s.afterHoursEnd === undefined) s.afterHoursEnd = null;
  if (s.afterHoursDurationMs === undefined) s.afterHoursDurationMs = null;
  if (s.tradingDurationMs === undefined) s.tradingDurationMs = null;
  if (s.winner === undefined) s.winner = null;
  if (!s.gameParams || typeof s.gameParams !== "object") {
    s.gameParams = { kSticky: 0.05, kVolatile: 0.28, fixedCushion: 1.5, clustering: true, volStep: 0.8, volProb: 0.35, fractionShort: 0.40 };
  }
  if (!s.reservePlans || typeof s.reservePlans !== "object") s.reservePlans = {};
  if (!s.curve || typeof s.curve !== "object") s.curve = { ...DEFAULT_CURVE };
  for (const t of TENORS) if (typeof s.curve[t] !== "number") s.curve[t] = DEFAULT_CURVE[t];
  s.baseCurve = parYields(s.baseCurve);
  if (s.curveAsOf === undefined) s.curveAsOf = null;
  if (!Array.isArray(s.curveHistory)) s.curveHistory = [];
  for (const b of Object.values(s.banks)) {
    for (const f of BS_FIELDS) if (typeof b[f] !== "number" || isNaN(b[f])) b[f] = 0;
    // Fold any legacy fixedLoans residual into Treasuries so existing sessions stay balanced.
    if (typeof b.fixedLoans === "number" && b.fixedLoans > 0) {
      b.treasuries = r6((b.treasuries || 0) + b.fixedLoans);
      b.treasuryBook = defaultTreasuryBook(b.treasuries);
      delete b.fixedLoans;
    }
    if (!b.treasuryBook || typeof b.treasuryBook !== "object") b.treasuryBook = defaultTreasuryBook(b.treasuries || 0);
    for (const t of TENORS) if (typeof b.treasuryBook[t] !== "number") b.treasuryBook[t] = 0;
    // Banks created before treasuryYield existed: if the book has never been
    // marked (value still equals face), treat it as bought at par on today's
    // curve; if it was already marked under the old zero-coupon pricing, keep
    // zero coupons so its value does not jump.
    if (!b.treasuryYield || typeof b.treasuryYield !== "object") {
      const face = TENORS.reduce((a, t) => a + b.treasuryBook[t], 0);
      b.treasuryYield = Math.abs(face - b.treasuries) < 0.05
        ? parYields(s.curve)
        : Object.fromEntries(TENORS.map((t) => [t, 0]));
    }
    for (const t of TENORS) if (typeof b.treasuryYield[t] !== "number") b.treasuryYield[t] = s.curve[t];
  }
  for (const o of Object.values(s.orders)) {
    o.remaining = typeof o.remaining === "number" ? o.remaining : o.volume;
    o.ts = typeof o.ts === "number" ? o.ts : 0;
  }
  return s;
}

// Strip undefined so Firebase accepts the object.
export const clean = (s) => JSON.parse(JSON.stringify(s));

// Minimal Firebase multi-path update that turns `before` into `after`:
// { "banks/b1/cash": 3.2, "orders/x/status": "filled", "shock": null, … }.
// Recurses through plain objects (including new ones) down to the leaves that
// changed; arrays are compared and written whole; a removed key is written as
// null. It never writes a whole object or an empty object ({} at a path
// deletes it in Firebase), so a concurrent write by someone else to a sibling
// path (e.g. a student's new order) is never overwritten.
export function diffPatch(before, after, prefix = "", out = {}) {
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of keys) {
    const a = before?.[k], b = after?.[k];
    if (isObj(b) && (isObj(a) || a == null)) { diffPatch(isObj(a) ? a : {}, b, prefix + k + "/", out); continue; }
    const an = a === undefined ? null : a, bn = b === undefined ? null : b;
    if (JSON.stringify(an) !== JSON.stringify(bn)) out[prefix + k] = bn;
  }
  return out;
}

let idCounter = 0;
export function makeId(prefix = "t", now = Date.now()) {
  idCounter = (idCounter + 1) % 1296;
  return `${prefix}${now.toString(36)}${idCounter.toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 6)}`;
}

// ---------------------------------------------------------------- bank math

export function freeCollateral(b) { return r6(b.treasuries - b.pledged); }

export function totals(b) {
  const assets = b.floatingAssets + b.treasuries + b.cash + b.repoLent;
  const liabEq = b.stickyDep + b.volatile + b.repoBorrowed + b.equity + (b.unrealized || 0);
  return { assets: r6(assets), liabEq: r6(liabEq), balanced: Math.abs(assets - liabEq) < 1e-4 };
}

export function openOrders(s, stub) {
  return Object.entries(s.orders)
    .filter(([, o]) => o.stub === stub && o.status === "open" && o.day === s.day)
    .map(([id, o]) => ({ id, ...o }));
}

// How much more a bank can bid for / offer, after its resting orders.
export function capacity(s, stub, excludeId = null) {
  const b = s.banks[stub];
  if (!b) return { canBorrow: 0, canLend: 0 };
  const mine = openOrders(s, stub).filter((o) => o.id !== excludeId);
  const openBids = mine.filter((o) => o.side === "bid").reduce((a, o) => a + o.remaining, 0);
  const openOffers = mine.filter((o) => o.side === "offer").reduce((a, o) => a + o.remaining, 0);
  return {
    canBorrow: r2(Math.max(0, freeCollateral(b) - openBids)),
    canLend: r2(Math.max(0, b.cash - openOffers)),
  };
}

// Returns an error string, or null if the order is acceptable.
export function validateOrder(s, stub, side, rate, volume, excludeId = null) {
  if (s.phase !== "trading") return "The market is closed for today. Wait for the next day.";
  if (!s.banks[stub] && !isExternal(stub)) return "This bank no longer exists in the session.";
  if (s.banks[stub]?.fired) return "Your desk has been shut down (fired). Ask the instructor to reinstate you.";
  if (!dayRunning(s)) return "Pre-open: the market opens when the instructor starts the trading day.";
  if (side !== "bid" && side !== "offer") return "Unknown order side.";
  if (!isFinite(rate) || rate < 0 || rate > 25) return "Enter a rate between 0% and 25%.";
  if (!isFinite(volume) || volume < 0.01) return "Enter a volume of at least $0.01B.";
  if (volume > 200) return "Volume is too large.";
  if (isExternal(stub)) return null;
  const cap = capacity(s, stub, excludeId);
  if (side === "bid" && volume > cap.canBorrow + 1e-9) {
    return `You can only borrow up to $${cap.canBorrow.toFixed(2)}B: that is how many Treasuries you have left to pledge as collateral.`;
  }
  if (side === "offer" && volume > cap.canLend + 1e-9) {
    return `You can only lend up to $${cap.canLend.toFixed(2)}B: that is the cash you have left after your other offers.`;
  }
  return null;
}

// Soft warnings that teach the Fed corridor; the student may still proceed.
export function corridorWarning(s, side, rate) {
  const { srf, iorb } = s.rates;
  if (side === "bid" && rate > srf) {
    return `You are bidding ${rate.toFixed(2)}%, above the Fed's Standing Repo Facility rate (${srf.toFixed(2)}%). Any shortfall left at the close is funded at the SRF rate automatically, so this costs you more than the Fed would charge.`;
  }
  if (side === "offer" && rate < iorb) {
    return `You are offering ${rate.toFixed(2)}%, below Interest on Reserve Balances (${iorb.toFixed(2)}%). Cash you leave at the Fed earns IORB, so lending below it loses money.`;
  }
  return null;
}

export function orderName(s, o) {
  return o.name || s.banks[o.stub]?.name || o.stub;
}

// ---------------------------------------------------------------- matching

function cancelOrder(o, note) { o.status = "cancelled"; o.note = note; }

// Continuous double-auction matching (price-time priority). Runs only while
// the market is open (the day's clock has started; see dayRunning).
// Mutates s; returns the list of trades created.
export function matchOrders(s, now = Date.now(), idFn = makeId) {
  const fills = [];
  if (!dayRunning(s)) return fills;
  const open = Object.entries(s.orders)
    .filter(([, o]) => o.status === "open" && o.day === s.day && o.remaining > EPS);
  const bids = open.filter(([, o]) => o.side === "bid").sort((a, b) => b[1].rate - a[1].rate || a[1].ts - b[1].ts);
  const offers = open.filter(([, o]) => o.side === "offer").sort((a, b) => a[1].rate - b[1].rate || a[1].ts - b[1].ts);

  for (const [bidId, bid] of bids) {
    for (const [offerId, offer] of offers) {
      if (bid.status !== "open" || bid.remaining <= EPS) break;
      if (offer.status !== "open" || offer.remaining <= EPS) continue;
      if (offer.rate > bid.rate + 1e-9) break;          // offers are sorted cheapest first
      if (offer.stub === bid.stub) continue;            // no self-trades

      const lender = s.banks[offer.stub];
      const borrower = s.banks[bid.stub];
      if (!isExternal(offer.stub) && !lender) { cancelOrder(offer, "Bank removed"); continue; }
      if (!isExternal(bid.stub) && !borrower) { cancelOrder(bid, "Bank removed"); break; }
      if (lender?.fired) { cancelOrder(offer, "Cancelled: desk shut down"); continue; }
      if (borrower?.fired) { cancelOrder(bid, "Cancelled: desk shut down"); break; }

      const cashAvail = isExternal(offer.stub) ? Infinity : lender.cash;
      const collAvail = isExternal(bid.stub) ? Infinity : freeCollateral(borrower);
      if (cashAvail < 0.01) { cancelOrder(offer, "Cancelled: no cash left to lend"); continue; }
      if (collAvail < 0.01) { cancelOrder(bid, "Cancelled: no free Treasuries left to pledge"); break; }

      const volume = r2(Math.min(bid.remaining, offer.remaining, cashAvail, collAvail));
      if (volume < 0.01) continue;
      const resting = offer.ts <= bid.ts ? offer : bid;
      const rate = r2(resting.rate);

      if (lender) { lender.cash = r6(lender.cash - volume); lender.repoLent = r6(lender.repoLent + volume); }
      if (borrower) {
        borrower.cash = r6(borrower.cash + volume);
        borrower.repoBorrowed = r6(borrower.repoBorrowed + volume);
        borrower.pledged = r6(borrower.pledged + volume);
      }
      const trade = {
        day: s.day, kind: "private", ts: now, rate, volume,
        lender: offer.stub, lenderName: orderName(s, offer),
        borrower: bid.stub, borrowerName: orderName(s, bid),
        bidId, offerId,
      };
      s.trades[idFn("t", now)] = trade;
      fills.push(trade);

      bid.remaining = r2(bid.remaining - volume);
      offer.remaining = r2(offer.remaining - volume);
      bid.filled = r2((bid.filled || 0) + volume);
      offer.filled = r2((offer.filled || 0) + volume);
      if (bid.remaining <= EPS) { bid.remaining = 0; bid.status = "filled"; }
      if (offer.remaining <= EPS) { offer.remaining = 0; offer.status = "filled"; }
    }
  }
  return fills;
}

export function hasCross(s) {
  const open = Object.values(s.orders).filter((o) => o.status === "open" && o.day === s.day && o.remaining > EPS);
  const bids = open.filter((o) => o.side === "bid");
  const offers = open.filter((o) => o.side === "offer");
  return bids.some((b) => offers.some((o) => o.stub !== b.stub && o.rate <= b.rate + 1e-9));
}

// ---------------------------------------------------------------- SOFR & close

export function volumeWeightedMedian(trades) {
  const valid = trades.filter((t) => t.volume > 0 && isFinite(t.rate)).sort((a, b) => a.rate - b.rate);
  if (!valid.length) return null;
  const half = valid.reduce((a, t) => a + t.volume, 0) / 2;
  let cum = 0;
  for (const t of valid) { cum += t.volume; if (cum >= half - 1e-9) return t.rate; }
  return valid[valid.length - 1].rate;
}

export function tradesForDay(s, day = s.day) {
  return Object.entries(s.trades)
    .filter(([, t]) => t.day === day)
    .map(([id, t]) => ({ id, ...t }))
    .sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
}

// System-wide totals for the market-history table.
export function marketSnapshot(s) {
  const banks = Object.values(s.banks || {});
  const grossCash = r6(banks.reduce((a, b) => a + (b.cash || 0), 0));
  const pledged = r6(banks.reduce((a, b) => a + (b.pledged || 0), 0));
  const privateVol = r2(tradesForDay(s).filter((t) => t.kind === "private").reduce((a, t) => a + (t.volume || 0), 0));
  return { grossCash, pledged, available: r6(grossCash - pledged), volume: privateVol };
}


// ---------------------------------------------------------------- day bonus & zones
// Educational bonus: economic value created by the desk, reduced by risk breaches.
// Not a real-world compensation formula. Scored on the bank's own closing
// cash (b.closingCash, recorded by closeMarket BEFORE the Fed SRF/overdraft
// top-up), so a bank that finishes short really lands in the red zone.
// Mutates the bank: equity charge, redCount, fired, dayBonus, bonusYTD, zone.
export function calculateDayBonus(s, stub) {
  const b = s.banks[stub];
  if (!b) return { raw: 0, multiplier: 0, bonus: 0, zone: "unknown" };
  const plan = s.reservePlans?.[stub];
  const target = plan?.target || 0;
  const cash = typeof b.closingCash === "number" ? b.closingCash : (b.cash || 0);

  // Zone
  let zone = "green", multiplier = 1.0, equityCharge = 0;
  if (cash < 0) {
    zone = "red"; multiplier = 0;
  } else if (cash < 0.5 * target) {
    zone = "orange"; multiplier = 0.3; equityCharge = 0.15;
  } else if (cash < target) {
    zone = "yellow"; multiplier = 0.7; equityCharge = 0.05;
  }

  // Small comfort credit for finishing well above target (kept modest)
  let comfort = 0;
  if (cash > target * 1.5) comfort = r6(0.02 * (cash - target));

  // Repo spread income / cost from today's private trades
  let repoNet = 0;
  for (const t of tradesForDay(s)) {
    if (t.kind !== "private") continue;
    const interest = t.volume * t.rate / 100;
    if (t.lender === stub) repoNet += interest;
    if (t.borrower === stub) repoNet -= interest;
  }
  const iorb = (s.rates.iorb || 4.4) / 100;
  const iorbIncome = Math.max(0, cash) * iorb;

  const raw = r6(repoNet + iorbIncome + comfort - equityCharge);
  const bonus = r6(Math.max(0, raw) * multiplier);

  // Apply the equity charge immediately. It is paid out of reserves so the
  // balance sheet stays balanced (equity and cash both fall by the charge).
  if (equityCharge > 0) {
    b.equity = r6(b.equity - equityCharge);
    b.cash = r6(b.cash - equityCharge);
  }

  // Track total red days (not consecutive)
  if (zone === "red") b.redCount = (b.redCount || 0) + 1;

  // Firing check: any of cash < -2, two red days total, or equity < 5.
  // Unrealized Treasury gains/losses (b.unrealized) do not count.
  const fired = cash < FIRE_CASH_FLOOR || (b.redCount || 0) >= 2 || b.equity < FIRE_EQUITY_FLOOR;
  if (fired) b.fired = true;

  b.dayBonus = bonus;
  b.bonusYTD = r6((b.bonusYTD || 0) + bonus);
  b.zone = zone;

  return { raw, multiplier, bonus, zone, fired, comfort, equityCharge };
}

// Close the interbank market for the day:
//  1. expire every open order,
//  2. print SOFR = volume-weighted median of today's PRIVATE trades
//     (Fed operations are excluded, as with the real SOFR),
//  3. record each bank's closingCash, then fund any remaining shortfall at the
//     Fed SRF (secured by free Treasuries), anything beyond the collateral as an
//     unsecured overdraft at SRF + 100 bps,
//  4. record surplus cash as parked at the Fed earning IORB,
//  5. snapshot the market into sofrHistory and score every bank (calculateDayBonus).
// Idempotent: a second call on a closed day does nothing.
export function closeMarket(s, now = Date.now(), idFn = makeId) {
  if (s.phase === "closed") return { sofr: s.sofr, already: true };
  for (const o of Object.values(s.orders)) {
    if (o.status === "open") { o.status = "expired"; o.note = "Market closed"; }
  }
  const privateTrades = tradesForDay(s).filter((t) => t.kind === "private");
  s.sofr = volumeWeightedMedian(privateTrades);

  const { srf, iorb } = s.rates;
  let srfCount = 0, overdraftCount = 0, parkedCount = 0;
  for (const [stub, b] of Object.entries(s.banks)) {
    b.closingCash = r6(b.cash);      // the desk's own result, before the Fed tops it up
    if (b.cash < -EPS) {
      const need = r6(-b.cash);
      const secured = r2(Math.min(need, Math.max(0, freeCollateral(b))));
      if (secured >= 0.01) {
        b.cash = r6(b.cash + secured);
        b.repoBorrowed = r6(b.repoBorrowed + secured);
        b.pledged = r6(b.pledged + secured);
        s.trades[idFn("f", now)] = { day: s.day, kind: "srf", ts: now, rate: srf, volume: secured,
          lender: FED, lenderName: "Fed SRF", borrower: stub, borrowerName: b.name };
        srfCount++;
      }
      const rest = r6(-b.cash);
      if (rest > EPS) {
        b.cash = r6(b.cash + rest);
        b.repoBorrowed = r6(b.repoBorrowed + rest);
        s.trades[idFn("f", now)] = { day: s.day, kind: "overdraft", ts: now, rate: r2(srf + OVERDRAFT_PENALTY), volume: r2(rest),
          lender: FED, lenderName: "Fed overdraft", borrower: stub, borrowerName: b.name };
        overdraftCount++;
      }
    } else if (b.cash > EPS) {
      s.trades[idFn("f", now)] = { day: s.day, kind: "iorb", ts: now, rate: iorb, volume: r2(b.cash),
        lender: stub, lenderName: b.name, borrower: FED, borrowerName: "Fed (IORB)" };
      parkedCount++;
    }
  }
  s.phase = "closed";
  s.closedAt = now;
  clearTimer(s);                     // countdown is over
  if (!Array.isArray(s.sofrHistory)) s.sofrHistory = [];
  if (!s.sofrHistory.some((h) => h.day === s.day)) {
    const snap = marketSnapshot(s);
    s.sofrHistory.push({
      day: s.day,
      sofr: s.sofr,
      volume: snap.volume,
      grossCash: snap.grossCash,
      pledged: snap.pledged,
      available: snap.available,
    });
  }
  // Calculate bonuses and apply zone/firing logic
  for (const stub of Object.keys(s.banks)) {
    calculateDayBonus(s, stub);
  }
  return { sofr: s.sofr, privateCount: privateTrades.length, srfCount, overdraftCount, parkedCount };
}

// ---------------------------------------------------------------- end of day

// One night of interest for a bank, in $B, by line (already divided by
// DAY_COUNT). `flows` are the day's trades excluding IORB parking (private,
// SRF and overdraft); `sofrRef` resets the floating-rate book.
export function nightInterest(b, stub, flows, sofrRef, iorb) {
  const p = {
    floating: b.floatingAssets * (sofrRef + FLOAT_SPREAD) / 100,
    reserves: Math.max(0, b.cash) * iorb / 100,
    repoIncome: 0,
    deposits: -b.stickyDep * STICKY_DEP_RATE / 100,
    repoExpense: 0,
  };
  for (const t of flows) {
    const interest = t.volume * t.rate / 100;
    if (t.lender === stub) p.repoIncome += interest;
    if (t.borrower === stub) p.repoExpense -= interest;
  }
  for (const k of Object.keys(p)) p[k] = r6(p[k] / DAY_COUNT);
  return p;
}

// The day whose results the end-of-day report should show: today once the
// market has closed (closeMarket has logged it in sofrHistory), otherwise the
// day just advanced past (continuous mode closes and advances in one step).
export function finishedDay(s) {
  return (s.sofrHistory || []).some((h) => h.day === s.day) ? s.day : s.day - 1;
}

// Tonight's interest for one bank: the stored figure if the day has already
// been advanced, otherwise a projection with exactly advanceDay's math.
export function nightResult(s, stub, day = finishedDay(s)) {
  const b = s.banks[stub];
  if (!b) return null;
  if (s.history?.["d" + day] && b.pnl) return b.pnl;
  const flows = tradesForDay(s, day).filter((t) => t.kind !== "iorb");
  const sofrRef = s.sofr ?? s.lastSofr ?? s.rates.iorb;
  return nightInterest(b, stub, flows, sofrRef, s.rates.iorb);
}

// Accrue one night of interest, unwind every overnight repo, archive the day,
// drift the curve, open the next day and force-regenerate reserve plans.
export function advanceDay(s, now = Date.now(), idFn = makeId, rnd = Math.random) {
  if (s.phase !== "closed") closeMarket(s, now, idFn);
  const { iorb } = s.rates;
  const sofrRef = s.sofr ?? s.lastSofr ?? iorb;   // floating assets reset to SOFR + 100 bps
  const today = tradesForDay(s);
  const flows = today.filter((t) => t.kind !== "iorb");

  for (const [stub, b] of Object.entries(s.banks)) {
    const p = nightInterest(b, stub, flows, sofrRef, iorb);
    const net = r6(Object.values(p).reduce((a, x) => a + x, 0));
    b.equity = r6(b.equity + net);
    b.cash = r6(b.cash + net);
    b.dayPnL = net;
    b.pnl = p;
  }

  // Overnight repos mature: cash goes back to lenders, collateral is released.
  for (const t of flows) {
    const lender = s.banks[t.lender];
    const borrower = s.banks[t.borrower];
    if (lender) { lender.cash = r6(lender.cash + t.volume); lender.repoLent = r6(lender.repoLent - t.volume); }
    if (borrower) {
      borrower.cash = r6(borrower.cash - t.volume);
      borrower.repoBorrowed = r6(borrower.repoBorrowed - t.volume);
      if (t.kind !== "overdraft") borrower.pledged = r6(borrower.pledged - t.volume);
    }
  }
  for (const b of Object.values(s.banks)) {
    if (Math.abs(b.repoLent) < 1e-6) b.repoLent = 0;
    if (Math.abs(b.repoBorrowed) < 1e-6) b.repoBorrowed = 0;
    if (Math.abs(b.pledged) < 1e-6) b.pledged = 0;
  }

  const privateTrades = today.filter((t) => t.kind === "private");
  s.history["d" + s.day] = {
    day: s.day,
    sofr: s.sofr,
    floatRate: r2(sofrRef + FLOAT_SPREAD),
    volume: r2(privateTrades.reduce((a, t) => a + t.volume, 0)),
    trades: privateTrades.length,
    banks: Object.fromEntries(Object.entries(s.banks).map(([stub, b]) =>
      [stub, { name: b.name, equity: b.equity, dayPnL: b.dayPnL, cash: b.cash,
        dayBonus: b.dayBonus ?? 0, bonusYTD: b.bonusYTD ?? 0, zone: b.zone ?? null }])),
  };

  const prevSofr = s.lastSofr;          // SOFR of the previous day, before we overwrite it
  s.lastSofr = s.sofr ?? s.lastSofr ?? null;
  // Snapshot the curve that was in force for the day just finished.
  if (!Array.isArray(s.curveHistory)) s.curveHistory = [];
  if (!s.curveHistory.some((h) => h.day === s.day)) {
    s.curveHistory.push({ day: s.day, curve: { ...(s.curve || DEFAULT_CURVE) } });
  }

  // Small day-to-day curve evolution: the short end tracks the day-on-day
  // SOFR change, plus modest noise and a gentle pull back toward the curve the
  // session started on (s.baseCurve). Not a card-sized move. A day with no trades (no SOFR print) is
  // treated as an unchanged SOFR.
  const daySofr = s.sofr;
  const rawDelta = Number.isFinite(daySofr) && Number.isFinite(prevSofr) ? daySofr - prevSofr : 0;
  // Cap the daily SOFR move so one odd print cannot crash the short end.
  const dSofr = Math.max(-0.25, Math.min(0.25, rawDelta));
  const next = {};
  const weights = { "1M": 0.75, "6M": 0.45, "1Y": 0.25, "2Y": 0.12, "5Y": 0.05, "10Y": 0.02 };
  const FLOOR = 0.25; // US Treasury yields do not go meaningfully negative
  for (const t of TENORS) {
    const base = (s.curve && s.curve[t]) || DEFAULT_CURVE[t];
    const noise = (rnd() - 0.5) * 0.08; // roughly ±4 bps
    const meanRev = (s.baseCurve[t] - base) * 0.08;  // gentle pull toward the starting curve
    next[t] = r2(Math.max(FLOOR, base + dSofr * (weights[t] || 0) + noise + meanRev));
  }
  applyCurve(s, next);

  s.day += 1;
  s.sofr = null;
  s.phase = "trading";
  s.shock = null;
  clearTimer(s);
  s.closedBy = null;
  for (const [id, o] of Object.entries(s.orders)) if (o.day < s.day) delete s.orders[id];

  // Fresh assigned net cash flows and walks for the new day.
  // Resamples which banks will finish short if idle (~fractionShort).
  generateReservePlans(s, rnd, true);

  return { finishedDay: s.day - 1, sofrRef };
}

// ---------------------------------------------------------------- host loop: timer, ticks, day flow
//
// The host (instructor page) is the only writer of these transitions. Each
// function mutates s and is driven by the host's clock loop; `now` should be
// server-aligned time (serverNow() in overnight-db.js) so every client agrees.

export function clearTimer(s) {
  s.timerEnd = null;
  s.timerStart = null;
  s.timerDurationMs = null;
  s.timerPaused = false;
  s.timerRemainingMs = null;
  s.tick = 0;
}

// True while the day's clock is running or paused (ticks are being applied).
export const dayRunning = (s) => s.phase === "trading" && s.timerDurationMs != null;

// In-game tick (0…TICKS_PER_DAY) implied by the timer at time `now`.
export function tickAt(s, now) {
  if (s.phase !== "trading" || s.timerStart == null || !s.timerDurationMs || s.timerPaused) return s.tick || 0;
  const t = Math.floor((now - s.timerStart) / (s.timerDurationMs / TICKS_PER_DAY));
  return Math.max(0, Math.min(TICKS_PER_DAY, t));
}

// Advance s.tick to newTick and apply every reserve-plan jump whose tick is in
// (oldTick, newTick] (catch-up, so a throttled host never skips a flow). Each
// jump is applied once (j.applied) and logged on the plan's tape. A flow is a
// payment in or out: cash and volatile funding move together (as in
// shockBank), so the balance sheet stays balanced.
// Returns the number of jumps applied.
export function applyCashFlows(s, newTick, now = Date.now()) {
  const oldTick = s.tick || 0;
  s.tick = newTick;
  let applied = 0;
  for (const [stub, plan] of Object.entries(s.reservePlans || {})) {
    const b = s.banks[stub];
    if (!b || !Array.isArray(plan.jumps)) continue;
    for (const j of plan.jumps) {
      if (j.tick > oldTick && j.tick <= newTick && !j.applied) {
        b.cash = r6((b.cash || 0) + j.amount);
        b.volatile = r6((b.volatile || 0) + j.amount);
        j.applied = true;
        if (!Array.isArray(plan.tape)) plan.tape = [];
        plan.tape.push({ tick: j.tick, amount: j.amount, note: j.note, ts: now });
        applied++;
      }
    }
  }
  return applied;
}

// Start the day's clock (Start Trading). opts.continuous = { sessions, afterHoursMs }
// switches on continuous mode; otherwise the game is instructor-driven.
// Draws reserve plans for any bank that lacks one (see generateReservePlans).
export function startTradingDay(s, durationMs, now, opts = {}, rnd = Math.random) {
  if (s.phase !== "trading" || dayRunning(s)) return false;   // already started: use pause/resume
  s.tradingDurationMs = durationMs;
  s.timerStart = now;
  s.timerDurationMs = durationMs;
  s.timerEnd = now + durationMs;
  s.tick = 0;
  s.timerPaused = false;
  s.timerRemainingMs = null;
  if (opts.continuous) {
    s.gameMode = "continuous";
    s.continuousTotalSessions = Math.max(1, Math.round(opts.continuous.sessions) || 5);
    s.continuousAfterHoursMs = Math.max(1000, opts.continuous.afterHoursMs || 60 * 1000);
    s.continuousCurrentSession = 1;
    s.continuousActive = true;
    s.winner = null;
  } else {
    s.gameMode = "instructor-driven";
    s.continuousActive = false;
  }
  generateReservePlans(s, rnd);
  return true;
}

export function pauseTimer(s, now) {
  if (s.phase !== "trading" || !s.timerEnd || s.timerPaused) return false;
  s.timerRemainingMs = Math.max(0, s.timerEnd - now);
  s.timerPaused = true;
  s.timerEnd = null;
  return true;
}

export function resumeTimer(s, now) {
  if (s.phase !== "trading" || !s.timerPaused) return false;
  const remaining = s.timerRemainingMs || 0;
  s.timerEnd = now + remaining;
  s.timerStart = now - (s.timerDurationMs - remaining);
  s.timerPaused = false;
  s.timerRemainingMs = null;
  return true;
}

// Close the day: settle any crossed orders, then closeMarket.
// reason: "timer" | "manual".
export function closeDay(s, reason, now = Date.now(), idFn = makeId) {
  if (s.phase === "closed") return false;
  matchOrders(s, now, idFn);
  s.closedBy = reason;
  closeMarket(s, now, idFn);
  return true;
}

// Highest bonusYTD wins (null when there are no banks).
export function pickWinner(s) {
  let best = null;
  for (const b of Object.values(s.banks)) {
    const ytd = b.bonusYTD || 0;
    if (!best || ytd > best.bonusYTD) best = { name: b.name, bonusYTD: ytd };
  }
  return best;
}

// Continuous mode, timer expired: close, advance overnight, then either start
// the after-hours countdown or, after the last session, crown the winner.
// Returns "after-hours" | "finished".
export function finishContinuousDay(s, now, idFn = makeId, rnd = Math.random) {
  closeDay(s, "timer", now, idFn);
  advanceDay(s, now, idFn, rnd);
  s.phase = "closed";                 // hold the new day closed until after hours ends
  if ((s.continuousCurrentSession || 0) >= (s.continuousTotalSessions || 1)) {
    s.continuousActive = false;
    s.winner = pickWinner(s);
    s.afterHoursStart = s.afterHoursEnd = s.afterHoursDurationMs = null;
    return "finished";
  }
  s.afterHoursStart = now;
  s.afterHoursDurationMs = s.continuousAfterHoursMs;
  s.afterHoursEnd = now + s.continuousAfterHoursMs;
  return "after-hours";
}

// Continuous mode, after hours over: open the next session with the same
// trading-day length. (advanceDay already drew the new day's plans.)
export function startNextContinuousDay(s, now) {
  if (!s.continuousActive) return false;
  s.phase = "trading";
  s.afterHoursStart = s.afterHoursEnd = s.afterHoursDurationMs = null;
  const durationMs = s.tradingDurationMs || 5 * 60 * 1000;
  clearTimer(s);
  s.timerStart = now;
  s.timerDurationMs = durationMs;
  s.timerEnd = now + durationMs;
  s.continuousCurrentSession = (s.continuousCurrentSession || 1) + 1;
  return true;
}

// ---------------------------------------------------------------- situation cards
//
// Named scenarios for the instructor. Each card sets the corridor and
// assigns a non-uniform liquidity shock from a fixed pool so the
// distribution is simple and explainable.
//
// mode:
//   "shuffle"     — shuffle the pool and assign (most cards).
//   "byCashAsc"   — sort banks by cash ascending; lowest cash gets the
//                   first (usually most negative) pool value.
//   "bySizeDesc"  — sort banks by total assets descending, then by
//                   volatile funding; largest / more levered gets the
//                   first (usually most negative) pool value.
//
// Pool values are $ billions of volatile funding (and matching cash).
// Positive = inflow, negative = runoff.

export const SITUATION_CARDS = [
  {
    id: "pandemic",
    title: "Pandemic shock",
    story: "A sudden global health emergency freezes risk appetite. The Fed cuts the corridor hard to keep markets open. Wholesale funding runs off at most banks; a handful with strong deposit franchises see inflows.",
    rates: { iorb: 0.15, srf: 0.25 },
    field: "volatile",
    pool: [-10, -8, -7, -6, -5, -4, -3, -2, 2, 4],
    mode: "shuffle",
    curveShift: { "1M": -1.50, "6M": -1.25, "1Y": -1.00, "2Y": -0.75, "5Y": -0.50, "10Y": -0.40 },
    note: "Most banks lose volatile funding; a few gain. Fixed pool is shuffled and assigned. Yields fall sharply, front end most.",
  },
  {
    id: "inflation",
    title: "Hot inflation print",
    story: "A hotter-than-expected CPI print forces the Fed to hike. Funding tightens mildly to moderately, and the pressure falls hardest on banks that are already short cash.",
    rates: { iorb: 5.40, srf: 5.50 },
    field: "volatile",
    pool: [-6, -5, -4, -3, -2, -2, -1, 0, 1],
    mode: "byCashAsc",
    curveShift: { "1M": 0.25, "6M": 0.25, "1Y": 0.20, "2Y": 0.15, "5Y": 0.10, "10Y": 0.05 },
    note: "Mild-to-moderate tightening. Banks sorted by cash (lowest first) and given the more negative shocks from the pool. Curve steepens at the front.",
  },
  {
    id: "liqcrisis",
    title: "Liquidity crisis (2019-style)",
    story: "A sharp, concentrated liquidity squeeze hits a few banks hard while most feel only mild pressure. The corridor widens as the Fed emphasizes the standing repo facility as a backstop.",
    rates: { iorb: 4.40, srf: 5.00 },
    field: "volatile",
    pool: [-12, -9, -6, -2, -1, 0, 0, 1],
    mode: "shuffle",
    curveShift: { "1M": 0.40, "6M": 0.30, "1Y": 0.15, "2Y": 0.05, "5Y": 0.0, "10Y": -0.05 },
    note: "Sharp, concentrated outflows for some banks; mild for the rest. SRF is raised to emphasize the facility. Short-end yields rise.",
  },
  {
    id: "flight",
    title: "Flight to safety",
    story: "Risk aversion drives deposits and cash into the banking system. Most banks gain funding; a couple see modest outflows as counterparties rebalance.",
    rates: { iorb: 4.25, srf: 4.35 },
    field: "volatile",
    pool: [8, 6, 5, 4, 3, 2, -1, -2],
    mode: "shuffle",
    curveShift: { "1M": 0.0, "6M": -0.05, "1Y": -0.10, "2Y": -0.20, "5Y": -0.30, "10Y": -0.35 },
    note: "Most banks gain volatile funding; a couple see modest outflows. Longer yields fall on the flight to quality.",
  },
  {
    id: "quarterend",
    title: "Quarter-end turn",
    story: "Window-dressing and balance-sheet constraints create mild, fairly even funding pressure into the turn. Larger banks feel a slight extra squeeze.",
    rates: { iorb: 4.40, srf: 4.55 },
    field: "volatile",
    pool: [-4, -3, -3, -2, -2, -1, -1, 0],
    mode: "bySizeDesc",
    curveShift: { "1M": 0.15, "6M": 0.10, "1Y": 0.05, "2Y": 0.0, "5Y": 0.0, "10Y": 0.0 },
    note: "Mild, fairly even pressure. Banks sorted by total assets, then by volatile funding (more wholesale-funded first), and given the more negative shocks from the pool. Short-end yields rise into the turn.",
  },
];

function shuffleInPlace(arr, rnd) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
  }
  return arr;
}

// Take n values from a fixed pool. Repeats the pool if there are more banks
// than values, then shuffles so assignment is not tied to list order.
function drawFromPool(pool, n, rnd) {
  if (!pool || !pool.length || n <= 0) return [];
  const repeated = [];
  while (repeated.length < n) repeated.push(...pool);
  return shuffleInPlace(repeated.slice(0, Math.max(n, pool.length)), rnd).slice(0, n);
}

// Apply a situation card: set the corridor, assign a non-uniform liquidity
// shock via shockBank, and write the story into s.shock so every page can
// display it. Returns the per-bank summary.
export function applySituationCard(s, cardOrId, rnd = Math.random) {
  const card = typeof cardOrId === "string"
    ? SITUATION_CARDS.find((c) => c.id === cardOrId)
    : cardOrId;
  if (!card) throw new Error("Unknown situation card");

  if (card.rates && isFinite(card.rates.iorb) && isFinite(card.rates.srf)) {
    s.rates = { iorb: card.rates.iorb, srf: card.rates.srf };
  }

  // Optional yield-curve move (absolute curve or per-tenor shift in percent).
  if (card.curve) {
    applyCurve(s, card.curve);
  } else if (card.curveShift) {
    const shift = card.curveShift;
    const next = {};
    for (const t of TENORS) {
      const base = (s.curve && s.curve[t]) || DEFAULT_CURVE[t];
      const delta = typeof shift === "number" ? shift : (shift[t] || 0);
      next[t] = r2(Math.max(0.25, base + delta));
    }
    applyCurve(s, next);
  }

  const field = card.field || "volatile";
  const stubs = Object.keys(s.banks);
  let ordered = stubs.slice();

  if (card.mode === "byCashAsc") {
    ordered.sort((a, b) => (s.banks[a].cash || 0) - (s.banks[b].cash || 0));
  } else if (card.mode === "bySizeDesc") {
    // Largest assets first; when sizes match (common on day 1), more
    // wholesale-funded banks are treated as more levered and go first.
    ordered.sort((a, b) => {
      const ba = s.banks[b], aa = s.banks[a];
      const sizeDiff = totals(ba).assets - totals(aa).assets;
      if (Math.abs(sizeDiff) > 0.01) return sizeDiff;
      return (ba.volatile || 0) - (aa.volatile || 0);
    });
  } else {
    ordered = shuffleInPlace(ordered, rnd);
  }

  let amounts;
  if (card.mode === "byCashAsc" || card.mode === "bySizeDesc") {
    // Pool is ordered worst-to-best; assign in that order after the sort.
    const pool = card.pool || [];
    amounts = ordered.map((_, i) => pool[i % pool.length]);
  } else {
    amounts = drawFromPool(card.pool || [], ordered.length, rnd);
  }

  const summary = [];
  for (let i = 0; i < ordered.length; i++) {
    const stub = ordered[i];
    shockBank(s.banks[stub], field, amounts[i], s.curve);
    summary.push({ stub, name: s.banks[stub].name, amount: amounts[i] });
  }

  s.shock = {
    title: card.title,
    text: card.story,
    note: card.note || "",
    cardId: card.id,
    field,
    perBank: Object.fromEntries(summary.map((x) => [x.stub, x.amount])),
  };
  return summary;
}

// ---------------------------------------------------------------- shocks

// Re-draw every bank's cash so about `negShare` of them are short and the
// rest have surplus. The change is offset against volatile funding so the
// balance sheet stays balanced. Returns the number of banks now short cash.
export function rerollCash(s, rnd = Math.random, negShare = 0.4) {
  const stubs = Object.keys(s.banks);
  const nNeg = Math.round(stubs.length * negShare);
  const shuffled = shuffleInPlace(stubs.slice(), rnd);
  const neg = new Set(shuffled.slice(0, nNeg));
  for (const stub of stubs) {
    const b = s.banks[stub];
    const cash = neg.has(stub)
      ? r2(randBetween(rnd, -8, -0.5))
      : r2(randBetween(rnd, 0.5, 10));
    const delta = r6(cash - (b.cash || 0));
    b.cash = cash;
    b.volatile = r6((b.volatile || 0) + delta);
  }
  s.shock = {
    title: "Cash reshuffle",
    text: `${nNeg} of ${stubs.length} banks need cash; the rest have surplus.`,
    note: "Cash was redrawn. Volatile funding moved by the same amount so the sheet still balances.",
  };
  return nNeg;
}

// Subtract (or add) the same amount from every bank. Default is a 5B
// runoff of volatile funding — cash falls by the same amount.
export function systemicShock(s, amount = -5, field = "volatile") {
  const n = Object.keys(s.banks).length;
  for (const b of Object.values(s.banks)) shockBank(b, field, amount, s.curve);
  s.shock = {
    title: "Systemic Shock",
    text: `Every bank: ${amount > 0 ? "+" : ""}${amount}B ${field}`,
    note: "Volatile funding runoff. Cash falls by the same amount.",
  };
  return n;
}

// Move one balance-sheet line by `amount` and keep the sheet balanced:
//   "volatile"        wholesale funding flows in / runs off   ↔ cash
//   "stickyDep"       deposits in / out (e.g. tax payments)   ↔ cash
//   "equity"          capital raised / paid out               ↔ cash
//   "floatingAssets"  loans made / repaid                      ↔ cash
//   "treasuries"      bought / sold at today's prices (book
//                     re-bought at par on `curve`)              ↔ cash
//   "cash"            reserves funded / repaid in the
//                     wholesale market                         ↔ volatile
// Repo lines, pledged and unrealized are not here: the day's trades and
// marking to market settle them. Cards and shocks use "volatile".
export const EDITABLE_LINES = ["floatingAssets", "treasuries", "cash", "stickyDep", "volatile", "equity"];
export function shockBank(b, field, amount, curve = DEFAULT_CURVE) {
  const a = Number(amount) || 0;
  switch (field) {
    case "volatile": case "stickyDep": case "equity":
      b[field] = r6(b[field] + a); b.cash = r6(b.cash + a); break;
    case "floatingAssets":
      b.floatingAssets = r6(b.floatingAssets + a); b.cash = r6(b.cash - a); break;
    case "treasuries":
      setTreasuries(b, b.treasuries + a, curve); b.cash = r6(b.cash - a); break;
    case "cash":
      b.cash = r6(b.cash + a); b.volatile = r6(b.volatile + a); break;
    default:
      throw new Error("Unknown shock field " + field);
  }
}

// Instructor edit: set one line to `value`, offset as in shockBank so the
// sheet stays balanced. Cash and equity may be negative; other lines may not.
export function editBankLine(b, field, value, curve = DEFAULT_CURVE) {
  if (!EDITABLE_LINES.includes(field)) throw new Error(`${field} can't be edited (it is settled by trades or by marking to market).`);
  const v = Number(value);
  if (!Number.isFinite(v)) throw new Error("Enter a number.");
  if (v < 0 && field !== "cash" && field !== "equity") throw new Error("That line can't be negative.");
  shockBank(b, field, r6(v - (b[field] || 0)), curve);
}

// Reset the game to day 1: same banks with freshly drawn sheets, same host
// token, host lease and instructor game parameters. `start` = { date, curve }
// (from latestPublishedCurve) restarts on that curve; without it the game
// restarts on the curve the session started on.
export function newGame(s, now = Date.now(), rnd = Math.random, start = null) {
  const params = s.gameParams || {};
  const curve = start?.curve || s.baseCurve || DEFAULT_CURVE;
  const kept = {};
  for (const [stub, b] of Object.entries(s.banks || {})) {
    kept[stub] = newBank(b.name, now, rnd, params, curve);
  }
  const { hostToken, hostLease } = s;
  const curveAsOf = start ? start.date : (s.curveAsOf ?? null);
  const fresh = newState(now, curve);
  fresh.curveAsOf = curveAsOf;
  fresh.hostToken = hostToken;
  if (hostLease) fresh.hostLease = hostLease;   // the same tab keeps running the clock
  fresh.gameParams = { ...fresh.gameParams, ...params };
  fresh.banks = kept;
  for (const k of Object.keys(s)) delete s[k];
  Object.assign(s, fresh);
  return s;
}

// "Reset to Day 1": keep every bank's current balance sheet, but clear the
// day counter, book, tape, SOFR history, curve history, timers, shocks,
// continuous-mode progress and every bank's score/zone/firing record, and
// discard reserve plans so Start Trading draws fresh ones.
export function resetToDayOne(s) {
  Object.assign(s, {
    day: 1, phase: "trading", sofr: null, lastSofr: null,
    orders: {}, trades: {}, history: {}, sofrHistory: [], curveHistory: [],
    reservePlans: {}, shock: null, closedBy: null, winner: null,
    continuousActive: false, continuousCurrentSession: 0,
    afterHoursStart: null, afterHoursEnd: null, afterHoursDurationMs: null,
  });
  clearTimer(s);
  for (const b of Object.values(s.banks)) {
    for (const k of ["dayBonus", "bonusYTD", "zone", "redCount", "fired", "closingCash", "dayPnL", "pnl"]) delete b[k];
  }
  return s;
}

// Let a fired bank trade again. Clears the red-day count (otherwise the next
// close would fire it again) and, if equity is below the firing floor,
// recapitalizes it back to the floor with a matching cash injection (a capital
// raise), so the sheet stays balanced. Returns the capital injected in $B
// (0 if none), or null if there is no such bank.
export function reinstateBank(s, stub) {
  const b = s.banks[stub];
  if (!b) return null;
  b.fired = false;
  b.redCount = 0;
  const injection = r6(Math.max(0, FIRE_EQUITY_FLOOR - b.equity));
  if (injection > 0) {
    b.equity = r6(b.equity + injection);
    b.cash = r6(b.cash + injection);
  }
  return injection;
}

// ---------------------------------------------------------------- yield curve / Treasury book

// Split a face total into a simple default mix (mostly intermediate/long).
// Amounts are kept at r6 precision so the book sums exactly to `face`
// (a bank's Treasuries are worth exactly face on the day it buys them).
export function defaultTreasuryBook(face) {
  const f = r6(Math.max(0, face || 0));
  if (f < 0.01) return Object.fromEntries(TENORS.map((t) => [t, 0]));
  // Rough weights: light short end, bulk in 2Y/5Y/10Y.
  const weights = { "1M": 0.05, "6M": 0.05, "1Y": 0.10, "2Y": 0.25, "5Y": 0.30, "10Y": 0.25 };
  const book = {};
  let allocated = 0;
  for (const t of TENORS.slice(0, -1)) {
    book[t] = r6(f * weights[t]);
    allocated = r6(allocated + book[t]);
  }
  book["10Y"] = r6(f - allocated);
  return book;
}

// Price of a bullet bought at yield `couponPercent` (par when the yield is
// unchanged): face × ((1 + c) / (1 + y))^t. With c = 0 this is the plain zero
// price face / (1 + y)^t.
export function priceFromYield(face, yPercent, years, couponPercent = 0) {
  if (!face || years <= 0) return 0;
  const y = (yPercent || 0) / 100;
  const c = (couponPercent || 0) / 100;
  return r6(face * Math.pow((1 + c) / (1 + y), years));
}

// The site's nightly data job publishes the daily Treasury par yield curve to
// site/data/published/yield_curve.json as { dates: [...], columns: { m1: [...],
// m6, y1, y2, y5, y10, … } } (null = not published that day). Returns
// { date, curve } for the latest of the last 30 dates that has all six game
// tenors, or null.
export const PUBLISHED_TENOR_KEYS = { "1M": "m1", "6M": "m6", "1Y": "y1", "2Y": "y2", "5Y": "y5", "10Y": "y10" };
export function latestPublishedCurve(payload) {
  const dates = payload?.dates, cols = payload?.columns;
  if (!Array.isArray(dates) || !cols || typeof cols !== "object") return null;
  for (let i = dates.length - 1; i >= Math.max(0, dates.length - 30); i--) {
    const curve = {};
    for (const t of TENORS) curve[t] = cols[PUBLISHED_TENOR_KEYS[t]]?.[i];
    if (TENORS.every((t) => Number.isFinite(curve[t]))) return { date: String(dates[i]), curve };
  }
  return null;
}

// The per-tenor yields a book is bought at: a clean copy of `curve`.
export function parYields(curve = DEFAULT_CURVE) {
  return Object.fromEntries(TENORS.map((t) => [t, num(curve?.[t], DEFAULT_CURVE[t])]));
}

// Market value of a bank's Treasury book on `curve`.
export function bookValue(b, curve = DEFAULT_CURVE) {
  let v = 0;
  for (const t of TENORS) {
    v += priceFromYield(b.treasuryBook?.[t] || 0, num(curve?.[t], DEFAULT_CURVE[t]), TENOR_YEARS[t], b.treasuryYield?.[t] || 0);
  }
  return r6(v);
}

// Macaulay duration of a face-amount book (value-weighted average maturity).
export function duration(book, curve) {
  if (!book) return 0;
  let wSum = 0, dSum = 0;
  for (const t of TENORS) {
    const face = book[t] || 0;
    if (face <= 0) continue;
    const years = TENOR_YEARS[t];
    const px = priceFromYield(face, (curve && curve[t]) || DEFAULT_CURVE[t], years);
    wSum += px;
    dSum += px * years;
  }
  return wSum > 0 ? r2(dSum / wSum) : 0;
}

// Mark every bank's Treasury book to the current curve. Updates b.treasuries
// (market value) and books the change in b.unrealized so the sheet still
// balances. Face amounts (treasuryBook) and purchase yields stay unchanged.
// Free collateral uses the marked value immediately.
export function markToMarket(s) {
  const curve = s.curve || DEFAULT_CURVE;
  for (const b of Object.values(s.banks || {})) {
    if (!b.treasuryBook) b.treasuryBook = defaultTreasuryBook(b.treasuries || 0);
    if (!b.treasuryYield) b.treasuryYield = parYields(curve);
    const mtm = bookValue(b, curve);
    b.unrealized = r6((b.unrealized || 0) + mtm - (b.treasuries || 0));
    b.treasuries = mtm;
  }
  return s;
}

// Set a bank's Treasury holdings to `value` at today's prices (instructor
// edit, or a Treasury purchase/sale). The book is re-split with the default
// tenor mix and re-bought at par on `curve`; no unrealized gain or loss.
export function setTreasuries(b, value, curve = DEFAULT_CURVE) {
  b.treasuries = r6(Math.max(0, value));
  b.treasuryBook = defaultTreasuryBook(b.treasuries);
  b.treasuryYield = parYields(curve);
}

// Set a new curve and immediately mark all books.
export function applyCurve(s, newCurve) {
  s.curve = { ...DEFAULT_CURVE, ...(newCurve || {}) };
  for (const t of TENORS) {
    if (!isFinite(s.curve[t])) s.curve[t] = DEFAULT_CURVE[t];
  }
  markToMarket(s);
  return s;
}

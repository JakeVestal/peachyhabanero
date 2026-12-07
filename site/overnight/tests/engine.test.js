// Unit tests for the Overnight Clearing Desk engine.
// Run with: node --test site/overnight/tests/engine.test.js
// (from the repo root)

import { test } from "node:test";
import assert from "node:assert/strict";
import * as E from "../overnight-engine.js";

function almost(a, b, eps = 0.02) {
  return Math.abs(a - b) < eps;
}

test("newState includes default curve and empty history", () => {
  const s = E.newState();
  assert.equal(s.day, 1);
  assert.equal(s.phase, "trading");
  assert.deepEqual(s.curve, E.DEFAULT_CURVE);
  assert.deepEqual(s.curveHistory, []);
});

test("newBank creates a treasuryBook that sums to starting treasuries", () => {
  const b = E.newBank("Test Bank", Date.now(), () => 0.5);
  assert.ok(b.treasuryBook);
  const face = Object.values(b.treasuryBook).reduce((a, x) => a + x, 0);
  assert.ok(almost(face, b.treasuries, 0.05), `face ${face} vs treasuries ${b.treasuries}`);
});

test("applyCurve updates the curve and marks books", () => {
  const s = E.newState();
  const b = E.newBank("A", Date.now(), () => 0.4);
  s.banks.a = b;
  const before = b.treasuries;
  E.applyCurve(s, { "1M": 5.0, "6M": 5.1, "1Y": 5.2, "2Y": 5.3, "5Y": 5.5, "10Y": 5.7 });
  assert.equal(s.curve["10Y"], 5.7);
  // Higher yields should lower the market value of a positive book.
  assert.ok(b.treasuries < before, `expected mark-down, got ${b.treasuries} from ${before}`);
});

test("markToMarket leaves face amounts unchanged", () => {
  const s = E.newState();
  const b = E.newBank("B", Date.now(), () => 0.3);
  s.banks.b = b;
  const faceBefore = { ...b.treasuryBook };
  E.markToMarket(s);
  assert.deepEqual(b.treasuryBook, faceBefore);
});

test("advanceDay snapshots the current curve into history", () => {
  const s = E.newState();
  s.banks.a = E.newBank("A", Date.now(), () => 0.5);
  E.applyCurve(s, { "1M": 4.0, "6M": 4.1, "1Y": 4.2, "2Y": 4.3, "5Y": 4.4, "10Y": 4.5 });
  s.phase = "closed";
  s.sofr = 4.45;
  E.advanceDay(s);
  assert.equal(s.curveHistory.length, 1);
  assert.equal(s.curveHistory[0].day, 1);
  assert.equal(s.curveHistory[0].curve["10Y"], 4.5);
  assert.equal(s.day, 2);
});

test("newGame clears curve history and resets the curve", () => {
  const s = E.newState();
  s.banks.a = E.newBank("A", Date.now(), () => 0.5);
  s.curveHistory = [{ day: 1, curve: { ...E.DEFAULT_CURVE } }];
  s.curve = { "1M": 9, "6M": 9, "1Y": 9, "2Y": 9, "5Y": 9, "10Y": 9 };
  E.newGame(s);
  assert.deepEqual(s.curveHistory, []);
  assert.deepEqual(s.curve, E.DEFAULT_CURVE);
  assert.equal(s.day, 1);
});

test("applySituationCard applies a curveShift and marks books", () => {
  const s = E.newState();
  const b = E.newBank("C", Date.now(), () => 0.5);
  s.banks.c = b;
  const before = b.treasuries;
  E.applySituationCard(s, "liqcrisis", () => 0.5);
  // 2019-style card raises the short end.
  assert.ok(s.curve["1M"] > E.DEFAULT_CURVE["1M"]);
  // Book should have been re-marked.
  assert.notEqual(b.treasuries, before);
});

test("free collateral uses the marked treasuries value", () => {
  const s = E.newState();
  const b = E.newBank("D", Date.now(), () => 0.5);
  s.banks.d = b;
  b.pledged = 2;
  const freeBefore = E.freeCollateral(b);
  E.applyCurve(s, { "1M": 8, "6M": 8, "1Y": 8, "2Y": 8, "5Y": 8, "10Y": 8 });
  const freeAfter = E.freeCollateral(b);
  assert.ok(freeAfter < freeBefore, "higher yields should reduce free collateral");
});

test("basic matching still works after curve changes", () => {
  const s = E.newState();
  s.banks.lend = E.newBank("Lender", Date.now(), () => 0.8);
  s.banks.borr = E.newBank("Borrower", Date.now(), () => 0.2);
  s.banks.lend.cash = 10;
  s.banks.borr.treasuries = 10;
  s.banks.borr.treasuryBook = E.defaultTreasuryBook(10);
  E.markToMarket(s);
  // Simple cross — bid is resting (ts 1), so trade prints at the bid rate
  s.orders.b1 = { stub: "borr", side: "bid", rate: 4.50, volume: 1, remaining: 1, status: "open", day: 1, ts: 1 };
  s.orders.o1 = { stub: "lend", side: "offer", rate: 4.40, volume: 1, remaining: 1, status: "open", day: 1, ts: 2 };
  E.startTradingDay(s, 60000, 0, {}, () => 0.5);          // the market opens with the day's clock
  const fills = E.matchOrders(s);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].rate, 4.50); // bid was resting (earlier ts)
  assert.equal(fills[0].volume, 1);
});

test("closeMarket still produces SOFR and does not touch the curve", () => {
  const s = E.newState();
  s.banks.a = E.newBank("A", Date.now(), () => 0.5);
  const curveBefore = { ...s.curve };
  // One private trade so SOFR is defined
  s.trades.t1 = { day: 1, kind: "private", ts: 1, rate: 4.45, volume: 2,
    lender: "a", lenderName: "A", borrower: "a", borrowerName: "A" };
  const res = E.closeMarket(s);
  assert.equal(res.sofr, 4.45);
  assert.deepEqual(s.curve, curveBefore);
  assert.equal(s.phase, "closed");
});

test("duration is positive for a normal book", () => {
  const book = E.defaultTreasuryBook(20);
  const d = E.duration(book, E.DEFAULT_CURVE);
  assert.ok(d > 0 && d < 10, `duration ${d}`);
});


test("calculateTargetReserveBalance uses kSticky, kVolatile and cushion", () => {
  const b = { stickyDep: 80, volatile: 20 };
  const t = E.calculateTargetReserveBalance(b, { kSticky: 0.05, kVolatile: 0.25, fixedCushion: 2 });
  // 0.05*80 + 0.25*20 + 2 = 4 + 5 + 2 = 11
  assert.ok(almost(t, 11, 0.01), `expected ~11, got ${t}`);
});

test("calculateTargetReserveBalance applies minimum floor", () => {
  const b = { stickyDep: 1, volatile: 1 };
  const t = E.calculateTargetReserveBalance(b, { kSticky: 0.01, kVolatile: 0.01, fixedCushion: 0 });
  assert.ok(t >= 0.5, `floor not applied, got ${t}`);
});

test("generateReservePlans assigns net flows and jumps sum to assignedNetCashFlow", () => {
  const s = E.newState();
  s.banks.a = E.newBank("A", Date.now(), () => 0.4);
  s.banks.b = E.newBank("B", Date.now(), () => 0.6);
  let seed = 0.1;
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  E.generateReservePlans(s, rnd);
  assert.ok(s.reservePlans.a && s.reservePlans.b, "plans missing");
  for (const [stub, plan] of Object.entries(s.reservePlans)) {
    const netJumps = plan.jumps.reduce((a, j) => a + j.amount, 0);
    assert.ok(almost(netJumps, plan.assignedNetCashFlow, 0.15),
      `${stub}: jumps sum ${netJumps} vs assigned ${plan.assignedNetCashFlow}`);
    assert.ok(plan.target > 0, "target should be positive");
    // Starting cash should be above target
    assert.ok(s.banks[stub].cash >= plan.target - 0.1, "should start near or above target");
  }
});

test("normalize supplies default gameParams and reservePlans", () => {
  const raw = { day: 2, banks: {} };
  const s = E.normalize(raw);
  assert.ok(s.gameParams);
  assert.equal(s.gameParams.kSticky, 0.05);
  assert.equal(s.gameParams.kVolatile, 0.28);
  assert.equal(s.gameParams.fixedCushion, 1.5);
  assert.equal(s.gameParams.fractionShort, 0.40);
  assert.deepEqual(s.reservePlans, {});
  // Continuous-mode defaults are also filled in
  assert.equal(s.gameMode, "instructor-driven");
  assert.equal(s.continuousActive, false);
  assert.equal(s.continuousTotalSessions, 5);
  assert.equal(s.winner, null);
});

test("newState includes continuous-mode fields with defaults", () => {
  const s = E.newState();
  assert.equal(s.gameMode, "instructor-driven");
  assert.equal(s.continuousActive, false);
  assert.equal(s.continuousTotalSessions, 5);
  assert.equal(s.continuousAfterHoursMs, 60 * 1000);
  assert.equal(s.continuousCurrentSession, 0);
  assert.equal(s.afterHoursEnd, null);
  assert.equal(s.winner, null);
});


test("advanceDay force-regenerates reserve plans", () => {
  const s = E.newState();
  s.banks.a = E.newBank("A", Date.now(), () => 0.4);
  s.banks.b = E.newBank("B", Date.now(), () => 0.6);
  let seed = 0.2;
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  E.generateReservePlans(s, rnd);
  // Mark one jump as applied so we can verify the old plan is discarded
  const stub = Object.keys(s.reservePlans)[0];
  if (s.reservePlans[stub].jumps.length) {
    s.reservePlans[stub].jumps[0].applied = true;
  }
  // Close so advanceDay can proceed
  s.phase = "closed";
  s.sofr = 4.45;
  E.advanceDay(s);
  assert.equal(s.day, 2);
  assert.ok(s.reservePlans.a && s.reservePlans.b, "plans should exist after advance");
  for (const [id, plan] of Object.entries(s.reservePlans)) {
    // No leftover applied flags from the previous day
    assert.ok(!plan.jumps.some(j => j.applied), `${id} still has applied flags`);
    const netJumps = plan.jumps.reduce((a, j) => a + j.amount, 0);
    assert.ok(almost(netJumps, plan.assignedNetCashFlow, 0.15),
      `${id}: jumps sum ${netJumps} vs assigned ${plan.assignedNetCashFlow}`);
  }
});

test("newBank has no fixedLoans and still balances near 120", () => {
  const b = E.newBank("NoFixed", Date.now(), () => 0.5);
  assert.ok(b.fixedLoans === undefined || b.fixedLoans === 0, "fixedLoans should be absent");
  const t = E.totals(b);
  assert.ok(t.balanced, "sheet should balance");
  assert.ok(almost(t.assets, 120, 1.0), `assets ${t.assets} should be near 120`);
  // Cash is still set above target
  const target = E.calculateTargetReserveBalance(b);
  assert.ok(b.cash >= target - 0.1, "cash should start at or above target");
});

// ---------------------------------------------------------------- audit fixes (2026-12)

const seeded = (seed = 0.3) => () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
const balanced = (b) => E.totals(b).balanced;

function twoBankSession() {
  const s = E.newState();
  s.banks.a = E.newBank("A", 1, seeded(0.1));
  s.banks.b = E.newBank("B", 1, seeded(0.7));
  E.generateReservePlans(s, seeded(0.5));
  return s;
}

test("a bank that closes with negative cash lands in the red zone and gets a red day", () => {
  const s = twoBankSession();
  s.banks.a.cash = -1;
  E.closeMarket(s);
  const a = s.banks.a;
  assert.equal(a.closingCash, -1);
  assert.equal(a.zone, "red");
  assert.equal(a.redCount, 1);
  assert.ok(!a.fired, "one red day above -2 is a warning, not a firing");
  assert.ok(almost(a.cash, 0, 1e-6), "the Fed still tops the bank up to zero");
});

test("closing cash below -2 fires the bank; a second red day fires it too", () => {
  const s = twoBankSession();
  s.banks.a.cash = -3;
  s.banks.b.cash = -0.5;
  s.banks.b.redCount = 1;
  E.closeMarket(s);
  assert.equal(s.banks.a.fired, true);
  assert.equal(s.banks.b.fired, true);
});

test("zone equity charges keep the balance sheet balanced", () => {
  const s = twoBankSession();
  const a = s.banks.a;
  a.cash = E.targetFor(s, "a") * 0.3;           // orange
  a.volatile = E.r6(a.volatile - (E.totals(a).liabEq - E.totals(a).assets));   // rebalance after the edit
  assert.ok(balanced(a));
  E.closeMarket(s);
  assert.equal(a.zone, "orange");
  assert.ok(balanced(a), JSON.stringify(E.totals(a)));
});

test("a fired bank cannot post orders and its resting orders do not fill", () => {
  const s = twoBankSession();
  E.startTradingDay(s, 60000, 0, {}, seeded());
  s.banks.a.fired = true;
  assert.match(E.validateOrder(s, "a", "bid", 4.5, 1), /fired/);
  s.orders.x = { stub: "a", side: "bid", rate: 4.5, volume: 1, remaining: 1, status: "open", day: 1, ts: 1 };
  s.orders.y = { stub: "b", side: "offer", rate: 4.4, volume: 1, remaining: 1, status: "open", day: 1, ts: 2 };
  assert.equal(E.matchOrders(s).length, 0);
  assert.equal(s.orders.x.status, "cancelled");
  assert.equal(s.orders.y.status, "open");
});

test("reinstateBank lets the bank trade again and clears its red days", () => {
  const s = twoBankSession();
  E.startTradingDay(s, 60000, 0, {}, seeded());
  Object.assign(s.banks.a, { fired: true, redCount: 2 });
  const equity = s.banks.a.equity;
  assert.equal(E.reinstateBank(s, "a"), 0);                  // equity was fine: no capital injected
  assert.equal(s.banks.a.equity, equity);
  assert.equal(s.banks.a.fired, false);
  assert.equal(s.banks.a.redCount, 0);
  assert.equal(E.validateOrder(s, "a", "bid", 4.5, 1), null);
  assert.equal(E.reinstateBank(s, "nobody"), null);
});

test("reinstateBank recapitalizes equity below the floor and keeps the sheet balanced", () => {
  const s = twoBankSession();
  const b = s.banks.a;
  b.equity = 4.2; b.cash = E.r6(b.cash - 5.8);                   // lost 5.8 of equity and cash
  b.fired = true;
  const cash = b.cash;
  assert.equal(E.reinstateBank(s, "a"), 0.8);
  assert.equal(b.equity, E.FIRE_EQUITY_FLOOR);
  assert.equal(b.cash, E.r6(cash + 0.8));
  assert.ok(balanced(b));
  // A green close does not fire it again.
  E.startTradingDay(s, 60000, 0, {}, seeded());
  b.cash = E.r6(E.targetFor(s, "a") + 1);
  s.reservePlans.a.jumps = [];
  E.closeMarket(s, 1);
  assert.equal(b.fired, false);
});

test("no orders are accepted and nothing matches before Start Trading", () => {
  const s = twoBankSession();                                // day advanced / created, clock not started
  assert.match(E.validateOrder(s, "a", "bid", 4.5, 1), /Pre-open/);
  s.orders.x = { stub: "a", side: "bid", rate: 4.5, volume: 1, remaining: 1, status: "open", day: 1, ts: 1 };
  s.orders.y = { stub: "b", side: "offer", rate: 4.4, volume: 1, remaining: 1, status: "open", day: 1, ts: 2 };
  assert.equal(E.matchOrders(s).length, 0);
  E.startTradingDay(s, 60000, 0, {}, seeded());
  assert.equal(E.validateOrder(s, "a", "bid", 4.5, 1), null);
  assert.equal(E.matchOrders(s).length, 1);
  E.pauseTimer(s, 10);                                        // paused is still open
  assert.equal(E.validateOrder(s, "a", "bid", 4.5, 1), null);
});

test("Treasuries do not move at the day-end when yields do not move", () => {
  const s = twoBankSession();
  const before = s.banks.a.treasuries;
  E.applyCurve(s, s.curve);
  assert.equal(s.banks.a.treasuries, before);
  assert.equal(s.banks.a.unrealized, 0);
});

test("curve moves are booked to the unrealized line and the sheet stays balanced", () => {
  const s = twoBankSession();
  const a = s.banks.a, eq = a.equity, before = a.treasuries;
  E.applyCurve(s, Object.fromEntries(E.TENORS.map((t) => [t, s.curve[t] + 1])));   // +100bp
  assert.ok(a.treasuries < before);
  assert.ok(almost(a.unrealized, a.treasuries - before, 1e-6));
  assert.equal(a.equity, eq, "equity (the firing line) is untouched");
  assert.ok(balanced(a));
  E.applyCurve(s, Object.fromEntries(E.TENORS.map((t) => [t, s.curve[t] - 1])));   // and back
  assert.ok(almost(a.treasuries, before, 1e-4));
  assert.ok(almost(a.unrealized, 0, 1e-4));
});

test("a full day cycle keeps every balance sheet balanced", () => {
  const s = twoBankSession();
  s.orders.x = { stub: "a", side: "bid", rate: 4.45, volume: 2, remaining: 2, status: "open", day: 1, ts: 1 };
  s.orders.y = { stub: "b", side: "offer", rate: 4.42, volume: 2, remaining: 2, status: "open", day: 1, ts: 2 };
  E.matchOrders(s);
  E.applySituationCard(s, "inflation", seeded());
  E.closeMarket(s);
  E.advanceDay(s, 2, undefined, seeded());
  for (const b of Object.values(s.banks)) assert.ok(balanced(b), JSON.stringify(E.totals(b)));
});

test("normalize keeps legacy banks' Treasury values continuous", () => {
  const s = E.newState();
  const unmarked = E.newBank("U", 1, seeded());
  delete unmarked.treasuryYield;                          // created before treasuryYield existed
  const marked = E.newBank("M", 1, seeded(0.9));
  delete marked.treasuryYield;
  marked.treasuries = E.r6(Object.values(marked.treasuryBook).reduce((a, f, i) =>
    a + E.priceFromYield(f, E.DEFAULT_CURVE[E.TENORS[i]], E.TENOR_YEARS[E.TENORS[i]]), 0));   // old zero-coupon mark
  s.banks = { u: unmarked, m: marked };
  const n = E.normalize(s);
  for (const id of ["u", "m"]) {
    const v = n.banks[id].treasuries;
    E.markToMarket(n);
    assert.ok(almost(n.banks[id].treasuries, v, 1e-4), `${id}: ${v} -> ${n.banks[id].treasuries}`);
  }
});

test("advanceDay moves the short end with the day-on-day SOFR change", () => {
  const s = twoBankSession();
  s.lastSofr = 4.40; s.sofr = 5.40; s.phase = "closed";
  const before = s.curve["1M"];
  E.advanceDay(s, 2, undefined, () => 0.5);                // rnd 0.5 = no noise
  const expected = E.r2(before + 0.25 * 0.75 + (s.baseCurve["1M"] - before) * 0.08);
  assert.equal(s.curve["1M"], expected);
});

test("a day with no trades does not drag the short end down", () => {
  const s = twoBankSession();
  s.lastSofr = 4.40; s.sofr = null; s.phase = "closed";
  const before = s.curve["1M"];
  E.advanceDay(s, 2, undefined, () => 0.5);
  assert.equal(s.curve["1M"], E.r2(before + (s.baseCurve["1M"] - before) * 0.08));
});

test("history records each bank's bonus so the YTD chart survives a reload", () => {
  const s = twoBankSession();
  E.closeMarket(s);
  E.advanceDay(s, 2, undefined, seeded());
  assert.equal(s.history.d1.banks.a.bonusYTD, s.banks.a.bonusYTD);
});

test("newGame redraws balanced sheets and keeps the instructor's parameters", () => {
  const s = twoBankSession();
  s.gameParams.kVolatile = 0.4;
  s.hostToken = "tok";
  s.hostLease = { id: "tab1", ts: 4 };
  E.newGame(s, 5, seeded());
  assert.equal(s.gameParams.kVolatile, 0.4);
  assert.equal(s.hostToken, "tok");
  assert.deepEqual(s.hostLease, { id: "tab1", ts: 4 });
  for (const b of Object.values(s.banks)) assert.ok(balanced(b) && almost(E.totals(b).assets, 120, 0.01));
});

test("resetToDayOne clears plans and scores but keeps balance sheets", () => {
  const s = twoBankSession();
  s.reservePlans.a.jumps.forEach((j) => { j.applied = true; });
  Object.assign(s.banks.a, { bonusYTD: 1, redCount: 1, fired: true, zone: "red" });
  s.day = 4; s.curveHistory = [{ day: 1, curve: s.curve }];
  const cash = s.banks.a.cash;
  E.resetToDayOne(s);
  assert.equal(s.day, 1);
  assert.deepEqual(s.reservePlans, {});
  assert.deepEqual(s.curveHistory, []);
  assert.equal(s.banks.a.cash, cash);
  assert.equal(s.banks.a.bonusYTD, undefined);
  assert.equal(s.banks.a.fired, undefined);
  E.startTradingDay(s, 60000, 0, {}, seeded());
  assert.ok(!s.reservePlans.a.jumps.some((j) => j.applied), "fresh plans after Start Trading");
});

test("shockBank on Treasuries keeps the sheet balanced and survives a re-mark", () => {
  const s = twoBankSession();
  const a = s.banks.a;
  E.shockBank(a, "treasuries", 2, s.curve);
  assert.ok(balanced(a));
  const v = a.treasuries;
  E.markToMarket(s);
  assert.ok(almost(a.treasuries, v, 1e-6));
});

test("diffPatch writes only changed leaves, deletes with null, and reproduces the target", () => {
  const before = { a: 1, banks: { x: { cash: 1, eq: 2 }, y: { cash: 3 } }, list: [1, 2], gone: 5 };
  const after = { a: 1, banks: { x: { cash: 9, eq: 2 }, z: { cash: 4 } }, list: [1, 2, 3], added: { k: 1 } };
  const patch = E.diffPatch(before, after);
  assert.deepEqual(patch, { "banks/x/cash": 9, "banks/y": null, "banks/z/cash": 4, list: [1, 2, 3], gone: null, "added/k": 1 });
  // An empty collection on either side never becomes a write ({} would delete it).
  assert.deepEqual(E.diffPatch({}, { orders: {}, banks: { a: {} } }), {});
  // Apply like Firebase would and compare.
  const out = JSON.parse(JSON.stringify(before));
  for (const [path, v] of Object.entries(patch)) {
    const keys = path.split("/"), last = keys.pop();
    const parent = keys.reduce((o, k) => (o[k] ??= {}), out);
    if (v === null) delete parent[last]; else parent[last] = v;
  }
  assert.deepEqual(out, after);
});

test("tickAt follows the timer; applyCashFlows catches up and applies each jump once", () => {
  const s = twoBankSession();
  E.startTradingDay(s, 78000, 0, {}, seeded());             // 1 tick per second
  assert.equal(E.tickAt(s, 10500), 10);
  assert.equal(E.tickAt(s, 999999), E.TICKS_PER_DAY);
  const plan = s.reservePlans.a, cash0 = s.banks.a.cash;
  const due = plan.jumps.filter((j) => j.tick <= 10).reduce((x, j) => x + j.amount, 0);
  E.applyCashFlows(s, 10, 10500);
  assert.ok(almost(s.banks.a.cash, cash0 + due, 1e-6));
  E.applyCashFlows(s, 10, 10600);                           // same tick again: nothing more
  assert.ok(almost(s.banks.a.cash, cash0 + due, 1e-6));
  E.applyCashFlows(s, E.TICKS_PER_DAY, 99999);
  assert.ok(almost(s.banks.a.cash, cash0 + plan.assignedNetCashFlow, 1e-4), "whole day's flow lands by the close");
  assert.ok(balanced(s.banks.a), "each flow moves volatile funding with cash");
  assert.equal(plan.tape.length, plan.jumps.length);
});

test("ensureReservePlans gives a late joiner a plan for the rest of the day only", () => {
  const s = twoBankSession();
  const planA = s.reservePlans.a;
  s.tick = 40;
  s.banks.late = E.newBank("Late", 1, seeded(0.2));
  assert.deepEqual(E.ensureReservePlans(s, seeded()), ["late"]);
  assert.equal(s.reservePlans.a, planA, "existing plans untouched");
  const p = s.reservePlans.late;
  assert.ok(p.jumps.every((j) => j.tick > 40));
  assert.ok(almost(p.jumps.reduce((x, j) => x + j.amount, 0), p.assignedNetCashFlow, 1e-4));
});

test("startTradingDay does not restart a running clock", () => {
  const s = twoBankSession();
  assert.equal(E.startTradingDay(s, 60000, 100, {}, seeded()), true);
  assert.equal(E.startTradingDay(s, 60000, 5000, {}, seeded()), false);
  assert.equal(s.timerStart, 100);
});

test("pause and resume keep the elapsed time", () => {
  const s = twoBankSession();
  E.startTradingDay(s, 78000, 0, {}, seeded());
  E.pauseTimer(s, 20000);
  assert.equal(E.tickAt(s, 50000), s.tick);
  E.resumeTimer(s, 50000);
  assert.equal(E.tickAt(s, 50000), 20);
});

test("continuous mode: after-hours between sessions, then a winner", () => {
  const s = twoBankSession();
  E.startTradingDay(s, 60000, 0, { continuous: { sessions: 2, afterHoursMs: 5000 } }, seeded());
  assert.equal(E.finishContinuousDay(s, 60000, undefined, seeded()), "after-hours");
  assert.equal(s.phase, "closed");
  assert.equal(s.day, 2);
  assert.equal(s.afterHoursEnd, 65000);
  assert.equal(E.finishedDay(s), 1, "report shows the day just finished");
  E.startNextContinuousDay(s, 65000);
  assert.equal(s.phase, "trading");
  assert.equal(s.continuousCurrentSession, 2);
  assert.equal(E.finishContinuousDay(s, 125000, undefined, seeded()), "finished");
  assert.equal(s.continuousActive, false);
  assert.ok(s.winner && typeof s.winner.name === "string");
});

test("finishedDay is today after a manual close (not the previous day)", () => {
  const s = twoBankSession();
  E.closeMarket(s);
  E.advanceDay(s, 1, undefined, seeded());
  E.closeDay(s, "manual", 2);
  assert.equal(s.day, 2);
  assert.equal(E.finishedDay(s), 2);
});

test("nightResult's projection equals what advanceDay then books", () => {
  const s = twoBankSession();
  s.orders.x = { stub: "a", side: "bid", rate: 4.45, volume: 2, remaining: 2, status: "open", day: 1, ts: 1 };
  s.orders.y = { stub: "b", side: "offer", rate: 4.42, volume: 2, remaining: 2, status: "open", day: 1, ts: 2 };
  E.matchOrders(s);
  E.closeMarket(s);
  const projected = E.nightResult(s, "a");
  E.advanceDay(s, 2, undefined, seeded());
  assert.deepEqual(projected, s.banks.a.pnl);
});

test("plannedGap counts only cash flows that have not happened yet", () => {
  const s = twoBankSession();
  const before = E.plannedGap(s, "a");
  E.startTradingDay(s, 78000, 0, {}, seeded());
  const g0 = E.plannedGap(s, "a");
  E.applyCashFlows(s, 30, 30000);
  assert.ok(almost(E.plannedGap(s, "a"), g0, 1e-6), "applying flows does not change the planned finish");
  assert.ok(typeof before === "number");
});

// ---------------------------------------------------------------- starting curve (published Treasury par yields)

const PUBLISHED = {
  dates: ["2026-12-01", "2026-12-02", "2026-12-03"],
  columns: {
    m1: [4.30, 4.29, 4.29], m2: [4.3, 4.3, 4.3], m6: [4.52, 4.52, 4.52], y1: [4.69, 4.72, 4.71],
    y2: [4.84, 4.86, 4.86], y5: [4.89, 4.91, null], y10: [5.06, 5.07, 5.08],
  },
};

test("latestPublishedCurve takes the latest date with all six game tenors", () => {
  assert.deepEqual(E.latestPublishedCurve(PUBLISHED), {
    date: "2026-12-02",                                       // 12-03 has no 5Y print
    curve: { "1M": 4.29, "6M": 4.52, "1Y": 4.72, "2Y": 4.86, "5Y": 4.91, "10Y": 5.07 },
  });
  for (const bad of [null, {}, { dates: [], columns: {} }, { dates: ["x"], columns: { m1: ["4"] } }, { error: "x", dates: null }]) {
    assert.equal(E.latestPublishedCurve(bad), null);
  }
});

test("a session started on a published curve buys at par on it and drifts back toward it", () => {
  const { curve } = E.latestPublishedCurve(PUBLISHED);
  const s = E.newState(0, curve);
  assert.deepEqual(s.curve, curve);
  assert.deepEqual(s.baseCurve, curve);
  s.banks.a = E.newBank("A", 1, seeded(0.2), s.gameParams, s.curve);
  assert.deepEqual(s.banks.a.treasuryYield, curve);
  E.markToMarket(s);
  assert.equal(s.banks.a.unrealized, 0);                       // bought at par: no gain or loss
  E.applyCurve(s, Object.fromEntries(E.TENORS.map((t) => [t, curve[t] + 1])));
  s.phase = "closed";
  E.advanceDay(s, 2, undefined, () => 0.5);                   // no SOFR change, no noise: 8% reversion only
  for (const t of E.TENORS) assert.equal(s.curve[t], E.r2(curve[t] + 1 - 0.08));
  assert.ok(balanced(s.banks.a));
});

test("newGame restarts on a newer published curve, or else on the starting curve", () => {
  const first = E.latestPublishedCurve(PUBLISHED);
  const s = E.newState(0, first.curve);
  s.curveAsOf = first.date;
  s.banks.a = E.newBank("A", 1, seeded(), s.gameParams, s.curve);
  E.applyCurve(s, E.DEFAULT_CURVE);
  E.newGame(s, 5, seeded());
  assert.deepEqual(s.curve, first.curve);
  assert.equal(s.curveAsOf, first.date);
  const later = { date: "2027-01-05", curve: { ...first.curve, "10Y": 5.5 } };
  E.newGame(s, 6, seeded(), later);
  assert.deepEqual(s.curve, later.curve);
  assert.deepEqual(s.baseCurve, later.curve);
  assert.equal(s.curveAsOf, "2027-01-05");
  assert.deepEqual(s.banks.a.treasuryYield, later.curve);
  assert.ok(balanced(s.banks.a));
});

test("normalize gives older sessions the default starting curve", () => {
  const raw = E.clean(E.newState());
  delete raw.baseCurve; delete raw.curveAsOf;
  const s = E.normalize(raw);
  assert.deepEqual(s.baseCurve, E.DEFAULT_CURVE);
  assert.equal(s.curveAsOf, null);
});

test("instructor edits keep the sheet balanced", () => {
  const s = twoBankSession();
  const b = s.banks.a;
  const { cash, volatile } = b;
  E.editBankLine(b, "equity", b.equity + 2, s.curve);          // capital raised: cash +2
  assert.equal(b.cash, E.r6(cash + 2));
  E.editBankLine(b, "cash", cash, s.curve);                     // cash back down: volatile funding repaid
  assert.equal(b.cash, cash);
  assert.equal(b.volatile, E.r6(volatile - 2));
  for (const [field, v] of [["floatingAssets", 15], ["treasuries", 30], ["stickyDep", 80], ["volatile", 25], ["cash", -1]]) {
    E.editBankLine(b, field, v, s.curve);
    assert.equal(b[field], v);
    assert.ok(balanced(b), field);
  }
  assert.throws(() => E.editBankLine(b, "repoLent", 3), /can't be edited/);
  assert.throws(() => E.editBankLine(b, "treasuries", -1), /negative/);
  assert.ok(balanced(b));
});

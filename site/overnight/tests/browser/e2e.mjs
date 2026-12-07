// End-to-end browser test for the Overnight Clearing Desk.
//
// Drives the real pages (lobby, instructor view, three student bank pages) in
// headless Chrome, all sharing one in-memory database (fake-db.js). It never
// touches Firebase. A small static server serves site/ with fake-db.js in place
// of overnight-db.js, harness.html (iframes) next to the game pages, and
// yield_curve.fixture.json as the nightly job's published Treasury curve.
// Chrome runs with its normal background-tab throttling (Puppeteer turns it
// off by default), with the 5-minute grace period cut to 10 s.
//
// One-time setup (from this folder):   npm install
// Run (from this folder):              node e2e.mjs
// Options (env): CHROME_PATH=/path/to/chrome   HEADED=1   ONLY=main|continuous|background
//
// Takes about two minutes (it waits for short timed trading days).
// Exit code 1 if any check fails or any page logs a JavaScript error.

import http from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let puppeteer;
try { puppeteer = (await import("puppeteer-core")).default; }
catch { console.error("puppeteer-core is missing. Run `npm install` in site/overnight/tests/browser first."); process.exit(2); }

const CHROME = process.env.CHROME_PATH || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find(existsSync);
if (!CHROME) { console.error("Chrome not found. Set CHROME_PATH to a Chrome or Chromium binary."); process.exit(2); }

// ---------------------------------------------------------------- static server
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, "../../..");                       // site/
const OVERRIDES = {
  "/overnight/overnight-db.js": path.join(HERE, "fake-db.js"),
  "/overnight/harness.html": path.join(HERE, "harness.html"),
  "/data/published/yield_curve.json": path.join(HERE, "yield_curve.fixture.json"),
};
const FIXTURE_CURVE = { date: "2026-12-02", curve: { "1M": 4.29, "6M": 4.52, "1Y": 4.72, "2Y": 4.86, "5Y": 4.91, "10Y": 5.07 } };
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const server = http.createServer(async (req, res) => {
  const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = OVERRIDES[url] || path.join(SITE, path.normalize(url));
  if (!OVERRIDES[url] && !file.startsWith(SITE + path.sep)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/overnight/`;

// ---------------------------------------------------------------- helpers
const results = [];
const errors = [];
const ok = (name, cond, detail = "") => results.push([cond ? "PASS" : "FAIL", name, detail]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: !process.env.HEADED,
  // Keep Chrome's real background throttling (the instructor tab must survive it)…
  ignoreDefaultArgs: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  // …but start the heavy once-a-minute throttling after 10 s hidden instead of 5 minutes.
  args: ["--no-first-run", "--no-default-browser-check", "--enable-features=IntensiveWakeUpThrottling:grace_period_seconds/10"],
});

// A fresh harness page: its own fake database, a queue of names for the lobby's
// "bank name" prompt, and every confirm() accepted.
async function harness() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  const names = [];
  page.on("dialog", (d) => (d.type() === "prompt" ? d.accept(names.shift()) : d.accept()));
  await page.goto(BASE + "harness.html");
  const frame = async (id) => (await page.$("#" + id)).contentFrame();
  const db = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__fakeDb.root)));
  const h = { page, names, frame, db };
  h.click = (f, sel) => f.$eval(sel, (el) => el.click());
  h.waitFor = async (fn, what, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(150); }
    ok("wait: " + what, false, "timed out"); return false;
  };
  h.load = async (id, file) => {
    await page.evaluate((id, file) => { document.getElementById(id).src = file; }, id, file);
    await h.waitFor(async () => (await (await frame(id)).evaluate(() => document.readyState)) === "complete", id + " loads " + file);
    await sleep(500);   // module scripts finish
  };
  h.hostGame = async () => {
    await h.load("host", "overnight-clearing.html");
    await h.click(await frame("host"), "#host-btn");
    await h.waitFor(async () => (await frame("host")).url().includes("instructor-view"), "instructor view opens");
    return Object.keys((await db()).sessions)[0];
  };
  h.join = async (id, sid, name) => {
    await h.load(id, "overnight-clearing.html");
    const f = await frame(id);
    await f.type("#session-input", sid);
    names.push(name);
    await h.click(f, "#join-btn");
    await h.waitFor(async () => (await frame(id)).url().includes("bank.html"), id + " reaches bank page");
    await sleep(500);
  };
  h.session = async (sid) => (await db()).sessions[sid];
  // Engine view of the stored session: totals() per bank (balanced flag etc.).
  h.sheets = (sid) => page.evaluate(async (sid) => {
    const E = await import("./overnight-engine.js");
    const s = E.normalize(window.__fakeDb.root.sessions[sid]);
    return Object.fromEntries(Object.entries(s.banks).map(([k, b]) => [k, { ...E.totals(b), name: b.name }]));
  }, sid);
  h.allBalanced = async (sid) => Object.values(await h.sheets(sid)).every((b) => b.balanced);
  return h;
}

// ---------------------------------------------------------------- scenario 1: instructor-driven days
async function mainScenario() {
  const h = await harness();
  const { page, frame, click, waitFor } = h;
  const sid = await h.hostGame();
  ok("session created with a 6-char id", /^[A-Z0-9]{6}$/.test(sid), sid);
  ok("host token is 16 chars", (await h.session(sid)).hostToken.length === 16);
  let s0 = await h.session(sid);
  ok("session starts on the published Treasury curve", JSON.stringify(s0.curve) === JSON.stringify(FIXTURE_CURVE.curve) &&
    s0.curveAsOf === FIXTURE_CURVE.date, JSON.stringify([s0.curve, s0.curveAsOf]));
  const curveLabel = async () => (await frame("host")).$eval("#curve-source", (el) => el.textContent).catch(() => "");
  await waitFor(async () => (await curveLabel()).includes(FIXTURE_CURVE.date), "instructor page renders");
  ok("instructor page names the starting curve", (await curveLabel()).includes(FIXTURE_CURVE.date));
  await waitFor(async () => (await h.session(sid)).hostLease, "host takes the lease");

  // Three students join; one name is a script-injection attempt.
  const studentNames = ["Alpha", `<img src=x onerror="top.__xss=1">`, "Gamma"];
  for (const [i, name] of studentNames.entries()) await h.join("s" + (i + 1), sid, name);
  let s = await h.session(sid);
  const stubOf = (name) => Object.entries(s.banks).find(([, b]) => b.name === name)[0];
  const [A, B, C] = studentNames.map(stubOf);
  ok("three banks joined", Object.keys(s.banks).length === 3);
  ok("joined banks buy at par on the session's curve", JSON.stringify(s.banks[A].treasuryYield) === JSON.stringify(FIXTURE_CURVE.curve));
  const fPre = await frame("s1");
  ok("pre-open: students can't post orders before Start Trading", await fPre.$eval("#submit", (el) => el.disabled) &&
    (await fPre.$eval("#closed-banner", (el) => el.textContent)).includes("Pre-open"));

  // A 0.4-minute trading day.
  const host = await frame("host");
  await host.$eval("#timer-minutes", (el) => { el.value = "0.4"; });
  await click(host, "#start-trading");
  await waitFor(async () => (await h.session(sid)).timerStart, "timer starts");
  s = await h.session(sid);
  ok("every bank has a reserve plan", [A, B, C].every((k) => s.reservePlans?.[k]?.jumps));

  const order = async (id, side, rate, vol) => {
    const f = await frame(id);
    await f.select("#side", side);
    await f.$eval("#rate", (el, v) => { el.value = v; }, String(rate));
    await f.$eval("#vol", (el, v) => { el.value = v; }, String(vol));
    await click(f, "#submit");
  };
  await order("s1", "bid", 4.6, 2);
  await order("s2", "offer", 4.45, 2);
  await waitFor(async () => Object.values((await h.session(sid)).trades || {}).some((t) => t.kind === "private"), "host matches the cross");
  s = await h.session(sid);
  const trade = Object.values(s.trades).find((t) => t.kind === "private");
  ok("trade prints at the resting (first) order's rate", trade && trade.rate === 4.6, JSON.stringify(trade));
  ok("both orders filled", Object.values(s.orders).filter((o) => o.status === "filled").length === 2);

  // Cancel and update run as transactions on the student page.
  await order("s3", "offer", 4.7, 1);
  await waitFor(async () => !!(await (await frame("s3")).$(".mine-cancel")), "s3 sees its open order");
  await click(await frame("s3"), ".mine-cancel");
  await waitFor(async () => Object.values((await h.session(sid)).orders).some((o) => o.stub === C && o.status === "cancelled"), "cancel lands");
  await order("s3", "offer", 4.8, 1);
  await waitFor(async () => !!(await (await frame("s3")).$(".mine-update")), "s3 sees second order");
  const f3 = await frame("s3");
  await f3.$eval(".mine-rate", (el) => { el.value = "4.75"; });
  await f3.$eval(".mine-vol", (el) => { el.value = "0.5"; });
  await click(f3, ".mine-update");
  await waitFor(async () => Object.values((await h.session(sid)).orders).some((o) => o.stub === C && o.status === "open" && o.rate === 4.75 && o.remaining === 0.5), "update lands");

  // Cash flows tick in; the timer closes the market.
  await waitFor(async () => ((await h.session(sid)).tick || 0) > 5, "ticks advance");
  s = await h.session(sid);
  ok("cash flows were applied with a tape", Object.values(s.reservePlans).some((p) => (p.tape || []).length > 0));
  await waitFor(async () => (await h.session(sid)).phase === "closed", "timer closes the market", 40000);
  s = await h.session(sid);
  ok("closed by timer", s.closedBy === "timer");
  ok("every plan jump applied before the close", Object.values(s.reservePlans).every((p) => p.jumps.every((j) => j.applied)));
  ok("all balance sheets balance after day 1 close", await h.allBalanced(sid), JSON.stringify(await h.sheets(sid)));

  // Student end-of-day report.
  await sleep(400);
  const f1 = await frame("s1");
  ok("end-of-day report shows on student page", await f1.$eval("#leaderboard-overlay", (el) => el.style.display === "flex"));
  ok("report is for day 1", (await f1.$eval("#lb-day", (el) => el.textContent)) === "1");
  ok("leaderboard lists all three banks", (await f1.$$eval(".eod-rank", (els) => els.length)) === 3);
  ok("injected bank name rendered as text, not executed", !(await page.evaluate(() => window.__xss)) &&
    (await f1.$eval("#lb-content", (el) => el.textContent.includes("<img src=x"))));
  await click(f1, "#lb-close");
  ok("report dismisses", await f1.$eval("#leaderboard-overlay", (el) => el.style.display === "none"));

  // Advance to day 2.
  await click(host, "#advance");
  await waitFor(async () => (await h.session(sid)).day === 2, "advance to day 2");
  s = await h.session(sid);
  ok("all balance sheets balance after advance", await h.allBalanced(sid), JSON.stringify(await h.sheets(sid)));
  ok("history stores bonusYTD", typeof s.history.d1.banks[A].bonusYTD === "number");
  ok("repos unwound", Object.values(s.banks).every((b) => !b.repoLent && !b.repoBorrowed && !b.pledged));

  // Instructor edits one value on a bank card; nothing else changes.
  const before = (await h.session(sid)).banks[A];
  const cell = `.bank-card[data-stub="${A}"] .bs-live-edit[data-field="equity"]`;
  await waitFor(async () => !!(await host.$(cell)), "editable card");
  await host.$eval(cell, (el) => { el.textContent = "12.00"; el.dispatchEvent(new InputEvent("input", { bubbles: true })); });
  await click(host, `.bank-card[data-stub="${A}"] .bs-write`);
  await waitFor(async () => (await h.session(sid)).banks[A].equity === 12, "instructor edit writes equity");
  const after = (await h.session(sid)).banks[A];
  ok("an equity edit is offset in cash; untouched lines keep full precision",
    Math.abs(after.cash - (before.cash + 12 - before.equity)) < 1e-6 &&
    after.floatingAssets === before.floatingAssets && after.stickyDep === before.stickyDep && after.volatile === before.volatile,
    JSON.stringify({ before, after }));
  ok("balance sheets balance after the edit", await h.allBalanced(sid), JSON.stringify(await h.sheets(sid)));

  // Firing and reinstating.
  // Fired for equity: equity down to 4 and cash down by the same amount (still balanced).
  const bankB = (await h.session(sid)).banks[B];
  await page.evaluate(async (sid, stub, cash) => {
    const m = await import("./overnight-db.js");
    await m.update(m.ref(m.db, "sessions/" + sid + "/banks/" + stub), { fired: true, equity: 4, cash });
  }, sid, B, bankB.cash - (bankB.equity - 4));
  await sleep(300);
  const f2 = await frame("s2");
  ok("fired student sees the banner", await f2.$eval("#fired-banner", (el) => el.style.display === "block"));
  ok("fired student's order form is disabled", await f2.$eval("#submit", (el) => el.disabled));
  await waitFor(async () => !!(await host.$(`.bank-card[data-stub="${B}"] .bs-reinstate`)), "reinstate button");
  await click(host, `.bank-card[data-stub="${B}"] .bs-reinstate`);
  await waitFor(async () => (await h.session(sid)).banks[B].fired === false, "reinstate clears fired");
  ok("reinstate recapitalizes equity to 5", (await h.session(sid)).banks[B].equity === 5 && await h.allBalanced(sid),
    JSON.stringify(await h.sheets(sid)));

  // Day 2: the reinstated bank trades once the day starts; a manual close shows the day-2 report.
  await host.$eval("#timer-minutes", (el) => { el.value = "5"; });
  await click(host, "#start-trading");
  await waitFor(async () => (await h.session(sid)).timerStart, "day 2 timer starts");
  await sleep(200);
  ok("reinstated student can trade again", !(await f2.$eval("#submit", (el) => el.disabled)));
  await click(host, "#close-market");
  await waitFor(async () => (await h.session(sid)).phase === "closed", "manual close");
  await sleep(400);
  ok("manual close on day 2 reports day 2", (await f1.$eval("#lb-day", (el) => el.textContent)) === "2");

  // Reset to day 1.
  await click(host, "#reset-day");
  await waitFor(async () => (await h.session(sid)).day === 1, "reset to day 1");
  s = await h.session(sid);
  ok("reset clears plans and scores", !s.reservePlans && Object.values(s.banks).every((b) => b.bonusYTD === undefined));

  // Write hygiene: no update() ever replaces a whole collection.
  const log = await page.evaluate(() => window.__fakeDb.log);
  const whole = log.filter((keys) => keys.some((k) => ["banks", "orders", "trades", "reservePlans", "history"].includes(k)));
  ok("host writes are leaf-level multi-path updates", whole.length === 0, JSON.stringify(whole.slice(0, 3)));
  await page.close();
}

// ---------------------------------------------------------------- scenario 2: continuous mode
async function continuousScenario() {
  const h = await harness();
  const { frame, click } = h;
  const sid = await h.hostGame();
  await h.join("s1", sid, "Delta");
  await h.join("s2", sid, "Echo");
  const host = await frame("host");
  await host.select("#game-mode", "continuous");
  await host.$eval("#game-mode", (el) => el.dispatchEvent(new Event("change")));
  await host.$eval("#continuous-sessions", (el) => { el.value = "2"; });
  await host.$eval("#after-hours-minutes", (el) => { el.value = "0.05"; });
  await host.$eval("#timer-minutes", (el) => { el.value = "0.1"; });
  await click(host, "#start-trading");

  const seen = new Set();
  const t0 = Date.now();
  let s;
  while (Date.now() - t0 < 45000) {
    s = await h.session(sid);
    if (s.afterHoursEnd) seen.add("after-hours");
    if (s.phase === "trading" && s.continuousCurrentSession === 2) seen.add("session 2");
    if (s.winner) break;
    await sleep(250);
  }
  ok("continuous: after-hours countdown between sessions", seen.has("after-hours"));
  ok("continuous: second session opens by itself", seen.has("session 2"));
  ok("continuous: game ends with a winner", !!s.winner && s.continuousActive === false, JSON.stringify(s.winner));
  ok("continuous: two days archived", !!s.history?.d1 && !!s.history?.d2);
  ok("continuous: balance sheets balance at the end", await h.allBalanced(sid), JSON.stringify(await h.sheets(sid)));
  await sleep(500);
  ok("continuous: student report names the winner", await (await frame("s1")).$eval("#lb-content", (el) => el.textContent.includes("Winner")));
  ok("continuous: instructor status shows the result", /Game complete/.test(await host.$eval("#continuous-status", (el) => el.textContent)));
  await h.page.close();
}

// ---------------------------------------------------------------- scenario 3: instructor tab in the background
// The instructor switches to another tab mid-day. Chrome throttles a hidden
// tab's timers to once a minute; the host's clock runs on a Web Worker pulse,
// so ticks, matching and the close must keep their pace.
async function backgroundScenario() {
  const h = await harness();
  const { frame, click } = h;
  const sid = await h.hostGame();
  await h.join("s1", sid, "Foxtrot");
  await h.join("s2", sid, "Golf");
  const host = await frame("host");
  await host.$eval("#timer-minutes", (el) => { el.value = "0.75"; });      // 45 s day: 78 ticks, one every ~0.6 s
  await click(host, "#start-trading");
  await h.waitFor(async () => (await h.session(sid)).timerStart, "timer starts");
  const timerEnd = (await h.session(sid)).timerEnd;

  const other = await browser.newPage();                  // the instructor switches tabs
  await other.goto("about:blank");
  await other.bringToFront();
  await sleep(500);
  ok("background: the game tab is hidden", (await h.page.evaluate(() => document.visibilityState)) === "hidden");
  await sleep(11000);                                     // past the 10 s grace period: heavy throttling is on

  let changes = 0, last = (await h.session(sid)).tick;
  for (let i = 0; i < 12; i++) {
    await sleep(1000);
    const tick = (await h.session(sid)).tick;
    if (tick !== last) changes++;
    last = tick;
  }
  ok("background: the clock keeps ticking in a hidden tab", changes >= 9, `tick changed in ${changes} of 12 seconds`);

  const order = async (id, side, rate) => {
    const f = await frame(id);
    await f.select("#side", side);
    await f.$eval("#rate", (el, v) => { el.value = v; }, String(rate));
    await f.$eval("#vol", (el) => { el.value = "1"; });
    await click(f, "#submit");
  };
  await order("s1", "bid", 4.5);
  const t0 = Date.now();
  await order("s2", "offer", 4.45);
  await h.waitFor(async () => Object.values((await h.session(sid)).trades || {}).some((t) => t.kind === "private"), "hidden host matches", 70000);
  ok("background: a cross is matched within a second", Date.now() - t0 < 1000, `${Date.now() - t0} ms`);

  await h.waitFor(async () => (await h.session(sid)).phase === "closed", "hidden host closes the day", 70000);
  const s = await h.session(sid);
  ok("background: the day closes on time", s.closedAt - timerEnd < 2000, `${s.closedAt - timerEnd} ms late`);
  ok("background: every cash flow applied", Object.values(s.reservePlans).every((p) => p.jumps.every((j) => j.applied)));
  await other.close();
  await h.page.close();
}

// ---------------------------------------------------------------- run
try {
  if (!process.env.ONLY || process.env.ONLY === "main") await mainScenario();
  if (!process.env.ONLY || process.env.ONLY === "continuous") await continuousScenario();
  if (!process.env.ONLY || process.env.ONLY === "background") await backgroundScenario();
} catch (e) {
  ok("scenario ran to completion", false, e.stack || String(e));
} finally {
  await browser.close();
  server.close();
}

for (const [r, n, d] of results) console.log(r, n, r === "FAIL" && d ? "— " + d.slice(0, 400) : "");
// Network noise is expected (favicon, CDN hiccups); anything else is a failure.
const jsErrors = errors.filter((e) => !/favicon|ERR_|Failed to load resource/i.test(e));
console.log("\nJavaScript errors:", jsErrors.length ? jsErrors : "none");
const failed = results.filter((r) => r[0] === "FAIL").length + jsErrors.length;
console.log(failed ? `\nFAILED (${failed})` : `\nALL ${results.length} CHECKS PASSED`);
process.exitCode = failed ? 1 : 0;

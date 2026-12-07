// Shared browser helpers for the lobby, the instructor page and the student
// bank page: pure functions that turn game state into HTML strings, the
// Plotly chart helpers, and fetchPublishedCurve (site data). No Firebase, no
// game rules: rules live in overnight-engine.js. Anything that came from a user (bank names, notes)
// must go through esc() before it is put into HTML.
import * as E from "./overnight-engine.js";

export const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// x is in $ billions.
// Large amounts stay in $B. Small non-zero residuals switch to $M (or $K)
// so a real $12M repo does not display as $0.00B.
export function fmtMoney(x) {
  const n = Number(x) || 0;
  const sign = n < -1e-12 ? "−" : "";
  const a = Math.abs(n);
  if (a < 1e-9) return "$0";
  if (a >= 0.05) return sign + "$" + a.toFixed(2) + "B";
  const millions = a * 1000;
  if (millions >= 0.05) return sign + "$" + millions.toFixed(millions >= 10 ? 1 : 2) + "M";
  const thousands = a * 1e6;
  return sign + "$" + thousands.toFixed(0) + "K";
}

export const fmtM = (x) => (x < 0 ? "−" : "+") + "$" + Math.abs((x || 0) * 1000).toFixed(2) + "M";
export const fmtPct = (x) => (x == null || !isFinite(x) ? "—" : Number(x).toFixed(2) + "%");
// Signed $B with two decimals, e.g. "+1.25B" / "−0.40B".
export const fmtSignedB = (x) => (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(2) + "B";
// Bonus amounts are stored in $B; shown as whole dollars ×1000 (stylized scale).
export const fmtBonus = (x) => "$" + Math.round((x || 0) * 1000).toLocaleString();

// ---------------------------------------------------------------- clocks

// In-game clock for a tick: 09:30 + tick × 5 minutes, e.g. "10:05 AM".
export function clockLabel(tick) {
  return minutesLabel(9 * 60 + 30 + (Number(tick) || 0) * 5);
}

function minutesLabel(totalMin) {
  const h24 = Math.floor(totalMin / 60) % 24;
  const m = Math.floor(totalMin % 60);
  return String(h24 % 12 || 12).padStart(2, "0") + ":" + String(m).padStart(2, "0") + " " + (h24 >= 12 ? "PM" : "AM");
}

// Text for the market clock at server time `now`:
// "10:05 AM", "10:05 AM paused", "closed", "06:12 PM (after hours, 42s)" or
// "pre-open" (day advanced, clock not started yet: no orders accepted).
export function marketClockText(s, now) {
  if (s.afterHoursEnd && s.afterHoursStart && s.phase === "closed") {
    const progress = Math.min(1, Math.max(0, (now - s.afterHoursStart) / (s.afterHoursDurationMs || 1)));
    const nightMinutes = 17.5 * 60;           // 16:00 → 09:30 next day
    const remain = Math.ceil(Math.max(0, s.afterHoursEnd - now) / 1000);
    return minutesLabel(16 * 60 + progress * nightMinutes) + ` (after hours, ${remain}s)`;
  }
  if (s.phase === "closed") return "closed";
  const tick = E.tickAt(s, now);
  if (s.timerPaused) return clockLabel(tick) + " paused";
  if (!s.timerEnd) return "pre-open";
  return clockLabel(tick);
}

// ---------------------------------------------------------------- site data

// Latest Treasury par yield curve from the site's nightly data job (same
// origin, so no CORS problem). Resolves to { date, curve } or null (file
// missing, slow or malformed); callers then fall back to the session's curve.
export const PUBLISHED_CURVE_URL = "../data/published/yield_curve.json";
export async function fetchPublishedCurve(timeoutMs = 4000) {
  try {
    const res = await fetch(PUBLISHED_CURVE_URL, { cache: "no-cache", signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? E.latestPublishedCurve(await res.json()) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- balance sheet

export const PLOT_TENORS = E.TENORS;

export function fmtTreasuryMix(book) {
  if (!book) return "";
  const parts = [];
  for (const t of PLOT_TENORS) {
    const v = Number(book[t]) || 0;
    if (v > 0.05) parts.push(`${t} ${v.toFixed(1)}`);
  }
  return parts.length ? parts.join(" · ") : "—";
}

export function fmtDuration(book, curve) {
  if (!book) return "—";
  const d = E.duration(book, curve);
  return isFinite(d) ? d.toFixed(2) + "y" : "—";
}

const TIP = {
  floatingAssets: "Floating-rate assets that reprice daily to SOFR + 100 bps. A higher SOFR raises the yield on this book.",
  treasuries: "US Treasuries (HQLA) at today's market value. You pledge them as collateral when you borrow cash in repo. Pledged Treasuries stay on your balance sheet but can't be pledged twice.",
  repoLent: "Reverse repo: cash you lent overnight against Treasury collateral. It comes back tomorrow with interest.",
  cash: "Reserves at the Fed: the residual balancing item. Negative = a funding need you must cover today. Positive = surplus you can lend or leave at the Fed earning IORB.",
  stickyDep: "Wholesale corporate deposits: stable funding that costs a fixed 3.50%.",
  volatile: "Institutional short-term funding that can run off quickly. Liquidity shocks usually hit this line.",
  repoBorrowed: "Overnight repo borrowing (from other banks or the Fed SRF). You repay it tomorrow with interest.",
  equity: "Shareholders' equity. It grows or shrinks each night by your net interest income. The firing test (equity below $5B) uses this line.",
  unrealized: "Unrealized gains/losses on your Treasuries from yield-curve moves since you bought them (like AOCI). Part of equity on the balance sheet, but it does not count toward the firing test.",
};

// Rows of the balance sheet: [field, label, side].
const BS_ROWS = [
  ["floatingAssets", "Floating (SOFR+100)", "A"],
  ["treasuries", "Treasuries (HQLA)", "A"],
  ["repoLent", "Reverse repo (cash lent)", "A"],
  ["cash", "Current Reserve Balance (cash)", "A"],
  ["stickyDep", "Sticky deposits (3.50%)", "L"],
  ["volatile", "Volatile ST funding", "L"],
  ["repoBorrowed", "Repo borrowings", "L"],
  ["equity", "Equity", "L"],
  ["unrealized", "Unrealized gains/losses (Treasuries)", "L"],
];

export function orderLine(o) {
  const verb = o.side === "bid" ? "BID · borrow" : "OFFER · lend";
  const part = o.filled ? ` <span class="muted">(${o.filled.toFixed(2)} of ${o.volume.toFixed(2)} filled)</span>` : "";
  return `<span class="${o.side}">${verb}</span> ${fmtMoney(o.remaining)} @ ${fmtPct(o.rate)}${part}`;
}

// A bank's balance sheet. With { editable: true } (instructor) every line in
// E.EDITABLE_LINES is a contenteditable <span class="bs-live-edit" data-field="…">.
export function balanceSheetHTML(s, stub, { editable = false } = {}) {
  const b = s.banks[stub];
  if (!b) return "<p class='muted'>Bank not found.</p>";
  const t = E.totals(b);
  const target = E.targetFor(s, stub);
  const gap = E.r6((b.cash || 0) - target);
  const free = E.freeCollateral(b);
  const { srf, iorb } = s.rates;
  let status;
  if (gap < -E.EPS) {
    status = s.phase === "trading"
      ? `<span class="neg">Shortfall vs target ${fmtMoney(gap)}</span>: bid for cash. Anything still short at the close is funded by the Fed SRF at ${fmtPct(srf)}.`
      : `<span class="neg">Shortfall vs target ${fmtMoney(gap)}</span>`;
  } else if (gap > E.EPS) {
    status = s.phase === "trading"
      ? `<span class="pos">Surplus vs target ${fmtMoney(gap)}</span>: you can lend this much and still meet the risk-desk target, or leave it at the Fed earning IORB ${fmtPct(iorb)}.`
      : `<span class="pos">Surplus vs target ${fmtMoney(gap)}</span> at the Fed earning IORB ${fmtPct(iorb)}.`;
  } else {
    status = `<span class="pos">At target</span>: no surplus or shortfall.`;
  }

  const value = (field) => {
    const v = Number(b[field]) || 0;
    return editable && E.EDITABLE_LINES.includes(field)
      ? `<span class="bs-live-edit" contenteditable="true" data-stub="${esc(stub)}" data-field="${field}">${v.toFixed(2)}</span>`
      : fmtMoney(v);
  };
  const row = ([field, label], cls = "") => {
    const tip = esc(TIP[field] || "");
    const note = field === "treasuries" && b.pledged > E.EPS ? ` <span class="muted">(${fmtMoney(b.pledged)} pledged)</span>` : "";
    return `<tr title="${tip}"><td>${label}${note}</td><td class="num ${cls}">${value(field)}</td></tr>`;
  };
  const hl = (field) => (b[field] > E.EPS ? "hl" : "");
  const mix = b.treasuryBook ? `<tr><td colspan="2" class="muted small" style="padding-left:1.2em">Mix: ${esc(fmtTreasuryMix(b.treasuryBook))} · Dur ${fmtDuration(b.treasuryBook, s.curve)}</td></tr>` : "";
  const assets = BS_ROWS.filter((r) => r[2] === "A");
  const liabs = BS_ROWS.filter((r) => r[2] === "L" && (r[0] !== "unrealized" || Math.abs(b.unrealized || 0) > E.EPS));

  const orders = E.openOrders(s, stub).sort((a, c) => a.ts - c.ts);
  const ordersHTML = orders.length
    ? `<div class="pending"><div class="pending-h">Pending orders (in the book)</div>${orders.map((o) => `<div>${orderLine(o)}</div>`).join("")}</div>`
    : "";
  const pnl = b.dayPnL != null && s.day > 1
    ? `<div class="muted small">Last night's net interest: <span class="${b.dayPnL < 0 ? "neg" : "pos"}">${fmtM(b.dayPnL)}</span></div>`
    : "";

  return `
    <table class="bs-table">
      <tr class="bs-h"><td colspan="2">Assets</td></tr>
      ${assets.map((r) => row(r, r[0] === "repoLent" ? hl("repoLent") : "") + (r[0] === "treasuries" ? mix : "")).join("")}
      <tr title="${esc(TIP.cash)}"><td><strong>Reserve shortfall / surplus vs target</strong></td><td class="num ${gap < -E.EPS ? "neg" : "pos"}">${fmtMoney(gap)}</td></tr>
      <tr class="bs-total"><td>Total assets</td><td class="num">${fmtMoney(t.assets)}</td></tr>
      <tr class="bs-h"><td colspan="2">Liabilities & equity</td></tr>
      ${liabs.map((r) => row(r, r[0] === "repoBorrowed" ? hl("repoBorrowed") : r[0] === "unrealized" && b.unrealized < -E.EPS ? "neg" : "")).join("")}
      <tr class="bs-total"><td>Total liab. + equity</td><td class="num">${fmtMoney(t.liabEq)}</td></tr>
    </table>
    <div class="small">${status}</div>
    <div class="muted small">Free collateral: ${fmtMoney(free)} of Treasuries left to pledge</div>
    ${pnl}
    ${ordersHTML}`;
}

// Big "Surplus / Shortfall vs target" banner used on both pages.
export function gapBannerHTML(s, stub) {
  const b = s.banks[stub];
  if (!b) return "";
  const target = E.targetFor(s, stub);
  const gap = (b.cash || 0) - target;
  const ok = gap >= 0;
  return `<div class="gap-indicator ${ok ? "pos" : "neg"}">${ok ? "Surplus" : "Shortfall"} vs target: ${fmtSignedB(gap)} · Target ${target.toFixed(2)}B</div>`;
}

// ---------------------------------------------------------------- trades, tape, book

export function tradeLineFor(t, stub) {
  const v = fmtMoney(t.volume), r = fmtPct(t.rate);
  if (t.kind === "iorb") return `<span class="k-iorb">Left ${v} at the Fed earning IORB ${r}</span>`;
  if (t.borrower === stub) {
    const cls = t.kind === "private" ? "k-private" : t.kind === "srf" ? "k-srf" : "k-od";
    return `<span class="${cls}">Borrowed ${v} from ${esc(t.lenderName)} @ ${r}</span>`;
  }
  return `<span class="k-private">Lent ${v} to ${esc(t.borrowerName)} @ ${r}</span>`;
}

// Cash-flow tape for a single bank (inflows/outflows applied on ticks).
export function cashFlowTapeHTML(s, stub) {
  const tape = s.reservePlans?.[stub]?.tape;
  if (!Array.isArray(tape) || !tape.length) return `<div class="muted small">No cash flows yet this day.</div>`;
  const lines = tape.slice().reverse().map((entry) => {
    const cls = entry.amount > 0 ? "pos" : "neg";
    return `<div class="tape-row"><span class="tape-t">${clockLabel(entry.tick)}</span><span class="${cls}">${entry.amount > 0 ? "+" : ""}${fmtMoney(entry.amount)}</span> <span class="muted">${esc(entry.note || "")}</span></div>`;
  }).join("");
  return `<div class="tape" style="max-height:180px">${lines}</div>`;
}

export function tapeLine(t) {
  const v = fmtMoney(t.volume), r = fmtPct(t.rate);
  const time = new Date(t.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const label = { private: "REPO", srf: "SRF", overdraft: "OVERDRAFT", iorb: "IORB" }[t.kind] || t.kind;
  return `<div class="tape-row k-${t.kind === "overdraft" ? "od" : esc(t.kind)}"><span class="tape-t">${time}</span>`
    + `<span class="tape-k">${esc(label)}</span> ${esc(t.lenderName)} → ${esc(t.borrowerName)} ${v} @ ${r}</div>`;
}

// Order book: bids (want cash) on the left, offers (have cash) on the right.
export function orderBookHTML(s, { highlightStub = null } = {}) {
  const open = Object.values(s.orders).filter((o) => o.status === "open" && o.day === s.day && o.remaining > E.EPS);
  const bids = open.filter((o) => o.side === "bid").sort((a, b) => b.rate - a.rate || a.ts - b.ts);
  const offers = open.filter((o) => o.side === "offer").sort((a, b) => a.rate - b.rate || a.ts - b.ts);
  const line = (o) => `<tr class="${o.stub === highlightStub ? "mine" : ""}"><td>${esc(E.orderName(s, o))}${o.stub === highlightStub ? " (you)" : ""}</td><td class="num">${fmtMoney(o.remaining)}</td><td class="num">${fmtPct(o.rate)}</td></tr>`;
  const side = (title, list, cls, empty) => `
    <div class="book-side">
      <div class="book-h ${cls}">${title}</div>
      <table class="book-table">${list.length ? list.map(line).join("") : `<tr><td class="muted">${empty}</td></tr>`}</table>
    </div>`;
  return `<div class="book">
    ${side("BIDS: want to borrow cash", bids, "bid", "No bids")}
    ${side("OFFERS: want to lend cash", offers, "offer", "No offers")}
  </div>`;
}

// Shock banner. With `stub`, a student sees only their own per-bank line;
// without it (instructor) every bank's amount is listed.
export function shockBannerHTML(s, stub = null) {
  const sh = s.shock;
  if (!sh) return "";
  let extra = "";
  if (sh.perBank && stub) {
    const mine = sh.perBank[stub];
    if (mine != null) extra = `<div class="small" style="margin-top:6px">Your bank: ${mine > 0 ? "+" : ""}${mine}B ${esc(sh.field || "volatile")} funding.</div>`;
  } else if (sh.perBank && Object.keys(sh.perBank).length) {
    const bits = Object.entries(sh.perBank).map(([id, amt]) => `${esc(s.banks[id]?.name || id)}: ${amt > 0 ? "+" : ""}${amt}B`);
    extra = (sh.note ? `<div class="small muted" style="margin-top:4px">${esc(sh.note)}</div>` : "")
      + `<div class="small" style="margin-top:6px;opacity:0.9">${bits.join(" · ")}</div>`;
  } else if (sh.note && !stub) {
    extra = `<div class="small muted" style="margin-top:4px">${esc(sh.note)}</div>`;
  }
  return `<strong>${esc(sh.title)}</strong> — ${esc(sh.text)}${extra}`;
}

// ---------------------------------------------------------------- overnight results

// Overnight results for a bank on a finished day.
// Uses the same interest math as advanceDay (volume * rate / 100 / DAY_COUNT).
// Principals are unwound at advance, so the net cash change from the overnight
// market is exactly the net interest on these flows.
export function overnightResultsHTML(s, stub, day) {
  if (!day || day < 1) return "";
  const trades = E.tradesForDay(s, day).filter((t) => t.lender === stub || t.borrower === stub);
  if (!trades.length) return `<div class="muted small">No overnight activity on day ${day}.</div>`;

  const interestOf = (t) => E.r6(t.volume * t.rate / 100 / E.DAY_COUNT);
  const borrowed = [], lent = [];
  let net = 0;
  for (const t of trades) {
    const int = interestOf(t);
    if (t.borrower === stub) { borrowed.push({ t, int }); net = E.r6(net - int); }
    else if (t.lender === stub) { lent.push({ t, int }); net = E.r6(net + int); }
  }
  const line = (t, int, verb) => {
    const who = verb === "Borrowed" ? esc(t.lenderName) : esc(t.borrowerName);
    const kind = t.kind === "srf" ? " (SRF)" : t.kind === "overdraft" ? " (overdraft)" : t.kind === "iorb" ? " (IORB)" : "";
    return `<div>${verb} ${fmtMoney(t.volume)} ${verb === "Borrowed" ? "from" : "to"} ${who}${kind} @ ${fmtPct(t.rate)} — interest ${verb === "Borrowed" ? "paid" : "earned"} ${fmtM(int)}</div>`;
  };

  let html = `<div class="overnight-results"><div class="pending-h">Overnight results · Day ${day}</div>`;
  html += borrowed.length ? borrowed.map(({ t, int }) => line(t, int, "Borrowed")).join("") : `<div class="muted">No borrowings.</div>`;
  html += lent.length ? lent.map(({ t, int }) => line(t, int, "Lent")).join("") : `<div class="muted">No lending / IORB.</div>`;
  html += `<div class="small" style="margin-top:6px">Net cash change from overnight: <span class="${net < 0 ? "neg" : "pos"}">${fmtM(net)}</span></div></div>`;
  return html;
}

// Full history of overnight results for a bank (most recent first).
export function overnightHistoryHTML(s, stub) {
  if (!s.day || s.day <= 1) return `<div class="muted small">No completed nights yet.</div>`;
  let html = "";
  for (let d = s.day - 1; d >= 1; d--) html += overnightResultsHTML(s, stub, d);
  return html || `<div class="muted small">No overnight activity recorded.</div>`;
}

// End-of-day report for one bank plus the leaderboard (ranked by bonus YTD).
export function endOfDayReportHTML(s, stub) {
  const me = s.banks[stub];
  if (!me) return "";
  const day = E.finishedDay(s);
  // Interest lines are $B per night; shown in $M ("+$1.23M") so they are not mistaken for bonus dollars.
  const row = (label, val, isMoney) =>
    `<div class="eod-row"><span class="muted">${label}</span><span class="eod-num${isMoney && val < 0 ? " neg" : ""}">${isMoney ? fmtM(val) : val}</span></div>`;

  let lentVol = 0, borrowedVol = 0;
  for (const t of E.tradesForDay(s, day)) {
    if (t.kind === "iorb") continue;
    if (t.lender === stub) lentVol += t.volume;
    if (t.borrower === stub) borrowedVol += t.volume;
  }
  const p = E.nightResult(s, stub, day) || {};
  const total = Object.values(p).reduce((a, x) => a + (x || 0), 0);

  let html = "";
  if (s.winner) html += `<div class="eod-winner">Winner: ${esc(s.winner.name)} · ${fmtBonus(s.winner.bonusYTD)} YTD</div>`;
  html += `<div class="eod-section">
    <div class="eod-h">Your Desk · Day ${day}</div>
    ${row("Cash lent (repo)", Math.abs(lentVol).toFixed(2) + "B", false)}
    ${row("Cash borrowed (repo + SRF + overdraft)", Math.abs(borrowedVol).toFixed(2) + "B", false)}
    <div class="eod-rule"></div>
    ${row("Floating assets", p.floating || 0, true)}
    ${row("Reserves (IORB)", p.reserves || 0, true)}
    ${row("Repo interest income", p.repoIncome || 0, true)}
    ${row("Sticky deposits", p.deposits || 0, true)}
    ${row("Repo interest expense", p.repoExpense || 0, true)}
    <div class="eod-row eod-total"><span>Net interest</span><span class="eod-num ${total >= 0 ? "pos" : "neg"}">${fmtM(total)}</span></div>
    <div class="eod-row eod-bonus"><span>Bonus this day</span><span class="eod-num">${fmtBonus(me.dayBonus)}</span></div>
    <div class="eod-row small muted"><span>Year-to-date</span><span class="eod-num">${fmtBonus(me.bonusYTD)}</span></div>
  </div>`;

  const ranked = Object.entries(s.banks).map(([id, b]) => ({ id, ...b })).sort((a, b) => (b.bonusYTD || 0) - (a.bonusYTD || 0));
  html += `<div class="eod-section eod-board"><div class="eod-h">Leaderboard · Day ${day}</div>`;
  html += ranked.map((b, i) => `<div class="eod-rank${b.id === stub ? " me" : ""}">
      <div class="eod-pos">${i + 1}</div>
      <div style="flex:1;min-width:0">
        <div class="eod-name">${esc(b.name)}${b.fired ? ` <span class="neg small">FIRED</span>` : ""}</div>
        <div class="small muted">Day ${fmtBonus(b.dayBonus)} · YTD ${fmtBonus(b.bonusYTD)}</div>
      </div>
      ${b.zone ? `<span class="zone-badge zone-${esc(b.zone)}">${esc(b.zone)}</span>` : ""}
    </div>`).join("") || "<p class='muted' style='padding:12px 22px'>No banks</p>";
  return html + "</div>";
}

// ---------------------------------------------------------------- market history table

export function marketTableHTML(rows) {
  if (!rows || !rows.length) return "<p class='muted'>No days yet.</p>";
  const cell = (v, kind) => {
    if (v == null || (typeof v === "number" && !isFinite(v))) return "—";
    return kind === "pct" ? fmtPct(v) : fmtMoney(v);
  };
  const body = rows.map((r) => `<tr>
    <td>Day ${r.day}${r.live ? " <span class='muted'>(live)</span>" : ""}</td>
    <td class="num">${cell(r.sofr, "pct")}</td>
    <td class="num">${cell(r.volume)}</td>
    <td class="num">${cell(r.grossCash)}</td>
    <td class="num">${cell(r.pledged)}</td>
    <td class="num">${cell(r.available)}</td>
  </tr>`).join("");
  return `<table class="ref" style="width:100%;border-collapse:collapse;font-size:14px">
    <thead><tr>
      <th>Day</th><th>SOFR</th><th>Repo Volume</th>
      <th>Total Reserves</th><th>Pledged Treasuries</th><th>Available Reserves</th>
    </tr></thead>
    <tbody>${body}</tbody>
  </table>
  <p class="small muted">Available Reserves = Total Reserves − Pledged Treasuries. Repo Volume is private interbank deals only.</p>`;
}

export function historyRows(s, { live = false } = {}) {
  const rows = (Array.isArray(s.sofrHistory) ? s.sofrHistory : []).map((h) => ({
    day: h.day, sofr: h.sofr, volume: h.volume, grossCash: h.grossCash, pledged: h.pledged, available: h.available,
  }));
  if (live && s.phase === "trading") {
    const snap = E.marketSnapshot(s);
    rows.push({
      day: s.day,
      sofr: E.volumeWeightedMedian(E.tradesForDay(s).filter((t) => t.kind === "private")),
      volume: snap.volume, grossCash: snap.grossCash, pledged: snap.pledged, available: snap.available,
      live: true,
    });
  }
  return rows;
}

// ---------------------------------------------------------------- charts (Plotly, loaded globally)

export const PLOT_COLOR = "#4fc3f7";
export const PLOT_SURFACE_COLORS = "Viridis";

// Plotly.react only when the inputs changed. Re-drawing a 3-D surface on
// every state update (each tick, each order) is expensive on student laptops.
const lastPlot = new WeakMap();
export function plotIfChanged(el, key, data, layout, config) {
  if (!el || typeof Plotly === "undefined") return;
  const k = JSON.stringify(key);
  if (lastPlot.get(el) === k) return;
  lastPlot.set(el, k);
  Plotly.react(el, data, layout, config);
}

// Today's curve (2-D) and the curve-history surface (3-D).
export function drawCurvePlots(s, el2d, el3d, { compact = false } = {}) {
  const curve = s.curve || E.DEFAULT_CURVE;
  const tenors = PLOT_TENORS;
  const m = compact ? { t: 10, b: 30, l: 45, r: 10 } : { t: 20, b: 40, l: 50, r: 20 };
  plotIfChanged(el2d, curve, [{
    x: tenors, y: tenors.map((t) => curve[t]), type: "scatter", mode: "lines+markers",
    line: { color: PLOT_COLOR, width: 2 }, marker: { size: compact ? 7 : 8 },
  }], {
    margin: m, xaxis: { title: "Tenor" }, yaxis: { title: "Yield %", tickformat: ".2f" },
    paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", font: { color: "#e0e0e0" },
  }, { responsive: true });

  if (!el3d) return;
  const hist = Array.isArray(s.curveHistory) ? s.curveHistory : [];
  if (!hist.length) {
    lastPlot.delete(el3d);
    el3d.innerHTML = "<p class='muted small'>Surface appears after the first day is advanced.</p>";
    return;
  }
  const xIdx = tenors.map((_, i) => i);   // numeric x renders reliably; labelled with tenor names
  plotIfChanged(el3d, hist, [{
    type: "surface", x: xIdx, y: hist.map((h) => h.day),
    z: hist.map((h) => tenors.map((t) => Number(h.curve?.[t] ?? E.DEFAULT_CURVE[t]))),
    colorscale: PLOT_SURFACE_COLORS, showscale: true,
  }], {
    margin: compact ? { t: 10, b: 30, l: 30, r: 10 } : { t: 20, b: 40, l: 40, r: 20 },
    scene: { xaxis: { title: "Tenor", tickvals: xIdx, ticktext: tenors }, yaxis: { title: "Day" }, zaxis: { title: "Yield %" } },
    paper_bgcolor: "rgba(0,0,0,0)", font: { color: "#e0e0e0" },
  }, { responsive: true });
}

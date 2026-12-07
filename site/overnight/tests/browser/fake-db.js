// TEST DOUBLE for overnight-db.js (same exports). The browser test (e2e.mjs)
// serves this file in place of overnight-db.js, so no test ever touches Firebase.
// An in-memory Realtime Database that lives in the top window, so the iframes
// in harness.html (lobby, instructor, students) share one store.
// Mimics Firebase: local events fire synchronously; nulls / empty objects vanish.
// window.top.__fakeDb.log records the keys of every update() for assertions.
const top_ = window.top;
const store = top_.__fakeDb ||= { root: {}, listeners: [], writes: 0, log: [] };
export const configError = null;
export const db = {};
const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function prune(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(prune);
  const o = {};
  for (const [k, x] of Object.entries(v)) { const p = prune(x); if (p !== null && !(typeof p === "object" && !Array.isArray(p) && !Object.keys(p).length)) o[k] = p; }
  return o;
}
const parts = (p) => p.split("/").filter(Boolean);
function getAt(path) { let o = store.root; for (const k of parts(path)) { if (o == null || typeof o !== "object") return null; o = o[k]; } return o === undefined ? null : o; }
function setAt(path, v) {
  const ks = parts(path), last = ks.pop(); let o = store.root;
  for (const k of ks) { if (o[k] == null || typeof o[k] !== "object") o[k] = {}; o = o[k]; }
  if (v === null || v === undefined) delete o[last]; else o[last] = clone(v);
}
function emit() {
  store.root = prune(store.root) || {};
  for (const l of store.listeners.slice()) { try { l.cb(snap(l.path)); } catch (e) { console.error(e); } }
}
const snap = (path) => { const v = clone(getAt(path)); return { exists: () => v !== null, val: () => v, key: parts(path).pop() }; };
export const ref = (_db, path = "") => ({ path, key: parts(path).pop() });
export function onValue(r, cb) {
  if (r.path === ".info/serverTimeOffset") { cb({ val: () => 0 }); return () => {}; }
  const l = { path: r.path, cb }; store.listeners.push(l); cb(snap(r.path));
  return () => { store.listeners = store.listeners.filter((x) => x !== l); };
}
export const get = async (r) => snap(r.path);
const done = () => new Promise((res) => setTimeout(res, 5));
export async function set(r, v) { store.writes++; setAt(r.path, v); emit(); await done(); }
export async function update(r, patch) {
  store.writes++; store.log.push(Object.keys(patch));
  for (const [k, v] of Object.entries(patch)) setAt(r.path + "/" + k, v);
  emit(); await done();
}
export async function remove(r) { setAt(r.path, null); emit(); await done(); }
let n = 0;
export const push = (r) => ref(db, r.path + "/-k" + Date.now().toString(36) + (n++).toString(36));
export async function runTransaction(r, fn) {
  const res = fn(clone(getAt(r.path)));
  if (res === undefined) return { committed: false, snapshot: snap(r.path) };
  setAt(r.path, res); emit(); await done();
  return { committed: true, snapshot: snap(r.path) };
}
export const serverNow = () => Date.now();
export const explainError = (e) => String(e && (e.message || e));

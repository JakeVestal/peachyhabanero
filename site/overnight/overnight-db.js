// Firebase Realtime Database wrapper. Every page imports the database
// functions from here, so the SDK version and the config live in one place.
// Setup instructions: README.md → "Firebase setup".
import { firebaseConfig } from "./overnight-config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getDatabase, ref, onValue, get, set, update, push, remove, runTransaction,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const SETUP_HINT = "(see site/overnight/README.md → Firebase setup)";
const cfgText = JSON.stringify(firebaseConfig || {});
let _err = null, _db = null;
if (!firebaseConfig || /PASTE/.test(cfgText)) {
  _err = `Firebase is not configured yet. Open overnight-config.js and paste your project's config ${SETUP_HINT}.`;
} else if (!firebaseConfig.databaseURL) {
  _err = `overnight-config.js has no databaseURL. Create the Realtime Database first, then copy the config again ${SETUP_HINT}.`;
} else {
  try { _db = getDatabase(initializeApp(firebaseConfig)); }
  catch (e) { _err = "Firebase config problem: " + e.message; }
}
export const configError = _err;
export const db = _db;

export { ref, onValue, get, set, update, push, remove, runTransaction };

// Server-aligned clock. Every timestamp the game stores (timer start/end,
// after-hours, order time priority) uses this, so a student whose laptop
// clock is off still sees the same market time and gets fair priority.
let serverOffsetMs = 0;
if (_db) onValue(ref(_db, ".info/serverTimeOffset"), (snap) => { serverOffsetMs = Number(snap.val()) || 0; });
export const serverNow = () => Date.now() + serverOffsetMs;

// Turn Firebase's terse errors into something an instructor can act on.
export function explainError(err) {
  const msg = String((err && (err.code || err.message)) || err);
  if (/permission[_ ]denied/i.test(msg)) {
    return `Firebase refused the write (PERMISSION_DENIED). The Realtime Database rules don't allow this path. Paste database.rules.json into Firebase console → Realtime Database → Rules → Publish ${SETUP_HINT}.`;
  }
  return msg;
}

// Deep AI Indexing engine (vB23): builds per-page Study Packs (summary, topics, key terms + translations)
// and missing photo/scan/image-PDF OCR caches using the device's direct Gemini API key ONLY.
// Zero Cloudflare worker calls (direct Gemini REST API only). Syncs via Google Drive appDataFolder.
import { db } from './db.js';
import { bus, editedAt } from './util.js';
import { countedFetch } from './meters.js';
import {
  getHwUsage, recordHwCall, pageIndex
} from './hwsearch.js';
import { renderPdfPage } from './pdfrender.js';
import * as R from './render.js';

let pdfToolsP = null;
const loadPdfTools = () => (pdfToolsP ||= import('./pdftools.js'));

export const DEEP_VER = 1;

const PREFS_KEY = 'inkleaf.deepPrefs';
const PINS_KEY = 'inkleaf.deepPins';
const USAGE_KEY = 'inkleaf.deepUsage';
const GEMINI_KEY = 'inkleaf.geminiKey';
const DEFAULT_LIMIT = 1500;

// Which Gemini models indexing uses (vB24). Seen on the owner's key 2026-12-09: Google's free plan gives each bigger
// Flash model only 20 calls a day, and indexing walked the whole list from the top model down, spent them, and stopped
// with "limit used up". It now uses only the Lite models and leaves the others for Ask AI, Search and Translate.
export const DEEP_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest'];
const SPENT_KEY = 'inkleaf.deepSpent'; // { day, m: { model: true } }: models whose daily limit Google said is used up
const LIMITS_KEY = 'inkleaf.deepLimits'; // { model: calls a day } as Google states it in its "used up" answer
const CALL_GAP = 4500; // at most ~13 calls a minute: the free plan also limits calls per minute
const absentModels = new Set(); // 404 on this key: not tried again in this session

function readSpent(day = geminiDayKey()) {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(SPENT_KEY) || 'null'); } catch {}
  return s && s.day === day && s.m ? s : { day, m: {} };
}
function markSpent(model, dayLimit) {
  const s = readSpent();
  s.m[model] = true;
  try { localStorage.setItem(SPENT_KEY, JSON.stringify(s)); } catch {}
  if (dayLimit > 0) {
    let l = {};
    try { l = JSON.parse(localStorage.getItem(LIMITS_KEY) || '{}') || {}; } catch {}
    l[model] = dayLimit;
    try { localStorage.setItem(LIMITS_KEY, JSON.stringify(l)); } catch {}
  }
}
// The model indexing uses next; '' = every Lite model's daily limit is used up (until Google's reset).
export function deepModel() {
  const s = readSpent();
  return DEEP_MODELS.find(m => !s.m[m] && !absentModels.has(m)) || '';
}
// Google's own daily figure for the Lite models, once it has told us (sum of the ones it named).
function learnedLimit() {
  let l = {};
  try { l = JSON.parse(localStorage.getItem(LIMITS_KEY) || '{}') || {}; } catch {}
  return DEEP_MODELS.reduce((n, m) => n + (Number(l[m]) || 0), 0);
}
// What a "429" from Google means: its answer names the limit (per day or per minute) and how long to wait.
async function readLimitAnswer(res) {
  const j = await res.json().catch(() => null);
  const det = (j && j.error && Array.isArray(j.error.details)) ? j.error.details : [];
  const viol = det.flatMap(d => (d && Array.isArray(d.violations)) ? d.violations : []);
  const day = viol.find(v => /PerDay/i.test(String(v.quotaId || v.quotaMetric || '')));
  const rd = det.find(d => d && d.retryDelay);
  const waitMs = rd ? Math.ceil(parseFloat(String(rd.retryDelay)) * 1000) || 0 : 0;
  return { perDay: !!day, dayLimit: day ? Number(day.quotaValue) || 0 : 0, waitMs };
}
let minRateWait = 20e3; // shortest wait after Google's "slow down"
export function _setMinRateWait(ms) { minRateWait = ms; }
let lastCallAt = 0;
async function paceCalls() {
  const gap = typeof window !== 'undefined' && typeof window.__deepGap === 'number' ? window.__deepGap : CALL_GAP;
  const left = lastCallAt + gap - Date.now();
  if (left > 0) await interruptibleWait(left);
  lastCallAt = Date.now();
}

const LANG_NAMES = {
  hi: 'Hindi', en: 'English', mr: 'Marathi', bn: 'Bengali', gu: 'Gujarati', pa: 'Punjabi',
  ta: 'Tamil', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', or: 'Odia', ur: 'Urdu',
  ne: 'Nepali', sa: 'Sanskrit', fr: 'French', de: 'German', es: 'Spanish', ar: 'Arabic',
  ru: 'Russian', ja: 'Japanese', 'zh-CN': 'Chinese'
};
const langLabel = code => LANG_NAMES[code] || code || 'Hindi';

// ---------- Pacific-Time (America/Los_Angeles) reset helpers
const ptDateFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const ptFullFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

function ptParts(d) {
  const m = {};
  for (const p of ptFullFmt.formatToParts(d)) m[p.type] = p.value;
  return {
    y: Number(m.year),
    m: Number(m.month),
    d: Number(m.day),
    h: Number(m.hour) % 24,
    min: Number(m.minute),
    s: Number(m.second)
  };
}

export function geminiDayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const m = {};
  for (const p of ptDateFmt.formatToParts(d)) m[p.type] = p.value;
  return `${m.year}-${m.month}-${m.day}`;
}

export function msUntilGeminiReset(now = Date.now()) {
  const cur = ptParts(new Date(now));
  const nextUtcDay = new Date(Date.UTC(cur.y, cur.m - 1, cur.d + 1));
  const ty = nextUtcDay.getUTCFullYear();
  const tm = nextUtcDay.getUTCMonth() + 1;
  const td = nextUtcDay.getUTCDate();
  const targetSerial = Date.UTC(ty, tm - 1, td, 0, 0, 0);
  // Start with PST (+8h) estimate, then correct using LA wall-clock parts (handles PST/PDT transitions).
  let guess = targetSerial + 8 * 3600e3;
  for (let i = 0; i < 3; i++) {
    const p = ptParts(new Date(guess));
    const gotSerial = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
    const diff = targetSerial - gotSerial;
    if (!diff) break;
    guess += diff;
  }
  return Math.max(0, guess - now);
}

export function isPreResetBoostWindow(now = Date.now()) {
  const ms = msUntilGeminiReset(now);
  return ms >= 5 * 60e3 && ms <= 3.5 * 3600e3;
}

// Owner's idea: index with what is LEFT of the day, just before Google resets it. During the day indexing may use at
// most DAY_CAP % of the daily limit (the rest stays for live lookups); in the last 3.5 h before the reset it may use
// what is left, up to BOOST_CAP %.
export const DAY_CAP = 30, BOOST_CAP = 95;
export function getDeepCapPct(now = Date.now()) {
  const prefs = getDeepPrefs();
  return prefs.boost && isPreResetBoostWindow(now) ? BOOST_CAP : DAY_CAP;
}

// ---------- Preferences & document pins
export function getDeepPrefs() {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch {}
  return {
    wakeLock: raw.wakeLock !== false,
    boost: raw.boost !== false,
    batteryPause: raw.batteryPause !== false,
    autoStart: raw.autoStart !== false
  };
}

export function setDeepPrefs(patch = {}) {
  const next = { ...getDeepPrefs(), ...patch };
  const clean = {
    wakeLock: !!next.wakeLock,
    boost: !!next.boost,
    batteryPause: !!next.batteryPause,
    autoStart: !!next.autoStart
  };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(clean)); } catch {}
  if (running) {
    if (clean.wakeLock) acquireWakeLock();
    else releaseWakeLock();
  }
  emitStatus();
  return clean;
}

export function getDeepPins() {
  try {
    const arr = JSON.parse(localStorage.getItem(PINS_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && x) : [];
  } catch { return []; }
}

export function isDocDeepPinned(docId) {
  if (!docId) return false;
  return getDeepPins().includes(docId);
}

export function toggleDocDeepPin(docId) {
  if (!docId) return false;
  const set = new Set(getDeepPins());
  const pinned = !set.has(docId);
  if (pinned) set.add(docId);
  else set.delete(docId);
  try { localStorage.setItem(PINS_KEY, JSON.stringify([...set])); } catch {}
  bus.emit('deep-pins', { docId, pinned });
  emitStatus();
  return pinned;
}

// ---------- External hooks (guest isolation + zero-Cloudflare Drive sync)
let guestCheckFn = null;
export function setDeepGuestCheck(fn) { guestCheckFn = typeof fn === 'function' ? fn : null; }

let driveHooks = { pushDoc: null, pullAll: null, readLock: null, writeLock: null };
export function setDeepDriveSyncHooks(hooks) {
  const fn = k => hooks && typeof hooks[k] === 'function' ? hooks[k] : null;
  driveHooks = { pushDoc: fn('pushDoc'), pullAll: fn('pullAll'), readLock: fn('readLock'), writeLock: fn('writeLock') };
}

// ---------- One device at a time (the Gemini key's daily limit is shared by all the owner's devices)
// A small "turn" file in Drive (ai_lock.json): { dev, on, at, day, calls }. The device indexing writes it about once a
// minute; another device waits while it is fresh, and takes over the day's call count when it starts, so the cap counts
// the calls of every device. readLock answers false when Drive cannot be used (then this device works alone).
const DEV_KEY = 'inkleaf.deepDev';
const LOCK_FRESH = 3 * 60e3, LOCK_BEAT = 60e3;
let devOverride = ''; // test switch: two pretend devices share one localStorage
export function _setDeepDev(id) { devOverride = id; }
export const _claimTurn = () => claimTurn();
export const _releaseTurn = () => writeTurn(false);
export function deepDeviceId() {
  if (devOverride) return devOverride;
  let id = '';
  try { id = localStorage.getItem(DEV_KEY) || ''; } catch {}
  if (!id) {
    id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    try { localStorage.setItem(DEV_KEY, id); } catch {}
  }
  return id;
}
let lockAt = 0; // when this device last wrote the turn file (0 = it does not hold the turn)
let lockWait = 0; // test switch: wait before reading the turn file back
export function _setLockWait(ms) { lockWait = ms; }
function takeSharedCalls(lock) {
  if (!lock || lock.day !== geminiDayKey()) return;
  const u = readDeepUsage();
  const n = Number(lock.calls) || 0;
  if (n > u.calls) { u.calls = n; saveDeepUsage(u); }
}
async function writeTurn(on) {
  if (!driveHooks.writeLock) return false;
  const u = readDeepUsage();
  const ok = await driveHooks.writeLock({ dev: deepDeviceId(), on, at: Date.now(), day: u.day, calls: u.calls }).catch(() => false);
  lockAt = on && ok ? Date.now() : 0;
  return ok;
}
// true = this device may index now; false = another device is indexing.
async function claimTurn() {
  if (!driveHooks.readLock || !driveHooks.writeLock) return true;
  if (lockAt && Date.now() - lockAt < LOCK_BEAT) return true; // written less than a minute ago
  const me = deepDeviceId();
  const busyElsewhere = l => l && l.on && l.dev !== me && Date.now() - (Number(l.at) || 0) < LOCK_FRESH;
  let cur = await driveHooks.readLock().catch(() => false);
  if (cur === false) return true; // no Drive here: work alone
  takeSharedCalls(cur);
  if (busyElsewhere(cur)) { lockAt = 0; return false; }
  const fresh = !lockAt; // just starting: read back, in case another device started at the same moment
  if (!(await writeTurn(true))) return true;
  if (fresh) {
    await new Promise(r => setTimeout(r, lockWait || 1500));
    cur = await driveHooks.readLock().catch(() => false);
    if (cur && cur.dev !== me && busyElsewhere(cur)) { lockAt = 0; return false; }
  }
  return true;
}

// Track open docs from editor events + tabs localStorage
const openDocs = new Set();
bus.on('editor-open', id => { if (id) openDocs.add(id); });
bus.on('editor-close', id => { if (id) openDocs.delete(id); });

function getOpenDocIds() {
  const s = new Set(openDocs);
  try {
    const tabs = JSON.parse(localStorage.getItem('inkleaf.tabs') || '[]');
    if (Array.isArray(tabs)) for (const id of tabs) if (typeof id === 'string' && id) s.add(id);
  } catch {}
  return s;
}

// ---------- Usage & quota tracking (PT day)
let selfReporting = false;
function readDeepUsage(now = Date.now()) {
  const day = geminiDayKey(now);
  const hw = getHwUsage();
  const hwCalls = Number(hw.calls) || 0;
  const hwDate = hw.date || '';
  let u = null;
  try { u = JSON.parse(localStorage.getItem(USAGE_KEY) || '{}'); } catch {}
  let changed = false;
  if (!u || u.day !== day) {
    u = { day, calls: 0, pages: 0, lastHwCalls: hwCalls, lastHwDate: hwDate };
    changed = true;
  } else if (!selfReporting) {
    if (u.lastHwDate === hwDate) {
      if (hwCalls > (u.lastHwCalls || 0)) {
        u.calls = (Number(u.calls) || 0) + (hwCalls - (u.lastHwCalls || 0));
        u.lastHwCalls = hwCalls;
        changed = true;
      } else if (hwCalls < (u.lastHwCalls || 0)) {
        u.lastHwCalls = hwCalls;
        changed = true;
      }
    } else {
      if (hwCalls > 0) u.calls = (Number(u.calls) || 0) + hwCalls;
      u.lastHwCalls = hwCalls;
      u.lastHwDate = hwDate;
      changed = true;
    }
  }
  if (changed) {
    try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch {}
  }
  return { day, calls: Number(u.calls) || 0, pages: Number(u.pages) || 0, lastHwCalls: u.lastHwCalls, lastHwDate: u.lastHwDate };
}

function saveDeepUsage(u) {
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch {}
}

function recordDeepCall() {
  const u = readDeepUsage();
  u.calls += 1;
  const hw = getHwUsage();
  u.lastHwCalls = Number(hw.calls) || 0;
  u.lastHwDate = hw.date || '';
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch {}
  return u;
}

function recordDeepPage() {
  const u = readDeepUsage();
  u.pages += 1;
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch {}
  return u;
}

function quotaInfo(now = Date.now()) {
  const du = readDeepUsage(now);
  const hw = getHwUsage();
  let ownLimit = 0;
  try { ownLimit = Number(localStorage.getItem('inkleaf.hwLimit')) || 0; } catch {}
  // A limit typed in Settings wins; then Google's own figure (learned from its "used up" answer); then the old guess.
  const limit = Math.max(10, ownLimit || learnedLimit() || Number(hw.limit) || DEFAULT_LIMIT);
  const usedCalls = du.calls;
  const capPct = getDeepCapPct(now);
  const maxAllowed = Math.floor(limit * (capPct / 100));
  const usedPct = Math.min(100, (usedCalls / limit) * 100);
  return {
    day: du.day,
    usedCalls,
    limit,
    usedPct,
    capPct,
    maxAllowed,
    canCall: usedCalls < maxAllowed
  };
}

// ---------- Normalization & offline lookup
function normTerm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const deepMem = new Map();
const deepKey = pageId => 'deep:' + pageId;

function hasDeepContent(rec) {
  if (!rec || rec.v !== DEEP_VER) return false;
  return Boolean(
    (rec.summary && String(rec.summary).trim()) ||
    (Array.isArray(rec.topics) && rec.topics.length) ||
    (Array.isArray(rec.terms) && rec.terms.length)
  );
}

export async function getDeepPage(pageId) {
  if (!pageId) return null;
  if (deepMem.has(pageId)) {
    const c = deepMem.get(pageId);
    return hasDeepContent(c) ? c : null;
  }
  try {
    const rec = await db.getMeta(deepKey(pageId));
    if (rec && rec.v === DEEP_VER) {
      deepMem.set(pageId, rec);
      return hasDeepContent(rec) ? rec : null;
    }
  } catch {}
  return null;
}

function termsMatch(tNorm, nq) {
  if (!tNorm || !nq) return false;
  if (tNorm === nq) return true;
  if (!nq.includes(' ') && !tNorm.includes(' ') && nq.length >= 4 && tNorm.length >= 4) {
    if (tNorm === nq + 's' || tNorm + 's' === nq) return true;
    if (tNorm === nq + 'es' || tNorm + 'es' === nq) return true;
    if (nq.endsWith('ies') && tNorm === nq.slice(0, -3) + 'y') return true;
    if (tNorm.endsWith('ies') && nq === tNorm.slice(0, -3) + 'y') return true;
  }
  return false;
}

export async function lookupDeepTerm(pageId, query, targetLang) {
  const nq = normTerm(query);
  if (!pageId || !nq) return null;
  const rec = await getDeepPage(pageId);
  if (!rec || !Array.isArray(rec.terms) || !rec.terms.length) return null;
  let match = null;
  for (const t of rec.terms) {
    if (!t) continue;
    const tn = t.norm || normTerm(t.term);
    if (tn === nq) { match = t; break; }
  }
  if (!match) {
    for (const t of rec.terms) {
      if (!t) continue;
      const tn = t.norm || normTerm(t.term);
      if (termsMatch(tn, nq)) { match = t; break; }
    }
  }
  if (!match) return null;
  const trMap = match.tr && typeof match.tr === 'object' ? match.tr : {};
  const translation = targetLang
    ? String(trMap[targetLang] || '').trim()
    : String(trMap[rec.lang] || Object.values(trMap)[0] || '').trim();
  return {
    term: String(match.term || query).trim(),
    meaning: String(match.meaning || '').trim(),
    translation,
    summary: String(rec.summary || '').trim(),
    topics: Array.isArray(rec.topics) ? rec.topics : []
  };
}

// ---------- Page text & eligibility helpers
function hasImagesOrPdf(pg) {
  if (!pg) return false;
  if (pg.bg && pg.bg.a) return true;
  if (pg.pdf && !pg.tpl && pg.pdf.a) return true;
  for (const it of pg.items || []) {
    if (it.t === 'im' && it.a) return true;
    if (it.t === 'nt' && Array.isArray(it.ph) && it.ph.length) return true;
  }
  return false;
}

function directItemChars(pg) {
  let len = 0;
  for (const it of pg.items || []) {
    if (it.t === 'tx' && it.s) len += it.s.trim().length;
    else if (it.t === 'nt') {
      const s = R.noteText(it);
      if (s) len += s.trim().length;
    } else if (it.t === 'tb' && Array.isArray(it.cells)) {
      for (const row of it.cells) {
        if (!Array.isArray(row)) continue;
        for (const cell of row) {
          const s = typeof cell === 'string' ? cell : (cell && cell.t) || '';
          if (s) len += s.trim().length;
        }
      }
    }
  }
  return len;
}

function pageOcrTargets(pg) {
  const out = [];
  for (const it of pg.items || []) {
    if (it.t === 'im' && it.a) {
      out.push({
        kind: 'im',
        key: 'ocr_im:' + it.a + ':' + (it.r || 0) + ':' + (it.cr ? it.cr.join(',') : '0'),
        it
      });
    }
  }
  if (pg.bg && pg.bg.a) {
    out.push({ kind: 'bg', key: 'ocr_bg:' + pg.bg.a, bgAsset: pg.bg.a });
  } else if (pg.pdf && !pg.tpl && pg.pdf.a) {
    out.push({ kind: 'pdf', key: 'ocr_pdf:' + pg.pdf.a + ':' + pg.pdf.i, pdf: pg.pdf });
  }
  return out;
}

async function isPageNearlyEmptySyncCheck(pg) {
  if (hasImagesOrPdf(pg)) return false;
  let chars = directItemChars(pg);
  if (chars >= 20) return false;
  const hw = pg.hw || (await pageIndex(pg.id, pg).catch(() => null));
  if (hw && Array.isArray(hw.r)) {
    for (const r of hw.r) if (r && r.t) chars += r.t.trim().length;
  }
  return chars < 20;
}

function isDeepUpToDate(rec, pg) {
  return !!(rec && rec.v === DEEP_VER && rec.pm === (pg.modified || 0));
}

function docPriority(doc, pinnedSet, openSet) {
  if (pinnedSet.has(doc.id)) return { tier: 1, tierLabel: 'Pinned' };
  const localOpened = (() => { try { return Number(localStorage.getItem('inkleaf.opened.' + doc.id) || 0); } catch { return 0; } })();
  const opened = Math.max(localOpened, Number(doc.lastOpened) || 0);
  if (openSet.has(doc.id) || doc.fav || opened > 0) return { tier: 2, tierLabel: openSet.has(doc.id) ? 'Open' : doc.fav ? 'Favourite' : 'Recent' };
  return { tier: 3, tierLabel: 'Library' };
}

function orderedDocPages(doc, allDocPages) {
  const live = (allDocPages || []).filter(p => !p.deleted && !p.trashed);
  const byId = new Map(live.map(p => [p.id, p]));
  const out = [];
  for (const pid of doc.pages || []) {
    const p = byId.get(pid);
    if (p) { out.push(p); byId.delete(pid); }
  }
  for (const p of byId.values()) out.push(p);
  return out;
}

async function eligibleDocsAndPages() {
  const [docs, pages] = await Promise.all([db.all('docs'), db.all('pages')]);
  const pagesByDoc = new Map();
  for (const p of pages) {
    if (!p || p.deleted || p.trashed || !p.docId) continue;
    if (!pagesByDoc.has(p.docId)) pagesByDoc.set(p.docId, []);
    pagesByDoc.get(p.docId).push(p);
  }
  const pinnedSet = new Set(getDeepPins());
  const openSet = getOpenDocIds();
  const eligibleDocs = docs.filter(d =>
    d && !d.deleted && !d.trashed && !d.sys &&
    d.id !== 'sys-elements' && d.id !== 'sys-templates' &&
    !(guestCheckFn && guestCheckFn(d))
  );
  eligibleDocs.sort((a, b) => {
    const pa = docPriority(a, pinnedSet, openSet);
    const pb = docPriority(b, pinnedSet, openSet);
    if (pa.tier !== pb.tier) return pa.tier - pb.tier;
    const ta = Math.max(
      (() => { try { return Number(localStorage.getItem('inkleaf.opened.' + a.id) || 0); } catch { return 0; } })(),
      Number(a.lastOpened) || 0, editedAt(a), Number(a.modified) || 0, Number(a.created) || 0
    );
    const tb = Math.max(
      (() => { try { return Number(localStorage.getItem('inkleaf.opened.' + b.id) || 0); } catch { return 0; } })(),
      Number(b.lastOpened) || 0, editedAt(b), Number(b.modified) || 0, Number(b.created) || 0
    );
    return tb - ta;
  });
  return { eligibleDocs, pagesByDoc, pinnedSet, openSet };
}

export async function buildDeepQueue() {
  const { eligibleDocs, pagesByDoc, pinnedSet, openSet } = await eligibleDocsAndPages();
  const queue = [];
  for (const doc of eligibleDocs) {
    const pri = docPriority(doc, pinnedSet, openSet);
    const pgs = orderedDocPages(doc, pagesByDoc.get(doc.id));
    for (let i = 0; i < pgs.length; i++) {
      const pg = pgs[i];
      const existing = deepMem.has(pg.id) ? deepMem.get(pg.id) : await db.getMeta(deepKey(pg.id)).catch(() => null);
      if (existing && existing.v === DEEP_VER) deepMem.set(pg.id, existing);
      if (isDeepUpToDate(existing, pg)) continue;
      if (await isPageNearlyEmptySyncCheck(pg)) continue;
      queue.push({
        pageId: pg.id,
        docId: doc.id,
        docTitle: doc.title || 'Untitled',
        pageIndex: i,
        totalPages: pgs.length,
        tier: pri.tier,
        tierLabel: pri.tierLabel,
        pinned: pri.tier === 1
      });
    }
  }
  return queue;
}

export async function getDeepQueueOverview() {
  const { eligibleDocs, pagesByDoc, pinnedSet, openSet } = await eligibleDocsAndPages();
  const docsOut = [];
  let totalIndexable = 0, totalIndexed = 0, totalPending = 0;
  for (const doc of eligibleDocs) {
    const pri = docPriority(doc, pinnedSet, openSet);
    const pgs = orderedDocPages(doc, pagesByDoc.get(doc.id));
    let indexable = 0, indexed = 0, pending = 0;
    for (const pg of pgs) {
      const existing = deepMem.has(pg.id) ? deepMem.get(pg.id) : await db.getMeta(deepKey(pg.id)).catch(() => null);
      if (existing && existing.v === DEEP_VER) deepMem.set(pg.id, existing);
      if (isDeepUpToDate(existing, pg)) {
        if (hasDeepContent(existing)) { indexable++; indexed++; }
        continue;
      }
      if (await isPageNearlyEmptySyncCheck(pg)) continue;
      indexable++;
      pending++;
    }
    totalIndexable += indexable;
    totalIndexed += indexed;
    totalPending += pending;
    if (indexable > 0 || pri.tier === 1) {
      docsOut.push({
        docId: doc.id,
        title: doc.title || 'Untitled',
        tier: pri.tier,
        tierLabel: pri.tierLabel,
        pinned: pri.tier === 1,
        indexable,
        indexed,
        pending
      });
    }
  }
  return { docs: docsOut, totalIndexable, totalIndexed, totalPending };
}

// ---------- Reading the Study Packs back (study guide of a notebook, topics of all notebooks)
const SEEN_KEY = 'inkleaf.deepSeen'; // this device has Study Packs: the library shows "Topics"
const markSeen = () => { try { localStorage.setItem(SEEN_KEY, '1'); } catch {} };
export function hasDeepIndex() { try { return localStorage.getItem(SEEN_KEY) === '1'; } catch { return false; } }

// Every live page of a notebook in its order, with its Study Pack (rec null = not indexed yet; stale = written on
// after it was indexed).
export async function deepDocPages(docId) {
  const doc = await db.get('docs', docId);
  if (!doc) return null;
  const pgs = orderedDocPages(doc, await db.byDoc(docId));
  const pages = [];
  for (let i = 0; i < pgs.length; i++) {
    const pg = pgs[i], rec = await getDeepPage(pg.id);
    pages.push({ pg, num: i + 1, rec, stale: !!rec && rec.pm !== (pg.modified || 0) });
  }
  return { doc, pages };
}

// Every indexed page of every notebook (not friends' notebooks): [{ docId, title, pageId, num, rec }].
export async function deepIndexedPages() {
  const { eligibleDocs, pagesByDoc } = await eligibleDocsAndPages();
  const out = [];
  for (const doc of eligibleDocs) {
    const pgs = orderedDocPages(doc, pagesByDoc.get(doc.id));
    for (let i = 0; i < pgs.length; i++) {
      const rec = await getDeepPage(pgs[i].id);
      if (rec) out.push({ docId: doc.id, title: doc.title || 'Untitled', pageId: pgs[i].id, num: i + 1, rec });
    }
  }
  if (out.length) markSeen();
  return out;
}

// Topics (and key words) of those pages grouped by their normalised name, most pages first. q filters.
export function groupTopics(entries, q = '') {
  const nq = normTerm(q);
  const groups = new Map();
  const add = (kind, label, e) => {
    const k = kind + ':' + normTerm(label);
    if (k.length <= kind.length + 1) return;
    if (nq && !normTerm(label).includes(nq)) return;
    let g = groups.get(k);
    if (!g) { g = { kind, label, names: new Map(), pages: [] }; groups.set(k, g); }
    g.names.set(label, (g.names.get(label) || 0) + 1);
    if (!g.pages.some(p => p.pageId === e.pageId)) g.pages.push(e);
  };
  for (const e of entries) {
    for (const t of e.rec.topics || []) add('topic', String(t || '').trim(), e);
    for (const t of e.rec.terms || []) if (t && t.term) add('term', String(t.term).trim(), e);
  }
  const list = [...groups.values()].map(g => ({ ...g, label: [...g.names].sort((a, b) => b[1] - a[1])[0][0] }));
  list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'topic' ? -1 : 1) || b.pages.length - a.pages.length || a.label.localeCompare(b.label, undefined, { numeric: true })); // Article 21 before Article 226
  return list;
}

// ---------- Direct Gemini calls (direct API key only, zero Cloudflare worker endpoints)
function parseJsonBlock(raw) {
  const clean = String(raw || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/, '')
    .replace(/```$/g, '')
    .trim();
  return JSON.parse(clean);
}

// null = the answer was not a JSON list (not saved, so the page is tried again); [] = no text on it.
function parseOcrLines(raw) {
  let arr;
  try { arr = parseJsonBlock(raw); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  return arr.map(it => {
    const t = String((it && it.t) || '').trim();
    const b = Array.isArray(it && it.b) && it.b.length === 4 ? it.b.map(Number) : null;
    if (!t || !b || b.some(v => !Number.isFinite(v))) return null;
    const y0 = Math.max(0, Math.min(1000, b[0])), x0 = Math.max(0, Math.min(1000, b[1]));
    const y1 = Math.max(0, Math.min(1000, b[2])), x1 = Math.max(0, Math.min(1000, b[3]));
    return x1 > x0 && y1 > y0 ? { t, b: [y0, x0, y1, x1] } : null;
  }).filter(Boolean);
}

async function callGeminiDirect(payload) {
  const key = (() => { try { return (localStorage.getItem(GEMINI_KEY) || '').trim(); } catch { return ''; } })();
  if (!key) {
    const e = new Error('Add your Gemini API key in Settings to use Deep Indexing.');
    e.code = 'no-gemini-key';
    throw e;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const e = new Error('Offline. Deep Indexing paused.');
    e.code = 'offline';
    throw e;
  }
  const q = quotaInfo();
  if (!q.canCall) {
    const e = new Error(`Daily cap (${q.capPct}%) reached. Paused until PT reset or boost window.`);
    e.code = 'cap';
    throw e;
  }

  let currentModel;
  while ((currentModel = deepModel())) {
    await paceCalls();
    if (stopped) throw Object.assign(new Error('stopped'), { code: 'stopped' });
    let res;
    try {
      res = await countedFetch(fetch, `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (netErr) {
      const e = new Error('Network error reaching Gemini.');
      e.code = 'network';
      e.cause = netErr;
      throw e;
    }

    if (res.ok) {
      const j = await res.json().catch(() => null);
      const raw = (j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '').trim();
      if (raw) {
        selfReporting = true;
        try {
          recordHwCall(0);
          recordDeepCall();
        } finally {
          selfReporting = false;
        }
        return raw;
      }
      // An empty answer (Google held it back): the page is tried again next run, not with every other model now.
      throw Object.assign(new Error('Gemini gave an empty answer; this page is tried again next time.'), { code: 'bad-answer' });
    }

    if (res.status === 404) { absentModels.add(currentModel); continue; }
    if (res.status === 429) {
      const a = await readLimitAnswer(res);
      if (a.perDay) { markSpent(currentModel, a.dayLimit); continue; } // this model is done for today: the next Lite one
      const e = new Error('Google asks to slow down (too many calls in a minute).');
      e.code = 'rate-limit';
      e.waitMs = Math.min(10 * 60e3, Math.max(minRateWait, a.waitMs ? a.waitMs + 2000 : 60e3));
      throw e;
    }
    if (res.status === 500 || res.status === 503) {
      const e = new Error('Gemini is busy just now.');
      e.code = 'rate-limit';
      e.waitMs = 60e3;
      throw e;
    }

    const errText = await res.text().catch(() => '');
    const e = new Error(`Gemini API rejected request (${res.status}). ${errText.slice(0, 120)}`.trim());
    e.code = res.status === 400 || res.status === 401 || res.status === 403 ? 'bad-gemini-key' : 'gemini-error';
    e.status = res.status;
    throw e;
  }

  const e = new Error('Google says the free daily limit of the Lite models is used up.');
  e.code = 'day-used';
  throw e;
}

// ---------- Rendering targets (max 1400px, zero temp canvases, page.cleanup())
async function renderTargetForOcr(pg, target) {
  const maxSide = 1400;
  if (target.it || target.bgAsset) {
    const assetId = target.it ? target.it.a : target.bgAsset;
    const img = await R.loadImage(assetId).catch(() => null);
    if (!img) return null;
    const it = target.it || { w: pg.w, h: pg.h, r: 0, cr: null };
    const cr = it.cr || [0, 0, 1, 1], nw = img.naturalWidth, nh = img.naturalHeight, r = it.r || 0;
    const s = Math.min(maxSide / Math.max(it.w, it.h), 4);
    const cw = Math.max(16, Math.round(it.w * s)), ch = Math.max(16, Math.round(it.h * s));
    const dw = r % 2 ? ch : cw, dh = r % 2 ? cw : ch;
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    try {
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingQuality = 'high';
      ctx.translate(cw / 2, ch / 2);
      if (r) ctx.rotate(r * Math.PI / 2);
      ctx.drawImage(img, cr[0] * nw, cr[1] * nh, cr[2] * nw, cr[3] * nh, -dw / 2, -dh / 2, dw, dh);
      return c.toDataURL('image/jpeg', 0.86).split(',')[1] || '';
    } finally {
      c.width = c.height = 0;
    }
  }
  if (target.pdf) {
    const rs = Math.min(2.5, maxSide / Math.max(pg.w, pg.h));
    const c = await renderPdfPage(target.pdf.a, target.pdf.i, rs, () => stopped, null, true).catch(() => null);
    if (!c) return null;
    const out = document.createElement('canvas');
    try {
      out.width = c.width; out.height = c.height;
      const g = out.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, out.width, out.height);
      g.drawImage(c, 0, 0);
      return out.toDataURL('image/jpeg', 0.86).split(',')[1] || '';
    } finally {
      c.width = c.height = 0;
      out.width = out.height = 0;
    }
  }
  return null;
}

async function ensureOcrLines(pg, target) {
  const existing = await db.getMeta(target.key).catch(() => null);
  if (Array.isArray(existing)) return existing;
  const b64 = await renderTargetForOcr(pg, target);
  if (!b64) return null;
  const prompt = 'Read all printed or handwritten text lines in this image in reading order. Return ONLY a valid JSON array of objects, each with "t" (exact text on that line) and "b" ([ymin, xmin, ymax, xmax] bounding box normalized from 0 to 1000). Return [] if there is no readable text.';
  const raw = await callGeminiDirect({
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: b64 } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json' }
  });
  const lines = parseOcrLines(raw);
  if (!lines) throw Object.assign(new Error('Gemini gave an answer that could not be read; this page is tried again next time.'), { code: 'bad-answer' });
  await db.setMeta(target.key, lines).catch(() => {});
  return lines;
}

async function gatherPageText(pg) {
  const parts = [];
  for (const it of pg.items || []) {
    if (it.t === 'tx' && it.s && it.s.trim()) parts.push(it.s.trim());
    else if (it.t === 'nt') {
      const s = R.noteText(it);
      if (s && s.trim()) parts.push(s.trim());
    } else if (it.t === 'tb' && Array.isArray(it.cells)) {
      const rowTexts = [];
      for (const row of it.cells) {
        if (!Array.isArray(row)) continue;
        const cells = row.map(c => (typeof c === 'string' ? c : (c && c.t) || '').trim()).filter(Boolean);
        if (cells.length) rowTexts.push(cells.join(' | '));
      }
      if (rowTexts.length) parts.push(rowTexts.join('\n'));
    }
  }

  const hw = pg.hw || (await pageIndex(pg.id, pg).catch(() => null));
  if (hw && Array.isArray(hw.r)) {
    const hwLines = hw.r.map(r => r && r.t ? r.t.trim() : '').filter(Boolean);
    if (hwLines.length) parts.push(hwLines.join('\n'));
  }

  let pdfHasText = false;
  if (pg.pdf && !pg.tpl && pg.pdf.a) {
    try {
      const { pageText } = await loadPdfTools();
      const pt = await pageText(pg.pdf.a, pg.pdf.i);
      const textStr = (pt && Array.isArray(pt.parts) ? pt.parts.map(p => p.t).join(' ') : (pt && pt.s) || '').replace(/\s+/g, ' ').trim();
      if (textStr.length >= 25) {
        parts.push(textStr);
        pdfHasText = true;
      }
    } catch { /* PDF asset might not be local or page might be image-only */ }
  }

  // missing = a PDF or picture of this page is not on this device yet (not downloaded): the page is then left for a
  // later run instead of being saved as "nothing on it" for good.
  let missing = false;
  for (const tg of pageOcrTargets(pg)) {
    if (tg.kind === 'pdf' && pdfHasText) continue;
    const lines = await ensureOcrLines(pg, tg);
    if (!lines) { missing = true; continue; }
    if (lines.length) {
      const joined = lines.map(l => l.t).join('\n').trim();
      if (joined) parts.push(joined);
    }
  }

  return { text: parts.join('\n\n').trim(), missing };
}

async function generateStudyPack(pg, docTitle, pageNum, text, targetLang) {
  const tName = langLabel(targetLang);
  const prompt = `You are building an offline study index for a student's notebook page.
Notebook: "${String(docTitle || 'Notebook').slice(0, 80)}" (Page ${pageNum})
Target translation language: ${tName} (ISO code: "${targetLang}")

Analyze the page content below and return ONLY a single valid JSON object with these exact keys:
{
  "summary": "2 to 4 concise sentences summarizing the main ideas on this page in plain English.",
  "topics": ["short topic 1", "short topic 2"],
  "terms": [
    {
      "term": "exact key term, concept, or difficult word from the page",
      "meaning": "simple, student-friendly explanation in English (at most 35 words)",
      "tr": { "${targetLang}": "natural translation in ${tName}" }
    }
  ]
}
Rules:
- Include 2 to 6 concise topics.
- Include 4 to 18 important terms/phrases/words actually present or central to the page.
- Return ONLY JSON (no markdown fences or commentary).

Page content:
${text.slice(0, 14000)}`;

  const raw = await callGeminiDirect({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
  });
  const parsed = parseJsonBlock(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid Study Pack JSON');

  const summary = String(parsed.summary || '').trim();
  const topics = Array.isArray(parsed.topics)
    ? parsed.topics.map(t => String(t || '').trim()).filter(Boolean).slice(0, 8)
    : [];
  const terms = [];
  const seenNorm = new Set();
  if (Array.isArray(parsed.terms)) {
    for (const item of parsed.terms) {
      if (!item || typeof item !== 'object') continue;
      const term = String(item.term || '').trim();
      const norm = normTerm(term);
      if (!term || !norm || seenNorm.has(norm)) continue;
      seenNorm.add(norm);
      const meaning = String(item.meaning || '').trim();
      const tr = {};
      if (item.tr && typeof item.tr === 'object') {
        for (const [k, v] of Object.entries(item.tr)) {
          const val = String(v || '').trim();
          if (k && val) tr[k] = val;
        }
      }
      terms.push({ term, norm, meaning, tr });
      if (terms.length >= 24) break;
    }
  }
  return {
    v: DEEP_VER,
    pm: pg.modified || 0,
    lang: targetLang,
    updatedAt: Date.now(),
    summary,
    topics,
    terms
  };
}

// ---------- Wake Lock & Battery safety
let wakeLock = null;
async function acquireWakeLock() {
  if (wakeLock || !running || !getDeepPrefs().wakeLock) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (typeof navigator === 'undefined' || !navigator.wakeLock || !navigator.wakeLock.request) return;
  try {
    const wl = await navigator.wakeLock.request('screen');
    if (!running || !getDeepPrefs().wakeLock) { wl.release().catch(() => {}); return; }
    wakeLock = wl;
    wl.addEventListener('release', () => { if (wakeLock === wl) wakeLock = null; emitStatus(); });
    emitStatus();
  } catch { /* unsupported or blocked */ }
}

async function releaseWakeLock() {
  if (!wakeLock) return;
  const wl = wakeLock;
  wakeLock = null;
  try { await wl.release(); } catch {}
  emitStatus();
}

async function isLowBatteryPaused() {
  if (!getDeepPrefs().batteryPause) return false;
  if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') return false;
  try {
    const bat = await navigator.getBattery();
    return Boolean(bat && !bat.charging && typeof bat.level === 'number' && bat.level < 0.20);
  } catch { return false; }
}

// ---------- Background runner & status
let running = false;
let stopped = true;
let state = 'idle'; // 'idle' | 'working' | 'paused' | 'error'
let pauseReason = '';
let statusErr = '';
let sessionDone = 0;
let sessionSkipped = 0; // pages left for later: their PDF or picture is not on this device yet
const RATE_WAIT = 60e3; // Google asked to slow down without saying how long
let rateUntil = 0;
let rateWhy = '';

const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// Why indexing waits at its cap, and until when (in the device's own time: 1:30 PM in India in winter).
function capWaitText(q, now = Date.now()) {
  const resetAt = now + msUntilGeminiReset(now);
  const boostAt = resetAt - 3.5 * 3600e3;
  const used = `${q.usedCalls} of ${q.limit} Gemini calls used today (indexing may use ${q.capPct}% now).`;
  if (getDeepPrefs().boost && q.capPct < BOOST_CAP && boostAt > now) return `Waiting: ${used} Goes on at ${clock(boostAt)}, in the last hours before the reset at ${clock(resetAt)}.`;
  return `Waiting: ${used} Goes on after the reset at ${clock(resetAt)}.`;
}
let queueLeft = 0;
let queueTotal = 0;
let currentDocId = '';
let currentDocTitle = '';
let currentPageNum = 0;

const pushTimers = new Map();
function scheduleDrivePush(docId) {
  if (!docId || !driveHooks.pushDoc) return;
  clearTimeout(pushTimers.get(docId));
  pushTimers.set(docId, setTimeout(() => {
    pushTimers.delete(docId);
    if (driveHooks.pushDoc) driveHooks.pushDoc(docId).catch(() => {});
  }, 3500));
}

function flushDrivePushes() {
  if (!driveHooks.pushDoc) { pushTimers.clear(); return; }
  for (const [docId, tid] of pushTimers) {
    clearTimeout(tid);
    pushTimers.delete(docId);
    driveHooks.pushDoc(docId).catch(() => {});
  }
}

function emitStatus() {
  bus.emit('deep-status', getDeepStatus());
}

export function getDeepStatus() {
  const now = Date.now();
  const q = quotaInfo(now);
  return {
    state,
    running,
    done: sessionDone,
    skipped: sessionSkipped,
    left: queueLeft,
    total: queueTotal,
    currentDocId,
    currentDocTitle,
    currentPageNum,
    err: statusErr,
    pauseReason,
    usedCalls: q.usedCalls,
    limit: q.limit,
    usedPct: q.usedPct,
    capPct: q.capPct,
    day: q.day,
    msUntilReset: msUntilGeminiReset(now),
    boostWindow: isPreResetBoostWindow(now),
    wakeLockActive: !!wakeLock,
    prefs: getDeepPrefs()
  };
}

let sleepCancel = null;
function interruptibleWait(ms) {
  return new Promise(res => {
    const t = setTimeout(() => { sleepCancel = null; res(); }, ms);
    sleepCancel = () => { clearTimeout(t); sleepCancel = null; res(); };
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && running) {
      acquireWakeLock();
      if (sleepCancel) sleepCancel();
    }
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (running && sleepCancel) sleepCancel();
  });
}

export async function startDeepIndexing(opts = {}) {
  if (running) return getDeepStatus();
  autoRun = !!(opts && opts.auto);
  windowEnded = false;
  const key = (() => { try { return (localStorage.getItem(GEMINI_KEY) || '').trim(); } catch { return ''; } })();
  if (!key) {
    state = 'error';
    statusErr = 'Add your Gemini API key in Settings (Handwriting search) first.';
    pauseReason = 'no-key';
    emitStatus();
    return getDeepStatus();
  }

  running = true;
  stopped = false;
  state = 'working';
  statusErr = '';
  pauseReason = '';
  sessionDone = 0;
  sessionSkipped = 0;
  await acquireWakeLock();
  emitStatus();

  (async () => {
    try {
      const initialQueue = await buildDeepQueue();
      queueTotal = initialQueue.length;
      queueLeft = initialQueue.length;
      if (!initialQueue.length) {
        state = 'idle';
        emitStatus();
        return;
      }

      const prefsDoc = await db.getMeta('prefs').catch(() => null);
      const targetLang = (prefsDoc && prefsDoc.tlang) || 'hi';

      for (let idx = 0; idx < initialQueue.length; idx++) {
        if (stopped) break;

        // Pause guards before touching a page. Each one WAITS (the run never ends by itself on a limit): the owner's
        // plan is to start it and let it use what is left of the day before Google's reset.
        while (!stopped) {
          if (autoRun && !isPreResetBoostWindow()) { // started by itself: ends with its window
            stopped = true;
            windowEnded = true;
            break;
          }
          if (typeof navigator !== 'undefined' && !navigator.onLine) {
            state = 'paused'; pauseReason = 'offline'; statusErr = 'Offline. Waiting to resume…';
            emitStatus();
            await interruptibleWait(10000);
            continue;
          }
          if (await isLowBatteryPaused()) {
            state = 'paused'; pauseReason = 'battery'; statusErr = 'Paused: battery below 20% and unplugged.';
            emitStatus();
            await interruptibleWait(20000);
            continue;
          }
          if (!(await claimTurn())) {
            state = 'paused'; pauseReason = 'other-device';
            statusErr = 'Your other device is indexing now (the daily limit is shared). This one waits and takes over when it stops.';
            emitStatus();
            await interruptibleWait(60000);
            continue;
          }
          if (Date.now() < rateUntil) {
            state = 'paused'; pauseReason = 'rate-limit';
            statusErr = `${rateWhy} Goes on at ${clock(rateUntil)}.`;
            emitStatus();
            await interruptibleWait(Math.min(30000, rateUntil - Date.now()));
            continue;
          }
          rateUntil = 0;
          if (!deepModel()) { // Google said every Lite model's daily limit is used up: wait for its reset
            const resetAt = Date.now() + msUntilGeminiReset();
            state = 'paused'; pauseReason = 'day-used';
            const lim = learnedLimit();
            statusErr = `Google's free daily limit for indexing is used up${lim ? ` (${lim} calls a day)` : ''}. Goes on after the reset at ${clock(resetAt)}.`;
            emitStatus();
            await interruptibleWait(Math.min(60000, Math.max(1000, resetAt - Date.now() + 5000)));
            continue;
          }
          const q = quotaInfo();
          if (!q.canCall) {
            state = 'paused'; pauseReason = 'cap';
            statusErr = capWaitText(q);
            emitStatus();
            await interruptibleWait(30000);
            continue;
          }
          break;
        }
        if (stopped) break;

        const item = initialQueue[idx];
        queueLeft = initialQueue.length - idx;
        currentDocId = item.docId;
        currentDocTitle = item.docTitle;
        currentPageNum = item.pageIndex + 1;
        state = 'working';
        pauseReason = '';
        statusErr = '';
        emitStatus();

        const pg = await db.get('pages', item.pageId);
        if (!pg || pg.deleted || pg.trashed) continue;
        const existing = await db.getMeta(deepKey(pg.id)).catch(() => null);
        if (isDeepUpToDate(existing, pg)) continue;

        try {
          const { text, missing } = await gatherPageText(pg);
          if (stopped) break;

          if (missing) {
            sessionSkipped++; // its PDF/picture is not on this device yet: tried again on a later run
          } else if (!text || text.length < 20) {
            const emptyRec = {
              v: DEEP_VER,
              pm: pg.modified || 0,
              lang: targetLang,
              updatedAt: Date.now(),
              summary: '',
              topics: [],
              terms: []
            };
            await db.setMeta(deepKey(pg.id), emptyRec);
            deepMem.set(pg.id, emptyRec);
          } else {
            const rec = await generateStudyPack(pg, item.docTitle, item.pageIndex + 1, text, targetLang);
            if (stopped) break;
            await db.setMeta(deepKey(pg.id), rec);
            deepMem.set(pg.id, rec);
            recordDeepPage();
            if (hasDeepContent(rec)) markSeen();
            scheduleDrivePush(pg.docId);
            bus.emit('deep-page', { id: pg.id, docId: pg.docId });
          }
          if (!missing) sessionDone++;
        } catch (err) {
          if (stopped || (err && err.code === 'stopped')) break;
          if (err && (err.code === 'no-gemini-key' || err.code === 'bad-gemini-key')) {
            state = 'error';
            pauseReason = err.code;
            statusErr = err.message;
            break;
          }
          // The limit was reached in the middle of this page: wait (the guards above) and do the same page again.
          // Pictures it already read are kept, so nothing is asked twice.
          if (err && (err.code === 'cap' || err.code === 'rate-limit' || err.code === 'day-used')) {
            if (err.code === 'rate-limit') { rateUntil = Date.now() + (err.waitMs || RATE_WAIT); rateWhy = err.message; }
            idx--;
            continue;
          }
          statusErr = (err && err.message) || 'Page indexing error';
        }

        queueLeft = Math.max(0, initialQueue.length - idx - 1);
        emitStatus();
        await interruptibleWait(60);
      }
    } finally {
      running = false;
      currentDocId = '';
      currentDocTitle = '';
      currentPageNum = 0;
      if (stopped || state === 'working') {
        state = 'idle';
        if (stopped) { pauseReason = ''; statusErr = windowEnded ? 'Stopped by itself: the last hours before the reset are over.' : ''; }
      }
      autoRun = false;
      if (lockAt) await writeTurn(false); // let another device take over at once
      await releaseWakeLock();
      flushDrivePushes();
      emitStatus();
    }
  })();

  return getDeepStatus();
}

// ---------- Starting by itself (owner, 2026-12-08: "build all")
// In the last 3.5 h before Google's reset, while Inkleaf is open on screen and the device is charging, indexing starts
// by itself (once a day: if the owner presses Stop it stays stopped). Such a run ends when that window ends, so it
// never eats into the new day. iPad browsers tell no battery state, so there it is started by hand.
const AUTO_DAY_KEY = 'inkleaf.deepAutoDay';
let autoRun = false, windowEnded = false;
let autoT = null;
// Why it may not start now ('' = it may). Pure, so the check can try every case.
export function autoStartBlock(env) {
  const { now = Date.now(), prefs = getDeepPrefs(), running: r = false, hasKey, visible, online, charging, autoDay, canCall } = env || {};
  if (r) return 'running';
  if (!prefs.autoStart || !prefs.boost) return 'off';
  if (!hasKey) return 'no-key';
  if (!isPreResetBoostWindow(now)) return 'not-window';
  if (autoDay === geminiDayKey(now)) return 'done-today';
  if (!visible) return 'hidden';
  if (!online) return 'offline';
  if (charging !== true) return 'not-charging';
  if (!canCall) return 'nothing-left';
  return '';
}
async function charging() {
  if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') return null;
  try { const b = await navigator.getBattery(); return !!b.charging; } catch { return null; }
}
async function autoTick() {
  if (typeof window === 'undefined' || window.__noDeepAuto) return;
  let autoDay = '', hasKey = false;
  try { autoDay = localStorage.getItem(AUTO_DAY_KEY) || ''; hasKey = !!(localStorage.getItem(GEMINI_KEY) || '').trim(); } catch {}
  const env = {
    running, hasKey, autoDay,
    visible: document.visibilityState === 'visible', online: navigator.onLine,
    canCall: quotaInfo().canCall, charging: null
  };
  if (autoStartBlock({ ...env, charging: true })) return; // cheap checks first
  env.charging = await charging();
  if (autoStartBlock(env)) return;
  try { localStorage.setItem(AUTO_DAY_KEY, geminiDayKey()); } catch {}
  await startDeepIndexing({ auto: true });
}
export function initDeepAuto() {
  if (autoT || typeof window === 'undefined') return;
  autoT = setInterval(autoTick, 60e3);
  setTimeout(autoTick, 20e3);
}

export async function stopDeepIndexing() {
  stopped = true;
  if (sleepCancel) sleepCancel();
  if (!running) {
    state = 'idle';
    pauseReason = '';
    statusErr = '';
    await releaseWakeLock();
    emitStatus();
  }
  return getDeepStatus();
}

// ---------- Zero-Cloudflare Google Drive bundle helpers
export async function getDeepDocBundleData(docId) {
  if (!docId) return null;
  const doc = await db.get('docs', docId);
  if (!doc || doc.deleted || doc.trashed || doc.sys || doc.id === 'sys-elements' || doc.id === 'sys-templates') return null;
  if (guestCheckFn && guestCheckFn(doc)) return null;

  const pages = (await db.byDoc(docId)).filter(p => !p.deleted && !p.trashed);
  const deepPages = {};
  const ocrMap = {};
  let maxM = 0;

  for (const pg of pages) {
    const rec = await db.getMeta(deepKey(pg.id)).catch(() => null);
    if (rec && rec.v === DEEP_VER) {
      deepPages[pg.id] = rec;
      if ((rec.updatedAt || 0) > maxM) maxM = rec.updatedAt || 0;
    }
    for (const tg of pageOcrTargets(pg)) {
      if (tg.key in ocrMap) continue;
      const lines = await db.getMeta(tg.key).catch(() => null);
      if (Array.isArray(lines)) {
        ocrMap[tg.key] = lines;
        if (!maxM) maxM = pg.modified || Date.now();
      }
    }
  }

  if (!Object.keys(deepPages).length && !Object.keys(ocrMap).length) return null;
  return {
    v: DEEP_VER,
    docId,
    m: maxM || Date.now(),
    pages: deepPages,
    ocr: ocrMap
  };
}

export async function applyDeepDocBundleData(bundle) {
  if (!bundle || !bundle.docId) return false;
  let changed = false;

  if (bundle.pages && typeof bundle.pages === 'object') {
    for (const [pageId, rec] of Object.entries(bundle.pages)) {
      if (!rec || rec.v !== DEEP_VER) continue;
      const cur = await db.getMeta(deepKey(pageId)).catch(() => null);
      const curEmpty = !hasDeepContent(cur);
      const inHas = hasDeepContent(rec);
      const newer = !cur || (rec.updatedAt || 0) > (cur.updatedAt || 0) || (rec.pm || 0) > (cur.pm || 0) || (curEmpty && inHas);
      if (newer) {
        await db.setMeta(deepKey(pageId), rec);
        deepMem.set(pageId, rec);
        changed = true;
        if (inHas) markSeen();
      }
    }
  }

  if (bundle.ocr && typeof bundle.ocr === 'object') {
    for (const [key, lines] of Object.entries(bundle.ocr)) {
      if (!/^(ocr_bg:|ocr_pdf:|ocr_im:)/.test(key) || !Array.isArray(lines)) continue;
      const cur = await db.getMeta(key).catch(() => null);
      if (!Array.isArray(cur) || (!cur.length && lines.length)) {
        await db.setMeta(key, lines);
        changed = true;
      }
    }
  }

  if (changed) bus.emit('deep-synced', { docId: bundle.docId });
  return changed;
}

export async function syncDeepDriveAll() {
  let pulled = false, pushed = 0;
  if (driveHooks.pullAll) pulled = Boolean(await driveHooks.pullAll());
  if (driveHooks.pushDoc) {
    const docs = await db.all('docs');
    for (const d of docs) {
      if (!d || d.deleted || d.trashed || d.sys || (guestCheckFn && guestCheckFn(d))) continue;
      const ok = await driveHooks.pushDoc(d.id).catch(() => false);
      if (ok) pushed++;
    }
  }
  return { pulled, pushed };
}

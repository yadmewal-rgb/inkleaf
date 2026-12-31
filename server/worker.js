// Inkleaf sync service: a Cloudflare Worker plus one Durable Object per person.
//
// - Sign-in: the app signs in with Google once per device and sends the Google access token to POST /auth.
//   The Worker asks Google who it belongs to, checks the address is allowed (secret ALLOWED: comma-separated
//   e-mail addresses), and the person's Durable Object hands out a long-lasting device key "<sub>.<secret>".
// - Data: each person's Durable Object keeps their records in its own SQLite storage. The service does not
//   read notebooks; it stores versioned blobs. Every change gets the next sequence number (s), so a device
//   asks "what changed since s?" and a write can say "only if it is still version s" (base).
// - Live: each device keeps a WebSocket open to its person's Durable Object, which says {s} after every change.
// - Kinds: f folder, d notebook, p page, a attached file (PDF, picture), b weekly snapshot.
import { DurableObject } from 'cloudflare:workers';

const CLIENT_ID = '473809010149-3hhf0nu5aisisgvu3gnaee49lfgdlga2.apps.googleusercontent.com';
const PART = 1_500_000;             // largest piece of a blob in one row (SQLite rows are limited to 2 MB)
const KINDS = new Set(['f', 'd', 'p', 'a', 'b']);
const FEED = "('f','d','p','a')";   // kinds that go out in the changes feed (snapshots are listed separately)
const GEMINI_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.8-flash-lite',
  'gemini-3.7-flash',
  'gemini-3.7-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.6-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest'
]);

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'X-Seq, X-Parts, X-Gz, X-CF-Calls-Today, X-OCR-Calls-Today, X-CF-Total-Today, X-OCR-Total-Today',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

const withCors = (res, cors) => {
  if (res.status === 101) return res; // a WebSocket hand-over cannot be rewrapped
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
  return r;
};

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomKey() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Who does this Google access token belong to? Only tokens issued to Inkleaf's own client are accepted.
async function googleUser(accessToken, env) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(accessToken));
  if (!r.ok) return null;
  const t = await r.json();
  const cid = env.CLIENT_ID || CLIENT_ID;
  if (t.aud !== cid && t.azp !== cid) return null;
  if (!t.sub || !t.email || String(t.email_verified) !== 'true') return null;
  return { sub: String(t.sub), email: String(t.email).toLowerCase() };
}

const envAllowedList = env => (env.ALLOWED || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const ownerEmailOf = env => envAllowedList(env)[0] || '';

async function getExtraAllowed(env) {
  try {
    const cfg = env.USER.get(env.USER.idFromName('app_config'));
    const r = await cfg.fetch(new Request('http://internal/config/allowed'));
    if (r.ok) {
      const j = await r.json();
      return Array.isArray(j.extra) ? j.extra : [];
    }
  } catch {}
  return [];
}

async function allAllowedEmails(env) {
  const base = envAllowedList(env);
  const extra = await getExtraAllowed(env);
  return [...new Set([...base, ...extra])];
}

async function allowedEmail(email, env) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  if (envAllowedList(env).includes(e)) return true;
  const extra = await getExtraAllowed(env);
  return extra.includes(e);
}

// A fresh Google access token (an hour long) from a refresh token. Returns Google's answer ({access_token,
// expires_in} or {error}).
async function googleRefresh(env, rt) {
  return (await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: rt, client_id: env.CLIENT_ID || CLIENT_ID, client_secret: env.GOOGLE_SECRET, grant_type: 'refresh_token' })
  })).json().catch(() => ({}));
}

// The sealed Drive pass (v107): the person's Google refresh token, locked (AES-GCM) with a key made from GOOGLE_SECRET,
// which only this service has. Each device keeps one, so it can still get a Google Drive pass from POST /drive-pass
// when the database cannot be used (Cloudflare's daily rows used up): sync then goes through the person's Google
// Drive. It opens only that person's own Drive files of Inkleaf, which their signed-in device can reach anyway.
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
async function sealKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('inkleaf-drive-seal:' + env.GOOGLE_SECRET));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function sealPass(env, rt, sub) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(env), new TextEncoder().encode(JSON.stringify({ rt, sub })));
  return b64u(iv) + '.' + b64u(new Uint8Array(ct));
}
async function openPass(env, sealed) {
  try {
    const [iv, ct] = String(sealed || '').split('.');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv) }, await sealKey(env), unb64u(ct));
    const o = JSON.parse(new TextDecoder().decode(pt));
    return o && o.rt ? o : null;
  } catch { return null; } // made up, changed, or sealed with another GOOGLE_SECRET
}

// Cloudflare's free plan, per account and per day (it starts again at 00:00 UTC).
const FREE = { rowsRead: 5_000_000, rowsWritten: 100_000, requests: 100_000 };
// Each figure is its own small question to Cloudflare's analytics, so one that fails leaves the others standing.
// [dataset, its day filter, the variable's type, fields inside sum{}]
const METER_ASK = {
  rows: ['durableObjectsPeriodicGroups', 'date_geq', 'Date', ['rowsRead', 'rowsWritten']],
  requests: ['workersInvocationsAdaptive', 'datetime_geq', 'Time', ['requests']]
};
// { t, r }: the last FINISHED answer, shared by every caller for 5 minutes. Never a promise: Cloudflare does not let a
// request wait for a promise made by another request, and when that one ended early (the app was closed) every /meter
// for the next 5 minutes failed with "This promise was created by a request that has since ended" (2026-12-03).
let meterMemo = null;

// Today's use of the free limits, as Cloudflare itself counts it (its analytics run a few minutes behind).
// Never a guess: a figure Cloudflare did not give is null, with the reason in `problems`.
async function meter(env) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT) return { ok: false, why: 'no-key', limits: FREE };
  if (meterMemo && Date.now() - meterMemo.t < 300e3) return meterMemo.r;
  const r = await readMeter(env);
  meterMemo = { t: r.ok ? Date.now() : Date.now() - 240e3, r }; // a failed answer is asked again after 1 minute, not 5
  return r;
}

async function readMeter(env) {
  const day = new Date().toISOString().slice(0, 10);
  const used = { rowsRead: null, rowsWritten: null, requests: null }, problems = {};
  await Promise.all(Object.entries(METER_ASK).map(async ([name, [set, filter, type, fields]]) => {
    try {
      const query = `query($a: String!, $d: ${type}!) { viewer { accounts(filter: {accountTag: $a}) { g: ${set}(filter: {${filter}: $d}, limit: 10000) { sum { ${fields.join(' ')} } } } } }`;
      const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST', headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { a: env.CF_ACCOUNT, d: type === 'Date' ? day : day + 'T00:00:00Z' } })
      });
      const j = await r.json().catch(() => null);
      if (!j || (j.errors && j.errors.length) || !j.data) throw new Error((j && j.errors && j.errors[0] && j.errors[0].message) || 'Cloudflare answered ' + r.status);
      const acc = (j.data.viewer && j.data.viewer.accounts || [])[0];
      if (!acc) throw new Error('account not found');
      for (const f of fields) used[f] = (acc.g || []).reduce((s, g) => s + (Number(g.sum && g.sum[f]) || 0), 0);
    } catch (e) { problems[name] = String(e && e.message || e).slice(0, 200); }
  }));
  return { ok: Object.values(used).some(v => v !== null), day, at: Date.now(), limits: FREE, used, problems };
}

// A stored record (bytes, gzip or not) back to its object.
async function decodeRec(bytes, gz) {
  const res = new Response(bytes);
  return new Response(gz ? res.body.pipeThrough(new DecompressionStream('gzip')) : res.body).json();
}
// Back to bytes the way it was stored.
async function encodeRec(rec, gz) {
  const s = JSON.stringify(rec);
  return new Response(gz ? new Response(s).body.pipeThrough(new CompressionStream('gzip')) : s).arrayBuffer();
}
// Voice notes (vB30). An item without `sh` is "Only me": friends get neither its sound nor its sign, title or length.
// What friends record is kept in the owner's account: at most this much each, and never the owner's last fifth of space.
const FRIEND_SOUND = 25 * 1048576;
const onlyMe = it => !!it && it.t === 'vo' && !it.sh;

// The files a page uses that friends may have: its PDF, its background, its pictures, its shared voice notes.
function pageFiles(pg) {
  const out = new Set();
  if (pg && pg.pdf && pg.pdf.a) out.add(pg.pdf.a);
  if (pg && pg.bg && pg.bg.a) out.add(pg.bg.a);
  for (const it of (pg && pg.items) || []) {
    if (!it) continue;
    if (it.a && (it.t === 'im' || (it.t === 'vo' && it.sh))) out.add(it.a);
    if (it.t === 'nt' && Array.isArray(it.ph)) for (const q of it.ph) if (q && q.a) out.add(q.a);
  }
  return out;
}

// The name beside a live cursor (vB56, owner: "name on cursor movement should show name of friend"): made from the
// address, but not the address itself, so friends in one notebook know each other by name only:
// rahul.kumar92@... -> Rahul Kumar. '' when nothing is left (only digits).
function nameOf(email) {
  return String(email || '').split('@')[0].split('+')[0].replace(/[^\p{L}]+/gu, ' ').trim()
    .replace(/(^|\s)\p{L}/gu, c => c.toUpperCase()).slice(0, 24).trim();
}

// Which of Cloudflare's free daily limits refused (v109): the app then stops only what needs that limit.
function quotaLimit(msg) {
  if (/Exceeded allowed rows written/i.test(msg)) return 'rowsWritten';
  if (/Exceeded allowed rows read/i.test(msg)) return 'rowsRead';
  return /free tier/i.test(msg) ? 'rowsRead' : null;
}

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    try {
      if (url.pathname === '/' && req.method === 'GET') return withCors(json({ app: 'inkleaf-sync', ok: true }), cors);

      // Today's use of Cloudflare's free daily limits. Needs no sign-in and no database, so it still answers when
      // the day's rows have run out. It shows only counts (no names, no notes); secrets CF_API_TOKEN (read-only
      // "Account Analytics") and CF_ACCOUNT are set in the Cloudflare dashboard.
      if (url.pathname === '/meter' && req.method === 'GET') return withCors(json(await meter(env)), cors);

      // Sign-in. {code}: a Google authorization code (the app's normal way): exchanged here for a refresh token
      // too, so the service can later hand devices fresh Google Drive passes. {access_token}: older app versions.
      if (url.pathname === '/auth' && req.method === 'POST') {
        const { access_token: given, code, label } = await req.json().catch(() => ({}));
        let at = given, rt = null;
        if (code) {
          if (!env.GOOGLE_SECRET) return withCors(json({ error: 'no-google-secret' }, 500), cors);
          const t = await (await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ code, client_id: env.CLIENT_ID || CLIENT_ID, client_secret: env.GOOGLE_SECRET, redirect_uri: 'postmessage', grant_type: 'authorization_code' })
          })).json().catch(() => ({}));
          at = t.access_token; rt = t.refresh_token || null;
          if (!at) return withCors(json({ error: 'google-rejected', detail: t.error || '' }, 401), cors);
        }
        if (!at) return withCors(json({ error: 'no-token' }, 400), cors);
        const who = await googleUser(at, env);
        if (!who) return withCors(json({ error: 'google-rejected' }, 401), cors);
        if (!await allowedEmail(who.email, env)) return withCors(json({ error: 'not-allowed', email: who.email }, 403), cors);
        const stub = env.USER.get(env.USER.idFromName(who.sub));
        const r = await stub.newSession(who.email, String(label || '').slice(0, 80), rt, who.sub);
        return withCors(json({ token: who.sub + '.' + r.secret, email: who.email, drive: r.drive }), cors);
      }

      // A Google Drive pass from a sealed pass ({seal}), without the database (see sealPass).
      if (url.pathname === '/drive-pass' && req.method === 'POST') {
        if (!env.GOOGLE_SECRET) return withCors(json({ error: 'no-google-secret' }, 500), cors);
        const { seal } = await req.json().catch(() => ({}));
        const o = await openPass(env, seal);
        if (!o) return withCors(json({ error: 'bad-seal' }, 400), cors);
        const t = await googleRefresh(env, o.rt);
        if (t.access_token) return withCors(json({ access_token: t.access_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 }), cors);
        return withCors(json({ error: t.error === 'invalid_grant' ? 'no-google' : 'google-busy' }, t.error === 'invalid_grant' ? 404 : 502), cors);
      }

      // Only the service itself (one Durable Object asking another) may use these.
      if (/^\/+(registry|internal|config|usage)(\/|$)/.test(url.pathname)) return withCors(json({ error: 'not-found' }, 404), cors);

      // Guest access to a shared notebook via share link: /live/:shareId/...
      if (url.pathname.startsWith('/live/')) {
        const segs = url.pathname.slice('/live/'.length).split('/').filter(Boolean);
        const shareId = segs[0] || '';
        const cut = shareId.indexOf('_'), sub = shareId.slice(0, Math.max(0, cut)), secret = shareId.slice(cut + 1); // the secret may itself contain "_"
        if (!sub || !secret || !/^\d+$/.test(sub)) return withCors(json({ error: 'invalid-share-id' }, 400), cors);
        const stub = env.USER.get(env.USER.idFromName(sub));
        return withCors(await stub.fetch(req), cors);
      }

      // Everything else belongs to one person: the device key says whose Durable Object to ask.
      let key = '';
      if (url.pathname === '/ws') key = url.searchParams.get('u') || '';
      else key = ((req.headers.get('Authorization') || '').match(/^Bearer\s+([^.\s]+)\./) || [])[1] || '';
      if (!/^[0-9]{5,40}$/.test(key)) return withCors(json({ error: 'signin' }, 401), cors);
      const stub = env.USER.get(env.USER.idFromName(key));
      return withCors(await stub.fetch(req), cors);
    } catch (e) {
      const msg = String(e && e.message || e);
      if (quotaLimit(msg)) return withCors(json({ error: 'quota_exceeded', limit: quotaLimit(msg), message: msg }, 429), cors);
      return withCors(json({ error: 'server', message: msg }, 500), cors);
    }
  }
};

export class User extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sessions (h TEXT PRIMARY KEY, created INTEGER, seen INTEGER, label TEXT);
      CREATE TABLE IF NOT EXISTS recs (k TEXT, id TEXT, s INTEGER, size INTEGER, parts INTEGER, info TEXT, gz INTEGER, PRIMARY KEY (k, id));
      CREATE INDEX IF NOT EXISTS recs_s ON recs (s);
      CREATE INDEX IF NOT EXISTS recs_s_k ON recs (s, k);
      CREATE INDEX IF NOT EXISTS recs_k_size ON recs (k, size);
      CREATE TABLE IF NOT EXISTS parts (k TEXT, id TEXT, n INTEGER, data BLOB, PRIMARY KEY (k, id, n));
      CREATE TABLE IF NOT EXISTS pending (up TEXT, n INTEGER, data BLOB, t INTEGER, PRIMARY KEY (up, n));
      CREATE TABLE IF NOT EXISTS shares (secret TEXT PRIMARY KEY, docId TEXT, canWrite INTEGER, created INTEGER, allowedEmails TEXT);
      CREATE INDEX IF NOT EXISTS shares_docId ON shares (docId);
      CREATE TABLE IF NOT EXISTS inbox_shares (id INTEGER PRIMARY KEY AUTOINCREMENT, shareId TEXT, kind TEXT, docId TEXT, title TEXT, cover TEXT, ownerEmail TEXT, targetEmail TEXT, canWrite INTEGER, created INTEGER, folderId TEXT, folderName TEXT);
      CREATE INDEX IF NOT EXISTS inbox_shares_target ON inbox_shares (targetEmail);
      CREATE INDEX IF NOT EXISTS inbox_shares_owner ON inbox_shares (ownerEmail, docId);
      CREATE UNIQUE INDEX IF NOT EXISTS inbox_shares_uniq ON inbox_shares (shareId, targetEmail);
      CREATE TABLE IF NOT EXISTS inbox_hidden (shareId TEXT, targetEmail TEXT, t INTEGER, PRIMARY KEY (shareId, targetEmail));
      CREATE INDEX IF NOT EXISTS inbox_hidden_target ON inbox_hidden (targetEmail);
    `);
    try { this.sql.exec('ALTER TABLE shares ADD COLUMN allowedEmails TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE shares ADD COLUMN folderId TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE shares ADD COLUMN folderName TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE inbox_shares ADD COLUMN folderId TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE inbox_shares ADD COLUMN folderName TEXT'); } catch {}
    this._kvCache = new Map();
    this._sessCache = new Map();
  }

  // vB15, for friends' share links: a page record of this notebook (null if it is not one), a whole record read back
  // (every piece), and the e-mail of the signed-in friend sending the request ('' if none).
  pageOf(id, docId) {
    const r = this.sql.exec("SELECT s, size, parts, info, gz FROM recs WHERE k = 'p' AND id = ?", id).toArray()[0];
    if (!r || r.size < 0) return null;
    try { return JSON.parse(r.info || '{}').docId === docId ? r : null; } catch { return null; }
  }
  async readRec(k, id, gz) {
    const parts = this.sql.exec('SELECT data FROM parts WHERE k = ? AND id = ? ORDER BY n', k, id).toArray();
    if (!parts.length) return null;
    const bufs = parts.map(x => new Uint8Array(x.data)), out = new Uint8Array(bufs.reduce((t, b) => t + b.length, 0));
    let o = 0;
    for (const b of bufs) { out.set(b, o); o += b.length; }
    try { return await decodeRec(out, gz); } catch { return null; }
  }
  async guestEmailOf(req, key = '') {
    const t = key || ((req.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/) || [])[1] || '';
    const sub = t.split('.')[0];
    if (!sub || !/^\d+$/.test(sub)) return '';
    try { return String(await this.env.USER.get(this.env.USER.idFromName(sub)).emailFor(t) || '').toLowerCase(); } catch { return ''; }
  }

  // Who holds this device key? '' unless the key really is one of this person's signed-in devices.
  async emailFor(token) {
    if (!(await this.session(token))) return '';
    if (!(await this.allowedNow())) { this.revokeAll(); return ''; }
    return this.kvGet('email') || '';
  }

  // Is this person still allowed to use the service? The ALLOWED secret is read at once; people added in Settings are
  // asked of the app_config object, at most every 5 minutes. On any doubt (no answer) the answer is yes: a failed
  // question must never sign anybody out. Asking also tells app_config which account belongs to which address, so
  // removing someone in Settings can sign them out at once (revokeAll).
  async allowedNow() {
    const email = String(this.kvGet('email') || '').toLowerCase();
    if (!email || envAllowedList(this.env).includes(email)) return true;
    if (this._allowedOk && Date.now() - this._allowedOk < 300e3) return true;
    let r = null;
    try {
      const cfg = this.env.USER.get(this.env.USER.idFromName('app_config'));
      const res = await cfg.fetch(new Request('http://internal/config/check', { method: 'POST', body: JSON.stringify({ email, sub: this.kvGet('sub') || '' }) }));
      if (res.ok) r = await res.json();
    } catch { /* no answer */ }
    if (!r || r.allowed !== false) { this._allowedOk = Date.now(); return true; }
    return false;
  }

  // Sign out every device of this person (they are no longer allowed). Their notes stay; guests of their share
  // links are left alone.
  revokeAll() {
    this.sql.exec('DELETE FROM sessions');
    if (this._sessCache) this._sessCache.clear();
    this._allowedOk = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      if (!a.guest) { try { ws.close(4001, 'signed out'); } catch { /* closing */ } }
    }
    return true;
  }

  kvGet(k) {
    if (this._kvCache && this._kvCache.has(k)) return this._kvCache.get(k);
    const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0];
    const val = r ? r.v : null;
    if (!this._kvCache) this._kvCache = new Map();
    this._kvCache.set(k, val);
    return val;
  }
  kvSet(k, v) {
    if (!this._kvCache) this._kvCache = new Map();
    this._kvCache.set(k, String(v));
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, String(v));
  }
  kvDel(k) {
    if (this._kvCache) this._kvCache.delete(k);
    this.sql.exec('DELETE FROM kv WHERE k = ?', k);
  }
  // The people this person has shared with, newest first (add: a comma-separated list just used).
  sentTo(add = '') {
    const split = s => String(s || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
    let kept = [];
    try { const o = JSON.parse(this.kvGet('sent_to') || '[]'); if (Array.isArray(o)) kept = o; } catch { /* none */ }
    if (!add) return [...new Set([...kept, ...this.sql.exec('SELECT allowedEmails FROM shares').toArray().flatMap(r => split(r.allowedEmails))])];
    const next = [...new Set([...split(add), ...kept])].slice(0, 50);
    if (JSON.stringify(next) !== JSON.stringify(kept)) this.kvSet('sent_to', JSON.stringify(next));
    return next;
  }
  seq() { return Number(this.kvGet('seq') || 0); }
  nextSeq() { const s = this.seq() + 1; this.kvSet('seq', s); return s; }

  // Called by the Worker after Google confirmed who this is. Returns the secret half of a new device key, and
  // whether this person's Google Drive is linked (a refresh token is kept, so files can go to their Drive).
  async newSession(email, label, refreshToken, sub) {
    const secret = randomKey(), now = Date.now();
    this.kvSet('email', email);
    if (sub) this.kvSet('sub', sub);
    if (refreshToken) { this.kvSet('grt', refreshToken); this.gat = null; }
    this.sql.exec('INSERT INTO sessions (h, created, seen, label) VALUES (?, ?, ?, ?)', await sha256(secret), now, now, label || '');
    this.ctx.waitUntil(this.syncGlobalUsage(true).catch(() => {}));
    this._allowedOk = 0;
    this.ctx.waitUntil(this.allowedNow().catch(() => {}));
    return { secret, drive: !!this.kvGet('grt') };
  }

  // A Google access token (an hour long) for this person's Drive app folder, from the kept refresh token.
  async googleToken() {
    if (this.gat && Date.now() < this.gexp - 120e3) return this.gat;
    const rt = this.kvGet('grt');
    if (!rt || !this.env.GOOGLE_SECRET) return null;
    const t = await googleRefresh(this.env, rt);
    if (!t.access_token) {
      if (t.error === 'invalid_grant') this.kvDel('grt'); // revoked or expired: sign in again links it anew
      return null;
    }
    this.gat = t.access_token;
    this.gexp = Date.now() + (Number(t.expires_in) || 3600) * 1000;
    return this.gat;
  }

  usedBytes() {
    if (this._cachedBytes != null) return this._cachedBytes;
    const cached = this.kvGet('total_bytes');
    if (cached != null) {
      this._cachedBytes = Number(cached);
      return this._cachedBytes;
    }
    const b = Number(this.sql.exec('SELECT COALESCE(SUM(size), 0) AS b FROM recs WHERE size > 0').toArray()[0].b);
    this._cachedBytes = b;
    this.kvSet('total_bytes', b);
    return b;
  }
  // Each person's share of the service: QUOTA_MB, except the owner (the first address in ALLOWED), who gets
  // OWNER_QUOTA_MB. The owner's address stays in the ALLOWED secret, never in the code.
  quota() {
    const owner = ownerEmailOf(this.env);
    const mine = owner && owner === String(this.kvGet('email') || '').toLowerCase();
    return (Number(mine ? this.env.OWNER_QUOTA_MB : this.env.QUOTA_MB) || Number(this.env.QUOTA_MB) || 500) * 1048576;
  }

  async session(token) {
    const secret = String(token || '').split('.')[1];
    if (!secret) return null;
    const h = await sha256(secret);
    if (!this._sessCache) this._sessCache = new Map();
    const cached = this._sessCache.get(h);
    if (cached && Date.now() - cached < 600e3) return h;
    const r = this.sql.exec('SELECT h, seen FROM sessions WHERE h = ?', h).toArray()[0];
    if (!r) return null;
    this._sessCache.set(h, Date.now());
    if (Date.now() - r.seen > 3600e3) { try { this.sql.exec('UPDATE sessions SET seen = ? WHERE h = ?', Date.now(), h); } catch { /* rows written used up: reading goes on */ } }
    return h;
  }

  // End the live connections of one signed-out device (it then shows "sign in again").
  closeSockets(h) {
    if (this._sessCache) this._sessCache.delete(h); // signed out now, not when the remembered check runs out
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.h === h) { try { ws.close(4001, 'signed out'); } catch { /* closing */ } }
    }
  }

  // Tell every connected device that something changed (they then ask for the changes).
  broadcast(s) {
    const msg = JSON.stringify({ s });
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.ok) { try { ws.send(msg); } catch { /* closing */ } }
    }
  }

  trackUsage(isOcr = false, ocrCount = 1, increment = true) {
    const today = new Date().toISOString().slice(0, 10);
    if (!this._dailyUsage || this._dailyUsage.date !== today) {
      const saved = this.kvGet('usage_' + today);
      if (saved) {
        try { this._dailyUsage = JSON.parse(saved); } catch {}
      }
      if (!this._dailyUsage || this._dailyUsage.date !== today) {
        this._dailyUsage = { date: today, cfCalls: 0, ocrCalls: 0 };
      }
    }
    if (increment) {
      this._dailyUsage.cfCalls = (this._dailyUsage.cfCalls || 0) + 1;
      if (isOcr) {
        this._dailyUsage.ocrCalls = (this._dailyUsage.ocrCalls || 0) + ocrCount;
      }
      this._usageUnsaved = (this._usageUnsaved || 0) + 1;
      if (this._usageUnsaved >= 10 || isOcr) {
        this._usageUnsaved = 0;
        try { this.kvSet('usage_' + today, JSON.stringify(this._dailyUsage)); } catch { /* rows written used up: the count waits */ }
      }
    }
    return this._dailyUsage;
  }

  recordOcr(count = 1) {
    if (!count) return this.trackUsage(false, 0, false);
    const u = this.trackUsage(false, 0, false);
    u.ocrCalls = (u.ocrCalls || 0) + count;
    this._usageUnsaved = 0;
    try { this.kvSet('usage_' + u.date, JSON.stringify(u)); } catch { /* rows written used up: the count waits */ }
    this._geminiUsed = true;
    return u;
  }

  usageHeaders() {
    const today = new Date().toISOString().slice(0, 10);
    const u = this._dailyUsage && this._dailyUsage.date === today ? this._dailyUsage : { cfCalls: 0, ocrCalls: 0 };
    const g = this._globalOther && this._globalOther.date === today ? this._globalOther : { cf: 0, ocr: 0 };
    return {
      'X-CF-Calls-Today': String(u.cfCalls || 0),
      'X-OCR-Calls-Today': String(u.ocrCalls || 0),
      'X-CF-Total-Today': String((u.cfCalls || 0) + (g.cf || 0)),
      'X-OCR-Total-Today': String((u.ocrCalls || 0) + (g.ocr || 0))
    };
  }

  async syncGlobalUsage(force = false) {
    const sub = this.kvGet('sub');
    if (!sub) return null;
    const u = this.trackUsage(false, 0, false);
    const today = u.date;
    if (!force && this._lastGlobalDate === today && (u.cfCalls - (this._lastGlobalCf || 0) < 10) && (u.ocrCalls === (this._lastGlobalOcr || 0))) {
      return null;
    }
    this._lastGlobalDate = today;
    this._lastGlobalCf = u.cfCalls;
    this._lastGlobalOcr = u.ocrCalls;
    try {
      const gStub = this.env.USER.get(this.env.USER.idFromName('app_usage'));
      const r = await gStub.fetch(new Request('http://internal/usage/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sub,
          date: today,
          cfCalls: u.cfCalls || 0,
          ocrCalls: u.ocrCalls || 0,
          bytes: this.usedBytes(),
          email: String(this.kvGet('email') || '').toLowerCase(), // shown only to the owner (/me, names=1)
          persist: force
        })
      }));
      if (r.ok) {
        const j = await r.json();
        this._globalOther = { date: today, cf: Number(j.otherCf) || 0, ocr: Number(j.otherOcr) || 0 };
        return j;
      }
    } catch {}
    return null;
  }

  async fetch(req) {
    try {
      const url = new URL(req.url), p = url.pathname.split('/').filter(Boolean);
      const isInternal = p[0] === 'registry' || p[0] === 'config' || p[0] === 'usage';
      if (isInternal) return await this._fetch(req);

      this._geminiUsed = false;
      const u = this.trackUsage(false, 0);

      const resp = await this._fetch(req);
      const isGemini = !!this._geminiUsed;
      this._geminiUsed = false;
      const isStrongMutation = (p[0] === 'blob' && (req.method === 'DELETE' || p[1] === 'a')) || p[0] === 'commit';
      if (isGemini || isStrongMutation || !this._lastGlobalDate || this._lastGlobalDate !== u.date || (u.cfCalls - (this._lastGlobalCf || 0) >= 10)) {
        this.ctx.waitUntil(this.syncGlobalUsage(isGemini || isStrongMutation));
      }
      if (resp.status === 101) return resp; // a WebSocket hand-over cannot be rewrapped
      const h = new Headers(resp.headers);
      const uh = this.usageHeaders();
      for (const k in uh) h.set(k, uh[k]);
      return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
    } catch (err) {
      const msg = String(err?.message || err);
      if (quotaLimit(msg)) return json({ error: 'quota_exceeded', limit: quotaLimit(msg), message: msg }, 429);
      return json({ error: 'server', message: msg }, 500);
    }
  }

  async _fetch(req) {
    const url = new URL(req.url), p = url.pathname.split('/').filter(Boolean);

    // Internal config routes for dynamic allowed users
    if (p[0] === 'config' && p[1] === 'check' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      const email = String(b.email || '').trim().toLowerCase(), sub = String(b.sub || '');
      let extra = [];
      try { const parsed = JSON.parse(this.kvGet('extra_allowed') || '[]'); extra = Array.isArray(parsed) ? parsed : []; } catch {}
      const allowed = !!email && (envAllowedList(this.env).includes(email) || extra.includes(email));
      if (allowed && /^\d{5,40}$/.test(sub)) {
        let subs = {};
        try { const o = JSON.parse(this.kvGet('email_subs') || '{}'); if (o && typeof o === 'object') subs = o; } catch {}
        if (subs[email] !== sub) { subs[email] = sub; this.kvSet('email_subs', JSON.stringify(subs)); }
      }
      return json({ allowed });
    }
    if (p[0] === 'config' && p[1] === 'allowed') {
      const loadExtra = () => {
        if (this._extraAllowed) return this._extraAllowed;
        try {
          const parsed = JSON.parse(this.kvGet('extra_allowed') || '[]');
          this._extraAllowed = Array.isArray(parsed) ? parsed : [];
        } catch { this._extraAllowed = []; }
        return this._extraAllowed;
      };
      if (req.method === 'GET') return json({ extra: loadExtra() });
      const subsOf = () => { try { const o = JSON.parse(this.kvGet('email_subs') || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
      if (req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const email = String(b.email || '').trim().toLowerCase();
        const cur = loadExtra();
        if (email && !cur.includes(email)) {
          cur.push(email);
          this._extraAllowed = cur;
          this.kvSet('extra_allowed', JSON.stringify(cur));
        }
        return json({ extra: cur });
      }
      if (req.method === 'DELETE') {
        const b = await req.json().catch(() => ({}));
        const email = String(b.email || '').trim().toLowerCase();
        const cur = loadExtra().filter(e => e !== email);
        this._extraAllowed = cur;
        this.kvSet('extra_allowed', JSON.stringify(cur));
        const subs = subsOf(), sub = subs[email] || '';
        if (sub) { delete subs[email]; this.kvSet('email_subs', JSON.stringify(subs)); }
        return json({ extra: cur, sub });
      }
    }

    // Internal global usage routes (cumulative usage across all users without exposing names)
    if (p[0] === 'usage') {
      const loadUsers = () => {
        if (this._uUsers) return this._uUsers;
        try {
          const parsed = JSON.parse(this.kvGet('usage_users') || '{}');
          this._uUsers = parsed && typeof parsed === 'object' ? parsed : {};
        } catch { this._uUsers = {}; }
        return this._uUsers;
      };
      const loadDay = date => {
        if (!this._uDays) this._uDays = new Map();
        if (this._uDays.has(date)) return this._uDays.get(date);
        let d = {};
        try {
          const parsed = JSON.parse(this.kvGet('usage_day_' + date) || '{}');
          if (parsed && typeof parsed === 'object') d = parsed;
        } catch {}
        this._uDays.set(date, d);
        return d;
      };
      if (p[1] === 'report' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const sub = String(b.sub || ''), date = String(b.date || new Date().toISOString().slice(0, 10));
        if (!sub) return json({ ok: false }, 400);
        const users = loadUsers();
        let usersChanged = false;
        if (!users[sub]) {
          const nextIdx = Object.values(users).reduce((m, u) => Math.max(m, Number(u.idx) || 0), 0) + 1;
          users[sub] = { idx: nextIdx, bytes: Number(b.bytes) || 0 };
          usersChanged = true;
        } else if (users[sub].bytes !== (Number(b.bytes) || 0)) {
          users[sub].bytes = Number(b.bytes) || 0;
          usersChanged = true;
        }
        const em = String(b.email || '').trim().toLowerCase();
        if (em && users[sub].email !== em) { users[sub].email = em; usersChanged = true; }
        if (usersChanged) this.kvSet('usage_users', JSON.stringify(users));

        const day = loadDay(date);
        const prev = day[sub] || { cf: 0, ocr: 0 };
        day[sub] = {
          cf: Math.max(prev.cf || 0, Number(b.cfCalls) || 0),
          ocr: Math.max(prev.ocr || 0, Number(b.ocrCalls) || 0)
        };
        this._uUnsaved = (this._uUnsaved || 0) + 1;
        if (b.persist || this._uUnsaved >= 5) {
          this._uUnsaved = 0;
          this.kvSet('usage_day_' + date, JSON.stringify(day));
          if (this._uLastClean !== date) {
            this._uLastClean = date;
            const cut = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
            this.sql.exec("DELETE FROM kv WHERE k LIKE 'usage_day_%' AND k < ?", 'usage_day_' + cut);
          }
        }

        let cfTotal = 0, ocrTotal = 0, bytesTotal = 0;
        for (const k of Object.keys(users)) bytesTotal += Number(users[k].bytes) || 0;
        for (const k of Object.keys(day)) {
          cfTotal += Number(day[k].cf) || 0;
          ocrTotal += Number(day[k].ocr) || 0;
        }
        const mine = day[sub] || { cf: 0, ocr: 0 };
        return json({
          ok: true,
          cfTotal,
          ocrTotal,
          bytesTotal,
          otherCf: Math.max(0, cfTotal - (mine.cf || 0)),
          otherOcr: Math.max(0, ocrTotal - (mine.ocr || 0))
        });
      }
      if (p[1] === 'summary' && req.method === 'GET') {
        const reqSub = url.searchParams.get('sub') || '';
        const names = url.searchParams.get('names') === '1'; // the owner's Settings (owner 2026-12-05: "show other members name to me only")
        const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
        const users = loadUsers();
        const day = loadDay(date);
        const allKeys = [...new Set([...Object.keys(users), ...Object.keys(day)])];
        allKeys.sort((a, b) => (users[a]?.idx || 9999) - (users[b]?.idx || 9999));

        const others = allKeys.filter(k => k !== reqSub);
        const meData = reqSub ? {
          me: true,
          label: 'You',
          cfCalls: Number(day[reqSub]?.cf) || 0,
          ocrCalls: Number(day[reqSub]?.ocr) || 0,
          bytes: Number(users[reqSub]?.bytes) || 0
        } : null;

        let otherN = 0;
        const otherList = others.map(k => ({
          me: false,
          label: (names && users[k]?.email) || (others.length === 1 ? 'Other user' : `Other user ${++otherN}`),
          cfCalls: Number(day[k]?.cf) || 0,
          ocrCalls: Number(day[k]?.ocr) || 0,
          bytes: Number(users[k]?.bytes) || 0
        }));

        const list = meData ? [meData, ...otherList] : otherList;
        const cfTotal = list.reduce((s, x) => s + x.cfCalls, 0);
        const ocrTotal = list.reduce((s, x) => s + x.ocrCalls, 0);
        const bytesTotal = list.reduce((s, x) => s + x.bytes, 0);
        return json({ cfTotal, ocrTotal, bytesTotal, users: list });
      }
    }

    // Internal registry routes for "Shared with me"
    if (p[0] === 'registry') {
      if (p[1] === 'for') {
        const target = (url.searchParams.get('email') || '').trim().toLowerCase();
        // vB15: what this person removed from their Shared tab stays removed (it came back on the next look)
        const hidden = new Set(this.sql.exec('SELECT shareId FROM inbox_hidden WHERE targetEmail = ?', target).toArray().map(r => r.shareId));
        const rows = this.sql.exec('SELECT * FROM inbox_shares WHERE targetEmail = ? ORDER BY created DESC', target).toArray();
        return json({ shares: rows.filter(r => !hidden.has(r.shareId)) });
      }
      if (p[1] === 'hide' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const target = String(b.targetEmail || '').toLowerCase();
        if (target) for (const id of (Array.isArray(b.shareIds) ? b.shareIds : []).slice(0, 500)) {
          this.sql.exec('INSERT OR REPLACE INTO inbox_hidden (shareId, targetEmail, t) VALUES (?, ?, ?)', String(id), target, Date.now());
        }
        return json({ ok: true });
      }
      if (p[1] === 'add' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        if (b.shareId && b.targetEmail) {
          this.sql.exec(
            'INSERT OR REPLACE INTO inbox_shares (shareId, kind, docId, title, cover, ownerEmail, targetEmail, canWrite, created, folderId, folderName) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            b.shareId, b.kind || 'd', b.docId || '', b.title || '', b.cover || '', String(b.ownerEmail || '').toLowerCase(), String(b.targetEmail || '').toLowerCase(), b.canWrite ? 1 : 0, b.created || Date.now(), b.folderId || '', b.folderName || ''
          );
        }
        return json({ ok: true });
      }
      if (p[1] === 'del' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        if (b.ownerEmail && b.docId) {
          this.sql.exec('DELETE FROM inbox_shares WHERE ownerEmail = ? AND docId = ?', String(b.ownerEmail).toLowerCase(), b.docId);
        }
        return json({ ok: true });
      }
    }

    if (p[0] === 'ws') { // live connection; the device key comes as the first message, never in the address
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'websocket' }, 426);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ ok: false });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Unauthenticated Guest Routes for Live Share: /live/:shareId/...
    if (p[0] === 'live' && p[1]) {
      const shareId = p[1];
      const secret = shareId.slice(shareId.indexOf('_') + 1);
      if (!secret) return json({ error: 'no-secret' }, 400);
      const sh = this.sql.exec('SELECT docId, canWrite, allowedEmails FROM shares WHERE secret = ?', secret).toArray()[0];
      if (!sh) return json({ error: 'invalid-share' }, 404);

      // Access control if restricted to specific emails
      let guestEmail = ''; // kept with a live connection, so removing this friend can end it
      if (sh.allowedEmails && sh.allowedEmails.trim()) {
        const allowed = sh.allowedEmails.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        const ownerEmail = String(this.kvGet('email') || '').toLowerCase();
        let guestToken = '';
        if (p[2] === 'ws') guestToken = url.searchParams.get('token') || '';
        else guestToken = ((req.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/) || [])[1] || '';

        if (!guestToken) {
          return json({ error: 'signin-required', message: 'This notebook is private. Please sign in with Google to view it.' }, 401);
        }
        const guestSub = guestToken.split('.')[0];
        if (!guestSub || !/^\d+$/.test(guestSub)) {
          return json({ error: 'signin-required', message: 'Invalid session. Please sign in with Google.' }, 401);
        }
        try {
          const guestStub = this.env.USER.get(this.env.USER.idFromName(guestSub));
          guestEmail = await guestStub.emailFor(guestToken);
        } catch {}
        guestEmail = (guestEmail || '').toLowerCase();
        if (!guestEmail) {
          return json({ error: 'signin-required', message: 'Could not verify your sign-in. Please sign in again.' }, 401);
        }
        if (guestEmail !== ownerEmail && !allowed.includes(guestEmail)) {
          return json({ error: 'forbidden', message: `You are signed in as ${guestEmail}. This notebook is not shared with that account.` }, 403);
        }
      }

      // WebSocket connection for live guest: /live/:shareId/ws
      if (p[2] === 'ws') {
        if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'websocket' }, 426);
        if (!guestEmail && url.searchParams.get('token')) guestEmail = await this.guestEmailOf(req, url.searchParams.get('token')); // "Anyone with link": for the name on the cursor (vB56)
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        pair[1].serializeAttachment({ ok: true, guest: true, docId: sh.docId, canWrite: !!sh.canWrite, secret, email: guestEmail || '' });
        pair[1].send(JSON.stringify({ hello: true, live: true, docId: sh.docId, canWrite: !!sh.canWrite }));
        return new Response(null, { status: 101, webSocket: pair[0] });
      }

      // Guest metadata & doc structure: /live/:shareId/doc (or /live/:shareId)
      if (!p[2] || p[2] === 'doc') {
        const docRec = this.sql.exec("SELECT id, s, size, parts, info, gz FROM recs WHERE k = 'd' AND id = ?", sh.docId).toArray()[0];
        if (!docRec) return json({ error: 'doc-missing' }, 404);
        // vB15: every piece of the notebook record is read (a big one is stored in pieces; reading only the first made
        // the page list unreadable), and an empty list no longer reads every page row of the account (rows-read limit).
        const docObj = await this.readRec('d', sh.docId, docRec.gz);
        const pageIds = (docObj && Array.isArray(docObj.pages)) ? docObj.pages : [];
        let pageRecs = [];
        for (let i = 0; i < pageIds.length; i += 90) { // a query takes at most 100 values
          const some = pageIds.slice(i, i + 90);
          pageRecs.push(...this.sql.exec(`SELECT id, s, size, parts, info, gz FROM recs WHERE k = 'p' AND id IN (${some.map(() => '?').join(',')})`, ...some).toArray().filter(r => r.size >= 0));
        }        return json({
          ok: true,
          docId: sh.docId,
          canWrite: !!sh.canWrite,
          doc: docRec,
          pages: pageRecs
        });
      }

      // Guest blob retrieval: /live/:shareId/blob/:k/:id/:n
      if (p[2] === 'blob' && p[3] && p[4] && req.method === 'GET') {
        const k = p[3], id = p[4], n = Number(p[5] || 0);
        // Security check: restrict guest access to the shared doc, its pages, and assets
        if (k !== 'd' && k !== 'p' && k !== 'a') return json({ error: 'forbidden' }, 403);
        if (k === 'd' && id !== sh.docId) return json({ error: 'forbidden' }, 403);
        if (k === 'p' && !this.pageOf(id, sh.docId)) return json({ error: 'forbidden' }, 403);
        // vB15: a file only through a page of the shared notebook that uses it (?page=), never any file of the account.
        if (k === 'a') {
          const pid = url.searchParams.get('page') || '';
          const pr = pid && this.pageOf(pid, sh.docId);
          const pg = pr ? await this.readRec('p', pid, pr.gz) : null;
          if (!pg || !pageFiles(pg).has(id)) return json({ error: 'forbidden' }, 403);
        }
        // vB30: a page goes to a friend without the owner's "Only me" voice notes.
        if (k === 'p') {
          const pr = this.pageOf(id, sh.docId), pg = await this.readRec('p', id, pr.gz);
          if (!pg) return json({ error: 'missing' }, 404);
          if ((pg.items || []).some(onlyMe)) {
            if (n) return json({ error: 'missing' }, 404); // it is sent in one piece, below
            const body = await encodeRec({ ...pg, items: pg.items.filter(it => !onlyMe(it)) }, pr.gz);
            return new Response(body, { headers: { 'Content-Type': 'application/octet-stream', 'X-Parts': '1', 'X-Gz': pr.gz ? '1' : '0', 'X-Seq': String(pr.s) } });
          }
        }
        const r = this.sql.exec('SELECT s, parts, gz, info FROM recs WHERE k = ? AND id = ?', k, id).toArray()[0];
        const part = this.sql.exec('SELECT data FROM parts WHERE k = ? AND id = ? AND n = ?', k, id, n).toArray()[0];
        if (!r || !part) return json({ error: 'missing' }, 404);
        const hd = {
          'Content-Type': 'application/octet-stream',
          'X-Parts': String(r.parts || 1),
          'X-Gz': r.gz ? '1' : '0',
          'X-Seq': String(r.s)
        };
        if (k === 'a' && r.info) hd['X-Info'] = encodeURIComponent(r.info); // the file's type and name (it was saved as "unknown")
        return new Response(part.data, { headers: hd });
      }

      // vB30: the sound of a voice note a friend recorded in the shared notebook, piece by piece, before the page that
      // uses it: PUT /live/:shareId/sound/:id/:n?parts=&size=&mime=. Only a new file, never over an existing one.
      if (p[2] === 'sound' && p[3] && req.method === 'PUT') {
        const id = p[3], n = Number(p[4] || 0), q = url.searchParams, parts = Number(q.get('parts')), size = Number(q.get('size'));
        if (!sh.canWrite) return json({ error: 'forbidden', message: 'This notebook was shared with you as view-only.' }, 403);
        if (!guestEmail) guestEmail = await this.guestEmailOf(req);
        if (!guestEmail) return json({ error: 'signin-required', message: 'Please sign in with Google to record in this notebook.' }, 401);
        if (!/^[a-z0-9]{8,40}$/.test(id) || !Number.isInteger(n) || !Number.isInteger(parts) || n < 0 || n >= parts || !(size > 0)) return json({ error: 'bad' }, 400);
        if (size > FRIEND_SOUND || parts > Math.ceil(FRIEND_SOUND / 1e6)) return json({ error: 'too-big' }, 413);
        if (this.sql.exec("SELECT s FROM recs WHERE k = 'a' AND id = ?", id).toArray()[0]) return json({ error: 'exists' }, 409);
        if (this.usedBytes() + size > this.quota() * 0.8) return json({ error: 'full' }, 507);
        const data = await req.arrayBuffer();
        if (data.byteLength > PART + 1024) return json({ error: 'too-big' }, 413);
        const up = 'friend:' + sh.docId + ':' + id;
        this.sql.exec('INSERT OR REPLACE INTO pending (up, n, data, t) VALUES (?, ?, ?, ?)', up, n, data, Date.now());
        if (n < parts - 1) return json({ ok: true });
        const have = this.sql.exec('SELECT COUNT(*) AS c, SUM(LENGTH(data)) AS b FROM pending WHERE up = ? AND n < ?', up, parts).toArray()[0];
        if (have.c !== parts || have.b > FRIEND_SOUND) { // the real size counts, not the size it was said to have
          this.sql.exec('DELETE FROM pending WHERE up = ?', up);
          return json({ error: have.c !== parts ? 'parts-missing' : 'too-big' }, have.c !== parts ? 400 : 413);
        }
        const mime = /^audio\/[a-z0-9.+-]{1,30}$/.test(q.get('mime') || '') ? q.get('mime') : 'audio/mp4';
        const s = this.nextSeq();
        this.sql.exec("INSERT INTO parts (k, id, n, data) SELECT 'a', ?, n, data FROM pending WHERE up = ? AND n < ?", id, up, parts);
        this.sql.exec('DELETE FROM pending WHERE up = ?', up);
        this.sql.exec("INSERT INTO recs (k, id, s, size, parts, info, gz) VALUES ('a', ?, ?, ?, ?, ?, 0)",
          id, s, have.b, parts, JSON.stringify({ mime, name: 'Voice note', by: 'friend', docId: sh.docId }));
        this._cachedBytes = this.usedBytes() + have.b;
        this.kvSet('total_bytes', this._cachedBytes);
        this.broadcast(s);
        return json({ s });
      }

      // vB15 (owner: "save their writing on the sync server, so it reaches you even if your devices are off"):
      // a friend allowed to write sends a whole page of the shared notebook, like the owner's devices do: base = the
      // version it builds on, a mismatch answers 409 and the friend merges and tries again. Only pages already in the
      // notebook, only signed-in friends, and no new files (a page may not point at files it did not already use).
      if (p[2] === 'blob' && p[3] === 'p' && p[4] && req.method === 'PUT') {
        const id = p[4];
        if (!sh.canWrite) return json({ error: 'forbidden', message: 'This notebook was shared with you as view-only.' }, 403);
        if (!guestEmail) guestEmail = await this.guestEmailOf(req);
        if (!guestEmail) return json({ error: 'signin-required', message: 'Please sign in with Google to write in this notebook.' }, 401);
        const cur = this.pageOf(id, sh.docId);
        if (!cur) return json({ error: 'forbidden' }, 403);
        const q = url.searchParams;
        if (Number(q.get('base') || -1) !== cur.s) return json({ error: 'conflict', s: cur.s }, 409);
        let body = await req.arrayBuffer();
        if (body.byteLength > PART + 1024) return json({ error: 'too-big' }, 413);
        const gz = q.get('gz') === '1';
        let pg = null;
        try { pg = await decodeRec(body, gz); } catch { /* checked below */ }
        if (!pg || pg.id !== id || pg.docId !== sh.docId || pg.deleted) return json({ error: 'bad' }, 400);
        const old = await this.readRec('p', id, cur.gz);
        const had = old ? pageFiles(old) : new Set();
        // vB30: the owner's "Only me" voice notes are not in the friend's copy: they stay as they were, whatever is sent.
        // A voice note may only use a sound this page already shared, or one a friend recorded for this notebook (sent
        // before, see /sound); otherwise it comes without its sound (`lost`: too big, or no room).
        const mine = ((old && old.items) || []).filter(onlyMe), mineIds = new Set(mine.map(it => it.id));
        const friends = id => {
          const r = this.sql.exec("SELECT size, info FROM recs WHERE k = 'a' AND id = ?", String(id)).toArray()[0];
          if (!r || r.size < 0) return false;
          try { const i = JSON.parse(r.info || '{}'); return i.by === 'friend' && i.docId === sh.docId; } catch { return false; }
        };
        let changed = mine.length > 0;
        const items = (Array.isArray(pg.items) ? pg.items : []).filter(it => it && !mineIds.has(it.id)).map(it => {
          if (it.t !== 'vo' || !it.a || had.has(it.a)) return it;
          if (it.sh && friends(it.a)) { had.add(it.a); return it; }
          changed = true;
          const { a, ...rest } = it;
          return { ...rest, lost: 1 };
        });
        if (changed) {
          pg = { ...pg, items: [...items, ...mine].sort((x, y) => (x.z - y.z) || (x.id < y.id ? -1 : 1)), dels: { ...(pg.dels || {}) } };
          for (const id of mineIds) { if (old.dels && old.dels[id]) pg.dels[id] = old.dels[id]; else delete pg.dels[id]; }
          body = await encodeRec(pg, gz);
          if (body.byteLength > 1_990_000) return json({ error: 'too-big' }, 413); // a row holds 2 MB
        }
        for (const a of pageFiles(pg)) if (!had.has(a)) return json({ error: 'forbidden', message: 'Pictures cannot be added to a shared notebook.' }, 403);
        const s = this.nextSeq();
        this.sql.exec('DELETE FROM parts WHERE k = ? AND id = ?', 'p', id);
        this.sql.exec('INSERT INTO parts (k, id, n, data) VALUES (?, ?, 0, ?)', 'p', id, body);
        this.sql.exec('UPDATE recs SET s = ?, size = ?, parts = 1, gz = ?, info = ? WHERE k = ? AND id = ?',
          s, body.byteLength, gz ? 1 : 0, JSON.stringify({ docId: sh.docId }), 'p', id);
        this._cachedBytes = Math.max(0, this.usedBytes() - (cur.size > 0 ? cur.size : 0) + body.byteLength);
        this.kvSet('total_bytes', this._cachedBytes);
        this.broadcast(s); // the owner's devices fetch it
        return json({ s });
      }
    }

    const token = ((req.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/) || [])[1];
    const sess = await this.session(token);
    if (!sess) return json({ error: 'signin' }, 401);
    if (!(await this.allowedNow())) { this.revokeAll(); return json({ error: 'signin' }, 401); }

    const tokenSub = (token || '').split('.')[0] || '';
    if (tokenSub && !this.kvGet('sub')) this.kvSet('sub', tokenSub);
    const mySub = this.kvGet('sub') || tokenSub;

    // POST /share/:docId : create or get a live share link
    if (p[0] === 'share' && p[1] && req.method === 'POST') {
      const docId = p[1];
      const { canWrite = false, allowedEmails = '', title = '', cover = '', kind = 'd', folderId = '', folderName = '' } = await req.json().catch(() => ({}));
      let sh = this.sql.exec('SELECT secret, canWrite, allowedEmails, folderId, folderName FROM shares WHERE docId = ?', docId).toArray()[0];
      const secret = sh ? sh.secret : randomKey().slice(0, 16);
      const emails = String(allowedEmails || '').trim().toLowerCase();
      if (emails) this.sentTo(emails);
      const effFolderId = folderId || (sh ? sh.folderId : '') || '';
      const effFolderName = folderName || (sh ? sh.folderName : '') || '';
      if (!sh) {
        this.sql.exec('INSERT INTO shares (secret, docId, canWrite, created, allowedEmails, folderId, folderName) VALUES (?, ?, ?, ?, ?, ?, ?)', secret, docId, canWrite ? 1 : 0, Date.now(), emails, effFolderId, effFolderName);
      } else {
        this.sql.exec('UPDATE shares SET allowedEmails = ?, folderId = ?, folderName = ? WHERE secret = ?', emails, effFolderId, effFolderName, secret);
      }
      const shareId = `${mySub}_${secret}`;
      const myEmail = String(this.kvGet('email') || '').toLowerCase();
      if (allowedEmails !== undefined) {
        try {
          const reg = this.env.USER.get(this.env.USER.idFromName('shares_registry'));
          await reg.fetch(new Request('http://internal/registry/del', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ownerEmail: myEmail, docId })
          }));
          if (emails) {
            for (const targetEmail of emails.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
              await reg.fetch(new Request('http://internal/registry/add', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  shareId,
                  kind: kind || (docId.startsWith('f_') ? 'f' : 'd'),
                  docId,
                  title: title || 'Shared item',
                  cover: cover || '',
                  ownerEmail: myEmail,
                  targetEmail,
                  canWrite: canWrite ? 1 : 0,
                  created: Date.now(),
                  folderId: effFolderId,
                  folderName: effFolderName
                })
              }));
            }
          }
        } catch (e) {
          console.warn('Failed to register share in inbox:', e);
        }
      }
      return json({ shareId, canWrite: sh ? !!sh.canWrite : !!canWrite, allowedEmails: emails, secret, folderId: effFolderId, folderName: effFolderName });
    }

    // GET /shared-with-me : list items shared with this user
    if (p[0] === 'shared-with-me' && req.method === 'GET') {
      const myEmail = String(this.kvGet('email') || '').toLowerCase();
      if (!myEmail) return json({ shares: [] });
      try {
        const reg = this.env.USER.get(this.env.USER.idFromName('shares_registry'));
        const resp = await reg.fetch(new Request('http://internal/registry/for?email=' + encodeURIComponent(myEmail)));
        if (resp.ok) return resp;
      } catch (e) {
        console.warn('Registry fetch error:', e);
      }
      return json({ shares: [] });
    }

    // POST /shared-with-me/hide {shareIds}: taken off this person's Shared tab, on all their devices (vB15).
    if (p[0] === 'shared-with-me' && p[1] === 'hide' && req.method === 'POST') {
      const myEmail = String(this.kvGet('email') || '').toLowerCase();
      const b = await req.json().catch(() => ({}));
      if (!myEmail || !Array.isArray(b.shareIds)) return json({ error: 'bad' }, 400);
      const reg = this.env.USER.get(this.env.USER.idFromName('shares_registry'));
      const r = await reg.fetch(new Request('http://internal/registry/hide', { method: 'POST', body: JSON.stringify({ targetEmail: myEmail, shareIds: b.shareIds }) }));
      return r.ok ? json({ ok: true }) : json({ error: 'server' }, 500);
    }

    // GET /shares : list all active shares created by this user
    if (p[0] === 'shares' && req.method === 'GET') {
      const rows = this.sql.exec('SELECT docId, secret, canWrite, allowedEmails, folderId, folderName FROM shares').toArray();
      return json({ shares: rows });
    }

    // GET /share/:docId : check status of live share
    if (p[0] === 'share' && p[1] && req.method === 'GET') {
      const docId = p[1];
      const sh = this.sql.exec('SELECT secret, canWrite, allowedEmails, folderId, folderName FROM shares WHERE docId = ?', docId).toArray()[0];
      if (!sh) return json({ shared: false });
      return json({ shared: true, shareId: `${mySub}_${sh.secret}`, canWrite: !!sh.canWrite, allowedEmails: sh.allowedEmails || '', secret: sh.secret, folderId: sh.folderId || '', folderName: sh.folderName || '' });
    }

    // PUT /share/:docId/permission : toggle allow friend to write & allowed emails
    if (p[0] === 'share' && p[1] && p[2] === 'permission' && req.method === 'PUT') {
      const docId = p[1];
      const { canWrite = false, allowedEmails, title = '', cover = '', kind = 'd', folderId = '', folderName = '' } = await req.json().catch(() => ({}));
      let sh = this.sql.exec('SELECT secret, allowedEmails, folderId, folderName FROM shares WHERE docId = ?', docId).toArray()[0];
      const effFolderId = folderId || (sh ? sh.folderId : '') || '';
      const effFolderName = folderName || (sh ? sh.folderName : '') || '';
      if (allowedEmails) this.sentTo(allowedEmails);
      if (allowedEmails !== undefined) {
        this.sql.exec('UPDATE shares SET canWrite = ?, allowedEmails = ?, folderId = ?, folderName = ? WHERE docId = ?', canWrite ? 1 : 0, String(allowedEmails || '').trim().toLowerCase(), effFolderId, effFolderName, docId);
      } else {
        this.sql.exec('UPDATE shares SET canWrite = ?, folderId = ?, folderName = ? WHERE docId = ?', canWrite ? 1 : 0, effFolderId, effFolderName, docId);
      }
      this.broadcastLive(docId, { live: true, type: 'perm', docId, canWrite: !!canWrite }); // no addresses: every friend gets this (vB55)
      // A friend taken off the list loses the live connection now, not when they reload (they could still see and send strokes).
      const stillAllowed = allowedEmails === undefined ? null : String(allowedEmails || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      const ownerEmail = String(this.kvGet('email') || '').toLowerCase();
      for (const ws of this.ctx.getWebSockets()) {
        const a = ws.deserializeAttachment() || {};
        if (a.guest && a.docId === docId) {
          if (stillAllowed && stillAllowed.length && a.email !== ownerEmail && !stillAllowed.includes(a.email || '')) { try { ws.close(4003, 'removed'); } catch { /* closing */ } continue; }
          a.canWrite = !!canWrite;
          ws.serializeAttachment(a);
        }
      }

      // Update registry
      try {
        const reg = this.env.USER.get(this.env.USER.idFromName('shares_registry'));
        const myEmail = String(this.kvGet('email') || '').toLowerCase();
        await reg.fetch(new Request('http://internal/registry/del', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ownerEmail: myEmail, docId })
        }));
        sh = this.sql.exec('SELECT secret, allowedEmails, folderId, folderName FROM shares WHERE docId = ?', docId).toArray()[0];
        const emails = allowedEmails !== undefined ? String(allowedEmails || '').trim().toLowerCase() : (sh ? sh.allowedEmails : '');
        if (sh && mySub && emails) {
          const shareId = `${mySub}_${sh.secret}`;
          for (const targetEmail of emails.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
            await reg.fetch(new Request('http://internal/registry/add', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                shareId,
                kind: kind || (docId.startsWith('f_') ? 'f' : 'd'),
                docId,
                title: title || 'Shared item',
                cover: cover || '',
                ownerEmail: myEmail,
                targetEmail,
                canWrite: canWrite ? 1 : 0,
                created: Date.now(),
                folderId: effFolderId,
                folderName: effFolderName
              })
            }));
          }
        }
      } catch (e) {
        console.warn('Failed to update share registry:', e);
      }

      return json({ ok: true, canWrite: !!canWrite, allowedEmails, folderId: effFolderId, folderName: effFolderName });
    }

    // DELETE /share/:docId : revoke live share link
    if (p[0] === 'share' && p[1] && req.method === 'DELETE') {
      const docId = p[1];
      this.sql.exec('DELETE FROM shares WHERE docId = ?', docId);
      this.broadcastLive(docId, { live: true, type: 'revoked', docId });
      // and their live connections end (they stayed open, still able to see and send strokes)
      for (const ws of this.ctx.getWebSockets()) {
        const a = ws.deserializeAttachment() || {};
        if (a.guest && a.docId === docId) { try { ws.close(4003, 'revoked'); } catch { /* closing */ } }
      }
      try {
        const reg = this.env.USER.get(this.env.USER.idFromName('shares_registry'));
        await reg.fetch(new Request('http://internal/registry/del', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerEmail: String(this.kvGet('email') || '').toLowerCase(),
            docId
          })
        }));
      } catch (e) {}
      return json({ ok: true });
    }

    // GET /settings : fetch user profile preferences (Gemini key & model preference)
    if (p[0] === 'settings' && req.method === 'GET') {
      return json({
        geminiKey: this.kvGet('geminiKey') || '',
        geminiModel: this.kvGet('geminiModel') || ''
      });
    }

    // PUT /settings : sync user profile preferences across all devices
    if (p[0] === 'settings' && req.method === 'PUT') {
      const b = await req.json().catch(() => ({}));
      if (b.geminiKey !== undefined) this.kvSet('geminiKey', b.geminiKey);
      if (b.geminiModel !== undefined) this.kvSet('geminiModel', b.geminiModel);
      return json({ ok: true });
    }

    // GET /google-token : a fresh pass for this person's Google Drive app folder, where PDFs and pictures are kept.
    if (p[0] === 'google-token' && req.method === 'GET') {
      const t = await this.googleToken();
      if (!t) return json({ error: 'no-google' }, 404);
      // With it, the device's sealed pass (made once per refresh token and kept in memory).
      const rt = this.kvGet('grt');
      if (rt && (!this._seal || this._sealRt !== rt)) { this._seal = await sealPass(this.env, rt, this.kvGet('sub') || ''); this._sealRt = rt; }
      return json({ access_token: t, exp: this.gexp, seal: rt ? this._seal : undefined });
    }

    // POST /ocr : Handwriting transcription or photo text + boxes via Gemini Flash
    if (p[0] === 'ocr' && req.method === 'POST') {
      const apiKey = this.kvGet('geminiKey') || this.env.GEMINI_KEY;
      if (!apiKey) return json({ error: 'no-gemini-key' }, 501);
      const body = await req.json().catch(() => ({}));
      const image = body.image;
      const mimeType = body.mimeType || 'image/jpeg';
      const isPhoto = body.mode === 'photo';
      const n = Math.max(1, Math.min(40, Number(body.n) || 1));
      const model = GEMINI_MODELS.has(body.model) ? body.model : 'gemini-4-hydrogen';
      if (!image) return json({ error: 'no-image' }, 400);

      const prompt = isPhoto
        ? 'Read all printed or handwritten text lines in this image in reading order. Return ONLY a valid JSON array of objects, each with "t" (exact text on that line) and "b" ([ymin, xmin, ymax, xmax] bounding box normalized from 0 to 1000). Return [] if there is no readable text.'
        : n > 1
          ? `You are an expert handwriting transcription assistant. This image has ${n} numbered rows of handwritten English text (each row has a red number at the left). Transcribe each row carefully. Preserve all words, numbers, punctuation and spaces as written. Return ONLY a valid JSON array of ${n} strings in order, one per row. If a row contains only a mark or doodle, use "".`
          : 'Transcribe all handwritten words and notes in this image. Return ONLY the transcribed text. Do not add quotes, markdown, or commentary.';

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

      let res = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mimeType, data: image } }
            ]
          }],
          generationConfig: {
            temperature: 0,
            responseMimeType: (isPhoto || n > 1) ? 'application/json' : 'text/plain'
          }
        })
      });

      // Automatic fallback if requested model is 404 (not enabled/released) or 429 (quota hit)
      if (!res.ok && model !== 'gemini-3.5-flash-lite' && (res.status === 404 || res.status === 429 || res.status === 503)) {
        const fallbackUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
        const fallbackRes = await fetch(fallbackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: image } }
              ]
            }],
            generationConfig: {
              temperature: 0,
              responseMimeType: (isPhoto || n > 1) ? 'application/json' : 'text/plain'
            }
          })
        });
        if (fallbackRes.ok) {
          res = fallbackRes;
        }
      }

      if (!res.ok) {
        const err = await res.text().catch(() => '');
        return json({ error: 'gemini-failed', detail: err.slice(0, 200) }, 502);
      }

      this.recordOcr(1);
      const data = await res.json();
      const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      if (isPhoto) {
        let lines = [];
        try {
          const clean = raw.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/g, '').trim();
          const arr = JSON.parse(clean);
          if (Array.isArray(arr)) {
            lines = arr.map(it => {
              const t = String(it && it.t || '').trim();
              const b = Array.isArray(it && it.b) && it.b.length === 4 ? it.b.map(Number) : null;
              if (!t || !b || b.some(v => !Number.isFinite(v))) return null;
              const y0 = Math.max(0, Math.min(1000, b[0])), x0 = Math.max(0, Math.min(1000, b[1]));
              const y1 = Math.max(0, Math.min(1000, b[2])), x1 = Math.max(0, Math.min(1000, b[3]));
              return x1 > x0 && y1 > y0 ? { t, b: [y0, x0, y1, x1] } : null;
            }).filter(Boolean);
          }
        } catch { lines = []; }
        return json({ ok: true, lines });
      }
      let text = raw;
      if (n > 1) {
        try {
          const clean = raw.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/g, '').trim();
          text = JSON.parse(clean);
        } catch { text = []; }
      }
      return json({ ok: true, text });
    }

    // POST /ai/outline : AI-generated Table of Contents / Outline from PDF headings & text
    if (p[0] === 'ai' && p[1] === 'outline' && req.method === 'POST') {
      const apiKey = this.kvGet('geminiKey') || this.env.GEMINI_KEY;
      if (!apiKey) return json({ error: 'no-gemini-key' }, 501);
      const body = await req.json().catch(() => ({}));
      const text = body.text || '';
      const numPages = Number(body.numPages) || 100;
      if (!text.trim()) return json({ ok: true, outline: [] });

      const prompt = `You are a document indexing assistant. Here is raw text from the Table of Contents or section headers of a ${numPages}-page PDF:\n\n${text.slice(0, 35000)}\n\nExtract and return a clean, comprehensive Table of Contents JSON array of objects. Each object must have:
- "title": Clean section title (string, remove trailing dots, numbers, or page markers)
- "page": Target 1-based page number (integer, max ${numPages})
- "depth": 0 for main chapters/parts, 1 for subsections, 2 for sub-subsections

Return ONLY the valid JSON array without commentary or code fences.`;

      const reqModel = this.kvGet('geminiModel') || 'gemini-4-hydrogen';
      const model = GEMINI_MODELS.has(reqModel) ? reqModel : 'gemini-4-hydrogen';
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

      try {
        let res = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
          })
        });
        if (!res.ok) {
          const fallbackUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
          res = await fetch(fallbackUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
            })
          });
        }
        if (res.ok) {
          this.recordOcr(1);
          const j = await res.json();
          const raw = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return json({ ok: true, outline: parsed });
          }
        }
      } catch (err) {
        console.warn('AI outline error:', err);
      }
      return json({ ok: true, outline: [] });
    }

    // POST /ai/explain : words/pages chosen by holding on them (vB20/vB21/vB22): translation, meaning, search, or Ask AI.
    if (p[0] === 'ai' && p[1] === 'explain' && req.method === 'POST') {
      const apiKey = this.kvGet('geminiKey') || this.env.GEMINI_KEY;
      if (!apiKey) return json({ error: 'no-gemini-key' }, 501);
      const body = await req.json().catch(() => ({}));
      const isAsk = body.kind === 'ask';
      const text = String(body.text || '').slice(0, isAsk ? 12000 : 2000).trim();
      const image = isAsk && typeof body.image === 'string' ? body.image : '';
      const mimeType = body.mimeType || 'image/jpeg';
      if (!text && !image) return json({ error: 'no-text' }, 400);
      const LANG = { hi: 'Hindi', en: 'English', mr: 'Marathi', bn: 'Bengali', gu: 'Gujarati', pa: 'Punjabi', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', or: 'Odia', ur: 'Urdu', ne: 'Nepali', sa: 'Sanskrit', fr: 'French', de: 'German', es: 'Spanish', ar: 'Arabic', ru: 'Russian', ja: 'Japanese', 'zh-CN': 'Chinese' };
      const to = LANG[body.to] || 'Hindi', context = String(body.context || '').slice(0, 600).replace(/"/g, "'");
      const question = String(body.question || 'Explain this simply for a student.').slice(0, 400).trim();
      const isSearch = body.kind === 'search';
      const prompt = body.kind === 'translate'
        ? `Translate the following text into ${to}. Return ONLY the translation, with no notes or quotes.\n\n${text}`
        : isSearch
          ? `Search Google for: "${text}"${context ? ` (from this passage: "${context}")` : ''}. Give a clear, accurate summary for a student in 2 to 4 short sentences. Plain text only, no markdown or asterisks.`
          : isAsk
            ? `You are a helpful study assistant. Answer the student's question clearly in plain text (no markdown or asterisks, 3 to 6 short sentences or numbered points). Question: "${question}"${text ? `\n\nNotes / Passage:\n${text}` : ''}${context ? `\n\nSurrounding context:\n${context}` : ''}`
            : `Explain the meaning of the text below in simple English for a student, in at most 80 words.${context ? ` It comes from this passage, so give the meaning it has there (for a legal or technical term, its meaning in that field): "${context}"` : ''} Plain text only, no markdown.\n\nText: ${text}`;
      const reqModel = this.kvGet('geminiModel') || 'gemini-4-hydrogen';
      const model = GEMINI_MODELS.has(reqModel) ? reqModel : 'gemini-4-hydrogen';
      const parts = [{ text: prompt }];
      if (image) parts.push({ inline_data: { mime_type: mimeType, data: image } });
      const payload = { contents: [{ parts }], generationConfig: { temperature: 0.2 } };
      if (isSearch && !body.noGround) payload.tools = [{ google_search: {} }]; // noGround: Google refused live search (2026-12-17)
      // at most 15 s a model (2026-12-17: the top model sometimes did not answer at all)
      const ask = m => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`, {
        signal: globalThis.AbortSignal.timeout(15000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      try {
        let res = isSearch ? null : await ask(model).catch(() => null); // search: straight to the fast Lite model
        if (res && !res.ok) res = null;
        if (!res) res = await ask('gemini-3.5-flash-lite');
        if (!res.ok) return json({ error: 'gemini-failed', detail: (await res.text().catch(() => '')).slice(0, 200) }, 502);
        this.recordOcr(1);
        const j = await res.json();
        const out = (j?.candidates?.[0]?.content?.parts?.map(x => x.text || '').join('') || '').trim();
        if (!out) return json({ error: 'empty' }, 502);
        const sources = [];
        if (isSearch && Array.isArray(j?.candidates?.[0]?.groundingMetadata?.groundingChunks)) {
          const seen = new Set();
          for (const ch of j.candidates[0].groundingMetadata.groundingChunks) {
            const u = String(ch?.web?.uri || '').trim();
            if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
            seen.add(u);
            let host = '';
            try { host = new URL(u).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
            sources.push({ title: String(ch?.web?.title || host || u).trim(), url: u, host });
            if (sources.length >= 5) break;
          }
        }
        return json({ ok: true, text: out, sources });
      } catch (err) {
        return json({ error: 'gemini-failed', detail: String(err && err.message || err).slice(0, 200) }, 502);
      }
    }

    // GET /meta/k/id : one record's entry, if the service holds it.
    if (p[0] === 'meta' && KINDS.has(p[1]) && p[2] && req.method === 'GET') {
      const r = this.sql.exec('SELECT k, id, s, size, parts, info, gz FROM recs WHERE k = ? AND id = ?', p[1], p[2]).toArray()[0];
      return r ? json(r) : json({ error: 'missing' }, 404);
    }

    // GET /changes?since=s : what changed after s, oldest first (metadata only; blobs are fetched one by one).
    if (p[0] === 'changes' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0), limit = Math.min(1000, Number(url.searchParams.get('limit') || 500));
      const curSeq = this.seq();
      if (since >= curSeq) {
        return json({ items: [], more: false, seq: curSeq });
      }
      // INDEXED BY: left to itself, Cloudflare's SQLite went through the whole table for every question (k IN ... made it
      // pick another index), so one new page cost every record of the library in "rows read": the free plan's 5 million
      // a day ran out on 2026-11-27. tests/rows.mjs measures it.
      const rows = this.sql.exec(`SELECT k, id, s, size, parts, info, gz FROM recs INDEXED BY recs_s WHERE s > ? AND k IN ${FEED} ORDER BY s LIMIT ?`, since, limit + 1).toArray();
      return json({ items: rows.slice(0, limit), more: rows.length > limit, seq: curSeq });
    }

    // GET /list/b : all records of one kind (the weekly snapshots).
    if (p[0] === 'list' && KINDS.has(p[1]) && req.method === 'GET') {
      return json({ items: this.sql.exec('SELECT k, id, s, size, parts, info, gz FROM recs WHERE k = ? AND size >= 0 ORDER BY s', p[1]).toArray() });
    }

    // GET /blob/k/id/n : one piece of a stored blob.
    if (p[0] === 'blob' && KINDS.has(p[1]) && p[2] && req.method === 'GET') {
      const r = this.sql.exec('SELECT s FROM recs WHERE k = ? AND id = ?', p[1], p[2]).toArray()[0];
      const part = this.sql.exec('SELECT data FROM parts WHERE k = ? AND id = ? AND n = ?', p[1], p[2], Number(p[3] || 0)).toArray()[0];
      if (!r || !part) return json({ error: 'missing' }, 404);
      return new Response(part.data, { headers: { 'Content-Type': 'application/octet-stream', 'X-Seq': String(r.s) } });
    }

    // PUT /part/upload-id/n : one piece of a large blob, held until it is committed.
    if (p[0] === 'part' && p[1] && req.method === 'PUT') {
      const data = await req.arrayBuffer();
      if (data.byteLength > PART + 1024) return json({ error: 'too-big' }, 413);
      this.sql.exec('INSERT OR REPLACE INTO pending (up, n, data, t) VALUES (?, ?, ?, ?)', p[1], Number(p[2] || 0), data, Date.now());
      return json({ ok: true });
    }

    // PUT /blob/k/id (body = the whole blob, when it fits in one piece) or POST /commit/k/id {up, parts}:
    // store a new version. base (query) = the version the device last saw; a mismatch answers 409 with the
    // current version, and the device merges and tries again. No base = store regardless (attached files).
    if ((p[0] === 'blob' && req.method === 'PUT') || (p[0] === 'commit' && req.method === 'POST')) {
      const k = p[1], id = p[2];
      if (!KINDS.has(k) || !id || id.length > 80) return json({ error: 'bad' }, 400);
      let body = null, up = null, parts = 1;
      if (p[0] === 'blob') {
        body = await req.arrayBuffer();
        if (body.byteLength > PART + 1024) return json({ error: 'too-big' }, 413);
      } else {
        const j = await req.json();
        up = String(j.up || ''); parts = Number(j.parts) || 0;
        const have = this.sql.exec('SELECT COUNT(*) AS c FROM pending WHERE up = ?', up).toArray()[0].c;
        if (!up || !parts || have !== parts) return json({ error: 'parts-missing', have }, 400);
      }
      const q = url.searchParams, cur = this.sql.exec('SELECT s, size FROM recs WHERE k = ? AND id = ?', k, id).toArray()[0];
      if (q.has('base') && Number(q.get('base')) !== (cur ? cur.s : 0)) return json({ error: 'conflict', s: cur ? cur.s : 0 }, 409);
      // Each person's share of the service is capped (QUOTA_MB, default 500), so the account keeps room for others.
      const newSize = Number(q.get('size') || (body ? body.byteLength : 0));
      if (k === 'a' && this.usedBytes() - (cur && cur.size > 0 ? cur.size : 0) + newSize > this.quota()) { // files only: writing always gets through
        if (up) this.sql.exec('DELETE FROM pending WHERE up = ?', up);
        return json({ error: 'full', used: this.usedBytes(), quota: this.quota() }, 507);
      }
      const s = this.nextSeq();
      this.sql.exec('DELETE FROM parts WHERE k = ? AND id = ?', k, id);
      if (body) this.sql.exec('INSERT INTO parts (k, id, n, data) VALUES (?, ?, 0, ?)', k, id, body);
      else {
        this.sql.exec('INSERT INTO parts (k, id, n, data) SELECT ?, ?, n, data FROM pending WHERE up = ?', k, id, up);
        this.sql.exec('DELETE FROM pending WHERE up = ?', up);
      }
      this.sql.exec('DELETE FROM pending WHERE t < ?', Date.now() - 864e5); // pieces of uploads that never finished
      const size = Number(q.get('size') || (body ? body.byteLength : 0));
      this.sql.exec(`INSERT INTO recs (k, id, s, size, parts, info, gz) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (k, id) DO UPDATE SET s = excluded.s, size = excluded.size, parts = excluded.parts, info = excluded.info, gz = excluded.gz`,
        k, id, s, size, parts, q.get('info') || '', q.get('gz') === '1' ? 1 : 0);
      const oldSize = (cur && cur.size > 0 ? cur.size : 0);
      this._cachedBytes = Math.max(0, this.usedBytes() - oldSize + (size > 0 ? size : 0));
      this.kvSet('total_bytes', this._cachedBytes);
      if (k !== 'b') this.broadcast(s);
      return json({ s });
    }

    // DELETE /blob/k/id : an attached file leaves a marker in the feed (size -1) so other devices drop it too;
    // a snapshot just goes.
    if (p[0] === 'blob' && KINDS.has(p[1]) && p[2] && req.method === 'DELETE') {
      const curDel = this.sql.exec('SELECT size FROM recs WHERE k = ? AND id = ?', p[1], p[2]).toArray()[0];
      const oldSize = (curDel && curDel.size > 0 ? curDel.size : 0);
      this._cachedBytes = Math.max(0, this.usedBytes() - oldSize);
      this.kvSet('total_bytes', this._cachedBytes);
      this.sql.exec('DELETE FROM parts WHERE k = ? AND id = ?', p[1], p[2]);
      // A snapshot just goes; so does a file that moved to the person's Google Drive (?moved=1): it still exists.
      if (p[1] === 'b' || url.searchParams.get('moved') === '1') { this.sql.exec('DELETE FROM recs WHERE k = ? AND id = ?', p[1], p[2]); return json({ ok: true }); }
      const s = this.nextSeq();
      this.sql.exec(`INSERT INTO recs (k, id, s, size, parts, info, gz) VALUES (?, ?, ?, -1, 0, '', 0)
        ON CONFLICT (k, id) DO UPDATE SET s = excluded.s, size = -1, parts = 0`, p[1], p[2], s);
      this.broadcast(s);
      return json({ s });
    }

    if (p[0] === 'usage-ocr' && req.method === 'POST') {
      const u = this.recordOcr(1);
      return json({ ok: true, ocrCallsToday: u?.ocrCalls || 0 });
    }

    if (p[0] === 'admin' && p[1] === 'users') {
      const myEmail = String(this.kvGet('email') || '').toLowerCase();
      const owner = ownerEmailOf(this.env);
      if (!owner || myEmail !== owner) return json({ error: 'forbidden' }, 403);
      const cfg = this.env.USER.get(this.env.USER.idFromName('app_config'));
      if (req.method === 'GET') {
        const extraUsers = await getExtraAllowed(this.env);
        return json({ owner, envUsers: envAllowedList(this.env), extraUsers });
      }
      if (req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const email = String(b.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'invalid-email', message: 'Please enter a valid email address.' }, 400);
        const r = await cfg.fetch(new Request('http://internal/config/allowed', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
        }));
        const j = await r.json().catch(() => ({}));
        return json({ ok: true, owner, envUsers: envAllowedList(this.env), extraUsers: j.extra || [] });
      }
      if (req.method === 'DELETE') {
        const b = await req.json().catch(() => ({}));
        const email = decodeURIComponent(String(b.email || p[2] || '').trim().toLowerCase());
        if (!email) return json({ error: 'invalid-email' }, 400);
        if (envAllowedList(this.env).includes(email)) {
          return json({ error: 'in-cloudflare', message: 'This email is listed in Cloudflare ALLOWED and must be changed there.' }, 400);
        }
        const r = await cfg.fetch(new Request('http://internal/config/allowed', {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
        }));
        const j = await r.json().catch(() => ({}));
        // Their devices are signed out now. (If their account is not known yet, the 5-minute check does it.)
        let signedOut = false;
        if (/^\d{5,40}$/.test(String(j.sub || ''))) {
          try { signedOut = !!(await this.env.USER.get(this.env.USER.idFromName(j.sub)).revokeAll()); } catch { /* the 5-minute check */ }
        }
        return json({ ok: true, owner, envUsers: envAllowedList(this.env), extraUsers: j.extra || [], signedOut });
      }
    }

    if (p[0] === 'me' && req.method === 'GET') {
      const n = this.sql.exec('SELECT COUNT(*) AS c FROM sessions').toArray()[0].c;
      const myEmail = String(this.kvGet('email') || '').toLowerCase();
      const isOwner = !!ownerEmailOf(this.env) && myEmail === ownerEmailOf(this.env);
      // vB55 (owner: "don't show B's email address to C"): everyone was sent every allowed address. Only the owner is now;
      // others get the people they shared with themselves, like Gmail suggests addresses already written to.
      const friends = (isOwner ? await allAllowedEmails(this.env) : this.sentTo()).filter(e => e !== myEmail);
      const u = this.trackUsage(false, 0, false);
      await this.syncGlobalUsage(true);
      let usageSummary = null;
      try {
        const gStub = this.env.USER.get(this.env.USER.idFromName('app_usage'));
        const sr = await gStub.fetch(new Request(`http://internal/usage/summary?sub=${encodeURIComponent(mySub || '')}&date=${encodeURIComponent(u.date)}${isOwner ? '&names=1' : ''}`));
        if (sr.ok) usageSummary = await sr.json();
      } catch {}
      const cfTotalToday = usageSummary ? usageSummary.cfTotal : (u?.cfCalls || 0);
      const ocrTotalToday = usageSummary ? usageSummary.ocrTotal : (u?.ocrCalls || 0);
      const totalBytesAll = usageSummary ? usageSummary.bytesTotal : this.usedBytes();
      const cfStorageLimit = 5 * 1024 * 1048576;
      return json({
        email: this.kvGet('email'),
        isOwner,
        devices: n,
        bytes: this.usedBytes(),
        quota: this.quota(),
        totalBytesAll,
        cfStorageLimit,
        drive: !!this.kvGet('grt'),
        seq: this.seq(),
        friends,
        cfCallsToday: u?.cfCalls || 0,
        cfTotalToday,
        cfLimit: 100000,
        ocrCallsToday: u?.ocrCalls || 0,
        ocrTotalToday,
        ocrLimit: 1500,
        usageUsers: usageSummary?.users || [{ me: true, label: 'You', cfCalls: u?.cfCalls || 0, ocrCalls: u?.ocrCalls || 0, bytes: this.usedBytes() }],
        merged: true
      });
    }

    if (p[0] === 'signout' && req.method === 'POST') {
      this.sql.exec('DELETE FROM sessions WHERE h = ?', sess);
      this.closeSockets(sess);
      return json({ ok: true });
    }

    // GET /sessions : the devices signed in to this account (name, when signed in, when last used, which is this one).
    // DELETE /sessions/<id> : sign that device out (id = the first 16 characters of its key's hash).
    if (p[0] === 'sessions' && req.method === 'GET') {
      const rows = this.sql.exec('SELECT h, created, seen, label FROM sessions ORDER BY seen DESC').toArray();
      return json({ items: rows.map(r => ({ id: r.h.slice(0, 16), label: r.label || 'Device', created: r.created, seen: r.seen, current: r.h === sess })) });
    }
    if (p[0] === 'sessions' && p[1] && req.method === 'DELETE') {
      const r = this.sql.exec('SELECT h FROM sessions WHERE substr(h, 1, 16) = ?', p[1]).toArray()[0];
      if (!r) return json({ error: 'missing' }, 404);
      this.sql.exec('DELETE FROM sessions WHERE h = ?', r.h);
      this.closeSockets(r.h);
      return json({ ok: true, self: r.h === sess });
    }

    return json({ error: 'not-found' }, 404);
  }

  broadcastLive(docId, msg, excludeWs = null) {
    const raw = typeof msg === 'string' ? msg : JSON.stringify(msg);
    let guestRaw = raw; // vB30: "Only me" voice notes are not streamed to friends
    const add = msg && msg.delta && msg.delta.add;
    if (Array.isArray(add) && add.some(onlyMe)) guestRaw = JSON.stringify({ ...msg, delta: { ...msg.delta, add: add.filter(it => !onlyMe(it)) } });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const a = ws.deserializeAttachment() || {};
      if (a.ok && (a.docId === docId || !a.guest)) {
        try { ws.send(a.guest ? guestRaw : raw); } catch {}
      }
    }
  }

  async webSocketMessage(ws, msg) {
    let m = null;
    try { m = JSON.parse(typeof msg === 'string' ? msg : new TextDecoder().decode(msg)); } catch { /* not ours */ }
    if (!m) return;
    const a = ws.deserializeAttachment() || {};
    if (!a.ok) {
      let h = m.token ? await this.session(m.token) : null;
      if (h && !(await this.allowedNow())) { this.revokeAll(); h = null; }
      if (h) {
        ws.serializeAttachment({ ok: true, h, email: String(this.kvGet('email') || '') });
        ws.send(JSON.stringify({ hello: true, s: this.seq() }));
      } else ws.close(4001, 'signin');
      return;
    }
    if (m.ping) { ws.send(JSON.stringify({ pong: true, s: this.seq() })); return; }
    // Live ink & cursor streaming across the share room
    if (m.live && m.docId) {
      if (m.type === 'cursor') {
        if (a.guest && (!a.canWrite || m.docId !== a.docId)) return;
        this.broadcastLive(m.docId, {
          live: true, type: 'cursor', docId: m.docId, pageId: m.pageId,
          x: Number(m.x), y: Number(m.y),
          cid: String(m.cid || 'peer').slice(0, 32),
          who: nameOf(a.email) || (a.guest ? 'Friend' : 'Owner')
        }, ws);
        return;
      }
      if (a.guest && (!a.canWrite || m.docId !== a.docId || !m.delta)) return; // guests: edits only, and only to the shared notebook
      this.broadcastLive(m.docId, m, ws);
    }
  }

  async webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch { /* already closed */ } }
}

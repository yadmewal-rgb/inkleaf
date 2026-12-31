// Live sync through Inkleaf's own Cloudflare service (server/worker.js), plus backup files.
//
// How it works
// - Everything is saved on the device first (IndexedDB). Sync only ever runs in the background.
// - Each record (folder, notebook, page, attached file) is stored on the service as its own versioned blob,
//   so only what changed is transferred. Every change on the service gets the next sequence number.
// - Pushing: a moment after something is saved here, the changed records are uploaded. Each upload says which
//   version it builds on; if another device got there first, its version is fetched, merged and sent again.
// - Pulling: the service tells every open device about a change over a live connection (WebSocket), and the
//   device asks for what changed. A page edited on two devices is merged stroke by stroke, so nothing is lost.
// - Sign-in: Google, once per device. The service then gives this device its own key, which does not expire.
import { db, assetIdsOf, itemFiles, loadPages, newJournal, dayIndex } from './db.js';
import { h, uid, bus, loadScript, downloadBlob, bufToB64, b64ToBuf, editedAt, ACCENTS, applyAppearance, getAppearance } from './util.js';
import { modal, toast, confirmBox, busy, chipGroup } from './ui.js';
import { I } from './icons.js';
import { setPdfProvider, pdfArrived, notePdfProgress } from './pdfrender.js';
import { countedFetch, countSocket, driveTrack, trackDownload, dataNow, speedNow, memoryNow, driveNow, resetData, badgeOn, setBadgeOn, fmtBytes, fmtSpeed, fmtAgo, fmtLeft } from './meters.js';
import { hwOn, setHwOn, status as hwStatus, setCloudOcr, setDirectOcrReport, setGuestCheck, getHwUsage, setHwLimit, setHwModel, getHwModelConfig, getActiveHwModel, formatModelName, updateHwUsageFromServer } from './hwsearch.js';
import {
  getDeepPrefs, setDeepPrefs, toggleDocDeepPin, getDeepStatus, startDeepIndexing, stopDeepIndexing,
  getDeepQueueOverview, getDeepDocBundleData, applyDeepDocBundleData, setDeepDriveSyncHooks, setDeepGuestCheck, syncDeepDriveAll,
  DAY_CAP, BOOST_CAP, deepModel
} from './deepindex.js';
export { updateHwUsageFromServer };

// Version names (owner, 2026-12-03): the hundreds are a letter, A = 0, B = 1, C = 2 ...: v111 is vB11, v200 is vC00.
export const APP_VER = 'vB56';
const SERVER = 'https://inkleaf-sync.yadmewal.workers.dev';
// drive.appdata: Inkleaf's hidden app folder (files it syncs); drive.file: only files Inkleaf itself creates, used
// for the visible "Inkleaf" folder holding copies of the PDFs under their real names.
const SCOPE = 'openid email https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/drive.file';
const DRIVE = 'https://www.googleapis.com';
const STORES = { a: 'assets', f: 'folders', d: 'docs', p: 'pages' };
const PART = 1_400_000; // pieces of large files (the service keeps at most 1.5 MB per piece)
const PUSH_MS = 250;    // delay between a local save and its upload
const POLL_LIVE = 60000, POLL_NOLIVE = 6000, POLL_IDLE = 30000; // checks besides the live connection

let rawHttp = (url, opts) => fetch(url, opts);
export const _setHttp = fn => { rawHttp = fn; };        // tests swap in a fake service
const http = (url, opts) => countedFetch(rawHttp, url, opts); // every byte Inkleaf moves is counted (meters.js)
export const _http = (url, opts) => http(url, opts); // for the check
let rawSocket = url => new WebSocket(url);
export const _setSocket = fn => { rawSocket = fn; };
const makeSocket = url => countSocket(rawSocket(url));

// Built-in Google OAuth client, so devices do not need one pasted in. A client ID is public by design.
const CLIENT_ID = '473809010149-3hhf0nu5aisisgvu3gnaee49lfgdlga2.apps.googleusercontent.com';

let server = SERVER;
let session = null;   // {token, email}
let off = false;      // sync turned off on this device
let st = {};          // "k_id" -> {lm: local "modified" when last in step, s: the service's version}
let cursor = 0;       // the newest change seen
const openDocs = new Set(); // notebooks open in the editor (two when side by side)
let pushT = 0, loopT = 0, stateT = 0, pullT = 0;
let chain = Promise.resolve();
let status = { state: 'off', text: 'Sync is not set up' };

export const syncStatus = () => status;
export const isSignedIn = () => !!session;

// What the sync has done lately, for the health line in Settings: when a change last went out, when the service was
// last checked, and anything waiting or failing.
const health = { sent: 0, checked: 0, err: null };
export function syncHealth() {
  return {
    ...health, waiting: writeSeq !== pushedSeq,
    files: assetQ.length + assetActive, retrying: assetRetry.size, live: wsLive, signedIn: !!session && !off
  };
}
function setStatus(state, text) {
  if (status.state === state && status.text === text) return;
  status = { state, text };
  bus.emit('sync-status', status);
  scheduleTargetsUpdate();
}

// Per-notebook and per-folder sync indicator state (OneDrive-style).
const inFlightDocs = new Set(), inFlightFolders = new Set();
const pendingDocs = new Set(), pendingFolders = new Set();
const assetDocs = new Map(); // assetId -> Set<docId>
const readyAssets = new Set(); // assetId confirmed locally present (data or deleted)
let docFolderMap = null, folderParentMap = null;
const staleDocMeta = new Set(), staleFolderMeta = new Set();
let curTargets = { docs: new Set(), folders: new Set() };
let targetsRunning = false, targetsAgain = false;

export const syncTargets = () => curTargets;
export const _setSyncTargets = (docs = [], folders = []) => {
  curTargets = { docs: new Set(docs), folders: new Set(folders) };
  bus.emit('sync-targets', curTargets);
};

const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));

function scheduleTargetsUpdate() {
  if (targetsRunning) { targetsAgain = true; return; }
  targetsRunning = true;
  Promise.resolve().then(refreshSyncTargets).finally(() => {
    targetsRunning = false;
    if (targetsAgain) { targetsAgain = false; scheduleTargetsUpdate(); }
  });
}

async function ensureTargetMaps() {
  if (!docFolderMap || !folderParentMap) {
    staleDocMeta.clear();
    staleFolderMeta.clear();
    const [allDocs, allFolders] = await Promise.all([db.all('docs').catch(() => []), db.all('folders').catch(() => [])]);
    docFolderMap = new Map(allDocs.map(d => [d.id, d.folderId || null]));
    folderParentMap = new Map(allFolders.map(f => [f.id, f.parentId || null]));
    return;
  }
  if (staleDocMeta.size) {
    const ids = [...staleDocMeta];
    staleDocMeta.clear();
    const recs = await Promise.all(ids.map(id => db.get('docs', id).catch(() => null)));
    for (let i = 0; i < ids.length; i++) {
      const r = recs[i];
      if (r && !r.deleted) docFolderMap.set(ids[i], r.folderId || null);
      else docFolderMap.delete(ids[i]);
    }
  }
  if (staleFolderMeta.size) {
    const ids = [...staleFolderMeta];
    staleFolderMeta.clear();
    const recs = await Promise.all(ids.map(id => db.get('folders', id).catch(() => null)));
    for (let i = 0; i < ids.length; i++) {
      const r = recs[i];
      if (r && !r.deleted) folderParentMap.set(ids[i], r.parentId || null);
      else folderParentMap.delete(ids[i]);
    }
  }
}

async function refreshSyncTargets() {
  const active = status.state === 'syncing' || assetActive > 0 || assetQ.length > 0 || inFlightDocs.size > 0 || inFlightFolders.size > 0;
  const docs = new Set();
  const folders = new Set();
  if (active) {
    for (const id of inFlightDocs) docs.add(id);
    for (const id of pendingDocs) docs.add(id);
    for (const id of inFlightFolders) folders.add(id);
    for (const id of pendingFolders) folders.add(id);
    const qAssetIds = [...assetBusy, ...assetQ.map(([id]) => id)];
    if (qAssetIds.length) {
      if (qAssetIds.some(aid => !assetDocs.has(aid))) {
        const pages = await db.pageList().catch(() => []);
        for (const p of pages) {
          if (p.deleted || !p.docId) continue;
          for (const aid of assetIdsOf([p])) {
            if (!assetDocs.has(aid)) assetDocs.set(aid, new Set());
            assetDocs.get(aid).add(p.docId);
          }
        }
        for (const aid of qAssetIds) if (!assetDocs.has(aid)) assetDocs.set(aid, new Set());
      }
      for (const aid of qAssetIds) {
        const set = assetDocs.get(aid);
        if (set) for (const did of set) docs.add(did);
      }
    }
    if (docs.size || folders.size) {
      await ensureTargetMaps();
      const addAncestors = startFid => {
        const seen = new Set();
        let fid = startFid;
        while (fid && !seen.has(fid) && folderParentMap.has(fid)) {
          seen.add(fid);
          folders.add(fid);
          fid = folderParentMap.get(fid);
        }
      };
      for (const did of docs) {
        const fid = docFolderMap.get(did);
        if (fid) addAncestors(fid);
      }
      for (const fid of [...folders]) {
        const pid = folderParentMap.get(fid);
        if (pid) addAncestors(pid);
      }
    }
  }
  if (!sameSet(curTargets.docs, docs) || !sameSet(curTargets.folders, folders)) {
    curTargets = { docs, folders };
    bus.emit('sync-targets', curTargets);
  }
}

// One sync operation at a time.
const exclusive = fn => {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
};

function saveState() {
  clearTimeout(stateT);
  stateT = setTimeout(() => {
    db.setMeta('cloudState', st).catch(() => {});
    db.setMeta('cloudCursor', cursor).catch(() => {});
  }, 300);
}

// ---------------------------------------------------------------- sign-in
// Google is asked once per device. The authorization code goes to the sync service, which keeps a long-lasting
// Google pass for the person's Drive app folder (where PDFs and pictures are stored) and answers with this
// device's own key.
async function googleCode() {
  await loadScript('https://accounts.google.com/gsi/client');
  return new Promise((res, rej) => {
    const client = google.accounts.oauth2.initCodeClient({
      client_id: CLIENT_ID,
      scope: SCOPE,
      ux_mode: 'popup',
      callback: r => { if (r.error) rej(new Error(r.error_description || r.error)); else res(r.code); },
      error_callback: e => rej(new Error(e && e.type === 'popup_closed' ? 'Sign-in was cancelled.' : 'Google sign-in could not open. Allow pop-ups and try again.'))
    });
    client.requestCode();
  });
}

// The name a device shows under in Settings > Signed-in devices, e.g. "iPad · Chrome" or "Windows · Edge (app)".
const deviceLabel = () => {
  const u = navigator.userAgent;
  const dev = /iPad|Macintosh.*Mobile|Macintosh(?=.*Safari)(?=.*Version)/.test(u) && navigator.maxTouchPoints > 1 ? 'iPad'
    : /iPhone/.test(u) ? 'iPhone' : /Android/.test(u) ? (/Mobile/.test(u) ? 'Android phone' : 'Android tablet')
      : /Windows/.test(u) ? 'Windows' : /Mac OS X/.test(u) ? 'Mac' : /Linux/.test(u) ? 'Linux' : 'Device';
  const app = /EdgiOS|EdgA|Edg\//.test(u) ? 'Edge' : /CriOS|Chrome\//.test(u) ? 'Chrome' : /FxiOS|Firefox\//.test(u) ? 'Firefox'
    : /SamsungBrowser/.test(u) ? 'Samsung Internet' : /Safari\//.test(u) ? 'Safari' : '';
  let standalone = false;
  try { standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; } catch { /* old browser */ }
  return dev + (app ? ' · ' + app : '') + (standalone ? ' (app)' : '');
};

export async function signIn() {
  const code = await googleCode();
  const r = await http(server + '/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, label: deviceLabel() }) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 403 && j.error === 'not-allowed') throw new Error(`${j.email} is not on Inkleaf's list of allowed accounts. Add it to ALLOWED in Cloudflare.`);
  if (j.error === 'no-google-secret') throw new Error('The sync service is missing its Google setting (GOOGLE_SECRET in Cloudflare).');
  if (!r.ok || !j.token) throw new Error(j.error === 'google-rejected' ? 'Google did not confirm the sign-in. Try again.' : 'The sync service did not answer (' + r.status + ').');
  const old = session;
  session = { token: j.token, email: j.email };
  // Signing in again on this device (e.g. "Link Google Drive") replaces its earlier sign-in instead of adding one.
  if (old && old.token !== j.token) http(server + '/signout', { method: 'POST', headers: { Authorization: 'Bearer ' + old.token } }).catch(() => {});
  gTok = null; driveOn = null; visibleOk = null; visFolder = null;
  // The sealed Drive pass belongs to the earlier sign-in: another account's must never be used, and the person's own
  // may be the old link. Ask the sync service for a fresh one first, even on the Drive route (review 2026-12-03).
  sealCheck = true;
  if (!old || String(old.email || '').toLowerCase() !== String(j.email || '').toLowerCase()) { driveSeal = null; db.setMeta('driveSeal', null).catch(() => {}); }
  await db.setMeta('cloud', session);
}

// ---------------------------------------------------------------- PDFs and pictures in the person's Google Drive
// Attached files are kept in the hidden Inkleaf app folder of the person's own Google Drive (named a_<id>, as the
// older Drive sync did, so files it uploaded are found and not sent again). The sync service only hands out
// hour-long Drive passes. If the person's Drive is not linked (signed in with an older version), files stay on
// the sync service as before.
// v107: the answer also brings this device's sealed pass (worker.js sealPass). While Cloudflare's database cannot be
// used (its limit used up, or the Drive route), the pass comes from POST /drive-pass with it, which needs no database.
let gTok = null, driveOn = null; // {t, exp}; driveOn: null = not asked yet
let sealCheck = false; // just signed in again: get a fresh pass (and seal) from the sync service before using the old seal
// vB11 (owner, 2026-12-03, "yes add that"): when Cloudflare cannot give the pass (its daily requests are used up, so it
// blocks every call, or it does not answer) but Google answers, the device asks for one tap: the pass then comes
// straight from Google (a Google window, the same account only), lasts about an hour, and needs no Cloudflare at all.
// Cloudflare is asked again every 5 minutes meanwhile; once it answers, no tap is needed any more.
let directNeed = false, directAt = 0;
const DIRECT_RETRY = 5 * 60e3;
const DRIVE_TAP = 'Tap here to connect Google Drive directly: Cloudflare cannot give the Google Drive pass right now. Your notes are kept here.';
const tapErr = () => { const e = new Error(DRIVE_TAP); e.driveTap = true; return e; };
// Does Google answer? (Then a failing Cloudflare call is Cloudflare's doing, not this device's internet.)
async function googleAnswers() {
  try { await http('https://www.googleapis.com/generate_204', { mode: 'no-cors', cache: 'no-store' }); return true; } catch { return false; }
}
function needDirect() {
  directAt = Date.now();
  if (directNeed) return;
  directNeed = true;
  loadScript('https://accounts.google.com/gsi/client').catch(() => {}); // ready before the tap (iPad allows the window only at once)
  setStatus('drivetap', DRIVE_TAP);
  toast(DRIVE_TAP.replace('Tap here', 'Tap the sync button'), 9000);
}
function directDone() {
  if (!directNeed) return;
  directNeed = false;
  setIdle();
}
let directAsk = async hint => { // the check replaces this (no Google window there)
  await loadScript('https://accounts.google.com/gsi/client');
  const t = await new Promise((res, rej) => {
    const c = google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID, scope: SCOPE, hint,
      callback: r => r.error ? rej(new Error(r.error_description || r.error)) : res(r),
      error_callback: e => rej(new Error(e && e.type === 'popup_closed' ? 'Google Drive was not connected (the window was closed).' : 'The Google window could not open. Allow pop-ups and try again.'))
    });
    c.requestAccessToken({ prompt: '' });
  });
  const u = await (await http('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + t.access_token } })).json();
  return { access_token: t.access_token, expires_in: Number(t.expires_in) || 3600, email: u.email || '' };
};
export const _setDirect = fn => { directAsk = fn; }; // the check
export const _dropDrivePass = () => { gTok = null; directAt = 0; }; // the check: as if the hour were over
// The tap: a pass straight from Google. Only the account this device is signed in with is taken.
export async function driveDirect() {
  const j = await directAsk(session && session.email);
  if (session && session.email && String(j.email).toLowerCase() !== String(session.email).toLowerCase()) throw new Error('That was another Google account. Choose the account this device is signed in with.');
  gTok = { t: j.access_token, exp: Date.now() + j.expires_in * 1000, direct: true };
  driveOn = true;
  directDone();
  return gTok.t;
}

async function driveToken() {
  if (gTok && Date.now() < gTok.exp - 60000) return gTok.t;
  if (driveOn === false || !session) return null;
  if (directNeed && Date.now() - directAt < DIRECT_RETRY) throw tapErr();
  try {
    const t = await driveTokenCf();
    if (t) directDone();
    return t;
  } catch (e) {
    // only while Drive is the way (Drive route, or sending there too); no internet: nothing to tap for
    if (e.signin || !navigator.onLine || !(viaDrive() || bridge) || !(await googleAnswers())) throw e;
    needDirect();
    throw tapErr();
  }
}
async function driveTokenCf() {
  if (!viaDrive() || !driveSeal || sealCheck) {
    let r = null;
    try { r = await http(server + '/google-token', { headers: { Authorization: 'Bearer ' + session.token } }); } catch (e) { if (!driveSeal) throw e; }
    if (r && r.status === 404) { driveOn = false; return null; }
    if (r && r.status === 401) { const e = new Error('Sign-in needed'); e.signin = true; throw e; }
    if (r && r.ok) {
      const j = await r.json();
      driveOn = true; sealCheck = false;
      gTok = { t: j.access_token, exp: j.exp || Date.now() + 3000e3 };
      if (j.seal && j.seal !== driveSeal) { driveSeal = j.seal; db.setMeta('driveSeal', driveSeal).catch(() => {}); }
      return gTok.t;
    }
    if (!driveSeal) throw new Error('Could not reach Google Drive just now (' + (r ? r.status : 'no answer') + ')');
  }
  const r = await http(server + '/drive-pass', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seal: driveSeal }) });
  if (r.status === 404) { driveOn = false; return null; } // Google no longer accepts it: signing in again links Drive anew
  if (!r.ok) throw new Error('Could not reach Google Drive just now (' + r.status + ')');
  const j = await r.json();
  driveOn = true;
  gTok = { t: j.access_token, exp: j.exp || Date.now() + 3000e3 };
  return gTok.t;
}

async function drive(path, opts = {}) {
  const t = await driveToken();
  const r = await http(DRIVE + path, { ...opts, headers: { Authorization: 'Bearer ' + t, ...(opts.headers || {}) } });
  if (r.status === 401) { gTok = null; const e = new Error('Google Drive refused the pass; trying again later'); e.status = 401; throw e; }
  if (!r.ok) { const e = new Error(`Google Drive error ${r.status}`); e.status = r.status; throw e; }
  return r;
}

async function driveFind(id) {
  const q = encodeURIComponent(`name = 'a_${id}' and trashed = false`);
  const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,size,mimeType,description)`)).json();
  return (j.files || [])[0] || null;
}

// Files over 5 MB go up in pieces (owner, 2026-11-28: "upload in small packets ... merge in google drive"): Drive
// joins the pieces into one file. After a break (network, Drive busy) Drive is asked how much arrived and only the
// rest is sent, so a 600 MB book on a shaky connection is not sent again from the start.
let PIECE = 8 * 1048576, PIECE_WAIT = 1000; // Drive wants pieces in multiples of 256 KB
export const _setPiece = (n, wait) => { PIECE = n; if (wait != null) PIECE_WAIT = wait; }; // tests use small pieces
export const _driveUpload = (...a) => driveUpload(...a); // for the check
const ONE_GO = 5 * 1048576; // Drive's limit for a file sent in one request
// Returns Drive's answer ({id}), or null when the upload address is not readable here (then: one request).
async function driveResumable(base, method, meta, blob, track) {
  const size = blob.size;
  const start = await drive(base + '?uploadType=resumable&fields=id', {
    method, body: JSON.stringify(meta),
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': meta.mimeType || 'application/octet-stream', 'X-Upload-Content-Length': String(size) }
  });
  const at = start.headers.get('location');
  if (!at) return null;
  const arrived = r => { const m = /bytes=0-(\d+)/.exec(r.headers.get('range') || ''); return m ? Number(m[1]) + 1 : null; };
  let sent = 0, breaks = 0;
  for (;;) {
    const end = Math.min(sent + PIECE, size);
    let r = null;
    try { r = await http(at, { method: 'PUT', headers: { 'Content-Range': `bytes ${sent}-${end - 1}/${size}` }, body: blob.slice(sent, end) }); } catch {}
    if (r && (r.status === 200 || r.status === 201)) { if (track) track.step(size); return r.json(); }
    if (r && r.status === 308) { const a = arrived(r); sent = a == null ? end : a; if (track) track.step(sent); continue; } // piece taken
    if (r && r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
      const e = new Error(`Google Drive error ${r.status}`); e.status = r.status; throw e; // e.g. the upload address ran out
    }
    // A break: wait a little longer each time, then ask Drive how much it has.
    if (++breaks > 6) throw new Error('The upload to Google Drive kept breaking off; trying again later');
    await new Promise(res => setTimeout(res, Math.min(30000, PIECE_WAIT * 2 ** (breaks - 1))));
    try {
      const q = await http(at, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}` } });
      if (q.status === 200 || q.status === 201) { if (track) track.step(size); return q.json(); }
      if (q.status === 308) { sent = arrived(q) ?? 0; if (track) track.step(sent); }
    } catch {}
  }
}

async function driveUpload(id, data, mime, name, fileName, metaOver) {
  const metaObj = metaOver || { name: fileName || 'a_' + id, parents: ['appDataFolder'], mimeType: mime, description: name || '' };
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  const backup = /^zbackup-/.test(fileName || '');
  const track = driveTrack(backup ? 'Backup of your notes' : (metaOver && metaOver.name) || name || fileName || 'A file', blob.size, backup ? 'backup' : 'file');
  try { return await driveUploadNow(metaObj, blob, data, mime, track); } finally { track.end(); }
}
async function driveUploadNow(metaObj, blob, data, mime, track) {
  if (blob.size > ONE_GO) {
    const j = await driveResumable('/upload/drive/v3/files', 'POST', metaObj, blob, track);
    if (j) return j;
  }
  track.whole = true; // one request: nothing to show until it is done
  const boundary = 'inkleaf' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify(metaObj);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
    `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`, data, `\r\n--${boundary}--`
  ]);
  return (await drive('/upload/drive/v3/files?uploadType=multipart&fields=id', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body })).json();
}

// A visible "Inkleaf" folder in the person's Drive with a copy of every PDF under its real name, so they can be
// found and opened without Inkleaf. Needs the drive.file permission; a link made by an older version lacks it,
// and then visible copies wait until the person taps "Link Google Drive" again (visibleOk = false).
let visFolder = null, visibleOk = null;
async function visibleFolder() {
  if (visFolder) return visFolder;
  const q = encodeURIComponent("mimeType = 'application/vnd.google-apps.folder' and trashed = false and appProperties has { key='inkleaf' and value='files' }");
  const j = await (await drive(`/drive/v3/files?q=${q}&fields=files(id)`)).json();
  if (j.files && j.files[0]) return (visFolder = j.files[0].id);
  const r = await (await drive('/drive/v3/files?fields=id', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Inkleaf', mimeType: 'application/vnd.google-apps.folder', appProperties: { inkleaf: 'files' } })
  })).json();
  return (visFolder = r.id);
}
async function visibleCopy(a) {
  if (visibleOk === false || a.mime !== 'application/pdf') return true; // only PDFs get a visible copy
  try {
    const folder = await visibleFolder();
    const q = encodeURIComponent(`trashed = false and appProperties has { key='inkleaf' and value='${a.id}' }`);
    const j = await (await drive(`/drive/v3/files?q=${q}&fields=files(id)`)).json();
    if (!(j.files && j.files[0])) {
      let name = (a.name || 'Document').replace(/[\\/]+/g, ' ').trim() || 'Document';
      if (!/\.pdf$/i.test(name)) name += '.pdf';
      await driveUpload(a.id, a.data, a.mime, '', '', { name, parents: [folder], mimeType: a.mime, appProperties: { inkleaf: a.id } });
    }
    visibleOk = true;
    return true;
  } catch (e) {
    if (e.status === 403) { visibleOk = false; return true; } // no drive.file permission on this link yet
    throw e;
  }
}

// ---------------------------------------------------------------- annotated PDFs in the person's Google Drive
// Every notebook, writing included (a PDF with its ink, or a notebook of written pages), as a PDF in the visible
// folder Inkleaf > Annotated PDFs, so it can be opened and shared from Drive without Inkleaf (owner's wish,
// 2026-11-27: "it is very important"). Made with export.js buildPdf, one notebook at a time, never while a notebook
// is open; only notebooks whose writing changed since their Drive copy are made again (the copy keeps the notebook's
// edit time in appProperties.e), and the same Drive file is replaced, so any device may do it without duplicates.
// A renamed or moved notebook only renames its file; a binned or deleted one moves its copy to the Drive bin.
// No size limit (owner's choice): every device tries every notebook. If making one ever crashes the tab (a huge PDF on
// an iPad), the mark left in localStorage (inkleaf.annTrying) shows it after the reload, and this device then leaves
// that notebook (in that state) to another device instead of crashing again and again.
const ANN_FOLDER = 'Annotated PDFs', ANN_EVERY = 20 * 60e3;
const annState = { running: false, step: '', pg: 0, pgs: 0, done: 0, total: 0, current: '', made: 0, waiting: 0, crashed: 0, crashedNames: [], err: null, last: 0, inDrive: null, all: null };
// How many notebooks have an up-to-date copy in Drive, of how many (kept, so Settings shows it before the first pass).
try { Object.assign(annState, JSON.parse(localStorage.getItem('inkleaf.annCount') || '{}')); } catch {}
const annCrashed = () => { try { return JSON.parse(localStorage.getItem('inkleaf.annCrashed') || '{}'); } catch { return {}; } };
// Closing or reloading Inkleaf on purpose is not a crash: the page says goodbye first (a crashed tab never does).
addEventListener('pagehide', () => { try { localStorage.removeItem('inkleaf.annTrying'); } catch {} });
// "Try again": forget the notebooks this device gave up on, and make them now.
export function annRetry() {
  try { localStorage.removeItem('inkleaf.annCrashed'); } catch {}
  annState.crashed = 0; annState.crashedNames = [];
  return annotatedPass({ now: true });
}
{ // a mark left from the last time Inkleaf ran: making that notebook did not finish (the tab crashed or was closed)
  let t = null;
  try { t = JSON.parse(localStorage.getItem('inkleaf.annTrying') || 'null'); } catch {}
  if (t && t.id) {
    const c = annCrashed(), n = (c[t.id] && c[t.id].e === t.e ? c[t.id].n : 0) + 1;
    c[t.id] = { e: t.e, n };
    try { localStorage.setItem('inkleaf.annCrashed', JSON.stringify(c)); localStorage.removeItem('inkleaf.annTrying'); } catch {}
  }
}
let annT = 0, annAgain = false;
export const annotatedOn = () => localStorage.getItem('inkleaf.annotated') !== 'off'; // on unless turned off on this device
export function setAnnotatedOn(v) { localStorage.setItem('inkleaf.annotated', v ? 'on' : 'off'); bus.emit('annotated', annotatedStatus()); if (v) annSoon(2000); }
export const annotatedStatus = () => ({ ...annState, on: annotatedOn(), linked: driveOn !== false && visibleOk !== false });

const subFolders = {}; // key -> id of a folder inside the visible "Inkleaf" folder
async function subFolder(key, name) {
  if (subFolders[key]) return subFolders[key];
  const parent = await visibleFolder();
  const q = encodeURIComponent(`mimeType = 'application/vnd.google-apps.folder' and trashed = false and appProperties has { key='inkleaf' and value='${key}' }`);
  const j = await (await drive(`/drive/v3/files?q=${q}&fields=files(id)`)).json();
  if (j.files && j.files[0]) return (subFolders[key] = j.files[0].id);
  const r = await (await drive('/drive/v3/files?fields=id', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: [parent], mimeType: 'application/vnd.google-apps.folder', appProperties: { inkleaf: key } })
  })).json();
  return (subFolders[key] = r.id);
}
const annFolder = () => subFolder('annotated', ANN_FOLDER);

// The Drive copies there now: docId -> [{id, name, e}] (more than one only if two devices made one at the same moment).
async function annList(folder) {
  const out = new Map();
  let page = '';
  do {
    const q = encodeURIComponent(`'${folder}' in parents and trashed = false`);
    const j = await (await drive(`/drive/v3/files?q=${q}&pageSize=1000&fields=nextPageToken,files(id,name,appProperties)${page ? '&pageToken=' + page : ''}`)).json();
    for (const f of j.files || []) {
      const id = f.appProperties && f.appProperties.inkleafDoc;
      if (!id) continue;
      if (!out.has(id)) out.set(id, []);
      out.get(id).push({ id: f.id, name: f.name, e: Number(f.appProperties.e) || 0 });
    }
    page = j.nextPageToken || '';
  } while (page);
  return out;
}

// Upload: small files in one request, bigger ones in pieces (driveResumable; Drive's limit for one request is 5 MB).
async function annUpload(fileId, meta, blob, kind = 'annotated') {
  const track = driveTrack(meta.name, blob.size, kind);
  try { return await annUploadNow(fileId, meta, blob, track); } finally { track.end(); }
}
async function annUploadNow(fileId, meta, blob, track) {
  const base = fileId ? `/upload/drive/v3/files/${fileId}` : '/upload/drive/v3/files', method = fileId ? 'PATCH' : 'POST';
  const multipart = async () => {
    const boundary = 'inkleaf' + Math.random().toString(36).slice(2);
    const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: ${meta.mimeType || 'application/pdf'}\r\n\r\n`, blob, `\r\n--${boundary}--`]);
    return (await drive(base + '?uploadType=multipart&fields=id', { method, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body })).json();
  };
  if (blob.size <= ONE_GO) { track.whole = true; return multipart(); }
  return (await driveResumable(base, method, meta, blob, track)) || ((track.whole = true), multipart()); // address not readable here: one request
}

// A notebook's name in Drive: its folders, then its title ("Polity - Laxmikanth.pdf"), so Drive sorts them by folder.
function annName(doc, folders) {
  const parts = [doc.title || 'Notebook'];
  for (let f = folders.get(doc.folderId), n = 0; f && n < 20; f = folders.get(f.parentId), n++) parts.unshift(f.name || 'Folder');
  return parts.join(' - ').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) + '.pdf';
}
const annBinned = (doc, folders) => {
  if (doc.deleted || doc.trashed || doc.sys) return true;
  for (let f = folders.get(doc.folderId), n = 0; f && n < 20; f = folders.get(f.parentId), n++) if (f.deleted || f.trashed) return true;
  return false;
};

// ---------------------------------------------------------------- recording links in exported PDFs (vB36, voicelinks.js)
// A voice note the person ticked is copied to the visible folder Inkleaf > Shared recordings, and anyone with the link may
// open that copy. The notebook's own sound stays where it was. appProperties: inkleafVoice = voice note, vDoc, vPage = where
// it is, v = which part of the recording the copy holds.
const VL_ANY = 'inkleaf.voiceLinks', VL_STOP = 'inkleaf.voiceUnlink'; // this device made links; links still to be stopped
export const voiceLinkState = () => ({ signedIn: ready(), linked: driveOn !== false && visibleOk !== false });
export async function linkVoice({ docId, pageId, it, blob, mime, name }) {
  if (!(await driveToken())) throw new Error('Google Drive is not linked');
  const v = it.from != null ? `${it.from}-${it.to}` : 'all', props = { inkleafVoice: it.id, vDoc: docId, vPage: pageId, v };
  let f = null;
  if (it.lk) try { f = await (await drive(`/drive/v3/files/${it.lk}?fields=id,trashed,appProperties,permissions(id,type)`)).json(); } catch (e) { if (e.status !== 404) throw e; }
  if (f && f.trashed) f = null; // taken away in Drive: a new copy
  const old = f && f.appProperties || {};
  if (!f || old.v !== v) { // no copy yet, or the part was made longer or shorter: the same file, so the link stays the same
    const meta = { name, mimeType: mime, appProperties: props };
    const r = await annUpload(f && f.id, f ? meta : { ...meta, parents: [await subFolder('voice', 'Shared recordings')] }, blob, 'file');
    f = { ...(f || {}), id: (f && f.id) || r.id };
  } else if (old.vDoc !== docId || old.vPage !== pageId || old.inkleafVoice !== it.id) {
    await drive(`/drive/v3/files/${f.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appProperties: props }) });
  }
  try { localStorage.setItem(VL_ANY, '1'); } catch {}
  if (!(f.permissions || []).some(p => p.type === 'anyone')) {
    await drive(`/drive/v3/files/${f.id}/permissions?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone', allowFileDiscovery: false }) });
  }
  return { id: f.id, url: `https://drive.google.com/file/d/${f.id}/view` };
}
// Stopping a link: first nobody else may open the file (a file in the Drive bin can still be opened through its link), then
// it goes to the bin. What cannot be stopped now (no internet) is kept and tried again. -> true if all are stopped.
const toStop = () => { try { return JSON.parse(localStorage.getItem(VL_STOP) || '[]'); } catch { return []; } };
const keepToStop = l => { try { if (l.length) localStorage.setItem(VL_STOP, JSON.stringify(l)); else localStorage.removeItem(VL_STOP); } catch {} };
export async function stopVoiceLinks(ids = []) {
  keepToStop([...new Set([...toStop(), ...ids])]);
  for (const id of toStop()) {
    try {
      if (!ready() || !(await driveToken())) return false;
      const gone = e => { if (e.status !== 404) throw e; };
      const f = await drive(`/drive/v3/files/${id}?fields=id,permissions(id,type)`).then(r => r.json()).catch(gone);
      for (const p of (f && f.permissions) || []) if (p.type === 'anyone') await drive(`/drive/v3/files/${id}/permissions/${p.id}`, { method: 'DELETE' }).catch(gone);
      if (f) await drive(`/drive/v3/files/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }).catch(gone);
      keepToStop(toStop().filter(x => x !== id));
    } catch (e) { console.warn('A recording link could not be stopped now', e); return false; }
  }
  return true;
}
// Links of voice notes that were deleted since (also with their page or notebook) end by themselves. Only what is known to
// be deleted counts: a notebook this device has not got yet is left alone.
export async function sweepVoiceLinks() {
  if (toStop().length) await stopVoiceLinks();
  if (!localStorage.getItem(VL_ANY) || !ready() || !(await driveToken().catch(() => null))) return 0;
  const folder = await subFolder('voice', 'Shared recordings'), old = [];
  let page = '';
  do {
    const q = encodeURIComponent(`'${folder}' in parents and trashed = false`);
    const j = await (await drive(`/drive/v3/files?q=${q}&pageSize=1000&fields=nextPageToken,files(id,name,appProperties)${page ? '&pageToken=' + page : ''}`)).json();
    for (const f of j.files || []) {
      const a = f.appProperties || {};
      if (!a.inkleafVoice) continue;
      const doc = await db.get('docs', a.vDoc), pg = await db.get('pages', a.vPage);
      const gone = (doc && (doc.deleted || doc.trashed)) || (pg && (pg.deleted || pg.trashed || ((pg.dels || {})[a.inkleafVoice] && !(pg.items || []).some(it => it.id === a.inkleafVoice))));
      if (!gone) continue;
      // moved to another page of the notebook: it took its link along
      if (doc && !doc.deleted && !doc.trashed && (await db.byDoc(a.vDoc)).some(p => !p.deleted && !p.trashed && (p.items || []).some(it => it.lk === f.id))) continue;
      old.push(f.id);
    }
    page = j.nextPageToken || '';
  } while (page);
  if (old.length) await stopVoiceLinks(old);
  return old.length;
}
let sweepT = 0;
const sweepSoon = (ms = 60e3) => { clearTimeout(sweepT); sweepT = setTimeout(() => sweepVoiceLinks().catch(e => console.warn('Recording links not looked at', e)), ms); };

function annSoon(ms = 15000) { clearTimeout(annT); annT = setTimeout(() => annotatedPass().catch(() => {}), ms); }

// opts.now ("Update now"): also when Inkleaf is in the background, and after a pass already under way.
let annRun = null;
export async function annotatedPass(opts = {}) {
  while (annRun) { if (!opts.now) { annAgain = true; return annotatedStatus(); } await annRun.catch(() => {}); }
  annRun = annWork(opts);
  try { return await annRun; } finally { annRun = null; }
}
async function annWork(opts) {
  if (!annotatedOn() || !ready() || openDocs.size || (!opts.now && document.visibilityState !== 'visible')) return annotatedStatus();
  if (!(await driveToken().catch(() => null))) return annotatedStatus();
  Object.assign(annState, { running: true, done: 0, total: 0, current: '', made: 0, waiting: 0, crashed: 0, crashedNames: [], err: null });
  bus.emit('annotated', annotatedStatus());
  try {
    const folder = await annFolder();
    const remote = await annList(folder);
    const [docs, folderRecs] = await Promise.all([db.all('docs'), db.all('folders')]);
    const folders = new Map(folderRecs.map(f => [f.id, f]));
    const todo = [];
    let all = 0, fresh = 0;
    for (const doc of docs) {
      if (isGuestDoc(doc)) continue;
      const copies = remote.get(doc.id) || [];
      if (annBinned(doc, folders)) {
        for (const c of copies) await drive(`/drive/v3/files/${c.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
        continue;
      }
      for (const c of copies.slice(1)) await drive(`/drive/v3/files/${c.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
      const recs = await db.byDoc(doc.id);
      const stamp = Math.max(editedAt(doc), ...recs.map(p => p.modified || 0));
      const name = annName(doc, folders), copy = copies[0];
      all++;
      if (copy && copy.e >= stamp) {
        fresh++;
        if (copy.name !== name) await drive(`/drive/v3/files/${copy.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
        continue;
      }
      todo.push({ doc, stamp, name, copy });
    }
    todo.sort((a, b) => b.stamp - a.stamp); // the latest writing first
    annState.total = todo.length;
    Object.assign(annState, { all, inDrive: fresh });
    bus.emit('annotated', annotatedStatus());
    const { buildPdf } = todo.length ? await import('./export.js') : {};
    for (const t of todo) {
      if (openDocs.size || !ready() || !annotatedOn()) break; // a notebook was opened: carry on later
      annState.current = t.doc.title || 'Notebook';
      bus.emit('annotated', annotatedStatus());
      const pages = await loadPages(t.doc);
      // Every PDF must be on this device, or its pages would be missing from the copy; another device (or this
      // one, once the files have arrived) makes it then.
      let missing = false;
      for (const aid of new Set(pages.filter(p => p.pdf).map(p => p.pdf.a))) {
        const a = await db.get('assets', aid);
        if (!a || !a.data) missing = true;
      }
      if (!pages.length || missing) { annState.waiting++; annState.done++; continue; }
      // Twice crashed here in this state: leave it to another device (new writing in it means a fresh try).
      const cr = annCrashed()[t.doc.id];
      if (cr && cr.e === t.stamp && cr.n >= 2) { annState.crashed++; annState.crashedNames.push(t.doc.title || 'Notebook'); annState.done++; continue; }
      try { localStorage.setItem('inkleaf.annTrying', JSON.stringify({ id: t.doc.id, e: t.stamp })); } catch {}
      try {
        Object.assign(annState, { step: 'making', pg: 0, pgs: pages.length });
        let shown = 0;
        const blob = await buildPdf(t.doc, pages, (n, of, what) => {
          if (what) return; // highlight cards: not in these PDFs
          Object.assign(annState, { pg: n, pgs: of });
          if (performance.now() - shown > 250 || n === of) { shown = performance.now(); bus.emit('annotated', annotatedStatus()); }
        });
        annState.step = 'sending';
        bus.emit('annotated', annotatedStatus());
        const meta = { name: t.name, mimeType: 'application/pdf', appProperties: { inkleafDoc: t.doc.id, e: String(t.stamp) } };
        await annUpload(t.copy && t.copy.id, t.copy ? meta : { ...meta, parents: [folder] }, blob);
        annState.made++; annState.inDrive++;
      } catch (e) {
        if (e.status === 401 || e.status === 403 || !navigator.onLine) throw e; // Drive itself is the problem: stop
        annState.err = { t: Date.now(), msg: `"${t.doc.title || 'Notebook'}" could not be made: ${e.message || e}` }; // the others go on
      } finally { annState.step = ''; try { localStorage.removeItem('inkleaf.annTrying'); } catch {} }
      annState.done++;
      bus.emit('annotated', annotatedStatus());
      await new Promise(r => setTimeout(r, 300)); // let the app breathe between notebooks
    }
  } catch (e) {
    annState.err = { t: Date.now(), msg: e.status === 403 ? 'Google Drive needs one more permission (Settings > Link Google Drive again)' : String(e.message || e) };
    if (e.status === 403) visibleOk = false;
  } finally {
    annState.running = false; annState.current = ''; annState.last = Date.now();
    if (annState.all != null) try { localStorage.setItem('inkleaf.annCount', JSON.stringify({ inDrive: annState.inDrive, all: annState.all })); } catch {}
    bus.emit('annotated', annotatedStatus());
    if (annAgain) { annAgain = false; annSoon(5000); }
  }
  return annotatedStatus();
}

export async function signOut() {
  const s = session;
  session = null;
  closeLive();
  clearTimeout(loopT);
  clearTimeout(pushT);
  clearTimeout(pullT);
  gTok = null; driveOn = null; visibleOk = null; visFolder = null;
  cachedSharedItems = null; cachedMyShares = null;
  lastSharedFetch = 0; lastMySharesFetch = 0;
  inFlightDocs.clear(); inFlightFolders.clear();
  pendingDocs.clear(); pendingFolders.clear();
  assetDocs.clear(); readyAssets.clear();
  docFolderMap = null; folderParentMap = null;
  staleDocMeta.clear(); staleFolderMeta.clear();
  st = {}; cursor = 0; dst = {}; dcur = 0; driveSeal = null; cfOut = null;
  await db.setMeta('driveState', {});
  await db.setMeta('driveCursor', 0);
  await db.setMeta('driveSeal', null);
  await db.setMeta('cloud', null);
  await db.setMeta('cloudState', {});
  await db.setMeta('cloudCursor', 0);
  await db.setMeta('shared_items', []);
  await db.setMeta('shared_hidden', []);
  await db.setMeta('sharedCursor', 0); sharedCursor = null;
  await db.setMeta('my_shares', []);
  await db.setMeta('my_shared_folders', []);
  await db.setMeta('lastSync', 0);
  setStatus('signin', 'Signed out. Tap to sign in with Google and start live sync.');
  scheduleTargetsUpdate();
  bus.emit('synced');
  if (s) http(server + '/signout', { method: 'POST', headers: { Authorization: 'Bearer ' + s.token } }).catch(() => {});
}

// Today's use of Cloudflare's free daily limits, as Cloudflare itself counts it: the sync service asks Cloudflare's
// analytics (GET /meter, no sign-in, answers even when the day's rows have run out). Never a guess: a figure that
// could not be read stays null and is shown as "not known". On 2026-11-27 the old count (requests, 9% used) looked
// fine while the real limit, rows read, had run out.
const METER_NAMES = { rowsRead: 'rows read', rowsWritten: 'rows written', requests: 'requests' };
let meterLast = null; // { ...answer, got: when this device got it } or { ok: false, why: 'offline' | 'no-answer' }
export const lastMeter = () => meterLast;
export const meterParts = m => Object.keys(METER_NAMES).map(k => {
  const used = m && m.used ? m.used[k] : null, limit = (m && m.limits && m.limits[k]) || 0;
  return { k, name: METER_NAMES[k], used, limit, pct: used == null || !limit ? null : used / limit * 100 };
});
// When the limits start again, on this device's clock ("5:30 am").
export const meterResetAt = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
export const shortNum = n => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.?0+$/, '') + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : Math.round(n).toLocaleString();

export async function readMeter() {
  if (!navigator.onLine) meterLast = { ok: false, why: 'offline' };
  else {
    try {
      const r = await http(server + '/meter');
      const j = await r.json();
      meterLast = { ...j, got: Date.now() };
    } catch { meterLast = { ok: false, why: 'no-answer' }; }
  }
  warnMeter(meterLast);
  applyRoute(false); // Auto: real time, every minute or Google Drive (the message above says which)
  bus.emit('meter', meterLast);
  return meterLast;
}

// One message per level (50%, 80%, used up) per day, for the figure closest to its limit.
function warnMeter(m) {
  if (!m || !m.ok) return;
  const top = meterParts(m).filter(x => x.pct != null).sort((a, b) => b.pct - a.pct)[0];
  if (!top) return;
  const level = top.pct >= 100 ? 100 : top.pct >= 80 ? 80 : top.pct >= 50 ? 50 : 0; // 50: own sync to Drive; 80: other parts pause
  let warned = {};
  try { warned = JSON.parse(localStorage.getItem('inkleaf.meterWarned') || '{}'); } catch {}
  if (warned.day !== m.day) warned = { day: m.day, level: 0 };
  if (level <= (warned.level || 0)) return;
  try { localStorage.setItem('inkleaf.meterWarned', JSON.stringify({ day: m.day, level })); } catch {}
  const fig = `${shortNum(top.used)} of ${shortNum(top.limit)} ${top.name}`;
  const auto = chosenSpeed() === 'auto' && session && !off;
  const stopped = Object.keys(NEEDS).filter(s => stoppedBy(s) === top.k).map(s => NEEDS[s].label.replace(/ \(.*\)$/, '').toLowerCase());
  const then = (!auto ? '' : driveOn === false ? ' Sync between your devices pauses until then (Google Drive is not linked on this device).' : ' Your devices now sync through your Google Drive until then (within a few seconds).')
    + (stopped.length ? ` Paused until then: ${stopped.join(', ')}.` : '');
  toast(level >= 100
    ? `Cloudflare's free limit for today is used up (${fig}). Your notes are safe on this device. It starts again at ${meterResetAt()}.${then}`
    : `Cloudflare: ${Math.floor(top.pct)}% of today's free ${top.name} used (${fig}). It starts again at ${meterResetAt()}.${then} Details: Settings > Live sync.`, 12000);
}

// replaceChildren shows a null as the word "null": this leaves out empty parts.
const setKids = (el, ...kids) => el.replaceChildren(...kids.filter(k => k != null && k !== false));

// ---------------------------------------------------------------- sync speed and the Google Drive route (v107, v109)
// Owner, 2026-12-03: save Cloudflare's daily free limit. Each device has a choice (Settings > Live sync > Sync speed):
//   auto    (the default) real time through Cloudflare while every one of its three daily limits is under 50%; from
//           50% of any of them, through the person's own Google Drive. v109 (owner: "the average time taken in sync
//           though google is 5-6 seconds ... we dont need 1 minute option"): Drive is fast and has no small daily limit:
//           a change goes 2 s after the last save (at least every 10 s while writing goes on) and each device asks
//           Drive every 5 s while Inkleaf is on screen. "Every minute" was removed.
//   live    real time, as before v107 (the owner's "turn it on forcefully"), until the limits start again.
//   drive   Google Drive only (v108, all devices, kept in Drive as speed.json): always the Drive route, until changed.
//   off     nothing syncs, until the limits start again.
// Whatever the choice (except off), when Cloudflare refuses (a limit is used up) or does not answer, sync between the
// person's devices goes through Google Drive until it can be used again.
// The other Cloudflare parts stop only for the limits they use (owner, v109: "only stop or sync that kind of service
// which is provided by that limit"), see NEEDS: notebooks shared with friends keep going to Cloudflare even while the
// person's own devices sync through Drive, so friends still see the writing (and live strokes while it is open).
// The routes: 'live' (Cloudflare) | 'drive' | 'paused'.
export const SPEEDS = { auto: 'Auto', live: 'Real time', drive: 'Google Drive only', off: 'Off' };
const KEEPS = new Set(['drive']); // choices that stay until changed
const SPEED_KEY = 'inkleaf.syncSpeed';
let DRIVE_PUSH = 2000, DRIVE_PUSH_MAX = 10000, DRIVE_PULL = 5000;
export const _setDrivePace = (push, max, pull) => { DRIVE_PUSH = push; DRIVE_PUSH_MAX = max; DRIVE_PULL = pull; schedule(); }; // the check
const utcDay = () => new Date().toISOString().slice(0, 10);
const nextReset = () => { const n = new Date(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1); };
const LIMITS = Object.keys(METER_NAMES); // rowsRead, rowsWritten, requests
const SYNC_AT = 50; // Auto: from this share of any limit, the person's own devices sync through Drive

// The check: the two pretend devices share one localStorage, so a choice for one device alone is set here.
let speedFor = null;
export const _setSpeed = m => { speedFor = m; applyRoute(false); };
export function chosenSpeed() {
  if (speedFor) return speedFor;
  try {
    const o = JSON.parse(localStorage.getItem(SPEED_KEY) || 'null');
    if (o && SPEEDS[o.mode] && o.mode !== 'auto' && (KEEPS.has(o.mode) || o.until > Date.now())) return o.mode;
  } catch { /* none */ }
  return 'auto'; // also an old "Every minute" choice
}
export function setSyncSpeed(mode) {
  const was = chosenSpeed();
  try {
    if (mode === 'auto' || !SPEEDS[mode]) localStorage.removeItem(SPEED_KEY);
    else localStorage.setItem(SPEED_KEY, JSON.stringify({ mode, until: KEEPS.has(mode) ? 0 : nextReset() }));
  } catch { /* private mode */ }
  if (cfOut && cfOut.why === 'down') cfOut = null; // a new choice asks Cloudflare afresh
  applyRoute(false);
  if (ready()) fullRun(false);
  if (mode === 'drive' || was === 'drive') shareDriveOnly(mode === 'drive').catch(e => console.warn('Could not tell the other devices', e));
}

// Cloudflare did not answer (5xx three times): tried again after 5 minutes.
let cfOut = null; // { why: 'down', at }
// Limits Cloudflare refused today (its answer says which; a refusal without one is the requests limit).
let cfFull = null; // { day, ks: ['rowsRead', ...] }
export const _setCfOut = v => { // the check: { why: 'down' } | { why: 'limit', ks } | null (as if the next day had come)
  cfOut = v && v.why === 'down' ? { why: 'down', at: Date.now() } : null;
  cfFull = v && v.why === 'limit' ? { day: utcDay(), ks: v.ks || ['rowsRead'] } : null;
  applyRoute(false);
};
const DOWN_RETRY = 5 * 60e3;
const cfOutNow = () => !!cfOut && Date.now() - cfOut.at < DOWN_RETRY;
const fullNow = k => !!cfFull && cfFull.day === utcDay() && cfFull.ks.includes(k);
function markCfOut(why, k) {
  if (why === 'limit') {
    if (!cfFull || cfFull.day !== utcDay()) cfFull = { day: utcDay(), ks: [] };
    if (cfFull.ks.includes(k)) return;
    cfFull.ks.push(k);
  } else {
    if (cfOutNow()) return;
    cfOut = { why, at: Date.now() };
  }
  applyRoute(true);
  bus.emit('sync-route', syncRoute());
}

// The share of today's free limit used, for the figure closest to its limit; null when not known (or yesterday's).
export function meterTop() {
  const pcts = LIMITS.map(pctOf).filter(x => x != null);
  return pcts.length ? Math.max(...pcts) : null;
}
function pctOf(k) {
  const m = meterLast;
  if (!m || !m.ok || m.day !== utcDay()) return null;
  const p = meterParts(m).find(x => x.k === k);
  return p ? p.pct : null;
}
const over = (k, at) => fullNow(k) || (pctOf(k) ?? 0) >= at;

// What else uses Cloudflare, and the limits each one needs (stops at that share; 100 = only when Cloudflare refuses).
// Sync between the person's own devices needs all three a lot (sending writes rows, fetching reads them, every call is a
// request), so it moves to Drive at SYNC_AT of any of them. The rest is small and keeps going longer: to 80% (owner,
// v109: "keep it 80 instead of 90, we also have other app working on same cloudflare limit"). Requests stop at 80% for
// everything, so what is left keeps the Google Drive pass (POST /drive-pass), the meter and the other app working.
export const NEEDS = {
  share: { label: 'Live links to friends (notebooks you shared)', ks: { rowsRead: 80, rowsWritten: 80, requests: 80 } },
  view: { label: 'Notebooks friends shared with you, cloud backups list, signed-in devices', ks: { rowsRead: 80, requests: 80 } },
  hw: { label: 'Handwriting search', ks: { rowsRead: 100, requests: 80 } },
};
// The limit that stops this part now (or 'down' / 'off'), or null when it may run.
function stoppedBy(s) {
  if (chosenSpeed() === 'off') return 'off';
  if (cfOutNow()) return 'down';
  const ks = NEEDS[s].ks;
  for (const k in ks) if (over(k, ks[k])) return k;
  return null;
}
const serviceOk = s => !!session && !off && navigator.onLine && !stoppedBy(s);
// For Settings: every Cloudflare part, on or stopped, and why.
export function cfServices() {
  const r = syncRoute(), why = k => k === 'off' ? 'sync is Off' : k === 'down' ? 'Cloudflare is not answering'
    : fullNow(k) ? `Cloudflare's ${METER_NAMES[k]} are used up` : `${Math.floor(pctOf(k))}% of Cloudflare's ${METER_NAMES[k]} used`;
  const out = [{ label: 'Sync between your devices', on: r.route !== 'paused', text: r.route === 'live' ? 'real time (Cloudflare)' : r.route === 'drive' ? 'through Google Drive' : 'paused' }];
  for (const s in NEEDS) { const k = stoppedBy(s); out.push({ label: NEEDS[s].label, on: !k, text: k ? 'paused: ' + why(k) : 'on' }); }
  return out;
}

function routeFor() {
  const ch = chosenSpeed();
  if (ch === 'off') return 'paused';
  const drive = driveOn === false ? 'paused' : 'drive';
  if (ch === 'drive' || cfOutNow() || LIMITS.some(fullNow)) return drive;
  if (ch === 'live') return 'live';
  return LIMITS.some(k => (pctOf(k) ?? 0) >= SYNC_AT) ? drive : 'live';
}
let route = 'live';
// For Settings: the route now, what was chosen, and why (k: the limit behind it).
export function syncRoute() {
  const chosen = chosenSpeed(), full = LIMITS.find(fullNow);
  const hi = LIMITS.filter(k => pctOf(k) != null).sort((a, b) => pctOf(b) - pctOf(a))[0];
  const why = (route === 'paused' || route === 'drive') && (chosen === 'off' || chosen === 'drive') ? 'chosen'
    : (route === 'drive' || route === 'paused') && cfOutNow() ? 'down'
      : (route === 'drive' || route === 'paused') && full ? 'limit'
        : chosen !== 'auto' ? 'chosen' : hi == null ? 'unknown' : 'meter';
  const k = why === 'limit' ? full : hi || null;
  return { route, chosen, why, k, pct: k ? pctOf(k) : null, until: chosen === 'auto' || KEEPS.has(chosen) ? 0 : nextReset(), noDrive: driveOn === false, bridge };
}
export const routeText = r => {
  const lim = r.k ? METER_NAMES[r.k] : 'limit';
  const reason = r.why === 'limit' ? `Cloudflare's ${lim} for today are used up`
    : r.why === 'down' ? 'Cloudflare is not answering' : `${Math.floor(r.pct || 0)}% of today's Cloudflare ${lim} used`;
  if (r.route === 'paused') {
    if (r.chosen === 'drive') return 'Sync is paused: "Google Drive only" is chosen, but Google Drive is not linked on this device (Settings > Storage and limits). Your notes are kept here.';
    return r.why === 'chosen' ? `Sync is off on this device until ${meterResetAt()}. Your notes are kept here.`
      : `Sync between your devices is paused: ${reason}, and Google Drive is not linked on this device. Your notes are kept here.`;
  }
  if (r.route === 'drive') {
    if (r.chosen === 'drive') return 'Google Drive only: your devices sync through your Google Drive (changes arrive within a few seconds). Notebooks you shared still reach your friends through Cloudflare.';
    return `Your devices sync through your Google Drive (changes arrive within a few seconds): ${reason}. Notebooks you shared still reach your friends.`;
  }
  return 'Real time: changes appear on your other devices within a second or two' + (r.why === 'chosen' ? ' (chosen until ' + meterResetAt() + ')' : '')
    + (r.bridge ? '. Your devices that sync through Google Drive get them through Drive too (within a few seconds).' : '.');
};

// The live connection to Cloudflare: always in real time; on the Drive route only while a notebook shared with friends
// is open (its strokes reach them live; nothing of the person's own sync goes over it).
const liveShared = new Set(); // open notebooks that are shared with friends
const wantLive = () => route === 'live' || (route === 'drive' && liveShared.size > 0 && serviceOk('share'));
function syncLiveSocket() { if (wantLive()) { if (ready()) openLive(); } else closeLive(); }
// vB13 (owner 2026-12-05: "notebook is not opens in app to whome it is being shared even after 1 hour"): friends read a
// shared notebook only from Cloudflare (/live). A device syncing through Google Drive sent the notebook to Drive before
// the share existed, and afterwards only changed pages to Cloudflare, so the friend got "still syncing" for good (and
// no pictures or PDF pages: on the Drive route files went to Drive only). This puts the whole notebook there: every
// page, the notebook itself and its files (except files too big for the service, which stay in Drive).
const sharedSent = new Map(); // docId -> notebook's modified time when last found complete on Cloudflare
async function sendSharedToCf(docId) {
  if (!session || !serviceOk('share')) return;
  const doc = await db.get('docs', docId);
  if (!doc || doc.deleted || isGuestDoc(doc)) return;
  const pages = (await db.byDoc(docId)).filter(p => !p.deleted);
  const stamp = pages.reduce((m, p) => Math.max(m, p.modified || 0), doc.modified || 0);
  if (sharedSent.get(docId) === stamp) return;
  const onCf = (k, r) => !!st[k + '_' + r.id] && st[k + '_' + r.id].lm === r.modified;
  const assetIds = new Set();
  for (const p of pages) {
    if (p.pdf && p.pdf.a) assetIds.add(p.pdf.a);
    if (p.bg && p.bg.a) assetIds.add(p.bg.a);
    for (const it of p.items || []) if (it.t === 'im' && it.a) assetIds.add(it.a); else if (it.t === 'nt' && it.ph) for (const q of it.ph) assetIds.add(q.a); else if (it.t === 'vo' && it.sh && it.a) assetIds.add(it.a); // "Only me" voice notes: not for friends
  }
  await pool(6, [...assetIds], id => assetToCf(id));
  await pool(6, pages.filter(p => !onCf('p', p)), p => pushRecordCf('p', p));
  const d = (await db.get('docs', docId)) || doc;
  if (!onCf('d', d)) await pushRecordCf('d', d);
  saveState();
  sharedSent.set(docId, stamp);
}
async function assetToCf(id) {
  const name = 'a_' + id, cur = st[name] || {};
  if (cur.s || (!viaDrive() && assetBusy.has(id))) return; // on Cloudflare already, or being sent there now
  const a = await db.get('assets', id);
  if (!a || a.deleted || !a.data || a.data.byteLength >= BIG) return;
  const info = JSON.stringify({ mime: a.mime || '', name: a.name || '' });
  const j = await putBlob('a', id, new Uint8Array(a.data), { info });
  st[name] = { ...(st[name] || {}), sz: a.data.byteLength, s: j.s };
}
export const _sendSharedToCf = sendSharedToCf; // the check

// Is this notebook shared with friends (itself, or a folder it is in)?
export async function isSharedDoc(docId) {
  if (!docId) return false;
  const shares = cachedMyShares || new Set((await db.getMeta('my_shares').catch(() => null)) || []);
  if (shares.has(docId)) return true;
  const folders = new Set((await db.getMeta('my_shared_folders').catch(() => null)) || []);
  if (!folders.size) return false;
  await ensureTargetMaps();
  for (let f = docFolderMap.get(docId), n = 0; f && n < 20; f = folderParentMap.get(f), n++) if (folders.has(f)) return true;
  return false;
}

// vB11 (owner, 2026-12-03): a device on Cloudflare (Real time chosen) while another of the person's devices may sync
// through Drive (Auto from 50% of a limit, or that device's Cloudflare refusing or not answering) does both: it also
// sends its changes to Drive and reads Drive every 5 seconds, so the devices on Drive are not left behind for the day.
// "May": the meter is at 50% or more, or a change from another device came in through Drive in the last 15 minutes
// (found by the 5-minute look at Drive, driveLook). Starting, it also sends what changed here in the 15 minutes before.
let bridge = false, driveSeen = 0, bridgeMiss = false; // driveSeen: a change from another device came by Drive then
const BRIDGE_SEEN = 15 * 60e3;
export const _bridgeOff = () => { driveSeen = 0; applyRoute(false); }; // the check: as if 15 minutes had gone by
export const _bridgeInfo = k => JSON.stringify({ bridge, driveSeen: driveSeen ? Date.now() - driveSeen : 0, dcur: dcur ? new Date(dcur).toISOString() : 0, d: dst[k], route, driveOn, tok: !!gTok, looked: driveLooked ? Date.now() - driveLooked : 0 }); // the check: why
const bridgeNow = () => route === 'live' && driveOn !== false && !!session && !off
  && (LIMITS.some(k => (pctOf(k) ?? 0) >= SYNC_AT) || Date.now() - driveSeen < BRIDGE_SEEN);
function applyBridge(was) {
  const b = bridgeNow();
  if (b === bridge) return;
  bridge = b;
  bus.emit('sync-route', syncRoute());
  if (b) { driveSince = Date.now() - SEED; if (was !== 'drive' && ready()) fullRun(false); } // (back from Drive: applyRoute runs it)
  schedule();
}

function applyRoute(tell) {
  const was = route;
  route = routeFor();
  applyBridge(was);
  if (route === was) { if (!wantLive()) closeLive(); return; } // (opening again is left to its own reconnect wait)
  syncLiveSocket();
  bus.emit('sync-route', syncRoute());
  if (session && !off) {
    if (route === 'paused') setStatus('paused', routeText(syncRoute()));
    else if (status.state === 'ok' || status.state === 'paused') setIdle();
    if (tell && route !== 'live') toast(routeText(syncRoute()), 9000);
    // Into Drive: what changed here lately goes there too (see unsent). Back on Cloudflare: what went by Drive goes there.
    if (route === 'drive') driveSince = Date.now() - SEED;
    if ((was === 'drive' || route === 'drive') && route !== 'paused' && ready()) fullRun(false);
  }
  schedule();
}
const viaDrive = () => route === 'drive';
const cloudOk = () => ready() && route !== 'drive';

// ---- records in Google Drive
// While sync goes through Drive, each changed folder, notebook and page is a file "r_<kind>_<id>" in the hidden Inkleaf
// app folder of the person's Drive (appProperties ink=r, k, id, gz), written over by whoever changes it next. Devices
// ask Drive for files changed since they last looked (dcur, Drive's own clock) and merge them in exactly as records
// from Cloudflare (mergePage/mergeDoc). PDFs and pictures go to the same app folder as a_<id>, as big files always have.
// dst: what this device has sent to or taken from Drive ("k_id" -> {lm: local "modified" then, f: Drive file id,
// t: that file's modifiedTime}); a record is sent to Drive only if it is newer than both its Cloudflare copy (st) and
// its Drive copy, so going over to Drive never sends the whole library. Back on Cloudflare, whatever came by Drive is
// newer than its Cloudflare copy and goes up there as usual. Every device also looks at Drive now and then (every 5
// minutes), so a change made on a device that then went quiet is still found.
// Going over to Drive, a device also sends what it changed in the 15 minutes before (driveSince), even if Cloudflare
// has it: another device may have gone over to Drive first and no longer reads Cloudflare.
let dst = {}, dcur = 0, driveSeal = null, driveLooked = 0, driveSince = 0;
const DRIVE_LOOK = 5 * 60e3;
let SEED = 15 * 60e3;
export const _setSeed = ms => { SEED = ms; }; // the check: a short window
const unsent = (kind, rec) => {
  const n = kind + '_' + rec.id, onCf = !!st[n] && st[n].lm === rec.modified, onDrive = !!dst[n] && dst[n].lm === rec.modified;
  if (bridge && !viaDrive()) return !onCf || (!onDrive && (rec.modified || 0) > driveSince); // vB11: to both
  if (!viaDrive()) return !onCf;
  if (onDrive) return false;
  return !onCf || (rec.modified || 0) > driveSince;
};
const sentDrive = (kind, rec) => !!dst[kind + '_' + rec.id] && dst[kind + '_' + rec.id].lm === rec.modified;
function saveDriveState() {
  db.setMeta('driveState', dst).catch(() => {});
  db.setMeta('driveCursor', dcur).catch(() => {});
}

const recFields = 'id,modifiedTime,appProperties';
async function driveRecFile(fid) {
  try { return await (await drive(`/drive/v3/files/${fid}?fields=${recFields}`)).json(); } catch (e) { if (e.status === 404) return null; throw e; }
}
async function driveRecFind(kind, id) {
  const q = encodeURIComponent(`name = 'r_${kind}_${id}' and trashed = false`);
  const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(${recFields})`)).json();
  return (j.files || [])[0] || null;
}
async function driveRecRead(f) {
  const bytes = new Uint8Array(await (await drive(`/drive/v3/files/${f.id}?alt=media`)).arrayBuffer());
  return decode(bytes, (f.appProperties || {}).gz === '1');
}
async function driveRecWrite(fid, meta, bytes) {
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  let j = null;
  if (blob.size > ONE_GO) j = await driveResumable('/upload/drive/v3/files' + (fid ? '/' + fid : ''), fid ? 'PATCH' : 'POST', meta, blob);
  if (!j) {
    const boundary = 'inkleaf' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, blob, `\r\n--${boundary}--`
    ]);
    j = await (await drive(`/upload/drive/v3/files${fid ? '/' + fid : ''}?uploadType=multipart&fields=${recFields}`, { method: fid ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body })).json();
  }
  return j.modifiedTime ? j : (await driveRecFile(j.id)) || j;
}

// Take in one record file from Drive. Returns the merged record if something here changed, null if not, BUSY if
// the record changed here meanwhile (then it is taken in on the next round).
const BUSY = 'busy';
async function driveTake(f, R) {
  const p = f.appProperties || {}, kind = p.k, name = kind + '_' + p.id, store = STORES[kind];
  if (!R || R.id !== p.id) { dst[name] = { ...(dst[name] || {}), f: f.id, t: f.modifiedTime }; return null; }
  const L = await db.get(store, p.id);
  const m = L ? await merge(kind, L, R) : R;
  if (m === L) { dst[name] = { lm: L.modified === R.modified ? L.modified : -1, f: f.id, t: f.modifiedTime }; return null; }
  if (!await db.putIf(store, m, L ? L.modified : undefined)) return BUSY;
  dst[name] = { lm: m === R ? R.modified : -1, f: f.id, t: f.modifiedTime };
  if (kind === 'd' && docFolderMap) { if (m.deleted) docFolderMap.delete(m.id); else docFolderMap.set(m.id, m.folderId || null); }
  else if (kind === 'f' && folderParentMap) { if (m.deleted) folderParentMap.delete(m.id); else folderParentMap.set(m.id, m.parentId || null); }
  bus.emit('remote-record', { kind, rec: m });
  if (kind === 'p') fetchMissingFiles([m]).catch(() => {});
  return m;
}

// Send one record to Drive. If another device wrote its file since this device last saw it, theirs is merged in first.
async function drivePutRecord(kind, rec) {
  const name = kind + '_' + rec.id, d = dst[name] || {};
  const targetDoc = kind === 'd' ? rec.id : kind === 'p' ? rec.docId : null;
  if (targetDoc) { inFlightDocs.add(targetDoc); scheduleTargetsUpdate(); }
  try {
    let cur = d.f ? await driveRecFile(d.f) : null;
    if (!cur) cur = await driveRecFind(kind, rec.id);
    if (cur && cur.modifiedTime !== d.t) {
      let R = null;
      try { R = await driveRecRead(cur); } catch (e) { if (netErr(e)) throw e; } // not read: never written over unmerged
      const m = await driveTake(cur, R);
      if (m === BUSY) throw new Error('This record is changing here; it is sent on the next round.');
      rec = m || (await db.get(STORES[kind], rec.id)) || rec;
    }
    const { bytes, gz } = await encode(rec);
    const props = { ink: 'r', k: kind, id: rec.id, gz: gz ? '1' : '0' };
    const j = await driveRecWrite(cur && cur.id, cur ? { appProperties: props } : { name: 'r_' + name, parents: ['appDataFolder'], mimeType: 'application/octet-stream', appProperties: props }, bytes);
    dst[name] = { lm: rec.modified, f: j.id, t: j.modifiedTime };
    if (kind === 'd') pendingDocs.delete(rec.id);
    if (kind === 'f') pendingFolders.delete(rec.id);
    health.sent = Date.now();
    saveDriveState();
  } finally {
    if (targetDoc) inFlightDocs.delete(targetDoc);
    scheduleTargetsUpdate();
  }
}

// Could not reach Drive (no internet, a Drive or sign-in error), as opposed to a file that cannot be decoded.
const netErr = e => !!e && (e.name === 'TypeError' || e.status != null || e.signin || e.driveTap || !navigator.onLine);
// What other devices put in Drive since this device last looked.
async function drivePull() {
  if (!(await driveToken().catch(() => null))) return false;
  const since = new Date(Math.max(0, dcur - 5 * 60e3)).toISOString(); // Drive's list can be a little behind its writes
  const q = encodeURIComponent(`appProperties has { key='ink' and value='r' } and modifiedTime > '${since}' and trashed = false`);
  const files = [];
  let token = '';
  do {
    const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&pageSize=1000&orderBy=modifiedTime&q=${q}&fields=nextPageToken,files(${recFields})${token ? '&pageToken=' + encodeURIComponent(token) : ''}`)).json();
    files.push(...(j.files || []));
    token = j.nextPageToken || '';
  } while (token);
  const rank = { f: 0, d: 1, p: 2 };
  let changed = false, held = Infinity; // held: the oldest file left for the next round
  for (const f of files.sort((a, b) => (rank[(a.appProperties || {}).k] ?? 9) - (rank[(b.appProperties || {}).k] ?? 9))) {
    const p = f.appProperties || {};
    if (!(p.k in rank) || !p.id) continue;
    const name = p.k + '_' + p.id;
    if (dst[name] && dst[name].t === f.modifiedTime) continue; // seen (or written) here already
    let R = null;
    try { R = await driveRecRead(f); } catch (e) { if (netErr(e)) { held = Math.min(held, Date.parse(f.modifiedTime) || 0); continue; } } // read it next round
    const m = await driveTake(f, R);
    if (m === BUSY) { held = Math.min(held, Date.parse(f.modifiedTime) || 0); continue; }
    if (!viaDrive() && R && Date.now() - (Date.parse(f.modifiedTime) || 0) < BRIDGE_SEEN) driveSeen = Date.now(); // vB11: another device is on Drive
    if (m) { changed = true; if ((viaDrive() || bridge) && dst[name].lm === -1) await drivePutRecord(p.k, m); }
  }
  for (const f of files) { const t = Date.parse(f.modifiedTime) || 0; if (t > dcur && t < held) dcur = t; }
  health.checked = Date.now();
  await checkJournal();
  saveDriveState();
  applyBridge(route);
  return changed;
}

// Quietly remove stale Drive sync files (`r_`) once Cloudflare is active and they are over 30 days old
// (or permanently deleted records already synced). Runs at most once a day, max 20 deletes per pass.
async function cleanDriveRecords() {
  if (viaDrive() || bridge || !ready() || !(await driveToken().catch(() => null))) return;
  const last = (await db.getMeta('driveCleanAt')) || 0;
  if (Date.now() - last < 864e5) return;
  await db.setMeta('driveCleanAt', Date.now());
  const cutoff = Date.now() - 30 * 864e5;
  const q = encodeURIComponent(`appProperties has { key='ink' and value='r' } and trashed = false and modifiedTime < '${new Date(cutoff).toISOString()}'`);
  const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&pageSize=40&q=${q}&fields=files(id,modifiedTime,appProperties)`)).json();
  let removed = 0;
  for (const f of (j.files || [])) {
    if (removed >= 20) break;
    const p = f.appProperties || {};
    if (!p.k || !p.id || !STORES[p.k]) continue;
    const L = await db.get(STORES[p.k], p.id);
    const name = p.k + '_' + p.id;
    const synced = !L || L.deleted || (st[name] && st[name].lm >= (L.modified || 0));
    if (!synced) continue;
    await drive('/drive/v3/files/' + f.id, { method: 'DELETE' }).catch(() => {});
    delete dst[name];
    removed++;
  }
  if (removed) saveDriveState();
}

// A look at Drive every 5 minutes, quietly: has another device chosen (or left) "Google Drive only"? And, while sync
// goes through Cloudflare, anything that came by Drive.
function driveLook() {
  if (!ready() || driveOn === false || Date.now() - driveLooked < DRIVE_LOOK) return;
  driveLooked = Date.now();
  exclusive(async () => {
    try {
      await readSharedSpeed();
      if (!viaDrive() && await drivePull()) bus.emit('synced');
      if (driveOn !== false) await pullAllDeepFromDrive().catch(() => {});
      if (!viaDrive() && !bridge) await cleanDriveRecords();
    } catch (e) { console.warn('Looking at Google Drive failed', e); }
  });
}
export const _lookDrive = () => { driveLooked = 0; driveLook(); return exclusive(() => {}); }; // the check

// "Google Drive only" holds for all the person's devices (one device on Cloudflare would not be read by the others):
// the choice is kept in Drive as speed.json in the app folder ({driveOnly, at}), and each device follows a newer one.
const SPEED_AT = 'inkleaf.syncSpeedAt';
async function speedFile() {
  const q = encodeURIComponent("name = 'speed.json' and trashed = false");
  return ((await (await drive(`/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)`)).json()).files || [])[0] || null;
}
async function shareDriveOnly(on) {
  const at = Date.now();
  try { localStorage.setItem(SPEED_AT, String(at)); } catch { /* private mode */ }
  if (!session || !(await driveToken().catch(() => null))) return;
  const f = await speedFile();
  await driveRecWrite(f && f.id, f ? {} : { name: 'speed.json', parents: ['appDataFolder'], mimeType: 'application/json' }, new TextEncoder().encode(JSON.stringify({ driveOnly: on, at })));
}
async function readSharedSpeed() {
  const f = await speedFile();
  if (!f) return;
  let j = null;
  try { j = JSON.parse(new TextDecoder().decode(new Uint8Array(await (await drive(`/drive/v3/files/${f.id}?alt=media`)).arrayBuffer()))); } catch { return; }
  if (!j || !(j.at > Number(localStorage.getItem(SPEED_AT) || 0))) return;
  localStorage.setItem(SPEED_AT, String(j.at));
  const mine = chosenSpeed();
  if (j.driveOnly && mine !== 'drive') {
    localStorage.setItem(SPEED_KEY, JSON.stringify({ mode: 'drive', until: 0 }));
    applyRoute(false);
    toast('"Google Drive only" was chosen on another of your devices, so this device syncs through Google Drive too (Settings > Live sync).', 9000);
  } else if (!j.driveOnly && mine === 'drive') {
    localStorage.removeItem(SPEED_KEY);
    applyRoute(false);
    toast('Another of your devices left "Google Drive only", so this device is on Auto again (Settings > Live sync).', 9000);
  }
}

// Cloudflare sync request usage tracking
export function getCfUsage() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const raw = localStorage.getItem('inkleaf.cfUsage');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.date === today) {
        if (typeof parsed.totalCalls !== 'number') parsed.totalCalls = parsed.calls || 0;
        return parsed;
      }
    }
  } catch {}
  const fresh = { date: today, calls: 0, totalCalls: 0, limit: 100000, monthlyLimit: 1000000, users: null };
  try { localStorage.setItem('inkleaf.cfUsage', JSON.stringify(fresh)); } catch {}
  return fresh;
}

export function updateCfUsageFromServer(serverCalls, serverLimit, merged = true, serverTotal = null, serverUsers = null) {
  const usage = getCfUsage();
  let changed = false;
  if (typeof serverCalls === 'number' && serverCalls >= (usage.calls || 0)) {
    usage.calls = serverCalls;
    changed = true;
  }
  if (Array.isArray(serverUsers)) {
    usage.users = serverUsers.map(x => ({
      me: !!x.me,
      label: x.label,
      cfCalls: x.me ? Math.max(Number(x.cfCalls) || 0, usage.calls || 0) : (Number(x.cfCalls) || 0)
    }));
    changed = true;
  } else if (Array.isArray(usage.users)) {
    const me = usage.users.find(x => x.me);
    if (me && (usage.calls || 0) > (me.cfCalls || 0)) {
      me.cfCalls = usage.calls;
      changed = true;
    }
  }
  const usersSum = Array.isArray(usage.users) ? usage.users.reduce((s, x) => s + (x.cfCalls || 0), 0) : 0;
  const bestTotal = Math.max(usage.totalCalls || 0, typeof serverTotal === 'number' ? serverTotal : 0, usage.calls || 0, usersSum);
  if (bestTotal !== (usage.totalCalls || 0)) {
    usage.totalCalls = bestTotal;
    changed = true;
  }
  if (typeof serverLimit === 'number' && serverLimit > 0) {
    usage.limit = serverLimit;
    changed = true;
  }
  if (merged) {
    usage.merged = true;
    changed = true;
  }
  if (changed) {
    try { localStorage.setItem('inkleaf.cfUsage', JSON.stringify(usage)); } catch {}
    bus.emit('cf-usage', usage);
  }
  return usage;
}

export function recordCfCall(endpoint = '') {
  const usage = getCfUsage();
  usage.calls = (usage.calls || 0) + 1;
  if (Array.isArray(usage.users)) {
    const me = usage.users.find(x => x.me);
    if (me) me.cfCalls = Math.max(me.cfCalls || 0, usage.calls);
  }
  const usersSum = Array.isArray(usage.users) ? usage.users.reduce((s, x) => s + (x.cfCalls || 0), 0) : 0;
  usage.totalCalls = Math.max((usage.totalCalls || 0) + 1, usage.calls, usersSum);
  usage.lastCall = Date.now();
  usage.lastEndpoint = endpoint;
  try {
    localStorage.setItem('inkleaf.cfUsage', JSON.stringify(usage));
  } catch {}
  bus.emit('cf-usage', usage);
  return usage;
}

export async function call(path, opts = {}) {
  if (!session) { const e = new Error('Sign-in needed'); e.signin = true; throw e; }
  recordCfCall(path);
  const r = await http(server + path, { ...opts, headers: { Authorization: 'Bearer ' + session.token, ...(opts.headers || {}) } });
  const cfH = r.headers.get('x-cf-calls-today');
  const cfTotH = r.headers.get('x-cf-total-today');
  const ocrH = r.headers.get('x-ocr-calls-today');
  const ocrTotH = r.headers.get('x-ocr-total-today');
  if (cfH || cfTotH) updateCfUsageFromServer(cfH ? Number(cfH) : null, 100000, true, cfTotH ? Number(cfTotH) : null);
  if (ocrH || ocrTotH) updateHwUsageFromServer(ocrH ? Number(ocrH) : null, 1500, ocrTotH ? Number(ocrTotH) : null);
  if (r.status === 401) {
    session = null;
    closeLive();
    db.setMeta('cloud', null).catch(() => {});
    const e = new Error('Sign-in needed');
    e.signin = true;
    throw e;
  }
  if (r.status === 409) { const e = new Error('Changed elsewhere'); e.conflict = (await r.json().catch(() => ({}))).s || 0; throw e; }
  if (!r.ok) {
    const raw = (await r.text().catch(() => '')).slice(0, 300);
    let msg = raw, parsed = null;
    try {
      parsed = JSON.parse(raw);
      if (parsed.message) msg = parsed.message;
    } catch {}
    // Which of Cloudflare's limits refused: the sync service says (v109); a 429 that is not the service's own answer is
    // Cloudflare's page for the requests limit.
    const quotaLimit = parsed && parsed.error === 'quota_exceeded' ? (LIMITS.includes(parsed.limit) ? parsed.limit : /written/i.test(msg) ? 'rowsWritten' : 'rowsRead')
      : !parsed && r.status === 429 ? 'requests'
        : /Exceeded allowed rows written/i.test(msg) ? 'rowsWritten' : /Exceeded allowed rows read/i.test(msg) ? 'rowsRead' : null;
    if (quotaLimit) msg = `Cloudflare's free daily limit is used up (${METER_NAMES[quotaLimit]}). Your notes are safe on this device; it starts again at ${meterResetAt()}.`;
    const e = new Error(`Sync service error ${r.status}: ${msg}`);
    e.status = r.status;
    e.serverMessage = msg;
    e.quotaLimit = quotaLimit;
    if (quotaLimit) { e.quota = true; markCfOut('limit', quotaLimit); } // only what needs that limit stops; own sync goes through Google Drive
    throw e;
  }
  return r;
}

export async function syncOcr(imageB64, n = 1, model = 'gemini-4-hydrogen') {
  // stop = not the model's fault (paused at 80%, limit refused, no internet, signed out): don't step down the models
  if (!serviceOk('hw')) return { error: 'paused', stop: true }; // stopped by the limits it uses (NEEDS.hw)
  try {
    const r = await call('/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: imageB64, n, model })
    });
    const j = await r.json().catch(() => null);
    return j && j.text ? j.text : null;
  } catch (e) {
    return { error: e.status ? `HTTP_${e.status}` : 'network-failed', detail: e.serverMessage || e.message, stop: !!(e.quota || !e.status || e.status === 401) };
  }
}
setCloudOcr(syncOcr);
setDirectOcrReport(() => {
  if (session && !off && navigator.onLine) call('/usage-ocr', { method: 'POST' }).catch(() => {});
});
setGuestCheck(isGuestDoc);
setDeepGuestCheck(isGuestDoc);

async function findDeepDriveFile(docId) {
  const q = encodeURIComponent(`name = 'ai_${docId}.json' and trashed = false`);
  const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime,appProperties)`)).json();
  return (j.files || [])[0] || null;
}

async function readDeepDriveFile(f) {
  const bytes = new Uint8Array(await (await drive(`/drive/v3/files/${f.id}?alt=media`)).arrayBuffer());
  const isGz = (f.appProperties || {}).gz === '1' || (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b);
  return decode(bytes, isGz);
}

async function pushDeepDocToDrive(docId) {
  if (!navigator.onLine || !session || off) return false;
  if (!(await driveToken().catch(() => null))) return false;
  let bundle = await getDeepDocBundleData(docId);
  if (!bundle) return false;
  const cur = await findDeepDriveFile(docId);
  if (cur) {
    const remoteM = Number((cur.appProperties || {}).m || 0);
    if (remoteM > Number(bundle.m || 0)) {
      const remoteBundle = await readDeepDriveFile(cur).catch(() => null);
      if (remoteBundle && await applyDeepDocBundleData(remoteBundle)) {
        bundle = (await getDeepDocBundleData(docId)) || bundle;
      }
    } else if (remoteM === Number(bundle.m || 0)) {
      return false;
    }
  }
  const { bytes, gz } = await encode(bundle);
  const props = { ink: 'ai', docId: String(docId), m: String(bundle.m || Date.now()), gz: gz ? '1' : '0' };
  const meta = cur
    ? { appProperties: props }
    : { name: `ai_${docId}.json`, parents: ['appDataFolder'], mimeType: gz ? 'application/octet-stream' : 'application/json', appProperties: props };
  const saved = await driveRecWrite(cur && cur.id, meta, bytes);
  const aiSeen = (await db.getMeta('aiDriveState').catch(() => null)) || {};
  aiSeen[docId] = { f: saved.id, t: saved.modifiedTime || '', m: Number(props.m) };
  await db.setMeta('aiDriveState', aiSeen).catch(() => {});
  return true;
}

async function pullAllDeepFromDrive() {
  if (!navigator.onLine || !session || off) return false;
  if (!(await driveToken().catch(() => null))) return false;
  const q = encodeURIComponent(`appProperties has { key='ink' and value='ai' } and trashed = false`);
  const files = [];
  let token = '';
  do {
    const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&pageSize=200&q=${q}&fields=nextPageToken,files(id,name,modifiedTime,appProperties)${token ? '&pageToken=' + encodeURIComponent(token) : ''}`)).json();
    files.push(...(j.files || []));
    token = j.nextPageToken || '';
  } while (token);
  if (!files.length) return false;
  const aiSeen = (await db.getMeta('aiDriveState').catch(() => null)) || {};
  let anyChanged = false, seenChanged = false;
  for (const f of files) {
    const p = f.appProperties || {};
    const docId = p.docId || (/^ai_(.+)\.json$/.exec(f.name || '') || [])[1];
    if (!docId) continue;
    if (aiSeen[docId] && aiSeen[docId].t && aiSeen[docId].t === f.modifiedTime) continue;
    try {
      const bundle = await readDeepDriveFile(f);
      if (bundle && await applyDeepDocBundleData(bundle)) anyChanged = true;
      aiSeen[docId] = { f: f.id, t: f.modifiedTime || '', m: Number(p.m || 0) };
      seenChanged = true;
    } catch (e) {
      if (netErr(e)) break;
    }
  }
  if (seenChanged) await db.setMeta('aiDriveState', aiSeen).catch(() => {});
  return anyChanged;
}

// Deep indexing's turn file (one device at a time; see claimTurn in deepindex.js). false = Drive cannot be used here.
// If two devices ever made the file at the same moment, both use the oldest one.
async function deepLockFile() {
  const q = encodeURIComponent(`name = 'ai_lock.json' and trashed = false`);
  const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,createdTime)`)).json();
  const files = (j.files || []).slice().sort((a, b) => String(a.createdTime || '').localeCompare(String(b.createdTime || '')) || String(a.id).localeCompare(String(b.id)));
  return files[0] || null;
}
async function readDeepLock() {
  if (!navigator.onLine || !session || off) return false;
  if (!(await driveToken().catch(() => null))) return false;
  const f = await deepLockFile();
  if (!f) return null;
  return await (await drive(`/drive/v3/files/${f.id}?alt=media`)).json();
}
async function writeDeepLock(lock) {
  if (!navigator.onLine || !session || off) return false;
  if (!(await driveToken().catch(() => null))) return false;
  const f = await deepLockFile();
  const props = { ink: 'ailock' };
  const meta = f ? { appProperties: props } : { name: 'ai_lock.json', parents: ['appDataFolder'], mimeType: 'application/json', appProperties: props };
  await driveRecWrite(f && f.id, meta, new TextEncoder().encode(JSON.stringify(lock)));
  return true;
}

setDeepDriveSyncHooks({ pushDoc: pushDeepDocToDrive, pullAll: pullAllDeepFromDrive, readLock: readDeepLock, writeLock: writeDeepLock });

// ---------------------------------------------------------------- blobs on the service
const canZip = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
async function pipe(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }

// Records go as JSON, compressed where the browser can (writing compresses about four times).
async function encode(rec) {
  const raw = new TextEncoder().encode(JSON.stringify(rec));
  return canZip ? { bytes: await pipe(raw, new CompressionStream('gzip')), gz: true } : { bytes: raw, gz: false };
}
async function decode(bytes, gz) {
  return JSON.parse(new TextDecoder().decode(gz ? await pipe(bytes, new DecompressionStream('gzip')) : bytes));
}

// Store bytes as kind k, id. o: base (the version this builds on; omitted = store regardless), info, gz.
async function putBlob(k, id, bytes, o = {}) {
  const q = new URLSearchParams({ size: String(bytes.byteLength) });
  if (o.base != null) q.set('base', String(o.base));
  if (o.info) q.set('info', o.info);
  if (o.gz) q.set('gz', '1');
  if (bytes.byteLength <= PART) {
    return (await call(`/blob/${k}/${encodeURIComponent(id)}?${q}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes })).json();
  }
  const up = uid(), parts = Math.ceil(bytes.byteLength / PART);
  for (let n = 0; n < parts; n++) {
    await call(`/part/${up}/${n}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes.subarray(n * PART, (n + 1) * PART) });
  }
  return (await call(`/commit/${k}/${encodeURIComponent(id)}?${q}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ up, parts }) })).json();
}

// item: a feed entry {k, id, s, parts, gz}.
async function getBlob(item, onStep) {
  const bufs = [];
  let got = 0;
  for (let n = 0; n < (item.parts || 1); n++) {
    bufs.push(new Uint8Array(await (await call(`/blob/${item.k}/${encodeURIComponent(item.id)}/${n}`)).arrayBuffer()));
    got += bufs[n].byteLength;
    if (onStep) onStep(got);
  }
  if (bufs.length === 1) return bufs[0];
  const out = new Uint8Array(bufs.reduce((t, b) => t + b.length, 0));
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

const removeBlob = (k, id) => call(`/blob/${k}/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ---------------------------------------------------------------- merging
// Each merge returns one of its inputs untouched when that input already holds the full result,
// so callers can tell "nothing to do" from "needs saving / uploading".
const sameDels = (a, b) => {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
};
const sameItems = (items, other) => {
  if (items.length !== other.length) return false;
  const m = new Map(other.map(i => [i.id, i.m || 0]));
  for (const it of items) if (m.get(it.id) !== (it.m || 0)) return false;
  return true;
};

// The page's background and size (own templates and scans change these).
const looks = X => JSON.stringify([X.bg || null, X.pdf || null, X.tpl || null, X.w, X.h, X.pm || null, X.sec || '']);

export function mergePage(L, R) {
  if (L.deleted || R.deleted) return R.modified >= L.modified ? R : L;
  const base = R.modified >= L.modified ? R : L;
  const dels = { ...(L.dels || {}) };
  for (const k in (R.dels || {})) dels[k] = Math.max(dels[k] || 0, R.dels[k]);
  const map = new Map();
  for (const it of [...(L.items || []), ...(R.items || [])]) {
    const cur = map.get(it.id);
    if (!cur || (it.m || 0) > (cur.m || 0)) map.set(it.id, it);
  }
  const items = [...map.values()]
    .filter(it => !(dels[it.id] >= (it.m || 0)))
    .sort((x, y) => (x.z - y.z) || (x.id < y.id ? -1 : 1));
  const fits = X => sameItems(items, X.items || []) && sameDels(dels, X.dels || {})
    && X.template === base.template && X.paper === base.paper
    && !X.bm === !base.bm && (X.title || '') === (base.title || '') && (X.trashed || 0) === (base.trashed || 0)
    && looks(X) === looks(base);
  if (fits(R)) return R;
  if (fits(L)) return L;
  return { ...base, items, dels, modified: Date.now() };
}

// gone: page ids known to be deleted, which must not be brought back into the page list.
export function mergeDoc(L, R, gone) {
  const eL = editedAt(L), eR = editedAt(R), Rlater = R.modified >= L.modified;
  const [nu, old] = (eL === eR ? Rlater : eR > eL) ? [R, L] : [L, R]; // the later real change wins, however recently the other was read
  if (nu.deleted || old.deleted) return nu;
  const have = new Set(nu.pages || []);
  const extra = (old.pages || []).filter(id => !have.has(id) && !(gone && gone.has(id)));
  const cards = mergeCards(nu, old);
  const lastOpened = Math.max(nu.lastOpened || 0, old.lastOpened || 0);
  const lastPage = (nu.lastOpened || 0) >= (old.lastOpened || 0) ? (nu.lastPage || old.lastPage || 0) : (old.lastPage || nu.lastPage || 0);
  const thumb = (Rlater ? R.thumb || L.thumb : L.thumb || R.thumb) || null;
  // Nothing to add to the newer one: hand it back untouched. (A fresh copy here made every device think there was
  // something to upload, so two devices kept sending each other the same notebook without end.)
  if (!extra.length && !cards && lastOpened === (nu.lastOpened || 0) && lastPage === (nu.lastPage || 0) && thumb === (nu.thumb || null)) return nu;
  const t = Math.max(Date.now(), (nu.modified || 0) + 1, (old.modified || 0) + 1);
  const out = { ...nu, modified: t, rd: { m: t, e: editedAt(nu) } };
  if (extra.length) out.pages = [...(nu.pages || []), ...extra];
  if (cards) Object.assign(out, cards);
  if (lastOpened) out.lastOpened = lastOpened;
  if (lastPage) out.lastPage = lastPage;
  if (thumb) out.thumb = thumb;
  return out;
}

// Flashcards are merged one by one, so cards made on two devices at once are all kept: per card the later
// change (m) wins, and cardDels (id -> when deleted) stops a deleted card coming back. null = nu already has it all.
function mergeCards(nu, old) {
  const a = nu.cards || [], b = old.cards || [];
  if (!b.length && !old.cardDels) return null;
  const dels = { ...(old.cardDels || {}), ...(nu.cardDels || {}) };
  for (const k in old.cardDels || {}) if (dels[k] < old.cardDels[k]) dels[k] = old.cardDels[k];
  const by = new Map();
  for (const c of a) by.set(c.id, c); // nu's order first, so an unchanged merge compares equal
  for (const c of b) { const o = by.get(c.id); if (!o || (c.m || 0) > (o.m || 0)) by.set(c.id, c); }
  const cards = [...by.values()].filter(c => !(dels[c.id] >= (c.m || 0)));
  const same = cards.length === a.length && cards.every((c, i) => c === a[i]) && Object.keys(dels).length === Object.keys(nu.cardDels || {}).length;
  return same ? null : { cards, cardDels: dels };
}

async function merge(kind, L, R) {
  if (kind === 'p') return mergePage(L, R);
  if (kind === 'd') {
    const gone = new Set();
    for (const id of new Set([...(L.pages || []), ...(R.pages || [])])) {
      const p = await db.get('pages', id);
      if (p && (p.deleted || p.trashed)) gone.add(id);
    }
    return mergeDoc(L, R, gone);
  }
  return R.modified >= L.modified ? R : L;
}

// ---------------------------------------------------------------- moving single records
// Send a folder / notebook / page. If another device changed it first, theirs is brought in and merged,
// and the merged record is sent instead.
async function pushRecord(kind, rec) {
  if (!viaDrive() && !bridge) return pushRecordCf(kind, rec);
  if (!viaDrive()) { // vB11: to Cloudflare, then to Drive for the devices that sync through it
    const n = kind + '_' + rec.id;
    if (!(st[n] && st[n].lm === rec.modified)) await pushRecordCf(kind, rec);
    const cur = (await db.get(STORES[kind], rec.id)) || rec; // as merged with Cloudflare's copy
    if (sentDrive(kind, cur) || !(await driveToken().catch(() => null))) return;
    try { await drivePutRecord(kind, cur); } catch (e) { bridgeMiss = true; console.warn('A change did not reach Google Drive now; tried again soon', e); }
    return;
  }
  await drivePutRecord(kind, rec);
  // Friends read a shared notebook from Cloudflare: its records keep going there while that part may run (NEEDS.share).
  if ((kind === 'd' || kind === 'p') && serviceOk('share') && await isSharedDoc(kind === 'd' ? rec.id : rec.docId)) {
    try { await pushRecordCf(kind, rec); } catch (e) { if (!e.quota) console.warn('A shared notebook did not reach Cloudflare now', e); }
  }
}
async function pushRecordCf(kind, rec) {
  const name = kind + '_' + rec.id, store = STORES[kind];
  const targetDoc = kind === 'd' ? rec.id : kind === 'p' ? rec.docId : null;
  const targetFolder = kind === 'f' ? rec.id : null;
  if (targetDoc) { inFlightDocs.add(targetDoc); scheduleTargetsUpdate(); }
  if (targetFolder) { inFlightFolders.add(targetFolder); scheduleTargetsUpdate(); }
  try {
    for (let tries = 0; tries < 4; tries++) {
      const s = st[name];
      try {
        const { bytes, gz } = await encode(rec);
        const info = (kind === 'p' && rec.docId) ? JSON.stringify({ docId: rec.docId }) : undefined;
        const j = await putBlob(kind, rec.id, bytes, { base: s ? s.s : 0, gz, info });
        st[name] = { lm: rec.modified, s: j.s };
        if (kind === 'd') pendingDocs.delete(rec.id);
        if (kind === 'f') pendingFolders.delete(rec.id);
        health.sent = Date.now();
        return;
      } catch (e) {
        if (e.conflict === undefined) throw e;
        const item = { k: kind, id: rec.id, s: e.conflict, parts: 0 };
        const meta = (await (await call(`/changes?since=${e.conflict - 1}&limit=1`)).json()).items.find(x => x.k === kind && x.id === rec.id);
        if (!meta) { st[name] = { lm: -1, s: e.conflict }; continue; } // changed again meanwhile: just retry
        Object.assign(item, meta);
        const R = await decode(await getBlob(item), item.gz);
        const L = (await db.get(store, rec.id)) || rec;
        const m = await merge(kind, L, R);
        if (m !== L) {
          if (!await db.putIf(store, m, L.modified)) { st[name] = { lm: -1, s: item.s }; rec = (await db.get(store, rec.id)) || rec; continue; }
          bus.emit('remote-record', { kind, rec: m });
        }
        if (m === R) { st[name] = { lm: R.modified, s: item.s }; return; } // theirs already had everything
        st[name] = { lm: -1, s: item.s };
        rec = m;
      }
    }
    throw new Error('This record keeps changing on another device; it will be sent on the next round.');
  } finally {
    if (targetDoc) inFlightDocs.delete(targetDoc);
    if (targetFolder) inFlightFolders.delete(targetFolder);
    scheduleTargetsUpdate();
  }
}

// Where a file is kept: under 500 MB on the sync service (fast edge CDN to fetch on every device),
// bigger ones in the hidden app folder of the person's Google Drive. Every PDF also gets a visible copy in
// the "Inkleaf" folder of their Drive, so Drive always holds a whole copy. If the service is full, a file goes to Drive instead.
let BIG = 500 * 1048576;
export const _setBig = n => { BIG = n; }; // tests use a small limit
function assetPlaced(s, linked) {
  if (!s || s.sz == null) return false;
  const kept = s.sz < BIG || !linked ? !!s.s || (s.full && !!s.drive) : !!s.drive;
  return kept && (!linked || s.vis || visibleOk === false);
}

// vB11: a picture sent while other devices may sync through Drive also goes to the Drive app folder, where they look
// (a PDF need not: its visible copy in the "Inkleaf" folder is found by them).
async function bridgeAsset(id) {
  const a = await db.get('assets', id);
  if (!a || a.deleted || !a.data || a.mime === 'application/pdf') return;
  try {
    if (!await driveFind(id)) await driveUpload(id, a.data, a.mime || 'application/octet-stream', a.name || '');
    dst['a_' + id] = { up: 1 };
    saveDriveState();
  } catch (e) { bridgeMiss = true; console.warn('A picture did not reach Google Drive now; tried again soon', e); }
}

async function pushAsset(id) {
  if (viaDrive()) { // to the Drive app folder (as big files always go); on Cloudflare again it goes there as well
    if (dst['a_' + id]) return;
    const a = await db.get('assets', id);
    if (!a || a.deleted || !a.data) return;
    if (!(await driveToken())) throw new Error('Google Drive is not linked on this device');
    if (!await driveFind(id)) await driveUpload(id, a.data, a.mime || 'application/octet-stream', a.name || '');
    dst['a_' + id] = { up: 1 };
    health.sent = Date.now();
    saveDriveState();
    return;
  }
  const name = 'a_' + id, linked = !!(await driveToken());
  if (bridge && linked && !dst[name] && !(st[name] && st[name].drive)) await bridgeAsset(id);
  if (assetPlaced(st[name], linked)) return;
  const a = await db.get('assets', id);
  if (!a || a.deleted || !a.data) return;
  const cur = { ...(st[name] || {}), sz: a.data.byteLength };
  const info = JSON.stringify({ mime: a.mime || '', name: a.name || '' });
  if ((cur.sz < BIG || !linked) && !cur.s && !cur.full) {
    try { cur.s = (await putBlob('a', id, new Uint8Array(a.data), { info })).s; }
    catch (e) { if (e.status !== 507 || !linked) throw e; cur.full = 1; } // the service is full: Drive takes it
  }
  if (linked && (cur.sz >= BIG || cur.full) && !cur.drive) {
    if (!await driveFind(id)) await driveUpload(id, a.data, a.mime || 'application/octet-stream', a.name || '');
    cur.drive = 1;
  }
  if (linked && cur.sz >= BIG) { // a big file does not stay on the service
    const r = await http(server + '/meta/a/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + session.token } });
    if (r.ok) await call('/blob/a/' + encodeURIComponent(id) + '?moved=1', { method: 'DELETE' }).catch(() => {});
    delete cur.s;
  }
  if (linked && (a.mime !== 'application/pdf' || (await visibleCopy(a) && visibleOk))) cur.vis = 1;
  st[name] = cur;
  health.sent = Date.now();
}

// Fetch a file this device lacks. Checks Cloudflare sync service first (fast edge CDN), then falls back to Drive.
async function pullAsset(id, item) {
  const name = 'a_' + id;
  const have = await db.get('assets', id);
  if (have && (have.data || have.deleted)) { readyAssets.add(id); if (!st[name]) st[name] = item && item.s ? { s: item.s } : { drive: 1 }; return false; }
  let rec = null;

  // 1. Try Cloudflare sync service first (super fast CDN edge streaming); not while sync goes through Drive
  if (viaDrive()) item = null;
  else if (!item || !item.parts) {
    try {
      const r = await http(server + '/meta/a/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + session.token } });
      if (r.ok) item = await r.json();
    } catch {}
  }
  const step = n => notePdfProgress(id, n, (item && item.size) || 0);
  if (item && item.parts) {
    try {
      const src = streams.has(id) ? await streams.get(id).catch(() => null) : null; // vB49: pieces already fetched for the screen are reused
      const bytes = src && src.kind === 'cf' ? await src.all(step) : await getBlob(item, step);
      let info = {};
      try { info = JSON.parse(item.info || '{}'); } catch {}
      rec = { id, mime: info.mime || 'application/octet-stream', name: info.name || '', data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), modified: Date.now() };
      st[name] = { lm: rec.modified, s: item.s };
    } catch (e) {
      console.warn('Failed to fetch asset from sync service, trying Drive fallback', e);
    }
  }

  // 2. If not on sync service or failed, fall back to Google Drive
  if (!rec && await driveToken()) {
    try {
      let f = await driveFind(id);
      if (!f && viaDrive()) { // a PDF kept on Cloudflare also has its visible copy in the "Inkleaf" folder
        const q = encodeURIComponent(`trashed = false and appProperties has { key='inkleaf' and value='${id}' }`);
        const v = ((await (await drive(`/drive/v3/files?q=${q}&fields=files(id,name,mimeType,size)`)).json()).files || [])[0];
        if (v) f = { id: v.id, mimeType: v.mimeType, description: v.name, size: v.size };
      }
      if (f) {
        const data = await readWithSteps(trackDownload(await drive(`/drive/v3/files/${f.id}?alt=media`), f.description || 'A file'),
          n => notePdfProgress(id, n, Number(f.size) || 0));
        rec = { id, mime: f.mimeType || 'application/octet-stream', name: f.description || '', data, modified: Date.now() };
        st[name] = { drive: 1 };
      }
    } catch (e) {
      console.warn('Failed to fetch asset from Google Drive', e);
    }
  }

  // 3. What a friend recorded in a shared notebook is only on the sync service (vB30), also while sync goes through Drive
  if (!rec && viaDrive() && serviceOk('share')) {
    try {
      const of = new Set((await db.pageList()).filter(p => !p.deleted && p.aids.includes(id)).map(p => p.docId));
      let shared = false;
      for (const d of of) if (await isSharedDoc(d)) shared = true;
      const r = shared ? await http(server + '/meta/a/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + session.token } }) : null;
      const it = r && r.ok ? await r.json() : null, info = it && it.parts ? JSON.parse(it.info || '{}') : {};
      if (info.by === 'friend') {
        const bytes = await getBlob(it);
        rec = { id, mime: info.mime || 'audio/mp4', name: info.name || '', data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), modified: Date.now() };
        st[name] = { lm: rec.modified, s: it.s };
      }
    } catch (e) { console.warn('A friend\'s voice note could not be fetched now', e); }
  }

  if (!rec) { notePdfProgress(id, null); return false; }
  await db.put('assets', rec, true);
  readyAssets.add(id);
  const src = streams.has(id) ? await streams.get(id).catch(() => null) : null;
  if (src) { src.setWhole(new Uint8Array(rec.data)); setTimeout(() => { if (streams.get(id)) streams.delete(id); src.setWhole(null); }, 70000); }
  pdfArrived(id);
  notePdfProgress(id, null);
  bus.emit('remote-record', { kind: 'a', rec: { id } });
  return true;
}

// A response body read in pieces, telling onStep how many bytes have come.
async function readWithSteps(r, onStep) {
  if (!r.body || !r.body.getReader) return r.arrayBuffer();
  const rd = r.body.getReader(), bufs = [];
  let n = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    bufs.push(value);
    n += value.byteLength;
    onStep(n);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.byteLength; }
  return out.buffer;
}

// ---------------------------------------------------------------- PDFs read in parts (vB49)
// Owner: "build loading in parts and progress on pages". A PDF this device does not have yet opens at once:
// pdfrender.js asks for the bytes the page on screen needs. On Cloudflare the file is kept in PART-sized pieces;
// the pieces holding those bytes are fetched first and the download of the whole file (pullAsset) reuses them, so
// nothing is fetched twice. A file only in Google Drive is read with Range requests while it downloads.
const streams = new Map(); // asset id -> Promise<source | null>
export const _streams = streams; // the check
function wholeHolder(src) {
  let give;
  src.wholeP = new Promise(r => { give = r; });
  src.whole = null;
  src.setWhole = d => { src.whole = d; if (d) give(d); };
  src.slice = (begin, end) => src.whole.slice(begin, Math.min(end, src.size));
  return src;
}
function cfSource(id, item) {
  const size = Number(item.size), parts = Number(item.parts);
  if (!(parts > 1) || !(size > 0) || parts !== Math.ceil(size / PART)) return null; // one piece: the whole file comes as fast
  const got = new Map(); // piece number -> Promise<Uint8Array>
  const part = n => {
    let p = got.get(n);
    if (!p) {
      p = call(`/blob/a/${encodeURIComponent(id)}/${n}`).then(r => r.arrayBuffer()).then(b => {
        if (b.byteLength !== (n < parts - 1 ? PART : size - PART * (parts - 1))) throw new Error('A piece of the file has an unexpected size');
        return new Uint8Array(b);
      });
      got.set(n, p);
      p.catch(() => { if (got.get(n) === p) got.delete(n); });
    }
    return p;
  };
  const src = wholeHolder({ kind: 'cf', size });
  src.read = async (begin, end) => {
    if (src.whole) return src.slice(begin, end);
    end = Math.min(end, size);
    const a = Math.floor(begin / PART), b = Math.floor((end - 1) / PART);
    const bufs = await Promise.all(Array.from({ length: b - a + 1 }, (_, i) => part(a + i)));
    const out = new Uint8Array(end - begin);
    let o = 0;
    bufs.forEach((u, i) => {
      const at = (a + i) * PART, from = Math.max(begin, at) - at, to = Math.min(end, at + PART) - at;
      out.set(u.subarray(from, to), o);
      o += to - from;
    });
    return out;
  };
  // The whole file, piece by piece in order (pieces the screen asked for are already here).
  src.all = async onStep => {
    const out = new Uint8Array(size);
    let done = 0;
    for (let n = 0; n < parts; n++) {
      const u = await part(n);
      out.set(u, n * PART);
      got.set(n, Promise.resolve(out.subarray(n * PART, n * PART + u.byteLength))); // the copy in out is enough; the screen may ask again (vB54)
      done += u.byteLength;
      onStep(done);
    }
    src.setWhole(out);
    got.clear();
    return out;
  };
  return src;
}
async function driveSource(id) {
  if (!await driveToken()) return null;
  let f = await driveFind(id);
  if (!f) {
    const q = encodeURIComponent(`trashed = false and appProperties has { key='inkleaf' and value='${id}' }`);
    f = ((await (await drive(`/drive/v3/files?q=${q}&fields=files(id,size)`)).json()).files || [])[0] || null;
  }
  const size = f ? Number(f.size) : 0;
  if (!(size > 2 * PART)) return null;
  const src = wholeHolder({ kind: 'drive', size });
  let noRange = false;
  src.read = async (begin, end) => {
    if (src.whole) return src.slice(begin, end);
    if (noRange) return (await src.wholeP, src.slice(begin, end));
    const r = await drive(`/drive/v3/files/${f.id}?alt=media`, { headers: { Range: `bytes=${begin}-${Math.min(end, size) - 1}` } });
    if (r.status !== 206) { // Drive sent the whole file instead: wait for the download
      noRange = true;
      try { r.body && r.body.cancel(); } catch {}
      return (await src.wholeP, src.slice(begin, end));
    }
    return new Uint8Array(await r.arrayBuffer());
  };
  return src;
}
async function openSource(id) {
  if (!session) return null; // not signed in: nothing comes from anywhere
  if (!viaDrive()) {
    try {
      const r = await http(server + '/meta/a/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + session.token } });
      if (r.ok) return cfSource(id, await r.json());
    } catch {}
  }
  return driveSource(id).catch(() => null);
}
setPdfProvider(id => {
  if (readyAssets.has(id)) return Promise.resolve(null);
  let p = streams.get(id);
  if (!p) {
    p = openSource(id);
    streams.set(id, p);
    // nothing to read in parts: asked again after a minute at the earliest (pages are drawn again and again)
    p.then(x => { if (!x) setTimeout(() => { if (streams.get(id) === p) streams.delete(id); }, 60000); },
      () => { if (streams.get(id) === p) streams.delete(id); });
  }
  if (session) queueAsset(id, 'pull', true); // the whole file keeps coming, first in line
  return p;
});

// Files the pages here use but this device does not have yet (they arrive by Drive, not in the change feed).
// Deduplicates by asset id first so a multi-hundred-page PDF triggers at most one IndexedDB lookup (and zero once cached).
async function fetchMissingFiles(pages, priority = false) {
  const byAsset = new Map();
  for (const p of pages) {
    if (p.deleted) continue;
    for (const id of assetIdsOf([p])) {
      let set = byAsset.get(id);
      if (!set) byAsset.set(id, set = new Set());
      if (p.docId) set.add(p.docId);
    }
  }
  for (const [id, docIds] of byAsset) {
    if (docIds.size) {
      let ad = assetDocs.get(id);
      if (!ad) assetDocs.set(id, ad = new Set());
      for (const did of docIds) ad.add(did);
    }
  }
  const ask = [...byAsset.keys()].filter(id => !readyAssets.has(id));
  if (!ask.length) return;
  const here = await db.filesHere(ask); // without loading the files (vB27)
  let guests = null; // a friend's notebook: its live link brings what friends get (no voice notes yet), nothing to fetch from this account
  for (const id of ask) {
    if (here.has(id)) { readyAssets.add(id); continue; }
    if (!guests) guests = new Set((await db.all('docs')).filter(isGuestDoc).map(d => d.id));
    const of = byAsset.get(id);
    if (guests.size && of.size && [...of].every(d => guests.has(d))) continue;
    queueAsset(id, 'pull', priority);
  }
}

// Attached files (PDFs, pictures) can be large. Moved in parallel with up to 6 simultaneous transfers
// for maximum speed, with priority given to the currently open notebook/PDF/folder.
const assetQ = [], assetBusy = new Set(), assetRetry = new Map();
let assetActive = 0;
const CONCURRENT_ASSETS = 6;
const IDLE_TEXT = 'Live sync is on. Everything is up to date.';
const FILES_TEXT = 'Live sync is on. Still transferring files (PDFs, pictures)...';

function setIdle() {
  if (directNeed) { setStatus('drivetap', DRIVE_TAP); return; } // vB11: waiting for the tap
  if (route === 'paused') { setStatus('paused', routeText(syncRoute())); return; }
  const how = route === 'drive' ? 'Syncing through Google Drive.' : '';
  if (assetActive || assetQ.length) setStatus('syncing', how ? how + ' Still transferring files (PDFs, pictures)...' : FILES_TEXT);
  else setStatus('ok', how ? how + ' Everything is up to date.' : IDLE_TEXT);
}

// job: 'up' to upload a local file, or the feed entry to download.
// priority: true jumps to the very front of the queue (e.g. for open notebook or folder)
function queueAsset(id, job, priority = false, docId = null) {
  if (docId) {
    if (!assetDocs.has(id)) assetDocs.set(id, new Set());
    assetDocs.get(id).add(docId);
  }
  const r = assetRetry.get(id);
  if (r && r.at > Date.now()) return;
  const existingIdx = assetQ.findIndex(([qid]) => qid === id);
  if (existingIdx !== -1) {
    if (priority && existingIdx > 0) {
      const item = assetQ.splice(existingIdx, 1)[0];
      assetQ.unshift(item);
    }
    scheduleTargetsUpdate();
    return;
  }
  if (assetBusy.has(id)) { scheduleTargetsUpdate(); return; }
  assetBusy.add(id);
  if (priority) assetQ.unshift([id, job]);
  else assetQ.push([id, job]);
  pumpAssets();
  scheduleTargetsUpdate();
}

function pumpAssets() {
  while (assetActive < CONCURRENT_ASSETS && assetQ.length) {
    const [id, job] = assetQ.shift();
    assetActive++;
    (job === 'up' ? pushAsset(id) : pullAsset(id, job))
      .then(() => { assetRetry.delete(id); saveState(); })
      .catch(e => {
        assetRetry.set(id, { at: Date.now() + 30000, job });
        if (!e.signin) { console.warn('File transfer failed and will be retried', e); health.err = { t: Date.now(), msg: 'A file (PDF or picture) could not be transferred; it is tried again shortly. ' + (e.message || '') }; }
      })
      .finally(() => {
        assetBusy.delete(id);
        assetActive--;
        pumpAssets();
        if (!assetActive && !assetQ.length && status.state === 'syncing') setIdle();
        scheduleTargetsUpdate();
      });
  }
  if (assetActive && status.state === 'ok') setIdle();
}

function retryAssets() {
  for (const [id, r] of assetRetry) if (r.at <= Date.now()) { assetRetry.delete(id); queueAsset(id, r.job); }
}

// Bring one folder / notebook / page in from the service, merging with whatever is here.
async function applyRemote(item) {
  const kind = item.k, name = kind + '_' + item.id, store = STORES[kind], s = st[name];
  if (s && s.s === item.s) return false; // already in step with this version
  let targetDoc = kind === 'd' ? item.id : null;
  const targetFolder = kind === 'f' ? item.id : null;
  if (kind === 'p' && item.info) {
    try { targetDoc = JSON.parse(item.info).docId || null; } catch {}
  }
  if (targetDoc) { inFlightDocs.add(targetDoc); scheduleTargetsUpdate(); }
  if (targetFolder) { inFlightFolders.add(targetFolder); scheduleTargetsUpdate(); }
  try {
    let R = null;
    try { R = await decode(await getBlob(item), item.gz); } catch (e) { if (e.signin || e.status || e.name === 'TypeError') throw e; }
    if (!R || R.id !== item.id) { st[name] = { lm: -1, s: item.s }; console.warn('Skipped an unreadable record', name); return false; }
    if (kind === 'p' && !targetDoc && R.docId) { targetDoc = R.docId; inFlightDocs.add(targetDoc); scheduleTargetsUpdate(); }
    const L = await db.get(store, item.id);
    const m = L ? await merge(kind, L, R) : R;
    if (m === L) { // ours already contains everything theirs has
      st[name] = { lm: L.modified === R.modified ? L.modified : -1, s: item.s };
      if (L.modified !== R.modified) await pushRecord(kind, L);
      return false;
    }
    // Only store it if the local record did not change while we were downloading; otherwise retry next round.
    if (!await db.putIf(store, m, L ? L.modified : undefined)) return false;
    st[name] = { lm: m === R ? R.modified : -1, s: item.s };
    if (kind === 'd' && docFolderMap) {
      if (m.deleted) docFolderMap.delete(m.id); else docFolderMap.set(m.id, m.folderId || null);
    } else if (kind === 'f' && folderParentMap) {
      if (m.deleted) folderParentMap.delete(m.id); else folderParentMap.set(m.id, m.parentId || null);
    }
    if (m !== R) await pushRecord(kind, m);
    bus.emit('remote-record', { kind, rec: m });
    if (kind === 'p') fetchMissingFiles([m]).catch(() => {});
    return true;
  } finally {
    if (targetDoc) inFlightDocs.delete(targetDoc);
    if (targetFolder) inFlightFolders.delete(targetFolder);
    scheduleTargetsUpdate();
  }
}

async function pool(n, items, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) await fn(items[i++]); };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

// ---------------------------------------------------------------- sync passes
// What changed on the service since last time. Cheap: one small request when nothing did.
// vB47 (owner, 2026-12-17: "signed in on a new browser, no notebooks at all after 20 minutes"): a new device has ~3,900
// records to fetch. They came one by one (~0.8 s each = ~53 min) and the library was redrawn only at the very end.
// Now the whole list is read first (a few calls), folders and notebooks come before pages, 8 at a time, the library
// is redrawn as they arrive, and what has arrived is remembered after each step (a reload carries on, no fresh start).
const PULL_AT_ONCE = 8, PULL_STEP = 48;
let focusFolder = null; // the folder open in the library (vB48)
export const _focusDoc = id => { openDocs.add(id); }; // the check: as if this notebook were open
// What to fetch first: page id -> place for the notebook(s) open in the editor, notebook id -> after them for the rest
// of that notebook and for notebooks in the open folder (and its subfolders).
async function focusOrder() {
  const order = new Map();
  let n = 0;
  for (const id of openDocs) {
    const d = await db.get('docs', id).catch(() => null);
    for (const pid of (d && d.pages) || []) if (!order.has(pid)) order.set(pid, n++);
    order.set(id, 1e6);
  }
  if (focusFolder) {
    const folders = await db.all('folders').catch(() => []);
    const inside = new Set([focusFolder]);
    for (let grew = true; grew;) { grew = false; for (const f of folders) if (f.parentId && inside.has(f.parentId) && !inside.has(f.id)) { inside.add(f.id); grew = true; } }
    for (const d of await db.all('docs').catch(() => [])) if (!d.deleted && inside.has(d.folderId) && !order.has(d.id)) order.set(d.id, 2e6);
  }
  return order;
}
async function pullChanges() {
  let changed = false;
  const list = [];
  let since = cursor;
  for (;;) {
    const j = await (await call('/changes?since=' + since + '&limit=500')).json();
    list.push(...j.items);
    if (j.items.length) since = Math.max(since, ...j.items.map(i => i.s));
    if (!j.more) break;
  }
  const rank = { f: 0, d: 1, p: 2, a: 3 };
  const items = list.sort((x, y) => rank[x.k] - rank[y.k] || x.s - y.s);
  const recs = items.filter(it => it.k !== 'a' && !(st[it.k + '_' + it.id] && st[it.k + '_' + it.id].s === it.s));
  const many = recs.length > 40; // a new device (or a long time away): show progress
  let done = 0, shownAt = Date.now();
  // vB48 (owner: "focus on the notebook or folder open on screen first"): before each step, pages of the notebook
  // open in the editor (in its own page order), then of notebooks in the folder open in the library, jump the queue.
  const docOf = it => { if (it.k !== 'p') return null; try { return JSON.parse(it.info || '{}').docId || null; } catch { return null; } };
  const left = recs.slice();
  while (left.length) {
    let part = [];
    const firstPage = left.findIndex(it => it.k === 'p');
    if (firstPage !== 0) part = left.splice(0, Math.min(PULL_STEP, firstPage < 0 ? left.length : firstPage));
    else {
      const order = await focusOrder();
      if (order.size) {
        const want = left.filter(it => order.has(docOf(it)) || order.has(it.id));
        want.sort((x, y) => (order.get(x.id) ?? order.get(docOf(x)) ?? 1e9) - (order.get(y.id) ?? order.get(docOf(y)) ?? 1e9));
        part = want.slice(0, PULL_STEP);
      }
      if (!part.length) part = left.slice(0, PULL_STEP); // a step is only the open notebook's pages while it has any left
      const took = new Set(part);
      for (let i = left.length - 1; i >= 0; i--) if (took.has(left[i])) left.splice(i, 1);
    }
    // folders before notebooks before pages: a step never mixes a kind with the ones before it still running
    const kinds = [...new Set(part.map(it => it.k))];
    for (const k of kinds) {
      await pool(PULL_AT_ONCE, part.filter(it => it.k === k), async it => { if (await applyRemote(it)) changed = true; done++; if (window.__pullLog && it.k === 'p') window.__pullLog.push(docOf(it)); });
    }
    saveState(); // remembered: after a reload these are not fetched again
    if (many) {
      setStatus('syncing', `Getting your notebooks: ${done} of ${recs.length}...`);
      if (changed && (Date.now() - shownAt > 3000 || part.some(it => it.k !== 'p'))) { shownAt = Date.now(); bus.emit('synced'); }
    }
  }
  let gone = null; // attached files removed on another device
  for (const it of items) {
    if (it.k !== 'a') continue;
    if (it.size < 0) (gone = gone || []).push(it);
    else if (!st['a_' + it.id] || st['a_' + it.id].s !== it.s) queueAsset(it.id, it);
  }
  if (gone) {
    // Keep (and send back) a file a page here still uses; otherwise drop it here as well.
    const used = assetIdsOf((await db.all('pages')).filter(p => !p.deleted));
    for (const it of gone) {
      delete st['a_' + it.id];
      readyAssets.delete(it.id);
      if (used.has(it.id)) queueAsset(it.id, 'up');
      else if (await db.get('assets', it.id)) await db.put('assets', { id: it.id, deleted: true, modified: Date.now() }, true);
    }
  }
  cursor = Math.max(cursor, since);
  health.checked = Date.now();
  await checkJournal();
  saveState();
  return changed;
}

// vB15: friends save what they write in a shared notebook to Cloudflare. A device syncing through Google Drive
// still brings those pages in: at most once a minute, only while the share part may run (NEEDS.share), only pages of
// notebooks this person shares, and with its own place in Cloudflare's list (the main one stays for the way back).
let sharedCursor = null, lastSharedPull = 0;
const SHARED_PULL = 60e3;
async function pullSharedCf(force = false) {
  if (!viaDrive() || !session || !serviceOk('share')) return false;
  if (!force && Date.now() - lastSharedPull < SHARED_PULL) return false;
  const docs = cachedMyShares || new Set((await db.getMeta('my_shares').catch(() => null)) || []);
  const folders = (await db.getMeta('my_shared_folders').catch(() => null)) || [];
  if (!docs.size && !folders.length) return false;
  lastSharedPull = Date.now();
  if (sharedCursor == null) sharedCursor = (await db.getMeta('sharedCursor').catch(() => null)) || cursor;
  let changed = false;
  for (;;) {
    const j = await (await call('/changes?since=' + sharedCursor + '&limit=500')).json();
    for (const it of j.items) {
      if (it.k !== 'p') continue;
      let docId = null;
      try { docId = JSON.parse(it.info || '{}').docId || null; } catch { /* none */ }
      if (docId && await isSharedDoc(docId) && await applyRemote(it)) changed = true;
    }
    if (j.items.length) sharedCursor = Math.max(sharedCursor, ...j.items.map(i => i.s));
    if (!j.more) break;
  }
  await db.setMeta('sharedCursor', sharedCursor);
  return changed;
}
export const _pullSharedCf = pullSharedCf; // the check

// Everything, both directions: bring in what is new there, then send whatever here is not there yet.
// Used at start-up, on demand, and for library changes.
async function fullPass() {
  let changed = viaDrive() ? await drivePull() : await pullChanges();
  if (bridge && !viaDrive()) { try { if (await drivePull()) changed = true; } catch (e) { console.warn('Looking at Google Drive failed', e); } } // vB11
  if (viaDrive() && !(await driveToken().catch(e => { if (e.driveTap) throw e; return null; }))) {
    const e = new Error('Sync through Google Drive needs Google Drive linked on this device (Settings > Storage and limits).');
    e.noDrive = true;
    throw e;
  }
  const guests = new Set(); // friends' notebooks opened through a live link: theirs, never sent into this account
  for (const kind of ['f', 'd', 'p']) {
    const locals = kind === 'p' ? await db.pageList() : await db.all(STORES[kind]); // pages: without their content (vB26)
    if (kind === 'd') for (const d of locals) if (isGuestDoc(d)) {
      guests.add(d.id);
      if (!d.deleted) { // what was written in it goes back to its owner if they allow it (vB15); never stops this pass
        try { await pushGuest(d, null); } catch (e) { console.warn('Writing in a friend\'s notebook did not reach it now', e); }
      }
    }
    await pool(6, locals, async L => { if ((kind === 'd' ? guests.has(L.id) : kind === 'p' && guests.has(L.docId)) || !unsent(kind, L)) return;
      const rec = kind === 'p' ? await db.get('pages', L.id) : L; // the page itself, as it is now
      if (rec && (rec === L || unsent(kind, rec))) await pushRecord(kind, rec);
    });
  }
  const allPages = await db.pageList();
  const guestAssetIds = assetIdsOf(allPages.filter(p => guests.has(p.docId)));
  const ownAssetIds = assetIdsOf(allPages.filter(p => !guests.has(p.docId)));
  const guestOnlyAsset = id => guestAssetIds.has(id) && !ownAssetIds.has(id);
  if (viaDrive()) { // removed files wait for Cloudflare; new ones go to Drive
    for (const id of await db.keys('assets')) if (!guestOnlyAsset(id) && !st['a_' + id] && !dst['a_' + id]) queueAsset(id, 'up');
    if (serviceOk('share')) for (const d of await db.all('docs')) { // friends read shared notebooks from Cloudflare (vB13)
      if (d.deleted || d.trashed || guests.has(d.id) || !(await isSharedDoc(d.id))) continue;
      try { await sendSharedToCf(d.id); } catch (e) { if (!e.quota) console.warn('A shared notebook did not reach Cloudflare now', e); }
    }
    await fetchMissingFiles(await db.pageList());
    await pruneTrashedShares().catch(() => {});
    saveState();
    return changed;
  }
  const dels = (await db.getMeta('assetDels')) || [];
  const gLinked = !!(await driveToken().catch(() => null));
  for (const id of dels) {
    await removeBlob('a', id).catch(() => {});
    if (gLinked) { const f = await driveFind(id).catch(() => null); if (f) await drive('/drive/v3/files/' + f.id, { method: 'DELETE' }).catch(() => {}); }
    delete st['a_' + id];
  }
  if (dels.length) await db.setMeta('assetDels', []);
  // Every file here goes to Drive once it is linked (files older versions put on the sync service move across);
  // files the pages use but this device lacks are fetched.
  const linked = !!(await driveToken().catch(() => null));
  for (const id of await db.keys('assets')) if (!guestOnlyAsset(id) && !assetPlaced(st['a_' + id], linked)) queueAsset(id, 'up');
  if (bridge && linked) { // vB11: pictures on pages changed lately reach the devices on Drive too
    const ids = new Set();
    for (const l of await db.pageList()) if (!l.deleted && (l.modified || 0) > driveSince) {
      const p = await db.get('pages', l.id);
      if (!p || p.deleted) continue;
      if (p.bg) ids.add(p.bg.a);
      for (const it of p.items || []) for (const id of itemFiles(it)) ids.add(id);
    }
    for (const id of ids) if (id && !dst['a_' + id] && !(st['a_' + id] && st['a_' + id].drive)) await bridgeAsset(id);
  }
  await fetchMissingFiles(await db.pageList());
  await pruneTrashedShares().catch(() => {});
  saveState();
  return changed;
}

// Upload what changed in one notebook (the one being written in). only = ids of the pages saved since the last
// push; reading just those back, not the whole notebook, keeps writing smooth in long notebooks.
export async function pushDoc(docId, only) {
  const own = await db.get('docs', docId);
  if (isGuestDoc(own)) return pushGuest(own, only); // a friend's notebook: never into this account, only back to its owner
  inFlightDocs.add(docId);
  scheduleTargetsUpdate();
  try {
    const pages = only
      ? (await Promise.all([...only].map(id => db.get('pages', id)))).filter(p => p && p.docId === docId)
      : await db.byDoc(docId);
    const sharedDrive = viaDrive() && serviceOk('share') && await isSharedDoc(docId);
    const cfAssets = new Set();
    for (const p of pages) {
      if (p.deleted) continue;
      if (p.pdf && !st['a_' + p.pdf.a]) { queueAsset(p.pdf.a, 'up', false, docId); if (sharedDrive) cfAssets.add(p.pdf.a); }
      if (p.bg && !st['a_' + p.bg.a]) { queueAsset(p.bg.a, 'up', false, docId); if (sharedDrive) cfAssets.add(p.bg.a); }
      for (const it of p.items || []) for (const id of itemFiles(it)) if (!st['a_' + id]) {
        queueAsset(id, 'up', false, docId);
        if (sharedDrive && (it.t !== 'vo' || it.sh)) cfAssets.add(id);
      }
    }
    if (cfAssets.size) await pool(6, [...cfAssets], id => assetToCf(id).catch(() => {}));
    for (const p of pages) if (unsent('p', p)) await pushRecord('p', p);
    const doc = await db.get('docs', docId);
    if (doc && unsent('d', doc)) await pushRecord('d', doc);
    saveState();
  } finally {
    inFlightDocs.delete(docId);
    pendingDocs.delete(docId);
    scheduleTargetsUpdate();
  }
}

// ---------------------------------------------------------------- live connection
let ws = null, wsLive = false, wsWait = 2000, wsT = 0, pingT = 0;

function openLive() {
  if (ws || !session || off || !navigator.onLine || !wantLive()) return;
  clearTimeout(wsT);
  const u = session.token.split('.')[0];
  let sock;
  try { sock = makeSocket(server.replace(/^http/, 'ws') + '/ws?u=' + encodeURIComponent(u)); } catch { return; }
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ token: session && session.token }));
  sock.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.hello) { wsLive = true; wsWait = 2000; schedule(); }
    if ((m.s || 0) > cursor && route === 'live') pullSoon(); // on the Drive route the own changes come from Drive
    if (m.live) bus.emit('live-message', m);
  };
  sock.onclose = e => {
    if (ws !== sock) return;
    ws = null;
    wsLive = false;
    if (e.code === 4001) { session = null; db.setMeta('cloud', null).catch(() => {}); setStatus('signin', 'Sync paused. Tap to sign in again.'); return; }
    if (session && !off) wsT = setTimeout(openLive, wsWait = Math.min(wsWait * 2, 60000));
    schedule();
  };
  sock.onerror = () => { /* onclose follows */ };
  clearInterval(pingT);
  pingT = setInterval(() => { if (ws && wsLive && document.visibilityState === 'visible') { try { ws.send('{"ping":1}'); } catch { /* closing */ } } }, 50000);
}

function closeLive() {
  clearTimeout(wsT);
  clearInterval(pingT);
  const s = ws;
  ws = null;
  wsLive = false;
  if (s) { try { s.close(1000, 'bye'); } catch { /* already closed */ } }
}

// Bring in what changed: from Cloudflare, or from Drive while sync goes through it.
const pullAny = () => viaDrive() ? drivePull() : pullChanges();
let lastPull = 0, lastCfAsk = 0;
// Another device changed something: fetch it at once.
function pullSoon() {
  clearTimeout(pullT);
  const wait = 120;
  pullT = setTimeout(() => {
    if (!ready()) return;
    exclusive(async () => {
      lastPull = Date.now();
      try { if (await pullAny()) bus.emit('synced'); if (writeSeq === pushedSeq) syncFailCount = 0; setIdle(); } catch (e) { fail(e, false); }
    });
  }, wait);
}

// ---------------------------------------------------------------- scheduling
const ready = () => !!session && !off && navigator.onLine && route !== 'paused';
let syncFailCount = 0;

function fail(e, interactive) {
  syncFailCount++;
  inFlightDocs.clear();
  inFlightFolders.clear();
  pendingDocs.clear();
  pendingFolders.clear();
  if (!e.signin && e.name !== 'TypeError' && navigator.onLine) health.err = { t: Date.now(), msg: e.message };
  if (e.signin) { setStatus('signin', 'Sync paused. Tap to sign in again.'); return; }
  if (e.driveTap) { setStatus('drivetap', DRIVE_TAP); return; }
  // Cloudflare refused (its limit is used up): the same work goes through Google Drive at once. Failing three times
  // in a row with a server error (it was reached but did not work): Drive too, and Cloudflare is asked again in
  // 5 minutes. No answer at all is not counted: that is usually this device's own internet, not Cloudflare.
  if (e.quota && viaDrive()) { setIdle(); return; } // applyRoute (markCfOut) already started the same work through Drive
  if (!viaDrive() && !e.quota && !e.noDrive && navigator.onLine && e.status >= 500 && syncFailCount >= 3) {
    markCfOut('down');
    if (viaDrive()) { setIdle(); return; }
  }
  // vB11: Cloudflare blocking every call (daily requests used up) answers with its own page, which the browser cannot
  // read: it looks like "no internet". If Google answers, it is Cloudflare: Drive for 5 minutes, then asked again.
  if (e.name === 'TypeError' && navigator.onLine && !viaDrive() && syncFailCount >= 2) {
    googleAnswers().then(ok => { if (ok && !viaDrive() && !cfOutNow()) markCfOut('down'); });
  }
  if (e.name === 'TypeError' || !navigator.onLine) { // the request never reached the service
    setStatus('error', 'Offline. Changes are saved here and will sync when you are back online.');
    return;
  }
  console.error('Sync problem:', e.name, e.message, e);
  setStatus('error', 'Sync problem: ' + e.message);
  if (interactive) toast('Sync problem: ' + e.message, 5000);
}

function run(fn, interactive) {
  return exclusive(async () => {
    try {
      setStatus('syncing', 'Syncing...');
      const changed = await fn();
      syncFailCount = 0; // sending worked (a check for changes alone does not reset it: 3 failed saves must add up)
      db.setMeta('lastSync', Date.now()).catch(() => {});
      if (!assetActive && !assetQ.length) {
        pendingDocs.clear();
        pendingFolders.clear();
      }
      setIdle();
      scheduleTargetsUpdate();
      if (changed) bus.emit('synced');
      return true;
    } catch (e) {
      fail(e, interactive);
      return false;
    }
  });
}

function schedule() {
  clearTimeout(loopT);
  const cfBase = wsLive ? POLL_LIVE : openDocs.size ? POLL_NOLIVE : POLL_IDLE;
  const base = route === 'drive' ? DRIVE_PULL : bridge ? Math.min(DRIVE_PULL, cfBase) : cfBase; // vB11: Drive every 5 s too
  const delay = syncFailCount > 0 ? Math.min(Math.max(60000, base), base * Math.pow(1.8, Math.min(syncFailCount, 4))) : base;
  loopT = setTimeout(tick, delay);
}

async function tick() {
  applyRoute(false); // a choice that ran out at the day's end, a new day, Cloudflare to be asked again
  if (ready() && document.visibilityState === 'visible') {
    if (!ws) openLive();
    await exclusive(async () => {
      lastPull = Date.now();
      try {
        // vB11: while bridging, Drive every round, Cloudflare only as often as without it (its limits are the point)
        const cfDue = viaDrive() || !bridge || Date.now() - lastCfAsk >= (wsLive ? POLL_LIVE : openDocs.size ? POLL_NOLIVE : POLL_IDLE) - 50;
        let changed = cfDue ? await pullAny() : false;
        if (cfDue && !viaDrive()) lastCfAsk = Date.now();
        if (viaDrive()) { try { if (await pullSharedCf()) changed = true; } catch (e) { if (!e.quota) console.warn('Writing by friends did not come in from Cloudflare now', e); } }
        if (bridge && !viaDrive()) { try { if (await drivePull()) changed = true; } catch (e) { console.warn('Looking at Google Drive failed', e); } }
        if (changed) bus.emit('synced');
        if (writeSeq === pushedSeq) syncFailCount = 0;
        setIdle();
      } catch (e) { fail(e, false); }
    });
    retryAssets();
    if (bridgeMiss && bridge) { bridgeMiss = false; savedPages = null; await fullRun(false); } // something did not reach Drive
    // Something saved earlier has not gone out yet (and is not already waiting for its minute).
    if (writeSeq !== pushedSeq && !(pushAt > Date.now())) await pushNow();
    driveLook();
  } else if (session && !off && !navigator.onLine) {
    setStatus('error', 'Offline. Changes are saved here and will sync when you are back online.');
  }
  schedule();
}

// Local saves are counted; a push only counts as done if it finished with nothing newer waiting.
// Anything that could not be sent (offline, signed out) is retried by the loop.
let writeSeq = 0, pushedSeq = 0;
// Pages saved here since the last push. null = not known (just started, or a push failed): check every page.
let savedPages = null;
// Folders saved here since the last push. While a notebook is open only it is pushed, so a folder change (a colour, a
// folder made from the editor) waited until it closed; these go up with it now.
const savedFolders = new Set();
// vB15: notebooks saved while others are open (a rename from a split screen, handwriting search, a page moved to
// another notebook) go up with them: before, only the open ones were sent and the rest counted as sent.
const savedDocs = new Set();

function pushNow() {
  let ids = [], seq = 0, only = null, folders = [];
  return run(async () => {
    // Taken when it runs, not when it was asked for: a push waiting behind one that failed then sees savedPages = null
    // (check every page) instead of only the pages saved meanwhile.
    ids = [...openDocs]; seq = writeSeq; only = savedPages; folders = [...savedFolders];
    const others = [...savedDocs].filter(id => !openDocs.has(id));
    savedPages = new Set();
    savedFolders.clear();
    savedDocs.clear();
    if (ids.length) ids.push(...others);
    if (!ids.length) return fullPass();
    for (const id of folders) {
      const f = await db.get('folders', id);
      if (f && unsent('f', f)) await pushRecord('f', f);
    }
    for (const id of ids) await pushDoc(id, only);
    return false;
  }, false)
    .then(ok => {
      if (ok) pushedSeq = Math.max(pushedSeq, seq);
      else { savedPages = null; for (const id of folders) savedFolders.add(id); for (const id of ids) savedDocs.add(id); }
    });
}

// A full pass also sends everything saved before it started, so those saves no longer count as waiting.
function fullRun(interactive) {
  const seq = writeSeq;
  return run(fullPass, interactive).then(ok => { if (ok) pushedSeq = Math.max(pushedSeq, seq); return ok; });
}

// Real time: a moment after the last save. Drive: 2 s after the last save, at most 10 s after the first one not yet
// sent (steady writing still goes out every 10 s). 0 = now (leaving the app).
let pushAt = 0, firstUnsent = 0;
function pushSoon(delay) {
  if (delay == null) delay = route === 'drive' ? DRIVE_PUSH : PUSH_MS;
  if (route === 'drive' && delay > 0) { // a moment after the last save, but at least every 10 s while writing goes on
    if (!firstUnsent) firstUnsent = Date.now();
    delay = Math.max(0, Math.min(delay, firstUnsent + DRIVE_PUSH_MAX - Date.now()));
  }
  clearTimeout(pushT);
  pushAt = Date.now() + delay;
  pushT = setTimeout(() => { pushAt = 0; firstUnsent = 0; if (ready()) pushNow(); }, delay);
}

// interactive = started by a tap, so a Google sign-in window may be opened.
export async function syncNow(interactive = false) {
  if (off) { if (interactive) openSettings(); return; }
  applyRoute(false);
  if (route === 'paused') { if (interactive) openSettings(); return; }
  if (!navigator.onLine) { setStatus('error', 'Offline. Changes are saved here and will sync when you are back online.'); return; }
  if (!session) {
    if (!interactive) return;
    try { await signIn(); } catch (e) { fail(e, true); return; }
  }
  if (interactive && directNeed) { // vB11: the pass straight from Google (opened at once: iPad allows it only now)
    try { await driveDirect(); toast('Google Drive connected directly for about an hour.'); } catch (e) { toast(e.message, 6000); return; }
  }
  const ok = await fullRun(interactive);
  if (interactive && ready() && serviceOk('view')) {
    fetchSharedWithMe(true).then(() => bus.emit('synced')).catch(() => {});
  }
  if (ok && interactive) toast('Synced');
  openLive();
  schedule();
}

let wired = false;
export async function initSync() {
  const cfg = (await db.getMeta('sync')) || {};
  off = !!cfg.off;
  server = (await db.getMeta('cloudServer')) || SERVER; // a test server can be set here
  gTok = null; driveOn = null; visibleOk = null; visFolder = null; // ask Google afresh (a new link may have added permissions)
  session = (await db.getMeta('cloud')) || null;
  st = (await db.getMeta('cloudState')) || {};
  cursor = (await db.getMeta('cloudCursor')) || 0;
  dst = (await db.getMeta('driveState')) || {};
  dcur = (await db.getMeta('driveCursor')) || 0;
  driveSeal = (await db.getMeta('driveSeal')) || null;
  await healJournal(); // vB55
  if (cfOut && cfOut.why === 'down') cfOut = null; // a fresh start asks Cloudflare again
  route = routeFor();
  if (route === 'drive') driveSince = Date.now() - SEED;

  if (!wired) {
    wired = true;
    bus.on('db-write', w => {                                                     // something was saved locally
      writeSeq++;
      if (w && w.s === 'assets') for (const id of w.ids || []) readyAssets.delete(id);
      if (w && w.s === 'docs') {
        if (docFolderMap) for (const id of w.ids || []) staleDocMeta.add(id);
        for (const id of w.ids || []) {
          db.get('docs', id).then(async d => {
            if (d && (d.deleted || d.trashed) && await isSharedDoc(id)) stopLiveShare(id).catch(() => {});
          }).catch(() => {});
        }
      }
      if (w && w.s === 'folders') {
        if (folderParentMap) for (const id of w.ids || []) staleFolderMeta.add(id);
        for (const id of w.ids || []) {
          db.get('folders', id).then(f => {
            if (f && (f.deleted || f.trashed)) pruneTrashedShares().catch(() => {});
          }).catch(() => {});
        }
      }
      if (savedPages && w && w.s === 'pages') for (const id of w.ids) savedPages.add(id);
      if (w && w.s === 'folders') for (const id of w.ids || []) savedFolders.add(id);
      if (w && Array.isArray(w.docIds)) for (const id of w.docIds) savedDocs.add(id);
      if (session && !off) {
        if (w && Array.isArray(w.docIds)) for (const id of w.docIds) pendingDocs.add(id);
        if (w && Array.isArray(w.folderIds)) for (const id of w.folderIds) pendingFolders.add(id);
        pushSoon();
      }
    });
    bus.on('editor-open', async (id, pages) => {
      openDocs.add(id);
      isSharedDoc(id).then(y => { if (y && openDocs.has(id)) { liveShared.add(id); syncLiveSocket(); } }).catch(() => {});
      try {
        const docPages = Array.isArray(pages) ? pages : await db.byDoc(id);
        await fetchMissingFiles(docPages, true); // Prioritize open notebook/PDF assets
      } catch {}
      if (ready()) { run(pullAny, false); }
      schedule();
    });
    bus.on('editor-close', id => { openDocs.delete(id); if (liveShared.delete(id)) syncLiveSocket(); schedule(); annSoon(); sweepSoon(); }); // annotated PDF in Drive, soon after
    sweepSoon(); // links of deleted voice notes end
    bus.on('folder-open', async folderId => {
      focusFolder = folderId || null; // vB48: its notebooks' pages are fetched first
      try {
        const docs = new Set((await db.all('docs')).filter(d => !d.deleted && !d.trashed && (folderId ? d.folderId === folderId : true)).map(d => d.id));
        await fetchMissingFiles((await db.pageList()).filter(p => docs.has(p.docId)), true); // Prioritize open folder's notebooks
      } catch {}
    });
    window.addEventListener('online', () => { if (ready()) { fullRun(false); openLive(); } });
    setTimeout(() => autoBackup(), 8000);          // weekly snapshot, if one is due
    setInterval(() => autoBackup(), 3600e3);
    // Cloudflare's free limits: checked soon after opening, then every 15 minutes while on screen (one small
    // request each, no database; the service asks Cloudflare at most every 5 minutes for everyone together). Auto
    // sync speed follows it.
    const meterNow = () => { if (session && !off && document.visibilityState === 'visible') readMeter().catch(() => {}); };
    setTimeout(meterNow, 10000);
    setInterval(meterNow, 900e3);
    // Annotated PDFs in Google Drive: a minute after opening, then every 20 minutes (only changed notebooks).
    setTimeout(() => annSoon(0), 60000);
    setInterval(() => annSoon(0), ANN_EVERY);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') pushSoon(0);                       // leaving: upload right away
      else { applyRoute(false); if (ready()) { openLive(); run(pullAny, false); schedule(); } }
    });
  }

  closeLive();
  if (off) { setStatus('off', 'Sync is turned off on this device'); clearTimeout(loopT); return; }
  if (!session) { setStatus('signin', 'Tap to sign in with Google once and start live sync.'); clearTimeout(loopT); return; }
  if (route === 'paused') { setStatus('paused', routeText(syncRoute())); schedule(); return; }
  fullRun(false);
  openLive();
  syncUserSettings().catch(() => {});
  schedule();
}

export async function syncUserSettings() {
  if (!serviceOk('view')) return;
  try {
    const res = await http(server + '/settings', {
      headers: { Authorization: 'Bearer ' + session.token }
    });
    if (res.ok) {
      const data = await res.json();
      const localKey = localStorage.getItem('inkleaf.geminiKey') || '';
      if (!localKey && data.geminiKey) {
        localStorage.setItem('inkleaf.geminiKey', data.geminiKey);
      } else if (localKey && localKey !== data.geminiKey) {
        pushUserSettings({ geminiKey: localKey });
      }
      // The model choice is sent up the moment it is changed in Settings, so the server holds the latest one and wins
      // ('auto' included). This device's choice goes up only when the server has none; if each device pushed its own,
      // a choice made on one device would be undone by the next device that syncs.
      const localModel = localStorage.getItem('inkleaf.geminiModel') || 'auto';
      if (data.geminiModel) {
        if (data.geminiModel !== localModel) setHwModel(data.geminiModel);
      } else if (localModel !== 'auto') {
        pushUserSettings({ geminiModel: localModel });
      }
    }
  } catch {}
}

export async function pushUserSettings({ geminiKey, geminiModel }) {
  if (!session || off) return;
  try {
    await http(server + '/settings', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + session.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ geminiKey, geminiModel })
    });
  } catch {}
}

// ---------------------------------------------------------------- backup files
export async function exportBackup() {
  const b = busy('Building backup...');
  try {
    const [folders, allDocs, allPages, allAssets] = await Promise.all(['folders', 'docs', 'pages', 'assets'].map(s => db.all(s)));
    const guestIds = new Set(allDocs.filter(isGuestDoc).map(d => d.id));
    const docs = allDocs.filter(d => !guestIds.has(d.id));
    const pages = allPages.filter(p => !guestIds.has(p.docId));
    const guestOnlyAssets = assetIdsOf(allPages.filter(p => guestIds.has(p.docId)));
    const ownAssets = assetIdsOf(pages);
    const assets = allAssets.filter(a => !guestOnlyAssets.has(a.id) || ownAssets.has(a.id));
    const data = {
      app: 'inkleaf', version: 1, exported: Date.now(), folders, docs, pages,
      assets: assets.map(a => (a.data ? { ...a, data: bufToB64(a.data) } : a))
    };
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    downloadBlob(new Blob([JSON.stringify(data)], { type: 'application/json' }), `inkleaf-backup-${stamp}.inkleaf`);
  } catch (e) {
    console.error(e);
    toast('Backup failed: ' + e.message);
  } finally {
    b.done();
  }
}

// Files made to be sent to someone go without the "Only me" voice notes (vB30). The backup file keeps everything.
function forSending(pages) {
  let left = 0;
  const out = pages.map(p => {
    const items = (p.items || []).filter(it => it.t !== 'vo' || it.sh);
    left += (p.items || []).length - items.length;
    return items.length === (p.items || []).length ? p : { ...p, items };
  });
  if (left) toast(left === 1 ? 'One "Only me" voice note is not in the copy.' : `${left} "Only me" voice notes are not in the copy.`, 4000);
  return out;
}
// One notebook as a file, to send to someone (they open it with "Open a notebook file").
export async function notebookFile(docId) {
  const doc = await db.get('docs', docId);
  const pages = forSending((await db.byDoc(docId)).filter(p => !p.deleted && !p.trashed));
  const ids = assetIdsOf(pages);
  const assets = [];
  for (const id of ids) {
    const a = await db.get('assets', id);
    if (a && a.data) assets.push({ ...a, data: bufToB64(a.data) });
  }
  const { thumb, fav, tags, trashed, ...rest } = doc; // personal marks stay with the sender
  const data = { app: 'inkleaf', version: 1, kind: 'notebook', exported: Date.now(), folders: [], docs: [{ ...rest, folderId: null }], pages, assets };
  const name = (doc.title || 'notebook').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'notebook';
  return new File([JSON.stringify(data)], name + '.inkleaf', { type: 'application/octet-stream' });
}

export async function getLiveShare(docId) {
  if (!session || !navigator.onLine) return { shared: false };
  try {
    const r = await call('/share/' + encodeURIComponent(docId));
    return r.ok ? await r.json() : { shared: false };
  } catch { return { shared: false }; }
}

export async function startLiveShare(docId, canWrite = false, allowedEmails = '', extra = {}) {
  if (!session) throw new Error('Sign in to sync before sharing a live link');
  await pushDoc(docId).catch(() => {});
  const r = await call('/share/' + encodeURIComponent(docId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      canWrite: !!canWrite,
      allowedEmails: String(allowedEmails || '').trim(),
      title: extra.title || '',
      cover: extra.cover || '',
      kind: extra.kind || 'd',
      folderId: extra.folderId || '',
      folderName: extra.folderName || ''
    })
  });
  if (!r.ok) throw new Error('Could not create live share');
  const res = await r.json();
  try {
    const cur = new Set((await db.getMeta('my_shares')) || []);
    cur.add(docId);
    await db.setMeta('my_shares', [...cur]);
    if (cachedMyShares) cachedMyShares.add(docId);
    const d = await db.get('docs', docId);
    if (d) { d.shared = true; await db.put('docs', d); }
  } catch {}
  await sendSharedToCf(docId).catch(e => console.warn('The shared notebook did not fully reach Cloudflare now; tried again at the next sync', e));
  return res;
}

export async function setLiveSharePerm(docId, canWrite, allowedEmails, extra = {}) {
  const payload = { canWrite: !!canWrite };
  if (allowedEmails !== undefined) payload.allowedEmails = String(allowedEmails || '').trim();
  if (extra.title) payload.title = extra.title;
  if (extra.cover) payload.cover = extra.cover;
  if (extra.kind) payload.kind = extra.kind;
  if (extra.folderId) payload.folderId = extra.folderId;
  if (extra.folderName) payload.folderName = extra.folderName;
  const r = await call('/share/' + encodeURIComponent(docId) + '/permission', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (r.ok) sendSharedToCf(docId).catch(() => {}); // people added: the notebook must be complete on Cloudflare (vB13)
  return r.ok;
}

let lastSharedFetch = 0, lastMySharesFetch = 0;
let cachedSharedItems = null, cachedMyShares = null;

// vB15 (owner: "Remove from Shared" should stay removed): removed links are kept here and told to the server, which
// leaves them out on every device of this person; the list here also leaves them out if the server was not reached.
const hiddenShares = async () => new Set((await db.getMeta('shared_hidden').catch(() => null)) || []);
export async function hideShared(shareIds) {
  const hid = await hiddenShares();
  for (const id of shareIds) hid.add(id);
  await db.setMeta('shared_hidden', [...hid]);
  if (cachedSharedItems) cachedSharedItems = cachedSharedItems.filter(x => !hid.has(x.shareId));
  const kept = (await db.getMeta('shared_items').catch(() => null)) || [];
  await db.setMeta('shared_items', kept.filter(x => !hid.has(x.shareId)));
  for (const id of shareIds) await dropLiveCopy(id).catch(() => {});
  if (session && navigator.onLine) await tellHidden(shareIds).catch(() => {});
}
const tellHidden = async ids => (await call('/shared-with-me/hide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shareIds: ids }) })).ok;

export async function fetchSharedWithMe(force = false) {
  const hid = await hiddenShares();
  const kept = async () => { try { return ((await db.getMeta('shared_items')) || []).filter(x => !hid.has(x.shareId)); } catch { return []; } };
  if (!session) return kept();
  const now = Date.now();
  if (!force && now - lastSharedFetch < 30000 && cachedSharedItems) {
    return cachedSharedItems;
  }
  if ((!navigator.onLine && !force) || !serviceOk('view')) return kept(); // stopped by the limits it uses (NEEDS.view)
  try {
    const r = await call('/shared-with-me');
    if (r.ok) {
      const data = await r.json();
      const all = Array.isArray(data.shares) ? data.shares : [];
      const shares = all.filter(x => !hid.has(x.shareId));
      if (shares.length < all.length) tellHidden([...new Set(all.filter(x => hid.has(x.shareId)).map(x => x.shareId))]).catch(() => {}); // the server missed it
      lastSharedFetch = now;
      cachedSharedItems = shares;
      await db.setMeta('shared_items', shares);
      return shares;
    }
  } catch (e) {
    console.warn('Failed to fetch shared with me:', e);
  }
  return kept();
}

export async function fetchMyShares(force = false) {
  if (!session) {
    try { return new Set((await db.getMeta('my_shares')) || []); } catch { return new Set(); }
  }
  const now = Date.now();
  if (!force && now - lastMySharesFetch < 30000 && cachedMyShares) {
    return cachedMyShares;
  }
  if ((!navigator.onLine && !force) || !serviceOk('view')) {
    try { return new Set((await db.getMeta('my_shares')) || []); } catch { return new Set(); }
  }
  try {
    const r = await call('/shares');
    if (r.ok) {
      const data = await r.json();
      const list = Array.isArray(data.shares) ? data.shares.map(s => s.docId) : [];
      lastMySharesFetch = now;
      cachedMyShares = new Set(list);
      await db.setMeta('my_shares', list);
      return cachedMyShares;
    }
  } catch (e) {}
  try { return new Set((await db.getMeta('my_shares')) || []); } catch { return new Set(); }
}

export async function stopLiveShare(docId) {
  const r = await call('/share/' + encodeURIComponent(docId), { method: 'DELETE' });
  try {
    const cur = new Set((await db.getMeta('my_shares')) || []);
    cur.delete(docId);
    await db.setMeta('my_shares', [...cur]);
    if (cachedMyShares) cachedMyShares.delete(docId);
    const d = await db.get('docs', docId);
    if (d) { d.shared = false; await db.put('docs', d); }
  } catch {}
  return r.ok;
}

async function pruneTrashedShares() {
  if (!session || !navigator.onLine || !serviceOk('share')) return;
  const shares = await fetchMyShares().catch(() => null);
  if (!shares || !shares.size) return;
  const [docs, folders] = await Promise.all([db.all('docs'), db.all('folders')]);
  const docMap = new Map(docs.map(d => [d.id, d]));
  const goneFolders = new Set(folders.filter(f => f.deleted || f.trashed).map(f => f.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const f of folders) if (f.parentId && goneFolders.has(f.parentId) && !goneFolders.has(f.id)) { goneFolders.add(f.id); grew = true; }
  }
  for (const docId of shares) {
    const d = docMap.get(docId);
    if (d ? (d.deleted || d.trashed || (d.folderId && goneFolders.has(d.folderId))) : cursor > 0) {
      await stopLiveShare(docId).catch(() => {});
    }
  }
}

// Each stroke to the other devices (and friends with a live link) as it is written: only in real time.
export function sendLiveDelta(docId, pageId, delta) {
  if (ws && ws.readyState === WebSocket.OPEN && (route === 'live' || (route === 'drive' && liveShared.has(docId) && serviceOk('share')))) {
    try {
      ws.send(JSON.stringify({ live: true, docId, pageId, delta }));
    } catch {}
  }
}

const cursorId = uid();
let lastCursorSent = 0;
export function sendLiveCursor(docId, pageId, x, y, isGuest = false) {
  const now = performance.now();
  if (now - lastCursorSent < 120) return;
  const sock = isGuest ? guestWs : ws;
  if (!sock || sock.readyState !== WebSocket.OPEN) return;
  if (!isGuest && !liveShared.has(docId)) return;
  lastCursorSent = now;
  try {
    sock.send(JSON.stringify({ live: true, type: 'cursor', docId: isGuest ? wireId(docId) : docId, pageId, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, cid: cursorId }));
  } catch {}
}

function joinBuffers(bufs) {
  if (bufs.length === 1) return bufs[0];
  const out = new Uint8Array(bufs.reduce((t, b) => t + b.length, 0));
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

// A notebook opened through someone else's live link (doc.liveShare = "<owner's account>_<secret>"): theirs, so never
// sent into this account and not shown in this library. The owner opening their OWN link is not a guest: that notebook
// stays theirs and keeps syncing (v110 review: it was marked and then never sent again from that device).
const mySub = () => (session && session.token ? String(session.token).split('.')[0] : '');
export function isGuestDoc(d) {
  if (!d || !d.liveShare) return false;
  const me = mySub();
  return !!me && String(d.liveShare).split('_')[0] !== me; // signed out: nothing is sent anyway, keep showing it
}

// A friend's notebook opened through a live link (vB13, owner 2026-12-05: "everytime load it fresh and shows connecting
// to live notebook"). Before, every open downloaded every page again, one after another, and showed nothing until the
// last one: slow, impossible offline, and a request per page from Cloudflare's daily limits. Now:
// - the copy kept on this device opens at once (liveLocal), even offline;
// - only what Cloudflare changed since the last look is fetched (each record's number `s`, remembered per link in
//   meta "live_<shareId>"), 6 pages at a time; pages the owner removed go away here too;
// - the first open shows the notebook once its first pages are in (onFirst), the rest arrive behind it;
// - a link the owner stopped, or one this account was taken off, removes the copy here (error .gone).
const liveKey = shareId => 'live_' + shareId;

// vB55 (owner, 2026-12-31: "a friend shared their journal to me, and my own journal is now deleted"): everybody's
// journal has the id 'journal', so a friend's journal was written over the person's own, whose pages were then marked
// deleted as "removed by the owner"; sync carried the overwritten record to the other devices. Now a friend's notebook
// whose id is taken here is kept under an id of its own. seen.docId = the id here, seen.rid = the owner's id for it.
const liveJournalId = shareId => 'journal_' + shareId;
async function localIdFor(shareId, rid) {
  if (rid === 'journal') return liveJournalId(shareId);
  const cur = await db.get('docs', rid);
  return cur && !cur.liveShare ? rid + '_' + shareId : rid;
}
const ridOf = seen => (seen && (seen.rid || seen.docId)) || '';

// Puts right a journal that was overwritten before vB55: the friend's pages move to their own notebook, the person's own
// pages come back (their writing was kept, only marked deleted; pages emptied by "Remove from Shared" are fetched
// again), and the journal is the person's own again. Looks once per device, and whenever the journal carries a
// friend's link (a device still on an older version can send that again).
let healing = null;
export const _journalSeen = seenOf; // the check
export const healJournal = () => healing || (healing = healNow()
  .catch(e => { console.warn('The journal could not be checked now', e); return false; }).finally(() => { healing = null; }));
async function healNow() {
  if (!session) return false;
  const d = await db.get('docs', 'journal'), guest = isGuestDoc(d);
  if (!guest && await db.getMeta('journalFixed')) return false;
  const theirs = new Set();
  for (const k of await db.keys('meta')) {
    if (!String(k).startsWith('live_')) continue;
    const shareId = String(k).slice(5), seen = await seenOf(shareId);
    if (!seen || seen.docId !== 'journal') continue;
    const to = liveJournalId(shareId), ids = Object.keys(seen.p || {});
    for (const id of ids) {
      theirs.add(id);
      const p = await db.get('pages', id);
      if (p && p.docId === 'journal') await db.put('pages', { ...p, docId: to }, true);
    }
    if (guest && !d.deleted && d.liveShare === shareId) {
      await db.put('docs', { ...d, id: to, pages: (d.pages || []).filter(id => theirs.has(id)) }, true);
      seen.docId = to; seen.rid = 'journal';
    } else liveSeen.set(shareId, null); // fetched afresh when it is opened
    await keepSeen(shareId);
  }
  const recs = await db.byDoc('journal'), byId = new Map(recs.map(p => [p.id, p]));
  const known = id => !!(st['p_' + id] || dst['p_' + id]); // has been in this account: so not a friend's page
  const back = [], again = [];
  for (const p of recs) {
    // A page the person deleted themselves keeps no template (erasePage, deleteDoc); one marked by the fault does.
    if (!p.deleted || !('template' in p) || !known(p.id)) continue;
    if ((p.items || []).length) { const r = { ...p }; delete r.deleted; back.push(r); } else again.push({ ...p, modified: 1 }); // older than any real copy
  }
  if (!guest && !back.length && !again.length) { await db.setMeta('journalFixed', true); return false; }
  let base = guest || !d || d.deleted ? null : d;
  if (!base) { // its folder, colour and name: from the newest snapshot on this device
    for (const b of ((await db.getMeta('autobk')) || []).slice().reverse()) {
      let o = null;
      try { o = JSON.parse(await db.getMeta('autobk:' + b.t)); } catch { /* the next one */ }
      base = ((o && o.docs) || []).find(x => x.id === 'journal' && !x.liveShare && !x.deleted) || null;
      if (base) break;
    }
  }
  const list = ((d && d.pages) || []).filter(id => !theirs.has(id) && (byId.has(id) || known(id))).map(id => byId.get(id) || { id });
  const has = new Set(list.map(p => p.id)), returned = new Set([...back, ...again].map(p => p.id));
  const add = recs.filter(p => !has.has(p.id) && !p.trashed && (returned.has(p.id) || (!p.deleted && (p.items || []).length)));
  for (const p of add.sort((a, b) => String(a.day || '').localeCompare(String(b.day || '')))) list.splice(p.day ? dayIndex(list, p.day) : list.length, 0, p);
  const doc = { ...newJournal(), ...(base || {}), id: 'journal', journal: true, pages: list.map(p => p.id), modified: Date.now() };
  for (const k of ['liveShare', 'canWrite', 'shared', 'trashed', 'deleted', 'rd']) delete doc[k];
  if (((await db.getMeta('my_shares')) || []).includes('journal')) doc.shared = true;
  if (again.length) { // the next look at Cloudflare (and Drive) fetches these again
    for (const p of again) { delete st['p_' + p.id]; delete dst['p_' + p.id]; }
    cursor = 0; dcur = 0;
    saveDriveState();
  }
  saveState();
  await db.putMany('pages', [...back, ...again], true);
  await db.put('docs', doc);
  await db.setMeta('journalFixed', true);
  bus.emit('remote-record', { kind: 'd', rec: doc });
  bus.emit('synced');
  return true;
}
// After taking in changes: an older version on another device may have sent the overwritten journal again.
const checkJournal = async () => { if (isGuestDoc(await db.get('docs', 'journal'))) await healJournal(); };
// seen = { docId, canWrite, d, p: {pageId: s}, m: {pageId: modified} }: m (vB15) is the page's `modified` when it last
// matched Cloudflare's copy (fetched or sent); a page whose `modified` differs holds writing not sent yet.
// One object per link in memory, so fetching and sending never overwrite each other's numbers.
const liveSeen = new Map();
async function seenOf(shareId) {
  if (!liveSeen.has(shareId)) liveSeen.set(shareId, (await db.getMeta(liveKey(shareId)).catch(() => null)) || null);
  return liveSeen.get(shareId);
}
const keepSeen = shareId => db.setMeta(liveKey(shareId), liveSeen.get(shareId) || null);
const liveAuth = () => (session && session.token ? { Authorization: 'Bearer ' + session.token } : {});
const liveUrl = (shareId, rest) => (server || SERVER) + '/live/' + encodeURIComponent(shareId) + rest;
// One record of a shared notebook, every piece. page: for a file, the page that uses it (the server checks it, vB15).
async function liveBlob(shareId, k, id, page) {
  const at = n => liveUrl(shareId, '/blob/' + k + '/' + encodeURIComponent(id) + '/' + n + (page ? '?page=' + encodeURIComponent(page) : ''));
  const getPart = async n => {
    for (let t = 0; ; t++) {
      try {
        const r = await http(at(n), { headers: liveAuth() });
        if (r.ok || (r.status >= 400 && r.status < 500) || t >= 2) return r;
      } catch (e) { if (t >= 2) throw e; }
      await new Promise(r => setTimeout(r, 400 * (t + 1)));
    }
  };
  const first = await getPart(0);
  if (!first.ok) throw Object.assign(new Error('Could not load ' + k + '/' + id), { status: first.status });
  const parts = Number(first.headers.get('X-Parts') || '1');
  const bufs = [new Uint8Array(await first.arrayBuffer())];
  for (let n = 1; n < parts; n++) {
    const r = await getPart(n);
    if (!r.ok) throw new Error('Part ' + n + ' missing');
    bufs.push(new Uint8Array(await r.arrayBuffer()));
  }
  let info = {};
  try { info = JSON.parse(decodeURIComponent(first.headers.get('X-Info') || '') || '{}'); } catch { /* none */ }
  return { bytes: joinBuffers(bufs), gz: first.headers.get('X-Gz') === '1', s: Number(first.headers.get('X-Seq') || 0) || null, info };
}

export async function liveLocal(shareId) {
  await healJournal();
  const seen = await seenOf(shareId);
  if (!seen || !seen.docId || seen.docId === 'journal') return null;
  const doc = await db.get('docs', seen.docId);
  if (!doc || doc.deleted || doc.liveShare !== shareId) return null;
  if (!(await loadPages(doc)).length) return null;
  return { doc, canWrite: !!seen.canWrite };
}
// The copy of a link that has ended: gone from this device (only ever a friend's notebook, never the person's own).
export async function dropLiveCopy(shareId) {
  await healJournal();
  const seen = await seenOf(shareId);
  const doc = seen && seen.docId && seen.docId !== 'journal' ? await db.get('docs', seen.docId) : null; // 'journal': the person's own pages are there too
  if (doc && doc.liveShare === shareId) {
    for (const p of await db.byDoc(doc.id)) await db.put('pages', { ...p, deleted: true, items: [], dels: {} }, true);
    await db.put('docs', { ...doc, deleted: true }, true);
  }
  liveSeen.delete(shareId);
  await db.setMeta(liveKey(shareId), null);
}

export async function fetchLiveDoc(shareId, { onProgress = null, onFirst = null, firstPages = 3 } = {}) {
  const r = await http(liveUrl(shareId, '/doc'), { headers: liveAuth() });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    if (err.error === 'signin-required') throw new Error('SIGNIN_REQUIRED:' + (err.message || 'Please sign in with Google to view this private notebook.'));
    if (err.error === 'forbidden') throw Object.assign(new Error('FORBIDDEN:' + (err.message || 'Access denied: You do not have permission to view this notebook.')), { gone: true });
    if (err.error === 'doc-missing') throw Object.assign(new Error('Notebook is still syncing from the owner. Please try again in a moment.'), { missing: true });
    if (err.error === 'invalid-share') throw Object.assign(new Error('The owner stopped sharing this notebook.'), { gone: true });
    throw new Error('Live share not found or expired');
  }
  const j = await r.json();

  const fetchBlob = (k, id, page) => liveBlob(shareId, k, id, page);

  const mine = !!mySub() && String(shareId).split('_')[0] === mySub();
  if (mine) { // the person's own notebook: keep this device's copy (it may hold writing not yet sent), open it as theirs
    const own = await db.get('docs', j.docId);
    if (own && !own.deleted) return { doc: own, canWrite: true, own: true };
  }

  await healJournal();
  let seen = await seenOf(shareId);
  const rid = j.docId, lid = mine ? rid : seen && ridOf(seen) === rid && seen.docId !== 'journal' ? seen.docId : await localIdFor(shareId, rid); // the owner's id, the id here
  if (!seen || seen.docId !== lid) { seen = { docId: lid, rid, d: 0, p: {}, m: {} }; liveSeen.set(shareId, seen); }
  if (!seen.m) seen.m = {};
  const permChanged = seen.canWrite !== undefined && seen.canWrite !== !!j.canWrite;
  seen.canWrite = !!j.canWrite;
  const tell = (kind, rec) => bus.emit('remote-record', { kind, rec, guest: true }); // an open notebook takes it in

  let docData = await db.get('docs', lid);
  const docS = j.doc && j.doc.s;
  if (!docData || docData.deleted || !docS || seen.d !== docS || (!mine && docData.liveShare !== shareId)) {
    const docBlob = await fetchBlob('d', rid);
    docData = await decode(docBlob.bytes, docBlob.gz || !!(j.doc && j.doc.gz));
    docData.id = lid;
    if (mine) delete docData.liveShare; else docData.liveShare = shareId;
    docData.canWrite = j.canWrite;
    await db.put('docs', docData, true);
    seen.d = docS || 0;
    tell('d', docData);
  } else if (docData.canWrite !== j.canWrite) {
    docData = { ...docData, canWrite: j.canWrite };
    await db.put('docs', docData, true);
  }
  if (permChanged) bus.emit('live-message', { live: true, type: 'perm', docId: lid, canWrite: !!j.canWrite });

  // Pages: only those whose number changed (or that this device lacks), in the notebook's order.
  const pageAssets = pg => {
    const out = new Set();
    if (pg.pdf && pg.pdf.a) out.add(pg.pdf.a);
    if (pg.bg && pg.bg.a) out.add(pg.bg.a);
    for (const it of pg.items || []) if (it.t === 'im' && it.a) out.add(it.a); else if (it.t === 'nt' && it.ph) for (const q of it.ph) out.add(q.a);
    return out;
  };
  const haveAsset = new Map();
  const hasAsset = async aid => {
    if (!haveAsset.has(aid)) {
      const a = await db.get('assets', aid).catch(() => null);
      haveAsset.set(aid, !!(a && a.data));
    }
    return haveAsset.get(aid);
  };
  const listed = j.pages || [];
  const order = new Map((docData.pages || []).map((id, i) => [id, i]));
  const want = [];
  const missingAssets = new Map(); // aid -> pageId for already-seen pages whose PDF/image is missing locally
  for (const pr of listed) {
    const here = seen.p[pr.id] === pr.s && await db.get('pages', pr.id);
    if (here) {
      if (seen.m[pr.id] == null) seen.m[pr.id] = here.modified;
      for (const aid of pageAssets(here)) if (!missingAssets.has(aid) && !(await hasAsset(aid))) missingAssets.set(aid, pr.id);
      continue;
    }
    want.push(pr);
  }
  want.sort((a, b) => (order.has(a.id) ? order.get(a.id) : 1e9) - (order.has(b.id) ? order.get(b.id) : 1e9));
  const total = want.length;
  let done = 0, failed = 0, firstDone = !onFirst;
  const pendingAssets = new Map(); // aid -> Promise: avoid downloading the same PDF/image multiple times in parallel
  const ensureAsset = (aid, pageId) => {
    if (!pendingAssets.has(aid)) {
      const p = (async () => {
        const curAsset = await db.get('assets', aid);
        if (curAsset && curAsset.data) return true;
        const aBlob = await fetchBlob('a', aid, pageId);
        await db.put('assets', { id: aid, data: aBlob.bytes.buffer.slice(aBlob.bytes.byteOffset, aBlob.bytes.byteOffset + aBlob.bytes.byteLength), mime: aBlob.info.mime || 'application/octet-stream', name: aBlob.info.name || '' }, true);
        tell('a', { id: aid });
        return true;
      })().finally(() => pendingAssets.delete(aid));
      pendingAssets.set(aid, p);
    }
    return pendingAssets.get(aid);
  };
  const getPage = async pr => {
    try {
      const pBlob = await fetchBlob('p', pr.id);
      const pageData = await decode(pBlob.bytes, pBlob.gz || !!pr.gz);
      pageData.docId = lid;
      const assetIds = pageAssets(pageData);
      let assetFailed = false;
      for (const aid of assetIds) {
        try { await ensureAsset(aid, pr.id); } catch { assetFailed = true; }
      }
      // vB15: writing done here and not sent yet is merged in, not overwritten (and goes to the owner afterwards)
      const L = await db.get('pages', pr.id);
      const unsentHere = L && !L.deleted && seen.m[pr.id] != null && L.modified !== seen.m[pr.id];
      const m = unsentHere ? mergePage(L, pageData) : pageData;
      if (m !== L) await db.put('pages', m, true);
      if (!assetFailed) seen.p[pr.id] = pr.s; // only mark page as synced when its PDF/images also arrived
      if (m === pageData) seen.m[pr.id] = pageData.modified; else if (seen.m[pr.id] === m.modified) seen.m[pr.id] = -1;
      if (m !== L) tell('p', m);
    } catch (e) {
      failed++;
      console.warn('Live page fetch error:', e);
    }
    done++;
    if (onProgress) onProgress(done, total);
  };
  // The first pages first, then the notebook can be shown while the rest come in.
  const head = want.slice(0, firstPages), rest = want.slice(firstPages);
  await pool(6, head, getPage);
  if (missingAssets.size) await pool(4, [...missingAssets.entries()], async ([aid, pid]) => {
    try { await ensureAsset(aid, pid); } catch { failed++; }
  });
  await db.setMeta(liveKey(shareId), seen);
  const result = { doc: docData, canWrite: j.canWrite, own: mine };
  if (!firstDone) { firstDone = true; await onFirst(result); }
  await pool(6, rest, getPage);
  // Pages the owner removed (no longer listed) go away here too.
  const keep = new Set(listed.map(pr => pr.id));
  for (const p of await db.byDoc(lid)) {
    if (keep.has(p.id) || p.deleted) continue;
    const gone = { ...p, deleted: true };
    await db.put('pages', gone, true);
    delete seen.p[p.id];
    tell('p', gone);
  }
  await db.setMeta(liveKey(shareId), seen);
  if (seen.canWrite && !mine) pushGuest(docData, null).catch(e => console.warn('Writing here did not reach the owner now', e));
  return { ...result, fetched: total, failed };
}

let guestWs = null, guestShare = '', guestWait = 2000, guestT = 0;
const wireId = docId => { const s = liveSeen.get(guestShare); return s && s.docId === docId ? ridOf(s) : docId; }; // vB55
// The friend's live connection comes back by itself after a drop (it did not before), and says so: 'live-guest'
// { state: 'live' | 'offline', again } (again: it had dropped, so what was missed is fetched).
export function openLiveGuestSocket(shareId) {
  clearTimeout(guestT);
  if (guestWs) { try { guestWs.onclose = null; guestWs.close(); } catch {} guestWs = null; }
  const again = guestShare === shareId;
  guestShare = shareId;
  const base = (server || SERVER).replace(/^http/, 'ws');
  const wsUrl = base + '/live/' + encodeURIComponent(shareId) + '/ws' + (session?.token ? '?token=' + encodeURIComponent(session.token) : '');
  let sock;
  try { sock = makeSocket(wsUrl); } catch { bus.emit('live-guest', { state: 'offline' }); return null; }
  guestWs = sock;
  sock.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.hello) { guestWait = 2000; bus.emit('live-guest', { state: 'live', again }); return; }
    if (m.live && m.type === 'perm') seenOf(shareId).then(s => { if (s) { s.canWrite = !!m.canWrite; return keepSeen(shareId); } }).catch(() => {}); // vB15
    const s = liveSeen.get(shareId);
    if (s && m.docId && m.docId === ridOf(s)) m.docId = s.docId; // vB55
    if (m.live) bus.emit('live-message', m);
  };
  sock.onclose = () => {
    if (guestWs !== sock) return;
    guestWs = null;
    bus.emit('live-guest', { state: 'offline' });
    if (guestShare !== shareId) return;
    guestT = setTimeout(() => { if (guestShare === shareId) openLiveGuestSocket(shareId); }, guestWait);
    guestWait = Math.min(guestWait * 2, 30000);
  };
  sock.onerror = () => {};
  return sock;
}

export function closeLiveGuestSocket() {
  guestShare = '';
  clearTimeout(guestT);
  if (guestWs) { try { guestWs.onclose = null; guestWs.close(); } catch {} guestWs = null; }
}

// vB15 (owner, 2026-12-06: "Save their writing on the sync server, so it reaches you even if your devices are off"):
// a friend allowed to write sends each page they wrote on back to the owner's account (before, writing only went out
// live and was lost unless the owner had the notebook open). Like the owner's devices: base = the version it builds on;
// if the owner changed the page meanwhile (409), theirs is fetched, merged and the merged page is sent.
// vB30: voice notes in a friend's notebook. What is recorded here goes to the notebook's owner before the page that uses
// it; what others recorded is fetched when it is tapped. seen.fs = { sound id: 1 there already, 2 cannot be sent }.
export const FRIEND_SOUND = 25 * 1048576; // the server's limit too (worker.js)
async function sendSounds(shareId, seen, page) {
  if (!seen.fs) seen.fs = {};
  for (const id of new Set((page.items || []).filter(it => it.t === 'vo' && it.sh && it.a && !it.lost).map(it => it.a))) {
    if (seen.fs[id]) continue;
    const a = await db.get('assets', id);
    if (!a || !a.data) continue; // not recorded here
    const size = a.data.byteLength, parts = Math.ceil(size / PART);
    let left = size > FRIEND_SOUND ? 'It is too long to send (at most 25 MB).' : '';
    for (let n = 0; n < parts && !left; n++) {
      const r = await http(liveUrl(shareId, `/sound/${encodeURIComponent(id)}/${n}?parts=${parts}&size=${size}&mime=${encodeURIComponent(String(a.mime || '').split(';')[0])}`),
        { method: 'PUT', headers: { ...liveAuth(), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(a.data, n * PART, Math.min(PART, size - n * PART)) });
      if (r.ok) continue;
      if (r.status === 409) break; // it is there already
      if (r.status === 413) { left = 'It is too long to send (at most 25 MB).'; break; }
      if (r.status === 507) { left = 'The owner of this notebook has too little space left.'; break; }
      throw Object.assign(new Error('A voice note could not be sent now'), { status: r.status, quota: r.status === 429 });
    }
    seen.fs[id] = left ? 2 : 1;
    if (left) toast('This voice note stays on this device only. ' + left, 6000);
  }
}
// The sound of a voice note in a friend's notebook, for the tap that wants to hear it. true = it is here now.
export async function fetchLiveSound(docId, pageId, id) {
  const doc = await db.get('docs', docId);
  if (!doc || !doc.liveShare) return false;
  try {
    const b = await liveBlob(doc.liveShare, 'a', id, pageId);
    await db.put('assets', { id, data: b.bytes.buffer.slice(b.bytes.byteOffset, b.bytes.byteOffset + b.bytes.byteLength), mime: b.info.mime || 'audio/mp4', name: b.info.name || 'Voice note', modified: Date.now() }, true);
    const seen = await seenOf(doc.liveShare);
    if (seen) { (seen.fs || (seen.fs = {}))[id] = 1; await keepSeen(doc.liveShare); }
    return true;
  } catch (e) { console.warn('A voice note could not be fetched', e); return false; }
}

async function pushGuest(doc, only) {
  const shareId = doc && doc.liveShare;
  if (!shareId || !session || !serviceOk('share')) return;
  const seen = await seenOf(shareId);
  // the permission as the server last gave it (the notebook record here can be older: an open editor saves its own copy)
  if (!seen || seen.docId !== doc.id || !seen.canWrite) return;
  if (!seen.m) seen.m = {};
  const pages = only
    ? (await Promise.all([...only].map(id => db.get('pages', id)))).filter(p => p && p.docId === doc.id)
    : await db.byDoc(doc.id);
  let sent = 0;
  for (let p of pages) {
    // only pages the owner's copy has (new pages need the notebook itself changed, which friends cannot do)
    if (p.deleted || seen.p[p.id] == null || seen.m[p.id] == null || seen.m[p.id] === p.modified) continue;
    for (let tries = 0; ; tries++) {
      if (tries >= 4) throw new Error('This page keeps changing; it is sent on the next round.');
      await sendSounds(shareId, seen, p);
      const { bytes, gz } = await encode({ ...p, docId: ridOf(seen) });
      const r = await http(liveUrl(shareId, '/blob/p/' + encodeURIComponent(p.id) + '?base=' + seen.p[p.id] + (gz ? '&gz=1' : '')),
        { method: 'PUT', headers: { ...liveAuth(), 'Content-Type': 'application/octet-stream' }, body: bytes });
      if (r.ok) { seen.p[p.id] = (await r.json()).s; seen.m[p.id] = p.modified; sent++; health.sent = Date.now(); break; }
      if (r.status === 409) { // the owner (or another friend) changed it first
        const R0 = await liveBlob(shareId, 'p', p.id);
        const R = await decode(R0.bytes, R0.gz);
        R.docId = doc.id;
        const L = (await db.get('pages', p.id)) || p;
        const m = mergePage(L, R);
        if (m !== L) {
          if (!await db.putIf('pages', m, L.modified)) { p = (await db.get('pages', p.id)) || p; continue; }
          bus.emit('remote-record', { kind: 'p', rec: m, guest: true });
        }
        seen.p[p.id] = R0.s != null ? R0.s : seen.p[p.id];
        if (m === R) { seen.m[p.id] = R.modified; break; } // theirs already had everything
        p = m;
        continue;
      }
      const e = await r.json().catch(() => ({}));
      if (r.status === 400 || r.status === 403 || r.status === 413) { // cannot be sent at all: not tried again for this version
        seen.m[p.id] = p.modified;
        console.warn('A page of a friend\'s notebook could not be saved there:', e.message || e.error || r.status);
        break;
      }
      await keepSeen(shareId);
      throw Object.assign(new Error(e.message || 'Could not reach the notebook\'s owner'), { status: r.status, quota: r.status === 429 });
    }
  }
  await keepSeen(shareId);
  return sent;
}
// A page changed here only by what came in live from the owner: still in step with Cloudflare if it was before, so
// it is not sent back (each stroke of the owner would otherwise make every friend send the page again).
export async function guestTookIn(doc, page, before) {
  const seen = doc && doc.liveShare ? await seenOf(doc.liveShare) : null;
  if (!seen || !seen.m || seen.docId !== doc.id) return;
  if (seen.m[page.id] === before) seen.m[page.id] = page.modified;
}
export const _pushGuest = pushGuest; // the check
export const _guestWhy = async docId => { // the check: why a friend's device would not send
  const d = await db.get('docs', docId), seen = d && d.liveShare ? await seenOf(d.liveShare) : null;
  return { signedIn: !!session, share: serviceOk('share'), canWrite: d && d.canWrite, seenWrite: seen && seen.canWrite, liveShare: d && d.liveShare, seenDoc: seen && seen.docId, m: seen && seen.m, p: seen && seen.p };
};

export function sendGuestLiveDelta(docId, pageId, delta) {
  if (guestWs && guestWs.readyState === WebSocket.OPEN) {
    try {
      guestWs.send(JSON.stringify({ live: true, docId: wireId(docId), pageId, delta }));
    } catch {}
  }
}

export async function folderFile(folderId) {
  const allF = await db.all('folders');
  const root = allF.find(x => x.id === folderId);
  if (!root) throw new Error('Folder not found');

  const inside = new Set([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of allF) {
      if (!x.deleted && !x.trashed && x.parentId && inside.has(x.parentId) && !inside.has(x.id)) {
        inside.add(x.id); grew = true;
      }
    }
  }

  // Ensure root folder has null parent so it lands cleanly in recipient's library
  const exportFolders = allF.filter(f => inside.has(f.id) && !f.deleted && !f.trashed).map(f => {
    if (f.id === folderId) return { ...f, parentId: null };
    return f;
  });

  const allDocs = await db.all('docs');
  const exportDocs = allDocs.filter(d => inside.has(d.folderId) && !d.deleted && !d.trashed && !d.sys);

  const pages = [];
  const allAssetIds = new Set();
  for (const d of exportDocs) {
    const docPages = (await db.byDoc(d.id)).filter(p => !p.deleted && !p.trashed);
    pages.push(...docPages);
  }
  pages.splice(0, pages.length, ...forSending(pages));
  for (const aid of assetIdsOf(pages)) allAssetIds.add(aid);

  const assets = [];
  for (const id of allAssetIds) {
    const a = await db.get('assets', id);
    if (a && a.data) assets.push({ ...a, data: bufToB64(a.data) });
  }

  const cleanDocs = exportDocs.map(d => {
    const { thumb, fav, tags, trashed, ...rest } = d;
    return rest;
  });

  const data = {
    app: 'inkleaf',
    version: 1,
    kind: 'folder',
    exported: Date.now(),
    folders: exportFolders,
    docs: cleanDocs,
    pages,
    assets
  };
  const name = (root.name || 'folder').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'folder';
  return new File([JSON.stringify(data)], name + '.inkleaf', { type: 'application/octet-stream' });
}

// Email addresses in a piece of text (separated by commas, spaces or semicolons), lower case, each once.
const emailList = s => [...new Set(String(s || '').split(/[\s,;]+/).map(e => e.trim().toLowerCase()).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))];
export const _emailList = emailList; // the check

// Picks one or more people (vB13, owner 2026-12-05: "i can only send it to one person at a time by tapping on email
// address"): tapping a suggested address adds it or takes it off again; typed addresses (several at once, separated by
// commas) are added with Enter or Add, and still count if Share is tapped before that.
function emailPicker({ title, isFolder, getLiveUrl, getFile, initialEmail = '', onEmailChange = null }) {
  const getRecent = () => {
    try { return JSON.parse(localStorage.getItem('inkleaf.friends') || '[]'); } catch { return []; }
  };
  const saveRecent = ems => {
    let list = getRecent();
    for (const em of ems) list = [em, ...list.filter(e => e.toLowerCase() !== em)];
    localStorage.setItem('inkleaf.friends', JSON.stringify(list.slice(0, 30)));
  };

  let chosen = emailList(initialEmail);
  let suggestedNow = [];
  const all = () => [...new Set([...chosen, ...emailList(emailInp.value)])];
  const changed = () => { if (onEmailChange) onEmailChange(all().join(', ')); };

  const addTyped = () => {
    const typed = emailList(emailInp.value);
    if (!typed.length) { if (emailInp.value.trim()) toast('That does not look like an email address'); return; }
    chosen = [...new Set([...chosen, ...typed])];
    emailInp.value = '';
    changed();
    refreshChips(suggestedNow);
  };
  const emailInp = h('input', {
    class: 'inp sm',
    type: 'text',
    inputmode: 'email',
    autocapitalize: 'off',
    spellcheck: false,
    placeholder: "Friend's email (add as many as you like)",
    style: 'flex: 1;',
    oninput: () => changed(),
    onkeydown: e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTyped(); } }
  });
  const addBtn = h('button', { class: 'btn sm', type: 'button', onclick: addTyped }, 'Add');

  const countEl = h('div', { class: 'bk-sub', style: 'font-size: 12px; margin: 2px 0 0;' });
  const chipsBox = h('div', { class: 'chips', style: 'margin: 6px 0; gap: 6px;' });
  const refreshChips = (suggested = suggestedNow) => {
    suggestedNow = suggested;
    const seen = new Set(), list = [];
    for (const e of [...chosen, ...suggested, ...getRecent()]) {
      const k = String(e || '').trim().toLowerCase();
      if (k && !seen.has(k)) { seen.add(k); list.push(k); }
    }
    chipsBox.replaceChildren(
      ...list.map(f => {
        const on = chosen.includes(f);
        return h('button', {
          class: 'chip sm' + (on ? ' on' : ''),
          type: 'button',
          title: on ? 'Tap to take ' + f + ' off' : 'Tap to add ' + f,
          onclick: () => {
            chosen = on ? chosen.filter(e => e !== f) : [...chosen, f];
            changed();
            refreshChips(suggested);
          }
        }, (on ? '✓ ' : '+ ') + f);
      })
    );
    const n = chosen.length;
    countEl.textContent = list.length
      ? (n ? `${n} ${n === 1 ? 'person' : 'people'} chosen. Tap a name to add or take it off.` : 'Tap the names to choose one or more people.')
      : '';
  };

  const pick = () => {
    const ems = all();
    if (!ems.length) {
      toast(emailInp.value.trim() ? 'That does not look like an email address' : 'Please choose or type at least one email address');
      emailInp.focus();
    }
    return ems;
  };
  // vB55: several people go in Bcc, so they do not see each other's address
  const mailTo = ems => (ems.length === 1 ? 'mailto:' + encodeURIComponent(ems[0]) + '?' : 'mailto:?bcc=' + ems.map(e => encodeURIComponent(e)).join(',') + '&');

  const sendEmailLink = async () => {
    const ems = pick();
    if (!ems.length) return;
    saveRecent(ems);
    const b = busy('Preparing share link...');
    try {
      const url = await getLiveUrl(ems.join(', '));
      b.done();
      const subject = encodeURIComponent(`Inkleaf: ${title}`);
      const body = encodeURIComponent(
        `Hi,\n\nHere is a private live link to view "${title}" on Inkleaf:\n\n${url}\n\nYou can open this link on your iPad, phone, or laptop and sign in to view.\n`
      );
      window.open(`${mailTo(ems)}subject=${subject}&body=${body}`, '_blank');
      toast(`Email draft opened for ${ems.join(', ')}`);
    } catch (e) {
      b.done();
      toast('Could not prepare link: ' + e.message);
    }
  };

  const sendEmailFile = async () => {
    const ems = pick();
    if (!ems.length) return;
    saveRecent(ems);
    const b = busy('Preparing file...');
    try {
      const file = await getFile();
      b.done();
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: title,
            text: `Inkleaf ${isFolder ? 'folder' : 'notebook'}: ${title}`
          });
          toast('Shared successfully!');
          return;
        } catch (err) {
          if (err.name === 'AbortError') return;
        }
      }
      downloadBlob(file, file.name);
      const subject = encodeURIComponent(`Inkleaf: ${title}`);
      const body = encodeURIComponent(
        `Hi,\n\nI have exported the Inkleaf ${isFolder ? 'folder' : 'notebook'} "${title}" for you (${file.name}).\n\nI've downloaded the file so you can attach it to this email. You can open and import it at https://yadmewal-rgb.github.io/inkleaf/ using the "Open a notebook file" option.\n`
      );
      window.open(`${mailTo(ems)}subject=${subject}&body=${body}`, '_blank');
      toast(`Downloaded ${file.name} & opened email draft for ${ems.join(', ')}`);
    } catch (e) {
      b.done();
      toast('Error: ' + e.message);
    }
  };

  return {
    el: h('div', { class: 'email-picker-wrap' },
      h('div', { class: 'row', style: 'align-items: center; gap: 6px; margin: 8px 0; width: 100%;' }, emailInp, addBtn),
      chipsBox,
      countEl
    ),
    emailInp,
    refreshChips,
    sendEmailLink,
    sendEmailFile,
    getEmails: all,
    remember: saveRecent,
    getEmail: () => all().join(', ')
  };
}

export async function shareNotebook(docId) {
  const d = await db.get('docs', docId);
  const title = d ? d.title : 'Notebook';
  const liveBox = h('div', { class: 'live-share-box', style: 'margin-bottom: 20px;' });

  // Get allowed friends from server /me
  let serverFriends = [];
  if (session && navigator.onLine) {
    try {
      const meRes = await call('/me');
      if (meRes.ok) {
        const meData = await meRes.json();
        serverFriends = meData.friends || [];
      }
    } catch {}
  }

  const drawLive = async () => {
    if (!session || !navigator.onLine) {
      setKids(liveBox, 
        h('h3', null, 'Real-time live sharing'),
        h('p', { class: 'modal-text small' }, 'Sign in to sync to get a live share link so friends can watch your annotations in real time.')
      );
      return;
    }
    const info = await getLiveShare(docId);
    let restrictedTo = info.allowedEmails || (serverFriends.length === 1 ? serverFriends[0] : ''); // several: none ticked yet
    let shareMode = !info.shared || info.allowedEmails ? 'friend' : 'anyone';
    let initialCanWrite = false;

    const renderContent = () => {
      if (!info.shared) {
        const picker = emailPicker({
          title,
          isFolder: false,
          initialEmail: restrictedTo,
          onEmailChange: em => { restrictedTo = em; }
        });
        picker.refreshChips(serverFriends);

        const modeChips = h('div', { class: 'chips', style: 'margin: 8px 0 10px;' },
          h('button', {
            class: 'chip sm' + (shareMode === 'friend' ? ' on' : ''),
            type: 'button',
            onclick: () => { shareMode = 'friend'; renderContent(); }
          }, 'Specific people (Google sign-in)'),
          h('button', {
            class: 'chip sm' + (shareMode === 'anyone' ? ' on' : ''),
            type: 'button',
            onclick: () => { shareMode = 'anyone'; renderContent(); }
          }, 'Anyone with link')
        );

        const permChips = h('div', { class: 'chips', style: 'margin: 8px 0 6px;' },
          h('button', {
            class: 'chip sm' + (!initialCanWrite ? ' on' : ''),
            type: 'button',
            onclick: () => { initialCanWrite = false; renderContent(); }
          }, '👁️ View only'),
          h('button', {
            class: 'chip sm' + (initialCanWrite ? ' on' : ''),
            type: 'button',
            onclick: () => { initialCanWrite = true; renderContent(); }
          }, '✏️ Can edit')
        );

        setKids(liveBox, 
          h('h3', null, 'Real-time live sharing'),
          h('p', { class: 'modal-text' }, 'Share with your friends so they can view the notebook and see your annotations live.'),
          modeChips,
          shareMode === 'friend' ? h('div', null,
            h('p', { class: 'modal-text small' }, 'Only the people you choose can open the notebook (they must sign in with Google). Choose one or more:'),
            picker.el
          ) : null,
          h('div', { style: 'margin-top: 10px;' },
            h('div', { class: 'modal-text small', style: 'font-weight: 600; margin-bottom: 4px;' }, 'Permission:'),
            permChips,
            h('p', { class: 'bk-sub', style: 'font-size: 12px; margin-top: 4px;' },
              initialCanWrite
                ? 'Can edit: friends can write and draw on this notebook together.'
                : 'View-only: friends can watch your live writing without leaving marks.'
            )
          ),
          h('div', { class: 'row', style: 'gap: 8px; margin-top: 14px;' },
            h('button', {
              class: 'btn primary', type: 'button',
              onclick: async e => {
                const allowed = shareMode === 'friend' ? picker.getEmails().join(', ') : '';
                if (shareMode === 'friend' && !allowed) { toast('Please choose at least one person (or pick "Anyone with link")'); return; }
                const btn = e.currentTarget; btn.disabled = true;
                btn.textContent = 'Sending the notebook...';
                try {
                  if (allowed) picker.remember(emailList(allowed));
                  const docObj = await db.get('docs', docId);
                  const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
                  const extra = {
                    title: docObj?.title || title,
                    cover: docObj?.cover || '',
                    folderId: docObj?.folderId || '',
                    folderName: parentFolder ? parentFolder.name : ''
                  };
                  await startLiveShare(docId, initialCanWrite, allowed, extra);
                  drawLive();
                  if (allowed) toast(`Shared with ${allowed}! It will appear in their Shared tab.`, 4000);
                } catch (err) {
                  toast('Could not start live share: ' + err.message);
                  btn.disabled = false;
                  btn.textContent = 'Create live link';
                }
              }
            }, 'Create live link')
          )
        );
      } else {
        const shareUrl = location.origin + location.pathname + '#/live/' + info.shareId;
        const currentAllowed = info.allowedEmails || '';
        const allowedList = currentAllowed.split(',').map(s => s.trim()).filter(Boolean);

        const picker = emailPicker({
          title,
          isFolder: false,
          initialEmail: currentAllowed || serverFriends[0] || '',
          getLiveUrl: async () => shareUrl,
          getFile: () => notebookFile(docId)
        });
        picker.refreshChips(serverFriends);

        setKids(liveBox, 
          h('h3', null, 'Real-time live sharing'),
          h('div', { class: 'row', style: 'align-items: center; gap: 8px; margin: 8px 0;' },
            h('input', { class: 'inp sm', type: 'text', readonly: true, value: shareUrl, style: 'flex: 1;' }),
            h('button', {
              class: 'btn sm primary', type: 'button',
              onclick: () => {
                if (navigator.clipboard) navigator.clipboard.writeText(shareUrl);
                toast('Live link copied to clipboard!', 2500);
              }
            }, 'Copy link'),
            h('button', {
              class: 'btn sm', type: 'button',
              title: 'Email link to friend',
              onclick: picker.sendEmailLink
            }, 'Email link')
          ),
          h('div', { style: 'margin: 12px 0 8px;' },
            h('div', { class: 'modal-text small', style: 'font-weight: 600; margin-bottom: 6px;' }, 'People with access:'),
            ...allowedList.map(email => h('div', {
              class: 'row',
              style: 'align-items: center; justify-content: space-between; padding: 6px 10px; background: var(--surface-2); border-radius: 8px; margin-bottom: 4px; gap: 8px;'
            },
              h('div', { class: 'row', style: 'align-items: center; gap: 8px; min-width: 0; flex: 1;' },
                h('span', { html: I.users, style: 'color: var(--accent); display: flex; flex-shrink: 0;' }),
                h('span', { style: 'font-size: 13.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;' }, email)
              ),
              h('div', { class: 'row', style: 'align-items: center; gap: 6px; flex-shrink: 0;' },
                h('select', {
                  class: 'inp sm',
                  style: 'width: auto; padding: 2px 8px; font-size: 12px; height: 28px; cursor: pointer; border-radius: 6px;',
                  onchange: async e => {
                    const val = e.target.value === 'edit';
                    const docObj = await db.get('docs', docId);
                    const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
                    const extra = {
                      title: docObj?.title || title,
                      cover: docObj?.cover || '',
                      folderId: docObj?.folderId || '',
                      folderName: parentFolder ? parentFolder.name : ''
                    };
                    await setLiveSharePerm(docId, val, info.allowedEmails, extra);
                    toast(val ? 'Changed to: Can edit' : 'Changed to: View only', 2000);
                    drawLive();
                  }
                },
                  h('option', { value: 'view', selected: !info.canWrite }, 'View only'),
                  h('option', { value: 'edit', selected: !!info.canWrite }, 'Can edit')
                ),
                h('button', {
                  class: 'ic sm danger',
                  type: 'button',
                  title: 'Remove access for ' + email,
                  html: I.close,
                  style: 'width: 28px; height: 28px; border-radius: 6px;',
                  onclick: async () => {
                    const remaining = allowedList.filter(e => e.toLowerCase() !== email.toLowerCase());
                    const docObj = await db.get('docs', docId);
                    const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
                    const extra = {
                      title: docObj?.title || title,
                      cover: docObj?.cover || '',
                      folderId: docObj?.folderId || '',
                      folderName: parentFolder ? parentFolder.name : ''
                    };
                    if (remaining.length === 0) {
                      if (!await confirmBox('Remove access', `Remove access for ${email}? This will stop sharing this notebook.`, 'Remove access', true)) return;
                      await stopLiveShare(docId);
                      toast(`Removed ${email}. Notebook is no longer shared.`);
                    } else {
                      await setLiveSharePerm(docId, info.canWrite, remaining.join(', '), extra);
                      toast(`Removed access for ${email}`);
                    }
                    drawLive();
                  }
                })
              )
            )),
            !allowedList.length ? h('div', {
              class: 'row',
              style: 'align-items: center; justify-content: space-between; padding: 6px 10px; background: var(--surface-2); border-radius: 8px; margin-bottom: 4px; gap: 8px;'
            },
              h('div', { class: 'row', style: 'align-items: center; gap: 8px; min-width: 0; flex: 1;' },
                h('span', { html: I.users, style: 'color: var(--accent); display: flex; flex-shrink: 0;' }),
                h('span', { style: 'font-size: 13.5px; font-weight: 500;' }, 'Anyone with the link')
              ),
              h('div', { class: 'row', style: 'align-items: center; gap: 6px; flex-shrink: 0;' },
                h('select', {
                  class: 'inp sm',
                  style: 'width: auto; padding: 2px 8px; font-size: 12px; height: 28px; cursor: pointer; border-radius: 6px;',
                  onchange: async e => {
                    const val = e.target.value === 'edit';
                    const docObj = await db.get('docs', docId);
                    const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
                    const extra = {
                      title: docObj?.title || title,
                      cover: docObj?.cover || '',
                      folderId: docObj?.folderId || '',
                      folderName: parentFolder ? parentFolder.name : ''
                    };
                    await setLiveSharePerm(docId, val, '', extra);
                    toast(val ? 'Anyone with link can now write' : 'Anyone with link is now view-only', 2000);
                    drawLive();
                  }
                },
                  h('option', { value: 'view', selected: !info.canWrite }, 'View only'),
                  h('option', { value: 'edit', selected: !!info.canWrite }, 'Can edit')
                )
              )
            ) : null
          ),
          h('div', { style: 'margin: 10px 0 6px;' },
            h('div', { class: 'modal-text small', style: 'margin-bottom: 4px;' },
              currentAllowed
                ? 'Tap a name to add or take off that person (any number of people):'
                : 'Public link: anyone with the link can view without signing in. Tap names to make it private to those people:'
            ),
            h('div', { class: 'row', style: 'align-items: center; gap: 6px; flex-wrap: wrap;' },
              // vB13: a name is added to the people who have access or taken off (it replaced everyone before).
              ...[...new Set([...serverFriends, ...allowedList].map(e => e.toLowerCase()))].map(fr => {
                const isSelected = allowedList.some(e => e.toLowerCase() === fr);
                return h('button', {
                  class: 'chip sm' + (isSelected ? ' on' : ''),
                  type: 'button',
                  onclick: async () => {
                    const next = isSelected ? allowedList.filter(e => e.toLowerCase() !== fr) : [...allowedList, fr];
                    if (!next.length) {
                      if (!await confirmBox('Remove access', `Remove access for ${fr}? This will stop sharing this notebook.`, 'Remove access', true)) return;
                      await stopLiveShare(docId);
                      toast(`Removed ${fr}. Notebook is no longer shared.`);
                      drawLive();
                      return;
                    }
                    const docObj = await db.get('docs', docId);
                    const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
                    const extra = {
                      title: docObj?.title || title,
                      cover: docObj?.cover || '',
                      folderId: docObj?.folderId || '',
                      folderName: parentFolder ? parentFolder.name : ''
                    };
                    await setLiveSharePerm(docId, info.canWrite, next.join(', '), extra);
                    toast(isSelected ? `Removed access for ${fr}` : `Added ${fr} (the notebook will appear in their Shared tab)`, 3000);
                    drawLive();
                  }
                }, (isSelected ? '✓ ' : '+ ') + fr);
              }),
              h('button', {
                class: 'chip sm' + (!currentAllowed ? ' on' : ''),
                type: 'button',
                onclick: async () => {
                  const docObj = await db.get('docs', docId);
                  const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
                  const extra = {
                    title: docObj?.title || title,
                    cover: docObj?.cover || '',
                    folderId: docObj?.folderId || '',
                    folderName: parentFolder ? parentFolder.name : ''
                  };
                  await setLiveSharePerm(docId, info.canWrite, '', extra);
                  toast('Changed to: anyone with link');
                  drawLive();
                }
              }, 'Anyone with link')
            )
          ),
          (() => { // add people by typing (several at once, separated by commas)
            const inp = h('input', { class: 'inp sm', type: 'text', inputmode: 'email', autocapitalize: 'off', spellcheck: false, placeholder: 'Add people by email (comma between them)', style: 'flex: 1;' });
            const add = async () => {
              const typed = emailList(inp.value);
              if (!typed.length) { toast(inp.value.trim() ? 'That does not look like an email address' : 'Please type an email address'); inp.focus(); return; }
              const next = [...new Set([...allowedList.map(e => e.toLowerCase()), ...typed])];
              const docObj = await db.get('docs', docId);
              const parentFolder = docObj?.folderId ? await db.get('folders', docObj.folderId) : null;
              await setLiveSharePerm(docId, info.canWrite, next.join(', '), {
                title: docObj?.title || title, cover: docObj?.cover || '',
                folderId: docObj?.folderId || '', folderName: parentFolder ? parentFolder.name : ''
              });
              picker.remember(typed);
              toast(`Added ${typed.join(', ')} (the notebook will appear in their Shared tab)`, 3000);
              drawLive();
            };
            inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
            return h('div', { class: 'row', style: 'align-items: center; gap: 6px; margin: 8px 0 4px;' }, inp, h('button', { class: 'btn sm', type: 'button', onclick: add }, 'Add'));
          })(),
          h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line);' },
            h('span', { class: 'bk-sub', style: 'font-size: 12px;' },
              info.canWrite ? '✏️ Can edit: friends can write and draw live.' : '👁️ View-only: friends can only watch live writing.'
            ),
            h('button', {
              class: 'btn sm danger', type: 'button',
              onclick: async () => {
                if (!await confirmBox('Stop sharing', 'Stop sharing this notebook completely? Anyone looking at it will be disconnected and it will be removed from their Shared tab.', 'Stop sharing', true)) return;
                await stopLiveShare(docId);
                toast('Stopped sharing notebook');
                drawLive();
              }
            }, 'Stop sharing notebook')
          )
        );
      }
    };
    renderContent();
  };
  drawLive();

  // Export file copy option
  const fileSection = h('div', null,
    h('h3', null, 'Send a file copy'),
    h('p', { class: 'modal-text small' }, 'Export this notebook as a standalone .inkleaf file for backup or offline transfer.'),
    h('div', { class: 'row', style: 'gap: 8px; margin-top: 8px;' },
      h('button', {
        class: 'btn sm', type: 'button',
        onclick: async () => {
          const b = busy('Preparing notebook file...');
          try {
            const file = await notebookFile(docId);
            downloadBlob(file, file.name);
          } catch (e) { toast('Error: ' + e.message); }
          b.done();
        }
      }, 'Download .inkleaf file'),
      navigator.share ? h('button', {
        class: 'btn sm', type: 'button',
        onclick: async () => {
          const b = busy('Preparing notebook file...');
          try {
            const file = await notebookFile(docId);
            b.done();
            if (navigator.canShare && navigator.canShare({ files: [file] })) {
              await navigator.share({ files: [file], title, text: `Inkleaf notebook: ${title}` });
            } else {
              downloadBlob(file, file.name);
            }
          } catch (e) { b.done(); if (e.name !== 'AbortError') toast('Error: ' + e.message); }
        }
      }, 'Share file via app...') : null
    )
  );

  modal({
    title: `Share "${title}"`,
    wide: true,
    body: h('div', null, liveBox, fileSection)
  });
}

export async function shareFolder(folderId) {
  const f = await db.get('folders', folderId);
  const title = f ? f.name : 'Folder';

  let serverFriends = [];
  if (session && navigator.onLine) {
    try {
      const meRes = await call('/me');
      if (meRes.ok) {
        const meData = await meRes.json();
        serverFriends = meData.friends || [];
      }
    } catch {}
  }

  // Count notebooks and pages
  const allF = await db.all('folders');
  const inside = new Set([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of allF) {
      if (!x.deleted && !x.trashed && x.parentId && inside.has(x.parentId) && !inside.has(x.id)) {
        inside.add(x.id); grew = true;
      }
    }
  }
  const allDocs = await db.all('docs');
  const docs = allDocs.filter(d => inside.has(d.folderId) && !d.deleted && !d.trashed && !d.sys);
  let pageCount = 0;
  for (const d of docs) {
    const pages = (await db.byDoc(d.id)).filter(p => !p.deleted && !p.trashed);
    pageCount += pages.length;
  }

  const picker = emailPicker({
    title,
    isFolder: true,
    getFile: () => folderFile(folderId)
  });
  picker.refreshChips(serverFriends);

  const myShares = new Set((await db.getMeta('my_shares')) || []);
  const mySharedFolders = new Set((await db.getMeta('my_shared_folders')) || []);
  const isFolderShared = mySharedFolders.has(folderId) || docs.some(d => myShares.has(d.id));
  // Who already has each notebook (one request): sharing again ADDS people (vB13; before, the folder was taken away
  // from the friends it was shared with first).
  const accessOf = new Map();
  if (session && navigator.onLine && isFolderShared) {
    try {
      const r = await call('/shares');
      if (r.ok) for (const x of ((await r.json()).shares || [])) accessOf.set(x.docId, x.allowedEmails || '');
    } catch { /* not known: only the chosen people are added */ }
  }
  const already = [...new Set(docs.flatMap(d => emailList(accessOf.get(d.id))))];

  const livePicker = emailPicker({ title, isFolder: true });
  livePicker.refreshChips(serverFriends);

  let folderModal = null;
  const directShareBox = h('div', { style: 'margin-bottom: 20px;' },
    h('h3', null, "Share directly to friends' Inkleaf"),
    h('p', { class: 'modal-text small' }, "This folder will appear automatically under the 'Shared' tab in your friends' Inkleaf. Choose one or more people:"),
    already.length ? h('p', { class: 'bk-sub', style: 'font-size: 12px; margin: 4px 0;' }, 'Already shared with: ' + already.join(', ')) : null,
    livePicker.el,
    h('div', { class: 'row', style: 'gap: 8px; margin-top: 8px;' },
      h('button', {
        class: 'btn sm primary', type: 'button',
        onclick: async e => {
          const emails = livePicker.getEmails();
          if (!emails.length) { toast('Please choose or type at least one email address'); return; }
          if (!session) { toast('Please sign in to sync before sharing'); return; }
          if (!docs.length) { toast('No notebooks to share in this folder'); return; }
          const btn = e.currentTarget; btn.disabled = true;
          const who = emails.join(', ');
          const b = busy(`Sharing ${docs.length} notebooks with ${who}...`);
          try {
            livePicker.remember(emails);
            for (const d of docs) {
              const allowed = [...new Set([...emailList(accessOf.get(d.id)), ...emails])].join(', ');
              await startLiveShare(d.id, false, allowed, {
                title: d.title,
                cover: d.cover,
                folderId,
                folderName: title
              });
            }
            try {
              const fShares = new Set((await db.getMeta('my_shared_folders')) || []);
              fShares.add(folderId);
              await db.setMeta('my_shared_folders', [...fShares]);
            } catch {}
            b.done();
            btn.disabled = false;
            toast(`Folder "${title}" shared with ${who}! It will appear in their Shared tab.`, 4000);
            if (folderModal) folderModal.close();
          } catch (err) {
            b.done();
            btn.disabled = false;
            toast('Could not share folder: ' + err.message);
          }
        }
      }, 'Share folder')
    ),
    isFolderShared ? h('div', { class: 'row', style: 'margin-top: 10px; justify-content: flex-end;' },
      h('button', {
        class: 'btn sm danger', type: 'button',
        onclick: async () => {
          if (!await confirmBox('Stop sharing folder', `Stop sharing all notebooks in "${title}"? They will be removed from your friend's Shared tab.`, 'Stop sharing', true)) return;
          const b = busy('Stopping folder share...');
          try {
            for (const d of docs) await stopLiveShare(d.id);
            const fShares = new Set((await db.getMeta('my_shared_folders')) || []);
            fShares.delete(folderId);
            await db.setMeta('my_shared_folders', [...fShares]);
            b.done();
            toast(`Stopped sharing folder "${title}"`);
            if (folderModal) folderModal.close();
          } catch (err) {
            b.done();
            toast('Error: ' + err.message);
          }
        }
      }, 'Stop sharing folder')
    ) : null
  );

  const overviewBox = h('div', { style: 'margin-bottom: 16px;' },
    h('p', { class: 'modal-text' },
      `This folder contains ${docs.length} ${docs.length === 1 ? 'notebook' : 'notebooks'} and ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}.`
    )
  );

  const emailBox = h('div', { style: 'margin-bottom: 20px;' },
    h('h3', null, 'Send folder to a friend'),
    h('p', { class: 'modal-text small' }, "Email the entire folder and all its notebooks as an .inkleaf package:"),
    picker.el,
    h('div', { class: 'row', style: 'gap: 8px; margin-top: 8px;' },
      h('button', {
        class: 'btn sm primary', type: 'button',
        onclick: picker.sendEmailFile
      }, 'Email folder to friend'),
      navigator.share ? h('button', {
        class: 'btn sm', type: 'button',
        onclick: async () => {
          const b = busy('Preparing folder...');
          try {
            const file = await folderFile(folderId);
            b.done();
            if (navigator.canShare && navigator.canShare({ files: [file] })) {
              await navigator.share({ files: [file], title, text: `Inkleaf folder: ${title}` });
            } else {
              downloadBlob(file, file.name);
            }
          } catch (e) { b.done(); if (e.name !== 'AbortError') toast('Error: ' + e.message); }
        }
      }, 'Share via app...') : null
    )
  );

  const fileSection = h('div', null,
    h('h3', null, 'Download folder file'),
    h('p', { class: 'modal-text small' }, 'Download as a single .inkleaf file. Your friend can open Inkleaf and tap "Open a notebook file" to import all notebooks at once.'),
    h('button', {
      class: 'btn sm', type: 'button',
      onclick: async () => {
        const b = busy('Preparing folder package...');
        try {
          const file = await folderFile(folderId);
          downloadBlob(file, file.name);
        } catch (e) { toast('Error: ' + e.message); }
        b.done();
      }
    }, 'Download folder (.inkleaf)')
  );

  folderModal = modal({
    title: `Share folder "${title}"`,
    wide: true,
    body: h('div', null, overviewBox, directShareBox, emailBox, fileSection)
  });
}

// Merges a backup (or a shared notebook) into the library: nothing local is removed. Returns the notebook ids in it.
export async function importBackup(file) {
  const b = busy('Opening file...');
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'inkleaf') throw new Error('This is not an Inkleaf file.');
    for (const a of data.assets || []) {
      const cur = await db.get('assets', a.id);
      if (!cur || (!cur.data && !cur.deleted && a.data)) await db.put('assets', a.data ? { ...a, data: b64ToBuf(a.data) } : a);
    }
    // vB55: a journal in a notebook or folder file comes in as a notebook of its own, never into the person's own journal.
    if (data.kind === 'notebook' || data.kind === 'folder') for (const d of (data.docs || []).filter(x => x.id === 'journal')) {
      d.id = uid();
      const to = new Map();
      for (const p of (data.pages || []).filter(x => x.docId === 'journal')) {
        p.docId = d.id;
        if (await db.get('pages', p.id)) { to.set(p.id, uid()); p.id = to.get(p.id); }
      }
      d.pages = (d.pages || []).map(id => to.get(id) || id);
      for (const k of ['liveShare', 'canWrite', 'shared']) delete d[k];
    }
    const folderIds = new Set((data.folders || []).map(f => f.id));
    for (const [store, kind] of [['pages', 'p'], ['folders', 'f'], ['docs', 'd']]) {
      for (let rec of data[store] || []) {
        // A notebook from someone else's folder lands at the top of the library.
        if (kind === 'd' && rec.folderId && !folderIds.has(rec.folderId) && !(await db.get('folders', rec.folderId))) rec = { ...rec, folderId: null };
        const cur = await db.get(store, rec.id);
        const m = cur ? await merge(kind, cur, rec) : rec;
        if (m !== cur) await db.put(store, m);
      }
    }
    bus.emit('synced');
    toast(data.kind === 'notebook' ? 'Notebook added' : data.kind === 'folder' ? 'Folder added' : 'Backup restored');
    return (data.docs || []).filter(d => !d.deleted && !d.sys).map(d => d.id);
  } catch (e) {
    console.error(e);
    toast('Could not open that file: ' + e.message, 5000);
    return [];
  } finally {
    b.done();
  }
}

// ---------------------------------------------------------------- settings dialog
function renderUserUsagePills(users, getVal, fmtVal) {
  if (!Array.isArray(users) || !users.length) return null;
  return h('div', { class: 'usage-users' },
    users.map(u => h('span', { class: 'usage-user-pill' + (u.me ? ' me' : '') },
      u.label + ': ', h('b', null, fmtVal(getVal(u)))))
  );
}

export async function openDeepIndexStudio() {
  const studio = h('div', { class: 'di-studio' });
  const heroBox = h('div', { class: 'di-hero' });
  const meterCard = h('div', { class: 'di-card' });
  const switchCard = h('div', { class: 'di-card' });
  const queueCard = h('div', { class: 'di-card' });
  studio.append(heroBox, meterCard, switchCard, queueCard);

  let overview = { docs: [], totalIndexable: 0, totalIndexed: 0, totalPending: 0 };
  let syncingDrive = false;
  let closed = false;

  const fmtCountdown = ms => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const p2 = n => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}h ${p2(mins)}m ${p2(secs)}s` : `${mins}m ${p2(secs)}s`;
  };

  const drawStatus = () => {
    if (closed) return;
    const st = getDeepStatus();
    const prefs = getDeepPrefs();
    const hasKey = !!(localStorage.getItem('inkleaf.geminiKey') || '').trim();
    const statusText = !hasKey
      ? 'Add your Gemini API key in Settings (Handwriting search) first.'
      : st.state === 'working'
        ? `Indexing "${st.currentDocTitle}" · Page ${st.currentPageNum} (${st.done} done, ${st.left} left)`
        : st.state === 'paused' || st.state === 'error'
          ? (st.err || 'Paused')
          : st.skipped
            ? `Last run: ${st.done} done; ${st.skipped} page${st.skipped === 1 ? '' : 's'} left for later (the PDF or picture is not on this device yet)`
            : overview.totalPending > 0
              ? `Ready · ${overview.totalPending} page${overview.totalPending === 1 ? '' : 's'} queued`
              : 'All eligible pages indexed';

    heroBox.replaceChildren(
      h('div', null,
        h('div', { class: 'row', style: 'align-items: center; gap: 8px; flex-wrap: wrap;' },
          h('b', { style: 'font-size: 14px;' }, 'Deep AI Indexing'),
          h('span', { class: 'di-badge' }, '0 Cloudflare calls'),
          !hasKey ? h('span', { class: 'di-badge muted' }, 'Needs Gemini key') : null
        ),
        h('div', { class: 'di-sub', style: 'margin-top: 4px;' }, statusText)
      ),
      h('div', { class: 'row', style: 'gap: 8px; flex-shrink: 0; flex-wrap: wrap;' },
        h('button', {
          class: 'btn sm', type: 'button', disabled: syncingDrive || !session || off,
          onclick: async () => {
            syncingDrive = true;
            drawStatus();
            try {
              const res = await syncDeepDriveAll();
              toast(`Drive sync done${res.pushed ? ` · ${res.pushed} uploaded` : ''}${res.pulled ? ' · updated from Drive' : ''}`);
              await refreshQueue();
            } catch (e) {
              toast('Drive sync failed: ' + (e && e.message ? e.message : 'error'));
            } finally {
              syncingDrive = false;
              drawStatus();
            }
          }
        }, syncingDrive ? 'Syncing Drive…' : 'Sync Drive'),
        h('button', {
          class: 'btn sm ' + (st.running ? 'danger' : 'primary'), type: 'button',
          onclick: async () => {
            if (st.running) await stopDeepIndexing();
            else await startDeepIndexing();
            drawStatus();
          }
        }, st.running ? 'Stop' : 'Start')
      )
    );

    const pct = Math.min(100, Math.round(st.usedPct || 0));
    const fillCls = 'di-fill' + (st.usedPct >= st.capPct ? ' warn' : st.usedPct >= 60 ? ' mid' : '');
    meterCard.replaceChildren(
      h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; gap: 8px;' },
        h('b', { style: 'font-size: 13px;' }, `Gemini Daily Quota (${st.day} PT)`),
        h('span', { class: 'di-sub' }, `${st.usedCalls.toLocaleString()} / ${st.limit.toLocaleString()} (${pct}%)`)
      ),
      h('div', { class: 'di-meter' },
        h('div', { class: 'di-bar' },
          h('div', { class: fillCls, style: { width: Math.max(st.usedPct || 0, 1) + '%' } })
        )
      ),
      h('div', { class: 'di-pills' },
        h('span', { class: 'di-pill' + (st.boostWindow ? ' on' : '') }, `PT reset in ${fmtCountdown(st.msUntilReset)}`),
        h('span', { class: 'di-pill' + (st.boostWindow && prefs.boost ? ' on' : '') },
          `Cap: ${st.capPct}%${st.boostWindow && prefs.boost ? ' (Pre-Reset Boost)' : ''}`),
        h('span', { class: 'di-pill' }, deepModel() ? `Model: ${formatModelName(deepModel())}` : 'Lite models: used up today'),
        h('span', { class: 'di-pill' + (st.wakeLockActive ? ' on' : '') }, `Wake Lock: ${st.wakeLockActive ? 'Active' : prefs.wakeLock ? 'Armed' : 'Off'}`)
      ),
      h('div', { class: 'di-sub' },
        `Uses your own Gemini key. During the day it uses at most ${DAY_CAP}% of the daily limit, so Translate, Meaning and Ask AI keep working; in the last 3½ hours before Google's reset (${new Date(Date.now() + st.msUntilReset).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} your time) it uses what is left, up to ${BOOST_CAP}%. Only one of your devices indexes at a time.`)
    );

    const switchRow = (labelText, checked, onChange) => h('label', null,
      h('span', { style: 'font-size: 13px;' }, labelText),
      h('input', { type: 'checkbox', checked, onchange: e => onChange(e.target.checked) })
    );
    switchCard.replaceChildren(
      h('b', { style: 'font-size: 13px;' }, 'Power & Quota Controls'),
      h('div', { class: 'di-switches' },
        switchRow('Keep screen awake while indexing (Wake Lock)', prefs.wakeLock, v => { setDeepPrefs({ wakeLock: v }); drawStatus(); }),
        switchRow(`Use what is left in the last 3½ hours before the reset (up to ${BOOST_CAP}%)`, prefs.boost, v => { setDeepPrefs({ boost: v }); drawStatus(); }),
        switchRow('Pause on low battery (<20% unplugged)', prefs.batteryPause, v => { setDeepPrefs({ batteryPause: v }); drawStatus(); }),
        switchRow('Start by itself in those last hours (Inkleaf open, device charging; an iPad does not tell if it is charging, so start it there yourself)', prefs.autoStart, v => { setDeepPrefs({ autoStart: v }); drawStatus(); })
      ),
      h('div', { class: 'di-sub' }, 'Generated Study Packs (summaries, topics, term meanings & translations) work offline and sync via compressed Drive bundles.')
    );
  };

  const drawQueue = () => {
    if (closed) return;
    queueCard.replaceChildren(
      h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; gap: 8px;' },
        h('b', { style: 'font-size: 13px;' }, 'Priority Queue'),
        h('span', { class: 'di-sub' }, `${overview.totalIndexed} / ${overview.totalIndexable} indexed · ${overview.totalPending} pending`)
      ),
      overview.docs.length
        ? h('div', { class: 'di-queue' }, overview.docs.map(doc =>
          h('div', { class: 'di-qrow' },
            h('div', null,
              h('div', { style: 'font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;' }, doc.title),
              h('div', { class: 'di-sub' }, `${doc.tierLabel} · ${doc.indexed}/${doc.indexable} indexed${doc.pending ? ` · ${doc.pending} pending` : ' · Complete'}`)
            ),
            h('button', {
              class: 'btn sm' + (doc.pinned ? ' primary' : ''), type: 'button',
              onclick: async () => { toggleDocDeepPin(doc.docId); await refreshQueue(); }
            }, doc.pinned ? 'Unpin' : 'Pin first')
          )
        ))
        : h('div', { class: 'di-sub' }, 'No notebooks with indexable pages yet.')
    );
  };

  const refreshQueue = async () => {
    overview = await getDeepQueueOverview().catch(() => ({ docs: [], totalIndexable: 0, totalIndexed: 0, totalPending: 0 }));
    drawQueue();
    drawStatus();
  };

  drawStatus();
  drawQueue();
  refreshQueue();

  // A page done: count it in place (re-reading the whole library after every page made this window slow with big
  // books on the iPad). The full list is read again when the run ends.
  let wasRunning = getDeepStatus().running;
  const offSt = bus.on('deep-status', st => {
    if (wasRunning && !st.running) refreshQueue();
    wasRunning = st.running;
    drawStatus();
  });
  const offPg = bus.on('deep-page', ({ docId } = {}) => {
    const row = overview.docs.find(x => x.docId === docId);
    if (row && row.pending > 0) { row.pending--; row.indexed++; overview.totalPending--; overview.totalIndexed++; drawQueue(); }
  });
  const offSync = bus.on('deep-synced', () => refreshQueue());
  const offPins = bus.on('deep-pins', () => refreshQueue());
  const tickT = setInterval(() => {
    if (closed || !studio.isConnected) { clearInterval(tickT); return; }
    drawStatus();
  }, 1000);

  modal({
    title: 'Deep AI Indexing Studio',
    wide: true,
    body: studio,
    onClose: () => {
      closed = true;
      clearInterval(tickT);
      offSt();
      offPg();
      offSync();
      offPins();
    }
  });
}

export async function openSettings() {
  const cfg = (await db.getMeta('sync')) || {};
  const last = await db.getMeta('lastSync');
  const fileInp = h('input', {
    type: 'file', accept: '.inkleaf,application/json', hidden: true,
    onchange: () => { const f = fileInp.files[0]; fileInp.value = ''; if (f) importBackup(f); }
  });
  const turnOn = async () => {
    if (cfg.off) {
      await db.setMeta('sync', {});
      await initSync();
    }
  };
  const doSignOut = async () => {
    if (!await confirmBox('Sign out', 'Sign this device out of sync? Notes stay on this device and on your other devices.', 'Sign out')) return false;
    await signOut();
    await initSync();
    return true;
  };
  // Each part of Settings folds open and shut (owner: "settings tab can be not so long"). Which parts are open is
  // remembered on this device. A summary can carry a short note on the right (e.g. this device's name).
  let openSecs = {};
  try { openSecs = JSON.parse(localStorage.getItem('inkleaf.setOpen') || '{}') || {}; } catch { /* start fresh */ }
  const sec = (key, title, openFirst, ...kids) => {
    const note = h('span', { class: 'set-note' });
    const name = h('span', { class: 'set-name' }, title);
    const d = h('details', { class: 'set-sec' }, h('summary', null, name, note), ...kids);
    d.dataset.sec = key;
    d.open = typeof openSecs[key] === 'boolean' ? openSecs[key] : openFirst;
    d.addEventListener('toggle', () => {
      openSecs[key] = d.open;
      try { localStorage.setItem('inkleaf.setOpen', JSON.stringify(openSecs)); } catch { /* private mode */ }
    });
    d.setTitle = t => { name.textContent = t; };
    d.setNote = t => { note.textContent = t || ''; };
    return d;
  };
  const accountCard = h('div', { class: 'account-card' });
  const drawAccount = () => {
    const signed = !!session;
    const statusText = signed
      ? `Signed in as ${session.email}` + (cfg.off ? ' (sync paused)' : '')
      : cfg.off ? 'Sync is turned off on this device.' : 'Not signed in to live sync yet.';
    accountCard.replaceChildren(
      h('div', { class: 'account-meta' },
        h('b', { style: 'font-size: 13.5px;' }, signed ? session.email : 'Sync account'),
        h('span', { class: 'bk-sub' }, statusText)
      ),
      h('div', { class: 'row', style: 'gap: 8px; flex-shrink: 0;' },
        signed ? h('button', {
          class: 'btn sm primary', type: 'button',
          onclick: async () => { await turnOn(); m.close(); syncNow(true); }
        }, 'Sync now') : h('button', {
          class: 'btn sm primary', type: 'button',
          onclick: async () => { await turnOn(); m.close(); syncNow(true); }
        }, 'Sign in with Google'),
        signed ? h('button', {
          class: 'btn sm danger', type: 'button',
          onclick: async () => { if (await doSignOut()) m.close(); }
        }, 'Sign out') : null
      )
    );
  };
  drawAccount();

  // The devices signed in to this account, with a way to sign any of them out (e.g. a lost phone, or an old
  // sign-in left over on this device).
  const devicesEl = h('div', { class: 'devices' });
  const devicesSec = sec('devices', 'Signed-in devices', false, devicesEl);
  devicesSec.hidden = true;
  const when = t => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  async function drawDevices() {
    if (!session || cfg.off || !serviceOk('view')) { devicesEl.replaceChildren(); devicesSec.hidden = true; return; }
    let items;
    try { items = (await (await call('/sessions')).json()).items; } catch { devicesEl.replaceChildren(); devicesSec.hidden = true; return; }
    devicesSec.setTitle(`Signed-in devices (${items.length})`);
    devicesSec.hidden = false;
    devicesEl.replaceChildren(
      ...items.map(d => h('div', { class: 'dev-row' },
        h('div', { class: 'dev-meta' },
          h('span', null, d.label, d.current ? h('span', { class: 'dev-me' }, ' · this device') : ''),
          h('span', { class: 'bk-sub' }, `Signed in ${when(d.created)} · last used ${Date.now() - d.seen < 3600e3 ? 'within the hour' : when(d.seen)}`)),
        d.current ? h('button', {
          class: 'btn sm', type: 'button', onclick: async () => {
            if (await doSignOut()) m.close();
          }
        }, 'Sign out') : h('button', {
          class: 'btn sm', type: 'button', onclick: async e => {
            if (!await confirmBox('Sign out a device', `Sign out "${d.label}" (signed in ${when(d.created)})? It stops syncing until someone signs in on it again. Notes already on it stay there.`, 'Sign out')) return;
            const btn = e.target; btn.disabled = true;
            try { await call('/sessions/' + d.id, { method: 'DELETE' }); toast(`"${d.label}" is signed out`); } catch (err) { toast('Could not sign it out: ' + err.message); }
            drawDevices();
          }
        }, 'Sign out'))));
  }
  drawDevices();
  // Sync health: when changes last went out and came in, and anything waiting or failing. Refreshed while open.
  const healthEl = h('div', { class: 'health' });
  const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 10 ? 'just now' : s < 60 ? s + ' s ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
  const drawHealth = () => {
    const x = syncHealth();
    if (!x.signedIn) { healthEl.replaceChildren(); return; }
    const okNow = !x.waiting && !x.files && !x.retrying && !(x.err && x.err.t > Math.max(x.sent, x.checked));
    const rows = [
      h('div', null, h('span', { class: 'dot ' + (okNow ? 'ok' : x.err && !x.waiting ? 'bad' : 'wait') }), okNow ? 'All in step.' : x.waiting ? 'Changes waiting to be sent.' : 'Working on it.'),
      h('div', { class: 'bk-sub' }, `Last change sent: ${x.sent ? ago(x.sent) : 'none since Inkleaf opened'} · Checked for changes: ${x.checked ? ago(x.checked) : 'not yet'} · ${route === 'drive' ? 'Through Google Drive (checks every 5 s)' : route === 'paused' ? 'Paused' : 'Live connection: ' + (x.live ? 'on' : 'off (checking every few seconds)')}`)
    ];
    if (x.files) rows.push(h('div', { class: 'bk-sub' }, `${x.files} file${x.files === 1 ? '' : 's'} (PDFs, pictures) being transferred.`));
    if (x.retrying) rows.push(h('div', { class: 'bk-sub' }, `${x.retrying} file${x.retrying === 1 ? '' : 's'} will be tried again shortly.`));
    if (x.err && x.err.t > Math.max(x.sent, x.checked) - 60e3) {
      let emsg = x.err.msg;
      if (/Exceeded allowed rows|free tier/.test(emsg)) emsg = 'Cloudflare\'s free daily limit is used up. Your notes are safe on this device.';
      rows.push(h('div', { class: 'bk-sub warn' }, `Last problem (${ago(x.err.t)}): ${emsg}`));
    }
    healthEl.replaceChildren(...rows);
  };
  drawHealth();
  const healthT = setInterval(() => { if (!healthEl.isConnected) { clearInterval(healthT); return; } drawHealth(); drawSpeed(); }, 2000);

  // Sync speed (v107/v109, owner: save Cloudflare's daily limit): Auto, Real time, Google Drive only, Off. See chosenSpeed().
  const speedBox = h('div', { class: 'field sync-speed', style: 'margin: 8px 0 12px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px;' });
  let speedKey = '', syncSecRef = null; // the Live sync part, once made below
  const drawSpeed = () => {
    const r = syncRoute(), key = JSON.stringify(r) + JSON.stringify(cfServices()) + !!session + cfg.off;
    if (key === speedKey) return; // unchanged (redrawn every 2 s while open)
    speedKey = key;
    const signed = !!session && !cfg.off;
    setKids(speedBox, 
      h('b', { style: 'font-size: 13px; display: block; margin-bottom: 6px;' }, 'Sync speed'),
      h('div', { class: 'row', style: 'gap: 6px; flex-wrap: wrap;' }, ...Object.entries(SPEEDS).map(([k, label]) => h('button', {
        class: 'btn sm' + (r.chosen === k ? ' primary' : ''), type: 'button', 'data-speed': k, 'aria-pressed': r.chosen === k ? 'true' : 'false',
        onclick: () => { setSyncSpeed(k); drawSpeed(); drawHealth(); }
      }, label))),
      signed ? h('p', { class: 'modal-text small speed-now', style: 'margin: 8px 0 0;' }, 'Now: ' + routeText(r)) : null,
      signed ? h('div', { class: 'cf-parts', style: 'margin: 6px 0 0;' }, ...cfServices().map(x => h('div', { class: 'bk-sub' + (x.on ? '' : ' warn'), 'data-on': x.on ? '1' : '0' }, `${x.on ? '✓' : '⏸'} ${x.label}: ${x.text}`))) : null,
      h('p', { class: 'bk-sub', style: 'margin: 4px 0 0;' }, r.chosen === 'auto'
        ? 'Auto: real time while each of Cloudflare\'s three daily limits is under 50%; from 50% of any of them, your devices sync through your Google Drive (changes arrive within a few seconds). If Cloudflare stops answering, Google Drive takes over too. The other parts stop only for the limits they use (below).'
        : r.chosen === 'drive' ? 'Google Drive only: Cloudflare is not used for sync at all. This holds for all your devices (each follows within 5 minutes) until you choose another speed.'
          : `Your choice lasts until ${meterResetAt()} (when Cloudflare's limits start again), then Auto again.`));
    if (syncSecRef) syncSecRef.setNote(!signed ? '' : r.route === 'paused' ? 'paused' : r.route === 'drive' ? (r.chosen === 'drive' ? 'Google Drive only' : 'via Google Drive') : 'real time');
  };
  const offRoute = bus.on('sync-route', () => drawSpeed());

  // Cloudflare's free daily limits, as Cloudflare itself counts them (all users together).
  const cfUsageBox = h('div', { class: 'field meter', style: 'margin: 8px 0 12px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px;' });
  const drawCfUsage = () => {
    const m = lastMeter();
    const lastErrMsg = health.err?.msg || '';
    const isQuotaExceeded = /free daily limit is used up|free tier daily limit|Exceeded allowed rows/.test(lastErrMsg);
    const whyNot = !m ? 'checking…'
      : m.why === 'offline' ? 'not known (no internet)'
        : m.why === 'no-key' ? 'not known (the sync service has no Cloudflare key yet)'
          : m.why === 'no-answer' ? 'not known (the sync service did not answer)' : 'not known (Cloudflare did not give it)';
    const kids = [h('b', { style: 'font-size: 13px; display: block; margin-bottom: 4px;' }, 'Cloudflare free limits today (all users):')];
    for (const x of meterParts(m)) {
      const pct = x.pct == null ? 0 : Math.min(100, x.pct);
      kids.push(
        h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; margin-top: 6px;' },
          h('span', { style: 'font-size: 12.5px;' }, x.name[0].toUpperCase() + x.name.slice(1)),
          h('span', { class: 'bk-sub meter-fig' }, x.pct == null ? whyNot : `${shortNum(x.used)} of ${shortNum(x.limit)} (${x.pct < 1 ? x.pct.toFixed(1) : Math.floor(x.pct)}%)`)
        ),
        h('div', { class: 'usage-bar', style: 'margin: 4px 0;' },
          h('div', { class: 'usage-fill' + (x.pct == null ? ' none' : x.pct >= 80 ? ' warn' : x.pct >= 50 ? ' mid' : ''), style: { width: (x.pct == null ? 0 : Math.max(pct, 1)) + '%' } }))
      );
    }
    const ago = m && m.at ? Math.max(0, Math.round((Date.now() - m.at) / 60000)) : null;
    kids.push(h('div', { class: 'bk-sub', style: 'font-size: 11.5px; color: var(--muted); margin-top: 4px;' },
      (ago == null ? '' : `Cloudflare's own figures, ${ago < 1 ? 'just now' : ago + ' min old'} (they run a few minutes behind). `) +
      `Starts again at ${meterResetAt()} (00:00 UTC). A message appears at 50% and 80%.`));
    if (isQuotaExceeded) kids.push(h('div', { style: 'margin-top: 8px; padding: 6px 10px; background: rgba(224, 49, 49, 0.12); border-left: 3px solid #e03131; border-radius: 4px; font-size: 12px; color: #ff6b6b; line-height: 1.4;' },
      `⚠️ Cloudflare's free limit for today is used up. Your writing is safe on this device and syncs again after ${meterResetAt()}.`));
    cfUsageBox.replaceChildren(...kids);
  };
  drawCfUsage();
  if (session && !cfg.off) readMeter().catch(() => {});
  const offCfUsage = bus.on('meter', () => drawCfUsage());

  // A bar with its words: pct null = under way, how far not known (sent in one go).
  const progressRow = (pct, text) => [h('div', { class: 'bk-sub', style: 'margin-top: 6px;' }, text),
    h('div', { class: 'usage-bar', style: 'margin: 4px 0;' }, h('div', { class: 'usage-fill' + (pct == null ? ' u-wait' : ''), style: { width: (pct == null ? 100 : Math.max(1, Math.min(100, pct))) + '%' } }))];
  const driveLine = t => {
    const what = t.dir === 'up' ? 'Sending' : 'Getting';
    if (t.whole || t.pct == null) return progressRow(null, `${what} "${t.name}"${t.size ? ' (' + fmtBytes(t.size) + (t.whole ? ', in one go' : '') + ')' : ''}…`);
    return progressRow(t.pct, [`${what} "${t.name}": ${fmtBytes(t.done)} of ${fmtBytes(t.size)} (${Math.floor(t.pct)}%)`,
      t.bps ? fmtSpeed(t.bps) : '', fmtLeft(t.size - t.done, t.bps)].filter(Boolean).join(' · '));
  };

  // This device's own meters (meters.js): data Inkleaf used, speed, memory, Google Drive transfers, on-screen meter.
  const deviceBox = h('div', { class: 'field device-meters', style: 'margin: 8px 0 12px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px;' });
  const drawDevice = () => {
    const d = dataNow(), sp = speedNow(), mem = memoryNow(), dr = driveNow().filter(t => t.kind !== 'annotated');
    const row = (label, value) => h('div', { class: 'row', style: 'justify-content: space-between; align-items: baseline; margin-top: 4px; gap: 10px;' },
      h('span', { style: 'font-size: 12.5px;' }, label), h('span', { class: 'bk-sub meter-fig', style: 'text-align: right;' }, value));
    const head = t => h('b', { style: 'font-size: 13px; display: block; margin-top: 10px;' }, t);
    const note = t => h('div', { class: 'bk-sub', style: 'font-size: 11.5px; color: var(--muted); margin-top: 4px;' }, t);
    const ud = x => `↑ ${fmtBytes(x.up)} sent · ↓ ${fmtBytes(x.down)} received`;
    const speedOf = x => x ? `${fmtSpeed(x.bps)} (${fmtAgo(x.at)}, on ${fmtBytes(x.bytes)})` : 'not measured yet';
    deviceBox.replaceChildren(...[
      h('b', { style: 'font-size: 13px; display: block;' }, 'Data Inkleaf used on this device'),
      row('Today', ud(d.today)), row('This month', ud(d.month)), row('Since Inkleaf opened', ud(d.session)),
      note('Counted by Inkleaf itself: sync, live sharing, Google Drive and AI. Not counted: downloading a new version of Inkleaf, and what other apps use.'),
      head("Speed (measured on Inkleaf's own transfers)"),
      row('Sending', speedOf(sp.up)), row('Receiving', speedOf(sp.down)),
      sp.guess ? row("Chrome's own estimate", 'about ' + fmtSpeed(sp.guess) + ' receiving') : null,
      note('Measured on transfers of 128 KB or more, so no data is used just for measuring.'),
      head('Memory'),
      row('Drawn pages', `${fmtBytes(mem.pages)} (${mem.canvases} canvas${mem.canvases === 1 ? '' : 'es'})`),
      row('JavaScript', mem.js ? fmtBytes(mem.js) + (mem.jsLimit ? ' of ' + fmtBytes(mem.jsLimit) + ' allowed' : '') : 'not given by this browser'),
      row('This device', mem.device ? `about ${mem.device} GB RAM (Chrome's rounded figure)` : 'not given by this browser'),
      note(mem.js ? "Chrome rounds its JavaScript figure. Drawn pages are counted by Inkleaf itself; they are what fills a device's memory."
        : "This browser gives web apps no memory figure (Chrome on iPad never does). Drawn pages are counted by Inkleaf itself; they are what fills an iPad's memory."),
      dr.length ? head('Google Drive now') : null,
      ...dr.flatMap(driveLine),
      h('div', { class: 'row', style: 'align-items: center; gap: 8px; margin-top: 10px; flex-wrap: wrap;' },
        h('label', { class: 'chip check' + (badgeOn() ? ' on' : ''), style: 'cursor: pointer;' },
          h('input', { type: 'checkbox', checked: badgeOn(), hidden: true, onchange: e => { setBadgeOn(e.target.checked); drawDevice(); } }),
          'Small meter on screen'),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { resetData(); drawDevice(); } }, 'Reset data counts'))
    ].filter(Boolean));
  };
  drawDevice();
  const deviceT = setInterval(() => { if (!deviceBox.isConnected) { clearInterval(deviceT); return; } drawDevice(); }, 2000);

  // Annotated PDFs in Google Drive (folder Inkleaf > Annotated PDFs): on/off for this device, progress, Update now.
  const annBox = h('div', { class: 'field annotated', style: 'margin: 8px 0 12px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px;' });
  const annSec = sec('drive', 'Annotated PDFs in Google Drive', false, annBox);
  const drawAnn = () => {
    const a = annotatedStatus();
    const ago = a.last ? Math.max(0, Math.round((Date.now() - a.last) / 60000)) : null;
    const line = !session || cfg.off ? 'Needs sync to be signed in.'
      : !a.linked ? 'Google Drive is not linked on this sign-in (see Storage and limits).'
        : !a.on ? 'Off on this device.'
          : a.running ? (a.total ? `Making ${Math.min(a.done + 1, a.total)} of ${a.total}${a.current ? ': "' + a.current + '"' : ''}…` : 'Checking which notebooks changed…')
            : a.last ? `Up to date ${ago < 1 ? 'just now' : ago + ' min ago'}${a.made ? ` (${a.made} made)` : ''}. Checked again after you close a notebook, and every 20 minutes.`
              : 'Starts a minute after Inkleaf opens, and after you close a notebook.';
    const notes = [];
    if (a.all != null && session && !cfg.off && a.linked) notes.push(a.all && a.inDrive >= a.all ? `In Google Drive: all ${a.all} notebook${a.all === 1 ? '' : 's'}, up to date.` : `In Google Drive: ${a.inDrive} of ${a.all} notebook${a.all === 1 ? '' : 's'} up to date.`);
    if (a.waiting) notes.push(`${a.waiting} notebook${a.waiting === 1 ? '' : 's'} wait${a.waiting === 1 ? 's' : ''} for ${a.waiting === 1 ? 'its' : 'their'} PDF to arrive on this device.`);
    // While a notebook is made: a bar for its pages, then one for sending it to Drive.
    const sendingNow = driveNow().find(t => t.kind === 'annotated');
    const bars = !a.running ? []
      : a.step === 'making' && a.pgs ? progressRow(a.pg / a.pgs * 100, `Making the PDF: ${a.pg} of ${a.pgs} pages`)
        : sendingNow ? driveLine({ ...sendingNow, name: a.current }) : [];
    const crashedNote = a.crashed ? h('div', { class: 'bk-sub ann-crashed' },
      `Left out on this device: ${a.crashedNames.map(n => '"' + n + '"').join(', ')} (Inkleaf stopped twice while making ${a.crashed === 1 ? 'it' : 'them'}). `,
      h('button', { class: 'btn sm', type: 'button', disabled: a.running, onclick: () => { annRetry(); } }, 'Try again')) : null;
    annSec.setNote(!session || cfg.off || !a.linked || !a.on ? 'off' : a.running ? 'working…' : a.crashed ? `${a.crashed} left out`
      : a.all != null ? `${a.inDrive} of ${a.all} up to date` : '');
    annBox.replaceChildren(...[ // (a null here would show as the word "null")
      h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; margin-bottom: 4px;' },
        h('label', { class: 'chip check' + (a.on ? ' on' : ''), style: 'cursor: pointer;' },
          h('input', { type: 'checkbox', checked: a.on, hidden: true, onchange: e => { setAnnotatedOn(e.target.checked); drawAnn(); } }),
          'Annotated PDFs in Google Drive'),
        a.on && session && !cfg.off && a.linked ? h('button', { class: 'btn sm', type: 'button', disabled: a.running, onclick: () => { annotatedPass({ now: true }); } }, a.running ? 'Working…' : 'Update now') : null),
      h('p', { class: 'modal-text small', style: 'margin: 4px 0;' }, 'Every notebook with your writing on it, as a PDF in your Drive folder Inkleaf > Annotated PDFs, to open or share without Inkleaf.'),
      h('div', { class: 'bk-sub ann-line' }, line),
      ...bars,
      ...notes.map(n => h('div', { class: 'bk-sub' }, n)),
      crashedNote,
      a.err ? h('div', { class: 'bk-sub warn' }, 'Last problem: ' + a.err.msg) : null
    ].filter(Boolean));
  };
  drawAnn();
  const offAnn = bus.on('annotated', () => drawAnn());
  const offMeters = bus.on('meters', () => { if (annotatedStatus().running) drawAnn(); drawDevice(); });

  // Owner-only user manager (add/remove allowed emails without opening Cloudflare)
  const allowedUsersBox = h('div', { class: 'allowed-users' });
  const allowedSec = sec('allowed', 'Allowed users', false, allowedUsersBox);
  allowedSec.hidden = true;
  async function drawAllowedUsers() {
    try {
      const r = await call('/admin/users');
      const data = await r.json();
      const envSet = new Set(data.envUsers || []);
      const all = [...new Set([...(data.envUsers || []), ...(data.extraUsers || [])])];
      const inp = h('input', {
        type: 'email', class: 'inp sm', placeholder: "Friend's Gmail address (e.g. friend@gmail.com)",
        style: 'flex: 1;'
      });
      const addUser = async () => {
        const email = inp.value.trim().toLowerCase();
        if (!email || !email.includes('@')) { toast('Please enter a valid email address.'); inp.focus(); return; }
        try {
          await call('/admin/users', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
          });
          toast(`Added ${email}. They can sign in now.`);
          drawAllowedUsers();
        } catch (err) {
          toast(err.serverMessage || err.message || 'Could not add user');
        }
      };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addUser(); } });
      allowedUsersBox.replaceChildren(
        h('p', { class: 'modal-text small', style: 'margin-bottom: 8px;' }, 'Add or remove friends who can sign in to this sync server without opening Cloudflare.'),
        h('div', { class: 'row', style: 'gap: 8px; margin-bottom: 10px;' },
          inp,
          h('button', { class: 'btn sm primary', type: 'button', onclick: addUser }, 'Add user')
        ),
        ...all.map(email => {
          const isOwnerEmail = email === data.owner;
          const inCloudflare = envSet.has(email);
          return h('div', { class: 'allowed-row' },
            h('span', { class: 'allowed-email' }, email),
            h('span', { class: 'allowed-tag' }, isOwnerEmail ? 'Owner' : inCloudflare ? 'Cloudflare' : 'Added here'),
            !inCloudflare ? h('button', {
              class: 'btn sm', type: 'button',
              onclick: async () => {
                if (!await confirmBox('Remove user', `Stop allowing ${email} to sign in?`, 'Remove', true)) return;
                try {
                  await call('/admin/users', {
                    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
                  });
                  toast(`Removed ${email}`);
                  drawAllowedUsers();
                } catch (err) {
                  toast(err.serverMessage || err.message || 'Could not remove user');
                }
              }
            }, 'Remove') : null
          );
        })
      );
      allowedSec.setTitle(`Allowed users (${all.length})`);
      allowedSec.hidden = false;
    } catch {
      allowedSec.hidden = true;
    }
  }

  // How much of Cloudflare's total 5 GB storage and this person's share is used, plus Google Drive status.
  const usage = h('div', { class: 'usage', hidden: true });
  const limitsSec = sec('limits', 'Storage and limits', false, usage, cfUsageBox);
  if (session && !cfg.off && navigator.onLine) {
    call('/me').then(r => r.json()).then(j => {
      if (j.cfCallsToday != null || j.cfTotalToday != null) {
        updateCfUsageFromServer(j.cfCallsToday, j.cfLimit, true, j.cfTotalToday, j.usageUsers);
      }
      if (j.ocrCallsToday != null || j.ocrTotalToday != null) {
        updateHwUsageFromServer(j.ocrCallsToday, j.ocrLimit, j.ocrTotalToday, j.usageUsers);
      }
      if (j.isOwner) drawAllowedUsers();
      const fmt = b => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : b >= 1048576 ? Math.round(b / 1048576) + ' MB' : Math.max(0, Math.round(b / 1024)) + ' KB');
      const quota = Number(j.quota) || 500 * 1048576, used = Number(j.bytes) || 0;
      const totalAll = Number(j.totalBytesAll) || used;
      const cfLimit = Number(j.cfStorageLimit) || 5 * 1024 * 1048576;
      const totalPct = Math.min(100, totalAll / cfLimit * 100);
      const myPct = Math.min(100, used / quota * 100);
      usage.replaceChildren(
        h('div', { class: 'field', style: 'margin: 8px 0 10px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px;' },
          h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; margin-bottom: 4px;' },
            h('b', { style: 'font-size: 13px;' }, 'Cloudflare Storage (All users):'),
            h('span', { class: 'bk-sub' }, `${fmt(totalAll)} / ${fmt(cfLimit)} (${totalPct < 1 ? totalPct.toFixed(1) : Math.round(totalPct)}%)`)
          ),
          h('div', { class: 'usage-bar', style: 'margin: 6px 0;' },
            h('div', { class: 'usage-fill' + (totalPct > 85 ? ' warn' : ''), style: { width: Math.max(totalPct, 0.5) + '%' } })
          ),
          renderUserUsagePills(j.usageUsers, u => u.bytes, fmt),
          h('div', { class: 'bk-sub', style: 'font-size: 11.5px; color: var(--muted); margin-top: 4px;' },
            `Your share cap: ${fmt(used)} of ${fmt(quota)} (${myPct < 1 ? myPct.toFixed(1) : Math.round(myPct)}%) · Free plan total: 5 GB`
          )
        ),
        j.drive
          ? h('div', null,
            h('p', { class: 'modal-text small' }, 'Large files (500 MB+) and daily full backups are stored in your Google Drive. Smaller PDFs and writing sync through Cloudflare for quick access.'),
            visibleOk === false ? h('p', { class: 'modal-text small' }, 'To put PDFs in the visible Inkleaf folder, Google needs one more permission:', ' ', h('button', { class: 'btn sm', type: 'button', onclick: async () => { m.close(); try { await signIn(); toast('Done. PDFs are copied to the Inkleaf folder in your Drive.', 3500); syncNow(false); } catch (e) { fail(e, true); } } }, 'Link Google Drive again')) : '')
          : h('div', null,
            h('p', { class: 'modal-text small' }, 'Your Google Drive is not linked yet, so files stay on the sync service. Sign in again to keep large files and a daily full copy in your Google Drive.'),
            h('button', { class: 'btn sm', type: 'button', onclick: async () => { m.close(); try { await signIn(); toast('Google Drive linked. Files move there in the background.', 3500); syncNow(false); } catch (e) { fail(e, true); } } }, 'Link Google Drive')),
        totalPct > 85 || myPct > 85 ? h('p', { class: 'modal-text small' }, 'Nearly full. Removing notebooks you no longer need (and emptying the bin) frees space.') : '');
      usage.hidden = false;
      limitsSec.setNote(!j.drive || visibleOk === false ? 'Google Drive not linked' : totalPct > 85 || myPct > 85 ? 'nearly full' : '');
    }).catch(() => {});
  }
  const who = session && !cfg.off
    ? `This device is signed in as ${session.email}. It stays signed in; nothing needs doing again.`
    : cfg.off ? 'Sync is turned off on this device.' : 'This device is not signed in yet.';
  // Handwriting search row and status
  const hwBox = h('div', { class: 'hw-settings', style: 'margin: 10px 0 16px;' });
  const drawHw = () => {
    const on = hwOn();
    const st = hwStatus;
    const curPref = getHwModelConfig();
    const activeModel = getActiveHwModel();
    const activeName = formatModelName(activeModel);
    const txt = !on ? 'Turn on to search handwritten notes by typing in the find bar.'
      : st.err ? `Status: ${st.err}`
      : st.state === 'working' ? `Reading handwriting with ${activeName} (${st.left} left)...`
      : `Ready. Active model: ${activeName} (${curPref === 'auto' ? 'Auto best tier' : 'Custom locked'}) with offline sync.`;
    const gemKey = localStorage.getItem('inkleaf.geminiKey') || '';
    const hw = getHwUsage();
    const totalHw = Math.max(hw.totalCalls || 0, hw.calls || 0);
    const pct = Math.min(100, Math.round((totalHw / (hw.limit || 1500)) * 100));

    const keyInp = h('input', {
      type: 'password', class: 'inp sm', placeholder: 'Optional Gemini API Key (or leave blank for Cloudflare)', value: gemKey,
      style: 'margin-top: 4px; width: 100%;',
      onchange: e => {
        const val = e.target.value.trim();
        if (val) localStorage.setItem('inkleaf.geminiKey', val);
        else localStorage.removeItem('inkleaf.geminiKey');
        pushUserSettings({ geminiKey: val });
      }
    });

    const modelSelect = h('select', {
      class: 'inp sm',
      style: 'margin-top: 4px; width: 100%;',
      onchange: e => {
        setHwModel(e.target.value);
        drawHw();
        pushUserSettings({ geminiModel: e.target.value });
      }
    }, [
      h('option', { value: 'auto', selected: curPref === 'auto' || !curPref }, 'Auto (Best Available: Hydrogen ➔ Flash fallback) — Recommended'),
      h('option', { value: 'gemini-4-hydrogen', selected: curPref === 'gemini-4-hydrogen' }, 'Gemini 4 Hydrogen (Ultra-fast · Low latency)'),
      h('option', { value: 'gemini-3.8-flash', selected: curPref === 'gemini-3.8-flash' }, 'Gemini 3.8 Flash (Latest · deep reasoning)'),
      h('option', { value: 'gemini-3.8-flash-lite', selected: curPref === 'gemini-3.8-flash-lite' }, 'Gemini 3.8 Flash Lite (Fast reasoning)'),
      h('option', { value: 'gemini-3.7-flash', selected: curPref === 'gemini-3.7-flash' }, 'Gemini 3.7 Flash'),
      h('option', { value: 'gemini-3.7-flash-lite', selected: curPref === 'gemini-3.7-flash-lite' }, 'Gemini 3.7 Flash Lite'),
      h('option', { value: 'gemini-3.6-flash', selected: curPref === 'gemini-3.6-flash' }, 'Gemini 3.6 Flash'),
      h('option', { value: 'gemini-3.6-flash-lite', selected: curPref === 'gemini-3.6-flash-lite' }, 'Gemini 3.6 Flash Lite'),
      h('option', { value: 'gemini-3.5-flash', selected: curPref === 'gemini-3.5-flash' }, 'Gemini 3.5 Flash'),
      h('option', { value: 'gemini-3.5-flash-lite', selected: curPref === 'gemini-3.5-flash-lite' }, 'Gemini 3.5 Flash Lite (Low quota & fast)')
    ]);

    const activeModelBadge = h('div', { class: 'bk-sub', style: 'font-size: 11px; margin-top: 4px; color: var(--muted);' },
      `Active now: ${activeModel}${curPref === 'auto' && activeModel !== 'gemini-4-hydrogen' ? ' (auto fallback)' : ''} · Fallback path: 4 ➔ 3.8 ➔ 3.7 ➔ 3.6 ➔ 3.5 ➔ Cloudflare`
    );

    const limitInp = h('input', {
      type: 'number', class: 'inp sm', min: '10', max: '10000', step: '50',
      value: String(hw.limit || 1500),
      style: 'width: 85px; text-align: center;',
      onchange: e => {
        setHwLimit(parseInt(e.target.value, 10));
        drawHw();
      }
    });

    const usageCard = h('div', { class: 'field', style: 'margin-top: 10px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px;' },
      h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; margin-bottom: 4px;' },
        h('b', { style: 'font-size: 13px;' }, 'Daily AI Request Usage (All users):'),
        h('span', { class: 'bk-sub' }, `${totalHw.toLocaleString()} / ${(hw.limit || 1500).toLocaleString()} requests`)
      ),
      h('div', { class: 'usage-bar', style: 'margin: 6px 0;' },
        h('div', { class: 'usage-fill' + (pct > 85 ? ' warn' : ''), style: { width: Math.max(pct, 1) + '%' } })
      ),
      renderUserUsagePills(hw.users, u => u.ocrCalls, n => n.toLocaleString()),
      h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; font-size: 12px; color: var(--muted); margin-top: 4px;' },
        h('span', null, `Cumulative across all users · ${hw.pages || 0} pages read here today`),
        h('div', { class: 'row', style: 'align-items: center; gap: 6px;' },
          h('span', null, 'Daily limit:'),
          limitInp
        )
      )
    );

    hwBox.replaceChildren(
      ...[
        h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; margin-bottom: 6px;' },
          h('label', { class: 'chip check' + (on ? ' on' : ''), style: 'cursor: pointer;' },
            h('input', {
              type: 'checkbox', checked: on, hidden: true,
              onchange: e => {
                setHwOn(e.target.checked);
                drawHw();
              }
            }),
            'Search handwriting'
          ),
          on ? h('span', { class: 'hw-ai-badge', style: 'position: static; transform: none;' }, activeName)
             : h('span', { class: 'bk-sub' }, 'Disabled')
        ),
        h('p', { class: 'modal-text small', style: 'margin-bottom: 6px;' }, txt),
        on ? h('div', { class: 'field', style: 'margin-top: 6px;' },
          h('label', { class: 'small' }, 'Handwriting AI Model:'),
          modelSelect,
          activeModelBadge
        ) : null,
        on ? h('div', { class: 'field', style: 'margin-top: 8px;' },
          h('label', { class: 'small' }, 'Direct Gemini API Key (optional):'),
          keyInp,
          h('span', { class: 'bk-sub' }, 'Leave blank to use your Cloudflare server automatically.')
        ) : null,
        on ? usageCard : null
      ].filter(Boolean)
    );
  };
  drawHw();

  const offUsage = bus.on('hw-usage', () => drawHw());
  const offHwStatus = bus.on('hw-status', () => drawHw());
  const offModelChanged = bus.on('hw-model-changed', () => drawHw());

  // Deep AI Indexing card inside Settings (zero-Cloudflare offline Study Packs + Drive bundle sync)
  const deepCard = h('div', { class: 'di-card' });
  let deepSecRef = null;
  const fmtDeepCountdown = ms => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    return hrs ? `${hrs}h ${mins}m` : `${mins}m`;
  };
  const drawDeepCard = () => {
    const st = getDeepStatus();
    const hasKey = !!(localStorage.getItem('inkleaf.geminiKey') || '').trim();
    const pct = Math.min(100, Math.round(st.usedPct || 0));
    const fillCls = 'di-fill' + (st.usedPct >= st.capPct ? ' warn' : st.usedPct >= 60 ? ' mid' : '');
    const statusLine = !hasKey
      ? 'Add your Gemini API key above (Handwriting search) to build offline Study Packs.'
      : st.state === 'working'
        ? `Indexing "${st.currentDocTitle}" (p. ${st.currentPageNum}) · ${st.done} done, ${st.left} left`
        : st.state === 'paused' || st.state === 'error'
          ? (st.err || 'Paused.')
          : `Ready · ${st.usedCalls}/${st.limit} calls (${st.capPct}% cap) · PT reset in ${fmtDeepCountdown(st.msUntilReset)}`;
    if (deepSecRef) {
      deepSecRef.setNote(st.state === 'working' ? 'indexing…' : st.state === 'paused' ? 'paused' : hasKey ? `${pct}% used` : 'needs key');
    }
    deepCard.replaceChildren(
      h('div', { class: 'row', style: 'align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;' },
        h('b', { style: 'font-size: 13px;' }, 'Offline Study Packs & Pre-OCR'),
        h('span', { class: 'di-badge' }, '0 Cloudflare calls')
      ),
      h('div', { class: 'di-sub' }, statusLine),
      h('div', { class: 'di-meter' },
        h('div', { class: 'di-bar' }, h('div', { class: fillCls, style: { width: Math.max(pct, 1) + '%' } }))
      ),
      h('div', { class: 'row', style: 'gap: 8px; flex-wrap: wrap; margin-top: 4px;' },
        h('button', {
          class: 'btn sm primary', type: 'button',
          onclick: () => openDeepIndexStudio()
        }, 'Open Deep Indexing Studio'),
        h('button', {
          class: 'btn sm' + (st.running ? ' danger' : ''), type: 'button',
          onclick: () => { if (st.running) stopDeepIndexing(); else startDeepIndexing(); }
        }, st.running ? 'Stop' : 'Start indexing')
      )
    );
  };
  const offDeepStatus = bus.on('deep-status', () => drawDeepCard());
  const offDeepPins = bus.on('deep-pins', () => drawDeepCard());

  const syncSec = sec('sync', 'Live sync', true,
    h('p', { class: 'modal-text' },
      'Notes are always kept on this device, so they open instantly and work offline. With sync on, every change is also ',
      'sent to Inkleaf\'s own sync service (on Cloudflare) and appears on your other devices within a second or two.'),
    h('p', { class: 'modal-text small' }, who),
    speedBox,
    healthEl,
    h('div', { class: 'row' },
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => { await turnOn(); m.close(); syncNow(true); }
      }, session && !cfg.off ? 'Sync now' : 'Sign in with Google'),
      session ? h('button', {
        class: 'btn', type: 'button',
        onclick: async () => { if (await doSignOut()) m.close(); }
      }, 'Sign out') : null),
    h('p', { class: 'modal-text small' }, last ? 'Last synced ' + new Date(last).toLocaleString() : 'Not synced yet on this device.'));
  syncSecRef = syncSec;
  speedKey = '';
  drawSpeed();

  const lookBox = h('div', { class: 'look-box' });
  const lookSec = sec('look', 'Appearance', false, lookBox);
  const drawLook = () => {
    const cur = getAppearance();
    lookSec.setNote(`${cur.theme[0].toUpperCase() + cur.theme.slice(1)} · ${(ACCENTS.find(a => a.id === cur.accent) || ACCENTS[0]).label}`);
    lookBox.replaceChildren(
      chipGroup('Theme', [
        { v: 'auto', label: 'Auto (System)' },
        { v: 'light', label: 'Light' },
        { v: 'dark', label: 'Dark' }
      ], cur.theme, v => { applyAppearance({ theme: v }); drawLook(); }),
      chipGroup('Accent colour', ACCENTS.map(a => ({ v: a.id, label: a.label, swatch: a.swatch })), cur.accent, v => { applyAppearance({ accent: v }); drawLook(); })
    );
  };
  drawLook();
  const deepSec = sec('deep', 'Deep AI Indexing', true, deepCard);
  deepSecRef = deepSec;
  drawDeepCard();
  const m = modal({
    title: 'Settings (' + APP_VER + ')',
    wide: true,
    onClose: () => { offUsage(); offHwStatus(); offModelChanged(); offDeepStatus(); offDeepPins(); offCfUsage(); offAnn(); offMeters(); offRoute(); clearInterval(deviceT); },
    body: h('div', null,
      h('div', {
        class: 'row',
        style: 'align-items: center; justify-content: space-between; padding: 10px 14px; background: var(--surface-2); border-radius: 10px; margin-bottom: 12px;'
      },
        h('div', null,
          h('div', { style: 'font-weight: 600; font-size: 14.5px;' }, 'Inkleaf ' + APP_VER),
          h('div', { class: 'bk-sub', style: 'margin-top: 2px;' }, 'Handwriting notes · Real-time sync · PWA')
        ),
        h('button', {
          class: 'btn sm', type: 'button',
          title: 'Update or reload app cache',
          onclick: () => {
            if ('serviceWorker' in navigator) {
              navigator.serviceWorker.getRegistrations().then(regs => {
                for (const r of regs) r.update();
              });
            }
            location.reload();
          }
        }, 'Check for updates')
      ),
      accountCard,
      lookSec,
      syncSec,
      devicesSec,
      allowedSec,
      annSec,
      limitsSec,
      sec('hw', 'Handwriting search', false,
      h('p', { class: 'modal-text' },
        'Search your handwritten notes as you type. Uses fast Cloud AI (Gemini Flash) with 1 call per page when online, and syncs search index across devices.'),
      hwBox),
      deepSec,
      sec('device', 'This device: data, speed, memory', false,
      deviceBox),
      sec('backup', 'Backup file', false,
      h('p', { class: 'modal-text' }, 'Save every notebook into one file, or restore one. Useful for moving notes without sync.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: exportBackup }, 'Save backup'),
        h('button', { class: 'btn', type: 'button', onclick: () => fileInp.click() }, 'Restore backup'),
        fileInp)),
      sec('autobk', 'Automatic backups', false,
      h('p', { class: 'modal-text' },
        'Once a week Inkleaf keeps a snapshot of every notebook by itself: the last 3 on this device and, with sync on, the last 8 on the sync service. ',
        'If something gets lost or damaged, you can bring a notebook back from a snapshot as a copy.'),
      h('p', { class: 'modal-text small' }, 'Snapshots hold your pages and writing. Imported PDFs and pictures are not duplicated in them; they stay with the library.'),
      bkList,
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: async e => { const b = e.currentTarget; b.disabled = true; await autoBackup(true); b.disabled = false; fillBk(); } }, 'Back up now'))),
      h('div', { style: 'margin-top: 24px; padding-top: 14px; border-top: 1px solid var(--line); text-align: center; color: var(--muted); font-size: 12.5px;' },
        'Inkleaf ' + APP_VER + ' · Build 2026.11'
      )
    )
  });
  fillBk();
}

// ---------------------------------------------------------------- automatic backups
const BK_EVERY = 7 * 864e5, BK_LOCAL = 3, BK_CLOUD = 8;
let bkBusy = false;

// Snapshots on the sync service, newest first.
async function cloudBackups() {
  const j = await (await call('/list/b')).json();
  return (j.items || []).map(it => {
    let info = {};
    try { info = JSON.parse(it.info || '{}'); } catch { /* none */ }
    return { item: it, t: parseInt(it.id, 10) || 0, bytes: it.size, docs: Number(info.docs) || 0 };
  }).filter(f => f.t).sort((a, b) => b.t - a.t);
}

// Takes a snapshot when a week has passed since the last one (or when forced), and copies the newest to the service.
export async function autoBackup(force) {
  if (bkBusy) return;
  bkBusy = true;
  try {
    const list = (await db.getMeta('autobk')) || []; // [{t, docs, bytes, drive}], oldest first
    const last = Math.max(list.length ? list[list.length - 1].t : 0, (await db.getMeta('autobkHold')) || 0);
    if (force || Date.now() - last >= BK_EVERY) {
      const [folders, docs, pages] = await Promise.all(['folders', 'docs', 'pages'].map(s => db.all(s)));
      const live = r => !r.deleted;
      const guestIds = new Set(docs.filter(isGuestDoc).map(d => d.id));
      const D = docs.filter(d => live(d) && !guestIds.has(d.id));
      const P = pages.filter(p => live(p) && !guestIds.has(p.docId));
      if (D.some(d => !d.sys)) {
        const t = Date.now();
        const text = JSON.stringify({
          app: 'inkleaf', version: 1, kind: 'auto', exported: t,
          folders: folders.filter(live), docs: D.map(({ thumb, ...d }) => d), pages: P
        });
        await db.setMeta('autobk:' + t, text);
        // The service name gets a random tail, so two devices backing up in the same millisecond do not overwrite each other.
        list.push({ t, id: t + '-' + Math.random().toString(36).slice(2, 8), docs: D.filter(d => !d.sys && !d.trashed).length, bytes: text.length });
        while (list.length > BK_LOCAL) { const old = list.shift(); await db.setMeta('autobk:' + old.t, null); }
        await db.setMeta('autobk', list);
      }
    }
    const latest = list[list.length - 1];
    if (latest && !latest.cloud && cloudOk()) {
      const text = await db.getMeta('autobk:' + latest.t);
      await exclusive(async () => {
        const raw = new TextEncoder().encode(text);
        const bytes = canZip ? await pipe(raw, new CompressionStream('gzip')) : raw;
        await putBlob('b', latest.id || String(latest.t), bytes, { info: JSON.stringify({ docs: latest.docs }), gz: canZip });
        for (const f of (await cloudBackups()).slice(BK_CLOUD)) await removeBlob('b', f.item.id).catch(() => {});
      });
      latest.cloud = true;
      await db.setMeta('autobk', list);
    }
    await driveDaily(force);
  } catch (e) {
    console.warn('Automatic backup failed', e);
  } finally {
    bkBusy = false;
  }
}

// A whole copy of every notebook (folders, notebooks, pages and writing) goes to the person's own Google Drive
// once a day, and the last 30 are kept there. With the PDFs and pictures already in Drive, Drive holds a complete
// copy of the library, independent of the sync service.
const DRIVE_EVERY = 864e5, DRIVE_KEEP = 30;
async function driveBackups() {
  const q = encodeURIComponent("name contains 'zbackup' and trashed = false");
  const j = await (await drive(`/drive/v3/files?spaces=appDataFolder&pageSize=200&q=${q}&fields=files(id,name,size,description)`)).json();
  return (j.files || [])
    .map(f => ({ id: f.id, t: Number((/^zbackup-(\d+)/.exec(f.name) || [])[1]) || 0, bytes: Number(f.size) || 0, docs: Number(f.description) || 0 }))
    .filter(f => f.t).sort((a, b) => b.t - a.t);
}
async function driveDaily(force) {
  if (!ready() || !(await driveToken().catch(() => null))) return;
  const last = (await db.getMeta('driveCopy')) || 0;
  if (!force && Date.now() - last < DRIVE_EVERY) return;
  const [folders, docs, pages] = await Promise.all(['folders', 'docs', 'pages'].map(s => db.all(s)));
  const live = r => !r.deleted;
  const guestIds = new Set(docs.filter(isGuestDoc).map(d => d.id));
  const D = docs.filter(d => live(d) && !guestIds.has(d.id));
  const P = pages.filter(p => live(p) && !guestIds.has(p.docId));
  if (!D.some(d => !d.sys)) return;
  const t = Date.now();
  const text = JSON.stringify({ app: 'inkleaf', version: 1, kind: 'auto', exported: t, folders: folders.filter(live), docs: D.map(({ thumb, ...d }) => d), pages: P });
  await driveUpload(null, new Blob([text]), 'application/json', String(D.filter(d => !d.sys && !d.trashed).length), `zbackup-${t}.json`);
  for (const f of (await driveBackups()).slice(DRIVE_KEEP)) await drive('/drive/v3/files/' + f.id, { method: 'DELETE' }).catch(() => {});
  await db.setMeta('driveCopy', t);
}

// Bring one notebook back from a snapshot, as a new notebook beside whatever is in the library now.
async function restoreCopy(data, d) {
  const t = Date.now(), id = uid();
  const byId = new Map((data.pages || []).map(p => [p.id, p]));
  const pages = (d.pages || []).map(pid => byId.get(pid)).filter(p => p && !p.trashed).map(p => ({
    ...p, id: uid(), docId: id, dels: {}, modified: t, items: (p.items || []).map(it => ({ ...it, id: uid(), m: t }))
  }));
  if (!pages.length) { toast('That notebook had no pages in this snapshot.'); return; }
  const copy = { ...d, id, title: d.title + ' (restored)', folderId: null, pages: pages.map(p => p.id), created: t, modified: t };
  delete copy.trashed;
  delete copy.journal;
  await db.putMany('pages', pages);
  await db.put('docs', copy);
  bus.emit('synced');
  toast(`"${copy.title}" is in your library`, 3200);
}

function snapshotDialog(text, when) {
  let data;
  try { data = JSON.parse(text); } catch { toast('That snapshot could not be read.'); return; }
  const docs = (data.docs || []).filter(d => !d.sys).sort((a, b) => a.title.localeCompare(b.title));
  modal({
    title: 'Snapshot from ' + when,
    body: h('div', null,
      h('p', { class: 'modal-text small' }, 'Tap a notebook to bring it back as a copy. Nothing in your library is replaced.'),
      h('div', { class: 'menu flat pick-list' }, docs.map(d => h('button', {
        class: 'mi', type: 'button', onclick: e => { e.currentTarget.disabled = true; restoreCopy(data, d); }
      }, d.title, h('span', { class: 'bk-sub' }, `${(d.pages || []).length} page${(d.pages || []).length === 1 ? '' : 's'}${d.trashed ? ' · was in the bin' : ''}`)))))
  });
}

const bkList = h('div', { class: 'bk-list' });
async function fillBk() {
  const rows = new Map(); // t -> {t, docs, bytes, local, item (on the service)}
  for (const b of (await db.getMeta('autobk')) || []) rows.set(b.t, { ...b, local: true });
  if (ready()) {
    if (serviceOk('view')) try { for (const f of await cloudBackups()) rows.set(f.t, { ...(rows.get(f.t) || f), item: f.item }); } catch { /* offline: show what is on this device */ }
    try { if (await driveToken()) for (const f of await driveBackups()) rows.set(f.t, { ...(rows.get(f.t) || f), driveId: f.id }); } catch { /* Drive not reachable */ }
  }
  const all = [...rows.values()].sort((a, b) => b.t - a.t);
  const textOf = async b => {
    if (b.local) return db.getMeta('autobk:' + b.t);
    if (b.driveId && !b.item) return (await drive('/drive/v3/files/' + b.driveId + '?alt=media')).text();
    const bytes = await getBlob(b.item);
    return new TextDecoder().decode(b.item.gz ? await pipe(bytes, new DecompressionStream('gzip')) : bytes);
  };
  const fmt = t => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  bkList.replaceChildren(...(all.length ? all.map(b => h('div', { class: 'bk-row' },
    h('div', { class: 'bk-meta' },
      h('b', null, fmt(b.t)),
      h('span', { class: 'bk-sub' }, `${b.docs} notebook${b.docs === 1 ? '' : 's'} · ${[b.local && 'this device', b.item && 'sync service', b.driveId && 'Google Drive'].filter(Boolean).join(' and ')}`)),
    h('button', {
      class: 'btn sm', type: 'button', onclick: async () => {
        try { snapshotDialog(await textOf(b), fmt(b.t)); } catch (e) { toast('Could not open that snapshot: ' + e.message); }
      }
    }, 'Restore from it'),
    h('button', {
      class: 'btn sm', type: 'button', onclick: async () => {
        try { downloadBlob(new Blob([await textOf(b)], { type: 'application/json' }), `inkleaf-snapshot-${new Date(b.t).toISOString().slice(0, 10)}.inkleaf`); } catch (e) { toast('Could not download it: ' + e.message); }
      }
    }, 'Download'),
    h('button', {
      class: 'ic sm danger', type: 'button', title: 'Delete this snapshot', html: I.trash, onclick: async () => {
        if (!await confirmBox('Delete snapshot', `Delete the snapshot from ${fmt(b.t)}${b.item ? ', here and on the sync service' : ''}? Your notebooks are not affected.`, 'Delete', true)) return;
        await dropBackups([b]);
        fillBk();
      }
    }))) : [h('p', { class: 'modal-text small' }, 'No snapshots at the moment. One is made at the next weekly backup, or tap "Back up now".')]),
    all.length > 1 ? h('button', {
      class: 'btn sm bk-all', type: 'button', onclick: async () => {
        if (!await confirmBox('Delete all snapshots', `Delete all ${all.length} snapshots, on this device and on the sync service? Your notebooks are not affected. A new snapshot is made at the next weekly backup.`, 'Delete all', true)) return;
        await dropBackups(all);
        fillBk();
      }
    }, 'Delete all snapshots') : '');
}

// Remove snapshots from this device and, where they are there, from the sync service. A fresh weekly one is not made at once.
async function dropBackups(items) {
  const gone = new Set(items.map(b => b.t));
  let list = (await db.getMeta('autobk')) || [];
  for (const b of items) {
    if (b.local) await db.setMeta('autobk:' + b.t, null);
    if (b.item) { try { await removeBlob('b', b.item.id); } catch (e) { toast('Could not delete the copy on the sync service: ' + e.message); } }
    if (b.driveId) { try { await drive('/drive/v3/files/' + b.driveId, { method: 'DELETE' }); } catch (e) { if (e.status !== 404) toast('Could not delete the Google Drive copy: ' + e.message); } }
  }
  list = list.filter(b => !gone.has(b.t));
  await db.setMeta('autobk', list);
  // Keep the weekly rhythm: without this, deleting the newest snapshot would make a new one within the hour.
  await db.setMeta('autobkHold', Math.max(...gone, (await db.getMeta('autobkHold')) || 0));
}

// Voice notes (vB28, owner, 2026-12-10: "add audio like sticky notes for a particular place ... to revise or recall").
//
// On the page a voice note is an item {t: 'vo', x, y, w, h, s: title, c: colour, d: seconds, ra: recording id, a: file id}
// (a = ra once the sound is saved; without "a" it is still being recorded). A marked part of a longer recording is the
// same with {from, to} in seconds: it plays only that part of the same file, nothing is stored twice.
// The sound is an ordinary file (assets), so it syncs, is backed up and is removed like a picture.
//
// One microphone, one sound at a time: while a recording runs, the long-press menu offers "Mark this part" instead of a
// second recording. While it is paused, a separate voice note can be made; the paused one waits below it (recs = stack).
// Every few seconds the sound so far goes to meta ('rec:<id>:<n>', state in 'rec:<id>'), so a crash, a closed tab or an
// iPad that stops the page loses a few seconds at most: recoverRecordings() finishes such a recording at the next start.
// No limit on length (owner: "no").
//
// Friends (vB30): `sh: 1` = friends of a shared notebook may hear it. Without it a voice note is "Only me", and the
// server gives friends nothing of it, not even its title. A recording and its marked parts are one file, so they change
// together. `lk` (vB36) = the copy in Google Drive that its sign in an exported PDF opens (voicelinks.js); "Only me" ends
// that link too. What a friend records in your notebook is always shared: it is kept in the notebook owner's account.
import { db, createDoc, newPage } from './db.js';
import { h, uid, nextZ, bus, clamp } from './util.js';
import { toast, popMenu, confirmBox } from './ui.js';
import { I } from './icons.js';
import { voiceSize } from './render.js';
import { isSharedDoc, fetchLiveSound, stopVoiceLinks } from './sync.js';
import { textPanel } from './transcribe.js';

const SLICE = 5000;        // ms of sound saved at a time
const LEAD = 10;           // a marked part starts this many seconds early: one notices a good point after it has begun
const STALE = 120e3;       // only for browsers without locks: a recording not heard of for this long was cut off
const BITS = 96000;        // 43 MB an hour. With 32000 the iPad and the phone made small files with a noise in the voice (owner, vB35)
const p2 = n => String(n).padStart(2, '0');
export function fmtTime(sec) {
  const s = Math.max(0, Math.round(sec || 0)), m = Math.floor(s / 60), hours = Math.floor(m / 60);
  return hours ? `${hours}:${p2(m % 60)}:${p2(s % 60)}` : `${m}:${p2(s % 60)}`;
}

// ------------------------------------------------------------------ where the notes are put
// An open notebook changes its own page (undo, drawing, saving); otherwise the saved page is changed.
const hosts = new Set(); // { docId, change(pageId, id, fn, undo) -> did it, place() -> what is on the screen, show(place, ms) }
export const addVoiceHost = x => { hosts.add(x); return () => hosts.delete(x); };
// fn(old item or null) -> new item, or null to take it away.
// A title makes the bubble longer: it moves left rather than off the page.
export const fitted = (old, nu, w) => (nu && nu.w > (old ? old.w : 0) && nu.x + nu.w > w - 4 ? { ...nu, x: Math.max(4, w - 4 - nu.w) } : nu);
export async function changeItem(...a) {
  const did = await changeOne(...a);
  if (did) bus.emit('voice-changed', a[2]);
  return did;
}
async function changeOne(docId, pageId, id, fn, undo = false) {
  for (const x of hosts) if (x.docId === docId && x.change(pageId, id, fn, undo)) return true;
  const p = await db.get('pages', pageId);
  if (!p || p.deleted || p.trashed) return false;
  const old = (p.items || []).find(it => it.id === id) || null, nu = fitted(old, fn(old), p.w), t = Date.now() + 1;
  if (!old && !nu) return true;
  const items = (p.items || []).filter(it => it.id !== id), dels = { ...(p.dels || {}) };
  if (nu) {
    items.push({ ...nu, m: Math.max(t, (dels[id] || 0) + 1) });
    items.sort((a, b) => a.z - b.z);
    delete dels[id];
  } else dels[id] = Math.max(t, old.m || 0);
  const rec = { ...p, items, dels, modified: t };
  await db.put('pages', rec);
  bus.emit('remote-record', { kind: 'p', rec });
  return true;
}
// The voice notes of a page or a whole notebook, as they are now.
async function notesOf(docId, pageId) {
  const open = [...hosts].find(x => x.docId === docId);
  const pages = open ? open.pages() : pageId ? [await db.get('pages', pageId)] : await db.byDoc(docId);
  return pages.flatMap(p => ((p && p.items) || []).filter(it => it.t === 'vo'));
}
// Sound is never thrown away: if its page is gone, it goes to another page of the notebook, else to a notebook "Recordings".
async function placeSafely(r, id, fn) {
  if (await changeItem(r.docId, r.pageId, id, fn, true)) return;
  const d = await db.get('docs', r.docId);
  const ids = d && !d.deleted && !d.trashed ? d.pages : [];
  for (const pid of ids) if (pid !== r.pageId && await changeItem(r.docId, pid, id, fn)) return;
  const nd = await createDoc({ title: 'Recordings' });
  let pid = nd.pages && nd.pages[0];
  if (!pid) {
    const pg = newPage(nd.id, { w: nd.w, h: nd.h });
    await db.put('pages', pg);
    await db.put('docs', { ...nd, pages: [pg.id] });
    pid = pg.id;
  }
  await changeItem(nd.id, pid, id, o => withShare(fn(o), false));
  toast('The page of this recording is gone, so it is in a new notebook "Recordings".', 5000);
}
const sized = it => ({ ...it, ...voiceSize(it) });
export const withShare = (it, on) => { const o = { ...it }; delete o.sh; if (on) o.sh = 1; return o; };
// Friends may hear this recording, or not any more: every voice note of the notebook that uses the same sound.
export async function shareVoice(docId, file, on) {
  const open = [...hosts].find(x => x.docId === docId), pages = open ? open.pages() : await db.byDoc(docId);
  const all = pages.flatMap(p => (p.items || []).filter(it => it.t === 'vo' && (it.a || it.ra) === file).map(it => [p.id, it.id, it.lk]));
  for (const [pid, id] of all) await changeItem(docId, pid, id, o => { if (!o) return o; const n = { ...withShare(o, on), m: Date.now() }; if (!on) delete n.lk; return n; }, true);
  const links = on ? [] : all.map(x => x[2]).filter(Boolean); // the link in PDFs already made ends too
  if (links.length) await stopVoiceLinks(links);
}
const SHARE_KEY = 'inkleaf.voiceShare'; // the last choice for a shared notebook; "Only me" until something else is chosen

// ------------------------------------------------------------------ the place on the screen while it was recorded (vB34)
// Owner: "with reading and highlighting I will speak ... when I play the recording, the page which was on the screen will
// appear ... with lines the page will also scroll". A voice note keeps pl = { p: [page ids], a: [[second, index in p, x, y]] }:
// the point of the page in the middle of the screen, in page units (so it fits a screen of another size), whenever it changed.
const MOVED = 10, PLACES = 6000;
export function addPlace(pl, t, at) {
  const last = pl.a[pl.a.length - 1], x = Math.round(at.x), y = Math.round(at.y);
  if (last && pl.p[last[1]] === at.pageId && Math.abs(last[2] - x) < MOVED && Math.abs(last[3] - y) < MOVED) return;
  if (pl.a.length >= PLACES) return;
  let i = pl.p.indexOf(at.pageId);
  if (i < 0) i = pl.p.push(at.pageId) - 1;
  pl.a.push([Math.round(t * 10) / 10, i, x, y]);
}
// The places of one part of a recording: from where the screen was when it starts.
export function cutPlaces(pl, from, to) {
  if (!pl || !pl.a.length) return null;
  const first = Math.max(0, pl.a.findLastIndex(q => q[0] <= from)), out = { p: [], a: [] };
  for (const [t, i, x, y] of pl.a.slice(first)) if (t <= to) addPlace(out, Math.max(t, from), { pageId: pl.p[i], x, y });
  return out.a.length ? out : null;
}
export const placeAt = (pl, t) => (pl && pl.a.length ? Math.max(0, pl.a.findLastIndex(q => q[0] <= t)) : -1);
const hostOf = docId => [...hosts].find(x => x.docId === docId && x.place);
function notePlace(r) {
  const x = r.run && hostOf(r.docId), at = x && x.place(); // another notebook is open meanwhile: nothing is noted
  if (at) addPlace(r.pl, len(r), at);
}
const withPlaces = (o, pl) => { const n = { ...o }; if (pl) n.pl = pl; return n; };

// ------------------------------------------------------------------ recording
const recs = []; // the last one is the one the bar shows
const SAFARI = /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Chromium\//.test(navigator.userAgent); // Chrome on the iPad says CriOS
let stream = null, wake = null, tick = 0, starting = false;
const top = () => recs[recs.length - 1] || null;
const len = r => r.acc + (r.run ? (Date.now() - r.run) / 1000 : 0);
// null | 'on' (a recording runs) | 'paused'
export const recState = () => { const r = top(); return r ? (r.run ? 'on' : 'paused') : null; };
export const isRecording = id => recs.some(r => r.id === id);
export const markOpen = () => { const r = top(); return !!(r && r.mark); };
const told = () => bus.emit('voice', recState());

function pickType() {
  // mp4 (AAC) plays everywhere, iPad included; WebM only where nothing else is offered.
  for (const t of ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']) if (MediaRecorder.isTypeSupported(t)) return t;
  return '';
}
async function mic() {
  if (stream && stream.getAudioTracks().some(t => t.readyState === 'live')) return boost ? boost.out : stream;
  // One channel: the owner's iPad and phone give a web page no stereo, so it went again in vB33, with its L and R lines.
  // Nothing is taken out of the sound (vB31): a voice filter treats quiet reading, a lecture or a voice from across the room
  // as noise. On the iPad (Safari's engine) it comes with echo cancellation and cut 75% of the owner's reading to silence
  // ("terrible"), so it is off there too; what the microphone gives then is very quiet and only on the left side (WebKit
  // bug 281978), so Inkleaf lifts it itself (vB35).
  const s = await navigator.mediaDevices.getUserMedia({ audio: natural ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    : { channelCount: 1, noiseSuppression: false, autoGainControl: true, echoCancellation: false } });
  deaf();
  stream = s;
  if (natural) await lifted(s).catch(e => console.warn('The sound is not lifted', e)); // then it is recorded as it comes
  return boost ? boost.out : stream;
}
// Lifts the raw sound of the iPad's microphone before it is recorded: by how loud the voice was in the last seconds, so
// pauses between words are not blown up, and a limiter for what is suddenly loud.
const VOICE_TO = 0.07, GAIN_MAX = 100;
let natural = SAFARI, boost = null; // boost: { ctx, out: the stream to record, an: hears what is recorded, timer }
export const _setNatural = on => { natural = on; }; // the checks run in Chrome
// voice: how loud the voice is (it fades slowly); rms: now. -> { voice, gain }
export function liftFor(voice, rms) {
  const v = Math.max(rms, voice * 0.995, 0.0005);
  return { voice: v, gain: clamp(VOICE_TO / v, 1, GAIN_MAX) };
}
async function lifted(s) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume().catch(() => {});
  for (let i = 0; i < 40 && ctx.state !== 'running'; i++) await new Promise(r => setTimeout(r, 25));
  if (ctx.state !== 'running') { ctx.close().catch(() => {}); return; } // silence would be recorded
  const one = ctx.createGain(), raw = ctx.createAnalyser(), gain = ctx.createGain(), top = ctx.createDynamicsCompressor(), an = ctx.createAnalyser(), out = ctx.createMediaStreamDestination();
  one.channelCount = out.channelCount = 1;
  one.channelCountMode = out.channelCountMode = 'explicit';
  raw.fftSize = 4096; an.fftSize = 8192;
  top.threshold.value = -10; top.ratio.value = 20; top.attack.value = 0.003;
  ctx.createMediaStreamSource(s).connect(one);
  one.connect(raw); one.connect(gain); gain.connect(top); top.connect(an); top.connect(out);
  const buf = new Float32Array(raw.fftSize);
  let l = liftFor(0.0012, 0);
  gain.gain.value = l.gain;
  const timer = setInterval(() => {
    raw.getFloatTimeDomainData(buf);
    l = liftFor(l.voice, rmsOf(buf));
    gain.gain.setTargetAtTime(l.gain, ctx.currentTime, l.gain < gain.gain.value ? 0.03 : 0.5);
  }, 100);
  boost = { ctx, out: out.stream, an, timer };
  ctx.onstatechange = () => { if (boost && boost.ctx === ctx) micChanged(); }; // a call stops it: then the recording waits
}
// How loud the microphone is now, beside the recording and not part of it: for the bar, and to say so at once when
// nothing is heard, instead of finding out when listening.
const QUIET = 0.004, QUIET_FOR = 10e3, ZERO_FOR = 3e3;
let ear = null; // { ctx, an, buf, heard: last time something was loud enough, some: last time there was any sound at all }
function deaf() {
  const old = boost;
  boost = null;
  if (old) { clearInterval(old.timer); old.ctx.close().catch(() => {}); }
  if (ear && !(old && ear.ctx === old.ctx)) ear.ctx.close().catch(() => {});
  ear = null;
}
function hear() {
  if (!stream) return null;
  if (!ear) {
    try {
      const ctx = boost ? boost.ctx : new (window.AudioContext || window.webkitAudioContext)(), an = boost ? boost.an : ctx.createAnalyser();
      if (!boost) { an.fftSize = 8192; ctx.createMediaStreamSource(stream).connect(an); }
      ear = { ctx, an, buf: new Float32Array(an.fftSize), heard: Date.now(), some: Date.now() };
    } catch { return null; }
  }
  if (ear.ctx.state !== 'running') { // it cannot tell: then nothing is said
    ear.ctx.resume().catch(() => {});
    ear.heard = ear.some = Date.now();
    return null;
  }
  ear.an.getFloatTimeDomainData(ear.buf);
  return soundState(ear, ear.buf, Date.now());
}
const rmsOf = buf => { let q = 0; for (const v of buf) q += v * v; return Math.sqrt(q / buf.length); };
// { level: 0..1 for the bar, word: '' | 'quiet' | 'none' }
export function soundState(e, buf, now) {
  const rms = rmsOf(buf);
  if (rms > 0) e.some = now;
  if (rms > QUIET) e.heard = now;
  return { level: clamp(1 + Math.log10(Math.max(rms, 1e-6) / 0.15) / 2.2, 0, 1), word: now - e.some > ZERO_FOR ? 'none' : now - e.heard > QUIET_FOR ? 'quiet' : '' };
}
const taken = () => !!stream && (stream.getAudioTracks().some(t => t.muted) || (!!boost && boost.ctx.state !== 'running'));
// Another app (a call) took the microphone: what would be recorded is silence, so the recording waits (r.held) and goes
// on by itself when the microphone is back.
function micChanged() {
  const r = top();
  if (!r) return;
  if (boost && boost.ctx.state !== 'running') boost.ctx.resume().catch(() => {});
  if (taken() && r.run) {
    pauseRecording();
    r.held = true;
    toast('Another app is using the microphone. The recording waits until it is free.', 5000);
  } else if (!taken() && r.held) resumeRecording();
  drawBar();
}
function micOff() {
  if (recs.length || !stream) return;
  for (const t of stream.getTracks()) t.stop();
  stream = null;
  deaf();
}
// The screen stays on while recording: a sleeping iPad stops the sound.
async function awake() {
  const on = recs.some(r => r.run);
  try {
    if (on && !wake && navigator.wakeLock && document.visibilityState === 'visible') {
      const w = await navigator.wakeLock.request('screen');
      if (wake || !recs.some(r => r.run)) { await w.release(); return; }
      wake = w;
      w.addEventListener('release', () => { if (wake === w) wake = null; });
    } else if (!on && wake) { const w = wake; wake = null; await w.release(); }
  } catch { /* not allowed or not supported */ }
}
// While it is recorded (or paused) this tab holds a lock on it. A crash or a closed tab lets go at once, so recovery
// never takes a recording that another tab still has.
const lockName = id => 'inkleaf-rec-' + id;
const hold = r => { if (navigator.locks) navigator.locks.request(lockName(r.id), () => new Promise(res => { r.letGo = res; })).catch(() => {}); };
const stateOf = r => ({
  id: r.id, itemId: r.itemId, docId: r.docId, pageId: r.pageId, x: r.x, y: r.y, c: r.c, type: r.type, n: r.n,
  sh: r.sh, len: len(r), marks: r.marks.map(m => ({ ...m })), pl: r.pl, at: r.at, beat: Date.now()
});

// where: { docId, pageId, x, y } in page units
export async function startRecording(where) {
  if (starting || recState() === 'on') return false;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('This browser cannot record sound.', 4000);
    return false;
  }
  starting = true;
  try {
    closePlayer();
    const s = await mic(), type = pickType();
    const mr = new MediaRecorder(s, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: BITS });
    const shared = !where.guest && await isSharedDoc(where.docId).catch(() => false);
    const r = {
      ...where, shared, sh: !!where.guest || (shared && localStorage.getItem(SHARE_KEY) === '1'), id: uid(), itemId: uid(), c: '#a5d8ff', type: (mr.mimeType || type || 'audio/mp4').split(';')[0],
      mr, parts: [], n: 0, acc: 0, run: Date.now(), at: Date.now(), marks: [], mark: null, pl: { p: [], a: [] }, saving: Promise.resolve(), ended: null
    };
    mr.ondataavailable = e => {
      if (!e.data || !e.data.size) return;
      r.parts.push(e.data);
      const n = r.n++;
      r.saving = r.saving.then(async () => {
        await db.setMeta(`rec:${r.id}:${n}`, await e.data.arrayBuffer());
        await db.setMeta('rec:' + r.id, stateOf(r));
      }).catch(err => {
        if (r.warned) return;
        r.warned = true;
        console.warn('Recording: no safety copy', err);
        toast(err && err.name === 'QuotaExceededError' ? 'This device\'s storage is full. Stop the recording now to keep it.' : 'The recording goes on, but could not be saved in between.', 6000);
      });
    };
    mr.onstop = () => { pauseClock(r); drawBar(); finish(r); };
    mr.onerror = e => console.warn('Recorder', e.error || e);
    for (const t of stream.getAudioTracks()) {
      t.onmute = t.onunmute = micChanged;
      t.onended = () => { for (const x of recs) if (x.mr.state !== 'inactive') x.mr.stop(); }; // pulled out: what there is, is saved
    }
    mr.start(SLICE);
    recs.push(r);
    hold(r);
    awake(); drawBar(); told();
    await db.setMeta('rec:' + r.id, stateOf(r));
    await changeItem(r.docId, r.pageId, r.itemId, () => withShare(sized({ id: r.itemId, t: 'vo', x: r.x, y: r.y, c: r.c, s: '', d: 0, ra: r.id, z: nextZ(), m: Date.now() }), r.sh));
    roomLeft();
    return true;
  } catch (e) {
    console.warn('Recording did not start', e);
    micOff();
    toast(e.name === 'NotAllowedError' ? 'Inkleaf may not use the microphone. Allow it for this website in the browser\'s settings, then try again.'
      : e.name === 'NotFoundError' ? 'No microphone was found on this device.' : 'The recording could not start: ' + e.message, 6000);
    return false;
  } finally { starting = false; }
}
async function roomLeft() {
  try {
    const q = await navigator.storage.estimate();
    if (q.quota - q.usage < 200 * 1048576) toast('Little storage is left on this device. A long recording may not fit.', 5000);
  } catch { /* the browser does not tell */ }
}
function pauseClock(r) { if (r.run) { r.acc += (Date.now() - r.run) / 1000; r.run = 0; } }
export function pauseRecording() {
  const r = top();
  if (!r || !r.run) return;
  try { r.mr.requestData(); r.mr.pause(); } catch { /* already stopped */ }
  pauseClock(r);
  awake(); drawBar(); told();
}
export function resumeRecording() {
  const r = top();
  if (!r || r.run || r.mr.state === 'inactive') return;
  if (taken()) { r.held = true; toast('Another app still has the microphone. Close the call there first; the recording then goes on.', 4500); drawBar(); return; }
  r.held = false;
  if (ear) ear.heard = ear.some = Date.now();
  r.mr.resume();
  r.run = Date.now();
  awake(); drawBar(); told();
}
// Resolves when the sound is saved and its note is on the page.
export function stopRecording() {
  const r = top();
  if (!r) return Promise.resolve();
  if (!r.ended) r.ended = new Promise(res => { r.endedRes = res; });
  if (r.mr.state !== 'inactive') r.mr.stop();
  return r.ended;
}

// Marks the part that starts now (a few seconds earlier, in fact) at this place. endMark() ends it.
export async function markPart(where) {
  const r = top();
  if (!r || !r.run) return false;
  await endMark();
  const from = Math.max(0, len(r) - LEAD), m = { ...where, itemId: uid(), from, to: null };
  r.marks.push(m);
  r.mark = m;
  drawBar(); told();
  await changeItem(m.docId, m.pageId, m.itemId, () => withShare(sized({ id: m.itemId, t: 'vo', x: m.x, y: m.y, c: '#ffe066', s: '', d: 0, from, ra: r.id, z: nextZ(), m: Date.now() }), r.sh));
  return true;
}
export async function endMark() {
  const r = top(), m = r && r.mark;
  if (!m) return;
  m.to = len(r);
  r.mark = null;
  drawBar(); told();
  await changeItem(m.docId, m.pageId, m.itemId, o => o && sized({ ...o, to: m.to, d: m.to - m.from }));
}

// How long the sound really is (the clock also counts what an iPad cut out). null = the browser does not tell.
function soundLength(blob) {
  return new Promise(res => {
    const a = new Audio(), url = URL.createObjectURL(blob);
    let done = false, t = 0;
    const end = v => {
      if (done) return;
      done = true;
      clearTimeout(t);
      a.onerror = a.ondurationchange = a.onloadedmetadata = null;
      a.removeAttribute('src');
      URL.revokeObjectURL(url);
      res(v);
    };
    const look = () => { if (Number.isFinite(a.duration) && a.duration > 0) end(a.duration); };
    t = setTimeout(() => end(null), 4000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { look(); if (!done) a.currentTime = 1e7; }; // no length in the file: going to the far end makes the browser find it
    a.ondurationchange = look;
    a.onerror = () => end(null);
    a.src = url;
  });
}

async function finish(r) {
  if (r.mark) { r.mark.to = r.acc; r.mark = null; }
  await r.saving;
  try {
    await keep(r, new Blob(r.parts, { type: r.type }), r.acc);
    toast(`Recording saved (${fmtTime(r.acc)})`, 2200);
  } catch (e) {
    console.error('Recording not saved', e); // the pieces are still there: tried again at the next start
    toast('The recording could not be saved just now. Inkleaf tries again the next time it opens.', 6000);
  }
  const i = recs.indexOf(r);
  if (i >= 0) recs.splice(i, 1);
  micOff(); awake(); drawBar(); told();
  if (r.letGo) r.letGo();
  if (r.endedRes) r.endedRes();
}
async function keep(r, blob, clock) {
  if (!blob.size) { // nothing was heard at all
    for (const m of [r, ...r.marks]) await changeItem(m.docId, m.pageId, m.itemId, () => null);
  } else {
    const d = (await soundLength(blob)) || clock;
    await db.put('assets', { id: r.id, mime: r.type, name: 'Voice note ' + new Date(r.at).toLocaleString(), data: await blob.arrayBuffer(), modified: Date.now() });
    await placeSafely(r, r.itemId, o => withPlaces(withShare(sized({ ...(o || { id: r.itemId, t: 'vo', x: r.x, y: r.y, c: r.c, s: '', z: nextZ() }), ra: r.id, a: r.id, d, m: Date.now() }), r.sh), cutPlaces(r.pl, 0, d)));
    for (const m of r.marks) {
      const to = Math.min(m.to == null ? d : m.to, d), from = Math.min(m.from, Math.max(0, to - 1));
      await changeItem(m.docId, m.pageId, m.itemId, o => o && withPlaces(withShare(sized({ ...o, a: r.id, from, to, d: to - from, m: Date.now() }), r.sh), cutPlaces(r.pl, from, to))); // taken away meanwhile: stays away
    }
  }
  await db.delMeta(['rec:' + r.id, ...Array.from({ length: r.n }, (_, n) => `rec:${r.id}:${n}`)]);
}

// Recordings cut off by a crash, a closed tab or the iPad: put together from the saved pieces.
export async function recoverRecordings(stale = STALE) {
  const ids = (await db.keys('meta')).filter(k => /^rec:[^:]+$/.test(String(k)));
  let n = 0;
  for (const k of ids) {
    const one = async () => {
      const r = await db.getMeta(k);
      if (!r || isRecording(r.id)) return;
      const parts = [];
      let c = 0;
      for (;; c++) { const b = await db.getMeta(`rec:${r.id}:${c}`); if (!b) break; parts.push(b); }
      await keep({ ...r, n: Math.max(c, r.n || 0) }, new Blob(parts, { type: r.type }), r.len);
      if (parts.length) n++;
    };
    try {
      if (navigator.locks) await navigator.locks.request(lockName(String(k).slice(4)), { ifAvailable: true }, l => (l ? one() : null));
      else if (Date.now() - ((await db.getMeta(k)) || {}).beat >= stale) await one();
    } catch (e) { console.warn('A cut-off recording could not be saved', e); }
  }
  if (n) toast(n === 1 ? 'A recording that was cut off has been saved.' : `${n} recordings that were cut off have been saved.`, 5000);
  return n;
}

document.addEventListener('visibilitychange', () => {
  for (const r of recs) if (r.mr.state === 'recording') try { r.mr.requestData(); } catch { /* stopped */ }
  awake();
  if (recs.length) micChanged();
});
addEventListener('beforeunload', e => { if (recs.length) { e.preventDefault(); e.returnValue = ''; } });

// ------------------------------------------------------------------ the bars at the bottom: recording, and playing
let dock = null, bar = null, card = null;
function inDock(el, first) {
  if (!dock) { dock = h('div', { class: 'vo-dock' }); document.body.append(dock); }
  if (first) dock.prepend(el); else dock.append(el);
}
const ic = (title, icon, fn, cls = '') => h('button', { class: 'ic sm ' + cls, type: 'button', title, html: icon, onclick: fn });
const tb = (title, text, fn, cls = '') => h('button', { class: 'btn sm ' + cls, type: 'button', title, onclick: fn }, text);
function drawBar() {
  const r = top();
  clearInterval(tick);
  tick = 0;
  if (!r) { if (bar) bar.remove(); bar = null; return; }
  if (!bar) { bar = h('div', { class: 'vo-bar', role: 'status' }); inDock(bar, true); }
  const time = h('span', { class: 'vo-time' }), part = tb('End the marked part', '', () => endMark(), 'vo-part');
  const saving = r.mr.state === 'inactive';
  const held = !r.run && r.held, level = h('i'), word = h('span', { class: 'vo-word' });
  let n = 0;
  const show = () => {
    if (n++ % 2 === 0) notePlace(r);
    const s = r.run && !saving ? hear() : null, bad = s ? s.word : '';
    level.style.width = Math.round((s ? s.level : 0) * 100) + '%';
    word.textContent = saving ? 'Saving…' : held ? 'Waiting: another app has the microphone' : !r.run ? 'Paused'
      : bad === 'none' ? 'No sound! Is a call using the microphone?' : bad === 'quiet' ? 'Very quiet: bring it closer' : 'Recording';
    word.classList.toggle('bad', held || !!bad);
    time.textContent = fmtTime(len(r));
    if (r.mark) part.textContent = `End the part (${fmtTime(len(r) - r.mark.from)})`;
  };
  bar.classList.toggle('paused', !r.run);
  bar.replaceChildren(...[
    h('span', { class: 'vo-dot' }), time,
    !saving ? h('span', { class: 'vo-level', title: 'How loud the microphone hears it' }, level) : null, word,
    r.guest ? h('span', { class: 'vo-who' }, 'Everyone in this notebook can hear it')
      : r.shared && !saving ? tb('Who may hear this recording', r.sh ? 'Friends can hear' : 'Only me', () => { r.sh = !r.sh; localStorage.setItem(SHARE_KEY, r.sh ? '1' : '0'); drawBar(); }, 'vo-who' + (r.sh ? ' on' : '')) : null,
    r.mark && !saving ? part : null,
    saving ? null : r.run ? ic('Pause', I.pause, pauseRecording) : ic('Go on recording', I.mic, resumeRecording),
    saving ? null : tb('Stop and save', 'Stop', () => stopRecording(), 'vo-stop')
  ].filter(Boolean));
  show();
  tick = setInterval(show, 200);
}

// ------------------------------------------------------------------ playing
const RATES = [1, 1.25, 1.5, 2], RATE_KEY = 'inkleaf.voiceRate';
// One player for every voice note: Safari lets a player start by itself only after a tap has started that same player,
// so Play all would stop after the first note with a new player each time. `unlock` is called inside the tap.
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
let player = null, opening = 0;
function unlock() {
  if (player) return;
  player = new Audio(SILENCE);
  const p = player.play();
  if (p) p.catch(() => {});
}
// "Louder" (vB31): quiet stretches are lifted while playing (up to 25 times), loud ones stay as they are; the file is not
// changed. Only made when it is needed: from then on the player's sound goes through it. So it must be running first: a
// browser that wants a tap for it (Safari) would otherwise play nothing at all.
// It also plays a recording with one empty side (see mic()) in both ears: `side` = the side with the sound, -1 = both.
// Such a recording is also very quiet, so "Louder" goes on for it by itself (`auto`), until another one is played.
let amp = null, louder = false, side = -1, auto = false;
const LIFT_TO = 0.08, LIFT_MAX = 25, HUSH = 0.0004;
export const lift = rms => (rms < HUSH ? 1 : clamp(LIFT_TO / rms, 1, LIFT_MAX)); // silence is not lifted
async function needAmp() {
  if (amp) { amp.ctx.resume().catch(() => {}); return true; }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume().catch(() => {});
  for (let i = 0; i < 20 && ctx.state !== 'running'; i++) await new Promise(r => setTimeout(r, 25));
  if (amp || ctx.state !== 'running') { ctx.close().catch(() => {}); return !!amp; }
  const src = ctx.createMediaElementSource(player), split = ctx.createChannelSplitter(2), mix = ctx.createGain();
  const an = ctx.createAnalyser(), gain = ctx.createGain(), top = ctx.createDynamicsCompressor();
  an.fftSize = 4096;
  top.threshold.value = -12; top.ratio.value = 12; top.attack.value = 0.003;
  src.connect(split); mix.connect(an); mix.connect(gain); gain.connect(top); top.connect(ctx.destination);
  amp = { ctx, gain, src, split, mix, buf: new Float32Array(an.fftSize), from: null };
  setSide();
  setInterval(() => {
    if (!louder || player.paused) return;
    an.getFloatTimeDomainData(amp.buf);
    const rms = rmsOf(amp.buf), want = lift(rms);
    if (rms < HUSH) return; // a pause between words: stays as it is, or the next words (at 2x above all) start too quiet
    gain.gain.setTargetAtTime(want, ctx.currentTime, want < gain.gain.value ? 0.03 : 0.2 / player.playbackRate);
  }, 80);
  return true;
}
function setSide() {
  if (!amp || amp.from === side) return;
  if (amp.from != null) (amp.from < 0 ? amp.src : amp.split).disconnect(amp.mix);
  if (side < 0) amp.src.connect(amp.mix); else amp.split.connect(amp.mix, side);
  amp.from = side;
}
async function setLouder(on) {
  if (on && !await needAmp()) return false;
  louder = on;
  if (amp) { amp.ctx.resume().catch(() => {}); if (!on) amp.gain.gain.setTargetAtTime(1, amp.ctx.currentTime, 0.05); }
  return true;
}
// Which side has the sound when the other one is empty; -1 = both have it (or nobody can tell). Saving the sound leaves
// a trace in the empty side (measured in the owner's note: 1/300 of the other).
export function oneSide(l, r) {
  const peak = x => { let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); return p; }, a = peak(l), b = peak(r);
  return a > 1e-4 && b < a / 100 ? 0 : b > 1e-4 && a < b / 100 ? 1 : -1;
}
// Looks at the first seconds only: an hour of sound would not fit in an iPad's memory. Some browsers want the whole file.
const sides = new Map();
async function sideOf(id, data) {
  if (sides.has(id)) return sides.get(id);
  let n = -1;
  for (const size of [200e3, 4e6]) {
    if (size > 200e3 && data.byteLength > size) break;
    try {
      const b = await new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, 8000).decodeAudioData(data.slice(0, size));
      if (b.numberOfChannels === 2) n = oneSide(b.getChannelData(0), b.getChannelData(1));
      break;
    } catch { /* not from a part of the file */ }
  }
  sides.set(id, n);
  return n;
}
export const _amp = () => amp && { gain: amp.gain.gain.value, state: amp.ctx.state, side: amp.from, ctx: amp.ctx, out: amp.gain }; // for trying it out
// Following: the notebook goes to the place that was on the screen when this was said. Moving the page by hand ends it
// ('view-by-hand' from the editor) until "Follow" is tapped or another voice note is opened.
const FOLLOW_KEY = 'inkleaf.voiceFollow', followWish = () => localStorage.getItem(FOLLOW_KEY) !== '0';
let follow = true;
let play = null; // { audio, url, it, save }
export const playing = () => (play ? { id: play.it.id, at: play.audio.currentTime, paused: play.audio.paused, rate: play.audio.playbackRate } : null);
export function closePlayer() {
  if (!play) return;
  const p = play;
  play = null;
  if (p.save) p.save();
  if (p.off) p.off();
  for (const ev of ['ontimeupdate', 'onplay', 'onpause', 'onended', 'onloadedmetadata']) p.audio[ev] = null;
  p.audio.pause();
  p.audio.removeAttribute('src');
  URL.revokeObjectURL(p.url);
  if (card) card.remove();
  card = null;
  bus.emit('voice-play', null);
}
// Plays voice notes one after the other: rows = [{ pageId, it }]. Closing the player ends it.
export function playList(rows, opts) {
  follow = followWish(); // where the person scrolls away by hand, it stays away for the rest of the list
  const run = async k => {
    if (k >= rows.length) { closePlayer(); toast(rows.length === 1 ? 'The voice note has been played.' : `All ${rows.length} voice notes have been played.`, 2500); return; }
    const next = () => run(k + 1);
    const did = await openVoice({ ...opts, ...rows[k], again: true, onEnd: next, step: { text: `${k + 1} of ${rows.length}`, next: k + 1 < rows.length ? next : null } });
    if (did === false && recState() !== 'on') next(); // its sound is not here: the next one
  };
  return run(0);
}
// edit: the person may change this notebook. guest: a friend's notebook (its sound is not sent to friends yet).
// again: from the start, even if it is the one being played. onEnd: called when it has been played to its end.
// step: { text, next } for Play all. Resolves to false if there was nothing to play.
// covered: something lies over the notebook (the list), so it is not moved until "Follow" is tapped.
export async function openVoice({ docId, pageId, it, edit, guest, again, onEnd, step, covered }) {
  unlock();
  const mine = ++opening;
  if (!again && play && play.it.id === it.id) { if (play.audio.paused) { play.audio.play().catch(() => {}); if (followWish()) play.follow(true); } else play.audio.pause(); return; }
  closePlayer();
  if (recState() === 'on') { toast(isRecording(it.ra) ? 'This is being recorded now. Stop it first, then listen.' : 'Pause or stop the recording first, then listen.', 3000); return false; }
  const id = it.a || it.ra;
  let a = await db.get('assets', id);
  if (guest && it.a && !(a && a.data)) { // a friend's notebook: the sound comes when it is wanted
    toast('Getting the voice note…', 1500);
    if (await fetchLiveSound(docId, pageId, id)) a = await db.get('assets', id);
  }
  const shared = !guest && edit && await isSharedDoc(docId).catch(() => false);
  if (mine !== opening) return; // another one was tapped meanwhile
  if (!a || !a.data) {
    toast(it.lost ? 'This voice note was too big to send. It is only on the device where it was recorded.'
      : guest && it.a ? 'This voice note could not be fetched. Check the internet, or try again in a minute.' : it.a ? 'This voice note has not arrived on this device yet.'
      : isRecording(it.ra) ? 'This recording is paused. Stop it first, then listen.' : 'This voice note is still being recorded on another device, or was cut off there.', 4000);
    return false;
  }
  if (!it.a) { // an undo brought back the note as it was while recording: the sound is here, so join them again
    const d = (await soundLength(new Blob([a.data], { type: a.mime }))) || 0;
    const full = o => {
      if (!o) return o;
      if (o.from == null) return sized({ ...o, a: id, d, m: Date.now() });
      const to = o.to == null ? d : o.to;
      return sized({ ...o, a: id, to, d: to - o.from, m: Date.now() });
    };
    if (edit) await changeItem(docId, pageId, it.id, full);
    it = full(it);
    if (mine !== opening) return;
  }
  const audio = player, url = URL.createObjectURL(new Blob([a.data], { type: a.mime }));
  const isPart = it.from != null;
  let from = it.from || 0, to = isPart ? it.to : it.d, on = false; // on: play past the end of the part
  const p = play = { audio, url, it, save: null };
  const ended = () => { if (onEnd && play === p) onEnd(); };
  const saved = Number(localStorage.getItem(RATE_KEY));
  if (auto) { auto = false; setLouder(false); }
  side = sides.has(id) ? sides.get(id) : -1;
  setSide();
  const bothEars = () => setLouder(true).then(did => { if (did && play === p) { auto = true; loudB.classList.add('on'); } }).catch(e => console.warn('Both ears', e));
  sideOf(id, a.data).then(n => {
    if (play !== p) return;
    side = n;
    setSide();
    if (n >= 0 && !louder) bothEars();
  });
  audio.preload = 'auto';
  audio.src = url;
  audio.playbackRate = audio.defaultPlaybackRate = RATES.includes(saved) ? saved : 1;

  const time = h('span', { class: 'vo-time' });
  const range = h('input', { type: 'range', class: 'vo-range', min: 0, max: 1000, value: 0, 'aria-label': 'Place in the recording' });
  const playB = ic('Play', I.play, () => { if (audio.paused) begin(); else audio.pause(); }, 'vo-play');
  const start = () => (on ? 0 : from);
  const end = () => (on || !isPart ? Math.max(it.d, Number.isFinite(audio.duration) ? audio.duration : 0, to) : to);
  let shown = null;
  const draw = () => {
    const s = start(), e = end();
    time.textContent = `${fmtTime(audio.currentTime - s)} / ${fmtTime(e - s)}`;
    words.tick(audio.currentTime);
    if (audio.readyState) goThere(false); // before that the time is 0, also for a part that starts later
    if (!range.matches(':active')) range.value = e > s ? clamp((audio.currentTime - s) / (e - s), 0, 1) * 1000 : 0;
    if (shown === audio.paused) return;
    shown = audio.paused;
    playB.innerHTML = shown ? I.play : I.pause;
    playB.title = shown ? 'Play' : 'Pause';
  };
  // --- following
  if (!step) follow = followWish() && !covered;
  let at = -1;
  const goThere = jump => {
    if (!it.pl) { // recorded before vB34 (or by a tab still on an older version): Follow shows the note's own page (owner, 2026-12-12)
      const x = jump && follow && hostOf(docId);
      if (x) x.show({ pageId, x: it.x, y: it.y }, 0);
      return;
    }
    const k = placeAt(it.pl, audio.currentTime + 0.3), q = k < 0 ? null : it.pl.a[k];
    if (!q || (k === at && !jump)) return;
    at = k;
    const spot = { pageId: it.pl.p[q[1]], x: q[2], y: q[3] };
    bus.emit('voice-place', spot); // Recall shows it in its own picture
    const x = follow && hostOf(docId);
    if (x) x.show(spot, jump ? 0 : 450 / audio.playbackRate);
  };
  const followB = tb(it.pl ? 'The page goes along with the voice' : 'Show the page of this voice note', 'Follow', () => {
    const on = !follow;
    localStorage.setItem(FOLLOW_KEY, on ? '1' : '0');
    if (on) bus.emit('voice-follow'); // the list gives the view free
    p.follow(on);
  }, 'vo-follow');
  p.follow = on => { follow = on; followB.classList.toggle('on', on); if (on) goThere(true); };
  followB.classList.toggle('on', follow);
  followB.hidden = !hostOf(docId);
  const told = () => { draw(); bus.emit('voice-play', it.id); };
  const go = t => { audio.currentTime = clamp(t, start(), Math.max(start(), end() - 0.05)); draw(); };
  const begin = () => {
    if (audio.currentTime < start() - 0.3 || audio.currentTime >= end() - 0.1) go(start());
    if (amp) amp.ctx.resume().catch(() => {}); // a call or the lock screen may have stopped it
    else if (side >= 0) bothEars(); // this tap may be what Safari was waiting for
    return audio.play().catch(() => draw()); // the browser wants one more tap: the Play button is there
  };
  let same = []; // the other voice notes of the same recording: the long one may have the words of this part
  const words = textPanel({
    item: () => it, others: () => same, range: () => [start(), end()], time: fmtTime, edit,
    go: t => { go(t); begin(); },
    note: () => ({ id: it.id, data: a.data, mime: a.mime, from: start(), to: end(), len: Number.isFinite(audio.duration) ? audio.duration : 0, it, save: fn => changeItem(docId, pageId, it.id, fn) })
  });
  const byHand = bus.on('view-by-hand', id => { if (id === docId && follow) p.follow(false); });
  const offText = bus.on('voice-text', async x => {
    if (x !== it.id) return;
    const nu = (await notesOf(docId, pageId)).find(o => o.id === x);
    if (nu) { it = { ...it, tr: nu.tr, tf: nu.tf, tu: nu.tu }; p.it = it; }
    if (play === p) words.draw();
  });
  p.off = () => { byHand(); offText(); };
  if (isPart) notesOf(docId).then(all => { same = all.filter(o => (o.a || o.ra) === id && o.id !== it.id); if (play === p) words.draw(); }).catch(() => {});
  range.oninput = () => go(start() + range.value / 1000 * (end() - start()));
  audio.ontimeupdate = () => {
    if (isPart && !on && audio.currentTime >= to && !audio.paused) {
      audio.pause();
      audio.currentTime = from;
      if (onEnd) { ended(); return; }
    }
    draw();
  };
  audio.onplay = audio.onpause = told;
  audio.onended = () => { told(); ended(); };
  const rateB = tb('Speed', audio.playbackRate + 'x', () => {
    const r = RATES[(RATES.indexOf(audio.playbackRate) + 1) % RATES.length];
    audio.playbackRate = audio.defaultPlaybackRate = r;
    localStorage.setItem(RATE_KEY, r);
    rateB.textContent = r + 'x';
  }, 'vo-rate');
  const loudB = tb('Make quiet parts louder', 'Louder', async () => {
    auto = false;
    if (!await setLouder(!louder).catch(e => console.warn('Louder', e))) toast('This browser cannot make it louder.');
    loudB.classList.toggle('on', louder);
  }, 'vo-loud' + (louder ? ' on' : ''));
  const name = edit
    ? h('input', { class: 'inp sm vo-name', type: 'text', maxlength: 120, value: it.s || '', placeholder: 'Title, e.g. Article 21 exceptions' })
    : h('b', { class: 'vo-name' }, it.s || 'Voice note');
  if (edit) {
    let titleT = 0;
    p.save = () => {
      clearTimeout(titleT);
      const s = name.value.trim();
      if (s === (it.s || '')) return;
      it = p.it = { ...it, s };
      changeItem(docId, pageId, it.id, o => o && sized({ ...o, s, m: Date.now() }), true);
    };
    name.oninput = () => { clearTimeout(titleT); titleT = setTimeout(p.save, 1200); };
    name.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') { p.save(); name.blur(); } };
    name.onblur = p.save;
  }
  const trim = (what, by) => {
    if (what === 'from') from = clamp(from + by, 0, to - 1);
    else to = clamp(to + by, from + 1, Number.isFinite(audio.duration) ? audio.duration : 1e6);
    it = p.it = { ...it, from, to, d: to - from };
    changeItem(docId, pageId, it.id, o => o && sized({ ...o, from, to, d: to - from, m: Date.now() }));
    go(what === 'from' ? from : Math.max(from, to - 3));
    words.draw();
  };
  const remove = async () => {
    const q = isPart ? 'Delete this marked part? The long recording stays.' : 'Delete this voice note? Parts marked in it keep playing. Undo brings it back.';
    if (!await confirmBox('Delete', q, 'Delete', true)) return;
    if (play === p) { p.save = null; closePlayer(); }
    changeItem(docId, pageId, it.id, () => null, true);
  };
  const who = h('span', { class: 'vo-size' });
  const drawWho = () => { who.textContent = shared ? (it.sh ? 'Friends can hear' : 'Only me') : ''; };
  drawWho();
  const setShare = async on => {
    if (on && isPart && !await confirmBox('Friends can hear it', 'This is a part of a long recording. Friends get the whole recording, with all its parts.', 'Let them hear it')) return;
    it = p.it = withShare(it, on);
    if (!on) delete it.lk;
    drawWho();
    await shareVoice(docId, id, on);
    toast(on ? 'Friends of this notebook can hear it now.' : 'Only you can hear it now. Who has already heard it may still have it.', 4000);
  };
  const more = ic('More', I.more, e => popMenu(e.currentTarget, [
    ...(shared ? [{ label: it.sh ? 'Only me' : 'Friends can hear it', icon: it.sh ? I.eye : I.send, onClick: () => setShare(!it.sh) }, '-'] : []),
    ...(isPart ? [
      { label: 'Start 5 seconds earlier', icon: I.back, onClick: () => trim('from', -5) },
      { label: 'Start 5 seconds later', icon: I.fwd, onClick: () => trim('from', 5) },
      { label: 'End 5 seconds earlier', icon: I.back, onClick: () => trim('to', -5) },
      { label: 'End 5 seconds later', icon: I.fwd, onClick: () => trim('to', 5) }, '-'
    ] : []),
    { label: isPart ? 'Delete this part' : 'Delete the voice note', icon: I.trash, danger: true, onClick: remove }
  ]));
  card = h('div', { class: 'vo-card' },
    step ? h('div', { class: 'vo-row vo-step' }, h('b', null, step.text), h('div', { class: 'grow' }), step.next ? tb('Next voice note', 'Next', step.next, 'vo-next') : null) : null,
    h('div', { class: 'vo-row' }, h('span', { class: 'vo-mic', html: I.mic }), name, who, h('span', { class: 'vo-size' }, (a.data.byteLength / 1048576).toFixed(1) + ' MB'), edit ? more : null, ic('Close', I.close, closePlayer)),
    words.el,
    h('div', { class: 'vo-row' }, range),
    h('div', { class: 'vo-row' },
      tb('Back 10 seconds', '−10', () => go(audio.currentTime - 10)), playB, tb('Forward 10 seconds', '+10', () => go(audio.currentTime + 10)),
      time, h('div', { class: 'grow' }),
      isPart ? tb('Do not stop at the end of this part', 'Play on', e => { const at = audio.currentTime; on = true; e.currentTarget.remove(); go(at); begin(); words.draw(); }, 'vo-on') : null,
      followB, words.button, loudB, rateB));
  inDock(card);
  words.draw();
  told(); // the list shows at once which one it is, before the sound starts
  if (!it.pl && follow) goThere(true); // an older one shows its own page (also in Play all)
  if (isPart && audio.readyState < 1) audio.onloadedmetadata = () => { audio.onloadedmetadata = null; if (play === p) begin(); };
  else begin();
  return true;
}

// The menu entry for "here" (long press, text bar, Insert), as the state of the microphone asks for.
export function voiceMenu(where) {
  if (recState() !== 'on') return [{ label: 'Record voice note', icon: I.mic, onClick: () => startRecording(where()) }];
  return [
    { label: 'Mark this part', icon: I.mic, onClick: () => markPart(where()) },
    ...(markOpen() ? [{ label: 'End the marked part', icon: I.stop, onClick: () => endMark() }] : [])
  ];
}

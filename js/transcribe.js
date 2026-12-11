// Voice notes as text (vB33, owner: "what about transcribe?" -> "okay then build transcribe").
//
// The sound goes to Google (Gemini, with the key of this device) in pieces of a minute, as it was recorded: nothing
// is decoded here, so an hour of sound does not fill an iPad's memory. Only the small "Lite" models are used: the bigger
// ones allow 20 calls a day on the free plan, and Ask AI needs them.
// The text is kept in the voice note itself: tr = [[second in the recording, 'sentence'], ...], tf/tu = from where to
// where it has been written down. So it syncs with the page, and an "Only me" note keeps its text from friends as well.
import { h, bus } from './util.js';
import { toast, confirmBox } from './ui.js';
import { countedFetch } from './meters.js';
import { isModelUsable, markModelSpent, noteGeminiRefusal, readLimitAnswer, reportDirectAi } from './hwsearch.js';
import { DEEP_MODELS } from './deepindex.js';

// A minute: in a piece of 4 minutes Google's times ran away (second 412 in a recording of 262, the owner's, 2026-12-11).
const PIECE_SEC = 60, PIECE_BYTES = 12e6; // Google takes 20 MB in one question, and the sound grows by a third on the way
const TEXT_MAX = 600e3;                    // of one note: the server keeps a page in one row of 2 MB
const OK_KEY = 'inkleaf.voiceToGoogle';

// Title and text, for the searches.
export const voiceWords = it => (it.s || '') + (it.tr ? ' ' + it.tr.map(l => l[1]).join(' ') : '');

// ------------------------------------------------------------------ cutting the file
const name4 = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
function boxes(v, from, to) {
  const out = [];
  for (let o = from; o + 8 <= to;) {
    let n = v.getUint32(o), head = 8;
    if (n === 1 && o + 16 <= to) { n = Number(v.getBigUint64(o + 8)); head = 16; } else if (n === 0) n = to - o;
    if (n < head || o + n > to) break; // cut off there (a crash): what came before is good
    out.push({ t: name4(v, o + 4), o, in: o + head, end: o + n });
    o += n;
  }
  return out;
}
const inside = (v, b, ...path) => path.reduce((x, t) => x && boxes(v, x.in, x.end).find(y => y.t === t), b);

// A recording in MP4 is a head and many small parts of a few seconds. Returns pieces that are whole files by themselves,
// [{ at: second where it starts, data: Uint8Array }], covering from..to; null if the file is not made like that.
export function cutSound(buf, from = 0, to = Infinity, sec = PIECE_SEC, bytes = PIECE_BYTES) {
  const v = new DataView(buf), all = boxes(v, 0, buf.byteLength), moov = all.find(b => b.t === 'moov');
  const mdhd = moov && inside(v, moov, 'trak', 'mdia', 'mdhd');
  if (!mdhd) return null;
  const scale = v.getUint32(mdhd.in + (v.getUint8(mdhd.in) === 1 ? 20 : 12)), bits = [];
  for (const b of all) {
    if (b.t === 'moof') {
      const td = inside(v, b, 'traf', 'tfdt');
      if (!td) return null;
      const long = v.getUint8(td.in) === 1, base = long ? Number(v.getBigUint64(td.in + 4)) : v.getUint32(td.in + 4);
      bits.push({ o: b.o, end: b.end, td: td.in + 4, long, base, at: base / scale });
    } else if (b.t === 'mdat' && bits.length) bits[bits.length - 1].end = b.end;
  }
  if (!bits.length || !scale) return null;
  const want = bits.filter((b, i) => b.at < to && (i + 1 === bits.length || bits[i + 1].at > from)), groups = [];
  for (const b of want) {
    const g = groups[groups.length - 1];
    if (g && b.at - g[0].at < sec && b.end - g[0].o < bytes) g.push(b); else groups.push([b]);
  }
  const first = all.find(b => b.t === 'moof').o;
  return groups.map(g => {
    const data = new Uint8Array(first + g.reduce((n, b) => n + b.end - b.o, 0)), d = new DataView(data.buffer);
    data.set(new Uint8Array(buf, 0, first));
    let p = first;
    for (const b of g) { // the piece starts at 0, so the times in Google's answer count from there
      data.set(new Uint8Array(buf, b.o, b.end - b.o), p);
      const q = p + b.td - b.o;
      if (b.long) d.setBigUint64(q, BigInt(b.base - g[0].base)); else d.setUint32(q, b.base - g[0].base);
      p += b.end - b.o;
    }
    return { at: g[0].at, data };
  });
}

// ------------------------------------------------------------------ asking Google
const PROMPT = 'Transcribe this recording completely. The speaker mixes English and Hindi in one sentence. Keep each word in the script of its own language: English words in Latin letters (filter, sediment, recycle, PDF), Hindi words in Devanagari (करता है, इस तरीके से). Example: "migrate birds को filter करता है, ground water को recharge करता है". Do not translate, shorten, explain or correct anything, and never invent words. One list item is one sentence of about 5 to 20 words, never a single word. Give the second at which each sentence starts.';
const ANSWER = { type: 'ARRAY', items: { type: 'OBJECT', properties: { t: { type: 'NUMBER' }, s: { type: 'STRING' } }, required: ['t', 's'], propertyOrdering: ['t', 's'] } };

const seconds = t => {
  if (typeof t === 'number') return t;
  const p = String(t).split(':').map(Number);
  return p.reduce((n, x) => n * 60 + x, 0);
};
// Google's answer -> [[second, sentence]]. An answer that stops in the middle keeps its whole sentences.
export function readLines(raw, long = Infinity) {
  let list;
  try { list = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch {
    list = (raw.match(/\{[^{}]*\}/g) || []).map(x => { try { return JSON.parse(x); } catch { return null; } });
  }
  const out = [];
  let last = 0;
  for (const l of Array.isArray(list) ? list : []) {
    const s = l && typeof l.s === 'string' ? l.s.replace(/\s+/g, ' ').trim() : '', t = l ? seconds(l.t) : NaN;
    if (!s) continue;
    last = Math.max(last, Number.isFinite(t) ? Math.min(Math.max(0, t), long) : last); // never backwards
    out.push([last, s]);
  }
  return joinLines(out);
}
// Google sometimes answers word by word (the owner's notes of 2026-12-11): short bits that follow each other become one line.
export function joinLines(lines) {
  const out = [];
  let last = -9;
  for (const [t, s] of lines) {
    const cur = out[out.length - 1];
    if (cur && t - last <= 4 && cur[1].split(' ').length < 8 && !/[.?!।]$/.test(cur[1])) cur[1] += ' ' + s; else out.push([t, s]);
    last = t;
  }
  return out;
}
const base64 = data => new Promise((res, rej) => {
  const f = new FileReader();
  f.onload = () => res(f.result.slice(f.result.indexOf(',') + 1));
  f.onerror = () => rej(f.error);
  f.readAsDataURL(new Blob([data]));
});
const stopWith = (message, code) => Object.assign(new Error(message), { code });
let waitUnit = 1000;
export const _setWait = ms => { waitUnit = ms; }; // the checks do not wait for real

async function askGoogle(job, data, mime, models = DEEP_MODELS) {
  const body = JSON.stringify({
    contents: [{ parts: [{ inline_data: { mime_type: mime, data: await base64(data) } }, { text: PROMPT }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: ANSWER }
  });
  for (let round = 0; ; round++) {
    let wait = 0;
    for (const model of models) {
      if (job.stop) throw stopWith('', 'stopped');
      if (!isModelUsable(model)) continue;
      const key = localStorage.getItem('inkleaf.geminiKey');
      let r;
      try {
        r = await countedFetch(fetch, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      } catch { throw stopWith('No internet. What is written down so far is kept.', 'offline'); }
      if (r.ok) {
        reportDirectAi();
        const j = await r.json().catch(() => null), c = j && j.candidates && j.candidates[0];
        const raw = ((c && c.content && c.content.parts) || []).map(p => p.text || '').join('').trim();
        if (raw) return raw;
        wait = wait || 5; // held back or empty: another model, then once more
      } else if (r.status === 429) {
        const a = await readLimitAnswer(r);
        if (a.perDay) markModelSpent(model, a.dayLimit); else wait = Math.max(wait, a.waitMs / 1000 || 20);
      } else {
        const why = await noteGeminiRefusal(model, r);
        if (why === 'later') wait = wait || 6 * (round + 1); // too much to do: often over in seconds (seen 2026-12-11)
        else if (!why) throw stopWith(r.status === 400 || r.status === 401 || r.status === 403 ? 'Google did not accept the Gemini key or this sound.' : `Google answered with an error (${r.status}).`, 'refused');
      }
    }
    if (!wait) throw stopWith('Google\'s free limit for today is used up. It starts again at 1:30 pm (12:30 pm in summer).', 'day');
    if (round >= 4) throw stopWith('Google has too much to do just now. Try again in a few minutes.', 'later');
    job.say('Google asks to wait a little…');
    for (let i = 0; i < Math.min(wait, 90) && !job.stop; i++) await new Promise(res => setTimeout(res, waitUnit));
  }
}

// ------------------------------------------------------------------ the work, one voice note at a time
const jobs = new Map(); // item id -> { text: how far it is, stop }
export const writing = id => jobs.get(id) || null;

// note = { id, data, mime, from, to (seconds in the recording), it, save(fn(old item) -> new item) }
export async function writeDown(note, again = false) {
  if (jobs.has(note.id)) return;
  if (!(localStorage.getItem('inkleaf.geminiKey') || '').trim()) { toast('This needs a free Gemini key: Settings > Gemini API key.', 4500); return; }
  if (!navigator.onLine) { toast('No internet: the sound must go to Google to be written down.', 3500); return; }
  if (localStorage.getItem(OK_KEY) !== '1') {
    if (!await confirmBox('Send the sound to Google?', 'Google\'s Gemini writes it down. On the free plan Google may keep what is sent and use it to improve its products, and people there may hear it. So do not send anything private, or other people who would not want it.', 'Send it')) return;
    localStorage.setItem(OK_KEY, '1');
  }
  if (jobs.has(note.id)) return;
  const job = { text: 'Writing it down…', stop: false, say(t) { job.text = t; bus.emit('voice-text', note.id); } };
  jobs.set(note.id, job);
  bus.emit('voice-text', note.id);
  try {
    const { it, from, to } = note, half = !again && it.tr && it.tf <= from + 1 && it.tu > from && it.tu < to;
    let lines = half ? it.tr.slice() : [], start = half ? it.tu : from;
    let pieces = cutSound(note.data, start, to);
    if (!pieces) {
      if (note.data.byteLength > PIECE_BYTES) throw stopWith('This recording is too long to be written down: this browser saves the sound in one block.', 'big');
      pieces = [{ at: 0, data: note.data }]; // another kind of file: sent whole
      lines = []; start = from;
    }
    const mime = (note.mime || 'audio/mp4').split(';')[0], begun = half ? it.tf : from;
    for (let i = 0; i < pieces.length; i++) {
      job.say(pieces.length > 1 ? `Writing it down… part ${i + 1} of ${pieces.length}` : 'Writing it down…');
      const p = pieces[i], end = i + 1 < pieces.length ? pieces[i + 1].at : to;
      const long = (i + 1 < pieces.length ? pieces[i + 1].at : note.len || Infinity) - p.at; // of the sound sent: a marked part may end before it
      let got = readLines(await askGoogle(job, p.data, mime), long);
      if (!got.length) got = readLines(await askGoogle(job, p.data, mime, DEEP_MODELS.slice().reverse()), long); // now and then empty though somebody speaks
      for (const [t, s] of got) { const at = Math.round((p.at + t) * 10) / 10; if (at >= start - 1 && at <= to + 0.5) lines.push([at, s]); }
      if (JSON.stringify(lines).length > TEXT_MAX) throw stopWith('The text has become too long for one voice note. The first part is kept.', 'long');
      const tr = lines.slice();
      if (!await note.save(o => o && { ...o, tr, tf: begun, tu: end, m: Date.now() })) throw stopWith('The page of this voice note is gone.', 'gone');
      bus.emit('voice-text', note.id);
    }
    if (!document.querySelector('.vo-words:not([hidden])')) toast(lines.length ? 'The voice note is written down.' : 'No words were heard in this voice note.', 2500);
  } catch (e) {
    if (e.code !== 'stopped') { if (!e.code) console.error('Transcribe', e); toast(e.code ? e.message : 'It could not be written down.', 5000); }
  } finally {
    jobs.delete(note.id);
    bus.emit('voice-text', note.id);
  }
}

// ------------------------------------------------------------------ the text in the player
// item() -> the voice note as it is now; range() -> [from, to] being played; go(second) plays from there.
// others: the notes of the same recording (a marked part shows the words of its long recording, not asked twice).
export function textPanel({ item, others, range, go, time, note, edit }) {
  const btn = (title, label, fn, cls = '') => h('button', { class: 'btn sm ' + cls, type: 'button', title, onclick: fn }, label);
  const lines = h('div', { class: 'vo-lines' }), foot = h('div', { class: 'vo-row vo-tfoot' }), el = h('div', { class: 'vo-words', hidden: true }, lines, foot);
  let rows = [];
  const covers = (o, a, b) => o.tr && o.tf <= a + 2 && o.tu >= b - 2;
  const source = () => { const it = item(), [a, b] = range(); return covers(it, a, b) ? it : others().find(o => covers(o, a, b)) || (it.tr ? it : null); };
  const button = btn('The words of this voice note', '', () => {
    if (!source() && !writing(item().id)) { el.hidden = false; writeDown(note()); return; }
    el.hidden = !el.hidden;
    draw();
  }, 'vo-text-b');
  function draw() {
    const it = item(), [a, b] = range(), job = writing(it.id), src = source(), full = src && covers(src, a, b);
    button.textContent = src || job ? 'Text' : 'Transcribe';
    button.hidden = !src && !job && !edit;
    button.classList.toggle('on', !el.hidden);
    if (!src && !job) el.hidden = true;
    if (el.hidden) return;
    const list = src ? joinLines(src.tr.filter(l => l[0] >= a - 1 && l[0] <= b + 0.5)) : [];
    rows = list.map(([t, s]) => ({ t, el: h('button', { class: 'vo-line', type: 'button', title: 'Play from here', onclick: () => go(Math.max(a, t)) }, h('span', null, time(Math.max(0, t - a))), s) }));
    lines.replaceChildren(...rows.map(r => r.el));
    if (!rows.length) lines.append(h('p', { class: 'vo-size' }, job ? '' : 'No words were heard.'));
    foot.replaceChildren(...[
      job ? h('span', { class: 'vo-word' }, job.text) : null, h('div', { class: 'grow' }),
      job ? btn('Stop: what is written so far stays', 'Stop writing', () => { job.stop = true; job.say('Stopping…'); }) : null,
      rows.length ? btn('Copy the text', 'Copy', async () => {
        try { await navigator.clipboard.writeText(rows.map(r => r.el.lastChild.textContent).join('\n')); toast('Copied', 1500); } catch { toast('This browser would not copy the text.'); }
      }) : null,
      !job && edit && src && !full ? btn('Write down the rest', 'Go on', () => writeDown(note()), 'primary') : null,
      !job && edit && full ? btn('Write it down once more', 'Again', () => writeDown(note(), true)) : null,
      !job && edit && it.tr ? btn('Remove the text, keep the sound', 'Remove', async () => {
        if (await confirmBox('Remove the text', 'The sound stays. It can be written down again.', 'Remove', true)) note().save(o => { if (!o) return o; const n = { ...o, m: Date.now() }; delete n.tr; delete n.tf; delete n.tu; return n; });
      }) : null
    ].filter(Boolean));
  }
  // The sentence being played is marked and kept in sight.
  let was = null;
  const tick = t => {
    if (el.hidden) return;
    let on = null;
    for (const r of rows) if (r.t <= t + 0.2) on = r.el;
    if (on === was) return;
    if (was) was.classList.remove('on');
    was = on;
    if (on) { on.classList.add('on'); lines.scrollTop = on.offsetTop - lines.clientHeight / 2; }
  };
  return { el, button, draw, tick };
}

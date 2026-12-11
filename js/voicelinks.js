// Recording links in an exported PDF (vB36, owner, 2026-12-11: "save these in Google Drive and create a link of each ...
// you only have to put the link of that recording ... once someone opens the PDF in Adobe Reader or a browser, it can be played").
//
// Before a PDF with voice notes is made, the person ticks the recordings that get a link. Nothing is ticked by itself, only
// what has a link already: a link works for everyone who has it. A ticked recording is copied to the person's own Google Drive
// (folder Inkleaf > Shared recordings, sync.js linkVoice), and its sign in the PDF becomes a link to that copy.
// The voice note keeps the Drive file's id as `lk`, so the next PDF gets the same link. "Only me" in a shared notebook: no
// link. A marked part: only that part is copied (the sound is kept in pieces of 5 seconds, so a little more on each side).
import { db } from './db.js';
import { h } from './util.js';
import { modal, toast, busy, confirmBox } from './ui.js';
import { fmtTime, changeItem } from './voice.js';
import { cutSound } from './transcribe.js';
import { linkVoice, stopVoiceLinks, isSharedDoc, isGuestDoc, voiceLinkState } from './sync.js';

const nameOf = it => (it.s || '').trim() || 'Voice note';

// Asks which recordings get a link, and makes the links.
// -> null: the person closed the question (no PDF); else Map(voice note id -> address), empty = a PDF without links.
export async function askVoiceLinks(doc, pages) {
  const none = new Map(), state = voiceLinkState();
  if (!state.signedIn || isGuestDoc(doc)) return none; // a friend's notebook: the recordings are the friend's to give away
  const shared = await isSharedDoc(doc.id).catch(() => false), rows = [];
  for (const pg of pages) for (const it of pg.items || []) {
    if (it.t !== 'vo' || !it.a) continue;
    const here = await hasSound(it.a);
    rows.push({ pg, it, why: shared && !it.sh ? 'Only me' : here ? '' : 'its sound is not on this device', on: !!it.lk && here && !(shared && !it.sh) });
  }
  if (!rows.length) return none;
  const picked = await ask(doc, rows, state);
  if (!picked) return null;
  return picked.length ? make(doc, picked) : none;
}
async function hasSound(id) { const a = await db.get('assets', id); return !!(a && a.data); }

function ask(doc, rows, state) {
  return new Promise(res => {
    let out = null;
    const order = new Map((doc.pages || []).map((id, i) => [id, i + 1])), can = rows.filter(r => !r.why), list = h('div', { class: 'vl-list' });
    const draw = () => list.replaceChildren(...rows.map(r => {
      const box = h('input', { type: 'checkbox', checked: r.on, disabled: !!r.why || !state.linked, onchange: e => { r.on = e.currentTarget.checked; drawAll(); } });
      return h('div', { class: 'vl-row' + (r.why ? ' off' : '') },
        h('label', null, box, h('span', null, h('b', null, nameOf(r.it)),
          h('small', null, [`Page ${order.get(r.pg.id) || '?'}`, fmtTime(r.it.d), r.it.from != null ? 'marked part' : '', r.why, r.it.lk ? 'has a link' : ''].filter(Boolean).join(' · ')))),
        r.it.lk ? h('button', { class: 'btn sm', type: 'button', title: 'Nobody can open its link any more', onclick: () => stop(r) }, 'Stop link') : null);
    }));
    const all = h('button', { class: 'btn sm vl-all', type: 'button', onclick: () => { const on = !can.every(r => r.on); for (const r of can) r.on = on; draw(); drawAll(); } });
    const drawAll = () => { all.textContent = can.length && can.every(r => r.on) ? 'Tick none' : 'Tick all'; };
    const stop = async r => {
      const id = r.it.lk, did = await stopVoiceLinks([id]);
      const { lk, ...rest } = r.it;
      r.it = rest; r.on = false;
      await changeItem(doc.id, r.pg.id, r.it.id, o => { if (!o) return o; const n = { ...o, m: Date.now() }; delete n.lk; return n; });
      draw(); drawAll();
      toast(did ? 'The link is stopped: it does not open any more.' : 'Google Drive did not answer. Inkleaf stops the link as soon as it can.', 4000);
    };
    draw(); drawAll();
    modal({
      title: 'Voice notes in this PDF',
      body: h('div', { class: 'vl' },
        h('p', { class: 'modal-text' }, 'Tick the recordings that can be played from the PDF. Each one is copied to your Google Drive, and its sign in the PDF opens it.'),
        state.linked ? h('p', { class: 'modal-text vl-warn' }, 'Anyone who has the PDF or the link can listen, and Google may show them your name.')
          : h('p', { class: 'modal-text vl-warn' }, 'Google Drive is not linked, so links cannot be made now. Link it in Settings first.'),
        rows.some(r => r.it.from != null) ? h('p', { class: 'modal-text' }, 'From a marked part, up to 5 seconds more can be heard before and after it.') : null,
        can.length > 1 && state.linked ? all : null, list),
      onClose: () => res(out),
      actions: [{ label: 'Make the PDF', primary: true, onClick: () => { out = state.linked ? can.filter(r => r.on) : []; } }]
    });
  });
}

async function make(doc, rows) {
  const out = new Map(), b = busy('Copying recordings to Google Drive...');
  let failed = 0, why = '';
  try {
    for (const [i, r] of rows.entries()) {
      b.set(`Copying recordings to Google Drive... ${i + 1} of ${rows.length}`);
      try {
        const a = await db.get('assets', r.it.a), mime = (a.mime || 'audio/mp4').split(';')[0];
        let data = a.data;
        if (r.it.from != null) { // never the whole recording for one part of it
          const cut = cutSound(a.data instanceof Blob ? await a.data.arrayBuffer() : a.data, r.it.from, r.it.to, Infinity, Infinity);
          if (!cut || !cut.length) throw new Error('this marked part cannot be cut out of its recording');
          data = cut[0].data;
        }
        const ext = /mp4|m4a|aac/.test(mime) ? '.m4a' : /webm/.test(mime) ? '.webm' : /ogg/.test(mime) ? '.ogg' : /wav/.test(mime) ? '.wav' : '';
        const name = `${doc.title || 'Notebook'} - ${nameOf(r.it)} (${fmtTime(r.it.d).replace(/:/g, '.')})`.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 150) + ext;
        const f = await linkVoice({ docId: doc.id, pageId: r.pg.id, it: r.it, blob: new Blob([data], { type: mime }), mime, name });
        if (f.id !== r.it.lk) await changeItem(doc.id, r.pg.id, r.it.id, o => o && { ...o, lk: f.id, m: Date.now() });
        out.set(r.it.id, f.url);
      } catch (e) { console.warn('No link for a voice note', e); failed++; why = e.message || String(e); }
    }
  } finally { b.done(); }
  if (failed && !await confirmBox('Some links are missing', `${failed === 1 ? 'One recording' : failed + ' recordings'} could not get a link: ${why}. Make the PDF without ${failed === 1 ? 'it' : 'them'}?`, 'Make the PDF')) return null;
  return out;
}

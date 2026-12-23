// The voice notes of a notebook in one list, Play all, and Recall (vB29, step 2 of voice notes).
// Recall: the place on the page is shown and the person says the point aloud first, then listens; what was missed comes
// again at the end of the round. Nothing is stored: a round is a round.
import { db } from './db.js';
import { h, bus } from './util.js';
import { toast } from './ui.js';
import { I } from './icons.js';
import { regionCanvas } from './pageshots.js';
import { isSharedDoc } from './sync.js';
import { openVoice, playList, closePlayer, playing, recState, fmtTime } from './voice.js';

// Every finished voice note, in the order of the pages. split = a long recording that has marked parts.
export function voiceRows(pages) {
  const rows = [];
  pages.forEach((pg, i) => { for (const it of pg.items || []) if (it.t === 'vo' && it.a) rows.push({ pg, pageId: pg.id, i, it }); });
  const cut = new Set(rows.filter(r => r.it.from != null).map(r => r.it.a));
  for (const r of rows) r.split = r.it.from == null && cut.has(r.it.a);
  return rows.sort((a, b) => a.i - b.i || a.it.y - b.it.y || a.it.x - b.it.x);
}
// What Play all and Recall go through: the marked parts stand for their long recording, or they would be heard twice.
export const voiceQueue = rows => rows.filter(r => !r.split);

// The day it was recorded is in the recording's id.
function dayOf(it) {
  const t = parseInt(String(it.ra || '').slice(0, 8), 36);
  return t > 1.7e12 && t < Date.now() + 864e5 ? new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
}
const btn = (label, fn, cls = '') => h('button', { class: 'btn sm ' + cls, type: 'button', onclick: fn }, label);

let openView = null;
export const closeVoiceList = () => { if (openView) openView(); };

// getPages() -> the pages as they are now; goTo(pg, box) shows a place in the notebook.
export function openVoiceList({ docId, getPages, edit, guest, goTo }) {
  closeVoiceList();
  if (!voiceRows(getPages()).length) { toast('No voice notes in this notebook yet. Hold a finger on a page and choose "Record voice note".', 4500); return; }
  let recall = null, here = new Set(), shared = false;
  const can = it => here.has(it.a) || !!guest; // in a friend's notebook the sound comes when it is played
  const list = h('div', { class: 'hlv-list' }), head = h('div', { class: 'hlv-head' });
  const view = h('div', { class: 'hlview vo-view' }, head, list);
  const offs = [];
  const close = () => {
    if (openView !== close) return;
    openView = null;
    if (recall) closePlayer(); // in Recall the player belongs to the question; from the list it may go on
    for (const f of offs) f();
    view.remove();
  };
  const onEsc = e => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open], .pop')) return;
    e.stopPropagation();
    if (recall) endRecall(); else close();
  };
  document.addEventListener('keydown', onEsc, true);
  window.addEventListener('hashchange', close);
  offs.push(() => document.removeEventListener('keydown', onEsc, true), () => window.removeEventListener('hashchange', close));
  offs.push(bus.on('voice-follow', close), bus.on('voice-place', at => { if (recall && recall.show) recall.show(at); }));
  offs.push(bus.on('voice-play', mark), bus.on('voice-changed', () => { if (!recall) drawList(); }));
  const ready = () => {
    if (recState() === 'on') { toast('Pause or stop the recording first, then listen.', 3000); return null; }
    const q = voiceQueue(voiceRows(getPages())).filter(r => can(r.it));
    if (!q.length) { toast('The voice notes have not arrived on this device yet.', 3500); return null; }
    return q;
  };

  function mark() {
    const p = playing();
    for (const c of list.querySelectorAll('.vo-item')) {
      const on = !!p && c.dataset.id === p.id, b = c.querySelector('.vo-go');
      if (on && !c.classList.contains('on')) c.scrollIntoView({ block: 'nearest' });
      c.classList.toggle('on', on);
      b.innerHTML = on && !p.paused ? I.pause : I.play;
      b.title = on && !p.paused ? 'Pause' : 'Play';
    }
  }
  function drawList() {
    const rows = voiceRows(getPages()), q = voiceQueue(rows), total = q.reduce((n, r) => n + (r.it.d || 0), 0);
    head.replaceChildren(
      h('b', { class: 'hlv-title' }, `Voice notes (${rows.length})`),
      h('span', { class: 'vo-size' }, fmtTime(total) + ' in all'),
      h('div', { class: 'hlv-acts' },
        btn('Play all', () => { const r = ready(); if (r) { close(); playList(r, { docId, edit, guest }); } }, 'primary'), // the notebook shows the pages (vB34)
        btn('Recall', () => { const r = ready(); if (r) startRecall(r); })),
      h('button', { class: 'ic hlv-x', type: 'button', title: 'Close (Esc)', html: I.close, onclick: close }));
    list.replaceChildren(...rows.map(({ pg, i, it, split }) => h('div', { class: 'hlv-card vo-item', 'data-id': it.id },
      h('button', { class: 'ic vo-go', type: 'button', title: 'Play', html: I.play, onclick: () => openVoice({ docId, pageId: pg.id, it, edit, guest, covered: true }) }),
      h('span', { class: 'tag-dot', style: { background: it.c || '#a5d8ff' } }),
      h('div', { class: 'vo-text' },
        h('b', { class: it.s ? '' : 'none' }, it.s || (it.gn > 1 ? `Part ${it.gn} of a long recording` : 'No title')),
        h('span', { class: 'vo-size' }, [`Page ${i + 1}`, fmtTime(it.d), dayOf(it), it.tr && it.tr.length ? 'with text' : '', it.from != null ? 'marked part' : split ? 'long recording, its parts are in Play all' : '', shared ? (it.sh ? 'friends can hear' : 'only me') : '', can(it) ? '' : 'not on this device yet'].filter(Boolean).join(' · '))),
      btn('Go to it', () => { close(); goTo(pg, { x: it.x, y: it.y, w: it.w, h: it.h }); }))));
    if (!rows.length) list.replaceChildren(h('p', { class: 'card-done' }, 'No voice notes left in this notebook.'));
    mark();
  }

  // --- Recall
  function startRecall(rows) {
    closePlayer();
    const queue = rows.slice();
    for (let k = queue.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [queue[k], queue[j]] = [queue[j], queue[k]]; }
    recall = { queue, all: queue.length, done: 0, first: 0, missed: new Set() };
    drawRecall();
  }
  function endRecall() { closePlayer(); recall = null; drawList(); }
  function drawRecall() {
    const R = recall, r = R.queue[0];
    head.replaceChildren(
      h('b', { class: 'hlv-title' }, 'Recall'),
      h('span', { class: 'vo-size' }, r ? `${R.done} of ${R.all} done` : ''),
      h('div', { class: 'hlv-acts' }, btn('Back to the list', endRecall)),
      h('button', { class: 'ic hlv-x', type: 'button', title: 'Close (Esc)', html: I.close, onclick: close }));
    if (!r) {
      list.replaceChildren(h('div', { class: 'vo-recall' },
        h('p', { class: 'card-done' }, `Done. You remembered ${R.first} of ${R.all} the first time.`),
        h('div', { class: 'card-foot' }, btn('Back to the list', endRecall), btn('Again', () => { const q = ready(); if (q) startRecall(q); }, 'primary'))));
      return;
    }
    const pic = h('canvas', { class: 'hlv-pic' }), foot = h('div', { class: 'card-foot' }), { pg, it } = r;
    const next = good => {
      closePlayer();
      R.queue.shift();
      if (good) { R.done++; if (!R.missed.has(it.id)) R.first++; } else { R.missed.add(it.id); R.queue.push(r); }
      drawRecall();
    };
    const listen = () => {
      foot.replaceChildren(btn('Hear it again', listen), btn('Missed it', () => next(false), 'danger'), btn('I remembered', () => next(true), 'primary'));
      openVoice({ docId, pageId: pg.id, it, edit, guest, again: true, covered: true });
    };
    foot.append(btn('Listen', listen, 'primary'));
    list.replaceChildren(h('div', { class: 'vo-recall' },
      h('p', { class: 'card-q' }, it.s || 'What did you say about this place?'),
      h('p', { class: 'vo-size' }, `Page ${r.i + 1} · ${fmtTime(it.d)}. Say it aloud in your own words first, then listen.`),
      foot, h('div', { class: 'hlv-card' }, pic)));
    // The picture shows the place, and while listening it goes along with the voice (one picture at a time, the newest wins).
    let drawing = null, want = null;
    const paint = async (page, mid, high) => {
      const y = Math.max(0, Math.min(page.h - high, mid - high / 2)), c = await regionCanvas(page, { x: 0, y, w: page.w, h: Math.min(page.h - y, high) }, 2, 0);
      pic.width = c.width; pic.height = c.height;
      pic.getContext('2d').drawImage(c, 0, 0);
      c.width = c.height = 0;
    };
    R.show = at => {
      want = at;
      if (!drawing) drawing = (async () => {
        while (want && pic.isConnected) { const a = want, page = getPages().find(p => p.id === a.pageId); want = null; if (page) await paint(page, a.y, 330); await new Promise(r => setTimeout(r, 300)); }
      })().catch(() => {}).finally(() => { drawing = null; });
    };
    paint(pg, it.y + 25, 230).catch(() => pic.parentNode && pic.parentNode.remove()); // the PDF is not on this device: the title is enough
  }

  openView = close;
  document.body.append(view);
  drawList();
  if (!guest) isSharedDoc(docId).then(y => { shared = y; if (y && openView === close && !recall) drawList(); }).catch(() => {});
  db.filesHere([...new Set(voiceRows(getPages()).map(r => r.it.a))]).then(s => { here = s; if (openView === close && !recall) drawList(); }).catch(() => {});
}

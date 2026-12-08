// Notebook flashcards: spaced repetition scheduling, study view, and highlight-linked cloze cards.
import { h, uid, clamp, fill } from './util.js';
import { I } from './icons.js';
import { modal, promptText, confirmBox, toast } from './ui.js';
import * as R from './render.js';
import { regionCanvas, hlShot } from './pageshots.js';

const CARD_DAYS = [0, 1, 3, 7, 16, 35];
export const boxOf = b => ({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) });
export const clozeRegion = (pg, b) => {
  const y = clamp(b.y - 34, 0, pg.h);
  return { x: 0, y: Math.round(y), w: pg.w, h: Math.round(Math.min(pg.h, b.y + b.h + 34) - y) };
};

export function createFlashcards({ getDoc, getPages, getSel, goToRect, queueTray, onSaveCards, canEdit }) {
  function cardArea(c) {
    const pg = getPages().find(p => p.id === c.p);
    if (!pg) return null;
    if (!c.h) return c.r ? { pg, r: c.r, mk: c.mk } : null;
    const hs = new Set(c.h), its = pg.items.filter(it => hs.has(it.id));
    if (!its.length) return null;
    const u = R.unionBounds(its), w = Math.max(...its.map(it => it.w || 12));
    const mk = boxOf({ x: u.x + w * 0.4, y: u.y + w * 0.45, w: Math.max(4, u.w - w * 0.8), h: Math.max(4, u.h - w * 0.9) });
    return { pg, mk, r: clozeRegion(pg, mk), its };
  }

  const dueCards = () => (getDoc().cards || []).filter(c => (c.due || 0) <= Date.now() && cardArea(c));

  function saveCards(cards) {
    if (canEdit && !canEdit()) return;
    const doc = getDoc(), now = Date.now();
    const before = new Map((doc.cards || []).map(c => [c.id, c])), keep = new Set(cards.map(c => c.id));
    const dels = { ...(doc.cardDels || {}) };
    for (const id of before.keys()) if (!keep.has(id)) dels[id] = now;
    for (const id in dels) if (now - dels[id] > 120 * 864e5) delete dels[id];
    doc.cards = cards.map(c => (before.get(c.id) === c ? c : { ...c, m: now }));
    doc.cardDels = dels;
    queueTray();
    onSaveCards();
  }

  function addCard(c, quiet) {
    saveCards([...(getDoc().cards || []), { id: uid(), box: 0, due: 0, ...c }]);
    if (!quiet) toast('Flashcard added. Study them from More > Flashcards.', 2600);
  }

  async function cardFromSel() {
    const sel = getSel();
    if (!sel) return;
    const pg = sel.pv.page, r = boxOf(sel.b);
    const q = await promptText('Question for this flashcard (the selection is the answer)', '', 'For example: State Newton\'s second law');
    if (q == null) return;
    if (q) addCard({ p: pg.id, r, q });
    else addCard({ p: pg.id, r: clozeRegion(pg, r), mk: r });
  }

  function cardsDialog() {
    const doc = getDoc();
    const cards = (doc.cards || []).filter(c => cardArea(c));
    if (!cards.length) {
      toast('No flashcards yet. Select something and choose More > Make a flashcard, or make them from More > Highlights.', 5000);
      return;
    }
    const due = dueCards();
    let m = null;
    m = modal({
      title: 'Flashcards',
      body: h('div', null,
        h('p', { class: 'modal-text' }, `${cards.length} card${cards.length === 1 ? '' : 's'} in this notebook, ${due.length} to review now.`),
        h('p', { class: 'modal-text small' }, 'Cards you get right come back after 1, 3, 7, 16 and then 35 days. Cards you miss come back the same day.'),
        h('div', { class: 'row' },
          h('button', {
            class: 'btn', type: 'button',
            onclick: async () => {
              if (!await confirmBox('Delete all flashcards', `Delete all ${cards.length} flashcards of this notebook? Your pages are not affected.`, 'Delete', true)) return;
              saveCards([]);
              m.close();
            }
          }, 'Delete all'))),
      actions: [
        { label: 'Close' },
        { label: 'Review all', onClick: () => { studyCards(cards.slice()); } },
        due.length ? { label: `Study ${due.length} due`, primary: true, onClick: () => { studyCards(due); } } : null
      ].filter(Boolean)
    });
  }

  function studyCards(queue) {
    let i = 0, shown = false, right = 0, m = null;
    const body = h('div', { class: 'card-view' });
    const foot = h('div', { class: 'card-foot' });
    const grade = g => {
      const doc = getDoc(), c = queue[i], all = (doc.cards || []).slice(), k = all.findIndex(x => x.id === c.id);
      if (k >= 0) {
        const box = g === 0 ? 0 : clamp((c.box || 0) + g, 1, CARD_DAYS.length - 1);
        all[k] = { ...c, box, due: g === 0 ? Date.now() + 10 * 60e3 : Date.now() + CARD_DAYS[box] * 864e5 };
        saveCards(all);
      }
      if (g) right++;
      i++;
      shown = false;
      draw();
    };
    const draw = async () => {
      if (i >= queue.length) {
        fill(body, h('p', { class: 'card-done' }, `Done. ${right} of ${queue.length} right.`));
        fill(foot, h('button', { class: 'btn primary', type: 'button', onclick: () => m.close() }, 'Close'));
        return;
      }
      const c0 = queue[i], A = cardArea(c0);
      if (!A) { queue.splice(i, 1); draw(); return; }
      const c = { ...c0, r: A.r, mk: A.mk }, pg = A.pg;
      const head = h('div', { class: 'card-head' }, `Card ${i + 1} of ${queue.length}`,
        h('button', {
          class: 'ic sm danger', type: 'button', title: 'Delete this card', html: I.trash,
          onclick: () => { saveCards((getDoc().cards || []).filter(x => x.id !== c.id)); queue.splice(i, 1); shown = false; draw(); }
        }));
      const pic = h('canvas', { class: 'card-c' });
      const k = Math.min(3, 1500 / Math.max(c.r.w, 1));
      const put = src => { pic.width = src.width; pic.height = src.height; pic.getContext('2d').drawImage(src, 0, 0); };
      if (!shown) {
        if (c.q) fill(body, head, h('p', { class: 'card-q' }, c.q));
        else { fill(body, head, pic); (A.its ? hlShot(pg, A.its, c.mk) : regionCanvas(pg, c.r, k, 0, c.mk)).then(put).catch(() => {}); }
        fill(foot, h('button', { class: 'btn primary', type: 'button', onclick: () => { shown = true; draw(); } }, 'Show the answer'));
      } else {
        fill(body, head, c.q ? h('p', { class: 'card-q' }, c.q) : null, pic);
        (A.its ? hlShot(pg, A.its) : regionCanvas(pg, c.r, k, c.q ? 6 : 0)).then(put).catch(() => {});
        fill(foot,
          h('button', { class: 'btn', type: 'button', onclick: () => { m.close(); goToRect(pg, c.mk || c.r); } }, 'Open the page'),
          h('button', { class: 'btn danger', type: 'button', onclick: () => grade(0) }, 'Missed'),
          h('button', { class: 'btn', type: 'button', onclick: () => grade(1) }, 'Got it'),
          h('button', { class: 'btn primary', type: 'button', onclick: () => grade(2) }, 'Easy'));
      }
    };
    m = modal({ title: 'Study', wide: true, body: h('div', null, body, foot) });
    m.el.classList.add('xl');
    draw();
  }

  return { cardArea, dueCards, saveCards, addCard, cardFromSel, cardsDialog, studyCards };
}

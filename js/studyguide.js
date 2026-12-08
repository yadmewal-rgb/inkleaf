// Study guide of a notebook and Topics of all notebooks (owner, 2026-12-08: "build all"), made from the Deep Index
// Study Packs (deepindex.js). Everything here only reads what indexing saved: no AI calls, works offline.
// Text from the AI is only ever put in as text, never as HTML.
import { h } from './util.js';
import { modal, toast, busy } from './ui.js';
import {
  deepDocPages, deepIndexedPages, groupTopics, isDocDeepPinned, toggleDocDeepPin, startDeepIndexing, getDeepStatus
} from './deepindex.js';

function termRows(rec) {
  return (rec.terms || []).filter(t => t && t.term).map(t => {
    const tr = t.tr && typeof t.tr === 'object' ? (t.tr[rec.lang] || Object.values(t.tr)[0] || '') : '';
    return { term: String(t.term), meaning: String(t.meaning || ''), tr: String(tr || '') };
  });
}

// One page's part of the guide (also used for printing).
function pageBlock({ num, rec, stale }, onOpen) {
  const terms = termRows(rec);
  return h('section', { class: 'sg-page' },
    h('div', { class: 'sg-page-head' },
      h('b', null, `Page ${num}`),
      stale ? h('span', { class: 'sg-stale', title: 'Written on after it was indexed' }, 'changed since') : null,
      onOpen ? h('button', { class: 'btn sm sg-open', type: 'button', onclick: onOpen }, 'Open page') : null),
    rec.summary ? h('p', { class: 'sg-sum' }, rec.summary) : null,
    (rec.topics || []).length ? h('div', { class: 'di-pills' }, rec.topics.map(t => h('span', { class: 'di-pill' }, String(t)))) : null,
    terms.length ? h('dl', { class: 'sg-terms' }, terms.flatMap(t => [
      h('dt', null, t.term, t.tr ? h('span', { class: 'sg-tr', lang: rec.lang || 'hi' }, ' · ' + t.tr) : null),
      t.meaning ? h('dd', null, t.meaning) : h('dd', null, '')
    ])) : null);
}

function guideText(doc, pages) {
  const out = [`${doc.title || 'Untitled'}: study guide`, ''];
  for (const p of pages) {
    if (!p.rec) continue;
    out.push(`Page ${p.num}`);
    if (p.rec.summary) out.push(p.rec.summary);
    if ((p.rec.topics || []).length) out.push('Topics: ' + p.rec.topics.join(', '));
    for (const t of termRows(p.rec)) out.push(`- ${t.term}${t.tr ? ' (' + t.tr + ')' : ''}${t.meaning ? ': ' + t.meaning : ''}`);
    out.push('');
  }
  return out.join('\n').trim();
}

// Print / Save as PDF: the guide goes into #print-root (the print styles show only that), then the browser's own
// print window, which also offers "Save as PDF". Must run straight from a tap (iPad/phone ignore a late print).
function printGuide(doc, pages) {
  document.getElementById('print-root')?.remove();
  const root = h('div', { id: 'print-root' },
    h('div', { class: 'sg-print' },
      h('h1', null, `${doc.title || 'Untitled'}: study guide`),
      pages.filter(p => p.rec).map(p => pageBlock(p, null))));
  document.body.append(root);
  const done = () => { root.remove(); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  setTimeout(done, 10 * 60e3);
  if (typeof window.print !== 'function') { toast('This browser cannot print here. Use Copy as text instead.', 5000); done(); return; }
  try { window.print(); } catch (e) { toast('Printing did not start: ' + e.message, 5000); done(); }
}

// opts.openPage(num) opens that page (inside the editor: scrolls to it); else the notebook opens at that page.
export async function openStudyGuide(docId, opts = {}) {
  const b = busy('Making the study guide...');
  let data;
  try { data = await deepDocPages(docId); } finally { b.done(); }
  if (!data) { toast('That notebook is not here.'); return; }
  const { doc, pages } = data;
  const indexed = pages.filter(p => p.rec);
  const left = pages.length - indexed.length;
  let m = null;
  const open = p => {
    m && m.close();
    if (opts.openPage) opts.openPage(p.num, p.pg.id);
    else location.hash = `#/d/${doc.id}?p=${p.num}`;
  };
  const st = getDeepStatus();
  const leftBox = left ? h('div', { class: 'sg-left' },
    h('span', null, indexed.length
      ? `${left} of ${pages.length} pages are not indexed yet (blank pages are never indexed).`
      : 'No page of this notebook is indexed yet.'),
    h('button', {
      class: 'btn sm', type: 'button',
      onclick: async () => {
        if (!isDocDeepPinned(doc.id)) toggleDocDeepPin(doc.id);
        const s = await startDeepIndexing();
        toast(s.state === 'error' ? s.err : st.running ? 'Indexing is running; this notebook now goes first.' : 'Indexing started; this notebook goes first.', 5000);
      }
    }, 'Index this notebook first')) : null;
  const body = h('div', { class: 'sg' },
    h('div', { class: 'di-sub' }, `${indexed.length} page${indexed.length === 1 ? '' : 's'} with a summary · made by Deep AI Indexing, works offline`),
    leftBox,
    indexed.length ? indexed.map(p => pageBlock(p, () => open(p))) : null);
  m = modal({
    title: `Study guide · ${doc.title || 'Untitled'}`,
    wide: true,
    body,
    actions: indexed.length ? [
      {
        label: 'Copy as text', onClick: async () => {
          try { await navigator.clipboard.writeText(guideText(doc, pages)); toast('Study guide copied'); } catch { toast('This browser would not copy it.'); }
          return false;
        }
      },
      { label: 'Print / Save as PDF', primary: true, onClick: () => { printGuide(doc, pages); return false; } }
    ] : []
  });
  return m;
}

// Topics of all notebooks: every topic and key word the index found, with the pages about it, across notebooks.
export async function openTopics() {
  const b = busy('Collecting topics...');
  let entries;
  try { entries = await deepIndexedPages(); } finally { b.done(); }
  let m = null, open = null;
  const listBox = h('div', { class: 'tp-list' });
  const search = h('input', { class: 'inp search tp-search', type: 'search', placeholder: 'Find a topic or key word', 'aria-label': 'Find a topic' });
  const draw = () => {
    const groups = groupTopics(entries, search.value);
    if (!entries.length) {
      listBox.replaceChildren(h('p', { class: 'modal-text' }, 'Nothing indexed yet. Settings > Deep AI Indexing makes a summary, topics and key words for each page.'));
      return;
    }
    if (!groups.length) { listBox.replaceChildren(h('p', { class: 'modal-text' }, 'No topic or key word matches.')); return; }
    const shown = groups.slice(0, 200);
    listBox.replaceChildren(...shown.map(g => {
      const det = h('details', { class: 'tp-item' },
        h('summary', null,
          h('span', { class: 'tp-name' }, g.label),
          h('span', { class: 'tp-kind' }, g.kind === 'topic' ? 'topic' : 'key word'),
          h('span', { class: 'side-badge' }, String(g.pages.length))),
        h('div', { class: 'tp-pages' }, g.pages.map(e => h('button', {
          class: 'tp-page', type: 'button',
          onclick: () => { m && m.close(); location.hash = `#/d/${e.docId}?p=${e.num}`; }
        },
          h('b', null, `${e.title} · page ${e.num}`),
          e.rec.summary ? h('span', { class: 'tp-sum' }, e.rec.summary) : null))));
      if (search.value.trim() && shown.length <= 3) det.open = true;
      return det;
    }), groups.length > shown.length ? h('p', { class: 'di-sub' }, `${groups.length - shown.length} more: type to narrow down.`) : '');
  };
  search.addEventListener('input', () => { clearTimeout(open); open = setTimeout(draw, 120); });
  draw();
  const notebooks = new Set(entries.map(e => e.docId)).size;
  m = modal({
    title: 'Topics',
    wide: true,
    body: h('div', { class: 'tp' },
      h('div', { class: 'di-sub' }, `${entries.length} indexed page${entries.length === 1 ? '' : 's'} in ${notebooks} notebook${notebooks === 1 ? '' : 's'} · tap a topic to see its pages`),
      search, listBox)
  });
  setTimeout(() => search.focus(), 50);
  return m;
}

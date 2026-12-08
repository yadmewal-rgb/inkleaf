// Hold-to-select (vB18, owner: "tap and hold on any text or handwritten ... select that text and option to select
// more with 2 pins ... copy, translate"). The words of a page in reading order, each with its box in page units, from
// three places: the PDF's own text, typed text boxes, and handwriting that handwriting search has read.
// A selection never crosses from one of these to another: the words of one "group" (the PDF text, one typed box, or
// the handwriting) form one list, and the pins move along that list.
import * as R from './render.js';

const mctx = document.createElement('canvas').getContext('2d');
mctx.font = '10px Helvetica, Arial, sans-serif';

// Splits line/run boxes [{t, x, y, w, h, run}] into word boxes using measured text widths.
function runWords(runs) {
  const out = [];
  for (const p of runs) {
    const s = p.t;
    if (!s || !s.trim() || p.w <= 0.5) continue;
    const full = mctx.measureText(s).width || s.length;
    for (const m of s.matchAll(/\S+/g)) {
      const a = mctx.measureText(s.slice(0, m.index)).width / full, b = mctx.measureText(s.slice(0, m.index + m[0].length)).width / full;
      out.push({ t: m[0], x: p.x + p.w * a, y: p.y, w: Math.max(1, p.w * (b - a)), h: p.h, run: p.run || p });
    }
  }
  return out;
}

// PDF text runs split into words. A run is one box; inside it a word's place is found by measuring the letters in
// a plain font and stretching them to the run's width (close enough to put the blue over the right word).
function pdfWords(pg, t) {
  const pb = R.pdfBox(pg);
  return runWords(t.parts.map(p => ({ t: p.t, x: p.x + pb.x, y: p.y + pb.y, w: p.w, h: p.h, run: p })));
}

// OCR lines [{t, b: [ymin, xmin, ymax, xmax]}] (0..1000 inside `box` in page units) split into selectable words.
export function ocrWords(box, lines) {
  if (!box || !Array.isArray(lines) || !lines.length) return [];
  const runs = [];
  for (const l of lines) {
    if (!l || !l.t || !Array.isArray(l.b) || l.b.length !== 4) continue;
    const [y0, x0, y1, x1] = l.b;
    runs.push({
      t: l.t,
      x: box.x + (x0 / 1000) * box.w,
      y: box.y + (y0 / 1000) * box.h,
      w: Math.max(1, ((x1 - x0) / 1000) * box.w),
      h: Math.max(2, ((y1 - y0) / 1000) * box.h)
    });
  }
  return runWords(runs);
}

function txWords(it) {
  return R.textWordBoxes(it).filter(b => b.at >= 0).map(b => ({ t: b.word, x: b.x0, y: b.y0, w: b.w, h: b.h, at: b.at, item: it }));
}

// Handwriting read by handwriting search: rows of words, each word the strokes it was read from.
function hwWords(pg, hw) {
  if (!hw || !Array.isArray(hw.r)) return [];
  const byId = new Map(pg.items.filter(it => it.t === 's' && it.tool !== 'hl').map(it => [it.id, it]));
  const out = [];
  for (const r of hw.r) {
    if (!r.t) continue;
    const ws = Array.isArray(r.w) && r.w.length ? r.w : [{ t: r.t, ids: r.ids || [] }];
    ws.forEach((w, i) => {
      const its = (w.ids || []).map(id => byId.get(id)).filter(Boolean);
      if (!w.t || !its.length) return; // erased since it was read
      const b = R.unionBounds(its), m = Math.min(b.w, b.h) * 0.08;
      out.push({ t: w.t, x: b.x + m, y: b.y + m, w: Math.max(2, b.w - 2 * m), h: Math.max(2, b.h - 2 * m), ids: w.ids, lineEnd: i === ws.length - 1 });
    });
  }
  return out;
}

// All the groups of a page: [{kind: 'tx'|'hw'|'img'|'pdf', words, item?}].
// Order: typed boxes -> handwriting -> pasted photos -> PDF text / scanned page.
export function pageGroups(pg, pdfText, hw, imgOcr = []) {
  const groups = [];
  for (const it of pg.items) if (it.t === 'tx' && it.s) { const words = txWords(it); if (words.length) groups.push({ kind: 'tx', words, item: it }); }
  const hws = hwWords(pg, hw);
  if (hws.length) groups.push({ kind: 'hw', words: hws });
  for (const o of imgOcr) {
    if (!o || o.bg) continue;
    const ws = ocrWords(o.box, o.lines);
    if (ws.length) groups.push({ kind: 'img', words: ws });
  }
  if (pdfText) { const ps = pdfWords(pg, pdfText); if (ps.length) groups.push({ kind: 'pdf', words: ps }); }
  for (const o of imgOcr) {
    if (!o || !o.bg) continue;
    const ws = ocrWords(o.box, o.lines);
    if (ws.length) groups.push({ kind: 'img', words: ws });
  }
  return groups;
}

// The word under a point (page units), with some slack for a finger (slack: page units): {group, i} or null.
export function wordAt(groups, x, y, slack = 4) {
  for (const g of groups) {
    let best = -1, bd = Infinity;
    g.words.forEach((w, i) => {
      const dx = x < w.x ? w.x - x : x > w.x + w.w ? x - w.x - w.w : 0;
      const dy = y < w.y ? w.y - y : y > w.y + w.h ? y - w.y - w.h : 0;
      const s = slack + w.h * 0.15;
      if (dx <= s && dy <= s && dx + dy < bd) { bd = dx + dy; best = i; }
    });
    if (best >= 0) return { group: g, i: best };
  }
  return null;
}

// The word of a group nearest a point, for a pin being dragged: lines matter more than sideways distance, and past
// the end of a line the last word of that line counts.
export function nearestWord(group, x, y) {
  let best = 0, bd = Infinity;
  group.words.forEach((w, i) => {
    const dx = x < w.x ? w.x - x : x > w.x + w.w ? x - w.x - w.w : 0;
    const dy = y < w.y ? w.y - y : y > w.y + w.h ? y - w.y - w.h : 0;
    const d = dy * 4 + dx;
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}

// Words a..b grouped into the stretches that lie on one line: [{x, y, w, h}] (for the blue and for highlighting).
export function lineRuns(words, a, b) {
  const runs = [];
  for (let i = a; i <= b; i++) {
    const w = words[i], L = runs[runs.length - 1];
    const same = L && Math.abs((w.y + w.h / 2) - (L.y + L.h / 2)) < Math.max(w.h, L.h) * 0.5 && w.x >= L.x - 2 && w.x - (L.x + L.w) < Math.max(w.h, L.h) * 4;
    if (same) {
      const x1 = Math.max(L.x + L.w, w.x + w.w), y0 = Math.min(L.y, w.y), y1 = Math.max(L.y + L.h, w.y + w.h);
      L.w = x1 - L.x; L.y = y0; L.h = y1 - y0;
    } else runs.push({ x: w.x, y: w.y, w: w.w, h: w.h });
  }
  return runs;
}

// The text of words a..b as it would be copied: a typed box keeps its own spacing and line breaks; PDF text and
// handwriting are joined with spaces, a new line only where a line really ends in handwriting, and a word broken
// with a hyphen at the end of a PDF line is joined back up.
export function selText(group, a, b) {
  const ws = group.words;
  if (group.kind === 'tx') return group.item.s.slice(ws[a].at, ws[b].at + ws[b].t.length);
  let s = '';
  for (let i = a; i <= b; i++) {
    const w = ws[i];
    if (i > a) {
      const p = ws[i - 1];
      if (group.kind === 'hw') s += p.lineEnd ? '\n' : ' ';
      else if (/[a-z]-$/i.test(p.t) && p.run !== w.run && w.y > p.y + p.h * 0.5) s = s.slice(0, -1);
      else s += ' ';
    }
    s += w.t;
  }
  return s;
}

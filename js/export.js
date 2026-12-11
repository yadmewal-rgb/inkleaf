// Export a notebook as a PDF. Imported PDF pages are embedded as real vector pages; ink is drawn on top as vectors.
import { db, loadPages } from './db.js';
import { loadScript, h, safeName, downloadBlob } from './util.js';
import * as R from './render.js';
import { renderPdfPage, pdfDoc } from './pdfrender.js';
import { annotPages } from './pdftools.js';
import { busy, modal, toast } from './ui.js';

const canvasBytes = (canvas, type, q) =>
  new Promise((res, rej) => canvas.toBlob(b => (b ? b.arrayBuffer().then(res, rej) : rej(new Error('Canvas export failed'))), type, q));

// What a PDF page's own annotations add to it, as a transparent PNG (null if the page has none). The page is
// drawn twice, with and without them, and the pixels that differ are kept.
async function annotOverlay(pg) {
  if (!(await annotPages(pg.pdf.a)).has(pg.pdf.i)) return null;
  const k = 2.5;
  const A = await renderPdfPage(pg.pdf.a, pg.pdf.i, k), B = await renderPdfPage(pg.pdf.a, pg.pdf.i, k, null, null, true);
  const W = Math.min(A.width, B.width), H = Math.min(A.height, B.height);
  const ca = A.getContext('2d'), a = ca.getImageData(0, 0, W, H), b = B.getContext('2d').getImageData(0, 0, W, H).data, d = a.data;
  let any = false;
  for (let i = 0; i < d.length; i += 4) {
    if (Math.abs(d[i] - b[i]) + Math.abs(d[i + 1] - b[i + 1]) + Math.abs(d[i + 2] - b[i + 2]) > 10) any = true; else d[i + 3] = 0;
  }
  B.width = B.height = 0;
  if (!any) { A.width = A.height = 0; return null; }
  ca.putImageData(a, 0, 0);
  const bytes = await canvasBytes(A, 'image/png');
  A.width = A.height = 0;
  return bytes;
}

// front = { cards: [{ bytes (PNG), w, h (page units), label, pageId }] }: pictures of highlights laid out on pages of
// their own before the notebook; each card is a link to its page when that page is in the file too.
// sound = Map(voice note id -> address of its recording, voicelinks.js): the sign of such a voice note is a link.
export async function buildPdf(doc, pages, progress, front, sound) {
  await loadScript('vendor/pdf-lib.min.js');
  const L = window.PDFLib;
  if (!front || !front.cards.length) {
    // A big book: its writing is added to the end of the book's own file instead of making a new file
    // (pdfappend.js; making a new one needed 5-6 times the book's size in memory and crashed Chrome).
    const big = await bigSource(pages);
    if (big) {
      try { return await appendBuild(L, doc, pages, progress, big, sound); } catch (e) { console.warn('Adding to the end of the big PDF did not work; making it the usual way', e); }
    }
  }
  const out = await L.PDFDocument.create();
  out.setTitle(doc.title);
  out.setCreator('Inkleaf');
  out.setProducer('Inkleaf');
  await fillPdf(L, out, pages, progress, front, null, null, sound);
  const bytes = await out.save();
  return new Blob([bytes], { type: 'application/pdf' });
}

let APPEND_MIN = 40 * 1048576;
export const _setAppendMin = n => { APPEND_MIN = n; }; // the check uses small books
const sizeOf = d => (d ? d.byteLength ?? d.size ?? 0 : 0);
async function bigSource(pages) {
  let best = null;
  for (const id of new Set(pages.filter(p => p.pdf).map(p => p.pdf.a))) {
    const a = await db.get('assets', id);
    const n = sizeOf(a && a.data);
    if (n >= APPEND_MIN && (!best || n > sizeOf(best.data))) best = a;
  }
  return best;
}
async function appendBuild(L, doc, pages, progress, a, sound) {
  const { readPdf, startNumbers, writeUpdate, isPlainPage } = await import('./pdfappend.js');
  const data = a.data instanceof Blob ? await a.data.arrayBuffer() : a.data;
  const src = readPdf(L, new Uint8Array(data));
  const out = await L.PDFDocument.create();
  const first = startNumbers(out, src);
  const onBase = pg => !!pg.pdf && pg.pdf.a === a.id && pg.pdf.i < src.pages.length;
  const needAnnotOverlay = pg => !isPlainPage(src, pg.pdf.i, R.pdfBox(pg));
  const pageOut = await fillPdf(L, out, pages, progress, null, onBase, needAnnotOverlay, sound);
  const list = pages.map(pg => ({ leaf: pageOut.get(pg.id), base: onBase(pg) ? pg.pdf.i : null, w: pg.w, h: pg.h, box: R.pdfBox(pg), bg: R.paperOf(pg).bg }));
  const tail = await writeUpdate(out, src, list, first);
  return new Blob([data, tail], { type: 'application/pdf' });
}

// Draws the notebook into `out`. onBase(pg): pages of the big book (appendBuild), for which only the writing is
// drawn here (the book's page goes under it later). Returns page.id -> pdf-lib page.
async function fillPdf(L, out, pages, progress, front, onBase, needAnnotOverlay, sound) {
  const { PDFDocument, LineCapStyle, LineJoinStyle, BlendMode } = L;
  const hex = c => {
    const m = /^#?([0-9a-f]{6})$/i.exec(c || '');
    const n = m ? parseInt(m[1], 16) : 0;
    return L.rgb((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255);
  };

  // Embed source PDF pages, one batch per source file so shared fonts and images are stored once.
  const embedded = new Map(); // page.id -> embedded page | 'blank'
  const bySrc = new Map();
  for (const pg of pages) {
    if (!pg.pdf || (onBase && onBase(pg))) continue;
    if (!bySrc.has(pg.pdf.a)) bySrc.set(pg.pdf.a, []);
    bySrc.get(pg.pdf.a).push(pg);
  }
  for (const [aid, pgs] of bySrc) {
    try {
      const a = await db.get('assets', aid);
      const src = await PDFDocument.load(a.data, { updateMetadata: false });
      const ok = [], srcPages = [], boxes = [];
      for (const pg of pgs) {
        const sp = src.getPage(pg.pdf.i);
        if (sp.getRotation().angle % 360 !== 0) continue; // rotated pages fall back to an image
        if (!sp.node.Contents()) { embedded.set(pg.id, 'blank'); continue; }
        const cb = sp.getCropBox();
        ok.push(pg);
        srcPages.push(sp);
        boxes.push({ left: cb.x, bottom: cb.y, right: cb.x + cb.width, top: cb.y + cb.height });
      }
      if (srcPages.length) {
        const emb = await out.embedPages(srcPages, boxes);
        ok.forEach((pg, i) => embedded.set(pg.id, emb[i]));
      }
    } catch (e) {
      console.warn('PDF could not be embedded as vectors; using page images instead', e);
    }
  }

  const imageCache = new Map();
  async function embedAsset(id) {
    if (imageCache.has(id)) return imageCache.get(id);
    let im = null;
    try {
      const a = await db.get('assets', id);
      if (a && a.data) {
        if (a.mime === 'image/jpeg') im = await out.embedJpg(a.data);
        else if (a.mime === 'image/png') im = await out.embedPng(a.data);
        else {
          const img = await R.loadImage(id);
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          c.getContext('2d').drawImage(img, 0, 0);
          im = await out.embedPng(await canvasBytes(c, 'image/png'));
        }
      }
    } catch (e) { console.warn('Image skipped in export', e); }
    imageCache.set(id, im);
    return im;
  }

  const links = [], pageOut = new Map(), paperTextCache = new Map();
  if (front && front.cards.length) {
    const bold = await out.embedFont(L.StandardFonts.HelveticaBold), font = await out.embedFont(L.StandardFonts.Helvetica);
    const W = 595, H = 842, M = 36, grey = L.rgb(0.42, 0.44, 0.48), line = L.rgb(0.82, 0.84, 0.87);
    let sheet = null, y = 0;
    const newSheet = () => { sheet = out.addPage([W, H]); y = H - M; };
    newSheet();
    sheet.drawText(`Highlights (${front.cards.length})`, { x: M, y: y - 16, size: 16, font: bold });
    y -= 36;
    for (let n = 0; n < front.cards.length; n++) {
      const c = front.cards[n];
      if (progress) progress(n + 1, front.cards.length, 'highlight');
      let w = W - 2 * M, hh = c.h * w / c.w; // every card the full width of the sheet
      if (hh > H - 2 * M - 40) { hh = H - 2 * M - 40; w = c.w * hh / c.h; }
      if (y - 14 - hh - 6 < M) newSheet();
      sheet.drawText(c.label, { x: M, y: y - 10, size: 9, font, color: grey });
      y -= 15;
      sheet.drawRectangle({ x: M - 4, y: y - hh - 4, width: w + 8, height: hh + 8, color: L.rgb(1, 1, 1), borderColor: line, borderWidth: 0.8 });
      sheet.drawImage(await out.embedPng(c.bytes), { x: M, y: y - hh, width: w, height: hh });
      links.push({ sheet, rect: [M - 4, y - hh - 4, M + w + 4, y + 4], to: c.pageId });
      y -= hh + 20;
    }
  }

  for (let n = 0; n < pages.length; n++) {
    const pg = pages[n];
    if (progress) progress(n + 1, pages.length);
    const H = pg.h, pap = R.paperOf(pg);
    const page = out.addPage([pg.w, H]);
    pageOut.set(pg.id, page);
    const base = !!(onBase && onBase(pg));
    if (!base) page.drawRectangle({ x: 0, y: 0, width: pg.w, height: H, color: hex(pap.bg) });

    if (base) {
      // the big book's own page goes under the writing (pdfappend.js); if rotated/resized, external PDF annotations are drawn here
      if (needAnnotOverlay && needAnnotOverlay(pg)) {
        try {
          const pb = R.pdfBox(pg), at = { x: pb.x, y: H - pb.y - pb.h, width: pb.w, height: pb.h };
          const ov = await annotOverlay(pg);
          if (ov) page.drawImage(await out.embedPng(ov), at);
        } catch (err) { console.warn('Annotations of the original PDF were skipped on a page', err); }
      }
    } else if (pg.pdf) {
      const e = embedded.get(pg.id);
      const pb = R.pdfBox(pg), at = { x: pb.x, y: H - pb.y - pb.h, width: pb.w, height: pb.h }; // margins added or borders trimmed
      if (e && e !== 'blank') page.drawPage(e, at);
      if (e) {
        // Marks made on the PDF in another app (GoodNotes and the like) are not part of the page itself,
        // so they are laid over it as a picture of exactly what they add.
        try {
          const ov = await annotOverlay(pg);
          if (ov) page.drawImage(await out.embedPng(ov), at);
        } catch (err) { console.warn('Annotations of the original PDF were skipped on a page', err); }
      } else {
        try {
          const c = await renderPdfPage(pg.pdf.a, pg.pdf.i, 2);
          const jpg = await out.embedJpg(await canvasBytes(c, 'image/jpeg', 0.9));
          c.width = c.height = 0;
          page.drawImage(jpg, at);
        } catch (err) { console.warn('PDF page skipped in export', err); }
      }
    } else if (pg.bg) {
      const im = await embedAsset(pg.bg.a);
      if (im) page.drawImage(im, { x: 0, y: 0, width: pg.w, height: H });
    } else {
      const g = R.templateGeometry(pg), col = hex(pap.line);
      for (const [x1, y1, x2, y2] of g.lines) {
        page.drawLine({ start: { x: x1, y: H - y1 }, end: { x: x2, y: H - y2 }, thickness: 0.6, color: col });
      }
      for (const [x1, y1, x2, y2] of g.accent) {
        page.drawLine({ start: { x: x1, y: H - y1 }, end: { x: x2, y: H - y2 }, thickness: 0.8, color: hex(pap.accent) });
      }
      for (const [x, y] of g.dots) page.drawCircle({ x, y: H - y, size: 0.9, color: col });
      // The template's words (journal date, headings, Pomodoro rounds) go in as a clear picture over the lines;
      // pages with the same words share one picture.
      if (R.paperHasText(pg)) {
        try {
          const key = [pg.template, pg.day || '', pg.paper || '', pg.w, H].join('|');
          let im = paperTextCache.get(key);
          if (!im) {
            const k = 3, c = document.createElement('canvas');
            c.width = Math.round(pg.w * k);
            c.height = Math.round(H * k);
            const ctx = c.getContext('2d');
            ctx.scale(k, k);
            R.drawPaperText(ctx, pg);
            im = await out.embedPng(await canvasBytes(c, 'image/png'));
            c.width = c.height = 0;
            paperTextCache.set(key, im);
          }
          page.drawImage(im, { x: 0, y: 0, width: pg.w, height: H });
        } catch (err) { console.warn('Template words skipped on a page', err); }
      }
    }

    if (L.setLineJoin) page.pushOperators(L.setLineJoin(LineJoinStyle.Round));
    const blend = pap.dark ? undefined : BlendMode.Multiply;
    const path = (d, color, width, opacity) => page.drawSvgPath(d, {
      x: 0, y: H, borderColor: hex(color), borderWidth: width,
      borderLineCap: LineCapStyle.Round, borderOpacity: opacity, blendMode: blend
    });

    const isHl = it => it.t === 's' && it.tool === 'hl';
    const ordered = [
      ...pg.items.filter(it => it.t === 'im'),
      ...pg.items.filter(isHl),
      ...pg.items.filter(it => !isHl(it) && it.t !== 'im' && it.t !== 'tp' && it.t !== 'nt' && it.t !== 'vo'),
      ...pg.items.filter(it => it.t === 'tp' || it.t === 'nt' || it.t === 'vo')
    ];
    // vB16 (owner: "keep making dark every time i highlight same part"): one see-through shape per highlighter colour
    // and width, so going over the same place again is not darker in the PDF either.
    const hlRuns = new Map();
    for (const it of pg.items.filter(isHl)) if (it.p.length > 3) for (const run of R.strokeRuns(it)) {
      const k = it.c + '|' + run.w;
      if (!hlRuns.has(k)) hlRuns.set(k, { c: it.c, w: run.w, d: [] });
      hlRuns.get(k).d.push(run.d);
    }
    let hlDone = false;
    for (const it of ordered) {
      if (it.t === 'nt' || it.t === 'tb' || it.t === 'vo') {
        // Sticky notes, voice notes (only their sign: a PDF page has no sound, at most a link to it) and tables go in as pictures of themselves.
        const bm = R.itemBitmap(it, 3);
        const png = await out.embedPng(await canvasBytes(bm.canvas, 'image/png'));
        page.drawImage(png, { x: bm.x, y: H - bm.y - bm.h, width: bm.w, height: bm.h });
        const url = it.t === 'vo' && sound && sound.get(it.id);
        if (url) page.node.addAnnot(out.context.register(out.context.obj({
          Type: 'Annot', Subtype: 'Link', Rect: [bm.x, H - bm.y - bm.h, bm.x + bm.w, H - bm.y], Border: [0, 0, 0],
          A: { Type: 'Action', S: 'URI', URI: L.PDFString.of(url) }
        })));
      } else if (it.t === 'tp') {
        // Tape: a flat strip over everything, faint if it has been tapped open.
        page.drawLine({
          start: { x: it.x1, y: H - it.y1 }, end: { x: it.x2, y: H - it.y2 }, thickness: it.w,
          color: hex(it.c), opacity: it.o ? 0.2 : 1, lineCap: LineCapStyle.Butt
        });
      } else if (isHl(it)) {
        if (!hlDone) { hlDone = true; for (const g of hlRuns.values()) path(g.d.join(' '), g.c, g.w, R.HL_ALPHA); }
      } else if (it.t === 's') {
        if (it.p.length === 3) {
          if (it.tool !== 'hl') page.drawCircle({ x: it.p[0], y: H - it.p[1], size: R.pw(it, it.p[2]) / 2, color: hex(it.c), blendMode: blend });
        } else {
          for (const run of R.strokeRuns(it)) path(run.d, it.c, run.w, it.tool === 'hl' ? R.HL_ALPHA : it.st === 'pencil' ? 0.72 : 1);
        }
      } else if (it.t === 'sh') {
        if (it.f && (it.k === 'rect' || it.k === 'ellipse')) {
          page.drawSvgPath(R.shapeSvg(it), { x: 0, y: H, color: hex(it.f), blendMode: blend });
        }
        path(R.shapeSvg(it), it.c, it.w, 1);
      } else if (it.t === 'tx') {
        const bm = R.textBitmap(it, 3);
        const png = await out.embedPng(await canvasBytes(bm.canvas, 'image/png'));
        page.drawImage(png, { x: it.x, y: H - it.y - bm.h, width: it.w, height: bm.h });
      } else if (it.t === 'im') {
        if (it.cr || it.r) {
          // Cropped or rotated picture: draw it the way the page shows it and embed that.
          try {
            const a = await db.get('assets', it.a);
            if (await R.loadImage(it.a)) {
              const k = Math.min(4, 2400 / Math.max(it.w, it.h));
              const c = document.createElement('canvas');
              c.width = Math.max(1, Math.round(it.w * k));
              c.height = Math.max(1, Math.round(it.h * k));
              const ctx = c.getContext('2d');
              ctx.scale(k, k);
              ctx.translate(-it.x, -it.y);
              R.drawItem(ctx, it);
              const png = a && a.mime === 'image/png';
              const im = png ? await out.embedPng(await canvasBytes(c, 'image/png')) : await out.embedJpg(await canvasBytes(c, 'image/jpeg', 0.92));
              page.drawImage(im, { x: it.x, y: H - it.y - it.h, width: it.w, height: it.h });
            }
          } catch (e) { console.warn('Image skipped in export', e); }
          continue;
        }
        const im = await embedAsset(it.a);
        if (im) page.drawImage(im, { x: it.x, y: H - it.y - it.h, width: it.w, height: it.h });
      }
    }
  }

  // Highlight cards link to their pages (a tap in any PDF viewer jumps there).
  for (const l of links) {
    const to = pageOut.get(l.to);
    if (!to) continue;
    const annot = out.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: l.rect, Border: [0, 0, 0], Dest: [to.ref, 'Fit'] });
    l.sheet.node.addAnnot(out.context.register(annot));
  }
  return pageOut;
}

// front: highlight cards to put first (see buildPdf); frontOnly: just those, without the notebook's pages.
export async function exportFlow(docId, onlyIds, front, frontOnly) {
  let doc, pages, sound = null;
  try {
    doc = await db.get('docs', docId);
    pages = await loadPages(doc);
    if (onlyIds) pages = pages.filter(p => onlyIds.includes(p.id)); // just the chosen pages
    if (frontOnly) pages = [];
    if (pages.some(p => (p.items || []).some(it => it.t === 'vo'))) {
      sound = await (await import('./voicelinks.js')).askVoiceLinks(doc, pages);
      if (!sound) return;
    }
  } catch (e) { console.error(e); toast('Export failed: ' + (e.message || e)); return; }
  const b = busy('Preparing PDF...');
  let blob, name;
  try {
    name = safeName(doc.title) + (frontOnly ? ' (highlights)' : onlyIds ? ` (${pages.length} page${pages.length === 1 ? '' : 's'})` : '') + '.pdf';
    blob = await buildPdf(doc, pages, (i, n, what) => b.set(`Preparing PDF... ${what || 'page'} ${i} of ${n}`), front, sound);
  } catch (e) {
    console.error(e);
    b.done();
    toast('Export failed: ' + (e.message || e));
    return;
  }
  b.done();

  // Sharing must start from a tap, so the finished file is offered in a dialog.
  const file = new File([blob], name, { type: 'application/pdf' });
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  const mb = (blob.size / 1048576).toFixed(blob.size > 1048576 ? 1 : 2);
  const actions = [{ label: 'Download', primary: !canShare, onClick: () => { downloadBlob(blob, name); } }];
  if (canShare) {
    actions.push({
      label: 'Share', primary: true, onClick: async () => {
        try { await navigator.share({ files: [file], title: name }); } catch (e) { if (e.name !== 'AbortError') downloadBlob(blob, name); }
      }
    });
  }
  modal({ title: 'PDF ready', body: h('p', { class: 'modal-text' }, `${name} (${mb} MB)`), actions });
}

// A PDF rebuilt as pictures of its pages, to shrink PDFs that are huge for what they show (such as ones saved by
// the iPhone and iPad Markup tool, full of tiny drawing objects). idxs: the pages to keep (0-based), in order;
// dpi: picture sharpness. Marks made in other apps are kept, since they are part of the picture.
export async function pdfAsPictures(assetId, idxs, dpi, progress) {
  await loadScript('vendor/pdf-lib.min.js');
  const out = await window.PDFLib.PDFDocument.create();
  out.setProducer('Inkleaf');
  const src = await pdfDoc(assetId);
  for (let n = 0; n < idxs.length; n++) {
    const i = idxs[n], v = (await src.getPage(i + 1)).getViewport({ scale: 1 });
    const c = await renderPdfPage(assetId, i, dpi / 72);
    const jpg = await canvasBytes(c, 'image/jpeg', 0.82);
    c.width = c.height = 0;
    const page = out.addPage([v.width, v.height]);
    page.drawImage(await out.embedJpg(jpg), { x: 0, y: 0, width: v.width, height: v.height });
    if (progress) progress(n + 1, idxs.length);
  }
  return out.save();
}

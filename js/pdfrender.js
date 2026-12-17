// PDF page rendering through pdf.js (loaded on first use).
import { db } from './db.js';
import { loadScript, bus } from './util.js';

const CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/';
let libP = null;

export function pdfLib() {
  if (!libP) {
    libP = loadScript('vendor/pdf.min.js').then(() => {
      const L = window.pdfjsLib;
      L.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
      return L;
    });
    libP.catch(() => { libP = null; });
  }
  return libP;
}

export async function openPdf(bytes) {
  const L = await pdfLib();
  return L.getDocument({
    data: bytes,
    cMapUrl: CDN + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: CDN + 'standard_fonts/'
  }).promise;
}

const docs = new Map(); // assetId -> Promise<PDFDocumentProxy>

// vB49 (owner: "build loading in parts and progress on pages"): a PDF that is not on this device yet is opened from
// its parts while the whole file downloads. sync.js gives the source: { size, read(begin, end) -> Promise<Uint8Array> }
// (Cloudflare pieces, shared with the download, or Google Drive Range requests). pdf.js asks only for the bytes the
// page on screen needs. When the whole file has arrived, the next opening uses it from the device as before.
let provider = null;
export const setPdfProvider = fn => { provider = fn; };
const inParts = new WeakSet(); // documents read in parts (their renders may wait for the network)
const FIRST = 1 << 18; // the first 256 KB come with the opening (the PDF's header, a linearized PDF's first page)

async function openInParts(src) {
  const L = await pdfLib();
  const first = await src.read(0, Math.min(src.size, FIRST));
  const t = new L.PDFDataRangeTransport(src.size, first);
  t.requestDataRange = (begin, end) => {
    let wait = 1000;
    const go = () => src.read(begin, end).then(
      b => { if (!t.gone) t.onDataRange(begin, b); },
      () => { if (!t.gone) setTimeout(go, wait = Math.min(wait * 2, 30000)); }); // no internet for a while: keep asking
    go();
  };
  const task = L.getDocument({
    range: t, length: src.size, rangeChunkSize: 1 << 18, disableAutoFetch: true, disableStream: true,
    cMapUrl: CDN + 'cmaps/', cMapPacked: true, standardFontDataUrl: CDN + 'standard_fonts/'
  });
  const doc = await task.promise;
  inParts.add(doc);
  doc.__stop = () => { t.gone = true; };
  return doc;
}

export function pdfDoc(assetId) {
  if (!docs.has(assetId)) {
    const p = db.get('assets', assetId).then(async a => {
      if (a && a.data) return openPdf(new Uint8Array(a.data));
      const src = provider && await provider(assetId).catch(() => null);
      if (!src) throw new Error('PDF file is not on this device yet');
      return openInParts(src);
    });
    p.catch(() => docs.delete(assetId));
    docs.set(assetId, p);
  }
  return docs.get(assetId);
}

// The whole file is on the device now: later openings read it from there; the document read in parts is closed
// a minute later (renders still running on it finish first).
export function pdfArrived(assetId) {
  const p = docs.get(assetId);
  if (!p) return;
  p.then(doc => {
    if (!inParts.has(doc)) return;
    if (docs.get(assetId) === p) docs.delete(assetId);
    setTimeout(() => { doc.__stop(); doc.destroy().catch(() => {}); }, 60000);
  }, () => {});
}

// How much of a PDF that is still downloading has arrived: assetId -> { done, size } (bytes). Shown on its pages.
const progress = new Map();
export const pdfProgress = id => progress.get(id) || null;
export function notePdfProgress(id, done, size) {
  if (done == null) progress.delete(id); else progress.set(id, { done, size });
  bus.emit('pdf-progress', id);
}

// Renders are queued one at a time so scrolling stays responsive. isStale lets callers drop outdated jobs.
let chain = Promise.resolve();

// region ({x, y, w, h} in page units) renders just that part of the page, for sharp zoomed-in views.
// noAnnots leaves out the PDF's own annotations (ink, highlights and notes made in other apps).
// The caller owns the returned canvas and should set its width to 0 when done with it: iPads count every
// canvas against a fixed memory allowance until it is emptied, and blank out new ones once that is used up.
export function renderPdfPage(assetId, index, rs, isStale, region, noAnnots) {
  const job = chain.then(async () => {
    if (isStale && isStale()) return null;
    const doc = await pdfDoc(assetId);
    const page = await doc.getPage(index + 1);
    const vp = page.getViewport({ scale: rs });
    const c = document.createElement('canvas');
    const opts = { canvasContext: c.getContext('2d'), viewport: vp };
    if (noAnnots) opts.annotationMode = 0;
    if (region) {
      c.width = Math.max(1, Math.round(region.w * rs));
      c.height = Math.max(1, Math.round(region.h * rs));
      opts.transform = [1, 0, 0, 1, -region.x * rs, -region.y * rs];
    } else {
      c.width = Math.max(1, Math.ceil(vp.width));
      c.height = Math.max(1, Math.ceil(vp.height));
    }
    await page.render(opts).promise;
    try { page.cleanup(); } catch { /* still in use: it is cleaned up after a later render */ }
    return c;
  });
  // A page of a PDF read in parts can wait for the network (vB49): after 20 s the next render starts anyway.
  chain = Promise.race([job, new Promise(r => setTimeout(r, 20000))]).catch(() => {});
  return job;
}

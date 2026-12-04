// Camera & gallery scans: auto-detect paper corners, straighten, even out shadows, align to A4, and build pages.
import { h, clamp, imgReady, uid, editedAt } from './util.js';
import { db, COVERS, SIZES, newPage, createFolder } from './db.js';
import { modal, chipGroup, promptText, toast, busy } from './ui.js';
import { I } from './icons.js';
import { isGuestDoc } from './sync.js';

const DEFAULT_Q = () => [[0.05, 0.05], [0.95, 0.05], [0.95, 0.95], [0.05, 0.95]];

export function isImageFile(file) {
  if (!file) return false;
  if (file.type && /^image\//i.test(file.type) && file.type !== 'image/svg+xml') return true;
  return /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(file.name || '');
}

export async function loadScanBitmap(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await imgReady(img);
    return { img, w: img.naturalWidth, h: img.naturalHeight, url, revoke: () => URL.revokeObjectURL(url) };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

// A photo waiting in the scan dialog keeps only its address (src.url); the full picture is opened when it is needed
// and let go right after. Twenty phone photos opened at once take about 1 GB, more than an iPad gives a web page.
async function opened(src) {
  if (src.img) return src;
  const img = new Image();
  img.src = src.url;
  await imgReady(img);
  return { ...src, img };
}
function lighten(src) {
  if (src && src.img) { src.img.removeAttribute('src'); src.img = null; }
  return src;
}

async function rotateBitmap90(light) {
  const src = await opened(light);
  const k = Math.min(1, 2400 / Math.max(src.w, src.h));
  const dw = Math.max(1, Math.round(src.w * k)), dh = Math.max(1, Math.round(src.h * k));
  const c = document.createElement('canvas');
  c.width = dh; c.height = dw;
  const ctx = c.getContext('2d');
  ctx.translate(dh, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(src.img, 0, 0, dw, dh);
  lighten(src);
  const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.92));
  c.width = c.height = 0;
  if (!blob) throw new Error('the picture is too large to rotate on this device');
  const next = lighten(await loadScanBitmap(blob));
  if (light.revoke) light.revoke();
  return next;
}

// Finds the 4 corners of a bright sheet of paper against a darker background (returns [TL, TR, BR, BL] fractions).
export function detectPaperCorners(src) {
  const maxD = 320; // corners land within about half a percent of the photo
  const k = Math.min(1, maxD / Math.max(src.w, src.h));
  const SW = Math.max(24, Math.round(src.w * k)), SH = Math.max(24, Math.round(src.h * k));
  const c = document.createElement('canvas');
  c.width = SW; c.height = SH;
  const ctx = c.getContext('2d');
  ctx.drawImage(src.img, 0, 0, SW, SH);
  const data = ctx.getImageData(0, 0, SW, SH).data;
  c.width = c.height = 0;

  const N = SW * SH;
  const lum = new Uint8Array(N);
  const hist = new Uint32Array(64);
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    const v = Math.round(0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]);
    lum[i] = v;
    hist[v >> 2]++;
  }

  // Otsu threshold across 64 bins to separate paper from background.
  let sumAll = 0;
  for (let b = 0; b < 64; b++) sumAll += b * hist[b];
  let sumB = 0, wB = 0, bestVar = -1, bestBin = 32, meanLow = 0, meanHigh = 255;
  for (let b = 0; b < 64; b++) {
    wB += hist[b];
    if (!wB) continue;
    const wF = N - wB;
    if (!wF) break;
    sumB += b * hist[b];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between; bestBin = b;
      meanLow = mB * 4 + 2; meanHigh = mF * 4 + 2;
    }
  }
  if (meanHigh - meanLow < 20) return DEFAULT_Q();

  const thresh = bestBin * 4 + 2;
  const raw = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (lum[i] >= thresh) raw[i] = 1;

  // 3x3 morphological closing (dilate then erode) so dark ink on the paper does not break edges.
  const dil = new Uint8Array(N);
  for (let y = 0; y < SH; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(SH - 1, y + 1);
    for (let x = 0; x < SW; x++) {
      const x0 = Math.max(0, x - 1), x1 = Math.min(SW - 1, x + 1);
      let on = 0;
      for (let yy = y0; yy <= y1 && !on; yy++) for (let xx = x0; xx <= x1; xx++) if (raw[yy * SW + xx]) { on = 1; break; }
      dil[y * SW + x] = on;
    }
  }
  const mask = new Uint8Array(N);
  for (let y = 0; y < SH; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(SH - 1, y + 1);
    for (let x = 0; x < SW; x++) {
      const x0 = Math.max(0, x - 1), x1 = Math.min(SW - 1, x + 1);
      let on = 1;
      for (let yy = y0; yy <= y1 && on; yy++) for (let xx = x0; xx <= x1; xx++) if (!dil[yy * SW + xx]) { on = 0; break; }
      mask[y * SW + x] = on;
    }
  }

  // Largest connected bright component.
  const seen = new Uint8Array(N), q = new Int32Array(N);
  let bestSize = 0, bestLabel = -1;
  const labelOf = new Int32Array(N), sizeOf = [0];
  let curLabel = 0;
  for (let i = 0; i < N; i++) {
    if (!mask[i] || seen[i]) continue;
    curLabel++;
    let head = 0, tail = 0;
    q[tail++] = i; seen[i] = 1; labelOf[i] = curLabel;
    while (head < tail) {
      const idx = q[head++], x = idx % SW, y = (idx / SW) | 0;
      if (x > 0) { const n = idx - 1; if (mask[n] && !seen[n]) { seen[n] = 1; labelOf[n] = curLabel; q[tail++] = n; } }
      if (x + 1 < SW) { const n = idx + 1; if (mask[n] && !seen[n]) { seen[n] = 1; labelOf[n] = curLabel; q[tail++] = n; } }
      if (y > 0) { const n = idx - SW; if (mask[n] && !seen[n]) { seen[n] = 1; labelOf[n] = curLabel; q[tail++] = n; } }
      if (y + 1 < SH) { const n = idx + SW; if (mask[n] && !seen[n]) { seen[n] = 1; labelOf[n] = curLabel; q[tail++] = n; } }
    }
    if (tail > bestSize) { bestSize = tail; bestLabel = curLabel; }
    sizeOf[curLabel] = tail;
  }
  // The paper is nearly always in the middle of the photo: take the bright area there when it is big enough.
  {
    const votes = new Map(), cx = SW >> 1, cy = SH >> 1, r = Math.max(2, Math.round(Math.min(SW, SH) * 0.06));
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      const l = labelOf[y * SW + x];
      if (l) votes.set(l, (votes.get(l) || 0) + 1);
    }
    let mid = 0, most = 0;
    for (const [l, n] of votes) if (n > most) { most = n; mid = l; }
    if (mid && mid !== bestLabel && sizeOf[mid] >= 0.12 * N) { bestLabel = mid; bestSize = sizeOf[mid]; }
  }

  if (bestSize > 0.92 * N) return [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]];
  if (bestSize < 0.12 * N) return DEFAULT_Q();

  // Boundary pixels of the largest component.
  const pts = [];
  for (let y = 0; y < SH; y++) {
    for (let x = 0; x < SW; x++) {
      const idx = y * SW + x;
      if (labelOf[idx] !== bestLabel) continue;
      if (x === 0 || x === SW - 1 || y === 0 || y === SH - 1 ||
          labelOf[idx - 1] !== bestLabel || labelOf[idx + 1] !== bestLabel ||
          labelOf[idx - SW] !== bestLabel || labelOf[idx + SW] !== bestLabel) {
        pts.push([x, y]);
      }
    }
  }
  if (pts.length < 4) return DEFAULT_Q();

  // Test 8 rotated coordinate frames; for a tilted rectangle, the true 4 corners maximize the quad area.
  let bestQuad = null, bestArea = 0;
  for (let a = 0; a < 8; a++) {
    const ang = (a * Math.PI) / 16, ca = Math.cos(ang), sa = Math.sin(ang);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let pMinU = pts[0], pMaxU = pts[0], pMinV = pts[0], pMaxV = pts[0];
    for (const p of pts) {
      const u = p[0] * ca + p[1] * sa;
      const v = -p[0] * sa + p[1] * ca;
      if (u < minU) { minU = u; pMinU = p; }
      if (u > maxU) { maxU = u; pMaxU = p; }
      if (v < minV) { minV = v; pMinV = p; }
      if (v > maxV) { maxV = v; pMaxV = p; }
    }
    const cand = [pMinU, pMaxV, pMaxU, pMinV];
    const cx = (cand[0][0] + cand[1][0] + cand[2][0] + cand[3][0]) / 4;
    const cy = (cand[0][1] + cand[1][1] + cand[2][1] + cand[3][1]) / 4;
    cand.sort((p1, p2) => Math.atan2(p1[1] - cy, p1[0] - cx) - Math.atan2(p2[1] - cy, p2[0] - cx));
    let area = 0;
    for (let i = 0; i < 4; i++) {
      const p1 = cand[i], p2 = cand[(i + 1) % 4];
      area += p1[0] * p2[1] - p2[0] * p1[1];
    }
    area = Math.abs(area) * 0.5;
    if (area > bestArea) { bestArea = area; bestQuad = cand; }
  }

  if (!bestQuad || bestArea < 0.12 * N || bestArea > 1.45 * bestSize) return DEFAULT_Q();
  const minEdge = 0.15 * Math.min(SW, SH);
  for (let i = 0; i < 4; i++) {
    const p1 = bestQuad[i], p2 = bestQuad[(i + 1) % 4];
    if (Math.hypot(p1[0] - p2[0], p1[1] - p2[1]) < minEdge) return DEFAULT_Q();
  }

  // Rotate clockwise array so index 0 is top-left (smallest normalized x + y).
  let tl = 0, bestSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = bestQuad[i][0] / SW + bestQuad[i][1] / SH;
    if (s < bestSum) { bestSum = s; tl = i; }
  }
  const ordered = [0, 1, 2, 3].map(i => bestQuad[(tl + i) % 4]);
  return ordered.map(([x, y]) => [clamp(Math.round(x / SW * 1000) / 1000, 0.01, 0.99), clamp(Math.round(y / SH * 1000) / 1000, 0.01, 0.99)]);
}

// src: {img, w, h}; q: the four corners as fractions of the picture (TL, TR, BR, BL);
// mode: 'color', 'gray' or 'doc'; opts: { a4?: boolean, fit?: 'fit'|'fill', orientation?: 'auto'|'portrait'|'landscape' }.
// Returns { blob (JPEG), W, H, pageW, pageH }.
export async function straightenScan(src, q, mode, opts = {}) {
  // Work on a copy no bigger than 2400 px.
  const k = Math.min(1, 2400 / Math.max(src.w, src.h)), SW = Math.max(2, Math.round(src.w * k)), SH = Math.max(2, Math.round(src.h * k));
  const sc = document.createElement('canvas');
  sc.width = SW; sc.height = SH;
  const sx = sc.getContext('2d');
  sx.drawImage(src.img, 0, 0, SW, SH);
  const S = sx.getImageData(0, 0, SW, SH).data;
  sc.width = sc.height = 0;

  const P = q.map(([x, y]) => [x * SW, y * SH]);
  const len = (a, c) => Math.hypot(a[0] - c[0], a[1] - c[1]);
  let W = (len(P[0], P[1]) + len(P[3], P[2])) / 2, H = (len(P[0], P[3]) + len(P[1], P[2])) / 2;
  const f = 1800 / Math.max(1, W, H);
  W = Math.max(50, Math.round(W * f)); H = Math.max(50, Math.round(H * f));
  // Unit square -> the chosen corners (projective mapping).
  const [x0, y0] = P[0], [x1, y1] = P[1], [x2, y2] = P[2], [x3, y3] = P[3];
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let a, bb, c, d, e2, f2, g = 0, hh = 0;
  const det = dx1 * dy2 - dx2 * dy1;
  if ((Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) || Math.abs(det) < 1e-6) {
    a = x1 - x0; bb = x3 - x0; c = x0; d = y1 - y0; e2 = y3 - y0; f2 = y0;
  } else {
    g = (dx3 * dy2 - dx2 * dy3) / det; hh = (dx1 * dy3 - dx3 * dy1) / det;
    a = x1 - x0 + g * x1; bb = x3 - x0 + hh * x3; c = x0; d = y1 - y0 + g * y1; e2 = y3 - y0 + hh * y3; f2 = y0;
  }
  const out = document.createElement('canvas');
  out.width = W; out.height = H;
  const ox = out.getContext('2d'), O = ox.createImageData(W, H), D = O.data;
  const lum = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H;
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W, z = g * u + hh * v + 1;
      const X = clamp((a * u + bb * v + c) / z, 0, SW - 1.001), Y = clamp((d * u + e2 * v + f2) / z, 0, SH - 1.001);
      const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, p = (yi * SW + xi) * 4, o = (j * W + i) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = S[p + ch] * (1 - fx) + S[p + 4 + ch] * fx, bot = S[p + SW * 4 + ch] * (1 - fx) + S[p + SW * 4 + 4 + ch] * fx;
        D[o + ch] = top * (1 - fy) + bot * fy;
      }
      D[o + 3] = 255;
      lum[j * W + i] = 0.299 * D[o] + 0.587 * D[o + 1] + 0.114 * D[o + 2];
    }
  }
  if (mode !== 'color') {
    // Even out shadows: estimate the paper's brightness in blocks, then divide it out.
    const B = 40, bw = Math.ceil(W / B), bh = Math.ceil(H / B), bgv = new Float32Array(bw * bh);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const hist = new Uint32Array(64);
      let n = 0;
      for (let y = by * B; y < Math.min(H, by * B + B); y += 2) for (let x = bx * B; x < Math.min(W, bx * B + B); x += 2) { hist[lum[y * W + x] >> 2]++; n++; }
      let acc = 0, k2 = 63;
      for (; k2 > 0; k2--) { acc += hist[k2]; if (acc >= n * 0.2) break; }
      bgv[by * bw + bx] = Math.max(40, k2 * 4 + 2);
    }
    const bgAt = (x, y) => {
      const fx = clamp(x / B - 0.5, 0, bw - 1), fy = clamp(y / B - 0.5, 0, bh - 1), ix = Math.min(bw - 2, fx | 0), iy = Math.min(bh - 2, fy | 0);
      if (bw < 2 || bh < 2) return bgv[0];
      const tx2 = fx - ix, ty2 = fy - iy;
      return (bgv[iy * bw + ix] * (1 - tx2) + bgv[iy * bw + ix + 1] * tx2) * (1 - ty2) + (bgv[(iy + 1) * bw + ix] * (1 - tx2) + bgv[(iy + 1) * bw + ix + 1] * tx2) * ty2;
    };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      let r = lum[y * W + x] / bgAt(x, y);
      if (mode === 'doc') r = r > 0.9 ? 1 : Math.pow(Math.max(0, (r - 0.2) / 0.7), 1.4);
      const val = clamp(Math.round(r * 255), 0, 255);
      D[o] = D[o + 1] = D[o + 2] = val;
    }
  }
  ox.putImageData(O, 0, 0);

  if (opts.a4) {
    const landscape = opts.orientation === 'landscape' || (opts.orientation !== 'portrait' && W > H);
    const [pageW, pageH] = landscape ? SIZES.a4l : SIZES.a4;
    const AW = landscape ? 1800 : 1272, AH = landscape ? 1272 : 1800;
    const a4 = document.createElement('canvas');
    a4.width = AW; a4.height = AH;
    const ax = a4.getContext('2d');
    ax.fillStyle = '#ffffff';
    ax.fillRect(0, 0, AW, AH);
    ax.imageSmoothingQuality = 'high';
    if (opts.fit === 'fill') {
      ax.drawImage(out, 0, 0, AW, AH);
    } else {
      const s = Math.min(AW / W, AH / H), dw = W * s, dh = H * s;
      ax.drawImage(out, (AW - dw) / 2, (AH - dh) / 2, dw, dh);
    }
    out.width = out.height = 0;
    const blob = await new Promise(res => a4.toBlob(res, 'image/jpeg', 0.88));
    a4.width = a4.height = 0;
    if (!blob) throw new Error('the picture could not be saved on this device');
    return { blob, W: AW, H: AH, pageW, pageH };
  }

  const blob = await new Promise(res => out.toBlob(res, 'image/jpeg', 0.86));
  out.width = out.height = 0;
  if (!blob) throw new Error('the picture could not be saved on this device');
  return { blob, W, H, pageW: 595, pageH: Math.round(595 * H / W * 100) / 100 };
}

// Multi-photo (or single camera photo) scan modal -> A4 pages in a new or existing notebook.
// opts: { folderId?: string|null, mode?: 'library'|'editor', onPages?: ({ assets, pages }) => Promise<void> }
export async function promptScanPhotos(files, opts = {}) {
  const list = [...(files || [])].filter(isImageFile);
  if (!list.length) { toast('Please select one or more image files.'); return null; }

  const loader = busy(list.length > 1 ? `Loading ${list.length} photos...` : 'Loading photo...');
  const items = [];
  let failed = 0;
  try {
    for (let i = 0; i < list.length; i++) {
      if (list.length > 1) loader.set(`Detecting edges... photo ${i + 1} of ${list.length}`);
      try {
        const src = await loadScanBitmap(list[i]);
        const q = detectPaperCorners(src);
        items.push({ name: list[i].name || `Photo ${i + 1}`, src: lighten(src), q });
      } catch {
        failed++;
      }
    }
  } finally {
    loader.done();
  }
  if (!items.length) { toast('None of the selected photos could be opened.'); return null; }
  if (failed) toast(`${failed} photo${failed > 1 ? 's' : ''} could not be opened and ${failed > 1 ? 'were' : 'was'} skipped.`);

  const inEditor = opts.mode === 'editor';
  let folders = [], existingDocs = [];
  if (!inEditor) {
    const [allFolders, allDocs] = await Promise.all([db.all('folders'), db.all('docs')]);
    folders = allFolders.filter(f => !f.deleted && !f.trashed);
    existingDocs = allDocs.filter(d => !d.deleted && !d.trashed && !d.sys && !isGuestDoc(d)).sort((a, b) => editedAt(b) - editedAt(a)); // last edited first
  }

  const revokeAll = () => { for (const it of items) if (it.src && it.src.revoke) it.src.revoke(); };
  let active = 0;
  let look = 'doc';
  let fit = 'fit';
  let destMode = 'new';
  let selectedFolder = opts.folderId || '';
  let selectedDoc = existingDocs[0] ? existingDocs[0].id : '';
  const todayStr = new Date().toLocaleDateString([], { day: 'numeric', month: 'short' });
  const defaultTitle = items.length === 1
    ? (items[0].name.replace(/\.[^.]+$/, '') || `Scan ${todayStr}`)
    : `Scanned notes (${todayStr})`;

  return new Promise(resolve => {
    let working = false;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 1000 1000');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'scan-svg');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    svg.append(poly);
    const imgEl = h('img', { class: 'crop-img', draggable: false });
    const hs = [0, 1, 2, 3].map(i => h('div', { class: 'crop-h scan-h', 'data-i': i }));
    const stage = h('div', { class: 'crop-stage scan-stage' }, imgEl, svg, hs);

    const drawQuad = () => {
      const q = items[active].q;
      poly.setAttribute('points', q.map(([x, y]) => `${x * 1000},${y * 1000}`).join(' '));
      q.forEach(([x, y], i) => Object.assign(hs[i].style, { left: x * 100 + '%', top: y * 100 + '%', right: 'auto', bottom: 'auto' }));
    };

    let drag = null;
    stage.addEventListener('pointerdown', e => {
      const i = e.target.getAttribute('data-i');
      if (i == null) return;
      e.preventDefault();
      try { stage.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      drag = { i: +i, r: stage.getBoundingClientRect() };
    });
    stage.addEventListener('pointermove', e => {
      if (!drag) return;
      items[active].q[drag.i] = [
        clamp((e.clientX - drag.r.left) / drag.r.width, 0, 1),
        clamp((e.clientY - drag.r.top) / drag.r.height, 0, 1)
      ];
      drawQuad();
    });
    const drop = () => { drag = null; };
    stage.addEventListener('pointerup', drop);
    stage.addEventListener('pointercancel', drop);

    const strip = h('div', { class: 'scan-strip' });
    const counter = h('span', { class: 'bk-sub' });
    const prevBtn = h('button', { class: 'ic sm', type: 'button', title: 'Previous photo', html: I.back, onclick: () => { if (active > 0) { active--; syncView(); } } });
    const nextBtn = h('button', { class: 'ic sm', type: 'button', title: 'Next photo', html: I.fwd, onclick: () => { if (active < items.length - 1) { active++; syncView(); } } });
    const moveLeftBtn = h('button', { class: 'btn sm', type: 'button', title: 'Move page earlier', onclick: () => moveItem(-1) }, '← Move');
    const moveRightBtn = h('button', { class: 'btn sm', type: 'button', title: 'Move page later', onclick: () => moveItem(1) }, 'Move →');
    const rotBtn = h('button', { class: 'btn sm', type: 'button', title: 'Rotate 90° clockwise', onclick: rotateActive }, h('span', { class: 'btn-ic', html: I.rotate }), 'Rotate');
    const autoBtn = h('button', {
      class: 'btn sm', type: 'button', title: "Find the paper's corners again",
      onclick: async () => {
        const it = items[active], o = await opened(it.src);
        try { it.q = detectPaperCorners(o); } finally { lighten(o); }
        drawQuad();
      }
    }, 'Auto corners');
    // A screenshot or an already cropped picture: use it all.
    const wholeBtn = h('button', { class: 'btn sm', type: 'button', title: 'Use the whole photo', onclick: () => { items[active].q = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawQuad(); } }, 'Whole photo');
    const delBtn = h('button', { class: 'ic sm danger', type: 'button', title: 'Remove this photo', html: I.trash, onclick: removeActive });

    function moveItem(dir) {
      const ni = active + dir;
      if (ni < 0 || ni >= items.length) return;
      const [moved] = items.splice(active, 1);
      items.splice(ni, 0, moved);
      active = ni;
      syncView();
    }

    async function rotateActive() {
      const it = items[active];
      rotBtn.disabled = true;
      try {
        it.src = await rotateBitmap90(it.src);
        it.q = [
          [1 - it.q[3][1], it.q[3][0]],
          [1 - it.q[0][1], it.q[0][0]],
          [1 - it.q[1][1], it.q[1][0]],
          [1 - it.q[2][1], it.q[2][0]]
        ].map(([x, y]) => [clamp(x, 0.01, 0.99), clamp(y, 0.01, 0.99)]);
        syncView();
      } catch (e) {
        toast('Could not rotate: ' + e.message);
      } finally {
        rotBtn.disabled = false;
      }
    }

    function removeActive() {
      if (items.length <= 1) return;
      const [removed] = items.splice(active, 1);
      if (removed.src && removed.src.revoke) removed.src.revoke();
      if (active >= items.length) active = items.length - 1;
      syncView();
    }

    let submitBtn = null;
    const syncView = () => {
      const it = items[active];
      imgEl.src = it.src.url;
      drawQuad();
      counter.textContent = items.length > 1 ? `Photo ${active + 1} of ${items.length}` : 'Adjust corners if needed';
      prevBtn.disabled = active === 0;
      nextBtn.disabled = active === items.length - 1;
      prevBtn.hidden = nextBtn.hidden = strip.hidden = moveLeftBtn.hidden = moveRightBtn.hidden = delBtn.hidden = items.length <= 1;
      moveLeftBtn.disabled = active === 0;
      moveRightBtn.disabled = active === items.length - 1;
      strip.replaceChildren(...items.map((_, i) => h('button', {
        class: 'chip sm scan-tab' + (i === active ? ' on' : ''),
        type: 'button',
        onclick: () => { active = i; syncView(); }
      }, String(i + 1))));
      if (submitBtn) {
        submitBtn.textContent = inEditor
          ? (items.length > 1 ? `Add ${items.length} A4 pages` : 'Add as A4 page')
          : (destMode === 'new' ? `Scan & Create (${items.length} A4 ${items.length === 1 ? 'page' : 'pages'})` : `Scan & Add ${items.length} A4 ${items.length === 1 ? 'page' : 'pages'}`);
      }
    };

    // Destination controls when launched from Library or Share Target.
    let destBox = null, titleInput = null;
    if (!inEditor) {
      titleInput = h('input', {
        class: 'inp', type: 'text', value: defaultTitle, placeholder: 'Notebook name', maxLength: 80
      });
      const folderSelect = h('select', {
        class: 'inp', style: 'flex: 1; min-width: 0;',
        onchange: async e => {
          if (e.target.value === '__new__') {
            folderSelect.value = selectedFolder;
            await addNewFolderPrompt();
            return;
          }
          selectedFolder = e.target.value;
        }
      }, [
        h('option', { value: '' }, 'Library root (no folder)'),
        ...folders.map(f => h('option', { value: f.id, selected: f.id === selectedFolder }, f.name)),
        h('option', { value: '__new__' }, '+ Create new folder...')
      ]);
      const addNewFolderPrompt = async () => {
        const name = await promptText('New folder', '', 'Folder name');
        if (!name || !name.trim()) return;
        const f = await createFolder(name.trim());
        const opt = h('option', { value: f.id, selected: true }, f.name);
        const newOpt = folderSelect.querySelector('option[value="__new__"]');
        if (newOpt) folderSelect.insertBefore(opt, newOpt); else folderSelect.append(opt);
        folderSelect.value = f.id;
        selectedFolder = f.id;
      };
      const docSelect = h('select', {
        class: 'inp',
        onchange: e => { selectedDoc = e.target.value; }
      }, existingDocs.map(d => h('option', { value: d.id }, d.title)));

      const newSec = h('div', { class: 'scan-dest-sec' },
        h('div', { class: 'field' }, h('label', null, 'Notebook name'), titleInput),
        h('div', { class: 'field' }, h('label', null, 'Folder'),
          h('div', { class: 'row', style: 'gap: 8px;' }, folderSelect,
            h('button', { class: 'btn sm', type: 'button', onclick: addNewFolderPrompt }, '+ New'))));
      const appendSec = h('div', { class: 'scan-dest-sec', hidden: true },
        h('div', { class: 'field' }, h('label', null, 'Notebook'), docSelect));

      const rNew = h('input', { type: 'radio', name: 'scan-dest', checked: true, onchange: () => { destMode = 'new'; newSec.hidden = false; appendSec.hidden = true; syncView(); } });
      const rAdd = h('input', { type: 'radio', name: 'scan-dest', disabled: !existingDocs.length, onchange: () => { destMode = 'append'; newSec.hidden = true; appendSec.hidden = false; syncView(); } });
      destBox = h('div', { class: 'scan-dest' },
        h('div', { class: 'row', style: 'gap: 16px; flex-wrap: wrap;' },
          h('label', { class: 'row', style: 'gap: 6px; cursor: pointer;' }, rNew, h('span', null, 'New notebook')),
          h('label', { class: 'row', style: 'gap: 6px; cursor: pointer;' }, rAdd, h('span', null, existingDocs.length ? 'Add to existing notebook' : 'Add to existing (none yet)'))),
        newSec, appendSec);
    }

    const bar = h('div', { class: 'scan-bar' },
      prevBtn, counter, nextBtn, h('div', { class: 'grow' }),
      moveLeftBtn, moveRightBtn, rotBtn, autoBtn, wholeBtn, delBtn);

    const lookGroup = chipGroup('Look', [
      { v: 'doc', label: 'Clean document' },
      { v: 'gray', label: 'Greyscale' },
      { v: 'color', label: 'Original colour' }
    ], look, v => { look = v; });

    const fitGroup = chipGroup('A4 alignment', [
      { v: 'fit', label: 'Fit cleanly' },
      { v: 'fill', label: 'Fill whole A4' }
    ], fit, v => { fit = v; });

    const runScan = async () => {
      if (working) return false;
      working = true;
      m.close();
      const b = busy(`Scanning ${items.length > 1 ? `page 1 of ${items.length}` : 'to A4'}...`);
      try {
        const assets = [], pages = [];
        const targetDoc = !inEditor && destMode === 'append' ? await db.get('docs', selectedDoc) : null;
        const docId = inEditor ? (opts.docId || null) : (targetDoc ? targetDoc.id : uid());
        for (let i = 0; i < items.length; i++) {
          if (items.length > 1) b.set(`Scanning page ${i + 1} of ${items.length}...`);
          await new Promise(r => setTimeout(r, 20));
          const o = await opened(items[i].src);
          let made;
          try { made = await straightenScan(o, items[i].q, look, { a4: true, fit }); } finally { lighten(o); }
          const { blob, pageW, pageH } = made;
          const asset = { id: uid(), mime: 'image/jpeg', name: `scan-${i + 1}.jpg`, data: await blob.arrayBuffer(), modified: Date.now() };
          await db.put('assets', asset);
          assets.push(asset);
          pages.push(newPage(docId, { w: pageW, h: pageH, bg: { a: asset.id }, paper: 'white' }));
        }

        if (inEditor && opts.onPages) {
          await opts.onPages({ assets, pages });
          toast(pages.length > 1 ? `Added ${pages.length} A4 scanned pages` : 'Scan added as an A4 page');
          resolve(pages);
          return true;
        }

        if (targetDoc) {
          const prevLen = (targetDoc.pages || []).length;
          for (const pg of pages) await db.put('pages', pg);
          targetDoc.pages = [...(targetDoc.pages || []), ...pages.map(p => p.id)];
          targetDoc.modified = Date.now();
          await db.put('docs', targetDoc);
          toast(`Added ${pages.length} A4 ${pages.length === 1 ? 'page' : 'pages'} to "${targetDoc.title}"`);
          location.hash = `#/d/${targetDoc.id}?p=${prevLen + 1}`;
          resolve(targetDoc);
          return true;
        }

        const t = Date.now();
        const title = (titleInput && titleInput.value.trim()) || defaultTitle;
        const first = pages[0];
        const doc = {
          id: docId, title, folderId: selectedFolder || null, cover: COVERS[0],
          pages: pages.map(p => p.id), template: 'blank', paper: 'white',
          w: first.w, h: first.h, thumb: null, created: t, modified: t
        };
        for (const pg of pages) await db.put('pages', pg);
        await db.put('docs', doc);
        toast(`Created "${doc.title}" with ${pages.length} A4 ${pages.length === 1 ? 'page' : 'pages'}`);
        location.hash = '#/d/' + doc.id;
        resolve(doc);
        return true;
      } catch (err) {
        console.error(err);
        toast('The scan could not be made: ' + (err && err.message ? err.message : 'unknown error'));
        resolve(null);
        return true;
      } finally {
        revokeAll();
        b.done();
      }
    };

    const m = modal({
      title: items.length > 1 ? `Scan ${items.length} photos to A4` : 'Scan to A4',
      wide: true,
      body: h('div', null,
        strip,
        bar,
        h('div', { class: 'crop-wrap' }, stage),
        lookGroup,
        fitGroup,
        destBox),
      onClose: () => {
        if (!working) { revokeAll(); resolve(null); }
      },
      actions: [
        { label: 'Cancel' },
        { label: 'Scan', primary: true, onClick: runScan }
      ]
    });
    submitBtn = m.el.querySelector('.modal-foot .btn.primary');
    syncView();
  });
}

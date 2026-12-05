// Finding the sheet of paper in a photo.
// 1. A rough outline on a small copy: the bright area (two brightness levels) and the area closed in by edges
//    (white paper on a light desk). The bright area in the middle of the photo is preferred.
// 2. Each side of every outline is fitted as a straight line to the sharpest brightness step near it (about 48
//    points a side, points that do not fit, like a finger or a shadow, are left out); corners are where the lines
//    meet, so a rounded or folded corner still gets its true corner.
// 3. The outline whose four sides are sharpest wins.
// Pure (no browser needed): works on a grey picture, Uint8Array with one byte a pixel, so the checks run it in Node.

const ROUGH = 320; // size of the rough copy

// g: grey picture (w x h, about 1000 px wide works best). Returns the corners [TL, TR, BR, BL] as fractions of the
// picture, or null when no paper can be told apart.
export function findPaper(g, w, h) {
  const k = Math.min(1, ROUGH / Math.max(w, h));
  const sw = Math.max(16, Math.round(w * k)), sh = Math.max(16, Math.round(h * k));
  const small = shrink(g, w, h, sw, sh);
  blur(small, sw, sh); blur(small, sw, sh);
  const fine = Uint8Array.from(g);
  blur(fine, w, h);

  const R = Math.max(6, Math.round(0.03 * Math.hypot(w, h)));
  let best = null;
  for (const mask of roughMasks(small, sw, sh)) {
    const q0 = quadOf(mask, sw, sh);
    if (!q0) continue;
    let q = q0.map(([x, y]) => [(x + 0.5) * w / sw, (y + 0.5) * h / sh]);
    q = refine(fine, w, h, q, R);
    q = refine(fine, w, h, q, Math.max(4, R >> 1));
    const s = sharpness(fine, w, h, q);
    if (!best || s > best.s) best = { q, s };
  }
  if (!best || best.s < 10) return null;
  return best.q.map(([x, y]) => [clamp(x / w, 0, 1), clamp(y / h, 0, 1)]);
}

// Rough corners only (no line fitting), for comparison in the checks.
export function roughPaper(g, w, h) {
  const k = Math.min(1, ROUGH / Math.max(w, h));
  const sw = Math.max(16, Math.round(w * k)), sh = Math.max(16, Math.round(h * k));
  const small = shrink(g, w, h, sw, sh);
  blur(small, sw, sh); blur(small, sw, sh);
  const q = quadOf(roughMasks(small, sw, sh)[0], sw, sh);
  return q && q.map(([x, y]) => [(x + 0.5) / sw, (y + 0.5) / sh]);
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function shrink(g, w, h, sw, sh) {
  const out = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const y0 = Math.floor(y * h / sh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / sh));
    for (let x = 0; x < sw; x++) {
      const x0 = Math.floor(x * w / sw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / sw));
      let s = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += g[yy * w + xx];
      out[y * sw + x] = s / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

// 3x3 box blur in place.
function blur(a, w, h) {
  const t = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    t[i] = a[i] * 2 + a[x > 0 ? i - 1 : i] + a[x < w - 1 ? i + 1 : i];
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    a[i] = (t[i] * 2 + t[y > 0 ? i - w : i] + t[y < h - 1 ? i + w : i]) >> 4;
  }
}

function otsu(hist, n) {
  let all = 0;
  for (let b = 0; b < 256; b++) all += b * hist[b];
  let sB = 0, wB = 0, best = -1, t = 128, lo = 0, hi = 255;
  for (let b = 0; b < 256; b++) {
    wB += hist[b];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sB += b * hist[b];
    const mB = sB / wB, mF = (all - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) { best = v; t = b; lo = mB; hi = mF; }
  }
  return { t, lo, hi };
}

// Candidate paper areas (1 = paper) on the small copy.
function roughMasks(s, w, h) {
  const N = w * h, hist = new Uint32Array(256);
  for (let i = 0; i < N; i++) hist[s[i]]++;
  const { t, lo, hi } = otsu(hist, N);
  const masks = [];
  if (hi - lo >= 15) {
    for (const th of [t + 1, Math.round((t + hi) / 2)]) {
      const m = new Uint8Array(N);
      for (let i = 0; i < N; i++) if (s[i] >= th) m[i] = 1;
      masks.push(m);
    }
  }
  // The area closed in by strong edges: everything the outside cannot reach without crossing an edge.
  const mag = new Uint16Array(N), mh = new Uint32Array(256);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const gx = s[i - w + 1] + 2 * s[i + 1] + s[i + w + 1] - s[i - w - 1] - 2 * s[i - 1] - s[i + w - 1];
    const gy = s[i + w - 1] + 2 * s[i + w] + s[i + w + 1] - s[i - w - 1] - 2 * s[i - w] - s[i - w + 1];
    const m = Math.min(255, (Math.abs(gx) + Math.abs(gy)) >> 2);
    mag[i] = m; mh[m]++;
  }
  let acc = 0, th = 255;
  for (; th > 0; th--) { acc += mh[th]; if (acc >= N * 0.12) break; }
  th = Math.max(th, 6);
  const edge = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (mag[i] >= th) edge[i] = 1;
  const wall = dilate(edge, w, h);
  const out = new Uint8Array(N), q = new Int32Array(N);
  let head = 0, tail = 0;
  const push = i => { if (!wall[i] && !out[i]) { out[i] = 1; q[tail++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (head < tail) {
    const i = q[head++], x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < N - w) push(i + w);
  }
  const m = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (!out[i]) m[i] = 1;
  masks.push(m);
  return masks;
}

function dilate(a, w, h) {
  const o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let on = 0;
    for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1) && !on; yy++)
      for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) if (a[yy * w + xx]) { on = 1; break; }
    o[y * w + x] = on;
  }
  return o;
}
function erode(a, w, h) {
  const o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let on = 1;
    for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1) && on; yy++)
      for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) if (!a[yy * w + xx]) { on = 0; break; }
    o[y * w + x] = on;
  }
  return o;
}

// The four-cornered outline of the paper area (the middle one, else the biggest), in small-copy pixels.
function quadOf(raw, w, h) {
  const mask = erode(dilate(raw, w, h), w, h), N = w * h;
  const lab = new Int32Array(N), size = [0], q = new Int32Array(N);
  let n = 0;
  for (let i = 0; i < N; i++) {
    if (!mask[i] || lab[i]) continue;
    n++;
    let head = 0, tail = 0;
    q[tail++] = i; lab[i] = n;
    while (head < tail) {
      const j = q[head++], x = j % w;
      const add = k => { if (mask[k] && !lab[k]) { lab[k] = n; q[tail++] = k; } };
      if (x > 0) add(j - 1);
      if (x < w - 1) add(j + 1);
      if (j >= w) add(j - w);
      if (j < N - w) add(j + w);
    }
    size.push(tail);
  }
  if (!n) return null;
  let pick = 1;
  for (let l = 2; l <= n; l++) if (size[l] > size[pick]) pick = l;
  const votes = new Map(), cx = w >> 1, cy = h >> 1, r = Math.max(2, Math.round(Math.min(w, h) * 0.06));
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
    const l = lab[y * w + x];
    if (l) votes.set(l, (votes.get(l) || 0) + 1);
  }
  let mid = 0, most = 0;
  for (const [l, c] of votes) if (c > most) { most = c; mid = l; }
  if (mid && size[mid] >= 0.12 * N) pick = mid;
  if (size[pick] < 0.12 * N || size[pick] > 0.985 * N) return null;

  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (lab[i] !== pick) continue;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[i - 1] !== pick || lab[i + 1] !== pick || lab[i - w] !== pick || lab[i + w] !== pick) pts.push([x, y]);
  }
  if (pts.length < 8) return null;
  // Extreme points in 16 turned frames; the outline with the biggest area is the paper's.
  let bestQ = null, bestA = 0;
  for (let a = 0; a < 16; a++) {
    const ang = a * Math.PI / 32, ca = Math.cos(ang), sa = Math.sin(ang);
    let p0 = pts[0], p1 = pts[0], p2 = pts[0], p3 = pts[0], u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of pts) {
      const u = p[0] * ca + p[1] * sa, v = -p[0] * sa + p[1] * ca;
      if (u < u0) { u0 = u; p0 = p; }
      if (u > u1) { u1 = u; p1 = p; }
      if (v < v0) { v0 = v; p2 = p; }
      if (v > v1) { v1 = v; p3 = p; }
    }
    const c = order([p0, p3, p1, p2]);
    const A = area(c);
    if (A > bestA) { bestA = A; bestQ = c; }
  }
  if (!bestQ || bestA < 0.12 * N || bestA > 1.45 * size[pick]) return null;
  const minEdge = 0.15 * Math.min(w, h);
  for (let i = 0; i < 4; i++) if (dist(bestQ[i], bestQ[(i + 1) % 4]) < minEdge) return null;
  return bestQ;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function area(c) {
  let s = 0;
  for (let i = 0; i < c.length; i++) { const a = c[i], b = c[(i + 1) % c.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}
// Clockwise on screen from the top left: TL, TR, BR, BL.
function order(c) {
  const cx = (c[0][0] + c[1][0] + c[2][0] + c[3][0]) / 4, cy = (c[0][1] + c[1][1] + c[2][1] + c[3][1]) / 4;
  const s = [...c].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let tl = 0;
  for (let i = 1; i < 4; i++) if (s[i][0] + s[i][1] < s[tl][0] + s[tl][1]) tl = i;
  return [0, 1, 2, 3].map(i => s[(tl + i) % 4]);
}
function convex(c) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = c[i], b = c[(i + 1) % 4], d = c[(i + 2) % 4];
    const z = (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
    if (Math.abs(z) < 1e-6) return false;
    if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

// Brightness at (x, y), smoothly between pixels; -1 outside the picture.
function at(g, w, h, x, y) {
  if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return -1;
  const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, i = yi * w + xi;
  return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
}

// Each side fitted to the brightness step near it; corners where the fitted lines meet.
function refine(g, w, h, q, R) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const lines = [];
  for (let e = 0; e < 4; e++) {
    const A = q[e], B = q[(e + 1) % 4];
    lines.push(fitSide(g, w, h, A, B, cx, cy, R) || lineOf(A, B));
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const p = meet(lines[(i + 3) % 4], lines[i]);
    out.push(p && dist(p, q[i]) < 3 * R ? p : q[i]);
  }
  return convex(out) ? out : q;
}

const lineOf = (A, B) => { const L = dist(A, B) || 1; return { x: A[0], y: A[1], dx: (B[0] - A[0]) / L, dy: (B[1] - A[1]) / L }; };
function meet(a, b) {
  const den = a.dx * b.dy - a.dy * b.dx;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((b.x - a.x) * b.dy - (b.y - a.y) * b.dx) / den;
  return [a.x + t * a.dx, a.y + t * a.dy];
}

function fitSide(g, w, h, A, B, cx, cy, R) {
  const L = dist(A, B);
  if (L < 20) return null;
  const ux = (B[0] - A[0]) / L, uy = (B[1] - A[1]) / L;
  let nx = -uy, ny = ux;
  if (((A[0] + B[0]) / 2 - cx) * nx + ((A[1] + B[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; } // outward
  const S = 48, M = 2 * R + 1, v = new Float32Array(M);
  const found = [[], []]; // inside brighter, inside darker
  const sums = [0, 0];
  for (let i = 0; i < S; i++) {
    const t = 0.08 + 0.84 * i / (S - 1), px = A[0] + (B[0] - A[0]) * t, py = A[1] + (B[1] - A[1]) * t;
    for (let s = -R; s <= R; s++) {
      let acc = 0, n = 0;
      for (let k = -2; k <= 2; k++) {
        const val = at(g, w, h, px + s * nx + k * ux, py + s * ny + k * uy);
        if (val >= 0) { acc += val; n++; }
      }
      v[s + R] = n ? acc / n : NaN;
    }
    // The step is judged over 5 pixels each side: a paper edge stays dark beyond it, a line of writing or a ruled
    // line turns bright again (half the step). d(s) = just inside minus just outside, to place it exactly.
    const d = j => v[j - 1] - v[j + 1];
    const wide = j => { let a = 0, b = 0; for (let k = 1; k <= 5; k++) { a += v[j - k]; b += v[j + k]; } return (a - b) / 5; };
    for (let sign = 0; sign < 2; sign++) {
      let wj = -1, wv = 0;
      for (let j = 6; j < M - 6; j++) {
        const dv = sign ? -wide(j) : wide(j);
        if (dv > wv) { wv = dv; wj = j; }
      }
      if (wj < 0 || !(wv >= 10)) continue;
      let bj = wj, bv = -Infinity;
      for (let j = Math.max(2, wj - 2); j <= Math.min(M - 3, wj + 2); j++) { const dv = sign ? -d(j) : d(j); if (dv > bv) { bv = dv; bj = j; } }
      if (!(bv > 0)) continue;
      const a = sign ? -d(bj - 1) : d(bj - 1), c = sign ? -d(bj + 1) : d(bj + 1), den = a - 2 * bv + c;
      const off = den < 0 && Number.isFinite(a) && Number.isFinite(c) ? clamp(0.5 * (a - c) / den, -0.5, 0.5) : 0;
      const s = bj - R + off;
      found[sign].push([px + s * nx, py + s * ny]);
      sums[sign] += wv;
    }
  }
  let pts = found[sums[1] > sums[0] ? 1 : 0];
  if (pts.length < Math.max(8, S * 0.35)) return null;
  let line = null;
  for (let it = 0; it < 3; it++) {
    line = fitLine(pts);
    if (!line) return null;
    const res = pts.map(p => Math.abs((p[0] - line.x) * line.dy - (p[1] - line.y) * line.dx));
    const med = [...res].sort((a, b) => a - b)[res.length >> 1];
    const keep = pts.filter((_, j) => res[j] <= Math.max(1, 2.5 * med));
    if (keep.length < Math.max(8, S * 0.3)) break;
    pts = keep;
  }
  line = fitLine(pts);
  if (!line || Math.abs(line.dx * ux + line.dy * uy) < Math.cos(15 * Math.PI / 180)) return null; // turned too far
  return line;
}

// Straight line through points (least squares, distance at right angles).
function fitLine(pts) {
  const n = pts.length;
  if (n < 2) return null;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= n; my /= n;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const a = p[0] - mx, b = p[1] - my; sxx += a * a; syy += b * b; sxy += a * b; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { x: mx, y: my, dx: Math.cos(ang), dy: Math.sin(ang) };
}

// How sharp the outline's sides are: the weakest side's brightness step (a side lying on the picture's edge does
// not count, the paper goes on there).
function sharpness(g, w, h, q) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const mx = 0.015 * w, my = 0.015 * h;
  const onBorder = p => p[0] < mx || p[1] < my || p[0] > w - 1 - mx || p[1] > h - 1 - my;
  let worst = Infinity, sides = 0;
  for (let e = 0; e < 4; e++) {
    const A = q[e], B = q[(e + 1) % 4];
    if (onBorder(A) && onBorder(B)) continue;
    const L = dist(A, B) || 1, ux = (B[0] - A[0]) / L, uy = (B[1] - A[1]) / L;
    let nx = -uy, ny = ux;
    if (((A[0] + B[0]) / 2 - cx) * nx + ((A[1] + B[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
    const steps = [];
    for (let i = 0; i < 30; i++) {
      const t = 0.1 + 0.8 * i / 29, px = A[0] + (B[0] - A[0]) * t, py = A[1] + (B[1] - A[1]) * t;
      const a = at(g, w, h, px - 3 * nx, py - 3 * ny), b = at(g, w, h, px + 3 * nx, py + 3 * ny);
      if (a >= 0 && b >= 0) steps.push(a - b);
    }
    if (steps.length < 10) continue;
    steps.sort((a, b) => a - b);
    const med = Math.abs(steps[steps.length >> 1]);
    worst = Math.min(worst, med);
    sides++;
  }
  return sides >= 2 ? worst : 0;
}

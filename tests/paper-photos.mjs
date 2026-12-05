// Made-up photos of a sheet of paper with known corners, for the corner-finding check (js/edges.js).
// Each case: name, true corners [TL, TR, BR, BL] in pixels of a 1000 x 750 grey picture, and what the photo shows.
// Made-up photos of paper; measures how far the found corners are from the true ones (pixels at 1000 wide).

let seed = 1;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

function inside(q, x, y) {
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) return false;
  }
  return true;
}
function edgeDist(q, x, y) { let m = Infinity; for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4], L = Math.hypot(b[0] - a[0], b[1] - a[1]); m = Math.min(m, ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / L); } return m; }
// paper: corners TL,TR,BR,BL (clockwise on screen); opts: bg, paper, wall, fold, shadow, text, blurN, noise
function photo(w, h, q, o = {}) {
  const g = new Float32Array(w * h);
  const bg = o.bg ?? 80, pap = o.paper ?? 225;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = bg + (o.bgTex ?? 12) * Math.sin(x * 0.05 + Math.sin(y * 0.01) * 3) + 20 * (x / w - 0.5);
    if (o.wall && x >= o.wall[0] && x < o.wall[2] && y >= o.wall[1] && y < o.wall[3]) v = 238;
    let cov = 0;
    // Only pixels on the paper's edge (or near a fold) need the 16 samples.
    const c4 = inside(q, x, y) + inside(q, x + 1, y) + inside(q, x, y + 1) + inside(q, x + 1, y + 1);
    const nearFold = o.fold && Math.hypot(x - q[o.fold.i][0], y - q[o.fold.i][1]) < o.fold.r * 1.2;
    if (!nearFold && (c4 === 0 || c4 === 4)) cov = c4 ? 16 : 0;
    else for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
      const px = x + (sx + 0.5) / 4, py = y + (sy + 0.5) / 4;
      if (!inside(q, px, py)) continue;
      if (o.fold) { const c = q[o.fold.i]; if (Math.hypot(px - c[0], py - c[1]) < o.fold.r && Math.abs(px - c[0]) + Math.abs(py - c[1]) < o.fold.r * 1.1) continue; }
      cov++;
    }
    cov /= 16;
    let p = pap * (o.shadow ? 0.78 + 0.22 * (x / w) : 1);
    if (cov > 0 && o.text && edgeDist(q, x, y) > 45 && (Math.floor(y / 22) % 2 === 0) && (y % 22) < 3 && rnd() < 0.8) p = 60;
    if (cov > 0 && o.ruled && (y % 25) < 2) p = Math.min(p, 178);
    let val = v * (1 - cov) + p * cov;
    if (o.finger && x >= o.finger[0] && x < o.finger[2] && y >= o.finger[1] && y < o.finger[3]) val = 150 + 10 * Math.sin(x * 0.1);
    if (o.vignette) val *= 1 - 0.45 * (((x - w / 2) / (w / 2)) ** 2 + ((y - h / 2) / (h / 2)) ** 2) / 2;
    g[y * w + x] = val;
  }
  // a shadow of the paper on the desk along its bottom side
  let out = g;
  for (let n = 0; n < (o.blurN ?? 2); n++) {
    const t = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += out[(y + dy) * w + x + dx];
      t[y * w + x] = s / 9;
    }
    out = t;
  }
  const u = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) u[i] = Math.max(0, Math.min(255, Math.round(out[i] + (rnd() - 0.5) * 2 * (o.noise ?? 6))));
  return u;
}

export const W = 1000, H = 750;
export const CASES = [
  ['upright, dark desk', [[250, 80], [750, 80], [750, 680], [250, 680]], {}],
  ['tilted', [[300, 60], [760, 140], [690, 700], [220, 610]], {}],
  ['perspective (photo from an angle)', [[330, 90], [690, 100], [820, 690], [180, 670]], { text: 1 }],
  ['light desk, low contrast', [[280, 70], [740, 110], [720, 690], [250, 660]], { bg: 175, paper: 222, bgTex: 6, text: 1 }],
  ['shadow across the page', [[260, 80], [770, 90], [760, 700], [240, 690]], { shadow: 1, text: 1 }],
  ['folded corner', [[260, 70], [760, 100], [740, 700], [230, 680]], { fold: { i: 1, r: 70 }, text: 1 }],
  ['bright wall beside it', [[430, 90], [820, 120], [800, 690], [400, 660]], { wall: [0, 0, 260, 750] }],
  ['blurry + noisy', [[280, 80], [730, 120], [700, 690], [240, 650]], { blurN: 5, noise: 14, text: 1 }],
  ['ruled notebook paper', [[270, 60], [750, 100], [735, 700], [240, 670]], { ruled: 1, text: 1 }],
  ['ruled paper on a light desk', [[270, 60], [750, 100], [735, 700], [240, 670]], { ruled: 1, text: 1, bg: 170, bgTex: 6 }],
  ['finger over the bottom edge', [[270, 60], [750, 100], [735, 700], [240, 670]], { text: 1, finger: [420, 610, 520, 750] }],
  ['dark corners (vignette)', [[200, 40], [800, 60], [790, 720], [190, 700]], { text: 1, vignette: 1 }],
  ['white paper on a white desk', [[270, 60], [750, 100], [735, 700], [240, 670]], { text: 1, bg: 200, paper: 236, bgTex: 4 }],
  ['turned 45 degrees', [[500, 60], [800, 360], [500, 690], [200, 390]], { text: 1 }],
  ['big, near the frame', [[40, 25], [965, 35], [955, 728], [30, 720]], { text: 1 }]
];
export { photo };

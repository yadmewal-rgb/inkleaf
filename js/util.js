// Small shared helpers. Nothing here needs a secure context, so the app also runs over plain http on a LAN.

let c1 = 0, c2 = 0;
export const uid = () =>
  Date.now().toString(36) + (c1++ % 1296).toString(36).padStart(2, '0') + Math.random().toString(36).slice(2, 8);

// When a notebook itself (name, folder, bin, page order...) was last changed. Opening it, turning its pages and writing
// on them also stamp "modified" (so the reading place and thumbnail travel), but must never undo a rename or a move
// made on another device: touchDoc notes the real time of change in rd, valid only while modified is the stamp it set.
// Every real change just sets modified, which makes rd count for nothing.
export const editedAt = d => (d.rd && d.rd.m === d.modified ? d.rd.e : d.modified) || 0;
export function touchDoc(d, t = Date.now()) {
  const e = editedAt(d);
  d.modified = t;
  d.rd = { m: t, e };
}

// Monotonic z-order value for new items (later = on top).
export const nextZ = () => Date.now() * 1000 + (c2++ % 1000);

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function append(el, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
}

// Wait for a picture to load. (Not img.decode(): on iPad that refuses large photos which display perfectly well.)
export function imgReady(img) {
  return new Promise((res, rej) => {
    if (img.complete && img.naturalWidth) { res(img); return; }
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('this picture format cannot be read here'));
  });
}

// Replace an element's children; like h(), nested arrays are flattened and null / false are skipped.
export function fill(el, ...kids) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

// Tiny element builder: h('div', {class:'x', onclick: fn}, child, ...)
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v; // only ever used with the static icon strings
      else if (k === 'style' && typeof v === 'object') {
        for (const s in v) {
          if (s.startsWith('--')) el.style.setProperty(s, v[s]); else el.style[s] = v[s];
        }
      } else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k in el && k !== 'style') { try { el[k] = v; } catch { el.setAttribute(k, v); } }
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, kids);
  return el;
}

export function debounce(fn, ms) {
  let t = 0;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

const scripts = new Map();
export function loadScript(src) {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => res();
      s.onerror = () => { scripts.delete(src); s.remove(); rej(new Error('Could not load ' + src)); };
      document.head.append(s);
    }));
  }
  return scripts.get(src);
}

// Distance from point P to segment AB.
export function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

// Point in polygon; poly is a flat [x0,y0,x1,y1,...] array.
export function inPoly(x, y, poly) {
  let c = false;
  const n = poly.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}

export const bus = {
  m: new Map(),
  on(ev, fn) {
    if (!this.m.has(ev)) this.m.set(ev, new Set());
    this.m.get(ev).add(fn);
    return () => this.m.get(ev).delete(fn);
  },
  emit(ev, data) {
    const s = this.m.get(ev);
    if (s) for (const fn of [...s]) { try { fn(data); } catch (e) { console.error(e); } }
  }
};

export function fmtDate(t) {
  if (!t) return '';
  const d = new Date(t), n = new Date();
  const sameDay = d.toDateString() === n.toDateString();
  if (sameDay) return 'Today, ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== n.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString([], opts);
}

export const safeName = s => (s || 'notebook').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'notebook';

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function bufToB64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64ToBuf(b64) {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u.buffer;
}

export const ACCENTS = [
  { id: 'forest', label: 'Forest', swatch: '#2f6f5e' },
  { id: 'ocean', label: 'Ocean', swatch: '#1c7ed6' },
  { id: 'indigo', label: 'Indigo', swatch: '#5c4ae4' },
  { id: 'coral', label: 'Coral', swatch: '#d9480f' },
  { id: 'plum', label: 'Plum', swatch: '#9c36b5' }
];

export function getAppearance() {
  let theme = 'auto', accent = 'forest';
  try {
    const t = localStorage.getItem('inkleaf.theme');
    if (t === 'light' || t === 'dark' || t === 'auto') theme = t;
    const a = localStorage.getItem('inkleaf.accent');
    if (ACCENTS.some(x => x.id === a)) accent = a;
  } catch {}
  return { theme, accent };
}

export function applyAppearance(next) {
  const cur = getAppearance();
  const theme = next && next.theme ? next.theme : cur.theme;
  const accent = next && next.accent ? next.accent : cur.accent;
  try {
    if (theme === 'auto') localStorage.removeItem('inkleaf.theme');
    else localStorage.setItem('inkleaf.theme', theme);
    if (accent === 'forest') localStorage.removeItem('inkleaf.accent');
    else localStorage.setItem('inkleaf.accent', accent);
  } catch {}
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  else delete root.dataset.theme;
  if (accent && accent !== 'forest') root.dataset.accent = accent;
  else delete root.dataset.accent;
  return { theme, accent };
}

export function isImageFile(file) {
  if (!file) return false;
  if (file.type && /^image\//i.test(file.type) && file.type !== 'image/svg+xml') return true;
  return /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(file.name || '');
}

export const voiceWords = it => (it.s || '') + (it.tr ? ' ' + it.tr.map(l => l[1]).join(' ') : '');

const DEEP_PINS_KEY = 'inkleaf.deepPins', DEEP_SEEN_KEY = 'inkleaf.deepSeen';
export function hasDeepIndex() { try { return localStorage.getItem(DEEP_SEEN_KEY) === '1'; } catch { return false; } }
export function isDocDeepPinned(docId) {
  if (!docId) return false;
  try { return JSON.parse(localStorage.getItem(DEEP_PINS_KEY) || '[]').includes(docId); } catch { return false; }
}
export function toggleDocDeepPin(docId) {
  if (!docId) return false;
  let arr = [];
  try { arr = JSON.parse(localStorage.getItem(DEEP_PINS_KEY) || '[]'); } catch {}
  const set = new Set(Array.isArray(arr) ? arr : []);
  const pinned = !set.has(docId);
  if (pinned) set.add(docId); else set.delete(docId);
  try { localStorage.setItem(DEEP_PINS_KEY, JSON.stringify([...set])); } catch {}
  bus.emit('deep-pins', { docId, pinned });
  return pinned;
}

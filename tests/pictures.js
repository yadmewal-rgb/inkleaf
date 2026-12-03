// Pictures of the app at every check, in the check tab (owner, 2026-12-03: "can i click on left sidebar and see the
// screenshot which was displayed during test"). A picture is a frozen copy of the page in the frame at that moment:
// its HTML without the app's scripts, its styles, and every canvas and picture as a WebP file (so the writing and PDF
// pages show). Frames inside it (the two pretend devices) are frozen too. Taking one copies the pixels at once and
// encodes them afterwards, so the check hardly slows down. Click a check in the list on the left to see its picture;
// the check program also saves them in tests/shots (the last 3 runs are kept, see lib.mjs).
(() => {
  const K = document.currentScript.dataset.k;
  const f = document.getElementById('f'), stage = document.getElementById('stage');
  const assets = new Map(); // "<hash>.webp" -> blob URL in this tab
  let tmp = 0, n = 0, chain = Promise.resolve();
  const done = new Map(); // placeholder -> its finished name, once encoded
  let waiting = 0; // canvas copies not yet encoded
  const MAXPX = 2400; // longest side of a saved canvas (bigger ones are scaled down)
  const hex = b => [...new Uint8Array(b)].slice(0, 10).map(x => x.toString(16).padStart(2, '0')).join('');
  const post = (p, body) => fetch(p + (p.includes('?') ? '&' : '?') + 'k=' + K, { method: 'POST', body }).catch(() => {});

  async function store(blob, ext) {
    const h = hex(await crypto.subtle.digest('SHA-1', await blob.arrayBuffer())) + '.' + ext;
    if (!assets.has(h)) { assets.set(h, URL.createObjectURL(blob)); await post('/__asset?h=' + h, blob); }
    return h;
  }
  function copyPixels(src, w, h) {
    if (!w || !h) return null;
    const k = Math.min(1, MAXPX / Math.max(w, h)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    try { c.getContext('2d').drawImage(src, 0, 0, c.width, c.height); } catch { return null; }
    return c;
  }
  // Most canvases look the same from one check to the next: a small sample of each (64 x 64, a few ms) tells whether
  // it changed; if not, its last picture is used again and nothing is copied or encoded.
  const seen = new WeakMap(); // canvas or img -> { sig, ref: placeholder or "__INKH_x__" }
  const sampler = document.createElement('canvas');
  sampler.width = sampler.height = 64;
  const sx = sampler.getContext('2d', { willReadFrequently: true });
  function signature(src, w, h) {
    try {
      sx.clearRect(0, 0, 64, 64);
      sx.drawImage(src, 0, 0, 64, 64);
      const d = sx.getImageData(0, 0, 64, 64).data;
      let a = 2166136261 >>> 0;
      for (let i = 0; i < d.length; i++) a = Math.imul(a ^ d[i], 16777619) >>> 0;
      return w + 'x' + h + ':' + a;
    } catch { return ''; }
  }
  // The placeholder (or the finished name) for this canvas or picture's pixels.
  function pixels(el, w, h, jobs) {
    const sig = signature(el, w, h), was = seen.get(el);
    if (sig && was && was.sig === sig) return was.ref;
    if (waiting > 40) return was ? was.ref : ''; // far behind with encoding: no new copies (memory)
    waiting++;
    const px = copyPixels(el, w, h);
    if (!px) return '';
    const id = `__INKA${++tmp}__`, entry = { sig, ref: id };
    jobs.push({ id, canvas: px, entry });
    if (sig) seen.set(el, entry);
    return id;
  }

  // Draws the saved pixels back into the canvases and puts every scrolled part where it was.
  const RESTORE = '<script>(()=>{const go=()=>{for(const c of document.querySelectorAll("canvas[data-pic]")){if(c.dataset.done)continue;c.dataset.done=1;const i=new Image();i.onload=()=>{const x=c.getContext("2d");x.clearRect(0,0,c.width,c.height);x.drawImage(i,0,0,c.width,c.height);};i.src=c.dataset.pic;}'
    + 'for(const e of document.querySelectorAll("[data-sx],[data-sy]")){e.scrollLeft=+(e.dataset.sx||0);e.scrollTop=+(e.dataset.sy||0);}'
    + 'const r=document.documentElement;scrollTo(+(r.dataset.wx||0),+(r.dataset.wy||0));};addEventListener("DOMContentLoaded",go);addEventListener("load",go);})()</' + 'script>';
  // A dialog shown on top of everything loses that when copied: put it back in the middle, over a dimmed page.
  const EXTRA = 'dialog[data-modal]{position:fixed;inset:0;margin:auto;z-index:2147483646;max-height:calc(100% - 2em)}'
    + 'html[data-dim]::after{content:"";position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:2147483645}';

  // One document, frozen. jobs collects the pixels and styles to be encoded later, under placeholders.
  function freeze(doc, jobs) {
    const live = doc.documentElement, root = live.cloneNode(true);
    const L = live.querySelectorAll('*'), C = root.querySelectorAll('*');
    const win = doc.defaultView;
    if (win.scrollX || win.scrollY) { root.dataset.wx = win.scrollX; root.dataset.wy = win.scrollY; }
    for (let i = 0; i < L.length; i++) {
      const el = L[i], c = C[i], tag = el.tagName;
      if (el.scrollTop || el.scrollLeft) { if (el.scrollTop) c.dataset.sy = el.scrollTop; if (el.scrollLeft) c.dataset.sx = el.scrollLeft; }
      if (tag === 'CANVAS') {
        const ref = pixels(el, el.width, el.height, jobs);
        if (ref) c.dataset.pic = ref;
      } else if (tag === 'IMG') {
        if (el.complete && el.naturalWidth && !/^data:/.test(el.getAttribute('src') || '')) {
          const ref = pixels(el, el.naturalWidth, el.naturalHeight, jobs);
          if (ref) { c.setAttribute('src', ref); c.removeAttribute('srcset'); }
        }
      } else if (tag === 'INPUT') {
        if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked) c.setAttribute('checked', ''); else c.removeAttribute('checked'); }
        else if (el.type !== 'file') c.setAttribute('value', el.value);
      } else if (tag === 'TEXTAREA') c.textContent = el.value;
      else if (tag === 'SELECT') [...c.options].forEach((o, k) => { if (el.options[k] && el.options[k].selected) o.setAttribute('selected', ''); else o.removeAttribute('selected'); });
      else if (tag === 'DIALOG' && el.open) { let modal = false; try { modal = el.matches(':modal'); } catch { /* old Chrome */ } if (modal) { c.dataset.modal = ''; root.dataset.dim = ''; } }
      else if (tag === 'IFRAME') {
        let inner = null;
        try { inner = el.contentDocument; } catch { /* another site */ }
        c.removeAttribute('src');
        if (inner && inner.documentElement && inner.location.href !== 'about:blank') c.setAttribute('srcdoc', freeze(inner, jobs));
      }
    }
    for (const x of root.querySelectorAll('script, style, link[rel~="stylesheet"], link[rel="manifest"], link[rel~="icon"]')) x.remove();
    let css = '';
    for (const s of doc.styleSheets) { try { for (const r of s.cssRules) css += r.cssText + '\n'; } catch { /* another site's sheet */ } }
    const id = `__INKA${++tmp}__`;
    jobs.push({ id, text: css + EXTRA });
    let head = root.querySelector('head');
    if (!head) { head = doc.createElement('head'); root.prepend(head); }
    head.insertAdjacentHTML('afterbegin', `<meta charset="utf-8"><link rel="stylesheet" href="${id}">`);
    return '<!doctype html>' + root.outerHTML.replace(/<\/html>\s*$/i, RESTORE + '</html>');
  }

  const shots = [];
  // A picture for the check lines just added to the list (one picture when several arrive at once).
  window.picHook = lines => {
    const checks = lines.filter(d => /^[✓✗] /.test(d.textContent));
    if (!checks.length) return;
    const last = checks[checks.length - 1], s = { n: ++n, name: last.textContent.slice(2), bad: checks.some(d => d.classList.contains('f')), w: parseInt(f.style.width) || 1194, h: parseInt(f.style.height) || 834 };
    const jobs = [];
    try {
      const doc = f.contentDocument;
      s.html = doc && doc.documentElement && doc.location.href !== 'about:blank' ? freeze(doc, jobs) : '<!doctype html><p style="font:14px system-ui;padding:20px">Nothing was on the screen at this moment.</p>';
    } catch (e) { s.html = '<!doctype html><p style="font:14px system-ui;padding:20px">No picture: ' + String(e).replace(/</g, '&lt;') + '</p>'; }
    shots.push(s);
    s.ready = chain = chain.then(async () => {
      for (const j of jobs) {
        let h = '';
        try {
          const blob = j.canvas ? await new Promise(r => j.canvas.toBlob(r, 'image/webp', 0.8)) : new Blob([j.text], { type: 'text/css' });
          if (blob) h = await store(blob, j.canvas ? 'webp' : 'css');
        } catch { /* left out */ }
        if (j.canvas) { waiting--; j.canvas.width = j.canvas.height = 0; } // its memory back at once
        const fin = h ? `__INKH_${h}__` : '';
        done.set(j.id, fin);
        if (j.entry && fin) j.entry.ref = fin;
        s.html = s.html.split(j.id).join(fin);
      }
      // pixels this picture shares with an earlier one, taken before that one was encoded
      s.html = s.html.replace(/__INKA\d+__/g, id => done.get(id) || '');
      await post('/__shot', JSON.stringify({ n: s.n, name: s.name, bad: s.bad, w: s.w, h: s.h, html: s.html }));
    });
    for (const d of checks) { d.classList.add('pic'); d.title = 'Click to see the app at this moment'; d.onclick = () => view(s, d); }
  };
  // At the end: every picture encoded and sent before the check program stops.
  window.picFlush = () => chain;

  // Looking at a picture: over the live frame, the same size, with a way back.
  let box = null, url = '', on = null;
  async function view(s, line) {
    await s.ready;
    if (!box) {
      box = document.createElement('div');
      box.id = 'pic';
      box.innerHTML = '<div class="bar"><b></b><button type="button">Back to live (Esc)</button></div><div class="frame"><iframe></iframe></div>';
      box.querySelector('button').onclick = close;
      stage.append(box);
      addEventListener('keydown', e => {
        if (!box || box.hidden) return;
        if (e.key === 'Escape') close();
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const all = [...document.querySelectorAll('#log .pic')], i = all.indexOf(on);
          const next = all[i + (e.key === 'ArrowDown' ? 1 : -1)];
          if (next) { e.preventDefault(); next.click(); next.scrollIntoView({ block: 'nearest' }); }
        }
      });
    }
    if (on) on.classList.remove('on');
    on = line; line.classList.add('on');
    box.hidden = false;
    box.querySelector('b').textContent = (s.bad ? '✗ ' : '✓ ') + s.name;
    const fr = box.querySelector('iframe'), area = box.querySelector('.frame');
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([s.html.replace(/__INKH_([\w.]+)__/g, (_, h) => assets.get(h) || '')], { type: 'text/html' }));
    fr.style.width = s.w + 'px'; fr.style.height = s.h + 'px';
    const k = Math.min(1, area.clientWidth / s.w, area.clientHeight / s.h);
    fr.style.transform = `scale(${k})`;
    fr.src = url;
  }
  function close() { if (box) box.hidden = true; if (on) on.classList.remove('on'); on = null; }
})();

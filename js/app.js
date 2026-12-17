import { mountLibrary, promptImportPdf } from './library.js';
import { mountEditor } from './editor.js';
import { initSync, openSettings, fetchLiveDoc, liveLocal, dropLiveCopy, openLiveGuestSocket, closeLiveGuestSocket, signIn, signOut } from './sync.js';
import { toast } from './ui.js';
import { db } from './db.js';
import { h, bus, applyAppearance, isImageFile } from './util.js';

applyAppearance();

const root = document.getElementById('app');
let current = null;
let queue = Promise.resolve();

// Routes: #/  #/f/<folder>  #/bin  #/d/<notebook>[?p=<page>&q=<find>]  #/d/<left>+<right> (side by side)
async function route() {
  const hash = location.hash.slice(1) || '/';
  if (current) { try { await current.destroy(); } catch (e) { console.error(e); } current = null; }
  root.replaceChildren();
  const d = /^\/d\/([^?]+)(?:\?(.*))?$/.exec(hash);
  if (d) {
    const ids = d[1].split('+').filter(Boolean), q = new URLSearchParams(d[2] || '');
    if (ids.length === 2 && ids[0] !== ids[1]) {
      const panes = [h('div', { class: 'pane' }), h('div', { class: 'pane' })];
      const handle = h('div', { class: 'split-handle' });
      const splitEl = h('div', { class: 'split' }, [panes[0], handle, panes[1]]);
      root.append(splitEl);
      /* ---- draggable split handle ---- */
      panes[0].style.flex = '1 1 0'; panes[1].style.flex = '1 1 0';
      const startDrag = (e) => {
        e.preventDefault();
        document.body.classList.add('split-dragging');
        const vertical = getComputedStyle(splitEl).flexDirection === 'column';
        const rect = splitEl.getBoundingClientRect();
        const hSize = vertical ? handle.offsetHeight : handle.offsetWidth;
        const move = (ev) => {
          const pt = ev.touches ? ev.touches[0] : ev;
          let pos = vertical ? pt.clientY - rect.top : pt.clientX - rect.left;
          const total = vertical ? rect.height : rect.width;
          const min = 80, max = total - hSize - 80;
          pos = Math.max(min, Math.min(pos, max));
          panes[0].style.flex = '0 0 ' + pos + 'px';
          panes[1].style.flex = '0 0 ' + (total - pos - hSize) + 'px';
        };
        const stop = () => {
          document.body.classList.remove('split-dragging');
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', stop);
          window.removeEventListener('pointercancel', stop);
          /* tell each editor to recalculate its size */
          window.dispatchEvent(new Event('resize'));
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
        window.addEventListener('pointercancel', stop);
      };
      handle.addEventListener('pointerdown', startDrag);
      const eds = [];
      for (let i = 0; i < 2; i++) eds.push(await mountEditor(panes[i], ids[i], { pane: i, other: ids[1 - i] }));
      current = { destroy: async () => { for (const e of eds) await e.destroy(); } };
    } else {
      const pParam = parseInt(q.get('p'), 10);
      let pSaved = 0;
      try {
        const loc = parseInt(localStorage.getItem('inkleaf.pos.' + ids[0]) || '-1', 10);
        if (!isNaN(loc) && loc >= 0) pSaved = loc + 1;
        else {
          const d = await db.get('docs', ids[0]);
          if (d && typeof d.lastPage === 'number' && d.lastPage > 0) pSaved = d.lastPage;
        }
      } catch {}
      const targetPage = pParam || pSaved || 1;
      current = await mountEditor(root, ids[0], { page: targetPage, q: q.get('q') || '' });
    }
  } else if (hash === '/bin') {
    current = await mountLibrary(root, null, { bin: true });
  } else if (hash === '/settings') {
    current = await mountLibrary(root, null);
    openSettings();
  } else if (/^\/live\//.test(hash)) {
    const liveMatch = /^\/live\/([^?]+)$/.exec(hash);
    await openLiveRoute(liveMatch ? liveMatch[1] : '');
  } else {
    const f = /^\/f\/(.+)$/.exec(hash);
    current = await mountLibrary(root, f ? f[1] : null);
  }
}

// A friend's notebook opened through a live link (vB13, owner: "everytime load it fresh and shows connecting to live
// notebook"). The copy kept on this device opens at once; what changed comes in behind it (sync.js fetchLiveDoc), and a
// small status line says what is happening instead of a waiting screen. The first open shows the notebook once its
// first pages are in.
function livePill() {
  const dot = h('span', { class: 'dot' }), text = h('span');
  const el = h('div', { class: 'live-pill', role: 'status', hidden: true }, dot, text);
  document.body.append(el);
  let fadeT = 0, onTap = null;
  el.addEventListener('click', () => { if (onTap) onTap(); });
  return {
    // kind: 'busy' | 'live' | 'off'; fade: hide after a moment; tap: what a tap does
    show(msg, kind = 'busy', { fade = false, tap = null } = {}) {
      clearTimeout(fadeT);
      text.textContent = msg;
      el.className = 'live-pill lp-' + kind + (tap ? ' lp-tap' : '');
      el.hidden = false;
      onTap = tap;
      if (fade) fadeT = setTimeout(() => { el.classList.add('fade'); fadeT = setTimeout(() => { el.hidden = true; }, 450); }, 2500);
    },
    remove() { clearTimeout(fadeT); el.remove(); }
  };
}

const pageMsg = (n, t) => `Loading pages ${n} of ${t}`;

function liveScreen(title, text, ...buttons) {
  return h('div', { class: 'empty', style: 'padding: 60px 20px; text-align: center;' },
    h('h2', null, title),
    h('p', { class: 'modal-text' }, text),
    h('div', { class: 'row', style: 'justify-content: center; gap: 8px; margin-top: 16px; flex-wrap: wrap;' }, ...buttons));
}
const goHome = () => h('a', { class: 'btn primary', href: '#/' }, 'Go to Inkleaf');
const tryAgain = () => h('button', { class: 'btn sm', type: 'button', onclick: () => go() }, 'Try again');
const signInBtn = (label, cls = 'btn primary') => h('button', {
  class: cls, type: 'button',
  onclick: async () => { try { await signIn(); go(); } catch (err) { toast('Sign in failed: ' + err.message); } }
}, label);

async function openLiveRoute(shareId) {
  let ed = null, closed = false, updating = false, socketLive = false, lastFailed = false;
  const pill = livePill();
  const offs = [];
  current = {
    destroy: async () => {
      closed = true;
      for (const f of offs) f();
      pill.remove();
      closeLiveGuestSocket();
      if (ed && ed.destroy) await ed.destroy();
    }
  };
  const mount = async (liveDoc, canWrite) => {
    if (closed || ed) return;
    root.replaceChildren();
    ed = await mountEditor(root, liveDoc.id, { liveShare: shareId, readOnly: !canWrite });
    openLiveGuestSocket(shareId);
  };
  const unmount = async () => {
    closeLiveGuestSocket();
    if (ed && ed.destroy) { const e = ed; ed = null; await e.destroy(); }
    pill.show('', 'off');
    pill.remove();
  };
  const settled = r => {
    if (closed) return;
    if (r && r.failed) pill.show(`${r.failed} ${r.failed === 1 ? 'page' : 'pages'} could not be loaded now. Tap to try again.`, 'off', { tap: refresh });
    else if (socketLive) pill.show('Live: up to date', 'live', { fade: true });
    else if (!navigator.onLine) pill.show('Offline: showing the last saved copy', 'off');
    else pill.show('Up to date. Connecting live...', 'busy');
  };
  // What went wrong; haveCopy: the notebook is on the screen (from this device's copy).
  const failed = async (e, haveCopy) => {
    if (closed) return;
    const msg = e.message || '';
    if (e.gone) { // the owner stopped sharing it, or took this account off: the copy here goes too
      await unmount(); // first: closing the notebook saves it, which would bring the copy back
      await dropLiveCopy(shareId).catch(() => {});
      if (msg.startsWith('FORBIDDEN:')) {
        root.replaceChildren(liveScreen('Access removed', msg.slice('FORBIDDEN:'.length),
          signInBtn('Sign in with another account', 'btn sm'),
          h('button', { class: 'btn sm', type: 'button', onclick: async () => { await signOut(); go(); } }, 'Sign out'),
          goHome()));
      } else root.replaceChildren(liveScreen('Sharing ended', 'The owner stopped sharing this notebook, so the copy on this device was removed.', goHome()));
      return;
    }
    if (msg.startsWith('SIGNIN_REQUIRED:')) {
      if (haveCopy) pill.show('Sign in to see the latest writing. Tap to sign in.', 'off', { tap: async () => { try { await signIn(); refresh(); } catch (err) { toast('Sign in failed: ' + err.message); } } });
      else root.replaceChildren(liveScreen('Private notebook', msg.slice('SIGNIN_REQUIRED:'.length), signInBtn('Sign in with Google')));
      return;
    }
    if (e.missing) {
      if (haveCopy) pill.show("The owner's notebook is still syncing. Showing the last saved copy. Tap to try again.", 'off', { tap: refresh });
      else root.replaceChildren(liveScreen('Not ready yet', "The owner's notebook has not reached the sync service yet. Ask them to open Inkleaf once, then try again.", tryAgain(), goHome()));
      return;
    }
    if (haveCopy) pill.show((navigator.onLine ? 'Could not reach the sync service' : 'Offline') + ': showing the last saved copy. Tap to try again.', 'off', { tap: refresh });
    else root.replaceChildren(liveScreen('Could not open live notebook', navigator.onLine ? (msg || 'The link may have ended or expired.') : 'No internet. The notebook can be read offline after it has been opened once.', tryAgain(), goHome()));
  };
  // Fetch what changed (in the background: the notebook stays usable).
  function refresh() {
    if (updating || closed) return;
    updating = true;
    pill.show('Updating...', 'busy');
    fetchLiveDoc(shareId, { onProgress: (n, t) => { if (t > 3 && !closed) pill.show(pageMsg(n, t), 'busy'); } })
      .then(r => { updating = false; lastFailed = false; if (r.own) { location.replace('#/d/' + r.doc.id); return; } settled(r); })
      .catch(e => { updating = false; lastFailed = true; failed(e, true); });
  }
  offs.push(bus.on('live-guest', m => {
    if (closed || !ed) return;
    socketLive = m.state === 'live';
    if (m.state === 'live' && (m.again || lastFailed)) refresh(); // it had dropped, or the last look failed: fetch what was missed
    else if (lastFailed) return; // keep saying the copy may be old
    else if (!updating) settled();
  }));
  const onOnline = () => { if (ed) refresh(); };
  window.addEventListener('online', onOnline);
  offs.push(() => window.removeEventListener('online', onOnline));

  const local = await liveLocal(shareId).catch(() => null);
  if (local) { await mount(local.doc, local.canWrite); refresh(); return; }

  // The first open on this device: a short waiting screen until the first pages are in.
  const bar = h('div'), line = h('p', { class: 'modal-text' }, 'Fetching the notebook...');
  root.replaceChildren(h('div', { class: 'live-first' }, h('h2', null, 'Opening shared notebook...'), line, h('div', { class: 'live-prog' }, bar)));
  updating = true;
  await new Promise(res => {
    fetchLiveDoc(shareId, {
      onProgress: (n, t) => {
        if (closed) return;
        bar.style.width = Math.round(100 * n / Math.max(1, t)) + '%';
        line.textContent = pageMsg(n, t);
        if (ed && t > 3) pill.show(pageMsg(n, t), 'busy');
      },
      onFirst: async r => { await mount(r.doc, r.canWrite); res(); }
    }).then(r => {
      updating = false;
      if (r.own) { location.replace('#/d/' + r.doc.id); res(); return; } // the person's own notebook: open it as theirs
      settled(r);
      res();
    }).catch(async e => { updating = false; lastFailed = true; await failed(e, !!ed); res(); });
  });
}

const go = () => { queue = queue.then(route).catch(e => { console.error(e); toast('Something went wrong: ' + e.message); }); };

// The app opens from the copy kept on this device (sw.js). When a new version has been fetched in the background and
// taken over, offer to load it; otherwise it is used from the next start.
function offlineCopy() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const sw = navigator.serviceWorker;
  const hadCopy = !!sw.controller; // the very first install is not news: this page already is the newest version
  sw.addEventListener('controllerchange', () => {
    if (!hadCopy) return;
    toast(h('span', { class: 'toast-act' }, 'A new version of Inkleaf is ready.',
      h('button', { class: 'btn sm primary', type: 'button', onclick: () => location.reload() }, 'Reload')), 15000);
  });
  sw.register('sw.js').then(reg => {
    // An app left open for days (iPad) looks for a new version when it comes back to the screen, at most twice an hour.
    let asked = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - asked > 18e5) { asked = Date.now(); reg.update().catch(() => {}); }
    });
  }).catch(e => console.warn('Offline mode unavailable', e));
}

window.addEventListener('hashchange', go);

(async () => {
  // Ask the browser to keep our storage even when the device runs low on space.
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  offlineCopy();
  await initSync().catch(e => console.error(e));
  go();
  setTimeout(() => import('./voice.js').then(m => m.recoverRecordings()).catch(e => console.warn('Cut-off recordings', e)), 5000); // vB28
  setTimeout(() => {
    if (!window.__noDeepAuto && localStorage.getItem('inkleaf.deepAuto') !== '0') {
      import('./deepindex.js').then(m => m.initDeepAuto()).catch(() => {});
    }
  }, 10000);
  queue.then(() => performance.mark('inkleaf-ready')); // the first screen is up (the check measures opening time with it)

  const handleIncomingFiles = async files => {
    const list = (files || []).filter(Boolean);
    if (!list.length) return;
    const imgs = list.filter(isImageFile);
    if (imgs.length) await (await import('./scan.js')).promptScanPhotos(imgs);
    for (const f of list) if (!isImageFile(f)) await promptImportPdf(f);
  };

  // Handle incoming shared file(s) from Web Share Target (shared from phone / other app)
  if (location.search.includes('shared=1')) {
    history.replaceState(null, '', location.pathname + location.hash);
    try {
      const cache = await caches.open('inkleaf-shared');
      const incoming = [];
      const manRes = await cache.match('shared_manifest');
      if (manRes) {
        const meta = await manRes.json().catch(() => []);
        for (const item of meta) {
          const res = await cache.match(item.key);
          if (res) incoming.push(new File([await res.blob()], item.name || 'shared', { type: item.type || '' }));
        }
      } else {
        const res = await cache.match('shared_file');
        if (res) {
          const name = decodeURIComponent(res.headers.get('X-File-Name') || 'shared.pdf');
          const type = res.headers.get('X-File-Type') || '';
          incoming.push(new File([await res.blob()], name, { type }));
        }
      }
      await caches.delete('inkleaf-shared');
      if (incoming.length) setTimeout(() => handleIncomingFiles(incoming), 400);
    } catch (err) {
      console.warn('Failed to retrieve shared file', err);
    }
  }

  // Handle incoming file(s) launched with PWA (File Handling API)
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async launchParams => {
      if (launchParams.files && launchParams.files.length) {
        const files = [];
        for (const handle of launchParams.files) {
          const file = await handle.getFile();
          if (file) files.push(file);
        }
        await handleIncomingFiles(files);
      }
    });
  }
})();

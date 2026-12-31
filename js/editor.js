// The notebook editor: page layout, pan/zoom, stylus/finger/mouse input, tools, selection, undo.
import { db, newPage, createDoc, duplicateDoc, loadPages, trashPage, sysPages, addSysPage, removeSysPage, TRASH_DAYS, dayKey, dayIndex, newDayPage } from './db.js';
import { chooseNotebook, markOpened, detailsDialog } from './library.js';
import { openPdf, renderPdfPage, pdfProgress } from './pdfrender.js';
import { regionCanvas, textLines, textUnder, hlGroups, hlRegion, hlShot } from './pageshots.js';
import { h, uid, nextZ, clamp, bus, distSeg, downloadBlob, safeName, debounce, fill, imgReady, touchDoc, voiceWords } from './util.js';
import * as R from './render.js';
import { pageLinks, resolveDest, pdfOutline, generatePdfOutline, pageText, textMatches } from './pdftools.js';
import { I } from './icons.js';
import { popMenu, popover, confirmBox, promptText, toast, modal, chipGroup, templatePicker, PAPER_OPTS, busy } from './ui.js';
import { isGuestDoc, syncNow, syncStatus, mergePage, mergeDoc, shareNotebook, sendLiveDelta, sendGuestLiveDelta, sendLiveCursor, guestTookIn } from './sync.js';
import { matchPage, matchSync, hwOn, pageIndex, warmDocIndexes, queuePages, getActiveHwModel, formatModelName } from './hwsearch.js';
import { pageGroups, wordAt, nearestWord, lineRuns, selText } from './textsel.js';
import { addVoiceHost, withShare, pastedVoice, fitted, openVoice, voiceMenu, startRecording, pauseRecording, resumeRecording, stopRecording, recState, canRecordCall } from './voice.js';
import { LANGS, translate, meaning, wiki, askAi, webSearch, askQuestion, imagePngBlob, ocrPhotoLines, getDeepPageContext } from './lookup.js';
import {
  GAP, MIN_S, MAX_S, COARSE, MAXPX, REGION_PX, REGION_PAD, PULL_PX, PALM_MS, INK, INK_ON_DARK, PEN_COLORS, HL_COLORS, SHAPES,
  MM, mmToPt, TAPE_COLORS, LASER_COLORS, RULER_L, RULER_W, ZOOM_TOOLS, NOTE_COLORS, FILL_COLORS, HIST_GAP, HIST_MAX, HIST_DAYS,
  TAGS, SEC_COLORS, fmtWhen, TM, DEFAULTS, CLIP_MARK
} from './editor-consts.js';


let activeEd = null; // with two notebooks side by side, the one last touched gets the keyboard
// vB18: a pasted photo as it came, kept only in memory until Inkleaf closes (never saved or synced), so "Photo size"
// can still go back up to it in this session. Asset id of the saved (smaller) photo -> the original file.
const photoOriginals = new Map();
// The link of an item to a page or a web address ({ d, p } or { u }). A voice note's `lk` is something else: the id of
// its copy in Google Drive (vB36), never a page link (it made a tap on the sign say "The linked page is no longer in
// this notebook" instead of playing, 2026-12-12).
const pageLink = it => (it && it.t !== 'vo' && it.lk && typeof it.lk === 'object' ? it.lk : null);
const fmtBytes = n => n >= 1048576 ? (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';

export async function mountEditor(root, docId, opts = {}) {
  const [doc, saved, clip] = await Promise.all([db.get('docs', docId), db.getMeta('prefs'), db.getMeta('clip')]);
  if (!doc || doc.deleted || doc.trashed) { location.hash = opts.other ? '#/d/' + opts.other : '#/'; return { destroy() {} }; }
  const split = !!opts.other, me = {};
  if (!split || opts.pane === 0 || !activeEd) activeEd = me;
  markOpened(doc.id);
  const pages = await loadPages(doc);
  if (!pages.length) {
    const pg = newPage(doc.id, { w: doc.w || 595, h: doc.h || 842, template: doc.template, paper: doc.paper });
    pages.push(pg);
    doc.pages = [pg.id];
    await db.put('pages', pg);
    await db.put('docs', doc);
  }
  // vB18: photos in sticky notes were taken away (owner chose so). A note that still has some becomes the note plus
  // ordinary pictures where the photos were drawn, so nothing is lost and they can be moved, resized or deleted. The
  // pictures' ids, order and times come from the note itself, so two devices doing this make the very same items.
  if (!opts.readOnly && !opts.liveShare) {
    const fixed = [];
    for (const pg of pages) {
      if (!pg.items.some(it => it.t === 'nt' && it.ph && it.ph.length)) continue;
      const out = [];
      for (const it of pg.items) {
        if (it.t !== 'nt' || !it.ph || !it.ph.length) { out.push(it); continue; }
        const spots = R.notePhotos(it), note = { ...it, m: (it.m || 0) + 1 };
        delete note.ph;
        out.push(note, ...spots.map((p, i) => ({ id: it.id + '-ph' + i, t: 'im', a: p.a, x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.w), h: Math.round(p.h), z: (it.z || 0) + (i + 1) / 1000, m: (it.m || 0) + 1 })));
      }
      pg.items = out;
      pg.modified = Date.now();
      fixed.push(pg);
    }
    if (fixed.length) await db.putMany('pages', fixed);
  }
  let thumbId = pages[0]?.id, thumbMod = pages[0]?.modified; // the first page as the notebook's picture shows it
  let startAt = 0;
  try {
    const loc = parseInt(localStorage.getItem('inkleaf.pos.' + doc.id) || '-1', 10);
    if (!isNaN(loc) && loc >= 0) startAt = loc;
    else if (doc.lastPage && doc.lastPage > 0) startAt = doc.lastPage - 1;
  } catch { /* ignore */ }
  if (opts.page) startAt = opts.page - 1;
  startAt = clamp(startAt, 0, pages.length - 1);

  const prefs = JSON.parse(JSON.stringify(DEFAULTS));
  if (saved) {
    for (const k in saved) {
      if (prefs[k] && typeof prefs[k] === 'object' && saved[k] && typeof saved[k] === 'object') Object.assign(prefs[k], saved[k]);
      else if (k in prefs || (/^[a-z]+(Colors|Sizes)$/.test(k) && Array.isArray(saved[k]))) prefs[k] = saved[k]; // edited swatches and tip sizes
    }
  }
  const savePrefs = () => db.setMeta('prefs', prefs).catch(() => {});

  // ------------------------------------------------------------------ DOM
  const vp = h('div', { class: 'vp' });
  const world = h('div', { class: 'world' });
  const overlay = h('div', { class: 'overlay' });
  const live = h('canvas', { class: 'live' });
  const eraserCur = h('div', { class: 'eraser-cur', hidden: true });
  const penHoverCur = h('div', { class: 'pen-hover-cur', hidden: true });
  const selBox = h('div', { class: 'selbox', hidden: true },
    h('div', { class: 'rot-stalk' }),
    h('div', { class: 'rot-handle', title: 'Rotate' }),
    h('div', { class: 'handle', title: 'Resize' })
  );
  const selBar = h('div', { class: 'selbar', hidden: true });
  const panel = h('aside', { class: 'panel', hidden: true });
  // The notebook's name in its tab: a plain tap does nothing, holding it (or a right-click) renames.
  const titleBtn = h('button', { class: 'title', type: 'button', title: 'Hold to rename' }, doc.title);
  {
    let t = 0, x0 = 0, y0 = 0;
    const off = () => clearTimeout(t);
    titleBtn.addEventListener('pointerdown', e => { off(); x0 = e.clientX; y0 = e.clientY; t = setTimeout(() => rename(), 550); });
    titleBtn.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x0, e.clientY - y0) > 8) off(); });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) titleBtn.addEventListener(ev, off);
    titleBtn.addEventListener('contextmenu', e => { e.preventDefault(); off(); rename(); });
  }
  const pageInd = h('button', { class: 'pageind', type: 'button', title: 'Go to page', onclick: () => gotoPrompt() });
  const bmBtn = h('button', { class: 'ic', type: 'button', title: 'Bookmark this page', onclick: () => toggleBookmark(currentPv().page), html: I.star });
  const undoBtn = h('button', { class: 'ic', type: 'button', title: 'Undo (Ctrl+Z)', onclick: () => undo(), html: I.undo });
  const redoBtn = h('button', { class: 'ic', type: 'button', title: 'Redo (Ctrl+Y)', onclick: () => redo(), html: I.redo });
  const toolsEl = h('div', { class: 'toolset' });
  const optsEl = h('div', { class: 'opts' });
  const fileInp = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: onImageFile });
  const scanInp = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true, onchange: onScanFile });
  const scanMultiInp = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: onScanMultiFiles });
  const syncBtn = h('button', { class: 'ic', type: 'button', html: I.sync, onclick: () => syncNow(true) });
  // Shown at the end of the tool bar while the title bar is hidden in full screen.
  const undoBtn2 = h('button', { class: 'ic', type: 'button', title: 'Undo', onclick: () => undo(), html: I.undo });
  const redoBtn2 = h('button', { class: 'ic', type: 'button', title: 'Redo', onclick: () => redo(), html: I.redo });
  // In full screen the tool bar floats over the page; "mini" shrinks it to undo, redo and the page number.
  const pageInd2 = h('button', { class: 'pageind', type: 'button', title: 'Go to page', onclick: () => gotoPrompt() });
  const miniBtn = h('button', { class: 'ic', type: 'button', title: 'Shrink the tool bar', onclick: () => setMini(!el.classList.contains('mini')), html: I.collapse });
  const fullTools = h('div', { class: 'fullonly' },
    undoBtn2, redoBtn2, pageInd2,
    h('button', { class: 'ic nomini', type: 'button', title: 'Pages', onclick: () => togglePanel(), html: I.pages }),
    h('button', { class: 'ic nomini', type: 'button', title: 'Add page', onclick: () => addPageAfter(currentPv()), html: I.plus }),
    h('button', { class: 'ic nomini', type: 'button', title: 'More', onclick: e => moreMenu(e.currentTarget), html: I.more }),
    miniBtn,
    h('button', { class: 'ic nomini', type: 'button', title: 'Leave full screen (F)', onclick: () => setFull(false), html: I.fullExit }));
  const showSync = s => {
    syncBtn.hidden = s.state === 'off';
    syncBtn.classList.toggle('spin', s.state === 'syncing');
    syncBtn.classList.toggle('warn', s.state === 'error' || s.state === 'signin' || s.state === 'paused' || s.state === 'drivetap');
    syncBtn.title = s.text;
  };

  vp.append(world);
  const pullHint = h('div', { class: 'pullhint', hidden: true });
  const laserCv = h('canvas', { class: 'laser' });
  // Find bar
  const findInp = h('input', { class: 'inp sm', type: 'search', placeholder: 'Find in this notebook' });
  const findLbl = h('span', { class: 'find-n' });
  const findAiBadge = h('span', {
    class: 'hw-ai-badge',
    title: 'Handwriting Search AI Model',
    style: hwOn() ? '' : 'display:none;'
  }, formatModelName(getActiveHwModel()).replace('Gemini ', ''));

  const badgeOffs = [
    bus.on('hw-model-changed', () => {
      findAiBadge.textContent = formatModelName(getActiveHwModel()).replace('Gemini ', '');
      findAiBadge.style.display = hwOn() ? '' : 'none';
    }),
    bus.on('hw-status', () => {
      findAiBadge.style.display = hwOn() ? '' : 'none';
    })
  ];

  const findBar = h('div', { class: 'findbar', hidden: true },
    findInp, findAiBadge, findLbl,
    h('button', { class: 'ic sm', type: 'button', title: 'Previous (Shift+Enter)', html: I.up, onclick: () => findStep(-1) }),
    h('button', { class: 'ic sm', type: 'button', title: 'Next (Enter)', html: I.down, onclick: () => findStep(1) }),
    h('button', { class: 'ic sm', type: 'button', title: 'Close', html: I.close, onclick: () => closeFind() }));
  // Zoom window: a magnified strip of the page to write in, shown along the bottom of the screen.
  const zcv = h('canvas', { class: 'zw-c' }), zlive = h('canvas', { class: 'zw-c zw-live' });
  const zpad = h('div', { class: 'zw-pad' }, zcv, zlive);
  const zwin = h('div', { class: 'zwin', hidden: true },
    h('div', { class: 'zw-bar' },
      h('button', { class: 'ic sm', type: 'button', title: 'Move left', html: I.back, onclick: () => zoomMove(-0.7) }),
      h('button', { class: 'ic sm', type: 'button', title: 'Move right', html: I.fwd, onclick: () => zoomMove(0.7) }),
      h('button', { class: 'ic sm', type: 'button', title: 'Next line', html: I.newline, onclick: () => zoomNewline() }),
      h('span', { class: 'hint' }, 'Write here. Drag the frame on the page to choose the spot.'),
      h('div', { class: 'grow' }),
      h('button', { class: 'ic sm', type: 'button', title: 'Close the zoom window', html: I.close, onclick: () => toggleZoom(false) })),
    zpad);
  // Highlights tray: every highlight in the notebook, newest first, along the bottom of the screen.
  const trayList = h('div', { class: 'hlt-list' });
  const tray = h('div', { class: 'hltray', hidden: true },
    h('div', { class: 'hlt-head' },
      h('b', null, 'Highlights'),
      h('button', { class: 'ic sm', type: 'button', title: 'See them full screen', html: I.full, onclick: () => highlightsDialog() }),
      h('button', { class: 'ic sm', type: 'button', title: 'Hide (show again from More > Highlights)', html: I.close, onclick: () => { prefs.hlTray = false; savePrefs(); drawTray(); } })),
    trayList);
  const zgrip = h('div', { class: 'zgrip', title: 'Move', html: I.grip }), zsize = h('div', { class: 'handle', title: 'Resize' });
  const zframe = h('div', { class: 'zframe', hidden: true }, zgrip, zsize);
  overlay.append(eraserCur, penHoverCur, selBox, selBar, zframe, laserCv, pullHint, findBar);
  const cursorLayer = h('div', { class: 'live-cursors' });
  overlay.append(cursorLayer);
  const CURSOR_COLORS = ['#2f6f5e', '#d9480f', '#1c7ed6', '#7048e8', '#c2255c', '#0ca678'];
  const liveCursors = new Map(); // cid -> { pageId, x, y, who, el, timer }
  const cursorColor = cid => {
    let n = 0;
    for (let i = 0; i < cid.length; i++) n = (n * 31 + cid.charCodeAt(i)) | 0;
    return CURSOR_COLORS[Math.abs(n) % CURSOR_COLORS.length];
  };
  function positionLiveCursors() {
    for (const c of liveCursors.values()) {
      const pv = pvs.find(v => v.page.id === c.pageId);
      if (!pv || !inRange(pv, 0)) { c.el.hidden = true; continue; }
      const [sx, sy] = toScreen(pv, c.x, c.y);
      c.el.hidden = false;
      c.el.style.transform = `translate(${Math.round(sx)}px,${Math.round(sy)}px)`;
    }
  }
  function showRemoteCursor(m) {
    if (!m || !m.cid || !m.pageId || !Number.isFinite(m.x) || !Number.isFinite(m.y)) return;
    let c = liveCursors.get(m.cid);
    if (!c) {
      const col = cursorColor(m.cid);
      const lbl = h('span', { class: 'live-cur-lbl', style: { background: col } }, m.who || 'Friend');
      const el = h('div', { class: 'live-cur', hidden: true }, h('span', { class: 'live-cur-dot', style: { background: col } }), lbl);
      cursorLayer.append(el);
      c = { pageId: m.pageId, x: m.x, y: m.y, who: m.who || 'Friend', el, lbl, timer: 0 };
      liveCursors.set(m.cid, c);
    } else if (m.who && m.who !== c.who) {
      c.who = m.who;
      c.lbl.textContent = m.who;
    }
    c.pageId = m.pageId;
    c.x = m.x;
    c.y = m.y;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => { c.el.remove(); liveCursors.delete(m.cid); }, 3500);
    positionLiveCursors();
  }
  function pingCursor(clientX, clientY, pvOpt) {
    if (readOnly || !(doc.shared || opts.liveShare)) return;
    const pv = pvOpt || pvAt(clientX, clientY);
    if (!pv || !pv.page) return;
    const [px, py] = toPage(pv, clientX, clientY);
    if (px < 0 || py < 0 || px > pv.page.w || py > pv.page.h) return;
    sendLiveCursor(doc.id, pv.page.id, px, py, !!opts.liveShare);
  }
  // Top row: home and the open notebooks as tabs. Second row: sidebar, search and read-only on the left, the
  // tools in the middle, and timer / bookmark / full screen / add page / share / more on the right.
  const tabsEl = h('div', { class: 'tabs' });
  const roBtn = h('button', { class: 'ic', type: 'button', onclick: () => setReadOnly(!readOnly), html: I.eye });
  const timerBtn = h('button', { class: 'ic wide', type: 'button', title: 'Timer', onclick: () => toggleTimer(), html: I.timer });
  const micBtn = h('button', { class: 'ic wide mic-btn', type: 'button', title: 'Record sound', onclick: e => micTap(e), html: I.mic });
  const el = h('div', { class: 'ed' },
    h('div', { class: 'bar top' },
      h('button', { class: 'ic', type: 'button', title: split ? 'Close this side' : 'Library', onclick: exit, html: split ? I.back : I.home }),
      tabsEl, pageInd,
      syncBtn, undoBtn, redoBtn),
    h('div', { class: 'bar tools' },
      h('div', { class: 'lead nofull' },
        h('button', { class: 'ic', type: 'button', title: 'Pages', onclick: togglePanel, html: I.sidebar }),
        h('button', { class: 'ic wide', type: 'button', title: 'Find text (Ctrl+F)', onclick: () => openFind(), html: I.search }),
        roBtn),
      h('div', { class: 'vsep nofull' }),
      toolsEl, h('div', { class: 'vsep' }), optsEl, h('div', { class: 'grow' }),
      h('div', { class: 'trail nofull' },
        doc.journal ? h('div', { class: 'journal-nav-bar' },
          h('button', { class: 'ic', type: 'button', title: 'Previous day', onclick: () => journalStepDay(-1), html: I.back }),
          h('button', { class: 'ic', type: 'button', title: 'Journal calendar', onclick: () => calendarDialog(), html: I.calendar }),
          h('button', { class: 'ic', type: 'button', title: 'Next day', onclick: () => journalStepDay(1), html: I.fwd })
        ) : null,
        micBtn, timerBtn, bmBtn,
        h('button', { class: 'ic wide', type: 'button', title: 'Full screen (F)', onclick: () => setFull(true), html: I.full }),
        h('button', { class: 'ic', type: 'button', title: 'More', onclick: e => moreMenu(e.currentTarget), html: I.more })),
      fullTools),
    h('div', { class: 'stage' }, vp, overlay, tray, zwin, panel),
    fileInp, scanInp, scanMultiInp);
  if (split) el.classList.add('in-split');
  el.addEventListener('pointerdown', () => { activeEd = me; }, true);
  // The person moves the page: a voice note that is being played no longer takes it along (voice.js).
  const byHand = e => { if (e.target.closest && e.target.closest('.vp,.vscroll,.panel')) bus.emit('view-by-hand', doc.id); };
  el.addEventListener('pointerdown', byHand, true);
  el.addEventListener('wheel', byHand, { capture: true, passive: true });
  root.append(el);

  // ------------------------------------------------------------------ view state
  let scale = 1, ls = 1, tx = 0, ty = 0, vpRect = vp.getBoundingClientRect(), worldW = 0, worldH = 0;
  let zooming = false, zoomT = 0, rafView = 0, trayH = 0;
  const pvs = []; // one "page view" per page: {page, el, bg, hi, ink, x, y, rs, clip, bgRs, bgTok, hiTok}

  let ptrs = new Map();
  let action = null, pan = null, pinch = null, inertiaRaf = 0;
  let fling = null;     // the glide after a flick: {vx, vy} in px/ms while it runs (vB40)
  let flingCut = null;  // {vx, vy, t} the glide a new touch stopped: a flick that follows goes on from its speed
  let moveDir = 0, moveT = -1e9, lastTx = 0, lastTy = 0; // which way the view travels (+1 = towards later pages), and when it last moved
  let tsel = null;   // hold-to-select: { page, group, a, b, runs } words a..b of one group of that page
  let tsDrag = null; // { pid, fixed, ox, oy, el } the pointer moving one end; fixed = the word the other end stays on
  let penSeen = !!prefs.penSeen;
  let lastPenT = -1e9;   // when the stylus was last seen (touching or hovering)
  let multiTap = null;   // a two/three finger tap in progress
  let lastTap = null;    // previous single finger tap, for double-tap
  let full = false, dbg = null;
  let clipItems = clip || null; // copied items, shared by every notebook on this device
  let panelQ = '', panelBm = false, panelList = null; // pages panel: search text, bookmarks-only, the list element
  let panelTab = 'thumbnails';                         // 'thumbnails' | 'bookmarks' | 'outlines'
  let outlineMode = null;                              // 'ai' | 'native' | null (auto)
  let cachedAid = null, cachedNativeList = null, cachedAiList = null;
  let pickMode = false, lastPick = -1, pickBar = null; // pages panel: choosing several pages to act on together
  const picked = new Set();                            // ids of the chosen pages
  let sel = null, textEd = null;
  let livePv = null, liveFn = null, rafLive = 0;
  const undoStack = [], redoStack = [];
  const dirtyPages = new Set();
  let saveT = 0, docDirty = false, destroyed = false;
  let docTouch = false;       // the notebook record needs saving, but only for its reading place or thumbnail
  let docGone = false;        // deleted or moved to the bin on another device: its record is left alone
  let touched = false;        // has the notebook's "last edited" stamp been bumped this session?
  let pendingRebuild = false; // a page arrived or left on another device while a gesture was in progress
  const gonePages = new Set(); // pages deleted here or elsewhere during this session
  const inkDirty = new Set();
  let rafInk = 0;
  let panelOpen = false, thumbObs = null;
  const thumbs = new Map(); // pageId -> canvas
  let hz = prefs.flow === 'h';  // pages side by side
  let wheelAcc = 0, wheelLock = 0, wheelT = 0;
  const laser = { strokes: [], raf: 0 };
  let ruler = null;             // {x, y: centre in world units, ang, el, cv, lbl, s}
  let zw = null, zpan = null, rafZoom = 0; // zoom window: {pv, x, y, w, h, zs, d, rect, home, pdfC, pdfKey, pdfAsk, tok}
  let find = null, findTok = 0; // find bar: {q, hits: [{pg, rects, els}], cur}
  const pdfText = new Map();    // pageId -> text of its PDF page, once loaded (for the pages panel search)
  let textWarm = null;
  let boxEd = null;             // typing in a sticky note or a table cell: {pv, item, kind, r, c, ta, x, y, w, h, fs}
  const histOrig = new Map(pages.map(p => [p.id, { t: p.modified, items: p.items.slice() }])); // pages as they were when opened
  const histLast = new Map();   // page id -> when its last history snapshot was taken this session

  let oneShot = null;     // 'excerpt' while the next drag marks out a part of the page to copy
  let readOnly = false; // read-only view: nothing that touches the page draws on it
  let guestLocked = !!opts.readOnly; // a guest of a view-only live link cannot switch writing on
  if (hwOn()) {
    warmDocIndexes(pages, startAt, () => destroyed);
    const curId = (pages[startAt] && pages[startAt].id);
    if (curId) queuePages([curId], 1);
    if (pages[startAt + 1]) queuePages([pages[startAt + 1].id], 2);
    queuePages(pages.map(p => p.id), 3);
  }
  // Notebooks can open in view-only, so a phone held in the hand does not draw stray lines. Automatic (null):
  // on touch devices where fingers would draw (no stylus seen, e.g. phones); an iPad with Apple Pencil opens for writing.
  const openRead = () => prefs.openRead === true || (prefs.openRead == null && COARSE && !prefs.penSeen && !prefs.applePencilOnly && prefs.fingerDraw !== false);
  try { readOnly = openRead() || localStorage.getItem('inkleaf.ro.' + doc.id) === '1'; } catch { readOnly = openRead(); }
  if (guestLocked) readOnly = true;
  const pencilOnly = () => Boolean(prefs.applePencilOnly);
  const fingerDraws = () => !readOnly && !pencilOnly() && (prefs.fingerDraw === true || (prefs.fingerDraw == null && !penSeen));
  const getTwist = e => (typeof e?.twist === 'number' && !isNaN(e.twist) ? e.twist : null);
  const getAltitude = e => {
    if (typeof e?.altitudeAngle === 'number') return e.altitudeAngle;
    if (typeof e?.tiltX === 'number' && typeof e?.tiltY === 'number' && (e.tiltX !== 0 || e.tiltY !== 0)) {
      const deg = Math.hypot(e.tiltX, e.tiltY);
      return Math.max(0.1, (90 - deg) * Math.PI / 180);
    }
    return 1.4;
  };
  const inkFor = (pv, color) => (color === INK && R.paperOf(pv.page).dark ? INK_ON_DARK : color);

  // ------------------------------------------------------------------ layout & rendering
  function stylePv(pv) {
    const pap = R.paperOf(pv.page);
    pv.el.style.background = pap.bg;
    pv.el.classList.toggle('dark', pap.dark);
  }

  function rebuild() {
    if (live.parentNode) live.remove();
    livePv = null;
    world.replaceChildren();
    pvs.length = 0;
    for (const page of pages) {
      const bg = h('canvas', { class: 'bg' }), ink = h('canvas', { class: 'ink' });
      const pel = h('div', { class: 'page' }, bg, ink);
      const pv = { page, el: pel, bg, ink, img: null, tape: null, hi: null, links: undefined, x: 0, y: 0, rs: 0, clip: null, bgRs: 0, bgTok: 0, hiTok: 0 };
      stylePv(pv);
      pvs.push(pv);
      world.append(pel);
    }
    layout();
    if (zw) {
      const nv = pvs.find(v => v.page === zw.pv.page);
      if (nv) { zw.pv = nv; queueZoom(); } else toggleZoom(false);
    }
    if (find) showFindMarks();
  }

  // Round a CSS length to whole device pixels.
  const snap = v => { const d = window.devicePixelRatio || 1; return Math.round(v * d) / d; };

  function layout() {
    if (hz) {
      worldH = Math.max(...pages.map(p => p.h)) + 2 * GAP;
      let x = GAP;
      for (const pv of pvs) {
        pv.x = x;
        pv.y = (worldH - pv.page.h) / 2;
        x += pv.page.w + GAP;
        Object.assign(pv.el.style, { left: snap(pv.x * ls) + 'px', top: snap(pv.y * ls) + 'px', width: pv.page.w * ls + 'px', height: pv.page.h * ls + 'px' });
      }
      worldW = x;
      return;
    }
    worldW = Math.max(...pages.map(p => p.w));
    let y = GAP;
    for (const pv of pvs) {
      pv.x = (worldW - pv.page.w) / 2;
      pv.y = y;
      y += pv.page.h + GAP;
      Object.assign(pv.el.style, { left: snap(pv.x * ls) + 'px', top: snap(pv.y * ls) + 'px', width: pv.page.w * ls + 'px', height: pv.page.h * ls + 'px' });
    }
    worldH = y;
  }

  // Pages are laid out at their real on-screen size ("ls" = the zoom they were laid out for) and only
  // moved with CSS, never enlarged with it: iPad browsers blur anything that is scaled up by a transform.
  // A CSS scale is used just while a zoom gesture is in progress.
  function relayout() {
    ls = scale;
    layout();
    for (const pv of pvs) {
      if (!pv.rs) continue;
      place(pv.ink, pv);
      if (pv.img) place(pv.img, pv);
      if (pv.tape) place(pv.tape, pv);
      placeHi(pv);
    }
    if (livePv) place(live, livePv);
  }

  function measure() { vpRect = vp.getBoundingClientRect(); }

  // The most a notebook can be zoomed in. A browser cannot place things more than ~33 million px away, so a very
  // long notebook gets a lower limit (never below the old 6) so its far pages are not piled up.
  function maxScale() {
    return Math.max(6, Math.min(MAX_S, 3e7 / Math.max(1, hz ? worldW : worldH)));
  }

  // The zoom that shows a page comfortably: its full width when pages run downwards, the whole page when side by side.
  function fitScale(pg, max = 2.5) {
    if (!hz) return clamp((vpRect.width - 24) / worldW, MIN_S, max);
    return clamp(Math.min((vpRect.width - 24) / pg.w, (vpRect.height - 24) / pg.h), MIN_S, max);
  }

  // Where tx must be to show a page in side-by-side mode: centred if it fits, otherwise its left edge.
  function pageTx(pv) {
    const w = pv.page.w * scale, vw = vpRect.width;
    return w <= vw - 8 ? vw / 2 - (pv.x + pv.page.w / 2) * scale : 12 - pv.x * scale;
  }

  function clampView() {
    const vw = vpRect.width, vh = vpRect.height, pad = 12;
    const cw = worldW * scale, ch = worldH * scale;
    if (hz && pvs.length) { // the first and last page may sit in the middle of the screen
      const a = pvs[0], b = pvs[pvs.length - 1];
      const hi = Math.max(pad, vw / 2 - (a.x + a.page.w / 2) * scale), lo = Math.min(vw - cw - pad, vw / 2 - (b.x + b.page.w / 2) * scale);
      tx = clamp(tx, Math.min(lo, hi), hi);
    } else tx = cw + 2 * pad <= vw ? (vw - cw) / 2 : clamp(tx, vw - cw - pad, pad);
    const top = full && !el.classList.contains('mini') ? 58 : 0; // room to pull the page out from under the floating tool bar
    const bot = zw ? zwin.offsetHeight : trayH; // and from behind the zoom window or the highlights tray
    ty = ch + top <= vh - bot ? (hz ? Math.max(top, (vh - bot - ch) / 2) : top) : clamp(ty, vh - bot - ch, top);
  }

  function applyView() {
    clampView();
    const mv = hz ? lastTx - tx : lastTy - ty; // > 0: later pages are coming onto the screen
    if (Math.abs(mv) > 0.5) { moveDir = Math.sign(mv); moveT = performance.now(); }
    lastTx = tx; lastTy = ty;
    if (!zooming && ls !== scale) relayout();
    if (ls === scale) {
      const d = window.devicePixelRatio || 1; // whole device pixels keep the ink crisp
      world.style.transform = `translate(${Math.round(tx * d) / d}px,${Math.round(ty * d) / d}px)`;
    } else world.style.transform = `translate(${tx}px,${ty}px) scale(${scale / ls})`;
    if (!rafView) {
      rafView = requestAnimationFrame(() => {
        rafView = 0;
        if (destroyed) return;
        updateVisible();
        positionOverlays();
        updateIndicator();
        updateScrollbar(true);
      });
    }
  }

  // The part of a page that is on screen, in page units, widened by pad (a fraction of the screen). null = none.
  function visRect(pv, pad) {
    const vw = vpRect.width / scale, vh = vpRect.height / scale;
    const x0 = Math.max(0, -tx / scale - pv.x - vw * pad), y0 = Math.max(0, -ty / scale - pv.y - vh * pad);
    const x1 = Math.min(pv.page.w, -tx / scale - pv.x + vw * (1 + pad)), y1 = Math.min(pv.page.h, -ty / scale - pv.y + vh * (1 + pad));
    return x1 - x0 < 1 || y1 - y0 < 1 ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // How a page should be drawn right now. A whole-page canvas is used while it is sharp enough; zoomed in
  // further, only the visible part ("clip") is drawn, at full screen resolution.
  function plan(pv) {
    const pg = pv.page;
    const want = scale * Math.min(window.devicePixelRatio || 1, 3);
    const base = Math.min(want, Math.sqrt(MAXPX / (pg.w * pg.h)));
    const whole = { rs: base, base, clip: null };
    if (want <= base * 1.03) return whole;
    const r = visRect(pv, REGION_PAD);
    if (!r) return whole;
    const rs = Math.min(want, Math.sqrt(REGION_PX / (r.w * r.h)));
    if (rs <= base * 1.03) return whole;
    const x = Math.floor(r.x * rs) / rs, y = Math.floor(r.y * rs) / rs; // start on a whole pixel
    const W = Math.max(1, Math.ceil((r.x + r.w - x) * rs)), H = Math.max(1, Math.ceil((r.y + r.h - y) * rs));
    return { rs, base, clip: { x, y, w: W / rs, h: H / rs, W, H } };
  }

  // Does the page need redrawing for the current view? Resolution changes wait until a zoom has settled.
  function stale(pv) {
    if (action && action.pv === pv) return false;
    const c = pv.clip;
    if (c) {
      const v = visRect(pv, 0), e = 1 / scale;
      if (v && (v.x < c.x - e || v.y < c.y - e || v.x + v.w > c.x + c.w + e || v.y + v.h > c.y + c.h + e)) return true;
    }
    if (zooming) return false;
    const p = plan(pv);
    return !p.clip !== !c || Math.abs(pv.rs - p.rs) / pv.rs > 0.04;
  }

  // margin = room before the screen (earlier pages), after = room past it (later pages); after defaults to margin.
  function inRange(pv, margin, after = margin) {
    if (hz) {
      const l = (-tx - margin) / scale, r = (-tx + vpRect.width + after) / scale;
      return pv.x + pv.page.w > l && pv.x < r;
    }
    const top = (-ty - margin) / scale, bot = (-ty + vpRect.height + after) / scale;
    return pv.y + pv.page.h > top && pv.y < bot;
  }

  // Only pages near the viewport keep live canvases; the rest are released to save memory.
  function updateVisible() {
    const vh = hz ? vpRect.width : vpRect.height;
    // Tablets and phones allow a web page only so much canvas memory, after which canvases silently go blank
    // (writing "disappears"). So fewer pages are kept drawn there.
    const near = COARSE ? 0.25 : 0.5, far = COARSE ? 0.7 : 1.5;
    // While scrolling, the pages coming next are drawn a screen ahead (vB40: they used to start only a quarter
    // screen before they came into view, so a quick scroll met blank pages); the side left behind keeps less.
    const going = performance.now() - moveT < 400 ? moveDir : 0;
    const ahead = COARSE ? 1 : 1.5;
    const nb = going < 0 ? ahead : near, na = going > 0 ? ahead : near;
    const behind = Math.max(near, Math.min(far, 0.4));
    const fb = going < 0 ? ahead + 0.4 : going > 0 ? behind : far;
    const fa = going > 0 ? ahead + 0.4 : going < 0 ? behind : far;
    const need = [];
    for (const pv of pvs) {
      if (inRange(pv, vh * nb, vh * na)) {
        if (!pv.rs || stale(pv)) need.push(pv);
      } else if (pv.rs && !inRange(pv, vh * fb, vh * fa) && !(sel && sel.pv === pv) && !(action && action.pv === pv) && !(textEd && textEd.pv === pv)) {
        releasePv(pv);
      }
    }
    if (!need.length) {
      if (COARSE) {
        const mid = hz ? (-tx + vpRect.width / 2) / scale : (-ty + vpRect.height / 2) / scale;
        const dist = pv => Math.abs((hz ? pv.x + pv.page.w / 2 : pv.y + pv.page.h / 2) - mid);
        const livePvs = pvs.filter(pv => pv.rs && !inRange(pv, 0) && !(sel && sel.pv === pv) && !(action && action.pv === pv) && !(textEd && textEd.pv === pv));
        const total = pvs.filter(pv => pv.rs).length;
        if (total > 6 && livePvs.length) {
          livePvs.sort((a, b) => dist(b) - dist(a));
          for (let i = 0; i < total - 6 && i < livePvs.length; i++) releasePv(livePvs[i]);
        }
      }
      return;
    }
    // One page per frame, the one nearest the middle of the screen first: drawing several pages in the same
    // frame is what made scrolling jump now and then.
    const mid = hz ? (-tx + vpRect.width / 2) / scale : (-ty + vpRect.height / 2) / scale;
    const dist = pv => Math.abs((hz ? pv.x + pv.page.w / 2 : pv.y + pv.page.h / 2) - mid);
    need.sort((a, b) => dist(a) - dist(b));
    renderPv(need[0]);
    if (need.length > 1 && !visRaf) visRaf = requestAnimationFrame(() => { visRaf = 0; if (!destroyed) updateVisible(); });
  }
  let visRaf = 0;

  // Position a layer canvas over the part of the page it covers.
  function place(c, pv) {
    const k = pv.clip;
    Object.assign(c.style, k
      ? { left: k.x * ls + 'px', top: k.y * ls + 'px', width: k.w * ls + 'px', height: k.h * ls + 'px' }
      : { left: '', top: '', width: '', height: '' });
  }

  function placeHi(pv) {
    const k = pv.hiClip;
    if (pv.hi && k) Object.assign(pv.hi.style, { left: k.x * ls + 'px', top: k.y * ls + 'px', width: k.w * ls + 'px', height: k.h * ls + 'px' });
  }

  // Page units -> canvas pixels for a page's ink layers.
  function xf(c, pv) {
    const k = pv.clip, rs = pv.rs;
    c.setTransform(rs, 0, 0, rs, k ? -k.x * rs : 0, k ? -k.y * rs : 0);
  }

  function renderPv(pv, force) {
    const p = plan(pv);
    pv.rs = p.rs;
    pv.clip = p.clip;
    const W = p.clip ? p.clip.W : Math.max(1, Math.round(pv.page.w * p.rs));
    const H = p.clip ? p.clip.H : Math.max(1, Math.round(pv.page.h * p.rs));
    place(pv.ink, pv);
    pv.ink.width = W;
    pv.ink.height = H;
    loadLinks(pv);
    paintInk(pv);
    paintBg(pv, p.base, force);
    paintHi(pv);
    if (livePv === pv) {
      place(live, pv);
      live.width = W;
      live.height = H;
      if (sel && sel.pv === pv) drawSelLive();
    }
  }

  // Sharp paper (and PDF) for the visible part of a zoomed-in page, laid over the whole-page background.
  function paintHi(pv) {
    const k = pv.clip, pg = pv.page, rs = pv.rs, tok = ++pv.hiTok;
    if (!k) {
      if (pv.hi) { pv.hi.remove(); pv.hi = null; }
      return;
    }
    const put = pdfCanvas => {
      if (!pv.hi) { pv.hi = h('canvas', { class: 'hi' }); pv.bg.after(pv.hi); }
      const c = pv.hi;
      c.width = k.W;
      c.height = k.H;
      pv.hiClip = k;
      placeHi(pv);
      const x = c.getContext('2d');
      if (pdfCanvas) { x.drawImage(pdfCanvas, 0, 0); pdfCanvas.width = pdfCanvas.height = 0; } // hand its memory back at once
      else { x.setTransform(rs, 0, 0, rs, -k.x * rs, -k.y * rs); R.drawPaper(x, pg); }
    };
    if (!pg.pdf) { put(null); return; }
    // The previous sharp piece stays in place until the new one is ready.
    const pb = R.pdfBox(pg);
    renderPdfPage(pg.pdf.a, pg.pdf.i, rs, () => destroyed || tok !== pv.hiTok || !pv.rs, { ...k, x: k.x - pb.x, y: k.y - pb.y })
      .then(c => { if (c && tok === pv.hiTok && pv.rs) put(c); })
      .catch(err => console.warn('PDF region render failed', err));
  }

  function paintBg(pv, rs, force) {
    if (!force && pv.bg.width && pv.bgRs && Math.abs(pv.bgRs - rs) / rs < 0.04) return;
    pv.bgRs = rs;
    const tok = ++pv.bgTok, pg = pv.page;
    const W = Math.max(1, Math.round(pg.w * rs)), H = Math.max(1, Math.round(pg.h * rs));
    const draw = pdfCanvas => {
      pv.bg.width = W;
      pv.bg.height = H;
      const c = pv.bg.getContext('2d');
      c.setTransform(rs, 0, 0, rs, 0, 0);
      R.drawPaper(c, pg);
      if (pdfCanvas) { const b = R.pdfBox(pg); c.drawImage(pdfCanvas, b.x, b.y, b.w, b.h); pdfCanvas.width = pdfCanvas.height = 0; }
    };
    if (!pg.pdf) { draw(null); return; }
    if (!pv.bg.width) draw(null); // show paper immediately, the PDF arrives when rendered
    if (!pv.pdfOn) waitOn(pv);
    renderPdfPage(pg.pdf.a, pg.pdf.i, rs, () => destroyed || tok !== pv.bgTok || !pv.rs)
      .then(c => { if (c && tok === pv.bgTok && pv.rs) { draw(c); pv.pdfOn = true; waitOff(pv); } })
      .catch(err => console.warn('PDF page render failed', err));
  }

  // vB49 (owner: "progress on pages"): a PDF page not drawn yet after half a second shows how far its book's file has
  // come (the file arrives in parts; the page itself is fetched first).
  function waitText(pv) {
    const p = pv.page.pdf && pdfProgress(pv.page.pdf.a);
    const mb = n => n >= 1048576 ? (n / 1048576).toFixed(n >= 10 * 1048576 ? 0 : 1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    return p && p.size
      ? `Book downloaded: ${Math.floor(p.done / p.size * 100)}% (${mb(p.done)} of ${mb(p.size)})`
      : 'Getting the book\u2019s file\u2026';
  }
  function waitOn(pv) {
    if (pv.waitT || pv.wait) return;
    pv.waitT = setTimeout(() => {
      pv.waitT = 0;
      if (destroyed || pv.pdfOn || !pv.rs || pv.wait) return;
      pv.wait = h('div', { class: 'pdfwait' }, h('b', {}, 'Loading this page\u2026'), h('span', {}, waitText(pv)));
      pv.el.append(pv.wait);
    }, 500);
  }
  function waitOff(pv) {
    if (pv.waitT) { clearTimeout(pv.waitT); pv.waitT = 0; }
    if (pv.wait) { pv.wait.remove(); pv.wait = null; }
  }
  function onPdfProgress(id) {
    for (const pv of pvs) if (pv.wait && pv.page.pdf && pv.page.pdf.a === id) pv.wait.lastChild.textContent = waitText(pv);
  }

  function releasePv(pv) {
    pv.rs = 0;
    pv.bgRs = 0;
    pv.clip = null;
    pv.bgTok++;
    pv.hiTok++;
    pv.bg.width = pv.bg.height = 0;
    pv.pdfOn = false;
    waitOff(pv);
    pv.ink.width = pv.ink.height = 0;
    place(pv.ink, pv);
    if (pv.img) { pv.img.remove(); pv.img = null; }
    if (pv.tape) { pv.tape.remove(); pv.tape = null; }
    if (pv.hi) { pv.hi.remove(); pv.hi = null; pv.hiClip = null; }
    if (livePv === pv) { live.remove(); live.width = live.height = 0; livePv = null; }
  }

  function hiddenIds(pv) {
    if (sel && sel.pv === pv) return sel.ids;
    if (textEd && textEd.pv === pv && textEd.item) return new Set([textEd.item.id]);
    if (boxEd && boxEd.pv === pv && boxEd.kind === 'nt') return new Set([boxEd.item.id]);
    return null;
  }

  function paintInk(pv) {
    if (!pv.rs) return;
    const c = pv.ink.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, pv.ink.width, pv.ink.height);
    xf(c, pv);
    R.drawItems(c, pv.page.items, hiddenIds(pv), false, pv.clip);
    // Linked items get a faint dashed frame (on screen only, never in exports).
    const linked = pv.page.items.filter(pageLink);
    if (linked.length) {
      const px = (window.devicePixelRatio || 1) / pv.rs;
      c.save();
      c.strokeStyle = 'rgba(25,113,194,.75)';
      c.lineWidth = 1.2 * px;
      c.setLineDash([4 * px, 3 * px]);
      for (const it of linked) { const b = R.bounds(it); c.strokeRect(b.x - 2, b.y - 2, b.w + 4, b.h + 4); }
      c.restore();
    }
    // Tagged items carry a small coloured badge at their top left corner (also on screen only).
    for (const it of pv.page.items) {
      const tg = it.tg && TAGS[it.tg];
      if (!tg) continue;
      const b = R.bounds(it), px = (window.devicePixelRatio || 1) / pv.rs, r = Math.max(5, 6.5 * px * Math.min(2, Math.max(1, scale)));
      c.save();
      c.globalAlpha = it.tg === 'done' ? 0.55 : 1;
      c.fillStyle = tg.c;
      c.beginPath();
      c.arc(b.x - r * 0.3, b.y - r * 0.3, r, 0, 6.2832);
      c.fill();
      c.fillStyle = '#fff';
      c.font = `700 ${r * 1.35}px system-ui, sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(tg.s, b.x - r * 0.3, b.y - r * 0.25);
      c.restore();
    }
    paintImg(pv);
    paintTape(pv);
    if (zw && zw.pv === pv) queueZoom();
  }

  // Tape covers the ink, so it gets its own unblended layer above it (created only when the page has tape).
  function paintTape(pv) {
    if (!pv.rs || !pv.page.items.some(it => it.t === 'tp' || it.t === 'nt' || it.t === 'vo')) {
      if (pv.tape) { pv.tape.remove(); pv.tape = null; }
      return;
    }
    if (!pv.tape) { pv.tape = h('canvas', { class: 'tape' }); pv.ink.after(pv.tape); }
    if (pv.tape.width !== pv.ink.width || pv.tape.height !== pv.ink.height) {
      pv.tape.width = pv.ink.width;
      pv.tape.height = pv.ink.height;
    }
    place(pv.tape, pv);
    const c = pv.tape.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, pv.tape.width, pv.tape.height);
    xf(c, pv);
    R.drawTapes(c, pv.page.items, hiddenIds(pv), pv.clip);
  }

  // Pictures live on their own opaque layer between the paper and the ink (created only when needed).
  function paintImg(pv) {
    if (!pv.rs || !pv.page.items.some(it => it.t === 'im')) {
      if (pv.img) { pv.img.remove(); pv.img = null; }
      return;
    }
    if (!pv.img) { pv.img = h('canvas', { class: 'img' }); pv.ink.before(pv.img); }
    if (pv.img.width !== pv.ink.width || pv.img.height !== pv.ink.height) {
      pv.img.width = pv.ink.width;
      pv.img.height = pv.ink.height;
    }
    place(pv.img, pv);
    const c = pv.img.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, pv.img.width, pv.img.height);
    xf(c, pv);
    R.drawImages(c, pv.page.items, hiddenIds(pv), pv.clip);
  }

  function queueInk(pv) {
    inkDirty.add(pv);
    if (!rafInk) {
      rafInk = requestAnimationFrame(() => {
        rafInk = 0;
        for (const p of inkDirty) paintInk(p);
        inkDirty.clear();
      });
    }
  }

  // The "live" canvas sits on top of the page being worked on (stroke in progress, lasso, selection).
  function useLive(pv) {
    if (!pv.rs) renderPv(pv);
    if (livePv !== pv || live.width !== pv.ink.width || live.height !== pv.ink.height) {
      pv.el.append(live);
      place(live, pv);
      live.width = pv.ink.width;
      live.height = pv.ink.height;
      livePv = pv;
    }
    const c = live.getContext('2d');
    xf(c, pv);
    c.globalAlpha = 1;
    c.setLineDash([]);
    return c;
  }

  function clearLive() {
    liveFn = null;
    if (zw && zlive.width) {
      const z = zlive.getContext('2d');
      z.setTransform(1, 0, 0, 1, 0, 0);
      z.clearRect(0, 0, zlive.width, zlive.height);
      zxf(z);
    }
    if (!livePv || !live.width) return;
    const c = live.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, live.width, live.height);
    if (livePv.rs) xf(c, livePv);
  }

  function nextLive(fn) {
    liveFn = fn;
    if (!rafLive) {
      rafLive = requestAnimationFrame(() => {
        rafLive = 0;
        const f = liveFn;
        liveFn = null;
        if (f && !destroyed) f();
      });
    }
  }

  // ------------------------------------------------------------------ coordinates
  const toPage = (pv, cx, cy) => [(cx - vpRect.left - tx) / scale - pv.x, (cy - vpRect.top - ty) / scale - pv.y];
  const toScreen = (pv, x, y) => [(pv.x + x) * scale + tx, (pv.y + y) * scale + ty];

  function pvAt(cx, cy) {
    const wy = (cy - vpRect.top - ty) / scale, wx = (cx - vpRect.left - tx) / scale;
    let best = pvs[0], bd = Infinity;
    for (const pv of pvs) {
      const d = hz
        ? (wx < pv.x ? pv.x - wx : wx > pv.x + pv.page.w ? wx - pv.x - pv.page.w : 0)
        : (wy < pv.y ? pv.y - wy : wy > pv.y + pv.page.h ? wy - pv.y - pv.page.h : 0);
      if (d < bd) { bd = d; best = pv; }
    }
    return best;
  }

  function currentPv() {
    if (hz) {
      const cx = (-tx + vpRect.width / 2) / scale;
      return pvs.find(pv => cx < pv.x + pv.page.w + GAP / 2) || pvs[pvs.length - 1];
    }
    const cy = (-ty + vpRect.height / 2) / scale;
    return pvs.find(pv => cy < pv.y + pv.page.h + GAP) || pvs[pvs.length - 1];
  }

  function fitWidth() {
    measure();
    const keep = pvs.length ? pvs.indexOf(currentPv()) : 0;
    scale = fitScale(pvs[keep].page);
    if (!hz) tx = (vpRect.width - worldW * scale) / 2;
    scrollToPage(keep);
  }

  function scrollToPage(i) {
    const pv = pvs[clamp(i, 0, pvs.length - 1)];
    stopInertia();
    if (hz) tx = pageTx(pv); else ty = -(pv.y - GAP) * scale;
    applyView();
    if (hwOn() && pv && pv.page) queuePages([pv.page.id], 1);
  }

  // Glide the view to a position (used to settle on a page when they are side by side).
  function animateTo(x1, y1, ms = 230) {
    stopInertia();
    const x0 = tx, y0 = ty, t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      tx = x0 + (x1 - x0) * e;
      ty = y0 + (y1 - y0) * e;
      applyView();
      inertiaRaf = k < 1 && !destroyed ? requestAnimationFrame(step) : 0;
    };
    inertiaRaf = requestAnimationFrame(step);
  }

  function goPage(d) {
    const i = clamp(pvs.indexOf(currentPv()) + d, 0, pvs.length - 1);
    if (hz) animateTo(pageTx(pvs[i]), ty); else scrollToPage(i);
  }

  // Side by side, with a whole page fitting across the screen: come to rest on one page.
  // vx is the speed of the flick that ended the drag, i0 the page it started on.
  function snapPage(vx, i0) {
    if (!hz || !pvs.length) return false;
    let i = pvs.indexOf(currentPv());
    if (pvs[i].page.w * scale > vpRect.width + 2) return false; // zoomed in: move freely
    if (i0 != null && i === i0 && Math.abs(vx) > 0.35) i = clamp(i0 + (vx < 0 ? 1 : -1), 0, pvs.length - 1);
    animateTo(pageTx(pvs[i]), ty);
    return true;
  }

  function setFlow(f) {
    commitText();
    clearSel();
    const i = pvs.indexOf(currentPv());
    prefs.flow = f;
    hz = f === 'h';
    savePrefs();
    rebuild();
    measure();
    scale = fitScale(pages[i]);
    if (!hz) tx = (vpRect.width - worldW * scale) / 2;
    scrollToPage(i);
    toast(hz ? 'Pages side by side: swipe left and right' : 'Pages run down the screen');
  }

  function zoomAt(cx, cy, factor) {
    const ns = clamp(scale * factor, MIN_S, maxScale());
    const px = cx - vpRect.left, py = cy - vpRect.top;
    tx = px - (px - tx) * (ns / scale);
    ty = py - (py - ty) * (ns / scale);
    scale = ns;
    zooming = true;
    clearTimeout(zoomT);
    zoomT = setTimeout(() => { zooming = false; if (!destroyed) applyView(); }, 180);
    applyView();
  }

  // --- scroll bar along the edge: drag it to travel through a long notebook quickly.
  // Auto-hides when writing notes to prevent accidental palm slides, and uses palm rejection.
  const sbThumb = h('div', { class: 'vs-thumb' }), sbTip = h('div', { class: 'vs-tip', hidden: true });
  const sbar = h('div', { class: 'vscroll', hidden: true }, sbThumb, sbTip);
  overlay.append(sbar);

  // --- zoom buttons in the bottom right corner (owner, 2026-12-17: "zoom in/out as -/+ in right bottom").
  // - and + zoom around the middle of the screen; the percent between them (100% = page fits the width) fits it again.
  const zStep = f => { stopInertia(); measure(); zoomAt(vpRect.left + vpRect.width / 2, vpRect.top + vpRect.height / 2, f); };
  const zPct = h('button', { class: 'zb-pct', type: 'button', title: 'Fit the page to the screen', onclick: () => fitWidth() }, '100%');
  const zBtns = h('div', { class: 'zbtns' },
    h('button', { class: 'zb', type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', onclick: () => zStep(1 / 1.25) }, '−'),
    zPct,
    h('button', { class: 'zb', type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', onclick: () => zStep(1.25) }, '+'));
  for (const t of ['pointerdown', 'pointerup', 'pointermove']) zBtns.addEventListener(t, e => e.stopPropagation());
  overlay.append(zBtns);
  let sbShown = { top: -1, hgt: -1 }, sbDrag = null, sbFadeTimer = 0;

  function updateScrollbarLayout() {
    const side = prefs.scrollbar || 'left';
    sbar.classList.toggle('left', side === 'left');
    sbar.classList.toggle('hidden-bar', side === 'hidden' || (side === 'left' && panelOpen));
  }
  updateScrollbarLayout();

  const sbGeom = () => {
    const vh = vpRect.height - (zw ? zwin.offsetHeight : trayH), ch = worldH * scale, range = Math.max(1, ch - vh + 24);
    const th = Math.max(40, Math.min(vh, vh * vh / Math.max(ch, 1)));
    return { vh, ch, range, th, room: Math.max(1, vh - th) };
  };

  function flashScrollbar() {
    if (hz || sbar.hidden || prefs.scrollbar === 'hidden') return;
    sbar.classList.add('visible');
    clearTimeout(sbFadeTimer);
    if (!sbDrag) {
      sbFadeTimer = setTimeout(() => {
        if (!sbDrag && !destroyed) sbar.classList.remove('visible');
      }, 1400);
    }
  }

  function updateScrollbar(scrolling = false) {
    const g = sbGeom(), show = !hz && g.ch > g.vh + 4 && prefs.scrollbar !== 'hidden';
    if (sbar.hidden === show) sbar.hidden = !show;
    if (!show) return;
    sbar.style.height = g.vh + 'px';
    const top = Math.round(clamp(-ty / g.range, 0, 1) * g.room), hgt = Math.round(g.th);
    if (top !== sbShown.top || hgt !== sbShown.hgt) {
      sbShown = { top, hgt };
      sbThumb.style.height = hgt + 'px';
      sbThumb.style.transform = `translateY(${top}px)`;
      if (sbDrag) { sbTip.style.transform = `translateY(${top + hgt / 2 - 14}px)`; sbTip.textContent = `${pvs.indexOf(currentPv()) + 1} / ${pvs.length}`; }
    }
    if (scrolling) flashScrollbar();
  }
  function sbTo(frac) {
    const g = sbGeom();
    stopInertia();
    ty = -clamp(frac, 0, 1) * g.range;
    applyView();
  }
  sbar.addEventListener('pointerdown', e => {
    // 1. Palm rejection: resting hand while stylus is writing or hovering is ignored
    if (e.pointerType === 'touch' && ((action && action.ptype === 'pen') || performance.now() - lastPenT < PALM_MS)) {
      return;
    }
    // 2. Prevent accidental slide: on touch devices, touching the empty track never jumps the page
    if (e.pointerType === 'touch' && e.target !== sbThumb) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const g = sbGeom(), r = sbar.getBoundingClientRect(), y = e.clientY - r.top;
    let top0 = sbShown.top;
    if (e.target !== sbThumb) {
      top0 = clamp(y - g.th / 2, 0, g.room);
      sbTo(top0 / g.room);
    }
    try { sbar.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    sbDrag = { id: e.pointerId, y0: e.clientY, top0 };
    sbar.classList.add('drag', 'visible');
    clearTimeout(sbFadeTimer);
    sbTip.hidden = false;
    sbShown.top = -1;
    updateScrollbar();
  });
  sbar.addEventListener('pointermove', e => {
    if (!sbDrag || e.pointerId !== sbDrag.id) return;
    sbTo((sbDrag.top0 + e.clientY - sbDrag.y0) / sbGeom().room);
  });
  const sbEnd = e => {
    if (sbDrag && e.pointerId === sbDrag.id) {
      sbDrag = null;
      sbar.classList.remove('drag');
      sbTip.hidden = true;
      flashScrollbar();
    }
  };
  sbar.addEventListener('pointerup', sbEnd);
  sbar.addEventListener('pointercancel', sbEnd);

  // --- handwriting and text spell checking (temporary red dotted underline like GoodNotes)
  const spellLayer = h('div', { class: 'spell-layer' });
  overlay.append(spellLayer);
  let activeSpellMarks = [], spellTimer = 0, spellSeen = '', spellViewT = 0;

  function positionSpellMarks() {
    if (prefs.spellcheck === false) {
      spellLayer.replaceChildren();
      return;
    }
    // Pages that come on screen (opening, scrolling, page turns) are checked once the view rests a moment;
    // before, only a page just written on was, so words already on other pages were never marked.
    const onScreen = pvs.filter(pv => inRange(pv, 0)).map(pv => pv.page.id).join();
    if (onScreen !== spellSeen) {
      spellSeen = onScreen;
      clearTimeout(spellViewT);
      spellViewT = setTimeout(() => { if (!destroyed) updateSpellMarks(); }, 300);
    }
    for (const mark of activeSpellMarks) {
      if (!mark.el) continue;
      const pv = mark.pv || pvs.find(v => v.page.id === mark.pageId);
      if (!pv || !inRange(pv, 0)) {
        mark.el.style.display = 'none';
        continue;
      }
      mark.el.style.display = '';
      const [sx, sy] = toScreen(pv, mark.box.x0, mark.box.y0);
      const sw = Math.max(16, mark.box.w * scale);
      const sh = Math.max(10, mark.box.h * scale);
      mark.el.style.left = sx + 'px';
      mark.el.style.top = sy + 'px';
      mark.el.style.width = sw + 'px';
      mark.el.style.height = sh + 'px';
    }
  }

  function renderSpellMarks() {
    spellLayer.replaceChildren();
    if (prefs.spellcheck === false) return;
    for (const mark of activeSpellMarks) {
      const line = h('div', { class: 'spell-mark-line' });
      // A press here belongs to the page: writing and erasing start on an underlined word as anywhere (the mark took
      // the press before, so nothing could be written or erased there). A finger tap or a click opens the suggestions.
      const el = h('div', {
        class: 'spell-mark',
        title: `Spelling: "${mark.word}" — tap for suggestions`,
        onpointerdown: e => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          const x0 = e.clientX, y0 = e.clientY, t0 = performance.now(), pid = e.pointerId;
          onDown(e);
          if (e.pointerType === 'pen') return; // the Pencil always writes (a tap is a dot)
          const up = ev => {
            if (ev.pointerId !== pid) return;
            vp.removeEventListener('pointerup', up, true);
            vp.removeEventListener('pointercancel', up, true);
            if (ev.type === 'pointerup' && performance.now() - t0 < 400 && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 8) {
              if (action) cancelAction();
              showSpellPopover(el, mark);
            }
          };
          vp.addEventListener('pointerup', up, true);
          vp.addEventListener('pointercancel', up, true);
        }
      }, line);
      mark.el = el;
      spellLayer.append(el);
    }
  }

  let spellMod = null, spellLoading = null;
  function getSpell() {
    if (spellMod) return Promise.resolve(spellMod);
    if (!spellLoading) spellLoading = import('./spellcheck.js').then(m => { spellMod = m; return m; });
    return spellLoading;
  }

  async function updateSpellMarks() {
    if (destroyed) return;
    if (prefs.spellcheck === false || readOnly) {
      spellLayer.replaceChildren();
      activeSpellMarks = [];
      return;
    }
    const visPvs = pvs.filter(pv => inRange(pv, 0));
    const hasContent = visPvs.some(pv => pv.page.items.some(it => it.t === 'tx' || it.t === 'nt' || it.t === 's'));
    if (!hasContent) { spellLayer.replaceChildren(); activeSpellMarks = []; return; } // nothing left to check: old marks go too
    const sp = await getSpell();
    sp.loadDictionary();
    if (destroyed || prefs.spellcheck === false || readOnly) return;
    const allErrors = [];
    for (const pv of visPvs) {
      let hw = pv.page.hw;
      if (!hw) {
        try { hw = await pageIndex(pv.page.id, pv.page); } catch {}
      }
      const errs = sp.findSpellingErrorsOnPage(pv.page, hw);
      for (const err of errs) {
        err.pv = pv;
        allErrors.push(err);
      }
    }
    activeSpellMarks = allErrors;
    renderSpellMarks();
    positionSpellMarks();
  }

  function showSpellPopover(anchor, mark) {
    const sugs = mark.suggestions || [];
    const wordText = mark.clean || mark.word;
    let close = () => {};
    const body = h('div', { class: 'spell-pop' },
      h('div', { class: 'spell-pop-head' },
        h('span', { class: 'spell-pop-orig' }, wordText),
        h('span', { class: 'spell-pop-sub' }, 'Spelling')
      ),
      h('div', {
        class: 'spell-pop-word-box',
        title: 'Select or long press on iPad for system Look Up, Translate, Copy & Share'
      },
        h('span', null, wordText),
        h('small', null, 'Hold for iPad menu')
      ),
      h('div', { class: 'spell-pop-sugs' },
        sugs.length ? sugs.map(s => h('button', {
          class: 'spell-sug-btn',
          type: 'button',
          onclick: () => {
            close();
            applySpellCorrection(mark, s);
          }
        },
          h('span', { class: 'spell-sug-word' }, s),
          h('span', { class: 'spell-sug-badge' }, mark.kind === 'ink' ? 'Copy' : 'Replace')
        )) : h('div', { style: 'padding: 8px 10px; font-size: 13px; color: var(--muted);' }, 'No suggestions found')
      ),
      h('div', { class: 'sep' }),
      h('button', {
        class: 'mi',
        type: 'button',
        onclick: async () => {
          close();
          try {
            await navigator.clipboard.writeText(wordText);
            toast(`Copied "${wordText}" to clipboard`);
          } catch {
            toast(`Could not copy "${wordText}"`);
          }
        }
      }, h('span', { class: 'mi-ic', html: I.copy }), 'Copy text'),
      h('button', {
        class: 'mi',
        type: 'button',
        onclick: () => {
          close();
          window.open(`https://translate.google.com/?sl=auto&text=${encodeURIComponent(wordText)}`, '_blank', 'noopener,noreferrer');
        }
      }, h('span', { class: 'mi-ic', html: I.translate }), 'Translate'),
      h('button', {
        class: 'mi',
        type: 'button',
        onclick: () => {
          close();
          window.open(`https://en.wiktionary.org/wiki/${encodeURIComponent(wordText)}`, '_blank', 'noopener,noreferrer');
        }
      }, h('span', { class: 'mi-ic', html: I.search }), 'Look up in dictionary'),
      h('div', { class: 'sep' }),
      h('button', {
        class: 'mi',
        type: 'button',
        onclick: async () => {
          close();
          (await getSpell()).ignoreWord(wordText);
          updateSpellMarks();
        }
      }, h('span', { class: 'mi-ic', html: I.eye }), 'Ignore'),
      h('button', {
        class: 'mi',
        type: 'button',
        onclick: async () => {
          close();
          (await getSpell()).addToUserDict(wordText);
          updateSpellMarks();
          toast(`Added "${wordText}" to dictionary`);
        }
      }, h('span', { class: 'mi-ic', html: I.book }), 'Add to dictionary')
    );
    close = popover(anchor, body, { align: 'left' });
  }

  function applySpellCorrection(mark, replacement) {
    const pv = mark.pv || pvs.find(v => v.page.id === mark.pageId);
    if (!pv || !pv.page) return;

    if (mark.kind === 'ink') {
      // Handwriting: Never delete pen strokes or convert to mechanical typed font.
      // Copy the correct spelling to clipboard and remove the error underline.
      try { navigator.clipboard.writeText(replacement); } catch {}
      getSpell().then(sp => { sp.ignoreWord(mark.clean || mark.word); updateSpellMarks(); });
      toast(`Copied "${replacement}" to clipboard. Correct with pen or eraser anytime.`);
      return;
    } else if (mark.kind === 'tx' && mark.item) {
      const oldItem = mark.item;
      const idx = mark.at != null && oldItem.s.startsWith(mark.word, mark.at) ? mark.at : oldItem.s.indexOf(mark.word);
      if (idx !== -1) {
        // A new box object: the drawn lines are kept per box object, so changing the old one kept the old word on screen.
        const fixed = { ...oldItem, s: oldItem.s.slice(0, idx) + replacement + oldItem.s.slice(idx + mark.word.length) };
        removeItems(pv.page, [oldItem]);
        addItems(pv.page, [fixed]);
        pushUndo({ pageId: pv.page.id, add: [fixed], remove: [oldItem] });
        queueInk(pv);
        dirty(pv.page);
        renderPv(pv);
        toast(`Corrected to "${replacement}" (undo anytime)`);
      }
    }
    updateSpellMarks();
  }

  // Runs on every frame while scrolling, so it only touches the page (and storage) when something changed.
  let indShown = '', posSaved = -1, posT = 0;
  function updateIndicator() {
    const zp = Math.round(scale / fitScale(currentPv() ? currentPv().page : pages[0]) * 100) + '%';
    if (zPct.textContent !== zp) zPct.textContent = zp;
    const zb = (zw ? zwin.offsetHeight : trayH) + 14 + 'px';
    if (zBtns.style.bottom !== zb) zBtns.style.bottom = zb;
    const i = pvs.indexOf(currentPv());
    const txt = `${i + 1} / ${pvs.length}`;
    if (txt !== indShown) { indShown = txt; pageInd.textContent = pageInd2.textContent = txt; }
    const bm = !!(pvs[i] && pvs[i].page.bm);
    if (bmBtn._on !== bm) { bmBtn._on = bm; bmBtn.innerHTML = bm ? I.starOn : I.star; bmBtn.classList.toggle('star-on', bm); bmBtn.title = bm ? 'Remove bookmark' : 'Bookmark this page'; }
    if (i !== posSaved) {
      posSaved = i;
      try {
        localStorage.setItem('inkleaf.pos.' + doc.id, String(i));
        const now = Date.now();
        doc.lastPage = i + 1;
        doc.lastOpened = now;
        touchDoc(doc, now);
        clearTimeout(posT); // scrolling through many pages saves the place once, when it settles
        posT = setTimeout(() => { if (!destroyed && !docGone) db.put('docs', { ...doc }).catch(() => {}); }, 800);
      } catch { /* private mode */ }
    }
  }

  // ------------------------------------------------------------------ data changes, undo, saving
  function removeItems(page, items, fromRemote = false) {
    if (!items.length) return;
    const ids = new Set(items.map(i => i.id));
    // vB15: never before the stroke itself (a stroke stamped +1 ms and erased in the same ms came back after a merge)
    let t = Date.now();
    for (const it of items) if ((it.m || 0) > t) t = it.m;
    page.items = page.items.filter(i => !ids.has(i.id));
    for (const id of ids) page.dels[id] = t;
    if (!fromRemote) {
      if (opts.liveShare) sendGuestLiveDelta(doc.id, page.id, { remove: [...ids] });
      else sendLiveDelta(doc.id, page.id, { remove: [...ids] });
    }
  }

  function addItems(page, items, fromRemote = false) {
    if (!items.length) return;
    let t = Date.now() + 1;
    for (const it of items) if ((page.dels[it.id] || 0) >= t) t = page.dels[it.id] + 1; // brought back: after its erase
    let sorted = true;
    for (const it of items) {
      it.m = t;
      delete page.dels[it.id];
      const last = page.items[page.items.length - 1];
      if (last && last.z > it.z) sorted = false;
      page.items.push(it);
    }
    if (!sorted) page.items.sort((a, b) => a.z - b.z);
    if (!fromRemote) {
      if (opts.liveShare) sendGuestLiveDelta(doc.id, page.id, { add: items });
      else sendLiveDelta(doc.id, page.id, { add: items });
    }
  }

  function dirty(page) {
    page.modified = Date.now();
    dirtyPages.add(page);
    if (tsel && tsel.page === page) clearTextSel(); // its words may have moved
    saveSoon(250);
    if (panelOpen) refreshThumb(page);
    if (zw && zw.pv.page === page) queueZoom();
    queueTray();
    clearTimeout(spellTimer);
    spellTimer = setTimeout(() => {
      if (!destroyed && prefs.spellcheck !== false) {
        if (hwOn()) queuePages([page.id], 1);
        updateSpellMarks();
      }
    }, 900);
  }

  // Saving copies whole pages on the main thread. Done while the pen is moving it makes the ink stutter, so a
  // save that falls due mid-stroke waits for the pen to lift (endAction runs it), or 4 s of non-stop drawing.
  let saveWait = 0;
  function saveSoon(ms) {
    clearTimeout(saveT);
    saveT = setTimeout(saveNow, ms);
  }
  function saveNow() {
    clearTimeout(saveT);
    if (action && !destroyed) {
      if (!saveWait) saveWait = Date.now();
      if (Date.now() - saveWait < 4000) { saveT = setTimeout(saveNow, 1000); return; }
    }
    saveWait = 0;
    flush().catch(saveFailed);
  }

  let failToastT = 0;
  function saveFailed(e) {
    console.error(e);
    if (Date.now() - failToastT < 20000) return; // the save is retried every few seconds; say so only now and then
    failToastT = Date.now();
    toast(e && e.name === 'QuotaExceededError'
      ? 'Could not save: this device\'s storage is full. Free some space; your writing is kept while this page stays open.'
      : 'Could not save just now. Trying again; keep this page open.', 4500);
  }

  async function flush() {
    clearTimeout(saveT);
    saveWait = 0;
    if (!dirtyPages.size && !docDirty && !docTouch) return;
    const ps = [...dirtyPages];
    dirtyPages.clear();
    // The notebook record itself is only rewritten when it changed (or once per session, to mark it as recently edited).
    const editDoc = docDirty, writeDoc = !docGone && (docDirty || docTouch || !touched);
    docDirty = docTouch = false;
    touched = true;
    try {
      await db.putMany('pages', ps);
      if (writeDoc) {
        if (editDoc) { doc.modified = Date.now(); delete doc.rd; } else touchDoc(doc);
        await db.put('docs', doc);
      }
    } catch (e) {
      // Nothing is dropped: the same pages are saved again in a few seconds, for as long as it takes.
      for (const p of ps) if (pages.includes(p)) dirtyPages.add(p);
      if (editDoc) docDirty = true; else if (writeDoc) docTouch = true;
      if (!destroyed) saveSoon(3000);
      throw e;
    }
    for (const p of ps) snapshot(p).catch(e => console.warn('Page history not saved', e));
    verRecord(ps);
  }

  // ------------------------------------------------------------------ page history (kept on this device only)
  const histKey = id => 'hist:' + id;
  const sameList = (a, b) => a.length === b.length && a.every((it, i) => it.id === b[i].id && (it.m || 0) === (b[i].m || 0));

  async function snapshot(page, force) {
    if (page.deleted || page.trashed) return;
    const now = Date.now(), last = histLast.get(page.id);
    let add = null;
    if (force) add = { t: now, items: page.items.slice() };
    else if (last === undefined) { // first save this session: keep how the page looked when it was opened
      const o = histOrig.get(page.id);
      histLast.set(page.id, now);
      if (o && o.items.length) add = { t: o.t || now, items: o.items };
    } else if (now - last >= HIST_GAP) {
      histLast.set(page.id, now);
      add = { t: now, items: page.items.slice() };
    }
    if (!add) return;
    let arr = (await db.getMeta(histKey(page.id))) || [];
    if (arr.length && sameList(arr[arr.length - 1].items, add.items)) return;
    arr.push(add);
    arr = arr.filter(s => now - s.t < HIST_DAYS * 864e5).slice(-HIST_MAX);
    await db.setMeta(histKey(page.id), arr);
  }

  async function historyDialog() {
    const pv = currentPv(), pg = pv.page;
    const arr = ((await db.getMeta(histKey(pg.id))) || []).filter(s => !sameList(s.items, pg.items)).reverse();
    if (!arr.length) { toast('No earlier versions of this page yet. They are saved every few minutes while you write.', 3500); return; }
    const m = modal({
      title: `Page ${pvs.indexOf(pv) + 1}: earlier versions`, wide: true,
      body: h('div', { class: 'hist' },
        h('p', { class: 'modal-text small' }, `Kept on this device for ${HIST_DAYS} days. Restoring can be undone.`),
        arr.map(s => {
          const c = h('canvas', { class: 'hist-c zoomable', title: 'Tap to see it large', onclick: () => bigPreview({ ...pg, items: s.items }, fmtWhen(s.t)) });
          R.renderPageTo({ ...pg, items: s.items }, c, 180).catch(() => {});
          return h('div', { class: 'hist-row' }, c,
            h('div', { class: 'hist-meta' },
              h('b', null, fmtWhen(s.t)),
              h('span', null, `${s.items.length} item${s.items.length === 1 ? '' : 's'}`),
              h('button', { class: 'btn sm', type: 'button', onclick: () => { m.close(); restoreVersion(pv, s); } }, 'Restore this version')));
        }))
    });
  }

  // An old version of a page, large enough to read. Tap the picture to magnify it further and scroll around.
  function bigPreview(rec, title) {
    const c = h('canvas', { class: 'big-c', title: 'Tap to magnify' });
    const box = h('div', { class: 'big-box' }, c);
    c.onclick = e => {
      const r = c.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      const on = c.classList.toggle('x2');
      if (on) requestAnimationFrame(() => { box.scrollLeft = c.offsetWidth * fx - box.clientWidth / 2; box.scrollTop = c.offsetHeight * fy - box.clientHeight / 2; });
    };
    R.renderPageTo(rec, c, Math.min(2000, rec.w * 3)).catch(() => {});
    const m = modal({ title, wide: true, body: box, actions: [{ label: 'Close', primary: true }] });
    m.el.classList.add('xl');
  }

  async function restoreVersion(pv, s) {
    commitText();
    clearSel();
    const pg = pv.page, old = pg.items.slice();
    await snapshot(pg, true); // the version being replaced can itself be brought back later
    const nu = s.items.map(it => ({ ...it }));
    removeItems(pg, old);
    addItems(pg, nu);
    pushUndo({ pageId: pg.id, remove: old, add: nu });
    queueInk(pv);
    dirty(pg);
    toast('Earlier version restored. Undo puts it back.');
  }

  // ------------------------------------------------------------------ live changes from other devices
  function onRemote({ kind, rec }) {
    if (destroyed) return;
    if (kind === 'p' && rec.docId === doc.id) absorbPage(rec);
    else if (kind === 'd' && rec.id === doc.id) absorbDoc(rec);
    else if (kind === 'a') {
      for (const pv of pvs) {
        const pg = pv.page;
        if (pv.rs && ((pg.pdf && pg.pdf.a === rec.id) || pg.items.some(it => it.t === 'im' && it.a === rec.id))) renderPv(pv, true);
      }
    }
  }

  function absorbPage(rec) {
    const i = pages.findIndex(p => p.id === rec.id);
    if (i < 0) { // a page added on another device (or brought back from the bin)
      if (rec.deleted || rec.trashed) return;
      if (gonePages.has(rec.id) && !doc.pages.includes(rec.id)) return;
      gonePages.delete(rec.id);
      pages.push({ ...rec, items: rec.items || [], dels: rec.dels || {} });
      orderPages();
      remoteRebuild();
      return;
    }
    const P = pages[i];
    if (rec.deleted || rec.trashed) {
      gonePages.add(rec.id);
      if (pages.length > 1) { pages.splice(i, 1); dirtyPages.delete(P); remoteRebuild(); }
      return;
    }
    const m = mergePage(P, rec);
    if (m === P) { // we already have everything in it; make sure our copy is what is stored
      if (P.modified !== rec.modified) { dirtyPages.add(P); saveSoon(300); }
      return;
    }
    if (sel && sel.pv.page === P) clearSel();
    verRecord([P]); // writing arriving from another device also counts as a change in this session
    const restyle =P.template !== m.template || P.paper !== m.paper || JSON.stringify([P.bg || null, P.pdf || null]) !== JSON.stringify([m.bg || null, m.pdf || null]);
    const resize = P.w !== m.w || P.h !== m.h;
    P.items = m.items;
    P.dels = m.dels;
    P.template = m.template;
    P.paper = m.paper;
    P.bg = m.bg || null;
    if (JSON.stringify(P.pm || null) !== JSON.stringify(m.pm || null)) { if (m.pm) P.pm = m.pm; else delete P.pm; }
    if ((P.sec || '') !== (m.sec || '')) { if (m.sec) P.sec = m.sec; else delete P.sec; if (panelOpen) setTimeout(() => fillPanel()); }
    P.pdf = m.pdf || null;
    if (m.tpl) P.tpl = m.tpl; else delete P.tpl;
    P.w = m.w;
    P.h = m.h;
    if (resize) { if (m === rec) P.modified = rec.modified; else dirty(P); remoteRebuild(); return; }
    const marks = !P.bm !== !m.bm || (P.title || '') !== (m.title || '');
    P.bm = m.bm;
    P.title = m.title;
    if (marks) { updateIndicator(); if (panelOpen) fillPanel(); }
    if (m === rec) P.modified = rec.modified; else dirty(P); // a true merge of both sides gets saved and sent back
    const pv = pvs.find(v => v.page === P);
    if (pv) {
      if (restyle) { stylePv(pv); if (pv.rs) renderPv(pv, true); } else queueInk(pv);
    }
    if (panelOpen) refreshThumb(P);
  }

  function absorbDoc(rec) {
    const m = mergeDoc(doc, rec, gonePages);
    if (m === doc) return;
    if (m.deleted || m.trashed) { docGone = true; toast('This notebook was moved to the bin on another device.'); exit(); return; }
    const before = pages.map(p => p.id).join();
    Object.assign(doc, m);
    titleBtn.textContent = doc.title;
    if (m !== rec) { docTouch = true; saveSoon(300); }
    orderPages();
    if (pages.map(p => p.id).join() !== before) remoteRebuild();
    queueTray(); // cards may have come from another device
  }

  // Put pages in the notebook's order; pages it does not list yet stay at the end.
  function orderPages() {
    const pos = new Map(doc.pages.map((id, i) => [id, i]));
    const at = p => (pos.has(p.id) ? pos.get(p.id) : 1e9);
    const sorted = [...pages].sort((a, b) => at(a) - at(b));
    pages.splice(0, pages.length, ...sorted);
  }

  // Rebuild the page stack without moving what the reader is looking at.
  function remoteRebuild() {
    if (action) { pendingRebuild = true; return; }
    pendingRebuild = false;
    commitText();
    clearSel();
    const cur = currentPv();
    const off = cur ? (hz ? tx + cur.x * scale : ty + cur.y * scale) : 0;
    rebuild();
    const now = cur ? pvs.find(v => v.page === cur.page) : null;
    if (now) { if (hz) tx = off - now.x * scale; else ty = off - now.y * scale; }
    applyView();
    if (panelOpen) buildPanel();
  }

  function pushUndo(op) {
    undoStack.push(op);
    if (undoStack.length > 300) undoStack.shift();
    redoStack.length = 0;
    updateUndoUi();
  }

  function applyOp(op, inverse) {
    const pv = pvs.find(v => v.page.id === op.pageId);
    if (!pv) return;
    commitText();
    clearSel();
    removeItems(pv.page, inverse ? op.add : op.remove);
    addItems(pv.page, inverse ? op.remove : op.add);
    queueInk(pv);
    dirty(pv.page);
    if (!inRange(pv, 0)) scrollToPage(pvs.indexOf(pv));
  }

  function undo() {
    commitText(); // a text box being typed in is closed first: its text becomes the change undone (Redo kept)
    const op = undoStack.pop();
    if (!op) return;
    redoStack.push(op);
    applyOp(op, true);
    updateUndoUi();
  }

  function redo() {
    commitText();
    const op = redoStack.pop();
    if (!op) return;
    undoStack.push(op);
    applyOp(op, false);
    updateUndoUi();
  }

  function updateUndoUi() {
    undoBtn.disabled = undoBtn2.disabled = !undoStack.length;
    redoBtn.disabled = redoBtn2.disabled = !redoStack.length;
  }

  // ------------------------------------------------------------------ pointer input
  let holdTimer = null;
  let holdPos = null;
  let holdFired = false;
  let holdGen = 0;
  let lastPenEraseT = 0;

  function startPointerHold(e) {
    clearPointerHold();
    if (e.button !== 0 || (e.buttons & 34)) return; // the pen's barrel button and eraser end erase, they never open the menu
    holdPos = { x: e.clientX, y: e.clientY, id: e.pointerId, slack: e.pointerType === 'touch' ? 12 : 8 };
    holdTimer = setTimeout(() => {
      if (holdPos) {
        const { x, y, id } = holdPos;
        holdPos = null;
        holdFired = true;
        if (action && !action.far) cancelAction();
        holdAt(x, y, id);
      }
    }, 550);
  }

  function checkPointerHoldMove(e) {
    if (holdPos && Math.hypot(e.clientX - holdPos.x, e.clientY - holdPos.y) > holdPos.slack) { // a finger shakes more than a pen
      clearPointerHold();
    }
  }

  function clearPointerHold() {
    clearTimeout(holdTimer);
    holdTimer = null;
    holdPos = null;
  }

  // vB50 (owner: "after long time while scrolling it keeps zooming in and out"): the device sometimes never says that a
  // finger lifted. That finger stayed in ptrs for good, so every one-finger scroll after it was taken for a pinch.
  // Forgets every remembered finger except `keep`, with the gesture it was part of. true = there was one.
  function dropLostFingers(keep = null) {
    const lost = [...ptrs.values()].filter(q => q.type === 'touch' && q.id !== keep);
    if (!lost.length) return false;
    for (const q of lost) ptrs.delete(q.id);
    const gone = id => lost.some(q => q.id === id);
    clearPointerHold();
    multiTap = null;
    if (tsDrag && gone(tsDrag.pid)) endTextDrag();
    if (action && gone(action.pid)) cancelAction();
    if (pan && gone(pan.pid)) { pan = null; pullHint.hidden = true; }
    if (pinch && (gone(pinch.a) || gone(pinch.b))) { pinch = null; zooming = false; applyView(); }
    return true;
  }

  // The browser's own list of fingers on the screen: only one, so any other remembered finger is a lost one.
  // (Comes just after pointerdown; for a browser that does not mark the new finger as the first one.)
  function onTouchStart(e) {
    if (!e.touches || e.touches.length !== 1) return;
    const p = [...ptrs.values()].pop();
    if (!p || p.type !== 'touch' || !dropLostFingers(p.id)) return;
    if (!p.ignored && !action && !pan) startPan(p);
  }

  function onDown(e) {
    if (e.pointerType === 'mouse' && e.button === 2) { holdFired = false; return; } // or a right click after a hold opens nothing (vB53)
    if (e.pointerType === 'touch' && e.isPrimary) dropLostFingers(); // the first finger down: no other is on the screen
    holdGen++;
    holdFired = false;
    measure();
    pullHint.hidden = true;
    if (textEd || boxEd) { commitText(); return; } // this press just closes the text box
    // With words selected, a pen or mouse press only clears them (no dot); a finger still scrolls, and a finger
    // tap clears them when it lifts.
    let tselTap = false;
    if (tsel) {
      if (e.pointerType !== 'touch' || fingerDraws()) { clearTextSel(); return; }
      tselTap = true;
    }
    startPointerHold(e);
    try { vp.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    const p = { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, ignored: false, tselTap };
    ptrs.set(e.pointerId, p);
    stopInertia();
    penHoverCur.hidden = true;

    if (pencilOnly() && e.pointerType === 'touch') {
      p.ignored = false;
      if ((action && action.ptype === 'pen') || performance.now() - lastPenT < PALM_MS) { // the resting hand while writing
        p.ignored = true;
        clearPointerHold();
        if (dbg) dbgEv(e, 'palm');
        return;
      }
      const ts = [...ptrs.values()].filter(q => q.type === 'touch' && !q.ignored);
      if (ts.length >= 2) {
        clearPointerHold();
        if (action) cancelAction();
        pan = null;
        if (!pinch) {
          startPinch(ts[0], ts[1]);
          if (ts.length === 2) multiTap = { t0: performance.now(), n: 2, moved: false, scale, tx, ty };
        }
        if (multiTap) multiTap.n = Math.max(multiTap.n, ts.length);
      } else {
        startPan(p);
      }
      return;
    }

    if (readOnly && e.pointerType !== 'touch') { // reading, not writing: the pen and the mouse just move the page
      if (e.pointerType === 'pen') lastPenT = performance.now();
      if (action) cancelAction();
      startPan(p);
      return;
    }
    if (e.pointerType === 'pen') {
      lastPenT = performance.now();
      if (!penSeen) { penSeen = true; prefs.penSeen = true; savePrefs(); }
      for (const q of ptrs.values()) if (q.type === 'touch') q.ignored = true; // resting palm
      // A stroke whose pen-up never arrived is kept, not thrown away.
      if (action && action.ptype === 'pen' && (action.tool === 'pen' || action.tool === 'hl')) {
        if (action.pid !== e.pointerId) ptrs.delete(action.pid);
        endAction(null);
      } else if (action) cancelAction();
      pan = null;
      if (pinch) { pinch = null; zooming = false; applyView(); }
      multiTap = null;
      const erasing = e.button === 5 || (e.buttons & 32) || e.button === 2 || (e.buttons & 2);
      if (erasing) lastPenEraseT = performance.now();
      if (dbg) dbgEv(e, erasing ? 'erase' : 'draw');
      startAction(e, erasing ? 'eraser' : null);
      return;
    }
    if (e.pointerType === 'mouse') {
      if (dbg) dbgEv(e, 'mouse');
      if (e.button === 1) startPan(p);
      else if (e.button === 0) startAction(e);
      return;
    }
    // touch: anything that lands while the stylus is writing or hovering is the resting hand
    if ((action && action.ptype === 'pen') || performance.now() - lastPenT < PALM_MS) {
      p.ignored = true;
      clearPointerHold(); // a resting hand does not open the hold menu
      if (dbg) dbgEv(e, 'palm');
      return;
    }
    const ts = [...ptrs.values()].filter(q => q.type === 'touch' && !q.ignored);
    if (dbg) dbgEv(e, ts.length >= 2 ? 'fingers ' + ts.length : fingerDraws() ? 'draw' : 'scroll');
    if (ts.length >= 2) {
      clearPointerHold(); // two fingers are a pinch or a tap, not a hold
      if (action) cancelAction();
      pan = null;
      if (!pinch) {
        startPinch(ts[0], ts[1]);
        if (ts.length === 2) multiTap = { t0: performance.now(), n: 2, moved: false, scale, tx, ty };
      }
      if (multiTap) multiTap.n = Math.max(multiTap.n, ts.length);
    } else if (fingerDraws() || touchOnSel(e) || oneShot) startAction(e);
    else startPan(p);
  }

  function onMove(e) {
    checkPointerHoldMove(e);
    if (tsDrag && tsDrag.pid === e.pointerId) { dragTextSel(e.clientX, e.clientY); return; } // still down after the hold: select on
    if (e.pointerType === 'pen') lastPenT = performance.now();
    if (dbg) dbgEv(e);
    const p = ptrs.get(e.pointerId);
    if (!p) { hover(e); return; }
    p.x = e.clientX;
    p.y = e.clientY;
    if (p.ignored) return;
    if (multiTap && p.type === 'touch' && Math.hypot(p.x - p.x0, p.y - p.y0) > 14) multiTap.moved = true;
    if (action && action.pid === e.pointerId) {
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
      if (evs && evs.length > 1) for (const ev of evs) actionMove(ev); else actionMove(e);
    } else if (pinch && (pinch.a === e.pointerId || pinch.b === e.pointerId)) movePinch();
    else if (pan && pan.pid === e.pointerId) movePan(e);
  }

  function onUp(e) {
    clearPointerHold();
    if (e.pointerType === 'pen') lastPenT = performance.now();
    if (dbg) dbgEv(e);
    const p = ptrs.get(e.pointerId);
    if (tsDrag && tsDrag.pid === e.pointerId) { ptrs.delete(e.pointerId); endTextDrag(); return; }
    if (!p) return;
    ptrs.delete(e.pointerId);
    if (p.tselTap && tsel && Math.hypot(p.x - p.x0, p.y - p.y0) < 10) clearTextSel();
    if (action && action.pid === e.pointerId) {
      if (action.ptype === 'pen' && action.tool === 'eraser') lastPenEraseT = performance.now();
      if (e.type !== 'pointercancel') endAction(e);
      // A cancelled pen or mouse stroke is still what was written, so it is kept; a cancelled finger stroke is not.
      else if (action.ptype !== 'touch' && (action.tool === 'pen' || action.tool === 'hl')) endAction(null);
      else cancelAction();
    } else if (pinch && (pinch.a === e.pointerId || pinch.b === e.pointerId)) {
      pinch = null;
      zooming = false;
      applyView();
      const rest = [...ptrs.values()].find(q => q.type === 'touch' && !q.ignored);
      if (rest) { startPan(rest); pan.moved = 99; }
    } else if (pan && pan.pid === e.pointerId) endPan(p, e);
    if (multiTap && ![...ptrs.values()].some(q => q.type === 'touch' && !q.ignored)) {
      const m = multiTap;
      multiTap = null;
      pan = null;
      if (!m.moved && e.type !== 'pointercancel' && performance.now() - m.t0 < 350) {
        // Two-finger tap = undo, three-finger tap = redo. Put back any slight zoom the tap caused.
        scale = m.scale; tx = m.tx; ty = m.ty;
        applyView();
        const can = m.n === 2 ? undoStack.length : redoStack.length;
        if (m.n === 2) undo(); else redo();
        toast(can ? (m.n === 2 ? 'Undo' : 'Redo') : (m.n === 2 ? 'Nothing to undo' : 'Nothing to redo'), 900);
      }
    }
  }

  function hover(e) {
    if (prefs.tool === 'eraser' && e.pointerType !== 'touch') {
      showEraserCur(e.clientX, e.clientY);
      penHoverCur.hidden = true;
    } else {
      eraserCur.hidden = true;
      if (prefs.penHoverPreview !== false && (prefs.tool === 'pen' || prefs.tool === 'hl') && e.pointerType !== 'touch') {
        showPenHoverCur(e);
      } else {
        penHoverCur.hidden = true;
      }
    }
    if (prefs.tool === 'lasso' && sel) {
      const [x, y] = toPage(sel.pv, e.clientX, e.clientY);
      const hit = selHit(sel.pv, x, y);
      vp.style.cursor = hit === 'rotate' ? 'grab' : hit === 'scale' ? 'nwse-resize' : hit === 'move' ? 'move' : '';
    } else if (prefs.tool !== 'eraser') {
      vp.style.cursor = '';
    }
    if (e.pointerType !== 'touch' && (prefs.tool === 'pen' || prefs.tool === 'hl' || prefs.tool === 'eraser' || prefs.tool === 'laser')) {
      pingCursor(e.clientX, e.clientY);
    }
  }

  function showPenHoverCur(e) {
    if (action || textEd || boxEd || prefs.penHoverPreview === false) { penHoverCur.hidden = true; return; }
    const curTool = prefs.tool;
    if (curTool !== 'pen' && curTool !== 'hl') { penHoverCur.hidden = true; return; }
    const baseSize = curTool === 'hl' ? prefs.hl.size : prefs.pen.size;
    let d = Math.max(3.5, baseSize * scale);
    const color = curTool === 'hl' ? prefs.hl.color : prefs.pen.color;
    const style = prefs.pen.style || 'fountain';
    const twist = getTwist(e) ?? 45;
    const alt = getAltitude(e);

    penHoverCur.style.left = (e.clientX - vpRect.left) + 'px';
    penHoverCur.style.top = (e.clientY - vpRect.top) + 'px';
    penHoverCur.style.backgroundColor = color;

    if (curTool === 'pen' && style === 'calligraphy') {
      penHoverCur.classList.add('nib');
      penHoverCur.style.width = Math.max(4, d * 1.5) + 'px';
      penHoverCur.style.height = Math.max(2, d * 0.35) + 'px';
      penHoverCur.style.transform = `translate(-50%, -50%) rotate(${twist}deg)`;
      penHoverCur.style.opacity = '0.75';
    } else if (curTool === 'pen' && style === 'pencil' && alt < 0.65) {
      const shade = clamp(1 + (0.65 - alt) * 3, 1, 3);
      penHoverCur.classList.add('nib');
      penHoverCur.style.width = (d * shade) + 'px';
      penHoverCur.style.height = (d * shade * 0.6) + 'px';
      penHoverCur.style.transform = `translate(-50%, -50%) rotate(${twist}deg)`;
      penHoverCur.style.opacity = '0.5';
    } else if (curTool === 'hl') {
      penHoverCur.classList.add('nib');
      penHoverCur.style.width = Math.max(6, d * 1.2) + 'px';
      penHoverCur.style.height = Math.max(3, d * 0.5) + 'px';
      penHoverCur.style.transform = `translate(-50%, -50%) rotate(${twist}deg)`;
      penHoverCur.style.opacity = '0.45';
    } else {
      penHoverCur.classList.remove('nib');
      penHoverCur.style.width = d + 'px';
      penHoverCur.style.height = d + 'px';
      penHoverCur.style.transform = 'translate(-50%, -50%)';
      penHoverCur.style.opacity = '0.75';
    }
    penHoverCur.hidden = false;
  }

  function showEraserCur(cx, cy) {
    const d = prefs.eraser.size * scale;
    Object.assign(eraserCur.style, {
      width: d + 'px', height: d + 'px',
      left: (cx - vpRect.left - d / 2) + 'px', top: (cy - vpRect.top - d / 2) + 'px'
    });
    eraserCur.hidden = false;
  }

  function onWheel(e) {
    e.preventDefault(); // (no measure() here: the resize observer keeps vpRect current, and measuring forces a layout per wheel tick)
    if (inertiaRaf) { cancelAnimationFrame(inertiaRaf); inertiaRaf = 0; fling = null; }
    if (e.ctrlKey || e.metaKey) { stopInertia(); zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01)); return; }
    const k = e.deltaMode === 1 ? 32 : 1;
    // A mouse wheel (big, whole steps) glides and goes a little further per step; a touchpad (many small steps)
    // already moves smoothly, so it is followed directly.
    const notch = e.deltaMode === 1 || Math.max(Math.abs(e.deltaX), Math.abs(e.deltaY)) >= 50;
    if (notch && !(hz && !e.shiftKey && currentPv() && currentPv().page.w * scale <= vpRect.width + 2)) {
      const f = k * 1.3;
      if (hz) { if (e.shiftKey) glideBy(0, -e.deltaY * f); else glideBy(-(e.deltaX + e.deltaY) * f, 0); }
      else if (e.shiftKey && !e.deltaX) glideBy(-e.deltaY * f, 0);
      else glideBy(-e.deltaX * f, -e.deltaY * f);
      return;
    }
    if (glide) { cancelAnimationFrame(glide.raf); glide = null; }
    if (hz) {
      const cur = currentPv();
      if (!e.shiftKey && cur && cur.page.w * scale <= vpRect.width + 2) {
        // A whole page fits: the wheel turns pages instead of sliding them part of the way.
        const now = performance.now();
        wheelAcc += (e.deltaX + e.deltaY) * k;
        clearTimeout(wheelT);
        wheelT = setTimeout(() => { wheelAcc = 0; }, 220);
        if (now > wheelLock && Math.abs(wheelAcc) > 30) { goPage(wheelAcc > 0 ? 1 : -1); wheelLock = now + 380; wheelAcc = 0; }
        return;
      }
      if (e.shiftKey) ty -= e.deltaY * k; else { tx -= (e.deltaX + e.deltaY) * k; }
    } else if (e.shiftKey && !e.deltaX) tx -= e.deltaY * k;
    else { tx -= e.deltaX * k; ty -= e.deltaY * k; }
    applyView();
  }

  // --- pan / pinch
  function stopInertia() {
    if (fling) { flingCut = { vx: fling.vx, vy: fling.vy, t: performance.now() }; fling = null; }
    if (inertiaRaf) { cancelAnimationFrame(inertiaRaf); inertiaRaf = 0; }
    if (glide) { cancelAnimationFrame(glide.raf); glide = null; }
  }

  // A mouse wheel moves in big steps; each step glides over a few frames instead of jumping.
  let glide = null; // {x, y: where the view is heading, raf}
  function glideBy(dx, dy) {
    if (!glide) glide = { x: tx, y: ty, raf: 0 };
    glide.x += dx;
    glide.y += dy;
    if (!glide.raf) glide.raf = requestAnimationFrame(glideStep);
  }
  function glideStep() {
    const g = glide;
    if (!g || destroyed) return;
    g.raf = 0;
    const wx = tx + (g.x - tx) * 0.3, wy = ty + (g.y - ty) * 0.3;
    tx = wx; ty = wy;
    applyView();
    if (tx !== wx) g.x = tx; // reached an end: stop heading past it
    if (ty !== wy) g.y = ty;
    if (Math.abs(g.x - tx) < 0.5 && Math.abs(g.y - ty) < 0.5) { glide = null; return; }
    g.raf = requestAnimationFrame(glideStep);
  }

  function startPan(p) {
    const t = performance.now();
    // A touch that lands while the page is still gliding only stops it: lifting it is not a tap.
    const caught = !!flingCut && t - flingCut.t < 40 && Math.hypot(flingCut.vx, flingCut.vy) > 0.1;
    pan = { pid: p.id, x: p.x, y: p.y, t, t0: t, moved: caught ? 99 : 0, pull: 0, i0: hz ? pvs.indexOf(currentPv()) : null,
      hist: [{ t, x: p.x, y: p.y }], caught: caught ? flingCut : null };
  }

  // How fast the finger was moving as it lifted (px/ms): from where it was 0.08 s before, not from the last tiny step
  // (the last steps of a lifting finger are short, and reading only those stopped fast flicks dead).
  function panSpeed(pn, t, x, y) {
    const h = pn.hist;
    let i = h.length - 1;
    while (i > 0 && t - h[i - 1].t <= 80) i--;
    if (t - h[i].t < 10 && i > 0 && t - h[i - 1].t <= 200) i--; // too short a stretch to judge: one step further back
    const a = h[i], dt = t - a.t;
    if (dt < 10 || dt > 200) return { vx: 0, vy: 0 }; // the finger had stopped before it lifted: no glide
    return { vx: (x - a.x) / dt, vy: (y - a.y) / dt };
  }

  function movePan(e) {
    const t = performance.now();
    const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
    pan.hist.push({ t, x: e.clientX, y: e.clientY });
    if (pan.hist.length > 40) pan.hist.splice(0, pan.hist.length - 40);
    pan.x = e.clientX;
    pan.y = e.clientY;
    pan.t = t;
    pan.moved += Math.abs(dx) + Math.abs(dy);
    tx += dx;
    const wantX = tx, want = ty + dy;
    ty = want;
    applyView();
    // Dragging past the end of the last page (up, or left when side by side): keep count of how far, to offer a new page.
    const over = hz ? tx - wantX : ty - want;
    if (over > 0.5) pan.pull += over; else if ((hz ? dx : dy) > 0) pan.pull = 0;
    const showHint = pan.pull >= 14;
    if (pullHint.hidden === showHint) pullHint.hidden = !showHint;
    if (showHint) {
      const go = pan.pull >= PULL_PX, txt = go ? 'Release to add a page' : hz ? 'Pull left to add a page' : 'Pull up to add a page';
      if (pullHint.textContent !== txt) { pullHint.textContent = txt; pullHint.classList.toggle('go', go); }
    }
  }

  function endPan(p, e) {
    const pn = pan;
    pan = null;
    pullHint.hidden = true;
    if (pn.pull >= PULL_PX) { addPageAfter(pvs[pvs.length - 1]); return; }
    const now = performance.now();
    if ((p.type === 'touch' || readOnly) && pn.moved < 8 && now - pn.t0 < 350) { tapAt(e.clientX, e.clientY); return; }
    let { vx, vy } = panSpeed(pn, now, e.clientX, e.clientY);
    if (snapPage(vx, pn.i0)) return;
    if (p.type !== 'touch' && p.type !== 'pen') return;
    if (Math.hypot(vx, vy) < 0.12) return;
    // Flick again while it still glides the same way: the speeds add up, as on a phone, so a few quick flicks
    // travel through many pages.
    const c = pn.caught;
    if (c && now - pn.t0 < 600) {
      if (Math.sign(c.vy) === Math.sign(vy) && Math.abs(vy) > 0.3) vy += c.vy;
      if (Math.sign(c.vx) === Math.sign(vx) && Math.abs(vx) > 0.3) vx += c.vx;
    }
    const sp = Math.hypot(vx, vy), MAXV = 12;
    if (sp > MAXV) { vx *= MAXV / sp; vy *= MAXV / sp; }
    flingGo(vx, vy);
  }

  // The glide after a flick: slows down like a phone's scrolling (0.998 a millisecond), so a fast flick
  // runs through several pages and a gentle one only a little way.
  function flingGo(vx, vy) {
    stopInertia();
    flingCut = null;
    const f0 = fling = { vx, vy };
    let last = performance.now();
    const step = () => {
      if (fling !== f0 || destroyed) return;
      const t = performance.now(), dt = Math.min(100, t - last); // a slow frame does not slow the glide down
      last = t;
      const bx = tx, by = ty;
      tx += f0.vx * dt;
      ty += f0.vy * dt;
      applyView();
      const k = Math.pow(0.998, dt);
      f0.vx *= k;
      f0.vy *= k;
      if (tx === bx) f0.vx = 0; // reached an end on that side
      if (ty === by) f0.vy = 0;
      if (Math.hypot(f0.vx, f0.vy) < 0.015) { inertiaRaf = 0; fling = null; return; }
      inertiaRaf = requestAnimationFrame(step);
    };
    inertiaRaf = requestAnimationFrame(step);
  }

  function startPinch(a, b) {
    pinch = {
      a: a.id, b: b.id,
      d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
      mx0: (a.x + b.x) / 2 - vpRect.left, my0: (a.y + b.y) / 2 - vpRect.top,
      tx0: tx, ty0: ty, s0: scale
    };
    zooming = true;
  }

  function movePinch() {
    const a = ptrs.get(pinch.a), b = ptrs.get(pinch.b);
    if (!a || !b) return;
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const mx = (a.x + b.x) / 2 - vpRect.left, my = (a.y + b.y) / 2 - vpRect.top;
    scale = clamp(pinch.s0 * d / pinch.d0, MIN_S, maxScale());
    const k = scale / pinch.s0;
    tx = mx - (pinch.mx0 - pinch.tx0) * k;
    ty = my - (pinch.my0 - pinch.ty0) * k;
    applyView();
  }

  // A quick finger tap while fingers are set to pan (stylus devices).
  function tapAt(cx, cy) {
    const pv = pvAt(cx, cy);
    const [x, y] = toPage(pv, cx, cy);
    if (prefs.tool === 'text' && !readOnly) textTap(pv, x, y);
    else if (prefs.tool === 'lasso' && !readOnly) {
      const it = topItemAt(pv.page, x, y);
      clearSel();
      if (it) setSel(pv, [it]);
    } else {
      if (tapThing(pv, x, y)) { lastTap = null; return; }
      // Double tap: zoom in on that spot, or back out to the full page width.
      const now = performance.now();
      if (lastTap && now - lastTap.t < 320 && Math.hypot(cx - lastTap.x, cy - lastTap.y) < 40) {
        lastTap = null;
        const fit = fitScale(pv.page);
        zoomAt(cx, cy, Math.abs(scale - fit) / fit > 0.15 ? fit / scale : 2);
      } else lastTap = { t: now, x: cx, y: cy };
    }
  }

  function selHit(pv, x, y) {
    if (!sel || sel.pv !== pv) return null;
    const b = sel.b, hs = 22 / scale;
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const ang = sel.ang || 0;
    let lx = x - (sel.dx || 0), ly = y - (sel.dy || 0);
    if (ang) {
      const cos = Math.cos(-ang), sin = Math.sin(-ang);
      const rx = lx - cx, ry = ly - cy;
      lx = cx + (rx * cos - ry * sin);
      ly = cy + (rx * sin + ry * cos);
    }
    if (Math.hypot(lx - cx, ly - (b.y - 20 / scale)) < hs) return 'rotate';
    const bw = b.w * (sel.k || 1), bh = b.h * (sel.k || 1);
    if (Math.abs(lx - (b.x + bw)) < hs && Math.abs(ly - (b.y + bh)) < hs) return 'scale';
    if (lx >= b.x && lx <= b.x + bw && ly >= b.y && ly <= b.y + bh) return 'move';
    return null;
  }

  function touchOnSel(e) {
    if (!sel || prefs.tool !== 'lasso') return false;
    const [x, y] = toPage(sel.pv, e.clientX, e.clientY);
    return !!selHit(sel.pv, x, y);
  }

  // ------------------------------------------------------------------ tool actions
  // map is given when the press is in the zoom window: it turns screen positions there into page positions.
  function startAction(e, forceTool, map) {
    // oneShot: the next drag marks out an excerpt.
    const tool = (!map && oneShot) || forceTool || prefs.tool;
    const pv = map ? zw.pv : (tool === 'lasso' && sel && touchOnSelPoint(e)) ? sel.pv : pvAt(e.clientX, e.clientY);
    const [x, y] = map ? map(e.clientX, e.clientY) : toPage(pv, e.clientX, e.clientY);
    if (tool !== 'lasso' && sel) clearSel();
    action = {
      tool, pid: e.pointerId, ptype: e.pointerType, pv, x0: x, y0: y, cx0: e.clientX, cy0: e.clientY, far: false,
      map: map || null, sc: map ? zw.zs : scale, t0: performance.now() // sc = screen pixels per page unit where the pointer is
    };
    if (tool === 'pen' || tool === 'hl') beginStroke(e, x, y);
    else if (tool === 'eraser') beginErase(e, x, y);
    else if (tool === 'lasso') beginLasso(x, y);
    else if (tool === 'shape') { action.c = useLive(pv); action.x1 = x; action.y1 = y; }
    else if (tool === 'tape') { action.c = useLive(pv); live.classList.add('plain'); action.x1 = x; action.y1 = y; }
    else if (tool === 'laser') beginLaser(e);
    else if (tool === 'excerpt') { action.c = useLive(pv); live.classList.add('plain'); action.x1 = x; action.y1 = y; }
  }

  // Where the pointer is on the page being worked on.
  const apt = (a, e) => (a.map ? a.map(e.clientX, e.clientY) : toPage(a.pv, e.clientX, e.clientY));
  const ctxs = a => (a.c2 ? [a.c, a.c2] : [a.c]);
  // Show one unfinished item (a straightened line, a tidied shape, highlighter) on the live layer(s).
  function liveItem(a, item) {
    nextLive(() => { clearLive(); for (const c of ctxs(a)) R.drawItem(c, item); });
  }

  function touchOnSelPoint(e) {
    const [x, y] = toPage(sel.pv, e.clientX, e.clientY);
    return !!selHit(sel.pv, x, y);
  }

  function actionMove(e) {
    const a = action;
    if (!a.far && Math.hypot(e.clientX - a.cx0, e.clientY - a.cy0) > 4) a.far = true;
    if (a.tool === 'pen' || a.tool === 'hl') { moveStroke(e); pingCursor(e.clientX, e.clientY, a.pv); }
    else if (a.tool === 'eraser') { moveErase(e); pingCursor(e.clientX, e.clientY, a.pv); }
    else if (a.tool === 'lasso') moveLasso(e);
    else if (a.tool === 'shape') moveShape(e);
    else if (a.tool === 'tape') moveTape(e);
    else if (a.tool === 'laser') { moveLaser(e); pingCursor(e.clientX, e.clientY, a.pv); }
    else if (a.tool === 'excerpt') {
      [a.x1, a.y1] = toPage(a.pv, e.clientX, e.clientY);
      nextLive(() => {
        clearLive();
        const c = a.c;
        c.fillStyle = 'rgba(47,111,94,.14)';
        c.strokeStyle = '#2f6f5e';
        c.lineWidth = 1.6 / scale;
        c.setLineDash([6 / scale, 4 / scale]);
        c.fillRect(a.x0, a.y0, a.x1 - a.x0, a.y1 - a.y0);
        c.strokeRect(a.x0, a.y0, a.x1 - a.x0, a.y1 - a.y0);
        c.setLineDash([]);
      });
    }
  }

  function endAction(e) {
    const a = action;
    action = null;
    if (a.tool === 'pen' || a.tool === 'hl') endStroke(a, e);
    else if (a.tool === 'eraser') endErase(a, e);
    else if (a.tool === 'lasso') endLasso(a);
    else if (a.tool === 'shape') endShape(a);
    else if (a.tool === 'tape') endTape(a);
    else if (a.tool === 'laser') { a.ls.end = performance.now(); if (!a.far) tapThing(a.pv, a.x0, a.y0); }
    else if (a.tool === 'text' && !a.far) textTap(a.pv, a.x0, a.y0);
    else if (a.tool === 'excerpt') endExcerpt(a);
    if (pendingRebuild) remoteRebuild();
    if (saveWait && !action) saveNow(); // a save held back while the pen was down
  }

  // Abandon an unfinished gesture (a second finger arrived, the pen took over, the OS cancelled it).
  function cancelAction() {
    const a = action;
    action = null;
    if (!a) return;
    clearTimeout(a.holdT);
    if (dbg && (a.tool === 'pen' || a.tool === 'hl')) dbgCount('strokes discarded');
    if (a.tool === 'eraser') endErase(a, null);
    else if (a.tool === 'lasso' && a.mode !== 'draw') endLasso(a);
    else if (a.tool === 'laser') a.ls.end = performance.now();
    else clearLive();
    if (a.tool === 'tape' || a.tool === 'excerpt') live.classList.remove('plain');
    if (a.tool === 'excerpt') setOneShot(null);
    if (a.rule && ruler) rulerLabel();
    if (pendingRebuild) remoteRebuild();
    if (saveWait && !action) saveNow();
  }

  // --- pen & highlighter
  const pressureOf = e => (e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5);

  // Pen styles only change how pressure is recorded, so every device draws the result the same way:
  // ballpoint = even line, fountain = follows pressure, brush = exaggerates it, calligraphy = rotates with barrel roll, pencil = tilt shades.
  function inkPressure(a, e, dx = 0, dy = 0) {
    const p = pressureOf(e);
    if (a.style === 'ball') return 0.5;
    if (a.style === 'brush') return clamp(0.05 + p * 1.6, 0.05, 1.4);
    if (a.style === 'calligraphy') {
      const twistDeg = getTwist(e) ?? a.twist ?? 45;
      a.twist = twistDeg;
      const nibAngle = (twistDeg * Math.PI) / 180;
      let ribbon = 0.6;
      if (Math.hypot(dx, dy) > 0.4) {
        const dir = Math.atan2(dy, dx);
        const diff = dir - nibAngle;
        ribbon = Math.sqrt(Math.pow(Math.cos(diff) * 0.22, 2) + Math.pow(Math.sin(diff), 2));
      }
      return clamp(ribbon * (0.35 + 0.85 * p), 0.08, 1.35);
    }
    if (a.style === 'pencil') {
      const alt = getAltitude(e);
      a.alt = alt;
      if (alt < 0.65) {
        const shade = clamp(1 + (0.65 - alt) * 3.2, 1, 3.2);
        return clamp(p * shade * 0.9, 0.2, 1.6);
      }
      return clamp(0.2 + p * 0.7, 0.2, 1.0);
    }
    return p;
  }

  // Hold the pen still at the end of a line and it snaps straight.
  function holdCheck(a, e) {
    if (a.line || a.snap || a.rule) return;
    if (a.holdT && Math.hypot(e.clientX - a.hx, e.clientY - a.hy) < 6) return;
    a.hx = e.clientX;
    a.hy = e.clientY;
    clearTimeout(a.holdT);
    a.holdT = setTimeout(() => straighten(a), 550);
  }

  function straighten(a) {
    if (action !== a || a.line) return;
    const P = a.raw || a.pts, n = P.length / 3;
    if (n < 4) return;
    const x0 = P[0], y0 = P[1], x1 = P[P.length - 3], y1 = P[P.length - 2];
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 24 / a.sc) { if (a.tool === 'pen') snapShape(a); return; } // ends close together: perhaps a closed shape
    let dev = 0, sum = 0;
    for (let i = 0; i < P.length; i += 3) {
      dev = Math.max(dev, Math.abs((P[i] - x0) * (y1 - y0) - (P[i + 1] - y0) * (x1 - x0)) / len);
      sum += P[i + 2];
    }
    if (dev > Math.max(3 / a.sc, len * 0.09)) { // not a line: maybe a closed shape, otherwise leave the handwriting alone
      if (a.tool === 'pen') snapShape(a);
      return;
    }
    a.line = true;
    const p = Math.round(sum / n * 100) / 100;
    a.pts = [x0, y0, p, x1, y1, p];
    drawLine(a);
  }

  // A closed outline held still at the end is tidied into a circle/ellipse, rectangle, triangle or four-sided shape.
  function snapShape(a) {
    const P = a.raw || a.pts, pts = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, len = 0;
    for (let i = 0; i < P.length; i += 3) {
      const x = P[i], y = P[i + 1];
      if (i) len += Math.hypot(x - P[i - 3], y - P[i - 2]);
      pts.push([x, y]);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    const diag = Math.hypot(x1 - x0, y1 - y0), n = pts.length;
    if (diag < 30 / a.sc || len < 2.2 * diag) return;
    if (Math.hypot(pts[0][0] - pts[n - 1][0], pts[0][1] - pts[n - 1][1]) > 0.25 * diag) return; // not closed

    // Corners: simplify the outline, then drop points that sit on a nearly straight run.
    const keep = new Set([0, n - 1]);
    const rdp = (i, j) => {
      let worst = 0, at = -1;
      for (let k = i + 1; k < j; k++) {
        const d = distSeg(pts[k][0], pts[k][1], pts[i][0], pts[i][1], pts[j][0], pts[j][1]);
        if (d > worst) { worst = d; at = k; }
      }
      if (worst > diag * 0.07) { keep.add(at); rdp(i, at); rdp(at, j); }
    };
    rdp(0, n - 1);
    let v = [...keep].sort((p, q) => p - q).map(i => pts[i]);
    v.pop(); // the end meets the start
    const turn = (p, q, r) => {
      const a1 = Math.atan2(p[1] - q[1], p[0] - q[0]), a2 = Math.atan2(r[1] - q[1], r[0] - q[0]);
      let d = Math.abs(a1 - a2);
      if (d > Math.PI) d = 2 * Math.PI - d;
      return d; // interior angle at q
    };
    for (let pass = 0; pass < 2 && v.length > 3; pass++) {
      v = v.filter((q, i) => turn(v[(i + v.length - 1) % v.length], q, v[(i + 1) % v.length]) < 2.6 || v.length <= 3);
    }

    let item = null;
    const r2 = x => Math.round(x * 100) / 100;
    if (v.length === 3 || v.length === 4) {
      const square = v.length === 4 && v.every((q, i) => {
        const r = v[(i + 1) % 4], ang = Math.abs(Math.atan2(r[1] - q[1], r[0] - q[0])) % (Math.PI / 2);
        return Math.min(ang, Math.PI / 2 - ang) < 0.32;
      });
      if (square) item = { t: 'sh', k: 'rect', x1: r2(x0), y1: r2(y0), x2: r2(x1), y2: r2(y1), c: a.color, w: a.size };
      else {
        const p = [];
        v.forEach((q, i) => {
          const r = v[(i + 1) % v.length], steps = Math.max(2, Math.ceil(Math.hypot(r[0] - q[0], r[1] - q[1]) / 2));
          for (let s = 0; s < steps; s++) p.push(r2(q[0] + (r[0] - q[0]) * s / steps), r2(q[1] + (r[1] - q[1]) * s / steps), 0.5);
        });
        p.push(r2(v[0][0]), r2(v[0][1]), 0.5);
        item = { t: 's', tool: 'pen', c: a.color, w: a.size, p };
      }
    } else {
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      let rx = (x1 - x0) / 2, ry = (y1 - y0) / 2, dev = 0;
      if (rx < 4 || ry < 4) return;
      for (const [x, y] of pts) dev += Math.abs(Math.hypot((x - cx) / rx, (y - cy) / ry) - 1);
      if (dev / n > 0.16) return;
      if (Math.abs(rx - ry) / Math.max(rx, ry) < 0.14) rx = ry = (rx + ry) / 2; // nearly round: make it a true circle
      item = { t: 'sh', k: 'ellipse', x1: r2(cx - rx), y1: r2(cy - ry), x2: r2(cx + rx), y2: r2(cy + ry), c: a.color, w: a.size };
    }
    a.snap = item;
    liveItem(a, item);
  }

  function drawLine(a) {
    liveItem(a, { t: 's', tool: a.tool, c: a.color, w: a.size, p: a.pts, st: a.style === 'pencil' ? 'pencil' : undefined });
  }

  // A zigzag drawn over existing ink erases it instead of adding more ink. Returns the items to erase, or null.
  function scribbleTargets(a) {
    const P = a.raw || a.pts, n = P.length / 3;
    if (n < 14) return null; // A real scribble has many points sampled along multiple zigzags

    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, len = 0;
    for (let i = 0; i < P.length; i += 3) {
      x0 = Math.min(x0, P[i]); x1 = Math.max(x1, P[i]); y0 = Math.min(y0, P[i + 1]); y1 = Math.max(y1, P[i + 1]);
      if (i) len += Math.hypot(P[i] - P[i - 3], P[i + 1] - P[i - 2]);
    }
    const bw = x1 - x0, bh = y1 - y0;
    if (bw < 6 && bh < 6) return null;
    if (len < 2.8 * (bw + bh)) return null;

    // Extract turning points along an axis
    const getExtrema = (o, span) => {
      const hyst = Math.max(4, span * 0.22);
      let dir = 0, ext = P[o], extIdx = 0;
      const extrema = [];
      for (let i = 3; i < P.length; i += 3) {
        const v = P[i + o];
        if (dir >= 0 && v > ext) {
          ext = v; extIdx = i;
          if (!dir && v - P[o] > hyst) dir = 1;
        } else if (dir <= 0 && v < ext) {
          ext = v; extIdx = i;
          if (!dir && P[o] - v > hyst) dir = -1;
        } else if (dir && Math.abs(v - ext) > hyst) {
          extrema.push({ idx: extIdx, val: ext, x: P[extIdx], y: P[extIdx + 1] });
          dir = -dir;
          ext = v;
          extIdx = i;
        }
      }
      if (extrema.length) {
        extrema.push({ idx: extIdx, val: ext, x: P[extIdx], y: P[extIdx + 1] });
      }
      return extrema;
    };

    const xExt = getExtrema(0, bw);
    const yExt = getExtrema(1, bh);

    // In normal handwriting (especially cursive words like 'minimum', 'water', etc.),
    // the vertical turns advance forward along the writing line in X.
    let forwardSteps = 0, totalSteps = 0;
    for (let i = 1; i < yExt.length; i++) {
      const dx = yExt[i].x - yExt[i - 1].x;
      if (dx > 2) forwardSteps++;
      if (Math.abs(dx) > 2) totalSteps++;
    }
    const isAdvancingHandwriting = totalSteps >= 3 && (forwardSteps / totalSteps) >= 0.72 && bw > 1.4 * bh;

    // A genuine scribble requires:
    // Either horizontal zigzag (at least 5 reversals across the width)
    // Or vertical zigzag (at least 6 reversals in a localized non-advancing area)
    const isHorizontalScribble = xExt.length >= 6;
    const isVerticalScribble = yExt.length >= 7 && !isAdvancingHandwriting;

    if (!isHorizontalScribble && !isVerticalScribble) return null;
    if (isAdvancingHandwriting) return null;

    // Only ink lying mostly inside the scribbled area goes, and the scribble must cross it multiple times
    const r = Math.max(2, a.size), pad = 4, out = [];
    for (const it of a.pv.page.items) {
      if ((it.t !== 's' && it.t !== 'sh')) continue;
      const b = R.bounds(it);
      if (b.x > x1 || b.x + b.w < x0 || b.y > y1 || b.y + b.h < y0) continue;
      const ix = Math.min(b.x + b.w, x1 + pad) - Math.max(b.x, x0 - pad), iy = Math.min(b.y + b.h, y1 + pad) - Math.max(b.y, y0 - pad);
      if (ix * iy < 0.5 * b.w * b.h) continue;

      let hitCount = 0, lastHitIdx = -99;
      for (let i = 0; i < P.length; i += 3) {
        if (R.hitsCircle(it, P[i], P[i + 1], r)) {
          if (i - lastHitIdx >= 9) {
            hitCount++;
            lastHitIdx = i;
            if (hitCount >= 3) break;
          }
        }
      }
      const minHits = (b.w < 10 && b.h < 10) ? 2 : 3;
      if (hitCount >= minHits) out.push(it);
    }
    return out.length ? out : null;
  }

  function beginStroke(e, x, y) {
    const a = action, t = prefs[a.tool];
    a.c = useLive(a.pv);
    a.c2 = a.map ? zliveCtx() : null; // the same stroke, drawn in the zoom window as it is written
    a.color = inkFor(a.pv, t.color);
    a.size = t.size;
    a.style = a.tool === 'pen' ? (t.style || 'fountain') : null;
    a.twist = getTwist(e) ?? 45;
    a.alt = getAltitude(e);
    a.sp = inkPressure(a, e, 0, 0);
    // Started beside the ruler: the whole stroke runs along its edge.
    a.rule = !a.map && ruler ? ruleFor(a.pv, e.clientX, e.clientY, a.size) : null;
    if (a.rule) [x, y] = onRule(a.rule, x, y);
    a.pts = [x, y, a.sp];
    a.stab = a.rule ? 0 : clamp(Number(t.stab) || 0, 0, 100) / 100;
    if (a.stab) {
      a.raw = [x, y, a.sp]; // the hand's own path: shapes, straight lines and scribble-to-erase go by this
      a.st = { x, y, tx: x, ty: y, v: 0, t: e.timeStamp, e };
    }
    holdCheck(a, e);
    a.lw = R.pw({ w: a.size }, a.sp);
    a.lx = x;
    a.ly = y;
    for (const c of ctxs(a)) {
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.strokeStyle = c.fillStyle = R.inkPaint(c, a.color, a.style);
      if (a.tool === 'pen') {
        c.beginPath();
        c.arc(x, y, R.pw({ w: a.size }, a.sp) / 2, 0, 6.2832);
        c.fill();
      }
    }
  }

  function moveStroke(e) {
    const a = action, P = a.pts, n = P.length;
    if (a.snap) return; // already tidied into a shape
    let [x, y] = apt(a, e);
    if (a.line) { // snapped straight: the far end follows the pen
      P[3] = x;
      P[4] = y;
      drawLine(a);
      return;
    }
    if (a.rule) {
      [x, y] = onRule(a.rule, x, y);
      if (ruler) rulerLabel(Math.hypot(x - P[0], y - P[1]));
    }
    holdCheck(a, e);
    // light smoothing: steadier lines without visible lag
    const k = a.ptype === 'pen' ? 0.78 : 0.6;
    if (a.stab) {
      const W = a.raw, w = W.length, rx = x - W[w - 3], ry = y - W[w - 2];
      if (Math.hypot(rx, ry) >= 0.7 / a.sc) W.push(W[w - 3] + rx * k, W[w - 2] + ry * k, a.sp);
      steady(a, e, x, y);
      return;
    }
    const px = P[n - 3], py = P[n - 2];
    if (Math.hypot(x - px, y - py) < 0.7 / a.sc) return;
    addPoint(a, e, px + (x - px) * k, py + (y - py) * k, x - px, y - py);
  }

  // Stabilisation (vB54, the owner asked for it; prefs.pen.stab / prefs.hl.stab, 0-100, 0 = off). The line follows the
  // pen with a delay that is longest while the hand is slow, where shaking shows, and short while it is fast. Speed is
  // measured on the screen, so it feels the same at every zoom.
  function steady(a, e, x, y) {
    const s = a.st, dt = clamp(e.timeStamp - s.t || 4, 1, 50) / 1000;
    s.v += (Math.hypot(x - s.tx, y - s.ty) * a.sc / dt - s.v) * (dt / (dt + 0.04));
    s.t = e.timeStamp;
    s.tx = x;
    s.ty = y;
    s.e = e;
    steadyStep(a, dt);
    clearTimeout(s.timer);
    s.timer = setTimeout(() => steadyRest(a), 40);
  }

  function steadyStep(a, dt) {
    const s = a.st, P = a.pts, n = P.length;
    const wait = (0.008 + 0.13 * Math.pow(a.stab, 1.4)) / (1 + s.v / 450);
    const k = 1 - Math.exp(-dt / wait);
    s.x += (s.tx - s.x) * k;
    s.y += (s.ty - s.y) * k;
    const dx = s.x - P[n - 3], dy = s.y - P[n - 2];
    if (Math.hypot(dx, dy) >= 0.7 / a.sc) addPoint(a, s.e, s.x, s.y, dx, dy);
  }

  // The pen rests without lifting: the line comes up to it.
  function steadyRest(a) {
    const s = a.st;
    if (action !== a || a.line || a.snap) return;
    s.v = 0;
    steadyStep(a, 0.016);
    if (Math.hypot(s.tx - s.x, s.ty - s.y) > 0.7 / a.sc) s.timer = setTimeout(() => steadyRest(a), 16);
  }

  function addPoint(a, e, x, y, dx, dy) {
    const P = a.pts;
    a.sp += (inkPressure(a, e, dx, dy) - a.sp) * 0.35; // pressure is eased in, so the line swells and thins gradually
    P.push(x, y, a.sp);
    if (a.tool === 'hl') {
      const hlTwist = getTwist(e);
      if (hlTwist !== null) {
        const rad = (hlTwist * Math.PI) / 180;
        const rollFactor = Math.abs(Math.sin(rad)) * 0.65 + 0.35;
        a.size = prefs.hl.size * rollFactor;
      }
      liveItem(a, { t: 's', tool: 'hl', c: a.color, w: a.size, p: P });
      return;
    }
    const m = P.length;
    if (m >= 9) {
      const cx = P[m - 6], cy = P[m - 5];
      const mx = (cx + x) / 2, my = (cy + y) / 2;
      const w1 = R.pw({ w: a.size }, (P[m - 4] + P[m - 1]) / 2);
      for (const c of ctxs(a)) R.inkSeg(c, a.lx, a.ly, cx, cy, mx, my, a.lw, w1);
      a.lw = w1;
      a.lx = mx;
      a.ly = my;
    }
  }

  // When the pen lifts, the line is evened out a little: each point moves a quarter of the way towards its
  // neighbours (twice for pressure), which takes out hand tremor and sensor jitter but keeps the letter shapes.
  function settle(P) {
    const n = P.length / 3;
    if (n < 5) return P;
    const o = P.slice();
    for (let i = 1; i < n - 1; i++) for (let k = 0; k < 3; k++) o[i * 3 + k] = (P[i * 3 - 3 + k] + 2 * P[i * 3 + k] + P[i * 3 + 3 + k]) / 4;
    for (let i = 1; i < n - 1; i++) P[i * 3 + 2] = (o[i * 3 - 1] + 2 * o[i * 3 + 2] + o[i * 3 + 5]) / 4;
    for (let i = 1; i < n - 1; i++) o[i * 3 + 2] = P[i * 3 + 2];
    return o;
  }

  function finishAt(a, ex, ey) {
    if (a.raw) a.raw.push(ex, ey, a.sp);
    const P = a.pts, n = P.length, x = P[n - 3], y = P[n - 2], d = Math.hypot(ex - x, ey - y) * a.sc;
    if (d <= 0.5) return;
    // A steadied line may still be well behind: it already points at the pen, so it runs on to it in small steps.
    const steps = a.stab ? Math.max(1, Math.ceil(d / 3)) : 1;
    for (let i = 1; i <= steps; i++) P.push(x + (ex - x) * i / steps, y + (ey - y) * i / steps, a.sp);
  }

  // e is null when the stroke is closed without a proper pen-up (the system cancelled or lost it).
  function endStroke(a, e) {
    const page = a.pv.page;
    clearTimeout(a.holdT);
    if (a.st) clearTimeout(a.st.timer);
    // A quick tap on a linked item (a picture in a highlights notebook, an excerpt) follows the link, leaving no dot.
    if (e && !a.far && !a.map && performance.now() - a.t0 < 350) {
      const lk = itemLinkAt(a.pv, a.x0, a.y0);
      if (lk) { clearLive(); followItemLink(lk); return; }
      const vo = topItemAt(page, a.x0, a.y0, 'vo'); // a tap of the pen on a voice note plays it
      if (vo) { clearLive(); playVoice(a.pv, vo); return; }
    }
    if (e && !a.line && !a.snap) {
      // Smoothing trails slightly behind the tip, so finish exactly where the pen lifted.
      let [ex, ey] = apt(a, e);
      if (a.rule) [ex, ey] = onRule(a.rule, ex, ey);
      finishAt(a, ex, ey);
    } else if (a.st && !a.line && !a.snap) finishAt(a, a.st.tx, a.st.ty);
    if (a.rule && ruler) rulerLabel();
    const gone = a.tool === 'pen' && !a.line && !a.snap && !a.rule && prefs.scribble !== false ? scribbleTargets(a) : null;
    if (gone) {
      removeItems(page, gone);
      clearLive();
      queueInk(a.pv);
      pushUndo({ pageId: page.id, add: [], remove: gone });
      dirty(page);
      if (dbg) dbgCount('scribble erases');
      return;
    }
    if (dbg) dbgCount('strokes saved');
    if (!a.line && !a.snap && !a.rule) a.pts = settle(a.pts);
    const it = a.snap ? { ...a.snap, id: uid(), z: nextZ(), m: Date.now() } : {
      id: uid(), t: 's', tool: a.tool, c: a.color, w: a.size,
      p: a.pts.map(v => Math.round(v * 100) / 100), z: nextZ(), m: Date.now(),
      ...(a.style === 'pencil' ? { st: 'pencil' } : a.style === 'calligraphy' ? { st: 'calligraphy' } : {})
    };
    // Highlighter set to follow PDF text: the freehand stroke is swapped for neat marks on the lines it crossed.
    const mode = prefs.hl.mode;
    if (a.tool === 'hl' && mode && mode !== 'free' && page.pdf && !page.tpl && !a.map && !a.snap) { snapMarkup(a, mode, it); return; }
    finishStroke(a, [it]);
  }

  function finishStroke(a, items) {
    const page = a.pv.page;
    if (!pages.includes(page)) return; // the page went away while PDF text was being read
    addItems(page, items);
    if (a.pv.rs && items.some(it => it.tool === 'hl')) paintInk(a.pv); // vB16: the same colour over itself is not darker
    else if (a.pv.rs) {
      const c = a.pv.ink.getContext('2d');
      xf(c, a.pv);
      for (const it of items) {
        c.globalCompositeOperation = it.tool === 'hl' ? 'destination-over' : 'source-over'; // highlighter goes under ink
        R.drawItem(c, it);
      }
      c.globalCompositeOperation = 'source-over';
    }
    if (a.map) zoomPaint(); // so the stroke does not blink in the zoom window when the live layer is wiped
    if (!action) clearLive();
    pushUndo({ pageId: page.id, add: items, remove: [] });
    dirty(page);
  }

  async function snapMarkup(a, mode, freehand) {
    const page = a.pv.page;
    let items = [];
    try { items = markupItems(page, await pageText(page.pdf.a, page.pdf.i), a, mode); } catch { /* no text to follow */ }
    finishStroke(a, items.length ? items : [freehand]);
  }

  function markupItems(page, t, a, mode) {
    const P = a.raw || a.pts, n = P.length, r2 = v => Math.round(v * 100) / 100;
    let sx = P[0], sy = P[1], ex = P[n - 3], ey = P[n - 2], x0 = Infinity, x1 = -Infinity;
    for (let i = 0; i < n; i += 3) { x0 = Math.min(x0, P[i]); x1 = Math.max(x1, P[i]); }
    if (sy > ey) { [sx, ex] = [ex, sx]; [sy, ey] = [ey, sy]; }
    const hit = textLines(page, t).filter(l => {
      const cy = l.y + l.h / 2;
      return cy > sy - l.h * 0.65 && cy < ey + l.h * 0.65 && l.x < x1 && l.x + l.w > x0;
    }).sort((m, q) => m.y - q.y || m.x - q.x);
    const out = [], t0 = Date.now(), pen = inkFor(a.pv, prefs.pen.color);
    hit.forEach((l, i) => {
      // One line: just the part the stroke covered. Several: from the start, whole lines between, up to the end.
      let xa = hit.length === 1 ? Math.max(l.x, x0) : i === 0 ? Math.max(l.x, sx) : l.x;
      let xb = hit.length === 1 ? Math.min(l.x + l.w, x1) : i === hit.length - 1 ? Math.min(l.x + l.w, ex) : l.x + l.w;
      if (xb - xa < 2) return;
      const base = { id: uid(), t: 's', z: nextZ(), m: t0 };
      if (mode === 'hl') {
        const w = l.h * 1.05, cut = Math.min(w * 0.35, (xb - xa) / 3); // round ends reach past the line's ends
        out.push({ ...base, tool: 'hl', c: a.color, w: r2(w), p: [r2(xa + cut), r2(l.y + l.h / 2), 0.5, r2(xb - cut), r2(l.y + l.h / 2), 0.5] });
      } else {
        const y = mode === 'ul' ? l.y + l.h * 0.97 : l.y + l.h * 0.56;
        out.push({ ...base, tool: 'pen', c: pen, w: r2(Math.max(0.7, l.h * 0.07)), p: [r2(xa), r2(y), 0.5, r2(xb), r2(y), 0.5] });
      }
    });
    return out;
  }

  // --- eraser
  function beginErase(e, x, y) {
    const a = action;
    a.removed = new Map();
    a.added = new Map();
    a.lx = x;
    a.ly = y;
    eraseAt(a, x, y);
    if (!a.map) showEraserCur(e.clientX, e.clientY);
  }

  function moveErase(e) {
    const a = action;
    const [x, y] = apt(a, e);
    const r = prefs.eraser.size / 2;
    const steps = Math.max(1, Math.ceil(Math.hypot(x - a.lx, y - a.ly) / (r * 0.5)));
    for (let i = 1; i <= steps; i++) eraseAt(a, a.lx + (x - a.lx) * i / steps, a.ly + (y - a.ly) * i / steps);
    a.lx = x;
    a.ly = y;
    if (!a.map) showEraserCur(e.clientX, e.clientY);
  }

  function eraseAt(a, x, y) {
    const page = a.pv.page, r = prefs.eraser.size / 2;
    const precise = prefs.eraser.mode === 'precise';
    let hit = false;
    const out = [];
    const only = prefs.eraser.only || 'all';
    const skip = it => (it.t !== 's' && it.t !== 'sh' && it.t !== 'tp')
      || (only === 'hl' && !(it.t === 's' && it.tool === 'hl'))   // highlighter only
      || (only === 'pen' && it.t === 's' && it.tool === 'hl');    // everything but highlighter
    for (const it of page.items) {
      if (skip(it) || !R.hitsCircle(it, x, y, r)) { out.push(it); continue; }
      hit = true;
      if (a.added.has(it.id)) a.added.delete(it.id); else a.removed.set(it.id, it);
      page.dels[it.id] = Math.max(Date.now(), it.m || 0); // never before the stroke itself (vB15)
      if (precise && it.t === 's') {
        for (const piece of R.splitStroke(it, x, y, r)) { out.push(piece); a.added.set(piece.id, piece); }
      }
    }
    if (hit) { page.items = out; queueInk(a.pv); }
  }

  function endErase(a, e) {
    if (!e || e.pointerType === 'touch') eraserCur.hidden = true;
    if (!a.removed.size && !a.added.size) return;
    const send = opts.liveShare ? sendGuestLiveDelta : sendLiveDelta; // erasing was never streamed live
    if (a.removed.size) send(doc.id, a.pv.page.id, { remove: [...a.removed.keys()] });
    if (a.added.size) send(doc.id, a.pv.page.id, { add: [...a.added.values()] });
    pushUndo({ pageId: a.pv.page.id, remove: [...a.removed.values()], add: [...a.added.values()] });
    dirty(a.pv.page);
  }

  // --- lasso & selection
  function topItemAt(page, x, y, type) {
    for (let i = page.items.length - 1; i >= 0; i--) {
      const it = page.items[i];
      if ((type && it.t !== type)) continue;
      if (it.t === 'tx' || it.t === 'im' || it.t === 'nt' || it.t === 'tb') {
        const b = R.bounds(it);
        if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return it;
      } else if (R.hitsCircle(it, x, y, 7 / scale)) return it;
    }
    return null;
  }

  function beginLasso(x, y) {
    const a = action;
    const hit = selHit(a.pv, x, y);
    if (hit) { a.mode = hit; return; }
    clearSel();
    a.mode = 'draw';
    a.poly = [x, y];
    a.c = useLive(a.pv);
  }

  function moveLasso(e) {
    const a = action;
    const [x, y] = toPage(a.pv, e.clientX, e.clientY);
    if (a.mode === 'draw') {
      a.poly.push(x, y);
      nextLive(() => {
        clearLive();
        const c = a.c, P = a.poly;
        c.beginPath();
        c.moveTo(P[0], P[1]);
        for (let i = 2; i < P.length; i += 2) c.lineTo(P[i], P[i + 1]);
        c.lineWidth = 1.4 / scale;
        c.setLineDash([5 / scale, 4 / scale]);
        c.strokeStyle = '#2f6f5e';
        c.stroke();
        c.setLineDash([]);
      });
      return;
    }
    if (a.mode === 'move') {
      sel.dx = x - a.x0;
      sel.dy = y - a.y0;
    } else if (a.mode === 'rotate') {
      const b = sel.b, cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      let ang = Math.atan2(y - cy, x - cx) + Math.PI / 2;
      const snapStep = Math.PI / 2;
      const nearest = Math.round(ang / snapStep) * snapStep;
      if (Math.abs(ang - nearest) < 0.08) ang = nearest;
      sel.ang = ang;
    } else {
      const b = sel.b;
      sel.k = clamp(Math.max((x - b.x) / b.w, (y - b.y) / b.h), 0.1, 12);
    }
    nextLive(() => { drawSelLive(); positionOverlays(); }); // once per frame, however many pen samples arrive
  }

  function endLasso(a) {
    if (a.mode !== 'draw') { commitSelTransform(); return; }
    clearLive();
    const page = a.pv.page;
    if (!a.far) {
      const it = topItemAt(page, a.x0, a.y0);
      if (it) setSel(a.pv, [it]);
      else { const ln = linkAt(a.pv, a.x0, a.y0); if (ln) followLink(a.pv, ln); }
      return;
    }
    const items = page.items.filter(it => R.inLasso(it, a.poly));
    if (items.length) setSel(a.pv, items);
  }

  function setSel(pv, items) {
    const u = R.unionBounds(items), pad = 5;
    sel = {
      pv, items, ids: new Set(items.map(i => i.id)),
      b: { x: u.x - pad, y: u.y - pad, w: u.w + 2 * pad, h: u.h + 2 * pad },
      k: 1, dx: 0, dy: 0, ang: 0
    };
    live.classList.toggle('plain', items.every(it => it.t === 'im' || it.t === 'tp'));
    paintInk(pv);
    drawSelLive();
    buildSelBar();
    selBox.hidden = false;
    selBar.hidden = false;
    positionOverlays();
  }

  function drawSelLive() {
    if (!sel) return;
    const pv = sel.pv, b = sel.b, k = sel.k, ang = sel.ang || 0;
    const c = useLive(pv);
    clearLive();
    const ox = pv.clip ? pv.clip.x : 0, oy = pv.clip ? pv.clip.y : 0;
    if (ang) {
      const bw = b.w * k, bh = b.h * k;
      const cx = b.x + sel.dx + bw / 2, cy = b.y + sel.dy + bh / 2;
      c.setTransform(pv.rs, 0, 0, pv.rs, -ox * pv.rs, -oy * pv.rs);
      c.translate(cx, cy);
      c.rotate(ang);
      c.translate(-cx, -cy);
      c.translate(b.x * (1 - k) + sel.dx, b.y * (1 - k) + sel.dy);
      c.scale(k, k);
    } else {
      c.setTransform(pv.rs * k, 0, 0, pv.rs * k, pv.rs * (b.x * (1 - k) + sel.dx - ox), pv.rs * (b.y * (1 - k) + sel.dy - oy));
    }
    R.drawItems(c, sel.items);
    R.drawTapes(c, sel.items);
    xf(c, pv);
  }

  function commitSelTransform() {
    if (!sel) return;
    const { k, dx, dy, b, ang = 0 } = sel;
    if (k === 1 && !dx && !dy && !ang) return;
    const old = sel.items;
    const bw = b.w * k, bh = b.h * k;
    const cx = b.x + sel.dx + bw / 2, cy = b.y + sel.dy + bh / 2;
    const nu = old.map(it => {
      let cur = it;
      if (k !== 1 || dx || dy) cur = R.transformItem(cur, k, b.x, b.y, dx, dy);
      if (ang) cur = R.rotateBy(cur, cx, cy, ang);
      return cur;
    });
    replaceSel(old, nu);
  }

  // Swap the selected items for edited versions (same ids) as one undoable step.
  function replaceSel(old, nu) {
    const pv = sel.pv;
    removeItems(pv.page, old);
    addItems(pv.page, nu);
    pushUndo({ pageId: pv.page.id, remove: old, add: nu });
    dirty(pv.page);
    setSel(pv, nu);
  }

  function clearSel() {
    if (!sel) return;
    const pv = sel.pv;
    sel = null;
    clearLive();
    live.classList.remove('plain');
    paintInk(pv);
    selBox.style.transform = 'none';
    selBox.hidden = true;
    selBar.hidden = true;
  }

  function deleteSel() {
    if (!sel) return;
    const { pv, items } = sel;
    removeItems(pv.page, items);
    pushUndo({ pageId: pv.page.id, remove: items, add: [] });
    dirty(pv.page);
    clearSel();
  }

  function duplicateSel() {
    if (!sel) return;
    const pv = sel.pv;
    const copies = sel.items.map(it => ({ ...R.transformItem(it, 1, 0, 0, 14, 14), id: uid(), z: nextZ() }));
    clearSel();
    addItems(pv.page, copies);
    pushUndo({ pageId: pv.page.id, add: copies, remove: [] });
    dirty(pv.page);
    setSel(pv, copies);
  }

  // --- copy / paste (works across pages and notebooks; kept in the local database so it survives switching)
  // Keeps items as Inkleaf's own copy. The device's clipboard gets a mark, so Paste knows the newest copy is this one
  // and not something copied earlier in another app; the time is kept for when the clipboard cannot be read.
  async function keepClip(items) {
    clipItems = items;
    try { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(CLIP_MARK).catch(() => {}); } catch { /* not allowed */ }
    await Promise.all([db.setMeta('clip', items), db.setMeta('clipT', Date.now())]).catch(() => {});
  }

  async function copySel(cut) {
    if (!sel) return;
    keepClip(sel.items.map(it => ({ ...it, p: it.p ? it.p.slice() : undefined })));
    const n = clipItems.length;
    if (cut) deleteSel();
    toast(`${cut ? 'Cut' : 'Copied'} ${n} item${n > 1 ? 's' : ''}. Use Paste in the Select tool, on any page or notebook.`, 2600);
    if (prefs.tool === 'lasso') renderOpts();
  }

  // Insert an image blob or file onto a page (at specific page coordinates px, py or in view centre)
  async function insertImageBlob(pv, blobOrFile, px, py) {
    if (!pv || !pv.page) pv = currentPv();
    if (!pv || !pv.page) return;
    const pg = pv.page;
    const asset = await pastePhoto(blobOrFile);
    if (!asset) return null; // the photo-size window was closed
    const src = asset;
    const f = Math.min(1, (pg.w * 0.85) / src.w, (pg.h * 0.75) / src.h);
    const iw = Math.max(20, Math.round(src.w * f));
    const ih = Math.max(20, Math.round(src.h * f));
    let ix = 0, iy = 0;
    if (px != null && py != null) {
      ix = clamp(px, 8, Math.max(8, pg.w - iw - 8));
      iy = clamp(py, 8, Math.max(8, pg.h - ih - 8));
    } else {
      const [cx, cy] = viewCentre(pv);
      ix = clamp(cx - iw / 2, 8, Math.max(8, pg.w - iw - 8));
      iy = clamp(cy - ih / 2, 8, Math.max(8, pg.h - ih - 8));
    }
    const it = {
      id: uid(), t: 'im', a: asset.id,
      x: Math.round(ix), y: Math.round(iy),
      w: iw, h: ih, z: nextZ(), m: Date.now()
    };
    await R.loadImage(asset.id);
    addItems(pg, [it]);
    pushUndo({ pageId: pg.id, add: [it], remove: [] });
    dirty(pg);
    paintInk(pv);
    setTool('lasso');
    setSel(pv, [it]);
    toast('Pasted photo');
    return it;
  }

  // What the device's clipboard holds: {k:'image', blob} | {k:'text', text} | {k:'mark'} (Inkleaf's own copy is the
  // newest) | {k:'empty'} | {k:'blocked'} (the browser would not let us read it).
  async function readSystemClip() {
    if (!navigator.clipboard) return { k: 'blocked' };
    let blocked = false, any = false;
    const no = err => { if (err && (err.name === 'NotAllowedError' || /permission|denied/i.test(err.message || ''))) blocked = true; };
    try {
      if (navigator.clipboard.read) {
        const items = await navigator.clipboard.read().catch(err => { no(err); return null; });
        if (items) any = true;
        for (const item of items || []) {
          const imgType = (item.types || []).find(t => t.startsWith('image/') || t.includes('png') || t.includes('jpeg') || t.includes('webp'));
          if (imgType) {
            const blob = await item.getType(imgType).catch(() => null);
            if (blob) return { k: 'image', blob };
          }
        }
      }
      if (navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText().catch(err => { no(err); return null; });
        if (text != null) any = true;
        if (text === CLIP_MARK) return { k: 'mark' };
        if (text && text.trim()) return { k: 'text', text: text.trim() };
      }
    } catch (err) {
      console.warn('System clipboard read failed:', err);
      no(err);
    }
    return { k: blocked || !any ? 'blocked' : 'empty' };
  }

  // Inkleaf's own copy, but only when it is really the newest thing copied (owner, 2026-12-17: Paste put in a photo
  // copied days earlier instead of the picture just copied from a search result, because the clipboard could not be read).
  async function ownClipFor(sys) {
    const src = (await db.getMeta('clip')) || clipItems; // the stored copy first: it may have been made in another tab or pane
    if (!src || !src.length) return null;
    if (sys.k === 'mark') return src;
    const t = Number(await db.getMeta('clipT').catch(() => 0)) || 0;
    return (sys.k === 'empty' || sys.k === 'blocked') && Date.now() - t < 30 * 60e3 ? src : null;
  }

  function pasteText(pv, text, px, py) {
    const pg = pv.page;
    let x, y;
    if (px != null && py != null) { x = px; y = py; } else { const [cx, cy] = viewCentre(pv); x = clamp(cx - 150, 8, pg.w - 320); y = clamp(cy - 20, 8, pg.h - 60); }
    const newItem = {
      id: uid(), t: 'tx', s: text,
      x: Math.round(x), y: Math.round(y),
      w: px != null ? Math.min(360, Math.max(120, pg.w - px - 20)) : Math.min(360, pg.w - 40),
      fs: 16, c: inkFor(pv, prefs.text.color || INK), ff: 'sans', z: nextZ(), m: Date.now()
    };
    addItems(pg, [newItem]);
    pushUndo({ pageId: pg.id, add: [newItem], remove: [] });
    dirty(pg);
    paintInk(pv);
    setTool('lasso');
    setSel(pv, [newItem]);
  }

  function nothingToPaste(sys) {
    toast(sys.k === 'blocked'
      ? 'Inkleaf could not read what you copied. Tap "Paste" if the device asks, or allow the clipboard for this site. For a picture you can also use Insert picture.'
      : 'Nothing copied yet.', 4200);
  }

  async function pasteClip() {
    const sys = await readSystemClip();
    if (sys.k === 'image') { await insertImageBlob(currentPv(), sys.blob, null, null); return; }
    if (sys.k === 'text') { pasteText(currentPv(), sys.text); toast('Pasted text'); return; }
    const src = await ownClipFor(sys);
    if (src) { await placeItems(src); return; }
    nothingToPaste(sys);
  }

  async function pasteOwn() {
    const src = (await db.getMeta('clip')) || clipItems;
    if (!src || !src.length) { toast('Nothing copied yet.'); return; }
    await placeItems(src);
  }

  // Put copies of items in the middle of the view (kept inside the page) and select them.
  async function placeItems(src) {
    commitText();
    clearSel();
    measure();
    const pv = currentPv(), pg = pv.page, u = R.unionBounds(src);
    // centre of the view, kept inside the page
    const [vx, vy] = viewCentre(pv);
    const dx = clamp(vx - u.w / 2, 4, Math.max(4, pg.w - u.w - 4)) - u.x, dy = clamp(vy - u.h / 2, 4, Math.max(4, pg.h - u.h - 4)) - u.y;
    await Promise.all(src.filter(it => it.t === 'im').map(it => R.loadImage(it.a)));
    // a pasted voice note is "Only me" again: this may be another notebook, with other friends (vB30)
    const items = src.map(voiceCopy).filter(Boolean).map(it => ({ ...R.transformItem(it, 1, 0, 0, dx, dy), id: uid(), z: nextZ() }));
    if (!items.length) return;
    addItems(pg, items);
    pushUndo({ pageId: pg.id, add: items, remove: [] });
    dirty(pg);
    setTool('lasso');
    setSel(pv, items);
  }

  let pendingInsertPos = null;

  async function pasteAt(pv, px, py) {
    if (!pv || !pv.page) return;
    const sys = await readSystemClip();
    if (sys.k === 'image') { await insertImageBlob(pv, sys.blob, px, py); return; }
    if (sys.k === 'text') { pasteText(pv, sys.text, px, py); toast('Pasted text at tap'); return; }
    const src = await ownClipFor(sys);
    if (src && src.length) {
      commitText();
      clearSel();
      const u = R.unionBounds(src);
      const dx = px - u.x, dy = py - u.y;
      await Promise.all(src.filter(it => it.t === 'im').map(it => R.loadImage(it.a)));
      const items = src.map(voiceCopy).filter(Boolean).map(it => ({ ...R.transformItem(it, 1, 0, 0, dx, dy), id: uid(), z: nextZ() }));
      if (!items.length) return;
      addItems(pv.page, items);
      pushUndo({ pageId: pv.page.id, add: items, remove: [] });
      dirty(pv.page);
      paintInk(pv);
      setTool('lasso');
      setSel(pv, items);
      toast('Pasted at tap');
      return;
    }
    nothingToPaste(sys);
  }

  // --- hold to select words (vB18): hold still on PDF text, a typed box or read handwriting and that word turns
  // blue with a pin at each end; drag a pin (or keep the finger down and slide) to take in more. A bar over it offers
  // Copy, Translate and more. Holding anywhere else opens the page menu as before.
  const tselLayer = h('div', { class: 'tsel-layer' });
  const tselRuns = h('div');
  const tselPin = end => {
    const el = h('div', { class: 'tsel-pin ' + end, hidden: true }, h('i'));
    el.addEventListener('pointerdown', e => {
      if (!tsel) return;
      e.stopPropagation(); e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
      const r = el.getBoundingClientRect(); // the word's edge is the pin's middle line, not where the finger landed
      tsDrag = { pid: e.pointerId, fixed: end === 'start' ? tsel.b : tsel.a, ox: r.left + r.width / 2 - e.clientX, oy: r.top + r.height / 2 - e.clientY, el };
      tselBar.hidden = true;
    });
    el.addEventListener('pointermove', e => { if (tsDrag && tsDrag.pid === e.pointerId) dragTextSel(e.clientX, e.clientY); });
    const up = e => { if (tsDrag && tsDrag.pid === e.pointerId) endTextDrag(); };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return el;
  };
  const pinA = tselPin('start'), pinB = tselPin('end');
  const tselBar = h('div', { class: 'selbar tsel-bar', hidden: true });
  const tselHw = h('div', { class: 'tsel-hw', hidden: true });
  const tselBtns = h('div', { class: 'tsel-btns' }), tselAns = h('div', { class: 'tsel-ans', hidden: true });
  tselBar.append(tselHw, tselBtns, tselAns);
  for (const ev of ['pointerdown', 'pointerup']) tselBar.addEventListener(ev, e => e.stopPropagation());
  tselLayer.append(tselRuns, pinA, pinB);
  overlay.append(tselLayer, tselBar);

  // OCR cache for pasted photos, scanned pages, and image-only PDF pages (kept in memory + local db meta).
  const ocrMem = new Map();
  const ocrInFlight = new Map();

  function imOcrTarget(it) {
    return {
      key: 'ocr_im:' + it.a + ':' + (it.r || 0) + ':' + (it.cr ? it.cr.join(',') : '0'),
      box: { x: it.x, y: it.y, w: it.w, h: it.h },
      it,
      bg: false
    };
  }

  function pageOcrTargets(pg) {
    const out = [];
    for (let i = pg.items.length - 1; i >= 0; i--) {
      const it = pg.items[i];
      if (it.t === 'im') out.push(imOcrTarget(it));
    }
    if (pg.bg) {
      out.push({ key: 'ocr_bg:' + pg.bg.a, box: { x: 0, y: 0, w: pg.w, h: pg.h }, bgAsset: pg.bg.a, bg: true });
    } else if (pg.pdf && !pg.tpl) {
      out.push({ key: 'ocr_pdf:' + pg.pdf.a + ':' + pg.pdf.i, box: R.pdfBox(pg), pdf: pg.pdf, bg: true });
    }
    return out;
  }

  async function pdfPatchHasContent(pg, px, py) {
    const b = R.pdfBox(pg);
    if (px < b.x || py < b.y || px > b.x + b.w || py > b.y + b.h) return false;
    const rx = clamp(px - b.x - 20, 0, Math.max(0, b.w - 40));
    const ry = clamp(py - b.y - 20, 0, Math.max(0, b.h - 40));
    const c = await renderPdfPage(pg.pdf.a, pg.pdf.i, 1, null, { x: rx, y: ry, w: Math.min(40, b.w), h: Math.min(40, b.h) }, true).catch(() => null);
    if (!c) return false;
    try {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let min = 255, max = 0;
      for (let i = 0; i < d.length; i += 16) {
        const lum = (d[i] + d[i + 1] + d[i + 2]) / 3;
        if (lum < min) min = lum;
        if (lum > max) max = lum;
        if (max - min > 24) return true;
      }
      return false;
    } finally { c.width = c.height = 0; }
  }

  async function cachedOcr(key) {
    if (ocrMem.has(key)) return ocrMem.get(key);
    try {
      const saved = await db.getMeta(key);
      if (Array.isArray(saved)) { ocrMem.set(key, saved); return saved; }
    } catch { /* ignore */ }
    return null;
  }

  async function renderTargetForOcr(pg, target) {
    const maxSide = 1400;
    if (target.it || target.bgAsset) {
      const assetId = target.it ? target.it.a : target.bgAsset;
      const img = await R.loadImage(assetId);
      if (!img) return null;
      const it = target.it || { w: pg.w, h: pg.h, r: 0, cr: null };
      const cr = it.cr || [0, 0, 1, 1], nw = img.naturalWidth, nh = img.naturalHeight, r = it.r || 0;
      const s = Math.min(maxSide / Math.max(it.w, it.h), 4);
      const cw = Math.max(16, Math.round(it.w * s)), ch = Math.max(16, Math.round(it.h * s));
      const dw = r % 2 ? ch : cw, dh = r % 2 ? cw : ch;
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingQuality = 'high';
      ctx.translate(cw / 2, ch / 2);
      if (r) ctx.rotate(r * Math.PI / 2);
      ctx.drawImage(img, cr[0] * nw, cr[1] * nh, cr[2] * nw, cr[3] * nh, -dw / 2, -dh / 2, dw, dh);
      const b64 = c.toDataURL('image/jpeg', 0.86).split(',')[1];
      c.width = c.height = 0;
      return b64;
    }
    if (target.pdf) {
      const rs = Math.min(2.5, maxSide / Math.max(pg.w, pg.h));
      const c = await renderPdfPage(target.pdf.a, target.pdf.i, rs, null, null, true);
      if (!c) return null;
      const out = document.createElement('canvas');
      out.width = c.width; out.height = c.height;
      const g = out.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, out.width, out.height);
      g.drawImage(c, 0, 0);
      c.width = c.height = 0;
      const b64 = out.toDataURL('image/jpeg', 0.86).split(',')[1];
      out.width = out.height = 0;
      return b64;
    }
    return null;
  }

  async function ensureTargetOcr(pg, target) {
    const cached = await cachedOcr(target.key);
    if (cached !== null) return cached;
    if (!navigator.onLine) return null;
    if (!ocrInFlight.has(target.key)) {
      const p = (async () => {
        toast('Reading text in photo…', 2000);
        const b64 = await renderTargetForOcr(pg, target);
        if (!b64) return null;
        const lines = await ocrPhotoLines(b64, 'image/jpeg');
        ocrMem.set(target.key, lines);
        db.setMeta(target.key, lines).catch(() => {});
        return lines;
      })();
      p.finally(() => ocrInFlight.delete(target.key));
      ocrInFlight.set(target.key, p);
    }
    return ocrInFlight.get(target.key);
  }

  // The groups of words of a page (PDF text read, handwriting index, and cached/on-demand photo OCR), and the word at a point.
  // ocrLater (holds): a photo not read yet is read in the background and 'later' is returned at once.
  async function textAt(pv, cx, cy, isStale = null, ocrLater = false) {
    const pg = pv.page, [px, py] = toPage(pv, cx, cy);
    if (px < -10 || py < -10 || px > pg.w + 10 || py > pg.h + 10) return null;
    let t = null, hw = pg.hw || null;
    if (pg.pdf && !pg.tpl) { try { t = await pageText(pg.pdf.a, pg.pdf.i); } catch { /* not on this device */ } }
    try { hw = (await pageIndex(pg.id, pg)) || hw; } catch { /* none */ }
    const targets = pageOcrTargets(pg);
    const imgOcr = [];
    for (const tg of targets) {
      const lines = await cachedOcr(tg.key);
      if (lines && lines.length) imgOcr.push({ box: tg.box, lines, bg: tg.bg });
    }
    let hit = wordAt(pageGroups(pg, t, hw, imgOcr), px, py, 10 / scale);
    if (hit || !targets.length) return hit;

    const pad = 10 / scale;
    const tg = targets.find(x => px >= x.box.x - pad && px <= x.box.x + x.box.w + pad && py >= x.box.y - pad && py <= x.box.y + x.box.h + pad);
    if (!tg || (await cachedOcr(tg.key)) !== null) return null;
    // On a text PDF page, only OCR when the hold spot actually sits on non-blank content (e.g. an embedded photo),
    // not blank white margin where the user wants the Paste / Add text menu.
    if (tg.pdf && t && t.parts && t.parts.length && (t.s || '').trim().length >= 25) {
      if (!(await pdfPatchHasContent(pg, px, py))) return null;
    }
    try {
      const ocrP = ensureTargetOcr(pg, tg);
      // a hold waits at most 2.5 s for the photo to be read; then the menu opens and the reading goes on
      const lines = ocrLater ? await Promise.race([ocrP, new Promise(r => setTimeout(() => r('later'), 2500))]) : await ocrP;
      if (lines === 'later') {
        ocrP.then(l => { if (l && l.length && !destroyed) toast('The words in this photo are ready: hold again to select them.', 2800); }).catch(() => {});
        return 'later';
      }
      if (isStale && isStale()) return null;
      if (lines && lines.length) {
        imgOcr.push({ box: tg.box, lines, bg: tg.bg });
        hit = wordAt(pageGroups(pg, t, hw, imgOcr), px, py, pad);
      }
      return hit;
    } catch (e) {
      if (e && e.code === 'no-gemini-key') toast('Sign in or add a Gemini key in Settings to read text from photos.', 2600);
      return null;
    }
  }

  // 2026-12-17 (owner: "sometimes tap and hold does not work", on every device): a photo not read yet was sent to Gemini
  // and the menu waited for the answer (the top model sometimes never answered). Now a photo is read in the background and
  // the menu opens at once; PDF text and handwriting are still waited for, at most HOLD_WAIT.
  const HOLD_WAIT = 6000;
  async function holdAt(x, y, pid) {
    const myHold = holdGen;
    measure();
    const pv = pvAt(x, y);
    const textP = pv ? textAt(pv, x, y, () => destroyed, true).catch(() => null) : Promise.resolve(null);
    const hit = await Promise.race([textP, new Promise(r => setTimeout(() => r('slow'), HOLD_WAIT))]);
    if (destroyed || holdGen !== myHold) return;
    if (hit && hit !== 'slow' && hit !== 'later') { startTextSel(pv.page, hit.group, hit.i, pid); return; }
    if (!readOnly) openCanvasContextMenu(x, y);
  }

  function startTextSel(page, group, i, pid) {
    if (sel) clearSel();
    tsel = { page, group, a: i, b: i, runs: [] };
    const p = pid != null && ptrs.get(pid);
    if (p) { // the finger or pen is still down: sliding it selects more, it no longer scrolls
      tsDrag = { pid, fixed: i, ox: 0, oy: 0 };
      if (pan && pan.pid === pid) pan = null;
    }
    drawTextSel();
    if (!tsDrag) showTselBar();
    if (navigator.vibrate) try { navigator.vibrate(8); } catch { /* not allowed */ }
  }

  function clearTextSel() {
    tsel = null;
    tsDrag = null;
    tselRuns.replaceChildren();
    tselHw.hidden = true;
    tselHw.replaceChildren();
    pinA.hidden = pinB.hidden = tselBar.hidden = true;
  }

  function dragTextSel(cx, cy) {
    if (!tsel || !tsDrag) return;
    measure();
    const pv = pvs.find(v => v.page === tsel.page);
    if (!pv) return;
    const [px, py] = toPage(pv, cx + tsDrag.ox, cy + tsDrag.oy);
    const i = nearestWord(tsel.group, px, py);
    const a = Math.min(i, tsDrag.fixed), b = Math.max(i, tsDrag.fixed);
    if (a !== tsel.a || b !== tsel.b) { tsel.a = a; tsel.b = b; drawTextSel(); }
  }

  function endTextDrag() {
    tsDrag = null;
    if (tsel) showTselBar();
  }

  function drawTextSel() {
    tsel.runs = lineRuns(tsel.group.words, tsel.a, tsel.b);
    tselRuns.replaceChildren(...tsel.runs.map(() => h('div', { class: 'tsel-run' })));
    positionTextSel();
  }

  function positionTextSel() {
    if (!tsel) return;
    const pv = pvs.find(v => v.page === tsel.page);
    const seen = !!pv && inRange(pv, 0);
    tselLayer.hidden = !seen;
    if (!seen) { tselBar.hidden = true; return; }
    const els = tselRuns.children;
    tsel.runs.forEach((r, k) => {
      const [sx, sy] = toScreen(pv, r.x, r.y);
      Object.assign(els[k].style, { left: sx + 'px', top: sy + 'px', width: r.w * scale + 'px', height: r.h * scale + 'px' });
    });
    const f = tsel.runs[0], l = tsel.runs[tsel.runs.length - 1];
    const [ax, ay] = toScreen(pv, f.x, f.y), [bx, by] = toScreen(pv, l.x + l.w, l.y);
    pinA.hidden = pinB.hidden = false;
    Object.assign(pinA.style, { left: ax + 'px', top: ay + 'px', height: f.h * scale + 'px' });
    Object.assign(pinB.style, { left: bx + 'px', top: by + 'px', height: l.h * scale + 'px' });
    if (!tselBar.hidden) placeTselBar(pv);
  }

  function placeTselBar(pv) {
    const f = tsel.runs[0], l = tsel.runs[tsel.runs.length - 1];
    const [, top] = toScreen(pv, f.x, f.y), [, bot] = toScreen(pv, l.x, l.y + l.h);
    const x0 = Math.min(...tsel.runs.map(r => toScreen(pv, r.x, 0)[0])), x1 = Math.max(...tsel.runs.map(r => toScreen(pv, r.x + r.w, 0)[0]));
    const bw = tselBar.offsetWidth, bh = tselBar.offsetHeight;
    let y = top - bh - 22; // above, clear of the start pin's knob
    if (y < 6) y = bot + 22; // no room above: below
    y = clamp(y, 6, Math.max(6, vpRect.height - bh - 6));
    Object.assign(tselBar.style, { left: clamp((x0 + x1) / 2 - bw / 2, 4, Math.max(4, vpRect.width - bw - 4)) + 'px', top: y + 'px' });
  }

  const tselText = () => tsel ? selText(tsel.group, tsel.a, tsel.b) : '';
  async function tselCopy() {
    const t = tselText();
    if (!t) return;
    try { await navigator.clipboard.writeText(t); toast(t.length > 40 ? 'Copied' : `Copied "${t}"`, 1600); } catch { toast('This browser would not copy the text.'); }
    clearTextSel();
  }
  const webOpen = url => { window.open(url, '_blank', 'noopener,noreferrer'); clearTextSel(); };

  function showTselBar() {
    const t = tselText(), all = tsel.a === 0 && tsel.b === tsel.group.words.length - 1;
    const b = (label, icon, fn, k) => h('button', { class: 'btn sm tsel-btn', type: 'button', onclick: fn, 'data-k': k || '' }, h('span', { class: 'mi-ic', html: icon }), label);
    ansJob++;
    tselAns.hidden = true;
    tselAns.replaceChildren();
    if (tsel && tsel.group.kind === 'hw' && t) {
      tselHw.replaceChildren(
        h('span', { class: 'tsel-hw-lbl' }, 'Read as'),
        h('span', { class: 'tsel-hw-txt' }, t)
      );
      tselHw.hidden = false;
    } else {
      tselHw.hidden = true;
      tselHw.replaceChildren();
    }
    tselBtns.replaceChildren(...[
      b('Copy', I.copy, () => tselCopy()),
      b('Translate', I.translate, () => tselAnswer('tr'), 'tr'),
      b('Meaning', I.book, () => tselAnswer('mean'), 'mean'),
      b('Search', I.search, () => tselAnswer('search'), 'search'),
      b('Ask AI', I.sparkle, () => tselAnswer('ask'), 'ask'),
      'speechSynthesis' in window ? b('Read aloud', I.play, () => speak(t)) : null,
      ...(mayRecord() ? voiceMenu(tselSpot).filter(m => m.label !== 'Record a call').map(m => b(m.label === 'Record voice note' ? 'Record' : m.label, m.icon, () => { m.onClick(); clearTextSel(); })) : []),
      navigator.share ? b('Share', I.share, () => { navigator.share({ text: t }).catch(() => {}); }) : null,
      !all ? b('Select all', I.lasso, () => { tsel.a = 0; tsel.b = tsel.group.words.length - 1; drawTextSel(); showTselBar(); }) : null
    ].filter(Boolean));
    tselBar.hidden = false;
    rePlaceTsel();
  }
  const rePlaceTsel = () => { const pv = tsel && pvs.find(v => v.page === tsel.page); if (pv) placeTselBar(pv); };

  function speak(t, lang) {
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(t);
      if (lang) u.lang = /^(hi|mr|bn|gu|pa|ta|te|kn|ml|or|ur|ne|sa|en)$/.test(lang) ? lang + '-IN' : lang;
      speechSynthesis.speak(u);
    } catch { toast('This browser cannot read aloud.'); }
  }

  // vB20/vB21: translate, meaning, and search (Google via Gemini + Wikipedia with Copy image) inside the same box.
  let ansJob = 0;
  async function tselAnswer(kind, opts = {}) {
    const t = tselText();
    if (!t) return;
    const my = ++ansJob;
    const btnKey = kind === 'wiki' ? 'search' : kind;
    for (const x of tselBtns.children) x.classList.toggle('on', x.getAttribute('data-k') === btnKey);
    const head = h('div', { class: 'tsel-ans-head' }), body = h('div', { class: 'tsel-ans-body' }, h('span', { class: 'tsel-wait' }, 'Looking it up…')), foot = h('div', { class: 'tsel-ans-foot' });
    tselAns.replaceChildren(head, body, foot);
    tselAns.hidden = false;
    const btn = (label, fn) => h('button', { class: 'btn sm', type: 'button', onclick: fn }, label);
    const copy = s => btn('Copy', async () => { try { await navigator.clipboard.writeText(s); db.setMeta('clipT', 0).catch(() => {}); toast('Copied', 1400); } catch { toast('This browser would not copy the text.'); } });
    const copyImg = async url => {
      let blobP;
      try {
        blobP = imagePngBlob(url);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobP })]);
        db.setMeta('clipT', 0).catch(() => {});
        toast('Picture copied', 1400);
      } catch {
        try {
          const png = await (blobP || imagePngBlob(url));
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
          db.setMeta('clipT', 0).catch(() => {});
          toast('Picture copied', 1400);
        } catch {
          toast('This browser would not copy the picture.');
        }
      }
    };
    // The search result's picture put straight on the page (no clipboard: on the iPad reading it back often fails).
    const addImg = async url => {
      const pv = (tsel && pvs.find(p => p.page === tsel.page)) || currentPv();
      try { await insertImageBlob(pv, await imagePngBlob(url), null, null); } catch { toast('The picture could not be loaded.'); }
    };
    const by = s => h('span', { class: 'tsel-by' }, s);
    const curPageId = () => (tsel && tsel.page && tsel.page.id) || currentPv()?.page?.id || null;
    const google = q => btn('Open in Google', () => webOpen('https://www.google.com/search?q=' + encodeURIComponent(q)));
    const ctx = () => selText(tsel.group, Math.max(0, tsel.a - 25), Math.min(tsel.group.words.length - 1, tsel.b + 25));
    const engine = opts.engine || (kind === 'wiki' ? 'wiki' : 'google');
    rePlaceTsel();
    try {
      if (kind === 'tr') {
        const to = prefs.tlang || 'hi';
        const pick = h('select', { class: 'inp sm tsel-lang', 'aria-label': 'Language', onchange: () => { prefs.tlang = pick.value; savePrefs(); tselAnswer('tr'); } }, LANGS.map(([c, n]) => h('option', { value: c }, n)));
        pick.value = to;
        head.replaceChildren(h('b', null, 'Translate into'), pick);
        const r = await translate(t, to, { pageId: curPageId(), skipCache: !!opts.skipCache });
        if (my !== ansJob) return;
        body.replaceChildren(h('div', { class: 'tsel-big', lang: to }, r.text));
        foot.replaceChildren(...[
          by(r.by),
          r.cached ? h('span', { class: 'tsel-cached' }, 'Cached') : null,
          r.cached ? btn('Refresh live', () => tselAnswer('tr', { ...opts, skipCache: true })) : null,
          copy(r.text),
          'speechSynthesis' in window ? btn('Read aloud', () => speak(r.text, to)) : null,
          btn('Google Translate', () => webOpen(`https://translate.google.com/?sl=auto&tl=${encodeURIComponent(to)}&op=translate&text=${encodeURIComponent(t)}`))
        ].filter(Boolean));
      } else if (kind === 'mean') {
        head.replaceChildren(h('b', null, opts.ai ? 'Meaning in this passage' : 'Meaning'));
        const r = opts.ai ? { text: await askAi('meaning', t, { context: ctx() }), by: 'Gemini' } : await meaning(t, ctx(), { pageId: curPageId(), skipCache: !!opts.skipCache });
        if (my !== ansJob) return;
        if (r.senses) {
          const say = r.audio ? btn('▶ Hear it', () => { try { new Audio(r.audio).play().catch(() => speak(r.word, 'en')); } catch { speak(r.word, 'en'); } }) : null;
          body.replaceChildren(
            h('div', { class: 'tsel-word' }, h('b', null, r.word), r.sound ? h('span', { class: 'tsel-sound' }, r.sound) : null, say),
            ...r.senses.map(sn => h('div', { class: 'tsel-sense' }, h('i', null, sn.kind),
              h('ol', null, sn.defs.map(d => h('li', null, d.d, d.ex ? h('div', { class: 'tsel-ex' }, '“' + d.ex + '”') : null))))));
          const plain = r.senses.map(sn => sn.kind + ': ' + sn.defs.map(d => d.d).join(' / ')).join('\n');
          foot.replaceChildren(by(r.by), copy(plain), btn('Meaning in this passage (AI)', () => tselAnswer('mean', { ai: true })), google('meaning of ' + t));
        } else {
          body.replaceChildren(h('div', { class: 'tsel-text' }, r.text));
          foot.replaceChildren(...[
            by(r.by),
            r.cached ? h('span', { class: 'tsel-cached' }, 'Cached') : null,
            r.cached ? btn('Refresh live', () => tselAnswer('mean', { ...opts, skipCache: true })) : null,
            copy(r.text),
            google('meaning of ' + t)
          ].filter(Boolean));
        }
      } else {
        const setTabs = cur => {
          const tab = (label, eng) => h('button', {
            class: 'btn sm tsel-tab' + (cur === eng ? ' on' : ''),
            type: 'button',
            onclick: () => tselAnswer('search', { engine: eng, explicit: true })
          }, label);
          head.replaceChildren(h('b', null, 'Search'), h('div', { class: 'tsel-tabs' }, tab('Google', 'google'), tab('Wikipedia', 'wiki')));
        };
        const showWiki = async (fellBack = false) => {
          setTabs('wiki');
          const r = await wiki(t);
          if (my !== ansJob) return;
          const note = fellBack ? h('div', { class: 'tsel-note' }, 'Google search did not answer just now — showing Wikipedia.') : '';
          if (!r) {
            body.replaceChildren(note, h('span', { class: 'tsel-wait' }, 'Nothing on Wikipedia for this.'));
            foot.replaceChildren(google(t));
          } else {
            body.replaceChildren(note, r.img ? h('img', { class: 'tsel-img', src: r.img, alt: '' }) : '', h('b', { class: 'tsel-title' }, r.title), h('div', { class: 'tsel-text' }, r.text));
            foot.replaceChildren(
              by('Wikipedia'),
              copy(r.title + '\n' + r.text),
              (r.img && !readOnly) ? btn('Add picture to page', () => addImg(r.img)) : '',
              (r.img && navigator.clipboard && window.ClipboardItem) ? btn('Copy image', () => copyImg(r.img)) : '',
              btn('Read on Wikipedia', () => webOpen(r.url)),
              google(t)
            );
          }
        };
        if (engine === 'wiki') {
          await showWiki(false);
        } else if (kind === 'ask') {
          const presets = [
            ['Explain simply', 'Explain this simply for a student.'],
            ['Summarize', 'Summarize this clearly in 2 to 4 short sentences.'],
            ['Key points', 'List the main key points clearly.'],
            ['Quiz me', 'Create 2 short study quiz questions with answers based on this.']
          ];
          let activeQ = opts.question || presets[0][1];
          const inp = h('input', { class: 'inp sm tsel-q', type: 'text', placeholder: 'Ask anything about this…', value: opts.custom || '' });
          const ansOut = h('div', { class: 'tsel-ask-out' }, h('span', { class: 'tsel-wait' }, 'Thinking…'));
          const chipEls = presets.map(([lbl, q]) => h('button', {
            class: 'btn sm tsel-tab' + (activeQ === q ? ' on' : ''), type: 'button',
            onclick: () => { inp.value = ''; runAsk(q); }
          }, lbl));
          head.replaceChildren(h('b', null, 'Ask AI'), h('div', { class: 'tsel-ask-chips' }, chipEls));
          const form = h('form', {
            class: 'tsel-ask-form',
            onsubmit: e => { e.preventDefault(); const q = inp.value.trim(); if (q) runAsk(q); }
          }, inp, h('button', { class: 'btn sm', type: 'submit' }, 'Ask'));
          body.replaceChildren(form, ansOut);
          const runAsk = async q => {
            const qJob = ++ansJob;
            activeQ = q;
            chipEls.forEach((el, idx) => el.classList.toggle('on', presets[idx][1] === q));
            ansOut.replaceChildren(h('span', { class: 'tsel-wait' }, 'Thinking…'));
            foot.replaceChildren();
            rePlaceTsel();
            try {
              const r = await askQuestion(t, q, { context: ctx() });
              if (qJob !== ansJob) return;
              ansOut.replaceChildren(h('div', { class: 'tsel-text' }, r.text));
              foot.replaceChildren(by(r.by), copy(r.text), 'speechSynthesis' in window ? btn('Read aloud', () => speak(r.text)) : '');
            } catch (err) {
              if (qJob !== ansJob) return;
              const off = !navigator.onLine || (err && err.message === 'offline');
              ansOut.replaceChildren(h('span', { class: 'tsel-err' }, off ? 'No internet. Ask AI needs a connection.' : 'Could not get an answer just now.'));
              foot.replaceChildren(btn('Try again', () => runAsk(q)));
            }
            rePlaceTsel();
          };
          await runAsk(activeQ);
        } else {
          setTabs('google');
          try {
            const r = await webSearch(t, ctx());
            if (my !== ansJob) return;
            const srcs = r.sources && r.sources.length
              ? h('div', { class: 'tsel-srcs' }, r.sources.map(s =>
                h('a', { class: 'tsel-src', href: s.url, target: '_blank', rel: 'noopener noreferrer' },
                  h('span', { class: 'tsel-src-title' }, s.title),
                  s.host ? h('span', { class: 'tsel-src-host' }, s.host) : null)))
              : '';
            const noLive = r.grounded === false ? h('div', { class: 'tsel-note' }, 'Google does not allow live web search on your free AI key right now, so this answer is from Gemini without web links. Tap "Open in Google" for live results.') : '';
            body.replaceChildren(noLive, h('div', { class: 'tsel-text' }, r.text), srcs);
            foot.replaceChildren(by(r.by), copy(r.text), google(t));
          } catch (ge) {
            if (my !== ansJob) return;
            if (!navigator.onLine || (ge && ge.message === 'offline') || opts.explicit) throw ge;
            await showWiki(true);
          }
        }
      }
    } catch (e) {
      if (my !== ansJob) return;
      const off = !navigator.onLine || (e && e.message === 'offline');
      body.replaceChildren(h('span', { class: 'tsel-err' }, off ? 'No internet. This needs a connection.' : 'Could not get an answer just now. Try again, or open it in Google.'));
      foot.replaceChildren(
        btn('Try again', () => tselAnswer(kind, opts)),
        (btnKey === 'search' && engine === 'google' && !off) ? btn('Try Wikipedia', () => tselAnswer('search', { engine: 'wiki', explicit: true })) : '',
        google(kind === 'mean' ? 'meaning of ' + t : t)
      );
    }
    rePlaceTsel();
  }

  function openCanvasContextMenu(clientX, clientY) {
    if (readOnly) return;
    measure();
    const pv = pvAt(clientX, clientY);
    if (!pv || !pv.page) return;
    const [px, py] = toPage(pv, clientX, clientY);
    const it = topItemAt(pv.page, px, py);

    let hwWord = '';
    if (it && it.t === 'tx') {
      hwWord = it.s;
    } else if (it && it.t === 's' && pv.page.hw && pv.page.hw.r) {
      for (const r of pv.page.hw.r) {
        if (r.ids && r.ids.includes(it.id)) {
          hwWord = r.t || '';
          break;
        }
        if (r.w) {
          for (const w of r.w) {
            if (w.ids && w.ids.includes(it.id)) {
              hwWord = w.t || '';
              break;
            }
          }
        }
        if (hwWord) break;
      }
    }

    const items = [
      {
        label: 'Paste here',
        icon: I.paste,
        onClick: () => pasteAt(pv, px, py)
      }
    ];

    if (hwWord) {
      const snippet = hwWord.length > 20 ? hwWord.slice(0, 20) + '…' : hwWord;
      items.push(
        '-',
        {
          label: `Copy "${snippet}"`,
          icon: I.copy,
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(hwWord);
              toast(`Copied "${snippet}"`);
            } catch {
              toast(`Could not copy text`);
            }
          }
        },
        {
          label: `Translate "${snippet}"`,
          icon: I.translate,
          onClick: () => {
            window.open(`https://translate.google.com/?sl=auto&text=${encodeURIComponent(hwWord)}`, '_blank', 'noopener,noreferrer');
          }
        },
        {
          label: `Look up "${snippet}"`,
          icon: I.search,
          onClick: () => {
            window.open(`https://en.wiktionary.org/wiki/${encodeURIComponent(hwWord)}`, '_blank', 'noopener,noreferrer');
          }
        }
      );
    }

    items.push(
      '-',
      {
        label: 'Add text here',
        icon: I.text,
        onClick: () => {
          startText(pv, null, px, py);
        }
      },
      {
        label: 'Add sticky note',
        icon: I.edit,
        onClick: () => {
          const note = { id: uid(), t: 'nt', x: Math.round(px), y: Math.round(py), w: 180, fs: 14, c: prefs.noteColor || '#fdf7c4', s: '', z: nextZ(), m: Date.now() };
          addItems(pv.page, [note]);
          pushUndo({ pageId: pv.page.id, add: [note], remove: [] });
          dirty(pv.page);
          paintInk(pv);
          boxStart(pv, note, 'nt');
        }
      },
      ...(mayRecord() ? voiceMenu(() => voiceSpot(pv, px, py)) : []),
      {
        label: 'Insert picture/photo',
        icon: I.image,
        onClick: () => {
          pendingInsertPos = { pv, x: px, y: py };
          fileInp.click();
        }
      },
      {
        label: 'Ask AI about this page',
        icon: I.sparkle,
        onClick: () => askPageAiDialog(pv)
      }
    );

    if (it) {
      items.push(
        '-',
        {
          label: 'Select with Lasso',
          icon: I.lasso,
          onClick: () => {
            setTool('lasso');
            setSel(pv, [it]);
          }
        },
        {
          label: 'Duplicate',
          icon: I.pages,
          onClick: () => {
            const copy = { ...R.transformItem(it, 1, 0, 0, 14, 14), id: uid(), z: nextZ() };
            addItems(pv.page, [copy]);
            pushUndo({ pageId: pv.page.id, add: [copy], remove: [] });
            dirty(pv.page);
            paintInk(pv);
            setTool('lasso');
            setSel(pv, [copy]);
          }
        },
        {
          label: 'Delete',
          icon: I.trash,
          danger: true,
          onClick: () => {
            removeItems(pv.page, [it]);
            pushUndo({ pageId: pv.page.id, remove: [it], add: [] });
            dirty(pv.page);
            paintInk(pv);
          }
        }
      );
    }

    const anchor = {
      getBoundingClientRect: () => ({
        left: clientX,
        right: clientX,
        top: clientY,
        bottom: clientY,
        width: 0,
        height: 0
      })
    };
    popMenu(anchor, items);
  }

  function rotateSel() {
    if (!sel) return;
    const b = sel.b, cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const old = sel.items;
    replaceSel(old, old.map(it => R.rotateItem(it, cx, cy)));
  }

  // The selected area as a picture (paper and everything on it), to save, share or copy.
  async function selPicture() {
    if (!sel) return;
    const { pv, b } = sel, pg = pv.page;
    const x = clamp(b.x, 0, pg.w), y = clamp(b.y, 0, pg.h), w = Math.min(pg.w, b.x + b.w) - x, hgt = Math.min(pg.h, b.y + b.h) - y;
    if (w < 2 || hgt < 2) return;
    const k = Math.min(4, 2600 / Math.max(w, hgt));
    const whole = document.createElement('canvas');
    await R.renderPageTo(pg, whole, pg.w * k);
    const c = document.createElement('canvas');
    c.width = Math.round(w * k);
    c.height = Math.round(hgt * k);
    c.getContext('2d').drawImage(whole, -Math.round(x * k), -Math.round(y * k));
    const blob = await new Promise(res => c.toBlob(res, 'image/png'));
    if (!blob) { toast('Could not make the picture.'); return; }
    const name = safeName(doc.title) + ' selection.png';
    const file = new File([blob], name, { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    const actions = [{ label: 'Download', onClick: () => { downloadBlob(blob, name); } }];
    if (navigator.clipboard && window.ClipboardItem) {
      actions.push({
        label: 'Copy', onClick: async () => {
          try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); toast('Picture copied'); } catch { toast('This browser would not copy the picture. Use Download.'); }
        }
      });
    }
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      actions.push({ label: 'Share', primary: true, onClick: async () => { try { await navigator.share({ files: [file] }); } catch { /* cancelled */ } } });
    }
    modal({
      title: 'Selection as a picture', wide: true,
      body: h('div', { class: 'crop-wrap' }, h('img', { class: 'shot', src: url })),
      actions, onClose: () => setTimeout(() => URL.revokeObjectURL(url), 2000)
    });
  }

  function recolorSel(color) {
    if (!sel) return;
    const old = sel.items;
    replaceSel(old, old.map(it => (it.t === 'im' ? it : { ...it, c: color, m: Date.now() })));
  }

  // Crop a picture: drag the corners of the frame over the whole original image.
  async function cropDialog(it) {
    const src = await R.loadImage(it.a);
    if (!src) { toast('That picture has not finished downloading yet.'); return; }
    const old = it.cr || [0, 0, 1, 1];
    let [l, t, w, hh] = old;
    const box = h('div', { class: 'crop-box' }, ['nw', 'ne', 'sw', 'se'].map(c => h('div', { class: 'crop-h ' + c, 'data-c': c })));
    const stage = h('div', { class: 'crop-stage' }, h('img', { class: 'crop-img', src: src.src, draggable: false }), box);
    const show = () => Object.assign(box.style, { left: l * 100 + '%', top: t * 100 + '%', width: w * 100 + '%', height: hh * 100 + '%' });
    show();
    let drag = null;
    stage.addEventListener('pointerdown', e => {
      const c = e.target.getAttribute('data-c');
      if (!c && e.target !== box) return;
      e.preventDefault();
      try { stage.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      const r = stage.getBoundingClientRect();
      drag = { c: c || 'move', x: e.clientX, y: e.clientY, l, t, w, hh, rw: r.width, rh: r.height };
    });
    stage.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = (e.clientX - drag.x) / drag.rw, dy = (e.clientY - drag.y) / drag.rh, min = 0.05;
      let x0 = drag.l, y0 = drag.t, x1 = drag.l + drag.w, y1 = drag.t + drag.hh;
      if (drag.c === 'move') {
        const mx = clamp(dx, -x0, 1 - x1), my = clamp(dy, -y0, 1 - y1);
        x0 += mx; x1 += mx; y0 += my; y1 += my;
      } else {
        if (drag.c[1] === 'w') x0 = clamp(x0 + dx, 0, x1 - min); else x1 = clamp(x1 + dx, x0 + min, 1);
        if (drag.c[0] === 'n') y0 = clamp(y0 + dy, 0, y1 - min); else y1 = clamp(y1 + dy, y0 + min, 1);
      }
      l = x0; t = y0; w = x1 - x0; hh = y1 - y0;
      show();
    });
    const drop = () => { drag = null; };
    stage.addEventListener('pointerup', drop);
    stage.addEventListener('pointercancel', drop);
    const apply = () => {
      if (!sel || sel.items.length !== 1 || sel.items[0] !== it) return;
      const r2 = v => Math.round(v * 100) / 100, r4 = v => Math.round(v * 1e4) / 1e4;
      const odd = (it.r || 0) % 2; // turned on its side: the box's width shows the picture's height
      const ux = (odd ? it.h : it.w) / old[2], uy = (odd ? it.w : it.h) / old[3]; // page units per whole picture: it keeps its size on the page
      const nu = { ...it, x: r2(it.x + (l - old[0]) * ux), y: r2(it.y + (t - old[1]) * uy), w: r2(w * ux), h: r2(hh * uy), m: Date.now() };
      if (it.r) { // a rotated picture stays centred where it was
        nu.w = r2(odd ? hh * uy : w * ux);
        nu.h = r2(odd ? w * ux : hh * uy);
        nu.x = r2(it.x + it.w / 2 - nu.w / 2);
        nu.y = r2(it.y + it.h / 2 - nu.h / 2);
      }
      if (l < 0.002 && t < 0.002 && w > 0.998 && hh > 0.998) delete nu.cr; else nu.cr = [r4(l), r4(t), r4(w), r4(hh)];
      replaceSel([it], [nu]);
    };
    modal({
      title: 'Crop picture',
      wide: true,
      body: h('div', { class: 'crop-wrap' }, stage),
      actions: [
        { label: 'Whole picture', onClick: () => { l = 0; t = 0; w = 1; hh = 1; show(); return false; } },
        { label: 'Cancel' },
        { label: 'Crop', primary: true, onClick: apply }
      ]
    });
  }

  function buildSelBar() {
    const one = sel.items.length === 1 ? sel.items[0] : null;
    const kids = [];
    let selHwText = '';
    if (sel.pv.page.hw && sel.pv.page.hw.r) {
      const texts = [];
      for (const r of sel.pv.page.hw.r) {
        if (r.ids && r.ids.some(id => sel.ids.has(id)) && r.t) {
          texts.push(r.t);
        }
      }
      selHwText = texts.join(' ').trim();
    }
    if (sel.items.some(it => it.t !== 'im')) {
      const notes = sel.items.every(it => it.t === 'nt' || it.t === 'vo');
      kids.push(h('button', {
        class: 'ic', type: 'button', title: 'Colour', html: I.palette,
        onclick: e => {
          let close = () => {};
          close = popover(e.currentTarget, h('div', { class: 'swrow' }, (notes ? NOTE_COLORS : PEN_COLORS.concat(HL_COLORS.slice(0, 3))).map(c =>
            h('button', { class: 'sw', type: 'button', style: { '--c': c }, onclick: () => { close(); if (notes) { prefs.noteColor = c; savePrefs(); } recolorSel(c); } }))));
        }
      }));
    }
    if (one && one.t === 'tx') {
      kids.push(h('button', {
        class: 'ic', type: 'button', title: 'Edit text', html: I.edit,
        onclick: () => { const pv = sel.pv; clearSel(); startText(pv, one); }
      }));
    }
    if (one && one.t === 'nt') {
      kids.push(h('button', {
        class: 'ic', type: 'button', title: one.fo ? 'Open the note' : 'Type in the note', html: I.edit,
        onclick: () => { const pv = sel.pv; if (one.fo) { replaceSel([one], [(() => { const o = { ...one, m: Date.now() }; delete o.fo; return o; })()]); return; } clearSel(); boxStart(pv, one, 'nt'); }
      }));
    }
    if (one && one.t === 'vo') kids.push(h('button', { class: 'ic', type: 'button', title: 'Play', html: I.play, onclick: () => { const pv = sel.pv; clearSel(); playVoice(pv, one); } }));
    if (one && one.t === 'tb') {
      kids.push(h('button', { class: 'ic', type: 'button', title: 'Type in the cells', html: I.edit, onclick: () => { const pv = sel.pv; clearSel(); boxStart(pv, one, 'tb', 0, 0); } }));
    }
    kids.push(h('button', { class: 'ic' + (sel.items.some(pageLink) ? ' on-link' : ''), type: 'button', title: 'Link', html: I.link, onclick: linkDialog }));
    kids.push(h('button', {
      class: 'ic' + (sel.items.some(it => it.tg) ? ' on-link' : ''), type: 'button', title: 'Tag', html: I.tag,
      onclick: e => popMenu(e.currentTarget, [
        ...Object.keys(TAGS).map(k => ({ label: TAGS[k].n, icon: I.tag, onClick: () => tagSel(k) })),
        '-', { label: 'No tag', icon: I.close, onClick: () => tagSel(null) }
      ])
    }));
    if (one && one.t === 'im') {
      kids.push(h('button', { class: 'ic', type: 'button', title: 'Crop', html: I.crop, onclick: () => cropDialog(one) }));
      if (!readOnly) kids.push(h('button', { class: 'ic', type: 'button', title: 'Photo size', html: I.image, onclick: () => resizePhoto(one) }));
    }
    if (selHwText) {
      kids.push(h('button', {
        class: 'ic', type: 'button', title: 'Copy handwriting as text', html: I.copy,
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(selHwText);
            toast('Copied text: "' + (selHwText.length > 25 ? selHwText.slice(0, 25) + '…' : selHwText) + '"');
          } catch {
            toast('Could not copy text');
          }
        }
      }));
    }
    kids.push(
      h('button', { class: 'ic', type: 'button', title: 'Copy', html: I.copy, onclick: () => copySel(false) }),
      h('button', { class: 'ic', type: 'button', title: 'Rotate', html: I.rotate, onclick: rotateSel }),
      h('button', { class: 'ic danger', type: 'button', title: 'Delete', html: I.trash, onclick: deleteSel }),
      h('button', {
        class: 'ic', type: 'button', title: 'More', html: I.more,
        onclick: e => popMenu(e.currentTarget, [
          pageLink(one) ? { label: 'Follow the link', icon: I.link, onClick: () => followItemLink(one.lk) } : null,
          selHwText ? {
            label: 'Translate handwriting',
            icon: I.translate,
            onClick: () => {
              window.open('https://translate.google.com/?sl=auto&text=' + encodeURIComponent(selHwText), '_blank', 'noopener,noreferrer');
            }
          } : null,
          selHwText ? {
            label: 'Copy as text',
            icon: I.copy,
            onClick: async () => {
              await navigator.clipboard.writeText(selHwText);
              toast('Copied handwriting as text');
            }
          } : null,
          { label: 'Cut', icon: I.cut, onClick: () => copySel(true) },
          { label: 'Duplicate', icon: I.pages, onClick: duplicateSel },
          { label: 'Save as element', icon: I.element, onClick: saveElement },
          { label: 'Level the writing', icon: I.level, onClick: levelSel },
          { label: 'Align and tidy', icon: I.align, onClick: () => alignMenu() },
          { label: 'Save as a picture', icon: I.image, onClick: selPicture },
          one && one.t === 'nt' ? { label: one.fo ? 'Open the note' : 'Fold the note away', icon: I.note, onClick: () => { const o = { ...one, m: Date.now() }; if (one.fo) delete o.fo; else o.fo = 1; replaceSel([one], [o]); } } : null,
          ...(one && one.t === 'tb' ? [
            '-',
            { label: 'Add a row', icon: I.plus, onClick: () => reshapeTable(1, 0) },
            { label: 'Add a column', icon: I.plus, onClick: () => reshapeTable(0, 1) },
            { label: 'Remove last row', icon: I.close, onClick: () => reshapeTable(-1, 0) },
            { label: 'Remove last column', icon: I.close, onClick: () => reshapeTable(0, -1) },
            { label: one.hd ? 'Plain first row' : 'Shade the first row', icon: I.table, onClick: () => { const o = { ...one, m: Date.now() }; if (one.hd) delete o.hd; else o.hd = 1; replaceSel([one], [o]); } }
          ] : [])
        ].filter(Boolean))
      }));
    selBar.replaceChildren(...kids);
  }

  function positionOverlays() {
    if (sel) {
      const b = sel.b;
      const [sx, sy] = toScreen(sel.pv, b.x + sel.dx, b.y + sel.dy);
      const w = b.w * sel.k * scale, hgt = b.h * sel.k * scale;
      const ang = sel.ang || 0;
      Object.assign(selBox.style, {
        left: sx + 'px', top: sy + 'px', width: w + 'px', height: hgt + 'px',
        transform: ang ? `rotate(${ang}rad)` : 'none',
        transformOrigin: `${w / 2}px ${hgt / 2}px`
      });
      const bw = selBar.offsetWidth || 150;
      const by = sy - 84 > 4 ? sy - 84 : Math.min(vpRect.height - 50, sy + hgt + 16);
      Object.assign(selBar.style, { left: clamp(sx + w / 2 - bw / 2, 4, Math.max(4, vpRect.width - bw - 4)) + 'px', top: by + 'px' });
    }
    if (textEd) {
      const [sx, sy] = toScreen(textEd.pv, textEd.x, textEd.y);
      Object.assign(textEd.ta.style, {
        left: sx + 'px', top: sy + 'px', width: textEd.w * scale + 'px',
        fontSize: textEd.fs * scale + 'px', color: textEd.color
      });
      growText();
    }
    if (boxEd) {
      const b = boxEd, ta = b.ta, [sx, sy] = toScreen(b.pv, b.x, b.y);
      Object.assign(ta.style, { left: sx + 'px', top: sy + 'px', width: b.w * scale + 'px', fontSize: b.fs * scale + 'px' });
      if (b.kind === 'nt') {
        ta.style.padding = R.NOTE_PAD * scale + 'px';
        ta.style.height = 'auto';
        ta.style.height = Math.max(ta.scrollHeight, b.w * 0.7 * scale) + 'px';
      } else {
        ta.style.padding = `${3 * scale}px ${4 * scale}px`;
        ta.style.height = b.h * scale + 'px';
      }
    }
    if (zw) {
      const [sx, sy] = toScreen(zw.pv, zw.x, zw.y);
      Object.assign(zframe.style, { left: sx + 'px', top: sy + 'px', width: zw.w * scale + 'px', height: zw.h * scale + 'px' });
    }
    if (ruler) positionRuler();
    positionSpellMarks();
    positionTextSel();
    positionLiveCursors();
  }

  // --- tape: a strip that hides what is under it until it is tapped
  function tempTape(a) {
    const t = prefs.tape;
    return { t: 'tp', x1: a.x0, y1: a.y0, x2: a.x1, y2: a.y1, c: t.color, w: t.size };
  }

  function moveTape(e) {
    const a = action;
    let [x, y] = toPage(a.pv, e.clientX, e.clientY);
    // Nearly level or nearly upright strips are straightened.
    const dx = x - a.x0, dy = y - a.y0;
    if (Math.abs(dy) < Math.abs(dx) * 0.09) y = a.y0; else if (Math.abs(dx) < Math.abs(dy) * 0.09) x = a.x0;
    a.x1 = x;
    a.y1 = y;
    nextLive(() => { clearLive(); R.drawItem(a.c, tempTape(a)); });
  }

  function endTape(a) {
    clearLive();
    live.classList.remove('plain');
    const pv = a.pv, page = pv.page;
    if (!a.far || Math.hypot(a.x1 - a.x0, a.y1 - a.y0) < 6) { // a tap: show or hide what an existing strip covers
      const tp = topItemAt(page, a.x0, a.y0, 'tp');
      if (tp) toggleTape(pv, tp);
      return;
    }
    const r2 = v => Math.round(v * 100) / 100;
    const s = tempTape(a);
    const it = { ...s, x1: r2(s.x1), y1: r2(s.y1), x2: r2(s.x2), y2: r2(s.y2), id: uid(), z: nextZ(), m: Date.now() };
    addItems(page, [it]);
    queueInk(pv);
    pushUndo({ pageId: page.id, add: [it], remove: [] });
    dirty(page);
  }

  function toggleTape(pv, tp) {
    const nu = { ...tp, m: Date.now() };
    if (tp.o) delete nu.o; else nu.o = 1;
    removeItems(pv.page, [tp]);
    addItems(pv.page, [nu]);
    pushUndo({ pageId: pv.page.id, remove: [tp], add: [nu] });
    queueInk(pv);
    dirty(pv.page);
  }

  // A tap that is not for drawing: open or close a strip of tape, or follow a PDF link. Returns true if it did something.
  function tapThing(pv, x, y) {
    const lk = itemLinkAt(pv, x, y);
    if (lk) { followItemLink(lk); return true; }
    const vo = topItemAt(pv.page, x, y, 'vo');
    if (vo) { playVoice(pv, vo); return true; }
    const nt = topItemAt(pv.page, x, y, 'nt');
    if (nt) { if (sel && sel.ids.has(nt.id)) clearSel(); toggleFold(pv, nt); return true; }
    const tp = topItemAt(pv.page, x, y, 'tp');
    if (tp) { toggleTape(pv, tp); return true; }
    const ln = linkAt(pv, x, y);
    if (ln) { followLink(pv, ln); return true; }
    return false;
  }

  // --- laser pointer: a glowing trail that fades by itself and is never saved
  function laserPt(e) { return [(e.clientX - vpRect.left - tx) / scale, (e.clientY - vpRect.top - ty) / scale]; }

  function beginLaser(e) {
    const a = action;
    a.ls = { p: laserPt(e), end: 0, c: prefs.laser.color };
    laser.strokes.push(a.ls);
    if (!laser.raf) laser.raf = requestAnimationFrame(laserFrame);
  }

  function moveLaser(e) {
    const [x, y] = laserPt(e);
    action.ls.p.push(x, y);
  }

  function laserFrame() {
    laser.raf = 0;
    if (destroyed) return;
    const d = Math.min(window.devicePixelRatio || 1, 2), W = Math.round(vpRect.width * d), H = Math.round(vpRect.height * d);
    if (laserCv.width !== W || laserCv.height !== H) { laserCv.width = W; laserCv.height = H; }
    const c = laserCv.getContext('2d'), now = performance.now();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, H);
    laser.strokes = laser.strokes.filter(s => !s.end || now - s.end < 900);
    if (!laser.strokes.length) { laserCv.width = laserCv.height = 0; return; }
    c.setTransform(d * scale, 0, 0, d * scale, d * tx, d * ty);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    for (const s of laser.strokes) {
      const P = s.p, n = P.length;
      c.globalAlpha = s.end ? 1 - (now - s.end) / 900 : 1;
      c.beginPath();
      c.moveTo(P[0], P[1]);
      for (let i = 2; i < n; i += 2) c.lineTo(P[i], P[i + 1]);
      if (n === 2) c.lineTo(P[0] + 0.01, P[1]);
      c.shadowColor = s.c;
      c.shadowBlur = 12 * d;
      c.strokeStyle = s.c;
      c.lineWidth = 5 / scale;
      c.stroke();
      c.shadowBlur = 0;
      c.strokeStyle = 'rgba(255,255,255,.85)';
      c.lineWidth = 1.6 / scale;
      c.stroke();
      if (!s.end) { // the dot under the pen
        c.fillStyle = s.c;
        c.shadowColor = s.c;
        c.shadowBlur = 16 * d;
        c.beginPath();
        c.arc(P[n - 2], P[n - 1], 5 / scale, 0, 6.2832);
        c.fill();
        c.shadowBlur = 0;
      }
    }
    c.globalAlpha = 1;
    laser.raf = requestAnimationFrame(laserFrame);
  }

  // --- PDF links and table of contents
  function loadLinks(pv) {
    if (pv.links !== undefined || !pv.page.pdf || pv.page.tpl) return;
    pv.links = null;
    const pb = R.pdfBox(pv.page);
    pageLinks(pv.page.pdf.a, pv.page.pdf.i).then(l => { pv.links = l.map(k => ({ ...k, x: k.x + pb.x, y: k.y + pb.y })); }, () => { pv.links = undefined; });
  }

  function linkAt(pv, x, y) {
    return (pv.links && pv.links.find(l => x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h)) || null;
  }

  function gotoPdfPage(aid, i) {
    const k = pages.findIndex(p => p.pdf && p.pdf.a === aid && p.pdf.i === i);
    if (k >= 0) scrollToPage(k); else toast('That page is not in this notebook.');
  }

  async function followLink(pv, ln) {
    if (ln.url) {
      if (!/^(https?:|mailto:)/i.test(ln.url)) return;
      if (await confirmBox('Open this link?', ln.url, 'Open')) window.open(ln.url, '_blank', 'noopener');
      return;
    }
    gotoPdfPage(pv.page.pdf.a, await resolveDest(pv.page.pdf.a, ln.dest));
  }

  function openOutlines() {
    panelTab = 'outlines';
    if (!panelOpen) togglePanel();
    else buildPanel();
  }
  function outlineDialog() {
    openOutlines();
  }

  // --- find: typed text, page names and the text of PDF pages
  function openFind() {
    findBar.hidden = false;
    findInp.focus();
    findInp.select();
    if (findInp.value && !find) runFind();
  }

  function closeFind() {
    findTok++;
    find = null;
    findBar.hidden = true;
    findLbl.textContent = '';
    for (const m of world.querySelectorAll('.fmark')) m.remove();
  }

  async function runFind() {
    const tok = ++findTok, q = findInp.value.trim().toLowerCase();
    find = null;
    for (const m of world.querySelectorAll('.fmark')) m.remove();
    if (!q) { findLbl.textContent = ''; return; }
    const hits = [], list = [...pages];
    for (let n = 0; n < list.length; n++) {
      const pg = list[n];
      if ((pg.title || '').toLowerCase().includes(q)) hits.push({ pg, rects: [] });
      for (const it of pg.items) {
        const s = it.t === 'vo' ? voiceWords(it) : it.t === 'tx' || it.t === 'nt' ? it.s || '' : it.t === 'tb' ? (it.cells || []).map(r => r.join(' ')).join(' ') : '';
        if (s && s.toLowerCase().includes(q)) hits.push({ pg, rects: [R.bounds(it)] });
      }
      if (hwOn()) {
        try {
          const hwHits = await matchPage(pg, q);
          if (tok !== findTok) return;
          for (const hh of hwHits) {
            const strokes = pg.items.filter(it => hh.ids.includes(it.id));
            if (strokes.length) {
              const b = R.unionBounds(strokes);
              hits.push({ pg, rects: [b], hw: true });
            }
          }
        } catch { /* page not indexed yet */ }
      }
      if (!pg.pdf || pg.tpl) continue;
      try {
        const t = await pageText(pg.pdf.a, pg.pdf.i);
        if (tok !== findTok) return;
        const pb = R.pdfBox(pg);
        for (const rects of textMatches(t, q)) hits.push({ pg, rects: rects.map(k => ({ ...k, x: k.x + pb.x, y: k.y + pb.y })) });
      } catch { /* that PDF is not on this device yet */ }
      if (n % 15 === 14) {
        findLbl.textContent = `Searching ${n + 1}/${list.length}`;
        await new Promise(r => setTimeout(r));
        if (tok !== findTok) return;
      }
    }
    find = { q, hits, cur: -1 };
    showFindMarks();
    if (!hits.length) { findLbl.textContent = 'No results'; return; }
    // Start with the first match on or after the page being looked at.
    const at = pvs.indexOf(currentPv());
    const first = hits.findIndex(hh => pages.indexOf(hh.pg) >= at);
    find.cur = (first < 0 ? 0 : first) - 1;
    findStep(1);
  }

  // Matches are marked with boxes placed inside the page elements, so they move and zoom with the page.
  function showFindMarks() {
    for (const m of world.querySelectorAll('.fmark')) m.remove();
    if (!find) return;
    let made = 0;
    find.hits.forEach((hit, n) => {
      hit.els = [];
      const pv = pvs.find(v => v.page === hit.pg);
      if (!pv || made > 1500) return;
      for (const r of hit.rects) {
        const m = h('div', {
          class: 'fmark' + (n === find.cur ? ' cur' : ''),
          style: { left: r.x / hit.pg.w * 100 + '%', top: r.y / hit.pg.h * 100 + '%', width: r.w / hit.pg.w * 100 + '%', height: r.h / hit.pg.h * 100 + '%' }
        });
        pv.el.append(m);
        hit.els.push(m);
        made++;
      }
    });
  }

  function findStep(d) {
    if (!find || !find.hits.length) return;
    const n = find.hits.length, old = find.hits[find.cur];
    if (old && old.els) for (const m of old.els) m.classList.remove('cur');
    find.cur = (find.cur + d + n) % n;
    const hit = find.hits[find.cur];
    if (hit.els) for (const m of hit.els) m.classList.add('cur');
    findLbl.textContent = `${find.cur + 1} / ${n}`;
    const i = pages.indexOf(hit.pg);
    if (i < 0) return;
    scrollToPage(i);
    const r = hit.rects[0];
    if (!r) return;
    // Bring the match itself into view if the top of the page did not show it.
    const [sx, sy] = toScreen(pvs[i], r.x, r.y);
    let moved = false;
    if (sy < 70 || sy > vpRect.height - 90) { ty += vpRect.height / 3 - sy; moved = true; }
    if (sx < 16 || sx > vpRect.width - 60) { tx += vpRect.width / 3 - sx; moved = true; }
    if (moved) applyView();
  }

  // The pages panel search also looks inside PDF pages; their text is read once, in the background.
  function warmText() {
    if (!textWarm) {
      textWarm = (async () => {
        for (const pg of [...pages]) {
          if (!pg.pdf || pg.tpl || destroyed) continue;
          try { pdfText.set(pg.id, (await pageText(pg.pdf.a, pg.pdf.i)).s); } catch { /* not downloaded yet */ }
        }
        if (panelOpen && !destroyed && panelQ.trim()) fillPanel();
      })();
    }
  }

  // --- ruler: lies on the page; pen and highlighter strokes started beside it run straight along its edge
  function toggleRuler() {
    if (ruler) { ruler.el.remove(); ruler = null; return; }
    measure();
    const cv = h('canvas'), lbl = h('span', { class: 'ruler-lbl' });
    const el = h('div', { class: 'ruler' }, cv, lbl, h('div', { class: 'ruler-rot a', 'data-rot': 'a' }), h('div', { class: 'ruler-rot b', 'data-rot': 'b' }));
    ruler = { x: (vpRect.width / 2 - tx) / scale, y: (vpRect.height / 2 - ty) / scale, ang: 0, el, cv, lbl, s: 0 };
    overlay.insertBefore(el, selBox);
    let drag = null;
    el.addEventListener('pointerdown', e => {
      // The hand that rests on the ruler while the pen draws along it must not push it away.
      if (e.pointerType === 'touch' && ((action && action.ptype === 'pen') || performance.now() - lastPenT < PALM_MS)) return;
      e.preventDefault();
      measure();
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      drag = { id: e.pointerId, rot: e.target.getAttribute('data-rot'), x: e.clientX, y: e.clientY };
    });
    el.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id || !ruler) return;
      if (drag.rot) {
        const cx = ruler.x * scale + tx + vpRect.left, cy = ruler.y * scale + ty + vpRect.top;
        let a = Math.atan2(e.clientY - cy, e.clientX - cx) + (drag.rot === 'a' ? Math.PI : 0);
        const step = Math.PI / 12, near = Math.round(a / step) * step; // click into place every 15 degrees
        if (Math.abs(a - near) < 0.035) a = near;
        ruler.ang = Math.atan2(Math.sin(a), Math.cos(a));
      } else {
        ruler.x += (e.clientX - drag.x) / scale;
        ruler.y += (e.clientY - drag.y) / scale;
        drag.x = e.clientX;
        drag.y = e.clientY;
      }
      positionRuler();
    });
    const drop = e => { if (drag && e.pointerId === drag.id) drag = null; };
    el.addEventListener('pointerup', drop);
    el.addEventListener('pointercancel', drop);
    positionRuler();
  }

  // Shows the angle, or the length of the line being drawn along the edge.
  function rulerLabel(len) {
    let deg = Math.round(-ruler.ang * 180 / Math.PI);
    deg = ((deg % 180) + 180) % 180;
    const txt = len != null ? `${Math.round(len * MM)} mm` : `${deg}°`;
    if (ruler.lbl.textContent !== txt) ruler.lbl.textContent = txt;
  }

  function positionRuler() {
    const r = ruler, w = RULER_L * scale, hh = RULER_W * scale;
    const cx = r.x * scale + tx, cy = r.y * scale + ty;
    Object.assign(r.el.style, { width: w + 'px', height: hh + 'px', left: cx - w / 2 + 'px', top: cy - hh / 2 + 'px', transform: `rotate(${r.ang}rad)` });
    if (!(action && action.rule)) rulerLabel();
    if (r.s === scale || zooming) return;
    // Tick marks: true millimetres at any zoom.
    r.s = scale;
    const d = Math.min(window.devicePixelRatio || 1, 4096 / w), c = r.cv.getContext('2d');
    r.cv.width = Math.max(1, Math.round(w * d));
    r.cv.height = Math.max(1, Math.round(hh * d));
    c.setTransform(d * scale, 0, 0, d * scale, 0, 0);
    const mm = 1 / MM, fine = mm * scale >= 3;
    c.strokeStyle = c.fillStyle = '#33363d';
    c.lineWidth = 0.5;
    c.beginPath();
    for (let i = 0; i <= 170; i += fine ? 1 : 5) {
      const x = i * mm, len = i % 10 === 0 ? 9 : i % 5 === 0 ? 6.5 : 4;
      c.moveTo(x, 0); c.lineTo(x, len);
      c.moveTo(x, RULER_W); c.lineTo(x, RULER_W - len);
    }
    c.stroke();
    c.font = '7px system-ui, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'top';
    for (let cm = 1; cm < 17; cm++) c.fillText(String(cm), cm * 10 * mm, 10.5);
  }

  // Is the pointer just outside one of the ruler's long edges? Returns the line to follow, in the page's units.
  function ruleFor(pv, cx, cy, size) {
    const r = ruler, cos = Math.cos(r.ang), sin = Math.sin(r.ang);
    const wx = (cx - vpRect.left - tx) / scale - r.x, wy = (cy - vpRect.top - ty) / scale - r.y;
    const lx = wx * cos + wy * sin, ly = -wx * sin + wy * cos; // along and across the ruler
    if (Math.abs(lx) > RULER_L / 2 + 12 / scale) return null;
    const out = Math.abs(ly) - RULER_W / 2;
    if (out < -3 / scale || out > 22 / scale) return null;
    const off = (ly < 0 ? -1 : 1) * (RULER_W / 2 + size / 2 + 0.4); // the ink lies against the edge, not under it
    return { px: r.x - sin * off - pv.x, py: r.y + cos * off - pv.y, ux: cos, uy: sin };
  }

  function onRule(l, x, y) {
    const t = (x - l.px) * l.ux + (y - l.py) * l.uy;
    return [l.px + l.ux * t, l.py + l.uy * t];
  }

  // --- zoom window: write large at the bottom of the screen, the ink lands small on the page
  function toggleZoom(on = !zw) {
    if (!on) {
      if (action && action.map) cancelAction();
      if (zw && zw.pdfC) zw.pdfC.width = zw.pdfC.height = 0;
      zcv.width = zcv.height = zlive.width = zlive.height = 0; // give the window's canvas memory back
      zw = null;
      zpan = null;
      zwin.hidden = true;
      zframe.hidden = true;
      drawTray(); // the tray comes back once the zoom window is closed
      applyView();
      return;
    }
    if (zw) return;
    commitText();
    measure();
    const pv = currentPv(), pg = pv.page;
    zwin.hidden = false;
    zframe.hidden = false;
    const [vx, vy] = toPage(pv, vpRect.left + 24, vpRect.top + vpRect.height * 0.2);
    zw = { pv, x: clamp(vx, 0, pg.w), y: clamp(vy, 0, pg.h), w: clamp(pg.w * 0.45, 100, pg.w), h: 0, zs: 1, d: 1, rect: null, home: 0, pdfC: null, pdfKey: '', pdfAsk: '', tok: 0 };
    drawTray(); // the tray gives the bottom of the screen to the zoom window
    zoomLayout();
    zw.home = zw.x;
    zoomReveal();
  }

  const zxf = c => { const k = zw.zs * zw.d; c.setTransform(k, 0, 0, k, -zw.x * k, -zw.y * k); };
  const zmap = (cx, cy) => [zw.x + (cx - zw.rect.left) / zw.zs, zw.y + (cy - zw.rect.top) / zw.zs];

  function zliveCtx() {
    const c = zlive.getContext('2d');
    zxf(c);
    c.globalAlpha = 1;
    c.setLineDash([]);
    return c;
  }

  function zoomClamp() {
    const pg = zw.pv.page;
    zw.x = clamp(zw.x, 0, Math.max(0, pg.w - zw.w));
    zw.y = clamp(zw.y, 0, Math.max(0, pg.h - zw.h));
  }

  // Size the window's canvases and work out how much of the page it shows.
  function zoomLayout() {
    if (!zw) return;
    const r = zpad.getBoundingClientRect();
    if (!r.width || !r.height) return;
    zw.rect = r;
    zw.zs = r.width / zw.w;
    zw.h = r.height / zw.zs;
    zoomClamp();
    zw.d = Math.min(window.devicePixelRatio || 1, 2.5);
    const W = Math.round(r.width * zw.d), H = Math.round(r.height * zw.d);
    if (zcv.width !== W || zcv.height !== H) { zcv.width = zlive.width = W; zcv.height = zlive.height = H; }
    zlive.classList.toggle('mul', !R.paperOf(zw.pv.page).dark);
    zoomPaint();
    positionOverlays();
  }

  function queueZoom() {
    if (!zw || rafZoom) return;
    rafZoom = requestAnimationFrame(() => { rafZoom = 0; if (zw && !destroyed) zoomPaint(); });
  }

  function zoomPaint() {
    if (!zw || !zcv.width) return;
    const z = zw, pg = z.pv.page, k = z.zs * z.d, c = zcv.getContext('2d');
    const clip = { x: z.x, y: z.y, w: z.w, h: z.h };
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, zcv.width, zcv.height);
    zxf(c);
    R.drawPaper(c, pg);
    if (pg.pdf) {
      const pb = R.pdfBox(pg), key = [pg.id, z.x, z.y, z.w, z.h, k, pb.x, pb.y].join();
      if (z.pdfKey === key && z.pdfC) {
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.drawImage(z.pdfC, 0, 0);
        zxf(c);
      } else if (z.pdfAsk !== key) {
        z.pdfAsk = key;
        const tok = ++z.tok;
        renderPdfPage(pg.pdf.a, pg.pdf.i, k, () => zw !== z || tok !== z.tok, { ...clip, x: clip.x - pb.x, y: clip.y - pb.y })
          .then(cv => {
            if (!cv) return;
            if (zw !== z || tok !== z.tok) { cv.width = cv.height = 0; return; }
            if (z.pdfC) z.pdfC.width = z.pdfC.height = 0;
            z.pdfC = cv; z.pdfKey = key; zoomPaint();
          })
          .catch(err => console.warn('PDF render for the zoom window failed', err));
      }
    }
    R.drawImages(c, pg.items, null, clip);
    if (!R.paperOf(pg).dark) c.globalCompositeOperation = 'multiply';
    R.drawItems(c, pg.items, null, false, clip);
    c.globalCompositeOperation = 'source-over';
    R.drawTapes(c, pg.items, null, clip);
  }

  // Keep the frame where it can be seen, above the zoom window.
  function zoomReveal() {
    const [sx, sy] = toScreen(zw.pv, zw.x, zw.y);
    const visH = vpRect.height - zwin.offsetHeight, fh = zw.h * scale, fw = zw.w * scale;
    let moved = false;
    if (sy + fh > visH - 8) { ty -= sy + fh - visH + 28; moved = true; } else if (sy < 8) { ty += 28 - sy; moved = true; }
    if (sx + fw > vpRect.width - 4) { tx -= sx + fw - vpRect.width + 16; moved = true; } else if (sx < 4) { tx += 16 - sx; moved = true; }
    if (moved) applyView(); else positionOverlays();
  }

  function zoomMoved() {
    zoomClamp();
    queueZoom();
    zoomReveal();
  }

  function zoomMove(f) {
    if (!zw) return;
    zw.x += zw.w * f;
    zoomMoved();
  }

  function zoomNewline() {
    if (!zw) return;
    zw.x = zw.home;
    zw.y += zw.h * 0.5;
    zoomMoved();
  }

  function zDown(e) {
    if (!zw || readOnly || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    commitText();
    zw.rect = zpad.getBoundingClientRect();
    try { zpad.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    const now = performance.now();
    if (e.pointerType === 'pen') {
      lastPenT = now;
      if (!penSeen) { penSeen = true; prefs.penSeen = true; savePrefs(); }
      zpan = null;
      if (action && action.ptype === 'pen' && (action.tool === 'pen' || action.tool === 'hl')) endAction(null);
      else if (action) cancelAction();
    } else if (e.pointerType === 'touch') {
      if ((action && action.ptype === 'pen') || now - lastPenT < PALM_MS) return; // resting hand
      if (!fingerDraws()) { zpan = { id: e.pointerId, x: e.clientX, y: e.clientY }; return; } // fingers slide the window along
    }
    if (action) return;
    const erasing = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) || e.button === 2 || (e.buttons & 2));
    const tool = erasing ? 'eraser' : prefs.tool;
    if (!ZOOM_TOOLS.includes(tool)) { toast('The zoom window works with the pen, highlighter and eraser.'); return; }
    startAction(e, tool, zmap);
  }

  function zMove(e) {
    if (e.pointerType === 'pen') lastPenT = performance.now();
    if (!zw) return;
    if (zpan && zpan.id === e.pointerId) {
      zw.x -= (e.clientX - zpan.x) / zw.zs;
      zw.y -= (e.clientY - zpan.y) / zw.zs;
      zpan.x = e.clientX;
      zpan.y = e.clientY;
      zoomClamp();
      queueZoom();
      positionOverlays();
      return;
    }
    if (!action || !action.map || action.pid !== e.pointerId) return;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
    if (evs && evs.length > 1) for (const ev of evs) actionMove(ev); else actionMove(e);
  }

  function zUp(e) {
    if (e.pointerType === 'pen') lastPenT = performance.now();
    if (zpan && zpan.id === e.pointerId) { zpan = null; if (zw) zw.home = zw.x; return; }
    if (!action || !action.map || action.pid !== e.pointerId) return;
    if (e.type !== 'pointercancel') endAction(e);
    else if (action.ptype !== 'touch' && (action.tool === 'pen' || action.tool === 'hl')) endAction(null);
    else cancelAction();
  }

  // The frame on the page: its grip moves it, its corner changes how much the window magnifies.
  function frameDrag(handle, resize) {
    let d = null;
    handle.addEventListener('pointerdown', e => {
      if (!zw) return;
      e.preventDefault();
      try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      d = { id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    handle.addEventListener('pointermove', e => {
      if (!d || e.pointerId !== d.id || !zw) return;
      const dx = (e.clientX - d.x) / scale, dy = (e.clientY - d.y) / scale;
      d.x = e.clientX;
      d.y = e.clientY;
      if (resize) {
        zw.w = clamp(zw.w + dx, 60, zw.pv.page.w - zw.x);
        zoomLayout();
      } else {
        zw.x += dx;
        zw.y += dy;
        zoomClamp();
        zw.home = zw.x;
        queueZoom();
        positionOverlays();
      }
    });
    const drop = e => { if (d && e.pointerId === d.id) d = null; };
    handle.addEventListener('pointerup', drop);
    handle.addEventListener('pointercancel', drop);
  }
  frameDrag(zgrip, false);
  frameDrag(zsize, true);
  for (const [t, fn] of [['pointerdown', zDown], ['pointermove', zMove], ['pointerup', zUp], ['pointercancel', zUp]]) zpad.addEventListener(t, fn);

  // --- shapes
  function tempShape(a) {
    const t = prefs.shape;
    const s = { t: 'sh', k: t.kind, x1: a.x0, y1: a.y0, x2: a.x1, y2: a.y1, c: inkFor(a.pv, t.color), w: t.size };
    if (t.fill && (t.kind === 'rect' || t.kind === 'ellipse')) s.f = t.fill;
    return s;
  }

  function moveShape(e) {
    const a = action;
    let [x, y] = toPage(a.pv, e.clientX, e.clientY);
    if (e.shiftKey) {
      const dx = x - a.x0, dy = y - a.y0;
      if (prefs.shape.kind === 'rect' || prefs.shape.kind === 'ellipse') {
        const m = Math.max(Math.abs(dx), Math.abs(dy));
        x = a.x0 + Math.sign(dx || 1) * m;
        y = a.y0 + Math.sign(dy || 1) * m;
      } else {
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), len = Math.hypot(dx, dy);
        x = a.x0 + Math.cos(ang) * len;
        y = a.y0 + Math.sin(ang) * len;
      }
    }
    a.x1 = x;
    a.y1 = y;
    nextLive(() => { clearLive(); R.drawItem(a.c, tempShape(a)); });
  }

  function endShape(a) {
    clearLive();
    if (!a.far || Math.hypot(a.x1 - a.x0, a.y1 - a.y0) < 3) return;
    const r2 = v => Math.round(v * 100) / 100;
    const s = tempShape(a);
    const it = { ...s, x1: r2(s.x1), y1: r2(s.y1), x2: r2(s.x2), y2: r2(s.y2), id: uid(), z: nextZ(), m: Date.now() };
    const page = a.pv.page;
    addItems(page, [it]);
    if (a.pv.rs) {
      const c = a.pv.ink.getContext('2d');
      xf(c, a.pv);
      R.drawItem(c, it);
    }
    pushUndo({ pageId: page.id, add: [it], remove: [] });
    dirty(page);
  }

  // --- text
  function startText(pv, item, x, y) {
    commitText();
    clearSel();
    const t = prefs.text;
    const fs = item ? item.fs : t.size;
    const px = item ? item.x : clamp(x, 4, pv.page.w - 90);
    const py = item ? item.y : y - fs * R.LH / 2;
    const w = item ? item.w : clamp(pv.page.w - px - 16, 80, 340);
    const ta = h('textarea', { class: 'texted', spellcheck: false, rows: 1 });
    ta.value = item ? item.s : '';
    ta.style.lineHeight = String(R.LH);
    const st = item || t; // an existing box keeps its own style, a new one takes the tool bar's
    textEd = {
      pv, item: item || null, x: px, y: py, w, fs, color: item ? item.c : inkFor(pv, t.color), ta,
      b: !!st.b, i: !!st.i, u: !!st.u, ff: st.ff || 'sans', al: st.al || 'l'
    };
    overlay.append(ta);
    if (item) paintInk(pv);
    styleTa();
    ta.addEventListener('input', growText);
    ta.addEventListener('keydown', e => {
      if (e.key === 'Escape') commitText();
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) listEnter(e);
    });
    ta.focus();
    if (prefs.tool === 'text') renderOpts();
  }

  function styleTa() {
    const t = textEd;
    if (!t) return;
    Object.assign(t.ta.style, {
      fontFamily: R.FONTS[t.ff] || R.FONT, fontWeight: t.b ? '700' : '400', fontStyle: t.i ? 'italic' : 'normal',
      textDecoration: t.u ? 'underline' : 'none', textAlign: t.al === 'c' ? 'center' : t.al === 'r' ? 'right' : 'left'
    });
    positionOverlays();
  }

  // A tool bar choice for typed text: remembered for new boxes, and applied to the box being typed in.
  function textStyle(k, v) {
    if (!textEd || !textEd.item) { prefs.text[k] = v; savePrefs(); }
    if (textEd) {
      textEd[k === 'size' ? 'fs' : k] = v;
      styleTa();
      textEd.ta.focus();
    }
    renderOpts();
  }

  // Enter inside a list starts the next bullet, number or tick box; Enter on an empty one ends the list.
  const LIST_RE = /^(\s*)(•|-|\*|\[ ?\]|\[x\]|(\d+)[.)])\s+/;
  function listEnter(e) {
    const ta = textEd.ta, v = ta.value, at = ta.selectionStart, ls = v.lastIndexOf('\n', at - 1) + 1, line = v.slice(ls, at);
    const m = LIST_RE.exec(line);
    if (!m) return;
    e.preventDefault();
    if (m[0].length === line.length) ta.setRangeText('', ls, at, 'end');
    else ta.setRangeText('\n' + (m[3] ? m[0].replace(m[3], String(+m[3] + 1)) : m[0].replace('[x]', '[ ]')), at, ta.selectionEnd, 'end');
    growText();
  }

  // The List button: put a bullet in front of the line being typed, or take it away again.
  function toggleBullet() {
    if (!textEd) { toast('Tap the page to start typing first.'); return; }
    const ta = textEd.ta, v = ta.value, at = ta.selectionStart, ls = v.lastIndexOf('\n', at - 1) + 1;
    const m = LIST_RE.exec(v.slice(ls));
    if (m) ta.setRangeText('', ls, ls + m[0].length, 'preserve'); else ta.setRangeText('• ', ls, ls, 'end');
    ta.focus();
    growText();
  }

  function growText() {
    if (!textEd) return;
    const ta = textEd.ta;
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
  }

  // --- sticky notes and table cells: typed into a box laid over the item
  function boxStart(pv, item, kind, r, c) {
    commitText();
    clearSel();
    const ta = h('textarea', { class: 'texted boxed', spellcheck: false, rows: 1 });
    ta.style.fontFamily = R.FONT;
    ta.style.lineHeight = String(R.LH);
    let x, y, w, hh, fs, val;
    if (kind === 'nt') {
      x = item.x; y = item.y; w = item.w; hh = 0; fs = item.fs || 13; val = item.s || '';
      ta.style.background = item.c || '#ffe066';
      ta.style.color = '#26282c';
    } else {
      const cw = item.w / item.cl, rh = item.h / item.r;
      x = item.x + c * cw; y = item.y + r * rh; w = cw; hh = rh; fs = item.fs || 12; val = (item.cells && item.cells[r] && item.cells[r][c]) || '';
      ta.style.background = R.paperOf(pv.page).bg;
      ta.style.color = R.paperOf(pv.page).dark ? INK_ON_DARK : INK;
      ta.style.fontWeight = item.hd && !r ? '700' : '400';
    }
    ta.value = val;
    boxEd = { pv, item, kind, r, c, ta, x, y, w, h: hh, fs };
    overlay.append(ta);
    if (kind === 'nt') { paintInk(pv); }
    positionOverlays();
    ta.addEventListener('input', () => positionOverlays());
    ta.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); commitBox(); }
      else if (e.key === 'Tab' && kind === 'tb') { // next (or previous) cell
        e.preventDefault();
        const n = item.r * item.cl, at = r * item.cl + c, nx = (at + (e.shiftKey ? n - 1 : 1)) % n;
        const nu = commitBox();
        boxStart(pv, nu || item, 'tb', Math.floor(nx / item.cl), nx % item.cl);
      }
    });
    ta.focus();
  }

  // Returns the item as it is after the change.
  function commitBox() {
    const b = boxEd;
    if (!b) return null;
    boxEd = null;
    const v = b.ta.value.replace(/\s+$/, '');
    b.ta.remove();
    const pg = b.pv.page, old = b.item;
    if (!pg.items.includes(old)) { paintInk(b.pv); return null; } // removed meanwhile (undo, another device)
    let nu = null;
    if (b.kind === 'nt' && v !== (old.s || '')) nu = { ...old, s: v };
    if (b.kind === 'tb') {
      const cur = (old.cells && old.cells[b.r] && old.cells[b.r][b.c]) || '';
      if (v !== cur) {
        const cells = Array.from({ length: old.r }, (_, i) => Array.from({ length: old.cl }, (_, j) => (old.cells && old.cells[i] && old.cells[i][j]) || ''));
        cells[b.r][b.c] = v;
        nu = { ...old, cells };
      }
    }
    if (!nu) { paintInk(b.pv); return old; }
    removeItems(pg, [old]);
    addItems(pg, [nu]);
    pushUndo({ pageId: pg.id, remove: [old], add: [nu] });
    paintInk(b.pv);
    dirty(pg);
    return nu;
  }

  // A tap with the Text tool: type into a sticky note or table cell under it, edit typed text, or start new text.
  function textTap(pv, x, y) {
    const vo = topItemAt(pv.page, x, y, 'vo');
    if (vo) { playVoice(pv, vo); return; }
    for (let i = pv.page.items.length - 1; i >= 0; i--) {
      const it = pv.page.items[i];
      if (it.t !== 'nt' && it.t !== 'tb') continue;
      const b = R.bounds(it);
      if (x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) continue;
      if (it.t === 'nt') { if (it.fo) toggleFold(pv, it); else boxStart(pv, it, 'nt'); return; }
      boxStart(pv, it, 'tb', clamp(Math.floor((y - it.y) / (it.h / it.r)), 0, it.r - 1), clamp(Math.floor((x - it.x) / (it.w / it.cl)), 0, it.cl - 1));
      return;
    }
    startText(pv, topItemAt(pv.page, x, y, 'tx'), x, y);
  }

  // --- voice notes (voice.js)
  const guestDoc = () => !!(opts.liveShare || isGuestDoc(doc));
  const voiceCopy = it => (it.t === 'vo' ? pastedVoice(withShare(it, guestDoc()), pages) : it);
  const mayRecord = () => !readOnly; // a friend who may write may record too (vB30)
  const playVoice = (pv, it) => openVoice({ docId: doc.id, pageId: pv.page.id, it, edit: !readOnly, guest: guestDoc() });
  // A place for a new voice note: on the page, and not on top of another one.
  function voiceSpot(pv, x0, y0) {
    const pg = pv.page, W = 62, H = R.VOICE_H;
    let x = Math.round(clamp(x0, 4, pg.w - W - 4)), y = Math.round(clamp(y0, 4, pg.h - H - 4));
    const taken = () => pg.items.some(it => it.t === 'vo' && x < it.x + it.w && x + W > it.x && y < it.y + it.h && y + H > it.y);
    for (let n = 0; n < 40 && taken(); n++) { y += H + 4; if (y > pg.h - H - 4) { y = 4; x = Math.round(clamp(x - W - 6, 4, pg.w)); } }
    return { docId: doc.id, pageId: pg.id, x, y, guest: guestDoc() };
  }
  const voiceHost = {
    docId: doc.id,
    pages: () => pages,
    // The point of the page in the middle of the screen (vB34: a voice note remembers it, and the player goes there again).
    place() {
      if (destroyed || docGone || !pvs.length || document.hidden) return null;
      const pv = currentPv(), [x, y] = viewCentre(pv);
      return { pageId: pv.page.id, x: clamp(x, 0, pv.page.w), y: clamp(y, 0, pv.page.h) };
    },
    show(at, ms) {
      const pv = pvs.find(v => v.page.id === at.pageId);
      if (!pv || destroyed || action || pinch) return false;
      measure();
      const dock = document.querySelector('.vo-dock'), vw = vpRect.width, vh = vpRect.height;
      const free = Math.max(vh * 0.4, vh - (zw ? zwin.offsetHeight : 0) - (dock ? dock.offsetHeight : 0)); // the player does not lie over the lines
      const y1 = free / 2 - (pv.y + at.y) * scale;
      const across = !hz && Math.abs(at.x - pv.page.w / 2) < 8; // the whole width was on the screen: whoever is zoomed in stays at the side they chose
      const x1 = pv.page.w * scale > vw + 2 && !across ? vw / 2 - (pv.x + at.x) * scale : hz ? pageTx(pv) : tx;
      if (ms && Math.abs(y1 - ty) < vh * 1.5 && Math.abs(x1 - tx) < vw * 1.5) animateTo(x1, y1, ms);
      else { stopInertia(); tx = x1; ty = y1; applyView(); }
      return true;
    },
    change(pageId, id, fn, undoable) {
      const pg = pages.find(p => p.id === pageId);
      if (!pg || destroyed || docGone) return false;
      const old = pg.items.find(it => it.id === id) || null, nu = fitted(old, fn(old), pg.w);
      if (!old && !nu) return true;
      if (sel && sel.ids.has(id)) clearSel();
      if (old) removeItems(pg, [old]);
      if (nu) addItems(pg, [nu]);
      if (undoable) pushUndo({ pageId, remove: old && old.a ? [old] : [], add: nu ? [nu] : [] }); // never back to "still recording"
      const pv = pvs.find(v => v.page === pg);
      if (pv) queueInk(pv);
      dirty(pg);
      return true;
    }
  };
  // The microphone in the tool bar: a recording for the page on the screen, whatever is done meanwhile.
  function voiceTop() { const pv = currentPv(); return voiceSpot(pv, pv.page.w, viewCentre(pv)[1]); }
  // Beside the chosen words (hold-to-select opens its own bar on PDF text, so Record is there too).
  function tselSpot() {
    const pv = pvs.find(v => v.page === tsel.page) || currentPv(), l = tsel.runs[tsel.runs.length - 1];
    return voiceSpot(pv, l.x + l.w + 6, l.y + l.h / 2 - R.VOICE_H / 2);
  }
  function micTap(e) {
    const s = recState();
    if (!s && canRecordCall()) { // a computer: the owner looked for Record a call here (vB52)
      popMenu(e.currentTarget, [
        { label: 'Record my voice', icon: I.mic, onClick: () => startRecording(voiceTop()) },
        { label: 'Record a call', icon: I.mic, onClick: () => startRecording(voiceTop(), true) }
      ]);
      return;
    }
    if (!s) { startRecording(voiceTop()); return; }
    popMenu(e.currentTarget, [
      s === 'on' ? { label: 'Pause the recording', icon: I.pause, onClick: pauseRecording } : { label: 'Go on recording', icon: I.mic, onClick: resumeRecording },
      { label: 'Stop and save', icon: I.stop, onClick: () => stopRecording() }
    ]);
  }
  function drawMic() { micBtn.classList.toggle('rec', recState() === 'on'); micBtn.hidden = !mayRecord() && !recState(); }

  function toggleFold(pv, it) {
    const nu = { ...it };
    if (it.fo) delete nu.fo; else nu.fo = 1;
    removeItems(pv.page, [it]);
    addItems(pv.page, [nu]);
    pushUndo({ pageId: pv.page.id, remove: [it], add: [nu] });
    queueInk(pv);
    dirty(pv.page);
    return nu;
  }

  // New things placed in the middle of what is on screen.
  function viewCentre(pv) {
    measure();
    const vh = vpRect.height - (zw ? zwin.offsetHeight : 0);
    return toPage(pv, vpRect.left + vpRect.width / 2, vpRect.top + vh / 2);
  }

  function addNote() {
    commitText();
    const pv = currentPv(), pg = pv.page, [cx, cy] = viewCentre(pv), w = 150;
    const it = {
      id: uid(), t: 'nt', x: Math.round(clamp(cx - w / 2, 4, pg.w - w - 4)), y: Math.round(clamp(cy - 60, 4, pg.h - 110)),
      w, s: '', fs: 13, c: prefs.noteColor || NOTE_COLORS[0], z: nextZ(), m: Date.now()
    };
    addItems(pg, [it]);
    pushUndo({ pageId: pg.id, add: [it], remove: [] });
    queueInk(pv);
    dirty(pg);
    boxStart(pv, it, 'nt');
  }

  function addTable() {
    const rows = h('input', { class: 'inp', type: 'number', min: 1, max: 30, value: 3 });
    const cols = h('input', { class: 'inp', type: 'number', min: 1, max: 12, value: 3 });
    const hd = h('input', { type: 'checkbox', checked: true });
    modal({
      title: 'Insert a table',
      body: h('div', null,
        h('div', { class: 'row two' }, h('div', { class: 'field' }, h('label', null, 'Rows'), rows), h('div', { class: 'field' }, h('label', null, 'Columns'), cols)),
        h('label', { class: 'check' }, hd, 'Shade the first row as a heading'),
        h('p', { class: 'modal-text small' }, 'Type in a cell by tapping it with the Text tool (Tab moves to the next cell), or just write over it.')),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Insert', primary: true, onClick: () => {
            commitText();
            const r = clamp(parseInt(rows.value, 10) || 3, 1, 30), cl = clamp(parseInt(cols.value, 10) || 3, 1, 12);
            const pv = currentPv(), pg = pv.page, [cx, cy] = viewCentre(pv);
            const w = Math.min(pg.w - 40, cl * 110), hh = r * 28;
            const it = {
              id: uid(), t: 'tb', x: Math.round(clamp(cx - w / 2, 8, pg.w - w - 8)), y: Math.round(clamp(cy - hh / 2, 8, Math.max(8, pg.h - hh - 8))),
              w, h: hh, r, cl, cells: [], fs: 12, c: '#5c606a', z: nextZ(), m: Date.now(), ...(hd.checked ? { hd: 1 } : {})
            };
            addItems(pg, [it]);
            pushUndo({ pageId: pg.id, add: [it], remove: [] });
            queueInk(pv);
            dirty(pg);
            setTool('lasso');
            setSel(pv, [it]);
          }
        }
      ]
    });
  }

  // Add or remove a row or column of the selected table.
  function reshapeTable(dr, dc) {
    if (!sel || sel.items.length !== 1 || sel.items[0].t !== 'tb') return;
    const old = sel.items[0], r = old.r + dr, cl = old.cl + dc;
    if (r < 1 || cl < 1 || r > 40 || cl > 16) return;
    const cells = Array.from({ length: r }, (_, i) => Array.from({ length: cl }, (_, j) => (old.cells && old.cells[i] && old.cells[i][j]) || ''));
    replaceSel([old], [{ ...old, r, cl, cells, h: old.h / old.r * r, w: old.w / old.cl * cl, m: Date.now() }]);
  }

  // --- links: any item can point to a page (here or in another notebook) or a web address
  function itemLinkAt(pv, x, y) {
    const tol = 6 / scale;
    for (let i = pv.page.items.length - 1; i >= 0; i--) {
      const it = pv.page.items[i];
      if (!pageLink(it)) continue;
      const b = R.bounds(it);
      if (x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol) return it.lk;
    }
    return null;
  }

  // Open another notebook, keeping the side-by-side view if there is one.
  function openDoc(id, page) {
    const q = page ? '?p=' + page : '';
    if (split && id !== opts.other) location.hash = '#/d/' + (opts.pane === 0 ? id + '+' + opts.other : opts.other + '+' + id);
    else location.hash = '#/d/' + id + q;
  }

  async function followItemLink(lk) {
    if (lk.u) {
      if (!/^(https?:|mailto:)/i.test(lk.u)) return;
      if (await confirmBox('Open this link?', lk.u, 'Open')) window.open(lk.u, '_blank', 'noopener');
      return;
    }
    if (!lk.d || lk.d === doc.id) {
      const i = pages.findIndex(p => p.id === lk.p);
      if (i < 0) toast('The linked page is no longer in this notebook.'); else scrollToPage(i);
      return;
    }
    const d = await db.get('docs', lk.d);
    if (!d || d.deleted || d.trashed) { toast('The linked notebook is not in your library.'); return; }
    commitText();
    await flush().catch(saveFailed);
    const i = (d.pages || []).indexOf(lk.p);
    openDoc(d.id, i >= 0 ? i + 1 : 0);
  }

  async function linkDialog() {
    if (!sel) return;
    const items = sel.items, cur = items.find(pageLink);
    const st = { kind: cur ? (cur.lk.u ? 'url' : cur.lk.d && cur.lk.d !== doc.id ? 'doc' : 'page') : 'page', other: null };
    if (st.kind === 'doc') st.other = await db.get('docs', cur.lk.d);
    const pageNo = h('input', { class: 'inp', type: 'number', min: 1, value: '1' });
    if (cur && !cur.lk.u) {
      const list = st.kind === 'doc' && st.other ? st.other.pages : pages.map(p => p.id);
      const i = list.indexOf(cur.lk.p);
      if (i >= 0) pageNo.value = String(i + 1);
    }
    const url = h('input', { class: 'inp', type: 'url', placeholder: 'https://...', value: cur && cur.lk.u ? cur.lk.u : '' });
    const otherBtn = h('button', { class: 'btn', type: 'button' }, st.other ? st.other.title : 'Choose a notebook...');
    otherBtn.onclick = async () => { const d = await chooseNotebook('Link to a notebook', doc.id); if (d) { st.other = d; otherBtn.textContent = d.title; pageNo.value = '1'; } };
    const named = h('div', { class: 'chips' }, pages.map((p, i) => (p.title || p.bm) ? h('button', {
      class: 'chip sm', type: 'button', onclick: () => { pageNo.value = String(i + 1); }
    }, `${i + 1}${p.title ? ': ' + p.title : ' ★'}`) : null));
    const body = h('div');
    const draw = () => fill(body,
      seg([['page', 'Page here'], ['doc', 'Another notebook'], ['url', 'Web address']], st.kind, v => { st.kind = v; draw(); }),
      st.kind === 'url' ? h('div', { class: 'field' }, h('label', null, 'Web address'), url) : null,
      st.kind === 'doc' ? h('div', { class: 'field' }, h('label', null, 'Notebook'), otherBtn) : null,
      st.kind !== 'url' ? h('div', { class: 'field' }, h('label', null, 'Page number'), pageNo) : null,
      st.kind === 'page' && named.childElementCount ? h('div', { class: 'field' }, h('label', null, 'Named and bookmarked pages'), named) : null);
    draw();
    // A voice note keeps its own lk (its Drive copy): a page link is not put on it, nor is its Drive link taken away.
    const apply = lk => { const old = sel.items; replaceSel(old, old.map(it => { if (it.t === 'vo') return it; const o = { ...it, m: Date.now() }; if (lk) o.lk = lk; else delete o.lk; return o; })); };
    modal({
      title: 'Link', body,
      actions: [
        cur ? { label: 'Remove link', onClick: () => apply(null) } : null,
        { label: 'Cancel' },
        {
          label: 'Save', primary: true, onClick: () => {
            if (!sel) return;
            const n = parseInt(pageNo.value, 10) || 1;
            if (st.kind === 'url') {
              let u = url.value.trim();
              if (!u) { toast('Type a web address.'); return false; }
              if (!/^(https?:|mailto:)/i.test(u)) u = 'https://' + u;
              apply({ u });
            } else if (st.kind === 'doc') {
              if (!st.other) { toast('Choose a notebook first.'); return false; }
              const ids = st.other.pages || [];
              apply({ d: st.other.id, p: ids[clamp(n, 1, Math.max(1, ids.length)) - 1] || ids[0] });
            } else apply({ p: pages[clamp(n, 1, pages.length) - 1].id });
            toast('Linked. Tap it with a finger, or with the Laser tool, to follow it.', 3200);
          }
        }
      ].filter(Boolean)
    });
  }

  // --- saved elements: reusable bits (a diagram, a stamp, a signature), kept in a hidden notebook so they sync
  async function saveElement() {
    if (!sel) return;
    const name = await promptText('Save as an element', '', 'For example: signature, cell diagram');
    if (name == null) return;
    const u = R.unionBounds(sel.items), pad = 4;
    const items = sel.items.map(it => ({ ...R.transformItem(it, 1, 0, 0, pad - u.x, pad - u.y), id: uid() }));
    const page = newPage(null, { w: Math.ceil(u.w + 2 * pad), h: Math.ceil(u.h + 2 * pad) });
    page.items = items;
    page.title = name || 'Element';
    await addSysPage('elements', page);
    toast(`Saved "${page.title}". Find it under Insert > Saved elements.`, 3000);
  }

  async function elementsDialog() {
    const list = await sysPages('elements');
    if (!list.length) { toast('No saved elements yet. Select something with the Select tool, then More > Save as element.', 4000); return; }
    let m = null;
    const grid = h('div', { class: 'els' });
    const draw = items => grid.replaceChildren(...items.map(p => {
      const c = h('canvas', { class: 'el-c' });
      R.renderPageTo(p, c, Math.min(260, Math.max(60, p.w * 1.2))).catch(() => {});
      return h('div', { class: 'el' },
        h('button', { class: 'el-pick', type: 'button', title: 'Insert', onclick: () => { m.close(); placeItems(p.items); } }, c, h('span', null, p.title || 'Element')),
        h('button', {
          class: 'ic sm el-x', type: 'button', title: 'Remove', html: I.close, onclick: async () => {
            if (!await confirmBox('Remove element', `Remove "${p.title}" from your saved elements?`, 'Remove', true)) return;
            await removeSysPage('elements', p);
            const left = list.filter(x => x !== p);
            list.length = 0; list.push(...left);
            draw(list);
          }
        }));
    }));
    draw(list);
    m = modal({ title: 'Saved elements', wide: true, body: grid });
  }

  // --- the Insert menu
  function insertMenu(anchor) {
    popMenu(anchor, [
      { label: 'Picture', icon: I.image, onClick: () => fileInp.click() },
      { label: 'Scan with the camera', icon: I.scan, onClick: () => scanInp.click() },
      { label: 'Scan photos', icon: I.scan, onClick: () => scanMultiInp.click() },
      { label: 'Sticky note', icon: I.note, onClick: addNote },
      ...(mayRecord() ? voiceMenu(() => { const pv = currentPv(), [cx, cy] = viewCentre(pv); return voiceSpot(pv, cx - 30, cy - 12); }) : []),
      { label: 'Table', icon: I.table, onClick: addTable },
      { label: 'Saved elements', icon: I.element, onClick: elementsDialog },
      { label: 'Excerpt: copy part of this page', icon: I.crop, onClick: () => { setOneShot('excerpt'); toast('Drag a box around the part you want. It is copied as a picture that links back to this page.', 4200); } }
    ]);
  }

  // --- camera & gallery scans: auto-detect corners, straighten, align to A4
  async function scanFilesIntoNotebook(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const { promptScanPhotos } = await import('./scan.js');
    await promptScanPhotos(files, {
      mode: 'editor',
      docId: doc.id,
      onPages: async ({ assets, pages: added }) => {
        for (const a of assets) await R.loadImage(a.id);
        const cur = currentPv(), idx = pages.indexOf(cur.page);
        pages.splice(idx + 1, 0, ...added);
        for (const pg of added) dirtyPages.add(pg);
        structureChanged(idx + 1);
      }
    });
  }

  async function onScanFile() {
    const files = [...(scanInp.files || [])];
    scanInp.value = '';
    await scanFilesIntoNotebook(files);
  }

  async function onScanMultiFiles() {
    const files = [...(scanMultiInp.files || [])];
    scanMultiInp.value = '';
    await scanFilesIntoNotebook(files);
  }

  // --- this page as a picture, and printing
  function pictureDialog(blob, name, title) {
    const file = new File([blob], name, { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    const actions = [{ label: 'Download', onClick: () => { downloadBlob(blob, name); } }];
    if (navigator.clipboard && window.ClipboardItem) {
      actions.push({
        label: 'Copy', onClick: async () => {
          try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); toast('Picture copied'); } catch { toast('This browser would not copy the picture. Use Download.'); }
        }
      });
    }
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      actions.push({ label: 'Share', primary: true, onClick: async () => { try { await navigator.share({ files: [file] }); } catch { /* cancelled */ } } });
    }
    modal({
      title, wide: true,
      body: h('div', { class: 'crop-wrap' }, h('img', { class: 'shot', src: url })),
      actions, onClose: () => setTimeout(() => URL.revokeObjectURL(url), 2000)
    });
  }

  async function pagePicture() {
    commitText();
    const pv = currentPv(), pg = pv.page, k = Math.min(3, 2400 / Math.max(pg.w, pg.h));
    const c = document.createElement('canvas');
    await R.renderPageTo(pg, c, pg.w * k);
    const blob = await new Promise(res => c.toBlob(res, 'image/png'));
    if (!blob) { toast('Could not make the picture.'); return; }
    pictureDialog(blob, `${safeName(doc.title)} page ${pvs.indexOf(pv) + 1}.png`, 'This page as a picture');
  }

  function printDialog() {
    const cur = pvs.indexOf(currentPv());
    modal({
      title: 'Print',
      body: h('p', { class: 'modal-text' }, 'Pages are printed as they look on screen, one per sheet. For the best quality, Export as PDF and print that.'),
      actions: [
        { label: 'Cancel' },
        { label: `This page (${cur + 1})`, onClick: () => printPages([pages[cur]]) },
        { label: `All ${pages.length} pages`, primary: true, onClick: () => printPages(pages.slice()) }
      ]
    });
  }

  async function printPages(list) {
    commitText();
    const b = busy('Preparing to print...');
    const box = h('div', { id: 'print-root' });
    const urls = [];
    try {
      for (let n = 0; n < list.length; n++) {
        b.set(`Preparing to print... page ${n + 1} of ${list.length}`);
        const pg = list[n], c = document.createElement('canvas');
        await R.renderPageTo(pg, c, Math.min(1700, pg.w * 2.4));
        const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.92));
        c.width = c.height = 0;
        const u = URL.createObjectURL(blob);
        urls.push(u);
        box.append(h('img', { src: u, alt: '' }));
      }
      document.getElementById('print-root')?.remove();
      document.body.append(box);
      await Promise.all([...box.querySelectorAll('img')].map(i => i.decode().catch(() => {})));
    } catch (e) {
      b.done();
      box.remove();
      toast('Could not prepare the pages: ' + e.message);
      return;
    }
    b.done();
    const done = () => { box.remove(); urls.forEach(u => URL.revokeObjectURL(u)); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    setTimeout(done, 10 * 60e3); // in case "afterprint" never comes
    // The print window has to be opened by a tap of its own: iPad and phone browsers ignore a print request
    // that comes after the pages were prepared in the background.
    let started = false;
    modal({
      title: 'Ready to print',
      body: h('div', null,
        h('p', { class: 'modal-text' }, `${list.length} page${list.length === 1 ? ' is' : 's are'} ready.`),
        h('p', { class: 'modal-text small' }, 'If no print window opens on this device, use More > Export as PDF and print the PDF from the Files app or your PDF viewer.')),
      onClose: () => { if (!started) done(); },
      actions: [
        { label: 'Cancel' },
        {
          label: 'Print', primary: true, onClick: () => {
            started = true;
            if (typeof window.print !== 'function') { toast('This browser cannot print. Use Export as PDF and print that.', 5000); done(); return; }
            try { window.print(); } catch (e) { toast('Printing did not start: ' + e.message, 5000); done(); }
          }
        }
      ]
    });
  }

  // --- two notebooks side by side
  async function openBeside() {
    const d = await chooseNotebook(split ? 'Show a different notebook beside this one' : 'Open beside this notebook', doc.id);
    if (!d) return;
    commitText();
    await flush().catch(saveFailed);
    location.hash = '#/d/' + (split && opts.pane === 1 ? d.id + '+' + doc.id : doc.id + '+' + d.id);
  }

  function commitText() {
    commitBox();
    const te = textEd;
    if (!te) return;
    textEd = null;
    const s = te.ta.value.replace(/\s+$/, '');
    te.ta.remove();
    const page = te.pv.page;
    if (prefs.tool === 'text') renderOpts();
    const sty = { fs: te.fs, c: te.color }; // only the styles that are switched on are stored
    for (const k of ['b', 'i', 'u']) if (te[k]) sty[k] = 1;
    if (te.ff !== 'sans') sty.ff = te.ff;
    if (te.al !== 'l') sty.al = te.al;
    if (te.item) {
      const old = te.item, add = [];
      const same = s === old.s && old.fs === te.fs && old.c === te.color && !old.b === !te.b && !old.i === !te.i && !old.u === !te.u
        && (old.ff || 'sans') === te.ff && (old.al || 'l') === te.al;
      if (same) { paintInk(te.pv); return; }
      removeItems(page, [old]);
      if (s) {
        const nu = { ...old, s };
        for (const k of ['b', 'i', 'u', 'ff', 'al']) delete nu[k];
        Object.assign(nu, sty);
        addItems(page, [nu]);
        add.push(nu);
      }
      pushUndo({ pageId: page.id, remove: [old], add });
    } else if (s) {
      const r2 = v => Math.round(v * 100) / 100;
      const it = { id: uid(), t: 'tx', x: r2(te.x), y: r2(te.y), w: r2(te.w), s, ...sty, z: nextZ(), m: Date.now() };
      addItems(page, [it]);
      pushUndo({ pageId: page.id, add: [it], remove: [] });
    } else return;
    paintInk(te.pv);
    dirty(page);
  }

  // --- images
  async function onImageFile() {
    const file = fileInp.files[0];
    fileInp.value = '';
    if (!file) return;
    try {
      const asset = await pastePhoto(file), src = asset; // src.w, src.h: the size it is laid out by
      if (!asset) { pendingInsertPos = null; return; }
      const pv = (pendingInsertPos && pendingInsertPos.pv) || currentPv(), pg = pv.page;
      const f = Math.min(1, pg.w * 0.9 / src.w, pg.h * 0.8 / src.h);
      const iw = src.w * f, ih = src.h * f;
      measure();
      let ix = 0, iy = 0;
      if (pendingInsertPos && pendingInsertPos.x != null) {
        ix = clamp(pendingInsertPos.x, 8, Math.max(8, pg.w - iw - 8));
        iy = clamp(pendingInsertPos.y, 8, Math.max(8, pg.h - ih - 8));
        pendingInsertPos = null;
      } else {
        const [cx, cy] = toPage(pv, vpRect.left + vpRect.width / 2, vpRect.top + vpRect.height / 2);
        ix = clamp(cx - iw / 2, 8, Math.max(8, pg.w - iw - 8));
        iy = clamp(cy - ih / 2, 8, Math.max(8, pg.h - ih - 8));
      }
      const it = {
        id: uid(), t: 'im', a: asset.id,
        x: Math.round(ix),
        y: Math.round(iy),
        w: Math.round(iw), h: Math.round(ih), z: nextZ(), m: Date.now()
      };
      await R.loadImage(asset.id);
      addItems(pg, [it]);
      pushUndo({ pageId: pg.id, add: [it], remove: [] });
      dirty(pg);
      setTool('lasso');
      setSel(pv, [it]);
    } catch (err) {
      console.error(err);
      toast('That image could not be added: ' + ((err && err.message) || 'unknown reason'), 6000);
    }
  }

  async function loadBitmap(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await imgReady(img);
      return { img, w: img.naturalWidth, h: img.naturalHeight };
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 300000); // the scan dialog may still be drawing from it
    }
  }

  // ------------------------------------------------------------------ page management
  function structureChanged(focusIndex) {
    commitText();
    clearSel();
    doc.pages = pages.map(p => p.id);
    docDirty = true;
    rebuild();
    if (focusIndex != null) scrollToPage(focusIndex); else applyView();
    flush().catch(saveFailed);
    if (panelOpen) buildPanel();
  }

  async function addPageAfter(pv) {
    const src = pv.page;
    let tpl = src.template;
    // In daily journal: daily dashboard templates (focus, planner, braindump) are for page 1 of the day; subsequent pages of the same day automatically get 9mm ruled lines for study notes.
    if (doc.journal && src.day && (src.template === 'focus' || src.template === 'planner' || src.template === 'braindump')) {
      tpl = 'ruled';
    }
    // A page made from one of your own templates is followed by another of the same; a scanned or imported page is not.
    const o = src.tpl
      ? { w: src.w, h: src.h, template: tpl, paper: src.paper, pdf: src.pdf, bg: src.bg, tpl: src.tpl }
      : src.pdf || src.bg
        ? { w: src.w, h: src.h, template: doc.template, paper: doc.paper }
        : { w: src.w, h: src.h, template: tpl, paper: src.paper };
    const pg = newPage(doc.id, o);
    if (src.day) pg.day = src.day; // journal: a second page for the same day
    const i = pages.indexOf(src);
    pages.splice(i + 1, 0, pg);
    dirtyPages.add(pg);
    structureChanged(i + 1);
  }

  async function duplicatePage(i) {
    const src = pages[i], t = Date.now();
    const { hw, ...rest } = src; // its handwriting-search data names the old strokes: made afresh for the copy
    const pg = { ...rest, id: uid(), dels: {}, modified: t, items: src.items.map(it => ({ ...it, id: uid(), m: t })) };
    pages.splice(i + 1, 0, pg);
    dirtyPages.add(pg);
    structureChanged(i + 1);
  }

  async function deletePage(i) {
    if (pages.length === 1) { toast('A notebook needs at least one page.'); return; }
    commitText();
    await flush().catch(saveFailed);
    const pg = pages[i];
    pages.splice(i, 1);
    dirtyPages.delete(pg);
    gonePages.add(pg.id);
    verRecord([pg]);
    await trashPage(pg, doc, i);
    structureChanged(Math.min(i, pages.length - 1));
    toast(`Page ${i + 1} is in the bin for ${TRASH_DAYS} days`);
  }

  function movePage(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= pages.length) return;
    [pages[i], pages[j]] = [pages[j], pages[i]];
    structureChanged(j);
  }

  function movePageTo(i, j) {
    if (i === j) return;
    const [p] = pages.splice(i, 1);
    pages.splice(j, 0, p);
    structureChanged(j);
  }

  // Drag a page in the panel to a new place: hold it for a moment with a finger or pen, or just drag with the mouse.
  function dragCard(card, i) {
    let s = null;
    const cards = () => [...panelList.querySelectorAll('.thumb')];
    const begin = () => {
      s.on = true;
      s.line = h('div', { class: 'drop-line' });
      panelList.append(s.line);
      card.classList.add('drag');
      try { card.setPointerCapture(s.id); } catch { /* synthetic pointer */ }
      track(s.y0);
    };
    const track = y => {
      card.style.transform = `translateY(${y - s.y0}px) scale(.94)`;
      const pr = panel.getBoundingClientRect();
      if (y < pr.top + 44) panel.scrollTop -= 14; else if (y > pr.bottom - 44) panel.scrollTop += 14;
      const cs = cards();
      let to = cs.length;
      for (let k = 0; k < cs.length; k++) {
        if (cs[k] === card) continue;
        const r = cs[k].getBoundingClientRect();
        if (y < r.top + r.height / 2) { to = k; break; }
      }
      s.to = to;
      const last = cs[cs.length - 1];
      s.line.style.top = (to < cs.length ? cs[to].offsetTop : last.offsetTop + last.offsetHeight) - 7 + 'px';
    };
    card.addEventListener('pointerdown', e => {
      if (e.button || e.target.closest('button') || pickMode || panelQ.trim() || panelBm || pages.length < 2) return;
      const st = s = { id: e.pointerId, x0: e.clientX, y0: e.clientY, on: false, to: i, t: 0, mouse: e.pointerType === 'mouse', line: null };
      if (!st.mouse) st.t = setTimeout(() => { if (s === st && !st.on) begin(); }, 350);
    });
    card.addEventListener('pointermove', e => {
      if (!s || e.pointerId !== s.id) return;
      if (!s.on) {
        if (Math.hypot(e.clientX - s.x0, e.clientY - s.y0) <= 7) return;
        if (!s.mouse) { clearTimeout(s.t); s = null; return; } // moved before the hold: the finger is scrolling the list
        begin();
      }
      track(e.clientY);
    });
    const end = e => {
      if (!s || e.pointerId !== s.id) return;
      const d = s;
      s = null;
      clearTimeout(d.t);
      if (!d.on) return;
      card._dragged = true; // the click that follows is not a "go to this page"
      setTimeout(() => { card._dragged = false; }, 60);
      d.line.remove();
      card.classList.remove('drag');
      card.style.transform = '';
      if (e.type === 'pointerup') movePageTo(i, d.to > i ? d.to - 1 : d.to);
    };
    card.addEventListener('pointerup', end);
    card.addEventListener('pointercancel', end);
    card.addEventListener('touchmove', e => { if (s && s.on && e.cancelable) e.preventDefault(); }, { passive: false });
    card.addEventListener('contextmenu', e => { if (s) e.preventDefault(); });
  }

  // Pages that are part of an imported PDF or a scan keep their own background.
  const ownBg = p => (p.pdf || p.bg) && !p.tpl;

  async function templateDialog() {
    const pv = currentPv(), pg = pv.page;
    if (ownBg(pg)) { toast('Imported PDF pages and scans keep their own background.'); return; }
    const st = { template: pg.template, paper: pg.paper, all: false, custom: null };
    const all = h('input', { type: 'checkbox', onchange: e => { st.all = e.target.checked; } });
    const tp = templatePicker(pg.tpl ? null : st.template, () => st.paper, v => { st.template = v; st.custom = null; drawMine(); });
    // Your own templates: any PDF page or picture, kept in a hidden notebook so every device has them.
    const mine = h('div', { class: 'tpls' });
    const addInp = h('input', { type: 'file', accept: 'application/pdf,.pdf,image/*', hidden: true, onchange: async () => { const f = addInp.files[0]; addInp.value = ''; if (f && await addTemplate(f)) drawMine(); } });
    async function drawMine() {
      const list = await sysPages('templates');
      mine.replaceChildren(...list.map(t => {
        const c = h('canvas', { class: 'tpl-c' });
        R.renderPageTo(t, c, 132).catch(() => {});
        const b = h('button', {
          class: 'tpl' + ((st.custom ? st.custom.id === t.id : !st.template && pg.tpl === t.id) ? ' on' : ''), type: 'button', title: t.title,
          onclick: () => { st.custom = t; st.template = null; tp.el.querySelectorAll('.tpl.on').forEach(x => x.classList.remove('on')); drawMine(); }
        }, c, h('span', null, t.title || 'Template'),
        h('span', { class: 'tpl-x', title: 'Remove this template', html: I.close, onclick: e => { e.stopPropagation(); removeTpl(t); } }));
        return b;
      }), h('button', { class: 'tpl add', type: 'button', title: 'Add a template from a PDF page or a picture', onclick: () => addInp.click() },
        h('span', { class: 'tpl-add', html: I.plus }), h('span', null, 'Add yours')));
    }
    async function removeTpl(t) {
      if (!await confirmBox('Remove template', `Remove "${t.title}" from your templates? Pages already using it keep it.`, 'Remove', true)) return;
      await removeSysPage('templates', t);
      if (st.custom && st.custom.id === t.id) st.custom = null;
      drawMine();
    }
    await drawMine();
    modal({
      title: 'Page template',
      body: h('div', null,
        h('div', { class: 'field' }, h('label', null, 'Your templates'), mine, addInp),
        tp.el,
        chipGroup('Paper', PAPER_OPTS, st.paper, v => { st.paper = v; tp.redraw(); }),
        h('label', { class: 'check' }, all, 'Apply to every page in this notebook')),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Apply', primary: true, onClick: () => {
            let resized = false;
            for (const p of (st.all ? pages.filter(q => !ownBg(q)) : [pg])) {
              if (st.custom) {
                const t = st.custom;
                if (p.w !== t.w || p.h !== t.h) resized = true;
                Object.assign(p, { pdf: t.pdf || null, bg: t.bg || null, tpl: t.id, w: t.w, h: t.h });
              } else {
                if (p.tpl) { p.pdf = null; p.bg = null; delete p.tpl; }
                if (st.template) p.template = st.template;
              }
              p.paper = st.paper;
              dirty(p);
            }
            if (st.template) doc.template = st.template;
            doc.paper = st.paper;
            docDirty = true;
            if (resized) structureChanged(pvs.indexOf(pv));
            else for (const v of pvs) { v.links = undefined; stylePv(v); if (v.rs) renderPv(v, true); }
            if (panelOpen) buildPanel();
          }
        }
      ]
    });
  }

  async function addTemplate(file) {
    try {
      const t = Date.now(), r2 = v => Math.round(v * 100) / 100;
      let page;
      if (/pdf$/i.test(file.type) || /\.pdf$/i.test(file.name)) {
        const buf = await file.arrayBuffer();
        const pdf = await openPdf(new Uint8Array(buf.slice(0)));
        let i = 0;
        if (pdf.numPages > 1) {
          const v = await promptText('Which page of the PDF?', '1', `1 to ${pdf.numPages}`);
          if (v == null) { pdf.destroy(); return false; }
          i = clamp((parseInt(v, 10) || 1) - 1, 0, pdf.numPages - 1);
        }
        const vp = (await pdf.getPage(i + 1)).getViewport({ scale: 1 });
        pdf.destroy();
        const asset = { id: uid(), mime: 'application/pdf', name: file.name, data: buf, modified: t };
        await db.put('assets', asset);
        page = newPage(null, { w: r2(vp.width), h: r2(vp.height), pdf: { a: asset.id, i } });
      } else {
        const asset = await imageAsset(file, 2400);
        page = newPage(null, { w: 595, h: r2(595 * asset.h / asset.w), bg: { a: asset.id } });
      }
      page.title = file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Template';
      await addSysPage('templates', page);
      toast('Template added');
      return true;
    } catch (e) {
      console.error(e);
      toast('That file could not be used as a template.');
      return false;
    }
  }

  // --- photo size (vB18, owner: "show original size in KB or MB ... a slider so that we can change the resolution of
  // photo in real time and see ... how the photo look like and also show the new size"). Every pasted or inserted photo
  // goes through this window; "Photo size" on a selected picture opens it again. Resolves to the chosen version
  // { blob, mime, w, h, ow, oh, same } (same = the source kept as it is) or null when closed.
  async function photoSizer(file, { title = 'Photo size', now = 0, note = '' } = {}) {
    let src;
    try { src = await loadBitmap(file); } catch { toast('That photo could not be read.'); return null; }
    const big = Math.max(src.w, src.h);
    if (!big) { toast('That photo could not be read.'); return null; }
    const keepable = file.type === 'image/jpeg' || file.type === 'image/png';
    const mime = file.type === 'image/png' && seeThrough(src) ? 'image/png' : 'image/jpeg'; // a see-through PNG stays PNG
    const low = Math.min(big, 320);
    let side = Math.min(big, 1600); // the usual choice: sharp on an iPad page, a fraction of the original
    let cur = null, job = 0, url = '', busyP = Promise.resolve();

    const pic = h('img', { class: 'ps-img', alt: 'How the photo will look' });
    const view = h('div', { class: 'ps-view', title: 'Tap to see it close up' }, pic);
    view.addEventListener('click', () => { view.classList.toggle('close'); if (view.classList.contains('close')) { view.scrollLeft = (view.scrollWidth - view.clientWidth) / 2; view.scrollTop = (view.scrollHeight - view.clientHeight) / 2; } });
    const newLine = h('div', { class: 'ps-new' }, '…');
    const slider = h('input', { class: 'ps-slider', type: 'range', min: low, max: big, step: 1, value: side, 'aria-label': 'Resolution' });
    const pxLbl = h('span', { class: 'ps-px' });
    const chips = h('div', { class: 'chips sm ps-chips' });
    const steps = [[800, 'Small'], [1600, 'Medium'], [2400, 'Large']].filter(([v]) => v < big).concat([[big, 'Original']]);
    const drawChips = () => chips.replaceChildren(...steps.map(([v, l]) => h('button', { class: 'chip' + (side === v ? ' on' : ''), type: 'button', onclick: () => set(v) }, l)));
    const dims = s => { const k = s / big; return [Math.max(1, Math.round(src.w * k)), Math.max(1, Math.round(src.h * k))]; };

    function show() {
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(cur.blob);
      pic.src = url;
      const d = cur.blob.size - file.size, pct = Math.round(100 * (1 - cur.blob.size / file.size));
      newLine.replaceChildren(h('b', null, 'New: ' + fmtBytes(cur.blob.size)), ` · ${cur.w} × ${cur.h}`,
        cur.same ? ' · same as the original' : d < 0 ? h('span', { class: 'ps-good' }, ` · ${pct}% smaller`) : h('span', { class: 'ps-bad' }, ' · not smaller: keep the original'));
    }
    async function encode() {
      const my = ++job;
      const [w, hh] = dims(side);
      if (side >= big && keepable) { cur = { blob: file, mime: file.type, w, h: hh, same: true, side }; show(); return; }
      const c = document.createElement('canvas');
      c.width = w; c.height = hh;
      const g = c.getContext('2d');
      if (mime === 'image/jpeg') { g.fillStyle = '#fff'; g.fillRect(0, 0, w, hh); } // a JPEG has no see-through parts
      g.imageSmoothingQuality = 'high';
      g.drawImage(src.img, 0, 0, w, hh);
      const blob = await new Promise(r => c.toBlob(r, mime, 0.85));
      c.width = c.height = 0;
      if (my !== job) return; // the slider moved on meanwhile
      if (!blob) { newLine.textContent = 'This size is too big for this device. Choose a smaller one.'; return; }
      cur = { blob, mime, w, h: hh, same: false, side };
      show();
    }
    let t = 0;
    function set(v, wait = 0) {
      side = clamp(Math.round(v), low, big);
      slider.value = side;
      const [w, hh] = dims(side);
      pxLbl.textContent = `${w} × ${hh} px`;
      drawChips();
      clearTimeout(t);
      t = setTimeout(() => { busyP = encode(); }, wait);
    }
    slider.addEventListener('input', () => set(+slider.value, 90));
    set(side);

    return new Promise(res => {
      let done = false;
      const finish = async v => {
        if (done) return;
        done = true;
        if (v === 'pick') { clearTimeout(t); await busyP; if (!cur || cur.side !== side) await encode(); } // what the slider shows now
        if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
        res(v === 'pick' && cur && cur.side === side ? { ...cur, ow: src.w, oh: src.h } : null);
      };
      modal({
        title,
        wide: true,
        body: h('div', { class: 'ps' },
          view,
          h('div', { class: 'ps-info' },
            h('div', null, h('b', null, 'Original: ' + fmtBytes(file.size)), ` · ${src.w} × ${src.h}`),
            now ? h('div', { class: 'ps-now' }, 'In the notebook now: ' + fmtBytes(now)) : null,
            newLine),
          h('div', { class: 'ps-row' }, h('span', { class: 'ps-lbl' }, 'Resolution'), slider, pxLbl),
          chips,
          h('p', { class: 'modal-text small' }, note || 'Tap the photo to see it close up. The original is kept until Inkleaf closes, so you can change the size again until then.')),
        onClose: () => finish(null),
        actions: [
          { label: 'Cancel' },
          { label: 'Save', primary: true, onClick: async () => { await finish('pick'); } }
        ]
      });
    });
  }

  // A PNG with see-through parts (checked on a small copy).
  function seeThrough(src) {
    const k = Math.min(1, 256 / Math.max(src.w, src.h)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(src.w * k)); c.height = Math.max(1, Math.round(src.h * k));
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src.img, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    c.width = c.height = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
    return false;
  }

  // A pasted or inserted photo: its size is chosen, the chosen version is stored, the original stays in memory for
  // this session. Returns the asset with the size it is laid out by (the original's, up to 3200), or null.
  async function pastePhoto(file) {
    const pick = await photoSizer(file);
    if (!pick) return null;
    const asset = { id: uid(), mime: pick.mime, name: file.name || 'Pasted photo', data: await pick.blob.arrayBuffer(), modified: Date.now() };
    await db.put('assets', asset);
    photoOriginals.set(asset.id, file);
    const k = Math.min(1, 3200 / Math.max(pick.ow, pick.oh));
    return { ...asset, w: Math.round(pick.ow * k), h: Math.round(pick.oh * k) };
  }

  // "Photo size" on a selected picture: from the original while this session lasts, afterwards from the stored
  // photo (which can then only get smaller). The picture keeps its place, size, crop and turn on the page.
  async function resizePhoto(it) {
    const a = await db.get('assets', it.a);
    if (!a || !a.data) { toast('That picture has not finished downloading yet.'); return; }
    let file = photoOriginals.get(it.a);
    const fromOriginal = !!file;
    if (!file) file = new File([a.data], a.name || 'Photo', { type: a.mime || 'image/jpeg' });
    const pick = await photoSizer(file, {
      now: a.data.byteLength,
      note: fromOriginal ? '' : 'The original of this photo was not kept after Inkleaf closed, so it can only be made smaller now. Tap the photo to see it close up.'
    });
    if (!pick || (pick.same && !fromOriginal)) return; // closed, or nothing changed
    const asset = { id: uid(), mime: pick.mime, name: a.name || 'Photo', data: await pick.blob.arrayBuffer(), modified: Date.now() };
    await db.put('assets', asset);
    photoOriginals.set(asset.id, file);
    await R.loadImage(asset.id);
    if (!sel || sel.items.length !== 1 || sel.items[0] !== it) { toast('The picture was changed meanwhile, so its size was not changed.'); return; }
    replaceSel([it], [{ ...it, a: asset.id, m: Date.now() }]);
    toast(`Photo is now ${fmtBytes(asset.data.byteLength)} (was ${fmtBytes(a.data.byteLength)})`, 2600);
  }

  // Store a picture file (made smaller if it is huge). Returns the asset with its pixel size.
  async function imageAsset(file, maxD) {
    const src = await loadBitmap(file);
    const k = Math.min(1, maxD / Math.max(src.w, src.h));
    let data, mime;
    if (k === 1 && (file.type === 'image/jpeg' || file.type === 'image/png')) {
      data = await file.arrayBuffer();
      mime = file.type;
    } else {
      const c = document.createElement('canvas');
      c.width = Math.round(src.w * k);
      c.height = Math.round(src.h * k);
      c.getContext('2d').drawImage(src.img, 0, 0, c.width, c.height);
      mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const blob = await new Promise(res => c.toBlob(res, mime, 0.9));
      if (!blob) throw new Error('the picture is too large for this device to process');
      data = await blob.arrayBuffer();
    }
    const asset = { id: uid(), mime, name: file.name || 'Pasted image', data, modified: Date.now() };
    await db.put('assets', asset);
    return { ...asset, w: Math.round(src.w * k), h: Math.round(src.h * k) };
  }

  // ------------------------------------------------------------------ pages panel
  function togglePanel() {
    panelOpen = !panelOpen;
    panel.hidden = !panelOpen;
    updateScrollbarLayout();
    buildPanel();
  }

  // --- bookmarks, page names, jumping to a page
  function toggleBookmark(pg) {
    pg.bm = !pg.bm;
    dirty(pg);
    updateIndicator();
    if (panelOpen) fillPanel();
  }

  async function namePage(pg) {
    const name = await promptText('Name this page', pg.title || '', 'For example: Chapter 3 summary');
    if (name == null || name === (pg.title || '')) return;
    pg.title = name;
    dirty(pg);
    if (panelOpen) fillPanel();
  }

  async function gotoPrompt() {
    const v = await promptText('Go to page', '', `1 to ${pvs.length}`);
    const n = parseInt(v, 10);
    if (n >= 1) scrollToPage(n - 1);
  }

  // Does a page match the panel's search box? Looks at the page name, typed text, and handwriting.
  function pageMatches(pg, q) {
    if (!q) return true;
    if ((pg.title || '').toLowerCase().includes(q)) return true;
    if (pg.pdf && (pdfText.get(pg.id) || '').includes(q)) return true;
    if (hwOn() && matchSync(pg, q).length > 0) return true;
    return pg.items.some(it => ((it.t === 'tx' || it.t === 'nt' || it.t === 'vo') && (it.t === 'vo' ? voiceWords(it) : it.s || '').toLowerCase().includes(q))
      || (it.t === 'tb' && (it.cells || []).some(r => r.some(c => (c || '').toLowerCase().includes(q)))));
  }

  function buildPanel() {
    panel.replaceChildren();
    panelList = null;
    if (!panelOpen) { fillPanel(); return; }
    panel.classList.toggle('outline-mode', panelTab === 'outlines');

    const tabThumbnails = h('button', {
      class: 'panel-tab' + (panelTab === 'thumbnails' ? ' on' : ''),
      type: 'button',
      title: 'Thumbnails',
      onclick: () => { panelTab = 'thumbnails'; panelBm = false; buildPanel(); }
    }, h('span', { class: 'btn-ic', html: I.pages }), h('span', null, 'Thumbnails'));

    const tabBookmarks = h('button', {
      class: 'panel-tab' + (panelTab === 'bookmarks' ? ' on' : ''),
      type: 'button',
      title: 'Bookmarks',
      onclick: () => { panelTab = 'bookmarks'; panelBm = true; buildPanel(); }
    }, h('span', { class: 'btn-ic', html: I.star }), h('span', null, 'Bookmarks'));

    const tabOutlines = h('button', {
      class: 'panel-tab' + (panelTab === 'outlines' ? ' on' : ''),
      type: 'button',
      title: 'Outlines',
      onclick: () => { panelTab = 'outlines'; panelBm = false; buildPanel(); }
    }, h('span', { class: 'btn-ic', html: I.list }), h('span', null, 'Outlines'));

    const tabsBar = h('div', { class: 'panel-tabs' }, tabThumbnails, tabOutlines, tabBookmarks);

    const q = h('input', {
      class: 'inp sm', type: 'search',
      placeholder: panelTab === 'outlines' ? 'Filter outline...' : panelTab === 'bookmarks' ? 'Find in bookmarks...' : 'Find, or page no.',
      value: panelQ,
      oninput: () => {
        panelQ = q.value;
        if (panelTab === 'outlines') fillOutlines(panelList);
        else fillPanel();
      },
      onkeydown: e => {
        if (e.key !== 'Enter') return;
        const n = /^\d+$/.test(q.value.trim()) ? parseInt(q.value, 10) : 0;
        if (n >= 1) { panelQ = q.value = ''; scrollToPage(n - 1); if (panelTab === 'outlines') fillOutlines(panelList); else fillPanel(); }
      }
    });

    const secs = pages.map((p, i) => ({ p, i })).filter(x => x.p.sec);
    const secBtn = (panelTab === 'thumbnails' && secs.length) ? h('button', {
      class: 'chip sm', type: 'button', title: 'Jump to a section',
      onclick: e => popMenu(e.currentTarget, secs.map(x => ({
        label: `${x.p.sec}  (page ${x.i + 1})`, icon: I.list, onClick: () => { scrollToPage(x.i); fillPanel(); }
      })))
    }, h('span', { class: 'btn-ic', html: I.list }), 'Sections') : null;

    const pickBtn = panelTab !== 'outlines' ? h('button', {
      class: 'chip sm' + (pickMode ? ' on' : ''), type: 'button', title: 'Choose several pages to copy, move, delete or export together',
      onclick: () => { pickMode = !pickMode; if (!pickMode) picked.clear(); lastPick = -1; buildPanel(); }
    }, pickMode ? 'Done' : 'Select pages') : null;

    pickBar = (panelTab !== 'outlines' && pickMode) ? h('div', { class: 'pick-bar' }) : null;
    panel.classList.toggle('picking', pickMode && panelTab !== 'outlines');

    const chipsRow = (secBtn || pickBtn) ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, secBtn, pickBtn) : null;

    panelList = h('div', { class: 'panel-list' + (panelTab === 'outlines' ? ' outline-view' : '') });
    panel.append(h('div', { class: 'panel-head' }, tabsBar, q, chipsRow, pickBar), panelList);

    if (panelTab === 'outlines') fillOutlines(panelList);
    else fillPanel();
  }

  async function fillOutlines(container) {
    if (thumbObs) { thumbObs.disconnect(); thumbObs = null; }
    thumbs.clear();
    container.replaceChildren();

    const isPdf = pages.some(p => p.pdf && !p.tpl);
    if (!isPdf) {
      const outlineItems = [];
      pages.forEach((pg, i) => {
        if (pg.sec || pg.title) {
          outlineItems.push({
            title: pg.sec ? (pg.title ? `${pg.sec}: ${pg.title}` : pg.sec) : pg.title,
            pageIndex: i,
            isSec: !!pg.sec
          });
        }
      });

      const ql = (panelQ || '').trim().toLowerCase();
      const filtered = ql ? outlineItems.filter(it => it.title.toLowerCase().includes(ql)) : outlineItems;

      if (!filtered.length) {
        container.append(h('div', { class: 'panel-empty', style: { padding: '24px 8px' } },
          h('div', { style: { fontSize: '24px', marginBottom: '6px' } }, '📑'),
          h('b', null, outlineItems.length ? 'No outline items match' : 'No outline yet'),
          h('p', { style: { marginTop: '4px', fontSize: '12px', color: 'var(--muted)' } },
            outlineItems.length ? 'Try a different search word.' : 'Name pages or add section dividers to create an outline.'
          )
        ));
        return;
      }

      const outlineWrap = h('div', { class: 'outline' });
      const cur = pvs.indexOf(currentPv());
      filtered.forEach(item => {
        const btn = h('button', {
          class: 'ol' + (item.pageIndex === cur ? ' on' : ''),
          type: 'button',
          onclick: () => {
            scrollToPage(item.pageIndex);
            outlineWrap.querySelectorAll('.ol.on').forEach(el => el.classList.remove('on'));
            btn.classList.add('on');
            if (innerWidth < 700) togglePanel();
          }
        },
          h('span', { class: 'ol-title' + (item.isSec ? ' sec' : '') }, item.title),
          h('small', null, String(item.pageIndex + 1))
        );
        outlineWrap.append(btn);
      });
      container.append(outlineWrap);
      return;
    }

    const aidSet = [...new Set(pages.filter(p => p.pdf && !p.tpl).map(p => p.pdf.a))];
    const primaryAid = aidSet[0];

    if (cachedAid !== primaryAid || !cachedNativeList || !cachedAiList) {
      container.append(h('div', { class: 'panel-empty', style: { padding: '16px 8px' } }, 'Loading outline...'));
      const nativeList = [];
      for (const aid of aidSet) {
        for (const o of await pdfOutline(aid).catch(() => [])) nativeList.push({ ...o, aid });
      }
      const aiList = [];
      for (const aid of aidSet) {
        const saved = (await db.getMeta('toc:' + aid)) || [];
        for (const o of saved) aiList.push({ ...o, aid });
      }
      cachedAid = primaryAid;
      cachedNativeList = nativeList;
      cachedAiList = aiList;
    }

    const nativeList = cachedNativeList || [];
    const aiList = cachedAiList || [];

    let showMode = outlineMode;
    if (!showMode) {
      showMode = aiList.length ? 'ai' : nativeList.length ? 'native' : 'none';
    }

    container.replaceChildren();

    const activeRows = showMode === 'ai' ? aiList : nativeList;

    async function triggerScan() {
      const b = busy('Scanning PDF headings with AI...');
      try {
        const generated = await generatePdfOutline(primaryAid);
        b.done();
        if (!generated || !generated.length) {
          toast('Could not find chapter headings in this PDF.');
          return;
        }
        await db.setMeta('toc:' + primaryAid, generated);
        cachedAiList = generated.map(o => ({ ...o, aid: primaryAid }));
        outlineMode = 'ai';
        toast(`Table of contents ready (${generated.length} sections)`);
        buildPanel();
      } catch (err) {
        b.done();
        toast('Failed to generate outline: ' + (err.message || err));
      }
    }

    if (!activeRows.length) {
      container.append(h('div', { class: 'outline-empty' },
        h('div', { style: { fontSize: '26px', marginBottom: '8px' } }, '📑'),
        h('b', null, 'No Table of Contents'),
        h('p', { class: 'panel-empty', style: { margin: '6px 0 14px' } }, 'This PDF has no built-in outline or chapters.'),
        h('button', {
          class: 'btn primary sm',
          type: 'button',
          style: { width: '100%', justifyContent: 'center' },
          onclick: () => triggerScan()
        }, '✨ Generate outline with AI')
      ));
      return;
    }

    if (showMode === 'ai') {
      container.append(h('div', { class: 'ai-badge-row' },
        h('div', { class: 'ai-badge-text' },
          h('b', null, '✨ Generated with AI'),
          h('span', null, `${aiList.length} sections`)
        ),
        h('div', { style: { display: 'flex', gap: '4px' } },
          nativeList.length ? h('button', {
            class: 'btn sm', type: 'button', title: 'Switch back to original bookmarks in the PDF',
            onclick: () => { outlineMode = 'native'; buildPanel(); }
          }, 'Original') : null,
          h('button', {
            class: 'btn sm', type: 'button', title: 'Re-scan with AI',
            onclick: () => triggerScan()
          }, 'Re-scan')
        )
      ));
    } else {
      container.append(h('div', { class: 'ai-badge-row built-in' },
        h('div', { class: 'ai-badge-text' },
          h('b', null, 'PDF Bookmarks'),
          h('span', null, `${nativeList.length} items`)
        ),
        h('div', { style: { display: 'flex', gap: '4px' } },
          aiList.length ? h('button', {
            class: 'btn sm', type: 'button', title: 'Switch to AI outline',
            onclick: () => { outlineMode = 'ai'; buildPanel(); }
          }, 'Use AI') : null,
          h('button', {
            class: 'btn sm', type: 'button', title: 'Re-scan with AI',
            onclick: () => triggerScan()
          }, '✨ Re-scan')
        )
      ));
    }

    const outlineWrap = h('div', { class: 'outline' });
    const curIdx = pvs.indexOf(currentPv());
    const ql = (panelQ || '').trim().toLowerCase();

    let shown = 0;
    for (const o of activeRows) {
      if (ql && !(o.title || '').toLowerCase().includes(ql)) continue;
      const k = pages.findIndex(p => p.pdf && p.pdf.a === o.aid && p.pdf.i === o.i);
      shown++;
      const btn = h('button', {
        class: 'ol' + (k === curIdx ? ' on' : ''),
        type: 'button',
        disabled: k < 0,
        style: { paddingLeft: (8 + (o.depth || 0) * 12) + 'px' },
        onclick: () => {
          if (k >= 0) {
            scrollToPage(k);
            outlineWrap.querySelectorAll('.ol.on').forEach(el => el.classList.remove('on'));
            btn.classList.add('on');
            if (innerWidth < 700) togglePanel();
          }
        }
      },
        h('span', { class: 'ol-title', title: o.title || 'Untitled' }, o.title || 'Untitled'),
        h('small', null, k >= 0 ? String(k + 1) : '')
      );
      outlineWrap.appendChild(btn);
    }

    if (!shown && ql) {
      outlineWrap.appendChild(h('p', { class: 'panel-empty' }, 'No outline items match.'));
    }

    container.appendChild(outlineWrap);
  }

  function fillPanel() {
    if (thumbObs) { thumbObs.disconnect(); thumbObs = null; }
    thumbs.clear();
    if (!panelOpen || !panelList) return;
    for (const c of panelList.querySelectorAll('canvas')) c.width = c.height = 0; // free the old thumbnails' memory now
    panelList.replaceChildren();
    const ql = panelQ.trim().toLowerCase(), numeric = /^\d+$/.test(ql);
    if (ql && !numeric && pages.some(p => p.pdf)) warmText();
    thumbObs =new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        thumbObs.unobserve(en.target);
        R.renderPageTo(en.target._page, en.target, 220).catch(() => {});
      }
    }, { root: panel, rootMargin: '300px' });
    const cur = pvs.indexOf(currentPv());
    let shown = 0, secN = 0;
    pages.forEach((pg, i) => {
      const secColor = pg.sec ? SEC_COLORS[secN++ % SEC_COLORS.length] : null;
      if (panelTab === 'bookmarks' && !pg.bm) return;
      if (ql && !(numeric ? String(i + 1).startsWith(ql) : pageMatches(pg, ql))) return;
      shown++;
      if (pg.sec && panelTab === 'thumbnails') panelList.append(h('div', { class: 'sec-head', style: { '--c': secColor } }, pg.sec)); // a section starts here
      const c = h('canvas', { class: 'thumb-c' });
      c._page = pg;
      c.width = 220;
      c.height = Math.round(220 * pg.h / pg.w);
      c.style.background = R.paperOf(pg).bg;
      thumbs.set(pg.id, c);
      const card = h('div', {
        class: 'thumb' + (i === cur ? ' on' : '') + (picked.has(pg.id) ? ' picked' : ''), 'data-pid': pg.id,
        onclick: e => {
          if (card._dragged) return;
          if (pickMode) { pickCard(i, e.shiftKey); return; }
          scrollToPage(i);
          if (innerWidth < 700) togglePanel();
        }
      },
        h('span', { class: 'pick-mark' }),
        c,
        pg.title ? h('div', { class: 'thumb-name' }, pg.title) : null,
        h('div', { class: 'thumb-foot' },
          h('span', null, String(i + 1)),
          h('span', { class: 'grow' }),
          h('button', {
            class: 'ic sm' + (pg.bm ? ' star-on' : ''), type: 'button', title: pg.bm ? 'Remove bookmark' : 'Bookmark this page', html: pg.bm ? I.starOn : I.star,
            onclick: e => { e.stopPropagation(); toggleBookmark(pg); }
          }),
          h('button', {
            class: 'ic sm', type: 'button', title: 'Page options', html: I.more,
            onclick: e => {
              e.stopPropagation();
              popMenu(e.currentTarget, [
                { label: pg.title ? 'Rename this page' : 'Name this page', icon: I.edit, onClick: () => namePage(pg) },
                { label: pg.sec ? 'Rename the section' : 'Start a section here', icon: I.list, onClick: () => sectionAt(pg) },
                pg.sec ? { label: 'Remove the section divider', icon: I.close, onClick: () => { delete pg.sec; dirty(pg); buildPanel(); } } : null,
                { label: 'Add page after', icon: I.plus, onClick: () => addPageAfter(pvs[i]) },
                { label: 'Duplicate', icon: I.copy, onClick: () => duplicatePage(i) },
                { label: 'Move up', icon: I.up, onClick: () => movePage(i, -1) },
                { label: 'Move down', icon: I.down, onClick: () => movePage(i, 1) },
                { label: 'Paste copied pages after', icon: I.paste, onClick: () => pastePages(i) },
                { label: 'Select several pages', icon: I.pages, onClick: () => { pickMode = true; picked.add(pg.id); lastPick = i; buildPanel(); } },
                '-',
                { label: 'Delete page', icon: I.trash, danger: true, onClick: () => deletePage(i) }
              ].filter(Boolean), { align: 'right' });
            }
          })));
      panelList.append(card);
      dragCard(card, i);
      thumbObs.observe(c);
    });
    if (!shown) {
      if (panelTab === 'bookmarks') {
        panelList.append(h('div', { class: 'panel-empty', style: { padding: '24px 8px' } },
          h('div', { style: { fontSize: '26px', marginBottom: '6px' } }, '⭐'),
          h('b', null, ql ? 'No bookmarks match' : 'No bookmarks yet'),
          h('p', { style: { marginTop: '4px', fontSize: '12px', color: 'var(--muted)' } },
            ql ? 'Try a different search word.' : 'Tap the star on any page thumbnail to bookmark it and find it quickly here.'
          )
        ));
      } else {
        panelList.append(h('p', { class: 'panel-empty' }, 'No pages match.'));
      }
    }
    const on = panelList.querySelector('.thumb.on');
    if (on && !ql && !pickMode) on.scrollIntoView({ block: 'center' });
    updatePick();
  }

  // --- tabs: the notebooks that are open, across the top
  const readTabs = () => { try { return JSON.parse(localStorage.getItem('inkleaf.tabs') || '[]').filter(x => typeof x === 'string'); } catch { return []; } };
  const saveTabs = ids => { try { localStorage.setItem('inkleaf.tabs', JSON.stringify(ids)); } catch { /* private mode */ } };

  async function drawTabs() {
    if (split) { tabsEl.replaceChildren(h('div', { class: 'tab on' }, titleBtn)); return; } // side by side: each side shows its own name
    let ids = readTabs();
    if (!ids.includes(doc.id)) ids.push(doc.id);
    while (ids.length > 10) ids.splice(ids.findIndex(id => id !== doc.id), 1); // the oldest other tab makes room
    const recs = (await Promise.all(ids.map(id => (id === doc.id ? doc : db.get('docs', id))))).filter(d => d && !d.deleted && !d.trashed);
    if (destroyed) return;
    saveTabs(recs.map(d => d.id));
    const x = d => h('button', { class: 'tab-x', type: 'button', title: 'Close this tab', html: I.close, onclick: e => { e.stopPropagation(); closeTab(d.id); } });
    tabsEl.replaceChildren(...recs.map(d => (d.id === doc.id
      ? h('div', { class: 'tab on' }, titleBtn, x(d))
      : h('div', { class: 'tab', title: d.title, onclick: () => switchTab(d.id) }, h('span', { class: 'tab-t' }, d.title), x(d)))));
    const on = tabsEl.querySelector('.tab.on');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function switchTab(id) {
    location.hash = '#/d/' + id;
  }

  function closeTab(id) {
    const ids = readTabs(), i = ids.indexOf(id);
    saveTabs(ids.filter(x => x !== id));
    if (id !== doc.id) { drawTabs(); return; }
    const next = ids[i + 1] || ids[i - 1];
    location.hash = next ? '#/d/' + next : doc.folderId ? '#/f/' + doc.folderId : '#/';
  }

  // --- read-only view
  function setReadOnly(on, quiet) {
    if (!on && guestLocked) { toast('This notebook was shared with you as view-only.', 2600); return; }
    if (on) { commitText(); clearSel(); if (action) cancelAction(); }
    readOnly = on;
    try { if (!opts.liveShare) localStorage.setItem('inkleaf.ro.' + doc.id, on ? '1' : '0'); } catch { /* private mode */ }
    el.classList.toggle('ro', on);
    drawMic();
    roBtn.classList.toggle('on', on);
    roBtn.title = on ? 'Read-only is on: tap to write again' : 'Read-only: look without leaving marks';
    eraserCur.hidden = true;
    if (!quiet) toast(on ? 'Read-only: nothing you touch will draw. Tap the eye to write again.' : 'Writing is on again', 2600);
  }

  // --- Retro Flip Pomodoro & Clock (lazy-loaded from js/pomodoro.js)
  let pomo = null;
  const toggleTimer = async open => { // open = true: show it (the next notebook, a reload); nothing = switch
    const { createPomodoro } = await import('./pomodoro.js');
    if (destroyed) return;
    if (!pomo) pomo = createPomodoro({ overlay, timerBtn });
    pomo.toggleTimer(open);
  };
  // A stopwatch that was on the screen when the app was closed or reloaded (pomodoro.js keeps its time).
  const watchWasOpen = () => {
    try { const w = JSON.parse(localStorage.getItem('inkleaf.tm') || 'null'); return !!(w && w.sw && w.sw.open); } catch { return false; }
  };
  const destroyTimer = () => { if (pomo) pomo.destroy(); };

  // --- notebook versions: how the notebook stood at the start of each writing session (kept on this device).
  // A session is one stretch of work; opening the notebook again within 20 minutes continues the same one.
  // Only pages that a session changes are stored, each as it was before the session touched it.
  const VER_GAP = 20 * 60e3, VER_MAX = 25, VER_DAYS = 60;
  const clonePg = p => ({ ...p, items: p.items.slice(), dels: {} });
  const sessNow = () => ({ order: pages.map(p => p.id), pages: new Map(pages.map(p => [p.id, clonePg(p)])) });
  let sessOrig = sessNow(), ver = null, verEntry = null, verList = null, verFresh = false, verChain = Promise.resolve();
  const verKey = t => `ver:${doc.id}:${t}`;

  async function verOpen() {
    if (ver) return false;
    const list = (await db.getMeta('vers:' + doc.id)) || [];
    const lastE = list[list.length - 1];
    if (!verFresh && lastE && Date.now() - lastE.last < VER_GAP) {
      const rec = await db.getMeta(verKey(lastE.t));
      if (rec) { ver = rec; verEntry = lastE; verList = list; return false; }
    }
    const t = Date.now();
    ver = { t, order: sessOrig.order, pre: {} };
    verEntry = { t, last: t, n: 0 };
    list.push(verEntry);
    while (list.length > VER_MAX || (list.length > 1 && t - list[0].t > VER_DAYS * 864e5)) await db.setMeta(verKey(list.shift().t), null);
    verList = list;
    verFresh = false;
    return true;
  }

  // Called after every save with the pages that were just written.
  function verRecord(ps) {
    verChain = verChain.then(async () => {
      let write = await verOpen();
      for (const p of ps) if (!(p.id in ver.pre)) { ver.pre[p.id] = sessOrig.pages.get(p.id) || null; write = true; } // null = the page did not exist yet
      const now = Date.now(), stale = now - verEntry.last > 60e3;
      verEntry.last = now;
      verEntry.n = Object.keys(ver.pre).length;
      if (write) await db.setMeta(verKey(ver.t), ver);
      if (write || stale) await db.setMeta('vers:' + doc.id, verList);
    }).catch(e => console.warn('Version not saved', e));
    return verChain;
  }

  // Start a new version from the notebook as it is this moment (done before going back, so that can be undone too).
  async function verCut() {
    await verChain;
    ver = null;
    verFresh = true;
    sessOrig = sessNow();
  }

  const pgLook = p => JSON.stringify([p.template, p.paper, p.bg || null, p.pdf || null, p.w, p.h, p.pm || null]);
  const samePg = (a, b) => sameList(a.items, b.items) && pgLook(a) === pgLook(b);

  // The pages of the notebook as they were at the start of version k (recs: every version, oldest first).
  async function verState(recs, k) {
    const out = [];
    for (const id of recs[k].order) {
      let rec = null;
      for (let j = k; j < recs.length && !rec; j++) rec = recs[j].pre[id] || null;
      if (!rec) rec = pages.find(p => p.id === id) || null;                 // not changed since: as it is now
      if (!rec) { const d = await db.get('pages', id); if (d && !d.deleted && d.docId === doc.id) rec = d; } // since moved to the bin
      if (rec) out.push(rec);
    }
    return out;
  }

  async function versionsDialog() {
    commitText();
    await flush().catch(saveFailed);
    await verChain;
    const recs = [];
    for (const e of (await db.getMeta('vers:' + doc.id)) || []) { const r = await db.getMeta(verKey(e.t)); if (r) recs.push(r); }
    if (!recs.length) { toast('No earlier versions yet. One is kept each time you start working on this notebook.', 3800); return; }
    let m = null;
    m = modal({
      title: 'Earlier versions', wide: true,
      body: h('div', null,
        h('p', { class: 'modal-text small' }, `The notebook as it stood at the start of each writing session on this device. The last ${VER_MAX} sessions are kept, for up to ${VER_DAYS} days.`),
        h('div', { class: 'menu flat pick-list' }, recs.map((r, k) => {
          const n = Object.keys(r.pre).length;
          return h('button', { class: 'mi', type: 'button', onclick: async () => { m.close(); versionView(recs, k); } },
            h('span', { class: 'mi-ic', html: I.history }), 'Before ' + fmtWhen(r.t),
            h('span', { class: 'bk-sub' }, k === recs.length - 1 && ver && ver.t === r.t ? 'start of this session' : `${n} page${n === 1 ? '' : 's'} changed after it`));
        }).reverse()))
    });
  }

  async function versionView(recs, k) {
    const then = await verState(recs, k), when = fmtWhen(recs[k].t);
    const nowIds = new Set(pages.map(p => p.id)), thenIds = new Set(then.map(r => r.id));
    const diff = then.map((r, i) => ({ r, i, cur: pages.find(p => p.id === r.id) })).filter(x => !x.cur || !samePg(x.r, x.cur));
    const added = pages.filter(p => !thenIds.has(p.id)).length;
    const moved = then.filter(r => nowIds.has(r.id)).map(r => r.id).join() !== pages.filter(p => thenIds.has(p.id)).map(p => p.id).join();
    if (!diff.length && !added && !moved) { toast('Nothing has changed since that version.'); return; }
    let m = null;
    const cards = diff.map(x => {
      const c = h('canvas', { class: 'hist-c zoomable', title: 'Tap to see it large', onclick: () => bigPreview(x.r, `Page ${x.i + 1} before ${when}`) });
      R.renderPageTo(x.r, c, 200).catch(() => {});
      return h('div', { class: 'ver-card' }, c,
        h('b', null, `Page ${x.i + 1}`),
        h('span', { class: 'bk-sub' }, x.cur ? 'changed since' : 'removed since'),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { m.close(); verRestorePage(then, x.r); } }, 'Restore this page'));
    });
    const notes = [added && `${added} page${added === 1 ? ' was' : 's were'} added since (restoring the whole notebook moves ${added === 1 ? 'it' : 'them'} to the bin)`, moved && 'the page order was different'].filter(Boolean);
    m = modal({
      title: 'As it was before ' + when, wide: true,
      body: h('div', null,
        h('p', { class: 'modal-text small' }, diff.length ? 'These pages were different then. This is how they looked.' : 'No page had different writing then.', notes.length ? ' Also: ' + notes.join('; ') + '.' : ''),
        h('div', { class: 'ver-grid' }, cards),
        h('p', { class: 'modal-text small' }, 'Going back can itself be undone: the notebook as it is now is kept as a new version first.')),
      actions: [
        { label: 'Close' },
        { label: 'Save as a copy', onClick: () => { verCopy(then, when); } },
        { label: 'Restore whole notebook', primary: true, onClick: () => { verRestoreAll(then, when); } }
      ]
    });
  }

  function putBack(cur, rec) {
    const old = cur.items.slice(), nu = rec.items.map(it => ({ ...it }));
    removeItems(cur, old);
    addItems(cur, nu);
    Object.assign(cur, { template: rec.template, paper: rec.paper, bg: rec.bg || null, pdf: rec.pdf || null, w: rec.w, h: rec.h });
    if (rec.pm) cur.pm = rec.pm; else delete cur.pm;
    if (rec.tpl) cur.tpl = rec.tpl; else delete cur.tpl;
    dirty(cur);
  }

  function revive(rec) {
    const t = Date.now(), p = { ...rec, items: rec.items.map(it => ({ ...it, m: t })), dels: {}, modified: t };
    delete p.trashed;
    delete p.ti;
    gonePages.delete(p.id);
    dirtyPages.add(p);
    return p;
  }

  async function verBegin() {
    commitText();
    clearSel();
    await flush().catch(saveFailed);
    await verCut();
    undoStack.length = 0; // undo steps no longer match the pages
    redoStack.length = 0;
    updateUndoUi();
  }

  async function verRestoreAll(then, when) {
    if (!then.length) return;
    await verBegin();
    const keep = new Set(then.map(r => r.id)), extra = pages.filter(p => !keep.has(p.id));
    const next = then.map(rec => {
      const cur = pages.find(p => p.id === rec.id);
      if (!cur) return revive(rec);
      if (!samePg(rec, cur)) putBack(cur, rec);
      return cur;
    });
    if (extra.length) verRecord(extra);
    for (const pg of extra) { dirtyPages.delete(pg); gonePages.add(pg.id); await trashPage(pg, doc, pages.indexOf(pg)); }
    const at = clamp(pvs.indexOf(currentPv()), 0, next.length - 1);
    pages.splice(0, pages.length, ...next);
    structureChanged(at);
    toast(`The notebook is back to how it was before ${when}`, 3500);
  }

  async function verRestorePage(then, rec) {
    await verBegin();
    const cur = pages.find(p => p.id === rec.id);
    let at;
    if (cur) { putBack(cur, rec); at = pages.indexOf(cur); }
    else { at = clamp(then.indexOf(rec), 0, pages.length); pages.splice(at, 0, revive(rec)); }
    structureChanged(at);
    toast('That page is back to the earlier version');
  }

  async function verCopy(then, when) {
    const t = Date.now(), id = uid();
    const ps = then.map(r => {
      const p = { ...r, id: uid(), docId: id, dels: {}, modified: t, items: r.items.map(it => ({ ...it, id: uid(), m: t })) };
      delete p.trashed;
      delete p.ti;
      return p;
    });
    const copy = { ...doc, id, title: `${doc.title} (before ${when})`, pages: ps.map(p => p.id), created: t, modified: t, thumb: null };
    delete copy.journal;
    delete copy.fav;
    await db.putMany('pages', ps);
    await db.put('docs', copy);
    toast(`"${copy.title}" is in your library`, 3500);
  }

  // --- sections: a named divider that starts at a page
  async function sectionAt(pg) {
    const name = await promptText(pg.sec ? 'Rename the section' : 'Name of the section that starts on this page', pg.sec || '', 'For example: Unit 2, Thermodynamics');
    if (!name || name === pg.sec) return;
    pg.sec = name;
    dirty(pg);
    buildPanel();
  }

  // --- tags on writing
  function tagSel(k) {
    if (!sel) return;
    const old = sel.items;
    replaceSel(old, old.map(it => { const o = { ...it, m: Date.now() }; if (k) o.tg = k; else delete o.tg; return o; }));
  }

  // Tagged things are listed per tag. Strokes tagged together (one selection) count as one entry.
  async function tagsDialog() {
    commitText();
    const groups = [];
    pages.forEach((pg, i) => {
      const by = new Map();
      for (const it of pg.items) {
        if (!it.tg || !TAGS[it.tg]) continue;
        const key = it.tg + ':' + (it.t === 's' ? 's' + it.m : it.id); // strokes tagged in one go share a time stamp
        if (!by.has(key)) by.set(key, { tg: it.tg, pg, i, items: [] });
        by.get(key).items.push(it);
      }
      groups.push(...by.values());
    });
    if (!groups.length) { toast('Nothing is tagged yet. Select something, then use the tag button on the bar above it.', 4000); return; }
    let m = null, only = null;
    const body = h('div');
    const draw = () => {
      const rows = groups.filter(g => !only || g.tg === only || (only === 'todo' && g.tg === 'done'));
      fill(body,
        h('div', { class: 'chips' }, h('button', { class: 'chip sm' + (only ? '' : ' on'), type: 'button', onclick: () => { only = null; draw(); } }, `All (${groups.length})`),
          Object.keys(TAGS).filter(k => k !== 'done').map(k => {
            const n = groups.filter(g => g.tg === k || (k === 'todo' && g.tg === 'done')).length;
            return n ? h('button', { class: 'chip sm' + (only === k ? ' on' : ''), type: 'button', onclick: () => { only = k; draw(); } }, h('span', { class: 'chip-sw', style: { background: TAGS[k].c } }), `${TAGS[k].n} (${n})`) : null;
          })),
        h('div', { class: 'tag-list' }, rows.map(g => {
          const c = h('canvas', { class: 'tag-c' });
          regionCanvas(g.pg, R.unionBounds(g.items), 2, 8).then(src => { c.width = src.width; c.height = src.height; c.getContext('2d').drawImage(src, 0, 0); }).catch(() => {});
          const todo = g.tg === 'todo' || g.tg === 'done';
          return h('div', { class: 'tag-row' },
            todo ? h('input', {
              type: 'checkbox', checked: g.tg === 'done', title: 'Done', onchange: e => {
                const nt = e.target.checked ? 'done' : 'todo', nu = g.items.map(it => ({ ...it, tg: nt, m: Date.now() }));
                clearSel();
                removeItems(g.pg, g.items); addItems(g.pg, nu);
                pushUndo({ pageId: g.pg.id, remove: g.items, add: nu });
                g.items = nu; g.tg = nt;
                const pv = pvs.find(v => v.page === g.pg); if (pv) queueInk(pv);
                dirty(g.pg);
              }
            }) : h('span', { class: 'tag-dot', style: { background: TAGS[g.tg].c } }, TAGS[g.tg].s),
            h('button', { class: 'tag-go', type: 'button', title: 'Go to it', onclick: () => { m.close(); goToRect(g.pg, R.unionBounds(g.items)); } }, c),
            h('span', { class: 'bk-sub' }, `p. ${g.i + 1}`));
        })));
    };
    draw();
    m = modal({ title: 'Tagged items', wide: true, body });
  }

  // Scroll so that a spot on a page is in view.
  function goToRect(pg, r) {
    const i = pages.indexOf(pg);
    if (i < 0) return;
    scrollToPage(i);
    const [sx, sy] = toScreen(pvs[i], r.x, r.y);
    let moved = false;
    if (sy < 70 || sy > vpRect.height - 120) { ty += vpRect.height / 3 - sy; moved = true; }
    if (sx < 16 || sx > vpRect.width - 60) { tx += vpRect.width / 3 - sx; moved = true; }
    if (moved) applyView();
  }

  // --- excerpt: a boxed part of a page, copied as a picture that links back to where it came from
  function setOneShot(v) {
    oneShot = v;
    vp.classList.toggle('picking-box', !!v);
  }

  async function endExcerpt(a) {
    clearLive();
    live.classList.remove('plain');
    setOneShot(null);
    const pg = a.pv.page;
    const x = clamp(Math.min(a.x0, a.x1), 0, pg.w), y = clamp(Math.min(a.y0, a.y1), 0, pg.h);
    const w = clamp(Math.max(a.x0, a.x1), 0, pg.w) - x, hgt = clamp(Math.max(a.y0, a.y1), 0, pg.h) - y;
    if (!a.far || w < 8 || hgt < 8) { toast('Excerpt cancelled'); return; }
    try {
      await flush().catch(saveFailed);
      const c = await regionCanvas(pg, { x, y, w, h: hgt }, Math.min(4, 2400 / Math.max(w, hgt)), 0);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
      const asset = { id: uid(), mime: 'image/jpeg', name: 'excerpt.jpg', data: await blob.arrayBuffer(), modified: Date.now() };
      await db.put('assets', asset);
      const r2 = v => Math.round(v * 100) / 100;
      await keepClip([{ id: uid(), t: 'im', a: asset.id, x: r2(x), y: r2(y), w: r2(w), h: r2(hgt), z: nextZ(), m: Date.now(), lk: { d: doc.id, p: pg.id } }]);
      toast('Excerpt copied. Open the page for your notes (here or in another notebook) and use Paste in the Select tool. Tapping it later jumps back to this page.', 5500);
      if (prefs.tool === 'lasso') renderOpts();
    } catch (e) {
      console.error(e);
      toast('The excerpt could not be made: ' + e.message);
    }
  }

  // --- highlights: everything marked with the highlighter, in one list
  // focus: ids of strokes of the highlight to show first (a tap on it in the tray).
  // It opens at once: the PDF text (for Copy the text) is read afterwards, and pictures are made only for the cards
  // near the screen. Changing the order moves the cards already made; nothing is drawn again.
  async function highlightsDialog(focus) {
    commitText();
    const rawRows = [];
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      for (const g of hlGroups(pg)) {
        const z = Math.min(...g.items.map(it => it.z || 0));
        const m = Math.min(...g.items.map(it => it.m || 0));
        rawRows.push({ pg, i, ...g, z, m, text: '' });
      }
    }
    if (!rawRows.length) { toast('Nothing is highlighted in this notebook yet.'); return; }

    let curSort = prefs.hlSort || 'marked'; // 'marked' = in order marked (Page 1, 11, 9...), 'page' = notebook page order (1, 9, 11...)

    function sortRows() {
      const rows = rawRows.slice();
      if (curSort === 'marked') {
        rows.sort((a, b) => (a.z || a.m || 0) - (b.z || b.m || 0));
      } else {
        rows.sort((a, b) => a.i - b.i || a.b.y - b.b.y || a.b.x - b.b.x);
      }
      return rows;
    }

    const close = () => { seen.disconnect(); view.remove(); document.removeEventListener('keydown', onEsc, true); };
    const onEsc = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    const btn = (label, fn, cls = 'btn sm') => h('button', { class: cls, type: 'button', onclick: fn }, label);
    let target = null;
    const list = h('div', { class: 'hlv-list' });
    const open = () => view.isConnected;

    // A card's picture is made when the card comes within about two screens of view, once.
    const want = new Map(); // card -> make its picture
    const seen = new IntersectionObserver(es => {
      for (const e of es) {
        if (!e.isIntersecting) continue;
        const make = want.get(e.target);
        if (make) { want.delete(e.target); seen.unobserve(e.target); make(); }
      }
    }, { root: list, rootMargin: '1500px 0px' });

    const cards = new Map(); // row -> { card, badge }
    for (const r of rawRows) {
      const pic = h('canvas', { class: 'hlv-pic' });
      const badge = h('span', { class: 'badge sm', style: 'margin-left: 6px; font-size: 11px; color: var(--muted); background: var(--surface-2); padding: 1px 6px; border-radius: 4px;' });
      const card = h('div', { class: 'hlv-card' },
        h('div', { class: 'hlv-bar' },
          h('span', { class: 'tag-dot', style: { background: r.items[0].c } }),
          h('b', null, `Page ${r.i + 1}`),
          badge,
          h('div', { class: 'grow' }),
          btn('Go to it', () => { close(); goToRect(r.pg, r.b); })),
        pic);
      want.set(card, () => hlShot(r.pg, r.items, null, open).then(src => { pic.width = src.width; pic.height = src.height; pic.getContext('2d').drawImage(src, 0, 0); src.width = src.height = 0; }).catch(() => {}));
      if (focus && !target && r.items.some(it => focus.has(it.id))) target = card;
      cards.set(r, { card, badge });
    }

    function buildCards() {
      const rows = sortRows();
      rows.forEach((r, idx) => {
        const { badge } = cards.get(r);
        badge.hidden = curSort !== 'marked';
        badge.textContent = `#${idx + 1} marked`;
      });
      list.replaceChildren(...rows.map(r => cards.get(r).card)); // the same cards, pictures and all, in the new order
      for (const c of want.keys()) { seen.unobserve(c); seen.observe(c); } // look again at which are near the screen now
      if (target) requestAnimationFrame(() => target.scrollIntoView({ block: 'center' }));
      else list.scrollTop = 0;
    }

    const sortChips = h('div', { class: 'chips sm', style: 'margin: 0 8px;' });
    function renderSortChips() {
      sortChips.replaceChildren(
        h('button', {
          class: 'chip' + (curSort === 'marked' ? ' on' : ''),
          type: 'button',
          title: 'Arrange highlights in the order you marked them (e.g. Page 1, 11, 9, 15, 12)',
          onclick: () => {
            if (curSort === 'marked') return;
            curSort = 'marked';
            prefs.hlSort = 'marked';
            savePrefs();
            renderSortChips();
            buildCards();
          }
        }, 'Order marked'),
        h('button', {
          class: 'chip' + (curSort === 'page' ? ' on' : ''),
          type: 'button',
          title: 'Arrange highlights by page order (1, 9, 11, 12, 15)',
          onclick: () => {
            if (curSort === 'page') return;
            curSort = 'page';
            prefs.hlSort = 'page';
            savePrefs();
            renderSortChips();
            buildCards();
          }
        }, 'Page order')
      );
    }
    renderSortChips();
    buildCards();

    // The highlighted PDF text, read after the view is open; the button shows once there is some.
    let all = '';
    const copyBtn = btn('Copy the text', async () => { try { await navigator.clipboard.writeText(all); toast('Highlighted text copied'); } catch { toast('This browser would not copy the text.'); } });
    copyBtn.hidden = true;
    const readText = async () => {
      const texts = new Map();
      for (const r of rawRows) {
        if (!open() || !r.pg.pdf || r.pg.tpl) continue;
        const key = r.pg.pdf.a + ':' + r.pg.pdf.i;
        if (!texts.has(key)) { try { texts.set(key, await pageText(r.pg.pdf.a, r.pg.pdf.i)); } catch { texts.set(key, null); /* not on this device */ } }
        const lines = texts.get(key);
        r.text = lines ? textUnder(r.pg, lines, r.items) : '';
      }
      all = rawRows.filter(r => r.text).map(r => `p. ${r.i + 1}: ${r.text}`).join('\n\n');
      copyBtn.hidden = !all;
    };
    const view = h('div', { class: 'hlview' },
      h('div', { class: 'hlv-head' },
        h('b', { class: 'hlv-title' }, `Highlights (${rawRows.length})`),
        sortChips,
        h('div', { class: 'hlv-acts' },
          copyBtn,
          prefs.hlTray ? btn('Hide from screen', () => { prefs.hlTray = false; savePrefs(); drawTray(); }) : btn('Show them on screen', () => { prefs.hlTray = true; savePrefs(); drawTray(); }),
          btn('Highlights notebook', () => { close(); highlightsNotebook(); }),
          btn('Export as PDF', () => { close(); exportPdf(); })),
        h('button', { class: 'ic hlv-x', type: 'button', title: 'Close (Esc)', html: I.close, onclick: close })),
      list);
    el.append(view);
    document.addEventListener('keydown', onEsc, true);
    readText();
  }

  // --- the tray along the bottom
  let trayT = 0;
  const trayChips = new Map(); // highlight key -> its chip, reused while the highlight is unchanged
  function queueTray() { clearTimeout(trayT); trayT = setTimeout(drawTray, 350); }
  const TRAY_SIDE = matchMedia('(pointer: fine) and (min-width: 1000px)');
  TRAY_SIDE.addEventListener('change', () => { if (!destroyed) drawTray(); });

  async function drawTray() {
    clearTimeout(trayT);
    if (destroyed) return;
    if (action) { trayT = setTimeout(drawTray, 300); return; } // not while the pen is on the page
    const rows = [];
    if (prefs.hlTray !== false && !zw) {
      pages.forEach((pg, i) => { for (const g of hlGroups(pg)) rows.push({ pg, i, ...g, z: Math.max(...g.items.map(it => it.z || 0)) }); });
    }
    const show = rows.length > 0;
    if (tray.hidden === show) tray.hidden = !show;
    if (!show) { trayChips.clear(); trayList.replaceChildren(); }
    else {
      rows.sort((a, b) => b.z - a.z); // newest first
      const keep = new Map(), out = [];
      for (const r of rows.slice(0, 80)) {
        const key = r.pg.id + '|' + r.items.map(it => it.id + ':' + it.m).join();
        const chip = trayChips.get(key) || trayChip(r);
        keep.set(key, chip);
        out.push(chip);
      }
      trayChips.clear();
      for (const [k, v] of keep) trayChips.set(k, v);
      trayList.replaceChildren(...out);
    }
    // On a laptop's wide screen the tray is a column down the right side (the page area narrows to make room);
    // elsewhere it is a strip along the bottom.
    const side = TRAY_SIDE.matches;
    tray.classList.toggle('side', side);
    el.classList.toggle('tray-side', side && !tray.hidden);
    const hh = tray.hidden || side ? 0 : tray.offsetHeight;
    if (hh !== trayH) { trayH = hh; applyView(); }
  }

  function trayChip(r) {
    const what = h('span', { class: 'hlt-what' }, '…');
    const chip = h('div', { class: 'hlt-chip', title: 'See it large', onclick: () => highlightsDialog(new Set(r.items.map(it => it.id))) },
      h('span', { class: 'tag-dot', style: { background: r.items[0].c } }), what,
      h('span', { class: 'bk-sub' }, `p. ${r.i + 1}`));
    hlShot(r.pg, r.items).then(src => {
      const c = h('canvas', { class: 'hlt-pic' });
      c.width = src.width; c.height = src.height;
      c.getContext('2d').drawImage(src, 0, 0);
      fill(what, c);
    }).catch(() => { fill(what, 'Highlight'); });
    return chip;
  }

  // Pictures of highlights are made one at a time at one scale, so those of the same page share one page render.
  // --- the highlights as a document of their own (like an Evernote annotation summary)
  // Highlights in the chosen sort order (order marked, or page order), as PNG pictures with 1 line above and below.
  async function highlightCards(say) {
    const rows = [];
    pages.forEach((pg, i) => {
      for (const g of hlGroups(pg)) {
        const z = Math.min(...g.items.map(it => it.z || 0));
        const m = Math.min(...g.items.map(it => it.m || 0));
        rows.push({ pg, i, ...g, z, m });
      }
    });
    if ((prefs.hlSort || 'marked') === 'marked') {
      rows.sort((a, b) => (a.z || a.m || 0) - (b.z || b.m || 0));
    } else {
      rows.sort((a, b) => a.i - b.i || a.b.y - b.b.y || a.b.x - b.b.x);
    }
    const out = [];
    for (let n = 0; n < rows.length; n++) {
      const r = rows[n];
      if (say) say(n + 1, rows.length);
      const reg = await hlRegion(r.pg, r.items), c = await hlShot(r.pg, r.items);
      const blob = await new Promise(res => c.toBlob(res, 'image/png'));
      if (!blob) continue;
      const label = (prefs.hlSort || 'marked') === 'marked' ? `Page ${r.i + 1} · Highlight #${n + 1}` : `Page ${r.i + 1}`;
      out.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: reg.w, h: reg.h, label, pageId: r.pg.id });
    }
    return out;
  }

  async function exportPdf() {
    commitText();
    await flush().catch(saveFailed);
    if (!pages.some(pg => pg.items.some(it => it.t === 's' && it.tool === 'hl'))) { (await import('./export.js')).exportFlow(doc.id); return; }
    const go = async only => {
      const b = busy('Collecting highlights...');
      let cards;
      try { cards = await highlightCards((i, n) => b.set(`Collecting highlights... ${i} of ${n}`)); } catch (e) { b.done(); toast('Could not collect the highlights: ' + (e.message || e)); return; }
      b.done();
      (await import('./export.js')).exportFlow(doc.id, null, { cards }, only);
    };
    modal({
      title: 'Export as PDF',
      body: h('p', { class: 'modal-text' }, 'This notebook has highlights. Put pictures of them on pages of their own at the front? Tapping one in the PDF jumps to its page.'),
      actions: [
        { label: 'Notebook only', onClick: async () => { (await import('./export.js')).exportFlow(doc.id); } },
        { label: 'Highlights only', onClick: () => { go(true); } },
        { label: 'Highlights first', primary: true, onClick: () => { go(false); } }
      ]
    });
  }

  // --- making a huge PDF smaller: its pages are rebuilt as pictures in a copy of the notebook (the writing comes
  // along); the original stays as it is until the person is happy with the copy and deletes it.
  async function shrinkDialog() {
    commitText();
    await flush().catch(saveFailed);
    const used = new Map(); // asset id -> PDF page indexes this notebook uses
    for (const p of pages) if (p.pdf && !p.tpl) { if (!used.has(p.pdf.a)) used.set(p.pdf.a, new Set()); used.get(p.pdf.a).add(p.pdf.i); }
    const b = busy('Measuring the PDF...');
    const list = [];
    try {
      for (const [id, idx] of used) { const a = await db.get('assets', id); if (a && a.data) list.push({ id, name: a.name || 'PDF', mb: a.data.byteLength / 1048576, idx: [...idx].sort((x, y) => x - y) }); }
    } finally { b.done(); }
    list.sort((x, y) => y.mb - x.mb);
    const big = list[0];
    if (!big) { toast('The PDF of this notebook is not on this device yet.'); return; }
    const perPage = big.mb / big.idx.length;
    if (perPage < 0.5) { toast(`This PDF is already small (${big.mb.toFixed(1)} MB for ${big.idx.length} pages).`, 3500); return; }
    let hasText = false;
    for (const i of big.idx.slice(0, 3)) { try { if ((await pageText(big.id, i)).s.trim().length > 20) hasText = true; } catch { /* unreadable */ } }
    let dpi = 150;
    modal({
      title: 'Make the PDF smaller',
      body: h('div', null,
        h('p', { class: 'modal-text' }, `${big.name} is ${Math.round(big.mb)} MB for ${big.idx.length} pages. Inkleaf can rebuild its pages as pictures, which is usually far smaller. It makes a copy of this notebook with the smaller PDF and your writing; this notebook stays as it is, so you can compare and then delete one.`),
        hasText ? h('p', { class: 'modal-text small' }, 'This PDF has text in it. In the copy the pages become pictures, so their text can no longer be searched, copied, or followed by the highlighter.') : h('p', { class: 'modal-text small' }, 'Its pages hold only pictures and drawings, so nothing is lost.'),
        chipGroup('Picture quality', [{ v: 150, label: 'Standard' }, { v: 220, label: 'Sharper (larger file)' }], 150, v => { dpi = v; })),
      actions: [{ label: 'Cancel' }, { label: 'Make a smaller copy', primary: true, onClick: () => { run(); } }]
    });
    async function run() {
      const p = busy('Rebuilding the pages...');
      try {
        const { pdfAsPictures } = await import('./export.js');
        const bytes = await pdfAsPictures(big.id, big.idx, dpi, (i, n) => p.set(`Rebuilding page ${i} of ${n}...`));
        const mb = bytes.byteLength / 1048576;
        if (mb > big.mb * 0.8) { p.done(); toast(`That would only shrink it to ${Math.round(mb)} MB, so nothing was changed.`, 4500); return; }
        p.set('Saving the copy...');
        const asset = { id: uid(), mime: 'application/pdf', name: (big.name || 'PDF').replace(/\.pdf$/i, '') + ' (smaller).pdf', data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), modified: Date.now() };
        await db.put('assets', asset);
        const copy = await duplicateDoc(doc);
        const at = new Map(big.idx.map((i, n) => [i, n]));
        const cps = (await db.byDoc(copy.id)).filter(q => q.pdf && q.pdf.a === big.id);
        for (const q of cps) q.pdf = { a: asset.id, i: at.get(q.pdf.i) };
        await db.putMany('pages', cps);
        await db.put('docs', { ...copy, title: doc.title + ' (smaller)', modified: Date.now() });
        p.done();
        if (await confirmBox('Smaller copy made', `${Math.round(big.mb)} MB → ${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB. "${doc.title} (smaller)" is in your library with your writing. Check it, then move the one you do not need to the bin. Open the copy now?`, 'Open')) openDoc(copy.id, 1);
      } catch (e) {
        p.done();
        console.error(e);
        toast('Could not make the PDF smaller: ' + (e.message || e), 5000);
      }
    }
  }

  // A new notebook holding a picture card of every highlight; tapping a card opens that spot in this notebook.
  async function highlightsNotebook() {
    commitText();
    await flush().catch(saveFailed);
    const b = busy('Collecting highlights...');
    try {
      const cards = await highlightCards((i, n) => b.set(`Collecting highlights... ${i} of ${n}`));
      if (!cards.length) { b.done(); toast('Nothing is highlighted in this notebook yet.'); return; }
      const nd = await createDoc({ title: `Highlights – ${doc.title}`, folderId: doc.folderId || null, template: 'blank', paper: 'white' });
      const W = nd.w, H = nd.h, M = 36, t = Date.now();
      const list = [await db.get('pages', nd.pages[0])];
      let pg = list[0], y = M;
      pg.items.push({ id: uid(), t: 'tx', x: M, y, w: W - 2 * M, s: `Highlights of “${doc.title}” (${cards.length})`, fs: 18, b: 1, c: INK, z: nextZ(), m: t });
      y += 40;
      for (const c of cards) {
        let w = W - 2 * M, hh = c.h * w / c.w; // every card the full width of the sheet
        if (hh > H - 2 * M - 30) { hh = H - 2 * M - 30; w = c.w * hh / c.h; }
        if (y + 16 + hh > H - M) {
          pg = newPage(nd.id, { w: W, h: H, template: 'blank', paper: 'white' });
          list.push(pg);
          y = M;
        }
        pg.items.push({ id: uid(), t: 'tx', x: M, y, w: 200, s: c.label, fs: 10, c: '#6b7078', z: nextZ(), m: t });
        y += 16;
        const asset = { id: uid(), mime: 'image/png', name: 'highlight.png', data: c.bytes.buffer, modified: t };
        await db.put('assets', asset);
        const r2 = v => Math.round(v * 100) / 100;
        pg.items.push({ id: uid(), t: 'im', a: asset.id, x: M, y: r2(y), w: r2(w), h: r2(hh), z: nextZ(), m: t, lk: { d: doc.id, p: c.pageId } });
        y += hh + 18;
      }
      for (const p of list) p.modified = Date.now();
      await db.putMany('pages', list);
      await db.put('docs', { ...nd, pages: list.map(p => p.id), modified: Date.now() });
      b.done();
      if (await confirmBox('Highlights notebook made', `“${nd.title}” is in your library, ${list.length} page${list.length === 1 ? '' : 's'}. Tap a picture there (with the pen or a finger) to come back to the spot. Open it now?`, 'Open')) openDoc(nd.id, 1);
    } catch (e) {
      b.done();
      console.error(e);
      toast('Could not make the highlights notebook: ' + (e.message || e), 5000);
    }
  }

  // --- flashcards handled by createFlashcards() above

  // --- Ask AI about a full page (uses extracted PDF/typed/handwriting text, or a page snapshot if none yet)
  async function askPageAiDialog(pv) {
    if (!pv || !pv.page) return;
    commitText();
    const pg = pv.page;
    const pNum = pages.indexOf(pg) + 1;
    let cachedText = null, cachedImg = null;
    async function pagePayload() {
      if (cachedText !== null || cachedImg !== null) return { text: cachedText || '', image: cachedImg || '' };
      let t = null, hw = pg.hw || null;
      if (pg.pdf && !pg.tpl) { try { t = await pageText(pg.pdf.a, pg.pdf.i); } catch {} }
      try { hw = (await pageIndex(pg.id, pg)) || hw; } catch {}
      const targets = pageOcrTargets(pg), imgOcr = [];
      for (const tg of targets) {
        const lines = await cachedOcr(tg.key);
        if (lines && lines.length) imgOcr.push({ box: tg.box, lines, bg: tg.bg });
      }
      const groups = pageGroups(pg, t, hw, imgOcr);
      const joined = groups.map(g => g.words.map(w => w.t).join(' ')).join('\n').trim();
      if (joined.length >= 12) { cachedText = joined; return { text: cachedText, image: '' }; }
      const c = document.createElement('canvas');
      await R.renderPageTo(pg, c, Math.min(1100, Math.round(pg.w * 1.6)));
      const b64 = c.toDataURL('image/jpeg', 0.82).split(',')[1] || '';
      c.width = c.height = 0;
      cachedImg = b64;
      return { text: joined, image: b64 };
    }
    const deepCtx = await getDeepPageContext(pg.id).catch(() => null);
    const hasDeep = !!(deepCtx && (deepCtx.summary || (Array.isArray(deepCtx.topics) && deepCtx.topics.length)));
    const compactSummary = hasDeep ? [
      deepCtx.summary ? `Summary: ${deepCtx.summary}` : '',
      Array.isArray(deepCtx.topics) && deepCtx.topics.length ? `Topics: ${deepCtx.topics.join(', ')}` : ''
    ].filter(Boolean).join('\n').slice(0, 600) : '';
    const deepBox = hasDeep ? h('div', { class: 'ask-deep' },
      h('div', { class: 'ask-deep-head' }, h('span', { class: 'di-badge' }, 'From Deep Index')),
      deepCtx.summary ? h('div', { class: 'ask-deep-text' }, deepCtx.summary) : null,
      Array.isArray(deepCtx.topics) && deepCtx.topics.length
        ? h('div', { class: 'di-pills' }, deepCtx.topics.map(tp => h('span', { class: 'di-pill' }, tp)))
        : null
    ) : null;
    const presets = [
      ['Summarize page', 'Summarize this page clearly in 3 to 5 short sentences.'],
      ['Key points', 'List the main key points from this page clearly.'],
      ['Explain simply', 'Explain the main concepts on this page in simple words for a student.'],
      ['Quiz me', 'Create 3 short study quiz questions with answers from this page.']
    ];
    let job = 0, lastAns = '';
    const ansEl = h('div', { class: 'ask-page-ans' }, h('span', { class: 'tsel-wait' }, 'Thinking…'));
    const inp = h('input', { class: 'inp', type: 'text', placeholder: 'Ask a question about this page…' });
    const copyBtn = h('button', { class: 'btn sm', type: 'button', disabled: true, onclick: async () => { try { await navigator.clipboard.writeText(lastAns); toast('Copied', 1400); } catch { toast('Could not copy.'); } } }, 'Copy');
    const chipEls = presets.map(([lbl, q]) => h('button', { class: 'btn sm tsel-tab', type: 'button', onclick: () => { inp.value = ''; run(q); } }, lbl));
    const form = h('form', { class: 'tsel-ask-form', onsubmit: e => { e.preventDefault(); const q = inp.value.trim(); if (q) run(q); } }, inp, h('button', { class: 'btn sm primary', type: 'submit' }, 'Ask'));
    async function run(q) {
      const my = ++job;
      chipEls.forEach((el, idx) => el.classList.toggle('on', presets[idx][1] === q));
      ansEl.replaceChildren(h('span', { class: 'tsel-wait' }, 'Thinking…'));
      copyBtn.disabled = true;
      try {
        const pay = await pagePayload();
        if (my !== job) return;
        const qOpts = {};
        if (pay.image) { qOpts.image = pay.image; qOpts.mimeType = 'image/jpeg'; }
        if (compactSummary) qOpts.context = compactSummary;
        const r = await askQuestion(pay.text, q, qOpts);
        if (my !== job) return;
        lastAns = r.text;
        copyBtn.disabled = false;
        ansEl.textContent = r.text;
      } catch (err) {
        if (my !== job) return;
        const off = !navigator.onLine || (err && err.message === 'offline');
        ansEl.replaceChildren(h('span', { class: 'tsel-err' }, off ? 'No internet. Ask AI needs a connection.' : 'Could not get an answer just now.'));
      }
    }
    const body = h('div', { class: 'ask-page-body' },
      deepBox,
      h('div', { class: 'tsel-ask-chips' }, chipEls),
      form,
      ansEl,
      h('div', { class: 'tsel-ans-foot' }, h('span', { class: 'tsel-by' }, `Page ${pNum} · Gemini`), copyBtn)
    );
    modal({ title: `Ask AI · Page ${pNum}`, wide: true, body });
    if (!navigator.onLine && hasDeep) {
      ansEl.replaceChildren(h('span', { class: 'tsel-wait' }, 'Offline — showing Deep Index summary above. Ask follow-up questions when online.'));
      if (deepCtx.summary) { lastAns = deepCtx.summary; copyBtn.disabled = false; }
    } else {
      run(presets[0][1]);
    }
  }

  // --- replay: watch a page being written again, stroke by stroke
  async function replayDialog() {
    commitText();
    const pg = currentPv().page;
    const items = pg.items.slice().sort((a, b) => a.z - b.z);
    if (!items.length) { toast('There is nothing on this page to replay.'); return; }
    const k = Math.min(2.5, 1600 / pg.w);
    const base = document.createElement('canvas'), acc = document.createElement('canvas'), view = h('canvas', { class: 'big-c replay-c' });
    await R.renderPageTo({ ...pg, items: [] }, base, pg.w * k);
    await Promise.all(items.filter(it => it.t === 'im').map(it => R.loadImage(it.a)));
    for (const c of [acc, view]) { c.width = base.width; c.height = base.height; }
    const A = acc.getContext('2d'), V = view.getContext('2d');
    let i = 0, n = 0, speed = 1, playing = true, raf = 0, last = 0, open = true;
    const reset = () => { i = 0; n = 0; A.setTransform(1, 0, 0, 1, 0, 0); A.clearRect(0, 0, acc.width, acc.height); A.drawImage(base, 0, 0); };
    const show = partial => {
      V.setTransform(1, 0, 0, 1, 0, 0);
      V.drawImage(acc, 0, 0);
      if (partial) { V.setTransform(k, 0, 0, k, 0, 0); R.drawItem(V, partial); }
    };
    const bar = h('input', { type: 'range', class: 'mm-range', min: 0, max: items.length, step: 1, value: 0 });
    const playBtn = h('button', { class: 'ic', type: 'button' });
    const sync = () => { playBtn.innerHTML = playing ? I.pause : I.play; playBtn.title = playing ? 'Pause' : 'Play'; bar.value = String(i); };
    const frame = t => {
      raf = 0;
      if (!open) return;
      const dt = Math.min(60, t - (last || t));
      last = t;
      if (playing && i < items.length) {
        const it = items[i], pts = it.t === 's' ? it.p.length / 3 : 0;
        n += dt * speed * (pts ? 0.22 : 0.012); // points per millisecond; other things pause briefly, then appear
        if (n >= (pts || 1)) {
          A.setTransform(k, 0, 0, k, 0, 0);
          R.drawItem(A, it);
          i++; n = 0;
          show(null);
        } else if (pts) show({ ...it, p: it.p.slice(0, Math.max(1, Math.floor(n)) * 3) });
        sync();
      } else if (i >= items.length && playing) { playing = false; sync(); }
      raf = requestAnimationFrame(frame);
    };
    playBtn.onclick = () => { if (i >= items.length) reset(); playing = !playing; sync(); };
    bar.oninput = () => { // jump to a point in the writing
      const to = Number(bar.value);
      reset();
      A.setTransform(k, 0, 0, k, 0, 0);
      for (; i < to; i++) R.drawItem(A, items[i]);
      show(null);
    };
    reset();
    show(null);
    sync();
    const speeds = seg([[0.5, '½×'], [1, '1×'], [2, '2×'], [5, '5×']], 1, v => { speed = v; for (const b of speeds.children) b.classList.toggle('on', b.textContent === ({ 0.5: '½×', 1: '1×', 2: '2×', 5: '5×' })[v]); });
    const m = modal({
      title: 'Replay', wide: true,
      body: h('div', null, h('div', { class: 'big-box' }, view), h('div', { class: 'replay-bar' }, playBtn, bar, speeds)),
      onClose: () => { open = false; cancelAnimationFrame(raf); for (const c of [base, acc, view]) c.width = c.height = 0; }
    });
    m.el.classList.add('xl');
    raf = requestAnimationFrame(frame);
  }

  // --- level and align
  function levelSel() {
    if (!sel) return;
    const strokes = sel.items.filter(it => it.t === 's');
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const it of strokes) for (let i = 0; i < it.p.length; i += 3) { const x = it.p[i], y = it.p[i + 1]; n++; sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const den = n * sxx - sx * sx;
    if (n < 8 || Math.abs(den) < 1e-6) { toast('Select a line or two of handwriting first.'); return; }
    const ang = Math.atan((n * sxy - sx * sy) / den); // the slope the writing runs along
    if (Math.abs(ang) < 0.004) { toast('That writing is already level.'); return; }
    if (Math.abs(ang) > 0.7) { toast('That is tilted too far to be a line of writing.'); return; }
    const b = sel.b, old = sel.items;
    replaceSel(old, old.map(it => R.rotateBy(it, b.x + b.w / 2, b.y + b.h / 2, -ang)));
    toast(`Turned ${Math.abs(ang * 180 / Math.PI).toFixed(1)}° to level it`);
  }

  // Handwriting moves as one block; pictures, shapes, text boxes and the like each move on their own.
  function alignUnits() {
    const ink = sel.items.filter(it => it.t === 's'), rest = sel.items.filter(it => it.t !== 's');
    const units = rest.map(it => ({ items: [it], b: R.bounds(it) }));
    if (ink.length) units.unshift({ items: ink, b: R.unionBounds(ink) });
    return units;
  }

  function alignMenu() {
    if (!sel) return;
    const lines = [...new Set(R.templateGeometry(sel.pv.page).lines.filter(l => l[1] === l[3]).map(l => l[1]))].sort((a, b) => a - b);
    const many = alignUnits().length > 1;
    const items = [
      many ? { label: 'Line up the left edges', icon: I.align, onClick: () => alignSel('l') } : null,
      many ? { label: 'Line up the centres', icon: I.align, onClick: () => alignSel('c') } : null,
      many ? { label: 'Line up the right edges', icon: I.align, onClick: () => alignSel('r') } : null,
      many ? { label: 'Line up the tops', icon: I.align, onClick: () => alignSel('t') } : null,
      many ? { label: 'Line up the bottoms', icon: I.align, onClick: () => alignSel('b') } : null,
      many ? { label: 'Space evenly across', icon: I.flow, onClick: () => alignSel('sx') } : null,
      many ? { label: 'Space evenly down', icon: I.flow, onClick: () => alignSel('sy') } : null,
      lines.length ? { label: 'Sit on the nearest ruled line', icon: I.template, onClick: () => alignSel('line', lines) } : null,
      { label: 'Centre on the page', icon: I.fit, onClick: () => alignSel('page') }
    ].filter(Boolean);
    popMenu(selBar, items);
  }

  function alignSel(how, lines) {
    if (!sel) return;
    const units = alignUnits(), pg = sel.pv.page, all = R.unionBounds(sel.items);
    const move = new Map(); // item -> [dx, dy]
    const set = (u, dx, dy) => { for (const it of u.items) move.set(it, [dx, dy]); };
    if (how === 'page') for (const u of units) set(u, (pg.w - all.w) / 2 - all.x, 0);
    else if (how === 'line') {
      for (const u of units) {
        const bottom = u.b.y + u.b.h - (u.items[0].t === 's' ? u.items[0].w : 0); // strokes' bounds include a margin
        const y = lines.reduce((best, l) => (Math.abs(l - bottom) < Math.abs(best - bottom) ? l : best), lines[0]);
        set(u, 0, y - 1.5 - bottom);
      }
    } else if (how === 'sx' || how === 'sy') {
      const ax = how === 'sx', s = units.slice().sort((a, b) => (ax ? a.b.x - b.b.x : a.b.y - b.b.y));
      const total = s.reduce((t, u) => t + (ax ? u.b.w : u.b.h), 0), span = ax ? all.w : all.h, gap = (span - total) / Math.max(1, s.length - 1);
      let at = ax ? all.x : all.y;
      for (const u of s) { set(u, ax ? at - u.b.x : 0, ax ? 0 : at - u.b.y); at += (ax ? u.b.w : u.b.h) + gap; }
    } else {
      for (const u of units) {
        const dx = how === 'l' ? all.x - u.b.x : how === 'r' ? all.x + all.w - u.b.x - u.b.w : how === 'c' ? all.x + all.w / 2 - u.b.x - u.b.w / 2 : 0;
        const dy = how === 't' ? all.y - u.b.y : how === 'b' ? all.y + all.h - u.b.y - u.b.h : 0;
        set(u, dx, dy);
      }
    }
    const old = sel.items;
    replaceSel(old, old.map(it => { const [dx, dy] = move.get(it) || [0, 0]; return dx || dy ? R.transformItem(it, 1, 0, 0, dx, dy) : it; }));
  }

  // --- PDF pages: add margins to write in, or trim the white borders so the text is larger
  function marginDialog() {
    const pv = currentPv(), pg = pv.page;
    if (!pg.pdf || pg.tpl) { toast('Go to a PDF page first.'); return; }
    const st = { side: 'r', size: 0.5, all: false };
    const all = h('input', { type: 'checkbox', onchange: e => { st.all = e.target.checked; } });
    const targets = () => (st.all ? pages.filter(p => p.pdf && !p.tpl) : [pg]);
    const run = async fn => { m.close(); await reshapePdf(targets(), fn); };
    const m = modal({
      title: 'PDF margins and crop',
      body: h('div', null,
        chipGroup('Add a margin on the', [{ v: 'r', label: 'Right' }, { v: 'l', label: 'Left' }, { v: 'b', label: 'Bottom' }, { v: 't', label: 'Top' }], st.side, v => { st.side = v; }),
        chipGroup('Margin size', [{ v: 0.25, label: 'Small' }, { v: 0.5, label: 'Medium' }, { v: 1, label: 'As wide as the page' }], st.size, v => { st.size = v; }),
        h('label', { class: 'check' }, all, 'Do this for every PDF page in the notebook'),
        h('p', { class: 'modal-text small' }, 'Trimming finds the white border around the print and cuts it off, so the text fills more of the screen. Your writing keeps its place on the PDF either way. "Original size" undoes both.')),
      actions: [
        { label: 'Original size', onClick: () => run(async () => ({ l: 0, t: 0, r: 0, b: 0 })) },
        { label: 'Trim white borders', onClick: () => run(async p => (await trimOf(p)) || p.pm || { l: 0, t: 0, r: 0, b: 0 }) },
        {
          label: 'Add margin', primary: true, onClick: () => run(async p => {
            const o = { l: 0, t: 0, r: 0, b: 0, ...(p.pm || {}) }, pb = R.pdfBox(p);
            o[st.side] += Math.round((st.side === 'l' || st.side === 'r' ? pb.w : pb.h) * st.size);
            return o;
          })
        }
      ]
    });
  }

  // Give pages new margins (fn returns the new {l, t, r, b} for a page) and keep the writing in place on the PDF.
  async function reshapePdf(list, fn) {
    commitText();
    clearSel();
    const b = busy('Working on the pages...'), stay = pvs.indexOf(currentPv());
    try {
      let n = 0;
      for (const p of list) {
        b.set(`Working on the pages... ${++n} of ${list.length}`);
        const old = { l: 0, t: 0, r: 0, b: 0, ...(p.pm || {}) }, pb = R.pdfBox(p), nu = await fn(p);
        if (['l', 't', 'r', 'b'].every(k => nu[k] === old[k])) continue;
        const dx = nu.l - old.l, dy = nu.t - old.t;
        if (dx || dy) {
          const items = p.items.slice(), moved = items.map(it => R.transformItem(it, 1, 0, 0, dx, dy));
          removeItems(p, items);
          addItems(p, moved);
        }
        if (nu.l || nu.t || nu.r || nu.b) p.pm = nu; else delete p.pm;
        p.w = Math.round((pb.w + nu.l + nu.r) * 100) / 100;
        p.h = Math.round((pb.h + nu.t + nu.b) * 100) / 100;
        dirty(p);
      }
      undoStack.length = 0; // earlier undo steps would put writing back in the old place
      redoStack.length = 0;
      updateUndoUi();
      for (const v of pvs) v.links = undefined;
      structureChanged(stay);
    } finally { b.done(); }
  }

  // Where the print sits on a PDF page: returns negative margins that cut the white border off, or null.
  async function trimOf(p) {
    const pb = R.pdfBox(p), k = 0.6;
    let c;
    try { c = await renderPdfPage(p.pdf.a, p.pdf.i, k); } catch { return null; }
    if (!c) return null;
    const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
    c.width = c.height = 0;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (d[o + 3] > 40 && d[o] + d[o + 1] + d[o + 2] < 690) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return null; // a blank page
    const pad = 10, r = v => Math.round(v);
    const l = Math.max(0, x0 / k - pad), t = Math.max(0, y0 / k - pad), rt = Math.max(0, pb.w - (x1 + 1) / k - pad), bt = Math.max(0, pb.h - (y1 + 1) / k - pad);
    if (l + rt < 12 && t + bt < 12) return { l: 0, t: 0, r: 0, b: 0 }; // nothing worth trimming
    return { l: -r(l), t: -r(t), r: -r(rt), b: -r(bt) };
  }

  // --- journal: a page per day, reached through a calendar
  function journalGo(key) {
    let i = pages.findIndex(p => p.day === key);
    if (i >= 0) { scrollToPage(i); return; }
    const pg = newDayPage(doc, key);
    i = dayIndex(pages, key);
    pages.splice(i, 0, pg);
    dirtyPages.add(pg);
    structureChanged(i);
  }

  function journalStepDay(dir) {
    const curP = currentPv()?.page;
    const curKey = (curP && curP.day) ? curP.day : dayKey();
    const [y, m, d] = curKey.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + dir);
    journalGo(dayKey(dt));
  }

  function calendarDialog() {
    const today = dayKey(), cur = currentPv().page.day || today;
    let y = +cur.slice(0, 4), mo = +cur.slice(5, 7) - 1, m = null;
    const body = h('div', { class: 'cal' });
    const step = d => { mo += d; if (mo < 0) { mo = 11; y--; } else if (mo > 11) { mo = 0; y++; } draw(); };
    const draw = () => {
      const made = new Map(); // day -> does it have anything written on it
      for (const p of pages) if (p.day) made.set(p.day, made.get(p.day) || p.items.length > 0);

      // Writing streak calculation
      let streak = 0;
      const todayDate = new Date();
      let checkDt = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate());
      let checkKey = dayKey(checkDt);
      if (!made.get(checkKey)) {
        checkDt.setDate(checkDt.getDate() - 1);
        checkKey = dayKey(checkDt);
      }
      while (made.get(checkKey)) {
        streak++;
        checkDt.setDate(checkDt.getDate() - 1);
        checkKey = dayKey(checkDt);
      }
      let totalJournaled = 0;
      for (const v of made.values()) if (v) totalJournaled++;

      const streakBanner = h('div', { class: 'cal-streak-banner' },
        h('span', { class: 'cal-fire' }, '🔥'),
        h('b', null, streak > 0 ? `${streak}-day writing streak!` : 'Start your streak today!'),
        h('span', { class: 'cal-streak-sub' }, `${totalJournaled} day${totalJournaled === 1 ? '' : 's'} written`)
      );

      const lead = (new Date(y, mo, 1).getDay() + 6) % 7, n = new Date(y, mo + 1, 0).getDate(); // weeks start on Monday
      const cells = [];
      for (let i = 0; i < lead; i++) cells.push(h('span'));
      for (let d = 1; d <= n; d++) {
        const key = `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        cells.push(h('button', {
          class: 'cal-d' + (made.get(key) ? ' has' : made.has(key) ? ' made' : '') + (key === today ? ' today' : '') + (key === cur ? ' cur' : ''), type: 'button',
          onclick: () => { m.close(); journalGo(key); }
        }, String(d)));
      }

      const tplSelect = h('select', {
        class: 'inp sm',
        onchange: async (e) => {
          const newTpl = e.target.value;
          doc.template = newTpl;
          doc.modified = Date.now();
          await db.put('docs', doc);
          const curP = currentPv()?.page;
          if (curP && curP.day) {
            curP.template = newTpl;
            dirtyPages.add(curP);
            structureChanged();
          }
          toast('Journal template: ' + newTpl);
        }
      },
        h('option', { value: 'focus', selected: doc.template === 'focus' }, 'Daily Focus & Study'),
        h('option', { value: 'braindump', selected: doc.template === 'braindump' }, 'Brain Dump Matrix'),
        h('option', { value: 'planner', selected: doc.template === 'planner' }, 'Daily Planner'),
        h('option', { value: 'ruled', selected: doc.template === 'ruled' || !doc.template }, 'Ruled Lines (9 mm)'),
        h('option', { value: 'todo', selected: doc.template === 'todo' }, 'Checklist'),
        h('option', { value: 'cornell', selected: doc.template === 'cornell' }, 'Cornell Notes'),
        h('option', { value: 'dots', selected: doc.template === 'dots' }, 'Dotted')
      );
      const tplRow = h('div', { class: 'journal-template-row' },
        h('span', { class: 'small muted' }, 'Default layout:'),
        tplSelect
      );

      fill(body,
        streakBanner,
        h('div', { class: 'cal-head' },
          h('button', { class: 'ic sm', type: 'button', title: 'Earlier month', html: I.back, onclick: () => step(-1) }),
          h('b', null, new Date(y, mo, 1).toLocaleDateString([], { month: 'long', year: 'numeric' })),
          h('button', { class: 'ic sm', type: 'button', title: 'Later month', html: I.fwd, onclick: () => step(1) })),
        h('div', { class: 'cal-grid' }, ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(w => h('span', { class: 'cal-w' }, w)), cells),
        tplRow,
        h('p', { class: 'modal-text small' }, 'Filled days have writing on them. Tap any day to open its page; a new page is made if there is none.'));
    };
    draw();
    m = modal({ title: 'Journal', body, actions: [{ label: 'Close' }, { label: 'Today', primary: true, onClick: () => journalGo(today) }] });
  }

  // --- several pages at once (pages panel > Select pages)
  const pickedPages = () => pages.filter(p => picked.has(p.id)); // in notebook order
  const clonePage = (p, docId) => {
    const t = Date.now();
    return { ...p, id: uid(), docId, dels: {}, modified: t, items: p.items.map(it => ({ ...it, id: uid(), m: t })) };
  };

  // Tap = add or remove one page; Shift+click = everything from the last one tapped to this one.
  function pickCard(i, range) {
    if (range && lastPick >= 0) for (let k = Math.min(i, lastPick); k <= Math.max(i, lastPick); k++) picked.add(pages[k].id);
    else if (picked.has(pages[i].id)) picked.delete(pages[i].id);
    else picked.add(pages[i].id);
    lastPick = i;
    updatePick();
  }

  function updatePick() {
    const live = new Set(pages.map(p => p.id));
    for (const id of [...picked]) if (!live.has(id)) picked.delete(id);
    if (panelList) for (const c of panelList.querySelectorAll('.thumb')) c.classList.toggle('picked', picked.has(c.getAttribute('data-pid')));
    if (!pickBar) return;
    const n = picked.size, all = n === pages.length;
    pickBar.replaceChildren(
      h('b', null, n ? `${n} selected` : 'Tap pages'),
      h('div', { class: 'pick-row' },
        h('button', { class: 'chip sm', type: 'button', onclick: () => { if (all) picked.clear(); else for (const p of pages) picked.add(p.id); updatePick(); } }, all ? 'None' : 'All'),
        // Every other page, e.g. papers with Hindi on even pages and English on odd ones (page numbers start at 1).
        h('button', { class: 'chip sm', type: 'button', title: 'Pages 1, 3, 5...', onclick: () => { picked.clear(); pages.forEach((p, i) => { if (i % 2 === 0) picked.add(p.id); }); updatePick(); } }, 'Odd'),
        h('button', { class: 'chip sm', type: 'button', title: 'Pages 2, 4, 6...', onclick: () => { picked.clear(); pages.forEach((p, i) => { if (i % 2 === 1) picked.add(p.id); }); updatePick(); } }, 'Even'),
        h('button', { class: 'btn sm primary', type: 'button', onclick: e => pickMenu(e.currentTarget) }, 'Actions')));
  }

  async function pickMenu(anchor) {
    const n = picked.size, clip = (await db.getMeta('clipPages')) || [];
    const need = fn => () => { if (!picked.size) { toast('Tap the pages you want first.'); return; } fn(); };
    const s = n === 1 ? '' : 's';
    popMenu(anchor, [
      { label: 'Copy', icon: I.copy, onClick: need(copyPicked) },
      clip.length ? { label: `Paste ${clip.length} copied page${clip.length === 1 ? '' : 's'}`, icon: I.paste, onClick: () => pastePages(n ? pages.indexOf(pickedPages().pop()) : pvs.indexOf(currentPv())) } : null,
      { label: 'Duplicate', icon: I.pages, onClick: need(duplicatePicked) },
      '-',
      { label: 'Move to the start', icon: I.up, onClick: need(() => movePicked('start')) },
      { label: 'Move to the end', icon: I.down, onClick: need(() => movePicked('end')) },
      {
        label: 'Move after page...', icon: I.move, onClick: need(async () => {
          const v = await promptText(`Move ${n} page${s} after page`, '', `0 (the start) to ${pages.length}`);
          if (v == null || v === '' || isNaN(parseInt(v, 10))) return;
          movePicked(clamp(parseInt(v, 10), 0, pages.length));
        })
      },
      '-',
      { label: 'Copy to another notebook', icon: I.book, onClick: need(() => pickedToNotebook(false)) },
      { label: 'Move to another notebook', icon: I.move, onClick: need(() => pickedToNotebook(true)) },
      { label: 'Export as PDF', icon: I.share, onClick: need(async () => { commitText(); await flush().catch(saveFailed); (await import('./export.js')).exportFlow(doc.id, pickedPages().map(p => p.id)); }) },
      { label: 'Print', icon: I.print, onClick: need(() => printPages(pickedPages())) },
      { label: pickedPages().every(p => p.bm) && n ? 'Remove bookmarks' : 'Bookmark', icon: I.star, onClick: need(bookmarkPicked) },
      '-',
      { label: `Delete ${n || ''} page${s}`.replace('  ', ' '), icon: I.trash, danger: true, onClick: need(deletePicked) }
    ].filter(Boolean), { align: 'right' });
  }

  async function copyPicked() {
    const sel = pickedPages();
    await db.setMeta('clipPages', sel.map(p => ({ ...p, items: p.items.slice() })));
    toast(`Copied ${sel.length} page${sel.length === 1 ? '' : 's'}. Paste them here or in any notebook from the pages panel.`, 3200);
  }

  // Copied pages go in after page index i, in this or any other notebook.
  async function pastePages(i) {
    const src = (await db.getMeta('clipPages')) || [];
    if (!src.length) { toast('No pages copied yet. Use Select pages, then Actions > Copy.'); return; }
    const copies = src.map(p => { const c = clonePage(p, doc.id); delete c.trashed; delete c.ti; c.items = (c.items || []).map(voiceCopy).filter(Boolean); return c; });
    await Promise.all(copies.flatMap(p => [p.bg && R.loadImage(p.bg.a), ...p.items.filter(it => it.t === 'im').map(it => R.loadImage(it.a))]));
    const at = clamp(i, -1, pages.length - 1) + 1;
    pages.splice(at, 0, ...copies);
    for (const c of copies) dirtyPages.add(c);
    if (pickMode) { picked.clear(); for (const c of copies) picked.add(c.id); }
    structureChanged(at);
    toast(`Pasted ${copies.length} page${copies.length === 1 ? '' : 's'}`);
  }

  function duplicatePicked() {
    const sel = pickedPages(), at = pages.indexOf(sel[sel.length - 1]) + 1;
    const copies = sel.map(p => clonePage(p, doc.id));
    pages.splice(at, 0, ...copies);
    for (const c of copies) dirtyPages.add(c);
    picked.clear();
    for (const c of copies) picked.add(c.id);
    structureChanged(at);
  }

  // where: 'start', 'end', or n = after the page that is number n now.
  function movePicked(where) {
    const sel = pickedPages(), rest = pages.filter(p => !picked.has(p.id));
    const at = where === 'start' ? 0 : where === 'end' ? rest.length : rest.filter(p => pages.indexOf(p) < where).length;
    rest.splice(at, 0, ...sel);
    pages.splice(0, pages.length, ...rest);
    structureChanged(at);
  }

  function bookmarkPicked() {
    const sel = pickedPages(), all = sel.every(p => p.bm);
    for (const p of sel) { p.bm = !all; dirty(p); }
    updateIndicator();
    fillPanel();
  }

  async function deletePicked() {
    const sel = pickedPages(), n = sel.length;
    if (n >= pages.length) { toast('A notebook needs at least one page. Leave one unselected.'); return; }
    if (n > 1 && !await confirmBox('Delete pages', `Move ${n} pages to the bin? They can be restored for ${TRASH_DAYS} days.`, 'Delete', true)) return;
    commitText();
    await flush().catch(saveFailed);
    const first = pages.indexOf(sel[0]);
    const at = new Map(sel.map(p => [p, pages.indexOf(p)]));
    for (const pg of sel) {
      pages.splice(pages.indexOf(pg), 1);
      dirtyPages.delete(pg);
      gonePages.add(pg.id);
      verRecord([pg]);
      await trashPage(pg, doc, at.get(pg));
    }
    picked.clear();
    structureChanged(Math.min(first, pages.length - 1));
    toast(`${n} page${n === 1 ? ' is' : 's are'} in the bin for ${TRASH_DAYS} days`);
  }

  async function pickedToNotebook(move) {
    const sel = pickedPages(), n = sel.length;
    if (move && n >= pages.length) { toast('A notebook needs at least one page. Leave one unselected.'); return; }
    const d = await chooseNotebook(`${move ? 'Move' : 'Copy'} ${n} page${n === 1 ? '' : 's'} to`, doc.id);
    if (!d) return;
    commitText();
    await flush().catch(saveFailed);
    const dest = await db.get('docs', d.id);
    if (!dest || dest.deleted || dest.trashed) { toast('That notebook is no longer in your library.'); return; }
    const t = Date.now();
    let recs;
    if (move) {
      const first = pages.indexOf(sel[0]);
      for (const pg of sel) { pages.splice(pages.indexOf(pg), 1); dirtyPages.delete(pg); gonePages.add(pg.id); }
      recs = sel.map(pg => ({ ...pg, docId: dest.id, modified: t })); // the same pages, now belonging to the other notebook
      await db.putMany('pages', recs);
      picked.clear();
      structureChanged(Math.min(first, pages.length - 1));
    } else {
      recs = sel.map(p => clonePage(p, dest.id));
      await db.putMany('pages', recs);
    }
    await db.put('docs', { ...dest, pages: [...(dest.pages || []), ...recs.map(p => p.id)], modified: Date.now() });
    toast(`${n} page${n === 1 ? '' : 's'} ${move ? 'moved' : 'copied'} to the end of "${dest.title}"`, 3200);
  }

  const thumbTimers = new Map();
  function refreshThumb(page) {
    const c = thumbs.get(page.id);
    if (!c) return;
    clearTimeout(thumbTimers.get(page.id));
    thumbTimers.set(page.id, setTimeout(() => { if (!destroyed && panelOpen) R.renderPageTo(page, c, 220).catch(() => {}); }, 700));
  }

  // ------------------------------------------------------------------ toolbar
  const TOOLS = [
    ['pen', I.pen, 'Pen (P)'], ['hl', I.hl, 'Highlighter (H)'], ['eraser', I.eraser, 'Eraser (E)'],
    ['lasso', I.lasso, 'Select (L)'], ['shape', I.shape, 'Shapes (S)'], ['text', I.text, 'Text (T)'],
    ['tape', I.tape, 'Tape (A)'], ['laser', I.laser, 'Laser pointer (K)']
  ];

  function renderTools() {
    toolsEl.replaceChildren(
      ...TOOLS.map(([id, icon, title]) => h('button', {
        class: 'ic tool' + (prefs.tool === id ? ' on' : '') + (id === 'pen' ? ' more' : ''), type: 'button',
        title: id === 'pen' ? title + '. Tap again to choose the pen type' : title, html: icon,
        // Tapping the pen while it is already chosen opens the pen types.
        onclick: e => { if (id === 'pen' && prefs.tool === 'pen' && !readOnly) penTypeMenu(e.currentTarget); else setTool(id); }
      })),
      h('button', { class: 'ic tool', type: 'button', title: 'Insert: picture, scan, sticky note, table, saved element', html: I.insert, onclick: e => insertMenu(e.currentTarget) }));
  }

  const STYLE_NAMES = {
    fountain: 'Fountain pen',
    ball: 'Ballpoint',
    brush: 'Brush pen',
    calligraphy: 'Calligraphy (Roll nib)',
    pencil: 'Pencil (Tilt shade)'
  };

  function penTypeMenu(anchor) {
    const cur = prefs.pen.style || 'fountain';
    const hint = {
      fountain: 'follows pressure',
      ball: 'even line',
      brush: 'strong thick & thin',
      calligraphy: 'barrel roll rotates nib angle',
      pencil: 'tilt flat to shade'
    };
    popMenu(anchor, [
      ...Object.keys(STYLE_NAMES).map(v => ({
        label: `${v === cur ? '✓ ' : '    '}${STYLE_NAMES[v]} (${hint[v]})`, icon: I.pen,
        onClick: () => { prefs.pen.style = v; savePrefs(); renderOpts(); }
      })),
      '-',
      { label: stabName('pen') + '...', icon: I.pen, onClick: () => stabPopover(anchor, 'pen') },
      {
        label: `Apple Pencil only: ${prefs.applePencilOnly ? 'ON' : 'OFF'}`,
        icon: I.pen,
        onClick: () => {
          prefs.applePencilOnly = !prefs.applePencilOnly;
          savePrefs();
          toast(prefs.applePencilOnly ? 'Apple Pencil only is ON (fingers scroll & zoom, only pencil writes)' : 'Apple Pencil only is OFF');
        }
      },
      {
        label: `Pencil hover preview: ${prefs.penHoverPreview !== false ? 'ON' : 'OFF'}`,
        icon: I.eye,
        onClick: () => {
          prefs.penHoverPreview = prefs.penHoverPreview === false;
          savePrefs();
          if (prefs.penHoverPreview === false) penHoverCur.hidden = true;
          toast(prefs.penHoverPreview !== false ? 'Pencil hover preview is ON' : 'Pencil hover preview is OFF');
        }
      }
    ]);
  }

  function setTool(t) {
    commitText();
    if (t !== 'lasso') clearSel();
    prefs.tool = t;
    savePrefs();
    eraserCur.hidden = true;
    penHoverCur.hidden = true;
    vp.dataset.tool = t;
    renderTools();
    renderOpts();
  }

  function swatches(key, defaultColors) {
    const prefKey = key + 'Colors';
    if (!Array.isArray(prefs[prefKey]) || prefs[prefKey].length !== defaultColors.length) {
      prefs[prefKey] = [...defaultColors];
    }
    const colors = prefs[prefKey];
    const cur = prefs[key].color;
    const pick = c => {
      prefs[key].color = c;
      savePrefs();
      if (key === 'text' && textEd) { textEd.color = inkFor(textEd.pv, c); styleTa(); textEd.ta.focus(); }
      renderOpts();
    };

    const btns = colors.map((c, i) => {
      let held = false, holdT = 0;
      const isSelected = cur === c;
      const openEditor = btn => colorPopover(btn, key, i, defaultColors);

      return h('button', {
        class: 'sw' + (isSelected ? ' on' : ''),
        type: 'button',
        title: `${c} (tap again or hold to edit)`,
        style: { '--c': c },
        onpointerdown: e => {
          held = false;
          clearTimeout(holdT);
          const btn = e.currentTarget;
          holdT = setTimeout(() => { held = true; openEditor(btn); }, 450);
        },
        onpointerup: () => clearTimeout(holdT),
        onpointerleave: () => clearTimeout(holdT),
        oncontextmenu: e => { // a long press on Android sends this as well as the hold above: open one pop-up, not two
          e.preventDefault();
          clearTimeout(holdT);
          if (!held) { held = true; openEditor(e.currentTarget); }
        },
        onclick: e => {
          if (held) { held = false; return; }
          if (isSelected) {
            openEditor(e.currentTarget);
          } else {
            pick(c);
          }
        }
      });
    });

    const custom = h('label', { class: 'sw custom' + (colors.includes(cur) ? '' : ' on'), title: 'Custom colour', style: { '--c': colors.includes(cur) ? 'transparent' : cur } },
      h('input', { type: 'color', value: cur, onchange: e => pick(e.target.value) }));
    return [...btns, custom];
  }

  function colorPopover(anchor, key, slotIdx, defaultColors) {
    const prefKey = key + 'Colors';
    const curColors = prefs[prefKey] || [];
    const activeColor = curColors[slotIdx] || prefs[key].color;
    let close = null;

    const PALETTE = key === 'hl' ? [
      '#ffd43b', '#8ce99a', '#74c0fc', '#faa2c1', '#ffa94d',
      '#ffe066', '#b2f2bb', '#a5d8ff', '#ffc9c9', '#d0bfff',
      '#fab005', '#40c057', '#228be6', '#f06595', '#fd7e14'
    ] : [
      '#141517', '#495057', '#868e96', '#e03131', '#e8590c',
      '#f08c00', '#2f9e44', '#0c8599', '#1971c2', '#9c36b5',
      '#ff8787', '#ffa94d', '#ffd43b', '#8ce99a', '#66d9e8',
      '#74c0fc', '#b197fc', '#faa2c1', '#fcc419', '#ffffff'
    ];

    const pickColor = newCol => {
      if (slotIdx !== undefined && Array.isArray(prefs[prefKey])) {
        prefs[prefKey][slotIdx] = newCol;
      }
      prefs[key].color = newCol;
      savePrefs();
      if (key === 'text' && textEd) { textEd.color = inkFor(textEd.pv, newCol); styleTa(); textEd.ta.focus(); }
      renderOpts();
      if (close) close();
    };

    const grid = h('div', { class: 'swrow', style: 'padding: 4px; max-width: 195px; gap: 6px; display: grid; grid-template-columns: repeat(5, 1fr); justify-items: center;' },
      PALETTE.map(c => h('button', {
        class: 'sw' + (activeColor && activeColor.toLowerCase() === c.toLowerCase() ? ' on' : ''),
        type: 'button',
        title: c,
        style: { '--c': c, width: '28px', height: '28px' },
        onclick: () => pickColor(c)
      }))
    );

    const customInp = h('input', {
      type: 'color',
      value: (activeColor && activeColor.startsWith('#')) ? activeColor : '#141517',
      style: 'position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer;',
      onchange: e => pickColor(e.target.value)
    });

    const customBtn = h('label', {
      class: 'btn sm',
      style: 'position: relative; overflow: hidden; display: flex; align-items: center; justify-content: center; gap: 6px; cursor: pointer; margin-top: 8px;'
    }, [
      h('span', { style: `display: inline-block; width: 14px; height: 14px; border-radius: 50%; background: ${activeColor}; border: 1px solid var(--line);` }),
      'Color Wheel / Hex...',
      customInp
    ]);

    const canReset = defaultColors && defaultColors[slotIdx] && defaultColors[slotIdx] !== activeColor;
    const popContent = h('div', { style: 'padding: 10px; min-width: 195px;' }, [
      h('div', { style: 'font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;' }, [
        h('span', null, slotIdx !== undefined ? `Color slot #${slotIdx + 1}` : 'Choose color'),
        canReset ? h('button', {
          type: 'button',
          style: 'border: none; background: transparent; font-size: 11px; color: var(--accent); cursor: pointer; padding: 0;',
          onclick: () => pickColor(defaultColors[slotIdx])
        }, 'Reset') : h('span', { style: 'font-family: monospace; font-size: 11px;' }, activeColor)
      ]),
      grid,
      customBtn
    ]);

    close = popover(anchor, popContent);
  }

  // Tip sizes are stored in page units (points) and shown in millimetres, as on paper.
  const fmtMm = pt => { const mm = pt * MM; return (mm < 1 ? String(Math.round(mm * 100) / 100) : mm.toFixed(1)) + ' mm'; };

  // Preset dots (given in mm) followed by a button showing the exact size, which opens a slider.
  function sizes(key, defaultMms, maxMm) {
    const prefKey = key + 'Sizes';
    if (!Array.isArray(prefs[prefKey]) || prefs[prefKey].length !== defaultMms.length) {
      prefs[prefKey] = [...defaultMms];
    }
    const mms = prefs[prefKey];
    const cur = prefs[key].size;
    const minMm = mms[0] >= 2 ? 1 : 0.1;
    const btns = mms.map((mm, i) => {
      const s = mmToPt(mm);
      const isSelected = Math.abs(cur - s) < 0.02;
      const dotSize = Math.max(3, Math.min(16, Math.round(mm * 10)));
      const dotColor = key === 'eraser' ? 'var(--muted)' : prefs[key].color;
      return h('button', {
        class: 'sz' + (isSelected ? ' on' : ''),
        type: 'button',
        title: `${mm} mm (tap again to edit size)`,
        onclick: e => {
          if (isSelected) {
            sizePopover(e.currentTarget, key, minMm, maxMm, i);
          } else {
            prefs[key].size = s;
            savePrefs();
            renderOpts();
          }
        }
      }, h('span', { class: 'dot', style: { width: dotSize + 'px', height: dotSize + 'px', background: dotColor, opacity: key === 'hl' ? 0.75 : 1, boxShadow: key === 'hl' ? '0 0 0 1px rgba(0,0,0,0.18) inset' : '0 0 0 1.5px rgba(134,142,150,.75)' } }));
    });
    return [...btns, h('button', {
      class: 'mm',
      type: 'button',
      title: 'Current tip size (tap to adjust)',
      onclick: e => {
        const matchedSlot = mms.findIndex(mm => Math.abs(cur - mmToPt(mm)) < 0.02);
        sizePopover(e.currentTarget, key, minMm, maxMm, matchedSlot >= 0 ? matchedSlot : undefined);
      }
    }, fmtMm(cur))];
  }

  function sizePopover(anchor, key, minMm, maxMm, slotIdx) {
    const prefKey = key + 'Sizes';
    const val = h('b', null, fmtMm(prefs[key].size));
    const line = h('span');
    const show = () => {
      val.textContent = fmtMm(prefs[key].size);
      line.style.height = Math.max(1, prefs[key].size * scale) + 'px'; // as thick as it will be on the page right now
      line.style.background = key === 'eraser' ? 'var(--muted)' : prefs[key].color;
      const pill = optsEl.querySelector('.mm'); // the tool bar may have been redrawn since the slider opened
      if (pill) pill.textContent = fmtMm(prefs[key].size);
    };
    const rng = h('input', {
      type: 'range', class: 'mm-range', min: minMm, max: maxMm, step: maxMm > 4 ? 0.25 : 0.05,
      value: Math.round(prefs[key].size * MM * 100) / 100,
      oninput: () => {
        const mmVal = Math.round(Number(rng.value) * 100) / 100;
        prefs[key].size = mmToPt(mmVal);
        if (slotIdx !== undefined && Array.isArray(prefs[prefKey])) {
          prefs[prefKey][slotIdx] = mmVal;
        }
        show();
      },
      onchange: () => { savePrefs(); renderOpts(); }
    });
    show();
    popover(anchor, h('div', { class: 'mm-pop' },
      h('div', { class: 'mm-head' },
        h('span', null, slotIdx !== undefined ? `Tip preset #${slotIdx + 1}` : 'Tip size'),
        val
      ),
      rng,
      h('div', { class: 'mm-prev' }, line)
    ), {
      onClose: () => { savePrefs(); renderOpts(); }
    });
  }

  // Stabilisation: a button in the tool bar with the current value, which opens a slider (vB54).
  const stabName = key => 'Stabilisation: ' + (prefs[key].stab || 'off');
  function stabBtn(key) {
    return h('button', {
      class: 'mm stab', type: 'button', title: 'Stabilisation: steadier lines, less hand shake',
      onclick: e => stabPopover(e.currentTarget, key)
    }, stabName(key));
  }

  function stabPopover(anchor, key) {
    const val = h('b', null, String(prefs[key].stab || 0));
    const rng = h('input', {
      type: 'range', class: 'mm-range', min: 0, max: 100, step: 5, value: prefs[key].stab || 0, 'aria-label': 'Stabilisation',
      oninput: () => {
        prefs[key].stab = Number(rng.value);
        val.textContent = rng.value;
        const pill = optsEl.querySelector('.stab'); // the tool bar may have been redrawn since the slider opened
        if (pill) pill.textContent = stabName(key);
      },
      onchange: () => savePrefs()
    });
    popover(anchor, h('div', { class: 'mm-pop' },
      h('div', { class: 'mm-head' }, h('span', null, 'Stabilisation'), val), rng,
      h('div', { class: 'stab-hint' }, '0 is off. 20 to 30 suits handwriting. Higher is for long, steady curves: the line then follows a little behind the pen.')
    ), { onClose: () => { savePrefs(); renderOpts(); } });
  }

  const seg = (items, cur, onPick) => h('div', { class: 'seg' }, items.map(([v, label]) =>
    h('button', { class: v === cur ? 'on' : '', type: 'button', onclick: () => onPick(v) }, label)));

  // Favourite pens: saved colour + tip size + style, one tap to switch. Hold (or right-click) one to remove it.
  function favPens() {
    const cur = prefs.pen, favs = prefs.favs || (prefs.favs = []);
    const same = f => f.color === cur.color && Math.abs(f.size - cur.size) < 0.02 && (f.style || 'fountain') === (cur.style || 'fountain');
    const chips = favs.map((f, i) => {
      let held = false, t = 0;
      const remove = () => popMenu(b, [{ label: 'Remove this favourite', icon: I.trash, danger: true, onClick: () => { favs.splice(i, 1); savePrefs(); renderOpts(); } }]);
      const d = clamp(f.size * 3.4, 4, 17);
      const b = h('button', {
        class: 'fav' + (same(f) ? ' on' : ''), type: 'button',
        title: `${fmtMm(f.size)} ${STYLE_NAMES[f.style] || 'Fountain'} (hold to remove)`,
        onpointerdown: () => { held = false; clearTimeout(t); t = setTimeout(() => { held = true; remove(); }, 600); },
        onpointerup: () => clearTimeout(t),
        onpointerleave: () => clearTimeout(t),
        oncontextmenu: e => { e.preventDefault(); clearTimeout(t); if (!held) { held = true; remove(); } },
        onclick: () => {
          if (held) { held = false; return; }
          Object.assign(prefs.pen, { color: f.color, size: f.size, style: f.style || 'fountain' });
          savePrefs();
          renderOpts();
        }
      }, h('span', { class: 'dot', style: { width: d + 'px', height: d + 'px', background: f.color } }), h('small', null, fmtMm(f.size).replace(' mm', '')));
      return b;
    });
    const add = h('button', {
      class: 'ic sm', type: 'button', title: 'Save this pen as a favourite', html: I.star,
      onclick: () => {
        if (favs.some(same)) { toast('This pen is already a favourite.'); return; }
        if (favs.length >= 8) { toast('Eight favourites is the limit. Hold one to remove it.'); return; }
        favs.push({ color: cur.color, size: cur.size, style: cur.style || 'fountain' });
        savePrefs();
        renderOpts();
      }
    });
    return [...chips, add];
  }

  function renderOpts() {
    const t = prefs.tool;
    let kids = [];
    if (t === 'pen') {
      kids = [
        ...favPens(), h('div', { class: 'vsep' }),
        ...swatches('pen', PEN_COLORS), h('div', { class: 'vsep' }),
        ...sizes('pen', [0.3, 0.5, 0.7, 1.0], 3), stabBtn('pen')
      ];
    }
    else if (t === 'hl') {
      const hasPdf = pvs.some(pv => pv.page && pv.page.pdf && !pv.page.tpl);
      kids = [
        ...swatches('hl', HL_COLORS),
        h('div', { class: 'vsep' }),
        ...sizes('hl', [3.5, 5.5, 8.5], 14), stabBtn('hl')
      ];
      if (hasPdf) {
        kids.push(
          h('div', { class: 'vsep' }),
          h('span', { class: 'lbl' }, 'PDF:'),
          seg([['free', 'Free'], ['hl', 'Highlight'], ['ul', 'Underline'], ['st', 'Strike']], prefs.hl.mode || 'free', v => { prefs.hl.mode = v; savePrefs(); renderOpts(); })
        );
      }
    }
    else if (t === 'eraser') {
      kids = [
        seg([['stroke', 'Whole stroke'], ['precise', 'Precise']], prefs.eraser.mode, v => { prefs.eraser.mode = v; savePrefs(); renderOpts(); }),
        h('div', { class: 'vsep' }),
        h('span', { class: 'lbl' }, 'Erases'),
        seg([['all', 'Everything'], ['pen', 'Pen only'], ['hl', 'Highlighter only']], prefs.eraser.only || 'all', v => { prefs.eraser.only = v; savePrefs(); renderOpts(); }),
        h('div', { class: 'vsep' }), ...sizes('eraser', [3, 5.5, 10.5], 20)
      ];
    } else if (t === 'shape') {
      const fill = prefs.shape.fill;
      const fillPick = v => { prefs.shape.fill = v; savePrefs(); renderOpts(); };
      kids = [
        seg(SHAPES, prefs.shape.kind, v => { prefs.shape.kind = v; savePrefs(); renderOpts(); }),
        h('div', { class: 'vsep' }), ...swatches('shape', PEN_COLORS), h('div', { class: 'vsep' }), ...sizes('shape', [0.4, 0.8, 1.4], 3),
        h('div', { class: 'vsep' }), h('span', { class: 'lbl' }, 'Fill'),
        h('button', { class: 'sw nofill' + (fill ? '' : ' on'), type: 'button', title: 'No fill', onclick: () => fillPick(null) }),
        ...FILL_COLORS.map(c => h('button', { class: 'sw' + (fill === c ? ' on' : ''), type: 'button', title: 'Fill', style: { '--c': c }, onclick: () => fillPick(c) }))
      ];
    } else if (t === 'text') {
      const cur = textEd ? { ...textEd, size: textEd.fs } : prefs.text; // the bar shows the box being typed in
      const tgl = (k, label, title) => h('button', {
        class: 'tgl ' + k + (cur[k] ? ' on' : ''), type: 'button', title, onclick: () => textStyle(k, !cur[k])
      }, label);
      kids = [...swatches('text', PEN_COLORS), h('div', { class: 'vsep' }),
        seg([[12, 'S'], [16, 'M'], [24, 'L'], [36, 'XL']], cur.size, v => textStyle('size', v)),
        tgl('b', 'B', 'Bold'), tgl('i', 'I', 'Italic'), tgl('u', 'U', 'Underline'),
        seg([['sans', 'Sans'], ['serif', 'Serif'], ['mono', 'Mono']], cur.ff || 'sans', v => textStyle('ff', v)),
        seg([['l', 'Left'], ['c', 'Centre'], ['r', 'Right']], cur.al || 'l', v => textStyle('al', v)),
        h('button', { class: 'btn sm', type: 'button', title: 'Bulleted list', onclick: toggleBullet }, h('span', { class: 'btn-ic', html: I.list }), 'List'),
        h('span', { class: 'hint' }, 'Tap the page to type')];
    } else if (t === 'tape') {
      kids = [...swatches('tape', TAPE_COLORS), h('div', { class: 'vsep' }), ...sizes('tape', [4, 7, 11], 20),
        h('span', { class: 'hint' }, 'Drag to cover something. Tap a strip to show or hide what is under it.')];
    } else if (t === 'laser') {
      kids = [...swatches('laser', LASER_COLORS), h('span', { class: 'hint' }, 'Point and draw: nothing is saved. Tap a link or a strip of tape to use it.')];
    } else {
      kids = [
        readOnly ? null : h('button', { class: 'btn sm', type: 'button', title: 'Paste', onclick: () => pasteClip() }, h('span', { class: 'btn-ic', html: I.paste }), 'Paste'),
        h('span', { class: 'hint' }, 'Circle items to select them, or tap one. Drag to move, pull the corner to resize.')
      ].filter(Boolean);
    }
    optsEl.replaceChildren(...kids);
  }

  async function rename() {
    const name = await promptText('Rename notebook', doc.title);
    if (!name || name === doc.title) return;
    doc.title = name;
    titleBtn.textContent = name;
    docDirty = true;
    flush().catch(saveFailed);
  }

  function gestureHelp() {
    const rows = [
      ['Scribble over writing', 'Erase it'],
      ['Hold the pen still at the end of a line', 'Make it straight'],
      ['Hold still after closing a circle, box or triangle', 'Tidy the shape'],
      ['Pull up past the last page', 'Add a new page'],
      ['Tap a strip of tape with a finger', 'Show or hide what is under it'],
      ['Tap a link in a PDF with a finger', 'Follow it'],
      ['Start a line beside the ruler', 'It runs straight along the edge'],
      ['Hold a page in the pages panel, then drag', 'Move it to a new place'],
      ['Two-finger tap', 'Undo'],
      ['Three-finger tap', 'Redo'],
      ['Pinch', 'Zoom in and out'],
      ['Two-finger drag', 'Move around the page'],
      ['Double tap (when fingers scroll)', 'Zoom in on that spot, or back to full width'],
      ['Stylus side button', 'Erase while held'],
      ['Resting hand', 'Ignored while the stylus is writing or hovering']
    ];
    modal({
      title: 'Gestures',
      body: h('div', { class: 'gest' }, rows.map(([a, b]) => h('div', { class: 'gest-row' }, h('b', null, a), h('span', null, b)))),
      actions: [{ label: 'OK', primary: true }]
    });
  }

  function moreMenu(anchor) {
    const narrow = innerWidth <= 760 || full; // the tool row's own buttons are hidden on phones and in full screen
    const fd = prefs.fingerDraw;
    const label = prefs.applePencilOnly
      ? 'Finger drawing: off (Apple Pencil only is on)'
      : fd === true ? 'Finger drawing: on' : fd === false ? 'Finger drawing: off' : `Finger drawing: auto (${fingerDraws() ? 'on' : 'off'})`;
    const hasPdf = pages.some(p => p.pdf && !p.tpl), nVoice = pages.reduce((n, p) => n + p.items.filter(it => it.t === 'vo').length, 0);
    popMenu(anchor, [
      {
        row: [
          { label: 'Add page', icon: I.addPage, onClick: () => addPageAfter(currentPv()) },
          { label: 'Export PDF', icon: I.pdf, onClick: exportPdf },
          { label: 'Ask AI', icon: I.sparkle, onClick: () => askPageAiDialog(currentPv()) }
        ]
      },
      { heading: 'Share & print' },
      !opts.liveShare ? { label: 'Send a copy to a friend', icon: I.send, onClick: async () => { commitText(); await flush().catch(saveFailed); shareNotebook(doc.id); } } : null,
      { label: 'This page as a picture', icon: I.image, onClick: pagePicture },
      { label: 'Print', icon: I.print, onClick: printDialog },
      { heading: 'Study & history' },
      hasPdf ? { label: 'PDF contents', icon: I.list, onClick: outlineDialog } : null,
      { label: 'Study guide', icon: I.list, onClick: async () => { commitText(); await flush().catch(saveFailed); (await import('./studyguide.js')).openStudyGuide(doc.id, { openPage: (n, id) => { const i = pages.findIndex(p => p.id === id); scrollToPage(i >= 0 ? i : n - 1); } }); } },
      { label: 'Highlights', icon: I.hl, onClick: () => highlightsDialog() },
      { label: 'Voice notes' + (nVoice ? ` (${nVoice})` : ''), icon: I.mic, onClick: async () => { voiceListMod = await import('./voicelist.js'); voiceListMod.openVoiceList({ docId: doc.id, getPages: () => pages, edit: !readOnly, guest: guestDoc(), goTo: goToRect }); } },
      mayRecord() && !recState() && canRecordCall() ? { label: 'Record a call', icon: I.mic, onClick: () => startRecording(voiceTop(), true) } : null,
      { label: 'Tagged items', icon: I.tag, onClick: tagsDialog },
      { label: 'Replay this page', icon: I.play, onClick: replayDialog },
      { label: 'Earlier versions of this notebook', icon: I.history, onClick: versionsDialog },
      { label: 'History of this page', icon: I.history, onClick: historyDialog },
      { label: 'Notebook details', icon: I.info, onClick: async () => { commitText(); await flush().catch(saveFailed); detailsDialog('d', doc.id); } },
      { heading: 'Page & view' },
      // On a wide screen these three have their own buttons in the tool row; a phone has no room for them there.
      full ? { label: readOnly ? 'Read-only: on' : 'Read-only: off', icon: I.eye, onClick: () => setReadOnly(!readOnly) } : null,
      narrow && (mayRecord() || recState()) ? { label: recState() ? 'Stop and save the recording' : 'Record sound', icon: I.mic, onClick: () => { if (recState()) stopRecording(); else startRecording(voiceTop()); } } : null,
      narrow ? { label: 'Timer', icon: I.timer, onClick: () => toggleTimer() } : null,
      narrow ? { label: 'Find text', icon: I.search, onClick: openFind } : null,
      { label: 'Page template', icon: I.template, onClick: templateDialog },
      { label: ruler ? 'Put the ruler away' : 'Ruler', icon: I.ruler, onClick: toggleRuler },
      { label: zw ? 'Close the zoom window' : 'Zoom window', icon: I.zoomwin, onClick: () => toggleZoom() },
      { label: hz ? 'Pages: side by side' : 'Pages: down the screen', icon: I.flow, onClick: () => setFlow(hz ? 'v' : 'h') },
      { label: hz ? 'Fit whole page' : 'Fit page width', icon: I.fit, onClick: fitWidth },
      narrow ? { label: full ? 'Leave full screen' : 'Full screen', icon: full ? I.fullExit : I.full, onClick: () => setFull(!full) } : null,
      { label: split ? 'Show another notebook beside' : 'Open another notebook beside', icon: I.split, onClick: openBeside },
      split ? { label: 'Close the other notebook', icon: I.close, onClick: () => { location.hash = '#/d/' + doc.id; } } : null,
      hasPdf ? { label: 'PDF margins and crop', icon: I.crop, onClick: marginDialog } : null,
      hasPdf ? { label: 'Make the PDF smaller', icon: I.pdf, onClick: shrinkDialog } : null,
      { heading: 'Writing & pencil' },
      {
        label: 'Scribble to erase: ' + (prefs.scribble !== false ? 'on' : 'off'), icon: I.eraser, onClick: () => {
          prefs.scribble = prefs.scribble === false;
          savePrefs();
          toast(prefs.scribble ? 'Scribble over writing with the pen to erase it' : 'Scribble to erase is off');
        }
      },
      {
        label: 'Scrollbar: ' + (prefs.scrollbar === 'hidden' ? 'hidden' : prefs.scrollbar === 'right' ? 'right edge' : 'left edge (for right hand)'),
        icon: I.flow,
        onClick: () => {
          prefs.scrollbar = (prefs.scrollbar || 'left') === 'left' ? 'right' : (prefs.scrollbar === 'right' ? 'hidden' : 'left');
          savePrefs();
          updateScrollbarLayout();
          updateScrollbar(true);
          toast(prefs.scrollbar === 'hidden' ? 'Scrollbar hidden' : prefs.scrollbar === 'right' ? 'Scrollbar on right edge' : 'Scrollbar on left edge (away from right hand)');
        }
      },
      {
        label: 'Spell check as you write: ' + (prefs.spellcheck !== false ? 'on' : 'off'),
        icon: I.spell,
        onClick: () => {
          prefs.spellcheck = prefs.spellcheck === false;
          savePrefs();
          if (prefs.spellcheck) getSpell().then(sp => sp.loadDictionary());
          updateSpellMarks();
          toast(prefs.spellcheck ? 'Spell check as you write is on (red dotted underlines for errors)' : 'Spell check is off');
        }
      },
      { label: 'Gestures', icon: I.finger, onClick: gestureHelp },
      { label: dbg ? 'Close input test' : 'Input test', icon: I.pen, onClick: toggleDebug },
      {
        label: 'Apple Pencil only (100% palm rejection): ' + (prefs.applePencilOnly ? 'ON' : 'OFF'),
        icon: I.pen,
        onClick: () => {
          prefs.applePencilOnly = !prefs.applePencilOnly;
          savePrefs();
          toast(prefs.applePencilOnly ? 'Apple Pencil only: fingers scroll & zoom, only pencil writes' : 'Apple Pencil only is off');
        }
      },
      {
        label: 'Pencil hover preview: ' + (prefs.penHoverPreview !== false ? 'ON' : 'OFF'),
        icon: I.eye,
        onClick: () => {
          prefs.penHoverPreview = prefs.penHoverPreview === false;
          savePrefs();
          if (prefs.penHoverPreview === false) penHoverCur.hidden = true;
          toast(prefs.penHoverPreview !== false ? 'Pencil hover preview is ON' : 'Pencil hover preview is off');
        }
      },
      {
        label, icon: I.finger, onClick: () => {
          if (prefs.applePencilOnly) {
            prefs.applePencilOnly = false;
            prefs.fingerDraw = true;
            savePrefs();
            toast('Fingers draw (Apple Pencil only turned off)');
            return;
          }
          prefs.fingerDraw = fd == null ? !fingerDraws() : fd === true ? false : null;
          savePrefs();
          toast(prefs.fingerDraw === true ? 'Fingers draw' : prefs.fingerDraw === false ? 'Fingers scroll, stylus draws' : 'Automatic: fingers scroll once a stylus is used');
        }
      },
      {
        label: 'Open notebooks view-only: ' + (prefs.openRead === true ? 'always' : prefs.openRead === false ? 'never' : `auto (${openRead() ? 'on' : 'off'} here)`), icon: I.eye, onClick: () => {
          prefs.openRead = prefs.openRead == null ? !openRead() : prefs.openRead === true ? false : null;
          savePrefs();
          toast(prefs.openRead === true ? 'Notebooks open view-only. Tap the eye to write.' : prefs.openRead === false ? 'Notebooks open ready to write' : 'Automatic: view-only on devices where fingers draw (phones)', 3200);
        }
      },
      '-',
      { label: 'Delete this page', icon: I.trash, danger: true, onClick: () => deletePage(pvs.indexOf(currentPv())) }
    ].filter(Boolean), { align: 'right' });
  }

  // ------------------------------------------------------------------ lifecycle
  function onEsc(e) {
    if (activeEd && activeEd !== me) return;
    if (e.target.closest && e.target.closest('input, textarea, dialog, [contenteditable="true"]')) return;
    // Ctrl+Z undo, Ctrl+Shift+Z / Ctrl+Y redo: brought back on the owner's word (2026-12-17) after vB44 removed the shortcuts.
    const k = (e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'z' || k === 'y')) {
      e.preventDefault();
      if (readOnly) return;
      if (k === 'y' || e.shiftKey) redo(); else undo();
      return;
    }
    // Up / Down scroll the notebook (owner, 2026-12-31); held down they keep going. The other shortcuts stay removed.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      if (e.defaultPrevented || (e.target.closest && e.target.closest('select'))) return;
      e.preventDefault();
      const down = e.key === 'ArrowDown' ? 1 : -1, cur = currentPv();
      if (hz && cur && cur.page.h * scale <= vpRect.height + 2) { if (!e.repeat) goPage(down); return; } // side by side, whole page on screen: turn pages
      if (fling || inertiaRaf) stopInertia();
      glideBy(0, -down * (e.repeat ? 45 : 90));
      return;
    }
    if (e.key !== 'Escape') return;
    if (tsel) { e.preventDefault(); clearTextSel(); }
    else if (sel) clearSel();
    else if (find || !findBar.hidden) closeFind();
    else setFull(false);
  }

  async function onNativePaste(e) {
    if (activeEd && activeEd !== me) return;
    if (readOnly) return;
    if (e.target && e.target.closest && e.target.closest('input, textarea, [contenteditable="true"], dialog')) return;
    const cd = e.clipboardData;
    if (!cd) return;

    // Check files (e.g. copied image file from desktop or photo app)
    const files = Array.from(cd.files || []);
    const imgFile = files.find(f => f.type && f.type.startsWith('image/'));
    if (imgFile) {
      e.preventDefault();
      const pv = currentPv();
      await insertImageBlob(pv, imgFile, null, null);
      return;
    }

    // Check items (e.g. copied image from Chrome or Safari)
    const items = Array.from(cd.items || []);
    const imgItem = items.find(it => it.type && it.type.startsWith('image/'));
    if (imgItem) {
      e.preventDefault();
      const blob = imgItem.getAsFile();
      if (blob) {
        const pv = currentPv();
        await insertImageBlob(pv, blob, null, null);
        return;
      }
    }

    // Check plain text
    const text = cd.getData('text/plain');
    if (text === CLIP_MARK) { e.preventDefault(); await pasteOwn(); return; }
    if (text && text.trim()) {
      e.preventDefault();
      const pv = currentPv(), pg = pv.page;
      const [cx, cy] = viewCentre(pv);
      const newItem = {
        id: uid(), t: 'tx', s: text.trim(),
        x: Math.round(clamp(cx - 150, 8, pg.w - 320)),
        y: Math.round(clamp(cy - 20, 8, pg.h - 60)),
        w: Math.min(360, pg.w - 40),
        fs: 16, c: inkFor(pv, prefs.text.color || INK), ff: 'sans', z: nextZ(), m: Date.now()
      };
      addItems(pg, [newItem]);
      pushUndo({ pageId: pv.page.id, add: [newItem], remove: [] });
      dirty(pg);
      paintInk(pv);
      setTool('lasso');
      setSel(pv, [newItem]);
      toast('Pasted text');
    }
  }

  // --- full screen: hides the title bar and, where the browser allows it, the browser's own bars too
  const nativeFull = () => document.fullscreenElement || document.webkitFullscreenElement;

  function leaveNativeFull() {
    try {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (nativeFull() && exit) { const r = exit.call(document); if (r && r.catch) r.catch(() => {}); }
    } catch { /* not supported */ }
  }

  function setFull(on) {
    if (full === on) return;
    full = on;
    el.classList.toggle('full', on);
    if (!on) setMini(false);
    keepAwake(on);
    if (on) {
      try {
        const de = document.documentElement, req = de.requestFullscreen || de.webkitRequestFullscreen;
        if (req && !nativeFull()) { const r = req.call(de); if (r && r.catch) r.catch(() => {}); }
      } catch { /* not supported (iPhone): hiding the title bar still gives more room */ }
    } else leaveNativeFull();
  }

  function setMini(on) {
    el.classList.toggle('mini', on);
    miniBtn.innerHTML = on ? I.expand : I.collapse;
    miniBtn.title = on ? 'Show the tool bar' : 'Shrink the tool bar';
  }

  // Full screen is for long writing sessions, so the screen is kept from dimming while it is on.
  let wake = null;
  async function keepAwake(on) {
    try {
      if (on && !wake && navigator.wakeLock) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => { wake = null; });
        if (!full) keepAwake(false);
      } else if (!on && wake) { const w = wake; wake = null; await w.release(); }
    } catch { /* not allowed or not supported */ }
  }

  // The browser left full screen by itself (Esc, back gesture): bring the title bar back.
  function onFsChange() {
    if (!nativeFull() && full) setFull(false);
  }

  // --- input test: an on-screen record of what the pen, fingers and mouse are sending
  function toggleDebug() {
    if (dbg) { dbg.el.remove(); dbg = null; return; }
    dbg = { el: h('pre', { class: 'dbg' }), n: {}, last: [], raf: 0 };
    overlay.append(dbg.el);
    dbgShow();
  }

  function dbgCount(k) {
    dbg.n[k] = (dbg.n[k] || 0) + 1;
    if (!dbg.raf) dbg.raf = requestAnimationFrame(dbgShow);
  }

  function dbgEv(e, note) {
    const kind = e.type.replace('pointer', '');
    if (kind === 'move') { if (!ptrs.has(e.pointerId)) dbgCount(e.pointerType + ' hover'); return; }
    if (!note && kind === 'down') return; // logged once the press has been classified
    dbgCount(e.pointerType + ' ' + kind);
    dbg.last.push(`${String(Math.round(e.timeStamp) % 100000).padStart(5)} ${e.pointerType} ${kind}${note ? ' -> ' + note : ''}  id ${e.pointerId} pr ${(e.pressure || 0).toFixed(2)} btn ${e.buttons}`);
    if (dbg.last.length > 12) dbg.last.shift();
  }

  function dbgShow() {
    if (!dbg) return;
    dbg.raf = 0;
    const counts = Object.keys(dbg.n).sort().map(k => `${k}: ${dbg.n[k]}`).join('\n');
    dbg.el.textContent = `INPUT TEST (More menu to close)\n${counts || 'write something...'}\n\n${dbg.last.join('\n')}`;
  }

  function onVisibility() {
    if (document.visibilityState !== 'hidden') { if (full) keepAwake(true); return; } // the lock is dropped while hidden
    dropLostFingers(); // a finger lifted while another app is in front is never reported
    commitText();
    // saving triggers the upload; then the notebook's picture, if page 1 changed (a phone or iPad app is often
    // closed straight from a notebook, so waiting for the notebook to be shut left a deleted page as its picture)
    flush().then(freshThumb).then(ch => { if (ch) { docTouch = true; return flush(); } }).catch(saveFailed);
  }

  // The notebook's picture (library, Jump Back In) is its first page: remade when that page changed or was
  // deleted or moved. true = remade.
  async function freshThumb() {
    const p0 = pages[0];
    if (!p0 || (doc.thumb && p0.id === thumbId && p0.modified === thumbMod)) return false;
    const c = document.createElement('canvas');
    await R.renderPageTo(p0, c, 320);
    doc.thumb = c.toDataURL('image/jpeg', 0.72);
    c.width = c.height = 0;
    thumbId = p0.id; thumbMod = p0.modified;
    return true;
  }

  const ro = new ResizeObserver(() => {
    // Side by side, a new width (the iPad was turned) keeps the page being read in place, and fitted if it was.
    const w0 = vpRect.width, i = hz && pvs.length ? pvs.indexOf(currentPv()) : -1;
    const fitted = i >= 0 && Math.abs(scale / fitScale(pvs[i].page) - 1) < 0.02;
    measure();
    if (zw) zoomLayout();
    if (i >= 0 && !action && w0 > 0 && Math.abs(vpRect.width - w0) > 1) {
      if (fitted) scale = fitScale(pvs[i].page);
      if (pvs[i].page.w * scale <= vpRect.width + 2) { stopInertia(); tx = pageTx(pvs[i]); } else tx += (vpRect.width - w0) / 2;
    }
    applyView();
  });

  const findSoon = debounce(() => { if (!destroyed && !findBar.hidden) runFind(); }, 280);
  findInp.addEventListener('input', findSoon);
  findInp.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); if (find) findStep(e.shiftKey ? -1 : 1); else runFind(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  // Tool bar buttons must not take the keyboard away from a text box that is being typed in.
  optsEl.addEventListener('mousedown', e => { if (textEd && !e.target.closest('input')) e.preventDefault(); });

  function exit() {
    if (split) { location.hash = '#/d/' + opts.other; return; } // closes just this side
    location.hash = '#/';
  }

  async function destroy() {
    try {
      const curPv = currentPv();
      const curIdx = curPv ? pvs.indexOf(curPv) : -1;
      if (curIdx >= 0) {
        localStorage.setItem('inkleaf.pos.' + doc.id, String(curIdx));
      }
    } catch { /* ignore */ }
    commitText();
    clearSel();
    destroyed = true;
    findTok++;
    stopInertia();
    clearTimeout(sbFadeTimer);
    clearTimeout(spellTimer);
    clearTimeout(posT);
    for (const c of liveCursors.values()) clearTimeout(c.timer);
    liveCursors.clear();
    ro.disconnect();
    if (thumbObs) thumbObs.disconnect();
    destroyTimer();
    window.removeEventListener('keydown', onEsc);
    window.removeEventListener('paste', onNativePaste);
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('fullscreenchange', onFsChange);
    document.removeEventListener('webkitfullscreenchange', onFsChange);
    if (full) leaveNativeFull();
    keepAwake(false);
    offs.forEach(off => off());
    offImg();
    if (activeEd === me) activeEd = null;
    const curIdx = pvs.indexOf(currentPv());
    for (const pv of pvs) releasePv(pv);
    try {
      await freshThumb();
      const now = Date.now();
      doc.lastOpened = now;
      if (curIdx >= 0) doc.lastPage = curIdx + 1;
      docTouch = true;
      await flush();
    } catch (e) { saveFailed(e); }
    bus.emit('editor-close', doc.id);
    el.remove();
  }

  if (prefs.spellcheck !== false && !readOnly) setTimeout(() => { if (!destroyed) updateSpellMarks(); }, 2500); // lazy-load dictionary only when editing
  let voiceListMod = null;
  const closeVoiceListIfLoaded = () => { if (voiceListMod) voiceListMod.closeVoiceList(); };
  const offs = [
    ...badgeOffs,
    addVoiceHost(voiceHost), closeVoiceListIfLoaded,
    (drawMic(), bus.on('voice', drawMic)),
    bus.on('remote-record', onRemote),
    bus.on('pdf-progress', onPdfProgress),
    bus.on('sync-status', showSync),
    bus.on('live-message', onLive),
    bus.on('hw-page', e => {
      if (e && e.docId === doc.id) {
        if (!findBar.hidden) runFind();
        if (panelOpen) fillPanel();
        updateSpellMarks();
      }
    }),
    bus.on('spell-dict-updated', () => updateSpellMarks())
  ];

  function onLive(m) {
    if (m.docId !== doc.id) return;
    if ((m.type === 'perm' || m.type === 'revoked') && !opts.liveShare) return; // the owner's own devices hear these too
    if (m.type === 'perm') {
      doc.canWrite = !!m.canWrite; // vB15: closing saves this copy; it must not undo the new permission
      guestLocked = !m.canWrite;
      setReadOnly(!m.canWrite);
      toast(m.canWrite ? 'You now have write permission.' : 'Notebook switched to view-only.', 2600);
      return;
    }
    if (m.type === 'revoked') {
      toast('Live share was ended by the owner.', 3500);
      return;
    }
    if (m.type === 'cursor') {
      showRemoteCursor(m);
      return;
    }
    if (m.delta && m.pageId) {
      const pg = pages.find(p => p.id === m.pageId);
      if (!pg) return;
      const pv = pvs.find(v => v.page === pg);
      if (m.delta.add && m.delta.add.length) addItems(pg, m.delta.add, true);
      if (m.delta.remove && m.delta.remove.length) {
        const removeIds = new Set(m.delta.remove);
        const toRem = pg.items.filter(it => removeIds.has(it.id));
        if (toRem.length) removeItems(pg, toRem, true);
      }
      if (pv) paintInk(pv);
      if (!opts.liveShare) dirty(pg);
      else { // vB15: the owner's own writing is not sent back to them by each friend
        const before = pg.modified;
        pg.modified = Date.now();
        guestTookIn(doc, pg, before).then(() => db.put('pages', pg, true)).catch(() => {});
      }
    }
  }
  showSync(syncStatus());
  const nowOpen = Date.now();
  doc.lastOpened = nowOpen;
  touchDoc(doc, nowOpen);
  db.put('docs', { ...doc }).catch(() => {});
  bus.emit('editor-open', doc.id, pages);
  bmBtn.classList.add('wide'); // on a phone the bookmark star lives in the pages panel only
  drawTabs();
  setReadOnly(readOnly, true);
  if (!split && (TM.open || watchWasOpen())) toggleTimer(true);

  vp.addEventListener('pointerdown', onDown);
  vp.addEventListener('pointermove', onMove);
  vp.addEventListener('pointerup', onUp);
  vp.addEventListener('pointercancel', onUp);
  vp.addEventListener('pointerleave', () => { if (!action) { eraserCur.hidden = true; penHoverCur.hidden = true; } });
  vp.addEventListener('wheel', onWheel, { passive: false });
  vp.addEventListener('contextmenu', e => {
    e.preventDefault();
    clearPointerHold();
    if (holdFired || performance.now() - lastPenEraseT < 500) { holdFired = false; return; }
    openCanvasContextMenu(e.clientX, e.clientY);
  });
  // Keep the browser's own touch gestures (double-tap zoom, magnifier, page pinch) away from the paper:
  // on iPad they can swallow the start of quick pen strokes.
  const stopNative = e => { if (e.cancelable) e.preventDefault(); };
  for (const t of ['touchstart', 'touchmove', 'gesturestart', 'gesturechange', 'dblclick']) vp.addEventListener(t, stopNative, { passive: false });
  vp.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('keydown', onEsc);
  window.addEventListener('paste', onNativePaste);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  const offImg = R.onImageLoaded(id => {
    for (const pv of pvs) {
      if (!pv.rs) continue;
      if (pv.page.bg && pv.page.bg.a === id) renderPv(pv, true);
      else if (pv.page.items.some(it => it.t === 'im' && it.a === id)) queueInk(pv);
    }
  });

  // ------------------------------------------------------------------ start
  rebuild();
  vp.dataset.tool = prefs.tool;
  renderTools();
  renderOpts();
  updateUndoUi();
  measure();
  scale = fitScale(pages[startAt], COARSE ? 2.5 : 1.6);
  tx = (vpRect.width - worldW * scale) / 2;
  scrollToPage(startAt);
  ro.observe(vp);
  requestAnimationFrame(() => {
    if (!destroyed && startAt > 0) scrollToPage(startAt);
  });
  if (opts.q) { findInp.value = opts.q; openFind(); } // opened from a library search: show the matches
  drawTray();
  setTimeout(updateSpellMarks, 200);

  return { destroy, outlineDialog, openOutlines };
}

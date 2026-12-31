// Inkleaf's checks before a release. Run check.cmd (or: node check.mjs). Exits with an error if anything fails.
//   node check.mjs --quick         code and server only, no browser
//   node check.mjs --wait          print the check URL and wait for any open browser tab (e.g. Antigravity's browser)
//   node check.mjs --only=writing  only these parts (comma list): code, server, library, writing, devices
//                                  (a part always runs from its beginning)
//   INKLEAF_ROOT=<folder>          check another copy of the app (to see that an old bug is really caught)
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { ESLint } from 'eslint';
import globals from 'globals';
import postcss from 'postcss';
import { Miniflare } from 'miniflare';
import { ownChrome, INJECT, sleep, pause, waited } from './lib.mjs';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const ROOT = path.resolve(process.env.INKLEAF_ROOT || path.join(here, '..'));
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
let passed = 0;
const failed = [];
const c = ownChrome({ shots: path.join(here, 'shots') }); // the tab in the owner's Chrome; pictures of each check in tests/shots
const ONLY = ((process.argv.find(a => a.startsWith('--only=')) || '').slice(7)).split(',').map(x => x.trim()).filter(Boolean);
const want = part => !ONLY.length || ONLY.includes(part);
// Time report: how long each check took since the one before it, and how much of that was fixed waiting.
const times = [], parts = [];
let tLast = Date.now(), wLast = waited();
const mark = () => { tLast = Date.now(); wLast = waited(); };
const ok = (name, cond, detail = '') => {
  times.push({ name, ms: Date.now() - tLast, wait: waited() - wLast }); mark();
  if (cond) passed++; else failed.push(name + (detail !== '' ? `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : ''));
  c.log((cond ? '✓ ' : '✗ ') + name, cond ? '' : 'f');
  console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${name}${cond || detail === '' ? '' : '  -> ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))}`);
};
// A step that breaks counts as a failure; the rest still runs.
const step = async (name, fn) => { try { await fn(); } catch (e) { ok(name, false, (String(e && e.message || e) + (e && e.cause ? ' (' + (e.cause.code || e.cause.message || e.cause) + ')' : '') + (e && e.stack ? ' @ ' + ((e.stack.split('\n').find(l => /check\.mjs/.test(l)) || '').trim()) : '')).slice(0, 400)); } };
// A part of the check that runs in the tab. If it fails although the tab was out of sight for a while, that proves
// nothing, so it is run again, once. (A failure while the tab was in front the whole time always counts.)
const section = async (name, fn) => {
  const t0 = Date.now(), w0 = waited();
  try { await sectionRun(name, fn); } finally { parts.push({ name, ms: Date.now() - t0, wait: waited() - w0 }); }
};
const sectionRun = async (name, fn) => {
  mark();
  for (let go = 1; ; go++) {
    const p0 = passed, f0 = failed.length, h0 = c.hiddenTimes;
    await step(name, fn);
    if (failed.length === f0 || c.hiddenTimes === h0 || go === 2 || c.closed) return;
    console.log('   The tab was out of sight during this part, so it does not count. Running it again.');
    c.log('Out of sight during this part: running it again', 'h');
    passed = p0;
    failed.length = f0;
    c.errors.length = 0;
  }
};
// A step outside the tab, timed for the report, run only when its part is wanted.
const tstep = async (part, name, fn) => {
  if (part && !want(part)) return;
  const t0 = Date.now(), w0 = waited();
  mark();
  await step(name, fn);
  parts.push({ name, ms: Date.now() - t0, wait: waited() - w0 });
};
// Goes on as soon as fn() gives a truthy value (asked every 150 ms, for at most about `max` ms) and returns the last
// value; a check after it still decides. Used instead of fixed waits, so the check takes only as long as the app needs.
const until = async (fn, max = 8000) => {
  let v;
  for (let t = 0; t < max; t += 150) { v = await fn().catch(() => undefined); if (v) return v; await pause(150); }
  return v;
};
const fresh = () => Math.random().toString(36).slice(2, 8); // a new test library every time, whatever older tabs still do

// ------------------------------------------------------------------ 1. the code
console.log(`Checking ${ROOT}\n\n1. Code`);
const jsFiles = fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'));
await tstep('code', 'code is readable', async () => {
  const rules = Object.fromEntries(['no-undef', 'no-dupe-keys', 'no-dupe-args', 'no-dupe-else-if', 'no-duplicate-case', 'no-redeclare', 'no-func-assign', 'no-import-assign',
    'no-const-assign', 'no-unreachable', 'no-self-assign', 'no-self-compare', 'no-unsafe-finally', 'no-unsafe-negation', 'no-constant-binary-expression', 'no-dupe-class-members',
    'use-isnan', 'valid-typeof', 'no-setter-return', 'getter-return'].map(r => [r, 2]));
  const eslint = new ESLint({
    cwd: ROOT, overrideConfigFile: true, overrideConfig: [
      { files: ['js/*.js'], languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.browser, pdfjsLib: 'readonly', PDFLib: 'readonly', google: 'readonly' } }, rules },
      { files: ['sw.js'], languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: globals.serviceworker }, rules },
      { files: ['server/*.js'], languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.serviceworker, WebSocketPair: 'readonly' } }, rules }]
  });
  for (const r of await eslint.lintFiles(['js/*.js', 'sw.js', 'server/*.js'])) {
    const bad = r.messages.filter(m => m.severity === 2);
    ok(`${path.relative(ROOT, r.filePath)}: no errors`, !bad.length, bad.slice(0, 3).map(m => `line ${m.line}: ${m.message}`).join('; '));
  }
});
await tstep('code', 'imports', async () => {
  const exp = {}, missing = [];
  for (const f of jsFiles) {
    const s = read('js/' + f), x = exp[f] = new Set();
    for (const m of s.matchAll(/^export\s+(?:async\s+)?(?:function\*?|class)\s+(\w+)/gm)) x.add(m[1]);
    for (const m of s.matchAll(/^export\s+(?:const|let|var)\s+(.+)$/gm)) for (const n of m[1].matchAll(/(?:^|,\s*)(\w+)\s*=/g)) x.add(n[1]);
    for (const m of s.matchAll(/^export\s*\{([^}]*)\}/gm)) m[1].split(',').forEach(n => x.add(n.trim().split(/\s+as\s+/).pop()));
  }
  for (const f of jsFiles) for (const m of read('js/' + f).matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/([\w-]+\.js)'/g)) {
    for (const n of m[1].split(',').map(t => t.trim().split(/\s+as\s+/)[0]).filter(Boolean)) if (!exp[m[2]] || !exp[m[2]].has(n)) missing.push(`${f} -> ${m[2]}: ${n}`);
  }
  ok('every import exists', !missing.length, missing.join('; '));
});
await tstep('code', 'styles', async () => {
  const seen = new Map(), clash = [];
  postcss.parse(read('css/app.css')).walkRules(r => {
    if (r.parent.type === 'atrule' && /keyframes/.test(r.parent.name)) return;
    const ctx = r.parent.type === 'atrule' ? '@' + r.parent.name + r.parent.params : '', d = {};
    r.walkDecls(x => { d[x.prop] = x.value; });
    for (const s of r.selectors) {
      const k = ctx + ' ' + s, o = seen.get(k) || {};
      for (const p in d) if (p in o && o[p] !== d[p]) clash.push(`${s} {${p}} line ${r.source.start.line}`);
      seen.set(k, { ...o, ...d });
    }
  });
  ok('no style rule contradicts another', !clash.length, clash.join('; '));
});
// Version names (owner, 2026-12-03): the hundreds are a letter (vB11 = v111, vC00 = v200).
const VER_RE = /const CACHE = 'inkleaf-(v[A-Z]?\d+)'/;
const cache = (VER_RE.exec(read('sw.js')) || [])[1], ver = (/APP_VER = '(v[A-Z]?\d+)'/.exec(read('js/sync.js')) || [])[1];
// vB14 (owner: "popup cover whole page"): the plain class "busy" is the full-screen wait cover (css .busy, inset 0).
// Three other things (a friend's status line, a Settings dot and usage bar) also used it and covered the screen.
await tstep('code', 'busy class', async () => {
  const bad = [];
  for (const f of jsFiles) read('js/' + f).split('\n').forEach((l, i) => {
    if (/['"]\s*busy\s*['"]/.test(l) && !/^\s*\/\//.test(l) && !(f === 'ui.js' && /class: 'busy' \}/.test(l)) && !/const BUSY = 'busy'|kind = 'busy'|pill\.show\(/.test(l)) bad.push(f + ':' + (i + 1));
  });
  ok('only the full-screen wait cover has the class "busy" (nothing else can cover the screen by mistake)', !bad.length, bad);
});
// vB16 (owner: "make original in scan as default instead of clean document")
await tstep('code', 'scan default', async () => {
  ok('a scan starts as "Original colour", not "Clean document"', /let look = 'color';/.test(read('js/scan.js')));
});
await tstep('code', 'versions', async () => {
  ok('sw.js and Settings show the same version', cache && cache === ver, `${cache} / ${ver}`);
  const list = [...read('sw.js').split('SHELL = [')[1].split('];')[0].matchAll(/'([^']+)'/g)].map(m => m[1]);
  ok('every file kept for offline use exists', list.every(f => f === './' || fs.existsSync(path.join(ROOT, f))), list.filter(f => f !== './' && !fs.existsSync(path.join(ROOT, f))));
  ok('every script is kept for offline use', jsFiles.every(f => list.includes('js/' + f)), jsFiles.filter(f => !list.includes('js/' + f)));
  if (!process.env.INKLEAF_ROOT) {
    const git = (...a) => execFileSync('C:\\Program Files\\Git\\cmd\\git.exe', a, { cwd: ROOT }).toString().trim();
    const appChanged = git('diff', '--name-only', 'origin/main', '--', 'js', 'css', 'index.html', 'sw.js', 'vendor', 'icons');
    const live = (VER_RE.exec(git('show', 'origin/main:sw.js')) || [])[1];
    ok('the version number was raised', !appChanged || live !== cache, `still ${cache}, but these changed: ${appChanged.split('\n').join(', ')}`);
  }
});

await tstep('code', 'paper corners', async () => {
  const { findPaper } = await import(pathToFileURL(path.join(ROOT, 'js', 'edges.js')).href);
  const { photo, CASES, W, H } = await import(pathToFileURL(path.join(here, 'paper-photos.mjs')).href);
  const off = {};
  for (const [name, q, o] of CASES) {
    const f = findPaper(photo(W, H, q, o), W, H);
    off[name] = f ? +Math.max(...f.map(([x, y], i) => Math.hypot(x * W - q[i][0], y * H - q[i][1]))).toFixed(1) : 'not found';
  }
  ok(`the paper's corners are found within 3 pixels in ${CASES.length} made-up photos (tilted, light desk, ruled paper, folded corner, finger, shadow...)`, Object.values(off).every(v => v <= 3), off);
});

await tstep('code', 'deep indexing math', async () => {
  const deepModUrl = pathToFileURL(path.join(ROOT, 'js', 'deepindex.js')).href;
  const ptScript = `
    const ls = new Map();
    globalThis.location = { search: '' };
    globalThis.localStorage = { getItem: k => ls.has(k) ? ls.get(k) : null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) };
    globalThis.addEventListener = () => {};
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    globalThis.document = { addEventListener() {}, createElement: () => ({ getContext: () => ({}) }), visibilityState: 'visible' };
    const m = await import(${JSON.stringify(deepModUrl)});
    const pdtBefore = Date.UTC(2026, 6, 15, 6, 59, 0);  // 23:59 PDT Jul 14
    const pdtAfter  = Date.UTC(2026, 6, 15, 7, 1, 0);   // 00:01 PDT Jul 15
    const pstBefore = Date.UTC(2026, 0, 15, 7, 59, 0);  // 23:59 PST Jan 14
    const pstAfter  = Date.UTC(2026, 0, 15, 8, 1, 0);   // 00:01 PST Jan 15
    const dstSpring = Date.UTC(2026, 2, 8, 8, 0, 0);    // 2026-03-08 00:00 PST -> 23h until 2026-03-09 00:00 PDT
    const dstFall   = Date.UTC(2026, 10, 1, 7, 0, 0);   // 2026-11-01 00:00 PDT -> 25h until 2026-11-02 00:00 PST
    const boostIn   = Date.UTC(2026, 6, 15, 5, 0, 0);   // 2h before PDT midnight
    const boostEdge = Date.UTC(2026, 6, 15, 6, 55, 0);  // 5m before PDT midnight
    const boostTooClose = Date.UTC(2026, 6, 15, 6, 58, 0); // 2m before PDT midnight
    const boostFar  = Date.UTC(2026, 6, 15, 2, 0, 0);   // 5h before PDT midnight
    const capBoostOn  = m.getDeepCapPct(boostIn);
    m.setDeepPrefs({ boost: false });
    const capBoostOff = m.getDeepCapPct(boostIn);
    m.setDeepPrefs({ boost: true });
    const base = { hasKey: true, visible: true, online: true, charging: true, autoDay: '', canCall: true, prefs: { autoStart: true, boost: true } };
    const auto = [
      m.autoStartBlock({ ...base, now: boostIn }), m.autoStartBlock({ ...base, now: boostFar }),
      m.autoStartBlock({ ...base, now: boostIn, charging: null }), m.autoStartBlock({ ...base, now: boostIn, autoDay: m.geminiDayKey(boostIn) }),
      m.autoStartBlock({ ...base, now: boostIn, prefs: { autoStart: false, boost: true } }), m.autoStartBlock({ ...base, now: boostIn, canCall: false }),
      m.autoStartBlock({ ...base, now: boostIn, visible: false })
    ];
    const ents = [
      { pageId: 'p1', docId: 'd1', title: 'A', num: 1, rec: { topics: ['Writs', 'Article 21'], terms: [{ term: 'Mandamus' }] } },
      { pageId: 'p2', docId: 'd2', title: 'B', num: 3, rec: { topics: ['writs'], terms: [] } }
    ];
    const groups = m.groupTopics(ents).map(g => [g.kind, g.label, g.pages.length]);
    const groupsQ = m.groupTopics(ents, 'manda').map(g => [g.kind, g.label, g.pages.length]);
    console.log(JSON.stringify({
      auto, groups, groupsQ,
      pdt: [m.geminiDayKey(pdtBefore), m.geminiDayKey(pdtAfter)],
      pst: [m.geminiDayKey(pstBefore), m.geminiDayKey(pstAfter)],
      springH: Math.round(m.msUntilGeminiReset(dstSpring) / 3600e3),
      fallH: Math.round(m.msUntilGeminiReset(dstFall) / 3600e3),
      boost: [m.isPreResetBoostWindow(boostIn), m.isPreResetBoostWindow(boostEdge), m.isPreResetBoostWindow(boostTooClose), m.isPreResetBoostWindow(boostFar)],
      caps: [capBoostOn, capBoostOff, m.getDeepCapPct(boostFar), m.getDeepCapPct(boostTooClose)]
    }));
  `;
  const r = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', ptScript], { cwd: ROOT }).toString().trim());
  ok('PT reset day key rolls at 00:00 Pacific Time (PDT & PST) and handles DST transitions (23h/25h)',
    r.pdt[0] === '2026-07-14' && r.pdt[1] === '2026-07-15' && r.pst[0] === '2026-01-14' && r.pst[1] === '2026-01-15' && r.springH === 23 && r.fallH === 25, r);
  // Owner's idea (Claude's review of vB23): use what is LEFT before the reset, not 80% at any hour.
  ok('Deep Index may use 30% of the day\'s limit during the day and up to 95% only in the last 3.5 h before the reset (respecting the switch)',
    r.boost[0] === true && r.boost[1] === true && r.boost[2] === false && r.boost[3] === false && r.caps[0] === 95 && r.caps[1] === 30 && r.caps[2] === 30 && r.caps[3] === 30, r);
  ok('Deep Index starts by itself only in the last hours, on screen, while charging, once a day, when switched on and something is left',
    JSON.stringify(r.auto) === JSON.stringify(['', 'not-window', 'not-charging', 'done-today', 'off', 'nothing-left', 'hidden']), r.auto);
  ok('Topics: the same topic in two notebooks is one entry with both pages; key words can be found by typing part of them',
    JSON.stringify(r.groups[0]) === JSON.stringify(['topic', 'Writs', 2]) && r.groups.some(g => g[1] === 'Mandamus' && g[0] === 'term')
    && JSON.stringify(r.groupsQ) === JSON.stringify([['term', 'Mandamus', 1]]), { groups: r.groups, groupsQ: r.groupsQ });
  const g = {};
  for (const f of jsFiles) g[f] = [...read('js/' + f).matchAll(/import\s+(?:[^'"]*from\s+)?'\.\/([\w-]+\.js)'/g)].map(m => m[1]);
  const cyc = [], vis = new Set(), st = new Set();
  const dfs = (u, p) => { vis.add(u); st.add(u); for (const v of g[u] || []) { if (st.has(v)) cyc.push([...p, v]); else if (!vis.has(v)) dfs(v, [...p, v]); } st.delete(u); };
  for (const f of jsFiles) if (!vis.has(f)) dfs(f, [f]);
  const css = read('css/app.css');
  const reqCss = ['.di-studio', '.di-hero', '.di-card', '.di-meter', '.di-bar', '.di-fill', '.di-pills', '.di-pill', '.di-queue', '.di-qrow', '.di-switches', '.di-sub', '.di-badge', '.tsel-cached', '.ask-deep', '.ask-deep-head', '.ask-deep-text', '.sg-page', '.sg-terms', '.tp-item', '.tp-page', '.sg-print'];
  const missingCss = reqCss.filter(cls => !css.includes(cls));
  ok('no circular JS imports and all Deep Index / offline lookup CSS classes exist', !cyc.length && !missingCss.length, { cyc, missingCss });
});

// ------------------------------------------------------------------ a local copy of the app and of the sync server
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
// The opening check needs a network that is slow (delay ms), gone ('down') or silent ('hang': connected, no answer),
// and the offline copy (sw.js) only then. It runs the app under /app/ (like /inkleaf/ on GitHub Pages), so the copy
// covers only /app/: never this check tab, nor the other parts at /. swVer = pretend a new release.
// /sw.js is a copy-keeper that removes itself and all copies: one left from an older check (an old check tab keeps it
// alive) is replaced by it as soon as the app starts at /, so the other parts never get files from an old copy.
// Like the app's own sw.js it leaves 'inkleaf-shared' alone: it sometimes took the photos of the Share Target check away.
const KILL = "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!=='inkleaf-shared').map(x=>caches.delete(x)))).then(()=>self.registration.unregister())));";
const net = { sw: false, delay: 0, mode: '', swVer: '', hung: [] };
const netReset = () => { Object.assign(net, { sw: false, delay: 0, mode: '', swVer: '' }); for (const r of net.hung.splice(0)) r.destroy(); };
const site = http.createServer(async (q, r) => {
  if (c.handle(q, r)) return;
  if (net.mode === 'down') { r.destroy(); return; }
  if (net.mode === 'hang') { net.hung.push(r); return; }
  if (net.delay) await pause(net.delay);
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/sw.js') { r.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); r.end(KILL); return; }
  const inApp = p === '/app' || p.startsWith('/app/');
  if (inApp) p = p.slice(4) || '/';
  if (p === '/') p = '/index.html';
  const f = path.join(ROOT, p);
  if (p === '/sw.js' && (!inApp || !net.sw)) { r.writeHead(404); r.end(); return; }
  if (p === '/sw.js') {
    let code = read('sw.js');
    // A pretend release: another CACHE name (its sync.js version test is switched off, the files are the same).
    if (net.swVer) code = code.replace(/const CACHE = '[^']+'/, () => `const CACHE = '${net.swVer}'`).replace('if (!sync.includes(', 'if (false && !sync.includes(');
    r.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); r.end(code); return;
  }
  if (!f.startsWith(ROOT) || p === '/sw.js' || !fs.existsSync(f) || !fs.statSync(f).isFile()) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'Content-Type': mime[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  if (p === '/index.html') { r.end(fs.readFileSync(f, 'utf8').replace('<head>', '<head>' + INJECT)); return; }
  fs.createReadStream(f).pipe(r);
});
// Always the same address, used for nothing else: the tab empties its storage when it is done.
await new Promise((res, rej) => { site.once('error', e => rej(e.code === 'EADDRINUSE' ? new Error('A check is already running.') : e)); site.listen(8099, '127.0.0.1', res); });
const WEB = 'http://localhost:8099';
const ENTRY = `import W, { User as U } from './worker.js';
export class User extends U {}
export default { async fetch(req, env) {
  const u = new URL(req.url);
  if (u.pathname !== '/test-auth') return W.fetch(req, env);
  const sub = u.searchParams.get('sub'), email = u.searchParams.get('email');
  const r = await env.USER.get(env.USER.idFromName(sub)).newSession(email, 'test', null, sub);
  return Response.json({ token: sub + '.' + r.secret, email });
} };`;
// The same, with a Google refresh token kept for the person (?rt=).
const ENTRY_RT = ENTRY.replace("newSession(email, 'test', null, sub)", "newSession(email, 'test', u.searchParams.get('rt'), sub)");
let mf = null, API = '';
console.log('\n2. Sync server');
if (want('server') || want('devices')) await tstep('', 'the server starts', async () => {
  mf = new Miniflare({
    modules: [{ type: 'ESModule', path: 'entry.mjs', contents: ENTRY }, { type: 'ESModule', path: 'worker.js', contents: read('server/worker.js') }],
    compatibilityDate: '2025-09-01', durableObjects: { USER: { className: 'User', useSQLite: true } },
    bindings: { ORIGINS: WEB, QUOTA_MB: '500', OWNER_QUOTA_MB: '2000', ALLOWED: 'owner@test.local,friend@test.local,other@test.local,rahul.kumar92@test.local' }, host: '127.0.0.1', port: 0
  });
  API = (await mf.ready).toString().replace(/\/$/, '').replace('127.0.0.1', 'localhost');
  ok('the server starts', true);
});
// Rows read per request (Cloudflare's free plan: about 5 million a day). On 2026-11-27 every "what changed?" read the
// whole library and the day's limit ran out by the afternoon. tests/rows.mjs measures it on a library of 3,000 pages.
await tstep('server', 'rows read per request', async () => {
  const out = JSON.parse(execFileSync(process.execPath, [path.join(here, 'rows.mjs'), '--json'], { cwd: ROOT, timeout: 240000 }).toString().trim().split(/\r?\n/).pop());
  const at = name => (out.find(o => o.name.startsWith(name)) || { r: 1e9 }).r;
  ok('"what changed?" reads only what changed', at('/changes, 3 new') <= 20, at('/changes, 3 new') + ' rows for 3 changes');
  ok('the server waking up reads almost nothing', at('server wakes up') <= 50, at('server wakes up') + ' rows');
  ok('a new device reads about one row per record', at('/changes from 0') <= 600, at('/changes from 0') + ' rows for 500 records');
  ok('opening a shared notebook reads only its pages', at('/live/') <= 100, at('/live/') + ' rows');
  const worst = out.filter(o => !/from 0|live/.test(o.name)).sort((a, b) => b.r - a.r)[0];
  ok('no everyday request reads more than 50 rows', worst.r <= 50, worst.r + ' rows: ' + worst.name);
});
// The limits meter (GET /meter): Cloudflare's own figures, from its analytics. Here a pretend Cloudflare answers.
await tstep('server', 'limits meter', async () => {
  const base = { modules: [{ type: 'ESModule', path: 'worker.js', contents: read('server/worker.js') }], compatibilityDate: '2025-09-01', durableObjects: { USER: { className: 'User', useSQLite: true } } };
  const bare = new Miniflare({ ...base, bindings: {} });
  const m0 = await (await bare.dispatchFetch('http://x/meter')).json();
  await bare.dispose();
  ok('without a Cloudflare key the meter says "not known", never a guess', m0.ok === false && m0.why === 'no-key' && !m0.used, m0);
  const asks = [];
  const fake = new Miniflare({ ...base, bindings: { CF_API_TOKEN: 'k1', CF_ACCOUNT: 'acc1' }, outboundService: async req => {
    const b = await req.json();
    asks.push({ host: new URL(req.url).host, key: req.headers.get('authorization'), b });
    if (b.query.includes('durableObjectsPeriodicGroups')) return Response.json({ data: { viewer: { accounts: [{ g: [{ sum: { rowsRead: 3000000, rowsWritten: 4000 } }, { sum: { rowsRead: 60000, rowsWritten: 0 } }] }] } } });
    return Response.json({ data: null, errors: [{ message: 'unknown field "requests"' }] });
  } });
  const m1 = await (await fake.dispatchFetch('http://x/meter')).json();
  const m2 = await (await fake.dispatchFetch('http://x/meter')).json();
  await fake.dispose();
  const day = new Date().toISOString().slice(0, 10);
  ok('the meter adds up Cloudflare\'s own figures', m1.ok && m1.used.rowsRead === 3060000 && m1.used.rowsWritten === 4000 && m1.limits.rowsRead === 5e6 && m1.day === day, m1);
  ok('a figure Cloudflare did not give stays "not known"', m1.used.requests === null && /unknown field/.test(m1.problems.requests || ''), m1);
  ok('it asks Cloudflare with the key, for this account and today', asks.length === 2 && asks.every(a => a.host === 'api.cloudflare.com' && a.key === 'Bearer k1' && a.b.variables.a === 'acc1' && String(a.b.variables.d).startsWith(day)), asks.map(a => a.b.variables));
  ok('everyone together asks Cloudflare at most every 5 minutes', asks.length === 2 && m2.at === m1.at, `${asks.length} questions`);
});
// v107: the sealed Drive pass. A device keeps it, so it gets a Google Drive pass from POST /drive-pass, which needs
// no database: it still works when Cloudflare's rows for the day are used up (sync then goes through Google Drive).
// Here a pretend Google answers (refresh token "rt-good" works, "rt-gone" was withdrawn).
await tstep('server', 'drive pass', async () => {
  const entry = ENTRY_RT;
  const google = async req => {
    const b = new URLSearchParams(await req.text());
    if (new URL(req.url).host !== 'oauth2.googleapis.com') return new Response('no', { status: 404 });
    return b.get('refresh_token') === 'rt-good' ? Response.json({ access_token: 'at-' + b.get('client_secret'), expires_in: 3600 }) : Response.json({ error: 'invalid_grant' }, { status: 400 });
  };
  const make = secret => new Miniflare({
    modules: [{ type: 'ESModule', path: 'entry.mjs', contents: entry }, { type: 'ESModule', path: 'worker.js', contents: read('server/worker.js') }],
    compatibilityDate: '2025-09-01', durableObjects: { USER: { className: 'User', useSQLite: true } },
    bindings: { ALLOWED: 'owner@test.local', GOOGLE_SECRET: secret }, outboundService: google
  });
  const a = make('s1'), fresh2 = make('s1'), other = make('s2');
  const post = (mf, seal) => mf.dispatchFetch('http://x/drive-pass', { method: 'POST', body: JSON.stringify({ seal }) });
  const who = await (await a.dispatchFetch('http://x/test-auth?sub=12345&email=owner@test.local&rt=rt-good')).json();
  const gt = await (await a.dispatchFetch('http://x/google-token', { headers: { Authorization: 'Bearer ' + who.token } })).json();
  const seal = gt.seal || '';
  const p1 = await post(a, seal), j1 = await p1.json().catch(() => ({}));
  ok('the Drive pass comes with a sealed pass, and the sealed pass gives a Drive pass', gt.access_token === 'at-s1' && !!seal && p1.status === 200 && j1.access_token === 'at-s1' && j1.exp > Date.now(), { gt, j1 });
  let plain = '';
  try { plain = Buffer.from(seal.split('.')[1] || '', 'base64url').toString('latin1'); } catch {}
  ok('the sealed pass does not show the Google key inside', !seal.includes('rt-good') && !plain.includes('rt-good'));
  const p2 = await post(fresh2, seal);
  ok('it needs no database (works on a service that has never seen this person)', p2.status === 200 && (await p2.json()).access_token === 'at-s1');
  const bad = seal.slice(0, -3) + (seal.endsWith('AAA') ? 'BBB' : 'AAA');
  ok('a changed or made-up sealed pass is refused', (await post(a, bad)).status === 400 && (await post(a, 'x.y')).status === 400 && (await post(a, '')).status === 400);
  ok('a sealed pass from another service key is refused', (await post(other, seal)).status === 400);
  const gone = await (await a.dispatchFetch('http://x/test-auth?sub=12399&email=owner@test.local&rt=rt-gone')).json();
  const gt2 = await a.dispatchFetch('http://x/google-token', { headers: { Authorization: 'Bearer ' + gone.token } });
  ok('a withdrawn Google key gives no pass (the app then asks to link Drive again)', gt2.status === 404);
  await Promise.all([a.dispose(), fresh2.dispose(), other.dispose()]);
});
const js = async r => { const t = await r.text(); try { return JSON.parse(t); } catch { return t.slice(0, 120); } };
const auth = async (sub, who) => js(await fetch(`${API}/test-auth?sub=${sub}&email=${who}@test.local`));
// A new connection for every request: Node reused one the local server had already closed, and the server tests then broke
// off with "fetch failed (ECONNRESET)" (2026-12-10: 4 of 9 runs; none of 12 with this).
const call = (t, p, o = {}) => fetch(API + p, { ...o, headers: { connection: 'close', ...(t ? { Authorization: 'Bearer ' + t } : {}), ...(o.headers || {}) } });
const socket = (p, first) => { const s = new WebSocket(API.replace('http', 'ws') + p); s.got = []; s.onopen = () => { if (first) s.send(JSON.stringify(first)); }; s.onmessage = e => s.got.push(JSON.parse(e.data)); s.onerror = () => {}; return s; };
if (API && want('server')) await tstep('server', 'server tests', async () => {
  const own = await auth('22222', 'owner'), fr = await auth('33333', 'friend'), st = await auth('44444', 'other'); // st: allowed, but not on the share's list
  const put = (k, id, o, info) => call(own.token, `/blob/${k}/${id}?size=10&base=0&gz=1${info ? '&info=' + encodeURIComponent(JSON.stringify(info)) : ''}`, { method: 'PUT', body: zlib.gzipSync(JSON.stringify(o)) });
  const ws = socket('/ws?u=22222', { token: own.token });
  await sleep(900);
  ok('live connection opens', !!ws.got[0]?.hello, ws.got);
  const pages = Array.from({ length: 150 }, (_, i) => 'pg' + i);
  ok('saving works', (await put('d', 'doc1', { id: 'doc1', pages })).status === 200);
  for (const p of pages) await put('p', p, { id: p, docId: 'doc1', items: [] }, { docId: 'doc1' });
  ok('other devices are told about a change', ws.got.some(m => m.s > 1));
  ok('two devices saving at once is noticed', (await call(own.token, '/blob/d/doc1?size=10&base=0', { method: 'PUT', body: 'x' })).status === 409);
  ok('a wrong key is refused', (await call('22222.fake', '/changes?since=0')).status === 401);
  const sh = await js(await call(own.token, '/share/doc1', { method: 'POST', body: JSON.stringify({ allowedEmails: 'friend@test.local' }) }));
  const open = t => call(t, `/live/${sh.shareId}/doc`);
  const f = await open(fr.token), fb = await js(f);
  ok('a friend opens a shared notebook of 150 pages', f.status === 200 && fb.pages.length === 150, fb.error ? fb : '');
  ok('a stranger cannot', (await open(st.token)).status === 403);
  ok('someone not signed in cannot', (await open(null)).status === 401);
  ok('a made-up key cannot', (await open('22222.fake')).status === 401 && (await open('33333.fake')).status === 401);
  // vB13 (owner: "i can only send it to one person at a time"): several people on one notebook
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ allowedEmails: 'friend@test.local, other@test.local' }) });
  const inbox = await js(await call(st.token, '/shared-with-me'));
  ok('a notebook shared with two people opens for both, and is in both Shared tabs', (await open(fr.token)).status === 200 && (await open(st.token)).status === 200 && (inbox.shares || []).some(x => x.docId === 'doc1'), inbox);
  // vB55 (owner, 2026-12-31: "don't show B's email address to C"): friends never get each other's address
  const meF = await js(await call(fr.token, '/me')), meO = await js(await call(own.token, '/me'));
  ok('a friend is not sent the addresses of other people; the owner is', Array.isArray(meF.friends) && !meF.friends.length && meO.friends.includes('friend@test.local') && meO.friends.includes('other@test.local'), { friend: meF.friends, owner: meO.friends });
  const inboxF = await (await call(fr.token, '/shared-with-me')).text();
  ok("a friend's Shared list does not name the other friends", inboxF.includes('friend@test.local') && !inboxF.includes('other@test.local'));
  const wsF = socket(`/live/${sh.shareId}/ws?token=${encodeURIComponent(fr.token)}`), wsS = socket(`/live/${sh.shareId}/ws?token=${encodeURIComponent(st.token)}`);
  await sleep(900);
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local, other@test.local' }) });
  await sleep(300);
  wsS.send(JSON.stringify({ live: true, type: 'cursor', docId: 'doc1', pageId: 'pg0', x: 1, y: 2, cid: 'priv1' }));
  await sleep(400);
  const gotF = JSON.stringify(wsF.got), curF = wsF.got.find(m => m.cid === 'priv1'), curO = ws.got.find(m => m.cid === 'priv1');
  ok('live messages to a friend carry no addresses', wsF.got.some(m => m.type === 'perm') && !gotF.includes('@'));
  // vB56 (owner: "name on cursor movement should show name of friend, instead of 'friend'")
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local, other@test.local, rahul.kumar92@test.local' }) });
  const rk = await auth('55555', 'rahul.kumar92'), wsR = socket(`/live/${sh.shareId}/ws?token=${encodeURIComponent(rk.token)}`);
  await sleep(900);
  wsR.send(JSON.stringify({ live: true, type: 'cursor', docId: 'doc1', pageId: 'pg0', x: 1, y: 2, cid: 'nm1' }));
  await sleep(400);
  const nm = [ws, wsF].map(s => s.got.find(m => m.cid === 'nm1')?.who);
  ok('a moving cursor shows the name of the friend to everybody in the notebook, without the address', curF?.who === 'Other' && curO?.who === 'Other' && nm.join() === 'Rahul Kumar,Rahul Kumar', { curF, curO, nm });
  await put('d', 'open1', { id: 'open1', pages: ['pg0'] });
  const osh = await js(await call(own.token, '/share/open1', { method: 'POST', body: JSON.stringify({ canWrite: true }) }));
  const wsA = socket(`/live/${osh.shareId}/ws?token=${encodeURIComponent(rk.token)}`), wsN = socket(`/live/${osh.shareId}/ws`);
  await sleep(900);
  wsA.send(JSON.stringify({ live: true, type: 'cursor', docId: 'open1', pageId: 'pg0', x: 1, y: 2, cid: 'nm2' }));
  wsN.send(JSON.stringify({ live: true, type: 'cursor', docId: 'open1', pageId: 'pg0', x: 1, y: 2, cid: 'nm3' }));
  await sleep(400);
  const an = ['nm2', 'nm3'].map(id => ws.got.find(m => m.cid === id)?.who);
  ok('also through an "Anyone with link" link; someone not signed in is "Friend"', an.join() === 'Rahul Kumar,Friend', an);
  for (const s of [wsF, wsS, wsR, wsA, wsN]) s.close();
  await call(fr.token, '/blob/d/fdoc?size=10&base=0', { method: 'PUT', body: '{"id":"fdoc","pages":[]}' });
  await call(fr.token, '/share/fdoc', { method: 'POST', body: JSON.stringify({ allowedEmails: 'pal@test.local' }) });
  await call(fr.token, '/share/fdoc', { method: 'DELETE' });
  ok('a friend is offered the people they shared with themselves, also after that sharing ended', (await js(await call(fr.token, '/me'))).friends.join() === 'pal@test.local');
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: false, allowedEmails: 'friend@test.local' }) });
  const no = await (await open(st.token)).text();
  ok('someone without access is not told who has it', !no.includes('friend@test.local'), no);
  ok('taking one person off leaves the other', (await open(st.token)).status === 403 && (await open(fr.token)).status === 200);
  ok('e-mail addresses cannot be read from outside', (await call('22222.fake', '/internal/email')).status === 404);
  ok('the share list cannot be written from outside', (await call('22222.fake', '/registry/add', { method: 'POST', body: '{"shareId":"x","targetEmail":"y"}' })).status === 404);
  let links = 0;
  for (let i = 0; i < 40; i++) {
    await put('d', 's' + i, { id: 's' + i, pages: ['pg0'] });
    const s = await js(await call(own.token, '/share/s' + i, { method: 'POST', body: '{}' }));
    if ((await call(null, `/live/${s.shareId}/doc`)).status === 200) links++;
  }
  ok('every share link works', links === 40, `${links} of 40`);
  const g = socket(`/live/${sh.shareId}/ws?token=${encodeURIComponent(fr.token)}`);
  await sleep(900);
  const ink = d => g.send(JSON.stringify({ live: true, docId: d, pageId: 'pg0', delta: { add: [1] } }));
  if (g.readyState === 1) {
    ink('doc1'); await sleep(400);
    ok('a view-only guest cannot send ink', !ws.got.some(m => m.delta));
    await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local' }) }); await sleep(300);
    ink('doc1'); await sleep(400);
    ok('a guest who may write can', ws.got.some(m => m.delta && m.docId === 'doc1'));
    ink('otherdoc'); await sleep(400);
    ok('but only in the shared notebook', !ws.got.some(m => m.docId === 'otherdoc'));
    g.send(JSON.stringify({ live: true, type: 'cursor', docId: 'doc1', pageId: 'pg0', x: 120, y: 240, cid: 'gcur1' }));
    await sleep(300);
    ok('a guest cursor position reaches the owner live with their name', ws.got.some(m => m.type === 'cursor' && m.docId === 'doc1' && m.cid === 'gcur1' && m.who === 'Friend'));
  } else ok('a guest connects', false);
  // vB15 (owner: "save their writing on the sync server, so it reaches you even if your devices are off")
  const sOf = async id => (await js(await call(own.token, `/meta/p/${id}`))).s;
  const gput = (t, id, o, base) => call(t, `/live/${sh.shareId}/blob/p/${id}?gz=1&base=${base}`, { method: 'PUT', body: zlib.gzipSync(JSON.stringify(o)) });
  const s0 = await sOf('pg0'), wsBefore = ws.got.length;
  const w1 = await gput(fr.token, 'pg0', { id: 'pg0', docId: 'doc1', items: [{ id: 'fw1', t: 's', m: 5 }] }, s0);
  const sNow = await sOf('pg0'), stored = zlib.gunzipSync(Buffer.from(await (await call(own.token, '/blob/p/pg0/0')).arrayBuffer())).toString();
  ok("a friend who may write saves a page into the owner's account, and the owner's devices are told", w1.status === 200 && sNow > s0 && /fw1/.test(stored) && ws.got.slice(wsBefore).some(m => m.s >= sNow), { status: w1.status, s0, sNow });
  ok('a friend saving on an older copy is told to merge first (409)', (await gput(fr.token, 'pg0', { id: 'pg0', docId: 'doc1', items: [] }, s0)).status === 409);
  ok('a friend cannot save a page of another notebook', (await gput(fr.token, 's0', { id: 's0', docId: 'doc1', items: [] }, 0)).status === 403
    && (await gput(fr.token, 'pg1', { id: 'pg1', docId: 's1', items: [] }, await sOf('pg1'))).status === 400);
  ok('a friend cannot add pictures (files) to a page', (await gput(fr.token, 'pg0', { id: 'pg0', docId: 'doc1', items: [{ id: 'im1', t: 'im', a: 'someFile' }] }, sNow)).status === 403);
  ok('someone not signed in, or not on the list, cannot save', (await gput(null, 'pg0', { id: 'pg0', docId: 'doc1', items: [] }, sNow)).status === 401
    && (await gput(st.token, 'pg0', { id: 'pg0', docId: 'doc1', items: [] }, sNow)).status === 403);
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: false, allowedEmails: 'friend@test.local' }) });
  ok('a view-only friend cannot save', (await gput(fr.token, 'pg0', { id: 'pg0', docId: 'doc1', items: [] }, sNow)).status === 403);
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local' }) });
  // vB15: a friend gets a file only through a page of the shared notebook that uses it
  await call(own.token, `/blob/a/pic1?size=3&info=${encodeURIComponent(JSON.stringify({ mime: 'image/png', name: 'p.png' }))}`, { method: 'PUT', body: 'abc' });
  await call(own.token, `/blob/a/secret1?size=3`, { method: 'PUT', body: 'xyz' });
  await put('p', 'pgPic', { id: 'pgPic', docId: 'doc1', items: [{ id: 'i1', t: 'im', a: 'pic1' }] }, { docId: 'doc1' });
  const fa = (id, page) => call(fr.token, `/live/${sh.shareId}/blob/a/${id}/0${page ? '?page=' + page : ''}`);
  const viaPage = await fa('pic1', 'pgPic');
  ok("a friend gets a picture through the page that uses it, with its type", viaPage.status === 200 && /image%2Fpng/.test(viaPage.headers.get('x-info') || ''), viaPage.headers.get('x-info'));
  await put('p', 'pgNote', { id: 'pgNote', docId: 'doc1', items: [{ id: 'n1', t: 'nt', s: 'x', ph: [{ a: 'secret1', r: 1 }] }] }, { docId: 'doc1' });
  ok('a photo in a sticky note of the shared notebook reaches the friend (vB16)', (await fa('secret1', 'pgNote')).status === 200);
  ok("but no other file of the owner's account", (await fa('secret1')).status === 403 && (await fa('secret1', 'pgPic')).status === 403 && (await fa('pic1', 'pg0')).status === 403 && (await fa('pic1', 'pgNote')).status === 403);
  // vB30 voice notes: "Only me" ones never reach a friend, shared ones do, and a friend's own recording is kept for the owner
  for (const x of ['voprivate1', 'voshared01']) await call(own.token, `/blob/a/${x}?size=3&info=${encodeURIComponent('{"mime":"audio/mp4"}')}`, { method: 'PUT', body: 'abc' });
  const voItems = [{ id: 'vp', t: 'vo', s: 'My secret title', a: 'voprivate1', ra: 'voprivate1', z: 1, m: 5 }, { id: 'vs', t: 'vo', s: 'For all', sh: 1, a: 'voshared01', ra: 'voshared01', z: 2, m: 5 }];
  await put('p', 'pgVo', { id: 'pgVo', docId: 'doc1', items: voItems, dels: {} }, { docId: 'doc1' });
  const gpage = async id => { const r = await call(fr.token, `/live/${sh.shareId}/blob/p/${id}/0`), b = Buffer.from(await r.arrayBuffer()); return (r.headers.get('x-gz') === '1' ? zlib.gunzipSync(b) : b).toString(); };
  const opage = async id => { const b = Buffer.from(await (await call(own.token, `/blob/p/${id}/0`)).arrayBuffer()); return JSON.parse((b[0] === 0x1f ? zlib.gunzipSync(b) : b).toString()); };
  const seenVo = await gpage('pgVo');
  ok('a friend gets a shared voice note, and nothing of an "Only me" one: no sound, no title', /For all/.test(seenVo) && !/secret|voprivate1|"vp"/.test(seenVo)
    && (await call(fr.token, `/live/${sh.shareId}/blob/p/pgVo/1`)).status === 404 && (await fa('voshared01', 'pgVo')).status === 200 && (await fa('voprivate1', 'pgVo')).status === 403, seenVo);
  const gVo = socket(`/live/${sh.shareId}/ws?token=${encodeURIComponent(fr.token)}`);
  await sleep(700);
  ws.send(JSON.stringify({ live: true, docId: 'doc1', pageId: 'pgVo', delta: { add: voItems } })); await sleep(500);
  const wsVo = gVo.got.map(m => JSON.stringify(m)); gVo.close();
  ok('nor is an "Only me" voice note streamed to friends live', wsVo.some(m => /For all/.test(m)) && !wsVo.some(m => /secret/.test(m)), wsVo);
  const snd = (t, id, n, parts, size, body) => call(t, `/live/${sh.shareId}/sound/${id}/${n}?parts=${parts}&size=${size}&mime=audio/mp4`, { method: 'PUT', body });
  const s1a = (await snd(fr.token, 'frsound001', 0, 2, 2000, new Uint8Array(1000))).status, s1b = (await snd(fr.token, 'frsound001', 1, 2, 2000, new Uint8Array(1000))).status;
  const bad = [(await snd(fr.token, 'voprivate1', 0, 1, 3, 'xyz')).status, (await snd(fr.token, 'frsound002', 0, 1, 26 * 1048576, 'x')).status, (await snd(null, 'frsound003', 0, 1, 3, 'xyz')).status, (await snd(st.token, 'frsound003', 0, 1, 3, 'xyz')).status];
  ok('a friend who may write can send a recording: not over an existing file, not too big, not without the right', s1a === 200 && s1b === 200 && bad.join() === '409,413,401,403', { s1a, s1b, bad });
  const voPut = await gput(fr.token, 'pgVo', { id: 'pgVo', docId: 'doc1', dels: { vp: 99 }, items: [{ ...voItems[0], s: 'changed', sh: 1 }, voItems[1],
    { id: 'vf', t: 'vo', sh: 1, a: 'frsound001', z: 3, m: 6 }, { id: 'vx', t: 'vo', sh: 1, a: 'voprivate1', z: 4, m: 6 }] }, await sOf('pgVo'));
  const after = await opage('pgVo'), by = Object.fromEntries(after.items.map(i => [i.id, i]));
  ok("a friend's recording is saved with the page; the owner's \"Only me\" note stays as it was and cannot be opened up", voPut.status === 200 && by.vf && by.vf.a === 'frsound001'
    && by.vp && by.vp.s === 'My secret title' && !by.vp.sh && !(after.dels || {}).vp && by.vx && !by.vx.a && by.vx.lost === 1 && (await fa('voprivate1', 'pgVo')).status === 403 && (await fa('frsound001', 'pgVo')).status === 200, after);
  // vB15 (owner: "Remove from Shared" should stay removed)
  const listed = async () => ((await js(await call(fr.token, '/shared-with-me'))).shares || []).some(x => x.shareId === sh.shareId);
  const wasListed = await listed();
  const hide = await call(fr.token, '/shared-with-me/hide', { method: 'POST', body: JSON.stringify({ shareIds: [sh.shareId] }) });
  await call(own.token, '/share/doc1/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local' }) }); // registers it again
  ok('a notebook removed from the Shared tab stays removed, even after the owner changes the sharing', wasListed && hide.status === 200 && !(await listed()));
  for (let n = 0; n < 2; n++) await call(own.token, `/part/up1/${n}`, { method: 'PUT', body: new Uint8Array(1000) });
  ok('big files arrive in pieces', (await call(own.token, '/commit/a/big1?size=2000', { method: 'POST', body: JSON.stringify({ up: 'up1', parts: 2 }) })).status === 200);
  ok('files can be deleted', (await call(own.token, '/blob/a/big1', { method: 'DELETE' })).status === 200);
  // vB20/vB21/vB22: the AI explain route (meaning, translate, search, ask) exists for signed-in people only (no Gemini key in the test service: it says so)
  const ax = await call(own.token, '/ai/explain', { method: 'POST', body: JSON.stringify({ kind: 'meaning', text: 'mens rea' }) });
  const axSearch = await call(own.token, '/ai/explain', { method: 'POST', body: JSON.stringify({ kind: 'search', text: 'Mudumalai Tiger Reserve' }) });
  const axAsk = await call(own.token, '/ai/explain', { method: 'POST', body: JSON.stringify({ kind: 'ask', text: 'Article 21', question: 'Summarize' }) });
  const axPhoto = await call(own.token, '/ocr', { method: 'POST', body: JSON.stringify({ mode: 'photo', image: 'AAAA' }) });
  const axOut = await call('22222.fake', '/ai/explain', { method: 'POST', body: JSON.stringify({ kind: 'meaning', text: 'x' }) });
  ok('the AI meaning/translation/search/ask/photo-OCR routes answer signed-in people only', ax.status === 501 && axSearch.status === 501 && axAsk.status === 501 && axPhoto.status === 501 && /no-gemini-key/.test(await ax.text()) && axOut.status === 401, { in: ax.status, search: axSearch.status, ask: axAsk.status, photo: axPhoto.status, out: axOut.status });
  const meBeforeOcr = await js(await call(own.token, '/me'));
  ok('failed/unconfigured AI calls do not increment the AI usage counter', (meBeforeOcr.ocrCallsToday || 0) === 0, meBeforeOcr);
  const me = await call(own.token, '/me', { headers: { Origin: WEB } });
  const meBody = await js(me);
  ok('the app can read the usage count', /X-CF-Calls/i.test(me.headers.get('access-control-expose-headers') || '') && !!me.headers.get('x-cf-calls-today') && !!me.headers.get('x-cf-total-today'));
  // vB13 (owner: "in settings show other members name to me only"): the owner sees each member's e-mail, others do not
  const frUsers = (await js(await call(fr.token, '/me'))).usageUsers;
  ok('other members are named by e-mail to the owner only',
    (meBody.usageUsers || []).some(u => !u.me && /@test\.local$/.test(u.label))
    && Array.isArray(frUsers) && frUsers.some(u => /^Other user/.test(u.label) && !u.me) && !/test\.local/i.test(JSON.stringify(frUsers)),
    { owner: meBody.usageUsers, friend: frUsers });
  ok('cumulative usage shows you and the other users',
    Array.isArray(meBody.usageUsers)
    && meBody.usageUsers.some(u => u.label === 'You' && u.me)
    && meBody.usageUsers.some(u => !u.me)
    && meBody.cfTotalToday >= meBody.cfCallsToday
    && meBody.cfTotalToday === meBody.usageUsers.reduce((s, x) => s + x.cfCalls, 0),
    meBody.usageUsers);
  for (let i = 0; i < 4; i++) await put('p', 'pg' + i, { id: 'pg' + i, docId: 'doc1', items: [{ id: 's' + i }] }, { docId: 'doc1' });
  const meAfter = await js(await call(own.token, '/me'));
  ok('cumulative usage stays exact after page mutations', meAfter.cfTotalToday === meAfter.usageUsers.reduce((s, x) => s + x.cfCalls, 0), meAfter.usageUsers);
  ok('direct OCR report increments cumulative Gemini usage', (await call(own.token, '/usage-ocr', { method: 'POST' })).status === 200 && (await js(await call(own.token, '/me'))).ocrTotalToday >= 1);
  ok('internal config and usage routes stay blocked outside', (await call('22222.fake', '/config/allowed')).status === 404 && (await call('22222.fake', '/usage/summary')).status === 404);
  ok('only owner can manage allowed users in-app',
    (await call(fr.token, '/admin/users')).status === 403
    && (await call(own.token, '/admin/users', { method: 'POST', body: JSON.stringify({ email: 'extra@test.local' }) })).status === 200
    && (await js(await call(own.token, '/me'))).friends.includes('extra@test.local')
    && (await call(own.token, '/admin/users', { method: 'DELETE', body: JSON.stringify({ email: 'extra@test.local' }) })).status === 200
    && !(await js(await call(own.token, '/me'))).friends.includes('extra@test.local'));
  // Removing someone signs out their devices (v99): at once, and someone never allowed is refused too.
  await call(own.token, '/admin/users', { method: 'POST', body: JSON.stringify({ email: 'extra@test.local' }) });
  const ex = await auth('77777', 'extra');
  const exWs = socket('/ws?u=77777', { token: ex.token });
  await sleep(600);
  const exIn = (await call(ex.token, '/me')).status === 200 && !!exWs.got[0]?.hello;
  const del = await js(await call(own.token, '/admin/users', { method: 'DELETE', body: JSON.stringify({ email: 'extra@test.local' }) }));
  await sleep(300);
  ok('removing a user signs out their devices at once', exIn && del.signedOut === true && (await call(ex.token, '/me')).status === 401 && exWs.readyState === 3, { exIn, signedOut: del.signedOut, ws: exWs.readyState });
  ok('the old device key of a removed user stays refused', (await call(ex.token, '/changes?since=0')).status === 401);
  const nope = await auth('88888', 'nobody');
  ok('someone not allowed at all is signed out on first use', (await call(nope.token, '/me')).status === 401 && (await call(nope.token, '/me')).status === 401);
  ok('allowed people stay signed in', (await call(fr.token, '/me')).status === 200 && (await call(own.token, '/me')).status === 200);
  await call(st.token, '/me'); await call(st.token, '/signout', { method: 'POST' });
  ok('signing out works at once', (await call(st.token, '/me')).status === 401);
  ws.close(); g.close();
});

// ------------------------------------------------------------------ 3. the app, in a tab of the owner's Chrome
if (!process.argv.includes('--quick') && (want('library') || want('writing') || want('devices') || want('opening'))) {
  console.log('\n3. The app (a tab opens in your Chrome; please keep it in front)');
  c.log('The app', 'h');
  await step('the check tab opens', async () => { await c.open(WEB, { wait: process.argv.includes('--wait') }); await c.go(`${WEB}/privacy.html`, 300); });
  let E = { D: `const D=await import('/js/db.js');` };
  const noErrors = name => { const e = [...new Set(c.errors)]; c.errors.length = 0; ok(`${name}: no errors`, !e.length, e.slice(0, 3).join(' ; ')); };
  const pointer = (pid, type) => `const v=document.querySelector('.vp');const P=(t,x,y)=>v.dispatchEvent(new PointerEvent(t,{pointerId:${pid},pointerType:'${type}',pressure:.6,clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true}));`;
  const draw = (pts, type = 'mouse') => c.ev(`${pointer(5, type)}const pts=${JSON.stringify(pts)};P('pointerdown',...pts[0]);for(let i=1;i<pts.length;i++)for(let k=1;k<=6;k++){P('pointermove',pts[i-1][0]+(pts[i][0]-pts[i-1][0])*k/6,pts[i-1][1]+(pts[i][1]-pts[i-1][1])*k/6);await new Promise(r=>setTimeout(r,10));}P('pointerup',...pts.at(-1));await new Promise(r=>setTimeout(r,500));`);
  const key = (k, o = '') => c.ev(`document.activeElement?.blur();for(const t of ['keydown','keyup'])document.body.dispatchEvent(new KeyboardEvent(t,{key:'${k}',${o}bubbles:true}));await new Promise(r=>setTimeout(r,250));`);
  const pops = () => c.ev(`return document.querySelectorAll('.pop').length`);
  const noPops = `document.querySelectorAll('.pop').forEach(p=>p.remove());`;
  const edReady = `const q=document.querySelector('.pageind');return !!(document.querySelector('.vp')&&q&&q.textContent.trim())`; // a notebook is open
  const edGone = `return !document.querySelector('.vp')`;
  if (want('library')) await section('library', async () => {
    c.errors.length = 0;
    const clear = `for(const k of ['hw','geminiModel','sidebarCollapsed'])localStorage.removeItem('inkleaf.'+k);`;
    await c.ev(clear + `localStorage.setItem('inkleaf.hw','1');localStorage.setItem('inkleaf.geminiModel','gemini-3.5-flash-lite')`); // shows the AI label in the search box
    await c.size(820, 1180); // an iPad held upright
    await c.go(`${WEB}/?profile=check${fresh()}`);
    // What is in the top bar, what lies on top of something else, and whether the lines of both headers meet.
    const look = () => c.ev(`const R=e=>{if(!e||!e.getClientRects().length)return null;const r=e.getBoundingClientRect();return r.width<1?null:r};
      const hit=(a,b)=>a&&b&&a.left<b.right-1&&b.left<a.right-1&&a.top<b.bottom-1&&b.top<a.bottom-1;
      const q=x=>document.querySelector(x),head=q('.lib-head'),box=R(head.querySelector('.search')),label=R(head.querySelector('.hw-ai-badge'));
      const rest=[...head.children].filter(e=>!e.classList.contains('search-wrap')).map(e=>[e.title||e.textContent,R(e)]).filter(x=>x[1]);
      const on=[];for(const [n,r] of rest){if(hit(box,r))on.push('search box on '+n);if(hit(label,r))on.push('label on '+n);}
      if(hit(label,R(head.querySelector('.search-ic'))))on.push('label on the search sign');
      if(box&&label&&(label.left<box.left||label.right>box.right))on.push('label outside the search box');
      return {name:!!R(head.querySelector('.brand')),button:!!R(head.querySelector('.sidebar-toggle-btn')),side:Math.round((R(q('.lib-sidebar'))||{right:0}).right),sideButtons:q('.side-head').querySelectorAll('button').length,on,lines:[Math.round(R(head).bottom),Math.round(R(q('.side-head')).bottom)]}`);
    const press = async x => { await c.ev(`document.querySelector('${x}').click()`); await sleep(600); };
    let v = await look();
    ok('sidebar open: name and button are only in the sidebar', v.side === 250 && !v.name && !v.button && v.sideButtons === 1, v);
    ok('sidebar open: both headers are the same height', v.lines[0] === v.lines[1], v.lines);
    for (const [w, h] of [[820, 1180], [768, 1024], [1194, 834], [1366, 900]]) { await c.size(w, h); await sleep(500); v = await look(); ok(`sidebar open, ${w} wide: nothing covers anything in the top bar`, !v.on.length, v.on); }
    await c.size(820, 1180); await sleep(400);
    await c.ev(`document.querySelector('.side-head button').click()`);
    v = await until(async () => { const r = await look(); return r.side === 0 ? r : null; }, 2500) || await look();
    ok('the sidebar button closes it; the top bar then has the name and the button', v.side === 0 && v.name && v.button, v);
    ok('sidebar closed: nothing covers anything in the top bar', !v.on.length, v.on);
    await c.ev(`document.querySelector('.lib-head .sidebar-toggle-btn').click()`);
    v = await until(async () => { const r = await look(); return r.side === 250 ? r : null; }, 2500) || await look();
    ok('the top bar button opens it again', v.side === 250 && !v.name && !v.button, v);
    for (const [w, h] of [[694, 834], [507, 834], [412, 915], [375, 812]]) { await c.size(w, h); await sleep(500); v = await look(); ok(`${w} wide: nothing covers anything in the top bar`, !v.on.length && v.button, v); }
    await press('.lib-head .sidebar-toggle-btn');
    ok('phone: the button opens the drawer', await c.ev(`return document.querySelector('.lib-sidebar').classList.contains('mobile-open')`));
    await press('.side-head button');
    ok('phone: the drawer button closes it', await c.ev(`return !document.querySelector('.lib-sidebar').classList.contains('mobile-open')`));
    // OneDrive-style per-folder and per-notebook syncing indicators
    await c.size(1194, 834);
    const syncIds = await c.ev(`${E.D}const S=await import('/js/sync.js'),U=await import('/js/util.js');const f1=await D.createFolder('SyncTop');const f2=await D.createFolder('SyncSub',f1.id);const d1=await D.createDoc({title:'SyncNote',folderId:f2.id});U.bus.emit('synced');await new Promise(r=>setTimeout(r,300));S._setSyncTargets([d1.id],[f2.id,f1.id]);await new Promise(r=>setTimeout(r,150));return {f1:f1.id,f2:f2.id,d1:d1.id}`);
    ok('main menu shows rotating sync sign on syncing folder', await c.ev(`const b=document.querySelector('[data-sync-folder="${syncIds.f1}"] .item-sync-badge');return !!b && !b.hidden`));
    await c.ev(`location.hash='#/f/${syncIds.f1}'`); await sleep(400);
    ok('opening folder shows rotating sync sign on syncing subfolder', await c.ev(`const b=document.querySelector('[data-sync-folder="${syncIds.f2}"] .item-sync-badge');return !!b && !b.hidden`));
    await c.ev(`location.hash='#/f/${syncIds.f2}'`); await sleep(400);
    ok('opening subfolder shows rotating sync sign on syncing notebook', await c.ev(`const b=document.querySelector('[data-sync-doc="${syncIds.d1}"] .item-sync-badge');return !!b && !b.hidden`));
    await c.ev(`(await import('/js/sync.js'))._setSyncTargets([],[]);await new Promise(r=>setTimeout(r,100));location.hash='#/'`); await sleep(300);
    ok('syncing signs hide when sync stops', await c.ev(`return [...document.querySelectorAll('.item-sync-badge')].every(e=>e.hidden)`));
    // Folder colours (v99): one colour per folder everywhere, and the whole folder takes it, not only a dot.
    const colours = await c.ev(`${E.D}for(const n of ['Polity','History','Economy'])await D.createFolder(n);
      location.hash='#/x';await new Promise(r=>setTimeout(r,200));location.hash='#/';
      for(let t=0;t<40&&document.querySelectorAll('.card-folder').length<4;t++)await new Promise(r=>setTimeout(r,100));
      const fc=e=>(e&&[...e.classList].find(x=>x.startsWith('fc-')))||'';
      return [...document.querySelectorAll('.card-folder')].map(card=>{const id=card.dataset.syncFolder,svg=card.querySelector('.cover > span:first-child > svg');
        return {card:fc(card.querySelector('.cover')),side:fc(document.querySelector('.side-btn[data-sync-folder="'+id+'"] .folder-ic')),fill:svg?getComputedStyle(svg).fill:'',dots:card.querySelectorAll('.folder-dot').length};});`);
    ok('a folder has the same colour in the sidebar and on its card', colours.length === 4 && colours.every(x => x.card && x.card === x.side), colours);
    ok('the whole folder is coloured, not only a dot', colours.length === 4 && colours.every(x => x.fill && x.fill !== 'none' && !x.dots), colours);
    // v100: a chosen colour is kept in the folder record (so it syncs), and colours chosen before move into it once.
    const moved = await c.ev(`${E.D}const L=await import('/js/library.js');const fs=(await D.db.all('folders')).filter(f=>!f.deleted&&!f.trashed&&!f.parentId);
      await L.setFolderColor(fs[0],'purple');
      localStorage.setItem('inkleaf.folderColors',JSON.stringify({[fs[1].id]:'yellow'}));
      location.hash='#/x';await new Promise(r=>setTimeout(r,200));location.hash='#/';
      for(let t=0;t<40&&localStorage.getItem('inkleaf.folderColors')!==null;t++)await new Promise(r=>setTimeout(r,100));
      for(let t=0;t<40&&!document.querySelector('.side-btn[data-sync-folder="'+fs[0].id+'"] .folder-ic');t++)await new Promise(r=>setTimeout(r,100));
      await new Promise(r=>setTimeout(r,100));
      const a=await D.db.get('folders',fs[0].id),b=await D.db.get('folders',fs[1].id);
      const side=id=>{const e=document.querySelector('.side-btn[data-sync-folder="'+id+'"] .folder-ic');return e?[...e.classList].find(x=>x.startsWith('fc-')):'';};
      return {a:a.color,b:b.color,left:localStorage.getItem('inkleaf.folderColors'),sideA:side(a.id),sideB:side(b.id)};`);
    ok('a chosen folder colour is kept in the folder itself', moved.a === 'purple' && moved.sideA === 'fc-purple', moved);
    ok('colours chosen before v100 are moved into the folders', moved.b === 'yellow' && moved.sideB === 'fc-yellow' && moved.left === null, moved);
    // Multi-photo A4 scan: edge detection, A4 sizing (fit & fill), single-notebook creation, and multi-image Share Target.
    const scanCheck = await c.ev(`const SC=await import('/js/scan.js');${E.D}
      const mkPhoto=(w,h,bg,fg,rx,ry,rw,rh)=>new Promise(res=>{
        const cv=document.createElement('canvas');cv.width=w;cv.height=h;const ctx=cv.getContext('2d');
        ctx.fillStyle=bg;ctx.fillRect(0,0,w,h);ctx.fillStyle=fg;ctx.fillRect(rx,ry,rw,rh);
        ctx.fillStyle='#222';ctx.fillRect(rx+20,ry+20,rw-40,8);
        cv.toBlob(b=>res(new File([b],'p.jpg',{type:'image/jpeg'})),'image/jpeg',0.9);
      });
      const f1=await mkPhoto(300,400,'#1f2421','#f8f8f6',36,44,228,312);
      const f2=await mkPhoto(420,300,'#1f2421','#f8f8f6',42,36,336,228);
      const b1=await SC.loadScanBitmap(f1);const q1=SC.detectPaperCorners(b1);
      const sFit=await SC.straightenScan(b1,q1,'doc',{a4:true,fit:'fit'});
      const sFill=await SC.straightenScan(b1,q1,'doc',{a4:true,fit:'fill'});
      b1.revoke();
      const edgesOk=q1[0][0]<0.25&&q1[0][1]<0.25&&q1[1][0]>0.75&&q1[2][0]>0.75&&q1[2][1]>0.75&&q1[3][1]>0.75;
      const pPromise=SC.promptScanPhotos([f1,f2]);
      for(let t=0;t<40&&!document.querySelector('dialog .scan-tab');t++)await new Promise(r=>setTimeout(r,100));
      const tabs=document.querySelectorAll('dialog .scan-tab').length;
      const titleInp=document.querySelector('dialog .scan-dest input.inp');if(titleInp)titleInp.value='Gallery Scan Test';
      document.querySelector('dialog .modal-foot .btn.primary')?.click();
      const created=await pPromise;
      const pgs=created?await D.db.byDoc(created.id):[];
      return {edgesOk,fit:[sFit.pageW,sFit.pageH],fill:[sFill.pageW,sFill.pageH],tabs,docTitle:created?.title,pageCount:pgs.length,sizes:pgs.map(p=>[p.w,p.h])};`);
    ok('auto-edge detection finds paper corners and aligns to A4', scanCheck.edgesOk && scanCheck.fit[0] === 595 && scanCheck.fit[1] === 842 && scanCheck.fill[0] === 595 && scanCheck.fill[1] === 842, scanCheck);
    ok('multi-photo scan creates one notebook with portrait and landscape A4 pages', scanCheck.tabs === 2 && scanCheck.docTitle === 'Gallery Scan Test' && scanCheck.pageCount === 2 && scanCheck.sizes.some(s => s[0] === 595 && s[1] === 842) && scanCheck.sizes.some(s => s[0] === 842 && s[1] === 595), scanCheck);
    // Corners exactly where a tilted paper is, also when a bigger bright wall is beside it (the middle wins).
    const corners = await c.ev(`const SC=await import('/js/scan.js');
      const shot=(w,h,quad,wall)=>new Promise(res=>{
        const cv=document.createElement('canvas');cv.width=w;cv.height=h;const x=cv.getContext('2d');
        x.fillStyle='#2a2d2b';x.fillRect(0,0,w,h);
        if(wall){x.fillStyle='#eeeeea';x.fillRect(...wall);}
        x.fillStyle='#f7f6f2';x.beginPath();quad.forEach(([a,b],i)=>i?x.lineTo(a,b):x.moveTo(a,b));x.closePath();x.fill();
        x.strokeStyle='#333';x.lineWidth=3;x.beginPath();x.moveTo(quad[0][0]+40,quad[0][1]+50);x.lineTo(quad[1][0]-40,quad[1][1]+50);x.stroke();
        cv.toBlob(b=>res(new File([b],'t.jpg',{type:'image/jpeg'})),'image/jpeg',0.92);
      });
      const off=async(w,h,quad,wall)=>{const b=await SC.loadScanBitmap(await shot(w,h,quad,wall));const q=SC.detectPaperCorners(b);b.revoke();
        return Math.max(...q.map(([a,c],i)=>Math.max(Math.abs(a-quad[i][0]/w),Math.abs(c-quad[i][1]/h))));};
      return {tilted:await off(800,600,[[200,100],[640,160],[580,520],[140,460]]),
        wall:await off(1200,600,[[540,80],[940,120],[910,520],[510,490]],[0,0,320,600])};`);
    ok('auto corners sit on a tilted paper, and a bigger bright wall beside it is not taken', corners.tilted < 0.02 && corners.wall < 0.02, corners);
    await c.ev(`location.hash='#/'`); await until(() => c.ev(edGone), 4000);
    // vB23: searchPages() finds ocr_pdf: and deep: Study Pack records, and Library menu pins priority docs first.
    const deepLib = await c.ev(`${E.D}const DI=await import('/js/deepindex.js');
      const d1=await D.createDoc({title:'Deep Search Book'});
      const p0=(await D.db.byDoc(d1.id))[0];
      p0.pdf={a:'ocr_pdf_lib_1',i:0};p0.modified=Date.now()-50000;await D.db.put('pages',p0);
      await D.db.setMeta('ocr_pdf:ocr_pdf_lib_1:0',[{t:'Quantum entanglement notes',b:[10,10,50,200]}]);
      const p1=D.newPage(d1.id,{w:d1.w,h:d1.h});p1.modified=Date.now()-40000;await D.db.put('pages',p1);
      d1.pages.push(p1.id);d1.modified=Date.now()-40000;await D.db.put('docs',d1);
      await D.db.setMeta('deep:'+p1.id,{v:1,pm:p1.modified,lang:'hi',summary:'Constitutional remedies overview',topics:['Writ Jurisdiction'],terms:[{term:'Mandamus',norm:'mandamus',meaning:'Judicial command to perform a public duty',tr:{hi:'परमादेश'}}]});
      const d2=await D.createDoc({title:'Unpinned Newer'});
      const p2=(await D.db.byDoc(d2.id))[0];
      p2.items=[{id:'txd2',t:'tx',x:40,y:40,w:300,s:'Recent unpinned notebook text with enough characters to queue.',fs:16,c:'#000',z:1,m:Date.now()}];
      p2.modified=Date.now()+5000;await D.db.put('pages',p2);
      d2.modified=Date.now()+5000;await D.db.put('docs',d2);
      const U=await import('/js/util.js');U.bus.emit('synced');
      for(let t=0;t<40&&!document.querySelector('[data-sync-doc="'+d1.id+'"]');t++)await new Promise(r=>setTimeout(r,100));
      const searchFor=async q=>{const inp=document.querySelector('.lib-head .search');inp.value=q;inp.dispatchEvent(new Event('input',{bubbles:true}));
        for(let t=0;t<45&&!document.querySelector('.results .res');t++)await new Promise(r=>setTimeout(r,100));
        return [...document.querySelectorAll('.results .res')].map(el=>el.textContent).join(' | ');};
      const clearSearch=async()=>{const inp=document.querySelector('.lib-head .search');inp.value='';inp.dispatchEvent(new Event('input',{bubbles:true}));
        for(let t=0;t<35&&document.querySelector('.results .res');t++)await new Promise(r=>setTimeout(r,100));};
      const pdfHit=await searchFor('entanglement');
      await clearSearch();
      const deepHit=await searchFor('Mandamus');
      await clearSearch();
      localStorage.removeItem('inkleaf.deepPins');
      const qBefore=await DI.buildDeepQueue();
      document.querySelector('[data-sync-doc="'+d1.id+'"] .card-more')?.click();
      await new Promise(r=>setTimeout(r,200));
      const pinBtn=[...document.querySelectorAll('.pop .mi')].find(b=>b.textContent.trim()==='Deep Index First');
      pinBtn?.click();await new Promise(r=>setTimeout(r,200));
      const pinnedNow=DI.isDocDeepPinned(d1.id);
      const qPinned=await DI.buildDeepQueue();
      document.querySelector('[data-sync-doc="'+d1.id+'"] .card-more')?.click();
      await new Promise(r=>setTimeout(r,200));
      const unpinBtn=[...document.querySelectorAll('.pop .mi')].find(b=>b.textContent.trim()==='Remove Deep Index Priority');
      unpinBtn?.click();await new Promise(r=>setTimeout(r,150));
      return {pdfHit,deepHit,hadPinMenu:!!pinBtn,hadUnpinMenu:!!unpinBtn,pinnedNow,unpinnedNow:!DI.isDocDeepPinned(d1.id),idxD1Before:qBefore.findIndex(x=>x.docId===d1.id),idxD2Before:qBefore.findIndex(x=>x.docId===d2.id),firstPinned:qPinned[0]?.docId,d1:d1.id,d2:d2.id};`);
    ok('Library search finds cached PDF OCR and Deep Index Study Packs', /PDF OCR/.test(deepLib.pdfHit) && /Deep Index/.test(deepLib.deepHit), deepLib);
    ok('Library doc menu pins/unpins Deep Index priority and puts pinned notebooks first in buildDeepQueue()',
      deepLib.hadPinMenu && deepLib.hadUnpinMenu && deepLib.pinnedNow && deepLib.unpinnedNow && deepLib.idxD1Before > deepLib.idxD2Before && deepLib.idxD2Before >= 0 && deepLib.firstPinned === deepLib.d1, deepLib);
    // Owner, 2026-12-08 ("build all"): study guide of a notebook (from its menu) and Topics of all notebooks.
    const sgRes = await c.ev(`const wait=async f=>{for(let t=0;t<40;t++){const r=await f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      localStorage.removeItem('inkleaf.deepSeen');
      document.querySelector('[data-sync-doc="${deepLib.d1}"] .card-more')?.click();
      await new Promise(r=>setTimeout(r,200));
      const sgBtn=[...document.querySelectorAll('.pop .mi')].find(b=>b.textContent.trim()==='Study guide');
      sgBtn?.click();
      await wait(()=>document.querySelector('dialog .sg'));
      const pages=[...document.querySelectorAll('dialog .sg-page')].map(e=>e.querySelector('.sg-page-head b')?.textContent);
      const sum=document.querySelector('dialog .sg-sum')?.textContent||'';
      const term=document.querySelector('dialog .sg-terms dt')?.textContent||'';
      const left=document.querySelector('dialog .sg-left')?.textContent||'';
      const acts=[...document.querySelectorAll('dialog .modal-foot .btn')].map(b=>b.textContent);
      [...document.querySelectorAll('dialog .modal-foot .btn')].find(b=>b.textContent==='Copy as text')?.click();
      const copied=await wait(async()=>(await navigator.clipboard.readText()).includes('Constitutional remedies')&&await navigator.clipboard.readText());
      document.querySelector('dialog .sg-open')?.click();
      const opened=await wait(()=>location.hash.includes('${deepLib.d1}')&&location.hash);
      location.hash='#/';await wait(()=>document.querySelector('[data-sync-doc="${deepLib.d1}"]'));
      const SG=await import('/js/studyguide.js');
      await SG.openTopics();
      await wait(()=>document.querySelector('dialog .tp-item'));
      const topics=[...document.querySelectorAll('dialog .tp-item .tp-name')].map(e=>e.textContent);
      const inp=document.querySelector('dialog .tp-search');inp.value='manda';inp.dispatchEvent(new Event('input'));
      await wait(()=>document.querySelectorAll('dialog .tp-item').length===1);
      const filtered=[...document.querySelectorAll('dialog .tp-item .tp-name')].map(e=>e.textContent);
      document.querySelector('dialog .tp-page')?.click();
      const opened2=await wait(()=>location.hash.includes('${deepLib.d1}')&&location.hash);
      location.hash='#/';await wait(()=>document.querySelector('.side-btn'));
      const U=await import('/js/util.js');U.bus.emit('synced');
      const sideTopics=await wait(()=>[...document.querySelectorAll('.side-btn')].some(b=>/Topics/.test(b.textContent)));
      return {hadMenu:!!sgBtn,pages,sum,term,left,acts,copied:!!copied,opened,topics,filtered,opened2,sideTopics:!!sideTopics};`);
    await until(() => c.ev(edGone), 4000);
    ok('a notebook\'s study guide lists its indexed pages (summary, key words with Hindi), says how many are not indexed, copies, and opens a page',
      sgRes.hadMenu && sgRes.pages.length === 1 && sgRes.pages[0] === 'Page 2' && /Constitutional remedies/.test(sgRes.sum) && /Mandamus/.test(sgRes.term) && /परमादेश/.test(sgRes.term)
      && /1 of 2 pages/.test(sgRes.left) && sgRes.acts.includes('Print / Save as PDF') && sgRes.copied && sgRes.opened === `#/d/${deepLib.d1}?p=2`, sgRes);
    ok('Topics lists topics and key words of all notebooks, narrows down by typing, opens the page, and shows in the sidebar',
      sgRes.topics.includes('Writ Jurisdiction') && sgRes.topics.includes('Mandamus') && JSON.stringify(sgRes.filtered) === '["Mandamus"]'
      && sgRes.opened2 === `#/d/${deepLib.d1}?p=2` && sgRes.sideTopics, sgRes);
    // vB26: the jobs at opening share one light list of the pages (db.pageList) instead of each reading every page whole.
    const pl = await c.ev(`${E.D}const {db}=D,r={};
      const d=await D.createDoc({title:'Page list'}),mk=n=>Array.from({length:n},()=>D.newPage(d.id,{w:d.w,h:d.h}));
      const P=mk(250);P[0].items=[{id:'x',t:'im',a:'pic1'},{id:'y',t:'nt',ph:[{a:'pic2'}]}];P[1].pdf={a:'pdf1',i:0};P[2].hw={v:1,pm:5,big:'text'};
      await db.putMany('pages',P);
      const key=l=>l.map(p=>[p.id,p.docId,p.modified,!!p.deleted,p.trashed||0,[...D.assetIdsOf([p])].sort().join()].join('|')).sort().join('\\n');
      const same=async()=>key(await db.pageList())===key(await db.all('pages'));
      r.same=await same();
      const of=async id=>(await db.pageList()).find(p=>p.id===id);
      const l2=await of(P[2].id);r.small=!('items' in l2)&&JSON.stringify(l2.hw)==='{"v":1,"pm":5}';
      const was=P[3].modified;await db.put('pages',{...P[3],modified:was+7});r.put=(await of(P[3].id)).modified===was+7;
      await db.putIf('pages',{...P[3],modified:was+8},was+7);r.putIf=(await of(P[3].id)).modified===was+8;
      await db.putIf('pages',{...P[3],modified:was+99},1);r.putIfNo=(await of(P[3].id)).modified===was+8;
      // saved by another Inkleaf tab: the list is read again, and a page saved while it is being read is right too
      const other=new BroadcastChannel('inkleaf-'+new URLSearchParams(location.search).get('profile').replace(/[^a-z0-9]/gi,'')+'-pages');
      const o=indexedDB.open('inkleaf-'+new URLSearchParams(location.search).get('profile').replace(/[^a-z0-9]/gi,''));await new Promise(q=>o.onsuccess=q);
      const t=o.result.transaction('pages','readwrite');t.objectStore('pages').put({...P[4],modified:was+50});await new Promise(q=>t.oncomplete=q);o.result.close();
      other.postMessage(1);await new Promise(q=>setTimeout(q,200));other.close();
      const going=db.pageList();const newest=mk(1)[0];await db.put('pages',{...P[5],modified:was+60});await db.put('pages',newest);await going;
      r.tab=(await of(P[4].id)).modified===was+50;r.during=(await of(P[5].id)).modified===was+60&&!!(await of(newest.id));r.same2=await same();
      // bin clean-up: a page 31 days in the bin goes, one restored by another device a moment ago stays
      const old=Date.now()-31*864e5;await db.putMany('pages',[{...P[6],trashed:old},{...P[7],trashed:old}]);
      const get=db.get;db.get=async(s,id)=>{const v=await get(s,id);if(s==='pages'&&id===P[7].id&&v){const w={...v};delete w.trashed;return w;}return v;};
      await D.purgeTrash(false);db.get=get;
      r.gone=(await db.get('pages',P[6].id)).deleted===true;r.kept=!(await db.get('pages',P[7].id)).deleted;
      await D.deleteDoc(await db.get('docs',d.id));return r;`);
    ok('the light page list always agrees with the saved pages (saves here, in another tab, and while it is read), and the bin clean-up looks at the page itself first', Object.values(pl).every(v => v === true) && Object.keys(pl).length === 10, pl);
    // vB27: "is this file here?" is answered without loading the files.
    const fh = await c.ev(`${E.D}const {db}=D,r={},now=Date.now(),big=n=>new ArrayBuffer(n);let gets=0;
      const g=IDBObjectStore.prototype.get;IDBObjectStore.prototype.get=function(k){if(this.name==='assets')gets++;return g.call(this,k);};
      try{
        const ids=['fh1','fh2','fh3','fh4','fh5'],ask=async()=>{gets=0;return [...await db.filesHere(ids)].sort().join()};
        await db.filesHere([]);
        // saved by another tab or an older version: looked at once, then never again
        const name=(await indexedDB.databases()).map(x=>x.name).find(n=>n==='inkleaf-'+new URLSearchParams(location.search).get('profile').replace(/[^a-z0-9]/gi,''));
        const o=indexedDB.open(name);await new Promise(q=>o.onsuccess=q);const t=o.result.transaction('assets','readwrite');
        t.objectStore('assets').put({id:'fh1',mime:'application/pdf',name:'a',data:big(3e6),modified:now});
        t.objectStore('assets').put({id:'fh2',mime:'application/pdf',name:'no file in it',modified:now});await new Promise(q=>t.oncomplete=q);o.result.close();
        r.first=await ask()==='fh1'&&gets===2;
        r.again=await ask()==='fh1'&&gets===1; // only the one without its file is looked at again
        await db.put('assets',{id:'fh3',mime:'image/png',name:'b',data:big(1000),modified:now});
        await db.putMany('assets',[{id:'fh4',deleted:true,modified:now}]);
        r.saved=await ask()==='fh1,fh3,fh4'&&gets===1;
        await db.put('assets',{id:'fh2',mime:'application/pdf',name:'now here',data:big(1000),modified:now});
        r.came=await ask()==='fh1,fh2,fh3,fh4'&&gets===0;
        await new Promise(q=>setTimeout(q,800));r.kept=(await db.getMeta('filesHere')).filter(x=>/^fh/.test(x)).sort().join()==='fh1,fh2,fh3,fh4';
      }finally{IDBObjectStore.prototype.get=g;}
      await db.putMany('assets',['fh1','fh2','fh3'].map(id=>({id,deleted:true,modified:now})));return r;`);
    ok('"is this PDF or picture here?" loads no file it has seen before, and a record without its file still counts as missing', ['first', 'again', 'saved', 'came', 'kept'].every(k => fh[k] === true), fh);
    // Multi-photo Web Share Target cache handoff (?shared=1).
    await c.ev(`const mk=()=>new Promise(r=>{const cv=document.createElement('canvas');cv.width=120;cv.height=160;cv.getContext('2d').fillRect(0,0,120,160);cv.toBlob(r,'image/jpeg');});
      const b=await mk();const cache=await caches.open('inkleaf-shared');
      await cache.put('shared_file_0',new Response(b,{headers:{'Content-Type':'image/jpeg'}}));
      await cache.put('shared_file_1',new Response(b,{headers:{'Content-Type':'image/jpeg'}}));
      await cache.put('shared_manifest',new Response(JSON.stringify([{key:'shared_file_0',name:'g1.jpg',type:'image/jpeg'},{key:'shared_file_1',name:'g2.jpg',type:'image/jpeg'}]),{headers:{'Content-Type':'application/json'}}));`);
    await c.go(`${WEB}/?profile=check${fresh()}&shared=1`);
    const sharedTabs = await until(() => c.ev(`return document.querySelectorAll('dialog .scan-tab').length`), 5000);
    const cacheLeft = await c.ev(`return await caches.has('inkleaf-shared')`);
    await c.ev(`document.querySelector('dialog .modal-head .ic')?.click()`);
    ok('multi-photo Share Target opens the A4 scan dialog with all shared images and cleans up cache', sharedTabs === 2 && !cacheLeft, { sharedTabs, cacheLeft });
    noErrors('the library top bar');
    await c.ev(clear);
  });
  if (want('writing')) await section('writing', async () => {
    c.errors.length = 0;
    await c.size(1194, 834); await c.dark(true);
    await c.go(`${WEB}/?profile=check${fresh()}`);
    noErrors('the library opens');
    const id = await c.ev(`${E.D}const d=await D.createDoc({title:'Check'});return d.id`);
    const open = async (q = '') => { await c.ev(`location.hash='#/d/${id}${q}'`); await until(() => c.ev(edReady)); await sleep(400); };
    const closed = async () => { await until(() => c.ev(edGone), 6000); await sleep(200); }; // the editor is gone once it has saved
    const reopen = async () => { await c.ev(noPops + `location.hash='#/'`); await closed(); await open(); };
    // The page's items; with want(items), as soon as they are what is expected (saving takes a moment).
    const items = async want => {
      const get = () => c.ev(`${E.D}return (await D.db.byDoc('${id}'))[0].items`);
      if (!want) { await sleep(700); return get(); }
      return (await until(async () => { const v = await get(); return want(v) && v; }, 4000)) || get();
    };
    const count = n => v => v.length === n;
    await open();
    noErrors('a notebook opens');
    const tool = t => c.ev(`[...document.querySelectorAll('.toolset .tool')].find(b=>b.title.startsWith(${JSON.stringify(t)})).click()`);
    const edBtn = t => c.ev(`[...document.querySelectorAll('button')].find(b=>b.title.startsWith(${JSON.stringify(t)})&&b.offsetParent).click()`);
    for (const want of ['Highlighter', 'Eraser', 'Select', 'Shapes', 'Text', 'Tape', 'Laser', 'Pen']) {
      await tool(want);
      const on = await c.ev(`return (document.querySelector('.toolset .tool.on')||{}).title||''`);
      ok(`tool ${want} activates`, on.startsWith(want), on);
    }
    await draw([[300, 300], [360, 270], [420, 320], [480, 280]], 'pen'); ok('the pen draws', (await items(count(1))).length === 1);
    await tool('Highlighter'); await draw([[300, 380], [600, 380]], 'pen'); ok('the highlighter draws', (await items(count(2))).length === 2);
    await tool('Shapes'); await draw([[300, 430], [450, 520]], 'pen'); ok('shapes draw', (await items(count(3))).length === 3);
    await tool('Tape'); await draw([[520, 430], [700, 430]], 'pen'); ok('tape draws', (await items(count(4))).length === 4);
    await tool('Eraser'); await draw([[380, 250], [380, 340]], 'pen'); ok('the eraser erases', (await items(count(3))).length === 3);
    await edBtn('Undo'); ok('undo', (await items(count(4))).length === 4);
    await edBtn('Redo'); ok('redo', (await items(count(3))).length === 3);
    await edBtn('Undo');
    noErrors('drawing');
    // Review 2026-12-03: Undo while a text box was open closed it (a change of its own) and wiped Redo.
    await sleep(500);
    await tool('Text'); await draw([[720, 620], [721, 620]]);
    const tbox = await until(() => c.ev(`return !!document.querySelector('.overlay textarea')`), 3000);
    const ur = tbox && await c.ev(`const ta=document.querySelector('.overlay textarea');ta.value='NOTE1';ta.dispatchEvent(new Event('input',{bubbles:true}));
      const btn=t=>[...document.querySelectorAll('button')].find(b=>b.title.startsWith(t)&&b.offsetParent);const wait=ms=>new Promise(r=>setTimeout(r,ms));
      btn('Undo').click();await wait(300);const afterUndo={redo:!btn('Redo').disabled,box:!!document.querySelector('.overlay textarea')};
      btn('Redo').click();await wait(300);return afterUndo`);
    const urItems = await items(v => v.some(i => i.t === 'tx' && i.s === 'NOTE1'));
    ok('Undo with a text box open: the typing is undone and Redo brings it back', !!tbox && ur && ur.redo && !ur.box && urItems.some(i => i.t === 'tx' && i.s === 'NOTE1'), { tbox, ur, items: urItems.map(i => i.t) });
    await edBtn('Undo'); await tool('Pen');
    // Review 2026-12-03: "Apple Pencil only" did not ignore a resting palm: it scrolled, and a second touch ended the stroke.
    await c.ev(`${E.D}const p=(await D.db.getMeta('prefs'))||{};p.applePencilOnly=true;await D.db.setMeta('prefs',p);`);
    await reopen();
    const nPen0 = (await items(() => true)).length;
    const palm = await c.ev(`const v=document.querySelector('.vp'),w=document.querySelector('.world'),before=w.style.transform;
      const P=(t,id,type,x,y)=>v.dispatchEvent(new PointerEvent(t,{pointerId:id,pointerType:type,pressure:.6,clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true}));
      const wait=ms=>new Promise(r=>setTimeout(r,ms));
      P('pointerdown',31,'pen',300,640);for(let i=1;i<=4;i++){P('pointermove',31,'pen',300+i*20,640);await wait(10);}
      P('pointerdown',32,'touch',800,700);for(let i=1;i<=5;i++){P('pointermove',32,'touch',800,700-i*30);await wait(10);}
      P('pointerdown',33,'touch',860,720);P('pointermove',33,'touch',860,650);
      for(let i=5;i<=8;i++){P('pointermove',31,'pen',300+i*20,640);await wait(10);}
      P('pointerup',31,'pen',460,640);P('pointerup',32,'touch',800,550);P('pointerup',33,'touch',860,650);await wait(600);
      return {moved:w.style.transform!==before}`);
    const nPen1 = (await items(v => v.length === nPen0 + 1)).length;
    ok('"Apple Pencil only": a resting palm neither scrolls nor ends the stroke', nPen1 === nPen0 + 1 && !palm.moved, { strokes: nPen1 - nPen0, palm });
    await c.ev(`${E.D}const p=(await D.db.getMeta('prefs'))||{};p.applePencilOnly=false;await D.db.setMeta('prefs',p);`);
    await reopen();
    // Review 2026-12-03: an item put back from the Bin into a folder that is itself in the Bin vanished; a copied page or
    // notebook kept the old page's handwriting-search data (it names the old strokes).
    const binx = await c.ev(`${E.D}const f=await D.createFolder('BINF');const d=await D.createDoc({title:'IN BINF',folderId:f.id});
      await D.trashDoc(await D.db.get('docs',d.id));await D.trashFolder(await D.db.get('folders',f.id));
      await D.restoreItem('docs',await D.db.get('docs',d.id));const r=await D.db.get('docs',d.id);
      const p=(await D.db.byDoc(d.id))[0];p.hw={v:1,r:[{ids:['old']}]};await D.db.put('pages',p);
      const cp=await D.duplicateDoc(r);const cpp=(await D.db.byDoc(cp.id))[0];return {folder:r.folderId,trashed:!!r.trashed,hw:!!cpp.hw}`);
    ok('put back from the Bin into a folder still in the Bin: it shows at the top level', binx.folder === null && !binx.trashed, binx);
    ok('a copied notebook does not keep the old handwriting-search data', !binx.hw, binx);
    await sleep(500); // (pen input just now would make the next touches count as a palm)
    await tool('Select'); await draw([[270, 240], [400, 235], [510, 240], [515, 300], [510, 345], [400, 350], [270, 345], [268, 300], [270, 242]]);
    ok('the lasso selects', await c.ev(`return !document.querySelector('.selbar').hidden`));
    await c.ev(`[...document.querySelectorAll('.selbar .ic')].find(x=>x.title==='Colour').click();await new Promise(r=>setTimeout(r,300));const s=document.querySelectorAll('.pop .sw');s[1].click();return s.length`);
    const recoloured = await items(v => v.some(i => i.t === 's' && i.c === '#e03131'));
    ok('selected writing changes colour', recoloured.some(i => i.t === 's' && i.c === '#e03131'), recoloured.map(i => i.t + i.c));
    noErrors('pop-ups');
    const n0 = (await items(() => true)).length; // the recolouring above is saved already
    await c.ev(`document.activeElement?.blur();window.focus();await navigator.clipboard.writeText('OLD TEXT')`);
    await c.ev(`[...document.querySelectorAll('.selbar .ic')].find(x=>x.title==='Copy').click()`); await sleep(500);
    await edBtn('Paste');
    let now = await items(v => v.length === n0 + 1);
    ok('copied writing is what gets pasted', now.length === n0 + 1 && !now.some(i => i.t === 'tx'), now.map(i => i.t));
    await c.ev(`await navigator.clipboard.writeText('NEW TEXT');const dt=new DataTransfer();dt.setData('text/plain','NEW TEXT');window.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt}))`);
    now = await items(v => v.some(i => i.s === 'NEW TEXT'));
    ok('text from another app pastes', now.some(i => i.s === 'NEW TEXT'));
    ok('everything has a place in the stack', now.every(i => i.z !== undefined));
    // 2026-12-17 (owner: Paste put in a photo copied days ago instead of the picture just copied from a search result)
    const n1 = now.length;
    await c.ev(`${E.D}await D.db.setMeta('clipT',Date.now()-2*864e5);const cb=navigator.clipboard;window.__cb={rt:cb.readText,r:cb.read};
      const no=async()=>{throw Object.assign(new Error('Read permission denied.'),{name:'NotAllowedError'})};cb.readText=no;cb.read=no;`);
    await edBtn('Paste'); await sleep(600);
    const stale = await items(() => true);
    const staleToast = await c.ev(`return [...document.querySelectorAll('.toast')].map(t=>t.textContent).join(' | ')`);
    await c.ev(`${E.D}await D.db.setMeta('clipT',Date.now());`);
    await edBtn('Paste');
    const freshP = await items(v => v.length > n1);
    await c.ev(`const cb=navigator.clipboard;cb.readText=window.__cb.rt;cb.read=window.__cb.r;`);
    ok('an Inkleaf copy from days ago is not pasted when the clipboard cannot be read; a fresh one is', stale.length === n1 && /could not read/.test(staleToast) && freshP.length > n1, { n1, stale: stale.length, fresh: freshP.length, staleToast });
    // Ctrl+Z / Ctrl+Y brought back (owner, 2026-12-17)
    const nU = freshP.length;
    await c.ev(`document.activeElement?.blur();window.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))`);
    const afterUndo = await items(v => v.length < nU);
    await c.ev(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'y',ctrlKey:true,bubbles:true,cancelable:true}))`);
    const afterRedo = await items(v => v.length === nU);
    ok('Ctrl+Z undoes and Ctrl+Y redoes', afterUndo.length < nU && afterRedo.length === nU, { nU, undo: afterUndo.length, redo: afterRedo.length });
    // Up / Down scroll the notebook (owner, 2026-12-31)
    const arrow = async (key, on = 'window') => {
      const top = `document.querySelector('.vp .pv,.vp .page')?.getBoundingClientRect().top`;
      const t0 = await c.ev(`return ${top}`);
      await c.ev(`${on}.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',bubbles:true,cancelable:true}))`);
      await sleep(700);
      return Math.round(await c.ev(`return ${top}`) - t0);
    };
    await arrow('ArrowUp'); await arrow('ArrowUp');
    const ar = { down: await arrow('ArrowDown'), up: await arrow('ArrowUp') };
    await c.ev(`const i=document.createElement('input');i.id='arrT';document.body.append(i);i.focus()`);
    ar.typing = await arrow('ArrowDown', `document.getElementById('arrT')`);
    await c.ev(`document.getElementById('arrT').remove()`);
    ok('the Up and Down keys scroll the notebook, and not while typing', ar.down < -40 && ar.up > 40 && ar.typing === 0, ar);
    // zoom buttons, bottom right (owner, 2026-12-17)
    const zb = await c.ev(`const z=document.querySelector('.zbtns');if(!z)return null;const pct=()=>parseInt(z.querySelector('.zb-pct').textContent);
      const r=z.getBoundingClientRect(),v=document.querySelector('.vp').getBoundingClientRect();
      const p0=pct();z.querySelector('[title="Zoom in"]').click();await new Promise(r=>setTimeout(r,400));const p1=pct();
      z.querySelector('[title="Zoom out"]').click();z.querySelector('[title="Zoom out"]').click();await new Promise(r=>setTimeout(r,400));const p2=pct();
      z.querySelector('.zb-pct').click();await new Promise(r=>setTimeout(r,400));
      return {p0,p1,p2,p3:pct(),right:v.right-r.right,bottom:v.bottom-r.bottom}`);
    ok('the - and + buttons in the bottom right zoom out and in, the percent fits the page again', !!zb && zb.p1 > zb.p0 && zb.p2 < zb.p1 && zb.p3 === 100 && zb.right >= 0 && zb.right < 60 && zb.bottom >= 0 && zb.bottom < 200, zb);
    await tool('Pen');
    const sw = () => c.ev(`return [...document.querySelectorAll('.opts button.sw')].map(b=>b.style.getPropertyValue('--c'))[2]`);
    await c.ev(`document.querySelectorAll('.opts button.sw')[2].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,300));document.querySelectorAll('.pop .sw')[14].click()`); await sleep(400);
    const chosen = await sw();
    const size = () => c.ev(`return [...document.querySelectorAll('.opts .sz')][1].title.split(' (')[0]`);
    for (let i = 0; i < 2; i++) { await c.ev(`[...document.querySelectorAll('.opts .sz')][1].click()`); await sleep(250); }
    await c.ev(`const r=document.querySelector('.mm-range');r.value=1.8;r.dispatchEvent(new Event('input'));r.dispatchEvent(new Event('change'))`); await sleep(300);
    await reopen();
    ok('an edited pen colour is kept', chosen === '#66d9e8' && await sw() === chosen, await sw());
    ok('an edited pen size is kept', await size() === '1.8 mm', await size());
    ok('tip-size dots show on a dark tool bar', await c.ev(`return [...document.querySelectorAll('.opts .sz .dot')].every(d=>getComputedStyle(d).boxShadow!=='none')`));
    await c.dark(false);
    await c.ev(`document.querySelectorAll('.opts button.sw')[3].dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))`); await sleep(600);
    await c.ev(`document.querySelectorAll('.opts button.sw')[3].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`); await sleep(200);
    ok('a long press opens one pop-up', await pops() === 1, await pops());
    await c.ev(noPops);
    const touch = async s => { await c.ev(pointer(0, 'touch') + s); };
    const tp = (t, pid, type, x, y) => `v.dispatchEvent(new PointerEvent('${t}',{pointerId:${pid},pointerType:'${type}',clientX:${x},clientY:${y},bubbles:true,cancelable:true,pressure:.5,button:0,buttons:${t === 'pointerup' ? 0 : 1}}));`;
    await touch(tp('pointerdown', 71, 'pen', 500, 600) + tp('pointermove', 71, 'pen', 520, 610) + tp('pointerup', 71, 'pen', 540, 620) + tp('pointerdown', 72, 'touch', 700, 700)); await sleep(800);
    ok('a resting palm opens no menu', await pops() === 0); await touch(tp('pointerup', 72, 'touch', 700, 700) + noPops); await sleep(600);
    await touch(tp('pointerdown', 73, 'touch', 400, 600) + tp('pointerdown', 74, 'touch', 700, 600)); await sleep(800);
    ok('two fingers held open no menu', await pops() === 0); await touch(tp('pointerup', 73, 'touch', 400, 600) + tp('pointerup', 74, 'touch', 700, 600) + noPops); await sleep(900);
    await touch(tp('pointerdown', 75, 'touch', 600, 650)); await sleep(800);
    ok('one finger held opens the menu', await pops() === 1); await touch(tp('pointerup', 75, 'touch', 600, 650) + noPops);
    await sleep(600); await touch(tp('pointerdown', 76, 'pen', 600, 650)); await sleep(800);
    ok('the Apple Pencil held still opens the menu', await pops() === 1); await touch(tp('pointerup', 76, 'pen', 600, 650) + noPops); await sleep(600);
    await touch(`v.dispatchEvent(new PointerEvent('pointerdown',{pointerId:77,pointerType:'pen',clientX:600,clientY:650,bubbles:true,cancelable:true,pressure:.5,button:5,buttons:32}));`); await sleep(800);
    ok('the pen eraser held still opens no menu', await pops() === 0); await touch(tp('pointerup', 77, 'pen', 600, 650) + noPops);
    const live = w => c.ev(`const u=await import('/js/util.js');u.bus.emit('live-message',{live:true,type:'perm',docId:'${id}',canWrite:${w}});await new Promise(r=>setTimeout(r,200));return document.querySelector('.ro')!==null`);
    ok('sharing as view-only leaves the owner writing', await live(false) === false); await live(true);
    noErrors('gestures');
    // Spell check (v101): the SCOWL word list knows real words, catches mistakes, and pages are checked when they are
    // opened, not only after writing on them.
    const sp = await c.ev(`const S=await import('/js/spellcheck.js');await S.loadDictionary();
      const good="The organisation's colour stopped bigger India's don't ministers' well-known socio-economic Lok Sabha Ashoka Nehru judiciary habeas corpus UPSC 21st e.g. “quoted”".split(' ');
      const bad='recieve goverment untill presure parliment'.split(' ');
      return {fp:good.filter(w=>S.checkWord(w).misspelled),fn:bad.filter(w=>!S.checkWord(w).misspelled),sug:S.checkWord('parliment').suggestions[0],cap:S.checkWord('Goverment').suggestions[0]}`);
    ok('spell check knows real words (British spellings, word forms, names, Indian and legal terms)', sp.fp.length === 0, sp.fp);
    ok('spell check catches mistakes and suggests the right word, in the same case', !sp.fn.length && sp.sug === 'parliament' && sp.cap === 'Government', sp);
    const spDoc = await c.ev(`${E.D}const d=await D.createDoc({title:'Spell'});const p=(await D.db.byDoc(d.id))[0];p.items=[{id:'tx1',t:'tx',x:80,y:80,w:300,s:'The goverment of India',fs:16,c:'#000',z:1,m:Date.now()}];await D.db.put('pages',p);return d.id`);
    await c.ev(noPops + `location.hash='#/d/${spDoc}'`);
    const marks = await until(() => c.ev(`return document.querySelectorAll('.spell-mark').length`), 5000);
    ok('a page is checked when the notebook opens', marks === 1, marks);
    // A finger tap on the mark (press on the mark, the rest goes to the page as in the app)
    const tapMark = type => c.ev(`const m=document.querySelector('.spell-mark'),v=document.querySelector('.vp'),r=m.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      const o=t=>({pointerId:9,pointerType:'${type}',pressure:.6,clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      m.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown')));await new Promise(r=>setTimeout(r,60));v.dispatchEvent(new PointerEvent('pointerup',o('pointerup')));await new Promise(r=>setTimeout(r,300));`);
    await tapMark('touch');
    const sugBtn = await c.ev(`return [...document.querySelectorAll('.spell-sug-word')].map(s=>s.textContent).join(',')`);
    ok('tapping the mark shows the suggestion', sugBtn.split(',')[0] === 'government', sugBtn);
    // Review 2026-12-03: choosing it changes the box at once on screen (the old word stayed drawn), and the Pencil
    // writes on an underlined word (the mark took the press).
    const fix = await c.ev(`const R=await import('/js/render.js');[...document.querySelectorAll('.spell-sug-btn')][0].click();await new Promise(r=>setTimeout(r,700));${E.D}
      const it=(await D.db.byDoc('${spDoc}'))[0].items.find(i=>i.t==='tx');return {s:it&&it.s,lines:it?R.textLines(it).join('|'):''}`);
    ok('choosing a suggestion fixes the typed box and draws the new word at once', fix.s === 'The government of India' && fix.lines.includes('government'), fix);
    await c.ev(`${E.D}const p=(await D.db.byDoc('${spDoc}'))[0];p.items=[{id:'tx2',t:'tx',x:80,y:80,w:300,s:'The goverment of India',fs:16,c:'#000',z:1,m:Date.now()}];p.modified=Date.now();await D.db.put('pages',p);`);
    await c.ev(noPops + `location.hash='#/'`); await until(() => c.ev(edGone), 6000);
    await c.ev(noPops + `location.hash='#/d/${spDoc}'`);
    await until(() => c.ev(`return document.querySelectorAll('.spell-mark').length`), 5000);
    await tool('Pen');
    await c.ev(`const m=document.querySelector('.spell-mark'),v=document.querySelector('.vp'),r=m.getBoundingClientRect(),x=r.left+4,y=r.top+r.height/2;
      const o=(t,dx)=>({pointerId:11,pointerType:'pen',pressure:.6,clientX:x+dx,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      m.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',0)));for(let i=1;i<=8;i++){v.dispatchEvent(new PointerEvent('pointermove',o('pointermove',i*8)));await new Promise(r=>setTimeout(r,10));}
      v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',64)));await new Promise(r=>setTimeout(r,900));`);
    const penOnMark = await until(async () => (await c.ev(`${E.D}return (await D.db.byDoc('${spDoc}'))[0].items.filter(i=>i.t==='s').length`)) || 0, 4000);
    ok('the Pencil writes over an underlined word', penOnMark === 1, penOnMark);
    // vB18 (owner: "tap and hold on any text or handwritten, it should select that text ... with 2 pins ... copy,
    // translate"): holding still selects the word, sliding on selects more, the bar copies the words
    const ts = await c.ev(`const R=await import('/js/render.js');${E.D}const pg=(await D.db.byDoc('${spDoc}'))[0];const it=pg.items.find(i=>i.t==='tx');
      const wb=R.textWordBoxes(it),pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/pg.w;
      const at=w=>[pr.left+(w.x0+w.w/2)*k,pr.top+(w.y0+w.h/2)*k],v=document.querySelector('.vp'),[x,y]=at(wb[0]),[x2,y2]=at(wb[wb.length-1]);
      const o=(t,X,Y)=>({pointerId:12,pointerType:'pen',pressure:.5,clientX:X,clientY:Y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',x,y)));
      for(let i=0;i<30&&!document.querySelector('.tsel-run');i++)await new Promise(r=>setTimeout(r,100));
      const first=document.querySelectorAll('.tsel-run').length;
      for(let i=1;i<=6;i++){v.dispatchEvent(new PointerEvent('pointermove',o('pointermove',x+(x2-x)*i/6,y+(y2-y)*i/6)));await new Promise(r=>setTimeout(r,20));}
      v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',x2,y2)));await new Promise(r=>setTimeout(r,200));
      const bar=document.querySelector('.tsel-bar'),labels=bar&&!bar.hidden?[...bar.querySelectorAll('button')].map(b=>b.textContent.trim()):[];
      const pins=[...document.querySelectorAll('.tsel-pin')].filter(p=>!p.hidden).length;
      await navigator.clipboard.writeText('');[...bar.querySelectorAll('button')].find(b=>b.textContent.trim()==='Copy')?.click();await new Promise(r=>setTimeout(r,300));
      const now=(await D.db.byDoc('${spDoc}'))[0].items.filter(i=>i.t==='s').length;
      return {first,labels,pins,clip:await navigator.clipboard.readText(),gone:!document.querySelector('.tsel-run'),added:now-pg.items.filter(i=>i.t==='s').length}`);
    ok('holding on a word selects it with 2 pins, sliding selects more, Copy copies the words (no dot left)', ts.first === 1 && ts.pins === 2 && ts.labels.includes('Translate') && !ts.labels.includes('Highlight') && ts.clip === 'The goverment of India' && ts.gone && ts.added === 0, ts);
    // vB20 (owner: "cant we open translate, meaning, search in the same box?"; Hindi by default): the answers open
    // under the buttons, in the same box (pretend answers from Google Translate, the dictionary and Wikipedia)
    const ib = await c.ev(`const R=await import('/js/render.js');${E.D}const pg=(await D.db.byDoc('${spDoc}'))[0];const it=pg.items.find(i=>i.t==='tx');
      const wb=R.textWordBoxes(it),pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/pg.w;
      const w=wb[wb.length-1],x=pr.left+(w.x0+w.w/2)*k,y=pr.top+(w.y0+w.h/2)*k,v=document.querySelector('.vp');
      const o=t=>({pointerId:13,pointerType:'pen',pressure:.5,clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const real=window.fetch,asked=[];
      const reply=o2=>new Response(JSON.stringify(o2),{status:200,headers:{'Content-Type':'application/json'}});
      window.fetch=async(u,op)=>{u=String(u);if(/translate\\.googleapis|dictionaryapi|wikipedia\\.org/.test(u))asked.push(u.replace(/\\?.*/,'')+(u.match(/tl=[^&]+/)||[''])[0]);
        if(/translate\\.googleapis/.test(u))return reply([[['भारत','India']],null,'en']);
        if(/dictionaryapi/.test(u))return reply([{word:'india',phonetic:'/ˈɪndiə/',phonetics:[],meanings:[{partOfSpeech:'noun',definitions:[{definition:'A country in South Asia.',example:'India is large.'}]}]}]);
        if(/list=search/.test(u))return reply({query:{search:[{title:'India'}]}});
        if(/page\\/summary/.test(u))return reply({title:'India',extract:'India is a country in South Asia.',content_urls:{desktop:{page:'https://en.wikipedia.org/wiki/India'}}});
        return real(u,op);};
      const wait=async f=>{for(let i=0;i<40;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      try{
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown')));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup')));await new Promise(r=>setTimeout(r,200));
        const tap=l=>[...document.querySelectorAll('.tsel-btns .btn')].find(b=>b.textContent.trim()===l).click();
        tap('Translate');const tr=await wait(()=>{const b=document.querySelector('.tsel-big');return b&&b.textContent});
        const lang=document.querySelector('.tsel-lang')?.value;
        tap('Meaning');const mean=await wait(()=>{const s=document.querySelector('.tsel-sense');return s&&s.textContent});
        tap('Search');const wk=await wait(()=>{const t=document.querySelector('.tsel-title');return t&&document.querySelector('.tsel-ans').textContent});
        const sameBox=!!document.querySelector('.tsel-bar .tsel-ans:not([hidden])')&&!!document.querySelector('.tsel-run');
        return {tr,lang,mean,wk,sameBox,asked};
      }finally{window.fetch=real;document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));}`);
    ok('Translate (Hindi), Meaning and Search answer inside the same box, the words staying selected', ib.tr === 'भारत' && ib.lang === 'hi' && /South Asia/.test(ib.mean) && /India is a country/.test(ib.wk) && ib.sameBox && ib.asked.some(u => /tl=hi/.test(u)), ib);
    const tw = await c.ev(`const T=await import('/js/textsel.js');
      const g={kind:'pdf',words:[{t:'inter-',x:10,y:10,w:30,h:10,run:1},{t:'national',x:10,y:24,w:40,h:10,run:2},{t:'law',x:55,y:24,w:15,h:10,run:2}]};
      return {txt:T.selText(g,0,2),runs:T.lineRuns(g.words,0,2).length,at:T.wordAt([g],60,28,2)?.i,near:T.nearestWord(g,200,29)}`);
    ok('selected PDF words join up across a hyphen at a line end, line by line', tw.txt === 'international law' && tw.runs === 2 && tw.at === 2 && tw.near === 2, tw);
    // vB21 (owner: show what the app understood for handwritten text, Google Search in the box, and Copy image for Wikipedia)
    const hwDoc = await c.ev(`${E.D}const d=await D.createDoc({title:'HWTest'});const p=(await D.db.byDoc(d.id))[0];const now=Date.now();
      p.modified=now;p.items=[
        {id:'s1',t:'s',tool:'pen',c:'#000',w:3,p:[80,120,.5,180,120,.5],z:1,m:now},
        {id:'s2',t:'s',tool:'pen',c:'#000',w:3,p:[195,120,.5,255,120,.5],z:2,m:now}
      ];
      p.hw={v:2,pm:now,r:[{t:'Mudumalai Tiger',ids:['s1','s2'],w:[{t:'Mudumalai',ids:['s1']},{t:'Tiger',ids:['s2']}]}]};
      await D.db.put('pages',p);return d.id`);
    await c.ev(noPops + `location.hash='#/d/${hwDoc}'`);
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    const hwRes = await c.ev(`${E.D}const pg=(await D.db.byDoc('${hwDoc}'))[0];
      const pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/pg.w;
      const x=pr.left+130*k,y=pr.top+120*k,v=document.querySelector('.vp');
      const o=t=>({pointerId:14,pointerType:'pen',pressure:.5,clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey'),realWrite=navigator.clipboard.write;
      const cv=document.createElement('canvas');cv.width=4;cv.height=4;cv.getContext('2d').fillRect(0,0,4,4);
      const pngBlob=await new Promise(r=>cv.toBlob(r,'image/png'));
      const reply=(o2)=>new Response(JSON.stringify(o2),{status:200,headers:{'Content-Type':'application/json'}});
      let wroteImg=false,sawTools=false,noGround=false;
      localStorage.setItem('inkleaf.geminiKey','test-key-vB21');localStorage.removeItem('inkleaf.groundOff');
      navigator.clipboard.write=async items=>{wroteImg=Array.isArray(items)&&items.some(it=>it.types&&it.types.includes('image/png'));return realWrite.call(navigator.clipboard,items);};
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){
          const body=JSON.parse(op?.body||'{}');
          const tools=Array.isArray(body.tools)&&body.tools.some(x=>x.google_search);
          if(noGround&&tools)return new Response(JSON.stringify({error:{code:429,message:'You exceeded your current quota'}}),{status:429,headers:{'Content-Type':'application/json'}});
          if(noGround)return reply({candidates:[{content:{parts:[{text:'Plain answer: a tiger reserve in Tamil Nadu.'}]}}]});
          sawTools=tools;
          return reply({candidates:[{content:{parts:[{text:'Mudumalai Tiger Reserve is a protected reserve in Tamil Nadu.'}]},groundingMetadata:{groundingChunks:[{web:{uri:'https://en.wikipedia.org/wiki/Mudumalai_National_Park',title:'Mudumalai National Park'}}]}}]});
        }
        if(/translate\\.googleapis/.test(u))return reply([[['मुदुमलाई टाइगर','Mudumalai Tiger']],null,'en']);
        if(/list=search/.test(u))return reply({query:{search:[{title:'Mudumalai National Park'}]}});
        if(/page\\/summary/.test(u))return reply({title:'Mudumalai National Park',extract:'Protected tiger reserve in Tamil Nadu.',thumbnail:{source:'https://thumb.wikimedia.org/test-mtr.png'},content_urls:{desktop:{page:'https://en.wikipedia.org/wiki/Mudumalai_National_Park'}}});
        if(/thumb\\.wikimedia\\.org\\/test-mtr\\.png/.test(u))return new Response(pngBlob,{status:200,headers:{'Content-Type':'image/png'}});
        return realFetch(u,op);
      };
      const wait=async f=>{for(let i=0;i<40;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      try{
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown')));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup')));await new Promise(r=>setTimeout(r,200));
        const hw1=document.querySelector('.tsel-hw:not([hidden]) .tsel-hw-txt')?.textContent||'';
        const tap=l=>[...document.querySelectorAll('.tsel-btns .btn')].find(b=>b.textContent.trim()===l)?.click();
        tap('Select all');await new Promise(r=>setTimeout(r,150));
        const hw2=document.querySelector('.tsel-hw:not([hidden]) .tsel-hw-txt')?.textContent||'';
        tap('Translate');const tr=await wait(()=>document.querySelector('.tsel-big')?.textContent);
        const hwInTr=document.querySelector('.tsel-hw:not([hidden]) .tsel-hw-txt')?.textContent||'';
        tap('Search');const gAns=await wait(()=>document.querySelector('.tsel-src')?.href?document.querySelector('.tsel-ans-body .tsel-text')?.textContent:'');
        const srcHref=document.querySelector('.tsel-src')?.getAttribute('href')||'';
        [...document.querySelectorAll('.tsel-tab')].find(b=>b.textContent.trim()==='Wikipedia')?.click();
        const copyImgBtn=await wait(()=>[...document.querySelectorAll('.tsel-ans-foot .btn')].find(b=>b.textContent.trim()==='Copy image'));
        copyImgBtn?.click();await wait(()=>wroteImg);
        // 2026-12-17: the search picture goes straight onto the page
        const ims0=(await D.db.byDoc('${hwDoc}'))[0].items.filter(i=>i.t==='im').length;
        [...document.querySelectorAll('.tsel-ans-foot .btn')].find(b=>b.textContent.trim()==='Add picture to page')?.click();
        let ims1=ims0;for(let i=0;i<40&&ims1===ims0;i++){await new Promise(r=>setTimeout(r,150));document.querySelector('dialog .btn.primary')?.click();ims1=(await D.db.byDoc('${hwDoc}'))[0].items.filter(i=>i.t==='im').length;}
        // 2026-12-17: Google refuses live search on the key: Gemini answers without it and the box says so
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await new Promise(r=>setTimeout(r,200));
        noGround=true;
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown')));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup')));await new Promise(r=>setTimeout(r,200));
        tap('Search');const plain=await wait(()=>{const t=document.querySelector('.tsel-ans-body .tsel-text')?.textContent||'';return /Plain answer/.test(t)?t:'';});
        const plainNote=document.querySelector('.tsel-ans-body .tsel-note')?.textContent||'';
        return {hw1,hw2,tr,hwInTr,gAns,srcHref,sawTools,hasCopyImg:!!copyImgBtn,wroteImg,ims0,ims1,plain,plainNote,groundOff:!!localStorage.getItem('inkleaf.groundOff')};
      }finally{
        window.fetch=realFetch;navigator.clipboard.write=realWrite;localStorage.removeItem('inkleaf.groundOff');
        if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      }`);
    ok('handwritten text shows what the app understood in blue highlight and Translate, Search shows Google + Wikipedia Copy image',
      hwRes.hw1 === 'Mudumalai' && hwRes.hw2 === 'Mudumalai Tiger' && hwRes.hwInTr === 'Mudumalai Tiger'
      && hwRes.tr === 'मुदुमलाई टाइगर' && hwRes.sawTools && /Tamil Nadu/.test(hwRes.gAns)
      && hwRes.srcHref === 'https://en.wikipedia.org/wiki/Mudumalai_National_Park'
      && hwRes.hasCopyImg && hwRes.wroteImg, hwRes);
    ok('"Add picture to page" puts the search picture on the page', hwRes.ims1 === hwRes.ims0 + 1, hwRes);
    ok('when Google refuses live search, Gemini still answers and the box says why (no "needs AI setup")', !!hwRes.plain && /free AI key/.test(hwRes.plainNote) && hwRes.groundOff, hwRes);
    await tool('Pen'); // the added picture left the Select tool on (as Paste does); the checks below write with the pen
    // vB21 (owner: "this should also able to select text from photos in pdf"): holding on a pasted photo or a photo/scan
    // inside a PDF reads its lines once via OCR, highlights words in blue, copies them, and caches locally.
    const imDoc = await c.ev(`${E.D}const U=await import('/js/util.js');await U.loadScript('/vendor/pdf-lib.min.js');
      const d=await D.createDoc({title:'PhotoOCR'});const p=(await D.db.byDoc(d.id))[0];const now=Date.now();
      const cv=document.createElement('canvas');cv.width=300;cv.height=120;const g=cv.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,300,120);g.fillStyle='#111';g.font='24px sans-serif';g.fillText('Photosynthesis converts light',15,40);
      const buf=await (await new Promise(r=>cv.toBlob(r,'image/png'))).arrayBuffer();
      const aid='im_ocr_1';await D.db.put('assets',{id:aid,mime:'image/png',name:'p.png',data:buf,modified:now});
      await D.db.put('assets',{id:'im_ocr_2',mime:'image/png',name:'p2.png',data:buf.slice(0),modified:now});
      p.modified=now;p.items=[{id:'im1',t:'im',a:aid,x:60,y:100,w:300,h:120,z:1,m:now},{id:'im2',t:'im',a:'im_ocr_2',x:60,y:420,w:300,h:120,z:2,m:now}];
      await D.db.put('pages',p);
      // Also make a 1-page image-only PDF (zero embedded text layer) to verify selecting text from a photo inside a PDF.
      const pd=await window.PDFLib.PDFDocument.create();const pg=pd.addPage([595,842]);const emb=await pd.embedPng(buf);
      pg.drawImage(emb,{x:50,y:600,width:300,height:120});
      const pdfBytes=await pd.save();const paid='pdf_ocr_1';
      await D.db.put('assets',{id:paid,mime:'application/pdf',name:'scan.pdf',data:pdfBytes.buffer,modified:now});
      const d2=await D.createDoc({title:'ScanPDF'});const p2=(await D.db.byDoc(d2.id))[0];
      p2.w=595;p2.h=842;p2.pdf={a:paid,i:0};p2.paper='white';p2.template='blank';p2.modified=now;
      await D.db.put('pages',p2);return {imDoc:d.id,scanDoc:d2.id}`);
    await c.ev(noPops + `location.hash='#/d/${imDoc.imDoc}'`);
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    const imRes = await c.ev(`${E.D}const pg=(await D.db.byDoc('${imDoc.imDoc}'))[0];
      const pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/pg.w;
      const x=pr.left+(60+300*0.18)*k,y=pr.top+(100+120*0.22)*k,v=document.querySelector('.vp');
      const o=(t,X,Y)=>({pointerId:15,pointerType:'pen',pressure:.5,clientX:X,clientY:Y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey');
      const reply=o2=>new Response(JSON.stringify(o2),{status:200,headers:{'Content-Type':'application/json'}});
      let ocrCalls=0;
      localStorage.setItem('inkleaf.geminiKey','test-key-imocr');
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){
          ocrCalls++;
          return reply({candidates:[{content:{parts:[{text:JSON.stringify([{t:'Photosynthesis converts light',b:[100,50,350,900]}])}]}}]});
        }
        return realFetch(u,op);
      };
      const wait=async f=>{for(let i=0;i<40;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      try{
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',x,y)));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',x,y)));await new Promise(r=>setTimeout(r,200));
        const tap=l=>[...document.querySelectorAll('.tsel-btns .btn')].find(b=>b.textContent.trim()===l)?.click();
        tap('Select all');await new Promise(r=>setTimeout(r,120));
        await navigator.clipboard.writeText('');tap('Copy');await wait(async()=>{const t=await navigator.clipboard.readText();return t==='Photosynthesis converts light'?t:null;});
        const firstClip=await navigator.clipboard.readText();
        // Second hold on the same photo must reuse the cached OCR with zero new AI calls.
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',x,y)));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',x,y)));await new Promise(r=>setTimeout(r,150));
        const hasSecond=!!document.querySelector('.tsel-run');
        return {ocrCalls,firstClip,hasSecond};
      }finally{
        window.fetch=realFetch;
        if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      }`);
    await c.ev(noPops + `location.hash='#/d/${imDoc.scanDoc}'`);
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    const pdfImRes = await c.ev(`const pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/595;
      const x=pr.left+(595*0.18)*k,y=pr.top+(842*0.20)*k,v=document.querySelector('.vp');
      const o=(t,X,Y)=>({pointerId:16,pointerType:'pen',pressure:.5,clientX:X,clientY:Y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey');
      const reply=o2=>new Response(JSON.stringify(o2),{status:200,headers:{'Content-Type':'application/json'}});
      let pdfOcrCalls=0;
      localStorage.setItem('inkleaf.geminiKey','test-key-pdfocr');
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){
          pdfOcrCalls++;
          return reply({candidates:[{content:{parts:[{text:JSON.stringify([{t:'Photosynthesis converts light',b:[100,50,350,900]}])}]}}]});
        }
        return realFetch(u,op);
      };
      const wait=async f=>{for(let i=0;i<40;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      try{
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',x,y)));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',x,y)));await new Promise(r=>setTimeout(r,200));
        return {pdfOcrCalls,pdfPhotoHit:!!document.querySelector('.tsel-run')};
      }finally{
        window.fetch=realFetch;
        if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      }`);
    ok('holding on a pasted photo or PDF photo selects words in blue, copies them, and caches OCR for instant reuse', imRes.ocrCalls === 1 && imRes.firstClip === 'Photosynthesis converts light' && imRes.hasSecond && pdfImRes.pdfOcrCalls === 1 && pdfImRes.pdfPhotoHit, { imRes, pdfImRes });
    // 2026-12-17 (owner: "sometimes tap and hold does not work", every device): reading a photo took long (Gemini's top
    // model sometimes never answered) and the hold menu waited for it. Now the menu opens at once, the words come later.
    // closed first (2026-12-31): the hold sometimes landed on the notebook before, just as it was closing (failed about every second run)
    await c.ev(noPops + `location.hash='#/'`);
    await until(() => c.ev(`return !document.querySelector('.vp')`), 6000);
    await c.ev(`location.hash='#/d/${imDoc.imDoc}'`);
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    const slowHold = await c.ev(`${E.D}const pg=(await D.db.byDoc('${imDoc.imDoc}'))[0];
      const pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/pg.w;
      const x=pr.left+(60+300*0.18)*k,y=pr.top+(420+120*0.22)*k,v=document.querySelector('.vp');
      const o=t=>({pointerId:16,pointerType:'pen',pressure:.5,clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey');
      localStorage.setItem('inkleaf.geminiKey','test-key-slow');
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){await new Promise(r=>setTimeout(r,3000));
          return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify([{t:'Photosynthesis converts light',b:[100,50,350,900]}])}]}}]}),{status:200,headers:{'Content-Type':'application/json'}});}
        return realFetch(u,op);};
      const wait=async(f,n=40)=>{for(let i=0;i<n;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      document.querySelectorAll('.toast').forEach(t=>t.remove());
      try{
        const t0=performance.now();
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown')));
        const menu=await wait(()=>document.querySelector('.pop'),45);const ms=Math.round(performance.now()-t0);
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup')));
        const sel=!!document.querySelector('.tsel-run');
        const ready=await wait(()=>[...document.querySelectorAll('.toast')].some(t=>/hold again to select/.test(t.textContent)),60);
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));document.querySelector('.pop')?.remove();
        return {menu:!!menu,ms,sel,ready:!!ready};
      }finally{window.fetch=realFetch;if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);}`);
    ok('holding opens the menu within about 3 seconds even while a photo is still being read; then it says the words are ready', slowHold.menu && slowHold.ms < 3800 && !slowHold.sel && slowHold.ready, slowHold);
    await c.ev(noPops + `location.hash='#/d/${imDoc.scanDoc}'`); // back to the scanned PDF, which the checks below hold on
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    // 2026-12-17 (owner: search stayed on "Looking it up..."): a Gemini model that gives no answer is left after a time limit
    const slowAi = await c.ev(`const L=await import('/js/lookup.js');const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey');
      localStorage.setItem('inkleaf.geminiKey','test-key-hang');window.__geminiWait=400;const asked=[];
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){const m=u.match(/models\\/([^:]+):/)[1];asked.push(m);
          if(m==='gemini-4-hydrogen')return new Promise((res,rej)=>op.signal.addEventListener('abort',()=>rej(new DOMException('stop','AbortError'))));
          return new Response(JSON.stringify({candidates:[{content:{parts:[{text:'A quick answer.'}]}}]}),{status:200,headers:{'Content-Type':'application/json'}});}
        return realFetch(u,op);};
      try{const t0=performance.now();const a=await L.askAi('meaning','habeas corpus');const ms=Math.round(performance.now()-t0);
        localStorage.setItem('inkleaf.groundOff',String(Date.now()));asked.length=0;const s2=await L.webSearch('habeas corpus');
        return {a,ms,search:s2.text,firstSearchModel:asked[0]};}
      finally{window.fetch=realFetch;delete window.__geminiWait;localStorage.removeItem('inkleaf.groundOff');if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);}`);
    ok('a Gemini model that does not answer is left after the time limit; search without Google goes straight to a fast Lite model', slowAi.a === 'A quick answer.' && slowAi.ms < 3000 && slowAi.search === 'A quick answer.' && /lite/.test(slowAi.firstSearchModel || ''), slowAi);
    // vB22: Ask AI on selected text + Ask AI about a page + AI usage counter
    const askRes = await c.ev(`${E.D}const H=await import('/js/hwsearch.js');
      const pg=(await D.db.byDoc('${imDoc.imDoc}'))[0];
      const pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/595;
      const x=pr.left+(595*0.18)*k,y=pr.top+(842*0.20)*k,v=document.querySelector('.vp');
      const o=(t,X,Y)=>({pointerId:17,pointerType:'pen',pressure:.5,clientX:X,clientY:Y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey');
      const beforeCalls=H.getHwUsage().calls||0;
      localStorage.setItem('inkleaf.geminiKey','test-key-vB22');
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){
          return new Response(JSON.stringify({candidates:[{content:{parts:[{text:'Mock AI study answer'}]}}]}),{status:200,headers:{'Content-Type':'application/json'}});
        }
        return realFetch(u,op);
      };
      const wait=async f=>{for(let i=0;i<30;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      try{
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',x,y)));await wait(()=>document.querySelector('.tsel-run'));
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',x,y)));
        const askBtn=await wait(()=>[...document.querySelectorAll('.tsel-btns .btn')].find(b=>b.textContent.trim()==='Ask AI'));
        askBtn?.click();
        await wait(()=>document.querySelector('.tsel-ask-out .tsel-text'));
        const selAns=document.querySelector('.tsel-ask-out .tsel-text')?.textContent||'';
        const hasChips=document.querySelectorAll('.tsel-ask-chips .btn').length>=4;
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        [...document.querySelectorAll('.bar button')].find(b=>/More/.test(b.title))?.click();
        await wait(()=>[...document.querySelectorAll('.menu .mi')].find(m=>/Ask AI/.test(m.textContent)));
        const menuQuick=document.querySelectorAll('.menu .menu-quick .menu-q').length;
        const menuHds=document.querySelectorAll('.menu .menu-hd').length;
        const menuW=document.querySelector('.menu')?.getBoundingClientRect().width||0;
        [...document.querySelectorAll('.menu .mi')].find(m=>/Ask AI/.test(m.textContent))?.click();
        await wait(()=>document.querySelector('.ask-page-ans')&&!/Thinking/.test(document.querySelector('.ask-page-ans').textContent));
        const pageAns=document.querySelector('.ask-page-ans')?.textContent||'';
        document.querySelector('dialog .modal-x, dialog button')?.click();
        return {selAns,hasChips,menuQuick,menuHds,menuW,pageAns,afterCalls:H.getHwUsage().calls||0,beforeCalls};
      }finally{
        window.fetch=realFetch;
        if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);
        document.querySelectorAll('dialog').forEach(d=>d.remove());
      }`);
    ok('Ask AI works for selected text and whole pages and updates the AI usage meter', askRes.hasChips && askRes.menuQuick === 3 && askRes.menuHds >= 4 && askRes.menuW > 0 && askRes.menuW <= 310 && askRes.selAns === 'Mock AI study answer' && askRes.pageAns === 'Mock AI study answer' && askRes.afterCalls >= askRes.beforeCalls + 2, askRes);
    // vB23: Deep Index + OCR generation (0 Cloudflare calls, no double-counting) & offline meaning()/translate()/Ask AI cache hits
    const deepGen = await c.ev(`${E.D}const DI=await import('/js/deepindex.js'),LU=await import('/js/lookup.js');
      const d=await D.createDoc({title:'DeepStudy'});const pg=(await D.db.byDoc(d.id))[0];const now=Date.now();
      const cv=document.createElement('canvas');cv.width=160;cv.height=60;const g=cv.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,160,60);g.fillStyle='#111';g.fillText('Article 21 liberty',10,30);
      const imBuf=await (await new Promise(r=>cv.toBlob(r,'image/png'))).arrayBuffer();cv.width=cv.height=0;
      const imAid='deep_im_1';await D.db.put('assets',{id:imAid,mime:'image/png',name:'art21.png',data:imBuf,modified:now});
      pg.modified=now;pg.items=[
        {id:'dtx1',t:'tx',x:40,y:40,w:320,s:'Habeas Corpus protects personal liberty.',fs:16,c:'#000',z:1,m:now},
        {id:'dim1',t:'im',a:imAid,x:40,y:90,w:160,h:60,z:2,m:now}
      ];
      await D.db.put('pages',pg);
      const realFetch=window.fetch,oldKey=localStorage.getItem('inkleaf.geminiKey');
      const oldDeepUsage=localStorage.getItem('inkleaf.deepUsage'),oldHwUsage=localStorage.getItem('inkleaf.hwUsage');
      localStorage.removeItem('inkleaf.deepUsage');localStorage.removeItem('inkleaf.hwUsage');localStorage.removeItem('inkleaf.deepPins');
      localStorage.setItem('inkleaf.geminiKey','test-key-deep-vB23');
      DI.toggleDocDeepPin(d.id);
      let geminiCalls=0,ocrCalls=0,packCalls=0,cfCalls=0;
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){
          geminiCalls++;
          const body=JSON.parse(op?.body||'{}');
          const hasImg=(body.contents?.[0]?.parts||[]).some(p=>p.inline_data);
          if(hasImg){
            ocrCalls++;
            return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify([{t:'Article 21 liberty guarantee',b:[100,100,300,850]}])}]}}]}),{status:200,headers:{'Content-Type':'application/json'}});
          }
          packCalls++;
          return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify({summary:'Explains Habeas Corpus and Article 21 liberty.',topics:['Fundamental Rights','Writs'],terms:[{term:'Habeas Corpus',meaning:'Order requiring a detained person to be brought before a court.',tr:{hi:'बंदी प्रत्यक्षीकरण'}}]})}]}}]}),{status:200,headers:{'Content-Type':'application/json'}});
        }
        cfCalls++;
        return realFetch(u,op);
      };
      try{
        await DI.startDeepIndexing();
        for(let t=0;t<60&&DI.getDeepStatus().running;t++)await new Promise(r=>setTimeout(r,100));
        const st=DI.getDeepStatus();
        const ocrMeta=await D.db.getMeta('ocr_im:'+imAid+':0:0');
        const deepPg=await DI.getDeepPage(pg.id);
        Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false});
        let trOff=null,meanOff=null;
        try{
          trOff=await LU.translate('Habeas Corpus','hi',{pageId:pg.id});
          meanOff=await LU.meaning('Habeas Corpus','',{pageId:pg.id});
        }finally{
          delete navigator.onLine;
        }
        return {docId:d.id,pageId:pg.id,geminiCalls,ocrCalls,packCalls,cfCalls,usedCalls:st.usedCalls,ocrLen:Array.isArray(ocrMeta)?ocrMeta.length:0,hasSummary:!!(deepPg&&deepPg.summary),trOff,meanOff};
      }finally{
        window.fetch=realFetch;
        if(DI.isDocDeepPinned(d.id))DI.toggleDocDeepPin(d.id);
        if(oldKey===null)localStorage.removeItem('inkleaf.geminiKey');else localStorage.setItem('inkleaf.geminiKey',oldKey);
        if(oldDeepUsage===null)localStorage.removeItem('inkleaf.deepUsage');else localStorage.setItem('inkleaf.deepUsage',oldDeepUsage);
        if(oldHwUsage===null)localStorage.removeItem('inkleaf.hwUsage');else localStorage.setItem('inkleaf.hwUsage',oldHwUsage);
      }`);
    ok('Deep Index generates OCR + Study Pack via direct Gemini with 0 Cloudflare calls and exact 1:1 call count',
      deepGen.ocrCalls >= 1 && deepGen.packCalls >= 1 && deepGen.geminiCalls === deepGen.ocrCalls + deepGen.packCalls && deepGen.cfCalls === 0 && deepGen.usedCalls === deepGen.geminiCalls && deepGen.ocrLen === 1 && deepGen.hasSummary, deepGen);
    ok('translate() and meaning() return Deep Index cache hits even when offline',
      deepGen.trOff?.cached === true && deepGen.trOff?.text === 'बंदी प्रत्यक्षीकरण' && /Deep Index/.test(deepGen.trOff?.by || '')
      && deepGen.meanOff?.cached === true && /detained person/.test(deepGen.meanOff?.text || '') && /Deep Index/.test(deepGen.meanOff?.by || ''), deepGen);
    // Claude's review of vB23: the cap reached in the middle of a page must WAIT (not end the run) and then finish the
    // same page without reading its pictures again; a page whose file is not on this device is left for later, never
    // saved as "nothing on it".
    const deepWait = await c.ev(`${E.D}const DI=await import('/js/deepindex.js');
      const until=async(f,ms)=>{for(let t=0;t<ms/100;t++){if(await f())return true;await new Promise(r=>setTimeout(r,100));}return false;};
      await DI.stopDeepIndexing();await until(()=>!DI.getDeepStatus().running,5000);
      const now=Date.now();
      const png=async t=>{const cv=document.createElement('canvas');cv.width=120;cv.height=40;const g=cv.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,120,40);g.fillStyle='#111';g.fillText(t,8,24);const b=await (await new Promise(r=>cv.toBlob(r,'image/png'))).arrayBuffer();cv.width=cv.height=0;return b;};
      const d=await D.createDoc({title:'DeepCap'});const pg=(await D.db.byDoc(d.id))[0];const items=[];
      for(let i=0;i<3;i++){const id='deepcap_im_'+i;await D.db.put('assets',{id,mime:'image/png',name:id+'.png',data:await png('Writ '+i),modified:now});items.push({id:'dci'+i,t:'im',a:id,x:40,y:40+i*60,w:120,h:40,z:i+1,m:now});}
      pg.modified=now;pg.items=items;await D.db.put('pages',pg);
      const d2=await D.createDoc({title:'DeepMissing'});const pg2=(await D.db.byDoc(d2.id))[0];
      pg2.modified=now+1;pg2.bg={a:'deep_not_on_this_device'};await D.db.put('pages',pg2);
      const keys=['inkleaf.geminiKey','inkleaf.deepUsage','inkleaf.hwUsage','inkleaf.hwLimit','inkleaf.deepPins','inkleaf.deepPrefs'],keep={};
      for(const k of keys){keep[k]=localStorage.getItem(k);localStorage.removeItem(k);}
      localStorage.setItem('inkleaf.geminiKey','test-key-deep-cap');localStorage.setItem('inkleaf.hwLimit','10'); // 30% of 10 = 3 calls
      DI.setDeepPrefs({boost:false,batteryPause:false,wakeLock:false});
      DI.toggleDocDeepPin(d.id);DI.toggleDocDeepPin(d2.id);
      let ocr=0,pack=0;const realFetch=window.fetch;
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){const body=JSON.parse(op?.body||'{}');
          if((body.contents?.[0]?.parts||[]).some(p=>p.inline_data)){ocr++;return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify([{t:'Writ petition line '+ocr,b:[100,100,300,850]}])}]}}]}),{status:200});}
          pack++;return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify({summary:'Writ petitions in the High Court.',topics:['Writs'],terms:[{term:'Writ',meaning:'A written court order.',tr:{hi:'रिट'}}]})}]}}]}),{status:200});}
        return realFetch(u,op);};
      try{
        await DI.startDeepIndexing();
        await until(()=>DI.getDeepStatus().pauseReason==='cap'||!DI.getDeepStatus().running,10000);
        const st=DI.getDeepStatus();
        const mid={running:st.running,reason:st.pauseReason,err:st.err,ocr,pack,skipped:st.skipped,used:st.usedCalls,cap:st.capPct};
        const missingRec=await D.db.getMeta('deep:'+pg2.id);
        localStorage.setItem('inkleaf.hwLimit','1000');window.dispatchEvent(new Event('online')); // more allowed: goes on at once
        const finished=await until(async()=>!!(await D.db.getMeta('deep:'+pg.id)),10000);
        const after={ocr,pack};
        await DI.stopDeepIndexing();await until(()=>!DI.getDeepStatus().running,5000);
        const rec=await D.db.getMeta('deep:'+pg.id);
        return {mid,missingRec:missingRec||null,finished,after,summary:rec?.summary||''};
      }finally{
        window.fetch=realFetch;
        for(const id of [d.id,d2.id])if(DI.isDocDeepPinned(id))DI.toggleDocDeepPin(id);
        for(const k of keys){if(keep[k]===null)localStorage.removeItem(k);else localStorage.setItem(k,keep[k]);}
      }`);
    ok('Deep Index waits at its daytime cap (30%) in the middle of a page instead of ending, then finishes that page without reading its pictures again',
      deepWait.mid.running && deepWait.mid.reason === 'cap' && deepWait.mid.cap === 30 && deepWait.mid.ocr === 3 && deepWait.mid.pack === 0
      && deepWait.finished && deepWait.after.ocr === 3 && deepWait.after.pack >= 1 && /Writ petitions/.test(deepWait.summary), deepWait);
    ok('a page whose picture/PDF is not on this device is left for later, not saved as empty',
      deepWait.mid.skipped === 1 && deepWait.missingRec === null, deepWait);
    // vB24 (owner's screenshot "not working"): Google's free plan gives the bigger Flash models only 20 calls a day.
    // Indexing must use only the Lite models, read Google's answer (per day: next Lite model, remembered for the day;
    // per minute: wait as long as Google says, same page again) and never walk the top models.
    const deepLim = await c.ev(`${E.D}const DI=await import('/js/deepindex.js');
      const until=async(f,ms)=>{for(let t=0;t<ms/100;t++){if(await f())return true;await new Promise(r=>setTimeout(r,100));}return false;};
      await DI.stopDeepIndexing();await until(()=>!DI.getDeepStatus().running,5000);
      const d=await D.createDoc({title:'DeepLimits'});const pg=(await D.db.byDoc(d.id))[0];const now=Date.now();
      pg.modified=now;pg.items=[{id:'dlx1',t:'tx',x:40,y:40,w:320,s:'Mandamus is a writ issued to a public authority.',fs:16,c:'#000',z:1,m:now}];
      await D.db.put('pages',pg);
      const keys=['inkleaf.geminiKey','inkleaf.deepUsage','inkleaf.hwUsage','inkleaf.hwLimit','inkleaf.deepPins','inkleaf.deepPrefs','inkleaf.geminiSpent','inkleaf.geminiLimits'],keep={};
      for(const k of keys){keep[k]=localStorage.getItem(k);localStorage.removeItem(k);}
      localStorage.setItem('inkleaf.geminiKey','test-key-deep-limits');
      DI.setDeepPrefs({boost:false,batteryPause:false,wakeLock:false});DI._setMinRateWait(300);
      DI.toggleDocDeepPin(d.id);
      const seen=[];let lite31=0;const realFetch=window.fetch;
      const no=(o)=>new Response(JSON.stringify({error:{code:429,status:'RESOURCE_EXHAUSTED',message:'quota',details:o}}),{status:429,headers:{'Content-Type':'application/json'}});
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){const m=(u.match(/models\\/([^:]+):/)||[])[1];seen.push(m);
          if(m==='gemini-3.5-flash-lite')return no([{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier',quotaValue:'20'}]},{'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:'40s'}]);
          if(m==='gemini-3.1-flash-lite'&&++lite31===1)return no([{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',quotaValue:'15'}]},{'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:'0.1s'}]);
          return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify({summary:'Mandamus commands a public duty.',topics:['Writs'],terms:[]})}]}}]}),{status:200});}
        return realFetch(u,op);};
      try{
        await DI.startDeepIndexing();
        const paused=await until(()=>DI.getDeepStatus().pauseReason==='rate-limit',5000);
        const slowErr=DI.getDeepStatus().err;
        const done=await until(async()=>!!(await D.db.getMeta('deep:'+pg.id)),8000);
        await DI.stopDeepIndexing();await until(()=>!DI.getDeepStatus().running,5000);
        const rec=await D.db.getMeta('deep:'+pg.id);
        return {seen,paused,slowErr,done,summary:rec?.summary||'',model:DI.deepModel(),spent:JSON.parse(localStorage.getItem('inkleaf.geminiSpent')||'{}'),limit:DI.getDeepStatus().limit};
      }finally{
        window.fetch=realFetch;DI._setMinRateWait(20000);
        if(DI.isDocDeepPinned(d.id))DI.toggleDocDeepPin(d.id);
        for(const k of keys){if(keep[k]===null)localStorage.removeItem(k);else localStorage.setItem(k,keep[k]);}
      }`);
    ok('Deep Index uses only the Lite models, moves on when Google says one is used up for the day, and waits when Google says "too many in a minute"',
      deepLim.seen.every(m => /flash-lite/.test(m)) && deepLim.seen.filter(m => m === 'gemini-3.5-flash-lite').length === 1
      && deepLim.paused && /slow down/.test(deepLim.slowErr) && deepLim.done && /Mandamus/.test(deepLim.summary)
      && deepLim.model === 'gemini-3.1-flash-lite' && deepLim.spent?.m?.['gemini-3.5-flash-lite'] === true && deepLim.limit === 20, deepLim);
    // vB25: Ask AI (and Meaning/Translate/Search) remember the models Google says are used up today and go straight to
    // one that still answers, on this device's key, without the sync server.
    const askLim = await c.ev(`const H=await import('/js/hwsearch.js'),LU=await import('/js/lookup.js');
      const keys=['inkleaf.geminiKey','inkleaf.geminiSpent','inkleaf.geminiLimits','inkleaf.geminiModel'],keep={};
      for(const k of keys){keep[k]=localStorage.getItem(k);localStorage.removeItem(k);}
      localStorage.setItem('inkleaf.geminiKey','test-key-ask-limits');H.resetSessionActiveModel();
      const seen=[];let server=0;const realFetch=window.fetch;
      const day=()=>new Response(JSON.stringify({error:{code:429,status:'RESOURCE_EXHAUSTED',details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier',quotaValue:'20'}]}]}}),{status:429,headers:{'Content-Type':'application/json'}});
      window.fetch=async(u,op)=>{u=String(u);
        if(/generativelanguage\\.googleapis/.test(u)){const m=(u.match(/models\\/([^:]+):/)||[])[1];seen.push(m);
          if(m==='gemini-3.5-flash-lite')return new Response(JSON.stringify({candidates:[{content:{parts:[{text:'Lite answer'}]}}]}),{status:200});
          if(/^gemini-3\\.[678]-flash-lite$/.test(m))return new Response('{}',{status:404});
          return day();}
        if(/ai\\/explain/.test(u)){server++;return new Response(JSON.stringify({text:'server answer'}),{status:200});}
        return realFetch(u,op);};
      try{
        const a1=await LU.askAi('ask','Mandamus is a writ.',{question:'Explain simply'});const n1=seen.length;
        const a2=await LU.askAi('ask','Certiorari is a writ.',{question:'Explain simply'});
        return {a1,a2,first:seen.slice(0,n1),second:seen.slice(n1),server,active:H.getActiveHwModel()};
      }finally{
        window.fetch=realFetch;
        for(const k of keys){if(keep[k]===null)localStorage.removeItem(k);else localStorage.setItem(k,keep[k]);}
        H.resetSessionActiveModel();
      }`);
    ok('Ask AI skips models Google says are used up today and goes straight to one that answers (no sync server)',
      askLim.a1 === 'Lite answer' && askLim.a2 === 'Lite answer' && askLim.server === 0 && askLim.first[0] === 'gemini-4-hydrogen'
      && askLim.first.at(-1) === 'gemini-3.5-flash-lite' && askLim.second.length === 1 && askLim.second[0] === 'gemini-3.5-flash-lite'
      && askLim.active === 'gemini-3.5-flash-lite', askLim);
    await c.ev(noPops + `location.hash='#/d/${deepGen.docId}'`);
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    const offUi = await c.ev(`const R=await import('/js/render.js');${E.D}
      const pg=(await D.db.byDoc('${deepGen.docId}'))[0];const it=pg.items.find(i=>i.t==='tx');
      const wb=R.textWordBoxes(it),pr=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50)[0],k=pr.width/pg.w;
      const at=w=>[pr.left+(w.x0+w.w/2)*k,pr.top+(w.y0+w.h/2)*k],v=document.querySelector('.vp');
      const [x,y]=at(wb[0]),[x2,y2]=at(wb[1]);
      const o=(t,X,Y)=>({pointerId:18,pointerType:'pen',pressure:.5,clientX:X,clientY:Y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true});
      const wait=async f=>{for(let i=0;i<30;i++){const r=f();if(r)return r;await new Promise(r=>setTimeout(r,100));}return null;};
      Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false});
      try{
        v.dispatchEvent(new PointerEvent('pointerdown',o('pointerdown',x,y)));await wait(()=>document.querySelector('.tsel-run'));
        for(let i=1;i<=4;i++){v.dispatchEvent(new PointerEvent('pointermove',o('pointermove',x+(x2-x)*i/4,y+(y2-y)*i/4)));await new Promise(r=>setTimeout(r,15));}
        v.dispatchEvent(new PointerEvent('pointerup',o('pointerup',x2,y2)));await new Promise(r=>setTimeout(r,150));
        [...document.querySelectorAll('.tsel-btns .btn')].find(b=>b.textContent.trim()==='Translate')?.click();
        const trTxt=await wait(()=>document.querySelector('.tsel-big')?.textContent);
        const cachedBadge=!!document.querySelector('.tsel-cached');
        const refreshBtn=!![...document.querySelectorAll('.tsel-ans-foot .btn')].find(b=>b.textContent.trim()==='Refresh live');
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        [...document.querySelectorAll('.bar button')].find(b=>/More/.test(b.title))?.click();
        await wait(()=>[...document.querySelectorAll('.menu .mi')].find(m=>/Ask AI/.test(m.textContent)));
        [...document.querySelectorAll('.menu .mi')].find(m=>/Ask AI/.test(m.textContent))?.click();
        await wait(()=>document.querySelector('.ask-deep'));
        const askDeepBadge=document.querySelector('.ask-deep .di-badge')?.textContent||'';
        const askDeepText=document.querySelector('.ask-deep-text')?.textContent||'';
        const askPills=[...document.querySelectorAll('.ask-deep .di-pill')].map(e=>e.textContent);
        document.querySelector('dialog .modal-head .ic')?.click();
        return {trTxt,cachedBadge,refreshBtn,askDeepBadge,askDeepText,askPills};
      }finally{
        delete navigator.onLine;
        document.querySelectorAll('dialog').forEach(d=>d.remove());
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      }`);
    ok('offline editor lookup shows .tsel-cached + Refresh live and Ask AI shows From Deep Index summary/topics',
      offUi.trTxt === 'बंदी प्रत्यक्षीकरण' && offUi.cachedBadge && offUi.refreshBtn && offUi.askDeepBadge === 'From Deep Index' && /Article 21 liberty/.test(offUi.askDeepText) && offUi.askPills.includes('Fundamental Rights'), offUi);
    await c.ev(noPops + `location.hash='#/d/${imDoc.imDoc}'`);
    await until(() => c.ev(`return [...document.querySelectorAll('.world > *')].some(e=>e.getBoundingClientRect().width>50)`), 5000);
    const ml = await c.ev(`const S=await import('/js/spellcheck.js');const e=S.findSpellingErrorsOnPage({id:'x',items:[{id:'t3',t:'tx',x:50,y:100,w:400,s:'Hello there\\nThe goverment',fs:20,c:'#000'}]});return e.map(m=>Math.round(m.box.y0))`);
    ok('a mark on the second line of a typed box sits on that line', ml.length === 1 && ml[0] === 126, ml);
    // vB16 (owner: "keep making dark every time i highlight same part"): the same colour over itself is not darker
    const hlc = await c.ev(`const R=await import('/js/render.js');const cv=document.createElement('canvas');cv.width=200;cv.height=60;const x=cv.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,200,60);
      const s=(id,x0,x1,c)=>({id,t:'s',tool:'hl',c,w:20,p:[x0,30,.5,x1,30,.5],z:1});
      R.drawItems(x,[s('a',10,120,'#ffd43b'),s('b',80,190,'#ffd43b'),s('c',10,190,'#74c0fc')].slice(0,2),null,false);
      const px=X=>[...x.getImageData(X,30,1,1).data].slice(0,3).join(',');return {one:px(40),both:px(100),other:px(160)}`);
    ok('highlighting the same place twice in one colour is not darker', hlc.one === hlc.both && hlc.both === hlc.other && hlc.one !== '255,255,255', hlc);
    // vB18 (owner: Highlights "struggle to open", switching Order marked / Page order "hangs"): pictures of highlights on
    // the page already drawn go first (pages 1,11,1,11 draw 2 pages, not 4), and ones nobody wants any more are skipped
    const hls = await c.ev(`const P=await import('/js/pageshots.js');
      const s=(id,y)=>({id,t:'s',tool:'hl',c:'#ffd43b',w:20,p:[40,y,.5,300,y,.5],z:1});
      const pg=id=>({id,docId:'x',w:595,h:842,modified:1,paper:'white',items:[s(id+'1',100),s(id+'2',400)]});
      const A=pg('hA'),B=pg('hB'),done=[];
      const one=(p,k,alive)=>P.hlShot(p,[p.items[k]],null,alive).then(c=>done.push(p.id+k+':'+(c.width>100))).catch(()=>done.push(p.id+k+':skipped'));
      await Promise.all([one(A,0),one(B,0),one(A,1),one(B,1),one(A,0,()=>false)]);return done.join(' ')`);
    ok('highlight pictures are made page by page and unwanted ones are skipped', hls === 'hA0:true hA1:true hA0:skipped hB0:true hB1:true', hls);
    // vB18 (owner: sticky notes "option a": photos in sticky notes taken away again). A note that still has photos
    // becomes the note plus ordinary pictures where the photos were, when its notebook opens; no photo strip any more.
    await c.ev(`${E.D}const cv0=document.createElement('canvas');cv0.width=40;cv0.height=20;const g=cv0.getContext('2d');g.fillStyle='#e03131';g.fillRect(0,0,40,20);
      const blob=await new Promise(r=>cv0.toBlob(r,'image/png'));await D.db.put('assets',{id:'nph1',mime:'image/png',name:'red.png',data:await blob.arrayBuffer(),modified:Date.now()});
      const p=(await D.db.byDoc('${spDoc}'))[0];p.items.push({id:'n1',t:'nt',x:10,y:300,w:150,s:'Hi',fs:13,c:'#ffe066',z:50,m:1000,ph:[{a:'nph1',r:0.5}]});p.modified=Date.now();await D.db.put('pages',p);`);
    await c.ev(noPops + `location.hash='#/'`); await until(() => c.ev(edGone), 6000);
    await c.ev(noPops + `location.hash='#/d/${spDoc}'`); await until(() => c.ev(edReady));
    const npOut = await until(async () => { const r = await c.ev(`${E.D}const it=(await D.db.byDoc('${spDoc}'))[0].items;const n=it.find(i=>i.id==='n1'),p=it.find(i=>i.id==='n1-ph0');return n&&!n.ph&&p?{a:p.a,t:p.t,x:p.x,w:p.w,h:p.h,nm:n.m}:null`); return r; }, 5000);
    ok('photos already in a sticky note become ordinary pictures where they were (the note keeps its text)', npOut && npOut.t === 'im' && npOut.a === 'nph1' && npOut.x === 19 && npOut.w === 132 && npOut.h === 66 && npOut.nm === 1001, npOut);
    await c.ev(`document.querySelectorAll('.pop').forEach(p=>p.remove());[...document.querySelectorAll('button')].find(b=>/^Insert:/.test(b.title)).click();await new Promise(r=>setTimeout(r,250));
      [...document.querySelectorAll('.menu .mi')].find(b=>/Sticky note/.test(b.textContent)).click();await new Promise(r=>setTimeout(r,300));`);
    const npUi = { strip: await c.ev(`return !!document.querySelector('.note-photos,.np-paste')`), box: await c.ev(`return !!document.querySelector('textarea.boxed')`) };
    await c.ev(`const t=document.querySelector('textarea.boxed');t.value='Map';t.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));`);
    npUi.saved = await until(() => c.ev(`${E.D}const n=(await D.db.byDoc('${spDoc}'))[0].items.find(i=>i.t==='nt'&&i.s==='Map');return n?{ph:!!n.ph}:null`), 5000);
    ok('a sticky note is text only again (no photo buttons)', npUi.box && !npUi.strip && npUi.saved && !npUi.saved.ph, npUi);
    // vB28 voice notes (owner: "add audio like sticky notes for a particular place"; a second one while recording = a marked part)
    await c.ev(`const wav=new Uint8Array(44+8000*30).fill(128),v=new DataView(wav.buffer),tx=(o,s)=>[...s].forEach((ch,i)=>v.setUint8(o+i,ch.charCodeAt(0)));
      tx(0,'RIFF');v.setUint32(4,36+240000,true);tx(8,'WAVEfmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,8000,true);v.setUint32(28,8000,true);v.setUint16(32,1,true);v.setUint16(34,8,true);tx(36,'data');v.setUint32(40,240000,true);
      window.__wav=wav;window.__real={MR:window.MediaRecorder,gum:navigator.mediaDevices.getUserMedia};
      navigator.mediaDevices.getUserMedia=async q=>{window.__asked=q.audio;const t=window.__track={readyState:'live',muted:false,getSettings:()=>({channelCount:2}),stop(){this.readyState='ended';window.__micOff=true;}};return {getAudioTracks:()=>[t],getTracks:()=>[t]};};
      window.MediaRecorder=class{constructor(){this.state='inactive';this.mimeType='audio/wav';this.at=0;}static isTypeSupported(){return true;}
        give(to){const b=new Blob([wav.slice(this.at,to)]);this.at=to;this.ondataavailable({data:b});}
        start(){this.state='recording';setTimeout(()=>this.give(5000),30);}pause(){this.state='paused';}resume(){this.state='recording';}requestData(){}
        stop(){this.state='inactive';setTimeout(()=>{this.give(wav.length);this.onstop();},30);}};`);
    const vos = async want => (await until(async () => { const v = await c.ev(`${E.D}return (await D.db.byDoc('${spDoc}'))[0].items.filter(i=>i.t==='vo')`); return want(v) && v; }, 6000)) || [];
    const recLeft = () => c.ev(`${E.D}return (await D.db.keys('meta')).filter(k=>/^rec:/.test(k)).length`);
    const pressAt = (dx, dy) => c.ev(`${noPops}const v=document.querySelector('.vp'),q=v.getBoundingClientRect();const P=t=>v.dispatchEvent(new PointerEvent(t,{pointerId:9,pointerType:'mouse',clientX:q.left+q.width/2+${dx},clientY:q.top+${dy},button:0,buttons:t==='pointerup'?0:1,bubbles:true}));
      P('pointerdown');await new Promise(r=>setTimeout(r,900));P('pointerup');await new Promise(r=>setTimeout(r,200));return [...document.querySelectorAll('.pop button')].map(b=>b.textContent.trim());`);
    const pick = t => c.ev(`const b=[...document.querySelectorAll('.pop button,.vo-dock button')].find(b=>b.textContent.trim()==='${t}');if(b)b.click();return !!b`);
    await pressAt(120, 420); // vB53: the first right click after a press-and-hold opened nothing
    const rcm = await c.ev(`${noPops}const v=document.querySelector('.vp'),q=v.getBoundingClientRect(),o={pointerId:9,pointerType:'mouse',clientX:q.left+q.width/2+120,clientY:q.top+420,button:2,bubbles:true,cancelable:true};
      v.dispatchEvent(new PointerEvent('pointerdown',{...o,buttons:2}));v.dispatchEvent(new PointerEvent('pointerup',{...o,buttons:0}));v.dispatchEvent(new MouseEvent('contextmenu',o));await new Promise(r=>setTimeout(r,200));return [...document.querySelectorAll('.pop button')].map(b=>b.textContent.trim())`);
    ok('a right click opens the menu, also just after a press-and-hold, with "Record a call" (vB53)', rcm.includes('Record a call'), rcm);
    const vm1 = await pressAt(120, 420);
    await pick('Record voice note');
    const v1 = await vos(v => v.length === 1 && !v[0].a), left1 = await until(recLeft, 3000);
    ok('a long press offers "Record voice note"; its sign is on the page while it records, and the sound is saved meanwhile', vm1.includes('Record voice note') && v1.length === 1 && left1 >= 1, { vm1, v1, left1 });
    const vm2 = await pressAt(120, 560);
    await pick('Mark this part');
    const v2 = await vos(v => v.length === 2);
    ok('while it records, a long press offers "Mark this part" and no second recording', vm2.includes('Mark this part') && !vm2.includes('Record voice note') && v2.some(i => i.from != null), { vm2, v2 });
    await sleep(1300);
    // vB36 (owner's screenshot): paused, "Stop" was white on white, and it stood where Pause had been
    const bp = await c.ev(`const V=await import('/js/voice.js'),at=t=>{const b=document.querySelector('.vo-bar button[title="'+t+'"]').getBoundingClientRect();return Math.round(b.left);};
      const a=[at('Pause'),at('Stop and save')];V.pauseRecording();await new Promise(r=>setTimeout(r,300));const b=[at('Go on recording'),at('Stop and save')];V.resumeRecording();await new Promise(r=>setTimeout(r,100));
      return {a,b,css:[...document.styleSheets].flatMap(s=>[...s.cssRules]).some(r=>/\\.vo-stop:hover/.test(r.selectorText||'')&&/224, 49, 49/.test(r.style.background||r.style.backgroundColor))}`);
    ok('pausing a recording moves no button under the finger, and "Stop" stays readable after a tap', Math.abs(bp.a[0] - bp.b[0]) <= 3 && Math.abs(bp.a[1] - bp.b[1]) <= 3 && bp.css, bp);
    // vB31 (owner's notes on the iPad were silent in places): a call that takes the microphone makes the recording wait
    const held = await c.ev(`const t=window.__track,bar=()=>document.querySelector('.vo-bar').textContent,V=await import('/js/voice.js');t.muted=true;t.onmute();await new Promise(r=>setTimeout(r,100));const a=[V.recState(),bar()];
      t.muted=false;t.onunmute();await new Promise(r=>setTimeout(r,100));return {a,b:[V.recState(),bar()],asked:window.__asked}`);
    ok('another app taking the microphone makes the recording wait, and it goes on by itself; nothing is filtered out of the sound',
      held.a[0] === 'paused' && /another app/.test(held.a[1]) && held.b[0] === 'on' && /Recording/.test(held.b[1]) && held.asked.noiseSuppression === false && held.asked.echoCancellation === false && held.asked.autoGainControl === true, held);
    // vB33: no stereo on the owner's devices, so no L and R lines; the owner's quiet iPad notes had an empty right side (vB32)
    const st = await c.ev(`const V=await import('/js/voice.js'),b=v=>new Float32Array(100).fill(v);
      return {lines:document.querySelectorAll('.vo-bar .vo-level i').length,bar:document.querySelector('.vo-bar').textContent,sides:[V.oneSide(b(0.01),b(0)),V.oneSide(b(0.0001),b(0.03)),V.oneSide(b(0.1),b(0.01)),V.oneSide(b(0),b(0))].join()}`);
    ok('the recording bar has one line for the level; a recording with one empty side is found', st.lines === 1 && !/Mono|Stereo|LR/.test(st.bar) && st.sides === '0,1,-1,-1', st);
    // vB35 (owner: "recorded on iPad with its own mics and it was terrible"): no voice filter on the iPad, Inkleaf lifts the sound itself
    const lf = await c.ev(`const V=await import('/js/voice.js'),T=await import('/js/transcribe.js');let l={voice:0.003};const run=(n,r)=>{for(let i=0;i<n;i++)l=V.liftFor(l.voice,r);return Math.round(l.gain);};
      return {quiet:run(1200,0.001),pause:(run(5,0.002),run(20,0.0001)),loud:run(1,0.2),words:JSON.stringify(T.joinLines([[1,'recording'],[2,'on'],[3,'iPad.'],[4,'It'],[5,'is'],[20,'okay']]))}`);
    ok('the quiet sound of the iPad is lifted, a pause between words is not, a loud voice is left alone; single words from Google become sentences', lf.quiet === 70 && lf.pause < 40 && lf.loud === 1 && lf.words === '[[1,"recording on iPad."],[4,"It is"],[20,"okay"]]', lf);
    const lvl = await c.ev(`const V=await import('/js/voice.js'),e={heard:0,some:0},b=v=>new Float32Array(100).fill(v);
      return [V.soundState(e,b(0.05),1000).word,V.soundState(e,b(0.001),9000).word,V.soundState(e,b(0.001),11500).word,V.soundState(e,b(0.05),12000).word,V.soundState(e,b(0),14000).word,V.soundState(e,b(0),15500).word,V.soundState(e,b(0.05),16000).level>V.soundState(e,b(0.005),16000).level,V.lift(0.2),V.lift(0.008),V.lift(0.0001)].join()`);
    ok('the bar says when the microphone hears very little or nothing; "Louder" lifts only what is quiet', lvl === ',,quiet,,,none,true,1,10,1', lvl);
    // vB34: the page is moved while it records
    const moved = await c.ev(`const w=document.querySelector('.world'),a=w.style.transform;document.querySelector('.vp').dispatchEvent(new WheelEvent('wheel',{deltaY:260,bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,900));return a!==w.style.transform`);
    await pick('Stop');
    const v3 = await vos(v => v.length === 2 && v.every(i => i.a)), whole3 = v3.find(i => i.from == null) || {}, part3 = v3.find(i => i.from != null) || {};
    const v3a = await c.ev(`${E.D}const a=await D.db.get('assets','${whole3.a}');return {bytes:a&&a.data.byteLength,mime:a&&a.mime,used:[...D.assetIdsOf([{items:[${JSON.stringify(part3)}]}])]}`);
    ok('Stop saves the whole sound once, with its real length; the part uses the same file (so it lives on without the long one)',
      Math.round(whole3.d) === 30 && v3a.bytes === 240044 && v3a.mime === 'audio/wav' && part3.a === whole3.a && part3.to > part3.from && v3a.used[0] === whole3.a && await until(async () => await recLeft() === 0, 3000) && await c.ev('return !!window.__micOff'), { v3, v3a });
    const drawn = await c.ev(`const t=document.querySelector('canvas.tape');if(!t)return 0;const d=t.getContext('2d').getImageData(0,0,t.width,t.height).data;let n=0;for(let i=0;i<d.length;i+=4)if(d[i+3]>200)n++;return n`);
    ok('the signs of voice notes are drawn on a page', drawn > 300, drawn);
    const pl = await c.ev(`const V=await import('/js/voice.js');const p=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){window.__played=this;return Promise.resolve();};
      try{await V.openVoice({docId:'${spDoc}',pageId:'x',it:${JSON.stringify(part3)},edit:false});await new Promise(r=>setTimeout(r,500));const t1=document.querySelector('.vo-card .vo-time').textContent;[...document.querySelectorAll('.vo-card button')].find(b=>b.textContent==='Play on').click();await new Promise(r=>setTimeout(r,200));
      const t2=document.querySelector('.vo-card .vo-time').textContent;return {t1,t2,played:!!window.__played};}finally{V.closePlayer();HTMLMediaElement.prototype.play=p;}`);
    ok('a marked part shows only its own length; "Play on" opens the whole recording', pl.played && /\/ 0:0[1-9]$/.test(pl.t1) && /\/ 0:30$/.test(pl.t2) && !await c.ev(`return !!document.querySelector('.vo-card')`), pl);
    // a crash in the middle: the saved pieces become the voice note at the next start, but not while another tab still records it
    const cut = await c.ev(`${E.D}const V=await import('/js/voice.js');const p=(await D.db.byDoc('${spDoc}'))[0],mk=async(id,y)=>{await D.db.setMeta('rec:'+id+':0',window.__wav.slice(0,100000).buffer);await D.db.setMeta('rec:'+id+':1',window.__wav.slice(100000).buffer);
        await D.db.setMeta('rec:'+id,{id,itemId:id+'i',docId:'${spDoc}',pageId:p.id,x:20,y,c:'#a5d8ff',type:'audio/wav',n:2,len:30,marks:[],at:Date.now(),beat:0});};
      await mk('cutoff1',500);await mk('other1',560);let free;navigator.locks.request('inkleaf-rec-other1',()=>new Promise(r=>free=r));await new Promise(r=>setTimeout(r,100));
      const n=await V.recoverRecordings(0),left=(await D.db.keys('meta')).filter(k=>/^rec:/.test(k)),a=await D.db.get('assets','cutoff1');free();await D.db.delMeta(left);return {n,left,bytes:a&&a.data.byteLength};`);
    const v4 = await vos(v => v.some(i => i.id === 'cutoff1i' && i.a));
    ok('a recording cut off by a crash is put together at the next start; one that another tab still records is left alone', cut.n === 1 && cut.bytes === 240044 && cut.left.length === 3 && cut.left.every(k => /other1/.test(k)) && v4.length === 3, { cut, v4 });
    const far = await c.ev(`const V=await import('/js/voice.js');return [V.fitted({w:50},{x:500,w:158},595).x,V.fitted({w:158},{x:500,w:158},595).x]`);
    ok('a long title does not push a voice note off the page', far[0] === 433 && far[1] === 500, far);
    // vB34 (owner, in a recording: "the page which was on the screen will appear ... with lines the page will also scroll")
    const plc = await c.ev(`const V=await import('/js/voice.js'),p={p:[],a:[]};V.addPlace(p,0,{pageId:'a',x:300,y:100});V.addPlace(p,1,{pageId:'a',x:303,y:104});V.addPlace(p,2,{pageId:'a',x:300,y:400});V.addPlace(p,9,{pageId:'b',x:300,y:50});
      return JSON.stringify([p,V.cutPlaces(p,5,20),V.placeAt(p,1.9),V.placeAt(p,2),V.cutPlaces({p:[],a:[]},0,9)])`);
    ok('the place on the screen is kept only when it changes; a marked part takes its own places along', plc === '[{"p":["a","b"],"a":[[0,0,300,100],[2,0,300,400],[9,1,300,50]]},{"p":["a","b"],"a":[[5,0,300,400],[9,1,300,50]]},0,1,null]', plc);
    const fw = await c.ev(`const V=await import('/js/voice.js'),pl=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){return Promise.resolve();};const it=${JSON.stringify(whole3)},w=document.querySelector('.world'),at=()=>Number(w.style.transform.match(/, (-?[\\d.]+)px/)[1]),near=(a,b)=>Math.abs(a-b)<=5,wait=ms=>new Promise(r=>setTimeout(r,ms)),btn=()=>document.querySelector('.vo-follow'),lit=()=>btn().classList.contains('on'),seek=async v=>{const r=document.querySelector('.vo-range');r.value=v;r.oninput();await wait(900);return at();},wheel=d=>document.querySelector('.vp').dispatchEvent(new WheelEvent('wheel',{deltaY:d,bubbles:true,cancelable:true}));
      const last=it.pl?it.pl.a[it.pl.a.length-1][0]:0,o={n:it.pl&&it.pl.a.length};
      try{await V.openVoice({docId:'${spDoc}',pageId:(await (async()=>{${E.D}return D.db.byDoc('${spDoc}')})())[0].id,it,edit:true});await wait(900);o.lit=lit();o.start=at();o.end=await seek(Math.min(999,(last+0.5)/it.d*1000));o.back=await seek(0);
      wheel(120);await wait(400);o.off=!lit();const mine=at();o.stays=await seek(Math.min(999,(last+0.5)/it.d*1000))===mine;btn().click();await wait(600);o.again=lit()&&near(at(),o.end);}
      finally{V.closePlayer();HTMLMediaElement.prototype.play=pl;localStorage.removeItem('inkleaf.voiceFollow');}return o;`);
    ok('playing a voice note moves the page as it was while recording; moving it by hand ends that until "Follow" is tapped', moved && fw.n >= 2 && fw.lit && Math.abs(fw.start - fw.end) > 50 && Math.abs(fw.back - fw.start) <= 5 && fw.off && fw.stays && fw.again, { moved, fw });
    // owner 2026-12-12: a voice note with a Drive link (vB36 `lk`, a file id) said "The linked page is no longer in this
    // notebook" when tapped: `lk` was taken for a link to a page. It must play, and get no dashed link frame.
    const vt = await c.ev(`const V=await import('/js/voice.js'),pl=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){return Promise.resolve();};const it=${JSON.stringify(whole3)};delete it.pl;const wait=ms=>new Promise(r=>setTimeout(r,ms)),o={};
      ${E.D}const pg=(await D.db.byDoc('${spDoc}'))[0];
      try{await V.changeItem('${spDoc}',pg.id,it.id,x=>x&&{...x,lk:'1eDriveFileId'});localStorage.setItem('inkleaf.voiceFollow','1');V.playList([{pageId:pg.id,it}],{docId:'${spDoc}',edit:true});await wait(600);V.closePlayer();await wait(300);
      document.querySelectorAll('.toast').forEach(t=>t.remove());
      const r=document.querySelectorAll('.world .page')[0].getBoundingClientRect(),k=r.width/pg.w,x=r.left+(it.x+(it.w||56)/2)*k,y=r.top+(it.y+(it.h||24)/2)*k,v=document.querySelector('.vp');
      const P=t=>v.dispatchEvent(new PointerEvent(t,{pointerId:11,pointerType:'mouse',clientX:x,clientY:y,button:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true}));
      o.at={x:Math.round(x),y:Math.round(y),vh:Math.round(v.getBoundingClientRect().bottom),hit:String(document.elementFromPoint(x,y)?.className||'')};const t0=performance.now();P('pointerdown');await wait(60);P('pointerup');o.ms=Math.round(performance.now()-t0);o.tool=document.querySelector('.toolset .tool.on')?.title||'';o.vis=document.visibilityState;o.focus=document.hasFocus();await wait(700);
      o.player=!!document.querySelector('.vo-card');o.toasts=[...document.querySelectorAll('.toast')].map(t=>t.textContent);o.lk=((await D.db.byDoc('${spDoc}'))[0].items.find(i=>i.id===it.id)||{}).lk;}
      finally{V.closePlayer();HTMLMediaElement.prototype.play=pl;localStorage.removeItem('inkleaf.voiceFollow');await V.changeItem('${spDoc}',pg.id,it.id,x=>{if(!x)return x;const n={...x};delete n.lk;return n;});}return o;`);
    ok('a voice note with a Drive link plays when its sign is tapped (its link is not taken for a link to a page)', vt.player && !vt.toasts.some(t => /linked page/i.test(t)) && vt.lk === '1eDriveFileId', vt);
    // vB33 (owner: "build transcribe"): a long recording goes to Google in pieces, the words are kept in the voice note
    const tr = await c.ev(`${E.D}const T=await import('/js/transcribe.js'),V=await import('/js/voice.js');T._setWait(1);
      const box=(t,...k)=>{const n=8+k.reduce((s,x)=>s+x.length,0),o=new Uint8Array(n);new DataView(o.buffer).setUint32(0,n);[...t].forEach((ch,i)=>o[4+i]=ch.charCodeAt(0));let p=8;for(const x of k){o.set(x,p);p+=x.length;}return o;};
      const u32=(...a)=>{const o=new Uint8Array(a.length*4),v=new DataView(o.buffer);a.forEach((x,i)=>v.setUint32(i*4,x));return o;};
      const frag=i=>[box('moof',box('traf',box('tfdt',u32(0,i*5000)))),box('mdat',u32(i))],join=l=>{const o=new Uint8Array(l.reduce((s,x)=>s+x.length,0));let p=0;for(const x of l){o.set(x,p);p+=x.length;}return o;};
      const file=join([box('ftyp',u32(1)),box('moov',box('trak',box('mdia',box('mdhd',u32(0,0,0,1000,0))))),...Array.from({length:20},(_,i)=>frag(i)).flat()]).buffer;
      const cuts=T.cutSound(file,0,100,30),part=T.cutSound(file,42,58,30),again=T.cutSound(cuts[1].data.buffer,0,100,300);
      const out={cuts:cuts.map(x=>x.at).join(),part:part.map(x=>x.at).join(),zero:again[0].at,size:again[0].data.length===cuts[1].data.length,other:T.cutSound(window.__wav.buffer)};
      out.read=JSON.stringify(T.readLines('[{"t":1.5,"s":"एक  two"},{"t":"1:05","s":"b"},{"t":9,"s":""},{"t":70,"s":"half',60));
      const real=window.fetch,keep=['inkleaf.geminiKey','inkleaf.voiceToGoogle','inkleaf.geminiSpent'].map(k=>[k,localStorage.getItem(k)]);localStorage.setItem('inkleaf.geminiKey','k');localStorage.setItem('inkleaf.voiceToGoogle','1');
      const pg=(await D.db.byDoc('${spDoc}'))[0],asked=[];let no=1;
      window.fetch=async(u,o)=>{if(!/generativelanguage/.test(u))return real(u,o);if(no-->0)return new Response('{}',{status:503});const b=JSON.parse(o.body);asked.push([/lite/.test(u),b.contents[0].parts[0].inline_data.mime_type]);return new Response(JSON.stringify({candidates:[{content:{parts:[{text:'[{"t":2,"s":"Article twenty one"},{"t":12,"s":"समता means equality"}]'}]}}]}));};
      const whole=${JSON.stringify(whole3)},card=()=>document.querySelector('.vo-card'),press=async t=>{const b=[...document.querySelectorAll('.vo-card button')].find(b=>b.textContent===t);if(b)b.click();await new Promise(r=>setTimeout(r,60));return !!b;};
      const p=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=()=>Promise.resolve();
      try{await V.openVoice({docId:'${spDoc}',pageId:pg.id,it:whole,edit:true});out.button=await press('Transcribe');for(let i=0;i<60&&!document.querySelector('.vo-line');i++)await new Promise(r=>setTimeout(r,50));
      await new Promise(r=>setTimeout(r,200));out.lines=[...document.querySelectorAll('.vo-line')].map(x=>x.textContent).join('|');out.asked=asked;
      V.closePlayer();const n=asked.length;await V.openVoice({docId:'${spDoc}',pageId:pg.id,it:${JSON.stringify(part3)},edit:true});await new Promise(r=>setTimeout(r,200));out.part3=await press('Text');out.free=asked.length===n;}
      finally{V.closePlayer();HTMLMediaElement.prototype.play=p;window.fetch=real;for(const [k,v] of keep)v==null?localStorage.removeItem(k):localStorage.setItem(k,v);}
      return out;`);
    const trSaved = await vos(v => v.some(i => i.id === whole3.id && i.tr));
    const trItem = trSaved.find(i => i.id === whole3.id) || {};
    ok('a long recording is cut into whole files that start at 0; Google\'s answer is read even when it stops in the middle',
      tr.cuts === '0,30,60,90' && tr.part === '40' && tr.zero === 0 && tr.size && tr.other === null && tr.read === '[[1.5,"एक two"],[60,"b"]]', tr);
    ok('"Transcribe" writes the words into the voice note (small models only, tried again when Google has too much to do); a marked part shows them without asking again',
      tr.button && tr.lines === '0:02Article twenty one|0:12समता means equality' && tr.asked.length === 1 && tr.asked[0][0] && tr.asked[0][1] === 'audio/wav' && trItem.tr && trItem.tr.length === 2 && trItem.a === whole3.a && tr.part3 && tr.free, { tr, trItem });
    ok('the words of a voice note are found by the searches', await c.ev(`return (await import('/js/transcribe.js')).voiceWords(${JSON.stringify(trItem)}).includes('समता')`));
    // vB29: the list, Play all and Recall
    await c.ev(`${noPops}window.__starts=[];window.__play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){window.__starts.push(this);window.__el=this;return Promise.resolve();};
      const V=await import('/js/voicelist.js');const {D}=await (async()=>{${E.D}return {D};})();const pages=await D.db.byDoc('${spDoc}');window.__rows=V.voiceRows(pages).map(r=>({id:r.it.id,split:r.split}));
      V.openVoiceList({docId:'${spDoc}',getPages:()=>pages,edit:true,guest:false,goTo:(p,r)=>{window.__went=r;}});await new Promise(r=>setTimeout(r,400));`);
    const vl = await c.ev(`return {rows:window.__rows,shown:document.querySelectorAll('.vo-item').length,text:document.querySelector('.vo-view .hlv-list').textContent,ver:document.querySelector('.vo-view .hlv-title').textContent}`);
    ok('More > Voice notes lists every voice note; a long recording with marked parts is not played twice', vl.shown === 3 && vl.rows.filter(r => r.split).length === 1 && /marked part/.test(vl.text) && vl.ver === 'Voice notes (3)' && !/not on this device/.test(vl.text), vl);
    const vb = t => c.ev(`const b=[...document.querySelectorAll('.vo-view button,.vo-card button')].find(b=>b.textContent.trim()==='${t}');if(b)b.click();await new Promise(r=>setTimeout(r,500));return !!b`);
    const stepNow = () => c.ev(`const s=document.querySelector('.vo-step b'),on=(await import('/js/voice.js')).playing();return (s?s.textContent:'none')+' '+(on?on.id:'')`);
    await c.ev(`document.querySelector('.vo-item .vo-go').click();await new Promise(r=>setTimeout(r,500))`);
    const onTopNow = await c.ev(`const b=[...document.querySelectorAll('.vo-card button')].find(b=>b.textContent==='Louder'),q=b.getBoundingClientRect();return document.elementFromPoint(q.left+q.width/2,q.top+q.height/2)===b`);
    ok('the player stands over the list of voice notes, not behind it', onTopNow);
    await c.ev(`window.__starts.length=0`);
    await vb('Play all'); const pa1 = await stepNow();
    ok('Play all gives the view free for the pages', await c.ev(`return !document.querySelector('.vo-view')`));
    await c.ev(`window.__el.onended();await new Promise(r=>setTimeout(r,500));`); const pa2 = await stepNow();
    await c.ev(`window.__el.onended();await new Promise(r=>setTimeout(r,500));`); const pa3 = await stepNow();
    const oneEl = await c.ev(`return new Set(window.__starts).size`);
    ok('Play all goes from one voice note to the next by itself and then stops, always with the same player (Safari)', /^1 of 2/.test(pa1) && /^2 of 2/.test(pa2) && pa1.slice(7) !== pa2.slice(7) && /^none/.test(pa3) && oneEl === 1, { pa1, pa2, pa3, oneEl });
    await c.ev(`const V=await import('/js/voicelist.js');const {D}=await (async()=>{${E.D}return {D};})();const pages=await D.db.byDoc('${spDoc}');V.openVoiceList({docId:'${spDoc}',getPages:()=>pages,edit:true,guest:false,goTo:(p,r)=>{window.__went=r;}});await new Promise(r=>setTimeout(r,400));`);
    await vb('Recall'); await vb('Listen'); await vb('Missed it'); // the missed one comes again at the end
    const rc = []; for (let i = 0; i < 2; i++) { await vb('Listen'); rc.push(await c.ev(`return !!document.querySelector('.vo-card')`)); await vb('I remembered'); }
    const rcEnd = await c.ev(`return document.querySelector('.vo-recall').textContent`);
    ok('Recall asks each voice note, brings a missed one back, and tells how many were remembered', rc.every(Boolean) && /You remembered 1 of 2 the first time/.test(rcEnd), { rc, rcEnd });
    await vb('Back to the list'); await vb('Go to it');
    ok('"Go to it" closes the list and shows the place', await c.ev(`return !document.querySelector('.vo-view')&&!!window.__went`));
    await c.ev(`(await import('/js/voice.js')).closePlayer();HTMLMediaElement.prototype.play=window.__play;`);
    { // vB50 (owner: "keep saving in every 10 minutes, first audio with normal sign, after that smaller sign ... on the page I am
      // reading"; the main sign plays, shares and deletes all, each part also alone; "Saving…" for good on the iPad)
      const was = await c.ev('return location.hash');
      const g = await c.ev(`${E.D}const V=await import('/js/voice.js');V._setVoice({part:2,lim:{write:1500,stop:1500,save:1500}});
        window.__play2=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){return Promise.resolve();};
        const d=await D.createDoc({title:'Parts'});const ps=[d.pages[0]];for(let i=0;i<2;i++){const p=D.newPage(d.id,{w:d.w,h:d.h,template:'ruled'});
          if(i)p.items=[{id:'txmid',t:'tx',x:60,y:0,w:470,h:d.h,s:Array(60).fill('Words that must stay free of any sign on them').join('\\n'),fs:12,c:'#000000',z:1,m:Date.now()}];
          await D.db.put('pages',p);ps.push(p.id);}
        d.pages=ps;await D.db.put('docs',d);return {doc:d.id,ps};`);
      const go = async q => { await c.ev(`location.hash='#/x'`); await until(() => c.ev(edGone), 6000); await c.ev(`location.hash='#/d/${g.doc}${q}'`); await until(() => c.ev(edReady)); await sleep(300); };
      const signs = async want => (await until(async () => { const v = await c.ev(`${E.D}return (await D.db.byDoc('${g.doc}')).flatMap(p=>p.items.filter(i=>i.t==='vo').map(i=>({...i,pg:p.id}))).sort((a,b)=>(a.gn||0)-(b.gn||0))`); return want(v) && v; }, 9000)) || c.ev(`${E.D}return (await D.db.byDoc('${g.doc}')).flatMap(p=>p.items.filter(i=>i.t==='vo'))`);
      await go('?p=1');
      await c.ev(`const V=await import('/js/voice.js');await V.startRecording({docId:'${g.doc}',pageId:'${g.ps[0]}',x:300,y:200})`);
      await go('?p=3');
      await signs(v => v.some(i => i.gn === 2));
      const barText = await c.ev(`return document.querySelector('.vo-bar').textContent`);
      await c.ev(`(await import('/js/voice.js')).stopRecording()`);
      const p3 = await signs(v => v.length >= 2 && v.every(i => i.a)), m1 = p3[0], s2 = p3[1] || {};
      ok('a long recording is saved in parts: the main sign where it began, a smaller one on the page being read, each with its own sound (vB50)',
        p3.length >= 2 && p3.every((i, k) => i.gn === k + 1 && i.grp === m1.id && i.a) && new Set(p3.map(i => i.a)).size === p3.length && m1.pg === g.ps[0] && s2.pg === g.ps[2] && s2.h < m1.h && /Part 2/.test(barText), { barText, p3: p3.map(i => [i.gn, i.pg === g.ps[2], i.x, i.y, i.w, i.h, !!i.a]) });
      const words = await c.ev(`const R=await import('/js/render.js');const b=R.unionBounds?R.unionBounds([(await (await import('/js/db.js')).db.get('pages','${g.ps[2]}')).items.find(i=>i.id==='txmid')]):null;return b`);
      ok('the small signs do not lie on the writing nor on each other (vB50)', p3.filter(i => i.pg === g.ps[2]).every((i, k, all) => (i.x + i.w <= 61 || i.x >= 300) && all.every(o => o === i || i.x >= o.x + o.w || o.x >= i.x + i.w || i.y >= o.y + o.h || o.y >= i.y + i.h)), { words, at: p3.map(i => [i.x, i.y, i.w]) });
      const spots = await c.ev(`const V=await import('/js/voice.js'),R=await import('/js/render.js'),D=await import('/js/db.js');const pg=D.newPage('x',{w:595,h:842,template:'ruled'});const a=await V.freeSpot(pg,{x:300,y:400});pg.items=[{id:'im1',t:'sh',x:0,y:0,w:0,h:0}].slice(1);pg.items.push({id:'v9',t:'vo',gn:2,x:a.x,y:a.y,w:60,h:18,d:5,a:'q',c:'#a5d8ff',s:'',z:1});const b=await V.freeSpot(pg,{x:300,y:400});return {a,b}`);
      ok('on an empty ruled page the sign goes right where one is reading; a second one beside it (vB50)', Math.abs(spots.a.y - 392) < 12 && Math.abs(spots.a.x - 270) < 25 && (spots.b.x !== spots.a.x || spots.b.y !== spots.a.y) && Math.abs(spots.b.y - 392) < 40, spots);
      // sharing: all from the main sign, or one alone
      const sh = await c.ev(`const V=await import('/js/voice.js');await V.shareGroup('${g.doc}','${m1.grp}',true)`).then(() => signs(v => v.every(i => i.sh === 1)));
      await c.ev(`const V=await import('/js/voice.js');await V.shareVoice('${g.doc}','${s2.a}',false)`);
      const sh2 = await signs(v => v.some(i => !i.sh));
      ok('sharing goes for all parts at once, and for one alone (vB50)', sh.every(i => i.sh === 1) && sh2.filter(i => !i.sh).map(i => i.gn).join() === '2', sh2.map(i => [i.gn, i.sh]));
      // playing and deleting
      const tap = () => c.ev(`const V=await import('/js/voice.js'),D=await import('/js/db.js');const pg=await D.db.get('pages','${g.ps[0]}'),it=pg.items.find(i=>i.t==='vo');await V.openVoice({docId:'${g.doc}',pageId:pg.id,it,edit:true});await new Promise(r=>setTimeout(r,300));const st=document.querySelector('.vo-step b');return {id:V.playing()&&V.playing().id,step:st&&st.textContent}`);
      const del = async (label, yes) => { await c.ev(`document.querySelector('.vo-card button[title="More"]').click();await new Promise(r=>setTimeout(r,200))`); const did = await pick(label); await sleep(250); await c.ev(`[...document.querySelectorAll('dialog button')].find(b=>b.textContent.trim()==='${yes}').click()`); return did; };
      const t1 = await tap();
      const nx = await c.ev(`document.querySelector('.vo-next').click();await new Promise(r=>setTimeout(r,400));return (await import('/js/voice.js')).playing().id`);
      ok('the main sign plays all parts, one after the other (vB50)', t1.id === m1.id && t1.step === '1 of ' + p3.length && nx === s2.id, { t1, nx });
      await c.ev(`(await import('/js/voice.js')).closePlayer()`); await tap();
      await del('Delete only part 1', 'Delete');
      const gone = await signs(v => v.some(i => i.gone)), t2 = await tap();
      ok('with only the first part deleted the main sign stays and plays the rest (vB50)', gone.length === p3.length && gone[0].gone === 1 && !gone[0].a && t2.id === s2.id && t2.step === '1 of ' + (p3.length - 1), { gone: gone.map(i => [i.gn, i.gone, !!i.a]), t2 });
      await del('Delete all parts', 'Delete all');
      const none = await signs(v => v.length === 0);
      ok('"Delete all parts" from the main sign takes every sign away (vB50)', none.length === 0, none.length);
      // the device stops answering while the file is saved
      await c.ev(`const V=await import('/js/voice.js'),{db}=await import('/js/db.js');V._setVoice({part:600});window.__put=db.put;db.put=(st,...x)=>st==='assets'?new Promise(()=>{}):window.__put(st,...x);await V.startRecording({docId:'${g.doc}',pageId:'${g.ps[0]}',x:300,y:200});await new Promise(r=>setTimeout(r,300));V.stopRecording()`);
      const lost = await until(() => c.ev(`const b=document.querySelector('.vo-lost');return b&&b.textContent`), 9000);
      await pick('Save as a file'); await sleep(200);
      const filed = await c.ev(`return !!document.querySelector('.vo-lost button[title^="Close"]')`);
      await c.ev(`(await import('/js/db.js')).db.put=window.__put`); await pick('Try again');
      const saved = await signs(v => v.length === 1 && v[0].a);
      ok('a device that does not answer: no endless "Saving", but "Try again" (which saves it) and "Save as a file" (vB50)', /Not saved yet/.test(lost || '') && filed && saved.length === 1 && !!saved[0].a && await c.ev(`return !document.querySelector('.vo-lost')&&!document.querySelector('.vo-bar')`), { lost, filed, saved: saved.length });
      await c.ev(`const V=await import('/js/voice.js');V.closePlayer();V._setVoice({part:600,lim:{write:8000,stop:6000,save:15000}});HTMLMediaElement.prototype.play=window.__play2;location.hash='#/x'`);
      await until(() => c.ev(edGone), 6000);
      await c.ev('location.hash=' + JSON.stringify(was)); await until(() => c.ev(edReady)); await sleep(500);
      noErrors('recordings in parts');
    }
    await c.ev(`window.MediaRecorder=window.__real.MR;navigator.mediaDevices.getUserMedia=window.__real.gum;delete window.__wav;${noPops}`);
    { // vB50: the browser's real recorder (a made-up tone for a microphone): two parts, both can be played, nothing missing between
      const rl = await c.ev(`${E.D}const V=await import('/js/voice.js'),wait=ms=>new Promise(r=>setTimeout(r,ms));
        const gen=new MediaStreamTrackGenerator({kind:'audio'}),w=gen.writable.getWriter(),t0=performance.now();let at=0,on=true;
        const feed=(async()=>{while(on){while(at/48000*1000<performance.now()-t0+60){const f=new Float32Array(960);for(let i=0;i<960;i++)f[i]=0.3*Math.sin((at+i)*2*Math.PI*440/48000);await w.write(new AudioData({format:'f32',sampleRate:48000,numberOfFrames:960,numberOfChannels:1,timestamp:Math.round(at/48000*1e6),data:f}));at+=960;}await wait(10);}})().catch(()=>{});
        const gum=navigator.mediaDevices.getUserMedia;navigator.mediaDevices.getUserMedia=async()=>new MediaStream([gen]);V._setVoice({part:3});
        try{const d=await D.createDoc({title:'Real recorder'}),get=async()=>(await D.db.byDoc(d.id)).flatMap(p=>p.items).filter(i=>i.t==='vo').sort((a,b)=>a.gn-b.gn);
          await V.startRecording({docId:d.id,pageId:d.pages[0],x:100,y:100});const s0=performance.now();for(let i=0;i<80&&(await get()).length<2;i++)await wait(100);await wait(1500);const ran=(performance.now()-s0)/1000;await V.stopRecording();
          const out=[];for(const it of await get()){const a=await D.db.get('assets',it.a),b=await new OfflineAudioContext(1,1,48000).decodeAudioData(a.data.slice(0)),x=b.getChannelData(0);let loud=0,n=0;for(let i=0;i+480<x.length;i+=480){let m=0;for(let k=0;k<480;k++)m=Math.max(m,Math.abs(x[i+k]));n++;if(m>0.1)loud++;}out.push({s:+b.duration.toFixed(2),loud:+(loud/n).toFixed(2),mime:a.mime});}
          return {ran:+ran.toFixed(2),out,sum:+out.reduce((q,o)=>q+o.s,0).toFixed(2)};}
        finally{on=false;V._setVoice({part:600});navigator.mediaDevices.getUserMedia=gum;gen.stop();}`);
      console.log('        real recorder: ' + JSON.stringify(rl));
      ok('with the real recorder of the browser both parts can be played and no sound is missing between them (vB50)', rl.out.length === 2 && rl.out.every(o => o.s > 1 && o.loud > 0.9) && rl.sum >= rl.ran - 0.15 && rl.sum < rl.ran + 1.2, rl);
      // vB51 Record a call: a tone for the microphone (1000 Hz) and one for the call (440 Hz) end up in one voice note
      const cl = await c.ev(`${E.D}const V=await import('/js/voice.js'),wait=ms=>new Promise(r=>setTimeout(r,ms)),m=navigator.mediaDevices,old=[m.getUserMedia,m.getDisplayMedia],ctx=new AudioContext(),tone=f=>{const o=ctx.createOscillator(),g=ctx.createGain(),d=ctx.createMediaStreamDestination();g.gain.value=.1;o.frequency.value=f;o.connect(g).connect(d);o.start();return d.stream;};
        const call=tone(440);m.getUserMedia=async()=>tone(1000);m.getDisplayMedia=async()=>call;
        try{await Promise.race([ctx.resume(),wait(2000)]);if(ctx.state!=='running')return {click:true};const d=await D.createDoc({title:'Call check'}),w={docId:d.id,pageId:d.pages[0],x:100,y:100},vo=async()=>(await D.db.byDoc(d.id)).flatMap(p=>p.items).filter(i=>i.t==='vo');
          await V.startRecording(w,true);await wait(1800);const word=document.querySelector('.vo-bar').textContent;await V.stopRecording();const its=await vo(),x=(await new OfflineAudioContext(1,1,48000).decodeAudioData((await D.db.get('assets',its[0].a)).data.slice(0))).getChannelData(0);
          const lv=f=>{let c=0,s=0;for(let i=0;i<24000;i++){c+=x[24000+i]*Math.cos(2*Math.PI*f*i/48000);s+=x[24000+i]*Math.sin(2*Math.PI*f*i/48000);}return +(2*Math.hypot(c,s)/24000).toFixed(3);};
          const o={word,mic:lv(1000),call:lv(440),none:lv(700),ended:call.getAudioTracks()[0].readyState};m.getDisplayMedia=async()=>new MediaStream();o.silent=await V.startRecording(w,true);o.n=(await vo()).length;return o;}
        finally{[m.getUserMedia,m.getDisplayMedia]=old;ctx.close();}`);
      if (cl.click) console.log('        NOT RUN: Record a call. Chrome lets the check tab make sound only after a click in it.');
      else ok('"Record a call" puts the microphone and the call into one voice note, lets go of the call after, and does not start without its sound (vB51)', /Recording the call/.test(cl.word) && cl.mic > 0.03 && cl.call > 0.03 && cl.none < 0.01 && cl.ended === 'ended' && cl.silent === false && cl.n === 1, cl);
      const lp = await c.ev(`${E.D}const V=await import('/js/voice.js');await D.db.put('assets',{id:'lateone',mime:'audio/mp4',name:'x',data:new ArrayBuffer(9),modified:1},true);await D.db.setMeta('rec:lateone:3',new ArrayBuffer(3));await D.db.setMeta('rec:nofile:0',new ArrayBuffer(3));await V.recoverRecordings(0);
        const k=(await D.db.keys('meta')).filter(x=>/^rec:(lateone|nofile)/.test(x));await D.db.delMeta(k);return k`);
      ok('a piece left behind by a saved recording is cleared away, one whose sound was never saved is kept (vB50)', lp.join() === 'rec:nofile:0', lp);
    }
    // vB18 (owner: a pasted photo shows its original size, a slider changes its resolution with the picture and the new
    // size shown at once; the original is kept only until Inkleaf closes; the picture can still be moved and resized)
    const spItems = async want => (await until(async () => { const v = await c.ev(`${E.D}return (await D.db.byDoc('${spDoc}'))[0].items`); return want(v) && v; }, 6000)) || [];
    await c.ev(`document.querySelectorAll('.pop').forEach(p=>p.remove());const cv0=document.createElement('canvas');cv0.width=2000;cv0.height=1500;const g=cv0.getContext('2d');
      const im=g.createImageData(2000,1500);for(let i=0;i<im.data.length;i+=4){const v=(Math.random()*255)|0;im.data[i]=v;im.data[i+1]=(v*7)&255;im.data[i+2]=(v*13)&255;im.data[i+3]=255;}g.putImageData(im,0,0);
      const f=new File([await new Promise(r=>cv0.toBlob(r,'image/jpeg',0.95))],'big.jpg',{type:'image/jpeg'});window.__bigPhoto=f;
      const dt=new DataTransfer();dt.items.add(f);document.body.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));`);
    const ps1 = await until(() => c.ev(`const n=document.querySelector('.ps-new');return n&&/smaller/.test(n.textContent)?{orig:document.querySelector('.ps-info').textContent,now:n.textContent,px:document.querySelector('.ps-px').textContent,img:!!document.querySelector('.ps-img').src}:null`), 8000);
    await c.ev(`const s=document.querySelector('.ps-slider');s.value=800;s.dispatchEvent(new Event('input',{bubbles:true}));`);
    const ps2 = await until(() => c.ev(`const n=document.querySelector('.ps-new');return n&&/800 × 600/.test(n.textContent)?{now:n.textContent,px:document.querySelector('.ps-px').textContent}:null`), 8000);
    const nIm = (await spItems(() => true)).filter(i => i.t === 'im').length;
    await c.ev(`[...document.querySelectorAll('dialog .modal-foot .btn')].find(b=>b.textContent==='Save').click();`);
    const placed = await spItems(v => v.filter(i => i.t === 'im').length === nIm + 1);
    const pim = placed.filter(i => i.t === 'im').sort((x, y) => y.m - x.m)[0];
    const st1 = await c.ev(`${E.D}const a=await D.db.get('assets','${pim && pim.a}');const b=await createImageBitmap(new Blob([a.data],{type:a.mime}));return {kb:Math.round(a.data.byteLength/1024),w:b.width,h:b.height,orig:Math.round(window.__bigPhoto.size/1024),mime:a.mime}`);
    ok('a pasted photo shows its original size, the slider shows the new size and the picture, and the smaller one is saved', ps1 && /Original: [\d.]+ (MB|KB) · 2000 × 1500/.test(ps1.orig) && /1600 × 1200/.test(ps1.px) && ps1.img && ps2 && /New: \d+ KB/.test(ps2.now) && st1.w === 800 && st1.h === 600 && st1.kb < st1.orig / 3 && st1.mime === 'image/jpeg' && !!pim && pim.w > 400, { ps1, ps2, st1, w: pim && pim.w });
    // Photo size again on the selected picture: the original is still there this session; Original brings it back
    await c.ev(`[...document.querySelectorAll('.selbar .ic')].find(b=>b.title==='Photo size').click();`);
    const ps3 = await until(() => c.ev(`const i=document.querySelector('.ps-info');return i&&/In the notebook now/.test(i.textContent)&&/2000 × 1500/.test(i.textContent)?i.textContent:null`), 8000);
    await c.ev(`[...document.querySelectorAll('.ps-chips .chip')].find(b=>b.textContent==='Original').click();await new Promise(r=>setTimeout(r,300));[...document.querySelectorAll('dialog .modal-foot .btn')].find(b=>b.textContent==='Save').click();`);
    const back = pim ? await spItems(v => v.some(i => i.id === pim.id && i.a !== pim.a)) : [];
    const bk = pim && back.find(i => i.id === pim.id);
    const st2 = await c.ev(`${E.D}const a=await D.db.get('assets','${bk && bk.a}');return a?Math.round(a.data.byteLength/1024):0`);
    ok('Photo size on a pasted photo goes back to the original in the same session, and the picture keeps its place and size', !!ps3 && bk && st2 === st1.orig && bk.x === pim.x && bk.w === pim.w, { ps3: !!ps3, st2, orig: st1.orig });
    // Owner, 2026-11-28: "increase zoom level in pdfs". Ctrl + wheel all the way in now goes to 20x (was 6x).
    await c.ev(`document.querySelectorAll('.pop').forEach(p=>p.remove())`);
    const zm = await c.ev(`${E.D}const pw=(await D.db.byDoc('${spDoc}'))[0].w;const vp=document.querySelector('.vp'),r=vp.getBoundingClientRect();
      for(let i=0;i<40;i++)vp.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,ctrlKey:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2,bubbles:true,cancelable:true}));
      await new Promise(r=>setTimeout(r,700));const w=Math.max(...[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect().width));return {pw,z:Math.round(w/pw*100)/100}`);
    ok('a page zooms in up to 20 times its size (was 6)', zm.z > 19.5 && zm.z < 20.5, zm);
    noErrors('zoomed all the way in');
    await c.ev(noPops + `location.hash='#/d/${id}'`); await until(() => c.ev(edReady));
    // More menu
    const more = `document.querySelectorAll('.pop').forEach(p=>p.remove());[...document.querySelectorAll('button')].find(b=>b.title==='More'&&b.offsetParent).click();await new Promise(r=>setTimeout(r,150));`;
    const labels = await c.ev(more + `return [...document.querySelectorAll('.pop .mi')].map(b=>b.textContent.trim())`);
    for (const l of labels.filter(x => /^(PDF|Earlier|History|Notebook details|Replay|Highlights|Tagged|Ruler|Put the ruler|Zoom window|Page template|Gestures)/.test(x))) {
      await c.ev(more + `[...document.querySelectorAll('.pop .mi')].find(b=>b.textContent.trim()===${JSON.stringify(l)})?.click();await new Promise(r=>setTimeout(r,400));document.querySelectorAll('dialog .modal-head .ic').forEach(b=>b.click());`);
      noErrors(`More > ${l}`);
    }
    // side by side pages, and turning the iPad
    await reopen();
    await c.ev(`${E.D}const d=await D.db.get('docs','${id}');for(let i=0;i<7;i++){const p=D.newPage(d.id,{w:d.w,h:d.h});await D.db.put('pages',p);d.pages.push(p.id);}d.modified=Date.now();await D.db.put('docs',d)`);
    await c.ev(`location.hash='#/'`); await closed();
    await c.ev(`${E.D}const d=await D.db.get('docs','${id}');const p=(await D.db.byDoc('${id}')).filter(x=>!d.pages.includes(x.id));return p.length`);
    await c.ev(`${E.D}const d=await D.db.get('docs','${id}');d.thumb=null;await D.db.put('docs',d)`);
    await open('?p=2');
    // vB18 (owner: Jump Back In showed a page already deleted): the notebook's picture is remade when the app goes to
    // the background, not only when the notebook is shut (phones and iPads close the app straight from a notebook)
    await c.ev(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'hidden'});document.dispatchEvent(new Event('visibilitychange'));delete document.visibilityState;`);
    const bgThumb = await until(() => c.ev(`${E.D}const d=await D.db.get('docs','${id}');return !!(d&&d.thumb)`), 5000);
    ok('the notebook picture is remade when the app goes to the background', bgThumb === true, bgThumb);
    // vB40 (owner: "scrolling feels laggy and stops when I lift"): the speed of a flick is read from its last 0.1 s, not
    // from the last tiny steps of the lifting finger; the glide runs on like a phone's; a touch during the glide stops it.
    const fl = await c.ev(`${pointer(81, 'touch')}const w=document.querySelector('.world'),wait=ms=>new Promise(r=>setTimeout(r,ms));
      const Y=()=>+(/translate\\([^,]+,\\s*(-?[\\d.]+)px/.exec(w.style.transform)||[0,0])[1];
      const flick=async(pause)=>{let y=700;P('pointerdown',600,y);const t0=performance.now();for(let i=0;i<8;i++){y-=40;P('pointermove',600,y);await wait(10);}
        o.v=+(320/(performance.now()-t0)).toFixed(2);
        if(pause){await wait(pause);}else{for(let i=0;i<2;i++){y-=1;P('pointermove',600,y);}}P('pointerup',600,y);return Y();};
      const o={};const fr=[];let fl=performance.now(),fon=true;const tick=()=>{const t=performance.now();fr.push(t-fl);fl=t;if(fon)requestAnimationFrame(tick);};requestAnimationFrame(tick);
      let a=await flick(0);await wait(1500);fon=false;o.glide=Math.round(a-Y());o.v1=o.v;
      fr.shift();o.frames={n:fr.length,avg:Math.round(fr.reduce((s,x)=>s+x,0)/fr.length),max:Math.round(Math.max(...fr)),over30:fr.filter(x=>x>30).length};
      await wait(3000);a=await flick(300);await wait(800);o.paused=Math.round(Math.abs(a-Y()));
      await wait(200);a=await flick(0);await wait(250);P('pointerdown',600,500);P('pointerup',600,500);const s=Y();await wait(500);o.stopped=Math.round(Math.abs(s-Y()));o.ran=Math.round(a-s);
      return o`);
    // A phone-like glide covers about 475 x the finger's speed (px/ms) in 1.5 s; the old one about 120 x.
    console.log('        flick: ' + JSON.stringify(fl));
    ok('a fast flick glides on after the finger lifts (several screens)', fl && fl.glide > 250 * fl.v1, fl);
    ok('a finger that stops before lifting leaves the page still', fl && fl.paused < 5, fl);
    ok('a touch during the glide stops it', fl && fl.ran > 100 && fl.stopped < 2, fl);
    // vB50 (owner: "after long time while scrolling it keeps zooming in and out"): a finger whose lift the device never
    // reported must not turn later one-finger scrolls into a pinch; a real pinch still zooms.
    const gh = await c.ev(`const v=document.querySelector('.vp'),w=document.querySelector('.world'),wait=ms=>new Promise(r=>setTimeout(r,ms));
      const P=(t,id,x,y,first)=>v.dispatchEvent(new PointerEvent(t,{pointerId:id,pointerType:'touch',isPrimary:!!first,clientX:x,clientY:y,button:t==='pointermove'?-1:0,buttons:t==='pointerup'?0:1,bubbles:true,cancelable:true}));
      const T=(id,x,y)=>v.dispatchEvent(new TouchEvent('touchstart',{touches:[new Touch({identifier:id,target:v,clientX:x,clientY:y})],bubbles:true,cancelable:true}));
      const Z=()=>parseInt(document.querySelector('.zb-pct').textContent,10),Y=()=>+(/translate\\([^,]+,\\s*(-?[\\d.]+)px/.exec(w.style.transform)||[0,0])[1];
      const scroll=async(id,first,touch)=>{const z0=Z(),y0=Y();let far=0;P('pointerdown',id,620,300,first);if(touch)T(id,620,300);
        for(let y=300;y<=660;y+=40){P('pointermove',id,620,y,first);await wait(40);far=Math.max(far,Math.abs(Z()-z0));}
        const moved=Math.round(Math.abs(Y()-y0));await wait(300);P('pointerup',id,620,660,first);await wait(100);return {far,moved};};
      const o={};await wait(300);
      P('pointerdown',901,600,500,true);await wait(50);o.first=await scroll(902,true,false);
      P('pointerdown',903,600,500,true);await wait(50);o.touch=await scroll(904,false,true);
      P('pointerdown',905,600,500,true);await wait(50);
      Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'hidden'});document.dispatchEvent(new Event('visibilitychange'));delete document.visibilityState;await wait(300);
      o.away=await scroll(906,false,false);
      const z0=Z();P('pointerdown',907,500,500,true);P('pointerdown',908,600,500,false);
      for(let i=1;i<=10;i++){P('pointermove',908,600+i*10,500,false);await wait(30);}
      o.pinch=+(Z()/z0).toFixed(2);P('pointerup',908,700,500,false);await wait(300);P('pointerup',907,500,500,true);await wait(300);
      document.querySelector('.zb-pct').click();await wait(400);return o`);
    console.log('        lost finger: ' + JSON.stringify(gh));
    const still = s => s && s.far <= 1 && s.moved > 100;
    ok('a finger lift the device never reported does not make scrolling zoom (vB50)', gh && still(gh.first) && still(gh.touch), gh);
    ok('leaving the app forgets fingers whose lift was not reported (vB50)', gh && still(gh.away), gh);
    ok('two real fingers still zoom (vB50)', gh && gh.pinch > 1.7, gh);
    await c.ev(more + `const m=[...document.querySelectorAll('.pop .mi')].find(b=>/^Pages: down/.test(b.textContent.trim()));m.click()`); await sleep(900);
    const where = () => c.ev(`await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const n=document.querySelector('.pageind').textContent.trim();const vr=document.querySelector('.vp').getBoundingClientRect();const pg=[...document.querySelectorAll('.world > *')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>50&&r.height>50);const mid=vr.left+vr.width/2;const off=Math.min(...pg.map(r=>Math.abs(r.left+r.width/2-mid)));return {n,off:Math.round(off)}`);
    const a = await where();
    await c.size(834, 1194); await sleep(900); const b = await where();
    await c.size(1194, 834); await sleep(900); const d = await where();
    ok('turning the iPad keeps the page in the middle (side by side)', a.n === b.n && b.n === d.n && a.off < 6 && b.off < 6 && d.off < 6, { a, b, d });
    for (const [w, h, n] of [[834, 1194, 'iPad'], [412, 915, 'phone']]) { await c.size(w, h); await sleep(700); ok(`no sideways scrolling (${n})`, !await c.ev(`const x=document.documentElement;return x.scrollWidth>x.clientWidth+1`)); }
    await c.size(1194, 834);
    noErrors('screen sizes');
    { // vB54 (owner: "add stroke stabilisation"): steadier lines that still end at the pen; 0 = as before
      const sid = await c.ev(`${E.D}const d=await D.createDoc({title:'Steady'});return d.id`);
      await c.ev(noPops + `location.hash='#/'`); await closed();
      await c.ev(`location.hash='#/d/${sid}'`); await until(() => c.ev(edReady)); await sleep(400); await tool('Pen');
      const st = await c.ev(`${E.D}${pointer(83, 'pen')}const wait=ms=>new Promise(r=>setTimeout(r,ms)),o={};
        const items=async()=>{await wait(900);return (await D.db.byDoc('${sid}'))[0].items;};
        const shut=async()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await wait(250);};
        const set=async v=>{document.querySelector('.stab').click();await wait(150);const r=document.querySelector('.pop .mm-range');r.value=v;r.dispatchEvent(new Event('input',{bubbles:true}));r.dispatchEvent(new Event('change',{bubbles:true}));await shut();};
        const play=async(f,dur,hold)=>{P('pointerdown',...f(0,0));const t0=performance.now();for(;;){await wait(6);const t=performance.now()-t0;if(t>=dur)break;P('pointermove',...f(t/dur,t));}P('pointermove',...f(1,dur));if(hold)await wait(hold);P('pointerup',...f(1,dur));await wait(60);};
        const turn=p=>{let s=0;for(let i=6;i<p.length;i+=3){let d=Math.abs(Math.atan2(p[i-2]-p[i-5],p[i-3]-p[i-6])-Math.atan2(p[i+1]-p[i-2],p[i]-p[i-3]));if(d>Math.PI)d=2*Math.PI-d;s+=d;}return +s.toFixed(1);};
        const shaky=y=>(u,t)=>[330+250*u,u===1?y:y+3*Math.sin(t/22)+1.5*Math.sin(t/13+1)];
        const line=async(v,y)=>{await set(v);await play(shaky(y),1200);const p=(await items()).at(-1).p;return {turn:turn(p),x:p.at(-3),n:p.length};};
        o.off=await line(0,240);o.low=await line(25,290);o.high=await line(100,340);o.pill=document.querySelector('.stab').textContent;
        await play((u,t)=>[330+250*u,400+2*Math.sin(t/20)*(u<1)],600,800);const l=(await items()).at(-1);o.straight=l.p&&l.p.length;
        await play(u=>[420+50*Math.cos(2*Math.PI*u),480+50*Math.sin(2*Math.PI*u)],800,800);o.shape=(await items()).at(-1).k;
        await play(u=>[640+40*u,480],150);const a=(await items()).length;
        const z=u=>{const k=u*8,i=Math.min(7,Math.floor(k)),q=k-i,X=j=>635+j*2+(j%2?40:0);return [X(i)+(X(i+1)-X(i))*q,470+k*2.5];};await play(z,700);o.scribble=[a,(await items()).length];
        const pct=()=>parseInt(document.querySelector('.zb-pct').textContent,10),z0=pct();const plus=[...document.querySelectorAll('button')].find(b=>/^Zoom in/.test(b.title)&&b.offsetParent);
        if(plus){for(let i=0;i<4;i++){plus.click();await wait(200);}await wait(500);}o.zoom=[z0,pct()];
        const zl=await line(100,560);o.zoomed=zl;
        await set(0);[...document.querySelectorAll('.toolset .tool')].find(b=>b.title.startsWith('Pen')).click();await wait(200);
        o.menu=[...document.querySelectorAll('.pop .mi')].some(b=>/Stabilisation: off/.test(b.textContent));await shut();return o`);
      console.log('        stabilisation: ' + JSON.stringify(st));
      ok('stabilisation makes a shaky line steadier, more at 100 than at 25 (vB54)', st.low.turn < st.off.turn * 0.9 && st.high.turn < st.low.turn * 0.6, st);
      ok('a steadied line still ends where the pen lifted (vB54)', Math.abs(st.high.x - st.off.x) < 1 && Math.abs(st.low.x - st.off.x) < 1, st);
      ok('stabilisation works when zoomed in (vB54)', st.zoom[1] > st.zoom[0] && st.zoomed.turn < st.off.turn * 0.6, st);
      ok('at 100, hold-to-straighten, shapes and scribble-to-erase still work (vB54)', st.straight === 6 && st.shape === 'ellipse' && st.scribble[1] === st.scribble[0] - 1, st);
      ok('stabilisation is on the tool bar and in the pen menu (vB54)', st.pill === 'Stabilisation: 100' && st.menu, st);
      noErrors('stabilisation');
      await c.ev(noPops + `location.hash='#/'`); await closed(); await open();
    }
    { // vB50 (owner: "first check stopwatch"): it vanished in the next notebook, lost its time on a reload, showed no hours,
      // had a dead Skip button, and saving its settings set it back to zero
      const see = `const t=document.querySelector('.timer');if(!t)return null;const cards=[...t.querySelectorAll('.flip-card')].filter(x=>x.offsetWidth);
        const s=cards.map(x=>x.querySelector('.flip-digits').textContent),r=t.getBoundingClientRect(),n=s.map(Number);
        return {text:s.join(':'),sec:n.reduce((q,x)=>q*60+x,0),fits:cards.every(x=>x.querySelector('.flip-digits').offsetWidth<=x.clientWidth)&&r.left>=0&&r.right<=innerWidth+1,
          skip:!!t.querySelector('[title="Skip to next stage"]').offsetWidth};`;
      const press = title => c.ev(`document.querySelector('.timer [title="${title}"]').click()`);
      const has = f => until(async () => { const v = await c.ev(see); return v && f(v) && v; }, 6000);
      const old = await c.ev(`return localStorage.getItem('inkleaf.tm')`);
      await reopen();
      await c.ev(`const {TM}=await import('/js/editor-consts.js');TM.type='stopwatch';TM.acc=0;TM.running=false;[...document.querySelectorAll('button')].find(b=>b.title==='Timer').click()`);
      const zero = await has(v => v.text === '00:00');
      await press('Start / Pause');
      await c.ev(`const {TM}=await import('/js/editor-consts.js');TM.t0-=7265000`);
      const two = await has(v => v.sec >= 7265);
      ok('the stopwatch shows hours, its digits fit, and it has no Skip button (vB50)', zero && !zero.skip && two && /^2:01:\d\d$/.test(two.text) && two.fits && !two.skip, { zero, two });
      await press('Timer Settings');
      await c.ev(`const m=document.querySelector('dialog.modal');m.querySelector('input[type=text]').value='Law';[...m.querySelectorAll('button')].find(b=>b.textContent==='Save').click()`);
      const named = await has(v => v.sec >= 7265);
      ok('changing only the tag name keeps the stopwatch time (vB50)', named && await c.ev(`return document.querySelector('.pomo-tag-text').textContent`) === 'Law', named);
      await press('Start / Pause'); await press('Start / Pause'); // pausing and going on saves the time
      await reopen();
      const next = await has(v => v.sec >= 7265);
      ok('the stopwatch stays on the screen when a notebook opens (vB50)', next, next);
      await c.go(WEB + '/' + await c.ev(`return location.search`)); // the same test library, loaded again
      const back = await c.ev(`const {TM}=await import('/js/editor-consts.js');return TM.open===false&&TM.running===false`); // a fresh start
      await open();
      const again = await has(v => v.sec >= 7265);
      ok('the stopwatch goes on after a reload (vB50)', back && again && again.sec < 7400, { back, again });
      await press('Reset');
      const reset = await has(v => v.text === '00:00');
      await press('Close timer');
      await reopen(); await sleep(400);
      ok('Reset gives 00:00, and a closed stopwatch stays closed (vB50)', reset && await c.ev(see) === null, reset);
      await c.ev((old ? `localStorage.setItem('inkleaf.tm',${JSON.stringify(old)});` : `localStorage.removeItem('inkleaf.tm');`) + `const {TM}=await import('/js/editor-consts.js');TM.type='pomodoro';TM.acc=0;TM.running=false;`);
      noErrors('the stopwatch');
    }
    // nothing left behind
    const left = await c.ev(`const u=await import('/js/util.js');const W=async f=>{for(let t=0;t<6000&&!f();t+=50)await new Promise(r=>setTimeout(r,50));await new Promise(r=>setTimeout(r,250));};const on=()=>{${edReady}},off=()=>{${edGone}};location.hash='#/';await W(off);const real=u.bus.on;let n=0;u.bus.on=(...x)=>{n++;const off=real.apply(u.bus,x);let z=false;return()=>{if(!z){z=true;n--;}return off();};};for(let i=0;i<3;i++){location.hash='#/d/${id}';await W(on);location.hash='#/x'+i;await W(off);}const a=n;location.hash='#/d/${id}';await W(on);location.hash='#/y';await W(off);u.bus.on=real;return n-a`);
    ok('opening notebooks leaves nothing behind', left === 0, `${left} listeners per visit`);
    const assetReads = await c.ev(`${E.D}const S=await import('/js/sync.js'),U=await import('/js/util.js');
      if(!window.PDFLib)await new Promise((r,j)=>{const s=document.createElement('script');s.src='/vendor/pdf-lib.min.js';s.onload=r;s.onerror=j;document.head.append(s);});
      const pd=await PDFLib.PDFDocument.create();for(let i=0;i<39;i++)pd.addPage([300,400]);const pdfBytes=await pd.save();
      await D.db.put('assets',{id:'shared_pdf_test',mime:'application/pdf',name:'s.pdf',data:pdfBytes.buffer.slice(pdfBytes.byteOffset,pdfBytes.byteOffset+pdfBytes.byteLength),modified:Date.now()},true);
      const makeBig=async t=>{const d=await D.createDoc({title:t});const ps=[];for(let i=0;i<39;i++){const p=D.newPage(d.id,{w:d.w,h:d.h,pdf:{a:'shared_pdf_test',i}});ps.push(p);d.pages.push(p.id);}await D.db.putMany('pages',ps);d.thumb='data:image/gif;base64,R0lGODlhAQABAAAAACw=';d.modified=Date.now();await D.db.put('docs',d);return d.id;};
      const d1=await makeBig('PDF A'),d2=await makeBig('PDF B');
      const realGet=D.db.get;let reads=0;D.db.get=(s,k)=>{if(s==='assets'&&k==='shared_pdf_test')reads++;return realGet(s,k);};
      location.hash='#/d/'+d1;await new Promise(r=>setTimeout(r,800));
      const tabB=[...document.querySelectorAll('.tabs .tab')].find(t=>t.title==='PDF B'||t.textContent.includes('PDF B'));
      if(tabB)tabB.click();else location.hash='#/d/'+d2;
      await new Promise(r=>setTimeout(r,800));
      const tabA=[...document.querySelectorAll('.tabs .tab')].find(t=>t.title==='PDF A'||t.textContent.includes('PDF A'));
      const clickedTab=!!tabA;
      if(tabA)tabA.click();else location.hash='#/d/'+d1;
      await new Promise(r=>setTimeout(r,800));
      D.db.get=realGet;
      const cfU=S.updateCfUsageFromServer(10,100000,true,10,[{me:true,label:'You',cfCalls:9}]);
      return {reads,clickedTab,okCf:cfU.users[0].cfCalls>=cfU.calls&&cfU.totalCalls>=cfU.users[0].cfCalls};`);
    // At most one read by the sync (readyAssets) and one by the PDF renderer (pdfDoc), whatever the page count and tab switches.
    ok('switching multi-page PDF tabs avoids repeated asset reads', assetReads.clickedTab && assetReads.reads <= 2 && assetReads.okCf, assetReads);
    await c.ev(`(await import('/js/sync.js')).openSettings()`); await sleep(700);
    ok('Settings opens', await c.ev(`return !!document.querySelector('dialog')`));
    ok('Settings shows the top account card', await c.ev(`return !!document.querySelector('dialog .account-card')`));
    await c.ev(`document.querySelector('dialog .modal-head .ic')?.click();await new Promise(r=>setTimeout(r,200));${E.D}const S=await import('/js/sync.js');await D.db.setMeta('cloud',{token:'111.fake',email:'owner@test.local'});S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));await S.initSync();await S.openSettings();`); await sleep(500);
    ok('Settings shows Sign out prominently when signed in', await c.ev(`return [...document.querySelectorAll('dialog .account-card button')].some(b=>b.textContent.trim()==='Sign out')`));
    // 2026-11-27: the old count (requests, 9%) looked fine while the real limit, rows read, had run out. The meter shows
    // Cloudflare's own figures, "not known" for a missing one, and one message per level per day.
    const mt = await c.ev(`const S=await import('/js/sync.js');localStorage.removeItem('inkleaf.meterWarned');
      const day=new Date().toISOString().slice(0,10),toasts=()=>[...document.querySelectorAll('#toasts .toast')].map(t=>t.textContent);
      S._setHttp(async u=>new Response(JSON.stringify(String(u).endsWith('/meter')?{ok:true,day,at:Date.now(),limits:{rowsRead:5e6,rowsWritten:1e5,requests:1e5},used:{rowsRead:2.6e6,rowsWritten:null,requests:9140},problems:{rows:'x'}}:{items:[]}),{status:200,headers:{'Content-Type':'application/json'}}));
      await S.readMeter();await new Promise(r=>setTimeout(r,100));
      const box=document.querySelector('dialog .meter'),text=box?box.textContent:'',t1=toasts().filter(t=>t.includes('Cloudflare')).length;
      await S.readMeter();await new Promise(r=>setTimeout(r,100));
      const t2=toasts().filter(t=>t.includes('Cloudflare')).length,mid=!!box.querySelector('.usage-fill.mid');
      S._setHttp(async u=>new Response(String(u).endsWith('/meter')?'{"ok":false,"why":"no-key","limits":{}}':'{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));
      await S.readMeter();const none=box.textContent;
      S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));
      return {text,t1,t2,mid,none,msg:toasts().find(t=>t.includes('52%'))||''};`);
    ok('Settings shows Cloudflare\'s own limit figures', mt.text.includes('2.6M of 5M (52%)') && mt.text.includes('9,140 of 100k') && mt.mid, mt.text);
    ok('a figure Cloudflare did not give is "not known", never a guess', /Rows written\s*not known/.test(mt.text) && (mt.none.match(/not known/g) || []).length === 3, mt.none);
    ok('one message at 50%, not repeated', mt.t1 === 1 && mt.t2 === 1 && /52% of today's free rows read/.test(mt.msg), mt);
    // Annotated PDFs in Google Drive (owner, 2026-11-27: "it is very important"). A pretend Drive records what arrives.
    const an = await c.ev(`${E.D}const S=await import('/js/sync.js'),U=await import('/js/util.js');
      document.querySelector('dialog .modal-head .ic')?.click();location.hash='#/';await new Promise(r=>setTimeout(r,600));
      localStorage.setItem('inkleaf.annotated','on');
      const files=new Map(),log=[];let nid=0;
      const J=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
      S._setHttp(async(u,o={})=>{u=String(u);const m=o.method||'GET';
        if(u.endsWith('/google-token'))return J({access_token:'gt',exp:Date.now()+3e6});
        if(!u.startsWith('https://www.googleapis.com'))return J({items:[]});
        const url=new URL(u),q=url.searchParams.get('q')||'';
        if(url.pathname==='/drive/v3/files'&&m==='GET'){
          if(url.searchParams.get('spaces')==='appDataFolder')return J({files:[]});
          let list=[...files.values()].filter(f=>!f.trashed);
          const pm=/'([^']+)' in parents/.exec(q);if(pm)list=list.filter(f=>(f.parents||[]).includes(pm[1]));
          const am=/key='inkleaf' and value='([^']+)'/.exec(q);if(am)list=list.filter(f=>f.appProperties&&f.appProperties.inkleaf===am[1]);
          return J({files:list.map(f=>({id:f.id,name:f.name,appProperties:f.appProperties}))});}
        if(url.pathname==='/drive/v3/files'&&m==='POST'){const f={id:'f'+(++nid),...JSON.parse(o.body)};files.set(f.id,f);return J({id:f.id});}
        const up=/^\\/upload\\/drive\\/v3\\/files(?:\\/(\\w+))?$/.exec(url.pathname);
        if(up){const t=await o.body.text(),meta=JSON.parse(t.split('\\r\\n\\r\\n')[1].split('\\r\\n--')[0]),pdf=t.includes('%PDF-');
          if(!(meta.appProperties&&meta.appProperties.inkleafDoc))return J({id:'x'+(++nid)});
          if(up[1]){const f=files.get(up[1]);Object.assign(f,meta,{pdf});log.push('update:'+f.name);return J({id:f.id});}
          const f={id:'f'+(++nid),...meta,pdf};files.set(f.id,f);log.push('new:'+f.name);return J({id:f.id});}
        const pm=/^\\/drive\\/v3\\/files\\/(\\w+)$/.exec(url.pathname);
        if(pm&&m==='PATCH'){const f=files.get(pm[1]),b=JSON.parse(o.body);if(f&&f.appProperties&&f.appProperties.inkleafDoc){Object.assign(f,b);log.push((b.trashed?'trash:':'rename:')+f.name);}return J({id:pm[1]});}
        return J({items:[]});});
      await S.initSync();
      const fo=await D.createFolder('Law'),d=await D.createDoc({title:'Crimes',folderId:fo.id}),p=(await D.db.byDoc(d.id))[0];
      p.items=[{id:'s1',t:'s',tool:'pen',c:'#1d4e89',w:2,p:[60,80,.5,120,140,.5,200,110,.5],z:1}];p.modified=Date.now();await D.db.put('pages',p);
      const mine=()=>[...files.values()].filter(f=>f.appProperties&&f.appProperties.inkleafDoc===d.id&&!f.trashed);
      const mineLog=()=>log.filter(l=>/Crimes/.test(l));
      const steps=[];let sendBar='';const offSt=U.bus.on('annotated',a=>{if(a.step)steps.push(a.step+':'+a.pg+'/'+a.pgs);});
      await S.annotatedPass({now:true});offSt();
      const f1=mine()[0]||{},folder=files.get((f1.parents||[])[0])||{},top=files.get((folder.parents||[])[0])||{};
      const first={n:mine().length,name:f1.name,pdf:f1.pdf,folder:folder.name,top:top.name};
      await S.annotatedPass({now:true});const again=mineLog().length;
      p.items.push({id:'s2',t:'s',tool:'pen',c:'#b23a48',w:2,p:[60,300,.5,160,320,.5,260,300,.5],z:2});p.modified=Date.now()+5;await D.db.put('pages',p);
      await S.annotatedPass({now:true});const changed={log:mineLog().slice(),n:mine().length,same:(mine()[0]||{}).id===f1.id};
      fo.name='Law IPC';fo.modified=Date.now();await D.db.put('folders',fo);
      await S.annotatedPass({now:true});const renamed={log:mineLog().slice(),name:(mine()[0]||{}).name};
      U.bus.emit('editor-open',d.id,[]);await new Promise(r=>setTimeout(r,50));
      p.items.push({id:'s3',t:'s',tool:'pen',c:'#000000',w:2,p:[60,400,.5,90,420,.5],z:3});p.modified=Date.now()+9;await D.db.put('pages',p);
      const before=log.length;await S.annotatedPass({now:true});const whileOpen=log.length-before;
      U.bus.emit('editor-close',d.id);
      const dd=await D.db.get('docs',d.id);dd.trashed=Date.now();dd.modified=Date.now();await D.db.put('docs',dd);
      await S.annotatedPass({now:true});const binned=mine().length;
      const big=await D.createDoc({title:'Huge'}),bp=(await D.db.byDoc(big.id))[0];bp.items=[{id:'h1',t:'s',tool:'pen',c:'#000000',w:2,p:[60,80,.5,90,90,.5],z:1}];bp.modified=Date.now()+20;await D.db.put('pages',bp);
      const hugeLog=()=>log.filter(l=>/Huge/.test(l)).length;
      localStorage.setItem('inkleaf.annCrashed',JSON.stringify({[big.id]:{e:bp.modified,n:2}}));
      await S.annotatedPass({now:true});const crash={skipped:hugeLog()===0,note:S.annotatedStatus().crashed};
      await S.openSettings();await new Promise(r=>setTimeout(r,300));
      const cbox=document.querySelector('dialog .annotated');crash.box=cbox?.textContent||'';
      const tryBtn=[...(cbox?.querySelectorAll('.ann-crashed button')||[])].find(b=>b.textContent==='Try again');
      document.querySelector('dialog .modal-head .ic')?.click();await new Promise(r=>setTimeout(r,200));
      crash.button=!!tryBtn;await S.annRetry();crash.retried=hugeLog()===1&&!localStorage.getItem('inkleaf.annCrashed');
      localStorage.setItem('inkleaf.annCrashed',JSON.stringify({[big.id]:{e:bp.modified,n:2}}));
      bp.modified=Date.now()+40;await D.db.put('pages',bp);await S.annotatedPass({now:true});crash.newWriting=hugeLog()===2;
      localStorage.removeItem('inkleaf.annCrashed');
      // closing or reloading Inkleaf on purpose says goodbye first: not counted as a crash
      localStorage.setItem('inkleaf.annTrying',JSON.stringify({id:big.id,e:1}));dispatchEvent(new PageTransitionEvent('pagehide'));
      crash.goodbye=localStorage.getItem('inkleaf.annTrying')===null;
      await S.openSettings();await new Promise(r=>setTimeout(r,300));
      const box=document.querySelector('dialog .annotated')?.textContent||'';
      localStorage.setItem('inkleaf.annotated','off'); // the rest of the check has no Drive
      S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));
      const count=JSON.parse(localStorage.getItem('inkleaf.annCount')||'{}');
      return {first,again,changed,renamed,whileOpen,binned,crash,box,count,steps};`);
    ok('while a notebook is made, its pages are counted, then it is sent', an.steps.includes('making:1/1') && an.steps[an.steps.length - 1] === 'sending:1/1', an.steps);
    ok('each notebook arrives in Drive as a PDF with its writing, in Inkleaf > Annotated PDFs, named after its folder',
      an.first.n === 1 && an.first.pdf && an.first.name === 'Law - Crimes.pdf' && an.first.folder === 'Annotated PDFs' && an.first.top === 'Inkleaf', an.first);
    ok('nothing is sent again while the notebook is unchanged', an.again === 1, an);
    ok('new writing replaces the same Drive file (no second copy)', an.changed.log.join() === 'new:Law - Crimes.pdf,update:Law - Crimes.pdf' && an.changed.n === 1 && an.changed.same, an.changed);
    ok('a renamed folder only renames the file', an.renamed.log.length === 3 && an.renamed.log[2] === 'rename:Law IPC - Crimes.pdf' && an.renamed.name === 'Law IPC - Crimes.pdf', an.renamed);
    ok('nothing is made while a notebook is open', an.whileOpen === 0, an);
    ok('a binned notebook\'s copy goes to the Drive bin', an.binned === 0, an);
    ok('a notebook that closed Inkleaf twice while being made is left out, until new writing', an.crash.skipped && an.crash.note === 1 && an.crash.newWriting, an.crash);
    ok('Settings names a left-out notebook, and "Try again" makes it', /Left out on this device: "Huge"/.test(an.crash.box) && an.crash.button && an.crash.retried && !/another device, such as/.test(an.crash.box), an.crash);
    ok('closing Inkleaf on purpose is not counted as a crash', an.crash.goodbye, an.crash);
    ok('Settings shows the annotated PDFs switch and progress (and no stray "null")', an.box.includes('Annotated PDFs in Google Drive') && /Up to date/.test(an.box) && !/null/.test(an.box), an.box);
    ok('Settings says how many notebooks are in Google Drive, of how many', /In Google Drive: (all \d+ notebooks?, up to date|\d+ of \d+ notebooks? up to date)/.test(an.box) && /^\d+$/.test(String(an.count.all)) && an.count.inDrive <= an.count.all, { box: an.box, count: an.count });
    // 2026-11-28 owner's Drive test: the journal page's date and headings were missing from the PDF (only lines and dots).
    const jw = await c.ev(`const {buildPdf}=await import('/js/export.js'),{openPdf}=await import('/js/pdfrender.js');
      const pg=(id,t,day)=>({id,docId:'jx',w:595,h:842,template:t,day,paper:'white',items:[]});
      const blob=await buildPdf({title:'J'},[pg('j1','focus','2026-11-28'),pg('j2','ruled')]);
      const pdf=await openPdf(new Uint8Array(await blob.arrayBuffer()));
      const ink=async(n,x,y,w,h)=>{const p=await pdf.getPage(n),v=p.getViewport({scale:2}),cv=document.createElement('canvas');cv.width=v.width;cv.height=v.height;
        await p.render({canvasContext:cv.getContext('2d'),viewport:v}).promise;const d=cv.getContext('2d').getImageData(x*2,y*2,w*2,h*2).data;
        let k=0;for(let i=0;i<d.length;i+=4)if(d[i]<185&&d[i+1]<185&&d[i+2]<185)k++;cv.width=cv.height=0;return k;};
      return {date:await ink(1,36,28,200,18),head:await ink(1,28,58,150,12),round:await ink(1,28,290,40,14),plain:await ink(2,36,28,200,18)};`);
    ok('a journal page in the PDF keeps its date, headings and Pomodoro rounds', jw.date > 40 && jw.head > 20 && jw.round > 5 && jw.plain === 0, jw);
    // vB36 (owner: "save these in Google Drive and create a link of each ... once someone opens the PDF in Adobe Reader or a browser, it can be played")
    const vk = await c.ev(`${E.D}const S=await import('/js/sync.js'),X=await import('/js/export.js'),V=await import('/js/voice.js'),{openPdf}=await import('/js/pdfrender.js');
      const files=new Map(),log=[],other=[],was=[...document.querySelectorAll('dialog')].map(x=>x.querySelector('h2')?.textContent);document.querySelectorAll('dialog .modal-head .ic').forEach(b=>b.click());let nid=0,down=false;const J=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}});
      S._setHttp(async(u,o={})=>{u=String(u);const m=o.method||'GET';
        if(u.endsWith('/google-token'))return J({access_token:'gt',exp:Date.now()+3e6});
        if(!u.startsWith('https://www.googleapis.com'))return J({items:[]});
        if(down)return J({},500);
        const url=new URL(u),q=url.searchParams.get('q')||'',P=url.pathname;
        if(P==='/drive/v3/files'&&m==='GET'){if(url.searchParams.get('spaces')==='appDataFolder')return J({files:[]});
          let l=[...files.values()].filter(f=>!f.trashed);const pm=/'([^']+)' in parents/.exec(q);if(pm)l=l.filter(f=>(f.parents||[]).includes(pm[1]));
          const am=/key='inkleaf' and value='([^']+)'/.exec(q);if(am)l=l.filter(f=>f.appProperties&&f.appProperties.inkleaf===am[1]);return J({files:l});}
        if(P==='/drive/v3/files'&&m==='POST'){const f={id:'v'+(++nid),...JSON.parse(o.body)};files.set(f.id,f);return J({id:f.id});}
        const up=/^\\/upload\\/drive\\/v3\\/files(?:\\/(\\w+))?$/.exec(P);
        if(up){const t=await o.body.text(),meta=JSON.parse(t.split('\\r\\n\\r\\n')[1].split('\\r\\n--')[0]),id=up[1]||'v'+(++nid),f=Object.assign(files.get(id)||{id,permissions:[]},meta,{bytes:o.body.size,type:/Content-Type: (audio[^\\r]*)/.exec(t)?.[1]});files.set(id,f);if((meta.appProperties||{}).inkleafVoice)log.push((up[1]?'update ':'new ')+id);else other.push([meta.name,meta.parents]);return J({id});}
        const pm=/^\\/drive\\/v3\\/files\\/(\\w+)(\\/permissions)?(?:\\/(\\w+))?$/.exec(P),f=pm&&files.get(pm[1]);
        if(!f)return J({},404);
        if(pm[2]&&m==='POST'){f.permissions.push({id:'anyoneWithLink',...JSON.parse(o.body)});log.push('open '+f.id);return J({id:'anyoneWithLink'});}
        if(pm[2]&&m==='DELETE'){f.permissions=f.permissions.filter(p=>p.id!==pm[3]);log.push('close '+f.id);return new Response(null,{status:204});}
        if(m==='PATCH'){Object.assign(f,JSON.parse(o.body));if(f.trashed)log.push('bin '+f.id);return J({id:f.id});}
        return J(f);});
      const wait=async(fn,ms=8000)=>{for(const t=Date.now();Date.now()-t<ms;){const x=await fn();if(x)return x;await new Promise(r=>setTimeout(r,40));}return null;};
      // a recording of 60 seconds in pieces of 5, like the iPad's; a marked part of it; one whose sound is not here
      const box=(t,...k)=>{const n=8+k.reduce((s,x)=>s+x.length,0),o=new Uint8Array(n);new DataView(o.buffer).setUint32(0,n);[...t].forEach((ch,i)=>o[4+i]=ch.charCodeAt(0));let p=8;for(const x of k){o.set(x,p);p+=x.length;}return o;};
      const u32=(...a)=>{const o=new Uint8Array(a.length*4),v=new DataView(o.buffer);a.forEach((x,i)=>v.setUint32(i*4,x));return o;};
      const parts=[box('ftyp',u32(1)),box('moov',box('trak',box('mdia',box('mdhd',u32(0,0,0,1000,0)))))];for(let i=0;i<12;i++)parts.push(box('moof',box('traf',box('tfdt',u32(0,i*5000)))),box('mdat',new Uint8Array(1000)));
      const snd=await new Blob(parts).arrayBuffer(),sid='vlsnd'+Date.now();await D.db.put('assets',{id:sid,mime:'audio/mp4',name:'Voice note',data:snd,modified:Date.now()});
      const d=await D.createDoc({title:'Wetlands'}),pg=(await D.db.byDoc(d.id))[0];
      pg.items=[['vl1','Ramsar',{}],['vl2','Part',{from:20,to:30}],['vl3','Far',{a:'nosuchsound'}],['vl4','Secret',{}]].map(([id,s,more],i)=>({id,t:'vo',x:60,y:80+i*60,w:90,h:24,c:'#a5d8ff',s,d:more.to?10:60,ra:sid,a:sid,z:i+1,m:Date.now(),...more}));
      pg.modified=Date.now();await D.db.put('pages',pg);
      const dlg=()=>[...document.querySelectorAll('dialog')].pop(),rows=()=>[...(dlg()?.querySelectorAll('.vl-row')||[])],btn=t=>[...(dlg()?.querySelectorAll('button')||[])].find(b=>b.textContent===t);
      const items=async()=>Object.fromEntries((await D.db.byDoc(d.id))[0].items.map(i=>[i.id,i]));
      const real=URL.createObjectURL;let pdf=null;URL.createObjectURL=b=>{if(b.type==='application/pdf')pdf=b;return real.call(URL,b);};
      const run=async tick=>{pdf=null;const done=X.exportFlow(d.id);await wait(()=>rows().length);const before=rows().map(r=>[r.querySelector('input').checked,r.querySelector('input').disabled,r.textContent]);
        for(const n of tick){rows()[n].querySelector('input').click();}btn('Make the PDF').click();await done;await wait(()=>btn('Download'));btn('Download')?.click();await wait(()=>pdf);
        await wait(()=>!document.querySelector('dialog'));const P=await openPdf(new Uint8Array(await pdf.arrayBuffer()));
        return {before,links:(await (await P.getPage(1)).getAnnotations()).filter(a=>a.subtype==='Link').map(a=>[a.url,Math.round(a.rect[0]),Math.round(pg.h-a.rect[3])])};};
      const out={other,was};
      out.none=await run([]);out.noneLog=log.slice();
      out.first=await run([0,1]);out.log1=log.slice();const it1=await items();out.lk=[it1.vl1.lk,it1.vl2.lk,it1.vl4.lk];
      const f1=files.get(it1.vl1.lk)||{},f2=files.get(it1.vl2.lk)||{};out.f=[f1.name,f1.type,f1.permissions,files.get((f1.parents||[])[0])?.name,f1.bytes,f2.bytes,snd.byteLength];
      out.second=await run([]);out.log2=log.slice(out.log1.length);
      // a big book gets its writing added at the end: the link is there too, in the same place, beside the book's own link
      await (await import('/js/util.js')).loadScript('vendor/pdf-lib.min.js');const L=window.PDFLib,bk=await L.PDFDocument.create();bk.addPage([400,600]);bk.addPage([400,600]);
      bk.getPage(0).node.addAnnot(bk.context.register(bk.context.obj({Type:'Annot',Subtype:'Link',Rect:[50,490,250,530],Border:[0,0,0],Dest:[bk.getPage(1).ref,'Fit']})));
      const bb=await bk.save(),aid='vlbook'+Date.now();await D.db.put('assets',{id:aid,mime:'application/pdf',name:'b.pdf',data:bb.buffer.slice(0),modified:Date.now()});
      const bp=[{id:'b1',w:440,h:630,pm:{l:20,t:10,r:20,b:20},pdf:{a:aid,i:0},items:[{...it1.vl1,x:100,y:50}]}],url=new Map([['vl1','https://drive.google.com/file/d/x/view']]),look=async min=>{X._setAppendMin(min);const b=await X.buildPdf({title:'B'},bp,null,null,url);X._setAppendMin(40*1048576);const P=await openPdf(new Uint8Array(await b.arrayBuffer())),p=await P.getPage(1),an=(await p.getAnnotations()).filter(a=>a.subtype==='Link');
        const u=an.find(a=>a.url);return {n:an.length,at:u&&[Math.round(u.rect[0]-p.view[0]),Math.round(p.view[3]-u.rect[3])]};};
      out.big=await look(1);out.usual=await look(Infinity);
      // "Stop link": nobody can open it any more, then the copy goes to the bin. Without Drive it is kept and tried again.
      const done=X.exportFlow(d.id);await wait(()=>rows().length);down=true;let n=log.length;rows()[0].querySelector('.btn').click();await wait(async()=>!(await items()).vl1.lk);await wait(()=>localStorage.getItem('inkleaf.voiceUnlink'));out.waits=log.length===n;
      down=false;await S.sweepVoiceLinks();out.stopped=log.slice(n);out.open1=(f1.permissions||[]).length;out.left=localStorage.getItem('inkleaf.voiceUnlink');
      dlg().querySelector('.modal-head .ic').click();await done;out.closed=!document.querySelector('dialog');
      // deleting the voice note ends its link; nothing else is touched
      n=log.length;out.nothing=await S.sweepVoiceLinks();await V.changeItem(d.id,pg.id,'vl2',()=>null);out.swept=await S.sweepVoiceLinks();out.log3=log.slice(n);
      // Drive does not answer: the PDF is not made without asking
      down=true;const d2=X.exportFlow(d.id);await wait(()=>rows().length);rows().find(r=>/Secret/.test(r.textContent)).querySelector('input').click();btn('Make the PDF').click();out.asks=!!await wait(()=>dlg()&&/Some links are missing/.test(dlg().textContent));
      btn('Cancel')?.click();await d2;down=false;out.noPdf=!btn('Download');out.noLk=!(await items()).vl4.lk;
      URL.createObjectURL=real;localStorage.removeItem('inkleaf.voiceLinks');document.querySelector('dialog .modal-head .ic')?.click();
      S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));
      return out;`);
    const lk1 = vk.lk || [];
    ok('a PDF with voice notes asks which get a link: nothing is ticked, nothing goes to Drive by itself, a sound that is not here cannot be ticked',
      vk.none.before.length === 4 && vk.none.before.every(b => !b[0]) && vk.none.before.map(b => b[1]).join() === 'false,false,true,false' && vk.none.links.length === 0 && vk.noneLog.length === 0 && vk.other.every(x => (x[1] || [])[0] === 'appDataFolder' || /\.pdf$/.test(x[0])), { none: vk.none, log: vk.noneLog, other: vk.other });
    ok('a ticked recording is copied to Drive, opened for everyone with the link, and its sign in the PDF is that link; a marked part gives only that part',
      vk.log1.join() === `new ${lk1[0]},open ${lk1[0]},new ${lk1[1]},open ${lk1[1]}` && !lk1[2] && vk.first.links.map(x => x[0]).join() === `https://drive.google.com/file/d/${lk1[0]}/view,https://drive.google.com/file/d/${lk1[1]}/view`
      && Math.abs(vk.first.links[0][1] - 60) < 8 && Math.abs(vk.first.links[0][2] - 80) < 8 && vk.f[0] === 'Wetlands - Ramsar (1.00).m4a' && vk.f[1] === 'audio/mp4' && vk.f[2].length === 1 && vk.f[2][0].role === 'reader' && vk.f[3] === 'Shared recordings' && vk.f[5] < vk.f[6] / 2, vk);
    ok('the next PDF has the same links and sends nothing again', vk.second.before.map(b => b[0]).join() === 'true,true,false,false' && vk.log2.length === 0 && JSON.stringify(vk.second.links) === JSON.stringify(vk.first.links), { s: vk.second, log: vk.log2 });
    ok('a big book has the link in the same place, beside the book\'s own link', vk.big.n === 2 && vk.usual.n === 1 && vk.big.at.join() === vk.usual.at.join(), { big: vk.big, usual: vk.usual });
    ok('"Stop link" closes the copy for everyone, then bins it; without Drive it is tried again later', vk.waits && vk.stopped.join() === `close ${lk1[0]},bin ${lk1[0]}` && vk.open1 === 0 && !vk.left && vk.closed, vk);
    ok('deleting a voice note ends its link, and no other', vk.nothing === 0 && vk.swept === 1 && vk.log3.join() === `close ${lk1[1]},bin ${lk1[1]}`, vk);
    ok('when Drive does not answer, the PDF is not made without asking', vk.asks && vk.noPdf && vk.noLk, vk);
    // Owner, 2026-11-28: a big book's annotated PDF crashed Chrome (Out of Memory). Big books now get the writing added
    // to the end of their own file (pdfappend.js). It must look the same as the usual way, page for page.
    const ap = await c.ev(`const E=await import('/js/export.js'),{openPdf}=await import('/js/pdfrender.js'),{db}=await import('/js/db.js'),U=await import('/js/util.js');
      await U.loadScript('vendor/pdf-lib.min.js');const L=window.PDFLib;
      const d=await L.PDFDocument.create(),font=await d.embedFont(L.StandardFonts.HelveticaBold);
      for(let i=0;i<3;i++){const p=d.addPage([400,600]);p.drawRectangle({x:30,y:60,width:340,height:420,color:L.rgb(.85,.9,1)});
        p.drawText('Book page '+(i+1),{x:50,y:500,size:30,font});p.drawLine({start:{x:0,y:0},end:{x:400,y:600},thickness:4});
        if(i===1)p.setRotation(L.degrees(90));if(i===2)p.setCropBox(20,30,300,400);}
      d.getPage(0).node.addAnnot(d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[50,490,250,530],Border:[0,0,0],Dest:[d.getPage(2).ref,'Fit']})));
      const book=await d.save();const aid='apbook'+Date.now();await db.put('assets',{id:aid,mime:'application/pdf',name:'b.pdf',data:book.buffer.slice(0),modified:Date.now()});
      const ink=(id,x)=>[{id,t:'s',tool:'pen',c:'#b23a48',w:3,p:[x,80,.5,x+60,140,.5,x+120,90,.5],z:1},{id:id+'h',t:'s',tool:'hl',c:'#f5d90a',w:14,p:[40,300,.5,200,300,.5],z:2}];
      const pages=[{id:'p1',w:400,h:600,pdf:{a:aid,i:0},items:ink('a',60)},{id:'p2',w:595,h:842,template:'focus',day:'2026-11-28',paper:'white',items:ink('b',90)},
        {id:'p3',w:600,h:400,pdf:{a:aid,i:1},items:ink('c',120)},{id:'p4',w:340,h:410,pm:{l:20,t:20,r:40,b:20},pdf:{a:aid,i:2},items:ink('d',30)},{id:'p5',w:400,h:600,pdf:{a:aid,i:0},items:[]}];
      E._setAppendMin(1);const nb=await E.buildPdf({title:'Big'},pages);E._setAppendMin(Infinity);const ob=await E.buildPdf({title:'Big'},pages);E._setAppendMin(40*1048576);
      const nbytes=new Uint8Array(await nb.arrayBuffer());let kept=nbytes.length>book.length;for(let i=0;kept&&i<book.length;i++)if(nbytes[i]!==book[i])kept=false;
      const added=nbytes.length-book.length; // (pdf.js takes the bytes it is given)
      const A=await openPdf(nbytes),B=await openPdf(new Uint8Array(await ob.arrayBuffer()));
      const shot=async(P,n)=>{const p=await P.getPage(n),v=p.getViewport({scale:1}),cv=document.createElement('canvas');cv.width=Math.round(v.width);cv.height=Math.round(v.height);
        await p.render({canvasContext:cv.getContext('2d'),viewport:v}).promise;const r={w:cv.width,h:cv.height,d:cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data};cv.width=cv.height=0;return r;};
      const diffs=[];for(let n=1;n<=Math.min(A.numPages,B.numPages);n++){const a=await shot(A,n),b=await shot(B,n);
        if(a.w!==b.w||a.h!==b.h){diffs.push('size '+a.w+'x'+a.h+' vs '+b.w+'x'+b.h);continue;}
        let bad=0,inked=0;for(let i=0;i<a.d.length;i+=4){const e=Math.abs(a.d[i]-b.d[i])+Math.abs(a.d[i+1]-b.d[i+1])+Math.abs(a.d[i+2]-b.d[i+2]);if(e>90)bad++;if(a.d[i]+a.d[i+1]+a.d[i+2]<600)inked++;}
        diffs.push(+(100*bad/(a.w*a.h)).toFixed(2)+'% differ, '+(100*inked/(a.w*a.h)).toFixed(0)+'% inked');}
      const links=(await (await A.getPage(1)).getAnnotations()).filter(x=>x.subtype==='Link').length;
      // vB22: pdfappend must not overwrite colliding ExtGState/XObject keys in the source PDF
      const dCol=await L.PDFDocument.create();const pCol=dCol.addPage([400,600]);
      pCol.drawRectangle({x:20,y:20,width:100,height:100,color:L.rgb(.2,.4,.8),opacity:0.4});
      const colBytes=await dCol.save(),colAid='col'+Date.now();
      await db.put('assets',{id:colAid,mime:'application/pdf',name:'col.pdf',data:colBytes.buffer.slice(0),modified:Date.now()});
      E._setAppendMin(1);
      const colOut=await E.buildPdf({title:'Col'},[{id:'cp1',w:400,h:600,pdf:{a:colAid,i:0},items:ink('c1',80)}]);
      E._setAppendMin(40*1048576);
      const colPdf=await openPdf(new Uint8Array(await colOut.arrayBuffer()));
      return {kept,added,pages:[A.numPages,B.numPages],diffs,links,colPages:colPdf.numPages};`);
    ok('a big book gets its writing added to the end of its own file (the book\'s bytes untouched)', ap.kept && ap.added > 0 && ap.added < 200000 && ap.colPages === 1, ap);
    ok('...and it looks the same as the usual way on every page (turned, cut, with margins, repeated, journal page between)',
      ap.pages[0] === 5 && ap.pages[1] === 5 && ap.diffs.length === 5 && ap.diffs.every(x => /^[0-9.]+% differ/.test(x) && parseFloat(x) < 1.5 && !/ 0% inked/.test(x)), ap);
    ok('...and the book\'s own link still works on its page', ap.links === 1, ap);
    // Owner, 2026-11-28: big files go to Drive in pieces that Drive joins; after a break only the rest is sent.
    const pc = await c.ev(`const S=await import('/js/sync.js'),M=await import('/js/meters.js');S._setPiece(1048576,10);const steps=[];
      const N=5.5*1048576|0,src=new Uint8Array(N);for(let i=0;i<N;i++)src[i]=(i*7+3)&255;
      const got=new Uint8Array(N);let have=0,puts=0,dropped=false,busy=false,asked=0,started=null;
      const R=(s,h,b)=>new Response(b??null,{status:s,headers:h||{}});
      S._setHttp(async(u,o={})=>{u=String(u);
        if(u.endsWith('/google-token'))return R(200,{'Content-Type':'application/json'},JSON.stringify({access_token:'gt',exp:Date.now()+3e6}));
        if(u.includes('uploadType=resumable')){started=JSON.parse(o.body);return R(200,{Location:'https://www.googleapis.com/upload/s/1'});}
        if(u==='https://www.googleapis.com/upload/s/1'){const cr=o.headers['Content-Range'];
          if(cr.startsWith('bytes */')){asked++;return have?R(308,{Range:'bytes=0-'+(have-1)}):R(308);}
          const [a,b]=/bytes (\\d+)-(\\d+)/.exec(cr).slice(1).map(Number),buf=new Uint8Array(await o.body.arrayBuffer());puts++;
          if(a!==have)return R(308,{Range:'bytes=0-'+(have-1)});
          if(a===2097152&&!dropped){dropped=true;got.set(buf.subarray(0,300000),a);have=a+300000;throw new TypeError('network gone');}
          if(dropped&&!busy){busy=true;return R(503);}
          got.set(buf,a);have=b+1;steps.push((M.driveNow()[0]||{}).done);
          return have===N?R(200,{'Content-Type':'application/json'},'{"id":"big1"}'):R(308,{Range:'bytes=0-'+b});}
        return R(200,{'Content-Type':'application/json'},'{"files":[]}');});
      const j=await S._driveUpload('big',new Blob([src]),'application/pdf','Big book');
      let same=have===N;for(let i=0;same&&i<N;i++)if(got[i]!==src[i])same=false;
      S._setPiece(8*1048576,1000);S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));
      const after=M.driveNow().length;
      return {id:j&&j.id,same,puts,asked,dropped,busy,name:started&&started.name,steps,after};`);
    ok('...and the progress bar follows it piece by piece, then goes away', pc.steps.length >= 4 && pc.steps.every((x, i) => !i || x >= pc.steps[i - 1]) && Math.max(...pc.steps) >= 5 * 1048576 && pc.after === 0, pc);
    // Owner, 2026-11-28: "its own data meter, speed meter, ram usage ... progress bar". Inkleaf counts its own bytes.
    const mtr = await c.ev(`const S=await import('/js/sync.js'),M=await import('/js/meters.js');M.resetData();
      const big=new Uint8Array(400*1024),back=new Uint8Array(300*1024);
      S._setHttp(async(u,o={})=>{await new Promise(r=>setTimeout(r,60));return new Response(o.body||!String(u).startsWith('https://x.test/')?'{"items":[]}':back,{status:200,headers:{'Content-Type':'application/octet-stream'}});}); // (only the test's own address gets the big answer: a sync request in the same moment counted 300 KB more)
      const r1=await S._http('https://x.test/blob/x',{method:'PUT',body:big}).catch(e=>e);
      const r2=await (await S._http('https://x.test/blob/y')).arrayBuffer().catch(()=>null);
      const sock={sent:[],l:{},send(d){this.sent.push(d);},addEventListener(t,f){this.l[t]=f;}};
      M.countSocket(sock).send('{"ping":1}');sock.l.message({data:'{"hello":1}'});
      const d=M.dataNow(),sp=M.speedNow();
      const stored=JSON.parse(localStorage.getItem('inkleaf.net')||'{}');dispatchEvent(new PageTransitionEvent('pagehide'));
      const kept=JSON.parse(localStorage.getItem('inkleaf.net')||'{}');
      await S.openSettings();await new Promise(r=>setTimeout(r,300));
      const box=document.querySelector('dialog .device-meters')?.textContent||'';
      M.setBadgeOn(true);const b=document.querySelector('.meter-badge'),badge={text:b?.textContent||'',pe:b?getComputedStyle(b).pointerEvents:''};
      M.setBadgeOn(false);badge.gone=!document.querySelector('.meter-badge');
      document.querySelector('dialog .modal-head .ic')?.click();
      S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));
      return {up:d.session.up,down:d.session.down,today:d.today,spUp:!!sp.up,spDown:!!sp.down,got:r2&&r2.byteLength,kept:kept.up,stored:stored.up||0,box,badge,r1:String(r1&&r1.message||'')};`);
    ok('the data meter counts what Inkleaf sends and receives (requests and the live connection)',
      mtr.up >= 400 * 1024 + 10 && mtr.up < 400 * 1024 + 2000 && mtr.down >= 300 * 1024 + 11 && mtr.down < 300 * 1024 + 2000 && mtr.got === 300 * 1024 && mtr.today.up === mtr.up, mtr);
    ok("...and keeps today's count on the device when Inkleaf closes", mtr.kept >= 400 * 1024, mtr);
    ok('the speed meter measures real transfers (no speed test)', mtr.spUp && mtr.spDown, mtr);
    ok('Settings shows data, speed and memory for this device (no "null", no "NaN")',
      /Data Inkleaf used on this device/.test(mtr.box) && /Today↑ \d+(\.\d+)? [KM]B sent/.test(mtr.box) && /Drawn pages/.test(mtr.box) && /Sending\d/.test(mtr.box) && !/null|NaN|undefined/.test(mtr.box), mtr.box);
    // Owner, 2026-11-28: "make available dropdown so that settings tab can be not so long like for signed in devices".
    const fold = await c.ev(`const S=await import('/js/sync.js');localStorage.removeItem('inkleaf.setOpen');const wait=ms=>new Promise(r=>setTimeout(r,ms));
      const st=()=>Object.fromEntries([...document.querySelectorAll('dialog details.set-sec')].map(d=>[d.dataset.sec,d.open]));
      const shut=async()=>{document.querySelector('dialog .modal-head .ic')?.click();await wait(150);};
      await S.openSettings();await wait(200);const first=st(),h1=document.querySelector('dialog .modal-body').scrollHeight;
      document.querySelector('dialog details[data-sec="device"] summary').click();await wait(80);const h2=document.querySelector('dialog .modal-body').scrollHeight;
      await shut();await S.openSettings();await wait(200);const again=st();
      const txt=document.querySelector('dialog .modal-body').textContent;await shut();localStorage.removeItem('inkleaf.setOpen');
      return {first,again,grew:h2-h1,nul:/null|NaN|undefined/.test(txt)};`);
    ok('Settings parts fold open and shut: only Live sync open at first, and what you open stays open next time',
      Object.keys(fold.first).length >= 7 && fold.first.sync === true && fold.first.look === false && fold.first.devices === false && fold.first.device === false && fold.first.allowed === false
      && fold.grew > 100 && fold.again.device === true && fold.again.backup === false && !fold.nul, fold);
    const lookRes = await c.ev(`const S=await import('/js/sync.js'),U=await import('/js/util.js');
      await S.openSettings();await new Promise(r=>setTimeout(r,200));
      document.querySelector('dialog details[data-sec="look"] summary')?.click();await new Promise(r=>setTimeout(r,80));
      [...document.querySelectorAll('dialog .look-box .chip')].find(b=>b.textContent.trim()==='Dark')?.click();
      [...document.querySelectorAll('dialog .look-box .chip')].find(b=>b.textContent.trim()==='Ocean')?.click();
      const dark={t:document.documentElement.dataset.theme,a:document.documentElement.dataset.accent};
      U.applyAppearance({theme:'auto',accent:'forest'});
      document.querySelector('dialog .modal-head .ic')?.click();
      return {dark,reset:{t:document.documentElement.dataset.theme||'',a:document.documentElement.dataset.accent||''}};`);
    ok('Settings > Appearance switches theme and accent colour live', lookRes.dark.t === 'dark' && lookRes.dark.a === 'ocean' && !lookRes.reset.t && !lookRes.reset.a, lookRes);
    const studioRes = await c.ev(`const S=await import('/js/sync.js'),DI=await import('/js/deepindex.js');
      await S.openSettings();await new Promise(r=>setTimeout(r,200));
      const deepCard=document.querySelector('dialog details[data-sec="deep"] .di-card');
      const cardBadge=deepCard?.querySelector('.di-badge')?.textContent||'';
      const openBtn=[...(deepCard?.querySelectorAll('button')||[])].find(b=>/Open Deep Indexing Studio/.test(b.textContent));
      openBtn?.click();
      for(let t=0;t<30&&!document.querySelector('dialog .di-studio');t++)await new Promise(r=>setTimeout(r,100));
      const st=document.querySelector('dialog .di-studio');
      const hero=!!st?.querySelector('.di-hero'),meter=!!st?.querySelector('.di-meter .di-bar .di-fill');
      const pills=st?.querySelectorAll('.di-pills .di-pill').length||0;
      const switches=st?.querySelectorAll('.di-switches input[type="checkbox"]').length||0;
      const boostCb=st?.querySelectorAll('.di-switches input[type="checkbox"]')[1];
      const beforeBoost=DI.getDeepPrefs().boost;
      if(boostCb){boostCb.checked=!beforeBoost;boostCb.dispatchEvent(new Event('change',{bubbles:true}));}
      const toggledBoost=DI.getDeepPrefs().boost;
      DI.setDeepPrefs({boost:beforeBoost});
      const dlgs=[...document.querySelectorAll('dialog')];
      dlgs[dlgs.length-1]?.querySelector('.modal-head .ic')?.click();
      await new Promise(r=>setTimeout(r,150));
      dlgs[0]?.querySelector('.modal-head .ic')?.click();
      return {cardBadge,hasStudio:!!st,hero,meter,pills,switches,beforeBoost,toggledBoost};`);
    ok('Deep Indexing Studio opens cleanly from Settings with meter, pills, switches, and zero errors',
      studioRes.cardBadge === '0 Cloudflare calls' && studioRes.hasStudio && studioRes.hero && studioRes.meter && studioRes.pills >= 4 && studioRes.switches === 4 && studioRes.toggledBoost === !studioRes.beforeBoost, studioRes);
    ok('the small on-screen meter shows the figures and lets taps and the pen through', /^Data today ↑/.test(mtr.badge.text) && /Pages /.test(mtr.badge.text) && mtr.badge.pe === 'none' && mtr.badge.gone, mtr.badge);
    ok('a big file goes to Drive in pieces, and after a break only the rest is sent', pc.id === 'big1' && pc.same && pc.dropped && pc.busy && pc.asked === 2 && pc.puts <= 9 && pc.name === 'a_big', pc);
    // v101 bug: each device pushed its own model choice, so "Auto" (or any choice) made on one device was undone by the next.
    const ms = await c.ev(`const S=await import('/js/sync.js');const H=await import('/js/hwsearch.js');const puts=[];
      const run=async(server,local)=>{if(local)localStorage.setItem('inkleaf.geminiModel',local);else localStorage.removeItem('inkleaf.geminiModel');puts.length=0;
        S._setHttp(async(u,o)=>{if(o&&o.method==='PUT')puts.push(JSON.parse(o.body));return new Response(JSON.stringify({geminiKey:'',geminiModel:server}),{status:200,headers:{'Content-Type':'application/json'}});});
        await S.syncUserSettings();await new Promise(r=>setTimeout(r,50));return {local:localStorage.getItem('inkleaf.geminiModel'),puts:puts.map(p=>p.geminiModel).filter(Boolean)};};
      const a=await run('auto','gemini-3.8-flash'),b=await run('gemini-3.7-flash','gemini-3.8-flash'),d=await run('','gemini-3.8-flash');
      H.setHwModel('auto');S._setHttp(async()=>new Response('{"items":[]}',{status:200,headers:{'Content-Type':'application/json'}}));return {a,b,d};`);
    ok('AI model chosen on another device wins (Auto too); this device sends its own only when the server has none',
      ms.a.local === null && !ms.a.puts.length && ms.b.local === 'gemini-3.7-flash' && !ms.b.puts.length && ms.d.local === 'gemini-3.8-flash' && ms.d.puts[0] === 'gemini-3.8-flash', ms);
    await c.ev(`document.querySelector('dialog .modal-head .ic')?.click();await (await import('/js/sync.js')).signOut();`);
    noErrors('Settings');
  });

  if (API && want('devices')) await section('two devices', async () => {
    console.log('   ...two devices (under a minute)');
    c.log('Two devices (under a minute)', 'h');
    c.errors.length = 0;
    const me = '5' + Date.now(), run = fresh(); // a new account and new devices
    const s1 = await auth(me, 'owner'), s2 = await auth(me, 'owner'), guest = await auth('6' + Date.now(), 'friend');
    await c.size(1400, 800);
    await c.go(`${WEB}/privacy.html`, 800);
    const seed = (p, s) => c.ev(`const o=indexedDB.open('inkleaf-${p}',1);await new Promise((r,j)=>{o.onupgradeneeded=()=>{const d=o.result;for(const n of ['folders','docs','assets'])d.createObjectStore(n,{keyPath:'id'});d.createObjectStore('pages',{keyPath:'id'}).createIndex('docId','docId');d.createObjectStore('meta',{keyPath:'k'});};o.onsuccess=r;o.onerror=j;});const t=o.result.transaction('meta','readwrite');t.objectStore('meta').put({k:'cloud',v:${JSON.stringify(s)}});t.objectStore('meta').put({k:'cloudServer',v:'${API}'});await new Promise(r=>t.oncomplete=r);o.result.close();`);
    await seed('da' + run, s1); await seed('db' + run, s2); await seed('dg' + run, guest);
    await c.ev(`document.body.innerHTML='<iframe id=a style="width:49%;height:760px"></iframe><iframe id=b style="width:49%;height:760px"></iframe>';a.src='/?profile=da${run}';b.src='/?profile=db${run}';`);
    const on = (f, x) => c.ev(`const w=document.getElementById('${f}').contentWindow;return await w.eval(${JSON.stringify(`(async()=>{${x}})()`)});`);
    const libOn = f => on(f, `return !!document.querySelector('.lib-head')`).catch(() => false);
    await until(async () => await libOn('a') && await libOn('b'), 15000); await sleep(1500); // both apps are up and signed in
    const doc = (f, id) => on(f, `${E.D}return JSON.stringify((await D.db.get('docs','${id}'))||null)`).then(JSON.parse);
    const seq = async () => (await js(await call(s1.token, '/me'))).seq;
    // Until the server has had no upload for 1.5 s (at most 12 s): what was still being sent has arrived.
    const settle = async () => { let last = await seq(), same = 0; for (let t = 0; t < 12000 && same < 3; t += 500) { await pause(500); const n = await seq(); same = n === last ? same + 1 : 0; last = n; } };
    // Then not one upload for s seconds. (The endless upload of v93 made about 7 a second.)
    // Notebooks, pages, folders and files uploaded since seq x. (Weekly backups are not in this list: each device
    // makes its first one 8 s after it starts, which is no endless upload; they have their own check at the end.)
    const feedSince = async x => (await js(await call(s1.token, '/changes?since=' + x))).items || [];
    // To name them when a quiet check fails: kind, which record, and its time stamps.
    const what = async list => {
      const out = [];
      for (const it of list.slice(0, 6)) {
        let o = {};
        try { const b = await call(s1.token, `/blob/${it.k}/${it.id}/0`); const buf = Buffer.from(await b.arrayBuffer()); o = JSON.parse((it.gz ? zlib.gunzipSync(buf) : buf).toString()); } catch {}
        const name = names[it.id] || it.id.slice(0, 8);
        out.push(`${it.k} ${name}${o.title ? ' "' + o.title + '"' : ''} modified=${o.modified || '-'} editedAt=${o.editedAt || '-'} lastOpened=${o.lastOpened || '-'} items=${Array.isArray(o.items) ? o.items.length : '-'}`);
      }
      return out.join(' | ');
    };
    const names = {};
    const quiet = async (name, s = 6) => { await settle(); const x = await seq(); await sleep(s * 1000); const up = await feedSince(x); ok(name, !up.length, up.length ? `${up.length} uploads in ${s} s: ${await what(up)}` : ''); };
    const edOn = (f, yes = true) => until(() => on(f, `return ${yes ? '' : '!'}document.querySelector('.vp')`), 8000);
    const ids = JSON.parse(await on('a', `${E.D}const f=await D.createFolder('Polity');const r=[f.id];for(const t of ['One','Two','Three','Four']){const d=await D.createDoc({title:t});for(let i=0;i<3;i++){const p=D.newPage(d.id,{w:d.w,h:d.h});await D.db.put('pages',p);d.pages.push(p.id);}d.modified=Date.now();await D.db.put('docs',d);r.push(d.id);}return JSON.stringify(r)`));
    const [fold, one, two, three, four] = ids;
    Object.assign(names, { [fold]: 'folder Polity', [one]: 'One', [two]: 'Two', [three]: 'Three', [four]: 'Four' });
    await until(async () => (await doc('b', four))?.pages.length === 4, 15000);
    ok('new notebooks reach the other device', (await doc('b', four))?.pages.length === 4);
    { // vB47: a device signed in for the first time gets the whole library, several records at once, and the library shows it
      const s3 = await auth(me, 'owner');
      await c.ev(`const o=indexedDB.open('inkleaf-dc${run}',1);await new Promise((r,j)=>{o.onupgradeneeded=()=>{const d=o.result;for(const n of ['folders','docs','assets'])d.createObjectStore(n,{keyPath:'id'});d.createObjectStore('pages',{keyPath:'id'}).createIndex('docId','docId');d.createObjectStore('meta',{keyPath:'k'});};o.onsuccess=r;o.onerror=j;});const t=o.result.transaction('meta','readwrite');t.objectStore('meta').put({k:'cloud',v:${JSON.stringify(s3)}});t.objectStore('meta').put({k:'cloudServer',v:'${API}'});await new Promise(r=>t.oncomplete=r);o.result.close();
        const f=document.createElement('iframe');f.id='nc';f.style.cssText='width:600px;height:500px;position:fixed;left:0;bottom:0;opacity:.01';f.src='/?profile=dc${run}';document.body.append(f);`);
      const cards = () => on('nc', `return document.querySelectorAll('[data-sync-doc]').length`).catch(() => 0);
      const got = () => on('nc', `${E.D}return (await D.db.all('docs')).filter(d=>!d.deleted).length+'/'+(await D.db.pageList()).filter(p=>!p.deleted).length`).catch(() => '');
      await until(async () => (await got()) === '4/16', 15000);
      ok('a newly signed-in device gets every notebook and page (vB47)', (await got()) === '4/16', await got());
      await until(async () => await cards() > 0, 8000);
      ok('the new device\'s library shows the notebooks (vB47)', await cards() > 0, await cards() + ' cards');
      await c.ev(`document.getElementById('nc').remove()`);
      // vB48: the notebook open on screen comes first (pages of another device that starts with sync off, then on)
      const s4 = await auth(me, 'owner');
      await c.ev(`const o=indexedDB.open('inkleaf-dd${run}',1);await new Promise((r,j)=>{o.onupgradeneeded=()=>{const d=o.result;for(const n of ['folders','docs','assets'])d.createObjectStore(n,{keyPath:'id'});d.createObjectStore('pages',{keyPath:'id'}).createIndex('docId','docId');d.createObjectStore('meta',{keyPath:'k'});};o.onsuccess=r;o.onerror=j;});const t=o.result.transaction('meta','readwrite');t.objectStore('meta').put({k:'cloud',v:${JSON.stringify(s4)}});t.objectStore('meta').put({k:'cloudServer',v:'${API}'});t.objectStore('meta').put({k:'sync',v:{off:true}});await new Promise(r=>t.oncomplete=r);o.result.close();
        const f=document.createElement('iframe');f.id='nd';f.style.cssText='width:600px;height:500px;position:fixed;left:0;bottom:0;opacity:.01';f.src='/?profile=dd${run}';document.body.append(f);`);
      await until(() => on('nd', `return !!document.querySelector('.lib-head')`).catch(() => false), 15000);
      await on('nd', `${E.D}window.__pullLog=[];const S=await import('/js/sync.js');S._focusDoc('${three}');await D.db.setMeta('sync',{});await S.initSync();`);
      const log = () => on('nd', `return JSON.stringify(window.__pullLog||[])`).then(JSON.parse).catch(() => []);
      await until(async () => (await log()).length >= 16, 15000);
      const first = (await log()).slice(0, 4);
      ok('a new device fetches the pages of the notebook open on screen first (vB48)', first.length === 4 && first.every(d => d === three), JSON.stringify(first.map(d => names[d] || d)));
      await c.ev(`document.getElementById('nd').remove()`);
    }
    { // vB49: a PDF that is not on this device yet opens from its pieces; the whole file still arrives, each piece fetched once
      const up = JSON.parse(await on('b', `const U=await import('/js/util.js');await U.loadScript('/vendor/pdf-lib.min.js');const L=window.PDFLib;
        const pd=await L.PDFDocument.create();const pg=pd.addPage([400,600]);pg.drawText('First page',{x:40,y:480,size:40});
        const pad=new Uint8Array(3500000);for(let i=0;i<pad.length;i+=65536)crypto.getRandomValues(pad.subarray(i,i+65536));
        await pd.attach(pad,'pad.bin',{mimeType:'application/octet-stream'});const bytes=await pd.save();
        const S=await import('/js/sync.js');const id='parts'+Date.now(),PART=1400000,parts=Math.ceil(bytes.length/PART),up='up'+Date.now();
        for(let n=0;n<parts;n++)await S.call('/part/'+up+'/'+n,{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:bytes.subarray(n*PART,(n+1)*PART)});
        await S.call('/commit/a/'+id+'?size='+bytes.length+'&info='+encodeURIComponent(JSON.stringify({mime:'application/pdf',name:'parts.pdf'})),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({up,parts})});
        return JSON.stringify({id,parts,size:bytes.length});`));
      // the middle piece (only padding) is held back 6 s: page 1 must not wait for it
      const r = JSON.parse(await on('b', `const log=[];window.__partLog=log;window.__pp=0;const F=window.fetch;const t0=performance.now();
        (await import('/js/util.js')).bus.on('pdf-progress',()=>window.__pp++);
        window.fetch=function(u,o){const m=/\\/blob\\/a\\/${up.id}\\/(\\d+)/.exec(String(u));if(m){log.push(+m[1]);if(m[1]==='1')return new Promise(r=>setTimeout(r,6000)).then(()=>F.call(this,u,o));}return F.call(this,u,o);};
        setTimeout(()=>{window.fetch=F;},15000);
        const R=await import('/js/pdfrender.js');const c=await R.renderPdfPage('${up.id}',0,1);const ms=Math.round(performance.now()-t0);
        const x=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let dark=0;for(let i=0;i<x.length;i+=4)if(x[i]<128)dark++;c.width=0;
        await new Promise(r=>setTimeout(r,500));const src=await (await import('/js/sync.js'))._streams.get('${up.id}');const again=!!src&&!src.whole;if(src)await src.read(0,1000); // vB54: the screen asks for the first piece again while the middle one is still coming
        return JSON.stringify({ms,dark,again,log:log.slice()});`));
      ok('a PDF not on this device yet shows its first page before the whole file has come (vB49)', up.parts === 3 && r.dark > 50 && r.ms < 5000, JSON.stringify({ ...r, parts: up.parts }));
      const have = () => on('b', `${E.D}const a=await D.db.get('assets','${up.id}');return a&&a.data?a.data.byteLength:0`).catch(() => 0);
      await until(async () => await have() === up.size, 20000);
      const log = JSON.parse(await on('b', `return JSON.stringify({log:window.__partLog,pp:window.__pp})`));
      const once = [0, 1, 2].every(n => log.log.filter(x => x === n).length === 1);
      ok('the whole file still arrives, each piece fetched only once, with progress for the pages (vB49)', await have() === up.size && once && r.again && log.pp >= 3, JSON.stringify({ ...log, again: r.again }));
    }
    const whole = await on('b', `let n=0;const g=IDBObjectStore.prototype.getAll;IDBObjectStore.prototype.getAll=function(...a){if(this.name==='pages'&&!a[1])n++;return g.apply(this,a);};
      try{const S=await import('/js/sync.js'),H=await import('/js/hwsearch.js');${E.D}await S.syncNow(false);await D.purgeTrash(false);await H.indexAll();}finally{IDBObjectStore.prototype.getAll=g;}return n;`);
    ok('a whole sync, the bin clean-up and the handwriting index never read every page whole (memory at opening, vB26)', whole === 0, whole + ' whole reads');
    await quiet('no uploads while nobody does anything');
    for (const f of ['a', 'b']) await on(f, `location.hash='#/d/${one}'`);
    await edOn('a'); await edOn('b');
    await settle();
    await quiet('no uploads while both have the same notebook open');
    await on('a', `const v=document.querySelector('.vp'),q=v.getBoundingClientRect();const P=(t,x,y)=>v.dispatchEvent(new PointerEvent(t,{pointerId:5,pointerType:'mouse',clientX:q.left+x,clientY:q.top+y,button:0,buttons:t==='pointerup'?0:1,bubbles:true}));P('pointerdown',200,200);for(let i=0;i<20;i++){P('pointermove',200+i*6,200+Math.sin(i)*15);await new Promise(r=>setTimeout(r,15));}P('pointerup',320,205);`);
    const inkOnB = () => on('b', `${E.D}return (await D.db.byDoc('${one}')).reduce((n,p)=>n+p.items.length,0)`);
    await until(async () => await inkOnB() === 1, 12000);
    ok('writing reaches the other device', await inkOnB() === 1);
    // the sound of a voice note made on A reaches B (vB28)
    await on('a', `${E.D}const p=(await D.db.byDoc('${two}'))[0],now=Date.now();await D.db.put('assets',{id:'vs'+now,mime:'audio/mp4',name:'Voice note',data:new Uint8Array(5000).fill(7).buffer,modified:now});p.items.push({id:'v1',t:'vo',x:20,y:20,w:52,h:24,c:'#a5d8ff',s:'',d:5,ra:'vs'+now,a:'vs'+now,z:1,m:now});p.modified=now;await D.db.put('pages',p);`);
    const soundOnB = () => on('b', `${E.D}const it=(await D.db.byDoc('${two}')).flatMap(p=>p.items).find(i=>i.t==='vo');const a=it&&await D.db.get('assets',it.a);return a&&a.data?a.data.byteLength:0`);
    await until(async () => await soundOnB() === 5000, 15000);
    ok('a voice note and its sound reach the other device', await soundOnB() === 5000, await soundOnB());
    // a folder colour chosen on A shows on B (v100)
    await on('a', `${E.D}const L=await import('/js/library.js');await L.setFolderColor(await D.db.get('folders','${fold}'),'green');`);
    const colourOnB = () => on('b', `${E.D}return (await D.db.get('folders','${fold}'))?.color||''`);
    await until(async () => await colourOnB() === 'green', 12000);
    ok('a folder colour chosen on one device shows on the other', await colourOnB() === 'green', await colourOnB());
    // binned on A while open on B
    await on('b', `location.hash='#/d/${four}'`); await edOn('b'); await sleep(800);
    await on('a', `location.hash='#/';${E.D}await D.trashDoc(await D.db.get('docs','${four}'))`);
    await until(async () => !!(await doc('b', four)).trashed, 12000);
    await settle(); await sleep(1500); // time for device B to undo it, if it wrongly would
    ok('a notebook binned elsewhere stays in the bin, though open here', !!(await doc('a', four)).trashed && !!(await doc('b', four)).trashed);
    // B offline, only reading
    await on('b', `location.hash='#/';const S=await import('/js/sync.js');S._setHttp(()=>Promise.reject(new TypeError('offline')));S._setSocket(()=>({close(){},send(){},readyState:3}));`); await sleep(1200);
    await on('a', `${E.D}const g=i=>D.db.get('docs',i),t=Date.now();await D.db.put('docs',{...(await g('${one}')),title:'RENAMED',modified:t});await D.db.put('docs',{...(await g('${two}')),folderId:'${fold}',modified:t});await D.db.put('docs',{...(await g('${three}')),trashed:t,modified:t});`);
    await settle(); // device A has sent its changes
    for (const id of [one, two, three]) { await on('b', `location.hash='#/d/${id}'`); await edOn('b'); await sleep(300); await on('b', `const vp=document.querySelector('.vp');for(let i=0;i<3;i++){vp.dispatchEvent(new WheelEvent('wheel',{deltaY:600,bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,350));}`); await sleep(1100); }
    await on('b', `location.hash='#/'`); await edOn('b', false); await sleep(300);
    await on('b', `const S=await import('/js/sync.js');S._setHttp((u,o)=>fetch(u,o));S._setSocket(u=>new WebSocket(u));await S.initSync();`); await sleep(2500);
    await on('b', `await (await import('/js/sync.js')).syncNow(false)`);
    await settle(); await sleep(1500); // all sent, and time for an undo to arrive, if one wrongly would
    for (const f of ['a', 'b']) {
      const [x, y, z] = [await doc(f, one), await doc(f, two), await doc(f, three)], who = f === 'a' ? 'device A' : 'device B';
      ok(`reading elsewhere does not undo a rename (${who})`, x.title === 'RENAMED', x.title);
      ok(`reading elsewhere does not undo a move (${who})`, y.folderId === fold);
      ok(`reading elsewhere does not undo the bin (${who})`, !!z.trashed);
      ok(`the reading place still travels (${who})`, x.lastPage === 3, x.lastPage);
    }
    await quiet('no uploads afterwards');
    // The 8-s first backup only happens if the device already has a notebook; device B gets them about then, so it can
    // miss it and wait for the hourly one (fine in the app, a race here). Run the hourly step now on both: a device
    // without a backup makes its first, one that has one must not make another. Then wait for both to arrive.
    for (const f of ['a', 'b']) await on(f, `await (await import('/js/sync.js')).autoBackup()`);
    const backups = async () => ((await js(await call(s1.token, '/list/b'))).items || []).length;
    await until(async () => (await backups()) >= 2, 10000); await pause(1000);
    const nb = await backups();
    const bkOf = f => on(f, `${E.D}const l=(await D.db.getMeta('autobk'))||[];const n=(await D.db.all('docs')).filter(d=>!d.deleted&&!d.sys).length;return JSON.stringify({notebooks:n,local:l.map(x=>({t:x.t,cloud:!!x.cloud}))})`).catch(e => 'unreadable: ' + e.message);
    ok('each device makes its first backup once, not more', nb === 2, nb === 2 ? '' : `${nb} backups from 2 devices; A ${await bkOf('a')}; B ${await bkOf('b')}`);

    // v107/v109 (owner, 2026-12-03: save Cloudflare's daily limit). Sync speed Auto: real time under 50% of each limit,
    // through Google Drive from 50% of any of them or when Cloudflare refuses; the other parts stop only for the limits
    // they use. A pretend Google Drive (FD) and a pretend limits meter (METER: rr/rw/rq = % of rows read / written /
    // requests) in this tab; the sync server is the real one. CF.n counts own-sync requests to the server. The Drive
    // pace is quickened for the check (_setDrivePace), except for the 10-second check.
    await c.ev(String.raw`
      const files=new Map();let n=0,clock=Date.now();
      const J=(x,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{'Content-Type':'application/json'}});
      const now=()=>new Date(clock=Math.max(Date.now(),clock+1)).toISOString();
      const bin=u8=>{let s='';for(let i=0;i<u8.length;i+=8192)s+=String.fromCharCode.apply(null,u8.subarray(i,i+8192));return s;};
      const parts=async body=>{const u8=new Uint8Array(await new Response(body).arrayBuffer()),s=bin(u8),b=s.slice(2,s.indexOf('\r\n'));
        const h1=s.indexOf('\r\n\r\n')+4,e1=s.indexOf('\r\n--'+b,h1),h2=s.indexOf('\r\n\r\n',e1)+4,e2=s.lastIndexOf('\r\n--'+b+'--');
        return {meta:JSON.parse(s.slice(h1,e1)),data:u8.slice(h2,e2)};};
      const pick=f=>({id:f.id,name:f.name,modifiedTime:f.modifiedTime,appProperties:f.appProperties,mimeType:f.mimeType,description:f.description,size:String(f.data?f.data.length:0)});
      window.FD={files,async fetch(u,o={}){const url=new URL(u),m=o.method||'GET',p=url.pathname;
        if(p==='/drive/v3/files'&&m==='GET'){const q=url.searchParams.get('q')||'';let L=[...files.values()].filter(f=>!f.trashed);
          const nm=/name = '([^']+)'/.exec(q);if(nm)L=L.filter(f=>f.name===nm[1]);
          for(const a of q.matchAll(/appProperties has \{ key='([^']+)' and value='([^']+)' \}/g))L=L.filter(f=>f.appProperties&&f.appProperties[a[1]]===a[2]);
          const mt=/modifiedTime > '([^']+)'/.exec(q);if(mt)L=L.filter(f=>f.modifiedTime>mt[1]);
          if(/name contains 'zbackup'/.test(q))L=L.filter(f=>/^zbackup/.test(f.name||''));
          L.sort((a,b)=>a.modifiedTime<b.modifiedTime?-1:1);return J({files:L.map(pick)});}
        if(p==='/drive/v3/files'&&m==='POST'){const f={id:'d'+(++n),...JSON.parse(o.body),modifiedTime:now()};files.set(f.id,f);return J(pick(f));}
        const up=/^\/upload\/drive\/v3\/files(?:\/(\w+))?$/.exec(p);
        if(up){const {meta,data}=await parts(o.body);let f;
          if(up[1]){f=files.get(up[1]);if(!f)return J({},404);Object.assign(f,meta,{data,modifiedTime:now()});}
          else{f={id:'d'+(++n),...meta,data,modifiedTime:now()};files.set(f.id,f);}
          return J(pick(f));}
        const one=/^\/drive\/v3\/files\/(\w+)$/.exec(p);
        if(one){const f=files.get(one[1]);if(!f)return J({error:'not found'},404);
          if(m==='DELETE'){files.delete(f.id);return J({});}
          if(m==='PATCH'){Object.assign(f,JSON.parse(o.body),{modifiedTime:now()});return J(pick(f));}
          if(url.searchParams.get('alt')==='media')return new Response(f.data||new Uint8Array(0));
          return J(pick(f));}
        return J({error:'not in the pretend Drive: '+m+' '+p},400);}};
      window.CF={n:{a:0,b:0},quota:''};window.METER={rr:10,rw:0,rq:0};
      window.FDW=async(f,u,o={})=>{u=String(u);
        if(CF.failReadFor===f&&u.includes('alt=media')){CF.failReadFor='';return J({error:{message:'busy'}},503);} // one read fails (weak internet)
        if(u.startsWith('https://www.googleapis.com'))return FD.fetch(u,o);
        if(CF.blocked)return Promise.reject(new TypeError('Failed to fetch')); // Cloudflare blocking every call: its own page, unreadable
        if(u.endsWith('/google-token'))return J({access_token:'gt',exp:Date.now()+3e6,seal:'seal1'});
        if(u.endsWith('/drive-pass'))return J({access_token:'gt',exp:Date.now()+3e6});
        if(u.endsWith('/meter')){const day=new Date().toISOString().slice(0,10);return J({ok:true,day,at:Date.now(),limits:{rowsRead:5e6,rowsWritten:1e5,requests:1e5},used:{rowsRead:METER.rr*5e4,rowsWritten:METER.rw*1e3,requests:METER.rq*1e3},problems:{}});}
        if(/\/(changes|blob|part|commit)\b/.test(u))CF.n[f]++; // own sync only (the other parts have their own rules)
        if(CF.quota)return J({error:'quota_exceeded',limit:CF.quota,message:'Exceeded allowed rows '+(CF.quota==='rowsWritten'?'written':'read')+' in Durable Objects free tier.'},429);
        return fetch(u,o);};
      localStorage.removeItem('inkleaf.meterWarned');localStorage.removeItem('inkleaf.syncSpeed');`);
    const S_ = `const S=await import('/js/sync.js');`;
    const wire = f => on(f, `${S_}localStorage.setItem('inkleaf.annotated','off');S._setDrivePace(300,1500,1500);S._setSeed(3000);S._setHttp((u,o)=>parent.FDW('${f}',u,o));
      if(!window.__lw){window.__lw=1;window.__live=0;(await import('/js/util.js')).bus.on('live-message',()=>window.__live++);}
      await S.initSync();await S.readMeter();return S.syncRoute().route`);
    const meterSet = async o => { await c.ev(`Object.assign(METER,${JSON.stringify(o)})`); for (const f of ['a', 'b']) await on(f, `${S_}await S.readMeter()`); };
    const meterAt = pct => meterSet({ rr: pct, rw: 0, rq: 0 });
    const parts = f => on(f, `${S_}return S.cfServices().map(x=>x.on?1:0).join('')`); // own sync, friends' links, friends' notebooks, handwriting search
    const routes = async () => (await on('a', `${S_}return S.syncRoute().route`)) + ',' + (await on('b', `${S_}return S.syncRoute().route`));
    const toastsOn = f => on(f, `return [...document.querySelectorAll('#toasts .toast')].map(t=>t.textContent).join(' | ')`);
    const pg1 = (await doc('a', one)).pages[0];
    // A stroke written on a device (as the editor saves it): returns at once; sync takes it from there.
    const stroke = (f, id) => on(f, `${E.D}const p=await D.db.get('pages','${pg1}');p.items=[...(p.items||[]),{id:'${id}',t:'s',tool:'pen',c:'#1d4e89',w:2,p:[10,10,.5,60,40,.5],z:(p.items||[]).length+1,m:Date.now()}];p.modified=Date.now();await D.db.put('pages',p);`);
    const strokesOn = f => on(f, `${E.D}return ((await D.db.get('pages','${pg1}'))?.items||[]).map(i=>i.id).join(',')`);
    await wire('a'); await wire('b');
    ok('sync speed Auto: real time under 50% of Cloudflare\'s limit', await routes() === 'live,live', await routes());
    await until(async () => await on('a', `${S_}return S.syncHealth().live`) && await on('b', `${S_}return S.syncHealth().live`), 8000);
    await on('b', 'window.__live=0'); await on('a', `${S_}S.sendLiveDelta('${one}','${pg1}',{add:[]})`);
    await until(() => on('b', 'return window.__live>0'), 3000);
    const liveRT = await on('b', 'return window.__live');
    await settle();
    // v109 (owner: no "every minute"): from 50% of any limit, through Google Drive; Cloudflare is not asked for own sync
    await meterAt(60);
    await settle();
    const s1q = await seq(), n0 = await c.ev('return CF.n.a+CF.n.b');
    ok('from 50%: through Google Drive, and the 50% message says so', await routes() === 'drive,drive' && /Google Drive/.test(await toastsOn('a') + await toastsOn('b')), { routes: await routes(), toasts: await toastsOn('a') });
    await on('b', 'window.__live=0'); await on('a', `${S_}S.sendLiveDelta('${one}','${pg1}',{add:[]})`); await sleep(700);
    ok('through Drive: strokes of a notebook not shared with friends are not sent live (real time: they are)', liveRT > 0 && await on('b', 'return window.__live') === 0, { realTime: liveRT });
    await on('a', `${E.D}const d=await D.db.get('docs','${one}');d.title='BY DRIVE';d.modified=Date.now();await D.db.put('docs',d);`);
    await stroke('a', 'd1'); await sleep(300); await stroke('b', 'd2'); // both write on the same page at once
    await until(async () => (await doc('b', one)).title === 'BY DRIVE' && (await strokesOn('b')).includes('d1') && (await strokesOn('a')).includes('d2'), 15000);
    ok('through Drive: a rename and writing reach the other device', (await doc('b', one)).title === 'BY DRIVE' && (await strokesOn('b')).includes('d1'), { title: (await doc('b', one)).title, b: await strokesOn('b') });
    ok('through Drive: writing on both devices at once is all kept on both', (await strokesOn('a')).includes('d1') && (await strokesOn('a')).includes('d2') && (await strokesOn('b')).includes('d2'), { a: await strokesOn('a'), b: await strokesOn('b') });
    const driveFiles = await c.ev(`return [...FD.files.values()].map(f=>f.name).filter(n=>/^r_/.test(n)).sort().join(',')`);
    ok('through Drive: only what changed goes to Drive (not the whole library)', driveFiles.includes('r_d_' + one) && driveFiles.includes('r_p_' + pg1) && driveFiles.split(',').length <= 4, driveFiles);
    ok('through Drive: Cloudflare is not used for own sync', (await c.ev('return CF.n.a+CF.n.b')) === n0 && (await seq()) === s1q, { requests: (await c.ev('return CF.n.a+CF.n.b')) - n0 });
    // Review 2026-12-03: a Drive file that could not be read once was taken as seen and skipped for good.
    await c.ev("CF.failReadFor='b'");
    await stroke('a', 'w1');
    await until(async () => (await strokesOn('b')).includes('w1'), 15000);
    ok('through Drive: a file that could not be read once (weak internet) is read again, not skipped', (await strokesOn('b')).includes('w1') && !(await c.ev('return CF.failReadFor')), { b: await strokesOn('b'), left: await c.ev('return CF.failReadFor') });
    // Back under 50% (the next day): Cloudflare again, and what went by Drive goes there too
    await meterAt(10);
    await until(async () => (await routes()) === 'live,live', 5000);
    await settle();
    const onCf = async id => { const b = await call(s1.token, `/blob/d/${id}/0`); const buf = Buffer.from(await b.arrayBuffer()); try { return JSON.parse(zlib.gunzipSync(buf).toString()); } catch { return JSON.parse(buf.toString()); } };
    ok('back on Cloudflare: what went through Drive reaches it too', (await onCf(one)).title === 'BY DRIVE' && await routes() === 'live,live', { routes: await routes(), title: (await onCf(one)).title });
    await quiet('no uploads afterwards (after going through Drive)');
    // Cloudflare refuses (its limit is used up), whatever the meter says: Drive takes over at once
    await c.ev("CF.quota='rowsWritten'");
    await stroke('b', 'q1');
    await on('a', `${S_}await S.syncNow(false)`);
    await until(async () => (await routes()) === 'drive,drive' && (await strokesOn('a')).includes('q1'), 15000);
    const q = { routes: await routes(), a: await strokesOn('a'), text: await on('b', `${S_}return S.routeText(S.syncRoute())`), parts: await parts('b') };
    ok('Cloudflare refuses (rows written used up): Google Drive takes over at once', q.routes === 'drive,drive' && q.a.includes('q1') && /rows written for today are used up/.test(q.text), q);
    ok('rows written used up: only what writes stops (friends\' notebooks and handwriting search go on)', q.parts === '1011', q);
    await c.ev("CF.quota=''");
    for (const f of ['a', 'b']) await on(f, `${S_}S._setCfOut(null);await S.readMeter();`);
    await until(async () => (await routes()) === 'live,live', 5000);
    await settle();
    // Each limit stops only the parts that use it (owner, v109). Order: own sync, friends' links, friends' notebooks, handwriting search.
    const byLimit = {};
    for (const [k, o] of [['rows read 85%', { rr: 85, rw: 0, rq: 0 }], ['rows written 85%', { rr: 10, rw: 85, rq: 0 }], ['requests 85%', { rr: 10, rw: 0, rq: 85 }], ['rows written 60%', { rr: 10, rw: 60, rq: 0 }]]) { await meterSet(o); byLimit[k] = (await routes()).split(',')[0] + ' ' + await parts('a'); }
    ok('each Cloudflare limit stops only what uses it', byLimit['rows read 85%'] === 'drive 1001' && byLimit['rows written 85%'] === 'drive 1011' && byLimit['requests 85%'] === 'drive 1000' && byLimit['rows written 60%'] === 'drive 1111', byLimit);
    // v110 review (agy): handwriting search paused at 80% stepped down through all nine AI models (not their fault)
    await meterSet({ rr: 10, rw: 0, rq: 85 });
    const hwM = await on('a', `const H=await import('/js/hwsearch.js');localStorage.removeItem('inkleaf.geminiModel');H.setHwModel('auto');const cv=document.createElement('canvas');cv.width=cv.height=20;const can=H.canMakeHwCall()&&navigator.onLine;await H._read(cv);return (can?'':'cannot call ')+H.getActiveHwModel()`);
    ok('handwriting search paused at 80%: the AI model is not stepped down', hwM === 'gemini-4-hydrogen', hwM);
    await meterSet({ rr: 10, rw: 60, rq: 0 });
    // A notebook shared with friends keeps reaching Cloudflare while own sync goes through Drive (friends read it there)
    await js(await call(s1.token, '/share/' + one, { method: 'POST', body: JSON.stringify({ allowedEmails: 'friend@test.local' }) }));
    await on('a', `${S_}await S.fetchMyShares(true)`);
    await stroke('a', 'sh1');
    const pgOnCf = async () => { const b = await call(s1.token, `/blob/p/${pg1}/0`); const buf = Buffer.from(await b.arrayBuffer()); try { return zlib.gunzipSync(buf).toString(); } catch { return buf.toString(); } };
    await until(async () => (await pgOnCf()).includes('sh1') && (await strokesOn('b')).includes('sh1'), 12000);
    ok('through Drive: a notebook shared with friends still reaches Cloudflare (and the other device)', (await pgOnCf()).includes('sh1') && (await strokesOn('b')).includes('sh1') && await routes() === 'drive,drive', { routes: await routes(), b: await strokesOn('b') });
    // vB13 (owner: a shared notebook "not opens in app to whome it is being shared even after 1 hour"): a notebook made
    // while own sync goes through Drive was never put on Cloudflare when shared, so the friend got "still syncing".
    const nid = await on('a', `${E.D}const d=await D.createDoc({title:'SHARED ON DRIVE'});return d.id`);
    await on('a', `${S_}await S.syncNow(false)`); await settle();
    const nShare = { before: (await call(s1.token, `/blob/d/${nid}/0`)).status, routes: await routes() };
    await on('a', `${S_}await S.startLiveShare('${nid}', false, 'friend@test.local, other@test.local', {title:'SHARED ON DRIVE'})`);
    const nSh = await js(await call(s1.token, '/share/' + nid));
    const nOpen = await call(guest.token, `/live/${nSh.shareId}/doc`), nBody = await js(nOpen);
    Object.assign(nShare, { open: nOpen.status, pages: nBody.pages ? nBody.pages.length : nBody, allowed: nSh.allowedEmails });
    ok('through Drive: a notebook shared afterwards reaches Cloudflare whole, so the friend can open it', nShare.before === 404 && nShare.routes === 'drive,drive' && nShare.open === 200 && nShare.pages === 1, nShare);
    ok('a notebook can be shared with two people at once', /friend@test\.local/.test(nShare.allowed) && /other@test\.local/.test(nShare.allowed), nShare);
    await meterAt(10);
    await until(async () => (await routes()) === 'live,live', 5000);
    await settle();
    // Choices: forced on (real time at 85%), off, back to Auto
    await meterAt(85);
    const forced = await on('a', `${S_}S.setSyncSpeed('live');const r=S.syncRoute();const o=JSON.parse(localStorage.getItem('inkleaf.syncSpeed'));return JSON.stringify({route:r.route,untilOk:o.until>Date.now()&&o.until<=Date.now()+864e5})`).then(JSON.parse);
    ok('"Real time" can be forced on above 80%, until the limits start again', forced.route === 'live' && forced.untilOk, forced);
    const offNow = await until(async () => {
      const s = await on('a', `${S_}S.setSyncSpeed('off');return S.syncRoute().route+'|'+S.syncStatus().state+'|'+(document.querySelector('.side-sync-status')?.textContent||'')`);
      return s.startsWith('paused|paused') ? s : null;
    }, 5000) || await on('a', `${S_}return S.syncRoute().route+'|'+S.syncStatus().state+'|'+(document.querySelector('.side-sync-status')?.textContent||'')`);
    ok('"Off" pauses sync, and the library says Paused', offNow.startsWith('paused|paused'), offNow);
    await on('a', `${S_}S.setSyncSpeed('live');await S.openSettings();await new Promise(r=>setTimeout(r,300));`);
    const box = await on('a', `const b=document.querySelector('dialog .sync-speed');return JSON.stringify({text:b?b.textContent:'',choices:[...(b?b.querySelectorAll('[data-speed]'):[])].map(x=>x.dataset.speed).join(','),on:b?.querySelector('[aria-pressed=true]')?.dataset.speed||'',parts:b?b.querySelectorAll('.cf-parts > div').length:0,note:b?.closest('details')?.querySelector('.set-note')?.textContent||''})`).then(JSON.parse);
    ok('Settings > Live sync shows its four choices (no "Every minute"), what happens now, and each Cloudflare part', box.choices === 'auto,live,drive,off' && box.on === 'live' && /Now: Real time/.test(box.text) && box.parts === 4 && box.note === 'real time', box);
    await on('a', `document.querySelector('dialog [data-speed=auto]')?.click();await new Promise(r=>setTimeout(r,100));`);
    ok('back to Auto from Settings', !(await on('a', `return localStorage.getItem('inkleaf.syncSpeed')`)) && (await on('a', `return document.querySelector('dialog .sync-speed [aria-pressed=true]')?.dataset.speed`)) === 'auto');
    await on('a', `document.querySelector('dialog .modal-head .ic')?.click();`);
    // "Google Drive only" (owner, 2026-12-03): always through Drive, for all devices (kept in Drive as speed.json), and
    // what changed in the minutes before goes to Drive too. (The two pretend devices share one localStorage, so the
    // other device's own choice is set back by hand to see it follow.)
    await meterAt(10);
    await until(async () => (await routes()) === 'live,live', 5000);
    await stroke('b', 'k1');
    await until(async () => (await strokesOn('a')).includes('k1'), 10000);
    await on('a', `${S_}S.setSyncSpeed('drive')`);
    const fdFile = name => c.ev(`const f=[...FD.files.values()].find(f=>f.name===${JSON.stringify(name)});if(!f)return '';let b=f.data;if(f.appProperties&&f.appProperties.gz==='1')b=new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());return new TextDecoder().decode(b)`);
    await until(async () => /"driveOnly":true/.test(await fdFile('speed.json')) && (await fdFile('r_p_' + pg1)).includes('k1'), 8000);
    const dOnly = { route: await on('a', `${S_}return S.syncRoute().route`), speed: await fdFile('speed.json'), seeded: (await fdFile('r_p_' + pg1)).includes('k1') };
    ok('"Google Drive only": through Drive, kept in Drive for the other devices', dOnly.route === 'drive' && /"driveOnly":true/.test(dOnly.speed), dOnly);
    ok('"Google Drive only": writing from just before the switch goes to Drive too', dOnly.seeded, dOnly);
    await on('b', `localStorage.removeItem('inkleaf.syncSpeed');localStorage.setItem('inkleaf.syncSpeedAt','0');${S_}await S._lookDrive();`);
    const follows = await on('b', `${S_}return S.chosenSpeed()+'|'+[...document.querySelectorAll('#toasts .toast')].map(t=>t.textContent).join(' ')`);
    ok('another device follows "Google Drive only", and says so', follows.startsWith('drive|') && /chosen on another of your devices/.test(follows), follows);
    await until(async () => (await routes()) === 'drive,drive', 5000);
    for (const f of ['a', 'b']) await on(f, `${S_}S._setDrivePace(2000,10000,5000)`); // Drive's real pace for this one
    await stroke('a', 'g1');
    const tG = Date.now();
    await until(async () => (await strokesOn('b')).includes('g1'), 15000);
    const msG = Date.now() - tG; // Drive's own pace: 2 s after writing, each device checks every 5 s
    ok('"Google Drive only": writing reaches the other device within 10 seconds', (await strokesOn('b')).includes('g1') && await routes() === 'drive,drive' && msG < 10000, { ms: msG, routes: await routes(), b: await strokesOn('b') });
    await on('a', `${S_}S.setSyncSpeed('auto')`);
    await until(async () => /"driveOnly":false/.test(await fdFile('speed.json')), 5000);
    await on('b', `localStorage.setItem('inkleaf.syncSpeed',JSON.stringify({mode:'drive',until:0}));localStorage.setItem('inkleaf.syncSpeedAt','0');${S_}await S._lookDrive();`);
    const left = await on('b', `${S_}return S.chosenSpeed()+'|'+[...document.querySelectorAll('#toasts .toast')].map(t=>t.textContent).join(' ')`);
    ok('leaving "Google Drive only" on one device brings the others back to Auto', left.startsWith('auto|') && /left "Google Drive only"/.test(left), left);
    await until(async () => (await routes()) === 'live,live', 5000);
    await settle();
    // vB11 (owner, 2026-12-03): different choices on different devices. A on Real time above 50% (B on Auto goes to
    // Drive): A also sends to Drive and reads it, so writing goes both ways within seconds, not the next day.
    for (const f of ['a', 'b']) await on(f, `${S_}S._setDrivePace(300,1500,1500)`);
    await on('a', `${S_}S._setSpeed('live')`);
    await meterAt(60);
    await until(async () => (await routes()) === 'live,drive' && await on('a', `${S_}return S.syncRoute().bridge`), 5000);
    await settle();
    await stroke('a', 'm1');
    await until(async () => (await strokesOn('b')).includes('m1'), 12000);
    await stroke('b', 'm2');
    await until(async () => (await strokesOn('a')).includes('m2'), 12000);
    const mix = { routes: await routes(), a: await strokesOn('a'), b: await strokesOn('b'), text: await on('a', `${S_}return S.routeText(S.syncRoute())`) };
    ok('Real time on one device, Auto through Drive on another: writing reaches both ways', mix.routes === 'live,drive' && mix.b.includes('m1') && mix.a.includes('m2'), mix);
    ok('the Real time device says it also sends through Drive', /through Drive too/.test(mix.text), mix.text);
    await on('a', `${S_}S._setSpeed(null)`);
    await meterAt(10);
    await until(async () => (await routes()) === 'live,live', 5000);
    await on('a', `${S_}S._bridgeOff()`);
    await settle();
    // Cloudflare not answering on B only: A finds B's writing at its look at Drive, and from then sends there too.
    await on('b', `${S_}S._setCfOut({why:'down'})`);
    await stroke('b', 'n1');
    const inDrive = !!await until(async () => (await fdFile('r_p_' + pg1)).includes('n1'), 12000); // B's writing is in Drive (not just any recent change)
    // A looks at Drive (every 5 minutes in real use; here again until it is found)
    await until(async () => { await on('a', `${S_}await S._lookDrive()`); return (await strokesOn('a')).includes('n1'); }, 12000);
    const afterLook = await on('a', `${S_}return S._bridgeInfo('p_${pg1}')`);
    await stroke('a', 'n2');
    await until(async () => (await strokesOn('b')).includes('n2'), 12000);
    const down = { routes: await routes(), a: await strokesOn('a'), b: await strokesOn('b'), bridge: await on('a', `${S_}return S.syncRoute().bridge`), info: await on('a', `${S_}return S._bridgeInfo('p_${pg1}')`), afterLook, inDrive, file: await c.ev(`const f=[...FD.files.values()].find(f=>f.name==='r_p_${pg1}');return f?f.modifiedTime:''`), at: new Date().toISOString() };
    ok('Cloudflare not answering on one device: the other finds its writing in Drive and sends there too', down.routes === 'live,drive' && down.bridge && down.a.includes('n1') && down.b.includes('n2'), down);
    await on('b', `${S_}S._setCfOut(null)`);
    await until(async () => (await routes()) === 'live,live', 5000);
    await on('a', `${S_}S._bridgeOff()`);
    await settle();
    await until(async () => { const t = await pgOnCf(); return ['m1', 'm2', 'n1', 'n2'].every(x => t.includes(x)); }, 8000);
    const cfPage = await pgOnCf();
    ok('after mixed choices, Cloudflare has all the writing', ['m1', 'm2', 'n1', 'n2'].every(x => cfPage.includes(x)), ['m1', 'm2', 'n1', 'n2'].filter(x => !cfPage.includes(x)));
    await quiet('no uploads afterwards (after mixed choices)');
    // vB11 (owner: "yes add that"): Cloudflare blocks every call (its daily requests used up), so it cannot give the
    // Google Drive pass. B (on Drive) asks for one tap; the tap gets the pass straight from Google (the pretend Google
    // here gives the account it was asked for). A (Real time) takes the blocking for "not answering" and goes to Drive.
    for (const f of ['a', 'b']) await on(f, `${S_}S._setDirect(async h=>({access_token:'gt',expires_in:3600,email:h}))`);
    await on('b', `${S_}S._setSpeed('drive')`);
    await until(async () => (await routes()) === 'live,drive', 5000);
    await settle();
    await c.ev('CF.blocked=true');
    await on('b', `${S_}S._dropDrivePass()`);
    await stroke('b', 't1');
    await until(async () => (await on('b', `${S_}return S.syncStatus().state`)) === 'drivetap', 10000);
    const tap = { state: await on('b', `${S_}return S.syncStatus().state`), toasts: await toastsOn('b') };
    ok('Cloudflare blocking every call: the device asks for one tap to connect Google Drive directly', tap.state === 'drivetap' && /connect Google Drive directly/.test(tap.toasts), tap);
    await on('b', `${S_}await S.syncNow(true)`);
    await until(async () => (await fdFile('r_p_' + pg1)).includes('t1'), 8000);
    const tapped = { state: await on('b', `${S_}return S.syncStatus().state`), inDrive: (await fdFile('r_p_' + pg1)).includes('t1') };
    ok('after the tap: the pass comes straight from Google and writing reaches Drive (no Cloudflare)', tapped.state !== 'drivetap' && tapped.inDrive, tapped);
    const other = await on('b', `${S_}S._setDirect(async()=>({access_token:'gt',expires_in:3600,email:'someone.else@test.local'}));try{await S.driveDirect();return 'taken'}catch(e){return e.message}`);
    ok('a pass for another Google account is refused', /another Google account/.test(other), other);
    await on('a', `${S_}await S.syncNow(false);await S.syncNow(false)`);
    await until(async () => (await routes()) === 'drive,drive', 8000);
    await stroke('a', 't2');
    await until(async () => (await strokesOn('b')).includes('t2'), 12000);
    ok('Real time while Cloudflare blocks every call (Google answers): goes through Drive, writing still arrives', (await routes()) === 'drive,drive' && (await strokesOn('b')).includes('t2'), { routes: await routes(), b: await strokesOn('b') });
    await c.ev('CF.blocked=false');
    for (const f of ['a', 'b']) await on(f, `${S_}S._setSpeed(null);S._setCfOut(null)`);
    await until(async () => (await routes()) === 'live,live', 8000);
    await settle();
    await meterAt(10);
    // vB23: Deep Index Drive bundle ai_<docId>.json syncs across devices via appDataFolder with 0 Cloudflare calls
    const deepSync = await on('a', `${E.D}const dd=await D.createDoc({title:'DeepDriveSync'});
      const p=(await D.db.byDoc(dd.id))[0];
      p.bg={a:'bg_deep_sync_1'};await D.db.put('pages',p);
      await D.db.setMeta('ocr_bg:bg_deep_sync_1',[{t:'Drive synced OCR line',b:[10,10,40,200]}]);
      await D.db.setMeta('deep:'+p.id,{v:1,pm:p.modified||0,lang:'hi',updatedAt:Date.now(),summary:'Drive synced Deep Index summary.',topics:['Drive Sync'],terms:[{term:'Estoppel',norm:'estoppel',meaning:'Prevents contradicting a prior statement.',tr:{hi:'विबंधन'}}]});
      return {docId:dd.id,pageId:p.id}`);
    await settle();
    await c.ev(`window.__nonDriveUrls=[];window.__origFDW=window.FDW;window.FDW=(f,u,o)=>{if(!String(u).startsWith('https://www.googleapis.com'))window.__nonDriveUrls.push(String(u));return window.__origFDW(f,u,o);};`);
    await on('a', `const DI=await import('/js/deepindex.js');await DI.syncDeepDriveAll()`);
    await on('b', `const DI=await import('/js/deepindex.js');await DI.syncDeepDriveAll()`);
    const deepDrive = await c.ev(`const f=[...FD.files.values()].find(x=>x.name==='ai_${deepSync.docId}.json');return {hasFile:!!f,ink:f?.appProperties?.ink,docId:f?.appProperties?.docId,nonDrive:window.__nonDriveUrls.slice()}`);
    const deepOnB = await on('b', `${E.D}const DI=await import('/js/deepindex.js');const r=await DI.getDeepPage('${deepSync.pageId}');const o=await D.db.getMeta('ocr_bg:bg_deep_sync_1');return {summary:r?.summary||'',ocr:o?.[0]?.t||''}`);
    await c.ev(`window.FDW=window.__origFDW;`);
    ok('Deep Index ai_<docId>.json syncs via Google Drive appDataFolder with 0 Cloudflare calls',
      deepDrive.hasFile && deepDrive.ink === 'ai' && deepDrive.docId === deepSync.docId && deepDrive.nonDrive.length === 0
      && deepOnB.summary === 'Drive synced Deep Index summary.' && deepOnB.ocr === 'Drive synced OCR line', { deepDrive, deepOnB });
    // Claude's review of vB23: the Gemini key's daily limit is shared by all the owner's devices, so only one device
    // indexes at a time (turn file ai_lock.json in Drive), and a device taking over counts the calls already made today.
    const DIx = `const DI=await import('/js/deepindex.js');`;
    for (const f of ['a', 'b']) await on(f, `${DIx}DI._setDeepDev('dev_${f}');DI._setLockWait(50);`);
    const keepDU = await c.ev(`return localStorage.getItem('inkleaf.deepUsage')`);
    const turnA = await on('a', `${DIx}return await DI._claimTurn()`);
    const turnB = await on('b', `${DIx}return await DI._claimTurn()`);
    const lockNow = () => c.ev(`const f=[...FD.files.values()].find(x=>x.name==='ai_lock.json');return f?JSON.parse(new TextDecoder().decode(f.data)):null`);
    const lock1 = await lockNow();
    await on('a', `${DIx}await DI._releaseTurn()`);
    const turnB2 = await on('b', `${DIx}return await DI._claimTurn()`);
    const lock2 = await lockNow();
    await on('b', `${DIx}await DI._releaseTurn()`);
    await c.ev(`const f=[...FD.files.values()].find(x=>x.name==='ai_lock.json');const DI=await import('/js/deepindex.js');
      f.data=new TextEncoder().encode(JSON.stringify({dev:'dev_c',on:false,at:Date.now(),day:DI.geminiDayKey(),calls:777}));`);
    const sharedCalls = await on('b', `${DIx}await DI._claimTurn();const n=DI.getDeepStatus().usedCalls;await DI._releaseTurn();return n`);
    for (const f of ['a', 'b']) await on(f, `${DIx}DI._setDeepDev('');DI._setLockWait(0);`);
    await c.ev(keepDU === null ? `localStorage.removeItem('inkleaf.deepUsage')` : `localStorage.setItem('inkleaf.deepUsage',${JSON.stringify(keepDU)})`);
    ok('only one device indexes at a time (turn file in Drive); the other takes over when it stops, with the calls already used today',
      turnA === true && turnB === false && lock1?.dev === 'dev_a' && lock1?.on === true && turnB2 === true && lock2?.dev === 'dev_b' && sharedCalls >= 777,
      { turnA, turnB, lock1, turnB2, lock2, sharedCalls });
    for (const f of ['a', 'b']) await on(f, `${S_}S._setDrivePace(2000,10000,5000);`);
    await c.ev(`localStorage.removeItem('inkleaf.syncSpeed');localStorage.removeItem('inkleaf.meterWarned');`);
    // Review 2026-12-03: a friend's notebook opened through a live link was sent into this person's own account.
    const gid = await on('a', `${E.D}const d=await D.createDoc({title:'FRIENDS'});const x=await D.db.get('docs',d.id);x.liveShare='x_y';x.modified=Date.now();await D.db.put('docs',x);return d.id`);
    await on('a', `${S_}await S.syncNow(false)`); await settle();
    const gOnCf = (await call(s1.token, `/blob/d/${gid}/0`)).status;
    ok("a friend's notebook opened through a link is never sent into your own account", gOnCf === 404, gOnCf);
    // a view-only guest
    const sh = await js(await call(s1.token, '/share/' + one, { method: 'POST', body: JSON.stringify({ allowedEmails: 'friend@test.local' }) }));
    await c.ev(`b.src='/?profile=dg${run}#/live/${sh.shareId}'`);
    await until(() => on('b', `return !!document.querySelector('.vp') && document.querySelector('.ro')!==null`).catch(() => false), 12000);
    ok('a view-only guest sees the notebook, read-only', await on('b', `return !!document.querySelector('.vp') && document.querySelector('.ro')!==null`));
    await on('b', `const x=[...document.querySelectorAll('button')].find(q=>/Read-only/.test(q.title));if(x)x.click();await new Promise(r=>setTimeout(r,300));`);
    ok('and cannot switch writing on', await on('b', `return document.querySelector('.ro')!==null`));
    // vB13 (owner: "everytime load it fresh and shows connecting to live notebook"): the friend's copy opens at once and
    // only what changed is fetched; with no internet the last saved copy is shown.
    const pillText = `return document.querySelector('.live-pill')?.textContent||''`;
    const reopen = async http => {
      await on('b', `location.hash='#/'`);
      await until(() => on('b', `return !document.querySelector('.vp')`).catch(() => false), 6000);
      await on('b', `${S_}window.__lv=[];S._setHttp(${http || `(u,o)=>{if(String(u).includes('/live/'))window.__lv.push(String(u));return fetch(u,o)}`});location.hash='#/live/${sh.shareId}'`);
      await until(() => on('b', `return !!document.querySelector('.vp') && /up to date|saved copy/i.test(document.querySelector('.live-pill')?.textContent||'')`).catch(() => false), 12000);
      return on('b', `return JSON.stringify({pages: window.__lv.filter(u=>u.includes('/blob/p/')).length, asked: window.__lv.length, pill: document.querySelector('.live-pill')?.textContent||'', open: !!document.querySelector('.vp')})`).then(JSON.parse);
    };
    const again1 = await reopen();
    ok("a friend opening a shared notebook again: it opens from the copy on their device, no page fetched again", again1.open && again1.pages === 0 && /up to date/i.test(again1.pill), again1);
    // vB14 (owner's phone screenshot): "Loading pages 100 of 421" filled the whole screen as a big oval, because the
    // pill's class "busy" also matched the full-screen wait cover .busy. The pill must stay a small line in every state.
    const pillSize = await on('b', `const p=document.querySelector('.live-pill');if(!p)return '{}';const o={cls:p.className};
      for(const k of ['busy','live','off']){const c=p.cloneNode(true);c.className=p.className.replace(/lp-\\w+/,'lp-'+k);c.hidden=false;document.body.append(c);const r=c.getBoundingClientRect();o[k]=Math.round(r.height)+'x'+Math.round(r.width);o[k+'ok']=r.height<60&&r.width<innerWidth*0.9;c.remove();}
      return JSON.stringify(o)`).then(JSON.parse);
    ok('the status line of a friend\'s notebook stays a small line (busy, live, offline), never a full-screen oval', /\blp-/.test(pillSize.cls) && !/(^|\s)busy(\s|$)/.test(pillSize.cls) && pillSize.busyok && pillSize.liveok && pillSize.offok, pillSize);
    await stroke('a', 'fr2');
    await on('a', `${S_}await S.syncNow(false)`);
    await until(async () => (await pgOnCf()).includes('fr2'), 10000);
    const again2 = await reopen();
    again2.b = await strokesOn('b');
    ok('after the owner wrote on one page, only that page is fetched', again2.pages === 1 && again2.b.includes('fr2'), again2);
    // vB43: if a friend's device already has the pages (seen.p matches) but a PDF/image asset was missing locally, re-opening fetches the missing file.
    await on('a', `${E.D}const t=Date.now();await D.db.put('assets',{id:'miss1',mime:'image/png',name:'m',data:new Uint8Array([1,2,3,4]).buffer,modified:t});
      const p=(await D.db.byDoc('${one}'))[0];p.items=[...p.items,{id:'imiss1',t:'im',x:10,y:10,w:20,h:20,a:'miss1',z:1}];p.modified=t;await D.db.put('pages',p);`);
    await on('a', `${S_}await S.syncNow(false)`);
    await reopen();
    await on('b', `${E.D}await D.db.put('assets',{id:'miss1',deleted:true},true);`);
    const againMiss = await reopen();
    const gotMiss = await on('b', `${E.D}const a=await D.db.get('assets','miss1');return a&&a.data?a.data.byteLength:0`);
    ok('a missing PDF or image on an already-synced shared page is fetched automatically', againMiss.pages === 0 && gotMiss === 4, { againMiss, gotMiss });
    const offline = await reopen(`()=>Promise.reject(new TypeError('Failed to fetch'))`);
    ok('with no internet the friend still reads the last saved copy', offline.open && /saved copy/.test(offline.pill), { ...offline, pill: await on('b', pillText) });
    await on('b', `${S_}S._setHttp((u,o)=>fetch(u,o))`);
    // vB15 (owner, 2026-12-06: "Save their writing on the sync server, so it reaches you even if your devices are off").
    // Before, a friend's writing only went out live and was lost unless the owner had the notebook open.
    await call(s1.token, '/share/' + one + '/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local' }) });
    await on('a', `location.hash='#/'`); // the owner's notebook is closed
    await reopen();
    await until(() => on('b', `return document.querySelector('.ro')===null`).catch(() => false), 8000);
    await on('b', `location.hash='#/'`);
    await until(() => on('b', `return !document.querySelector('.vp')`).catch(() => false), 6000);
    await stroke('b', 'gw1');
    await until(async () => (await pgOnCf()).includes('gw1'), 12000).catch(() => {});
    await on('a', `${S_}await S.syncNow(false)`);
    const gw = { cf: (await pgOnCf()).includes('gw1'), owner: (await strokesOn('a')).includes('gw1') };
    if (!gw.cf) gw.why = await on('b', `${S_}return JSON.stringify(await S._guestWhy('${one}'))`);
    ok("a friend who may write: their writing is saved on the sync server and reaches the owner's device, notebook closed", gw.cf && gw.owner, gw);
    // both wrote on the same page without seeing each other's writing: the friend's device merges, nothing is lost
    await stroke('a', 'ow2');
    await on('a', `${S_}await S.syncNow(false)`);
    await until(async () => (await pgOnCf()).includes('ow2'), 10000);
    await stroke('b', 'gw2');
    await until(async () => (await pgOnCf()).includes('gw2'), 12000).catch(() => {});
    const both = { cf: await pgOnCf(), b: await strokesOn('b') };
    ok('owner and friend writing on the same page at once: both kept (the friend merges and sends again)', ['gw1', 'ow2', 'gw2'].every(x => both.cf.includes(x)) && ['ow2', 'gw2'].every(x => both.b.includes(x)), { b: both.b });
    // vB30: voice notes both ways. The friend taps the owner's shared one (fetched then), never sees the "Only me" one;
    // what the friend recorded reaches the owner with its sound.
    const addVo = (f, id, sh, n) => on(f, `${E.D}const t=Date.now();await D.db.put('assets',{id:'${id}',mime:'audio/mp4',name:'v',data:new Uint8Array(${n}).fill(3).buffer,modified:t}${f === 'b' ? ',true' : ''});
      const p=(await D.db.byDoc('${one}'))[0];p.items=[...p.items,{id:'i${id}',t:'vo',x:10,y:10,w:52,h:24,c:'#a5d8ff',s:'${id}',d:5,${sh ? 'sh:1,' : ''}ra:'${id}',a:'${id}',z:9,m:t}];p.modified=t;await D.db.put('pages',p);`);
    const vosOn = f => on(f, `${E.D}return (await D.db.byDoc('${one}')).filter(p=>!p.deleted).flatMap(p=>p.items).filter(i=>i.t==='vo').map(i=>i.id+(i.a?'':'!')).sort().join()`);
    const bytesOn = (f, id) => on(f, `${E.D}const a=await D.db.get('assets','${id}');return a&&a.data?a.data.byteLength:0`);
    await addVo('a', 'ownershared1', true, 3000); await addVo('a', 'ownerprivate', false, 3000);
    await on('a', `${S_}await S.syncNow(false)`); await settle();
    await reopen();
    const fv = { sees: await vosOn('b'), before: await bytesOn('b', 'ownershared1') };
    fv.got = await on('b', `${S_}${E.D}const p=(await D.db.byDoc('${one}')).find(p=>p.items.some(i=>i.id==='iownershared1'));return p?await S.fetchLiveSound('${one}',p.id,'ownershared1'):'no page'`);
    fv.after = await bytesOn('b', 'ownershared1');
    ok('a friend hears a voice note the owner shared and does not see the "Only me" one', fv.sees === 'iownershared1' && fv.before === 0 && fv.got === true && fv.after === 3000, fv);
    await on('b', `location.hash='#/'`); await until(() => on('b', `return !document.querySelector('.vp')`).catch(() => false), 6000);
    await addVo('b', 'friendvoice1', true, 1_500_000);
    await until(async () => await on('a', `${S_}await S.syncNow(false);return true`) && await bytesOn('a', 'friendvoice1') === 1_500_000, 15000).catch(() => {});
    const ov = { owner: await vosOn('a'), bytes: await bytesOn('a', 'friendvoice1') };
    ok("what a friend records reaches the owner with its sound, and the owner's \"Only me\" note is untouched", ov.owner === 'ifriendvoice1,iownerprivate,iownershared1' && ov.bytes === 1_500_000, ov);
    // the owner syncing through Google Drive still gets a friend's writing (it comes from Cloudflare, once a minute)
    await on('a', `${S_}S._setHttp((u,o)=>parent.FDW('a',u,o));S._setSpeed('drive')`);
    await until(async () => (await on('a', `${S_}return S.syncRoute().route`)) === 'drive', 5000);
    await stroke('b', 'gw3');
    await until(async () => (await pgOnCf()).includes('gw3'), 12000).catch(() => {});
    await on('a', `${S_}await S._pullSharedCf(true)`);
    const viaDrive = (await strokesOn('a')).includes('gw3');
    await on('a', `${S_}S._setSpeed(null);S._setHttp((u,o)=>fetch(u,o))`);
    await until(async () => (await on('a', `${S_}return S.syncRoute().route`)) === 'live', 5000).catch(() => {});
    ok("the owner syncing through Google Drive still gets a friend's writing", viaDrive, await strokesOn('a'));
    // the owner's strokes coming in live are not sent back by the friend (one upload per owner stroke per friend)
    const sent = await on('b', `${S_}const d=(await (await import('/js/db.js')).db.get('docs','${one}'));return await S._pushGuest(d,null)`);
    ok("a friend's device in step sends nothing", sent === 0, sent);
    await call(s1.token, '/share/' + one + '/permission', { method: 'PUT', body: JSON.stringify({ canWrite: false, allowedEmails: 'friend@test.local' }) });
    // v110 review (agy): a friend's notebook opened through a link is not shown in the library; the owner opening their
    // OWN live link stays the owner (v110 marked it a friend's notebook, and that device never sent it again).
    const libIds = await on('a', `const L=await import('/js/library.js');return (await L.liveDocs()).map(d=>d.id).join(',')`);
    ok("a friend's notebook opened through a link is not shown in your library", !libIds.includes(gid) && libIds.includes(one), { gid, one, libIds });
    await on('a', `location.hash='#/live/${sh.shareId}'`);
    await until(() => on('a', `return location.hash==='#/d/${one}' && !!document.querySelector('.vp')`).catch(() => false), 12000);
    const ownLink = { hash: await on('a', 'return location.hash'), marked: ((await doc('a', one)) || {}).liveShare || '' };
    await stroke('a', 'own1');
    await on('a', `${S_}await S.syncNow(false)`);
    await until(async () => (await pgOnCf()).includes('own1'), 10000);
    ownLink.sent = (await pgOnCf()).includes('own1');
    ok('opening your own live link opens your own notebook, and it still syncs', ownLink.hash === `#/d/${one}` && !ownLink.marked && ownLink.sent, ownLink);
    await on('a', `location.hash='#/'`);
    // vB55 (owner, 2026-12-31: "a friend shared their journal to me, and my own journal is now deleted"): every journal
    // has the id 'journal'. b is the friend's device, with a journal of its own.
    const jPage = (id, day, ink) => `{id:'${id}',docId:'journal',w:595,h:842,template:'ruled',paper:'white',pdf:null,bg:null,day:'${day}',items:[{id:'${ink}',t:'tx',x:1,y:1,w:9,h:9,s:'x',z:1,m:t}],dels:{},modified:t}`;
    const mkJournal = (f, pgs) => on(f, `${E.D}const t=Date.now();const ps=[${pgs.map(p => jPage(...p)).join()}];await D.db.putMany('pages',ps);await D.db.put('docs',{...D.newJournal(t),pages:ps.map(p=>p.id)});return 1`);
    const jInk = f => on(f, `${E.D}const d=await D.db.get('docs','journal');return (d.liveShare?'FRIEND:':'')+(await D.loadPages(d)).flatMap(p=>p.items.map(i=>i.id)).join()`);
    await on('b', `location.hash='#/'`);
    await until(() => on('b', `return !document.querySelector('.vp')`).catch(() => false), 6000);
    await mkJournal('a', [['ownj1', '2026-12-01', 'oj1'], ['ownj2', '2026-12-03', 'oj2']]);
    await mkJournal('b', [['frij1', '2026-12-01', 'fj1'], ['frij2', '2026-12-02', 'fj2']]);
    await on('a', `${S_}await S.syncNow(false)`); await on('b', `${S_}await S.syncNow(false)`); await settle();
    const jsh = await js(await call(s1.token, '/share/journal', { method: 'POST', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local' }) }));
    await call(s1.token, '/share/journal/permission', { method: 'PUT', body: JSON.stringify({ canWrite: true, allowedEmails: 'friend@test.local' }) });
    await on('b', `location.hash='#/live/${jsh.shareId}'`);
    await until(() => on('b', `return !!document.querySelector('.vp') && /up to date/i.test(document.querySelector('.live-pill')?.textContent||'')`).catch(() => false), 12000);
    const jid = 'journal_' + jsh.shareId;
    const jo = { mine: await jInk('b'), theirs: await on('b', `${E.D}return (await D.db.byDoc('${jid}')).filter(p=>!p.deleted).flatMap(p=>p.items.map(i=>i.id)).sort().join()`), open: await on('b', `return !!document.querySelector('.vp')`) };
    ok("opening a friend's journal leaves your own journal as it was", jo.open && jo.mine === 'fj1,fj2' && jo.theirs === 'oj1,oj2', jo);
    await on('b', `location.hash='#/'`);
    await until(() => on('b', `return !document.querySelector('.vp')`).catch(() => false), 6000);
    await on('b', `${E.D}${S_}const p=await D.db.get('pages','ownj1');const t=Date.now();p.items=[...p.items,{id:'fw1',t:'tx',x:5,y:5,w:9,h:9,s:'y',z:2,m:t}];p.modified=t;await D.db.put('pages',p);await S.syncNow(false)`);
    await until(async () => { await on('a', `${S_}await S.syncNow(false)`); return /fw1/.test(await jInk('a')); }, 12000).catch(() => {});
    ok("writing in a friend's journal reaches the friend's journal", (await jInk('a')) === 'oj1,fw1,oj2' && (await jInk('b')) === 'fj1,fj2', { a: await jInk('a'), b: await jInk('b') });
    // the damage older versions did, put back on this device: the friend's record over the own one, own pages marked
    // deleted (frij2 also emptied, as "Remove from Shared" did), the friend's pages under 'journal'
    const jr = await on('b', `${E.D}${S_}const sid='${jsh.shareId}',k='live_'+sid;
      const seen=await D.db.getMeta(k);seen.docId='journal';delete seen.rid;await D.db.setMeta(k,seen);
      const g=await D.db.get('docs','${jid}');await D.db.put('docs',{...g,id:'journal',liveShare:sid},true);await D.db.put('docs',{id:'${jid}',deleted:true,pages:[],modified:1},true);
      for(const p of await D.db.byDoc('${jid}'))await D.db.put('pages',{...p,docId:'journal'},true);
      for(const id of ['frij1','frij2']){const p=await D.db.get('pages',id);await D.db.put('pages',{...p,deleted:true,...(id==='frij2'?{items:[]}:{})},true);}
      await D.db.put('pages',{id:'erased1',docId:'journal',w:1,h:1,items:[],dels:{},deleted:true,modified:5},true);
      Object.assign(await S._journalSeen(sid),seen);await S.healJournal();await S.syncNow(false);return 1`);
    await until(async () => (await jInk('b')) === 'fj1,fj2', 12000).catch(() => {});
    const jh = { ran: jr, mine: await jInk('b'), theirs: await on('b', `${E.D}return (await D.db.byDoc('${jid}')).filter(p=>!p.deleted).flatMap(p=>p.items.map(i=>i.id)).sort().join()`), erased: await on('b', `${E.D}return !!(await D.db.get('pages','erased1')).deleted`) };
    ok('a journal overwritten by an older version comes back, emptied pages too; the pages of the friend move out', jh.mine === 'fj1,fj2' && jh.theirs === 'fw1,oj1,oj2' && jh.erased, jh);
    // the overwritten record, sent by a device on an older version, arrives through sync
    await on('b', `${E.D}${S_}const d=await D.db.get('docs','journal');await D.db.put('docs',{...d,liveShare:'${jsh.shareId}',modified:Date.now()},true);await S.healJournal();await S.syncNow(false);return 1`);
    ok('...and again if another device sends the overwritten record', (await jInk('b')) === 'fj1,fj2', await jInk('b'));
    // a journal sent as a file
    const jf = await on('b', `${E.D}${S_}const t=Date.now();const ids=await S.importBackup(new File([JSON.stringify({app:'inkleaf',version:1,kind:'notebook',docs:[{...D.newJournal(t),pages:['filej1']}],pages:[${jPage('filej1', '2026-12-05', 'ff1')}],assets:[]})],'j.inkleaf'));
      return JSON.stringify({ids,n:(await D.loadPages(await D.db.get('docs',ids[0]))).length})`).then(JSON.parse);
    ok('a journal received as a file becomes a notebook of its own', jf.ids[0] !== 'journal' && jf.n === 1 && (await jInk('b')) === 'fj1,fj2', { ...jf, mine: await jInk('b') });
    // Moving a shared notebook to the Recycle bin stops sharing it automatically (friend's Shared tab drops it too).
    await on('a', `const D=await import('/js/db.js');const d=await D.db.get('docs','${one}');if(d){d.trashed=Date.now();await D.db.put('docs',d);}`);
    await until(async () => !(await call(s1.token, '/share/' + one).then(r => r.json()).catch(() => ({ shared: true }))).shared, 10000);
    await on('b', `location.hash='#/'`);
    await until(() => on('b', `return !document.querySelector('.vp')`).catch(() => false), 6000);
    await on('b', `location.hash='#/live/${sh.shareId}'`);
    await until(() => on('b', `return /Sharing ended/.test(document.body.textContent)`).catch(() => false), 12000);
    const ended = { screen: await on('b', `return /Sharing ended/.test(document.body.textContent) && !document.querySelector('.vp')`), copy: !!(await doc('b', one)) && !(await doc('b', one)).deleted };
    ok("sharing stopped (or moved to Bin): the friend is told, and the copy on their device is removed", ended.screen && !ended.copy, ended);
    const e = [...new Set(c.errors)].filter(x => !/offline/.test(x));
    ok('two devices: no errors', !e.length, e.slice(0, 3).join(' ; '));
  });
  // Opening (v101): from the copy kept on the device, without waiting for the network. Times are the app's own clock:
  // ms from the start of loading until the first screen is up (performance mark 'inkleaf-ready').
  if (want('opening')) await section('opening', async () => {
    console.log('   ...opening fast, and without a network');
    c.log('Opening: fast, and without a network', 'h');
    c.errors.length = 0;
    await c.size(1194, 834);
    const prof = 'op' + fresh(), secs = x => x ? (x / 1000).toFixed(2) + ' s' : 'never';
    let n = 0;
    const open = async () => {
      const k = ++n;
      await c.ev(`location.href='/app/?profile=${prof}&n=${k}'`).catch(() => {});
      return until(() => c.ev(`return location.search.includes('n=${k}') && performance.getEntriesByName('inkleaf-ready')[0]?.startTime`), 20000);
    };
    netReset(); net.delay = 250; // a slow network: every answer takes a quarter of a second
    const before = await open(); // without the offline copy every file comes over the network, as every start did before v101
    net.delay = 0; net.sw = true;
    await open();
    ok('the offline copy is made on the first visit', !!await until(() => c.ev('return !!navigator.serviceWorker.controller'), 15000));
    net.delay = 250;
    const after = await open();
    const swInfo = await c.ev("const r=await navigator.serviceWorker.getRegistration();const k=await caches.keys();const n=[];for(const x of k)n.push(x+':'+(await (await caches.open(x)).keys()).length);return JSON.stringify({ctl:navigator.serviceWorker.controller?.scriptURL,active:r?.active?.state,waiting:!!r?.waiting,installing:!!r?.installing,caches:n})").catch(e => e.message);
    ok('opens fast on a slow network', before && after && after < before / 2, `${secs(before)} without the copy, ${secs(after)} with it; ${swInfo}`);
    console.log(`         opening on a slow network: ${secs(before)} without the copy, ${secs(after)} with it`);
    net.delay = 0; net.mode = 'hang';
    const hang = await open();
    ok('opens when the network answers nothing', hang && hang < 4000, secs(hang));
    netReset(); net.sw = true; net.mode = 'down';
    ok('opens offline', !!await open());
    net.mode = ''; net.swVer = 'inkleaf-v999'; // a new release appears
    await c.ev('(await navigator.serviceWorker.getRegistration())?.update().catch(()=>{})');
    const news = await until(() => c.ev(`const t=[...document.querySelectorAll('.toast')].find(t=>/new version/.test(t.textContent));return t&&getComputedStyle(t).pointerEvents`), 15000);
    ok('a new version is fetched in the background and offered, with a button that takes taps', news === 'auto', news);
    await c.ev(`[...document.querySelectorAll('.toast button')].find(b=>b.textContent==='Reload')?.click()`).catch(() => {});
    const keys = await until(async () => { const v = await c.ev(`return !document.querySelector('.toast-act')&&performance.getEntriesByName('inkleaf-ready')[0]&&(await caches.keys()).join(',')`); return v === 'inkleaf-v999' && v; }, 10000);
    ok('Reload loads it, and the old copy is removed', keys === 'inkleaf-v999', keys);
    await c.ev('for(const r of await navigator.serviceWorker.getRegistrations())await r.unregister();for(const k of await caches.keys())await caches.delete(k);');
    netReset();
    await c.ev("location.href='/privacy.html'").catch(() => {}); // nothing left inside /app/, so the copy-keeper really goes
    await until(() => c.ev("return location.pathname==='/privacy.html'"), 5000);
    const e = [...new Set(c.errors)];
    ok('opening: no errors', !e.length, e.slice(0, 3).join(' ; '));
  });
  await c.close(failed.length ? `${failed.length} of ${passed + failed.length} checks FAILED. Do not publish.` : `All ${passed} checks passed. You can close this tab.`, failed.length > 0);
  if (failed.length && c.hiddenTimes) console.log('\nNote: the check tab was out of sight at times, which can make checks fail. Run it again before judging.');
  if (c.pictures) console.log(`\nPictures of every check: ${path.join(c.pictures, 'index.html')} (the last 3 runs are kept)`);
}

if (mf) await mf.dispose().catch(() => {});
site.close();
// Time report: the parts, then the slowest checks. In brackets: how much of it was fixed waiting.
const sec = ms => (ms / 1000).toFixed(1).padStart(6) + ' s';
console.log('\nTime (fixed waiting in brackets):');
for (const p of parts) console.log(`  ${sec(p.ms)}  (${sec(p.wait).trim()})  ${p.name}`);
console.log('Slowest checks (time since the check before it):');
for (const t of [...times].sort((a, b) => b.ms - a.ms).slice(0, 15)) console.log(`  ${sec(t.ms)}  (${sec(t.wait).trim()})  ${t.name}`);
if (ONLY.length) console.log(`\nOnly these parts were run: ${ONLY.join(', ')}. Run the whole check before publishing.`);
console.log(`\n${passed} passed, ${failed.length} failed.`);
if (failed.length) { console.log('\nDO NOT PUBLISH. Failed:'); for (const f of failed) console.log('  - ' + f); } else console.log(ONLY.length ? 'Everything in these parts is fine. This was not the whole check: run it all before publishing.' : 'Everything is fine: ready to publish.');
process.exit(failed.length ? 1 : 0);

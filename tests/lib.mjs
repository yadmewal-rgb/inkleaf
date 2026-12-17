// Runs the app checks in a normal tab of the owner's own Chrome (their wish, 2026-11-25: no separate window).
// The tab shows the app in a frame and asks this program what to do next. It lives on its own local address, so it
// cannot reach the real Inkleaf library, and the app in it gets a pretend clipboard.
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';

const EXE = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(p => fs.existsSync(p));

// Out of sight (another tab in front, or the window covered) Chrome hardly runs the app, so everything waits.
const GIVE_UP = 10 * 60e3;
const tab = { hidden: false, since: 0, times: 0, closed: '' };
function setHidden(on) {
  if (on === tab.hidden) return;
  tab.hidden = on;
  if (!on) return;
  tab.since = Date.now();
  tab.times++;
  console.log('   PAUSED: click the "Inkleaf check" tab in Chrome to go on.');
}

// Waiting only counts while the check tab can be seen, and allows it a moment to catch up after being out of sight.
// waited() = milliseconds spent in fixed waits so far (for the time report at the end of the check).
let sleptMs = 0;
export const waited = () => sleptMs;
export const sleep = async ms => { sleptMs += ms; await pause(ms); };
// The same wait, not counted as fixed waiting: for "wait until it is ready" loops.
export const pause = async ms => {
  for (let left = ms; left > 0 && !tab.closed;) {
    const t = Date.now();
    await new Promise(r => setTimeout(r, Math.min(100, left)));
    left = tab.hidden ? Math.max(left, 1500) : left - (Date.now() - t);
  }
};

// Put in front of everything else in the app's page, for the checks only.
export const INJECT = `<script>
(() => {
  window.__noDeepAuto = true; // Deep AI Indexing must not start by itself during a check
  window.__deepGap = 0; // no 4.5 s gap between Gemini calls during a check (vB24 pacing)
  // The checks are for a laptop with a mouse. The owner's touch-screen laptop sometimes gets "touch only, no mouse" from
  // Chrome (2026-12-12, Windows itself in laptop mode): notebooks then open view-only, as on a phone, and the writing
  // checks fail. So in JavaScript the pointer is always a mouse here (CSS media queries cannot be changed this way).
  const realMM = window.matchMedia.bind(window);
  const mouse = q => /hover\\s*:\\s*none|pointer\\s*:\\s*(coarse|none)/.test(q) ? false : /hover\\s*:\\s*hover|pointer\\s*:\\s*fine/.test(q) ? true : null;
  window.matchMedia = q => {
    const m = realMM(q), v = mouse(String(q));
    if (v === null) return m;
    return { matches: v, media: m.media, onchange: null, addEventListener: m.addEventListener.bind(m), removeEventListener: m.removeEventListener.bind(m), addListener: m.addListener.bind(m), removeListener: m.removeListener.bind(m), dispatchEvent: m.dispatchEvent.bind(m) };
  };

  const tell = m => { if (!/ResizeObserver loop/.test(m)) top.postMessage({ inkleafError: m }, location.origin); };
  addEventListener('error', e => { if (e.message) tell(String(e.error && e.error.stack || e.message).split('\\n').slice(0, 2).join(' | ')); });
  addEventListener('unhandledrejection', e => tell(String(e.reason && (e.reason.stack || e.reason.message) || e.reason).split('\\n').slice(0, 2).join(' | ')));
  // No real downloads from the check tab (owner, 2026-12-17: exported test PDFs landed in Downloads and Chrome opened
  // each one in Adobe Reader). A download link is noted in window.__downloads instead of being followed.
  const realClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute('download')) { (window.__downloads = window.__downloads || []).push(this.getAttribute('download')); return; }
    return realClick.call(this);
  };
  let text = '';
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { text = String(t); }, readText: async () => text, read: async () => [], write: async () => {} } });
})();
</script>`;

const PAGE = key => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Inkleaf check</title><style>
body{margin:0;font:14px/1.45 system-ui,sans-serif;background:#f4f3ef;color:#1c1d21;display:grid;grid-template-columns:330px 1fr;height:100vh;overflow:hidden}
#side{padding:14px;overflow:auto;border-right:1px solid #d5d3cc;background:#fff}h1{font-size:17px;margin:0 0 6px}
#state{padding:8px 10px;border-radius:8px;background:#e2efe9;margin-bottom:10px}#state.bad{background:#fbe0e0}#state.wait{background:#fff0c9}
#log div{padding:2px 0;border-bottom:1px solid #eee}#log .f{color:#c01818;font-weight:600}#log .h{font-weight:700;margin-top:8px}
#stage{position:relative;overflow:hidden}#f{border:0;background:#fff;position:absolute;left:0;top:0;transform-origin:0 0}
#log .pic{cursor:pointer}#log .pic:hover{background:#eef3fb}#log .pic.on{background:#dbe7fb}
#pic{position:absolute;inset:0;background:#f4f3ef;display:flex;flex-direction:column;z-index:5}#pic[hidden]{display:none}#pic .bar{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:6px 10px;background:#fff;border-bottom:1px solid #d5d3cc}#pic .bar b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#pic .frame{position:relative;flex:1;overflow:hidden}#pic iframe{border:0;background:#fff;position:absolute;left:0;top:0;transform-origin:0 0}
</style></head><body><div id="side"><h1>Inkleaf check</h1><div id="state">Starting...</div><div id="log"></div></div><div id="stage"><iframe id="f"></iframe></div>
<script src="/__pictures.js?k=${key}" data-k="${key}"></script>
<script>
const K='${key}',f=document.getElementById('f'),stage=document.getElementById('stage'),state=document.getElementById('state'),log=document.getElementById('log');
let W=1194,H=834,errs=[],ended=false;
const post=(p,o)=>fetch(p+'?k='+K,{method:'POST',body:JSON.stringify(o||{})});
const fit=()=>{const k=Math.min(1,stage.clientWidth/W,stage.clientHeight/H);f.style.width=W+'px';f.style.height=H+'px';f.style.transform='scale('+k+')';};
addEventListener('resize',fit);
addEventListener('message',e=>{if(e.origin===location.origin&&e.data&&e.data.inkleafError)errs.push(e.data.inkleafError);});
const say=(t,c)=>{state.textContent=t;state.className=c||'';};
const seen=()=>post('/__seen',{hidden:document.hidden}).catch(()=>{});
document.addEventListener('visibilitychange',()=>{if(!ended)seen();});
addEventListener('pagehide',()=>{if(!ended)navigator.sendBeacon('/__closed?k='+K);});
const visible=async()=>{if(!document.hidden)return;await seen();document.title='PAUSED - click here - Inkleaf check';say('Paused: please keep this tab in front.','wait');while(document.hidden)await new Promise(r=>setTimeout(r,300));await seen();document.title='Inkleaf check';await new Promise(r=>setTimeout(r,1500));};
// Nothing of the app keeps running in this tab, or keeps its test library open.
const blank=async()=>{if(f.contentWindow.location.href==='about:blank')return;await new Promise(r=>{f.onload=r;f.src='about:blank';});};
const jobs={
 size:async m=>{W=m.w;H=m.h;fit();},
 dark:async m=>{f.style.colorScheme=m.on?'dark':'light';},
 go:async m=>{await new Promise(r=>{f.onload=r;f.src=m.url;});},
 ev:async m=>f.contentWindow.eval('(async()=>{'+m.code+'})()'),
 clean:async()=>{await blank();for(const d of await indexedDB.databases())if(/^inkleaf/.test(d.name))await new Promise(r=>{const q=indexedDB.deleteDatabase(d.name);q.onsuccess=q.onerror=q.onblocked=r;});for(const k of Object.keys(localStorage))if(/^inkleaf/.test(k))localStorage.removeItem(k);if(navigator.serviceWorker)for(const r of await navigator.serviceWorker.getRegistrations())await r.unregister();for(const k of await caches.keys())if(/^inkleaf/.test(k))await caches.delete(k);},
 end:async m=>{if(window.picFlush)await picFlush();ended=true;say(m.text+(m.pics?' Click a check on the left to see the app at that moment.':''),m.bad?'bad':'');document.title=(m.bad?'FAILED':'OK')+' - Inkleaf check';}
};
(async()=>{
 fit();
 while(!ended){
  let m;
  try{m=await (await fetch('/__next?k='+K)).json();}catch(e){if(!ended){ended=true;await blank();document.title='Stopped - Inkleaf check';say('The check program has stopped. You can close this tab.','bad');}return;}
  const added=[];for(const l of m.log||[]){const d=document.createElement('div');d.textContent=l.t;d.className=l.c||'';log.append(d);added.push(d);d.scrollIntoView({block:'nearest'});}
  if(added.length&&window.picHook)try{picHook(added);}catch(e){}
  if(!m.type)continue;
  if(m.type!=='end'){await visible();say('Testing. Please leave this tab in front; you need not do anything.');}
  const out={id:m.id};
  try{const v=await jobs[m.type](m);out.value=v===undefined?null:v;}catch(e){out.error=String(e&&e.stack||e).slice(0,600);}
  await new Promise(r=>setTimeout(r)); // errors are reported a moment after they happen
  out.errs=errs;errs=[];
  await post('/__result',out).catch(()=>{});
 }
})();
</script></body></html>`;

// Pictures of every check (pictures.js) are saved in shotsDir/<date and time>/: 001.html ..., a/ (their WebP files
// and styles, shared), and index.html to look through them later (open it in Chrome). Only the last 3 runs are kept
// (owner, 2026-12-03: "save only last 3 test only then delete automatically").
const KEEP_RUNS = 3;
function picturesRun(shotsDir) {
  if (!shotsDir) return null;
  fs.mkdirSync(shotsDir, { recursive: true });
  const old = fs.readdirSync(shotsDir).filter(d => /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$/.test(d)).sort();
  for (const d of old.slice(0, Math.max(0, old.length - (KEEP_RUNS - 1)))) fs.rmSync(`${shotsDir}/${d}`, { recursive: true, force: true });
  const p = n => String(n).padStart(2, '0'), t = new Date();
  const dir = `${shotsDir}/${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}_${p(t.getHours())}-${p(t.getMinutes())}-${p(t.getSeconds())}`;
  fs.mkdirSync(dir + '/a', { recursive: true });
  return { dir, list: [] };
}
const INDEX = (title, list) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>
body{margin:0;font:14px/1.45 system-ui,sans-serif;background:#f4f3ef;color:#1c1d21;display:grid;grid-template-columns:330px 1fr;height:100vh;overflow:hidden}
#side{padding:14px;overflow:auto;border-right:1px solid #d5d3cc;background:#fff}h1{font-size:17px;margin:0 0 8px}
#side div{padding:2px 4px;border-bottom:1px solid #eee;cursor:pointer}#side div:hover{background:#eef3fb}#side div.on{background:#dbe7fb}#side .f{color:#c01818;font-weight:600}
#stage{position:relative;overflow:hidden}iframe{border:0;background:#fff;position:absolute;left:0;top:0;transform-origin:0 0}
</style></head><body><div id="side"><h1>${title}</h1><p style="margin:0 0 8px;color:#666">Click a check (or use the arrow keys) to see the app at that moment.</p></div><div id="stage"><iframe></iframe></div>
<script>const L=${JSON.stringify(list).replace(/</g, '\\u003c')};const side=document.getElementById('side'),fr=document.querySelector('iframe'),stage=document.getElementById('stage');let on=null;
const show=(x,d)=>{if(on)on.classList.remove('on');on=d;d.classList.add('on');fr.style.width=x.w+'px';fr.style.height=x.h+'px';fr.style.transform='scale('+Math.min(1,stage.clientWidth/x.w,stage.clientHeight/x.h)+')';fr.src=x.file;};
for(const x of L){const d=document.createElement('div');d.textContent=(x.bad?'✗ ':'✓ ')+x.name;if(x.bad)d.className='f';d.onclick=()=>show(x,d);side.append(d);}
addEventListener('keydown',e=>{if(!on||!/Arrow(Up|Down)/.test(e.key))return;const n=e.key==='ArrowDown'?on.nextElementSibling:on.previousElementSibling;if(n&&n.onclick){e.preventDefault();n.click();n.scrollIntoView({block:'nearest'});}});
const first=side.querySelector('.f')||side.querySelector('div');if(first)first.click();</script></body></html>`;

export function ownChrome(opts = {}) {
  const key = crypto.randomBytes(16).toString('hex');
  let pics = null; // made with the first picture, so a run without the browser leaves no empty folder
  const usePics = () => pics || (pics = picturesRun(opts.shots));
  const errors = [], wait = new Map(), queue = [];
  let log = [], poll = null, nextId = 0, connected = false;
  const send = (res, o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  const pump = () => {
    if (!poll || (!queue.length && !log.length)) return;
    const res = poll;
    poll = null;
    send(res, { ...(queue.shift() || {}), log });
    log = [];
  };
  const fail = why => { if (!tab.closed) tab.closed = why; for (const w of wait.values()) w.rej(new Error(why)); wait.clear(); };
  const job = (type, o = {}) => new Promise((res, rej) => {
    if (tab.closed) { rej(new Error(tab.closed)); return; }
    const id = ++nextId;
    let left = 90;
    const t = setInterval(() => { if (!tab.hidden && --left <= 0) { wait.delete(id); clearInterval(t); rej(new Error('the check tab did not answer')); } }, 1000);
    const done = fn => v => { clearInterval(t); fn(v); };
    wait.set(id, { res: done(res), rej: done(rej) });
    queue.push({ id, type, ...o });
    pump();
  });
  return {
    errors,
    get hiddenTimes() { return tab.times; },
    get closed() { return tab.closed; },
    // Answers the tab's requests; false = not one of them.
    handle(q, r) {
      const u = new URL(q.url, 'http://localhost');
      if (!u.pathname.startsWith('/__')) return false;
      if (u.searchParams.get('k') !== key) { r.writeHead(403); r.end(); return true; }
      if (u.pathname === '/__check') { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); r.end(PAGE(key)); return true; }
      if (u.pathname === '/__next') { connected = true; if (poll) send(poll, {}); poll = r; pump(); return true; }
      if (u.pathname === '/__pictures.js') { r.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); r.end(fs.readFileSync(new URL('./pictures.js', import.meta.url))); return true; }
      const chunks = [];
      q.on('data', d => { chunks.push(d); });
      q.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (u.pathname === '/__asset') { // a picture's WebP file or styles, named by its contents
          const h = u.searchParams.get('h') || '';
          if (usePics() && /^[0-9a-f]{20}\.(webp|css)$/.test(h) && !fs.existsSync(`${pics.dir}/a/${h}`)) fs.writeFileSync(`${pics.dir}/a/${h}`, raw);
          send(r, {});
          return;
        }
        if (u.pathname === '/__shot') {
          try {
            const m = JSON.parse(raw.toString());
            if (usePics() && Number.isInteger(m.n)) {
              const file = String(m.n).padStart(3, '0') + '.html';
              fs.writeFileSync(`${pics.dir}/${file}`, String(m.html || '').replace(/__INKH_([0-9a-f]{20}\.(?:webp|css))__/g, 'a/$1'));
              pics.list.push({ file, name: String(m.name || ''), bad: !!m.bad, w: m.w, h: m.h });
              pics.list.sort((a, b) => a.file < b.file ? -1 : 1);
              fs.writeFileSync(`${pics.dir}/index.html`, INDEX('Inkleaf check ' + pics.dir.split('/').pop().replace('_', ' '), pics.list));
            }
          } catch { /* a picture that did not arrive whole */ }
          send(r, {});
          return;
        }
        const m = raw.length ? JSON.parse(raw.toString()) : {};
        if (u.pathname === '/__seen') setHidden(!!m.hidden);
        else if (u.pathname === '/__closed') fail('the check tab was closed');
        else if (u.pathname === '/__result') {
          errors.push(...(m.errs || []));
          const w = wait.get(m.id);
          wait.delete(m.id);
          if (w) { if (m.error) w.rej(new Error(m.error)); else w.res(m.value); }
        }
        send(r, {});
      });
      return true;
    },
    async open(web, opts2 = {}) {
      const url = `${web}/__check?k=${key}`;
      if (opts2.wait) {
        console.log('CHECK_URL=' + url);
        for (let i = 0; i < 360 && !connected; i++) await new Promise(r => setTimeout(r, 250));
        if (!connected) { fail('the check tab did not connect'); throw new Error(tab.closed); }
      } else {
        if (!EXE) { fail('Google Chrome was not found on this computer'); throw new Error(tab.closed); }
        spawn(EXE, [url], { detached: true, stdio: 'ignore' }).unref(); // a new tab, if Chrome is already running
        for (let i = 0; i < 120 && !connected; i++) await new Promise(r => setTimeout(r, 250));
        if (!connected) { fail('the check tab did not open in Chrome'); throw new Error(tab.closed); }
      }
      setInterval(() => { if (tab.hidden && Date.now() - tab.since > GIVE_UP) fail('the check tab was out of sight for 10 minutes; run the check again and keep it in front'); }, 1000).unref();
      await job('clean'); // whatever an earlier check that was cut off has left behind
    },
    log(t, c) { log.push({ t, c }); pump(); },
    // Fixed waits written inside the page code count too (each once; a wait inside a loop counts once).
    ev: code => { for (const m of code.matchAll(/setTimeout\(r,\s*(\d+)\)/g)) sleptMs += Number(m[1]); return job('ev', { code }); },
    size: (w, h) => job('size', { w, h }),
    dark: on => job('dark', { on }),
    go: async (url, ms = 1800) => { await job('go', { url }); await sleep(ms); },
    // Where this run's pictures are saved (null without pictures).
    get pictures() { return pics && pics.dir; },
    async close(text, bad) {
      await job('clean').catch(() => {});
      await job('end', { text, bad, pics: !!opts.shots }).catch(() => {});
    }
  };
}

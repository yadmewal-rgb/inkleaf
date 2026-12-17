// Answers shown inside the hold-to-select box (vB20, owner: "cant we open translate, meaning, search in the same box?",
// chose: free services first, Gemini where they cannot help, Hindi by default; vB21: Google Search via Gemini +
// Wikipedia + Copy image).
// - translate: Google's free translation link (the one its own web widget uses; unofficial) -> Gemini if it fails
// - meaning:   a free English dictionary for one word -> Gemini for a phrase, or when asked "in context"
// - search:    Google Search via Gemini grounding (with clickable source links), or Wikipedia summary + picture
import { countedFetch } from './meters.js';
import { call } from './sync.js';
import { getActiveHwModel, reportDirectAi, noteGeminiRefusal, nextUsableModel, isModelUsable } from './hwsearch.js';
import { lookupDeepTerm, getDeepPage } from './deepindex.js';

export function getDeepPageContext(pageId) {
  return pageId ? getDeepPage(pageId) : Promise.resolve(null);
}

export const LANGS = [
  ['hi', 'Hindi'], ['en', 'English'], ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi'],
  ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['or', 'Odia'], ['ur', 'Urdu'],
  ['ne', 'Nepali'], ['sa', 'Sanskrit'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['ar', 'Arabic'],
  ['ru', 'Russian'], ['ja', 'Japanese'], ['zh-CN', 'Chinese']
];
export const langName = code => (LANGS.find(l => l[0] === code) || [code, code])[1];

async function getJson(url) {
  const r = await countedFetch(fetch, url);
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return r.json();
}

// The words Gemini is asked about (the same wording as the server's /ai/explain).
export function aiPrompt(kind, text, { to = 'hi', context = '', question = '' } = {}) {
  if (kind === 'translate') return `Translate the following text into ${langName(to)}. Return ONLY the translation, with no notes or quotes.\n\n${text}`;
  if (kind === 'search') return `Search Google for: "${text}"${context ? ` (from this passage: "${context}")` : ''}. Give a clear, accurate summary for a student in 2 to 4 short sentences. Plain text only, no markdown or asterisks.`;
  if (kind === 'ask') {
    const q = String(question || 'Explain this simply for a student.').slice(0, 400).trim();
    return `You are a helpful study assistant. Answer the student's question clearly in plain text (no markdown or asterisks, 3 to 6 short sentences or numbered points). Question: "${q}"${text ? `\n\nNotes / Passage:\n${text}` : ''}${context ? `\n\nSurrounding context:\n${context}` : ''}`;
  }
  return `Explain the meaning of the text below in simple English for a student, in at most 80 words.${context ? ` It comes from this passage, so give the meaning it has there (for a legal or technical term, its meaning in that field): "${context}"` : ''} Plain text only, no markdown.\n\nText: ${text}`;
}

function cleanPlain(s) {
  return String(s || '').replace(/\*\*(.+?)\*\*/g, '$1').trim();
}

function extractSources(j) {
  const chunks = j?.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set(), out = [];
  for (const ch of chunks) {
    const url = String(ch?.web?.uri || '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    out.push({ title: String(ch?.web?.title || host || url).trim(), url, host });
    if (out.length >= 5) break;
  }
  return out;
}

function geminiPayload(kind, text, opts) {
  const parts = [{ text: aiPrompt(kind, text, opts) }];
  if (opts && opts.image) parts.push({ inline_data: { mime_type: opts.mimeType || 'image/jpeg', data: opts.image } });
  const body = { contents: [{ parts }], generationConfig: { temperature: 0.2 } };
  if (kind === 'search' && !(opts && opts.noGround)) body.tools = [{ google_search: {} }];
  return body;
}

// Asks Gemini with the key on this device. Starts at the app's model and goes down the list past every model Google
// says is used up today (remembered, so the next question goes straight to one that works: vB25). At most 3 "later"
// answers (too many this minute / overloaded / a model that cannot do this request) before giving up.
// Returns { out, j } or null (then the sync server is asked).
// 2026-12-17: the top model sometimes gave no answer for 20 s and more, and the box stayed on "Looking it up..." for good:
// every model now gets at most GEMINI_WAIT ms, then the next one is asked. start: the first model to try (search uses Lite).
const GEMINI_WAIT = () => window.__geminiWait || 15000; // (the check makes it short)
const FAST_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest'];
export const fastModel = () => FAST_MODELS.find(isModelUsable) || '';
async function geminiTry(key, payload, pick, start = '') {
  let tries = 0;
  for (let model = start || getActiveHwModel(); model; model = nextUsableModel(model)) {
    let r;
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), GEMINI_WAIT());
    try {
      r = await countedFetch(fetch, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ac.signal
      });
    } catch (e) {
      clearTimeout(to);
      if (e && e.name === 'AbortError' && ++tries < 3) continue; // too slow: the next model
      return null;
    }
    clearTimeout(to);
    if (r.ok) {
      const j = await r.json().catch(() => null);
      const out = j && pick(j);
      if (out) return { out, j };
      if (++tries >= 3) return null;
      continue;
    }
    let why = await noteGeminiRefusal(model, r);
    if (!why && r.status === 400) why = 'later';
    if (!why || (why === 'later' && ++tries >= 3)) return null;
  }
  return null;
}

async function askAiRaw(kind, text, opts = {}) {
  if (!navigator.onLine) throw new Error('offline');
  const key = (() => { try { return localStorage.getItem('inkleaf.geminiKey'); } catch { return null; } })();
  if (key) {
    const j = await geminiTry(key, geminiPayload(kind, text, opts), j => cleanPlain(j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('')), kind === 'search' ? fastModel() : '');
    if (j) { reportDirectAi(); return { text: j.out, sources: kind === 'search' ? extractSources(j.j) : [] }; }
  }
  const r = await call('/ai/explain', {
    signal: AbortSignal.timeout ? AbortSignal.timeout(40000) : undefined, // never "Looking it up..." for good (2026-12-17)
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind,
      text: String(text || '').slice(0, kind === 'ask' ? 12000 : 2000),
      to: opts.to || 'hi',
      context: (opts.context || '').slice(0, 600),
      question: opts.question ? String(opts.question).slice(0, 400) : undefined,
      image: opts.image || undefined,
      noGround: opts.noGround || undefined,
      mimeType: opts.mimeType || undefined
    })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.text) {
    const e = new Error((j && j.error) || ('HTTP ' + r.status));
    e.code = j && j.error;
    e.status = r.status;
    throw e;
  }
  return { text: cleanPlain(j.text), sources: Array.isArray(j.sources) ? j.sources : [] };
}

// Gemini: with the key kept on this device if there is one (Settings), else through the sync server.
export async function askAi(kind, text, opts = {}) {
  return (await askAiRaw(kind, text, opts)).text;
}

// Live Google Search grounded summary + clickable web sources via Gemini.
// 2026-12-17: Google refused every live-search request on the owner's free key (429 on all models, while plain questions
// worked), and the box then said "Google search needs AI setup". Now: live search first; if Google refuses it, Gemini
// answers without live web results (grounded: false, the box says so), and live search is tried again after an hour.
const GROUND_OFF = 'inkleaf.groundOff';
export async function webSearch(text, context = '') {
  let off = 0;
  try { off = Number(localStorage.getItem(GROUND_OFF)) || 0; } catch { /* private mode */ }
  if (Date.now() - off > 3600e3) {
    try {
      const r = await askAiRaw('search', text, { context });
      return { text: r.text, sources: r.sources, by: 'Google Search', grounded: true };
    } catch (e) {
      if (e && e.message === 'offline') throw e;
      try { localStorage.setItem(GROUND_OFF, String(Date.now())); } catch { /* private mode */ }
    }
  }
  const r = await askAiRaw('search', text, { context, noGround: true });
  return { text: r.text, sources: [], by: 'Gemini', grounded: false };
}

// Ask AI any study question about selected text or a full page (text or image fallback).
export async function askQuestion(text, question, opts = {}) {
  const r = await askAiRaw('ask', text, { ...opts, question });
  return { text: r.text, by: 'Gemini' };
}

export async function translate(text, to = 'hi', opts = {}) {
  if (opts && opts.pageId && !opts.skipCache) {
    try {
      const hit = await lookupDeepTerm(opts.pageId, text, to);
      if (hit && hit.translation) return { text: hit.translation, by: 'Deep Index (Offline)', cached: true };
    } catch { /* ignore cache lookup errors */ }
  }
  if (!navigator.onLine) throw new Error('offline');
  try {
    const j = await getJson(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text.slice(0, 4000))}`);
    const out = (Array.isArray(j && j[0]) ? j[0].map(x => (x && x[0]) || '').join('') : '').trim();
    if (out) return { text: out, from: (j && j[2]) || '', by: 'Google Translate' };
  } catch { /* the free link is unofficial: Gemini stands in */ }
  return { text: await askAi('translate', text, { to }), by: 'Gemini' };
}

// One English word: the dictionary's senses (at most 3 kinds of word, 2 senses each) and a spoken form if it has one.
export async function meaning(text, context = '', opts = {}) {
  if (opts && opts.pageId && !opts.skipCache) {
    try {
      const hit = await lookupDeepTerm(opts.pageId, text, opts.to || opts.lang);
      if (hit && hit.meaning) return { text: hit.meaning, by: 'Deep Index (Offline)', cached: true };
    } catch { /* ignore cache lookup errors */ }
  }
  if (!navigator.onLine) throw new Error('offline');
  const w = text.trim().replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
  if (/^[A-Za-z][A-Za-z'-]*$/.test(w)) {
    try {
      const j = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w.toLowerCase())}`);
      if (Array.isArray(j) && j.length) {
        const e = j[0], audio = (j.flatMap(x => x.phonetics || []).find(p => p.audio) || {}).audio || '';
        const senses = [];
        for (const m of j.flatMap(x => x.meanings || [])) {
          if (senses.length >= 3 || senses.some(s => s.kind === m.partOfSpeech)) continue;
          senses.push({ kind: m.partOfSpeech, defs: (m.definitions || []).slice(0, 2).map(d => ({ d: d.definition, ex: d.example || '' })) });
        }
        if (senses.length) return { word: e.word, sound: e.phonetic || (j.flatMap(x => x.phonetics || []).find(p => p.text) || {}).text || '', audio, senses, by: 'Free Dictionary' };
      }
    } catch { /* not in the dictionary: Gemini */ }
  }
  return { text: await askAi('meaning', text, { context }), by: 'Gemini' };
}

function titleMatchCount(title, q) {
  const words = q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
  const tl = (title || '').toLowerCase();
  return words.reduce((n, w) => n + (tl.includes(w) ? 1 : 0), 0);
}

function pickWikiTitle(hits, q) {
  if (!Array.isArray(hits) || !hits.length) return '';
  if (hits.length === 1 || !q.trim()) return hits[0].title || '';
  const hit = hits.find(h => titleMatchCount(h.title, q) > 0);
  return (hit && hit.title) || hits[0].title || '';
}

// The Wikipedia page that best matches, as its short summary.
export async function wiki(text) {
  if (!navigator.onLine) throw new Error('offline');
  const q = text.slice(0, 200).trim();
  const clean = q.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const searchWiki = s => getJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(s)}&srlimit=3&format=json&origin=*`);
  let s = await searchWiki(q);
  let title = pickWikiTitle(s && s.query && s.query.search, clean || q);
  if (clean && clean !== q && (!title || titleMatchCount(title, clean) === 0)) {
    const s2 = await searchWiki(clean);
    const t2 = pickWikiTitle(s2 && s2.query && s2.query.search, clean);
    if (t2) title = t2;
  }
  if (!title) return null;
  const sm = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`);
  return { title: sm.title || title, text: sm.extract || '', img: (sm.thumbnail && sm.thumbnail.source) || '', url: (sm.content_urls && sm.content_urls.desktop && sm.content_urls.desktop.page) || `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}` };
}

// Fetch a remote thumbnail (e.g. Wikipedia) and turn it into a PNG blob so ClipboardItem accepts it across browsers.
export async function imagePngBlob(url) {
  const res = await countedFetch(fetch, url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const raw = await res.blob();
  if (raw.type === 'image/png') return raw;
  const bmp = await createImageBitmap(raw);
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();
  const png = await new Promise(resolve => c.toBlob(resolve, 'image/png'));
  c.width = 0; c.height = 0;
  if (!png) throw new Error('png');
  return png;
}

function parseOcrLines(raw) {
  try {
    const clean = String(raw || '').replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/g, '').trim();
    const arr = JSON.parse(clean);
    if (!Array.isArray(arr)) return [];
    return arr.map(it => {
      const t = String(it && it.t || '').trim();
      const b = Array.isArray(it && it.b) && it.b.length === 4 ? it.b.map(Number) : null;
      if (!t || !b || b.some(v => !Number.isFinite(v))) return null;
      const y0 = Math.max(0, Math.min(1000, b[0])), x0 = Math.max(0, Math.min(1000, b[1]));
      const y1 = Math.max(0, Math.min(1000, b[2])), x1 = Math.max(0, Math.min(1000, b[3]));
      return x1 > x0 && y1 > y0 ? { t, b: [y0, x0, y1, x1] } : null;
    }).filter(Boolean);
  } catch { return []; }
}

// Read printed or handwritten text lines + [ymin, xmin, ymax, xmax] (0..1000) boxes from a photo or scanned PDF page.
export async function ocrPhotoLines(b64, mimeType = 'image/jpeg') {
  if (!navigator.onLine) throw new Error('offline');
  const prompt = 'Read all printed or handwritten text lines in this image in reading order. Return ONLY a valid JSON array of objects, each with "t" (exact text on that line) and "b" ([ymin, xmin, ymax, xmax] bounding box normalized from 0 to 1000). Return [] if there is no readable text.';
  const key = (() => { try { return localStorage.getItem('inkleaf.geminiKey'); } catch { return null; } })();
  if (key) {
    const j = await geminiTry(key, {
      contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: b64 } }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' }
    }, j => (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim() || '[]');
    if (j) { reportDirectAi(); return parseOcrLines(j.out); }
  }
  const r = await call('/ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'photo', image: b64, mimeType, model: getActiveHwModel() })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !Array.isArray(j.lines)) {
    const e = new Error((j && j.error) || ('HTTP ' + r.status));
    e.code = j && j.error;
    e.status = r.status;
    throw e;
  }
  return j.lines;
}

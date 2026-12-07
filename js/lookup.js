// Answers shown inside the hold-to-select box (vB20, owner: "cant we open translate, meaning, search in the same box?",
// chose: free services first, Gemini where they cannot help, Hindi by default; vB21: Google Search via Gemini +
// Wikipedia + Copy image).
// - translate: Google's free translation link (the one its own web widget uses; unofficial) -> Gemini if it fails
// - meaning:   a free English dictionary for one word -> Gemini for a phrase, or when asked "in context"
// - search:    Google Search via Gemini grounding (with clickable source links), or Wikipedia summary + picture
import { countedFetch } from './meters.js';
import { call } from './sync.js';
import { MODEL_CASCADE, getActiveHwModel } from './hwsearch.js';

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
export function aiPrompt(kind, text, { to = 'hi', context = '' } = {}) {
  if (kind === 'translate') return `Translate the following text into ${langName(to)}. Return ONLY the translation, with no notes or quotes.\n\n${text}`;
  if (kind === 'search') return `Search Google for: "${text}"${context ? ` (from this passage: "${context}")` : ''}. Give a clear, accurate summary for a student in 2 to 4 short sentences. Plain text only, no markdown or asterisks.`;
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
  const body = { contents: [{ parts: [{ text: aiPrompt(kind, text, opts) }] }], generationConfig: { temperature: 0.2 } };
  if (kind === 'search') body.tools = [{ google_search: {} }];
  return body;
}

async function askAiRaw(kind, text, opts = {}) {
  if (!navigator.onLine) throw new Error('offline');
  const key = (() => { try { return localStorage.getItem('inkleaf.geminiKey'); } catch { return null; } })();
  if (key) {
    const first = getActiveHwModel();
    const tries = [first, ...MODEL_CASCADE.filter(m => m !== first && (m.includes('flash') || m.includes('hydrogen')))].slice(0, 3);
    for (const model of tries) {
      try {
        const r = await countedFetch(fetch, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(geminiPayload(kind, text, opts))
        });
        if (r.ok) {
          const j = await r.json();
          const out = cleanPlain(j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join(''));
          if (out) return { text: out, sources: kind === 'search' ? extractSources(j) : [] };
        }
        if (r.status !== 400 && r.status !== 404 && r.status !== 429 && r.status !== 503) break;
      } catch { break; }
    }
  }
  const r = await call('/ai/explain', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, text: text.slice(0, 2000), to: opts.to || 'hi', context: (opts.context || '').slice(0, 600) })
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
export async function webSearch(text, context = '') {
  const r = await askAiRaw('search', text, { context });
  return { text: r.text, sources: r.sources, by: 'Google Search' };
}

export async function translate(text, to = 'hi') {
  if (!navigator.onLine) throw new Error('offline');
  try {
    const j = await getJson(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text.slice(0, 4000))}`);
    const out = (Array.isArray(j && j[0]) ? j[0].map(x => (x && x[0]) || '').join('') : '').trim();
    if (out) return { text: out, from: (j && j[2]) || '', by: 'Google Translate' };
  } catch { /* the free link is unofficial: Gemini stands in */ }
  return { text: await askAi('translate', text, { to }), by: 'Gemini' };
}

// One English word: the dictionary's senses (at most 3 kinds of word, 2 senses each) and a spoken form if it has one.
export async function meaning(text, context = '') {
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

function pickWikiTitle(hits, q) {
  if (!Array.isArray(hits) || !hits.length) return '';
  if (hits.length === 1) return hits[0].title || '';
  const words = q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
  if (!words.length) return hits[0].title || '';
  let best = hits[0].title || '', bestScore = -1;
  hits.forEach((h, i) => {
    const tl = (h.title || '').toLowerCase();
    const score = words.reduce((n, w) => n + (tl.includes(w) ? 1 : 0), 0) - i * 0.05;
    if (score > bestScore) { bestScore = score; best = h.title || ''; }
  });
  return best;
}

// The Wikipedia page that best matches, as its short summary.
export async function wiki(text) {
  if (!navigator.onLine) throw new Error('offline');
  const q = text.slice(0, 200).trim();
  const searchWiki = s => getJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(s)}&srlimit=3&format=json&origin=*`);
  let s = await searchWiki(q);
  let title = pickWikiTitle(s && s.query && s.query.search, q);
  if (!title && /\([^)]+\)/.test(q)) {
    const clean = q.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean && clean !== q) {
      s = await searchWiki(clean);
      title = pickWikiTitle(s && s.query && s.query.search, clean);
    }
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

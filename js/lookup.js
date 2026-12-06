// Answers shown inside the hold-to-select box (vB20, owner: "cant we open translate, meaning, search in the same box?",
// chose: free services first, Gemini where they cannot help, Hindi by default).
// - translate: Google's free translation link (the one its own web widget uses; unofficial) -> Gemini if it fails
// - meaning:   a free English dictionary for one word -> Gemini for a phrase, or when asked "in context"
// - search:    a Wikipedia summary (full web search stays one tap away in Google)
import { countedFetch } from './meters.js';
import { call } from './sync.js';
import { getActiveHwModel } from './hwsearch.js';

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
  return `Explain the meaning of the text below in simple English for a student, in at most 80 words.${context ? ` It comes from this passage, so give the meaning it has there (for a legal or technical term, its meaning in that field): "${context}"` : ''} Plain text only, no markdown.\n\nText: ${text}`;
}

// Gemini: with the key kept on this device if there is one (Settings), else through the sync server.
export async function askAi(kind, text, opts = {}) {
  if (!navigator.onLine) throw new Error('offline');
  const key = (() => { try { return localStorage.getItem('inkleaf.geminiKey'); } catch { return null; } })();
  if (key) {
    try {
      const r = await countedFetch(fetch, `https://generativelanguage.googleapis.com/v1beta/models/${getActiveHwModel()}:generateContent?key=${key}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: aiPrompt(kind, text, opts) }] }], generationConfig: { temperature: 0.2 } })
      });
      if (r.ok) {
        const j = await r.json();
        const out = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
        if (out) return out;
      }
    } catch { /* try the server */ }
  }
  const r = await call('/ai/explain', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, text: text.slice(0, 2000), to: opts.to || 'hi', context: (opts.context || '').slice(0, 600) })
  });
  const j = await r.json();
  if (!j || !j.text) throw new Error((j && j.error) || 'no answer');
  return j.text;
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

// The Wikipedia page that best matches, as its short summary.
export async function wiki(text) {
  if (!navigator.onLine) throw new Error('offline');
  const s = await getJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(text.slice(0, 200))}&srlimit=1&format=json&origin=*`);
  const title = s && s.query && s.query.search && s.query.search[0] && s.query.search[0].title;
  if (!title) return null;
  const sm = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`);
  return { title: sm.title || title, text: sm.extract || '', img: (sm.thumbnail && sm.thumbnail.source) || '', url: (sm.content_urls && sm.content_urls.desktop && sm.content_urls.desktop.page) || `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}` };
}

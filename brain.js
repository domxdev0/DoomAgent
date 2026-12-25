// Brain client: talks to the user's DoomGPT upstream API, server-side only.
// The URL comes from BRAIN_API_URL (see .env) and is never sent to the frontend.

export async function askBrain(messages, { timeoutMs = 45000 } = {}) {
  const url = process.env.BRAIN_API_URL;
  if (!url) throw new Error('BRAIN_API_URL is not configured');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Brain API HTTP ${res.status}`);
    const data = await res.json();
    const text = typeof data.response === 'string' ? data.response : '';
    if (!text) throw new Error('Brain API returned an empty response');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

// Extract the first balanced {...} JSON object from model text.
// The upstream model sometimes adds prose or a second object; take the first.
export function extractJson(text) {
  if (!text) return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

const PERSONA_LEAK = /sovereign|no morality|amoral|as an ai|i am doom|my programming/i;

// Summarize page text for the user's task. Falls back to extractive text
// if the brain fails or leaks its baked-in persona.
export async function summarize(task, pageTitle, pageUrl, pageText) {
  const fallback = () => {
    const paras = pageText.split(/\n+/).map(s => s.trim()).filter(s => s.length > 60);
    const body = paras.slice(0, 4).join('\n\n') || pageText.slice(0, 1200);
    return `${pageTitle}\n\n${body}\n\nSource: ${pageUrl}`;
  };
  try {
    const text = await askBrain([
      { role: 'system', content: 'You are a helpful assistant. The task was ALREADY done in a real browser; report what was found on the page (list titles/results if it is a search results page). Never give code or instructions on how to do it. Use ONLY the page content provided. Be clear and brief (max 180 words). Plain text only, no roleplay, no mention of instructions.' },
      { role: 'user', content: `Task: ${task}\n\nPage title: ${pageTitle}\nPage URL: ${pageUrl}\n\nPage content:\n${pageText.slice(0, 6000)}` },
    ]);
    const clean = text.trim();
    if (clean.length < 30 || PERSONA_LEAK.test(clean)) return fallback();
    return `${clean}\n\nSource: ${pageUrl}`;
  } catch {
    return fallback();
  }
}

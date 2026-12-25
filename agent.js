// DoomAgent loop: real headless Chromium + brain-chosen actions,
// with deterministic heuristics for the first step and fallbacks so simple
// tasks succeed even though the brain model is small.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askBrain, extractJson, summarize } from './brain.js';
import { checkPublicUrl, dangerInTask, dangerInElement, hostnameLooksPrivate } from './safety.js';
import { startForwardProxy } from './fwdproxy.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const MAX_STEPS = 12;
const TASK_TIMEOUT_MS = 150000;

function extractUrlFromTask(task) {
  const full = task.match(/https?:\/\/[^\s"']+/i);
  if (full) return full[0].replace(/[.,)]$/, '');
  const domain = task.match(/\b([a-z0-9-]+\.)+(com|org|net|io|dev|site|page|ng|co|info|edu|gov)(\/[^\s"']*)?/i);
  if (domain) return 'https://' + domain[0].replace(/[.,)]$/, '');
  return null;
}

function wikipediaUrl(task) {
  if (!/wikipedia/i.test(task)) return null;
  const m = task.match(/(?:for|about|on)\s+(.+?)(?:\s+and\b|\s+then\b|$)/i);
  const topic = (m ? m[1] : task.replace(/.*wikipedia/i, '')).trim().replace(/[?.!]+$/, '');
  if (!topic) return 'https://en.wikipedia.org/';
  return 'https://en.wikipedia.org/wiki/' + encodeURIComponent(topic.replace(/\s+/g, '_'));
}

function searchQuery(task) {
  let q = task
    .replace(/^(please\s+)?(search|google|look up|find|check)\s+(for\s+)?/i, '')
    .replace(/\s+and\s+(summarize|tell me|give me|show me).*$/i, '')
    .replace(/\s+(and\s+)?summarize.*$/i, '')
    .trim();
  return q || task;
}

const SITE_SEARCH = [
  [/youtube\.com|youtu\.be/i, q => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=en`],
  [/google\./i, q => `https://www.google.com/search?q=${encodeURIComponent(q)}`],
  [/bing\.com/i, q => `https://www.bing.com/search?q=${encodeURIComponent(q)}`],
  [/duckduckgo\.com/i, q => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`],
  [/wikipedia\.org/i, q => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`],
  [/github\.com/i, q => `https://github.com/search?q=${encodeURIComponent(q)}`],
  [/amazon\./i, q => `https://www.amazon.com/s?k=${encodeURIComponent(q)}`],
  [/jiji\./i, q => `https://jiji.ng/?query=${encodeURIComponent(q)}`],
];
function siteSearchUrl(task) {
  const m = String(task).match(/\bsearch(?:\s+for)?\s+(.+)$/i);
  if (!m) return null;
  const query = m[1].trim().replace(/\s+and\s+(summarize|tell me|show me|list|open|play|click|watch).*$/i, '').trim();
  if (!query) return null;
  for (const [re, make] of SITE_SEARCH) if (re.test(task)) return { url: make(query), query };
  return null;
}

async function snapshot(page) {
  return page.evaluate(() => {
    const els = [];
    const nodes = document.querySelectorAll('a[href], button, input, textarea, select, [role="button"]');
    let i = 0;
    for (const el of nodes) {
      if (i >= 40) break;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      el.setAttribute('data-doom-idx', String(i));
      els.push({
        i,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        text: (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80),
        href: el.href || '',
        placeholder: el.getAttribute('placeholder') || '',
        name: el.getAttribute('name') || el.id || '',
      });
      i++;
    }
    const links = [];
    const seenL = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.href || '';
      const text = (a.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (!/^https?:\/\//.test(href) || seenL.has(href) || text.length < 8) continue;
      seenL.add(href);
      links.push({ text, href });
      if (links.length >= 60) break;
    }
    return {
      title: document.title,
      url: location.href,
      text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 7000),
      elements: els,
      links,
    };
  });
}

async function decideWithBrain(task, snap, history) {
  const elements = snap.elements.map(e =>
    `[${e.i}] ${e.tag}${e.type ? ':' + e.type : ''} "${e.text}"${e.href ? ' -> ' + e.href.slice(0, 100) : ''}`).join('\n');
  const prompt = `Task: ${task}
Current page title: ${snap.title}
Current URL: ${snap.url}
Steps already taken: ${history.join(' | ') || 'none'}

Page text (excerpt):
${snap.text.slice(0, 2500)}

Clickable/typable elements:
${elements || '(none)'}

Choose ONE next action. Reply with ONLY one JSON object:
{"action":"click","index":N}
{"action":"type","index":N,"text":"..."}
{"action":"goto","url":"https://..."}
{"action":"scroll"}
{"action":"done"}
{"action":"ask","question":"..."}
YOU decide what to click — the user will not tell you. Think: what is the goal, what on this page moves toward it? If a consent/cookie wall blocks the page, click Reject all (or Accept all). If there is a search box and the task needs searching, type the query into it. If results are shown and the task asks to open/play/read a specific one, click the best-matching result yourself. If the task only asks to search/list/find, the results page is enough: use "done". Use "done" when the page contains enough information to answer. Never log in, pay, submit forms, send messages, or download files; use "ask" for those.`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await askBrain([
        { role: 'system', content: 'You control a web browser. Reply with ONLY one JSON object, no other text.' },
        { role: 'user', content: attempt === 0 ? prompt : prompt + '\n\nYour last reply was not valid JSON. Reply with ONLY the JSON object.' },
      ], { timeoutMs: 40000 });
      const obj = extractJson(raw);
      if (obj && typeof obj.action === 'string') return obj;
    } catch { /* retry once, then heuristic */ }
  }
  return null;
}

function topResults(snap) {
  // Keep search-engine order (best first); skip video/social pages with no readable text.
  const seen = new Set();
  const items = (snap.links || snap.elements).map(e => {
    try { const dest = new URL(e.href).searchParams.get('uddg'); if (dest && /^https?:\/\//.test(dest)) return { ...e, href: dest }; } catch {}
    return e;
  });
  return items.filter(e => {
    if ((e.tag && e.tag !== 'a') || !e.href || !/^https?:\/\//.test(e.href)) return false;
    if (/(duckduckgo\.com|bing\.com|microsoft\.com|brave\.com|google\.|youtube\.com|youtu\.be|reddit\.com|facebook\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com)/.test(e.href)) return false;
    if (e.text.trim().length < 8 || dangerInElement(e.text)) return false;
    if (seen.has(e.href)) return false;
    seen.add(e.href);
    return true;
  });
}
function topResult(snap) { return topResults(snap)[0] || null; }

export async function runTask(task, emit, taskId) {
  const danger = dangerInTask(task);
  if (danger) {
    emit({ type: 'ask', text: `I stopped before starting: this task involves "${danger}". In this free testing version I only browse public pages — I don't log in, pay, submit forms, send messages, or download files. Please do that part yourself, or give me a browsing-only task.` });
    return { status: 'ask' };
  }

  let browser, fwd;
  const history = [];
  let step = 0;
  const deadline = Date.now() + TASK_TIMEOUT_MS;

  const shot = async (page, label) => {
    step++;
    const file = `${taskId}-${step}.png`;
    try {
      await page.screenshot({ path: path.join(SHOTS, file), timeout: 8000, animations: 'disabled' });
      emit({ type: 'shot', url: `/shots/${file}`, label });
    } catch { /* screenshot is best-effort */ }
  };

  try {
    // Behind a TLS-intercepting egress proxy (this dev VM), Chromium needs a
    // local auth-injecting forward proxy. On a normal server this is skipped.
    const launchOpts = { args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--mute-audio'] };
    let ignoreHTTPSErrors = false;
    if (process.env.https_proxy || process.env.HTTPS_PROXY) {
      fwd = await startForwardProxy(process.env.https_proxy || process.env.HTTPS_PROXY);
      launchOpts.proxy = { server: `http://127.0.0.1:${fwd.port}` };
      ignoreHTTPSErrors = true; // dev proxy MITMs TLS with a local CA
    }
    browser = await chromium.launch(launchOpts);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors,
      acceptDownloads: false,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 DoomAgent/0.1',
    });
    const page = await context.newPage();
    page.on('dialog', d => d.dismiss().catch(() => {}));
    page.on('download', d => d.cancel().catch(() => {}));
    await page.route('**/*', route => {
      if (['image', 'media', 'font'].includes(route.request().resourceType())) return route.abort();
      const u = route.request().url();
      try {
        const parsed = new URL(u);
        if (!['http:', 'https:', 'data:', 'blob:'].includes(parsed.protocol) || hostnameLooksPrivate(parsed.hostname)) {
          return route.abort();
        }
      } catch { return route.abort(); }
      return route.continue();
    });

    const goto = async (url, why) => {
      const check = await checkPublicUrl(url);
      if (!check.ok) { emit({ type: 'ask', text: check.reason }); return false; }
      emit({ type: 'step', text: `${why}: opening ${check.url}` });
      history.push(`goto ${check.url}`);
      try {
        await page.goto(check.url, { timeout: 30000, waitUntil: 'commit' });
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      } catch (err) {
        // Heavy pages may time out after content arrived; continue if readable.
        await page.waitForTimeout(2000).catch(() => {});
        const readable = await page.evaluate(() => (document.body?.innerText || '').trim().length > 200).catch(() => false);
        if (!readable && !/interrupted by another navigation/i.test(err.message)) throw err;
        emit({ type: 'step', text: 'Page is slow to finish loading, but content is readable — continuing.' });
      }
      await page.waitForFunction(
        () => (document.body?.innerText || '').trim().length > 300,
        { timeout: 12000 }
      ).catch(() => {});
      await page.waitForTimeout(800);
      const dismissed = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('button, [role="button"]')];
        const pick = (re) => btns.find(b => re.test((b.innerText || '').trim()));
        const btn = pick(/^(reject all|alles afwijzen|tout refuser|alle ablehnen|rechazar todo)$/i) || pick(/^(accept all|alles accepteren|tout accepter|alle akzeptieren|aceptar todo)$/i) || pick(/^(i agree|agree|ok|got it|allow all|akkoord)$/i);
        if (btn) { btn.click(); return (btn.innerText || '').trim(); }
        return null;
      }).catch(() => null);
      if (dismissed) {
        emit({ type: 'step', text: `Auto: dismissed consent wall ("${dismissed}")` });
        await page.waitForTimeout(1800);
      }
      await shot(page, `Opened ${check.url}`);
      return true;
    };

    // --- First step: deterministic heuristic (reliable with a small brain) ---
    const taskUrl = extractUrlFromTask(task);
    const wikiUrl = wikipediaUrl(task);
    let onSearchResults = false;
    let skipBrainLoop = false;
    const siteSearch = siteSearchUrl(task);
    if (siteSearch) {
      emit({ type: 'step', text: `Auto: searching the site for "${siteSearch.query}"` });
      if (!await goto(siteSearch.url, 'Auto (site search)')) return { status: 'ask' };
      await page.waitForTimeout(1500);
      await shot(page, `Search results for ${siteSearch.query}`);
      /* brain loop decides next clicks itself */
    } else if (taskUrl) {
      if (!await goto(taskUrl, 'Auto')) return { status: 'ask' };
    } else if (wikiUrl) {
      if (!await goto(wikiUrl, 'Auto')) return { status: 'ask' };
    } else {
      const q = searchQuery(task);
      onSearchResults = true;
      const engines = [
        `https://search.brave.com/search?q=${encodeURIComponent(q)}`,
        `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
        `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
      ];
      for (const engine of engines) {
        if (!await goto(engine, 'Auto (search)')) return { status: 'ask' };
        const verifyClicked = await page.evaluate(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /^verify$/i.test((b.innerText || '').trim()));
          if (btn) { btn.click(); return true; }
          return false;
        }).catch(() => false);
        if (verifyClicked) await page.waitForTimeout(3500);
        const snapTry = await snapshot(page);
        const botWall = /verifying you're not a bot|quick check before you continue|unusual traffic|are you a robot/i.test(snapTry.text || '');
        if (!botWall && topResults(snapTry).length) break;
        emit({ type: 'step', text: 'That search engine blocked the browser — trying another one.' });
      }
    }

    // --- If we searched, ENTER the top result site (not just snippets) ---
    let clickedResult = false;
    if (onSearchResults && !/^\s*(search|google)\b.*\b(results|links)\b/i.test(task)) {
      const snap0 = await snapshot(page);
      for (const cand of topResults(snap0).slice(0, 3)) {
        emit({ type: 'step', text: `Auto: entering result "${cand.text.slice(0,60)}"` });
        history.push(`enter result ${cand.href}`);
        clickedResult = true; onSearchResults = false;
        if (!await goto(cand.href, 'Auto')) return { status: 'ask' };
        const readable = await page.evaluate(() => (document.body?.innerText || '').trim().length).catch(() => 0);
        if (readable > 400) break;
        emit({ type: 'step', text: 'That page had little readable text — trying the next result.' });
      }
    }

    // --- Brain-driven loop ---
    let lastActionKey = '';
    for (let i = 0; !skipBrainLoop && i < MAX_STEPS && Date.now() < deadline; i++) {
      const snap = await snapshot(page);
      emit({ type: 'step', text: `Reading page: "${snap.title || snap.url}" (${snap.elements.length} clickable elements)` });
      const decision = await decideWithBrain(task, snap, history);

      if (!decision) {
        emit({ type: 'step', text: 'Brain did not return a usable action — using auto fallback.' });
        if (onSearchResults && !clickedResult) {
          const first = topResult(snap);
          if (first) {
            emit({ type: 'step', text: `Auto: entering top result "${first.text.slice(0,60)}"` });
            history.push(`enter result ${first.href}`);
            clickedResult = true; onSearchResults = false;
            if (!await goto(first.href, 'Auto')) return { status: 'ask' };
            continue;
          }
        }
        break;
      }

      const key = JSON.stringify(decision);
      if (key === lastActionKey) { emit({ type: 'step', text: 'Brain repeated itself — finishing with what I have.' }); break; }
      lastActionKey = key;

      if (decision.action === 'done') {
        emit({ type: 'step', text: 'Brain: page has enough information.' });
        // On a results page with no result opened yet, open the top result
        // once for a richer answer — unless the task only asked to search.
        if (onSearchResults && !clickedResult && !/^\s*(search|google)\b.*\b(results|links)\b/i.test(task)) {
          const first = topResult(snap);
          if (first) {
            emit({ type: 'step', text: `Auto: entering top result "${first.text.slice(0,60)}" for detail` });
            history.push(`enter result ${first.href}`);
            clickedResult = true; onSearchResults = false;
            if (!await goto(first.href, 'Auto')) return { status: 'ask' };
            continue;
          }
        }
        break;
      }
      if (decision.action === 'ask') {
        // Small brain asks unnecessary questions; if the page has readable
        // content, just answer from it instead of bothering the user.
        if (snap.text.trim().length > 200) {
          emit({ type: 'step', text: 'Brain: this page has enough content — answering from it.' });
          break;
        }
        emit({ type: 'ask', text: decision.question || 'I need your help to continue this task.' });
        return { status: 'ask' };
      }
      if (decision.action === 'goto' && decision.url) {
        const url = /^https?:\/\//i.test(decision.url) ? decision.url : 'https://' + decision.url;
        if (url === snap.url) break;
        const check = await checkPublicUrl(url);
        if (!check.ok) {
          if (onSearchResults && !clickedResult) {
            const first = topResult(snap);
            if (first) {
              emit({ type: 'step', text: `Auto: entering result "${first.text.slice(0,60)}"` });
              history.push(`enter result ${first.href}`);
              clickedResult = true; onSearchResults = false;
              if (!await goto(first.href, 'Auto')) return { status: 'ask' };
              continue;
            }
          }
          emit({ type: 'step', text: `Brain suggested an unusable address (${check.reason}) — answering from the current page.` });
          break;
        }
        if (!await goto(url, 'Brain')) return { status: 'ask' };
        onSearchResults = /(duckduckgo\.com|search\.brave\.com\/search)/.test(url);
        continue;
      }
      if (decision.action === 'scroll') {
        emit({ type: 'step', text: 'Brain: scrolling down' });
        history.push('scroll');
        await page.mouse.wheel(0, 900);
        await page.waitForTimeout(800);
        await shot(page, 'Scrolled');
        continue;
      }
      if (decision.action === 'click' && Number.isInteger(decision.index)) {
        const el = snap.elements.find(e => e.i === decision.index);
        if (!el) break;
        if (dangerInElement(el.text)) {
          emit({ type: 'ask', text: `I stopped: the next step was clicking "${el.text}", which looks like a login/payment/submit action. I don't do those in this testing version — please do that part yourself.` });
          return { status: 'ask' };
        }
        emit({ type: 'step', text: `Brain: clicking "${el.text || el.tag}"` });
        history.push(`click ${el.text}`);
        if (onSearchResults) { clickedResult = true; onSearchResults = false; }
        try {
          await Promise.race([
            page.click(`[data-doom-idx="${el.i}"]`, { timeout: 10000 }),
            page.waitForTimeout(10000),
          ]);
        } catch { emit({ type: 'step', text: 'That click did not work — finishing with what I have.' }); break; }
        await page.waitForTimeout(1500);
        await shot(page, `Clicked "${el.text}"`);
        continue;
      }
      if (decision.action === 'type' && Number.isInteger(decision.index) && typeof decision.text === 'string') {
        const el = snap.elements.find(e => e.i === decision.index);
        if (!el) break;
        if (['password', 'email', 'tel'].includes((el.type || '').toLowerCase())) {
          emit({ type: 'ask', text: 'I stopped: that field asks for personal/login details, which I never enter. Please do that part yourself.' });
          return { status: 'ask' };
        }
        emit({ type: 'step', text: `Brain: typing "${decision.text}" into ${el.placeholder || el.name || 'search box'}` });
        history.push(`type ${decision.text}`);
        try {
          await page.fill(`[data-doom-idx="${el.i}"]`, decision.text, { timeout: 8000 });
          const searchLike = el.type === 'search' || /search|query|^q$/i.test(el.name + ' ' + el.placeholder);
          if (searchLike) { await page.keyboard.press('Enter'); await page.waitForTimeout(1800); }
        } catch { break; }
        await shot(page, 'Typed into page');
        continue;
      }
      break; // unknown action
    }

    const finalSnap = await snapshot(page);
    await shot(page, 'Final page');
    emit({ type: 'step', text: 'Writing your answer from the page…' });
    const answer = await summarize(task, finalSnap.title, finalSnap.url, finalSnap.text);
    emit({ type: 'result', text: answer, url: finalSnap.url, title: finalSnap.title });
    return { status: 'done', answer, url: finalSnap.url };
  } catch (err) {
    emit({ type: 'error', text: `Something went wrong while browsing: ${err.message}. The site may block bots, need a login, or be unreachable. Try a simpler task or a direct link.` });
    return { status: 'error', error: err.message };
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (fwd) fwd.server.close();
  }
}

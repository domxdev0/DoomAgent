// DoomAgent MVP server: static UI + task API with SSE live step log.
// Free testing mode: no accounts, no payments, no credits.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runTask } from './agent.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// Minimal .env loader (BRAIN_API_URL stays server-side only)
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* .env optional if env vars are set by the host */ }

const PORT = Number(process.env.PORT || 4173);
const tasks = new Map(); // id -> {events:[], listeners:Set, done:bool}
let busy = false;
const ACCESS_CODE = process.env.TEST_ACCESS_CODE || '';

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, app: 'DoomAgent', mode: 'free-testing', busy });
  }

  if (url.pathname === '/api/task' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      let task = ''; let code = '';
      try { const j = JSON.parse(body); task = String(j.task || '').trim(); code = String(j.code || ''); } catch { /* bad json */ }
      if (ACCESS_CODE && code !== ACCESS_CODE && req.headers['x-access-code'] !== ACCESS_CODE)
        return sendJson(res, 401, { error: 'This test link needs its access code. Open the full link Bro sent you.' });
      if (!task) return sendJson(res, 400, { error: 'Type a task first.' });
      if (task.length > 500) return sendJson(res, 400, { error: 'Task is too long (max 500 characters).' });
      if (busy) return sendJson(res, 409, { error: 'DoomAgent is busy with another task. Try again in a moment.' });
      const id = crypto.randomUUID().slice(0, 8);
      const record = { events: [], listeners: new Set(), enders: new Set(), done: false };
      tasks.set(id, record);
      busy = true;
      const emit = (event) => {
        record.events.push(event);
        for (const fn of record.listeners) fn(event);
        if (event.type === 'end') {
          for (const fn of record.enders) fn();
          record.listeners.clear(); record.enders.clear();
        }
      };
      runTask(task, emit, id)
        .catch(err => emit({ type: 'error', text: String(err.message || err) }))
        .finally(() => {
          busy = false;
          record.done = true;
          emit({ type: 'end' });
          setTimeout(() => tasks.delete(id), 10 * 60 * 1000);
        });
      sendJson(res, 202, { id });
    });
    return;
  }

  const eventsMatch = url.pathname.match(/^\/api\/task\/([a-z0-9-]+)\/events$/);
  if (eventsMatch && req.method === 'GET') {
    const record = tasks.get(eventsMatch[1]);
    if (!record) return sendJson(res, 404, { error: 'Task not found.' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const write = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    for (const e of record.events) write(e);
    if (record.done) return res.end();
    const end = () => { try { res.end(); } catch { /* already closed */ } };
    record.listeners.add(write);
    record.enders.add(end);
    req.on('close', () => { record.listeners.delete(write); record.enders.delete(end); });
    return;
  }

  if (url.pathname.startsWith('/shots/')) {
    const file = path.join(ROOT, 'shots', path.basename(url.pathname));
    if (fs.existsSync(file)) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return fs.createReadStream(file).pipe(res);
    }
    res.writeHead(404); return res.end('not found');
  }

  // Static UI
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(ROOT, 'public', path.basename(file));
  if (fs.existsSync(full)) {
    const type = full.endsWith('.html') ? 'text/html' : full.endsWith('.png') ? 'image/png' : full.endsWith('.webmanifest') ? 'application/manifest+json' : full.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    return fs.createReadStream(full).pipe(res);
  }
  res.writeHead(404); res.end('not found');
});

server.listen(PORT, () => {
  console.log(`DoomAgent (free testing mode) running at http://localhost:${PORT}`);
});

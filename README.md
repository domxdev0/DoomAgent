# DoomAgent — MVP prototype (free testing mode)

**Tell it. It browses. It gets it done.**

User types a task in chat; DoomAgent operates a real headless Chromium
browser (opens sites, clicks links/buttons, types into search boxes, scrolls,
reads pages), streams a live step log + screenshots, and returns the result.
Red/black DoomGPT branding, mobile-first UI.

**Status: local prototype for testing only.** No accounts, no payments, no
credits, nothing deployed publicly. The brain is the user's DoomGPT upstream
API, called server-side only.

## Run it

```sh
cd ~/workspace/doomagent
npm install            # playwright-core
npx playwright-core install --only-shell chromium   # one-time browser download
# .env must contain BRAIN_API_URL=... (server-side only, never commit it)
npm start              # prints http://localhost:4173
```

Then open the URL, type a task, tap **Run task**. Or from the CLI with the
server running: `npm run demo` (3 sample tasks) or
`node demo.mjs "your task here"`.

## How it works

- `server.js` — Node http server: static UI, `POST /api/task`,
  SSE `GET /api/task/:id/events` (live steps/screenshots/result),
  `GET /api/health`. One task at a time in the MVP.
- `agent.js` — the loop. Deterministic first step (URL in task → open it;
  "Wikipedia page for X" → open it; otherwise Brave Search), then
  brain-driven steps: the model sees page title/URL, text excerpt, and
  numbered clickable/typable elements, and must reply with one JSON action
  (`goto|click|type|scroll|done|ask`). JSON is extracted robustly, retried
  once on parse failure, with heuristic fallbacks (e.g. open top search
  result). Final answer is summarized by the brain from the page text, with
  an extractive fallback if the brain fails or leaks its persona.
  Step log labels say **Brain:** vs **Auto:** so it is always honest about
  what the model chose vs the heuristic.
- `brain.js` — upstream API client (`POST {messages}` → `{response}`),
  JSON extraction, summarization.
- `safety.js` — rails (below).
- `fwdproxy.mjs` — only used when an `https_proxy` env var is present (this
  dev VM's egress proxy): a local auth-injecting forward proxy so Chromium
  can reach the internet. Not needed on a normal server.
- `public/index.html` — the whole UI (no build step).

## Safety rails

- Public websites only: `http/https` only; localhost, private IPs,
  `.local/.internal` hosts, and hostnames resolving to private addresses are
  blocked; subresource requests to private hosts are aborted too.
- Max 12 brain steps per task, 150s task timeout, 30s page timeout.
- Stops and asks instead of: logging in, entering passwords/personal fields,
  paying/checkout, submitting forms, sending messages, downloading files,
  deleting. Typing is allowed into search boxes (Enter only for search).
- No credential entry ever. Downloads and dialogs are auto-cancelled.

## Honest limits

- The brain model is small: it can pick simple next actions and summarize,
  but multi-step reasoning on complex sites is unreliable — hence heuristics.
  A stronger model would make clicking/form-filling far better.
- Sites with bot walls, captchas, or login requirements will fail or pause.
- One task at a time; each task launches a fresh browser (slow, ~seconds).
- Search uses Brave Search results pages (no API key); results quality varies.

## What public hosting would need (later, user's decision)

1. A real server/VPS (a browser per user cannot run on static hosting like
   Cloudflare Pages): e.g. a small VPS or container host with ~2GB+ RAM,
   running this Node app + Chromium, behind HTTPS (reverse proxy).
2. Accounts + credits before public launch (reuse DoomGPT API accounts/OPay
   checkout), per-user rate limits and task queue, browser pooling.
3. Stronger brain model for reliability; keep the upstream URL server-side.
4. Abuse controls: domain blocklist, captcha/login policy, logging, terms
   stating tasks are user-directed browsing of public pages.
5. Domain + deploy pipeline. Nothing here is pushed to GitHub or deployed.

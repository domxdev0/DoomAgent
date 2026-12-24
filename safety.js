// Safety rails for the MVP: public websites only, no private network,
// no logins/payments/submissions/downloads. The agent stops and asks instead.
import dns from 'node:dns/promises';
import net from 'node:net';

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fe80') || low.startsWith('fc') ||
    low.startsWith('fd') || low.startsWith('::ffff:127.') || low.startsWith('::ffff:10.') ||
    low.startsWith('::ffff:192.168.');
}

export function hostnameLooksPrivate(host) {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}

// Validate a URL the agent wants to open. Returns {ok} or {ok:false, reason}.
export async function checkPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'That is not a valid URL.' }; }
  if (!['http:', 'https:'].includes(u.protocol)) {
    return { ok: false, reason: `Blocked: only http/https websites are allowed (got ${u.protocol}).` };
  }
  if (hostnameLooksPrivate(u.hostname)) {
    return { ok: false, reason: 'Blocked: private/local addresses are not allowed.' };
  }
  if (net.isIP(u.hostname)) return { ok: true, url: u.href };
  try {
    const addrs = await dns.lookup(u.hostname, { all: true });
    if (addrs.some(a => isPrivateIp(a.address))) {
      return { ok: false, reason: 'Blocked: that address resolves to a private network.' };
    }
  } catch {
    // DNS may be handled by an egress proxy; hostname checks above still apply.
  }
  return { ok: true, url: u.href };
}

// Tasks the MVP must not do on its own: it stops and asks the user instead.
const DANGER_TASK = /\b(log ?in|sign ?in|password|pay(ment)?\b|checkout|place (an )?order|send (a |the )?message|submit (the |a )?form|download|transfer money|delete (my|the|a)|book (a|the|my) (flight|hotel|ticket))\b/i;

export function dangerInTask(task) {
  const m = task.match(DANGER_TASK);
  return m ? m[0] : null;
}

// Buttons/links the agent must never click without the user.
const DANGER_ELEMENT = /\b(log ?in|sign ?in|sign up|register|pay|checkout|buy now|place order|confirm order|submit|send|download|delete|subscribe|add to cart)\b/i;

export function dangerInElement(text) {
  return DANGER_ELEMENT.test(text || '');
}

// Waitlist abuse guard. Pure ESM, no dependencies; the same file lives in dawnbrief and titlescore.
// Why: on 2026-12-01 automated probe batches (example.com addresses, CRLF payloads, +tag floods) burned the
// shared Resend free quota (100/day) through the owner-notification email. Every rule below answers one of those.
//
// Limits (per server instance; a durable store makes them global when one is passed in):
//   per IP      3 requests / minute, 10 / day
//   per email   1 notification / 30 days (same address, ignoring case, +tags and Gmail dots)
//   per site    15 notifications / hour, 40 / day (gvccrs, 2026-12-01). Resend's free quota (100/day) is
//               ACCOUNT-wide, not per key, so the caps are what protect it: 2 sites x 40 = 80/day combined,
//               leaving 20/day headroom for every other sender on the account.

export const LIMITS = Object.freeze({
  ipPerMinute: 3,
  ipPerDay: 10,
  emailTtlMs: 30 * 24 * 3600 * 1000,
  notifyPerHour: 15,
  notifyPerDay: 40,
});

// Reserved by RFC 2606 / 6761 / 2606bis, or obvious test sinks. Matches the domain itself or any subdomain.
const RESERVED_DOMAINS = [
  'example.com', 'example.net', 'example.org', 'example.edu',
  'test.com', 'test.net', 'test.org',
  'mailinator.com', 'yopmail.com', 'guerrillamail.com', '10minutemail.com', 'trashmail.com', 'sharklasers.com',
];
const RESERVED_TLDS = ['example', 'test', 'invalid', 'localhost', 'local', 'internal', 'lan', 'home', 'corp'];

// Raw or URL-encoded CR/LF/NUL, and header-looking text ("bcc:", "content-type:") anywhere in a field.
const INJECTION_RE = /[\r\n\0\p{Zl}\p{Zp}]|%0[ad]|%00|\\[rn]|(^|[\s;,])(bcc|cc|to|from|subject|content-type|mime-version)\s*:/iu;

const LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** True when any string anywhere in the value (object fields included) carries a header-injection pattern. */
export function hasInjection(value, depth = 0) {
  if (depth > 3) return true;
  if (typeof value === 'string') return INJECTION_RE.test(value);
  if (Array.isArray(value)) return value.some((v) => hasInjection(v, depth + 1));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => hasInjection(k, depth + 1) || hasInjection(v, depth + 1));
  return false;
}

/**
 * Validates one email address. Returns { ok: true, email, key } or { ok: false, reason }.
 * email = trimmed + lowercased (what the owner sees); key = dedupe identity (no +tag, Gmail dots removed).
 */
export function checkEmail(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'missing' };
  if (INJECTION_RE.test(raw)) return { ok: false, reason: 'injection' };
  const email = raw.trim().toLowerCase();
  if (email.length < 6 || email.length > 254) return { ok: false, reason: 'length' };
  const at = email.lastIndexOf('@');
  if (at < 1 || email.indexOf('@') !== at) return { ok: false, reason: 'format' };
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || !LOCAL_RE.test(local)) return { ok: false, reason: 'format' };
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return { ok: false, reason: 'format' };
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,24}$/.test(tld)) return { ok: false, reason: 'format' };
  if (RESERVED_TLDS.includes(tld)) return { ok: false, reason: 'reserved' };
  if (RESERVED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return { ok: false, reason: 'reserved' };
  let base = local.split('+')[0];
  if (!base) return { ok: false, reason: 'format' };
  if (domain === 'gmail.com' || domain === 'googlemail.com') base = base.replace(/\./g, '');
  const keyDomain = domain === 'googlemail.com' ? 'gmail.com' : domain;
  return { ok: true, email, key: `${base}@${keyDomain}` };
}

/** In-memory store with the same get/put(ttl) shape as a Cloudflare KV namespace. */
export function memoryStore(now = () => Date.now()) {
  const m = new Map();
  return {
    async get(k) {
      const e = m.get(k);
      if (!e) return null;
      if (now() > e.exp) { m.delete(k); return null; }
      return e.v;
    },
    async put(k, v, opts = {}) {
      if (m.size > 5000) for (const [key, e] of m) if (now() > e.exp) m.delete(key);
      m.set(k, { v: String(v), exp: now() + (opts.expirationTtl ? opts.expirationTtl * 1000 : 86400000) });
    },
  };
}

async function bump(store, key, ttlSec) {
  const n = Number((await store.get(key)) || 0) + 1;
  await store.put(key, String(n), { expirationTtl: ttlSec });
  return n;
}

/**
 * Decides what to do with one signup. Never throws on bad input.
 * Returns { status, body, notify, email? }:
 *   400 bad input · 429 rate limited · 200 accepted (notify=false when it is a repeat or the site cap is reached).
 * The caller sends the owner notification only when notify is true, then calls markNotified().
 */
export async function guardSignup({ body, ip, store, now = Date.now() }) {
  /** One result shape for every outcome, so typed callers can read every field. */
  const result = (status, notify, reason, email = '', key = '') => ({
    status, notify, reason, email, key,
    body: status === 200 ? { message: "You're on the list!" }
      : status === 429 ? { error: 'Too many requests. Try again later.' }
      : { error: 'Valid email required' },
  });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return result(400, false, 'body');
  if (hasInjection(body)) return result(400, false, 'injection');
  const ipKey = String(ip || 'unknown').slice(0, 64);
  const minute = Math.floor(now / 60000);
  const day = Math.floor(now / 86400000);
  if ((await bump(store, `ip:m:${ipKey}:${minute}`, 120)) > LIMITS.ipPerMinute
    || (await bump(store, `ip:d:${ipKey}:${day}`, 90000)) > LIMITS.ipPerDay) {
    return result(429, false, 'ip-limit');
  }
  const c = checkEmail(body.email);
  if (!c.ok) return result(400, false, c.reason);
  if (await store.get(`email:${c.key}`)) return result(200, false, 'duplicate', c.email, c.key);
  const hour = Math.floor(now / 3600000);
  const sentHour = Number((await store.get(`notify:h:${hour}`)) || 0);
  const sentDay = Number((await store.get(`notify:d:${day}`)) || 0);
  if (sentHour >= LIMITS.notifyPerHour || sentDay >= LIMITS.notifyPerDay) return result(200, false, 'site-cap', c.email, c.key);
  return result(200, true, 'new', c.email, c.key);
}

/** Records a sent notification: the address is remembered and the site counters go up. */
export async function markNotified({ store, key, now = Date.now() }) {
  await store.put(`email:${key}`, '1', { expirationTtl: Math.floor(LIMITS.emailTtlMs / 1000) });
  await bump(store, `notify:h:${Math.floor(now / 3600000)}`, 7200);
  await bump(store, `notify:d:${Math.floor(now / 86400000)}`, 90000);
}

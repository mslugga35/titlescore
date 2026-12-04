// Waitlist abuse guard. Pure ESM, no dependencies; the same file lives in dawnbrief and titlescore.
// Why: on 2026-12-01 automated probe batches (example.com addresses, CRLF payloads, +tag floods) burned the
// shared Resend free quota (100/day) through the owner-notification email. Every rule below answers one of those.
//
// Limits (enforced with ATOMIC counters, so concurrent floods cannot slip past them; gvccrs review A1):
//   per IP      3 requests / minute, 10 / day (IPv6 counted per /64)
//   per email   5 requests / day and 1 notification / 30 days (same address, ignoring case, +tags and Gmail dots)
//   per site    15 notifications / hour, 40 / day
//   account     80 notifications / UTC day across ALL sites sharing the store. Resend's free quota (100/day) is
//               ACCOUNT-wide, not per key, so this combined cap is what protects it (20/day headroom left).
// Store: d1Store(env.WAITLIST_DB) in production (one D1 database shared by both sites; free tier, 100k writes/day,
// atomic upserts). Without that binding the flow refuses signups (503). memoryStore() is for tests and alert throttling.

export const LIMITS = Object.freeze({
  ipPerMinute: 3,
  ipPerDay: 10,
  emailPerDay: 5,
  emailTtlMs: 30 * 24 * 3600 * 1000,
  notifyPerHour: 15,
  notifyPerDay: 40,
  accountNotifyPerDay: 80,
});

// Reserved by RFC 2606 / 6761 / 2606bis, or obvious test sinks. Matches the domain itself or any subdomain.
const RESERVED_DOMAINS = [
  'example.com', 'example.net', 'example.org', 'example.edu',
  'test.com', 'test.net', 'test.org',
  'mailinator.com', 'yopmail.com', 'guerrillamail.com', '10minutemail.com', 'trashmail.com', 'sharklasers.com',
];
const RESERVED_TLDS = ['example', 'test', 'invalid', 'localhost', 'local', 'internal', 'lan', 'home', 'corp', 'onion', 'alt'];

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

/** Reads and parses a JSON body, stopping at maxBytes even without a Content-Length. Too big or not JSON -> null. */
export async function readJson(req, maxBytes) {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); return null; }
    text += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(text + decoder.decode()); } catch { return null; }
}

/** Rate-limit identity for an IP: IPv4 as-is, IPv6 by its /64 (one home or VPS line rotates within a /64). */
export function ipBucket(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return 'unknown';
  const mapped = s.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  const hex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) { const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16); return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  if (!s.includes(':')) return s.slice(0, 45);
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '') || '0').join(':')}::/64`;
}

/**
 * Per-isolate store with the full store interface. Size-capped (oldest entries evicted), O(1) per write.
 * Every method mutates before its first await, so concurrent requests in one isolate are atomic.
 */
export function memoryStore(now = () => Date.now(), maxEntries = 5000) {
  const m = new Map();
  const live = (k) => { const e = m.get(k); if (e && e.exp !== null && now() > e.exp) { m.delete(k); return null; } return e || null; };
  const set = (k, v, ttlSec) => {
    m.delete(k);
    m.set(k, { v: String(v), exp: ttlSec ? now() + ttlSec * 1000 : null });
    while (m.size > maxEntries) m.delete(m.keys().next().value);
  };
  return {
    durable: false,
    async get(k) { const e = live(k); return e ? e.v : null; },
    async put(k, v, opts = {}) { set(k, v, opts.expirationTtl); },
    async del(k) { m.delete(k); },
    async incr(k, ttlSec) { const e = live(k); const n = (e ? Number(e.v) : 0) + 1; if (e) e.v = String(n); else set(k, n, ttlSec); return n; },
    async claim(k, v, ttlSec) { if (live(k)) return false; set(k, v, ttlSec); return true; },
  };
}

/**
 * Cloudflare D1 store. One table; every counter and claim is a single atomic SQL statement.
 * Schema (also created on first use): kv(k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER) - exp in ms, NULL = keep.
 */
export const D1_SCHEMA = 'CREATE TABLE IF NOT EXISTS waitlist_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)';
export const D1_INDEX = 'CREATE INDEX IF NOT EXISTS waitlist_kv_exp ON waitlist_kv (exp) WHERE exp IS NOT NULL';
const d1Cache = new WeakMap();
/** One store per D1 binding per isolate, so the schema check runs once per isolate, not per request. */
export function d1StoreFor(db) {
  if (!d1Cache.has(db)) d1Cache.set(db, d1Store(db));
  return d1Cache.get(db);
}
export function d1Store(db, now = () => Date.now()) {
  // A boolean, not a shared promise: Workers forbid awaiting I/O started by another request (review N3a). Concurrent
  // first requests each run the idempotent CREATE ... IF NOT EXISTS; after that the check is skipped for the isolate.
  // Preferred: apply migrations/0001_waitlist.sql once with wrangler, so even the first request does no DDL.
  let ready = false;
  const init = async () => {
    if (ready) return;
    await db.prepare(D1_SCHEMA).run();
    await db.prepare(D1_INDEX).run();
    ready = true;
  };
  const exp = (ttlSec) => (ttlSec ? now() + ttlSec * 1000 : null);
  return {
    durable: true,
    async get(k) {
      await init();
      const r = await db.prepare('SELECT v FROM waitlist_kv WHERE k = ?1 AND (exp IS NULL OR exp > ?2)').bind(k, now()).first();
      return r ? r.v : null;
    },
    async put(k, v, opts = {}) {
      await init();
      await db.prepare('INSERT INTO waitlist_kv (k, v, exp) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp')
        .bind(k, String(v), exp(opts.expirationTtl)).run();
    },
    async del(k) { await init(); await db.prepare('DELETE FROM waitlist_kv WHERE k = ?1').bind(k).run(); },
    async incr(k, ttlSec) {
      await init();
      const t = now();
      const r = await db.prepare(
        `INSERT INTO waitlist_kv (k, v, exp) VALUES (?1, '1', ?2)
         ON CONFLICT(k) DO UPDATE SET
           v = CASE WHEN waitlist_kv.exp IS NOT NULL AND waitlist_kv.exp <= ?3 THEN '1' ELSE CAST(CAST(waitlist_kv.v AS INTEGER) + 1 AS TEXT) END,
           exp = CASE WHEN waitlist_kv.exp IS NOT NULL AND waitlist_kv.exp <= ?3 THEN excluded.exp ELSE waitlist_kv.exp END
         RETURNING v`).bind(k, exp(ttlSec), t).first();
      // Housekeeping: about 1 request in 100 clears expired rows (cheap; keeps the table small).
      // Bounded and index-backed (partial index on exp), so it never scans the permanent signup rows.
      if (Math.random() < 0.01) await db.prepare('DELETE FROM waitlist_kv WHERE k IN (SELECT k FROM waitlist_kv WHERE exp IS NOT NULL AND exp <= ?1 LIMIT 500)').bind(t).run();
      return Number(r.v);
    },
    async claim(k, v, ttlSec) {
      await init();
      const r = await db.prepare(
        `INSERT INTO waitlist_kv (k, v, exp) VALUES (?1, ?2, ?3)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp
           WHERE waitlist_kv.exp IS NOT NULL AND waitlist_kv.exp <= ?4
         RETURNING k`).bind(k, String(v), exp(ttlSec), now()).first();
      return !!r;
    },
  };
}

/**
 * Decides what to do with one signup. Never throws on bad input (store errors do throw; the flow catches them).
 * Returns { status, notify, reason, email, key, body }:
 *   400 bad input · 429 rate limited · 200 accepted (notify=false: repeat address, or a cap is reached).
 * notify=true means a notification slot is already RESERVED (counted) and the address is claimed; the caller sends,
 * and on a failed send calls releaseNotify() so a later retry of that address can notify.
 */
export async function guardSignup({ body, ip, store, site = 'site', now = Date.now() }) {
  const result = (status, notify, reason, email = '', key = '') => ({
    status, notify, reason, email, key,
    body: status === 200 ? { message: "You're on the list!" }
      : status === 429 ? { error: 'Too many requests. Try again later.' }
      : { error: 'Valid email required' },
  });
  // IP limits first, so malformed floods are limited too.
  const b = ipBucket(ip);
  const minute = Math.floor(now / 60000);
  const day = Math.floor(now / 86400000);
  const hour = Math.floor(now / 3600000);
  if ((await store.incr(`ip:m:${site}:${b}:${minute}`, 120)) > LIMITS.ipPerMinute
    || (await store.incr(`ip:d:${site}:${b}:${day}`, 90000)) > LIMITS.ipPerDay) {
    return result(429, false, 'ip-limit');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return result(400, false, 'body');
  if (hasInjection(body)) return result(400, false, 'injection');
  const c = checkEmail(body.email);
  if (!c.ok) return result(400, false, c.reason);
  // Counted for new and known addresses alike, so a 429 never tells whether an address is already signed up.
  if ((await store.incr(`email:d:${site}:${c.key}:${day}`, 90000)) > LIMITS.emailPerDay) return result(429, false, 'email-limit');
  // Atomic claim of the address for 30 days: concurrent repeats of one address get exactly one notification.
  if (!(await store.claim(`email:${site}:${c.key}`, '1', Math.floor(LIMITS.emailTtlMs / 1000)))) {
    return result(200, false, 'duplicate', c.email, c.key);
  }
  // Reserve a slot BEFORE sending (atomic counters). Failed sends still count: conservative for the quota.
  // Checked in order, so a site-capped attempt never uses up an account-wide slot.
  const capped = async (reason) => {
    await store.del(`email:${site}:${c.key}`); // not notified: a later signup of this address may notify
    return result(200, false, reason, c.email, c.key);
  };
  try {
    if ((await store.incr(`notify:h:${site}:${hour}`, 7200)) > LIMITS.notifyPerHour) return await capped('site-cap');
    if ((await store.incr(`notify:d:${site}:${day}`, 90000)) > LIMITS.notifyPerDay) return await capped('site-cap');
    if ((await store.incr(`notify:account:${day}`, 90000)) > LIMITS.accountNotifyPerDay) return await capped('account-cap');
  } catch (e) {
    // The store failed after the claim: free the address, or a retry would count as a duplicate for 30 days.
    await releaseNotify({ store, site, key: c.key }).catch(() => undefined);
    throw e;
  }
  return result(200, true, 'new', c.email, c.key);
}

/** After a FAILED send: free the address so a later retry can notify. The reserved slot stays counted. */
export async function releaseNotify({ store, site = 'site', key }) {
  await store.del(`email:${site}:${key}`);
}

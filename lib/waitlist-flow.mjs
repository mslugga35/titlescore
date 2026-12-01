// Waitlist request flow (gvccrs rollout, 2026-12-01). Pure ESM, no dependencies; identical in dawnbrief and titlescore.
// Order: guard (atomic limits + reservation) -> SAVE the registration -> notify the owner -> alerts AFTER the response.
// A signup is saved before any email is attempted, so a Resend outage or quota hit loses zero signups.
//
// Storage: d1Store(WAITLIST_DB) in production (durable), memoryStore() as a fallback (NOT durable: then a signup only
//   counts as kept if the owner email went out, and the flow alerts "no-durable-store").
// Alerts: Telegram, only when TELEGRAM_BOT_TOKEN and TELEGRAM_ALERT_CHAT_ID are set; one per type per hour per site,
//   claimed atomically and released if the send fails. They run after the response (waitUntil), with a timeout, so a
//   slow or broken Telegram can never block or fail a signup.
import { guardSignup, releaseNotify, memoryStore, LIMITS } from './waitlist-guard.mjs';

// Throttle used when the shared store itself is failing (that is exactly when a store-error alert must still go out).
const localThrottle = memoryStore(() => Date.now(), 200);

export const ALERTS = Object.freeze({
  volumePerHour: 30, // requests of any kind to this endpoint in one hour (normal traffic is a handful a day)
  accountQuota: 100, // Resend free plan, per ACCOUNT per UTC day (resend.com/docs/knowledge-base/account-quotas-and-limits)
  quotaWarn: [0.7, 0.9], // alert at 70% and 90%, read from Resend's x-resend-daily-quota header (account-wide used count)
  telegramTimeoutMs: 3000,
  resendTimeoutMs: 5000,
});

/** The only env keys the flow reads. Picked explicitly so nothing else is ever passed around. */
export function pickEnv(src = {}) {
  const out = {};
  for (const k of ['RESEND_API_KEY', 'WAITLIST_NOTIFY_EMAIL', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALERT_CHAT_ID']) if (src[k]) out[k] = String(src[k]);
  return out;
}

const hourOf = (now) => Math.floor(now / 3600000);
const withTimeout = (ms) => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

/** Sends one Telegram alert, at most one per type per hour per site. Never throws. 'sent'|'throttled'|'unconfigured'|'failed'. */
export async function sendAlert({ env, store, site, type, text, now = Date.now(), fetchImpl = fetch }) {
  const token = env?.TELEGRAM_BOT_TOKEN;
  const chat = env?.TELEGRAM_ALERT_CHAT_ID;
  if (!token || !chat) return 'unconfigured';
  const k = `alert:${site}:${type}:${hourOf(now)}`;
  let throttle = store;
  try {
    if (!(await store.claim(k, '1', 7200))) return 'throttled';
  } catch {
    throttle = localThrottle;
    if (!(await localThrottle.claim(k, '1', 3600))) return 'throttled';
  }
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `[${site} waitlist] ${type}: ${text}`, disable_web_page_preview: true }),
      signal: withTimeout(ALERTS.telegramTimeoutMs),
    });
    if (res.ok) return 'sent';
  } catch { /* fall through */ }
  try { await throttle.del(k); } catch { /* best effort: lets the next attempt retry */ }
  return 'failed';
}

/** Saves (or refreshes) one registration with no expiry. Throws if the store write fails. */
export async function recordSignup({ store, site, email, key, now = Date.now() }) {
  const id = `signup:${site}:${key}`;
  let rec = null;
  try { rec = JSON.parse((await store.get(id)) || 'null'); } catch { rec = null; }
  const at = new Date(now).toISOString();
  rec = rec ? { ...rec, lastAt: at, count: (rec.count || 1) + 1 } : { email, firstAt: at, lastAt: at, count: 1 };
  await store.put(id, JSON.stringify(rec)); // no expirationTtl: kept until deleted
  return rec;
}

/**
 * Handles one POST. Returns { status, body, log, alerts, flush }:
 *   log    one line for console output (no secrets, no visitor address)
 *   alerts [{type, text}] decided for this request
 *   flush  () => Promise sending those alerts; pass it to waitUntil(), or await it after responding.
 * deps: { store, env (already pickEnv'd), site, from, ip, body, now, fetchImpl }
 */
export async function handleWaitlist({ store, env, site, from, ip, body, now = Date.now(), fetchImpl = fetch }) {
  const alerts = [];
  const out = (status, resBody, log) => ({
    status, body: resBody, log, alerts,
    flush: () => Promise.all(alerts.map((a) => sendAlert({ env, store, site, type: a.type, text: a.text, now, fetchImpl }))),
  });
  const durable = !!store.durable;
  if (!durable) alerts.push({ type: 'no-durable-store', text: 'WAITLIST_DB is not bound: signups are kept only through the owner email' });

  let verdict;
  try {
    const seen = await store.incr(`seen:h:${site}:${hourOf(now)}`, 7200);
    if (seen > ALERTS.volumePerHour) alerts.push({ type: 'volume', text: `${seen} requests this hour (threshold ${ALERTS.volumePerHour})` });
    verdict = await guardSignup({ body, ip, store, site, now });
  } catch (e) {
    alerts.push({ type: 'store-error', text: `limits store failed (${String(e?.message || e).slice(0, 80)})` });
    return out(503, { error: 'Could not save your signup. Please try again shortly.' }, 'store-error');
  }
  if (verdict.status !== 200) return out(verdict.status, verdict.body, `reject ${verdict.status} ${verdict.reason}`);

  // 1. Save first. Only a durable store counts as saved.
  let saved = false;
  try {
    await recordSignup({ store, site, email: verdict.email, key: verdict.key, now });
    saved = durable;
  } catch (e) {
    alerts.push({ type: 'save-failed', text: `could not save a signup (${String(e?.message || e).slice(0, 80)})` });
  }
  if (verdict.reason === 'site-cap' || verdict.reason === 'account-cap') {
    alerts.push({ type: verdict.reason, text: `notification cap reached (site ${LIMITS.notifyPerHour}/h, ${LIMITS.notifyPerDay}/day; account ${LIMITS.accountNotifyPerDay}/day); signups still saved` });
  }

  // 2. Notify (slot already reserved by the guard).
  let sent = false;
  if (verdict.notify) {
    const resendKey = env?.RESEND_API_KEY;
    const to = env?.WAITLIST_NOTIFY_EMAIL;
    if (!resendKey || !to) {
      alerts.push({ type: 'send-failed', text: 'RESEND_API_KEY or WAITLIST_NOTIFY_EMAIL missing' });
    } else {
      try {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from,
            to,
            subject: `[${site} Waitlist] ${verdict.email}`,
            text: `New waitlist signup: ${verdict.email}\nTime: ${new Date(now).toISOString()}`,
          }),
          signal: withTimeout(ALERTS.resendTimeoutMs),
        });
        if (res.ok) {
          sent = true;
          const used = Number(res.headers?.get?.('x-resend-daily-quota'));
          if (Number.isFinite(used) && used > 0) {
            const f = [...ALERTS.quotaWarn].reverse().find((x) => used >= ALERTS.accountQuota * x);
            if (f) alerts.push({ type: `quota-${Math.round(f * 100)}`, text: `Resend account has used ${used}/${ALERTS.accountQuota} emails today (UTC)` });
          }
        } else {
          alerts.push({ type: 'send-failed', text: `Resend returned HTTP ${res.status}; signup ${saved ? 'is saved' : 'was NOT saved durably'}` });
        }
      } catch (e) {
        alerts.push({ type: 'send-failed', text: `Resend request failed (${String(e?.name || e).slice(0, 40)}); signup ${saved ? 'is saved' : 'was NOT saved durably'}` });
      }
    }
    if (!sent) { try { await releaseNotify({ store, site, key: verdict.key }); } catch { /* slot stays reserved */ } }
  }

  // Nothing kept the signup: tell the visitor to retry rather than pretend it worked.
  // (A duplicate was already delivered to the owner earlier, so it is kept even without a durable store.)
  if (!saved && !sent && verdict.reason !== 'duplicate') {
    return out(503, { error: 'Could not save your signup. Please try again shortly.' }, `lost-risk ${verdict.reason} saved=false sent=false durable=${durable}`);
  }
  return out(200, verdict.body, `ok ${verdict.reason} saved=${saved} sent=${sent} durable=${durable}`);
}

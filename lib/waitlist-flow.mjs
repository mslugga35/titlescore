// Waitlist request flow (gvccrs rollout, 2026-12-01). Pure ESM, no dependencies; identical in dawnbrief and titlescore.
// Order matters: validate -> SAVE the registration -> notify the owner -> alert on trouble.
// A signup is saved before any email is attempted, so a Resend outage or quota hit loses zero signups.
//
// Storage: `store` is a Cloudflare KV namespace (WAITLIST_KV) in production, or memoryStore() as a fallback.
//   Registrations are written as `signup:<dedupe key>` with NO expiry (KV keeps them until deleted).
//   With the memory fallback nothing survives a restart; the flow reports durable=false and alerts once an hour.
// Alerts: Telegram, only when TELEGRAM_BOT_TOKEN and TELEGRAM_ALERT_CHAT_ID are set; one per type per hour.
import { guardSignup, markNotified, LIMITS } from './waitlist-guard.mjs';

export const ALERTS = Object.freeze({
  volumePerHour: 30, // requests of any kind to this endpoint in one hour (normal traffic is a handful a day)
  accountQuota: 100, // Resend free plan, per account per UTC day (docs: account-quotas-and-limits)
  quotaWarn: [0.7, 0.9], // alert at 70% and 90% of the account quota, read from Resend's x-resend-daily-quota header
});

const hourOf = (now) => Math.floor(now / 3600000);

async function bump(store, key, ttlSec) {
  const n = Number((await store.get(key)) || 0) + 1;
  await store.put(key, String(n), { expirationTtl: ttlSec });
  return n;
}

/** Sends one Telegram alert per type per hour. Never throws. Returns 'sent' | 'throttled' | 'unconfigured' | 'failed'. */
export async function sendAlert({ env, store, site, type, text, now = Date.now(), fetchImpl = fetch }) {
  try {
    const token = env?.TELEGRAM_BOT_TOKEN;
    const chat = env?.TELEGRAM_ALERT_CHAT_ID;
    if (!token || !chat) return 'unconfigured';
    const k = `alert:${type}:${hourOf(now)}`;
    if (await store.get(k)) return 'throttled';
    await store.put(k, '1', { expirationTtl: 7200 });
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `[${site} waitlist] ${type}: ${text}`, disable_web_page_preview: true }),
    });
    return res.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Saves (or refreshes) one registration. Throws if the store write fails, so the caller can react. */
export async function recordSignup({ store, email, key, now = Date.now() }) {
  const id = `signup:${key}`;
  let rec = null;
  try { rec = JSON.parse((await store.get(id)) || 'null'); } catch { rec = null; }
  const at = new Date(now).toISOString();
  rec = rec ? { ...rec, lastAt: at, count: (rec.count || 1) + 1 } : { email, firstAt: at, lastAt: at, count: 1 };
  await store.put(id, JSON.stringify(rec)); // no expirationTtl: kept until deleted
  return rec;
}

/**
 * Handles one POST. Returns { status, body, log } where log is a one-line summary for console output
 * (never contains the API key; contains the signup address only on success paths the owner would see anyway).
 * deps: { store, durable, env, site, from, ip, body, now, fetchImpl }
 */
export async function handleWaitlist({ store, durable, env, site, from, ip, body, now = Date.now(), fetchImpl = fetch }) {
  const alert = (type, text) => sendAlert({ env, store, site, type, text, now, fetchImpl });
  const alerts = [];

  // Volume: count every request, valid or not.
  const seen = await bump(store, `seen:h:${hourOf(now)}`, 7200);
  if (seen > ALERTS.volumePerHour) alerts.push(['volume', await alert('volume', `${seen} requests this hour (threshold ${ALERTS.volumePerHour})`)]);
  if (!durable) alerts.push(['no-durable-store', await alert('no-durable-store', 'WAITLIST_KV is not bound: signups are only in memory')]);

  const verdict = await guardSignup({ body, ip, store, now });
  if (verdict.status !== 200) {
    return { status: verdict.status, body: verdict.body, log: `reject ${verdict.status} ${verdict.reason}`, alerts };
  }

  // 1. Save first.
  let saved = false;
  try {
    await recordSignup({ store, email: verdict.email, key: verdict.key, now });
    saved = true;
  } catch (e) {
    alerts.push(['save-failed', await alert('save-failed', `could not save a signup (${String(e?.message || e).slice(0, 80)})`)]);
  }

  if (verdict.reason === 'site-cap') alerts.push(['site-cap', await alert('site-cap', `site notification cap reached (${LIMITS.notifyPerHour}/h, ${LIMITS.notifyPerDay}/day); signups still saved`)]);

  // 2. Notify (only for a new address under the caps).
  let sent = false;
  if (verdict.notify) {
    const resendKey = env?.RESEND_API_KEY;
    const to = env?.WAITLIST_NOTIFY_EMAIL;
    if (!resendKey || !to) {
      alerts.push(['send-failed', await alert('send-failed', 'RESEND_API_KEY or WAITLIST_NOTIFY_EMAIL missing')]);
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
        });
        if (res.ok) {
          sent = true;
          await markNotified({ store, key: verdict.key, now });
          const used = Number(res.headers?.get?.('x-resend-daily-quota'));
          if (Number.isFinite(used) && used > 0) {
            for (const f of [...ALERTS.quotaWarn].reverse()) {
              if (used >= ALERTS.accountQuota * f) {
                const type = `quota-${Math.round(f * 100)}`;
                alerts.push([type, await alert(type, `Resend account has used ${used}/${ALERTS.accountQuota} emails today (UTC)`)]);
                break;
              }
            }
          }
        } else {
          alerts.push(['send-failed', await alert('send-failed', `Resend returned HTTP ${res.status}; signup ${saved ? 'is saved' : 'was NOT saved'}`)]);
        }
      } catch (e) {
        alerts.push(['send-failed', await alert('send-failed', `Resend request threw (${String(e?.message || e).slice(0, 80)})`)]);
      }
    }
  }

  // Nothing kept the signup: tell the visitor to retry rather than pretend it worked.
  if (!saved && !sent) {
    return { status: 503, body: { error: 'Could not save your signup. Please try again shortly.' }, log: 'lost: save and notify both failed', alerts };
  }
  return { status: 200, body: verdict.body, log: `ok ${verdict.reason} saved=${saved} sent=${sent} durable=${!!durable}`, alerts };
}

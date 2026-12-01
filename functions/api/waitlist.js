/**
 * CF Pages Function: POST /api/waitlist
 * Captures email signups, sends the owner a notification via Resend.
 * Abuse guard (validation, rate limits, duplicate and quota protection): lib/waitlist-guard.mjs.
 * Optional KV binding WAITLIST_KV makes the limits global; without it they hold per isolate.
 */
import { guardSignup, markNotified, memoryStore } from "../../lib/waitlist-guard.mjs";

const fallbackStore = memoryStore();

export async function onRequestPost(context) {
  try {
    const store = context.env.WAITLIST_KV || fallbackStore;
    const ip = context.request.headers.get("cf-connecting-ip") ||
      context.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";

    let body = null;
    try {
      body = await context.request.json();
    } catch {
      body = null;
    }

    const verdict = await guardSignup({ body, ip, store });
    if (verdict.status !== 200) {
      return Response.json(verdict.body, { status: verdict.status });
    }

    const resendKey = context.env.RESEND_API_KEY;
    const notifyEmail = context.env.WAITLIST_NOTIFY_EMAIL;

    if (verdict.notify && resendKey && notifyEmail) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "TitleScore <onboarding@resend.dev>",
          to: notifyEmail,
          subject: `[TitleScore Waitlist] ${verdict.email}`,
          text: `New waitlist signup: ${verdict.email}\nTime: ${new Date().toISOString()}`,
        }),
      });
      if (res.ok) {
        await markNotified({ store, key: verdict.key });
      } else {
        console.error("Resend failed:", res.status);
      }
    } else if (!verdict.notify) {
      console.log(`[waitlist] accepted without notification (${verdict.reason})`);
    }

    return Response.json(verdict.body);
  } catch (error) {
    console.error("Waitlist error:", error);
    return Response.json({ error: "Failed to join waitlist" }, { status: 500 });
  }
}

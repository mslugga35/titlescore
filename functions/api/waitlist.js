/**
 * CF Pages Function: POST /api/waitlist
 * Flow (lib/waitlist-flow.mjs): validate and rate-limit -> SAVE the signup to WAITLIST_KV -> notify the owner via
 * Resend (capped per site) -> Telegram alerts on volume, send failures and account quota (70% / 90%).
 * Without the WAITLIST_KV binding it still works from memory, and alerts that signups are not durable.
 */
import { memoryStore } from "../../lib/waitlist-guard.mjs";
import { handleWaitlist } from "../../lib/waitlist-flow.mjs";

const fallbackStore = memoryStore();

export async function onRequestPost(context) {
  try {
    const kv = context.env.WAITLIST_KV;
    const ip = context.request.headers.get("cf-connecting-ip") ||
      context.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";

    let body = null;
    try {
      body = await context.request.json();
    } catch {
      body = null;
    }

    const r = await handleWaitlist({
      store: kv || fallbackStore,
      durable: !!kv,
      env: context.env,
      site: "TitleScore",
      from: "TitleScore <onboarding@resend.dev>",
      ip,
      body,
    });
    console.log(`[waitlist] ${r.log}`);
    return Response.json(r.body, { status: r.status });
  } catch (error) {
    console.error("Waitlist error:", error);
    return Response.json({ error: "Failed to join waitlist" }, { status: 500 });
  }
}

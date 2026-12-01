/**
 * CF Pages Function: POST /api/waitlist
 * Flow (lib/waitlist-flow.mjs): atomic limits + reservation -> SAVE the signup to D1 (WAITLIST_DB) -> notify the owner
 * via Resend (capped per site and across sites) -> Telegram alerts after the response (waitUntil).
 * Without the WAITLIST_DB binding it runs from memory, answers 503 when an email fails, and alerts "no-durable-store".
 */
import { d1StoreFor, memoryStore } from "../../lib/waitlist-guard.mjs";
import { handleWaitlist, pickEnv } from "../../lib/waitlist-flow.mjs";

const fallbackStore = memoryStore();
const MAX_BODY = 4096;

export async function onRequestPost(context) {
  try {
    const db = context.env.WAITLIST_DB;
    // Only Cloudflare's own header is trusted; without it every request shares one bucket.
    const ip = context.request.headers.get("cf-connecting-ip") || "no-cf-ip";
    if (Number(context.request.headers.get("content-length") || 0) > MAX_BODY) {
      return Response.json({ error: "Valid email required" }, { status: 413 });
    }
    const raw = await context.request.text();
    let body = null;
    if (raw.length <= MAX_BODY) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
    }

    const r = await handleWaitlist({
      store: db ? d1StoreFor(db) : fallbackStore,
      env: pickEnv(context.env),
      site: "TitleScore",
      from: "TitleScore <onboarding@resend.dev>",
      ip,
      body,
    });
    console.log(`[waitlist] ${r.log}`);
    context.waitUntil(r.flush().catch(() => undefined));
    return Response.json(r.body, { status: r.status });
  } catch (error) {
    console.error("Waitlist error:", error instanceof Error ? error.name : "unknown");
    return Response.json({ error: "Failed to join waitlist" }, { status: 500 });
  }
}

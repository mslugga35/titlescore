import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleWaitlist, sendAlert, recordSignup, ALERTS } from '../lib/waitlist-flow.mjs';
import { memoryStore, LIMITS } from '../lib/waitlist-guard.mjs';

const NOW = Date.parse('2026-12-01T13:00:00Z');
const ENV = { RESEND_API_KEY: 're_test', WAITLIST_NOTIFY_EMAIL: 'owner@company.com', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_ALERT_CHAT_ID: '1' };

/** Fake fetch: records calls; Resend answers with `resend` ({status, used}), Telegram with 200. */
function fakeFetch(resend = { status: 200, used: 1 }) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.includes('api.resend.com')) {
      if (resend.throws) throw new Error('network down');
      return { ok: resend.status < 300, status: resend.status, headers: { get: (h) => (h === 'x-resend-daily-quota' ? String(resend.used) : null) } };
    }
    return { ok: true, status: 200, headers: { get: () => null } };
  };
  fn.calls = calls;
  fn.resend = () => calls.filter((c) => c.url.includes('resend'));
  fn.telegram = () => calls.filter((c) => c.url.includes('telegram'));
  return fn;
}

const run = (o) => handleWaitlist({ store: o.store, durable: o.durable ?? true, env: o.env ?? ENV, site: 'DawnBrief', from: 'DawnBrief <x@y.dev>', ip: o.ip ?? '1.2.3.4', body: o.body, now: o.now ?? NOW, fetchImpl: o.fetch });

test('new signup: saved FIRST, then one owner email, no alerts', async () => {
  const store = memoryStore(() => NOW); const f = fakeFetch();
  const r = await run({ store, fetch: f, body: { email: 'real@company.com' } });
  assert.equal(r.status, 200);
  assert.match(r.log, /saved=true sent=true/);
  assert.equal(f.resend().length, 1);
  assert.equal(f.telegram().length, 0);
  assert.equal(JSON.parse(await store.get('signup:real@company.com')).email, 'real@company.com');
});

test('email failure loses nothing: Resend 429 quota -> signup still saved, visitor gets 200, send-failed alert', async () => {
  const store = memoryStore(() => NOW); const f = fakeFetch({ status: 429 });
  const r = await run({ store, fetch: f, body: { email: 'keep@company.com' } });
  assert.equal(r.status, 200);
  assert.match(r.log, /saved=true sent=false/);
  assert.ok(await store.get('signup:keep@company.com'), 'registration persisted');
  assert.deepEqual(r.alerts.map((a) => a[0]), ['send-failed']);
  assert.match(f.telegram()[0].body.text, /HTTP 429; signup is saved/);
});

test('invalid key / network error: still saved, alerted', async () => {
  for (const resend of [{ status: 401 }, { throws: true }]) {
    const store = memoryStore(() => NOW); const f = fakeFetch(resend);
    const r = await run({ store, fetch: f, body: { email: 'k2@company.com' } });
    assert.equal(r.status, 200); assert.ok(await store.get('signup:k2@company.com'));
    assert.equal(r.alerts[0][0], 'send-failed');
  }
});

test('store write fails AND email fails -> 503 so the visitor retries (never a silent loss)', async () => {
  const base = memoryStore(() => NOW);
  const store = { get: base.get, put: async (k, v, o) => { if (k.startsWith('signup:')) throw new Error('kv down'); return base.put(k, v, o); } };
  const f = fakeFetch({ status: 500 });
  const r = await run({ store, fetch: f, body: { email: 'x1@company.com' } });
  assert.equal(r.status, 503);
  assert.deepEqual(r.alerts.map((a) => a[0]), ['save-failed', 'send-failed']);
});

test('quota alerts read the ACCOUNT-wide used count from Resend: 70% and 90%', async () => {
  for (const [used, type] of [[69, null], [70, 'quota-70'], [89, 'quota-70'], [90, 'quota-90'], [100, 'quota-90']]) {
    const store = memoryStore(() => NOW); const f = fakeFetch({ status: 200, used });
    const r = await run({ store, fetch: f, body: { email: `q${used}@company.com` } });
    assert.deepEqual(r.alerts.map((a) => a[0]), type ? [type] : [], `used=${used}`);
  }
});

test('volume alert past the hourly threshold, throttled to one Telegram message per hour', async () => {
  const store = memoryStore(() => NOW); const f = fakeFetch();
  for (let i = 0; i < ALERTS.volumePerHour + 5; i++) await run({ store, fetch: f, ip: `10.0.${i}.1`, body: { email: `bad${i}@example.com` } });
  const vol = f.telegram().filter((c) => c.body.text.includes('volume'));
  assert.equal(vol.length, 1);
  assert.equal(f.resend().length, 0, 'rejected probes never send email');
});

test('site cap: past 40/day no more emails, signups still saved, one site-cap alert', async () => {
  const store = memoryStore(() => NOW); const f = fakeFetch();
  let saved = 0;
  for (let h = 0; h < 4; h++) for (let i = 0; i < 15; i++) {
    const r = await run({ store, fetch: f, now: NOW + h * 3600000, ip: `10.${h}.${i}.9`, body: { email: `p${h}x${i}@company.com` } });
    if (/saved=true/.test(r.log)) saved++;
  }
  assert.equal(f.resend().length, LIMITS.notifyPerDay);
  assert.equal(saved, 60);
  assert.ok(f.telegram().some((c) => c.body.text.includes('site-cap')));
});

test('combined cap: two sites at their daily cap stay under the account quota', () => {
  assert.ok(2 * LIMITS.notifyPerDay <= 80 && 2 * LIMITS.notifyPerDay < ALERTS.accountQuota);
});

test('no durable store: still works, alerts once an hour', async () => {
  const store = memoryStore(() => NOW); const f = fakeFetch();
  await run({ store, fetch: f, durable: false, body: { email: 'a1@company.com' } });
  await run({ store, fetch: f, durable: false, ip: '5.5.5.5', body: { email: 'a2@company.com' } });
  assert.equal(f.telegram().filter((c) => c.body.text.includes('no-durable-store')).length, 1);
});

test('alerts are silent without Telegram config, and never throw', async () => {
  const store = memoryStore(() => NOW);
  assert.equal(await sendAlert({ env: {}, store, site: 's', type: 't', text: 'x' }), 'unconfigured');
  assert.equal(await sendAlert({ env: ENV, store, site: 's', type: 't', text: 'x', fetchImpl: async () => { throw new Error('x'); } }), 'failed');
});

test('repeat signup refreshes the record, no second email', async () => {
  const store = memoryStore(() => NOW); const f = fakeFetch();
  await run({ store, fetch: f, body: { email: 'rep@company.com' } });
  const r = await run({ store, fetch: f, ip: '7.7.7.7', body: { email: 'REP+2@company.com' } });
  assert.equal(r.status, 200); assert.equal(f.resend().length, 1);
  assert.equal(JSON.parse(await store.get('signup:rep@company.com')).count, 2);
  assert.ok(recordSignup);
});

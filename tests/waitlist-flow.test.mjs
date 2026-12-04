import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { handleWaitlist, sendAlert, ALERTS, pickEnv } from '../lib/waitlist-flow.mjs';
import { memoryStore, d1Store, ipBucket, readJson, LIMITS } from '../lib/waitlist-guard.mjs';

const NOW = Date.parse('2026-12-01T13:00:00Z');
const ENV = { RESEND_API_KEY: 're_test', WAITLIST_NOTIFY_EMAIL: 'owner@company.com', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_ALERT_CHAT_ID: '1' };

/** D1-shaped adapter over node:sqlite: same SQL engine (SQLite) and the same prepare/bind/first/run API as D1. */
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const prep = (sql) => {
    const s = db.prepare(sql);
    const st = (args) => ({
      first: async () => s.get(...args) ?? null,
      run: async () => s.run(...args),
      all: async () => ({ results: s.all(...args) }),
    });
    return { bind: (...args) => st(args), ...st([]) };
  };
  return { prepare: prep, raw: db };
}

/** Fake fetch: records calls; Resend answers with `resend` ({status, used, throws, hang}), Telegram with `tg`. */
function fakeFetch(resend = { status: 200, used: 1 }, tg = { status: 200 }) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), signal: init.signal });
    const spec = url.includes('api.resend.com') ? resend : tg;
    if (spec.throws) throw new Error('network down');
    if (spec.hang) return new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    return { ok: spec.status < 300, status: spec.status, headers: { get: (h) => (h === 'x-resend-daily-quota' && spec.used ? String(spec.used) : null) } };
  };
  fn.resend = () => calls.filter((c) => c.url.includes('resend'));
  fn.telegram = () => calls.filter((c) => c.url.includes('telegram'));
  return fn;
}

const run = (o) => handleWaitlist({ store: o.store, env: o.env ?? ENV, site: o.site ?? 'DawnBrief', from: 'DawnBrief <x@y.dev>', ip: o.ip ?? '1.2.3.4', body: o.body, now: o.now ?? NOW, fetchImpl: o.fetch });
const runFlush = async (o) => { const r = await run(o); await r.flush(); return r; };
const d1 = () => d1Store(fakeD1(), () => NOW);

test('new signup on D1: saved FIRST, one owner email, no alerts', async () => {
  const store = d1(); const f = fakeFetch();
  const r = await runFlush({ store, fetch: f, body: { email: 'real@company.com' } });
  assert.equal(r.status, 200); assert.match(r.log, /saved=true sent=true durable=true/);
  assert.equal(f.resend().length, 1); assert.equal(f.telegram().length, 0);
  assert.equal(JSON.parse(await store.get('signup:DawnBrief:real@company.com')).email, 'real@company.com');
});

test('A1 fixed: 200 CONCURRENT signups from many IPs send at most the daily cap (atomic D1 counters)', async () => {
  const store = d1(); const f = fakeFetch();
  const rs = await Promise.all(Array.from({ length: 200 }, (_, i) => run({ store, fetch: f, ip: `10.${i >> 8}.${i & 255}.1`, body: { email: `p${i}@company.com` } })));
  assert.ok(f.resend().length <= LIMITS.notifyPerHour, `sent ${f.resend().length}`);
  assert.equal(rs.filter((r) => /saved=true/.test(r.log)).length, 200, 'every signup saved');
});

test('A1 fixed: 50 concurrent submissions of ONE address from 50 IPs -> exactly one email', async () => {
  const store = d1(); const f = fakeFetch();
  await Promise.all(Array.from({ length: 50 }, (_, i) => run({ store, fetch: f, ip: `20.0.0.${i}`, body: { email: 'same@company.com' } })));
  assert.equal(f.resend().length, 1);
});

test('A1 fixed: 200 concurrent from ONE IP -> per-IP limit holds (3)', async () => {
  const store = d1(); const f = fakeFetch();
  const rs = await Promise.all(Array.from({ length: 200 }, (_, i) => run({ store, fetch: f, ip: '9.9.9.9', body: { email: `x${i}@company.com` } })));
  assert.equal(rs.filter((r) => r.status === 200).length, LIMITS.ipPerMinute);
});

test('combined account cap: two sites sharing one D1 database never exceed 80 emails per UTC day', async () => {
  const store = d1(); const f = fakeFetch();
  for (let h = 0; h < 6; h++) for (const site of ['DawnBrief', 'TitleScore']) for (let i = 0; i < 15; i++) {
    await run({ store, fetch: f, site, now: NOW + h * 3600000, ip: `${site.length}.${h}.${i}.7`, body: { email: `${site}${h}x${i}@company.com` } });
  }
  assert.equal(f.resend().length, LIMITS.accountNotifyPerDay);
  assert.ok(LIMITS.accountNotifyPerDay < ALERTS.accountQuota);
});

test('A2 fixed: concurrent flood still trips the volume alert (atomic counter), one Telegram message', async () => {
  const store = d1(); const f = fakeFetch();
  const rs = await Promise.all(Array.from({ length: 60 }, (_, i) => run({ store, fetch: f, ip: `30.0.${i}.1`, body: { email: `bad${i}@example.com` } })));
  await Promise.all(rs.map((r) => r.flush()));
  assert.equal(f.telegram().filter((c) => c.body.text.includes('volume')).length, 1);
  assert.equal(f.resend().length, 0, 'rejected probes never send email');
});

test('A3 fixed: hung Telegram never blocks the signup (alerts run after the response, with a timeout)', async () => {
  const store = d1(); const f = fakeFetch({ status: 200, used: 70 }, { hang: true });
  const r = await run({ store, fetch: f, body: { email: 'fast@company.com' } }); // quota-70 alert pending
  assert.equal(r.status, 200); assert.equal(f.resend().length, 1, 'email sent without waiting on Telegram');
  assert.ok(f.telegram().length === 0, 'alerts not sent inline');
  const t = Date.now(); await r.flush();
  assert.ok(Date.now() - t < ALERTS.telegramTimeoutMs + 1500, 'flush bounded by the timeout');
});

test('email failure loses nothing on D1: Resend 429 -> saved, 200, send-failed alert, address freed for retry', async () => {
  const store = d1(); const f = fakeFetch({ status: 429 });
  const r = await runFlush({ store, fetch: f, body: { email: 'keep@company.com' } });
  assert.equal(r.status, 200); assert.match(r.log, /saved=true sent=false/);
  assert.match(f.telegram()[0].body.text, /HTTP 429; signup is saved/);
  const f2 = fakeFetch();
  await run({ store, fetch: f2, ip: '8.8.8.8', body: { email: 'keep@company.com' } });
  assert.equal(f2.resend().length, 1, 'retry of the same address can notify');
});

test('F2: no durable store (missing binding or memory) -> 503, NO email, no-durable-store alert', async () => {
  for (const [i, store] of [null, memoryStore(() => NOW)].entries()) {
    const f = fakeFetch();
    const r = await runFlush({ store, site: `F2-${i}`, fetch: f, body: { email: 'gone@company.com' } });
    assert.equal(r.status, 503); assert.equal(f.resend().length, 0);
    assert.deepEqual(r.alerts.map((a) => a.type), ['no-durable-store']);
    assert.equal(f.telegram().length, 1, 'the alert still reaches Telegram without a store');
  }
});

test('F5: one address is limited to 5 requests a day from any number of IPs, known or new alike', async () => {
  const store = d1(); const f = fakeFetch();
  const send = (i, now = NOW) => run({ store, fetch: f, now, ip: `40.0.0.${i}`, body: { email: `one+${i}@company.com` } });
  const statuses = []; for (let i = 0; i < 7; i++) statuses.push((await send(i)).status);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429]);
  assert.equal(f.resend().length, 1);
  assert.equal(JSON.parse(await store.get('signup:DawnBrief:one@company.com')).count, LIMITS.emailPerDay, 'limited requests write no signup row');
  assert.equal((await send(9, NOW + 86400000)).status, 200, 'next day works again');
});

test('C5: a store outage mid-request (cleanup failing too) leaves no claim, so a retry still notifies the owner', async () => {
  const base = d1(); const f = fakeFetch(); let broken = true;
  const store = { ...base, del: async (k) => { if (broken) throw new Error('D1 down'); return base.del(k); }, incr: async (k, ttl) => { if (broken && k.startsWith('notify:')) throw new Error('D1 down'); return base.incr(k, ttl); } };
  assert.equal((await run({ store, fetch: f, body: { email: 'mid@company.com' } })).status, 503);
  broken = false;
  assert.equal((await run({ store, fetch: f, body: { email: 'mid@company.com' } })).status, 200);
  assert.equal(f.resend().length, 1);
});

test('F3: the body is cut off at the limit even without a Content-Length', async () => {
  let pulled = 0; let cancelled = false;
  const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024).fill(97)); }, cancel() { cancelled = true; } });
  assert.equal(await readJson({ body: endless }, 4096), null);
  assert.ok(cancelled && pulled <= 7, `stopped after ${pulled} KB`);
  const req = (body) => new Request('https://x.dev', { method: 'POST', body });
  assert.deepEqual(await readJson(req('{"email":"a@b.co"}'), 4096), { email: 'a@b.co' });
  assert.equal(await readJson(req('not json'), 4096), null);
  assert.equal(await readJson(new Request('https://x.dev'), 4096), null);
});

test('B2 fixed: a store that throws gives 503 + store-error alert, never an unhandled 500', async () => {
  const base = d1();
  const store = { ...base, durable: true, incr: async () => { throw new Error('D1 overloaded'); } };
  const f = fakeFetch();
  const r = await run({ store: { ...store, claim: base.claim, del: base.del }, fetch: f, body: { email: 'x@company.com' } });
  assert.equal(r.status, 503); assert.equal(r.alerts[0].type, 'store-error');
});

test('B3 fixed: IPv6 is limited per /64', () => {
  assert.equal(ipBucket('2001:db8:1:2:aaaa::1'), ipBucket('2001:db8:1:2:ffff:1:2:3'));
  assert.notEqual(ipBucket('2001:db8:1:2::1'), ipBucket('2001:db8:1:3::1'));
  assert.equal(ipBucket('203.0.113.9'), '203.0.113.9');
});

test('B4 fixed: memoryStore is size-capped and fast', async () => {
  const s = memoryStore(() => NOW, 1000);
  const t = Date.now();
  for (let i = 0; i < 20000; i++) await s.put(`k${i}`, '1', { expirationTtl: 3600 });
  assert.ok(Date.now() - t < 1500);
  assert.equal(await s.get('k0'), null, 'oldest evicted');
  assert.equal(await s.get('k19999'), '1');
});

test('C2 fixed: a failed Telegram send does not throttle the next alert of that type', async () => {
  const store = memoryStore(() => NOW);
  assert.equal(await sendAlert({ env: ENV, store, site: 's', type: 't', text: 'x', fetchImpl: async () => { throw new Error('x'); } }), 'failed');
  assert.equal(await sendAlert({ env: ENV, store, site: 's', type: 't', text: 'x', fetchImpl: async () => ({ ok: true }) }), 'sent');
  assert.equal(await sendAlert({ env: ENV, store, site: 's', type: 't', text: 'x', fetchImpl: async () => ({ ok: true }) }), 'throttled');
  assert.equal(await sendAlert({ env: {}, store, site: 's', type: 't', text: 'x' }), 'unconfigured');
});

test('quota alerts read the ACCOUNT-wide used count from Resend: 70% and 90%', async () => {
  for (const [used, type] of [[69, null], [70, 'quota-70'], [89, 'quota-70'], [90, 'quota-90']]) {
    const store = d1(); const f = fakeFetch({ status: 200, used });
    const r = await run({ store, fetch: f, body: { email: `q${used}@company.com` } });
    assert.deepEqual(r.alerts.map((a) => a.type), type ? [type] : [], `used=${used}`);
  }
});

test('site cap: past 40/day no more emails, signups still saved, site-cap alert', async () => {
  const store = d1(); const f = fakeFetch();
  let saved = 0; const types = new Set();
  for (let h = 0; h < 4; h++) for (let i = 0; i < 15; i++) {
    const r = await run({ store, fetch: f, now: NOW + h * 3600000, ip: `10.${h}.${i}.9`, body: { email: `p${h}x${i}@company.com` } });
    if (/saved=true/.test(r.log)) saved++; r.alerts.forEach((a) => types.add(a.type));
  }
  assert.equal(f.resend().length, LIMITS.notifyPerDay); assert.equal(saved, 60); assert.ok(types.has('site-cap'));
});

test('repeat signup: refreshed record, no second email', async () => {
  const store = d1(); const f = fakeFetch();
  await run({ store, fetch: f, body: { email: 'rep@company.com' } });
  const r = await run({ store, fetch: f, ip: '7.7.7.7', body: { email: 'REP+2@company.com' } });
  assert.equal(r.status, 200); assert.equal(f.resend().length, 1);
  assert.equal(JSON.parse(await store.get('signup:DawnBrief:rep@company.com')).count, 2);
});

test('pickEnv passes only the four keys the flow needs', () => {
  assert.deepEqual(Object.keys(pickEnv({ ...ENV, PATH: 'x', STRIPE_SECRET_KEY: 'sk' })).sort(), Object.keys(ENV).sort());
});

test('N2 fixed: store down -> store-error alert still reaches Telegram (memory throttle fallback)', async () => {
  const dead = { durable: true, get: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); }, del: async () => { throw new Error('down'); }, incr: async () => { throw new Error('down'); }, claim: async () => { throw new Error('down'); } };
  const f = fakeFetch();
  const r = await runFlush({ store: dead, fetch: f, body: { email: 'x@company.com' } });
  assert.equal(r.status, 503);
  assert.equal(f.telegram().filter((c) => c.body.text.includes('store-error')).length, 1);
});

test('N5 fixed: missing Resend config releases the claim; IPv4-mapped IPv6 maps to IPv4', async () => {
  const store = d1(); const f = fakeFetch();
  await run({ store, fetch: f, env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_ALERT_CHAT_ID: '1' }, body: { email: 'cfg@company.com' } });
  await run({ store, fetch: f, ip: '4.4.4.4', body: { email: 'cfg@company.com' } });
  assert.equal(f.resend().length, 1, 'address notifies once config is fixed');
  assert.equal(ipBucket('::ffff:198.51.100.7'), '198.51.100.7');
  assert.equal(ipBucket('::ffff:c633:6407'), '198.51.100.7');
});

test('N3/N4: d1StoreFor caches one store per binding; cleanup uses the exp index', async () => {
  const { d1StoreFor, D1_INDEX } = await import('../lib/waitlist-guard.mjs');
  const db = fakeD1();
  assert.equal(d1StoreFor(db), d1StoreFor(db));
  const s = d1StoreFor(db); await s.incr('x', 60);
  const idx = db.raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='waitlist_kv_exp'").get();
  assert.ok(idx && D1_INDEX.includes('waitlist_kv_exp'));
});

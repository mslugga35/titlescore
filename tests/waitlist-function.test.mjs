// The Cloudflare Pages Function is the handler the live site runs (static export + functions/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { onRequestPost } from '../functions/api/waitlist.js';

/** D1-shaped adapter over node:sqlite. */
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  return { prepare: (sql) => {
    const s = db.prepare(sql);
    const st = (a) => ({ first: async () => s.get(...a) ?? null, run: async () => s.run(...a) });
    return { bind: (...a) => st(a), ...st([]) };
  } };
}
const ENV = () => ({ WAITLIST_DB: fakeD1(), RESEND_API_KEY: 'k', WAITLIST_NOTIFY_EMAIL: 'o@company.com' });

async function withFetch(fn) {
  const real = globalThis.fetch; const sent = [];
  globalThis.fetch = async (u, o) => { sent.push({ url: String(u), body: JSON.parse(o.body) }); return new Response('{}'); };
  try { await fn(sent); } finally { globalThis.fetch = real; }
}
async function call(body, env, ip = '198.51.100.1') {
  const pending = [];
  const request = new Request('https://site.test/api/waitlist', { method: 'POST', headers: { 'cf-connecting-ip': ip }, body, duplex: 'half' });
  const res = await onRequestPost({ request, env, waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return res;
}

test('bad input is rejected and never reaches Resend', () => withFetch(async (sent) => {
  const env = ENV();
  const bad = ['{}', 'not json', '{"email":"a@example.com"}', JSON.stringify({ email: 'a@realco.com\r\nBcc: x@y.com' }), JSON.stringify({ email: 'x'.repeat(5000) })];
  for (const [i, b] of bad.entries()) assert.equal((await call(b, env, `198.51.100.${i + 1}`)).status, 400, b.slice(0, 30));
  assert.equal(sent.length, 0);
}));

test('a 20 KB body without Content-Length stops at the cap', () => withFetch(async (sent) => {
  const big = new Response('{"email":"' + 'x'.repeat(20000)).body;
  assert.equal((await call(big, ENV(), '198.51.100.50')).status, 400); assert.equal(sent.length, 0);
}));

test('a signup is saved and emails only the owner once; the 4th request in a minute is limited', () => withFetch(async (sent) => {
  const env = ENV(); const got = [];
  for (let i = 0; i < 4; i++) got.push((await call('{"email":"new@realco.com"}', env)).status);
  assert.deepEqual(got, [200, 200, 200, 429]);
  assert.equal(sent.length, 1); assert.equal(sent[0].body.to, 'o@company.com'); assert.match(sent[0].body.from, /^TitleScore </);
  const row = await env.WAITLIST_DB.prepare('SELECT count(*) AS n FROM waitlist_kv WHERE k = ?1').bind('signup:TitleScore:new@realco.com').first();
  assert.equal(row.n, 1);
}));

test('no D1 binding: 503 and no email', () => withFetch(async (sent) => {
  const { WAITLIST_DB, ...env } = ENV(); void WAITLIST_DB;
  assert.equal((await call('{"email":"new@realco.com"}', env)).status, 503); assert.equal(sent.length, 0);
}));

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEmail, hasInjection, guardSignup, markNotified, memoryStore, LIMITS } from '../lib/waitlist-guard.mjs';

test('rejects the probe patterns seen on 2026-12-01', () => {
  for (const e of ['p1-001@example.com', 'ba7@example.org', 'x@mail.example.com', 'a@b.test', 'a@host.invalid', 'a@x.localhost', 'z@foo.local'])
    assert.equal(checkEmail(e).reason, 'reserved', e);
  for (const e of ['a@b.com%0d%0abcc:x@y.com', 'a@b.com\r\nbcc: x@y.com', 'a@b.com\nSubject: hi', 'a@b.com%0Abcc:x'])
    assert.equal(checkEmail(e).reason, 'injection', e);
  assert.ok(hasInjection({ email: 'ok@site.com', name: 'x\r\nbcc: y@z.com' }), 'injection in another field');
  assert.ok(hasInjection({ email: 'ok@site.com', note: 'bcc: y@z.com' }));
});

test('rejects malformed addresses, accepts real ones', () => {
  for (const e of ['', 'nope', '@x.com', 'a@', 'a@@b.com', 'a@b', 'a b@c.com', 'a@b..com', 'a@-b.com', 'a@b.c0m', '.a@b.com', 'a.@b.com', 'x'.repeat(65) + '@b.com'])
    assert.equal(checkEmail(e).ok, false, e);
  for (const e of ['Matt@Gmail.com', 'first.last+news@company.co.uk', 'o\'brien@x.io', 'a1@sub.domain.org'])
    assert.equal(checkEmail(e).ok, true, e);
  assert.equal(checkEmail('  Me@Site.COM ').email, 'me@site.com');
});

test('dedupe key ignores case, +tags and Gmail dots', () => {
  const k = (e) => checkEmail(e).key;
  assert.equal(k('pro.be+z1@gmail.com'), k('probe+z15@gmail.com'));
  assert.equal(k('PROBE@googlemail.com'), k('probe@gmail.com'));
  assert.notEqual(k('a.b@company.com'), k('ab@company.com'), 'dots only fold for Gmail');
});

const ctx = () => ({ store: memoryStore(), now: Date.parse('2026-12-01T13:00:00Z') });

test('same address again: 200 but no second notification', async () => {
  const { store, now } = ctx();
  const a = await guardSignup({ body: { email: 'real@company.com' }, ip: '1.1.1.1', store, now });
  assert.equal(a.status, 200); assert.equal(a.notify, true);
  await markNotified({ store, key: a.key, now });
  const b = await guardSignup({ body: { email: 'REAL+again@company.com' }, ip: '2.2.2.2', store, now });
  assert.equal(b.status, 200); assert.equal(b.notify, false); assert.equal(b.reason, 'duplicate');
});

test('per-IP limits: 3 per minute, 10 per day', async () => {
  const { store, now } = ctx();
  const send = (i, t) => guardSignup({ body: { email: `u${i}@company.com` }, ip: '9.9.9.9', store, now: t });
  for (let i = 0; i < 3; i++) assert.equal((await send(i, now)).status, 200);
  assert.equal((await send(3, now)).status, 429);
  let ok = 3;
  for (let m = 1; m <= 10; m++) if ((await send(10 + m, now + m * 61000)).status === 200) ok++;
  assert.equal(ok, LIMITS.ipPerDay);
});

test('site notification cap stops a flood from many IPs', async () => {
  const { store, now } = ctx();
  let sent = 0;
  for (let i = 0; i < 40; i++) {
    const v = await guardSignup({ body: { email: `person${i}@company.com` }, ip: `10.0.0.${i}`, store, now });
    assert.equal(v.status, 200);
    if (v.notify) { sent++; await markNotified({ store, key: v.key, now }); }
  }
  assert.equal(sent, LIMITS.notifyPerHour);
});

test('bad bodies are 400, never a throw', async () => {
  const { store, now } = ctx();
  for (const body of [null, 'x', [], { email: 5 }, { email: 'a@example.com' }, { email: 'ok@site.com', x: 'a\nb' }])
    assert.equal((await guardSignup({ body, ip: `ip-${JSON.stringify(body)}`, store, now })).status, 400, JSON.stringify(body));
});

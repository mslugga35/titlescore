import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../functions/api/waitlist.js", import.meta.url), "utf8");
const { onRequestPost } = await import(
  "data:text/javascript;base64," + Buffer.from(src).toString("base64")
);

const realFetch = globalThis.fetch;
const realLog = console.log;
const realErr = console.error;
let logs;
let ipCounter = 0;
let fetchCalls;

beforeEach(() => {
  logs = [];
  fetchCalls = 0;
  console.log = (...a) => logs.push(a.map(String).join(" "));
  console.error = (...a) => logs.push(a.map(String).join(" "));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.error = realErr;
});

const ENV = { RESEND_API_KEY: "k", WAITLIST_NOTIFY_EMAIL: "owner@example.com" };

function call(body, env = ENV, raw = false) {
  const ip = `10.0.0.${++ipCounter}`;
  const request = new Request("https://x.test/api/waitlist", {
    method: "POST",
    headers: { "cf-connecting-ip": ip },
    body: raw ? body : JSON.stringify(body),
  });
  return onRequestPost({ request, env });
}

function fakeFetch(impl) {
  globalThis.fetch = async (...a) => {
    fetchCalls++;
    return impl(...a);
  };
}

const EMAIL = "visitor@example.com";

test("success", async () => {
  fakeFetch(() => ({ ok: true, status: 200 }));
  const res = await call({ email: EMAIL });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).message, "You're on the list!");
  assert.equal(fetchCalls, 1);
});

test("Resend error status gives 503", async () => {
  fakeFetch(() => ({ ok: false, status: 500 }));
  const res = await call({ email: EMAIL });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Could not save your signup. Please try again." });
});

test("fetch throwing gives 503", async () => {
  fakeFetch(() => {
    throw new Error("network " + EMAIL);
  });
  const res = await call({ email: EMAIL });
  assert.equal(res.status, 503);
});

test("missing settings gives 503", async () => {
  fakeFetch(() => ({ ok: true, status: 200 }));
  for (const env of [{}, { RESEND_API_KEY: "k" }, { WAITLIST_NOTIFY_EMAIL: "a@b.co" }]) {
    const res = await call({ email: EMAIL }, env);
    assert.equal(res.status, 503);
  }
  assert.equal(fetchCalls, 0);
});

test("bad JSON gives 400", async () => {
  const res = await call("{nope", ENV, true);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Valid email required" });
});

test("null body gives 400", async () => {
  const res = await call("null", ENV, true);
  assert.equal(res.status, 400);
});

test("too long address gives 400", async () => {
  fakeFetch(() => ({ ok: true, status: 200 }));
  const long = "a".repeat(250) + "@example.com";
  const res = await call({ email: long });
  assert.equal(res.status, 400);
  assert.equal(fetchCalls, 0);
});

test("logs never contain the email address", async () => {
  fakeFetch(() => ({ ok: true, status: 200 }));
  await call({ email: EMAIL });
  fakeFetch(() => ({ ok: false, status: 502 }));
  await call({ email: EMAIL });
  fakeFetch(() => {
    throw new Error("boom " + EMAIL);
  });
  await call({ email: EMAIL });
  await call({ email: EMAIL }, {});
  assert.ok(logs.length > 0);
  for (const l of logs) assert.ok(!l.includes(EMAIL), l);
});

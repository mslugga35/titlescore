import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { onRequestPost } from "../functions/api/score.js";

const realFetch = globalThis.fetch;
const realConsoleError = console.error;
let fetchCalls;
let ipCounter = 0;

beforeEach(() => {
  fetchCalls = [];
  console.error = () => {};
  globalThis.fetch = async () => {
    throw new Error("unexpected network call");
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
});

// Each test uses its own fake IP so the module-level rate limiter never interferes.
function call(body, { env = { ANTHROPIC_API_KEY: "fake-test-key" }, ip, raw } = {}) {
  const address = ip ?? `192.0.2.${++ipCounter}`;
  const request = new Request("https://example.test/api/score", {
    method: "POST",
    headers: { "cf-connecting-ip": address, "content-type": "application/json" },
    body: raw !== undefined ? raw : JSON.stringify(body),
  });
  return onRequestPost({ request, env });
}

function stubFetch(responder) {
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return responder(url, init);
  };
}

const goodScore = { total_score: 72, grade: "B" };
function okResponse(text = JSON.stringify(goodScore)) {
  return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 });
}

test("valid title returns the parsed score", async () => {
  stubFetch(() => okResponse());
  const res = await call({ title: "  How I Did It  ", niche: "tech" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { score: goodScore });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(fetchCalls[0].init.headers["x-api-key"], "fake-test-key");
  const sent = JSON.parse(fetchCalls[0].init.body);
  assert.match(sent.messages[0].content[0].text, /Title: "How I Did It"/);
  assert.match(sent.messages[0].content[0].text, /Niche: tech/);
});

test("score JSON wrapped in other text is still extracted", async () => {
  stubFetch(() => okResponse(`Here you go: ${JSON.stringify(goodScore)} done`));
  const res = await call({ title: "Wrapped" });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).score, goodScore);
});

test("unparseable model output returns 500 parse error", async () => {
  stubFetch(() => okResponse("no json here"));
  const res = await call({ title: "Bad output" });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "Failed to parse score");
});

for (const [label, body] of [
  ["missing title", {}],
  ["empty title", { title: "" }],
  ["whitespace title", { title: "   " }],
  ["number title", { title: 123 }],
  ["object title", { title: { a: 1 } }],
]) {
  test(`${label} returns 400`, async () => {
    const res = await call(body);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "Title is required");
    assert.equal(fetchCalls.length, 0);
  });
}

test("title over 200 characters returns 400, exactly 200 is accepted", async () => {
  const res = await call({ title: "a".repeat(201) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Title must be under 200/);
  assert.equal(fetchCalls.length, 0);

  stubFetch(() => okResponse());
  const ok = await call({ title: "a".repeat(200) });
  assert.equal(ok.status, 200);
});

test("niche over 100 characters returns 400, exactly 100 is accepted", async () => {
  const res = await call({ title: "Fine", niche: "n".repeat(101) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Niche must be under 100/);
  assert.equal(fetchCalls.length, 0);

  stubFetch(() => okResponse());
  const ok = await call({ title: "Fine", niche: "n".repeat(100) });
  assert.equal(ok.status, 200);
});

test("non-text niche returns 400", async () => {
  const res = await call({ title: "Fine", niche: 42 });
  assert.equal(res.status, 400);
});

// Was "returns 500 / Failed to generate score" before tjzcqd. That patch deliberately
// changes malformed JSON to a clear 400, so this expectation moved with it.
test("invalid JSON body returns 400", async () => {
  const res = await call(undefined, { raw: "{not json" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "Invalid request body");
  assert.equal(fetchCalls.length, 0);
});

test("missing API key returns 503 and makes no request", async () => {
  const res = await call({ title: "Fine" }, { env: {} });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "API not configured");
  assert.equal(fetchCalls.length, 0);
});

test("upstream error returns 500 with status and type only", async () => {
  stubFetch(() =>
    new Response(
      JSON.stringify({ error: { type: "invalid_request_error", message: "secret detail" } }),
      { status: 400 },
    ),
  );
  const res = await call({ title: "Fine" });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error, "Failed to generate score");
  assert.equal(body.upstream_status, 400);
  assert.equal(body.upstream_type, "invalid_request_error");
  assert.ok(!JSON.stringify(body).includes("secret detail"));
});

test("upstream non-JSON error body still returns 500", async () => {
  stubFetch(() => new Response("oops", { status: 502 }));
  const res = await call({ title: "Fine" });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.upstream_status, 502);
  assert.equal(body.upstream_type, "");
});

test("depleted credit balance returns 503 offline message", async () => {
  stubFetch(() =>
    new Response(
      JSON.stringify({ error: { type: "invalid_request_error", message: "Your credit balance is too low to access the API" } }),
      { status: 400 },
    ),
  );
  const res = await call({ title: "Fine" });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.reason, "upstream_account_credit");
  assert.match(body.error, /offline/);
});

test("network failure returns 500", async () => {
  stubFetch(() => {
    throw new TypeError("fetch failed");
  });
  const res = await call({ title: "Fine" });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "Failed to generate score");
});

test("rate limit allows 10 requests per IP then returns 429", async () => {
  stubFetch(() => okResponse());
  const ip = "198.51.100.77";
  for (let i = 0; i < 10; i++) {
    const res = await call({ title: "Fine" }, { ip });
    assert.equal(res.status, 200, `request ${i + 1}`);
  }
  const limited = await call({ title: "Fine" }, { ip });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Rate limit/);
  assert.equal(fetchCalls.length, 10);

  // A different IP is unaffected.
  const other = await call({ title: "Fine" }, { ip: "198.51.100.78" });
  assert.equal(other.status, 200);
});

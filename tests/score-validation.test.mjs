import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../functions/api/score.js", import.meta.url), "utf8");
const { onRequestPost } = await import(
  "data:text/javascript;base64," + Buffer.from(src).toString("base64")
);

let n = 0;
function call(rawBody) {
  n++;
  const request = new Request("http://localhost/api/score", {
    method: "POST",
    headers: { "cf-connecting-ip": `10.0.0.${n}` },
    body: rawBody,
  });
  return onRequestPost({ request, env: { ANTHROPIC_API_KEY: "test-key" } });
}

function withFakeFetch(fn) {
  return async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return Response.json({
        content: [{ type: "text", text: JSON.stringify({ total_score: 70 }) }],
      });
    };
    try {
      await fn(calls);
    } finally {
      globalThis.fetch = original;
    }
  };
}

for (const [name, body] of [
  ["not JSON", "{oops"],
  ["null", "null"],
  ["number", "42"],
  ["list", "[1,2]"],
]) {
  test(`invalid body (${name}) gets 400`, withFakeFetch(async (calls) => {
    const res = await call(body);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "Invalid request body" });
    assert.equal(calls.length, 0);
  }));
}

test("unsupported thumbnail type gets 400", withFakeFetch(async (calls) => {
  const res = await call(JSON.stringify({
    title: "Hello", thumbnail_base64: "AAAA", thumbnail_media_type: "image/bmp",
  }));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Unsupported thumbnail type" });
  assert.equal(calls.length, 0);
}));

test("valid request without thumbnail", withFakeFetch(async (calls) => {
  const res = await call(JSON.stringify({ title: "Hello" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { score: { total_score: 70 } });
  assert.equal(calls.length, 1);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.messages[0].content.length, 1);
}));

test("valid request with thumbnail and allowed type", withFakeFetch(async (calls) => {
  const res = await call(JSON.stringify({
    title: "Hello", thumbnail_base64: "AAAA", thumbnail_media_type: "image/jpeg",
  }));
  assert.equal(res.status, 200);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.messages[0].content[0].source.media_type, "image/jpeg");
}));

test("thumbnail with missing type defaults to image/png", withFakeFetch(async (calls) => {
  const res = await call(JSON.stringify({ title: "Hello", thumbnail_base64: "AAAA" }));
  assert.equal(res.status, 200);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.messages[0].content[0].source.media_type, "image/png");
}));

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const MAX = 5 * 1024 * 1024;

const source = readFileSync(new URL("../functions/api/score.js", import.meta.url), "utf8");
const { onRequestPost } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);

let n = 0;
function call(bytes) {
  n++;
  const body = {
    title: "Test title",
    thumbnail_base64: Buffer.alloc(bytes, 1).toString("base64"),
    thumbnail_media_type: "image/png",
  };
  const request = new Request("https://example.test/api/score", {
    method: "POST",
    headers: { "cf-connecting-ip": `10.0.0.${n}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return onRequestPost({ request, env: { ANTHROPIC_API_KEY: "test-key" } });
}

const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = async () => {
  fetchCalls++;
  return new Response(
    JSON.stringify({ content: [{ type: "text", text: '{"total_score": 50}' }] }),
    { status: 200 },
  );
};

test.after(() => {
  globalThis.fetch = realFetch;
});

test("file of exactly the limit passes", async () => {
  const before = fetchCalls;
  const res = await call(MAX);
  assert.equal(res.status, 200);
  assert.equal(fetchCalls, before + 1);
});

test("one byte over the limit is refused with 400", async () => {
  const before = fetchCalls;
  const res = await call(MAX + 1);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "Thumbnail too large (max 5 MB)");
  assert.equal(fetchCalls, before);
});

test("a 4 MB file passes", async () => {
  const res = await call(4 * 1024 * 1024);
  assert.equal(res.status, 200);
});

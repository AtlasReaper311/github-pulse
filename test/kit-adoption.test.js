import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";

// Pins the responses this Worker must keep producing from the shared
// worker-meta-kit modules. They held before the Worker moved onto the kit.

const call = (path, init, env = {}) =>
  worker.fetch(new Request(`https://api.atlas-systems.uk${path}`, init), env, { waitUntil() {} });

test("/pulse/_meta response is unchanged", async () => {
  const res = await call("/pulse/_meta");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal((await res.json()).name, "github-pulse");
});

test("purge keeps its 401 body and accepts only a Bearer token", async () => {
  let deleted = 0;
  const env = { PULSE_PURGE_TOKEN: "tok", PULSE_CACHE: { delete: async () => void deleted++ } };
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: "tok" }, { authorization: "Basic tok" }]) {
    const res = await call("/pulse/purge", { method: "POST", headers }, env);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized" });
  }
  assert.equal(deleted, 0);
  const unset = await call("/pulse/purge", { method: "POST", headers: { authorization: "Bearer " } }, { PULSE_CACHE: env.PULSE_CACHE });
  assert.equal(unset.status, 401);
  const ok = await call("/pulse/purge", { method: "POST", headers: { authorization: "Bearer tok" } }, env);
  assert.equal(ok.status, 200);
  assert.equal(deleted, 3);
});

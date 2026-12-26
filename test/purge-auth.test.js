import assert from "node:assert/strict";
import test from "node:test";

import publicBoundary from "../src/public-boundary.js";
import staleBoundary from "../src/stale-public-boundary.js";

function trackedKv(keys) {
  const values = new Map(keys.map((k) => [k, "cached"]));
  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
}

const ctx = { waitUntil() {} };

for (const [name, worker, keys] of [
  ["public-boundary", publicBoundary, ["pulse:v2:all", "pulse:v2:heatmap", "pulse:v1:all", "pulse:v1:heatmap"]],
  ["stale-public-boundary", staleBoundary, ["pulse:swr:v1:all", "pulse:swr:v1:heatmap", "pulse:v1:all", "pulse:v1:heatmap"]],
]) {
  const purge = (headers = {}) =>
    new Request("https://api.atlas-systems.uk/pulse/purge", { method: "POST", headers });

  test(`${name}: purge without a token leaves the cache alone`, async () => {
    const kv = trackedKv(keys);
    const env = { PULSE_CACHE: kv, PULSE_PURGE_TOKEN: "secret-token" };
    const res = await worker.fetch(purge(), env, ctx);
    assert.equal(res.status, 401);
    assert.equal(kv.values.size, keys.length);
  });

  test(`${name}: purge with a wrong token leaves the cache alone`, async () => {
    const kv = trackedKv(keys);
    const env = { PULSE_CACHE: kv, PULSE_PURGE_TOKEN: "secret-token" };
    const res = await worker.fetch(purge({ authorization: "Bearer nope" }), env, ctx);
    assert.equal(res.status, 401);
    assert.equal(kv.values.size, keys.length);
  });

  test(`${name}: purge with the right token clears the cache`, async () => {
    const kv = trackedKv(keys);
    const env = { PULSE_CACHE: kv, PULSE_PURGE_TOKEN: "secret-token" };
    const res = await worker.fetch(purge({ authorization: "Bearer secret-token" }), env, ctx);
    assert.equal(res.status, 200);
    assert.equal(kv.values.size, 0);
  });
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { call, shapes } from "./helpers.ts";
import { setupS8 } from "./s8-helpers.ts";

// Device files: the agent stores a file (Earshot's offline trip map); a device with pack access
// downloads it, with ETag and Range. Literals here, not the constants under test.
const MAX = 64 * 1024 * 1024;
const put = (url: string, h: Record<string, string>, name: string, body: Uint8Array, method = "PUT") =>
  fetch(`${url}/api/v1/files/${name}`, { method, headers: { ...h, "Content-Type": "application/octet-stream" }, body: method === "PUT" ? body : undefined });

test("files: agent PUT -> device GET returns the same bytes, ETag = sha256, 304 on the same tag, 206 on a range", async (t) => {
  const app = await setupS8(t);
  const d = app.dev({ pack: true });
  const h = app.agent(["pack"]);
  const bytes = new Uint8Array(300_000).map((_, i) => (i * 7) % 251);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const p = await put(app.url, h, "trip-13.pmtiles", bytes);
  assert.equal(p.status, 200);
  assert.deepEqual(await p.json(), { ok: true, name: "trip-13.pmtiles", bytes: 300_000, sha256: sha });
  for (const shape of await shapes(t, app)) {
    const r = await fetch(shape.leaf("files/trip-13.pmtiles"), { headers: d.auth });
    assert.equal(r.status, 200, shape.name);
    const got = new Uint8Array(await r.arrayBuffer());
    assert.equal(createHash("sha256").update(got).digest("hex"), sha, "same bytes");
    assert.equal(r.headers.get("etag"), `"${sha}"`);
    assert.equal(r.headers.get("accept-ranges"), "bytes");
    const same = await call(shape.leaf("files/trip-13.pmtiles"), { headers: { ...d.auth, "If-None-Match": `"${sha}"` } });
    assert.equal(same.status, 304);
    const part = await fetch(shape.leaf("files/trip-13.pmtiles"), { headers: { ...d.auth, Range: "bytes=1000-1999" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 1000-1999/300000");
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(1000, 2000));
    const tail = await fetch(shape.leaf("files/trip-13.pmtiles"), { headers: { ...d.auth, Range: "bytes=299990-" } });
    assert.equal(tail.status, 206);
    assert.equal((await tail.arrayBuffer()).byteLength, 10);
    const past = await call(shape.leaf("files/trip-13.pmtiles"), { headers: { ...d.auth, Range: "bytes=300000-" } });
    assert.equal(past.status, 416);
    const stale = await fetch(shape.leaf("files/trip-13.pmtiles"), { headers: { ...d.auth, Range: "bytes=0-9", "If-Range": '"old"' } });
    assert.equal(stale.status, 200, "If-Range with an old tag: the whole new file");
    await stale.arrayBuffer();
  }
});

test("files: no pack access is 403 before the lookup; no token 401; unknown 404; DELETE removes", async (t) => {
  const app = await setupS8(t);
  const without = app.dev({ pack: false });
  const d = app.dev({ pack: true });
  const h = app.agent(["pack"]);
  assert.equal((await put(app.url, h, "a.pmtiles", new Uint8Array([1, 2, 3]))).status, 200);
  for (const shape of await shapes(t, app)) {
    const no = await call(shape.leaf("files/a.pmtiles"), { headers: without.auth });
    const noMissing = await call(shape.leaf("files/zzz.pmtiles"), { headers: without.auth });
    assert.equal(no.status, 403);
    assert.equal(no.text, noMissing.text, "does not tell whether the file exists");
    assert.equal((await call(shape.leaf("files/a.pmtiles"))).status, 401);
    assert.equal((await call(shape.leaf("files/zzz.pmtiles"), { headers: d.auth })).status, 404);
    assert.equal((await call(shape.leaf("files/..%2Fuplink.db"), { headers: d.auth })).status, 404, "no path escape");
  }
  assert.equal((await put(app.url, h, "a.pmtiles", new Uint8Array(), "DELETE")).status, 200);
  assert.equal((await put(app.url, h, "a.pmtiles", new Uint8Array(), "DELETE")).status, 404);
  assert.equal((await call(`${app.url}/files/a.pmtiles`, { headers: d.auth })).status, 404);
});

test("files: agent checks: scope pack, bad names 400, over the limit 413 and nothing stored", async (t) => {
  const app = await setupS8(t);
  const d = app.dev({ pack: true });
  const noScope = app.agent(["inbox"]);
  const h = app.agent(["pack"]);
  assert.equal((await put(app.url, noScope, "a.pmtiles", new Uint8Array([1]))).status, 403);
  for (const bad of [".hidden", "UPPER.pmtiles", "a%2Fb", "x".repeat(65)]) {
    assert.equal((await put(app.url, h, bad, new Uint8Array([1]))).status, 400, bad);
  }
  const big = await fetch(`${app.url}/api/v1/files/big.pmtiles`, { method: "PUT", headers: { ...h, "Content-Length": String(MAX + 1) }, body: new Uint8Array(MAX + 1) });
  assert.equal(big.status, 413);
  assert.equal((await call(`${app.url}/files/big.pmtiles`, { headers: d.auth })).status, 404);
  const ok = await put(app.url, h, "edge.pmtiles", new Uint8Array(MAX));
  assert.equal(ok.status, 200, "exactly the limit is fine");
});

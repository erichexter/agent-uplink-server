import assert from "node:assert/strict";
import { test } from "node:test";
import { call, device, insertAlert, shapes, startApp, type Running } from "./helpers.ts";

// Spec 3.5: every 2xx answer to an app route carries X-Uplink-Pending: approvals=<n>; questions=<n>; rev=<n>.

const hint = (h: Headers) => h.get("x-uplink-pending");
const rev = (app: Running) => (app.store.db.prepare("SELECT rev FROM meta").get() as { rev: number }).rev;

test("pending hint on every 2xx app answer, in both shapes; not on 401 or on /health", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  let checked = 0;
  for (const shape of await shapes(t, app)) {
    const calls: [string, string, string | undefined, Record<string, string>][] = [
      ["POST", shape.send, "[]", {}],
      ["GET", shape.leaf("tracker/config"), undefined, {}],
      ["GET", shape.leaf("alerts"), undefined, {}],
      ["POST", shape.leaf("upload"), "x", { "X-Upload-Name": "a.txt" }],
      ["POST", shape.leaf("tracker/device"), JSON.stringify({ token: "a".repeat(64), environment: "production", bundle: "b" }), {}],
    ];
    for (const [method, url, body, h] of calls) {
      const r = await call(url, { method, headers: { ...d.auth, ...h }, body });
      assert.equal(r.status, 200, url);
      assert.match(hint(r.headers) ?? "", /^approvals=0; questions=\d+; rev=\d+; asks=\d+$/, `${shape.name} ${method} ${url}`);
      checked++;
    }
  }
  assert.equal(checked, 10);
  const bad = await call(app.url + "/alerts", { headers: { Authorization: "Bearer upd_not-a-real-token" } });
  assert.equal(bad.status, 401);
  assert.equal(hint(bad.headers), null);
  const h = await call(app.url + "/health");
  assert.equal(hint(h.headers), null, "health is not an app route");
  const four = await call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ id: "nope", choice: "x", at: 1 }) });
  assert.equal(four.status, 404);
  assert.equal(hint(four.headers), null, "only 2xx answers carry it");
});

test("questions = open, unexpired, unanswered question alerts; rev goes up on a new answer (R7 and legacy)", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const now = Date.now();
  insertAlert(app.store, { id: "al_open1" });
  insertAlert(app.store, { id: "al_open2", expires_at: new Date(now + 3_600_000).toISOString() });
  insertAlert(app.store, { id: "al_exp", expires_at: new Date(now - 1000).toISOString() });
  insertAlert(app.store, { id: "al_note", kind: "notify", choices: null });
  const get = async () => hint((await call(app.url + "/alerts", { headers: d.auth })).headers);
  const r0 = rev(app);
  assert.equal(await get(), `approvals=0; questions=2; rev=${r0}; asks=0`);
  // R7 answer: one fewer question, rev + 1. The same answer again: no change.
  const ans = JSON.stringify({ id: "al_open1", choice: "Yes", at: 1 });
  const r = await call(app.url + "/answers", { method: "POST", headers: d.auth, body: ans });
  assert.equal(hint(r.headers), `approvals=0; questions=1; rev=${r0 + 1}; asks=0`, "the answer's own response shows the new state");
  await call(app.url + "/answers", { method: "POST", headers: d.auth, body: ans });
  assert.equal(await get(), `approvals=0; questions=1; rev=${r0 + 1}; asks=0`, "dedupe: rev unchanged");
  // Legacy answer through the context.
  await call(app.url + "/location", {
    method: "POST", headers: d.auth,
    body: JSON.stringify({ _type: "location", tid: "au", lat: 1, lon: 1, context: { v: 1, answer: { id: "al_open2", choice: "No", at: 2 } } }),
  });
  assert.equal(await get(), `approvals=0; questions=0; rev=${r0 + 2}; asks=0`);
});

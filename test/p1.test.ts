import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_ROUTES } from "../src/app-routes.ts";
import { call, device, shapes, startApp } from "./helpers.ts";

// Spec 3.3, rule P1: every app route with path P (except POST /location) answers at P and at /location + P.
// POST /location answers at /location and /. GET / = GET /health. Both URL shapes.

const GOOD: Record<string, { method: string; body?: string; headers?: Record<string, string>; expect?: [number, unknown] }> = {
  "/tracker/config": { method: "GET" },
  "/tracker/device": {
    method: "POST",
    body: JSON.stringify({ token: "ab".repeat(32), environment: "production", bundle: "com.example.uplink", device: "au", platform: "ios" }),
  },
  "/alerts": { method: "GET" },
  "/upload": { method: "POST", body: "hello", headers: { "X-Upload-Name": "a.txt" } },
  "/answers": { method: "POST", body: JSON.stringify({ id: "nope", choice: "Yes", at: 1 }), expect: [404, { error: "unknown alert" }] },
  // S6a. A route's own answer (not a router 404) shows that it ran.
  "/approvals": { method: "GET" },
  "/audit": { method: "GET" },
  "/device/keys": { method: "POST", body: "{}", expect: [403, { error: "bad pair code" }] },
  "/audit/checkpoint": { method: "POST", body: "{}", expect: [400, { error: "bad json" }] },
  // S8 (3.12).
  "/asks": { method: "GET" },
  "/context-pack": { method: "GET", expect: [403, { error: "no pack access" }] },
  "/diagnostics": { method: "POST", body: "log line", headers: { "Content-Type": "text/plain" } },
};

test("P1: every app route answers at P and at /location + P, in both URL shapes", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const paths = Object.keys(APP_ROUTES);
  assert.deepEqual(paths.sort(), Object.keys(GOOD).sort(), "completeness: every app route has a case");
  let checked = 0;
  for (const shape of await shapes(t, app)) {
    for (const p of paths) {
      const g = GOOD[p] as (typeof GOOD)[string];
      for (const url of [shape.base + p, shape.base + "/location" + p]) {
        const r = await call(url, { method: g.method, body: g.body, headers: { ...d.auth, ...(g.headers ?? {}) } });
        // /answers with an unknown id is 404 {"error":"unknown alert"}: the route ran. Any other 404 is a miss.
        if (g.expect) assert.deepEqual([r.status, r.body], g.expect, `${shape.name} ${url}`);
        else assert.equal(r.status, 200, `${shape.name} ${g.method} ${url}: ${r.text}`);
        checked++;
      }
    }
    // The routes with a path parameter, and R13 (no token), at P and /location + P.
    for (const pre of ["", "/location"]) {
      const one = await call(`${shape.base}${pre}/approvals/ap_00000000000000000000`, { headers: d.auth });
      assert.deepEqual([one.status, one.body], [404, { error: "unknown approval" }], `${shape.name} ${pre} R9`);
      const dec = await call(`${shape.base}${pre}/approvals/ap_00000000000000000000/decision`, { method: "POST", headers: d.auth, body: "[]" });
      assert.deepEqual([dec.status, dec.body], [400, { error: "bad json" }], `${shape.name} ${pre} R10`);
      const pair = await call(`${shape.base}${pre}/pair`, { method: "POST", body: "[]" });
      assert.deepEqual([pair.status, pair.body], [400, { error: "bad json" }], `${shape.name} ${pre} R13`);
      const cancel = await call(`${shape.base}${pre}/asks/ask_00000000000000000000/cancel`, { method: "POST", headers: d.auth });
      assert.deepEqual([cancel.status, cancel.body], [404, { error: "unknown ask" }], `${shape.name} ${pre} R18`);
      const ask = await call(`${shape.base}${pre}/asks`, { method: "POST", headers: d.auth, body: "[]" });
      assert.deepEqual([ask.status, ask.body], [400, { error: "bad json" }], `${shape.name} ${pre} R16`);
      checked += 5;
    }
  }
  assert.equal(checked, 2 * 12 * 2 + 2 * 2 * 5);
});

test("P1: POST /location and POST /; GET / is health; /location/mcp and /location/location are 404", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const shape of await shapes(t, app)) {
    for (const p of ["/location", "/"]) {
      const r = await call(shape.base + p, { method: "POST", body: "[]", headers: d.auth });
      assert.deepEqual([r.status, r.body], [200, []], `${shape.name} POST ${p}`);
    }
    const h = await call(shape.base + "/");
    assert.equal((h.body as { status: string }).status, "ok", `${shape.name} GET /`);
    for (const [m, p] of [["POST", "/location/mcp"], ["GET", "/location/mcp"], ["POST", "/location/location"], ["GET", "/location/health"], ["GET", "/location/api/v1/status"]]) {
      const r = await call(shape.base + p, { method: m, headers: d.auth, body: m === "POST" ? "{}" : undefined });
      assert.equal(r.status, 404, `${shape.name} ${m} ${p}`);
    }
  }
});

test("P1: a known path with another method is 405 (the app keeps the event)", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const [m, p] of [["POST", "/alerts"], ["GET", "/upload"], ["GET", "/location"], ["GET", "/location/answers"], ["PUT", "/tracker/config"]]) {
    const r = await call(app.url + p, { method: m, headers: d.auth, body: m === "GET" ? undefined : "{}" });
    assert.deepEqual([r.status, r.body], [405, { error: "method not allowed" }], `${m} ${p}`);
  }
});

test("app routes need a device token: none, bad and agent tokens are 401; pending_cosign is 403", async (t) => {
  const app = await startApp(t);
  const agent = app.store.addAgent("bot", ["status"], false, 90);
  const pending = app.store.addDevice("New iPad", "ip", "pending_cosign");
  const routes: [string, string][] = [["POST", "/location"], ["POST", "/"], ...Object.entries(GOOD).map(([p, g]) => [g.method, p] as [string, string])];
  assert.equal(routes.length, 14);
  for (const [m, p] of routes) {
    const bad: Record<string, string>[] = [{}, { Authorization: "Bearer upd_not-a-real-token" }, { Authorization: `Bearer ${agent}` }];
    for (const h of bad) {
      const r = await call(app.url + p, { method: m, headers: h, body: m === "POST" ? "{}" : undefined });
      assert.deepEqual([r.status, r.body], [401, { error: "unauthorized" }], `${m} ${p}`);
    }
    const r = await call(app.url + p, { method: m, headers: { Authorization: `Bearer ${pending.token}` }, body: m === "POST" ? "{}" : undefined });
    // 3.2: a pending_cosign device may call only GET /approvals (to see its own co-sign request).
    if (m === "GET" && p === "/approvals") assert.equal(r.status, 200);
    else assert.deepEqual([r.status, r.body], [403, { error: "device waits for approval on your other device" }], `${m} ${p}`);
  }
});

test("app answers carry Content-Type json utf-8 and Cache-Control no-store", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const p of ["/alerts", "/tracker/config"]) {
    const r = await call(app.url + p, { headers: d.auth });
    assert.equal(r.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
});

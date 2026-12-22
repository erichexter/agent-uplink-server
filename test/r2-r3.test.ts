import assert from "node:assert/strict";
import { test } from "node:test";
import { call, device, shapes, startApp, tempDir, testEnv, type Running } from "./helpers.ts";

// Spec 3.4 R2 (GET /tracker/config) and R3 (POST /tracker/device).

test("R2: regions from places, beacons, intervals; both shapes", async (t) => {
  const yaml = `version: 1
places:
  - {id: home, name: Home, lat: 45.1234, lon: -122.1234, radius: 250, home: true}
  - {id: shop, name: Shop, lat: 45.2, lon: -122.2, radius: 150}
beacons:
  - {id: trailer, name: Trailer, uuid: E2C56DB5-DFFB-48D2-B060-D0F5A71096E0, major: 1, minor: 2}
intervals: {snapshot_s: 1800, keepalive_s: 900}
`;
  const app = await startApp(t, testEnv(tempDir(t), {}, yaml));
  const d = device(app);
  const want = {
    v: 1,
    regions: [
      { id: "home", name: "Home", lat: 45.1234, lon: -122.1234, radius: 250 },
      { id: "shop", name: "Shop", lat: 45.2, lon: -122.2, radius: 150 },
    ],
    beacons: [{ id: "trailer", name: "Trailer", uuid: "E2C56DB5-DFFB-48D2-B060-D0F5A71096E0", major: 1, minor: 2 }],
    intervals: { snapshot_s: 1800, keepalive_s: 900 },
    push: "relay-ready",
  };
  for (const shape of await shapes(t, app)) {
    const r = await call(shape.leaf("tracker/config"), { headers: d.auth });
    assert.deepEqual([r.status, r.body], [200, want], shape.name);
  }
});

test("R2: no intervals key when none is set; a learned home point comes first when no place is home", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  let r = await call(app.url + "/tracker/config", { headers: d.auth });
  assert.deepEqual(r.body, { v: 1, regions: [], beacons: [], push: "relay-ready" });
  app.store.db.prepare("UPDATE meta SET home_lat = 45.5, home_lon = -122.5").run();
  r = await call(app.url + "/tracker/config", { headers: d.auth });
  assert.deepEqual(r.body, { v: 1, regions: [{ id: "home", name: "Home", lat: 45.5, lon: -122.5, radius: 250 }], beacons: [], push: "relay-ready" });
});

const BODY = { token: "ab".repeat(32), environment: "production", bundle: "com.example.uplink", device: "au", platform: "ios" };

function pushRows(app: Running) {
  return app.store.db.prepare("SELECT token, device_id, active, inactive_reason FROM push_devices ORDER BY registered_at, token").all() as {
    token: string; device_id: string; active: number; inactive_reason: string | null;
  }[];
}

test("R3: stores the push token for the auth token's device; 200 {ok:true}; both shapes", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const shape of await shapes(t, app)) {
    const r = await call(shape.leaf("tracker/device"), { method: "POST", headers: d.auth, body: JSON.stringify(BODY) });
    assert.deepEqual([r.status, r.body], [200, { ok: true }], shape.name);
  }
  assert.deepEqual(pushRows(app).map((x) => [x.token, x.device_id, x.active]), [[BODY.token, d.id, 1]]);
});

test("R3: the exact 400 texts, in order", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const cases: [string, string][] = [
    ["{", "bad json"],
    ["[]", "body is not an object"],
    ["42", "body is not an object"],
    [JSON.stringify({ ...BODY, token: "xyz" }), "bad token"],
    [JSON.stringify({ ...BODY, token: "a".repeat(63) }), "bad token"],
    [JSON.stringify({ ...BODY, token: "a".repeat(201) }), "bad token"],
    [JSON.stringify({ ...BODY, token: `${"a".repeat(63)}g` }), "bad token"],
    [JSON.stringify({ ...BODY, token: undefined }), "bad token"],
    [JSON.stringify({ ...BODY, environment: "staging" }), "bad environment"],
    [JSON.stringify({ ...BODY, environment: undefined }), "bad environment"],
    [JSON.stringify({ ...BODY, bundle: "" }), "bad bundle"],
    [JSON.stringify({ ...BODY, bundle: "b".repeat(129) }), "bad bundle"],
    [JSON.stringify({ ...BODY, bundle: 7 }), "bad bundle"],
    [JSON.stringify({ ...BODY, device: 7 }), "bad device"],
    [JSON.stringify({ ...BODY, device: "d".repeat(65) }), "bad device"],
    [JSON.stringify({ ...BODY, platform: 7 }), "bad platform"],
    [JSON.stringify({ ...BODY, platform: "p".repeat(17) }), "bad platform"],
    // Order: with several bad fields, the first check in the list wins.
    [JSON.stringify({ token: "x", environment: "x", bundle: "", device: 7, platform: 7 }), "bad token"],
    [JSON.stringify({ ...BODY, environment: "x", bundle: "", device: 7, platform: 7 }), "bad environment"],
    [JSON.stringify({ ...BODY, bundle: "", device: 7, platform: 7 }), "bad bundle"],
    [JSON.stringify({ ...BODY, device: 7, platform: 7 }), "bad device"],
  ];
  for (const [body, error] of cases) {
    const r = await call(app.url + "/tracker/device", { method: "POST", headers: d.auth, body });
    assert.deepEqual([r.status, r.body], [400, { error }], body);
  }
  assert.equal(pushRows(app).length, 0);
});

test("R3 supersede: two devices with one tid both stay active (review MA1)", async (t) => {
  const app = await startApp(t);
  const a = device(app, "iPhone", "au");
  const b = device(app, "iPad", "au");
  const ta = { ...BODY, token: "aa".repeat(32) };
  const tb = { ...BODY, token: "bb".repeat(32) };
  assert.equal((await call(app.url + "/tracker/device", { method: "POST", headers: a.auth, body: JSON.stringify(ta) })).status, 200);
  assert.equal((await call(app.url + "/tracker/device", { method: "POST", headers: b.auth, body: JSON.stringify(tb) })).status, 200);
  assert.deepEqual(pushRows(app).map((x) => [x.device_id, x.active]).sort(), [[a.id, 1], [b.id, 1]].sort());
});

test("R3 supersede: a new token of the same device, bundle and environment replaces the old one only", async (t) => {
  const app = await startApp(t);
  const a = device(app);
  const post = (body: object) => call(app.url + "/tracker/device", { method: "POST", headers: a.auth, body: JSON.stringify(body) });
  await post({ ...BODY, token: "01".repeat(32) });
  await post({ ...BODY, token: "02".repeat(32), environment: "development" });
  await post({ ...BODY, token: "03".repeat(32), bundle: "com.example.other" });
  await post({ ...BODY, token: "04".repeat(32) });
  const byToken = Object.fromEntries(pushRows(app).map((x) => [x.token.slice(0, 2), [x.active, x.inactive_reason]]));
  assert.deepEqual(byToken, { "01": [0, "superseded"], "02": [1, null], "03": [1, null], "04": [1, null] });
});

test("R3: the original's limits: 64..200 hex token, sandbox, bundle up to 128, device and platform optional", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const ok: [string, Record<string, unknown>][] = [
    ["64-char token", { ...BODY, token: "A".repeat(64) }],
    ["200-char token, odd count is fine", { ...BODY, token: "b".repeat(199) + "c" }],
    ["sandbox", { ...BODY, token: "c".repeat(64), environment: "sandbox" }],
    ["development", { ...BODY, token: "d".repeat(64), environment: "development" }],
    ["bundle of 128", { ...BODY, token: "e".repeat(64), bundle: "b".repeat(128) }],
    ["bundle with other characters", { ...BODY, token: "f".repeat(64), bundle: "com.example/any thing" }],
    ["no device, no platform", { token: "0".repeat(64), environment: "production", bundle: "com.example.uplink" }],
    ["null device and platform", { ...BODY, token: "1".repeat(64), device: null, platform: null }],
    ["empty device", { ...BODY, token: "2".repeat(64), device: "" }],
    ["other platform", { ...BODY, token: "3".repeat(64), platform: "ipados" }],
  ];
  for (const [label, body] of ok) {
    const r = await call(app.url + "/tracker/device", { method: "POST", headers: d.auth, body: JSON.stringify(body) });
    assert.deepEqual([r.status, r.body], [200, { ok: true }], label);
  }
  const row = app.store.db.prepare("SELECT token, device, platform FROM push_devices WHERE token = ?").get("a".repeat(64)) as {
    token: string; device: string | null; platform: string | null;
  };
  assert.equal(row.token, "a".repeat(64), "stored in lower case");
  const none = app.store.db.prepare("SELECT device, platform FROM push_devices WHERE token = ?").get("0".repeat(64));
  assert.deepEqual({ ...none }, { device: null, platform: null });
});

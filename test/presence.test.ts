import assert from "node:assert/strict";
import { test } from "node:test";
import { haversine, readPresence } from "../src/presence.ts";
import { call, cli, device, shapes, startApp, tempDir, testEnv, type Running } from "./helpers.ts";

// Spec 3.7, presence. The spec v1 presence list (8.1 "as v1 list"): transition enter/leave home; radius; home
// SSID; each driving evidence (speed 16 km/h, automotive high, low conf = not driving, carAudio, BT name); stale
// evidence ignored; other tid ignored; debounce 1 vs 2; learn home once; place from circle and from inregions.
// The context-evidence cases are in context.test.ts. Fake coordinates only.

const HOME = { lat: 0.5, lon: 0.5 };
const FAR = { lat: 0.6, lon: 0.6 }; // about 15.7 km away

async function setup(t: Parameters<typeof startApp>[0], yaml: string, shapeName: "root" | "prod" = "root") {
  const app = await startApp(t, testEnv(tempDir(t), {}, yaml));
  const shape = (await shapes(t, app)).find((s) => s.name === shapeName)!;
  const d = device(app);
  const send = async (item: Record<string, unknown>) => {
    const r = await call(shape.send, { method: "POST", headers: d.auth, body: JSON.stringify(item) });
    assert.deepEqual([r.status, r.body], [200, []]);
  };
  return { app, send };
}

const ping = (p: { lat: number; lon: number }, extra: Record<string, unknown> = {}) => ({ _type: "location", tid: "au", tst: 1, ...p, ...extra });
const transition = (event: "enter" | "leave", p = HOME, desc = "Home") => ({ _type: "transition", tid: "au", tst: 1, event, desc, ...p });
const meta = (app: Running) => ({ ...(app.store.db.prepare("SELECT home_lat, home_lon FROM meta WHERE id = 1").get() as { home_lat: number | null; home_lon: number | null }) });
const visits = (app: Running) =>
  app.store.db.prepare("SELECT lat, lon, status, place_id, batt FROM visits ORDER BY id").all().map((r) => ({ ...r })) as Record<string, unknown>[];

for (const shapeName of ["root", "prod"] as const) {
  test(`presence (${shapeName}): transition enter/leave home applies at once; home learned once`, async (t) => {
    const { app, send } = await setup(t, "version: 1\n", shapeName);
    await send(transition("enter", HOME, "HOME"));
    assert.equal(readPresence(app.store.db).status, "home", "a transition needs no debounce; desc any case");
    assert.deepEqual(meta(app), { home_lat: 0.5, home_lon: 0.5 }, "home learned from the first home transition");
    await send(transition("leave", FAR));
    assert.equal(readPresence(app.store.db).status, "away");
    await send(transition("enter", FAR));
    assert.deepEqual(meta(app), { home_lat: 0.5, home_lon: 0.5 }, "learned once: a later transition does not move it");
  });
}

test("presence: learn_home_from_transition false learns nothing; a home: true place is the home point", async (t) => {
  const { app, send } = await setup(t, "version: 1\npresence: {learn_home_from_transition: false}\n");
  await send(transition("enter"));
  assert.deepEqual(meta(app), { home_lat: null, home_lon: null });
  const b = await setup(t, "version: 1\nplaces:\n  - {id: home, name: Home, lat: 0.5, lon: 0.5, radius: 200, home: true}\n");
  await b.send(transition("enter", FAR));
  assert.deepEqual(meta(b.app), { home_lat: null, home_lon: null }, "no learning when a home place exists");
  await b.send(ping(HOME));
  await b.send(ping(HOME));
  assert.equal(readPresence(b.app.store.db).status, "home", "pings at the home place: home");
});

test("presence: radius (home_radius_m) and the 2-fix debounce", async (t) => {
  const { app, send } = await setup(t, "version: 1\npresence: {home_radius_m: 250}\n");
  await send(transition("enter"));
  const near = { lat: 0.5 + 0.002, lon: 0.5 }; // about 222 m
  const out = { lat: 0.5 + 0.0025, lon: 0.5 }; // about 278 m
  assert.ok(haversine(0.5, 0.5, near.lat, near.lon) < 250 && haversine(0.5, 0.5, out.lat, out.lon) > 250);
  await send(ping(near));
  assert.equal(readPresence(app.store.db).status, "home", "inside the radius");
  await send(ping(out));
  assert.equal(readPresence(app.store.db).status, "home", "one fix outside: still pending");
  assert.deepEqual([readPresence(app.store.db).pending_status, readPresence(app.store.db).pending_count], ["away", 1]);
  await send(ping(out));
  assert.equal(readPresence(app.store.db).status, "away", "two fixes in a row: confirmed");
});

test("presence: debounce_count 1 applies at once", async (t) => {
  const { app, send } = await setup(t, "version: 1\npresence: {debounce_count: 1}\n");
  await send(ping(FAR));
  assert.equal(readPresence(app.store.db).status, "away");
});

test("presence: speed rule: vel 16 km/h drives, 15 does not (driving_speed_kmh 15)", async (t) => {
  const a = await setup(t, "version: 1\n");
  await a.send(ping(FAR, { vel: 16 }));
  await a.send(ping(FAR, { vel: 16 }));
  assert.equal(readPresence(a.app.store.db).status, "driving");
  const b = await setup(t, "version: 1\n");
  await b.send(ping(FAR, { vel: 15 }));
  await b.send(ping(FAR, { vel: 15 }));
  assert.equal(readPresence(b.app.store.db).status, "away");
});

test("presence: the webhook item shape drives presence too (speed m/s x 3.6)", async (t) => {
  const { app, send } = await setup(t, "version: 1\n");
  const w = { type: "location", v: 1, device: "au", tst: 1, location: { lat: 0.6, lon: 0.6, speed: 10 } };
  await send(w);
  await send(w);
  assert.equal(readPresence(app.store.db).status, "driving");
});

test("presence: place from the config circle, then from inregions; else null", async (t) => {
  const yaml = `version: 1
presence: {debounce_count: 1}
places:
  - {id: shop, name: Feed store, lat: 0.6, lon: 0.6, radius: 150}
  - {id: cabin, name: Cabin, lat: 0.9, lon: 0.9, radius: 150}
`;
  const { app, send } = await setup(t, yaml);
  await send(ping(FAR));
  assert.equal(readPresence(app.store.db).place_id, "shop", "inside the circle");
  await send(ping({ lat: 0.7, lon: 0.7 }, { inregions: ["Unknown", "Cabin"] }));
  assert.equal(readPresence(app.store.db).place_id, "cabin", "by inregions name");
  await send(ping({ lat: 0.8, lon: 0.8 }));
  assert.equal(readPresence(app.store.db).place_id, null);
});

test("visits: a new row more than 150 m from the last visit; else last_seen and batt update", async (t) => {
  const { app, send } = await setup(t, "version: 1\npresence: {debounce_count: 1}\n");
  await send(ping(HOME, { batt: 90 }));
  await send(ping({ lat: 0.5 + 0.001, lon: 0.5 }, { batt: 88 })); // about 111 m: same visit
  assert.deepEqual(visits(app), [{ lat: 0.5, lon: 0.5, status: "away", place_id: null, batt: 88 }]);
  await send(ping({ lat: 0.5 + 0.002, lon: 0.5 }, { batt: 87 })); // about 222 m from the visit point: new visit
  assert.equal(visits(app).length, 2);
  await send(ping({ lat: 0.5 + 0.002, lon: 0.5 }));
  assert.equal(visits(app)[1]?.batt, 87, "no batt in the fix: the last one is kept");
});

test("presence: a pending fix writes no visit; lat 0 / lon 0 counts (intended change, mi3)", async (t) => {
  const { app, send } = await setup(t, "version: 1\n");
  await send(ping({ lat: 0, lon: 0 }));
  assert.equal(readPresence(app.store.db).pending_count, 1);
  assert.equal(visits(app).length, 0);
  await send(ping({ lat: 0, lon: 0 }));
  assert.deepEqual(visits(app).map((v) => [v.lat, v.lon]), [[0, 0]]);
});

test("uplink reset-presence clears the presence row and the learned home point", async (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir, {}, "version: 1\n");
  const app = await startApp(t, env);
  const d = device(app);
  await call(app.url + "/location", { method: "POST", headers: d.auth, body: JSON.stringify(transition("enter")) });
  assert.equal(readPresence(app.store.db).status, "home");
  const r = cli(["reset-presence"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual({ ...readPresence(app.store.db) }, {
    status: "unknown", since: null, pending_status: null, pending_count: 0, lat: null, lon: null, batt: null, last_seen: null, place_id: null,
  });
  assert.deepEqual(meta(app), { home_lat: null, home_lon: null });
});

test("presence: a home place uses its own radius; a learned home uses presence.home_radius_m", async (t) => {
  const yaml = "version: 1\npresence: {home_radius_m: 250, debounce_count: 1}\nplaces:\n  - {id: home, name: Home, lat: 0.5, lon: 0.5, radius: 120, home: true}\n";
  const { app, send } = await setup(t, yaml);
  const at200m = { lat: 0.5 + 0.0018, lon: 0.5 }; // about 200 m: inside 250, outside 120
  await send(ping(at200m));
  assert.equal(readPresence(app.store.db).status, "away", "the place radius (120 m) applies, not 250 m");
  await send(ping({ lat: 0.5 + 0.0009, lon: 0.5 })); // about 100 m
  assert.equal(readPresence(app.store.db).status, "home");
  const b = await setup(t, "version: 1\npresence: {home_radius_m: 250, debounce_count: 1}\n");
  await b.send(transition("enter"));
  await b.send(ping(at200m));
  assert.equal(readPresence(b.app.store.db).status, "home", "learned home: 250 m applies");
});

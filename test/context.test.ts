import assert from "node:assert/strict";
import { test } from "node:test";
import { contextView, mergeContext, parseContext, readContext, type ContextState } from "../src/context.ts";
import { readPresence } from "../src/presence.ts";
import { call, device, insertAlert, shapes, startApp, tempDir, testEnv, type Running } from "./helpers.ts";

// Spec 3.6, context ingest, through the real POST /location in both URL shapes.

const PRESENCE_YAML = `version: 1
presence:
  home_ssids: [ExampleHomeNet]
  vehicle_bt_names: [F550]
`;

// Fake coordinates (Gulf of Guinea), as in the original test.
function loc(tid = "au", extra: Record<string, unknown> = {}) {
  return { _type: "location", tst: Math.floor(Date.now() / 1000), lat: 0.5, lon: 0.5, acc: 10, alt: 1, batt: 90, tid, ...extra };
}

const SNAP = {
  v: 1,
  motion: { type: "stationary", conf: "high", since: 1796926313 },
  battery: { level: 0.9, lowPower: false, state: "unplugged", thermal: "nominal" },
  net: { type: "wifi", ssid: "Cafe", bssid: "00:11:22:33:44:55", expensive: false, constrained: false },
};

type Ctx = { app: Running; send: (body: unknown) => Promise<number> };

async function setup(t: Parameters<typeof startApp>[0], shapeName: "root" | "prod" = "root", yaml = PRESENCE_YAML): Promise<Ctx> {
  const app = await startApp(t, testEnv(tempDir(t), {}, yaml));
  const shape = (await shapes(t, app)).find((s) => s.name === shapeName)!;
  const d = device(app);
  const send = async (body: unknown) => {
    const r = await call(shape.send, { method: "POST", headers: d.auth, body: JSON.stringify(body) });
    assert.deepEqual([r.status, r.body], [200, []]);
    return r.status;
  };
  return { app, send };
}

const members = (app: Running) => readContext(app.store.db)?.members ?? {};
const status = (app: Running) => readPresence(app.store.db).status;

for (const shapeName of ["root", "prod"] as const) {
  test(`context (${shapeName}): no context, full snapshot, unchanged snapshot, delta with an unknown member`, async (t) => {
    const { app, send } = await setup(t, shapeName);
    await send(loc("F1", { vel: 3 }));
    assert.equal(readContext(app.store.db), null, "no context: no context state written");
    await send(loc("au", { context: SNAP }));
    assert.deepEqual(Object.keys(members(app)).sort(), ["battery", "motion", "net"]);
    assert.equal(readContext(app.store.db)?.tid, "au");
    const motionRx = members(app).motion?.received_at;
    await new Promise((r) => setTimeout(r, 5));
    await send(loc("au", { context: { v: 1, battery: { ...SNAP.battery, level: 0.85 }, weather: { temp_c: 21 } } }));
    const m = members(app);
    assert.equal((m.battery?.value as { level: number }).level, 0.85, "delta: battery merged");
    assert.equal((m.motion?.value as { type: string }).type, "stationary", "delta: motion kept");
    assert.ok(m.weather, "delta: unknown member stored");
    assert.equal(m.motion?.received_at, motionRx, "delta: motion untouched");
  });
}

test("context: a bad context is ignored as a whole; the fix is still stored", async (t) => {
  const { app, send } = await setup(t);
  await send(loc("au", { context: SNAP }));
  const before = JSON.stringify(members(app));
  const bads: unknown[] = [{ v: 2, motion: { type: "automotive", conf: "high" } }, "text", [1, 2], { v: 1, "Bad-Name": {} }, null];
  for (const bad of bads) await send(loc("au", { context: bad }));
  assert.equal(JSON.stringify(members(app)), before, "state unchanged");
  const rows = (app.store.db.prepare("SELECT count(*) AS n FROM locations").get() as { n: number }).n;
  assert.equal(rows, 1 + bads.length, "every fix stored");
  // Oversize (> 8 KB): ignored.
  await send(loc("au", { context: { v: 1, note: "x".repeat(9000), battery: { ...SNAP.battery, level: 0.1 } } }));
  assert.equal(JSON.stringify(members(app)), before, "oversize: not merged");
  // Too many members (> 32): ignored.
  const many: Record<string, unknown> = { v: 1 };
  for (let i = 0; i < 33; i++) many[`m${i}`] = i;
  await send(loc("au", { context: many }));
  assert.equal(JSON.stringify(members(app)), before, "33 members: not merged");
});

test("context: a bad known member is dropped alone; trip, route, note, health, share_debug, answer checks", async (t) => {
  const { app, send } = await setup(t);
  await send(loc("au", { context: SNAP }));
  await send(loc("au", { context: { v: 1, motion: { type: "flying", conf: "high" }, focus: { name: "Work", on: true } } }));
  assert.equal((members(app).motion?.value as { type: string }).type, "stationary");
  assert.equal((members(app).focus?.value as { on: boolean }).on, true);
  const trip = { state: "active", source: "google", eta: 1797000000, eta_src: "shared", dest: { name: "Cabin", lat: 45.5, lon: -122.9 }, url: "https://maps.example.com/x", started_at: 1796990000 };
  await send(loc("au", { context: { v: 1, trip } }));
  await send(loc("au", { context: { v: 1, trip: { ...trip, state: "arrived", dest: { lat: 200, lon: 0 } } } }));
  assert.equal((members(app).trip?.value as { state: string }).state, "active", "bad dest dropped, old trip kept");
  await send(loc("au", { context: { v: 1, route: { type: "carAudio", name: "CarPlay" }, note: { kind: "vehicle", text: "F-550", at: 1797000000 }, health: { steps_today: 4200, hr: 72, sleep_h: 6.5 } } }));
  assert.equal((members(app).health?.value as { steps_today: number }).steps_today, 4200);
  await send(loc("au", { context: { v: 1, health: { hr: "fast" } } }));
  assert.equal((members(app).health?.value as { hr: number }).hr, 72, "bad health dropped");
  const sd = { reason: "no place", text: "on the way", url: "https://maps.example.com/abc", resolved_url: "https://maps.example.com/x", types: ["public.plain-text"], at: 1797000000 };
  await send(loc("au", { context: { v: 1, share_debug: sd } }));
  await send(loc("au", { context: { v: 1, share_debug: { ...sd, reason: "other", text: "x".repeat(2001) } } }));
  assert.equal((members(app).share_debug?.value as { reason: string }).reason, "no place", "oversize share_debug text dropped");
  const ans = { id: "q1", choice: "F-550", at: 1797000000 };
  await send(loc("au", { context: { v: 1, answer: ans } }));
  for (const bad of [{ id: "q2", choice: "x".repeat(65), at: 1 }, { id: "q2", choice: "Ram", at: "now" }, { id: 5, choice: "Ram", at: 1 }, "Ram"]) {
    await send(loc("au", { context: { v: 1, answer: bad, focus: { name: "W", on: true } } }));
    assert.deepEqual(members(app).answer?.value, ans, `bad answer ${JSON.stringify(bad)} dropped`);
  }
});

test("context: the stored location item never holds the context block (SSID, BSSID, health, notes)", async (t) => {
  const { app, send } = await setup(t);
  await send(loc("au", { context: { ...SNAP, health: { steps_today: 4321 }, note: { kind: "destination", text: "Feed store", at: 1 } } }));
  const row = app.store.db.prepare("SELECT item_json FROM locations").get() as { item_json: string };
  assert.ok(row.item_json.length > 0);
  for (const secret of ["context", "Cafe", "00:11:22:33:44:55", "4321", "Feed store"]) {
    assert.ok(!row.item_json.includes(secret), `item_json holds ${secret}`);
  }
  assert.equal((members(app).net?.value as { ssid: string }).ssid, "Cafe", "the context went to context_members");
});

test("context: evidence drives presence only for the same tid, while fresh; low confidence is not driving", async (t) => {
  const { app, send } = await setup(t);
  const drive = { ...SNAP, motion: { type: "automotive", conf: "high", since: 1 } };
  await send(loc("au", { context: drive }));
  assert.equal(readPresence(app.store.db).pending_status, "driving", "first fix is pending");
  await send(loc("au"));
  assert.equal(status(app), "driving", "same tid, no context: fresh motion still applies");
  await send(loc("F1"));
  await send(loc("F1"));
  assert.equal(status(app), "away", "another tid is not driven by this context");
  const { app: a2, send: s2 } = await setup(t);
  const low = { ...SNAP, motion: { type: "automotive", conf: "low", since: 1 } };
  await s2(loc("au", { context: low }));
  await s2(loc("au", { context: low }));
  assert.equal(status(a2), "away", "low confidence: not driving");
});

test("context: stale evidence (older than evidence_fresh_s) is ignored", async (t) => {
  const { app, send } = await setup(t);
  await send(loc("au", { context: { ...SNAP, motion: { type: "automotive", conf: "high", since: 1 } } }));
  // 41 minutes ago (default evidence_fresh_s is 2400 s = 40 min).
  app.store.db.prepare("UPDATE context_members SET received_at = ?").run(new Date(Date.now() - 41 * 60_000).toISOString());
  await send(loc("au"));
  await send(loc("au"));
  assert.equal(status(app), "away");
});

test('context: vehicle Bluetooth "F-550" matches "F550"; other devices and "disconnected" do not', async (t) => {
  const cases: [Record<string, unknown>, string][] = [
    [{ device: "F-550", state: "connected" }, "driving"],
    [{ device: "f550", state: "connected" }, "driving"],
    [{ device: "AirPods Pro", state: "connected" }, "away"],
    [{ device: "F550", state: "disconnected" }, "away"],
    [{ name: "F550", state: "connected" }, "away"], // device only, as in btSaysVehicle
  ];
  for (const [bt, want] of cases) {
    const { app, send } = await setup(t);
    await send(loc("au", { context: { ...SNAP, bt } }));
    await send(loc("au", { context: { ...SNAP, bt } }));
    assert.equal(status(app), want, JSON.stringify(bt));
  }
});

test("context: CarPlay by name only (any route type), or type carAudio", async (t) => {
  const cases: [Record<string, unknown>, string][] = [
    [{ type: "bluetoothA2DP", name: "Apple CarPlay" }, "driving"],
    [{ type: "carAudio", name: "Ford SYNC" }, "driving"],
    [{ type: "bluetoothA2DP", name: "AirPods" }, "away"],
  ];
  for (const [route, want] of cases) {
    const { app, send } = await setup(t);
    await send(loc("au", { context: { ...SNAP, route } }));
    await send(loc("au", { context: { ...SNAP, route } }));
    assert.equal(status(app), want, JSON.stringify(route));
  }
});

test("context: home Wi-Fi SSID from presence.home_ssids counts as home; the speed rule still drives", async (t) => {
  const { app, send } = await setup(t);
  const home = { ...SNAP, net: { ...SNAP.net, ssid: "ExampleHomeNet" } };
  await send(loc("au", { context: home }));
  await send(loc("au", { context: home }));
  assert.equal(status(app), "home");
  const { app: a2, send: s2 } = await setup(t);
  await s2(loc("F1", { vel: 60 }));
  await s2(loc("F1", { vel: 60 }));
  assert.equal(status(a2), "driving");
});

test("contextView: members with age_s; a health member older than 2 h is hidden (ported)", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  const st: ContextState = {
    v: 1, tid: "hx", updated_at: "2026-12-11T11:00:00Z",
    members: {
      health: { value: { steps_today: 5 }, received_at: "2026-12-11T11:00:00Z", tst: null },
      motion: { value: { type: "stationary" }, received_at: "2026-12-10T00:00:00Z", tst: null },
    },
  };
  const a = contextView(st, now);
  assert.ok("health" in a.members && "motion" in a.members);
  assert.equal((a.members.motion as { age_s: number }).age_s, 36 * 3600);
  st.members.health!.received_at = "2026-12-11T09:30:00Z";
  const b = contextView(st, now);
  assert.ok(!("health" in b.members) && "motion" in b.members);
});

test("parseContext and mergeContext: limits, names, changed list (ported)", () => {
  assert.deepEqual(parseContext({ v: 1, "1bad": {} }), { ok: false, error: "bad member name: 1bad" });
  assert.equal((parseContext({ v: 1, a: "x".repeat(8200) }) as { ok: boolean }).ok, false);
  const p = parseContext({ v: 1, motion: { type: "walking" }, zz: 1 });
  assert.ok(p.ok);
  const m1 = mergeContext(null, (p as { members: Record<string, unknown> }).members, { nowIso: "2026-12-11T00:00:00.000Z", tid: "au", tst: 5 });
  assert.deepEqual(m1.changed.sort(), ["motion", "zz"]);
  const m2 = mergeContext(m1.state, { motion: { type: "walking" } }, { nowIso: "2026-12-11T00:01:00.000Z" });
  assert.deepEqual(m2.changed, [], "same value: not changed");
  assert.equal(m2.state.members.motion?.received_at, "2026-12-11T00:01:00.000Z", "received_at refreshes on every receipt");
  assert.equal(m2.state.tid, "au", "tid kept when the new item has none");
});

test("legacy context.answer: stored once on a retry; a changed answer is stored; unknown id -> alert_id null", async (t) => {
  const { app, send } = await setup(t);
  insertAlert(app.store, { id: "al_q" });
  const rows = () => app.store.db.prepare("SELECT alert_id, choice, at, via FROM answers ORDER BY seq").all().map((r) => ({ ...r }));
  await send(loc("au", { context: { v: 1, answer: { id: "al_q", choice: "Yes", at: 100 } } }));
  await send(loc("au", { context: { v: 1, answer: { id: "al_q", choice: "Yes", at: 100 } } })); // queue retry after a lost 200
  assert.deepEqual(rows(), [{ alert_id: "al_q", choice: "Yes", at: 100, via: "context" }]);
  await send(loc("au", { context: { v: 1, answer: { id: "al_q", choice: "No", at: 200 } } }));
  await send(loc("au", { context: { v: 1, answer: { id: "", choice: "Other", at: 300 } } }));
  await send(loc("au", { context: { v: 1, answer: { id: "al_q", choice: "No", at: 200 } } })); // the member changed back: dedupe
  assert.deepEqual(rows(), [
    { alert_id: "al_q", choice: "Yes", at: 100, via: "context" },
    { alert_id: "al_q", choice: "No", at: 200, via: "context" },
    { alert_id: null, choice: "Other", at: 300, via: "context" },
  ]);
  // Re-sending the unmatched answer after another change does not store it twice (null alert_id dedupes too).
  await send(loc("au", { context: { v: 1, answer: { id: "al_q", choice: "Maybe", at: 400 } } }));
  await send(loc("au", { context: { v: 1, answer: { id: "", choice: "Other", at: 300 } } }));
  assert.equal(rows().filter((r) => r.alert_id === null).length, 1);
});

test("logs carry member names, never values", async (t) => {
  const logs: string[] = [];
  const app = await startApp(t, testEnv(tempDir(t), {}, PRESENCE_YAML));
  const d = device(app);
  // A second server on the same store, with a logger that keeps every line.
  const { createApp } = await import("../src/server.ts");
  const srv = createApp({ config: app.config, store: app.store, log: (tag, msg) => logs.push(`[${tag}] ${msg}`), startedAt: Date.now() });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (srv.closeAllConnections(), srv.close(() => r()))));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/location`;
  const body = loc("au", { lat: 12.345678, lon: 98.765432, context: { v: 1, net: { type: "wifi", ssid: "SecretNet", bssid: "aa:bb:cc:dd:ee:ff" }, motion: { type: "flying" }, health: { steps_today: 98765 }, "Bad-Name": 1 } });
  await call(url, { method: "POST", headers: d.auth, body: JSON.stringify(body) });
  await call(url, { method: "POST", headers: d.auth, body: JSON.stringify(loc("au", { context: { v: 1, net: { type: "wifi", ssid: "SecretNet" }, motion: { type: "flying" } } })) });
  assert.ok(logs.some((l) => l.includes("dropped member motion")), logs.join("\n"));
  assert.ok(logs.some((l) => l.includes("[context] ignored")), "the bad-name context was logged");
  for (const secret of ["SecretNet", "aa:bb:cc:dd:ee:ff", "98765", "12.345678", "98.765432"]) {
    assert.ok(!logs.some((l) => l.includes(secret)), `a log line holds ${secret}`);
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { roundedDistance } from "../src/tools.ts";
import { DEFAULT_AGENT_SCOPES, type Scope } from "../src/tokens.ts";
import { call, device, startApp, tempDir, testEnv } from "./helpers.ts";

// Agent-facing data: the least data a tool needs; anything that gives the position away needs
// the `location` scope. Through the REST mirror (same tools as MCP). Fake coordinates and a fake Wi-Fi name only.

const YAML = `version: 1
presence: {debounce_count: 1}
places:
  - {id: home, name: Home, lat: 0.5, lon: 0.5, radius: 100, home: true}
  - {id: shop, name: Feed store, lat: 0.6, lon: 0.6, radius: 150}
`;

async function setup(t: Parameters<typeof startApp>[0]) {
  const app = await startApp(t, testEnv(tempDir(t), {}, YAML));
  const d = device(app);
  const post = (item: Record<string, unknown>) => call(app.url + "/location", { method: "POST", headers: d.auth, body: JSON.stringify(item) });
  const agent = (scopes: Scope[], name = `a${Math.random().toString(36).slice(2, 8)}`) => ({ Authorization: `Bearer ${app.store.addAgent(name, scopes, false, 90)}` });
  return { app, post, agent };
}

const CTX = {
  v: 1,
  net: { type: "wifi", ssid: "ExampleCafeNet", bssid: "00:11:22:33:44:55" },
  health: { steps_today: 4321 },
  note: { kind: "destination", text: "Feed store", at: 1 },
  motion: { type: "walking", conf: "high", since: 1 },
  trip: {
    state: "active", eta: 1797000000, eta_src: "shared", url: "https://maps.example.com/?daddr=0.912345,0.987654",
    dest: { name: "Cabin", address: "1 Example Road", lat: 0.912345, lon: 0.987654 },
  },
  share_debug: { reason: "no place", text: "secret share text", url: "https://maps.example.com/x" },
};
// review of #7 (B1): what a deny-list let through. An unknown member with a position, an unknown key in a
// known member, and the legacy answer member.
const LEAKS = {
  place: { lat: 0.934567, lon: 0.976543 },
  answer: { id: "al_other_agent", choice: "Leaked choice", at: 1 },
};
const NET_EXTRA = { wifi_name: "ExampleWifiName", SSID: "ExampleUpperSsid" };

test("get_context: health, notes, motion, trip name/eta; no SSID/BSSID and no trip address/coords without location; never share_debug", async (t) => {
  const { app, post, agent } = await setup(t);
  await post({ _type: "location", tid: "au", lat: 0.5, lon: 0.5, context: { ...CTX, ...LEAKS, net: { ...CTX.net, ...NET_EXTRA } } });
  const ctxOnly = (await call(app.url + "/api/v1/context", { headers: agent(["context"]) })).body as { members: Record<string, { value: Record<string, unknown> }> };
  const m = ctxOnly.members;
  assert.deepEqual(Object.keys(m).sort(), ["health", "motion", "net", "note", "trip"], "no share_debug, no answer, no unknown member");
  assert.deepEqual(m.net?.value, { type: "wifi" }, "only the allowed net fields");
  assert.deepEqual(m.trip?.value, { state: "active", eta: 1797000000, eta_src: "shared", dest: { name: "Cabin" } }, "no trip.url");
  assert.equal((m.health?.value as { steps_today: number }).steps_today, 4321);
  assert.equal((m.note?.value as { text: string }).text, "Feed store");
  const text = JSON.stringify(ctxOnly);
  const leaks = ["ExampleCafeNet", "00:11:22:33:44:55", "1 Example Road", "secret share text", "0.912345", "0.987654", "daddr", "0.934567", "0.976543", "ExampleWifiName", "ExampleUpperSsid", "Leaked choice"];
  for (const x of leaks) assert.ok(!text.includes(x), x);
  const withLoc = (await call(app.url + "/api/v1/context", { headers: agent(["context", "location"]) })).body as { members: Record<string, { value: Record<string, unknown> }> };
  assert.equal(withLoc.members.net?.value.ssid, "ExampleCafeNet", "with location: ssid shown");
  assert.equal(withLoc.members.net?.value.bssid, "00:11:22:33:44:55");
  assert.deepEqual(withLoc.members.trip?.value.dest, CTX.trip.dest);
  assert.equal(withLoc.members.trip?.value.url, CTX.trip.url, "with location: trip.url passes (it is a position)");
  assert.deepEqual(withLoc.members.place?.value, LEAKS.place, "with location: an unknown member passes");
  assert.equal(withLoc.members.net?.value.wifi_name, "ExampleWifiName");
  assert.ok(!("share_debug" in withLoc.members), "share_debug never, even with location");
  assert.ok(!("answer" in withLoc.members), "answer never: get_answers has the per-agent rule");
  const filtered = (await call(app.url + "/api/v1/context?members=motion,net", { headers: agent(["context"]) })).body as { members: object };
  assert.deepEqual(Object.keys(filtered.members).sort(), ["motion", "net"]);
});

test("where_is_user: distance rounded without include_coords (100 m under 1 km, 1 km above); exact with it; coords only with it", async (t) => {
  const { app, post, agent } = await setup(t);
  await post({ _type: "location", tid: "au", lat: 0.6, lon: 0.6, acc: 12, batt: 77, inregions: [] });
  const h = agent(["location"]);
  const plain = (await call(app.url + "/api/v1/where", { headers: h })).body as Record<string, unknown>;
  assert.equal(plain.coords, null);
  assert.equal(plain.status, "away");
  assert.deepEqual(plain.place, { id: "shop", name: "Feed store" });
  assert.equal(plain.battery_pct, 77);
  assert.equal(plain.stale, false);
  const exact = (await call(app.url + "/api/v1/where?include_coords=true", { headers: h })).body as Record<string, unknown>;
  assert.deepEqual(exact.coords, { lat: 0.6, lon: 0.6, acc_m: 12 });
  const d = exact.distance_from_home_m as number;
  assert.ok(d > 15000 && d < 16000, `exact distance ${d}`);
  assert.equal(plain.distance_from_home_m, Math.round(d / 1000) * 1000, "rounded to 1 km");
  assert.equal((plain.distance_from_home_m as number) % 1000, 0);
});

test("roundedDistance boundaries", () => {
  const cases: [number, number][] = [
    [0, 0], [49, 0], [50, 100], [949, 900], [950, 1000], [999, 1000], [1000, 1000], [1499, 1000], [1500, 2000], [15730, 16000],
  ];
  for (const [m, want] of cases) assert.equal(roundedDistance(m), want, String(m));
});

test("where_is_user: unknown and stale when nothing was received; no distance without a position", async (t) => {
  const { app, agent } = await setup(t);
  const r = (await call(app.url + "/api/v1/where", { headers: agent(["location"]) })).body as Record<string, unknown>;
  assert.deepEqual([r.status, r.stale, r.age_s, r.distance_from_home_m, r.coords], ["unknown", true, null, null, null]);
});

test("location_history: place always; lat/lon only with include_coords; hours window; at most 500", async (t) => {
  const { app, post, agent } = await setup(t);
  await post({ _type: "location", tid: "au", lat: 0.5, lon: 0.5 });
  await post({ _type: "location", tid: "au", lat: 0.6, lon: 0.6 });
  const h = agent(["location"]);
  const plain = (await call(app.url + "/api/v1/history", { headers: h })).body as { visits: Record<string, unknown>[] };
  assert.deepEqual(plain.visits.map((v) => [v.place && (v.place as { id: string }).id, v.lat, v.lon]), [["home", null, null], ["shop", null, null]]);
  const coords = (await call(app.url + "/api/v1/history?include_coords=true", { headers: h })).body as { visits: Record<string, unknown>[] };
  assert.deepEqual(coords.visits.map((v) => [v.lat, v.lon]), [[0.5, 0.5], [0.6, 0.6]]);
  app.store.db.prepare("UPDATE visits SET last_seen = ? WHERE lat = 0.5").run(new Date(Date.now() - 30 * 3_600_000).toISOString());
  const day = (await call(app.url + "/api/v1/history?hours=24", { headers: h })).body as { visits: unknown[] };
  assert.equal(day.visits.length, 1, "the 30 h old visit is outside 24 h");
  assert.equal((day as unknown as { truncated: boolean }).truncated, false);
  // 520 more visits, each with its own battery value as a marker: the NEWEST 500 come back, oldest first (issue #8).
  const ins = app.store.db.prepare("INSERT INTO visits (lat, lon, status, arrived_at, last_seen, batt) VALUES (1, 1, 'away', ?, ?, ?)");
  const now = new Date().toISOString();
  app.store.db.exec("BEGIN");
  for (let i = 0; i < 520; i++) ins.run(now, now, i);
  app.store.db.exec("COMMIT");
  const many = (await call(app.url + "/api/v1/history", { headers: h })).body as { visits: { batt: number }[]; truncated: boolean };
  assert.equal(many.visits.length, 500);
  assert.equal(many.truncated, true);
  assert.deepEqual([many.visits[0]?.batt, many.visits[499]?.batt], [20, 519], "the newest 500, oldest first");
});

test("the location tools need the location scope; get_context needs context", async (t) => {
  const { app, agent } = await setup(t);
  const noLoc = agent(DEFAULT_AGENT_SCOPES.filter((s) => s !== "location"));
  for (const p of ["/api/v1/where", "/api/v1/history"]) {
    const r = await call(app.url + p, { headers: noLoc });
    assert.deepEqual([r.status, r.body], [403, { error: "missing scope location" }], p);
  }
  const r = await call(app.url + "/api/v1/context", { headers: agent(["location"]) });
  assert.deepEqual([r.status, r.body], [403, { error: "missing scope context" }]);
});

test("REST mirror: the agent routes are not under /location; local-only applies; with it off the prod shape works", async (t) => {
  const { app, agent } = await setup(t);
  const h = agent(["status"]);
  assert.equal((await call(app.url + "/location/api/v1/status", { headers: h })).status, 404);
  const r = await call(app.url + "/api/v1/status", { headers: { ...h, "X-Forwarded-For": "203.0.113.9" } });
  assert.equal(r.status, 403);
  const off = await startApp(t, testEnv(tempDir(t), { UPLINK_AGENT_ROUTES_LOCAL_ONLY: "false" }, YAML));
  const { shapes } = await import("./helpers.ts");
  const prod = (await shapes(t, off)).find((s) => s.name === "prod")!;
  const ok = await call(prod.base + "/api/v1/status", { headers: { Authorization: `Bearer ${off.store.addAgent("s", ["status"], false, 90)}` } });
  assert.equal(ok.status, 200, "prod shape with local-only off");
});


test("get_context without location: every known member keeps only its allowed fields", async (t) => {
  const { app, post, agent } = await setup(t);
  const extra = { x_lat: 0.955555, extra_note: "ExtraKeyText" };
  const members = {
    motion: { type: "walking", conf: "high", since: 1, ...extra },
    battery: { level: 0.5, state: "unplugged", lowPower: false, thermal: "nominal", ...extra },
    bt: { device: "Example Truck", state: "connected", ...extra },
    focus: { name: "Work", on: true, at: 1, ...extra },
    route: { type: "carAudio", name: "CarPlay", ...extra },
    note: { kind: "vehicle", text: "hello", at: 1, ...extra },
    health: { steps_today: 5, hr: 60, ...extra },
  };
  await post({ _type: "location", tid: "au", lat: 0.5, lon: 0.5, context: { v: 1, ...members } });
  const r = (await call(app.url + "/api/v1/context", { headers: agent(["context"]) })).body as { members: Record<string, { value: object }> };
  assert.deepEqual(Object.keys(r.members).sort(), Object.keys(members).sort());
  for (const [name, m] of Object.entries(members)) {
    const { x_lat: _a, extra_note: _b, ...want } = m;
    assert.deepEqual(r.members[name]?.value, want, name);
  }
  assert.ok(!JSON.stringify(r).includes("ExtraKeyText"));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCATION_BODY_LIMIT } from "../src/app-routes.ts";
import { call, device, shapes, startApp, type Running } from "./helpers.ts";

// Spec 3.4 R1: POST /location (and POST /). S2a stores the items; context and presence come in S2b.

type Row = { device_id: string; tid: string | null; tst: number | null; lat: number; lon: number; acc: number | null; vel: number | null; batt: number | null; item_json: string };

function rows(app: Running): Row[] {
  return app.store.db.prepare("SELECT device_id, tid, tst, lat, lon, acc, vel, batt, item_json FROM locations ORDER BY id").all() as Row[];
}

const OT = { _type: "location", tid: "au", tst: 1797084300, lat: 45.1234, lon: -122.1234, acc: 12, vel: 54, batt: 81, context: { v: 1, ping: true } };

test("R1: one object, an array, and the webhook shape are stored; 200 []", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const shape of await shapes(t, app)) {
    const before = rows(app).length;
    let r = await call(shape.send, { method: "POST", headers: d.auth, body: JSON.stringify(OT) });
    assert.deepEqual([r.status, r.body], [200, []], shape.name);
    r = await call(shape.send, { method: "POST", headers: d.auth, body: JSON.stringify([OT, { ...OT, tst: OT.tst + 60 }]) });
    assert.deepEqual([r.status, r.body], [200, []]);
    const webhook = {
      type: "location", v: 1, device: "au", tst: 1797084400,
      location: { lat: 45.5, lon: -122.5, acc: 5, speed: 10, course: 90 },
      battery: { level: 0.456, state: "unplugged", lowPower: false, thermal: "nominal" },
    };
    r = await call(shape.send, { method: "POST", headers: d.auth, body: JSON.stringify(webhook) });
    assert.deepEqual([r.status, r.body], [200, []]);
    const got = rows(app).slice(before);
    assert.equal(got.length, 4, shape.name);
    // The stored item has no context block: context lives only in context_members.
    const { context: _c, ...otNoContext } = OT;
    assert.deepEqual({ ...got[0], item_json: JSON.parse(got[0]?.item_json ?? "null") }, {
      device_id: d.id, tid: "au", tst: OT.tst, lat: OT.lat, lon: OT.lon, acc: 12, vel: 54, batt: 81, item_json: otNoContext,
    });
    // Webhook mapping (3.4 R1): tid=device, vel=round(speed*3.6), batt=round(level*100).
    const w = got[3] as Row;
    assert.deepEqual([w.tid, w.tst, w.lat, w.lon, w.acc, w.vel, w.batt], ["au", 1797084400, 45.5, -122.5, 5, 36, 46]);
  }
});

test("R1: other _type values are ignored; lat 0 is accepted; no lat/lon stores no location row", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const items = [
    { _type: "lwt", tst: 1 },
    { _type: "waypoint", lat: 1, lon: 1 },
    { ...OT, lat: 0, lon: 0 },
    { _type: "location", tid: "au", context: { v: 1 } },
    { _type: "location", lat: "30", lon: -97 },
    { _type: "transition", event: "enter", desc: "home", lat: 30, lon: -97, tst: 5, tid: "au" },
    "not an object",
    42,
  ];
  const r = await call(app.url + "/location", { method: "POST", headers: d.auth, body: JSON.stringify(items) });
  assert.deepEqual([r.status, r.body], [200, []]);
  const got = rows(app);
  assert.deepEqual(got.map((x) => [x.lat, x.lon]), [[0, 0], [30, -97]], "lat 0 kept (review mi3); transition stored");
});

test("R1: 400 bad json for a body that does not parse, or is not an object or array", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const body of ["{", "42", '"text"', "null", "true", ""]) {
    const r = await call(app.url + "/location", { method: "POST", headers: d.auth, body });
    assert.deepEqual([r.status, r.body], [400, { error: "bad json" }], JSON.stringify(body));
  }
  assert.equal(rows(app).length, 0);
});

test("R1: body limit 1,048,576 bytes; over it 413 body too large, then close", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  assert.equal(LOCATION_BODY_LIMIT, 1_048_576);
  const pad = (n: number) => {
    const head = JSON.stringify({ ...OT, note: "" });
    return head.replace('"note":""', `"note":"${"x".repeat(n - head.length)}"`);
  };
  const exact = pad(LOCATION_BODY_LIMIT);
  assert.equal(Buffer.byteLength(exact), LOCATION_BODY_LIMIT);
  let r = await call(app.url + "/location", { method: "POST", headers: d.auth, body: exact });
  assert.equal(r.status, 200, "exactly the limit is accepted");
  r = await call(app.url + "/location", { method: "POST", headers: d.auth, body: pad(LOCATION_BODY_LIMIT + 1) });
  assert.deepEqual([r.status, r.body], [413, { error: "body too large" }]);
  assert.equal(r.headers.get("connection"), "close");
  assert.equal(rows(app).length, 1);
});

test("R1: the limit also holds without a Content-Length (chunked body)", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const { request } = await import("node:http");
  const status = await new Promise<number>((resolve) => {
    const req = request(app.url + "/location", { method: "POST", headers: { ...d.auth, "Transfer-Encoding": "chunked" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(-1));
    req.write("[");
    req.write(" ".repeat(LOCATION_BODY_LIMIT));
    req.end("]");
  });
  assert.ok(status === 413 || status === -1, `status ${status}`);
  assert.equal(rows(app).length, 0);
});

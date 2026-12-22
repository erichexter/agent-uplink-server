import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OutboxWorker, RETRY_S } from "../src/outbox.ts";
import { doctor } from "../src/s4-cli.ts";
import { contextChanged, locationReceived } from "../src/webhook-payloads.ts";
import { sign, signatureHeader, verifyWebhook, wants, REPLAY_WINDOW_S } from "../src/webhooks.ts";
import { call, cli, cliAsync, device, insertAlert, shapes, startApp, tempDir, testEnv } from "./helpers.ts";

// Webhooks (spec 3.9). Fake receivers on 127.0.0.1, fake coordinates and names only.

const SECRET_A = "whsec-A-test-only-0123456789abcdefghij";
const SECRET_B = "whsec-B-test-only-0123456789abcdefghij";
const SECRET_C = "whsec-C-test-only-0123456789abcdefghij";

type Hit = { path: string; headers: IncomingHttpHeaders; body: string };

async function receiver(t: { after: (fn: () => unknown) => void }, status: (h: Hit, n: number) => number = () => 200, extra?: (res: import("node:http").ServerResponse) => void) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const h = { path: req.url ?? "/", headers: req.headers, body };
      hits.push(h);
      const s = status(h, hits.length);
      if (extra) extra(res);
      res.writeHead(s, s >= 300 && s < 400 ? { Location: "/elsewhere" } : {}).end("receiver-body-MARKER");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
  return { hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const env = { UPLINK_WEBHOOK_SECRET_A: SECRET_A, UPLINK_WEBHOOK_SECRET_B: SECRET_B, UPLINK_WEBHOOK_SECRET_C: SECRET_C };

async function setup(t: Parameters<typeof startApp>[0], hooks: string, logs?: string[]) {
  const dir = tempDir(t);
  const app = await startApp(t, testEnv(dir, env, `version: 1\nwebhooks:\n${hooks}`));
  const log = (tag: string, msg: string) => logs?.push(`[${tag}] ${msg}`);
  const worker = new OutboxWorker(app.store.db, app.config, log);
  return { app, worker, dir };
}

const bodies = (hits: Hit[], path: string) => hits.filter((h) => h.path === path).map((h) => JSON.parse(h.body) as { id: string; type: string; created_at: string; data: unknown });

test("HMAC vector (computed outside Node); verifyWebhook: 300 s window both ways, tampered body, bad header", () => {
  const body = '{"id":"evt_TEST","type":"test.ping"}';
  const secret = "whsec-test-vector-0123456789abcdef";
  assert.equal(sign(secret, 1765500000, body), "523f94262b316f08536b3cd6f10404d0ddedaaa25088a3328da0466a798e0410");
  const h = signatureHeader(secret, 1765500000, body);
  assert.equal(h, "t=1765500000,v1=523f94262b316f08536b3cd6f10404d0ddedaaa25088a3328da0466a798e0410");
  assert.equal(REPLAY_WINDOW_S, 300);
  assert.equal(verifyWebhook(secret, h, body, 1765500000 + 300), true, "300 s old is still OK");
  assert.equal(verifyWebhook(secret, h, body, 1765500000 + 301), false, "301 s old is a replay");
  assert.equal(verifyWebhook(secret, h, body, 1765500000 - 301), false, "301 s in the future is refused");
  assert.equal(verifyWebhook(secret, h, body + " ", 1765500000), false, "body changed");
  assert.equal(verifyWebhook("other-secret-0123456789abcdefghijkl", h, body, 1765500000), false, "wrong secret");
  for (const bad of [undefined, "", "t=1765500000", "v1=00", "t=x,v1=" + "0".repeat(64), "t=1765500000,v1=XYZ"]) {
    assert.equal(verifyWebhook(secret, bad, body, 1765500000), false, String(bad));
  }
});

test("delivery: headers; a FRESH t, signature and dlv_ per attempt with the same body id; retries 10 s..2 h, then dead and the hook failing in doctor", async (t) => {
  const rx = await receiver(t, () => 503);
  const logs: string[] = [];
  const { app, worker } = await setup(t, `  - {name: a, url: '${rx.url}/a', events: [answer.received]}\n`, logs);
  insertAlert(app.store, { id: "al_q" });
  const d = device(app);
  const shape = (await shapes(t, app))[0]!;
  const r = await call(shape.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "Yes", at: 100 }) });
  assert.equal(r.status, 200);
  assert.deepEqual(RETRY_S, [10, 60, 300, 1800, 7200]);
  let now = Date.now();
  const due = () => app.store.db.prepare("SELECT next_at, attempts, dead_at, last_error FROM outbox WHERE kind = 'webhook'").get() as { next_at: string; attempts: number; dead_at: string | null; last_error: string | null };
  const gaps: number[] = [];
  for (let i = 0; i < 6; i++) {
    assert.equal(await worker.runOnce(now), 1, `attempt ${i + 1}`);
    const row = due();
    if (row.dead_at) break;
    gaps.push((Date.parse(row.next_at) - now) / 1000);
    assert.equal(await worker.runOnce(Date.parse(row.next_at) - 1000), 0, "not before next_at");
    now = Date.parse(row.next_at);
  }
  assert.deepEqual(gaps, [10, 60, 300, 1800, 7200], "the retry schedule");
  const row = due();
  assert.equal(row.attempts, 6, "1 try + 5 retries");
  assert.ok(row.dead_at, "dead after the 5th retry");
  assert.equal(row.last_error, "HTTP 503", "the status only, never the response body");
  assert.equal(rx.hits.length, 6);
  const sigs = rx.hits.map((h) => h.headers["x-uplink-signature"] as string);
  const dlvs = rx.hits.map((h) => h.headers["x-uplink-delivery"] as string);
  assert.equal(new Set(sigs.map((s) => s.split(",")[0])).size, 6, "a fresh t on every attempt");
  assert.equal(new Set(dlvs).size, 6, "a fresh dlv_ id on every attempt");
  assert.ok(dlvs.every((x) => /^dlv_[0-9a-z]{20}$/.test(x)));
  assert.equal(new Set(rx.hits.map((h) => (JSON.parse(h.body) as { id: string }).id)).size, 1, "the same body id on every attempt");
  for (const h of rx.hits) {
    assert.equal(h.headers["x-uplink-event"], "answer.received");
    assert.equal(h.headers["content-type"], "application/json");
    const tS = Number(/^t=(\d+),/.exec(h.headers["x-uplink-signature"] as string)![1]);
    assert.equal(verifyWebhook(SECRET_A, h.headers["x-uplink-signature"] as string, h.body, tS), true);
  }
  const lines = doctor(app.config, app.store).filter((c) => c.name === "webhook a");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.level, "FAIL", "the hook is failing");
  assert.match(lines[0]!.text, /failing since .* \(HTTP 503\) -> check the receiver/);
  for (const l of logs) assert.ok(!l.includes(SECRET_A) && !l.includes("receiver-body-MARKER"), l);
  assert.ok(logs.some((l) => l.includes("dead a type=answer.received after 6 tries: HTTP 503; hook marked failing")));
});

test("a redirect is never followed (3xx = failure); a 2xx clears failing", async (t) => {
  const rx = await receiver(t, (h) => (h.path === "/a" ? 302 : 200));
  const { app, worker } = await setup(t, `  - {name: a, url: '${rx.url}/a', events: [upload.received]}\n`);
  const d = device(app);
  const shape = (await shapes(t, app))[0]!;
  await call(shape.leaf("upload"), { method: "POST", headers: { ...d.auth, "X-Upload-Name": "a.txt" }, body: "x" });
  await worker.runOnce(Date.now());
  assert.deepEqual(rx.hits.map((h) => h.path), ["/a"], "the Location target is never asked");
  const row = app.store.db.prepare("SELECT attempts, last_error, done_at FROM outbox").get() as { attempts: number; last_error: string; done_at: string | null };
  assert.deepEqual([row.attempts, row.last_error, row.done_at], [1, "HTTP 302", null]);
});

test("the secret never reaches the outbox, the DB or a CLI line; `webhook secret` prints 43 characters once and stores nothing", async (t) => {
  const rx = await receiver(t);
  const { app, worker, dir } = await setup(t, `  - {name: a, url: '${rx.url}/a', events: ['*']}\n`);
  insertAlert(app.store, { id: "al_q" });
  const d = device(app);
  await call((await shapes(t, app))[0]!.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "Yes", at: 1 }) });
  await worker.runOnce(Date.now());
  const dump = JSON.stringify(app.store.db.prepare("SELECT * FROM outbox").all()) + JSON.stringify(app.store.db.prepare("SELECT * FROM webhook_state").all());
  assert.ok(!dump.includes(SECRET_A));
  const e = testEnv(dir, env, `version: 1\nwebhooks:\n  - {name: a, url: '${rx.url}/a', events: ['*']}\n`);
  const s = cli(["webhook", "secret", "bot"], e);
  assert.equal(s.code, 0, s.stderr);
  const lines = s.stdout.trim().split("\n");
  assert.match(lines[0]!, /^UPLINK_WEBHOOK_SECRET_BOT=[A-Za-z0-9_-]{43}$/);
  assert.equal(lines.length, 2);
  const s2 = cli(["webhook", "secret", "bot"], e);
  assert.notEqual(s2.stdout.split("\n")[0], lines[0], "a new random secret each time");
  const t1 = await cliAsync(["webhook", "test", "a"], e);
  assert.equal(t1.code, 0, t1.stdout + t1.stderr);
  assert.match(t1.stdout, /^webhook a: ok status=200$/m);
  assert.ok(!(t1.stdout + t1.stderr).includes(SECRET_A));
  const ping = rx.hits.at(-1)!;
  assert.equal(ping.headers["x-uplink-event"], "test.ping");
  assert.equal(verifyWebhook(SECRET_A, ping.headers["x-uplink-signature"] as string, ping.body), true, "the test ping is signed");
  assert.deepEqual((JSON.parse(ping.body) as { data: unknown }).data, { hook: "a" });
});

test("webhook dead lists no body; replay re-queues the same id with a fresh signature; doctor WARN for old dead rows", async (t) => {
  let up = false;
  const rx = await receiver(t, () => (up ? 200 : 500));
  const { app, worker, dir } = await setup(t, `  - {name: a, url: '${rx.url}/a', events: [answer.received]}\n`);
  insertAlert(app.store, { id: "al_q" });
  const d = device(app);
  await call((await shapes(t, app))[0]!.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "Yes", at: 1 }) });
  let now = Date.now();
  for (let i = 0; i < 6; i++) {
    await worker.runOnce(now);
    now += 8000 * 1000;
  }
  const e = testEnv(dir, env, `version: 1\nwebhooks:\n  - {name: a, url: '${rx.url}/a', events: [answer.received]}\n`);
  const dead = cli(["webhook", "dead"], e);
  assert.equal(dead.code, 0, dead.stderr);
  const m = /^(evt_[0-9a-z]{20}) hook=a type=answer\.received tries=6 dead_at=\S+ error=HTTP 500$/m.exec(dead.stdout);
  assert.ok(m, dead.stdout);
  assert.ok(!dead.stdout.includes("al_q") && !dead.stdout.includes("answer_seq"), "no body in the list");
  up = true;
  const rep = cli(["webhook", "replay", m![1]!], e);
  assert.equal(rep.code, 0, rep.stderr);
  assert.match(rep.stdout, new RegExp(`^queued ${m![1]} for a$`, "m"));
  // The replay runs on the injected clock, 5 s after the first attempt's second, so its t must differ. With the real
  // clock both attempts could fall in one second, and then t and the signature are equal (a flake, not a bug).
  const replayAt = Date.now() + 5000;
  await worker.runOnce(replayAt);
  const last = rx.hits.at(-1)!;
  assert.equal((JSON.parse(last.body) as { id: string }).id, m![1], "same id");
  const tOf = (h: unknown) => /(?:^|,)t=(\d+)/.exec(String(h))?.[1];
  assert.equal(tOf(last.headers["x-uplink-signature"]), String(Math.floor(replayAt / 1000)), "t is made at the replay");
  assert.notEqual(tOf(last.headers["x-uplink-signature"]), tOf(rx.hits[0]!.headers["x-uplink-signature"]), "fresh t");
  assert.notEqual(last.headers["x-uplink-signature"], rx.hits[0]!.headers["x-uplink-signature"], "fresh signature");
  assert.equal(verifyWebhook(SECRET_A, last.headers["x-uplink-signature"] as string, last.body, Math.floor(replayAt / 1000)), true);
  assert.equal(doctor(app.config, app.store).find((c) => c.name === "webhook a")!.level, "OK", "replayed and sent: nothing dead, not failing");
  assert.equal(cli(["webhook", "replay", m![1]!], e).code, 2, "only a dead event can be replayed");
  assert.equal(cli(["webhook", "replay", "nope"], e).code, 2);
  // A hook that works again but still has a dead event: WARN.
  up = false;
  await call((await shapes(t, app))[0]!.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "No", at: 2 }) });
  now = Date.now();
  for (let i = 0; i < 6; i++) {
    await worker.runOnce(now);
    now += 8000 * 1000;
  }
  up = true;
  assert.equal((await cliAsync(["webhook", "test", "a"], e)).code, 0);
  const c = doctor(app.config, app.store).find((x) => x.name === "webhook a")!;
  assert.equal(c.level, "WARN");
  assert.match(c.text, /^1 dead event\(s\) in the last 7 days -> uplink webhook dead --name a$/);
});

// ---------- payloads: the hostile fixture ----------

const HOME = { lat: 0.5, lon: 0.5 };
const FAR = { lat: 0.6, lon: 0.6 };
const HOSTILE_CONTEXT = {
  v: 1,
  net: { type: "wifi", ssid: "FakeNet", bssid: "00:00:5e:00:53:01", password: "NET-EXTRA-MARKER" },
  bt: { name: "FakeCar", event: "connected", device: "headset", state: "on", mac: "BT-EXTRA-MARKER" },
  route: { type: "carAudio", name: "FakeAudio", lat: 9.87654 },
  health: { steps_today: 1234, hr: 61, diagnosis: "HEALTH-EXTRA-MARKER" },
  note: { kind: "k", text: "NOTE-MARKER" },
  zz_unknown: { lat: 1.234567, text: "UNKNOWN-MARKER" },
};

for (const shapeName of ["root", "prod"] as const) {
  test(`payloads (${shapeName}): an allow-list per scope; extra keys, an unknown member and coordinates stay out`, async (t) => {
    const rx = await receiver(t);
    const { app, worker } = await setup(t,
      `  - {name: a, url: '${rx.url}/a', events: ['*']}\n` +
      `  - {name: b, url: '${rx.url}/b', events: ['*'], scopes: [location]}\n` +
      `  - {name: c, url: '${rx.url}/c', events: [context.changed], scopes: [location, health]}\n`);
    const shape = (await shapes(t, app)).find((s) => s.name === shapeName)!;
    const d = device(app);
    const send = async (item: unknown) => {
      const r = await call(shape.send, { method: "POST", headers: d.auth, body: JSON.stringify(item) });
      assert.deepEqual([r.status, r.body], [200, []]);
    };
    await send({ _type: "transition", tid: "au", tst: 1, event: "enter", desc: "Home", ...HOME });
    await send({
      _type: "transition", tid: "au", tst: 2, event: "leave", desc: "Home", ...FAR, acc: 5, batt: 80, SSID: "SSID-MARKER", BSSID: "BSSID-MARKER",
      secret_field: "TOP-EXTRA-MARKER", inregions: ["Home"], topic: "owntracks/x/y", context: HOSTILE_CONTEXT,
    });
    await worker.runOnce(Date.now());
    const a = bodies(rx.hits, "/a");
    const b = bodies(rx.hits, "/b");
    const c = bodies(rx.hits, "/c");
    // Hook a: no scope. No location.received; presence and context with names and times only.
    assert.deepEqual(a.map((x) => x.type).sort(), ["context.changed", "presence.changed"]);
    const aPresence = a.find((x) => x.type === "presence.changed")!;
    assert.deepEqual(Object.keys(aPresence).sort(), ["created_at", "data", "id", "type"]);
    assert.deepEqual(aPresence.data, { changed_at: aPresence.created_at });
    const aContext = a.find((x) => x.type === "context.changed")!;
    assert.deepEqual(aContext.data, { changed_at: aContext.created_at, members: ["net", "bt", "route", "health", "note", "zz_unknown"] });
    const aText = rx.hits.filter((h) => h.path === "/a").map((h) => h.body).join("");
    for (const marker of ["0.6", "FakeNet", "FakeCar", "1234", "MARKER", "Home"]) assert.ok(!aText.includes(marker), `hook a leaks ${marker}`);
    // Hook b: location scope.
    const bLoc = b.filter((x) => x.type === "location.received");
    assert.equal(bLoc.length, 2, "one event per request");
    assert.deepEqual(bLoc.map((x) => x.data), [
      { tid: "au", device_id: d.id, received_at: (bLoc[0]!.data as { received_at: string }).received_at,
        items: [{ _type: "transition", tid: "au", tst: 1, lat: 0.5, lon: 0.5, event: "enter", desc: "Home" }] },
      { tid: "au", device_id: d.id, received_at: (bLoc[1]!.data as { received_at: string }).received_at,
        items: [{ _type: "transition", tid: "au", tst: 2, lat: 0.6, lon: 0.6, acc: 5, batt: 80, inregions: ["Home"], event: "leave", desc: "Home" }] },
    ]);
    assert.deepEqual(b.find((x) => x.type === "presence.changed")!.data, { changed_at: aPresence.created_at, status: "away", previous: "home", place: null });
    const bCtx = b.find((x) => x.type === "context.changed")!.data as { values: unknown };
    assert.deepEqual(bCtx.values, {
      net: { type: "wifi", ssid: "FakeNet", bssid: "00:00:5e:00:53:01" },
      bt: { name: "FakeCar", event: "connected", device: "headset", state: "on" },
      route: { type: "carAudio", name: "FakeAudio" },
    }, "no health without the health scope; no unknown member; no extra keys");
    const bText = rx.hits.filter((h) => h.path === "/b").map((h) => h.body).join("");
    for (const marker of ["MARKER", "1.234567", "9.87654", "owntracks/"]) assert.ok(!bText.includes(marker), `hook b leaks ${marker}`);
    // Hook c: location + health. Health values, allow-listed.
    assert.deepEqual((c[0]!.data as { values: { health: unknown } }).values.health, { steps_today: 1234, hr: 61 });
    assert.ok(!rx.hits.filter((h) => h.path === "/c").map((h) => h.body).join("").includes("MARKER"));
    // The first transition: unknown -> home makes no presence.changed (spec 3.7).
    assert.equal(b.filter((x) => x.type === "presence.changed").length, 1);
  });

  test(`answer.received and upload.received (${shapeName}): ids and times only; one event per stored change`, async (t) => {
    const rx = await receiver(t);
    const { app, worker } = await setup(t, `  - {name: a, url: '${rx.url}/a', events: [answer.received, upload.received]}\n`);
    const shape = (await shapes(t, app)).find((s) => s.name === shapeName)!;
    insertAlert(app.store, { id: "al_q" });
    const d = device(app);
    for (let i = 0; i < 2; i++) {
      const r = await call(shape.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "Secret choice text", at: 7 }) });
      assert.equal(r.status, 200);
    }
    const up = await call(shape.leaf("upload"), { method: "POST", headers: { ...d.auth, "X-Upload-Name": "private-name.gpx", "X-Upload-Instructions": "INSTR-MARKER" }, body: "UPLOAD-CONTENT-MARKER" });
    assert.equal(up.status, 200);
    await worker.runOnce(Date.now());
    const got = bodies(rx.hits, "/a");
    assert.deepEqual(got.map((x) => x.type), ["answer.received", "upload.received"], "a retried answer makes no second event");
    const seq = (app.store.db.prepare("SELECT seq FROM answers").get() as { seq: number }).seq;
    assert.deepEqual(got[0]!.data, { alert_id: "al_q", answer_seq: seq, at: 7 });
    const u = app.store.db.prepare("SELECT id, received_at FROM uploads").get() as { id: string; received_at: string };
    assert.deepEqual(got[1]!.data, { upload_id: u.id, device_id: d.id, received_at: u.received_at });
    // Structural (not a search for a short string in text that holds random ids): each body is exactly
    // {id, type, created_at, data}, and `data` is asserted in full above.
    for (const h of rx.hits) {
      const b = JSON.parse(h.body) as Record<string, unknown>;
      assert.deepEqual(Object.keys(b).sort(), ["created_at", "data", "id", "type"]);
      assert.match(b.id as string, /^evt_[0-9a-z]{20}$/);
    }
    // The leak markers are upper case or have a space or a hyphen, so no lower-case id or ISO time can hold one.
    const text = rx.hits.map((h) => h.body).join("");
    for (const marker of ["Secret choice", "private-name", "INSTR-MARKER", "UPLOAD-CONTENT-MARKER"]) assert.ok(!text.includes(marker), marker);
  });
}

test("no hook, no outbox row; a hook not subscribed gets nothing", async (t) => {
  const rx = await receiver(t);
  const { app, worker } = await setup(t, `  - {name: a, url: '${rx.url}/a', events: [upload.received]}\n`);
  insertAlert(app.store, { id: "al_q" });
  const d = device(app);
  await call((await shapes(t, app))[0]!.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "Yes", at: 1 }) });
  assert.equal((app.store.db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n, 0);
  assert.equal(await worker.runOnce(Date.now()), 0);
  assert.equal(rx.hits.length, 0);
});



test("each guard alone: wants() and locationReceived() keep position data from a hook without the scope; stale health stays out", () => {
  const hook = (events: string[], scopes: ("location" | "health")[] = []) => ({ name: "x", url: "https://h.example.com", events, scopes });
  assert.equal(wants(hook(["*"]), "location.received"), false, "* without the location scope");
  assert.equal(wants(hook(["*"], ["location"]), "location.received"), true);
  assert.equal(wants(hook(["*"]), "test.ping"), false, "* never means test.ping");
  assert.equal(wants(hook(["*"]), "answer.received"), true);
  assert.equal(locationReceived([], { tid: "au", device_id: "dev_x", received_at: "t", items: [{ lat: 0.5 }] }), null);
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  const state = (age_s: number) => ({ v: 1 as const, tid: "au", updated_at: null, members: {
    health: { value: { hr: 61 }, received_at: new Date(now - age_s * 1000).toISOString(), tst: null },
  } });
  assert.deepEqual(contextChanged(["health"], { changed_at: "c", names: ["health"], state: state(60) }, now), { changed_at: "c", members: ["health"], values: { health: { hr: 61 } } });
  assert.deepEqual(contextChanged(["health"], { changed_at: "c", names: ["health"], state: state(2 * 3600 + 1) }, now), { changed_at: "c", members: ["health"] }, "older than 2 h: hidden");
});

import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { connect, createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { ApnsSender, isDeadToken, JWT_REUSE_MS, loadKey, MAX_TRIES } from "../src/apns.ts";
import { loadConfig } from "../src/config.ts";
import { dbPath, openDb } from "../src/db.ts";
import { LOCK_SCREEN, Pusher } from "../src/push.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { DEFAULT_AGENT_SCOPES } from "../src/tokens.ts";
import { call, tempDir, testEnv } from "./helpers.ts";

// S4 push (spec 2.11), against a fake APNs (HTTP/2, h2c on a free port).

type Seen = { origin: string; path: string; headers: Record<string, string>; body: Record<string, unknown> };

async function fakeApns(t: { after: (fn: () => unknown) => void }, script: (n: number, path: string) => { status: number; reason?: string } = () => ({ status: 200 })) {
  const seen: Seen[] = [];
  let n = 0;
  const server: Http2Server = createServer();
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (c: string) => (body += c));
    stream.on("end", () => {
      const path = String(headers[":path"]);
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) if (!k.startsWith(":")) h[k] = String(v);
      seen.push({ origin: String(headers["x-test-origin"] ?? ""), path, headers: h, body: JSON.parse(body || "{}") });
      const r = script(++n, path);
      stream.respond({ ":status": r.status });
      stream.end(r.reason ? JSON.stringify({ reason: r.reason }) : "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origins: string[] = [];
  const connector = (origin: string) => {
    origins.push(origin);
    return connect(url);
  };
  return { seen, connector, origins };
}

const HOSTS = { production: "https://prod.apns.example.com", sandbox: "https://sandbox.apns.example.com" };

function makeKey(dir: string, mode = 0o600) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const path = join(dir, "test-apns.p8");
  writeFileSync(path, pem);
  chmodSync(path, mode);
  return { path, pem, publicKey };
}

async function setup(t: Parameters<typeof tempDir>[0] & { after: (fn: () => unknown) => void }, yaml = "version: 1\n", opts: { keyMode?: number; script?: (n: number, p: string) => { status: number; reason?: string } } = {}) {
  const dir = tempDir(t);
  const key = makeKey(dir, opts.keyMode);
  const env = testEnv(dir, { UPLINK_APNS_KEY_FILE: key.path, UPLINK_APNS_KEY_ID: "TESTKEYID1", UPLINK_APNS_TEAM_ID: "TESTTEAM01", UPLINK_APNS_BUNDLE_ID: "com.example.uplink" }, yaml);
  const config = loadConfig(env);
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  const apns = await fakeApns(t, opts.script);
  const logs: string[] = [];
  const log = (tag: string, m: string) => logs.push(`[${tag}] ${m}`);
  const push = new Pusher(store.db, config, log, { connector: apns.connector, hosts: HOSTS, backoffMs: 5 });
  const server = createApp({ config, store, log, startedAt: Date.now(), push });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (push.close(), server.closeAllConnections(), server.close(() => (store.db.close(), r())))));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The agent.token security alert of addAgent (S6a) is not pushed here: these tests count the agent's own pushes.
  // security.test.ts covers security alerts.
  const agent = (name = "bot") => {
    const sink = store.alertSink;
    store.alertSink = null;
    const token = store.addAgent(name, DEFAULT_AGENT_SCOPES, false, 90);
    store.drainAlerts();
    store.alertSink = sink;
    return { Authorization: `Bearer ${token}` };
  };
  const addPhone = (token: string, environment = "production", bundle = "com.example.uplink") => {
    const d = store.addDevice(`Phone ${token.slice(0, 4)}`, token.slice(0, 2));
    store.db.prepare("INSERT INTO push_devices (token, device_id, environment, bundle, device, platform, registered_at, last_seen, active) VALUES (?, ?, ?, ?, 'au', 'ios', ?, ?, 1)").run(
      token, d.id, environment, bundle, new Date().toISOString(), new Date().toISOString(),
    );
    return d;
  };
  return { url, store, config, apns, logs, key, agent, addPhone, push };
}

const post = (url: string, h: Record<string, string>, body: unknown) => call(url, { method: "POST", headers: h, body: JSON.stringify(body) });

test("lock screen names the event kind only; no agent text, id or choices on it; mutable-content off; thread-id is the channel", async (t) => {
  const s = await setup(t, "version: 1\nalerts: {default_choices: [Yes, No]}\n");
  s.addPhone("aa".repeat(32));
  const h = s.agent();
  const secret = "Meet at 12 Example Street, heart rate 140";
  const n = await post(s.url + "/api/v1/notify", h, { title: "Private title", body: secret, level: "time-sensitive" });
  assert.equal((n.body as { push: string }).push, "sent");
  await post(s.url + "/api/v1/ask", h, { question: `${secret}?`, choices: ["Yes", "No"] });
  await post(s.url + "/api/v1/ask", h, { question: "Other?", choices: ["A", "B"] });
  assert.equal(s.apns.seen.length, 3);
  const [p1, p2, p3] = s.apns.seen.map((x) => x.body as { aps: Record<string, unknown>; uplink: Record<string, unknown> });
  assert.deepEqual(p1?.aps.alert, { title: "Uplink", body: LOCK_SCREEN.notify });
  assert.deepEqual(p2?.aps.alert, { title: "Uplink", body: LOCK_SCREEN.question });
  assert.equal(p1?.aps["interruption-level"], "time-sensitive");
  assert.equal(p2?.aps.category, "UPLINK_CHOICE", "choices equal the defaults: stored buttons");
  assert.equal(p3?.aps.category, undefined, "other choices: no category");
  for (const p of [p1, p2, p3]) {
    assert.equal(p?.aps["thread-id"], "alerts");
    assert.equal(p?.aps["mutable-content"], undefined);
    assert.equal(p?.uplink.choices, undefined, "never uplink.choices (4.6 #5)");
    assert.deepEqual(Object.keys(p?.aps.alert as object).sort(), ["body", "title"]);
  }
  const all = JSON.stringify(s.apns.seen.map((x) => x.body));
  for (const leak of ["Example Street", "140", "Private title", "Other?"]) assert.ok(!all.includes(leak), leak);
});

test("APNs request: JWT (kid, iss, ES256) verifies; topic = bundle id; host by environment; only matching bundle and active devices", async (t) => {
  const s = await setup(t);
  s.addPhone("aa".repeat(32), "production");
  s.addPhone("bb".repeat(32), "development");
  s.addPhone("cc".repeat(32), "sandbox");
  s.addPhone("dd".repeat(32), "production", "com.example.other");
  const off = s.addPhone("ee".repeat(32), "production");
  s.store.db.prepare("UPDATE push_devices SET active = 0 WHERE device_id = ?").run(off.id);
  await post(s.url + "/api/v1/notify", s.agent(), { body: "x" });
  assert.deepEqual(s.apns.seen.map((x) => x.path.slice(10, 12)).sort(), ["aa", "bb", "cc"]);
  assert.deepEqual([...new Set(s.apns.origins)].sort(), [HOSTS.production, HOSTS.sandbox].sort());
  const req = s.apns.seen[0] as Seen;
  assert.equal(req.headers["apns-topic"], "com.example.uplink");
  assert.equal(req.headers["apns-push-type"], "alert");
  const [head, claims, sig] = (req.headers.authorization as string).replace(/^bearer /, "").split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(Buffer.from(head, "base64url").toString()), { alg: "ES256", kid: "TESTKEYID1" });
  assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TESTTEAM01");
  assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: s.key.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
});

test("one JWT for 50 minutes, then a new one", async (t) => {
  const dir = tempDir(t);
  const key = makeKey(dir);
  const sender = new ApnsSender({ keyFile: key.path, keyId: "K", teamId: "T", topic: "b" });
  const t0 = Date.parse("2026-12-12T12:00:00Z");
  const a = sender.token(t0);
  assert.equal(sender.token(t0 + JWT_REUSE_MS - 1000), a);
  assert.notEqual(sender.token(t0 + JWT_REUSE_MS), a);
});

test("the key: refused when wider than 0600 (push off); key bytes never in a log line or an error text", async (t) => {
  const s = await setup(t, "version: 1\n", { keyMode: 0o644 });
  s.addPhone("aa".repeat(32));
  const r = await post(s.url + "/api/v1/notify", s.agent(), { body: "x" });
  assert.equal((r.body as { push: string }).push, "push_off", "fail closed");
  assert.equal(s.apns.seen.length, 0);
  assert.ok(s.logs.some((l) => l.includes("mode 644")), s.logs.join("\n"));
  assert.throws(() => loadKey(s.key.path), /mode 644; it must be 600/);
  const keyBody = s.key.pem.split("\n").slice(1, -2).join("");
  let err = "";
  try {
    loadKey(s.key.path);
  } catch (e) {
    err = (e as Error).message;
  }
  for (const chunk of [keyBody.slice(0, 24), keyBody.slice(24, 48)]) {
    assert.ok(!s.logs.join("\n").includes(chunk), "key bytes in a log line");
    assert.ok(!err.includes(chunk), "key bytes in an error text");
  }
  // Positive control: at 0600 the same key loads, and the log names the key id only.
  const ok = await setup(t);
  ok.addPhone("aa".repeat(32));
  await post(ok.url + "/api/v1/notify", ok.agent(), { body: "x" });
  assert.ok(ok.logs.some((l) => l.includes("apns on key_id=TESTKEYID1")));
  const okBody = ok.key.pem.split("\n").slice(1, -2).join("");
  assert.ok(!ok.logs.join("\n").includes(okBody.slice(0, 24)));
});

test("a file that is not a key: the error names the path, never the file's bytes", async (t) => {
  const dir = tempDir(t);
  const p = join(dir, "not-a-key.p8");
  writeFileSync(p, "-----BEGIN PRIVATE KEY-----\nSECRETMARKERnotreallyakeyAAAA\n-----END PRIVATE KEY-----\n");
  chmodSync(p, 0o600);
  let msg = "";
  try {
    loadKey(p);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert.equal(msg, `${p} is not a valid .p8 key`);
  assert.ok(!msg.includes("SECRETMARKER"));
});

test("dead token (410 or BadDeviceToken): the device goes inactive and gets no more pushes", async (t) => {
  const s = await setup(t, "version: 1\n", { script: (_n, path) => (path.includes("aa".repeat(32)) ? { status: 410, reason: "Unregistered" } : { status: 200 }) });
  s.addPhone("aa".repeat(32));
  s.addPhone("bb".repeat(32));
  const h = s.agent();
  assert.equal(((await post(s.url + "/api/v1/notify", h, { body: "1" })).body as { push: string }).push, "sent");
  const row = s.store.db.prepare("SELECT active, inactive_reason FROM push_devices WHERE token = ?").get("aa".repeat(32)) as { active: number; inactive_reason: string };
  assert.deepEqual([row.active, row.inactive_reason], [0, "Unregistered"]);
  await post(s.url + "/api/v1/notify", h, { body: "2" });
  assert.equal(s.apns.seen.filter((x) => x.path.includes("aa".repeat(32))).length, 1, "no second push to the dead token");
  assert.ok(isDeadToken(400, "BadDeviceToken") && isDeadToken(410, null) && !isDeadToken(400, "BadTopic") && !isDeadToken(503, null));
});

test("a busy APNs (503) is tried at most 3 times with backoff; then failed", async (t) => {
  const s = await setup(t, "version: 1\n", { script: () => ({ status: 503, reason: "ServiceUnavailable" }) });
  s.addPhone("aa".repeat(32));
  const r = await post(s.url + "/api/v1/notify", s.agent(), { body: "x" });
  assert.equal(MAX_TRIES, 3);
  assert.deepEqual([(r.body as { push: string }).push, s.apns.seen.length], ["failed", 3], "3 tries, not more (the literal, not the constant)");
  const b = await setup(t, "version: 1\n", { script: (n) => (n < 3 ? { status: 503 } : { status: 200 }) });
  b.addPhone("aa".repeat(32));
  const r2 = await post(b.url + "/api/v1/notify", b.agent(), { body: "x" });
  assert.deepEqual([(r2.body as { push: string }).push, b.apns.seen.length], ["sent", 3]);
});

test("push_off without a key; no_device with a key and no device", async (t) => {
  const dir = tempDir(t);
  const { startApp } = await import("./helpers.ts");
  const app = await startApp(t, testEnv(dir));
  const r = await post(app.url + "/api/v1/notify", { Authorization: `Bearer ${app.store.addAgent("w", DEFAULT_AGENT_SCOPES, false, 90)}` }, { body: "x" });
  assert.equal((r.body as { push: string }).push, "push_off");
  const s = await setup(t);
  const r2 = await post(s.url + "/api/v1/notify", s.agent(), { body: "x" });
  assert.equal((r2.body as { push: string }).push, "no_device");
});

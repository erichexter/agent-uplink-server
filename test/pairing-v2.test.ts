import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { getApproval } from "../src/approvals.ts";
import { deleteSpentPngs, pairClientAddress, PAIR_CODE_TTL_MS, PairRateLimiter } from "../src/pairing.ts";
import { pngPathProblem, TMPFS_MAGIC } from "../src/s6-cli.ts";
import { route } from "../src/server.ts";
import { hashToken } from "../src/tokens.ts";
import { call, cli, device, shapes, startApp, startStripProxy, stubRes, tempDir, testEnv, type Running } from "./helpers.ts";
import { auditEventsOf, code, decisionBody, newKey, pairWith, phone, postDecision, securityAlerts } from "./s6-helpers.ts";

// Spec 5.6 pairing v2 and R13 POST /pair.

const V2 = "version: 1\npairing: {link_version: 2}\nalerts: {default_choices: [Yes, No]}\n";
function offCurve(): string {
  const raw = Buffer.from(newKey().pub, "base64");
  raw[64] = (raw[64] as number) ^ 1;
  return raw.toString("base64");
}

const codeRow = (app: Running, c: string) =>
  app.store.db.prepare("SELECT kind, used_at, voided_at, used_device_id FROM pair_codes WHERE sha256 = ?").get(hashToken(c)) as
    { kind: string; used_at: string | null; voided_at: string | null; used_device_id: string | null };

test("R13 first code: 200 with the device token and key_fp; the device is active and keyed; both shapes and /location/pair", async (t) => {
  const app = await startApp(t);
  const sh = await shapes(t, app);
  const bases = [app.url, sh[1]?.base as string, `${app.url}/location`, `${sh[1]?.base}/location`];
  let n = 0;
  for (const base of bases) {
    const tid = `t${n++}`;
    // One live code at a time: revoke the last device, so each one is `first` again.
    for (const d of app.store.listDevices()) if (d.state !== "revoked") app.store.revokeDevice(d.id);
    const r = await pairWith(app, code(app, "first", { name: "Test iPhone", tid }), base, "Sam iPhone");
    assert.equal(r.status, 200, `${base} ${JSON.stringify(r.body)}`);
    assert.deepEqual(Object.keys(r.body).sort(), ["cosign_approval_id", "device_id", "key_fp", "ok", "state", "token"]);
    assert.equal(r.body.state, "active");
    assert.equal(r.body.cosign_approval_id, null);
    assert.match(r.body.token as string, /^upd_[A-Za-z0-9_-]{43}$/);
    assert.match(r.body.device_id as string, /^dev_[0-9a-z]{20}$/);
    assert.match(r.body.key_fp as string, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    const d = app.store.db.prepare("SELECT name, tid, state, std_pub, bio_pub FROM devices WHERE id = ?").get(r.body.device_id as string);
    assert.deepEqual({ ...d }, { name: "Sam iPhone", tid, state: "active", std_pub: r.std.pub, bio_pub: r.bio.pub });
    const alerts = await call(`${app.url}/alerts`, { headers: { Authorization: `Bearer ${r.body.token}` } });
    assert.equal(alerts.status, 200, "the token works");
  }
  const paired = auditEventsOf(app, "device.paired");
  assert.equal(paired.length, 4);
  assert.deepEqual(Object.keys(paired[0]?.data ?? {}).sort(), ["bio_pub", "cosign_approval_id", "key_fp", "kind", "name", "std_pub"]);
  assert.ok(securityAlerts(app).some((a) => a.body === "New device paired: Sam iPhone"));
});

test("pair code: stored as SHA-256 only, single use, marked used with the device in one transaction", async (t) => {
  const app = await startApp(t);
  const c = code(app);
  const row = app.store.db.prepare("SELECT * FROM pair_codes").get() as Record<string, unknown>;
  assert.equal(row.sha256, hashToken(c));
  assert.ok(!Object.values(row).some((v) => typeof v === "string" && v.includes(c.slice(4))), "no plaintext in the row");
  assert.match(c, /^upp_[A-Za-z0-9_-]{43}$/);
  const a = await pairWith(app, c);
  assert.equal(a.status, 200);
  assert.deepEqual([codeRow(app, c).used_device_id], [a.body.device_id], "used by that device, in the same transaction");
  const again = await pairWith(app, c);
  assert.deepEqual([again.status, again.body], [403, { error: "pair code used" }]);
  assert.equal(app.store.listDevices().length, 1, "no second device");
  // The whole database file never holds the code.
  app.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(!readFileSync(`${app.config.env.dataDir}/uplink.db`).includes(Buffer.from(c)));
});

test("pair code: valid 15 minutes; expired 403; unknown 403; the code is checked before any key work", async (t) => {
  const app = await startApp(t);
  assert.equal(PAIR_CODE_TTL_MS, 15 * 60_000);
  const old = code(app, "first", { nowMs: Date.now() - 15 * 60_000 - 1000 });
  assert.deepEqual((await pairWith(app, old)).body, { error: "pair code expired" });
  const unknown = "upp_" + "A".repeat(43);
  assert.deepEqual((await pairWith(app, unknown)).body, { error: "bad pair code" });
  // Bad keys with a bad code: the code answers first (403), the keys are never looked at.
  const bad = await call(`${app.url}/pair`, { method: "POST", body: JSON.stringify({ pair_code: unknown, std_pub: "x", bio_pub: "x" }) });
  assert.deepEqual([bad.status, bad.body], [403, { error: "bad pair code" }]);
  // A good code with bad keys: 400 bad key, and the code is NOT spent.
  const good = code(app, "first", { nowMs: Date.now() - 14 * 60_000 });
  const k = newKey();
  for (const body of [
    { pair_code: good, std_pub: k.pub, bio_pub: k.pub }, // the two keys must differ
    { pair_code: good, std_pub: k.pub, bio_pub: Buffer.from(k.pub, "base64").subarray(0, 33).toString("base64") },
    { pair_code: good, std_pub: k.pub },
    { pair_code: good, std_pub: k.pub, bio_pub: offCurve() }, // 65 bytes, 0x04, not on the curve
  ]) {
    const r = await call(`${app.url}/pair`, { method: "POST", body: JSON.stringify(body) });
    assert.deepEqual([r.status, r.body], [400, { error: "bad key" }]);
  }
  assert.equal(codeRow(app, good).used_at, null);
  const bj = await call(`${app.url}/pair`, { method: "POST", body: "{not json" });
  assert.deepEqual([bj.status, bj.body], [400, { error: "bad json" }]);
  assert.equal((await pairWith(app, good)).status, 200, "14 minutes old still works");
  // A failure waits in the tarpit.
  const t0 = Date.now();
  await pairWith(app, unknown);
  assert.ok(Date.now() - t0 >= 240, "tarpit");
});

test("pair code: the compare-and-set marks a code used once; a failure after it rolls the whole pairing back", async (t) => {
  const app = await startApp(t);
  const { checkPairCode, useCode } = await import("../src/pairing.ts");
  const c = code(app);
  const row = checkPairCode(app.store, c);
  assert.ok(row.ok);
  const dev = app.store.addDevice("Holder", "h1").id;
  assert.equal(app.store.transaction(() => useCode(app.store, row.row.id, dev, Date.now())), true);
  assert.equal(app.store.transaction(() => useCode(app.store, row.row.id, dev, Date.now())), false, "a second use loses the CAS");
  assert.deepEqual(checkPairCode(app.store, c), { ok: false, error: "pair code used" });
  // Same transaction: make the token insert fail after the code was marked used. Nothing may stay.
  const c2 = code(app, "first", { tid: "h2" });
  app.store.db.exec("CREATE TRIGGER no_tokens BEFORE INSERT ON tokens BEGIN SELECT RAISE(ABORT, 'test'); END");
  const before = app.store.listDevices().length;
  const r = await pairWith(app, c2);
  assert.equal(r.status, 500);
  app.store.db.exec("DROP TRIGGER no_tokens");
  assert.equal(codeRow(app, c2).used_at, null, "the code is not spent");
  assert.equal(app.store.listDevices().length, before, "no device");
  assert.equal((await pairWith(app, c2)).status, 200, "and it still works");
});

test("recover steps (unit): every device revoked with tokens, push tokens and keys; every other code voided", async (t) => {
  const app = await startApp(t);
  const { recoverInTx } = await import("../src/pairing.ts");
  const a = await phone(app, "One", "au");
  app.store.db.prepare("INSERT INTO push_devices (token, device_id, environment, bundle, registered_at, last_seen) VALUES (?, ?, 'production', 'b', 'x', 'x')").run("d".repeat(64), a.id);
  const open = code(app, "add", { tid: "o1" });
  assert.equal(app.store.transaction(() => recoverInTx(app.store, Date.now())), 1);
  assert.notEqual(codeRow(app, open).voided_at, null, "recover voids the open codes itself");
  assert.equal((app.store.db.prepare("SELECT count(*) AS n FROM tokens WHERE kind = 'device' AND revoked_at IS NULL").get() as { n: number }).n, 0);
  assert.equal((app.store.db.prepare("SELECT active FROM push_devices").get() as { active: number }).active, 0);
  const d = app.store.db.prepare("SELECT state, std_pub, bio_pub FROM devices WHERE id = ?").get(a.id);
  assert.deepEqual({ ...d }, { state: "revoked", std_pub: null, bio_pub: null });
  assert.equal(auditEventsOf(app, "recover").length, 1);
});

test("one live code at a time: a success voids every other outstanding code", async (t) => {
  const app = await startApp(t);
  const a = code(app, "first", { tid: "a1" });
  const b = code(app, "first", { tid: "b1" });
  const pd = device(app, "Old phone", "zz"); // a Phase-1 device
  const up = code(app, "upgrade", { deviceId: pd.id, tid: "zz" });
  assert.equal((await pairWith(app, a)).status, 200);
  assert.notEqual(codeRow(app, b).voided_at, null);
  assert.deepEqual((await pairWith(app, b)).body, { error: "pair code expired" });
  assert.deepEqual((await pairWith(app, up)).body, { error: "pair code expired" });
});

test("add: a second device waits for a Face ID co-sign; it sees only its own co-sign request", async (t) => {
  const app = await startApp(t);
  const first = await phone(app, "Sam iPhone", "au");
  const other = (await import("./s6-helpers.ts")).approval(app, { summary: "Agent secret summary" });
  const second = await phone(app, "Sam iPad", "ip");
  assert.equal(second.state, "pending_cosign");
  const ap = getApproval(app.store.db, second.cosign as string);
  assert.ok(ap);
  assert.deepEqual(
    { requested_by: ap.requested_by, action_key: ap.action_key, risk: ap.risk, require_biometric: ap.require_biometric, summary: ap.summary },
    { requested_by: "uplink", action_key: "uplink.device.add", risk: "high", require_biometric: 1, summary: "Add device: Sam iPad?" },
  );
  assert.equal(Date.parse(ap.expires_at) - Date.parse(ap.created_at), 900_000);
  assert.ok(ap.details.includes(second.key_fp), "details carry the new key fingerprint");
  for (const shape of await shapes(t, app)) {
    const mine = await call(shape.leaf("approvals"), { headers: second.auth });
    assert.equal(mine.status, 200, shape.name);
    assert.deepEqual((mine.body as { approvals: { id: string }[] }).approvals.map((a) => a.id), [second.cosign], "not the agent's approval");
    for (const leaf of ["alerts", "audit", `approvals/${other.id}`]) {
      const r = await call(shape.leaf(leaf), { headers: second.auth });
      assert.deepEqual([r.status, r.body], [403, { error: "device waits for approval on your other device" }], leaf);
    }
    const all = await call(shape.leaf("approvals"), { headers: first.auth });
    assert.deepEqual((all.body as { approvals: { id: string }[] }).approvals.map((a) => a.id).sort(), [other.id, second.cosign].sort());
  }
  // The first device approves with Face ID (bio): the second becomes active.
  const view = (await call(`${app.url}/approvals/${second.cosign}`, { headers: first.auth })).body as { approval: { id: string; nonce: string; content_sha256: string } };
  const r = await postDecision(app.url, first, second.cosign as string, decisionBody(first, view.approval));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((app.store.db.prepare("SELECT state FROM devices WHERE id = ?").get(second.id) as { state: string }).state, "active");
  assert.equal((await call(`${app.url}/alerts`, { headers: second.auth })).status, 200);
  assert.equal(auditEventsOf(app, "device.activated").length, 1);
  assert.ok(securityAlerts(app).some((a) => a.body === "Device approved: Sam iPad"));
});

test("add: co-sign deny or expiry revokes the new device; a `first` code used after a keyed device exists needs a co-sign", async (t) => {
  const app = await startApp(t);
  const first = await phone(app, "Sam iPhone", "au");
  const denied = await phone(app, "Stranger", "s1");
  const v = getApproval(app.store.db, denied.cosign as string) as { id: string; nonce: string; content_sha256: string };
  const r = await postDecision(app.url, first, v.id, decisionBody(first, v, { decision: "deny", key: "std" }));
  assert.equal(r.status, 200);
  assert.equal((await call(`${app.url}/alerts`, { headers: denied.auth })).status, 401, "revoked");
  const row = app.store.db.prepare("SELECT state, std_pub FROM devices WHERE id = ?").get(denied.id) as { state: string; std_pub: string | null };
  assert.deepEqual({ ...row }, { state: "revoked", std_pub: null });

  const late = await pairWith(app, code(app, "first", { tid: "s2" }));
  assert.equal(late.body.state, "pending_cosign", "a stale `first` code is treated as `add`");
  const { expireDue } = await import("../src/approvals.ts");
  assert.equal(expireDue(app.store, Date.now() + 901_000), 1);
  const st = app.store.db.prepare("SELECT state FROM devices WHERE id = ?").get(late.body.device_id as string) as { state: string };
  assert.equal(st.state, "revoked", "co-sign expired: revoked");
  assert.equal(auditEventsOf(app, "device.revoked").length, 2);
});

test("upgrade: a Phase-1 device gets keys and a new token; the old token stops", async (t) => {
  const app = await startApp(t);
  const old = device(app, "Old iPhone", "au");
  const r = await pairWith(app, code(app, "upgrade", { deviceId: old.id, name: "Old iPhone", tid: "au" }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.device_id, old.id);
  assert.equal(r.body.state, "active", "no other keyed device");
  assert.equal((await call(`${app.url}/alerts`, { headers: old.auth })).status, 401, "old token revoked");
  assert.equal((await call(`${app.url}/alerts`, { headers: { Authorization: `Bearer ${r.body.token}` } })).status, 200);
  // With another keyed device, an upgrade waits for a co-sign.
  const p1 = device(app, "Second old", "x2");
  const r2 = await pairWith(app, code(app, "upgrade", { deviceId: p1.id, name: "Second old", tid: "x2" }));
  assert.equal(r2.body.state, "pending_cosign");
  assert.match(r2.body.cosign_approval_id as string, /^ap_/);
});

test("recover: one transaction revokes every device, its push tokens and keys, voids every code; audit `recover` + security alert", async (t) => {
  const app = await startApp(t);
  const a = await phone(app, "Lost iPhone", "au");
  const legacy = device(app, "Legacy", "lg");
  app.store.db.prepare("INSERT INTO push_devices (token, device_id, environment, bundle, registered_at, last_seen) VALUES (?, ?, 'production', 'b', 'x', 'x')").run("a".repeat(64), a.id);
  const pending = code(app, "add", { tid: "q1" });
  const rec = code(app, "recover", { name: "New iPhone", tid: "au" });
  const r = await pairWith(app, rec);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, "active");
  for (const tok of [a.auth, legacy.auth]) assert.equal((await call(`${app.url}/alerts`, { headers: tok })).status, 401);
  const rows = app.store.db.prepare("SELECT id, state, std_pub, bio_pub FROM devices WHERE id != ?").all(r.body.device_id as string) as { state: string; std_pub: string | null }[];
  assert.ok(rows.length === 2 && rows.every((d) => d.state === "revoked" && d.std_pub === null));
  assert.equal((app.store.db.prepare("SELECT active FROM push_devices").get() as { active: number }).active, 0);
  assert.notEqual(codeRow(app, pending).voided_at, null);
  const ev = auditEventsOf(app).map((e) => e.event);
  assert.ok(ev.indexOf("recover") >= 0 && ev.indexOf("recover") < ev.lastIndexOf("device.paired"), "recover, then the new device");
  assert.ok(securityAlerts(app).some((x) => x.body === "Recovery: every device was removed"));
});

test("R13 rate limit: 10 per minute per address, failed and successful alike; over it 429 and nothing is checked", async (t) => {
  const app = await startApp(t);
  const good = code(app, "first", { tid: "g1" });
  assert.equal((await pairWith(app, good)).status, 200, "a success counts too");
  for (let i = 0; i < 9; i++) assert.equal((await pairWith(app, "upp_" + "B".repeat(43))).status, 403);
  const valid = code(app, "add", { tid: "g2" });
  const over = await pairWith(app, valid);
  assert.deepEqual([over.status, over.body], [429, { error: "rate limited" }]);
  assert.equal(codeRow(app, valid).used_at, null, "nothing was checked or spent");
  // Through the local proxy, the forwarded address is the bucket (another client is not blocked).
  const proxy = await startStripProxy(t, app.url);
  assert.equal((await pairWith(app, valid, `${proxy}/uplink`)).status, 200);
});

test("R13 rate limit: a forwarded header from a non-local peer is ignored; it cannot pick its own bucket", async (t) => {
  const stub = (remoteAddress: string, xff?: string) => ({ socket: { remoteAddress }, headers: xff ? { "x-forwarded-for": xff } : {} }) as unknown as IncomingMessage;
  // The local proxy APPENDS the real address: the LAST entry counts; the first is whatever the client sent.
  assert.equal(pairClientAddress(stub("127.0.0.1", "198.51.100.9, 100.64.1.2")), "100.64.1.2");
  assert.equal(pairClientAddress(stub("127.0.0.1", "100.64.1.2, 10.0.0.1")), "10.0.0.1");
  assert.equal(pairClientAddress(stub("::1", "100.64.1.3")), "100.64.1.3");
  assert.equal(pairClientAddress(stub("::ffff:127.0.0.1", "100.64.1.4")), "100.64.1.4");
  assert.equal(pairClientAddress(stub("192.0.2.7", "100.64.1.2")), "192.0.2.7");
  assert.equal(pairClientAddress(stub("172.17.0.1", "100.64.1.2")), "172.17.0.1", "a bridge gateway is not the local proxy");
  // Through the router: 11 requests from one non-local peer, each with a new spoofed header.
  const app = await startApp(t);
  const statuses: number[] = [];
  const ctx = { config: app.config, store: app.store, log: () => {}, startedAt: 0 };
  for (let i = 0; i < 11; i++) {
    const req = Object.assign(Readable.from([Buffer.from("[]")]), {
      socket: { remoteAddress: "192.0.2.7" }, headers: { "x-forwarded-for": `198.51.100.${i}`, "content-type": "application/json" }, method: "POST", url: "/pair",
    }) as unknown as IncomingMessage;
    const { res, out } = stubRes();
    await new Promise<void>((resolve) => {
      (res as unknown as { end: (b?: string) => void }).end = (b?: string) => {
        out.body = b ?? "";
        resolve();
      };
      route(req, res, ctx);
    });
    statuses.push(out.status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(400), 429]);
});

test("R13 rate limit through the local proxy: a client-sent first X-Forwarded-For entry cannot pick the bucket", async (t) => {
  const app = await startApp(t);
  // A proxy like Tailscale Serve (Go ReverseProxy): it APPENDS the real client address to the client's header.
  const { createServer, request } = await import("node:http");
  const proxy = createServer((req, res) => {
    const sent = req.headers["x-forwarded-for"];
    const headers = { ...req.headers, "x-forwarded-for": sent ? `${sent}, 100.64.7.7` : "100.64.7.7" };
    const up = request(app.url + (req.url ?? "/"), { method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (proxy.closeAllConnections(), proxy.close(() => r()))));
  const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) {
    const r = await call(`${base}/pair`, { method: "POST", headers: { "X-Forwarded-For": `198.51.100.${i}` }, body: "[]" });
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(400), 429], "one bucket: the appended address");
  // Another real client (direct, 127.0.0.1) still has its own bucket.
  assert.equal((await call(`${app.url}/pair`, { method: "POST", body: "[]" })).status, 400);
});

test("rate limiter window: the 11th in 60 s is refused; after the window it works again; Retry-After", () => {
  const l = new PairRateLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < 10; i++) assert.equal(l.take("a", t0 + i).ok, true);
  const r = l.take("a", t0 + 10);
  assert.equal(r.ok, false);
  assert.ok(r.retryAfterS > 0 && r.retryAfterS <= 60);
  assert.equal(l.take("b", t0 + 10).ok, true, "per address");
  assert.equal(l.take("a", t0 + 60_001).ok, true);
});

// ---------- the CLI (v2 links) ----------

function parseLink(link: string): Record<string, string> {
  assert.match(link, /^agentuplink:\/\/setup\?/);
  return Object.fromEntries(new URLSearchParams(link.slice("agentuplink://setup?".length)));
}

test("pair (v2): the link holds `pair`, never `token`; SetupLink.make order then pair; --show-token prints the code", (t) => {
  const env = testEnv(tempDir(t), {}, V2);
  const r = cli(["pair", "--name", "Test iPhone", "--print-link-only"], env);
  assert.equal(r.code, 0, r.stderr);
  const q = parseLink(r.stdout.trim());
  assert.deepEqual(Object.keys(q), ["target", "url", "tid", "push_url", "config", "choices", "pair"]);
  assert.equal(q.token, undefined);
  assert.match(q.pair as string, /^upp_[A-Za-z0-9_-]{43}$/);
  const s = cli(["pair", "--name", "Other", "--tid", "x2", "--show-token"], env);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /^pair code:  upp_[A-Za-z0-9_-]{43}$/m);
  assert.ok(!/upd_/.test(s.stdout), "no device token anywhere");
  assert.match(s.stdout, /It works once, for 15 minutes/);
  const list = cli(["device", "list"], env);
  assert.match(list.stdout, /no devices/, "a v2 pair makes no device until POST /pair");
});

test("pair (v2): --upgrade, --rekey-bio and --recover; v1 refuses them", (t) => {
  const dir = tempDir(t);
  const v1 = cli(["pair", "--recover"], testEnv(dir));
  assert.equal(v1.code, 2);
  assert.match(v1.stderr, /need pairing.link_version: 2/);
  const env = testEnv(tempDir(t), {}, V2);
  assert.equal(cli(["pair", "--recover", "--print-link-only"], env).code, 0);
  const up = cli(["pair", "--upgrade", "dev_00000000000000000000"], env);
  assert.equal(up.code, 2);
  assert.match(up.stderr, /no active device/);
  assert.equal(cli(["pair", "--recover", "--upgrade", "x"], env).code, 2);
});

test("pair --png: v1 refused (existing rule); v2 only on a tmpfs under /run/user/<uid>/ or /dev/shm/", () => {
  const tmpfs = () => ({ type: TMPFS_MAGIC });
  const disk = () => ({ type: 0xef53 });
  assert.equal(pngPathProblem("/dev/shm/pair.png", 1000, tmpfs), null);
  assert.equal(pngPathProblem("/run/user/1000/pair.png", 1000, tmpfs), null);
  assert.match(pngPathProblem("/run/user/1001/pair.png", 1000, tmpfs) as string, /must be under/, "another user's runtime folder");
  assert.match(pngPathProblem("/tmp/pair.png", 1000, tmpfs) as string, /must be under/);
  assert.match(pngPathProblem("/dev/shm/../tmp/pair.png", 1000, tmpfs) as string, /normal path/);
  assert.match(pngPathProblem("dev/shm/pair.png", 1000, tmpfs) as string, /absolute/);
  assert.match(pngPathProblem("/dev/shm/pair.txt", 1000, tmpfs) as string, /\.png/);
  assert.match(pngPathProblem("/dev/shm/pair.png", 1000, disk) as string, /not a tmpfs/);
});

test("pair --png (v2): written 0600 on /dev/shm, never over a file; the server deletes it when the code is used or expires", async (t) => {
  if (!existsSync("/dev/shm")) return t.skip("no /dev/shm");
  const dir = tempDir(t);
  const env = testEnv(dir, {}, V2);
  const png = `/dev/shm/uplink-test-${process.pid}-${Date.now()}.png`;
  t.after(() => rmSync(png, { force: true }));
  const r = cli(["pair", "--name", "Test iPhone", "--png", png, "--print-link-only"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statSync(png).mode & 0o777, 0o600);
  assert.deepEqual([...readFileSync(png).subarray(1, 4)], [0x50, 0x4e, 0x47], "a PNG");
  const again = cli(["pair", "--name", "Two", "--tid", "x2", "--png", png, "--print-link-only"], env);
  assert.notEqual(again.code, 0, "an existing file is never replaced");
  assert.equal(existsSync(png), true, "and the refusal does not delete it");
  // The server: the code is used -> the PNG goes.
  const app = await startApp(t, env);
  const link = parseLink(r.stdout.trim());
  assert.equal(existsSync(png), true);
  assert.equal((await pairWith(app, link.pair as string)).status, 200);
  assert.equal(existsSync(png), false, "deleted when the code was used");
  // Expiry: another PNG, deleted by the sweeper after 15 minutes.
  const png2 = `${png}.2.png`;
  t.after(() => rmSync(png2, { force: true }));
  for (const d of app.store.listDevices()) app.store.revokeDevice(d.id);
  assert.equal(cli(["pair", "--name", "Three", "--tid", "x3", "--png", png2, "--print-link-only"], env).code, 0);
  assert.equal(deleteSpentPngs(app.store, Date.now() + 60_000), 0, "not yet");
  assert.equal(existsSync(png2), true);
  assert.equal(deleteSpentPngs(app.store, Date.now() + PAIR_CODE_TTL_MS + 1000), 1);
  assert.equal(existsSync(png2), false, "deleted after 15 minutes");
});

test("install.sh pair --png is refused: pair runs in the container (by design)", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("sh", ["install.sh", "pair", "--name", "x", "--png", "/dev/shm/p.png"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--png is not available through install.sh/);
});

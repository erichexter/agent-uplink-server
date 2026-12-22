import assert from "node:assert/strict";
import { test } from "node:test";
import { dbPath, openDb } from "../src/db.ts";
import { Store } from "../src/store.ts";
import { call, cli, startApp, tempDir, testEnv, tokenFrom } from "./helpers.ts";
import { auditEventsOf, code, decisionBody, pairWith, phone, postDecision } from "./s6-helpers.ts";
import { getApproval } from "../src/approvals.ts";

// Spec 5.12: every device.*, recover and agent.token event makes a `security` alert to every device and goes to
// notifiers with `security` in events (budget-exempt; the text has the event kind and the device
// or agent name only).

const NTFY = (summary: boolean) =>
  `version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: "https://ntfy.example.com/uplink-test", events: [security], include_summary: ${summary}}\n`;

function rows(dir: string) {
  const s = new Store(openDb(dbPath(dir)));
  try {
    return {
      alerts: s.db.prepare("SELECT kind, title, body, level FROM alerts ORDER BY sent_at, rowid").all() as { kind: string; title: string; body: string; level: string }[],
      outbox: s.db.prepare("SELECT target, type, body_json FROM outbox WHERE kind = 'notifier' ORDER BY created_at, rowid").all() as { target: string; type: string; body_json: string }[],
      events: s.db.prepare("SELECT event, data_json FROM audit_events ORDER BY seq").all() as { event: string; data_json: string }[],
    };
  } finally {
    s.db.close();
  }
}

test("agent.token: add, scopes change, rotate, revoke each write an audit event and a security alert (kind + name only)", (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir, {}, NTFY(false));
  const add = cli(["agent", "add", "voice"], env);
  assert.equal(add.code, 0, add.stderr);
  const token = tokenFrom(add.stdout);
  assert.equal(cli(["agent", "set", "voice", "--scopes", "status"], env).code, 0);
  const rot = cli(["agent", "rotate", "voice"], env);
  assert.equal(rot.code, 0);
  assert.equal(cli(["agent", "revoke", "voice"], env).code, 0);
  assert.equal(cli(["agent", "set", "voice", "--monitor"], env).code, 1, "revoked: nothing changes, no event");
  const r = rows(dir);
  // Each alert reached no Uplink device (no push device; the notifier took it): an alert.undelivered event after it
  //.
  const ev = (e: { event: string; data_json: string }) => {
    const d = JSON.parse(e.data_json) as { action?: string; reason?: string };
    return [e.event, e.event === "alert.undelivered" ? d.reason : d.action];
  };
  assert.deepEqual(r.events.map(ev), [
    ["agent.token", "add"], ["alert.undelivered", "bridged"], ["agent.token", "scopes"], ["alert.undelivered", "bridged"],
    ["agent.token", "rotate"], ["alert.undelivered", "bridged"], ["agent.token", "revoke"], ["alert.undelivered", "bridged"],
  ]);
  assert.deepEqual(r.alerts.map((a) => [a.kind, a.title, a.body]), [
    ["security", "Security notice", "Agent token added: voice"],
    ["security", "Security notice", "Agent scopes changed: voice"],
    ["security", "Security notice", "Agent token rotated: voice"],
    ["security", "Security notice", "Agent token revoked: voice"],
  ]);
  // Notifiers with `security`: the fixed text (include_summary false), high priority, tap link to the alert.
  assert.equal(r.outbox.length, 4);
  for (const o of r.outbox) {
    const m = JSON.parse(o.body_json) as { title: string; body: string; click: string; high: boolean };
    assert.deepEqual([o.target, o.type, m.title, m.body, m.high], ["phone", "security", "Uplink", "Security notice. Open Uplink.", true]);
    assert.match(m.click, /^agentuplink:\/\/alerts\?id=al_[0-9a-z]{20}$/);
  }
  // Never a token, a hash or scopes in an alert or a message.
  const all = JSON.stringify(r.alerts) + JSON.stringify(r.outbox);
  assert.ok(!all.includes(token.slice(4)) && !all.includes(tokenFrom(rot.stdout).slice(4)));
  assert.ok(!/status|location|upa_/.test(all));
});

test("a v1 pairing (uplink pair, link_version 1) writes device.paired and a security alert", (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir);
  assert.equal(cli(["pair", "--name", "Old iPhone", "--print-link-only"], env).code, 0);
  const r = rows(dir);
  assert.deepEqual(r.events.map((e) => [e.event, (JSON.parse(e.data_json) as { kind?: string; reason?: string }).kind ?? (JSON.parse(e.data_json) as { reason: string }).reason]), [
    ["device.paired", "v1"], ["alert.undelivered", "push_off"], // no push: recorded
  ]);
  assert.deepEqual(r.alerts.map((a) => [a.kind, a.body]), [["security", "New device paired: Old iPhone"]]);
});

test("security notifier with include_summary: true adds the kind + name text, nothing else", (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir, {}, NTFY(true));
  assert.equal(cli(["agent", "add", "voice"], env).code, 0);
  const m = JSON.parse((rows(dir).outbox[0] as { body_json: string }).body_json) as { body: string };
  assert.equal(m.body, "Security notice. Open Uplink. Agent token added: voice");
});

test("device revoke (CLI): token, push tokens and keys go; device.revoked + security alert; a second revoke adds nothing", async (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir);
  const app = await startApp(t, env);
  const p = await phone(app, "Lost iPhone");
  app.store.db.prepare("INSERT INTO push_devices (token, device_id, environment, bundle, registered_at, last_seen) VALUES (?, ?, 'production', 'b', 'x', 'x')").run("c".repeat(64), p.id);
  const r = cli(["device", "revoke", p.id], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await call(`${app.url}/alerts`, { headers: p.auth })).status, 401);
  const d = app.store.db.prepare("SELECT state, std_pub, bio_pub FROM devices WHERE id = ?").get(p.id);
  assert.deepEqual({ ...d }, { state: "revoked", std_pub: null, bio_pub: null });
  const push = app.store.db.prepare("SELECT active, inactive_reason FROM push_devices").get();
  assert.deepEqual({ ...push }, { active: 0, inactive_reason: "revoked" });
  assert.equal(auditEventsOf(app, "device.revoked").length, 1);
  const alerts = app.store.db.prepare("SELECT body FROM alerts WHERE kind = 'security' ORDER BY sent_at, rowid").all() as { body: string }[];
  assert.deepEqual(alerts.map((a) => a.body), ["New device paired: Lost iPhone", "Device removed: Lost iPhone"]);
  assert.equal(cli(["device", "revoke", p.id], env).code, 0);
  assert.equal(auditEventsOf(app, "device.revoked").length, 1, "already revoked: no second event");
});

test("security alerts reach GET /alerts as kind security; device.rekeyed (bio re-key, no other device: 24 h cool-down)", async (t) => {
  const app = await startApp(t);
  const p = await phone(app, "Sam iPhone");
  const { keysSignedString } = await import("../src/pairing.ts");
  const { newKey, signText } = await import("./s6-helpers.ts");
  const c = code(app, "rekey-bio", { deviceId: p.id, tid: null });
  const nb = newKey();
  const at = Math.floor(Date.now() / 1000);
  const post = (body: unknown) => call(`${app.url}/device/keys`, { method: "POST", headers: { ...p.auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const bad = await post({ pair_code: c, bio_pub: nb.pub, at, sig: signText(p.bio, keysSignedString(p.id, nb.pub, at)) });
  assert.deepEqual([bad.status, bad.body], [403, { error: "bad signature" }], "signed by bio, not std");
  const skew = await post({ pair_code: c, bio_pub: nb.pub, at: at - 700, sig: signText(p.std, keysSignedString(p.id, nb.pub, at - 700)) });
  assert.deepEqual([skew.status, skew.body], [403, { error: "clock skew" }]);
  const same = await post({ pair_code: c, bio_pub: p.std.pub, at, sig: signText(p.std, keysSignedString(p.id, p.std.pub, at)) });
  assert.deepEqual([same.status, same.body], [400, { error: "bad key" }], "bio must differ from std");
  const wrongKind = await post({ pair_code: code(app, "add", { tid: "z9" }), bio_pub: nb.pub, at, sig: signText(p.std, keysSignedString(p.id, nb.pub, at)) });
  assert.deepEqual([wrongKind.status, wrongKind.body], [403, { error: "bad pair code" }]);
  const ok = await post({ pair_code: code(app, "rekey-bio", { deviceId: p.id, tid: null }), bio_pub: nb.pub, at, sig: signText(p.std, keysSignedString(p.id, nb.pub, at)) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const b = ok.body as { state: string; bio_cooldown_until: string };
  assert.equal(b.state, "active");
  const until = Date.parse(b.bio_cooldown_until) - Date.now();
  assert.ok(until > 23.9 * 3_600_000 && until <= 24 * 3_600_000, "24 h");
  const list = await call(`${app.url}/alerts`, { headers: p.auth });
  const sec = (list.body as { alerts: { kind: string; body: string }[] }).alerts.filter((a) => a.kind === "security").map((a) => a.body);
  assert.ok(sec.includes("Face ID key changed: Sam iPhone"));
  assert.equal(auditEventsOf(app, "device.rekeyed").length, 1);
});

test("bio re-key with another keyed device: pending co-sign; approve sets the new key, deny keeps the old one", async (t) => {
  const app = await startApp(t);
  const p1 = await phone(app, "iPhone", "au");
  const p2 = await phone(app, "iPad", "ip");
  const cv = getApproval(app.store.db, p2.cosign as string) as { id: string; nonce: string; content_sha256: string };
  assert.equal((await postDecision(app.url, p1, cv.id, decisionBody(p1, cv))).status, 200);
  const { keysSignedString } = await import("../src/pairing.ts");
  const { newKey, signText } = await import("./s6-helpers.ts");
  const rekey = async (keyOf: typeof p2) => {
    const nb = newKey();
    const at = Math.floor(Date.now() / 1000);
    const r = await call(`${app.url}/device/keys`, {
      method: "POST", headers: { ...keyOf.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ pair_code: code(app, "rekey-bio", { deviceId: keyOf.id, tid: null }), bio_pub: nb.pub, at, sig: signText(keyOf.std, keysSignedString(keyOf.id, nb.pub, at)) }),
    });
    return { r, nb };
  };
  const one = await rekey(p2);
  assert.deepEqual(one.r.body, { ok: true, state: "pending_cosign", bio_cooldown_until: null });
  const ap = app.store.db.prepare("SELECT * FROM approvals WHERE action_key = 'uplink.device.rekey'").get() as { id: string; nonce: string; content_sha256: string; summary: string };
  assert.equal(ap.summary, "Change Face ID key of iPad?");
  assert.equal((await postDecision(app.url, p1, ap.id, decisionBody(p1, ap))).status, 200);
  const d = app.store.db.prepare("SELECT bio_pub, state, bio_cooldown_until FROM devices WHERE id = ?").get(p2.id);
  assert.deepEqual({ ...d }, { bio_pub: one.nb.pub, state: "active", bio_cooldown_until: null });
  assert.equal(auditEventsOf(app, "device.rekeyed").length, 1);
  const two = await rekey(p2);
  assert.equal((two.r.body as { state: string }).state, "pending_cosign");
  const ap2 = app.store.db.prepare("SELECT * FROM approvals WHERE action_key = 'uplink.device.rekey' AND state = 'pending'").get() as { id: string; nonce: string; content_sha256: string };
  assert.equal((await postDecision(app.url, p1, ap2.id, decisionBody(p1, ap2, { decision: "deny", key: "std" }))).status, 200);
  const d2 = app.store.db.prepare("SELECT bio_pub, state FROM devices WHERE id = ?").get(p2.id);
  assert.deepEqual({ ...d2 }, { bio_pub: one.nb.pub, state: "active" }, "the re-key is dropped");
  // The pairing path's own guard: a plain pair code cannot do a re-key.
  assert.equal((await pairWith(app, code(app, "rekey-bio", { deviceId: p2.id, tid: null }))).status, 403);
});

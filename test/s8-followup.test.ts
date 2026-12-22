import assert from "node:assert/strict";
import { test } from "node:test";
import { createPairCode } from "../src/pairing.ts";
import { Pusher, pushSecurityAlerts, UNDELIVERED_EVENT, undeliveredSummary } from "../src/push.ts";
import { pairedText } from "../src/store.ts";
import { call, cli, shapes, testEnv } from "./helpers.ts";
import { newKey } from "./s6-helpers.ts";
import { askBody, EARSHOT_BUNDLE, postJson, setupS8, tool, UPLINK_BUNDLE, until, type S8 } from "./s8-helpers.ts";

// The S8 follow-up: undelivered security alerts, the bundle log with push off, no push for a
// cancelled ask, the late mark for an expired one, and "with context pack access" in the device.paired alert.

const undelivered = (app: S8) =>
  (app.store.db.prepare("SELECT data_json FROM audit_events WHERE event = ? ORDER BY seq").all(UNDELIVERED_EVENT) as { data_json: string }[]).map(
    (r) => JSON.parse(r.data_json) as { alert_id: string; reason: string },
  );

test("security alert with an Uplink device: pushed, and no alert.undelivered event", async (t) => {
  const app = await setupS8(t, { apns: true });
  const up = app.dev({ name: "Uplink phone", bundle: UPLINK_BUNDLE });
  const e = app.dev({ name: "Earshot phone", bundle: EARSHOT_BUNDLE });
  app.store.setPackAccess(e.id, true); // a device.pack security alert
  assert.ok(await until(() => app.apns.seen.length === 1), "the alert is pushed");
  assert.equal(app.apns.seen[0]?.path, `/3/device/${up.push}`);
  await until(() => app.logs.some((l) => l.includes("security alert id=")));
  assert.deepEqual(undelivered(app), [], "delivered: nothing to record");
  assert.equal(undeliveredSummary(app.store.db).count, 0);
});

test("security alert with NO Uplink device: an alert.undelivered audit event, and uplink status shows the count and the newest", async (t) => {
  const app = await setupS8(t, { apns: true });
  const e = app.dev({ name: "Earshot phone", bundle: EARSHOT_BUNDLE });
  app.store.setPackAccess(e.id, true);
  assert.ok(await until(() => undelivered(app).length === 1), "recorded");
  assert.equal(app.apns.seen.length, 0, "an Earshot row gets no alert push");
  const first = app.store.db.prepare("SELECT id FROM alerts WHERE kind = 'security' ORDER BY sent_at, rowid").all() as { id: string }[];
  assert.deepEqual(undelivered(app), [{ alert_id: first[0]?.id, reason: "no_device" }]);
  app.store.setPackAccess(e.id, false);
  assert.ok(await until(() => undelivered(app).length === 2));
  const s = undeliveredSummary(app.store.db);
  assert.equal(s.count, 2);
  const ids = (app.store.db.prepare("SELECT id FROM alerts WHERE kind = 'security' ORDER BY sent_at, rowid").all() as { id: string }[]).map((r) => r.id);
  assert.equal(s.newest?.alert_id, ids[1], "the newest, not the first");
  // The tool and the CLI show it.
  const st = (await tool(app.url, app.agent(["status"]), "GET", "status")).body as { security_undelivered: { count: number; newest: { alert_id: string } } };
  assert.equal(st.security_undelivered.count, 2);
  assert.equal(st.security_undelivered.newest.alert_id, ids[1]);
  const env = { ...testEnv(app.config.env.dataDir), UPLINK_DATA_DIR: app.config.env.dataDir };
  const r = cli(["status"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^security alerts that reached no Uplink device: 2 \(2 no_device\)$/m);
  assert.match(r.stdout, new RegExp(`^newest: \\S+ alert ${ids[1]} \\(no_device\\)$`, "m"));
});

test("pushSecurityAlerts alone: push off records reason push_off; an alert that reached a device records nothing", async (t) => {
  const off = await setupS8(t); // no APNs
  off.store.alertSink = null;
  off.store.transaction(() => off.store.audit({ event: "device.pack", actor: "cli", data: {} }, { event: "device.pack", text: "Test notice" }));
  const ids = off.store.drainAlerts();
  assert.equal(ids.length, 1);
  const pusher = new Pusher(off.store.db, off.config, () => {});
  await pushSecurityAlerts(pusher, off.store, ids, () => {});
  assert.deepEqual(undelivered(off), [{ alert_id: ids[0], reason: "push_off" }]);
  const r = cli(["status"], { ...testEnv(off.config.env.dataDir), UPLINK_DATA_DIR: off.config.env.dataDir });
  assert.match(r.stdout, /^security alerts that reached no Uplink device: 1 \(1 push_off\)$/m);
  const none = cli(["status"], testEnv((await setupS8(t)).config.env.dataDir));
  assert.match(none.stdout, /^security alerts that reached no Uplink device: 0$/m, "positive control: 0, and no newest line");
  assert.ok(!/^newest:/m.test(none.stdout));
});

test("push off: POST /tracker/device logs the accepted bundle id, and nothing else from the body (both shapes)", async (t) => {
  const app = await setupS8(t); // no bundle list
  const d = app.dev();
  for (const shape of await shapes(t, app)) {
    const token = "ef".repeat(32);
    const r = await postJson(shape.leaf("tracker/device"), d.auth, { token, environment: "development", bundle: "com.example.anyapp", device: "secret-device-name", platform: "secretos" });
    assert.equal(r.status, 200, shape.name);
    const lines = app.logs.filter((l) => l.includes("bundle accepted"));
    assert.ok(lines.length >= 1, shape.name);
    assert.equal(lines.at(-1), '[push] bundle accepted without a bundle list: "com.example.anyapp"');
    const all = app.logs.join("\n");
    for (const leak of [token, "secret-device-name", "secretos"]) assert.ok(!all.includes(leak), `${shape.name}: ${leak}`);
  }
  // A bundle cannot forge a log line: it is quoted.
  await postJson(app.url + "/tracker/device", d.auth, { token: "fa".repeat(32), environment: "production", bundle: "a\n[push] forged" });
  assert.ok(app.logs.some((l) => l === '[push] bundle accepted without a bundle list: "a\\n[push] forged"'));
  assert.ok(!app.logs.includes("[push] forged"));
});

test("with a bundle list (push on), no bundle-accepted line is logged", async (t) => {
  const app = await setupS8(t, { apns: true });
  const d = app.dev();
  const r = await postJson(app.url + "/tracker/device", d.auth, { token: "ef".repeat(32), environment: "production", bundle: EARSHOT_BUNDLE });
  assert.equal(r.status, 200);
  assert.ok(!app.logs.some((l) => l.includes("bundle accepted")));
  assert.ok(app.logs.some((l) => l.startsWith("[push] registered device=")), "positive control: the route logged");
});

test("answer to a CANCELLED ask: stored, no push; to an EXPIRED ask: pushed, marked late in the data, generic text; webhook late flag", async (t) => {
  const env = { UPLINK_WEBHOOK_SECRET_HOOK: "h".repeat(43) };
  const yaml = "version: 1\nwebhooks:\n  - {name: hook, url: 'https://hooks.example.com/h', events: [ask.answered]}\n";
  const app = await setupS8(t, { apns: true, yaml, extraEnv: env });
  const d = app.dev({ bundle: EARSHOT_BUNDLE });
  const h = app.agent(["inbox"]);
  // Fresh: pushed, no late mark.
  const fresh = askBody();
  await postJson(app.url + "/asks", d.auth, fresh);
  assert.equal(((await tool(app.url, h, "POST", `asks/${fresh.id}/answer`, { text: "x" })).body as { push: string }).push, "sent");
  assert.deepEqual(app.apns.seen[0]?.body.uplink, { kind: "ask", id: fresh.id });
  // Cancelled: no push.
  const c = askBody();
  await postJson(app.url + "/asks", d.auth, c);
  await postJson(`${app.url}/asks/${c.id}/cancel`, d.auth, {});
  const rc = await tool(app.url, h, "POST", `asks/${c.id}/answer`, { text: "Too late" });
  assert.deepEqual(rc.body, { id: c.id, state: "cancelled", push: "no_device", late: true });
  assert.equal(app.apns.seen.length, 1, "no push for a cancelled ask");
  assert.equal((app.store.db.prepare("SELECT answer_text FROM asks WHERE id = ?").get(c.id as string) as { answer_text: string }).answer_text, "Too late", "the answer is stored");
  // Expired: pushed, marked late.
  const x = askBody({ kind: "action", expires_at: new Date(Date.now() + 1500).toISOString() });
  await postJson(app.url + "/asks", d.auth, x);
  await new Promise((r) => setTimeout(r, 1600));
  const rx = await tool(app.url, h, "POST", `asks/${x.id}/answer`, { text: "Sorry, late" });
  assert.deepEqual(rx.body, { id: x.id, state: "expired", push: "sent", late: true });
  assert.equal(app.apns.seen.length, 2);
  const p = app.apns.seen[1]?.body as { aps: { alert: unknown }; uplink: unknown };
  assert.deepEqual(p.uplink, { kind: "ask", id: x.id, late: true });
  assert.deepEqual(p.aps.alert, { body: "Your agent answered" }, "the text stays generic");
  // The webhook event carries the late flag (all three answers).
  const events = (app.store.db.prepare("SELECT body_json FROM outbox WHERE type = 'ask.answered' ORDER BY created_at").all() as { body_json: string }[]).map((r) => JSON.parse(r.body_json).data as { id: string; late: boolean });
  assert.deepEqual(events.map((e) => [e.id, e.late]), [[fresh.id, false], [c.id, true], [x.id, true]]);
});

test("device.paired alert: 'with context pack access' for an earshot code (v2 and v1), and ONLY then (both shapes)", async (t) => {
  const app = await setupS8(t);
  app.store.alertSink = null;
  const texts = () => (app.store.db.prepare("SELECT body FROM alerts WHERE kind = 'security' ORDER BY sent_at, rowid").all() as { body: string }[]).map((r) => r.body);
  const pair = async (base: string, app2: "earshot" | "uplink", name: string, tid: string | null) => {
    const code = app.store.transaction(() => createPairCode(app.store, { kind: "first", name, tid, ...(app2 === "earshot" ? { app: "earshot" as const } : {}) })).code;
    const body = app2 === "earshot" ? { pair_code: code } : { pair_code: code, std_pub: newKey().pub, bio_pub: newKey().pub };
    const r = await call(`${base}/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(r.status, 200, r.text);
  };
  const [root, prod] = await shapes(t, app);
  await pair(root!.base, "earshot", "Earshot A", null);
  await pair(prod!.base, "uplink", "Uplink B", "u2");
  const env = { ...testEnv(app.config.env.dataDir), UPLINK_DATA_DIR: app.config.env.dataDir };
  assert.equal(cli(["pair", "--app", "earshot", "--name", "Earshot C", "--v1", "--print-link-only"], env).code, 0);
  assert.equal(cli(["pair", "--name", "Uplink D", "--tid", "u4", "--print-link-only"], env).code, 0);
  const all = texts();
  assert.ok(all.includes("New device paired with context pack access: Earshot A"), all.join(" | "));
  assert.ok(all.includes("New device paired: Uplink B"));
  assert.ok(all.includes("New device paired with context pack access: Earshot C"));
  assert.ok(all.includes("New device paired: Uplink D"));
  assert.equal(all.filter((x) => x.includes("context pack")).length, 2, "only the two Earshot pairings");
  assert.equal(pairedText("X", true), "New device paired with context pack access: X");
  assert.equal(pairedText("X", false), "New device paired: X");
});

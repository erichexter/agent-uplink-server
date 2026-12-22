import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PACK_SCHEMA } from "../src/asks.ts";

// The literal from spec 3.12, never the constant under test.
const PACK_MAX_BYTES = 262144;
import { call, cli, shapes, tempDir, testEnv } from "./helpers.ts";
import { EARSHOT_BUNDLE, setupS8, tool, UPLINK_BUNDLE } from "./s8-helpers.ts";

// S8 (spec 3.12): R19 GET /context-pack, put_context_pack, pack access. The pack is SENSITIVE:
// only a device with pack_access may read it or get its push, and the check runs before the lookup.

const pack = (over: Record<string, unknown> = {}) => ({ schema: "earshot.context-pack", version: 1, places: [{ name: "Test Place", lat: 1.5, lon: 2.5 }], ...over });

test("R19: a device without pack access gets 403 no pack access, with AND without a stored pack (both shapes)", async (t) => {
  const app = await setupS8(t);
  const without = app.dev({ pack: false });
  const withFlag = app.dev({ pack: true });
  const h = app.agent(["pack"]);
  for (const shape of await shapes(t, app)) {
    app.store.db.prepare("DELETE FROM context_pack").run();
    const none = await call(shape.leaf("context-pack"), { headers: without.auth });
    assert.equal(none.status, 403, `${shape.name}: no pack stored`);
    assert.deepEqual(none.body, { error: "no pack access" });
    const control = await call(shape.leaf("context-pack"), { headers: withFlag.auth });
    assert.equal(control.status, 404, `${shape.name}: the flagged device learns there is no pack`);
    assert.deepEqual(control.body, { error: "no pack" });
    assert.equal((await tool(app.url, h, "PUT", "context-pack", { pack: pack() })).status, 200);
    const stored = await call(shape.leaf("context-pack"), { headers: without.auth });
    assert.equal(stored.status, 403, `${shape.name}: pack stored`);
    assert.deepEqual(stored.body, { error: "no pack access" });
    assert.equal(stored.text, none.text, "the same answer: it does not tell whether a pack exists");
    assert.equal(stored.headers.get("etag"), null);
    assert.ok(!stored.text.includes("Test Place"));
    assert.equal((await call(shape.leaf("context-pack"))).status, 401);
  }
});

test("R19: a device with pack access gets 200 with ETag = sha256 of the body; If-None-Match with the same tag is 304 (both shapes)", async (t) => {
  const app = await setupS8(t);
  const d = app.dev({ pack: true });
  const h = app.agent(["pack"]);
  const put = await tool(app.url, h, "PUT", "context-pack", { pack: pack() });
  assert.equal(put.status, 200);
  const out = put.body as { etag: string; bytes: number; stored_at: string; push: string };
  assert.deepEqual(Object.keys(out).sort(), ["bytes", "etag", "push", "stored_at"]);
  for (const shape of await shapes(t, app)) {
    const r = await call(shape.leaf("context-pack"), { headers: d.auth });
    assert.equal(r.status, 200, shape.name);
    assert.deepEqual(r.body, pack());
    const sha = createHash("sha256").update(r.text).digest("hex");
    assert.equal(r.headers.get("etag"), `"${sha}"`);
    assert.equal(out.etag, sha);
    assert.equal(out.bytes, Buffer.byteLength(r.text));
    assert.match(r.headers.get("x-uplink-pending") ?? "", /asks=0$/);
    const same = await call(shape.leaf("context-pack"), { headers: { ...d.auth, "If-None-Match": `"${sha}"` } });
    assert.equal(same.status, 304, shape.name);
    assert.equal(same.text, "");
    const weakList = await call(shape.leaf("context-pack"), { headers: { ...d.auth, "If-None-Match": `"other", W/"${sha}"` } });
    assert.equal(weakList.status, 304);
    const other = await call(shape.leaf("context-pack"), { headers: { ...d.auth, "If-None-Match": `"${"0".repeat(64)}"` } });
    assert.equal(other.status, 200, "another tag gets the body");
  }
  // A new pack: a new tag.
  const v2 = (await tool(app.url, h, "PUT", "context-pack", { pack: pack({ version: 2 }) })).body as { etag: string };
  assert.notEqual(v2.etag, out.etag);
  const r = await call(app.url + "/context-pack", { headers: { ...d.auth, "If-None-Match": `"${out.etag}"` } });
  assert.equal(r.status, 200);
  assert.equal((r.body as { version: number }).version, 2);
});

test("put_context_pack: over 262144 bytes, a wrong schema, a bad version are refused (nothing stored); scope pack", async (t) => {
  const app = await setupS8(t);
  const h = app.agent(["pack"]);
  const base = JSON.stringify(pack({ pad: "" })).length;
  const exact = pack({ pad: "x".repeat(PACK_MAX_BYTES - base) });
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), PACK_MAX_BYTES);
  const big = pack({ pad: "x".repeat(PACK_MAX_BYTES - base + 1) });
  for (const [p, why] of [
    [big, "1 byte over"],
    [pack({ schema: "other.pack" }), "schema"],
    [{ version: 1 }, "no schema"],
    [pack({ version: 0 }), "version 0"],
    [pack({ version: 1.5 }), "version 1.5"],
    [pack({ version: "1" }), "version text"],
  ] as [unknown, string][]) {
    const r = await tool(app.url, h, "PUT", "context-pack", { pack: p });
    assert.equal(r.status, 400, why);
    assert.equal((r.body as { error: { code: string } }).error.code, "invalid_argument");
  }
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM context_pack").get()?.n, 0, "nothing stored");
  assert.equal(PACK_SCHEMA, "earshot.context-pack");
  assert.equal((await tool(app.url, h, "PUT", "context-pack", { pack: exact })).status, 200, "exactly 262144 bytes is fine");
  assert.equal((await tool(app.url, h, "PUT", "context-pack", { pack: [1] })).status, 400, "the pack is an object");
  assert.equal((await tool(app.url, app.agent(["inbox"]), "PUT", "context-pack", { pack: pack() })).status, 403, "needs scope pack");
});

test("pack push: one silent push to each active device with pack access whose bundle is in UPLINK_APNS_BUNDLE_IDS, and to no other", async (t) => {
  const app = await setupS8(t, { apns: true });
  const flagged = app.dev({ pack: true, bundle: EARSHOT_BUNDLE });
  const flaggedUplink = app.dev({ pack: true, bundle: UPLINK_BUNDLE });
  const noFlag = app.dev({ pack: false, bundle: EARSHOT_BUNDLE });
  const unlisted = app.dev({ pack: true, bundle: "com.example.notlisted" });
  const revoked = app.dev({ pack: true, bundle: EARSHOT_BUNDLE });
  // A device that waits for a co-sign keeps an active push row: only the device-state guard stops its push.
  const pending = app.dev({ pack: true, bundle: EARSHOT_BUNDLE });
  app.store.db.prepare("UPDATE devices SET state = 'pending_cosign' WHERE id = ?").run(pending.id);
  const sink = app.store.alertSink;
  app.store.alertSink = null; // the device.revoked security alert is not part of this test
  app.store.revokeDevice(revoked.id);
  app.store.drainAlerts();
  app.store.alertSink = sink;
  const r = await tool(app.url, app.agent(["pack"]), "PUT", "context-pack", { pack: pack() });
  assert.equal((r.body as { push: string }).push, "sent");
  const paths = app.apns.seen.map((s) => s.path.slice("/3/device/".length)).sort();
  assert.deepEqual(paths, [flagged.push, flaggedUplink.push].sort());
  for (const leak of [noFlag.push, unlisted.push, revoked.push, pending.push]) assert.ok(!paths.includes(leak as string));
  const byToken = new Map(app.apns.seen.map((s) => [s.path.slice("/3/device/".length), s]));
  assert.equal(byToken.get(flagged.push as string)?.headers["apns-topic"], EARSHOT_BUNDLE, "the row's bundle is the topic");
  assert.equal(byToken.get(flaggedUplink.push as string)?.headers["apns-topic"], UPLINK_BUNDLE);
  for (const s of app.apns.seen) {
    assert.deepEqual(s.body, { aps: { "content-available": 1 } }, "silent: no alert, no pack data");
    assert.equal(s.headers["apns-push-type"], "background");
    assert.equal(s.headers["apns-priority"], "5");
  }
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM push_log").get()?.n, 0, "not counted in the push budget");
});

test("device pack <name> off: R19 403 and no pack push; on: both again; each change writes a device.pack audit event", async (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir);
  // The CLI and the server share the data folder: make the device and the agent through the store first.
  const app = await setupS8(t, { apns: true, extraEnv: { UPLINK_DATA_DIR: dir, UPLINK_CONFIG_FILE: env.UPLINK_CONFIG_FILE as string, UPLINK_LINK_SECRET: env.UPLINK_LINK_SECRET as string } });
  const d = app.dev({ name: "Earshot test", pack: true, bundle: EARSHOT_BUNDLE });
  const h = app.agent(["pack"]);
  await tool(app.url, h, "PUT", "context-pack", { pack: pack() });
  assert.equal(app.apns.seen.length, 1);
  assert.equal((await call(app.url + "/context-pack", { headers: d.auth })).status, 200);
  const cliEnv = { ...env, UPLINK_DATA_DIR: dir };
  const off = cli(["device", "pack", "Earshot test", "off"], cliEnv);
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /pack access off/);
  const r = await call(app.url + "/context-pack", { headers: d.auth });
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { error: "no pack access" });
  await tool(app.url, h, "PUT", "context-pack", { pack: pack({ version: 2 }) });
  assert.equal(app.apns.seen.length, 1, "no pack push after off");
  const on = cli(["device", "pack", d.id, "on"], cliEnv);
  assert.equal(on.code, 0, on.stderr);
  assert.equal((await call(app.url + "/context-pack", { headers: d.auth })).status, 200);
  await tool(app.url, h, "PUT", "context-pack", { pack: pack({ version: 3 }) });
  assert.equal(app.apns.seen.length, 2, "the push again after on");
  const again = cli(["device", "pack", d.id, "on"], cliEnv);
  assert.match(again.stdout, /already on/);
  const events = app.store.db.prepare("SELECT event, device_id, actor, state_before, state_after, data_json FROM audit_events WHERE event = 'device.pack' ORDER BY seq").all() as Record<string, string>[];
  assert.equal(events.length, 2, "one event per change, none for a no-op");
  assert.deepEqual(events.map((e) => [e.device_id, e.state_before, e.state_after, e.actor]), [[d.id, "on", "off", "cli"], [d.id, "off", "on", "cli"]]);
  assert.deepEqual(JSON.parse(events[0]?.data_json as string), { name: "Earshot test", pack_access: false });
  const alerts = app.store.db.prepare("SELECT body FROM alerts WHERE kind = 'security' ORDER BY sent_at").all() as { body: string }[];
  assert.ok(alerts.some((a) => a.body === "Context pack access off: Earshot test"), "a device.* event makes a security alert (5.12)");
  // Usage errors.
  assert.notEqual(cli(["device", "pack", "Earshot test", "maybe"], cliEnv).code, 0);
  assert.notEqual(cli(["device", "pack", "no-such-device", "on"], cliEnv).code, 0);
  app.dev({ name: "Twin" });
  app.dev({ name: "Twin" });
  const twin = cli(["device", "pack", "Twin", "on"], cliEnv);
  assert.notEqual(twin.code, 0);
  assert.match(twin.stderr, /2 devices have the name Twin; use the device id/);
});

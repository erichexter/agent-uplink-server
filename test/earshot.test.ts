import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { bundleAllowed } from "../src/app-routes.ts";
import { ConfigError, loadConfig, parseEnv } from "../src/config.ts";
import { migrate, readMigrations } from "../src/db.ts";
import { ASK_ANSWERED_TEXT } from "../src/push.ts";
import { pruneAsks } from "../src/retention.ts";
import { askAnswered, askReceived } from "../src/webhook-payloads.ts";
import { call, cli, shapes, tempDir, testEnv } from "./helpers.ts";
import { pairWith } from "./s6-helpers.ts";
import { askBody, EARSHOT_BUNDLE, postJson, setupS8, tool, UPLINK_BUNDLE } from "./s8-helpers.ts";

// S8 (spec 3.12): the APNs topic per device, the answer push, webhooks with scope inbox, pair --app earshot,
// pack_access defaults, retention.

const PUSH_TOKEN = "ab".repeat(32);

test("UPLINK_APNS_BUNDLE_IDS: default UPLINK_APNS_BUNDLE_ID; must hold it; bad ids refused", () => {
  const base = { UPLINK_PUBLIC_URL: "https://uplink.example.com", UPLINK_UID: "1000", UPLINK_GID: "1000", UPLINK_LINK_SECRET: "a".repeat(43) };
  assert.deepEqual(parseEnv(base).apnsBundleIds, [], "no APNs: empty");
  assert.deepEqual(parseEnv({ ...base, UPLINK_APNS_BUNDLE_ID: UPLINK_BUNDLE }).apnsBundleIds, [UPLINK_BUNDLE]);
  assert.deepEqual(parseEnv({ ...base, UPLINK_APNS_BUNDLE_ID: UPLINK_BUNDLE, UPLINK_APNS_BUNDLE_IDS: `${UPLINK_BUNDLE}, ${EARSHOT_BUNDLE}` }).apnsBundleIds, [UPLINK_BUNDLE, EARSHOT_BUNDLE]);
  assert.throws(() => parseEnv({ ...base, UPLINK_APNS_BUNDLE_ID: UPLINK_BUNDLE, UPLINK_APNS_BUNDLE_IDS: EARSHOT_BUNDLE }), (e: Error) => e instanceof ConfigError && e.message === "UPLINK_APNS_BUNDLE_IDS must include UPLINK_APNS_BUNDLE_ID");
  assert.throws(() => parseEnv({ ...base, UPLINK_APNS_BUNDLE_IDS: "com.example.a,bad id" }), /comma list of bundle ids/);
  assert.throws(() => parseEnv({ ...base, UPLINK_APNS_BUNDLE_IDS: "com.example.a,," }), /comma list of bundle ids/);
});

test("R3: a bundle that is not in UPLINK_APNS_BUNDLE_IDS is refused (400 bad bundle); listed bundles register (both shapes)", async (t) => {
  const app = await setupS8(t, { apns: true });
  const d = app.dev();
  const reg = (url: string, bundle: string, token = PUSH_TOKEN) => postJson(url, d.auth, { token, environment: "production", bundle });
  for (const shape of await shapes(t, app)) {
    const bad = await reg(shape.leaf("tracker/device"), "com.example.notlisted");
    assert.equal(bad.status, 400, shape.name);
    assert.deepEqual(bad.body, { error: "bad bundle" });
    assert.equal((await reg(shape.leaf("tracker/device"), EARSHOT_BUNDLE)).status, 200, shape.name);
    assert.equal((await reg(shape.leaf("tracker/device"), UPLINK_BUNDLE, "cd".repeat(32))).status, 200, shape.name);
  }
  const rows = app.store.db.prepare("SELECT bundle FROM push_devices ORDER BY bundle").all() as { bundle: string }[];
  assert.deepEqual(rows.map((r) => r.bundle), [UPLINK_BUNDLE, EARSHOT_BUNDLE].sort());
  assert.ok(!rows.some((r) => r.bundle === "com.example.notlisted"), "nothing stored for the refused bundle");
});

test("bundleAllowed: a listed bundle only; with no bundle id set (push off) every bundle registers as before", () => {
  assert.equal(bundleAllowed([UPLINK_BUNDLE], UPLINK_BUNDLE), true);
  assert.equal(bundleAllowed([UPLINK_BUNDLE], EARSHOT_BUNDLE), false);
  assert.equal(bundleAllowed([UPLINK_BUNDLE, EARSHOT_BUNDLE], EARSHOT_BUNDLE), true);
  assert.equal(bundleAllowed([], "com.example.any"), true);
});

test("answer push: only the asking device, topic = its row's bundle, lock screen 'Your agent answered', never the text; not in the push budget", async (t) => {
  const app = await setupS8(t, { apns: true, yaml: "version: 1\nalerts: {push_budget: {per_hour: 1, per_day: 1}}\n" });
  const asker = app.dev({ name: "Earshot phone", bundle: EARSHOT_BUNDLE });
  const other = app.dev({ name: "Uplink phone", bundle: UPLINK_BUNDLE });
  const otherEarshot = app.dev({ name: "Second Earshot", bundle: EARSHOT_BUNDLE });
  const h = app.agent(["inbox"]);
  const body = askBody({ text: "Did the parcel come?" });
  await postJson(app.url + "/asks", asker.auth, body);
  const secret = "The parcel is at 12 Example Street";
  for (const level of ["active", "time-sensitive", "passive"]) {
    const r = await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: secret, short: "At the door", level });
    assert.equal(r.status, 200);
    assert.equal((r.body as { push: string }).push, "sent", `${level}: the budget (1 per hour) does not apply`);
  }
  assert.equal(app.apns.seen.length, 3);
  for (const s of app.apns.seen) {
    assert.equal(s.path, `/3/device/${asker.push}`, "only the asking device");
    assert.equal(s.headers["apns-topic"], EARSHOT_BUNDLE, "the row's bundle, not the server topic");
    assert.equal(s.headers["apns-push-type"], "alert");
    const aps = s.body.aps as Record<string, unknown>;
    assert.deepEqual(aps.alert, { body: ASK_ANSWERED_TEXT });
    assert.equal(ASK_ANSWERED_TEXT, "Your agent answered");
    assert.equal(aps["thread-id"], "asks");
    assert.deepEqual(s.body.uplink, { kind: "ask", id: body.id });
  }
  assert.deepEqual(app.apns.seen.map((s) => (s.body.aps as Record<string, unknown>)["interruption-level"]), ["active", "time-sensitive", "passive"]);
  assert.equal(app.apns.seen[2]?.headers["apns-priority"], "5");
  const all = JSON.stringify(app.apns.seen);
  for (const leak of ["Example Street", "At the door", "parcel"]) assert.ok(!all.includes(leak), leak);
  for (const p of [other.push, otherEarshot.push]) assert.ok(!all.includes(p as string));
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM push_log").get()?.n, 0);
  // A device without push: no_device.
  const quiet = app.dev();
  const q = askBody();
  await postJson(app.url + "/asks", quiet.auth, q);
  assert.equal(((await tool(app.url, h, "POST", `asks/${q.id}/answer`, { text: "x" })).body as { push: string }).push, "no_device");
});

test("alert pushes (notify_user) still go to the Uplink app only: an Earshot row gets none", async (t) => {
  const app = await setupS8(t, { apns: true });
  const up = app.dev({ bundle: UPLINK_BUNDLE });
  app.dev({ bundle: EARSHOT_BUNDLE });
  const r = await tool(app.url, app.agent(["notify"]), "POST", "notify", { body: "Hello" });
  assert.equal((r.body as { push: string }).push, "sent");
  assert.deepEqual(app.apns.seen.map((s) => [s.path, s.headers["apns-topic"]]), [[`/3/device/${up.push}`, UPLINK_BUNDLE]]);
});

test("notifier bridge: ask.answered goes to a notifier with that event when APNs did not deliver; the message has no answer text", async (t) => {
  const app = await setupS8(t, { yaml: "version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: 'https://ntfy.example.com/topic-test', events: [ask.answered], include_summary: true}\n" });
  const d = app.dev();
  const body = askBody();
  await postJson(app.url + "/asks", d.auth, body);
  const r = await tool(app.url, app.agent(["inbox"]), "POST", `asks/${body.id}/answer`, { text: "Secret answer text", short: "Secret" });
  assert.equal((r.body as { push: string }).push, "bridged");
  const rows = app.store.db.prepare("SELECT type, body_json FROM outbox WHERE kind = 'notifier'").all() as { type: string; body_json: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.type, "ask.answered");
  const msg = JSON.parse(rows[0]?.body_json as string);
  assert.equal(msg.click, `earshot://asks?id=${body.id}`);
  assert.ok(!rows[0]?.body_json.includes("Secret"), "never the answer, even with include_summary");
});

test("webhooks: ask.received and ask.answered carry ids, kind, state and times; text only for a hook with scope inbox", async (t) => {
  const env = {
    UPLINK_WEBHOOK_SECRET_PLAIN: "p".repeat(43),
    UPLINK_WEBHOOK_SECRET_INBOX: "i".repeat(43),
  };
  const yaml =
    "version: 1\nwebhooks:\n" +
    "  - {name: plain, url: 'https://hooks.example.com/plain', events: ['*']}\n" +
    "  - {name: inbox, url: 'https://hooks.example.com/inbox', events: [ask.received, ask.answered], scopes: [inbox]}\n";
  const app = await setupS8(t, { yaml, extraEnv: env });
  const d = app.dev();
  const body = askBody({ text: "Private ask text", hint: "route", attachments: [{ kind: "place", label: "Private label", value: "private-value" }] });
  await postJson(app.url + "/asks", d.auth, body);
  await tool(app.url, app.agent(["inbox"]), "POST", `asks/${body.id}/answer`, { text: "Private answer text", short: "Private short" });
  const rows = app.store.db.prepare("SELECT target, type, body_json FROM outbox WHERE kind = 'webhook' ORDER BY created_at, target").all() as { target: string; type: string; body_json: string }[];
  const data = (target: string, type: string) => JSON.parse(rows.find((r) => r.target === target && r.type === type)?.body_json ?? "null")?.data;
  assert.equal(rows.length, 4);
  const pr = data("plain", "ask.received");
  assert.deepEqual(Object.keys(pr).sort(), ["device_id", "id", "kind", "received_at"]);
  assert.deepEqual({ id: pr.id, device_id: pr.device_id, kind: pr.kind }, { id: body.id, device_id: d.id, kind: "question" });
  const pa = data("plain", "ask.answered");
  assert.deepEqual(Object.keys(pa).sort(), ["answered_at", "device_id", "id", "late", "state"]);
  assert.equal(pa.late, false);
  assert.equal(pa.state, "answered");
  for (const r of rows.filter((x) => x.target === "plain")) assert.ok(!r.body_json.includes("Private"), r.type);
  const ir = data("inbox", "ask.received");
  assert.equal(ir.text, "Private ask text");
  assert.equal(ir.hint, "route", "the hint goes with the text, to a hook with scope inbox only");
  assert.deepEqual(ir.attachments, [{ kind: "place", label: "Private label", value: "private-value" }]);
  const ia = data("inbox", "ask.answered");
  assert.equal(ia.text, "Private answer text");
  assert.equal(ia.short, "Private short");
});

test("webhook payload builders: each one alone gives text only with inbox", () => {
  const p = { id: "ask_x", device_id: "dev_x", kind: "question", hint: "route", received_at: "t", text: "T", attachments: [{ kind: "place", label: "L", value: "V", extra: "E" }] };
  assert.deepEqual(askReceived([], p), { id: "ask_x", device_id: "dev_x", kind: "question", received_at: "t" });
  assert.deepEqual(askReceived(["location", "health"], p), { id: "ask_x", device_id: "dev_x", kind: "question", received_at: "t" });
  assert.deepEqual(askReceived(["inbox"], p), { id: "ask_x", device_id: "dev_x", kind: "question", received_at: "t", text: "T", hint: "route", attachments: [{ kind: "place", label: "L", value: "V" }] });
  // No hint (an old phone): the inbox payload says hint null.
  assert.deepEqual(askReceived(["inbox"], { ...p, hint: null }).hint, null);
  const a = { id: "ask_x", device_id: "dev_x", state: "answered", answered_at: "t", late: false, text: "A", short: "S" };
  assert.deepEqual(askAnswered(["location"], a), { id: "ask_x", device_id: "dev_x", state: "answered", answered_at: "t", late: false });
  assert.deepEqual(askAnswered(["inbox"], a), { ...a });
});

test("pair --app earshot: a v2 link (pair=, no token=); the code makes a device with pack access ON; an Uplink code makes one with it OFF", async (t) => {
  const app = await setupS8(t);
  const env = testEnv(app.config.env.dataDir);
  const dirEnv = { ...env, UPLINK_DATA_DIR: app.config.env.dataDir };
  const r = cli(["pair", "--app", "earshot", "--name", "Test Agent", "--print-link-only"], dirEnv);
  assert.equal(r.code, 0, r.stderr);
  const link = r.stdout.trim();
  assert.match(link, /^earshot:\/\/connect\?v=2&url=https%3A%2F%2Fuplink\.example\.com&name=Test%20Agent&pair=upp_[A-Za-z0-9_-]{43}$/);
  assert.ok(!link.includes("token="));
  const codeRow = app.store.db.prepare("SELECT kind, app, tid FROM pair_codes").get() as Record<string, unknown>;
  assert.deepEqual({ ...codeRow }, { kind: "first", app: "earshot", tid: null });
  const pairCode = /pair=(upp_[A-Za-z0-9_-]{43})/.exec(link)?.[1] as string;
  const paired = await pairWith(app, pairCode);
  assert.equal(paired.status, 200, JSON.stringify(paired.body));
  const dev = app.store.db.prepare("SELECT pack_access, state FROM devices WHERE id = ?").get(paired.body.device_id as string) as { pack_access: number; state: string };
  assert.deepEqual({ ...dev }, { pack_access: 1, state: "active" });
  // An Uplink pair code (the S6a path): pack access OFF.
  const { code } = await import("./s6-helpers.ts");
  const up = await pairWith(app, code(app, "add", { tid: "u2" }));
  assert.equal(up.status, 200);
  assert.equal((app.store.db.prepare("SELECT pack_access FROM devices WHERE id = ?").get(up.body.device_id as string) as { pack_access: number }).pack_access, 0);
  // With a keyed device, the next Earshot code is kind add (a co-sign), like Uplink's.
  const r2 = cli(["pair", "--app", "earshot", "--name", "Test Agent", "--print-link-only"], dirEnv);
  assert.equal(r2.code, 0, r2.stderr);
  const kinds = app.store.db.prepare("SELECT kind FROM pair_codes WHERE app = 'earshot' ORDER BY created_at").all() as { kind: string }[];
  assert.deepEqual(kinds.map((k) => k.kind), ["first", "add"]);
});

test("pair --app earshot --v1: a token= link and a device with pack access ON; flags that do not fit are refused", async (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir);
  const r = cli(["pair", "--app", "earshot", "--name", "Test Agent", "--v1", "--print-link-only"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout.trim(), /^earshot:\/\/connect\?v=1&url=https%3A%2F%2Fuplink\.example\.com&name=Test%20Agent&token=upd_[A-Za-z0-9_-]{43}$/);
  assert.ok(!r.stdout.includes("pair="));
  const db = new DatabaseSync(`${dir}/uplink.db`);
  t.after(() => db.close());
  assert.deepEqual({ ...(db.prepare("SELECT pack_access, tid FROM devices").get() as object) }, { pack_access: 1, tid: null });
  assert.equal((db.prepare("SELECT count(*) AS n FROM pair_codes").get() as { n: number }).n, 0, "v1 makes no pair code");
  for (const args of [
    ["pair", "--app", "other", "--name", "x"],
    ["pair", "--name", "x", "--v1"],
    ["pair", "--app", "earshot"],
    ["pair", "--app", "earshot", "--name", "x", "--tid", "zz"],
    ["pair", "--app", "earshot", "--name", "x", "--recover"],
  ]) {
    const bad = cli(args, env);
    assert.notEqual(bad.code, 0, args.join(" "));
  }
  // An Uplink v1 pairing: pack access OFF.
  const up = cli(["pair", "--name", "Test iPhone", "--tid", "u1", "--print-link-only"], env);
  assert.equal(up.code, 0, up.stderr);
  const rows = db.prepare("SELECT name, pack_access FROM devices ORDER BY created_at").all() as { name: string; pack_access: number }[];
  assert.deepEqual(rows.map((x) => [x.name, x.pack_access]), [["Test Agent", 1], ["Test iPhone", 0]]);
  const list = cli(["device", "list"], env);
  assert.match(list.stdout, /name=Test Agent\t.*\tpack=on\t/);
  assert.match(list.stdout, /name=Test iPhone\t.*\tpack=off\t/);
});

test("migration 007: every device that exists before S8 gets pack_access 0; meta.ask_seq starts at 0", () => {
  const db = new DatabaseSync(":memory:");
  const all = readMigrations();
  migrate(db, all.slice(0, 6));
  db.prepare("INSERT INTO devices (id, name, tid, state, created_at) VALUES ('dev_old', 'Old phone', 'au', 'active', '2026-01-01T00:00:00.000Z')").run();
  migrate(db, all);
  assert.equal((db.prepare("SELECT pack_access FROM devices WHERE id = 'dev_old'").get() as { pack_access: number }).pack_access, 0);
  assert.equal((db.prepare("SELECT ask_seq FROM meta").get() as { ask_seq: number }).ask_seq, 0);
  db.close();
});

test("retention: answered, cancelled and expired asks older than asks.keep_days go; open asks stay", async (t) => {
  const app = await setupS8(t);
  const d = app.dev();
  const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const ids: Record<string, string> = {};
  for (const state of ["open", "answered", "cancelled", "expired"]) {
    const b = askBody();
    ids[state] = b.id as string;
    await postJson(app.url + "/asks", d.auth, b);
    app.store.db.prepare("UPDATE asks SET state = ?, changed_at = ? WHERE id = ?").run(state, old, b.id as string);
  }
  const fresh = askBody();
  await postJson(app.url + "/asks", d.auth, fresh);
  app.store.db.prepare("UPDATE asks SET state = 'answered' WHERE id = ?").run(fresh.id as string);
  assert.equal(pruneAsks(app.store.db, 30, Date.now()), 3);
  const left = (app.store.db.prepare("SELECT id FROM asks ORDER BY id").all() as { id: string }[]).map((r) => r.id).sort();
  assert.deepEqual(left, [ids.open, fresh.id].sort());
  assert.equal(loadConfig(testEnv(tempDir(t))).file.asks.keep_days, 30);
});

test("MCP tools/list: get_asks and answer_ask with scope inbox, put_context_pack with scope pack, none without", async (t) => {
  const app = await setupS8(t);
  const list = async (h: Record<string, string>) => {
    const r = await call(app.url + "/mcp", {
      method: "POST",
      headers: { ...h, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    return ((r.body as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } }).result.tools);
  };
  const both = await list(app.agent(["inbox", "pack"]));
  assert.deepEqual(both.map((x) => x.name), ["get_asks", "answer_ask", "put_context_pack"]);
  assert.deepEqual(both.map((x) => x.annotations.readOnlyHint), [true, false, false]);
  assert.deepEqual((await list(app.agent(["inbox"]))).map((x) => x.name), ["get_asks", "answer_ask"]);
  assert.deepEqual((await list(app.agent(["pack"]))).map((x) => x.name), ["put_context_pack"]);
  assert.deepEqual((await list(app.agent(["status"]))).map((x) => x.name), ["uplink_status"]);
});

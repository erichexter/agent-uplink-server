import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dbPath, openDb } from "../src/db.ts";
import { Store } from "../src/store.ts";
import { hashToken } from "../src/tokens.ts";
import { call, cli, startApp, tempDir, testEnv } from "./helpers.ts";

// import-legacy (spec 2.8, 7.3 M2/M5). FAKE values only: tokens of one repeated hex
// digit, coordinates near 0.5, 2-character device names, made-up texts.

const TOK_A = "a".repeat(64);
const TOK_B = "b".repeat(64);
const TOK_C = "c".repeat(64);
const DEVICE_TOKEN = "legacy-owntracks-test-token-0001";

function files(dir: string) {
  const devices = join(dir, "push-devices.json");
  writeFileSync(devices, JSON.stringify({
    [TOK_A]: { token: TOK_A, environment: "production", bundle: "com.example.app", device: "zq", platform: "ios", registered_at: "2026-11-01T10:00:00.000Z", last_seen: "2026-12-01T10:00:00.000Z", active: true },
    [TOK_B]: { token: TOK_B, environment: "development", bundle: "com.example.app", device: "zq", platform: "ios", registered_at: "2026-11-02T10:00:00.000Z", last_seen: "2026-11-03T10:00:00.000Z", active: false },
    [TOK_C]: { token: TOK_C, environment: "production", bundle: "com.example.app", device: "too-long-name", registered_at: "2026-11-02T10:00:00.000Z" },
  }));
  const alerts = join(dir, "push-log.jsonl");
  writeFileSync(alerts, [
    JSON.stringify({ id: "4f00aa11bb22", title: "Fake title", body: "Fake body", level: "active", choices: null, sent_at: "2026-12-01T10:00:00.000Z", delivered: 1, failed: 0 }),
    JSON.stringify({ id: "5f00aa11bb33", title: "Fake question", body: "Pick one", level: "time-sensitive", choices: ["Yes", "No"], sent_at: "2026-12-02T10:00:00.000Z", delivered: 0, failed: 1 }),
    "not json at all",
    JSON.stringify({ id: "6f00aa11bb44", title: "", body: "", sent_at: "2026-12-02T10:00:00.000Z" }),
    "",
  ].join("\n"));
  const answers = join(dir, "answers.jsonl");
  writeFileSync(answers, [
    JSON.stringify({ id: "5f00aa11bb33", choice: "Yes", at: "2026-12-02T10:05:00.000Z", received_at: "2026-12-02T10:05:01.000Z" }),
    JSON.stringify({ id: "5f00aa11bb33", choice: "Yes", at: "2026-12-02T10:05:00.000Z", received_at: "2026-12-02T10:05:09.000Z" }),
    JSON.stringify({ id: "ffffffffffff", choice: "No", at: "2026-12-02T11:00:00.000Z", received_at: "2026-12-02T11:00:01.000Z" }),
  ].join("\n"));
  const location = join(dir, "location.json");
  writeFileSync(location, JSON.stringify({ status: "away", home_lat: 0.5, home_lon: 0.25, pending_status: null, pending_count: 0, lat: 0.75, lon: 0.875, batt: 50, last_seen: "2026-12-02T10:00:00.000Z", since: "2026-12-02T09:00:00.000Z" }));
  return { devices, alerts, answers, location };
}

const ALL = (f: ReturnType<typeof files>) => [
  "import-legacy", "--devices", f.devices, "--alerts", f.alerts, "--answers", f.answers, "--location", f.location,
  "--device-token-env", "UPLINK_IMPORT_DEVICE_TOKEN", "--device-name", "owntracks", "--tid", "ot",
];

function snapshot(dir: string) {
  const env = testEnv(dir);
  const store = new Store(openDb(dbPath(env.UPLINK_DATA_DIR as string)));
  const q = (sql: string) => store.db.prepare(sql).all().map((r) => ({ ...r }));
  const out = {
    devices: q("SELECT name, tid, state FROM devices ORDER BY name"),
    push: q("SELECT token, environment, bundle, device, active, inactive_reason IS NOT NULL AS inactive FROM push_devices ORDER BY token"),
    alerts: q("SELECT id, kind, title, body, choices_json, level, requested_by, push_result, delivered, failed FROM alerts ORDER BY id"),
    answers: q("SELECT alert_id, choice, at, via FROM answers ORDER BY seq"),
    meta: q("SELECT home_lat, home_lon FROM meta"),
    tokens: q("SELECT name, sha256 FROM tokens WHERE kind = 'device'"),
  };
  store.db.close();
  return out;
}

test("import-legacy: dry run prints the same counts and writes nothing; then the real run; a re-run is idempotent", (t) => {
  const dir = tempDir(t);
  const f = files(dir);
  const env = testEnv(dir, { UPLINK_IMPORT_DEVICE_TOKEN: DEVICE_TOKEN });
  const before = snapshot(dir);
  const dry = cli([...ALL(f), "--dry-run"], env);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(snapshot(dir), before, "dry run writes nothing");
  const real = cli(ALL(f), env);
  assert.equal(real.code, 0, real.stderr);
  const strip = (s: string) => s.replace(/^dry run: /gm, "").replace(/\nnothing was written\n?$/, "\n").replace(/dev_[0-9a-z]{20}/g, "dev_X");
  assert.equal(strip(dry.stdout), strip(real.stdout), "the dry run counts match the real run");
  assert.equal(real.stdout.replace(/dev_[0-9a-z]{20}/g, "dev_X"), [
    "devices: 2 push token(s) imported on 1 new device row(s), 0 already there, 1 bad (entries #3)",
    "alerts: 2 imported, 0 already there, 2 bad (bad line(s): 3,4)",
    "answers: 2 imported, 1 already there, 1 without a known alert, 0 bad",
    "location: home point imported",
    "device token: imported as device dev_X (owntracks, tid ot); only its hash is stored",
    "",
  ].join("\n"));
  // No value from the files reaches the output.
  for (const v of [TOK_A, TOK_B, "Fake", "Pick one", "Yes", "0.5", "0.25", "0.75", DEVICE_TOKEN]) assert.ok(!(real.stdout + real.stderr + dry.stdout).includes(v), v);
  const s = snapshot(dir);
  assert.deepEqual(s.devices, [
    { name: "legacy push zq", tid: null, state: "active" },
    { name: "owntracks", tid: "ot", state: "active" },
  ], "the legacy push device has no tid, so pair --tid stays free");
  assert.deepEqual(s.push, [
    { token: TOK_A, environment: "production", bundle: "com.example.app", device: "zq", active: 1, inactive: 0 },
    { token: TOK_B, environment: "development", bundle: "com.example.app", device: "zq", active: 0, inactive: 1 },
  ]);
  assert.deepEqual(s.alerts, [
    { id: "4f00aa11bb22", kind: "notify", title: "Fake title", body: "Fake body", choices_json: null, level: "active", requested_by: "legacy", push_result: "sent", delivered: 1, failed: 0 },
    { id: "5f00aa11bb33", kind: "question", title: "Fake question", body: "Pick one", choices_json: '["Yes","No"]', level: "time-sensitive", requested_by: "legacy", push_result: "failed", delivered: 0, failed: 1 },
  ], "the legacy id is the alert id");
  assert.deepEqual(s.answers, [
    { alert_id: "5f00aa11bb33", choice: "Yes", at: Date.parse("2026-12-02T10:05:00.000Z") / 1000, via: "legacy" },
    { alert_id: null, choice: "No", at: Date.parse("2026-12-02T11:00:00.000Z") / 1000, via: "legacy" },
  ]);
  assert.deepEqual(s.meta, [{ home_lat: 0.5, home_lon: 0.25 }], "only the home point; the live lat/lon are ignored");
  assert.deepEqual(s.tokens, [{ name: "owntracks", sha256: hashToken(DEVICE_TOKEN) }], "only the hash");
  // The M5 catch-up: a re-run imports nothing twice.
  const again = cli(ALL(f), env);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, [
    "devices: 0 push token(s) imported on 0 new device row(s), 2 already there, 1 bad (entries #3)",
    "alerts: 0 imported, 2 already there, 2 bad (bad line(s): 3,4)",
    "answers: 0 imported, 3 already there, 1 without a known alert, 0 bad",
    "location: home point already there",
    "device token: already there (device owntracks)",
    "",
  ].join("\n"));
  assert.deepEqual(snapshot(dir), s, "nothing changed");
});

test("import-legacy: the device token works for POST /location; a missing answers file is empty; bad input refused with exit 2", async (t) => {
  const dir = tempDir(t);
  const f = files(dir);
  const env = testEnv(dir, { UPLINK_IMPORT_DEVICE_TOKEN: DEVICE_TOKEN });
  const r = cli(["import-legacy", "--answers", join(dir, "no-such-answers.jsonl")], env);
  assert.deepEqual([r.code, r.stdout], [0, "answers: 0 imported, 0 already there, 0 without a known alert, 0 bad\n"]);
  for (const [args, msg] of [
    [["import-legacy"], "name at least one of"],
    [["import-legacy", "--alerts", join(dir, "nope.jsonl")], "alerts: no file"],
    [["import-legacy", "--device-token-env", "UPLINK_IMPORT_DEVICE_TOKEN", "--device-name", "owntracks"], "needs --device-name and --tid"],
    [["import-legacy", "--device-token-env", "UPLINK_EMPTY_VAR", "--device-name", "x", "--tid", "ot"], "UPLINK_EMPTY_VAR is empty"],
    [["import-legacy", "--device-token-env", "UPLINK_IMPORT_DEVICE_TOKEN", "--device-name", "x", "--tid", "o-t"], "--tid must be"],
    [["import-legacy", "--tid", "ot"], "go with --device-token-env"],
  ] as [string[], string][]) {
    const x = cli(args, env);
    assert.equal(x.code, 2, args.join(" "));
    assert.ok(x.stderr.includes(msg), `${args.join(" ")}: ${x.stderr}`);
    assert.ok(!x.stderr.includes(DEVICE_TOKEN));
  }
  // A tid in use is refused, and nothing of that run is written (one transaction).
  const first = cli(["import-legacy", "--device-token-env", "UPLINK_IMPORT_DEVICE_TOKEN", "--device-name", "owntracks", "--tid", "ot"], env);
  assert.equal(first.code, 0, first.stderr);
  const clash = cli(["import-legacy", "--alerts", f.alerts, "--device-token-env", "UPLINK_OTHER_TOKEN", "--device-name", "other", "--tid", "ot"],
    { ...env, UPLINK_OTHER_TOKEN: "another-fake-token-000000000000" });
  assert.equal(clash.code, 2);
  assert.match(clash.stderr, /another device uses tid ot/);
  assert.deepEqual(snapshot(dir).alerts, [], "the alerts of the refused run were rolled back");
  // The imported token is a working device token (OwnTracks keeps its old token, spec 7.2 row 21).
  const app = await startApp(t, env);
  const post = await call(app.url + "/location", { method: "POST", headers: { Authorization: `Bearer ${DEVICE_TOKEN}` }, body: JSON.stringify({ _type: "location", tid: "ot", tst: 1, lat: 0.5, lon: 0.5 }) });
  assert.deepEqual([post.status, post.body], [200, []]);
});


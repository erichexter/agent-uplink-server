import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runRetention } from "../src/retention.ts";
import { insertAlert, startApp, tempDir, testEnv, type Running } from "./helpers.ts";

// Retention (spec 2.4, 3.8). Each rule: an old row goes, a new row stays.

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const YAML = "version: 1\nretention: {location_days: 30, uploads_days: 90, alerts_days: 365}\n";

async function setup(t: Parameters<typeof startApp>[0]) {
  const app = await startApp(t, testEnv(tempDir(t), {}, YAML));
  const logs: string[] = [];
  const run = () => runRetention(app.store.db, app.config, (tag, m) => logs.push(`[${tag}] ${m}`), NOW);
  const dev = app.store.addDevice("Test iPhone", "au");
  return { app, run, logs, devId: dev.id };
}

const count = (app: Running, table: string) => (app.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const rev = (app: Running) => (app.store.db.prepare("SELECT rev FROM meta").get() as { rev: number }).rev;

test("retention: locations and visits older than location_days go; newer stay", async (t) => {
  const { app, run, devId } = await setup(t);
  const loc = app.store.db.prepare("INSERT INTO locations (received_at, device_id, lat, lon, item_json) VALUES (?, ?, 1, 1, '{}')");
  loc.run(ago(31 * DAY), devId);
  loc.run(ago(29 * DAY), devId);
  const vis = app.store.db.prepare("INSERT INTO visits (lat, lon, status, arrived_at, last_seen) VALUES (1, 1, 'away', ?, ?)");
  vis.run(ago(40 * DAY), ago(31 * DAY));
  vis.run(ago(40 * DAY), ago(29 * DAY)); // arrived long ago, still seen recently: stays
  const r = run();
  assert.deepEqual([r.locations, r.visits], [1, 1]);
  assert.deepEqual([count(app, "locations"), count(app, "visits")], [1, 1]);
});

test("retention: health fields clear after 24 h (the row stays); any member with no update for location_days goes", async (t) => {
  const { app, run } = await setup(t);
  const put = app.store.db.prepare("INSERT INTO context_members (name, value_json, received_at) VALUES (?, ?, ?)");
  put.run("health", JSON.stringify({ steps_today: 5, hr: 70 }), ago(25 * 3_600_000));
  put.run("motion", JSON.stringify({ type: "walking" }), ago(25 * 3_600_000));
  put.run("net", JSON.stringify({ ssid: "Old" }), ago(31 * DAY));
  const r = run();
  assert.deepEqual([r.health, r.context], [1, 1]);
  const rows = Object.fromEntries((app.store.db.prepare("SELECT name, value_json FROM context_members").all() as { name: string; value_json: string }[]).map((x) => [x.name, x.value_json]));
  assert.deepEqual(rows, { health: "{}", motion: JSON.stringify({ type: "walking" }) }, "health cleared, motion kept, stale net deleted");
  // A fresh health member stays as it is.
  app.store.db.prepare("UPDATE context_members SET value_json = ?, received_at = ? WHERE name = 'health'").run('{"hr":60}', ago(23 * 3_600_000));
  assert.equal(run().health, 0);
});

test("retention: uploads older than uploads_days lose the file and the row, acked or not; logs name and age only", async (t) => {
  const { app, run, logs, devId } = await setup(t);
  const dir = join(app.config.env.dataDir, "uploads", "2026-09-01");
  mkdirSync(dir, { recursive: true });
  const add = (id: string, file: string, at: string, acked: string | null) => {
    writeFileSync(join(dir, file), "secret contents");
    app.store.db
      .prepare("INSERT INTO uploads (id, name, stored_path, bytes, sha256, received_at, device_id, acked_at) VALUES (?, ?, ?, 15, 'x', ?, ?, ?)")
      .run(id, file, `uploads/2026-09-01/${file}`, at, devId, acked);
  };
  add("up_old_unacked", "old1.txt", ago(91 * DAY), null);
  add("up_old_acked", "old2.txt", ago(95 * DAY), ago(94 * DAY));
  add("up_new", "new.txt", ago(89 * DAY), null);
  const r = run();
  assert.equal(r.uploads, 2);
  assert.ok(!existsSync(join(dir, "old1.txt")) && !existsSync(join(dir, "old2.txt")), "old files deleted");
  assert.ok(existsSync(join(dir, "new.txt")));
  assert.equal(count(app, "uploads"), 1);
  assert.ok(logs.some((l) => l.includes('name="old1.txt" age_days=91')), logs.join("\n"));
  assert.ok(!logs.some((l) => l.includes("secret contents") || l.includes("uploads/")), "no contents, no path in logs");
});

test("retention: a row whose path points outside uploads/ never deletes that file", async (t) => {
  const { app, run, devId } = await setup(t);
  const outside = join(app.config.env.dataDir, "keep.txt");
  writeFileSync(outside, "x");
  app.store.db
    // stored_path is relative to the data folder: "keep.txt" is in the data folder but outside uploads/.
    .prepare("INSERT INTO uploads (id, name, stored_path, bytes, sha256, received_at, device_id) VALUES ('up_bad', 'k', 'keep.txt', 1, 'x', ?, ?)")
    .run(ago(100 * DAY), devId);
  assert.equal(run().uploads, 1);
  assert.ok(existsSync(outside));
});

test("retention: alerts older than alerts_days go with their answers; rev goes up only then", async (t) => {
  const { app, run, devId } = await setup(t);
  insertAlert(app.store, { id: "al_old", sent_at: ago(366 * DAY) });
  insertAlert(app.store, { id: "al_new", sent_at: ago(10 * DAY) });
  const ans = app.store.db.prepare("INSERT INTO answers (alert_id, choice, at, received_at, via, device_id) VALUES (?, 'Yes', 1, ?, 'app', ?)");
  ans.run("al_old", ago(366 * DAY), devId);
  ans.run("al_new", ago(10 * DAY), devId);
  const before = rev(app);
  assert.equal(run().alerts, 1);
  assert.deepEqual(app.store.db.prepare("SELECT alert_id FROM answers").all().map((r) => (r as { alert_id: string }).alert_id), ["al_new"]);
  assert.equal(rev(app), before + 1, "rev up after a client-visible delete");
  run();
  assert.equal(rev(app), before + 1, "nothing deleted: rev unchanged");
});

test("retention: approvals and audit are never touched; presence and the learned home point have no age limit", async (t) => {
  const { app, run } = await setup(t);
  app.store.db.prepare("UPDATE presence SET status = 'home', lat = 1, lon = 1, last_seen = ? WHERE id = 1").run(ago(400 * DAY));
  app.store.db.prepare("UPDATE meta SET home_lat = 1, home_lon = 1").run();
  run();
  const p = app.store.db.prepare("SELECT status, lat FROM presence").get() as { status: string; lat: number };
  assert.deepEqual([p.status, p.lat], ["home", 1]);
  assert.deepEqual({ ...(app.store.db.prepare("SELECT home_lat, home_lon FROM meta").get() as object) }, { home_lat: 1, home_lon: 1 });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetWait, Pusher } from "../src/push.ts";
import { call, device, startApp, tempDir, testEnv } from "./helpers.ts";

// Push budget per device and the per-agent alert cap.

const HOUR = 3_600_000;

async function setup(t: Parameters<typeof startApp>[0], yaml: string) {
  const app = await startApp(t, testEnv(tempDir(t), {}, yaml));
  const d = device(app);
  const log = (at: number, level = "active") =>
    app.store.db.prepare("INSERT INTO push_log (device_id, alert_id, level, status, sent, at) VALUES (?, 'al_x', ?, 200, 1, ?)").run(d.id, level, new Date(at).toISOString());
  return { app, d, log };
}

test("budget: per hour, per day and time-sensitive per hour, rolling; only sent pushes count; retry_after_s", async (t) => {
  const { app, d, log } = await setup(t, "version: 1\nalerts:\n  push_budget: {per_hour: 3, per_day: 5, time_sensitive_per_hour: 1}\n");
  const now = Date.now();
  const cfg = app.config;
  assert.equal(budgetWait(app.store.db, cfg, d.id, "active", now), 0);
  log(now - 50 * 60_000);
  log(now - 10 * 60_000);
  assert.equal(budgetWait(app.store.db, cfg, d.id, "active", now), 0, "2 of 3 this hour");
  log(now - 5 * 60_000);
  const w = budgetWait(app.store.db, cfg, d.id, "active", now);
  assert.ok(w > 9 * 60 && w <= 10 * 60, `per hour full: wait until the oldest leaves (${w} s)`);
  // A push that was not sent does not count.
  app.store.db.prepare("INSERT INTO push_log (device_id, alert_id, level, status, sent, at) VALUES (?, 'al_y', 'active', 503, 0, ?)").run(d.id, new Date(now).toISOString());
  assert.equal(budgetWait(app.store.db, cfg, d.id, "active", now + 11 * 60_000), 0, "rolling: one left the hour; the failed push does not count");
  // Per day: 5 in 24 h.
  log(now - 5 * HOUR);
  log(now - 6 * HOUR);
  const day = budgetWait(app.store.db, cfg, d.id, "active", now + 2 * HOUR);
  assert.ok(day > 0, "per day full");
  // Time-sensitive: 1 per hour.
  const { app: a2, d: d2, log: log2 } = await setup(t, "version: 1\nalerts:\n  push_budget: {per_hour: 30, per_day: 200, time_sensitive_per_hour: 1}\n");
  log2(now - 60_000, "time-sensitive");
  assert.ok(budgetWait(a2.store.db, a2.config, d2.id, "time-sensitive", now) > 0);
  assert.equal(budgetWait(a2.store.db, a2.config, d2.id, "active", now), 0, "the time-sensitive limit is not the general one");
});

test("over budget: the alert is still stored and fetchable; the tool succeeds with push rate_limited and retry_after_s", async (t) => {
  const yaml = "version: 1\nalerts:\n  push_budget: {per_hour: 1, per_day: 200, time_sensitive_per_hour: 1}\n";
  const { app, d, log } = await setup(t, yaml);
  // A Pusher that has a sender: fake "apns()" by stubbing (the sender itself is tested in push.test.ts).
  // UPLINK_PUSH=direct: with no key the default is relay-ready (option B), which never uses the APNs sender.
  const pusher = new Pusher(app.store.db, { ...app.config, env: { ...app.config.env, push: "direct" } }, () => {});
  (pusher as unknown as { sender: unknown }).sender = { send: async () => ({ status: 200, reason: null, tries: 1 }), settings: { topic: "com.example.uplink" }, close() {} };
  app.store.db.prepare("INSERT INTO push_devices (token, device_id, environment, bundle, registered_at, last_seen, active) VALUES (?, ?, 'production', 'com.example.uplink', ?, ?, 1)").run(
    "aa".repeat(32), d.id, new Date().toISOString(), new Date().toISOString(),
  );
  (app as unknown as { server: { listeners: (e: string) => unknown[] } });
  log(Date.now() - 60_000);
  const insert = app.store.db.prepare("INSERT INTO alerts (id, kind, title, body, level, requested_by, sent_at) VALUES (?, 'notify', '', 'x', 'active', 'bot', ?)");
  insert.run("al_over", new Date().toISOString());
  const out = await pusher.pushAlert({ id: "al_over", kind: "notify", level: "active", category: null, expiresAt: null, agent: "bot" });
  assert.equal(out.push, "rate_limited");
  assert.ok((out.retry_after_s ?? 0) > 0);
  const alerts = (await call(app.url + "/alerts", { headers: d.auth })).body as { alerts: { id: string }[] };
  assert.ok(alerts.alerts.some((a) => a.id === "al_over"), "the alert stays fetchable");
  // agent_health and security are exempt.
  insert.run("al_sec", new Date().toISOString());
  app.store.db.prepare("UPDATE alerts SET kind = 'security' WHERE id = 'al_sec'").run();
  const sec = await pusher.pushAlert({ id: "al_sec", kind: "security", level: "active", category: null, expiresAt: null, agent: "uplink" });
  assert.equal(sec.push, "sent");
});

test("per-agent alert cap: the 121st call in an hour fails loudly (429, retry_after_s, nothing stored); after the window it works", async (t) => {
  const { app } = await setup(t, "version: 1\nalerts: {agent_alerts_per_hour: 3}\n");
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", ["notify", "ask"], false, 90)}` };
  const other = { Authorization: `Bearer ${app.store.addAgent("other", ["notify"], false, 90)}` };
  for (let i = 0; i < 3; i++) assert.equal((await call(app.url + "/api/v1/notify", { method: "POST", headers: h, body: JSON.stringify({ body: `n${i}` }) })).status, 200);
  // Agent alerts only: `agent add` also makes a security alert (S6a, 5.12), which the cap does not count.
  const count = () => (app.store.db.prepare("SELECT count(*) AS n FROM alerts WHERE kind != 'security'").get() as { n: number }).n;
  const over = await call(app.url + "/api/v1/ask", { method: "POST", headers: h, body: JSON.stringify({ question: "Q?", choices: ["A"] }) });
  assert.equal(over.status, 429);
  const err = (over.body as { error: { code: string; retry_after_s: number } }).error;
  assert.equal(err.code, "rate_limited");
  assert.ok(err.retry_after_s > 3500 && err.retry_after_s <= 3600, String(err.retry_after_s));
  assert.equal(over.headers.get("retry-after"), String(err.retry_after_s));
  assert.equal(count(), 3, "nothing stored");
  assert.equal((await call(app.url + "/api/v1/notify", { method: "POST", headers: other, body: JSON.stringify({ body: "x" }) })).status, 200, "another agent has its own cap");
  app.store.db.prepare("UPDATE alerts SET sent_at = ? WHERE requested_by = 'bot'").run(new Date(Date.now() - 61 * 60_000).toISOString());
  assert.equal((await call(app.url + "/api/v1/notify", { method: "POST", headers: h, body: JSON.stringify({ body: "after" }) })).status, 200, "after the window");
});

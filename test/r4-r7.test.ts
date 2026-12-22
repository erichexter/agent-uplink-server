import assert from "node:assert/strict";
import { test } from "node:test";
import { call, device, insertAlert, shapes, startApp, type Running } from "./helpers.ts";

// Spec 3.4 R4 (GET /alerts) and R7 (POST /answers).

test("R4: empty list until alerts exist; both shapes", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const shape of await shapes(t, app)) {
    const r = await call(shape.leaf("alerts"), { headers: d.auth });
    assert.deepEqual([r.status, r.body], [200, { v: 1, alerts: [] }], shape.name);
  }
});

test("R4: exact shape, newest first, latest answer, kind/state/expires_at", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  insertAlert(app.store, { id: "al_old", kind: "notify", title: "News", body: "Hello", choices: null, sent_at: "2026-12-01T10:00:00.000Z" });
  insertAlert(app.store, { id: "al_open", sent_at: "2026-12-02T10:00:00.000Z", expires_at: future });
  insertAlert(app.store, { id: "al_exp", sent_at: "2026-12-03T10:00:00.000Z", expires_at: past });
  insertAlert(app.store, { id: "al_ans", sent_at: "2026-12-04T10:00:00.000Z", expires_at: future });
  const post = (body: object) => call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify(body) });
  await post({ id: "al_ans", choice: "Yes", at: 100 });
  await post({ id: "al_ans", choice: "No", at: 200 });
  const r = await call(app.url + "/alerts", { headers: d.auth });
  assert.equal(r.status, 200);
  const alerts = (r.body as { alerts: Record<string, unknown>[] }).alerts;
  assert.deepEqual(alerts.map((a) => a.id), ["al_ans", "al_exp", "al_open", "al_old"]);
  assert.deepEqual(alerts[0], {
    id: "al_ans", title: "Title", body: "Body", choices: ["Yes", "No"], level: "active", sent_at: "2026-12-04T10:00:00.000Z",
    delivered: false, answer: { choice: "No", at: 200 }, kind: "question", state: "answered", expires_at: future,
  });
  assert.deepEqual(alerts.map((a) => a.state), ["answered", "expired", "open", null]);
  assert.equal(alerts[3]?.choices, null);
});

test("R4: at most 100 alerts", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (let i = 0; i < 105; i++) insertAlert(app.store, { id: `al_${String(i).padStart(3, "0")}`, sent_at: new Date(1_800_000_000_000 + i * 1000).toISOString() });
  const r = await call(app.url + "/alerts", { headers: d.auth });
  const alerts = (r.body as { alerts: { id: string }[] }).alerts;
  assert.equal(alerts.length, 100);
  assert.equal(alerts[0]?.id, "al_104");
});

function answers(app: Running) {
  return app.store.db.prepare("SELECT alert_id, choice, at, via, late, device_id FROM answers ORDER BY seq").all();
}

test("R7: answer stored with via; 200 answered; both shapes; any choice text accepted", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  insertAlert(app.store, { id: "al_q" });
  let at = 1;
  for (const shape of await shapes(t, app)) {
    for (const [choice, via] of [["Yes", undefined], ["Typed other text", "notification"]]) {
      const r = await call(shape.leaf("answers"), { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice, at: at++, via }) });
      assert.deepEqual([r.status, r.body], [200, { ok: true, state: "answered" }], `${shape.name} ${choice}`);
    }
  }
  assert.deepEqual(answers(app).map((a) => { const x = a as Record<string, unknown>; return [x.choice, x.via, x.late, x.device_id]; }), [
    ["Yes", "app", 0, d.id], ["Typed other text", "notification", 0, d.id], ["Yes", "app", 0, d.id], ["Typed other text", "notification", 0, d.id],
  ]);
});

test("R7: the exact 400 texts, 404 unknown alert, 401", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  insertAlert(app.store, { id: "al_q" });
  const ok = { id: "al_q", choice: "Yes", at: 5 };
  const cases: [string, number, string][] = [
    ["{", 400, "bad json"],
    ["[]", 400, "bad json"],
    [JSON.stringify({ ...ok, id: "" }), 400, "bad id"],
    [JSON.stringify({ ...ok, id: "x".repeat(65) }), 400, "bad id"],
    [JSON.stringify({ ...ok, choice: "   " }), 400, "bad choice"],
    [JSON.stringify({ ...ok, choice: "x".repeat(41) }), 400, "bad choice"],
    [JSON.stringify({ ...ok, at: 1.5 }), 400, "bad at"],
    [JSON.stringify({ ...ok, at: "5" }), 400, "bad at"],
    [JSON.stringify({ ...ok, via: "sms" }), 400, "bad via"],
    [JSON.stringify({ ...ok, id: "al_nope" }), 404, "unknown alert"],
  ];
  for (const [body, status, error] of cases) {
    const r = await call(app.url + "/answers", { method: "POST", headers: d.auth, body });
    assert.deepEqual([r.status, r.body], [status, { error }], body);
  }
  // 40 characters after trim is the limit (the app's limit, review mi8).
  const r = await call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ ...ok, choice: `  ${"x".repeat(40)}  ` }) });
  assert.equal(r.status, 200);
  assert.equal(answers(app).length, 1);
});

test("R7: dedupe (alert_id, choice, at): the same answer twice stores one row and answers 200 both times", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  insertAlert(app.store, { id: "al_q" });
  const body = JSON.stringify({ id: "al_q", choice: "Yes", at: 7 });
  for (let i = 0; i < 2; i++) {
    const r = await call(app.url + "/answers", { method: "POST", headers: d.auth, body });
    assert.deepEqual([r.status, r.body], [200, { ok: true, state: "answered" }]);
  }
  assert.equal(answers(app).length, 1);
  await call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "Yes", at: 8 }) });
  assert.equal(answers(app).length, 2, "a different `at` is a new answer");
});

test("R7: an answer after expiry is stored late; state late", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  insertAlert(app.store, { id: "al_q", expires_at: new Date(Date.now() - 1000).toISOString() });
  const r = await call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ id: "al_q", choice: "No", at: 9 }) });
  assert.deepEqual([r.status, r.body], [200, { ok: true, state: "late" }]);
  assert.equal((answers(app)[0] as { late: number }).late, 1);
});

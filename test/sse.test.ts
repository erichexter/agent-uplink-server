import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AGENT_SCOPES } from "../src/tokens.ts";
import { call, device, startApp, type Running } from "./helpers.ts";

// Spec 4.1, waiting tools: SSE headers at once, ": keepalive" every 15 s (a fake clock: timeScale 0.01, so 150 ms),
// progress notifications with a progressToken, the result as one message event, early return on a change, end at wait_s.

const SCALE = 0.01;
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

type Stream = { status: number; type: string | null; headersMs: number; totalMs: number; text: string };

async function rawCall(app: Running, token: string, body: unknown, onHeaders?: () => void): Promise<Stream> {
  const started = performance.now();
  const r = await fetch(app.url + "/mcp", { method: "POST", headers: { ...HEADERS, Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const headersMs = performance.now() - started;
  onHeaders?.();
  const text = await r.text();
  return { status: r.status, type: r.headers.get("content-type"), headersMs, totalMs: performance.now() - started, text };
}

const callMsg = (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => ({
  jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
});

function resultOf(text: string): Record<string, unknown> {
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as { id?: number; result?: { content: { text: string }[] } });
  const msg = data.find((d) => d.id === 7);
  assert.ok(msg?.result, `no result in ${text.slice(0, 300)}`);
  return JSON.parse(msg.result.content[0]?.text ?? "null") as Record<string, unknown>;
}

test("SSE: get_answers with wait_s answers as text/event-stream at once, keeps alive, ends at wait_s", async (t) => {
  const app = await startApp(t, undefined, { timeScale: SCALE });
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  // wait_s 100 x 0.01 = 1 s of real time; keep-alive every 15 s x 0.01 = 150 ms.
  const s = await rawCall(app, token, callMsg("get_answers", { wait_s: 100 }));
  assert.equal(s.status, 200);
  assert.match(s.type ?? "", /^text\/event-stream/);
  assert.ok(s.headersMs < 1000, `headers after ${s.headersMs.toFixed(0)} ms`);
  const keepalives = s.text.split("\n").filter((l) => l === ": keepalive").length;
  assert.ok(keepalives >= 4, `${keepalives} keep-alive comments in about 1 s`);
  assert.ok(s.totalMs >= 950 && s.totalMs < 3000, `ended after ${s.totalMs.toFixed(0)} ms`);
  assert.deepEqual(resultOf(s.text), { answers: [], last_seq: 0 });
});

test("SSE: a new answer ends the wait early; a quick tool answers as JSON", async (t) => {
  const app = await startApp(t, undefined, { timeScale: SCALE });
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const quick = await rawCall(app, token, callMsg("ask_user", { question: "Tea?", choices: ["Yes", "No"] }));
  assert.match(quick.type ?? "", /^application\/json/, "no wait_s: JSON");
  const qid = (JSON.parse(JSON.parse(quick.text).result.content[0].text) as { id: string }).id;
  const d = device(app);
  // wait_s 600 x 0.01 = 6 s; the answer arrives after about 300 ms.
  const pending = rawCall(app, token, callMsg("get_answers", { ids: [qid], wait_s: 600 }));
  await new Promise((r) => setTimeout(r, 300));
  await call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ id: qid, choice: "Yes", at: 1 }) });
  const s = await pending;
  assert.ok(s.totalMs < 3000, `returned after ${s.totalMs.toFixed(0)} ms, not at wait_s`);
  const res = resultOf(s.text) as { answers: { alert_id: string; choice: string }[] };
  assert.deepEqual(res.answers.map((a) => [a.alert_id, a.choice]), [[qid, "Yes"]]);
});

test("SSE: ask_user with wait_s returns the answer; a legacy context answer wakes it too", async (t) => {
  const app = await startApp(t, undefined, { timeScale: SCALE });
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const d = device(app);
  const pending = rawCall(app, token, callMsg("ask_user", { question: "Tea?", choices: ["Yes", "No"], wait_s: 600 }));
  let qid: string | undefined;
  for (let i = 0; i < 50 && !qid; i++) {
    await new Promise((r) => setTimeout(r, 50));
    qid = (app.store.db.prepare("SELECT id FROM alerts WHERE kind = 'question'").get() as { id: string } | undefined)?.id;
  }
  assert.ok(qid);
  await call(app.url + "/location", {
    method: "POST", headers: d.auth,
    body: JSON.stringify({ _type: "location", tid: "au", lat: 1, lon: 1, context: { v: 1, answer: { id: qid, choice: "No", at: 5 } } }),
  });
  const s = await pending;
  const res = resultOf(s.text);
  assert.equal(res.state, "answered");
  assert.deepEqual(res.answer, { choice: "No", at: 5, via: "context", late: false });
  assert.ok(s.totalMs < 4000);
});

test("SSE: with a progressToken the server sends notifications/progress while it waits", async (t) => {
  const app = await startApp(t, undefined, { timeScale: SCALE });
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const s = await rawCall(app, token, callMsg("get_answers", { wait_s: 60 }, { progressToken: "p1" }));
  const progress = s.text.split("\n").filter((l) => l.startsWith("data: ") && l.includes("notifications/progress") && l.includes('"p1"'));
  assert.ok(progress.length >= 2, `${progress.length} progress messages in 600 ms`);
  const none = await rawCall(app, token, callMsg("get_answers", { wait_s: 60 }));
  assert.ok(!none.text.includes("notifications/progress"), "no token: no progress");
});

test("SSE: a client that disconnects ends the wait (no leak)", async (t) => {
  const app = await startApp(t, undefined, { timeScale: 1 });
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const ctl = new AbortController();
  const p = fetch(app.url + "/mcp", { method: "POST", signal: ctl.signal, headers: { ...HEADERS, Authorization: `Bearer ${token}` }, body: JSON.stringify(callMsg("get_answers", { wait_s: 600 })) });
  const r = await p;
  assert.match(r.headers.get("content-type") ?? "", /event-stream/);
  ctl.abort();
  await r.text().catch(() => "");
  // The server closes the stream; the store change bus has no waiter left.
  await new Promise((r2) => setTimeout(r2, 200));
  const bus = (app.store.changes as unknown as { bus: { listenerCount: (k: string) => number } }).bus;
  assert.equal(bus.listenerCount("answers"), 0);
});

test("at most 8 waiting calls per agent; the 9th is rate_limited; another agent is not affected", async (t) => {
  const app = await startApp(t, undefined, { timeScale: SCALE });
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90)}` };
  const other = { Authorization: `Bearer ${app.store.addAgent("other", DEFAULT_AGENT_SCOPES, false, 90)}` };
  // wait_s 600 x 0.01 = 6 s each.
  const waits = Array.from({ length: 8 }, () => call(app.url + "/api/v1/answers?wait_s=600", { headers: h }));
  await new Promise((r) => setTimeout(r, 300));
  const ninth = await call(app.url + "/api/v1/answers?wait_s=600", { headers: h });
  assert.deepEqual([ninth.status, (ninth.body as { error: { code: string } }).error.code], [429, "rate_limited"]);
  const quick = await call(app.url + "/api/v1/answers", { headers: h });
  assert.equal(quick.status, 200, "a call without wait_s needs no slot");
  const otherWait = call(app.url + "/api/v1/answers?wait_s=100", { headers: other });
  assert.equal((await otherWait).status, 200, "another agent has its own slots");
  for (const w of await Promise.all(waits)) assert.equal(w.status, 200);
  const again = await call(app.url + "/api/v1/answers?wait_s=10", { headers: h });
  assert.equal(again.status, 200, "slots come back when the waits end");
});

test("ask_user: the wait ends at expires_at, not at wait_s (state expired on time)", async (t) => {
  const app = await startApp(t, undefined, { timeScale: 1 });
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90)}` };
  const started = performance.now();
  const r = await call(app.url + "/api/v1/ask", { method: "POST", headers: h, body: JSON.stringify({ question: "Q?", choices: ["A"], timeout_s: 60, wait_s: 600 }) });
  const s = (performance.now() - started) / 1000;
  assert.equal(r.status, 200);
  assert.equal((r.body as { state: string }).state, "expired");
  assert.ok(s >= 59 && s < 70, `returned after ${s.toFixed(1)} s`);
});

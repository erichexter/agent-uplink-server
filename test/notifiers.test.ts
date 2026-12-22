import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OutboxWorker, RETRY_S } from "../src/outbox.ts";
import { notifierTest } from "../src/s4-cli.ts";
import { DEFAULT_AGENT_SCOPES } from "../src/tokens.ts";
import { call, startApp, tempDir, testEnv } from "./helpers.ts";

// Notifier bridge (spec 3.10) through the outbox, against a fake ntfy and a fake Pushover.

type Hit = { headers: IncomingHttpHeaders; body: string; path: string };

async function fake(t: { after: (fn: () => unknown) => void }, status: () => number = () => 200) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ headers: req.headers, body, path: req.url ?? "/" });
      res.writeHead(status()).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
  return { hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function setup(t: Parameters<typeof startApp>[0], notifiers: string, extra: Record<string, string> = {}) {
  const app = await startApp(t, testEnv(tempDir(t), extra, `version: 1\nnotifiers:\n${notifiers}`));
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90)}` };
  return { app, h };
}

const ask = (url: string, h: Record<string, string>, question: string) =>
  call(url + "/api/v1/ask", { method: "POST", headers: h, body: JSON.stringify({ question, choices: ["A", "B"] }) });

test("ntfy: a question with push off is bridged; Title, Click, Priority, Authorization; no question text by default", async (t) => {
  const ntfy = await fake(t);
  const { app, h } = await setup(t, `  - {name: phone, type: ntfy, url: '${ntfy.url}/uplink-test', events: [question]}\n`, { UPLINK_NTFY_TOKEN: "tk_test_only" });
  const r = await ask(app.url, h, "Meet at 12 Example Street?");
  assert.equal((r.body as { push: string }).push, "bridged");
  const id = (r.body as { id: string }).id;
  const w = new OutboxWorker(app.store.db, app.config, () => {});
  assert.equal(await w.runOnce(), 1);
  assert.equal(ntfy.hits.length, 1);
  const hit = ntfy.hits[0] as Hit;
  assert.equal(hit.path, "/uplink-test");
  assert.equal(hit.headers.title, "Uplink");
  assert.equal(hit.headers.click, `agentuplink://alerts?id=${id}`);
  assert.equal(hit.headers.priority, "default");
  assert.equal(hit.headers.authorization, "Bearer tk_test_only");
  assert.equal(hit.body, "Question from bot. Open Uplink.");
  assert.ok(!hit.body.includes("Example Street"), "include_summary false: no summary leaves the server");
  assert.equal(await w.runOnce(), 0, "done: not sent twice");
});

test("ntfy include_summary: true adds the question, cut to 120 characters; notify_user is not bridged", async (t) => {
  const ntfy = await fake(t);
  const { app, h } = await setup(t, `  - {name: phone, type: ntfy, url: '${ntfy.url}/t', events: [question], include_summary: true}\n`);
  await ask(app.url, h, "Q".repeat(200));
  await call(app.url + "/api/v1/notify", { method: "POST", headers: h, body: JSON.stringify({ body: "news" }) });
  await new OutboxWorker(app.store.db, app.config, () => {}).runOnce();
  assert.equal(ntfy.hits.length, 1);
  assert.equal(ntfy.hits[0]?.body, `Question from bot. Open Uplink. ${"Q".repeat(120)}`);
});

test("Pushover: the form fields (user, token, url, url_title, priority)", async (t) => {
  const po = await fake(t);
  const { app, h } = await setup(t, "  - {name: backup, type: pushover, events: [question]}\n", { UPLINK_PUSHOVER_USER: "u_test", UPLINK_PUSHOVER_TOKEN: "p_test" });
  const id = ((await ask(app.url, h, "Q?")).body as { id: string }).id;
  await new OutboxWorker(app.store.db, app.config, () => {}, { pushoverUrl: `${po.url}/1/messages.json` }).runOnce();
  const f = new URLSearchParams(po.hits[0]?.body);
  assert.deepEqual(Object.fromEntries(f), {
    token: "p_test", user: "u_test", title: "Uplink", message: "Question from bot. Open Uplink.",
    url: `agentuplink://alerts?id=${id}`, url_title: "Open in Uplink", priority: "0",
  });
});

test("outbox retries at 10 s, 1 min, 5 min, 30 min, 2 h, then dead; the secret never in a log line", async (t) => {
  const ntfy = await fake(t, () => 500);
  const { app, h } = await setup(t, `  - {name: phone, type: ntfy, url: '${ntfy.url}/t', events: [question]}\n`, { UPLINK_NTFY_TOKEN: "tk_secret_value" });
  await ask(app.url, h, "Q?");
  const logs: string[] = [];
  const w = new OutboxWorker(app.store.db, app.config, (tag, m) => logs.push(`[${tag}] ${m}`));
  const row = () => app.store.db.prepare("SELECT attempts, next_at, dead_at FROM outbox").get() as { attempts: number; next_at: string; dead_at: string | null };
  let now = Date.now();
  const gaps: number[] = [];
  for (let i = 0; i < 6; i++) {
    await w.runOnce(now + 10);
    const r = row();
    if (r.dead_at) break;
    gaps.push(Math.round((Date.parse(r.next_at) - Date.now()) / 1000));
    now = Date.parse(r.next_at);
  }
  assert.deepEqual(gaps.map((g, i) => Math.abs(g - (RETRY_S[i] as number)) <= 2), [true, true, true, true, true], `gaps ${gaps}`);
  assert.equal(row().attempts, 6);
  assert.ok(row().dead_at, "dead after the 2 h retry fails");
  assert.equal(ntfy.hits.length, 6);
  assert.ok(!logs.join("\n").includes("tk_secret_value"));
});

test("notifier test <name> sends one message; an unknown name is a usage error", async (t) => {
  const ntfy = await fake(t);
  const { app } = await setup(t, `  - {name: phone, type: ntfy, url: '${ntfy.url}/t', events: [question]}\n`);
  const out: string[] = [];
  assert.equal(await notifierTest(app.config, "phone", (l) => out.push(l)), 0);
  assert.deepEqual(out, ["notifier phone: ok"]);
  assert.equal(ntfy.hits[0]?.body, "Uplink test");
  await assert.rejects(notifierTest(app.config, "nope", () => {}), /no notifier nope/);
});

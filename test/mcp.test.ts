import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { INSTRUCTIONS } from "../src/tools.ts";
import { DEFAULT_AGENT_SCOPES, SCOPES, type Scope } from "../src/tokens.ts";
import { call, device, insertAlert, startApp, type Running } from "./helpers.ts";

// Spec 4.1-4.6 through the real MCP TypeScript SDK client (S3 "SDK client test").

async function client(t: Parameters<typeof startApp>[0], app: Running, token: string): Promise<Client> {
  const c = new Client({ name: "uplink-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(app.url + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await c.connect(transport);
  t.after(() => c.close());
  return c;
}

function parse(res: unknown): { isError: boolean; json: Record<string, unknown> } {
  const r = res as { content?: unknown; isError?: boolean };
  const items = r.content as { type: string; text?: string }[];
  return { isError: r.isError === true, json: JSON.parse(items[0]?.text ?? "null") as Record<string, unknown> };
}

const ALL_TOOLS = [
  "where_is_user", "get_context", "location_history", "notify_user", "ask_user", "get_answers",
  "list_uploads", "get_upload", "ack_upload", "heartbeat", "uplink_status",
  "get_asks", "answer_ask", "put_context_pack", "list_diagnostics", "get_diagnostics", "ack_diagnostics",
];
const READ_ONLY = ["where_is_user", "get_context", "location_history", "get_answers", "list_uploads", "get_upload", "uplink_status", "get_asks", "list_diagnostics", "get_diagnostics"];

test("MCP: handshake, server instructions (exact text), 14 tools with the default scopes (S8 adds 3; diagnostics is not a default), annotations", async (t) => {
  const app = await startApp(t);
  const c = await client(t, app, app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90));
  assert.equal(c.getInstructions(), INSTRUCTIONS);
  assert.equal(INSTRUCTIONS.split("\n")[0], "Uplink connects you to your user's phone. Use where_is_user before you ask where the user is.");
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((x) => x.name), ALL_TOOLS.filter((n) => !n.endsWith("_diagnostics")));
  for (const tool of tools) {
    const ro = READ_ONLY.includes(tool.name);
    assert.deepEqual([tool.annotations?.readOnlyHint, tool.annotations?.idempotentHint], [ro, ro], tool.name);
    assert.equal((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties, false, `${tool.name} strict`);
  }
});

test("MCP: tools/list shows only the tools the token's scopes allow; a call without the scope is forbidden", async (t) => {
  const app = await startApp(t);
  const byScope: Record<string, string[]> = {
    location: ["where_is_user", "location_history"], context: ["get_context"], notify: ["notify_user"], ask: ["ask_user", "get_answers"],
    uploads: ["list_uploads", "get_upload", "ack_upload"], heartbeat: ["heartbeat"], status: ["uplink_status"],
    inbox: ["get_asks", "answer_ask"], pack: ["put_context_pack"], diagnostics: ["list_diagnostics", "get_diagnostics", "ack_diagnostics"],
  };
  let checked = 0;
  for (const scope of SCOPES) {
    const c = await client(t, app, app.store.addAgent(`a-${scope.replace(".", "-")}`, [scope as Scope], false, 90));
    const names = (await c.listTools()).tools.map((x) => x.name);
    assert.deepEqual(names, byScope[scope] ?? [], scope);
    checked++;
  }
  assert.equal(checked, 12);
  const notifyOnly = await client(t, app, app.store.addAgent("n", ["notify"], false, 90));
  const r = parse(await notifyOnly.callTool({ name: "where_is_user", arguments: {} }));
  assert.deepEqual(r, { isError: true, json: { error: { code: "forbidden", message: "missing scope location" } } });
});

test("MCP: a bad token is 401 with WWW-Authenticate before the handshake; a proxied request is 403", async (t) => {
  const app = await startApp(t);
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const r = await call(app.url + "/mcp", { method: "POST", headers: { ...headers, Authorization: "Bearer upa_not-a-real-token" }, body: init });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("www-authenticate"), 'Bearer realm="uplink"');
  const { token } = device(app);
  assert.equal((await call(app.url + "/mcp", { method: "POST", headers: { ...headers, Authorization: `Bearer ${token}` }, body: init })).status, 401, "device token");
  const good = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const p = await call(app.url + "/mcp", { method: "POST", headers: { ...headers, Authorization: `Bearer ${good}`, "X-Forwarded-For": "203.0.113.9" }, body: init });
  assert.deepEqual([p.status, p.body], [403, { error: "agent routes are local only" }]);
  const ok = await call(app.url + "/mcp", { method: "POST", headers: { ...headers, Authorization: `Bearer ${good}` }, body: init });
  assert.equal(ok.status, 200, "positive control");
  assert.equal(ok.headers.get("mcp-session-id"), null, "stateless: no session id");
});

// One valid example per tool, one unknown argument, one out-of-range argument (spec 8.1 "tools").
const EXAMPLES: Record<string, [Record<string, unknown>, Record<string, unknown>]> = {
  where_is_user: [{ include_coords: false }, { include_coords: "yes" }],
  get_context: [{ members: ["motion"] }, { members: ["Bad-Name"] }],
  location_history: [{ hours: 24 }, { hours: 169 }],
  notify_user: [{ body: "Hello" }, { body: "" }],
  ask_user: [{ question: "Tea or coffee?", choices: ["Tea", "Coffee"] }, { question: "x", choices: ["a", "b", "c", "d", "e"] }],
  get_answers: [{ after_seq: 0 }, { limit: 101 }],
  list_uploads: [{ limit: 5 }, { limit: 0 }],
  get_upload: [{ id: "up_00000000000000000000" }, { id: "up_bad" }],
  ack_upload: [{ id: "up_00000000000000000000" }, { id: "up_00000000000000000000", note: "x".repeat(501) }],
  heartbeat: [{ note: "loop" }, { snooze_min: 1441 }],
  uplink_status: [{}, { verbose: true }],
  get_asks: [{ after_seq: 0, state: "all", limit: 5 }, { wait_s: 601 }],
  answer_ask: [{ id: "ask_00000000000000000000", text: "Yes" }, { id: "ask_00000000000000000000", text: "Yes", short: "x".repeat(31) }],
  put_context_pack: [{ pack: { schema: "earshot.context-pack", version: 1 } }, { pack: "not an object" }],
  list_diagnostics: [{ limit: 5 }, { limit: 101 }],
  get_diagnostics: [{ id: "dg_00000000000000000000" }, { id: "dg_bad" }],
  ack_diagnostics: [{ id: "dg_00000000000000000000" }, { id: "up_00000000000000000000" }],
};

test("MCP: every tool accepts an example and refuses an unknown argument and an out-of-range value", async (t) => {
  const app = await startApp(t);
  const c = await client(t, app, app.store.addAgent("bot", [...SCOPES], false, 90));
  assert.deepEqual(Object.keys(EXAMPLES).sort(), [...ALL_TOOLS].sort(), "completeness");
  for (const [name, [good, bad]] of Object.entries(EXAMPLES)) {
    const ok = parse(await c.callTool({ name, arguments: good }));
    // get_upload and ack_upload with a well-formed id that does not exist: not_found, which proves the arguments passed.
    if (["get_upload", "ack_upload", "answer_ask", "get_diagnostics", "ack_diagnostics"].includes(name)) assert.equal((ok.json.error as { code: string }).code, "not_found", name);
    else assert.equal(ok.isError, false, `${name}: ${JSON.stringify(ok.json)}`);
    const unknown = parse(await c.callTool({ name, arguments: { ...good, surprise: 1 } }));
    assert.equal((unknown.json.error as { code: string } | undefined)?.code, "invalid_argument", `${name} unknown argument`);
    const range = parse(await c.callTool({ name, arguments: bad }));
    assert.equal((range.json.error as { code: string } | undefined)?.code, "invalid_argument", `${name} bad value`);
  }
});

test("MCP: ask_user needs at least one choice; wait_s over 600 is refused", async (t) => {
  const app = await startApp(t);
  const c = await client(t, app, app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90));
  for (const args of [{ question: "Q?" }, { question: "Q?", choices: [] }, { question: "Q?", choices: ["A"], wait_s: 601 }]) {
    const r = parse(await c.callTool({ name: "ask_user", arguments: args }));
    assert.equal((r.json.error as { code: string }).code, "invalid_argument", JSON.stringify(args));
  }
});

test("MCP: notify_user and ask_user store alerts the app sees; push_off without a key; button rule", async (t) => {
  const app = await startApp(t, undefined);
  const c = await client(t, app, app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90));
  const n = parse(await c.callTool({ name: "notify_user", arguments: { title: "News", body: "Hello" } }));
  assert.equal(n.json.push, "push_off");
  assert.match(n.json.id as string, /^al_[0-9a-z]{20}$/);
  const q = parse(await c.callTool({ name: "ask_user", arguments: { question: "Tea or coffee?", choices: ["Tea", "Coffee"], timeout_s: 120 } }));
  assert.equal(q.json.state, "open");
  assert.equal(q.json.notification_buttons, "none");
  assert.equal(q.json.answer, null);
  const d = device(app);
  const alerts = (await call(app.url + "/alerts", { headers: d.auth })).body as { alerts: { id: string; kind: string; choices: string[] | null }[] };
  // The agent.token security alert of addAgent (S6a, 5.12) is there too; this test is about the agent's alerts.
  assert.deepEqual(alerts.alerts.filter((a) => a.kind !== "security").map((a) => [a.id, a.kind]), [[q.json.id, "question"], [n.json.id, "notify"]]);
  const row = app.store.db.prepare("SELECT requested_by FROM alerts WHERE id = ?").get(q.json.id as string) as { requested_by: string };
  assert.equal(row.requested_by, "bot");
});

test("get_answers: own questions and unmatched answers only; ids filter; last_seq = last returned or after_seq", async (t) => {
  const app = await startApp(t);
  const a = await client(t, app, app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90));
  const b = await client(t, app, app.store.addAgent("other", DEFAULT_AGENT_SCOPES, false, 90));
  const qa = parse(await a.callTool({ name: "ask_user", arguments: { question: "A?", choices: ["Yes"] } })).json.id as string;
  const qa2 = parse(await a.callTool({ name: "ask_user", arguments: { question: "A2?", choices: ["Yes"] } })).json.id as string;
  const qb = parse(await b.callTool({ name: "ask_user", arguments: { question: "B?", choices: ["Yes"] } })).json.id as string;
  const d = device(app);
  const ans = (id: string, choice: string, at: number) => call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ id, choice, at }) });
  await ans(qa, "Yes", 1);
  await ans(qb, "Yes", 2);
  await ans(qa2, "Yes", 3);
  app.store.db.prepare("INSERT INTO answers (alert_id, choice, at, received_at, via) VALUES (NULL, 'Other', 4, ?, 'context')").run(new Date().toISOString());
  const all = parse(await a.callTool({ name: "get_answers", arguments: {} })).json as { answers: { alert_id: string | null; seq: number }[]; last_seq: number };
  assert.deepEqual(all.answers.map((x) => x.alert_id), [qa, qa2, null], "own questions and unmatched; not the other agent's");
  assert.equal(all.last_seq, all.answers.at(-1)?.seq);
  const byId = parse(await a.callTool({ name: "get_answers", arguments: { ids: [qa2, qb] } })).json as { answers: { alert_id: string }[] };
  assert.deepEqual(byId.answers.map((x) => x.alert_id), [qa2], "ids narrow; another agent's id is not shown");
  const after = parse(await a.callTool({ name: "get_answers", arguments: { after_seq: all.last_seq } })).json as { answers: unknown[]; last_seq: number };
  assert.deepEqual([after.answers.length, after.last_seq], [0, all.last_seq], "nothing new: last_seq = after_seq");
  const limited = parse(await a.callTool({ name: "get_answers", arguments: { limit: 1 } })).json as { answers: { seq: number }[]; last_seq: number };
  assert.equal(limited.last_seq, limited.answers[0]?.seq, "last_seq = the last answer returned");
});

test("heartbeat sets last_heartbeat_at; other agent calls set only last_activity_at", async (t) => {
  const app = await startApp(t);
  const c = await client(t, app, app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, true, 90));
  await c.callTool({ name: "uplink_status", arguments: {} });
  let ag = app.store.getAgent("bot");
  assert.ok(ag?.last_activity_at);
  assert.equal(ag?.last_heartbeat_at, null);
  const h = parse(await c.callTool({ name: "heartbeat", arguments: { snooze_min: 30 } })).json;
  ag = app.store.getAgent("bot");
  assert.ok(ag?.last_heartbeat_at);
  assert.deepEqual([h.name, h.state, h.monitored], ["bot", "online", true]);
  assert.ok(typeof h.snooze_until === "string");
});

test("uplink_status: devices and agents; no token, hash or secret anywhere in the output", async (t) => {
  const app = await startApp(t);
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const d = device(app);
  const c = await client(t, app, token);
  const s = parse(await c.callTool({ name: "uplink_status", arguments: {} })).json as Record<string, unknown>;
  assert.deepEqual(Object.keys(s).sort(), ["agents", "devices", "diagnostics", "last_location_age_s", "notifiers", "open_questions", "pending_approvals", "push", "push_mode", "security_undelivered", "trust_mode", "version"]);
  const text = JSON.stringify(s);
  assert.ok(text.length > 50);
  const secrets = [token, d.token, token.slice(4), d.token.slice(4), app.config.env.linkSecret];
  const hashes = (app.store.db.prepare("SELECT sha256 FROM tokens").all() as { sha256: string }[]).map((r) => r.sha256);
  for (const x of [...secrets, ...hashes]) assert.ok(!text.includes(x), "a token, hash or secret is in the status output");
  assert.ok(!/token|sha256|secret/i.test(Object.keys((s.devices as object[])[0] ?? {}).join(",")), "no token-like field names");
});

test("GET /mcp is 405 at once (stateless: no server-to-client stream that stays open)", async (t) => {
  const app = await startApp(t);
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const started = performance.now();
  const r = await fetch(app.url + "/mcp", { headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" }, signal: AbortSignal.timeout(3000) });
  assert.equal(r.status, 405);
  assert.deepEqual(await r.json(), { error: "method not allowed" });
  assert.ok(performance.now() - started < 2000);
  const bad = await fetch(app.url + "/mcp", { headers: { Authorization: "Bearer upa_not-a-real-token" } });
  assert.equal(bad.status, 401, "auth still comes first");
  await bad.arrayBuffer();
});

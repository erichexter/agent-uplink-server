import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ASK_HINTS } from "../src/asks.ts";
import { loadConfig } from "../src/config.ts";
import { dbPath, migrate, openDb, readMigrations } from "../src/db.ts";
import { Store } from "../src/store.ts";
import { call, shapes, testEnv } from "./helpers.ts";
import { askBody, postJson, setupS8, tool } from "./s8-helpers.ts";

// Ask hint: R16 takes an optional "hint": "question" | "route" | "search". Earshot sends it with a
// read-only ask. get_asks (MCP and REST) returns it; an ask without a hint has hint null. An unknown value is
// 400 "bad hint" (never stored as null). `kind` does not change. Migration 010 adds the nullable column.

type Agent = { hint: string | null; id: string; kind: string };

async function agentAsks(app: { url: string }, h: Record<string, string>): Promise<Agent[]> {
  const r = await tool(app.url, h, "GET", "asks?state=all&limit=100");
  assert.equal(r.status, 200);
  return (r.body as { asks: Agent[] }).asks;
}

async function mcpAsks(app: { url: string }, h: Record<string, string>): Promise<Agent[]> {
  const r = await fetch(app.url + "/mcp", {
    method: "POST",
    headers: { ...h, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_asks", arguments: { state: "all", limit: 100 } } }),
  });
  assert.equal(r.status, 200);
  const msg = JSON.parse(await r.text()) as { result: { content: { text: string }[] } };
  return (JSON.parse(msg.result.content[0]?.text ?? "null") as { asks: Agent[] }).asks;
}

test("hint: the list is question, route, search", () => {
  assert.deepEqual([...ASK_HINTS], ["question", "route", "search"]);
});

test("hint: each valid hint is stored and get_asks returns it (REST and MCP), for a question and an action (both shapes)", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const h = app.agent(["inbox"]);
  const want: Record<string, string> = {};
  for (const shape of await shapes(t, app)) {
    for (const hint of ASK_HINTS) {
      const q = askBody({ hint });
      const r = await postJson(shape.leaf("asks"), a.auth, q);
      assert.equal(r.status, 200, `${shape.name} ${hint}`);
      // The R16 reply does not change: no hint in it.
      assert.deepEqual(Object.keys(r.body as object).sort(), ["id", "ok", "seq", "state"]);
      want[q.id as string] = hint;
    }
    const act = askBody({ kind: "action", hint: "route", expires_at: new Date(Date.now() + 60_000).toISOString() });
    assert.equal((await postJson(shape.leaf("asks"), a.auth, act)).status, 200, `${shape.name} action`);
    want[act.id as string] = "route";
  }
  const stored = Object.fromEntries((app.store.db.prepare("SELECT id, hint FROM asks").all() as { id: string; hint: string }[]).map((r) => [r.id, r.hint]));
  assert.deepEqual(stored, want, "stored as sent");
  for (const [name, asks] of [["REST", await agentAsks(app, h)], ["MCP", await mcpAsks(app, h)]] as const) {
    assert.equal(asks.length, Object.keys(want).length, name);
    for (const k of asks) assert.equal(k.hint, want[k.id], `${name} ${k.id}`);
    assert.ok(asks.some((k) => k.kind === "action" && k.hint === "route"), `${name}: kind stays action`);
  }
});

test("hint: an unknown value is 400 bad hint and nothing is stored; bad kind comes first", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const url = app.url + "/asks";
  const cases: [Record<string, unknown>, string][] = [
    [askBody({ hint: "routes" }), "bad hint"],
    [askBody({ hint: "Route" }), "bad hint"],
    [askBody({ hint: "action" }), "bad hint"],
    [askBody({ hint: "" }), "bad hint"],
    [askBody({ hint: 1 }), "bad hint"],
    [askBody({ hint: true }), "bad hint"],
    [askBody({ hint: ["route"] }), "bad hint"],
    [askBody({ hint: { v: "route" } }), "bad hint"],
    [askBody({ kind: "order", hint: "nope" }), "bad kind"],
  ];
  for (const [body, error] of cases) {
    const r = await postJson(url, a.auth, body);
    assert.equal(r.status, 400, JSON.stringify(body.hint));
    assert.deepEqual(r.body, { error }, JSON.stringify(body.hint));
  }
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM asks").get()?.n, 0, "nothing stored");
  // The database refuses a bad hint too (the CHECK of migration 010).
  assert.throws(() =>
    app.store.db.prepare("INSERT INTO asks (device_id, id, seq, text, kind, hint, attachments_json, created_at, received_at, state, changed_at) VALUES (?, 'ask_00000000000000000000', 999, 'x', 'question', 'routes', '[]', 't', 't', 'open', 't')").run(a.id),
  /CHECK/);
  // Positive control: the same body with a valid hint is 200.
  assert.equal((await postJson(url, a.auth, askBody({ hint: "search" }))).status, 200);
});

test("hint: an old phone (no hint) works as before: 200, and get_asks says hint null; hint null is the same (both shapes)", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const h = app.agent(["inbox"]);
  const ids: string[] = [];
  for (const shape of await shapes(t, app)) {
    const old = askBody();
    assert.ok(!("hint" in old), "the body has no hint key");
    const r = await postJson(shape.leaf("asks"), a.auth, old);
    assert.equal(r.status, 200, shape.name);
    assert.deepEqual(Object.keys(r.body as object).sort(), ["id", "ok", "seq", "state"]);
    assert.equal((r.body as { state: string }).state, "open");
    // Send Again of the old body is still safe.
    assert.deepEqual((await postJson(shape.leaf("asks"), a.auth, old)).body, r.body, `${shape.name}: Send Again`);
    const nul = askBody({ hint: null });
    assert.equal((await postJson(shape.leaf("asks"), a.auth, nul)).status, 200, `${shape.name}: hint null`);
    ids.push(old.id as string, nul.id as string);
    // R17 (the phone's view) does not change: no hint key.
    const r17 = await call(shape.leaf("asks"), { headers: a.auth });
    for (const k of (r17.body as { asks: Record<string, unknown>[] }).asks) assert.ok(!("hint" in k), `${shape.name}: R17 has no hint`);
  }
  for (const [name, asks] of [["REST", await agentAsks(app, h)], ["MCP", await mcpAsks(app, h)]] as const) {
    assert.deepEqual(asks.map((k) => k.id).sort(), [...ids].sort(), name);
    for (const k of asks) {
      assert.ok("hint" in k, `${name}: the key is there`);
      assert.equal(k.hint, null, `${name} ${k.id}`);
    }
  }
});

test("migration 010: an ask stored by the previous schema (009) gets hint null; new asks store a hint", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uplink-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig(testEnv(dir));
  const all = readMigrations();
  const v10 = all.findIndex((m) => m.name.startsWith("010_"));
  assert.equal(v10, 9, "010 is the migration after the previous schema");
  assert.equal(all[v10]?.name, "010_ask_hint.sql");
  const old = openDb(dbPath(config.env.dataDir), all.slice(0, v10));
  const before = (old.prepare("PRAGMA table_info(asks)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(!before.includes("hint"), "the old schema has no hint");
  const now = new Date().toISOString();
  old.prepare("INSERT INTO devices (id, name, tid, state, created_at, scopes) VALUES ('dev_old0000000000000000', 'Old phone', NULL, 'active', ?, '[\"diagnostics\"]')").run(now);
  old.prepare("INSERT INTO asks (device_id, id, seq, text, kind, attachments_json, created_at, received_at, state, changed_at) VALUES ('dev_old0000000000000000', 'ask_old00000000000000000', 1, 'Old ask', 'question', '[]', ?, ?, 'open', ?)").run(now, now, now);
  old.close();

  const store = new Store(openDb(dbPath(config.env.dataDir)));
  t.after(() => store.db.close());
  const cols = store.db.prepare("PRAGMA table_info(asks)").all() as { name: string; notnull: number; dflt_value: unknown }[];
  const hint = cols.find((c) => c.name === "hint");
  assert.ok(hint, "migration 010 adds asks.hint");
  assert.equal(hint.notnull, 0, "nullable");
  assert.equal(hint.dflt_value, null, "no default, no backfill");
  const row = store.db.prepare("SELECT text, hint FROM asks WHERE id = 'ask_old00000000000000000'").get() as { text: string; hint: string | null };
  assert.deepEqual({ ...row }, { text: "Old ask", hint: null }, "the old ask is kept, hint null");
  assert.deepEqual(migrate(store.db), [], "migrate again: nothing to do");
  store.db.prepare("UPDATE asks SET hint = 'search' WHERE id = 'ask_old00000000000000000'").run();
  assert.throws(() => store.db.prepare("UPDATE asks SET hint = 'map' WHERE id = 'ask_old00000000000000000'").run(), /CHECK/);
});

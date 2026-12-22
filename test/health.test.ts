import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { DEFAULT_AGENT_SCOPES, SCOPES } from "../src/tokens.ts";
import { SERVER_VERSION } from "../src/version.ts";
import type { IncomingMessage } from "node:http";
import { route } from "../src/server.ts";
import { PROXY_HEADER_FORMS, startApp, stubRes, tempDir, testEnv } from "./helpers.ts";

// Spec 3.4 R6 and 3.1: GET /health (also GET /), open. Detail only with an agent token that has `status`.

const PLAIN_KEYS = ["status", "version"];
const DETAIL_KEYS = ["agents", "db_ok", "devices_active", "last_location_age_s", "notifiers", "push_mode", "status", "uptime_s", "version"];

async function getJson(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers });
  return { status: r.status, headers: r.headers, body: (await r.json()) as Record<string, unknown> };
}

test("GET /health and GET / with no token: exactly {status, version}", async (t) => {
  const app = await startApp(t);
  for (const path of ["/health", "/"]) {
    const r = await getJson(app.url + path);
    assert.equal(r.status, 200, path);
    assert.deepEqual(r.body, { status: "ok", version: SERVER_VERSION }, path);
    assert.equal(r.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
});

test("detail only with a status-scoped agent token", async (t) => {
  const app = await startApp(t);
  const statusToken = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, true, 90);
  const noStatus = app.store.addAgent("adapter", ["location", "context"], false, 90);
  const { token: deviceToken } = app.store.addDevice("Test iPhone", "au");

  const detail = await getJson(`${app.url}/health`, { Authorization: `Bearer ${statusToken}` });
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.body).sort(), DETAIL_KEYS);
  assert.equal(detail.body.db_ok, true);
  assert.equal(detail.body.devices_active, 1);
  assert.equal(detail.body.push_mode, "none");
  assert.equal(detail.body.last_location_age_s, null);
  assert.deepEqual(detail.body.notifiers, []);
  assert.equal(typeof detail.body.uptime_s, "number");
  const agents = detail.body.agents as { name: string; monitored: boolean }[];
  assert.deepEqual(agents.map((a) => a.name), ["adapter", "bot"]);
  assert.equal(agents.find((a) => a.name === "bot")?.monitored, true);
  // GET / gives the same detail.
  assert.deepEqual(Object.keys((await getJson(`${app.url}/`, { Authorization: `Bearer ${statusToken}` })).body).sort(), DETAIL_KEYS);

  // Everything else gets the plain body: no token, an agent token without `status`, a device token, a bad token.
  const others: [string, Record<string, string>][] = [
    ["no token", {}],
    ["agent without status", { Authorization: `Bearer ${noStatus}` }],
    ["device token", { Authorization: `Bearer ${deviceToken}` }],
    ["device token, owntracks header", { "X-Owntracks-Token": deviceToken }],
    ["bad token", { Authorization: "Bearer upa_not-a-real-token" }],
  ];
  for (const [label, h] of others) {
    const r = await getJson(`${app.url}/health`, h);
    assert.equal(r.status, 200, label);
    assert.deepEqual(Object.keys(r.body).sort(), PLAIN_KEYS, label);
  }
});

test("a revoked status token gets the plain body", async (t) => {
  const app = await startApp(t);
  const token = app.store.addAgent("bot", [...SCOPES], false, 90);
  app.store.revokeAgent("bot");
  const r = await getJson(`${app.url}/health`, { Authorization: `Bearer ${token}` });
  assert.deepEqual(Object.keys(r.body).sort(), PLAIN_KEYS);
});

test("a detail request counts as agent activity (last_activity_at), never as a heartbeat", async (t) => {
  const app = await startApp(t);
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, true, 90);
  await getJson(`${app.url}/health`, { Authorization: `Bearer ${token}` });
  const a = app.store.getAgent("bot");
  assert.ok(a?.last_activity_at, "last_activity_at set");
  assert.equal(a?.last_heartbeat_at, null);
});

test("no routes from later PRs: agents (S7) and the approval tools (S6b) are 404", async (t) => {
  const app = await startApp(t);
  const paths: [string, string][] = [
    ["GET", "/agents"], ["GET", "/location/agents"],
    ["GET", "/api/v1/approvals"], ["POST", "/api/v1/approvals/ap_x/cancel"], ["GET", "/api/v1/agents"], ["GET", "/location/health"],
    ["POST", "/location/mcp"], ["GET", "/location/api/v1/status"],
  ];
  for (const [method, path] of paths) {
    const r = await fetch(app.url + path, { method });
    assert.equal(r.status, 404, `${method} ${path}`);
    await r.arrayBuffer();
  }
});

const PROXY: [string, string][] = PROXY_HEADER_FORMS;

test("local-only on (default): detail needs a direct connection; a proxied status token gets the plain body", async (t) => {
  const app = await startApp(t);
  assert.equal(app.config.env.agentRoutesLocalOnly, true);
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const auth = { Authorization: `Bearer ${token}` };
  assert.deepEqual(Object.keys((await getJson(`${app.url}/health`, auth)).body).sort(), DETAIL_KEYS, "direct + status = detail");
  for (const [name, value] of PROXY) {
    for (const path of ["/health", "/"]) {
      const r = await getJson(app.url + path, { ...auth, [name]: value });
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body).sort(), PLAIN_KEYS, `${path} proxied via ${name}`);
    }
  }
});

test("local-only off: a proxied status token gets the detail", async (t) => {
  const app = await startApp(t, testEnv(tempDir(t), { UPLINK_AGENT_ROUTES_LOCAL_ONLY: "false" }));
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const r = await getJson(`${app.url}/health`, { Authorization: `Bearer ${token}`, "x-forwarded-for": "203.0.113.9" });
  assert.deepEqual(Object.keys(r.body).sort(), DETAIL_KEYS);
});

type Raw = { status: number; headers: [string, string][]; body: Buffer };

/** One request on its own connection. Raw header names and values, in order, as sent. */
function rawGet(url: string, headers: Record<string, string>): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const pairs: [string, string][] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) pairs.push([res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string]);
        resolve({ status: res.statusCode ?? 0, headers: pairs, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("the plain answer to a bad, revoked or device token is byte-identical to the no-token answer (except Date)", async (t) => {
  const app = await startApp(t);
  const revoked = app.store.addAgent("gone", DEFAULT_AGENT_SCOPES, false, 90);
  app.store.revokeAgent("gone");
  const noStatus = app.store.addAgent("adapter", ["location"], false, 90);
  const status = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const { token: deviceToken } = app.store.addDevice("Test iPhone", "au");
  const cases: [string, Record<string, string>][] = [
    ["bad token", { Authorization: "Bearer upa_not-a-real-token" }],
    ["revoked agent token", { Authorization: `Bearer ${revoked}` }],
    ["device token (Bearer)", { Authorization: `Bearer ${deviceToken}` }],
    ["device token (X-Owntracks-Token)", { "X-Owntracks-Token": deviceToken }],
    ["agent token without status", { Authorization: `Bearer ${noStatus}` }],
    ["status token through a proxy", { Authorization: `Bearer ${status}`, "x-forwarded-for": "203.0.113.9" }],
  ];
  const strip = (r: Raw) => {
    const dates = r.headers.filter(([k]) => k.toLowerCase() === "date");
    assert.equal(dates.length, 1, "exactly one Date header");
    return { status: r.status, headers: r.headers.filter(([k]) => k.toLowerCase() !== "date"), body: r.body.toString("latin1") };
  };
  for (const path of ["/health", "/"]) {
    const baseline = strip(await rawGet(app.url + path, {}));
    assert.ok(baseline.body.length > 0 && baseline.headers.length >= 4, "read a real answer");
    let compared = 0;
    for (const [label, h] of cases) {
      assert.deepEqual(strip(await rawGet(app.url + path, h)), baseline, `${path}: ${label}`);
      compared++;
    }
    assert.equal(compared, 6, "completeness");
    // Positive control: a direct status token does get a different answer.
    assert.notDeepEqual(strip(await rawGet(app.url + path, { Authorization: `Bearer ${status}` })), baseline);
  }
});

test("local-only on: a status token from a public socket address (no proxy header) gets the plain body", async (t) => {
  const app = await startApp(t);
  const token = app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const ctx = { config: app.config, store: app.store, log: () => {}, startedAt: Date.now() };
  const call = (remoteAddress: string) => {
    const { res, out } = stubRes();
    const req = { socket: { remoteAddress }, headers: { authorization: `Bearer ${token}` }, method: "GET", url: "/health", resume() {} };
    route(req as unknown as IncomingMessage, res, ctx);
    return { status: out.status, keys: Object.keys(JSON.parse(out.body) as object).sort() };
  };
  assert.deepEqual(call("203.0.113.9"), { status: 200, keys: PLAIN_KEYS });
  assert.deepEqual(call("2001:db8::1"), { status: 200, keys: PLAIN_KEYS });
  assert.deepEqual(call("127.0.0.1"), { status: 200, keys: DETAIL_KEYS }, "positive control");
});

test("HEAD /health answers like GET, with no body", async (t) => {
  const app = await startApp(t);
  for (const path of ["/health", "/"]) {
    const g = await rawGet(app.url + path, {});
    const h = await new Promise<Raw>((resolve, reject) => {
      const req = request(app.url + path, { method: "HEAD", agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const pairs: [string, string][] = [];
          for (let i = 0; i < res.rawHeaders.length; i += 2) pairs.push([res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string]);
          resolve({ status: res.statusCode ?? 0, headers: pairs, body: Buffer.concat(chunks) });
        });
      });
      req.on("error", reject);
      req.end();
    });
    const noDate = (r: Raw) => r.headers.filter(([k]) => k.toLowerCase() !== "date");
    assert.equal(h.status, 200, path);
    assert.deepEqual(noDate(h), noDate(g), path);
    assert.equal(h.body.length, 0, path);
    assert.ok(g.body.length > 0);
  }
});

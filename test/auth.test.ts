import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { requireAgent, requireDevice, TARPIT_MS } from "../src/auth.ts";
import { openDb } from "../src/db.ts";
import { sendJson } from "../src/http.ts";
import type { IncomingMessage } from "node:http";
import { hasProxyHeader, isLocalAddress } from "../src/net.ts";
import { Store } from "../src/store.ts";
import { DEFAULT_AGENT_SCOPES, SCOPES, type Scope } from "../src/tokens.ts";
import { PROXY_HEADER_FORMS, stubRes, tempDir } from "./helpers.ts";

// Spec 3.2. S1 has no app routes and no agent routes yet (they come in S2a and S3), so these tests mount the
// real auth guards on test-only routes and call them over real HTTP.

type Fixture = { url: string; store: Store };

async function fixture(t: Parameters<typeof tempDir>[0] & { after: (fn: () => void | Promise<void>) => void }, localOnly = true): Promise<Fixture> {
  const db = openDb(join(tempDir(t), "uplink.db"));
  const store = new Store(db);
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/app") {
      const d = await requireDevice(req, res, store);
      if (d) sendJson(res, 200, { device: d.id });
    } else if (url.pathname === "/approvals") {
      const d = await requireDevice(req, res, store, { allowPendingCosign: true });
      if (d) sendJson(res, 200, { device: d.id });
    } else if (url.pathname === "/agent") {
      const scope = (url.searchParams.get("scope") ?? "status") as Scope;
      const a = await requireAgent(req, res, store, scope, { localOnly });
      if (a) sendJson(res, 200, { agent: a.name });
    } else {
      sendJson(res, 404, { error: "not found" });
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => {
          db.close();
          r();
        });
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store };
}

async function get(url: string, headers: Record<string, string> = {}) {
  const started = performance.now();
  const r = await fetch(url, { headers });
  const body = (await r.json()) as Record<string, unknown>;
  return { status: r.status, body, headers: r.headers, ms: performance.now() - started };
}

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

test("A-device: the three token forms are accepted", async (t) => {
  const f = await fixture(t);
  const { id, token } = f.store.addDevice("Test iPhone", "au");
  const forms: Record<string, string>[] = [
    bearer(token),
    { Authorization: `Basic ${Buffer.from(`anyuser:${token}`).toString("base64")}` },
    { "X-Owntracks-Token": token },
  ];
  for (const h of forms) {
    const r = await get(`${f.url}/app`, h);
    assert.equal(r.status, 200, JSON.stringify(Object.keys(h)));
    assert.equal(r.body.device, id);
  }
});

test("A-device: no token, a wrong token, a revoked device -> 401 unauthorized", async (t) => {
  const f = await fixture(t);
  const { id, token } = f.store.addDevice("Test iPhone", "au");
  assert.equal((await get(`${f.url}/app`)).status, 401);
  assert.equal((await get(`${f.url}/app`, bearer(token + "x"))).status, 401);
  assert.equal((await get(`${f.url}/app`, { Authorization: `Basic ${Buffer.from("user-only").toString("base64")}` })).status, 401);
  f.store.revokeDevice(id);
  const r = await get(`${f.url}/app`, bearer(token));
  assert.equal(r.status, 401);
  assert.deepEqual(r.body, { error: "unauthorized" });
});

test("A-device: a pending_cosign device gets 403 except on GET /approvals", async (t) => {
  const f = await fixture(t);
  const { token } = f.store.addDevice("New iPad", "ip", "pending_cosign");
  const r = await get(`${f.url}/app`, bearer(token));
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { error: "device waits for approval on your other device" });
  assert.equal((await get(`${f.url}/approvals`, bearer(token))).status, 200);
});

test("an agent token on an app route is 401; a device token on an agent route is 401", async (t) => {
  const f = await fixture(t);
  const agentToken = f.store.addAgent("bot", [...SCOPES], false, 90);
  const { token: deviceToken } = f.store.addDevice("Test iPhone", "au");
  for (const h of [bearer(agentToken), { "X-Owntracks-Token": agentToken }, { Authorization: `Basic ${Buffer.from(`u:${agentToken}`).toString("base64")}` }]) {
    assert.equal((await get(`${f.url}/app`, h)).status, 401, "agent token on app route");
  }
  for (const h of [bearer(deviceToken), { "X-Owntracks-Token": deviceToken }]) {
    assert.equal((await get(`${f.url}/agent?scope=status`, h)).status, 401, "device token on agent route");
  }
  // Positive controls: each token works on its own kind of route.
  assert.equal((await get(`${f.url}/app`, bearer(deviceToken))).status, 200);
  assert.equal((await get(`${f.url}/agent?scope=status`, bearer(agentToken))).status, 200);
});

test("A-agent: 401 carries WWW-Authenticate; only Bearer counts", async (t) => {
  const f = await fixture(t);
  const token = f.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const forms: Record<string, string>[] = [{}, bearer("upa_wrong"), { "X-Owntracks-Token": token }];
  for (const h of forms) {
    const r = await get(`${f.url}/agent?scope=status`, h);
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: "unauthorized" });
    assert.equal(r.headers.get("www-authenticate"), 'Bearer realm="uplink"');
  }
});

test("A-agent: missing scope -> 403 missing scope <scope>; each scope is checked", async (t) => {
  const f = await fixture(t);
  let checked = 0;
  for (const scope of SCOPES) {
    const others = SCOPES.filter((s) => s !== scope);
    const without = f.store.addAgent(`no-${scope.replace(".", "-")}`, others, false, 90);
    const withOnly = f.store.addAgent(`only-${scope.replace(".", "-")}`, [scope], false, 90);
    const r = await get(`${f.url}/agent?scope=${scope}`, bearer(without));
    assert.equal(r.status, 403, scope);
    assert.deepEqual(r.body, { error: `missing scope ${scope}` });
    assert.equal((await get(`${f.url}/agent?scope=${scope}`, bearer(withOnly))).status, 200, `positive control ${scope}`);
    checked++;
  }
  assert.equal(checked, 12, "completeness: all twelve scopes (S8 adds inbox and pack; device scopes add diagnostics)");
});

test("A-agent: a revoked or rotated-out token is 401 at once; scope changes apply at once", async (t) => {
  const f = await fixture(t);
  const first = f.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const second = f.store.rotateAgent("bot");
  assert.equal((await get(`${f.url}/agent?scope=status`, bearer(first))).status, 401, "old token after rotate");
  assert.equal((await get(`${f.url}/agent?scope=status`, bearer(second))).status, 200, "new token after rotate");
  f.store.setAgent("bot", { scopes: ["location"] });
  assert.equal((await get(`${f.url}/agent?scope=status`, bearer(second))).status, 403, "scope removed by agent set");
  f.store.revokeAgent("bot");
  assert.equal((await get(`${f.url}/agent?scope=location`, bearer(second))).status, 401, "revoked");
});

test(`tarpit: every 401 waits >= ${TARPIT_MS} ms`, async (t) => {
  const f = await fixture(t);
  assert.equal(TARPIT_MS, 250);
  const cases = [
    `${f.url}/app`,
    `${f.url}/agent?scope=status`,
  ];
  for (const url of cases) {
    const r = await get(url, bearer("upd_not-a-real-token"));
    assert.equal(r.status, 401);
    assert.ok(r.ms >= TARPIT_MS - 5, `${url} answered in ${r.ms.toFixed(0)} ms`);
  }
});


test("hasProxyHeader: each name and prefix form, any case; ordinary headers pass", () => {
  for (const [name, value] of PROXY_HEADER_FORMS) {
    for (const form of [name, name.toLowerCase(), name.toUpperCase()]) {
      assert.equal(hasProxyHeader({ [form]: value }), name.toLowerCase(), form);
    }
  }
  for (const name of ["host", "user-agent", "authorization", "x-forwarded", "forwarded-for", "tailscale", "x-request-id", "via-x"]) {
    assert.equal(hasProxyHeader({ [name]: "x" }), null, name);
  }
});

test("local-only: each proxy header gives 403, even with a valid token", async (t) => {
  const f = await fixture(t);
  const token = f.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const headers = Object.fromEntries(PROXY_HEADER_FORMS);
  assert.equal(Object.keys(headers).length, 10, "completeness: every form");
  for (const [name, value] of Object.entries(headers)) {
    const r = await get(`${f.url}/agent?scope=status`, { ...bearer(token), [name]: value });
    assert.equal(r.status, 403, name);
    assert.deepEqual(r.body, { error: "agent routes are local only" });
  }
  // Positive control: the same request, direct.
  assert.equal((await get(`${f.url}/agent?scope=status`, bearer(token))).status, 200);
});

test("local-only off: proxied agent requests pass", async (t) => {
  const f = await fixture(t, false);
  const token = f.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  assert.equal((await get(`${f.url}/agent?scope=status`, { ...bearer(token), "x-forwarded-for": "203.0.113.9" })).status, 200);
});

test("local-only address ranges: loopback, RFC 1918, RFC 4193, 100.64/10 direct allowed; others refused", () => {
  const allowed = [
    "127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1",
    "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.20", "::ffff:192.168.1.20",
    "fd7a:115c:a1e0::1", "fc00::1",
    "100.64.0.1", "100.100.100.100", "100.127.255.254",
  ];
  const refused = [
    "8.8.8.8", "203.0.113.9", "172.15.255.255", "172.32.0.1", "192.169.0.1", "11.0.0.1",
    "100.63.255.255", "100.128.0.1", "fe80::1", "2001:db8::1", "::ffff:8.8.8.8", "", "not-an-ip",
  ];
  for (const a of allowed) assert.equal(isLocalAddress(a), true, a);
  for (const a of refused) assert.equal(isLocalAddress(a), false, a);
  assert.equal(isLocalAddress(undefined), false);
});

test("check order on an agent route: local-only 403, then 401 bad token, then 403 missing scope", async (t) => {
  const f = await fixture(t);
  const token = f.store.addAgent("adapter", ["location"], false, 90);
  const proxy = { "x-forwarded-for": "203.0.113.9" };
  const steps: [string, Record<string, string>, number, string, boolean][] = [
    ["proxied, no token", proxy, 403, "agent routes are local only", false],
    ["proxied, bad token", { ...proxy, ...bearer("upa_not-a-real-token") }, 403, "agent routes are local only", false],
    ["proxied, valid token without the scope", { ...proxy, ...bearer(token) }, 403, "agent routes are local only", false],
    ["direct, bad token", bearer("upa_not-a-real-token"), 401, "unauthorized", true],
    ["direct, valid token without the scope", bearer(token), 403, "missing scope status", false],
  ];
  for (const [label, h, status, error, challenge] of steps) {
    const r = await get(`${f.url}/agent?scope=status`, h);
    assert.equal(r.status, status, label);
    assert.deepEqual(r.body, { error }, label);
    assert.equal(r.headers.get("www-authenticate") !== null, challenge, `${label}: WWW-Authenticate`);
  }
  // Positive control: direct, with the scope.
  assert.equal((await get(`${f.url}/agent?scope=location`, bearer(token))).status, 200);
});

// The socket-address half of local-only. Over a real socket the tests above always come from 127.0.0.1, so here a
// stub request carries a public address with no proxy header (review Major 3).
function stubReq(remoteAddress: string, headers: Record<string, string>, url = "/agent"): IncomingMessage {
  return { socket: { remoteAddress }, headers, method: "GET", url, resume() {} } as unknown as IncomingMessage;
}


test("local-only: a public socket address with no proxy header gets 403; loopback passes", async (t) => {
  const db = openDb(join(tempDir(t), "uplink.db"));
  t.after(() => db.close());
  const store = new Store(db);
  const token = store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const h = { authorization: `Bearer ${token}` };
  for (const addr of ["203.0.113.9", "::ffff:203.0.113.9", "2001:db8::1"]) {
    const { res, out } = stubRes();
    assert.equal(await requireAgent(stubReq(addr, h), res, store, "status", { localOnly: true }), null, addr);
    assert.equal(out.status, 403, addr);
    assert.deepEqual(JSON.parse(out.body), { error: "agent routes are local only" }, addr);
  }
  for (const addr of ["127.0.0.1", "100.64.0.7", "192.168.1.20"]) {
    const { res, out } = stubRes();
    const agent = await requireAgent(stubReq(addr, h), res, store, "status", { localOnly: true });
    assert.equal(agent?.name, "bot", `positive control ${addr}`);
    assert.equal(out.status, 0, "no answer sent");
  }
  // Local-only off: the public address passes.
  const { res } = stubRes();
  assert.equal((await requireAgent(stubReq("203.0.113.9", h), res, store, "status", { localOnly: false }))?.name, "bot");
});

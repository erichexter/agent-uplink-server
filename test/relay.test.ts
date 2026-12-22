import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, type Io } from "../src/cli.ts";
import { test } from "node:test";
import { ConfigError, loadConfig, RELAY_URL_DEFAULT } from "../src/config.ts";
import { parseRetryAfter, parseTicket, wakeReason } from "../src/relay.ts";
import { UNDELIVERED_EVENT } from "../src/push.ts";
import { call, cli, cliAsync, shapes, tempDir, testEnv } from "./helpers.ts";
import { DAY, deadUrl, fakeRelay, makeTicket, raw, setupRelay, ticketDevice } from "./relay-helpers.ts";
import { askBody, postJson, setupS8, tool, until, UPLINK_BUNDLE, type S8 } from "./s8-helpers.ts";
import { DEFAULT_AGENT_SCOPES } from "../src/tokens.ts";

// Relay mode (UPLINK_PUSH=relay-ready, relay spec v0.2): the server side. A fake relay on a port the OS picks.

const notify = (app: S8, body = "x") => postJson(app.url + "/api/v1/notify", app.agent(DEFAULT_AGENT_SCOPES), { body });
const row = (app: S8, token: string) =>
  app.store.db.prepare("SELECT relay_ticket, relay_exp, relay_state, relay_retry_until FROM push_devices WHERE token = ?").get(token) as {
    relay_ticket: string | null; relay_exp: number | null; relay_state: string | null; relay_retry_until: string | null;
  };
const undelivered = (app: S8) =>
  (app.store.db.prepare("SELECT data_json FROM audit_events WHERE event = ? ORDER BY seq").all(UNDELIVERED_EVENT) as { data_json: string }[]).map(
    (r) => JSON.parse(r.data_json) as { alert_id: string; reason: string },
  );
const statusEnv = (app: S8, extra: Record<string, string> = {}) => ({ ...testEnv(app.config.env.dataDir, extra), UPLINK_DATA_DIR: app.config.env.dataDir });

// ---------- config ----------

test("config: UPLINK_PUSH is direct, relay or off; anything else is refused (positive control: each good value loads)", (t) => {
  const dir = tempDir(t);
  for (const v of ["direct", "relay-ready", "off"]) assert.equal(loadConfig(testEnv(dir, { UPLINK_PUSH: v })).env.push, v);
  assert.equal(loadConfig(testEnv(dir, { UPLINK_PUSH: "relay" })).env.push, "relay-ready", "relay is another name for relay-ready");
  assert.equal(loadConfig(testEnv(dir)).env.push, null, "not set: null (the behavior before relay mode)");
  for (const v of ["apns", "Relay", "none", "on"]) assert.throws(() => loadConfig(testEnv(dir, { UPLINK_PUSH: v })), ConfigError, v);
});

test("config: UPLINK_RELAY_URL defaults to the public relay; https only, or http to this machine (positive controls)", (t) => {
  const dir = tempDir(t);
  assert.equal(RELAY_URL_DEFAULT, "https://relay.hexception.com");
  assert.equal(loadConfig(testEnv(dir)).env.relayUrl, RELAY_URL_DEFAULT);
  assert.equal(loadConfig(testEnv(dir, { UPLINK_RELAY_URL: "https://relay.example.com/" })).env.relayUrl, "https://relay.example.com");
  assert.equal(loadConfig(testEnv(dir, { UPLINK_RELAY_URL: "http://127.0.0.1:9" })).env.relayUrl, "http://127.0.0.1:9");
  for (const bad of ["http://relay.example.com", "ftp://x.example.com", "https://u:p@relay.example.com", "https://relay.example.com/?a=1", "not a url"]) {
    assert.throws(() => loadConfig(testEnv(dir, { UPLINK_RELAY_URL: bad })), ConfigError, bad);
  }
});

test("parseTicket: reads exp and device_token; refuses anything that is not a v1 wake ticket (each with a positive control)", () => {
  const tok = "ab".repeat(32);
  const good = makeTicket(tok, DAY);
  assert.equal(parseTicket(good)?.deviceToken, tok);
  assert.ok((parseTicket(good)?.exp ?? 0) > Date.now() / 1000);
  const sig = "c2ln";
  const t = (p: Record<string, unknown>) => `${raw.b64({ v: 1, aud: "wake", device_token: tok, exp: 2_000_000_000, ...p })}.${sig}`;
  assert.ok(parseTicket(t({})), "positive control");
  assert.equal(parseTicket(t({ v: 2 })), null, "v");
  assert.equal(parseTicket(t({ aud: "mint" })), null, "aud");
  assert.equal(parseTicket(t({ exp: "2000000000" })), null, "exp type");
  assert.equal(parseTicket(t({ exp: 1.5 })), null, "exp integer");
  assert.equal(parseTicket(t({ device_token: "zz" })), null, "token");
  assert.equal(parseTicket(`${raw.b64("[1]")}.${sig}`), null, "not an object");
  assert.equal(parseTicket(`${raw.b64({ v: 1 })}`), null, "no signature part");
  assert.equal(parseTicket(`${t({})}.x`), null, "three parts");
  assert.equal(parseTicket(`a+b.${sig}`), null, "not base64url");
  assert.equal(parseTicket(t({ pad: "x".repeat(4096) })), null, "too long");
  assert.equal(parseTicket(42), null);
});

test("wakeReason and Retry-After", () => {
  assert.deepEqual([200, 401, 410, 429, 400, 500, 0, 302].map(wakeReason), ["ok", "relay_401", "relay_410", "relay_429", "relay_error", "relay_error", "relay_error", "relay_error"]);
  const now = Date.parse("2026-12-13T00:00:00Z");
  assert.equal(parseRetryAfter("120", now), 120);
  assert.equal(parseRetryAfter(null, now), 60, "missing: 60 s");
  assert.equal(parseRetryAfter("soon", now), 60, "bad: 60 s");
  assert.equal(parseRetryAfter("0", now), 1, "at least 1 s");
  assert.equal(parseRetryAfter("9999999", now), 86_400, "at most a day");
  assert.equal(parseRetryAfter("Sun, 13 Dec 2026 00:05:00 GMT", now), 300, "an HTTP date");
});

// ---------- existing installs are unchanged ----------

test("no UPLINK_PUSH, APNs key set: direct mode as before (APNs gets the push, the relay gets nothing; /health apns; push direct)", async (t) => {
  const relay = await fakeRelay(t);
  // UPLINK_RELAY_URL is set to the fake relay to prove it is never called outside relay mode.
  const app = await setupS8(t, { apns: true, extraEnv: { UPLINK_RELAY_URL: relay.url } });
  const d = app.dev({ bundle: UPLINK_BUNDLE });
  const r = await notify(app);
  assert.equal((r.body as { push: string }).push, "sent");
  assert.equal(app.apns.seen.length, 1);
  assert.equal(relay.seen.length, 0);
  const cfg = await call(app.url + "/tracker/config", { headers: d.auth });
  assert.equal((cfg.body as { push: string }).push, "direct");
  // Even with a stored ticket, direct mode adds no relay_refresh.
  const up = await postJson(app.url + "/tracker/device", d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: makeTicket(d.push as string, DAY) });
  assert.equal(up.status, 200);
  const al = await call(app.url + "/alerts", { headers: d.auth });
  assert.deepEqual(Object.keys(al.body as object).sort(), ["alerts", "v"], "no relay_refresh outside relay-ready");
  const h = await call(app.url + "/health", { headers: app.agent(["status"]) });
  assert.equal((h.body as { push_mode: string }).push_mode, "apns");
  // UPLINK_PUSH=direct is the same.
  const app2 = await setupS8(t, { apns: true, extraEnv: { UPLINK_PUSH: "direct", UPLINK_RELAY_URL: relay.url } });
  app2.dev({ bundle: UPLINK_BUNDLE });
  assert.equal(((await notify(app2)).body as { push: string }).push, "sent");
  assert.equal(app2.apns.seen.length, 1);
  assert.equal(relay.seen.length, 0);
});

test("no UPLINK_PUSH, no APNs key, ZERO tickets: relay-ready makes ZERO outbound calls over a full alert cycle (push_off as before)", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupS8(t, { extraEnv: { UPLINK_RELAY_URL: relay.url } });
  const d = app.dev({ name: "No ticket", bundle: UPLINK_BUNDLE });
  app.dev({ name: "No push row" });
  const h0 = app.agent(DEFAULT_AGENT_SCOPES);
  assert.equal(((await notify(app)).body as { push: string }).push, "push_off", "the result from before relay mode");
  assert.equal((await postJson(app.url + "/api/v1/ask", h0, { question: "Ok?", choices: ["Yes", "No"] })).status, 200, "a question");
  app.store.setPackAccess(d.id, true); // a security alert
  assert.ok(await until(() => undelivered(app).length === 1));
  assert.equal(undelivered(app)[0]?.reason, "push_off");
  const al = await call(app.url + "/alerts", { headers: d.auth });
  const kinds = ((al.body as { alerts: { kind: string }[] }).alerts).map((x) => x.kind);
  for (const k of ["notify", "question", "security"]) assert.ok(kinds.includes(k), `the ${k} alert is stored for polling`);
  assert.deepEqual(Object.keys(al.body as object).sort(), ["alerts", "v"], "no relay_refresh without a ticket");
  assert.equal(relay.seen.length, 0, "ZERO calls to the relay");
  assert.equal(app.apns.seen.length, 0);
  assert.equal(((await call(app.url + "/tracker/config", { headers: d.auth })).body as { push: string }).push, "relay-ready");
  const h = await call(app.url + "/health", { headers: app.agent(["status"]) });
  assert.equal((h.body as { push_mode: string }).push_mode, "none", "no ticket: none, as before");
  // Control: one device sends a ticket. Exactly that device gets a call, one per alert.
  const tk = await ticketDevice(app, 7 * DAY, "Subscriber");
  await notify(app);
  assert.equal(relay.seen.length, 1);
  assert.deepEqual(relay.seen[0]?.body, { ticket: tk.ticket });
  const h2 = await call(app.url + "/health", { headers: app.agent(["status"]) });
  assert.equal((h2.body as { push_mode: string }).push_mode, "relay");
});

test("UPLINK_PUSH=off with the APNs key set: nothing is pushed (positive control: the same server without off pushes)", async (t) => {
  const off = await setupS8(t, { apns: true, extraEnv: { UPLINK_PUSH: "off" } });
  const d = off.dev({ bundle: UPLINK_BUNDLE });
  assert.equal(((await notify(off)).body as { push: string }).push, "push_off");
  assert.equal(off.apns.seen.length, 0);
  assert.equal(((await call(off.url + "/tracker/config", { headers: d.auth })).body as { push: string }).push, "off");
  const ho = await call(off.url + "/health", { headers: off.agent(["status"]) });
  assert.equal((ho.body as { push_mode: string }).push_mode, "none");
  const on = await setupS8(t, { apns: true });
  on.dev({ bundle: UPLINK_BUNDLE });
  assert.equal(((await notify(on)).body as { push: string }).push, "sent");
});

test("UPLINK_PUSH=relay-ready with the APNs key set: the relay wakes the device, APNs gets nothing, ask pushes are off", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url, { apns: true });
  const d = await ticketDevice(app);
  assert.equal(((await notify(app)).body as { push: string }).push, "sent");
  assert.equal(relay.seen.length, 1);
  assert.equal(app.apns.seen.length, 0, "the server's own key is not used in relay mode");
  assert.equal(((await call(app.url + "/tracker/config", { headers: d.auth })).body as { push: string }).push, "relay-ready");
  const h = await call(app.url + "/health", { headers: app.agent(["status"]) });
  assert.equal((h.body as { push_mode: string }).push_mode, "relay");
  // An ask answer push is not sent in relay mode (the relay serves the Uplink app only); APNs is never used.
  const ask = askBody();
  await postJson(app.url + "/asks", d.auth, ask);
  const ans = await tool(app.url, app.agent(["inbox"]), "POST", `asks/${ask.id}/answer`, { text: "yes" });
  assert.equal((ans.body as { push: string }).push, "push_off");
  assert.equal(app.apns.seen.length, 0);
});

// ---------- the ticket upload (POST /tracker/device relay_ticket) ----------

test("relay_ticket upload, both URL shapes: stored with its exp; null removes it; absent keeps it; the reply is {ok:true}", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  for (const shape of await shapes(t, app)) {
    const d = app.dev({ bundle: UPLINK_BUNDLE });
    const ticket = makeTicket(d.push as string, 5 * DAY);
    const r = await postJson(shape.leaf("tracker/device"), d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: ticket });
    assert.deepEqual([r.status, r.body], [200, { ok: true }], shape.name);
    assert.equal(row(app, d.push as string).relay_ticket, ticket, shape.name);
    assert.equal(row(app, d.push as string).relay_exp, parseTicket(ticket)?.exp);
    // A re-registration without relay_ticket keeps it.
    await postJson(shape.leaf("tracker/device"), d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE });
    assert.equal(row(app, d.push as string).relay_ticket, ticket, `${shape.name}: absent keeps`);
    // null removes it.
    await postJson(shape.leaf("tracker/device"), d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: null });
    assert.equal(row(app, d.push as string).relay_ticket, null, `${shape.name}: null removes`);
  }
});

test("relay_ticket refusals with exact 400 texts, both shapes; nothing is stored (positive control: the good ticket is)", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  for (const shape of await shapes(t, app)) {
    const d = app.dev({ bundle: UPLINK_BUNDLE });
    const send = (relay_ticket: unknown) => postJson(shape.leaf("tracker/device"), d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket });
    const cases: [unknown, string][] = [
      ["not a ticket", "bad relay_ticket"],
      [42, "bad relay_ticket"],
      [makeTicket("cd".repeat(32), DAY), "relay_ticket is for another device token"],
      [makeTicket(d.push as string, -60), "relay_ticket expired"],
    ];
    for (const [v, text] of cases) {
      const r = await send(v);
      assert.deepEqual([r.status, r.body], [400, { error: text }], `${shape.name}: ${text}`);
      assert.equal(row(app, d.push as string).relay_ticket, null);
    }
    const ok = await send(makeTicket((d.push as string).toUpperCase(), DAY));
    assert.equal(ok.status, 200, `${shape.name}: positive control (token case does not matter)`);
    assert.notEqual(row(app, d.push as string).relay_ticket, null);
  }
});

test("a device cannot store a ticket on another device's push row", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const a = app.dev({ bundle: UPLINK_BUNDLE });
  const b = app.dev({ bundle: UPLINK_BUNDLE });
  // B posts A's push token: the row moves to B (the upsert rule from before), so A's row never holds B's ticket.
  const r = await postJson(app.url + "/tracker/device", b.auth, { token: a.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: makeTicket(a.push as string, DAY) });
  assert.equal(r.status, 200);
  const owner = app.store.db.prepare("SELECT device_id FROM push_devices WHERE token = ?").get(a.push as string) as { device_id: string };
  assert.equal(owner.device_id, b.id);
});

// ---------- the wake ----------

test("the wake: POST /v1/wake with a JSON body whose ONLY key is ticket, the stored ticket, nothing else", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const d = await ticketDevice(app);
  const r = await notify(app, "Private alert text 7f3a");
  assert.equal((r.body as { push: string }).push, "sent");
  assert.equal(relay.seen.length, 1);
  const s = relay.seen[0]!;
  assert.equal(s.method, "POST");
  assert.equal(s.path, "/v1/wake");
  assert.equal(s.headers["content-type"], "application/json");
  assert.deepEqual(Object.keys(s.body as object), ["ticket"], "exact key set");
  assert.deepEqual(s.body, { ticket: d.ticket });
  assert.equal(s.raw, JSON.stringify({ ticket: d.ticket }));
  assert.ok(!s.raw.includes("7f3a") && !JSON.stringify(s.headers).includes("7f3a"), "no alert text reaches the relay");
  const log = app.store.db.prepare("SELECT status, reason, sent FROM push_log").all();
  assert.deepEqual(log.map((x) => ({ ...x })), [{ status: 200, reason: "ok", sent: 1 }]);
});

test("relay 401 and 410: the ticket is dropped, the device falls back to polling, status says why, refresh is set", async (t) => {
  for (const code of [401, 410]) {
    const relay = await fakeRelay(t, () => ({ status: code, body: '{"error":"x"}' }));
    const app = await setupRelay(t, relay.url);
    const d = await ticketDevice(app, 7 * DAY, `Phone ${code}`);
    const r = await notify(app);
    assert.equal((r.body as { push: string }).push, "failed", String(code));
    const rw = row(app, d.push as string);
    assert.deepEqual([rw.relay_ticket, rw.relay_exp, rw.relay_state], [null, null, `relay_${code}`]);
    // The next alert does not call the relay: no ticket.
    assert.equal(((await notify(app)).body as { push: string }).push, "push_off");
    assert.equal(relay.seen.length, 1);
    const al = await call(app.url + "/alerts", { headers: d.auth });
    assert.ok(!("relay_refresh" in (al.body as object)), "no stored ticket: the field is left out");
    const st = cli(["status"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
    assert.equal(st.code, 0, st.stderr);
    assert.match(st.stdout, new RegExp(`^polling: device Phone ${code} \\(${d.id}\\): .*\\(${code}\\)`, "m"));
    assert.match(st.stdout, /^devices with a valid relay ticket: 0$/m);
    // A new ticket from the app clears the reason (positive control: the device is back).
    await postJson(app.url + "/tracker/device", d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: makeTicket(d.push as string, 7 * DAY) });
    assert.equal(row(app, d.push as string).relay_state, null);
    const st2 = cli(["status"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
    assert.match(st2.stdout, /^devices with a valid relay ticket: 1$/m);
    assert.ok(!/^polling:/m.test(st2.stdout));
  }
});

test("a 401 for an old ticket does not drop a new ticket the app sent while the wake was in flight", async (t) => {
  let app!: S8;
  let d!: Awaited<ReturnType<typeof ticketDevice>>;
  let fresh = "";
  const relay = await fakeRelay(t, () => {
    // The app sends a new ticket before the relay answers.
    fresh = makeTicket(d.push as string, 7 * DAY);
    app.store.db.prepare("UPDATE push_devices SET relay_ticket = ? WHERE token = ?").run(fresh, d.push as string);
    return { status: 401 };
  });
  app = await setupRelay(t, relay.url);
  d = await ticketDevice(app);
  await notify(app);
  assert.equal(row(app, d.push as string).relay_ticket, fresh, "the new ticket stays");
  assert.equal(row(app, d.push as string).relay_state, null);
});

test("relay 429: Retry-After is kept, no retry storm (later alerts do not call the relay until then), then wakes again", async (t) => {
  let code = 429;
  const relay = await fakeRelay(t, () => ({ status: code, headers: (code === 429 ? { "Retry-After": "120" } : {}) as Record<string, string> }));
  const app = await setupRelay(t, relay.url);
  const d = await ticketDevice(app, 7 * DAY, "Busy phone");
  const r = await notify(app);
  assert.deepEqual(r.body && { push: (r.body as { push: string }).push, retry_after_s: (r.body as { retry_after_s: number }).retry_after_s }, { push: "rate_limited", retry_after_s: 120 });
  const until1 = Date.parse(row(app, d.push as string).relay_retry_until as string);
  assert.ok(until1 > Date.now() + 100_000 && until1 <= Date.now() + 121_000);
  assert.notEqual(row(app, d.push as string).relay_ticket, null, "429 keeps the ticket");
  for (let i = 0; i < 5; i++) {
    const again = await notify(app);
    assert.equal((again.body as { push: string }).push, "rate_limited");
  }
  assert.equal(relay.seen.length, 1, "one call to the relay, not six");
  const st = cli(["status"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
  assert.match(st.stdout, /^polling: device Busy phone \(\S+\): the relay limits wakes for it \(429\) until \S+$/m);
  // When the pause is over, the next alert wakes again (positive control).
  app.store.db.prepare("UPDATE push_devices SET relay_retry_until = ? WHERE token = ?").run(new Date(Date.now() - 1000).toISOString(), d.push as string);
  code = 200;
  assert.equal(((await notify(app)).body as { push: string }).push, "sent");
  assert.equal(relay.seen.length, 2);
});

test("the push budget applies in relay mode: over it, no wake and rate_limited (security alerts stay exempt)", async (t) => {
  const relay = await fakeRelay(t);
  const yaml = "version: 1\nalerts:\n  push_budget: {per_hour: 1, per_day: 200, time_sensitive_per_hour: 10}\n";
  const app = await setupRelay(t, relay.url, { yaml });
  const d = await ticketDevice(app);
  assert.equal(((await notify(app)).body as { push: string }).push, "sent");
  assert.equal(((await notify(app)).body as { push: string }).push, "rate_limited");
  assert.equal(relay.seen.length, 1);
  app.store.setPackAccess(d.id, true); // a security alert: exempt
  assert.ok(await until(() => relay.seen.length === 2));
});

test("relay network error, 500 and a redirect: undelivered (relay_error); a redirect is never followed", async (t) => {
  // Network error: nothing listens.
  const app = await setupRelay(t, await deadUrl());
  const d = await ticketDevice(app);
  assert.equal(((await notify(app)).body as { push: string }).push, "failed");
  assert.notEqual(row(app, d.push as string).relay_ticket, null, "a network error keeps the ticket");
  assert.deepEqual({ ...(app.store.db.prepare("SELECT status, reason, sent FROM push_log").get() as object) }, { status: 0, reason: "relay_error", sent: 0 });
  // 503 (relay misconfigured) and 400 (bad shape): relay_error, the ticket is kept.
  for (const code of [503, 400]) {
    const r5 = await fakeRelay(t, () => ({ status: code }));
    const a5 = await setupRelay(t, r5.url);
    const d5 = await ticketDevice(a5);
    assert.equal(((await notify(a5)).body as { push: string }).push, "failed", String(code));
    assert.equal(row(a5, d5.push as string).relay_ticket, d5.ticket, `${code} keeps the ticket`);
    assert.equal((a5.store.db.prepare("SELECT reason FROM push_log").get() as { reason: string }).reason, "relay_error");
  }
  // A 307 to another host: the ticket must not go there.
  const other = await fakeRelay(t);
  const r3 = await fakeRelay(t, () => ({ status: 307, headers: { Location: `${other.url}/v1/wake` } }));
  const a3 = await setupRelay(t, r3.url);
  await ticketDevice(a3);
  assert.equal(((await notify(a3)).body as { push: string }).push, "failed");
  assert.equal(r3.seen.length, 1);
  assert.equal(other.seen.length, 0, "the redirect target never sees the ticket");
});

test("refresh flag (GET /alerts relay_refresh, both shapes): false with > 3 days left; true under 3 days, from the ticket or the relay's reply exp", async (t) => {
  let replyExp: number | null = null;
  const relay = await fakeRelay(t, () => ({ status: 200, body: JSON.stringify(replyExp === null ? {} : { exp: replyExp }) }));
  const app = await setupRelay(t, relay.url);
  // Literal 3 days (spec v0.2 S13), not the constant: a changed constant must fail this test.
  const long = await ticketDevice(app, 3 * DAY + 3600);
  const short = await ticketDevice(app, 3 * DAY - 3600);
  const none = app.dev({ bundle: UPLINK_BUNDLE });
  for (const shape of await shapes(t, app)) {
    const flag = async (d: { auth: Record<string, string> }) => ((await call(shape.leaf("alerts"), { headers: d.auth })).body as { relay_refresh: boolean }).relay_refresh;
    assert.equal(await flag(long), false, `${shape.name}: positive control`);
    assert.equal(await flag(short), true, shape.name);
    assert.equal(await flag(none), undefined, `${shape.name}: no ticket, no field`);
  }
  // The relay's reply says the ticket ends in 2 days (for example a subscription that ends): the flag goes on.
  replyExp = Math.floor(Date.now() / 1000) + 2 * DAY;
  await notify(app);
  assert.equal(((await call(app.url + "/alerts", { headers: long.auth })).body as { relay_refresh: boolean }).relay_refresh, true);
  assert.equal(row(app, long.push as string).relay_exp, replyExp);
});

test("an expired ticket is not used: no wake, the device is on polling (ticket_expired)", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const d = await ticketDevice(app, DAY, "Old phone");
  app.store.db.prepare("UPDATE push_devices SET relay_exp = ? WHERE token = ?").run(Math.floor(Date.now() / 1000) - 10, d.push as string);
  assert.equal(((await notify(app)).body as { push: string }).push, "push_off");
  assert.equal(relay.seen.length, 0);
  const st = cli(["status"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
  assert.match(st.stdout, /^polling: device Old phone \(\S+\): its relay ticket expired$/m);
});

// ---------- security alerts (S8 rule) ----------

test("a security alert that fails in relay mode is recorded as undelivered with the relay reason; delivered records nothing", async (t) => {
  for (const [code, reason] of [[401, "relay_401"], [410, "relay_410"], [429, "relay_429"], [503, "relay_error"]] as const) {
    const relay = await fakeRelay(t, () => ({ status: code }));
    const app = await setupRelay(t, relay.url);
    const d = await ticketDevice(app);
    app.store.setPackAccess(d.id, true); // a device.pack security alert
    assert.ok(await until(() => undelivered(app).length === 1), reason);
    assert.equal(undelivered(app)[0]?.reason, reason);
  }
  const net = await setupRelay(t, await deadUrl());
  const dn = await ticketDevice(net);
  net.store.setPackAccess(dn.id, true);
  assert.ok(await until(() => undelivered(net).length === 1));
  assert.equal(undelivered(net)[0]?.reason, "relay_error");
  // No ticket at all: push_off, as before relay mode.
  const relay = await fakeRelay(t);
  const nt = await setupRelay(t, relay.url);
  const dt = nt.dev({ bundle: UPLINK_BUNDLE });
  nt.store.setPackAccess(dt.id, true);
  assert.ok(await until(() => undelivered(nt).length === 1));
  assert.equal(undelivered(nt)[0]?.reason, "push_off");
  // Positive control: delivered.
  const ok = await setupRelay(t, relay.url);
  const dk = await ticketDevice(ok);
  ok.store.setPackAccess(dk.id, true);
  assert.ok(await until(() => ok.logs.some((l) => l.includes("security alert id="))));
  assert.deepEqual(undelivered(ok), []);
});

test("a failed relay wake with a security notifier: recorded as bridged, not as lost", async (t) => {
  const relay = await fakeRelay(t, () => ({ status: 410 }));
  const yaml = "version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: 'https://ntfy.example.com/topic-test', events: [security]}\n";
  const app = await setupRelay(t, relay.url, { yaml });
  const d = await ticketDevice(app);
  app.store.setPackAccess(d.id, true);
  assert.ok(await until(() => undelivered(app).length === 1));
  assert.equal(undelivered(app)[0]?.reason, "bridged");
});

// ---------- uplink status and the uplink_status tool ----------

test("uplink status: undelivered count PER REASON (a bridged alert does not read like a lost one), CLI and tool", async (t) => {
  const yaml = "version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: 'https://ntfy.example.com/topic-test', events: [security]}\n";
  const app = await setupS8(t, { yaml }); // push off: the notifier takes it (bridged)
  const d = app.dev();
  app.store.setPackAccess(d.id, true);
  assert.ok(await until(() => undelivered(app).length === 1));
  const plain = await setupS8(t); // push off, no notifier: push_off
  const e = plain.dev();
  plain.store.setPackAccess(e.id, true);
  plain.store.setPackAccess(e.id, false);
  assert.ok(await until(() => undelivered(plain).length === 2));
  // Both servers' events in one database: copy the bridged event into the second store.
  const ev = app.store.db.prepare("SELECT data_json FROM audit_events WHERE event = ?").get(UNDELIVERED_EVENT) as { data_json: string };
  plain.store.transaction(() => plain.store.audit({ event: UNDELIVERED_EVENT, actor: "uplink", data: JSON.parse(ev.data_json) }));
  const r = cli(["status"], statusEnv(plain));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^security alerts that reached no Uplink device: 3 \(2 push_off, 1 bridged\)$/m);
  const st = (await tool(plain.url, plain.agent(["status"]), "GET", "status")).body as { security_undelivered: { count: number; by_reason: Record<string, number> } };
  assert.deepEqual(st.security_undelivered.by_reason, { push_off: 2, bridged: 1 });
  assert.equal(st.security_undelivered.count, 3);
});

test("uplink status in relay mode: mode and URL, devices with a valid ticket, earliest expiry, why each device polls", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const a = await ticketDevice(app, 6 * DAY, "Phone A");
  await ticketDevice(app, Math.floor(1.5 * DAY), "Phone B");
  app.dev({ name: "Phone C", bundle: UPLINK_BUNDLE }); // a push row, no ticket
  app.dev({ name: "Phone D" }); // no push row
  const env = statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url });
  const r = cli(["status"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^push: relay-ready \\(${relay.url.replace(/[.]/g, "\\.")}\\)$`, "m"));
  assert.match(r.stdout, /^relay-ready: the server calls the relay only for a device whose owner subscribed in the app \(UPLINK_PUSH=off to stop\)$/m);
  assert.match(r.stdout, /^relay: on because device "Phone A" sent a ticket \(UPLINK_PUSH=off to stop\)$/m);
  assert.match(r.stdout, /^relay: on because device "Phone B" sent a ticket/m);
  assert.ok(!/device "Phone C"/.test(r.stdout), "no ticket: not named as turning the relay on");
  assert.match(r.stdout, /^devices with a valid relay ticket: 2$/m);
  assert.match(r.stdout, /^earliest ticket expiry: \S+ \(in 1\.5 days; WARN under 2 days: open the app to refresh it\)$/m);
  assert.match(r.stdout, /^polling: device Phone C \(\S+\): no relay ticket \(no Instant Alerts subscription in the app\)$/m);
  assert.match(r.stdout, /^polling: device Phone D \(\S+\): the app has not registered for push$/m);
  assert.ok(!/Phone A|Phone B/.test(r.stdout.split("\n").filter((l) => l.startsWith("polling:")).join("\n")));
  // No UPLINK_RELAY_URL: the public relay.
  const ph = cli(["status"], statusEnv(app, { UPLINK_PUSH: "relay" }));
  assert.match(ph.stdout, /^push: relay-ready \(https:\/\/relay\.hexception\.com\)$/m);
  // The tool: the same facts, never a ticket or a token.
  const st = (await tool(app.url, app.agent(["status"]), "GET", "status")).body as { push: Record<string, unknown> };
  assert.equal(st.push.mode, "relay-ready");
  assert.deepEqual((st.push.relay_on_for as { name: string }[]).map((x) => x.name), ["Phone A", "Phone B"]);
  assert.equal(st.push.devices_with_ticket, 2);
  assert.equal(typeof st.push.earliest_ticket_exp, "string");
  assert.deepEqual((st.push.polling as { name: string; reason: string }[]).map((p) => [p.name, p.reason]), [["Phone C", "no_ticket"], ["Phone D", "no_push_token"]]);
  const text = JSON.stringify(st) + r.stdout;
  assert.ok(!text.includes(a.ticket) && !text.includes(a.push as string) && !text.includes(a.ticket.split(".")[0] as string));
});

test("uplink status in direct and off mode: one push line, and why devices poll (no ticket lines)", async (t) => {
  const app = await setupS8(t, { apns: true });
  app.dev({ name: "Pushed", bundle: UPLINK_BUNDLE });
  app.dev({ name: "Bare" });
  const keyEnv = { UPLINK_APNS_KEY_FILE: app.config.env.apnsKeyFile, UPLINK_APNS_KEY_ID: "TESTKEYID1", UPLINK_APNS_TEAM_ID: "TESTTEAM01", UPLINK_APNS_BUNDLE_ID: UPLINK_BUNDLE };
  const r = cli(["status"], statusEnv(app, keyEnv));
  assert.match(r.stdout, /^push: direct$/m);
  assert.match(r.stdout, /^polling: device Bare \(\S+\): the app has not registered for push$/m);
  assert.ok(!/Pushed/.test(r.stdout));
  assert.ok(!/relay ticket|earliest ticket/.test(r.stdout));
  const off = cli(["status"], statusEnv(app, { UPLINK_PUSH: "off" }));
  assert.match(off.stdout, /^push: off$/m);
  assert.match(off.stdout, /^polling: device Pushed \(\S+\): push is off$/m);
  const broken = cli(["status"], statusEnv(app, { UPLINK_PUSH: "direct" }));
  assert.match(broken.stdout, /^push: direct, but the APNs key is not set: push is off$/m);
});

// ---------- privacy: no ticket, token or payload in any log line ----------

test("no ticket, device token or ticket payload in any log line, across upload, wake, 401, 429, error and push-test", async (t) => {
  let code = 200;
  const relay = await fakeRelay(t, () => ({ status: code, headers: { "Retry-After": "1" } }));
  const app = await setupRelay(t, relay.url);
  const d = await ticketDevice(app, 7 * DAY, "Leak test phone");
  const [payload, sig] = d.ticket.split(".") as [string, string];
  const otid = (JSON.parse(Buffer.from(payload, "base64url").toString()) as { otid: string }).otid;
  for (const shape of await shapes(t, app)) {
    await postJson(shape.leaf("tracker/device"), d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: d.ticket });
    await postJson(shape.leaf("tracker/device"), d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: d.ticket + "x" });
  }
  await notify(app);
  code = 429;
  await notify(app);
  app.store.db.prepare("UPDATE push_devices SET relay_retry_until = NULL").run();
  code = 500;
  await notify(app);
  code = 401;
  await notify(app);
  // A new ticket (its device.relay_on alert held, so it does not use the 401 first), then push-test gets the 401 too.
  const sink = app.store.alertSink;
  app.store.alertSink = null;
  await postJson(app.url + "/tracker/device", d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: d.ticket });
  app.store.drainAlerts();
  app.store.alertSink = sink;
  const pt = await cliAsync(["push-test"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
  assert.match(pt.stdout, /status=401 relay_401/, "positive control: push-test reached the relay");
  const all = app.logs.join("\n") + "\n" + pt.stdout + pt.stderr;
  assert.ok(app.logs.some((l) => l.includes("relay wake device=")), "positive control: the wake was logged");
  assert.ok(app.logs.some((l) => l.includes("relay_ticket=stored")), "positive control: the upload was logged");
  for (const leak of [d.ticket, payload, sig, otid, d.push as string, (d.push as string).toUpperCase()]) assert.ok(!all.includes(leak), "a secret in the logs");
});

// ---------- push-test in relay mode ----------

test("uplink push-test in relay mode: one wake per device with a ticket, status printed, never the ticket", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const d = await ticketDevice(app);
  const r = await cliAsync(["push-test"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), `device=${d.id} status=200 ok`);
  assert.deepEqual(relay.seen.map((s) => s.body), [{ ticket: d.ticket }]);
  const none = await setupRelay(t, relay.url);
  const n = cli(["push-test"], statusEnv(none, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
  assert.equal(n.code, 1);
  assert.match(n.stdout, /no device with a valid relay ticket/);
});

test("doctor names the push mode: relay with its URL, off", async (t) => {
  const app = await setupS8(t);
  const ph = cli(["doctor"], statusEnv(app, { UPLINK_PUSH: "relay" }));
  assert.match(ph.stdout, /OK\s+push:\s+relay-ready at https:\/\/relay\.hexception\.com/);
  const ok = cli(["doctor"], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: "https://relay.example.com" }));
  assert.match(ok.stdout, /OK\s+push:\s+relay-ready at https:\/\/relay\.example\.com/);
  const off = cli(["doctor"], statusEnv(app, { UPLINK_PUSH: "off" }));
  assert.match(off.stdout, /OK\s+push:\s+push off \(UPLINK_PUSH=off\)/);
});

test("device revoke removes the relay ticket (positive control: another device keeps its own)", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const a = await ticketDevice(app, 7 * DAY, "Revoked phone");
  const b = await ticketDevice(app, 7 * DAY, "Kept phone");
  const r = cli(["device", "revoke", a.id], statusEnv(app, { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relay.url }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(row(app, a.push as string).relay_ticket, null);
  assert.equal(row(app, b.push as string).relay_ticket, b.ticket);
});

// ---------- uplink init ----------

const readEnv = (dir: string) => readFileSync(join(dir, ".env"), "utf8");
const initIo = (answers: string[], interactive: boolean) => {
  const out: string[] = [];
  const asked: string[] = [];
  const io: Io = {
    out: (l) => out.push(l), err: (l) => out.push(l), env: { PATH: process.env.PATH }, interactive, uid: 4242, gid: 4242,
    ask: async (q) => (asked.push(q), answers.shift() ?? ""),
  };
  return { io, out, asked };
};

test("init asks the push question when interactive; each answer writes UPLINK_PUSH; empty is relay-ready (2)", async (t) => {
  for (const [answer, want] of [["1", "direct"], ["2", "relay-ready"], ["3", "off"], ["", "relay-ready"], ["relay", "relay-ready"]] as const) {
    const dir = tempDir(t);
    const f = initIo(["https://uplink.example.com", "no", answer], true);
    assert.equal(await runCli(["init", "--dir", dir], f.io), 0, f.out.join("\n"));
    assert.equal(f.asked[2], "Push: (1) your own Apple key (own build), (2) Uplink Relay (subscription), (3) none (polling) [2]: ");
    assert.match(readEnv(dir), new RegExp(`^UPLINK_PUSH='${want}'$`, "m"), `answer ${JSON.stringify(answer)}`);
    assert.ok(f.out.some((l) => l.startsWith("push: ")), "the next step is printed");
  }
  // A bad answer: nothing is written.
  const dir = tempDir(t);
  const bad = initIo(["https://uplink.example.com", "no", "4"], true);
  assert.equal(await runCli(["init", "--dir", dir], bad.io), 1);
  assert.deepEqual(readdirSync(dir), []);
});

test("init --push direct|relay|none (not interactive); without --push no UPLINK_PUSH line (positive control for existing installs)", async (t) => {
  for (const [flag, want] of [["direct", "direct"], ["relay", "relay-ready"], ["none", "off"]] as const) {
    const dir = tempDir(t);
    const f = initIo([], false);
    assert.equal(await runCli(["init", "--dir", dir, "--public-url", "https://uplink.example.com", "--agent-remote", "no", "--push", flag], f.io), 0, f.out.join("\n"));
    assert.match(readEnv(dir), new RegExp(`^UPLINK_PUSH='${want}'$`, "m"));
    assert.equal(f.asked.length, 0);
    // The .env it wrote loads, with that mode.
    const env: Record<string, string> = {};
    for (const m of readEnv(dir).matchAll(/^([A-Z_]+)='([^']*)'$/gm)) env[m[1] as string] = m[2] as string;
    assert.equal(loadConfig({ ...testEnv(dir), UPLINK_PUSH: env.UPLINK_PUSH }).env.push, want);
  }
  const dir = tempDir(t);
  const f = initIo([], false);
  assert.equal(await runCli(["init", "--dir", dir, "--public-url", "https://uplink.example.com", "--agent-remote", "no"], f.io), 0);
  assert.ok(!/UPLINK_PUSH/.test(readEnv(dir)));
  const bad = initIo([], false);
  assert.equal(await runCli(["init", "--dir", tempDir(t), "--public-url", "https://uplink.example.com", "--agent-remote", "no", "--push", "apns"], bad.io), 1);
});

// ---------- INSTALL.md ----------

test("INSTALL.md: one table with the three push paths, the S15 facts, and the notifier path as a separate alert", () => {
  const md = readFileSync(new URL("../INSTALL.md", import.meta.url), "utf8");
  const rows = md.split("\n").filter((l) => /^\| \*\*(Own Apple key|Uplink Relay|None)/.test(l));
  assert.equal(rows.length, 3, "three rows");
  assert.match(md, /UPLINK_PUSH=direct/);
  assert.match(md, /UPLINK_PUSH=relay-ready/);
  assert.match(md, /relay\.hexception\.com\s+only\s+for\s+a\s+device\s+whose\s+owner\s+subscribed/);
  assert.match(md, /IP\s+address\s+and\s+the\s+time\s+of\s+each\s+wake,\s+never\s+alert\s+content/);
  assert.match(md, /UPLINK_PUSH=off` in `.env`/);
  assert.match(md, /UPLINK_PUSH=off/);
  assert.match(md, /paid Apple Developer account/);
  assert.match(md, /source is private/i);
  assert.match(md, /only\s+for\s+the\s+app.s\s+publisher/);
  assert.match(md, /does\s+not\s+wake\s+the\s+Uplink\s+app/);
});

// ---------- The relay disclosure (2026-12-13): device.relay_on and the "relay: on because" line ----------

const relayOnAlerts = (app: S8) =>
  (app.store.db.prepare("SELECT body FROM alerts WHERE kind = 'security' AND body LIKE 'Uplink Relay on:%' ORDER BY sent_at, rowid").all() as { body: string }[]).map((r) => r.body);
const relayOnEvents = (app: S8) => (app.store.db.prepare("SELECT count(*) AS n FROM audit_events WHERE event = 'device.relay_on'").get() as { n: number }).n;

test("device.relay_on: a security alert the FIRST time a device turns the relay on; not on a refresh, not for a second device (both shapes)", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupS8(t, { extraEnv: { UPLINK_RELAY_URL: relay.url } }); // the default: relay-ready
  const [root, prod] = await shapes(t, app);
  const a = app.dev({ name: "Kitchen iPad", bundle: UPLINK_BUNDLE });
  const send = (base: string, d: { auth: Record<string, string>; push: string | null }, ticket: unknown) =>
    postJson(`${base}/location/tracker/device`, d.auth, { token: d.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: ticket });
  // A bad ticket does not turn it on (positive control for the trigger).
  assert.equal((await send(root!.base, a, makeTicket(a.push as string, -60))).status, 400);
  assert.equal(relayOnEvents(app), 0);
  // First valid ticket: one event, one security alert naming the device.
  const t1 = makeTicket(a.push as string, 7 * DAY);
  assert.equal((await send(root!.base, a, t1)).status, 200);
  assert.equal(relayOnEvents(app), 1);
  assert.deepEqual(relayOnAlerts(app), ["Uplink Relay on: Kitchen iPad sent a ticket; this server now calls the relay for it"]);
  // The alert is pushed like every security alert: through the relay, to the device that just sent a ticket.
  assert.ok(await until(() => relay.seen.length === 1));
  // A refresh (a new ticket for the same device) does not fire it again.
  assert.equal((await send(prod!.base, a, makeTicket(a.push as string, 7 * DAY))).status, 200);
  // A second device's ticket while one is on: no new alert.
  const b = app.dev({ name: "Second phone", bundle: UPLINK_BUNDLE });
  assert.equal((await send(prod!.base, b, makeTicket(b.push as string, 7 * DAY))).status, 200);
  assert.equal(relayOnEvents(app), 1, "once");
  // The log names the device and never the token or the ticket.
  const lines = app.logs.filter((l) => l.includes("relay: on because"));
  assert.deepEqual(lines, ['[push] relay: on because device "Kitchen iPad" sent a ticket (UPLINK_PUSH=off to stop)']);
  const all = app.logs.join("\n") + JSON.stringify(app.store.db.prepare("SELECT data_json FROM audit_events WHERE event = 'device.relay_on'").all());
  for (const leak of [t1, t1.split(".")[0] as string, a.push as string]) assert.ok(!all.includes(leak));
  // When every ticket is gone (removed), the next first ticket fires it again.
  await send(root!.base, a, null);
  await send(root!.base, b, null);
  assert.equal((await send(root!.base, b, makeTicket(b.push as string, 7 * DAY))).status, 200);
  assert.equal(relayOnEvents(app), 2);
});

test("device.relay_on: not with UPLINK_PUSH=off or direct (the server does not call the relay there)", async (t) => {
  for (const extra of [{ UPLINK_PUSH: "off" }, { UPLINK_PUSH: "direct" }]) {
    const app = await setupS8(t, { extraEnv: extra });
    const a = app.dev({ name: "Phone", bundle: UPLINK_BUNDLE });
    const r = await postJson(app.url + "/tracker/device", a.auth, { token: a.push, environment: "production", bundle: UPLINK_BUNDLE, relay_ticket: makeTicket(a.push as string, DAY) });
    assert.equal(r.status, 200);
    assert.equal(relayOnEvents(app), 0, extra.UPLINK_PUSH);
  }
});

test("startup log (serve) names each device that turned the relay on, or says no calls; never a token", async (t) => {
  const relay = await fakeRelay(t);
  const app = await setupRelay(t, relay.url);
  const lines: string[] = [];
  const { Pusher } = await import("../src/push.ts");
  new Pusher(app.store.db, app.config, (tag, m) => void lines.push(`[${tag}] ${m}`)).logMode();
  assert.ok(lines.includes("[push] relay: no calls until a device sends a ticket"), lines.join("\n"));
  const d = await ticketDevice(app, 7 * DAY, "Den phone");
  lines.length = 0;
  new Pusher(app.store.db, app.config, (tag, m) => void lines.push(`[${tag}] ${m}`)).logMode();
  assert.ok(lines.includes('[push] relay: on because device "Den phone" sent a ticket (UPLINK_PUSH=off to stop)'), lines.join("\n"));
  assert.ok(!lines.join("\n").includes(d.push as string) && !lines.join("\n").includes(d.ticket));
});

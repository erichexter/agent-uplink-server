// Shared test helpers for S8 (spec 3.12): a server with a fake APNs (HTTP/2 on a free port), Earshot and Uplink
// devices with push rows, agents with chosen scopes, and an ask body. Every key and token is made per test run.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { connect, createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import { dbPath, openDb } from "../src/db.ts";
import { Pusher } from "../src/push.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { Scope } from "../src/tokens.ts";
import { call, tempDir, testEnv, type Running } from "./helpers.ts";

export const UPLINK_BUNDLE = "com.example.uplink";
export const EARSHOT_BUNDLE = "com.example.earshot";

export type Seen = { path: string; headers: Record<string, string>; body: Record<string, unknown> };

type T = { after: (fn: () => unknown) => void };

export async function fakeApns(t: T) {
  const seen: Seen[] = [];
  const server: Http2Server = createServer();
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (c: string) => (body += c));
    stream.on("end", () => {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) if (!k.startsWith(":")) h[k] = String(v);
      seen.push({ path: String(headers[":path"]), headers: h, body: JSON.parse(body || "{}") });
      stream.respond({ ":status": 200 });
      stream.end("");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, connector: () => connect(url) };
}

export type S8 = Running & {
  apns: { seen: Seen[] };
  /** Every log line of the server and the pusher, as "[tag] message". */
  logs: string[];
  agent: (scopes?: Scope[], name?: string) => Record<string, string>;
  /** A device with a token. `pack` sets pack_access; `bundle` adds an active push row with that bundle. */
  dev: (o?: { name?: string; pack?: boolean; bundle?: string | null }) => { id: string; token: string; auth: Record<string, string>; push: string | null };
};

/**
 * A server for S8 tests. `apns: true` turns push on (a key made for this run) with UPLINK_APNS_BUNDLE_ID = the Uplink
 * bundle and UPLINK_APNS_BUNDLE_IDS = both bundles, unless `bundleIds` says otherwise.
 */
export async function setupS8(
  t: T,
  o: { yaml?: string; apns?: boolean; bundleIds?: string | null; extraEnv?: Record<string, string>; timeScale?: number } = {},
): Promise<S8> {
  const dir = tempDir(t);
  const extra: Record<string, string> = { ...(o.extraEnv ?? {}) };
  if (o.apns) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyPath = join(dir, "test-apns.p8");
    writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    chmodSync(keyPath, 0o600);
    Object.assign(extra, { UPLINK_APNS_KEY_FILE: keyPath, UPLINK_APNS_KEY_ID: "TESTKEYID1", UPLINK_APNS_TEAM_ID: "TESTTEAM01", UPLINK_APNS_BUNDLE_ID: UPLINK_BUNDLE });
    const ids = o.bundleIds === undefined ? `${UPLINK_BUNDLE},${EARSHOT_BUNDLE}` : o.bundleIds;
    if (ids !== null) extra.UPLINK_APNS_BUNDLE_IDS = ids;
  }
  const config: Config = loadConfig(testEnv(dir, extra, o.yaml ?? "version: 1\n"));
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  const apns = await fakeApns(t);
  const logs: string[] = [];
  const log = (tag: string, m: string) => void logs.push(`[${tag}] ${m}`);
  const push = new Pusher(store.db, config, log, { connector: apns.connector, backoffMs: 5 });
  const server = createApp({ config, store, log, startedAt: Date.now(), push, timeScale: o.timeScale });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (push.close(), server.closeAllConnections(), server.close(() => (store.db.close(), r())))));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let n = 0;
  const agent = (scopes: Scope[] = ["inbox", "pack"], name?: string) => {
    const sink = store.alertSink;
    store.alertSink = null; // the agent.token security alert is not part of these tests
    const token = store.addAgent(name ?? `agent${++n}`, scopes, false, 90);
    store.drainAlerts();
    store.alertSink = sink;
    return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  };
  const dev = (d: { name?: string; pack?: boolean; bundle?: string | null } = {}) => {
    const r = store.addDevice(d.name ?? `Phone ${++n}`, null, "active", undefined, d.pack ?? false);
    let pushToken: string | null = null;
    if (d.bundle !== null && d.bundle !== undefined) {
      pushToken = randomBytes(32).toString("hex");
      const at = new Date().toISOString();
      store.db
        .prepare("INSERT INTO push_devices (token, device_id, environment, bundle, device, platform, registered_at, last_seen, active) VALUES (?, ?, 'production', ?, NULL, 'ios', ?, ?, 1)")
        .run(pushToken, r.id, d.bundle, at, at);
    }
    return { ...r, auth: { Authorization: `Bearer ${r.token}`, "Content-Type": "application/json" }, push: pushToken };
  };
  return { url, store, config, server, apns, logs, agent, dev };
}

/** A fresh ask id: ask_ + 20 base36 characters. */
export function askId(): string {
  const a = "0123456789abcdefghijklmnopqrstuvwxyz";
  return "ask_" + Array.from(randomBytes(20), (b) => a[b % 36]).join("");
}

export function askBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: askId(), text: "Is the garage door closed?", kind: "question", created_at: new Date().toISOString(), ...over };
}

export const postJson = (url: string, headers: Record<string, string>, body: unknown) =>
  call(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

/** A REST tool call. */
export async function tool(base: string, h: Record<string, string>, method: string, path: string, body?: unknown) {
  return call(`${base}/api/v1/${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** Wait until `ok()` is true (a push or an audit event that happens after a commit), at most `ms`. */
export async function until(ok: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return ok();
}

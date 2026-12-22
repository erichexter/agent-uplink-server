// Relay mode test helpers: a fake Uplink Relay (node:http on a port the OS picks), tickets in the v0.2 format, and an
// S8 server in relay mode. Every token and ticket is made per test run.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { postJson, setupS8, type S8 } from "./s8-helpers.ts";

type T = { after: (fn: () => unknown) => void };

export type RelaySeen = { method: string; path: string; headers: IncomingMessage["headers"]; raw: string; body: unknown };
export type RelayReply = { status: number; headers?: Record<string, string>; body?: string };

/** A fake relay. `reply(n)` answers the n-th request (1-based); default 200 {}. */
export async function fakeRelay(t: T, reply: (n: number, seen: RelaySeen) => RelayReply = () => ({ status: 200, body: "{}" })) {
  const seen: RelaySeen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (raw += c));
    req.on("end", () => {
      let body: unknown = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const s: RelaySeen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, raw, body };
      seen.push(s);
      const r = reply(seen.length, s);
      res.writeHead(r.status, { "Content-Type": "application/json", ...(r.headers ?? {}) });
      res.end(r.body ?? "{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** A URL on this machine where nothing listens: a port the OS picked, then closed. */
export async function deadUrl(): Promise<string> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

/** A ticket as the relay makes it (spec v0.2 M7). The signature is random bytes: the server cannot check it anyway. */
export function makeTicket(deviceToken: string, expS: number, over: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, kid: "k1", aud: "wake", device_token: deviceToken, bundle: "com.example.uplink", apns_env: "production", otid: randomBytes(16).toString("hex"), iat: now, exp: now + expS, ...over };
  return `${b64(payload)}.${randomBytes(64).toString("base64url")}`;
}
export const raw = { b64 };
export const DAY = 86_400;

/** An S8 server in relay mode with UPLINK_RELAY_URL = `relayUrl`. */
export async function setupRelay(t: T, relayUrl: string, o: { yaml?: string; apns?: boolean; extraEnv?: Record<string, string> } = {}): Promise<S8> {
  return setupS8(t, { ...o, extraEnv: { UPLINK_PUSH: "relay", UPLINK_RELAY_URL: relayUrl, ...(o.extraEnv ?? {}) } });
}

/** A device with a push row and a ticket stored through POST /tracker/device (the app's way). */
export async function ticketDevice(app: S8, expS = 7 * DAY, name?: string) {
  const d = app.dev({ name, bundle: "com.example.uplink" });
  const ticket = makeTicket(d.push as string, expS);
  // The first ticket makes a device.relay_on security alert (tested in relay.test.ts); held here so it does not add
  // a wake to the counts of other tests (the same way s8-helpers holds the agent.token alert).
  const sink = app.store.alertSink;
  app.store.alertSink = null;
  let r;
  try {
    r = await postJson(app.url + "/tracker/device", d.auth, { token: d.push, environment: "production", bundle: "com.example.uplink", relay_ticket: ticket });
  } finally {
    app.store.drainAlerts();
    app.store.alertSink = sink;
  }
  if (r.status !== 200) throw new Error(`ticket upload: ${r.status} ${r.text}`);
  return { ...d, ticket };
}

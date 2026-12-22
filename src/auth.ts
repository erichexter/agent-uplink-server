import type { IncomingMessage, ServerResponse } from "node:http";
import { sendError } from "./http.ts";
import { hasProxyHeader, isLocalAddress } from "./net.ts";
import type { DeviceRow, Store } from "./store.ts";
import type { Scope } from "./tokens.ts";

// Spec 3.2. Two kinds of auth:
//  A-device (app routes): first of Bearer, Basic (password part), X-Owntracks-Token.
//  A-agent (agent routes): Bearer upa_... only, with the scope the route needs.
// A device token on an agent route is 401. An agent token on an app route is 401. No loopback exemption.
// Every 401 waits 250 ms. Auth runs before the body is read.

export const TARPIT_MS = 250;

/** What the request log shows after `auth=`. Set by the auth helpers. */
export type AuthLabel = { label: string };
const LABEL = new WeakMap<IncomingMessage, string>();
export function authLabel(req: IncomingMessage): string {
  return LABEL.get(req) ?? "none";
}
export function setAuthLabel(req: IncomingMessage, label: string): void {
  LABEL.set(req, label);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** The bearer token, or null. */
export function bearerToken(req: IncomingMessage): string | null {
  const h = header(req, "authorization");
  if (!h) return null;
  const m = /^Bearer[ ]+(\S+)\s*$/i.exec(h);
  return m && m[1] ? m[1] : null;
}

/** A-device token: the first of Bearer, Basic password part, X-Owntracks-Token. */
export function deviceTokenFrom(req: IncomingMessage): string | null {
  const h = header(req, "authorization");
  if (h) {
    const bearer = /^Bearer[ ]+(\S+)\s*$/i.exec(h);
    if (bearer && bearer[1]) return bearer[1];
    const basic = /^Basic[ ]+([A-Za-z0-9+/=]+)\s*$/i.exec(h);
    if (basic && basic[1]) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon >= 0) {
        const pass = decoded.slice(colon + 1);
        if (pass) return pass;
      }
    }
  }
  const ot = header(req, "x-owntracks-token");
  return ot ? ot.trim() || null : null;
}

/** 401 after the tarpit. The body is drained, never read. */
export async function unauthorized(req: IncomingMessage, res: ServerResponse, headers: Record<string, string> = {}): Promise<void> {
  setAuthLabel(req, "bad");
  req.resume();
  await new Promise((r) => setTimeout(r, TARPIT_MS));
  sendError(res, 401, "unauthorized", headers);
}

const AGENT_401_HEADERS = { "WWW-Authenticate": 'Bearer realm="uplink"' };

export type AgentAuth = { name: string; scopes: Scope[] };

/** Look up an agent from the Authorization header. No response is sent. */
export function agentFromRequest(req: IncomingMessage, store: Store): AgentAuth | null {
  const token = bearerToken(req);
  if (!token) return null;
  return store.findAgentToken(token);
}

/** A direct connection: a local socket address and none of the proxy headers (3.2). */
export function isDirect(req: IncomingMessage): boolean {
  return isLocalAddress(req.socket.remoteAddress) && hasProxyHeader(req.headers) === null;
}

export type AgentRouteOptions = { localOnly: boolean };

/**
 * Guard for an agent route. Sends the refusal and returns null, or returns the agent.
 * Order: local-only (when on), then the token (401), then the scope (403).
 */
export async function requireAgent(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  scope: Scope | null, // null: any valid agent token (MCP checks the scope per tool)
  opts: AgentRouteOptions,
): Promise<AgentAuth | null> {
  // Order: local-only 403 first, before the token is read; then 401; then 403 scope.
  if (opts.localOnly && !isDirect(req)) {
    req.resume();
    sendError(res, 403, "agent routes are local only");
    return null;
  }
  const agent = agentFromRequest(req, store);
  if (!agent) {
    await unauthorized(req, res, AGENT_401_HEADERS);
    return null;
  }
  setAuthLabel(req, `agent:${agent.name}`);
  store.touchAgentActivity(agent.name);
  if (scope !== null && !agent.scopes.includes(scope)) {
    req.resume();
    sendError(res, 403, `missing scope ${scope}`);
    return null;
  }
  return agent;
}

export type DeviceRouteOptions = { allowPendingCosign?: boolean };

/** Guard for an app route. Sends the refusal and returns null, or returns the device. */
export async function requireDevice(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  opts: DeviceRouteOptions = {},
): Promise<DeviceRow | null> {
  const token = deviceTokenFrom(req);
  const device = token ? store.findDeviceToken(token) : null;
  if (!device) {
    await unauthorized(req, res);
    return null;
  }
  setAuthLabel(req, `device:${device.id}`);
  if (device.state === "pending_cosign" && !opts.allowPendingCosign) {
    req.resume();
    sendError(res, 403, "device waits for approval on your other device");
    return null;
  }
  store.touchDevice(device.id);
  return device;
}

import { readFileSync, statSync } from "node:fs";
import { defaultGateway } from "./net.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { handleAgentRoute, isAgentPath } from "./agent-api.ts";
import { findAppRoute, runAppRoute } from "./app-routes.ts";
import { agentFromRequest, authLabel, isDirect, setAuthLabel } from "./auth.ts";
import type { Config } from "./config.ts";
import { logAddress, logPath, sendError, sendJson } from "./http.ts";
import { postPair } from "./approval-routes.ts";
import type { PairRateLimiter } from "./pairing.ts";
import { Pusher, pushSecurityAlerts } from "./push.ts";
import type { DatabaseSync } from "node:sqlite";
import { pushSetting, ticketedDevices } from "./relay.ts";
import type { Store } from "./store.ts";
import type { Logger } from "./util.ts";
import { SERVER_VERSION } from "./version.ts";

export type AppContext = {
  config: Config;
  store: Store;
  log: Logger;
  startedAt: number;
  version?: string;
  /** Tests only: multiplies every agent wait and the SSE keep-alive period (a fake clock). Default 1. */
  timeScale?: number;
  /** The push dispatcher. Made from config on first use when not given (tests give one with a fake APNs). */
  push?: Pusher;
  /** R13: 10 requests per minute per address, in memory (it resets on restart). */
  pairLimiter?: PairRateLimiter;
  /** The Docker bridge gateway (from /proc/net/route), or null. Tests set it. Read once when not given. */
  gateway?: string | null;
  peerNotedAt?: { gateway: number; other: number };
};

export const PEER_NOTE_EVERY_MS = 60_000;

/**
 * doctor's bridge check: note when a remote request came from the bridge gateway, and when one came
 * from any other remote address. Loopback (the healthcheck, a host-network proxy) is not counted. Times only, at most
 * one write per kind per minute.
 */
export function notePeer(req: IncomingMessage, ctx: AppContext, nowMs = Date.now()): void {
  let peer = req.socket.remoteAddress ?? "";
  if (peer.startsWith("::ffff:")) peer = peer.slice(7);
  if (peer === "" || peer === "::1" || peer.startsWith("127.")) return;
  if (ctx.gateway === undefined) {
    try {
      ctx.gateway = defaultGateway(readFileSync("/proc/net/route", "utf8"));
    } catch {
      ctx.gateway = null;
    }
  }
  const kind = ctx.gateway !== null && peer === ctx.gateway ? "gateway" : "other";
  const noted = (ctx.peerNotedAt ??= { gateway: 0, other: 0 });
  if (nowMs - noted[kind] < PEER_NOTE_EVERY_MS) return;
  noted[kind] = nowMs;
  try {
    ctx.store.db.prepare(`UPDATE meta SET peer_${kind}_at = ? WHERE id = 1`).run(new Date(nowMs).toISOString());
  } catch {
    // a busy database: the next request notes it
  }
}

export function pusherFor(ctx: AppContext): Pusher {
  ctx.push ??= new Pusher(ctx.store.db, ctx.config, ctx.log);
  return ctx.push;
}

/**
 * Push mode for /health detail and uplink_status (the push the server does now): apns when the four settings are set
 * and the key file exists (UPLINK_PUSH not set or direct); relay when relay-ready and at least one device has a
 * valid ticket; none otherwise. A server with no key and no ticket reports none, as before relay mode.
 */
export function pushMode(config: Config, db?: DatabaseSync): "apns" | "relay" | "none" {
  const e = config.env;
  if (e.push === "off") return "none";
  if (pushSetting(config) === "relay-ready") return db && ticketedDevices(db, config).length > 0 ? "relay" : "none";
  if (!e.apnsKeyId || !e.apnsTeamId || !e.apnsBundleId) return "none";
  try {
    return statSync(e.apnsKeyFile).size > 0 ? "apns" : "none";
  } catch {
    return "none";
  }
}

/**
 * R6. GET /health (also GET /). No auth: {"status","version"}. With an agent token that has the
 * `status` scope: adds uptime_s, push_mode, notifiers, db_ok, devices_active, last_location_age_s, agents.
 * With UPLINK_AGENT_ROUTES_LOCAL_ONLY=true the detail also needs a direct connection.
 * Any other request (no token, a bad, revoked or device token, an agent token without `status`, a proxied
 * request) gets the plain body. That answer is byte-identical to the no-token answer (except Date), so it
 * tells nothing about the token.
 */
function health(req: IncomingMessage, res: ServerResponse, ctx: AppContext): void {
  const base = { status: "ok", version: ctx.version ?? SERVER_VERSION };
  const direct = !ctx.config.env.agentRoutesLocalOnly || isDirect(req);
  const agent = direct ? agentFromRequest(req, ctx.store) : null;
  if (!agent || !agent.scopes.includes("status")) {
    sendJson(res, 200, base);
    return;
  }
  setAuthLabel(req, `agent:${agent.name}`);
  ctx.store.touchAgentActivity(agent.name);
  sendJson(res, 200, {
    ...base,
    uptime_s: Math.floor((Date.now() - ctx.startedAt) / 1000),
    push_mode: pushMode(ctx.config, ctx.store.db),
    notifiers: ctx.config.file.notifiers.map((n) => n.name),
    db_ok: ctx.store.dbOk(),
    devices_active: ctx.store.countActiveDevices(),
    last_location_age_s: null, // locations arrive in S2a
    agents: ctx.store.listAgents().map((a) => ({
      name: a.name,
      state: a.state,
      last_heartbeat_at: a.last_heartbeat_at,
      last_activity_at: a.last_activity_at,
      monitored: a.monitored === 1,
      offline_after_min: a.offline_after_min,
    })),
  });
}

/** The router. Exported so tests can call it with a stub request (a socket address that is not loopback). */
export function route(req: IncomingMessage, res: ServerResponse, ctx: AppContext): void {
  notePeer(req, ctx);
  const path = logPath(req.url);
  // HEAD answers like GET; node:http sends the headers and no body.
  if ((req.method === "GET" || req.method === "HEAD") && (path === "/health" || path === "/")) return health(req, res, ctx);
  if (isAgentPath(path)) {
    const query = new URL(req.url ?? "/", "http://x").searchParams;
    handleAgentRoute(req, res, ctx, path, query).catch((err: unknown) => {
      ctx.log("req", `error ${(err as Error).name}`);
      if (!res.headersSent) sendError(res, 500, "internal error");
    });
    return;
  }
  // R13 POST /pair: no token (tarpit, rate limit). Also at /location/pair (the app's ServerPaths leaf, rule P1).
  if (path === "/pair" || path === "/location/pair") {
    if (req.method !== "POST") {
      req.resume();
      return sendError(res, 405, "method not allowed");
    }
    postPair(req, res, ctx).catch((err: unknown) => {
      ctx.log("req", `error ${(err as Error).name}`);
      if (!res.headersSent) sendError(res, 500, "internal error");
    });
    return;
  }
  const app = findAppRoute(req.method ?? "", path);
  if (app === "method") {
    req.resume();
    return sendError(res, 405, "method not allowed");
  }
  if (app) {
    runAppRoute(app, req, res, ctx).catch((err: unknown) => {
      ctx.log("req", `error ${(err as Error).name}`);
      if (!res.headersSent) sendError(res, 500, "internal error");
    });
    return;
  }
  req.resume();
  sendError(res, 404, "not found");
}

export function createApp(ctx: AppContext): Server {
  // The audit file copy (5.12) and the push of security alerts after each commit.
  ctx.store.attachAudit(ctx.config.env.dataDir);
  ctx.store.alertSink = (ids) => void pushSecurityAlerts(pusherFor(ctx), ctx.store, ids, ctx.log);
  return createServer((req, res) => {
    const started = Date.now();
    res.on("finish", () => {
      const ua = (req.headers["user-agent"] ?? "-").replace(/\s+/g, "_").slice(0, 120);
      ctx.log(
        "req",
        `${req.method} ${logPath(req.url)} status=${res.statusCode} ms=${Date.now() - started} ` +
          `from=${logAddress(req, ctx.config.env.trustProxy)} ua=${ua} auth=${authLabel(req)} ` +
          `bytes=${req.headers["content-length"] ?? 0}`,
      );
    });
    try {
      route(req, res, ctx);
    } catch (err) {
      ctx.log("req", `error ${(err as Error).name}`);
      if (!res.headersSent) sendError(res, 500, "internal error");
    }
  });
}

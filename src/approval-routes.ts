// App routes of S6a (spec 3.4): R8-R11, R13-R15. Device token auth runs before the body is read (3.2), except
// R13 POST /pair, which has no token: it has the tarpit and 10 requests per minute per address instead.
import type { IncomingMessage, ServerResponse } from "node:http";
import { approvalView, decide, expireDue, getApproval, type ApprovalRow } from "./approvals.ts";
import { auditEvents, auditHead, eventHash } from "./audit.ts";
import { TARPIT_MS } from "./auth.ts";
import { isPlainObject, parseJson, readBody } from "./body.ts";
import { sendError, sendJson } from "./http.ts";
import { verifySig } from "./keys.ts";
import { pairClientAddress, pairDevice, PairRateLimiter, rekeyBio, type Reply } from "./pairing.ts";
import type { AppContext } from "./server.ts";
import type { DeviceRow } from "./store.ts";
import { setAuthLabel } from "./auth.ts";

export const SMALL_BODY_LIMIT = 16_384;
const WEEK_MS = 7 * 86_400_000;

function reply(res: ServerResponse, r: Reply): void {
  sendJson(res, r.status, r.body);
}

async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ ok: true; doc: unknown } | { ok: false }> {
  const r = await readBody(req, res, SMALL_BODY_LIMIT);
  if (!r.ok) return { ok: false };
  return { ok: true, doc: parseJson(r.body) };
}

function intParam(q: URLSearchParams, name: string, def: number, min: number, max: number): number | null {
  const v = q.get(name);
  if (v === null) return def;
  if (!/^\d{1,9}$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

// ---------- R8 GET /approvals ----------

export function getApprovals(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): void {
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  const state = q.get("state") ?? "recent";
  if (state !== "pending" && state !== "recent") return sendError(res, 400, "bad state");
  const limit = intParam(q, "limit", 100, 1, 100);
  if (limit === null) return sendError(res, 400, "bad limit");
  const db = ctx.store.db;
  const nowMs = Date.now();
  expireDue(ctx.store, nowMs); // 5.4: lazily on any read
  let rows: ApprovalRow[];
  if (device.state === "pending_cosign") {
    // A device that waits for its co-sign sees only its own co-sign request (3.2), nothing an agent asked.
    const own = device.cosign_approval_id ? getApproval(db, device.cosign_approval_id) : undefined;
    rows = own && (state === "recent" || own.state === "pending") ? [own] : [];
  } else if (state === "pending") {
    rows = db.prepare("SELECT * FROM approvals WHERE state = 'pending' ORDER BY expires_at, id LIMIT ?").all(limit) as ApprovalRow[];
  } else {
    rows = db
      .prepare("SELECT * FROM approvals WHERE state = 'pending' OR closed_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(new Date(nowMs - WEEK_MS).toISOString(), limit) as ApprovalRow[];
  }
  sendJson(res, 200, {
    v: 1,
    server_time: new Date(nowMs).toISOString(),
    trust_mode: ctx.config.file.approvals.trust_mode,
    audit_head: auditHead(db),
    approvals: rows.map((r) => approvalView(db, r)),
  });
}

// ---------- R9 GET /approvals/{id} ----------

export function getOneApproval(res: ServerResponse, ctx: AppContext, id: string): void {
  expireDue(ctx.store);
  const r = getApproval(ctx.store.db, id);
  if (!r) return sendError(res, 404, "unknown approval");
  sendJson(res, 200, { v: 1, server_time: new Date().toISOString(), approval: approvalView(ctx.store.db, r) });
}

// ---------- R10 POST /approvals/{id}/decision ----------

export async function postDecision(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow, id: string): Promise<void> {
  const b = await jsonBody(req, res);
  if (!b.ok) return;
  const r = decide(ctx.store, device, id, b.doc);
  if (r.status === 200) ctx.log("approval", `decided id=${id} device=${device.id}${r.body.replay ? " replay" : ""}`);
  else ctx.log("approval", `decision refused id=${id.slice(0, 23)} device=${device.id} status=${r.status} error=${String(r.body.error)}`);
  reply(res, r);
}

// ---------- R11 POST /device/keys ----------

export async function postDeviceKeys(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): Promise<void> {
  const b = await jsonBody(req, res);
  if (!b.ok) return;
  const r = rekeyBio(ctx.store, ctx.config, device, b.doc);
  ctx.log("pair", `rekey-bio device=${device.id} status=${r.status}${r.status === 200 ? ` state=${String(r.body.state)}` : ""}`);
  if (r.status === 403) await new Promise((t) => setTimeout(t, TARPIT_MS));
  reply(res, r);
}

// ---------- R13 POST /pair (no token) ----------

export async function postPair(req: IncomingMessage, res: ServerResponse, ctx: AppContext): Promise<void> {
  setAuthLabel(req, "none");
  // Over the limit: 429, and nothing is read or checked.
  const limit = (ctx.pairLimiter ??= new PairRateLimiter()).take(pairClientAddress(req));
  if (!limit.ok) {
    req.resume();
    return sendError(res, 429, "rate limited", { "Retry-After": String(limit.retryAfterS) });
  }
  const b = await jsonBody(req, res);
  if (!b.ok) return;
  const r = pairDevice(ctx.store, ctx.config, b.doc);
  if (r.status === 200) ctx.log("pair", `paired device=${String(r.body.device_id)} state=${String(r.body.state)}`);
  else {
    ctx.log("pair", `refused status=${r.status} error=${String(r.body.error)}`);
    await new Promise((t) => setTimeout(t, TARPIT_MS)); // the tarpit, as for a 401
  }
  reply(res, r);
}

// ---------- R14 GET /audit ----------

export function getAudit(req: IncomingMessage, res: ServerResponse, ctx: AppContext): void {
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  const after = intParam(q, "after_seq", 0, 0, 999_999_999);
  if (after === null) return sendError(res, 400, "bad after_seq");
  const limit = intParam(q, "limit", 500, 1, 500);
  if (limit === null) return sendError(res, 400, "bad limit");
  const db = ctx.store.db;
  const checkpoints = db
    .prepare(
      "SELECT device_id, seq, hash, at, sig FROM checkpoints c WHERE id = (SELECT max(id) FROM checkpoints x WHERE x.device_id = c.device_id) ORDER BY device_id",
    )
    .all();
  sendJson(res, 200, { v: 1, head: auditHead(db), events: auditEvents(db, after, limit), checkpoints });
}

// ---------- R15 POST /audit/checkpoint ----------

export function checkpointSignedString(deviceId: string, seq: number, hash: string, at: number): string {
  return ["uplink-checkpoint-v1", deviceId, String(seq), hash, String(at)].join("\n");
}

export async function postCheckpoint(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): Promise<void> {
  const b = await jsonBody(req, res);
  if (!b.ok) return;
  if (!isPlainObject(b.doc)) return sendError(res, 400, "bad json");
  const { seq, hash, at, sig } = b.doc;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return sendError(res, 400, "bad json");
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return sendError(res, 400, "bad json");
  if (typeof at !== "number" || !Number.isSafeInteger(at) || typeof sig !== "string" || sig.length > 200) return sendError(res, 400, "bad json");
  const db = ctx.store.db;
  const nowMs = Date.now();
  if (Math.abs(at - Math.floor(nowMs / 1000)) > 600) return sendError(res, 400, "clock skew");
  const d = db.prepare("SELECT std_pub FROM devices WHERE id = ?").get(device.id) as { std_pub: string | null };
  if (!d.std_pub) return sendError(res, 403, "no approval key");
  if (!verifySig(d.std_pub, checkpointSignedString(device.id, seq, hash, at), sig)) return sendError(res, 403, "bad signature");
  // In the chain: the event exists, its hash is the one signed, and the row still hashes to it.
  const ev = auditEvents(db, seq - 1, 1)[0];
  const onChain = ev !== undefined && ev.seq === seq && ev.hash === hash && eventHash(ev) === hash;
  if (!onChain) return sendJson(res, 409, { error: "not in chain" });
  ctx.store.transaction(() => {
    db.prepare("INSERT INTO checkpoints (device_id, seq, hash, at, sig, received_at) VALUES (?, ?, ?, ?, ?, ?)").run(device.id, seq, hash, at, sig, new Date(nowMs).toISOString());
    ctx.store.audit({ event: "checkpoint", actor: `device:${device.id}`, device_id: device.id, data: { device_id: device.id, seq, hash } }, undefined, nowMs);
  });
  ctx.log("audit", `checkpoint device=${device.id} seq=${seq}`);
  sendJson(res, 200, { ok: true });
}

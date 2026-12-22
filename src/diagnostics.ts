// Diagnostics logs. A narrow device route for a text log, apart from user files:
// - POST /diagnostics needs the device scope `diagnostics` (the scope check runs in runAppRoute, before the body).
// - text/plain only (415), at most 256 KiB (413), per_device_daily stored logs per device per UTC day (429).
// - Stored in its own table (no file, no uploads row) and kept diagnostics.keep_days. Never sent through the file
//   webhook (upload.received); its own event diagnostics.received carries ids, size and time only.
// - The body never reaches a log line, a webhook or an error text. An agent reads it only with the agent scope
//   `diagnostics` (list_diagnostics, get_diagnostics, ack_diagnostics).
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { readBody } from "./body.ts";
import { sendError, sendJson } from "./http.ts";
import type { AppContext } from "./server.ts";
import type { DeviceRow } from "./store.ts";
import { newId } from "./util.ts";
import { diagnosticsReceived } from "./webhook-payloads.ts";
import { enqueueWebhook } from "./webhooks.ts";

export const DIAGNOSTICS_MAX = 262_144; // 256 KiB
export const DIAG_ID = /^dg_[0-9a-z]{20}$/;
export const DIAG_TOO_LARGE = "log too large (max 256 KiB)";
export const DIAG_TEXT_ONLY = "text/plain only";
export const DIAG_TOO_MANY = "too many diagnostics logs today";

/** text/plain, with no charset or a UTF-8 compatible one (utf-8, us-ascii). Anything else is refused (415). */
export function isPlainText(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return false;
  const [type, ...params] = raw.split(";").map((p) => p.trim().toLowerCase());
  if (type !== "text/plain") return false;
  for (const p of params) {
    const m = /^charset\s*=\s*"?([^"]*)"?$/.exec(p);
    if (m && m[1] !== "utf-8" && m[1] !== "utf8" && m[1] !== "us-ascii") return false;
  }
  return true;
}

/** Valid UTF-8 with no NUL byte. A binary body that claims text/plain is refused like another content type. */
export function decodeLog(buf: Buffer): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
  return text.includes("\u0000") ? null : text;
}

function dayStart(nowMs: number): string {
  return `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/** Logs this device stored since the start of this UTC day. */
export function storedToday(db: DatabaseSync, deviceId: string, nowMs: number): number {
  return (db.prepare("SELECT count(*) AS n FROM diagnostics WHERE device_id = ? AND received_at >= ?").get(deviceId, dayStart(nowMs)) as { n: number }).n;
}

function tooMany(res: ServerResponse, nowMs: number): void {
  const next = Date.parse(dayStart(nowMs)) + 86_400_000;
  sendError(res, 429, DIAG_TOO_MANY, { "Retry-After": String(Math.max(1, Math.ceil((next - nowMs) / 1000))) });
}

/** POST /diagnostics. The device has the `diagnostics` scope (checked before this runs). */
export async function postDiagnostics(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): Promise<void> {
  const db = ctx.store.db;
  const limit = ctx.config.file.diagnostics.per_device_daily;
  // Before the body: the content type, then the daily cap.
  if (!isPlainText(req.headers["content-type"])) {
    req.resume();
    return sendError(res, 415, DIAG_TEXT_ONLY);
  }
  if (storedToday(db, device.id, Date.now()) >= limit) {
    req.resume();
    return tooMany(res, Date.now());
  }
  const r = await readBody(req, res, DIAGNOSTICS_MAX, DIAG_TOO_LARGE);
  if (!r.ok) return;
  if (r.body.length === 0) return sendError(res, 400, "empty log");
  const text = decodeLog(r.body);
  if (text === null) return sendError(res, 415, DIAG_TEXT_ONLY);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const id = newId("dg");
  const bytes = r.body.length;
  db.exec("BEGIN IMMEDIATE");
  try {
    // The cap again inside the write transaction: two parallel requests cannot both take the last place.
    if (storedToday(db, device.id, nowMs) >= limit) {
      db.exec("ROLLBACK");
      return tooMany(res, nowMs);
    }
    db.prepare("INSERT INTO diagnostics (id, device_id, text, bytes, sha256, received_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, device.id, text, bytes, createHash("sha256").update(r.body).digest("hex"), now);
    enqueueWebhook(db, ctx.config, "diagnostics.received", () => diagnosticsReceived({ id, device_id: device.id, bytes, received_at: now }), nowMs);
    db.exec("COMMIT");
  } catch {
    db.exec("ROLLBACK");
    return sendError(res, 500, "store failed");
  }
  // Ids and the size only: the log text never reaches a log line.
  ctx.log("diagnostics", `received id=${id} device=${device.id} bytes=${bytes}`);
  sendJson(res, 200, { ok: true, id, bytes });
}

// ---------- the agent's view ----------

export type DiagRow = { id: string; device_id: string; device_name: string | null; bytes: number; sha256: string; received_at: string; acked_at: string | null; acked_by: string | null };

export const DIAG_COLS =
  "g.id, g.device_id, d.name AS device_name, g.bytes, g.sha256, g.received_at, g.acked_at, g.acked_by FROM diagnostics g LEFT JOIN devices d ON d.id = g.device_id";

/** What an agent sees: a diagnostics item, never a file share. */
export function diagnosticsView(r: DiagRow) {
  const from = r.device_name ?? r.device_id;
  return {
    id: r.id, kind: "diagnostics", summary: `diagnostics log received from ${from}`, device_id: r.device_id, device_name: r.device_name,
    bytes: r.bytes, sha256: r.sha256, received_at: r.received_at, acked_at: r.acked_at, acked_by: r.acked_by,
  };
}

/** For uplink status: every stored log, the ones no agent acked, and the ones of the last 24 hours. */
export function diagnosticsCounts(db: DatabaseSync, nowMs = Date.now()): { stored: number; unacked: number; last_24h: number } {
  const r = db
    .prepare("SELECT count(*) AS stored, count(*) FILTER (WHERE acked_at IS NULL) AS unacked, count(*) FILTER (WHERE received_at >= ?) AS day FROM diagnostics")
    .get(new Date(nowMs - 86_400_000).toISOString()) as { stored: number; unacked: number; day: number };
  return { stored: r.stored, unacked: r.unacked, last_24h: r.day };
}

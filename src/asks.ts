// Phone asks and the context pack (spec 3.12): R16 POST /asks, R17 GET /asks (long poll), R18 POST /asks/{id}/cancel,
// R19 GET /context-pack, and the store side of the tools get_asks, answer_ask and put_context_pack (tools.ts).
// 
// - Dedupe is per device: the key is (device_id, id). Another device's id gives 409 "id in use" with NO state, text
//   or answer, and nothing is stored. The id is also unique on its own, so answer_ask by id stays exact.
// - The pack is SENSITIVE. Only a device with pack_access may read it (R19) or get its push. The check runs BEFORE
//   the lookup, so a device without the flag cannot tell whether a pack exists.
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { isPlainObject, parseJson, readBody } from "./body.ts";
import type { Config } from "./config.ts";
import { sendError, sendJson } from "./http.ts";
import type { AppContext } from "./server.ts";
import type { DeviceRow, Store } from "./store.ts";
import { askAnswered, askReceived } from "./webhook-payloads.ts";
import { enqueueWebhook } from "./webhooks.ts";

export const ASK_ID = /^ask_[0-9a-z]{20}$/;
export const ASK_BODY_LIMIT = 65_536;
export const ASK_TEXT_MAX = 2000;
export const MAX_ATTACHMENTS = 8;
// "route" (2026-12-20): a road the user picked on a map. The agent reads `value`; the server only stores it.
export const ATTACHMENT_KINDS = ["vehicle", "place", "stop", "location", "thread", "route"] as const;
/** What the user wants back. Optional; an unknown value is 400 "bad hint", never stored as null. */
export const ASK_HINTS = ["question", "route", "search"] as const;
/** R17: at most 25 s, so that proxies and iOS do not cut the request. */
export const MAX_DEVICE_WAIT_S = 25;
export const PACK_MAX_BYTES = 262_144;
export const PACK_SCHEMA = "earshot.context-pack";
const HOUR_MS = 3_600_000;

export type Attachment = { kind: string; label: string; value: string };
export type AskInput = {
  id: string; text: string; kind: "question" | "action"; hint: string | null; attachments: Attachment[]; topic_id: string | null;
  created_at: string | null; expires_at: string | null;
};

export type AskRow = {
  device_id: string; id: string; seq: number; text: string; kind: string; hint: string | null; attachments_json: string; topic_id: string | null;
  created_at: string; expires_at: string | null; received_at: string; state: string; answer_text: string | null;
  answer_short: string | null; answered_at: string | null; answered_by: string | null; late: number;
};

const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
const textIn = (v: unknown, min: number, max: number): v is string => typeof v === "string" && v.length >= min && v.length <= max;

/** The R16 body checks, in the spec's error order. */
export function parseAsk(doc: unknown): { error: string } | AskInput {
  if (!isPlainObject(doc)) return { error: "bad json" };
  if (typeof doc.id !== "string" || !ASK_ID.test(doc.id)) return { error: "bad id" };
  if (!textIn(doc.text, 1, ASK_TEXT_MAX) || doc.text.trim().length === 0) return { error: "bad text" };
  if (doc.kind !== "question" && doc.kind !== "action") return { error: "bad kind" };
  // Absent or null: no hint (a phone from before the hint). Any other value that is not in the list is refused, so a
  // typo in a client fails loud in its tests and is never stored as "no hint".
  const hasHint = doc.hint !== undefined && doc.hint !== null;
  if (hasHint && !(ASK_HINTS as readonly unknown[]).includes(doc.hint)) return { error: "bad hint" };
  let attachments: Attachment[] = [];
  if (doc.attachments !== undefined && doc.attachments !== null) {
    if (!Array.isArray(doc.attachments) || doc.attachments.length > MAX_ATTACHMENTS) return { error: "bad attachments" };
    for (const a of doc.attachments) {
      if (!isPlainObject(a)) return { error: "bad attachments" };
      if (!(ATTACHMENT_KINDS as readonly unknown[]).includes(a.kind)) return { error: "bad attachments" };
      if (!textIn(a.label, 1, 60) || !textIn(a.value, 1, 200)) return { error: "bad attachments" };
    }
    // Only the named fields are stored (an allow-list): an extra key never reaches the agent or a hook.
    attachments = (doc.attachments as Record<string, string>[]).map((a) => ({ kind: a.kind as string, label: a.label as string, value: a.value as string }));
  }
  if (doc.topic_id !== undefined && doc.topic_id !== null && !textIn(doc.topic_id, 1, 64)) return { error: "bad json" };
  if (doc.created_at !== undefined && doc.created_at !== null && !isIso(doc.created_at)) return { error: "bad json" };
  let expiresAt: string | null = null;
  if (doc.kind === "action") {
    if (!isIso(doc.expires_at)) return { error: "bad expires_at" };
    expiresAt = doc.expires_at;
  }
  return {
    id: doc.id, text: doc.text, kind: doc.kind, hint: hasHint ? (doc.hint as string) : null, attachments, topic_id: (doc.topic_id as string | undefined) ?? null,
    created_at: (doc.created_at as string | undefined) ?? null, expires_at: expiresAt,
  };
}

/** The next ask seq. Call inside a write transaction. */
export function nextAskSeq(db: DatabaseSync): number {
  return (db.prepare("UPDATE meta SET ask_seq = ask_seq + 1 WHERE id = 1 RETURNING ask_seq").get() as { ask_seq: number }).ask_seq;
}

/** Open actions past their expires_at become expired (seq goes up). Inside the caller's write transaction. */
export function expireAsksInTx(db: DatabaseSync, nowMs: number): number {
  const now = new Date(nowMs).toISOString();
  const due = db.prepare("SELECT id, expires_at FROM asks WHERE state = 'open' AND expires_at IS NOT NULL").all() as { id: string; expires_at: string }[];
  let n = 0;
  for (const r of due) {
    if (Date.parse(r.expires_at) > nowMs) continue;
    db.prepare("UPDATE asks SET state = 'expired', seq = ?, changed_at = ? WHERE id = ? AND state = 'open'").run(nextAskSeq(db), now, r.id);
    n++;
  }
  return n;
}

/** The lazy expiry (every read) and the sweeper. Emits a change when an ask expired. */
export function expireDueAsks(store: Store, nowMs = Date.now()): number {
  const db = store.db;
  db.exec("BEGIN IMMEDIATE");
  let n: number;
  try {
    n = expireAsksInTx(db, nowMs);
    db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
  if (n > 0) store.changes.emit("asks");
  return n;
}

/** R17 and the pending hint: an answer as the phone sees it. */
function phoneView(r: AskRow) {
  return {
    id: r.id, seq: r.seq, state: r.state, created_at: r.created_at,
    answer: r.answer_text === null ? null : { text: r.answer_text, short: r.answer_short, at: r.answered_at },
  };
}

/** get_asks: an ask as the agent sees it. */
export function agentView(r: AskRow & { device_name: string }) {
  return {
    id: r.id, seq: r.seq, device_id: r.device_id, device_name: r.device_name, text: r.text, kind: r.kind, hint: r.hint,
    attachments: JSON.parse(r.attachments_json) as Attachment[], topic_id: r.topic_id, created_at: r.created_at,
    expires_at: r.expires_at, state: r.state,
    answer: r.answer_text === null ? null : { text: r.answer_text, short: r.answer_short, at: r.answered_at, late: r.late === 1 },
  };
}

/** `asks=<n>` of the pending hint: answered asks of this device that R17 has not returned yet. */
export function unreturnedAnswers(db: DatabaseSync, deviceId: string): number {
  return (db.prepare("SELECT count(*) AS n FROM asks WHERE device_id = ? AND state = 'answered' AND returned_seq < seq").get(deviceId) as { n: number }).n;
}

// ---------- R16 POST /asks ----------

export async function postAsk(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): Promise<void> {
  const r = await readBody(req, res, ASK_BODY_LIMIT);
  if (!r.ok) return;
  const doc = parseJson(r.body);
  if (!isPlainObject(doc)) return sendError(res, 400, "bad json");
  const p = parseAsk(doc);
  if ("error" in p) return sendError(res, 400, p.error);
  const db = ctx.store.db;
  const nowMs = Date.now();
  let reply: { status: number; body: Record<string, unknown> };
  db.exec("BEGIN IMMEDIATE");
  try {
    reply = storeAsk(db, ctx.config, device.id, p, nowMs);
    if (reply.status === 200 && reply.body.created === true) db.exec("COMMIT");
    else db.exec("ROLLBACK");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    // The UNIQUE (id) index is the last guard: an id another request took first is "id in use".
    if (/UNIQUE/.test((err as Error).message)) return sendError(res, 409, "id in use");
    return sendError(res, 500, "store failed");
  }
  if (reply.status !== 200) return sendJson(res, reply.status, reply.body);
  const { created, ...body } = reply.body;
  if (created) {
    ctx.store.changes.emit("asks");
    ctx.log("ask", `device=${device.id} id=${p.id} kind=${p.kind}`);
  }
  sendJson(res, 200, body);
}

/** The R16 decisions inside the transaction. `created: true` means a new row (commit it). */
export function storeAsk(db: DatabaseSync, config: Config, deviceId: string, p: AskInput, nowMs: number): { status: number; body: Record<string, unknown> } {
  const owner = db.prepare("SELECT device_id, state, seq FROM asks WHERE id = ?").get(p.id) as { device_id: string; state: string; seq: number } | undefined;
  // Another device owns this id: nothing of its ask leaves the server (no state, text or answer).
  if (owner && owner.device_id !== deviceId) return { status: 409, body: { error: "id in use" } };
  // The same device sends the same id again (Send Again): no new row, its stored state.
  if (owner) return { status: 200, body: { ok: true, id: p.id, state: owner.state, seq: owner.seq } };
  if (p.kind === "action" && Date.parse(p.expires_at as string) <= nowMs) return { status: 409, body: { error: "expired" } };
  const since = new Date(nowMs - HOUR_MS).toISOString();
  const recent = (db.prepare("SELECT count(*) AS n FROM asks WHERE device_id = ? AND received_at > ?").get(deviceId, since) as { n: number }).n;
  if (recent >= config.file.asks.per_device_per_hour) return { status: 429, body: { error: "too many asks" } };
  const now = new Date(nowMs).toISOString();
  const seq = nextAskSeq(db);
  db.prepare(
    "INSERT INTO asks (device_id, id, seq, text, kind, hint, attachments_json, topic_id, created_at, expires_at, received_at, state, changed_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
  ).run(deviceId, p.id, seq, p.text, p.kind, p.hint, JSON.stringify(p.attachments), p.topic_id, p.created_at ?? now, p.expires_at, now, now);
  enqueueWebhook(db, config, "ask.received", (sc) => askReceived(sc, { id: p.id, device_id: deviceId, kind: p.kind, hint: p.hint, received_at: now, text: p.text, attachments: p.attachments }), nowMs);
  return { status: 200, body: { ok: true, id: p.id, state: "open", seq, created: true } };
}

// ---------- R17 GET /asks ----------

function intParam(q: URLSearchParams, name: string, dflt: number, min: number, max: number): number | null {
  const v = q.get(name);
  if (v === null) return dflt;
  if (!/^\d{1,15}$/.test(v)) return null;
  const n = Number(v);
  return n < min || n > max ? null : n;
}

export async function getAsks(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): Promise<void> {
  req.resume();
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  const after = intParam(q, "after_seq", 0, 0, Number.MAX_SAFE_INTEGER);
  if (after === null) return sendError(res, 400, "bad after_seq");
  const waitS = intParam(q, "wait_s", 0, 0, MAX_DEVICE_WAIT_S);
  if (waitS === null) return sendError(res, 400, "bad wait_s");
  const limit = intParam(q, "limit", 50, 1, 100);
  if (limit === null) return sendError(res, 400, "bad limit");
  const store = ctx.store;
  expireDueAsks(store);
  // Only this device's asks.
  const stmt = store.db.prepare("SELECT * FROM asks WHERE device_id = ? AND seq > ? ORDER BY seq LIMIT ?");
  const query = () => stmt.all(device.id, after, limit) as AskRow[];
  let rows = query();
  // A device holds at most 8 long polls at once (the agent wait-slot rule); past that, it gets the answer now.
  const key = `device:${device.id}`;
  if (rows.length === 0 && waitS > 0 && store.changes.enterWait(key)) {
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.on("close", onClose);
    try {
      await store.changes.waitFor("asks", () => query().length > 0, waitS * 1000 * (ctx.timeScale ?? 1), abort.signal);
    } finally {
      store.changes.leaveWait(key);
      res.off("close", onClose);
    }
    if (res.destroyed || res.writableEnded) return;
    rows = query();
  }
  if (rows.length > 0) {
    const mark = store.db.prepare("UPDATE asks SET returned_seq = ? WHERE device_id = ? AND id = ? AND returned_seq < ?");
    for (const r of rows) mark.run(r.seq, device.id, r.id, r.seq);
  }
  const last = rows.length ? (rows[rows.length - 1] as AskRow).seq : after;
  sendJson(res, 200, { v: 1, asks: rows.map(phoneView), last_seq: last });
}

// ---------- R18 POST /asks/{id}/cancel ----------

export function cancelAsk(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow, id: string): void {
  req.resume();
  const store = ctx.store;
  const db = store.db;
  const nowMs = Date.now();
  let reply: { status: number; body: Record<string, unknown> };
  db.exec("BEGIN IMMEDIATE");
  try {
    const expired = expireAsksInTx(db, nowMs);
    const row = db.prepare("SELECT state FROM asks WHERE device_id = ? AND id = ?").get(device.id, id) as { state: string } | undefined;
    if (!row) reply = { status: 404, body: { error: "unknown ask" } };
    else if (row.state !== "open") reply = { status: 409, body: { error: "not open", state: row.state } };
    else {
      db.prepare("UPDATE asks SET state = 'cancelled', seq = ?, changed_at = ? WHERE device_id = ? AND id = ?").run(nextAskSeq(db), new Date(nowMs).toISOString(), device.id, id);
      reply = { status: 200, body: { ok: true, state: "cancelled" } };
    }
    db.exec("COMMIT");
    if (expired > 0 || reply.status === 200) store.changes.emit("asks");
  } catch {
    if (db.isTransaction) db.exec("ROLLBACK");
    return sendError(res, 500, "store failed");
  }
  sendJson(res, reply.status, reply.body);
}

// ---------- R19 GET /context-pack ----------

/** True when an If-None-Match value names this tag (a list, weak tags and * too). */
export function etagMatches(header: string | string[] | undefined, tag: string): boolean {
  if (header === undefined) return false;
  const parts = (Array.isArray(header) ? header.join(",") : header).split(",").map((s) => s.trim().replace(/^W\//, ""));
  return parts.includes(tag) || parts.includes("*");
}

export function getContextPack(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow): void {
  req.resume();
  const db = ctx.store.db;
  const flag = db.prepare("SELECT pack_access FROM devices WHERE id = ?").get(device.id) as { pack_access: number } | undefined;
  // Before the lookup: a device without the flag cannot tell whether a pack exists.
  if (flag?.pack_access !== 1) return sendError(res, 403, "no pack access");
  const row = db.prepare("SELECT json, etag FROM context_pack WHERE id = 1").get() as { json: string; etag: string } | undefined;
  if (!row) return sendError(res, 404, "no pack");
  const tag = `"${row.etag}"`;
  if (etagMatches(req.headers["if-none-match"], tag)) {
    res.writeHead(304, { ETag: tag, "Cache-Control": "no-store" });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(row.json),
    ETag: tag,
  });
  res.end(row.json);
}

// ---------- the store side of the agent tools ----------

export type AnswerResult = { id: string; device_id: string; state: string; late: boolean };

/** answer_ask: store the answer (a second one replaces the first; seq goes up). null = unknown id. */
export function answerAsk(store: Store, config: Config, agent: string, a: { id: string; text: string; short: string | null }, nowMs = Date.now()): AnswerResult | null {
  const db = store.db;
  const now = new Date(nowMs).toISOString();
  let out: AnswerResult | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    expireAsksInTx(db, nowMs);
    const row = db.prepare("SELECT device_id, state FROM asks WHERE id = ?").get(a.id) as { device_id: string; state: string } | undefined;
    if (row) {
      // cancelled or expired: the answer is stored, the state stays, and the agent learns it was late.
      const late = row.state === "cancelled" || row.state === "expired";
      const state = late ? row.state : "answered";
      db.prepare(
        "UPDATE asks SET state = ?, answer_text = ?, answer_short = ?, answered_at = ?, answered_by = ?, late = ?, seq = ?, changed_at = ? WHERE id = ?",
      ).run(state, a.text, a.short, now, agent, late ? 1 : 0, nextAskSeq(db), now, a.id);
      const deviceId = row.device_id;
      enqueueWebhook(db, config, "ask.answered", (sc) => askAnswered(sc, { id: a.id, device_id: deviceId, state, answered_at: now, late, text: a.text, short: a.short }), nowMs);
      out = { id: a.id, device_id: deviceId, state, late };
    }
    db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
  store.changes.emit("asks");
  return out;
}

/** put_context_pack: the checks the server makes. Returns the error text or the JSON to store. */
export function checkPack(pack: Record<string, unknown>): { error: string } | { json: string; bytes: number } {
  if (pack.schema !== PACK_SCHEMA) return { error: `pack.schema must be ${PACK_SCHEMA}` };
  const v = pack.version;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) return { error: "pack.version must be a positive integer" };
  const json = JSON.stringify(pack);
  const bytes = Buffer.byteLength(json);
  if (bytes > PACK_MAX_BYTES) return { error: `the pack has ${bytes} bytes; at most ${PACK_MAX_BYTES}` };
  return { json, bytes };
}

export function storePack(db: DatabaseSync, json: string, bytes: number, agent: string, nowMs = Date.now()): { etag: string; bytes: number; stored_at: string } {
  const etag = createHash("sha256").update(json).digest("hex");
  const at = new Date(nowMs).toISOString();
  db.prepare(
    "INSERT INTO context_pack (id, json, etag, bytes, stored_at, stored_by) VALUES (1, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET json = excluded.json, etag = excluded.etag, bytes = excluded.bytes, stored_at = excluded.stored_at, stored_by = excluded.stored_by",
  ).run(json, etag, bytes, at, agent);
  return { etag, bytes, stored_at: at };
}

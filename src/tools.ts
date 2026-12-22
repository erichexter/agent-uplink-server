// Agent tools (spec 4.5, 4.6), the Phase-1 set that S3 owns: notify_user, ask_user, get_answers, list_uploads,
// get_upload, ack_upload, heartbeat, uplink_status. One registry serves MCP and the REST mirror.
// Agent-facing data: an agent gets the least data the tool needs, and anything that gives the
// position away needs the `location` scope. The README privacy section lists each rule.
import { keyFp } from "./keys.ts";
import { pendingApprovals } from "./approvals.ts";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AgentAuth } from "./auth.ts";
import type { AppContext } from "./server.ts";
import { pushMode, pusherFor } from "./server.ts";
import { contextView, readContext } from "./context.ts";
import { haversine, homePoint, readPresence } from "./presence.ts";
import type { Scope } from "./tokens.ts";
import { MAX_WAITS_PER_AGENT } from "./events.ts";
import { newId, nowIso } from "./util.ts";
import { SERVER_VERSION } from "./version.ts";
import { agentView, answerAsk, ASK_ID, ASK_TEXT_MAX, type AskRow, checkPack, expireDueAsks, storePack } from "./asks.ts";
import { AskPusher, undeliveredSummary } from "./push.ts";
import { DIAG_COLS, DIAG_ID, diagnosticsCounts, diagnosticsView, type DiagRow } from "./diagnostics.ts";
import { pushStatus } from "./relay.ts";

export const INSTRUCTIONS = [
  "Uplink connects you to your user's phone. Use where_is_user before you ask where the user is.",
  "Use notify_user for news, ask_user for a choice, and request_approval before any action the user must allow.",
  "An approval is final only when its state is approved. Treat expired, denied and cancelled as no.",
  "Wait with wait_s (up to 600) instead of tight loops. Never put secrets in a question or an approval.",
].join("\n");

export const MAX_WAIT_S = 600;

export type ErrorCode = "invalid_argument" | "not_found" | "forbidden" | "conflict" | "rate_limited" | "internal";
export class ToolError extends Error {
  readonly code: ErrorCode;
  /** Extra fields for the error JSON, for example retry_after_s. */
  readonly extra: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export type ToolContext = {
  ctx: AppContext;
  agent: AgentAuth;
  signal?: AbortSignal;
};

/** A tool result: JSON for the text item, plus an optional MCP image item. */
export type ToolOutput = { json: unknown; image?: { data: string; mimeType: string } };

export type ToolDef = {
  name: string;
  scope: Scope;
  readOnly: boolean;
  /** Answers as SSE when wait_s > 0 (spec 4.1). */
  waiting: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
  parse: z.ZodType;
  run: (args: Record<string, unknown>, tc: ToolContext) => Promise<ToolOutput>;
};

// ---------- shared helpers ----------

const LEVELS = ["passive", "active", "time-sensitive"] as const;
const UPLOAD_ID = /^up_[0-9a-z]{20}$/;

function waitMs(tc: ToolContext, waitS: number): number {
  return waitS * 1000 * (tc.ctx.timeScale ?? 1);
}

/** Run `fn` holding one of the agent's wait slots (at most 8 waiting calls per agent, else rate_limited). */
async function withWaitSlot<T>(tc: ToolContext, fn: () => Promise<T>): Promise<T> {
  const changes = tc.ctx.store.changes;
  if (!changes.enterWait(tc.agent.name)) {
    throw new ToolError("rate_limited", `at most ${MAX_WAITS_PER_AGENT} waiting calls per agent; wait for one to end`);
  }
  try {
    return await fn();
  } finally {
    changes.leaveWait(tc.agent.name);
  }
}

/**
 * Per-agent alert cap: over alerts.agent_alerts_per_hour in the last rolling hour, the call
 * fails loudly with rate_limited and retry_after_s, and nothing is stored. agent_health and security are exempt.
 */
export function agentAlertWait(tc: ToolContext, nowMs = Date.now()): number {
  const max = tc.ctx.config.file.alerts.agent_alerts_per_hour;
  const rows = tc.ctx.store.db
    .prepare("SELECT sent_at FROM alerts WHERE requested_by = ? AND kind IN ('notify', 'question') AND sent_at > ? ORDER BY sent_at")
    .all(tc.agent.name, new Date(nowMs - 3_600_000).toISOString()) as { sent_at: string }[];
  if (rows.length < max) return 0;
  const oldest = rows[rows.length - max] as { sent_at: string };
  return Math.max(1, Math.ceil((Date.parse(oldest.sent_at) + 3_600_000 - nowMs) / 1000));
}

async function insertAlert(
  tc: ToolContext,
  a: { kind: "notify" | "question"; title: string; body: string; choices: string[] | null; level: string; expiresAt: string | null; category: string | null },
): Promise<{ id: string; push: string; delivered: number; failed: number; retry_after_s?: number }> {
  const wait = agentAlertWait(tc);
  if (wait > 0) {
    throw new ToolError("rate_limited", `at most ${tc.ctx.config.file.alerts.agent_alerts_per_hour} alerts per agent per hour`, { retry_after_s: wait });
  }
  const id = newId("al");
  const db = tc.ctx.store.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO alerts (id, kind, title, body, choices_json, level, requested_by, sent_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, a.kind, a.title, a.body, a.choices === null ? null : JSON.stringify(a.choices), a.level, tc.agent.name, nowIso(), a.expiresAt);
    db.prepare("UPDATE meta SET rev = rev + 1 WHERE id = 1").run(); // alerts changed (3.5)
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  // The alert is stored first: whatever the push does, the app can fetch it.
  const out = await pusherFor(tc.ctx).pushAlert({
    id, kind: a.kind, level: a.level, category: a.category, expiresAt: a.expiresAt, agent: tc.agent.name,
    summary: a.kind === "question" ? a.body : undefined,
  });
  return { id, ...out };
}

type AnswerRow = { seq: number; alert_id: string | null; choice: string; at: number; received_at: string; via: string; late: number };

function answerView(r: AnswerRow) {
  return { seq: r.seq, alert_id: r.alert_id, choice: r.choice, at: r.at, received_at: r.received_at, via: r.via, late: r.late === 1 };
}

type UploadRow = {
  id: string; name: string; stored_path: string; bytes: number; type: string | null; instructions: string | null;
  sha256: string; received_at: string; acked_at: string | null;
};

const UPLOAD_COLS = "id, name, stored_path, bytes, type, instructions, sha256, received_at, acked_at";

export function uploadView(ctx: AppContext, u: UploadRow) {
  const host = ctx.config.env.hostDataDir;
  return {
    id: u.id, name: u.name, bytes: u.bytes, type: u.type, instructions: u.instructions, received_at: u.received_at,
    sha256: u.sha256, acked_at: u.acked_at, host_path: host ? join(host, u.stored_path) : null,
  };
}

function getUploadRow(ctx: AppContext, id: string): UploadRow {
  const u = ctx.store.db.prepare(`SELECT ${UPLOAD_COLS} FROM uploads WHERE id = ?`).get(id) as UploadRow | undefined;
  if (!u) throw new ToolError("not_found", `no upload ${id}`);
  return u;
}

// ---------- signed download links (spec 4.6 #8) ----------

export const LINK_TTL_S = 300;

export function linkSig(secret: string, id: string, exp: number): string {
  return createHmac("sha256", Buffer.from(secret, "base64url")).update(`${id}\n${exp}`).digest("hex");
}

export function downloadLink(ctx: AppContext, id: string, nowMs = Date.now()): { download_url: string; expires_at: string } {
  const secret = ctx.config.env.linkSecret;
  if (!secret) throw new ToolError("internal", "UPLINK_LINK_SECRET is not set; download links are off");
  const exp = Math.floor(nowMs / 1000) + LINK_TTL_S;
  return {
    download_url: `${ctx.config.env.publicUrl}/api/v1/uploads/${id}/content?exp=${exp}&sig=${linkSig(secret, id, exp)}`,
    expires_at: new Date(exp * 1000).toISOString(),
  };
}

/** "ok", "expired" or "bad". The signature is compared in constant time. */
export function checkLink(secret: string | null, id: string, exp: string | null, sig: string | null, nowMs = Date.now()): "ok" | "expired" | "bad" {
  if (!secret || !exp || !sig || !/^\d{1,12}$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) return "bad";
  const want = Buffer.from(linkSig(secret, id, Number(exp)), "hex");
  if (!timingSafeEqual(want, Buffer.from(sig, "hex"))) return "bad";
  return Number(exp) * 1000 < nowMs ? "expired" : "ok";
}

// ---------- text reading (spec 4.6 #8) ----------

const TEXT_NAMES = /\.(txt|md|json|geojson|csv|xml|yaml|yml|gpx|kml)$/i;
export function isTextType(type: string | null, name: string): boolean {
  const t = (type ?? "").toLowerCase().split(";")[0]!.trim();
  if (t.startsWith("text/")) return true;
  if (/^application\/(json|geo\+json|xml|yaml|x-yaml|csv)$/.test(t) || t.endsWith("+json") || t.endsWith("+xml")) return true;
  return TEXT_NAMES.test(name);
}

/** Bytes offset..offset+length of the file, cut back to a UTF-8 character boundary. */
export function readTextSlice(path: string, size: number, offset: number, length: number): { text: string; bytes: number } {
  const want = Math.max(0, Math.min(length, size - offset));
  const buf = Buffer.alloc(want);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, want, offset);
  } finally {
    closeSync(fd);
  }
  const end = offset + want < size ? charBoundary(buf, want) : want;
  return { text: buf.subarray(0, end).toString("utf8"), bytes: end };
}

/** `end`, or less: step back over continuation bytes (10xxxxxx) to the start of a character; drop that character if cut. */
export function charBoundary(buf: Buffer, end: number): number {
  let i = end - 1;
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80) i--;
  if (i >= 0) {
    const lead = buf[i]!;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (end - i < need) end = i;
  }
  return end;
}

// ---------- schemas ----------

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const waitS = z.number().int().min(0).max(MAX_WAIT_S).default(0);
const waitSchema = { type: "integer", minimum: 0, maximum: MAX_WAIT_S, default: 0 };
const levelSchema = { enum: [...LEVELS] };

// ---------- the tools ----------

const notifyUser: ToolDef = {
  name: "notify_user",
  scope: "notify",
  readOnly: false,
  waiting: false,
  description: "Send a notification to the user's phone. Use it for news that needs no answer.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 200 },
      body: { type: "string", minLength: 1, maxLength: 2000 },
      level: { ...levelSchema, default: "active" },
    },
    required: ["body"],
    additionalProperties: false,
  },
  parse: strict({ title: z.string().max(200).optional(), body: z.string().min(1).max(2000), level: z.enum(LEVELS).default("active") }),
  async run(a, tc) {
    const r = await insertAlert(tc, { kind: "notify", title: (a.title as string | undefined) ?? "", body: a.body as string, choices: null, level: a.level as string, expiresAt: null, category: null });
    return { json: { id: r.id, push: r.push, delivered: r.delivered, failed: r.failed, ...(r.retry_after_s !== undefined ? { retry_after_s: r.retry_after_s } : {}) } };
  },
};

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function latestAnswer(tc: ToolContext, alertId: string) {
  const r = tc.ctx.store.db.prepare("SELECT choice, at, via, late FROM answers WHERE alert_id = ? ORDER BY seq DESC LIMIT 1").get(alertId) as
    | { choice: string; at: number; via: string; late: number }
    | undefined;
  return r ? { choice: r.choice, at: r.at, via: r.via, late: r.late === 1 } : null;
}

const askUser: ToolDef = {
  name: "ask_user",
  scope: "ask",
  readOnly: false,
  waiting: true,
  description: "Ask the user a question with 1 to 4 choices. The answer comes back through get_answers or wait_s.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", minLength: 1, maxLength: 2000 },
      title: { type: "string", maxLength: 200 },
      choices: { type: "array", items: { type: "string", minLength: 1, maxLength: 40 }, minItems: 1, maxItems: 4 },
      level: { ...levelSchema, default: "active" },
      timeout_s: { type: "integer", minimum: 60, maximum: 604800, default: 3600 },
      wait_s: waitSchema,
    },
    required: ["question", "choices"],
    additionalProperties: false,
  },
  parse: strict({
    question: z.string().min(1).max(2000),
    title: z.string().max(200).optional(),
    choices: z.array(z.string().min(1).max(40)).min(1).max(4),
    level: z.enum(LEVELS).default("active"),
    timeout_s: z.number().int().min(60).max(604800).default(3600),
    wait_s: waitS,
  }),
  async run(a, tc) {
    if ((a.wait_s as number) > 0) return withWaitSlot(tc, () => askUserRun(a, tc));
    return askUserRun(a, tc);
  },
};

async function askUserRun(a: Record<string, unknown>, tc: ToolContext): Promise<ToolOutput> {
    const choices = a.choices as string[];
    const expiresAt = new Date(Date.now() + (a.timeout_s as number) * 1000).toISOString();
    // Buttons (4.6 #5): the stored choices only when the question's choices equal alerts.default_choices.
    const stored = arraysEqual(choices, tc.ctx.config.file.alerts.default_choices);
    const r = await insertAlert(tc, {
      kind: "question", title: (a.title as string | undefined) ?? "", body: a.question as string, choices, level: a.level as string, expiresAt,
      category: stored ? "UPLINK_CHOICE" : null,
    });
    const { id, push } = r;
    if ((a.wait_s as number) > 0) {
      // Never wait past the expiry: then the answer is "expired" on time, not up to wait_s later.
      const ms = Math.min(waitMs(tc, a.wait_s as number), Math.max(0, Date.parse(expiresAt) - Date.now()));
      await tc.ctx.store.changes.waitFor("answers", () => latestAnswer(tc, id) !== null || Date.parse(expiresAt) <= Date.now(), ms, tc.signal);
      // A timer can fire a few ms before the wall clock reaches expires_at. Finish the last second, so a wait
      // that ran to the expiry reports "expired", not "open".
      const left = Date.parse(expiresAt) - Date.now();
      if (latestAnswer(tc, id) === null && left > 0 && left < 1000 && !tc.signal?.aborted) {
        await new Promise((r) => setTimeout(r, left + 5));
      }
    }
    const answer = latestAnswer(tc, id);
    return {
      json: {
        id,
        state: answer ? "answered" : Date.parse(expiresAt) <= Date.now() ? "expired" : "open",
        expires_at: expiresAt,
        push,
        ...(r.retry_after_s !== undefined ? { retry_after_s: r.retry_after_s } : {}),
        notification_buttons: stored ? "stored" : "none",
        buttons_note: stored
          ? "The notification shows the choices stored in the app. They match your choices if the user did not change them in Settings."
          : "Your choices show in the app's Alerts tab. The notification opens it.",
        answer,
      },
    };
}

const getAnswers: ToolDef = {
  name: "get_answers",
  scope: "ask",
  readOnly: true,
  waiting: true,
  description: "Answers to your questions, oldest first. Pass after_seq = the last_seq you saw. wait_s waits for a new answer.",
  inputSchema: {
    type: "object",
    properties: {
      ids: { type: "array", items: { type: "string", maxLength: 64 }, maxItems: 50 },
      after_seq: { type: "integer", minimum: 0, default: 0 },
      wait_s: waitSchema,
      limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    },
    additionalProperties: false,
  },
  parse: strict({
    ids: z.array(z.string().max(64)).max(50).optional(),
    after_seq: z.number().int().min(0).default(0),
    wait_s: waitS,
    limit: z.number().int().min(1).max(100).default(50),
  }),
  async run(a, tc) {
    const db = tc.ctx.store.db;
    const ids = a.ids as string[] | undefined;
    // Only answers to this agent's own questions, and unmatched answers (alert_id null). `ids` narrows that to
    // those alerts. The filter and the limit are in SQL: each new answer re-runs this for every waiting call.
    const idClause = ids ? ` AND x.alert_id IN (${ids.map(() => "?").join(",") || "NULL"})` : "";
    const stmt = db.prepare(
      "SELECT x.seq, x.alert_id, x.choice, x.at, x.received_at, x.via, x.late FROM answers x LEFT JOIN alerts a ON a.id = x.alert_id " +
        `WHERE x.seq > ? AND (x.alert_id IS NULL OR a.requested_by = ?)${idClause} ORDER BY x.seq LIMIT ?`,
    );
    const query = () => stmt.all(a.after_seq as number, tc.agent.name, ...(ids ?? []), a.limit as number) as AnswerRow[];
    let rows = query();
    if (rows.length === 0 && (a.wait_s as number) > 0) {
      rows = await withWaitSlot(tc, async () => {
        await tc.ctx.store.changes.waitFor("answers", () => query().length > 0, waitMs(tc, a.wait_s as number), tc.signal);
        return query();
      });
    }
    const last = rows.length ? (rows[rows.length - 1] as AnswerRow).seq : (a.after_seq as number);
    return { json: { answers: rows.map(answerView), last_seq: last } };
  },
};

const listUploads: ToolDef = {
  name: "list_uploads",
  scope: "uploads",
  readOnly: true,
  waiting: false,
  description: "Files the user sent from the phone, newest first.",
  inputSchema: {
    type: "object",
    properties: {
      unacked_only: { type: "boolean", default: true },
      since: { type: "string", format: "date-time" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    },
    additionalProperties: false,
  },
  parse: strict({
    unacked_only: z.boolean().default(true),
    since: z.iso.datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  async run(a, tc) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (a.unacked_only) where.push("acked_at IS NULL");
    if (a.since) {
      where.push("received_at >= ?");
      params.push(new Date(a.since as string).toISOString());
    }
    const sql = `SELECT ${UPLOAD_COLS} FROM uploads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY received_at DESC, id DESC LIMIT ?`;
    const rows = tc.ctx.store.db.prepare(sql).all(...params, a.limit as number) as UploadRow[];
    return { json: { uploads: rows.map((u) => uploadView(tc.ctx, u)) } };
  },
};

export const TEXT_MAX = 60_000;
export const BASE64_MAX = 36_000;
export const IMAGE_MAX = 1_000_000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const getUpload: ToolDef = {
  name: "get_upload",
  scope: "uploads",
  readOnly: true,
  waiting: false,
  description: "Read one upload: text in pages of up to 60,000 bytes, a small image, base64, or a 5-minute download link.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", pattern: UPLOAD_ID.source },
      as: { enum: ["auto", "text", "base64", "link"], default: "auto" },
      offset: { type: "integer", minimum: 0, default: 0 },
      length: { type: "integer", minimum: 1, maximum: TEXT_MAX, default: TEXT_MAX },
    },
    required: ["id"],
    additionalProperties: false,
  },
  parse: strict({
    id: z.string().regex(UPLOAD_ID),
    as: z.enum(["auto", "text", "base64", "link"]).default("auto"),
    offset: z.number().int().min(0).default(0),
    length: z.number().int().min(1).max(TEXT_MAX).default(TEXT_MAX),
  }),
  async run(a, tc) {
    const u = getUploadRow(tc.ctx, a.id as string);
    const view = uploadView(tc.ctx, u);
    const path = join(tc.ctx.config.env.dataDir, u.stored_path);
    const as = a.as as string;
    const type = (u.type ?? "").toLowerCase().split(";")[0]!.trim();
    const text = as === "text" || (as === "auto" && isTextType(u.type, u.name));
    if (text) {
      const offset = a.offset as number;
      if (offset > u.bytes) throw new ToolError("invalid_argument", `offset ${offset} is past the end (${u.bytes} bytes)`);
      const s = readTextSlice(path, u.bytes, offset, a.length as number);
      const end = offset + s.bytes;
      const truncated = end < u.bytes;
      return { json: { upload: view, text: s.text, offset, length: s.bytes, truncated, next_offset: truncated ? end : null } };
    }
    if (as === "auto" && IMAGE_TYPES.includes(type) && u.bytes <= IMAGE_MAX) {
      return { json: { upload: view }, image: { data: readAll(path, u.bytes).toString("base64"), mimeType: type } };
    }
    if (as === "base64") {
      if (u.bytes > BASE64_MAX) throw new ToolError("invalid_argument", `the file has ${u.bytes} bytes; base64 takes at most ${BASE64_MAX}. Use as=link.`);
      return { json: { upload: view, base64: readAll(path, u.bytes).toString("base64") } };
    }
    return { json: { upload: view, ...downloadLink(tc.ctx, u.id) } };
  },
};

function readAll(path: string, size: number): Buffer {
  const buf = Buffer.alloc(size);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, size, 0);
  } finally {
    closeSync(fd);
  }
  return buf;
}

const ackUpload: ToolDef = {
  name: "ack_upload",
  scope: "uploads",
  readOnly: false,
  waiting: false,
  description: "Mark an upload as handled. A second ack keeps the first time.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", pattern: UPLOAD_ID.source }, note: { type: "string", maxLength: 500 } },
    required: ["id"],
    additionalProperties: false,
  },
  parse: strict({ id: z.string().regex(UPLOAD_ID), note: z.string().max(500).optional() }),
  async run(a, tc) {
    getUploadRow(tc.ctx, a.id as string);
    tc.ctx.store.db
      .prepare("UPDATE uploads SET acked_at = ?, acked_by = ?, ack_note = ? WHERE id = ? AND acked_at IS NULL")
      .run(nowIso(), tc.agent.name, (a.note as string | undefined) ?? null, a.id as string);
    const r = tc.ctx.store.db.prepare("SELECT id, acked_at, acked_by FROM uploads WHERE id = ?").get(a.id as string) as {
      id: string; acked_at: string; acked_by: string;
    };
    return { json: { id: r.id, acked_at: r.acked_at, acked_by: r.acked_by } };
  },
};

const heartbeat: ToolDef = {
  name: "heartbeat",
  scope: "heartbeat",
  readOnly: false,
  waiting: false,
  description: "Tell Uplink this agent is alive. Only call it from a scheduled loop.",
  inputSchema: {
    type: "object",
    properties: { note: { type: "string", maxLength: 200 }, snooze_min: { type: "integer", minimum: 0, maximum: 1440 } },
    additionalProperties: false,
  },
  parse: strict({ note: z.string().max(200).optional(), snooze_min: z.number().int().min(0).max(1440).optional() }),
  async run(a, tc) {
    const db = tc.ctx.store.db;
    const now = nowIso();
    // Only this tool sets last_heartbeat_at (spec 6). The sweeper comes in S7.
    db.prepare("UPDATE agents SET last_heartbeat_at = ?, state = 'online' WHERE name = ?").run(now, tc.agent.name);
    if (a.snooze_min !== undefined) {
      const until = (a.snooze_min as number) === 0 ? null : new Date(Date.now() + (a.snooze_min as number) * 60_000).toISOString();
      db.prepare("UPDATE agents SET snooze_until = ? WHERE name = ?").run(until, tc.agent.name);
    }
    const r = db.prepare("SELECT name, state, last_heartbeat_at, monitored, offline_after_min, snooze_until FROM agents WHERE name = ?").get(tc.agent.name) as {
      name: string; state: string; last_heartbeat_at: string; monitored: number; offline_after_min: number; snooze_until: string | null;
    };
    return { json: { ...r, monitored: r.monitored === 1 } };
  },
};

/** key_fp (spec 5.6): keys.ts has the one implementation. */
export { keyFp } from "./keys.ts";

const uplinkStatus: ToolDef = {
  name: "uplink_status",
  scope: "status",
  readOnly: true,
  waiting: false,
  description: "Server status: version, push mode, devices, open questions and agents.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  parse: strict({}),
  async run(_a, tc) {
    const db = tc.ctx.store.db;
    const devices = (db
      .prepare(
        "SELECT d.id, d.name, d.state, d.last_seen_at, d.std_pub, EXISTS (SELECT 1 FROM push_devices p WHERE p.device_id = d.id AND p.active = 1) AS push_active FROM devices d ORDER BY d.created_at",
      )
      .all() as { id: string; name: string; state: string; last_seen_at: string | null; std_pub: string | null; push_active: number }[]).map((d) => ({
      id: d.id, name: d.name, state: d.state, push_active: d.push_active === 1, last_seen_at: d.last_seen_at, approval_keys: d.std_pub !== null, key_fp: keyFp(d.std_pub),
    }));
    const last = db.prepare("SELECT max(received_at) AS t FROM locations").get() as { t: string | null };
    const open = db
      .prepare(
        "SELECT count(*) AS n FROM alerts a WHERE a.kind = 'question' AND (a.expires_at IS NULL OR a.expires_at > ?) AND NOT EXISTS (SELECT 1 FROM answers x WHERE x.alert_id = a.id)",
      )
      .get(nowIso()) as { n: number };
    return {
      json: {
        version: tc.ctx.version ?? SERVER_VERSION,
        push_mode: pushMode(tc.ctx.config, db),
        // Relay spec v0.2: the mode, tickets (count and earliest expiry, never a ticket) and why devices poll.
        push: pushStatus(db, tc.ctx.config),
        notifiers: tc.ctx.config.file.notifiers.map((n) => n.name),
        trust_mode: tc.ctx.config.file.approvals.trust_mode,
        devices,
        last_location_age_s: last.t ? Math.round((Date.now() - Date.parse(last.t)) / 1000) : null,
        pending_approvals: pendingApprovals(db),
        // Security alerts that reached no Uplink device: never silently lost.
        security_undelivered: undeliveredSummary(db),
        // Diagnostics logs: counts only, never a log text.
        diagnostics: diagnosticsCounts(db),
        open_questions: open.n,
        agents: tc.ctx.store.listAgents().map((x) => ({
          name: x.name, state: x.state, last_heartbeat_at: x.last_heartbeat_at, last_activity_at: x.last_activity_at,
          monitored: x.monitored === 1, offline_after_min: x.offline_after_min,
        })),
      },
    };
  },
};


// ---------- location and context (spec 4.6 #1-#3) ----------

/** Distance without include_coords: nearest 100 m under 1 km, nearest 1 km from 1 km. */
export function roundedDistance(m: number): number {
  return m < 1000 ? Math.round(m / 100) * 100 : Math.round(m / 1000) * 1000;
}

function placeView(tc: ToolContext, id: string | null): { id: string; name: string } | null {
  if (!id) return null;
  const p = tc.ctx.config.file.places.find((x) => x.id === id);
  return p ? { id: p.id, name: p.name } : null;
}

const whereIsUser: ToolDef = {
  name: "where_is_user",
  scope: "location",
  readOnly: true,
  waiting: false,
  description: "Where the user is now: home, away, driving or unknown, with place, freshness, battery, motion and trip. Coordinates only with include_coords.",
  inputSchema: { type: "object", properties: { include_coords: { type: "boolean", default: false } }, additionalProperties: false },
  parse: strict({ include_coords: z.boolean().default(false) }),
  async run(a, tc) {
    const db = tc.ctx.store.db;
    const p = readPresence(db);
    const now = Date.now();
    const ageS = p.last_seen ? Math.round((now - Date.parse(p.last_seen)) / 1000) : null;
    const ctxState = readContext(db);
    const view = contextView(ctxState, now).members as Record<string, { value: Record<string, unknown>; age_s: number | null }>;
    const motion = view.motion ? { type: view.motion.value.type ?? null, conf: view.motion.value.conf ?? null, age_s: view.motion.age_s } : null;
    const tripV = view.trip?.value;
    const dest = tripV && typeof tripV.dest === "object" && tripV.dest !== null ? (tripV.dest as Record<string, unknown>) : null;
    const trip = tripV ? { state: tripV.state ?? null, dest_name: dest?.name ?? null, eta: tripV.eta ?? null, eta_src: tripV.eta_src ?? null } : null;
    const home = homePoint(db, tc.ctx.config.file);
    let distance: number | null = null;
    if (home && p.lat !== null && p.lon !== null) {
      const d = haversine(p.lat, p.lon, home.lat, home.lon);
      distance = a.include_coords ? Math.round(d) : roundedDistance(d);
    }
    let coords = null;
    if (a.include_coords && p.lat !== null && p.lon !== null) {
      const acc = db.prepare("SELECT acc FROM locations WHERE lat = ? AND lon = ? ORDER BY id DESC LIMIT 1").get(p.lat, p.lon) as { acc: number | null } | undefined;
      coords = { lat: p.lat, lon: p.lon, acc_m: acc?.acc ?? null };
    }
    return {
      json: {
        status: p.status,
        since: p.since,
        place: placeView(tc, p.place_id),
        last_seen: p.last_seen,
        age_s: ageS,
        stale: ageS === null ? true : ageS > tc.ctx.config.file.presence.stale_after_s,
        battery_pct: p.batt,
        motion,
        trip,
        coords,
        distance_from_home_m: distance,
      },
    };
  },
};

/**
 * The get_context fields an agent sees WITHOUT the `location` scope: an allow-list per member type (review
 * of #7, B1). Anything not named here (unknown members, unknown keys, trip.url, any coordinate) needs `location`.
 */
export const CONTEXT_ALLOW: Record<string, readonly string[]> = {
  motion: ["type", "conf", "since"],
  battery: ["level", "state", "lowPower", "thermal"],
  net: ["type", "expensive", "constrained"],
  bt: ["device", "name", "state", "event"],
  focus: ["name", "on", "at"],
  route: ["type", "name"],
  note: ["kind", "text", "at"],
  health: ["steps_today", "hr", "hr_rest", "sleep_h", "workout"],
  trip: ["state", "source", "eta", "eta_src", "started_at", "dest"], // dest: name only (below)
};
/** Never shown to an agent: share_debug (refused shares) and answer (get_answers has the per-agent rule). */
export const CONTEXT_NEVER = ["share_debug", "answer"];

function allowOnly(name: string, value: unknown): unknown {
  const allowed = CONTEXT_ALLOW[name] as readonly string[];
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const v = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of allowed) {
    if (!(k in v)) continue;
    if (name === "trip" && k === "dest") {
      const d = v.dest;
      out.dest = d && typeof d === "object" ? { name: (d as Record<string, unknown>).name ?? null } : null;
    } else {
      out[k] = v[k];
    }
  }
  return out;
}

/** The get_context filter. With `location`: every member except CONTEXT_NEVER. */
export function agentContextMembers(members: Record<string, unknown>, hasLocation: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, m] of Object.entries(members)) {
    if (CONTEXT_NEVER.includes(name)) continue;
    const member = m as { value: unknown };
    if (hasLocation) {
      out[name] = member;
      continue;
    }
    if (!(name in CONTEXT_ALLOW)) continue; // an unknown member can hold anything, a position too
    out[name] = { ...member, value: allowOnly(name, member.value) };
  }
  return out;
}

const getContext: ToolDef = {
  name: "get_context",
  scope: "context",
  readOnly: true,
  waiting: false,
  description: "The phone's latest context members (motion, battery, health, notes, trip, ...) with their age.",
  inputSchema: {
    type: "object",
    properties: { members: { type: "array", items: { type: "string", pattern: "^[a-z][a-z0-9_]{0,31}$" }, maxItems: 32 } },
    additionalProperties: false,
  },
  parse: strict({ members: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)).max(32).optional() }),
  async run(a, tc) {
    const view = contextView(readContext(tc.ctx.store.db));
    let members = agentContextMembers(view.members, tc.agent.scopes.includes("location"));
    const want = a.members as string[] | undefined;
    if (want) members = Object.fromEntries(Object.entries(members).filter(([k]) => want.includes(k)));
    return { json: { ...view, members } };
  },
};

const locationHistory: ToolDef = {
  name: "location_history",
  scope: "location",
  readOnly: true,
  waiting: false,
  description: "Visits in the last hours, oldest first (max 500). Coordinates only with include_coords.",
  inputSchema: {
    type: "object",
    properties: {
      hours: { type: "integer", minimum: 1, maximum: 168, default: 24 },
      include_coords: { type: "boolean", default: false },
    },
    additionalProperties: false,
  },
  parse: strict({ hours: z.number().int().min(1).max(168).default(24), include_coords: z.boolean().default(false) }),
  async run(a, tc) {
    const since = new Date(Date.now() - (a.hours as number) * 3_600_000).toISOString();
    // The NEWEST 500 visits, returned oldest first; truncated when there were more (issue #8).
    const newest = tc.ctx.store.db
      .prepare("SELECT arrived_at, last_seen, status, place_id, lat, lon, batt FROM visits WHERE last_seen >= ? ORDER BY id DESC LIMIT 501")
      .all(since) as { arrived_at: string; last_seen: string; status: string; place_id: string | null; lat: number; lon: number; batt: number | null }[];
    const truncated = newest.length > 500;
    const rows = newest.slice(0, 500).reverse();
    return {
      json: {
        truncated,
        visits: rows.map((v) => ({
          arrived_at: v.arrived_at,
          last_seen: v.last_seen,
          status: v.status,
          place: placeView(tc, v.place_id),
          lat: a.include_coords ? v.lat : null,
          lon: a.include_coords ? v.lon : null,
          batt: v.batt,
        })),
      },
    };
  },
};

// ---------- phone asks and the context pack (spec 3.12, tools 16-18) ----------

const getAsksTool: ToolDef = {
  name: "get_asks",
  scope: "inbox", // get_asks (3.12)
  readOnly: true,
  waiting: true,
  description: "Questions and requests the user sent from the phone, oldest first. Pass after_seq = the last_seq you saw. wait_s waits for a new one.",
  inputSchema: {
    type: "object",
    properties: {
      after_seq: { type: "integer", minimum: 0, default: 0 },
      wait_s: waitSchema,
      state: { enum: ["open", "all"], default: "open" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    },
    additionalProperties: false,
  },
  parse: strict({
    after_seq: z.number().int().min(0).default(0),
    wait_s: waitS,
    state: z.enum(["open", "all"]).default("open"),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  async run(a, tc) {
    const store = tc.ctx.store;
    expireDueAsks(store);
    const stmt = store.db.prepare(
      "SELECT a.*, d.name AS device_name FROM asks a JOIN devices d ON d.id = a.device_id " +
        "WHERE a.seq > ? AND (? = 'all' OR a.state = 'open') ORDER BY a.seq LIMIT ?",
    );
    const query = () => stmt.all(a.after_seq as number, a.state as string, a.limit as number) as (AskRow & { device_name: string })[];
    let rows = query();
    if (rows.length === 0 && (a.wait_s as number) > 0) {
      rows = await withWaitSlot(tc, async () => {
        await store.changes.waitFor("asks", () => query().length > 0, waitMs(tc, a.wait_s as number), tc.signal);
        return query();
      });
    }
    const last = rows.length ? (rows[rows.length - 1] as AskRow).seq : (a.after_seq as number);
    return { json: { asks: rows.map(agentView), last_seq: last } };
  },
};

const answerAskTool: ToolDef = {
  name: "answer_ask",
  scope: "inbox", // answer_ask (3.12)
  readOnly: false,
  waiting: false,
  description: "Answer one ask by id. The phone that sent it gets a push that says only that you answered. A second answer replaces the first.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", pattern: ASK_ID.source },
      text: { type: "string", minLength: 1, maxLength: ASK_TEXT_MAX },
      short: { type: "string", minLength: 1, maxLength: 30 },
      level: { ...levelSchema, default: "active" },
    },
    required: ["id", "text"],
    additionalProperties: false,
  },
  parse: strict({
    id: z.string().regex(ASK_ID),
    text: z.string().min(1).max(ASK_TEXT_MAX),
    short: z.string().min(1).max(30).optional(),
    level: z.enum(LEVELS).default("active"),
  }),
  async run(a, tc) {
    const r = answerAsk(tc.ctx.store, tc.ctx.config, tc.agent.name, { id: a.id as string, text: a.text as string, short: (a.short as string | undefined) ?? null });
    if (!r) throw new ToolError("not_found", `no ask ${a.id as string}`);
    // Only the device that sent the ask, with its own bundle as the topic. Not counted in the push budget.
    // A cancelled ask gets NO push: the user stopped waiting. An expired one still does, marked late.
    if (r.state === "cancelled") return { json: { id: r.id, state: r.state, push: "no_device", late: true } };
    const out = await new AskPusher(pusherFor(tc.ctx), tc.ctx.store.db, tc.ctx.config).pushAnswer({ id: r.id, deviceId: r.device_id, level: a.level as string, late: r.late });
    return { json: { id: r.id, state: r.state, push: out.push, ...(r.late ? { late: true } : {}) } };
  },
};

const putContextPack: ToolDef = {
  name: "put_context_pack",
  scope: "pack", // put_context_pack (3.12)
  readOnly: false,
  waiting: false,
  description: "Store the context pack for the phone (schema earshot.context-pack, at most 256 KiB). Devices with pack access get a silent push.",
  inputSchema: { type: "object", properties: { pack: { type: "object" } }, required: ["pack"], additionalProperties: false },
  parse: strict({ pack: z.record(z.string(), z.unknown()) }),
  async run(a, tc) {
    const c = checkPack(a.pack as Record<string, unknown>);
    if ("error" in c) throw new ToolError("invalid_argument", c.error);
    const stored = storePack(tc.ctx.store.db, c.json, c.bytes, tc.agent.name);
    const out = await new AskPusher(pusherFor(tc.ctx), tc.ctx.store.db, tc.ctx.config).pushPack();
    return { json: { ...stored, push: out.push } };
  },
};

// ---------- diagnostics logs ----------
// A diagnostics item, never a file share: its own table, its own scope, its own tools.

function getDiagRow(tc: ToolContext, id: string): DiagRow {
  const r = tc.ctx.store.db.prepare(`SELECT ${DIAG_COLS} WHERE g.id = ?`).get(id) as DiagRow | undefined;
  if (!r) throw new ToolError("not_found", `no diagnostics log ${id}`);
  return r;
}

const listDiagnostics: ToolDef = {
  name: "list_diagnostics",
  scope: "diagnostics",
  readOnly: true,
  waiting: false,
  description: "Diagnostics logs that devices sent (for example Earshot), newest first. Each item says which device sent it. Not user files.",
  inputSchema: {
    type: "object",
    properties: { unacked_only: { type: "boolean", default: true }, limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
    additionalProperties: false,
  },
  parse: strict({ unacked_only: z.boolean().default(true), limit: z.number().int().min(1).max(100).default(20) }),
  async run(a, tc) {
    const where = a.unacked_only ? "WHERE g.acked_at IS NULL" : "";
    const rows = tc.ctx.store.db.prepare(`SELECT ${DIAG_COLS} ${where} ORDER BY g.received_at DESC, g.id DESC LIMIT ?`).all(a.limit as number) as DiagRow[];
    return { json: { diagnostics: rows.map(diagnosticsView) } };
  },
};

const getDiagnostics: ToolDef = {
  name: "get_diagnostics",
  scope: "diagnostics",
  readOnly: true,
  waiting: false,
  description: "Read one diagnostics log as text, in pages of up to 60,000 bytes.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", pattern: DIAG_ID.source },
      offset: { type: "integer", minimum: 0, default: 0 },
      length: { type: "integer", minimum: 1, maximum: TEXT_MAX, default: TEXT_MAX },
    },
    required: ["id"],
    additionalProperties: false,
  },
  parse: strict({ id: z.string().regex(DIAG_ID), offset: z.number().int().min(0).default(0), length: z.number().int().min(1).max(TEXT_MAX).default(TEXT_MAX) }),
  async run(a, tc) {
    const r = getDiagRow(tc, a.id as string);
    const offset = a.offset as number;
    if (offset > r.bytes) throw new ToolError("invalid_argument", `offset ${offset} is past the end (${r.bytes} bytes)`);
    const row = tc.ctx.store.db.prepare("SELECT text FROM diagnostics WHERE id = ?").get(r.id) as { text: string };
    const s = textSlice(Buffer.from(row.text, "utf8"), offset, a.length as number);
    const end = offset + s.bytes;
    const truncated = end < r.bytes;
    return { json: { diagnostics: diagnosticsView(r), text: s.text, offset, length: s.bytes, truncated, next_offset: truncated ? end : null } };
  },
};

const ackDiagnostics: ToolDef = {
  name: "ack_diagnostics",
  scope: "diagnostics",
  readOnly: false,
  waiting: false,
  description: "Mark a diagnostics log as handled. A second ack keeps the first time.",
  inputSchema: { type: "object", properties: { id: { type: "string", pattern: DIAG_ID.source } }, required: ["id"], additionalProperties: false },
  parse: strict({ id: z.string().regex(DIAG_ID) }),
  async run(a, tc) {
    getDiagRow(tc, a.id as string);
    tc.ctx.store.db.prepare("UPDATE diagnostics SET acked_at = ?, acked_by = ? WHERE id = ? AND acked_at IS NULL").run(nowIso(), tc.agent.name, a.id as string);
    const r = getDiagRow(tc, a.id as string);
    return { json: { id: r.id, acked_at: r.acked_at, acked_by: r.acked_by } };
  },
};

/** Bytes offset..offset+length of a buffer, cut back to a UTF-8 character boundary (the same rule as readTextSlice). */
export function textSlice(buf: Buffer, offset: number, length: number): { text: string; bytes: number } {
  const want = Math.max(0, Math.min(length, buf.length - offset));
  const part = buf.subarray(offset, offset + want);
  const end = offset + want < buf.length ? charBoundary(part, want) : want;
  return { text: part.subarray(0, end).toString("utf8"), bytes: end };
}

// Spec 4.5 order.
export const TOOLS: ToolDef[] = [
  whereIsUser, getContext, locationHistory, notifyUser, askUser, getAnswers, listUploads, getUpload, ackUpload, heartbeat, uplinkStatus,
  getAsksTool, answerAskTool, putContextPack, listDiagnostics, getDiagnostics, ackDiagnostics,
];

export function findTool(name: string): ToolDef | undefined {
  return TOOLS.find((t) => t.name === name);
}

/** Validate, check the scope, run. Throws ToolError. */
export async function callTool(t: ToolDef, rawArgs: unknown, tc: ToolContext): Promise<ToolOutput> {
  if (!tc.agent.scopes.includes(t.scope)) throw new ToolError("forbidden", `missing scope ${t.scope}`);
  const parsed = t.parse.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length ? issue.path.join(".") + ": " : "";
    throw new ToolError("invalid_argument", `${where}${issue?.message ?? "bad arguments"}`);
  }
  return t.run(parsed.data as Record<string, unknown>, tc);
}

export function fileSize(path: string): number {
  return statSync(path).size;
}

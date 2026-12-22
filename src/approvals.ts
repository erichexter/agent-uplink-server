// Approvals core (spec 5.3-5.5, 5.7, 5.9, 5.10). In S6a an approval is made only by the server itself (co-sign,
// 5.6) and by tests through `createApproval`; the agent tools come in S6b.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import { jcs } from "./jcs.ts";
import { keyFp, verifySig } from "./keys.ts";
import type { DeviceRow, Store } from "./store.ts";
import { newId } from "./util.ts";

export type Risk = "low" | "medium" | "high";
export const RISK_ORDER: Record<Risk, number> = { low: 0, medium: 1, high: 2 };
const RISKS = ["low", "medium", "high"] as const;
const LEVELS = ["passive", "active", "time-sensitive"] as const;
export const VIAS = ["notification", "app", "local_notification", "bridge"] as const;
export const APPROVAL_ID = /^ap_[0-9a-z]{20}$/;
export const ACTION_KEY = /^[a-z0-9_.:-]{1,64}$/;
export const CLOCK_SKEW_S = 600;
export const COSIGN_EXPIRES_S = 900;
export const COSIGN_ADD = "uplink.device.add";
export const COSIGN_REKEY = "uplink.device.rekey";
/** requested_by of server-made co-sign approvals (5.3). No agent may take this name (store.ts). */
export const SERVER_REQUESTER = "uplink";

export type ApprovalRow = {
  id: string; summary: string; details: string; risk_from_agent: Risk; risk: Risk; risk_rule: string | null;
  requested_by: string; action_key: string | null; action_sha256: string | null; idempotency_key: string | null;
  content_sha256: string; level: string; require_biometric: number; nonce: string;
  state: "pending" | "approved" | "denied" | "expired" | "cancelled";
  created_at: string; expires_at: string; closed_at: string | null;
  decision_device_id: string | null; decision_via: string | null; decision_key: string | null; decision_pub: string | null;
  decision_at_phone: number | null; decision_signed_string: string | null; decision_sig: string | null;
  cancelled_reason: string | null; push_result: string | null; push_delivered: number; push_failed: number;
};

export class ApprovalError extends Error {
  readonly code: "invalid_argument" | "rate_limited" | "conflict";
  constructor(code: ApprovalError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

// ---------- risk policy (5.5) and content hash (5.3) ----------

/** risk = max(agent risk, first matching rule, no_action_key_min_risk when action_key is absent). */
export function effectiveRisk(config: Config, fromAgent: Risk, actionKey: string | null): { risk: Risk; rule: string | null } {
  const a = config.file.approvals;
  let risk = fromAgent;
  let rule: string | null = null;
  const raise = (r: Risk, name: string) => {
    if (RISK_ORDER[r] > RISK_ORDER[risk]) {
      risk = r;
      rule = name;
    }
  };
  if (actionKey === null) raise(a.no_action_key_min_risk, "no_action_key");
  else {
    const p = a.policy.find((x) => actionKey.startsWith(x.action_key_prefix));
    if (p) raise(p.min_risk, p.action_key_prefix);
  }
  return { risk, rule };
}

/** hex SHA-256 of the RFC 8785 JSON of {action_key, action_sha256, details, risk, summary}, nulls included. */
export function contentSha256(c: { action_key: string | null; action_sha256: string | null; details: string; risk: Risk; summary: string }): string {
  const doc = { action_key: c.action_key, action_sha256: c.action_sha256, details: c.details, risk: c.risk, summary: c.summary };
  return createHash("sha256").update(jcs(doc), "utf8").digest("hex");
}

/** The signed string of a decision (5.7): UTF-8, LF separators, no trailing LF. */
export function signedString(id: string, nonce: string, decision: string, via: string, deviceId: string, at: number, content: string): string {
  return ["uplink-approval-v2", id, nonce, decision, via, deviceId, String(at), content].join("\n");
}

// ---------- reads ----------

export function getApproval(db: DatabaseSync, id: string): ApprovalRow | undefined {
  return db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | undefined;
}

/** Pending and not expired (3.5 hint, uplink_status). */
export function pendingApprovals(db: DatabaseSync, nowMs = Date.now()): number {
  const r = db.prepare("SELECT count(*) AS n FROM approvals WHERE state = 'pending' AND expires_at > ?").get(new Date(nowMs).toISOString()) as { n: number };
  return r.n;
}

/** ApprovalView (3.4 R8). The nonce only while pending. */
export function approvalView(db: DatabaseSync, r: ApprovalRow) {
  let decision = null;
  if ((r.state === "approved" || r.state === "denied") && r.decision_device_id) {
    const d = db.prepare("SELECT name FROM devices WHERE id = ?").get(r.decision_device_id) as { name: string } | undefined;
    decision = {
      result: r.state,
      at: r.decision_at_phone,
      via: r.decision_via,
      key: r.decision_key,
      device_id: r.decision_device_id,
      device_name: d?.name ?? null,
      signed_string: r.decision_signed_string,
      sig: r.decision_sig,
      device_key_fp: keyFp(r.decision_pub),
    };
  }
  return {
    id: r.id, summary: r.summary, details: r.details, risk: r.risk, risk_from_agent: r.risk_from_agent, risk_rule: r.risk_rule,
    requested_by: r.requested_by, action_key: r.action_key, action_sha256: r.action_sha256, content_sha256: r.content_sha256,
    state: r.state, created_at: r.created_at, expires_at: r.expires_at, closed_at: r.closed_at,
    require_biometric: r.require_biometric === 1, nonce: r.state === "pending" ? r.nonce : null, decision,
    cancelled_reason: r.cancelled_reason,
  };
}

// ---------- create (the S6a test helper and the co-sign request) ----------

export type ApprovalInput = {
  summary: string;
  details?: string;
  risk: Risk;
  action_key?: string;
  action_sha256?: string;
  idempotency_key?: string;
  expires_in_s?: number;
  level?: string;
  requested_by: string;
};

function check(input: ApprovalInput, config: Config): void {
  const bad = (m: string) => {
    throw new ApprovalError("invalid_argument", m);
  };
  const s = input.summary;
  if (typeof s !== "string" || s.length < 1 || s.length > 120 || /[\r\n]/.test(s)) bad("summary must be 1..120 characters, one line");
  if (input.details !== undefined && (typeof input.details !== "string" || input.details.length > 4000)) bad("details must be at most 4000 characters");
  if (!RISKS.includes(input.risk)) bad("risk must be low, medium or high");
  if (input.action_key !== undefined && !ACTION_KEY.test(input.action_key)) bad("bad action_key");
  if (input.action_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(input.action_sha256)) bad("bad action_sha256");
  if (input.idempotency_key !== undefined && (input.idempotency_key.length < 1 || input.idempotency_key.length > 64)) bad("bad idempotency_key");
  const e = input.expires_in_s;
  if (e !== undefined && (!Number.isInteger(e) || e < 60 || e > config.file.approvals.max_expires_s)) bad("bad expires_in_s");
  if (input.level !== undefined && !(LEVELS as readonly string[]).includes(input.level)) bad("bad level");
}

/** Create an approval inside the caller's transaction. Returns the row and whether an idempotent one was reused. */
export function createApprovalInTx(store: Store, config: Config, input: ApprovalInput, nowMs = Date.now()): { row: ApprovalRow; reused: boolean } {
  check(input, config);
  const db = store.db;
  const a = config.file.approvals;
  const now = new Date(nowMs).toISOString();
  expireInTx(store, nowMs);
  const actionKey = input.action_key ?? null;
  const actionSha = input.action_sha256 ?? null;
  const details = input.details ?? "";
  const { risk, rule } = effectiveRisk(config, input.risk, actionKey);
  const content = contentSha256({ action_key: actionKey, action_sha256: actionSha, details, risk, summary: input.summary });
  if (input.idempotency_key !== undefined) {
    const old = db
      .prepare("SELECT * FROM approvals WHERE requested_by = ? AND idempotency_key = ? AND state = 'pending'")
      .get(input.requested_by, input.idempotency_key) as ApprovalRow | undefined;
    if (old) {
      const same = old.summary === input.summary && old.details === details && old.risk_from_agent === input.risk &&
        old.action_key === actionKey && old.action_sha256 === actionSha;
      if (!same) throw new ApprovalError("conflict", "idempotency_key is in use by a different pending approval");
      store.audit({ event: "approval.reused", actor: `agent:${input.requested_by}`, approval_id: old.id, data: { idempotency_key: input.idempotency_key } }, undefined, nowMs);
      return { row: old, reused: true };
    }
  }
  if (input.requested_by !== SERVER_REQUESTER) {
    const n = (db.prepare("SELECT count(*) AS n FROM approvals WHERE requested_by = ? AND state = 'pending'").get(input.requested_by) as { n: number }).n;
    if (n >= a.max_pending_per_agent) throw new ApprovalError("rate_limited", `at most ${a.max_pending_per_agent} pending approvals per agent`);
  }
  const id = newId("ap");
  const expiresAt = new Date(nowMs + (input.expires_in_s ?? a.default_expires_s) * 1000).toISOString();
  const bio = RISK_ORDER[risk] >= RISK_ORDER[a.biometric_min_risk];
  const level = input.level ?? (risk === "high" ? "time-sensitive" : "active");
  db.prepare(
    "INSERT INTO approvals (id, summary, details, risk_from_agent, risk, risk_rule, requested_by, action_key, action_sha256, idempotency_key, " +
      "content_sha256, level, require_biometric, nonce, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
  ).run(id, input.summary, details, input.risk, risk, rule, input.requested_by, actionKey, actionSha, input.idempotency_key ?? null,
    content, level, bio ? 1 : 0, randomBytes(16).toString("base64url"), now, expiresAt);
  store.audit({
    event: "approval.requested",
    actor: input.requested_by === SERVER_REQUESTER ? "server" : `agent:${input.requested_by}`,
    approval_id: id,
    state_after: "pending",
    data: {
      summary: input.summary,
      details_sha256: createHash("sha256").update(details, "utf8").digest("hex"),
      risk, risk_from_agent: input.risk, risk_rule: rule, action_key: actionKey, action_sha256: actionSha,
      content_sha256: content, requested_by: input.requested_by, expires_at: expiresAt, require_biometric: bio,
    },
  }, undefined, nowMs);
  return { row: getApproval(db, id) as ApprovalRow, reused: false };
}

/** Create an approval in its own transaction (the S6a test helper; S6b's request_approval will call this). */
export function createApproval(store: Store, config: Config, input: ApprovalInput, nowMs = Date.now()): { row: ApprovalRow; reused: boolean } {
  return store.transaction(() => createApprovalInTx(store, config, input, nowMs));
}

// ---------- closing: expiry, cancel, and the co-sign effects ----------

/** What a final state of a co-sign approval does to the device it is about (5.6). Inside the caller's transaction. */
function cosignEffects(store: Store, r: ApprovalRow, state: ApprovalRow["state"], actor: string, nowMs: number): void {
  if (r.requested_by !== SERVER_REQUESTER) return;
  const db = store.db;
  const d = db.prepare("SELECT id, name, state, pending_bio_pub FROM devices WHERE cosign_approval_id = ?").get(r.id) as
    | { id: string; name: string; state: string; pending_bio_pub: string | null }
    | undefined;
  if (!d || d.state === "revoked") return;
  const at = new Date(nowMs).toISOString();
  if (r.action_key === COSIGN_ADD) {
    if (d.state !== "pending_cosign") return;
    if (state === "approved") {
      db.prepare("UPDATE devices SET state = 'active' WHERE id = ? AND state = 'pending_cosign'").run(d.id);
      store.audit(
        { event: "device.activated", actor, device_id: d.id, approval_id: r.id, state_before: "pending_cosign", state_after: "active", data: { name: d.name } },
        { event: "device.activated", text: `Device approved: ${d.name}` },
        nowMs,
      );
    } else {
      store.revokeDeviceInTx(d.id, actor, `co-sign ${state}`, nowMs);
    }
    return;
  }
  if (r.action_key === COSIGN_REKEY) {
    if (state === "approved" && d.pending_bio_pub) {
      db.prepare("UPDATE devices SET bio_pub = pending_bio_pub, pending_bio_pub = NULL, keys_at = ?, bio_cooldown_until = NULL, state = 'active' WHERE id = ?").run(at, d.id);
      store.audit(
        { event: "device.rekeyed", actor, device_id: d.id, approval_id: r.id, data: { name: d.name, bio_pub: d.pending_bio_pub, bio_key_fp: keyFp(d.pending_bio_pub), cosign_approval_id: r.id } },
        { event: "device.rekeyed", text: `Face ID key changed: ${d.name}` },
        nowMs,
      );
    } else {
      // Deny or expire: the re-key is dropped; the device keeps its old keys.
      db.prepare("UPDATE devices SET pending_bio_pub = NULL, state = 'active' WHERE id = ?").run(d.id);
    }
  }
}

/** Expire every pending approval whose expires_at has passed (5.4). Inside the caller's transaction. */
export function expireInTx(store: Store, nowMs = Date.now()): number {
  const db = store.db;
  const now = new Date(nowMs).toISOString();
  const due = db.prepare("SELECT * FROM approvals WHERE state = 'pending' AND expires_at <= ? ORDER BY expires_at").all(now) as ApprovalRow[];
  let n = 0;
  for (const r of due) {
    const u = db.prepare("UPDATE approvals SET state = 'expired', closed_at = ? WHERE id = ? AND state = 'pending' AND expires_at <= ?").run(now, r.id, now);
    if (Number(u.changes) !== 1) continue;
    store.audit({ event: "approval.expired", actor: "server", approval_id: r.id, state_before: "pending", state_after: "expired" }, undefined, nowMs);
    cosignEffects(store, r, "expired", "server", nowMs);
    n++;
  }
  return n;
}

/** The lazy expiry (5.4: on any read) and the sweeper's pass. Cheap when nothing is due. */
export function expireDue(store: Store, nowMs = Date.now()): number {
  const due = store.db.prepare("SELECT 1 FROM approvals WHERE state = 'pending' AND expires_at <= ? LIMIT 1").get(new Date(nowMs).toISOString());
  if (!due) return 0;
  return store.transaction(() => expireInTx(store, nowMs));
}

/** Agent cancel (5.4 arrow; the tool comes in S6b). Own approvals only. Returns the row after the attempt. */
export function cancelApproval(store: Store, id: string, agent: string, reason: string | null, nowMs = Date.now()): { ok: boolean; row: ApprovalRow | undefined } {
  return store.transaction(() => {
    expireInTx(store, nowMs);
    const r = getApproval(store.db, id);
    if (!r || r.requested_by !== agent) return { ok: false, row: r };
    const now = new Date(nowMs).toISOString();
    const u = store.db
      .prepare("UPDATE approvals SET state = 'cancelled', closed_at = ?, cancelled_reason = ? WHERE id = ? AND state = 'pending' AND expires_at > ?")
      .run(now, reason, id, now);
    if (Number(u.changes) !== 1) return { ok: false, row: getApproval(store.db, id) };
    store.audit({ event: "approval.cancelled", actor: `agent:${agent}`, approval_id: id, state_before: "pending", state_after: "cancelled", data: { reason } }, undefined, nowMs);
    cosignEffects(store, r, "cancelled", `agent:${agent}`, nowMs);
    return { ok: true, row: getApproval(store.db, id) };
  });
}

// ---------- R10 the decision route (5.7) ----------

export type Reply = { status: number; body: Record<string, unknown> };

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The checks of 5.7 in their order. Check 1 (token, active device) ran in the route guard. Every failure from
 * check 5 on writes approval.decision_rejected with the reason.
 */
export function decide(store: Store, device: DeviceRow, id: string, doc: unknown, nowMs = Date.now()): Reply {
  const db = store.db;
  // 2. The body.
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return { status: 400, body: { error: "bad json" } };
  const b = doc as Record<string, unknown>;
  for (const k of ["nonce", "content_sha256", "sig"]) {
    if (typeof b[k] !== "string" || (b[k] as string).length > 200) return { status: 400, body: { error: "bad json" } };
  }
  for (const k of ["decision", "via", "key"]) {
    if (typeof b[k] === "string" && (b[k] as string).length > 200) return { status: 400, body: { error: "bad json" } };
  }
  if (b.decision !== "approve" && b.decision !== "deny") return { status: 400, body: { error: "bad decision" } };
  if (typeof b.via !== "string" || !(VIAS as readonly string[]).includes(b.via)) return { status: 400, body: { error: "bad via" } };
  if (b.key !== "std" && b.key !== "bio") return { status: 400, body: { error: "bad key" } };
  if (typeof b.at !== "number" || !Number.isSafeInteger(b.at)) return { status: 400, body: { error: "bad json" } };
  const decision = b.decision;
  const via = b.via;
  const key = b.key;
  const at = b.at;
  const nonce = b.nonce as string;
  const content = b.content_sha256 as string;
  const sig = b.sig as string;
  // 3. Clock skew.
  if (Math.abs(at - Math.floor(nowMs / 1000)) > CLOCK_SKEW_S) return { status: 400, body: { error: "clock skew" } };
  // 4. The approval exists.
  if (!APPROVAL_ID.test(id) || !getApproval(db, id)) return { status: 404, body: { error: "unknown approval" } };

  const reject = (status: number, error: string, extra: Record<string, unknown> = {}): Reply => {
    store.transaction(() =>
      store.audit({ event: "approval.decision_rejected", actor: `device:${device.id}`, approval_id: id, device_id: device.id, data: { reason: error } }, undefined, nowMs),
    );
    return { status, body: { error, ...extra } };
  };
  const view = () => approvalView(db, getApproval(db, id) as ApprovalRow);
  const fresh = db.prepare("SELECT std_pub, bio_pub, bio_cooldown_until FROM devices WHERE id = ?").get(device.id) as
    { std_pub: string | null; bio_pub: string | null; bio_cooldown_until: string | null };
  // 5. Keys, and the bio cool-down.
  const pub = key === "bio" ? fresh.bio_pub : fresh.std_pub;
  if (!fresh.std_pub || !pub) return reject(403, "no approval key");
  if (key === "bio" && fresh.bio_cooldown_until !== null && Date.parse(fresh.bio_cooldown_until) > nowMs) return reject(403, "face id key cooling down");
  const row = getApproval(db, id) as ApprovalRow;
  // A co-sign approval can be decided only by a device other than the one it is about (5.7).
  if (row.requested_by === SERVER_REQUESTER) {
    const subject = db.prepare("SELECT id FROM devices WHERE cosign_approval_id = ?").get(id) as { id: string } | undefined;
    if (subject && subject.id === device.id) return reject(403, "co-sign needs another device");
  }
  // 6. Nonce. 7. Content. 8. Signature over the string built from the request's fields.
  if (!sameText(nonce, row.nonce)) return reject(403, "bad nonce");
  if (content !== row.content_sha256) return reject(409, "approval changed", { approval: view() });
  const signed = signedString(id, nonce, decision, via, device.id, at, content);
  if (!verifySig(pub, signed, sig)) return reject(403, "bad signature");

  const finalReply = (r: ApprovalRow): Reply => {
    const want = decision === "approve" ? "approved" : "denied";
    if (r.state === want && r.decision_device_id === device.id) return { status: 200, body: { ok: true, replay: true, approval: approvalView(db, r) } };
    const error = r.state === "expired" ? "expired" : r.state === "cancelled" ? "cancelled" : "already decided";
    return reject(409, error, { approval: approvalView(db, r) });
  };
  // 9. A final state (lazy expiry first, so an expired approval says so).
  expireDue(store, nowMs);
  const now9 = getApproval(db, id) as ApprovalRow;
  if (now9.state !== "pending") return finalReply(now9);
  // 10. Approve with require_biometric needs the bio key.
  if (decision === "approve" && now9.require_biometric === 1 && key !== "bio") return reject(403, "biometric key required");
  // 11. The CAS update. One write wins; the loser answers as in 9.
  const state = decision === "approve" ? "approved" : "denied";
  const won = store.transaction(() => {
    const now = new Date(nowMs).toISOString();
    const u = db
      .prepare(
        "UPDATE approvals SET state = ?, closed_at = ?, decision_device_id = ?, decision_via = ?, decision_key = ?, decision_pub = ?, " +
          "decision_at_phone = ?, decision_signed_string = ?, decision_sig = ? WHERE id = ? AND state = 'pending' AND expires_at > ?",
      )
      .run(state, now, device.id, via, key, pub, at, signed, sig, id, now);
    if (Number(u.changes) !== 1) return false;
    store.audit({
      event: "approval.decided", actor: `device:${device.id}`, approval_id: id, device_id: device.id, state_before: "pending", state_after: state,
      data: { decision, via, key, device_id: device.id, at_phone: at, signed_string: signed, sig },
    }, undefined, nowMs);
    cosignEffects(store, now9, state, `device:${device.id}`, nowMs);
    return true;
  });
  if (!won) {
    expireDue(store, nowMs);
    return finalReply(getApproval(db, id) as ApprovalRow);
  }
  return { status: 200, body: { ok: true, approval: view() } };
}

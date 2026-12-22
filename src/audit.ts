// The audit chain (spec 5.12). The `audit_events` table is the source of truth.
//   hash = hex SHA-256(prev_hash + "\n" + JCS(event without "hash")); the first prev_hash is 64 zeros.
// The event as served (R14) and as written to the file copy:
//   {"seq","ts","event","approval_id","device_id","actor","state_before","state_after","data","prev_hash","hash"}
// The file data/audit/audit-<YYYY-MM>.jsonl (mode 0600, folder 0700) is a copy: one JCS line per event, appended
// after commit. At start the writer appends every seq the files do not have yet.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { jcs } from "./jcs.ts";
import { bumpRev } from "./retention.ts";

export const ZERO_HASH = "0".repeat(64);
export const AUDIT_FILE_MODE = 0o600;
export const AUDIT_DIR_MODE = 0o700;

export type AuditInput = {
  event: string;
  actor: string;
  approval_id?: string | null;
  device_id?: string | null;
  state_before?: string | null;
  state_after?: string | null;
  data?: Record<string, unknown>;
  ts?: string;
};

export type AuditEvent = {
  seq: number;
  ts: string;
  event: string;
  approval_id: string | null;
  device_id: string | null;
  actor: string;
  state_before: string | null;
  state_after: string | null;
  data: Record<string, unknown>;
  prev_hash: string;
  hash: string;
};

type Row = Omit<AuditEvent, "data"> & { data_json: string };

export function eventHash(e: Omit<AuditEvent, "hash">): string {
  const { hash: _h, ...rest } = e as AuditEvent;
  return createHash("sha256").update(e.prev_hash + "\n" + jcs(rest), "utf8").digest("hex");
}

function toEvent(r: Row): AuditEvent {
  return {
    seq: r.seq, ts: r.ts, event: r.event, approval_id: r.approval_id, device_id: r.device_id, actor: r.actor,
    state_before: r.state_before, state_after: r.state_after, data: JSON.parse(r.data_json) as Record<string, unknown>,
    prev_hash: r.prev_hash, hash: r.hash,
  };
}

const COLS = "seq, ts, event, approval_id, device_id, actor, state_before, state_after, data_json, prev_hash, hash";

export function auditHead(db: DatabaseSync): { seq: number; hash: string } {
  const r = db.prepare("SELECT seq, hash FROM audit_events ORDER BY seq DESC LIMIT 1").get() as { seq: number; hash: string } | undefined;
  return r ? { seq: r.seq, hash: r.hash } : { seq: 0, hash: ZERO_HASH };
}

/**
 * Append one event. The caller holds a write transaction, so the head cannot move between the read and the
 * insert. rev goes up (3.5: any change to the audit chain).
 */
export function appendAudit(db: DatabaseSync, input: AuditInput, nowMs = Date.now()): AuditEvent {
  if (!db.isTransaction) throw new Error("appendAudit needs a transaction");
  const head = auditHead(db);
  const base = {
    seq: head.seq + 1,
    ts: input.ts ?? new Date(nowMs).toISOString(),
    event: input.event,
    approval_id: input.approval_id ?? null,
    device_id: input.device_id ?? null,
    actor: input.actor,
    state_before: input.state_before ?? null,
    state_after: input.state_after ?? null,
    data: input.data ?? {},
    prev_hash: head.hash,
  };
  const ev: AuditEvent = { ...base, hash: eventHash(base) };
  db.prepare(`INSERT INTO audit_events (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    ev.seq, ev.ts, ev.event, ev.approval_id, ev.device_id, ev.actor, ev.state_before, ev.state_after, jcs(ev.data), ev.prev_hash, ev.hash,
  );
  bumpRev(db);
  return ev;
}

export function auditEvents(db: DatabaseSync, afterSeq: number, limit: number): AuditEvent[] {
  return (db.prepare(`SELECT ${COLS} FROM audit_events WHERE seq > ? ORDER BY seq LIMIT ?`).all(afterSeq, limit) as Row[]).map(toEvent);
}

export function auditLine(e: AuditEvent): string {
  return jcs(e) + "\n";
}

// ---------- the file copy ----------

export function auditDir(dataDir: string): string {
  return join(dataDir, "audit");
}

export function auditFileName(ts: string): string {
  return `audit-${ts.slice(0, 7)}.jsonl`;
}

function auditFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
}

/** The seq of the last complete line of a file. A torn last line (a crash during an append) is cut off first. */
function lastSeqIn(path: string): number {
  const size = statSync(path).size;
  if (size === 0) return 0;
  const fd = openSync(path, "r+");
  try {
    const n = Math.min(size, 1 << 20);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    let end = n;
    if (buf[n - 1] !== 0x0a) {
      // The table still has the event; syncAuditFile appends it again after the cut.
      const cut = buf.lastIndexOf(0x0a);
      if (cut < 0 && n < size) throw new Error("an audit line is longer than 1 MiB");
      ftruncateSync(fd, size - n + cut + 1);
      if (cut < 0) return 0;
      end = cut + 1;
    }
    const body = buf.subarray(0, end - 1);
    const start = body.lastIndexOf(0x0a) + 1;
    if (start === 0 && n < size) throw new Error("an audit line is longer than 1 MiB");
    const seq = (JSON.parse(body.subarray(start).toString("utf8")) as { seq?: unknown }).seq;
    return typeof seq === "number" ? seq : 0;
  } finally {
    closeSync(fd);
  }
}

/** The highest seq in the files (0 when none). */
export function fileHeadSeq(dataDir: string): number {
  const dir = auditDir(dataDir);
  let best = 0;
  for (const f of auditFiles(dir)) best = Math.max(best, lastSeqIn(join(dir, f)));
  return best;
}

/**
 * Append every event after the files' highest seq, each to the file of its month. Runs inside a write
 * transaction, so two processes (the server and a CLI command) never append at the same time.
 * Returns how many lines were written.
 */
export function syncAuditFile(db: DatabaseSync, dataDir: string): number {
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN IMMEDIATE");
  try {
    const dir = auditDir(dataDir);
    if (!existsSync(dir)) mkdirSync(dir, { mode: AUDIT_DIR_MODE, recursive: true });
    chmodSync(dir, AUDIT_DIR_MODE);
    let after = fileHeadSeq(dataDir);
    let written = 0;
    for (;;) {
      const batch = auditEvents(db, after, 500);
      if (batch.length === 0) break;
      const byFile = new Map<string, string[]>();
      for (const e of batch) {
        const f = auditFileName(e.ts);
        byFile.set(f, [...(byFile.get(f) ?? []), auditLine(e)]);
      }
      for (const [f, lines] of byFile) {
        const path = join(dir, f);
        const fd = openSync(path, "a", AUDIT_FILE_MODE);
        try {
          writeSync(fd, lines.join(""));
        } finally {
          closeSync(fd);
        }
        chmodSync(path, AUDIT_FILE_MODE);
      }
      written += batch.length;
      after = (batch.at(-1) as AuditEvent).seq;
    }
    if (own) db.exec("COMMIT");
    return written;
  } catch (err) {
    if (own && db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

// ---------- audit verify ----------

export type VerifyResult = { ok: true; head: number } | { ok: false; seq: number; reason: string };

/**
 * Spec 2.9 / 5.12: the table chain (every seq from 1 with no gap, each prev_hash and hash), then that the files
 * equal the table, then that no phone checkpoint is above the head or off the chain. The first problem wins.
 * The reason names a seq and a kind of problem only, never event data.
 */
export function verifyAudit(db: DatabaseSync, dataDir: string): VerifyResult {
  const rows = db.prepare(`SELECT ${COLS} FROM audit_events ORDER BY seq`).iterate() as Iterable<Row>;
  let expect = 1;
  let prev = ZERO_HASH;
  const table = new Map<number, string>();
  for (const r of rows) {
    if (r.seq !== expect) return { ok: false, seq: expect, reason: "missing seq in the table" };
    let e: AuditEvent;
    try {
      e = toEvent(r);
    } catch {
      return { ok: false, seq: r.seq, reason: "unreadable row" };
    }
    if (e.prev_hash !== prev) return { ok: false, seq: r.seq, reason: "prev_hash does not match" };
    if (eventHash(e) !== e.hash) return { ok: false, seq: r.seq, reason: "hash does not match" };
    table.set(e.seq, auditLine(e));
    prev = e.hash;
    expect++;
  }
  const head = expect - 1;

  // The files: every line in order, seq 1..head, each equal to the table's line.
  const dir = auditDir(dataDir);
  let next = 1;
  for (const f of auditFiles(dir)) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const line of text.split("\n")) {
      if (line.length === 0) continue;
      let seq: unknown;
      try {
        seq = (JSON.parse(line) as { seq?: unknown }).seq;
      } catch {
        return { ok: false, seq: next, reason: "unreadable line in the file" };
      }
      if (typeof seq !== "number" || seq !== next) return { ok: false, seq: next, reason: "missing seq in the file" };
      const want = table.get(seq);
      if (want === undefined) return { ok: false, seq, reason: "the file has an event the table does not" };
      if (want !== line + "\n") return { ok: false, seq, reason: "the file does not match the table" };
      next++;
    }
  }
  if (next <= head) return { ok: false, seq: next, reason: "missing seq in the file" };

  // Checkpoints (phone-signed heads): each must be on the chain, so the head is never below one.
  const cps = db.prepare("SELECT seq, hash FROM checkpoints ORDER BY seq DESC").all() as { seq: number; hash: string }[];
  for (const c of cps) {
    if (c.seq > head) return { ok: false, seq: c.seq, reason: "a phone checkpoint is above the head" };
    const line = table.get(c.seq);
    if (!line || (JSON.parse(line) as { hash: string }).hash !== c.hash) return { ok: false, seq: c.seq, reason: "a phone checkpoint is not on the chain" };
  }
  return { ok: true, head };
}

/** True when the file and folder modes are private (used by tests and doctor-style checks). */
export function auditFileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

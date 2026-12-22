// Retention job (spec 2.4 `retention`, 3.8 "Retention job hourly"). Keep the least data each
// feature needs. Each rule is one function so a test can plant a defect in it. Approvals and the audit log are
// never deleted (spec 2.4). The README privacy section lists every rule.
import { rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import { pruneOutbox } from "./outbox.ts";
import type { Logger } from "./util.ts";

const DAY_MS = 86_400_000;
export const HEALTH_CLEAR_AFTER_MS = 24 * 3_600_000;

export function cutoff(nowMs: number, days: number): string {
  return new Date(nowMs - days * DAY_MS).toISOString();
}

/** Location rows older than location_days. */
export function pruneLocations(db: DatabaseSync, days: number, nowMs: number): number {
  return Number(db.prepare("DELETE FROM locations WHERE received_at < ?").run(cutoff(nowMs, days)).changes);
}

/** Visit rows whose last_seen is older than location_days. */
export function pruneVisits(db: DatabaseSync, days: number, nowMs: number): number {
  return Number(db.prepare("DELETE FROM visits WHERE last_seen < ?").run(cutoff(nowMs, days)).changes);
}

/** The health member's fields are cleared once older than 24 h. The row stays. */
export function clearOldHealth(db: DatabaseSync, nowMs: number): number {
  const before = new Date(nowMs - HEALTH_CLEAR_AFTER_MS).toISOString();
  return Number(
    db.prepare("UPDATE context_members SET value_json = '{}' WHERE name = 'health' AND received_at < ? AND value_json != '{}'").run(before).changes,
  );
}

/** A context member with no update for location_days is deleted. */
export function pruneContextMembers(db: DatabaseSync, days: number, nowMs: number): number {
  return Number(db.prepare("DELETE FROM context_members WHERE received_at < ?").run(cutoff(nowMs, days)).changes);
}

/** Uploads older than uploads_days: the file and the row, acked or not. Logs name and age only. */
export function pruneUploads(db: DatabaseSync, dataDir: string, days: number, nowMs: number, log: Logger): number {
  const rows = db.prepare("SELECT id, name, stored_path, received_at FROM uploads WHERE received_at < ?").all(cutoff(nowMs, days)) as {
    id: string; name: string; stored_path: string; received_at: string;
  }[];
  const del = db.prepare("DELETE FROM uploads WHERE id = ?");
  for (const r of rows) {
    const full = join(dataDir, r.stored_path);
    // Never delete outside the uploads folder, whatever the row says.
    const rel = relative(join(dataDir, "uploads"), full);
    if (!rel.startsWith("..") && !isAbsolute(rel)) rmSync(full, { force: true });
    del.run(r.id);
    const ageDays = Math.floor((nowMs - Date.parse(r.received_at)) / DAY_MS);
    log("retention", `upload deleted name=${JSON.stringify(r.name.slice(0, 80))} age_days=${ageDays}`);
  }
  return rows.length;
}

/** Alerts older than alerts_days, with their answers. */
export function pruneAlerts(db: DatabaseSync, days: number, nowMs: number): number {
  const c = cutoff(nowMs, days);
  db.prepare("DELETE FROM answers WHERE alert_id IN (SELECT id FROM alerts WHERE sent_at < ?)").run(c);
  return Number(db.prepare("DELETE FROM alerts WHERE sent_at < ?").run(c).changes);
}

export function bumpRev(db: DatabaseSync): void {
  db.prepare("UPDATE meta SET rev = rev + 1 WHERE id = 1").run();
}

export type RetentionResult = {
  locations: number; visits: number; health: number; context: number; uploads: number; alerts: number; outbox: number; push_log: number;
  asks: number;
  diagnostics: number;
};

/** Diagnostics logs older than diagnostics.keep_days, acked or not. Their own rule, not uploads_days. */
export function pruneDiagnostics(db: DatabaseSync, days: number, nowMs: number): number {
  return Number(db.prepare("DELETE FROM diagnostics WHERE received_at < ?").run(cutoff(nowMs, days)).changes);
}

/** Answered, cancelled and expired asks older than asks.keep_days (3.12). An open ask stays. */
export function pruneAsks(db: DatabaseSync, days: number, nowMs: number): number {
  return Number(db.prepare("DELETE FROM asks WHERE state != 'open' AND changed_at < ?").run(cutoff(nowMs, days)).changes);
}

/** The push log only feeds the budget windows (24 h at most): rows older than 2 days go. */
export function prunePushLog(db: DatabaseSync, nowMs: number): number {
  return Number(db.prepare("DELETE FROM push_log WHERE at < ?").run(new Date(nowMs - 2 * 86_400_000).toISOString()).changes);
}

/** One pass. rev goes up when anything a client can see was deleted (alerts and their answers). */
export function runRetention(db: DatabaseSync, config: Config, log: Logger, nowMs = Date.now()): RetentionResult {
  const r = config.file.retention;
  db.exec("BEGIN IMMEDIATE");
  try {
    const out: RetentionResult = {
      locations: pruneLocations(db, r.location_days, nowMs),
      visits: pruneVisits(db, r.location_days, nowMs),
      health: clearOldHealth(db, nowMs),
      context: pruneContextMembers(db, r.location_days, nowMs),
      uploads: pruneUploads(db, config.env.dataDir, r.uploads_days, nowMs, log),
      alerts: pruneAlerts(db, r.alerts_days, nowMs),
      outbox: pruneOutbox(db, nowMs),
      push_log: prunePushLog(db, nowMs),
      asks: pruneAsks(db, config.file.asks.keep_days, nowMs),
      diagnostics: pruneDiagnostics(db, config.file.diagnostics.keep_days, nowMs),
    };
    if (out.alerts > 0) bumpRev(db);
    db.exec("COMMIT");
    const total = Object.values(out).reduce((a, b) => a + b, 0);
    if (total > 0) log("retention", Object.entries(out).map(([k, v]) => `${k}=${v}`).join(" "));
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

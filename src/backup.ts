import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dbPath, readMigrations } from "./db.ts";

// Spec 2.9: `backup` = VACUUM INTO /data/backups/uplink-<UTC date>.db, keep 7.
// `restore <file>` (server stopped) replaces the DB.

export const KEEP_BACKUPS = 7;
const BACKUP_RE = /^uplink-\d{4}-\d{2}-\d{2}\.db$/;

export function backupDir(dataDir: string): string {
  return join(dataDir, "backups");
}

export function runBackup(db: DatabaseSync, dataDir: string, now: Date = new Date()): { path: string; removed: string[] } {
  const dir = backupDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `uplink-${now.toISOString().slice(0, 10)}.db`;
  const final = join(dir, name);
  const tmp = join(dir, `.${name}.tmp-${process.pid}`);
  rmSync(tmp, { force: true });
  db.prepare("VACUUM INTO ?").run(tmp);
  chmodSync(tmp, 0o600);
  renameSync(tmp, final);
  const all = readdirSync(dir).filter((f) => BACKUP_RE.test(f)).sort();
  const removed = all.slice(0, Math.max(0, all.length - KEEP_BACKUPS));
  for (const f of removed) rmSync(join(dir, f));
  return { path: final, removed };
}

// The running server touches this file every 10 s. `restore` refuses while it is fresh.
export const LEASE_FILE = "server.lease";
export const LEASE_FRESH_MS = 30_000;

export function touchLease(dataDir: string): void {
  const p = join(dataDir, LEASE_FILE);
  const now = new Date();
  try {
    utimesSync(p, now, now);
  } catch {
    writeFileSync(p, `${process.pid}\n`, { mode: 0o600 });
  }
}

export function clearLease(dataDir: string): void {
  rmSync(join(dataDir, LEASE_FILE), { force: true });
}

export function serverLooksRunning(dataDir: string, now: number = Date.now()): boolean {
  try {
    return now - statSync(join(dataDir, LEASE_FILE)).mtimeMs < LEASE_FRESH_MS;
  } catch {
    return false;
  }
}

export class RestoreError extends Error {}

export const RESTORE_HOWTO =
  "Restore with: docker compose stop uplink && docker compose run --rm uplink restore /data/backups/uplink-<date>.db " +
  "&& docker compose up -d (or ./install.sh restore <file>)";

export function runRestore(dataDir: string, file: string): { schema: number } {
  if (serverLooksRunning(dataDir)) throw new RestoreError(`the server is running. ${RESTORE_HOWTO}`);
  if (!existsSync(file)) throw new RestoreError(`no file ${file}`);
  let schema: number;
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    const ok = check.prepare("PRAGMA integrity_check").get() as { integrity_check: string } | undefined;
    if (!ok || ok.integrity_check !== "ok") throw new RestoreError(`${file} fails PRAGMA integrity_check`);
    const meta = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    if (!meta) throw new RestoreError(`${file} is not an Uplink Server database`);
    schema = (check.prepare("SELECT schema_version FROM meta WHERE id = 1").get() as { schema_version: number }).schema_version;
  } finally {
    check.close();
  }
  const latest = readMigrations().length;
  if (schema > latest) throw new RestoreError(`${file} has schema ${schema}, newer than this server (${latest})`);
  const target = dbPath(dataDir);
  const tmp = `${target}.restore-tmp`;
  rmSync(tmp, { force: true });
  copyFileSync(file, tmp);
  chmodSync(tmp, 0o600);
  // A stale WAL must never be replayed into the restored file.
  rmSync(`${target}-wal`, { force: true });
  rmSync(`${target}-shm`, { force: true });
  renameSync(tmp, target);
  return { schema };
}

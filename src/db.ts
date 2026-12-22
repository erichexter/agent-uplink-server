import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Spec 1.3: SQLite through node:sqlite, WAL, busy_timeout=5000.
// Spec 3.8: migrations are numbered SQL files, one transaction each.

export const MIGRATIONS_DIR = new URL("./migrations/", import.meta.url).pathname;

export type Migration = { version: number; name: string; sql: string };

export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const out: Migration[] = [];
  for (const f of files) {
    const m = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(f);
    if (!m || !m[1]) throw new Error(`bad migration file name: ${f}`);
    const version = Number(m[1]);
    if (version !== out.length + 1) throw new Error(`migration ${f} is out of sequence (expected ${out.length + 1})`);
    out.push({ version, name: f, sql: readFileSync(join(dir, f), "utf8") });
  }
  return out;
}

export function schemaVersion(db: DatabaseSync): number {
  const t = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!t) return 0;
  const row = db.prepare("SELECT schema_version FROM meta WHERE id = 1").get() as { schema_version: number } | undefined;
  return row ? row.schema_version : 0;
}

/** Apply each pending migration in its own transaction. Returns the versions applied. */
export function migrate(db: DatabaseSync, migrations: Migration[] = readMigrations()): number[] {
  const current = schemaVersion(db);
  const latest = migrations.length;
  if (current > latest) throw new Error(`database schema ${current} is newer than this server (${latest})`);
  const applied: number[] = [];
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      db.prepare("UPDATE meta SET schema_version = ? WHERE id = 1").run(m.version);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${m.name} failed: ${(err as Error).message}`);
    }
    applied.push(m.version);
  }
  return applied;
}

/** Open (or create) the store. The file is mode 0600. */
export function openDb(path: string, migrations?: Migration[]): DatabaseSync {
  const fresh = !existsSync(path);
  const db = new DatabaseSync(path);
  if (fresh) chmodSync(path, 0o600);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, migrations);
  return db;
}

export function dbPath(dataDir: string): string {
  return join(dataDir, "uplink.db");
}

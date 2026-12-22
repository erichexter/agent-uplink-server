import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { dbPath, migrate, openDb, readMigrations, schemaVersion } from "../src/db.ts";
import { Store } from "../src/store.ts";
import { runBackup } from "../src/backup.ts";
import { DEFAULT_AGENT_SCOPES, hashToken, looksLikeToken, TOKEN_BYTES } from "../src/tokens.ts";
import { tempDir } from "./helpers.ts";

// Spec 3.8 (S1 tables), 1.3 (WAL, busy_timeout), 2.5 (tokens stored as SHA-256 only).

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

test("migrations make meta, tokens (with scopes), devices, agents with the spec columns", (t) => {
  const db = openDb(join(tempDir(t), "uplink.db"));
  t.after(() => db.close());
  const expected: Record<string, string[]> = {
    meta: ["schema_version", "rev", "home_lat", "home_lon"],
    tokens: ["id", "kind", "name", "sha256", "scopes", "device_id", "created_at", "revoked_at"],
    devices: ["id", "name", "tid", "state", "created_at", "last_seen_at", "std_pub", "bio_pub", "keys_at", "bio_cooldown_until", "cosign_approval_id"],
    agents: ["name", "monitored", "offline_after_min", "state", "last_heartbeat_at", "last_activity_at", "offline_since", "last_offline_push_at", "snooze_until"],
  };
  for (const [table, cols] of Object.entries(expected)) {
    const have = columns(db, table);
    for (const c of cols) assert.ok(have.includes(c), `${table}.${c} missing`);
  }
  assert.equal(schemaVersion(db), readMigrations().length);
});

test("store pragmas: WAL and busy_timeout 5000; the file is mode 0600", (t) => {
  const path = join(tempDir(t), "uplink.db");
  const db = openDb(path);
  t.after(() => db.close());
  assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
  assert.equal((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout, 5000);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("migrations run once; a second open applies nothing", (t) => {
  const path = join(tempDir(t), "uplink.db");
  openDb(path).close();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  assert.deepEqual(migrate(db), []);
});

test("a failing migration rolls back as one transaction", (t) => {
  const db = new DatabaseSync(join(tempDir(t), "uplink.db"));
  t.after(() => db.close());
  const good = readMigrations();
  const bad = { version: good.length + 1, name: "999_bad.sql", sql: "CREATE TABLE half_done (x INTEGER);\nTHIS IS NOT SQL;" };
  assert.throws(() => migrate(db, [...good, bad]), /migration 999_bad.sql failed/);
  assert.equal(schemaVersion(db), good.length, "earlier migrations stay applied");
  const half = db.prepare("SELECT name FROM sqlite_master WHERE name = 'half_done'").get();
  assert.equal(half, undefined, "the failed migration left nothing behind");
});

test("a database newer than the code is refused", (t) => {
  const path = join(tempDir(t), "uplink.db");
  openDb(path).close();
  const db = new DatabaseSync(path);
  db.prepare("UPDATE meta SET schema_version = 999").run();
  db.close();
  assert.throws(() => openDb(path), /newer than this server/);
});

test("tokens: 32 random bytes base64url with prefix; the store keeps only the SHA-256", (t) => {
  const dir = tempDir(t);
  const db = openDb(dbPath(dir));
  const store = new Store(db);
  const agentToken = store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const { token: deviceToken } = store.addDevice("Test iPhone", "au");
  assert.ok(looksLikeToken("agent", agentToken), agentToken.slice(0, 4));
  assert.ok(looksLikeToken("device", deviceToken), deviceToken.slice(0, 4));
  assert.ok(TOKEN_BYTES >= 32, `TOKEN_BYTES is ${TOKEN_BYTES}`);
  assert.equal(Buffer.from(agentToken.slice(4), "base64url").length, TOKEN_BYTES);
  assert.equal(Buffer.from(deviceToken.slice(4), "base64url").length, TOKEN_BYTES);

  const rows = db.prepare("SELECT kind, sha256 FROM tokens ORDER BY id").all() as { kind: string; sha256: string }[];
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.sha256, hashToken(agentToken));
  assert.equal(rows[1]?.sha256, hashToken(deviceToken));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  // No copy of either token anywhere in the database file.
  const raw = readFileSync(dbPath(dir)).toString("latin1");
  assert.ok(raw.length > 0, "read the database file");
  assert.ok(!raw.includes(agentToken.slice(4)), "agent token found in the database file");
  assert.ok(!raw.includes(deviceToken.slice(4)), "device token found in the database file");
});

test("agent scopes are stored per token; default is every scope except approvals.read_all", (t) => {
  const db = openDb(join(tempDir(t), "uplink.db"));
  t.after(() => db.close());
  const store = new Store(db);
  const token = store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  const found = store.findAgentToken(token);
  assert.deepEqual(found?.scopes, ["location", "context", "uploads", "notify", "ask", "approvals.request", "heartbeat", "status", "inbox", "pack"]);
  assert.equal(store.findAgentToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")), null, "a changed token is not found");
});

test("agent names: pattern and the reserved name uplink", (t) => {
  const db = openDb(join(tempDir(t), "uplink.db"));
  t.after(() => db.close());
  const store = new Store(db);
  assert.throws(() => store.addAgent("uplink", DEFAULT_AGENT_SCOPES, false, 90), /reserved/);
  assert.throws(() => store.addAgent("Bad Name", DEFAULT_AGENT_SCOPES, false, 90), /must match/);
  store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90);
  assert.throws(() => store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90), /exists/);
});

// These run in the test process, whose umask is not 077 (the CLI and server set 077 in main.ts).
// So each mode below comes from the code, not from the umask.

test("store file, WAL and SHM are mode 0600", (t) => {
  const path = join(tempDir(t), "uplink.db");
  const db = openDb(path);
  t.after(() => db.close());
  db.exec("CREATE TABLE probe (x INTEGER); INSERT INTO probe VALUES (1)");
  let checked = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    assert.equal((statSync(path + suffix).mode & 0o777).toString(8), "600", `uplink.db${suffix}`);
    checked++;
  }
  assert.equal(checked, 3);
});

test("backups are mode 0600 in a 0700 folder", (t) => {
  const dir = tempDir(t);
  const db = openDb(dbPath(dir));
  t.after(() => db.close());
  const r = runBackup(db, dir);
  assert.equal((statSync(r.path).mode & 0o777).toString(8), "600", r.path);
  assert.equal((statSync(join(dir, "backups")).mode & 0o777).toString(8), "700");
});

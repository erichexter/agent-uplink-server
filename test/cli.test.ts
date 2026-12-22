import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LEASE_FILE } from "../src/backup.ts";
import { dbPath, openDb } from "../src/db.ts";
import { Store } from "../src/store.ts";
import { hashToken } from "../src/tokens.ts";
import { cli, tempDir, testEnv, tokenFrom } from "./helpers.ts";

// Spec 2.9, the S1 commands, through the real CLI process.

function setup(t: Parameters<typeof tempDir>[0]) {
  const dir = tempDir(t);
  const env = testEnv(dir);
  return { dir, env, run: (...args: string[]) => cli(args, env) };
}

function tokenRows(dir: string, name: string) {
  const db = new DatabaseSync(dbPath(dir));
  try {
    return db.prepare("SELECT sha256, scopes, revoked_at FROM tokens WHERE name = ? ORDER BY id").all(name) as {
      sha256: string;
      scopes: string;
      revoked_at: string | null;
    }[];
  } finally {
    db.close();
  }
}

test("agent add: prints the token once, stores only its hash, default scopes", (t) => {
  const { dir, run } = setup(t);
  const r = run("agent", "add", "bot");
  assert.equal(r.code, 0, r.stderr);
  const token = tokenFrom(r.stdout);
  assert.equal(r.stdout.split(token).length - 1, 1, "token printed exactly once");
  assert.match(r.stdout, /^agent bot: scopes location,context,uploads,notify,ask,approvals.request,heartbeat,status,inbox,pack$/m);
  const rows = tokenRows(dir, "bot");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.sha256, hashToken(token));
  assert.ok(!JSON.stringify(rows).includes(token));
  // list never shows a token
  const list = run("agent", "list");
  assert.equal(list.code, 0);
  assert.doesNotMatch(list.stdout, /upa_/);
  assert.match(list.stdout, /^bot\tscopes=location,.*\tmonitored=false\toffline_after_min=90\t/m);
});

test("agent add with --scopes, --monitor, --offline-after; bad values refused", (t) => {
  const { run } = setup(t);
  const r = run("agent", "add", "adapter", "--scopes", "context,location", "--monitor", "--offline-after", "15");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^agent adapter: scopes location,context$/m, "spec order");
  assert.match(run("agent", "list").stdout, /^adapter\tscopes=location,context\tmonitored=true\toffline_after_min=15\t/m);
  const bad: [string[], RegExp][] = [
    [["agent", "add", "x", "--scopes", "location,admin"], /^uplink: unknown scope admin/m],
    [["agent", "add", "x", "--scopes", ""], /at least one scope/],
    [["agent", "add", "x", "--offline-after", "0"], /1\.\.1440/],
    [["agent", "add", "x", "--scope", "location"], /unknown option --scope/],
    [["agent", "add", "adapter"], /exists/],
    [["agent", "add", "uplink"], /reserved/],
  ];
  for (const [args, re] of bad) {
    const b = run(...args);
    assert.notEqual(b.code, 0, args.join(" "));
    assert.match(b.stderr, re, args.join(" "));
    assert.doesNotMatch(b.stderr, /\n\s+at /, `${args.join(" ")}: no stack trace`);
    assert.doesNotMatch(b.stdout, /upa_/, "no token printed on failure");
  }
});

test("agent set changes scopes, monitor and offline-after", (t) => {
  const { dir, run } = setup(t);
  run("agent", "add", "bot");
  assert.equal(run("agent", "set", "bot", "--scopes", "heartbeat", "--monitor", "--offline-after", "60").code, 0);
  assert.match(run("agent", "list").stdout, /^bot\tscopes=heartbeat\tmonitored=true\toffline_after_min=60\t/m);
  assert.equal(JSON.parse(tokenRows(dir, "bot")[0]?.scopes ?? "null")[0], "heartbeat");
  assert.equal(run("agent", "set", "bot", "--no-monitor").code, 0);
  assert.match(run("agent", "list").stdout, /monitored=false/);
  assert.equal(run("agent", "set", "nobody", "--monitor").code, 1);
  assert.equal(run("agent", "set", "bot").code, 2, "no change given");
});

test("agent rotate: new token, the old one stops at once, scopes carry over", (t) => {
  const { dir, run } = setup(t);
  const old = tokenFrom(run("agent", "add", "bot", "--scopes", "status").stdout);
  const r = run("agent", "rotate", "bot");
  assert.equal(r.code, 0, r.stderr);
  const fresh = tokenFrom(r.stdout);
  assert.notEqual(fresh, old);
  const store = new Store(openDb(dbPath(dir)));
  t.after(() => store.db.close());
  assert.equal(store.findAgentToken(old), null);
  assert.deepEqual(store.findAgentToken(fresh)?.scopes, ["status"]);
});

test("agent revoke: the token stops working", (t) => {
  const { dir, run } = setup(t);
  const token = tokenFrom(run("agent", "add", "bot").stdout);
  const r = run("agent", "revoke", "bot");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /1 token\(s\) revoked/);
  const store = new Store(openDb(dbPath(dir)));
  t.after(() => store.db.close());
  assert.equal(store.findAgentToken(token), null);
  assert.match(run("agent", "list").stdout, /scopes=\(revoked\)/);
});

test("device list and device revoke: token and keys are removed", (t) => {
  const { dir, run } = setup(t);
  let store = new Store(openDb(dbPath(dir)));
  const { id, token } = store.addDevice("Test iPhone", "au");
  store.db.prepare("UPDATE devices SET std_pub = 'AAAA', bio_pub = 'BBBB', keys_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  store.db.close();
  const list = run("device", "list");
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`^${id}\\tname=Test iPhone\\ttid=au\\tstate=active\\tapproval_keys=true\\t`, "m"));
  assert.doesNotMatch(list.stdout, /upd_/);
  const r = run("device", "revoke", id);
  assert.equal(r.code, 0, r.stderr);
  store = new Store(openDb(dbPath(dir)));
  t.after(() => store.db.close());
  assert.equal(store.findDeviceToken(token), null);
  const row = store.db.prepare("SELECT state, std_pub, bio_pub, keys_at FROM devices WHERE id = ?").get(id);
  assert.deepEqual({ ...row }, { state: "revoked", std_pub: null, bio_pub: null, keys_at: null });
  assert.equal(run("device", "revoke", "dev_nosuchdevice0000000").code, 1);
});

test("backup: VACUUM INTO data/backups/uplink-<UTC date>.db, mode 0600, keep 7", (t) => {
  const { dir, run } = setup(t);
  run("agent", "add", "bot");
  const backups = join(dir, "backups");
  // Eight old backups already there: after one more, only the newest 7 stay.
  run("backup"); // makes the folder
  for (let d = 1; d <= 8; d++) writeFileSync(join(backups, `uplink-2020-01-0${d}.db`), "old");
  const r = run("backup");
  assert.equal(r.code, 0, r.stderr);
  const today = new Date().toISOString().slice(0, 10);
  const path = join(backups, `uplink-${today}.db`);
  assert.match(r.stdout, new RegExp(`^backup ${path}$`, "m"));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const left = readdirSync(backups).sort();
  assert.equal(left.length, 7, left.join(","));
  assert.ok(left.includes(`uplink-${today}.db`));
  assert.ok(!left.includes("uplink-2020-01-01.db") && !left.includes("uplink-2020-01-02.db"), "oldest removed");
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  assert.equal((db.prepare("SELECT count(*) AS n FROM agents").get() as { n: number }).n, 1, "backup holds the data");
});

test("restore: replaces the DB with a backup; refused while the server runs or for a bad file", (t) => {
  const { dir, run } = setup(t);
  const keep = tokenFrom(run("agent", "add", "keep").stdout);
  const backup = run("backup").stdout.match(/^backup (.+)$/m)?.[1];
  assert.ok(backup && existsSync(backup));
  run("agent", "add", "later");

  // A fresh server lease blocks restore.
  writeFileSync(join(dir, LEASE_FILE), "1\n");
  const blocked = run("restore", backup);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /the server is running/);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, LEASE_FILE), old, old);

  const junk = join(dir, "junk.db");
  writeFileSync(junk, "not a database");
  assert.equal(run("restore", junk).code, 1);

  const r = run("restore", backup);
  assert.equal(r.code, 0, r.stderr);
  const list = run("agent", "list").stdout;
  assert.match(list, /^keep\t/m);
  assert.doesNotMatch(list, /^later\t/m, "the agent added after the backup is gone");
  assert.equal(statSync(dbPath(dir)).mode & 0o777, 0o600);
  const store = new Store(openDb(dbPath(dir)));
  t.after(() => store.db.close());
  assert.equal(store.findAgentToken(keep)?.name, "keep");
});

test("unknown command and abbreviated options are refused", (t) => {
  const { run } = setup(t);
  assert.equal(run("approve", "everything").code, 2, "unknown command");
  assert.equal(run("agent", "add", "bot", "--mon").code, 2);
});

test("bad scopes exit 2 with usage; a revoked agent cannot be rotated back or changed", (t) => {
  const { run } = setup(t);
  const b = run("agent", "set", "x", "--scopes", "nope");
  assert.equal(b.code, 2);
  assert.doesNotMatch(b.stderr, /\n\s+at /);
  run("agent", "add", "bot", "--scopes", "status");
  run("agent", "revoke", "bot");
  const rot = run("agent", "rotate", "bot");
  assert.equal(rot.code, 1);
  assert.match(rot.stderr, /^uplink: agent bot is revoked; rotate needs an active token/m);
  assert.doesNotMatch(rot.stdout, /upa_/, "no new token");
  const set = run("agent", "set", "bot", "--scopes", "location");
  assert.equal(set.code, 1);
  assert.match(set.stderr, /^uplink: agent bot is revoked; nothing was changed$/m);
  assert.doesNotMatch(set.stdout, /changed/);
  assert.match(run("agent", "list").stdout, /^bot\tscopes=\(revoked\)/m);
});

test("restore prints how to run it, on success and on refusal", (t) => {
  const { dir, run } = setup(t);
  const backup = run("backup").stdout.match(/^backup (.+)$/m)?.[1] as string;
  writeFileSync(join(dir, LEASE_FILE), "1\n");
  const howto = /docker compose stop uplink && docker compose run --rm uplink restore \/data\/backups\/uplink-<date>\.db && docker compose up -d/;
  const refused = run("restore", backup);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, howto);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, LEASE_FILE), old, old);
  const ok = run("restore", backup);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, howto);
});

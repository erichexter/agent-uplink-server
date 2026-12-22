import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { auditDir, auditEvents, verifyAudit, ZERO_HASH } from "../src/audit.ts";
import { checkpointSignedString } from "../src/approval-routes.ts";
import { dbPath, openDb } from "../src/db.ts";
import { jcs } from "../src/jcs.ts";
import { Store } from "../src/store.ts";
import { call, cli, shapes, startApp, tempDir, testEnv, type Running } from "./helpers.ts";
import { phone, signText } from "./s6-helpers.ts";

// Spec 5.12 audit chain, the file copy, `audit verify`, R14 and R15.

function some(store: Store, n: number, nowMs?: number): void {
  for (let i = 0; i < n; i++) store.transaction(() => store.audit({ event: "test.event", actor: "test", data: { i, text: "secret-ish text" } }, undefined, nowMs));
}

function files(app: Running): string[] {
  return readdirSync(auditDir(app.config.env.dataDir)).sort();
}

test("chain: hash = SHA-256(prev_hash + LF + JCS(event without hash)); the first prev_hash is 64 zeros", async (t) => {
  const app = await startApp(t);
  some(app.store, 3);
  const ev = auditEvents(app.store.db, 0, 10);
  assert.equal(ev.length, 3);
  let prev = ZERO_HASH;
  for (const e of ev) {
    assert.equal(e.prev_hash, prev);
    const { hash, ...rest } = e;
    assert.deepEqual(Object.keys(rest).sort(), ["actor", "approval_id", "data", "device_id", "event", "prev_hash", "seq", "state_after", "state_before", "ts"]);
    assert.equal(hash, createHash("sha256").update(prev + "\n" + jcs(rest)).digest("hex"));
    prev = hash;
  }
  assert.deepEqual(ev.map((e) => e.seq), [1, 2, 3]);
});

test("file copy: data/audit/audit-YYYY-MM.jsonl mode 0600 in a 0700 folder; one JCS line per event, equal to the table", async (t) => {
  const app = await startApp(t);
  some(app.store, 2);
  const dir = auditDir(app.config.env.dataDir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const f = files(app);
  assert.deepEqual(f, [`audit-${new Date().toISOString().slice(0, 7)}.jsonl`]);
  const path = join(dir, f[0] as string);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.deepEqual(lines, auditEvents(app.store.db, 0, 10).map((e) => jcs(e)));
});

test("file copy: events of another month go to that month's file", async (t) => {
  const app = await startApp(t);
  some(app.store, 1, Date.parse("2026-11-30T23:59:59.000Z"));
  some(app.store, 1, Date.parse("2026-12-01T00:00:01.000Z"));
  assert.deepEqual(files(app), ["audit-2026-11.jsonl", "audit-2026-12.jsonl"]);
  assert.deepEqual(verifyAudit(app.store.db, app.config.env.dataDir), { ok: true, head: 2 });
});

test("file catch-up after a crash between commit and append, and after a torn last line", (t) => {
  const dir = tempDir(t);
  const s1 = new Store(openDb(dbPath(dir)));
  s1.attachAudit(dir);
  some(s1, 2);
  // A crash after the commit: these events reach the table, not the file.
  const s2 = new Store(openDb(dbPath(dir)));
  some(s2, 3);
  s2.db.close();
  const path = join(auditDir(dir), readdirSync(auditDir(dir))[0] as string);
  assert.equal(readFileSync(path, "utf8").trimEnd().split("\n").length, 2);
  assert.equal(verifyAudit(s1.db, dir).ok, false, "the file is behind");
  // A torn append on top.
  appendFileSync(path, '{"seq":3,"ts":"2026');
  s1.db.close();
  const s3 = new Store(openDb(dbPath(dir)));
  s3.attachAudit(dir); // at start: cut the torn line, append every missing seq
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.deepEqual(lines.map((l) => (JSON.parse(l) as { seq: number }).seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(verifyAudit(s3.db, dir), { ok: true, head: 5 });
  s3.db.close();
});

test("audit verify: ok; an edited row, a deleted row, an edited file line, a missing file line, a checkpoint above the head", async (t) => {
  const fresh = async () => {
    const dir = tempDir(t);
    const env = testEnv(dir);
    const s = new Store(openDb(dbPath(dir)));
    s.attachAudit(dir);
    some(s, 5);
    return { dir, env, s };
  };
  const run = (env: NodeJS.ProcessEnv) => cli(["audit", "verify"], env);

  const ok = await fresh();
  const r0 = run(ok.env);
  assert.deepEqual([r0.code, r0.stdout.trim()], [0, "audit ok head=5"], r0.stderr);

  const edited = await fresh();
  edited.s.db.prepare("UPDATE audit_events SET data_json = ? WHERE seq = 3").run('{"i":99,"text":"secret-ish text"}');
  const r1 = run(edited.env);
  assert.deepEqual([r1.code, r1.stdout.trim()], [1, "audit FAIL seq=3 reason=hash does not match"]);

  const deleted = await fresh();
  deleted.s.db.prepare("DELETE FROM audit_events WHERE seq = 2").run();
  const r2 = run(deleted.env);
  assert.deepEqual([r2.code, r2.stdout.trim()], [1, "audit FAIL seq=2 reason=missing seq in the table"], "a gap");

  const lastGone = await fresh();
  lastGone.s.db.prepare("DELETE FROM audit_events WHERE seq = 5").run();
  const r2b = run(lastGone.env);
  assert.equal(r2b.code, 1, "the newest row deleted: the file still has it");
  assert.equal(r2b.stdout.trim(), "audit FAIL seq=5 reason=the file has an event the table does not");

  const fileEdit = await fresh();
  const p = join(auditDir(fileEdit.dir), readdirSync(auditDir(fileEdit.dir))[0] as string);
  const lines = readFileSync(p, "utf8").split("\n");
  lines[3] = (lines[3] as string).replace('"i":3', '"i":7');
  writeFileSync(p, lines.join("\n"));
  const r3 = run(fileEdit.env);
  assert.deepEqual([r3.code, r3.stdout.trim()], [1, "audit FAIL seq=4 reason=the file does not match the table"]);

  const fileGap = await fresh();
  const p2 = join(auditDir(fileGap.dir), readdirSync(auditDir(fileGap.dir))[0] as string);
  const l2 = readFileSync(p2, "utf8").split("\n");
  l2.splice(1, 1); // seq 2 gone from the file
  writeFileSync(p2, l2.join("\n"));
  const r4 = run(fileGap.env);
  assert.deepEqual([r4.code, r4.stdout.trim()], [1, "audit FAIL seq=2 reason=missing seq in the file"]);

  const high = await fresh();
  const d = high.s.addDevice("Phone", "au");
  high.s.db.prepare("INSERT INTO checkpoints (device_id, seq, hash, at, sig, received_at) VALUES (?, 9, ?, 0, 'x', 'now')").run(d.id, "a".repeat(64));
  const r5 = run(high.env);
  assert.deepEqual([r5.code, r5.stdout.trim()], [1, "audit FAIL seq=9 reason=a phone checkpoint is above the head"]);

  // Never data: no event text reaches the output.
  for (const r of [r1, r2, r3, r4, r5]) assert.ok(!r.stdout.includes("secret-ish") && !r.stderr.includes("secret-ish"));
  for (const x of [ok, edited, deleted, lastGone, fileEdit, fileGap, high]) x.s.db.close();
});

test("R14 GET /audit: head, events after a seq, limit, newest checkpoint per device; both shapes; 400 and 401", async (t) => {
  const app = await startApp(t);
  const p = await phone(app);
  some(app.store, 4);
  for (const shape of await shapes(t, app)) {
    const all = await call(shape.leaf("audit"), { headers: p.auth });
    assert.equal(all.status, 200, shape.name);
    const b = all.body as { v: number; head: { seq: number; hash: string }; events: { seq: number }[]; checkpoints: unknown[] };
    assert.equal(b.v, 1);
    assert.deepEqual(b.head, { seq: b.events.at(-1)?.seq, hash: (b.events.at(-1) as unknown as { hash: string }).hash });
    assert.deepEqual(b.events, auditEvents(app.store.db, 0, 500));
    const page = await call(shape.leaf("audit?after_seq=2&limit=2"), { headers: p.auth });
    assert.deepEqual((page.body as { events: { seq: number }[] }).events.map((e) => e.seq), [3, 4]);
    for (const q of ["after_seq=-1", "after_seq=x", "limit=0", "limit=501"]) {
      assert.equal((await call(shape.leaf(`audit?${q}`), { headers: p.auth })).status, 400, q);
    }
    assert.equal((await call(shape.leaf("audit"))).status, 401);
  }
});

test("R15 POST /audit/checkpoint: a std-signed head is stored and audited; bad signature 403; off the chain 409", async (t) => {
  const app = await startApp(t);
  const p = await phone(app);
  some(app.store, 2);
  const head = auditEvents(app.store.db, 0, 500).at(-1) as { seq: number; hash: string };
  const at = Math.floor(Date.now() / 1000);
  const body = (seq: number, hash: string, signWith = p.std) => ({ seq, hash, at, sig: signText(signWith, checkpointSignedString(p.id, seq, hash, at)) });
  for (const shape of await shapes(t, app)) {
    const post = (b: unknown) => call(shape.leaf("audit/checkpoint"), { method: "POST", headers: { ...p.auth, "Content-Type": "application/json" }, body: JSON.stringify(b) });
    assert.deepEqual([(await post(body(head.seq, head.hash, p.bio))).status], [403], "signed with bio, not std");
    const bad = await post(body(head.seq, head.hash, p.bio));
    assert.deepEqual(bad.body, { error: "bad signature" });
    const off = await post(body(head.seq, "b".repeat(64)));
    assert.deepEqual([off.status, off.body], [409, { error: "not in chain" }]);
    const ok = await post(body(head.seq, head.hash));
    assert.deepEqual([ok.status, ok.body], [200, { ok: true }], shape.name);
  }
  const cps = (await call(`${app.url}/audit`, { headers: p.auth })).body as { checkpoints: { device_id: string; seq: number; hash: string; sig: string }[] };
  assert.equal(cps.checkpoints.length, 1, "newest per device");
  assert.equal(cps.checkpoints[0]?.seq, head.seq);
  const cpEvents = auditEvents(app.store.db, 0, 500).filter((e) => e.event === "checkpoint");
  assert.equal(cpEvents.length, 2);
  assert.deepEqual(cpEvents[0]?.data, { device_id: p.id, seq: head.seq, hash: head.hash });
  assert.deepEqual(verifyAudit(app.store.db, app.config.env.dataDir).ok, true);
});

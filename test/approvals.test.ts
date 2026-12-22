import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { approvalView, ApprovalError, cancelApproval, contentSha256, createApproval, decide, effectiveRisk, expireDue, getApproval, signedString } from "../src/approvals.ts";
import { auditHead } from "../src/audit.ts";
import { jcs } from "../src/jcs.ts";
import { keyFp } from "../src/keys.ts";
import { SWEEP_INTERVAL_MS, sweepOnce } from "../src/sweeper.ts";
import { call, device, shapes, startApp, tempDir, testEnv, type Running } from "./helpers.ts";
import { approval, auditEventsOf, decisionBody, newKey, phone, postDecision, signText, type Phone } from "./s6-helpers.ts";

// Spec 5.3-5.5, 5.7, 5.9, R8-R10. Approvals are made through the test helper only (S6a; the tools come in S6b).

const view = async (app: Running, p: Phone, id: string) =>
  ((await call(`${app.url}/approvals/${id}`, { headers: p.auth })).body as { approval: { id: string; nonce: string; content_sha256: string } }).approval;

test("risk policy: max(agent risk, first matching prefix, no_action_key_min_risk); risk_rule names the rule", async (t) => {
  const app = await startApp(t);
  const c = app.config;
  assert.deepEqual(effectiveRisk(c, "low", "purchase.amazon"), { risk: "medium", rule: "purchase." });
  assert.deepEqual(effectiveRisk(c, "low", "money.tax"), { risk: "high", rule: "money." });
  assert.deepEqual(effectiveRisk(c, "high", "purchase.amazon"), { risk: "high", rule: null }, "the agent's risk is higher");
  assert.deepEqual(effectiveRisk(c, "low", null), { risk: "medium", rule: "no_action_key" });
  assert.deepEqual(effectiveRisk(c, "low", "file.delete"), { risk: "low", rule: null }, "a key with no rule: no_action_key does not apply");
  const a = approval(app, { risk: "low", action_key: "purchase.amazon" });
  assert.deepEqual([a.risk, a.risk_from_agent, a.risk_rule, a.require_biometric, a.level], ["medium", "low", "purchase.", 1, "active"]);
  const low = approval(app, { risk: "low", action_key: "file.delete" });
  assert.equal(low.require_biometric, 0, "low < biometric_min_risk medium");
  const high = approval(app, { risk: "high", action_key: "release.ios" });
  assert.equal(high.level, "time-sensitive", "default level for high");
});

test("content_sha256 = SHA-256 of JCS({action_key, action_sha256, details, risk, summary}), nulls included, effective risk", async (t) => {
  const app = await startApp(t);
  const a = approval(app, { risk: "low", action_key: "purchase.amazon", details: "Why: é & \"quotes\"" });
  const want = createHash("sha256")
    .update(jcs({ action_key: "purchase.amazon", action_sha256: null, details: "Why: é & \"quotes\"", risk: "medium", summary: a.summary }))
    .digest("hex");
  assert.equal(a.content_sha256, want);
  assert.equal(contentSha256({ action_key: null, action_sha256: null, details: "", risk: "low", summary: "x" }).length, 64);
  assert.match(a.id, /^ap_[0-9a-z]{20}$/);
  assert.match(a.nonce, /^[A-Za-z0-9_-]{22}$/, "16 random bytes, base64url");
});

test("idempotency: same content while pending is reused; different content is a conflict; max_pending_per_agent", async (t) => {
  const app = await startApp(t, testEnv(tempDir(t), {}, "version: 1\napprovals: {max_pending_per_agent: 2}\n"));
  const a = createApproval(app.store, app.config, { summary: "S", risk: "low", requested_by: "bot", idempotency_key: "k1" });
  const b = createApproval(app.store, app.config, { summary: "S", risk: "low", requested_by: "bot", idempotency_key: "k1" });
  assert.deepEqual([b.reused, b.row.id], [true, a.row.id]);
  assert.throws(() => createApproval(app.store, app.config, { summary: "T", risk: "low", requested_by: "bot", idempotency_key: "k1" }), (e: ApprovalError) => e.code === "conflict");
  approval(app, { summary: "second" });
  assert.throws(() => approval(app, { summary: "third" }), (e: ApprovalError) => e.code === "rate_limited");
  assert.ok(approval(app, { summary: "other agent", requested_by: "voice" }), "per agent");
  assert.equal(auditEventsOf(app, "approval.reused").length, 1);
  assert.throws(() => approval(app, { summary: "two\nlines", requested_by: "x" }), (e: ApprovalError) => e.code === "invalid_argument");
});

test("R8 GET /approvals: shape, nonce only while pending, recent = pending + closed in 7 days, state=pending, limit; both shapes", async (t) => {
  const app = await startApp(t);
  const p = await phone(app);
  const pend = approval(app, { summary: "Pending one" });
  const done = approval(app, { summary: "Closed one" });
  cancelApproval(app.store, done.id, "bot", "not needed");
  const old = approval(app, { summary: "Old one" });
  cancelApproval(app.store, old.id, "bot", null);
  app.store.db.prepare("UPDATE approvals SET closed_at = ? WHERE id = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString(), old.id);
  for (const shape of await shapes(t, app)) {
    const r = await call(shape.leaf("approvals"), { headers: p.auth });
    assert.equal(r.status, 200, shape.name);
    const b = r.body as { v: number; server_time: string; trust_mode: string; audit_head: { seq: number; hash: string }; approvals: Record<string, unknown>[] };
    assert.deepEqual(Object.keys(b), ["v", "server_time", "trust_mode", "audit_head", "approvals"]);
    assert.equal(b.trust_mode, "shared-host");
    assert.deepEqual(b.audit_head, auditHead(app.store.db));
    assert.deepEqual(b.approvals.map((a) => a.id).sort(), [pend.id, done.id].sort(), "the 8-day-old one is not recent");
    const v = b.approvals.find((a) => a.id === pend.id) as Record<string, unknown>;
    assert.deepEqual(Object.keys(v), [
      "id", "summary", "details", "risk", "risk_from_agent", "risk_rule", "requested_by", "action_key", "action_sha256", "content_sha256",
      "state", "created_at", "expires_at", "closed_at", "require_biometric", "nonce", "decision", "cancelled_reason",
    ]);
    assert.equal(v.nonce, pend.nonce);
    const c = b.approvals.find((a) => a.id === done.id) as Record<string, unknown>;
    assert.deepEqual([c.nonce, c.state, c.cancelled_reason], [null, "cancelled", "not needed"]);
    const only = await call(shape.leaf("approvals?state=pending&limit=1"), { headers: p.auth });
    assert.deepEqual((only.body as { approvals: { id: string }[] }).approvals.map((a) => a.id), [pend.id]);
    for (const q of ["state=all", "limit=0", "limit=101", "limit=x"]) assert.equal((await call(shape.leaf(`approvals?${q}`), { headers: p.auth })).status, 400, q);
    assert.equal((await call(shape.leaf("approvals"))).status, 401);
    // R9
    const one = await call(shape.leaf(`approvals/${pend.id}`), { headers: p.auth });
    assert.deepEqual(Object.keys(one.body as object), ["v", "server_time", "approval"]);
    assert.deepEqual((one.body as { approval: unknown }).approval, approvalView(app.store.db, getApproval(app.store.db, pend.id) as never));
    for (const id of ["ap_00000000000000000000", "nope"]) {
      const nf = await call(shape.leaf(`approvals/${id}`), { headers: p.auth });
      assert.deepEqual([nf.status, nf.body], [404, { error: "unknown approval" }]);
    }
    assert.equal((await call(shape.leaf(`approvals/${pend.id}`), { method: "DELETE", headers: p.auth })).status, 405);
  }
});

test("R10 success: 200 with the decision (device, key fingerprint, signed string); audit approval.decided; rev and hint", async (t) => {
  const app = await startApp(t);
  const p = await phone(app, "Sam iPhone");
  const a = approval(app, { risk: "medium" });
  const before = await call(`${app.url}/approvals`, { headers: p.auth });
  assert.match(before.headers.get("x-uplink-pending") ?? "", /^approvals=1; questions=0; rev=\d+; asks=0$/);
  for (const shape of await shapes(t, app)) {
    if (shape.name === "prod") {
      const b = approval(app, { risk: "low" });
      const r = await postDecision(shape.send, p, b.id, decisionBody(p, b, { key: "std", decision: "deny", via: "notification" }));
      assert.deepEqual([r.status, (r.body as { approval: { state: string } }).approval.state], [200, "denied"], "prod shape");
      continue;
    }
    const body = decisionBody(p, a, { via: "app" });
    const r = await postDecision(shape.send, p, a.id, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ap = (r.body as { ok: boolean; approval: Record<string, unknown> }).approval;
    assert.equal(ap.state, "approved");
    assert.equal(ap.nonce, null);
    assert.deepEqual(ap.decision, {
      result: "approved", at: body.at, via: "app", key: "bio", device_id: p.id, device_name: "Sam iPhone",
      signed_string: signedString(a.id, a.nonce, "approve", "app", p.id, body.at as number, a.content_sha256), sig: body.sig, device_key_fp: keyFp(p.bio.pub),
    });
  }
  const ev = auditEventsOf(app, "approval.decided");
  assert.equal(ev.length, 2);
  assert.deepEqual(Object.keys(ev[0]?.data ?? {}).sort(), ["at_phone", "decision", "device_id", "key", "sig", "signed_string", "via"]);
  const after = await call(`${app.url}/approvals`, { headers: p.auth });
  assert.match(after.headers.get("x-uplink-pending") ?? "", /^approvals=0; /);
});

test("R10 checks in the spec's order (5.7 rows 1-10); a failure from row 5 on writes decision_rejected", async (t) => {
  const app = await startApp(t);
  const p = await phone(app, "Sam iPhone", "au");
  const legacy = device(app, "Phase-1 phone", "lg");
  const legacyPhone = { ...p, id: legacy.id, auth: legacy.auth };
  const a = approval(app, { risk: "medium" });
  const post = (who: Phone, body: unknown, id = a.id) => postDecision(app.url, who, id, body);
  const rejected = () => auditEventsOf(app, "approval.decision_rejected").length;
  const expect = async (label: string, r: Promise<{ status: number; body: unknown }>, status: number, error: string, audited: boolean) => {
    const n = rejected();
    const res = await r;
    assert.equal(res.status, status, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal((res.body as { error: string }).error, error, label);
    assert.equal(rejected() - n, audited ? 1 : 0, `${label}: decision_rejected`);
  };
  // 1. token
  await expect("no token", call(`${app.url}/approvals/${a.id}/decision`, { method: "POST", body: "{}" }), 401, "unauthorized", false);
  // 2. body (and row 2 before row 3: a bad body with a skewed clock says bad json)
  await expect("not json", post(p, "nope"), 400, "bad json", false);
  await expect("decision", post(p, decisionBody(p, a, { tamper: (b) => (b.decision = "maybe") })), 400, "bad decision", false);
  await expect("via", post(p, decisionBody(p, a, { via: "carrier-pigeon" })), 400, "bad via", false);
  await expect("key", post(p, decisionBody(p, a, { tamper: (b) => (b.key = "other") })), 400, "bad key", false);
  await expect("at not integer", post(p, decisionBody(p, a, { tamper: (b) => (b.at = 1.5) })), 400, "bad json", false);
  await expect("long string", post(p, decisionBody(p, a, { tamper: (b) => (b.nonce = "x".repeat(201)) })), 400, "bad json", false);
  // 3. clock skew (before row 4: an unknown approval with a skewed clock says clock skew)
  const skew = Math.floor(Date.now() / 1000) - 601;
  await expect("skew", post(p, decisionBody(p, a, { at: skew })), 400, "clock skew", false);
  await expect("skew + unknown", post(p, decisionBody(p, { ...a, id: "ap_00000000000000000000" }, { at: skew }), "ap_00000000000000000000"), 400, "clock skew", false);
  // 4. unknown approval
  await expect("unknown", post(p, decisionBody(p, { ...a, id: "ap_00000000000000000000" }), "ap_00000000000000000000"), 404, "unknown approval", false);
  // 5. keys
  await expect("no keys", post(legacyPhone, decisionBody(legacyPhone, a)), 403, "no approval key", true);
  // 6. nonce (before 8: a bad nonce with a bad signature says bad nonce)
  await expect("nonce", post(p, decisionBody(p, a, { nonce: "AAAAAAAAAAAAAAAAAAAAAA" })), 403, "bad nonce", true);
  // 7. content (before 8)
  const changed = await post(p, decisionBody(p, a, { content: "0".repeat(64) }));
  assert.equal(changed.status, 409);
  assert.equal((changed.body as { error: string; approval: { id: string } }).approval.id, a.id, "409 carries the approval");
  // 8. signature: another key, and one changed field after signing
  await expect("other key", post(p, decisionBody(p, a, { signWith: newKey() })), 403, "bad signature", true);
  await expect("std key claimed as bio", post(p, decisionBody(p, a, { signWith: p.std })), 403, "bad signature", true);
  await expect("changed via", post(p, decisionBody(p, a, { tamper: (b) => (b.via = "bridge") })), 403, "bad signature", true);
  // 10. require_biometric: approve with std refused; deny with std is fine
  await expect("std approve", post(p, decisionBody(p, a, { key: "std" })), 403, "biometric key required", true);
  assert.equal(getApproval(app.store.db, a.id)?.state, "pending", "nothing changed so far");
  const ok = await post(p, decisionBody(p, a, { key: "std", decision: "deny" }));
  assert.equal(ok.status, 200);
  // 9. final: same device + same decision = replay; opposite = 409; the signature is checked before the replay rule
  const replay = await post(p, decisionBody(p, a, { key: "std", decision: "deny", via: "notification" }));
  assert.deepEqual([replay.status, (replay.body as { replay: boolean }).replay], [200, true]);
  await expect("opposite", post(p, decisionBody(p, a, { key: "bio", decision: "approve" })), 409, "already decided", true);
  await expect("bad sig on a final approval", post(p, decisionBody(p, a, { key: "std", decision: "deny", signWith: newKey() })), 403, "bad signature", true);
  assert.equal(auditEventsOf(app, "approval.decided").length, 1, "a replay writes no second decided event");
});

test("R10: cool-down blocks bio, not std; expired and cancelled are 409; expiry is written before decision_rejected", async (t) => {
  const app = await startApp(t);
  const p = await phone(app);
  app.store.db.prepare("UPDATE devices SET bio_cooldown_until = ? WHERE id = ?").run(new Date(Date.now() + 3_600_000).toISOString(), p.id);
  const a = approval(app, { risk: "low" });
  const cool = await postDecision(app.url, p, a.id, decisionBody(p, a, { key: "bio" }));
  assert.deepEqual([cool.status, cool.body], [403, { error: "face id key cooling down" }]);
  assert.equal((await postDecision(app.url, p, a.id, decisionBody(p, a, { key: "std" }))).status, 200, "std still works");
  app.store.db.prepare("UPDATE devices SET bio_cooldown_until = NULL WHERE id = ?").run(p.id);
  // Expired (by time, before any sweep): lazy expiry runs first.
  const e = approval(app, { risk: "low", expires_in_s: 60 }, Date.now() - 61_000);
  const r = await postDecision(app.url, p, e.id, decisionBody(p, e, { key: "std" }));
  assert.deepEqual([r.status, (r.body as { error: string }).error], [409, "expired"]);
  const order = auditEventsOf(app).filter((x) => x.approval_id === e.id).map((x) => x.event);
  assert.deepEqual(order, ["approval.requested", "approval.expired", "approval.decision_rejected"]);
  const c = approval(app, { risk: "low" });
  cancelApproval(app.store, c.id, "bot", "changed my mind");
  const rc = await postDecision(app.url, p, c.id, decisionBody(p, c, { key: "std" }));
  assert.deepEqual([rc.status, (rc.body as { error: string }).error], [409, "cancelled"]);
});

test("R10 races: two devices at once -> one CAS wins; the loser gets 409 already decided", async (t) => {
  const app = await startApp(t);
  const p1 = await phone(app, "iPhone", "au");
  const p2 = await phone(app, "iPad", "ip");
  const cv = await view(app, p1, p2.cosign as string);
  assert.equal((await postDecision(app.url, p1, cv.id, decisionBody(p1, cv))).status, 200);
  for (let i = 0; i < 5; i++) {
    const a = approval(app, { risk: "low", summary: `race ${i}` });
    const [r1, r2] = await Promise.all([
      postDecision(app.url, p1, a.id, decisionBody(p1, a, { key: "std", decision: "approve" })),
      postDecision(app.url, p2, a.id, decisionBody(p2, a, { key: "std", decision: "deny" })),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409], `round ${i}`);
    const loser = r1.status === 409 ? r1 : r2;
    assert.equal((loser.body as { error: string }).error, "already decided");
    assert.equal(auditEventsOf(app, "approval.decided").filter((x) => x.approval_id === a.id).length, 1);
  }
});

test("co-sign: the device it is about can never decide it", async (t) => {
  const app = await startApp(t);
  const p1 = await phone(app, "iPhone", "au");
  const p2 = await phone(app, "iPad", "ip");
  const ap = getApproval(app.store.db, p2.cosign as string) as { id: string; nonce: string; content_sha256: string };
  // The route guard already stops a pending device; the check holds even if its state were active.
  const asDevice = app.store.db.prepare("SELECT id, name, tid, 'active' AS state, created_at, last_seen_at, std_pub, bio_pub, bio_cooldown_until, cosign_approval_id FROM devices WHERE id = ?").get(p2.id);
  const r = decide(app.store, asDevice as never, ap.id, decisionBody(p2, ap));
  assert.deepEqual([r.status, r.body], [403, { error: "co-sign needs another device" }]);
  assert.equal((await postDecision(app.url, p1, ap.id, decisionBody(p1, ap))).status, 200, "the other device can");
});

test("state machine: every 5.4 arrow; all four end states are final; cancel only by the owner", async (t) => {
  const app = await startApp(t);
  const p = await phone(app);
  const ap = approval(app, { risk: "low" });
  assert.equal((await postDecision(app.url, p, ap.id, decisionBody(p, ap, { key: "std" }))).status, 200);
  const dn = approval(app, { risk: "low" });
  assert.equal((await postDecision(app.url, p, dn.id, decisionBody(p, dn, { key: "std", decision: "deny" }))).status, 200);
  const cn = approval(app, { risk: "low" });
  assert.equal(cancelApproval(app.store, cn.id, "voice", null).ok, false, "not the owner");
  assert.equal(cancelApproval(app.store, cn.id, "bot", "done").ok, true);
  const ex = approval(app, { risk: "low", expires_in_s: 60 });
  assert.equal(sweepOnce(app.store, Date.now() + 61_000).expired, 1, "the sweeper");
  const states = [ap, dn, cn, ex].map((x) => getApproval(app.store.db, x.id)?.state);
  assert.deepEqual(states, ["approved", "denied", "cancelled", "expired"]);
  // Final: no arrow out of any end state.
  for (const x of [ap, dn, cn, ex]) {
    assert.equal(cancelApproval(app.store, x.id, "bot", null).ok, false);
    assert.equal(expireDue(app.store, Date.now() + 10 * 86_400_000), 0);
  }
  for (const x of [cn, ex]) {
    const r = await postDecision(app.url, p, x.id, decisionBody(p, x, { key: "std" }));
    assert.equal(r.status, 409);
  }
  assert.deepEqual(states, [ap, dn, cn, ex].map((x) => getApproval(app.store.db, x.id)?.state));
});

test("lazy expiry on read (5.4): GET /approvals shows expired without a sweep; the sweeper runs every 15 s", async (t) => {
  const app = await startApp(t);
  const p = await phone(app);
  const a = approval(app, { risk: "low", expires_in_s: 60 }, Date.now() - 120_000);
  assert.equal(getApproval(app.store.db, a.id)?.state, "pending", "nothing swept yet");
  const r = await call(`${app.url}/approvals`, { headers: p.auth });
  assert.equal((r.body as { approvals: { id: string; state: string }[] }).approvals.find((x) => x.id === a.id)?.state, "expired");
  assert.match(r.headers.get("x-uplink-pending") ?? "", /^approvals=0;/);
  assert.equal(SWEEP_INTERVAL_MS, 15_000);
});

test("R10: an app route like the rest: a pending_cosign device gets 403 there; signText helper sanity", async (t) => {
  const app = await startApp(t);
  await phone(app, "iPhone", "au");
  const p2 = await phone(app, "iPad", "ip");
  const a = approval(app, { risk: "low" });
  const r = await postDecision(app.url, p2, a.id, decisionBody(p2, a, { key: "std" }));
  assert.deepEqual([r.status, r.body], [403, { error: "device waits for approval on your other device" }]);
  assert.ok(signText(p2.std, "x").length > 60);
});

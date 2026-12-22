import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_ROUTES } from "../src/app-routes.ts";
import { createPairCode, type PairKind } from "../src/pairing.ts";
import { call, cli, shapes, testEnv, type Running } from "./helpers.ts";
import { approval, decisionBody, newKey, pairWith, phone, postDecision, type Phone } from "./s6-helpers.ts";
import { setupS8 } from "./s8-helpers.ts";

// keyless Earshot pairing, the link version, and the name and host in every pair output.

function earshotCode(app: Running, kind: PairKind = "first"): string {
  return app.store.transaction(() => createPairCode(app.store, { kind, name: "Test Agent", tid: null, app: "earshot" })).code;
}

function uplinkCode(app: Running, kind: PairKind = "first"): string {
  return app.store.transaction(() => createPairCode(app.store, { kind, name: "Test iPhone", tid: "au" })).code;
}

async function pairNoKeys(base: string, pairCode: string, extra: Record<string, unknown> = {}) {
  return call(`${base}/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pair_code: pairCode, ...extra }) });
}

test("R13 keyless: an earshot code without keys pairs; active with no keyed device, pending_cosign with one (both shapes)", async (t) => {
  const app = await setupS8(t);
  const [root, prod] = await shapes(t, app);
  // No keyed device yet: active.
  const first = await pairNoKeys(root!.base, earshotCode(app));
  assert.equal(first.status, 200, first.text);
  const b1 = first.body as Record<string, unknown>;
  assert.equal(b1.state, "active");
  assert.equal(b1.key_fp, null);
  assert.equal(b1.cosign_approval_id, null);
  const row1 = app.store.db.prepare("SELECT state, std_pub, bio_pub, keys_at, pack_access FROM devices WHERE id = ?").get(b1.device_id as string);
  assert.deepEqual({ ...row1 }, { state: "active", std_pub: null, bio_pub: null, keys_at: null, pack_access: 1 });
  // A keyless device is not a keyed device: the next Uplink phone is still the first keyed one (no co-sign).
  const uplink = await phone(app);
  assert.equal(uplink.state, "active");
  // With a keyed device: pending_cosign, and a co-sign approval for the Uplink phone.
  const second = await pairNoKeys(prod!.base, earshotCode(app, "add"));
  assert.equal(second.status, 200, second.text);
  const b2 = second.body as Record<string, unknown>;
  assert.equal(b2.state, "pending_cosign");
  assert.match(b2.cosign_approval_id as string, /^ap_[0-9a-z]{20}$/);
  const ap = app.store.db.prepare("SELECT details, risk FROM approvals WHERE id = ?").get(b2.cosign_approval_id as string) as { details: string; risk: string };
  assert.equal(ap.risk, "high");
  assert.match(ap.details, /without approval keys/);
  // A `first` earshot code used after a keyed device appeared is a co-sign too (the safe direction).
  const late = await pairNoKeys(root!.base, earshotCode(app, "first"));
  assert.equal((late.body as Record<string, unknown>).state, "pending_cosign");
});

test("R13 keyless: an Uplink code without keys stays 400 bad key; an earshot code with one key only is 400 bad key", async (t) => {
  const app = await setupS8(t);
  for (const shape of await shapes(t, app)) {
    const up = await pairNoKeys(shape.base, uplinkCode(app));
    assert.equal(up.status, 400, shape.name);
    assert.deepEqual(up.body, { error: "bad key" });
    const k = newKey();
    for (const half of [{ std_pub: k.pub }, { bio_pub: k.pub }, { std_pub: null, bio_pub: null }]) {
      const r = await pairNoKeys(shape.base, earshotCode(app), half);
      assert.equal(r.status, 400, `${shape.name} ${JSON.stringify(half).slice(0, 40)}`);
      assert.deepEqual(r.body, { error: "bad key" });
    }
  }
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM devices").get()?.n, 0, "nothing paired");
  // Positive control: an earshot code WITH both keys works too, and so does an Uplink code with keys.
  assert.equal((await pairWith(app, earshotCode(app))).status, 200);
  assert.equal((await pairWith(app, uplinkCode(app, "add"))).status, 200);
});

test("a keyless Earshot device never decides: 403 no approval key", async (t) => {
  const app = await setupS8(t);
  const r = await pairNoKeys(app.url, earshotCode(app));
  const b = r.body as Record<string, unknown>;
  const token = b.token as string;
  const fake: Phone = { id: b.device_id as string, token, auth: { Authorization: `Bearer ${token}` }, std: newKey(), bio: newKey(), state: "active", cosign: null, key_fp: "" };
  const a = approval(app);
  for (const key of ["std", "bio"] as const) {
    const d = await postDecision(app.url, fake, a.id, decisionBody(fake, a, { key }));
    assert.equal(d.status, 403, key);
    assert.deepEqual(d.body, { error: "no approval key" });
  }
  assert.equal((app.store.db.prepare("SELECT state FROM approvals WHERE id = ?").get(a.id) as { state: string }).state, "pending");
  // Positive control: a keyed phone decides the same approval.
  const p = await phone(app);
  assert.equal((await postDecision(app.url, p, a.id, decisionBody(p, a))).status, 200);
});

test("a pending keyless Earshot device may call only GET /approvals; every other app route is 403", async (t) => {
  const app = await setupS8(t);
  await phone(app);
  const r = await pairNoKeys(app.url, earshotCode(app, "add"));
  const b = r.body as Record<string, unknown>;
  assert.equal(b.state, "pending_cosign");
  const auth = { Authorization: `Bearer ${b.token as string}` };
  const routes: [string, string][] = [["POST", "/location"], ["POST", "/"]];
  for (const [p, byMethod] of Object.entries(APP_ROUTES)) for (const m of Object.keys(byMethod)) routes.push([m, p]);
  routes.push(["GET", "/approvals/ap_00000000000000000000"], ["POST", "/asks/ask_00000000000000000000/cancel"]);
  let refused = 0;
  for (const shape of await shapes(t, app)) {
    for (const [m, p] of routes) {
      const res = await call(shape.base + p, { method: m, headers: auth, body: m === "POST" ? "{}" : undefined });
      if (m === "GET" && p === "/approvals") {
        assert.equal(res.status, 200, `${shape.name}: GET /approvals is allowed (Earshot polls it)`);
        const list = res.body as { approvals: { id: string }[] };
        assert.deepEqual(list.approvals.map((x) => x.id), [b.cosign_approval_id], "only its own co-sign request");
      } else {
        assert.deepEqual([res.status, res.body], [403, { error: "device waits for approval on your other device" }], `${shape.name} ${m} ${p}`);
        refused++;
      }
    }
  }
  assert.ok(refused >= 2 * 15, `completeness: ${refused} refusals`);
});

test("pair --app earshot: v=2 in a v2 link, v=1 in a --v1 link; the output names the agent and the server host", async (t) => {
  const app = await setupS8(t);
  const env = { ...testEnv(app.config.env.dataDir), UPLINK_DATA_DIR: app.config.env.dataDir };
  const v2 = cli(["pair", "--app", "earshot", "--name", "Test Agent", "--print-link-only"], env).stdout.trim();
  assert.match(v2, /^earshot:\/\/connect\?v=2&url=[^&]+&name=[^&]+&pair=upp_[A-Za-z0-9_-]{43}$/);
  assert.ok(!v2.includes("token="));
  const v1 = cli(["pair", "--app", "earshot", "--name", "Test Agent", "--v1", "--print-link-only"], env).stdout.trim();
  assert.match(v1, /^earshot:\/\/connect\?v=1&url=[^&]+&name=[^&]+&token=upd_[A-Za-z0-9_-]{43}$/);
  assert.ok(!v1.includes("pair="));
  for (const args of [["--app", "earshot", "--name", "Test Agent"], ["--app", "earshot", "--name", "Test Agent", "--v1"]]) {
    const r = cli(["pair", ...args], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^agent name: {2}Test Agent$/m, args.join(" "));
    assert.match(r.stdout, /^server host: uplink\.example\.com$/m, args.join(" "));
  }
  // An Uplink pair output names the host too.
  const up = cli(["pair", "--name", "Test iPhone", "--tid", "u9"], env);
  assert.equal(up.code, 0, up.stderr);
  assert.match(up.stdout, /^server host: uplink\.example\.com$/m);
});

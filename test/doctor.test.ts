import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, tempDir, testEnv } from "./helpers.ts";

// `uplink doctor` (spec 2.9): one line per check, OK / WARN / FAIL <why> -> <fix>; exit 1 on any FAIL.

function key(dir: string, mode: number): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const p = join(dir, "test-apns.p8");
  writeFileSync(p, privateKey.export({ type: "pkcs8", format: "pem" }));
  chmodSync(p, mode);
  return p;
}

const APNS = (p: string) => ({ UPLINK_APNS_KEY_FILE: p, UPLINK_APNS_KEY_ID: "TESTKEYID1", UPLINK_APNS_TEAM_ID: "TESTTEAM01", UPLINK_APNS_BUNDLE_ID: "com.example.uplink" });

test("doctor: all OK without a key (push none is OK)", (t) => {
  const r = cli(["doctor"], testEnv(tempDir(t)));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  for (const name of ["config", "data", "database", "apns", "uploads", "owner"]) assert.match(r.stdout, new RegExp(`^OK +${name}:`, "m"), name);
  assert.match(r.stdout, /^OK +apns: push none/m);
});

test("doctor: a 0600 key loads and signs; a key wider than 0600 FAILS with the fix", (t) => {
  const dir = tempDir(t);
  const ok = cli(["doctor"], testEnv(dir, APNS(key(dir, 0o600))));
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /^OK +apns: key_id=TESTKEYID1 loads and signs$/m);
  const dir2 = tempDir(t);
  const bad = cli(["doctor"], testEnv(dir2, APNS(key(dir2, 0o644))));
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /^FAIL apns: .* is mode 644; it must be 600 \(chmod 600 .*\) -> fix the key file, then restart$/m);
});

test("doctor: WARN for an ntfy.sh topic without UPLINK_NTFY_TOKEN; OK with the token", (t) => {
  const yaml = "version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: 'https://ntfy.sh/uplink-test-topic', events: [question]}\n";
  const w = cli(["doctor"], testEnv(tempDir(t), {}, yaml));
  assert.equal(w.code, 0, "a WARN does not fail");
  assert.match(w.stdout, /^WARN notifier phone: an ntfy\.sh topic without UPLINK_NTFY_TOKEN/m);
  const ok = cli(["doctor"], testEnv(tempDir(t), { UPLINK_NTFY_TOKEN: "tk_test" }, yaml));
  assert.match(ok.stdout, /^OK +notifier phone: ntfy configured$/m);
});

test("doctor WARNs when every remote request comes from the Docker bridge gateway (R13 then has one bucket)", async (t) => {
  const { startApp, stubRes } = await import("./helpers.ts");
  const { route, notePeer } = await import("../src/server.ts");
  const { bridgeCheck, doctor: runDoctor } = await import("../src/s4-cli.ts");
  const { defaultGateway } = await import("../src/net.ts");
  assert.equal(
    defaultGateway("Iface\tDestination\tGateway\tFlags\n eth0\t0000FEA9\t00000000\t0001\neth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"),
    "172.18.0.1",
  );
  assert.equal(defaultGateway("Iface\tDestination\tGateway\n"), null);
  const app = await startApp(t);
  const ctx: import("../src/server.ts").AppContext = { config: app.config, store: app.store, log: () => {}, startedAt: 0, gateway: "172.18.0.1" };
  const hit = (remoteAddress: string) => {
    const { res } = stubRes();
    route({ socket: { remoteAddress }, headers: {}, method: "GET", url: "/health", resume() {} } as never, res, ctx);
  };
  assert.equal(bridgeCheck(app.store).level, "OK", "nothing seen yet");
  hit("127.0.0.1"); // the healthcheck: loopback is not counted
  hit("::ffff:172.18.0.1");
  const w = bridgeCheck(app.store);
  assert.equal(w.level, "WARN");
  assert.match(w.text, /one rate-limit bucket/);
  assert.ok(runDoctor(app.config, app.store).some((c) => c.name === "peers" && c.level === "WARN"), "doctor shows it");
  // One request from another address (a host-network peer or a direct LAN client): OK.
  ctx.peerNotedAt = { gateway: 0, other: 0 };
  notePeer({ socket: { remoteAddress: "100.64.1.2" } } as never, ctx);
  assert.equal(bridgeCheck(app.store).level, "OK");
  // Two days later nothing is recent: OK.
  assert.equal(bridgeCheck(app.store, Date.now() + 2 * 86_400_000).level, "OK", "nothing recent at all");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

// Spec 1.3 (Node 24) and 2.3 (compose.yaml target content), read from the files that ship.

const root = new URL("../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");

test("runtime is Node 24 or newer, and package.json says so", () => {
  const major = Number(process.versions.node.split(".")[0]);
  assert.ok(major >= 24, `node ${process.versions.node}`);
  assert.equal((JSON.parse(read("package.json")) as { engines: { node: string } }).engines.node, ">=24");
  assert.match(read("Dockerfile"), /^FROM node:24-/m);
});

test("tsconfig: erasableSyntaxOnly and noEmit (type stripping, no build step)", () => {
  const ts = JSON.parse(read("tsconfig.json")) as { compilerOptions: Record<string, unknown> };
  assert.equal(ts.compilerOptions.erasableSyntaxOnly, true);
  assert.equal(ts.compilerOptions.noEmit, true);
});

test("compose.yaml: one service, host uid/gid, required .env, plain secrets mount, loopback port, healthcheck on UPLINK_PORT", () => {
  type Svc = Record<string, unknown> & { env_file: { path: string; required: boolean }[]; healthcheck: { test: string[] } };
  const c = parse(read("compose.yaml")) as { services: Record<string, Svc>; secrets?: unknown };
  assert.deepEqual(Object.keys(c.services), ["uplink"]);
  const s = c.services.uplink as Svc;
  assert.equal(s.user, "${UPLINK_UID}:${UPLINK_GID}");
  assert.deepEqual(s.env_file, [{ path: ".env", required: true }]);
  assert.equal(c.secrets, undefined, "no compose secrets (review B2)");
  assert.equal(s.secrets, undefined, "no compose secrets (review B2)");
  assert.deepEqual(s.volumes, ["./data:/data", "./config:/config:ro", "./secrets:/secrets:ro"]);
  assert.deepEqual(s.ports, ["127.0.0.1:${UPLINK_HOST_PORT:-8790}:${UPLINK_PORT:-8790}"]);
  assert.equal(s.read_only, true);
  assert.equal(s.image, "ghcr.io/erichexter/agent-uplink-server:${UPLINK_VERSION}");
  assert.equal((s.healthcheck as Record<string, unknown>).start_period, "20s");
  assert.equal((s.healthcheck as Record<string, unknown>).start_interval, "2s");
  const probe = s.healthcheck.test.join(" ");
  assert.match(probe, /process\.env\.UPLINK_PORT/);
  assert.doesNotMatch(probe, /127\.0\.0\.1:8790/, "port not hard-coded");
});

test("install.sh init runs a one-shot container as the host uid:gid", () => {
  const sh = read("install.sh");
  const runs = sh.split("\n").filter((l) => /docker run /.test(l));
  assert.ok(runs.length >= 1, "found the docker run lines");
  for (const l of runs) {
    assert.match(l, /-u "\$\(id -u\):\$\(id -g\)"/);
    assert.match(l, /-v "\$PWD:\/work"/);
    assert.match(l, /init --dir \/work/);
  }
  assert.doesNotMatch(sh, /docker compose run[^\n]* init\b/, "init is not the compose service (review B1)");
});

test("install.sh release version equals package.json version", () => {
  const m = /^UPLINK_RELEASE_VERSION=(\S+)$/m.exec(read("install.sh"));
  assert.ok(m, "found UPLINK_RELEASE_VERSION");
  assert.equal(m[1], (JSON.parse(read("package.json")) as { version: string }).version);
});

test("install.sh refuses to run as root, before it calls docker", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "uplink-fakebin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const marker = join(bin, "docker-called");
  writeFileSync(join(bin, "id"), '#!/bin/sh\n[ "$1" = "-u" ] && echo 0 && exit 0\necho 0\n');
  writeFileSync(join(bin, "docker"), `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(join(bin, "id"), 0o755);
  chmodSync(join(bin, "docker"), 0o755);
  const script = new URL("install.sh", root).pathname;
  for (const args of [["init", "--public-url", "https://uplink.example.com", "--agent-remote", "no"], ["up"], []]) {
    const r = spawnSync("sh", [script, ...args], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /^install\.sh: do not run as root\. Add your user to the docker group/m);
  }
  assert.throws(() => readFileSync(marker), "docker was never called");
});

test("install.sh doctor: container doctor, then the public URL from the host; FAIL when the public URL looks direct", async (t) => {
  const { copyFileSync } = await import("node:fs");
  const work = mkdtempSync(join(tmpdir(), "uplink-doctor-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bin = join(work, "bin");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bin);
  copyFileSync(new URL("install.sh", root).pathname, join(work, "install.sh"));
  writeFileSync(join(bin, "id"), '#!/bin/sh\necho 1000\n');
  writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "OK   config: (fake container doctor)"\n');
  // Fake curl: the status code for -w, else the health body.
  writeFileSync(join(bin, "curl"), '#!/bin/sh\ncase "$*" in *"-w"*) printf "%s" "$FAKE_CODE" ;; *) if [ -n "$FAKE_DOWN" ]; then exit 7; fi; printf \'{"status":"ok","version":"0.1.0"}\' ;; esac\n');
  for (const f of ["id", "docker", "curl"]) chmodSync(join(bin, f), 0o755);
  const run = (env: Record<string, string>, localOnly = "true") => {
    writeFileSync(join(work, ".env"), `UPLINK_PUBLIC_URL='https://uplink.example.com'\nUPLINK_AGENT_ROUTES_LOCAL_ONLY='${localOnly}'\n`);
    return spawnSync("sh", [join(work, "install.sh"), "doctor"], { env: { PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: "utf8" });
  };
  const ok = run({ FAKE_CODE: "403" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^OK +public: https:\/\/uplink\.example\.com\/health answers/m);
  assert.match(ok.stdout, /^OK +proxy: requests through the public URL are seen as proxied/m);
  const direct = run({ FAKE_CODE: "401" });
  assert.equal(direct.status, 1);
  assert.match(direct.stdout, /^FAIL proxy: requests through the public URL look direct/m);
  const down = run({ FAKE_CODE: "403", FAKE_DOWN: "1" });
  assert.equal(down.status, 1);
  assert.match(down.stdout, /^FAIL public:/m);
  const remote = run({ FAKE_CODE: "401" }, "false");
  assert.equal(remote.status, 0, "local-only off: no proxy check");
  assert.doesNotMatch(remote.stdout, /proxy:/);
});

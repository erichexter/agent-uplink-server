import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { chmodSync } from "node:fs";
import { runCli, type Io } from "../src/cli.ts";
import { cli, tempDir, testEnv } from "./helpers.ts";

// Spec 2.2 and 8.1 "install/init". The uid 4242 run and `compose up` before init are in
// test/install/init-as-uid.sh (they need Docker).

const URL_OK = "https://uplink.example.com";

function initArgs(dir: string, extra: string[] = []): string[] {
  return ["init", "--dir", dir, "--public-url", URL_OK, "--agent-remote", "no", ...extra];
}

function mode(p: string): number {
  return statSync(p).mode & 0o777;
}

function readEnvFile(p: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)='([^']*)'$/.exec(line);
    if (m && m[1]) out[m[1]] = m[2] ?? "";
  }
  return out;
}

test("empty folder: init makes every file with the right mode and owner", (t) => {
  const dir = tempDir(t);
  const r = cli(initArgs(dir), { PATH: process.env.PATH, UPLINK_IMAGE_VERSION: "9.9.9-test" });
  assert.equal(r.code, 0, r.stderr);
  const expected: [string, number][] = [
    [".env", 0o600],
    ["config", 0o700],
    ["config/uplink.yaml", 0o600],
    ["secrets", 0o700],
    ["data", 0o700],
  ];
  for (const [p, m] of expected) {
    const full = join(dir, p);
    assert.equal(mode(full).toString(8), m.toString(8), p);
    assert.equal(statSync(full).uid, process.getuid?.(), `${p} owner`);
    assert.equal(statSync(full).gid, process.getgid?.(), `${p} group`);
  }
  assert.deepEqual(readdirSync(dir).sort(), [".env", "config", "data", "secrets"], "nothing else was made");

  const env = readEnvFile(join(dir, ".env"));
  assert.deepEqual(Object.keys(env).sort(), [
    "UPLINK_AGENT_ROUTES_LOCAL_ONLY", "UPLINK_GID", "UPLINK_LINK_SECRET", "UPLINK_PUBLIC_URL", "UPLINK_UID", "UPLINK_VERSION",
  ]);
  assert.equal(env.UPLINK_UID, String(process.getuid?.()));
  assert.equal(env.UPLINK_GID, String(process.getgid?.()));
  assert.equal(env.UPLINK_PUBLIC_URL, URL_OK);
  assert.equal(env.UPLINK_VERSION, "9.9.9-test");
  assert.equal(env.UPLINK_AGENT_ROUTES_LOCAL_ONLY, "true");
  assert.equal(Buffer.from(env.UPLINK_LINK_SECRET ?? "", "base64url").length, 32);

  const yaml = parse(readFileSync(join(dir, "config/uplink.yaml"), "utf8")) as { places: unknown[]; version: number };
  assert.equal(yaml.version, 1);
  assert.deepEqual(yaml.places, []);
});

test("two inits make two different link secrets", (t) => {
  const a = tempDir(t);
  const b = tempDir(t);
  assert.equal(cli(initArgs(a), { PATH: process.env.PATH }).code, 0);
  assert.equal(cli(initArgs(b), { PATH: process.env.PATH }).code, 0);
  assert.notEqual(readEnvFile(join(a, ".env")).UPLINK_LINK_SECRET, readEnvFile(join(b, ".env")).UPLINK_LINK_SECRET);
});

test("--agent-remote yes turns local-only off", (t) => {
  const dir = tempDir(t);
  const r = cli(["init", "--dir", dir, "--public-url", URL_OK, "--agent-remote", "yes"], { PATH: process.env.PATH });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readEnvFile(join(dir, ".env")).UPLINK_AGENT_ROUTES_LOCAL_ONLY, "false");
});

test("second run keeps every file and prints kept <path>", (t) => {
  const dir = tempDir(t);
  assert.equal(cli(initArgs(dir), { PATH: process.env.PATH }).code, 0);
  const files = [".env", "config/uplink.yaml"];
  // The user edits a file between runs; init must not undo it.
  writeFileSync(join(dir, "config/uplink.yaml"), "version: 1\n# edited by the user\n");
  const before = files.map((f) => createHash("sha256").update(readFileSync(join(dir, f))).digest("hex"));
  const r = cli(["init", "--dir", dir, "--public-url", "https://other.example.com", "--agent-remote", "yes"], { PATH: process.env.PATH });
  assert.equal(r.code, 0, r.stderr);
  for (const p of [".env", "config/", "config/uplink.yaml", "secrets/", "data/"]) {
    assert.match(r.stdout, new RegExp(`^kept ${p.replace(".", "\\.")}$`, "m"), p);
  }
  assert.doesNotMatch(r.stdout, /^(wrote|made) /m);
  const after = files.map((f) => createHash("sha256").update(readFileSync(join(dir, f))).digest("hex"));
  assert.deepEqual(after, before);
});

test("init never writes through a symlink in place of .env", (t) => {
  const dir = tempDir(t);
  const target = join(tempDir(t), "elsewhere");
  symlinkSync(target, join(dir, ".env"));
  const r = cli(initArgs(dir), { PATH: process.env.PATH });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^kept \.env$/m);
  assert.throws(() => statSync(target), "the symlink target was not created");
});

test("init refuses anything but https://", (t) => {
  for (const url of ["http://uplink.example.com", "uplink.example.com", "ftp://uplink.example.com", "https://u:p@uplink.example.com"]) {
    const dir = tempDir(t);
    const r = cli(["init", "--dir", dir, "--public-url", url, "--agent-remote", "no"], { PATH: process.env.PATH });
    assert.equal(r.code, 1, url);
    assert.match(r.stderr, /^\[config\] FATAL public URL must/m, url);
    assert.deepEqual(readdirSync(dir), [], `${url}: nothing written`);
  }
});

test("not interactive and a flag missing: init stops with usage, writes nothing", (t) => {
  const dir = tempDir(t);
  const r = cli(["init", "--dir", dir, "--public-url", URL_OK], { PATH: process.env.PATH });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--agent-remote are required when init is not interactive/);
  assert.deepEqual(readdirSync(dir), []);
});

test("init keeps an existing folder and fills in what is missing", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "data"), { mode: 0o755 });
  const r = cli(initArgs(dir), { PATH: process.env.PATH });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^kept data\/$/m);
  assert.match(r.stdout, /^wrote \.env$/m);
});

test(".env values are single-quoted, one per line", (t) => {
  const dir = tempDir(t);
  assert.equal(cli(initArgs(dir), { PATH: process.env.PATH }).code, 0);
  const lines = readFileSync(join(dir, ".env"), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  assert.equal(lines.length, 6);
  for (const l of lines) assert.match(l, /^[A-Z_]+='[^'\n]*'$/, l);
});

test("a --public-url with a newline, tab, $, space or quote is refused; nothing is written", (t) => {
  const bad = [
    "https://uplink.example.com\nUPLINK_UID=0",
    "https://uplink.example.com\tx",
    "https://uplink.example.com/${HOME}",
    "https://uplink.example.com/a b",
    'https://uplink.example.com/"x',
    "https://uplink.example.com/'x",
  ];
  for (const url of bad) {
    const dir = tempDir(t);
    const r = cli(["init", "--dir", dir, "--public-url", url, "--agent-remote", "no"], { PATH: process.env.PATH });
    assert.equal(r.code, 1, JSON.stringify(url));
    assert.match(r.stderr, /^\[config\] FATAL public URL must use only/m, JSON.stringify(url));
    assert.deepEqual(readdirSync(dir), [], `${JSON.stringify(url)}: nothing written`);
  }
});

function fakeIo(uid: number | undefined, env: NodeJS.ProcessEnv = {}): { io: Io; err: string[]; out: string[] } {
  const err: string[] = [];
  const out: string[] = [];
  return {
    io: { out: (l) => out.push(l), err: (l) => err.push(l), env, interactive: false, ask: async () => "", uid, gid: uid },
    err,
    out,
  };
}

test("init as root (uid 0) is refused with one FATAL line; nothing is written", async (t) => {
  const dir = tempDir(t);
  const f = fakeIo(0);
  assert.equal(await runCli(initArgs(dir), f.io), 1);
  assert.deepEqual(f.err, ["[config] FATAL init must not run as root (uid 0). Run install.sh as your own user"]);
  assert.deepEqual(readdirSync(dir), []);
  // Positive control: the same call as a normal uid works.
  const ok = fakeIo(4242);
  assert.equal(await runCli(initArgs(dir), ok.io), 0, ok.err.join("\n"));
  assert.match(readFileSync(join(dir, ".env"), "utf8"), /^UPLINK_UID='4242'$/m);
});

test("serve as root (uid 0) is refused; UPLINK_UID=0 is refused", async (t) => {
  const dir = tempDir(t);
  // A bind address that is not on this host: if a root check is ever lost, serve fails at once instead of
  // listening forever.
  const f = fakeIo(0, testEnv(dir, { UPLINK_BIND: "203.0.113.1" }));
  assert.equal(await runCli(["serve"], f.io), 1);
  assert.deepEqual(f.err, ["[config] FATAL serve must not run as root (uid 0). Run install.sh as your own user"]);
  const g = fakeIo(4242, testEnv(dir, { UPLINK_UID: "0", UPLINK_BIND: "203.0.113.1" }));
  assert.equal(await runCli(["serve"], g.io), 1);
  assert.deepEqual(g.err, ["[config] FATAL UPLINK_UID must be 1..2147483647"]);
});

test("init in a folder this user cannot write: one line naming the owner, no stack trace", (t) => {
  if (process.getuid?.() === 0) return t.skip("root can write anywhere");
  const dir = tempDir(t);
  chmodSync(dir, 0o555); // tempDir removes it after the test (an empty folder needs no write bit)
  const r = cli(initArgs(dir), { PATH: process.env.PATH });
  assert.equal(r.code, 2);
  assert.match(r.stderr, new RegExp(`^uplink: ${dir} is owned by uid ${process.getuid?.()}; run install.sh as that user$`, "m"));
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

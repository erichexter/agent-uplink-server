import assert from "node:assert/strict";
import { test } from "node:test";
import { CHOICES_WARNING, PNG_REFUSED, setupLink, strictEncode } from "../src/s4-cli.ts";
import { cli, tempDir, testEnv } from "./helpers.ts";

// `uplink pair` with v1 links (spec 2.8, 2.9, 2.5 as amended).

function parseLink(link: string): Record<string, string> {
  assert.match(link, /^agentuplink:\/\/setup\?/);
  return Object.fromEntries(new URLSearchParams(link.slice("agentuplink://setup?".length)));
}

test("pair --print-link-only: the v1 link, in SetupLink.make order, nothing else", (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir, {}, "version: 1\nalerts: {default_choices: [Yes, No]}\n");
  const r = cli(["pair", "--name", "Test iPhone", "--print-link-only"], env);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  const link = lines[0] as string;
  const q = parseLink(link);
  assert.deepEqual(Object.keys(q), ["target", "url", "token", "tid", "push_url", "config", "choices"]);
  assert.deepEqual({ ...q, token: undefined }, {
    target: "owntracks", url: "https://uplink.example.com/location", token: undefined, tid: "au",
    push_url: "https://uplink.example.com/location/tracker/device", config: "https://uplink.example.com/location/tracker/config", choices: "Yes|No",
  });
  assert.match(q.token as string, /^upd_[A-Za-z0-9_-]{43}$/);
  assert.ok(!/[^A-Za-z0-9\-._~%=&:/?]/.test(link.slice("agentuplink://setup?".length)), "strict encoding");
});

test("strict encoding: only RFC 3986 unreserved characters stay", () => {
  assert.equal(strictEncode("a b&c=d+e/f~g.h_i-j"), "a%20b%26c%3Dd%2Be%2Ff~g.h_i-j");
  assert.equal(strictEncode("é"), "%C3%A9");
  assert.match(setupLink({ url: "https://x.example.com/location", token: "t", tid: "au", push_url: "p", config: "c", choices: [] }), /url=https%3A%2F%2Fx\.example\.com%2Flocation/);
});

test("pair: tid au for the first device; a second needs a free --tid; a used tid is refused", (t) => {
  const env = testEnv(tempDir(t));
  assert.equal(cli(["pair", "--name", "One", "--print-link-only"], env).code, 0);
  const second = cli(["pair", "--name", "Two", "--print-link-only"], env);
  assert.equal(second.code, 2);
  assert.match(second.stderr, /another device uses tid au; pass a free --tid/);
  const dup = cli(["pair", "--name", "Two", "--tid", "au", "--print-link-only"], env);
  assert.equal(dup.code, 2);
  const ok = cli(["pair", "--name", "Two", "--tid", "ip", "--print-link-only"], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(parseLink(ok.stdout.trim()).tid, "ip");
});

test("pair: QR in the terminal, the choices warning, --show-token prints the four manual values", (t) => {
  const env = testEnv(tempDir(t));
  const r = cli(["pair", "--name", "Test iPhone", "--show-token"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /[▀▄█]/, "a terminal QR code");
  assert.ok(r.stdout.includes(`warning: ${CHOICES_WARNING}`));
  for (const k of ["send URL:   https://uplink.example.com/location", "token:      upd_", "config URL: https://uplink.example.com/location/tracker/config", "push URL:   https://uplink.example.com/location/tracker/device"]) {
    assert.ok(r.stdout.includes(k), k);
  }
  const quiet = cli(["pair", "--name", "Other", "--tid", "x2"], env);
  assert.ok(!quiet.stdout.includes("token:      upd_"), "no --show-token: no token line");
});

test("pair --png is refused: no PNG of a long-lived device token, ever; no device is made", (t) => {
  const env = testEnv(tempDir(t));
  const r = cli(["pair", "--name", "Test iPhone", "--png", "/dev/shm/pair.png"], env);
  assert.equal(r.code, 2);
  assert.ok(r.stderr.includes(PNG_REFUSED), r.stderr);
  const list = cli(["device", "list"], env);
  assert.match(list.stdout, /no devices/);
});

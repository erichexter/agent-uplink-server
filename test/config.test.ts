import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { ConfigError, defaultFileConfig, loadConfig, parseEnv, parseFileConfig } from "../src/config.ts";
import { CONFIG_TEMPLATE } from "../src/init.ts";
import { cli, tempDir, testEnv } from "./helpers.ts";

// Spec 2.4 and 8.1 "config".

const BASE_ENV = { UPLINK_PUBLIC_URL: "https://uplink.example.com", UPLINK_UID: "1000", UPLINK_GID: "1000", UPLINK_LINK_SECRET: "A".repeat(43) };

function fatal(yamlText: string, env: NodeJS.ProcessEnv = BASE_ENV): string {
  try {
    parseFileConfig(parse(yamlText), env);
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`);
    return err.message;
  }
  assert.fail(`config was accepted:\n${yamlText}`);
}

test("defaults: the init template loads and equals the built-in defaults", () => {
  assert.deepEqual(parseFileConfig(parse(CONFIG_TEMPLATE), BASE_ENV), defaultFileConfig());
  // A minimal file gets every default.
  assert.deepEqual(parseFileConfig(parse("version: 1\n"), BASE_ENV), defaultFileConfig());
});

test("defaults: environment defaults from the 2.4 table", () => {
  const e = parseEnv(BASE_ENV);
  assert.equal(e.port, 8790);
  assert.equal(e.bind, "0.0.0.0");
  assert.equal(e.dataDir, "/data");
  assert.equal(e.configFile, "/config/uplink.yaml");
  assert.equal(e.apnsKeyFile, "/secrets/apns.p8");
  assert.equal(e.agentRoutesLocalOnly, true);
  assert.equal(e.trustProxy, true);
  assert.equal(e.hostDataDir, null);
});

test("env beats default; file beats default", () => {
  const e = parseEnv({ ...BASE_ENV, UPLINK_PORT: "18800", UPLINK_BIND: "127.0.0.1", UPLINK_AGENT_ROUTES_LOCAL_ONLY: "false" });
  assert.equal(e.port, 18800);
  assert.equal(e.bind, "127.0.0.1");
  assert.equal(e.agentRoutesLocalOnly, false);
  const f = parseFileConfig(parse("version: 1\npresence:\n  debounce_count: 5\n"), BASE_ENV);
  assert.equal(f.presence.debounce_count, 5);
  assert.equal(f.presence.home_radius_m, 250, "an unset key in a given section keeps its default");
});

test("required environment values", () => {
  for (const name of ["UPLINK_PUBLIC_URL", "UPLINK_UID", "UPLINK_GID"]) {
    const env: Record<string, string> = { ...BASE_ENV };
    delete env[name];
    assert.throws(() => parseEnv(env), new ConfigError(`${name} is required`));
  }
  // Fail closed: no link key, no start. The message names the fix.
  const noKey: Record<string, string> = { ...BASE_ENV };
  delete noKey.UPLINK_LINK_SECRET;
  assert.throws(() => parseEnv(noKey), new ConfigError("UPLINK_LINK_SECRET is required (./install.sh init writes it to .env)"));
});

test("bad environment values", () => {
  const cases: [Record<string, string>, string][] = [
    [{ UPLINK_PUBLIC_URL: "http://uplink.example.com" }, "UPLINK_PUBLIC_URL must be an https:// URL"],
    [{ UPLINK_PUBLIC_URL: "https://uplink.example.com/" }, "UPLINK_PUBLIC_URL must not end with /"],
    [{ UPLINK_PUBLIC_URL: "https://uplink.example.com/x?a=1" }, "UPLINK_PUBLIC_URL must use only A-Z a-z 0-9 . _ ~ : / % -"],
    [{ UPLINK_PUBLIC_URL: "https://uplink.example.com/x#top" }, "UPLINK_PUBLIC_URL must use only A-Z a-z 0-9 . _ ~ : / % -"],
    [{ UPLINK_PORT: "70000" }, "UPLINK_PORT must be 0..65535"],
    [{ UPLINK_UID: "-1" }, "UPLINK_UID must be 1..2147483647"],
    [{ UPLINK_UID: "0" }, "UPLINK_UID must be 1..2147483647"],
    [{ UPLINK_BIND: "localhost" }, "UPLINK_BIND must be an IP address"],
    [{ UPLINK_LINK_SECRET: "A".repeat(42) + "=" }, "UPLINK_LINK_SECRET must be 32 bytes, base64url"],
    [{ UPLINK_AGENT_ROUTES_LOCAL_ONLY: "yes" }, "UPLINK_AGENT_ROUTES_LOCAL_ONLY must be true or false"],
    [{ UPLINK_LINK_SECRET: "short" }, "UPLINK_LINK_SECRET must be 32 bytes, base64url"],
  ];
  for (const [extra, msg] of cases) {
    assert.throws(() => parseEnv({ ...BASE_ENV, ...extra }), new ConfigError(msg), msg);
  }
});

test("each bad field gives its FATAL line", () => {
  const place = (extra: string) => `version: 1\nplaces:\n  - {id: home, name: Home, lat: 30, lon: -97, radius: 250${extra}}\n`;
  const cases: [string, string][] = [
    ["version: 2\n", "version must be 1"],
    ["version: 1\nbogus: 1\n", "bogus is not a known setting"],
    ["version: 1\npresence:\n  colour: red\n", "presence.colour is not a known setting"],
    [
      "version: 1\nplaces:\n  - {id: a, name: A, lat: 1, lon: 1, radius: 250}\n  - {id: b, name: B, lat: 1, lon: 1, radius: 250}\n  - {id: c, name: C, lat: 1, lon: 1, radius: 50}\n",
      "places[2].radius must be 100..5000",
    ],
    [place("").replace("radius: 250", "radius: 5001"), "places[0].radius must be 100..5000"],
    [place("").replace("id: home", "id: Home!"), "places[0].id must match ^[a-z0-9_-]{1,64}$"],
    [place("").replace("lat: 30", "lat: 91"), "places[0].lat must be -90..90"],
    [place("").replace("lon: -97", "lon: 181"), "places[0].lon must be -180..180"],
    [place("").replace("name: Home", "name: ''"), "places[0].name must be text of 1..80 characters"],
    [
      "version: 1\nplaces:\n  - {id: a, name: A, lat: 1, lon: 1, radius: 250, home: true}\n  - {id: b, name: B, lat: 1, lon: 1, radius: 250, home: true}\n",
      "places[1].home at most one place has home: true",
    ],
    ["version: 1\nplaces:\n  - {id: a, name: A, lat: 1, lon: 1, radius: 250}\n  - {id: a, name: B, lat: 1, lon: 1, radius: 250}\n", "places[1].id must be unique"],
    ["version: 1\nbeacons:\n  - {id: b, name: B, uuid: not-a-uuid}\n", "beacons[0].uuid must be text of 36..36 characters"],
    ["version: 1\nintervals: {snapshot_s: 10}\n", "intervals.snapshot_s must be 300..86400"],
    ["version: 1\nalerts:\n  default_choices: [a, b, c, d, e]\n", "alerts.default_choices must have at most 4 items"],
    ["version: 1\nalerts:\n  default_choices: ['" + "x".repeat(41) + "']\n", "alerts.default_choices[0] must be text of 1..40 characters"],
    ["version: 1\nalerts:\n  default_choices: ['a|b']\n", "alerts.default_choices[0] must not contain |"],
    ["version: 1\npairing: {link_version: 3}\n", "pairing.link_version must be one of 1, 2"],
    ["version: 1\napprovals: {trust_mode: none}\n", "approvals.trust_mode must be one of shared-host, separate-host"],
    ["version: 1\napprovals: {biometric_min_risk: extreme}\n", "approvals.biometric_min_risk must be one of low, medium, high"],
    ["version: 1\napprovals:\n  policy:\n    - {action_key_prefix: 'Money', min_risk: high}\n", "approvals.policy[0].action_key_prefix must match ^[a-z0-9_.:-]{1,64}$"],
    ["version: 1\nagents: {default_offline_after_min: 0}\n", "agents.default_offline_after_min must be 1..1440"],
    ["version: 1\nuploads: {max_total_mb: 0}\n", "uploads.max_total_mb must be 1..1048576"],
    ["version: 1\nretention: {location_days: 0}\n", "retention.location_days must be 1..3650"],
    ["version: 1\nbackup: {daily_at: '25:00'}\n", "backup.daily_at must match ^([01]\\d|2[0-3]):[0-5]\\d$"],
    ["version: 1\npresence:\n  home_ssids: ['" + "é".repeat(17) + "']\n", "presence.home_ssids[0] must be at most 32 bytes"],
  ];
  assert.ok(cases.length >= 20, "completeness: at least 20 bad-field cases");
  for (const [yamlText, msg] of cases) assert.equal(fatal(yamlText), msg);
});

test("webhook without its secret is refused", () => {
  const y = "version: 1\nwebhooks:\n  - {name: bot, url: 'https://hooks.example.com/in', events: ['*']}\n";
  assert.equal(fatal(y), "webhooks[0] needs UPLINK_WEBHOOK_SECRET_BOT in .env (make one: uplink webhook secret bot)");
  // A secret of 31 characters is refused; the text names the variable, never the value.
  const short = "s".repeat(31);
  let msg = "";
  try {
    parseFileConfig(parse(y), { ...BASE_ENV, UPLINK_WEBHOOK_SECRET_BOT: short });
  } catch (e) {
    msg = (e as Error).message;
  }
  assert.match(msg, /UPLINK_WEBHOOK_SECRET_BOT must be at least 32 characters/);
  assert.ok(!msg.includes(short), "the secret is not in the error text");
  // Positive control: 32 characters load.
  const ok = parseFileConfig(parse(y), { ...BASE_ENV, UPLINK_WEBHOOK_SECRET_BOT: "s".repeat(32) });
  assert.equal(ok.webhooks[0]?.name, "bot");
  assert.deepEqual(ok.webhooks[0]?.scopes, [], "no scope by default");
});

test("webhook scopes: location.received needs the location scope; unknown scope refused", () => {
  const env = { ...BASE_ENV, UPLINK_WEBHOOK_SECRET_W: "s".repeat(32) };
  const hook = (rest: string) => `version: 1\nwebhooks:\n  - {name: w, url: 'https://h.example.com', ${rest}}\n`;
  assert.equal(fatal(hook("events: [location.received]"), env), "webhooks[0].events location.received needs scopes: [location]");
  assert.equal(fatal(hook("events: [test.ping], scopes: [uploads]"), env), "webhooks[0].scopes[0] must be one of location, health, inbox");
  const ok = parseFileConfig(parse(hook("events: [location.received], scopes: [location]")), env);
  assert.deepEqual(ok.webhooks[0]?.scopes, ["location"]);
});

test("webhook http:// to a public host is refused; loopback and 100.64/10 are allowed", () => {
  const env = { ...BASE_ENV, UPLINK_WEBHOOK_SECRET_W: "s".repeat(32) };
  const hook = (url: string) => `version: 1\nwebhooks:\n  - {name: w, url: '${url}', events: [test.ping]}\n`;
  for (const url of ["http://hooks.example.com/in", "http://localhost:18801/in", "http://127.0.0.1.nip.io/in", "http://8.8.8.8/in", "http://100.128.0.1/in", "http://192.168.1.10/in", "ftp://hooks.example.com/"]) {
    assert.equal(fatal(hook(url), env), "webhooks[0].url must be https, or http to loopback or 100.64.0.0/10", url);
  }
  for (const url of ["https://hooks.example.com/in", "http://127.0.0.1:18801/in", "http://100.64.0.7:18801/in", "http://[::1]:18801/in"]) {
    assert.equal(parseFileConfig(parse(hook(url)), env).webhooks.length, 1, url);
  }
  assert.equal(fatal("version: 1\nwebhooks:\n  - {name: w, url: 'https://h.example.com', events: [nope]}\n", env), "webhooks[0].events[0] is not a known event");
});

test("notifier: ntfy URL follows the webhook rule; events come from the spec 3.10 list", () => {
  const ntfy = (url: string, events = "[question]") => `version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: '${url}', events: ${events}}\n`;
  for (const url of ["http://ntfy.example.com/uplink-test", "http://8.8.8.8/t", "http://192.168.1.10/t"]) {
    assert.equal(fatal(ntfy(url)), "notifiers[0].url must be https, or http to loopback or 100.64.0.0/10", url);
  }
  for (const url of ["https://ntfy.example.com/uplink-test", "http://127.0.0.1:18799/t", "http://100.64.0.9/t"]) {
    assert.equal(parseFileConfig(parse(ntfy(url)), BASE_ENV).notifiers.length, 1, url);
  }
  assert.equal(
    fatal(ntfy("https://ntfy.example.com/t", "[question, approval.decided]")),
    "notifiers[0].events[1] must be one of approval.requested, question, agent.offline, security, ask.answered",
  );
  const all = parseFileConfig(parse(ntfy("https://ntfy.example.com/t", "[approval.requested, question, agent.offline, security]")), BASE_ENV);
  assert.equal(all.notifiers[0]?.events.length, 4);
});

test("notifier: unknown type is refused; pushover needs its credentials", () => {
  assert.equal(
    fatal("version: 1\nnotifiers:\n  - {name: phone, type: telegram, events: [question]}\n"),
    "notifiers[0].type must be one of ntfy, pushover",
  );
  assert.equal(
    fatal("version: 1\nnotifiers:\n  - {name: backup, type: pushover, events: [approval.requested]}\n"),
    "notifiers[0] needs UPLINK_PUSHOVER_USER and UPLINK_PUSHOVER_TOKEN in .env",
  );
  const ok = parseFileConfig(parse("version: 1\nnotifiers:\n  - {name: phone, type: ntfy, url: 'https://ntfy.example.com/uplink-test', events: [question]}\n"), BASE_ENV);
  assert.equal(ok.notifiers[0]?.include_summary, false, "include_summary defaults to false");
});

test("a bad config stops `serve` with one [config] FATAL line", (t) => {
  const dir = tempDir(t);
  const env = testEnv(dir, {}, "version: 1\nplaces:\n  - {id: a, name: A, lat: 1, lon: 1, radius: 99}\n");
  const r = cli(["serve"], env);
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim(), "[config] FATAL places[0].radius must be 100..5000");
});

test("loadConfig reads the file named by UPLINK_CONFIG_FILE", (t) => {
  const dir = tempDir(t);
  const c = loadConfig(testEnv(dir, {}, "version: 1\nalerts: {default_choices: [Yes, No]}\n"));
  assert.deepEqual(c.file.alerts.default_choices, ["Yes", "No"]);
  assert.throws(() => loadConfig(testEnv(dir, { UPLINK_CONFIG_FILE: `${dir}/missing.yaml` })), /cannot be read/);
});

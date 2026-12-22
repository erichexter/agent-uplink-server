import { createInterface } from "node:readline/promises";
import { clearLease, RESTORE_HOWTO, runBackup, runRestore, RestoreError, touchLease } from "./backup.ts";
import { statSync } from "node:fs";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { dbPath, openDb } from "./db.ts";
import { normalizePublicUrl, parsePushChoice, parseYesNo, PUSH_NEXT, PUSH_QUESTION, runInit } from "./init.ts";
import { resetPresence } from "./presence.ts";
import { runRetention } from "./retention.ts";
import { OutboxWorker } from "./outbox.ts";
import { Pusher, pushSecurityAlerts, undeliveredLine, undeliveredSummary } from "./push.ts";
import { pushStatus, relayOnLine, WARN_BEFORE_S } from "./relay.ts";
import { auditVerify, pairV2 } from "./s6-cli.ts";
import { pairEarshot } from "./s8-cli.ts";
import { startSweeper } from "./sweeper.ts";
import { importLegacy } from "./import-legacy.ts";
import { webhookDead, webhookReplay, webhookSecret, webhookTest } from "./s5-cli.ts";
import { doctor, formatCheck, notifierTest, pair, PNG_REFUSED, pushTest, S4UsageError } from "./s4-cli.ts";
import { createApp } from "./server.ts";
import { Store, StoreError } from "./store.ts";
import { DEFAULT_AGENT_SCOPES, isDeviceScope, parseScopes, ScopeError, type Scope } from "./tokens.ts";
import { silentLogger, stdoutLogger } from "./util.ts";
import { SERVER_VERSION } from "./version.ts";
import { keyFp } from "./keys.ts";
import { diagnosticsCounts } from "./diagnostics.ts";

// Spec 2.9, the S1 part: serve, init, agent add/set/list/revoke/rotate, device list/revoke, backup, restore.

export type Io = {
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  ask: (question: string) => Promise<string>;
  /** The process uid and gid (undefined where the platform has none). */
  uid: number | undefined;
  gid: number | undefined;
};

/** Never run as root (review Major 1). */
function refuseRoot(io: Io, what: string): void {
  if (io.uid === undefined) throw new ConfigError(`${what} cannot read the process uid`);
  if (io.uid === 0) throw new ConfigError(`${what} must not run as root (uid 0). Run install.sh as your own user`);
}

class UsageError extends Error {}

const USAGE = `usage: uplink <command>
  serve
  init --dir <path> [--public-url <url>] [--agent-remote yes|no] [--push direct|relay|none]
  agent add <name> [--scopes <list>] [--monitor] [--offline-after <min>]
  agent set <name> [--scopes <list>] [--monitor|--no-monitor] [--offline-after <min>]
  agent list | agent revoke <name> | agent rotate <name> | agent scope <name> add|remove <scope>
  device list | device revoke <id> | device pack <name|id> on|off | device scope <name|id> upload|diagnostics on|off
  backup | restore <file>
  reset-presence
  pair --name <text> [--tid <t>] [--show-token] [--print-link-only] [--png <tmpfs path>]   (--png: v2 links only)
  pair --upgrade <device_id> | pair --rekey-bio <device_id> | pair --recover [--name <text>]   (v2 links)
  pair --app earshot --name <agent name> [--v1] [--show-token] [--print-link-only]   (v2 link; --v1: token link)
  audit verify
  status                              (devices, agents, and security alerts that reached no Uplink device)
  push-test [--device <id>] | notifier test <name> | doctor
  import-legacy [--dry-run] [--devices <file>] [--alerts <file>] [--answers <file>] [--location <file>]
                [--device-token-env <VAR> --device-name <text> --tid <t>]
  webhook secret <name> | webhook test <name> | webhook dead [--name <hook>] | webhook replay <evt_id> [--name <hook>]`;

type Parsed = { positional: string[]; flags: Map<string, string | true> };

/** Strict flag parser: exact names only, no abbreviations. `valueFlags` take one value. */
function parseArgs(args: string[], valueFlags: string[], boolFlags: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (flags.has(name)) throw new UsageError(`--${name} given twice`);
    if (valueFlags.includes(name)) {
      const v = eq >= 0 ? a.slice(eq + 1) : args[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      flags.set(name, v);
    } else if (boolFlags.includes(name) && eq < 0) {
      flags.set(name, true);
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  return { positional, flags };
}

function strFlag(p: Parsed, name: string): string | undefined {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function offlineAfter(v: string): number {
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 1440) throw new UsageError("--offline-after must be 1..1440");
  return Number(v);
}

function openStore(config: Config): Store {
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  store.attachAudit(config.env.dataDir); // the audit file copy catches up (5.12)
  return store;
}

/** Push the security alerts a CLI command stored (5.12), before the process ends. Notifier messages wait in the outbox. */
async function flushAlerts(config: Config, store: Store): Promise<void> {
  const ids = store.drainAlerts();
  if (ids.length === 0) return;
  const pusher = new Pusher(store.db, config, silentLogger);
  try {
    await pushSecurityAlerts(pusher, store, ids, silentLogger);
  } finally {
    pusher.close();
  }
}

async function cmdInit(args: string[], io: Io): Promise<number> {
  const p = parseArgs(args, ["dir", "public-url", "agent-remote", "push"], []);
  if (p.positional.length) throw new UsageError(`unexpected argument ${p.positional[0]}`);
  const dir = strFlag(p, "dir");
  if (!dir) throw new UsageError("--dir is required");
  let url = strFlag(p, "public-url");
  let remote = strFlag(p, "agent-remote");
  if ((url === undefined || remote === undefined) && !io.interactive)
    throw new UsageError("--public-url and --agent-remote are required when init is not interactive");
  if (url === undefined) url = await io.ask("Public URL of this server (https://...): ");
  if (remote === undefined) remote = await io.ask("Will your agent run on another machine? (yes/no) [no]: ");
  // Not interactive and no --push: no UPLINK_PUSH line (the behavior before relay mode: direct when the key is set).
  let pushIn = strFlag(p, "push");
  if (pushIn === undefined && io.interactive) pushIn = await io.ask(PUSH_QUESTION);
  const publicUrl = normalizePublicUrl(url);
  const agentRemote = parseYesNo(remote, "--agent-remote");
  const push = pushIn === undefined ? undefined : parsePushChoice(pushIn);
  refuseRoot(io, "init");
  const uid = io.uid as number;
  const gid = io.gid ?? uid;
  const version = io.env.UPLINK_IMAGE_VERSION || SERVER_VERSION;
  let r;
  try {
    r = runInit({ dir, publicUrl, agentRemote, uid, gid, version, push });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      let owner = "another user";
      try {
        owner = `uid ${statSync(dir).uid}`;
      } catch {
        // keep the generic text
      }
      throw new UsageError(`${dir} is owned by ${owner}; run install.sh as that user`);
    }
    throw err;
  }
  for (const line of r.lines) io.out(line);
  if (push !== undefined) io.out(PUSH_NEXT[push]);
  io.out(`owner ${uid}:${gid}. Next: ./install.sh up`);
  return 0;
}

function printAgentToken(io: Io, name: string, token: string, scopes: Scope[]): void {
  io.out(`agent ${name}: scopes ${scopes.join(",")}`);
  io.out(`token: ${token}`);
  io.out("The token is shown once. The server keeps only its hash.");
}

async function cmdAgent(args: string[], io: Io): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    switch (sub) {
      case "add": {
        const p = parseArgs(rest, ["scopes", "offline-after"], ["monitor"]);
        const name = p.positional[0];
        if (!name || p.positional.length > 1) throw new UsageError("agent add <name>");
        const scopesFlag = strFlag(p, "scopes");
        const scopes = scopesFlag === undefined ? DEFAULT_AGENT_SCOPES : parseScopes(scopesFlag);
        const oa = strFlag(p, "offline-after");
        const offline = oa === undefined ? config.file.agents.default_offline_after_min : offlineAfter(oa);
        const token = store.addAgent(name, scopes, p.flags.has("monitor"), offline);
        printAgentToken(io, name, token, scopes);
        return 0;
      }
      case "scope": {
        const [name, op, scope] = rest;
        if (!name || (op !== "add" && op !== "remove") || !scope || rest.length > 3) throw new UsageError("agent scope <name> add|remove <scope>");
        const [s] = parseScopes(scope);
        const r = store.changeAgentScope(name, s as Scope, op === "add");
        io.out(r.changed ? `agent ${name}: scopes ${r.scopes.join(",")}` : `agent ${name}: no change (scopes ${r.scopes.join(",")})`);
        return 0;
      }
      case "set": {
        const p = parseArgs(rest, ["scopes", "offline-after"], ["monitor", "no-monitor"]);
        const name = p.positional[0];
        if (!name || p.positional.length > 1) throw new UsageError("agent set <name>");
        if (p.flags.has("monitor") && p.flags.has("no-monitor")) throw new UsageError("--monitor and --no-monitor together");
        if (p.flags.size === 0) throw new UsageError("agent set needs --scopes, --monitor, --no-monitor or --offline-after");
        const scopesFlag = strFlag(p, "scopes");
        const oa = strFlag(p, "offline-after");
        const changes: { scopes?: Scope[]; monitored?: boolean; offlineAfterMin?: number } = {};
        if (scopesFlag !== undefined) changes.scopes = parseScopes(scopesFlag);
        if (p.flags.has("monitor")) changes.monitored = true;
        if (p.flags.has("no-monitor")) changes.monitored = false;
        if (oa !== undefined) changes.offlineAfterMin = offlineAfter(oa);
        store.setAgent(name, changes);
        io.out(`agent ${name} changed`);
        return 0;
      }
      case "list": {
        if (rest.length) throw new UsageError("agent list takes no arguments");
        const agents = store.listAgents();
        if (agents.length === 0) io.out("no agents");
        for (const a of agents) {
          io.out(
            `${a.name}\tscopes=${a.scopes ? a.scopes.join(",") : "(revoked)"}\tmonitored=${a.monitored === 1}` +
              `\toffline_after_min=${a.offline_after_min}\tstate=${a.state}\tlast_activity_at=${a.last_activity_at ?? "-"}`,
          );
        }
        return 0;
      }
      case "revoke": {
        const name = rest[0];
        if (!name || rest.length > 1) throw new UsageError("agent revoke <name>");
        const n = store.revokeAgent(name);
        io.out(`agent ${name}: ${n} token(s) revoked`);
        return 0;
      }
      case "rotate": {
        const name = rest[0];
        if (!name || rest.length > 1) throw new UsageError("agent rotate <name>");
        const token = store.rotateAgent(name);
        const view = store.listAgents().find((a) => a.name === name);
        printAgentToken(io, name, token, view?.scopes ?? DEFAULT_AGENT_SCOPES);
        io.out("The old token no longer works.");
        return 0;
      }
      default:
        throw new UsageError("agent add|set|list|revoke|rotate|scope");
    }
  } finally {
    await flushAlerts(config, store);
    store.db.close();
  }
}

async function cmdDevice(args: string[], io: Io): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    if (sub === "list") {
      if (rest.length) throw new UsageError("device list takes no arguments");
      const devices = store.listDevices();
      if (devices.length === 0) io.out("no devices");
      for (const d of devices) {
        io.out(
          `${d.id}\tname=${d.name}\ttid=${d.tid ?? "-"}\tstate=${d.state}\tapproval_keys=${d.std_pub !== null}` +
            `\tkey_fp=${keyFp(d.std_pub) ?? "-"}\tpack=${d.pack_access === 1 ? "on" : "off"}\tscopes=${d.scopes?.join(",") || "-"}` +
            `\tlast_seen_at=${d.last_seen_at ?? "-"}`,
        );
      }
      return 0;
    }
    if (sub === "revoke") {
      const id = rest[0];
      if (!id || rest.length > 1) throw new UsageError("device revoke <id>");
      store.revokeDevice(id);
      io.out(`device ${id} revoked: token, push tokens and keys removed`);
      return 0;
    }
    if (sub === "pack") {
      const [who, mode] = rest;
      if (!who || (mode !== "on" && mode !== "off") || rest.length > 2) throw new UsageError("device pack <name|id> on|off");
      const r = store.setPackAccess(who, mode === "on");
      io.out(r.changed ? `device ${r.id} (${r.name}): pack access ${mode}` : `device ${r.id} (${r.name}): pack access was already ${mode}`);
      return 0;
    }
    if (sub === "scope") {
      const [who, scope, mode] = rest;
      if (!who || !scope || !isDeviceScope(scope) || (mode !== "on" && mode !== "off") || rest.length > 3)
        throw new UsageError("device scope <name|id> upload|diagnostics on|off");
      const r = store.setDeviceScope(who, scope, mode === "on");
      io.out(r.changed ? `device ${r.id} (${r.name}): scope ${scope} ${mode}` : `device ${r.id} (${r.name}): scope ${scope} was already ${mode}`);
      return 0;
    }
    throw new UsageError("device list|revoke|pack|scope");
  } finally {
    await flushAlerts(config, store);
    store.db.close();
  }
}

async function cmdBackup(args: string[], io: Io): Promise<number> {
  if (args.length) throw new UsageError("backup takes no arguments");
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    const r = runBackup(store.db, config.env.dataDir);
    io.out(`backup ${r.path}`);
    for (const f of r.removed) io.out(`removed old backup ${f}`);
    return 0;
  } finally {
    store.db.close();
  }
}

async function cmdRestore(args: string[], io: Io): Promise<number> {
  const file = args[0];
  if (!file || args.length > 1) throw new UsageError("restore <file>");
  const config = loadConfig(io.env);
  const r = runRestore(config.env.dataDir, file);
  io.out(`restored ${file} (schema ${r.schema}). Start the server: docker compose up -d`);
  io.out(RESTORE_HOWTO);
  return 0;
}

async function cmdResetPresence(args: string[], io: Io): Promise<number> {
  if (args.length) throw new UsageError("reset-presence takes no arguments");
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    resetPresence(store.db);
    io.out("presence cleared: status unknown, no last position, no learned home point");
    return 0;
  } finally {
    store.db.close();
  }
}

/** The retention job: once at start, then every hour (spec 3.8). An error is logged; the server keeps running. */
export const RETENTION_INTERVAL_MS = 3_600_000;

async function cmdPair(args: string[], io: Io): Promise<number> {
  const p = parseArgs(args, ["name", "tid", "png", "upgrade", "rekey-bio", "app"], ["show-token", "print-link-only", "recover", "v1"]);
  if (p.positional.length) throw new UsageError(`unexpected argument ${p.positional[0]}`);
  const name = strFlag(p, "name");
  const app = strFlag(p, "app");
  if (app !== undefined && app !== "earshot") throw new UsageError("--app takes earshot (or leave it out for Uplink)");
  if (app === undefined && p.flags.has("v1")) throw new UsageError("--v1 is for pair --app earshot");
  if (app !== undefined) {
    for (const f of ["tid", "png", "upgrade", "rekey-bio", "recover"]) if (p.flags.has(f)) throw new UsageError(`--${f} is not used with --app earshot`);
    if (!name) throw new UsageError("pair --app earshot --name <agent name>");
    const config = loadConfig(io.env);
    const store = openStore(config);
    try {
      await pairEarshot(config, store, { name, v1: p.flags.has("v1"), showToken: p.flags.has("show-token"), printLinkOnly: p.flags.has("print-link-only") }, io.out);
      await flushAlerts(config, store);
      return 0;
    } finally {
      store.db.close();
    }
  }
  const config = loadConfig(io.env);
  const v2 = config.file.pairing.link_version === 2;
  // No PNG of a long-lived device token, ever: a v1 link holds one (2.5 as amended).
  if (!v2 && p.flags.has("png")) throw new S4UsageError(PNG_REFUSED);
  if (!v2 && (p.flags.has("upgrade") || p.flags.has("rekey-bio") || p.flags.has("recover")))
    throw new S4UsageError("--upgrade, --rekey-bio and --recover make pair codes; they need pairing.link_version: 2");
  if (!v2 && !name) throw new UsageError("pair --name <text>");
  const store = openStore(config);
  try {
    if (!v2) {
      await pair(config, store, { name: name as string, tid: strFlag(p, "tid"), showToken: p.flags.has("show-token"), printLinkOnly: p.flags.has("print-link-only") }, io.out);
      await flushAlerts(config, store);
      return 0;
    }
    if (!name && !p.flags.has("upgrade") && !p.flags.has("rekey-bio") && !p.flags.has("recover")) throw new UsageError("pair --name <text>");
    await pairV2(config, store, {
      name, tid: strFlag(p, "tid"), showToken: p.flags.has("show-token"), printLinkOnly: p.flags.has("print-link-only"),
      png: strFlag(p, "png"), upgrade: strFlag(p, "upgrade"), rekeyBio: strFlag(p, "rekey-bio"), recover: p.flags.has("recover"),
    }, io.out, { uid: io.uid ?? -1, wait: io.interactive && !p.flags.has("print-link-only") });
    return 0;
  } finally {
    store.db.close();
  }
}

async function cmdAudit(args: string[], io: Io): Promise<number> {
  if (args[0] !== "verify" || args.length > 1) throw new UsageError("audit verify");
  const config = loadConfig(io.env);
  // Read only: no catch-up here, so verify sees the file as it is.
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  try {
    return auditVerify(store, config.env.dataDir, io.out);
  } finally {
    store.db.close();
  }
}

/** `uplink status`: a short summary, with the security alerts that reached no Uplink device. */
async function cmdStatus(args: string[], io: Io): Promise<number> {
  if (args.length) throw new UsageError("status takes no arguments");
  const config = loadConfig(io.env);
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  try {
    const now = Date.now();
    const ps = pushStatus(store.db, config, now);
    if (ps.mode === "direct" && ps.app === "off") io.out("push: direct, but the APNs key is not set: push is off");
    else io.out(`push: ${ps.mode}${ps.relay_url ? ` (${ps.relay_url})` : ""}`);
    if (ps.mode === "relay-ready") {
      io.out("relay-ready: the server calls the relay only for a device whose owner subscribed in the app (UPLINK_PUSH=off to stop)");
      if (ps.relay_on_for?.length === 0) io.out("relay: no calls (no device sent a ticket)");
      for (const d of ps.relay_on_for ?? []) io.out(relayOnLine(d.name));
      io.out(`devices with a valid relay ticket: ${ps.devices_with_ticket}`);
      const exp = ps.earliest_ticket_exp;
      if (!exp) io.out("earliest ticket expiry: none");
      else {
        const left = (Date.parse(exp) - now) / 1000;
        const soon = left < WARN_BEFORE_S ? "; WARN under 2 days: open the app to refresh it" : "";
        io.out(`earliest ticket expiry: ${exp} (in ${(left / 86_400).toFixed(1)} days${soon})`);
      }
    }
    for (const d of ps.polling) io.out(`polling: device ${d.name} (${d.device_id}): ${d.text}${d.until ? ` until ${d.until}` : ""}`);
    io.out(`devices active: ${store.countActiveDevices()}`);
    io.out(`agents: ${store.listAgents().length}`);
    const u = undeliveredSummary(store.db);
    io.out(`security alerts that reached no Uplink device: ${undeliveredLine(u)}`);
    if (u.newest) io.out(`newest: ${u.newest.at} alert ${u.newest.alert_id} (${u.newest.reason})`);
    const dg = diagnosticsCounts(store.db, now);
    io.out(`diagnostics logs: ${dg.stored} stored, ${dg.unacked} not acked, ${dg.last_24h} in the last 24 h (kept ${config.file.diagnostics.keep_days} days)`);
    // no agent gets the scope silently, so say when none can read the logs.
    if (!store.anyAgentHasScope("diagnostics")) io.out(`diagnostics: ${dg.stored} logs, no agent can read them (uplink agent scope <name> add diagnostics)`);
    return 0;
  } finally {
    store.db.close();
  }
}

async function cmdPushTest(args: string[], io: Io): Promise<number> {
  const p = parseArgs(args, ["device"], []);
  if (p.positional.length) throw new UsageError(`unexpected argument ${p.positional[0]}`);
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    return await pushTest(config, store, strFlag(p, "device"), io.out);
  } finally {
    store.db.close();
  }
}

async function cmdNotifier(args: string[], io: Io): Promise<number> {
  if (args[0] !== "test" || !args[1] || args.length > 2) throw new UsageError("notifier test <name>");
  return notifierTest(loadConfig(io.env), args[1], io.out);
}

async function cmdWebhook(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  const p = parseArgs(rest, ["name"], []);
  if (sub === "secret") {
    if (p.positional.length !== 1 || p.flags.size) throw new UsageError("webhook secret <name>");
    return webhookSecret(p.positional[0] as string, io.out); // no config, no store: nothing is read or written
  }
  if (sub !== "test" && sub !== "dead" && sub !== "replay") throw new UsageError("webhook secret|test|dead|replay");
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    if (sub === "test") {
      if (p.positional.length !== 1 || p.flags.size) throw new UsageError("webhook test <name>");
      return await webhookTest(config, store, p.positional[0] as string, io.out);
    }
    if (sub === "dead") {
      if (p.positional.length) throw new UsageError("webhook dead [--name <hook>]");
      return webhookDead(config, store, strFlag(p, "name"), io.out);
    }
    if (p.positional.length !== 1) throw new UsageError("webhook replay <evt_id> [--name <hook>]");
    return webhookReplay(config, store, p.positional[0] as string, strFlag(p, "name"), io.out);
  } finally {
    store.db.close();
  }
}

async function cmdImportLegacy(args: string[], io: Io): Promise<number> {
  const p = parseArgs(args, ["devices", "alerts", "answers", "location", "device-token-env", "device-name", "tid"], ["dry-run"]);
  if (p.positional.length) throw new UsageError(`unexpected argument ${p.positional[0]}`);
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    return importLegacy(store, {
      dryRun: p.flags.has("dry-run"),
      devices: strFlag(p, "devices"),
      alerts: strFlag(p, "alerts"),
      answers: strFlag(p, "answers"),
      location: strFlag(p, "location"),
      tokenEnv: strFlag(p, "device-token-env"),
      deviceName: strFlag(p, "device-name"),
      tid: strFlag(p, "tid"),
    }, io.env, io.out);
  } finally {
    store.db.close();
  }
}

async function cmdDoctor(args: string[], io: Io): Promise<number> {
  if (args.length) throw new UsageError("doctor takes no arguments");
  const config = loadConfig(io.env);
  const store = openStore(config);
  try {
    const checks = doctor(config, store);
    for (const c of checks) io.out(formatCheck(c));
    return checks.some((c) => c.level === "FAIL") ? 1 : 0;
  } finally {
    store.db.close();
  }
}

async function cmdServe(args: string[], io: Io): Promise<number> {
  if (args.length) throw new UsageError("serve takes no arguments");
  refuseRoot(io, "serve");
  const config = loadConfig(io.env); // UPLINK_UID=0 is refused here
  const store = openStore(config);
  stdoutLogger("config", "node:sqlite experimental");
  const push = new Pusher(store.db, config, stdoutLogger);
  const app = createApp({ config, store, log: stdoutLogger, startedAt: Date.now(), push });
  push.logMode(); // logs "apns on key_id=...", "relay on url=..." or why push is off, once at start
  const outbox = new OutboxWorker(store.db, config, stdoutLogger);
  outbox.start();
  const stopSweeper = startSweeper(store, stdoutLogger); // approvals expiry and pair-code PNGs, every 15 s (5.4)
  const dataDir = config.env.dataDir;
  touchLease(dataDir);
  const lease = setInterval(() => touchLease(dataDir), 10_000);
  lease.unref();
  const retention = () => {
    try {
      runRetention(store.db, config, stdoutLogger);
    } catch (err) {
      stdoutLogger("retention", `failed: ${(err as Error).message}`);
    }
  };
  retention();
  const retentionTimer = setInterval(retention, RETENTION_INTERVAL_MS);
  retentionTimer.unref();
  await new Promise<void>((resolve, reject) => {
    app.once("error", reject);
    app.listen(config.env.port, config.env.bind, () => resolve());
  });
  const addr = app.address();
  const port = typeof addr === "object" && addr ? addr.port : config.env.port;
  stdoutLogger("config", `listening on ${config.env.bind}:${port} version=${SERVER_VERSION}`);
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(lease);
      clearInterval(retentionTimer);
      stopSweeper();
      outbox.stop();
      push.close();
      app.close(() => resolve());
      app.closeAllConnections();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
  store.db.close();
  clearLease(dataDir);
  return 0;
}

export async function runCli(argv: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "serve":
        return await cmdServe(rest, io);
      case "init":
        return await cmdInit(rest, io);
      case "agent":
        return await cmdAgent(rest, io);
      case "device":
        return await cmdDevice(rest, io);
      case "backup":
        return await cmdBackup(rest, io);
      case "restore":
        return await cmdRestore(rest, io);
      case "reset-presence":
        return await cmdResetPresence(rest, io);
      case "pair":
        return await cmdPair(rest, io);
      case "push-test":
        return await cmdPushTest(rest, io);
      case "notifier":
        return await cmdNotifier(rest, io);
      case "doctor":
        return await cmdDoctor(rest, io);
      case "import-legacy":
        return await cmdImportLegacy(rest, io);
      case "webhook":
        return await cmdWebhook(rest, io);
      case "audit":
        return await cmdAudit(rest, io);
      case "status":
        return await cmdStatus(rest, io);
      case "help":
      case "--help":
      case undefined:
        io.out(USAGE);
        return cmd === undefined ? 2 : 0;
      default:
        throw new UsageError(`unknown command ${cmd}`);
    }
  } catch (err) {
    if (err instanceof ConfigError) {
      io.err(`[config] FATAL ${err.message}`);
      return 1;
    }
    if (err instanceof UsageError || err instanceof ScopeError || err instanceof S4UsageError) {
      io.err(`uplink: ${err.message}`);
      io.err(USAGE);
      return 2;
    }
    if (err instanceof RestoreError) {
      io.err(`uplink: ${err.message}`);
      if (!err.message.includes(RESTORE_HOWTO)) io.err(RESTORE_HOWTO);
      return 1;
    }
    if (err instanceof StoreError) {
      io.err(`uplink: ${err.message}`);
      return 1;
    }
    // Anything else: one line, no stack trace.
    const e = err as NodeJS.ErrnoException;
    io.err(`uplink: ${e.code ? `${e.code} ` : ""}${e.message ?? String(err)}`);
    return 1;
  }
}

export function processIo(): Io {
  return {
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
    env: process.env,
    interactive: Boolean(process.stdin.isTTY),
    uid: process.getuid?.(),
    gid: process.getgid?.(),
    ask: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(q);
      } finally {
        rl.close();
      }
    },
  };
}

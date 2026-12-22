import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, lstatSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { checkPublicUrl, ConfigError, type PushSetting } from "./config.ts";

// Spec 2.2: `uplink init --dir /work`, run as the host uid inside a one-shot container.
// Writes .env (0600), config/uplink.yaml, secrets/ (0700) and data/ (0700). Never overwrites a file.

export const CONFIG_TEMPLATE = `# Uplink Server configuration (spec 2.4). No token, key or secret goes in this file.
version: 1
places: []                      # {id, name, lat, lon, radius (100..5000 m), home?}
beacons: []                     # {id, name, uuid, major?, minor?}, max 20
intervals: {}                   # {snapshot_s?: 300..86400, keepalive_s?: 300..86400}
presence:
  home_radius_m: 250
  learn_home_from_transition: true
  driving_speed_kmh: 15
  debounce_count: 2
  evidence_fresh_s: 2400
  home_ssids: []
  vehicle_bt_names: []
  stale_after_s: 21600
alerts:
  default_choices: []           # 0..4, each 1..40 chars. Goes into the setup link as choices=.
  push_budget:                  # per device, rolling windows
    per_hour: 30
    per_day: 200
    time_sensitive_per_hour: 10
  agent_alerts_per_hour: 120    # per agent; over it the tool call fails (rate_limited)
pairing:
  link_version: 1
approvals:
  default_expires_s: 3600
  max_expires_s: 604800
  biometric_min_risk: medium
  max_pending_per_agent: 20
  no_action_key_min_risk: medium
  policy:
    - {action_key_prefix: "money.", min_risk: high}
    - {action_key_prefix: "access.", min_risk: high}
    - {action_key_prefix: "release.", min_risk: high}
    - {action_key_prefix: "purchase.", min_risk: medium}
    - {action_key_prefix: "message.", min_risk: medium}
  trust_mode: shared-host
agents:
  default_offline_after_min: 90
  notify_recovery: true
  min_gap_between_offline_pushes_min: 30
uploads:
  max_total_mb: 2048
  per_device_daily_mb: 500
notifiers: []
# {name, url, events: [...] or ['*'], scopes: [location, health]}. Secret: uplink webhook secret <name>.
webhooks: []
retention:
  location_days: 30
  uploads_days: 90
  alerts_days: 365
backup:
  daily_at: "03:30"
`;

export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

export type InitOptions = {
  dir: string;
  publicUrl: string;
  agentRemote: boolean;
  uid: number;
  gid: number;
  version: string;
  linkSecret?: string; // tests only; default is 32 new random bytes
  /** UPLINK_PUSH. Not given: no line (direct when the APNs key is set, else off). */
  push?: PushSetting;
};

/**
 * The init question (relay spec v0.2). The default is 2, the server default without a key: the
 * relay is called only for a device whose owner subscribed and sent a ticket.
 */
export const PUSH_QUESTION = "Push: (1) your own Apple key (own build), (2) Uplink Relay (subscription), (3) none (polling) [2]: ";

/** 1|2|3, direct|relay-ready (or relay)|none (or off). Empty = 2. */
export function parsePushChoice(v: string): PushSetting {
  const s = v.trim().toLowerCase();
  if (s === "1" || s === "direct") return "direct";
  if (s === "" || s === "2" || s === "relay" || s === "relay-ready") return "relay-ready";
  if (s === "3" || s === "none" || s === "off") return "off";
  throw new ConfigError("--push must be direct, relay or none (1, 2 or 3)");
}

/** What to do next for each push choice (INSTALL.md section 5 has the table). */
export const PUSH_NEXT: Record<PushSetting, string> = {
  direct: "push: own Apple key. Put the .p8 key in secrets/apns.p8 (chmod 600) and set UPLINK_APNS_KEY_ID, UPLINK_APNS_TEAM_ID and UPLINK_APNS_BUNDLE_ID in .env (INSTALL.md section 5)",
  "relay-ready": "push: Uplink Relay. The server calls relay.hexception.com only for a device whose owner subscribes to Instant Alerts in the app",
  off: "push: none. The app checks for alerts when it runs (INSTALL.md section 5)",
};

export type InitResult = { lines: string[] };

/** Validate the URL the way init asks for it: https only. A trailing slash is removed. */
export function normalizePublicUrl(raw: string): string {
  const v = raw.trim().replace(/\/+$/, "");
  return checkPublicUrl(v, "public URL");
}

/** Parse --agent-remote yes|no. */
export function parseYesNo(v: string, name: string): boolean {
  const s = v.trim().toLowerCase();
  if (s === "yes" || s === "y") return true;
  if (s === "no" || s === "n" || s === "") return false;
  throw new ConfigError(`${name} must be yes or no`);
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Create a new file with an exact mode. O_EXCL: an existing file or symlink is never touched. */
function writeNew(path: string, text: string, mode: number): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fchmodSync(fd, mode); // exact mode, whatever the umask
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return true;
}

function makeDir(path: string, mode: number): boolean {
  try {
    mkdirSync(path, { mode });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  chmodSync(path, mode);
  return true;
}

export function envFileText(o: InitOptions): string {
  const secret = o.linkSecret ?? randomBytes(32).toString("base64url");
  // Single quotes: Compose takes the value literally (no ${...} interpolation). A value with a quote,
  // newline or other control character is refused, so no value can add a line.
  const q = (name: string, v: string) => {
    if (/['\x00-\x1f\x7f]/.test(v)) throw new ConfigError(`${name} has a character that .env cannot hold`);
    return `${name}='${v}'`;
  };
  return [
    "# Uplink Server environment. Made by `uplink init`. Keep this file private (mode 0600).",
    q("UPLINK_UID", String(o.uid)),
    q("UPLINK_GID", String(o.gid)),
    q("UPLINK_PUBLIC_URL", o.publicUrl),
    q("UPLINK_VERSION", o.version),
    q("UPLINK_AGENT_ROUTES_LOCAL_ONLY", o.agentRemote ? "false" : "true"),
    q("UPLINK_LINK_SECRET", secret),
    ...(o.push === undefined ? [] : [q("UPLINK_PUSH", o.push)]),
    "",
  ].join("\n");
}

export function runInit(o: InitOptions): InitResult {
  const st = statSync(o.dir);
  if (!st.isDirectory()) throw new ConfigError(`--dir ${o.dir} is not a folder`);
  const lines: string[] = [];
  const rel = (p: string) => p.slice(o.dir.length).replace(/^\//, "");

  const envPath = join(o.dir, ".env");
  lines.push(writeNew(envPath, envFileText(o), FILE_MODE) ? `wrote ${rel(envPath)}` : `kept ${rel(envPath)}`);

  const configDir = join(o.dir, "config");
  lines.push(makeDir(configDir, DIR_MODE) ? `made ${rel(configDir)}/` : `kept ${rel(configDir)}/`);
  const configFile = join(configDir, "uplink.yaml");
  lines.push(writeNew(configFile, CONFIG_TEMPLATE, FILE_MODE) ? `wrote ${rel(configFile)}` : `kept ${rel(configFile)}`);

  for (const name of ["secrets", "data"]) {
    const p = join(o.dir, name);
    lines.push(makeDir(p, DIR_MODE) ? `made ${name}/` : `kept ${name}/`);
  }
  if (!exists(join(o.dir, "compose.yaml"))) lines.push("note: compose.yaml is not in this folder");
  return { lines };
}

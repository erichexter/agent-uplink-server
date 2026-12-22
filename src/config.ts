import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { parse as parseYaml } from "yaml";

// Spec 2.4. Precedence: environment variable, then config/uplink.yaml, then the built-in default.
// A bad config stops the start with one line: `[config] FATAL <path> <rule>`.

export class ConfigError extends Error {}

function fail(path: string, rule: string): never {
  throw new ConfigError(`${path} ${rule}`);
}

type Obj = Record<string, unknown>;
type Risk = "low" | "medium" | "high";
const RISKS: readonly Risk[] = ["low", "medium", "high"];

export type Place = { id: string; name: string; lat: number; lon: number; radius: number; home: boolean };
export type Beacon = { id: string; name: string; uuid: string; major?: number; minor?: number };
/**
 * Hook scopes: `location` adds position data, `health` adds health values, `inbox` adds the text of
 * phone asks and their answers (3.12). Default: none.
 */
export const WEBHOOK_SCOPES = ["location", "health", "inbox"] as const;
export type WebhookScope = (typeof WEBHOOK_SCOPES)[number];
export type Webhook = { name: string; url: string; events: string[]; scopes: WebhookScope[] };
/** A webhook secret is at least 32 characters (`uplink webhook secret <name>` makes 43). */
export const WEBHOOK_SECRET_MIN = 32;
export type Notifier = {
  name: string;
  type: "ntfy" | "pushover";
  url: string | null;
  events: string[];
  include_summary: boolean;
  also_with_apns: boolean;
};

export type FileConfig = {
  version: 1;
  places: Place[];
  beacons: Beacon[];
  intervals: { snapshot_s?: number; keepalive_s?: number };
  presence: {
    home_radius_m: number;
    learn_home_from_transition: boolean;
    driving_speed_kmh: number;
    debounce_count: number;
    evidence_fresh_s: number;
    home_ssids: string[];
    vehicle_bt_names: string[];
    stale_after_s: number;
  };
  alerts: {
    default_choices: string[];
    /** Per device, rolling windows. */
    push_budget: { per_hour: number; per_day: number; time_sensitive_per_hour: number };
    /** Per agent, rolling hour: over it the tool call fails with rate_limited and nothing is stored. */
    agent_alerts_per_hour: number;
  };
  pairing: { link_version: 1 | 2 };
  /** Phone asks (3.12): the limit per device and how long a closed ask is kept. */
  asks: { per_device_per_hour: number; keep_days: number };
  /** Diagnostics logs (POST /diagnostics): stored logs per device per UTC day, and how long a log is kept. */
  diagnostics: { per_device_daily: number; keep_days: number };
  approvals: {
    default_expires_s: number;
    max_expires_s: number;
    biometric_min_risk: Risk;
    max_pending_per_agent: number;
    no_action_key_min_risk: Risk;
    policy: { action_key_prefix: string; min_risk: Risk }[];
    trust_mode: "shared-host" | "separate-host";
  };
  agents: { default_offline_after_min: number; notify_recovery: boolean; min_gap_between_offline_pushes_min: number };
  uploads: { max_total_mb: number; per_device_daily_mb: number };
  notifiers: Notifier[];
  webhooks: Webhook[];
  retention: { location_days: number; uploads_days: number; alerts_days: number };
  backup: { daily_at: string };
};

export type EnvConfig = {
  publicUrl: string;
  uid: number;
  gid: number;
  version: string | null;
  port: number;
  bind: string;
  dataDir: string;
  configFile: string;
  hostDataDir: string | null;
  apnsKeyFile: string;
  apnsKeyId: string | null;
  apnsTeamId: string | null;
  apnsBundleId: string | null;
  /** Every bundle id that may register for push (3.12). Default: [apnsBundleId], or [] when that is not set. */
  apnsBundleIds: string[];
  /** UPLINK_PUSH as set ("relay" reads as relay-ready), or null (not set: direct with the APNs settings, else relay-ready). */
  push: PushSetting | null;
  /** UPLINK_RELAY_URL: the Uplink Relay base URL (relay mode only). Default RELAY_URL_DEFAULT. */
  relayUrl: string;
  agentRoutesLocalOnly: boolean;
  trustProxy: boolean;
  linkSecret: string;
  webhookSecrets: Record<string, string>;
  ntfyToken: string | null;
  pushoverUser: string | null;
  pushoverToken: string | null;
};

export type Config = { env: EnvConfig; file: FileConfig };

export function defaultFileConfig(): FileConfig {
  return {
    version: 1,
    places: [],
    beacons: [],
    intervals: {},
    presence: {
      home_radius_m: 250,
      learn_home_from_transition: true,
      driving_speed_kmh: 15,
      debounce_count: 2,
      evidence_fresh_s: 2400,
      home_ssids: [],
      vehicle_bt_names: [],
      stale_after_s: 21600,
    },
    alerts: { default_choices: [], push_budget: { per_hour: 30, per_day: 200, time_sensitive_per_hour: 10 }, agent_alerts_per_hour: 120 },
    pairing: { link_version: 1 },
    asks: { per_device_per_hour: 60, keep_days: 30 },
    diagnostics: { per_device_daily: 20, keep_days: 30 },
    approvals: {
      default_expires_s: 3600,
      max_expires_s: 604800,
      biometric_min_risk: "medium",
      max_pending_per_agent: 20,
      no_action_key_min_risk: "medium",
      policy: [
        { action_key_prefix: "money.", min_risk: "high" },
        { action_key_prefix: "access.", min_risk: "high" },
        { action_key_prefix: "release.", min_risk: "high" },
        { action_key_prefix: "purchase.", min_risk: "medium" },
        { action_key_prefix: "message.", min_risk: "medium" },
      ],
      trust_mode: "shared-host",
    },
    agents: { default_offline_after_min: 90, notify_recovery: true, min_gap_between_offline_pushes_min: 30 },
    uploads: { max_total_mb: 2048, per_device_daily_mb: 500 },
    notifiers: [],
    webhooks: [],
    retention: { location_days: 30, uploads_days: 90, alerts_days: 365 },
    backup: { daily_at: "03:30" },
  };
}

// ---------- small typed readers ----------

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function mapping(v: unknown, path: string, allowed: readonly string[]): Obj {
  if (!isObj(v)) fail(path, "must be a mapping");
  for (const k of Object.keys(v)) {
    if (!allowed.includes(k)) fail(path ? `${path}.${k}` : k, "is not a known setting");
  }
  return v;
}

function list(v: unknown, path: string, max?: number): unknown[] {
  if (!Array.isArray(v)) fail(path, "must be a list");
  if (max !== undefined && v.length > max) fail(path, `must have at most ${max} items`);
  return v;
}

function int(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) fail(path, `must be ${min}..${max}`);
  return v;
}

function num(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) fail(path, `must be ${min}..${max}`);
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") fail(path, "must be true or false");
  return v;
}

function str(v: unknown, path: string, min: number, max: number, pattern?: RegExp): string {
  if (typeof v !== "string" || v.length < min || v.length > max) fail(path, `must be text of ${min}..${max} characters`);
  if (pattern && !pattern.test(v)) fail(path, `must match ${pattern.source}`);
  return v;
}

function oneOf<T extends string | number>(v: unknown, path: string, values: readonly T[]): T {
  if (!values.includes(v as T)) fail(path, `must be one of ${values.join(", ")}`);
  return v as T;
}

function strList(v: unknown, path: string, maxItems: number, min: number, max: number): string[] {
  return list(v, path, maxItems).map((x, i) => str(x, `${path}[${i}]`, min, max));
}

// ---------- URL rules ----------

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

function inV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipv4ToInt(ip) & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
}

/** Webhook rule (3.9): https, or http to loopback or 100.64.0.0/10. */
export function webhookUrlOk(u: URL): boolean {
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "::1") return true;
  if (isIP(host) === 4) return inV4(host, "127.0.0.0", 8) || inV4(host, "100.64.0.0", 10);
  return false;
}

function parseUrl(v: unknown, path: string): URL {
  const s = str(v, path, 1, 2000);
  try {
    return new URL(s);
  } catch {
    fail(path, "must be a URL");
  }
}

// ---------- the file ----------

const TOP_KEYS = [
  "version", "places", "beacons", "intervals", "presence", "alerts", "pairing", "asks", "diagnostics", "approvals",
  "agents", "uploads", "notifiers", "webhooks", "retention", "backup",
] as const;

const ID_RE = /^[a-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const NAME_RE = /^[a-z0-9_]{1,32}$/;
// Spec 3.10.
const NOTIFIER_EVENTS = ["approval.requested", "question", "agent.offline", "security", "ask.answered"];
const WEBHOOK_EVENTS = [
  "location.received", "presence.changed", "context.changed", "upload.received", "answer.received",
  "approval.requested", "approval.decided", "approval.expired", "approval.cancelled",
  "device.paired", "device.revoked", "device.rekeyed", "agent.offline", "agent.online", "audit.head", "test.ping",
  "ask.received", "ask.answered", "diagnostics.received",
];

/** Validate a parsed YAML document and merge it over the defaults. `env` is used for secret checks only. */
export function parseFileConfig(doc: unknown, env: NodeJS.ProcessEnv): FileConfig {
  const c = defaultFileConfig();
  if (doc === null || doc === undefined) fail("version", "is required (version: 1)");
  const top = mapping(doc, "", TOP_KEYS);
  if (top.version !== 1) fail("version", "must be 1");

  if (top.places !== undefined) {
    const seen = new Set<string>();
    let homes = 0;
    c.places = list(top.places, "places").map((p, i) => {
      const path = `places[${i}]`;
      const o = mapping(p, path, ["id", "name", "lat", "lon", "radius", "home"]);
      const id = str(o.id, `${path}.id`, 1, 64, ID_RE);
      if (seen.has(id)) fail(`${path}.id`, "must be unique");
      seen.add(id);
      const home = o.home === undefined ? false : bool(o.home, `${path}.home`);
      if (home && ++homes > 1) fail(`${path}.home`, "at most one place has home: true");
      return {
        id,
        name: str(o.name, `${path}.name`, 1, 80),
        lat: num(o.lat, `${path}.lat`, -90, 90),
        lon: num(o.lon, `${path}.lon`, -180, 180),
        radius: int(o.radius, `${path}.radius`, 100, 5000),
        home,
      };
    });
  }

  if (top.beacons !== undefined) {
    const seen = new Set<string>();
    c.beacons = list(top.beacons, "beacons", 20).map((b, i) => {
      const path = `beacons[${i}]`;
      const o = mapping(b, path, ["id", "name", "uuid", "major", "minor"]);
      const id = str(o.id, `${path}.id`, 1, 64, ID_RE);
      if (seen.has(id)) fail(`${path}.id`, "must be unique");
      seen.add(id);
      const beacon: Beacon = { id, name: str(o.name, `${path}.name`, 1, 80), uuid: str(o.uuid, `${path}.uuid`, 36, 36, UUID_RE) };
      if (o.major !== undefined) beacon.major = int(o.major, `${path}.major`, 0, 65535);
      if (o.minor !== undefined) beacon.minor = int(o.minor, `${path}.minor`, 0, 65535);
      return beacon;
    });
  }

  if (top.intervals !== undefined) {
    const o = mapping(top.intervals, "intervals", ["snapshot_s", "keepalive_s"]);
    if (o.snapshot_s !== undefined) c.intervals.snapshot_s = int(o.snapshot_s, "intervals.snapshot_s", 300, 86400);
    if (o.keepalive_s !== undefined) c.intervals.keepalive_s = int(o.keepalive_s, "intervals.keepalive_s", 300, 86400);
  }

  if (top.presence !== undefined) {
    const p = c.presence;
    const o = mapping(top.presence, "presence", Object.keys(p));
    if (o.home_radius_m !== undefined) p.home_radius_m = int(o.home_radius_m, "presence.home_radius_m", 100, 5000);
    if (o.learn_home_from_transition !== undefined)
      p.learn_home_from_transition = bool(o.learn_home_from_transition, "presence.learn_home_from_transition");
    if (o.driving_speed_kmh !== undefined) p.driving_speed_kmh = num(o.driving_speed_kmh, "presence.driving_speed_kmh", 1, 300);
    if (o.debounce_count !== undefined) p.debounce_count = int(o.debounce_count, "presence.debounce_count", 1, 20);
    if (o.evidence_fresh_s !== undefined) p.evidence_fresh_s = int(o.evidence_fresh_s, "presence.evidence_fresh_s", 60, 86400);
    if (o.home_ssids !== undefined) {
      p.home_ssids = strList(o.home_ssids, "presence.home_ssids", 20, 1, 32).map((s, i) => {
        if (Buffer.byteLength(s, "utf8") > 32) fail(`presence.home_ssids[${i}]`, "must be at most 32 bytes");
        return s;
      });
    }
    if (o.vehicle_bt_names !== undefined) p.vehicle_bt_names = strList(o.vehicle_bt_names, "presence.vehicle_bt_names", 20, 1, 64);
    if (o.stale_after_s !== undefined) p.stale_after_s = int(o.stale_after_s, "presence.stale_after_s", 60, 604800);
  }

  if (top.alerts !== undefined) {
    const o = mapping(top.alerts, "alerts", ["default_choices", "push_budget", "agent_alerts_per_hour"]);
    if (o.default_choices !== undefined) {
      c.alerts.default_choices = list(o.default_choices, "alerts.default_choices", 4).map((x, i) => {
        const path = `alerts.default_choices[${i}]`;
        const s = str(x, path, 1, 40);
        if (s.trim() !== s || s.length === 0) fail(path, "must not start or end with a space");
        if (s.includes("|")) fail(path, "must not contain |");
        return s;
      });
    }
    if (o.push_budget !== undefined) {
      const b = c.alerts.push_budget;
      const pb = mapping(o.push_budget, "alerts.push_budget", ["per_hour", "per_day", "time_sensitive_per_hour"]);
      if (pb.per_hour !== undefined) b.per_hour = int(pb.per_hour, "alerts.push_budget.per_hour", 1, 3600);
      if (pb.per_day !== undefined) b.per_day = int(pb.per_day, "alerts.push_budget.per_day", 1, 86400);
      if (pb.time_sensitive_per_hour !== undefined)
        b.time_sensitive_per_hour = int(pb.time_sensitive_per_hour, "alerts.push_budget.time_sensitive_per_hour", 0, 3600);
      if (b.per_day < b.per_hour) fail("alerts.push_budget.per_day", "must not be less than per_hour");
    }
    if (o.agent_alerts_per_hour !== undefined)
      c.alerts.agent_alerts_per_hour = int(o.agent_alerts_per_hour, "alerts.agent_alerts_per_hour", 1, 100000);
  }

  if (top.pairing !== undefined) {
    const o = mapping(top.pairing, "pairing", ["link_version"]);
    if (o.link_version !== undefined) c.pairing.link_version = oneOf(o.link_version, "pairing.link_version", [1, 2] as const);
  }

  if (top.asks !== undefined) {
    const o = mapping(top.asks, "asks", ["per_device_per_hour", "keep_days"]);
    if (o.per_device_per_hour !== undefined) c.asks.per_device_per_hour = int(o.per_device_per_hour, "asks.per_device_per_hour", 1, 3600);
    if (o.keep_days !== undefined) c.asks.keep_days = int(o.keep_days, "asks.keep_days", 1, 3650);
  }

  if (top.approvals !== undefined) {
    const a = c.approvals;
    const o = mapping(top.approvals, "approvals", Object.keys(a));
    if (o.default_expires_s !== undefined) a.default_expires_s = int(o.default_expires_s, "approvals.default_expires_s", 60, 604800);
    if (o.max_expires_s !== undefined) a.max_expires_s = int(o.max_expires_s, "approvals.max_expires_s", 60, 604800);
    if (a.default_expires_s > a.max_expires_s) fail("approvals.default_expires_s", "must not be more than approvals.max_expires_s");
    if (o.biometric_min_risk !== undefined) a.biometric_min_risk = oneOf(o.biometric_min_risk, "approvals.biometric_min_risk", RISKS);
    if (o.max_pending_per_agent !== undefined)
      a.max_pending_per_agent = int(o.max_pending_per_agent, "approvals.max_pending_per_agent", 1, 1000);
    if (o.no_action_key_min_risk !== undefined)
      a.no_action_key_min_risk = oneOf(o.no_action_key_min_risk, "approvals.no_action_key_min_risk", RISKS);
    if (o.policy !== undefined) {
      a.policy = list(o.policy, "approvals.policy", 100).map((r, i) => {
        const path = `approvals.policy[${i}]`;
        const ro = mapping(r, path, ["action_key_prefix", "min_risk"]);
        return {
          action_key_prefix: str(ro.action_key_prefix, `${path}.action_key_prefix`, 1, 64, /^[a-z0-9_.:-]{1,64}$/),
          min_risk: oneOf(ro.min_risk, `${path}.min_risk`, RISKS),
        };
      });
    }
    if (o.trust_mode !== undefined) a.trust_mode = oneOf(o.trust_mode, "approvals.trust_mode", ["shared-host", "separate-host"] as const);
  }

  if (top.agents !== undefined) {
    const g = c.agents;
    const o = mapping(top.agents, "agents", Object.keys(g));
    if (o.default_offline_after_min !== undefined)
      g.default_offline_after_min = int(o.default_offline_after_min, "agents.default_offline_after_min", 1, 1440);
    if (o.notify_recovery !== undefined) g.notify_recovery = bool(o.notify_recovery, "agents.notify_recovery");
    if (o.min_gap_between_offline_pushes_min !== undefined)
      g.min_gap_between_offline_pushes_min = int(o.min_gap_between_offline_pushes_min, "agents.min_gap_between_offline_pushes_min", 1, 1440);
  }

  if (top.diagnostics !== undefined) {
    const o = mapping(top.diagnostics, "diagnostics", ["per_device_daily", "keep_days"]);
    if (o.per_device_daily !== undefined) c.diagnostics.per_device_daily = int(o.per_device_daily, "diagnostics.per_device_daily", 1, 1000);
    if (o.keep_days !== undefined) c.diagnostics.keep_days = int(o.keep_days, "diagnostics.keep_days", 1, 365);
  }

  if (top.uploads !== undefined) {
    const o = mapping(top.uploads, "uploads", ["max_total_mb", "per_device_daily_mb"]);
    if (o.max_total_mb !== undefined) c.uploads.max_total_mb = int(o.max_total_mb, "uploads.max_total_mb", 1, 1048576);
    if (o.per_device_daily_mb !== undefined) c.uploads.per_device_daily_mb = int(o.per_device_daily_mb, "uploads.per_device_daily_mb", 1, 1048576);
  }

  if (top.notifiers !== undefined) {
    const seen = new Set<string>();
    c.notifiers = list(top.notifiers, "notifiers", 20).map((n, i) => {
      const path = `notifiers[${i}]`;
      const o = mapping(n, path, ["name", "type", "url", "events", "include_summary", "also_with_apns"]);
      const name = str(o.name, `${path}.name`, 1, 32, NAME_RE);
      if (seen.has(name)) fail(`${path}.name`, "must be unique");
      seen.add(name);
      const type = oneOf(o.type, `${path}.type`, ["ntfy", "pushover"] as const);
      let url: string | null = null;
      if (type === "ntfy") {
        const u = parseUrl(o.url, `${path}.url`);
        // The topic URL and any ntfy token must not cross a network in clear (same rule as webhooks).
        if (webhookUrlOk(u) === false) fail(`${path}.url`, "must be https, or http to loopback or 100.64.0.0/10");
        url = u.toString();
      } else {
        if (o.url !== undefined) fail(`${path}.url`, "is only for type ntfy");
        if (!env.UPLINK_PUSHOVER_USER || !env.UPLINK_PUSHOVER_TOKEN)
          fail(path, "needs UPLINK_PUSHOVER_USER and UPLINK_PUSHOVER_TOKEN in .env");
      }
      return {
        name,
        type,
        url,
        events: strList(o.events ?? [], `${path}.events`, 20, 1, 64).map((e, j) => {
          if (!NOTIFIER_EVENTS.includes(e)) fail(`${path}.events[${j}]`, `must be one of ${NOTIFIER_EVENTS.join(", ")}`);
          return e;
        }),
        include_summary: o.include_summary === undefined ? false : bool(o.include_summary, `${path}.include_summary`),
        also_with_apns: o.also_with_apns === undefined ? false : bool(o.also_with_apns, `${path}.also_with_apns`),
      };
    });
  }

  if (top.webhooks !== undefined) {
    const seen = new Set<string>();
    c.webhooks = list(top.webhooks, "webhooks", 20).map((w, i) => {
      const path = `webhooks[${i}]`;
      const o = mapping(w, path, ["name", "url", "events", "scopes"]);
      const name = str(o.name, `${path}.name`, 1, 32, NAME_RE);
      if (seen.has(name)) fail(`${path}.name`, "must be unique");
      seen.add(name);
      const u = parseUrl(o.url, `${path}.url`);
      if (!webhookUrlOk(u)) fail(`${path}.url`, "must be https, or http to loopback or 100.64.0.0/10");
      const events = strList(o.events, `${path}.events`, 32, 1, 64);
      if (events.length === 0) fail(`${path}.events`, "must have at least one event");
      events.forEach((e, j) => {
        if (e !== "*" && !WEBHOOK_EVENTS.includes(e)) fail(`${path}.events[${j}]`, "is not a known event");
      });
      const scopes = (o.scopes === undefined ? [] : strList(o.scopes, `${path}.scopes`, WEBHOOK_SCOPES.length, 1, 16)) as WebhookScope[];
      scopes.forEach((sc, j) => {
        if (!WEBHOOK_SCOPES.includes(sc)) fail(`${path}.scopes[${j}]`, `must be one of ${WEBHOOK_SCOPES.join(", ")}`);
      });
      // location.received is nothing but position data: without the location scope it would go out empty.
      if (events.includes("location.received") && !scopes.includes("location"))
        fail(`${path}.events`, "location.received needs scopes: [location]");
      const secretVar = `UPLINK_WEBHOOK_SECRET_${name.toUpperCase()}`;
      const secret = env[secretVar];
      // The text names the variable only, never the value.
      if (!secret) fail(path, `needs ${secretVar} in .env (make one: uplink webhook secret ${name})`);
      if (secret.length < WEBHOOK_SECRET_MIN)
        fail(path, `${secretVar} must be at least ${WEBHOOK_SECRET_MIN} characters (make one: uplink webhook secret ${name})`);
      return { name, url: u.toString(), events, scopes };
    });
  }

  if (top.retention !== undefined) {
    const o = mapping(top.retention, "retention", ["location_days", "uploads_days", "alerts_days"]);
    if (o.location_days !== undefined) c.retention.location_days = int(o.location_days, "retention.location_days", 1, 3650);
    if (o.uploads_days !== undefined) c.retention.uploads_days = int(o.uploads_days, "retention.uploads_days", 1, 3650);
    if (o.alerts_days !== undefined) c.retention.alerts_days = int(o.alerts_days, "retention.alerts_days", 1, 3650);
  }

  if (top.backup !== undefined) {
    const o = mapping(top.backup, "backup", ["daily_at"]);
    if (o.daily_at !== undefined) c.backup.daily_at = str(o.daily_at, "backup.daily_at", 5, 5, /^([01]\d|2[0-3]):[0-5]\d$/);
  }

  return c;
}

// ---------- the environment ----------

function envStr(env: NodeJS.ProcessEnv, name: string): string | null {
  const v = env[name];
  return v === undefined || v === "" ? null : v;
}

function envInt(env: NodeJS.ProcessEnv, name: string, dflt: number | null, min: number, max: number): number {
  const v = envStr(env, name);
  if (v === null) {
    if (dflt === null) fail(name, "is required");
    return dflt;
  }
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) fail(name, `must be ${min}..${max}`);
  return Number(v);
}

function envBool(env: NodeJS.ProcessEnv, name: string, dflt: boolean): boolean {
  const v = envStr(env, name);
  if (v === null) return dflt;
  if (v !== "true" && v !== "false") fail(name, "must be true or false");
  return v === "true";
}

/** HTTPS origin plus any mount path, no trailing slash. */
export function checkPublicUrl(v: string, name = "UPLINK_PUBLIC_URL"): string {
  // Only URL characters that are safe in .env and in Compose interpolation: no space, quote, $, tab or newline.
  if (!/^[A-Za-z0-9._~:/%-]+$/.test(v)) fail(name, "must use only A-Z a-z 0-9 . _ ~ : / % -");
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    fail(name, "must be an https:// URL");
  }
  if (u.protocol !== "https:") fail(name, "must be an https:// URL");
  if (u.username || u.password || u.search || u.hash) fail(name, "must not have a user, query or fragment");
  if (v.endsWith("/")) fail(name, "must not end with /");
  return v;
}

/**
 * UPLINK_PUSH (relay spec v0.2, option B, 2026-12-13): direct = the server's own APNs key; relay-ready = the
 * server calls Uplink Relay only for a device that sent a valid ticket, and polls for every other device; off = no push.
 * "relay" is accepted as another name for relay-ready (the spec text and early notes use it).
 */
export const PUSH_SETTINGS = ["direct", "relay-ready", "off"] as const;
export type PushSetting = (typeof PUSH_SETTINGS)[number];

/** The public Uplink Relay. UPLINK_RELAY_URL overrides it (another relay, or a test). */
export const RELAY_URL_DEFAULT = "https://relay.hexception.com";

/** https only. http only to this machine (a test relay or a local proxy). No user, query or fragment. */
export function checkRelayUrl(v: string): string {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    fail("UPLINK_RELAY_URL", "must be an https:// URL");
  }
  const local = u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !local) fail("UPLINK_RELAY_URL", "must be an https:// URL");
  if (u.username || u.password || u.search || u.hash) fail("UPLINK_RELAY_URL", "must not have a user, query or fragment");
  return v.replace(/\/+$/, "");
}

function parsePush(env: NodeJS.ProcessEnv): PushSetting | null {
  const v = envStr(env, "UPLINK_PUSH");
  if (v === null) return null;
  if (v === "relay") return "relay-ready";
  if (!(PUSH_SETTINGS as readonly string[]).includes(v)) fail("UPLINK_PUSH", "must be direct, relay-ready or off");
  return v as PushSetting;
}

/** A bundle id: reverse-DNS letters, digits, dots and dashes. */
export const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;

/**
 * UPLINK_APNS_BUNDLE_IDS (3.12): a comma list. Default: UPLINK_APNS_BUNDLE_ID. The list must hold that id, so the
 * Uplink app can still register.
 */
export function parseBundleIds(env: NodeJS.ProcessEnv): string[] {
  const one = envStr(env, "UPLINK_APNS_BUNDLE_ID");
  const list = envStr(env, "UPLINK_APNS_BUNDLE_IDS");
  if (list === null) return one === null ? [] : [one];
  const ids = list.split(",").map((x) => x.trim());
  ids.forEach((id) => {
    if (!BUNDLE_ID_RE.test(id)) fail("UPLINK_APNS_BUNDLE_IDS", "must be a comma list of bundle ids (A-Z a-z 0-9 . -)");
  });
  if (one !== null && !ids.includes(one)) fail("UPLINK_APNS_BUNDLE_IDS", "must include UPLINK_APNS_BUNDLE_ID");
  return [...new Set(ids)];
}

export function parseEnv(env: NodeJS.ProcessEnv): EnvConfig {
  const publicUrl = envStr(env, "UPLINK_PUBLIC_URL");
  if (publicUrl === null) fail("UPLINK_PUBLIC_URL", "is required");
  const linkSecret = envStr(env, "UPLINK_LINK_SECRET");
  // Fail closed: signed download links need this key, so the server does not start without it.
  if (linkSecret === null) fail("UPLINK_LINK_SECRET", "is required (./install.sh init writes it to .env)");
  if (!/^[A-Za-z0-9_-]{43}$/.test(linkSecret))
    fail("UPLINK_LINK_SECRET", "must be 32 bytes, base64url");
  const bind = envStr(env, "UPLINK_BIND") ?? "0.0.0.0";
  if (isIP(bind) === 0) fail("UPLINK_BIND", "must be an IP address");
  const webhookSecrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    const m = /^UPLINK_WEBHOOK_SECRET_([A-Z0-9_]+)$/.exec(k);
    if (m && m[1] && v) webhookSecrets[m[1].toLowerCase()] = v;
  }
  return {
    publicUrl: checkPublicUrl(publicUrl),
    // Never root (review Major 1): the container must run as the host user.
    uid: envInt(env, "UPLINK_UID", null, 1, 2147483647),
    gid: envInt(env, "UPLINK_GID", null, 0, 2147483647),
    version: envStr(env, "UPLINK_VERSION"),
    port: envInt(env, "UPLINK_PORT", 8790, 0, 65535),
    bind,
    dataDir: envStr(env, "UPLINK_DATA_DIR") ?? "/data",
    configFile: envStr(env, "UPLINK_CONFIG_FILE") ?? "/config/uplink.yaml",
    hostDataDir: envStr(env, "UPLINK_HOST_DATA_DIR"),
    apnsKeyFile: envStr(env, "UPLINK_APNS_KEY_FILE") ?? "/secrets/apns.p8",
    apnsKeyId: envStr(env, "UPLINK_APNS_KEY_ID"),
    apnsTeamId: envStr(env, "UPLINK_APNS_TEAM_ID"),
    apnsBundleId: envStr(env, "UPLINK_APNS_BUNDLE_ID"),
    apnsBundleIds: parseBundleIds(env),
    push: parsePush(env),
    relayUrl: checkRelayUrl(envStr(env, "UPLINK_RELAY_URL") ?? RELAY_URL_DEFAULT),
    agentRoutesLocalOnly: envBool(env, "UPLINK_AGENT_ROUTES_LOCAL_ONLY", true),
    trustProxy: envBool(env, "UPLINK_TRUST_PROXY", true),
    linkSecret,
    webhookSecrets,
    ntfyToken: envStr(env, "UPLINK_NTFY_TOKEN"),
    pushoverUser: envStr(env, "UPLINK_PUSHOVER_USER"),
    pushoverToken: envStr(env, "UPLINK_PUSHOVER_TOKEN"),
  };
}

/** Load env + file. Throws ConfigError with the FATAL text. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = parseEnv(env);
  let text: string;
  try {
    text = readFileSync(e.configFile, "utf8");
  } catch {
    fail(e.configFile, "cannot be read (run ./install.sh init)");
  }
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    fail(e.configFile, `is not valid YAML: ${(err as Error).message.split("\n")[0]}`);
  }
  return { env: e, file: parseFileConfig(doc, env) };
}

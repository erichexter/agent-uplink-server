// Relay mode (UPLINK_PUSH=relay, relay spec v0.2). A server with no APNs key wakes the owner's iPhone through Uplink
// Relay: it POSTs {ticket} and nothing else to UPLINK_RELAY_URL/v1/wake; the relay sends a push with no content, and
// the app fetches the alert from this server. The ticket comes from the app (POST /tracker/device, relay_ticket).
// Privacy: the ticket, the device token and the ticket payload never reach a log line, an error text or a status
// output. Logs name the device id and the HTTP status only.
import type { DatabaseSync } from "node:sqlite";
import { apnsSettings } from "./apns.ts";
import { isPlainObject } from "./body.ts";
import type { Config, PushSetting } from "./config.ts";

const DAY_S = 86_400;
/** The app gets a new ticket when its ticket expires in less than 3 days (spec v0.2, S13). */
export const REFRESH_BEFORE_S = 3 * DAY_S;
/** `uplink status` warns when the earliest ticket expires in less than 2 days (S13). */
export const WARN_BEFORE_S = 2 * DAY_S;
/** A ticket is about 400 bytes. A longer string is not a ticket. */
export const TICKET_MAX = 4096;
export const RELAY_TIMEOUT_MS = 10_000;
/** A 429 with no usable Retry-After waits this long; a Retry-After over a day is cut to a day. */
export const RETRY_AFTER_DEFAULT_S = 60;
export const RETRY_AFTER_MAX_S = DAY_S;

/**
 * The push mode in force: UPLINK_PUSH, or (not set) direct when the APNs settings are set, else relay-ready
 *. relay-ready makes no outbound call until a device sends a valid ticket.
 */
export function pushSetting(config: Config): PushSetting {
  if (config.env.push !== null) return config.env.push;
  return apnsSettings(config) ? "direct" : "relay-ready";
}

/** What the server reports to the app (GET /tracker/config `push`): direct, relay-ready or off. */
export function appPush(config: Config): "direct" | "relay-ready" | "off" {
  const m = pushSetting(config);
  if (m === "relay-ready") return "relay-ready";
  if (m === "direct" && apnsSettings(config)) return "direct";
  return "off";
}

/**
 * The active devices that turned the relay on: an active Uplink push row with a ticket that has not expired.
 * Names and ids only.
 */
export function ticketedDevices(db: DatabaseSync, config: Config, nowMs = Date.now()): { id: string; name: string }[] {
  const b = bundleOf(config);
  return db
    .prepare(
      "SELECT DISTINCT d.id, d.name, d.created_at FROM devices d JOIN push_devices p ON p.device_id = d.id WHERE d.state = 'active' AND p.active = 1 " +
        "AND p.relay_ticket IS NOT NULL AND p.relay_exp > ? AND (? IS NULL OR p.bundle = ?) ORDER BY d.created_at, d.id",
    )
    .all(Math.floor(nowMs / 1000), b, b)
    .map((r) => ({ id: (r as { id: string }).id, name: (r as { name: string }).name }));
}

/** The disclosure line, in `uplink status` and the startup log. The device name, never a token. */
export function relayOnLine(name: string): string {
  return `relay: on because device ${JSON.stringify(name)} sent a ticket (UPLINK_PUSH=off to stop)`;
}

export type Ticket = { exp: number; deviceToken: string };

/**
 * Read a ticket: b64url(payload) "." b64url(signature). The server cannot check the signature (the relay does); it
 * reads payload.exp (for status and refresh) and payload.device_token (the ticket must be for the row's token).
 * Returns null for anything that is not a ticket.
 */
export function parseTicket(t: unknown): Ticket | null {
  if (typeof t !== "string" || t.length > TICKET_MAX) return null;
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(t);
  if (!m || !m[1]) return null;
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(p)) return null;
  if (p.v !== 1 || p.aud !== "wake") return null;
  if (typeof p.exp !== "number" || !Number.isSafeInteger(p.exp) || p.exp <= 0) return null;
  if (typeof p.device_token !== "string" || !/^[0-9a-fA-F]{64,200}$/.test(p.device_token)) return null;
  return { exp: p.exp, deviceToken: p.device_token.toLowerCase() };
}

/** The reason of a relay reply: ok, or one of the undelivered reasons relay_401, relay_410, relay_429, relay_error. */
export function wakeReason(status: number): string {
  if (status === 200) return "ok";
  if (status === 401 || status === 410 || status === 429) return `relay_${status}`;
  return "relay_error";
}

/** Retry-After: seconds or an HTTP date. Missing or bad: 60 s. Never under 1 s or over a day. */
export function parseRetryAfter(v: string | null, nowMs: number): number {
  let s = RETRY_AFTER_DEFAULT_S;
  if (v !== null && /^\d+$/.test(v.trim())) s = Number(v.trim());
  else if (v !== null && Number.isFinite(Date.parse(v))) s = Math.ceil((Date.parse(v) - nowMs) / 1000);
  return Math.min(RETRY_AFTER_MAX_S, Math.max(1, s));
}

export type WakeResult = { status: number; reason: string; retryAfterS?: number; exp?: number };

export class RelayClient {
  readonly url: string;
  private readonly timeoutMs: number;
  constructor(url: string, timeoutMs = RELAY_TIMEOUT_MS) {
    this.url = url;
    this.timeoutMs = timeoutMs;
  }

  /**
   * One wake. The body is {"ticket": ...} and nothing else. No redirect is followed: a redirect would send the ticket
   * to another host. A network error, a timeout or any other status is relay_error.
   */
  async wake(ticket: string, nowMs = Date.now()): Promise<WakeResult> {
    let res: Response;
    try {
      res = await fetch(`${this.url}/v1/wake`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { status: 0, reason: "relay_error" };
    }
    let text = "";
    try {
      text = (await res.text()).slice(0, 4096);
    } catch {
      text = "";
    }
    const out: WakeResult = { status: res.status, reason: wakeReason(res.status) };
    if (res.status === 429) out.retryAfterS = parseRetryAfter(res.headers.get("retry-after"), nowMs);
    if (res.status === 200) {
      try {
        const j = JSON.parse(text) as unknown;
        if (isPlainObject(j) && typeof j.exp === "number" && Number.isSafeInteger(j.exp) && j.exp > 0) out.exp = j.exp;
      } catch {
        // a 200 with no JSON body is still a wake
      }
    }
    return out;
  }
}

/** The bundle filter of alert pushes: UPLINK_APNS_BUNDLE_ID when set (the Uplink app), else any bundle. */
function bundleOf(config: Config): string | null {
  return config.env.apnsBundleId;
}

/**
 * The refresh flag the app reads in GET /alerts (relay-ready, a device that has a stored ticket): true when its ticket
 * is good for less than 3 more days. The relay's wake reply lowers the stored exp, so a short reply exp sets it too.
 * null = this device has no stored ticket (the field is left out).
 */
export function relayRefresh(db: DatabaseSync, config: Config, deviceId: string, nowMs = Date.now()): boolean | null {
  const b = bundleOf(config);
  const r = db
    .prepare(
      "SELECT max(relay_exp) AS exp FROM push_devices WHERE device_id = ? AND active = 1 AND relay_ticket IS NOT NULL AND (? IS NULL OR bundle = ?)",
    )
    .get(deviceId, b, b) as { exp: number | null };
  if (r.exp === null) return null;
  return r.exp - Math.floor(nowMs / 1000) < REFRESH_BEFORE_S;
}

export const POLLING_TEXT: Record<string, string> = {
  push_off: "push is off",
  no_apns_key: "UPLINK_PUSH=direct, but the APNs key is not set",
  no_push_token: "the app has not registered for push",
  token_inactive: "its push token is inactive",
  no_ticket: "no relay ticket (no Instant Alerts subscription in the app)",
  ticket_expired: "its relay ticket expired",
  relay_401: "the relay refused its ticket (401); the app must send a new one",
  relay_410: "the relay says its device token is gone (410)",
  relay_429: "the relay limits wakes for it (429)",
};

export type PushStatus = {
  mode: PushSetting;
  /** What the app sees: direct, relay-ready or off. */
  app: "direct" | "relay-ready" | "off";
  relay_url?: string;
  /** relay-ready: the devices that turned the relay on (name and id only). Empty = no outbound call. */
  relay_on_for?: { device_id: string; name: string }[];
  devices_with_ticket?: number;
  earliest_ticket_exp?: string | null;
  /** Each active device that gets no push, and why. Never a token or a ticket. */
  polling: { device_id: string; name: string; reason: string; text: string; until?: string }[];
};

type Row = { token: string; device_id: string; active: number; inactive_reason: string | null; relay_ticket: string | null; relay_exp: number | null; relay_state: string | null; relay_state_at: string | null; relay_retry_until: string | null };

/** `uplink status` and the uplink_status tool: push mode, tickets, and why each device is on polling. */
export function pushStatus(db: DatabaseSync, config: Config, nowMs = Date.now()): PushStatus {
  const mode = pushSetting(config);
  const app = appPush(config);
  const nowS = Math.floor(nowMs / 1000);
  const devices = db.prepare("SELECT id, name FROM devices WHERE state = 'active' ORDER BY created_at").all() as { id: string; name: string }[];
  const b = bundleOf(config);
  const rowsOf = db.prepare(
    "SELECT token, device_id, active, inactive_reason, relay_ticket, relay_exp, relay_state, relay_state_at, relay_retry_until FROM push_devices " +
      "WHERE device_id = ? AND (? IS NULL OR bundle = ?) ORDER BY registered_at",
  );
  const out: PushStatus = { mode, app, polling: [] };
  if (mode === "relay-ready") {
    out.relay_url = config.env.relayUrl;
    out.relay_on_for = ticketedDevices(db, config, nowMs).map((d) => ({ device_id: d.id, name: d.name }));
  }
  let withTicket = 0;
  let earliest: number | null = null;
  for (const d of devices) {
    const add = (reason: string, until?: string) =>
      out.polling.push({ device_id: d.id, name: d.name, reason, text: POLLING_TEXT[reason] ?? reason, ...(until ? { until } : {}) });
    if (mode === "off") {
      add("push_off");
      continue;
    }
    if (mode === "direct" && app === "off") {
      add("no_apns_key");
      continue;
    }
    const rows = rowsOf.all(d.id, b, b) as Row[];
    const active = rows.filter((r) => r.active === 1);
    if (mode === "direct") {
      if (active.length > 0) continue;
      add(rows.length > 0 ? "token_inactive" : "no_push_token");
      continue;
    }
    // relay-ready
    if (active.length === 0) {
      add(rows.length > 0 ? "token_inactive" : "no_push_token");
      continue;
    }
    const valid = active.filter((r) => r.relay_ticket !== null && r.relay_exp !== null && r.relay_exp > nowS);
    if (valid.length > 0) {
      withTicket++;
      for (const r of valid) earliest = earliest === null ? (r.relay_exp as number) : Math.min(earliest, r.relay_exp as number);
      const paused = valid.filter((r) => r.relay_retry_until !== null && Date.parse(r.relay_retry_until) > nowMs);
      if (paused.length === valid.length) add("relay_429", paused.map((r) => r.relay_retry_until as string).sort()[0]);
      continue;
    }
    const dropped = active.filter((r) => r.relay_state !== null).sort((x, y) => String(y.relay_state_at).localeCompare(String(x.relay_state_at)))[0];
    if (dropped) add(dropped.relay_state as string);
    else if (active.some((r) => r.relay_ticket !== null)) add("ticket_expired");
    else add("no_ticket");
  }
  if (mode === "relay-ready") {
    out.devices_with_ticket = withTicket;
    out.earliest_ticket_exp = earliest === null ? null : new Date(earliest * 1000).toISOString();
  }
  return out;
}

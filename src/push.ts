// Push dispatch (S4): APNs to each active device, the per-device push budget, notifier bridging.
// Privacy: the lock screen names the event kind only. No agent text, answer, place, health,
// file name or id is shown; the app fetches the content after it opens. mutable-content is off; thread-id is the
// channel. `uplink.id` stays in the custom data (not shown) because the app needs it to answer from a button.
import type { DatabaseSync } from "node:sqlite";
import { ApnsSender, apnsSettings, isDeadToken, type ApnsResult, type Connector } from "./apns.ts";
import type { Config } from "./config.ts";
import { enqueueNotifier } from "./outbox.ts";
import { pushSetting, RelayClient, relayOnLine, ticketedDevices, type WakeResult } from "./relay.ts";
import type { Store } from "./store.ts";
import type { Logger } from "./util.ts";
import { nowIso } from "./util.ts";

export type PushResult = "sent" | "no_device" | "push_off" | "failed" | "rate_limited" | "bridged";
export type AlertKind = "notify" | "question" | "agent_health" | "security";
/**
 * `reason` (relay mode only, when no device got the wake): no_ticket, relay_401, relay_410, relay_429 or relay_error.
 * It is the undelivered reason of a security alert (S8 rule). Tool results do not show it.
 */
export type PushOutcome = { push: PushResult; delivered: number; failed: number; retry_after_s?: number; reason?: string };

/** The lock-screen text: the event kind only. */
export const LOCK_SCREEN: Record<AlertKind, string> = {
  notify: "New message from your agent",
  question: "Your agent asks a question",
  agent_health: "Agent status changed",
  security: "Security notice",
};

/** agent_health and security pushes do not count against the budget. */
export const BUDGET_EXEMPT: readonly AlertKind[] = ["agent_health", "security"];

export type AlertPush = {
  id: string; kind: AlertKind; level: string; category: string | null; expiresAt: string | null; agent: string;
  /**
   * The question text, or a security alert's text (event kind and device or agent name): only for a notifier with
   * include_summary: true (max 120 characters). Never on APNs.
   */
  summary?: string;
};

export function payloadFor(a: AlertPush): { body: unknown; headers: Record<string, string> } {
  const aps: Record<string, unknown> = {
    alert: { title: "Uplink", body: LOCK_SCREEN[a.kind] },
    "interruption-level": a.level,
    "thread-id": "alerts",
  };
  if (a.level !== "passive") aps.sound = "default";
  if (a.category) aps.category = a.category;
  const headers: Record<string, string> = {
    "apns-push-type": "alert",
    "apns-priority": a.level === "passive" ? "5" : "10",
    "apns-expiration": a.expiresAt ? String(Math.floor(Date.parse(a.expiresAt) / 1000)) : "0",
  };
  return { body: { aps, uplink: { kind: a.kind, id: a.id } }, headers };
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Seconds until this device may get another push, or 0 when it may now. Rolling windows; only sent pushes count. */
export function budgetWait(db: DatabaseSync, config: Config, deviceId: string, level: string, nowMs: number): number {
  const b = config.file.alerts.push_budget;
  const windows: { ms: number; max: number; level: string | null }[] = [
    { ms: HOUR, max: b.per_hour, level: null },
    { ms: DAY, max: b.per_day, level: null },
  ];
  if (level === "time-sensitive") windows.push({ ms: HOUR, max: b.time_sensitive_per_hour, level: "time-sensitive" });
  let wait = 0;
  for (const w of windows) {
    const since = new Date(nowMs - w.ms).toISOString();
    const rows = db
      .prepare(
        `SELECT at FROM push_log WHERE device_id = ? AND sent = 1 AND at > ?${w.level ? " AND level = ?" : ""} ORDER BY at`,
      )
      .all(...(w.level ? [deviceId, since, w.level] : [deviceId, since])) as { at: string }[];
    if (rows.length >= w.max) {
      // The window opens again when the oldest push that counts leaves it.
      const oldest = rows[rows.length - w.max] as { at: string };
      const reopen = w.max === 0 ? nowMs + w.ms : Date.parse(oldest.at) + w.ms;
      wait = Math.max(wait, Math.ceil((reopen - nowMs) / 1000));
    }
  }
  return wait;
}

type Target = { token: string; device_id: string; environment: string; bundle: string };
export type RelayTarget = { token: string; device_id: string; relay_ticket: string; relay_retry_until: string | null };
type PusherOpts = { connector?: Connector; hosts?: { production: string; sandbox: string }; backoffMs?: number; relayTimeoutMs?: number };

export class Pusher {
  private sender: ApnsSender | null | undefined;
  private readonly db: DatabaseSync;
  private readonly config: Config;
  private readonly log: Logger;
  private readonly opts: PusherOpts;
  private relayClient: RelayClient | undefined;
  constructor(db: DatabaseSync, config: Config, log: Logger, opts: PusherOpts = {}) {
    this.db = db;
    this.config = config;
    this.log = log;
    this.opts = opts;
  }

  /** The push mode in force (direct, relay-ready or off). */
  mode(): "direct" | "relay-ready" | "off" {
    return pushSetting(this.config);
  }

  /**
   * Log the push mode once at start (serve). relay-ready names the relay URL and each device that turned it on
   *, never a ticket or a token.
   */
  logMode(): void {
    if (this.mode() === "relay-ready") {
      this.log("push", `relay-ready url=${this.config.env.relayUrl}`);
      const on = ticketedDevices(this.db, this.config);
      if (on.length === 0) this.log("push", "relay: no calls until a device sends a ticket");
      for (const d of on) this.log("push", relayOnLine(d.name));
    } else if (this.mode() === "off" && this.config.env.push === "off") this.log("push", "push off (UPLINK_PUSH=off)");
    else this.apns();
  }

  /** The relay client (relay mode only). */
  relay(): RelayClient | null {
    if (this.mode() !== "relay-ready") return null;
    this.relayClient ??= new RelayClient(this.config.env.relayUrl, this.opts.relayTimeoutMs);
    return this.relayClient;
  }

  /**
   * The APNs sender, or null when push is off. A bad key (wrong mode, not a key) is push off, logged once.
   * Only in direct mode: relay and off mode never use the server's APNs key.
   */
  apns(): ApnsSender | null {
    if (this.sender !== undefined) return this.sender;
    if (this.mode() !== "direct") return (this.sender = null);
    const s = apnsSettings(this.config);
    if (!s) return (this.sender = null);
    try {
      this.sender = new ApnsSender(s, this.opts);
      this.log("push", `apns on key_id=${s.keyId}`);
    } catch (err) {
      this.log("push", `apns off: ${(err as Error).message}`);
      this.sender = null;
    }
    return this.sender;
  }

  close(): void {
    this.sender?.close();
  }

  /** Alert pushes go to the Uplink app only (UPLINK_APNS_BUNDLE_ID): another app does not show Uplink alerts. */
  targets(): Target[] {
    const s = this.apns();
    if (!s) return [];
    return this.db
      .prepare(
        "SELECT p.token, p.device_id, p.environment, p.bundle FROM push_devices p JOIN devices d ON d.id = p.device_id " +
          "WHERE p.active = 1 AND d.state = 'active' AND p.bundle = ? ORDER BY p.registered_at",
      )
      .all(s.settings.topic) as Target[];
  }

  markDead(token: string, r: ApnsResult): void {
    this.db.prepare("UPDATE push_devices SET active = 0, inactive_reason = ?, inactive_at = ? WHERE token = ?").run(
      r.reason ?? `HTTP ${r.status}`, nowIso(), token,
    );
    this.log("push", `token dead (${r.reason ?? r.status}); device marked inactive`);
  }

  /** The push budget wait of one device for this alert (0 = send now). agent_health and security are exempt. */
  private budgetFor(a: AlertPush, deviceId: string, nowMs: number): number {
    return BUDGET_EXEMPT.includes(a.kind) ? 0 : budgetWait(this.db, this.config, deviceId, a.level, nowMs);
  }

  /** Relay mode: active rows of active devices with a ticket that has not expired (the Uplink bundle when set). */
  relayTargets(nowMs: number): RelayTarget[] {
    const b = this.config.env.apnsBundleId;
    return this.db
      .prepare(
        "SELECT p.token, p.device_id, p.relay_ticket, p.relay_retry_until FROM push_devices p JOIN devices d ON d.id = p.device_id " +
          "WHERE p.active = 1 AND d.state = 'active' AND p.relay_ticket IS NOT NULL AND p.relay_exp > ? AND (? IS NULL OR p.bundle = ?) ORDER BY p.registered_at",
      )
      .all(Math.floor(nowMs / 1000), b, b) as RelayTarget[];
  }

  /** 401 or 410 from the relay: drop the ticket; the device is on polling until the app sends a new one. */
  dropTicket(token: string, ticket: string, reason: string, nowMs: number): void {
    // Only the ticket that the relay refused: the app may have sent a new one while the wake was in flight.
    this.db
      .prepare("UPDATE push_devices SET relay_ticket = NULL, relay_exp = NULL, relay_state = ?, relay_state_at = ? WHERE token = ? AND relay_ticket = ?")
      .run(reason, new Date(nowMs).toISOString(), token, ticket);
  }

  /**
   * One wake and what its reply changes: 200 with exp lowers the stored exp (the refresh flag reads it); 401 or 410
   * drops the ticket; 429 sets the pause from Retry-After. The log line has the device id and the status only.
   */
  async wakeTarget(client: RelayClient, t: RelayTarget, nowMs: number): Promise<WakeResult> {
    const r = await client.wake(t.relay_ticket, nowMs);
    this.log("push", `relay wake device=${t.device_id} status=${r.status}`);
    if (r.status === 200 && r.exp !== undefined) {
      this.db.prepare("UPDATE push_devices SET relay_exp = min(relay_exp, ?) WHERE token = ? AND relay_ticket = ?").run(r.exp, t.token, t.relay_ticket);
    } else if (r.status === 401 || r.status === 410) this.dropTicket(t.token, t.relay_ticket, r.reason, nowMs);
    else if (r.status === 429) {
      const until = new Date(nowMs + (r.retryAfterS as number) * 1000).toISOString();
      this.db.prepare("UPDATE push_devices SET relay_retry_until = ? WHERE token = ?").run(until, t.token);
    }
    return r;
  }

  /**
   * relay-ready (spec v0.2, option B): one wake per device with a valid ticket, {ticket} only. No ticket anywhere:
   * push_off and NO outbound call (the result an install without a key had before relay mode). 200 ok; 401/410 drop the ticket; 429 waits for
   * Retry-After (no call to the relay before then); anything else is relay_error. No retry within one alert.
   */
  private async pushRelay(a: AlertPush, client: RelayClient, nowMs: number): Promise<PushOutcome> {
    const targets = this.relayTargets(nowMs);
    if (targets.length === 0) return { push: "push_off", delivered: 0, failed: 0 };
    let delivered = 0;
    let failed = 0;
    let limited = 0;
    let retryAfter = Infinity;
    let reason: string | undefined;
    const at = new Date(nowMs).toISOString();
    for (const t of targets) {
      const budget = this.budgetFor(a, t.device_id, nowMs);
      if (budget > 0) {
        limited++;
        retryAfter = Math.min(retryAfter, budget);
        continue;
      }
      if (t.relay_retry_until !== null && Date.parse(t.relay_retry_until) > nowMs) {
        limited++;
        retryAfter = Math.min(retryAfter, Math.ceil((Date.parse(t.relay_retry_until) - nowMs) / 1000));
        reason ??= "relay_429";
        continue;
      }
      const r = await this.wakeTarget(client, t, nowMs);
      this.db.prepare("INSERT INTO push_log (device_id, alert_id, level, status, reason, sent, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        t.device_id, a.id, a.level, r.status, r.reason, r.status === 200 ? 1 : 0, at,
      );
      if (r.status === 200) delivered++;
      else if (r.status === 429) {
        limited++;
        retryAfter = Math.min(retryAfter, r.retryAfterS as number);
        reason ??= r.reason;
      } else {
        failed++;
        reason ??= r.reason;
      }
    }
    const base = reason === undefined ? {} : { reason };
    if (delivered > 0) return { push: "sent", delivered, failed };
    if (limited > 0 && failed === 0) return { push: "rate_limited", delivered, failed, retry_after_s: retryAfter, ...base };
    return { push: "failed", delivered, failed, ...base };
  }

  /** Push one alert. The alert is already stored: whatever happens here, the app can fetch it. */
  async pushAlert(a: AlertPush, nowMs = Date.now()): Promise<PushOutcome> {
    const relay = this.relay();
    const sender = relay ? null : this.apns();
    let out: PushOutcome;
    if (relay) out = await this.pushRelay(a, relay, nowMs);
    else if (!sender) out = { push: "push_off", delivered: 0, failed: 0 };
    else {
      const targets = this.targets();
      if (targets.length === 0) out = { push: "no_device", delivered: 0, failed: 0 };
      else {
        const { body, headers } = payloadFor(a);
        let delivered = 0;
        let failed = 0;
        let limited = 0;
        let retryAfter = Infinity;
        for (const t of targets) {
          const wait = this.budgetFor(a, t.device_id, nowMs);
          if (wait > 0) {
            limited++;
            retryAfter = Math.min(retryAfter, wait);
            continue;
          }
          const r = await sender.send(t.environment, t.token, t.bundle, body, headers);
          const sent = r.status === 200;
          this.db.prepare("INSERT INTO push_log (device_id, alert_id, level, status, reason, sent, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
            t.device_id, a.id, a.level, r.status, r.reason, sent ? 1 : 0, new Date(nowMs).toISOString(),
          );
          if (sent) delivered++;
          else {
            failed++;
            if (isDeadToken(r.status, r.reason)) this.markDead(t.token, r);
          }
        }
        if (delivered > 0) out = { push: "sent", delivered, failed };
        else if (limited > 0 && failed === 0) out = { push: "rate_limited", delivered, failed, retry_after_s: retryAfter };
        else out = { push: "failed", delivered, failed };
      }
    }
    // Notifier bridge (3.10): a question goes to each notifier that wants "question", and a security alert to each
    // that wants "security", when APNs did not deliver it, or also with APNs when the notifier says also_with_apns.
    if (a.kind === "question" || a.kind === "security") {
      const event = a.kind;
      let bridged = 0;
      for (const n of this.config.file.notifiers) {
        if (!n.events.includes(event)) continue;
        if (out.push === "sent" && !n.also_with_apns) continue;
        const lead = event === "question" ? `Question from ${a.agent}. Open Uplink.` : "Security notice. Open Uplink.";
        enqueueNotifier(this.db, n.name, event, {
          title: "Uplink",
          body: lead + (n.include_summary && a.summary ? ` ${a.summary.slice(0, 120)}` : ""),
          click: `agentuplink://alerts?id=${a.id}`,
          high: event === "security",
        }, nowMs);
        bridged++;
      }
      if (bridged > 0 && out.push !== "sent") out = { ...out, push: "bridged" };
    }
    this.db.prepare("UPDATE alerts SET push_result = ?, delivered = ?, failed = ? WHERE id = ?").run(out.push, out.delivered, out.failed, a.id);
    return out;
  }
}

/** The audit event of a security alert that reached no Uplink device. */
export const UNDELIVERED_EVENT = "alert.undelivered";

/**
 * A security alert that no Uplink device got (no Uplink push device, push off, or APNs failed) is never silently
 * lost: an `alert.undelivered` audit event records it, and `uplink status` shows the count and the
 * newest. The alert itself stays in the app's list. `reason` is the push result (bridged: a notifier took it).
 */
export function recordUndelivered(store: Store, alertId: string, reason: string, nowMs = Date.now()): void {
  store.transaction(() => store.audit({ event: UNDELIVERED_EVENT, actor: "uplink", data: { alert_id: alertId, reason } }, undefined, nowMs));
}

/**
 * The undelivered reason: the push result, or in relay mode the relay's reason (relay_401, relay_410, relay_429,
 * relay_error, no_ticket). A notifier that took the alert stays "bridged": it was not lost.
 */
export function undeliveredReason(out: PushOutcome): string {
  return out.push === "bridged" || out.reason === undefined ? out.push : out.reason;
}

/** Push stored security alerts (5.12): every active device, budget-exempt, bridged to notifiers with `security`. */
export async function pushSecurityAlerts(pusher: Pusher, store: Store, alertIds: string[], log: Logger): Promise<void> {
  for (const id of alertIds) {
    const a = store.db.prepare("SELECT body FROM alerts WHERE id = ? AND kind = 'security'").get(id) as { body: string } | undefined;
    if (!a) continue;
    let reason: string | null;
    try {
      const out = await pusher.pushAlert({ id, kind: "security", level: "active", category: null, expiresAt: null, agent: "uplink", summary: a.body });
      log("push", `security alert id=${id} push=${out.push}`);
      reason = out.delivered > 0 ? null : undeliveredReason(out);
    } catch (err) {
      log("push", `security alert id=${id} failed: ${(err as Error).name}`);
      reason = "error";
    }
    if (reason !== null) {
      try {
        recordUndelivered(store, id, reason);
      } catch (err) {
        log("push", `security alert id=${id} undelivered, not recorded: ${(err as Error).name}`);
      }
    }
  }
}

export type UndeliveredSummary = {
  count: number;
  /** The count per reason: a bridged alert does not read like a lost one. */
  by_reason: Record<string, number>;
  newest: { at: string; alert_id: string; reason: string } | null;
};

/** `uplink status`: how many security alerts reached no Uplink device, per reason, and the newest one. */
export function undeliveredSummary(db: DatabaseSync): UndeliveredSummary {
  const n = (db.prepare("SELECT count(*) AS n FROM audit_events WHERE event = ?").get(UNDELIVERED_EVENT) as { n: number }).n;
  const groups = db
    .prepare("SELECT json_extract(data_json, '$.reason') AS reason, count(*) AS n FROM audit_events WHERE event = ? GROUP BY 1 ORDER BY n DESC, reason")
    .all(UNDELIVERED_EVENT) as { reason: string | null; n: number }[];
  const by_reason: Record<string, number> = {};
  for (const g of groups) by_reason[g.reason ?? "unknown"] = g.n;
  const r = db.prepare("SELECT ts, data_json FROM audit_events WHERE event = ? ORDER BY seq DESC LIMIT 1").get(UNDELIVERED_EVENT) as { ts: string; data_json: string } | undefined;
  if (!r) return { count: n, by_reason, newest: null };
  const d = JSON.parse(r.data_json) as { alert_id: string; reason: string };
  return { count: n, by_reason, newest: { at: r.ts, alert_id: d.alert_id, reason: d.reason } };
}

/** "2 (1 bridged, 1 no_device)", or "0". */
export function undeliveredLine(u: UndeliveredSummary): string {
  const parts = Object.entries(u.by_reason).map(([k, v]) => `${v} ${k}`);
  return parts.length === 0 ? String(u.count) : `${u.count} (${parts.join(", ")})`;
}

// ---------- phone asks and the context pack (3.12) ----------

/** The lock-screen text of an answer push: never the answer itself (same rule as notify_user). */
export const ASK_ANSWERED_TEXT = "Your agent answered";

/** An answer push: the asking device's app shows "Your agent answered" and fetches the answer itself. */
export function askAnswerPayload(id: string, level: string, late = false): { body: unknown; headers: Record<string, string> } {
  const aps: Record<string, unknown> = {
    alert: { body: ASK_ANSWERED_TEXT },
    "interruption-level": level,
    "thread-id": "asks",
  };
  if (level !== "passive") aps.sound = "default";
  const headers = { "apns-push-type": "alert", "apns-priority": level === "passive" ? "5" : "10", "apns-expiration": "0" };
  // A late answer (to an expired ask) is marked in the data, never in the lock-screen text.
  return { body: { aps, uplink: { kind: "ask", id, ...(late ? { late: true } : {}) } }, headers };
}

/** The pack push: silent (content-available, background, priority 5). The app fetches R19. */
export function packPayload(): { body: unknown; headers: Record<string, string> } {
  return { body: { aps: { "content-available": 1 } }, headers: { "apns-push-type": "background", "apns-priority": "5" } };
}

export class AskPusher {
  private readonly pusher: Pusher;
  private readonly db: DatabaseSync;
  private readonly config: Config;
  constructor(pusher: Pusher, db: DatabaseSync, config: Config) {
    this.pusher = pusher;
    this.db = db;
    this.config = config;
  }

  private bundles(): string {
    return JSON.stringify(this.config.env.apnsBundleIds);
  }

  /** The asking device only: its active rows whose bundle is in UPLINK_APNS_BUNDLE_IDS. */
  askTargets(deviceId: string): Target[] {
    return this.db
      .prepare(
        "SELECT p.token, p.device_id, p.environment, p.bundle FROM push_devices p JOIN devices d ON d.id = p.device_id " +
          "WHERE p.active = 1 AND d.state = 'active' AND p.device_id = ? AND p.bundle IN (SELECT value FROM json_each(?)) ORDER BY p.registered_at",
      )
      .all(deviceId, this.bundles()) as Target[];
  }

  /** Every active device with the pack flag whose bundle is in UPLINK_APNS_BUNDLE_IDS. */
  packTargets(): Target[] {
    return this.db
      .prepare(
        "SELECT p.token, p.device_id, p.environment, p.bundle FROM push_devices p JOIN devices d ON d.id = p.device_id " +
          "WHERE p.active = 1 AND d.state = 'active' AND d.pack_access = 1 AND p.bundle IN (SELECT value FROM json_each(?)) ORDER BY p.registered_at",
      )
      .all(this.bundles()) as Target[];
  }

  /** Send to each target with the row's bundle as the topic. Not counted in the push budget (no push_log row). */
  private async sendAll(targets: Target[], p: { body: unknown; headers: Record<string, string> }): Promise<PushOutcome> {
    const sender = this.pusher.apns();
    if (!sender) return { push: "push_off", delivered: 0, failed: 0 };
    if (targets.length === 0) return { push: "no_device", delivered: 0, failed: 0 };
    let delivered = 0;
    let failed = 0;
    for (const t of targets) {
      const r = await sender.send(t.environment, t.token, t.bundle, p.body, p.headers);
      if (r.status === 200) delivered++;
      else {
        failed++;
        if (isDeadToken(r.status, r.reason)) this.pusher.markDead(t.token, r);
      }
    }
    return { push: delivered > 0 ? "sent" : "failed", delivered, failed };
  }

  /** answer_ask: push to the asking device; bridge to notifiers with ask.answered when APNs did not deliver it. */
  async pushAnswer(a: { id: string; deviceId: string; level: string; late?: boolean }, nowMs = Date.now()): Promise<PushOutcome> {
    let out = await this.sendAll(this.askTargets(a.deviceId), askAnswerPayload(a.id, a.level, a.late === true));
    let bridged = 0;
    for (const n of this.config.file.notifiers) {
      if (!n.events.includes("ask.answered")) continue;
      if (!n.also_with_apns && out.push === "sent") continue;
      // No answer text ever goes to a notifier: it would pass through the notifier's servers (3.10).
      enqueueNotifier(this.db, n.name, "ask.answered", {
        title: "Earshot", body: "Your agent answered. Open Earshot.", click: `earshot://asks?id=${a.id}`, high: false, link_title: "Open in Earshot",
      }, nowMs);
      bridged++;
    }
    if (bridged > 0 && out.push !== "sent") out = { ...out, push: "bridged" };
    return out;
  }

  /** put_context_pack: one silent push to each flagged device. */
  async pushPack(): Promise<PushOutcome> {
    return this.sendAll(this.packTargets(), packPayload());
  }
}

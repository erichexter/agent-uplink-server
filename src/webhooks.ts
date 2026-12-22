// Webhooks (spec 3.9). Events leave through the outbox (outbox.ts) with the notifier retry schedule.
// - Signature: X-Uplink-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>, made FRESH on every attempt.
//   Receivers reject a `t` older than 300 s (verifyWebhook) and dedupe by the body `id`.
// - X-Uplink-Delivery is a fresh dlv_ id per attempt; the body `id` (evt_) stays the same on every attempt.
// - Transport: https, or http to a literal loopback or 100.64.0.0/10 address (config.ts webhookUrlOk; no DNS lookup).
// - Redirects are never followed (a 3xx is a failure). At most 4 KB of the response is read, and only the status
//   reaches the log and last_error. The secret never reaches a log line, an error text or the database.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Config, Webhook, WebhookScope } from "./config.ts";
import { newId } from "./util.ts";

export const REPLAY_WINDOW_S = 300;
export const SEND_TIMEOUT_MS = 5000;

export type Delivery = { ok: boolean; error: string | null };
export const MAX_RESPONSE_BYTES = 4096;

/** The body every target gets: {id, type, created_at, data}. */
export type WebhookEvent = { id: string; type: string; created_at: string; data: Record<string, unknown> };

export function sign(secret: string, t: number, body: string): string {
  return createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
}

export function signatureHeader(secret: string, t: number, body: string): string {
  return `t=${t},v1=${sign(secret, t, body)}`;
}

/**
 * Reference check for a receiver (the M3 adapter uses the same rules): the header parses, `t` is not older than
 * 300 s (and not more than 300 s in the future), and v1 matches in constant time.
 */
export function verifyWebhook(secret: string, header: string | undefined, body: string, nowS = Math.floor(Date.now() / 1000)): boolean {
  if (!header) return false;
  const parts = new Map(header.split(",").map((p) => {
    const i = p.indexOf("=");
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string];
  }));
  const tText = parts.get("t");
  const v1 = parts.get("v1");
  if (!tText || !/^\d{1,12}$/.test(tText) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const t = Number(tText);
  if (Math.abs(nowS - t) > REPLAY_WINDOW_S) return false;
  return timingSafeEqual(Buffer.from(sign(secret, t, body), "hex"), Buffer.from(v1, "hex"));
}

/** `*` means every event except test.ping, and except location.received without the location scope. */
export function wants(hook: Webhook, type: string): boolean {
  if (hook.events.includes(type)) return true;
  if (!hook.events.includes("*") || type === "test.ping") return false;
  return type !== "location.received" || hook.scopes.includes("location");
}

/**
 * Queue one event for every target that wants it. `build` makes the `data` for one target's scopes (an allow-list,
 * webhook-payloads.ts); null means "not for this target". Call it inside the transaction of the change (spec 3.9),
 * so the event exists if and only if the change does. Returns the event id (the same for every target), or null.
 */
export function enqueueWebhook(
  db: DatabaseSync,
  config: Config,
  type: string,
  build: (scopes: WebhookScope[]) => Record<string, unknown> | null,
  nowMs = Date.now(),
): string | null {
  const hooks = config.file.webhooks.filter((h) => wants(h, type));
  if (hooks.length === 0) return null;
  const at = new Date(nowMs).toISOString();
  const id = newId("evt");
  const ins = db.prepare("INSERT INTO outbox (id, kind, target, type, body_json, created_at, next_at) VALUES (?, 'webhook', ?, ?, ?, ?, ?)");
  let queued = 0;
  for (const h of hooks) {
    const data = build(h.scopes);
    if (data === null) continue;
    const event: WebhookEvent = { id, type, created_at: at, data };
    // The outbox row id is per target; the body id is per event (receivers dedupe by it).
    ins.run(newId("evt"), h.name, type, JSON.stringify(event), at, at);
    queued++;
  }
  return queued > 0 ? id : null;
}

/** Read at most `max` bytes of a response, then drop the rest. */
async function drain(r: Response, max = MAX_RESPONSE_BYTES): Promise<void> {
  if (!r.body) return;
  const reader = r.body.getReader();
  let n = 0;
  try {
    while (n < max) {
      const { done, value } = await reader.read();
      if (done) return;
      n += value.byteLength;
    }
    await reader.cancel();
  } catch {
    // a broken body changes nothing: the status decides
  }
}

/** One signed POST. `t` and the signature are made now, for this attempt only. */
export async function deliverWebhook(hook: Webhook, secret: string, body: string, type: string, nowMs = Date.now()): Promise<Delivery & { status: number }> {
  const t = Math.floor(nowMs / 1000);
  try {
    const r = await fetch(hook.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "uplink-server",
        "X-Uplink-Event": type,
        "X-Uplink-Delivery": newId("dlv"),
        "X-Uplink-Signature": signatureHeader(secret, t, body),
      },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await drain(r);
    const ok = r.status >= 200 && r.status < 300;
    return { ok, error: ok ? null : `HTTP ${r.status}`, status: r.status };
  } catch (err) {
    return { ok: false, error: (err as Error).name === "TimeoutError" ? "timeout" : "network error", status: 0 };
  }
}

export function secretFor(config: Config, name: string): string | undefined {
  return config.env.webhookSecrets[name];
}

/** The hook answered 2xx: it is not failing any more. */
export function markOk(db: DatabaseSync, name: string, nowIsoText: string): void {
  db.prepare(
    "INSERT INTO webhook_state (name, last_ok_at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET failing_since = NULL, last_error = NULL, last_ok_at = excluded.last_ok_at",
  ).run(name, nowIsoText);
}

/** An event went dead after the last retry: the hook is failing (doctor shows it) until its next 2xx. */
export function markFailing(db: DatabaseSync, name: string, error: string | null, eventRowId: string, nowIsoText: string): void {
  db.prepare(
    `INSERT INTO webhook_state (name, failing_since, last_error, last_dead_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET failing_since = COALESCE(webhook_state.failing_since, excluded.failing_since),
       last_error = excluded.last_error, last_dead_id = excluded.last_dead_id`,
  ).run(name, nowIsoText, error, eventRowId);
}

export type HookHealth = { name: string; failing_since: string | null; last_error: string | null; dead: number };

export function hookHealth(db: DatabaseSync, config: Config): HookHealth[] {
  return config.file.webhooks.map((h) => {
    const s = db.prepare("SELECT failing_since, last_error FROM webhook_state WHERE name = ?").get(h.name) as
      | { failing_since: string | null; last_error: string | null }
      | undefined;
    const dead = Number((db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'webhook' AND target = ? AND dead_at IS NOT NULL").get(h.name) as { n: number }).n);
    return { name: h.name, failing_since: s?.failing_since ?? null, last_error: s?.last_error ?? null, dead };
  });
}

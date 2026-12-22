// The outbox (spec 3.8, 3.10): notifier messages leave through it, with retries at 10 s, 1 min, 5 min, 30 min
// and 2 h, then dead (kept 7 days). Webhooks (webhooks.ts) use the same rows and schedule: at most 5 retries, then the
// event is dead and the hook is marked failing. A message is done on a 2xx within 5 s.
import type { DatabaseSync } from "node:sqlite";
import type { Config, Notifier } from "./config.ts";
import type { Logger } from "./util.ts";
import { newId, nowIso } from "./util.ts";
import { deliverWebhook, markFailing, markOk, secretFor } from "./webhooks.ts";

export const RETRY_S = [10, 60, 300, 1800, 7200];
export const SEND_TIMEOUT_MS = 5000;
export const PUSHOVER_URL = "https://api.pushover.net/1/messages.json";

/** What a notifier sends. `click` is the agentuplink:// tap link. */
export type NotifierMessage = { title: string; body: string; click: string; high: boolean; link_title?: string };

export function enqueueNotifier(db: DatabaseSync, target: string, type: string, msg: NotifierMessage, nowMs = Date.now()): string {
  const id = newId("evt");
  db.prepare("INSERT INTO outbox (id, kind, target, type, body_json, created_at, next_at) VALUES (?, 'notifier', ?, ?, ?, ?, ?)").run(
    id, target, type, JSON.stringify(msg), new Date(nowMs).toISOString(), new Date(nowMs).toISOString(),
  );
  return id;
}

export type Delivery = { ok: boolean; error: string | null };

/** One HTTP request for one message. Secrets (ntfy token, Pushover keys) go in headers or the form, never in logs. */
export async function deliverNotifier(n: Notifier, msg: NotifierMessage, config: Config, pushoverUrl = PUSHOVER_URL): Promise<Delivery> {
  const e = config.env;
  let url: string;
  let init: RequestInit;
  if (n.type === "ntfy") {
    const headers: Record<string, string> = {
      Title: msg.title,
      Click: msg.click,
      Priority: msg.high ? "high" : "default",
      "Content-Type": "text/plain; charset=utf-8",
    };
    if (e.ntfyToken) headers.Authorization = `Bearer ${e.ntfyToken}`;
    url = n.url as string;
    init = { method: "POST", headers, body: msg.body };
  } else {
    const form = new URLSearchParams({
      token: e.pushoverToken ?? "",
      user: e.pushoverUser ?? "",
      title: msg.title,
      message: msg.body,
      url: msg.click,
      url_title: msg.link_title ?? "Open in Uplink",
      priority: msg.high ? "1" : "0",
    });
    url = pushoverUrl;
    init = { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() };
  }
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    await r.arrayBuffer().catch(() => undefined);
    return r.ok ? { ok: true, error: null } : { ok: false, error: `HTTP ${r.status}` };
  } catch (err) {
    return { ok: false, error: (err as Error).name === "TimeoutError" ? "timeout" : "network error" };
  }
}

type Row = { id: string; kind: string; target: string; type: string; body_json: string; attempts: number };

export class OutboxWorker {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private readonly db: DatabaseSync;
  private readonly config: Config;
  private readonly log: Logger;
  private readonly opts: { timeScale?: number; pushoverUrl?: string };
  constructor(db: DatabaseSync, config: Config, log: Logger, opts: { timeScale?: number; pushoverUrl?: string } = {}) {
    this.db = db;
    this.config = config;
    this.log = log;
    this.opts = opts;
  }

  start(intervalMs = 1000): void {
    this.timer = setInterval(() => void this.runOnce(), intervalMs * (this.opts.timeScale ?? 1));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Send every due message once. Returns how many were tried. */
  async runOnce(nowMs = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const rows = this.db
        .prepare("SELECT id, kind, target, type, body_json, attempts FROM outbox WHERE done_at IS NULL AND dead_at IS NULL AND next_at <= ? ORDER BY next_at LIMIT 50")
        .all(new Date(nowMs).toISOString()) as Row[];
      for (const r of rows) await this.tryOne(r, nowMs);
      return rows.length;
    } finally {
      this.running = false;
    }
  }

  private async tryOne(r: Row, nowMs: number): Promise<void> {
    if (r.kind === "webhook") return this.tryWebhook(r, nowMs);
    const n = this.config.file.notifiers.find((x) => x.name === r.target);
    const attempts = r.attempts + 1;
    const d: Delivery = n
      ? await deliverNotifier(n, JSON.parse(r.body_json) as NotifierMessage, this.config, this.opts.pushoverUrl)
      : { ok: false, error: "notifier not in config" };
    const now = Date.now();
    if (d.ok) {
      this.db.prepare("UPDATE outbox SET attempts = ?, done_at = ?, last_error = NULL WHERE id = ?").run(attempts, new Date(now).toISOString(), r.id);
      this.log("notifier", `sent ${r.target} type=${r.type} id=${r.id} attempt=${attempts}`);
      return;
    }
    const delay = RETRY_S[attempts - 1];
    if (delay === undefined || !n) {
      this.db.prepare("UPDATE outbox SET attempts = ?, dead_at = ?, last_error = ? WHERE id = ?").run(attempts, new Date(now).toISOString(), d.error, r.id);
      this.log("notifier", `dead ${r.target} type=${r.type} id=${r.id} after ${attempts} tries: ${d.error}`);
      return;
    }
    const next = new Date(now + delay * 1000 * (this.opts.timeScale ?? 1)).toISOString();
    this.db.prepare("UPDATE outbox SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?").run(attempts, next, d.error, r.id);
    this.log("notifier", `retry ${r.target} type=${r.type} id=${r.id} attempt=${attempts}: ${d.error}`);
  }
  /** One webhook attempt: a fresh signature, then done, retry or dead (and the hook marked failing). */
  private async tryWebhook(r: Row, nowMs: number): Promise<void> {
    const hook = this.config.file.webhooks.find((h) => h.name === r.target);
    const secret = hook ? secretFor(this.config, hook.name) : undefined;
    const attempts = r.attempts + 1;
    const d = hook && secret ? await deliverWebhook(hook, secret, r.body_json, r.type, nowMs) : { ok: false, error: "webhook not in config", status: 0 };
    const now = nowMs;
    const at = new Date(now).toISOString();
    if (d.ok) {
      this.db.prepare("UPDATE outbox SET attempts = ?, done_at = ?, last_error = NULL WHERE id = ?").run(attempts, at, r.id);
      markOk(this.db, r.target, at);
      this.log("webhook", `sent ${r.target} type=${r.type} attempt=${attempts} status=${d.status}`);
      return;
    }
    const delay = RETRY_S[attempts - 1];
    if (delay === undefined || !hook) {
      this.db.prepare("UPDATE outbox SET attempts = ?, dead_at = ?, last_error = ? WHERE id = ?").run(attempts, at, d.error, r.id);
      markFailing(this.db, r.target, d.error, r.id, at);
      this.log("webhook", `dead ${r.target} type=${r.type} after ${attempts} tries: ${d.error}; hook marked failing`);
      return;
    }
    const next = new Date(now + delay * 1000 * (this.opts.timeScale ?? 1)).toISOString();
    this.db.prepare("UPDATE outbox SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?").run(attempts, next, d.error, r.id);
    this.log("webhook", `retry ${r.target} type=${r.type} attempt=${attempts}: ${d.error}`);
  }
}

/** Retention: dead rows go after 7 days (spec 3.9); done rows after 7 days too. */
export function pruneOutbox(db: DatabaseSync, nowMs: number): number {
  const c = new Date(nowMs - 7 * 86_400_000).toISOString();
  return Number(db.prepare("DELETE FROM outbox WHERE (dead_at IS NOT NULL AND dead_at < ?) OR (done_at IS NOT NULL AND done_at < ?)").run(c, c).changes);
}

export { nowIso };

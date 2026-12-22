// S5 CLI: webhook secret | test | dead | replay, and the webhook lines of doctor.
import { randomBytes } from "node:crypto";
import type { Config } from "./config.ts";
import { WEBHOOK_SECRET_MIN } from "./config.ts";
import type { Check } from "./s4-cli.ts";
import { S4UsageError } from "./s4-cli.ts";
import type { Store } from "./store.ts";
import { newId, nowIso } from "./util.ts";
import { deliverWebhook, hookHealth, markOk, secretFor } from "./webhooks.ts";

const NAME_RE = /^[a-z0-9_]{1,32}$/;

/**
 * `webhook secret <name>`: 32 random bytes (base64url, 43 characters), printed ONCE with the .env line. Nothing is
 * stored: the operator puts it in .env and in the receiver. The server reads it from the env only.
 */
export function webhookSecret(name: string, out: (l: string) => void): number {
  if (!NAME_RE.test(name)) throw new S4UsageError("a webhook name is 1-32 of a-z, 0-9 and _");
  const secret = randomBytes(32).toString("base64url");
  if (secret.length < WEBHOOK_SECRET_MIN) throw new Error("secret too short"); // cannot happen: 43 > 32
  out(`UPLINK_WEBHOOK_SECRET_${name.toUpperCase()}=${secret}`);
  out("This secret is shown once and is not stored. Put the line in .env and the secret in the receiver, then restart.");
  return 0;
}

/** `webhook test <name>`: one signed test.ping, sent now (not through the outbox). Prints the status only. */
export async function webhookTest(config: Config, store: Store, name: string, out: (l: string) => void): Promise<number> {
  const hook = config.file.webhooks.find((h) => h.name === name);
  if (!hook) throw new S4UsageError(`no webhook ${name} in config/uplink.yaml`);
  const secret = secretFor(config, name) as string; // the config check makes sure it is there
  const at = nowIso();
  const body = JSON.stringify({ id: newId("evt"), type: "test.ping", created_at: at, data: { hook: name } });
  const d = await deliverWebhook(hook, secret, body, "test.ping");
  if (d.ok) markOk(store.db, name, at);
  out(d.ok ? `webhook ${name}: ok status=${d.status}` : `webhook ${name}: failed (${d.error})`);
  return d.ok ? 0 : 1;
}

type DeadRow = { id: string; target: string; type: string; body_json: string; attempts: number; dead_at: string; last_error: string | null };

/** `webhook dead [--name <hook>]`: the dead events (kept 7 days). Ids, type, tries and error only: never a body. */
export function webhookDead(config: Config, store: Store, name: string | undefined, out: (l: string) => void): number {
  if (name !== undefined && !config.file.webhooks.some((h) => h.name === name)) throw new S4UsageError(`no webhook ${name} in config/uplink.yaml`);
  const rows = store.db
    .prepare("SELECT id, target, type, body_json, attempts, dead_at, last_error FROM outbox WHERE kind = 'webhook' AND dead_at IS NOT NULL AND (? IS NULL OR target = ?) ORDER BY dead_at")
    .all(name ?? null, name ?? null) as DeadRow[];
  if (rows.length === 0) out("no dead webhook events");
  for (const r of rows) {
    const evt = (JSON.parse(r.body_json) as { id: string }).id;
    out(`${evt} hook=${r.target} type=${r.type} tries=${r.attempts} dead_at=${r.dead_at} error=${r.last_error ?? "-"}`);
  }
  return 0;
}

/**
 * `webhook replay <evt_id> [--name <hook>]`: queue a dead event again. The body (and so its id) stays the same;
 * the delivery gets a fresh `t`, signature and dlv_ id, so receivers that saw it can dedupe by the id.
 */
export function webhookReplay(config: Config, store: Store, evtId: string, name: string | undefined, out: (l: string) => void): number {
  if (!/^evt_[0-9a-z]{20}$/.test(evtId)) throw new S4UsageError("an event id looks like evt_ and 20 characters (see: uplink webhook dead)");
  const rows = (store.db
    .prepare("SELECT id, target, body_json FROM outbox WHERE kind = 'webhook' AND dead_at IS NOT NULL AND (? IS NULL OR target = ?)")
    .all(name ?? null, name ?? null) as { id: string; target: string; body_json: string }[])
    .filter((r) => (JSON.parse(r.body_json) as { id: string }).id === evtId);
  if (rows.length === 0) throw new S4UsageError(`no dead event ${evtId}${name ? ` for ${name}` : ""} (see: uplink webhook dead)`);
  const now = nowIso();
  const up = store.db.prepare("UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ?, last_error = NULL WHERE id = ?");
  for (const r of rows) {
    up.run(now, r.id);
    out(`queued ${evtId} for ${r.target}`);
  }
  return 0;
}

/** Doctor lines: a failing hook is FAIL; dead events of a hook that works again are WARN. */
export function webhookChecks(config: Config, store: Store): Check[] {
  return hookHealth(store.db, config).map((h): Check => {
    if (h.failing_since)
      return { level: "FAIL", name: `webhook ${h.name}`, text: `failing since ${h.failing_since} (${h.last_error ?? "error"}) -> check the receiver, then: uplink webhook dead --name ${h.name}; uplink webhook replay <evt_id>` };
    if (h.dead > 0) return { level: "WARN", name: `webhook ${h.name}`, text: `${h.dead} dead event(s) in the last 7 days -> uplink webhook dead --name ${h.name}` };
    return { level: "OK", name: `webhook ${h.name}`, text: "no failures" };
  });
}

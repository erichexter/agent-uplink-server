// Webhook payloads. Every `data` is built from an ALLOW-LIST of named fields:
// nothing is copied through. By default a payload holds the event kind, ids and times only.
// - Scope `location` adds position data: location.received items, the presence status and place, and the context
//   values of `net`, `bt` and `route`. location.received needs that scope (config check).
// - Scope `health` adds the `health` member values (and only while they are fresh, 2 h, as get_context).
// - No other member value ever goes out: an unknown member, `note`, `share_debug`, `trip`, `answer` and the rest
//   leave as names only.
import type { WebhookScope } from "./config.ts";
import { HEALTH_MAX_AGE_S, type ContextState } from "./context.ts";

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => x !== null && typeof x === "object" && !Array.isArray(x);
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
const text = (x: unknown, max = 64) => (typeof x === "string" && x.length <= max ? x : undefined);

/** Only the fields named here, each with its type. A field of the wrong type is left out. */
function pick(src: Obj, fields: Record<string, (x: unknown) => unknown>): Obj {
  const out: Obj = {};
  for (const [k, check] of Object.entries(fields)) {
    if (!Object.hasOwn(src, k)) continue;
    const v = check(src[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const regions = (x: unknown) =>
  Array.isArray(x) && x.length <= 32 && x.every((r) => typeof r === "string" && r.length <= 64) ? [...(x as string[])] : undefined;

/** OwnTracks location fields (no SSID, BSSID or context). Transitions add `event` and `desc`. */
export const ITEM_FIELDS: Record<string, (x: unknown) => unknown> = {
  _type: (x) => (x === "location" || x === "transition" ? x : undefined),
  tid: (x) => text(x, 8),
  tst: num, lat: num, lon: num, acc: num, alt: num, vel: num, cog: num, batt: num, bs: num, m: num, created_at: num,
  conn: (x) => text(x, 4),
  inregions: regions,
  event: (x) => (x === "enter" || x === "leave" ? x : undefined),
  desc: (x) => text(x, 64),
};

/** The fix that the server stored, in OwnTracks fields. `fix` is the mapped fix (for the webhook item shape). */
export function locationItem(item: Obj, fix: { tid: string | null; tst: number | null; lat: number; lon: number; acc: number | null; vel: number | null; batt: number | null }): Obj {
  if (item._type === "location" || item._type === "transition") return pick(item, ITEM_FIELDS);
  return pick({ _type: "location", ...fix }, ITEM_FIELDS);
}

export function locationReceived(scopes: WebhookScope[], p: { tid: string | null; device_id: string; received_at: string; items: Obj[] }): Obj | null {
  if (!scopes.includes("location")) return null; // never sent without the scope
  return { tid: p.tid, device_id: p.device_id, received_at: p.received_at, items: p.items.map((i) => pick(i, ITEM_FIELDS)) };
}

export function presenceChanged(scopes: WebhookScope[], p: { changed_at: string; status: string; previous: string; place: string | null }): Obj {
  if (!scopes.includes("location")) return { changed_at: p.changed_at };
  return { changed_at: p.changed_at, status: p.status, previous: p.previous, place: p.place };
}

const MEMBER_FIELDS: Record<string, { scope: WebhookScope; fields: Record<string, (x: unknown) => unknown> }> = {
  net: { scope: "location", fields: { type: (x) => text(x, 16), ssid: (x) => text(x, 64), bssid: (x) => text(x, 32) } },
  bt: { scope: "location", fields: { name: (x) => text(x, 64), event: (x) => text(x, 16), device: (x) => text(x, 64), state: (x) => text(x, 16) } },
  route: { scope: "location", fields: { type: (x) => text(x, 32), name: (x) => text(x, 64) } },
  health: { scope: "health", fields: { steps_today: num, hr: num, hr_rest: num, sleep_h: num, workout: (x) => text(x, 64) } },
};

export function contextChanged(scopes: WebhookScope[], p: { changed_at: string; names: string[]; state: ContextState }, nowMs = Date.now()): Obj {
  const out: Obj = { changed_at: p.changed_at, members: [...p.names] };
  const values: Obj = {};
  for (const name of p.names) {
    const rule = Object.hasOwn(MEMBER_FIELDS, name) ? MEMBER_FIELDS[name] : undefined;
    if (!rule || !scopes.includes(rule.scope)) continue;
    const m = p.state.members[name];
    if (!m || !isObj(m.value)) continue;
    if (name === "health") {
      const t = Date.parse(m.received_at);
      if (!(Number.isFinite(t) && (nowMs - t) / 1000 <= HEALTH_MAX_AGE_S)) continue;
    }
    values[name] = pick(m.value, rule.fields);
  }
  if (Object.keys(values).length > 0) out.values = values;
  return out;
}

export const answerReceived = (p: { alert_id: string | null; answer_seq: number; at: number }): Obj => ({
  alert_id: p.alert_id, answer_seq: p.answer_seq, at: p.at,
});

export const uploadReceived = (p: { upload_id: string; device_id: string; received_at: string }): Obj => ({
  upload_id: p.upload_id, device_id: p.device_id, received_at: p.received_at,
});

// Phone asks (3.12). Text, hint and attachments only for a hook with the scope `inbox`.
export function askReceived(
  scopes: WebhookScope[],
  p: { id: string; device_id: string; kind: string; hint: string | null; received_at: string; text: string; attachments: Obj[] },
): Obj {
  const out: Obj = { id: p.id, device_id: p.device_id, kind: p.kind, received_at: p.received_at };
  const askTextAllowed = scopes.includes("inbox");
  if (!askTextAllowed) return out;
  // The hint tells what the user asked for (a route, a search), so it goes with the text: scope inbox only.
  return { ...out, text: p.text, hint: p.hint, attachments: p.attachments.map((a) => ({ kind: a.kind, label: a.label, value: a.value })) };
}

export function askAnswered(
  scopes: WebhookScope[],
  p: { id: string; device_id: string; state: string; answered_at: string; late: boolean; text: string; short: string | null },
): Obj {
  const out: Obj = { id: p.id, device_id: p.device_id, state: p.state, answered_at: p.answered_at, late: p.late };
  const answerTextAllowed = scopes.includes("inbox");
  if (!answerTextAllowed) return out;
  return { ...out, text: p.text, short: p.short };
}

// Diagnostics logs: ids, size and time only, for every hook scope. The log text never goes out.
export const diagnosticsReceived = (p: { id: string; device_id: string; bytes: number; received_at: string }): Obj => ({
  id: p.id, device_id: p.device_id, bytes: p.bytes, received_at: p.received_at,
});

// Context ingest (spec 3.6): parseContext, mergeContext, contextView and every member check (btSaysVehicle,
// routeSaysDriving). The state is kept in the store (`context_members`, `meta.context_tid`).
//
// Rules (as in the original):
//   - A bad context (not an object, v !== 1, over 8 KB, too many members, a bad member name) is ignored as a
//     whole. The location itself is still accepted.
//   - A known member with a bad shape is dropped alone; the other members still merge.
//   - Unknown members are stored.
//   - Evidence (motion, route, bt, net) counts only for the tid that sent the context, and only while fresh.
import type { DatabaseSync } from "node:sqlite";

export const CONTEXT_MAX_BYTES = 8 * 1024;
export const MAX_MEMBERS = 32;
export const MEMBER_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const MOTION_TYPES = ["stationary", "walking", "running", "cycling", "automotive", "unknown"];
export const CONF = ["low", "medium", "high"];
export const TRIP_STATES = ["planned", "active", "arrived", "cancelled"];
export const HEALTH_MAX_AGE_S = 2 * 60 * 60;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => x !== null && typeof x === "object" && !Array.isArray(x);
const optStr = (x: unknown, max = 64) => x === undefined || x === null || (typeof x === "string" && x.length <= max);
const optBool = (x: unknown) => x === undefined || x === null || typeof x === "boolean";
const optNum = (x: unknown) => x === undefined || x === null || (typeof x === "number" && Number.isFinite(x));

// Shape checks for known members. An error string, or null when OK. Ported as they are.
export const CHECKS: Record<string, (m: unknown) => string | null> = {
  motion: (m) =>
    !isObj(m) ? "not an object"
    : !MOTION_TYPES.includes(m.type as string) ? "bad type"
    : !(m.conf === undefined || CONF.includes(m.conf as string)) ? "bad conf"
    : !optNum(m.since) ? "bad since" : null,
  battery: (m) =>
    !isObj(m) ? "not an object"
    : !(optNum(m.level) && (m.level == null || ((m.level as number) >= 0 && (m.level as number) <= 1))) ? "bad level"
    : !optBool(m.lowPower) ? "bad lowPower"
    : !optStr(m.state, 16) || !optStr(m.thermal, 16) ? "bad state/thermal" : null,
  net: (m) =>
    !isObj(m) ? "not an object"
    : !optStr(m.type, 16) ? "bad type"
    : !optStr(m.ssid, 64) || !optStr(m.bssid, 32) ? "bad ssid/bssid"
    : !optBool(m.expensive) || !optBool(m.constrained) ? "bad flags" : null,
  bt: (m) =>
    !isObj(m) ? "not an object"
    : !optStr(m.name, 64) || !optStr(m.event, 16) || !optStr(m.device, 64) || !optStr(m.state, 16) ? "bad fields" : null,
  focus: (m) => (!isObj(m) ? "not an object" : !optStr(m.name, 64) || !optBool(m.on) ? "bad fields" : null),
  route: (m) => (!isObj(m) ? "not an object" : !optStr(m.type, 32) || !optStr(m.name, 64) ? "bad fields" : null),
  note: (m) => (!isObj(m) ? "not an object" : !optStr(m.kind, 16) || !optStr(m.text, 500) || !optNum(m.at) ? "bad fields" : null),
  health: (m) =>
    !isObj(m) ? "not an object"
    : !optNum(m.steps_today) || !optNum(m.hr) || !optNum(m.hr_rest) || !optNum(m.sleep_h) || !optStr(m.workout, 64) ? "bad fields" : null,
  share_debug: (m) =>
    !isObj(m) ? "not an object"
    : !optStr(m.reason, 64) || !optStr(m.text, 2000) || !optStr(m.url, 1024) || !optStr(m.resolved_url, 1024) ? "bad fields"
    : !optNum(m.at) ? "bad at"
    : !(m.types === undefined || m.types === null ||
        (Array.isArray(m.types) && m.types.length <= 8 && m.types.every((t) => typeof t === "string" && t.length <= 64))) ? "bad types" : null,
  trip: (m) => {
    if (!isObj(m)) return "not an object";
    if (!TRIP_STATES.includes(m.state as string)) return "bad state";
    if (!optStr(m.source, 16) || !optStr(m.eta_src, 16) || !optStr(m.url, 512)) return "bad source/eta_src/url";
    if (!optNum(m.eta) || !optNum(m.started_at)) return "bad eta/started_at";
    const d = m.dest;
    const destOk =
      d === undefined || d === null ||
      (isObj(d) && optStr(d.name, 128) && optStr(d.address, 256) && optNum(d.lat) && optNum(d.lon) &&
        (d.lat == null || Math.abs(d.lat as number) <= 90) && (d.lon == null || Math.abs(d.lon as number) <= 180));
    return destOk ? null : "bad dest";
  },
  answer: (m) =>
    !isObj(m) ? "not an object"
    : !(typeof m.id === "string" && m.id.length <= 64) ? "bad id"
    : !(typeof m.choice === "string" && m.choice.length <= 64) ? "bad choice"
    : !(typeof m.at === "number" && Number.isFinite(m.at)) ? "bad at" : null,
};

export type Parsed = { ok: true; members: Obj; dropped: { name: string; error: string }[] } | { ok: false; error: string };

/** Validate a raw `context` value. `v` is not a member. */
export function parseContext(raw: unknown): Parsed {
  if (!isObj(raw)) return { ok: false, error: "context is not an object" };
  if (raw.v !== 1) return { ok: false, error: "context.v is not 1" };
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(raw));
  } catch {
    return { ok: false, error: "context not serializable" };
  }
  if (size > CONTEXT_MAX_BYTES) return { ok: false, error: `context is ${size} bytes (max ${CONTEXT_MAX_BYTES})` };
  const names = Object.keys(raw).filter((k) => k !== "v");
  if (names.length > MAX_MEMBERS) return { ok: false, error: "too many context members" };
  const bad = names.find((k) => !MEMBER_RE.test(k));
  if (bad !== undefined) return { ok: false, error: "bad member name: " + String(bad).slice(0, 40) };
  const members: Obj = {};
  const dropped: { name: string; error: string }[] = [];
  for (const k of names) {
    const check = CHECKS[k];
    const err = check ? check(raw[k]) : null;
    if (err) dropped.push({ name: k, error: err });
    else members[k] = raw[k];
  }
  return { ok: true, members, dropped };
}

export type Member = { value: unknown; received_at: string; tst: number | null };
export type ContextState = { v: 1; tid: string | null; updated_at: string | null; members: Record<string, Member> };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Merge parsed members into the state. received_at refreshes on every receipt (so a 30-min snapshot keeps
 * evidence fresh); `changed` lists only members whose value differs.
 */
export function mergeContext(
  prev: ContextState | null,
  members: Obj,
  opts: { nowIso: string; tid?: string | null; tst?: unknown },
): { state: ContextState; changed: string[] } {
  const state: ContextState = prev ? { ...prev, members: { ...prev.members } } : { v: 1, tid: null, updated_at: null, members: {} };
  const changed: string[] = [];
  for (const [k, value] of Object.entries(members)) {
    const old = state.members[k];
    if (!old || !same(old.value, value)) changed.push(k);
    state.members[k] = { value, received_at: opts.nowIso, tst: typeof opts.tst === "number" ? opts.tst : null };
  }
  state.v = 1;
  state.tid = opts.tid ?? state.tid ?? null;
  state.updated_at = opts.nowIso;
  return { state, changed };
}

function freshMember(state: ContextState | null, name: string, tid: string | null, nowMs: number, freshS: number): Obj | null {
  if (!state || !state.members[name]) return null;
  if (state.tid && tid !== state.tid) return null; // evidence is per sender (tid)
  const m = state.members[name] as Member;
  const t = Date.parse(m.received_at);
  if (!Number.isFinite(t) || nowMs - t > freshS * 1000) return null;
  return isObj(m.value) ? m.value : null;
}

/** Fresh context says the phone is in a vehicle (automotive, medium/high confidence). */
export function motionSaysDriving(state: ContextState | null, tid: string | null, freshS: number, nowMs = Date.now()): boolean {
  const m = freshMember(state, "motion", tid, nowMs, freshS);
  return !!m && m.type === "automotive" && (m.conf === "medium" || m.conf === "high");
}

/** Fresh context says the audio goes to a car: type carAudio, or CarPlay by name. */
export function routeSaysDriving(state: ContextState | null, tid: string | null, freshS: number, nowMs = Date.now()): boolean {
  const r = freshMember(state, "route", tid, nowMs, freshS);
  return !!r && (r.type === "carAudio" || (typeof r.name === "string" && /carplay/i.test(r.name)));
}

/** Fresh context says the phone is connected to a vehicle's Bluetooth. Names compare without case or punctuation. */
export function btSaysVehicle(state: ContextState | null, tid: string | null, devices: string[], freshS: number, nowMs = Date.now()): boolean {
  const b = freshMember(state, "bt", tid, nowMs, freshS);
  if (!b || b.state !== "connected" || typeof b.device !== "string") return false;
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const d = norm(b.device);
  return d.length > 0 && devices.some((n) => norm(n) === d);
}

/** Fresh context says the phone is on a home Wi-Fi network. */
export function wifiSaysHome(state: ContextState | null, tid: string | null, homeSsids: string[], freshS: number, nowMs = Date.now()): boolean {
  const n = freshMember(state, "net", tid, nowMs, freshS);
  return !!n && n.type === "wifi" && typeof n.ssid === "string" && homeSsids.includes(n.ssid);
}

/** The get_context view: each member with its age. A health member older than 2 h is left out. */
export function contextView(state: ContextState | null, nowMs = Date.now()) {
  const out: { v: 1; tid: string | null; updated_at: string | null; members: Record<string, unknown> } = {
    v: 1,
    tid: state?.tid ?? null,
    updated_at: state?.updated_at ?? null,
    members: {},
  };
  for (const [k, m] of Object.entries(state?.members ?? {})) {
    const t = Date.parse(m.received_at);
    if (k === "health" && !(Number.isFinite(t) && (nowMs - t) / 1000 <= HEALTH_MAX_AGE_S)) continue;
    out.members[k] = { value: m.value, received_at: m.received_at, tst: m.tst, age_s: Number.isFinite(t) ? Math.round((nowMs - t) / 1000) : null };
  }
  return out;
}

// ---------- the store side ----------

export function readContext(db: DatabaseSync): ContextState | null {
  const meta = db.prepare("SELECT context_tid, context_updated_at FROM meta WHERE id = 1").get() as { context_tid: string | null; context_updated_at: string | null };
  const rows = db.prepare("SELECT name, value_json, received_at, tst FROM context_members").all() as {
    name: string; value_json: string; received_at: string; tst: number | null;
  }[];
  if (rows.length === 0 && meta.context_updated_at === null) return null;
  const members: Record<string, Member> = {};
  for (const r of rows) members[r.name] = { value: JSON.parse(r.value_json), received_at: r.received_at, tst: r.tst };
  return { v: 1, tid: meta.context_tid, updated_at: meta.context_updated_at, members };
}

/** Write the members that were merged (all of `names`), plus the tid and time. Call inside a transaction. */
export function writeContext(db: DatabaseSync, state: ContextState, names: string[], tid: string | null): void {
  const up = db.prepare(
    "INSERT INTO context_members (name, value_json, received_at, tst, tid) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json, received_at = excluded.received_at, tst = excluded.tst, tid = excluded.tid",
  );
  for (const n of names) {
    const m = state.members[n] as Member;
    up.run(n, JSON.stringify(m.value), m.received_at, m.tst, tid);
  }
  db.prepare("UPDATE meta SET context_tid = ?, context_updated_at = ? WHERE id = 1").run(state.tid, state.updated_at);
}

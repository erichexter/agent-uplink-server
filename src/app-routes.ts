import { createHash } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, relative } from "node:path";
import { requireDevice } from "./auth.ts";
import { isPlainObject, parseJson, readBody, sendAndClose } from "./body.ts";
import { sendError, sendJson } from "./http.ts";
import type { AppContext } from "./server.ts";
import type { DeviceRow } from "./store.ts";
import { mergeContext, parseContext, readContext, writeContext } from "./context.ts";
import { readPresence, updatePresence } from "./presence.ts";
import { answerReceived, contextChanged, locationItem, locationReceived, presenceChanged, uploadReceived } from "./webhook-payloads.ts";
import { enqueueWebhook } from "./webhooks.ts";
import { bumpRev } from "./retention.ts";
import { newId, nowIso } from "./util.ts";
import { getApprovals, getAudit, getOneApproval, postCheckpoint, postDecision, postDeviceKeys } from "./approval-routes.ts";
import { APPROVAL_ID, pendingApprovals } from "./approvals.ts";
import { cancelAsk, getAsks, getContextPack, postAsk, unreturnedAnswers } from "./asks.ts";
import { appPush, parseTicket, pushSetting, relayOnLine, relayRefresh, ticketedDevices } from "./relay.ts";
import { postDiagnostics } from "./diagnostics.ts";
import { DEVICE_FILE_RE, getDeviceFile } from "./files.ts";
import type { DeviceScope } from "./tokens.ts";

// Spec 3.4: the app routes R1-R5 and R7. Device token auth runs before the body is read (3.2).

export const LOCATION_BODY_LIMIT = 1_048_576;
export const UPLOAD_MAX = 26_214_400; // 25 MiB, the app's FileUpload.maxBytes
export const ANSWER_BODY_LIMIT = 16_384;
export const DEVICE_BODY_LIMIT = 16_384;
const MB = 1_048_576;

type Handler = (req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow) => Promise<void> | void;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const intOrNull = (v: unknown): number | null => (finite(v) ? Math.round(v) : null);
const numOrNull = (v: unknown): number | null => (finite(v) ? v : null);
const strOrNull = (v: unknown, max = 64): string | null => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null);

// ---------- R1 POST /location (and POST /) ----------

type Fix = { tid: string | null; tst: number | null; lat: number; lon: number; acc: number | null; vel: number | null; batt: number | null };

/**
 * One body item to a location fix, or null (no fix). OwnTracks `_type` location and transition are used; a
 * webhook item (`type == "location"`, `v == 1`) is mapped to OwnTracks fields. Other items are accepted and
 * ignored. An item without a finite lat and lon carries context only (stored from S2b on).
 */
export function itemToFix(item: Record<string, unknown>): Fix | null {
  if (item._type === "location" || item._type === "transition") {
    if (!finite(item.lat) || !finite(item.lon)) return null;
    return { tid: strOrNull(item.tid), tst: intOrNull(item.tst), lat: item.lat, lon: item.lon, acc: numOrNull(item.acc), vel: numOrNull(item.vel), batt: intOrNull(item.batt) };
  }
  if (item._type === undefined && item.type === "location" && item.v === 1) {
    const loc = isPlainObject(item.location) ? item.location : {};
    if (!finite(loc.lat) || !finite(loc.lon)) return null;
    const battery = isPlainObject(item.battery) ? item.battery : {};
    return {
      tid: strOrNull(item.device),
      tst: intOrNull(item.tst),
      lat: loc.lat,
      lon: loc.lon,
      acc: numOrNull(loc.acc),
      vel: finite(loc.speed) ? Math.round(loc.speed * 3.6) : null,
      batt: finite(battery.level) ? Math.round(battery.level * 100) : null,
    };
  }
  return null;
}

/** The tid of an item: OwnTracks `tid`, or the webhook shape's `device`. */
function itemTid(item: Record<string, unknown>): string | null {
  return item._type === undefined && item.type === "location" ? strOrNull(item.device) : strOrNull(item.tid);
}

/** A location, transition or webhook item: these carry context and presence. Other items are ignored. */
function isLocationItem(item: Record<string, unknown>): boolean {
  return item._type === "location" || item._type === "transition" || (item._type === undefined && item.type === "location" && item.v === 1);
}

/**
 * Legacy answer (spec 3.6): `context.answer` is stored only when the merged member changed, and only once per
 * (alert_id, choice, at). An unknown id (for example "") is stored with alert_id null. Returns true when stored.
 */
function storeLegacyAnswer(ctx: AppContext, value: unknown, deviceId: string, at: string): boolean {
  if (!isPlainObject(value)) return false;
  const nowMs = Date.parse(at);
  const db = ctx.store.db;
  const id = value.id as string;
  const alert = db.prepare("SELECT expires_at FROM alerts WHERE id = ?").get(id) as { expires_at: string | null } | undefined;
  const alertId = alert ? id : null;
  if (!alert) ctx.log("answer", "unmatched");
  // `IS` so that a null alert_id dedupes too (UNIQUE treats nulls as different).
  const dup = db.prepare("SELECT 1 FROM answers WHERE alert_id IS ? AND choice = ? AND at = ?").get(alertId, value.choice as string, value.at as number);
  if (dup) return false;
  const late = !!alert && alert.expires_at !== null && Date.parse(alert.expires_at) <= Date.parse(at);
  const ins = db.prepare("INSERT INTO answers (alert_id, choice, at, received_at, via, late, device_id) VALUES (?, ?, ?, ?, 'context', ?, ?)").run(
    alertId, value.choice as string, value.at as number, at, late ? 1 : 0, deviceId,
  );
  enqueueWebhook(db, ctx.config, "answer.received", () => answerReceived({ alert_id: alertId, answer_seq: Number(ins.lastInsertRowid), at: value.at as number }), nowMs);
  return true;
}

/** The location item as stored: without the context block. */
export function storedItem(item: Record<string, unknown>): Record<string, unknown> {
  const { context: _dropped, ...rest } = item;
  return rest;
}

const postLocation: Handler = async (req, res, ctx, device) => {
  const r = await readBody(req, res, LOCATION_BODY_LIMIT);
  if (!r.ok) return;
  const doc = parseJson(r.body);
  if (!isPlainObject(doc) && !Array.isArray(doc)) return sendError(res, 400, "bad json");
  const items = (Array.isArray(doc) ? doc : [doc]).filter(isPlainObject);
  const db = ctx.store.db;
  const insert = db.prepare(
    "INSERT INTO locations (received_at, device_id, tid, tst, lat, lon, acc, vel, batt, item_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const at = nowIso();
  let stored = 0;
  let answers = 0;
  const hookItems: Record<string, unknown>[] = [];
  let hookTid: string | null = null;
  const nowMs = Date.parse(at);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of items) {
      if (!isLocationItem(item)) continue;
      const tid = itemTid(item);
      // 1. Context ingest (3.6). A bad context is ignored as a whole; the location still counts.
      let cstate = readContext(db);
      if (item.context !== undefined) {
        const p = parseContext(item.context);
        if (!p.ok) ctx.log("context", `ignored tid=${String(tid ?? "-").slice(0, 8)}: ${p.error}`);
        else {
          // Member names only, never values (spec 2.5).
          for (const d of p.dropped) ctx.log("context", `dropped member ${d.name}: ${d.error}`);
          const names = Object.keys(p.members);
          if (names.length > 0) {
            const m = mergeContext(cstate, p.members, { nowIso: at, tid, tst: item.tst });
            writeContext(db, m.state, names, tid);
            cstate = m.state;
            if (m.changed.includes("answer") && storeLegacyAnswer(ctx, m.state.members.answer?.value, device.id, at)) answers++;
            if (m.changed.length) {
              ctx.log("context", `changed: ${m.changed.join(",")}`);
              const state = m.state;
              enqueueWebhook(db, ctx.config, "context.changed", (sc) => contextChanged(sc, { changed_at: at, names: m.changed, state }, nowMs), nowMs);
            }
          }
        }
      }
      // 2. Presence (3.7) and 3. the location row, for an item with a fix.
      const f = itemToFix(item);
      if (!f) continue;
      const pr = updatePresence(db, ctx.config.file, cstate, {
        transition: item._type === "transition",
        lat: f.lat,
        lon: f.lon,
        vel: f.vel,
        desc: typeof item.desc === "string" ? item.desc : null,
        event: typeof item.event === "string" ? item.event : null,
        batt: f.batt,
        tid,
        inregions: Array.isArray(item.inregions) ? item.inregions.filter((x): x is string => typeof x === "string") : null,
      }, at);
      if (pr.evidence.length) ctx.log("location", `context evidence: ${pr.evidence.join(" ")}`);
      if (pr.changed) {
        ctx.log("location", `${pr.prev} -> ${pr.status}`);
        // Spec 3.7: only when the old status was not unknown.
        if (pr.prev !== "unknown") {
          const place = readPresence(db).place_id;
          enqueueWebhook(db, ctx.config, "presence.changed", (sc) => presenceChanged(sc, { changed_at: at, status: pr.status, previous: pr.prev, place }), nowMs);
        }
      }
      insert.run(at, device.id, f.tid, f.tst, f.lat, f.lon, f.acc, f.vel, f.batt, JSON.stringify(storedItem(item)));
      stored++;
      hookTid ??= f.tid;
      hookItems.push(locationItem(item, f));
    }
    if (hookItems.length > 0) {
      enqueueWebhook(db, ctx.config, "location.received", (sc) => locationReceived(sc, { tid: hookTid, device_id: device.id, received_at: at, items: hookItems }), nowMs);
    }
    if (answers > 0) bumpRev(db);
    db.exec("COMMIT");
    if (answers > 0) ctx.store.changes.emit("answers");
  } catch {
    db.exec("ROLLBACK");
    return sendError(res, 500, "store failed");
  }
  ctx.log("location", `device=${device.id} items=${items.length} fixes=${stored}`);
  sendJson(res, 200, []);
};

// ---------- R2 GET /tracker/config ----------

const getTrackerConfig: Handler = (_req, res, ctx) => {
  const f = ctx.config.file;
  const regions: Record<string, unknown>[] = [];
  if (!f.places.some((p) => p.home)) {
    const meta = ctx.store.db.prepare("SELECT home_lat, home_lon FROM meta WHERE id = 1").get() as { home_lat: number | null; home_lon: number | null };
    if (finite(meta.home_lat) && finite(meta.home_lon)) {
      regions.push({ id: "home", name: "Home", lat: meta.home_lat, lon: meta.home_lon, radius: f.presence.home_radius_m });
    }
  }
  for (const p of f.places) regions.push({ id: p.id, name: p.name, lat: p.lat, lon: p.lon, radius: p.radius });
  const body: Record<string, unknown> = { v: 1, regions, beacons: f.beacons.map((b) => ({ ...b })) };
  if (f.intervals.snapshot_s !== undefined || f.intervals.keepalive_s !== undefined) body.intervals = { ...f.intervals };
  // Relay spec v0.2 (option B): direct, relay-ready or off.
  body.push = appPush(ctx.config);
  sendJson(res, 200, body);
};

// ---------- R3 POST /tracker/device ----------

export const PUSH_ENVIRONMENTS = ["production", "development", "sandbox"];

const optionalString = (v: unknown, max: number): v is string | null | undefined =>
  v === undefined || v === null || (typeof v === "string" && v.length <= max);

/**
 * Checks of the push registration body, in the spec's order. A port of the legacy server's `parseDeviceBody`
 *. Returns the error text or the body.
 */
export function parseDeviceBody(
  buf: Buffer,
): { error: string } | { token: string; environment: string; bundle: string; device: string | null; platform: string | null; relayTicket?: { ticket: string; exp: number } | null } {
  const doc = parseJson(buf);
  if (doc === undefined) return { error: "bad json" };
  if (!isPlainObject(doc)) return { error: "body is not an object" };
  const { token, environment, bundle, device, platform, relay_ticket } = doc;
  if (typeof token !== "string" || !/^[0-9a-fA-F]{64,200}$/.test(token)) return { error: "bad token" };
  if (typeof environment !== "string" || !PUSH_ENVIRONMENTS.includes(environment)) return { error: "bad environment" };
  if (typeof bundle !== "string" || bundle.length === 0 || bundle.length > 128) return { error: "bad bundle" };
  if (!optionalString(device, 64)) return { error: "bad device" };
  if (!optionalString(platform, 16)) return { error: "bad platform" };
  const out = { token: token.toLowerCase(), environment, bundle, device: device ?? null, platform: platform ?? null };
  // Relay mode: absent = keep the stored ticket; null = remove it; a string = a ticket for THIS token, not expired.
  if (relay_ticket === undefined) return out;
  if (relay_ticket === null) return { ...out, relayTicket: null };
  const t = parseTicket(relay_ticket);
  if (!t) return { error: "bad relay_ticket" };
  if (t.deviceToken !== out.token) return { error: "relay_ticket is for another device token" };
  if (t.exp * 1000 <= Date.now()) return { error: "relay_ticket expired" };
  return { ...out, relayTicket: { ticket: relay_ticket as string, exp: t.exp } };
}

/**
 * 3.12: a bundle that is not in UPLINK_APNS_BUNDLE_IDS is refused. With no bundle id set (push off), every bundle is
 * kept as before: nothing is pushed to it, and the app may register before the operator sets up APNs.
 */
export function bundleAllowed(list: readonly string[], bundle: string): boolean {
  return list.length === 0 || list.includes(bundle);
}

const postTrackerDevice: Handler = async (req, res, ctx, owner) => {
  const r = await readBody(req, res, DEVICE_BODY_LIMIT);
  if (!r.ok) return;
  const p = parseDeviceBody(r.body);
  if ("error" in p) return sendError(res, 400, p.error);
  if (!bundleAllowed(ctx.config.env.apnsBundleIds, p.bundle)) return sendError(res, 400, "bad bundle");
  const db = ctx.store.db;
  const at = nowIso();
  let relayOn = false;
  try {
    ctx.store.transaction(() => {
    // The first valid ticket on a server with no ticketed device turns the relay on.
    const wasOff = p.relayTicket ? ticketedDevices(db, ctx.config).length === 0 : false;
    db.prepare(
      "INSERT INTO push_devices (token, device_id, environment, bundle, device, platform, registered_at, last_seen, active) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT (token) DO UPDATE SET device_id = excluded.device_id, " +
        "environment = excluded.environment, bundle = excluded.bundle, device = excluded.device, platform = excluded.platform, " +
        "last_seen = excluded.last_seen, active = 1, inactive_reason = NULL, inactive_at = NULL",
    ).run(p.token, owner.id, p.environment, p.bundle, p.device, p.platform, at, at);
    // Supersede rule (review MA1): only an older token of the SAME device row, bundle and environment.
    db.prepare(
      "UPDATE push_devices SET active = 0, inactive_reason = 'superseded', inactive_at = ? " +
        "WHERE device_id = ? AND bundle = ? AND environment = ? AND token != ? AND active = 1",
    ).run(at, owner.id, p.bundle, p.environment, p.token);
    // A new ticket clears the reason of a dropped one (and a 429 pause stays: the relay's limit is not per ticket).
    if (p.relayTicket !== undefined) {
      db.prepare("UPDATE push_devices SET relay_ticket = ?, relay_exp = ?, relay_state = NULL, relay_state_at = ? WHERE token = ?").run(
        p.relayTicket?.ticket ?? null, p.relayTicket?.exp ?? null, at, p.token,
      );
    }
    // A security alert (5.12 device.* rule) so a shared-household operator learns at once that the server now calls
    // the relay. Not on a refresh: only when no device had a valid ticket before this one.
    if (wasOff && pushSetting(ctx.config) === "relay-ready" && ticketedDevices(db, ctx.config).length > 0) {
      relayOn = true;
      ctx.store.audit(
        { event: "device.relay_on", actor: `device:${owner.id}`, device_id: owner.id, state_before: "off", state_after: "on", data: { name: owner.name } },
        { event: "device.relay_on", text: `Uplink Relay on: ${owner.name} sent a ticket; this server now calls the relay for it` },
      );
    }
    });
  } catch {
    return sendError(res, 500, "store failed");
  }
  if (relayOn) ctx.log("push", relayOnLine(owner.name));
  // Never the ticket or the token: only whether a ticket came.
  ctx.log("push", `registered device=${owner.id} env=${p.environment}${p.relayTicket === undefined ? "" : ` relay_ticket=${p.relayTicket ? "stored" : "removed"}`}`);
  // Push off (no bundle list): any bundle is kept, so log which one. Only this field of the body;
  // JSON quoting keeps a newline or a space in it from forging a log line.
  if (ctx.config.env.apnsBundleIds.length === 0) ctx.log("push", `bundle accepted without a bundle list: ${JSON.stringify(p.bundle)}`);
  sendJson(res, 200, { ok: true });
};

// ---------- R4 GET /alerts ----------

type AlertRow = {
  id: string; kind: string; title: string; body: string; choices_json: string | null; level: string;
  sent_at: string; expires_at: string | null; delivered: number;
};

export function alertState(kind: string, answered: boolean, expiresAt: string | null, now: number): string | null {
  if (kind !== "question") return null;
  if (answered) return "answered";
  if (expiresAt !== null && Date.parse(expiresAt) <= now) return "expired";
  return "open";
}

const getAlerts: Handler = (_req, res, ctx, device) => {
  const db = ctx.store.db;
  const rows = db
    .prepare("SELECT id, kind, title, body, choices_json, level, sent_at, expires_at, delivered FROM alerts ORDER BY sent_at DESC, id DESC LIMIT 100")
    .all() as AlertRow[];
  const latest = db.prepare("SELECT choice, at FROM answers WHERE alert_id = ? ORDER BY seq DESC LIMIT 1");
  const now = Date.now();
  const alerts = rows.map((a) => {
    const ans = latest.get(a.id) as { choice: string; at: number } | undefined;
    return {
      id: a.id,
      title: a.title,
      body: a.body,
      choices: a.choices_json === null ? null : (JSON.parse(a.choices_json) as string[]),
      level: a.level,
      sent_at: a.sent_at,
      delivered: a.delivered === 1,
      answer: ans ? { choice: ans.choice, at: ans.at } : null,
      kind: a.kind,
      state: alertState(a.kind, ans !== undefined, a.expires_at, now),
      expires_at: a.expires_at,
    };
  });
  // relay-ready, and only for a device that has a stored ticket (spec v0.2 S13): true = send a new relay_ticket.
  const refresh = pushSetting(ctx.config) === "relay-ready" ? relayRefresh(db, ctx.config, device.id) : null;
  if (refresh !== null) sendJson(res, 200, { v: 1, alerts, relay_refresh: refresh });
  else sendJson(res, 200, { v: 1, alerts });
};

// ---------- R5 POST /upload ----------

/**
 * A file name that is safe as one path part. A port of the legacy server's `safeUploadName`: the last part
 * after any / or \, no control characters, every run of other characters becomes one _, no leading dots or
 * spaces, at most 120 characters. Added: NFC first, Unicode letters and digits stay, and a
 * 150-byte cap. ' & + , @ ( ) never stay: agents put these names in shell commands. Empty = no usable name.
 */
export function safeUploadName(name: string): string {
  let s = name.normalize("NFC");
  s = s.split(/[/\\]/).pop() ?? "";
  s = s.replace(/[\u0000-\u001f]/g, "");
  s = s.replace(/[^\p{L}\p{N}._ -]+/gu, "_");
  s = s.replace(/^[. ]+/, "");
  s = [...s].slice(0, 120).join("");
  let out = "";
  for (const ch of s) {
    if (Buffer.byteLength(out + ch, "utf8") > 150) break;
    out += ch;
  }
  return out.trim();
}

function decodeHeader(v: string | string[] | undefined): string | null | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  if (raw === undefined) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** data/uploads/<YYYY-MM-DD>/<HHMMSS>-<name>, with -2, -3 before the extension on a collision. */
function candidates(dir: string, stamp: string, safe: string): (i: number) => string {
  const dot = safe.lastIndexOf(".");
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  return (i) => join(dir, i === 1 ? `${stamp}-${safe}` : `${stamp}-${base}-${i}${ext}`);
}

function quotaRefusal(ctx: AppContext, deviceId: string, incoming: number): boolean {
  const db = ctx.store.db;
  const total = (db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM uploads").get() as { n: number }).n;
  const dayStart = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const today = (
    db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM uploads WHERE device_id = ? AND received_at >= ?").get(deviceId, dayStart) as { n: number }
  ).n;
  const u = ctx.config.file.uploads;
  return total + incoming > u.max_total_mb * MB || today + incoming > u.per_device_daily_mb * MB;
}

const postUpload: Handler = async (req, res, ctx, device) => {
  const name = decodeHeader(req.headers["x-upload-name"]);
  const instr = decodeHeader(req.headers["x-upload-instructions"]);
  if (name === null || instr === null) {
    req.resume();
    return sendError(res, 400, "bad header encoding");
  }
  const shown = (name ?? "").trim().slice(0, 200);
  const safe = safeUploadName(shown);
  if (!safe) {
    req.resume();
    return sendError(res, 400, "X-Upload-Name required");
  }
  const instructions = (instr ?? "").trim().slice(0, 2000) || null;
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > UPLOAD_MAX) return sendAndClose(req, res, 413, "file too large (max 25 MB)");
  if (Number.isFinite(declared) && declared > 0 && quotaRefusal(ctx, device.id, declared)) return sendAndClose(req, res, 507, "server storage full");

  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const stamp = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const dir = join(ctx.config.env.dataDir, "uploads", day);
  const id = newId("up");
  const tmp = join(ctx.config.env.dataDir, "uploads", `.${id}.tmp`);
  let fd: number;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = openSync(tmp, "wx", 0o600);
  } catch {
    req.resume();
    return sendError(res, 500, "store failed");
  }
  const hash = createHash("sha256");
  let bytes = 0;
  let failed: null | "too large" | "quota" | "io" = null;
  await new Promise<void>((resolve) => {
    req.on("data", (c: Buffer) => {
      if (failed) return;
      bytes += c.length;
      if (bytes > UPLOAD_MAX) failed = "too large";
      else if (!Number.isFinite(declared) && quotaRefusal(ctx, device.id, bytes)) failed = "quota";
      if (failed) {
        req.pause();
        resolve();
        return;
      }
      try {
        writeSync(fd, c);
        hash.update(c);
      } catch {
        failed = "io";
        req.pause();
        resolve();
      }
    });
    req.on("end", () => resolve());
    req.on("error", () => {
      failed = failed ?? "io";
      resolve();
    });
  });
  closeSync(fd);
  const drop = () => rmSync(tmp, { force: true });
  if (failed === "too large") return (drop(), sendAndClose(req, res, 413, "file too large (max 25 MB)"));
  if (failed === "quota") return (drop(), sendAndClose(req, res, 507, "server storage full"));
  if (failed === "io") return (drop(), sendError(res, 500, "store failed"));
  if (bytes === 0) return (drop(), sendError(res, 400, "empty file"));

  // Link, never rename: a link fails on an existing name, so no upload ever replaces another.
  const pick = candidates(dir, stamp, safe);
  let stored = "";
  try {
    for (let i = 1; i < 1000 && !stored; i++) {
      try {
        linkSync(tmp, pick(i));
        stored = pick(i);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    drop();
    if (!stored) throw new Error("no free name");
    const udb = ctx.store.db;
    udb.exec("BEGIN IMMEDIATE");
    try {
      udb
        .prepare(
          "INSERT INTO uploads (id, name, stored_path, bytes, type, instructions, sha256, received_at, device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, shown, relative(ctx.config.env.dataDir, stored), bytes, strOrNull(req.headers["content-type"], 200), instructions, hash.digest("hex"), now.toISOString(), device.id);
      enqueueWebhook(udb, ctx.config, "upload.received", () => uploadReceived({ upload_id: id, device_id: device.id, received_at: now.toISOString() }), now.getTime());
      udb.exec("COMMIT");
    } catch (err) {
      udb.exec("ROLLBACK");
      throw err;
    }
  } catch {
    drop();
    if (stored) rmSync(stored, { force: true });
    return sendError(res, 500, "store failed");
  }
  ctx.log("upload", `device=${device.id} id=${id} bytes=${bytes}`);
  sendJson(res, 200, { ok: true, name: shown, bytes });
};

// ---------- R7 POST /answers ----------

const VIAS = ["notification", "app", "local_notification", "bridge"];

const postAnswers: Handler = async (req, res, ctx, device) => {
  const r = await readBody(req, res, ANSWER_BODY_LIMIT);
  if (!r.ok) return;
  const doc = parseJson(r.body);
  if (!isPlainObject(doc)) return sendError(res, 400, "bad json");
  const { id, choice, at } = doc;
  const via = doc.via === undefined ? "app" : doc.via;
  if (typeof id !== "string" || id.length < 1 || id.length > 64) return sendError(res, 400, "bad id");
  const c = typeof choice === "string" ? choice.trim() : "";
  if (c.length < 1 || c.length > 40) return sendError(res, 400, "bad choice");
  if (typeof at !== "number" || !Number.isInteger(at)) return sendError(res, 400, "bad at");
  if (typeof via !== "string" || !VIAS.includes(via)) return sendError(res, 400, "bad via");
  const db = ctx.store.db;
  const alert = db.prepare("SELECT expires_at FROM alerts WHERE id = ?").get(id) as { expires_at: string | null } | undefined;
  if (!alert) return sendError(res, 404, "unknown alert");
  const late = alert.expires_at !== null && Date.parse(alert.expires_at) <= Date.now();
  try {
    db.exec("BEGIN IMMEDIATE");
    // Dedupe (alert_id, choice, at): a retry stores nothing new and still answers 200.
    const ins = db
      .prepare(
        "INSERT INTO answers (alert_id, choice, at, received_at, via, late, device_id) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (alert_id, choice, at) DO NOTHING",
      )
      .run(id, c, at, nowIso(), via, late ? 1 : 0, device.id);
    if (Number(ins.changes) > 0) {
      bumpRev(db); // a new answer changes the alert (3.5 rev)
      enqueueWebhook(db, ctx.config, "answer.received", () => answerReceived({ alert_id: id, answer_seq: Number(ins.lastInsertRowid), at }));
    }
    db.exec("COMMIT");
    if (Number(ins.changes) > 0) ctx.store.changes.emit("answers");
  } catch {
    if (db.isTransaction) db.exec("ROLLBACK");
    return sendError(res, 500, "store failed");
  }
  const stored = db.prepare("SELECT late FROM answers WHERE alert_id = ? AND choice = ? AND at = ?").get(id, c, at) as { late: number };
  ctx.log("answer", `device=${device.id} alert=${id} via=${via}`);
  sendJson(res, 200, { ok: true, state: stored.late === 1 ? "late" : "answered" });
};

// ---------- the route table (rule P1) ----------

/** App routes by path, then method. Each path P also answers at /location + P (rule P1, spec 3.3). */
export const APP_ROUTES: Record<string, Record<string, Handler>> = {
  "/tracker/config": { GET: getTrackerConfig },
  "/tracker/device": { POST: postTrackerDevice },
  "/alerts": { GET: getAlerts },
  "/upload": { POST: postUpload },
  "/answers": { POST: postAnswers },
  "/approvals": { GET: getApprovals },
  "/device/keys": { POST: postDeviceKeys },
  "/audit": { GET: getAudit },
  "/audit/checkpoint": { POST: postCheckpoint },
  "/asks": { GET: getAsks, POST: postAsk },
  "/context-pack": { GET: getContextPack },
  "/diagnostics": { POST: postDiagnostics },
};

/**
 * Device scopes. A route named here needs the scope. The check runs after the token and before
 * the handler, so before any byte of the body is read: `403 {"error":"missing scope <scope>"}`.
 */
export const ROUTE_SCOPES = new Map<Handler, DeviceScope>([
  [postUpload, "upload"],
  [postDiagnostics, "diagnostics"],
]);

/** A device in pending_cosign may call only GET /approvals (3.2). */
const PENDING_COSIGN_OK = new Set<Handler>([getApprovals]);

/** R18: /asks/{id}/cancel. */
function askRoute(method: string, p: string): Handler | "method" | null {
  const m = /^\/asks\/([^/]+)\/cancel$/.exec(p);
  if (!m) return null;
  const id = m[1] as string;
  return method === "POST" ? (req, res, ctx, device) => cancelAsk(req, res, ctx, device, id) : "method";
}

/** R9 and R10: /approvals/{id} and /approvals/{id}/decision. */
function approvalRoute(method: string, p: string): Handler | "method" | null {
  const ask = askRoute(method, p);
  if (ask) return ask;
  const fm = DEVICE_FILE_RE.exec(p);
  if (fm) return method === "GET" ? (req, res, ctx, device) => getDeviceFile(req, res, ctx, device, fm[1] as string) : "method";
  const m = /^\/approvals\/([^/]+)(\/decision)?$/.exec(p);
  if (!m) return null;
  const id = m[1] as string;
  if (m[2]) return method === "POST" ? (req, res, ctx, device) => postDecision(req, res, ctx, device, id) : "method";
  if (method !== "GET") return "method";
  // An id that cannot exist is a 404 after auth, like an unknown one.
  return (_req, res, ctx) => (APPROVAL_ID.test(id) ? getOneApproval(res, ctx, id) : sendError(res, 404, "unknown approval"));
}

/** R1 answers at /location and at / (POST only). */
export const LOCATION_PATHS = ["/location", "/"];

/** The app handler for a path and method, or "method" when the path exists with another method, or null. */
export function findAppRoute(method: string, path: string): Handler | "method" | null {
  if (LOCATION_PATHS.includes(path)) return method === "POST" ? postLocation : path === "/" ? null : "method";
  const p = path.startsWith("/location/") ? path.slice("/location".length) : path;
  const byMethod = APP_ROUTES[p];
  if (!byMethod) return approvalRoute(method, p);
  return byMethod[method] ?? "method";
}

/**
 * Spec 3.5: `approvals=<n>; questions=<n>; rev=<n>`. approvals = pending, not expired. 3.12 adds `asks=<n>` at the end:
 * answered asks of this device that R17 has not returned yet.
 */
export function pendingHint(ctx: AppContext, deviceId: string, nowMs = Date.now()): string {
  const db = ctx.store.db;
  const q = db
    .prepare(
      "SELECT count(*) AS n FROM alerts a WHERE a.kind = 'question' AND (a.expires_at IS NULL OR a.expires_at > ?) " +
        "AND NOT EXISTS (SELECT 1 FROM answers x WHERE x.alert_id = a.id)",
    )
    .get(new Date(nowMs).toISOString()) as { n: number };
  const rev = (db.prepare("SELECT rev FROM meta WHERE id = 1").get() as { rev: number }).rev;
  return `approvals=${pendingApprovals(db, nowMs)}; questions=${q.n}; rev=${rev}; asks=${unreturnedAnswers(db, deviceId)}`;
}

export async function runAppRoute(handler: Handler, req: IncomingMessage, res: ServerResponse, ctx: AppContext): Promise<void> {
  const device = await requireDevice(req, res, ctx.store, { allowPendingCosign: PENDING_COSIGN_OK.has(handler) });
  if (!device) return;
  const scope = ROUTE_SCOPES.get(handler);
  if (scope !== undefined && !(device.scopes ?? []).includes(scope)) {
    req.resume();
    return sendError(res, 403, `missing scope ${scope}`);
  }
  // Every 2xx answer to an app route carries the pending hint, computed when the answer is written.
  const writeHead = res.writeHead.bind(res) as (...a: unknown[]) => ServerResponse;
  res.writeHead = ((status: number, ...rest: unknown[]) => {
    if (status >= 200 && status < 300) res.setHeader("X-Uplink-Pending", pendingHint(ctx, device.id));
    return writeHead(status, ...rest);
  }) as typeof res.writeHead;
  await handler(req, res, ctx, device);
}

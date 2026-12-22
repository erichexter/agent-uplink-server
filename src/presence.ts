// Presence (spec 3.7). Generic: the home point, radius, speed, debounce, home SSIDs and vehicle Bluetooth
// names come from config/uplink.yaml, and the state lives in the store (`presence`, `visits`, `meta`).
// The presence.changed webhook is S5.
// Intended change (spec 3.4 R1, review mi3): lat 0 and lon 0 are valid; the original returned on `!lat`.
import type { DatabaseSync } from "node:sqlite";
import type { FileConfig } from "./config.ts";
import { btSaysVehicle, motionSaysDriving, routeSaysDriving, wifiSaysHome, type ContextState } from "./context.ts";

export const VISIT_SAME_PLACE_M = 150; // HISTORY_SAME_LOCATION_M in the original

export type Status = "home" | "away" | "driving" | "unknown";

export type PresenceInput = {
  transition: boolean;
  lat: number;
  lon: number;
  vel: number | null; // km/h (OwnTracks `vel`)
  desc: string | null;
  event: string | null;
  batt: number | null;
  tid: string | null;
  inregions: string[] | null;
};

export type PresenceRow = {
  status: Status;
  since: string | null;
  pending_status: string | null;
  pending_count: number;
  lat: number | null;
  lon: number | null;
  batt: number | null;
  last_seen: string | null;
  place_id: string | null;
};

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function readPresence(db: DatabaseSync): PresenceRow {
  return db.prepare("SELECT status, since, pending_status, pending_count, lat, lon, batt, last_seen, place_id FROM presence WHERE id = 1").get() as PresenceRow;
}

/**
 * The home point and its radius: the place with home: true and its own radius, else the
 * learned point with presence.home_radius_m, else null.
 */
export function homePoint(db: DatabaseSync, cfg: FileConfig): { lat: number; lon: number; radius: number } | null {
  const p = cfg.places.find((x) => x.home);
  if (p) return { lat: p.lat, lon: p.lon, radius: p.radius };
  const m = db.prepare("SELECT home_lat, home_lon FROM meta WHERE id = 1").get() as { home_lat: number | null; home_lon: number | null };
  return m.home_lat !== null && m.home_lon !== null ? { lat: m.home_lat, lon: m.home_lon, radius: cfg.presence.home_radius_m } : null;
}

/** The first config place whose circle holds the point, else the first inregions name that names a place. */
export function placeFor(cfg: FileConfig, lat: number, lon: number, inregions: string[] | null): string | null {
  const circle = cfg.places.find((p) => haversine(lat, lon, p.lat, p.lon) <= p.radius);
  if (circle) return circle.id;
  for (const name of inregions ?? []) {
    const byName = cfg.places.find((p) => p.name === name);
    if (byName) return byName.id;
  }
  return null;
}

export type PresenceResult = { status: Status; prev: Status; changed: boolean; confirmed: boolean; evidence: string[] };

/** One fix. Call inside a transaction. */
export function updatePresence(db: DatabaseSync, cfg: FileConfig, ctx: ContextState | null, inp: PresenceInput, nowIso: string): PresenceResult {
  const pc = cfg.presence;
  const nowMs = Date.parse(nowIso);
  const state = readPresence(db);
  let home = homePoint(db, cfg);
  const isHomeTransition = inp.transition && typeof inp.desc === "string" && inp.desc.toLowerCase() === "home";

  // Learn the home point from the first "home" transition (only while there is none).
  if (isHomeTransition && !home && pc.learn_home_from_transition) {
    db.prepare("UPDATE meta SET home_lat = ?, home_lon = ? WHERE id = 1").run(inp.lat, inp.lon);
    home = { lat: inp.lat, lon: inp.lon, radius: pc.home_radius_m };
  }

  // Raw status: a home transition wins over the computed geofence.
  let raw: Status | null = null;
  if (isHomeTransition) raw = inp.event === "enter" ? "home" : "away";

  // Context evidence: fresh, and only from the tid that sent it.
  const fresh = pc.evidence_fresh_s;
  const btCar = btSaysVehicle(ctx, inp.tid, pc.vehicle_bt_names, fresh, nowMs);
  const car = routeSaysDriving(ctx, inp.tid, fresh, nowMs) || btCar;
  const ctxDriving = motionSaysDriving(ctx, inp.tid, fresh, nowMs) || car;
  const ctxHome = wifiSaysHome(ctx, inp.tid, pc.home_ssids, fresh, nowMs);
  const driving = (inp.vel !== null && inp.vel > pc.driving_speed_kmh) || ctxDriving;
  if (!raw && home) {
    const dist = haversine(inp.lat, inp.lon, home.lat, home.lon);
    raw = dist <= home.radius || ctxHome ? "home" : driving ? "driving" : "away";
  }
  if (!raw) raw = ctxHome ? "home" : driving ? "driving" : "away";
  const evidence = [...(ctxHome ? ["home-wifi"] : []), ...(ctxDriving ? [btCar ? "car-bluetooth" : car ? "carplay" : "automotive"] : [])];

  const prev = state.status;
  // Debounce: transitions apply at once; other fixes need debounce_count in a row.
  if (raw !== prev && !inp.transition) {
    const count = state.pending_status === raw ? state.pending_count + 1 : 1;
    if (count < pc.debounce_count) {
      db.prepare("UPDATE presence SET pending_status = ?, pending_count = ?, lat = ?, lon = ?, batt = ?, last_seen = ? WHERE id = 1").run(
        raw, count, inp.lat, inp.lon, inp.batt ?? state.batt, nowIso,
      );
      return { status: prev, prev, changed: false, confirmed: false, evidence };
    }
  }

  const changed = raw !== prev;
  const batt = inp.batt ?? state.batt;
  const place = placeFor(cfg, inp.lat, inp.lon, inp.inregions);
  db.prepare(
    "UPDATE presence SET status = ?, since = ?, lat = ?, lon = ?, batt = ?, last_seen = ?, pending_status = NULL, pending_count = 0, place_id = ? WHERE id = 1",
  ).run(raw, changed ? nowIso : (state.since ?? nowIso), inp.lat, inp.lon, batt, nowIso, place);
  logVisit(db, inp.lat, inp.lon, raw, place, batt, nowIso);
  return { status: raw, prev, changed, confirmed: true, evidence };
}

/** A new visit row when the point is more than 150 m from the last visit; else update last_seen and batt. */
export function logVisit(db: DatabaseSync, lat: number, lon: number, status: Status, place: string | null, batt: number | null, nowIso: string): void {
  const last = db.prepare("SELECT id, lat, lon FROM visits ORDER BY id DESC LIMIT 1").get() as { id: number; lat: number; lon: number } | undefined;
  if (last && haversine(lat, lon, last.lat, last.lon) <= VISIT_SAME_PLACE_M) {
    if (batt !== null) db.prepare("UPDATE visits SET last_seen = ?, batt = ? WHERE id = ?").run(nowIso, batt, last.id);
    else db.prepare("UPDATE visits SET last_seen = ? WHERE id = ?").run(nowIso, last.id);
    return;
  }
  db.prepare("INSERT INTO visits (lat, lon, status, place_id, arrived_at, last_seen, batt) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    lat, lon, status, place, nowIso, nowIso, batt,
  );
}

/** `uplink reset-presence`: clear the current presence row and the learned home point. */
export function resetPresence(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "UPDATE presence SET status = 'unknown', since = NULL, pending_status = NULL, pending_count = 0, lat = NULL, lon = NULL, batt = NULL, last_seen = NULL, place_id = NULL WHERE id = 1",
    ).run();
    db.prepare("UPDATE meta SET home_lat = NULL, home_lon = NULL WHERE id = 1").run();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

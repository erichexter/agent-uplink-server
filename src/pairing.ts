// Pairing v2 (spec 5.6): pair codes, R13 POST /pair, R11 POST /device/keys, recover. 
// - A pair code is 'upp_' + 32 random bytes base64url, stored as SHA-256 only, valid 15 min, single use. It is
//   marked used in the SAME transaction as the device change, and checked before any key work, in constant time
//   against the hash. On a success every OTHER outstanding code is voided in that transaction.
// - R13 rate limit: 10 per minute per address, failed and successful attempts alike, in memory. The Tailscale
//   proxy header counts only when the socket peer is the local proxy (127.0.0.1 or ::1).
// - recover: ONE transaction revokes every device (tokens, push tokens, keys), voids every outstanding code,
//   writes `recover` and raises a security alert. Only `pair --recover` on the console makes its code.
import { rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createApprovalInTx, CLOCK_SKEW_S, COSIGN_ADD, COSIGN_EXPIRES_S, COSIGN_REKEY, SERVER_REQUESTER } from "./approvals.ts";
import type { Config } from "./config.ts";
import { importPublicKey, keyFp, strictBase64, verifySig } from "./keys.ts";
import { pairedText, type DeviceRow, type Store } from "./store.ts";
import { EARSHOT_DEVICE_SCOPES, hashToken, looksLikeToken, newToken, sameHash, UPLINK_DEVICE_SCOPES } from "./tokens.ts";
import { newId } from "./util.ts";

export const PAIR_CODE_TTL_MS = 15 * 60_000;
export const PAIR_KINDS = ["first", "add", "upgrade", "rekey-bio", "recover"] as const;
export type PairKind = (typeof PAIR_KINDS)[number];
export const BIO_COOLDOWN_MS = 24 * 3_600_000;

export type PairCodeRow = {
  id: string; sha256: string; kind: PairKind; device_id: string | null; name: string; tid: string | null;
  created_at: string; expires_at: string; used_at: string | null; voided_at: string | null; png_path: string | null;
  /** The app the code is for (3.12). A code for earshot makes a device with pack_access ON. */
  app: PairApp;
};

export const PAIR_APPS = ["uplink", "earshot"] as const;
export type PairApp = (typeof PAIR_APPS)[number];

export class PairError extends Error {}

/** Active devices that hold keys: they can co-sign. */
export function keyedDevices(store: Store, exceptId: string | null = null): { id: string; name: string }[] {
  return store.db
    .prepare("SELECT id, name FROM devices WHERE state = 'active' AND std_pub IS NOT NULL AND bio_pub IS NOT NULL AND (? IS NULL OR id != ?)")
    .all(exceptId, exceptId) as { id: string; name: string }[];
}

/** A new code (the CLI, on the server console). Returns the plaintext code once; only its hash is stored. */
export function createPairCode(
  store: Store,
  a: { kind: PairKind; name: string; tid: string | null; deviceId?: string | null; pngPath?: string | null; app?: PairApp },
  nowMs = Date.now(),
): { id: string; code: string; expiresAt: string } {
  const code = newToken("pair");
  const id = newId("pc");
  const expiresAt = new Date(nowMs + PAIR_CODE_TTL_MS).toISOString();
  store.db
    .prepare("INSERT INTO pair_codes (id, sha256, kind, device_id, name, tid, created_at, expires_at, png_path, app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, hashToken(code), a.kind, a.deviceId ?? null, a.name, a.tid, new Date(nowMs).toISOString(), expiresAt, a.pngPath ?? null, a.app ?? "uplink");
  return { id, code, expiresAt };
}

/** Tids held by outstanding codes (a second code may not take the same tid). */
export function outstandingTids(store: Store, nowMs = Date.now()): string[] {
  return (store.db
    .prepare("SELECT tid FROM pair_codes WHERE used_at IS NULL AND voided_at IS NULL AND expires_at > ? AND tid IS NOT NULL")
    .all(new Date(nowMs).toISOString()) as { tid: string }[]).map((r) => r.tid);
}

// ---------- the code check (before any key work) ----------

export type CodeCheck = { ok: true; row: PairCodeRow } | { ok: false; error: "bad pair code" | "pair code used" | "pair code expired" };

/** Look a code up by its hash and compare in constant time. No key work happens before this. */
export function checkPairCode(store: Store, code: unknown, nowMs = Date.now()): CodeCheck {
  if (typeof code !== "string" || !looksLikeToken("pair", code)) return { ok: false, error: "bad pair code" };
  const h = hashToken(code);
  const row = store.db.prepare("SELECT * FROM pair_codes WHERE sha256 = ?").get(h) as PairCodeRow | undefined;
  if (!row || !sameHash(row.sha256, h)) return { ok: false, error: "bad pair code" };
  if (row.used_at !== null) return { ok: false, error: "pair code used" };
  // A voided code (another code was used, or recover ran) is no longer valid: the same answer as an expired one.
  if (row.voided_at !== null || Date.parse(row.expires_at) <= nowMs) return { ok: false, error: "pair code expired" };
  return { ok: true, row };
}

/** Mark the code used (compare-and-set) and void every other outstanding code. Inside the device change's transaction. */
export function useCode(store: Store, codeId: string, deviceId: string, nowMs: number): boolean {
  const now = new Date(nowMs).toISOString();
  const u = store.db
    .prepare("UPDATE pair_codes SET used_at = ?, used_device_id = ? WHERE id = ? AND used_at IS NULL AND voided_at IS NULL AND expires_at > ?")
    .run(now, deviceId, codeId, now);
  if (Number(u.changes) !== 1) return false;
  store.db.prepare("UPDATE pair_codes SET voided_at = ? WHERE id != ? AND used_at IS NULL AND voided_at IS NULL").run(now, codeId);
  return true;
}

// ---------- PNG files of pair codes (2.5) ----------

/** Delete the PNG of every code that is used, voided or expired. The sweeper and R13/R11 call this. */
export function deleteSpentPngs(store: Store, nowMs = Date.now()): number {
  const rows = store.db
    .prepare("SELECT id, png_path FROM pair_codes WHERE png_path IS NOT NULL AND (used_at IS NOT NULL OR voided_at IS NOT NULL OR expires_at <= ?)")
    .all(new Date(nowMs).toISOString()) as { id: string; png_path: string }[];
  for (const r of rows) {
    try {
      rmSync(r.png_path, { force: true });
    } catch {
      continue; // try again on the next pass
    }
    store.db.prepare("UPDATE pair_codes SET png_path = NULL WHERE id = ?").run(r.id);
  }
  return rows.length;
}

// ---------- R13 rate limit ----------

export const PAIR_RATE_MAX = 10;
export const PAIR_RATE_WINDOW_MS = 60_000;
const LOCAL_PROXY_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The rate-limit address. The LAST X-Forwarded-For entry, only when the socket peer is the local proxy; from any
 * other peer the socket address. Tailscale Serve/Funnel (Go ReverseProxy) APPENDS the real client address to any
 * X-Forwarded-For the client sent, so only the last entry is the proxy's own.
 * Node joins repeated X-Forwarded-For headers with ", ", so this is the last entry of the last header.
 */
export function pairClientAddress(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? "-";
  if (LOCAL_PROXY_PEERS.has(peer)) {
    const xff = req.headers["x-forwarded-for"];
    const last = (Array.isArray(xff) ? xff.at(-1) : xff)?.split(",").at(-1)?.trim();
    if (last) return last;
  }
  return peer;
}

/** In memory: it resets on restart. Every attempt counts; over the limit nothing is checked. */
export class PairRateLimiter {
  private readonly hits = new Map<string, number[]>();
  /** True when this attempt may go on (and it is counted); false when the address is over the limit. */
  take(addr: string, nowMs = Date.now()): { ok: boolean; retryAfterS: number } {
    const since = nowMs - PAIR_RATE_WINDOW_MS;
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if ((v.at(-1) ?? 0) <= since) this.hits.delete(k);
    }
    const list = (this.hits.get(addr) ?? []).filter((t) => t > since);
    if (list.length >= PAIR_RATE_MAX) {
      this.hits.set(addr, list);
      return { ok: false, retryAfterS: Math.max(1, Math.ceil(((list[0] as number) + PAIR_RATE_WINDOW_MS - nowMs) / 1000)) };
    }
    list.push(nowMs);
    this.hits.set(addr, list);
    return { ok: true, retryAfterS: 0 };
  }
}

// ---------- R13 POST /pair ----------

export type Reply = { status: number; body: Record<string, unknown> };

/** The R13 body checks and the device change. The rate limit and the tarpit are in the route. */
export function pairDevice(store: Store, config: Config, doc: unknown, nowMs = Date.now()): Reply {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return { status: 400, body: { error: "bad json" } };
  const b = doc as Record<string, unknown>;
  // 1. The code, before any key work.
  const c = checkPairCode(store, b.pair_code, nowMs);
  if (!c.ok) return { status: 403, body: { error: c.error } };
  const code = c.row;
  if (code.kind === "rekey-bio") return { status: 403, body: { error: "bad pair code" } }; // that code is for R11
  if (b.name !== undefined && (typeof b.name !== "string" || b.name.trim().length < 1 || b.name.trim().length > 64)) return { status: 400, body: { error: "bad json" } };
  // 2. The keys: uncompressed P-256 points on the curve, and two different keys. Keyless pairing:
  // only a code made by `pair --app earshot` may leave out BOTH keys. Such a device never decides (403 no approval key).
  const keyless = keylessAllowed(code, b);
  if (!keyless && (!importPublicKey(b.std_pub) || !importPublicKey(b.bio_pub) || b.std_pub === b.bio_pub)) return { status: 400, body: { error: "bad key" } };
  const stdPub = keyless ? null : (b.std_pub as string);
  const bioPub = keyless ? null : (b.bio_pub as string);
  const name = typeof b.name === "string" ? b.name.trim() : code.name;
  const fp = keyFp(stdPub);
  const now = new Date(nowMs).toISOString();
  const db = store.db;

  const result = txOrRace(store, (): Reply => {
    let kind = code.kind;
    if (kind === "recover") recoverInTx(store, nowMs);
    // A `first` code used after a keyed device appeared needs a co-sign like `add` (the safe direction).
    if (kind === "first" && keyedDevices(store).length > 0) kind = "add";
    const token = newToken("device");
    let deviceId: string;
    let state: "active" | "pending_cosign";
    if (kind === "upgrade") {
      const d = db.prepare("SELECT id, state, std_pub FROM devices WHERE id = ?").get(code.device_id) as { id: string; state: string; std_pub: string | null } | undefined;
      if (!d || d.state === "revoked" || d.std_pub !== null) return { status: 403, body: { error: "bad pair code" } };
      deviceId = d.id;
      state = keyedDevices(store, d.id).length > 0 ? "pending_cosign" : "active";
      if (!useCode(store, code.id, deviceId, nowMs)) throw new CodeRace();
      // A new token; the old one is revoked (R13).
      db.prepare("UPDATE tokens SET revoked_at = ? WHERE kind = 'device' AND device_id = ? AND revoked_at IS NULL").run(now, deviceId);
      db.prepare("UPDATE devices SET name = ?, std_pub = ?, bio_pub = ?, keys_at = ?, state = ?, bio_cooldown_until = NULL WHERE id = ?")
        .run(name, stdPub, bioPub, now, state, deviceId);
    } else {
      deviceId = newId("dev");
      state = kind === "add" ? "pending_cosign" : "active";
      // pack_access: ON only for a code made by `pair --app earshot` (3.12); OFF for every Uplink device.
      // Device scopes: an Earshot code gives `diagnostics` only, keyed or keyless (never R5
      // files); an Uplink code gives `upload` and `diagnostics`. An upgrade code keeps the device's scopes.
      const scopes = code.app === "earshot" ? EARSHOT_DEVICE_SCOPES : UPLINK_DEVICE_SCOPES;
      db.prepare("INSERT INTO devices (id, name, tid, state, created_at, std_pub, bio_pub, keys_at, pack_access, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(deviceId, name, code.tid, state, now, stdPub, bioPub, keyless ? null : now, code.app === "earshot" ? 1 : 0, JSON.stringify(scopes));
      if (!useCode(store, code.id, deviceId, nowMs)) throw new CodeRace();
    }
    db.prepare("INSERT INTO tokens (kind, name, sha256, scopes, device_id, created_at) VALUES ('device', ?, ?, NULL, ?, ?)").run(name, hashToken(token), deviceId, now);
    let cosign: string | null = null;
    if (state === "pending_cosign") {
      const r = createApprovalInTx(store, config, {
        summary: `Add device: ${name}?`.slice(0, 120),
        details: fp
          ? `Key fingerprint: ${fp}\nAsked at: ${now}\nCompare this code with the code on the new device.`
          : `Earshot device without approval keys. It can read the context pack, but it can never approve.\nAsked at: ${now}`,
        risk: "high",
        action_key: COSIGN_ADD,
        expires_in_s: COSIGN_EXPIRES_S,
        requested_by: SERVER_REQUESTER,
      }, nowMs);
      cosign = r.row.id;
      db.prepare("UPDATE devices SET cosign_approval_id = ? WHERE id = ?").run(cosign, deviceId);
    }
    store.audit(
      {
        event: "device.paired", actor: "pair", device_id: deviceId, state_after: state,
        data: { kind: code.kind, name, std_pub: stdPub, bio_pub: bioPub, key_fp: fp, cosign_approval_id: cosign },
      },
      { event: "device.paired", text: pairedText(name, code.app === "earshot") },
      nowMs,
    );
    return { status: 200, body: { ok: true, device_id: deviceId, token, state, cosign_approval_id: cosign, key_fp: fp } };
  });
  if (result.status === 200) deleteSpentPngs(store, nowMs); // R13: the used code's PNG goes now
  return result;
}

/**
 * Keyless pairing: true only for a code made by `pair --app earshot` (kind first or add) with
 * BOTH keys left out. One key without the other, or any Uplink code, still needs both keys.
 */
export function keylessAllowed(code: PairCodeRow, b: Record<string, unknown>): boolean {
  if (code.app !== "earshot" || (code.kind !== "first" && code.kind !== "add")) return false;
  return b.std_pub === undefined && b.bio_pub === undefined;
}

/** Another request used the code between the check and the write: nothing is written. */
class CodeRace extends Error {}

function txOrRace(store: Store, fn: () => Reply): Reply {
  try {
    return store.transaction(fn);
  } catch (err) {
    if (err instanceof CodeRace) return { status: 403, body: { error: "pair code used" } };
    throw err;
  }
}

/** The recover steps, inside the caller's transaction. */
export function recoverInTx(store: Store, nowMs: number): number {
  const db = store.db;
  const now = new Date(nowMs).toISOString();
  const ids = (db.prepare("SELECT id FROM devices WHERE state != 'revoked'").all() as { id: string }[]).map((r) => r.id);
  for (const id of ids) {
    db.prepare("UPDATE devices SET state = 'revoked', std_pub = NULL, bio_pub = NULL, pending_bio_pub = NULL, keys_at = NULL, bio_cooldown_until = NULL WHERE id = ?").run(id);
  }
  db.prepare("UPDATE tokens SET revoked_at = ? WHERE kind = 'device' AND revoked_at IS NULL").run(now);
  db.prepare("UPDATE push_devices SET active = 0, inactive_reason = 'recover', inactive_at = ? WHERE active = 1").run(now);
  // Every outstanding code, and so every v2 link, stops working. (The recover code itself is marked used by the caller.)
  db.prepare("UPDATE pair_codes SET voided_at = ? WHERE used_at IS NULL AND voided_at IS NULL AND kind != 'recover'").run(now);
  store.audit(
    { event: "recover", actor: "pair", data: { revoked_devices: ids } },
    { event: "recover", text: "Recovery: every device was removed" },
    nowMs,
  );
  return ids.length;
}

// ---------- R11 POST /device/keys (bio re-key) ----------

export function keysSignedString(deviceId: string, bioPub: string, at: number): string {
  return ["uplink-keys-v2", deviceId, bioPub, String(at)].join("\n");
}

export function rekeyBio(store: Store, config: Config, device: DeviceRow, doc: unknown, nowMs = Date.now()): Reply {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return { status: 400, body: { error: "bad json" } };
  const b = doc as Record<string, unknown>;
  // The code first, before any key work. It must be a rekey-bio code for this device.
  const c = checkPairCode(store, b.pair_code, nowMs);
  if (!c.ok) return { status: 403, body: { error: c.error } };
  if (c.row.kind !== "rekey-bio" || c.row.device_id !== device.id) return { status: 403, body: { error: "bad pair code" } };
  if (typeof b.at !== "number" || !Number.isSafeInteger(b.at)) return { status: 400, body: { error: "bad json" } };
  if (Math.abs(b.at - Math.floor(nowMs / 1000)) > CLOCK_SKEW_S) return { status: 403, body: { error: "clock skew" } };
  const d = store.db.prepare("SELECT std_pub FROM devices WHERE id = ?").get(device.id) as { std_pub: string | null };
  if (!d.std_pub) return { status: 403, body: { error: "no approval key" } };
  if (!importPublicKey(b.bio_pub) || b.bio_pub === d.std_pub) return { status: 400, body: { error: "bad key" } };
  const bioPub = b.bio_pub as string;
  if (!strictBase64(b.sig, 200) || !verifySig(d.std_pub, keysSignedString(device.id, bioPub, b.at), b.sig)) return { status: 403, body: { error: "bad signature" } };
  const now = new Date(nowMs).toISOString();
  const result = txOrRace(store, (): Reply => {
    if (!useCode(store, c.row.id, device.id, nowMs)) throw new CodeRace();
    const others = keyedDevices(store, device.id);
    if (others.length > 0) {
      const r = createApprovalInTx(store, config, {
        summary: `Change Face ID key of ${device.name}?`.slice(0, 120),
        details: `New key fingerprint: ${keyFp(bioPub)}\nAsked at: ${now}`,
        risk: "high",
        action_key: COSIGN_REKEY,
        expires_in_s: COSIGN_EXPIRES_S,
        requested_by: SERVER_REQUESTER,
      }, nowMs);
      store.db.prepare("UPDATE devices SET pending_bio_pub = ?, cosign_approval_id = ?, state = 'pending_cosign' WHERE id = ?").run(bioPub, r.row.id, device.id);
      return { status: 200, body: { ok: true, state: "pending_cosign", bio_cooldown_until: null } };
    }
    // No other keyed device: the new key works after a 24-hour cool-down (5.6, review MA8).
    const until = new Date(nowMs + BIO_COOLDOWN_MS).toISOString();
    store.db.prepare("UPDATE devices SET bio_pub = ?, keys_at = ?, bio_cooldown_until = ? WHERE id = ?").run(bioPub, now, until, device.id);
    store.audit(
      { event: "device.rekeyed", actor: `device:${device.id}`, device_id: device.id, data: { name: device.name, bio_pub: bioPub, bio_key_fp: keyFp(bioPub), cosign_approval_id: null, bio_cooldown_until: until } },
      { event: "device.rekeyed", text: `Face ID key changed: ${device.name}` },
      nowMs,
    );
    return { status: 200, body: { ok: true, state: "active", bio_cooldown_until: until } };
  });
  if (result.status === 200) deleteSpentPngs(store, nowMs);
  return result;
}


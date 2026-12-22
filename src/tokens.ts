import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Spec 2.5: 32 random bytes, base64url, with a prefix. The CLI prints a token once.
// The database keeps sha256(token) only.
export const TOKEN_PREFIX = { device: "upd_", agent: "upa_", pair: "upp_" } as const;
export type TokenKind = keyof typeof TOKEN_PREFIX;

export const TOKEN_BYTES = 32;
// 32 bytes -> 43 base64url characters, no padding.
const TOKEN_BODY = /^[A-Za-z0-9_-]{43}$/;

export function newToken(kind: TokenKind): string {
  return TOKEN_PREFIX[kind] + randomBytes(TOKEN_BYTES).toString("base64url");
}

/** True when the text has the shape of a token of this kind. Shape only, not validity. */
export function looksLikeToken(kind: TokenKind, text: string): boolean {
  const prefix = TOKEN_PREFIX[kind];
  return text.startsWith(prefix) && TOKEN_BODY.test(text.slice(prefix.length));
}

/** Hex SHA-256 of the token's UTF-8 bytes. This is the only form the store keeps. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time comparison of two hex SHA-256 values. */
export function sameHash(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length !== 32 || bb.length !== 32) return false;
  return timingSafeEqual(ba, bb);
}

// Spec 3.2, in the spec's order.
export const SCOPES = [
  "location",
  "context",
  "uploads",
  "notify",
  "ask",
  "approvals.request",
  "approvals.read_all",
  "heartbeat",
  "status",
  "inbox",
  "pack",
  "diagnostics",
] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * `agent add` default: every scope except approvals.read_all and diagnostics. Diagnostics logs are given only on
 * request: `agent add --scopes ...` or `agent scope <name> add diagnostics`.
 */
export const DEFAULT_AGENT_SCOPES: Scope[] = SCOPES.filter((s) => s !== "approvals.read_all" && s !== "diagnostics");

export function isScope(s: string): s is Scope {
  return (SCOPES as readonly string[]).includes(s);
}

export class ScopeError extends Error {}

/** Parse "a,b,c". Unknown scope or an empty list is an error. Result is in spec order, deduped. */
export function parseScopes(list: string): Scope[] {
  const parts = list.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length === 0) throw new ScopeError("--scopes needs at least one scope");
  for (const p of parts) {
    if (!isScope(p)) throw new ScopeError(`unknown scope ${p} (known: ${SCOPES.join(", ")})`);
  }
  return SCOPES.filter((s) => parts.includes(s));
}

// Device scopes: a `scopes` JSON array on `devices`. A device route that needs one checks it
// right after the token, before the body is read: `403 {"error":"missing scope <scope>"}`.
export const DEVICE_SCOPES = ["upload", "diagnostics"] as const;
export type DeviceScope = (typeof DEVICE_SCOPES)[number];
/** An Uplink phone: files (R5) and diagnostics logs. */
export const UPLINK_DEVICE_SCOPES: DeviceScope[] = ["upload", "diagnostics"];
/** An Earshot device (`pair --app earshot`, keyless or keyed): diagnostics logs only, never R5 files. */
export const EARSHOT_DEVICE_SCOPES: DeviceScope[] = ["diagnostics"];

export function isDeviceScope(s: string): s is DeviceScope {
  return (DEVICE_SCOPES as readonly string[]).includes(s);
}

/** The scopes column as stored. Anything that is not a known scope is dropped (fail closed). */
export function parseDeviceScopes(json: string | null | undefined): DeviceScope[] {
  let v: unknown;
  try {
    v = JSON.parse(json ?? "[]");
  } catch {
    return [];
  }
  return Array.isArray(v) ? DEVICE_SCOPES.filter((s) => v.includes(s)) : [];
}

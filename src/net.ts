import { isIP } from "node:net";

// Spec 3.2 (amended 2026-12-12), local-only rule: socket address loopback, RFC 1918, RFC 4193, or
// 100.64.0.0/10 (Tailscale), and no proxy header. A proxy header is any of these names, or any name
// that starts with one of the prefixes. Node gives header names in lower case.
export const PROXY_HEADERS = ["forwarded", "via", "x-real-ip", "true-client-ip", "cf-connecting-ip"] as const;
export const PROXY_HEADER_PREFIXES = ["x-forwarded-", "tailscale-"] as const;

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

function inV4(ip: string, base: string, bits: number): boolean {
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return ((v4ToInt(ip) & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
}

const V4_LOCAL: [string, number][] = [
  ["127.0.0.0", 8], // loopback
  ["10.0.0.0", 8], // RFC 1918
  ["172.16.0.0", 12], // RFC 1918
  ["192.168.0.0", 16], // RFC 1918
  ["100.64.0.0", 10], // Tailscale (CGNAT range)
];

/** True when the socket address is loopback, RFC 1918, RFC 4193 or 100.64.0.0/10. */
export function isLocalAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  let a = addr.toLowerCase();
  if (a.startsWith("::ffff:") && isIP(a.slice(7)) === 4) a = a.slice(7);
  const kind = isIP(a);
  if (kind === 4) return V4_LOCAL.some(([base, bits]) => inV4(a, base, bits));
  if (kind === 6) {
    if (a === "::1") return true;
    // RFC 4193 unique local: fc00::/7 (first byte fc or fd).
    const first = a.split(":")[0] ?? "";
    if (first.length === 4 && (first.startsWith("fc") || first.startsWith("fd"))) return true;
    return false;
  }
  return false;
}

/** The first proxy header in the request, or null. */
export function hasProxyHeader(headers: Record<string, string | string[] | undefined>): string | null {
  for (const raw of Object.keys(headers)) {
    if (headers[raw] === undefined) continue;
    const h = raw.toLowerCase();
    if ((PROXY_HEADERS as readonly string[]).includes(h)) return h;
    if (PROXY_HEADER_PREFIXES.some((p) => h.startsWith(p))) return h;
  }
  return null;
}

/**
 * The default IPv4 gateway from the text of /proc/net/route (inside a Docker bridge container: the bridge gateway),
 * or null. The gateway column is little-endian hex.
 */
export function defaultGateway(routeText: string): string | null {
  for (const line of routeText.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[1] !== "00000000" || !f[2] || !/^[0-9A-Fa-f]{8}$/.test(f[2])) continue;
    const n = parseInt(f[2], 16);
    if (n === 0) continue;
    return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join(".");
  }
  return null;
}

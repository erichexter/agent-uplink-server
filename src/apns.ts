// APNs sender (spec 2.11, S4). Token auth: one ES256 JWT, reused for 50 minutes (Apple asks for a new one every
// 20 to 60 minutes). The key file path, key id, team id and topic come from config (.env). The key itself never
// reaches the repo, the database, a log line or an error text; logs name the key id only.
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";
import type { Config } from "./config.ts";

export const APNS_HOSTS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };
export const JWT_REUSE_MS = 50 * 60_000;
export const MAX_TRIES = 3;

export class ApnsKeyError extends Error {}

/** `topic` is UPLINK_APNS_BUNDLE_ID (the Uplink app). Each push names its own topic: the device row's bundle (3.12). */
export type ApnsSettings = { keyFile: string; keyId: string; teamId: string; topic: string };

/** The APNs settings, or null when push is off (any of the four missing). */
export function apnsSettings(config: Config): ApnsSettings | null {
  const e = config.env;
  if (!e.apnsKeyId || !e.apnsTeamId || !e.apnsBundleId) return null;
  try {
    if (statSync(e.apnsKeyFile).size === 0) return null;
  } catch {
    return null;
  }
  return { keyFile: e.apnsKeyFile, keyId: e.apnsKeyId, teamId: e.apnsTeamId, topic: e.apnsBundleId };
}

/**
 * Load the .p8 key. Fail closed: a key file readable by group or others is refused.
 * The error texts name the path and the mode, never the key.
 */
export function loadKey(path: string): KeyObject {
  const st = statSync(path);
  if ((st.mode & 0o077) !== 0) {
    throw new ApnsKeyError(`${path} is mode ${(st.mode & 0o777).toString(8)}; it must be 600 (chmod 600 ${path})`);
  }
  try {
    return createPrivateKey({ key: readFileSync(path), format: "pem" });
  } catch {
    throw new ApnsKeyError(`${path} is not a valid .p8 key`);
  }
}

function b64url(b: Buffer | string): string {
  return Buffer.from(b).toString("base64url");
}

export function makeJwt(key: KeyObject, keyId: string, teamId: string, nowMs: number): string {
  const head = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }));
  const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${claims}.${b64url(sig)}`;
}

export type ApnsResult = { status: number; reason: string | null; tries: number };
export type Connector = (origin: string) => ClientHttp2Session;

/** Reasons after which the token is dead: mark the device inactive and stop. */
export function isDeadToken(status: number, reason: string | null): boolean {
  return status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"));
}

/** Worth another try (with backoff): APNs busy or down. Everything else is final. */
function retryable(status: number): boolean {
  return status === 429 || status >= 500 || status === 0;
}

export class ApnsSender {
  readonly settings: ApnsSettings;
  private key: KeyObject;
  private jwt: { token: string; at: number } | null = null;
  private readonly sessions = new Map<string, ClientHttp2Session>();
  private readonly connector: Connector;
  private readonly hosts: { production: string; sandbox: string };
  private readonly backoffMs: number;

  constructor(settings: ApnsSettings, opts: { connector?: Connector; hosts?: { production: string; sandbox: string }; backoffMs?: number } = {}) {
    this.settings = settings;
    this.key = loadKey(settings.keyFile);
    this.connector = opts.connector ?? ((origin) => connect(origin));
    this.hosts = opts.hosts ?? APNS_HOSTS;
    this.backoffMs = opts.backoffMs ?? 1000;
  }

  /** The bearer token: one JWT for 50 minutes. */
  token(nowMs = Date.now()): string {
    if (!this.jwt || nowMs - this.jwt.at >= JWT_REUSE_MS) {
      this.jwt = { token: makeJwt(this.key, this.settings.keyId, this.settings.teamId, nowMs), at: nowMs };
    }
    return this.jwt.token;
  }

  private session(origin: string): ClientHttp2Session {
    let s = this.sessions.get(origin);
    if (!s || s.closed || s.destroyed) {
      s = this.connector(origin);
      s.on("error", () => this.sessions.delete(origin));
      s.on("close", () => this.sessions.delete(origin));
      s.unref();
      this.sessions.set(origin, s);
    }
    return s;
  }

  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  private once(environment: string, deviceToken: string, topic: string, payload: unknown, headers: Record<string, string>): Promise<ApnsResult> {
    const origin = environment === "production" ? this.hosts.production : this.hosts.sandbox;
    return new Promise((resolve) => {
      let req;
      try {
        req = this.session(origin).request({
          ":method": "POST",
          ":path": `/3/device/${deviceToken}`,
          authorization: `bearer ${this.token()}`,
          ...headers,
          "apns-topic": topic,
        });
      } catch {
        resolve({ status: 0, reason: "connect failed", tries: 1 });
        return;
      }
      let status = 0;
      let body = "";
      req.setEncoding("utf8");
      req.on("response", (h) => {
        status = Number(h[":status"] ?? 0);
      });
      req.on("data", (c: string) => (body += c));
      req.on("end", () => {
        let reason: string | null = null;
        try {
          reason = body ? ((JSON.parse(body) as { reason?: string }).reason ?? null) : null;
        } catch {
          reason = null;
        }
        resolve({ status, reason, tries: 1 });
      });
      req.on("error", () => resolve({ status: 0, reason: "stream error", tries: 1 }));
      req.setTimeout(10_000, () => req.close());
      req.end(JSON.stringify(payload));
    });
  }

  /**
   * One push, with up to 3 tries and exponential backoff on a busy or failed APNs. A dead token is final.
   * `topic` is the bundle of the device row the token belongs to (3.12), never a server-wide value.
   */
  async send(environment: string, deviceToken: string, topic: string, payload: unknown, headers: Record<string, string>): Promise<ApnsResult> {
    let r: ApnsResult = { status: 0, reason: null, tries: 0 };
    for (let i = 1; i <= MAX_TRIES; i++) {
      r = { ...(await this.once(environment, deviceToken, topic, payload, headers)), tries: i };
      if (r.status === 403 && r.reason === "ExpiredProviderToken") this.jwt = null;
      else if (r.status === 200 || !retryable(r.status)) return r;
      if (i < MAX_TRIES) await new Promise((res) => setTimeout(res, this.backoffMs * 2 ** (i - 1)));
    }
    return r;
  }
}

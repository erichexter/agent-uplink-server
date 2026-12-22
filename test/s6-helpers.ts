// Shared test helpers for S6a: fake device keys (made per test run, never real), pairing, signed decisions.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createApproval, signedString, type ApprovalInput } from "../src/approvals.ts";
import { createPairCode, type PairKind } from "../src/pairing.ts";
import { call, type Running } from "./helpers.ts";

export type Keys = { pub: string; priv: KeyObject };

/** A fresh P-256 key: the 65-byte X9.63 point in standard base64, as the app sends it. */
export function newKey(): Keys {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { pub: raw.toString("base64"), priv: privateKey };
}

export function signText(k: Keys, text: string): string {
  return sign("sha256", Buffer.from(text, "utf8"), { key: k.priv, dsaEncoding: "der" }).toString("base64");
}

export type Phone = { id: string; token: string; auth: Record<string, string>; std: Keys; bio: Keys; state: string; cosign: string | null; key_fp: string };

/** A pair code made as the CLI makes it (hash only in the store). */
export function code(app: Running, kind: PairKind = "first", opts: { name?: string; tid?: string | null; deviceId?: string | null; nowMs?: number; png?: string | null } = {}): string {
  return app.store.transaction(() =>
    createPairCode(app.store, { kind, name: opts.name ?? "Test iPhone", tid: opts.tid === undefined ? "au" : opts.tid, deviceId: opts.deviceId ?? null, pngPath: opts.png ?? null }, opts.nowMs),
  ).code;
}

/** POST /pair with fresh keys. */
export async function pairWith(app: Running, pairCode: string, base = app.url, name?: string): Promise<{ status: number; body: Record<string, unknown>; std: Keys; bio: Keys }> {
  const std = newKey();
  const bio = newKey();
  const r = await call(`${base}/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pair_code: pairCode, ...(name ? { name } : {}), std_pub: std.pub, bio_pub: bio.pub }),
  });
  return { status: r.status, body: r.body as Record<string, unknown>, std, bio };
}

/** A paired, keyed device. The first one is active; later ones wait for a co-sign unless `kind` says otherwise. */
export async function phone(app: Running, name = "Test iPhone", tid = "au"): Promise<Phone> {
  const others = app.store.db.prepare("SELECT count(*) AS n FROM devices WHERE state = 'active' AND std_pub IS NOT NULL").get() as { n: number };
  const r = await pairWith(app, code(app, others.n > 0 ? "add" : "first", { name, tid }));
  if (r.status !== 200) throw new Error(`pair failed: ${JSON.stringify(r.body)}`);
  const token = r.body.token as string;
  return {
    id: r.body.device_id as string, token, auth: { Authorization: `Bearer ${token}` }, std: r.std, bio: r.bio,
    state: r.body.state as string, cosign: r.body.cosign_approval_id as string | null, key_fp: r.body.key_fp as string,
  };
}

/** An approval through the S6a test helper (no agent tool yet). */
export function approval(app: Running, over: Partial<ApprovalInput> = {}, nowMs?: number) {
  return createApproval(app.store, app.config, { summary: "Buy 2 air filters for $38.40", details: "Why: the old ones are full.", risk: "low", action_key: "test.thing", requested_by: "bot", ...over }, nowMs).row;
}

export type DecisionOpts = { decision?: "approve" | "deny"; via?: string; key?: "std" | "bio"; at?: number; nonce?: string; content?: string; signWith?: Keys; tamper?: (body: Record<string, unknown>) => void };

/** The body of a correctly signed decision, or one with a planted fault. */
export function decisionBody(p: Phone, a: { id: string; nonce: string; content_sha256: string }, o: DecisionOpts = {}): Record<string, unknown> {
  const decision = o.decision ?? "approve";
  const via = o.via ?? "app";
  const key = o.key ?? "bio";
  const at = o.at ?? Math.floor(Date.now() / 1000);
  const nonce = o.nonce ?? a.nonce;
  const content = o.content ?? a.content_sha256;
  const k = o.signWith ?? (key === "bio" ? p.bio : p.std);
  const body: Record<string, unknown> = { decision, nonce, at, via, key, content_sha256: content, sig: signText(k, signedString(a.id, nonce, decision, via, p.id, at, content)) };
  o.tamper?.(body);
  return body;
}

export async function postDecision(base: string, p: Phone, id: string, body: unknown) {
  return call(`${base}/approvals/${id}/decision`, { method: "POST", headers: { ...p.auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export function auditEventsOf(app: Running, event?: string): { seq: number; event: string; approval_id: string | null; device_id: string | null; data: Record<string, unknown> }[] {
  return (app.store.db.prepare("SELECT seq, event, approval_id, device_id, data_json FROM audit_events WHERE (? IS NULL OR event = ?) ORDER BY seq").all(event ?? null, event ?? null) as {
    seq: number; event: string; approval_id: string | null; device_id: string | null; data_json: string;
  }[]).map((r) => ({ seq: r.seq, event: r.event, approval_id: r.approval_id, device_id: r.device_id, data: JSON.parse(r.data_json) as Record<string, unknown> }));
}

export function securityAlerts(app: Running): { body: string; title: string }[] {
  return app.store.db.prepare("SELECT title, body FROM alerts WHERE kind = 'security' ORDER BY sent_at, rowid").all() as { body: string; title: string }[];
}

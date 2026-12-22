// S6a CLI (spec 2.9): pair with v2 links (pair codes of every kind), the tmpfs PNG rule, and audit verify.
import { closeSync, fchmodSync, openSync, rmSync, statfsSync, writeSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";
import QRCode from "qrcode";
import { verifyAudit } from "./audit.ts";
import type { Config } from "./config.ts";
import { createPairCode, keyedDevices, outstandingTids, type PairCodeRow, type PairKind } from "./pairing.ts";
import { CHOICES_WARNING, S4UsageError, strictEncode } from "./s4-cli.ts";
import { keyFp } from "./keys.ts";
import type { Store } from "./store.ts";

/** The tmpfs magic number (statfs f_type). */
export const TMPFS_MAGIC = 0x01021994;

export type V2Fields = { url: string; tid: string; push_url: string; config: string; choices: string[]; pair: string };

/** agentuplink://setup?... for a v2 link: the items of SetupLink.make without `token`, then `pair` (spec 2.8). */
export function setupLinkV2(f: V2Fields): string {
  const items: [string, string][] = [
    ["target", "owntracks"],
    ["url", f.url],
    ["tid", f.tid],
    ["push_url", f.push_url],
    ["config", f.config],
  ];
  if (f.choices.length) items.push(["choices", f.choices.join("|")]);
  items.push(["pair", f.pair]);
  return "agentuplink://setup?" + items.map(([k, v]) => `${strictEncode(k)}=${strictEncode(v)}`).join("&");
}

/**
 * The PNG rule: only for v2 links, only on a tmpfs under /run/user/<uid>/ or /dev/shm/, a new
 * file (never an existing one), mode 0600. Returns the reason it is refused, or null.
 */
export function pngPathProblem(path: string, uid: number, statfs: (p: string) => { type: number } = statfsSync): string | null {
  if (!isAbsolute(path) || normalize(path) !== path || path.includes("/../")) return "--png needs an absolute, normal path";
  if (!path.endsWith(".png")) return "--png needs a file name that ends in .png";
  const roots = [`/run/user/${uid}/`, "/dev/shm/"];
  if (!roots.some((r) => path.startsWith(r) && path.length > r.length)) return `--png must be under ${roots.join(" or ")} (a tmpfs, never a disk)`;
  let type: number;
  try {
    type = statfs(dirname(path)).type;
  } catch {
    return `--png folder ${dirname(path)} does not exist`;
  }
  if (type !== TMPFS_MAGIC) return `--png folder ${dirname(path)} is not a tmpfs`;
  return null;
}

function writePng(path: string, png: Buffer): void {
  const fd = openSync(path, "wx", 0o600); // never replace a file
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, png);
  } catch (err) {
    rmSync(path, { force: true }); // only a file this call made
    throw err;
  } finally {
    closeSync(fd);
  }
}

export type PairV2Args = {
  name?: string;
  tid?: string;
  showToken: boolean;
  printLinkOnly: boolean;
  png?: string;
  upgrade?: string;
  rekeyBio?: string;
  recover: boolean;
};

export type PairV2Deps = {
  uid: number;
  /** Wait for the phone and print its fingerprint (an interactive terminal). Tests pass false. */
  wait: boolean;
  statfs?: (p: string) => { type: number };
  pollMs?: number;
};

/** Poll until the code is used, voided or expired. Returns the final row. */
export async function waitForPairUse(store: Store, codeId: string, pollMs = 1000): Promise<PairCodeRow> {
  for (;;) {
    const r = store.db.prepare("SELECT * FROM pair_codes WHERE id = ?").get(codeId) as PairCodeRow;
    if (r.used_at !== null || r.voided_at !== null || Date.parse(r.expires_at) <= Date.now()) return r;
    await new Promise((t) => setTimeout(t, pollMs));
  }
}

export async function pairV2(config: Config, store: Store, a: PairV2Args, out: (l: string) => void, deps: PairV2Deps): Promise<void> {
  const modes = [a.upgrade !== undefined, a.rekeyBio !== undefined, a.recover].filter(Boolean).length;
  if (modes > 1) throw new S4UsageError("use only one of --upgrade, --rekey-bio, --recover");
  const active = store.listDevices().filter((d) => d.state !== "revoked");
  let kind: PairKind;
  let name: string;
  let tid: string;
  let deviceId: string | null = null;
  if (a.upgrade !== undefined || a.rekeyBio !== undefined) {
    const id = (a.upgrade ?? a.rekeyBio) as string;
    if (a.name !== undefined || a.tid !== undefined) throw new S4UsageError("--name and --tid are not used with --upgrade or --rekey-bio");
    const d = active.find((x) => x.id === id);
    if (!d) throw new S4UsageError(`no active device ${id} (see: uplink device list)`);
    if (a.upgrade !== undefined && d.std_pub !== null) throw new S4UsageError(`device ${id} already has keys; --upgrade is for a Phase-1 device`);
    if (a.rekeyBio !== undefined && (d.std_pub === null || d.state !== "active")) throw new S4UsageError(`device ${id} has no keys; use --upgrade`);
    kind = a.upgrade !== undefined ? "upgrade" : "rekey-bio";
    name = d.name;
    tid = d.tid ?? "au";
    deviceId = d.id;
  } else {
    name = (a.name ?? (a.recover ? "My iPhone" : "")).trim();
    if (name.length < 1 || name.length > 64) throw new S4UsageError("--name must be 1..64 characters");
    kind = a.recover ? "recover" : keyedDevices(store).length > 0 ? "add" : "first";
    // After recover every device is revoked, so its tid is free again.
    const taken = new Set([...(a.recover ? [] : active.map((d) => d.tid)), ...outstandingTids(store)]);
    const t = a.tid?.trim();
    if (t !== undefined && !/^[A-Za-z0-9]{1,8}$/.test(t)) throw new S4UsageError("--tid must be 1..8 letters or digits");
    if (t === undefined && taken.has("au")) throw new S4UsageError("another device (or an open pair code) uses tid au; pass a free --tid");
    if (t !== undefined && taken.has(t)) throw new S4UsageError(`another device (or an open pair code) uses tid ${t}; pass a free --tid`);
    tid = t ?? "au";
  }
  if (a.png !== undefined) {
    const problem = pngPathProblem(a.png, deps.uid, deps.statfs);
    if (problem) throw new S4UsageError(problem);
  }

  const created = store.transaction(() => createPairCode(store, { kind, name, tid, deviceId, pngPath: a.png ?? null }));
  const base = config.env.publicUrl;
  const fields: V2Fields = {
    url: `${base}/location`, tid, push_url: `${base}/location/tracker/device`, config: `${base}/location/tracker/config`,
    choices: config.file.alerts.default_choices, pair: created.code,
  };
  const link = setupLinkV2(fields);
  if (a.png !== undefined) {
    try {
      writePng(a.png, await QRCode.toBuffer(link, { type: "png" }));
    } catch (err) {
      // No file: the code must not stay valid either.
      store.db.prepare("UPDATE pair_codes SET voided_at = ?, png_path = NULL WHERE id = ?").run(new Date().toISOString(), created.id);
      throw new S4UsageError(`cannot write ${a.png}: ${(err as NodeJS.ErrnoException).code ?? "error"}; the pair code was voided`);
    }
  }
  if (a.printLinkOnly) {
    out(link);
    return;
  }
  out(await QRCode.toString(link, { type: "terminal", small: true }));
  out(`pair code for ${name} (kind ${kind}, tid ${tid}), valid until ${created.expiresAt}`);
  out(`server host: ${new URL(base).host}`);
  out(`setup link: ${link}`);
  if (a.png !== undefined) out(`PNG: ${a.png} (mode 0600; the server deletes it when the code is used or after 15 minutes)`);
  if (a.showToken) {
    out(`send URL:   ${fields.url}`);
    out(`pair code:  ${created.code}`);
    out(`config URL: ${fields.config}`);
    out(`push URL:   ${fields.push_url}`);
  }
  if (fields.choices.length === 0) out(`warning: ${CHOICES_WARNING}`);
  if (kind === "recover") out("This code removes EVERY device when it is used. Use it only when every device is lost.");
  if (kind === "add") out("A device you already have must approve the new one with Face ID.");
  out("The link holds a one-time pair code. It works once, for 15 minutes.");
  if (!deps.wait) {
    out("Compare the key fingerprint later: uplink device list");
    return;
  }
  out("Waiting for the phone. Ctrl-C stops the wait; the code stays valid.");
  const r = await waitForPairUse(store, created.id, deps.pollMs);
  if (r.used_at === null) {
    out(r.voided_at !== null ? "The code was voided (another code was used, or recover ran)." : "The code expired. Run pair again.");
    return;
  }
  const d = store.db.prepare("SELECT std_pub, bio_pub, state FROM devices WHERE id = (SELECT used_device_id FROM pair_codes WHERE id = ?)").get(created.id) as
    | { std_pub: string | null; bio_pub: string | null; state: string }
    | undefined;
  out(`Paired. Key fingerprint: ${keyFp(d?.std_pub ?? null) ?? "-"} (state ${d?.state ?? "-"}). It must equal the one on the phone.`);
}

/** `audit verify`: one line. Only the first bad seq and a kind of problem, never event data. */
export function auditVerify(store: Store, dataDir: string, out: (l: string) => void): number {
  const r = verifyAudit(store.db, dataDir);
  if (r.ok) {
    out(`audit ok head=${r.head}`);
    return 0;
  }
  out(`audit FAIL seq=${r.seq} reason=${r.reason}`);
  return 1;
}

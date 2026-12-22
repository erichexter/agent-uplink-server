// S4 CLI commands (spec 2.9): pair (v1 links), push-test, notifier test, doctor.
import { accessSync, constants, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import { apnsSettings, ApnsSender, loadKey, makeJwt } from "./apns.ts";
import type { Config } from "./config.ts";
import { deliverNotifier } from "./outbox.ts";
import { Pusher } from "./push.ts";
import { pushSetting } from "./relay.ts";
import { webhookChecks } from "./s5-cli.ts";
import type { Store } from "./store.ts";
import { UPLINK_DEVICE_SCOPES } from "./tokens.ts";

export class S4UsageError extends Error {}

/** Spec 2.5 as amended: no PNG of a long-lived device token, ever. */
export const PNG_REFUSED =
  "pair --png is refused: a v1 setup link holds a long-lived device token, and no PNG of it is ever written. " +
  "Scan the QR code in this terminal. --png returns with single-use, short-lived v2 links (S6).";

/** RFC 3986 unreserved characters only, as the app's SetupLink.make encodes (so & = + / come back unchanged). */
export function strictEncode(s: string): string {
  return Array.from(Buffer.from(s, "utf8"))
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[A-Za-z0-9\-._~]/.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
    })
    .join("");
}

export type SetupFields = { url: string; token: string; tid: string; push_url: string; config: string; choices: string[] };

/** agentuplink://setup?... in the item order of SetupLink.make (spec 2.8, v1 link). */
export function setupLink(f: SetupFields): string {
  const items: [string, string][] = [
    ["target", "owntracks"],
    ["url", f.url],
    ["token", f.token],
    ["tid", f.tid],
    ["push_url", f.push_url],
    ["config", f.config],
  ];
  if (f.choices.length) items.push(["choices", f.choices.join("|")]);
  return "agentuplink://setup?" + items.map(([k, v]) => `${strictEncode(k)}=${strictEncode(v)}`).join("&");
}

export const CHOICES_WARNING =
  "Scanning this link clears the answer buttons in the app. Set alerts.default_choices to keep them.";

export type PairArgs = { name: string; tid?: string; showToken: boolean; printLinkOnly: boolean; png?: string };

export async function pair(config: Config, store: Store, a: PairArgs, out: (l: string) => void): Promise<void> {
  if (a.png !== undefined) throw new S4UsageError(PNG_REFUSED);
  if (config.file.pairing.link_version !== 1) throw new S4UsageError("pairing.link_version 2 (pair codes) comes with S6; use link_version: 1");
  const name = a.name.trim();
  if (name.length < 1 || name.length > 64) throw new S4UsageError("--name must be 1..64 characters");
  const active = store.listDevices().filter((d) => d.state !== "revoked");
  let tid = a.tid?.trim();
  if (tid !== undefined && !/^[A-Za-z0-9]{1,8}$/.test(tid)) throw new S4UsageError("--tid must be 1..8 letters or digits");
  if (tid === undefined) {
    if (active.some((d) => d.tid === "au")) throw new S4UsageError("another device uses tid au; pass a free --tid (two devices with one tid are refused)");
    tid = "au";
  } else if (active.some((d) => d.tid === tid)) {
    throw new S4UsageError(`another device uses tid ${tid}; pass a free --tid`);
  }
  const { id, token } = store.addDevice(name, tid, "active", "cli", false, UPLINK_DEVICE_SCOPES);
  const base = config.env.publicUrl;
  const fields: SetupFields = {
    url: `${base}/location`,
    token,
    tid,
    push_url: `${base}/location/tracker/device`,
    config: `${base}/location/tracker/config`,
    choices: config.file.alerts.default_choices,
  };
  const link = setupLink(fields);
  if (a.printLinkOnly) {
    out(link);
    return;
  }
  out(await QRCode.toString(link, { type: "terminal", small: true }));
  out(`device ${id} (${name}, tid ${tid})`);
  out(`server host: ${new URL(base).host}`);
  out(`setup link: ${link}`);
  if (a.showToken) {
    out(`send URL:   ${fields.url}`);
    out(`token:      ${token}`);
    out(`config URL: ${fields.config}`);
    out(`push URL:   ${fields.push_url}`);
  }
  if (fields.choices.length === 0) out(`warning: ${CHOICES_WARNING}`);
  out("The link holds the device token. Do not save it, share it, or take a screenshot of it.");
}

/** Relay mode: one wake to each device with a valid ticket. Prints the device id and the status, never a ticket. */
async function relayTest(config: Config, store: Store, deviceId: string | undefined, out: (l: string) => void): Promise<number> {
  const pusher = new Pusher(store.db, config, () => {});
  const client = pusher.relay();
  const now = Date.now();
  const rows = pusher.relayTargets(now).filter((t) => deviceId === undefined || t.device_id === deviceId);
  if (!client || rows.length === 0) {
    out("no device with a valid relay ticket (see uplink status)");
    return 1;
  }
  let bad = 0;
  for (const t of rows) {
    if (t.relay_retry_until !== null && Date.parse(t.relay_retry_until) > now) {
      bad++;
      out(`device=${t.device_id} paused until ${t.relay_retry_until} (relay 429)`);
      continue;
    }
    const r = await pusher.wakeTarget(client, t, now);
    if (r.status !== 200) bad++;
    out(`device=${t.device_id} status=${r.status} ${r.reason}`);
  }
  return bad === 0 ? 0 : 1;
}

export async function pushTest(config: Config, store: Store, deviceId: string | undefined, out: (l: string) => void, sender?: ApnsSender): Promise<number> {
  const mode = pushSetting(config);
  if (mode === "relay-ready") return relayTest(config, store, deviceId, out);
  if (mode === "off" && config.env.push === "off") {
    out("push off: UPLINK_PUSH=off");
    return 1;
  }
  const s = apnsSettings(config);
  if (!s) {
    out("push off: set UPLINK_APNS_KEY_ID, UPLINK_APNS_TEAM_ID, UPLINK_APNS_BUNDLE_ID and the key file");
    return 1;
  }
  const apns = sender ?? new ApnsSender(s);
  try {
    const rows = store.db
      .prepare(
        "SELECT p.token, p.device_id, p.environment, p.bundle FROM push_devices p JOIN devices d ON d.id = p.device_id " +
          "WHERE p.active = 1 AND d.state = 'active' AND p.bundle IN (SELECT value FROM json_each(?)) AND (? IS NULL OR p.device_id = ?)",
      )
      .all(JSON.stringify(config.env.apnsBundleIds), deviceId ?? null, deviceId ?? null) as { token: string; device_id: string; environment: string; bundle: string }[];
    if (rows.length === 0) {
      out("no active push device");
      return 1;
    }
    let bad = 0;
    for (const r of rows) {
      // A fixed text and no data.
      const res = await apns.send(r.environment, r.token, r.bundle, { aps: { alert: { title: "Uplink", body: "Uplink test" } } }, {
        "apns-push-type": "alert",
        "apns-priority": "10",
      });
      if (res.status !== 200) bad++;
      out(`device=${r.device_id} status=${res.status}${res.reason ? ` reason=${res.reason}` : ""}`);
    }
    return bad === 0 ? 0 : 1;
  } finally {
    if (!sender) apns.close();
  }
}

export async function notifierTest(config: Config, name: string, out: (l: string) => void, pushoverUrl?: string): Promise<number> {
  const n = config.file.notifiers.find((x) => x.name === name);
  if (!n) throw new S4UsageError(`no notifier ${name} in config/uplink.yaml`);
  const d = await deliverNotifier(n, { title: "Uplink", body: "Uplink test", click: "agentuplink://alerts", high: false }, config, pushoverUrl);
  out(d.ok ? `notifier ${name}: ok` : `notifier ${name}: failed (${d.error})`);
  return d.ok ? 0 : 1;
}

// ---------- doctor ----------

export type Check = { level: "OK" | "WARN" | "FAIL"; name: string; text: string };

export function doctor(config: Config, store: Store): Check[] {
  const checks: Check[] = [];
  const add = (level: Check["level"], name: string, text: string) => checks.push({ level, name, text });
  add("OK", "config", config.env.configFile);

  const dataDir = config.env.dataDir;
  try {
    const probe = join(dataDir, `.doctor-${process.pid}`);
    writeFileSync(probe, "x", { mode: 0o600 });
    rmSync(probe);
    add("OK", "data", `${dataDir} is writable`);
  } catch {
    add("FAIL", "data", `${dataDir} is not writable -> check the owner of data/ (it must be UPLINK_UID ${config.env.uid})`);
  }

  try {
    const r = store.db.prepare("PRAGMA quick_check").get() as { quick_check: string };
    add(r.quick_check === "ok" ? "OK" : "FAIL", "database", r.quick_check === "ok" ? "quick_check ok" : `quick_check: ${r.quick_check} -> restore a backup`);
  } catch (err) {
    add("FAIL", "database", `${(err as Error).name} -> restore a backup`);
  }

  const mode = pushSetting(config);
  const s = apnsSettings(config);
  // relay-ready adds its own line; the apns line below stays as before relay mode (key set or not).
  if (mode === "relay-ready") add("OK", "push", `relay-ready at ${config.env.relayUrl}: calls only for a device that sent a ticket (uplink status); UPLINK_PUSH=off to stop`);
  if (mode === "off" && config.env.push === "off") add("OK", "push", "push off (UPLINK_PUSH=off); the app shows items when it opens, and notifiers can bridge");
  else if (!s) add("OK", "apns", "push none (no APNs key set); the app shows items when it opens, and notifiers can bridge");
  else {
    try {
      makeJwt(loadKey(s.keyFile), s.keyId, s.teamId, Date.now());
      add("OK", "apns", `key_id=${s.keyId} loads and signs`);
    } catch (err) {
      add("FAIL", "apns", `${(err as Error).message} -> fix the key file, then restart`);
    }
  }

  for (const n of config.file.notifiers) {
    if (n.type === "ntfy" && n.url && new URL(n.url).hostname === "ntfy.sh" && !config.env.ntfyToken) {
      add("WARN", `notifier ${n.name}`, "an ntfy.sh topic without UPLINK_NTFY_TOKEN -> anyone who knows the topic name can read it; use an access-controlled topic and set UPLINK_NTFY_TOKEN");
    } else add("OK", `notifier ${n.name}`, `${n.type} configured`);
  }

  for (const c of webhookChecks(config, store)) checks.push(c);
  checks.push(bridgeCheck(store));

  const newest = store.db.prepare("SELECT stored_path FROM uploads ORDER BY received_at DESC LIMIT 1").get() as { stored_path: string } | undefined;
  if (!newest) add("OK", "uploads", "none yet");
  else {
    try {
      accessSync(join(dataDir, newest.stored_path), constants.R_OK);
      add("OK", "uploads", "newest upload readable");
    } catch {
      add("FAIL", "uploads", "the newest upload is not readable -> check the owner of data/uploads");
    }
  }

  const wrong: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      const st = statSync(p);
      if (st.uid !== config.env.uid) wrong.push(f);
      if (st.isDirectory()) walk(p, depth + 1);
    }
  };
  try {
    if (statSync(dataDir).uid !== config.env.uid) wrong.push("data/");
    walk(dataDir, 0);
    if (wrong.length) add("FAIL", "owner", `${wrong.length} file(s) in data/ not owned by UPLINK_UID ${config.env.uid} -> chown -R ${config.env.uid}:${config.env.gid} data`);
    else add("OK", "owner", `data/ owned by ${config.env.uid}`);
  } catch {
    add("FAIL", "owner", "cannot read data/");
  }
  return checks;
}

export function formatCheck(c: Check): string {
  return `${c.level.padEnd(4)} ${c.name}: ${c.text}`;
}

/**
 * when every remote request of the last day came from the Docker bridge gateway, R13 has one bucket
 * for every client (and local-only relies on the proxy header alone). WARN with the fix.
 */
export function bridgeCheck(store: Store, nowMs = Date.now()): Check {
  const m = store.db.prepare("SELECT peer_gateway_at, peer_other_at FROM meta WHERE id = 1").get() as { peer_gateway_at: string | null; peer_other_at: string | null };
  const dayAgo = nowMs - 86_400_000;
  const recent = (t: string | null) => t !== null && Date.parse(t) > dayAgo;
  if (recent(m.peer_gateway_at) && !recent(m.peer_other_at)) {
    return {
      level: "WARN",
      name: "peers",
      text: "every remote request comes from the Docker bridge gateway, so POST /pair has one rate-limit bucket for all clients -> put the container on the host network (INSTALL.md, Check and repair: WARN peers)",
    };
  }
  return { level: "OK", name: "peers", text: recent(m.peer_gateway_at) ? "requests come from more than the bridge gateway" : "no requests through a Docker bridge gateway" };
}

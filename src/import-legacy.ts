// `uplink import-legacy` (spec 2.8, 7.3 M2 and M5).
// - Every run is one transaction. --dry-run runs the same import and rolls it back, so its counts are exact.
// - Every run is idempotent: a second run (the M5 catch-up of --alerts) imports only what is new.
// - The output holds counts and line numbers only: never a token, a coordinate, an alert text or a choice.
//
// Files:
//   --devices  push-devices.json: {"<64 hex token>": {token, environment, bundle, device, platform, registered_at,
//              last_seen, active}}. One device row per legacy `device` name ("legacy push <device>", no tid, no
//              device token), so `pair --tid <tid>` stays free; the push tokens go to push_devices.
//   --alerts   push-log.jsonl: {id, title, body, level, choices, sent_at, delivered, failed}. The legacy id is kept
//              as the alert id, so answer buttons on old notifications still match. Choices make it a question.
//   --answers  answers.jsonl: {id, choice, at, received_at}. A missing file is empty. `id` is the push-log id.
//   --location location.json: only home_lat and home_lon (the learned home point). The live lat/lon are ignored.
//   --device-token-env VAR --device-name <text> --tid <t>: the token in $VAR becomes a device token (its hash only).
import { existsSync, readFileSync } from "node:fs";
import { S4UsageError } from "./s4-cli.ts";
import type { Store } from "./store.ts";
import { hashToken, UPLINK_DEVICE_SCOPES } from "./tokens.ts";
import { newId, nowIso } from "./util.ts";

/** The legacy phone is the Uplink app: it keeps R5 uploads (device scopes). */
const LEGACY_SCOPES = JSON.stringify(UPLINK_DEVICE_SCOPES);

export type ImportArgs = {
  dryRun: boolean;
  devices?: string;
  alerts?: string;
  answers?: string;
  location?: string;
  tokenEnv?: string;
  deviceName?: string;
  tid?: string;
};

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => x !== null && typeof x === "object" && !Array.isArray(x);
const LEGACY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LEVELS = ["passive", "active", "time-sensitive"];
const isIso = (x: unknown): x is string => typeof x === "string" && x.length <= 40 && Number.isFinite(Date.parse(x));

function readJson(path: string, what: string): unknown {
  if (!existsSync(path)) throw new S4UsageError(`${what}: no file ${path}`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new S4UsageError(`${what}: ${path} is not JSON`);
  }
}

/** JSON lines; a missing file is an error unless `missingIsEmpty`. Bad lines are returned by number, not text. */
function readLines(path: string, what: string, missingIsEmpty: boolean): { rows: { n: number; v: unknown }[]; bad: number[] } {
  if (!existsSync(path)) {
    if (missingIsEmpty) return { rows: [], bad: [] };
    throw new S4UsageError(`${what}: no file ${path}`);
  }
  const rows: { n: number; v: unknown }[] = [];
  const bad: number[] = [];
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      rows.push({ n: i + 1, v: JSON.parse(line) });
    } catch {
      bad.push(i + 1);
    }
  });
  return { rows, bad };
}

const lines = (bad: number[]) => (bad.length ? ` (bad line(s): ${bad.slice(0, 20).join(",")}${bad.length > 20 ? ",..." : ""})` : "");

export function importLegacy(store: Store, a: ImportArgs, env: Record<string, string | undefined>, out: (l: string) => void): number {
  if (a.tokenEnv !== undefined) {
    if (!a.deviceName || !a.tid) throw new S4UsageError("--device-token-env needs --device-name and --tid");
    if (!/^[A-Za-z0-9]{1,8}$/.test(a.tid)) throw new S4UsageError("--tid must be 1..8 letters or digits");
    const n = a.deviceName.trim();
    if (n.length < 1 || n.length > 64) throw new S4UsageError("--device-name must be 1..64 characters");
  } else if (a.deviceName || a.tid) throw new S4UsageError("--device-name and --tid go with --device-token-env");
  const anything = a.devices || a.alerts || a.answers || a.location || a.tokenEnv;
  if (!anything) throw new S4UsageError("name at least one of --devices, --alerts, --answers, --location, --device-token-env");

  // Read and check every file before the transaction: a bad file changes nothing.
  const devicesDoc = a.devices ? readJson(a.devices, "devices") : undefined;
  if (devicesDoc !== undefined && !isObj(devicesDoc)) throw new S4UsageError("devices: the file must be a JSON object keyed by token");
  const alertsFile = a.alerts ? readLines(a.alerts, "alerts", false) : undefined;
  const answersFile = a.answers ? readLines(a.answers, "answers", true) : undefined;
  const locationDoc = a.location ? readJson(a.location, "location") : undefined;
  if (locationDoc !== undefined && !isObj(locationDoc)) throw new S4UsageError("location: the file must be a JSON object");
  let tokenValue: string | undefined;
  if (a.tokenEnv !== undefined) {
    tokenValue = env[a.tokenEnv];
    // The text names the variable, never the value.
    if (!tokenValue) throw new S4UsageError(`${a.tokenEnv} is empty`);
    if (tokenValue.length < 16) throw new S4UsageError(`${a.tokenEnv} is shorter than 16 characters`);
  }

  const db = store.db;
  const now = nowIso();
  const report: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    if (devicesDoc !== undefined) {
      let added = 0, known = 0, devicesAdded = 0;
      const bad: string[] = [];
      let i = 0;
      for (const [key, v] of Object.entries(devicesDoc as Obj)) {
        i++;
        const ok = /^[0-9a-f]{64}$/i.test(key) && isObj(v) && (v.token === undefined || v.token === key) &&
          (v.environment === "production" || v.environment === "development" || v.environment === "sandbox") &&
          typeof v.bundle === "string" && v.bundle.length >= 1 && v.bundle.length <= 200 &&
          typeof v.device === "string" && /^[A-Za-z0-9]{1,8}$/.test(v.device) &&
          (v.platform === undefined || typeof v.platform === "string") &&
          isIso(v.registered_at) && (v.last_seen === undefined || isIso(v.last_seen)) && (v.active === undefined || typeof v.active === "boolean");
        if (!ok) {
          bad.push(`#${i}`);
          continue;
        }
        const r = v as Obj;
        if (db.prepare("SELECT 1 FROM push_devices WHERE token = ?").get(key)) {
          known++;
          continue;
        }
        const name = `legacy push ${r.device as string}`;
        let dev = db.prepare("SELECT id FROM devices WHERE name = ? AND tid IS NULL AND state = 'active'").get(name) as { id: string } | undefined;
        if (!dev) {
          dev = { id: newId("dev") };
          db.prepare("INSERT INTO devices (id, name, tid, state, created_at, scopes) VALUES (?, ?, NULL, 'active', ?, ?)").run(dev.id, name, now, LEGACY_SCOPES);
          devicesAdded++;
        }
        const active = r.active !== false;
        db.prepare(
          "INSERT INTO push_devices (token, device_id, environment, bundle, device, platform, registered_at, last_seen, active, inactive_reason, inactive_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(key, dev.id, r.environment as string, r.bundle as string, r.device as string, (r.platform as string | undefined) ?? null,
          r.registered_at as string, (r.last_seen as string | undefined) ?? (r.registered_at as string), active ? 1 : 0,
          active ? null : "legacy inactive", active ? null : now);
        added++;
      }
      report.push(`devices: ${added} push token(s) imported on ${devicesAdded} new device row(s), ${known} already there, ${bad.length} bad${bad.length ? ` (entries ${bad.slice(0, 20).join(",")})` : ""}`);
    }

    if (alertsFile !== undefined) {
      let added = 0, known = 0;
      const bad = [...alertsFile.bad];
      for (const { n, v } of alertsFile.rows) {
        const choices = isObj(v) ? v.choices : undefined;
        const ok = isObj(v) && typeof v.id === "string" && LEGACY_ID.test(v.id) &&
          (v.title === undefined || v.title === null || (typeof v.title === "string" && v.title.length <= 200)) &&
          (v.body === undefined || v.body === null || (typeof v.body === "string" && v.body.length <= 2000)) &&
          ((typeof v.title === "string" && v.title !== "") || (typeof v.body === "string" && v.body !== "")) &&
          (v.level === undefined || LEVELS.includes(v.level as string)) &&
          (choices === null || choices === undefined || (Array.isArray(choices) && choices.length <= 10 && choices.every((c) => typeof c === "string" && c.trim().length >= 1 && c.trim().length <= 40))) &&
          isIso(v.sent_at) &&
          (v.delivered === undefined || Number.isInteger(v.delivered)) && (v.failed === undefined || Number.isInteger(v.failed));
        if (!ok) {
          bad.push(n);
          continue;
        }
        const r = v as Obj;
        if (db.prepare("SELECT 1 FROM alerts WHERE id = ?").get(r.id as string)) {
          known++;
          continue;
        }
        const list = Array.isArray(choices) && choices.length > 0 ? (choices as string[]).map((c) => c.trim()) : null;
        const delivered = (r.delivered as number | undefined) ?? 0;
        db.prepare(
          "INSERT INTO alerts (id, kind, title, body, choices_json, level, requested_by, sent_at, expires_at, push_result, delivered, failed) VALUES (?, ?, ?, ?, ?, ?, 'legacy', ?, NULL, ?, ?, ?)",
        ).run(r.id as string, list ? "question" : "notify", (r.title as string | null) ?? "", (r.body as string | null) ?? "", list ? JSON.stringify(list) : null,
          (r.level as string | undefined) ?? "active", r.sent_at as string, delivered > 0 ? "sent" : "failed", delivered, (r.failed as number | undefined) ?? 0);
        added++;
      }
      report.push(`alerts: ${added} imported, ${known} already there, ${bad.length} bad${lines(bad.sort((x, y) => x - y))}`);
    }

    if (answersFile !== undefined) {
      let added = 0, dup = 0, unmatched = 0;
      const bad = [...answersFile.bad];
      for (const { n, v } of answersFile.rows) {
        const ok = isObj(v) && typeof v.id === "string" && v.id.length <= 64 && typeof v.choice === "string" &&
          v.choice.trim().length >= 1 && v.choice.trim().length <= 40 && isIso(v.at) && (v.received_at === undefined || isIso(v.received_at));
        if (!ok) {
          bad.push(n);
          continue;
        }
        const r = v as Obj;
        const known = db.prepare("SELECT 1 FROM alerts WHERE id = ?").get(r.id as string);
        if (!known) unmatched++;
        const at = Math.floor(Date.parse(r.at as string) / 1000);
        const ins = db.prepare(
          "INSERT INTO answers (alert_id, choice, at, received_at, via, late, device_id) VALUES (?, ?, ?, ?, 'legacy', 0, NULL) ON CONFLICT (alert_id, choice, at) DO NOTHING",
        );
        // An unmatched answer has alert_id NULL; UNIQUE does not dedupe NULLs, so check it by hand (as 3.6 does).
        if (!known && db.prepare("SELECT 1 FROM answers WHERE alert_id IS NULL AND choice = ? AND at = ?").get((r.choice as string).trim(), at)) {
          dup++;
          continue;
        }
        const res = ins.run(known ? (r.id as string) : null, (r.choice as string).trim(), at, (r.received_at as string | undefined) ?? (r.at as string));
        if (Number(res.changes) > 0) added++;
        else dup++;
      }
      report.push(`answers: ${added} imported, ${dup} already there, ${unmatched} without a known alert, ${bad.length} bad${lines(bad.sort((x, y) => x - y))}`);
    }

    if (locationDoc !== undefined) {
      const o = locationDoc as Obj;
      const lat = o.home_lat;
      const lon = o.home_lon;
      const meta = db.prepare("SELECT home_lat, home_lon FROM meta WHERE id = 1").get() as { home_lat: number | null; home_lon: number | null };
      if (lat === null || lat === undefined || lon === null || lon === undefined) report.push("location: no learned home point in the file; nothing imported");
      else if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
        report.push("location: home_lat/home_lon are not valid coordinates; nothing imported");
      else if (meta.home_lat === null || meta.home_lon === null) {
        db.prepare("UPDATE meta SET home_lat = ?, home_lon = ? WHERE id = 1").run(lat, lon);
        report.push("location: home point imported");
      } else if (meta.home_lat === lat && meta.home_lon === lon) report.push("location: home point already there");
      else report.push("location: the server already has a different home point; kept it (nothing imported)");
    }

    if (tokenValue !== undefined) {
      const h = hashToken(tokenValue);
      const name = (a.deviceName as string).trim();
      const tid = a.tid as string;
      if (db.prepare("SELECT 1 FROM tokens WHERE sha256 = ?").get(h)) report.push(`device token: already there (device ${name})`);
      else {
        const clash = db.prepare("SELECT 1 FROM devices WHERE tid = ? AND state != 'revoked'").get(tid);
        if (clash) throw new S4UsageError(`another device uses tid ${tid}; pass a free --tid`);
        const id = newId("dev");
        db.prepare("INSERT INTO devices (id, name, tid, state, created_at, scopes) VALUES (?, ?, ?, 'active', ?, ?)").run(id, name, tid, now, LEGACY_SCOPES);
        db.prepare("INSERT INTO tokens (kind, name, sha256, scopes, device_id, created_at) VALUES ('device', ?, ?, NULL, ?, ?)").run(name, h, id, now);
        report.push(`device token: imported as device ${id} (${name}, tid ${tid}); only its hash is stored`);
      }
    }

    if (a.dryRun) db.exec("ROLLBACK");
    else db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
  for (const l of report) out(a.dryRun ? `dry run: ${l}` : l);
  if (a.dryRun) out("dry run: nothing was written");
  return 0;
}

import type { DatabaseSync } from "node:sqlite";
import { appendAudit, syncAuditFile, type AuditInput } from "./audit.ts";
import { Changes } from "./events.ts";
import { DEVICE_SCOPES, EARSHOT_DEVICE_SCOPES, hashToken, SCOPES, newToken, parseDeviceScopes, sameHash, UPLINK_DEVICE_SCOPES, type DeviceScope, type Scope } from "./tokens.ts";
import { newId, nowIso } from "./util.ts";

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// `uplink` is the requested_by of server-made co-sign approvals (5.6), so no agent may use it.
const RESERVED_AGENT_NAMES = new Set(["uplink"]);

export type AgentRow = {
  name: string;
  monitored: number;
  offline_after_min: number;
  state: string;
  last_heartbeat_at: string | null;
  last_activity_at: string | null;
};

export type AgentView = AgentRow & { scopes: Scope[] | null; token_created_at: string | null };

export type DeviceRow = {
  id: string;
  name: string;
  tid: string | null;
  state: "active" | "pending_cosign" | "revoked";
  created_at: string;
  last_seen_at: string | null;
  std_pub: string | null;
  bio_pub: string | null;
  bio_cooldown_until: string | null;
  cosign_approval_id: string | null;
  /** 3.12: 1 = the device may read the context pack and gets its push. */
  pack_access?: number;
  /** Device scopes: `upload` (R5), `diagnostics` (POST /diagnostics). */
  scopes?: DeviceScope[];
};

export class StoreError extends Error {}

/**
 * The device.paired security alert. A pairing that turns pack access ON (an Earshot code) says so, and only then
 *: the pack holds family places.
 */
export function pairedText(name: string, packAccess: boolean): string {
  return packAccess ? `New device paired with context pack access: ${name}` : `New device paired: ${name}`;
}

/** The in-app text of a security alert: the event kind and the device or agent name only. */
export type SecurityNotice = { event: string; text: string };

export class Store {
  readonly db: DatabaseSync;
  /** Change signals for waiting agent calls (answers). */
  readonly changes = new Changes();
  /** The data folder of the audit file copy. Set by attachAudit (the server and the CLI); null in bare tests. */
  private auditDataDir: string | null = null;
  /** Security alerts stored in the open transaction; handed to `alertSink` (or kept for drainAlerts) after commit. */
  private txAlerts: string[] = [];
  private heldAlerts: string[] = [];
  /** The server sets this to push each security alert after its commit. The CLI drains them instead. */
  alertSink: ((alertIds: string[]) => void) | null = null;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Write the audit file copy from now on, and append the seqs it does not have yet (5.12, at start). */
  attachAudit(dataDir: string): void {
    this.auditDataDir = dataDir;
    syncAuditFile(this.db, dataDir);
  }

  /** Security alerts committed while no sink was set (the CLI pushes them before it exits). */
  drainAlerts(): string[] {
    const out = this.heldAlerts;
    this.heldAlerts = [];
    return out;
  }

  /**
   * One audit event, and for device.*, recover and agent.token a `security` alert to every device (5.12). Call
   * inside `transaction`. The alert is pushed after the commit, budget-exempt (S4).
   */
  audit(input: AuditInput, notice?: SecurityNotice, nowMs = Date.now()): void {
    appendAudit(this.db, input, nowMs);
    if (notice) {
      const id = newId("al");
      this.db
        .prepare(
          "INSERT INTO alerts (id, kind, title, body, choices_json, level, requested_by, sent_at, expires_at) VALUES (?, 'security', 'Security notice', ?, NULL, 'active', 'uplink', ?, NULL)",
        )
        .run(id, notice.text, new Date(nowMs).toISOString());
      this.txAlerts.push(id);
    }
  }

  // ---------- agents ----------

  getAgent(name: string): AgentRow | undefined {
    return this.db
      .prepare("SELECT name, monitored, offline_after_min, state, last_heartbeat_at, last_activity_at FROM agents WHERE name = ?")
      .get(name) as AgentRow | undefined;
  }

  private activeAgentToken(name: string): { scopes: string; created_at: string } | undefined {
    return this.db
      .prepare("SELECT scopes, created_at FROM tokens WHERE kind = 'agent' AND name = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1")
      .get(name) as { scopes: string; created_at: string } | undefined;
  }

  listAgents(): AgentView[] {
    const rows = this.db
      .prepare("SELECT name, monitored, offline_after_min, state, last_heartbeat_at, last_activity_at FROM agents ORDER BY name")
      .all() as AgentRow[];
    return rows.map((r) => {
      const t = this.activeAgentToken(r.name);
      return { ...r, scopes: t ? (JSON.parse(t.scopes) as Scope[]) : null, token_created_at: t ? t.created_at : null };
    });
  }

  /** New agent and its token. Returns the plaintext token; it is not stored. */
  addAgent(name: string, scopes: Scope[], monitored: boolean, offlineAfterMin: number): string {
    if (!AGENT_NAME_RE.test(name)) throw new StoreError(`agent name must match ${AGENT_NAME_RE.source}`);
    if (RESERVED_AGENT_NAMES.has(name)) throw new StoreError(`agent name ${name} is reserved`);
    if (this.getAgent(name)) throw new StoreError(`agent ${name} exists (use agent rotate or agent set)`);
    const token = newToken("agent");
    this.tx(() => {
      this.db
        .prepare("INSERT INTO agents (name, monitored, offline_after_min) VALUES (?, ?, ?)")
        .run(name, monitored ? 1 : 0, offlineAfterMin);
      this.insertAgentToken(name, token, scopes);
      this.agentTokenEvent(name, "add", scopes, `Agent token added: ${name}`);
    });
    return token;
  }

  setAgent(name: string, changes: { scopes?: Scope[]; monitored?: boolean; offlineAfterMin?: number }): void {
    if (!this.getAgent(name)) throw new StoreError(`no agent ${name}`);
    if (!this.activeAgentToken(name)) throw new StoreError(`agent ${name} is revoked; nothing was changed`);
    this.tx(() => {
      if (changes.scopes) {
        const r = this.db
          .prepare("UPDATE tokens SET scopes = ? WHERE kind = 'agent' AND name = ? AND revoked_at IS NULL")
          .run(JSON.stringify(changes.scopes), name);
        if (Number(r.changes) === 0) throw new StoreError(`agent ${name} has no active token; nothing was changed`);
        this.agentTokenEvent(name, "scopes", changes.scopes, `Agent scopes changed: ${name}`);
      }
      if (changes.monitored !== undefined)
        this.db.prepare("UPDATE agents SET monitored = ? WHERE name = ?").run(changes.monitored ? 1 : 0, name);
      if (changes.offlineAfterMin !== undefined)
        this.db.prepare("UPDATE agents SET offline_after_min = ? WHERE name = ?").run(changes.offlineAfterMin, name);
    });
  }

  /** `agent scope <name> add|remove <scope>`: one scope on the active token, the others stay. */
  changeAgentScope(name: string, scope: Scope, add: boolean): { changed: boolean; scopes: Scope[] } {
    if (!this.getAgent(name)) throw new StoreError(`no agent ${name}`);
    const t = this.activeAgentToken(name);
    if (!t) throw new StoreError(`agent ${name} is revoked; nothing was changed`);
    const before = JSON.parse(t.scopes) as Scope[];
    if (before.includes(scope) === add) return { changed: false, scopes: before };
    const after = SCOPES.filter((s) => (s === scope ? add : before.includes(s)));
    this.setAgent(name, { scopes: after });
    return { changed: true, scopes: after };
  }

  /** True when at least one active agent token has the scope. */
  anyAgentHasScope(scope: Scope): boolean {
    return (this.db
      .prepare("SELECT 1 FROM tokens t, json_each(t.scopes) j WHERE t.kind = 'agent' AND t.revoked_at IS NULL AND j.value = ? LIMIT 1")
      .get(scope)) !== undefined;
  }

  /** Revoke every active token of the agent. Returns how many were revoked. */
  revokeAgent(name: string): number {
    if (!this.getAgent(name)) throw new StoreError(`no agent ${name}`);
    return this.transaction(() => {
      const n = this.revokeAgentTokens(name);
      if (n > 0) this.agentTokenEvent(name, "revoke", null, `Agent token revoked: ${name}`);
      return n;
    });
  }

  /** agent.token audit event (add, rotate, revoke, scopes change) and its security alert (5.12). */
  private agentTokenEvent(name: string, action: string, scopes: Scope[] | null, text: string): void {
    this.audit({ event: "agent.token", actor: "cli", data: { action, name, scopes } }, { event: "agent.token", text });
  }

  private revokeAgentTokens(name: string): number {
    const r = this.db
      .prepare("UPDATE tokens SET revoked_at = ? WHERE kind = 'agent' AND name = ? AND revoked_at IS NULL")
      .run(nowIso(), name);
    return Number(r.changes);
  }

  /**
   * New token for the agent. The old one stops at once. Scopes carry over.
   * A revoked agent cannot be rotated: that would bring it back (review Minor 2).
   */
  rotateAgent(name: string): string {
    if (!this.getAgent(name)) throw new StoreError(`no agent ${name}`);
    const current = this.activeAgentToken(name);
    if (!current) throw new StoreError(`agent ${name} is revoked; rotate needs an active token. Add a new agent instead.`);
    const scopes = JSON.parse(current.scopes) as Scope[];
    const token = newToken("agent");
    this.tx(() => {
      this.revokeAgentTokens(name); // the old token stops at once
      this.insertAgentToken(name, token, scopes);
      this.agentTokenEvent(name, "rotate", scopes, `Agent token rotated: ${name}`);
    });
    return token;
  }

  private insertAgentToken(name: string, token: string, scopes: Scope[]): void {
    this.db
      .prepare("INSERT INTO tokens (kind, name, sha256, scopes, created_at) VALUES ('agent', ?, ?, ?, ?)")
      .run(name, hashToken(token), JSON.stringify(scopes), nowIso());
  }

  /** Active agent token -> agent name and scopes. */
  findAgentToken(token: string): { name: string; scopes: Scope[] } | null {
    const h = hashToken(token);
    const row = this.db
      .prepare(
        "SELECT t.name, t.sha256, t.scopes FROM tokens t JOIN agents a ON a.name = t.name " +
          "WHERE t.kind = 'agent' AND t.sha256 = ? AND t.revoked_at IS NULL",
      )
      .get(h) as { name: string; sha256: string; scopes: string } | undefined;
    if (!row || !sameHash(row.sha256, h)) return null;
    return { name: row.name, scopes: JSON.parse(row.scopes) as Scope[] };
  }

  touchAgentActivity(name: string): void {
    this.db.prepare("UPDATE agents SET last_activity_at = ? WHERE name = ?").run(nowIso(), name);
  }

  // ---------- devices ----------

  /**
   * New device and its token. In S1 only tests and later PRs (pair, import-legacy) call this.
   * Returns the plaintext token; it is not stored.
   */
  addDevice(
    name: string, tid: string | null, state: "active" | "pending_cosign" = "active", pairedBy?: string, packAccess = false,
    // Device scopes: an Earshot device (pack access ON) gets diagnostics only; an Uplink phone gets upload too.
    scopes: DeviceScope[] = packAccess ? EARSHOT_DEVICE_SCOPES : UPLINK_DEVICE_SCOPES,
  ): { id: string; token: string } {
    const id = newId("dev");
    const token = newToken("device");
    const at = nowIso();
    this.tx(() => {
      this.db
        .prepare("INSERT INTO devices (id, name, tid, state, created_at, pack_access, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, name, tid, state, at, packAccess ? 1 : 0, JSON.stringify(scopes));
      this.db
        .prepare("INSERT INTO tokens (kind, name, sha256, scopes, device_id, created_at) VALUES ('device', ?, ?, NULL, ?, ?)")
        .run(name, hashToken(token), id, at);
      // A v1 pairing is a pairing too (5.1 mechanism 3): audit event and security alert, no keys.
      if (pairedBy) {
        this.audit(
          { event: "device.paired", actor: pairedBy, device_id: id, state_after: state, data: { kind: "v1", name, std_pub: null, bio_pub: null, key_fp: null, cosign_approval_id: null } },
          { event: "device.paired", text: pairedText(name, packAccess) },
        );
      }
    });
    return { id, token };
  }

  /** One active device by id, or by a name that only one active device has (`device pack`, `device scope`). */
  private pickDevice(nameOrId: string): { id: string; name: string; pack_access: number; scopes: string } {
    const rows = this.db
      .prepare("SELECT id, name, pack_access, scopes FROM devices WHERE state != 'revoked' AND (id = ? OR name = ?)")
      .all(nameOrId, nameOrId) as { id: string; name: string; pack_access: number; scopes: string }[];
    const byId = rows.filter((r) => r.id === nameOrId);
    const pick = byId.length === 1 ? byId : rows;
    if (pick.length === 0) throw new StoreError(`no active device ${nameOrId} (see: uplink device list)`);
    if (pick.length > 1) throw new StoreError(`${pick.length} devices have the name ${nameOrId}; use the device id`);
    return pick[0] as { id: string; name: string; pack_access: number; scopes: string };
  }

  /**
   * `device pack <name|id> on|off` (3.12): gives or removes access to the context pack. A change
   * writes a device.pack audit event, and so a security alert (every device.* event makes one, 5.12).
   */
  setPackAccess(nameOrId: string, on: boolean, actor = "cli"): { id: string; name: string; changed: boolean } {
    const d = this.pickDevice(nameOrId);
    if ((d.pack_access === 1) === on) return { id: d.id, name: d.name, changed: false };
    this.tx(() => {
      this.db.prepare("UPDATE devices SET pack_access = ? WHERE id = ?").run(on ? 1 : 0, d.id);
      this.audit(
        { event: "device.pack", actor, device_id: d.id, state_before: on ? "off" : "on", state_after: on ? "on" : "off", data: { name: d.name, pack_access: on } },
        { event: "device.pack", text: `Context pack access ${on ? "on" : "off"}: ${d.name}` },
      );
    });
    return { id: d.id, name: d.name, changed: true };
  }

  /**
   * `device scope <name|id> upload|diagnostics on|off`. A change writes a device.scope audit
   * event, and so a security alert (every device.* event makes one, 5.12).
   */
  setDeviceScope(nameOrId: string, scope: DeviceScope, on: boolean, actor = "cli"): { id: string; name: string; changed: boolean } {
    const d = this.pickDevice(nameOrId);
    const before = parseDeviceScopes(d.scopes);
    if (before.includes(scope) === on) return { id: d.id, name: d.name, changed: false };
    const after = on ? [...before, scope] : before.filter((s) => s !== scope);
    const ordered = DEVICE_SCOPES.filter((s) => after.includes(s));
    this.tx(() => {
      this.db.prepare("UPDATE devices SET scopes = ? WHERE id = ?").run(JSON.stringify(ordered), d.id);
      this.audit(
        {
          event: "device.scope", actor, device_id: d.id, state_before: before.join(",") || "none", state_after: ordered.join(",") || "none",
          data: { name: d.name, scope, on },
        },
        { event: "device.scope", text: `Device scope ${scope} ${on ? "on" : "off"}: ${d.name}` },
      );
    });
    return { id: d.id, name: d.name, changed: true };
  }

  listDevices(): DeviceRow[] {
    return (this.db
      .prepare("SELECT id, name, tid, state, created_at, last_seen_at, std_pub, bio_pub, bio_cooldown_until, cosign_approval_id, pack_access, scopes FROM devices ORDER BY created_at, id")
      .all() as (Omit<DeviceRow, "scopes"> & { scopes: string })[]).map((d) => ({ ...d, scopes: parseDeviceScopes(d.scopes) }));
  }

  countActiveDevices(): number {
    const r = this.db.prepare("SELECT count(*) AS n FROM devices WHERE state = 'active'").get() as { n: number };
    return r.n;
  }

  /**
   * Revoke (2.9, 5.6 lost phone): kills the device's tokens, its push tokens and both public keys, writes
   * device.revoked, and sends a security alert to the other devices.
   */
  revokeDevice(id: string, actor = "cli"): void {
    const d = this.db.prepare("SELECT id FROM devices WHERE id = ?").get(id);
    if (!d) throw new StoreError(`no device ${id}`);
    this.tx(() => this.revokeDeviceInTx(id, actor, "revoke"));
  }

  /** The revoke steps, inside the caller's transaction. Returns false when the device was already revoked. */
  revokeDeviceInTx(id: string, actor: string, reason: string, nowMs = Date.now()): boolean {
    const at = new Date(nowMs).toISOString();
    const d = this.db.prepare("SELECT name, state FROM devices WHERE id = ?").get(id) as { name: string; state: string } | undefined;
    if (!d) return false;
    this.db
      .prepare("UPDATE devices SET state = 'revoked', std_pub = NULL, bio_pub = NULL, pending_bio_pub = NULL, keys_at = NULL, bio_cooldown_until = NULL WHERE id = ?")
      .run(id);
    this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE kind = 'device' AND device_id = ? AND revoked_at IS NULL").run(at, id);
    this.db
      .prepare("UPDATE push_devices SET active = 0, inactive_reason = 'revoked', inactive_at = ? WHERE device_id = ? AND active = 1")
      .run(at, id);
    // A revoked device keeps no relay ticket (a ticket can wake the phone).
    this.db.prepare("UPDATE push_devices SET relay_ticket = NULL, relay_exp = NULL WHERE device_id = ? AND relay_ticket IS NOT NULL").run(id);
    if (d.state === "revoked") return false;
    this.audit(
      { event: "device.revoked", actor, device_id: id, state_before: d.state, state_after: "revoked", data: { name: d.name, reason } },
      { event: "device.revoked", text: `Device removed: ${d.name}` },
      nowMs,
    );
    return true;
  }

  /** Active device token -> device. A revoked device or token gives null. */
  findDeviceToken(token: string): DeviceRow | null {
    const h = hashToken(token);
    const row = this.db
      .prepare(
        "SELECT t.sha256, d.id, d.name, d.tid, d.state, d.created_at, d.last_seen_at, d.std_pub, d.bio_pub, d.bio_cooldown_until, d.cosign_approval_id, d.scopes " +
          "FROM tokens t JOIN devices d ON d.id = t.device_id " +
          "WHERE t.kind = 'device' AND t.sha256 = ? AND t.revoked_at IS NULL AND d.state != 'revoked'",
      )
      .get(h) as (Omit<DeviceRow, "scopes"> & { sha256: string; scopes: string }) | undefined;
    if (!row || !sameHash(row.sha256, h)) return null;
    const { sha256: _ignored, scopes, ...device } = row;
    return { ...device, scopes: parseDeviceScopes(scopes) };
  }

  touchDevice(id: string): void {
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(nowIso(), id);
  }

  // ---------- misc ----------

  dbOk(): boolean {
    try {
      const r = this.db.prepare("SELECT schema_version FROM meta WHERE id = 1").get();
      return r !== undefined;
    } catch {
      return false;
    }
  }

  private tx(fn: () => void): void {
    this.transaction(fn);
  }

  /**
   * One write transaction. After the commit: the audit file copy catches up (5.12: appended after commit), and the
   * security alerts of this transaction go to the sink. On a rollback both are dropped.
   */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    this.txAlerts = [];
    let out: T;
    try {
      out = fn();
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      this.txAlerts = [];
      throw err;
    }
    const alerts = this.txAlerts;
    this.txAlerts = [];
    this.afterCommit(alerts);
    return out;
  }

  /** Post-commit work for a transaction the caller ran itself (BEGIN ... COMMIT on `db`). */
  afterCommit(alerts: string[] = []): void {
    if (this.auditDataDir) {
      try {
        syncAuditFile(this.db, this.auditDataDir);
      } catch {
        // The table is the source of truth; the next commit or the next start appends what is missing.
      }
    }
    if (alerts.length === 0) return;
    if (this.alertSink) this.alertSink(alerts);
    else this.heldAlerts.push(...alerts);
  }
}

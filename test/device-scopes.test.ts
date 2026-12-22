import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { dbPath, migrate, openDb, readMigrations } from "../src/db.ts";
import { DIAGNOSTICS_MAX, isPlainText } from "../src/diagnostics.ts";
import { createPairCode, type PairKind } from "../src/pairing.ts";
import { pruneDiagnostics, runRetention } from "../src/retention.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { hashToken, newToken } from "../src/tokens.ts";
import { silentLogger } from "../src/util.ts";
import { call, cli, shapes, startApp, testEnv, type Running } from "./helpers.ts";
import { phone } from "./s6-helpers.ts";
import { setupS8, tool } from "./s8-helpers.ts";

// Device scopes: R5 POST /upload needs `upload`; POST /diagnostics needs `diagnostics`.
// Uplink phones get both. Earshot devices get `diagnostics` only. Every case runs in both URL shapes (3.3).

const enc = encodeURIComponent;
type Auth = Record<string, string>;

function earshotCode(app: Running, kind: PairKind = "first"): string {
  return app.store.transaction(() => createPairCode(app.store, { kind, name: "Test Agent", tid: null, app: "earshot" })).code;
}

/** A keyless Earshot device made through R13, as the app pairs. */
async function earshot(app: Running, base = app.url): Promise<{ id: string; auth: Auth; state: string }> {
  const r = await call(`${base}/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pair_code: earshotCode(app) }) });
  assert.equal(r.status, 200, r.text);
  const b = r.body as Record<string, string>;
  return { id: b.device_id as string, auth: { Authorization: `Bearer ${b.token}` }, state: b.state as string };
}

const upload = (url: string, auth: Auth, body: string | Buffer = "hello file") =>
  call(url, { method: "POST", headers: { ...auth, "X-Upload-Name": enc("note.txt") }, body });

const diag = (url: string, auth: Auth, body: string | Buffer = "earshot log line 1\n", type: string | null = "text/plain; charset=utf-8") =>
  call(url, { method: "POST", headers: { ...auth, ...(type === null ? {} : { "Content-Type": type }) }, body: typeof body === "string" ? Buffer.from(body) : body });

function uploadsCount(app: Running): number {
  return (app.store.db.prepare("SELECT count(*) AS n FROM uploads").get() as { n: number }).n;
}

function diagCount(app: Running): number {
  return (app.store.db.prepare("SELECT count(*) AS n FROM diagnostics").get() as { n: number }).n;
}

test("scope matrix: keyless Earshot is 403 on R5 and 200 on diagnostics; an Uplink phone is 200 on both (both shapes)", async (t) => {
  const app = await setupS8(t);
  const ear = await earshot(app);
  assert.equal(ear.state, "active");
  const up = await phone(app); // an Uplink pair code with keys, through R13
  const rows = app.store.db.prepare("SELECT id, scopes FROM devices ORDER BY created_at").all() as { id: string; scopes: string }[];
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.scopes)])), { [ear.id]: ["diagnostics"], [up.id]: ["upload", "diagnostics"] });
  for (const shape of await shapes(t, app)) {
    const before = uploadsCount(app);
    const e5 = await upload(shape.leaf("upload"), ear.auth);
    assert.deepEqual([e5.status, e5.body], [403, { error: "missing scope upload" }], shape.name);
    assert.equal(uploadsCount(app), before, "nothing stored for the Earshot device");
    const ed = await diag(shape.leaf("diagnostics"), ear.auth);
    assert.equal(ed.status, 200, `${shape.name} ${ed.text}`);
    assert.match((ed.body as { id: string }).id, /^dg_[0-9a-z]{20}$/);
    assert.deepEqual({ ...(ed.body as object), id: "x" }, { ok: true, id: "x", bytes: 19 });
    // Positive controls: the Uplink phone may do both.
    const u5 = await upload(shape.leaf("upload"), up.auth);
    assert.deepEqual([u5.status, u5.body], [200, { ok: true, name: "note.txt", bytes: 10 }], shape.name);
    assert.equal(uploadsCount(app), before + 1);
    const ud = await diag(shape.leaf("diagnostics"), up.auth);
    assert.equal(ud.status, 200, shape.name);
  }
  // No Earshot byte reached the uploads folder.
  const dir = join(app.config.env.dataDir, "uploads");
  const files = existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((f) => String(f).includes("earshot")) : [];
  assert.deepEqual(files, []);
});

test("scope matrix: a keyed Earshot device and a v1 Earshot device also have no upload scope; a v1 Uplink device has it", async (t) => {
  const app = await setupS8(t);
  const env = testEnv(app.config.env.dataDir);
  // The CLI path for both v1 links (no server needed: the CLI writes the store).
  const ev1 = cli(["pair", "--app", "earshot", "--name", "Agent", "--v1", "--print-link-only"], { ...env, UPLINK_DATA_DIR: app.config.env.dataDir, UPLINK_CONFIG_FILE: env.UPLINK_CONFIG_FILE });
  assert.equal(ev1.code, 0, ev1.stderr);
  const rows = () => app.store.db.prepare("SELECT name, scopes, pack_access FROM devices ORDER BY created_at").all() as { name: string; scopes: string; pack_access: number }[];
  assert.deepEqual(rows().map((r) => [r.name, JSON.parse(r.scopes)]), [["Agent", ["diagnostics"]]]);
  // A keyed Earshot pairing (both keys) is still Earshot: no upload.
  const { newKey } = await import("./s6-helpers.ts");
  const k1 = newKey();
  const k2 = newKey();
  const r = await call(`${app.url}/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pair_code: earshotCode(app), std_pub: k1.pub, bio_pub: k2.pub }) });
  assert.equal(r.status, 200, r.text);
  const b = r.body as Record<string, string>;
  assert.deepEqual(JSON.parse((app.store.db.prepare("SELECT scopes FROM devices WHERE id = ?").get(b.device_id as string) as { scopes: string }).scopes), ["diagnostics"]);
  const up = await upload(app.url + "/upload", { Authorization: `Bearer ${b.token}` });
  assert.deepEqual([up.status, up.body], [403, { error: "missing scope upload" }]);
  // The default app (Uplink) v1 pairing: upload and diagnostics.
  const uv1 = app.store.addDevice("Old iPhone", "ip", "active", "cli");
  assert.deepEqual(JSON.parse((app.store.db.prepare("SELECT scopes FROM devices WHERE id = ?").get(uv1.id) as { scopes: string }).scopes), ["upload", "diagnostics"]);
  const ok = await upload(app.url + "/upload", { Authorization: `Bearer ${uv1.token}` });
  assert.equal(ok.status, 200, ok.text);
  // The CLI v1 Uplink pairing and import-legacy (the user's phone) make Uplink devices: upload and diagnostics.
  const cfg = { ...env, UPLINK_DATA_DIR: app.config.env.dataDir };
  assert.equal(cli(["pair", "--name", "CLI iPhone", "--tid", "ci", "--print-link-only"], cfg).code, 0);
  const legacy = newToken("device");
  const imp = cli(["import-legacy", "--device-token-env", "UPLINK_LEGACY_TOKEN", "--device-name", "Legacy iPhone", "--tid", "lg"], { ...cfg, UPLINK_LEGACY_TOKEN: legacy });
  assert.equal(imp.code, 0, imp.stderr);
  const byName = Object.fromEntries(rows().map((r) => [r.name, JSON.parse(r.scopes)]));
  assert.deepEqual(byName["CLI iPhone"], ["upload", "diagnostics"]);
  assert.deepEqual(byName["Legacy iPhone"], ["upload", "diagnostics"]);
  assert.equal((await upload(app.url + "/upload", { Authorization: `Bearer ${legacy}` })).status, 200);
});

test("a device without a scope is 403 on that route only (both shapes); positive controls", async (t) => {
  const app = await setupS8(t);
  const none = app.store.addDevice("No scopes", null, "active", undefined, false, []);
  const both = app.store.addDevice("Both", null);
  const noDiag = app.store.addDevice("Files only", null, "active", undefined, false, ["upload"]);
  const a = (x: { token: string }) => ({ Authorization: `Bearer ${x.token}` });
  for (const shape of await shapes(t, app)) {
    const n5 = await upload(shape.leaf("upload"), a(none));
    assert.deepEqual([n5.status, n5.body], [403, { error: "missing scope upload" }], shape.name);
    const nd = await diag(shape.leaf("diagnostics"), a(none));
    assert.deepEqual([nd.status, nd.body], [403, { error: "missing scope diagnostics" }], shape.name);
    const fd = await diag(shape.leaf("diagnostics"), a(noDiag));
    assert.deepEqual([fd.status, fd.body], [403, { error: "missing scope diagnostics" }], shape.name);
    assert.equal((await upload(shape.leaf("upload"), a(noDiag))).status, 200, shape.name);
    assert.equal((await upload(shape.leaf("upload"), a(both))).status, 200, shape.name);
    assert.equal((await diag(shape.leaf("diagnostics"), a(both))).status, 200, shape.name);
  }
  assert.equal(diagCount(app), 2);
  // Turn one scope off with the store call the CLI uses: that route only.
  app.store.setDeviceScope(both.id, "diagnostics", false);
  assert.equal((await diag(app.url + "/diagnostics", a(both))).status, 403);
  assert.equal((await upload(app.url + "/upload", a(both))).status, 200);
});

/** Headers only: Content-Length promises a body that is never sent. The status, or -1 when no answer comes. */
function headersOnly(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { ...headers, "Content-Length": "100000" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.flushHeaders();
    setTimeout(() => (req.destroy(), resolve(-1)), 3000);
  });
}

test("diagnostics: the scope, the type and the daily cap are checked before the body is read", async (t) => {
  const app = await setupS8(t, { yaml: "version: 1\ndiagnostics:\n  per_device_daily: 1\n" });
  const ear = await earshot(app);
  const files = app.store.addDevice("Files only", null, "active", undefined, false, ["upload"]);
  const url = app.url + "/diagnostics";
  assert.equal(await headersOnly(url, { Authorization: `Bearer ${files.token}`, "Content-Type": "text/plain" }), 403);
  assert.equal(await headersOnly(url, { ...ear.auth, "Content-Type": "application/octet-stream" }), 415);
  // Positive control: a good request waits for its body.
  assert.equal(await headersOnly(url, { ...ear.auth, "Content-Type": "text/plain" }), -1);
  assert.equal((await diag(url, ear.auth)).status, 200);
  assert.equal(await headersOnly(url, { ...ear.auth, "Content-Type": "text/plain" }), 429);
});

// Root shape only: the test proxy (helpers.ts) sends nothing upstream until the first body byte, so through it no
// request with an unsent body reaches the server at all. The 403 itself is checked in both shapes above.
test("R5: the scope is checked before the body is read (403 with the body never sent)", async (t) => {
  const app = await setupS8(t);
  const ear = await earshot(app);
  const up = app.store.addDevice("Uplink", null);
  for (const shape of (await shapes(t, app)).filter((s) => s.name === "root")) {
    // Headers only: Content-Length promises 5 MB, and no byte of it is ever sent.
    const ask = (auth: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(shape.leaf("upload"), { method: "POST", headers: { Authorization: auth, "X-Upload-Name": "a.bin", "Content-Length": "5000000" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.flushHeaders();
        setTimeout(() => (req.destroy(), resolve(-1)), 3000);
      });
    assert.equal(await ask(ear.auth.Authorization as string), 403, shape.name);
    // Positive control: the Uplink phone gets no answer yet, because the server waits for its body.
    assert.equal(await ask(`Bearer ${up.token}`), -1, shape.name);
  }
});

test("diagnostics: 256 KiB is accepted; one byte more is 413, then close (both shapes)", async (t) => {
  const app = await setupS8(t);
  const ear = await earshot(app);
  assert.equal(DIAGNOSTICS_MAX, 262_144);
  for (const shape of await shapes(t, app)) {
    const ok = await diag(shape.leaf("diagnostics"), ear.auth, Buffer.alloc(DIAGNOSTICS_MAX, "a"));
    assert.equal(ok.status, 200, shape.name);
    assert.equal((ok.body as { bytes: number }).bytes, DIAGNOSTICS_MAX);
    const n = diagCount(app);
    const big = await diag(shape.leaf("diagnostics"), ear.auth, Buffer.alloc(DIAGNOSTICS_MAX + 1, "a"));
    assert.deepEqual([big.status, big.body], [413, { error: "log too large (max 256 KiB)" }], shape.name);
    assert.equal(diagCount(app), n);
  }
});

test("diagnostics: 413 also without a Content-Length (chunked)", async (t) => {
  const app = await setupS8(t);
  const ear = await earshot(app);
  const send = (bytes: number) =>
    new Promise<number>((resolve, reject) => {
      const req = request(app.url + "/diagnostics", { method: "POST", headers: { ...ear.auth, "Content-Type": "text/plain", "Transfer-Encoding": "chunked" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", () => resolve(-2));
      let left = bytes;
      while (left > 0) {
        const n = Math.min(left, 65_536);
        req.write(Buffer.alloc(n, "b"));
        left -= n;
      }
      req.end();
      void reject;
    });
  assert.equal(await send(DIAGNOSTICS_MAX), 200);
  assert.equal(await send(DIAGNOSTICS_MAX + 1), 413);
  assert.equal(diagCount(app), 1);
});

test("diagnostics: any type but text/plain is 415, and so is a binary body; text/plain (utf-8) is 200 (both shapes)", async (t) => {
  const app = await setupS8(t);
  const ear = await earshot(app);
  for (const shape of await shapes(t, app)) {
    const url = shape.leaf("diagnostics");
    for (const type of [null, "application/octet-stream", "image/png", "application/json", "text/html", "text/plain; charset=utf-16", "multipart/form-data; boundary=x"]) {
      const r = await diag(url, ear.auth, "log", type);
      assert.deepEqual([r.status, r.body], [415, { error: "text/plain only" }], `${shape.name} ${type}`);
    }
    // Text/plain that is not text: invalid UTF-8, or a NUL byte.
    for (const body of [Buffer.from([0xff, 0xfe, 0x00, 0x41]), Buffer.from("abc\u0000def"), Buffer.from([0x61, 0xc3, 0x28, 0x62])]) {
      const r = await diag(url, ear.auth, body, "text/plain");
      assert.deepEqual([r.status, r.body], [415, { error: "text/plain only" }], shape.name);
    }
    // Positive controls.
    for (const type of ["text/plain", "TEXT/PLAIN; charset=UTF-8", "text/plain;charset=us-ascii"]) {
      const r = await diag(url, ear.auth, "Grüße from the log ✓", type);
      assert.equal(r.status, 200, `${shape.name} ${type}`);
    }
    const empty = await diag(url, ear.auth, "");
    assert.deepEqual([empty.status, empty.body], [400, { error: "empty log" }]);
  }
  assert.equal(diagCount(app), 6);
  assert.equal(isPlainText("text/plain"), true);
  assert.equal(isPlainText("text/plainx"), false);
});

test("diagnostics: the daily cap per device is 429 with Retry-After; another device is not affected (both shapes)", async (t) => {
  const app = await setupS8(t, { yaml: "version: 1\ndiagnostics:\n  per_device_daily: 3\n" });
  assert.equal(app.config.file.diagnostics.per_device_daily, 3);
  const a = await earshot(app);
  const b = app.store.addDevice("Uplink", null);
  const [root, prod] = await shapes(t, app);
  for (const url of [root!.leaf("diagnostics"), prod!.leaf("diagnostics"), root!.leaf("diagnostics")]) assert.equal((await diag(url, a.auth)).status, 200);
  for (const shape of [root!, prod!]) {
    const r = await diag(shape.leaf("diagnostics"), a.auth);
    assert.deepEqual([r.status, r.body], [429, { error: "too many diagnostics logs today" }], `${shape.name}: ${r.text}`);
    const after = Number(r.headers.get("retry-after"));
    assert.ok(after >= 1 && after <= 86_400, String(after));
  }
  assert.equal(diagCount(app), 3);
  // Positive control: device B still has its own places.
  assert.equal((await diag(prod!.leaf("diagnostics"), { Authorization: `Bearer ${b.token}` })).status, 200);
  // Logs from yesterday do not count.
  app.store.db.prepare("UPDATE diagnostics SET received_at = '2000-01-01T00:00:00.000Z' WHERE device_id = ?").run(a.id);
  assert.equal((await diag(root!.leaf("diagnostics"), a.auth)).status, 200);
});

test("diagnostics: the default cap is 20 a day, and parallel requests cannot pass it", async (t) => {
  const app = await setupS8(t);
  assert.equal(app.config.file.diagnostics.per_device_daily, 20);
  assert.equal(app.config.file.diagnostics.keep_days, 30);
  const a = await earshot(app);
  const results = await Promise.all(Array.from({ length: 26 }, () => diag(app.url + "/diagnostics", a.auth)));
  assert.equal(results.filter((r) => r.status === 200).length, 20);
  assert.equal(results.filter((r) => r.status === 429).length, 6);
  assert.equal(diagCount(app), 20);
});

test("diagnostics: the cap is checked again in the write transaction (a log that lands while a body is in flight)", async (t) => {
  const app = await setupS8(t, { yaml: "version: 1\ndiagnostics:\n  per_device_daily: 2\n" });
  const a = await earshot(app);
  const body = Buffer.from("in flight\n");
  // Headers first (the check before the body passes), then another log is stored, then the body goes.
  const inFlight = async (sneak: boolean) => {
    const req = request(app.url + "/diagnostics", { method: "POST", headers: { ...a.auth, "Content-Type": "text/plain", "Content-Length": String(body.length) } });
    const status = new Promise<number>((resolve) => {
      req.on("response", (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on("error", () => resolve(-2));
    });
    req.flushHeaders();
    await new Promise((r) => setTimeout(r, 500));
    if (sneak) assert.equal((await diag(app.url + "/diagnostics", a.auth)).status, 200, "the other log");
    req.end(body);
    return status;
  };
  assert.equal((await diag(app.url + "/diagnostics", a.auth)).status, 200, "one place left");
  assert.equal(await inFlight(true), 429, "the last place was taken while the body was in flight");
  assert.equal(diagCount(app), 2);
  // Positive control on a fresh day for this device: the same flow without the other log is 200.
  app.store.db.prepare("UPDATE diagnostics SET received_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal(await inFlight(false), 200);
});

test("a revoked device is 401 on R5 and on diagnostics; before the revoke both were 200 (both shapes)", async (t) => {
  const app = await setupS8(t);
  const up = app.store.addDevice("Uplink", null);
  const auth = { Authorization: `Bearer ${up.token}` };
  for (const shape of await shapes(t, app)) {
    assert.equal((await upload(shape.leaf("upload"), auth)).status, 200, shape.name);
    assert.equal((await diag(shape.leaf("diagnostics"), auth)).status, 200, shape.name);
  }
  app.store.revokeDevice(up.id);
  for (const shape of await shapes(t, app)) {
    const r5 = await upload(shape.leaf("upload"), auth);
    assert.deepEqual([r5.status, r5.body], [401, { error: "unauthorized" }], shape.name);
    const d = await diag(shape.leaf("diagnostics"), auth);
    assert.deepEqual([d.status, d.body], [401, { error: "unauthorized" }], shape.name);
  }
});

test("a pending keyless Earshot device is refused on diagnostics (only GET /approvals while it waits)", async (t) => {
  const app = await setupS8(t);
  await phone(app); // a keyed device: the next Earshot device waits for a co-sign
  const r = await call(`${app.url}/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pair_code: earshotCode(app, "add") }) });
  const b = r.body as Record<string, string>;
  assert.equal(b.state, "pending_cosign");
  const d = await diag(app.url + "/diagnostics", { Authorization: `Bearer ${b.token}` });
  assert.deepEqual([d.status, d.body], [403, { error: "device waits for approval on your other device" }]);
  assert.equal(diagCount(app), 0);
});

test("the diagnostics body never reaches a log line, a webhook or the uploads; the agent sees a diagnostics item", async (t) => {
  const env = { UPLINK_WEBHOOK_SECRET_ALL: "a".repeat(43), UPLINK_WEBHOOK_SECRET_UP: "u".repeat(43) };
  const yaml =
    "version: 1\nwebhooks:\n" +
    "  - {name: all, url: 'https://hooks.example.com/all', events: ['*'], scopes: [location, health, inbox]}\n" +
    "  - {name: up, url: 'https://hooks.example.com/up', events: [upload.received]}\n";
  const app = await setupS8(t, { yaml, extraEnv: env });
  const ear = await earshot(app);
  const marker = `SECRET-LOG-${randomBytes(8).toString("hex")}`;
  const r = await diag(app.url + "/diagnostics", ear.auth, `line 1\n${marker}\nline 3\n`);
  assert.equal(r.status, 200, r.text);
  const id = (r.body as { id: string }).id;
  // Logs: the id and the size, never the text.
  assert.ok(app.logs.some((l) => l.startsWith("[diagnostics] received") && l.includes(id)), app.logs.join("\n"));
  assert.ok(!app.logs.some((l) => l.includes(marker) || l.includes("line 3")), "no log line holds the body");
  // Webhooks: diagnostics.received with ids only, and only to the hook that wants every event. No upload.received.
  const rows = app.store.db.prepare("SELECT target, type, body_json FROM outbox WHERE kind = 'webhook'").all() as { target: string; type: string; body_json: string }[];
  assert.deepEqual(rows.map((x) => [x.target, x.type]), [["all", "diagnostics.received"]]);
  const data = JSON.parse(rows[0]!.body_json).data;
  assert.deepEqual(Object.keys(data).sort(), ["bytes", "device_id", "id", "received_at"]);
  assert.deepEqual({ id: data.id, device_id: data.device_id }, { id, device_id: ear.id });
  for (const x of rows) assert.ok(!x.body_json.includes(marker));
  // Not a file share: no uploads row, no file.
  assert.equal(uploadsCount(app), 0);
  assert.ok(!existsSync(join(app.config.env.dataDir, "uploads")) || readdirSync(join(app.config.env.dataDir, "uploads"), { recursive: true }).length === 0);
  // The agent: a diagnostics item from the named device, with the text only through get_diagnostics.
  const h = app.agent(["diagnostics"]);
  const list = await tool(app.url, h, "GET", "diagnostics");
  assert.equal(list.status, 200, list.text);
  const items = (list.body as { diagnostics: Record<string, unknown>[] }).diagnostics;
  assert.equal(items.length, 1);
  assert.equal(items[0]!.summary, "diagnostics log received from Test Agent");
  assert.equal(items[0]!.kind, "diagnostics");
  assert.ok(!list.text.includes(marker), "the list has no text");
  const one = await tool(app.url, h, "GET", `diagnostics/${id}`);
  assert.equal((one.body as { text: string }).text, `line 1\n${marker}\nline 3\n`);
  // list_uploads does not show it.
  const ups = await tool(app.url, app.agent(["uploads"]), "GET", "uploads");
  assert.deepEqual((ups.body as { uploads: unknown[] }).uploads, []);
  // Ack: it leaves the default list.
  const ack = await tool(app.url, h, "POST", `diagnostics/${id}/ack`);
  assert.equal(ack.status, 200, ack.text);
  assert.deepEqual((await tool(app.url, h, "GET", "diagnostics")).body, { diagnostics: [] });
  assert.equal(((await tool(app.url, h, "GET", "diagnostics?unacked_only=false")).body as { diagnostics: unknown[] }).diagnostics.length, 1);
  // The log text is never logged by the agent routes either.
  assert.ok(!app.logs.some((l) => l.includes(marker)));
});

test("agent tools: the diagnostics scope is needed; get_diagnostics pages; an unknown id is not_found", async (t) => {
  const app = await setupS8(t);
  const ear = await earshot(app);
  const text = "é".repeat(40_000); // 80,000 bytes: two pages, cut on a character boundary
  const r = await diag(app.url + "/diagnostics", ear.auth, text);
  const id = (r.body as { id: string }).id;
  const no = app.agent(["uploads", "inbox", "pack"]);
  for (const p of ["diagnostics", `diagnostics/${id}`]) {
    const x = await tool(app.url, no, "GET", p);
    assert.deepEqual([x.status, x.body], [403, { error: "missing scope diagnostics" }], p);
  }
  const h = app.agent(["diagnostics"]);
  const p1 = (await tool(app.url, h, "GET", `diagnostics/${id}?length=59999`)).body as { text: string; length: number; truncated: boolean; next_offset: number };
  assert.equal(p1.length, 59_998);
  assert.equal(p1.truncated, true);
  const p2 = (await tool(app.url, h, "GET", `diagnostics/${id}?offset=${p1.next_offset}`)).body as { text: string; truncated: boolean };
  assert.equal(p1.text + p2.text, text);
  assert.equal(p2.truncated, false);
  const missing = await tool(app.url, h, "GET", "diagnostics/dg_00000000000000000000");
  assert.equal(missing.status, 404, missing.text);
});

test("retention: diagnostics go after diagnostics.keep_days (30), on their own rule, acked or not", async (t) => {
  const app = await setupS8(t, { yaml: "version: 1\nretention:\n  uploads_days: 1\n" });
  const ear = await earshot(app);
  for (let i = 0; i < 3; i++) await diag(app.url + "/diagnostics", ear.auth);
  const now = Date.now();
  const ids = (app.store.db.prepare("SELECT id FROM diagnostics ORDER BY id").all() as { id: string }[]).map((x) => x.id);
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
  app.store.db.prepare("UPDATE diagnostics SET received_at = ?, acked_at = ? WHERE id = ?").run(at(31), at(30), ids[0]!);
  app.store.db.prepare("UPDATE diagnostics SET received_at = ? WHERE id = ?").run(at(29), ids[1]!);
  const out = runRetention(app.store.db, app.config, silentLogger, now);
  assert.equal(out.diagnostics, 1);
  assert.deepEqual((app.store.db.prepare("SELECT id FROM diagnostics ORDER BY id").all() as { id: string }[]).map((x) => x.id), ids.slice(1));
  assert.equal(pruneDiagnostics(app.store.db, 1, now), 1);
});

test("CLI: uplink status shows the diagnostics count; device list shows scopes; device scope on|off changes R5 and writes an audit event", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uplink-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = testEnv(dir);
  const config = loadConfig(env);
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  const up = store.addDevice("Sam iPhone", "hx");
  const ear = store.addDevice("Earshot", null, "active", undefined, true);
  const at = new Date().toISOString();
  for (const [i, dev] of [[0, up.id], [1, ear.id], [2, ear.id]] as const)
    store.db.prepare("INSERT INTO diagnostics (id, device_id, text, bytes, sha256, received_at, acked_at) VALUES (?, ?, 'x', 1, ?, ?, ?)")
      .run(`dg_${String(i).repeat(20)}`, dev, "0".repeat(64), at, i === 0 ? at : null);
  store.db.close();
  const st = cli(["status"], env);
  assert.equal(st.code, 0, st.stderr);
  assert.match(st.stdout, /^diagnostics logs: 3 stored, 2 not acked, 3 in the last 24 h \(kept 30 days\)$/m);
  const list = cli(["device", "list"], env);
  assert.match(list.stdout, /name=Sam iPhone\t.*\tscopes=upload,diagnostics\t/);
  assert.match(list.stdout, /name=Earshot\t.*\tscopes=diagnostics\t/);
  const off = cli(["device", "scope", "Sam iPhone", "upload", "off"], env);
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /scope upload off/);
  assert.equal(cli(["device", "scope", "Sam iPhone", "files", "on"], env).code, 2);
  const app = await startApp(t, env);
  const auth = { Authorization: `Bearer ${up.token}` };
  assert.equal((await upload(app.url + "/upload", auth)).status, 403);
  assert.equal(cli(["device", "scope", "Sam iPhone", "upload", "on"], env).code, 0);
  assert.equal((await upload(app.url + "/upload", auth)).status, 200);
  const ev = app.store.db.prepare("SELECT event, state_before, state_after FROM audit_events WHERE event = 'device.scope' ORDER BY seq").all();
  assert.deepEqual(ev.map((e) => ({ ...e })), [
    { event: "device.scope", state_before: "upload,diagnostics", state_after: "diagnostics" },
    { event: "device.scope", state_before: "diagnostics", state_after: "upload,diagnostics" },
  ]);
});

// ---------- migration 009 on a database made by the previous schema (008) ----------

test("migration: existing Uplink devices keep R5 (200); existing Earshot devices lose it (403); diagnostics for both", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uplink-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = testEnv(dir);
  const config = loadConfig(env);
  const all = readMigrations();
  const v9 = all.findIndex((m) => m.name.startsWith("009_"));
  assert.equal(v9, 8, "009 is the migration after the previous schema");
  // The previous schema: migrations 1..8 only, as the live server has it today.
  const old = openDb(dbPath(config.env.dataDir), all.slice(0, v9));
  const cols = (old.prepare("PRAGMA table_info(devices)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(!cols.includes("scopes"), "the old schema has no device scopes");
  const now = new Date().toISOString();
  const tokens: Record<string, string> = {};
  const mk = (id: string, name: string, pack: number, state = "active") => {
    old.prepare("INSERT INTO devices (id, name, tid, state, created_at, pack_access) VALUES (?, ?, NULL, ?, ?, ?)").run(id, name, state, now, pack);
    tokens[id] = newToken("device");
    old.prepare("INSERT INTO tokens (kind, name, sha256, scopes, device_id, created_at) VALUES ('device', ?, ?, NULL, ?, ?)").run(name, hashToken(tokens[id]!), id, now);
  };
  mk("dev_uplinklegacy0000000", "Sam iPhone (imported)", 0); // import-legacy or a v1 Uplink pairing
  mk("dev_uplinkv2000000000000", "Sam iPhone (v2)", 0); // a v2 Uplink pair code
  mk("dev_earshotv1000000000000", "Earshot v1", 1); // pair --app earshot --v1: pack access ON, no pair code
  mk("dev_earshotv2000000000000", "Earshot v2", 0); // pack access turned off by hand, but the code was an earshot code
  const code = (id: string, app: string) =>
    old.prepare("INSERT INTO pair_codes (id, sha256, kind, name, tid, created_at, expires_at, used_at, used_device_id, app) VALUES (?, ?, 'first', 'x', NULL, ?, ?, ?, ?, ?)")
      .run(`pc_${id.slice(4)}`, hashToken(id), now, now, now, id, app);
  code("dev_uplinkv2000000000000", "uplink");
  code("dev_earshotv2000000000000", "earshot");
  // Agents: no existing token gets the diagnostics scope, also not one that reads uploads.
  old.prepare("INSERT INTO agents (name, monitored, offline_after_min, state) VALUES ('bot', 0, 90, 'unknown'), ('voice', 0, 90, 'unknown')").run();
  const botToken = newToken("agent");
  old.prepare("INSERT INTO tokens (kind, name, sha256, scopes, created_at) VALUES ('agent', 'bot', ?, ?, ?)").run(hashToken(botToken), JSON.stringify(["location", "uploads", "status"]), now);
  old.prepare("INSERT INTO tokens (kind, name, sha256, scopes, created_at) VALUES ('agent', 'voice', ?, ?, ?)").run(hashToken(newToken("agent")), JSON.stringify(["approvals.read_all"]), now);
  old.close();

  // The new server opens the same file: migration 009 runs.
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  const scopes = Object.fromEntries((store.db.prepare("SELECT id, scopes FROM devices").all() as { id: string; scopes: string }[]).map((r) => [r.id, JSON.parse(r.scopes)]));
  assert.deepEqual(scopes, {
    dev_uplinklegacy0000000: ["upload", "diagnostics"],
    dev_uplinkv2000000000000: ["upload", "diagnostics"],
    dev_earshotv1000000000000: ["diagnostics"],
    dev_earshotv2000000000000: ["diagnostics"],
  });
  const agentScopes = Object.fromEntries((store.db.prepare("SELECT name, scopes FROM tokens WHERE kind = 'agent'").all() as { name: string; scopes: string }[]).map((r) => [r.name, JSON.parse(r.scopes)]));
  assert.deepEqual(agentScopes, { bot: ["location", "uploads", "status"], voice: ["approvals.read_all"] });
  // migrate again: nothing more to do, nothing changes.
  assert.deepEqual(migrate(store.db), []);

  const server = createApp({ config, store, log: silentLogger, startedAt: Date.now() });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => (store.db.close(), r())))));
  const app: Running = { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, store, config, server };
  for (const shape of await shapes(t, app)) {
    for (const [id, want] of [["dev_uplinklegacy0000000", 200], ["dev_uplinkv2000000000000", 200], ["dev_earshotv1000000000000", 403], ["dev_earshotv2000000000000", 403]] as const) {
      const auth = { Authorization: `Bearer ${tokens[id]}` };
      assert.equal((await upload(shape.leaf("upload"), auth)).status, want, `${shape.name} ${id} R5`);
      assert.equal((await diag(shape.leaf("diagnostics"), auth)).status, 200, `${shape.name} ${id} diagnostics`);
    }
  }
  // The migrated uploads agent may NOT read the logs: 403 on list, get and ack.
  const bot = { Authorization: `Bearer ${botToken}` };
  const anId = (store.db.prepare("SELECT id FROM diagnostics LIMIT 1").get() as { id: string }).id;
  const routes: [string, string][] = [["GET", "diagnostics?unacked_only=false"], ["GET", `diagnostics/${anId}`], ["POST", `diagnostics/${anId}/ack`]];
  for (const [m, p] of routes) {
    const r = await call(`${app.url}/api/v1/${p}`, { method: m, headers: bot });
    assert.deepEqual([r.status, r.body], [403, { error: "missing scope diagnostics" }], `${m} ${p}`);
  }
  // uplink status says that no agent can read them.
  const st1 = cli(["status"], env);
  assert.match(st1.stdout, /^diagnostics: 8 logs, no agent can read them \(uplink agent scope <name> add diagnostics\)$/m);
  // Positive control: the explicit grant on the console. The other scopes stay.
  const add = cli(["agent", "scope", "bot", "add", "diagnostics"], env);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /^agent bot: scopes location,uploads,status,diagnostics$/m);
  for (const [m, p] of routes) {
    const r = await call(`${app.url}/api/v1/${p}`, { method: m, headers: bot });
    assert.equal(r.status, 200, `${m} ${p}: ${r.text}`);
  }
  assert.equal((((await call(`${app.url}/api/v1/diagnostics?unacked_only=false`, { headers: bot })).body) as { diagnostics: unknown[] }).diagnostics.length, 8);
  assert.doesNotMatch(cli(["status"], env).stdout, /no agent can read them/);
  // remove takes it away again.
  assert.equal(cli(["agent", "scope", "bot", "remove", "diagnostics"], env).code, 0);
  assert.equal((await call(`${app.url}/api/v1/diagnostics`, { headers: bot })).status, 403);
});

test("agent add: diagnostics is not a default scope; --scopes can give it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uplink-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = testEnv(dir);
  const a = cli(["agent", "add", "bot"], env);
  assert.equal(a.code, 0, a.stderr);
  assert.doesNotMatch(a.stdout, /diagnostics/);
  const b = cli(["agent", "add", "reader", "--scopes", "diagnostics"], env);
  assert.match(b.stdout, /^agent reader: scopes diagnostics$/m);
  assert.equal(cli(["agent", "scope", "bot", "add", "nope"], env).code, 2);
});

test("migration: a fresh device row without scopes has none (fail closed)", async (t) => {
  const app = await startApp(t);
  app.store.db.prepare("INSERT INTO devices (id, name, tid, state, created_at) VALUES ('dev_bare', 'Bare', NULL, 'active', ?)").run(new Date().toISOString());
  assert.equal((app.store.db.prepare("SELECT scopes FROM devices WHERE id = 'dev_bare'").get() as { scopes: string }).scopes, "[]");
  assert.throws(() => app.store.db.prepare("UPDATE devices SET scopes = 'upload' WHERE id = 'dev_bare'").run());
});

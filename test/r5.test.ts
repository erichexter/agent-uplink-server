import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { safeUploadName, UPLOAD_MAX } from "../src/app-routes.ts";
import { call, device, shapes, startApp, tempDir, testEnv, type Running } from "./helpers.ts";

// Spec 3.4 R5: POST /upload.

type Up = { id: string; name: string; stored_path: string; bytes: number; type: string | null; instructions: string | null; sha256: string; device_id: string };

function uploads(app: Running): Up[] {
  return app.store.db.prepare("SELECT id, name, stored_path, bytes, type, instructions, sha256, device_id FROM uploads ORDER BY received_at, id").all() as Up[];
}

const enc = encodeURIComponent;

test("R5: stores the raw file mode 0600 with its SHA-256; 200 {ok, name, bytes}; both shapes", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const shape of await shapes(t, app)) {
    const name = "Trees & Bushes é.geojson";
    const body = Buffer.from(`{"type":"FeatureCollection","shape":"${shape.name}"}`);
    const r = await call(shape.leaf("upload"), {
      method: "POST",
      headers: { ...d.auth, "Content-Type": "application/geo+json", "X-Upload-Name": enc(name), "X-Upload-Instructions": enc("Map these. Thanks!") },
      body,
    });
    assert.deepEqual([r.status, r.body], [200, { ok: true, name, bytes: body.length }], shape.name);
    const u = uploads(app).at(-1) as Up;
    assert.equal(u.name, name);
    assert.equal(u.type, "application/geo+json");
    assert.equal(u.instructions, "Map these. Thanks!");
    assert.equal(u.device_id, d.id);
    assert.match(u.id, /^up_[0-9a-z]{20}$/);
    assert.equal(u.sha256, createHash("sha256").update(body).digest("hex"));
    const full = join(app.config.env.dataDir, u.stored_path);
    assert.match(u.stored_path, /^uploads\/\d{4}-\d{2}-\d{2}\/\d{6}-Trees _ Bushes é(-\d+)?\.geojson$/);
    assert.deepEqual(readFileSync(full), body);
    assert.equal(statSync(full).mode & 0o777, 0o600);
  }
  // No temp file is left behind.
  assert.deepEqual(readdirSync(join(app.config.env.dataDir, "uploads")).filter((f) => f.endsWith(".tmp")), []);
});

test("R5: a name collision adds -2, -3 before the extension; no file is replaced", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const send = (i: number) =>
    call(app.url + "/upload", { method: "POST", headers: { ...d.auth, "X-Upload-Name": "note.txt" }, body: `file ${i}` });
  const results = await Promise.all([1, 2, 3].map(send));
  for (const r of results) assert.equal(r.status, 200);
  const rows = uploads(app);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((u) => u.stored_path)).size, 3, "three different files");
  const names = rows.map((u) => u.stored_path.split("/").pop() as string);
  // All three can land in one second; then the names are -, -2, -3. Across a second boundary some have no suffix.
  for (const n of names) assert.match(n, /^\d{6}-note(-[23])?\.txt$/);
  const contents = rows.map((u) => readFileSync(join(app.config.env.dataDir, u.stored_path), "utf8")).sort();
  assert.deepEqual(contents, ["file 1", "file 2", "file 3"]);
});

test("R5: 25 MiB is accepted; one byte more is 413, then close", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  assert.equal(UPLOAD_MAX, 26_214_400);
  const big = Buffer.alloc(UPLOAD_MAX, 7);
  let r = await call(app.url + "/upload", { method: "POST", headers: { ...d.auth, "X-Upload-Name": "big.bin" }, body: big });
  assert.deepEqual([r.status, r.body], [200, { ok: true, name: "big.bin", bytes: UPLOAD_MAX }]);
  r = await call(app.url + "/upload", { method: "POST", headers: { ...d.auth, "X-Upload-Name": "big2.bin" }, body: Buffer.alloc(UPLOAD_MAX + 1, 7) });
  assert.deepEqual([r.status, r.body], [413, { error: "file too large (max 25 MB)" }]);
  assert.equal(r.headers.get("connection"), "close");
  assert.equal(uploads(app).length, 1);
});

test("R5: 413 also when the body has no Content-Length (chunked)", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const { request } = await import("node:http");
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(app.url + "/upload", { method: "POST", headers: { ...d.auth, "X-Upload-Name": "c.bin", "Transfer-Encoding": "chunked" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(-1));
    const chunk = Buffer.alloc(1024 * 1024, 1);
    let sent = 0;
    const pump = () => {
      while (sent <= UPLOAD_MAX) {
        sent += chunk.length;
        if (!req.write(chunk)) return void req.once("drain", pump);
      }
      req.end();
    };
    pump();
    setTimeout(() => reject(new Error("timeout")), 20_000).unref();
  });
  assert.ok(status === 413 || status === -1, `status ${status}`);
  assert.equal(uploads(app).length, 0);
  assert.deepEqual(readdirSync(join(app.config.env.dataDir, "uploads")).filter((f) => f.endsWith(".tmp")), [], "temp file removed");
});

test("R5: header rules: bad encoding, no usable name, empty file", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const cases: [Record<string, string>, string, number, string][] = [
    [{ "X-Upload-Name": "%E0%A4%A" }, "x", 400, "bad header encoding"],
    [{ "X-Upload-Name": "a.txt", "X-Upload-Instructions": "%ZZ" }, "x", 400, "bad header encoding"],
    [{}, "x", 400, "X-Upload-Name required"],
    [{ "X-Upload-Name": "%20%20" }, "x", 400, "X-Upload-Name required"],
    [{ "X-Upload-Name": enc("../..") }, "x", 400, "X-Upload-Name required"],
    [{ "X-Upload-Name": "a.txt" }, "", 400, "empty file"],
  ];
  for (const [h, body, status, error] of cases) {
    const r = await call(app.url + "/upload", { method: "POST", headers: { ...d.auth, ...h }, body });
    assert.deepEqual([r.status, r.body], [status, { error }], JSON.stringify(h));
  }
  assert.equal(uploads(app).length, 0);
});

test("R5: a path in the name never leaves the uploads folder", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  for (const name of ["../../etc/passwd", "..\\..\\x.txt", "/abs/path.txt", ".hidden", "a\u0000b.txt", "sub/dir/ok.txt"]) {
    const r = await call(app.url + "/upload", { method: "POST", headers: { ...d.auth, "X-Upload-Name": enc(name) }, body: "x" });
    assert.equal(r.status, 200, name);
    assert.equal((r.body as { name: string }).name, name.trim(), "the answer shows the decoded name");
  }
  for (const u of uploads(app)) assert.match(u.stored_path, /^uploads\/\d{4}-\d{2}-\d{2}\/\d{6}-[^/\\]+$/, u.stored_path);
  assert.deepEqual(
    ["../../etc/passwd", "..\\..\\x.txt", ".hidden", "a\u0000b.txt", "x".repeat(300), "Café ☕.txt"].map(safeUploadName),
    ["passwd", "x.txt", "hidden", "ab.txt", "x".repeat(120), "Café _.txt"],
  );
});

test("R5 safe name: shell characters become _, runs collapse, NFC, Unicode letters stay, caps", () => {
  const cases: [string, string][] = [
    ["Trees & Bushes.geojson", "Trees _ Bushes.geojson"],
    ["a'b\"c$d`e;f|g.txt", "a_b_c_d_e_f_g.txt"],
    ["x+y,z@w(1).txt", "x_y_z_w_1_.txt"],
    ["a&&&b.txt", "a_b.txt"],
    ["  ..  .notes.txt", "notes.txt"],
    ["Cafe\u0301.txt", "Café.txt"], // decomposed é becomes one composed letter (NFC)
    ["日本語 файл.txt", "日本語 файл.txt"],
    ["é".repeat(100), "é".repeat(75)], // 150 bytes: 75 two-byte letters
    ["x".repeat(119) + "&y", "x".repeat(119) + "_"],
  ];
  for (const [input, want] of cases) assert.equal(safeUploadName(input), want, JSON.stringify(input));
  assert.equal(safeUploadName("Cafe\u0301.txt"), "Caf\u00e9.txt", "composed form");
});

test("R5 quota: over max_total_mb or per_device_daily_mb is 507 server storage full", async (t) => {
  const yaml = "version: 1\nuploads: {max_total_mb: 2, per_device_daily_mb: 1}\n";
  const app = await startApp(t, testEnv(tempDir(t), {}, yaml));
  const a = device(app, "iPhone", "au");
  const b = device(app, "iPad", "ip");
  const MB = 1_048_576;
  const up = (dev: typeof a, n: number) => call(app.url + "/upload", { method: "POST", headers: { ...dev.auth, "X-Upload-Name": "f.bin" }, body: Buffer.alloc(n, 1) });
  assert.equal((await up(a, MB - 10)).status, 200);
  let r = await up(a, 20);
  assert.deepEqual([r.status, r.body], [507, { error: "server storage full" }], "device a over its daily 1 MB");
  assert.equal((await up(b, MB - 10)).status, 200, "device b has its own daily budget");
  r = await up(b, 5);
  assert.equal(r.status, 200, "b is still under 1 MB and the total under 2 MB");
  const c = device(app, "Mac", "mc");
  r = await up(c, 30);
  assert.deepEqual([r.status, r.body], [507, { error: "server storage full" }], "total over 2 MB");
  assert.equal(uploads(app).length, 3);
});

test("R5: the shown name is cut to 200 characters and the instructions to 2000", async (t) => {
  const app = await startApp(t);
  const d = device(app);
  const name = `${"n".repeat(250)}.txt`;
  const r = await call(app.url + "/upload", {
    method: "POST",
    headers: { ...d.auth, "X-Upload-Name": enc(name), "X-Upload-Instructions": enc("i".repeat(2500)) },
    body: "x",
  });
  assert.equal(r.status, 200);
  assert.equal((r.body as { name: string }).name, name.slice(0, 200));
  const u = uploads(app)[0] as Up;
  assert.equal(u.name.length, 200);
  assert.equal(u.instructions?.length, 2000);
});

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { LINK_TTL_S, linkSig, readTextSlice } from "../src/tools.ts";
import { DEFAULT_AGENT_SCOPES } from "../src/tokens.ts";
import { call, device, startApp, tempDir, testEnv, type Running } from "./helpers.ts";

// Spec 4.6 #7-#9 through the REST mirror, and the signed download route.

async function setup(t: Parameters<typeof startApp>[0], extra: Record<string, string> = {}) {
  const app = await startApp(t, testEnv(tempDir(t), extra));
  const d = device(app);
  const upload = async (name: string, body: string | Buffer, type = "application/octet-stream") => {
    const r = await call(app.url + "/upload", { method: "POST", headers: { ...d.auth, "X-Upload-Name": encodeURIComponent(name), "Content-Type": type }, body });
    assert.equal(r.status, 200);
    return (app.store.db.prepare("SELECT id FROM uploads ORDER BY received_at DESC, rowid DESC LIMIT 1").get() as { id: string }).id;
  };
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90)}` };
  return { app, upload, h };
}

const get = async (app: Running, h: Record<string, string>, path: string) => {
  const r = await call(app.url + path, { headers: h });
  return { status: r.status, body: r.body as Record<string, unknown> };
};

test("list_uploads: newest first, unacked_only, since, limit; ack_upload keeps the first time", async (t) => {
  const { app, upload, h } = await setup(t);
  const a = await upload("a.txt", "A");
  const b = await upload("b.txt", "B");
  let r = await get(app, h, "/api/v1/uploads");
  assert.deepEqual((r.body.uploads as { id: string }[]).map((u) => u.id), [b, a]);
  const ack1 = await call(app.url + `/api/v1/uploads/${a}/ack`, { method: "POST", headers: h, body: JSON.stringify({ note: "done" }) });
  assert.equal(ack1.status, 200);
  const first = (ack1.body as { acked_at: string }).acked_at;
  await new Promise((res) => setTimeout(res, 5));
  const ack2 = await call(app.url + `/api/v1/uploads/${a}/ack`, { method: "POST", headers: h, body: "{}" });
  assert.equal((ack2.body as { acked_at: string; acked_by: string }).acked_at, first, "a second ack keeps the first time");
  assert.equal((ack2.body as { acked_by: string }).acked_by, "bot");
  r = await get(app, h, "/api/v1/uploads");
  assert.deepEqual((r.body.uploads as { id: string }[]).map((u) => u.id), [b], "unacked only by default");
  r = await get(app, h, "/api/v1/uploads?unacked_only=false&limit=1");
  assert.deepEqual((r.body.uploads as { id: string }[]).map((u) => u.id), [b]);
  r = await get(app, h, `/api/v1/uploads?unacked_only=false&since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`);
  assert.deepEqual(r.body.uploads, []);
  assert.equal((await get(app, h, "/api/v1/uploads/up_00000000000000000000")).status, 404);
  assert.equal((await get(app, h, "/api/v1/uploads?limit=0")).status, 400);
});

test("get_upload text: pages of up to 60,000 bytes, cut back to a UTF-8 boundary, next_offset", async (t) => {
  const { app, upload, h } = await setup(t);
  const text = "a".repeat(59_999) + "é" + "b".repeat(10); // é is 2 bytes and starts at byte 59,999
  const id = await upload("notes.txt", text, "text/plain");
  const p1 = (await get(app, h, `/api/v1/uploads/${id}`)).body as { text: string; length: number; truncated: boolean; next_offset: number };
  assert.equal(p1.length, 59_999, "the 2-byte é is not cut in half");
  assert.equal(p1.truncated, true);
  assert.equal(p1.next_offset, 59_999);
  const p2 = (await get(app, h, `/api/v1/uploads/${id}?offset=${p1.next_offset}`)).body as { text: string; truncated: boolean; next_offset: number | null };
  assert.equal(p2.text, "é" + "b".repeat(10));
  assert.deepEqual([p2.truncated, p2.next_offset], [false, null]);
  assert.equal(p1.text + p2.text, text, "pages join to the file");
  const small = (await get(app, h, `/api/v1/uploads/${id}?length=3&offset=59998`)).body as { text: string; length: number };
  assert.deepEqual([small.text, small.length], ["aé", 3]);
  const path = join(app.config.env.dataDir, (app.store.db.prepare("SELECT stored_path FROM uploads").get() as { stored_path: string }).stored_path);
  for (const [len, want] of [[1, "a"], [2, "a"], [3, "aé"]] as [number, string][]) assert.equal(readTextSlice(path, 60_011, 59_998, len).text, want, String(len));
  // Text by name: a .geojson with an octet-stream type is read as text.
  const g = await upload("trees.geojson", '{"type":"FeatureCollection"}', "application/octet-stream");
  assert.equal(((await get(app, h, `/api/v1/uploads/${g}`)).body as { text: string }).text, '{"type":"FeatureCollection"}');
});

test("get_upload: base64 up to 36,000 bytes (bigger: invalid_argument with a hint); a small image as an image item", async (t) => {
  const { app, upload, h } = await setup(t);
  const small = await upload("a.bin", Buffer.alloc(36_000, 1));
  const r = (await get(app, h, `/api/v1/uploads/${small}?as=base64`)).body as { base64: string };
  assert.equal(Buffer.from(r.base64, "base64").length, 36_000);
  const big = await upload("b.bin", Buffer.alloc(36_001, 1));
  const e = await get(app, h, `/api/v1/uploads/${big}?as=base64`);
  assert.equal(e.status, 400);
  assert.match((e.body.error as { message: string }).message, /Use as=link/);
  const png = await upload("p.png", Buffer.from("89504e470d0a1a0a00", "hex"), "image/png");
  const img = (await get(app, h, `/api/v1/uploads/${png}`)).body as { image: { mime_type: string; data: string } };
  assert.equal(img.image.mime_type, "image/png");
  const auto = (await get(app, h, `/api/v1/uploads/${big}`)).body as { download_url: string };
  assert.ok(auto.download_url, "a binary that fits nothing else: a link");
});

test("signed link: works with no bearer for 5 minutes; expired, tampered or for another id is 403; no 401 wait", async (t) => {
  const { app, upload, h } = await setup(t, { UPLINK_PUBLIC_URL: "https://uplink.example.com" });
  const id = await upload("x.bin", Buffer.from("file bytes"));
  const other = await upload("y.bin", Buffer.from("other"));
  const r = (await get(app, h, `/api/v1/uploads/${id}?as=link`)).body as { download_url: string; expires_at: string };
  const u = new URL(r.download_url);
  assert.equal(u.origin, "https://uplink.example.com");
  assert.ok(Date.parse(r.expires_at) - Date.now() <= LINK_TTL_S * 1000 && Date.parse(r.expires_at) - Date.now() > (LINK_TTL_S - 5) * 1000);
  const local = app.url + u.pathname + u.search;
  const ok = await fetch(local); // no Authorization header
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff", "a browser must not sniff the upload (issue #8)");
  assert.equal(Buffer.from(await ok.arrayBuffer()).toString(), "file bytes");
  // Through a proxy header too: the link is exempt from local-only.
  assert.equal((await fetch(local, { headers: { "X-Forwarded-For": "203.0.113.9" } })).status, 200);
  const exp = u.searchParams.get("exp") as string;
  const sig = u.searchParams.get("sig") as string;
  const secret = app.config.env.linkSecret;
  const cases: [string, string][] = [
    [`/api/v1/uploads/${id}/content?exp=${exp}&sig=${sig.replace(/^./, sig[0] === "0" ? "1" : "0")}`, "bad link"],
    [`/api/v1/uploads/${id}/content?exp=${Number(exp) + 1}&sig=${sig}`, "bad link"],
    [`/api/v1/uploads/${other}/content?exp=${exp}&sig=${sig}`, "bad link"],
    [`/api/v1/uploads/${id}/content?exp=${exp}`, "bad link"],
    [`/api/v1/uploads/${id}/content?exp=100&sig=${linkSig(secret, id, 100)}`, "link expired"],
  ];
  for (const [path, error] of cases) {
    const started = performance.now();
    const x = await call(app.url + path);
    assert.deepEqual([x.status, x.body], [403, { error }], path.slice(0, 60));
    assert.ok(performance.now() - started < 200, "no 250 ms wait");
  }
});

test("UPLINK_HOST_DATA_DIR: host_path set only when configured", async (t) => {
  const a = await setup(t);
  const ida = await a.upload("a.txt", "A");
  assert.equal(((await get(a.app, a.h, `/api/v1/uploads/${ida}?as=link`)).body.upload as { host_path: string | null }).host_path, null);
  const b = await setup(t, { UPLINK_HOST_DATA_DIR: "/srv/uplink/data" });
  const idb = await b.upload("b.txt", "B");
  const hp = ((await get(b.app, b.h, `/api/v1/uploads/${idb}?as=link`)).body.upload as { host_path: string }).host_path;
  assert.match(hp, /^\/srv\/uplink\/data\/uploads\/\d{4}-\d{2}-\d{2}\/\d{6}-b\.txt$/);
});

test("REST mirror: notify, ask, answers (with a long-poll wait), heartbeat, status; errors as HTTP status", async (t) => {
  const app = await startApp(t, undefined, { timeScale: 0.01 });
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90)}` };
  const post = (p: string, body: unknown) => call(app.url + p, { method: "POST", headers: h, body: JSON.stringify(body) });
  assert.equal((await post("/api/v1/notify", { body: "Hi" })).status, 200);
  const ask = await post("/api/v1/ask", { question: "Q?", choices: ["A", "B"] });
  const qid = (ask.body as { id: string }).id;
  assert.equal((await post("/api/v1/ask", { question: "Q?" })).status, 400, "no choices");
  assert.equal((await post("/api/v1/notify", { body: "x", extra: 1 })).status, 400, "unknown key");
  assert.equal((await call(app.url + "/api/v1/notify", { method: "POST", headers: h, body: "[1]" })).status, 400, "not an object");
  const d = device(app);
  const pending = call(app.url + `/api/v1/answers?ids=${qid}&wait_s=600`, { headers: h });
  await new Promise((r) => setTimeout(r, 200));
  await call(app.url + "/answers", { method: "POST", headers: d.auth, body: JSON.stringify({ id: qid, choice: "A", at: 1 }) });
  const got = await pending;
  assert.equal(got.status, 200);
  assert.deepEqual((got.body as { answers: { choice: string }[] }).answers.map((a) => a.choice), ["A"]);
  assert.equal((await post("/api/v1/heartbeat", {})).status, 200);
  assert.equal((await call(app.url + "/api/v1/status", { headers: h })).status, 200);
  assert.equal((await call(app.url + "/api/v1/status", { method: "POST", headers: h, body: "{}" })).status, 405);
  assert.equal((await call(app.url + "/api/v1/nothing", { headers: h })).status, 404);
});

test("REST: bad %-encoding in an upload id is 400 invalid_argument, not 500 (issue #8)", async (t) => {
  const { app, h } = await setup(t);
  for (const p of ["/api/v1/uploads/%E0%A4%A", "/api/v1/uploads/%ZZ/ack"]) {
    const r = await call(app.url + p, { method: p.endsWith("/ack") ? "POST" : "GET", headers: h, body: p.endsWith("/ack") ? "{}" : undefined });
    assert.equal(r.status, 400, p);
    assert.equal((r.body as { error: { code: string } }).error.code, "invalid_argument", p);
  }
});

test("REST waits send a space every 15 s once they wait, so a proxy keeps the connection (issue #8)", async (t) => {
  const app = await startApp(t, undefined, { timeScale: 0.01 }); // 15 s -> 150 ms, wait_s 100 -> 1 s
  const h = { Authorization: `Bearer ${app.store.addAgent("bot", DEFAULT_AGENT_SCOPES, false, 90)}` };
  const { request } = await import("node:http");
  const started = performance.now();
  const { firstByteMs, totalMs, body, status } = await new Promise<{ firstByteMs: number; totalMs: number; body: string; status: number }>((resolve, reject) => {
    const req = request(app.url + "/api/v1/answers?wait_s=100", { headers: h }, (res) => {
      let first = -1;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        if (first < 0) first = performance.now() - started;
        body += c;
      });
      res.on("end", () => resolve({ firstByteMs: first, totalMs: performance.now() - started, body, status: res.statusCode ?? 0 }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 200);
  assert.ok(firstByteMs > 0 && firstByteMs < 600, `first byte after ${firstByteMs.toFixed(0)} ms (wait is 1000 ms)`);
  assert.ok(totalMs >= 950, `ended after ${totalMs.toFixed(0)} ms`);
  assert.match(body, /^ +\{/, "spaces, then the JSON");
  assert.deepEqual(JSON.parse(body), { answers: [], last_seq: 0 });
  // A quick call sends no spaces.
  const quick = await fetch(app.url + "/api/v1/answers", { headers: h });
  assert.match(await quick.text(), /^\{/);
});

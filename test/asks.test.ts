import assert from "node:assert/strict";
import { test } from "node:test";
import { expireDueAsks } from "../src/asks.ts";
import { call, shapes } from "./helpers.ts";
import { askBody, askId, postJson, setupS8, tool } from "./s8-helpers.ts";

// S8 (spec 3.12): R16 POST /asks, R17 GET /asks, R18 POST /asks/{id}/cancel, tools get_asks and answer_ask.
// Every device route runs in the root shape and in the prod shape (/uplink strip proxy), spec 3.3.

type AskReply = { ok?: boolean; id?: string; state?: string; seq?: number; error?: string };
type Listed = { v: number; asks: { id: string; seq: number; state: string; created_at: string; answer: { text: string; short: string | null; at: string } | null }[]; last_seq: number };

test("R16: a new ask is stored; the same device and id again gives one row and 200 with the stored state (both shapes)", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const h = app.agent();
  for (const shape of await shapes(t, app)) {
    const body = askBody();
    const r1 = await postJson(shape.leaf("asks"), a.auth, body);
    assert.equal(r1.status, 200, shape.name);
    const b1 = r1.body as AskReply;
    assert.equal(b1.ok, true);
    assert.equal(b1.id, body.id);
    assert.equal(b1.state, "open");
    assert.equal(typeof b1.seq, "number");
    assert.deepEqual(Object.keys(b1).sort(), ["id", "ok", "seq", "state"]);
    const r2 = await postJson(shape.leaf("asks"), a.auth, body);
    assert.equal(r2.status, 200, `${shape.name}: Send Again is safe`);
    assert.deepEqual(r2.body, b1);
    const n = app.store.db.prepare("SELECT count(*) AS n FROM asks WHERE id = ?").get(body.id as string) as { n: number };
    assert.equal(n.n, 1, `${shape.name}: one row`);
    // After an answer, a resend gives the stored (answered) state.
    const ans = await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Yes, it is closed." });
    assert.equal(ans.status, 200);
    const r3 = await postJson(shape.leaf("asks"), a.auth, body);
    assert.equal(r3.status, 200);
    assert.equal((r3.body as AskReply).state, "answered", shape.name);
  }
});

test("R16: device B sends an id that device A owns: 409 id in use, no state, text or answer, and A's ask does not change", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const b = app.dev();
  const h = app.agent();
  for (const shape of await shapes(t, app)) {
    const body = askBody({ text: "Private question of device A" });
    assert.equal((await postJson(shape.leaf("asks"), a.auth, body)).status, 200);
    await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Private answer for A", short: "Private" });
    const before = app.store.db.prepare("SELECT * FROM asks WHERE id = ?").get(body.id as string);
    for (const other of [body, { ...body, text: "Something else" }, { ...body, kind: "action", expires_at: new Date(Date.now() + 60_000).toISOString() }]) {
      const r = await postJson(shape.leaf("asks"), b.auth, other);
      assert.equal(r.status, 409, shape.name);
      assert.deepEqual(r.body, { error: "id in use" }, `${shape.name}: nothing but the error`);
      for (const leak of ["state", "answered", "open", "Private", "text", "seq"]) assert.ok(!r.text.includes(leak), `${shape.name}: ${leak}`);
    }
    const after = app.store.db.prepare("SELECT * FROM asks WHERE id = ?").get(body.id as string);
    assert.deepEqual(after, before, `${shape.name}: A's ask did not change`);
    const rows = app.store.db.prepare("SELECT count(*) AS n FROM asks WHERE device_id = ?").get(b.id) as { n: number };
    assert.equal(rows.n, 0, "nothing stored for B");
    // Positive control: A still gets 200 for the same id.
    assert.equal((await postJson(shape.leaf("asks"), a.auth, body)).status, 200);
  }
});

test("R16: an action that arrives after its expires_at is 409 expired; nothing is stored", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  for (const shape of await shapes(t, app)) {
    const body = askBody({ kind: "action", expires_at: new Date(Date.now() - 1000).toISOString() });
    const r = await postJson(shape.leaf("asks"), a.auth, body);
    assert.equal(r.status, 409, shape.name);
    assert.deepEqual(r.body, { error: "expired" });
    assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM asks WHERE id = ?").get(body.id as string)?.n, 0);
    // A future expires_at is fine; a question ignores expires_at.
    assert.equal((await postJson(shape.leaf("asks"), a.auth, askBody({ kind: "action", expires_at: new Date(Date.now() + 60_000).toISOString() }))).status, 200);
    assert.equal((await postJson(shape.leaf("asks"), a.auth, askBody({ expires_at: new Date(Date.now() - 1000).toISOString() }))).status, 200);
  }
});

test("storage: the id is unique on its own (the backstop under the 409 rule): a second device's row with that id is refused", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const b = app.dev();
  const body = askBody();
  await postJson(app.url + "/asks", a.auth, body);
  const now = new Date().toISOString();
  assert.throws(
    () =>
      app.store.db
        .prepare("INSERT INTO asks (device_id, id, seq, text, kind, attachments_json, created_at, received_at, state, changed_at) VALUES (?, ?, 999, 'x', 'question', '[]', ?, ?, 'open', ?)")
        .run(b.id, body.id as string, now, now, now),
    /UNIQUE/,
  );
  // Positive control: another id for device B is fine.
  app.store.db
    .prepare("INSERT INTO asks (device_id, id, seq, text, kind, attachments_json, created_at, received_at, state, changed_at) VALUES (?, ?, 998, 'x', 'question', '[]', ?, ?, 'open', ?)")
    .run(b.id, askId(), now, now, now);
});

test("R16: body checks give the named 400; no token gives 401", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const url = app.url + "/asks";
  const cases: [unknown, string][] = [
    ["not json", "bad json"],
    [[1], "bad json"],
    [askBody({ id: "ask_short" }), "bad id"],
    [askBody({ id: "ask_ABCDEFGHIJKLMNOPQRST" }), "bad id"],
    [askBody({ text: "" }), "bad text"],
    [askBody({ text: "   " }), "bad text"],
    [askBody({ text: "x".repeat(2001) }), "bad text"],
    [askBody({ kind: "order" }), "bad kind"],
    [askBody({ attachments: "x" }), "bad attachments"],
    [askBody({ attachments: Array.from({ length: 9 }, () => ({ kind: "place", label: "Home", value: "home" })) }), "bad attachments"],
    [askBody({ attachments: [{ kind: "planet", label: "Mars", value: "mars" }] }), "bad attachments"],
    [askBody({ attachments: [{ kind: "place", label: "", value: "home" }] }), "bad attachments"],
    [askBody({ attachments: [{ kind: "place", label: "Home", value: "x".repeat(201) }] }), "bad attachments"],
    [askBody({ kind: "action" }), "bad expires_at"],
    [askBody({ kind: "action", expires_at: "tomorrow" }), "bad expires_at"],
  ];
  for (const [body, error] of cases) {
    const r = await call(url, { method: "POST", headers: a.auth, body: typeof body === "string" ? body : JSON.stringify(body) });
    assert.equal(r.status, 400, error);
    assert.deepEqual(r.body, { error }, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM asks").get()?.n, 0, "nothing stored");
  const ok = askBody({ attachments: Array.from({ length: 8 }, (_, i) => ({ kind: "place", label: `P${i}`, value: `p${i}`, extra: "dropped" })) });
  assert.equal((await postJson(url, a.auth, ok)).status, 200, "8 attachments are fine");
  const stored = app.store.db.prepare("SELECT attachments_json FROM asks WHERE id = ?").get(ok.id as string) as { attachments_json: string };
  assert.ok(!stored.attachments_json.includes("extra"), "only the named attachment fields are stored");
  const pick = askBody({ attachments: [{ kind: "route", label: "route_pick", value: '{"trip_id":12,"key":"08ff3f6bbd97adee"}' }] });
  assert.equal((await postJson(url, a.auth, pick)).status, 200, "a route attachment is fine (2026-12-20)");
  assert.equal((await postJson(url, {}, askBody())).status, 401);
  assert.equal((await postJson(url, { Authorization: "Bearer upd_" + "x".repeat(43) }, askBody())).status, 401);
});

test("R16: at most asks.per_device_per_hour per device; then 429 too many asks (another device is not counted)", async (t) => {
  const app = await setupS8(t, { yaml: "version: 1\nasks: {per_device_per_hour: 2}\n" });
  const a = app.dev();
  const b = app.dev();
  const url = app.url + "/asks";
  assert.equal((await postJson(url, a.auth, askBody())).status, 200);
  const again = askBody();
  assert.equal((await postJson(url, a.auth, again)).status, 200);
  const r = await postJson(url, a.auth, askBody());
  assert.equal(r.status, 429);
  assert.deepEqual(r.body, { error: "too many asks" });
  assert.equal((await postJson(url, a.auth, again)).status, 200, "a resend of a stored ask is not a new ask");
  assert.equal((await postJson(url, b.auth, askBody())).status, 200, "per device");
});

test("R17: this device's asks in seq order, after_seq pages, last_seq; another device's asks never show (both shapes)", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const b = app.dev();
  const h = app.agent();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const body = askBody({ text: `A question ${i}` });
    ids.push(body.id as string);
    await postJson(app.url + "/asks", a.auth, body);
    await postJson(app.url + "/asks", b.auth, askBody({ text: `B question ${i}` }));
  }
  await tool(app.url, h, "POST", `asks/${ids[0]}/answer`, { text: "First answer", short: "Yes" });
  for (const shape of await shapes(t, app)) {
    const r = await call(shape.leaf("asks"), { headers: a.auth });
    assert.equal(r.status, 200, shape.name);
    const body = r.body as Listed;
    assert.equal(body.v, 1);
    assert.deepEqual(body.asks.map((x) => x.id), [ids[1], ids[2], ids[0]], `${shape.name}: seq order (the answer moved ids[0] to the end)`);
    const seqs = body.asks.map((x) => x.seq);
    assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
    assert.equal(body.last_seq, seqs.at(-1));
    assert.deepEqual(body.asks[2]?.answer && { text: body.asks[2].answer.text, short: body.asks[2].answer.short }, { text: "First answer", short: "Yes" });
    assert.equal(body.asks[2]?.state, "answered");
    assert.deepEqual(Object.keys(body.asks[0] ?? {}).sort(), ["answer", "created_at", "id", "seq", "state"]);
    assert.ok(!r.text.includes("B question"), "no ask of device B");
    const page = (await call(shape.leaf(`asks?after_seq=${seqs[0]}&limit=1`), { headers: a.auth })).body as Listed;
    assert.deepEqual(page.asks.map((x) => x.id), [ids[2]]);
    const none = (await call(shape.leaf(`asks?after_seq=${body.last_seq}`), { headers: a.auth })).body as Listed;
    assert.deepEqual(none.asks, []);
    assert.equal(none.last_seq, body.last_seq, "no rows: last_seq = after_seq");
  }
  // B sees only its own three.
  const rb = (await call(app.url + "/asks", { headers: b.auth })).body as Listed;
  assert.equal(rb.asks.length, 3);
  assert.ok(rb.asks.every((x) => !ids.includes(x.id)));
});

test("R17: query checks (wait_s max 25) give 400; no token 401", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  for (const [q, error] of [["wait_s=26", "bad wait_s"], ["wait_s=-1", "bad wait_s"], ["after_seq=x", "bad after_seq"], ["limit=0", "bad limit"], ["limit=101", "bad limit"]]) {
    const r = await call(`${app.url}/asks?${q}`, { headers: a.auth });
    assert.equal(r.status, 400, q);
    assert.deepEqual(r.body, { error });
  }
  assert.equal((await call(`${app.url}/asks?wait_s=0&limit=100`, { headers: a.auth })).status, 200);
  assert.equal((await call(`${app.url}/asks`)).status, 401);
});

test("R17 long poll wakes on answer_ask (both shapes), and times out empty", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const h = app.agent();
  for (const shape of await shapes(t, app)) {
    const body = askBody();
    const posted = (await postJson(shape.leaf("asks"), a.auth, body)).body as AskReply;
    const started = Date.now();
    const poll = call(shape.leaf(`asks?after_seq=${posted.seq}&wait_s=25`), { headers: a.auth });
    await new Promise((r) => setTimeout(r, 150));
    await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Done" });
    const r = await poll;
    assert.equal(r.status, 200);
    const listed = r.body as Listed;
    assert.equal(listed.asks.length, 1, shape.name);
    assert.equal(listed.asks[0]?.state, "answered");
    assert.ok(Date.now() - started < 15_000, `${shape.name}: woke on the answer, not at the end of wait_s (25 s)`);
    const empty = await call(shape.leaf(`asks?after_seq=${listed.last_seq}&wait_s=1`), { headers: a.auth });
    assert.deepEqual((empty.body as Listed).asks, []);
  }
});

test("get_asks wakes on R16; sees every device's asks with device_name; state open|all; needs scope inbox", async (t) => {
  const app = await setupS8(t);
  const a = app.dev({ name: "Kitchen phone" });
  const h = app.agent(["inbox"]);
  const started = Date.now();
  const waiting = tool(app.url, h, "GET", "asks?wait_s=40");
  await new Promise((r) => setTimeout(r, 150));
  const body = askBody({ text: "Where are the keys?", attachments: [{ kind: "place", label: "Home", value: "home" }], topic_id: "t1" });
  await postJson(app.url + "/asks", a.auth, body);
  const r = await waiting;
  assert.equal(r.status, 200);
  assert.ok(Date.now() - started < 20_000, "woke on R16, not at the end of wait_s (40 s)");
  const got = r.body as { asks: Record<string, unknown>[]; last_seq: number };
  assert.equal(got.asks.length, 1);
  const ask = got.asks[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(ask).sort(), ["answer", "attachments", "created_at", "device_id", "device_name", "expires_at", "hint", "id", "kind", "seq", "state", "text", "topic_id"]);
  assert.equal(ask.device_id, a.id);
  assert.equal(ask.device_name, "Kitchen phone");
  assert.equal(ask.text, "Where are the keys?");
  assert.deepEqual(ask.attachments, [{ kind: "place", label: "Home", value: "home" }]);
  assert.equal(ask.topic_id, "t1");
  await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "On the hook" });
  const open = (await tool(app.url, h, "GET", "asks")).body as { asks: unknown[] };
  assert.equal(open.asks.length, 0, "state open (default) leaves out an answered ask");
  const all = (await tool(app.url, h, "GET", "asks?state=all")).body as { asks: { state: string; answer: { text: string } }[] };
  assert.equal(all.asks.length, 1);
  assert.equal(all.asks[0]?.answer.text, "On the hook");
  // Scope: get_asks and answer_ask need inbox.
  const noInbox = app.agent(["status", "pack"]);
  assert.equal((await tool(app.url, noInbox, "GET", "asks")).status, 403);
  assert.equal((await tool(app.url, noInbox, "POST", `asks/${body.id}/answer`, { text: "x" })).status, 403);
  assert.equal((await tool(app.url, h, "GET", "asks")).status, 200, "positive control");
});

test("R18 cancel: own open ask 200; again 409 not open; another device's ask or an unknown id 404 (read and cancel isolation, both shapes)", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const b = app.dev();
  for (const shape of await shapes(t, app)) {
    const body = askBody();
    await postJson(shape.leaf("asks"), a.auth, body);
    const byB = await postJson(shape.leaf(`asks/${body.id}/cancel`), b.auth, {});
    assert.equal(byB.status, 404, shape.name);
    assert.deepEqual(byB.body, { error: "unknown ask" });
    assert.ok(!((await call(shape.leaf("asks"), { headers: b.auth })).text.includes(body.id as string)), `${shape.name}: B cannot read A's ask`);
    assert.equal((app.store.db.prepare("SELECT state FROM asks WHERE id = ?").get(body.id as string) as { state: string }).state, "open");
    const byA = await postJson(shape.leaf(`asks/${body.id}/cancel`), a.auth, {});
    assert.equal(byA.status, 200, `${shape.name}: positive control`);
    assert.deepEqual(byA.body, { ok: true, state: "cancelled" });
    assert.ok((await call(shape.leaf("asks"), { headers: a.auth })).text.includes(body.id as string), "A reads its own ask");
    const again = await postJson(shape.leaf(`asks/${body.id}/cancel`), a.auth, {});
    assert.equal(again.status, 409);
    assert.deepEqual(again.body, { error: "not open", state: "cancelled" });
    assert.equal((await postJson(shape.leaf(`asks/${askId()}/cancel`), a.auth, {})).status, 404);
    assert.equal((await call(shape.leaf(`asks/${body.id}/cancel`), { headers: a.auth })).status, 405);
  }
});

test("answer_ask: unknown id not_found; a second answer replaces the first (seq goes up); a cancelled ask keeps its state and the output says late", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const h = app.agent();
  const unknown = await tool(app.url, h, "POST", `asks/${askId()}/answer`, { text: "x" });
  assert.equal(unknown.status, 404);
  assert.equal((unknown.body as { error: { code: string } }).error.code, "not_found");
  const body = askBody();
  await postJson(app.url + "/asks", a.auth, body);
  const first = await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "First" });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { id: body.id, state: "answered", push: "push_off" });
  const seq1 = (app.store.db.prepare("SELECT seq FROM asks WHERE id = ?").get(body.id as string) as { seq: number }).seq;
  await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Second", short: "2nd" });
  const row = app.store.db.prepare("SELECT seq, answer_text, answer_short, state, late FROM asks WHERE id = ?").get(body.id as string) as Record<string, unknown>;
  assert.ok((row.seq as number) > seq1, "seq goes up");
  assert.deepEqual({ ...row, seq: 0 }, { seq: 0, answer_text: "Second", answer_short: "2nd", state: "answered", late: 0 });
  const c = askBody();
  await postJson(app.url + "/asks", a.auth, c);
  await postJson(`${app.url}/asks/${c.id}/cancel`, a.auth, {});
  const late = await tool(app.url, h, "POST", `asks/${c.id}/answer`, { text: "Too late" });
  assert.deepEqual(late.body, { id: c.id, state: "cancelled", push: "no_device", late: true });
  const stored = app.store.db.prepare("SELECT state, answer_text, late FROM asks WHERE id = ?").get(c.id as string);
  assert.deepEqual({ ...stored }, { state: "cancelled", answer_text: "Too late", late: 1 });
  for (const bad of [{ text: "" }, { text: "x".repeat(2001) }, { text: "x", short: "y".repeat(31) }, { text: "x", level: "loud" }, { text: "x", extra: 1 }]) {
    assert.equal((await tool(app.url, h, "POST", `asks/${body.id}/answer`, bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
});

test("an open action past expires_at becomes expired (sweeper and lazy), seq goes up, and a late answer keeps expired", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const h = app.agent();
  const body = askBody({ kind: "action", expires_at: new Date(Date.now() + 60_000).toISOString() });
  const posted = (await postJson(app.url + "/asks", a.auth, body)).body as AskReply;
  assert.equal(expireDueAsks(app.store, Date.now()), 0, "not due yet");
  assert.equal(expireDueAsks(app.store, Date.now() + 61_000), 1);
  const listed = (await call(app.url + "/asks", { headers: a.auth })).body as Listed;
  assert.equal(listed.asks[0]?.state, "expired");
  assert.ok((listed.asks[0]?.seq ?? 0) > (posted.seq ?? 0), "seq goes up on expiry");
  const late = await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Sorry" });
  assert.deepEqual(late.body, { id: body.id, state: "expired", push: "push_off", late: true });
  const cancel = await postJson(`${app.url}/asks/${body.id}/cancel`, a.auth, {});
  assert.deepEqual(cancel.body, { error: "not open", state: "expired" });
});

test("pending hint: asks=<n> counts answered asks of THIS device that R17 has not returned yet", async (t) => {
  const app = await setupS8(t);
  const a = app.dev();
  const b = app.dev();
  const h = app.agent();
  const hint = async (d: { auth: Record<string, string> }) => (await call(app.url + "/tracker/config", { headers: d.auth })).headers.get("x-uplink-pending") ?? "";
  const body = askBody();
  await postJson(app.url + "/asks", a.auth, body);
  assert.match(await hint(a), /; asks=0$/);
  await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Yes" });
  assert.match(await hint(a), /; asks=1$/);
  assert.match(await hint(b), /; asks=0$/, "another device's answer is not counted");
  const r = await call(app.url + "/asks", { headers: a.auth });
  assert.match(r.headers.get("x-uplink-pending") ?? "", /; asks=0$/, "the R17 answer that returns it shows 0");
  assert.match(await hint(a), /; asks=0$/);
  await tool(app.url, h, "POST", `asks/${body.id}/answer`, { text: "Yes, really" });
  assert.match(await hint(a), /; asks=1$/, "a replaced answer counts again");
});

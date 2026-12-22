import assert from "node:assert/strict";
import { test } from "node:test";
import { Changes } from "../src/events.ts";

test("waitFor: an already-aborted signal returns false at once", async () => {
  const c = new Changes();
  const ctl = new AbortController();
  ctl.abort();
  const started = performance.now();
  const r = await Promise.race([c.waitFor("answers", () => false, 60_000, ctl.signal), new Promise((res) => setTimeout(() => res("timeout"), 2000))]);
  assert.equal(r, false);
  assert.ok(performance.now() - started < 500);
  // Positive control: a signal aborted later also ends the wait.
  const ctl2 = new AbortController();
  const p = c.waitFor("answers", () => false, 60_000, ctl2.signal);
  setTimeout(() => ctl2.abort(), 50);
  assert.equal(await p, false);
});

test("waitFor: ready on a signal ends the wait early", async () => {
  const c = new Changes();
  let ready = false;
  const p = c.waitFor("answers", () => ready, 60_000);
  setTimeout(() => {
    ready = true;
    c.emit("answers");
  }, 50);
  assert.equal(await p, true);
});

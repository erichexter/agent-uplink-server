import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { importPublicKey, keyFp, strictBase64, verifySig } from "../src/keys.ts";
import { newKey, signText } from "./s6-helpers.ts";

// Spec 5.6 key import: only an uncompressed 65-byte P-256 point (0x04) that is on the curve.

test("a fresh uncompressed P-256 point imports; its fingerprint has the ABCD-EF12-3456-7890 form", () => {
  const k = newKey();
  assert.ok(importPublicKey(k.pub));
  assert.match(keyFp(k.pub) as string, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
});

test("refused: a compressed point, a point off the curve, a wrong length, non-canonical base64, a P-384 key", () => {
  const raw = Buffer.from(newKey().pub, "base64");
  const compressed = Buffer.concat([Buffer.from([2 + ((raw[64] as number) & 1)]), raw.subarray(1, 33)]);
  assert.equal(importPublicKey(compressed.toString("base64")), null, "33-byte compressed point");
  const prefix3 = Buffer.from(raw);
  prefix3[0] = 0x03;
  assert.equal(importPublicKey(prefix3.toString("base64")), null, "65 bytes without the 0x04 prefix");
  const off = Buffer.from(raw);
  off[64] = (off[64] as number) ^ 1; // y changed: not on the curve
  assert.equal(importPublicKey(off.toString("base64")), null, "off the curve");
  assert.equal(importPublicKey(raw.subarray(0, 64).toString("base64")), null, "64 bytes");
  // The hybrid form (0x06 / 0x07 + x + y) is 65 bytes and OpenSSL accepts it; only 0x04 is the wire form.
  const hybrid = Buffer.from(raw);
  hybrid[0] = 0x06 | ((raw[64] as number) & 1);
  assert.equal(importPublicKey(hybrid.toString("base64")), null, "hybrid point");
  assert.equal(importPublicKey(raw.toString("base64url")), null, "base64url is not the wire form");
  assert.equal(importPublicKey(raw.toString("base64") + "\n"), null);
  assert.deepEqual(strictBase64("QQ=="), Buffer.from("A"));
  assert.equal(strictBase64("QR=="), null, "non-canonical padding bits");
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const p384 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  assert.equal(importPublicKey(p384.toString("base64")), null);
  assert.equal(importPublicKey(undefined), null);
  assert.equal(importPublicKey(42), null);
});

test("verifySig: the right key verifies; another key, a changed text or a bad signature does not", () => {
  const k = newKey();
  const other = newKey();
  const sig = signText(k, "hello");
  assert.equal(verifySig(k.pub, "hello", sig), true);
  assert.equal(verifySig(other.pub, "hello", sig), false);
  assert.equal(verifySig(k.pub, "hellp", sig), false);
  assert.equal(verifySig(k.pub, "hello", "AAAA"), false);
  assert.equal(verifySig(k.pub, "hello", 5), false);
});

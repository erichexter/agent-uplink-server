// Device keys (spec 5.6). Wire form: standard base64 of the 65-byte X9.63 point. Import: SPKI DER = the fixed P-256
// prefix + the 65 bytes. Only an uncompressed point (0x04 prefix) that is on the curve is accepted.
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

export const SPKI_P256_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Strict standard base64: decodes and encodes back to the same text. Else null. */
export function strictBase64(text: unknown, maxLen = 4096): Buffer | null {
  if (typeof text !== "string" || text.length === 0 || text.length > maxLen || text.length % 4 !== 0 || !B64.test(text)) return null;
  const buf = Buffer.from(text, "base64");
  return buf.toString("base64") === text ? buf : null;
}

/** The public key, or null when the text is not exactly a 65-byte uncompressed P-256 point on the curve. */
export function importPublicKey(b64: unknown): KeyObject | null {
  const raw = strictBase64(b64, 200);
  if (!raw || raw.length !== 65 || raw[0] !== 0x04) return null;
  try {
    // OpenSSL refuses a point that is not on the curve when it decodes the key.
    const key = createPublicKey({ key: Buffer.concat([SPKI_P256_PREFIX, raw]), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    return key;
  } catch {
    return null;
  }
}

/** key_fp: the first 16 hex of SHA-256 of the 65 bytes, as ABCD-EF12-3456-7890. */
export function keyFp(pubB64: string | null): string | null {
  if (!pubB64) return null;
  const hex = createHash("sha256").update(Buffer.from(pubB64, "base64")).digest("hex").slice(0, 16).toUpperCase();
  return (hex.match(/.{4}/g) as string[]).join("-");
}

/** ECDSA P-256 SHA-256 over `data` with a DER signature in standard base64. False on any bad input. */
export function verifySig(pubB64: string, data: string, sigB64: unknown): boolean {
  const key = importPublicKey(pubB64);
  const sig = strictBase64(sigB64, 200);
  if (!key || !sig) return false;
  try {
    return verify("sha256", Buffer.from(data, "utf8"), { key, dsaEncoding: "der" }, sig);
  } catch {
    return false;
  }
}

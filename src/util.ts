import { randomBytes } from "node:crypto";

// Crockford base32, lower case (ids match ^<prefix>_[0-9a-z]{20}$ in the spec).
const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** prefix + "_" + 20 Crockford base32 characters (100 random bits). Spec 3.8. */
export function newId(prefix: string): string {
  const bytes = randomBytes(13); // 104 bits; we use 100
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = 0; i < 20; i++) {
    out += CROCKFORD[Number(bits & 31n)];
    bits >>= 5n;
  }
  return `${prefix}_${out}`;
}

/** Server time: ISO 8601 UTC with ms. */
export function nowIso(now: number = Date.now()): string {
  return new Date(now).toISOString();
}

export type Logger = (tag: string, message: string) => void;

/** One line per event, UTC ISO prefix (spec 3.11). Never pass secrets here. */
export const stdoutLogger: Logger = (tag, message) => {
  process.stdout.write(`${nowIso()} [${tag}] ${message}\n`);
};

export const silentLogger: Logger = () => {};

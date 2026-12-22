// RFC 8785 JSON Canonicalization Scheme (JCS), a small encoder with no dependency.
// - Numbers: the ECMAScript Number-to-String rule (what JSON.stringify does for a finite number). NaN and
//   Infinity are refused. -0 becomes 0.
// - Strings: the ECMAScript JSON.stringify string rule. A lone surrogate is refused (I-JSON, RFC 7493).
// - Object members sorted by their names as arrays of UTF-16 code units (JavaScript's default string order).
// - No whitespace. Arrays keep their order. `undefined` members are refused, so a caller cannot drop a field
//   by accident (the audit chain and content_sha256 include their nulls).

export class JcsError extends Error {}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function str(s: string): string {
  if (LONE_SURROGATE.test(s)) throw new JcsError("lone surrogate in a string");
  return JSON.stringify(s);
}

function compareUtf16(a: string, b: string): number {
  // The default < on strings compares UTF-16 code units, which is the order RFC 8785 3.2.3 asks for.
  return a < b ? -1 : a > b ? 1 : 0;
}

export function jcs(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new JcsError("a number must be finite");
      return JSON.stringify(value); // -0 -> "0"
    case "string":
      return str(value);
    case "object": {
      if (Array.isArray(value)) return "[" + value.map((v) => jcs(v)).join(",") + "]";
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort(compareUtf16);
      const parts: string[] = [];
      for (const k of keys) {
        const v = obj[k];
        if (v === undefined) throw new JcsError(`member ${JSON.stringify(k)} is undefined`);
        parts.push(str(k) + ":" + jcs(v));
      }
      return "{" + parts.join(",") + "}";
    }
    default:
      throw new JcsError(`cannot canonicalize a ${typeof value}`);
  }
}

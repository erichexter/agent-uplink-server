import assert from "node:assert/strict";
import { test } from "node:test";
import { jcs, JcsError } from "../src/jcs.ts";

// RFC 8785 (JCS): the examples of the RFC.

test("RFC 8785 3.2.2: the main example (numbers, string escapes, literals, member order)", () => {
  const input = JSON.parse(
    '{"numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001], ' +
      '"string": "\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/", "literals": [null, true, false]}',
  );
  assert.equal(jcs(input), '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
});

test("RFC 8785 3.2.3: members sorted by UTF-16 code units (an emoji's surrogate sorts before U+FB33)", () => {
  const input = JSON.parse(
    '{"\\u20ac": "Euro Sign", "\\r": "Carriage Return", "\\ufb33": "Hebrew Letter Dalet With Dagesh", "1": "One", ' +
      '"\\ud83d\\ude00": "Emoji: Grinning Face", "\\u0080": "Control", "\\u00f6": "Latin Small Letter O With Diaeresis"}',
  );
  const out = jcs(input);
  assert.equal(
    out,
    '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis",' +
      '"\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}',
  );
});

// RFC 8785 Appendix B: IEEE 754 bit patterns and their JCS text.
const NUMBERS: [string, string][] = [
  ["0000000000000000", "0"], ["8000000000000000", "0"], ["0000000000000001", "5e-324"], ["8000000000000001", "-5e-324"],
  ["7fefffffffffffff", "1.7976931348623157e+308"], ["ffefffffffffffff", "-1.7976931348623157e+308"],
  ["4340000000000000", "9007199254740992"], ["c340000000000000", "-9007199254740992"], ["4430000000000000", "295147905179352830000"],
  ["44b52d02c7e14af5", "9.999999999999997e+22"], ["44b52d02c7e14af6", "1e+23"], ["44b52d02c7e14af7", "1.0000000000000001e+23"],
  ["444b1ae4d6e2ef4e", "999999999999999700000"], ["444b1ae4d6e2ef4f", "999999999999999900000"], ["444b1ae4d6e2ef50", "1e+21"],
  ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"], ["3eb0c6f7a0b5ed8d", "0.000001"], ["41b3de4355555553", "333333333.3333332"],
  ["41b3de4355555554", "333333333.33333325"], ["41b3de4355555555", "333333333.3333333"], ["41b3de4355555556", "333333333.3333334"],
  ["41b3de4355555557", "333333333.33333343"], ["becbf647612f3696", "-0.0000033333333333333333"], ["43143ff3c1cb0959", "1424953923781206.2"],
];

test("RFC 8785 Appendix B: every number vector", () => {
  assert.equal(NUMBERS.length, 24);
  for (const [hex, want] of NUMBERS) {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setBigUint64(0, BigInt(`0x${hex}`));
    assert.equal(jcs(dv.getFloat64(0)), want, hex);
  }
});

test("JCS refuses NaN, Infinity, a lone surrogate and an undefined member", () => {
  assert.throws(() => jcs(Number.NaN), JcsError);
  assert.throws(() => jcs(Number.POSITIVE_INFINITY), JcsError);
  assert.throws(() => jcs("\ud83d"), JcsError);
  assert.throws(() => jcs({ ["\udc00"]: 1 }), JcsError);
  assert.throws(() => jcs({ a: undefined }), JcsError);
  assert.equal(jcs({ b: [1, { d: null, c: "x" }], a: true }), '{"a":true,"b":[1,{"c":"x","d":null}]}');
});

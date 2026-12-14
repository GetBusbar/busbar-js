// The single-pass decoder, the stringifier and the Count/integer fast paths must agree with
// the code they replaced. The replaced functions are kept here, verbatim, as oracles.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { exactOperations } from "../scripts/exact.mjs";

const require = createRequire(import.meta.url);
const { isLosslessNumber, LosslessNumber, parse, stringify } = require("lossless-json");
const runtime = require("../dist/runtime-exact.gen.js");
const counts = require("../dist/runtime-counts.gen.js");

// ---- oracles: the previous implementations ----------------------------------------------
const _MIN_I128 = -(1n << 127n);
const _MAX_I128 = (1n << 127n) - 1n;
function oldCountFromDecimal(text) {
  if (typeof text !== "string") throw new TypeError("Count requires decimal text before numeric conversion");
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new TypeError("Count must be decimal JSON number text");
  const digits = (match[2] + (match[3] ?? "")).replace(/^0+/, "");
  if (!digits) return "0";
  const exponentText = match[4] ?? "0";
  if (exponentText.replace(/^[+-]?0*/, "").length > 8)
    throw new RangeError("Count is outside the exact scale-6 range");
  const shift = 6 + Number(exponentText) - (match[3]?.length ?? 0);
  let scaled;
  if (shift < 0) {
    const end = digits.length + shift;
    if (end < 0 || /[1-9]/.test(digits.slice(end)))
      throw new RangeError("Count has more than six decimal places");
    scaled = digits.slice(0, end) || "0";
  } else {
    if (digits.length + shift > 39)
      throw new RangeError("Count is outside the exact scale-6 range");
    scaled = digits + "0".repeat(shift);
  }
  if (scaled.length > 39) throw new RangeError("Count is outside the exact scale-6 range");
  const mantissa = BigInt((match[1] || "") + scaled);
  if (mantissa < _MIN_I128 || mantissa > _MAX_I128)
    throw new RangeError("Count is outside the exact scale-6 range");
  return text;
}
const _U64_MAX = (1n << 64n) - 1n;
const _I64_MIN = -(1n << 63n);
const _I64_MAX = (1n << 63n) - 1n;
function oldIntegerFromDecimal(text, format = "uint64") {
  if (typeof text !== "string") throw new TypeError("Exact integer requires decimal text");
  if (!["uint64", "int64", "uint"].includes(format)) throw new TypeError("Unknown exact integer format");
  if (!/^-?(0|[1-9]\d*)$/.test(text)) throw new TypeError("Exact integer requires an integer token, not a decimal or exponent");
  if (format !== "uint" && text.replace(/^-/, "").length > 20) throw new RangeError("Integer exceeds declared 64-bit range");
  const value = format === "uint" ? 0n : BigInt(text);
  if (format !== "int64" && (value < 0n || text.startsWith("-"))) throw new RangeError("Unsigned integer cannot be negative");
  if (format === "uint64" && value > _U64_MAX) throw new RangeError("Integer exceeds u64");
  if (format === "int64" && (value < _I64_MIN || value > _I64_MAX)) throw new RangeError("Integer exceeds i64");
  return text;
}
function oldWalk(value, plan, mode) {
  if (value === undefined && mode !== "response" && mode !== "wire") return undefined;
  if (plan?.raw && mode === "response" && !plan.fields && !plan.items && !plan.values && !plan.alternatives) return value;
  if (value === null && plan?.nullable) return null;
  if (plan?.alternatives) {
    let failure;
    for (const variant of plan.alternatives) {
      try { return oldWalk(value, variant, mode); } catch (error) { failure = error; }
    }
    throw failure ?? new TypeError("No matching alternative in exact plan");
  }
  if (plan?.kind) {
    const token = isLosslessNumber(value);
    if (mode === "response" || mode === "wire") {
      if (!token && !(plan.allowString && typeof value === "string")) throw new TypeError("Exact response requires the original numeric token");
    } else if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new TypeError("Use decimal text or parseExactJson before binary64 conversion");
    }
    const text = token ? value.value : typeof value === "string" || typeof value === "number" || typeof value === "bigint" ? String(value) : undefined;
    if (text === undefined) throw new TypeError("Invalid exact numeric value");
    if (plan.kind === "count") oldCountFromDecimal(text);
    else oldIntegerFromDecimal(text, plan.format);
    if (mode === "body") return plan.allowString && typeof value === "string" ? value : new LosslessNumber(text);
    return text;
  }
  if (isLosslessNumber(value)) return mode === "response" ? Number(value.value) : mode === "url" ? value.value : value;
  if (typeof value === "bigint" && mode === "url") return value.toString();
  if (typeof value === "number" && (mode === "body" || mode === "url") && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new TypeError("Use parseExactJson for numeric tokens outside the safe binary64 integer range");
  if (mode !== "response" && value !== null && typeof value === "object" && typeof value.toJSON === "function")
    return oldWalk(value.toJSON(), plan, mode);
  if (Array.isArray(value)) return value.map(item => oldWalk(item, plan?.items, mode));
  if (value !== null && typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) Object.defineProperty(result, key, {
      value: oldWalk(item, plan?.fields && Object.hasOwn(plan.fields, key) ? plan.fields[key] : plan?.values, mode),
      enumerable: true, writable: true, configurable: true,
    });
    return result;
  }
  return value;
}

// ---- exact comparison: values, prototypes, own key order and descriptors, or the error ---
function same(actual, expected, path = "$") {
  if (typeof actual !== typeof expected) assert.fail(`${path}: ${typeof actual} vs ${typeof expected}`);
  if (actual === null || typeof actual !== "object") {
    assert(Object.is(actual, expected), `${path}: ${String(actual)} vs ${String(expected)}`);
    return;
  }
  assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${path}: prototype`);
  assert.equal(Array.isArray(actual), Array.isArray(expected), `${path}: array`);
  const keys = Reflect.ownKeys(actual);
  assert.deepEqual(keys, Reflect.ownKeys(expected), `${path}: keys`);
  for (const key of keys) {
    const a = Object.getOwnPropertyDescriptor(actual, key);
    const b = Object.getOwnPropertyDescriptor(expected, key);
    assert.deepEqual([a.enumerable, a.writable, a.configurable, "get" in a], [b.enumerable, b.writable, b.configurable, "get" in b], `${path}.${String(key)}: descriptor`);
    same(a.value, b.value, `${path}.${String(key)}`);
  }
}
function outcome(run) {
  try { return { value: run() }; } catch (error) { return { error }; }
}
function sameOutcome(actual, expected, label) {
  const a = outcome(actual);
  const b = outcome(expected);
  if ("error" in b) {
    assert("error" in a, `${label}: expected ${b.error}, got a value`);
    assert.equal(a.error?.constructor, b.error?.constructor, `${label}: error type`);
    assert.equal(a.error?.message, b.error?.message, `${label}: error message`);
  } else {
    assert(!("error" in a), `${label}: unexpected ${a.error}`);
    same(a.value, b.value, label);
  }
}

// ---- deterministic generators ------------------------------------------------------------
function random(seed) {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}
const NUMBERS = ["0", "-0", "1", "-1", "27", "0.5", "-0.5", "27.5", "0.000001", "0.0000001", "1.0", "1e0", "1E+2", "1e-7", "2.5e3", "12e-1",
  "9007199254740993", "18446744073709551615", "18446744073709551616", "-9223372036854775808", "-9223372036854775809", "99999999999999999999",
  "170141183460469231731687303715884.105727", "170141183460469231731687303715884.105728", "-170141183460469231731687303715884.105728",
  "12345678901234567890123456789012", "123456789012345678901234567890123", "1234567890123456789012345678901234.5", "1e32", "1e33", "1e-6", "1e999999999",
  "100000000000000000000000000000000.000000", "0.0000000", "1.000000000"];
const BAD_NUMBERS = ["00", "01", "1.", ".5", "-", "1e", "1e+", "+1", "0x10", "-a", "1.e5"];
const number = rand => rand() < 0.03 ? BAD_NUMBERS[Math.floor(rand() * BAD_NUMBERS.length)] : NUMBERS[Math.floor(rand() * NUMBERS.length)];
const STRINGS = ["", "a", "plain", "a rather longer string value", "quote\"inside", "back\\slash", "line\nfeed", "tab\tchar", "\u0001", "\u001f", "\u007f",
  "é", "日本語のテキスト", "😀 surrogate pair", "\ud800 lone", "lone \udc00", "slash/", "__proto__", "constructor", "toString", "0", "1", "length"];
const KEYS = ["id", "name", "value", "count", "__proto__", "constructor", "toString", "hasOwnProperty", "0", "10", "1", "", "a b", "é", "q\"uote", "line\n", "😀"];

function encodeString(rand, text) {
  // Mix of escape spellings the server could emit, all decoding to the same text.
  let out = "\"";
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (ch === "\"" || ch === "\\") out += "\\" + ch;
    else if (code < 0x20) out += rand() < 0.5 ? JSON.stringify(ch).slice(1, -1) : "\\u" + code.toString(16).padStart(4, "0");
    else if (rand() < 0.05) for (const unit of ch.split("")) out += "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")[rand() < 0.5 ? "toUpperCase" : "toLowerCase"]();
    else if (ch === "/" && rand() < 0.5) out += "\\/";
    else out += ch;
  }
  return out + "\"";
}
const ws = rand => [" ", "", "", "\n", "\t", "\r\n  "][Math.floor(rand() * 6)];
function document(rand, plan, depth = 0) {
  const r = rand();
  if (plan?.kind && r < 0.85) {
    if (plan.allowString && rand() < 0.3) return JSON.stringify(number(rand));
    return number(rand);
  }
  if (plan?.nullable && r < 0.1) return "null";
  if (plan?.items || (depth < 3 && r < 0.15)) {
    const n = Math.floor(rand() * 4);
    return `[${ws(rand)}${Array.from({ length: n }, () => document(rand, plan?.items, depth + 1)).join(`${ws(rand)},${ws(rand)}`)}${ws(rand)}]`;
  }
  if (plan?.fields || plan?.values || (depth < 3 && r < 0.35)) {
    const names = Object.keys(plan?.fields ?? {});
    const chosen = names.filter(() => rand() < 0.8);
    if (rand() < 0.3) chosen.reverse();
    while (rand() < 0.3) chosen.push(KEYS[Math.floor(rand() * KEYS.length)]);
    if (chosen.length && rand() < 0.05) chosen.push(chosen[0]); // duplicate key
    const members = chosen.map(name => {
      const child = plan?.fields && Object.hasOwn(plan.fields, name) ? plan.fields[name] : plan?.values;
      return `${encodeString(rand, name)}${ws(rand)}:${ws(rand)}${document(rand, child, depth + 1)}`;
    });
    return `{${ws(rand)}${members.join(`${ws(rand)},${ws(rand)}`)}${ws(rand)}}`;
  }
  if (r < 0.55) return number(rand);
  if (r < 0.85) return encodeString(rand, STRINGS[Math.floor(rand() * STRINGS.length)]);
  return ["true", "false", "null"][Math.floor(rand() * 3)];
}
function mutate(rand, text) {
  const at = Math.floor(rand() * (text.length + 1));
  const r = rand();
  if (r < 0.25) return text.slice(0, at);
  if (r < 0.5) return text.slice(0, at) + text.slice(at + 1);
  const junk = [",", "}", "]", "\"", "\\", ":", "1", "-", "e", " ", "\u0000", "x", "nul", "\uFEFF"];
  return text.slice(0, at) + junk[Math.floor(rand() * junk.length)] + text.slice(at);
}

const spec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url)));
const operations = [...exactOperations(spec).values()];
const responsePlans = operations.flatMap(operation => Object.values(operation.responses));
const syntheticPlans = [
  undefined, {}, { raw: true }, { values: {} }, { values: { raw: true } }, { items: { kind: "count" } },
  { fields: { value: { alternatives: [{ kind: "integer", format: "uint64" }, { kind: "count", allowString: true }] } } },
  { fields: { value: { alternatives: [{ fields: { a: { kind: "integer", format: "int64" } } }, { raw: true }], nullable: true } }, values: { raw: true } },
  { raw: true, items: { raw: true }, nullable: true },
  { fields: { id: { kind: "integer", format: "uint" }, name: {}, nested: { fields: { count: { kind: "count", nullable: true } }, values: { raw: true } } } },
  { fields: { ["__proto__"]: { kind: "integer", format: "uint64" }, constructor: { kind: "count" } } },
];

export function registerFastPathTests() {
  test("single-pass response decoding matches parse + walk on generated and broken documents", () => {
    const plans = [...syntheticPlans, ...responsePlans];
    const rand = random(1);
    let checked = 0;
    let decoded = 0;
    for (let round = 0; round < 6; round++) for (const plan of plans) {
      const text = document(rand, plan);
      for (const candidate of [text, mutate(rand, text), mutate(rand, mutate(rand, text))]) {
        sameOutcome(() => runtime.parseExactResponse(candidate, plan), () => oldWalk(parse(candidate), plan, "response"), `${JSON.stringify(plan)?.slice(0, 80)} ${candidate.slice(0, 120)}`);
        checked++;
        if ("value" in outcome(() => runtime.parseExactResponse(candidate, plan))) decoded++;
      }
    }
    assert(checked > 5000);
    assert(decoded > checked / 5, `only ${decoded} of ${checked} documents decoded`);
  });

  test("single-pass parseExactJson matches lossless-json parse", () => {
    const rand = random(2);
    for (let i = 0; i < 3000; i++) {
      const text = document(rand, undefined);
      for (const candidate of [text, mutate(rand, text)]) sameOutcome(() => runtime.parseExactJson(candidate), () => parse(candidate), candidate.slice(0, 120));
    }
    for (const odd of [1, null, undefined, {}, new String("{\"a\":1}"), "", " ", "\uFEFF{}", "{}x", "[1,]", "{\"a\":1,}", "{\"a\" 1}", "\"\\u12\"", "\"\\x\"", "\"a", "[", "{", "nulls", "-01"])
      sameOutcome(() => runtime.parseExactJson(odd), () => parse(odd), String(odd));
    // Duplicate keys: lossless-json keeps equal duplicates and refuses different ones.
    for (const text of ['{"a":1,"a":1}', '{"a":1,"a":2}', '{"a":{"b":[1]},"a":{"b":[1]}}', '{"__proto__":1,"__proto__":1}'])
      sameOutcome(() => runtime.parseExactJson(text), () => parse(text), text);
  });

  test("parseExactJson enforces the same nesting limit for primitive and boxed strings", () => {
    const allowed = "[".repeat(1024) + "]".repeat(1024);
    const tooDeep = "[".repeat(1025) + "]".repeat(1025);
    const overrideValueOf = value => Object.defineProperty(value, "valueOf", {
      value() { assert.fail("the parser called the boxed string's valueOf"); },
    });
    const foreignString = text => runInNewContext("new String(text)", { text });
    for (const wrap of [
      String, text => new String(text), foreignString,
      text => overrideValueOf(new String(text)),
      text => overrideValueOf(foreignString(text)),
    ]) {
      assert.deepEqual(runtime.parseExactJson(wrap("[]")), []);
      assert.deepEqual(runtime.parseExactJson(wrap('{"a":1,"a":1}')), parse('{"a":1,"a":1}'));
      assert.doesNotThrow(() => runtime.parseExactJson(wrap(allowed)));
      assert.throws(() => runtime.parseExactJson(wrap(tooDeep)), {
        name: "SyntaxError",
        message: "JSON nesting depth exceeds limit",
      });
    }
  });

  test("an extended Object.prototype changes nothing, and setters run only as before", () => {
    const seen = [];
    Object.defineProperty(Object.prototype, "polluted", { configurable: true, set(value) { seen.push(value); }, get() { return "inherited"; } });
    try {
      for (const plan of [undefined, { fields: { polluted: { kind: "integer", format: "uint64" } } }, { raw: true }]) {
        const text = '{"polluted":1,"other":{"polluted":2}}';
        seen.length = 0;
        sameOutcome(() => runtime.parseExactResponse(text, plan), () => oldWalk(parse(text), plan, "response"), "polluted");
        // The oracle ran lossless-json once; the fast path must not have added calls.
        assert.equal(seen.length % 2, 0);
        const calls = seen.length / 2;
        seen.length = 0;
        runtime.parseExactResponse(text, plan);
        assert.equal(seen.length, calls);
      }
    } finally {
      delete Object.prototype.polluted;
    }
  });

  test("stringifyExactJson matches lossless-json stringify", () => {
    const rand = random(3);
    const values = [undefined, null, true, false, 0, -0, 1.5, NaN, Infinity, -Infinity, 1e21, 5e-324, 2 ** 53, 9007199254740993n, -1n,
      new LosslessNumber("1.0"), new LosslessNumber("-9223372036854775808"), new Date(0), new Date(NaN), new Number(5), new String("ab"), new Boolean(false),
      Symbol("s"), () => 1, [], {}, [undefined, () => 1, Symbol("x"), null], { a: undefined, b: () => 1, c: Symbol("y"), d: null },
      { toJSON: () => undefined }, { toJSON: () => ({ big: 1n }) }, [{ toJSON: () => "x" }], [1, 2],
      new Map([[1, 2]]), new Set([1]), Object.create(null), Object.create({ inherited: 1 }), { [Symbol("k")]: 1, visible: 2 }, [, 1, , 2], "\ud800", "a\u2028b"];
    for (const string of STRINGS) values.push(string, { [string]: string }, [string]);
    for (let i = 0; i < 2000; i++) {
      const parsed = outcome(() => parse(document(rand, undefined)));
      if ("value" in parsed) values.push(parsed.value);
    }
    for (const value of values) sameOutcome(() => runtime.stringifyExactJson(value), () => {
      const text = stringify(value);
      if (typeof text !== "string") throw new TypeError("Expected a JSON value");
      return text;
    }, String(typeof value === "symbol" ? "symbol" : JSON.stringify(value, (_, v) => typeof v === "bigint" ? `${v}n` : v)).slice(0, 80));
  });

  test("request body encoding matches walk + stringify", () => {
    const plans = operations.filter(operation => operation.body).map(operation => operation.body);
    const rand = random(4);
    const fields = plan => plan?.fields ?? {};
    const sample = (plan, depth = 0) => {
      if (plan?.selectHeader) plan = plan.absent;
      if (plan?.kind) return [NUMBERS[Math.floor(rand() * NUMBERS.length)], 7, 2 ** 53, -3, 1n << 70n, new LosslessNumber("12"), null][Math.floor(rand() * 7)];
      if (plan?.items || (depth < 2 && rand() < 0.1)) return Array.from({ length: Math.floor(rand() * 3) }, () => sample(plan?.items, depth + 1));
      if (Object.keys(fields(plan)).length || (depth < 2 && rand() < 0.2)) {
        const value = {};
        for (const name of Object.keys(fields(plan))) if (rand() < 0.7) value[name] = sample(plan.fields[name], depth + 1);
        if (rand() < 0.2) value.extra = { when: new Date(0), n: 1.5, big: 5n, u: undefined };
        return value;
      }
      return [1, "s", true, null, 1.5, undefined, new LosslessNumber("1e0")][Math.floor(rand() * 7)];
    };
    let checked = 0;
    for (let round = 0; round < 20; round++) for (const plan of plans) {
      const value = sample(plan);
      const serializer = runtime.prepareExactRequest({}, { responses: {}, jsonBody: true, body: plan }).bodySerializer;
      const selected = plan.selectHeader ? plan.absent : plan;
      sameOutcome(() => serializer(value), () => {
        const text = stringify(oldWalk(value, selected, "body"));
        if (typeof text !== "string") throw new TypeError("Expected a JSON value");
        return text;
      }, JSON.stringify(value, (_, v) => typeof v === "bigint" ? `${v}n` : v)?.slice(0, 100));
      checked++;
    }
    assert(checked > 100);
  });

  test("Count and integer fast paths match the full checks", () => {
    const rand = random(5);
    const inputs = [...NUMBERS, ...BAD_NUMBERS, 5, null, undefined, 5n, "", " 1", "1 ", "٣"];
    for (let i = 0; i < 4000; i++) {
      const digits = n => Array.from({ length: n }, () => Math.floor(rand() * 10)).join("");
      const integer = rand() < 0.2 ? "0" : String(1 + Math.floor(rand() * 9)) + digits(Math.floor(rand() * 40));
      const fraction = rand() < 0.5 ? "" : "." + digits(1 + Math.floor(rand() * 9));
      const exponent = rand() < 0.8 ? "" : "e" + ["", "+", "-"][Math.floor(rand() * 3)] + digits(1 + Math.floor(rand() * 3));
      inputs.push((rand() < 0.3 ? "-" : "") + integer + fraction + exponent);
    }
    for (const text of inputs) {
      sameOutcome(() => counts.countFromDecimal(text), () => oldCountFromDecimal(text), `count ${String(text)}`);
      for (const format of [undefined, "uint64", "int64", "uint", "u32", null])
        sameOutcome(() => runtime.integerFromDecimal(text, format), () => oldIntegerFromDecimal(text, format), `integer ${String(text)} ${format}`);
    }
  });
}

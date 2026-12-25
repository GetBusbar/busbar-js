// Generated from runtime/exact.ts by scripts/generate.mjs.
import { isLosslessNumber, LosslessNumber, parse } from "lossless-json";
import { createClient, createConfig, jsonBodySerializer } from "@hey-api/client-fetch";
import type { Config, RequestResult } from "@hey-api/client-fetch";
import { countFromDecimal } from "./runtime-counts.gen";
import { normalizeHeaders } from "./runtime-headers.gen";

const _U64_MAX = "18446744073709551615";
const _I64_MIN = "-9223372036854775808";
const _I64_MAX = "9223372036854775807";
const _INTEGER_TOKEN = /^-?(0|[1-9]\d*)$/;
const _URL_FIELDS = ["path", "query"] as const;
const _standardBodySerializerSource = Function.prototype.toString.call(jsonBodySerializer.bodySerializer);
const _defaultQuerySerializer = createConfig().querySerializer as (query: Record<string, unknown>) => string;
const _standardQuerySerializerSource = Function.prototype.toString.call(_defaultQuerySerializer);
const _buildUrl = createClient().buildUrl;

export type ExactInteger = string;
export interface ExactPlan {
  kind?: "integer" | "count";
  format?: "uint64" | "int64" | "uint";
  nullable?: boolean;
  raw?: boolean;
  allowString?: boolean;
  alternatives?: ExactPlan[];
  fields?: Record<string, ExactPlan>;
  items?: ExactPlan;
  values?: ExactPlan;
}
export interface ExactRootType {
  type: "object" | "array";
  nullable?: boolean;
}
export interface WaitQuerySpec {
  integer?: boolean;
  min?: number;
  max?: number;
}
export interface ExactOperation {
  responses: Record<string, ExactPlan>;
  rootTypes?: Record<string, ExactRootType>;
  bodylessStatuses?: number[];
  jsonOrTextStatuses?: number[];
  textErrorStatuses?: number[];
  textSuccess?: Record<number, string[] | null>;
  streamStatuses?: number[];
  waitQuery?: boolean | WaitQuerySpec;
  instanceEdit?: boolean;
  jsonBody?: boolean;
  body?: ExactPlan;
  query?: ExactPlan;
  path?: ExactPlan;
}

// Single-pass decoding. parse() followed by walk() builds every response twice, and
// lossless-json's parser grows each string one character at a time. The fast functions below
// parse the text once and apply the plan as they go. They return a value only where
// parse + walk would return an equal one. On anything else (a syntax error, a duplicate key,
// a plan refusal, a non-string input) they throw, and the caller runs parse + walk, which then
// produces the original value or error. Nothing here calls user code, so the module-level
// cursor cannot be re-entered.
const MAX_JSON_DEPTH = 1024;
const MAX_FALLBACK_STRING_CHARS = 2 * 1024 * 1024;
const _BAIL = { bail: true };
const _hasOwn = Object.prototype.hasOwnProperty;
let _text = "";
let _at = 0;

function fastSkip(): number {
  let c = _text.charCodeAt(_at);
  while (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) c = _text.charCodeAt(++_at);
  return c;
}

function fastString(key = false): string {
  const text = _text;
  const start = _at;
  let escaped = false;
  let c = text.charCodeAt(++_at);
  while (c !== 0x22) {
    if (c === 0x5c) { escaped = true; _at++; }
    else if (!(c >= 0x20)) throw _BAIL; // control character, or NaN at the end of input
    c = text.charCodeAt(++_at);
  }
  _at++;
  // JSON.parse validates escapes exactly as lossless-json does. A long slice of a value would
  // keep the whole response text alive as long as the value lives, so long values are copied
  // (JSON.parse returns a fresh string). Short slices are copies anyway, and V8 interns
  // property keys into their own strings, so keys are sliced.
  if (escaped || (!key && _at - start > 14)) return JSON.parse(text.slice(start, _at));
  return text.slice(start + 1, _at - 1);
}

// The key last seen at each position of an object, per parse. Arrays of records repeat their
// keys, so the next key is usually the same text; comparing in place skips building and
// hashing a new key string. Cleared after every parse so no response text is retained.
const _KEY_SLOTS = 32;
const _recentKeys: Array<string | undefined> = new Array(_KEY_SLOTS).fill(undefined);

function fastKey(slot: number): string {
  const text = _text;
  const recent = slot < _KEY_SLOTS ? _recentKeys[slot] : undefined;
  if (recent !== undefined && text.charCodeAt(_at + 1 + recent.length) === 0x22 && text.startsWith(recent, _at + 1)) {
    _at += recent.length + 2;
    return recent;
  }
  const start = _at;
  const key = fastString(true);
  // Only a key spelled without escapes can be compared to raw text later.
  if (slot < _KEY_SLOTS && _at - start === key.length + 2) _recentKeys[slot] = key;
  return key;
}

function fastDigits(c: number): number {
  if (!(c >= 0x30 && c <= 0x39)) throw _BAIL;
  do c = _text.charCodeAt(++_at); while (c >= 0x30 && c <= 0x39);
  return c;
}

function detachNumber(text: string): string {
  // V8 copies short substrings. Parse long ASCII tokens as strings to allocate
  // independent storage without requiring a Node-specific Buffer in the SDK.
  return text.length <= 12 ? text : JSON.parse(`"${text}"`);
}

function losslessNumber(text: string): LosslessNumber {
  return new LosslessNumber(detachNumber(text));
}

function checkDepth(depth: number, c: number): void {
  if (depth >= MAX_JSON_DEPTH && (c === 0x7b || c === 0x5b)) throw new JsonNestingError();
}

class JsonNestingError extends SyntaxError {
  constructor() {
    super("JSON nesting depth exceeds limit");
  }
}

class FallbackParserLimitError extends RangeError {
  constructor() {
    super("JSON string length exceeds fallback parser limit");
  }
}

function unboxString(value: unknown): unknown {
  if (typeof value === "object" && value !== null) {
    try { return String.prototype.valueOf.call(value); } catch { /* no String internal slot */ }
  }
  return value;
}

function parseBounded(value: unknown, lastDuplicateWins = false): unknown {
  const text = unboxString(value);
  if (typeof text !== "string") return parse(text as string);
  // The slow parser also recurses and grows each string one character at a time.
  // Scan nesting and total string-token length before calling it.
  let depth = 0;
  let quoted = false;
  let stringChars = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (quoted) {
      if (c === 0x5c) {
        i++;
        stringChars++;
      } else if (c === 0x22) {
        quoted = false;
      } else {
        stringChars++;
      }
      if (stringChars > MAX_FALLBACK_STRING_CHARS) {
        throw new FallbackParserLimitError();
      }
    } else if (c === 0x22) {
      quoted = true;
    } else {
      checkDepth(depth, c);
      if (c === 0x7b || c === 0x5b) depth++;
      else if (c === 0x7d || c === 0x5d) depth = Math.max(0, depth - 1);
    }
  }
  return parse(text, null, {
    parseNumber: losslessNumber,
    ...(lastDuplicateWins ? { onDuplicateKey: ({ newValue }: { newValue: unknown }) => newValue } : {}),
  });
}

/** The JSON number token at the cursor, with lossless-json's grammar. */
function fastNumber(c: number): string {
  const start = _at;
  if (c === 0x2d) c = _text.charCodeAt(++_at);
  if (c === 0x30) c = _text.charCodeAt(++_at);
  else if (c >= 0x31 && c <= 0x39) c = fastDigits(c);
  else throw _BAIL;
  if (c === 0x2e) c = fastDigits(_text.charCodeAt(++_at));
  if (c === 0x65 || c === 0x45) {
    c = _text.charCodeAt(++_at);
    if (c === 0x2b || c === 0x2d) c = _text.charCodeAt(++_at);
    fastDigits(c);
  }
  return _text.slice(start, _at);
}

function fastKeyword(c: number): boolean | null {
  const text = _text;
  if (c === 0x74 && text.startsWith("true", _at)) { _at += 4; return true; }
  if (c === 0x66 && text.startsWith("false", _at)) { _at += 5; return false; }
  if (c === 0x6e && text.startsWith("null", _at)) { _at += 4; return null; }
  throw _BAIL;
}

function isSafeInheritedObjectKey(key: string): boolean {
  if (key === "__proto__") return true;
  const desc = Object.getOwnPropertyDescriptor(Object.prototype, key);
  return Boolean(desc && "value" in desc && desc.writable);
}

/** Exactly lossless-json's parse() of the value at the cursor (duplicate keys bail unless lastDuplicateWins). */
function fastLossless(depth = 0, c = fastSkip(), lastDuplicateWins = false): unknown {
  checkDepth(depth, c);
  if (c === 0x22) return fastString();
  if (c === 0x7b) {
    const object: Record<string, unknown> = {};
    let slot = 0;
    _at++;
    c = fastSkip();
    if (c !== 0x7d) for (;;) {
      if (c !== 0x22) throw _BAIL;
      const key = fastKey(slot++);
      if (fastSkip() !== 0x3a) throw _BAIL;
      _at++;
      const value = fastLossless(depth + 1, fastSkip(), lastDuplicateWins);
      // A duplicate bails unless lastDuplicateWins is set. An inherited key whose Object.prototype
      // descriptor is a writable data property (such as constructor or toString) or __proto__ is
      // safely defined as an own data property; inherited accessors or non-writable properties bail.
      if (key in object) {
        if (!_hasOwn.call(object, key)) {
          if (!isSafeInheritedObjectKey(key)) throw _BAIL;
          Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
        } else if (lastDuplicateWins) {
          if (key === "__proto__") {
            Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
          } else object[key] = value;
        } else {
          throw _BAIL;
        }
      } else object[key] = value;
      c = fastSkip();
      if (c === 0x7d) break;
      if (c !== 0x2c) throw _BAIL;
      _at++;
      c = fastSkip();
    }
    _at++;
    return object;
  }
  if (c === 0x5b) {
    const array: unknown[] = [];
    _at++;
    if (fastSkip() !== 0x5d) for (;;) {
      array.push(fastLossless(depth + 1, fastSkip(), lastDuplicateWins));
      c = fastSkip();
      if (c === 0x5d) break;
      if (c !== 0x2c) throw _BAIL;
      _at++;
    }
    _at++;
    return array;
  }
  if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return losslessNumber(fastNumber(c));
  return fastKeyword(c);
}

// Declared field names per fields record, in declaration order. A name that could not be
// compared to raw key text (it would need escaping) is null and never matches.
const _fieldNames = new WeakMap<object, Array<string | null>>();
function fieldNames(fields: Record<string, ExactPlan>): Array<string | null> {
  let names = _fieldNames.get(fields);
  if (names === undefined) {
    names = Object.keys(fields).map(name => /^[^"\\\u0000-\u001f]+$/.test(name) ? name : null);
    _fieldNames.set(fields, names);
  }
  return names;
}

/** walk(<lossless value at the cursor>, plan, "response"), case for case. */
function fastValue(plan: ExactPlan | undefined, depth = 0): unknown {
  const c = fastSkip();
  checkDepth(depth, c);
  if (plan !== undefined) {
    if (c === 0x6e && plan.nullable) return fastKeyword(c);
    if (plan.raw && !plan.fields && !plan.items && !plan.values && !plan.alternatives) return fastLossless(depth, c);
    if (plan.alternatives) return walk(fastLossless(depth, c), plan, "response");
    if (plan.kind) {
      let text: string;
      if (c === 0x2d || (c >= 0x30 && c <= 0x39)) text = fastNumber(c);
      else if (c === 0x22 && plan.allowString) text = fastString();
      else throw _BAIL;
      if (plan.kind === "count") countFromDecimal(text);
      else integerFromDecimal(text, plan.format);
      return c === 0x22 ? text : detachNumber(text);
    }
  }
  if (c === 0x22) return fastString();
  if (c === 0x7b) {
    const fields = plan?.fields;
    const values = plan?.values;
    const names = fields ? fieldNames(fields) : undefined;
    let next = 0;
    let slot = 0;
    const result: Record<string, unknown> = {};
    _at++;
    let d = fastSkip();
    if (d !== 0x7d) for (;;) {
      if (d !== 0x22) throw _BAIL;
      // The server writes declared fields in schema order, so the key is usually the next
      // declared name (or a later one, when optional fields are omitted). Matching it in place
      // avoids building and hashing a key string, and the declared name is already interned.
      let key: string | undefined;
      if (names !== undefined) for (let j = next; j < names.length; j++) {
        const name = names[j];
        if (name !== null && _text.charCodeAt(_at + 1 + name.length) === 0x22 && _text.startsWith(name, _at + 1)) {
          key = name;
          next = j + 1;
          _at += name.length + 2;
          break;
        }
      }
      if (key === undefined) key = fastKey(slot);
      slot++;
      if (fastSkip() !== 0x3a) throw _BAIL;
      _at++;
      const value = fastValue(fields && _hasOwn.call(fields, key) ? fields[key] : values, depth + 1);
      // walk() defines each key; plain assignment is the same unless the key is already
      // present (a duplicate) or inherited. Built-in writable Object.prototype data properties
      // (constructor, toString, ...) and __proto__ are defined directly; inherited accessors or
      // non-writable properties bail to the fallback.
      if (key in result) {
        if (_hasOwn.call(result, key) || !isSafeInheritedObjectKey(key)) throw _BAIL;
        Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
      } else result[key] = value;
      d = fastSkip();
      if (d === 0x7d) break;
      if (d !== 0x2c) throw _BAIL;
      _at++;
      d = fastSkip();
    }
    _at++;
    return result;
  }
  if (c === 0x5b) {
    const items = plan?.items;
    const array: unknown[] = [];
    _at++;
    if (fastSkip() !== 0x5d) for (;;) {
      array.push(fastValue(items, depth + 1));
      const d = fastSkip();
      if (d === 0x5d) break;
      if (d !== 0x2c) throw _BAIL;
      _at++;
    }
    _at++;
    return array;
  }
  if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return Number(fastNumber(c));
  return fastKeyword(c);
}

function fastParse(text: string, plan: ExactPlan | undefined, lossless: boolean, lastDuplicateWins = false): unknown {
  if (typeof text !== "string") throw _BAIL;
  _text = text;
  _at = 0;
  try {
    const value = lossless ? fastLossless(0, fastSkip(), lastDuplicateWins) : fastValue(plan);
    fastSkip();
    if (_at !== text.length) throw _BAIL;
    return value;
  } finally {
    _text = "";
    _recentKeys.fill(undefined);
  }
}

/** Preserve original numeric tokens, including integer spelling required by settings forms. */
export function parseExactJson(value: string | String): unknown {
  const text = unboxString(value);
  if (typeof text !== "string") return parseBounded(text);
  try { return fastParse(text, undefined, true); } catch (cause) {
    if (cause instanceof JsonNestingError) throw cause;
    return parseBounded(text);
  }
}
// Strings that need no escaping are quoted directly instead of through JSON.stringify.
const _NEEDS_ESCAPE = /["\\\u0000-\u001f\ud800-\udfff]/;
function quote(text: string): string {
  return _NEEDS_ESCAPE.test(text) ? JSON.stringify(text) : `"${text}"`;
}

function jsonProperty(value: unknown, key: string): unknown {
  if (value !== null && (typeof value === "object" || typeof value === "function" || typeof value === "bigint")) {
    const hook = (value as { toJSON?: unknown }).toJSON;
    if (typeof hook === "function") return hook.call(value, key);
  }
  return value;
}

function unwrapBoxedScalar(value: unknown): { ok: true; value: number | string | boolean | bigint } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (isLosslessNumber(value) || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return undefined;
  // Probe the internal slots separately so errors from scalar coercion propagate.
  let numberBox = false;
  let stringBox = false;
  try { Number.prototype.valueOf.call(value); numberBox = true; } catch { /* no Number slot */ }
  // ToNumber (unary +) also rejects a BigInt returned by a coercion hook.
  if (numberBox) return { ok: true, value: +(value as unknown as number) };
  try { String.prototype.valueOf.call(value); stringBox = true; } catch { /* no String slot */ }
  if (stringBox) return { ok: true, value: String(value) };
  try {
    return { ok: true, value: Boolean.prototype.valueOf.call(value) };
  } catch { /* no Boolean slot */ }
  try {
    return { ok: true, value: BigInt.prototype.valueOf.call(value) };
  } catch { /* no BigInt slot */ }
}

function enterJsonObject(value: object, ancestors?: Set<object>): void {
  if (ancestors?.has(value)) throw new TypeError("Converting circular structure to JSON");
  ancestors?.add(value);
}

function stringifyLossless(value: unknown, propertyKey?: string, ancestors = new Set<object>()): string | undefined {
  if (propertyKey !== undefined) value = jsonProperty(value, propertyKey);
  if (typeof value === "string") return quote(value);
  if (typeof value === "number") return Number.isFinite(value) ? `${value}` : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null) return "null";
  const scalar = unwrapBoxedScalar(value);
  if (scalar) return stringifyLossless(scalar.value);
  if (isLosslessNumber(value)) {
    const token = value.toString();
    if (typeof token !== "string" || !/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(token)) {
      throw new TypeError("Invalid lossless JSON number");
    }
    return token;
  }
  if (typeof value === "bigint") return value.toString();
  if (value !== null && typeof value === "object") {
    enterJsonObject(value, ancestors);
    try {
      if (Array.isArray(value)) {
        const length = value.length;
        if (length === 0) return "[]";
        let text = "[";
        for (let i = 0; i < length; i++) {
          text += stringifyLossless(value[i], propertyKey === undefined ? undefined : String(i), ancestors) ?? "null";
          if (i < length - 1) text += ",";
        }
        return text + "]";
      }
      const object = value as Record<string, unknown>;
      const keys = Object.keys(object);
      if (keys.length === 0) return "{}";
      let text = "{";
      let first = true;
      for (const key of keys) {
        const serialized = stringifyLossless(object[key], propertyKey === undefined ? undefined : key, ancestors);
        if (serialized === undefined) continue;
        if (first) first = false;
        else text += ",";
        text += quote(key) + ":" + serialized;
      }
      return text + "}";
    } finally {
      ancestors.delete(value);
    }
  }
  return undefined;
}

export function stringifyExactJson(value: unknown): string {
  const text = stringifyLossless(value, "");
  if (typeof text !== "string") throw new TypeError("Expected a JSON value");
  return text;
}

export function integerFromDecimal(text: string, format: ExactPlan["format"] = "uint64"): ExactInteger {
  if (typeof text !== "string") throw new TypeError("Exact integer requires decimal text");
  if (format !== "uint64" && format !== "int64" && format !== "uint") throw new TypeError("Unknown exact integer format");
  if (!_INTEGER_TOKEN.test(text)) throw new TypeError("Exact integer requires an integer token, not a decimal or exponent");
  const negative = text.charCodeAt(0) === 0x2d;
  const digits = negative ? text.length - 1 : text.length;
  if (format !== "uint" && digits > 20) throw new RangeError("Integer exceeds declared 64-bit range");
  if (format !== "int64" && negative) throw new RangeError("Unsigned integer cannot be negative");
  // At equal width the ASCII digits compare in magnitude order, also after a common minus sign.
  if (format === "uint64" && digits === 20 && text > _U64_MAX) throw new RangeError("Integer exceeds u64");
  if (format === "int64" && (digits > 19 || (digits === 19 && text > (negative ? _I64_MIN : _I64_MAX))))
    throw new RangeError("Integer exceeds i64");
  return text;
}

function walk(value: unknown, plan: ExactPlan | undefined, mode: "response" | "body" | "url" | "wire" | "json" | "body_json",
  key?: string, ancestors = mode === "response" ? undefined : new Set<object>(),
): unknown {
  if (key !== undefined && (mode === "url" || mode === "json" || mode === "body_json")) value = jsonProperty(value, key);
  if ((mode === "json" || mode === "body_json") && typeof value === "function") return undefined;
  if (value === undefined && mode !== "response" && mode !== "wire") return undefined;
  if (plan?.raw && mode === "response" && !plan.fields && !plan.items && !plan.values && !plan.alternatives) return value;
  if (value === null && plan?.nullable) return null;
  if (plan?.alternatives) {
    let failure: unknown;
    for (const variant of plan.alternatives) {
      try { return walk(value, variant, mode, undefined, ancestors); } catch (error) { failure = error; }
    }
    throw failure ?? new TypeError("No matching alternative in exact plan");
  }
  if (mode !== "response") {
    const scalar = unwrapBoxedScalar(value);
    if (scalar) return walk(scalar.value, plan, mode, undefined, ancestors);
  }
  if (plan?.kind) {
    const token = isLosslessNumber(value);
    if (mode === "response" || mode === "wire") {
      if (!token && !(plan.allowString && typeof value === "string")) throw new TypeError("Exact response requires the original numeric token");
    } else if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new TypeError("Use decimal text or parseExactJson before binary64 conversion");
    }
    const text = isLosslessNumber(value) ? value.value : typeof value === "string" || typeof value === "number" || typeof value === "bigint" ? String(value) : undefined;
    if (text === undefined) throw new TypeError("Invalid exact numeric value");
    if (plan.kind === "count") countFromDecimal(text);
    else integerFromDecimal(text, plan.format);
    if (mode === "body" || mode === "body_json") return plan.allowString && typeof value === "string" ? value : new LosslessNumber(text);
    return text;
  }
  if (isLosslessNumber(value)) return mode === "response" ? Number(value.value) : mode === "url" ? value.value : value;
  if (typeof value === "bigint" && mode === "url") return value.toString();
  if (typeof value === "number" && (mode === "body" || mode === "body_json" || mode === "url") && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new TypeError("Use parseExactJson for numeric tokens outside the safe binary64 integer range");
  if (value !== null && typeof value === "object") {
    enterJsonObject(value, ancestors);
    try {
      if (Array.isArray(value)) return Array.from({ length: value.length }, (_, i) => walk(value[i], plan?.items, mode, String(i), ancestors));
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        const walked = walk((value as Record<string, unknown>)[key], plan?.fields && Object.hasOwn(plan.fields, key) ? plan.fields[key] : plan?.values, mode, key, ancestors);
        // Each key becomes an own data property. On a fresh object, assignment does exactly that
        // unless the key is inherited (__proto__, or something added to Object.prototype), which
        // is the only case that needs the much slower defineProperty.
        if (key in result) Object.defineProperty(result, key, { value: walked, enumerable: true, writable: true, configurable: true });
        else result[key] = walked;
      }
      return result;
    } finally {
      ancestors?.delete(value);
    }
  }
  return value;
}

export function parseExactResponse(text: string, plan: ExactPlan): unknown {
  try { return fastParse(text, plan, false); } catch (cause) {
    if (cause instanceof JsonNestingError) throw cause;
    let parsed: unknown;
    try {
      parsed = parseBounded(text);
    } catch (fallbackCause) {
      if (fallbackCause instanceof FallbackParserLimitError && cause !== _BAIL) throw cause;
      throw fallbackCause;
    }
    return walk(parsed, plan, "response");
  }
}

const _planAlternativesCache = new WeakMap<ExactPlan, boolean>();
function planHasAlternatives(plan: ExactPlan | undefined): boolean {
  if (!plan) return false;
  const cached = _planAlternativesCache.get(plan);
  if (cached !== undefined) return cached;
  let found = Boolean(plan.alternatives?.length) || planHasAlternatives(plan.items) || planHasAlternatives(plan.values);
  if (!found && plan.fields) {
    for (const child of Object.values(plan.fields)) {
      if (planHasAlternatives(child)) { found = true; break; }
    }
  }
  _planAlternativesCache.set(plan, found);
  return found;
}

function collectHeaderKeys(source: Config["headers"], into: Map<string, string>) {
  for (const [k, v] of Object.entries(normalizeHeaders(source))) {
    const key = k.toLowerCase();
    if (v != null && String(v).trim() !== "") into.set(key, String(v));
    else into.delete(key);
  }
}

export function mergeExactConfig(base: Record<string, any>, options: Record<string, any> = {}): Record<string, any> {
  const mergedHeaders = new Map<string, string>();
  collectHeaderKeys(base.headers, mergedHeaders);
  collectHeaderKeys(options.headers, mergedHeaders);
  return { ...base, ...options, fetch: options.fetch ?? base.fetch, _exactMergedHeaders: mergedHeaders };
}

export function prepareExactRequest(config: Record<string, any>, operation: ExactOperation): Record<string, any> {
  const { parseAs } = config;
  const streaming = Boolean(operation.streamStatuses?.length);
  const supported = streaming ? ['auto', 'stream'] : ['auto', 'json', 'text'];
  if (parseAs !== undefined && !supported.includes(parseAs)) {
    throw new TypeError(`This operation supports parseAs ${supported.map(mode => JSON.stringify(mode)).join(", ")}`);
  }
  const result: Record<string, any> = {};
  for (const field of _URL_FIELDS)
    if (config[field]) result[field] = walk(config[field], operation[field], "url", "");
  if (result.query && typeof result.query === "object") {
    const serializer = config.querySerializer;
    // CJS and ESM copies of the pinned client have distinct function identities.
    const isStandardFn = serializer === undefined
      || serializer === _defaultQuerySerializer
      || (typeof serializer === "function" && Function.prototype.toString.call(serializer) === _standardQuerySerializerSource);
    const isOptionsObject = typeof serializer === "object" && serializer !== null;
    if (isStandardFn || isOptionsObject) {
      const baseSerializer: (query: Record<string, unknown>) => string = isOptionsObject
        ? (query) => {
          const built = _buildUrl({ url: "/", query, querySerializer: serializer });
          return built.startsWith("/?") ? built.slice(2) : "";
        }
        : (typeof serializer === "function" ? serializer : _defaultQuerySerializer);
      result.querySerializer = (query: Record<string, unknown>) => {
        if (!query || typeof query !== "object") return baseSerializer(query);
        const encoded: Record<string, unknown> = Object.create(null);
        for (const key of Object.keys(query)) {
          const value = query[key];
          if (value === undefined || value === null) continue;
          encoded[encodeURIComponent(key)] = value;
        }
        return baseSerializer(encoded);
      };
    }
  }
  if (result.path) {
    const isScalarPathValue = (candidate: unknown): boolean =>
      isLosslessNumber(candidate)
      || typeof candidate === "string"
      || typeof candidate === "number"
      || typeof candidate === "bigint"
      || typeof candidate === "boolean";
    for (const value of Object.values(result.path)) {
      if (!isScalarPathValue(value)) {
        if (Array.isArray(value) && value.every(isScalarPathValue)) {
          if (value.length === 0) throw new RangeError("Path parameter cannot be empty or a dot segment");
          for (const item of value) {
            const segment = String(item);
            if (segment === "" || segment === "." || segment === "..") throw new RangeError("Path parameter cannot be empty or a dot segment");
          }
          continue;
        }
        throw new TypeError("Path parameter must be a scalar value");
      }
      const segment = String(value);
      if (segment === "" || segment === "." || segment === "..") throw new RangeError("Path parameter cannot be empty or a dot segment");
    }
  }
  const body = operation.body;
  if (operation.jsonBody) result.bodySerializer = (value: unknown) => {
    const serializer = config.bodySerializer;
    // CJS and ESM copies of the pinned client have distinct function identities.
    const standard = serializer === jsonBodySerializer.bodySerializer || typeof serializer === "function" && Function.prototype.toString.call(serializer) === _standardBodySerializerSource;
    let text: string | undefined;
    let parsed: unknown;
    if (serializer && !standard && serializer !== stringifyExactJson) {
      walk(value, body, "body");
      text = serializer(value);
      if (typeof text !== "string") throw new TypeError("Exact JSON requires a text body serializer");
      parsed = parseExactJson(text);
      walk(parsed, body, "wire");
    } else {
      const encoded = planHasAlternatives(body)
        ? walk(walk(value, undefined, "json", ""), body, "body")
        : walk(value, body, "body_json", "");
      text = stringifyLossless(encoded);
      if (text === undefined) throw new TypeError("Expected a JSON value");
    }
    if (operation.instanceEdit) {
      const headers = config._exactMergedHeaders as Map<string, string> | undefined;
      if (!headers?.get("if-match") || !headers?.get("idempotency-key")) {
        const payload = parsed === undefined ? JSON.parse(text) : parsed;
        if (payload && typeof payload === "object" && Object.hasOwn(payload, "instance_edit")) {
          throw new TypeError("instance_edit requires non-empty If-Match and Idempotency-Key headers");
        }
      }
    }
    return text;
  };
  result.redirect = config.redirect ?? "error";
  result.fetch = config.fetch ?? globalThis.fetch;
  return result;
}

export class ResponseDecodeError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status: number, body: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResponseDecodeError";
    this.status = status;
    this.body = body;
  }
}

function hideRequest<T>(result: T): T {
  if (result && typeof result === "object" && Object.hasOwn(result, "request")) {
    Object.defineProperty(result, "request", {
      value: (result as Record<string, unknown>).request,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

async function decodeExactResponse<T extends { data?: unknown; response: Response }>(
  result: T, operation: ExactOperation, hooks: Record<string, any>, operationKey: string, signal?: AbortSignal,
): Promise<T> {
  if (!result.response.ok) return result;
  const status = result.response.status;
  if (operation.streamStatuses?.includes(status)) {
    const { body, bodyUsed } = result.response;
    if (!body) throw new TypeError(`${operationKey} returned no stream body (HTTP ${status})`);
    if (bodyUsed || body.locked) throw new TypeError(`${operationKey} returned a consumed or locked stream body (HTTP ${status})`);
    return { ...result, data: body };
  }
  if (operation.bodylessStatuses?.includes(status)) return { ...result, data: undefined };
  if (typeof result.data === "string" && utf8LengthExceeds(result.data, MAX_RESPONSE_BYTES)) {
    throw new RangeError(`Response body exceeds ${MAX_RESPONSE_BYTES} bytes`);
  }
  if (operation.jsonOrTextStatuses?.includes(status)) {
    const mediaType = result.response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (!mediaType || !/^application\/(?:json|[^/\s]+\+json)$/.test(mediaType)) {
      if (typeof result.data === "string") return result;
      // client-fetch skips parsing when Content-Length is zero.
      return { ...result, data: await readBoundedBody(result.response, MAX_RESPONSE_BYTES, "Response body", signal) };
    }
  }
  const textValues = operation.textSuccess?.[status];
  if (textValues !== undefined) {
    const data = result.data;
    if (typeof data !== "string" || data.length === 0 || result.response.headers.get("Content-Length") === "0") {
      throw new TypeError(`${operationKey} expected a nonempty text body (HTTP ${status})`);
    }
    if (textValues && !textValues.includes(data)) {
      throw new TypeError(`${operationKey} expected text matching ${JSON.stringify(textValues)} (HTTP ${status})`);
    }
    return result;
  }
  let plan: ExactPlan | undefined = operation.responses[status];
  let rootSpec: ExactRootType | undefined = operation.rootTypes?.[status];
  if (!plan) {
    if (status === 204) throw new TypeError(`${operationKey} returned unexpected HTTP ${status}`);
    let successPlan: ExactPlan | undefined;
    let successKey: string | undefined;
    let successCount = 0;
    for (const key of Object.keys(operation.responses)) {
      if (key.length === 3 && key.charCodeAt(0) === 0x32 && key >= "200" && key <= "299") {
        successPlan = operation.responses[key];
        successKey = key;
        if (++successCount > 1) break;
      }
    }
    if (successCount === 1 && successKey) {
      plan = successPlan;
      rootSpec = operation.rootTypes?.[successKey];
    } else if (
      successCount === 0 &&
      !operation.bodylessStatuses?.length &&
      !operation.textSuccess &&
      !operation.streamStatuses?.length
    ) {
      plan = operation.responses.default;
      rootSpec = operation.rootTypes?.default;
    }
  }
  if (!plan) throw new TypeError(`${operationKey} returned unexpected HTTP ${status}`);
  if (result.data === undefined || result.response.headers.get("Content-Length") === "0" ||
      (typeof result.data === "string" && result.data.trim() === "")) {
    const rawBody = typeof result.data === "string" ? result.data : "";
    const cause = new SyntaxError(`${operationKey} returned an empty JSON body (HTTP ${status})`);
    throw new ResponseDecodeError(cause.message, status, rawBody, { cause });
  }
  if (typeof result.data !== "string") throw new TypeError("Exact responses require the client's text decoder; rounded JSON cannot be repaired");
  const rawBody = result.data;
  let data: unknown;
  try {
    data = parseExactResponse(rawBody, plan);
    if (rootSpec) {
      if (data === null) {
        if (!rootSpec.nullable) throw new TypeError(`${operationKey} expected a JSON ${rootSpec.type} (HTTP ${status})`);
      } else if (rootSpec.type === "object") {
        if (typeof data !== "object" || Array.isArray(data) || data instanceof LosslessNumber) {
          throw new TypeError(`${operationKey} expected a JSON object (HTTP ${status})`);
        }
      } else if (rootSpec.type === "array") {
        if (!Array.isArray(data)) {
          throw new TypeError(`${operationKey} expected a JSON array (HTTP ${status})`);
        }
      }
    }
  } catch (cause) {
    if (cause instanceof ResponseDecodeError) throw cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ResponseDecodeError(detail, status, rawBody, { cause });
  }
  if (hooks.responseValidator) await hooks.responseValidator(data);
  if (hooks.responseTransformer) data = await hooks.responseTransformer(data);
  return { ...result, data };
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = MAX_RESPONSE_BYTES;
const MAX_TIMER_DELAY_MS = 0x7fff_ffff;

function parseWaitSeconds(value: unknown, spec: boolean | WaitQuerySpec): number | undefined {
  const rules = typeof spec === "object" ? spec : {};
  let parsed: number | undefined;
  if (typeof value === "number") {
    if (Number.isFinite(value) && value >= 0 && (!rules.integer || Number.isInteger(value))) parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    const pattern = rules.integer ? /^\d+$/ : /^\d+(?:\.\d+)?$/;
    if (pattern.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= 0) parsed = n;
    }
  } else if (isLosslessNumber(value)) {
    if (!rules.integer || /^\d+$/.test(value.value)) {
      const n = Number(value.value);
      if (Number.isFinite(n) && n >= 0) parsed = n;
    }
  }
  if (parsed === undefined) return undefined;
  if (rules.min !== undefined && parsed < rules.min) return undefined;
  if (rules.max !== undefined && parsed > rules.max) return undefined;
  return parsed;
}

function requestTimeoutMs(operation: ExactOperation, hooks: Record<string, any>): number {
  if (!operation.waitQuery) return DEFAULT_REQUEST_TIMEOUT_MS;
  const query = hooks.query;
  if (!query || typeof query !== "object") return DEFAULT_REQUEST_TIMEOUT_MS;
  const wait = parseWaitSeconds((query as Record<string, unknown>).wait, operation.waitQuery);
  if (wait === undefined) return DEFAULT_REQUEST_TIMEOUT_MS;
  const extraMs = Math.round(wait * 1000);
  if (!Number.isFinite(extraMs) || extraMs <= 0) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(DEFAULT_REQUEST_TIMEOUT_MS + extraMs, MAX_TIMER_DELAY_MS);
}

/** Whether an unencoded body declares a Content-Length above maxBytes. */
function declaredLengthExceeds(headers: Headers, maxBytes: number): boolean {
  if (headers.get("content-encoding")) return false;
  const declared = headers.get("content-length")?.trim();
  return declared !== undefined && /^\d+$/.test(declared) && Number(declared) > maxBytes;
}

/** Whether the UTF-8 encoding of text exceeds maxBytes, counted without allocating it. */
function utf8LengthExceeds(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if ((c & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
    if (bytes > maxBytes) return true;
  }
  return false;
}

async function readBoundedBody(response: Response, maxBytes: number, label: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw signal.reason;
  if (response.bodyUsed) throw new TypeError("Response body already consumed");
  if (response.body === null) return "";
  if (response.body === undefined) {
    if (declaredLengthExceeds(response.headers, maxBytes)) throw new RangeError(`${label} exceeds ${maxBytes} bytes`);
    let onAbort: (() => void) | undefined;
    try {
      const text = signal
        ? await Promise.race([
            response.text(),
            new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ])
        : await response.text();
      if (utf8LengthExceeds(text, maxBytes)) throw new RangeError(`${label} exceeds ${maxBytes} bytes`);
      return text;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signal.reason;
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        const error = new RangeError(`${label} exceeds ${maxBytes} bytes`);
        void reader.cancel(error).catch(() => {});
        throw error;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function readErrorBody(response: Response, signal?: AbortSignal): Promise<string> {
  return readBoundedBody(response, MAX_ERROR_RESPONSE_BYTES, "Error body", signal);
}

async function errorForClient(response: Response, operation: ExactOperation, viaText = true, signal?: AbortSignal): Promise<unknown> {
  try {
    const text = await readErrorBody(response, signal);
    // The pinned client parses text() again. Quote a nonempty fallback so
    // that parse yields the original string, including when the body is valid
    // JSON such as true or null. An empty body still becomes {}.
    const fallback = () => viaText && text ? JSON.stringify(text) : text;
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    const json = mediaType === undefined
      ? !operation.textErrorStatuses?.includes(response.status)
      : /^(?:application\/json|[^/\s]+\/[^/\s]+\+json)$/.test(mediaType);
    if (!json || !/^[\t\n\r ]*\{/.test(text)) return fallback();
    let parsed: unknown;
    try {
      parsed = fastParse(text, undefined, true, true);
    } catch (cause) {
      if (cause instanceof JsonNestingError) throw cause;
      try {
        parsed = parseBounded(text, true);
      } catch (fallbackCause) {
        // With lastDuplicateWins the fast parser fails only on malformed JSON, so a fallback
        // string limit here still means the body is text, whatever its size.
        if (fallbackCause instanceof FallbackParserLimitError) return fallback();
        if (fallbackCause instanceof SyntaxError && !(fallbackCause instanceof JsonNestingError)) return fallback();
        throw fallbackCause;
      }
    }
    const plan = operation.responses[response.status] ?? operation.responses.default;
    const value = plan ? walk(parsed, plan, "response") : parsed;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback();
    if (!viaText) return value;
    // client-fetch 0.8.4 keeps the original value if JSON.parse throws.
    // Remove the temporary coercion hook before its error interceptors run.
    Object.defineProperty(value, Symbol.toPrimitive, {
      configurable: true,
      value() {
        Reflect.deleteProperty(value, Symbol.toPrimitive);
        throw new TypeError("Error body has already been decoded");
      },
    });
    return value;
  } catch (cause) {
    if (signal?.aborted && cause === signal.reason) throw cause;
    throw new Error(`Could not decode error body (HTTP ${response.status}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

function installErrorAdapter(response: Response, operation: ExactOperation, onRead: () => void, signal?: () => AbortSignal | undefined) {
  // Install the adapter only after caller response hooks have selected the final
  // response. Restore its original method as soon as the pinned client reads it.
  const original = Object.getOwnPropertyDescriptor(response, "text");
  let installed = true;
  const restore = () => {
    if (!installed) return;
    installed = false;
    if (Object.getOwnPropertyDescriptor(response, "text")?.value !== read) return;
    if (original) Object.defineProperty(response, "text", original);
    else Reflect.deleteProperty(response, "text");
  };
  const read = () => {
    restore();
    onRead();
    return errorForClient(response, operation, true, signal?.());
  };
  if (Reflect.defineProperty(response, "text", { configurable: true, writable: true, value: read })) {
    return { response, restore };
  }

  // Frozen Responses still expose their original body and metadata. Bind
  // methods to the original Response so native and subclass accessors work.
  const methods = new WeakMap<Function, Function>();
  const proxy = new Proxy(Object.create(response) as Response, {
    get(_target, key) {
      if (key === "text" && installed) return read;
      const value = Reflect.get(response, key, response);
      if (typeof value !== "function" || key === "constructor") return value;
      const cached = methods.get(value);
      if (cached) return cached;
      const bound: Function = value.bind(response);
      methods.set(value, bound);
      return bound;
    },
    set(_target, key, value) {
      return Reflect.set(response, key, value, response);
    },
  });
  return { response: proxy, restore };
}

function installBoundedTextAdapter(response: Response, signal?: () => AbortSignal | undefined) {
  const original = Object.getOwnPropertyDescriptor(response, "text");
  let installed = true;
  const restore = () => {
    if (!installed) return;
    installed = false;
    if (Object.getOwnPropertyDescriptor(response, "text")?.value !== read) return;
    if (original) Object.defineProperty(response, "text", original);
    else Reflect.deleteProperty(response, "text");
  };
  const read = () => {
    restore();
    return readBoundedBody(response, MAX_RESPONSE_BYTES, "Response body", signal?.());
  };
  if (Reflect.defineProperty(response, "text", { configurable: true, writable: true, value: read })) {
    return { response, restore };
  }

  const methods = new WeakMap<Function, Function>();
  const proxy = new Proxy(Object.create(response) as Response, {
    get(_target, key) {
      if (key === "text" && installed) return read;
      const value = Reflect.get(response, key, response);
      if (typeof value !== "function" || key === "constructor") return value;
      const cached = methods.get(value);
      if (cached) return cached;
      const bound: Function = value.bind(response);
      methods.set(value, bound);
      return bound;
    },
    set(_target, key, value) {
      return Reflect.set(response, key, value, response);
    },
  });
  return { response: proxy, restore };
}

type Fetcher = (request: Request, init?: RequestInit) => Promise<Response>;
type TransportOptions = { fetch: Fetcher; throwOnError: false; parseAs: "stream" | "text"; signal?: AbortSignal };
type RequestHook = (request: Request, options: TransportOptions) => Request | Promise<Request>;
type RequestInterceptors = {
  _fns?: RequestHook[];
  eject(hook: RequestHook): void;
  clear?(): void;
  use?(hook: RequestHook): void;
};
type RequestTransportState = { pending: number; restore?: () => void };

const protectTransport = new WeakMap<Fetcher, (options: TransportOptions, request: Request) => void>();
const pendingRequests = new WeakMap<RequestInterceptors, RequestTransportState>();
const protectRequestTransport: RequestHook = (request, options) => {
  protectTransport.get(options.fetch)?.(options, request);
  return request;
};

function ensureRequestGuardFirst(interceptors: RequestInterceptors) {
  if (!Array.isArray(interceptors._fns)) return;
  if (interceptors._fns[0] === protectRequestTransport) return;
  interceptors._fns = [
    protectRequestTransport,
    ...interceptors._fns.filter(hook => hook !== protectRequestTransport),
  ];
}

function keepRequestGuardInstalled(interceptors: RequestInterceptors, state: RequestTransportState) {
  const clear = typeof interceptors.clear === "function" ? interceptors.clear : undefined;
  const use = typeof interceptors.use === "function" ? interceptors.use : undefined;
  const eject = interceptors.eject;
  const clearDescriptor = clear ? Object.getOwnPropertyDescriptor(interceptors, "clear") : undefined;
  const useDescriptor = use ? Object.getOwnPropertyDescriptor(interceptors, "use") : undefined;
  const ejectDescriptor = Object.getOwnPropertyDescriptor(interceptors, "eject");
  const wrappedClear = clear ? function (this: RequestInterceptors) {
    const result = clear.call(this);
    if (this === interceptors && state.pending > 0) ensureRequestGuardFirst(interceptors);
    return result;
  } : undefined;
  const wrappedUse = use ? function (this: RequestInterceptors, hook: RequestHook) {
    const result = use.call(this, hook);
    if (this === interceptors && state.pending > 0) ensureRequestGuardFirst(interceptors);
    return result;
  } : undefined;
  const wrappedEject: RequestInterceptors["eject"] = function (this: RequestInterceptors, hook) {
    const result = eject.call(this, hook);
    if (this === interceptors && state.pending > 0) ensureRequestGuardFirst(interceptors);
    return result;
  };
  const clearWrapped = wrappedClear && Reflect.defineProperty(interceptors, "clear", {
    configurable: true, writable: true, enumerable: clearDescriptor?.enumerable ?? false, value: wrappedClear,
  });
  const useWrapped = wrappedUse && Reflect.defineProperty(interceptors, "use", {
    configurable: true, writable: true, enumerable: useDescriptor?.enumerable ?? false, value: wrappedUse,
  });
  const ejectWrapped = Reflect.defineProperty(interceptors, "eject", {
    configurable: true, writable: true, enumerable: ejectDescriptor?.enumerable ?? false, value: wrappedEject,
  });
  return () => {
    if (clearWrapped && interceptors.clear === wrappedClear) {
      if (clearDescriptor) Object.defineProperty(interceptors, "clear", clearDescriptor);
      else Reflect.deleteProperty(interceptors, "clear");
    }
    if (useWrapped && interceptors.use === wrappedUse) {
      if (useDescriptor) Object.defineProperty(interceptors, "use", useDescriptor);
      else Reflect.deleteProperty(interceptors, "use");
    }
    if (ejectWrapped && interceptors.eject === wrappedEject) {
      if (ejectDescriptor) Object.defineProperty(interceptors, "eject", ejectDescriptor);
      else Reflect.deleteProperty(interceptors, "eject");
    }
  };
}

function acquireRequestTransport(interceptors?: RequestInterceptors) {
  if (!Array.isArray(interceptors?._fns) || typeof interceptors.eject !== "function") return;
  let state = pendingRequests.get(interceptors);
  if (!state) {
    state = { pending: 0 };
    state.restore = keepRequestGuardInstalled(interceptors, state);
    pendingRequests.set(interceptors, state);
  }
  state.pending++;
  // client-fetch spreads the input options before running request hooks. Install
  // the accessors on that local copy, ahead of the first user hook.
  ensureRequestGuardFirst(interceptors);
  return () => {
    state.pending--;
    if (state.pending > 0) return;
    pendingRequests.delete(interceptors);
    state.restore?.();
    interceptors.eject(protectRequestTransport);
  };
}

type ResponseHook = (response: Response, request: Request, options: { fetch?: Fetcher }) => Response | Promise<Response>;
/** Forwarding response interceptors can expose the collection that traverses their hooks. */
export const EXACT_RESPONSE_INTERCEPTORS = Symbol.for("busbar.exactResponseInterceptors");

interface ResponseInterceptors {
  _fns?: ResponseHook[];
  [EXACT_RESPONSE_INTERCEPTORS]?: ResponseInterceptors;
  use(hook: ResponseHook): void;
  eject(hook: ResponseHook): void;
  clear?(): void;
  exists?(hook: ResponseHook): boolean;
}

interface DispatcherState {
  pendingHooks: number;
  interceptors: ResponseInterceptors;
  restoreMethods: Map<ResponseInterceptors, { trackHooks(): void; restore(): void }>;
  configGetters: Set<Function>;
  tailLists: Set<ResponseHook[]>;
  forwardedLists: Map<ResponseHook[], {
    active: number;
    superseded: boolean;
    proxy?: ResponseHook[];
    canRestore(): boolean;
    restore(): void;
  }>;
}

interface Dispatch {
  adapt(response: Response): Response;
  state: DispatcherState;
  deferredHooks?: ResponseHook[];
  traverse(hooks: ResponseHook[]): void;
  defer(hooks: ResponseHook[]): void;
  owns(response: Response): boolean;
  track(response: Response): Response;
  observePipes(response: Response): ((replacement?: Response) => void) | undefined;
  select(response: Response): void;
  fail(): void;
  release(): void;
}

const activeDispatches = new WeakMap<Fetcher, Dispatch>();
const requestDispatches = new WeakMap<Request, Set<Dispatch>>();
const responseDispatches = new WeakMap<Response, Dispatch>();
const responseDispatchers = new WeakMap<ResponseInterceptors, DispatcherState>();
const facadeDispatchers = new WeakMap<Function, Set<DispatcherState>>();
const facadeWrappers = new WeakMap<ResponseInterceptors, WeakMap<ResponseHook, ResponseHook>>();
const proxyTargets = new WeakMap<ResponseHook[], ResponseHook[]>();
function unwrapHooks(hooks: ResponseHook[]): ResponseHook[] {
  return proxyTargets.get(hooks) ?? hooks;
}
// The client invokes the yielded lead synchronously, before awaiting its result.
let responseLead: ((dispatch: Dispatch | undefined) => boolean) | undefined;

function dispatchFor(response: Response, request: Request, options: { fetch?: Fetcher }): Dispatch | undefined {
  const active = options.fetch && activeDispatches.get(options.fetch);
  if (active?.owns(response)) return active;
  // Hooks can replace fetch, even with another invocation's wrapper.
  const owner = responseDispatches.get(response);
  if (owner) return owner;
  const candidates = requestDispatches.get(request);
  if (candidates?.size === 1) return candidates.values().next().value;
  return candidates?.size ? undefined : active;
}

function exactErrorDispatcher(response: Response, request: Request, options: { fetch?: Fetcher }): Response {
  const dispatch = dispatchFor(response, request, options);
  const traversing = responseLead?.(dispatch);
  if (!dispatch) return response;
  if (traversing) {
    dispatch.track(response);
    return response;
  }
  const { interceptors } = dispatch.state;
  const owner = Array.isArray(interceptors._fns) ? interceptors : undefined;
  const forwarded = owner ? interceptors._fns : forwardedHookList(interceptors);
  if (forwarded) {
    const index = forwarded.indexOf(exactErrorDispatcher);
    if (index !== -1 && index < forwarded.length - 1) {
      dispatch.track(response);
      trackLateForwardedHooks(forwarded, index, dispatch, owner);
      return response;
    }
  }
  return finishErrorDispatch(response, dispatch);
}

function appendErrorTail(hooks: ResponseHook[], state: DispatcherState) {
  const rawHooks = unwrapHooks(hooks);
  const index = rawHooks.indexOf(exactErrorTailDispatcher);
  state.tailLists.add(rawHooks);
  if (index === rawHooks.length - 1) return;
  // Leave an occupied slot for any request already iterating this array.
  if (index !== -1) rawHooks[index] = passResponse;
  rawHooks.push(exactErrorTailDispatcher);
}

const passResponse: ResponseHook = response => response;

function exactErrorTailDispatcher(response: Response, request: Request, options: { fetch?: Fetcher }): Response {
  const dispatch = dispatchFor(response, request, options);
  if (!dispatch?.deferredHooks) return response;
  const hooks = dispatch.deferredHooks;
  if (hooks[hooks.length - 1] !== exactErrorTailDispatcher) {
    appendErrorTail(hooks, dispatch.state);
    dispatch.track(response);
    return response;
  }
  return finishErrorDispatch(response, dispatch);
}

function finishErrorDispatch(response: Response, dispatch: Dispatch): Response {
  dispatch.track(response);
  dispatch.select(response);
  dispatch.release();
  return dispatch.adapt(response);
}

function trackingHook(hook: ResponseHook): ResponseHook {
  return function (this: unknown, response, request, options) {
    const dispatch = dispatchFor(response, request, options);
    if (!dispatch) return hook.call(this, response, request, options);
    const input = dispatch.track(response);
    const stop = dispatch.observePipes(response);
    const track = (replacement: Response) => {
      stop?.(replacement);
      // A pass-through hook should preserve the original response identity.
      if (replacement === input) replacement = response;
      if (replacement) dispatch.track(replacement);
      return replacement;
    };
    const onError = (error: unknown) => {
      stop?.();
      dispatch.fail();
      throw error;
    };
    try {
      const result = hook.call(this, input, request, options);
      return result && "then" in result ? result.then(track, onError) : track(result);
    } catch (error) {
      return onError(error);
    }
  };
}

function wrapFacadeHook(interceptors: ResponseInterceptors, hook: ResponseHook): ResponseHook {
  let wrappers = facadeWrappers.get(interceptors);
  if (!wrappers) {
    const registrations = new WeakMap<ResponseHook, ResponseHook>();
    // These registrations can outlive a dispatch and the temporary use override.
    const { eject, exists } = interceptors;
    interceptors.eject = function (this: ResponseInterceptors, hook) {
      const wrapped = this === interceptors ? registrations.get(hook) : undefined;
      return eject.call(this, wrapped && (!exists || exists.call(this, wrapped)) ? wrapped : hook);
    };
    if (exists) {
      interceptors.exists = function (this: ResponseInterceptors, hook) {
        const wrapped = this === interceptors ? registrations.get(hook) : undefined;
        return !!(wrapped && exists.call(this, wrapped)) || exists.call(this, hook);
      };
    }
    facadeWrappers.set(interceptors, registrations);
    wrappers = registrations;
  }
  let wrapped = wrappers.get(hook);
  if (!wrapped) {
    wrapped = trackingHook(hook);
    wrappers.set(hook, wrapped);
  }
  return wrapped;
}

// The pinned client's eject looks up the hook by identity in its current array.
// A forwarding facade can hide that array even when it delegates eject unchanged.
function forwardedHookList(interceptors: ResponseInterceptors): ResponseHook[] | undefined {
  const underlying = interceptors[EXACT_RESPONSE_INTERCEPTORS];
  if (underlying !== undefined) return Array.isArray(underlying?._fns) ? underlying._fns : undefined;
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "indexOf");
  if (!descriptor?.writable) return undefined;
  const indexOf = Array.prototype.indexOf;
  const probe = (response: Response) => response;
  let hooks: ResponseHook[] | undefined;
  const capture: typeof indexOf = function (this: unknown[], value, fromIndex) {
    if (value === probe && (indexOf.call(this, exactErrorDispatcher) !== -1 || indexOf.call(this, exactErrorTailDispatcher) !== -1)) {
      hooks = this as ResponseHook[];
    }
    return indexOf.call(this, value, fromIndex);
  };
  // Limit the probe to the synchronous public lookup.
  Object.defineProperty(Array.prototype, "indexOf", { ...descriptor, value: capture });
  try {
    if (interceptors.exists) interceptors.exists(probe);
    else interceptors.eject(probe);
  } catch {
    // Custom interceptor implementations may reject an unknown hook.
  } finally {
    Object.defineProperty(Array.prototype, "indexOf", descriptor);
  }
  return hooks;
}

// A synchronous copy never calls the lead hook. Response traversal calls it
// before asking the iterator for its next hook, so only that iterator tracks.
function trackForwardedList(hooks: ResponseHook[], state: DispatcherState,
  original: (hook: ResponseHook) => ResponseHook = hook => hook, owner?: ResponseInterceptors) {
  const rawHooks = unwrapHooks(hooks);
  const iterate = rawHooks[Symbol.iterator];
  let pendingLeads = 0;
  const tracked = function* (): Generator<ResponseHook> {
    let traversing = false;
    let index = 0;
    for (const entry of { [Symbol.iterator]: () => iterate.call(rawHooks) }) {
      const raw = original(rawHooks[index++]);
      const hook = original(entry);
      // A custom iterator can yield a wrapper around the dispatcher.
      if (raw === exactErrorDispatcher || hook === exactErrorDispatcher) {
        const previous = responseLead;
        let pending = true;
        pendingLeads++;
        const clearLead = () => {
          if (!pending) return;
          pending = false;
          pendingLeads--;
          if (responseLead === claimLead) responseLead = previous;
        };
        const claimLead = (dispatch: Dispatch | undefined) => {
          if (!pending) return false;
          clearLead();
          if (dispatch?.state !== state) return false;
          dispatch.traverse(rawHooks);
          traversing = true;
          return true;
        };
        responseLead = claimLead;
        try { yield entry; }
        finally {
          clearLead();
          if (methods.superseded && methods.canRestore()) evictSupersededHookLists(state);
        }
      } else if (traversing) {
        if (raw !== exactErrorTailDispatcher && raw !== passResponse && hook !== exactErrorTailDispatcher && hook !== passResponse) {
          yield trackingHook(hook);
        }
      } else {
        yield hook;
      }
    }
    if (traversing) {
      yield (response, request, options) => {
        const dispatch = dispatchFor(response, request, options);
        return dispatch ? finishErrorDispatch(response, dispatch) : response;
      };
    }
  };
  const fnsDesc = owner ? Object.getOwnPropertyDescriptor(owner, "_fns") : undefined;
  const canProxy = Boolean(owner && fnsDesc && fnsDesc.writable && fnsDesc.configurable);
  let methods: {
    active: number;
    superseded: boolean;
    proxy?: ResponseHook[];
    canRestore(): boolean;
    restore(): void;
  };
  if (canProxy) {
    // Defining Symbol.iterator directly on an Array instance permanently invalidates V8's
    // ArrayIteratorLookupChain protector across the host process. Wrap _fns in a Proxy instead.
    let active = true;
    const proxy = new Proxy(rawHooks, {
      get(target, prop) {
        if (prop === Symbol.iterator && active) return tracked;
        return Reflect.get(target, prop, target);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === Symbol.iterator && active) {
          const own = Reflect.getOwnPropertyDescriptor(target, prop);
          if (own) return own.configurable ? { ...own, value: tracked } : own;
          if (Object.isExtensible(target)) {
            return { configurable: true, writable: true, enumerable: false, value: tracked };
          }
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    proxyTargets.set(proxy, rawHooks);
    owner!._fns = proxy;
    methods = {
      active: 0,
      superseded: false,
      proxy,
      canRestore() { return this.active === 0 && pendingLeads === 0; },
      restore() {
        active = false;
        if (owner!._fns === proxy) owner!._fns = rawHooks;
      },
    };
  } else if (Object.hasOwn(rawHooks, Symbol.iterator)) {
    const descriptor = Object.getOwnPropertyDescriptor(rawHooks, Symbol.iterator);
    Object.defineProperty(rawHooks, Symbol.iterator, { configurable: true, writable: true, value: tracked });
    methods = {
      active: 0,
      superseded: false,
      canRestore() { return this.active === 0 && pendingLeads === 0; },
      restore() {
        if (descriptor) Object.defineProperty(rawHooks, Symbol.iterator, descriptor);
        else Reflect.deleteProperty(rawHooks, Symbol.iterator);
      },
    };
  } else {
    const originalProto = Object.getPrototypeOf(rawHooks);
    const trackedProto = Object.create(originalProto, {
      [Symbol.iterator]: { configurable: true, writable: true, value: tracked },
    });
    Object.setPrototypeOf(rawHooks, trackedProto);
    methods = {
      active: 0,
      superseded: false,
      canRestore() { return this.active === 0 && pendingLeads === 0; },
      restore() {
        if (Object.getPrototypeOf(rawHooks) === trackedProto) {
          Object.setPrototypeOf(rawHooks, originalProto);
        }
      },
    };
  }
  state.forwardedLists.set(rawHooks, methods);
  return methods;
}

function trackLateForwardedHooks(hooks: ResponseHook[], index: number, dispatch: Dispatch, owner?: ResponseInterceptors) {
  // A late native registration created a fresh array whose default iterator
  // already started. Arm only its next slot and restore it before caller code.
  // Copies and lookups also see the original during the gap between awaits.
  const rawHooks = unwrapHooks(hooks);
  let slot: { index: number; hook: ResponseHook; trampoline: ResponseHook } | undefined;
  const original = (hook: ResponseHook) => slot?.trampoline === hook ? slot.hook : hook;
  if (!dispatch.state.forwardedLists.has(rawHooks)) {
    const slice = rawHooks.slice;
    const sliceDescriptor = Object.getOwnPropertyDescriptor(rawHooks, "slice");
    const indexOfDescriptor = Object.getOwnPropertyDescriptor(rawHooks, "indexOf");
    const methods = trackForwardedList(rawHooks, dispatch.state, original, owner);
    const restoreIterator = methods.restore;
    Object.defineProperties(rawHooks, {
      slice: {
        configurable: true, writable: true,
        value: (start?: number, end?: number) => slice.call(rawHooks, start, end).map(original),
      },
      indexOf: {
        configurable: true, writable: true,
        value: (hook: ResponseHook, fromIndex = 0) => {
          const index = Array.prototype.indexOf.call(rawHooks, hook, fromIndex);
          if (slot?.hook !== hook) return index;
          const start = fromIndex < 0 ? Math.max(0, rawHooks.length + fromIndex) : fromIndex;
          return start <= slot.index && (index === -1 || slot.index < index) ? slot.index : index;
        },
      },
    });
    methods.restore = () => {
      if (slot && rawHooks[slot.index] === slot.trampoline) rawHooks[slot.index] = slot.hook;
      restoreIterator();
      if (sliceDescriptor) Object.defineProperty(rawHooks, "slice", sliceDescriptor);
      else Reflect.deleteProperty(rawHooks, "slice");
      if (indexOfDescriptor) Object.defineProperty(rawHooks, "indexOf", indexOfDescriptor);
      else Reflect.deleteProperty(rawHooks, "indexOf");
    };
  }

  appendErrorTail(rawHooks, dispatch.state);
  dispatch.defer(rawHooks);
  const arm = (index: number) => {
    const hook = rawHooks[index];
    if (!hook || hook === exactErrorTailDispatcher) return;
    const tracked = trackingHook(hook);
    const trampoline: ResponseHook = (response, request, options) => {
      if (dispatchFor(response, request, options) !== dispatch) return hook(response, request, options);
      rawHooks[index] = hook;
      slot = undefined;
      return Promise.resolve(tracked(response, request, options)).then(replacement => {
        arm(index + 1);
        return replacement;
      });
    };
    slot = { index, hook, trampoline };
    rawHooks[index] = trampoline;
  };
  arm(index + 1);
}

function restoreHookList(hooks: ResponseHook[], state: DispatcherState) {
  const rawHooks = unwrapHooks(hooks);
  state.forwardedLists.get(rawHooks)?.restore();
  state.forwardedLists.delete(rawHooks);
  if (!state.tailLists.delete(rawHooks)) return;
  for (let i = rawHooks.length - 1; i >= 0; i--) {
    if (rawHooks[i] === exactErrorTailDispatcher || rawHooks[i] === passResponse) rawHooks.splice(i, 1);
  }
}

function evictSupersededHookLists(state: DispatcherState) {
  if (!state.forwardedLists.size) return;
  const { interceptors } = state;
  const current = new Set<ResponseHook[]>();
  const primary = interceptors._fns ?? forwardedHookList(interceptors);
  if (primary) current.add(unwrapHooks(primary));
  for (const collection of state.restoreMethods.keys()) {
    if (collection._fns) current.add(unwrapHooks(collection._fns));
  }
  for (const [hooks, methods] of state.forwardedLists) {
    methods.superseded = !current.has(hooks);
    if (methods.superseded && methods.canRestore()) restoreHookList(hooks, state);
  }
}

function removeDispatchers(state: DispatcherState) {
  const { interceptors, tailLists } = state;
  try {
    if (tailLists.size) {
      const current = interceptors._fns ?? forwardedHookList(interceptors);
      if (current) {
        const rawCurrent = unwrapHooks(current);
        for (let i = rawCurrent.length - 1; i >= 0; i--) {
          if (rawCurrent[i] === passResponse) rawCurrent.splice(i, 1);
        }
      }
      interceptors.eject(exactErrorTailDispatcher);
    }
  } finally {
    try { interceptors.eject(exactErrorDispatcher); }
    finally {
      for (const hooks of state.forwardedLists.keys()) restoreHookList(hooks, state);
    }
  }
}

function keepDispatcherTracked(interceptors: ResponseInterceptors, state: DispatcherState) {
  const use = interceptors.use;
  const useDescriptor = Object.getOwnPropertyDescriptor(interceptors, "use");
  const eject = interceptors.eject;
  const ejectDescriptor = Object.getOwnPropertyDescriptor(interceptors, "eject");
  const clear = interceptors.clear;
  const clearDescriptor = Object.getOwnPropertyDescriptor(interceptors, "clear");

  const trackHooks = () => {
    const owner = Array.isArray(interceptors._fns) ? interceptors : undefined;
    const hooks = owner ? interceptors._fns
      : state.interceptors === interceptors ? forwardedHookList(interceptors) : undefined;
    if (!hooks) return;
    const rawHooks = unwrapHooks(hooks);
    const existing = state.forwardedLists.get(rawHooks);
    if (existing) {
      if (owner && existing.proxy && owner._fns !== existing.proxy) owner._fns = existing.proxy;
      return;
    }
    const index = rawHooks.indexOf(exactErrorDispatcher);
    if (index === -1) return;
    // The lead hook distinguishes actual response traversal from a copy
    // made by use() or a caller reading the registration array.
    if (index !== 0) rawHooks.unshift(...rawHooks.splice(index, 1));
    trackForwardedList(rawHooks, state, undefined, owner);
  };
  const wrappedUse: ResponseInterceptors["use"] = function (this: ResponseInterceptors, hook) {
    const before = Array.isArray(this._fns) ? this._fns : undefined;
    if (this === interceptors && !before && hook !== exactErrorDispatcher) {
      // A facade can reorder registrations made through its own public API.
      if (forwardedHookList(state.interceptors)) return use.call(this, hook);
      state.interceptors.eject(exactErrorDispatcher);
      try {
        return use.call(this, wrapFacadeHook(interceptors, hook));
      } finally {
        state.interceptors.use(exactErrorDispatcher);
        state.restoreMethods.get(state.interceptors)?.trackHooks();
        evictSupersededHookLists(state);
      }
    }
    const result = use.call(this, hook);
    if (this === interceptors) {
      trackHooks();
      evictSupersededHookLists(state);
    }
    return result;
  };
  const wrappedClear = typeof clear === "function" ? function (this: ResponseInterceptors) {
    const result = clear.call(this);
    if (this === interceptors && state.pendingHooks > 0) {
      state.interceptors.use(exactErrorDispatcher);
      evictSupersededHookLists(state);
    }
    return result;
  } : undefined;
  const wrappedEject: ResponseInterceptors["eject"] = function (this: ResponseInterceptors, hook) {
    const result = eject.call(this, hook);
    if (this === interceptors) {
      trackHooks();
      evictSupersededHookLists(state);
    }
    return result;
  };
  const useWrapped = Reflect.defineProperty(interceptors, "use", {
    configurable: true, writable: true, enumerable: useDescriptor?.enumerable ?? false, value: wrappedUse,
  });
  const clearWrapped = wrappedClear && Reflect.defineProperty(interceptors, "clear", {
    configurable: true, writable: true, enumerable: clearDescriptor?.enumerable ?? false, value: wrappedClear,
  });
  const ejectWrapped = Array.isArray(interceptors._fns) && Reflect.defineProperty(interceptors, "eject", {
    configurable: true, writable: true, enumerable: ejectDescriptor?.enumerable ?? false, value: wrappedEject,
  });
  const restore = () => {
    if (useWrapped && interceptors.use === wrappedUse) {
      if (useDescriptor) Object.defineProperty(interceptors, "use", useDescriptor);
      else Reflect.deleteProperty(interceptors, "use");
    }
    if (clearWrapped && interceptors.clear === wrappedClear) {
      if (clearDescriptor) Object.defineProperty(interceptors, "clear", clearDescriptor);
      else Reflect.deleteProperty(interceptors, "clear");
    }
    if (ejectWrapped && interceptors.eject === wrappedEject) {
      if (ejectDescriptor) Object.defineProperty(interceptors, "eject", ejectDescriptor);
      else Reflect.deleteProperty(interceptors, "eject");
    }
  };
  return { trackHooks, restore };
}

function acquireDispatcher(interceptors: ResponseInterceptors, getConfig?: Function): DispatcherState {
  const fns = Array.isArray(interceptors._fns) ? interceptors._fns : undefined;
  const native = interceptors[EXACT_RESPONSE_INTERCEPTORS] ?? interceptors;
  let candidates = getConfig && facadeDispatchers.get(getConfig);
  let state = responseDispatchers.get(interceptors) ?? responseDispatchers.get(native);
  // A shared getConfig can identify facade candidates, but only the hook list
  // can confirm that their registrations are traversed by the same client.
  if (!state && candidates?.size) {
    const hooks = fns ?? native._fns ?? forwardedHookList(interceptors);
    if (hooks) {
      for (const candidate of candidates) {
        const owner = candidate.interceptors;
        const ownerHooks = owner._fns ?? forwardedHookList(owner);
        if (!ownerHooks || unwrapHooks(hooks) !== unwrapHooks(ownerHooks)) continue;
        state = candidate;
        if (fns) state.interceptors = interceptors;
        break;
      }
    }
  }
  state ??= { pendingHooks: 0, interceptors: native, restoreMethods: new Map(), configGetters: new Set(), tailLists: new Set(), forwardedLists: new Map() };
  if (getConfig && !state.configGetters.has(getConfig)) {
    if (!candidates) facadeDispatchers.set(getConfig, candidates = new Set());
    candidates.add(state);
    state.configGetters.add(getConfig);
  }
  const owner = state.interceptors;
  const currentFns = Array.isArray(owner._fns) ? owner._fns : undefined;
  const registered = currentFns ? currentFns.includes(exactErrorDispatcher) : owner.exists?.(exactErrorDispatcher) ?? true;
  if (state.pendingHooks === 0 || !registered) owner.use(exactErrorDispatcher);
  for (const candidate of [owner, interceptors]) {
    if (!state.restoreMethods.has(candidate)) {
      state.restoreMethods.set(candidate, keepDispatcherTracked(candidate, state));
      responseDispatchers.set(candidate, state);
    }
    state.restoreMethods.get(candidate)?.trackHooks();
  }
  evictSupersededHookLists(state);
  state.pendingHooks++;
  return state;
}

// Node exposes neither a pending close through writer.closed nor the buffered
// backlog through a reader. Only recognize state owned by this stream.
function nodeStreamState(stream: ReadableStream<any> | WritableStream<any>) {
  const key = Object.getOwnPropertySymbols(stream).find(symbol => symbol.description === "kState");
  if (!key) return;
  const state = Object.getOwnPropertyDescriptor(stream, key)?.value;
  const controller = state?.controller?.[key];
  if (controller?.stream === stream) return { state, controller, key };
}

function destinationClosing(stream: WritableStream<any>) {
  const native = nodeStreamState(stream)?.state;
  return native?.closeQueuedOrInFlight === true || native?.closeRequest?.promise !== undefined ||
    native?.inFlightCloseRequest?.promise !== undefined;
}

function readableNodeState(stream: ReadableStream<any>) {
  const node = nodeStreamState(stream);
  if (!node) return;
  const bytes = typeof ReadableByteStreamController !== "undefined" &&
    node.state.controller instanceof ReadableByteStreamController;
  if (bytes || (typeof ReadableStreamDefaultController !== "undefined" &&
      node.state.controller instanceof ReadableStreamDefaultController)) return { ...node, bytes };
}

// Node can create both tee branches without calling any method on the
// original stream. Observe the native pipe only while such an interceptor
// runs. Keep one wrapper across overlapping calls and leave native validation,
// option getters, locking and backpressure to the original method.
type NativePipeObserver = (input: ReadableStream) => ((output: ReadableStream) => void) | undefined;
const nativePipeObservers = new Set<NativePipeObserver>();
let restoreNativePipe: (() => void) | undefined;
function observeNativePipes(observer: NativePipeObserver) {
  if (!nativePipeObservers.size) {
    const prototype = ReadableStream.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "pipeThrough");
    if (!descriptor?.writable || typeof descriptor.value !== "function") return;
    const wrapped = new Proxy(descriptor.value, {
      apply(method, input, args) {
        const pair = args[0];
        let readable: ReadableStream, writable: WritableStream;
        try {
          readable = Reflect.get(TransformStream.prototype, "readable", pair);
          writable = Reflect.get(TransformStream.prototype, "writable", pair);
        } catch { return Reflect.apply(method, input, args); }
        if (Reflect.get(WritableStream.prototype, "locked", writable)) return Reflect.apply(method, input, args);
        // A byte pipe may pull synchronously, before pipeThrough returns.
        const links = Array.from(nativePipeObservers, observe => {
          // A foreign receiver must still get the native pipeThrough error.
          try { return observe(input); } catch { return undefined; }
        });
        const output = Reflect.apply(method, input, args) as ReadableStream;
        if (output === readable && Reflect.get(WritableStream.prototype, "locked", writable)) {
          for (const link of links) link?.(output);
        }
        return output;
      },
    });
    if (!Reflect.defineProperty(prototype, "pipeThrough", { ...descriptor, value: wrapped })) return;
    restoreNativePipe = () => {
      if (Object.getOwnPropertyDescriptor(prototype, "pipeThrough")?.value === wrapped) {
        Reflect.defineProperty(prototype, "pipeThrough", descriptor);
      }
    };
  }
  nativePipeObservers.add(observer);
  return () => {
    if (nativePipeObservers.delete(observer) && !nativePipeObservers.size) {
      restoreNativePipe?.();
      restoreNativePipe = undefined;
    }
  };
}

// Register the read reaction before invoking a synchronous Node pull.
// Otherwise a microtask scheduled by pull() can erase the rest of its
// batch before the first fulfilled read reaches the pump.
function readWithPendingPull(stream: ReadableStream<any>, reader: ReadableStreamDefaultReader<any>) {
  const node = readableNodeState(stream);
  if (!node) return reader.read();
  const { controller, state } = node;
  const pull = controller.pullAlgorithm;
  if (controller.pulling || typeof pull !== "function") return reader.read();
  const deferred = (...args: unknown[]) => Promise.resolve().then(() => {
    if (state.state === "readable" && !controller.closeRequested) return pull.apply(controller, args);
  });
  controller.pullAlgorithm = deferred;
  try {
    return reader.read();
  } finally {
    if (controller.pullAlgorithm === deferred) controller.pullAlgorithm = pull;
  }
}

// A default reader dequeues buffered chunks synchronously, but its promise
// exposes the value only in a later microtask. A same-turn controller.error()
// can discard the rest of the queue in between. On Node, recognize its array
// and ring-buffer queues so we can submit each already-buffered value to the
// writer in the same turn. Only reader.read() ever advances the queue.
function createBufferedDrain(
  stream: ReadableStream<any>, reader: ReadableStreamDefaultReader<any>,
  sourceFailed: (reason: unknown) => void,
) {
  const node = readableNodeState(stream);
  if (!node) return;
  const { state, controller, bytes } = node;
  return (write: (chunk: any, moreBuffered: boolean) => boolean) => {
    const queue = controller.queue;
    if (state.state !== "readable" || !queue?.length) return;
    // Byte controllers store buffer slices, not default-controller pairs.
    const peekBytes = () => {
      const entry = Array.isArray(queue) ? queue[0] : queue.peek();
      return new Uint8Array(entry.buffer, entry.byteOffset, entry.byteLength);
    };
    const peek = bytes ? (Array.isArray(queue) || typeof queue.peek === "function" ? peekBytes : undefined)
      : Array.isArray(queue) && Object.hasOwn(queue[0], "value")
      ? () => queue[0].value
      : typeof queue.peekPairValue === "function" ? () => queue.peekPairValue() : undefined;
    if (!peek) return;
    // Let Node recheck demand after the batch using its normal pull reaction.
    // A read must free capacity before size()/write(), but a synchronous pull
    // could otherwise error the source and discard the rest of the queue.
    const pull = controller.pullAlgorithm;
    const deferPull = () => {
      controller.pullAgain = true;
      return Promise.resolve();
    };
    if (!controller.closeRequested && !controller.pulling && controller.highWaterMark > 0 &&
        typeof pull === "function") controller.pullAlgorithm = deferPull;
    try {
      // Snapshot each batch, including a backlog supplied by a later pull.
      // Only chunks added during the drain are synchronous refills.
      let backlog = queue.length;
      while (state.state === "readable" && controller.queue === queue && queue.length) {
        const chunk = peek();
        void reader.read().catch(sourceFailed);
        if (!write(chunk, --backlog > 0)) break;
      }
    } finally {
      // Closing or erroring the stream clears its algorithms.
      if (controller.pullAlgorithm === deferPull) controller.pullAlgorithm = pull;
    }
    return true;
  };
}

export function withExactResponse<C, T, ThrowOnError extends boolean = false>(
  client: C, call: (client: C, transport: TransportOptions) => RequestResult<T, unknown, false>,
  operation: ExactOperation, hooks: Record<string, any>, fetcher: Fetcher, operationKey: string,
): RequestResult<T, unknown, ThrowOnError> {
  const exactClient = client as { getConfig?: Function; interceptors?: { request?: RequestInterceptors; response?: ResponseInterceptors } };
  const throwOnError = hooks.throwOnError;
  const responseHooks = exactClient.interceptors?.response;
  const interceptors = typeof responseHooks?.use === "function" && typeof responseHooks.eject === "function" ? responseHooks : undefined;
  const getConfig = typeof exactClient.getConfig === "function" ? exactClient.getConfig : undefined;
  const releases: Array<() => void> = [];
  let latestResponse: Response | undefined;
  let hookFailed = false;
  let tailDeferred = false;
  let clientDone = false;
  let invocationClosed = false;
  let selectedResponse: Response | undefined;
  const observedResponses = new Set<Response>();
  const fetchedResponses = new Set<Response>();
  const cloneSources = new WeakMap<ReadableStream<unknown>, Response>();
  const nativeLinks = new WeakMap<ReadableStream, { body: ReadableStream; confirmed: boolean; selected: boolean }>();
  const nativeCloneBodies = new WeakMap<Response, ReadableStream<Uint8Array>>();
  const hookedResponses = new WeakSet<Response>();
  const installedAdapters = new Map<Response, ReturnType<typeof installErrorAdapter>>();
  const decodedByAdapter = new WeakSet<Response>();
  const adapt = (response: Response) => {
    const existing = installedAdapters.get(response);
    if (existing) return existing.response;
    if (response.ok) {
      if (operation.streamStatuses?.includes(response.status)) return response;
      const adapter = installBoundedTextAdapter(response, () => effectiveSignal);
      installedAdapters.set(response, adapter);
      return adapter.response;
    }
    const adapter = installErrorAdapter(response, operation, () => {
      decodedByAdapter.add(response);
      decodedByAdapter.add(adapter.response);
    }, () => effectiveSignal);
    installedAdapters.set(response, adapter);
    return adapter.response;
  };
  const origGetReaders = new WeakMap<ReadableStream<any>, () => ReadableStreamDefaultReader<any>>();
  const nativeBodies = new WeakMap<ReadableStream<any>, ReadableStream<any>>();
  const isStreamTerminated = (s: ReadableStream<any>): boolean => {
    if (s.locked) {
      // Node's native body consumers can keep their reader locked even after
      // EOF (e.g. JSON parsing failed). A live reader still owns its branch.
      const state = nodeStreamState(nativeBodies.get(s) ?? s)?.state.state;
      return state === "closed" || state === "errored";
    }
    const getReader = origGetReaders.get(s) ?? s.getReader.bind(s);
    let reader: ReadableStreamDefaultReader<any>;
    try {
      reader = getReader();
    } catch {
      return false;
    }
    // Per WHATWG Streams ReadableStreamReaderGenericRelease, releaseLock() rejects the
    // existing closed promise in place when the stream is still "readable", and replaces it
    // with a new promise when the stream is already "closed" or "errored".
    const prevClosed = reader.closed;
    prevClosed?.catch?.(() => {});
    try { reader.releaseLock(); } catch {}
    const nextClosed = reader.closed;
    nextClosed?.catch?.(() => {});
    return Boolean(prevClosed && nextClosed !== prevClosed);
  };
  // A locked tee sibling must be retried on unlock even when there is no
  // replacement wrapper whose completion would trigger deferred cleanup.
  const pendingDiscarded = new Set<Response>();
  const watchedReaders = new WeakSet<ReadableStreamReader<Uint8Array>>();
  const cancelDiscardedBody = (response: Response) => {
    const body = response.body;
    if (body?.locked) {
      pendingDiscarded.add(response);
      // A frozen native clone can swap in a branch and lock it before we
      // see it. Node rejects the active reader's closed promise on release.
      const reader = nativeCloneBodies.has(response) && readableNodeState(body)?.state.reader;
      if (reader && !watchedReaders.has(reader)) {
        watchedReaders.add(reader);
        void reader.closed.catch(() => {
          if (pendingDiscarded.has(response)) cancelDiscardedBody(response);
        });
      }
      return;
    }
    pendingDiscarded.delete(response);
    if (body) {
      // A tee's cancellation can wait for its other branch.
      void body.cancel().catch(() => {});
    }
  };
  const cancelPendingDiscarded = () => {
    for (const response of pendingDiscarded) cancelDiscardedBody(response);
  };
  const canHook = (target: object, key: PropertyKey) =>
    Object.isExtensible(target) && Object.getOwnPropertyDescriptor(target, key)?.configurable !== false;
  const streamMethods = ["getReader", "cancel", "tee", "pipeTo", "pipeThrough", "values", Symbol.asyncIterator];
  const canHookStream = (stream: ReadableStream<any>) => streamMethods.every(key => canHook(stream, key));
  const defineSafe = (target: object, key: PropertyKey, value: unknown) => {
    if (!canHook(target, key)) return;
    Reflect.defineProperty(target, key, { configurable: true, writable: true, value });
  };
  const isDictionary = (value: unknown) =>
    value == null || typeof value === "object" || typeof value === "function";
  const pipeOptions = (opts?: StreamPipeOptions) => {
    const { preventAbort, preventCancel, preventClose, signal } = opts ?? {};
    return { preventAbort, preventCancel, preventClose, signal };
  };
  // Node accepts signals from outside this realm. Let native streams report
  // malformed options without bypassing tracking based on prototype identity.
  const invalidPipeSignal = (signal?: AbortSignal) => signal !== undefined &&
    (signal === null || typeof signal !== "object" || !("aborted" in signal) ||
      (typeof signal.addEventListener !== "function" && !signal.aborted));
  // The native locked getters check internal slots across realms without
  // acquiring a lock. Leave malformed pairs to native pipeThrough validation.
  const streamLocked = (prototype: object, stream: unknown): boolean | undefined => {
    try { return Reflect.get(prototype, "locked", stream); }
    catch { return undefined; }
  };
  // A pipe pair may supply an unrelated readable that lazily consumes the
  // original response. Only propagate clone ancestry through a matched pair.
  const isTransformPair = (pair: ReadableWritablePair, readable: ReadableStream, writable: WritableStream) => {
    if (typeof TransformStream === "undefined") return false;
    try {
      return Reflect.get(TransformStream.prototype, "readable", pair) === readable &&
        Reflect.get(TransformStream.prototype, "writable", pair) === writable;
    } catch { return false; }
  };
  // Use the same pipe promise for pipeTo and pipeThrough. The returned readable
  // can be entirely independent of the writable and says nothing about its completion.
  const hookPipes = (stream: ReadableStream<any>, pipeTo: ReadableStream["pipeTo"]) => {
    const origPipeThrough = stream.pipeThrough.bind(stream);
    defineSafe(stream, "pipeTo", pipeTo);
    defineSafe(stream, "pipeThrough", (...args: Parameters<ReadableStream["pipeThrough"]>) => {
      const [transform, opts] = args;
      if (transform == null || !isDictionary(transform) || !isDictionary(opts)) return origPipeThrough(...args);
      const { readable } = transform;
      if (streamLocked(ReadableStream.prototype, readable) === undefined) {
        // Native validation stops here, before consulting transform.writable.
        return origPipeThrough({ readable, get writable() { return transform.writable; } }, opts);
      }
      const { writable } = transform;
      if (streamLocked(WritableStream.prototype, writable) === undefined) {
        return origPipeThrough({ readable, writable }, opts);
      }
      // Option getters can acquire either lock. Validate after conversion and
      // pass only the snapshot to native pipeThrough for synchronous errors.
      const options = pipeOptions(opts);
      if (stream.locked || streamLocked(WritableStream.prototype, writable) || invalidPipeSignal(options.signal)) {
        return origPipeThrough({ readable, writable }, options);
      }
      void pipeTo(writable, options).catch(() => {});
      const source = cloneSources.get(stream);
      const link = nativeLinks.get(stream);
      if ((source || link) && isTransformPair(transform, readable, writable)) {
        if (source) cloneSources.set(readable, source);
        if (link) nativeLinks.set(readable, link);
        hookWatchedStream(readable);
      }
      return readable;
    });
  };
  const watchBodyUnlock = (branch: ReadableStream<unknown>) => {
    if (origGetReaders.has(branch)) return;
    const notifyUnlock = () => {
      if (!branch.locked) cancelPendingDiscarded();
    };
    // An interceptor may start piping before it returns a replacement.
    const origPipeTo = branch.pipeTo.bind(branch);
    hookPipes(branch, (...args) => {
      const promise = origPipeTo(...args);
      void promise.then(notifyUnlock, notifyUnlock);
      return promise;
    });
    const origGetReader = branch.getReader.bind(branch);
    origGetReaders.set(branch, origGetReader);
    defineSafe(branch, "getReader", (...args: any[]) => {
      const reader = (origGetReader as any)(...args);
      const release = reader.releaseLock.bind(reader);
      reader.releaseLock = () => {
        const result = release();
        notifyUnlock();
        return result;
      };
      return reader;
    });
    const b = branch as any;
    const origAsyncIter = typeof b[Symbol.asyncIterator] === "function" ? b[Symbol.asyncIterator].bind(branch) : undefined;
    const origValues = typeof b.values === "function" ? b.values.bind(branch) : undefined;
    const wrapWatchedIter = (iter: any) => {
      for (const method of ["next", "return", "throw"]) {
        if (typeof iter[method] !== "function") continue;
        const original = iter[method].bind(iter);
        iter[method] = (...args: any[]) => {
          const promise = original(...args);
          void Promise.resolve(promise).then(notifyUnlock, notifyUnlock);
          return promise;
        };
      }
      return iter;
    };
    if (origValues) defineSafe(branch, "values", (...args: any[]) => wrapWatchedIter(origValues(...args)));
    if (origAsyncIter) defineSafe(branch, Symbol.asyncIterator, (...args: any[]) => wrapWatchedIter(origAsyncIter(...args)));
  };
  const hookedWatchedStreams = new WeakSet<ReadableStream<unknown>>();
  const hookWatchedStream = (branch: ReadableStream<unknown>) => {
    if (hookedWatchedStreams.has(branch)) return;
    hookedWatchedStreams.add(branch);
    watchBodyUnlock(branch);
    const origTee = branch.tee.bind(branch);
    defineSafe(branch, "tee", () => {
      const [a, b] = origTee();
      const source = cloneSources.get(branch);
      const link = nativeLinks.get(branch);
      if (source) {
        cloneSources.set(a, source);
        cloneSources.set(b, source);
      }
      if (link) {
        nativeLinks.set(a, link);
        nativeLinks.set(b, link);
      }
      hookWatchedStream(a);
      hookWatchedStream(b);
      return [a, b];
    });
  };
  // Install hooks on a separate object when a method cannot be replaced. All
  // native methods and accessors still run on their original receiver, so a
  // BYOB reader, its closed promise and the Response share the same queue.
  const trackingView = <T extends object>(original: T): T => {
    const methods = new WeakMap<Function, Function>();
    return new Proxy(Object.create(original) as T, {
      get(view, key) {
        if (Object.hasOwn(view, key)) return Reflect.get(view, key);
        const value = Reflect.get(original, key, original);
        if (typeof value !== "function" || key === "constructor") return value;
        let bound = methods.get(value);
        if (!bound) {
          bound = value.bind(original) as Function;
          methods.set(value, bound);
        }
        return bound;
      },
    });
  };
  const interceptorViews = new WeakMap<Response, Response>();
  const interceptorResponse = (response: Response) => interceptorViews.get(response) ?? response;
  // Private hooks go directly on the view. Interceptor writes must also
  // reach the original, which is returned when a hook passes its input on.
  const viewDescriptor = (view: Response, response: Response, key: PropertyKey) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(response, key);
    // A frozen data property pins the proxy's get result to its mirrored value.
    // Mirror the tracked clone so the native method runs on the real Response.
    if (key === "clone" && descriptor && descriptor.value === Response.prototype.clone) {
      descriptor.value = view.clone;
    }
    return descriptor;
  };
  const mirrorLockedResponse = (target: Response, view: Response, response: Response) => {
    for (const key of Reflect.ownKeys(response)) {
      if (!Reflect.defineProperty(target, key, viewDescriptor(view, response, key)!)) return false;
    }
    return Reflect.preventExtensions(target);
  };
  const forwardMutations = (view: Response, response: Response) => new Proxy(Object.create(view) as Response, {
    // Keep the private body and clone hooks inherited. A locked target must
    // have exactly the own keys reported by ownKeys, including symbols.
    preventExtensions(target) {
      return Reflect.preventExtensions(response) && mirrorLockedResponse(target, view, response);
    },
    isExtensible(target) {
      if (!Reflect.isExtensible(response) && Reflect.isExtensible(target)) mirrorLockedResponse(target, view, response);
      return Reflect.isExtensible(target);
    },
    get(target, key) {
      // Read mirrored sealed fields on their original receiver. A writable
      // value can change through either reference after it was mirrored.
      const local = Reflect.getOwnPropertyDescriptor(target, key);
      if (local && key === "clone") {
        const descriptor = viewDescriptor(view, response, key);
        if (descriptor && "value" in descriptor) return descriptor.value;
      }
      return Reflect.get(local ? response : view, key);
    },
    has(target, key) {
      if (!Object.hasOwn(response, key)) Reflect.deleteProperty(target, key);
      return Reflect.has(response, key);
    },
    ownKeys(target) {
      // A configurable field may have been deleted via the original reference.
      for (const key of Reflect.ownKeys(target)) {
        if (!Object.hasOwn(response, key)) Reflect.deleteProperty(target, key);
      }
      return Reflect.ownKeys(response);
    },
    getOwnPropertyDescriptor(target, key) {
      const descriptor = viewDescriptor(view, response, key);
      if (!descriptor) {
        Reflect.deleteProperty(target, key);
        return;
      }
      if (!descriptor.configurable || Object.hasOwn(target, key)) Reflect.defineProperty(target, key, descriptor);
      return descriptor;
    },
    set(_target, key, value) {
      return Reflect.set(response, key, value);
    },
    defineProperty(target, key, descriptor) {
      if (!Reflect.defineProperty(response, key, descriptor)) return false;
      const actual = viewDescriptor(view, response, key)!;
      return (actual.configurable && !Object.hasOwn(target, key)) || Reflect.defineProperty(target, key, actual);
    },
    deleteProperty(target, key) {
      return Reflect.deleteProperty(response, key) && Reflect.deleteProperty(target, key);
    },
  });
  const trackingResponse = (response: Response, body: ReadableStream<Uint8Array>) => {
    const stream = trackingView(body);
    nativeBodies.set(stream, body);
    const replacement = trackingView(response);
    // clone() replaces the native body. Expose its new branch for tracking.
    Object.defineProperty(replacement, "body", {
      configurable: true, get: () => response.body === body ? stream : response.body,
    });
    return replacement;
  };
  const attachDeferredCancel = (selected: Response, stream: ReadableStream<Uint8Array>, discarded: Response[]) => {
    let remaining = 1;
    let done = false;
    for (const response of discarded) {
      const body = interceptorResponse(response).body;
      if (body) hookWatchedStream(body);
    }
    const retryCancelPending = () => {
      if (!done || pendingDiscarded.size === 0) return;
      cancelPendingDiscarded();
      if (pendingDiscarded.size > 0) {
        queueMicrotask(() => { if (done && pendingDiscarded.size > 0) cancelPendingDiscarded(); });
      }
    };
    const finishOne = () => {
      if (done) return;
      if (--remaining > 0) return;
      done = true;
      for (const response of discarded) pendingDiscarded.add(response);
      retryCancelPending();
    };
    const hookBranch = (res: Response | undefined, target: ReadableStream<any> | null) => {
      let branchDone = false;
      let currentStream = target;
      const finish = (settlePromise?: Promise<unknown>) => {
        if (!branchDone) {
          branchDone = true;
          finishOne();
        } else if (done && pendingDiscarded.size > 0) {
          cancelPendingDiscarded();
        }
        if (settlePromise) {
          void Promise.resolve(settlePromise).then(retryCancelPending, retryCancelPending);
        }
      };
      const hookStream = (s: ReadableStream<any>, onFinish: (settlePromise?: Promise<unknown>) => void) => {
        const origCancel = s.cancel.bind(s);
        const origGetReader = s.getReader.bind(s);
        const origPipeTo = s.pipeTo.bind(s);
        const origTee = s.tee.bind(s);
        origGetReaders.set(s, origGetReader);
        const t = s as any;
        const origAsyncIter = typeof t[Symbol.asyncIterator] === "function" ? t[Symbol.asyncIterator].bind(s) : undefined;
        const origValues = typeof t.values === "function" ? t.values.bind(s) : undefined;
        const wrapIter = (iter: any, preventCancel = false) => {
          const next = iter.next.bind(iter);
          const ret = iter.return?.bind(iter);
          const thr = iter.throw?.bind(iter);
          let iterDone = false;
          let pendingNext = 0;
          let cancelPending = false;
          let cancelSettlePromise: Promise<unknown> | undefined;
          const finishFromCancel = () => {
            if (!cancelPending) return;
            cancelPending = false;
            onFinish(cancelSettlePromise);
          };
          iter.next = (...args: any[]) => {
            if (iterDone) return next(...args);
            pendingNext++;
            return next(...args).then(
              (res: any) => {
                pendingNext--;
                if (res?.done) {
                  iterDone = true;
                  cancelPending = false;
                  onFinish();
                } else if (cancelPending && pendingNext === 0) {
                  finishFromCancel();
                }
                return res;
              },
              (err: any) => {
                pendingNext--;
                iterDone = true;
                if (cancelPending && pendingNext === 0) {
                  finishFromCancel();
                } else if (isStreamTerminated(s)) {
                  onFinish();
                }
                throw err;
              },
            );
          };
          const handleTerminate = (fn: (...a: any[]) => any, args: any[]) => {
            if (iterDone || preventCancel) {
              iterDone = true;
              const promise = fn(...args);
              if (preventCancel) {
                void Promise.resolve(promise).then(
                  () => { if (isStreamTerminated(s)) onFinish(); },
                  () => { if (isStreamTerminated(s)) onFinish(); },
                );
              }
              return promise;
            }
            iterDone = true;
            const promise = fn(...args);
            if (pendingNext === 0) {
              onFinish(promise);
            } else {
              cancelPending = true;
              cancelSettlePromise = promise;
              void Promise.resolve(promise).then(
                () => { if (cancelPending) finishFromCancel(); },
                () => { if (cancelPending) finishFromCancel(); },
              );
            }
            return promise;
          };
          if (ret) iter.return = (...args: any[]) => handleTerminate(ret, args);
          if (thr) iter.throw = (...args: any[]) => handleTerminate(thr, args);
          return iter;
        };
        defineSafe(s, "cancel", (...args: Parameters<ReadableStream["cancel"]>) => {
          const wasLocked = s.locked;
          const promise = origCancel(...args);
          // Cancel synchronously closes an unlocked stream; trigger deferred cleanup immediately
          // so wrappers forwarding cancel() to a cloned sibling do not deadlock waiting on it,
          // and retry once the cancel promise settles in case a reader releases asynchronously.
          if (!wasLocked) onFinish(promise);
          return promise;
        });
        const getTrackedReader = (...args: any[]) => {
          const reader: any = (origGetReader as any)(...args);
          const origReaderCancel = reader.cancel.bind(reader);
          const origReleaseLock = typeof reader.releaseLock === "function" ? reader.releaseLock.bind(reader) : undefined;
          let released = false;
          if (origReleaseLock) {
            reader.releaseLock = () => {
              const prevClosed = reader.closed;
              released = true;
              const ret = origReleaseLock();
              if (prevClosed && reader.closed !== prevClosed) onFinish();
              return ret;
            };
          }
          // Native readers already signal completion through closed. Keep
          // their read promise intact so the pump resumes before a queued
          // controller.error() can discard the rest of the batch.
          if (reader.closed && typeof reader.closed.then === "function") {
            reader.closed.then(
              () => { if (!released) onFinish(); },
              () => { if (!released) onFinish(); },
            );
          } else {
            const origRead = reader.read.bind(reader);
            reader.read = (...rArgs: any[]) => origRead(...rArgs).then(
              (res: any) => { if (res?.done) onFinish(); return res; },
              (err: any) => { if (!released) onFinish(); throw err; },
            );
          }
          reader.cancel = (...cArgs: any[]) => {
            const wasReleased = released;
            const promise = origReaderCancel(...cArgs);
            if (!wasReleased) onFinish(promise);
            return promise;
          };
          return reader;
        };
        defineSafe(s, "getReader", getTrackedReader);
        hookPipes(s, async (dest, opts) => {
          if (streamLocked(WritableStream.prototype, dest) === undefined || !isDictionary(opts)) {
            return origPipeTo(dest, opts);
          }
          const options = pipeOptions(opts);
          if (s.locked) return origPipeTo(dest, options);
          if (streamLocked(WritableStream.prototype, dest) !== false || invalidPipeSignal(options.signal)) {
            // Leave invalid or locked destinations to the native pipe.
            try {
              await origPipeTo(dest, options);
            } finally {
              if (isStreamTerminated(s)) onFinish();
            }
            return;
          }
          if (isStreamTerminated(s)) {
            // Let native pipeTo decide which error wins when both sides have
            // finished. It can release both locks before returning the promise.
            const pipe = origPipeTo(dest, options);
            onFinish(pipe);
            return pipe;
          }

          // Disturb the real body without consuming a chunk, even if backpressure
          // or an aborted signal prevents the first pull. Zero capacity prevents
          // reads, and the queued close with preventCancel releases the lock
          // synchronously. Ignore only this private pipe's expected rejection.
          const marker = new WritableStream({}, { highWaterMark: 0 });
          void marker.close();
          const body = nativeBodies.get(s) ?? s;
          void ReadableStream.prototype.pipeTo.call(body, marker, { preventCancel: true }).catch(() => {});

          let reader: ReadableStreamDefaultReader<any> = getTrackedReader();
          const writer = WritableStream.prototype.getWriter.call(dest);
          const { signal, preventAbort, preventCancel, preventClose } = options;
          type End = { kind: "close" | "source" | "destination" | "abort"; reason?: unknown };
          let stopped = false;
          let reading = false;
          let lastWrite: Promise<void> | undefined;
          let stop!: (end: End) => void;
          const finished = new Promise<End>(resolve => {
            stop = end => {
              if (stopped) return;
              stopped = true;
              resolve(end);
            };
          });
          const sourceFailed = (reason: unknown) => stop({ kind: "source", reason });
          const destinationFailed = (reason: unknown) => stop({ kind: "destination", reason });
          void reader.closed.then(() => stop({ kind: "close" }), sourceFailed);
          const destinationClosed = () => destinationFailed(new TypeError("Destination WritableStream is closed"));
          void writer.closed.then(destinationClosed, destinationFailed);
          const abort = () => {
            if (stopped) return;
            stop({ kind: "abort", reason: signal!.reason });
            if (reading) {
              // Withdraw only a pending read. A fulfilled read must still be
              // written before shutdown. Hold both locks throughout cleanup.
              reader.releaseLock();
              reader = getTrackedReader();
            }
          };
          let watched = signal;
          try {
            // A queued close rejects all writes but can leave desiredSize
            // positive and writer.closed pending until the source cancels.
            if (signal?.aborted) abort();
            else if (destinationClosing(dest)) destinationClosed();
            else if (signal) {
              // A dependent signal also observes abort when another listener
              // stops propagation on the caller's signal.
              try { watched = AbortSignal.any([signal]); }
              catch { /* Older runtimes and native-compatible foreign signals. */ }
              watched!.addEventListener("abort", abort, { once: true });
            }
            const pump = async () => {
              const drainBuffered = createBufferedDrain(body, reader, sourceFailed);
              // Both size() and write() can refill indefinitely, even with
              // positive sizes. Finish a buffered batch while capacity lasts,
              // but only a task boundary can renew the allowance.
              const refillLimit = 64;
              let budget = refillLimit;
              const controller = readableNodeState(body)?.controller;
              let previousDepth = controller?.queue?.length ?? 0;
              const write = (chunk: any, moreBuffered = false) => {
                // A shrinking queue is already buffered work. Only charge
                // replenished demand, including refills across writer.ready.
                const depth = controller?.queue?.length ?? 0;
                if (depth >= previousDepth && !controller?.closeRequested) budget--;
                previousDepth = depth;
                lastWrite = writer.write(chunk);
                void lastWrite.catch(destinationFailed);
                const remaining = writer.desiredSize;
                return (moreBuffered || budget > 0) && !stopped && (remaining ?? 0) > 0;
              };
              while (!stopped) {
                if (budget <= 0) {
                  // Only a task boundary gives timer-based aborts a chance to run.
                  await new Promise<void>(resolve => setTimeout(resolve, 0));
                  budget = refillLimit;
                  continue;
                }
                // desiredSize is in strategy units. Only the real write can
                // tell us whether there is room for another read.
                if ((writer.desiredSize ?? 0) <= 0) {
                  await writer.ready;
                  if (stopped || (writer.desiredSize ?? 0) <= 0) return;
                }
                if (drainBuffered?.(write)) {
                  if (budget > 0) await Promise.resolve();
                  continue;
                }
                let step;
                reading = true;
                try {
                  step = await readWithPendingPull(body, reader);
                } catch (reason) {
                  sourceFailed(reason);
                  return;
                } finally {
                  reading = false;
                }
                if (step.done) return;
                // A pending read owns the first chunk of this pull. Submit
                // the rest before a task yield can let a source error erase it.
                const buffered = (controller?.queue?.length ?? 0) > 0;
                if (write(step.value, buffered) && buffered) drainBuffered?.(write);
              }
            };
            const pumping = pump().catch(destinationFailed);
            const { kind, reason } = await finished;
            // A close/error can precede delivery of the final fulfilled read.
            // Destination failure instead cancels or releases a pending read.
            if (reading && kind !== "destination") await pumping;
            // An abort only cancels a still-readable source. Cancelling an
            // errored reader would replace the abort reason with its error.
            const cancelSource = () => {
              if (preventCancel) return;
              if (kind === "abort" && nodeStreamState(body)?.state.state === "errored") return;
              return reader.cancel(reason);
            };
            // Cancel promptly on an abort even if a sink write is stalled
            // waiting for that cancellation. Let accepted writes finish
            // before aborting the writer.
            if (kind === "abort" && lastWrite) {
              const cancel = cancelSource();
              const shutdown = lastWrite.then(() => preventAbort ? undefined : writer.abort(reason));
              // Keep the writer locked even if cancellation fails first.
              try {
                await Promise.all([cancel, shutdown]);
              } finally {
                await shutdown.catch(() => {});
              }
              throw reason;
            }
            if (kind !== "destination" && lastWrite) await lastWrite;
            if (kind === "close") {
              if (!preventClose) await writer.close();
              return;
            }
            const actions = [];
            if (kind !== "destination" && !preventAbort) actions.push(writer.abort(reason));
            if (kind !== "source") actions.push(cancelSource());
            await Promise.all(actions);
            throw reason;
          } finally {
            stopped = true;
            watched?.removeEventListener?.("abort", abort);
            reader.releaseLock();
            writer.releaseLock();
          }
        });
        defineSafe(s, "tee", () => {
          const [a, b] = origTee();
          remaining += 2;
          hookBranch(undefined, a);
          hookBranch(undefined, b);
          onFinish();
          return [a, b];
        });
        const trackedIterator = (create: (...args: any[]) => any) => (opts?: { preventCancel?: boolean }) => {
          if (!isDictionary(opts)) return create(opts);
          const preventCancel = Boolean(opts?.preventCancel);
          return wrapIter(create({ preventCancel }), preventCancel);
        };
        if (origValues) defineSafe(s, "values", trackedIterator(origValues));
        if (origAsyncIter) defineSafe(s, Symbol.asyncIterator, trackedIterator(origAsyncIter));
      };
      if (res) {
        const r = res as any;
        for (const method of ["text", "json", "arrayBuffer", "bytes", "blob", "formData"] as const) {
          if (typeof r[method] === "function") {
            const orig = r[method].bind(res);
            defineSafe(res, method, (...args: any[]) => Promise.resolve(orig(...args)).then(
              (value) => { finish(); return value; },
              (err) => {
                if (!currentStream || isStreamTerminated(currentStream)) finish();
                throw err;
              },
            ));
          }
        }
        if (typeof res.clone === "function") {
          const origClone = res.clone.bind(res);
          defineSafe(res, "clone", () => {
            const cloned = origClone();
            remaining++;
            hookBranch(cloned, cloned.body);
            if (res.body && res.body !== currentStream) {
              currentStream = res.body;
              hookStream(res.body, finish);
            }
            return cloned;
          });
        }
      }
      if (target) hookStream(target, finish);
      else finish();
    };
    hookBranch(selected, stream);
  };
  // Newer Node versions bypass the public tee() method in Response.clone().
  // Default tee branches share a pull algorithm. Byte branches have separate
  // pulls, so wait for the selected branch to read the locked source itself.
  // A body swap alone is insufficient: a lazy wrapper can still need it.
  const nativeSibling = (response: Response, body: ReadableStream<Uint8Array>,
    selected: ReadableStream, onRead?: () => void) => {
    const original = nativeCloneBodies.get(response);
    if (!original || original === body || !original.locked) return false;
    const left = readableNodeState(body);
    const right = readableNodeState(selected);
    if (!left || !right || left.bytes !== right.bytes) return false;
    const pull = right.controller.pullAlgorithm;
    if (typeof pull !== "function") return false;
    if (!left.bytes) return left.controller.pullAlgorithm === pull;
    const source = readableNodeState(original);
    // Sampling a byte clone disturbs it permanently. Subsequent pulls can
    // still prove that it reads from the same locked source, including on
    // push-driven byte streams without a pull() callback.
    if (onRead && source) {
      const sourceDemand = () => {
        const reader = source.state.reader;
        const rState = reader?.[source.key];
        return {
          reader,
          reads: (rState?.readRequests?.length ?? 0) + (rState?.readIntoRequests?.length ?? 0),
          pullIntos: source.controller.pendingPullIntos?.length ?? 0,
        };
      };
      const probe = (...args: unknown[]) => {
        if (response.body !== body) {
          right.controller.pullAlgorithm = pull;
          return pull.apply(right.controller, args);
        }
        // Either branch may have already disturbed the source. Detect a
        // dequeue, new demand, or queued read request on that source directly.
        const { disturbed } = source.state;
        const { queueTotalSize, pulling, pullAgain } = source.controller;
        const before = sourceDemand();
        const result = pull.apply(right.controller, args);
        const after = sourceDemand();
        const readSource = (!disturbed && source.state.disturbed) ||
          source.controller.queueTotalSize < queueTotalSize ||
          (!pulling && source.controller.pulling) || (!pullAgain && source.controller.pullAgain) ||
          after.reader !== before.reader ||
          after.reads > before.reads ||
          after.pullIntos > before.pullIntos;
        // A lazy wrapper can pull through the original branch instead.
        // Only discard a sibling that did not itself request the bytes.
        if (readSource) {
          right.controller.pullAlgorithm = pull;
          if (!left.controller.pulling && response.body === body) onRead();
        }
        return result;
      };
      right.controller.pullAlgorithm = probe;
    }
    return false;
  };
  const observePipes = (response: Response) => {
    const original = nativeCloneBodies.get(response);
    if (!original || !readableNodeState(original)) return;
    const getBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")?.get;
    if (!getBody) return;
    const linkFor = (input: ReadableStream) => {
      const previous = nativeLinks.get(input);
      if (previous) return previous;
      const body = getBody.call(response);
      if (!body || body === original || body === input) return;
      // Only probe Node's second byte tee branch. Its cancel algorithm
      // stays intact even when another interceptor is watching the pull.
      // A matching source read confirms the sibling.
      const node = readableNodeState(input);
      if (!node || (node.bytes && node.controller.cancelAlgorithm?.name !== "cancel2Algorithm")) return;
      const link = { body, confirmed: false, selected: false };
      link.confirmed = nativeSibling(response, body, input, () => {
        link.confirmed = true;
        if (link.selected) cancelDiscardedBody(response);
      });
      if (link.confirmed || node.bytes) return link;
    };
    const stop = observeNativePipes(input => {
      const link = linkFor(input);
      if (link) return output => nativeLinks.set(output, link);
    });
    return (replacement?: Response) => {
      stop?.();
      // A later interceptor may pipe this branch through its own stream
      // hooks, after the native pipe observer has been removed.
      if (!replacement || replacement === response) return;
      const input = replacement.body;
      if (!input || nativeLinks.has(input)) return;
      const link = linkFor(input);
      if (link) {
        nativeLinks.set(input, link);
        hookWatchedStream(input);
      }
    };
  };
  const cancelDiscardedResponses = (selected?: Response, final = false) => {
    const selectedBody = selected?.body;
    const cloneSource = selectedBody && cloneSources.get(selectedBody);
    const link = selectedBody && nativeLinks.get(selectedBody);
    if (final && link) link.selected = true;
    const discarded: Response[] = [];
    for (const response of observedResponses) {
      const body = response.body;
      if (response === selected || body === selectedBody) continue;
      // Only a known sibling can be cancelled immediately. An unhookable
      // clone changes the source body even when a lazy wrapper still needs it.
      if (body && selectedBody && ((cloneSource && cloneSources.get(body) === cloneSource) ||
          (link?.body === body ? link.confirmed :
            nativeSibling(response, body, selectedBody, final ? () => cancelDiscardedBody(response) : undefined)))) {
        cancelDiscardedBody(response);
      } else discarded.push(response);
    }
    if (!discarded.length) return;
    // When a replacement Response was not produced by fetch and has a live unread body, an
    // interceptor may have wrapped an observed response's body lazily (e.g.
    // ReadableStream.from(tap(res.body))). Defer cancelling unlocked sources until the selected
    // body finishes, cancels, or errors.
    if (selected && !fetchedResponses.has(cloneSource ?? selected) && selectedBody != null && !selected.bodyUsed) {
      if (final) {
        // Response.clone() can replace both branches without calling the
        // public body.tee(), so the response itself needs a clone hook too.
        const needsView = !canHook(selected, "clone") || !canHookStream(selectedBody);
        const target = needsView && operation.streamStatuses?.includes(selected.status)
          ? trackingResponse(selected, selectedBody) : selected;
        attachDeferredCancel(target, target.body!, discarded);
        return target;
      }
      return;
    }
    for (const response of discarded) cancelDiscardedBody(response);
  };
  const hookClone = (res: Response) => {
    if (hookedResponses.has(res)) return;
    const ownClone = Reflect.getOwnPropertyDescriptor(res, "clone");
    // A frozen native method must retain both its exact descriptor and its
    // branded receiver. Track the tee on the stream instead of proxying it.
    if (ownClone && !ownClone.configurable && !ownClone.writable && ownClone.value === Response.prototype.clone) {
      if (operation.streamStatuses?.length && res.body) {
        const body = res.body;
        nativeCloneBodies.set(res, body);
        if (!cloneSources.has(body)) cloneSources.set(body, res);
        hookWatchedStream(body);
        hookedResponses.add(res);
        // A clone swaps in a fresh tee branch. Watch it before an interceptor
        // can lock it, without replacing a custom body accessor.
        const getBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")?.get;
        if (getBody && Object.isExtensible(res) && !Object.hasOwn(res, "body") && Object.getPrototypeOf(res) === Response.prototype) {
          Object.defineProperty(res, "body", { configurable: true, get() {
            const branch = getBody.call(this);
            if (branch) watchBodyUnlock(branch);
            return branch;
          } });
        }
      }
      return;
    }
    const protectedClone = !canHook(res, "clone");
    let target = res;
    // Interceptors can lock a body before selection and release it well
    // after the replacement's cancellation has settled.
    if (operation.streamStatuses?.length && res.body) {
      if (!canHookStream(res.body)) target = trackingResponse(res, res.body);
      else if (protectedClone) target = trackingView(res);
      watchBodyUnlock(target.body!);
    }
    if (target !== res) interceptorViews.set(res, forwardMutations(target, res));
    const cloneTarget = protectedClone ? target : res;
    if (typeof res.clone !== "function" || !canHook(cloneTarget, "clone")) return;
    const origClone = res.clone.bind(res);
    const installed = Reflect.defineProperty(cloneTarget, "clone", {
      configurable: true,
      writable: true,
      value: () => {
        const source = (res.body && cloneSources.get(res.body)) ?? res;
        const nativeLink = res.body && nativeLinks.get(res.body);
        const cloned = origClone();
        // clone() replaces the original body with the other branch of the tee.
        if (res.body) {
          cloneSources.set(res.body, source);
          if (nativeLink) nativeLinks.set(res.body, nativeLink);
          hookWatchedStream(res.body);
        }
        if (cloned.body) {
          cloneSources.set(cloned.body, source);
          if (nativeLink) nativeLinks.set(cloned.body, nativeLink);
          hookWatchedStream(cloned.body);
        }
        hookClone(cloned);
        return cloned;
      },
    });
    if (installed) hookedResponses.add(res);
  };
  const dispatchSignal = (signal: AbortSignal): AbortSignal => {
    if (!invocationSignal || signal === invocationSignal) return signal;
    if (!signal || invocationSignal.aborted) return invocationSignal;
    if (signal.aborted) return signal;
    if (typeof AbortSignal.any === "function") return AbortSignal.any([invocationSignal, signal]);

    // Node 18 before 18.17 lacks AbortSignal.any.
    const controller = new AbortController();
    const abort = (event: Event) => controller.abort((event.target as AbortSignal).reason);
    for (const source of [invocationSignal, signal]) {
      source.addEventListener("abort", abort, { once: true, signal: controller.signal });
      releases.push(() => {
        if (selectedResponse?.ok && operation.streamStatuses?.includes(selectedResponse.status)) return;
        source.removeEventListener("abort", abort);
      });
    }
    return controller.signal;
  };
  const dispatchFetch = async (request: Request, init: RequestInit | undefined, delegate: Fetcher, fetch: Fetcher) => {
    // Always combine the invocation signal whenever request.signal does not already carry it,
    // including custom clients whose initial Request is constructed independently, and honor RequestInit.
    const baseSignal = init?.signal ?? request.signal;
    const signal = dispatchSignal(baseSignal);
    const rebuilt = init !== undefined || signal !== request.signal;
    const response = await delegate(rebuilt
      ? new Request(request, {
        ...(request.referrer !== undefined && request.referrer !== "about:client" ? { referrer: request.referrer } : {}),
        ...(request.referrerPolicy ? { referrerPolicy: request.referrerPolicy } : {}),
        ...init,
        signal,
      })
      : request);
    if (invocationClosed) {
      cancelDiscardedBody(response);
      return response;
    }
    effectiveSignal = signal;
    latestResponse = response;
    observedResponses.add(response);
    fetchedResponses.add(response);
    hookClone(response);
    if (!interceptors) return adapt(response);

    const state = acquireDispatcher(interceptors, getConfig);
    const traversed = new Set<ResponseHook[]>();
    const trackedResponses = new Set<Response>();
    const candidates = requestDispatches.get(request) ?? new Set<Dispatch>();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (activeDispatches.get(fetch) === dispatch) activeDispatches.delete(fetch);
      candidates.delete(dispatch);
      if (!candidates.size) requestDispatches.delete(request);
      for (const tracked of trackedResponses) {
        if (responseDispatches.get(tracked) === dispatch) responseDispatches.delete(tracked);
      }
      for (const hooks of traversed) state.forwardedLists.get(hooks)!.active--;
      traversed.clear();
      dispatch.deferredHooks = undefined;
      if (--state.pendingHooks === 0) {
        try {
          for (const methods of state.restoreMethods.values()) methods.restore();
        } finally {
          try { removeDispatchers(state); }
          finally {
            for (const owner of state.restoreMethods.keys()) responseDispatchers.delete(owner);
            for (const getter of state.configGetters) {
              const candidates = facadeDispatchers.get(getter);
              candidates?.delete(state);
              if (!candidates?.size) facadeDispatchers.delete(getter);
            }
          }
        }
      } else evictSupersededHookLists(state);
    };
    const dispatch: Dispatch = {
      adapt,
      state,
      traverse(hooks) {
        const rawHooks = unwrapHooks(hooks);
        if (released || traversed.has(rawHooks)) return;
        traversed.add(rawHooks);
        state.forwardedLists.get(rawHooks)!.active++;
      },
      defer(hooks) {
        const rawHooks = unwrapHooks(hooks);
        this.traverse(rawHooks);
        this.deferredHooks = rawHooks;
        tailDeferred = true;
      },
      owns(response) { return observedResponses.has(response); },
      track(response) {
        latestResponse = response;
        observedResponses.add(response);
        hookClone(response);
        if (!released) {
          trackedResponses.add(response);
          responseDispatches.set(response, this);
        }
        return interceptorResponse(response);
      },
      observePipes,
      select: cancelDiscardedResponses,
      fail() { hookFailed = true; },
      release,
    };
    releases.push(release);
    activeDispatches.set(fetch, dispatch);
    candidates.add(dispatch);
    requestDispatches.set(request, candidates);
    dispatch.track(response);
    return response;
  };
  const wrapFetch = (delegate: Fetcher): Fetcher => {
    // Interceptors can wrap a fetch value they read before replacing it. Only
    // the current value owns dispatch, so calling a saved value cannot recurse.
    const wrapped: Fetcher = (request, init) => wrapped === selectedFetch
      ? dispatchFetch(request, init, delegate, wrapped)
      : delegate(request, init);
    return wrapped;
  };
  const fetch = wrapFetch(fetcher);
  let selectedFetch = fetch;
  let liveOptions: Record<string, any> = hooks;
  const expectedParseAs = operation.streamStatuses?.length ? "stream" : "text";
  protectTransport.set(fetch, (options) => {
    liveOptions = options;
    Object.defineProperties(options, {
      fetch: {
        enumerable: true,
        configurable: false,
        get: () => selectedFetch,
        set(next: Fetcher) {
          if (next !== selectedFetch) selectedFetch = wrapFetch(next);
        },
      },
      throwOnError: {
        enumerable: true,
        configurable: false,
        get: () => false,
        set() {},
      },
      parseAs: {
        enumerable: true,
        configurable: false,
        get: () => expectedParseAs,
        set() {},
      },
    });
  });
  const applyDefaultTimeout = !operation.streamStatuses?.length && hooks.signal == null;
  const timeoutMs = applyDefaultTimeout ? requestTimeoutMs(operation, hooks) : undefined;
  const releaseRequestTransport = acquireRequestTransport(exactClient.interceptors?.request);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const transport: TransportOptions = { fetch, throwOnError: false, parseAs: expectedParseAs };
  if (timeoutMs !== undefined) {
    const timeoutController = new AbortController();
    timeoutId = setTimeout(() => {
      timeoutController.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError"));
    }, timeoutMs);
    (timeoutId as { unref?: () => void }).unref?.();
    transport.signal = timeoutController.signal;
  }
  const invocationSignal: AbortSignal | undefined = transport.signal ?? hooks.signal ?? undefined;
  let effectiveSignal = invocationSignal;
  return (async () => {
    let finalized = false;
    try {
      const result = await call(client, transport);
      clientDone = true;
      selectedResponse = result.response;
      if (selectedResponse) observedResponses.add(selectedResponse);
      cancelDiscardedResponses(selectedResponse);
      if (!result.response.ok && !decodedByAdapter.has(result.response)) {
        for (const adapter of installedAdapters.values()) adapter.restore();
        if (result.response.bodyUsed) {
          throw new TypeError(`${operationKey} consumed an error response before exact decoding (HTTP ${result.response.status})`);
        }
        // Some clients return the final error response without reading its body.
        const error = (await errorForClient(result.response, operation, false, effectiveSignal)) || {};
        if (throwOnError) throw error;
        return hideRequest({ ...result, error });
      }
      if (!result.response.ok && throwOnError) throw result.error;
      for (const adapter of installedAdapters.values()) adapter.restore();
      const decoded = await decodeExactResponse(result, operation, liveOptions, operationKey, effectiveSignal);
      if (decoded.response.ok && operation.streamStatuses?.includes(decoded.response.status)) {
        const target = cancelDiscardedResponses(decoded.response, true);
        finalized = true;
        if (target && target !== decoded.response) {
          return hideRequest({ ...decoded, response: target, data: target.body });
        }
      }
      return hideRequest(decoded);
    } catch (error) {
      selectedResponse = undefined;
      if (!clientDone && !hookFailed && !tailDeferred && latestResponse && !latestResponse.ok && !decodedByAdapter.has(latestResponse) && latestResponse.bodyUsed) {
        if (effectiveSignal?.aborted && error === effectiveSignal.reason) throw error;
        throw new TypeError(`${operationKey} consumed an error response before exact decoding (HTTP ${latestResponse.status})`, { cause: error });
      }
      throw error;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      invocationClosed = true;
      protectTransport.delete(fetch);
      releaseRequestTransport?.();
      for (const adapter of installedAdapters.values()) adapter.restore();
      if (!finalized) cancelDiscardedResponses(selectedResponse, true);
      for (const release of releases) release();
    }
  })() as RequestResult<T, unknown, ThrowOnError>;
}

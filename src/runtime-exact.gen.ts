// Generated from runtime/exact.ts by scripts/generate.mjs.
import { isLosslessNumber, LosslessNumber, parse } from "lossless-json";
import { createClient, jsonBodySerializer } from "@hey-api/client-fetch";
import { countFromDecimal } from "./runtime-counts.gen";

const _U64_MAX = "18446744073709551615";
const _I64_MIN = "-9223372036854775808";
const _I64_MAX = "9223372036854775807";
const _INTEGER_TOKEN = /^-?(0|[1-9]\d*)$/;
const _URL_FIELDS = ["path", "query"] as const;
const _standardBodySerializerSource = Function.prototype.toString.call(jsonBodySerializer.bodySerializer);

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
  selectHeader?: string;
  absent?: ExactPlan;
  present?: ExactPlan;
}
export interface ExactOperation {
  responses: Record<string, ExactPlan>;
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

/** Exactly lossless-json's parse() of the value at the cursor (duplicate keys bail). */
function fastLossless(c = fastSkip()): unknown {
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
      const value = fastLossless();
      // A duplicate bails, and so does an inherited key other than __proto__: lossless-json
      // would assign it, which runs any setter added to Object.prototype. The fallback does
      // that once; the fast path never runs user code.
      if (key in object) {
        if (key !== "__proto__" || _hasOwn.call(object, key)) throw _BAIL;
        Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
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
      array.push(fastLossless());
      c = fastSkip();
      if (c === 0x5d) break;
      if (c !== 0x2c) throw _BAIL;
      _at++;
    }
    _at++;
    return array;
  }
  if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return new LosslessNumber(fastNumber(c));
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
function fastValue(plan: ExactPlan | undefined): unknown {
  const c = fastSkip();
  if (plan !== undefined) {
    if (plan.raw && !plan.fields && !plan.items && !plan.values && !plan.alternatives) return fastLossless(c);
    if (c === 0x6e && plan.nullable) return fastKeyword(c);
    if (plan.alternatives) return walk(fastLossless(c), plan, "response");
    if (plan.kind) {
      let text: string;
      if (c === 0x2d || (c >= 0x30 && c <= 0x39)) text = fastNumber(c);
      else if (c === 0x22 && plan.allowString) text = fastString();
      else throw _BAIL;
      if (plan.kind === "count") countFromDecimal(text);
      else integerFromDecimal(text, plan.format);
      return text;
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
      const value = fastValue(fields && _hasOwn.call(fields, key) ? fields[key] : values);
      // walk() defines each key; plain assignment is the same unless the key is already
      // present (a duplicate) or inherited. lossless-json defines __proto__ but assigns any other
      // inherited key, so those (only possible after Object.prototype was extended) bail.
      if (key in result) {
        if (key !== "__proto__" || _hasOwn.call(result, key)) throw _BAIL;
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
      array.push(fastValue(items));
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

function fastParse(text: string, plan: ExactPlan | undefined, lossless: boolean): unknown {
  if (typeof text !== "string") throw _BAIL;
  _text = text;
  _at = 0;
  try {
    const value = lossless ? fastLossless() : fastValue(plan);
    fastSkip();
    if (_at !== text.length) throw _BAIL;
    return value;
  } finally {
    _text = "";
    _recentKeys.fill(undefined);
  }
}

/** Preserve original numeric tokens, including integer spelling required by settings forms. */
export function parseExactJson(text: string): unknown {
  try { return fastParse(text, undefined, true); } catch { return parse(text); }
}
// lossless-json's stringify(value) with no replacer, space or number stringifiers, step for
// step (the same property reads, toJSON calls and order), minus its per-value option checks.
// Strings that need no escaping are quoted directly instead of through JSON.stringify.
const _NEEDS_ESCAPE = /["\\\u0000-\u001f\ud800-\udfff]/;
function quote(text: string): string {
  return _NEEDS_ESCAPE.test(text) ? JSON.stringify(text) : `"${text}"`;
}

function stringifyLossless(value: unknown): string | undefined {
  if (typeof value === "string") return quote(value);
  if (typeof value === "number") return Number.isFinite(value) ? `${value}` : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null) return "null";
  if (value instanceof Date || value instanceof Boolean || value instanceof Number || value instanceof String) return JSON.stringify(value);
  if (isLosslessNumber(value)) return value.toString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    let text = "[";
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item !== "undefined" && typeof item !== "function") text += stringifyLossless(item) ?? "null";
      else text += "null";
      if (i < value.length - 1) text += ",";
    }
    return text + "]";
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (typeof object.toJSON === "function") return stringifyLossless((object.toJSON as () => unknown)());
    const keys = Object.keys(object);
    if (keys.length === 0) return "{}";
    let text = "{";
    let first = true;
    for (const key of keys) {
      const item = object[key];
      if (typeof item === "undefined" || typeof item === "function" || typeof item === "symbol") continue;
      const serialized = stringifyLossless(item);
      if (serialized === undefined) continue;
      if (first) first = false;
      else text += ",";
      text += quote(key) + ":" + serialized;
    }
    return text + "}";
  }
  return undefined;
}

export function stringifyExactJson(value: unknown): string {
  const text = stringifyLossless(value);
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

function walk(value: unknown, plan: ExactPlan | undefined, mode: "response" | "body" | "url" | "wire"): unknown {
  if (value === undefined && mode !== "response" && mode !== "wire") return undefined;
  if (plan?.raw && mode === "response" && !plan.fields && !plan.items && !plan.values && !plan.alternatives) return value;
  if (value === null && plan?.nullable) return null;
  if (plan?.alternatives) {
    let failure: unknown;
    for (const variant of plan.alternatives) {
      try { return walk(value, variant, mode); } catch (error) { failure = error; }
    }
    throw failure ?? new TypeError("No matching alternative in exact plan");
  }
  if (mode !== "response" && (value instanceof Number || value instanceof Boolean || value instanceof String)) {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function")
      return walk((value as unknown as { toJSON: () => unknown }).toJSON(), plan, mode);
    const scalar = value instanceof Number ? +(value as unknown as number)
      : value instanceof String ? String(value) : Boolean.prototype.valueOf.call(value);
    return walk(scalar, plan, mode);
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
    if (plan.kind === "count") countFromDecimal(text);
    else integerFromDecimal(text, plan.format);
    if (mode === "body") return plan.allowString && typeof value === "string" ? value : new LosslessNumber(text);
    return text;
  }
  if (isLosslessNumber(value)) return mode === "response" ? Number(value.value) : mode === "url" ? value.value : value;
  if (typeof value === "bigint" && mode === "url") return value.toString();
  if (typeof value === "number" && (mode === "body" || mode === "url") && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new TypeError("Use parseExactJson for numeric tokens outside the safe binary64 integer range");
  // Request values serialize as JSON would: Date and other toJSON objects are not records.
  if (mode !== "response" && value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function")
    return walk((value as { toJSON: () => unknown }).toJSON(), plan, mode);
  if (Array.isArray(value)) return value.map(item => walk(item, plan?.items, mode));
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const walked = walk(item, plan?.fields && Object.hasOwn(plan.fields, key) ? plan.fields[key] : plan?.values, mode);
      // Each key becomes an own data property. On a fresh object, assignment does exactly that
      // unless the key is inherited (__proto__, or something added to Object.prototype), which
      // is the only case that needs the much slower defineProperty.
      if (key in result) Object.defineProperty(result, key, { value: walked, enumerable: true, writable: true, configurable: true });
      else result[key] = walked;
    }
    return result;
  }
  return value;
}

export function parseExactResponse(text: string, plan: ExactPlan): unknown {
  try { return fastParse(text, plan, false); } catch { return walk(parse(text), plan, "response"); }
}

export function mergeExactConfig(base: Record<string, any>, options: Record<string, any> = {}): Record<string, any> {
  const headers = new Headers();
  mergeHeaderInput(headers, base.headers);
  mergeHeaderInput(headers, options.headers);
  return { ...base, ...options, fetch: options.fetch ?? base.fetch, headers };
}

function mergeHeaderInput(headers: Headers, input: unknown): void {
  if (input == null) return;
  if (input instanceof Headers || Array.isArray(input)) {
    // Headers entries are always strings, so each one is a plain set.
    const values = input instanceof Headers ? input : new Headers(input);
    values.forEach((value, name) => { headers.set(name, value); });
    return;
  }
  for (const [name, value] of Object.entries(input)) {
    if (value === null) headers.delete(name);
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
}

export function prepareExactRequest(config: Record<string, any>, operation: ExactOperation): Record<string, any> {
  const result: Record<string, any> = {};
  for (const field of _URL_FIELDS)
    if (config[field]) result[field] = walk(config[field], operation[field], "url");
  let body = operation.body;
  if (body?.selectHeader) body = new Headers(config.headers).has(body.selectHeader) ? body.present : body.absent;
  if (operation.jsonBody) result.bodySerializer = (value: unknown) => {
    const encoded = walk(value, body, "body");
    const serializer = config.bodySerializer;
    // CJS and ESM copies of the pinned client have distinct function identities.
    const standard = serializer === jsonBodySerializer.bodySerializer || typeof serializer === "function" && Function.prototype.toString.call(serializer) === _standardBodySerializerSource;
    if (serializer && !standard && serializer !== stringifyExactJson) {
      const text = serializer(value);
      if (typeof text !== "string") throw new TypeError("Exact JSON requires a text body serializer");
      walk(parse(text), body, "wire");
      return text;
    }
    return stringifyExactJson(encoded);
  };
  // The pinned fetch client parses error JSON independently of parseAs. Adapt its raw
  // text before that JSON.parse so error interceptors also see exact browser strings.
  const fetcher = config.fetch ?? globalThis.fetch;
  result.fetch = async (request: Request) => {
    const response: Response = await fetcher(request);
    if (response.ok) return response;
    const plan = operation.responses[response.status] ?? operation.responses.default;
    if (plan) {
      const read = response.text.bind(response);
      const readExactText = async () => {
        const text = await read();
        let decoded: unknown;
        try { decoded = fastParse(text, plan, false); } catch {
          let parsed: unknown;
          try { parsed = parse(text); } catch { return text; }
          decoded = walk(parsed, plan, "response");
        }
        // Lossless stringify keeps opaque numbers numeric; exact fields are already strings.
        return stringifyExactJson(decoded);
      };
      if (!Reflect.defineProperty(response, "text", { configurable: true, value: readExactText })) {
        // Keep the caller's body and metadata when its response cannot be adapted in place.
        // Native Response accessors and methods require the original response as receiver.
        const methods = new WeakMap<Function, Function>();
        return new Proxy(Object.create(response) as Response, {
          set(_target, key, value) {
            return Reflect.set(response, key, value, response);
          },
          get(_target, key) {
            if (key === "text") return readExactText;
            const value = Reflect.get(response, key, response);
            if (typeof value !== "function" || key === "constructor") return value;
            const cached = methods.get(value);
            if (cached) return cached;
            const bound: Function = value.bind(response);
            methods.set(value, bound);
            return bound;
          },
        });
      }
    }
    return response;
  };
  return result;
}

export async function decodeExactResponse<T extends { data?: unknown; response: Response }>(
  result: T, statuses: Record<string, ExactPlan>, hooks: Record<string, any>,
): Promise<T> {
  if (!result.response.ok) return result;
  const status = result.response.status;
  const plan = statuses[status] ?? statuses.default;
  if (!plan || result.data === undefined || status === 204 || result.response.headers.get("Content-Length") === "0") return result;
  if (typeof result.data !== "string") throw new TypeError("Exact responses require the client's text decoder; rounded JSON cannot be repaired");
  let data = parseExactResponse(result.data, plan);
  if (hooks.responseValidator) await hooks.responseValidator(data);
  if (hooks.responseTransformer) data = await hooks.responseTransformer(data);
  return { ...result, data };
}

type Interceptor = (...args: any[]) => unknown;
interface InterceptorLists { request: { _fns: Interceptor[] }; response: { _fns: Interceptor[] }; error: { _fns: Interceptor[] } }

function interceptorLists(client: any): InterceptorLists | undefined {
  const lists = client?.interceptors;
  if (typeof client?.getConfig !== "function") return undefined;
  for (const kind of ["request", "response", "error"] as const)
    if (!Array.isArray(lists?.[kind]?._fns)) return undefined;
  return lists;
}

/** The error value the pinned client hands its error interceptors, but decoded exactly. */
function exactErrorValue(text: string, plan: ExactPlan | undefined): unknown {
  if (!plan) {
    try { return JSON.parse(text); } catch { return text; }
  }
  try { return fastParse(text, plan, false); } catch {
    let parsed: unknown;
    try { parsed = parse(text); } catch { return text; }
    return walk(parsed, plan, "response");
  }
}

/**
 * The pinned fetch client JSON.parses an error body before its error interceptors run, which
 * rounds opaque numbers and respells tokens such as 1.0. A hey-api client's request runs on a
 * private client with the same configuration and the caller's request and response
 * interceptors. That client has no error interceptors; the SDK decodes the error body exactly and
 * then runs the caller's error interceptors and throwOnError as the client does. Any other
 * client object is called directly, with error bodies adapted at fetch.
 */
export function withExactResponse<C, P extends Promise<{ data?: unknown; response: Response }>>(
  client: C, call: (client: C, transport: Record<string, unknown>) => P, operation: ExactOperation, hooks: Record<string, any>,
): P {
  const statuses = operation.responses;
  const lists = interceptorLists(client);
  if (!lists) {
    return call(client, {})
      .then(result => decodeExactResponse(result, statuses, hooks)) as P;
  }
  const config = (client as any).getConfig();
  // createClient merges its default Content-Type into the given headers; keep the caller's set.
  const configured = new Headers(config.headers ?? undefined);
  // A null prototype keeps a header named __proto__ an own entry.
  const headers: Record<string, string | null> = Object.create(null);
  configured.forEach((value, name) => { headers[name] = value; });
  if (!configured.has("Content-Type")) headers["Content-Type"] = null;
  const transport = createClient({ ...config, headers });
  let sent: { request: Request; options: Record<string, any> } | undefined;
  let failure: { response: Response; decoded?: { value: unknown } } | undefined;
  const capture = (request: Request, options: Record<string, any>) => { sent = { request, options }; return request; };
  const decodeError = async (response: Response) => {
    if (response.ok) return response;
    // A response without clone() leaves the client's own parse; one whose body cannot be read
    // again fails in the client as well.
    if (typeof response.clone !== "function") { failure = { response }; return response; }
    let text: string;
    try { text = await response.clone().text(); } catch { return response; }
    failure = { response, decoded: { value: exactErrorValue(text, statuses[response.status] ?? statuses.default) } };
    return response;
  };
  Object.defineProperty(transport.interceptors.request, "_fns", { get: () => [...lists.request._fns, capture] });
  Object.defineProperty(transport.interceptors.response, "_fns", { get: () => [...lists.response._fns, decodeError] });
  // The private client reached its error path: the caller's error interceptors and throwOnError
  // now run as the client runs them, on the exact value (or, when the body could not be read
  // again, on the value the client parsed).
  const fail = async (response: Response, parsed: unknown) => {
    const error = failure?.decoded ? failure.decoded.value : parsed;
    const { request, options } = sent!;
    let finalError = error;
    for (const fn of lists.error._fns) if (fn) finalError = await fn(error, response, request, options);
    finalError = finalError || {};
    if (options.throwOnError) throw finalError;
    return { error: finalError, request, response };
  };
  return call(transport as unknown as C, { fetch: hooks.fetch }).then(
    result => result.response.ok ? decodeExactResponse(result, statuses, hooks) : fail(result.response, (result as { error?: unknown }).error),
    // With throwOnError the private client throws once its (empty) error loop ends; an error
    // before the body was decoded is the request's own failure.
    thrown => failure ? fail(failure.response, thrown) : Promise.reject(thrown),
  ) as unknown as P;
}

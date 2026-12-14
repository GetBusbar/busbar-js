// Generated from runtime/headers.ts by scripts/generate.mjs.
import type { Config } from "@hey-api/client-fetch";

export function isHeadersLike(value: unknown): value is Headers {
  return value instanceof Headers || (
    typeof value === "object" && value !== null &&
    Object.prototype.toString.call(value) === "[object Headers]" &&
    typeof (value as Headers).forEach === "function"
  );
}

// Keep object-header deletion/array semantics; normalize the other HeadersInit forms
// before generated defaults are merged with the caller's per-request headers.
export function normalizeHeaders(headers: Config["headers"]): Record<string, unknown> {
  if (!headers || typeof headers !== "object") return {};
  const values = isHeadersLike(headers) ? headers : Array.isArray(headers) ? new Headers(headers as HeadersInit) : undefined;
  if (values) {
    const result: Record<string, string> = Object.create(null);
    values.forEach((value, name) => { result[name] = value; });
    return result;
  }
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
}

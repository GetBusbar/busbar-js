# busbar-js

`@busbar/busbar-admin` is the typed TypeScript SDK for the Busbar 1.6.0 Admin API (`/api/v1/admin`). It is a standalone npm package, separate from the default Busbar 1.6.0 distribution and not a plugin.

| | |
|---|---|
| **Kind** | SDK (TypeScript / JavaScript) |
| **Package** | `@busbar/busbar-admin` |
| **SDK version** | `0.5.0` (unreleased; latest on npm is `0.4.0`) |
| **Busbar** | 1.6.0 (OpenAPI `info.version` `1.6.0`) |
| **Runtime** | Node.js ≥ 20.0.0, or any `fetch`-capable runtime |
| **License** | `Apache-2.0` |

[Busbar](https://github.com/GetBusbar/busbar) · [Security policy](./SECURITY.md)

## Overview

The SDK is generated from the typed OpenAPI 3.1 schema in [`openapi.json`](./openapi.json). It uses [`@hey-api/openapi-ts`](https://heyapi.dev) and `@hey-api/client-fetch`. Every JSON response has a real interface (`InfoView`, `TopologyInfo`, ...) instead of `unknown` or `any`.

- **Coverage:** 86 operations across 72 paths and 202 component schemas.
- **Authentication:** `bearerAuth` (`Authorization: Bearer <admin token>`) is the only authentication scheme.
- **Exact numbers:** Count quantities and annotated u64/i64 integers are exposed as decimal strings, so the SDK never rounds them. See [Exact numeric values](#exact-numeric-values).
- **Safe defaults:**
  - Generated operations use `redirect: "error"`, so bearer credentials are never forwarded across origins.
  - **Non-streaming** calls get a 30-second timeout (`DEFAULT_REQUEST_TIMEOUT_MS`), plus any valid numeric long-poll `wait` query parameter (in seconds, e.g. on `GET /records` or `GET /audit`), when the caller doesn't pass a `signal`. If you pass your own `signal`, it controls cancellation instead.
  - **Non-streaming** response bodies are capped at 64 MiB (`MAX_RESPONSE_BYTES`), for both success and error responses. Successful live streams have no such cap.
  - JSON decoding allows up to 1,024 nested objects or arrays.
- **Exceptions to typed JSON:**
  - **Live streams:** `getApiV1AdminAuditStream` and `getApiV1AdminRecordsStream` return a `ReadableStream<Uint8Array>` on success. They have no default timeout and no 64 MiB body cap.
  - **Plain-text success responses:** the health probes `/healthz`, `/livez` and `/readyz` return plain-text `ok` on success. `/metrics` and `/metrics/hooks` can also return text. Don't expect a JSON object from these endpoints.
  - **HTTP 204:** returns `data: undefined`.
  - **Errors:** a failed HTTP result can hold a structured API error, a plain-text string, or an empty object.

## Versioning

The SDK has its **own** semantic version, separate from the Busbar server and OpenAPI `info.version` (currently `1.6.0`). This repository is at **`0.5.0` (unreleased)**; the latest published version on npm is `0.4.0`. It targets the frozen, additive-only `/api/v1/admin` surface.

## Install

```bash
npm install @busbar/busbar-admin
```

> **Note:** `0.5.0` is not yet published on npm; running `npm install @busbar/busbar-admin` currently installs `0.4.0`. Additions documented below (such as re-exported `createClient` / `createConfig` and `ResponseDecodeError`) ship in `0.5.0`.

In Node.js, the published SDK needs Node.js 20.0.0 or later.

## Usage

Authenticate with `Authorization: Bearer <admin token>`. The canonical `openapi.json` snapshot pinned to engine revision `9e99db22c8c1e9d02b099f3660a2f9749e42fe30` and the generated SDK both declare `bearerAuth` as the only authentication scheme.

Create a client with your endpoint and token, then call `GET /info` (see [`examples/info.ts`](./examples/info.ts)). The example uses a local plaintext development endpoint. In production, use an `https://` endpoint with TLS.

```ts
import { createClient, createConfig, getApiV1AdminInfo } from "@busbar/busbar-admin";
import type { InfoView } from "@busbar/busbar-admin";

const client = createClient(
  createConfig({
    baseUrl: "http://localhost:8081",
    headers: { Authorization: "Bearer YOUR_ADMIN_TOKEN" },
  }),
);

const { data } = await getApiV1AdminInfo({ client, throwOnError: true });

// `data` is typed as InfoView.
const info: InfoView = data;
console.log("busbar version:", info.version);          // -> "1.6.0"
console.log("ready:", info.readiness.ready);
console.log("config generation:", info.config_generation);
```

For more typed request and response examples, see [`examples/request-types.ts`](./examples/request-types.ts) and [`examples/response-types.ts`](./examples/response-types.ts).

### Response parsing

- **Stream operations** (`getApiV1AdminAuditStream`, `getApiV1AdminRecordsStream`):
  - They accept `parseAs: "auto"` (the default) or `"stream"`, and return a live `ReadableStream<Uint8Array>` on success.
  - They throw a `TypeError` for `"json"` and `"text"`.
- **All other operations:**
  - They accept `"auto"`, `"json"` or `"text"`, and use the exact JSON decoder for JSON responses.
  - They throw a `TypeError` for `parseAs: "stream"`.
  - Endpoints that return plain text on success, such as `/healthz`, `/livez`, `/readyz`, `/metrics` and `/metrics/hooks`, give you a string rather than a parsed object.
- **Body rules:**
  - A success status that declares JSON must return a body.
  - HTTP 204 returns `data: undefined`.
- **Error handling:**
  - The SDK reads the final error response after response interceptors run, up to 64 MiB.
  - It passes exact values to the client's error interceptors and to `throwOnError` handling.
  - A failed result can be a structured API error, a plain-text string, or an empty object. Check its shape before reading fields such as `error.code`.

## Exact numeric values

The API sends Count quantities as JSON numbers with at most six decimal places. The SDK exposes these fields as `Count` decimal **strings**, whole counts included: `"27.5"`, `"0.000001"`, or `"9007199254740993"`. This keeps the wire value intact beyond JavaScript's safe integer range.

How decoding works:
- Generated methods decode Count-bearing responses from raw text, before ordinary JSON number parsing. This also applies when you pass in your own fetch client.
- Configured response validators and transformers receive the decoded exact values.
- The declared `lossless-number-token-v1` profile also exposes annotated u64/i64 integers as decimal strings. This covers counters, timestamps and integer money fields.
- Floating-point ratios keep their numeric types.
- `integerFromDecimal(text, format)` checks the integer's spelling and the declared u64/i64 bounds.
- Requests serialize these strings back to numeric JSON tokens, so the server's wire format doesn't change.
- Already-rounded JavaScript numbers are rejected.

Don't convert a Count to `number` for billing. Use exact decimal or scaled-integer arithmetic in your application.
- The exported `countFromDecimal(text)` validates scale 6 and the signed 128-bit mantissa range without rounding.
- An invalid quantity fails decoding instead of being rounded.
- Count values are strings **inside the SDK** only. The server's JSON wire format stays the same.

For arbitrary configuration JSON, use `parseExactJson(text)` and `stringifyExactJson(value)`.
- They keep the original numeric tokens, including `1.0` and `1e0`, for the server's `integer-token-v1` validation. Invalid integer spellings are not normalized into accepted integers.
- Opaque response JSON keeps its lossless number objects, and these helpers serialize them correctly.
- If you use a custom JSON body serializer, it must keep numeric wire types for exact fields.

## Building & Testing

### Regenerating the client

The committed client under [`src/`](./src) is generated from `openapi.json`, the Busbar 1.6.0 native schema (SHA-256 `1f0abe465e8866e15467731c88a86ab6fdd9476c7cd61cde5c59bae9570e2554`). Don't edit generated files.

- **Operation names** come from HTTP methods and paths, so SDK exports stay the same when schema operation IDs change.
- **Header merging:** the generation adapter keeps per-request `Headers`, tuple-list and object inputs when it merges in the generated JSON content-type defaults. Its source is in `scripts/generate.mjs` and `runtime/headers.ts`.
- **Exact numbers:** the schema's required exact-number profile (`x-busbar-exact-numbers`) drives `scripts/exact.mjs`, `runtime/exact.ts` and the Count validator in `runtime/counts.ts`.
- **Config schemas:** the pinned `@hey-api/openapi-ts` 0.64.15 bundler resolves local references inside extensions against the OpenAPI root. The `x-busbar-config-schemas` extension, however, is a standalone JSON Schema with its own `$defs`. To handle this, `scripts/schema-input.mjs`:
  - builds an isolated generator input without the extension, after checking that no retained OpenAPI reference depends on it;
  - filters out the retired admin-token scheme and its security requirements;
  - declares the optional `If-Match` header on hook attachment `PUT` and `DELETE`. The engine enforces it there, but the pinned schema omits the parameter.
- **What the package keeps:**
  - The `openapi.json` shipped in the package keeps the complete extension byte-for-byte.
  - The generator input still contains every operation, schema and piece of exact-number metadata.
  - Only declared exact quantities get string types in the SDK.
  - Extensible error enums stay open.
- To use the extension's local references for configuration forms, first extract its `schema` object.

The pinned generator needs Node.js 18.18 or later in the 18.x line, 20.9 or later in the 20.x line, or 22.10 or later.

```bash
npm ci
npm run generate     # runs the pinned generator and header compatibility adapter
npm run typecheck    # checks response types and usage examples
npm run build        # emits JavaScript + declarations under dist/
npm run test:package # checks Node imports and a mocked HTTP request
npm run bench        # builds, then runs the hot-path benchmarks
```

The generator and TypeScript versions are pinned in `package.json`: `@hey-api/openapi-ts@0.64.15`, `@hey-api/client-fetch@0.8.4` and `typescript@5.7.3` (TS 7 previews crash the generator).
- Keep the generator and the fetch runtime compatible. Newer runtime response generics can silently change inferred response types.
- After regenerating, the committed client must not drift: `git diff --exit-code` must be clean.

### Packaging and Publishing

The published package contains compiled JavaScript, TypeScript declarations, `openapi.json`, `README.md` and `LICENSE`.
- Releases are published from protected CI with npm provenance (`npm publish --provenance`), verified against the `repository` URL in `package.json`. Do not run manual `npm publish` from a developer workstation.
- Direct `npm pack` needs exclusive access to the checkout.
- The `prepack` script builds and smoke-tests the package while holding the generation lock. It releases the lock before npm reads `dist/`.
- Run `prepack` on a Node.js version that the development dependencies support.

To build and verify the exact release archive locally in an isolated staging copy:

```bash
npm run pack:verified
```

By default, the verified tarball (`busbar-busbar-admin-0.5.0.tgz`) is written to the package directory. To write it somewhere else, pass an existing directory: `npm run pack:verified -- <directory>`.

## License

Apache-2.0. See [LICENSE](LICENSE).

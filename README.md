# @busbar/busbar-admin (TypeScript SDK)

A typed TypeScript client for the **Busbar Admin API** (`/api/v1/admin`).

Generated from the typed OpenAPI 3.1 schema in [`openapi.json`](./openapi.json)
with [`@hey-api/openapi-ts`](https://heyapi.dev) + `@hey-api/client-fetch`, so
every response is a real interface (`InfoView`, `TopologyInfo`, ...) — not
`unknown`/`any`.

## Versioning

The SDK carries its **own** semantic version, independent of the busbar server /
OpenAPI `info.version` (currently `1.6.0`). The current SDK version is **`0.5.0`**. It
targets the frozen, additive-only `/api/v1/admin` surface.

## Install

The published SDK requires Node.js 18.13.0 or later when used in Node.js.

```bash
npm install @busbar/busbar-admin
```

## Usage

Authenticate with `Authorization: Bearer <admin token>`. The canonical
`openapi.json` snapshot pinned to engine revision `9e99db22c8c1e9d02b099f3660a2f9749e42fe30` and the generated
SDK both declare `bearerAuth` as the sole authentication scheme.

Create a client with your endpoint and token, then call `GET /info` (see
[`examples/info.ts`](./examples/info.ts)):

```ts
import { createClient, createConfig } from "@hey-api/client-fetch";
import { getApiV1AdminInfo } from "@busbar/busbar-admin";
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

## Exact numeric values

The API sends Count quantities as JSON numbers with at most six decimal places.
The SDK exposes these annotated fields as `Count` decimal **strings**, including
whole counts: `"27.5"`, `"0.000001"`, or `"9007199254740993"`. This preserves the
wire quantity beyond JavaScript's safe integer range. Generated methods decode
Count-bearing responses from raw text before ordinary JSON number parsing, even
when given a caller-created fetch client. Configured response validators and
transformers receive the decoded exact values. The declared
`lossless-number-token-v1` profile also exposes annotated u64/i64 integers as
decimal strings, including counters, timestamps and integer money fields. Floating
ratios keep their numeric types. `integerFromDecimal(text, format)` checks integer
spelling and the declared u64/i64 bounds. Requests serialize these strings back
to numeric JSON tokens; existing server wire representations are unchanged.
Already-rounded JavaScript numbers are rejected.

Do not convert a Count to `number` for billing. Use exact decimal or scaled integer
arithmetic in the application. The exported `countFromDecimal(text)` validates
scale 6 and the signed 128-bit mantissa range without rounding. Invalid quantities
fail decoding rather than being rounded. Count values are strings **inside the
SDK**, not a change to the server's JSON wire format.

For arbitrary configuration JSON, use `parseExactJson(text)` and
`stringifyExactJson(value)`. These preserve original numeric tokens (including
`1.0` and `1e0`) for the server's `integer-token-v1` validation instead of
normalizing invalid integer spellings into accepted integers. Opaque response
JSON preserves lossless number objects; these helpers serialize them correctly.
Generated operations call the supplied client's HTTP methods with
`redirect: "error"` by default so bearer credentials are never forwarded across
origins, and apply a 30-second default request timeout (`DEFAULT_REQUEST_TIMEOUT_MS`)
on non-streaming calls when no caller `signal` is supplied. Both success and error
non-streaming response bodies are bounded to 64 MiB (`MAX_RESPONSE_BYTES`). The SDK
reads the final error response after response interceptors, up to 64 MiB, and passes exact
values to the client's error interceptors and `throwOnError` handling. JSON
decoding allows up to 1,024 nested objects or arrays. A success status that
declares JSON must return a body, and HTTP 204 returns `data: undefined`.
Custom JSON body serializers must preserve numeric wire types for exact fields.
`getApiV1AdminAuditStream` and `getApiV1AdminRecordsStream` accept
`parseAs: "auto"` (the default) or `"stream"` and return a live
`ReadableStream<Uint8Array>` on success. These operations reject `"json"`
and `"text"` with a `TypeError`. All other operations accept `"auto"`,
`"json"`, or `"text"` and use the exact JSON decoder for JSON responses.
They reject `parseAs: "stream"` with a `TypeError`. A failed HTTP result can contain a
structured API error, a plain-text string, or an empty object. Check the shape
before reading fields such as `error.code`.

## Regenerating the client

The committed client under [`src/`](./src) is generated from `openapi.json`, the
Busbar 1.6.0 native schema (SHA-256
`1f0abe465e8866e15467731c88a86ab6fdd9476c7cd61cde5c59bae9570e2554`). It describes 86 operations across 72 paths and 202 component schemas. Operation names derive
from HTTP methods and paths, preserving the SDK exports when schema operation IDs
change. The generation adapter preserves per-request `Headers`, tuple-list, and
object inputs when merging generated JSON content-type defaults. Its source lives
in `scripts/generate.mjs` and `runtime/headers.ts`. The canonical schema's
exact-number profile (`x-busbar-exact-numbers`, required) drives `scripts/exact.mjs`,
`runtime/exact.ts` and the Count validator in `runtime/counts.ts`. Do not edit generated files.
The pinned `@hey-api/openapi-ts` 0.64.15 bundler resolves local references inside
extensions against the OpenAPI root. The `x-busbar-config-schemas` extension is
instead a standalone JSON Schema with its own `$defs`. `scripts/schema-input.mjs`
omits the extension from an isolated generator input after checking that no
retained OpenAPI reference depends on it, and filters the retired admin-token
scheme and its security requirements. The canonical `openapi.json` shipped in
the package retains the complete extension byte-for-byte; all operations,
schemas and exact-number metadata remain represented in the generator input;
only declared exact quantities receive browser string types and extensible error
enums remain open. Extract the
extension's `schema` object before using its local references for configuration
forms.

The pinned generator requires Node.js 18.18 or later in the 18.x line,
20.9 or later in the 20.x line, or 22.10 or later. The package's `prepack`
script runs the build and smoke tests on a Node.js version supported by the
development dependencies.

To re-derive it:

```bash
npm ci
npm run generate     # runs the pinned generator and header compatibility adapter
npm run typecheck    # checks response types and usage examples
npm run build        # emits JavaScript + declarations under dist/
npm run test:package # checks Node imports and a mocked HTTP request
```

The generator and TypeScript versions are pinned in `package.json`
(`@hey-api/openapi-ts@0.64.15`, `@hey-api/client-fetch@0.8.4`, `typescript@5.7.3` — TS 7 previews crash the
generator). Keep the generator and fetch runtime compatible: newer runtime response
generics can silently change inferred response types. After regenerating, the committed
client must not drift: `git diff --exit-code` must be clean.

The published package contains compiled JavaScript and TypeScript declarations.
Direct `npm pack` and `npm publish` require exclusive access to the checkout.
The `prepack` script builds and smoke-tests the package under the generation lock,
then releases the lock before npm reads `dist/`.

To publish the exact archive that passed smoke testing, build and verify it in
an isolated staging copy, then publish the resulting tarball.

```bash
npm run pack:verified
npm publish ./busbar-busbar-admin-0.5.0.tgz
```

The verified tarball is written to the package directory by default. Pass an
existing destination directory with `npm run pack:verified -- <directory>`.

## License

Apache-2.0 © Busbar, Inc.

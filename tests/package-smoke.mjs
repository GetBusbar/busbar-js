import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

test("published entry supports CommonJS and ESM consumers", async () => {
  const cjs = require("../");
  const esm = await import("../dist/index.js");
  assert.equal(typeof cjs.getApiV1AdminInfo, "function");
  assert.equal(typeof esm.getApiV1AdminInfo, "function");
});

const { registerRequestTests } = await import("./request-runtime.mjs");
registerRequestTests(require("../"), await import("@hey-api/client-fetch"));
await import("./count-runtime.mjs");
const { registerAdditiveTests } = await import("./additive-runtime.mjs");
registerAdditiveTests(require("../"), await import("@hey-api/client-fetch"));
await import("./generator-input.mjs");
const { registerExactTests } = await import("./exact-runtime.mjs");
registerExactTests(require("../"), await import("@hey-api/client-fetch"));
const { registerFastPathTests } = await import("./fast-path-runtime.mjs");
registerFastPathTests();

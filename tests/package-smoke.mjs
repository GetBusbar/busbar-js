import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { retryPortConflicts } from "./live-startup.mjs";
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
const { registerExactTests, registerAuditRegressions } = await import("./exact-runtime.mjs");
registerExactTests(require("../"), await import("@hey-api/client-fetch"));
registerAuditRegressions(require("../"), await import("@hey-api/client-fetch"));
const { registerFastPathTests } = await import("./fast-path-runtime.mjs");
registerFastPathTests();

test("packed archive includes the canonical schema and SDK entry", () => {
  const work = mkdtempSync(join(tmpdir(), "busbar-package-"));
  try {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], { cwd }));
    const archive = join(work, filename);
    const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n");
    assert(entries.includes("package/dist/index.js"));
    assert(entries.includes("package/openapi.json"));
    const canonical = readFileSync(new URL("../openapi.json", import.meta.url));
    const packed = execFileSync("tar", ["-xOzf", archive, "package/openapi.json"], { maxBuffer: canonical.length * 2 });
    assert.deepEqual(packed, canonical);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("benchmark resolves its default package directory when the path contains a space", () => {
  const work = mkdtempSync(join(tmpdir(), "busbar benchmark "));
  try {
    mkdirSync(join(work, "bench"));
    const benchmark = join(work, "bench", "hot-paths.mjs");
    copyFileSync(new URL("../bench/hot-paths.mjs", import.meta.url), benchmark);
    copyFileSync(new URL("../package.json", import.meta.url), join(work, "package.json"));
    for (const name of ["dist", "node_modules"]) {
      symlinkSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(work, name), "dir");
    }
    // Load the benchmark with no package-dir argument and filter out timing loops.
    execFileSync(process.execPath, ["--input-type=module", "-e",
      "process.argv[3] = 'skip all measurements'; await import(process.argv[1]);", benchmark]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("live startup retries only a confirmed bind conflict and bounds retries", async () => {
  let attempts = 0;
  const conflict = { exited: true, log: "bind failed: Address already in use (os error 98)" };
  await retryPortConflicts(() => ++attempts === 1 ? conflict : { ready: true });
  assert.equal(attempts, 2);
  for (const [failure, limit] of [
    [conflict, 3],
    [{ ...conflict, exited: false }, 1],
    [{ exited: true, log: "invalid configuration" }, 1],
  ]) {
    attempts = 0;
    await assert.rejects(retryPortConflicts(() => { attempts++; return failure; }), /busbar not ready/);
    assert.equal(attempts, limit);
  }
});

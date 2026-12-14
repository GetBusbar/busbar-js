import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pollReadiness, retryPortConflicts } from "./live-startup.mjs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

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

test("packed archive preserves the canonical schema and loads from CommonJS and ESM", () => {
  const work = mkdtempSync(join(tmpdir(), "busbar-package-"));
  try {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const npmCli = process.env.npm_execpath;
    const useNode = /\.[cm]?js$/i.test(npmCli ?? "");
    const useCmd = !useNode && process.platform === "win32";
    const npm = useNode ? process.execPath : useCmd ? "npm.cmd" : "npm";
    const args = ["pack", "--ignore-scripts", "--json", "--pack-destination", useCmd ? `"${work}"` : work];
    if (useNode) args.unshift(npmCli);
    const [{ filename }] = JSON.parse(execFileSync(npm, args, { cwd, shell: useCmd }));
    const archive = join(work, filename);
    const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split(/\r?\n/);
    assert(entries.includes("package/dist/index.js"));
    assert(entries.includes("package/dist/package.json"));
    assert(entries.includes("package/openapi.json"));
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    assert(entries.includes(`package/${pkg.types.replace(/^\.\//, "")}`));
    const packageName = pkg.name;
    const installed = join(work, "node_modules", packageName);
    mkdirSync(installed, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "--strip-components", "1", "-C", installed]);
    symlinkSync(join(cwd, "node_modules"), join(installed, "node_modules"), "junction");
    const distManifest = readFileSync(join(installed, "dist/package.json"), "utf8");
    assert.equal(JSON.parse(distManifest).type, "commonjs");
    const canonical = readFileSync(new URL("../openapi.json", import.meta.url));
    const packed = readFileSync(join(installed, "openapi.json"));
    assert.deepEqual(packed, canonical);
    const readme = readFileSync(join(cwd, "README.md"), "utf8");
    const digest = readme.match(/native schema \(SHA-256\s+`([0-9a-f]{64})`\)/)?.[1];
    assert.ok(digest, "README must pin the schema SHA-256");
    assert.equal(createHash("sha256").update(packed).digest("hex"), digest);

    const consumerRequire = createRequire(join(work, "consumer.cjs"));
    assert.equal(typeof consumerRequire(packageName).getApiV1AdminInfo, "function");
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { getApiV1AdminInfo } from ${JSON.stringify(packageName)};
      assert.equal(typeof getApiV1AdminInfo, "function");
    `], { cwd: work });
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
      symlinkSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(work, name), "junction");
    }
    // Load the benchmark with no package-dir argument and filter out timing loops.
    execFileSync(process.execPath, ["--input-type=module", "-e",
      "process.argv[3] = 'skip all measurements'; await import(process.argv[1]);", pathToFileURL(benchmark).href]);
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

test("live readiness stops at its deadline when a peer never sends HTTP headers", async () => {
  const sockets = new Set();
  let accepted = false;
  const server = createServer(socket => {
    accepted = true;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(10_000, () => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const deadline = Date.now() + 1_500;
    const ready = await pollReadiness(`http://127.0.0.1:${server.address().port}/`, {}, deadline, () => false);
    assert.equal(ready, false);
    assert.ok(accepted, "the probe connected to the server");
    assert.ok(Date.now() < deadline + 1_000, "the probe stopped near the startup deadline");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test("live readiness rejects a successful response after exit or deadline", async t => {
  let now;
  let exited;
  let late;
  let responses = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    await Promise.resolve();
    if (late) now = 200;
    else exited = true;
    responses++;
    return new Response(null, { status: 200 });
  });
  for (late of [false, true]) {
    now = 100;
    exited = false;
    assert.equal(await pollReadiness("http://localhost/", {}, 200, () => exited), false);
  }
  assert.equal(responses, 2);
});

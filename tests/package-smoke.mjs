import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pollReadiness, retryPortConflicts } from "./live-startup.mjs";
import { createRequire } from "node:module";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import ts from "typescript";
import { exactOperations } from "../scripts/exact.mjs";
import { build, resolveStagingOutput } from "../scripts/build.mjs";
import { processStart } from "../scripts/generation-lock.mjs";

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

test("generated entry point, SDK, types, and runtime match a fresh generation", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const work = mkdtempSync(join(tmpdir(), "busbar-generation-parity-"));
  try {
    for (const name of ["package.json", "openapi.json", "openapi-ts.config.ts", "runtime", "scripts"]) {
      cpSync(join(root, name), join(work, name), { recursive: true });
    }
    symlinkSync(join(root, "node_modules"), join(work, "node_modules"), "junction");
    mkdirSync(join(work, "src"));
    writeFileSync(join(work, "src", "index.ts"), "// Stale entry point\n");
    execFileSync(process.execPath, ["scripts/generate.mjs"], { cwd: work, stdio: "pipe" });
    const source = join(root, "src");
    const fresh = join(work, "src");
    assert.ok(existsSync(join(fresh, "index.ts")), "generation must emit src/index.ts");
    const generatedFiles = dir => readdirSync(dir).filter(name => name === "index.ts" || name.endsWith(".gen.ts")).sort();
    const names = generatedFiles(fresh);
    const message = "Run npm run generate.";
    assert.deepEqual(generatedFiles(source), names, `Generated source file list differs. ${message}`);
    for (const name of names) {
      const read = dir => readFileSync(join(dir, name), "utf8").replace(/\r\n/g, "\n");
      assert.ok(read(source) === read(fresh), `src/${name} is stale. ${message}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

function withPackageFixture(run) {
  const work = mkdtempSync(join(tmpdir(), "busbar-package-fixture-"));
  try {
    const root = fileURLToPath(new URL("..", import.meta.url));
    for (const name of [
      "LICENSE", "README.md", "package.json", "package-lock.json", "openapi.json", ".busbar-engine-rev",
      "openapi-ts.config.ts", "tsconfig.json", "tsconfig.build.json", "src", "runtime", "scripts", "bench", "examples", "tests",
    ]) {
      cpSync(join(root, name), join(work, name), { recursive: true });
    }
    symlinkSync(join(root, "node_modules"), join(work, "node_modules"), "junction");
    run(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("pack-verified stages smoke inputs and isolates archives from npm's pack destination", {
  // The staged smoke run already has the archive from this command.
  skip: Boolean(process.env.BUSBAR_JS_PACKED_TARBALL),
}, () => {
  withPackageFixture(work => {
    const external = join(work, "npm-pack-destination");
    mkdirSync(external);
    let output;
    try {
      output = execFileSync(process.execPath, ["scripts/pack-verified.mjs"], {
        cwd: work,
        env: { ...process.env, npm_config_pack_destination: external },
        encoding: "utf8",
        stdio: "pipe",
      });
    } finally {
      assert.deepEqual(readdirSync(external), [], "npm's pack destination must stay empty");
    }
    assert.match(output, /packed archive preserves the canonical schema and loads from CommonJS and ESM/);
    const passMatch = output.match(/(?:ℹ|#) pass (\d+)/);
    assert(passMatch && Number(passMatch[1]) > 100, `expected nested smoke tests to run, got:\n${output}`);
    assert.match(output, /(?:ℹ|#) fail 0\b/);
    const archives = readdirSync(work).filter(name => name.endsWith(".tgz"));
    assert.equal(archives.length, 1, "pack-verified must publish one verified archive");
  });
});

test("both packaging paths reject compile errors in examples", () => {
  withPackageFixture(work => {
    writeFileSync(join(work, "examples", "packaging-regression.ts"), `
import { getApiV1AdminInfo } from "../src";

export async function uncheckedErrorCode(): Promise<string | undefined> {
  const { error } = await getApiV1AdminInfo();
  if (typeof error === "object" && error !== null) return error.error?.code;
}

export async function uncheckedErrorProperty(): Promise<boolean> {
  const { error } = await getApiV1AdminInfo();
  return error !== undefined && typeof error !== "string" && "error" in error;
}
`);
    for (const entry of ["prepack", "pack-verified"]) {
      assert.throws(() => execFileSync(process.execPath, [`scripts/${entry}.mjs`], {
        cwd: work,
        encoding: "utf8",
        stdio: "pipe",
      }), error => {
        assert.equal(error.status, 1);
        assert.match(error.stderr, /packaging-regression\.ts/);
        assert.match(error.stderr, /TS2339/);
        assert.match(error.stderr, /TS2638/);
        return true;
      });
    }
    assert.equal(existsSync(join(work, "dist")), false);
  });
});

function withGenerationLockFixture(run) {
  const work = mkdtempSync(join(tmpdir(), "busbar-generation-lock-"));
  try {
    mkdirSync(join(work, "scripts"));
    copyFileSync(new URL("../scripts/generation-lock.mjs", import.meta.url), join(work, "scripts/generation-lock.mjs"));
    run(work, script => execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, BUSBAR_JS_LOCK_TIMEOUT_MS: "500" },
    }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("real process start lookup is defined, stable across CPU work, and distinguishes a new child", async () => {
  const supported = process.platform === "linux" || process.platform === "darwin";
  const start = processStart(process.pid);
  if (supported) assert.ok(start, `expected processStart on ${process.platform}`);
  if (start === undefined) return;
  assert.match(start, /^(proc|ps|windows):.+/);
  if (process.platform === "linux") assert.match(start, /^proc:/);
  // Burn CPU across ~25 ms so utime/stime advance and Linux clock ticks roll over.
  const deadline = performance.now() + 25;
  let sink = 0;
  while (performance.now() < deadline) sink = (sink + 1) | 0;
  assert.notEqual(sink, -1);
  assert.equal(processStart(process.pid), start);
  // ps lstart has 1-second resolution on non-Linux Unix; wait for the next wall-clock second.
  if (process.platform !== "linux") {
    const startSecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === startSecond) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  try {
    const childStart = processStart(child.pid);
    assert.ok(childStart, "expected processStart for live child PID");
    assert.notEqual(childStart, start);
  } finally {
    child.stdin.end();
    await new Promise(resolve => child.once("exit", resolve));
  }
});

test("generation lock reclaims a live PID with a different process start identity", () => {
  withGenerationLockFixture((work, exec) => {
    exec(`
      import assert from "node:assert/strict";
      import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { withGenerationLock } from "./scripts/generation-lock.mjs";
      const lock = ".busbar-js-generate-lock";
      const start = "proc:fixture:123";
      const options = { processStart: () => start };
      const orphan = \`.busbar-js-generate-\${process.pid}-orphan\`;
      const owner = \`\${process.pid}-\${orphan}\`;
      mkdirSync(orphan);
      mkdirSync(lock);
      writeFileSync(join(lock, owner), start + ":different");
      await withGenerationLock(() => {
        assert.equal(existsSync(orphan), false);
        const markers = readdirSync(lock);
        assert.equal(markers.length, 1);
        assert.notEqual(markers[0], owner);
        assert.equal(readFileSync(join(lock, markers[0]), "utf8"), start);
      }, options);
      assert.equal(existsSync(lock), false);
    `);
  });
});

for (const start of ["proc:fixture:123", undefined]) {
  test(`generation lock protects a live owner (identity: ${start})`, () => {
    withGenerationLockFixture((_work, exec) => {
      exec(`
        import assert from "node:assert/strict";
        import { existsSync, readdirSync, readFileSync } from "node:fs";
        import { join } from "node:path";
        import { withGenerationLock } from "./scripts/generation-lock.mjs";
        const lock = ".busbar-js-generate-lock";
        const start = ${JSON.stringify(start)};
        const options = { processStart: () => start };
        await withGenerationLock(async staging => {
          const [owner] = readdirSync(lock);
          const marker = join(lock, owner);
          assert.equal(readFileSync(marker, "utf8"), start ?? "");
          let ran = false;
          await assert.rejects(withGenerationLock(() => { ran = true; }, options), /Timed out.*recorded owner PID/);
          assert.equal(ran, false);
          assert.deepEqual(readdirSync(lock), [owner]);
          assert.equal(readFileSync(marker, "utf8"), start ?? "");
          assert.equal(existsSync(staging), true);
        }, options);
        assert.equal(existsSync(lock), false);
      `);
    });
  });
}

test("generation lock restores source and build backups after an interrupted publication", () => {
  withGenerationLockFixture((work, exec) => {
    const pid = Number(exec("console.log(process.pid)"));
    const lock = join(work, ".busbar-js-generate-lock");
    const orphan = `.busbar-js-generate-${pid}-orphan`;
    mkdirSync(join(work, orphan));
    mkdirSync(lock);
    writeFileSync(join(lock, `${pid}-${orphan}`), "");
    for (const name of [".busbar-js-generate-backup", ".busbar-js-build-backup"]) {
      mkdirSync(join(work, name));
      writeFileSync(join(work, name, "published.txt"), name);
    }
    exec(`
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      import { withGenerationLock } from "./scripts/generation-lock.mjs";
      await withGenerationLock(() => {
        assert.equal(readFileSync("src/published.txt", "utf8"), ".busbar-js-generate-backup");
        assert.equal(readFileSync("dist/published.txt", "utf8"), ".busbar-js-build-backup");
      }, { processStart: () => undefined });
    `);
    for (const entry of [lock, join(work, orphan), join(work, ".busbar-js-generate-backup"), join(work, ".busbar-js-build-backup")]) {
      assert.equal(existsSync(entry), false, entry);
    }
  });
});

function readExactLiteral(node, constants) {
  assert(node, "missing exact-number plan expression");
  if (ts.isIdentifier(node)) {
    assert(constants.has(node.text), `unknown exact-number constant ${node.text}`);
    return constants.get(node.text);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(node.properties.map(property => {
      assert(ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name),
        "exact-number plan objects must use literal property assignments");
      return [property.name.text, readExactLiteral(property.initializer, constants)];
    }));
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map(element => readExactLiteral(element, constants));
  }
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  assert.fail(`unsupported exact-number plan expression: ${ts.SyntaxKind[node.kind]}`);
}

test("committed SDK exact-number plans match all canonical operations", () => {
  const canonicalSpec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
  const expected = exactOperations(canonicalSpec);
  assert.equal(expected.size, 86);
  const source = ts.createSourceFile("sdk.gen.ts",
    readFileSync(new URL("../src/sdk.gen.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest);
  const constants = new Map();
  const seen = new Set();

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const exported = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && /^_exact\d+$/.test(name.text)) {
        assert(statement.declarationList.flags & ts.NodeFlags.Const, `${name.text} must be constant`);
        assert(!constants.has(name.text), `duplicate exact-number constant ${name.text}`);
        constants.set(name.text, readExactLiteral(initializer, constants));
      }
      if (!exported) continue;
      const label = name.getText(source);
      assert(initializer && ts.isArrowFunction(initializer) && ts.isBlock(initializer.body),
        `${label} must be an SDK operation`);
      const statements = initializer.body.statements;
      const request = statements.filter(ts.isVariableStatement)
        .flatMap(statement => [...statement.declarationList.declarations])
        .find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === "exactRequest")?.initializer;
      assert(request && ts.isCallExpression(request) && ts.isIdentifier(request.expression) &&
        request.expression.text === "prepareExactRequest", `${label} must bind an exact request plan`);
      const response = statements.find(ts.isReturnStatement)?.expression;
      assert(response && ts.isCallExpression(response) && ts.isIdentifier(response.expression) &&
        response.expression.text === "withExactResponse", `${label} must bind an exact response plan`);

      const callback = response.arguments[1];
      assert(callback && ts.isArrowFunction(callback) && ts.isCallExpression(callback.body) &&
        ts.isPropertyAccessExpression(callback.body.expression), `${label} must call a client method`);
      const options = callback.body.arguments[0];
      assert(options && ts.isObjectLiteralExpression(options), `${label} must declare request options`);
      const url = options.properties.find(property => ts.isPropertyAssignment(property) &&
        ts.isIdentifier(property.name) && property.name.text === "url")?.initializer;
      assert(url && ts.isStringLiteral(url), `${label} must declare a literal route`);
      const operationKey = `${callback.body.expression.name.text.toUpperCase()} ${url.text}`;
      assert(expected.has(operationKey), `unexpected operation ${operationKey}`);
      assert(!seen.has(operationKey), `duplicate operation ${operationKey}`);
      seen.add(operationKey);

      assert.equal(readExactLiteral(response.arguments[5], constants), operationKey);
      for (const [binding, plan] of [["request", request.arguments[1]], ["response", response.arguments[2]]]) {
        assert.deepEqual(readExactLiteral(plan, constants), expected.get(operationKey),
          `${operationKey} has a stale exact-number ${binding} plan. Run npm run generate.`);
      }
    }
  }
  assert.deepEqual(seen, new Set(expected.keys()), "SDK must bind every canonical operation");
});

const TAR_BLOCK = 512;

function tarText(bytes) {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? bytes.length : end).toString("utf8");
}

function tarSize(bytes) {
  const field = tarText(bytes).trim();
  assert(/^[0-7]+$/.test(field), "invalid ustar size");
  return Number.parseInt(field, 8);
}

function paxFields(bytes) {
  const fields = new Map();
  for (let start = 0; start < bytes.length;) {
    const space = bytes.indexOf(32, start);
    assert(space > start, "invalid PAX record length");
    const length = bytes.toString("ascii", start, space);
    assert(/^[1-9][0-9]*$/.test(length), "invalid PAX record length");
    const end = start + Number(length);
    assert(end <= bytes.length && end > space + 2 && bytes[end - 1] === 10, "invalid PAX record");
    const equals = bytes.indexOf(61, space + 1);
    assert(equals > space + 1 && equals < end - 1, "invalid PAX field");
    fields.set(bytes.toString("utf8", space + 1, equals), bytes.toString("utf8", equals + 1, end - 1));
    start = end;
  }
  return fields;
}

function unpackNpmArchive(archive, destination) {
  const bytes = gunzipSync(readFileSync(archive));
  const entries = new Set();
  let global = new Map();
  let local = new Map();
  let longName;
  for (let offset = 0; offset + TAR_BLOCK <= bytes.length;) {
    const header = bytes.subarray(offset, offset + TAR_BLOCK);
    if (header.every(byte => byte === 0)) {
      assert(bytes.subarray(offset).every(byte => byte === 0), "unexpected data past tar terminator");
      return entries;
    }
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    assert.equal(tarSize(header.subarray(148, 156)), checksum, "invalid tar checksum");
    const type = String.fromCharCode(header[156]);
    const metadata = ["x", "g", "L"].includes(type);
    const fields = new Map([...global, ...local]);
    const paxSize = metadata ? undefined : fields.get("size");
    if (paxSize !== undefined) assert(/^\d+$/.test(paxSize), "invalid PAX size");
    const size = paxSize === undefined ? tarSize(header.subarray(124, 136)) : Number(paxSize);
    const start = offset + TAR_BLOCK;
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    assert(Number.isSafeInteger(size) && offset <= bytes.length, "truncated tar entry");
    const contents = bytes.subarray(start, start + size);
    if (type === "g") {
      global = new Map([...global, ...paxFields(contents)]);
      continue;
    }
    if (type === "x") {
      local = new Map([...local, ...paxFields(contents)]);
      continue;
    }
    if (type === "L") {
      longName = tarText(contents);
      continue;
    }

    assert(type === "0" || type === "\0" || type === "5", "unsupported tar entry type");
    const prefix = header.toString("ascii", 257, 263) === "ustar\0" ? tarText(header.subarray(345, 500)) : "";
    const name = tarText(header.subarray(0, 100));
    const path = fields.get("path") ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    local.clear();
    longName = undefined;
    const parts = (type === "5" ? path.replace(/\/$/, "") : path).split("/");
    assert(parts[0] === "package" && parts.every(part => part && !/[\\:\x00-\x1f]/.test(part) && !/[. ]$/.test(part)),
      `unsafe npm archive path: ${JSON.stringify(path)}`);
    assert(parts.length > 1 || type === "5", "expected an entry beneath package/");
    assert(parts[1]?.toLowerCase() !== "node_modules", "smoke archive must not bundle dependencies");
    const target = join(destination, ...parts.slice(1));
    if (type === "5") {
      assert.equal(size, 0, "tar directories must be empty");
      mkdirSync(target, { recursive: true });
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents, { flag: "wx" });
      entries.add(parts.slice(1).join("/"));
    }
  }
  assert.fail("missing tar terminator");
}

function stageProductionDependencies(cwd, destination, manifest) {
  const { packages } = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8"));
  const staged = new Set();

  function stageDependency(name, parent, optional) {
    assert(/^(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*$/i.test(name) &&
      !name.split("/").some(part => part.endsWith(".")), `invalid dependency name: ${name}`);
    let location = parent;
    while (true) {
      const candidate = location ? `${location}/node_modules/${name}` : `node_modules/${name}`;
      if (Object.hasOwn(packages, candidate) && existsSync(join(cwd, candidate, "package.json"))) {
        if (staged.has(candidate)) return;
        staged.add(candidate);
        const metadata = packages[candidate];
        const source = join(cwd, candidate);
        const installed = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
        assert.equal(installed.version, metadata.version, `installed version of ${candidate} differs from package-lock.json`);
        const target = join(destination, candidate);
        mkdirSync(target, { recursive: true });
        // Keep dependency resolution inside the staged tree, including for nested packages.
        for (const entry of readdirSync(source, { withFileTypes: true })) {
          if (entry.name === "node_modules") continue;
          cpSync(join(source, entry.name), join(target, entry.name), { recursive: true, dereference: true });
        }
        stageDependencies(metadata.dependencies, metadata.optionalDependencies, candidate);
        for (const peer of Object.keys(metadata.peerDependencies ?? {}))
          stageDependency(peer, location, metadata.peerDependenciesMeta?.[peer]?.optional);
        return;
      }
      if (!location) break;
      const ancestor = location.lastIndexOf("/node_modules/");
      location = ancestor < 0 ? "" : location.slice(0, ancestor);
    }
    assert(optional, `missing installed production dependency ${name}${parent ? ` of ${parent}` : ""}`);
  }

  function stageDependencies(required, optional, parent) {
    for (const name of Object.keys({ ...required, ...optional }))
      stageDependency(name, parent, Object.hasOwn(optional ?? {}, name));
  }

  stageDependencies(manifest.dependencies, manifest.optionalDependencies, "");
}

test("dependency staging rejects a version mismatch with the lockfile", () => {
  const work = mkdtempSync(join(tmpdir(), "busbar-dependency-version-"));
  try {
    const location = "node_modules/example";
    mkdirSync(join(work, location), { recursive: true });
    writeFileSync(join(work, location, "package.json"), JSON.stringify({ version: "2.0.0" }));
    writeFileSync(join(work, "package-lock.json"), JSON.stringify({
      packages: { [location]: { version: "1.0.0" } },
    }));
    const stage = () => stageProductionDependencies(work, join(work, "staged"), { dependencies: { example: "^1.0.0" } });
    assert.throws(stage, /installed version of node_modules\/example differs from package-lock\.json/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("packed archive preserves the canonical schema and loads from CommonJS and ESM", () => {
  const work = mkdtempSync(join(tmpdir(), "busbar-package-"));
  try {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    let archive = process.env.BUSBAR_JS_PACKED_TARBALL;
    if (!archive) {
      const npmCli = process.env.npm_execpath;
      const useNode = /\.[cm]?js$/i.test(npmCli ?? "");
      const useCmd = !useNode && process.platform === "win32";
      const npm = useNode ? process.execPath : useCmd ? "npm.cmd" : "npm";
      const args = ["pack", "--dry-run=false", "--ignore-scripts", "--json", "--pack-destination", useCmd ? `"${work}"` : work];
      if (useNode) args.unshift(npmCli);
      const [{ filename }] = JSON.parse(execFileSync(npm, args, { cwd, shell: useCmd }));
      archive = join(work, filename);
    }
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    const packageName = pkg.name;
    const installed = join(work, "node_modules", packageName);
    mkdirSync(installed, { recursive: true });
    const entries = unpackNpmArchive(archive, installed);
    assert(entries.has("dist/index.js"));
    assert(entries.has("dist/package.json"));
    assert(entries.has("openapi.json"));
    assert(!entries.has(".busbar-engine-rev"), "Engine revision marker is a staging input");
    assert(entries.has(pkg.types.replace(/^\.\//, "")));
    const packedManifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    assert.deepEqual(packedManifest.dependencies, pkg.dependencies);
    assert.deepEqual(packedManifest.optionalDependencies, pkg.optionalDependencies);
    stageProductionDependencies(cwd, installed, packedManifest);
    const distManifest = readFileSync(join(installed, "dist/package.json"), "utf8");
    assert.equal(JSON.parse(distManifest).type, "commonjs");
    const canonical = readFileSync(new URL("../openapi.json", import.meta.url));
    const packed = readFileSync(join(installed, "openapi.json"));
    assert.deepEqual(packed, canonical);
    const readme = readFileSync(join(cwd, "README.md"), "utf8");
    const marker = join(cwd, ".busbar-engine-rev");
    assert.ok(existsSync(marker), "missing .busbar-engine-rev");
    const revision = readFileSync(marker, "utf8").trim();
    assert.match(revision, /^[0-9a-f]{40}$/, ".busbar-engine-rev must contain a full lowercase Git SHA");
    const documentedRevision = readme.match(/pinned to engine revision\s+`([0-9a-f]{40})`/)?.[1];
    assert.ok(documentedRevision, "README must pin the full Engine source revision");
    assert.equal(revision, documentedRevision, ".busbar-engine-rev differs from the README Engine revision");
    const digest = readme.match(/native schema \(SHA-256\s+`([0-9a-f]{64})`\)/)?.[1];
    assert.ok(digest, "README must pin the schema SHA-256");
    assert.equal(createHash("sha256").update(packed).digest("hex"), digest);

    const packedReadme = readFileSync(join(installed, "README.md"), "utf8");
    const quickstart = packedReadme.match(/## Usage[\s\S]*?```ts\r?\n([\s\S]*?)```/)?.[1];
    assert.ok(quickstart, "README must include a TypeScript quickstart");
    const quickstartPath = join(installed, "quickstart.mts");
    writeFileSync(quickstartPath, quickstart);
    const program = ts.createProgram([quickstartPath], {
      strict: true, noEmit: true, skipLibCheck: true,
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map(diagnostic =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), [], "README quickstart must typecheck");

    // Copied from website/src/content/docs/docs/sdks.md. Resolve only the shipped
    // package and its production dependencies, then execute the emitted example.
    const docsPath = join(installed, "docs-info.mts");
    copyFileSync(new URL("./docs-info.mts", import.meta.url), docsPath);
    const docsProgram = ts.createProgram([docsPath], {
      strict: true, skipLibCheck: true,
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(docsProgram).map(diagnostic =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), [], "website SDK example must typecheck against the installed package");
    assert.equal(docsProgram.emit().emitSkipped, false);
    const docsOutput = execFileSync(process.execPath, ["--no-global-search-paths", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      globalThis.fetch = async request => {
        assert.equal(request.url, "http://localhost:8081/api/v1/admin/info");
        assert.equal(request.headers.get("Authorization"), "Bearer YOUR_ADMIN_TOKEN");
        return Response.json({ version: "1.6.0" });
      };
      await import(${JSON.stringify(pathToFileURL(join(installed, "docs-info.mjs")).href)});
    `], { cwd: work, encoding: "utf8", env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" } });
    assert.equal(docsOutput.trim(), "busbar version: 1.6.0");

    // The generator derives names from the HTTP method and route, including
    // a "By" prefix on path parameters.
    const operations = [...exactOperations(JSON.parse(packed)).keys()].map(key =>
      key.toLowerCase().replace(/\{([^}]+)\}/g, "by-$1")
        .replace(/[^a-z0-9]+([a-z0-9])?/g, (_, next) => next?.toUpperCase() ?? ""));
    assert.equal(operations.length, 86);
    assert.equal(new Set(operations).size, operations.length, "SDK operation names must be unique");

    execFileSync(process.execPath, ["--preserve-symlinks", "--no-global-search-paths", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      import * as esm from ${JSON.stringify(packageName)};
      const require = createRequire(import.meta.url);
      const commonjs = require(${JSON.stringify(packageName)});
      const baseUrl = "https://admin.example";
      const body = '{"api_revision":1,"config_generation":9007199254740993}';
      const operations = ${JSON.stringify(operations)};
      for (const [format, sdk] of [["ESM", esm], ["CJS", commonjs]]) {
        for (const name of operations) {
          assert.equal(typeof sdk[name], "function", format + " SDK is missing " + name);
        }
        assert.equal(sdk.getInfo, sdk.getApiV1AdminInfo, format + " must expose the stable getInfo alias");
        assert.equal(typeof sdk.createClient, "function", format + " must re-export createClient");
        assert.equal(typeof sdk.createConfig, "function", format + " must re-export createConfig");
        assert.equal(typeof sdk.ResponseDecodeError, "function", format + " must export ResponseDecodeError");
        let calls = 0;
        const mockedFetch = async request => {
          calls++;
          assert.equal(request.url, baseUrl + "/api/v1/admin/info");
          assert.equal(request.headers.get("Authorization"), "Bearer test-token");
          return new Response(body, { headers: { "content-type": "application/json" } });
        };
        const client = sdk.createClient(sdk.createConfig({
          baseUrl, headers: { authorization: "Bearer test-token" }, fetch: mockedFetch,
        }));
        const result = await sdk.getApiV1AdminInfo({ client, throwOnError: true });
        assert.equal(Object.keys(result).includes("request"), false, format + " result.request must be non-enumerable");
        const { data } = result;
        assert.deepEqual(data, { api_revision: 1, config_generation: "9007199254740993" });
        assert.equal(sdk.stringifyExactJson(data), '{"api_revision":1,"config_generation":"9007199254740993"}');
        assert.equal(calls, 1);
      }
    `], { cwd: work, env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" } });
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
    symlinkSync(fileURLToPath(new URL("../dist", import.meta.url)), join(work, "dist"), "junction");
    const manifest = JSON.parse(readFileSync(join(work, "package.json"), "utf8"));
    stageProductionDependencies(fileURLToPath(new URL("..", import.meta.url)), work, manifest);
    // Load the benchmark with no package-dir argument and filter out timing loops.
    execFileSync(process.execPath, ["--preserve-symlinks", "--input-type=module", "-e",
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
    const deadline = performance.now() + 1_500;
    const ready = await pollReadiness(`http://127.0.0.1:${server.address().port}/`, {}, deadline, () => false);
    assert.equal(ready, false);
    assert.ok(accepted, "the probe connected to the server");
    assert.ok(performance.now() < deadline + 1_000, "the probe stopped near the startup deadline");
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
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => 1_000_000);
  t.mock.method(globalThis, "fetch", async () => {
    await Promise.resolve();
    if (late) now = 200;
    else exited = true;
    responses++;
    return Response.json({ version: "1.6.0", api_revision: 1, readiness: { ready: true } });
  });
  for (late of [false, true]) {
    now = 100;
    exited = false;
    assert.equal(await pollReadiness("http://localhost/", {}, 200, () => exited), false);
  }
  assert.equal(responses, 2);
});

test("build enforces repo-root staging path containment", () => {
  const repoRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  const outside = mkdtempSync(join(tmpdir(), "busbar-js-outside-"));
  const validStaging = mkdtempSync(join(repoRoot, ".busbar-js-test-staging-"));
  const nestedStaging = join(validStaging, "sub");
  const nestedPrefixed = join(repoRoot, "runtime", `.busbar-js-test-nested-${process.pid}`);
  const symlinkEscape = join(repoRoot, `.busbar-js-test-escape-${process.pid}`);
  try {
    mkdirSync(nestedStaging);
    mkdirSync(nestedPrefixed);
    for (const bad of [
      "",
      null,
      undefined,
      `${validStaging}\0`,
      repoRoot,
      outside,
      join(validStaging, ".."),
      join(validStaging, "..", ".."),
      join(repoRoot, "src"),
      nestedStaging,
      nestedPrefixed,
    ]) {
      assert.throws(() => resolveStagingOutput(bad), RangeError);
      assert.throws(() => build(bad), RangeError);
    }
    symlinkSync(outside, symlinkEscape);
    assert.throws(() => resolveStagingOutput(symlinkEscape), RangeError);
    assert.throws(() => build(symlinkEscape), RangeError);

    const resolved = resolveStagingOutput(validStaging);
    assert.equal(resolved.output, join(validStaging, "dist"));
    assert.equal(resolved.pkgJson, join(validStaging, "dist", "package.json"));
  } finally {
    rmSync(symlinkEscape, { recursive: true, force: true });
    rmSync(nestedPrefixed, { recursive: true, force: true });
    rmSync(validStaging, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

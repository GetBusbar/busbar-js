// Live conformance of the SDK: a real busbar, the engine's published latest-green test-harness build, booted here
// with the signed fixture plugins named in BUSBAR_FIXTURES (kind:name:alias:path, space separated), and the
// generated client creating, reading, updating and deleting keys and hooks against it. Every step reads the
// gateway's state back. Gated on BUSBAR_ACC (CI's sdk-live job); it never skips once the gate is set.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import ts from "typescript";
import { pollReadiness, retryPortConflicts } from "./live-startup.mjs";

const require = createRequire(import.meta.url);
const live = process.env.BUSBAR_ACC === "1";

function need(name) {
  const value = process.env[name];
  assert.ok(value, `${name} must be set for live conformance`);
  return value;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const host = { process: null, work: null, endpoint: null, token: null, hookModule: null };

async function signalAndWait(child, signal) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return true;
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  child.kill(signal);
  try {
    await exited;
    return true;
  } catch (error) {
    if (error.name === "AbortError") return false;
    throw error;
  }
}

function hostTargetTriple() {
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  if (process.platform === "darwin" && process.arch === "x64") return "x86_64-apple-darwin";
  if (process.platform === "linux" && process.arch === "arm64") return "aarch64-unknown-linux-gnu";
  if (process.platform === "linux" && process.arch === "x64") return "x86_64-unknown-linux-gnu";
  throw new Error(`unsupported live-conformance target ${process.platform}/${process.arch}`);
}

async function boot() {
  const bin = resolve(need("BUSBAR_HOST_BIN"));
  const pack = need("BUSBAR_PLUGIN_PACK");
  const fixtures = need("BUSBAR_FIXTURES").split(/\s+/).filter(Boolean).map((entry) => {
    const [kind, name, alias, ...rest] = entry.split(":");
    assert.ok(kind && name && alias && rest.length, `BUSBAR_FIXTURES entry ${entry} is not kind:name:alias:path`);
    return { kind, name, alias, path: rest.join(":") };
  });
  host.work = mkdtempSync(join(tmpdir(), "busbar-js-live-"));
  const plugins = join(host.work, "plugins");
  const rawDir = join(host.work, "raw");
  mkdirSync(plugins);
  mkdirSync(rawDir);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const target = hostTargetTriple();
  const expires = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const rawEntries = [];
  for (const f of fixtures) {
    const rawOut = join(rawDir, `${f.alias}.tar.gz`);
    execFileSync(pack, ["pack", "--native", "--allow-unsigned", "--lib", f.path, "--name", f.name, "--alias", f.alias,
      "--kind", f.kind, "--publisher", "busbar", "--license", "Apache-2.0", "--out", rawOut],
    { stdio: ["ignore", "ignore", "inherit"] });
    rawEntries.push({ ...f, rawOut });
  }
  const keysSpec = join(host.work, "keys-spec.json");
  const keysSigned = join(host.work, "keys-signed.json");
  const keysSig = join(host.work, "keys.sig");
  const keysEnv = join(host.work, "keys-env.json");
  const relSigned = join(host.work, "rel-signed.json");
  const relSig = join(host.work, "rel.sig");
  const relEnv = join(host.work, "rel-env.json");
  writeFileSync(keysSpec, JSON.stringify({ version: 1, expires, signers: [`ed25519:${pub}`] }));
  execFileSync(pack, ["keys-doc", "--spec", keysSpec, "--out", keysSigned], { stdio: ["ignore", "ignore", "inherit"] });
  writeFileSync(keysSig, sign(null, readFileSync(keysSigned), privateKey));
  execFileSync(pack, ["envelope", "--signed", keysSigned, "--key", `ed25519:${pub}`, "--signature", keysSig, "--out", keysEnv],
    { stdio: ["ignore", "ignore", "inherit"] });
  execFileSync(pack, ["release-manifest", "--version", "1", "--expires", expires, "--out", relSigned,
    ...rawEntries.map((e) => `${e.rawOut}=${target}`)],
  { stdio: ["ignore", "ignore", "inherit"] });
  writeFileSync(relSig, sign(null, readFileSync(relSigned), privateKey));
  execFileSync(pack, ["envelope", "--signed", relSigned, "--key", `ed25519:${pub}`, "--signature", relSig, "--out", relEnv],
    { stdio: ["ignore", "ignore", "inherit"] });
  const pins = [];
  for (const f of rawEntries) {
    const file = `${f.alias}.tar.gz`;
    const out = join(plugins, file);
    execFileSync(pack, ["seal", f.rawOut, "--keys-doc", keysEnv, "--release", relEnv, "--target", target,
      "--keys", `harness:ed25519:${pub}`, "--out", out],
    { stdio: ["ignore", "ignore", "inherit"] });
    pins.push({ url: `https://plugins.example/${file}`, sha256: createHash("sha256").update(readFileSync(out)).digest("hex") });
    if (f.kind === "hook") host.hookModule = f.alias;
  }
  host.token = randomBytes(32).toString("hex");
  const signing = execFileSync(bin, ["--generate-signing-key"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    .split("\n").map((l) => l.trim()).find((l) => /^[0-9a-f]{64}$/.test(l));
  assert.ok(signing, "busbar --generate-signing-key printed no key");
  await retryPortConflicts(() => bootOnPorts({ bin, plugins, pins, fixtures, pub, signing }));
}

async function bootOnPorts({ bin, plugins, pins, fixtures, pub, signing }) {
  const dataPort = await freePort();
  let adminPort = await freePort();
  while (adminPort === dataPort) adminPort = await freePort();
  const config = {
    config_version: 1,
    listen: `127.0.0.1:${dataPort}`,
    listen_insecure_transport: { accept: ["plaintext"], reason: "disposable conformance host on loopback" },
    admin_listen: `127.0.0.1:${adminPort}`,
    plugins: { enabled: true, dir: plugins, fetch: pins },
    "identity-providers": { "admin-tokens": { module: "admin-tokens", settings: { sha256: createHash("sha256").update(host.token).digest("hex") } } },
    auth: { signing_key: { env: "BUSBAR_SIGNING_KEY" }, chain: ["keys"], admin_auth: ["admin-tokens"] },
    secrets: { env: { module: "env" } },
    store: { module: "memory" },
  };
  const configPath = join(host.work, "config.yaml");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const log = openSync(join(host.work, "busbar.log"), "w");
  let spawnError;
  try {
    host.process = spawn(bin, ["-c", configPath], {
      cwd: host.work, stdio: ["ignore", log, log],
      env: { ...process.env, BUSBAR_SIGNING_KEY: signing, BUSBAR_TEST_HARNESS_FIRST_PARTY_KEY: pub },
    });
    host.process.once("error", error => { spawnError = error; });
  } finally {
    closeSync(log);
  }
  host.endpoint = `http://127.0.0.1:${adminPort}`;
  const deadline = performance.now() + 90_000;
  const exited = () => spawnError !== undefined || host.process.exitCode !== null || host.process.signalCode !== null;
  // Require the authenticated info payload while the spawned child is still alive.
  const ready = await pollReadiness(`${host.endpoint}/api/v1/admin/info`,
    { authorization: `Bearer ${host.token}` }, deadline, exited);
  if (spawnError) throw new Error(`Could not spawn ${bin}: ${spawnError.message}`, { cause: spawnError });
  if (ready) return { ready: true };
  return { exited: exited(), log: readFileSync(join(host.work, "busbar.log"), "utf8") };
}

if (live) {
  const sdk = require("../");
  const { createClient, createConfig } = await import("@hey-api/client-fetch");
  let client;

  before(async () => {
    await boot();
    const boundedFetch = request => {
      const timeout = AbortSignal.timeout(30_000);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      return globalThis.fetch(new Request(request, { signal }));
    };
    client = createClient(createConfig({
      baseUrl: host.endpoint,
      headers: { authorization: `Bearer ${host.token}` },
      fetch: boundedFetch,
    }));
  });
  after(async () => {
    const child = host.process;
    if (child && !await signalAndWait(child, "SIGTERM") && !await signalAndWait(child, "SIGKILL")) {
      throw new Error("Busbar did not exit after SIGKILL");
    }
    if (host.work) rmSync(host.work, { recursive: true, force: true });
  });

  test("website example runs against the live engine from an installed npm package", () => {
    const consumer = join(host.work, "docs-consumer");
    mkdirSync(consumer);
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
    const npmCli = process.env.npm_execpath;
    const npm = npmCli ? process.execPath : "npm";
    const npmArgs = npmCli ? [npmCli] : [];
    const [{ filename }] = JSON.parse(execFileSync(npm, [...npmArgs,
      "pack", "--ignore-scripts", "--json", "--pack-destination", host.work,
    ], { cwd: new URL("..", import.meta.url), encoding: "utf8" }));
    execFileSync(npm, [...npmArgs, "install", "--ignore-scripts", "--no-audit", "--no-fund",
      join(host.work, filename),
    ], { cwd: consumer, stdio: "pipe" });
    // Only the endpoint and token change from the published example.
    const example = readFileSync(new URL("./docs-info.mts", import.meta.url), "utf8")
      .replace('"http://localhost:8081"', JSON.stringify(host.endpoint))
      .replace('"Bearer YOUR_ADMIN_TOKEN"', JSON.stringify(`Bearer ${host.token}`));
    const source = join(consumer, "docs-info.mts");
    writeFileSync(source, example);
    const program = ts.createProgram([source], {
      strict: true, skipLibCheck: true,
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map(diagnostic =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), [], "installed website example must typecheck");
    assert.equal(program.emit().emitSkipped, false);
    const output = execFileSync(process.execPath, ["--no-global-search-paths", join(consumer, "docs-info.mjs")], {
      cwd: consumer, encoding: "utf8", timeout: 45_000,
      env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
    });
    assert.match(output.trim(), /^busbar version: 1\.6\.\d+/);
  });

  test("info reports the running engine", async () => {
    const { data } = await sdk.getInfo({ client, throwOnError: true });
    assert.match(data.version, /^1\.6\.\d+/);
    assert.equal(typeof data.api_revision, "number");
    assert.match(data.config_generation, /^\d+$/);
    assert.equal(data.readiness.ready, true);
    assert(Array.isArray(data.readiness.reasons));
    assert(Array.isArray(data.build.auth_modules));
    assert(Array.isArray(data.warnings));
    assert.equal(typeof data.crypto.validated_mode, "boolean");
    for (const field of ["incarnation", "config_digest"])
      assert(data[field] === null || typeof data[field] === "string", field);
    if (data.started_at_ms !== null) assert.match(data.started_at_ms, /^\d+$/);
    assert(data.crypto.validation === null || typeof data.crypto.validation === "string");
  });

  test("keys: create, read, list, update, revoke, delete", async () => {
    const created = await sdk.postApiV1AdminKeys({ client, throwOnError: true, body: { name: "js-live-key" } });
    const id = created.data.id;
    assert.match(id, /^vk_[0-9a-f]+$/);
    assert.ok(created.data.token, "the signed token is returned once at create");
    const read = await sdk.getApiV1AdminKeysById({ client, throwOnError: true, path: { id } });
    assert.equal(read.data.name, "js-live-key");
    assert.equal(read.data.state, "active");
    assert.ok(read.data.token == null, "read must not return the one-time signed token");
    const listed = await sdk.getApiV1AdminKeys({ client, throwOnError: true });
    assert(Array.isArray(listed.data?.items));
    assert(listed.data.next_cursor === null || typeof listed.data.next_cursor === "string");
    const entries = listed.data.items;
    assert.ok(entries.some((entry) => entry?.id === id), "the new key is listed");
    assert.ok(entries.every((entry) => entry?.token == null), "list entries must omit the one-time signed token");
    assert.ok(!JSON.stringify(listed.data).includes(created.data.token), "list must not expose the one-time signed token");
    await sdk.patchApiV1AdminKeysById({ client, throwOnError: true, path: { id }, body: { enabled: false } });
    assert.equal((await sdk.getApiV1AdminKeysById({ client, throwOnError: true, path: { id } })).data.state, "disabled");
    await sdk.postApiV1AdminKeysByIdRevoke({ client, throwOnError: true, path: { id } });
    assert.equal((await sdk.getApiV1AdminKeysById({ client, throwOnError: true, path: { id } })).data.state, "revoked");
    await sdk.deleteApiV1AdminKeysById({ client, throwOnError: true, path: { id } });
    const gone = await sdk.getApiV1AdminKeysById({ client, path: { id } });
    assert.ok(gone.response.status === 404 || gone.data?.state === "tombstoned", `deleted key answers ${gone.response.status}`);
  });

  test("hooks: register, read, replace, delete", async () => {
    const name = "js-live-hook";
    const config = { kind: "gate", module: host.hookModule, timeout_ms: 50, priority: 3, settings: { url: "https://js-live.example.com/gate" } };
    await sdk.postApiV1AdminHooks({ client, throwOnError: true, body: { name, config } });
    const read = await sdk.getApiV1AdminHooksByName({ client, throwOnError: true, path: { name } });
    assert.equal(read.data.kind, "gate");
    assert.equal(read.data.timeout_ms, "50");
    assert.equal(read.data.priority, 3);
    assert.deepEqual(read.data.settings_keys, ["url"]);
    await sdk.putApiV1AdminHooksByName({ client, throwOnError: true, path: { name }, body: { config: { ...config, timeout_ms: 120, priority: 9 } } });
    const replaced = await sdk.getApiV1AdminHooksByName({ client, throwOnError: true, path: { name } });
    assert.equal(replaced.data.timeout_ms, "120");
    assert.equal(replaced.data.priority, 9);
    await sdk.deleteApiV1AdminHooksByName({ client, throwOnError: true, path: { name } });
    assert.equal((await sdk.getApiV1AdminHooksByName({ client, path: { name } })).response.status, 404);
  });
} else {
  test("live conformance runs in CI's sdk-live job (BUSBAR_ACC=1)", { skip: true }, () => {});
}

// Per-call cost of the generated SDK, with an in-memory fetch so only SDK work is measured.
//
//   npm run build && node --expose-gc bench/hot-paths.mjs [package-dir] [filter]
//
// For each case it prints thread CPU time per call (the least of several rounds, which is
// stable on a loaded machine where wall time is not) and V8 heap bytes allocated per call
// when the allocation counter is available.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

const dir = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const filter = process.argv[3];
const require = createRequire(resolve(dir, "package.json"));
const sdk = require(dir);
const { createClient, createConfig } = require("@hey-api/client-fetch");

const json = { "content-type": "application/json" };
const big = n => (9007199254740993n + BigInt(n)).toString();
const usageRow = i => `{"model":"model-${i}","provider":"provider","tokens_input":${big(i)},"tokens_output":${i}.25,"tokens_cache_read":0,"tokens_cache_creation":0,"requests":${i},"spend_micros":${i * 27},"classes":{"duration":{"count":${i}.5,"cost":27}}}`;
const usageText = rows => `{"window":{"start":1700000000,"end":1700003600},"as_of":1700003600,"currency":"USD","rate_card_version":"0000000000000000000000000000000000000001","total":{"tokens_input":${big(0)},"tokens_output":0,"tokens_cache_read":0,"tokens_cache_creation":0,"requests":1,"spend_micros":27},"by_model":[${Array.from({ length: rows }, (_, i) => usageRow(i)).join(",")}],"by_key":[],"by_key_truncated":false,"others":null}`;
const keyRow = i => `{"id":"key_${i.toString(16).padStart(24, "0")}","name":"service key number ${i}","allowed_pools":["default","fast"],"group":"engineering","enabled":true,"created_at":${1700000000 + i},"labels":{"team":"platform","cost_center":"${i % 7}"},"state":"active"}`;
const keysText = rows => `{"items":[${Array.from({ length: rows }, (_, i) => keyRow(i)).join(",")}],"next_cursor":null}`;
const infoText = '{"version":"1.6.0","build":{"auth_modules":["header"],"hook_plugins":[],"weighted_floor":true},"uptime_seconds":12345,"started_at":1700000000,"process_boot_nonce":"abc","topology":{"pools":2,"models":4,"providers":2},"config_persistence":"file","config_version":42}';
const configNode = (depth, i) => depth === 0 ? `{"name":"leaf ${i}","weight":${i}.5,"limit":${1000 + i},"enabled":true,"tags":["a","b\\n"]}` : `{${Array.from({ length: 4 }, (_, j) => `"k${j}":${configNode(depth - 1, i * 4 + j)}`).join(",")}}`;
const settingsText = `{"applied":true,"config_version":7,"settings":${configNode(4, 0)},"reload_to_apply":false,"note":"ok","configuration":${configNode(3, 1)},"settings_source":"file","desired_revision":"r1","desired_status":"ok","persisted":true}`;
const errorText = '{"error":{"code":"invalid_request","message":"refused: the request is not valid"}}';

const clientFor = (text, status = 200) => createClient(createConfig({
  baseUrl: "https://admin.example",
  headers: { "x-admin-token": "token" },
  fetch: async () => new Response(text, { status, headers: json }),
}));

const cases = {
  "info (small typed)": [clientFor(infoText), c => sdk.getApiV1AdminInfo({ client: c })],
  "keys list 200 rows": [clientFor(keysText(200)), c => sdk.getApiV1AdminKeys({ client: c })],
  "usage 200 rows (Count)": [clientFor(usageText(200)), c => sdk.getApiV1AdminUsage({ client: c })],
  "settings put (raw JSON both ways)": [clientFor(settingsText), c => sdk.putApiV1AdminConfigSettings({ client: c, body: { listen: "0.0.0.0:8080", plugins: { a: { weight: 1, limit: 2 } } } })],
  "keys create (body + 201)": [clientFor('{"id":"key_1","name":"n","allowed_pools":[],"group":"g","enabled":true,"created_at":1,"labels":{},"state":"active","token":"t","expires_at":9007199254740993}', 201), c => sdk.postApiV1AdminKeys({ client: c, body: { name: "n", group: "g", expires_at: "9007199254740993" } })],
  "error 400 envelope": [clientFor(errorText, 400), c => sdk.getApiV1AdminKeys({ client: c })],
  "parseExactJson 40 KB config": [null, () => sdk.parseExactJson(settingsText)],
  "stringifyExactJson 40 KB config": [null, (() => { const v = sdk.parseExactJson(settingsText); return () => sdk.stringifyExactJson(v); })()],
};

const cpuUsage = typeof process.threadCpuUsage === "function" ? process.threadCpuUsage : process.cpuUsage;
const cpu = () => { const u = cpuUsage(); return (u.user + u.system) * 1000; };
const allocated = () => {
  const stats = getHeapStatistics();
  return typeof stats.total_allocated_bytes === "number" ? stats.total_allocated_bytes : undefined;
};

async function measure(client, call, iterations) {
  const startCpu = cpu();
  const startBytes = allocated();
  for (let i = 0; i < iterations; i++) { const r = call(client); if (r && typeof r.then === "function") await r; }
  const ns = (cpu() - startCpu) / iterations;
  const endBytes = allocated();
  const bytes = startBytes === undefined || endBytes === undefined ? undefined : (endBytes - startBytes) / iterations;
  return { ns, bytes };
}

for (const [name, [client, call]] of Object.entries(cases)) {
  if (filter && !name.includes(filter)) continue;
  const once = await call(client);
  if (once && once.error !== undefined && !name.startsWith("error")) throw new Error(`${name}: ${JSON.stringify(once.error)}`);
  // Calibrate to about 100 ms per round, then keep the cheapest of 9 rounds.
  let iterations = 50;
  for (;;) { const { ns } = await measure(client, call, iterations); if (ns * iterations > 1e8 || iterations > 1e6) break; iterations *= 2; }
  let best = Infinity, bytes = Infinity;
  for (let round = 0; round < 9; round++) {
    globalThis.gc?.();
    const r = await measure(client, call, iterations);
    best = Math.min(best, r.ns);
    if (r.bytes !== undefined && Number.isFinite(r.bytes)) bytes = Math.min(bytes, r.bytes);
  }
  const allocation = Number.isFinite(bytes) ? `${Math.round(bytes).toString().padStart(10)} B/call` : "n/a";
  console.log(`${name.padEnd(36)} ${(best / 1000).toFixed(2).padStart(9)} us/call ${allocation}`);
}

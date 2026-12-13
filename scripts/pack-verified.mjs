import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withGenerationLock } from "./generation-lock.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const destination = resolve(process.argv[2] ?? root);

await withGenerationLock(staging => {
  const cwd = join(staging, "package");
  for (const name of [
    "LICENSE", "README.md", "package.json", "package-lock.json", "openapi.json", ".busbar-engine-rev",
    "openapi-ts.config.ts", "tsconfig.json", "tsconfig.build.json", "src", "runtime", "scripts", "tests", "bench", "examples",
  ]) {
    cpSync(join(root, name), join(cwd, name), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "junction");
  execFileSync(process.execPath, ["scripts/typecheck.mjs"], { cwd, stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd, stdio: "inherit" });

  const npmCli = process.env.npm_execpath;
  const useNode = /\.[cm]?js$/i.test(npmCli ?? "");
  const useCmd = !useNode && process.platform === "win32";
  const npm = useNode ? process.execPath : useCmd ? "npm.cmd" : "npm";
  const args = ["pack", "--dry-run=false", "--ignore-scripts", "--json", "--pack-destination", useCmd ? `"${staging}"` : staging];
  if (useNode) args.unshift(npmCli);
  const archives = JSON.parse(execFileSync(npm, args, { cwd, shell: useCmd, encoding: "utf8" }));
  assert.equal(archives.length, 1, "expected exactly one npm archive");
  const [{ filename }] = archives;
  assert(filename?.endsWith(".tgz") && filename === basename(filename), "invalid npm archive filename");
  const archive = join(staging, filename);
  const smokeEnv = { ...process.env, BUSBAR_JS_PACKED_TARBALL: archive };
  delete smokeEnv.NODE_TEST_CONTEXT;
  execFileSync(npm, [...(useNode ? [npmCli] : []), "test"], {
    cwd,
    shell: useCmd,
    env: smokeEnv,
    stdio: "inherit",
  });

  const target = join(destination, filename);
  try {
    renameSync(archive, target);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    // Stage the verified bytes on the destination filesystem before making them visible.
    const transfer = mkdtempSync(join(destination, ".busbar-js-pack-"));
    try {
      const copy = join(transfer, filename);
      copyFileSync(archive, copy);
      renameSync(copy, target);
    } finally {
      rmSync(transfer, { recursive: true, force: true });
    }
  }
  console.log(target);
});

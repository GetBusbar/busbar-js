import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "./typescript.mjs";
import { dist, distBackup, publishDirectory, withGenerationLock } from "./generation-lock.mjs";

const REPO_ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT_PREFIX = `${REPO_ROOT}${sep}`;

export function resolveStagingOutput(staging) {
  if (typeof staging !== "string" || staging.length === 0 || staging.includes("\0")) {
    throw new RangeError("Build staging directory must be a non-empty path without NUL bytes");
  }
  const realStaging = realpathSync(resolve(staging));
  const rel = relative(REPO_ROOT, realStaging);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new RangeError(`Build staging directory must reside inside ${REPO_ROOT}: ${staging}`);
  }
  const stagingName = basename(realStaging);
  if (rel !== stagingName || !/^\.busbar-js-[a-zA-Z0-9._-]+$/.test(stagingName)) {
    throw new RangeError(`Build staging directory must be a direct staging child of ${REPO_ROOT}: ${staging}`);
  }
  const output = resolve(REPO_ROOT, stagingName, "dist");
  const pkgJson = resolve(output, "package.json");
  if (!output.startsWith(REPO_ROOT_PREFIX) || !pkgJson.startsWith(REPO_ROOT_PREFIX)) {
    throw new RangeError(`Resolved build output escaped repository root: ${staging}`);
  }
  return { output, pkgJson, stagingName };
}

export function build(staging) {
  const { output, stagingName } = resolveStagingOutput(staging);
  if (!compile("tsconfig.build.json", { outDir: output }, true)) return;

  // The generated CommonJS output needs its own module boundary.
  const pkgJson = resolve(REPO_ROOT, basename(stagingName), "dist", "package.json");
  if (!pkgJson.startsWith(REPO_ROOT_PREFIX)) {
    throw new RangeError(`Resolved package.json escaped repository root: ${pkgJson}`);
  }
  writeFileSync(pkgJson, '{"type":"commonjs"}\n');
  publishDirectory(output, dist, distBackup);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await withGenerationLock(build);
}

import { join } from "node:path";
import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "./typescript.mjs";
import { dist, distBackup, publishDirectory, withGenerationLock } from "./generation-lock.mjs";

export function build(staging) {
  const output = join(staging, "dist");
  if (!compile("tsconfig.build.json", { outDir: output }, true)) return;

  // The generated CommonJS output needs its own module boundary.
  writeFileSync(join(output, "package.json"), '{"type":"commonjs"}\n');
  publishDirectory(output, dist, distBackup);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await withGenerationLock(build);
}

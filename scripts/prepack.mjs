import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "./build.mjs";
import { withGenerationLock } from "./generation-lock.mjs";
import { compile } from "./typescript.mjs";

// npm pack and npm publish release this lock before npm reads dist/.
// Use exclusive checkout access for direct packaging, or publish the tarball
// produced by npm run pack:verified.
await withGenerationLock(staging => {
  if (!compile("tsconfig.json", { noEmit: true })) return;
  build(staging);
  if (process.exitCode) return;

  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const npmCli = process.env.npm_execpath;
  const args = ["run", "test:package"];
  const env = { ...process.env, BUSBAR_JS_PACKED_TARBALL: "" };
  if (npmCli) {
    execFileSync(process.execPath, [npmCli, ...args], { cwd, env, stdio: "inherit" });
  } else {
    execFileSync("npm", args, { cwd, env, stdio: "inherit", shell: process.platform === "win32" });
  }
});

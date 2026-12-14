import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "./build.mjs";
import { withGenerationLock } from "./generation-lock.mjs";

await withGenerationLock(async () => {
  await build();
  if (process.exitCode) return;

  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const npmCli = process.env.npm_execpath;
  const args = ["run", "test:package"];
  if (npmCli) {
    execFileSync(process.execPath, [npmCli, ...args], { cwd, stdio: "inherit" });
  } else {
    execFileSync("npm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  }
});

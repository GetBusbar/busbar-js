import { realpathSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { withGenerationLock } from "./generation-lock.mjs";

export async function build() {
  rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
  const configPath = fileURLToPath(new URL("../tsconfig.build.json", import.meta.url));
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, ts.sys.newLine));
    },
  });
  const program = ts.createProgram(config.fileNames, config.options);
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  if (!diagnostics.length) diagnostics.push(...program.emit().diagnostics);
  if (diagnostics.length) {
    console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: ts.sys.useCaseSensitiveFileNames ? name => name : name => name.toLowerCase(),
      getNewLine: () => ts.sys.newLine,
    }));
    process.exitCode = 1;
  } else {
    await import("./finalize-package.mjs");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await withGenerationLock(build);
}

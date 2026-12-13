import { fileURLToPath } from "node:url";
import ts from "typescript";

export function compile(configName, options, emit = false) {
  const configPath = fileURLToPath(new URL(`../${configName}`, import.meta.url));
  const host = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, ts.sys.newLine));
    },
  };
  const config = ts.getParsedCommandLineOfConfigFile(configPath, options, host);
  const program = ts.createProgram(config.fileNames, config.options);
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  if (emit && !diagnostics.length) {
    const result = program.emit();
    diagnostics.push(...result.diagnostics);
    if (result.emitSkipped && !diagnostics.length) throw new Error("TypeScript skipped emit");
  }
  if (!diagnostics.length) return true;

  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: ts.sys.useCaseSensitiveFileNames ? name => name : name => name.toLowerCase(),
    getNewLine: () => ts.sys.newLine,
  }));
  process.exitCode = 1;
  return false;
}

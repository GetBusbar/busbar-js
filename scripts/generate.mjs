import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@hey-api/openapi-ts";
import ts from "typescript";
import { exactOperations } from "./exact.mjs";
import { clientGeneratorInput } from "./schema-input.mjs";

const destination = fileURLToPath(new URL("../src", import.meta.url));
const root = dirname(destination);
const lock = join(root, ".busbar-js-generate-lock");
const backup = join(root, ".busbar-js-generate-backup");
const staging = mkdtempSync(join(root, ".busbar-js-generate-"));
try {
  const release = acquireLock();
  try {
    // Recover a previous publisher killed between the two renames.
    if (existsSync(backup)) {
      if (existsSync(destination)) rmSync(backup, { recursive: true });
      else renameSync(backup, destination);
    }
    const output = join(staging, "src");
    const operations = await generate(output);
    publish(output);
    console.log(`Normalized headers and exact numbers for ${operations} SDK operations.`);
  } finally {
    release();
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}

function removeEmptyLock() {
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function acquireLock() {
  const candidate = join(staging, "lock");
  const owner = `${process.pid}-${basename(staging)}`;
  mkdirSync(candidate);
  writeFileSync(join(candidate, owner), "");
  while (true) {
    try {
      // Publish a nonempty lock in one step. A concurrent stale-lock cleanup
      // can remove only its old owner marker and an empty directory.
      renameSync(candidate, lock);
      return () => {
        rmSync(join(lock, owner));
        removeEmptyLock();
      };
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST"].includes(error.code) && !(error.code === "EPERM" && existsSync(lock))) throw error;
    }
    let owners;
    try {
      owners = readdirSync(lock);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of owners) {
      const pid = Number(/^(\d+)-\.busbar-js-generate-/.exec(entry)?.[1]);
      assert(Number.isSafeInteger(pid) && pid > 0, `Invalid generation lock owner: ${entry}`);
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") {
          rmSync(join(lock, entry), { force: true });
          continue;
        }
        if (error.code !== "EPERM") throw error;
      }
      throw new Error(`SDK generation is already running (PID ${pid}).`);
    }
    removeEmptyLock();
  }
}

function publish(output) {
  if (!existsSync(destination)) {
    renameSync(output, destination);
    return;
  }
  // Keep the existing entry point and any other hand-maintained source files.
  for (const name of readdirSync(destination)) {
    if (!name.endsWith(".gen.ts")) cpSync(join(destination, name), join(output, name), { recursive: true, verbatimSymlinks: true });
  }
  renameSync(destination, backup);
  try {
    renameSync(output, destination);
  } catch (error) {
    renameSync(backup, destination);
    throw error;
  }
  rmSync(backup, { recursive: true });
}

async function generate(output) {
  const specification = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
  const exact = exactOperations(specification);
  await createClient({
    configFile: fileURLToPath(new URL("../openapi-ts.config.ts", import.meta.url)),
    input: clientGeneratorInput(specification),
    output: { path: output, format: false, lint: false },
  });
  const sdkPath = join(output, "sdk.gen.ts");
  const text = readFileSync(sdkPath, "utf8");
  const source = ts.createSourceFile("sdk.gen.ts", text, ts.ScriptTarget.Latest, true);
  const edits = [];
  const streamResponses = new Map();
  const sdkOptions = source.statements.find(statement => ts.isTypeAliasDeclaration(statement) && statement.name.text === "Options");
  assert(sdkOptions && ts.isIntersectionTypeNode(sdkOptions.type), "SDK options type shape changed");
  const clientOptions = sdkOptions.type.types[0];
  assert.equal(clientOptions.getText(source), "ClientOptions<TData, ThrowOnError>");
  edits.push({
    start: clientOptions.getStart(source), end: clientOptions.end,
    text: `Omit<ClientOptions<TData, ThrowOnError>, "parseAs"> & { parseAs?: "auto" | "json" | "text" }`,
  });
  let operations = 0;
  // Exact plans are module constants, built once at load and shared by every call, instead of
  // object literals rebuilt on each call. Equal subtrees (the error envelope plan, `{}`, ...)
  // become one constant.
  const planTypes = { operation: "ExactOperation", plan: "ExactPlan", map: "Record<string, ExactPlan>", list: "ExactPlan[]" };
  const planChildren = { responses: "map", body: "plan", query: "plan", path: "plan", alternatives: "list", fields: "map", items: "plan", values: "plan", absent: "plan", present: "plan" };
  const planNames = new Map();
  const planDeclarations = [];
  function planConstant(value, role) {
    let literal;
    if (role === "list") {
      assert(Array.isArray(value), "exact plan alternatives must be a list");
      literal = `[${value.map(item => planConstant(item, "plan")).join(", ")}]`;
    } else {
      assert(value && typeof value === "object" && !Array.isArray(value), "exact plan node must be an object");
      literal = `{${Object.entries(value).map(([key, child]) => {
        assert.notEqual(key, "__proto__", "an object literal cannot carry a __proto__ key");
        const childRole = role === "map" ? "plan" : planChildren[key];
        if (childRole) return `${JSON.stringify(key)}: ${planConstant(child, childRole)}`;
        const statusList = role === "operation" && ["bodylessStatuses", "jsonOrTextStatuses", "textErrorStatuses", "streamStatuses"].includes(key);
        assert((statusList && Array.isArray(child) && child.every(Number.isInteger)) || child === null || typeof child !== "object", `unexpected exact plan member ${key}`);
        return `${JSON.stringify(key)}: ${JSON.stringify(child)}`;
      }).join(", ")}}`;
    }
    const type = planTypes[role];
    const id = `${type} = ${literal}`;
    let name = planNames.get(id);
    if (!name) {
      name = `_exact${planNames.size}`;
      planNames.set(id, name);
      planDeclarations.push(`const ${name}: ${id};`);
    }
    return name;
  }
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const fn = declaration.initializer;
      if (!fn || !ts.isArrowFunction(fn)) continue;
      assert(ts.isBlock(fn.body), "SDK generator changed its operation body shape");
      const returnStatement = fn.body.statements.find(ts.isReturnStatement);
      const returned = returnStatement?.expression;
      assert(returned && ts.isCallExpression(returned), "SDK operation must return a client call");
      const options = returned.arguments[0];
      assert(options && ts.isObjectLiteralExpression(options), "SDK request options must be an object");
      const url = options.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(source) === "url")?.initializer;
      assert(url && ts.isStringLiteral(url), "SDK operation must declare a literal URL");
      assert(ts.isPropertyAccessExpression(returned.expression), "SDK operation must call a client method");
      const operationKey = `${returned.expression.name.text.toUpperCase()} ${url.text}`;
      const exactOperation = exact.get(operationKey);
      assert(exactOperation, `missing exact plan for ${operationKey}`);
      const operationPlan = planConstant(exactOperation, "operation");
      const streaming = Boolean(exactOperation.streamStatuses?.length);
      if (streaming) {
        const responseType = returned.typeArguments?.[0]?.getText(source);
        assert(responseType?.endsWith("Response"), "SDK stream call must declare a response type");
        streamResponses.set(`${responseType}s`, exactOperation.streamStatuses);
        const parameterType = fn.parameters[0]?.type;
        assert(parameterType && ts.isTypeReferenceNode(parameterType), "SDK stream call must declare options");
        edits.push({
          start: parameterType.getStart(source), end: parameterType.end,
          text: `Omit<${parameterType.getText(source)}, "parseAs"> & { parseAs?: "auto" | "stream" }`,
        });
      }
      edits.push({ start: fn.getStart(source), end: fn.getStart(source), text: "async " });
      const errorType = returned.typeArguments?.[1];
      assert(errorType && returned.typeArguments.length === 3, "SDK client call must declare an error type");
      edits.push({ start: errorType.end, end: errorType.end, text: " | string | Record<string, never>" });
      edits.push({ start: returnStatement.getStart(source), end: returnStatement.getStart(source), text: `const exactOptions = mergeExactConfig(${returned.expression.expression.getText(source)}.getConfig(), options);\n    const exactRequest = prepareExactRequest(exactOptions, ${operationPlan});\n    ` });
      edits.push({ start: options.end - 1, end: options.end - 1, text: `${options.properties.hasTrailingComma ? "" : ","}\n        ...exactRequest,\n        ...exactTransport,\n        parseAs: '${streaming ? "stream" : "text"}',\n    ` });
      const receiver = returned.expression.expression;
      edits.push({ start: receiver.getStart(source), end: receiver.end, text: "exactClient" });
      edits.push({ start: returned.getStart(source), end: returned.getStart(source), text: `withExactResponse(${receiver.getText(source)}, (exactClient, exactTransport) => ` });
      edits.push({ start: returned.end, end: returned.end, text: `, ${operationPlan}, exactOptions, exactRequest.fetch, ${JSON.stringify(operationKey)})` });
      const headers = options.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(source) === "headers");
      if (headers) {
        assert(ts.isObjectLiteralExpression(headers.initializer), "SDK headers must be an object");
        const spreads = headers.initializer.properties.filter(ts.isSpreadAssignment);
        assert.equal(spreads.length, 1, "SDK header merge shape changed");
        const value = spreads[0].expression;
        assert.equal(value.getText(source), "options?.headers", "SDK header input changed");
        edits.push({ start: value.getStart(source), end: value.end, text: "normalizeHeaders(options?.headers)" });
      } else {
        const last = options.properties.at(-1);
        assert(last && ts.isSpreadAssignment(last) && last.expression.getText(source) === "options", "SDK options merge shape changed");
        edits.push({ start: last.end, end: last.end, text: ",\n        headers: normalizeHeaders(options?.headers)" });
      }
      operations++;
    }
  }
  assert.equal(operations, exact.size, "SDK generator must emit every OpenAPI operation");
  const lastImport = source.statements.filter(ts.isImportDeclaration).at(-1);
  assert(lastImport, "SDK output must import its client");
  edits.push({ start: lastImport.end, end: lastImport.end, text: `\n\n${planDeclarations.join("\n")}` });
  const firstLine = text.indexOf("\n") + 1;
  edits.push({ start: firstLine, end: firstLine, text: "\nimport { normalizeHeaders } from './runtime-headers.gen';\n" +
    "import { mergeExactConfig, prepareExactRequest, withExactResponse, type ExactOperation, type ExactPlan } from './runtime-exact.gen';\n" });
  function applyEdits(text, edits) {
    // Descending order preserves the precedence of insertions at the same offset.
    const chunks = [];
    let cursor = text.length;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      assert(edit.end <= cursor, "SDK generator edits overlap");
      chunks.push(text.slice(edit.end, cursor), edit.text);
      cursor = edit.start;
    }
    chunks.push(text.slice(0, cursor));
    return chunks.reverse().join("");
  }
  writeFileSync(sdkPath, applyEdits(text, edits));

  const typesPath = join(output, "types.gen.ts");
  const typesText = readFileSync(typesPath, "utf8");
  const typesSource = ts.createSourceFile("types.gen.ts", typesText, ts.ScriptTarget.Latest, true);
  const aliases = new Map(typesSource.statements.filter(ts.isTypeAliasDeclaration).map(alias => [alias.name.text, alias.type]));
  const typeEdits = [];
  for (const [name, statuses] of streamResponses) {
    const type = aliases.get(name);
    assert(type && ts.isTypeLiteralNode(type), `missing response status map ${name}`);
    for (const status of statuses) {
      const member = type.members.find(member => member.name?.getText(typesSource) === String(status));
      assert(member && ts.isPropertySignature(member) && member.type, `missing HTTP ${status} in ${name}`);
      typeEdits.push({ start: member.type.getStart(typesSource), end: member.type.end, text: "ReadableStream<Uint8Array>" });
    }
  }
  for (const [name, schema] of Object.entries(specification.components.schemas)) {
    const grant = schema.patternProperties?.["^allowed_[a-z][a-z0-9_]*$"];
    if (!grant) continue;
    assert.deepEqual(grant.type, ["array", "null"], `unexpected plane grant type in ${name}`);
    assert.equal(grant.items?.type, "string", `unexpected plane grant items in ${name}`);
    const type = aliases.get(name);
    assert(type && ts.isTypeLiteralNode(type), `missing object type for plane grants in ${name}`);
    const start = type.getStart(typesSource) + 1;
    // TypeScript can express the prefix; the server validates the loaded plane name.
    typeEdits.push({ start, end: start, text: "\n    [key: `allowed_${string}`]: Array<string> | null | undefined;" });
  }
  writeFileSync(typesPath, applyEdits(typesText, typeEdits));
  for (const name of ["headers", "counts", "exact"]) {
    const template = readFileSync(new URL(`../runtime/${name}.ts`, import.meta.url), "utf8");
    writeFileSync(join(output, `runtime-${name}.gen.ts`),
      `// Generated from runtime/${name}.ts by scripts/generate.mjs.\n${template}`);
  }

  const indexPath = join(output, "index.ts");
  writeFileSync(indexPath, readFileSync(indexPath, "utf8") + "\nexport type { Count } from './runtime-counts.gen';\nexport { countFromDecimal } from './runtime-counts.gen';\nexport type { ExactInteger } from './runtime-exact.gen';\nexport { EXACT_RESPONSE_INTERCEPTORS, integerFromDecimal, parseExactJson, stringifyExactJson } from './runtime-exact.gen';\n");
  return operations;
}

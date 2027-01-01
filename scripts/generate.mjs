import assert from "node:assert/strict";
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "@hey-api/openapi-ts";
import ts from "typescript";
import { exactOperations } from "./exact.mjs";
import { patchSdkDispatch } from "./patch-sdk.mjs";
import { clientGeneratorInput } from "./schema-input.mjs";

import { backup, destination, withGenerationLock } from "./generation-lock.mjs";

await withGenerationLock(async staging => {
  const output = join(staging, "src");
  const operations = await generate(output);
  publish(output);
  console.log(`Normalized headers and exact numbers for ${operations} SDK operations.`);
});

function publish(output) {
  if (!existsSync(destination)) {
    renameSync(output, destination);
    return;
  }
  // Preserve hand-maintained files alongside the generated sources.
  for (const name of readdirSync(destination)) {
    if (name !== "index.ts" && !name.endsWith(".gen.ts")) cpSync(join(destination, name), join(output, name), { recursive: true, verbatimSymlinks: true });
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
  const requestUnions = new Map();
  const instanceEditRequests = new Set();
  const errorImports = new Set();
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
  const planChildren = { responses: "map", body: "plan", query: "plan", path: "plan", alternatives: "list", fields: "map", items: "plan", values: "plan" };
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
        const textSuccess = role === "operation" && key === "textSuccess" &&
          Object.entries(child).every(([status, values]) => /^2\d\d$/.test(status) &&
            (values === null || (Array.isArray(values) && values.every(value => typeof value === "string"))));
        const waitQuerySpec = role === "operation" && key === "waitQuery" && child && typeof child === "object" && !Array.isArray(child);
        const rootTypesSpec = role === "operation" && key === "rootTypes" && child && typeof child === "object" &&
          Object.entries(child).every(([status, spec]) => (/^2\d\d$/.test(status) || status === "default") &&
            spec && typeof spec === "object" && (spec.type === "object" || spec.type === "array") &&
            (spec.nullable === undefined || typeof spec.nullable === "boolean"));
        assert(textSuccess || waitQuerySpec || rootTypesSpec || (statusList && Array.isArray(child) && child.every(Number.isInteger)) || child === null || typeof child !== "object", `unexpected exact plan member ${key}`);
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
      const method = returned.expression.name.text;
      const operationKey = `${method.toUpperCase()} ${url.text}`;
      const exactOperation = exact.get(operationKey);
      assert(exactOperation, `missing exact plan for ${operationKey}`);
      const operationPlan = planConstant(exactOperation, "operation");
      const streaming = Boolean(exactOperation.streamStatuses?.length);
      const [parameter] = fn.parameters;
      assert(fn.parameters.length === 1 && parameter?.name.getText(source) === "options" &&
        parameter.type && ts.isTypeReferenceNode(parameter.type), "SDK operation must declare options");
      const optionsType = parameter.type.getText(source);
      const bodySchema = specification.paths[url.text][method].requestBody?.content?.["application/json"]?.schema;
      if (bodySchema?.oneOf) {
        requestUnions.set(parameter.type.typeArguments[0].getText(source), bodySchema);
      }
      if (streaming) {
        const responseType = returned.typeArguments?.[0]?.getText(source);
        assert(responseType?.endsWith("Response"), "SDK stream call must declare a response type");
        streamResponses.set(`${responseType}s`, exactOperation.streamStatuses);
      }
      let acceptedOptions = streaming ? `Omit<${optionsType}, "parseAs"> & { parseAs?: "auto" | "stream" }` : optionsType;
      if (exactOperation.instanceEdit) {
        const dataType = parameter.type.typeArguments[0].getText(source);
        instanceEditRequests.add(dataType);
        acceptedOptions += ` & InstanceEditOptions<${dataType}>`;
      }
      const requiredFlag = '{ throwOnError: ThrowOnError }';
      edits.push({
        start: parameter.getStart(source), end: parameter.end,
        text: parameter.questionToken
          ? `...[options]: [options?: ${acceptedOptions}] & (true extends ThrowOnError ? [options: ${requiredFlag}] : unknown)`
          : `options: ${acceptedOptions} & (true extends ThrowOnError ? ${requiredFlag} : unknown)`,
      });
      edits.push({ start: fn.getStart(source), end: fn.getStart(source), text: "async " });
      const errorType = returned.typeArguments?.[1];
      assert(errorType && returned.typeArguments.length === 3, "SDK client call must declare an error type");
      errorImports.add(errorType.getText(source));
      patchSdkDispatch(edits, source, returned, operationPlan, operationKey);
      edits.push({ start: returnStatement.getStart(source), end: returnStatement.getStart(source), text: `const exactOptions = mergeExactConfig(${returned.expression.expression.getText(source)}.getConfig(), options);\n    const exactRequest = prepareExactRequest(exactOptions, ${operationPlan});\n    ` });
      edits.push({ start: options.end - 1, end: options.end - 1, text: `${options.properties.hasTrailingComma ? "" : ","}\n        ...exactRequest,\n        ...exactTransport,\n        parseAs: '${streaming ? "stream" : "text"}',\n    ` });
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
  const typeImportDecl = source.statements.find(
    statement => ts.isImportDeclaration(statement)
      && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text === "./types.gen",
  );
  assert(typeImportDecl, "SDK output must import from ./types.gen");
  const typeImports = typeImportDecl.importClause?.namedBindings;
  assert(typeImports && ts.isNamedImports(typeImports), "SDK output must import operation types");
  edits.push({
    start: typeImports.getStart(source), end: typeImports.end,
    text: `{ ${typeImports.elements.filter(item => !errorImports.has(item.name.text)).map(item => item.getText(source)).join(", ")} }`,
  });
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
  if (instanceEditRequests.size) {
    edits.push({ start: sdkOptions.end, end: sdkOptions.end, text: `

// Distribute over request modes since Options uses Omit. An explicit client can supply either header.
type InstanceEditOptions<T> = { client: Client } | (T extends unknown ? Omit<T, "url"> : never);` });
  }
  writeFileSync(sdkPath, applyEdits(text, edits));

  const typesPath = join(output, "types.gen.ts");
  const typesText = readFileSync(typesPath, "utf8");
  const typesSource = ts.createSourceFile("types.gen.ts", typesText, ts.ScriptTarget.Latest, true);
  const aliases = new Map(typesSource.statements.filter(ts.isTypeAliasDeclaration).map(alias => [alias.name.text, alias.type]));
  const typeEdits = [];
  let usesExclusiveObjectUnion = false;
  const schemas = specification.components.schemas;
  for (const [name, schema] of Object.entries(schemas)) {
    addExclusiveProperties(aliases.get(name), schema, name);
  }
  if (instanceEditRequests.size) {
    const start = typesText.indexOf("\n") + 1;
    typeEdits.push({ start, end: start, text: `
type WithInstanceEditHeaders<T extends { body: unknown }, Body = T["body"]> =
    Body extends { instance_edit: unknown }
        ? T & { body: Body; headers: { 'If-Match': string; 'Idempotency-Key': string } }
        : T & { body: Body };
` });
  }
  for (const [name, schema] of requestUnions) {
    const type = aliases.get(name);
    assert(type && ts.isTypeLiteralNode(type), `missing request type ${name}`);
    const bodyMember = type.members.find(member => member.name?.getText(typesSource) === "body");
    addExclusiveProperties(bodyMember?.type, schema, name);
    if (instanceEditRequests.has(name)) {
      typeEdits.push({ start: type.getStart(typesSource), end: type.getStart(typesSource), text: "WithInstanceEditHeaders<" });
      typeEdits.push({ start: type.end, end: type.end, text: ">" });
    }
  }
  for (const recordsType of ["GetApiV1AdminRecordsData", "GetApiV1AdminRecordsStreamData"]) {
    const type = aliases.get(recordsType);
    if (!type || !ts.isTypeLiteralNode(type)) continue;
    const queryMember = type.members.find(m => m.name?.getText(typesSource) === "query");
    if (queryMember?.type && ts.isTypeLiteralNode(queryMember.type)) {
      const start = queryMember.type.getStart(typesSource) + 1;
      typeEdits.push({ start, end: start, text: "\n        [key: `attr.${string}`]: string | undefined;" });
    }
  }
  if (usesExclusiveObjectUnion) {
    const start = typesText.indexOf("\n") + 1;
    typeEdits.push({ start, end: start, text: `
type UnionKeys<T> = T extends unknown ? keyof T : never;
type ExclusiveObjectUnion<T, Keys extends PropertyKey = UnionKeys<T>> =
    T extends unknown ? T & { [Key in Exclude<Keys, keyof T>]?: never } : never;
` });
  }

  function addExclusiveProperties(type, schema, name) {
    if (!schema.oneOf) return;
    const branches = schema.oneOf.map(branch => {
      const ref = branch.$ref?.match(/^#\/components\/schemas\/([^/]+)$/);
      return ref ? schemas[ref[1]] : branch;
    });
    if (!branches.every(branch => branch?.type === "object" && branch.properties)) return;
    const hasCompetingSharedKey = branches.some((branch, index) => {
      const { required = [], ...constraints } = branch;
      return branches.some((sibling, otherIndex) => {
        if (index === otherIndex) return false;
        const { required: competing = [], ...otherConstraints } = sibling;
        return competing.length === 1 && !required.includes(competing[0]) && Object.hasOwn(branch.properties, competing[0]) && isDeepStrictEqual(constraints, otherConstraints);
      });
    });
    if (!hasCompetingSharedKey && branches.every(branch => branch.additionalProperties === false && !branch.patternProperties)) {
      assert(type && ts.isUnionTypeNode(type), `oneOf shape changed in ${name}`);
      usesExclusiveObjectUnion = true;
      typeEdits.push({ start: type.getStart(typesSource), end: type.getStart(typesSource), text: "ExclusiveObjectUnion<" });
      typeEdits.push({ start: type.end, end: type.end, text: ">" });
      return;
    }
    const keys = new Set(branches.flatMap(branch => Object.keys(branch.properties)));
    const forbidden = branches.map((branch, index) => {
      const { required = [], ...constraints } = branch;
      const excluded = new Set([...keys].filter(key =>
        (branch.additionalProperties === false && !branch.patternProperties && !Object.hasOwn(branch.properties, key)) ||
        isDeepStrictEqual(branch.not, { required: [key] })));
      for (const [otherIndex, sibling] of branches.entries()) {
        if (index === otherIndex) continue;
        const { required: competing = [], ...otherConstraints } = sibling;
        // With identical constraints, adding the sibling's sole required key satisfies both branches.
        if (competing.length === 1 && !required.includes(competing[0]) && isDeepStrictEqual(constraints, otherConstraints)) {
          excluded.add(competing[0]);
        }
      }
      return excluded;
    });
    if (!forbidden.some(keys => keys.size)) return;
    assert(type && ts.isUnionTypeNode(type) && type.types.length === branches.length, `oneOf shape changed in ${name}`);
    for (const [index, arm] of type.types.entries()) {
      const excluded = forbidden[index];
      if (!excluded.size) continue;
      if (ts.isTypeLiteralNode(arm)) {
        for (const member of arm.members) {
          const key = member.name?.text;
          if (!excluded.has(key)) continue;
          assert(member.questionToken && member.type, `expected optional property ${key} in ${name}`);
          typeEdits.push({ start: member.type.getStart(typesSource), end: member.type.end, text: "never" });
          excluded.delete(key);
        }
        if (!excluded.size) continue;
      } else {
        assert(ts.isTypeReferenceNode(arm) || ts.isParenthesizedTypeNode(arm), `expected object branch in ${name}`);
      }
      const properties = [...excluded].map(key => `${JSON.stringify(key)}?: never;`);
      if (ts.isTypeLiteralNode(arm)) {
        const start = arm.getStart(typesSource) + 1;
        const indent = /^\n( +)/.exec(typesText.slice(start))?.[1] ?? "    ";
        typeEdits.push({ start, end: start, text: `\n${indent}${properties.join(`\n${indent}`)}` });
      } else {
        typeEdits.push({ start: arm.end, end: arm.end, text: ` & { ${properties.join(" ")} }` });
      }
    }
  }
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

  const clientPath = join(output, "client.gen.ts");
  const clientText = readFileSync(clientPath, "utf8");
  const defaultClientNeedle = "export const client = createClient(createConfig<ClientOptions>());";
  assert(clientText.includes(defaultClientNeedle), "SDK default client shape changed");
  writeFileSync(clientPath, clientText.replace(
    defaultClientNeedle,
    "export const client = createClient(createConfig<ClientOptions>({ redirect: 'error' }));",
  ));

  const indexPath = join(output, "index.ts");
  writeFileSync(indexPath, readFileSync(indexPath, "utf8") + "\nexport { getApiV1AdminInfo as getInfo } from './sdk.gen';\nexport { createClient, createConfig } from '@hey-api/client-fetch';\nexport type { Client, Config } from '@hey-api/client-fetch';\nexport type { Count } from './runtime-counts.gen';\nexport { countFromDecimal } from './runtime-counts.gen';\nexport type { ExactInteger } from './runtime-exact.gen';\nexport { DEFAULT_REQUEST_TIMEOUT_MS, EXACT_RESPONSE_INTERCEPTORS, MAX_RESPONSE_BYTES, ResponseDecodeError, integerFromDecimal, parseExactJson, stringifyExactJson } from './runtime-exact.gen';\n");
  return operations;
}

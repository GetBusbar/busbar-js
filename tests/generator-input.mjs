import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { clientGeneratorInput } from "../scripts/schema-input.mjs";
import { exactPlan, merge } from "../scripts/exact.mjs";

const canonicalPath = new URL("../openapi.json", import.meta.url);

test("generator input adapts declared exact browser types while preserving canonical numeric wire schemas", () => {
  const bytes = readFileSync(canonicalPath);
  const canonical = JSON.parse(bytes);
  const before = structuredClone(canonical);
  const derived = clientGeneratorInput(canonical);
  assert.equal(Object.hasOwn(derived, "x-busbar-config-schemas"), false);
  assert.deepEqual(canonical, before);
  assert.deepEqual(readFileSync(canonicalPath), bytes);
  assert.deepEqual(Object.keys(derived.paths), Object.keys(canonical.paths));
  assert.deepEqual(derived.info, canonical.info);
  assert.equal(canonical["x-busbar-exact-numbers"].profile, "lossless-number-token-v1");
  assert.equal(derived.components.schemas.CreatedKeyView.properties.expires_at.type, "string");
  assert.equal(canonical.components.schemas.CreatedKeyView.properties.expires_at.type, "integer");
  assert.equal(derived.components.schemas.ViewPage.properties.as_of.type, "string");
  assert.equal(canonical.components.schemas.ViewPage.properties.as_of.type, "integer");
  assert.equal(derived.components.schemas.ClassUsage.properties.count.type, "string");
  assert.equal(canonical.components.schemas.ClassUsage.properties.count.type, "number");
  assert.deepEqual(derived.components.schemas.KeyMeteringView.properties.rate_headroom, canonical.components.schemas.KeyMeteringView.properties.rate_headroom);
  assert.equal(derived.components.schemas.UnitCountView.properties.count.type, "string");
  assert.equal(derived.components.schemas.Error.properties.error.properties.code.enum, undefined);
  assert(Array.isArray(canonical.components.schemas.Error.properties.error.properties.code["x-busbar-known-values"]));
  assert.deepEqual(derived.components.schemas.Describe.properties.management.properties.reason.type, ["string", "null"]);
  assert.equal(Object.keys(derived.paths).length, 72);
  assert.equal(Object.keys(derived.components.schemas).length, 202);
  const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
  assert.equal(Object.values(derived.paths).flatMap(item => Object.keys(item)).filter(key => methods.has(key)).length, 86);
  const { bearerAuth } = canonical.components.securitySchemes;
  assert.equal(bearerAuth.type, "http");
  assert.equal(bearerAuth.scheme, "bearer");
  const publicProbes = new Set(["/healthz", "/livez", "/readyz"]);
  for (const path of publicProbes) {
    assert.ok(Object.hasOwn(canonical.paths, path), `${path} must exist`);
    assert.deepEqual(canonical.paths[path].get?.security, [], `GET ${path} must explicitly allow public access`);
  }
  for (const [path, item] of Object.entries(canonical.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!methods.has(method)) continue;
      if (method === "get" && publicProbes.has(path)) continue;
      const security = operation.security ?? canonical.security;
      assert.ok(security?.length && security.every(requirement => Object.hasOwn(requirement, "bearerAuth")),
        `${method.toUpperCase()} ${path} must require bearerAuth`);
    }
  }
  function countMarkers(value) {
    if (!value || typeof value !== "object") return 0;
    return (value["x-busbar-count-scale"] === 6 ? 1 : 0) + Object.values(value).reduce((sum, child) => sum + countMarkers(child), 0);
  }
  assert.equal(countMarkers(derived), 2);
  assert.equal(countMarkers(canonical), 2);
  derived.info.title = "generator may mutate its own input";
  assert.deepEqual(canonical, before);
});

test("generator input refuses operation or component references into omitted config forms", () => {
  const canonical = JSON.parse(readFileSync(canonicalPath));
  for (const ref of ["#/x-busbar-config-schemas/schema", "#/%78-busbar-config-schemas/schema"]) {
    const fromOperation = structuredClone(canonical);
    fromOperation.paths["/test"] = { get: { responses: { 200: { content: { "application/json": { schema: { $ref: ref } } } } } } };
    assert.throws(() => clientGeneratorInput(fromOperation), /referenced by a retained schema/);
    const fromComponent = structuredClone(canonical);
    fromComponent.components.schemas.Unsupported = { $ref: ref };
    assert.throws(() => clientGeneratorInput(fromComponent), /referenced by a retained schema/);
  }
});

test("exact plans resolve percent-encoded JSON Pointer references", () => {
  const specification = { components: { schemas: { "Foo Bar": { type: "object", properties: { n: { type: "integer", format: "uint64" } } }, "a/b~c": { type: "integer", format: "int64" } } } };
  assert.deepEqual(exactPlan({ $ref: "#/components/schemas/Foo%20Bar" }, specification).fields.n, { kind: "integer", format: "uint64" });
  assert.deepEqual(exactPlan({ $ref: "#/components/schemas/a~1b~0c" }, specification), { kind: "integer", format: "int64" });
  assert.throws(() => exactPlan({ $ref: "#/components/schemas/Missing" }, specification), /unresolved exact schema/);
});

test("exact plans keep exact fields reached through applicators on property-less objects", () => {
  const specification = { components: { schemas: { WithU64: { type: "object", properties: { n: { type: "integer", format: "uint64" } } } } } };
  const plan = exactPlan({ type: "object", allOf: [{ $ref: "#/components/schemas/WithU64" }] }, specification);
  assert.deepEqual(plan.fields?.n, { kind: "integer", format: "uint64" });
  assert.deepEqual(exactPlan({ type: "object" }, specification), { raw: true });
});

test("plan merge ignores prototype-polluting keys", () => {
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1},"fields":{"__proto__":{"polluted":true},"ok":{"raw":true}}}');
  const merged = merge({ fields: { a: { raw: true } } }, hostile);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal(Object.hasOwn(merged, "__proto__"), false);
  assert.equal(Object.hasOwn(merged, "constructor"), false);
  assert.equal(Object.hasOwn(merged, "prototype"), false);
  assert.equal(Object.hasOwn(merged.fields, "__proto__"), false);
  assert.deepEqual(Object.keys(merged.fields).sort(), ["a", "ok"]);
});

test("generator strips the retired admin scheme from root and operation security", () => {
  const canonical = JSON.parse(readFileSync(canonicalPath));
  canonical.components.securitySchemes.adminToken = { type: "apiKey", in: "header", name: "x-admin-token" };
  canonical.paths["/api/v1/admin/info"].get.security.unshift({ adminToken: [] });
  canonical.security = [{ adminToken: [] }, { bearerAuth: [] }];
  const derived = clientGeneratorInput(canonical);
  assert.deepEqual(derived.security, [{ bearerAuth: [] }]);
  assert.deepEqual(Object.keys(derived.components.securitySchemes), ["bearerAuth"]);
  assert.deepEqual(derived.paths["/api/v1/admin/info"].get.security, [{ bearerAuth: [] }]);
  assert(canonical.components.securitySchemes.adminToken);
  const sdk = readFileSync(new URL("../src/sdk.gen.ts", import.meta.url), "utf8");
  assert.match(sdk, /scheme:\s*['"]bearer['"]/);
  assert.doesNotMatch(sdk, /x-admin-token/);
});

test("generator widens repeatable string query parameters to accept string or string[]", () => {
  const canonical = JSON.parse(readFileSync(canonicalPath));
  const derived = clientGeneratorInput(canonical);
  const viewOp = derived.paths["/api/v1/admin/kinds/{kind}/instances/{id}/views/{view}"].get;
  const filterParam = viewOp.parameters.find(p => p.in === "query" && p.name === "filter");
  assert.ok(filterParam, "expected view filter query parameter");
  assert.deepEqual(filterParam.schema.anyOf.map(branch => branch.type), ["string", "array"]);
  assert.equal(filterParam.schema.anyOf[1].items.type, "string");
  const types = readFileSync(new URL("../src/types.gen.ts", import.meta.url), "utf8");
  assert.match(types, /filter\?:\s*(?:string\s*\|\s*Array<string>|Array<string>\s*\|\s*string);/);
});

test("generator input declares If-Match on every operation whose errors describe it", () => {
  const derived = clientGeneratorInput(JSON.parse(readFileSync(canonicalPath)));
  const describing = [];
  const missing = [];
  for (const [path, item] of Object.entries(derived.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!operation?.responses) continue;
      if (!["400", "409"].some(status => /\bIf-Match\b/.test(operation.responses[status]?.description ?? ""))) continue;
      describing.push(`${method} ${path}`);
      const declared = [...(item.parameters ?? []), ...(operation.parameters ?? [])]
        .filter(parameter => parameter.in === "header" && parameter.name === "If-Match");
      if (declared.length !== 1) missing.push(`${method} ${path}`);
    }
  }
  assert(describing.includes("delete /api/v1/admin/hooks/{name}"), "expected operations that describe If-Match");
  assert.deepEqual(missing, []);
});

test("hook attachment writes take the same optional If-Match parameter as the hook itself", () => {
  const derived = clientGeneratorInput(JSON.parse(readFileSync(canonicalPath)));
  const ifMatch = operation => operation.parameters.filter(parameter => parameter.name === "If-Match");
  for (const method of ["put", "delete"]) {
    const [standard] = ifMatch(derived.paths["/api/v1/admin/hooks/{name}"][method]);
    assert.equal(standard.required, false);
    assert.deepEqual(ifMatch(derived.paths["/api/v1/admin/hooks/{name}/attachments/{target}"][method]), [standard]);
  }
});

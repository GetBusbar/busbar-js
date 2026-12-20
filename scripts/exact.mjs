import assert from "node:assert/strict";

const INTEGER_FORMATS = ["uint64", "int64", "uint"];
const INTEGER_TOKEN_REPRESENTATION = "json-integer-token";

const EXACT_UINT64_PROPERTIES = {
  ConfigTreeView: ["config_generation", "config_version"],
  ViewPage: ["as_of"],
};

export function withExactConfigCounters(specification) {
  const schemas = specification.components?.schemas;
  if (!schemas) return specification;
  let updated;
  for (const [schemaName, names] of Object.entries(EXACT_UINT64_PROPERTIES)) {
    const schema = schemas[schemaName];
    if (!schema) continue;
    const properties = { ...schema.properties };
    for (const name of names) {
      const property = properties[name];
      assert.equal(property?.type, "integer", `expected an integer schema for ${schemaName}.${name}`);
      properties[name] = { ...property, format: "uint64" };
    }
    updated ??= { ...schemas };
    updated[schemaName] = { ...schema, properties };
  }
  if (!updated) return specification;
  return {
    ...specification,
    components: {
      ...specification.components,
      schemas: updated,
    },
  };
}

const UINT64_URL_PARAMETERS = {
  "/api/v1/admin/config/versions/{v}": ["path:v"],
  "/api/v1/admin/config/diff": ["query:from", "query:to"],
  "/api/v1/admin/audit/range": ["query:from", "query:to"],
  "/api/v1/admin/kinds/{kind}/instances/{id}/views/{view}": ["query:from_ms", "query:to_ms", "query:step_s"],
  "/api/v1/admin/records": ["query:from_ms", "query:to_ms"],
  "/api/v1/admin/records/stream": ["query:from_ms", "query:to_ms"],
};

export function exactUrlParameterSchema(method, path, parameter) {
  if (method !== "get" || !UINT64_URL_PARAMETERS[path]?.includes(`${parameter.in}:${parameter.name}`)) return;
  assert.equal(parameter.schema?.type, "integer", `expected an integer schema for ${path} ${parameter.name}`);
  return { ...parameter.schema, format: "uint64" };
}

export function exactScalar(schema) {
  const integer = schema?.type === "integer" || Array.isArray(schema?.type) && schema.type.includes("integer");
  const meta = schema?.["x-busbar-exact-number"] ?? (integer && INTEGER_FORMATS.includes(schema.format) ? { representation: INTEGER_TOKEN_REPRESENTATION, integer_format: schema.format } : undefined);
  if (!meta) return undefined;
  const nullable = schema.type?.includes?.("null") || schema.anyOf?.some(value => value.type === "null") || false;
  const representations = Array.isArray(meta.representation) ? meta.representation : [meta.representation];
  if (representations.includes("json-number-token")) {
    assert.equal(meta.scale, 6, "unsupported exact decimal scale");
    assert.equal(meta.mantissa_bits, 128, "unsupported exact decimal range");
    return { kind: "count", ...(representations.includes("decimal-string") ? { allowString: true } : {}), ...(nullable ? { nullable: true } : {}) };
  }
  assert.equal(meta.representation, INTEGER_TOKEN_REPRESENTATION, "unsupported exact number representation");
  const format = meta.integer_format ?? (meta.bits === 64 && meta.signed === false ? "uint64" : undefined);
  assert(INTEGER_FORMATS.includes(format), "unsupported exact integer format");
  return { kind: "integer", format, ...(nullable ? { nullable: true } : {}) };
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function merge(left, right) {
  if (!left) return right;
  if (!right) return left;
  if (typeof left !== "object" || typeof right !== "object") return left === right ? left : undefined;
  if (Object.keys(left).length === 0) return right;
  if (Object.keys(right).length === 0) return left;
  if (JSON.stringify(left) === JSON.stringify(right)) return left;
  if (left.kind || right.kind || left.alternatives || right.alternatives)
    return { alternatives: [...(left.alternatives ?? [left]), ...(right.alternatives ?? [right])] };
  const result = { ...left };
  for (const [key, value] of Object.entries(right)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (key === "fields") {
      result.fields = { ...left.fields };
      for (const [name, child] of Object.entries(value)) if (!UNSAFE_KEYS.has(name)) result.fields[name] = merge(result.fields[name], child);
    } else {
      const merged = merge(result[key], value);
      if (merged !== undefined) result[key] = merged;
      else delete result[key];
    }
  }
  return result;
}

export function exactPlan(schema, specification, active = new Set()) {
  if (schema === true) return { raw: true };
  if (!schema || typeof schema !== "object") return undefined;
  const scalar = exactScalar(schema);
  if (scalar) return scalar;
  if (schema.$ref) {
    assert(schema.$ref.startsWith("#/"), "only local exact schema references are supported");
    assert(!active.has(schema.$ref), "recursive exact schemas need explicit support");
    const target = decodeURIComponent(schema.$ref.slice(2)).split("/").reduce((value, key) => value?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], specification);
    assert(target, `unresolved exact schema ${schema.$ref}`);
    return exactPlan(target, specification, new Set(active).add(schema.$ref));
  }
  const descriptive = Object.keys(schema).every(key => ["description", "title", "default"].includes(key));
  const objectType = schema.type === "object" || (Array.isArray(schema.type) && schema.type.includes("object"));
  const freeObject = objectType && !schema.properties && !schema.allOf && !schema.anyOf && !schema.oneOf && (schema.additionalProperties === undefined || schema.additionalProperties === true || typeof schema.additionalProperties === "object" && Object.keys(schema.additionalProperties).length === 0);
  if (descriptive || freeObject) return { raw: true };
  const arrayType = schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array"));
  const freeArray = arrayType && schema.items === undefined && !schema.prefixItems && !schema.allOf && !schema.anyOf && !schema.oneOf;
  if (freeArray) return { items: { raw: true } };
  let plan = {};
  const properties = schema.properties && Object.entries(schema.properties);
  if (properties?.length) {
    plan.fields = Object.fromEntries(properties.map(
      ([name, node]) => [name, exactPlan(node, specification, active) ?? {}],
    ));
    if (objectType && schema.additionalProperties === undefined) plan.values = { raw: true };
  }
  for (const [field, keyword] of [["items", "items"], ["values", "additionalProperties"]]) {
    const child = exactPlan(schema[keyword], specification, active);
    if (child) plan[field] = child;
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"])
    for (const variant of schema[keyword] ?? []) plan = merge(plan, exactPlan(variant, specification, active)) ?? {};
  if (!Object.keys(plan).length) return undefined;
  if (schema.anyOf?.some(node => node.type === "null") || schema.oneOf?.some(node => node.type === "null")) plan.nullable = true;
  return plan;
}

function exactRootType(schema, specification, active = new Set()) {
  if (!schema || typeof schema !== "object") return undefined;
  if (schema.$ref) {
    if (!schema.$ref.startsWith("#/") || active.has(schema.$ref)) return undefined;
    const target = decodeURIComponent(schema.$ref.slice(2)).split("/").reduce((value, key) => value?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], specification);
    return target ? exactRootType(target, specification, new Set(active).add(schema.$ref)) : undefined;
  }
  let nullable = schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes("null"));
  const declaredTypes = new Set();
  const rawTypes = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  for (const t of rawTypes) if (t !== "null") declaredTypes.add(t);
  if (schema.properties || schema.additionalProperties !== undefined) declaredTypes.add("object");
  if (schema.items !== undefined || schema.prefixItems !== undefined) declaredTypes.add("array");
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    const variants = schema[keyword];
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      if (variant?.type === "null") {
        nullable = true;
        continue;
      }
      const child = exactRootType(variant, specification, active);
      if (!child) {
        if (keyword !== "allOf") return undefined;
        continue;
      }
      declaredTypes.add(child.type);
      if (child.nullable) nullable = true;
    }
  }
  if (declaredTypes.size !== 1) return undefined;
  const [only] = declaredTypes;
  if (only !== "object" && only !== "array") return undefined;
  return nullable ? { type: only, nullable: true } : { type: only };
}

export function exactOperations(specification) {
  assert.equal(specification["x-busbar-exact-numbers"]?.profile, "lossless-number-token-v1", "unsupported exact-number profile");
  specification = withExactConfigCounters(specification);
  const result = new Map();
  for (const [path, item] of Object.entries(specification.paths)) for (const method of ["get", "put", "post", "patch", "delete", "head", "options", "trace"]) {
    const operation = item[method];
    if (!operation) continue;
    const responses = {};
    const rootTypes = {};
    const bodylessStatuses = [];
    const jsonOrTextStatuses = [];
    const textErrorStatuses = [];
    const textSuccess = {};
    const streamStatuses = [];
    for (const [status, response] of Object.entries(operation.responses ?? {})) {
      const content = response.content ?? {};
      const json = content["application/json"];
      if (json) {
        responses[status] = exactPlan(json.schema, specification) ?? (/^2/.test(status) ? {} : { raw: true });
        if (/^2/.test(status) || status === "default") {
          const root = exactRootType(json.schema, specification);
          if (root) rootTypes[status] = root;
        }
      }
      const mediaTypes = Object.keys(content);
      if (!/^2\d\d$/.test(status)) {
        if (/^[45]\d\d$/.test(status) && mediaTypes.length === 1 && content["text/plain"]?.schema?.type === "string") {
          textErrorStatuses.push(Number(status));
        }
        continue;
      }
      if (!mediaTypes.length) bodylessStatuses.push(Number(status));
      else if (json && mediaTypes.some(type => type !== "application/json")) jsonOrTextStatuses.push(Number(status));
      else if (!json && Object.hasOwn(content, "text/event-stream")) streamStatuses.push(Number(status));
      else if (mediaTypes.length === 1 && Object.hasOwn(content, "text/plain")) {
        const schema = content["text/plain"].schema;
        textSuccess[status] = typeof schema?.const === "string" ? [schema.const]
          : schema?.enum?.filter(value => typeof value === "string") ?? null;
      }
    }
    const request = operation.requestBody?.content?.["application/json"]?.schema;
    const body = exactPlan(request, specification);
    const instanceEdit = Boolean(request?.oneOf?.some(branch => branch?.properties?.instance_edit));
    const parameters = {};
    let waitQuery = false;
    for (const node of [...(item.parameters ?? []), ...(operation.parameters ?? [])]) {
      if (!["path", "query"].includes(node.in)) continue;
      if (node.in === "query" && node.name === "wait") {
        // Audit documents its bounds in the description of the string parameter.
        waitQuery = node.schema?.type === "integer"
          ? {
              integer: true,
              ...(node.schema.minimum !== undefined ? { min: node.schema.minimum } : {}),
              ...(node.schema.maximum !== undefined ? { max: node.schema.maximum } : {}),
            }
          : method === "get" && path === "/api/v1/admin/audit" && node.schema?.type === "string"
            ? { min: 0, max: 30 }
            : true;
      }
      const plan = exactPlan(exactUrlParameterSchema(method, path, node) ?? node.schema, specification);
      if (plan) (parameters[node.in] ??= { fields: {} }).fields[node.name] = plan;
    }
    result.set(`${method.toUpperCase()} ${path}`, {
      responses,
      ...(Object.keys(rootTypes).length ? { rootTypes } : {}),
      ...(bodylessStatuses.length ? { bodylessStatuses } : {}),
      ...(jsonOrTextStatuses.length ? { jsonOrTextStatuses } : {}),
      ...(textErrorStatuses.length ? { textErrorStatuses } : {}),
      ...(Object.keys(textSuccess).length ? { textSuccess } : {}),
      ...(streamStatuses.length ? { streamStatuses } : {}),
      ...(waitQuery ? { waitQuery } : {}),
      ...(instanceEdit ? { instanceEdit } : {}),
      ...(request ? { jsonBody: true } : {}),
      ...(body ? { body } : {}),
      ...parameters,
    });
  }
  return result;
}

/** Browser types carry exact quantities as strings; canonical wire schemas remain untouched. */
export function browserExactSchemas(value) {
  if (!value || typeof value !== "object") return;
  const scalar = exactScalar(value);
  if (scalar) {
    value.type = scalar.nullable ? ["string", "null"] : "string";
    for (const key of ["format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "anyOf", "oneOf", "allOf"]) delete value[key];
  }
  if (value["x-busbar-extensible-enum"] === true) {
    const types = Array.isArray(value.type) ? value.type : [value.type];
    assert(types.includes("string") && types.every(type => type === "string" || type === "null"),
      "extensible enums require a string schema");
    delete value.enum;
  }
  for (const child of Object.values(value)) browserExactSchemas(child);
}

import assert from "node:assert/strict";
import { browserExactSchemas, exactUrlParameterSchema, withExactConfigCounters } from "./exact.mjs";

const FORM_EXTENSION = "x-busbar-config-schemas";
const HOOK_PATH = "/api/v1/admin/hooks/{name}";
const HOOK_ATTACHMENT_PATH = `${HOOK_PATH}/attachments/{target}`;

/** The pinned bundler resolves every $ref against the OpenAPI root, even inside extensions.
 * Config forms are a separate JSON Schema document with its own local $defs scope.
 * Keep that document in canonical openapi.json; omit this extension from codegen input.
 */
export function clientGeneratorInput(specification) {
  const { [FORM_EXTENSION]: forms, ...retained } = specification;
  const input = structuredClone(retained["x-busbar-exact-numbers"] ? withExactConfigCounters(retained) : retained);
  const limit = input.components?.schemas?.ConfigInputLimit;
  if (limit?.oneOf) {
    limit.oneOf = limit.oneOf.flatMap(branch => {
      if (!branch.properties?.budget || !branch.allOf) return [branch];
      // Lower the budget's conditional requirements for the TypeScript generator.
      const { allOf, properties, ...object } = branch;
      const { downgrade_to, on_exhaust, ...ordinary } = properties;
      return [
        { ...object, properties: { ...ordinary, on_exhaust: { const: "block" } } },
        {
          ...object,
          properties: { ...properties, on_exhaust: { const: "downgrade" } },
          required: [...object.required, "on_exhaust", "pool", "downgrade_to"],
        },
      ];
    });
  }
  if (Object.hasOwn(specification, FORM_EXTENSION)) {
    assert.equal(forms?.version, 1, "unsupported standalone config-form extension version");
    assert.equal(forms.context, "user_configuration", "unexpected config-form extension context");
    assert(forms.schema && typeof forms.schema === "object" && forms.schema.$defs,
      "config-form extension must contain its standalone schema and definitions");
    checkReferences(input);
  }
  function checkReferences(value) {
    if (!value || typeof value !== "object") return;
    if (typeof value.$ref === "string") {
      const fragment = decodeURIComponent(value.$ref.split("#", 2)[1] ?? "");
      assert(fragment !== `/${FORM_EXTENSION}` && !fragment.startsWith(`/${FORM_EXTENSION}/`),
        "OpenAPI generation cannot omit config forms referenced by a retained schema");
    }
    for (const child of Object.values(value)) checkReferences(child);
  }
  if (input.components?.securitySchemes) delete input.components.securitySchemes.adminToken;
  function stripRetiredAuth(node) {
    if (Array.isArray(node?.security)) {
      node.security = node.security.filter(requirement => !Object.hasOwn(requirement, "adminToken"));
    }
  }
  stripRetiredAuth(input);
  declareAttachmentPreconditions(input.paths);
  for (const item of Object.values(input.paths ?? {})) {
    for (const method of ["get", "put", "post", "patch", "delete", "head", "options", "trace"]) {
      const operation = item[method];
      stripRetiredAuth(operation);
      for (const parameter of operation?.parameters ?? []) {
        if (parameter?.in === "query" && /\brepeatable\b/i.test(parameter.description ?? "")) {
          if (parameter.schema?.type === "string") {
            // Repeatable query parameters accept a single string or an array of strings at runtime.
            parameter.schema = { anyOf: [parameter.schema, { type: "array", items: structuredClone(parameter.schema) }] };
          } else if (parameter.schema?.type === "array" && parameter.schema.items?.type === "string") {
            parameter.schema = { anyOf: [structuredClone(parameter.schema.items), parameter.schema] };
          }
        }
      }
      for (const [status, response] of Object.entries(operation?.responses ?? {})) {
        const content = response.content;
        const json = content?.["application/json"];
        if (!/^2\d\d$/.test(status) || !json?.schema) continue;
        const alternatives = Object.entries(content).filter(([type]) => type !== "application/json");
        if (!alternatives.length || !alternatives.every(([, media]) => media.schema?.type === "string")) continue;
        // The pinned generator picks one media type per status. Represent the
        // JSON and text alternatives together in its derived input.
        response.content = {
          "application/json": { ...json, schema: { anyOf: [json.schema, { type: "string" }] } },
        };
      }
    }
  }
  if (input["x-busbar-exact-numbers"]) {
    browserExactSchemas(input.components);
    browserExactSchemas(input.paths);
    for (const [path, item] of Object.entries(input.paths ?? {})) {
      for (const parameter of [...(item.parameters ?? []), ...(item.get?.parameters ?? [])]) {
        const schema = exactUrlParameterSchema("get", path, parameter);
        if (schema) parameter.schema = { anyOf: [schema, { type: "string" }] };
      }
    }
  }
  return input;
}

/** The pinned engine enforces If-Match on hook attachment writes and describes its 400 and 409
 * failures, but its schema omits the header parameter there. Reuse the hook's own definition;
 * a schema that already declares the parameter is left unchanged.
 */
function declareAttachmentPreconditions(paths) {
  const isIfMatch = parameter => parameter.in === "header" && parameter.name === "If-Match";
  for (const method of ["put", "delete"]) {
    const operation = paths?.[HOOK_ATTACHMENT_PATH]?.[method];
    if (!operation || operation.parameters?.some(isIfMatch)) continue;
    const standard = paths[HOOK_PATH]?.[method]?.parameters?.find(isIfMatch);
    assert(standard, `missing If-Match definition on ${method.toUpperCase()} ${HOOK_PATH}`);
    const parameters = operation.parameters ??= [];
    const firstHeader = parameters.findIndex(parameter => parameter.in === "header");
    parameters.splice(firstHeader < 0 ? parameters.length : firstHeader, 0, structuredClone(standard));
  }
}

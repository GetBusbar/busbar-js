import {
  getApiV1AdminAuditStream, getApiV1AdminInfo, getApiV1AdminKinds, getApiV1AdminRecordsStream,
  getApiV1AdminConfigTree, getMetrics, getMetricsHooks,
} from "../src";
import type { InfoView, KindsPage, ExactInteger, MetricsDocument } from "../src";
import { getApiV1AdminPlugins, getApiV1AdminPluginsByFileSchema } from "../src";
import type { PluginConfiguration, PluginConfigurationSection } from "../src";
import type { Client } from "@hey-api/client-fetch";

export async function linkedDiscoveryResponseTypes(): Promise<void> {
  const inventory = await getApiV1AdminPlugins({ query: { type: "plane" }, throwOnError: true });
  const ownership: PluginConfiguration | null | undefined = inventory.data.items[0]?.configuration;
  const schema = await getApiV1AdminPluginsByFileSchema({
    path: { file: "llm" }, query: { source: "linked_statement" }, throwOnError: true,
  });
  const schemaOwnership: PluginConfiguration | null | undefined = schema.data.configuration;
  const sections: PluginConfigurationSection[] | undefined = schemaOwnership?.sections;
  const complete: boolean | undefined = schemaOwnership?.input_schema_complete;
  void [ownership, schemaOwnership, sections, complete];
}

// Compile-time regressions for the generator/runtime response contract.
export async function responseTypes(): Promise<void> {
  const infoResult = await getApiV1AdminInfo({ throwOnError: true });
  const info: InfoView = infoResult.data;
  const kindsResult = await getApiV1AdminKinds({ throwOnError: true });
  const kinds: KindsPage = kindsResult.data;
  void info;
  void kinds;
}

export async function throwOnErrorResponseTypes(client: Client, shouldThrow: boolean): Promise<void> {
  const defaults = await getApiV1AdminInfo();
  const withClient = await getApiV1AdminInfo({ client });
  const inferred = await getApiV1AdminInfo({ client, throwOnError: true });
  const explicit = await getApiV1AdminInfo<true>({ client, throwOnError: true });
  const dynamic = await getApiV1AdminInfo({ throwOnError: shouldThrow });
  const explicitDynamic = await getApiV1AdminInfo<boolean>({ client, throwOnError: shouldThrow });
  const success: [InfoView, InfoView] = [inferred.data, explicit.data];
  const fallible: [
    Assert<Equal<typeof defaults.data, InfoView | undefined>>,
    Assert<Equal<typeof withClient.data, InfoView | undefined>>,
    Assert<Equal<typeof dynamic.data, InfoView | undefined>>,
    Assert<Equal<typeof explicitDynamic.data, InfoView | undefined>>,
  ] = [true, true, true, true];
  void [success, fallible, defaults.error, withClient.error];

  // @ts-expect-error Explicit true requires options.
  await getApiV1AdminInfo<true>();
  // @ts-expect-error Explicit true requires the flag at runtime.
  await getApiV1AdminInfo<true>({ client });
  // @ts-expect-error Explicit true cannot disable throwing.
  await getApiV1AdminInfo<true>({ client, throwOnError: false });
  // @ts-expect-error A type that includes true requires the flag.
  await getApiV1AdminInfo<boolean>({ client });
  // @ts-expect-error Required request options must also carry the flag.
  await postApiV1AdminKeys<true>({ body: { name: "example" } });
  // @ts-expect-error Stream options must also carry the flag.
  await getApiV1AdminAuditStream<true>({ parseAs: "stream" });
}

type Assert<T extends true> = T;
type IsAny<T> = 0 extends (1 & T) ? true : false;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type ConfigTreeData = Awaited<ReturnType<typeof getApiV1AdminConfigTree<true>>>["data"];
export type ConfigGenerationIsExact = Assert<Equal<ConfigTreeData["config_generation"], ExactInteger>>;
export type ConfigVersionIsExact = Assert<Equal<ConfigTreeData["config_version"], ExactInteger>>;
export type MetricsResponseIsNegotiated = Assert<
  Equal<Awaited<ReturnType<typeof getMetrics<true>>>["data"], MetricsDocument | string>
>;
export type HookMetricsResponseIsNegotiated = Assert<
  Equal<Awaited<ReturnType<typeof getMetricsHooks<true>>>["data"], MetricsDocument | string>
>;

export async function eventStreamResponseTypes(): Promise<void> {
  const audit = await getApiV1AdminAuditStream({ parseAs: "stream", throwOnError: true });
  const records = await getApiV1AdminRecordsStream({ parseAs: "stream", throwOnError: true });
  const streams: Array<ReadableStream<Uint8Array>> = [audit.data, records.data];
  void streams;
}
type InfoData = Awaited<ReturnType<typeof getApiV1AdminInfo>>["data"];
type InfoError = Awaited<ReturnType<typeof getApiV1AdminInfo<false>>>["error"];
type InfoParseAs = NonNullable<Parameters<typeof getApiV1AdminInfo>[0]>["parseAs"];
export type InfoRejectsStreamDecoding = Assert<"stream" extends InfoParseAs ? false : true>;
type AuditStreamParseAs = NonNullable<Parameters<typeof getApiV1AdminAuditStream>[0]>["parseAs"];
type RecordsStreamParseAs = NonNullable<Parameters<typeof getApiV1AdminRecordsStream>[0]>["parseAs"];
export type AuditStreamRejectsBufferedDecoding = Assert<Equal<AuditStreamParseAs, "auto" | "stream" | undefined>>;
export type RecordsStreamRejectsBufferedDecoding = Assert<Equal<RecordsStreamParseAs, "auto" | "stream" | undefined>>;
export type InfoErrorIsUnknown = Assert<Equal<InfoError, unknown>>;

export async function infoErrorCode(): Promise<string | undefined> {
  const { error } = await getApiV1AdminInfo();
  if (error !== undefined && typeof error !== "string") {
    // @ts-expect-error Error interceptors can return other primitives or null.
    const unchecked = () => "error" in error;
    void unchecked;
  }
  if (typeof error === "object" && error !== null) {
    // @ts-expect-error An arbitrary object need not have an error field.
    const unchecked = (): string | undefined => error.error?.code;
    void unchecked;
  }
  if (typeof error === "object" && error !== null && "error" in error) {
    const detail = error.error;
    if (detail && typeof detail === "object" && "code" in detail && typeof detail.code === "string") {
      return detail.code;
    }
  }
}

export type InfoResponseRemainsTyped = Assert<
  IsAny<InfoData> extends true ? false : unknown extends InfoData ? false : true
>;

type KindListData = NonNullable<Awaited<ReturnType<typeof getApiV1AdminKinds>>["data"]>;
type ListedKind = KindListData["items"][number];
export type KindsListIncludesInstanceCounts = Assert<
  IsAny<ListedKind> extends true ? false : ListedKind extends { instance_count: number } ? true : false
>;

import {
  postApiV1AdminKeys,
  postApiV1AdminKeysByIdRotate,
  getApiV1AdminHooksByNameStatus,
} from "../src";
import type { CreatedKeyView, HookDesiredStatus, KeyView, RotatedKeyView } from "../src";

type PlaneGrant = Array<string> | null | undefined;
export type KeyGrantReadback = Assert<Equal<KeyView["allowed_model"], PlaneGrant>>;
export type CreatedKeyGrantReadback = Assert<Equal<CreatedKeyView["allowed_model"], PlaneGrant>>;
export type RotatedKeyGrantReadback = Assert<Equal<RotatedKeyView["allowed_model"], PlaneGrant>>;

export async function currentResponseTypes(): Promise<void> {
  const created = await postApiV1AdminKeys({ body: { name: "example" }, throwOnError: true });
  const token: string = created.data.token;
  const expiry: ExactInteger = created.data.expires_at;
  const group: string | null = created.data.group;
  const rotated = await postApiV1AdminKeysByIdRotate({ path: { id: "example" }, throwOnError: true });
  const rotatedToken: string | null | undefined = rotated.data.token;
  const legacySecret: string | null | undefined = rotated.data.secret;
  const status = await getApiV1AdminHooksByNameStatus({ path: { name: "example" }, throwOnError: true });
  const keys: string[] = status.data.desired.settings_keys;
  const reportedKeys: string[] | null | undefined = status.data.reported?.settings_keys;
  // @ts-expect-error Ungrouped key responses carry null.
  const onlyString: string = created.data.group;
  void [token, expiry, group, rotatedToken, legacySecret, keys, reportedKeys, onlyString];
}

type DeclaredProperties<T> = { [K in keyof T as string extends K ? never : K]: T[K] };
export type MintDoesNotPromiseLegacySecret = Assert<
  "secret" extends keyof DeclaredProperties<CreatedKeyView> ? false : true
>;
export type HookReadsDoNotExposeSettings = Assert<"settings" extends keyof HookDesiredStatus ? false : true>;

import { putApiV1AdminHooksByName, patchApiV1AdminHooksByNameSettings } from "../src";

export async function namedMutationResponseTypes(): Promise<void> {
  const replaced = await putApiV1AdminHooksByName({
    path: { name: "example" },
    body: { config: { kind: "tap", module: "example" } },
    throwOnError: true,
  });
  const replacedTimeout: ExactInteger = replaced.data.timeout_ms;
  const patched = await patchApiV1AdminHooksByNameSettings({
    path: { name: "example" },
    body: { settings: {} },
    throwOnError: true,
  });
  const patchedKeys: string[] = patched.data.settings_keys;
  void [replacedTimeout, patchedKeys];
}

import { putApiV1AdminConfigSettings } from "../src";
import type { ConfigInputLimit, PatchSettingsReq, PutApiV1AdminConfigSettingsData } from "../src";

export async function instanceEditHeaderTypes(client: Client): Promise<void> {
  const body = { instance_edit: { kind: "hook", id: "h", target_revision: "1", edit: {} } };
  const headers = { "If-Match": '"7"', "Idempotency-Key": "k1" };
  const url = "/api/v1/admin/config/settings";
  const request: PutApiV1AdminConfigSettingsData = { url, body, headers };
  // @ts-expect-error A complete instance edit request requires both headers.
  const missingHeaders: PutApiV1AdminConfigSettingsData = { url, body };
  void [request, missingHeaders];

  await putApiV1AdminConfigSettings({ body, headers });
  await putApiV1AdminConfigSettings({ client, body });
  await putApiV1AdminConfigSettings({ client, body, headers: { "Idempotency-Key": "k1" }, throwOnError: true });
  // @ts-expect-error Without client defaults both headers are required.
  await putApiV1AdminConfigSettings({ body });
  // @ts-expect-error Missing If-Match.
  await putApiV1AdminConfigSettings({ body, headers: { "Idempotency-Key": "k1" } });
  // @ts-expect-error Missing Idempotency-Key.
  await putApiV1AdminConfigSettings({ body, headers: { "If-Match": '"7"' } });
  // @ts-expect-error An instance edit cannot also patch the document.
  await putApiV1AdminConfigSettings({ body: { ...body, document_patch: {} }, headers });
}

export async function exclusiveSettingsRequestTypes(): Promise<void> {
  const path = { name: "example" };
  await patchApiV1AdminHooksByNameSettings({ path, body: { settings: {} } });
  await patchApiV1AdminHooksByNameSettings({ path, body: { edit: {} } });
  // @ts-expect-error A hook request must choose replacement or edit.
  await patchApiV1AdminHooksByNameSettings({ path, body: { settings: {}, edit: {} } });
  await putApiV1AdminConfigSettings({ body: { listen: "127.0.0.1:8080" } });
  await putApiV1AdminConfigSettings({ body: { document_patch: {} } });
  // @ts-expect-error Typed sections and document patches are separate modes.
  await putApiV1AdminConfigSettings({ body: { listen: "127.0.0.1:8080", document_patch: {} } });

  const settings: PatchSettingsReq = { edit: {} };
  const limit: ConfigInputLimit = { per: "day", requests: "1" };
  // @ts-expect-error The shared settings schema also requires a single mode.
  const mixedSettings: PatchSettingsReq = { settings: {}, edit: {} };
  // @ts-expect-error A limit selects exactly one metric.
  const mixedLimit: ConfigInputLimit = { per: "day", requests: "1", tokens: "2" };
  void [settings, limit, mixedSettings, mixedLimit];
}

export function budgetLimitTypes(): void {
  const block: ConfigInputLimit = { budget: "100", per: "day", on_exhaust: "block" };
  const downgrade: ConfigInputLimit = { budget: "100", per: "day", on_exhaust: "downgrade", pool: "fallback", downgrade_to: "cheap" };
  // @ts-expect-error A downgrade requires both a pool and a target.
  const missingPoolAndTarget: ConfigInputLimit = { budget: "100", per: "day", on_exhaust: "downgrade" };
  // @ts-expect-error A pool alone does not supply the downgrade target.
  const missingTarget: ConfigInputLimit = { budget: "100", per: "day", on_exhaust: "downgrade", pool: "p" };
  // @ts-expect-error A downgrade target alone does not supply the pool.
  const missingPool: ConfigInputLimit = { budget: "100", per: "day", on_exhaust: "downgrade", downgrade_to: "cheap" };
  // @ts-expect-error A downgrade target requires downgrade mode.
  const missingMode: ConfigInputLimit = { budget: "100", per: "day", downgrade_to: "cheap" };
  // @ts-expect-error Blocking cannot specify a downgrade target.
  const blockWithTarget: ConfigInputLimit = { budget: "100", per: "day", on_exhaust: "block", downgrade_to: "cheap" };
  void [block, downgrade, missingPoolAndTarget, missingTarget, missingPool, missingMode, blockWithTarget];
}

// Both declared mutation response arms carry the same exact u64 generation.
export async function configurationMutationVersionType(): Promise<void> {
  const result = await putApiV1AdminConfigSettings({
    body: { document_patch: { set: { "/limits/request_body_max_bytes": 5000123 } } },
    throwOnError: true,
  });
  const version: ExactInteger = result.data.config_version;
  void version;
}

import { getApiV1AdminUsage } from "../src";
import type { ObservationUsageView, UsageView } from "../src";

export async function observationUsageResponseTypes(): Promise<void> {
  const result = await getApiV1AdminUsage({ throwOnError: true });
  const observations: ObservationUsageView[] | undefined = result.data.observations;
  const count: string | undefined = observations?.[0]?.counts.duration;
  const micros: string | undefined = observations?.[0]?.spend_micros;
  const epoch: string | undefined = observations?.[0]?.accounting_time;
  void [observations, count, micros, epoch];
}

export type ObservationCountsUseStrings = Assert<ObservationUsageView["counts"][string] extends string ? true : false>;
export type ObservationSpendUsesStrings = Assert<ObservationUsageView["spend_micros"] extends string ? true : false>;
export type ObservationTimeUsesStrings = Assert<ObservationUsageView["accounting_time"] extends string ? true : false>;
export type ObservationsRemainOptional = Assert<undefined extends UsageView["observations"] ? true : false>;

import type {
  GetApiV1AdminAuditRangeData,
  GetApiV1AdminConfigDiffData,
  GetApiV1AdminConfigVersionsByVData,
  GetApiV1AdminKindsByKindInstancesByIdViewsByViewData,
  GetApiV1AdminRecordsData,
  GetApiV1AdminRecordsStreamData,
} from "../src";

type IsExactIntegerInput<T> = IsAny<T> extends true ? false
  : [T] extends [number | ExactInteger] ? [number | ExactInteger] extends [T] ? true : false : false;

export type AdminUrlParametersAcceptExactIntegers = [
  Assert<IsExactIntegerInput<GetApiV1AdminConfigVersionsByVData["path"]["v"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminConfigDiffData["query"]["from"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminConfigDiffData["query"]["to"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminAuditRangeData["query"]["from"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminAuditRangeData["query"]["to"]>>,
  Assert<IsExactIntegerInput<NonNullable<NonNullable<GetApiV1AdminRecordsData["query"]>["from_ms"]>>>,
  Assert<IsExactIntegerInput<NonNullable<NonNullable<GetApiV1AdminRecordsStreamData["query"]>["to_ms"]>>>,
  Assert<IsExactIntegerInput<NonNullable<NonNullable<GetApiV1AdminKindsByKindInstancesByIdViewsByViewData["query"]>["step_s"]>>>,
];

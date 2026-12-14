import { getApiV1AdminInfo, getApiV1AdminPools } from "../src";
import type { InfoView, PoolListView, ExactInteger } from "../src";
import { getApiV1AdminPlugins, getApiV1AdminPluginsByFileSchema } from "../src";
import type { PluginConfiguration, PluginConfigurationSection } from "../src";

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
  const poolsResult = await getApiV1AdminPools({ throwOnError: true });
  const pools: PoolListView = poolsResult.data;
  void info;
  void pools;
}

type Assert<T extends true> = T;
type IsAny<T> = 0 extends (1 & T) ? true : false;
type InfoData = Awaited<ReturnType<typeof getApiV1AdminInfo>>["data"];
type InfoError = NonNullable<Awaited<ReturnType<typeof getApiV1AdminInfo<false>>>["error"]>;
type InfoParseAs = NonNullable<Parameters<typeof getApiV1AdminInfo>[0]>["parseAs"];
export type InfoRejectsStreamDecoding = Assert<"stream" extends InfoParseAs ? false : true>;
export type InfoErrorIncludesFallbacks = Assert<
  string extends InfoError ? Record<string, never> extends InfoError ? true : false : false
>;

export async function infoErrorCode(): Promise<string | undefined> {
  const { error } = await getApiV1AdminInfo();
  if (error && typeof error === "object") return error.error?.code;
}

export type InfoResponseRemainsTyped = Assert<
  IsAny<InfoData> extends true ? false : unknown extends InfoData ? false : true
>;

// detail=true can return live member status through the same list operation.
type PoolListData = NonNullable<Awaited<ReturnType<typeof getApiV1AdminPools>>["data"]>;
type ListedPoolMember = PoolListData["items"][number]["members"][number];
export type PoolListIncludesLiveMembers = Assert<
  IsAny<ListedPoolMember> extends true ? false
    : Extract<ListedPoolMember, { usable: boolean }> extends never ? false : true
>;

import {
  postApiV1AdminKeys,
  postApiV1AdminKeysByIdRotate,
  getApiV1AdminHooksByNameStatus,
} from "../src";
import type { CreatedKeyView, HookDesiredStatus } from "../src";

export async function currentResponseTypes(): Promise<void> {
  const created = await postApiV1AdminKeys({ body: { name: "example" }, throwOnError: true });
  const token: string = created.data.token;
  const expiry: ExactInteger = created.data.expires_at;
  const pools: string[] | null = created.data.allowed_pools;
  const rotated = await postApiV1AdminKeysByIdRotate({ path: { id: "example" }, throwOnError: true });
  const rotatedToken: string | null | undefined = rotated.data.token;
  const legacySecret: string | null | undefined = rotated.data.secret;
  const status = await getApiV1AdminHooksByNameStatus({ path: { name: "example" }, throwOnError: true });
  const keys: string[] = status.data.desired.settings_keys;
  const reportedKeys: string[] | null | undefined = status.data.reported?.settings_keys;
  // @ts-expect-error Valid unrestricted key responses carry null.
  const onlyArray: string[] = created.data.allowed_pools;
  void [token, expiry, pools, rotatedToken, legacySecret, keys, reportedKeys, onlyArray];
}

export type MintDoesNotPromiseLegacySecret = Assert<"secret" extends keyof CreatedKeyView ? false : true>;
export type HookReadsDoNotExposeSettings = Assert<"settings" extends keyof HookDesiredStatus ? false : true>;

import {
  putApiV1AdminExportByName,
  patchApiV1AdminExportByNameSettings,
} from "../src";

export async function namedMutationResponseTypes(): Promise<void> {
  const replaced = await putApiV1AdminExportByName({
    path: { name: "events" },
    body: { module: "file", settings: {} },
    throwOnError: true,
  });
  const replacedPending: string[] | undefined = replaced.data.reload_to_apply;
  const replacedNote: string | null | undefined = replaced.data.note;
  const patched = await patchApiV1AdminExportByNameSettings({
    path: { name: "events" },
    body: { settings: {} },
    throwOnError: true,
  });
  const patchedPending: string[] | undefined = patched.data.reload_to_apply;
  const patchedNote: string | null | undefined = patched.data.note;
  void [replacedPending, replacedNote, patchedPending, patchedNote];
}

import { putApiV1AdminConfigSettings } from "../src";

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
} from "../src";

type IsExactIntegerInput<T> = IsAny<T> extends true ? false
  : [T] extends [number | ExactInteger] ? [number | ExactInteger] extends [T] ? true : false : false;

export type AdminUrlParametersAcceptExactIntegers = [
  Assert<IsExactIntegerInput<GetApiV1AdminConfigVersionsByVData["path"]["v"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminConfigDiffData["query"]["from"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminConfigDiffData["query"]["to"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminAuditRangeData["query"]["from"]>>,
  Assert<IsExactIntegerInput<GetApiV1AdminAuditRangeData["query"]["to"]>>,
];

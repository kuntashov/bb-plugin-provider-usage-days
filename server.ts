import { randomUUID } from "node:crypto";
import { registerNaparnikSource } from "./naparnik-source.js";
import { naparnikId, naparnikName } from "./naparnik-contract.js";
import {
  normalizeUsageMeasurement,
  selectUsageResources,
} from "./usage-normalization.js";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod/mini";
import {
  usageSnapshotSchema,
  type ProviderUsage,
  type UsageMachine,
  type UsageProvider,
  type UsageSnapshot,
} from "./usage-schema.js";

import {
  usageListMethod,
  usageFetchMethod,
  resetCreditsSchema,
  type UsageResourceList,
  type UsageMeasurement,
  usageSourceRpcContract,
  type UsageResource as Resource,
} from "./usage-source-contract.js";

interface SourceResult {
  pluginId: string;
  label: string | null;
  resources: UsageResourceList["resources"];
  error: string | null;
}

const TINT_COLOR_PATTERN =
  /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([-+.%\w\s,/]*\)|[a-z]{3,20})$/iu;

export const providerUsageRpcContract = defineRpcContract({
  getResetCredits: {
    input: z.strictObject({ requestId: z.string().check(z.minLength(1)) }),
    output: resetCreditsSchema.nullable(),
  },
  getUsage: {
    input: z.strictObject({
      force: z.boolean(),
      machineIds: z.nullable(z.array(z.string().check(z.minLength(1)))),
      providerIds: z.array(z.string().check(z.minLength(1))),
      maxAgeMs: z.number().check(z.int(), z.nonnegative()),
    }),
    output: usageSnapshotSchema,
  },
});

export type UsageRequest = z.infer<
  typeof providerUsageRpcContract.getUsage.input
>;
function normalizedTint(
  tint: { light: string; dark: string } | undefined,
): { light: string; dark: string } | null {
  if (
    tint === undefined ||
    !TINT_COLOR_PATTERN.test(tint.light.trim()) ||
    !TINT_COLOR_PATTERN.test(tint.dark.trim())
  ) {
    return null;
  }
  return { light: tint.light.trim(), dark: tint.dark.trim() };
}

function normalizedUsage(
  usage: Resource["usage"] | undefined,
): ProviderUsage | null {
  if (usage === undefined) return null;
  switch (usage.status) {
    case "ok":
      return {
        status: "ok",
        accountEmail: usage.accountEmail || null,
        planLabel: usage.planLabel || null,
        windows: usage.windows.map((window) => ({
          label: window.label,
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt || null,
          cost: window.cost ?? null,
        })),
      };
    case "not_installed":
      return { status: "not_installed" };
    case "unauthenticated":
      return { status: "unauthenticated" };
    case "expired":
      return { status: "expired" };
    case "error":
      return {
        status: "error",
        message: usage.message || "Usage could not be collected.",
      };
  }
}

type Provider = Awaited<
  ReturnType<BbPluginApi["sdk"]["providers"]["list"]>
>[number];

function normalizedProvider(
  provider: Pick<
    Provider,
    "id" | "displayName" | "logoUrl" | "icon" | "strings"
  >,
  usage: Resource["usage"] | undefined,
): UsageProvider {
  return {
    id: provider.id,
    providerId: provider.id,
    accountLabel: null,
    displayName: provider.displayName,
    logoUrl: provider.logoUrl,
    icon: provider.icon ?? null,
    strings: { iconTint: normalizedTint(provider.strings?.iconTint) },
    signInHint:
      provider.strings?.signInHint ??
      "Sign in to " + provider.displayName + ", then reload usage.",
    expiredHint:
      provider.strings?.expiredHint ??
      "Your " +
        provider.displayName +
        " session expired. Sign in again, then reload usage.",
    usage: normalizedUsage(usage),
  };
}

function resourceProvider(
  resource: UsageResourceList["resources"][number],
  measurement: UsageMeasurement | undefined,
  pluginId: string,
  providers: Provider[],
): UsageProvider {
  const metadata = providers.find(
    (provider) => provider.id === resource.providerId,
  );
  return {
    ...normalizedProvider(
      metadata ?? {
        id: resource.providerId,
        displayName:
          resource.providerId === naparnikId
            ? naparnikName
            : resource.providerId,
        logoUrl: null,
      },
      measurement?.usage,
    ),
    ...(resource.scope.kind === "shared"
      ? {
          signInHint:
            "Sign in to this account in the source plugin’s settings, then reload usage.",
          expiredHint:
            "This account’s session expired. Sign in again in the source plugin’s settings, then reload usage.",
        }
      : {}),
    ...(resource.providerId === naparnikId
      ? {
          signInHint:
            "Connect your 1C account in the local Naparnik Relay panel.",
        }
      : {}),
    id: `${pluginId}:${resource.id}`,
    resetCredits: measurement?.resetCredits ?? null,
    accountLabel:
      resource.scope.kind === "shared"
        ? (measurement?.usage.accountEmail ?? resource.label)
        : null,
  };
}

export default function providerUsagePlugin(bb: BbPluginApi): void {
  const host = registerNaparnikSource(bb);
  const inventories = new Map<string, SourceResult>();
  type ResetRequest = {
    id: string;
    hostId: string;
    accountKey: string;
    accountEmail: string;
    result?: Promise<NonNullable<UsageMeasurement["resetCredits"]> | null>;
  };
  const measurements = new Map<
    string,
    { value: UsageMeasurement; loadedAt: number; reset?: ResetRequest }
  >();
  const failures = new Set<string>();
  const pending = new Map<
    string,
    { force: boolean; promise: Promise<UsageMeasurement> }
  >();
  const keyOf = (pluginId: string, resourceId: string) =>
    JSON.stringify([pluginId, resourceId]);
  const fetchResource = async (
    pluginId: string,
    resource: SourceResult["resources"][number],
    force: boolean,
  ): Promise<UsageMeasurement> => {
    const resourceId = resource.id;
    const key = keyOf(pluginId, resourceId);
    const running = pending.get(key);
    if (running) {
      if (!force || running.force) return running.promise;
      await running.promise.catch(() => undefined);
      return fetchResource(pluginId, resource, force);
    }
    const promise = bb.sdk.plugins
      .callRpc({
        pluginId,
        method: usageFetchMethod,
        input: { resourceId, refresh: force },
        outputSchema: usageSourceRpcContract[usageFetchMethod].output,
        signal: AbortSignal.timeout(45_000),
      })
      .then(async (raw) => {
        const value = normalizeUsageMeasurement(raw);
        const { usage } = value;
        if (
          pluginId === "provider-acp" && resource.providerId === "acp-grok" &&
          resource.scope.kind === "host" && usage.status === "ok" &&
          usage.planLabel === "Ultra"
        ) {
          const monthly = usage.windows.find((w) => w.label === "Monthly usage");
          if (monthly && usage.accountEmail && monthly.resetsAt) {
            const { grok, other } = await host.call(
              "readGrokUsage",
              { accountEmail: usage.accountEmail, resetsAt: monthly.resetsAt },
              { hostId: resource.scope.hostId, timeoutMs: 12_000 },
            );
            usage.windows = usage.windows.flatMap((w) => w === monthly ? [
              { ...w, id: "grok-models", label: "Grok Models", usedPercent: Math.round(grok) },
              { ...w, id: "other-models", label: "Other Models", usedPercent: Math.round(other) },
            ] : [w]);
          }
        }
        if (
          value.usage.status === "error" &&
          (pluginId !== bb.pluginId ||
            measurements.get(key)?.value.usage.status === "ok")
        )
          throw new Error("Usage could not be refreshed.");
        const reset = pluginId === "provider-codex" &&
          resource.providerId === "codex" && resource.scope.kind === "host" &&
          value.usage.status === "ok" && value.resetCredits == null &&
          value.accountKey?.startsWith("openai:chatgpt:") && value.usage.accountEmail &&
          (!resource.accountKey || resource.accountKey === value.accountKey)
          ? {
              id: randomUUID(), hostId: resource.scope.hostId,
              accountKey: value.accountKey, accountEmail: value.usage.accountEmail,
            }
          : undefined;
        measurements.set(key, { value, loadedAt: Date.now(), reset });
        failures.delete(key);
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, { force, promise });
    return promise;
  };
  const readUsage = async (request: UsageRequest): Promise<UsageSnapshot> => {
    const hostId = request.machineIds?.find((id) => !id.startsWith("source:"));
    const [hosts, sources, providers, config] = await Promise.all([
      bb.sdk.hosts
        .list()
        .then((hosts) => hosts.filter((host) => host.type !== "ephemeral")),
      bb.sdk.plugins.experimental_discoverRpc({ method: usageListMethod }),
      bb.sdk.providers
        .list(
          hostId === undefined
            ? { capability: "usage" }
            : { capability: "usage", hostId },
        )
        .catch(() => []),
      bb.sdk.system.config().catch(() => null),
    ]);
    hosts.sort(
      (a, b) =>
        Number(b.id === config?.primaryHostId) -
        Number(a.id === config?.primaryHostId),
    );
    for (const id of inventories.keys())
      if (!sources.some((source) => source.pluginId === id))
        inventories.delete(id);
    for (let offset = 0; offset < sources.length; offset += 3) {
      await Promise.all(
        sources.slice(offset, offset + 3).map(async (source) => {
          try {
            const inventory = await bb.sdk.plugins.callRpc({
              pluginId: source.pluginId,
              method: usageListMethod,
              input: {},
              outputSchema: usageSourceRpcContract[usageListMethod].output,
              signal: AbortSignal.timeout(45_000),
            });
            inventories.set(source.pluginId, {
              pluginId: source.pluginId,
              label: inventory.label ?? null,
              // BB 0.52 can still advertise custom Cursor agents without
              // a usage collector. Only Grok Build reports this quota.
              resources: inventory.resources.filter(
                ({ providerId }) =>
                  source.pluginId !== "provider-acp" ||
                  !/^acp-cursor(?:-|$)/u.test(providerId),
              ),
              error: null,
            });
          } catch {
            const previous = inventories.get(source.pluginId);
            inventories.set(source.pluginId, {
              pluginId: source.pluginId,
              label: previous?.label ?? null,
              resources: previous?.resources ?? [],
              error: "Usage resources could not be listed.",
            });
          }
        }),
      );
    }
    const keys = new Set<string>();
    for (const source of inventories.values()) {
      for (const resource of source.resources) {
        const key = keyOf(source.pluginId, resource.id);
        keys.add(key);
        const cached = measurements.get(key);
        if (source.pluginId === "provider-codex" && cached && resource.accountKey &&
            resource.accountKey !== cached.value.accountKey) {
          measurements.delete(key);
          failures.delete(key);
        }
      }
    }
    for (const key of measurements.keys())
      if (!keys.has(key)) {
        measurements.delete(key);
        failures.delete(key);
      }
    const selected = [...inventories.values()].flatMap((source) =>
      source.resources
        .filter((resource) => {
          const machineId =
            resource.scope.kind === "shared"
              ? `source:${source.pluginId}`
              : resource.scope.hostId;
          return (
            request.providerIds.includes(resource.providerId) &&
            (request.machineIds === null ||
              request.machineIds.includes(machineId)) &&
            (resource.scope.kind === "shared" ||
              hosts.some(
                (host) =>
                  resource.scope.kind === "host" &&
                  host.id === resource.scope.hostId &&
                  host.status === "connected",
              ))
          );
        })
        .map((resource) => ({ source, resource })),
    );
    for (let offset = 0; offset < selected.length; offset += 3) {
      await Promise.all(
        selected.slice(offset, offset + 3).map(async ({ source, resource }) => {
          const key = keyOf(source.pluginId, resource.id);
          const cached = measurements.get(key);
          if (
            !request.force &&
            cached &&
            cached.value.usage.status !== "error" &&
            Date.now() - cached.loadedAt < request.maxAgeMs
          )
            return;
          try {
            await fetchResource(source.pluginId, resource, request.force);
          } catch {
            failures.add(key);
          }
        }),
      );
    }
    const machines: UsageMachine[] = hosts.map((host) => ({
      id: host.id,
      displayName: host.name,
      status: host.status,
      providers: [],
      error: null,
    }));
    const candidates: Array<{
      source: SourceResult;
      resource: UsageResourceList["resources"][number];
      machineId: string;
    }> = [];
    for (const source of inventories.values()) {
      const hasShared =
        source.label !== null ||
        source.resources.some((resource) => resource.scope.kind === "shared");
      if (hasShared || (source.error !== null && source.resources.length === 0))
        machines.push({
          id: `source:${source.pluginId}`,
          displayName:
            source.label ??
            sources.find((item) => item.pluginId === source.pluginId)
              ?.displayName ??
            source.pluginId,
          status: "connected",
          providers: [],
          error: source.error,
        });
      for (const resource of source.resources) {
        const machineId =
          resource.scope.kind === "shared"
            ? `source:${source.pluginId}`
            : resource.scope.hostId;
        candidates.push({ source, resource, machineId });
      }
    }
    for (const machine of machines) {
      const visible = selectUsageResources(
        candidates.filter((candidate) => candidate.machineId === machine.id),
        ({ source, resource }) => ({
          ...resource,
          accountKey: measurements.has(keyOf(source.pluginId, resource.id))
            ? measurements.get(keyOf(source.pluginId, resource.id))!.value
                .accountKey
            : resource.accountKey,
        }),
      );
      for (const { source, resource } of visible) {
        const key = keyOf(source.pluginId, resource.id);
        const cached = measurements.get(key);
        const provider = resourceProvider(resource, cached?.value, source.pluginId, providers);
        if (cached?.reset && !failures.has(key) && resource.scope.kind === "host" &&
            resource.scope.hostId === cached.reset.hostId && machine.status === "connected")
          provider.resetRequestId = cached.reset.id;
        if (failures.has(key)) provider.refreshError = "Usage could not be refreshed.";
        machine.providers.push(provider);
        if (source.error !== null || failures.has(key))
          machine.error = "Some usage could not be refreshed.";
      }
    }
    const providerOrder = new Map(
      providers.map((provider, index) => [provider.id, index]),
    );
    for (const machine of machines)
      machine.providers.sort(
        (a, b) =>
          (providerOrder.get(a.providerId) ?? Number.MAX_SAFE_INTEGER) -
          (providerOrder.get(b.providerId) ?? Number.MAX_SAFE_INTEGER),
      );
    return { machines };
  };
  bb.rpc.register(providerUsageRpcContract, {
    getUsage: readUsage,
    async getResetCredits({ requestId }) {
      // Only a current provider measurement can select a host and account.
      for (const [key, entry] of measurements) {
        const reset = entry.reset;
        if (!reset || reset.id !== requestId || failures.has(key)) continue;
        const { hostId, accountKey, accountEmail } = reset;
        reset.result ??= host.call(
          "readCodexCredits", { accountKey, accountEmail }, { hostId, timeoutMs: 12_000 },
        ).catch(() => ({ status: "error" as const, message: "Could not refresh reset credits." }));
        const result = await reset.result;
        return measurements.get(key) === entry && !failures.has(key) ? result : null;
      }
      return null;
    },
  });
  const markDirty = () => {
    for (const value of measurements.values()) value.loadedAt = 0;
  };
  bb.events.on("thread.idle", markDirty);
  bb.events.on("thread.failed", markDirty);
}

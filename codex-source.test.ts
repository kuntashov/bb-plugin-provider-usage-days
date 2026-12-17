import { expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import { usageListMethod } from "./usage-source-contract.js";
import type { UsageSnapshot } from "./usage-schema.js";

const credits = { status: "ok", availableCount: 0, credits: [] };
const member = { accountKey: "openai:chatgpt:w", accountEmail: "a@example.org" };

function setup(pluginId = "provider-codex", shared = false) {
  const local = vi.fn(async () => credits);
  const state = {
    key: member.accountKey as string | null,
    email: member.accountEmail as string | null,
    native: undefined as unknown,
    status: "ok",
  };
  const host = createFakePluginHost({
    pluginId: "provider-usage-days",
    experimental_callHostRpc: local,
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: { list: async () => [makeHostResponse({ id: "host", status: "connected" })] },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId, displayName: "Codex", method: usageListMethod }],
        callRpc: async ({ method }) => method === usageListMethod
          ? { resources: [{
              id: "resource", providerId: "codex", label: "Codex", accountKey: state.key,
              scope: shared ? { kind: "shared" } : { kind: "host", hostId: "host", hostName: "office" },
            }] }
          : {
              observedAt: 123, accountKey: state.key,
              ...(state.native === undefined ? {} : { resetCredits: state.native }),
              usage: { status: state.status, accountEmail: state.email, planLabel: null, windows: [] },
            },
      },
    },
  });
  plugin(host.bb);
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const usage = async (force = true) => {
    const snapshot = await call("getUsage", {
      machineIds: null, providerIds: ["codex"], force, maxAgeMs: 60_000,
    }) as UsageSnapshot;
    return snapshot.machines.flatMap((m) => m.providers)[0]!;
  };
  const resets = (requestId: string) => call("getResetCredits", { requestId });
  return { local, state, usage, resets, dispose: () => host.harness.lifecycle.dispose() };
}

it("returns quota before a lookup, shares the request and ignores a late reply after a member switch", async () => {
  const api = setup();
  try {
    const first = await api.usage();
    expect(first.usage?.status).toBe("ok");
    expect(api.local).not.toHaveBeenCalled();
    const id = first.resetRequestId!;
    expect(id).toBeTruthy();
    let finish!: (value: typeof credits) => void;
    api.local.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = Promise.all([api.resets(id), api.resets(id)]);
    await vi.waitFor(() => expect(api.local).toHaveBeenCalledTimes(1));
    expect(api.local).toHaveBeenCalledWith(expect.objectContaining({
      hostId: "host", method: "readCodexCredits", input: member,
    }));
    api.state.email = "b@example.org";
    const current = await api.usage();
    finish(credits);
    expect(await pending).toEqual([null, null]);
    expect(await api.resets(id)).toBeNull();
    expect(await api.resets(current.resetRequestId!)).toEqual(credits);
    expect(await api.resets(current.resetRequestId!)).toEqual(credits);
    expect(api.local).toHaveBeenCalledTimes(2);
  } finally { await api.dispose(); }
});

it("invalidates the lookup when inventory reports a different workspace inside the cache lifetime", async () => {
  const api = setup();
  try {
    const previous = await api.usage();
    api.state.key = "openai:chatgpt:other";
    const current = await api.usage(false);
    expect(await api.resets(previous.resetRequestId!)).toBeNull();
    api.local.mockRejectedValueOnce(new Error("private diagnostic"));
    expect(await api.resets(current.resetRequestId!)).toEqual({
      status: "error", message: "Could not refresh reset credits.",
    });
    expect(api.local).toHaveBeenCalledTimes(1);
  } finally { await api.dispose(); }
});

it("respects provider results and skips unverifiable or unsuccessful measurements", async () => {
  const api = setup();
  try {
    for (const native of [credits, { status: "error", message: "provider" }]) {
      api.state.native = native;
      const result = await api.usage();
      expect(result.resetCredits).toEqual(native);
      expect(result.resetRequestId).toBeUndefined();
    }
    api.state.native = null;
    api.state.key = null;
    expect((await api.usage()).resetRequestId).toBeUndefined();
    api.state.key = member.accountKey;
    api.state.email = null;
    expect((await api.usage()).resetRequestId).toBeUndefined();
    api.state.email = member.accountEmail;
    api.state.status = "expired";
    expect((await api.usage()).resetRequestId).toBeUndefined();
    expect(await api.resets("unknown")).toBeNull();
    expect(api.local).not.toHaveBeenCalled();
  } finally { await api.dispose(); }
});

it.each([["pool", false], ["provider-codex", true]] as const)(
  "does not read local credentials for source %s shared=%s", async (source, shared) => {
    const api = setup(source, shared);
    try {
      expect((await api.usage()).resetRequestId).toBeUndefined();
      expect(api.local).not.toHaveBeenCalled();
    } finally { await api.dispose(); }
  },
);

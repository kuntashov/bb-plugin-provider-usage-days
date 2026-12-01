import { expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import { usageSnapshotSchema } from "./usage-schema.js";
import { usageListMethod, usageFetchMethod } from "./usage-source-contract.js";

it("lists cheaply, fetches only the selected source/provider, preserves failed measurements, and evicts removed resources", async () => {
  let enabled = true;
  let failure = false;
  let hasWork = true;
  const rpc = vi.fn(async ({ pluginId, method, input }) => {
    if (method === usageListMethod)
      return pluginId === "pool"
        ? {
            label: "Account Pooler",
            resources: [
              {
                id: "claude",
                providerId: "claude-code",
                label: "claude@example.com",
                scope: { kind: "shared" },
              },
              {
                id: "personal",
                providerId: "codex",
                label: "personal@example.com",
                scope: { kind: "shared" },
              },
              ...(hasWork
                ? [
                    {
                      id: "work",
                      providerId: "codex",
                      label: "work@example.com",
                      scope: { kind: "shared" },
                    },
                  ]
                : []),
            ],
          }
        : {
            resources: [
              {
                id: "host",
                providerId: "codex",
                label: "Codex",
                scope: { kind: "host", hostId: "host", hostName: "Machine" },
              },
            ],
          };
    if (failure) throw new Error("Upstream failed");
    return {
      resetCredits: {
        status: "ok",
        availableCount: 1,
        credits: [{ id: "reset", expiresAt: "2026-12-01T00:00:00Z" }],
      },
      observedAt: 123,
      usage: {
        status: "ok",
        accountEmail: `${input.resourceId}@example.com`,
        planLabel: null,
        windows: [
          {
            id: "week",
            label: "Weekly",
            usedPercent: 42,
            resetsAt: null,
            model: null,
            cost: null,
          },
        ],
      },
    };
  });
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({
            id: "host",
            name: "Machine",
            status: "connected",
          }),
        ],
      },
      providers: {
        list: async () => [
          { id: "codex", displayName: "Codex", logoUrl: "/codex.svg" },
          {
            id: "claude-code",
            displayName: "Claude Code",
            logoUrl: "/claude.svg",
          },
        ],
      },
      plugins: {
        experimental_discoverRpc: async () =>
          enabled
            ? [
                {
                  pluginId: "pool",
                  displayName: "Account Pooler",
                  method: usageListMethod,
                },
                {
                  pluginId: "local",
                  displayName: "Codex",
                  method: usageListMethod,
                },
              ]
            : [],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  const request = {
    force: false,
    machineIds: null,
    providerIds: [],
    maxAgeMs: 60_000,
  };
  try {
    const listed = await host.harness.behavior.callRpc("getUsage", request);
    expect(listed).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          providers: [
            { providerId: "codex", usage: null },
            { providerId: "codex", usage: null },
            { providerId: "claude-code", usage: null },
          ],
        },
      ],
    });
    expect(
      rpc.mock.calls.every(([args]) => args.method === usageListMethod),
    ).toBe(true);
    const target = {
      ...request,
      machineIds: ["source:pool"],
      providerIds: ["codex"],
    };
    expect(
      await host.harness.behavior.callRpc("getUsage", target),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          providers: [
            {
              resetCredits: {
                status: "ok",
                availableCount: 1,
                credits: [{ id: "reset", expiresAt: "2026-12-01T00:00:00Z" }],
              },
            },
            { resetCredits: { status: "ok", availableCount: 1 } },
            { resetCredits: null },
          ],
        },
      ],
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .map(([args]) => [
          args.pluginId,
          args.input.resourceId,
          args.input.refresh,
        ]),
    ).toEqual([
      ["pool", "personal", false],
      ["pool", "work", false],
    ]);
    await host.harness.behavior.callRpc("getUsage", target);
    expect(
      rpc.mock.calls.filter(([args]) => args.method === usageFetchMethod),
    ).toHaveLength(2);
    failure = true;
    expect(
      await host.harness.behavior.callRpc("getUsage", {
        ...target,
        force: true,
      }),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          error: "Some usage could not be refreshed.",
          providers: [
            { usage: { status: "ok" } },
            { usage: { status: "ok" } },
            { usage: null },
          ],
        },
      ],
    });
    failure = false;
    hasWork = false;
    expect(
      await host.harness.behavior.callRpc("getUsage", {
        ...target,
        force: true,
      }),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          error: null,
          providers: [{ id: "pool:personal" }, { id: "pool:claude" }],
        },
      ],
    });
    await host.harness.behavior.callRpc("getUsage", {
      ...target,
      providerIds: ["claude-code"],
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .at(-1)?.[0].input.resourceId,
    ).toBe("claude");
    await host.harness.behavior.callRpc("getUsage", {
      ...target,
      machineIds: null,
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .at(-1)?.[0].pluginId,
    ).toBe("local");
    enabled = false;
    expect(
      await host.harness.behavior.callRpc("getUsage", request),
    ).toMatchObject({ machines: [{ id: "host", providers: [] }] });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("keeps an unconfigured shared group without hosts or measurement requests", async () => {
  const rpc = vi.fn(async () => ({ label: "Account Pooler", resources: [] }));
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "pool", displayName: "Pool", method: usageListMethod },
        ],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  try {
    await expect(
      host.harness.behavior.callRpc("getUsage", {
        force: false,
        machineIds: null,
        providerIds: [],
        maxAgeMs: 0,
      }),
    ).resolves.toEqual({
      machines: [
        {
          id: "source:pool",
          displayName: "Account Pooler",
          status: "connected",
          providers: [],
          error: null,
        },
      ],
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("collapses known account observations per machine, preserves unknown identities, and normalizes display labels", async () => {
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "adapter", displayName: "Adapter" },
          { pluginId: "custom", displayName: "Custom" },
        ],
        callRpc: async ({ pluginId, method }) =>
          method === usageListMethod
            ? {
                resources: [
                  {
                    id: "account",
                    providerId: "codex",
                    accountKey: null,
                    label: "same@example.com",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                  {
                    id: "unknown",
                    providerId: "other",
                    accountKey: null,
                    label: "same@example.com",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                ],
              }
            : {
                accountKey: "issuer:account:1",
                observedAt: 123,
                usage: {
                  status: "ok",
                  accountEmail: "same@example.com",
                  planLabel: "max",
                  plan: { id: "max", multiplier: 20 },
                  windows: [
                    {
                      id: "week",
                      kind: "weekly",
                      label: "168 hour window",
                      model: null,
                      resetsAt: null,
                      cost: null,
                      usedPercent: pluginId === "adapter" ? 42 : 81,
                    },
                  ],
                },
              },
      },
    },
  });
  try {
    plugin(bb);
    const snapshot = await harness.behavior.callRpc("getUsage", {
      force: false,
      machineIds: ["host"],
      providerIds: ["codex"],
      maxAgeMs: 0,
    });
    expect(snapshot).toMatchObject({
      machines: [
        {
          providers: [
            {
              id: "adapter:account",
              usage: {
                planLabel: "Max (20x)",
                windows: [{ label: "Weekly limit", usedPercent: 42 }],
              },
            },
            { id: "adapter:unknown", usage: null },
            { id: "custom:unknown", usage: null },
          ],
        },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain("81");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("shares one Cursor measurement across configured machine views", async () => {
  const hostIds = ["host_server", "host_notebook", "host_rdp", "host_office", "host_other"];
  let sourceStatus: "connected" | "disconnected" = "connected";
  const rpc = vi.fn(async ({ method, input }) => {
    if (method === usageListMethod) {
      return {
        resources: [
          ...hostIds.map((hostId) => ({
            id: "cursor-" + hostId,
            providerId: "acp-cursor",
            label: "Cursor",
            scope: { kind: "host", hostId, hostName: hostId },
          })),
          {
            id: "codex-notebook",
            providerId: "codex",
            label: "Codex",
            scope: { kind: "host", hostId: "host_notebook", hostName: "notebook" },
          },
        ],
      };
    }
    return {
      observedAt: 123,
      usage: {
        status: "ok",
        accountEmail: "shared@example.com",
        planLabel: input.resourceId === "cursor-host_server" ? "Ultra" : null,
        windows: [],
      },
    };
  });
  const host = createFakePluginHost({
    pluginId: "provider-usage-days",
    settings: {
      sharedCursorUsageHosts: "host_server, host_notebook, host_rdp, host_office",
    },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_server" }) },
      hosts: {
        list: async () => hostIds.map((id) => makeHostResponse({
          id, name: id.slice(5), status: id === "host_server" ? sourceStatus : "connected",
        })),
      },
      providers: {
        list: async () => [
          { id: "acp-cursor", displayName: "Cursor", logoUrl: null },
          { id: "codex", displayName: "Codex", logoUrl: null },
        ],
      },
      plugins: {
        experimental_discoverRpc: async () => [{
          pluginId: "provider-acp", displayName: "ACP", method: usageListMethod,
        }],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  const request = {
    force: false,
    machineIds: ["host_notebook", "host_rdp"],
    providerIds: ["acp-cursor", "codex"],
    maxAgeMs: 60_000,
  };
  const fetched = () => rpc.mock.calls
    .filter(([args]) => args.method === usageFetchMethod)
    .map(([args]) => args.input.resourceId);
  try {
    const result = await host.harness.behavior.callRpc("getUsage", request);
    expect(fetched()).toEqual(["cursor-host_server", "codex-notebook"]);
    const cursor = {
      providerId: "acp-cursor",
      id: "provider-acp:cursor-host_server",
      accountLabel: "Usage source: server",
      usage: { status: "ok", planLabel: "Ultra" },
    };
    expect(result).toMatchObject({
      machines: [
        { id: "host_server", providers: [cursor] },
        { id: "host_notebook", providers: [cursor, { providerId: "codex", usage: { status: "ok" } }] },
        { id: "host_rdp", providers: [cursor] },
        { id: "host_office", providers: [cursor] },
        { id: "host_other", providers: [{ providerId: "acp-cursor", accountLabel: null, usage: null }] },
      ],
    });

    rpc.mockClear();
    sourceStatus = "disconnected";
    const stale = await host.harness.behavior.callRpc("getUsage", {
      ...request, force: true, providerIds: ["acp-cursor"],
    });
    expect(fetched()).toEqual([]);
    const rdp = usageSnapshotSchema.parse(stale).machines.find(
      (machine) => machine.id === "host_rdp",
    );
    expect(rdp).toMatchObject({
      displayName: "rdp",
      status: "connected",
      providers: [cursor],
      error: "The shared Cursor usage source is unavailable.",
    });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

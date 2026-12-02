import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  BUILTIN_RELOADABLE_PROVIDERS,
  getEffectiveReloadableProviders,
  parseCustomReloadProviders,
} from "./src/shared/adapters.js";
import { buildCliRegistration } from "./src/server/cli.js";
import { McpCoordinator, type McpControlSettings } from "./src/server/coordinator.js";
import { ThreadReloadStore } from "./src/server/reload-store.js";
import { rpcContract } from "./ui-contract.js";

export { rpcContract } from "./ui-contract.js";
export {
  BUILTIN_RELOADABLE_PROVIDERS,
  parseCustomReloadProviders,
} from "./src/shared/adapters.js";

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    autoReloadOnToggle: {
      type: "boolean",
      label: "Auto-reload threads on MCP toggle",
      description:
        "Automatically increment reload epoch on matching threads when an MCP server is enabled or disabled.",
      default: false,
    },
    includeCursor: {
      type: "boolean",
      label: "Include Cursor adapter",
      description:
        "Scan and toggle ~/.cursor/mcp.json and <repo>/.cursor/mcp.json using a host-local 0600 stash.",
      default: false,
    },
    includeVscode: {
      type: "boolean",
      label: "Include VS Code / Copilot adapter",
      description:
        "Scan and toggle VS Code User mcp.json and <repo>/.vscode/mcp.json using a host-local 0600 stash.",
      default: false,
    },
    customReloadProviders: {
      type: "string",
      label: "Custom reloadable ACP provider IDs",
      description:
        "Comma- or newline-separated ACP provider IDs to register for session reload (never codex). Reload plugin after changing.",
      experimental_multiline: true,
      experimental_schema: z.string().refine((value) => {
        const parsed = parseCustomReloadProviders(value);
        return parsed.invalid.length === 0 && !parsed.codexIgnored;
      }, "Use valid lowercase provider IDs separated by commas or newlines (codex cannot be added)."),
      default: "",
    },
    backupRetention: {
      type: "number",
      label: "Config backup retention count",
      description: "Number of rolling config backups retained per file on each host (1-100).",
      experimental_schema: z.number().int().min(1).max(100),
      default: 20,
    },
  });

  async function readSettings(): Promise<McpControlSettings> {
    const values = await settings.get();
    return {
      autoReloadOnToggle: values.autoReloadOnToggle === true,
      includeCursor: values.includeCursor === true,
      includeVscode: values.includeVscode === true,
      customReloadProviders: String(values.customReloadProviders ?? ""),
      backupRetention: Number(values.backupRetention ?? 20),
    };
  }

  const reloadStore = new ThreadReloadStore(bb);
  const coordinator = new McpCoordinator(bb, reloadStore, readSettings);

  const initialSettings = await readSettings();
  const initialCustom = parseCustomReloadProviders(
    initialSettings.customReloadProviders,
  ).valid;
  const reloadableProviders = getEffectiveReloadableProviders(initialCustom);

  // Register env contributors for all reloadable providers (never `codex`).
  for (const providerId of reloadableProviders) {
    if (providerId === "codex") continue;
    bb.providers.experimental_contributeEnv(providerId, (context) => {
      if (!context.threadId) return [];
      const row = reloadStore.get(context.threadId);
      if (!row || row.epoch <= 0) return [];
      reloadStore.markEnvServed(context.threadId, row.epoch);
      return [
        {
          name: "BB_MCP_CONTROL_RELOAD_EPOCH",
          value: String(row.epoch),
          reason:
            "Reload agent session to pick up updated MCP server configuration",
        },
      ];
    });
  }

  bb.rpc.register(rpcContract, {
    "mcpControl.v1.context": async () => await coordinator.getContext(),

    "mcpControl.v1.list": async (input, ctx) =>
      await coordinator.list({
        hostId: input.hostId,
        projectId: input.projectId,
        threadId: input.threadId ?? null,
        signal: ctx.experimental_signal,
      }),

    "mcpControl.v1.toggle": async (input, ctx) =>
      await coordinator.toggle({
        hostId: input.hostId,
        projectId: input.projectId,
        threadId: input.threadId ?? null,
        serverName: input.serverName,
        scope: input.scope,
        adapterIds: input.adapterIds,
        enabled: input.enabled,
        expectedFileHashes: input.expectedFileHashes,
        reloadThreadId: input.reloadThreadId ?? null,
        allowSharedMutation: input.allowSharedMutation,
        signal: ctx.experimental_signal,
      }),

    "mcpControl.v1.reloadThread": async (input) =>
      await coordinator.reloadThread(input.threadId),

    "mcpControl.v1.threadStatus": async (input, ctx) => ({
      statuses: await coordinator.threadStatus(
        input.threadIds,
        ctx.experimental_signal,
      ),
    }),

    "mcpControl.v1.listBackups": async (input, ctx) =>
      await coordinator.listBackups({
        hostId: input.hostId,
        projectId: input.projectId,
        adapterId: input.adapterId,
        scope: input.scope,
        signal: ctx.experimental_signal,
      }),

    "mcpControl.v1.restore": async (input, ctx) =>
      await coordinator.restore({
        hostId: input.hostId,
        projectId: input.projectId,
        adapterId: input.adapterId,
        scope: input.scope,
        backupName: input.backupName,
        signal: ctx.experimental_signal,
      }),
  });

  bb.cli.register(buildCliRegistration(coordinator));

  // Lifecycle events for reload tracking & cleanup.
  bb.events.on("thread.deleted", ({ thread }) => {
    reloadStore.delete(thread.id);
    bb.rpc.experimental_invalidateAll();
  });

  bb.events.on("thread.active", ({ thread }) => {
    if (reloadStore.markTurnObserved(thread.id)) {
      bb.rpc.experimental_invalidateAll();
    }
  });

  bb.events.on("thread.idle", ({ thread }) => {
    if (reloadStore.markTurnObserved(thread.id)) {
      bb.rpc.experimental_invalidateAll();
    }
  });

  bb.events.on("experimental_host.deleted", ({ host }) => {
    coordinator.dropHostState(host.id);
    bb.rpc.experimental_invalidateAll();
  });

  settings.onChange((next, prev) => {
    coordinator.invalidateAllCache();
    bb.rpc.experimental_invalidateAll();
    if (next.customReloadProviders !== prev.customReloadProviders) {
      bb.log.info(
        "customReloadProviders updated; run `bb plugin reload mcp-control` to register env contributors for newly added provider IDs.",
      );
    }
    bb.realtime.publish("mcp-control:changed", {
      hostId: null,
      paths: [],
      rescanRequired: true,
      ts: Date.now(),
    });
  });

  bb.onDispose(() => {
    coordinator.dispose();
    reloadStore.clearServedMemory();
    bb.log.info("disposed");
  });
}

export { BUILTIN_RELOADABLE_PROVIDERS as _builtinReloadableProviders };

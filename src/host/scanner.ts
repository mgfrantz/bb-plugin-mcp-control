import * as path from "node:path";
import type {
  AdapterStatus,
  BackupEntry,
  McpScope,
  McpServerRecord,
  SetEnabledOutput,
} from "../../contract.js";
import {
  ADAPTER_DEFINITIONS,
  getAdapterDefinition,
  normalizeAdapterId,
  type AdapterId,
} from "../shared/adapters.js";
import { antigravityAdapter } from "./adapters/antigravity.js";
import { claudeCodeAdapter } from "./adapters/claude-code.js";
import { codexAdapter } from "./adapters/codex.js";
import { cursorAdapter } from "./adapters/cursor.js";
import { grokAdapter } from "./adapters/grok.js";
import { ompAdapter } from "./adapters/omp.js";
import { opencodeAdapter } from "./adapters/opencode.js";
import { piAdapter } from "./adapters/pi.js";
import type { AdapterContext, AgentMcpAdapter } from "./adapters/types.js";
import { vscodeAdapter } from "./adapters/vscode.js";
import { listBackups, restoreFromBackup } from "./fs-utils.js";

const ADAPTER_MAP: Record<AdapterId, AgentMcpAdapter> = {
  codex: codexAdapter,
  "claude-code": claudeCodeAdapter,
  "acp-grok": grokAdapter,
  pi: piAdapter,
  "acp-opencode": opencodeAdapter,
  "acp-omp": ompAdapter,
  "acp-antigravity": antigravityAdapter,
  cursor: cursorAdapter,
  vscode: vscodeAdapter,
};

export function getAdapterImpl(rawId: string): AgentMcpAdapter | null {
  const normalized = normalizeAdapterId(rawId);
  return normalized ? ADAPTER_MAP[normalized] : null;
}

export async function scanHostMcps(
  ctx: AdapterContext,
  enabledAdapterIds?: readonly string[],
): Promise<{
  homeDir: string;
  adapters: AdapterStatus[];
  servers: McpServerRecord[];
}> {
  const allowedSet =
    enabledAdapterIds && enabledAdapterIds.length > 0
      ? new Set(
          enabledAdapterIds
            .map((id) => normalizeAdapterId(id))
            .filter((id): id is AdapterId => id !== null),
        )
      : new Set<AdapterId>(
          ADAPTER_DEFINITIONS.filter((def) => !def.optIn).map((def) => def.id),
        );

  const activeDefs = ADAPTER_DEFINITIONS.filter((def) => allowedSet.has(def.id));

  const results = await Promise.all(
    activeDefs.map(async (def) => {
      const adapter = ADAPTER_MAP[def.id];
      const listResult = await adapter.list(ctx);
      return { def, listResult };
    }),
  );

  const adapters: AdapterStatus[] = results.map(({ def, listResult }) => ({
    adapterId: def.id,
    displayName: def.displayName,
    shortName: def.shortName,
    providerIds: [...def.providerIds],
    installed: listResult.installed,
    optIn: def.optIn,
    supportsProjectScope: def.supportsProjectScope,
    supportsReload: def.supportsReload,
    userConfigPath: listResult.userConfigPath,
    projectConfigPath: listResult.projectConfigPath,
    parseErrors: listResult.parseErrors,
  }));

  const rawServers: McpServerRecord[] = results.flatMap(
    ({ listResult }) => listResult.servers,
  );

  // Correlate realPaths across all scanned adapters to annotate symlink siblings.
  const adaptersByRealPath = new Map<string, Set<string>>();
  for (const server of rawServers) {
    const resolvedReal =
      server.symlink?.realPath ??
      server.realPath ??
      path.resolve(server.configPath);
    let set = adaptersByRealPath.get(resolvedReal);
    if (!set) {
      set = new Set<string>();
      adaptersByRealPath.set(resolvedReal, set);
    }
    set.add(server.adapterId);
  }

  const servers: McpServerRecord[] = rawServers.map((server) => {
    if (!server.symlink) return server;
    const allSharing = adaptersByRealPath.get(server.symlink.realPath);
    if (!allSharing) return server;
    const siblingAdapters = Array.from(allSharing)
      .filter((id) => id !== server.adapterId)
      .sort();
    return {
      ...server,
      symlink: {
        ...server.symlink,
        siblingAdapters,
      },
    };
  });

  return {
    homeDir: ctx.homeDir,
    adapters,
    servers,
  };
}

export async function setAdapterServerEnabled(
  ctx: AdapterContext,
  input: {
    adapterId: string;
    scope: McpScope;
    serverName: string;
    enabled: boolean;
    expectedFileHash: string | null;
    backupRetention?: number;
    allowSharedMutation?: boolean;
  },
): Promise<SetEnabledOutput> {
  const adapter = getAdapterImpl(input.adapterId);
  const def = adapter ? getAdapterDefinition(adapter.id) : undefined;
  if (!adapter || !def) {
    return {
      outcome: "unsupported",
      message: `Unknown MCP adapter "${input.adapterId}".`,
    };
  }

  // Pre-scan to detect shared symlink siblings when mutating directly.
  const preScan = await scanHostMcps(ctx, [
    ...ADAPTER_DEFINITIONS.map((item) => item.id),
  ]);
  const existingRecord = preScan.servers.find(
    (s) =>
      s.adapterId === adapter.id &&
      s.scope === input.scope &&
      s.serverName === input.serverName,
  );

  const siblingAdapters =
    existingRecord?.symlink &&
    existingRecord.disableMechanism !== "override" &&
    existingRecord.symlink.siblingAdapters.length > 0
      ? existingRecord.symlink.siblingAdapters
      : [];

  if (siblingAdapters.length > 0 && input.allowSharedMutation === false) {
    return {
      outcome: "error",
      message: `Config file ${existingRecord?.configPath ?? ""} is shared via symlink with: ${siblingAdapters.join(", ")}. Confirm shared mutation to edit it directly.`,
    };
  }

  const result = await adapter.setEnabled(ctx, {
    scope: input.scope,
    serverName: input.serverName,
    enabled: input.enabled,
    expectedFileHash: input.expectedFileHash,
    backupRetention: input.backupRetention,
    allowSharedMutation: input.allowSharedMutation,
  });

  if (result.outcome !== "ok") {
    return result;
  }

  const affected = Array.from(
    new Set([adapter.id, ...result.affectedAdapters, ...siblingAdapters]),
  );

  const enrichedServer: McpServerRecord =
    result.server.symlink && siblingAdapters.length > 0
      ? {
          ...result.server,
          symlink: {
            ...result.server.symlink,
            siblingAdapters,
          },
        }
      : result.server;

  return {
    ...result,
    server: enrichedServer,
    affectedAdapters: affected,
  };
}

export async function listAdapterBackups(
  ctx: AdapterContext,
  args: { adapterId: string; scope: McpScope },
): Promise<BackupEntry[]> {
  const adapter = getAdapterImpl(args.adapterId);
  if (!adapter) {
    throw new Error(`Unknown MCP adapter "${args.adapterId}".`);
  }
  const allowedTargets = await adapter.getAllowedTargetPaths(ctx, args.scope);
  return await listBackups({
    dataDir: ctx.dataDir,
    adapterId: adapter.id,
    scope: args.scope,
    targetPaths: allowedTargets.length > 0 ? allowedTargets : undefined,
  });
}

export async function restoreAdapterBackup(
  ctx: AdapterContext,
  args: {
    adapterId: string;
    scope: McpScope;
    backupName: string;
    backupRetention?: number;
  },
) {
  const adapter = getAdapterImpl(args.adapterId);
  if (!adapter) {
    throw new Error(`Unknown MCP adapter "${args.adapterId}".`);
  }
  const allowedTargets = await adapter.getAllowedTargetPaths(ctx, args.scope);
  return await restoreFromBackup({
    dataDir: ctx.dataDir,
    adapterId: adapter.id,
    scope: args.scope,
    backupName: args.backupName,
    allowedTargetPaths: allowedTargets.length > 0 ? allowedTargets : undefined,
    retention: args.backupRetention,
  });
}

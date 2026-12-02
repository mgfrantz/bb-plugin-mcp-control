import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  AdapterStatus,
  BackupEntry,
  McpScope,
  McpServerRecord,
} from "../../contract.js";
import { hostContract, hostSignals } from "../../contract.js";
import {
  ADAPTER_DEFINITIONS,
  findAdapterForProvider,
  getAdapterDefinition,
  getEffectiveReloadableProviders,
  isProviderReloadSupported,
  normalizeAdapterId,
  parseCustomReloadProviders,
} from "../shared/adapters.js";
import type {
  DirtyThreadSummary,
  PerAdapterToggleResult,
  PluginSettingsSummary,
  SymlinkGroup,
  ThreadMcpStatus,
} from "../../ui-contract.js";
import { ThreadReloadStore } from "./reload-store.js";
import {
  listHostsWithPrimary,
  resolveScopeContext,
  type ResolvedHost,
} from "./resolve.js";

export interface McpControlSettings {
  readonly autoReloadOnToggle: boolean;
  readonly includeCursor: boolean;
  readonly includeVscode: boolean;
  readonly customReloadProviders: string;
  readonly backupRetention: number;
}

interface ScanSnapshot {
  readonly homeDir: string;
  readonly adapters: AdapterStatus[];
  readonly servers: McpServerRecord[];
  readonly fetchedAt: number;
}

const SCAN_CACHE_TTL_MS = 2_000;

function isHostOfflineError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("offline") ||
    message.includes("disconnected") ||
    message.includes("not connected") ||
    message.includes("host_offline") ||
    message.includes("econnrefused") ||
    message.includes("daemon is not connected")
  );
}

function buildSymlinkGroups(servers: readonly McpServerRecord[]): SymlinkGroup[] {
  const map = new Map<
    string,
    { adapterIds: Set<string>; linkPaths: Set<string> }
  >();
  for (const server of servers) {
    if (!server.symlink) continue;
    const real = server.symlink.realPath;
    let group = map.get(real);
    if (!group) {
      group = { adapterIds: new Set<string>(), linkPaths: new Set<string>() };
      map.set(real, group);
    }
    group.adapterIds.add(server.adapterId);
    for (const sibling of server.symlink.siblingAdapters) {
      group.adapterIds.add(sibling);
    }
    group.linkPaths.add(server.symlink.linkPath);
  }
  return Array.from(map.entries()).map(([realPath, group]) => ({
    realPath,
    adapterIds: Array.from(group.adapterIds).sort(),
    linkPaths: Array.from(group.linkPaths).sort(),
  }));
}

export class McpCoordinator {
  private readonly hostClient;
  private readonly scanCache = new Map<string, ScanSnapshot>();
  private readonly lastKnownScans = new Map<string, ScanSnapshot>();
  private readonly watchedProjectByHost = new Map<string, string | null>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    private readonly bb: BbPluginApi,
    readonly reloadStore: ThreadReloadStore,
    private readonly getSettings: () => Promise<McpControlSettings>,
  ) {
    this.hostClient = bb.hosts.experimental_client({
      contract: hostContract,
      experimental_signals: hostSignals,
    });

    this.unsubscribers.push(
      this.hostClient.experimental_onSignal("changed", ({ hostId, payload }) => {
        this.invalidateHostCache(hostId);
        this.bb.rpc.experimental_invalidateAll();
        this.bb.realtime.publish("mcp-control:changed", {
          hostId,
          paths: payload.paths,
          rescanRequired: payload.rescanRequired,
          ts: Date.now(),
        });
      }),
    );

    this.unsubscribers.push(
      this.hostClient.experimental_onWorkerExit(({ hostId }) => {
        this.invalidateHostCache(hostId);
        if (this.watchedProjectByHost.has(hostId)) {
          const projectPath = this.watchedProjectByHost.get(hostId) ?? null;
          void this.ensureWatch(hostId, projectPath);
        }
      }),
    );
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors on disposal.
      }
    }
    this.unsubscribers.length = 0;
    this.scanCache.clear();
  }

  invalidateHostCache(hostId: string): void {
    for (const key of this.scanCache.keys()) {
      if (key.startsWith(`${hostId}::`)) {
        this.scanCache.delete(key);
      }
    }
  }

  invalidateAllCache(): void {
    this.scanCache.clear();
  }

  dropHostState(hostId: string): void {
    this.invalidateHostCache(hostId);
    for (const key of this.lastKnownScans.keys()) {
      if (key.startsWith(`${hostId}::`)) {
        this.lastKnownScans.delete(key);
      }
    }
    this.watchedProjectByHost.delete(hostId);
  }

  async getEnabledAdapters(): Promise<string[]> {
    const settings = await this.getSettings();
    return ADAPTER_DEFINITIONS.filter((def) => {
      if (!def.optIn) return true;
      if (def.id === "cursor") return settings.includeCursor;
      if (def.id === "vscode") return settings.includeVscode;
      return false;
    }).map((def) => def.id);
  }

  async getCustomReloadProviders(): Promise<string[]> {
    const settings = await this.getSettings();
    return parseCustomReloadProviders(settings.customReloadProviders).valid;
  }

  private async ensureWatch(
    hostId: string,
    projectPath: string | null,
  ): Promise<void> {
    try {
      const settings = await this.getSettings();
      this.watchedProjectByHost.set(hostId, projectPath);
      await this.hostClient.call(
        "watchProject",
        {
          projectPath,
          includeCursor: settings.includeCursor,
          includeVscode: settings.includeVscode,
        },
        { hostId, timeoutMs: 8_000 },
      );
    } catch {
      // Do not fail reads if watch registration is unsupported or host went offline.
    }
  }

  private async scanHost(
    host: ResolvedHost,
    projectPath: string | null,
    signal?: AbortSignal,
  ): Promise<{
    snapshot: ScanSnapshot | null;
    hostOffline: boolean;
    hostError: string | null;
  }> {
    const enabledAdapters = await this.getEnabledAdapters();
    const cacheKey = `${host.hostId}::${projectPath ?? "__global__"}::${enabledAdapters.join(",")}`;
    const lastKey = `${host.hostId}::${projectPath ?? "__global__"}`;

    if (host.status === "disconnected") {
      return {
        snapshot: this.lastKnownScans.get(lastKey) ?? null,
        hostOffline: true,
        hostError: `Machine "${host.hostName}" is currently offline.`,
      };
    }

    const cached = this.scanCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < SCAN_CACHE_TTL_MS) {
      return {
        snapshot: cached,
        hostOffline: false,
        hostError: null,
      };
    }

    try {
      const res = await this.hostClient.call(
        "scan",
        {
          projectPath,
          enabledAdapters,
        },
        { hostId: host.hostId, signal, timeoutMs: 15_000 },
      );
      const snapshot: ScanSnapshot = {
        homeDir: res.homeDir,
        adapters: res.adapters,
        servers: res.servers,
        fetchedAt: Date.now(),
      };
      this.scanCache.set(cacheKey, snapshot);
      this.lastKnownScans.set(lastKey, snapshot);
      if (this.watchedProjectByHost.get(host.hostId) !== projectPath) {
        void this.ensureWatch(host.hostId, projectPath);
      }
      return { snapshot, hostOffline: false, hostError: null };
    } catch (error) {
      if (isHostOfflineError(error)) {
        return {
          snapshot: this.lastKnownScans.get(lastKey) ?? null,
          hostOffline: true,
          hostError:
            error instanceof Error
              ? error.message
              : `Machine "${host.hostName}" is offline.`,
        };
      }
      throw error;
    }
  }

  async getContext(): Promise<{
    hosts: Array<{
      id: string;
      name: string;
      status: "connected" | "disconnected";
      type: "ephemeral" | "persistent";
      isPrimary: boolean;
    }>;
    projects: Array<{
      id: string;
      name: string;
      kind: "personal" | "standard";
      hostIds: string[];
    }>;
    settings: PluginSettingsSummary;
    reloadableProviders: string[];
    dirtyCount: number;
  }> {
    const [hosts, projects, settings, dirtyCount] = await Promise.all([
      listHostsWithPrimary(this.bb),
      this.bb.sdk.projects.list({ includePersonal: true }),
      this.getSettings(),
      this.countReloadableDirtyThreads(),
    ]);

    const customProviders = parseCustomReloadProviders(
      settings.customReloadProviders,
    ).valid;

    return {
      hosts: hosts.map((h) => ({
        id: h.hostId,
        name: h.hostName,
        status: h.status,
        type: h.type,
        isPrimary: h.isPrimary,
      })),
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        hostIds: Array.from(new Set(p.sources.map((s) => s.hostId))),
      })),
      settings,
      reloadableProviders: getEffectiveReloadableProviders(customProviders),
      dirtyCount,
    };
  }

  async list(args: {
    hostId?: string | null;
    projectId?: string | null;
    threadId?: string | null;
    signal?: AbortSignal;
  }): Promise<{
    hostId: string | null;
    hostName: string | null;
    hostOffline: boolean;
    hostError: string | null;
    projectId: string | null;
    projectName: string | null;
    projectPath: string | null;
    adapters: AdapterStatus[];
    servers: McpServerRecord[];
    symlinkGroups: SymlinkGroup[];
    dirtyThreads: DirtyThreadSummary[];
  }> {
    const scope = await resolveScopeContext(this.bb, args);
    const { snapshot, hostOffline, hostError } = await this.scanHost(
      scope.host,
      scope.projectPath,
      args.signal,
    );

    const adapters = snapshot?.adapters ?? [];
    const servers = snapshot?.servers ?? [];
    const symlinkGroups = buildSymlinkGroups(servers);
    const dirtyThreads = await this.listDirtyThreads({
      hostId: scope.host.hostId,
      projectId: scope.projectId,
    });

    return {
      hostId: scope.host.hostId,
      hostName: scope.host.hostName,
      hostOffline,
      hostError,
      projectId: scope.projectId,
      projectName: scope.projectName,
      projectPath: scope.projectPath,
      adapters,
      servers,
      symlinkGroups,
      dirtyThreads,
    };
  }

  async toggle(args: {
    hostId?: string | null;
    projectId?: string | null;
    threadId?: string | null;
    serverName: string;
    scope: McpScope;
    adapterIds: "all" | readonly string[];
    enabled: boolean;
    expectedFileHashes?: Record<string, string | null>;
    reloadThreadId?: string | null;
    allowSharedMutation?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    results: PerAdapterToggleResult[];
    affectedThreads: DirtyThreadSummary[];
    reloadedThreadIds: string[];
  }> {
    const scopeCtx = await resolveScopeContext(this.bb, {
      hostId: args.hostId,
      projectId: args.projectId,
      threadId: args.threadId,
    });

    if (scopeCtx.host.status === "disconnected") {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Machine "${scopeCtx.host.hostName}" is offline; reconnect it before toggling MCP servers.`,
      });
    }

    if (args.scope === "project" && !scopeCtx.projectPath) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message:
          "Cannot toggle a project-scope MCP without a resolved project directory on the selected machine.",
      });
    }

    const settings = await this.getSettings();
    const scanRes = await this.scanHost(
      scopeCtx.host,
      scopeCtx.projectPath,
      args.signal,
    );
    if (scanRes.hostOffline || !scanRes.snapshot) {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message:
          scanRes.hostError ??
          `Machine "${scopeCtx.host.hostName}" is offline; reconnect it before toggling MCP servers.`,
      });
    }

    const serversMatchingName = scanRes.snapshot.servers.filter(
      (s) => s.serverName === args.serverName && s.scope === args.scope,
    );

    let targetAdapterIds: string[];
    if (args.adapterIds === "all") {
      targetAdapterIds = serversMatchingName
        .filter((s) => !s.readOnly)
        .map((s) => s.adapterId);
      if (targetAdapterIds.length === 0) {
        const readOnlyMatch = serversMatchingName[0];
        if (readOnlyMatch) {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message:
              readOnlyMatch.readOnlyReason ??
              `Server "${args.serverName}" is read-only for all matching adapters.`,
          });
        }
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `No ${args.scope}-scope MCP server named "${args.serverName}" was found on ${scopeCtx.host.hostName}.`,
        });
      }
    } else {
      targetAdapterIds = Array.from(
        new Set(
          args.adapterIds.map((raw) => normalizeAdapterId(raw) ?? raw),
        ),
      );
    }

    const results: PerAdapterToggleResult[] = [];
    const mutatedProviders = new Set<string>();
    let anyOverrideOnly = true;

    for (const adapterId of targetAdapterIds) {
      const existing = serversMatchingName.find((s) => s.adapterId === adapterId);
      const expectedFileHash =
        args.expectedFileHashes && adapterId in args.expectedFileHashes
          ? (args.expectedFileHashes[adapterId] ?? null)
          : (existing?.fileHash ?? null);

      const hostResult = await this.hostClient.call(
        "setEnabled",
        {
          adapterId,
          scope: args.scope,
          projectPath: scopeCtx.projectPath,
          serverName: args.serverName,
          enabled: args.enabled,
          expectedFileHash,
          backupRetention: settings.backupRetention,
          ...(args.allowSharedMutation !== undefined
            ? { allowSharedMutation: args.allowSharedMutation }
            : {}),
        },
        { hostId: scopeCtx.host.hostId, signal: args.signal, timeoutMs: 15_000 },
      );

      if (hostResult.outcome === "ok") {
        results.push({
          adapterId,
          status: "ok",
          message: null,
          server: hostResult.server,
          backupPath: hostResult.backupPath,
          affectedAdapters: hostResult.affectedAdapters,
          currentFileHash: hostResult.server.fileHash,
        });
        if (hostResult.server.disableMechanism !== "override") {
          anyOverrideOnly = false;
        }
        for (const affected of [adapterId, ...hostResult.affectedAdapters]) {
          const def = getAdapterDefinition(affected);
          if (def) {
            for (const providerId of def.providerIds) {
              mutatedProviders.add(providerId);
            }
          }
        }
      } else if (hostResult.outcome === "conflict") {
        results.push({
          adapterId,
          status: "conflict",
          message: hostResult.message,
          server: null,
          backupPath: null,
          affectedAdapters: [],
          currentFileHash: hostResult.currentFileHash,
        });
      } else {
        results.push({
          adapterId,
          status: hostResult.outcome,
          message: hostResult.message,
          server: null,
          backupPath: null,
          affectedAdapters: [],
          currentFileHash: null,
        });
      }
    }

    this.invalidateHostCache(scopeCtx.host.hostId);

    // If every targeted adapter hit CAS conflict, surface HTTP 409 conflict refusal.
    if (
      results.length > 0 &&
      results.every((r) => r.status === "conflict")
    ) {
      this.bb.rpc.experimental_invalidateAll();
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: results[0]!.message ?? "Configuration changed on disk.",
      });
    }

    const anySucceeded = results.some((r) => r.status === "ok");
    const customProviders = parseCustomReloadProviders(
      settings.customReloadProviders,
    ).valid;

    const affectedThreads: DirtyThreadSummary[] = [];
    const reloadedThreadIds: string[] = [];

    if (anySucceeded && mutatedProviders.size > 0) {
      const limitToProject =
        args.scope === "project" ||
        (args.scope === "user" && scopeCtx.projectId !== null && anyOverrideOnly);

      const candidateThreads = await this.bb.sdk.threads
        .list({
          hostId: scopeCtx.host.hostId,
          ...(limitToProject && scopeCtx.projectId
            ? { projectId: scopeCtx.projectId }
            : {}),
          limit: 200,
        })
        .catch(() => []);

      const matching = candidateThreads.filter(
        (t) =>
          t.archivedAt === null &&
          t.deletedAt === null &&
          mutatedProviders.has(t.providerId) &&
          (t.environmentHostId === null ||
            t.environmentHostId === scopeCtx.host.hostId),
      );

      // Ensure an explicitly passed reloadThreadId is included even outside page 1.
      if (
        args.reloadThreadId &&
        !matching.some((t) => t.id === args.reloadThreadId)
      ) {
        try {
          const explicit = await this.bb.sdk.threads.get({
            threadId: args.reloadThreadId,
          });
          if (explicit.archivedAt === null && explicit.deletedAt === null) {
            matching.push({
              ...explicit,
              environmentBranchName: null,
              environmentHostId: scopeCtx.host.hostId,
              environmentIsWorktree: null,
              environmentName: null,
              environmentPath: scopeCtx.projectPath,
              environmentProviderId: null,
              environmentWorkspaceDisplayKind: "other",
              hasPendingInteraction: false,
              pinSortKey: null,
              queuedWork: "none",
              title: explicit.id,
              titleFallback: null,
              visibility: "visible",
              activity: {
                activeBackgroundAgentCount: 0,
                activeBackgroundCommandCount: 0,
                activePlanModeCount: 0,
                activeWorkflowCount: 0,
              },
              runtime: { displayStatus: explicit.status },
            } as (typeof candidateThreads)[number]);
          }
        } catch {
          // Ignore unknown reloadThreadId.
        }
      }

      const reason = `mcp:${args.serverName} ${args.enabled ? "enabled" : "disabled"}`;
      for (const thread of matching) {
        const supported = isProviderReloadSupported(
          thread.providerId,
          customProviders,
        );
        const shouldReloadNow =
          supported &&
          (args.reloadThreadId === thread.id || settings.autoReloadOnToggle);

        let row;
        if (shouldReloadNow) {
          row = this.reloadStore.incrementEpoch(thread.id);
          reloadedThreadIds.push(thread.id);
        } else {
          row = this.reloadStore.markDirty(thread.id, reason);
        }

        const summary: DirtyThreadSummary = {
          threadId: thread.id,
          title: thread.title ?? thread.titleFallback ?? thread.id,
          providerId: thread.providerId,
          hostId: thread.environmentHostId ?? scopeCtx.host.hostId,
          projectId: thread.projectId,
          dirtyReason: row.dirtyReason,
          dirtyAt: row.dirtyAt,
          epoch: row.epoch,
          supported,
        };
        affectedThreads.push(summary);

        this.bb.realtime.publish("mcp-control:reload-state", {
          threadId: thread.id,
          epoch: row.epoch,
          dirty: row.dirtyAt !== null,
          dirtyReason: row.dirtyReason,
          supported,
        });
      }
    }

    if (anySucceeded) {
      this.bb.rpc.experimental_invalidateAll();
      this.bb.realtime.publish("mcp-control:changed", {
        hostId: scopeCtx.host.hostId,
        paths: results
          .map((r) => r.server?.configPath)
          .filter((p): p is string => Boolean(p)),
        rescanRequired: false,
        ts: Date.now(),
      });
    }

    return {
      results,
      affectedThreads,
      reloadedThreadIds,
    };
  }

  async reloadThread(threadId: string): Promise<{
    threadId: string;
    providerId: string;
    epoch: number;
    supported: boolean;
    reason: string | null;
    dirty: boolean;
    dirtyReason: string | null;
    lastReloadedAt: number | null;
  }> {
    let thread;
    try {
      thread = await this.bb.sdk.threads.get({ threadId });
    } catch {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Thread "${threadId}" was not found.`,
      });
    }

    const customProviders = await this.getCustomReloadProviders();
    const supported = isProviderReloadSupported(thread.providerId, customProviders);
    const existing = this.reloadStore.get(threadId);

    if (!supported) {
      return {
        threadId,
        providerId: thread.providerId,
        epoch: existing?.epoch ?? 0,
        supported: false,
        reason:
          "Codex does not rebuild its session on environment changes; start a new thread to pick up MCP changes.",
        dirty: existing?.dirtyAt !== null && existing !== null,
        dirtyReason: existing?.dirtyReason ?? null,
        lastReloadedAt: existing?.lastReloadedAt ?? null,
      };
    }

    const next = this.reloadStore.incrementEpoch(threadId);
    this.bb.rpc.experimental_invalidateAll();
    this.bb.realtime.publish("mcp-control:reload-state", {
      threadId,
      epoch: next.epoch,
      dirty: false,
      dirtyReason: null,
      supported: true,
    });

    return {
      threadId,
      providerId: thread.providerId,
      epoch: next.epoch,
      supported: true,
      reason: null,
      dirty: false,
      dirtyReason: null,
      lastReloadedAt: next.lastReloadedAt,
    };
  }

  async threadStatus(
    threadIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, ThreadMcpStatus>> {
    if (threadIds.length === 0) return {};

    const customProviders = await this.getCustomReloadProviders();
    const rows = this.reloadStore.getMany(threadIds);
    const listedThreads = await this.bb.sdk.threads
      .list({ threadIds, includeHidden: true, signal })
      .catch(() => []);

    const threadById = new Map(listedThreads.map((t) => [t.id, t]));
    const hostList = await listHostsWithPrimary(this.bb).catch(() => []);
    const hostById = new Map(hostList.map((h) => [h.hostId, h]));

    // Fetch missing threads individually if `threads.list` stub in a test omitted them.
    for (const id of threadIds) {
      if (threadById.has(id)) continue;
      try {
        const single = await this.bb.sdk.threads.get({ threadId: id });
        let envHostId: string | null = null;
        let envPath: string | null = null;
        if (single.environmentId) {
          const env = await this.bb.sdk.environments
            .get({ environmentId: single.environmentId })
            .catch(() => null);
          envHostId = env?.hostId ?? null;
          envPath = env?.path ?? null;
        }
        threadById.set(id, {
          ...single,
          environmentBranchName: null,
          environmentHostId: envHostId,
          environmentIsWorktree: null,
          environmentName: null,
          environmentPath: envPath,
          environmentProviderId: null,
          environmentWorkspaceDisplayKind: "other",
          hasPendingInteraction: false,
          pinSortKey: null,
          queuedWork: "none",
          title: single.id,
          titleFallback: null,
          visibility: "visible",
          activity: {
            activeBackgroundAgentCount: 0,
            activeBackgroundCommandCount: 0,
            activePlanModeCount: 0,
            activeWorkflowCount: 0,
          },
          runtime: { displayStatus: single.status },
        } as (typeof listedThreads)[number]);
      } catch {
        // Thread does not exist or is inaccessible.
      }
    }

    // Group scans by (hostId, projectPath) so one batch never duplicates scans.
    const scanByKey = new Map<string, ScanSnapshot | null>();
    const statuses: Record<string, ThreadMcpStatus> = {};

    for (const id of threadIds) {
      const thread = threadById.get(id);
      if (!thread) continue;

      const row = rows.get(id);
      const supported = isProviderReloadSupported(thread.providerId, customProviders);
      const adapterDef = findAdapterForProvider(thread.providerId);
      const hostId =
        thread.environmentHostId ??
        hostList.find((h) => h.isPrimary)?.hostId ??
        hostList[0]?.hostId ??
        null;
      const projectPath = thread.environmentPath ?? null;

      let enabledCount: number | null = null;
      let totalCount: number | null = null;

      if (hostId && adapterDef) {
        const host = hostById.get(hostId);
        if (host) {
          const scanKey = `${host.hostId}::${projectPath ?? "__global__"}`;
          let snapshot = scanByKey.get(scanKey);
          if (snapshot === undefined) {
            const res = await this.scanHost(host, projectPath, signal).catch(
              () => ({
                snapshot: null,
                hostOffline: true,
                hostError: null,
              }),
            );
            snapshot = res.snapshot;
            scanByKey.set(scanKey, snapshot);
          }
          if (snapshot) {
            const matching = snapshot.servers.filter(
              (s) => s.adapterId === adapterDef.id,
            );
            totalCount = matching.length;
            enabledCount = matching.filter((s) => s.enabled).length;
          }
        }
      }

      statuses[id] = {
        threadId: id,
        providerId: thread.providerId,
        hostId,
        projectId: thread.projectId,
        supported,
        dirty: row !== undefined && row.dirtyAt !== null,
        dirtyReason: row?.dirtyReason ?? null,
        dirtyAt: row?.dirtyAt ?? null,
        epoch: row?.epoch ?? 0,
        lastReloadedAt: row?.lastReloadedAt ?? null,
        adapterId: adapterDef?.id ?? null,
        enabledCount,
        totalCount,
      };
    }

    return statuses;
  }

  async listBackups(args: {
    hostId?: string | null;
    projectId?: string | null;
    adapterId: string;
    scope: McpScope;
    signal?: AbortSignal;
  }): Promise<{ hostId: string; backups: BackupEntry[] }> {
    const scopeCtx = await resolveScopeContext(this.bb, {
      hostId: args.hostId,
      projectId: args.projectId,
    });
    if (scopeCtx.host.status === "disconnected") {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Machine "${scopeCtx.host.hostName}" is offline.`,
      });
    }
    const normalized = normalizeAdapterId(args.adapterId) ?? args.adapterId;
    const res = await this.hostClient.call(
      "listBackups",
      {
        adapterId: normalized,
        scope: args.scope,
        projectPath: scopeCtx.projectPath,
      },
      { hostId: scopeCtx.host.hostId, signal: args.signal, timeoutMs: 10_000 },
    );
    return {
      hostId: scopeCtx.host.hostId,
      backups: res.backups,
    };
  }

  async restore(args: {
    hostId?: string | null;
    projectId?: string | null;
    adapterId: string;
    scope: McpScope;
    backupName: string;
    signal?: AbortSignal;
  }) {
    const scopeCtx = await resolveScopeContext(this.bb, {
      hostId: args.hostId,
      projectId: args.projectId,
    });
    if (scopeCtx.host.status === "disconnected") {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Machine "${scopeCtx.host.hostName}" is offline.`,
      });
    }
    const settings = await this.getSettings();
    const normalized = normalizeAdapterId(args.adapterId) ?? args.adapterId;
    const res = await this.hostClient.call(
      "restoreBackup",
      {
        adapterId: normalized,
        scope: args.scope,
        projectPath: scopeCtx.projectPath,
        backupName: args.backupName,
        backupRetention: settings.backupRetention,
      },
      { hostId: scopeCtx.host.hostId, signal: args.signal, timeoutMs: 15_000 },
    );
    this.invalidateHostCache(scopeCtx.host.hostId);
    this.bb.rpc.experimental_invalidateAll();
    this.bb.realtime.publish("mcp-control:changed", {
      hostId: scopeCtx.host.hostId,
      paths: [res.restoredPath],
      rescanRequired: true,
      ts: Date.now(),
    });
    return res;
  }

  async listDirtyThreads(filter?: {
    hostId?: string | null;
    projectId?: string | null;
  }): Promise<DirtyThreadSummary[]> {
    const dirtyRows = this.reloadStore.listDirty();
    if (dirtyRows.length === 0) return [];
    const customProviders = await this.getCustomReloadProviders();
    const ids = dirtyRows.map((r) => r.threadId).slice(0, 200);
    const threads = await this.bb.sdk.threads
      .list({ threadIds: ids, includeHidden: true })
      .catch(() => []);
    const threadMap = new Map(threads.map((t) => [t.id, t]));

    const summaries: DirtyThreadSummary[] = [];
    for (const row of dirtyRows) {
      const thread = threadMap.get(row.threadId);
      if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) {
        continue;
      }
      if (
        filter?.hostId &&
        thread.environmentHostId &&
        thread.environmentHostId !== filter.hostId
      ) {
        continue;
      }
      if (filter?.projectId && thread.projectId !== filter.projectId) {
        continue;
      }
      summaries.push({
        threadId: thread.id,
        title: thread.title ?? thread.titleFallback ?? thread.id,
        providerId: thread.providerId,
        hostId: thread.environmentHostId,
        projectId: thread.projectId,
        dirtyReason: row.dirtyReason,
        dirtyAt: row.dirtyAt,
        epoch: row.epoch,
        supported: isProviderReloadSupported(thread.providerId, customProviders),
      });
    }
    return summaries;
  }

  async countReloadableDirtyThreads(): Promise<number> {
    const dirty = await this.listDirtyThreads();
    return dirty.filter((item) => item.supported).length;
  }
}

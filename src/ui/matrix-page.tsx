import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_PluginRpcCallError,
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalBadge,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyStatePanel } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type {
  AdapterStatus,
  BackupEntry,
  McpScope,
  McpServerRecord,
} from "../../contract.js";
import { getAdapterDefinition } from "../shared/adapters.js";
import type {
  DirtyThreadSummary,
  HostSummary,
  ProjectSummary,
  UiRpcContract,
} from "../../ui-contract.js";
import {
  setMatrixHostId,
  setMatrixProjectId,
  triggerMatrixRefresh,
  useMatrixStore,
} from "./matrix-store.js";

const GLOBAL_PROJECT_VALUE = "__global__";

interface ListResponse {
  hostId: string | null;
  hostName: string | null;
  hostOffline: boolean;
  hostError: string | null;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  adapters: AdapterStatus[];
  servers: McpServerRecord[];
  dirtyThreads: DirtyThreadSummary[];
}

interface PendingSharedConfirmation {
  serverName: string;
  scope: McpScope;
  adapterIds: "all" | string[];
  enabled: boolean;
  siblingNames: string[];
  expectedFileHashes: Record<string, string | null>;
}

interface ServerMatrixRow {
  readonly serverName: string;
  readonly scope: McpScope;
  readonly byAdapter: Map<string, McpServerRecord>;
  readonly primaryRecord: McpServerRecord;
}

function groupRowsByScope(
  servers: readonly McpServerRecord[],
  scope: McpScope,
): ServerMatrixRow[] {
  const grouped = new Map<string, Map<string, McpServerRecord>>();
  for (const server of servers) {
    if (server.scope !== scope) continue;
    let map = grouped.get(server.serverName);
    if (!map) {
      map = new Map<string, McpServerRecord>();
      grouped.set(server.serverName, map);
    }
    map.set(server.adapterId, server);
  }
  return Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([serverName, byAdapter]) => ({
      serverName,
      scope,
      byAdapter,
      primaryRecord: byAdapter.values().next().value!,
    }));
}

export function useDirtyThreadsBadge(): ExperimentalBadge | null {
  const rpc = useRpc<UiRpcContract>();
  const [dirtyCount, setDirtyCount] = useState(0);

  const refresh = useCallback(() => {
    rpc
      .call("mcpControl.v1.context", null)
      .then((res) => setDirtyCount(res.dirtyCount))
      .catch(() => {});
  }, [rpc]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRealtime("mcp-control:reload-state", refresh);
  useRealtime("mcp-control:changed", refresh);

  if (dirtyCount <= 0) return null;
  return {
    count: dirtyCount,
    tone: "warning",
    label: `${dirtyCount} active thread${dirtyCount === 1 ? "" : "s"} need reload`,
  };
}

export function MatrixHeaderControls() {
  const rpc = useRpc<UiRpcContract>();
  const bbCtx = useBbContext();
  const store = useMatrixStore();
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const initializedRef = useRef(false);

  const loadContext = useCallback(() => {
    rpc
      .call("mcpControl.v1.context", null)
      .then((res) => {
        setHosts(res.hosts);
        setProjects(res.projects);
        if (!initializedRef.current) {
          initializedRef.current = true;
          if (!store.hostId && res.hosts.length > 0) {
            const preferred =
              res.hosts.find((h) => h.isPrimary) ??
              res.hosts.find((h) => h.status === "connected") ??
              res.hosts[0]!;
            setMatrixHostId(preferred.id);
          }
          if (!store.projectId && bbCtx.projectId) {
            setMatrixProjectId(bbCtx.projectId);
          }
        }
      })
      .catch(() => {});
  }, [rpc, bbCtx.projectId, store.hostId, store.projectId]);

  useEffect(() => {
    loadContext();
  }, [loadContext, store.refreshCounter]);

  const effectiveHostId =
    store.hostId ?? hosts.find((h) => h.isPrimary)?.id ?? hosts[0]?.id ?? "";

  const hostProjects = useMemo(() => {
    const standard = projects.filter((p) => p.kind === "standard");
    if (!effectiveHostId) return standard;
    const onHost = standard.filter(
      (p) => p.hostIds.length === 0 || p.hostIds.includes(effectiveHostId),
    );
    return onHost.length > 0 ? onHost : standard;
  }, [projects, effectiveHostId]);

  return (
    <div className="flex flex-wrap items-center gap-2">
      {hosts.length > 0 ? (
        <Select
          value={effectiveHostId}
          onValueChange={(value) => setMatrixHostId(value)}
        >
          <SelectTrigger
            className="h-8 w-40 text-xs"
            aria-label="Select machine"
          >
            <SelectValue placeholder="Machine" />
          </SelectTrigger>
          <SelectContent>
            {hosts.map((host) => (
              <SelectItem key={host.id} value={host.id}>
                {host.name}
                {host.status === "disconnected" ? " (offline)" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      <Select
        value={store.projectId ?? GLOBAL_PROJECT_VALUE}
        onValueChange={(value) =>
          setMatrixProjectId(value === GLOBAL_PROJECT_VALUE ? null : value)
        }
      >
        <SelectTrigger
          className="h-8 w-48 text-xs"
          aria-label="Select scope or project"
        >
          <SelectValue placeholder="User / Global" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={GLOBAL_PROJECT_VALUE}>User / Global</SelectItem>
          {hostProjects.map((project) => (
            <SelectItem key={project.id} value={project.id}>
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8 px-2.5 text-xs"
        onClick={() => triggerMatrixRefresh()}
        aria-label="Refresh MCP configuration"
      >
        <Icon name="RefreshCw" className="size-3.5" aria-hidden />
        <span className="hidden sm:inline">Refresh</span>
      </Button>
    </div>
  );
}

export function McpMatrixPage() {
  const rpc = useRpc<UiRpcContract>();
  const navigate = useBbNavigate();
  const bbCtx = useBbContext();
  const store = useMatrixStore();
  const connectionState = useRealtimeConnectionState();

  const [data, setData] = useState<ListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<Set<string>>(new Set());
  const [sharedConfirm, setSharedConfirm] =
    useState<PendingSharedConfirmation | null>(null);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [backupAdapter, setBackupAdapter] = useState("claude-code");
  const [backupScope, setBackupScope] = useState<McpScope>("user");
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);

  const prevConnectionRef = useRef(connectionState);

  const effectiveProjectId = store.projectId ?? bbCtx.projectId ?? null;

  const fetchMatrix = useCallback(() => {
    setLoading((prev) => (data === null ? true : prev));
    rpc
      .call("mcpControl.v1.list", {
        hostId: store.hostId,
        projectId: store.projectId,
        threadId: bbCtx.threadId,
      })
      .then((res) => {
        setData(res);
        setError(null);
      })
      .catch((cause) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [rpc, store.hostId, store.projectId, bbCtx.threadId]);

  useEffect(() => {
    fetchMatrix();
  }, [fetchMatrix, store.refreshCounter]);

  useRealtime("mcp-control:changed", fetchMatrix);
  useRealtime("mcp-control:reload-state", fetchMatrix);

  useEffect(() => {
    const prev = prevConnectionRef.current;
    prevConnectionRef.current = connectionState;
    if (prev !== "connected" && connectionState === "connected") {
      fetchMatrix();
    }
  }, [connectionState, fetchMatrix]);

  const executeToggle = async (args: {
    serverName: string;
    scope: McpScope;
    adapterIds: "all" | string[];
    enabled: boolean;
    expectedFileHashes: Record<string, string | null>;
    allowSharedMutation?: boolean;
  }) => {
    const key = `${args.scope}:${args.serverName}:${Array.isArray(args.adapterIds) ? args.adapterIds.join(",") : "all"}`;
    setPendingKeys((prev) => new Set(prev).add(key));
    try {
      const res = await rpc.call("mcpControl.v1.toggle", {
        hostId: data?.hostId ?? store.hostId,
        projectId: data?.projectId ?? effectiveProjectId,
        threadId: bbCtx.threadId,
        serverName: args.serverName,
        scope: args.scope,
        adapterIds: args.adapterIds,
        enabled: args.enabled,
        expectedFileHashes: args.expectedFileHashes,
        ...(args.allowSharedMutation !== undefined
          ? { allowSharedMutation: args.allowSharedMutation }
          : {}),
      });

      const okResults = res.results.filter((r) => r.status === "ok");
      const failedResults = res.results.filter((r) => r.status !== "ok");

      if (okResults.some((r) => r.server?.globalOnly)) {
        toast.warning(
          `Antigravity updated "${args.serverName}" globally across all repositories on this machine.`,
        );
      } else if (res.reloadedThreadIds.length > 0) {
        toast.success(
          `${args.enabled ? "Enabled" : "Disabled"} "${args.serverName}" — ${res.reloadedThreadIds.length} thread(s) will reload on next message.`,
        );
      } else if (okResults.length > 0) {
        toast.success(
          `${args.enabled ? "Enabled" : "Disabled"} "${args.serverName}" across ${okResults.length} agent${okResults.length === 1 ? "" : "s"}.`,
        );
      }

      for (const fail of failedResults) {
        toast.error(
          `${getAdapterDefinition(fail.adapterId)?.displayName ?? fail.adapterId}: ${fail.message ?? fail.status}`,
        );
      }
      fetchMatrix();
    } catch (cause) {
      if (
        cause instanceof experimental_PluginRpcCallError &&
        cause.code === "conflict"
      ) {
        toast.error(
          "Config file changed externally on disk. Matrix refreshed — please retry.",
        );
        fetchMatrix();
      } else {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const requestToggle = (
    row: ServerMatrixRow,
    adapterIds: "all" | string[],
    enabled: boolean,
  ) => {
    const targetRecords =
      adapterIds === "all"
        ? Array.from(row.byAdapter.values()).filter((r) => !r.readOnly)
        : adapterIds
            .map((id) => row.byAdapter.get(id))
            .filter((r): r is McpServerRecord => Boolean(r));

    const expectedFileHashes: Record<string, string | null> = {};
    const siblingSet = new Set<string>();

    for (const rec of targetRecords) {
      expectedFileHashes[rec.adapterId] = rec.fileHash;
      if (
        rec.symlink &&
        rec.disableMechanism !== "override" &&
        rec.symlink.siblingAdapters.length > 0
      ) {
        for (const sibling of rec.symlink.siblingAdapters) {
          siblingSet.add(
            getAdapterDefinition(sibling)?.displayName ?? sibling,
          );
        }
      }
    }

    if (siblingSet.size > 0) {
      setSharedConfirm({
        serverName: row.serverName,
        scope: row.scope,
        adapterIds,
        enabled,
        siblingNames: Array.from(siblingSet).sort(),
        expectedFileHashes,
      });
      return;
    }

    void executeToggle({
      serverName: row.serverName,
      scope: row.scope,
      adapterIds,
      enabled,
      expectedFileHashes,
    });
  };

  const reloadOneThread = async (threadId: string) => {
    try {
      const res = await rpc.call("mcpControl.v1.reloadThread", { threadId });
      if (res.supported) {
        toast.success("Agent will reload on next message.");
      } else {
        toast.info(res.reason ?? "Reload is not supported for this provider.");
      }
      fetchMatrix();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const loadBackupsList = useCallback(
    async (adapterId: string, scope: McpScope) => {
      setBackupsLoading(true);
      try {
        const res = await rpc.call("mcpControl.v1.listBackups", {
          hostId: data?.hostId ?? store.hostId,
          projectId: data?.projectId ?? store.projectId,
          adapterId,
          scope,
        });
        setBackups(res.backups);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
        setBackups([]);
      } finally {
        setBackupsLoading(false);
      }
    },
    [rpc, data?.hostId, data?.projectId, store.hostId, store.projectId],
  );

  const visibleAdapters = useMemo(() => {
    if (!data) return [];
    const configuredIds = new Set(data.servers.map((s) => s.adapterId));
    const active = data.adapters.filter(
      (a) => a.installed || configuredIds.has(a.adapterId),
    );
    return active.length > 0 ? active : data.adapters;
  }, [data]);

  const projectRows = useMemo(
    () => (data ? groupRowsByScope(data.servers, "project") : []),
    [data],
  );
  const userRows = useMemo(
    () => (data ? groupRowsByScope(data.servers, "user") : []),
    [data],
  );

  const parseErrors = useMemo(
    () =>
      data?.adapters.flatMap((a) =>
        a.parseErrors.map((err) => ({ adapter: a.displayName, ...err })),
      ) ?? [],
    [data],
  );

  const reloadableDirtyThreads = useMemo(
    () => data?.dirtyThreads.filter((t) => t.supported) ?? [],
    [data],
  );

  const renderMatrixSection = (
    title: string,
    subtitle: string,
    rows: ServerMatrixRow[],
    scope: McpScope,
  ) => (
    <section className="space-y-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <p className="text-xs text-muted-foreground">{subtitle}</p>
        </div>
        <span className="text-xs text-muted-foreground">
          {rows.length} server{rows.length === 1 ? "" : "s"}
        </span>
      </div>

      {rows.length === 0 ? (
        <EmptyStatePanel className="py-5 text-xs">
          No {scope === "project" ? "project-scope" : "user-scope"} MCP servers
          configured on this machine
          {scope === "project" && !data?.projectPath
            ? " (select a project above to inspect project configs)."
            : "."}
        </EmptyStatePanel>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                <th className="min-w-56 px-3 py-2.5 font-medium">MCP Server</th>
                <th className="w-20 px-2 py-2.5 text-center font-medium">
                  All
                </th>
                {visibleAdapters.map((adapter) => (
                  <th
                    key={adapter.adapterId}
                    className="min-w-20 px-2 py-2.5 text-center font-medium"
                  >
                    {adapter.shortName}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => {
                const mutableRecords = Array.from(row.byAdapter.values()).filter(
                  (r) => !r.readOnly,
                );
                const allEnabled =
                  mutableRecords.length > 0 &&
                  mutableRecords.every((r) => r.enabled);
                const masterKey = `${row.scope}:${row.serverName}:all`;
                const sample = row.primaryRecord;
                const linkedRecord = Array.from(row.byAdapter.values()).find(
                  (r) => r.symlink !== null,
                );

                return (
                  <tr
                    key={`${row.scope}:${row.serverName}`}
                    className="hover:bg-muted/20"
                  >
                    <td className="px-3 py-2.5 align-middle">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">
                          {row.serverName}
                        </span>
                        <Badge
                          variant="secondary"
                          className="px-1.5 py-0 text-[10px] font-normal uppercase"
                        >
                          {sample.transport}
                        </Badge>
                        {sample.hasSecrets ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Badge
                                variant="outline"
                                className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
                              >
                                <Icon
                                  name="Lock"
                                  className="mr-1 size-2.5"
                                  aria-hidden
                                />
                                {sample.envKeys.length +
                                  sample.headerKeys.length >
                                0
                                  ? `${sample.envKeys.length + sample.headerKeys.length} keys`
                                  : "secret"}
                              </Badge>
                            </TooltipTrigger>
                            <TooltipContent>
                              Secret values stay on the host and are never sent
                              to the browser.
                            </TooltipContent>
                          </Tooltip>
                        ) : null}
                        {linkedRecord?.symlink ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Badge
                                variant="outline"
                                className="px-1.5 py-0 text-[10px] font-normal"
                              >
                                Linked → {linkedRecord.symlink.targetPath}
                              </Badge>
                            </TooltipTrigger>
                            <TooltipContent>
                              Shared file across:{" "}
                              {[
                                linkedRecord.adapterId,
                                ...linkedRecord.symlink.siblingAdapters,
                              ]
                                .map(
                                  (id) =>
                                    getAdapterDefinition(id)?.displayName ?? id,
                                )
                                .join(", ")}
                            </TooltipContent>
                          </Tooltip>
                        ) : null}
                        {sample.stashed ? (
                          <Badge
                            variant="outline"
                            className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
                          >
                            stashed
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        {sample.commandOrUrl ? (
                          <span className="max-w-xs truncate font-mono">
                            {sample.commandOrUrl}
                          </span>
                        ) : null}
                        {sample.originLabel ? (
                          <span className="truncate">{sample.originLabel}</span>
                        ) : null}
                      </div>
                    </td>

                    <td className="px-2 py-2.5 text-center align-middle">
                      {mutableRecords.length > 0 ? (
                        <div className="flex justify-center">
                          <Switch
                            checked={allEnabled}
                            disabled={
                              Boolean(data?.hostOffline) ||
                              pendingKeys.has(masterKey)
                            }
                            onCheckedChange={(checked) =>
                              requestToggle(row, "all", checked)
                            }
                            aria-label={`Toggle ${row.serverName} for all agents (${row.scope})`}
                          />
                        </div>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>

                    {visibleAdapters.map((adapter) => {
                      const rec = row.byAdapter.get(adapter.adapterId);
                      if (!rec) {
                        if (
                          row.scope === "project" &&
                          !adapter.supportsProjectScope
                        ) {
                          return (
                            <td
                              key={adapter.adapterId}
                              className="px-2 py-2.5 text-center align-middle"
                            >
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="text-[11px] text-muted-foreground">
                                    Global only
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent>
                                  {adapter.displayName} only supports global
                                  user-scope MCPs.
                                </TooltipContent>
                              </Tooltip>
                            </td>
                          );
                        }
                        return (
                          <td
                            key={adapter.adapterId}
                            className="px-2 py-2.5 text-center align-middle text-muted-foreground"
                          >
                            —
                          </td>
                        );
                      }

                      if (rec.readOnly) {
                        return (
                          <td
                            key={adapter.adapterId}
                            className="px-2 py-2.5 text-center align-middle"
                          >
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Badge
                                  variant="outline"
                                  className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
                                >
                                  {rec.enabled ? "On (RO)" : "Off (RO)"}
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>
                                {rec.readOnlyReason ?? "Read-only entry"}
                              </TooltipContent>
                            </Tooltip>
                          </td>
                        );
                      }

                      const cellKey = `${row.scope}:${row.serverName}:${adapter.adapterId}`;
                      return (
                        <td
                          key={adapter.adapterId}
                          className="px-2 py-2.5 text-center align-middle"
                        >
                          <div className="flex justify-center">
                            <Switch
                              checked={rec.enabled}
                              disabled={
                                Boolean(data?.hostOffline) ||
                                pendingKeys.has(cellKey)
                              }
                              onCheckedChange={(checked) =>
                                requestToggle(row, [adapter.adapterId], checked)
                              }
                              aria-label={`${adapter.displayName} ${row.serverName} (${row.scope})`}
                            />
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

  return (
    <TooltipProvider delayDuration={200}>
      <div className="h-full min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-5 p-4 md:p-5">
          {data?.hostOffline ? (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs"
            >
              <div className="space-y-0.5">
                <p className="font-medium text-foreground">
                  Machine &ldquo;{data.hostName ?? data.hostId}&rdquo; is offline
                </p>
                <p className="text-muted-foreground">
                  {data.hostError ??
                    "Showing last-known MCP status. Reconnect the machine daemon to toggle servers."}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => triggerMatrixRefresh()}
              >
                Retry
              </Button>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          {parseErrors.length > 0 ? (
            <div
              role="alert"
              className="space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs"
            >
              <p className="font-medium text-destructive">
                Malformed MCP config file detected (left untouched on disk):
              </p>
              {parseErrors.map((err, idx) => (
                <p key={idx} className="font-mono text-destructive">
                  [{err.adapter}] {err.filePath}
                  {err.line !== null
                    ? `:${err.line}${err.column !== null ? `:${err.column}` : ""}`
                    : ""}{" "}
                  — {err.message}
                </p>
              ))}
            </div>
          ) : null}

          {reloadableDirtyThreads.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-border bg-card px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  Active threads needing reload ({reloadableDirtyThreads.length})
                </span>
                <span className="text-[11px] text-muted-foreground">
                  Reload applies cleanly on the next turn without interrupting
                  history.
                </span>
              </div>
              <div className="divide-y divide-border">
                {reloadableDirtyThreads.map((thread) => (
                  <div
                    key={thread.threadId}
                    className="flex items-center justify-between gap-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <button
                        type="button"
                        className="truncate font-medium text-foreground hover:underline"
                        onClick={() => navigate.toThread(thread.threadId)}
                      >
                        {thread.title}
                      </button>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {thread.providerId} · {thread.dirtyReason ?? "MCP changed"}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 text-xs"
                      onClick={() => void reloadOneThread(thread.threadId)}
                    >
                      <Icon name="RotateCw" className="size-3.5" aria-hidden />
                      Reload
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {loading && !data ? (
            <EmptyStatePanel className="py-10">
              Scanning MCP configurations on machine…
            </EmptyStatePanel>
          ) : data ? (
            <>
              {data.projectId
                ? renderMatrixSection(
                    `Project Scope (${data.projectName ?? data.projectId})`,
                    data.projectPath
                      ? `Repository root: ${data.projectPath}`
                      : "No checkout path resolved on this machine.",
                    projectRows,
                    "project",
                  )
                : null}

              {renderMatrixSection(
                "User / Global Scope",
                "Applies globally across repositories on this machine unless overridden per project.",
                userRows,
                "user",
              )}

              <div className="flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                <span>
                  Edits take atomic backups on the host before writing.
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={data.hostOffline}
                  onClick={() => {
                    const firstAdapter =
                      visibleAdapters[0]?.adapterId ?? "claude-code";
                    setBackupAdapter(firstAdapter);
                    setBackupScope(data.projectPath ? "project" : "user");
                    setBackupsOpen(true);
                    void loadBackupsList(
                      firstAdapter,
                      data.projectPath ? "project" : "user",
                    );
                  }}
                >
                  Config backups…
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </div>

      <Dialog
        open={sharedConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setSharedConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit shared symlinked config?</DialogTitle>
            <DialogDescription>
              {sharedConfirm
                ? `Toggling "${sharedConfirm.serverName}" writes directly to a symlinked MCP file shared with: ${sharedConfirm.siblingNames.join(", ")}. Those agents will also see the change.`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSharedConfirm(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (!sharedConfirm) return;
                const next = sharedConfirm;
                setSharedConfirm(null);
                void executeToggle({
                  serverName: next.serverName,
                  scope: next.scope,
                  adapterIds: next.adapterIds,
                  enabled: next.enabled,
                  expectedFileHashes: next.expectedFileHashes,
                  allowSharedMutation: true,
                });
              }}
            >
              Update shared file
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={backupsOpen} onOpenChange={setBackupsOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Restore host MCP backup</DialogTitle>
            <DialogDescription>
              Pick an agent and scope to view or restore automatic pre-edit
              backups on {data?.hostName ?? "this machine"}.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap gap-2">
            <Select
              value={backupAdapter}
              onValueChange={(val) => {
                setBackupAdapter(val);
                void loadBackupsList(val, backupScope);
              }}
            >
              <SelectTrigger className="h-8 w-44 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(data?.adapters ?? []).map((a) => (
                  <SelectItem key={a.adapterId} value={a.adapterId}>
                    {a.displayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={backupScope}
              onValueChange={(val) => {
                const nextScope = val as McpScope;
                setBackupScope(nextScope);
                void loadBackupsList(backupAdapter, nextScope);
              }}
            >
              <SelectTrigger className="h-8 w-32 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="user">User</SelectItem>
                <SelectItem value="project" disabled={!data?.projectPath}>
                  Project
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="max-h-64 overflow-y-auto rounded-md border border-border">
            {backupsLoading ? (
              <p className="p-4 text-xs text-muted-foreground">
                Loading backups…
              </p>
            ) : backups.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">
                No backups found for this agent and scope.
              </p>
            ) : (
              <ul className="divide-y divide-border text-xs">
                {backups.map((b) => (
                  <li
                    key={b.backupName}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-foreground">
                        {b.backupName}
                      </p>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {new Date(b.createdAt).toLocaleString()} · {b.targetPath}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 text-xs"
                      onClick={() => {
                        void rpc
                          .call("mcpControl.v1.restore", {
                            hostId: data?.hostId ?? store.hostId,
                            projectId: data?.projectId ?? store.projectId,
                            adapterId: backupAdapter,
                            scope: backupScope,
                            backupName: b.backupName,
                          })
                          .then(() => {
                            toast.success(`Restored ${b.backupName}`);
                            setBackupsOpen(false);
                            fetchMatrix();
                          })
                          .catch((cause) => {
                            toast.error(
                              cause instanceof Error
                                ? cause.message
                                : String(cause),
                            );
                          });
                      }}
                    >
                      Restore
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}

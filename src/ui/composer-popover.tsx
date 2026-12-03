import { useCallback, useEffect, useMemo, useState } from "react";
import {
  experimental_PluginRpcCallError,
  useBbContext,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import type { McpServerRecord } from "../../contract.js";
import { findAdapterForProvider, getAdapterDefinition } from "../shared/adapters.js";
import type { ThreadMcpStatus, UiRpcContract } from "../../ui-contract.js";

export function ComposerMcpAction() {
  const composer = useComposer();
  const bbCtx = useBbContext();
  const navigate = useBbNavigate();
  const rpc = useRpc<UiRpcContract>();

  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ThreadMcpStatus | null>(null);
  const [servers, setServers] = useState<McpServerRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyServer, setBusyServer] = useState<string | null>(null);

  const threadId =
    composer.scope.kind === "thread" ? composer.scope.threadId : bbCtx.threadId;

  const refreshStatus = useCallback(() => {
    if (!threadId) return;
    rpc
      .call("mcpControl.v1.threadStatus", { threadIds: [threadId] })
      .then((res) => {
        setStatus(res.statuses[threadId] ?? null);
      })
      .catch(() => {});
  }, [rpc, threadId]);

  const loadServers = useCallback(() => {
    if (!threadId) return;
    setLoading(true);
    rpc
      .call("mcpControl.v1.list", {
        hostId: status?.hostId ?? null,
        projectId: status?.projectId ?? bbCtx.projectId,
        threadId,
      })
      .then((res) => {
        const providerId =
          status?.providerId ?? composer.selection?.providerId ?? null;
        const targetAdapterId =
          status?.adapterId ??
          (providerId ? findAdapterForProvider(providerId)?.id ?? null : null);
        const filtered = targetAdapterId
          ? res.servers.filter((s) => s.adapterId === targetAdapterId)
          : res.servers;
        setServers(filtered);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [
    rpc,
    threadId,
    status?.hostId,
    status?.projectId,
    status?.providerId,
    status?.adapterId,
    bbCtx.projectId,
    composer.selection?.providerId,
  ]);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (open) {
      loadServers();
    }
  }, [open, loadServers]);

  useRealtime("mcp-control:changed", () => {
    refreshStatus();
    if (open) loadServers();
  });
  useRealtime("mcp-control:reload-state", refreshStatus);

  const agentAdapterId =
    status?.adapterId ??
    (composer.selection?.providerId
      ? findAdapterForProvider(composer.selection.providerId)?.id ?? null
      : null);

  const projectServers = useMemo(
    () => servers.filter((s) => s.scope === "project"),
    [servers],
  );
  const userServers = useMemo(
    () => servers.filter((s) => s.scope === "user"),
    [servers],
  );

  if (!threadId || !agentAdapterId) {
    return null;
  }

  const enabledCount = status?.enabledCount ?? servers.filter((s) => s.enabled).length;
  const totalCount = status?.totalCount ?? servers.length;
  const isDirty = status?.dirty === true;
  const adapterLabel =
    getAdapterDefinition(agentAdapterId)?.shortName ?? agentAdapterId;

  const handleToggle = async (rec: McpServerRecord, checked: boolean) => {
    setBusyServer(`${rec.scope}:${rec.serverName}`);
    try {
      const allowShared =
        rec.symlink &&
        rec.disableMechanism !== "override" &&
        rec.symlink.siblingAdapters.length > 0
          ? true
          : undefined;
      const res = await rpc.call("mcpControl.v1.toggle", {
        hostId: status?.hostId ?? null,
        projectId: status?.projectId ?? bbCtx.projectId,
        threadId,
        serverName: rec.serverName,
        scope: rec.scope,
        adapterIds: [rec.adapterId],
        enabled: checked,
        expectedFileHashes: { [rec.adapterId]: rec.fileHash },
        ...(allowShared !== undefined ? { allowSharedMutation: allowShared } : {}),
      });
      if (res.reloadedThreadIds.includes(threadId)) {
        toast.success("Agent will reload on next message.");
      }
      refreshStatus();
      loadServers();
    } catch (cause) {
      if (
        cause instanceof experimental_PluginRpcCallError &&
        cause.code === "conflict"
      ) {
        toast.error("Config changed externally on disk; refreshed.");
        loadServers();
      } else {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setBusyServer(null);
    }
  };

  const handleReload = async () => {
    try {
      const res = await rpc.call("mcpControl.v1.reloadThread", { threadId });
      if (res.supported) {
        toast.success("Agent will reload on next message.");
      } else {
        toast.info(res.reason ?? "Start a new thread for Codex.");
      }
      refreshStatus();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const renderGroup = (label: string, items: McpServerRecord[]) => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-1">
        <p className="px-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          {label}
        </p>
        <div className="divide-y divide-border rounded-md border border-border">
          {items.map((rec) => {
            const key = `${rec.scope}:${rec.serverName}`;
            return (
              <div
                key={key}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium text-foreground">
                      {rec.serverName}
                    </span>
                    <Badge
                      variant="secondary"
                      className="px-1 py-0 text-[10px] font-normal uppercase"
                    >
                      {rec.transport}
                    </Badge>
                  </div>
                  {rec.originLabel ? (
                    <p className="truncate text-[10px] text-muted-foreground">
                      {rec.originLabel}
                    </p>
                  ) : null}
                </div>
                {rec.readOnly ? (
                  <Badge
                    variant="outline"
                    className="px-1.5 py-0 text-[10px] text-muted-foreground"
                  >
                    RO
                  </Badge>
                ) : (
                  <Switch
                    checked={rec.enabled}
                    disabled={busyServer === key}
                    onCheckedChange={(checked) => void handleToggle(rec, checked)}
                    aria-label={`Toggle ${rec.serverName} (${rec.scope})`}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="relative h-7 gap-1.5 rounded-md px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
          aria-label={`MCP servers for ${adapterLabel}: ${enabledCount} of ${totalCount} enabled`}
        >
          <Icon name="SlidersHorizontal" className="size-3.5" aria-hidden />
          <span>
            MCP:{" "}
            {status?.totalCount !== null && status?.totalCount !== undefined
              ? `${enabledCount}/${totalCount}`
              : totalCount > 0
                ? `${enabledCount}/${totalCount}`
                : "—"}
          </span>
          {isDirty ? (
            <span
              className="size-1.5 rounded-full bg-destructive"
              aria-label="Reload needed"
            />
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-80 space-y-3 p-3"
        mobileTitle={`${adapterLabel} MCP Servers`}
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold text-foreground">
              {adapterLabel} MCPs
            </p>
            <p className="text-[11px] text-muted-foreground">
              Toggle servers before sending your next prompt.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-[11px]"
            onClick={() => {
              setOpen(false);
              navigate.toPluginPanel("mcps");
            }}
          >
            Matrix
          </Button>
        </div>

        <div className="max-h-64 space-y-2.5 overflow-y-auto">
          {loading && servers.length === 0 ? (
            <p className="py-3 text-center text-xs text-muted-foreground">
              Loading MCP servers…
            </p>
          ) : servers.length === 0 ? (
            <p className="py-3 text-center text-xs text-muted-foreground">
              No MCP servers configured for {adapterLabel}.
            </p>
          ) : (
            <>
              {renderGroup("Project Scope", projectServers)}
              {renderGroup("User / Global Scope", userServers)}
            </>
          )}
        </div>

        {isDirty ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-2 text-xs">
            <span className="min-w-0 text-[11px] text-foreground">
              {status?.supported
                ? "Config changed — Reload agent before next turn"
                : "Config changed — Start a new thread for Codex"}
            </span>
            {status?.supported ? (
              <Button
                type="button"
                size="sm"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => void handleReload()}
              >
                Reload
              </Button>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

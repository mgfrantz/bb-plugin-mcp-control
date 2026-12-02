import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useRealtime,
  useRpc,
  type PluginThreadActionDataInput,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { ThreadMcpStatus, UiRpcContract } from "../../ui-contract.js";

export interface ThreadReloadData {
  readonly statuses: ReadonlyMap<string, ThreadMcpStatus>;
  readonly reload: (threadId: string) => Promise<void>;
}

export function useThreadReloadData({
  threadIds,
}: PluginThreadActionDataInput): ThreadReloadData {
  const rpc = useRpc<UiRpcContract>();
  const [statusMap, setStatusMap] = useState<Map<string, ThreadMcpStatus>>(
    () => new Map(),
  );
  const trackedIdsRef = useRef<readonly string[]>(threadIds);
  trackedIdsRef.current = threadIds;

  const fetchBatch = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      rpc
        .call("mcpControl.v1.threadStatus", {
          threadIds: ids.slice(0, 200),
        })
        .then((res) => {
          setStatusMap((prev) => {
            const next = new Map(prev);
            for (const [id, st] of Object.entries(res.statuses)) {
              next.set(id, st);
            }
            return next;
          });
        })
        .catch(() => {});
    },
    [rpc],
  );

  const threadKey = useMemo(() => threadIds.join(","), [threadIds]);

  useEffect(() => {
    const missing = threadIds.filter((id) => !statusMap.has(id));
    if (missing.length > 0) {
      fetchBatch(missing);
    }
  }, [threadKey, fetchBatch]);

  const refreshAllVisible = useCallback(() => {
    fetchBatch(trackedIdsRef.current);
  }, [fetchBatch]);

  useRealtime("mcp-control:reload-state", refreshAllVisible);
  useRealtime("mcp-control:changed", refreshAllVisible);

  const reload = useCallback(
    async (threadId: string) => {
      try {
        const res = await rpc.call("mcpControl.v1.reloadThread", { threadId });
        if (res.supported) {
          toast.success("Agent will reload on next message.");
        } else {
          toast.info(res.reason ?? "Reload unsupported for this provider.");
        }
        fetchBatch([threadId]);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [rpc, fetchBatch],
  );

  return { statuses: statusMap, reload };
}

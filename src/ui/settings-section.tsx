import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import {
  useBbNavigate,
  useRpc,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ADAPTER_DEFINITIONS, parseCustomReloadProviders } from "../shared/adapters.js";
import type { UiRpcContract } from "../../ui-contract.js";

function SettingsList({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      {children}
    </div>
  );
}

function SettingsListItem({
  title,
  description,
  trailing,
}: {
  title: ReactNode;
  description?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-0.5">
        <div className="text-sm font-medium text-foreground">{title}</div>
        {description ? (
          <div className="text-xs text-muted-foreground">{description}</div>
        ) : null}
      </div>
      {trailing ? <div className="shrink-0">{trailing}</div> : null}
    </div>
  );
}

export function McpControlSettingsSection() {
  const { values } = useSettings();
  const navigate = useBbNavigate();
  const rpc = useRpc<UiRpcContract>();
  const [reloadableProviders, setReloadableProviders] = useState<string[]>([]);

  useEffect(() => {
    rpc
      .call("mcpControl.v1.context", null)
      .then((res) => setReloadableProviders(res.reloadableProviders))
      .catch(() => {});
  }, [rpc]);

  const includeCursor = values?.includeCursor === true;
  const includeVscode = values?.includeVscode === true;
  const parsedCustom = parseCustomReloadProviders(
    typeof values?.customReloadProviders === "string"
      ? values.customReloadProviders
      : "",
  );

  return (
    <div className="space-y-4">
      <SettingsList>
        <SettingsListItem
          title="Agent Adapters"
          description="Adapters scanned across enrolled machines. Cursor and VS Code are opt-in via settings above."
          trailing={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => navigate.toPluginPanel("mcps")}
            >
              <Icon name="SlidersHorizontal" className="size-3.5" aria-hidden />
              Open Matrix
            </Button>
          }
        />
        <SettingsListItem
          title="Active Adapter Coverage"
          description={
            <div className="mt-1 flex flex-wrap gap-1.5">
              {ADAPTER_DEFINITIONS.map((def) => {
                const enabled =
                  !def.optIn ||
                  (def.id === "cursor" && includeCursor) ||
                  (def.id === "vscode" && includeVscode);
                return (
                  <Badge
                    key={def.id}
                    variant={enabled ? "secondary" : "outline"}
                    className="text-[11px] font-normal"
                  >
                    {def.displayName}
                    {!enabled ? " (off)" : ""}
                  </Badge>
                );
              })}
            </div>
          }
        />
        <SettingsListItem
          title="Thread Reload Support"
          description={
            <div className="space-y-1">
              <p>
                Registered providers:{" "}
                <span className="font-mono text-foreground">
                  {reloadableProviders.join(", ") || "loading…"}
                </span>
              </p>
              <p>
                Codex is never registered because its session bridge does not
                rebuild on environment changes (start a new thread for Codex).
                Run <code>bb plugin reload mcp-control</code> after editing{" "}
                <code>customReloadProviders</code>
                {parsedCustom.valid.length > 0
                  ? ` (${parsedCustom.valid.join(", ")})`
                  : ""}
                .
              </p>
            </div>
          }
        />
      </SettingsList>
    </div>
  );
}

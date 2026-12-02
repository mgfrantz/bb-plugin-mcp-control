import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { ComposerMcpAction } from "./src/ui/composer-popover.js";
import {
  MatrixHeaderControls,
  McpMatrixPage,
  useDirtyThreadsBadge,
} from "./src/ui/matrix-page.js";
import { McpControlSettingsSection } from "./src/ui/settings-section.js";
import { useThreadReloadData } from "./src/ui/thread-reload-action.js";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "mcps",
    title: "MCP Control",
    icon: "SlidersHorizontal",
    path: "mcps",
    component: McpMatrixPage,
    headerContent: MatrixHeaderControls,
    experimental_useBadge: useDirtyThreadsBadge,
  });

  app.composer.customize({
    id: "mcp-composer",
    scopes: ["thread"],
    actions: [
      {
        id: "mcp-popover",
        component: ComposerMcpAction,
      },
    ],
  });

  app.slots.experimental_threadAction({
    id: "reload-agent",
    title: "Reload agent",
    icon: "RotateCw",
    group: "mcp-control",
    placement: "header",
    useData: useThreadReloadData,
    item: ({ thread, data }) => {
      const status = data.statuses.get(thread.id);
      if (!status || !status.supported) return null;
      return {
        label: status.dirty ? "Reload agent •" : "Reload agent",
        detail: status.dirty
          ? `MCP changed (${status.dirtyReason ?? "updated"}) — click to reload on next turn`
          : "Reload agent session on next turn",
        icon: "RotateCw",
        run: () => data.reload(thread.id),
      };
    },
  });

  app.slots.settingsSection({
    id: "mcp-control-overview",
    title: "Adapter & Reload Coverage",
    description:
      "Status of agent adapters and live thread reload integration.",
    component: McpControlSettingsSection,
  });
});

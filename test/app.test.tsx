// @vitest-environment jsdom
import {
  loadPluginApp,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetMatrixStore } from "../src/ui/matrix-store.js";

describe("frontend plugin UI", () => {
  beforeEach(() => {
    resetMatrixStore();
  });

  it("validates registrations with loadPluginApp and renders matrix, header reload, and composer popover", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.navPanels).toHaveLength(1);
    expect(app.navPanels[0]!.id).toBe("mcps");
    expect(app.composerCustomizations).toHaveLength(1);
    expect(app.threadActions).toHaveLength(1);
    expect(app.threadActions[0]!.placement).toBe("header");
    expect(app.settingsSections).toHaveLength(1);

    const toggleMock = vi.fn(async () => ({
      results: [],
      affectedThreads: [],
      reloadedThreadIds: [],
    }));
    const reloadMock = vi.fn(async () => ({
      threadId: "thr_claude",
      providerId: "claude-code",
      epoch: 1,
      supported: true,
      reason: null,
      dirty: false,
      dirtyReason: null,
      lastReloadedAt: Date.now(),
    }));

    const sampleServers = [
      {
        adapterId: "claude-code",
        serverName: "annotation",
        scope: "project",
        enabled: true,
        transport: "stdio",
        commandOrUrl: "npx",
        envKeys: ["TOKEN"],
        headerKeys: [],
        hasSecrets: true,
        configPath: "/repo/.mcp.json",
        realPath: "/repo/.mcp.json",
        fileHash: "h1",
        originLabel: "via .mcp.json",
        disableMechanism: "override",
        stashed: false,
        globalOnly: false,
        readOnly: false,
        readOnlyReason: null,
        symlink: null,
      },
      {
        adapterId: "pi",
        serverName: "annotation",
        scope: "project",
        enabled: true,
        transport: "stdio",
        commandOrUrl: "npx",
        envKeys: ["TOKEN"],
        headerKeys: [],
        hasSecrets: true,
        configPath: "/repo/.pi/mcp.json",
        realPath: "/repo/.mcp.json",
        fileHash: "h1",
        originLabel: null,
        disableMechanism: "native",
        stashed: false,
        globalOnly: false,
        readOnly: false,
        readOnlyReason: null,
        symlink: {
          isSymlink: true,
          linkPath: "/repo/.pi/mcp.json",
          targetPath: "../.mcp.json",
          realPath: "/repo/.mcp.json",
          broken: false,
          siblingAdapters: ["claude-code"],
        },
      },
    ];

    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "" },
      {
        rpc: {
          "mcpControl.v1.context": () => ({
            hosts: [
              {
                id: "host_1",
                name: "spark",
                status: "connected",
                type: "persistent",
                isPrimary: true,
              },
            ],
            projects: [
              {
                id: "proj_1",
                name: "Repo",
                kind: "standard",
                hostIds: ["host_1"],
              },
            ],
            settings: {
              autoReloadOnToggle: false,
              includeCursor: false,
              includeVscode: false,
              customReloadProviders: "",
              backupRetention: 20,
            },
            reloadableProviders: ["claude-code", "pi"],
            dirtyCount: 1,
          }),
          "mcpControl.v1.list": () => ({
            hostId: "host_1",
            hostName: "spark",
            hostOffline: false,
            hostError: null,
            projectId: "proj_1",
            projectName: "Repo",
            projectPath: "/repo",
            adapters: [
              {
                adapterId: "claude-code",
                displayName: "Claude Code",
                shortName: "Claude",
                providerIds: ["claude-code"],
                installed: true,
                optIn: false,
                supportsProjectScope: true,
                supportsReload: true,
                userConfigPath: "/home/.claude.json",
                projectConfigPath: "/repo/.mcp.json",
                parseErrors: [],
              },
              {
                adapterId: "pi",
                displayName: "Pi",
                shortName: "Pi",
                providerIds: ["pi"],
                installed: true,
                optIn: false,
                supportsProjectScope: true,
                supportsReload: true,
                userConfigPath: null,
                projectConfigPath: "/repo/.pi/mcp.json",
                parseErrors: [],
              },
              {
                adapterId: "acp-antigravity",
                displayName: "Antigravity",
                shortName: "Antigravity",
                providerIds: ["acp-antigravity", "antigravity-cli"],
                installed: true,
                optIn: false,
                supportsProjectScope: false,
                supportsReload: true,
                userConfigPath: "/home/.gemini/config/mcp_config.json",
                projectConfigPath: null,
                parseErrors: [],
              },
            ],
            servers: sampleServers,
            symlinkGroups: [],
            dirtyThreads: [],
          }),
          "mcpControl.v1.toggle": toggleMock,
          "mcpControl.v1.reloadThread": reloadMock,
        },
        context: { projectId: "proj_1", threadId: null },
      },
    );

    await slot.findByText("annotation");
    expect(slot.getByText("Linked → ../.mcp.json")).toBeTruthy();
    expect(slot.getByText("Global only")).toBeTruthy();

    const claudeSwitch = slot.getByRole("switch", {
      name: "Claude Code annotation (project)",
    });
    fireEvent.click(claudeSwitch);
    expect(toggleMock).toHaveBeenCalledTimes(1);
    slot.lifecycle.unmount();

    // Test ComposerMcpAction popover & dirty reload banner
    const ComposerAction = app.composerCustomizations[0]!.actions![0]!.component;
    const composerSlot = renderSlot(
      { component: ComposerAction },
      {},
      {
        context: { projectId: "proj_1", threadId: "thr_claude" },
        composer: {
          scope: { kind: "thread", threadId: "thr_claude" },
          selection: { providerId: "claude-code" },
        },
        rpc: {
          "mcpControl.v1.threadStatus": () => ({
            statuses: {
              thr_claude: {
                threadId: "thr_claude",
                providerId: "claude-code",
                hostId: "host_1",
                projectId: "proj_1",
                supported: true,
                dirty: true,
                dirtyReason: "mcp:annotation disabled",
                dirtyAt: 1000,
                epoch: 0,
                lastReloadedAt: null,
                adapterId: "claude-code",
                enabledCount: 1,
                totalCount: 2,
              },
            },
          }),
          "mcpControl.v1.list": () => ({
            hostId: "host_1",
            hostName: "spark",
            hostOffline: false,
            hostError: null,
            projectId: "proj_1",
            projectName: "Repo",
            projectPath: "/repo",
            adapters: [],
            servers: sampleServers,
            symlinkGroups: [],
            dirtyThreads: [],
          }),
          "mcpControl.v1.reloadThread": reloadMock,
        },
      },
    );

    const pill = await composerSlot.findByText("MCP: 1/2");
    fireEvent.click(pill);
    await composerSlot.findByText("Config changed — Reload agent before next turn");
    const reloadBtn = composerSlot.getByRole("button", { name: "Reload" });
    fireEvent.click(reloadBtn);
    expect(reloadMock).toHaveBeenCalledWith({ threadId: "thr_claude" });
    composerSlot.lifecycle.unmount();

    // Test header thread action: hidden for codex, active for claude-code
    const headerAction = app.threadActions[0]!;
    function HeaderProbe() {
      const data = headerAction.useData!({
        threadIds: ["thr_claude", "thr_codex"],
      }) as any;
      const claudeItem = headerAction.item({
        thread: {
          id: "thr_claude",
          projectId: "proj_1",
          parentThreadId: null,
          parentNotifications: "auto",
          archivedAt: null,
          pinnedAt: null,
          sectionId: null,
          isUnread: false,
          status: "idle",
          environment: { id: "env_1", path: "/repo" },
        },
        data,
        sdk: {} as any,
        navigate: {} as any,
        experimental_panel: {} as any,
      });
      const codexItem = headerAction.item({
        thread: {
          id: "thr_codex",
          projectId: "proj_1",
          parentThreadId: null,
          parentNotifications: "auto",
          archivedAt: null,
          pinnedAt: null,
          sectionId: null,
          isUnread: false,
          status: "idle",
          environment: { id: "env_1", path: "/repo" },
        },
        data,
        sdk: {} as any,
        navigate: {} as any,
        experimental_panel: {} as any,
      });
      return (
        <div>
          <span data-testid="claude-label">{claudeItem ? claudeItem.label : "none"}</span>
          <span data-testid="codex-label">{codexItem ? codexItem.label : "none"}</span>
          {claudeItem ? (
            <button type="button" onClick={() => void claudeItem.run({ requestRename: () => {} })}>
              TriggerReload
            </button>
          ) : null}
        </div>
      );
    }

    const headerSlot = renderSlot(
      { component: HeaderProbe },
      {},
      {
        rpc: {
          "mcpControl.v1.threadStatus": () => ({
            statuses: {
              thr_claude: {
                threadId: "thr_claude",
                providerId: "claude-code",
                hostId: "host_1",
                projectId: "proj_1",
                supported: true,
                dirty: true,
                dirtyReason: "mcp:annotation disabled",
                dirtyAt: 1000,
                epoch: 0,
                lastReloadedAt: null,
                adapterId: "claude-code",
                enabledCount: 1,
                totalCount: 2,
              },
              thr_codex: {
                threadId: "thr_codex",
                providerId: "codex",
                hostId: "host_1",
                projectId: "proj_1",
                supported: false,
                dirty: true,
                dirtyReason: "mcp:ramp disabled",
                dirtyAt: 1000,
                epoch: 0,
                lastReloadedAt: null,
                adapterId: "codex",
                enabledCount: 0,
                totalCount: 1,
              },
            },
          }),
          "mcpControl.v1.reloadThread": reloadMock,
        },
      },
    );

    await headerSlot.findByText("Reload agent •");
    expect(headerSlot.getByTestId("codex-label").textContent).toBe("none");
    fireEvent.click(headerSlot.getByRole("button", { name: "TriggerReload" }));
    expect(reloadMock).toHaveBeenCalledTimes(2);
    headerSlot.lifecycle.unmount();
  });
});

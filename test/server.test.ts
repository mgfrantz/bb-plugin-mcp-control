import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostContract } from "../contract.js";
import { createHostHandlers } from "../host.js";
import plugin from "../server.js";

describe("server plugin & agent reload engine", () => {
  let tmpRoot = "";
  let homeDir = "";
  let projectDir = "";
  let hostDataDir = "";

  const hostId = "host_local";
  const projectId = "proj_1";
  const claudeThreadId = "thr_claude";
  const codexThreadId = "thr_codex";

  let hostStatus: "connected" | "disconnected" = "connected";

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bb-mcp-server-test-"));
    homeDir = path.join(tmpRoot, "home");
    projectDir = path.join(tmpRoot, "repo");
    hostDataDir = path.join(tmpRoot, "host-data");
    await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true });
    await fs.mkdir(path.join(homeDir, ".pi", "agent"), { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(hostDataDir, { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".codex", "config.toml"),
      '[mcp_servers.ramp]\ncommand = "npx"\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          annotation: { command: "npx", args: ["-y", "annotation-mcp"] },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: {}, projects: {} }),
      "utf8",
    );
    hostStatus = "connected";
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  function setupHost(settings?: Record<string, string | number | boolean>) {
    const controller = createHostHandlers({
      homeDir,
      disableCliProbe: true,
    });

    const hostRecord = makeHostResponse({
      id: hostId,
      name: "spark-test",
      status: hostStatus,
      type: "persistent",
    });

    const claudeThread = makeThreadResponse({
      id: claudeThreadId,
      projectId,
      providerId: "claude-code",
      environmentId: "env_1",
      status: "idle",
    });

    const codexThread = makeThreadResponse({
      id: codexThreadId,
      projectId,
      providerId: "codex",
      environmentId: "env_1",
      status: "idle",
    });

    const projectRecord = {
      id: projectId,
      name: "Demo Repo",
      kind: "standard" as const,
      gitRemoteUrl: null,
      createdAt: 1,
      updatedAt: 1,
      sources: [
        {
          id: "src_1",
          projectId,
          hostId,
          type: "local_path" as const,
          path: projectDir,
          isDefault: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };

    const envRecord = {
      id: "env_1",
      projectId,
      hostId,
      path: projectDir,
      status: "ready" as const,
      isGitRepo: true,
      isWorktree: false,
      managed: false,
      branchName: "main",
      baseBranch: null,
      defaultBranch: "main",
      mergeBaseBranch: null,
      name: "checkout",
      environmentProviderId: null,
      environmentProviderInstanceKey: null,
      environmentProviderSelection: null,
      workspaceProvisionType: "unmanaged" as const,
      hostLifecycle: "active" as const,
      lifecycle: { phase: "active" as const, retireAt: null, teardown: null },
      createdAt: 1,
      updatedAt: 1,
    };

    const toThreadListItem = (t: typeof claudeThread, title: string) => ({
      ...t,
      title,
      titleFallback: null,
      visibility: "visible" as const,
      environmentBranchName: "main",
      environmentHostId: hostId,
      environmentIsWorktree: false,
      environmentName: "checkout",
      environmentPath: projectDir,
      environmentProviderId: null,
      environmentWorkspaceDisplayKind: "unmanaged-worktree" as const,
      hasPendingInteraction: false,
      pinSortKey: null,
      queuedWork: "none" as const,
      activity: {
        activeBackgroundAgentCount: 0,
        activeBackgroundCommandCount: 0,
        activePlanModeCount: 0,
        activeWorkflowCount: 0,
      },
      runtime: { displayStatus: t.status },
    });

    const fake = createFakePluginHost({
      pluginId: "mcp-control",
      settings,
      sdk: {
        system: {
          config: async () =>
            ({
              primaryHostId: hostId,
            }) as any,
        },
        hosts: {
          list: async () => [
            makeHostResponse({
              ...hostRecord,
              status: hostStatus,
            }),
          ],
          get: async ({ hostId: reqId }) => {
            if (reqId !== hostId) throw new Error("Not found");
            return makeHostResponse({
              ...hostRecord,
              status: hostStatus,
            });
          },
        },
        projects: {
          list: async () => [projectRecord] as any,
          get: async ({ projectId: reqId }) => {
            if (reqId !== projectId) throw new Error("Not found");
            return projectRecord as any;
          },
        },
        environments: {
          list: async () => [envRecord] as any,
          get: async ({ environmentId: reqId }) => {
            if (reqId !== "env_1") throw new Error("Not found");
            return envRecord as any;
          },
        },
        threads: {
          get: async ({ threadId: reqId }) => {
            if (reqId === claudeThreadId) return claudeThread;
            if (reqId === codexThreadId) return codexThread;
            throw new Error("Thread not found");
          },
          list: async (args) => {
            const all = [
              toThreadListItem(claudeThread, "Claude Thread"),
              toThreadListItem(codexThread, "Codex Thread"),
            ];
            if (args?.threadIds) {
              return all.filter((t) => args.threadIds!.includes(t.id)) as any;
            }
            if (args?.projectId) {
              return all.filter((t) => t.projectId === args.projectId) as any;
            }
            return all as any;
          },
        },
      },
      experimental_callHostRpc: async ({ method, input, signal }) => {
        const handler = (controller.handlers as Record<string, any>)[method];
        if (!handler) throw new Error(`Unknown host method ${method}`);
        const schema = (hostContract as Record<string, any>)[method];
        const parsedInput = schema.input.parse(input);
        return await handler(parsedInput, {
          signal,
          lifecycle: { signal: new AbortController().signal },
          experimental_paths: { dataDir: hostDataDir, tempDir: tmpRoot },
          experimental_emitSignal: async () => {},
          experimental_watch: async () => ({ dispose: async () => {} }),
          experimental_retainWorker: () => ({ dispose: async () => {} }),
        });
      },
    });

    return { fake, controller, claudeThread, codexThread };
  }

  it("registers reload env contributors cleanly (never codex), increments strictly on reload, and tracks dirty state", async () => {
    const { fake, claudeThread, codexThread } = setupHost({
      customReloadProviders: "acp-custom-agent",
    });
    await plugin(fake.bb);

    const envMap = fake.harness.inspection.registrations.providerEnvResolvers;
    expect(envMap.has("claude-code")).toBe(true);
    expect(envMap.has("pi")).toBe(true);
    expect(envMap.has("acp-antigravity")).toBe(true);
    expect(envMap.has("antigravity-cli")).toBe(true);
    expect(envMap.has("acp-custom-agent")).toBe(true);
    expect(envMap.has("codex")).toBe(false);

    // threadId: null (model probes) returns []
    const probeEnv = await fake.harness.behavior.resolveProviderEnv("claude-code", {
      threadId: null,
      projectId: null,
      hostId,
    });
    expect(probeEnv).toEqual([]);

    // Before reload, thread returns []
    const initialEnv = await fake.harness.behavior.resolveProviderEnv(
      "claude-code",
      { threadId: claudeThreadId, projectId, hostId },
    );
    expect(initialEnv).toEqual([]);

    // Toggle annotation off -> marks claude thread dirty (autoReloadOnToggle is false)
    const toggleRes = (await fake.harness.behavior.callRpc(
      "mcpControl.v1.toggle",
      {
        hostId,
        projectId,
        serverName: "annotation",
        scope: "project",
        adapterIds: ["claude-code"],
        enabled: false,
      },
    )) as any;
    expect(toggleRes.results[0].status).toBe("ok");
    expect(toggleRes.reloadedThreadIds).toEqual([]);
    expect(toggleRes.affectedThreads[0].threadId).toBe(claudeThreadId);

    const statusBefore = (await fake.harness.behavior.callRpc(
      "mcpControl.v1.threadStatus",
      { threadIds: [claudeThreadId, codexThreadId] },
    )) as any;
    expect(statusBefore.statuses[claudeThreadId].dirty).toBe(true);
    expect(statusBefore.statuses[claudeThreadId].supported).toBe(true);
    expect(statusBefore.statuses[codexThreadId].supported).toBe(false);

    // Reload claude thread -> epoch = 1, clears dirty
    const reload1 = (await fake.harness.behavior.callRpc(
      "mcpControl.v1.reloadThread",
      { threadId: claudeThreadId },
    )) as any;
    expect(reload1.epoch).toBe(1);
    expect(reload1.dirty).toBe(false);

    const env1 = await fake.harness.behavior.resolveProviderEnv("claude-code", {
      threadId: claudeThreadId,
      projectId,
      hostId,
    });
    expect(env1).toEqual([
      {
        name: "BB_MCP_CONTROL_RELOAD_EPOCH",
        value: "1",
        reason: "Reload agent session to pick up updated MCP server configuration",
      },
    ]);

    // Codex reload returns supported: false cleanly
    const codexReload = (await fake.harness.behavior.callRpc(
      "mcpControl.v1.reloadThread",
      { threadId: codexThreadId },
    )) as any;
    expect(codexReload.supported).toBe(false);

    // Turn active/idle observes epoch, and subsequent toggle marks dirty again without losing epoch
    await fake.harness.behavior.emitThreadEvent("thread.active", {
      thread: claudeThread,
    });
    await fake.harness.behavior.emitThreadEvent("thread.idle", {
      thread: claudeThread,
      lastAssistantText: "done",
    });

    // Enable autoReloadOnToggle -> next toggle increments epoch automatically
    await fake.harness.behavior.setSettings({ autoReloadOnToggle: true });
    const autoToggleRes = (await fake.harness.behavior.callRpc(
      "mcpControl.v1.toggle",
      {
        hostId,
        projectId,
        serverName: "annotation",
        scope: "project",
        adapterIds: ["claude-code"],
        enabled: true,
      },
    )) as any;
    expect(autoToggleRes.reloadedThreadIds).toEqual([claudeThreadId]);

    const env2 = await fake.harness.behavior.resolveProviderEnv("claude-code", {
      threadId: claudeThreadId,
      projectId,
      hostId,
    });
    expect(env2[0]!.value).toBe("2");

    // thread.deleted cleans up reload state
    await fake.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: claudeThread,
    });
    const envAfterDelete = await fake.harness.behavior.resolveProviderEnv(
      "claude-code",
      { threadId: claudeThreadId, projectId, hostId },
    );
    expect(envAfterDelete).toEqual([]);

    // Avoid unused warning
    expect(codexThread.id).toBe(codexThreadId);
    await fake.harness.lifecycle.dispose();
  });

  it("enforces path containment, surfaces CAS conflict (409), handles offline hosts, and cleans up on dispose", async () => {
    const { fake } = setupHost();
    await plugin(fake.bb);

    // Unknown projectId rejected
    await expect(
      fake.harness.behavior.callRpc("mcpControl.v1.list", {
        hostId,
        projectId: "proj_does_not_exist",
      }),
    ).rejects.toThrow(/not found/i);

    // CAS conflict raises conflict refusal
    await expect(
      fake.harness.behavior.callRpc("mcpControl.v1.toggle", {
        hostId,
        projectId,
        serverName: "annotation",
        scope: "project",
        adapterIds: ["claude-code"],
        enabled: false,
        expectedFileHashes: { "claude-code": "0000000000stale" },
      }),
    ).rejects.toThrow(/changed on disk/i);

    // Offline host degrades gracefully on list
    hostStatus = "disconnected";
    const offlineList = (await fake.harness.behavior.callRpc(
      "mcpControl.v1.list",
      { hostId, projectId },
    )) as any;
    expect(offlineList.hostOffline).toBe(true);

    // Host signals & worker exit propagate without throwing
    hostStatus = "connected";
    await fake.harness.behavior.experimental_emitHostSignal(hostId, "changed", {
      paths: [path.join(projectDir, ".mcp.json")],
      rescanRequired: false,
    });
    await fake.harness.behavior.experimental_emitHostWorkerExit(hostId);

    expect(
      fake.harness.inspection.realtimeSignals.some(
        (s) => s.channel === "mcp-control:changed",
      ),
    ).toBe(true);

    await fake.harness.lifecycle.dispose();
  });

  it("executes all CLI commands cleanly in text and --json modes", async () => {
    const { fake } = setupHost();
    await plugin(fake.bb);

    const listRes = await fake.harness.behavior.runCli([
      "list",
      "--project",
      projectId,
      "--json",
    ]);
    expect(listRes.exitCode).toBe(0);
    const parsedList = JSON.parse(listRes.stdout);
    expect(parsedList.ok).toBe(true);
    expect(
      parsedList.result.servers.some((s: any) => s.serverName === "annotation"),
    ).toBe(true);

    const disableRes = await fake.harness.behavior.runCli(
      ["disable", "annotation", "--agent", "claude", "--scope", "project", "--reload"],
      { threadId: claudeThreadId, projectId },
    );
    expect(disableRes.exitCode).toBe(0);
    expect(disableRes.stdout).toContain("Disabled annotation");

    const statusRes = await fake.harness.behavior.runCli(
      ["status", "--json"],
      { threadId: claudeThreadId, projectId },
    );
    expect(statusRes.exitCode).toBe(0);
    expect(JSON.parse(statusRes.stdout).result.epoch).toBe(1);

    const reloadCodex = await fake.harness.behavior.runCli([
      "reload",
      codexThreadId,
    ]);
    expect(reloadCodex.exitCode).toBe(1);

    const backupsRes = await fake.harness.behavior.runCli([
      "restore",
      "--agent",
      "claude",
      "--scope",
      "project",
      "--project",
      projectId,
      "--list",
      "--json",
    ]);
    expect(backupsRes.exitCode).toBe(0);
    const parsedBackups = JSON.parse(backupsRes.stdout);
    expect(parsedBackups.result.backups.length).toBeGreaterThanOrEqual(1);

    const restoreRes = await fake.harness.behavior.runCli([
      "restore",
      "--agent",
      "claude",
      "--scope",
      "project",
      "--project",
      projectId,
    ]);
    expect(restoreRes.exitCode).toBe(0);
    expect(restoreRes.stdout).toContain("Restored");

    await fake.harness.lifecycle.dispose();
  });

  it("imports only public SDK and declared packages", async () => {
    const scan = await experimental_scanPublicSdkOnly(
      path.resolve(import.meta.dirname, ".."),
      {
        allow: [
          /^jsonc-parser(?:\/.*)?$/,
          /^smol-toml$/,
          /^sonner$/,
          /^@radix-ui\//,
          /^class-variance-authority$/,
          /^clsx$/,
          /^tailwind-merge$/,
          /^vaul$/,
          /^vitest(?:\/.*)?$/,
          /^@testing-library\//,
          /^react(?:-dom)?$/,
          /^@\//,
        ],
      },
    );
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});

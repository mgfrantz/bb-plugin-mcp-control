import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWatchListener,
  type ExperimentalHostWatchOptions,
} from "@get-bb/plugin-sdk/host";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostContract, hostSignals } from "../contract.js";
import { createHostHandlers } from "../host.js";

describe("host entry via experimental_createHostEntryHarness", () => {
  let tmpRoot = "";
  let homeDir = "";
  let projectDir = "";
  let dataDir = "";
  let tempDir = "";

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bb-mcp-host-harness-"));
    homeDir = path.join(tmpRoot, "home");
    projectDir = path.join(tmpRoot, "project");
    dataDir = path.join(tmpRoot, "data");
    tempDir = path.join(tmpRoot, "tmp");
    await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true });
    await fs.mkdir(path.join(projectDir, ".pi"), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(tempDir, { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".codex", "config.toml"),
      '[mcp_servers.alpha]\ncommand = "alpha-bin"\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(projectDir, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { beta: { command: "beta-bin" } } }),
      "utf8",
    );
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles scan, setEnabled, backups, restore, watchProject, and disposal", async () => {
    const controller = createHostHandlers({
      homeDir,
      disableCliProbe: true,
    });
    const entry = experimental_defineHostEntry({
      contract: hostContract,
      experimental_signals: hostSignals,
      handlers: controller.handlers,
      dispose: controller.dispose,
    });

    const watchedRoots: string[] = [];
    const listeners: Array<{
      options: ExperimentalHostWatchOptions;
      listener: ExperimentalHostWatchListener;
    }> = [];
    let disposedCount = 0;

    const harness = experimental_createHostEntryHarness(entry, {
      experimental_paths: { dataDir, tempDir },
      experimental_watch: (options, listener) => {
        watchedRoots.push(options.rootPath);
        listeners.push({ options, listener });
        return {
          dispose: async () => {
            disposedCount += 1;
          },
        };
      },
    });

    const scanRes = await harness.experimental_call("scan", {
      projectPath: projectDir,
    });
    expect(scanRes.homeDir).toBe(homeDir);
    const beta = scanRes.servers.find(
      (s) => s.adapterId === "pi" && s.serverName === "beta",
    )!;
    expect(beta.enabled).toBe(true);

    const toggleRes = await harness.experimental_call("setEnabled", {
      adapterId: "pi",
      scope: "project",
      projectPath: projectDir,
      serverName: "beta",
      enabled: false,
      expectedFileHash: beta.fileHash,
    });
    expect(toggleRes.outcome).toBe("ok");

    const backupsRes = await harness.experimental_call("listBackups", {
      adapterId: "pi",
      scope: "project",
      projectPath: projectDir,
    });
    expect(backupsRes.backups.length).toBe(1);

    const restoreRes = await harness.experimental_call("restoreBackup", {
      adapterId: "pi",
      scope: "project",
      projectPath: projectDir,
      backupName: backupsRes.backups[0]!.backupName,
    });
    expect(restoreRes.restoredPath).toContain("mcp.json");

    // Watch project and confirm homeDir (~) is NEVER watched directly.
    const watchRes = await harness.experimental_call("watchProject", {
      projectPath: projectDir,
    });
    expect(watchRes.watching).toBeGreaterThan(0);
    expect(watchedRoots).not.toContain(homeDir);
    expect(watchedRoots).toContain(path.join(homeDir, ".codex"));
    expect(watchedRoots).toContain(projectDir);

    // Emit both an ignored path and an MCP config change.
    const projectListener = listeners.find(
      (item) => item.options.rootPath === projectDir,
    )!;
    await projectListener.listener({
      kind: "changed",
      changes: [
        { path: path.join(projectDir, "README.md"), type: "update" },
        { path: path.join(projectDir, ".pi", "mcp.json"), type: "update" },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 250));
    const signals = harness.experimental_getSignals();
    expect(signals.length).toBe(1);
    expect(signals[0]!.signal).toBe("changed");
    expect(signals[0]!.payload.paths).toEqual([
      path.join(projectDir, ".pi", "mcp.json"),
    ]);

    await harness.experimental_dispose();
    expect(harness.experimental_lifecycleSignal.aborted).toBe(true);
    expect(disposedCount).toBe(watchedRoots.length);
  });
});

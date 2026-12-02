import { watch as fsWatch, type FSWatcher } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
  type ExperimentalHostRpcHandlers,
  type ExperimentalHostWatchSubscription,
} from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals, type HostContract, type HostSignals } from "./contract.js";
import type { AdapterContext } from "./src/host/adapters/types.js";
import {
  listAdapterBackups,
  restoreAdapterBackup,
  scanHostMcps,
  setAdapterServerEnabled,
} from "./src/host/scanner.js";

const MCP_CONFIG_FILENAMES = new Set([
  "config.toml",
  "mcp.json",
  ".mcp.json",
  "opencode.json",
  "opencode.jsonc",
  "mcp_config.json",
  ".claude.json",
]);

const PROJECT_WATCH_IGNORES = [
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  ".venv",
  "venv",
  ".cache",
  "__pycache__",
];

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function isRelevantWatchPath(changedPath: string): boolean {
  const base = path.basename(changedPath);
  return MCP_CONFIG_FILENAMES.has(base);
}

export interface HostControllerOptions {
  readonly homeDir?: string;
  readonly commandRunner?: AdapterContext["commandRunner"];
  readonly disableCliProbe?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly appDataDir?: string;
}

export function createHostHandlers(options: HostControllerOptions = {}): {
  handlers: ExperimentalHostRpcHandlers<HostContract, HostSignals>;
  dispose: () => Promise<void>;
} {
  let activeSubscriptions: ExperimentalHostWatchSubscription[] = [];
  let activeFsWatchers: FSWatcher[] = [];
  let activeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPaths = new Set<string>();
  let pendingRescan = false;
  let lifecycleBound = false;

  async function clearWatches(): Promise<void> {
    if (activeDebounceTimer !== null) {
      clearTimeout(activeDebounceTimer);
      activeDebounceTimer = null;
    }
    pendingPaths.clear();
    pendingRescan = false;

    const subs = activeSubscriptions;
    activeSubscriptions = [];
    for (const sub of subs) {
      await sub.dispose().catch(() => {});
    }

    const watchers = activeFsWatchers;
    activeFsWatchers = [];
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore already-closed watcher.
      }
    }
  }

  function makeAdapterContext(
    projectPath: string | null,
    context: ExperimentalHostRpcContext<HostSignals>,
  ): AdapterContext {
    return {
      homeDir: options.homeDir ?? os.homedir(),
      projectPath,
      dataDir: context.experimental_paths.dataDir,
      signal: context.signal,
      commandRunner: options.commandRunner,
      disableCliProbe: options.disableCliProbe,
      platform: options.platform,
      appDataDir: options.appDataDir,
    };
  }

  const handlers: ExperimentalHostRpcHandlers<HostContract, HostSignals> = {
    scan: async (input, context) => {
      const ctx = makeAdapterContext(input.projectPath, context);
      return await scanHostMcps(ctx, input.enabledAdapters);
    },

    setEnabled: async (input, context) => {
      const ctx = makeAdapterContext(input.projectPath, context);
      return await setAdapterServerEnabled(ctx, {
        adapterId: input.adapterId,
        scope: input.scope,
        serverName: input.serverName,
        enabled: input.enabled,
        expectedFileHash: input.expectedFileHash,
        backupRetention: input.backupRetention,
        allowSharedMutation: input.allowSharedMutation,
      });
    },

    listBackups: async (input, context) => {
      const ctx = makeAdapterContext(input.projectPath, context);
      const backups = await listAdapterBackups(ctx, {
        adapterId: input.adapterId,
        scope: input.scope,
      });
      return { backups };
    },

    restoreBackup: async (input, context) => {
      const ctx = makeAdapterContext(input.projectPath, context);
      return await restoreAdapterBackup(ctx, {
        adapterId: input.adapterId,
        scope: input.scope,
        backupName: input.backupName,
        backupRetention: input.backupRetention,
      });
    },

    watchProject: async (input, context) => {
      if (!lifecycleBound) {
        lifecycleBound = true;
        context.lifecycle.signal.addEventListener(
          "abort",
          () => {
            void clearWatches();
          },
          { once: true },
        );
      }

      await clearWatches();

      const homeDir = options.homeDir ?? os.homedir();
      const platform = options.platform ?? process.platform;
      const appData =
        options.appDataDir ??
        process.env.APPDATA ??
        path.join(homeDir, "AppData", "Roaming");

      const flushPending = () => {
        activeDebounceTimer = null;
        if (context.lifecycle.signal.aborted) {
          pendingPaths.clear();
          pendingRescan = false;
          return;
        }
        const paths = Array.from(pendingPaths);
        const rescanRequired = pendingRescan;
        pendingPaths.clear();
        pendingRescan = false;
        if (paths.length === 0 && !rescanRequired) return;
        void context
          .experimental_emitSignal("changed", {
            paths,
            rescanRequired,
          })
          .catch(() => {});
      };

      const queueEmission = (changedPaths: string[], rescanRequired: boolean) => {
        if (context.lifecycle.signal.aborted) return;
        for (const p of changedPaths) pendingPaths.add(p);
        if (rescanRequired) pendingRescan = true;
        if (activeDebounceTimer !== null) return;
        activeDebounceTimer = setTimeout(flushPending, 150);
      };

      // Only watch small agent config subdirectories — never watch `homeDir` (~) directly!
      const userWatchDirs = [
        path.join(homeDir, ".codex"),
        path.join(homeDir, ".grok"),
        path.join(homeDir, ".pi", "agent"),
        path.join(homeDir, ".config", "opencode"),
        path.join(homeDir, ".omp", "agent"),
        path.join(homeDir, ".gemini", "config"),
        path.join(homeDir, ".gemini", "antigravity"),
      ];
      if (input.includeCursor) {
        userWatchDirs.push(path.join(homeDir, ".cursor"));
      }
      if (input.includeVscode) {
        if (platform === "darwin") {
          userWatchDirs.push(
            path.join(homeDir, "Library", "Application Support", "Code", "User"),
          );
        } else if (platform === "win32") {
          userWatchDirs.push(path.join(appData, "Code", "User"));
        } else {
          userWatchDirs.push(path.join(homeDir, ".config", "Code", "User"));
        }
      }

      const projectWatchEntries: Array<{
        rootPath: string;
        ignoredPaths?: string[];
      }> = [];
      if (input.projectPath && (await isExistingDirectory(input.projectPath))) {
        projectWatchEntries.push({
          rootPath: input.projectPath,
          ignoredPaths: PROJECT_WATCH_IGNORES,
        });
        for (const sub of [
          ".codex",
          ".grok",
          ".pi",
          ".opencode",
          ...(input.includeCursor ? [".cursor"] : []),
          ...(input.includeVscode ? [".vscode"] : []),
        ]) {
          const fullSub = path.join(input.projectPath, sub);
          if (await isExistingDirectory(fullSub)) {
            projectWatchEntries.push({ rootPath: fullSub });
          }
        }
      }

      const watchTargets: Array<{ rootPath: string; ignoredPaths?: string[] }> = [];
      for (const dir of userWatchDirs) {
        if (await isExistingDirectory(dir)) {
          watchTargets.push({ rootPath: dir });
        }
      }
      watchTargets.push(...projectWatchEntries);

      for (const target of watchTargets) {
        try {
          const sub = await context.experimental_watch(
            {
              rootPath: target.rootPath,
              ignoredPaths: target.ignoredPaths,
              debounceMs: 150,
              maxWaitMs: 600,
            },
            (event) => {
              if (event.kind === "rescan-required") {
                queueEmission([], true);
                return;
              }
              if (event.kind === "changed") {
                const relevant = event.changes
                  .map((change) => change.path)
                  .filter(isRelevantWatchPath);
                if (relevant.length > 0) {
                  queueEmission(relevant, false);
                }
              }
            },
          );
          activeSubscriptions.push(sub);
        } catch {
          // Skip unwatcheable directories without failing watch setup.
        }
      }

      // Watch ~/.claude.json via targeted single-file non-recursive fs.watch.
      const claudeJson = path.join(homeDir, ".claude.json");
      if (await isExistingFile(claudeJson)) {
        try {
          const watcher = fsWatch(claudeJson, { persistent: false }, () => {
            queueEmission([claudeJson], false);
          });
          watcher.on("error", () => {});
          activeFsWatchers.push(watcher);
        } catch {
          // Ignore single-file watch failures.
        }
      }

      return {
        watching: activeSubscriptions.length + activeFsWatchers.length,
      };
    },
  };

  return {
    handlers,
    dispose: clearWatches,
  };
}

const defaultController = createHostHandlers();

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: defaultController.handlers,
  dispose: defaultController.dispose,
});

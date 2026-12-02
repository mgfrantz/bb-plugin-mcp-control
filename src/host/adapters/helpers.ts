import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  DisableMechanism,
  McpScope,
  McpServerRecord,
  SetEnabledOutput,
  SymlinkInfo,
} from "../../../contract.js";
import { SERVER_NAME_REGEX } from "../../shared/adapters.js";
import {
  atomicWriteFile,
  createBackup,
  readFileWithHash,
  sha256Hex,
  withFileLock,
  type FileReadInfo,
} from "../fs-utils.js";
import { parseJsoncFile, patchJsonc } from "../jsonc-patch.js";
import { extractServerMetadata } from "../sanitize.js";
import {
  deleteStashedEntry,
  getStashedEntry,
  listStashedEntries,
  putStashedEntry,
} from "../stash.js";
import type { AdapterContext, CommandRunResult } from "./types.js";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(targetPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function runHostCommand(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<CommandRunResult> {
  return await new Promise<CommandRunResult>((resolve, reject) => {
    const child = execFile(
      command,
      [...args],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          exitCode:
            error === null
              ? 0
              : typeof error.code === "number"
                ? error.code
                : 1,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
    if (signal) {
      const onAbort = () => child.kill("SIGTERM");
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        child.once("exit", () => signal.removeEventListener("abort", onAbort));
      }
    }
  });
}

export async function commandExists(
  command: string,
  ctx: AdapterContext,
): Promise<boolean> {
  if (ctx.disableCliProbe) return false;
  try {
    const runner = ctx.commandRunner ?? runHostCommand;
    const res = await runner(command, ["--version"], ctx.signal);
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

export function buildSymlinkInfo(read: FileReadInfo): SymlinkInfo | null {
  if (!read.symlink) return null;
  return {
    isSymlink: true,
    linkPath: read.symlink.linkPath,
    targetPath: read.symlink.targetPath,
    realPath: read.symlink.realPath,
    broken: read.symlink.broken,
    siblingAdapters: [],
  };
}

export function buildRecord(args: {
  adapterId: string;
  serverName: string;
  scope: McpScope;
  enabled: boolean;
  rawEntry: unknown;
  configPath: string;
  readInfo: FileReadInfo | null;
  fileHashOverride?: string | null;
  originLabel?: string | null;
  disableMechanism: DisableMechanism;
  stashed?: boolean;
  globalOnly?: boolean;
  readOnly?: boolean;
  readOnlyReason?: string | null;
}): McpServerRecord {
  const sanitized = extractServerMetadata(args.rawEntry);
  const validName = SERVER_NAME_REGEX.test(args.serverName);
  const readOnly = args.readOnly === true || !validName;
  const readOnlyReason =
    args.readOnlyReason ??
    (!validName
      ? `Server name "${args.serverName}" contains unsupported characters for safe mutation.`
      : null);

  return {
    adapterId: args.adapterId,
    serverName: args.serverName,
    scope: args.scope,
    enabled: args.enabled,
    transport: sanitized.transport,
    commandOrUrl: sanitized.commandOrUrl,
    envKeys: sanitized.envKeys,
    headerKeys: sanitized.headerKeys,
    hasSecrets: sanitized.hasSecrets,
    configPath: args.configPath,
    realPath: args.readInfo?.realPath ?? path.resolve(args.configPath),
    fileHash:
      args.fileHashOverride !== undefined
        ? args.fileHashOverride
        : (args.readInfo?.fileHash ?? null),
    originLabel: args.originLabel ?? null,
    disableMechanism: readOnly ? "readonly" : args.disableMechanism,
    stashed: args.stashed ?? false,
    globalOnly: args.globalOnly ?? false,
    readOnly,
    readOnlyReason,
    symlink: args.readInfo ? buildSymlinkInfo(args.readInfo) : null,
  };
}

export function computeCompositeHash(
  primaryHash: string | null,
  secondaryHash: string | null,
): string | null {
  if (primaryHash === null && secondaryHash === null) return null;
  return sha256Hex(`${primaryHash ?? "none"}:${secondaryHash ?? "none"}`);
}

export function checkCasMatch(args: {
  expectedFileHash: string | null;
  mutatedFileHash: string | null;
  compositeFileHash?: string | null;
}): SetEnabledOutput | null {
  if (args.expectedFileHash === null) return null;
  if (args.mutatedFileHash === args.expectedFileHash) return null;
  if (
    args.compositeFileHash !== undefined &&
    args.compositeFileHash === args.expectedFileHash
  ) {
    return null;
  }
  return {
    outcome: "conflict",
    message:
      "The MCP configuration file changed on disk since it was last read. Refresh and try again.",
    currentFileHash:
      args.compositeFileHash !== undefined
        ? args.compositeFileHash
        : args.mutatedFileHash,
  };
}

/**
 * Shared helper for JSONC files using a `disabled` or `enabled` boolean flag
 * under `<containerPath>.<serverName>.<flagKey>`.
 */
export async function toggleJsoncBooleanFlag(args: {
  adapterId: string;
  scope: McpScope;
  configPath: string;
  containerPath: readonly string[];
  flagKey: "enabled" | "disabled";
  invertValue?: boolean;
  serverName: string;
  enabled: boolean;
  expectedFileHash: string | null;
  dataDir: string;
  backupRetention?: number;
  defaultMode?: number;
  disableMechanism?: DisableMechanism;
  globalOnly?: boolean;
}): Promise<SetEnabledOutput> {
  return await withFileLock(args.configPath, async () => {
    const read = await readFileWithHash(args.configPath);
    const conflict = checkCasMatch({
      expectedFileHash: args.expectedFileHash,
      mutatedFileHash: read.fileHash,
    });
    if (conflict) return conflict;

    if (!read.exists) {
      return {
        outcome: "error",
        message: `Configuration file not found: ${args.configPath}`,
      };
    }

    const parsed = parseJsoncFile(read.rawText, args.configPath);
    if (!parsed.ok) {
      return {
        outcome: "error",
        message: `${parsed.error.filePath}:${parsed.error.line ?? 1}: ${parsed.error.message}`,
      };
    }

    let container: unknown = parsed.value;
    for (const seg of args.containerPath) {
      container = isPlainRecord(container) ? container[seg] : undefined;
    }
    if (!isPlainRecord(container) || !isPlainRecord(container[args.serverName])) {
      return {
        outcome: "error",
        message: `MCP server "${args.serverName}" was not found in ${args.configPath}.`,
      };
    }

    const backupPath = await createBackup({
      dataDir: args.dataDir,
      adapterId: args.adapterId,
      scope: args.scope,
      targetPath: args.configPath,
      retention: args.backupRetention,
    });

    const flagValue = args.invertValue ? !args.enabled : args.enabled;
    let nextText = patchJsonc(
      read.rawText,
      [...args.containerPath, args.serverName, args.flagKey],
      flagValue,
      args.configPath,
    );
    // Clean up opposing flag if a tool wrote both `enabled` and `disabled`.
    const opposingKey = args.flagKey === "enabled" ? "disabled" : "enabled";
    const entry = container[args.serverName] as Record<string, unknown>;
    if (opposingKey in entry) {
      nextText = patchJsonc(
        nextText,
        [...args.containerPath, args.serverName, opposingKey],
        undefined,
        args.configPath,
      );
    }

    await atomicWriteFile(args.configPath, nextText, {
      defaultMode: args.defaultMode,
    });
    const afterRead = await readFileWithHash(args.configPath);
    const afterParsed = parseJsoncFile(afterRead.rawText, args.configPath);
    let afterEntry: unknown = entry;
    if (afterParsed.ok) {
      let cursor: unknown = afterParsed.value;
      for (const seg of args.containerPath) {
        cursor = isPlainRecord(cursor) ? cursor[seg] : undefined;
      }
      if (isPlainRecord(cursor)) {
        afterEntry = cursor[args.serverName] ?? entry;
      }
    }

    return {
      outcome: "ok",
      server: buildRecord({
        adapterId: args.adapterId,
        serverName: args.serverName,
        scope: args.scope,
        enabled: args.enabled,
        rawEntry: afterEntry,
        configPath: args.configPath,
        readInfo: afterRead,
        disableMechanism: args.disableMechanism ?? "native",
        globalOnly: args.globalOnly ?? false,
      }),
      backupPath,
      affectedAdapters: [args.adapterId],
    };
  });
}

/**
 * Shared helper for JSONC files without native disable support (Cursor, VS Code,
 * Claude global user-scope): moves disabled entries to host-local 0600 stash
 * and restores them verbatim on enable.
 */
export async function toggleJsoncViaStash(args: {
  adapterId: string;
  scope: McpScope;
  projectPath: string | null;
  stashProjectKey: string | null;
  configPath: string;
  containerKey: string;
  serverName: string;
  enabled: boolean;
  expectedFileHash: string | null;
  dataDir: string;
  backupRetention?: number;
  defaultMode?: number;
}): Promise<SetEnabledOutput> {
  return await withFileLock(args.configPath, async () => {
    const read = await readFileWithHash(args.configPath);
    const conflict = checkCasMatch({
      expectedFileHash: args.expectedFileHash,
      mutatedFileHash: read.fileHash,
    });
    if (conflict) return conflict;

    const parsed = read.exists
      ? parseJsoncFile(read.rawText, args.configPath)
      : ({ ok: true, value: {} } as const);
    if (!parsed.ok) {
      return {
        outcome: "error",
        message: `${parsed.error.filePath}:${parsed.error.line ?? 1}: ${parsed.error.message}`,
      };
    }

    const container = isPlainRecord(parsed.value[args.containerKey])
      ? (parsed.value[args.containerKey] as Record<string, unknown>)
      : {};
    const liveEntry = container[args.serverName];
    const stashed = await getStashedEntry(args.dataDir, {
      adapterId: args.adapterId,
      scope: args.scope,
      projectPath: args.stashProjectKey,
      serverName: args.serverName,
    });

    if (args.enabled) {
      if (isPlainRecord(liveEntry)) {
        let nextText = read.rawText;
        let backupPath: string | null = null;
        if ("disabled" in liveEntry || "enabled" in liveEntry) {
          backupPath = await createBackup({
            dataDir: args.dataDir,
            adapterId: args.adapterId,
            scope: args.scope,
            targetPath: args.configPath,
            retention: args.backupRetention,
          });
          if ("disabled" in liveEntry) {
            nextText = patchJsonc(
              nextText,
              [args.containerKey, args.serverName, "disabled"],
              undefined,
              args.configPath,
            );
          }
          if ("enabled" in liveEntry) {
            nextText = patchJsonc(
              nextText,
              [args.containerKey, args.serverName, "enabled"],
              true,
              args.configPath,
            );
          }
          await atomicWriteFile(args.configPath, nextText, {
            defaultMode: args.defaultMode,
          });
        }
        await deleteStashedEntry(args.dataDir, {
          adapterId: args.adapterId,
          scope: args.scope,
          projectPath: args.stashProjectKey,
          serverName: args.serverName,
        });
        const afterRead = await readFileWithHash(args.configPath);
        return {
          outcome: "ok",
          server: buildRecord({
            adapterId: args.adapterId,
            serverName: args.serverName,
            scope: args.scope,
            enabled: true,
            rawEntry: liveEntry,
            configPath: args.configPath,
            readInfo: afterRead,
            disableMechanism: "stash",
            stashed: false,
          }),
          backupPath,
          affectedAdapters: [args.adapterId],
        };
      }

      if (!stashed) {
        return {
          outcome: "error",
          message: `MCP server "${args.serverName}" was not found in ${args.configPath} or host stash.`,
        };
      }

      const backupPath = await createBackup({
        dataDir: args.dataDir,
        adapterId: args.adapterId,
        scope: args.scope,
        targetPath: args.configPath,
        retention: args.backupRetention,
      });

      const baseText = read.exists ? read.rawText : "{}\n";
      let restoredEntry = stashed.rawConfig;
      if (isPlainRecord(restoredEntry)) {
        const clone = { ...restoredEntry };
        if (clone.disabled === true) delete clone.disabled;
        if (clone.enabled === false) clone.enabled = true;
        restoredEntry = clone;
      }

      const nextText = patchJsonc(
        baseText,
        [args.containerKey, args.serverName],
        restoredEntry,
        args.configPath,
      );
      await atomicWriteFile(args.configPath, nextText, {
        defaultMode: args.defaultMode,
      });
      await deleteStashedEntry(args.dataDir, {
        adapterId: args.adapterId,
        scope: args.scope,
        projectPath: args.stashProjectKey,
        serverName: args.serverName,
      });

      const afterRead = await readFileWithHash(args.configPath);
      return {
        outcome: "ok",
        server: buildRecord({
          adapterId: args.adapterId,
          serverName: args.serverName,
          scope: args.scope,
          enabled: true,
          rawEntry: restoredEntry,
          configPath: args.configPath,
          readInfo: afterRead,
          disableMechanism: "stash",
          stashed: false,
        }),
        backupPath,
        affectedAdapters: [args.adapterId],
      };
    }

    // Disabling via stash:
    if (!isPlainRecord(liveEntry)) {
      if (stashed) {
        return {
          outcome: "ok",
          server: buildRecord({
            adapterId: args.adapterId,
            serverName: args.serverName,
            scope: args.scope,
            enabled: false,
            rawEntry: stashed.rawConfig,
            configPath: args.configPath,
            readInfo: read,
            disableMechanism: "stash",
            stashed: true,
          }),
          backupPath: null,
          affectedAdapters: [args.adapterId],
        };
      }
      return {
        outcome: "error",
        message: `MCP server "${args.serverName}" was not found in ${args.configPath}.`,
      };
    }

    const backupPath = await createBackup({
      dataDir: args.dataDir,
      adapterId: args.adapterId,
      scope: args.scope,
      targetPath: args.configPath,
      retention: args.backupRetention,
    });

    await putStashedEntry(args.dataDir, {
      adapterId: args.adapterId,
      scope: args.scope,
      projectPath: args.stashProjectKey,
      serverName: args.serverName,
      sourcePath: args.configPath,
      containerKey: args.containerKey,
      rawConfig: liveEntry,
      stashedAt: Date.now(),
    });

    const nextText = patchJsonc(
      read.rawText,
      [args.containerKey, args.serverName],
      undefined,
      args.configPath,
    );
    await atomicWriteFile(args.configPath, nextText, {
      defaultMode: args.defaultMode,
    });
    const afterRead = await readFileWithHash(args.configPath);

    return {
      outcome: "ok",
      server: buildRecord({
        adapterId: args.adapterId,
        serverName: args.serverName,
        scope: args.scope,
        enabled: false,
        rawEntry: liveEntry,
        configPath: args.configPath,
        readInfo: afterRead,
        disableMechanism: "stash",
        stashed: true,
      }),
      backupPath,
      affectedAdapters: [args.adapterId],
    };
  });
}

export async function listJsoncWithStash(args: {
  adapterId: string;
  scope: McpScope;
  stashProjectKey: string | null;
  configPath: string;
  containerKey: string;
  dataDir: string;
  originLabel?: string | null;
}): Promise<{
  readInfo: FileReadInfo;
  servers: McpServerRecord[];
  parseError: import("../../../contract.js").ParseError | null;
}> {
  const read = await readFileWithHash(args.configPath);
  let parseError: import("../../../contract.js").ParseError | null = null;
  const servers: McpServerRecord[] = [];
  const seen = new Set<string>();

  if (read.exists) {
    const parsed = parseJsoncFile(read.rawText, args.configPath);
    if (!parsed.ok) {
      parseError = parsed.error;
    } else {
      const container = parsed.value[args.containerKey];
      if (isPlainRecord(container)) {
        for (const [serverName, rawEntry] of Object.entries(container)) {
          if (!isPlainRecord(rawEntry)) continue;
          seen.add(serverName);
          const enabled =
            rawEntry.disabled !== true && rawEntry.enabled !== false;
          servers.push(
            buildRecord({
              adapterId: args.adapterId,
              serverName,
              scope: args.scope,
              enabled,
              rawEntry,
              configPath: args.configPath,
              readInfo: read,
              originLabel: args.originLabel ?? null,
              disableMechanism: "stash",
              stashed: false,
            }),
          );
        }
      }
    }
  }

  const stashed = await listStashedEntries(args.dataDir, {
    adapterId: args.adapterId,
    scope: args.scope,
    projectPath: args.stashProjectKey,
  });
  for (const item of stashed) {
    if (seen.has(item.serverName)) continue;
    servers.push(
      buildRecord({
        adapterId: args.adapterId,
        serverName: item.serverName,
        scope: args.scope,
        enabled: false,
        rawEntry: item.rawConfig,
        configPath: args.configPath,
        readInfo: read,
        originLabel: args.originLabel ?? null,
        disableMechanism: "stash",
        stashed: true,
      }),
    );
  }

  return { readInfo: read, servers, parseError };
}

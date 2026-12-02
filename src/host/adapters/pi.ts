import * as path from "node:path";
import type { McpScope, McpServerRecord, ParseError, SetEnabledOutput } from "../../../contract.js";
import {
  atomicWriteFile,
  createBackup,
  fileExists,
  readFileWithHash,
  withFileLock,
} from "../fs-utils.js";
import { parseJsoncFile, patchJsonc } from "../jsonc-patch.js";
import {
  buildRecord,
  checkCasMatch,
  commandExists,
  computeCompositeHash,
  directoryExists,
  isPlainRecord,
  toggleJsoncBooleanFlag,
} from "./helpers.js";
import type {
  AdapterContext,
  AdapterListResult,
  AdapterSetEnabledInput,
  AgentMcpAdapter,
} from "./types.js";

function userConfigPath(homeDir: string): string {
  return path.join(homeDir, ".pi", "agent", "mcp.json");
}

function projectConfigPath(projectPath: string): string {
  return path.join(projectPath, ".pi", "mcp.json");
}

function isOverrideOnlyEntry(entry: Record<string, unknown>): boolean {
  const hasDefinition =
    typeof entry.command === "string" ||
    typeof entry.url === "string" ||
    typeof entry.serverUrl === "string" ||
    typeof entry.httpUrl === "string" ||
    Array.isArray(entry.args);
  return !hasDefinition && (typeof entry.enabled === "boolean" || typeof entry.disabled === "boolean");
}

export const piAdapter: AgentMcpAdapter = {
  id: "pi",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".pi", "agent"))) return true;
    return await commandExists("pi", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "user") {
      return [
        userConfigPath(ctx.homeDir),
        ...(ctx.projectPath ? [projectConfigPath(ctx.projectPath)] : []),
      ];
    }
    return ctx.projectPath ? [projectConfigPath(ctx.projectPath)] : [];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = userConfigPath(ctx.homeDir);
    const pPath = ctx.projectPath ? projectConfigPath(ctx.projectPath) : null;

    const userRead = await readFileWithHash(uPath);
    const projRead = pPath ? await readFileWithHash(pPath) : null;

    const parseErrors: ParseError[] = [];
    let userDoc: Record<string, unknown> = {};
    if (userRead.exists) {
      const parsed = parseJsoncFile(userRead.rawText, uPath);
      if (!parsed.ok) parseErrors.push(parsed.error);
      else userDoc = parsed.value;
    }

    let projDoc: Record<string, unknown> = {};
    if (pPath && projRead && projRead.exists) {
      const parsed = parseJsoncFile(projRead.rawText, pPath);
      if (!parsed.ok) parseErrors.push(parsed.error);
      else projDoc = parsed.value;
    }

    const userServers = isPlainRecord(userDoc.mcpServers)
      ? userDoc.mcpServers
      : {};
    const projServers = isPlainRecord(projDoc.mcpServers)
      ? projDoc.mcpServers
      : {};

    const servers: McpServerRecord[] = [];
    const consumedProjectOverrides = new Set<string>();

    // User-scope servers (may carry a project-level override in .pi/mcp.json)
    for (const [serverName, rawEntry] of Object.entries(userServers)) {
      if (!isPlainRecord(rawEntry)) continue;
      let enabled = rawEntry.enabled !== false && rawEntry.disabled !== true;
      let originLabel: string | null = null;
      let disableMechanism: "native" | "override" = "native";
      let fileHashOverride: string | undefined;

      const projEntry = projServers[serverName];
      if (
        pPath &&
        projRead &&
        projRead.symlink === null &&
        isPlainRecord(projEntry) &&
        isOverrideOnlyEntry(projEntry)
      ) {
        consumedProjectOverrides.add(serverName);
        enabled = projEntry.enabled !== false && projEntry.disabled !== true;
        originLabel = "project override (.pi/mcp.json)";
        disableMechanism = "override";
        fileHashOverride =
          computeCompositeHash(projRead.fileHash, userRead.fileHash) ?? undefined;
      } else if (pPath && projRead && projRead.symlink === null) {
        fileHashOverride =
          computeCompositeHash(projRead.fileHash, userRead.fileHash) ?? undefined;
      }

      servers.push(
        buildRecord({
          adapterId: "pi",
          serverName,
          scope: "user",
          enabled,
          rawEntry,
          configPath: uPath,
          readInfo: userRead,
          fileHashOverride,
          originLabel,
          disableMechanism,
        }),
      );
    }

    // Project-scope servers in <repo>/.pi/mcp.json
    if (pPath && projRead) {
      for (const [serverName, rawEntry] of Object.entries(projServers)) {
        if (!isPlainRecord(rawEntry) || consumedProjectOverrides.has(serverName)) {
          continue;
        }
        const enabled = rawEntry.enabled !== false && rawEntry.disabled !== true;
        servers.push(
          buildRecord({
            adapterId: "pi",
            serverName,
            scope: "project",
            enabled,
            rawEntry,
            configPath: pPath,
            readInfo: projRead,
            disableMechanism: "native",
          }),
        );
      }
    }

    return {
      installed: installed || userRead.exists || (projRead?.exists ?? false),
      userConfigPath: (await fileExists(uPath)) ? uPath : null,
      projectConfigPath: pPath && projRead?.exists ? pPath : null,
      parseErrors,
      servers,
    };
  },

  async setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput> {
    if (input.scope === "project") {
      if (!ctx.projectPath) {
        return {
          outcome: "unsupported",
          message: "A project path is required to toggle project-scope Pi MCPs.",
        };
      }
      return await toggleJsoncBooleanFlag({
        adapterId: "pi",
        scope: "project",
        configPath: projectConfigPath(ctx.projectPath),
        containerPath: ["mcpServers"],
        flagKey: "enabled",
        serverName: input.serverName,
        enabled: input.enabled,
        expectedFileHash: input.expectedFileHash,
        dataDir: ctx.dataDir,
        backupRetention: input.backupRetention,
      });
    }

    const uPath = userConfigPath(ctx.homeDir);
    if (!ctx.projectPath) {
      return await toggleJsoncBooleanFlag({
        adapterId: "pi",
        scope: "user",
        configPath: uPath,
        containerPath: ["mcpServers"],
        flagKey: "enabled",
        serverName: input.serverName,
        enabled: input.enabled,
        expectedFileHash: input.expectedFileHash,
        dataDir: ctx.dataDir,
        backupRetention: input.backupRetention,
      });
    }

    const pPath = projectConfigPath(ctx.projectPath);
    const projReadCheck = await readFileWithHash(pPath);
    // If .pi/mcp.json is symlinked to a shared file (e.g., ../.mcp.json),
    // avoid polluting the shared file with a Pi user-scope override.
    if (projReadCheck.symlink !== null) {
      return await toggleJsoncBooleanFlag({
        adapterId: "pi",
        scope: "user",
        configPath: uPath,
        containerPath: ["mcpServers"],
        flagKey: "enabled",
        serverName: input.serverName,
        enabled: input.enabled,
        expectedFileHash: input.expectedFileHash,
        dataDir: ctx.dataDir,
        backupRetention: input.backupRetention,
      });
    }

    return await withFileLock(pPath, async () => {
      const userRead = await readFileWithHash(uPath);
      const projRead = await readFileWithHash(pPath);
      const compositeHash = computeCompositeHash(projRead.fileHash, userRead.fileHash);

      const conflict = checkCasMatch({
        expectedFileHash: input.expectedFileHash,
        mutatedFileHash: projRead.fileHash,
        compositeFileHash: compositeHash,
      });
      if (conflict) return conflict;

      if (!userRead.exists) {
        return {
          outcome: "error",
          message: `Pi user config file not found: ${uPath}`,
        };
      }
      const parsedUser = parseJsoncFile(userRead.rawText, uPath);
      if (!parsedUser.ok) {
        return {
          outcome: "error",
          message: `${parsedUser.error.filePath}:${parsedUser.error.line ?? 1}: ${parsedUser.error.message}`,
        };
      }
      const userEntry = isPlainRecord(parsedUser.value.mcpServers)
        ? parsedUser.value.mcpServers[input.serverName]
        : undefined;
      if (!isPlainRecord(userEntry)) {
        return {
          outcome: "error",
          message: `User MCP server "${input.serverName}" was not found in ${uPath}.`,
        };
      }

      const parsedProj = projRead.exists
        ? parseJsoncFile(projRead.rawText, pPath)
        : ({ ok: true, value: {} } as const);
      if (!parsedProj.ok) {
        return {
          outcome: "error",
          message: `${parsedProj.error.filePath}:${parsedProj.error.line ?? 1}: ${parsedProj.error.message}`,
        };
      }

      const backupPath = await createBackup({
        dataDir: ctx.dataDir,
        adapterId: "pi",
        scope: "user",
        targetPath: pPath,
        retention: input.backupRetention,
      });

      const userEnabledByDefault =
        userEntry.enabled !== false && userEntry.disabled !== true;
      const existingProjEntry = isPlainRecord(parsedProj.value.mcpServers)
        ? parsedProj.value.mcpServers[input.serverName]
        : undefined;

      let nextText = projRead.exists ? projRead.rawText : "{}\n";
      let originLabel: string | null = "project override (.pi/mcp.json)";

      if (
        input.enabled &&
        userEnabledByDefault &&
        isPlainRecord(existingProjEntry) &&
        isOverrideOnlyEntry(existingProjEntry)
      ) {
        // Remove clean override object when restoring user-default enabled state.
        nextText = patchJsonc(
          nextText,
          ["mcpServers", input.serverName],
          undefined,
          pPath,
        );
        originLabel = null;
      } else {
        nextText = patchJsonc(
          nextText,
          ["mcpServers", input.serverName, "enabled"],
          input.enabled,
          pPath,
        );
      }

      await atomicWriteFile(pPath, nextText);
      const afterProjRead = await readFileWithHash(pPath);
      return {
        outcome: "ok",
        server: buildRecord({
          adapterId: "pi",
          serverName: input.serverName,
          scope: "user",
          enabled: input.enabled,
          rawEntry: userEntry,
          configPath: uPath,
          readInfo: userRead,
          fileHashOverride: computeCompositeHash(
            afterProjRead.fileHash,
            userRead.fileHash,
          ),
          originLabel,
          disableMechanism: "override",
        }),
        backupPath,
        affectedAdapters: ["pi"],
      };
    });
  },
};

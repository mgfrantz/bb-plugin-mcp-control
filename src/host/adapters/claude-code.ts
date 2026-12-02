import * as fs from "node:fs/promises";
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
import { listStashedEntries } from "../stash.js";
import {
  buildRecord,
  checkCasMatch,
  commandExists,
  computeCompositeHash,
  directoryExists,
  isPlainRecord,
  toggleJsoncViaStash,
} from "./helpers.js";
import type {
  AdapterContext,
  AdapterListResult,
  AdapterSetEnabledInput,
  AgentMcpAdapter,
} from "./types.js";

function claudeJsonPath(homeDir: string): string {
  return path.join(homeDir, ".claude.json");
}

function projectMcpJsonPath(projectPath: string): string {
  return path.join(projectPath, ".mcp.json");
}

async function resolveClaudeProjectKey(
  projectsObj: Record<string, unknown> | undefined,
  projectPath: string,
): Promise<string> {
  if (projectsObj && isPlainRecord(projectsObj[projectPath])) {
    return projectPath;
  }
  const realProjectPath = await fs
    .realpath(projectPath)
    .catch(() => path.resolve(projectPath));
  if (projectsObj && isPlainRecord(projectsObj[realProjectPath])) {
    return realProjectPath;
  }
  return projectPath;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function updateStringArray(
  current: readonly string[],
  item: string,
  include: boolean,
): string[] {
  const filtered = current.filter((entry) => entry !== item);
  return include ? [...filtered, item] : filtered;
}

export const claudeCodeAdapter: AgentMcpAdapter = {
  id: "claude-code",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await fileExists(claudeJsonPath(ctx.homeDir))) return true;
    if (await directoryExists(path.join(ctx.homeDir, ".claude"))) return true;
    return await commandExists("claude", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    // Claude Code stores both user-scope servers and project-scope override
    // lists inside ~/.claude.json so committed .mcp.json stays untouched.
    void scope;
    return [claudeJsonPath(ctx.homeDir)];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const cPath = claudeJsonPath(ctx.homeDir);
    const mPath = ctx.projectPath ? projectMcpJsonPath(ctx.projectPath) : null;

    const claudeRead = await readFileWithHash(cPath);
    const mcpRead = mPath ? await readFileWithHash(mPath) : null;

    const parseErrors: ParseError[] = [];
    let claudeDoc: Record<string, unknown> = {};
    if (claudeRead.exists) {
      const parsed = parseJsoncFile(claudeRead.rawText, cPath);
      if (!parsed.ok) {
        parseErrors.push(parsed.error);
      } else {
        claudeDoc = parsed.value;
      }
    }

    let mcpDoc: Record<string, unknown> = {};
    if (mcpRead && mcpRead.exists && mPath) {
      const parsed = parseJsoncFile(mcpRead.rawText, mPath);
      if (!parsed.ok) {
        parseErrors.push(parsed.error);
      } else {
        mcpDoc = parsed.value;
      }
    }

    const projectsMap = isPlainRecord(claudeDoc.projects)
      ? claudeDoc.projects
      : undefined;
    const projectKey = ctx.projectPath
      ? await resolveClaudeProjectKey(projectsMap, ctx.projectPath)
      : null;
    const projectState =
      projectKey && projectsMap && isPlainRecord(projectsMap[projectKey])
        ? projectsMap[projectKey]
        : {};

    const disabledMcpServers = new Set(
      readStringArray(projectState.disabledMcpServers),
    );
    const disabledMcpjsonServers = new Set(
      readStringArray(projectState.disabledMcpjsonServers),
    );
    const enabledMcpjsonServers = new Set(
      readStringArray(projectState.enabledMcpjsonServers),
    );

    const servers: McpServerRecord[] = [];
    const seenProjectNames = new Set<string>();

    // Project scope: <repo>/.mcp.json entries
    if (mPath && mcpRead && isPlainRecord(mcpDoc.mcpServers)) {
      const compositeHash = computeCompositeHash(
        claudeRead.fileHash,
        mcpRead.fileHash,
      );
      for (const [serverName, rawEntry] of Object.entries(mcpDoc.mcpServers)) {
        if (!isPlainRecord(rawEntry)) continue;
        seenProjectNames.add(serverName);
        let enabled: boolean;
        if (disabledMcpjsonServers.has(serverName)) {
          enabled = false;
        } else if (enabledMcpjsonServers.has(serverName)) {
          enabled = true;
        } else {
          enabled = rawEntry.disabled !== true && rawEntry.enabled !== false;
        }

        servers.push(
          buildRecord({
            adapterId: "claude-code",
            serverName,
            scope: "project",
            enabled,
            rawEntry,
            configPath: mPath,
            readInfo: mcpRead,
            fileHashOverride: compositeHash,
            originLabel: "via .mcp.json (state in ~/.claude.json)",
            disableMechanism: "override",
          }),
        );
      }
    }

    // Project scope: inline entries in ~/.claude.json -> projects[<repo>].mcpServers
    if (ctx.projectPath && isPlainRecord(projectState.mcpServers)) {
      for (const [serverName, rawEntry] of Object.entries(projectState.mcpServers)) {
        if (!isPlainRecord(rawEntry) || seenProjectNames.has(serverName)) continue;
        seenProjectNames.add(serverName);
        const enabled =
          !disabledMcpServers.has(serverName) &&
          rawEntry.disabled !== true &&
          rawEntry.enabled !== false;
        servers.push(
          buildRecord({
            adapterId: "claude-code",
            serverName,
            scope: "project",
            enabled,
            rawEntry,
            configPath: cPath,
            readInfo: claudeRead,
            originLabel: "project entry (~/.claude.json)",
            disableMechanism: "override",
          }),
        );
      }
    }

    // User scope: ~/.claude.json -> mcpServers + host-local global stash
    const seenUserNames = new Set<string>();
    if (isPlainRecord(claudeDoc.mcpServers)) {
      for (const [serverName, rawEntry] of Object.entries(claudeDoc.mcpServers)) {
        if (!isPlainRecord(rawEntry)) continue;
        seenUserNames.add(serverName);
        const disabledForProject =
          ctx.projectPath !== null && disabledMcpServers.has(serverName);
        const enabled =
          !disabledForProject &&
          rawEntry.disabled !== true &&
          rawEntry.enabled !== false;
        servers.push(
          buildRecord({
            adapterId: "claude-code",
            serverName,
            scope: "user",
            enabled,
            rawEntry,
            configPath: cPath,
            readInfo: claudeRead,
            originLabel: ctx.projectPath
              ? "per-project override (~/.claude.json)"
              : null,
            disableMechanism: ctx.projectPath ? "override" : "stash",
            stashed: false,
          }),
        );
      }
    }

    const stashedUser = await listStashedEntries(ctx.dataDir, {
      adapterId: "claude-code",
      scope: "user",
      projectPath: null,
    });
    for (const item of stashedUser) {
      if (seenUserNames.has(item.serverName)) continue;
      servers.push(
        buildRecord({
          adapterId: "claude-code",
          serverName: item.serverName,
          scope: "user",
          enabled: false,
          rawEntry: item.rawConfig,
          configPath: cPath,
          readInfo: claudeRead,
          originLabel: ctx.projectPath
            ? "globally stashed (enable in Global scope)"
            : "stashed",
          disableMechanism: "stash",
          stashed: true,
          readOnly: ctx.projectPath !== null,
          readOnlyReason:
            ctx.projectPath !== null
              ? "Globally stashed on host; switch scope to User / Global to restore."
              : null,
        }),
      );
    }

    return {
      installed:
        installed ||
        claudeRead.exists ||
        (mcpRead?.exists ?? false) ||
        stashedUser.length > 0,
      userConfigPath: claudeRead.exists ? cPath : null,
      projectConfigPath: mPath && mcpRead?.exists ? mPath : null,
      parseErrors,
      servers,
    };
  },

  async setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput> {
    const cPath = claudeJsonPath(ctx.homeDir);

    // User-scope global toggle (no project selected): use 0600 host-local stash.
    if (input.scope === "user" && !ctx.projectPath) {
      return await toggleJsoncViaStash({
        adapterId: "claude-code",
        scope: "user",
        projectPath: null,
        stashProjectKey: null,
        configPath: cPath,
        containerKey: "mcpServers",
        serverName: input.serverName,
        enabled: input.enabled,
        expectedFileHash: input.expectedFileHash,
        dataDir: ctx.dataDir,
        backupRetention: input.backupRetention,
        defaultMode: 0o600,
      });
    }

    if (!ctx.projectPath) {
      return {
        outcome: "unsupported",
        message: "A project path is required to toggle project-scope Claude Code MCPs.",
      };
    }

    const projectPath = ctx.projectPath;
    const mPath = projectMcpJsonPath(projectPath);

    return await withFileLock(cPath, async () => {
      const claudeRead = await readFileWithHash(cPath);
      const mcpRead = await readFileWithHash(mPath);

      const compositeHash =
        input.scope === "project" && mcpRead.exists
          ? computeCompositeHash(claudeRead.fileHash, mcpRead.fileHash)
          : undefined;

      const conflict = checkCasMatch({
        expectedFileHash: input.expectedFileHash,
        mutatedFileHash: claudeRead.fileHash,
        compositeFileHash: compositeHash,
      });
      if (conflict) return conflict;

      const parsedClaude = claudeRead.exists
        ? parseJsoncFile(claudeRead.rawText, cPath)
        : ({ ok: true, value: {} } as const);
      if (!parsedClaude.ok) {
        return {
          outcome: "error",
          message: `${parsedClaude.error.filePath}:${parsedClaude.error.line ?? 1}: ${parsedClaude.error.message}`,
        };
      }

      const projectsMap = isPlainRecord(parsedClaude.value.projects)
        ? parsedClaude.value.projects
        : undefined;
      const projectKey = await resolveClaudeProjectKey(projectsMap, projectPath);
      const projectState =
        projectsMap && isPlainRecord(projectsMap[projectKey])
          ? projectsMap[projectKey]
          : {};

      if (input.scope === "project") {
        let mcpDoc: Record<string, unknown> = {};
        if (mcpRead.exists) {
          const parsedMcp = parseJsoncFile(mcpRead.rawText, mPath);
          if (!parsedMcp.ok) {
            return {
              outcome: "error",
              message: `${parsedMcp.error.filePath}:${parsedMcp.error.line ?? 1}: ${parsedMcp.error.message}`,
            };
          }
          mcpDoc = parsedMcp.value;
        }

        const inMcpJson =
          isPlainRecord(mcpDoc.mcpServers) &&
          isPlainRecord(mcpDoc.mcpServers[input.serverName]);
        const inInlineProject =
          isPlainRecord(projectState.mcpServers) &&
          isPlainRecord(projectState.mcpServers[input.serverName]);

        if (!inMcpJson && !inInlineProject) {
          return {
            outcome: "error",
            message: `Project MCP server "${input.serverName}" was not found for ${projectPath}.`,
          };
        }

        const backupPath = await createBackup({
          dataDir: ctx.dataDir,
          adapterId: "claude-code",
          scope: "project",
          targetPath: cPath,
          retention: input.backupRetention,
        });

        let nextText = claudeRead.exists ? claudeRead.rawText : "{}\n";
        if (inMcpJson) {
          const nextDisabled = updateStringArray(
            readStringArray(projectState.disabledMcpjsonServers),
            input.serverName,
            !input.enabled,
          );
          const nextEnabled = updateStringArray(
            readStringArray(projectState.enabledMcpjsonServers),
            input.serverName,
            input.enabled,
          );
          nextText = patchJsonc(
            nextText,
            ["projects", projectKey, "disabledMcpjsonServers"],
            nextDisabled,
            cPath,
          );
          nextText = patchJsonc(
            nextText,
            ["projects", projectKey, "enabledMcpjsonServers"],
            nextEnabled,
            cPath,
          );
        } else {
          const nextDisabled = updateStringArray(
            readStringArray(projectState.disabledMcpServers),
            input.serverName,
            !input.enabled,
          );
          nextText = patchJsonc(
            nextText,
            ["projects", projectKey, "disabledMcpServers"],
            nextDisabled,
            cPath,
          );
        }

        await atomicWriteFile(cPath, nextText, { defaultMode: 0o600 });
        const afterClaudeRead = await readFileWithHash(cPath);

        const rawEntry = inMcpJson
          ? (mcpDoc.mcpServers as Record<string, unknown>)[input.serverName]
          : (projectState.mcpServers as Record<string, unknown>)[input.serverName];

        return {
          outcome: "ok",
          server: buildRecord({
            adapterId: "claude-code",
            serverName: input.serverName,
            scope: "project",
            enabled: input.enabled,
            rawEntry,
            configPath: inMcpJson ? mPath : cPath,
            readInfo: inMcpJson ? mcpRead : afterClaudeRead,
            fileHashOverride: inMcpJson
              ? computeCompositeHash(afterClaudeRead.fileHash, mcpRead.fileHash)
              : afterClaudeRead.fileHash,
            originLabel: inMcpJson
              ? "via .mcp.json (state in ~/.claude.json)"
              : "project entry (~/.claude.json)",
            disableMechanism: "override",
          }),
          backupPath,
          affectedAdapters: ["claude-code"],
        };
      }

      // scope === "user" with projectPath !== null: toggle disabledMcpServers
      const userServers = isPlainRecord(parsedClaude.value.mcpServers)
        ? parsedClaude.value.mcpServers
        : {};
      const rawEntry = userServers[input.serverName];
      if (!isPlainRecord(rawEntry)) {
        return {
          outcome: "error",
          message: `User MCP server "${input.serverName}" was not found in ${cPath} (if globally stashed, switch scope to User / Global to enable).`,
        };
      }

      const backupPath = await createBackup({
        dataDir: ctx.dataDir,
        adapterId: "claude-code",
        scope: "user",
        targetPath: cPath,
        retention: input.backupRetention,
      });

      const nextDisabled = updateStringArray(
        readStringArray(projectState.disabledMcpServers),
        input.serverName,
        !input.enabled,
      );
      const nextText = patchJsonc(
        claudeRead.rawText,
        ["projects", projectKey, "disabledMcpServers"],
        nextDisabled,
        cPath,
      );
      await atomicWriteFile(cPath, nextText, { defaultMode: 0o600 });
      const afterRead = await readFileWithHash(cPath);

      return {
        outcome: "ok",
        server: buildRecord({
          adapterId: "claude-code",
          serverName: input.serverName,
          scope: "user",
          enabled: input.enabled,
          rawEntry,
          configPath: cPath,
          readInfo: afterRead,
          originLabel: "per-project override (~/.claude.json)",
          disableMechanism: "override",
        }),
        backupPath,
        affectedAdapters: ["claude-code"],
      };
    });
  },
};

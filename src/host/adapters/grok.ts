import * as path from "node:path";
import type { McpScope, McpServerRecord, ParseError, SetEnabledOutput } from "../../../contract.js";
import {
  atomicWriteFile,
  createBackup,
  fileExists,
  readFileWithHash,
  withFileLock,
} from "../fs-utils.js";
import { parseJsoncFile } from "../jsonc-patch.js";
import {
  parseTomlFile,
  patchTomlTableEnabled,
  patchTomlTopLevelStringArray,
} from "../toml-patch.js";
import {
  buildRecord,
  checkCasMatch,
  commandExists,
  computeCompositeHash,
  directoryExists,
  isPlainRecord,
} from "./helpers.js";
import type {
  AdapterContext,
  AdapterListResult,
  AdapterSetEnabledInput,
  AgentMcpAdapter,
} from "./types.js";

function userConfigPath(homeDir: string): string {
  return path.join(homeDir, ".grok", "config.toml");
}

function projectGrokConfigPath(projectPath: string): string {
  return path.join(projectPath, ".grok", "config.toml");
}

export const grokAdapter: AgentMcpAdapter = {
  id: "acp-grok",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".grok"))) return true;
    return await commandExists("grok", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    // Grok prefers disabled_mcp_servers in ~/.grok/config.toml for both scopes.
    void scope;
    return [userConfigPath(ctx.homeDir)];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = userConfigPath(ctx.homeDir);
    const userRead = await readFileWithHash(uPath);

    const parseErrors: ParseError[] = [];
    let userDoc: Record<string, unknown> = {};
    if (userRead.exists) {
      const parsed = parseTomlFile(userRead.rawText, uPath);
      if (!parsed.ok) parseErrors.push(parsed.error);
      else userDoc = parsed.value;
    }

    const disabledSet = new Set(
      Array.isArray(userDoc.disabled_mcp_servers)
        ? userDoc.disabled_mcp_servers.filter(
            (item): item is string => typeof item === "string",
          )
        : [],
    );

    const servers: McpServerRecord[] = [];
    if (isPlainRecord(userDoc.mcp_servers)) {
      for (const [serverName, rawEntry] of Object.entries(userDoc.mcp_servers)) {
        if (!isPlainRecord(rawEntry)) continue;
        const enabled = !disabledSet.has(serverName) && rawEntry.enabled !== false;
        servers.push(
          buildRecord({
            adapterId: "acp-grok",
            serverName,
            scope: "user",
            enabled,
            rawEntry,
            configPath: uPath,
            readInfo: userRead,
            disableMechanism: "native",
          }),
        );
      }
    }

    let projectConfigExists = false;
    let firstProjectPath: string | null = null;

    if (ctx.projectPath) {
      const seenProject = new Set<string>();
      const grokProjPath = projectGrokConfigPath(ctx.projectPath);
      const grokProjRead = await readFileWithHash(grokProjPath);
      if (grokProjRead.exists) {
        projectConfigExists = true;
        firstProjectPath = grokProjPath;
        const parsed = parseTomlFile(grokProjRead.rawText, grokProjPath);
        if (!parsed.ok) {
          parseErrors.push(parsed.error);
        } else if (isPlainRecord(parsed.value.mcp_servers)) {
          const composite = computeCompositeHash(
            userRead.fileHash,
            grokProjRead.fileHash,
          );
          for (const [serverName, rawEntry] of Object.entries(
            parsed.value.mcp_servers,
          )) {
            if (!isPlainRecord(rawEntry)) continue;
            seenProject.add(serverName);
            const enabled =
              !disabledSet.has(serverName) && rawEntry.enabled !== false;
            servers.push(
              buildRecord({
                adapterId: "acp-grok",
                serverName,
                scope: "project",
                enabled,
                rawEntry,
                configPath: grokProjPath,
                readInfo: grokProjRead,
                fileHashOverride: composite,
                originLabel: "via .grok/config.toml (override in ~/.grok/config.toml)",
                disableMechanism: "override",
              }),
            );
          }
        }
      }

      const compatFiles: Array<{ filePath: string; label: string }> = [
        { filePath: path.join(ctx.projectPath, ".mcp.json"), label: "via .mcp.json" },
        {
          filePath: path.join(ctx.projectPath, ".cursor", "mcp.json"),
          label: "via .cursor/mcp.json",
        },
      ];

      for (const compat of compatFiles) {
        const read = await readFileWithHash(compat.filePath);
        if (!read.exists) continue;
        projectConfigExists = true;
        if (!firstProjectPath) firstProjectPath = compat.filePath;
        const parsed = parseJsoncFile(read.rawText, compat.filePath);
        if (!parsed.ok) {
          parseErrors.push(parsed.error);
          continue;
        }
        if (!isPlainRecord(parsed.value.mcpServers)) continue;
        const composite = computeCompositeHash(userRead.fileHash, read.fileHash);
        for (const [serverName, rawEntry] of Object.entries(
          parsed.value.mcpServers,
        )) {
          if (!isPlainRecord(rawEntry) || seenProject.has(serverName)) continue;
          seenProject.add(serverName);
          const enabled =
            !disabledSet.has(serverName) &&
            rawEntry.disabled !== true &&
            rawEntry.enabled !== false;
          servers.push(
            buildRecord({
              adapterId: "acp-grok",
              serverName,
              scope: "project",
              enabled,
              rawEntry,
              configPath: compat.filePath,
              readInfo: read,
              fileHashOverride: composite,
              originLabel: `${compat.label} (override in ~/.grok/config.toml)`,
              disableMechanism: "override",
            }),
          );
        }
      }
    }

    return {
      installed: installed || userRead.exists || projectConfigExists,
      userConfigPath: (await fileExists(uPath)) ? uPath : null,
      projectConfigPath: firstProjectPath,
      parseErrors,
      servers,
    };
  },

  async setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput> {
    if (input.scope === "project" && !ctx.projectPath) {
      return {
        outcome: "unsupported",
        message: "A project path is required to toggle project-scope Grok MCPs.",
      };
    }

    const uPath = userConfigPath(ctx.homeDir);

    return await withFileLock(uPath, async () => {
      const userRead = await readFileWithHash(uPath);

      let sourcePath = uPath;
      let sourceRead = userRead;
      let originLabel: string | null = null;
      let rawEntry: unknown = null;
      let compositeHash: string | null | undefined;

      if (input.scope === "user") {
        if (!userRead.exists) {
          return {
            outcome: "error",
            message: `Grok config file not found: ${uPath}`,
          };
        }
        const parsed = parseTomlFile(userRead.rawText, uPath);
        if (!parsed.ok) {
          return {
            outcome: "error",
            message: `${parsed.error.filePath}:${parsed.error.line ?? 1}: ${parsed.error.message}`,
          };
        }
        if (
          !isPlainRecord(parsed.value.mcp_servers) ||
          !isPlainRecord(parsed.value.mcp_servers[input.serverName])
        ) {
          return {
            outcome: "error",
            message: `MCP server "${input.serverName}" was not found in ${uPath}.`,
          };
        }
        rawEntry = parsed.value.mcp_servers[input.serverName];
      } else {
        const projectPath = ctx.projectPath!;
        const candidates: Array<{
          filePath: string;
          type: "toml" | "jsonc";
          label: string | null;
        }> = [
          {
            filePath: projectGrokConfigPath(projectPath),
            type: "toml",
            label: "via .grok/config.toml (override in ~/.grok/config.toml)",
          },
          {
            filePath: path.join(projectPath, ".mcp.json"),
            type: "jsonc",
            label: "via .mcp.json (override in ~/.grok/config.toml)",
          },
          {
            filePath: path.join(projectPath, ".cursor", "mcp.json"),
            type: "jsonc",
            label: "via .cursor/mcp.json (override in ~/.grok/config.toml)",
          },
        ];

        for (const candidate of candidates) {
          const read = await readFileWithHash(candidate.filePath);
          if (!read.exists) continue;
          if (candidate.type === "toml") {
            const parsed = parseTomlFile(read.rawText, candidate.filePath);
            if (
              parsed.ok &&
              isPlainRecord(parsed.value.mcp_servers) &&
              isPlainRecord(parsed.value.mcp_servers[input.serverName])
            ) {
              sourcePath = candidate.filePath;
              sourceRead = read;
              originLabel = candidate.label;
              rawEntry = parsed.value.mcp_servers[input.serverName];
              break;
            }
          } else {
            const parsed = parseJsoncFile(read.rawText, candidate.filePath);
            if (
              parsed.ok &&
              isPlainRecord(parsed.value.mcpServers) &&
              isPlainRecord(parsed.value.mcpServers[input.serverName])
            ) {
              sourcePath = candidate.filePath;
              sourceRead = read;
              originLabel = candidate.label;
              rawEntry = parsed.value.mcpServers[input.serverName];
              break;
            }
          }
        }

        if (!rawEntry) {
          return {
            outcome: "error",
            message: `Project MCP server "${input.serverName}" was not found for Grok in ${projectPath}.`,
          };
        }
        compositeHash = computeCompositeHash(userRead.fileHash, sourceRead.fileHash);
      }

      const conflict = checkCasMatch({
        expectedFileHash: input.expectedFileHash,
        mutatedFileHash: userRead.fileHash,
        compositeFileHash: compositeHash,
      });
      if (conflict) return conflict;

      const parsedUser = userRead.exists
        ? parseTomlFile(userRead.rawText, uPath)
        : ({ ok: true, value: {} } as const);
      if (!parsedUser.ok) {
        return {
          outcome: "error",
          message: `${parsedUser.error.filePath}:${parsedUser.error.line ?? 1}: ${parsedUser.error.message}`,
        };
      }

      const backupPath = await createBackup({
        dataDir: ctx.dataDir,
        adapterId: "acp-grok",
        scope: input.scope,
        targetPath: uPath,
        retention: input.backupRetention,
      });

      let nextText = patchTomlTopLevelStringArray(
        userRead.rawText,
        "disabled_mcp_servers",
        input.serverName,
        !input.enabled,
        uPath,
      );

      // If enabling a user-scope server whose table explicitly had `enabled = false`,
      // ensure that table flag is also flipped to true.
      if (
        input.scope === "user" &&
        input.enabled &&
        isPlainRecord(parsedUser.value.mcp_servers) &&
        isPlainRecord(parsedUser.value.mcp_servers[input.serverName]) &&
        (parsedUser.value.mcp_servers[input.serverName] as Record<string, unknown>)
          .enabled === false
      ) {
        nextText = patchTomlTableEnabled(
          nextText,
          "mcp_servers",
          input.serverName,
          true,
          uPath,
        );
      }

      await atomicWriteFile(uPath, nextText);
      const afterUserRead = await readFileWithHash(uPath);
      const finalHash =
        input.scope === "project"
          ? computeCompositeHash(afterUserRead.fileHash, sourceRead.fileHash)
          : afterUserRead.fileHash;

      return {
        outcome: "ok",
        server: buildRecord({
          adapterId: "acp-grok",
          serverName: input.serverName,
          scope: input.scope,
          enabled: input.enabled,
          rawEntry,
          configPath: sourcePath,
          readInfo: sourceRead,
          fileHashOverride: finalHash,
          originLabel,
          disableMechanism: input.scope === "project" ? "override" : "native",
        }),
        backupPath,
        affectedAdapters: ["acp-grok"],
      };
    });
  },
};

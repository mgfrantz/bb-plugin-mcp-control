import * as path from "node:path";
import type { McpScope, McpServerRecord, ParseError, SetEnabledOutput } from "../../../contract.js";
import {
  atomicWriteFile,
  createBackup,
  fileExists,
  readFileWithHash,
  withFileLock,
} from "../fs-utils.js";
import { parseTomlFile, patchTomlTableEnabled } from "../toml-patch.js";
import {
  buildRecord,
  checkCasMatch,
  commandExists,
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
  return path.join(homeDir, ".codex", "config.toml");
}

function projectConfigPath(projectPath: string): string {
  return path.join(projectPath, ".codex", "config.toml");
}

async function scanTomlFile(
  filePath: string,
  scope: McpScope,
): Promise<{
  exists: boolean;
  parseError: ParseError | null;
  servers: McpServerRecord[];
}> {
  const read = await readFileWithHash(filePath);
  if (!read.exists) {
    return { exists: false, parseError: null, servers: [] };
  }
  const parsed = parseTomlFile(read.rawText, filePath);
  if (!parsed.ok) {
    return { exists: true, parseError: parsed.error, servers: [] };
  }
  const mcpServers = parsed.value.mcp_servers;
  if (!isPlainRecord(mcpServers)) {
    return { exists: true, parseError: null, servers: [] };
  }

  const servers: McpServerRecord[] = [];
  for (const [serverName, rawEntry] of Object.entries(mcpServers)) {
    if (!isPlainRecord(rawEntry)) continue;
    servers.push(
      buildRecord({
        adapterId: "codex",
        serverName,
        scope,
        enabled: rawEntry.enabled !== false,
        rawEntry,
        configPath: filePath,
        readInfo: read,
        disableMechanism: "native",
      }),
    );
  }
  return { exists: true, parseError: null, servers };
}

export const codexAdapter: AgentMcpAdapter = {
  id: "codex",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".codex"))) return true;
    return await commandExists("codex", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "user") return [userConfigPath(ctx.homeDir)];
    return ctx.projectPath ? [projectConfigPath(ctx.projectPath)] : [];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = userConfigPath(ctx.homeDir);
    const pPath = ctx.projectPath ? projectConfigPath(ctx.projectPath) : null;

    const userRes = await scanTomlFile(uPath, "user");
    const projectRes = pPath
      ? await scanTomlFile(pPath, "project")
      : { exists: false, parseError: null, servers: [] };

    const parseErrors: ParseError[] = [];
    if (userRes.parseError) parseErrors.push(userRes.parseError);
    if (projectRes.parseError) parseErrors.push(projectRes.parseError);

    return {
      installed: installed || userRes.exists || projectRes.exists,
      userConfigPath: (await fileExists(uPath)) ? uPath : null,
      projectConfigPath: pPath && (await fileExists(pPath)) ? pPath : null,
      parseErrors,
      servers: [...projectRes.servers, ...userRes.servers],
    };
  },

  async setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput> {
    if (input.scope === "project" && !ctx.projectPath) {
      return {
        outcome: "unsupported",
        message: "A project path is required to toggle project-scope Codex MCPs.",
      };
    }

    const targetPath =
      input.scope === "user"
        ? userConfigPath(ctx.homeDir)
        : projectConfigPath(ctx.projectPath!);

    return await withFileLock(targetPath, async () => {
      const read = await readFileWithHash(targetPath);
      const conflict = checkCasMatch({
        expectedFileHash: input.expectedFileHash,
        mutatedFileHash: read.fileHash,
      });
      if (conflict) return conflict;

      if (!read.exists) {
        return {
          outcome: "error",
          message: `Codex config file not found: ${targetPath}`,
        };
      }

      const parsed = parseTomlFile(read.rawText, targetPath);
      if (!parsed.ok) {
        return {
          outcome: "error",
          message: `${parsed.error.filePath}:${parsed.error.line ?? 1}: ${parsed.error.message}`,
        };
      }

      const mcpServers = parsed.value.mcp_servers;
      if (!isPlainRecord(mcpServers) || !isPlainRecord(mcpServers[input.serverName])) {
        return {
          outcome: "error",
          message: `MCP server "${input.serverName}" was not found in ${targetPath}.`,
        };
      }

      const backupPath = await createBackup({
        dataDir: ctx.dataDir,
        adapterId: "codex",
        scope: input.scope,
        targetPath,
        retention: input.backupRetention,
      });

      const nextText = patchTomlTableEnabled(
        read.rawText,
        "mcp_servers",
        input.serverName,
        input.enabled,
        targetPath,
      );
      await atomicWriteFile(targetPath, nextText);

      const afterRead = await readFileWithHash(targetPath);
      const afterParsed = parseTomlFile(afterRead.rawText, targetPath);
      const afterEntry =
        afterParsed.ok && isPlainRecord(afterParsed.value.mcp_servers)
          ? afterParsed.value.mcp_servers[input.serverName]
          : mcpServers[input.serverName];

      return {
        outcome: "ok",
        server: buildRecord({
          adapterId: "codex",
          serverName: input.serverName,
          scope: input.scope,
          enabled: input.enabled,
          rawEntry: afterEntry,
          configPath: targetPath,
          readInfo: afterRead,
          disableMechanism: "native",
        }),
        backupPath,
        affectedAdapters: ["codex"],
      };
    });
  },
};

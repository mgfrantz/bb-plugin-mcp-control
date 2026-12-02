import * as path from "node:path";
import type { McpScope, McpServerRecord, ParseError, SetEnabledOutput } from "../../../contract.js";
import { fileExists, readFileWithHash } from "../fs-utils.js";
import { parseJsoncFile } from "../jsonc-patch.js";
import {
  buildRecord,
  commandExists,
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
  return path.join(homeDir, ".omp", "agent", "mcp.json");
}

export const ompAdapter: AgentMcpAdapter = {
  id: "acp-omp",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".omp"))) return true;
    return await commandExists("omp", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "user") return [userConfigPath(ctx.homeDir)];
    return [];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = userConfigPath(ctx.homeDir);
    const userRead = await readFileWithHash(uPath);

    const parseErrors: ParseError[] = [];
    const servers: McpServerRecord[] = [];

    if (userRead.exists) {
      const parsed = parseJsoncFile(userRead.rawText, uPath);
      if (!parsed.ok) {
        parseErrors.push(parsed.error);
      } else if (isPlainRecord(parsed.value.mcpServers)) {
        for (const [serverName, rawEntry] of Object.entries(
          parsed.value.mcpServers,
        )) {
          if (!isPlainRecord(rawEntry)) continue;
          servers.push(
            buildRecord({
              adapterId: "acp-omp",
              serverName,
              scope: "user",
              enabled: rawEntry.enabled !== false && rawEntry.disabled !== true,
              rawEntry,
              configPath: uPath,
              readInfo: userRead,
              disableMechanism: "native",
            }),
          );
        }
      }
    }

    let firstProjectPath: string | null = null;
    if (ctx.projectPath) {
      const compatFiles: Array<{
        filePath: string;
        label: string;
        containerKeys: readonly string[];
      }> = [
        {
          filePath: path.join(ctx.projectPath, ".mcp.json"),
          label: "via .mcp.json",
          containerKeys: ["mcpServers"],
        },
        {
          filePath: path.join(ctx.projectPath, ".cursor", "mcp.json"),
          label: "via .cursor/mcp.json",
          containerKeys: ["mcpServers"],
        },
        {
          filePath: path.join(ctx.projectPath, ".vscode", "mcp.json"),
          label: "via .vscode/mcp.json",
          containerKeys: ["servers", "mcpServers"],
        },
      ];

      const seenProject = new Set<string>();
      for (const compat of compatFiles) {
        const read = await readFileWithHash(compat.filePath);
        if (!read.exists) continue;
        if (!firstProjectPath) firstProjectPath = compat.filePath;
        const parsed = parseJsoncFile(read.rawText, compat.filePath);
        if (!parsed.ok) {
          parseErrors.push(parsed.error);
          continue;
        }
        for (const key of compat.containerKeys) {
          const container = parsed.value[key];
          if (!isPlainRecord(container)) continue;
          for (const [serverName, rawEntry] of Object.entries(container)) {
            if (!isPlainRecord(rawEntry) || seenProject.has(serverName)) continue;
            seenProject.add(serverName);
            servers.push(
              buildRecord({
                adapterId: "acp-omp",
                serverName,
                scope: "project",
                enabled: rawEntry.enabled !== false && rawEntry.disabled !== true,
                rawEntry,
                configPath: compat.filePath,
                readInfo: read,
                originLabel: compat.label,
                disableMechanism: "readonly",
                readOnly: true,
                readOnlyReason: `Compat source (${compat.label}); toggle in the owning agent instead.`,
              }),
            );
          }
        }
      }
    }

    return {
      installed: installed || userRead.exists || firstProjectPath !== null,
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
    if (input.scope === "project") {
      return {
        outcome: "unsupported",
        message:
          "OMP project MCPs come from read-only compat files (.mcp.json, .cursor/mcp.json, .vscode/mcp.json); toggle them in their source agent.",
      };
    }

    return await toggleJsoncBooleanFlag({
      adapterId: "acp-omp",
      scope: "user",
      configPath: userConfigPath(ctx.homeDir),
      containerPath: ["mcpServers"],
      flagKey: "enabled",
      serverName: input.serverName,
      enabled: input.enabled,
      expectedFileHash: input.expectedFileHash,
      dataDir: ctx.dataDir,
      backupRetention: input.backupRetention,
    });
  },
};

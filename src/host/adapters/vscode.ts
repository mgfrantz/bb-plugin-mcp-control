import * as path from "node:path";
import type { McpScope, ParseError, SetEnabledOutput } from "../../../contract.js";
import { fileExists, readFileWithHash } from "../fs-utils.js";
import { parseJsoncFile } from "../jsonc-patch.js";
import {
  commandExists,
  directoryExists,
  isPlainRecord,
  listJsoncWithStash,
  toggleJsoncViaStash,
} from "./helpers.js";
import type {
  AdapterContext,
  AdapterListResult,
  AdapterSetEnabledInput,
  AgentMcpAdapter,
} from "./types.js";

export function vscodeUserConfigPath(ctx: AdapterContext): string {
  const platform = ctx.platform ?? process.platform;
  if (platform === "darwin") {
    return path.join(
      ctx.homeDir,
      "Library",
      "Application Support",
      "Code",
      "User",
      "mcp.json",
    );
  }
  if (platform === "win32") {
    const appData =
      ctx.appDataDir ??
      process.env.APPDATA ??
      path.join(ctx.homeDir, "AppData", "Roaming");
    return path.join(appData, "Code", "User", "mcp.json");
  }
  return path.join(ctx.homeDir, ".config", "Code", "User", "mcp.json");
}

function projectConfigPath(projectPath: string): string {
  return path.join(projectPath, ".vscode", "mcp.json");
}

async function detectVscodeContainerKey(filePath: string): Promise<string> {
  const read = await readFileWithHash(filePath);
  if (!read.exists) return "servers";
  const parsed = parseJsoncFile(read.rawText, filePath);
  if (!parsed.ok) return "servers";
  if (isPlainRecord(parsed.value.servers)) return "servers";
  if (isPlainRecord(parsed.value.mcpServers)) return "mcpServers";
  return "servers";
}

export const vscodeAdapter: AgentMcpAdapter = {
  id: "vscode",

  async detect(ctx: AdapterContext): Promise<boolean> {
    const uDir = path.dirname(vscodeUserConfigPath(ctx));
    if (await directoryExists(uDir)) return true;
    if (await directoryExists(path.join(ctx.homeDir, ".vscode"))) return true;
    return await commandExists("code", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "user") return [vscodeUserConfigPath(ctx)];
    return ctx.projectPath ? [projectConfigPath(ctx.projectPath)] : [];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = vscodeUserConfigPath(ctx);
    const pPath = ctx.projectPath ? projectConfigPath(ctx.projectPath) : null;

    const uKey = await detectVscodeContainerKey(uPath);
    const userRes = await listJsoncWithStash({
      adapterId: "vscode",
      scope: "user",
      stashProjectKey: null,
      configPath: uPath,
      containerKey: uKey,
      dataDir: ctx.dataDir,
    });

    const pKey = pPath ? await detectVscodeContainerKey(pPath) : "servers";
    const projRes = pPath
      ? await listJsoncWithStash({
          adapterId: "vscode",
          scope: "project",
          stashProjectKey: ctx.projectPath,
          configPath: pPath,
          containerKey: pKey,
          dataDir: ctx.dataDir,
        })
      : null;

    const parseErrors: ParseError[] = [];
    if (userRes.parseError) parseErrors.push(userRes.parseError);
    if (projRes?.parseError) parseErrors.push(projRes.parseError);

    return {
      installed:
        installed ||
        userRes.readInfo.exists ||
        (projRes?.readInfo.exists ?? false) ||
        userRes.servers.length > 0 ||
        (projRes?.servers.length ?? 0) > 0,
      userConfigPath: (await fileExists(uPath)) ? uPath : null,
      projectConfigPath: pPath && (await fileExists(pPath)) ? pPath : null,
      parseErrors,
      servers: [...(projRes?.servers ?? []), ...userRes.servers],
    };
  },

  async setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput> {
    if (input.scope === "project" && !ctx.projectPath) {
      return {
        outcome: "unsupported",
        message: "A project path is required to toggle project-scope VS Code MCPs.",
      };
    }

    const configPath =
      input.scope === "user"
        ? vscodeUserConfigPath(ctx)
        : projectConfigPath(ctx.projectPath!);
    const containerKey = await detectVscodeContainerKey(configPath);

    return await toggleJsoncViaStash({
      adapterId: "vscode",
      scope: input.scope,
      projectPath: ctx.projectPath,
      stashProjectKey: input.scope === "project" ? ctx.projectPath : null,
      configPath,
      containerKey,
      serverName: input.serverName,
      enabled: input.enabled,
      expectedFileHash: input.expectedFileHash,
      dataDir: ctx.dataDir,
      backupRetention: input.backupRetention,
    });
  },
};

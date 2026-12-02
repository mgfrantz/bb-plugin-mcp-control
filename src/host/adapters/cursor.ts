import * as path from "node:path";
import type { McpScope, ParseError, SetEnabledOutput } from "../../../contract.js";
import { fileExists } from "../fs-utils.js";
import {
  commandExists,
  directoryExists,
  listJsoncWithStash,
  toggleJsoncViaStash,
} from "./helpers.js";
import type {
  AdapterContext,
  AdapterListResult,
  AdapterSetEnabledInput,
  AgentMcpAdapter,
} from "./types.js";

function userConfigPath(homeDir: string): string {
  return path.join(homeDir, ".cursor", "mcp.json");
}

function projectConfigPath(projectPath: string): string {
  return path.join(projectPath, ".cursor", "mcp.json");
}

export const cursorAdapter: AgentMcpAdapter = {
  id: "cursor",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".cursor"))) return true;
    return await commandExists("cursor", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "user") return [userConfigPath(ctx.homeDir)];
    return ctx.projectPath ? [projectConfigPath(ctx.projectPath)] : [];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = userConfigPath(ctx.homeDir);
    const pPath = ctx.projectPath ? projectConfigPath(ctx.projectPath) : null;

    const userRes = await listJsoncWithStash({
      adapterId: "cursor",
      scope: "user",
      stashProjectKey: null,
      configPath: uPath,
      containerKey: "mcpServers",
      dataDir: ctx.dataDir,
    });

    const projRes = pPath
      ? await listJsoncWithStash({
          adapterId: "cursor",
          scope: "project",
          stashProjectKey: ctx.projectPath,
          configPath: pPath,
          containerKey: "mcpServers",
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
        message: "A project path is required to toggle project-scope Cursor MCPs.",
      };
    }

    const configPath =
      input.scope === "user"
        ? userConfigPath(ctx.homeDir)
        : projectConfigPath(ctx.projectPath!);

    return await toggleJsoncViaStash({
      adapterId: "cursor",
      scope: input.scope,
      projectPath: ctx.projectPath,
      stashProjectKey: input.scope === "project" ? ctx.projectPath : null,
      configPath,
      containerKey: "mcpServers",
      serverName: input.serverName,
      enabled: input.enabled,
      expectedFileHash: input.expectedFileHash,
      dataDir: ctx.dataDir,
      backupRetention: input.backupRetention,
    });
  },
};

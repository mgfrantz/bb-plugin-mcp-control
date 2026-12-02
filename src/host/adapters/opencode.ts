import * as path from "node:path";
import type { McpScope, McpServerRecord, ParseError, SetEnabledOutput } from "../../../contract.js";
import { fileExists, readFileWithHash } from "../fs-utils.js";
import { parseJsoncFile } from "../jsonc-patch.js";
import {
  buildRecord,
  checkCasMatch,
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

async function resolveOpenCodeFile(
  candidates: readonly string[],
): Promise<string> {
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return candidates[0]!;
}

function userCandidates(homeDir: string): string[] {
  const dir = path.join(homeDir, ".config", "opencode");
  return [path.join(dir, "opencode.json"), path.join(dir, "opencode.jsonc")];
}

function projectCandidates(projectPath: string): string[] {
  return [
    path.join(projectPath, "opencode.json"),
    path.join(projectPath, "opencode.jsonc"),
    path.join(projectPath, ".opencode", "opencode.json"),
    path.join(projectPath, ".opencode", "opencode.jsonc"),
  ];
}

function detectOpenCodeMcpContainer(doc: Record<string, unknown>): {
  containerPath: string[];
  entries: Record<string, unknown>;
} {
  if (!isPlainRecord(doc.mcp)) {
    return { containerPath: ["mcp"], entries: {} };
  }
  const mcpObj = doc.mcp;
  if (isPlainRecord(mcpObj.servers)) {
    const serverEntries = mcpObj.servers;
    // Detect v1 `mcp.servers.<name>` vs v2 `mcp.<name>` (in case a server happens to be named something else).
    const looksLikeServerDef =
      typeof serverEntries.command === "string" ||
      typeof serverEntries.url === "string" ||
      typeof serverEntries.type === "string";
    if (!looksLikeServerDef) {
      return { containerPath: ["mcp", "servers"], entries: serverEntries };
    }
  }
  return { containerPath: ["mcp"], entries: mcpObj };
}

async function scanOpenCodeFile(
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
  const parsed = parseJsoncFile(read.rawText, filePath);
  if (!parsed.ok) {
    return { exists: true, parseError: parsed.error, servers: [] };
  }

  const { entries } = detectOpenCodeMcpContainer(parsed.value);
  const servers: McpServerRecord[] = [];
  for (const [serverName, rawEntry] of Object.entries(entries)) {
    if (!isPlainRecord(rawEntry)) continue;
    servers.push(
      buildRecord({
        adapterId: "acp-opencode",
        serverName,
        scope,
        enabled: rawEntry.enabled !== false && rawEntry.disabled !== true,
        rawEntry,
        configPath: filePath,
        readInfo: read,
        disableMechanism: "native",
      }),
    );
  }
  return { exists: true, parseError: null, servers };
}

export const opencodeAdapter: AgentMcpAdapter = {
  id: "acp-opencode",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".config", "opencode"))) {
      return true;
    }
    return await commandExists("opencode", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "user") return userCandidates(ctx.homeDir);
    return ctx.projectPath ? projectCandidates(ctx.projectPath) : [];
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = await resolveOpenCodeFile(userCandidates(ctx.homeDir));
    const pPath = ctx.projectPath
      ? await resolveOpenCodeFile(projectCandidates(ctx.projectPath))
      : null;

    const userRes = await scanOpenCodeFile(uPath, "user");
    const projRes = pPath
      ? await scanOpenCodeFile(pPath, "project")
      : { exists: false, parseError: null, servers: [] };

    const parseErrors: ParseError[] = [];
    if (userRes.parseError) parseErrors.push(userRes.parseError);
    if (projRes.parseError) parseErrors.push(projRes.parseError);

    return {
      installed: installed || userRes.exists || projRes.exists,
      userConfigPath: userRes.exists ? uPath : null,
      projectConfigPath: pPath && projRes.exists ? pPath : null,
      parseErrors,
      servers: [...projRes.servers, ...userRes.servers],
    };
  },

  async setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput> {
    if (input.scope === "project" && !ctx.projectPath) {
      return {
        outcome: "unsupported",
        message: "A project path is required to toggle project-scope OpenCode MCPs.",
      };
    }

    const targetPath =
      input.scope === "user"
        ? await resolveOpenCodeFile(userCandidates(ctx.homeDir))
        : await resolveOpenCodeFile(projectCandidates(ctx.projectPath!));

    const read = await readFileWithHash(targetPath);
    const conflict = checkCasMatch({
      expectedFileHash: input.expectedFileHash,
      mutatedFileHash: read.fileHash,
    });
    if (conflict) return conflict;

    if (!read.exists) {
      return {
        outcome: "error",
        message: `OpenCode config file not found: ${targetPath}`,
      };
    }
    const parsed = parseJsoncFile(read.rawText, targetPath);
    if (!parsed.ok) {
      return {
        outcome: "error",
        message: `${parsed.error.filePath}:${parsed.error.line ?? 1}: ${parsed.error.message}`,
      };
    }

    const { containerPath } = detectOpenCodeMcpContainer(parsed.value);
    return await toggleJsoncBooleanFlag({
      adapterId: "acp-opencode",
      scope: input.scope,
      configPath: targetPath,
      containerPath,
      flagKey: "enabled",
      serverName: input.serverName,
      enabled: input.enabled,
      expectedFileHash: input.expectedFileHash,
      dataDir: ctx.dataDir,
      backupRetention: input.backupRetention,
    });
  },
};

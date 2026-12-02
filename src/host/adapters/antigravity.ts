import * as os from "node:os";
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
  directoryExists,
  isPlainRecord,
  runHostCommand,
} from "./helpers.js";
import type {
  AdapterContext,
  AdapterListResult,
  AdapterSetEnabledInput,
  AgentMcpAdapter,
} from "./types.js";

function userConfigCandidates(homeDir: string): string[] {
  return [
    path.join(homeDir, ".gemini", "config", "mcp_config.json"),
    path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
  ];
}

async function resolveAntigravityConfigPath(homeDir: string): Promise<string> {
  const candidates = userConfigCandidates(homeDir);
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return candidates[0]!;
}

export const antigravityAdapter: AgentMcpAdapter = {
  id: "acp-antigravity",

  async detect(ctx: AdapterContext): Promise<boolean> {
    if (await directoryExists(path.join(ctx.homeDir, ".gemini", "config"))) return true;
    if (await directoryExists(path.join(ctx.homeDir, ".gemini", "antigravity"))) {
      return true;
    }
    return await commandExists("agy", ctx);
  },

  async getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]> {
    if (scope === "project") return [];
    return userConfigCandidates(ctx.homeDir);
  },

  async list(ctx: AdapterContext): Promise<AdapterListResult> {
    const installed = await this.detect(ctx);
    const uPath = await resolveAntigravityConfigPath(ctx.homeDir);
    const read = await readFileWithHash(uPath);

    const parseErrors: ParseError[] = [];
    const servers: McpServerRecord[] = [];

    if (read.exists) {
      const parsed = parseJsoncFile(read.rawText, uPath);
      if (!parsed.ok) {
        parseErrors.push(parsed.error);
      } else if (isPlainRecord(parsed.value.mcpServers)) {
        for (const [serverName, rawEntry] of Object.entries(
          parsed.value.mcpServers,
        )) {
          if (!isPlainRecord(rawEntry)) continue;
          servers.push(
            buildRecord({
              adapterId: "acp-antigravity",
              serverName,
              scope: "user",
              enabled: rawEntry.disabled !== true && rawEntry.enabled !== false,
              rawEntry,
              configPath: uPath,
              readInfo: read,
              disableMechanism: "native",
              globalOnly: true,
            }),
          );
        }
      }
    }

    return {
      installed: installed || read.exists,
      userConfigPath: read.exists ? uPath : null,
      projectConfigPath: null,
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
          "Antigravity (agy) only supports global/user-scope MCP configuration.",
      };
    }

    const targetPath = await resolveAntigravityConfigPath(ctx.homeDir);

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
          message: `Antigravity MCP config file not found: ${targetPath}`,
        };
      }

      const parsed = parseJsoncFile(read.rawText, targetPath);
      if (!parsed.ok) {
        return {
          outcome: "error",
          message: `${parsed.error.filePath}:${parsed.error.line ?? 1}: ${parsed.error.message}`,
        };
      }

      const mcpServers = parsed.value.mcpServers;
      if (!isPlainRecord(mcpServers) || !isPlainRecord(mcpServers[input.serverName])) {
        return {
          outcome: "error",
          message: `MCP server "${input.serverName}" was not found in ${targetPath}.`,
        };
      }

      const backupPath = await createBackup({
        dataDir: ctx.dataDir,
        adapterId: "acp-antigravity",
        scope: "user",
        targetPath,
        retention: input.backupRetention,
      });

      const entry = mcpServers[input.serverName] as Record<string, unknown>;
      let usedCli = false;

      // Only call the host `agy` binary when targeting the user's real home
      // directory (or when a test injects a custom commandRunner).
      const canUseCli =
        !ctx.disableCliProbe &&
        (ctx.commandRunner !== undefined ||
          path.resolve(ctx.homeDir) === path.resolve(os.homedir()));

      if (canUseCli) {
        try {
          const runner = ctx.commandRunner ?? runHostCommand;
          const res = await runner(
            "agy",
            ["mcp", input.enabled ? "enable" : "disable", input.serverName],
            ctx.signal,
          );
          if (res.exitCode === 0) {
            const postCliRead = await readFileWithHash(targetPath);
            const postParsed = parseJsoncFile(postCliRead.rawText, targetPath);
            if (
              postParsed.ok &&
              isPlainRecord(postParsed.value.mcpServers) &&
              isPlainRecord(postParsed.value.mcpServers[input.serverName])
            ) {
              const postEntry = postParsed.value.mcpServers[
                input.serverName
              ] as Record<string, unknown>;
              const actualEnabled =
                postEntry.disabled !== true && postEntry.enabled !== false;
              if (actualEnabled === input.enabled) {
                usedCli = true;
                return {
                  outcome: "ok",
                  server: buildRecord({
                    adapterId: "acp-antigravity",
                    serverName: input.serverName,
                    scope: "user",
                    enabled: input.enabled,
                    rawEntry: postEntry,
                    configPath: targetPath,
                    readInfo: postCliRead,
                    disableMechanism: "cli",
                    globalOnly: true,
                  }),
                  backupPath,
                  affectedAdapters: ["acp-antigravity"],
                };
              }
            }
          }
        } catch {
          // Fall back to direct JSONC edit cleanly.
        }
      }

      let nextText = patchJsonc(
        read.rawText,
        ["mcpServers", input.serverName, "disabled"],
        !input.enabled,
        targetPath,
      );
      if ("enabled" in entry) {
        nextText = patchJsonc(
          nextText,
          ["mcpServers", input.serverName, "enabled"],
          undefined,
          targetPath,
        );
      }
      await atomicWriteFile(targetPath, nextText);
      const afterRead = await readFileWithHash(targetPath);
      const afterParsed = parseJsoncFile(afterRead.rawText, targetPath);
      const afterEntry =
        afterParsed.ok && isPlainRecord(afterParsed.value.mcpServers)
          ? (afterParsed.value.mcpServers[input.serverName] ?? entry)
          : entry;

      return {
        outcome: "ok",
        server: buildRecord({
          adapterId: "acp-antigravity",
          serverName: input.serverName,
          scope: "user",
          enabled: input.enabled,
          rawEntry: afterEntry,
          configPath: targetPath,
          readInfo: afterRead,
          disableMechanism: usedCli ? "cli" : "native",
          globalOnly: true,
        }),
        backupPath,
        affectedAdapters: ["acp-antigravity"],
      };
    });
  },
};

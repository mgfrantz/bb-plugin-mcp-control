import {
  PLUGIN_CLI_OUTPUT_MAX_BYTES,
  PluginCliError,
  cliCommand,
  defineCli,
  type PluginCliRegistration,
} from "@get-bb/plugin-sdk";
import { getAdapterDefinition, normalizeAdapterId } from "../shared/adapters.js";
import type { McpCoordinator } from "./coordinator.js";

function boundedText(text: string): string {
  const maxBytes = PLUGIN_CLI_OUTPUT_MAX_BYTES - 1024;
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n... (output truncated to stay within BB CLI output limit)";
  const slice = Buffer.from(text, "utf8")
    .subarray(0, maxBytes - Buffer.byteLength(suffix, "utf8"))
    .toString("utf8");
  return `${slice}${suffix}`;
}

function boundedJson(payload: unknown): string {
  const serialized = JSON.stringify({ ok: true, result: payload });
  if (Buffer.byteLength(serialized, "utf8") <= PLUGIN_CLI_OUTPUT_MAX_BYTES) {
    return serialized;
  }
  throw new PluginCliError("Result exceeded the maximum BB CLI output size.", {
    code: "output_too_large",
    hint: "Narrow the query using --agent or --scope.",
  });
}

function formatServerListText(
  data: Awaited<ReturnType<McpCoordinator["list"]>>,
  agentFilter: string | null,
  scopeFilter: "user" | "project" | "all",
): string {
  const lines: string[] = [];
  lines.push(
    `Machine: ${data.hostName ?? "unknown"} (${data.hostId ?? "none"})${data.hostOffline ? " [OFFLINE]" : ""}`,
  );
  if (data.projectId) {
    lines.push(
      `Project: ${data.projectName ?? data.projectId} (${data.projectPath ?? "no checkout path on host"})`,
    );
  } else {
    lines.push("Project: User / Global");
  }
  if (data.hostError) {
    lines.push(`Warning: ${data.hostError}`);
  }

  for (const adapter of data.adapters) {
    for (const err of adapter.parseErrors) {
      const loc =
        err.line !== null ? `:${err.line}${err.column !== null ? `:${err.column}` : ""}` : "";
      lines.push(
        `Parse error [${adapter.shortName}] ${err.filePath}${loc}: ${err.message}`,
      );
    }
  }

  const filtered = data.servers.filter((s) => {
    if (agentFilter && s.adapterId !== agentFilter) return false;
    if (scopeFilter !== "all" && s.scope !== scopeFilter) return false;
    return true;
  });

  if (filtered.length === 0) {
    lines.push("No matching MCP servers found.");
    return boundedText(lines.join("\n"));
  }

  lines.push("");
  for (const server of filtered) {
    const def = getAdapterDefinition(server.adapterId);
    const agentLabel = def?.shortName ?? server.adapterId;
    const state = server.enabled ? "ON " : "OFF";
    const meta: string[] = [server.scope, server.transport];
    if (server.stashed) meta.push("stashed");
    if (server.globalOnly) meta.push("global-only");
    if (server.readOnly) meta.push("read-only");
    if (server.originLabel) meta.push(server.originLabel);
    if (server.symlink && server.symlink.siblingAdapters.length > 0) {
      meta.push(`linked -> ${server.symlink.siblingAdapters.join(",")}`);
    }
    if (server.hasSecrets) {
      meta.push(`secrets(${server.envKeys.length + server.headerKeys.length} keys)`);
    }
    lines.push(
      `[${state}] ${server.serverName.padEnd(24)} ${agentLabel.padEnd(12)} (${meta.join("; ")})`,
    );
  }

  const reloadableDirty = data.dirtyThreads.filter((t) => t.supported);
  if (reloadableDirty.length > 0) {
    lines.push("");
    lines.push(
      `Pending reload (${reloadableDirty.length} thread${reloadableDirty.length === 1 ? "" : "s"}): run \`bb mcp-control reload <thread-id>\`.`,
    );
  }

  return boundedText(lines.join("\n"));
}

async function runToggleCommand(
  coordinator: McpCoordinator,
  enabled: boolean,
  input: {
    positionals: { server: string };
    options: {
      agent?: string;
      scope?: "user" | "project";
      project?: string;
      machine?: string;
      reload?: boolean;
      forceShared?: boolean;
      json?: boolean;
    };
  },
  ctx: { threadId?: string; projectId?: string; signal?: AbortSignal },
) {
  const agentOpt = input.options.agent ?? "all";
  let adapterIds: "all" | string[] = "all";
  if (agentOpt.toLowerCase() !== "all") {
    const normalized = normalizeAdapterId(agentOpt);
    if (!normalized) {
      throw new PluginCliError(`Unknown agent "${agentOpt}".`, {
        code: "invalid_agent",
        hint: "Use one of: claude-code, codex, acp-grok, pi, acp-opencode, acp-omp, acp-antigravity, cursor, vscode, or all.",
      });
    }
    adapterIds = [normalized];
  }

  const effectiveProjectId =
    input.options.project ??
    (input.options.scope === "user" && !ctx.projectId ? null : ctx.projectId);

  let targetScope = input.options.scope;
  if (!targetScope) {
    const preview = await coordinator.list({
      hostId: input.options.machine ?? null,
      projectId: effectiveProjectId ?? null,
      threadId: ctx.threadId ?? null,
      signal: ctx.signal,
    });
    const matches = preview.servers.filter(
      (s) =>
        s.serverName === input.positionals.server &&
        (adapterIds === "all" || adapterIds.includes(s.adapterId)),
    );
    const hasProject = matches.some((m) => m.scope === "project");
    const hasUser = matches.some((m) => m.scope === "user");
    if (hasProject && !hasUser) targetScope = "project";
    else if (hasUser && !hasProject) targetScope = "user";
    else if (hasProject && hasUser) {
      throw new PluginCliError(
        `Server "${input.positionals.server}" exists in both user and project scope.`,
        {
          code: "ambiguous_scope",
          hint: "Pass `--scope project` or `--scope user`.",
        },
      );
    } else {
      targetScope = preview.projectPath ? "project" : "user";
    }
  }

  const res = await coordinator.toggle({
    hostId: input.options.machine ?? null,
    projectId: effectiveProjectId ?? null,
    threadId: ctx.threadId ?? null,
    serverName: input.positionals.server,
    scope: targetScope,
    adapterIds,
    enabled,
    reloadThreadId: input.options.reload ? (ctx.threadId ?? null) : null,
    allowSharedMutation: input.options.forceShared ? true : undefined,
    signal: ctx.signal,
  });

  if (input.options.json) {
    return { exitCode: 0, stdout: boundedJson(res) };
  }

  const lines: string[] = [];
  let hasError = false;
  for (const item of res.results) {
    const label = getAdapterDefinition(item.adapterId)?.displayName ?? item.adapterId;
    if (item.status === "ok") {
      const siblingNote =
        item.affectedAdapters.length > 1
          ? ` (shared file also affects: ${item.affectedAdapters
              .filter((id) => id !== item.adapterId)
              .join(", ")})`
          : "";
      const globalWarn = item.server?.globalOnly
        ? " [global-only: affects all repos on machine]"
        : "";
      lines.push(
        `${enabled ? "Enabled" : "Disabled"} ${input.positionals.server} for ${label} (${targetScope})${siblingNote}${globalWarn}.`,
      );
    } else {
      hasError = true;
      lines.push(`${label}: ${item.status} — ${item.message ?? "failed"}`);
    }
  }

  if (res.reloadedThreadIds.length > 0) {
    lines.push(
      `Queued reload for ${res.reloadedThreadIds.length} thread(s) on next turn: ${res.reloadedThreadIds.join(", ")}`,
    );
  } else if (res.affectedThreads.length > 0) {
    const reloadable = res.affectedThreads.filter((t) => t.supported);
    const codexOnly = res.affectedThreads.filter((t) => !t.supported);
    if (reloadable.length > 0) {
      lines.push(
        `Marked ${reloadable.length} thread(s) dirty; run \`bb mcp-control reload\` to apply on next turn.`,
      );
    }
    if (codexOnly.length > 0) {
      lines.push(
        `Note: ${codexOnly.length} Codex thread(s) cannot reload mid-thread; start a new thread for Codex to pick up changes.`,
      );
    }
  }

  const anyOk = res.results.some((r) => r.status === "ok");
  return {
    exitCode: anyOk ? 0 : hasError ? 1 : 0,
    stdout: boundedText(lines.join("\n")),
  };
}

export function buildCliRegistration(
  coordinator: McpCoordinator,
): PluginCliRegistration {
  const commonScopeOptions = {
    project: {
      type: "string" as const,
      description: "BB project ID (defaults to current thread project)",
    },
    machine: {
      type: "string" as const,
      aliases: ["host"],
      description: "BB machine/host ID or name",
    },
    json: {
      type: "boolean" as const,
      description: "Emit machine-readable JSON",
    },
  };

  return defineCli({
    name: "mcp-control",
    summary: "Manage MCP servers across coding agents and reload live threads",
    commands: {
      list: cliCommand({
        summary: "Inspect MCP servers across coding agents",
        options: {
          agent: {
            type: "string",
            description: "Filter by agent adapter ID or alias (e.g. claude, codex, pi)",
          },
          scope: {
            type: "enum",
            values: ["user", "project", "all"],
            default: "all",
            description: "Scope filter (user, project, or all)",
          },
          ...commonScopeOptions,
        },
        async run(input, ctx) {
          let agentFilter: string | null = null;
          if (input.options.agent) {
            agentFilter = normalizeAdapterId(input.options.agent);
            if (!agentFilter) {
              throw new PluginCliError(`Unknown agent "${input.options.agent}".`, {
                code: "invalid_agent",
              });
            }
          }

          const projectId =
            input.options.project ??
            (input.options.scope === "user" ? null : (ctx.projectId ?? null));

          const data = await coordinator.list({
            hostId: input.options.machine ?? null,
            projectId,
            threadId: ctx.threadId ?? null,
            signal: ctx.signal,
          });

          if (input.options.json) {
            const filtered = {
              ...data,
              servers: data.servers.filter((s) => {
                if (agentFilter && s.adapterId !== agentFilter) return false;
                if (
                  input.options.scope !== "all" &&
                  s.scope !== input.options.scope
                ) {
                  return false;
                }
                return true;
              }),
            };
            return { exitCode: 0, stdout: boundedJson(filtered) };
          }

          return {
            exitCode: 0,
            stdout: formatServerListText(
              data,
              agentFilter,
              input.options.scope ?? "all",
            ),
          };
        },
      }),

      enable: cliCommand({
        summary: "Enable an MCP server for one or all configured agents",
        positionals: [
          {
            name: "server",
            description: "MCP server name",
            required: true,
          },
        ],
        options: {
          agent: {
            type: "string",
            default: "all",
            description: "Target agent adapter ID, alias, or 'all'",
          },
          scope: {
            type: "enum",
            values: ["user", "project"],
            description: "Target scope (user or project)",
          },
          reload: {
            type: "boolean",
            description: "Queue reload for the invoking thread immediately",
          },
          forceShared: {
            type: "boolean",
            aliases: ["force-shared"],
            description: "Allow direct write to symlinked config shared across agents",
          },
          ...commonScopeOptions,
        },
        async run(input, ctx) {
          return await runToggleCommand(coordinator, true, input, ctx);
        },
      }),

      disable: cliCommand({
        summary: "Disable an MCP server non-destructively for one or all agents",
        positionals: [
          {
            name: "server",
            description: "MCP server name",
            required: true,
          },
        ],
        options: {
          agent: {
            type: "string",
            default: "all",
            description: "Target agent adapter ID, alias, or 'all'",
          },
          scope: {
            type: "enum",
            values: ["user", "project"],
            description: "Target scope (user or project)",
          },
          reload: {
            type: "boolean",
            description: "Queue reload for the invoking thread immediately",
          },
          forceShared: {
            type: "boolean",
            aliases: ["force-shared"],
            description: "Allow direct write to symlinked config shared across agents",
          },
          ...commonScopeOptions,
        },
        async run(input, ctx) {
          return await runToggleCommand(coordinator, false, input, ctx);
        },
      }),

      reload: cliCommand({
        summary: "Queue agent session reload for the next turn of a thread",
        positionals: [
          {
            name: "thread-id",
            description: "Target thread ID (defaults to current BB_THREAD_ID)",
            required: false,
          },
        ],
        options: {
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input, ctx) {
          const threadId = input.positionals["thread-id"] ?? ctx.threadId;
          if (!threadId) {
            throw new PluginCliError("No thread ID supplied.", {
              code: "missing_thread_id",
              hint: "Pass a thread ID (`bb mcp-control reload thr_...`) or run from inside a BB thread.",
            });
          }

          const res = await coordinator.reloadThread(threadId);
          if (input.options.json) {
            return { exitCode: res.supported ? 0 : 1, stdout: boundedJson(res) };
          }
          if (!res.supported) {
            return {
              exitCode: 1,
              stderr:
                res.reason ??
                `Provider "${res.providerId}" does not support session reload.`,
            };
          }
          return {
            exitCode: 0,
            stdout: `Thread ${res.threadId} (${res.providerId}) queued for reload on next turn (epoch ${res.epoch}).`,
          };
        },
      }),

      status: cliCommand({
        summary: "Inspect reload and MCP status for a thread",
        positionals: [
          {
            name: "thread-id",
            description: "Target thread ID (defaults to current BB_THREAD_ID)",
            required: false,
          },
        ],
        options: {
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input, ctx) {
          const threadId = input.positionals["thread-id"] ?? ctx.threadId;
          if (!threadId) {
            const dirty = await coordinator.listDirtyThreads();
            if (input.options.json) {
              return { exitCode: 0, stdout: boundedJson({ dirtyThreads: dirty }) };
            }
            if (dirty.length === 0) {
              return {
                exitCode: 0,
                stdout: "All active threads are clean (no pending MCP reloads).",
              };
            }
            const lines = dirty.map(
              (t) =>
                `${t.threadId} (${t.providerId}) — ${t.dirtyReason ?? "dirty"} [reloadable: ${t.supported ? "yes" : "no"}]`,
            );
            return { exitCode: 0, stdout: boundedText(lines.join("\n")) };
          }

          const map = await coordinator.threadStatus([threadId], ctx.signal);
          const status = map[threadId];
          if (!status) {
            throw new PluginCliError(`Thread "${threadId}" was not found.`, {
              code: "thread_not_found",
            });
          }
          if (input.options.json) {
            return { exitCode: 0, stdout: boundedJson(status) };
          }
          const mcpSummary =
            status.enabledCount !== null && status.totalCount !== null
              ? `${status.enabledCount}/${status.totalCount} enabled`
              : "n/a";
          const lines = [
            `Thread: ${status.threadId} (${status.providerId})`,
            `Reload supported: ${status.supported ? "yes" : "no (start a new thread for Codex)"}`,
            `Reload epoch: ${status.epoch}`,
            `Dirty: ${status.dirty ? `yes (${status.dirtyReason ?? "MCP changed"})` : "no"}`,
            `MCPs: ${mcpSummary}`,
          ];
          return { exitCode: 0, stdout: boundedText(lines.join("\n")) };
        },
      }),

      restore: cliCommand({
        summary: "List or restore a host backup for an agent config file",
        options: {
          agent: {
            type: "string",
            required: true,
            description: "Agent adapter ID or alias",
          },
          scope: {
            type: "enum",
            values: ["user", "project"],
            required: true,
            description: "Config scope (user or project)",
          },
          backup: {
            type: "string",
            description: "Backup filename to restore (defaults to latest unless --list)",
          },
          list: {
            type: "boolean",
            description: "List available backups instead of restoring",
          },
          ...commonScopeOptions,
        },
        async run(input, ctx) {
          const adapterId = normalizeAdapterId(input.options.agent);
          if (!adapterId) {
            throw new PluginCliError(`Unknown agent "${input.options.agent}".`, {
              code: "invalid_agent",
            });
          }

          const projectId =
            input.options.project ??
            (input.options.scope === "project" ? (ctx.projectId ?? null) : null);

          const { backups } = await coordinator.listBackups({
            hostId: input.options.machine ?? null,
            projectId,
            adapterId,
            scope: input.options.scope,
            signal: ctx.signal,
          });

          if (input.options.list) {
            if (input.options.json) {
              return { exitCode: 0, stdout: boundedJson({ backups }) };
            }
            if (backups.length === 0) {
              return {
                exitCode: 0,
                stdout: `No backups recorded for ${adapterId} (${input.options.scope}).`,
              };
            }
            const lines = backups.map(
              (b) =>
                `${b.backupName}  ${new Date(b.createdAt).toISOString()}  ${b.sizeBytes}B  ${b.targetPath}`,
            );
            return { exitCode: 0, stdout: boundedText(lines.join("\n")) };
          }

          const targetBackup = input.options.backup ?? backups[0]?.backupName;
          if (!targetBackup) {
            throw new PluginCliError(
              `No backups available for ${adapterId} (${input.options.scope}).`,
              {
                code: "no_backups",
                hint: "Backups are created automatically whenever MCP Control edits a config file.",
              },
            );
          }

          const res = await coordinator.restore({
            hostId: input.options.machine ?? null,
            projectId,
            adapterId,
            scope: input.options.scope,
            backupName: targetBackup,
            signal: ctx.signal,
          });

          if (input.options.json) {
            return { exitCode: 0, stdout: boundedJson(res) };
          }
          return {
            exitCode: 0,
            stdout: `Restored ${res.restoredPath} from ${res.backupName}.`,
          };
        },
      }),
    },
  });
}

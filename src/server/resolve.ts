import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";

export interface ResolvedHost {
  readonly hostId: string;
  readonly hostName: string;
  readonly status: "connected" | "disconnected";
  readonly type: "ephemeral" | "persistent";
  readonly isPrimary: boolean;
}

export interface ResolvedScopeContext {
  readonly host: ResolvedHost;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly projectPath: string | null;
}

export async function listHostsWithPrimary(bb: BbPluginApi): Promise<ResolvedHost[]> {
  const [hosts, config] = await Promise.all([
    bb.sdk.hosts.list(),
    bb.sdk.system.config().catch(() => ({ primaryHostId: null as string | null })),
  ]);
  const primaryId = config.primaryHostId ?? null;
  return hosts
    .filter((host) => host.lifecycle.phase !== "destroyed")
    .map((host) => ({
      hostId: host.id,
      hostName: host.name,
      status: host.status,
      type: host.type,
      isPrimary: host.id === primaryId,
    }));
}

export async function resolveTargetHost(
  bb: BbPluginApi,
  requestedHostId?: string | null,
  threadId?: string | null,
): Promise<ResolvedHost> {
  const hosts = await listHostsWithPrimary(bb);
  if (hosts.length === 0) {
    throw new experimental_PluginRpcRefusal({
      code: "not_found",
      message: "No BB hosts are enrolled yet.",
    });
  }

  if (requestedHostId) {
    const match = hosts.find(
      (h) => h.hostId === requestedHostId || h.hostName === requestedHostId,
    );
    if (!match) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Machine "${requestedHostId}" was not found.`,
      });
    }
    return match;
  }

  if (threadId) {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.environmentId) {
        const env = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
        });
        const match = hosts.find((h) => h.hostId === env.hostId);
        if (match) return match;
      }
    } catch {
      // Fall through to primary/connected host.
    }
  }

  const primary = hosts.find((h) => h.isPrimary);
  if (primary) return primary;

  const connectedPersistent = hosts.find(
    (h) => h.status === "connected" && h.type === "persistent",
  );
  if (connectedPersistent) return connectedPersistent;

  const connected = hosts.find((h) => h.status === "connected");
  return connected ?? hosts[0]!;
}

/**
 * Resolve a validated `(hostId, projectId, projectPath)` strictly via BB SDK
 * records (`projects`, `environments`, `threads`), never trusting arbitrary
 * filesystem paths supplied from callers.
 */
export async function resolveScopeContext(
  bb: BbPluginApi,
  args: {
    hostId?: string | null;
    projectId?: string | null;
    threadId?: string | null;
  },
): Promise<ResolvedScopeContext> {
  const host = await resolveTargetHost(bb, args.hostId, args.threadId);

  let effectiveProjectId: string | null =
    args.projectId === undefined ? null : args.projectId;
  let threadEnvPath: string | null = null;
  let threadEnvProjectId: string | null = null;
  let threadEnvHostId: string | null = null;

  if (args.threadId) {
    try {
      const thread = await bb.sdk.threads.get({ threadId: args.threadId });
      if (args.projectId === undefined) {
        effectiveProjectId = thread.projectId;
      }
      if (thread.environmentId) {
        const env = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
        });
        threadEnvHostId = env.hostId;
        threadEnvProjectId = env.projectId;
        if (env.status !== "destroyed" && env.path) {
          threadEnvPath = env.path;
        }
      }
    } catch {
      // Ignore missing thread lookup when explicit project/host was passed.
    }
  }

  if (effectiveProjectId === null) {
    return {
      host,
      projectId: null,
      projectName: null,
      projectPath: null,
    };
  }

  let project: Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;
  try {
    project = await bb.sdk.projects.get({ projectId: effectiveProjectId });
  } catch {
    throw new experimental_PluginRpcRefusal({
      code: "not_found",
      message: `Project "${effectiveProjectId}" was not found.`,
    });
  }

  // Prefer the thread's own checkout/worktree path when it matches the host+project.
  if (
    threadEnvPath &&
    threadEnvHostId === host.hostId &&
    threadEnvProjectId === project.id
  ) {
    return {
      host,
      projectId: project.id,
      projectName: project.name,
      projectPath: threadEnvPath,
    };
  }

  const defaultSource =
    project.sources.find((s) => s.hostId === host.hostId && s.isDefault) ??
    project.sources.find((s) => s.hostId === host.hostId);

  if (defaultSource?.path) {
    return {
      host,
      projectId: project.id,
      projectName: project.name,
      projectPath: defaultSource.path,
    };
  }

  // Fallback: check ready environments for this project on this host.
  try {
    const envs = await bb.sdk.environments.list({
      projectId: project.id,
      hostId: host.hostId,
      status: "ready",
      limit: 10,
    });
    const envWithPath = envs.find((e) => e.path !== null && e.path.length > 0);
    if (envWithPath?.path) {
      return {
        host,
        projectId: project.id,
        projectName: project.name,
        projectPath: envWithPath.path,
      };
    }
  } catch {
    // Ignore environment lookup error and return null path.
  }

  return {
    host,
    projectId: project.id,
    projectName: project.name,
    projectPath: null,
  };
}

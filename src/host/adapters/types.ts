import type {
  McpScope,
  McpServerRecord,
  ParseError,
  SetEnabledOutput,
} from "../../../contract.js";
import type { AdapterId } from "../../shared/adapters.js";

export interface CommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type HostCommandRunner = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<CommandRunResult>;

export interface AdapterContext {
  readonly homeDir: string;
  readonly projectPath: string | null;
  readonly dataDir: string;
  readonly signal?: AbortSignal;
  readonly commandRunner?: HostCommandRunner;
  readonly disableCliProbe?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly appDataDir?: string;
}

export interface AdapterListResult {
  readonly installed: boolean;
  readonly userConfigPath: string | null;
  readonly projectConfigPath: string | null;
  readonly parseErrors: ParseError[];
  readonly servers: McpServerRecord[];
}

export interface AdapterSetEnabledInput {
  readonly scope: McpScope;
  readonly serverName: string;
  readonly enabled: boolean;
  readonly expectedFileHash: string | null;
  readonly backupRetention?: number;
  readonly allowSharedMutation?: boolean;
}

export interface AgentMcpAdapter {
  readonly id: AdapterId;
  detect(ctx: AdapterContext): Promise<boolean>;
  list(ctx: AdapterContext): Promise<AdapterListResult>;
  setEnabled(
    ctx: AdapterContext,
    input: AdapterSetEnabledInput,
  ): Promise<SetEnabledOutput>;
  getAllowedTargetPaths(ctx: AdapterContext, scope: McpScope): Promise<string[]>;
}

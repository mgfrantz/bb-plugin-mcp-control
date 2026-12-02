import {
  defineRpcContract,
  type ExperimentalHostSignals,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { SERVER_NAME_REGEX } from "./src/shared/adapters.js";

export const McpScopeSchema = z.enum(["user", "project"]);
export type McpScope = z.infer<typeof McpScopeSchema>;

export const McpTransportSchema = z.enum(["stdio", "http", "sse", "unknown"]);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const DisableMechanismSchema = z.enum([
  "native",
  "override",
  "stash",
  "cli",
  "readonly",
]);
export type DisableMechanism = z.infer<typeof DisableMechanismSchema>;

export const ParseErrorSchema = z
  .object({
    filePath: z.string(),
    message: z.string(),
    line: z.number().int().nullable(),
    column: z.number().int().nullable(),
  })
  .strict();
export type ParseError = z.infer<typeof ParseErrorSchema>;

export const SymlinkInfoSchema = z
  .object({
    isSymlink: z.boolean(),
    linkPath: z.string(),
    targetPath: z.string(),
    realPath: z.string(),
    broken: z.boolean(),
    siblingAdapters: z.array(z.string()),
  })
  .strict();
export type SymlinkInfo = z.infer<typeof SymlinkInfoSchema>;

export const AdapterStatusSchema = z
  .object({
    adapterId: z.string(),
    displayName: z.string(),
    shortName: z.string(),
    providerIds: z.array(z.string()),
    installed: z.boolean(),
    optIn: z.boolean(),
    supportsProjectScope: z.boolean(),
    supportsReload: z.boolean(),
    userConfigPath: z.string().nullable(),
    projectConfigPath: z.string().nullable(),
    parseErrors: z.array(ParseErrorSchema),
  })
  .strict();
export type AdapterStatus = z.infer<typeof AdapterStatusSchema>;

export const McpServerRecordSchema = z
  .object({
    adapterId: z.string(),
    serverName: z.string().min(1).max(256),
    scope: McpScopeSchema,
    enabled: z.boolean(),
    transport: McpTransportSchema,
    commandOrUrl: z.string().nullable(),
    envKeys: z.array(z.string()),
    headerKeys: z.array(z.string()),
    hasSecrets: z.boolean(),
    configPath: z.string(),
    realPath: z.string().nullable(),
    fileHash: z.string().nullable(),
    originLabel: z.string().nullable(),
    disableMechanism: DisableMechanismSchema,
    stashed: z.boolean(),
    globalOnly: z.boolean(),
    readOnly: z.boolean(),
    readOnlyReason: z.string().nullable(),
    symlink: SymlinkInfoSchema.nullable(),
  })
  .strict();
export type McpServerRecord = z.infer<typeof McpServerRecordSchema>;

export const BackupEntrySchema = z
  .object({
    backupName: z.string(),
    adapterId: z.string(),
    scope: McpScopeSchema,
    targetPath: z.string(),
    createdAt: z.number().int(),
    sha256: z.string(),
    sizeBytes: z.number().int(),
  })
  .strict();
export type BackupEntry = z.infer<typeof BackupEntrySchema>;

export const SetEnabledOutputSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("ok"),
      server: McpServerRecordSchema,
      backupPath: z.string().nullable(),
      affectedAdapters: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      outcome: z.literal("conflict"),
      message: z.string(),
      currentFileHash: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      outcome: z.literal("unsupported"),
      message: z.string(),
    })
    .strict(),
  z
    .object({
      outcome: z.literal("error"),
      message: z.string(),
    })
    .strict(),
]);
export type SetEnabledOutput = z.infer<typeof SetEnabledOutputSchema>;

export const hostContract = defineRpcContract({
  scan: {
    experimental_retryable: true,
    input: z
      .object({
        projectPath: z.string().min(1).nullable(),
        enabledAdapters: z.array(z.string()).optional(),
      })
      .strict(),
    output: z
      .object({
        homeDir: z.string(),
        adapters: z.array(AdapterStatusSchema),
        servers: z.array(McpServerRecordSchema),
      })
      .strict(),
  },
  setEnabled: {
    input: z
      .object({
        adapterId: z.string().min(1),
        scope: McpScopeSchema,
        projectPath: z.string().min(1).nullable(),
        serverName: z.string().regex(SERVER_NAME_REGEX),
        enabled: z.boolean(),
        expectedFileHash: z.string().nullable(),
        backupRetention: z.number().int().min(1).max(100).optional(),
        allowSharedMutation: z.boolean().optional(),
      })
      .strict(),
    output: SetEnabledOutputSchema,
  },
  listBackups: {
    experimental_retryable: true,
    input: z
      .object({
        adapterId: z.string().min(1),
        scope: McpScopeSchema,
        projectPath: z.string().min(1).nullable(),
      })
      .strict(),
    output: z
      .object({
        backups: z.array(BackupEntrySchema),
      })
      .strict(),
  },
  restoreBackup: {
    input: z
      .object({
        adapterId: z.string().min(1),
        scope: McpScopeSchema,
        projectPath: z.string().min(1).nullable(),
        backupName: z.string().min(1).max(256),
        backupRetention: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    output: z
      .object({
        restoredPath: z.string(),
        backupName: z.string(),
        newFileHash: z.string().nullable(),
        preRestoreBackupPath: z.string().nullable(),
      })
      .strict(),
  },
  watchProject: {
    experimental_retryable: true,
    input: z
      .object({
        projectPath: z.string().min(1).nullable(),
        includeCursor: z.boolean().optional(),
        includeVscode: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        watching: z.number().int(),
      })
      .strict(),
  },
});

export const hostSignals = {
  changed: {
    payload: z
      .object({
        paths: z.array(z.string()),
        rescanRequired: z.boolean(),
      })
      .strict(),
  },
} satisfies ExperimentalHostSignals;

export type HostContract = typeof hostContract;
export type HostSignals = typeof hostSignals;

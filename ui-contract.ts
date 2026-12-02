import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  AdapterStatusSchema,
  BackupEntrySchema,
  McpScopeSchema,
  McpServerRecordSchema,
} from "./contract.js";
import { SERVER_NAME_REGEX } from "./src/shared/adapters.js";

export const HostSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["connected", "disconnected"]),
    type: z.enum(["ephemeral", "persistent"]),
    isPrimary: z.boolean(),
  })
  .strict();
export type HostSummary = z.infer<typeof HostSummarySchema>;

export const ProjectSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(["personal", "standard"]),
    hostIds: z.array(z.string()),
  })
  .strict();
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const PluginSettingsSummarySchema = z
  .object({
    autoReloadOnToggle: z.boolean(),
    includeCursor: z.boolean(),
    includeVscode: z.boolean(),
    customReloadProviders: z.string(),
    backupRetention: z.number().int(),
  })
  .strict();
export type PluginSettingsSummary = z.infer<typeof PluginSettingsSummarySchema>;

export const ThreadMcpStatusSchema = z
  .object({
    threadId: z.string(),
    providerId: z.string(),
    hostId: z.string().nullable(),
    projectId: z.string(),
    supported: z.boolean(),
    dirty: z.boolean(),
    dirtyReason: z.string().nullable(),
    dirtyAt: z.number().int().nullable(),
    epoch: z.number().int(),
    lastReloadedAt: z.number().int().nullable(),
    adapterId: z.string().nullable(),
    enabledCount: z.number().int().nullable(),
    totalCount: z.number().int().nullable(),
  })
  .strict();
export type ThreadMcpStatus = z.infer<typeof ThreadMcpStatusSchema>;

export const SymlinkGroupSchema = z
  .object({
    realPath: z.string(),
    adapterIds: z.array(z.string()),
    linkPaths: z.array(z.string()),
  })
  .strict();
export type SymlinkGroup = z.infer<typeof SymlinkGroupSchema>;

export const DirtyThreadSummarySchema = z
  .object({
    threadId: z.string(),
    title: z.string(),
    providerId: z.string(),
    hostId: z.string().nullable(),
    projectId: z.string(),
    dirtyReason: z.string().nullable(),
    dirtyAt: z.number().int().nullable(),
    epoch: z.number().int(),
    supported: z.boolean(),
  })
  .strict();
export type DirtyThreadSummary = z.infer<typeof DirtyThreadSummarySchema>;

export const PerAdapterToggleResultSchema = z
  .object({
    adapterId: z.string(),
    status: z.enum(["ok", "conflict", "unsupported", "error"]),
    message: z.string().nullable(),
    server: McpServerRecordSchema.nullable(),
    backupPath: z.string().nullable(),
    affectedAdapters: z.array(z.string()),
    currentFileHash: z.string().nullable(),
  })
  .strict();
export type PerAdapterToggleResult = z.infer<typeof PerAdapterToggleResultSchema>;

export const rpcContract = defineRpcContract({
  "mcpControl.v1.context": {
    input: z.null(),
    output: z
      .object({
        hosts: z.array(HostSummarySchema),
        projects: z.array(ProjectSummarySchema),
        settings: PluginSettingsSummarySchema,
        reloadableProviders: z.array(z.string()),
        dirtyCount: z.number().int(),
      })
      .strict(),
  },
  "mcpControl.v1.list": {
    input: z
      .object({
        hostId: z.string().min(1).nullable(),
        projectId: z.string().min(1).nullable(),
        threadId: z.string().min(1).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        hostId: z.string().nullable(),
        hostName: z.string().nullable(),
        hostOffline: z.boolean(),
        hostError: z.string().nullable(),
        projectId: z.string().nullable(),
        projectName: z.string().nullable(),
        projectPath: z.string().nullable(),
        adapters: z.array(AdapterStatusSchema),
        servers: z.array(McpServerRecordSchema),
        symlinkGroups: z.array(SymlinkGroupSchema),
        dirtyThreads: z.array(DirtyThreadSummarySchema),
      })
      .strict(),
  },
  "mcpControl.v1.toggle": {
    input: z
      .object({
        hostId: z.string().min(1).nullable(),
        projectId: z.string().min(1).nullable(),
        threadId: z.string().min(1).nullable().optional(),
        serverName: z.string().regex(SERVER_NAME_REGEX),
        scope: McpScopeSchema,
        adapterIds: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]),
        enabled: z.boolean(),
        expectedFileHashes: z.record(z.string(), z.string().nullable()).optional(),
        reloadThreadId: z.string().min(1).nullable().optional(),
        allowSharedMutation: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        results: z.array(PerAdapterToggleResultSchema),
        affectedThreads: z.array(DirtyThreadSummarySchema),
        reloadedThreadIds: z.array(z.string()),
      })
      .strict(),
  },
  "mcpControl.v1.reloadThread": {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        providerId: z.string(),
        epoch: z.number().int(),
        supported: z.boolean(),
        reason: z.string().nullable(),
        dirty: z.boolean(),
        dirtyReason: z.string().nullable(),
        lastReloadedAt: z.number().int().nullable(),
      })
      .strict(),
  },
  "mcpControl.v1.threadStatus": {
    input: z
      .object({
        threadIds: z.array(z.string().min(1)).max(200),
      })
      .strict(),
    output: z
      .object({
        statuses: z.record(z.string(), ThreadMcpStatusSchema),
      })
      .strict(),
  },
  "mcpControl.v1.listBackups": {
    input: z
      .object({
        hostId: z.string().min(1).nullable(),
        projectId: z.string().min(1).nullable(),
        adapterId: z.string().min(1),
        scope: McpScopeSchema,
      })
      .strict(),
    output: z
      .object({
        hostId: z.string(),
        backups: z.array(BackupEntrySchema),
      })
      .strict(),
  },
  "mcpControl.v1.restore": {
    input: z
      .object({
        hostId: z.string().min(1).nullable(),
        projectId: z.string().min(1).nullable(),
        adapterId: z.string().min(1),
        scope: McpScopeSchema,
        backupName: z.string().min(1).max(256),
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
});

export type UiRpcContract = typeof rpcContract;

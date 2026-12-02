import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BackupEntry, McpScope } from "../../contract.js";

export interface SymlinkDetails {
  readonly isSymlink: boolean;
  readonly linkPath: string;
  readonly targetPath: string;
  readonly realPath: string;
  readonly broken: boolean;
}

export interface FileReadInfo {
  readonly exists: boolean;
  readonly rawText: string;
  readonly fileHash: string | null;
  readonly realPath: string;
  readonly symlink: SymlinkDetails | null;
}

const VALID_BACKUP_NAME = /^[A-Za-z0-9_.-]{1,256}$/;

const fileLocks = new Map<string, Promise<void>>();

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Serialize async operations targeting the same resolved file path within this
 * host worker process so read-modify-write steps never interleave.
 */
export async function withFileLock<T>(
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const normalizedKey = path.resolve(lockKey);
  const previous = fileLocks.get(normalizedKey) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current);
  fileLocks.set(normalizedKey, chained);

  await previous;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (fileLocks.get(normalizedKey) === chained) {
      fileLocks.delete(normalizedKey);
    }
  }
}

export async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function readFileWithHash(filePath: string): Promise<FileReadInfo> {
  const resolvedInput = path.resolve(filePath);
  let lstatResult: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstatResult = await fs.lstat(resolvedInput);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        exists: false,
        rawText: "",
        fileHash: null,
        realPath: resolvedInput,
        symlink: null,
      };
    }
    throw error;
  }

  if (lstatResult.isSymbolicLink()) {
    const linkTarget = await fs.readlink(resolvedInput);
    const resolvedTarget = path.resolve(path.dirname(resolvedInput), linkTarget);
    try {
      const realPath = await fs.realpath(resolvedInput);
      const buffer = await fs.readFile(realPath);
      return {
        exists: true,
        rawText: buffer.toString("utf8"),
        fileHash: sha256Hex(buffer),
        realPath,
        symlink: {
          isSymlink: true,
          linkPath: resolvedInput,
          targetPath: linkTarget,
          realPath,
          broken: false,
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP") {
        return {
          exists: false,
          rawText: "",
          fileHash: null,
          realPath: resolvedTarget,
          symlink: {
            isSymlink: true,
            linkPath: resolvedInput,
            targetPath: linkTarget,
            realPath: resolvedTarget,
            broken: true,
          },
        };
      }
      throw error;
    }
  }

  const realPath = await fs.realpath(resolvedInput);
  const buffer = await fs.readFile(realPath);
  return {
    exists: true,
    rawText: buffer.toString("utf8"),
    fileHash: sha256Hex(buffer),
    realPath,
    symlink: null,
  };
}

/**
 * Resolve the effective write destination: if `targetPath` is a symlink,
 * resolve to its real target so atomic rename never replaces a symlink with
 * a regular file.
 */
export async function resolveWriteDestination(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    const lst = await fs.lstat(resolved);
    if (lst.isSymbolicLink()) {
      try {
        return await fs.realpath(resolved);
      } catch {
        const linkTarget = await fs.readlink(resolved);
        return path.resolve(path.dirname(resolved), linkTarget);
      }
    }
    return await fs.realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return resolved;
    }
    throw error;
  }
}

export async function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
  options?: { defaultMode?: number },
): Promise<{ realPath: string; fileHash: string }> {
  const destination = await resolveWriteDestination(targetPath);
  const dir = path.dirname(destination);
  await fs.mkdir(dir, { recursive: true });

  let mode = options?.defaultMode ?? 0o644;
  try {
    const existingStat = await fs.stat(destination);
    mode = existingStat.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const tmpPath = path.join(
    dir,
    `.${path.basename(destination)}.mcp-control-tmp-${process.pid}-${randomUUID()}`,
  );

  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tmpPath, "w", mode);
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.chmod(tmpPath, mode);
    await fs.rename(tmpPath, destination);
    return { realPath: destination, fileHash: sha256Hex(buffer) };
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function sanitizeBackupSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "default";
}

function backupDirForAdapter(dataDir: string, adapterId: string): string {
  return path.join(dataDir, "backups", sanitizeBackupSegment(adapterId));
}

interface BackupMetaFile {
  backupName: string;
  adapterId: string;
  scope: McpScope;
  targetPath: string;
  createdAt: number;
  sha256: string;
  sizeBytes: number;
}

export async function createBackup(args: {
  dataDir: string;
  adapterId: string;
  scope: McpScope;
  targetPath: string;
  retention?: number;
}): Promise<string | null> {
  const read = await readFileWithHash(args.targetPath);
  if (!read.exists || read.fileHash === null) {
    return null;
  }

  const backupDir = backupDirForAdapter(args.dataDir, args.adapterId);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  await fs.chmod(backupDir, 0o700).catch(() => {});

  const now = Date.now();
  const baseName = sanitizeBackupSegment(path.basename(args.targetPath));
  const uniqueSuffix = randomUUID().slice(0, 6);
  const backupName = `${now}-${baseName}-${uniqueSuffix}.bak`;
  const backupPath = path.join(backupDir, backupName);
  const metaPath = path.join(backupDir, `${backupName}.meta.json`);

  const bytes = Buffer.from(read.rawText, "utf8");
  const meta: BackupMetaFile = {
    backupName,
    adapterId: args.adapterId,
    scope: args.scope,
    targetPath: read.realPath,
    createdAt: now,
    sha256: read.fileHash,
    sizeBytes: bytes.byteLength,
  };

  await atomicWriteFile(backupPath, bytes, { defaultMode: 0o600 });
  await atomicWriteFile(metaPath, JSON.stringify(meta, null, 2), {
    defaultMode: 0o600,
  });

  const retention = Math.min(100, Math.max(1, args.retention ?? 20));
  await pruneBackups(args.dataDir, args.adapterId, read.realPath, retention);
  return backupPath;
}

async function pruneBackups(
  dataDir: string,
  adapterId: string,
  targetPath: string,
  retention: number,
): Promise<void> {
  const all = await listBackups({ dataDir, adapterId });
  const matching = all.filter((entry) => entry.targetPath === targetPath);
  if (matching.length <= retention) return;

  const backupDir = backupDirForAdapter(dataDir, adapterId);
  for (const stale of matching.slice(retention)) {
    await fs.unlink(path.join(backupDir, stale.backupName)).catch(() => {});
    await fs
      .unlink(path.join(backupDir, `${stale.backupName}.meta.json`))
      .catch(() => {});
  }
}

export async function listBackups(args: {
  dataDir: string;
  adapterId: string;
  scope?: McpScope;
  targetPaths?: readonly string[];
}): Promise<BackupEntry[]> {
  const backupDir = backupDirForAdapter(args.dataDir, args.adapterId);
  let entries: string[];
  try {
    entries = await fs.readdir(backupDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const targetFilter =
    args.targetPaths && args.targetPaths.length > 0
      ? new Set(args.targetPaths.map((item) => path.resolve(item)))
      : null;

  const backups: BackupEntry[] = [];
  for (const name of entries) {
    if (!name.endsWith(".meta.json")) continue;
    try {
      const raw = await fs.readFile(path.join(backupDir, name), "utf8");
      const meta = JSON.parse(raw) as BackupMetaFile;
      if (args.scope && meta.scope !== args.scope) continue;
      if (targetFilter && !targetFilter.has(path.resolve(meta.targetPath))) {
        continue;
      }
      backups.push({
        backupName: meta.backupName,
        adapterId: meta.adapterId,
        scope: meta.scope,
        targetPath: meta.targetPath,
        createdAt: meta.createdAt,
        sha256: meta.sha256,
        sizeBytes: meta.sizeBytes,
      });
    } catch {
      // Ignore corrupt backup sidecars cleanly.
    }
  }

  backups.sort((a, b) => b.createdAt - a.createdAt);
  return backups;
}

export async function restoreFromBackup(args: {
  dataDir: string;
  adapterId: string;
  scope: McpScope;
  backupName: string;
  allowedTargetPaths?: readonly string[];
  retention?: number;
}): Promise<{
  restoredPath: string;
  backupName: string;
  newFileHash: string;
  preRestoreBackupPath: string | null;
}> {
  if (!VALID_BACKUP_NAME.test(args.backupName)) {
    throw new Error(`Invalid backup name "${args.backupName}".`);
  }
  const backupDir = backupDirForAdapter(args.dataDir, args.adapterId);
  const backupPath = path.join(backupDir, args.backupName);
  const metaPath = path.join(backupDir, `${args.backupName}.meta.json`);

  const metaRaw = await fs.readFile(metaPath, "utf8").catch(() => null);
  if (metaRaw === null) {
    throw new Error(`Backup "${args.backupName}" was not found for ${args.adapterId}.`);
  }
  const meta = JSON.parse(metaRaw) as BackupMetaFile;
  if (meta.scope !== args.scope) {
    throw new Error(
      `Backup "${args.backupName}" belongs to ${meta.scope} scope, not ${args.scope}.`,
    );
  }
  if (args.allowedTargetPaths && args.allowedTargetPaths.length > 0) {
    const resolvedTargets = new Set(
      args.allowedTargetPaths.map((p) => path.resolve(p)),
    );
    const resolvedReal = await resolveWriteDestination(meta.targetPath).catch(() =>
      path.resolve(meta.targetPath),
    );
    if (
      !resolvedTargets.has(path.resolve(meta.targetPath)) &&
      !resolvedTargets.has(resolvedReal)
    ) {
      throw new Error(
        `Backup target "${meta.targetPath}" does not match the selected project/scope.`,
      );
    }
  }

  const backupBytes = await fs.readFile(backupPath);
  const actualHash = sha256Hex(backupBytes);
  if (actualHash !== meta.sha256) {
    throw new Error(
      `Backup "${args.backupName}" failed checksum verification and was not restored.`,
    );
  }

  return await withFileLock(meta.targetPath, async () => {
    const preRestoreBackupPath = await createBackup({
      dataDir: args.dataDir,
      adapterId: args.adapterId,
      scope: args.scope,
      targetPath: meta.targetPath,
      retention: args.retention,
    });
    const written = await atomicWriteFile(meta.targetPath, backupBytes);
    return {
      restoredPath: written.realPath,
      backupName: meta.backupName,
      newFileHash: written.fileHash,
      preRestoreBackupPath,
    };
  });
}

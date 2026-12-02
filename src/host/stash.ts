import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { McpScope } from "../../contract.js";
import { atomicWriteFile, withFileLock } from "./fs-utils.js";

export interface StashEntry {
  readonly adapterId: string;
  readonly scope: McpScope;
  readonly projectPath: string | null;
  readonly serverName: string;
  readonly sourcePath: string;
  readonly containerKey: string;
  readonly rawConfig: unknown;
  readonly stashedAt: number;
}

interface StashDocument {
  version: 1;
  entries: Record<string, StashEntry>;
}

function stashPath(dataDir: string): string {
  return path.join(dataDir, "stash.json");
}

function makeStashKey(args: {
  adapterId: string;
  scope: McpScope;
  projectPath: string | null;
  serverName: string;
}): string {
  return `${args.adapterId}::${args.scope}::${args.projectPath ?? "__global__"}::${args.serverName}`;
}

async function readStashDoc(filePath: string): Promise<StashDocument> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    if (raw.trim().length === 0) return { version: 1, entries: {} };
    const parsed = JSON.parse(raw) as Partial<StashDocument>;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.entries &&
      typeof parsed.entries === "object"
    ) {
      return { version: 1, entries: { ...parsed.entries } };
    }
    return { version: 1, entries: {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, entries: {} };
    }
    throw error;
  }
}

async function writeStashDoc(filePath: string, doc: StashDocument): Promise<void> {
  await atomicWriteFile(filePath, JSON.stringify(doc, null, 2) + "\n", {
    defaultMode: 0o600,
  });
  await fs.chmod(filePath, 0o600).catch(() => {});
}

export async function listStashedEntries(
  dataDir: string,
  filter: {
    adapterId: string;
    scope: McpScope;
    projectPath: string | null;
  },
): Promise<StashEntry[]> {
  const filePath = stashPath(dataDir);
  const doc = await readStashDoc(filePath);
  return Object.values(doc.entries)
    .filter(
      (entry) =>
        entry.adapterId === filter.adapterId &&
        entry.scope === filter.scope &&
        entry.projectPath === filter.projectPath,
    )
    .sort((a, b) => a.serverName.localeCompare(b.serverName));
}

export async function getStashedEntry(
  dataDir: string,
  lookup: {
    adapterId: string;
    scope: McpScope;
    projectPath: string | null;
    serverName: string;
  },
): Promise<StashEntry | null> {
  const filePath = stashPath(dataDir);
  const doc = await readStashDoc(filePath);
  return doc.entries[makeStashKey(lookup)] ?? null;
}

export async function putStashedEntry(
  dataDir: string,
  entry: StashEntry,
): Promise<void> {
  const filePath = stashPath(dataDir);
  await withFileLock(filePath, async () => {
    const doc = await readStashDoc(filePath);
    doc.entries[makeStashKey(entry)] = entry;
    await writeStashDoc(filePath, doc);
  });
}

export async function deleteStashedEntry(
  dataDir: string,
  lookup: {
    adapterId: string;
    scope: McpScope;
    projectPath: string | null;
    serverName: string;
  },
): Promise<boolean> {
  const filePath = stashPath(dataDir);
  return await withFileLock(filePath, async () => {
    const doc = await readStashDoc(filePath);
    const key = makeStashKey(lookup);
    if (!(key in doc.entries)) return false;
    delete doc.entries[key];
    await writeStashDoc(filePath, doc);
    return true;
  });
}

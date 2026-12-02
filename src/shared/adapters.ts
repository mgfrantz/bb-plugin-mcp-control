export const ADAPTER_IDS = [
  "codex",
  "claude-code",
  "acp-grok",
  "pi",
  "acp-opencode",
  "acp-omp",
  "acp-antigravity",
  "cursor",
  "vscode",
] as const;

export type AdapterId = (typeof ADAPTER_IDS)[number];

export interface AdapterDefinition {
  readonly id: AdapterId;
  readonly displayName: string;
  readonly shortName: string;
  readonly providerIds: readonly string[];
  readonly supportsProjectScope: boolean;
  readonly supportsReload: boolean;
  readonly optIn: boolean;
}

export const ADAPTER_DEFINITIONS: readonly AdapterDefinition[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    shortName: "Claude",
    providerIds: ["claude-code"],
    supportsProjectScope: true,
    supportsReload: true,
    optIn: false,
  },
  {
    id: "codex",
    displayName: "Codex",
    shortName: "Codex",
    providerIds: ["codex"],
    supportsProjectScope: true,
    supportsReload: false,
    optIn: false,
  },
  {
    id: "acp-grok",
    displayName: "Grok Build",
    shortName: "Grok",
    providerIds: ["acp-grok"],
    supportsProjectScope: true,
    supportsReload: true,
    optIn: false,
  },
  {
    id: "pi",
    displayName: "Pi",
    shortName: "Pi",
    providerIds: ["pi"],
    supportsProjectScope: true,
    supportsReload: true,
    optIn: false,
  },
  {
    id: "acp-opencode",
    displayName: "OpenCode",
    shortName: "OpenCode",
    providerIds: ["acp-opencode"],
    supportsProjectScope: true,
    supportsReload: true,
    optIn: false,
  },
  {
    id: "acp-omp",
    displayName: "OMP",
    shortName: "OMP",
    providerIds: ["acp-omp"],
    supportsProjectScope: true,
    supportsReload: true,
    optIn: false,
  },
  {
    id: "acp-antigravity",
    displayName: "Antigravity",
    shortName: "Antigravity",
    providerIds: ["acp-antigravity", "antigravity-cli"],
    supportsProjectScope: false,
    supportsReload: true,
    optIn: false,
  },
  {
    id: "cursor",
    displayName: "Cursor",
    shortName: "Cursor",
    providerIds: ["acp-cursor", "cursor"],
    supportsProjectScope: true,
    supportsReload: true,
    optIn: true,
  },
  {
    id: "vscode",
    displayName: "VS Code",
    shortName: "VS Code",
    providerIds: [],
    supportsProjectScope: true,
    supportsReload: false,
    optIn: true,
  },
];

export const BUILTIN_RELOADABLE_PROVIDERS: readonly string[] = [
  "claude-code",
  "pi",
  "acp-opencode",
  "acp-omp",
  "acp-grok",
  "acp-antigravity",
  "antigravity-cli",
  "acp-cursor",
];

export const SERVER_NAME_REGEX = /^[A-Za-z0-9_.-]{1,128}$/;
export const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const ADAPTER_ALIASES: Record<string, AdapterId> = {
  codex: "codex",
  claude: "claude-code",
  "claude-code": "claude-code",
  claudecode: "claude-code",
  grok: "acp-grok",
  "acp-grok": "acp-grok",
  pi: "pi",
  opencode: "acp-opencode",
  "acp-opencode": "acp-opencode",
  omp: "acp-omp",
  "acp-omp": "acp-omp",
  agy: "acp-antigravity",
  antigravity: "acp-antigravity",
  "acp-antigravity": "acp-antigravity",
  "antigravity-cli": "acp-antigravity",
  cursor: "cursor",
  "acp-cursor": "cursor",
  vscode: "vscode",
  "vs-code": "vscode",
  copilot: "vscode",
  "vscode-copilot": "vscode",
};

export function normalizeAdapterId(raw: string): AdapterId | null {
  const key = raw.trim().toLowerCase();
  return ADAPTER_ALIASES[key] ?? null;
}

export function getAdapterDefinition(adapterId: string): AdapterDefinition | undefined {
  return ADAPTER_DEFINITIONS.find((entry) => entry.id === adapterId);
}

export function findAdapterForProvider(providerId: string): AdapterDefinition | undefined {
  const normalized = providerId.trim().toLowerCase();
  return ADAPTER_DEFINITIONS.find((entry) =>
    entry.providerIds.includes(normalized),
  );
}

export interface ParsedCustomReloadProviders {
  readonly valid: string[];
  readonly invalid: string[];
  readonly codexIgnored: boolean;
}

export function parseCustomReloadProviders(raw: string): ParsedCustomReloadProviders {
  const tokens = raw
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  let codexIgnored = false;

  for (const token of tokens) {
    if (token === "codex") {
      codexIgnored = true;
      continue;
    }
    if (!PROVIDER_ID_REGEX.test(token)) {
      invalid.push(token);
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      valid.push(token);
    }
  }
  return { valid, invalid, codexIgnored };
}

export function getEffectiveReloadableProviders(
  customReloadProviders: readonly string[],
): string[] {
  const set = new Set<string>(BUILTIN_RELOADABLE_PROVIDERS);
  for (const id of customReloadProviders) {
    if (id !== "codex" && PROVIDER_ID_REGEX.test(id)) {
      set.add(id);
    }
  }
  return Array.from(set);
}

export function isProviderReloadSupported(
  providerId: string,
  customReloadProviders: readonly string[] = [],
): boolean {
  if (providerId === "codex") return false;
  return (
    BUILTIN_RELOADABLE_PROVIDERS.includes(providerId) ||
    customReloadProviders.includes(providerId)
  );
}

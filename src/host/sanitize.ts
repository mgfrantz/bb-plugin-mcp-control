import type { McpTransport } from "../../contract.js";

export interface SanitizedServerMetadata {
  readonly transport: McpTransport;
  readonly commandOrUrl: string | null;
  readonly envKeys: string[];
  readonly headerKeys: string[];
  readonly hasSecrets: boolean;
}

const SECRET_FIELD_NAMES = [
  "bearer_token_env_var",
  "bearerTokenEnvVar",
  "bearerToken",
  "token",
  "apiKey",
  "api_key",
  "secret",
  "password",
  "auth",
  "oauth",
] as const;

const SECRET_ARG_PATTERN =
  /(?:token|secret|password|api[-_]?key|bearer|authorization|auth[-_]?header)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectSortedKeys(value: unknown): string[] {
  if (!isPlainRecord(value)) return [];
  return Object.keys(value)
    .filter((key) => key.length > 0)
    .sort();
}

function sanitizeUrl(rawUrl: string): { safeUrl: string | null; hadSecretParts: boolean } {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return { safeUrl: null, hadSecretParts: false };
  try {
    const parsed = new URL(trimmed);
    const hadSecretParts =
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0;
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return {
      safeUrl: `${parsed.origin}${path}`,
      hadSecretParts,
    };
  } catch {
    return { safeUrl: null, hadSecretParts: true };
  }
}

function resolveTransport(entry: Record<string, unknown>): McpTransport {
  const rawType =
    typeof entry.type === "string"
      ? entry.type.toLowerCase()
      : typeof entry.transport === "string"
        ? entry.transport.toLowerCase()
        : null;

  if (rawType === "stdio") return "stdio";
  if (rawType === "sse") return "sse";
  if (rawType === "http" || rawType === "streamable-http" || rawType === "streamablehttp") {
    return "http";
  }

  if (typeof entry.command === "string" && entry.command.trim().length > 0) {
    return "stdio";
  }

  const candidateUrl =
    typeof entry.url === "string"
      ? entry.url
      : typeof entry.serverUrl === "string"
        ? entry.serverUrl
        : typeof entry.httpUrl === "string"
          ? entry.httpUrl
          : null;

  if (candidateUrl !== null && candidateUrl.trim().length > 0) {
    if (candidateUrl.toLowerCase().includes("/sse")) return "sse";
    return "http";
  }

  return "unknown";
}

/**
 * Extract display metadata from a raw MCP server entry while stripping every
 * secret value (env values, HTTP headers, bearer tokens, CLI args, URL
 * query strings, and credentials).
 */
export function extractServerMetadata(rawEntry: unknown): SanitizedServerMetadata {
  if (!isPlainRecord(rawEntry)) {
    return {
      transport: "unknown",
      commandOrUrl: null,
      envKeys: [],
      headerKeys: [],
      hasSecrets: false,
    };
  }

  const transport = resolveTransport(rawEntry);

  const envKeySet = new Set<string>(collectSortedKeys(rawEntry.env));
  if (Array.isArray(rawEntry.env_vars)) {
    for (const item of rawEntry.env_vars) {
      if (typeof item === "string" && item.trim().length > 0) {
        envKeySet.add(item.trim());
      }
    }
  }
  const envKeys = Array.from(envKeySet).sort();

  const headerKeySet = new Set<string>([
    ...collectSortedKeys(rawEntry.headers),
    ...collectSortedKeys(rawEntry.http_headers),
    ...collectSortedKeys(rawEntry.httpHeaders),
    ...collectSortedKeys(rawEntry.env_http_headers),
  ]);
  const headerKeys = Array.from(headerKeySet).sort();

  let commandOrUrl: string | null = null;
  let urlHadSecretParts = false;

  if (transport === "stdio") {
    if (typeof rawEntry.command === "string" && rawEntry.command.trim().length > 0) {
      const cmd = rawEntry.command.trim();
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cmd)) {
        const sanitized = sanitizeUrl(cmd);
        commandOrUrl = sanitized.safeUrl;
        urlHadSecretParts = sanitized.hadSecretParts;
      } else {
        commandOrUrl = cmd;
      }
    }
  } else {
    const rawUrl =
      typeof rawEntry.url === "string"
        ? rawEntry.url
        : typeof rawEntry.serverUrl === "string"
          ? rawEntry.serverUrl
          : typeof rawEntry.httpUrl === "string"
            ? rawEntry.httpUrl
            : null;
    if (rawUrl !== null) {
      const sanitized = sanitizeUrl(rawUrl);
      commandOrUrl = sanitized.safeUrl;
      urlHadSecretParts = sanitized.hadSecretParts;
    } else if (typeof rawEntry.command === "string" && rawEntry.command.trim().length > 0) {
      commandOrUrl = rawEntry.command.trim();
    }
  }

  let hasExplicitSecretField = false;
  for (const field of SECRET_FIELD_NAMES) {
    const val = rawEntry[field];
    if (val !== undefined && val !== null && val !== false && val !== "") {
      hasExplicitSecretField = true;
      break;
    }
  }

  let hasSecretArg = false;
  if (Array.isArray(rawEntry.args)) {
    for (const arg of rawEntry.args) {
      if (typeof arg === "string" && SECRET_ARG_PATTERN.test(arg)) {
        hasSecretArg = true;
        break;
      }
    }
  }

  return {
    transport,
    commandOrUrl,
    envKeys,
    headerKeys,
    hasSecrets:
      envKeys.length > 0 ||
      headerKeys.length > 0 ||
      urlHadSecretParts ||
      hasExplicitSecretField ||
      hasSecretArg,
  };
}

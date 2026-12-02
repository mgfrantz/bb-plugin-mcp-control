import { parse as parseToml, TomlError } from "smol-toml";
import type { ParseError } from "../../contract.js";

export type TomlParseResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: ParseError };

export function parseTomlFile(
  rawText: string,
  filePath: string,
): TomlParseResult {
  if (rawText.trim().length === 0) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = parseToml(rawText);
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (error) {
    if (error instanceof TomlError) {
      return {
        ok: false,
        error: {
          filePath,
          message: error.message,
          line: error.line ?? null,
          column: error.column ?? null,
        },
      };
    }
    return {
      ok: false,
      error: {
        filePath,
        message: error instanceof Error ? error.message : String(error),
        line: null,
        column: null,
      },
    };
  }
}

function splitHeaderSegments(headerInner: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = headerInner.length;

  const skipWs = () => {
    while (i < len && (headerInner[i] === " " || headerInner[i] === "\t")) i++;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = headerInner[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = "";
      let closed = false;
      while (i < len) {
        const cur = headerInner[i]!;
        if (quote === '"' && cur === "\\") {
          const next = headerInner[i + 1];
          if (next === undefined) break;
          if (next === "n") buf += "\n";
          else if (next === "t") buf += "\t";
          else if (next === "r") buf += "\r";
          else buf += next;
          i += 2;
          continue;
        }
        if (cur === quote) {
          closed = true;
          i++;
          break;
        }
        buf += cur;
        i++;
      }
      if (!closed) return null;
      segments.push(buf);
    } else {
      let buf = "";
      while (
        i < len &&
        headerInner[i] !== "." &&
        headerInner[i] !== " " &&
        headerInner[i] !== "\t"
      ) {
        buf += headerInner[i]!;
        i++;
      }
      if (buf.length === 0) return null;
      segments.push(buf);
    }

    skipWs();
    if (i < len) {
      if (headerInner[i] === ".") {
        i++;
      } else {
        return null;
      }
    }
  }
  return segments;
}

function parseTableHeaderLine(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") || trimmed.startsWith("[[")) return null;

  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let closeIdx = -1;

  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "]") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;

  const rest = trimmed.slice(closeIdx + 1).trim();
  if (rest.length > 0 && !rest.startsWith("#")) return null;

  return splitHeaderSegments(trimmed.slice(1, closeIdx));
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function splitCommentSuffix(line: string): { code: string; comment: string } {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") {
      const code = line.slice(0, i);
      const trailingSpaceMatch = /([ \t]*)$/.exec(code);
      const space = trailingSpaceMatch ? trailingSpaceMatch[1]! : "";
      return {
        code: code.slice(0, code.length - space.length),
        comment: `${space}${line.slice(i)}`,
      };
    }
  }
  return { code: line, comment: "" };
}

function parseAssignmentKey(
  line: string,
): { segments: string[]; eqIndex: number } | null {
  const trimmed = line.trimStart();
  if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("[")) {
    return null;
  }
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let eqIndex = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") return null;
    else if (ch === "=") {
      eqIndex = i;
      break;
    }
  }
  if (eqIndex === -1) return null;
  const segments = splitHeaderSegments(line.slice(0, eqIndex));
  if (!segments || segments.length === 0) return null;
  return { segments, eqIndex };
}

function patchInlineTableText(
  inlineText: string,
  enabled: boolean,
): string | null {
  const openIdx = inlineText.indexOf("{");
  const closeIdx = inlineText.lastIndexOf("}");
  if (openIdx === -1 || closeIdx <= openIdx) return null;
  const inner = inlineText.slice(openIdx + 1, closeIdx);
  const enabledRegex = /(^|,\s*)enabled\s*=\s*(?:true|false)/;
  if (enabledRegex.test(inner)) {
    const nextInner = inner.replace(enabledRegex, `$1enabled = ${enabled}`);
    return `${inlineText.slice(0, openIdx + 1)}${nextInner}${inlineText.slice(closeIdx)}`;
  }
  const trimmedInner = inner.trim();
  const separator = trimmedInner.length === 0 ? " " : ", ";
  const spaceAfter = trimmedInner.length === 0 ? " " : "";
  const updatedInner =
    trimmedInner.length === 0
      ? ` enabled = ${enabled} `
      : `${inner.trimEnd()}${separator}enabled = ${enabled}${spaceAfter}`;
  return `${inlineText.slice(0, openIdx + 1)}${updatedInner}${inlineText.slice(closeIdx)}`;
}

function segmentsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

function findHeaderBlocks(lines: readonly string[]): Array<{
  segments: string[];
  lineIndex: number;
  endIndex: number;
}> {
  const headers: Array<{ segments: string[]; lineIndex: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const segs = parseTableHeaderLine(lines[i]!);
    if (segs) {
      headers.push({ segments: segs, lineIndex: i });
    }
  }
  return headers.map((header, idx) => ({
    segments: header.segments,
    lineIndex: header.lineIndex,
    endIndex: idx + 1 < headers.length ? headers[idx + 1]!.lineIndex : lines.length,
  }));
}

function assertValidToml(text: string, filePath: string): string {
  const check = parseTomlFile(text, filePath);
  if (!check.ok) {
    throw new Error(
      `Refusing to write invalid TOML to ${filePath}: ${check.error.message}`,
    );
  }
  return text;
}

/**
 * Surgically toggle `enabled = true|false` inside `[<tablePrefix>.<serverName>]`
 * (or inline table under `[<tablePrefix>]`, or implicit subtable) while
 * preserving comments, key order, and formatting.
 */
export function patchTomlTableEnabled(
  rawText: string,
  tablePrefix: string,
  serverName: string,
  enabled: boolean,
  filePath = "config.toml",
): string {
  const parsed = parseTomlFile(rawText, filePath);
  if (!parsed.ok) {
    throw new Error(`Cannot patch invalid TOML ${filePath}: ${parsed.error.message}`);
  }

  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
  const targetSegments = [tablePrefix, serverName];
  const parentSegments = [tablePrefix];
  const blocks = findHeaderBlocks(lines);

  // Case 1: Explicit `[<tablePrefix>.<serverName>]` section exists.
  const exactBlock = blocks.find((b) => segmentsEqual(b.segments, targetSegments));
  if (exactBlock) {
    let lastContentLine = exactBlock.lineIndex;
    for (let i = exactBlock.lineIndex + 1; i < exactBlock.endIndex; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed.length > 0 && !trimmed.startsWith("#")) {
        lastContentLine = i;
      }
      const assigned = parseAssignmentKey(line);
      if (assigned && segmentsEqual(assigned.segments, ["enabled"])) {
        const { code, comment } = splitCommentSuffix(line);
        const prefix = code.slice(0, assigned.eqIndex + 1);
        const leadingSpaceAfterEq = /^([ \t]*)/.exec(
          code.slice(assigned.eqIndex + 1),
        )?.[1] ?? " ";
        const space = leadingSpaceAfterEq.length > 0 ? leadingSpaceAfterEq : " ";
        lines[i] = `${prefix}${space}${enabled}${comment}`;
        return assertValidToml(lines.join(eol), filePath);
      }
    }

    // Insert `enabled = ...` cleanly after the last assignment in the table.
    lines.splice(lastContentLine + 1, 0, `enabled = ${enabled}`);
    return assertValidToml(lines.join(eol), filePath);
  }

  // Case 2: Inline table inside `[<tablePrefix>]`, e.g. `server = { command = ... }`.
  const parentBlock = blocks.find((b) => segmentsEqual(b.segments, parentSegments));
  if (parentBlock) {
    for (let i = parentBlock.lineIndex + 1; i < parentBlock.endIndex; i++) {
      const line = lines[i]!;
      const assigned = parseAssignmentKey(line);
      if (assigned && segmentsEqual(assigned.segments, [serverName])) {
        const { code, comment } = splitCommentSuffix(line);
        const rhs = code.slice(assigned.eqIndex + 1);
        const patchedRhs = patchInlineTableText(rhs, enabled);
        if (patchedRhs !== null) {
          lines[i] = `${code.slice(0, assigned.eqIndex + 1)}${patchedRhs}${comment}`;
          return assertValidToml(lines.join(eol), filePath);
        }
      }
      if (assigned && segmentsEqual(assigned.segments, [serverName, "enabled"])) {
        const { code, comment } = splitCommentSuffix(line);
        lines[i] = `${code.slice(0, assigned.eqIndex + 1)} ${enabled}${comment}`;
        return assertValidToml(lines.join(eol), filePath);
      }
    }
  }

  // Case 3: Implicit parent table because a child table like `[mcp_servers.foo.env]` exists.
  const childBlock = blocks.find(
    (b) =>
      b.segments.length > 2 &&
      b.segments[0] === tablePrefix &&
      b.segments[1] === serverName,
  );
  if (childBlock) {
    const headerText = `[${tablePrefix}.${formatTomlKey(serverName)}]`;
    lines.splice(childBlock.lineIndex, 0, headerText, `enabled = ${enabled}`, "");
    return assertValidToml(lines.join(eol), filePath);
  }

  // Case 4: Top-level dotted assignment `mcp_servers.<name>.enabled = ...`
  for (let i = 0; i < (blocks[0]?.lineIndex ?? lines.length); i++) {
    const line = lines[i]!;
    const assigned = parseAssignmentKey(line);
    if (
      assigned &&
      segmentsEqual(assigned.segments, [tablePrefix, serverName, "enabled"])
    ) {
      const { code, comment } = splitCommentSuffix(line);
      lines[i] = `${code.slice(0, assigned.eqIndex + 1)} ${enabled}${comment}`;
      return assertValidToml(lines.join(eol), filePath);
    }
  }

  // Case 5: Entry does not exist in TOML yet; append a new table section.
  const trailingNewline = lines.length > 0 && lines[lines.length - 1] !== "";
  const additions = [
    ...(trailingNewline ? [""] : []),
    `[${tablePrefix}.${formatTomlKey(serverName)}]`,
    `enabled = ${enabled}`,
    "",
  ];
  const nextText = [...lines, ...additions].join(eol);
  return assertValidToml(nextText, filePath);
}

/**
 * Surgically update or insert a top-level string array (such as Grok's
 * `disabled_mcp_servers = [...]`) before the first `[table]` header while
 * preserving comments and surrounding TOML sections.
 */
export function patchTomlTopLevelStringArray(
  rawText: string,
  keyName: string,
  serverName: string,
  shouldInclude: boolean,
  filePath = "config.toml",
): string {
  const parsed = parseTomlFile(rawText, filePath);
  if (!parsed.ok) {
    throw new Error(`Cannot patch invalid TOML ${filePath}: ${parsed.error.message}`);
  }

  const existingRaw = parsed.value[keyName];
  const currentItems: string[] = Array.isArray(existingRaw)
    ? existingRaw.filter((entry): entry is string => typeof entry === "string")
    : [];

  const nextItems = shouldInclude
    ? currentItems.includes(serverName)
      ? currentItems
      : [...currentItems, serverName]
    : currentItems.filter((entry) => entry !== serverName);

  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
  const blocks = findHeaderBlocks(lines);
  const topEnd = blocks.length > 0 ? blocks[0]!.lineIndex : lines.length;

  const formattedArray = `[${nextItems.map(formatTomlString).join(", ")}]`;

  for (let i = 0; i < topEnd; i++) {
    const line = lines[i]!;
    const assigned = parseAssignmentKey(line);
    if (!assigned || !segmentsEqual(assigned.segments, [keyName])) continue;

    // Find the closing `]` of this array literal (may span multiple lines).
    let endLine = i;
    let depth = 0;
    let foundOpen = false;
    let foundClose = false;
    for (let j = i; j < topEnd && !foundClose; j++) {
      const scanLine = lines[j]!;
      let inSingle = false;
      let inDouble = false;
      let escaped = false;
      for (let k = j === i ? assigned.eqIndex + 1 : 0; k < scanLine.length; k++) {
        const ch = scanLine[k]!;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (inDouble) {
          if (ch === "\\") escaped = true;
          else if (ch === '"') inDouble = false;
          continue;
        }
        if (inSingle) {
          if (ch === "'") inSingle = false;
          continue;
        }
        if (ch === '"') inDouble = true;
        else if (ch === "'") inSingle = true;
        else if (ch === "#") break;
        else if (ch === "[") {
          foundOpen = true;
          depth += 1;
        } else if (ch === "]" && foundOpen) {
          depth -= 1;
          if (depth === 0) {
            endLine = j;
            foundClose = true;
            break;
          }
        }
      }
    }

    const { comment } = splitCommentSuffix(lines[endLine]!);
    const replacement = `${formatTomlKey(keyName)} = ${formattedArray}${comment}`;
    lines.splice(i, endLine - i + 1, replacement);
    return assertValidToml(lines.join(eol), filePath);
  }

  // Key not yet present; only insert if we are adding an item.
  if (!shouldInclude) {
    return rawText;
  }

  let insertAt = topEnd;
  while (insertAt > 0 && lines[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }
  const assignmentLine = `${formatTomlKey(keyName)} = ${formattedArray}`;
  lines.splice(insertAt, 0, assignmentLine);
  if (insertAt + 1 < lines.length && lines[insertAt + 1]!.trim().startsWith("[")) {
    lines.splice(insertAt + 1, 0, "");
  }
  const finalLines =
    lines.length > 0 && lines[lines.length - 1] !== "" ? [...lines, ""] : lines;
  return assertValidToml(finalLines.join(eol), filePath);
}

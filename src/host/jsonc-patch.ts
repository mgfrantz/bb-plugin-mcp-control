import {
  applyEdits,
  modify,
  parse,
  printParseErrorCode,
  type FormattingOptions,
  type JSONPath,
  type ParseError as JsoncLibParseError,
} from "jsonc-parser/lib/esm/main.js";
import type { ParseError } from "../../contract.js";

export type JsoncParseResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: ParseError };

function offsetToLineCol(
  text: string,
  offset: number,
): { line: number; column: number } {
  const bounded = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < bounded; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: bounded - lastNewline };
}

export function parseJsoncFile(
  rawText: string,
  filePath: string,
): JsoncParseResult {
  if (rawText.trim().length === 0) {
    return { ok: true, value: {} };
  }

  const errors: JsoncLibParseError[] = [];
  const parsed: unknown = parse(rawText, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });

  if (errors.length > 0) {
    const first = errors[0]!;
    const { line, column } = offsetToLineCol(rawText, first.offset);
    return {
      ok: false,
      error: {
        filePath,
        message: `JSON parse error (${printParseErrorCode(first.error)})`,
        line,
        column,
      },
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: {
        filePath,
        message: "Expected a JSON object at the root of the config file.",
        line: 1,
        column: 1,
      },
    };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

function detectFormatting(rawText: string): FormattingOptions {
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawText.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("\t")) {
      return { insertSpaces: false, tabSize: 2, eol };
    }
    const match = /^( +)\S/.exec(line);
    if (match) {
      const len = match[1]!.length;
      return {
        insertSpaces: true,
        tabSize: len >= 4 ? 4 : 2,
        eol,
      };
    }
  }
  return { insertSpaces: true, tabSize: 2, eol };
}

/**
 * Surgically update or remove a JSON/JSONC property while preserving comments,
 * trailing commas, and surrounding formatting. Pass `undefined` to delete.
 */
export function patchJsonc(
  rawText: string,
  jsonPath: JSONPath,
  value: unknown,
  filePath = "config.json",
): string {
  const base = rawText.trim().length === 0 ? "{}\n" : rawText;
  const formattingOptions = detectFormatting(base);
  const edits = modify(base, jsonPath, value, { formattingOptions });
  const updated = applyEdits(base, edits);
  const finalText =
    updated.endsWith("\n") || updated.length === 0
      ? updated
      : `${updated}${formattingOptions.eol ?? "\n"}`;

  const verified = parseJsoncFile(finalText, filePath);
  if (!verified.ok) {
    throw new Error(
      `Refusing to write invalid JSON after patching ${filePath}: ${verified.error.message}`,
    );
  }
  return finalText;
}

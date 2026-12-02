import { describe, expect, it } from "vitest";
import { parseJsoncFile, patchJsonc } from "../src/host/jsonc-patch.js";

describe("jsonc-patch", () => {
  it("preserves comments and indentation on update and delete", () => {
    const input = [
      "{",
      "  // User Cursor MCP configuration",
      '  "mcpServers": {',
      "    /* Keep block comment */",
      '    "annotation": {',
      '      "command": "npx",',
      '      "args": ["-y", "ann"]',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");

    const updated = patchJsonc(
      input,
      ["mcpServers", "annotation", "disabled"],
      true,
      "mcp.json",
    );
    expect(updated).toContain("// User Cursor MCP configuration");
    expect(updated).toContain("/* Keep block comment */");
    expect(updated).toContain('"disabled": true');

    const deleted = patchJsonc(
      updated,
      ["mcpServers", "annotation"],
      undefined,
      "mcp.json",
    );
    expect(deleted).toContain("// User Cursor MCP configuration");
    const parsed = parseJsoncFile(deleted, "mcp.json");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect((parsed.value.mcpServers as Record<string, unknown>).annotation).toBeUndefined();
    }
  });

  it("treats 0-byte or whitespace files as empty objects and reports line/column on invalid JSONC", () => {
    expect(parseJsoncFile("", "zero.json")).toEqual({ ok: true, value: {} });
    expect(parseJsoncFile("   \n\t", "ws.json")).toEqual({ ok: true, value: {} });

    const broken = '{\n  "mcpServers": {\n    "bad": [1, 2\n  }\n}';
    const res = parseJsoncFile(broken, "broken.json");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.filePath).toBe("broken.json");
      expect(res.error.line).toBeGreaterThanOrEqual(3);
      expect(res.error.column).toBeGreaterThanOrEqual(1);
    }
  });
});

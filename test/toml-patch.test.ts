import { describe, expect, it } from "vitest";
import {
  parseTomlFile,
  patchTomlTableEnabled,
  patchTomlTopLevelStringArray,
} from "../src/host/toml-patch.js";

describe("toml-patch", () => {
  it("preserves comments, blank lines, and unrelated tables when toggling enabled", () => {
    const input = [
      "# Global Codex settings",
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.ramp]",
      "# Keep this comment intact",
      'command = "npx"',
      'args = ["-y", "ramp-mcp"] # trailing comment',
      "",
      "[mcp_servers.other]",
      'url = "https://example.com/mcp"',
      "enabled = true",
      "",
    ].join("\n");

    const disabled = patchTomlTableEnabled(input, "mcp_servers", "ramp", false);
    expect(disabled).toContain("# Global Codex settings");
    expect(disabled).toContain("# Keep this comment intact");
    expect(disabled).toContain("# trailing comment");
    expect(disabled).toContain("enabled = false");

    const parsedDisabled = parseTomlFile(disabled, "config.toml");
    expect(parsedDisabled.ok).toBe(true);
    if (parsedDisabled.ok) {
      const servers = parsedDisabled.value.mcp_servers as Record<string, any>;
      expect(servers.ramp.enabled).toBe(false);
      expect(servers.other.enabled).toBe(true);
    }

    const reenabled = patchTomlTableEnabled(disabled, "mcp_servers", "ramp", true);
    expect(reenabled).toContain("# Keep this comment intact");
    expect(reenabled).toContain("enabled = true");
    const parsedEnabled = parseTomlFile(reenabled, "config.toml");
    expect(parsedEnabled.ok).toBe(true);
    if (parsedEnabled.ok) {
      const servers = parsedEnabled.value.mcp_servers as Record<string, any>;
      expect(servers.ramp.enabled).toBe(true);
    }
  });

  it("handles quoted table headers, inline tables, and implicit parent subtables", () => {
    const quoted = [
      '[mcp_servers."my.dotted-server"]',
      'command = "node"',
      "",
      "[mcp_servers]",
      'inline_srv = { command = "python", args = ["app.py"] }',
      "",
      "[mcp_servers.env_only.env]",
      'TOKEN = "abc"',
      "",
    ].join("\n");

    const step1 = patchTomlTableEnabled(quoted, "mcp_servers", "my.dotted-server", false);
    const step2 = patchTomlTableEnabled(step1, "mcp_servers", "inline_srv", false);
    const step3 = patchTomlTableEnabled(step2, "mcp_servers", "env_only", false);

    const parsed = parseTomlFile(step3, "config.toml");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const servers = parsed.value.mcp_servers as Record<string, any>;
      expect(servers["my.dotted-server"].enabled).toBe(false);
      expect(servers.inline_srv.enabled).toBe(false);
      expect(servers.env_only.enabled).toBe(false);
      expect(servers.env_only.env.TOKEN).toBe("abc");
    }
  });

  it("updates single-line and multi-line top-level disabled_mcp_servers arrays without losing comments", () => {
    const input = [
      "# Grok config",
      "disabled_mcp_servers = [",
      '  "alpha",',
      "] # keep trailing comment",
      "",
      "[mcp_servers.beta]",
      'command = "npx"',
      "",
    ].join("\n");

    const added = patchTomlTopLevelStringArray(
      input,
      "disabled_mcp_servers",
      "beta",
      true,
    );
    expect(added).toContain("# Grok config");
    expect(added).toContain("# keep trailing comment");
    expect(added).toContain('disabled_mcp_servers = ["alpha", "beta"]');

    const removed = patchTomlTopLevelStringArray(
      added,
      "disabled_mcp_servers",
      "alpha",
      false,
    );
    const parsed = parseTomlFile(removed, "config.toml");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.disabled_mcp_servers).toEqual(["beta"]);
    }
  });

  it("treats empty files as {} and reports line/column on malformed TOML", () => {
    const emptyRes = parseTomlFile("", "empty.toml");
    expect(emptyRes).toEqual({ ok: true, value: {} });

    const broken = 'model = "ok"\n[unclosed\nkey = 1\n';
    const errRes = parseTomlFile(broken, "broken.toml");
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error.filePath).toBe("broken.toml");
      expect(errRes.error.line).toBeGreaterThan(0);
    }
  });
});

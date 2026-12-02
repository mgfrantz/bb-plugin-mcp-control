import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALL_ADAPTER_IDS_TEST_LIST } from "./test-helpers.js";
import {
  listAdapterBackups,
  restoreAdapterBackup,
  scanHostMcps,
  setAdapterServerEnabled,
} from "../src/host/scanner.js";
import type { AdapterContext } from "../src/host/adapters/types.js";
import { ADAPTER_DEFINITIONS } from "../src/shared/adapters.js";

const SECRET_SENTINELS = [
  "SECRET_ENV_VALUE_DO_NOT_LEAK_991",
  "SECRET_HEADER_BEARER_882",
  "SECRET_URL_USER_773",
  "SECRET_URL_PASS_774",
  "SECRET_QUERY_TOKEN_775",
  "SECRET_ARG_FLAG_776",
];

describe("host provider adapters", () => {
  let tmpRoot = "";
  let homeDir = "";
  let projectDir = "";
  let dataDir = "";

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bb-mcp-control-test-"));
    homeDir = path.join(tmpRoot, "home");
    projectDir = path.join(tmpRoot, "repo");
    dataDir = path.join(tmpRoot, "data");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  function makeCtx(overrides: Partial<AdapterContext> = {}): AdapterContext {
    return {
      homeDir,
      projectPath: projectDir,
      dataDir,
      disableCliProbe: true,
      platform: "linux",
      ...overrides,
    };
  }

  async function writeFile(target: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }

  it("round-trips enable -> disable -> enable across all 9 adapters and strips all secrets", async () => {
    // 1. Codex (user + project)
    await writeFile(
      path.join(homeDir, ".codex", "config.toml"),
      [
        "# User codex comment",
        "[mcp_servers.ramp]",
        'command = "npx"',
        `args = ["-y", "--token=${SECRET_SENTINELS[5]}"]`,
        `env = { RAMP_KEY = "${SECRET_SENTINELS[0]}" }`,
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(projectDir, ".codex", "config.toml"),
      '[mcp_servers.proj_codex]\nurl = "https://SECRET_URL_USER_773:SECRET_URL_PASS_774@api.example.com/mcp?token=SECRET_QUERY_TOKEN_775"\n',
    );

    // 2. Claude Code (user + project .mcp.json + unrelated session fields)
    await writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify(
        {
          numStartups: 42,
          mcpServers: {
            claude_user: {
              command: "node",
              args: ["server.js"],
              env: { API_TOKEN: SECRET_SENTINELS[0] },
            },
          },
          projects: {
            [projectDir]: {
              allowedTools: ["Bash"],
              disabledMcpjsonServers: [],
            },
          },
        },
        null,
        2,
      ),
    );
    const projectMcpOriginal = JSON.stringify(
      {
        mcpServers: {
          shared_repo: {
            type: "http",
            url: `https://${SECRET_SENTINELS[2]}:${SECRET_SENTINELS[3]}@mcp.test/v1?apiKey=${SECRET_SENTINELS[4]}`,
            headers: { Authorization: `Bearer ${SECRET_SENTINELS[1]}` },
          },
        },
      },
      null,
      2,
    );
    await writeFile(path.join(projectDir, ".mcp.json"), projectMcpOriginal);

    // 3. Grok Build (user + project)
    await writeFile(
      path.join(homeDir, ".grok", "config.toml"),
      [
        "# Grok top comment",
        "[mcp_servers.grok_user]",
        'command = "grok-srv"',
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(projectDir, ".grok", "config.toml"),
      '[mcp_servers.grok_proj]\ncommand = "grok-proj-srv"\n',
    );

    // 4. Pi (user + project)
    await writeFile(
      path.join(homeDir, ".pi", "agent", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          pi_user: { command: "pi-user-cmd", env: { KEY: SECRET_SENTINELS[0] } },
        },
      }),
    );
    await writeFile(
      path.join(projectDir, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          pi_proj: { command: "pi-proj-cmd" },
        },
      }),
    );

    // 5. OpenCode (user v1 mcp.servers + project v2 mcp)
    await writeFile(
      path.join(homeDir, ".config", "opencode", "opencode.json"),
      JSON.stringify({
        mcp: {
          servers: {
            oc_user: { type: "stdio", command: "oc-user" },
          },
        },
      }),
    );
    await writeFile(
      path.join(projectDir, "opencode.json"),
      JSON.stringify({
        mcp: {
          oc_proj: { type: "remote", url: "https://oc.test/mcp" },
        },
      }),
    );

    // 6. OMP (user; project reads .mcp.json compat read-only)
    await writeFile(
      path.join(homeDir, ".omp", "agent", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          omp_user: { command: "omp-srv" },
        },
      }),
    );

    // 7. Antigravity (global only)
    await writeFile(
      path.join(homeDir, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          agy_global: { command: "agy-srv" },
        },
      }),
    );

    // 8. Cursor (opt-in, JSONC with comments)
    await writeFile(
      path.join(homeDir, ".cursor", "mcp.json"),
      '{\n  // Cursor comment\n  "mcpServers": {\n    "cur_user": { "command": "cur-cmd" }\n  }\n}\n',
    );
    await writeFile(
      path.join(projectDir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { cur_proj: { command: "cur-proj" } } }),
    );

    // 9. VS Code (opt-in, JSONC under `servers`)
    await writeFile(
      path.join(homeDir, ".config", "Code", "User", "mcp.json"),
      '{\n  // VS Code comment\n  "servers": {\n    "vsc_user": { "command": "vsc-cmd" }\n  }\n}\n',
    );
    await writeFile(
      path.join(projectDir, ".vscode", "mcp.json"),
      JSON.stringify({ servers: { vsc_proj: { command: "vsc-proj" } } }),
    );

    const ctx = makeCtx();
    const initialScan = await scanHostMcps(ctx, ALL_ADAPTER_IDS_TEST_LIST);

    // Zero secret leakage across entire scan result.
    const serializedScan = JSON.stringify(initialScan);
    for (const secret of SECRET_SENTINELS) {
      expect(serializedScan).not.toContain(secret);
    }

    const codexUser = initialScan.servers.find(
      (s) => s.adapterId === "codex" && s.serverName === "ramp",
    )!;
    expect(codexUser.envKeys).toEqual(["RAMP_KEY"]);
    expect(codexUser.hasSecrets).toBe(true);
    expect(codexUser.commandOrUrl).toBe("npx");

    const claudeProj = initialScan.servers.find(
      (s) => s.adapterId === "claude-code" && s.serverName === "shared_repo",
    )!;
    expect(claudeProj.commandOrUrl).toBe("https://mcp.test/v1");
    expect(claudeProj.headerKeys).toEqual(["Authorization"]);
    expect(claudeProj.hasSecrets).toBe(true);

    // Toggle every mutable server off and back on.
    const cases: Array<{
      adapterId: string;
      scope: "user" | "project";
      serverName: string;
      projectPath?: string | null;
    }> = [
      { adapterId: "codex", scope: "user", serverName: "ramp" },
      { adapterId: "codex", scope: "project", serverName: "proj_codex" },
      { adapterId: "claude-code", scope: "project", serverName: "shared_repo" },
      { adapterId: "claude-code", scope: "user", serverName: "claude_user", projectPath: null },
      { adapterId: "claude-code", scope: "user", serverName: "claude_user" },
      { adapterId: "acp-grok", scope: "user", serverName: "grok_user" },
      { adapterId: "acp-grok", scope: "project", serverName: "grok_proj" },
      { adapterId: "pi", scope: "user", serverName: "pi_user" },
      { adapterId: "pi", scope: "project", serverName: "pi_proj" },
      { adapterId: "acp-opencode", scope: "user", serverName: "oc_user" },
      { adapterId: "acp-opencode", scope: "project", serverName: "oc_proj" },
      { adapterId: "acp-omp", scope: "user", serverName: "omp_user" },
      { adapterId: "acp-antigravity", scope: "user", serverName: "agy_global" },
      { adapterId: "cursor", scope: "user", serverName: "cur_user" },
      { adapterId: "cursor", scope: "project", serverName: "cur_proj" },
      { adapterId: "vscode", scope: "user", serverName: "vsc_user" },
      { adapterId: "vscode", scope: "project", serverName: "vsc_proj" },
    ];

    for (const testCase of cases) {
      const targetCtx = makeCtx({
        projectPath:
          testCase.projectPath === undefined ? projectDir : testCase.projectPath,
      });
      const before = await scanHostMcps(targetCtx, ALL_ADAPTER_IDS_TEST_LIST);
      const record = before.servers.find(
        (s) =>
          s.adapterId === testCase.adapterId &&
          s.scope === testCase.scope &&
          s.serverName === testCase.serverName,
      )!;
      expect(record, `missing ${testCase.adapterId}/${testCase.serverName}`).toBeDefined();
      expect(record.enabled).toBe(true);

      const offRes = await setAdapterServerEnabled(targetCtx, {
        adapterId: testCase.adapterId,
        scope: testCase.scope,
        serverName: testCase.serverName,
        enabled: false,
        expectedFileHash: record.fileHash,
      });
      expect(offRes.outcome).toBe("ok");
      for (const secret of SECRET_SENTINELS) {
        expect(JSON.stringify(offRes)).not.toContain(secret);
      }
      if (offRes.outcome === "ok") {
        expect(offRes.server.enabled).toBe(false);
      }

      const afterOff = await scanHostMcps(targetCtx, ALL_ADAPTER_IDS_TEST_LIST);
      const offRec = afterOff.servers.find(
        (s) =>
          s.adapterId === testCase.adapterId &&
          s.scope === testCase.scope &&
          s.serverName === testCase.serverName,
      )!;
      expect(offRec.enabled).toBe(false);

      const onRes = await setAdapterServerEnabled(targetCtx, {
        adapterId: testCase.adapterId,
        scope: testCase.scope,
        serverName: testCase.serverName,
        enabled: true,
        expectedFileHash: offRec.fileHash,
      });
      expect(onRes.outcome).toBe("ok");
      for (const secret of SECRET_SENTINELS) {
        expect(JSON.stringify(onRes)).not.toContain(secret);
      }
      if (onRes.outcome === "ok") {
        expect(onRes.server.enabled).toBe(true);
      }
    }

    // Verify committed .mcp.json was never modified by Claude Code / Grok / OMP.
    expect(await fs.readFile(path.join(projectDir, ".mcp.json"), "utf8")).toBe(
      projectMcpOriginal,
    );

    // Verify unrelated fields in ~/.claude.json survived.
    const finalClaude = JSON.parse(
      await fs.readFile(path.join(homeDir, ".claude.json"), "utf8"),
    );
    expect(finalClaude.numStartups).toBe(42);
    expect(finalClaude.projects[projectDir].allowedTools).toEqual(["Bash"]);

    // Verify Cursor & VS Code comments survived stash round-trip.
    expect(
      await fs.readFile(path.join(homeDir, ".cursor", "mcp.json"), "utf8"),
    ).toContain("// Cursor comment");
    expect(
      await fs.readFile(path.join(homeDir, ".config", "Code", "User", "mcp.json"), "utf8"),
    ).toContain("// VS Code comment");

    // Verify stash.json has 0600 permissions when present.
    const stashStat = await fs.stat(path.join(dataDir, "stash.json"));
    expect(stashStat.mode & 0o777).toBe(0o600);

    // Verify Antigravity rejects project scope & OMP project compat is readOnly/unsupported.
    const agyProjRes = await setAdapterServerEnabled(ctx, {
      adapterId: "acp-antigravity",
      scope: "project",
      serverName: "agy_global",
      enabled: false,
      expectedFileHash: null,
    });
    expect(agyProjRes.outcome).toBe("unsupported");

    const ompProjRec = initialScan.servers.find(
      (s) => s.adapterId === "acp-omp" && s.scope === "project",
    )!;
    expect(ompProjRec.readOnly).toBe(true);
    expect(ompProjRec.originLabel).toBe("via .mcp.json");
    const ompProjRes = await setAdapterServerEnabled(ctx, {
      adapterId: "acp-omp",
      scope: "project",
      serverName: "shared_repo",
      enabled: false,
      expectedFileHash: null,
    });
    expect(ompProjRes.outcome).toBe("unsupported");
  });

  it("preserves symlinks (.pi/mcp.json -> ../.mcp.json) and surfaces sibling adapters", async () => {
    const sharedMcp = path.join(projectDir, ".mcp.json");
    const piDir = path.join(projectDir, ".pi");
    const piLink = path.join(piDir, "mcp.json");
    await writeFile(
      sharedMcp,
      JSON.stringify({ mcpServers: { shared: { command: "npx" } } }, null, 2),
    );
    await fs.mkdir(piDir, { recursive: true });
    await fs.symlink("../.mcp.json", piLink);

    const ctx = makeCtx();
    const scan = await scanHostMcps(ctx, ADAPTER_DEFINITIONS.map((d) => d.id));
    const piRec = scan.servers.find(
      (s) => s.adapterId === "pi" && s.scope === "project",
    )!;
    expect(piRec.symlink?.isSymlink).toBe(true);
    expect(piRec.symlink?.siblingAdapters).toContain("claude-code");
    expect(piRec.symlink?.siblingAdapters).toContain("acp-omp");

    const res = await setAdapterServerEnabled(ctx, {
      adapterId: "pi",
      scope: "project",
      serverName: "shared",
      enabled: false,
      expectedFileHash: piRec.fileHash,
    });
    expect(res.outcome).toBe("ok");
    if (res.outcome === "ok") {
      expect(res.affectedAdapters).toContain("pi");
      expect(res.affectedAdapters).toContain("claude-code");
    }

    // Symlink itself must remain a symlink!
    const lstat = await fs.lstat(piLink);
    expect(lstat.isSymbolicLink()).toBe(true);
    expect(await fs.readlink(piLink)).toBe("../.mcp.json");
  });

  it("detects SHA-256 CAS conflicts, preserves malformed files, handles 0-byte agy config, and restores backups", async () => {
    const codexPath = path.join(homeDir, ".codex", "config.toml");
    const original = '[mcp_servers.demo]\ncommand = "demo"\n';
    await writeFile(codexPath, original);

    // 0-byte Antigravity config must not emit a parse error.
    await writeFile(path.join(homeDir, ".gemini", "config", "mcp_config.json"), "");

    // Malformed OpenCode config must report parse_error without modifying disk.
    const brokenOpenCode = path.join(homeDir, ".config", "opencode", "opencode.json");
    await writeFile(brokenOpenCode, '{\n  "mcp": {\n    "bad": [1, 2\n  }\n}');

    const ctx = makeCtx({ projectPath: null });
    const scan = await scanHostMcps(ctx);
    const ocStatus = scan.adapters.find((a) => a.adapterId === "acp-opencode")!;
    expect(ocStatus.parseErrors.length).toBe(1);
    expect(ocStatus.parseErrors[0]!.line).toBeGreaterThanOrEqual(3);

    const agyStatus = scan.adapters.find((a) => a.adapterId === "acp-antigravity")!;
    expect(agyStatus.parseErrors).toEqual([]);

    const demoRec = scan.servers.find((s) => s.serverName === "demo")!;

    // Simulate external modification after scan.
    const externalEdit = '[mcp_servers.demo]\ncommand = "demo-v2"\n';
    await writeFile(codexPath, externalEdit);

    const conflictRes = await setAdapterServerEnabled(ctx, {
      adapterId: "codex",
      scope: "user",
      serverName: "demo",
      enabled: false,
      expectedFileHash: demoRec.fileHash,
    });
    expect(conflictRes.outcome).toBe("conflict");
    expect(await fs.readFile(codexPath, "utf8")).toBe(externalEdit);

    // Retry with fresh hash -> backup created -> restore original.
    const freshScan = await scanHostMcps(ctx);
    const freshRec = freshScan.servers.find((s) => s.serverName === "demo")!;
    const okRes = await setAdapterServerEnabled(ctx, {
      adapterId: "codex",
      scope: "user",
      serverName: "demo",
      enabled: false,
      expectedFileHash: freshRec.fileHash,
      backupRetention: 2,
    });
    expect(okRes.outcome).toBe("ok");

    const backups = await listAdapterBackups(ctx, {
      adapterId: "codex",
      scope: "user",
    });
    expect(backups.length).toBe(1);

    const restoreRes = await restoreAdapterBackup(ctx, {
      adapterId: "codex",
      scope: "user",
      backupName: backups[0]!.backupName,
    });
    expect(restoreRes.restoredPath).toBe(await fs.realpath(codexPath));
    expect(await fs.readFile(codexPath, "utf8")).toBe(externalEdit);
  });

  it("invokes agy CLI runner when configured and falls back cleanly when CLI fails", async () => {
    const agyPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
    await writeFile(
      agyPath,
      JSON.stringify({ mcpServers: { agy_cli: { command: "npx" } } }),
    );

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const ctx = makeCtx({
      projectPath: null,
      disableCliProbe: false,
      commandRunner: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "agy" && args[0] === "mcp" && args[1] === "disable") {
          await writeFile(
            agyPath,
            JSON.stringify({
              mcpServers: { agy_cli: { command: "npx", disabled: true } },
            }),
          );
          return { exitCode: 0, stdout: "Disabled", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "fail" };
      },
    });

    const scan = await scanHostMcps(ctx);
    const rec = scan.servers.find((s) => s.serverName === "agy_cli")!;
    const res = await setAdapterServerEnabled(ctx, {
      adapterId: "acp-antigravity",
      scope: "user",
      serverName: "agy_cli",
      enabled: false,
      expectedFileHash: rec.fileHash,
    });
    expect(res.outcome).toBe("ok");
    if (res.outcome === "ok") {
      expect(res.server.disableMechanism).toBe("cli");
      expect(res.server.enabled).toBe(false);
    }
    expect(calls.some((c) => c.cmd === "agy" && c.args[1] === "disable")).toBe(true);
  });
});

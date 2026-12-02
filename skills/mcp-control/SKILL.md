---
name: mcp-control
description: "Toggle MCP servers on or off non-destructively across coding agents (Claude Code, Codex, Grok, Pi, OpenCode, OMP, Antigravity, Cursor, VS Code) and reload live BB threads to pick up updated toolsets."
---

# MCP Control (`bb mcp-control`)

Use `bb mcp-control` to inspect or toggle MCP server configurations on an enrolled BB host without deleting server entries, losing credentials, or breaking symlinks and comments, and to queue an in-thread agent reload for the next turn.

## Commands

```bash
# List MCP servers across agents (defaults to current thread's machine & project)
bb mcp-control list [--agent <id>] [--scope user|project|all] [--project <id>] [--machine <id>] [--json]

# Enable or disable an MCP server without deleting its definition
bb mcp-control enable  <server> [--agent <id>|all] [--scope user|project] [--project <id>] [--machine <id>] [--reload] [--force-shared] [--json]
bb mcp-control disable <server> [--agent <id>|all] [--scope user|project] [--project <id>] [--machine <id>] [--reload] [--force-shared] [--json]

# Reload a live thread's agent session on the next turn (defaults to current BB_THREAD_ID)
bb mcp-control reload [thread-id] [--json]

# Check reload state, epoch, and active MCP count for a thread
bb mcp-control status [thread-id] [--json]

# List or restore automatic pre-edit backups created on the host
bb mcp-control restore --agent <id> --scope user|project [--backup <name>] [--list] [--project <id>] [--machine <id>] [--json]
```

## Agent IDs & Aliases

- `claude-code` (`claude`)
- `codex`
- `acp-grok` (`grok`)
- `pi`
- `acp-opencode` (`opencode`)
- `acp-omp` (`omp`)
- `acp-antigravity` (`agy`, `antigravity`, `antigravity-cli`)
- `cursor` (`acp-cursor`, opt-in in Settings)
- `vscode` (`vs-code`, `copilot`, opt-in in Settings)

## Self-Reload From Inside a Thread

When running inside an active BB thread, `BB_THREAD_ID` is already set in your environment:

1. Toggle the server and queue reload in one step:
   ```bash
   bb mcp-control disable my-heavy-mcp --reload
   ```
2. Or trigger reload explicitly:
   ```bash
   bb mcp-control reload
   ```

Incrementing the reload epoch never interrupts an in-flight turn; BB finishes the current turn and constructs a fresh agent session before the next turn.

## Provider Caveats & Safety Notes

- **Codex (`codex`) cannot reload mid-thread**: BB's Codex bridge does not rebuild sessions on environment changes. After toggling a Codex MCP server, start a new BB thread on Codex so it picks up the new toolset.
- **Antigravity (`agy` / `antigravity-cli`) is global-only**: Antigravity has no per-repo MCP config; toggling an Antigravity MCP affects every repository on that machine.
- **Symlinked configs**: When `.pi/mcp.json` or `.cursor/mcp.json` symlinks to `../.mcp.json`, direct writes preserve the symlink and update the target shared by sibling agents (override-based adapters such as Claude Code's `~/.claude.json` and Grok's `~/.grok/config.toml` keep committed `.mcp.json` files untouched).
- **Zero secret access**: Credentials (`env`, `headers`, bearer tokens) never leave the host machine; backups and host-local stashes use `0600` file permissions.

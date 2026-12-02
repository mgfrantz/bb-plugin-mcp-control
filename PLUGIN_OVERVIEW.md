Toggle MCP servers on and off across all coding agents on your enrolled BB machines without deleting server definitions, losing credentials, or breaking comments and symlinks, then reload live threads to apply changes on the very next turn.

## What you get

- **MCP Control matrix** in the sidebar with per-machine and per-project views, transport badges, symlink sibling indicators, and one-click per-agent or all-agent switches.
- **Composer MCP popover** inside active threads showing the live enabled count for that thread's agent, quick switches, and an instant reload banner when configs change.
- **Thread header Reload action** on reloadable providers so you can refresh an agent's MCP toolset without starting a new thread or losing conversation history.
- **CLI and bundled skill** via `bb mcp-control` (`list`, `enable`, `disable`, `reload`, `status`, and `restore`) for agents and shell workflows.

## How it works

All config scanning, atomic file writes, rolling host backups, and file watching run locally inside each enrolled machine's BB host daemon. Environment secrets and HTTP headers stay on the host and are never sent to the browser or BB server database.

Supported adapters include Claude Code, Codex, Grok Build, Pi, OpenCode, OMP, and Antigravity (`agy`), plus opt-in Cursor and VS Code adapters.

## Caveats

Codex does not rebuild active sessions on environment changes, so Codex threads require starting a new thread after toggling an MCP server. Antigravity MCP configuration applies globally per machine.

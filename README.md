# bb-plugin-mcp-control (`MCP Control`)

Non-destructive MCP server on/off manager and live agent reloader for [BB](https://getbb.app).

## Features

- **Cross-agent MCP matrix** (`/plugins/mcp-control/mcps`): manage user/global and project-scope MCP servers across **Claude Code**, **Codex**, **Grok Build**, **Pi**, **OpenCode**, **OMP**, **Antigravity (`agy`)**, plus opt-in **Cursor** and **VS Code** adapters across every enrolled BB machine.
- **Non-destructive editing**: uses native disable flags, per-project overrides (`~/.claude.json`, `~/.grok/config.toml`, `.pi/mcp.json`), or `0600` host-local stashes without touching committed `.mcp.json` files or stripping comments/formatting.
- **Security & integrity**: strips secret env/header values before leaving the host, protects files with SHA-256 compare-and-swap (CAS), keeps rolling `0600` backups on the host, and preserves symlinks.
- **Integrated Agent Reload**: marks affected threads dirty on toggle and increments `BB_MCP_CONTROL_RELOAD_EPOCH` via `bb.providers.experimental_contributeEnv` when you click **Reload** in the thread header or composer popover (or run `bb mcp-control reload`).
- **CLI & Agent Skill**: `bb mcp-control list | enable | disable | reload | status | restore`, paired with `skills/mcp-control/SKILL.md`.

## Screenshots

### Multi-Agent MCP Matrix & Reload Toolbar
Toggle project and user/global MCP servers across coding agents and reload dirty threads.

![MCP Control Matrix](./screenshots/mcp-control/mcp-matrix.jpg)

### Composer MCP Popover
Toggle servers directly from the thread composer and reload the active agent before sending your next turn.

![Composer MCP Popover](./screenshots/mcp-control/composer-popover.jpg)

### Settings & Adapter Coverage
Configure auto-reload behavior, opt-in IDE adapters, custom reloadable providers, and rolling config backup retention.

![MCP Control Settings](./screenshots/mcp-control/settings.jpg)

## Install

```bash
bb plugin install https://github.com/mgfrantz/bb-plugin-mcp-control
# Or pin to a semver range:
bb plugin install git:https://github.com/mgfrantz/bb-plugin-mcp-control.git@^0.1.0
```

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
bb plugin install .
```

## Releases

GitHub Actions checks pull requests and pushes to `main` by running type checking, tests, the BB build, and the marketplace preflight. To release, run `npm version patch --no-git-tag-version` (or choose `minor` or `major`) and merge the updated `package.json` and `package-lock.json` into `main`.

Once the checks pass, the workflow creates a `vX.Y.Z` tag at the validated commit if the package version is newer than the latest stable tag. The [BB Marketplace](https://getbb.app/marketplace/mcp-control) picks it up on its next crawl, usually within 30 minutes.

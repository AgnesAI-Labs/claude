# @open-pets/claude for AGH

OpenPets integration for Claude Code, packaged as an AGH community plugin.
It manages the Claude Code lifecycle hooks that make an OpenPets pet react to a
coding session, and it renders and verifies the MCP configuration that points
Claude Code at the OpenPets server.

This package is the AGH port of the OpenPets `@open-pets/claude` CLI
(`hook`, `doctor-hooks`, `install-hooks`, `uninstall-hooks`). The hook payload
protocol, the `--openpets-managed` marker, the `openpets` MCP server name and
the `@open-pets/mcp` stdio command are unchanged.

## Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `openpets_claude_hooks_status` | read-only | Reports `not_installed` / `installed` / `needs_update` / `error` for a Claude Code settings file, with the managed hook command and a preview of what install writes. |
| `openpets_claude_hooks_install` | write | Adds the six OpenPets hook entries (`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `Notification`, `Stop`, `StopFailure`), preserving unrelated hooks, backing up the previous file and writing atomically. |
| `openpets_claude_hooks_uninstall` | destructive write | Removes only entries carrying the `--openpets-managed` marker. |
| `openpets_claude_hook_event` | open-world call | Maps a Claude Code hook payload onto a pet reaction / speech category and delivers it when the OpenPets desktop client is reachable. |
| `openpets_claude_mcp_preview` | read-only | Prints the `claude mcp add` / `claude mcp remove` commands, the `mcpServers` block and the stdio command for the pet. |
| `openpets_claude_mcp_status` | read-only | Classifies `claude mcp get openpets` / `claude mcp list` output and says whether the entry matches the expected command. |

A bundled skill, `openpets-claude-setup`, walks through the same steps.

## Event mapping

| Claude Code event | Pet reaction | Speech category |
| --- | --- | --- |
| `UserPromptSubmit` | `thinking` | — |
| `PreToolUse` (`Edit`, `Write`, `MultiEdit`) | `editing` | — |
| `PreToolUse` (`Bash` running tests) | `testing` | — |
| `PermissionRequest` | `waiting` | `permission`, or `question` for `AskUserQuestion` |
| `Notification` | — | — |
| `Stop` | `success` | — |
| `StopFailure` | `error` | `error` |

Cooldowns match the CLI: 20 s for speech, 3 s for permission/question speech,
10 s per reaction, tracked in `$XDG_STATE_HOME/openpets/claude-hook-throttle.json`
(or the platform equivalent).

## Runtime requirements

- Hook settings management, event mapping and MCP preview/parsing run with Node
  built-ins only.
- Delivering a reaction to a live pet needs the OpenPets desktop app and its
  optional client packages. They are not bundled here: when `@open-pets/client`
  or `@open-pets/agent-events` is missing, the hook tool still returns the
  mapped decision and states that delivery was not possible and why.
- The plugin never shells out to the `claude` binary; MCP commands are returned
  for the operator to run.
- The CLI's automatic search for a desktop-app-bundled `@open-pets/claude`
  `dist/cli.js` is not ported. Pass `cliPath` explicitly when the app ships a
  CLI, otherwise the hooks use the `npx -y @open-pets/claude` command.

## Install

```sh
agh plugins add ./open-pets-claude-5.0.0.tgz
```

## License

MIT, matching the upstream `@open-pets/claude` package.

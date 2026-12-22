---
name: openpets-claude-setup
description: Install, verify or remove the OpenPets lifecycle hooks for Claude Code and point Claude Code at the OpenPets MCP server.
---

# OpenPets × Claude Code setup

Use this skill when someone wants the OpenPets pet to react to a Claude Code
session, or when a Claude Code hook / MCP configuration is reported as missing,
stale or wrong.

## 1. Check the current hook state

Call `openpets_claude_hooks_status`.

- `status: "installed"` — every Claude Code lifecycle event already carries the
  managed hook command. Nothing to do.
- `status: "not_installed"` — no managed hook is present yet. Continue with step 2.
- `status: "needs_update"` — a managed hook exists but the command differs from
  the current one (for example an older npx command or a different `--pet`).
  Reinstall with step 2; the rewrite is idempotent.
- `status: "error"` — the settings file is unreadable, is not a JSON object, or
  the `hooks` field is not an object. Ask the user to fix the file first; never
  rewrite a broken settings file automatically.

Managed entries are recognised by the `--openpets-managed` marker inside the
hook command. Hooks the user wrote themselves are never modified.

## 2. Install the hooks

Call `openpets_claude_hooks_install`.

- Default target is `~/.claude/settings.json`; pass `settingsPath` for another
  file and `petId` to pin the hooks to one pet.
- Pass `cliPath` (absolute path to an installed `@open-pets/claude` `dist/cli.js`)
  when the OpenPets app already ships a CLI, so hooks run `node <path> hook`
  instead of paying npx resolution cost on every event.
- The tool preserves unrelated hooks, backs the previous file up next to it and
  writes atomically. Report the returned `backupPath` to the user.

The resulting entries are six command hooks (`UserPromptSubmit`, `PreToolUse`,
`PermissionRequest`, `Notification`, `Stop`, `StopFailure`) with
`timeout: 3`, `async: true`, `asyncRewake: false`.

## 3. Point Claude Code at the OpenPets MCP server

Call `openpets_claude_mcp_preview` to obtain the `claude mcp add --scope user
openpets -- npx -y @open-pets/mcp` command and the equivalent `mcpServers`
block. Run the command (or merge the block) on the machine that runs Claude
Code.

Then verify with `openpets_claude_mcp_status`, feeding it the output of
`claude mcp get openpets` (and optionally `claude mcp list`):

- `present: true, verified: true, matchesExpected: true` — configured correctly.
- `verified: true, matchesExpected: false` — a server named `openpets` exists but
  its command or args differ; show both sides and let the user choose.
- `present: true, verified: false` — Claude Code reported the entry in a form
  that carries no command; ask the user to paste `claude mcp get openpets`
  output.

## 4. Map an event manually

`openpets_claude_hook_event` mirrors what the hook command does when Claude Code
fires it: `UserPromptSubmit → thinking`, `PreToolUse` on `Edit`/`Write`/`MultiEdit
→ editing`, `PreToolUse` on a test command → testing`, `PermissionRequest →
waiting` (speech: permission, or question for `AskUserQuestion`), `Stop →
success`, `StopFailure → error`.

Delivery to a live pet requires the OpenPets desktop app and the optional
`@open-pets/client` package. When the tool reports that the package is not
installed, the mapping is still valid — tell the user to install the OpenPets
desktop app rather than retrying.

## 5. Remove the hooks

Call `openpets_claude_hooks_uninstall`. This deletes only entries carrying the
`--openpets-managed` marker and keeps a backup. If the user also pointed Claude
Code at the MCP server, remind them to run `claude mcp remove --scope user
openpets` themselves; the plugin never shells out to the `claude` binary.

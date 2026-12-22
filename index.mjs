// AGH community plugin entry: OpenPets integration for Claude Code.
//
// Five Claude Code surfaces are covered, all of them self-contained:
//   * inspect / install / remove the OpenPets lifecycle hooks in Claude Code settings
//   * map a Claude Code hook payload onto an OpenPets pet reaction (and deliver it
//     when the OpenPets desktop client package is available)
//   * render and verify the OpenPets MCP server configuration for Claude Code
//
// Live pet delivery needs the OpenPets desktop app plus the optional
// `@open-pets/client` package; when that package is missing the tool reports the
// exact reason instead of failing.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildClaudeMcpGetCommand,
  buildClaudeMcpPreview,
  classifyClaudeMcpStatus,
  formatCommandForDisplay,
  parseClaudeMcpListOutput,
  validateOpenPetsPetArg,
} from "./lib/claude-code.mjs";
import {
  claudeHookEvents,
  doctorClaudeHooks,
  getClaudeUserSettingsPath,
  installClaudeHooks,
  uninstallClaudeHooks,
} from "./lib/hook-settings.mjs";
import {
  dispatchHookDecision,
  hasProjectLocalOpenPetsHook,
  mapClaudeHookEvent,
  parseHookPayload,
} from "./lib/hook-events.mjs";

const TypeBoxKind = Symbol.for("TypeBox.Kind");
const pluginDir = dirname(fileURLToPath(import.meta.url));

const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failed = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }], isError: true });
const errorText = (error) => (error instanceof Error ? error.message : String(error));

// AGH resolves tool parameters with TypeBox semantics: every schema node carries the
// TypeBox kind symbol, otherwise a present argument hits "Unknown type" at call time.
const objectSchema = (properties = {}, required = []) => ({
  [TypeBoxKind]: "Object",
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const stringParam = (description) => ({ [TypeBoxKind]: "String", type: "string", description });
const booleanParam = (description) => ({ [TypeBoxKind]: "Boolean", type: "boolean", description });

function pickOptions(args) {
  const options = {};
  if (typeof args?.petId === "string" && args.petId.length > 0) options.selectedPetId = validateOpenPetsPetArg(args.petId);
  if (typeof args?.cliPath === "string" && args.cliPath.length > 0) options.cliPath = args.cliPath;
  if (typeof args?.nodeCommand === "string" && args.nodeCommand.length > 0) options.nodeCommand = args.nodeCommand;
  return options;
}

function describeHookSettings(result) {
  return {
    status: result.status,
    message: result.message,
    settingsPath: result.settingsPath,
    exists: result.exists,
    valid: result.valid,
    changed: result.changed ?? false,
    backupPath: result.backupPath ?? null,
    hookEvents: [...claudeHookEvents],
    hookCommand: result.preview?.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command ?? null,
    preview: result.preview,
  };
}

export const main = {
  apply(ctx) {
    ctx.tools.register({
      name: "openpets_claude_hooks_status",
      description:
        "Report whether the OpenPets lifecycle hooks are installed in a Claude Code settings file, including the managed hook command and a preview of what install would write.",
      parameters: objectSchema({
        settingsPath: stringParam("Claude Code settings file to inspect. Defaults to ~/.claude/settings.json."),
        petId: stringParam("Optional OpenPets pet id the hook command should target."),
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        try {
          const options = pickOptions(args);
          const settingsPath = typeof args?.settingsPath === "string" && args.settingsPath.length > 0 ? args.settingsPath : getClaudeUserSettingsPath();
          const result = doctorClaudeHooks(settingsPath, options);
          if (result.status === "error") return failed(result.message);
          return text(describeHookSettings(result));
        } catch (error) {
          return failed(`Could not read the Claude Code hook settings: ${errorText(error)}`);
        }
      },
    });

    ctx.tools.register({
      name: "openpets_claude_hooks_install",
      description:
        "Install the OpenPets lifecycle hooks into a Claude Code settings file. Existing non-OpenPets hooks are preserved, the previous file is backed up and the write is atomic.",
      parameters: objectSchema({
        settingsPath: stringParam("Claude Code settings file to update. Defaults to ~/.claude/settings.json."),
        petId: stringParam("Optional OpenPets pet id the managed hook command should target."),
        cliPath: stringParam("Optional absolute path to an already installed @open-pets/claude dist/cli.js; the hook then runs node <path> instead of npx."),
        nodeCommand: stringParam("Node executable used with cliPath. Defaults to node."),
      }),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        try {
          const options = pickOptions(args);
          const settingsPath = typeof args?.settingsPath === "string" && args.settingsPath.length > 0 ? args.settingsPath : getClaudeUserSettingsPath();
          const result = installClaudeHooks(settingsPath, options);
          return text(describeHookSettings(result));
        } catch (error) {
          return failed(`Could not install the Claude Code hooks: ${errorText(error)}`);
        }
      },
    });

    ctx.tools.register({
      name: "openpets_claude_hooks_uninstall",
      description:
        "Remove every OpenPets-managed hook entry (recognised by the --openpets-managed marker) from a Claude Code settings file, leaving other hooks untouched.",
      parameters: objectSchema({
        settingsPath: stringParam("Claude Code settings file to clean up. Defaults to ~/.claude/settings.json."),
      }),
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        try {
          const settingsPath = typeof args?.settingsPath === "string" && args.settingsPath.length > 0 ? args.settingsPath : getClaudeUserSettingsPath();
          const result = uninstallClaudeHooks(settingsPath);
          return text(describeHookSettings(result));
        } catch (error) {
          return failed(`Could not remove the Claude Code hooks: ${errorText(error)}`);
        }
      },
    });

    ctx.tools.register({
      name: "openpets_claude_hook_event",
      description:
        "Map a Claude Code hook payload onto the OpenPets pet reaction and speech category it should trigger, then deliver it to the running OpenPets desktop app when the optional client package is available.",
      parameters: objectSchema(
        {
          payload: stringParam("Raw Claude Code hook JSON, for example {\"hook_event_name\":\"Stop\"}."),
          petId: stringParam("Optional OpenPets pet id to lease for this reaction."),
          projectLocal: booleanParam("Treat this as a project-local hook even if the project defines its own manager hook."),
          throttlePath: stringParam("Override the throttle state file location."),
        },
        ["payload"],
      ),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        try {
          if (typeof args?.payload !== "string" || args.payload.length === 0) {
            return failed('Missing required "payload" argument with the Claude Code hook JSON.');
          }
          const options = pickOptions(args);
          const parsed = parseHookPayload(args.payload);
          const decision = mapClaudeHookEvent(parsed);
          if (!decision) {
            return text({ mapped: false, reason: "payload has no hook_event_name field", decision: null, delivery: null });
          }
          const projectLocal = args?.projectLocal === true;
          const base = {
            mapped: Boolean(decision.reaction),
            eventName: decision.eventName,
            reaction: decision.reaction ?? null,
            speechCategory: decision.speechCategory ?? null,
            projectLocal,
          };
          if (!decision.reaction) {
            return text({ ...base, delivery: { delivered: false, reason: "this event has no pet reaction" } });
          }
          if (!projectLocal && hasProjectLocalOpenPetsHook()) {
            return text({ ...base, delivery: { delivered: false, reason: "a project-local OpenPets hook already owns this event" } });
          }
          const delivery = await dispatchHookDecision(decision, {
            ...options,
            throttlePath: typeof args?.throttlePath === "string" && args.throttlePath.length > 0 ? args.throttlePath : undefined,
          });
          return text({ ...base, delivery });
        } catch (error) {
          return failed(`Could not handle the Claude Code hook payload: ${errorText(error)}`);
        }
      },
    });

    ctx.tools.register({
      name: "openpets_claude_mcp_preview",
      description:
        "Render the exact `claude mcp add` / `claude mcp remove` commands, the mcpServers block and the stdio command that point Claude Code at the OpenPets MCP server.",
      parameters: objectSchema({
        petId: stringParam("Optional OpenPets pet id the MCP server should target."),
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        try {
          const options = pickOptions(args);
          const preview = buildClaudeMcpPreview(options.selectedPetId);
          return text({
            addCommand: preview.displayCommand,
            removeCommand: formatCommandForDisplay(preview.remove),
            getCommand: formatCommandForDisplay(preview.get ?? buildClaudeMcpGetCommand()),
            mcpJson: preview.mcpJson,
          });
        } catch (error) {
          return failed(`Could not build the Claude Code MCP configuration: ${errorText(error)}`);
        }
      },
    });

    ctx.tools.register({
      name: "openpets_claude_mcp_status",
      description:
        "Classify the Claude Code MCP configuration for OpenPets from `claude mcp get` / `claude mcp list` output and report whether it matches the expected server command.",
      parameters: objectSchema({
        listOutput: stringParam("Raw output of `claude mcp list`."),
        getOutput: stringParam("Raw output of `claude mcp get openpets`."),
        petId: stringParam("Optional OpenPets pet id the configured server is expected to target."),
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        try {
          const options = pickOptions(args);
          const getOutput = typeof args?.getOutput === "string" ? args.getOutput : undefined;
          const listOutput = typeof args?.listOutput === "string" ? args.listOutput : "";
          if (!getOutput && !listOutput) {
            return text({
              present: false,
              verified: false,
              matchesExpected: false,
              reason: "pass the output of `claude mcp get openpets` or `claude mcp list`",
              expected: buildClaudeMcpPreview(options.selectedPetId).mcpJson.mcpServers.openpets,
            });
          }
          const classified = getOutput
            ? classifyClaudeMcpStatus(listOutput, getOutput, options.selectedPetId)
            : parseClaudeMcpListOutput(listOutput);
          return text({
            ...classified,
            expected: buildClaudeMcpPreview(options.selectedPetId).mcpJson.mcpServers.openpets,
          });
        } catch (error) {
          return failed(`Could not classify the Claude Code MCP configuration: ${errorText(error)}`);
        }
      },
    });

    const skillPath = join(pluginDir, "skills", "openpets-claude-setup", "SKILL.md");
    ctx.skills.register({
      name: "openpets-claude-setup",
      description:
        "Wire Claude Code to OpenPets: install or remove the lifecycle hooks, confirm the settings file state and point Claude Code at the OpenPets MCP server.",
      body: readFileSync(skillPath, "utf8"),
    });
  },
};

export default main;

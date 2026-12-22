// Claude Code hook event handling for OpenPets.
//
// Maps a Claude Code hook payload (stdin JSON from `hook_event_name`, plus
// optional `tool_name` / `tool_input`) onto an OpenPets pet reaction, applies
// the same cooldowns the CLI version uses, and — when the OpenPets desktop
// client packages are installed — sends the reaction to the pet.
//
// The OpenPets desktop client (`@open-pets/client`) and its speech pools
// (`@open-pets/agent-events`) are optional runtime dependencies that are not
// bundled here. When they are absent the mapping and throttling still work and
// the result reports exactly what could not be delivered, instead of throwing.

import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { homedir, tmpdir, userInfo } from "node:os";

export const maxHookInputBytes = 64 * 1024;
export const maxProjectLocalSettingsBytes = 256 * 1024;
export const speechCooldownMs = 20_000;
export const permissionCooldownMs = 3_000;
export const reactionCooldownMs = 10_000;

const reactionValues = ["thinking", "editing", "testing", "waiting", "success", "error", "celebrating", "sad", "idle"];
const speechCategories = ["permission", "question", "error", "success", "thinking"];

export function parseHookPayload(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (Buffer.byteLength(text, "utf8") > maxHookInputBytes) throw new Error("Claude hook payload is too large.");
  const parsed = JSON.parse(text || "{}");
  return isRecord(parsed) ? parsed : {};
}

export function mapClaudeHookEvent(payload) {
  const eventName = typeof payload.hook_event_name === "string" ? payload.hook_event_name : undefined;
  if (eventName === "UserPromptSubmit") return { eventName, reaction: "thinking" };
  if (eventName === "PermissionRequest") return { eventName, reaction: "waiting", speechCategory: classifyPermissionSpeech(payload) };
  if (eventName === "Notification") return { eventName };
  if (eventName === "Stop") return { eventName, reaction: "success" };
  if (eventName === "StopFailure") return { eventName, reaction: "error", speechCategory: "error" };
  if (eventName === "PreToolUse") return { eventName, reaction: classifyToolReaction(payload) };
  return eventName ? { eventName } : null;
}

// Claude Code raises PermissionRequest for AskUserQuestion too, but that tool
// asks the user a question rather than for approval.
function classifyPermissionSpeech(payload) {
  return payload.tool_name === "AskUserQuestion" ? "question" : "permission";
}

function classifyToolReaction(payload) {
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (toolName === "Edit" || toolName === "Write" || toolName === "MultiEdit") return "editing";
  if (toolName === "Bash") {
    const command = extractBashCommand(payload.tool_input);
    return /\b(test|vitest|jest|pytest|npm\s+test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test)\b/i.test(command) ? "testing" : undefined;
  }
  return undefined;
}

function extractBashCommand(value) {
  return isRecord(value) && typeof value.command === "string" ? value.command.slice(0, 300) : "";
}

export function hasProjectLocalOpenPetsHook(projectDir = process.env.CLAUDE_PROJECT_DIR) {
  if (!projectDir || /[\0\r\n]/.test(projectDir)) return false;
  try {
    const projectReal = realpathSync(projectDir);
    const settingsPath = join(projectReal, ".claude", "settings.local.json");
    const settingsReal = realpathSync(settingsPath);
    const rel = relative(projectReal, settingsReal);
    if (rel.startsWith("..") || isAbsolute(rel)) return false;
    if (lstatSync(settingsPath).isSymbolicLink()) return false;
    const settingsStat = statSync(settingsPath);
    if (!settingsStat.isFile() || settingsStat.size <= 0 || settingsStat.size > maxProjectLocalSettingsBytes) return false;
    return containsProjectLocalOpenPetsHook(JSON.parse(readFileSync(settingsPath, "utf8")));
  } catch {
    return false;
  }
}

function containsProjectLocalOpenPetsHook(value) {
  if (typeof value === "string") return value.includes("--openpets-managed") && value.includes("--project-local");
  if (Array.isArray(value)) return value.some(containsProjectLocalOpenPetsHook);
  if (isRecord(value)) return Object.values(value).some(containsProjectLocalOpenPetsHook);
  return false;
}

export function getDefaultThrottlePath() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(base, "OpenPets", "claude-hook-throttle.json");
  }
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (stateHome) return join(stateHome, "openpets", "claude-hook-throttle.json");
  const uid = safeUid();
  return join(tmpdir(), `openpets-${uid}`, "claude-hook-throttle.json");
}

export function shouldSendThrottleKey(key, cooldown, now, path) {
  const state = readThrottleState(path);
  const previous = typeof state[key] === "number" ? state[key] : 0;
  if (now - previous < cooldown) return false;
  state[key] = now;
  writeThrottleState(path, state);
  return true;
}

function readThrottleState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed)) return {};
    const state = {};
    for (const [key, value] of Object.entries(parsed)) {
      const allowed = reactionValues.includes(key) || speechCategories.includes(key) || key.startsWith("reaction:");
      if (allowed && typeof value === "number" && Number.isFinite(value)) state[key] = value;
    }
    return state;
  } catch {
    return {};
  }
}

function writeThrottleState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tempPath = `${path}.${process.pid}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, path);
  } catch {
    // Best effort only; throttling must never break hooks.
  }
}

export function sanitizeDebugError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/(?:[A-Za-z]:)?[\\/][^\s"']{2,}/g, "<path>").slice(0, 200);
}

// Resolves the optional OpenPets runtime packages. Returning a reason instead
// of throwing keeps the tool usable on hosts without the desktop app.
async function loadOptionalDependency(specifier) {
  try {
    return { module: await import(specifier), reason: null };
  } catch (error) {
    return {
      module: null,
      reason: `optional package ${specifier} is not installed (${sanitizeDebugError(error)})`,
    };
  }
}

export async function dispatchHookDecision(decision, options = {}) {
  if (!decision || !decision.reaction) {
    return { delivered: false, spoken: false, reason: "hook event needs no pet reaction" };
  }

  const now = options.now ?? Date.now();
  const throttlePath = options.throttlePath ?? getDefaultThrottlePath();
  const speechCooldown = decision.speechCategory === "permission" || decision.speechCategory === "question" ? permissionCooldownMs : speechCooldownMs;
  const wantsSpeech = Boolean(decision.speechCategory) && shouldSendThrottleKey(decision.speechCategory, speechCooldown, now, throttlePath);
  const wantsReaction = shouldSendThrottleKey(`reaction:${decision.reaction}`, reactionCooldownMs, now, throttlePath);
  if (!wantsSpeech && !wantsReaction) {
    return { delivered: false, spoken: false, throttled: true, reason: "cooldown still active for this reaction and speech category" };
  }

  const clientLoad = await loadOptionalDependency("@open-pets/client");
  if (!clientLoad.module || typeof clientLoad.module.createOpenPetsClient !== "function") {
    return { delivered: false, spoken: false, reason: clientLoad.reason || "@open-pets/client does not export createOpenPetsClient" };
  }

  let client;
  try {
    client = options.client ?? clientLoad.module.createOpenPetsClient({ connectTimeoutMs: 500, responseTimeoutMs: 500 });
  } catch (error) {
    return { delivered: false, spoken: false, reason: `OpenPets client could not be created: ${sanitizeDebugError(error)}` };
  }

  let lease;
  if (options.selectedPetId) {
    try {
      lease = await client.acquireLease({ requestedPetId: options.selectedPetId });
    } catch (error) {
      lease = undefined;
      void error;
    }
  }

  let message;
  if (wantsSpeech) {
    const eventsLoad = await loadOptionalDependency("@open-pets/agent-events");
    if (eventsLoad.module && typeof eventsLoad.module.pickHookSpeech === "function") {
      try {
        const picked = eventsLoad.module.pickHookSpeech(decision.speechCategory, options.random);
        message = typeof eventsLoad.module.validateHookSpeech === "function" ? eventsLoad.module.validateHookSpeech(picked) : picked;
      } catch (error) {
        message = undefined;
        void error;
      }
    }
  }

  try {
    if (message) {
      await client.say(message, { reaction: decision.reaction, leaseId: lease?.leaseId });
      return { delivered: true, spoken: true, message, leaseId: lease?.leaseId };
    }
    await client.react(decision.reaction, { leaseId: lease?.leaseId });
    return { delivered: true, spoken: false, leaseId: lease?.leaseId };
  } catch (error) {
    return { delivered: false, spoken: false, reason: `OpenPets client call failed: ${sanitizeDebugError(error)}` };
  }
}

function safeUid() {
  try {
    return String(userInfo().uid);
  } catch {
    return "user";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

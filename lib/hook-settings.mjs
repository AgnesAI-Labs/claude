// Claude Code hook settings management for OpenPets.
//
// Installs, inspects and removes the OpenPets lifecycle-hook entries in
// Claude Code's settings file (`~/.claude/settings.json` by default). Entries
// are identified by the `--openpets-managed` command marker so unrelated user
// hooks are never touched. Writes are atomic (temp file + rename) and are
// preceded by a backup of the previous file.
//
// The hook payload protocol (event names, marker flag) is external and stays
// exactly as Claude Code and the OpenPets CLI expect it.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";

import { validateOpenPetsPetArg } from "./claude-code.mjs";

export const openPetsHookMarker = "--openpets-managed";
export const claudeHookEvents = ["UserPromptSubmit", "PreToolUse", "PermissionRequest", "Notification", "Stop", "StopFailure"];

export const hookInstallStatuses = ["not_installed", "installed", "needs_update", "error"];

export function getClaudeUserSettingsPath() {
  return join(homedir(), ".claude", "settings.json");
}

export function createOpenPetsHookCommand(options = {}) {
  const petArgs = options.selectedPetId === undefined ? "" : ` --pet ${shellQuote(validateOpenPetsPetArg(options.selectedPetId))}`;
  if (options.cliPath !== undefined) {
    assertInstalledClaudeCliPath(options.cliPath);
    return `${shellQuote(options.nodeCommand ?? "node")} ${shellQuote(options.cliPath)} hook ${openPetsHookMarker}${petArgs}`;
  }
  return `npx -y @open-pets/claude hook ${openPetsHookMarker}${petArgs}`;
}

// The explicit CLI path feature exists so an app-bundled CLI can be used
// instead of the npx fallback. Only a regular, non-symlink, absolute file that
// lives at a `@open-pets/claude/dist/cli.js` location is accepted.
export function assertInstalledClaudeCliPath(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Claude hook CLI path must be absolute.");
  if (path.includes("\n") || path.includes("\r") || path.includes("\0")) throw new Error("Claude hook CLI path contains unsupported characters.");
  if (isTrueAsarPath(path)) throw new Error("Claude hook CLI path must be unpacked outside app.asar.");
  if (!path.endsWith(join("@open-pets", "claude", "dist", "cli.js"))) {
    throw new Error("Claude hook CLI path must point at @open-pets/claude/dist/cli.js.");
  }
  const linkStat = lstatSync(path);
  if (linkStat.isSymbolicLink()) throw new Error("Claude hook CLI path must not be a symlink.");
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error("Claude hook CLI path is not a regular file.");
}

export function createHookCommandEntry(options = {}) {
  return { type: "command", command: createOpenPetsHookCommand(options), timeout: 3, async: true, asyncRewake: false };
}

export function createOpenPetsHookSettingsPreview(options = {}) {
  const hooks = {};
  for (const event of claudeHookEvents) {
    hooks[event] = [{ hooks: [createHookCommandEntry(options)] }];
  }
  return { hooks };
}

export function doctorClaudeHooks(settingsPath = getClaudeUserSettingsPath(), options = {}) {
  const preview = createOpenPetsHookSettingsPreview(options);
  try {
    const settings = readClaudeSettings(settingsPath);
    const status = getHookInstallStatus(settings, options);
    return {
      status,
      settingsPath,
      exists: existsSync(settingsPath),
      valid: true,
      message: hookStatusMessage(status, options.selectedPetId),
      preview,
      asyncSupported: true,
    };
  } catch (error) {
    return {
      status: "error",
      settingsPath,
      exists: existsSync(settingsPath),
      valid: false,
      message: error instanceof Error ? error.message : "Claude hook settings are invalid.",
      preview,
      asyncSupported: true,
    };
  }
}

export function installClaudeHooks(settingsPath = getClaudeUserSettingsPath(), options = {}) {
  const settings = readClaudeSettings(settingsPath);
  const status = getHookInstallStatus(settings, options);
  if (status === "installed") return { ...doctorClaudeHooks(settingsPath, options), changed: false };
  const backupPath = backupSettings(settingsPath);
  const next = addOpenPetsHooks(removeOpenPetsHooks(settings), options);
  writeClaudeSettings(settingsPath, next);
  return { ...doctorClaudeHooks(settingsPath, options), backupPath, changed: true };
}

export function uninstallClaudeHooks(settingsPath = getClaudeUserSettingsPath()) {
  const settings = readClaudeSettings(settingsPath);
  const status = getHookInstallStatus(settings);
  if (status === "not_installed") return { ...doctorClaudeHooks(settingsPath), changed: false };
  const backupPath = backupSettings(settingsPath);
  const next = removeOpenPetsHooks(settings);
  writeClaudeSettings(settingsPath, next);
  return { ...doctorClaudeHooks(settingsPath), backupPath, changed: true };
}

export function addOpenPetsHooks(settings, options = {}) {
  const next = structuredClone(settings);
  assertSelectedHookEventsAreArrays(next);
  const hooks = isRecord(next.hooks) ? { ...next.hooks } : {};
  for (const event of claudeHookEvents) {
    const existing = Array.isArray(hooks[event]) ? hooks[event].filter((entry) => !containsOpenPetsHook(entry)) : [];
    hooks[event] = [...existing, { hooks: [createHookCommandEntry(options)] }];
  }
  next.hooks = hooks;
  return next;
}

export function removeOpenPetsHooks(settings) {
  const next = structuredClone(settings);
  if (!isRecord(next.hooks)) return next;
  assertSelectedHookEventsAreArrays(next);
  const hooks = { ...next.hooks };
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const cleaned = entries.map(removeOpenPetsHooksFromMatcher).filter((entry) => entry !== null);
    if (cleaned.length > 0) hooks[event] = cleaned;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

export function getHookInstallStatus(settings, options = {}) {
  if (settings.hooks !== undefined && !isRecord(settings.hooks)) throw new Error("Claude settings hooks field is not an object.");
  assertSelectedHookEventsAreArrays(settings);
  const hooks = isRecord(settings.hooks) ? settings.hooks : {};
  let foundAny = false;
  let staleManaged = false;
  for (const event of claudeHookEvents) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) return foundAny ? "needs_update" : "not_installed";
    const currentCount = entries.filter((entry) => containsCurrentOpenPetsHook(entry, options)).length;
    const managedCount = entries.filter((entry) => containsOpenPetsHook(entry)).length;
    if (managedCount > 0) foundAny = true;
    if (managedCount !== currentCount || currentCount > 1) staleManaged = true;
    if (currentCount !== 1) return foundAny ? "needs_update" : "not_installed";
    foundAny = true;
  }
  return staleManaged ? "needs_update" : "installed";
}

export function hookStatusMessage(status, selectedPetId) {
  const target = selectedPetId ? `Hook events target ${selectedPetId}.` : "Hook events target the default pet.";
  if (status === "installed") return `OpenPets Claude hooks are installed. ${target}`;
  if (status === "needs_update") return `OpenPets Claude hooks need update. ${target}`;
  if (status === "error") return "Claude hook settings are invalid.";
  return `OpenPets Claude hooks are not installed. ${target}`;
}

function containsCurrentOpenPetsHook(value, options) {
  if (!isRecord(value) || !Array.isArray(value.hooks)) return false;
  const command = createOpenPetsHookCommand(options);
  return value.hooks.some(
    (hook) => isRecord(hook) && hook.type === "command" && hook.command === command && hook.timeout === 3 && hook.async === true && hook.asyncRewake === false,
  );
}

function containsOpenPetsHook(value) {
  if (isRecord(value) && typeof value.command === "string" && value.command.includes(openPetsHookMarker)) return true;
  if (isRecord(value) && Array.isArray(value.hooks)) return value.hooks.some(containsOpenPetsHook);
  return false;
}

function removeOpenPetsHooksFromMatcher(value) {
  if (!isRecord(value) || !Array.isArray(value.hooks)) return containsOpenPetsHook(value) ? null : value;
  const hooks = value.hooks.filter((hook) => !containsOpenPetsHook(hook));
  if (hooks.length === 0) return null;
  return { ...value, hooks };
}

export function readClaudeSettings(path) {
  assertSafeSettingsPath(path);
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed) || Array.isArray(parsed)) throw new Error("Claude settings must be a JSON object.");
  if (parsed.hooks !== undefined && !isRecord(parsed.hooks)) throw new Error("Claude settings hooks field is not an object.");
  assertSelectedHookEventsAreArrays(parsed);
  return parsed;
}

function assertSelectedHookEventsAreArrays(settings) {
  if (!isRecord(settings.hooks)) return;
  for (const event of claudeHookEvents) {
    if (settings.hooks[event] !== undefined && !Array.isArray(settings.hooks[event])) {
      throw new Error(`Claude settings hooks.${event} must be an array.`);
    }
  }
}

function shellQuote(value) {
  if (/^[a-zA-Z0-9_@%+=:,./-]+$/.test(value)) return value;
  if (/[\r\n"]/.test(value) || value.includes("\0")) throw new Error("Claude hook path contains unsupported shell characters.");
  return `"${value.replaceAll("\\", "\\\\").replaceAll("$", "\\$").replaceAll("`", "\\`")}"`;
}

function writeClaudeSettings(path, settings) {
  assertSafeSettingsPath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tempPath, path);
}

function backupSettings(path) {
  if (!existsSync(path)) return undefined;
  assertSafeSettingsPath(path);
  const backupPath = `${path}.openpets-backup-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.json`;
  writeFileSync(backupPath, readFileSync(path), { mode: 0o600 });
  try {
    chmodSync(backupPath, 0o600);
  } catch {
    // Best effort only.
  }
  return backupPath;
}

function assertSafeSettingsPath(path) {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Claude settings path must be a regular file.");
}

function isTrueAsarPath(path) {
  return /app\.asar(?:$|[\\/])/.test(path) && !/app\.asar\.unpacked(?:$|[\\/])/.test(path);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

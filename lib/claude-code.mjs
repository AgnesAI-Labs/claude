// Claude Code MCP wiring for OpenPets.
//
// Mirrors the source package's `claude-code` module: it builds the exact
// `claude mcp add/remove` commands and the `mcpServers.openpets` block, and it
// parses `claude mcp list` / `claude mcp get` output so an operator can tell
// whether the host is already pointing at the OpenPets MCP server.
//
// Wire values (server name `openpets`, package `@open-pets/mcp`, the
// `--scope user` flag and `--pet <id>` argument) are part of the external
// Claude Code / OpenPets protocol and stay unchanged.

export const claudeMcpServerName = "openpets";
export const openPetsMcpPackageName = "@open-pets/mcp";

export function validateOpenPetsPetArg(value) {
  if (typeof value !== "string") throw new Error("Invalid OpenPets pet id.");
  const trimmed = value.trim();
  if (trimmed !== value || trimmed.length < 1) throw new Error("Invalid OpenPets pet id.");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmed)) throw new Error("Invalid OpenPets pet id.");
  return trimmed;
}

export function buildOpenPetsMcpArgs(selectedPetId) {
  if (selectedPetId === undefined) return ["-y", openPetsMcpPackageName];
  validateOpenPetsPetArg(selectedPetId);
  return ["-y", openPetsMcpPackageName, "--pet", selectedPetId];
}

export function buildOpenPetsMcpServerCommand(selectedPetId) {
  return { command: "npx", args: buildOpenPetsMcpArgs(selectedPetId) };
}

export function buildClaudeMcpPreview(selectedPetId) {
  const server = buildOpenPetsMcpServerCommand(selectedPetId);
  const add = {
    command: "claude",
    args: ["mcp", "add", "--scope", "user", claudeMcpServerName, "--", server.command, ...server.args],
  };
  return {
    add,
    remove: { command: "claude", args: ["mcp", "remove", "--scope", "user", claudeMcpServerName] },
    get: buildClaudeMcpGetCommand(),
    mcpJson: {
      mcpServers: {
        openpets: {
          type: "stdio",
          command: server.command,
          args: server.args,
        },
      },
    },
    displayCommand: formatCommandForDisplay(add),
  };
}

export function buildClaudeMcpGetCommand() {
  return { command: "claude", args: ["mcp", "get", claudeMcpServerName] };
}

export function formatCommandForDisplay(spec) {
  return [spec.command, ...spec.args].map(quoteArg).join(" ");
}

export function parseClaudeMcpListOutput(output) {
  const text = String(output ?? "");
  const normalized = text.toLowerCase();
  const present = /(^|\s|[•*-])openpets(\s|$|:|-)/m.test(normalized) || normalized.includes("openpets:");
  return { present, source: present ? "list" : "none", verified: false, matchesExpected: false };
}

export function parseClaudeMcpGetOutput(output, expectedPetId) {
  const text = String(output ?? "").trim();
  if (!text) return { present: false, source: "none", verified: false, matchesExpected: false };

  const expected = buildOpenPetsMcpServerCommand(expectedPetId);
  const parsed = tryParseJson(text);
  const jsonEntry = parsed ? extractJsonEntry(parsed) : null;
  if (jsonEntry) {
    const matchesExpected = jsonEntry.command === expected.command && arraysEqual(jsonEntry.args, expected.args);
    return { present: true, command: jsonEntry.command, args: jsonEntry.args, source: "get", verified: true, matchesExpected };
  }

  const command = extractTextCommand(text);
  const args = extractTextArgs(text);
  if (command && args) {
    const matchesExpected = command === expected.command && arraysEqual(args, expected.args);
    return { present: true, command, args, source: "get", verified: true, matchesExpected };
  }

  if (/openpets/i.test(text) || /@open-pets\/mcp/i.test(text)) {
    return { present: true, source: "get", verified: false, matchesExpected: false };
  }

  return { present: false, source: "none", verified: false, matchesExpected: false };
}

export function classifyClaudeMcpStatus(listOutput, getOutput, expectedPetId) {
  if (getOutput) {
    const parsedGet = parseClaudeMcpGetOutput(getOutput, expectedPetId);
    if (parsedGet.present) return parsedGet;
  }
  return parseClaudeMcpListOutput(listOutput);
}

function quoteArg(value) {
  if (/^[a-zA-Z0-9_@%+=:,./-]+$/.test(value)) return value;
  if (/[\r\n"]/.test(value) || value.includes("\0")) throw new Error("Command argument contains unsupported shell characters.");
  return `"${value.replaceAll("\\", "\\\\").replaceAll("$", "\\$").replaceAll("`", "\\`")}"`;
}

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractJsonEntry(value) {
  const record = isRecord(value) ? value : null;
  const maybeEntry =
    record && isRecord(record.mcpServers) && isRecord(record.mcpServers.openpets)
      ? record.mcpServers.openpets
      : record;
  if (!isRecord(maybeEntry) || typeof maybeEntry.command !== "string" || !Array.isArray(maybeEntry.args)) return null;
  if (!maybeEntry.args.every((arg) => typeof arg === "string")) return null;
  return { command: maybeEntry.command, args: maybeEntry.args };
}

function extractTextCommand(value) {
  const match = value.match(/(?:^|\n)\s*Command\s*:\s*([^\s\n]+)/i) ?? value.match(/(?:^|\n)\s*command\s+([^\s\n]+)/i);
  return match?.[1];
}

function extractTextArgs(value) {
  const jsonArgs = value.match(/(?:^|\n)\s*Args\s*:\s*(\[[^\n]+\])/i);
  if (jsonArgs?.[1]) {
    const parsed = tryParseJson(jsonArgs[1]);
    if (Array.isArray(parsed) && parsed.every((arg) => typeof arg === "string")) return parsed;
  }
  const textArgs = value.match(/(?:^|\n)\s*Args\s*:\s*(.+)$/im);
  if (!textArgs?.[1]) return undefined;
  return splitSimpleArgs(textArgs[1]);
}

function splitSimpleArgs(value) {
  const args = [];
  let current = "";
  let quote = null;
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) args.push(current);
  return args;
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

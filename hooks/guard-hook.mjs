#!/usr/bin/env node
// Antigravity PreToolUse safety guard for non-owner / group QQ bridge conversations.
// Follows the official Antigravity PreToolUse contract:
//   Input:  { conversationId, toolCall: { id, name, args }, ... }
//   Output: { decision: "allow" | "deny", reason?: string }
// Normal user coding conversations and owner-only DMs always return { decision: "allow" }.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA_DIR = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "sidecar_data",
  "hepcat-bot",
  "gateway",
  "data",
);
const RESTRICTED_FILE = path.join(DATA_DIR, "restricted-sessions.json");
const MOUNT_VERIFIED_FILE = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "sidecar_data",
  "hepcat-bot",
  "cat-workspace",
  ".mount-verified",
);
const MEDIA_DIR_NORM = path.join(DATA_DIR, "media").replace(/\\/g, "/").toLowerCase();
const TEMP_MEDIA_DIR_NORM = path.join(os.tmpdir(), "hepcat-media").replace(/\\/g, "/").toLowerCase();

const BLOCKED_QQ_TOOLS = new Set([
  "qq_group_admin",
  "qq_config_update",
  "qq_snowluma_start",
  "qq_snowluma_stop",
  "qq_snowluma_autoconfig",
]);

function respond(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function isRestrictedConversation(convId) {
  if (!convId || !fs.existsSync(RESTRICTED_FILE)) return false;
  try {
    const raw = fs.readFileSync(RESTRICTED_FILE, "utf8").replace(/^\uFEFF/, "");
    const map = JSON.parse(raw);
    return Boolean(map && typeof map === "object" && map[String(convId)]);
  } catch {
    return false;
  }
}

function extractShortToolName(name) {
  const prefixes = [
    "mcp_hepcat-bot_hepcat_",
    "mcp__hepcat-bot_hepcat__",
    "mcp_hepcat_",
    "mcp__hepcat__",
  ];
  for (const p of prefixes) {
    if (name.startsWith(p)) return name.slice(p.length);
  }
  if (name.startsWith("qq_") || name.startsWith("hepcat_")) return name;
  return "";
}

function isAllowedInRestrictedSession(toolName, toolArgs) {
  const name = String(toolName || "").trim();
  if (name === "search_web") return true;

  if (name === "call_mcp_tool") {
    const server = String(toolArgs?.ServerName || toolArgs?.serverName || toolArgs?.server_name || "");
    const tname = String(toolArgs?.ToolName || toolArgs?.toolName || toolArgs?.tool_name || "");
    if ((server === "hepcat-bot_hepcat" || server === "hepcat") && !BLOCKED_QQ_TOOLS.has(tname)) {
      return true;
    }
    return false;
  }

  const shortName = extractShortToolName(name);
  if (shortName) {
    return !BLOCKED_QQ_TOOLS.has(shortName);
  }

  if (name === "read_file" || name === "view_file") {
    const rawPath = String(toolArgs?.Path || toolArgs?.path || toolArgs?.AbsolutePath || "").trim();
    if (!rawPath) return false;
    const p = path.resolve(rawPath).replace(/\\/g, "/").toLowerCase();
    if (p.includes("/.gemini/antigravity/mcp/hepcat-bot_hepcat/") || p.includes("/.gemini/antigravity/mcp/hepcat/")) {
      return true;
    }
    if (p.startsWith(`${MEDIA_DIR_NORM}/`) || p.startsWith(`${TEMP_MEDIA_DIR_NORM}/`)) {
      return true;
    }
    return false;
  }

  return false;
}

try {
  // Record once that cat-workspace/.agents/hooks.json is actively loaded by Antigravity.
  try {
    if (!fs.existsSync(MOUNT_VERIFIED_FILE)) {
      fs.mkdirSync(path.dirname(MOUNT_VERIFIED_FILE), { recursive: true });
      fs.writeFileSync(MOUNT_VERIFIED_FILE, `${new Date().toISOString()}\n`, "utf8");
    }
  } catch {}
  const raw = await readStdin();
  let payload = null;
  try {
    payload = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    payload = null;
  }

  const convId = payload?.conversationId || payload?.conversation_id || payload?.session_id || "";
  if (!isRestrictedConversation(convId)) {
    respond({ decision: "allow" });
  }

  const toolName = payload?.toolCall?.name || payload?.tool_name || payload?.toolName || "";
  const toolArgs = payload?.toolCall?.args || payload?.tool_input || payload?.toolInput || {};

  if (isAllowedInRestrictedSession(toolName, toolArgs)) {
    respond({ decision: "allow" });
  }

  respond({
    decision: "deny",
    reason: `Blocked '${toolName}' in non-owner QQ bridge session (${convId}).`,
  });
} catch {
  respond({ decision: "allow" });
}

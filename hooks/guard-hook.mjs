#!/usr/bin/env node
// Antigravity PreToolUse safety guard for QQ bridge conversations.
// Follows the official Antigravity PreToolUse contract:
//   Input:  { conversationId, toolCall: { id, name, args }, ... }
//   Output: { decision: "allow" | "deny", reason?: string }
// Owner private chats get coding + phone control tools guarded by anti-brick rules;
// group and non-owner sessions stay sandboxed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SIDECAR_DIR = path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", "hepcat-bot");
const DATA_DIRS = [
  process.env.HEPCAT_DATA_DIR,
  path.join(os.homedir(), ".hepcat-bot", "data"),
  path.join(SIDECAR_DIR, "gateway", "data"),
].filter(Boolean);
const WORKSPACE_DIR = path.join(SIDECAR_DIR, "cat-workspace");
const MOUNT_VERIFIED_FILE = path.join(WORKSPACE_DIR, ".mount-verified");
const WORKSPACE_DIR_NORM = WORKSPACE_DIR.replace(/\\/g, "/").toLowerCase();
const MEDIA_DIR_NORMS = DATA_DIRS.map((d) => path.join(d, "media").replace(/\\/g, "/").toLowerCase());
const TEMP_MEDIA_DIR_NORM = path.join(os.tmpdir(), "hepcat-media").replace(/\\/g, "/").toLowerCase();

const BLOCKED_QQ_TOOLS = new Set([
  "qq_group_admin",
  "qq_config_update",
  "qq_snowluma_start",
  "qq_snowluma_stop",
  "qq_snowluma_autoconfig",
  "qq_persona_save",
  "qq_persona_delete",
  "qq_persona_wall_delete",
  "qq_persona_wall_reset",
]);

const PROTECTED_WRITE_PREFIXES = [
  "/data/adb",
  "/system",
  "/system_ext",
  "/vendor",
  "/vendor_dlkm",
  "/product",
  "/odm",
  "/odm_dlkm",
  "/apex",
  "/bootstrap-apex",
  "/boot",
  "/metadata",
  "/linkerconfig",
  "/my_bigball",
  "/my_carrier",
  "/my_company",
  "/my_engineering",
  "/my_heytap",
  "/my_manifest",
  "/my_preload",
  "/my_product",
  "/my_region",
  "/my_stock",
  "/mnt/vendor",
  "/dev/block",
  "/dev/mtd",
];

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

function readSessionMap(fileName) {
  const merged = {};
  for (const dir of DATA_DIRS) {
    const file = path.join(dir, fileName);
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const map = JSON.parse(raw);
      if (map && typeof map === "object") Object.assign(merged, map);
    } catch {}
  }
  return merged;
}

function isOwnerConversation(convId) {
  return Boolean(convId) && Boolean(readSessionMap("owner-sessions.json")[String(convId)]);
}

function isRestrictedConversation(convId) {
  return Boolean(convId) && Boolean(readSessionMap("restricted-sessions.json")[String(convId)]);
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

function normalizePosix(raw) {
  const s = String(raw || "").trim().replace(/\\/g, "/");
  if (!s) return "";
  return path.posix.normalize(s).toLowerCase();
}

function isProtectedWritePath(rawPath) {
  const p = normalizePosix(rawPath);
  if (!p) return false;
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    if (p === prefix || p.startsWith(`${prefix}/`)) return prefix;
  }
  if (/^\/dev\/(mmcblk|sd[a-z]|nvme|loop|mtd)/.test(p)) return p;
  return "";
}

function checkCommandAntiBrick(cmd) {
  const raw = String(cmd || "");
  if (!raw.trim()) return "";
  const compact = raw.replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim();
  const lower = compact.toLowerCase();

  const hardRules = [
    { re: /\bdd\b.*\bof\s*=/i, reason: "dd with of= is blocked by anti-brick guardrail." },
    { re: /\b(mkfs(\.\w+)?|mke2fs|wipefs|fdisk|gdisk|sgdisk|parted|sfdisk|blkdiscard|flash_image|fastboot)\b/i, reason: "disk/partition formatting or flashing command is blocked." },
    { re: /\/dev\/(block|mtd|mmcblk|nvme|sd[a-z])/i, reason: "direct access to block/flash devices is blocked." },
    { re: /\bmount\b.*\bremount\b.*\brw\b/i, reason: "remounting read-only partitions rw is blocked." },
    { re: /\bsetenforce\s+0\b/i, reason: "disabling SELinux is blocked." },
    { re: /\breboot\s+(bootloader|recovery|edl|fastboot)\b/i, reason: "rebooting into bootloader/recovery/edl is blocked." },
    { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bomb pattern is blocked." },
    { re: /\brm\b\s+-[^\n;]*[rf][^\n;]*\s+(\/(\*|\s|;|$)|\/data\/?(\*|\s|;|\/data|\/adb|\/local\/dsh)|\/sdcard\/?(\*|\s|;|$)|\/system\b|\/vendor\b|\/product\b|\/opt(\s|;|$)|\/root(\s|;|$)|\/etc(\s|;|$)|\/usr(\s|;|$)|\/var(\s|;|$))/i, reason: "destructive recursive delete on root or critical directory is blocked." },
  ];
  for (const r of hardRules) {
    if (r.re.test(compact)) return r.reason;
  }

  const mutatingVerb = /\b(rm|rmdir|mv|cp|install|chmod|chown|chgrp|ln|truncate|unlink|shred|sed\s+-i|tee|touch|mkdir|dd|mkfs|python|python3|node|perl|ruby|busybox)\b|>>?|<<</i;
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pathRe = new RegExp(`(^|[\\s"'=;])${escaped}([/\\s"'*;]|$)`, "i");
    if (pathRe.test(lower) && mutatingVerb.test(lower)) {
      return `mutating/scripted access to protected path '${prefix}' is blocked by anti-brick guardrail.`;
    }
  }
  return "";
}

function checkAntiBrickGuard(toolName, toolArgs) {
  const name = String(toolName || "").trim();
  if (name === "run_command" || name === "bash" || name === "sh") {
    const cmd = toolArgs?.CommandLine || toolArgs?.command || toolArgs?.cmd || "";
    return checkCommandAntiBrick(cmd);
  }
  if (name === "mcp_agy-fast_fast_run_checks" || name === "run_checks") {
    const cmds = Array.isArray(toolArgs?.commands) ? toolArgs.commands : [];
    for (const c of cmds) {
      const reason = checkCommandAntiBrick(c?.command || "");
      if (reason) return reason;
    }
  }
  if (
    name === "write_file" ||
    name === "edit_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content"
  ) {
    const p = toolArgs?.Path || toolArgs?.path || toolArgs?.TargetFile || toolArgs?.AbsolutePath || "";
    const hit = isProtectedWritePath(p);
    if (hit) return `writing to protected path '${hit}' is blocked by anti-brick guardrail.`;
  }
  if (name === "mcp_agy-fast_fast_apply_edits" || name === "apply_edits") {
    const edits = Array.isArray(toolArgs?.edits) ? toolArgs.edits : [];
    for (const e of edits) {
      const hit = isProtectedWritePath(e?.path || "");
      if (hit) return `writing to protected path '${hit}' is blocked by anti-brick guardrail.`;
    }
    if (toolArgs?.verify) {
      const reason = checkCommandAntiBrick(toolArgs.verify);
      if (reason) return reason;
    }
  }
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
    let resolved = path.resolve(rawPath);
    try {
      if (fs.existsSync(resolved)) resolved = fs.realpathSync(resolved);
    } catch {}
    const p = resolved.replace(/\\/g, "/").toLowerCase();
    if (p.includes("/.gemini/antigravity/mcp/hepcat-bot_hepcat/") || p.includes("/.gemini/antigravity/mcp/hepcat/")) {
      return true;
    }
    if (MEDIA_DIR_NORMS.some((m) => p.startsWith(`${m}/`)) || p.startsWith(`${TEMP_MEDIA_DIR_NORM}/`)) {
      return true;
    }
    if (p === WORKSPACE_DIR_NORM || p.startsWith(`${WORKSPACE_DIR_NORM}/`)) {
      return true;
    }
    return false;
  }

  return false;
}

let convId = "";
let toolName = "";
let toolArgs = {};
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

  convId = payload?.conversationId || payload?.conversation_id || payload?.session_id || "";
  toolName = payload?.toolCall?.name || payload?.tool_name || payload?.toolName || "";
  toolArgs = payload?.toolCall?.args || payload?.tool_input || payload?.toolInput || {};

  // Check restricted scope FIRST so a stale owner entry in another data dir can never escalate privileges.
  if (isRestrictedConversation(convId)) {
    if (isAllowedInRestrictedSession(toolName, toolArgs)) {
      const restrictedBrickReason = checkAntiBrickGuard(toolName, toolArgs);
      if (restrictedBrickReason) {
        respond({
          decision: "deny",
          reason: `Anti-brick guardrail blocked '${toolName}': ${restrictedBrickReason}`,
        });
      }
      respond({ decision: "allow" });
    }
    respond({
      decision: "deny",
      reason: `Blocked '${toolName}' in non-owner QQ bridge session (${convId}).`,
    });
  }

  if (isOwnerConversation(convId)) {
    const wrappedTool = String(toolArgs?.ToolName || toolArgs?.toolName || toolArgs?.tool_name || "").trim();
    const shortName = extractShortToolName(toolName) || String(toolName || "").trim();
    if (BLOCKED_QQ_TOOLS.has(shortName) || (wrappedTool && BLOCKED_QQ_TOOLS.has(wrappedTool))) {
      respond({
        decision: "deny",
        reason: `'${toolName}' stays disabled in QQ bridge sessions, even for the owner.`,
      });
    }
    const brickReason = checkAntiBrickGuard(toolName, toolArgs);
    if (brickReason) {
      respond({
        decision: "deny",
        reason: `Anti-brick guardrail blocked '${toolName}': ${brickReason}`,
      });
    }
    respond({ decision: "allow" });
  }

  const fallbackBrickReason = checkAntiBrickGuard(toolName, toolArgs);
  if (fallbackBrickReason) {
    respond({
      decision: "deny",
      reason: `Anti-brick guardrail blocked '${toolName}': ${fallbackBrickReason}`,
    });
  }

  respond({ decision: "allow" });
} catch {
  try {
    if (convId && isRestrictedConversation(convId)) {
      respond({ decision: "deny", reason: `Safety guard error in restricted session (${convId}); denied fail-closed.` });
    }
    const fallbackBrickReason = checkAntiBrickGuard(toolName, toolArgs);
    if (fallbackBrickReason) {
      respond({
        decision: "deny",
        reason: `Anti-brick guardrail blocked '${toolName}': ${fallbackBrickReason}`,
      });
    }
  } catch {
    respond({ decision: "deny", reason: "Safety guard internal error; denied fail-closed." });
  }
  respond({ decision: "allow" });
}

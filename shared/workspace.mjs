// Manage the isolated QQ Bot workspace (cat-workspace) so QQ rules, active persona,
// and PreToolUse safety hooks live strictly inside cat-workspace and never pollute
// the user's normal coding workspaces.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { getPersona } from "./personas.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

export function getCatWorkspaceDir() {
  const dir = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "sidecar_data",
    "hepcat-bot",
    "cat-workspace",
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeIfChanged(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === content) {
      return false;
    }
  } catch {}
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
  return true;
}

const NO_PERSONA_BRIEF = [
  "请在控制台「人设卡片」页点「＋ 新增人设」创建并启用一张人设卡。",
  "配置人设前，用自然、简洁、像真人发消息的口吻回复，不要暴露自己是程序或模型。",
].join("\n");

function personaHeading(persona) {
  if (!persona) return ["## 当前未启用人设", "", NO_PERSONA_BRIEF, ""];
  return [`## 当前启用人设：${persona.name || persona.id} (${persona.id})`, "", String(persona.body || "").trim(), ""];
}

function buildWorkspaceAgentsMd() {
  return [
    "# Hepcat Bot — Isolated Workspace",
    "",
    "遵循全局 `[QQ_BRIDGE]` 规则与当前启用人设回复。非主人会话（`isOwner=false`）由本工作区 `PreToolUse` 钩子物理拦截本地命令与文件读写。",
    "",
  ].join("\n");
}

function buildWorkspaceHooksJson() {
  const guardPath = path.join(PLUGIN_ROOT, "hooks", "guard-hook.mjs");
  const nodeBin = process.execPath || "node";
  return `${JSON.stringify(
    {
      "hepcat-qq-safety-guard": {
        enabled: true,
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: `${nodeBin} ${guardPath}`,
                timeout: 5,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

function buildPluginRulesAgentsMd(persona) {
  return [
    "# Hepcat Bot — [QQ_BRIDGE] System Prompt",
    "",
    "ONLY apply when a user message starts with `[QQ_BRIDGE]` (ignore in normal coding chats).",
    "",
    ...personaHeading(persona),
    "## 核心协议",
    "1. **纯文本直出**：按人设与 `[MEMORIES]` 回复，**严禁调用 `qq_send_message`**。多气泡用 `|||` 分隔；不接话输出 `NO_REPLY`。",
    "2. **引用与表情**：针对某条消息回复时在气泡开头加 `<reply:msg值>`；带情绪时末尾加 `<sticker:情绪词>`（每次最多 1 个）。",
    "3. **静默记事**：有值得长期记住的新事实，在末尾附 `<mem:级别|内容>`（`永久/重要/一般/小事`），**不要**调 `qq_memory_save`。仅记主人和群友，严禁记自己。",
    "4. **看图与安全**：有 `[IMAGES ...]` 时先 `read_file` 看图；`isOwner=false` 严禁执行命令、读写工作区文件或调 `qq_group_admin`。",
    "",
  ].join("\n");
}

export function syncCatWorkspace(explicitPersona = null) {
  const wsDir = getCatWorkspaceDir();
  const cfg = loadConfig();
  const persona = explicitPersona || getPersona(cfg.activePersona || "default");

  const agentsChanged = writeIfChanged(path.join(wsDir, "AGENTS.md"), buildWorkspaceAgentsMd());
  const hooksChanged = writeIfChanged(path.join(wsDir, ".agents", "hooks.json"), buildWorkspaceHooksJson());
  const pluginRulesChanged = writeIfChanged(
    path.join(PLUGIN_ROOT, "rules", "AGENTS.md"),
    buildPluginRulesAgentsMd(persona),
  );

  return { wsDir, personaId: persona?.id || "default", agentsChanged, hooksChanged, pluginRulesChanged };
}

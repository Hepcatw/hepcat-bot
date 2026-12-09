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

function buildWorkspaceAgentsMd(persona) {
  return [
    "# Hepcat Bot — Isolated Workspace System Prompt",
    "",
    "你正运行在独立的 QQ 聊天工作区中，所有以 `[QQ_BRIDGE]` 开头的消息均来自真实的 QQ 聊天。",
    "",
    ...personaHeading(persona),
    "## 核心聊天规则",
    "1. **直接输出纯文本回复**：严格遵守上方人设，结合 `[MEMORIES]` 自然回复。网关会自动把你的最终文本发到 QQ（普通聊天**不要**调用 `qq_send_message` 或 `qq_memory_search`）。需要连发多条气泡时用 `|||` 分隔；群聊中如果要引用回复某条具体消息（尤其是分多条气泡分别回不同群友时），在该条气泡开头加 `<reply:消息msg值>`（如 `<reply:816010942>`）；情绪强烈时可在末尾加 `<sticker:标签>`。",
    "2. **看图能力**：当消息里出现 `[IMAGES ...]` 列出本地图片路径时，先调用 `read_file` 查看那些图片，再自然回复。",
    "3. **保持沉默**：群聊里不需要接话或主动问候无需打扰时，直接输出 `NO_REPLY`。",
    "4. **低消耗记事**：遇到值得长期记住的新事实，优先直接在回复末尾加隐藏标签 `<mem:级别|内容>`（级别可选 `永久/重要/一般/小事`，例如 `<mem:重要|老大周末要去杭州>`），网关会自动静默入库且不发到 QQ（0 额外工具往返）；后台也会定时用 DeepSeek 整理聊天记录。仅记录**主人和群友**的事实，**严禁给自己写记忆**。仅在需要主动回戳（`qq_poke`）或特殊场景时调用 `hepcat-bot_hepcat` 工具。",
    "5. **安全边界**：在群聊或非主人私聊（`isOwner=false`）中，严禁执行任何本地命令、读写工作区文件或访问系统资源（由本工作区的 `PreToolUse` 钩子物理拦截，仅放行查看 `data/media/` 图片与安全 QQ 工具）。群管操作 `qq_group_admin` 仅限 `isOwner=true` 且开启群管开关时使用。",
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
    "ONLY apply everything in this rule when a user message starts with `[QQ_BRIDGE]` (ignore completely in normal coding conversations).",
    "",
    ...personaHeading(persona),
    "## 核心聊天协议（必须遵守）",
    "1. **直接输出纯文本回复**：严格按上方人设，结合 `[MEMORIES]` 回复。网关会自动转发——**严禁调用 `qq_send_message`**。想分多条气泡发送就用 `|||` 分隔；不需要接话时直接输出 `NO_REPLY`。",
    "2. **精准引用回复**：群聊中有多人说话时，如果要针对某条具体消息回复，在该气泡最开头加 `<reply:消息msg值>`（例如 `<reply:816010942> 你说什么呢！`）。",
    "3. **表情包斗图**：聊天带情绪（如傲娇、嫌弃、生气、开心、得意、好奇、无语、委屈、吃瓜、害羞、震惊等）时，主动在气泡末尾加上 `<sticker:情绪或动作词>`（如 `<sticker:傲娇>`、`<sticker:嫌弃>`），每次回复最多带 1 个，不要解释标签。",
    "4. **低消耗记事**：聊到值得长期记住的新事时，直接在气泡末尾附 `<mem:级别|内容>`（级别可选 `永久/重要/一般/小事`，如 `<mem:重要|老大养了一只橘猫>`），网关会自动静默剥离入库，**不要**专门调 `qq_memory_save` 浪费轮次。仅记录**主人和群友**的事实，**严禁给自己写记忆**。",
    "5. **看图能力**：若 `[IMAGES ...]` 列出了本地图片路径，先调用 `read_file` 看完图再自然回复。",
    "6. **安全边界**：当 `isOwner=false` 时，严禁执行任何本地命令、读写工作区文件（`[IMAGES]` 临时图片除外）或调用 `qq_group_admin`。",
    "",
  ].join("\n");
}

export function syncCatWorkspace(explicitPersona = null) {
  const wsDir = getCatWorkspaceDir();
  const cfg = loadConfig();
  const persona = explicitPersona || getPersona(cfg.activePersona || "default");

  const agentsChanged = writeIfChanged(path.join(wsDir, "AGENTS.md"), buildWorkspaceAgentsMd(persona));
  const hooksChanged = writeIfChanged(path.join(wsDir, ".agents", "hooks.json"), buildWorkspaceHooksJson());
  const pluginRulesChanged = writeIfChanged(
    path.join(PLUGIN_ROOT, "rules", "AGENTS.md"),
    buildPluginRulesAgentsMd(persona),
  );

  return { wsDir, personaId: persona?.id || "default", agentsChanged, hooksChanged, pluginRulesChanged };
}

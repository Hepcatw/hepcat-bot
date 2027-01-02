import { runBackgroundPrompt } from "./background-usage.mjs";
// Ephemeral media-bypass analyzer: watches full original videos / heavy audio / multi-image bursts
// in an isolated low-tier temporary ACP session, extracts a high-fidelity structured text summary,
// and injects only the text summary + local file paths into the persistent main session so heavy
// media blobs never permanently parasitize subsequent turns.

import fs from "node:fs";

// Thresholds calibrated against real ACP token_usage (~9.4k equiv-input fixed bypass tax vs ~1.9x main-session
// parasitic tax over ~10 remaining turns at ~86.6% cache hit => break-even at ~5,000 media tokens):
// - Video (~300 tok/s): >=1.5 MB (~15-20s+) or >=2 videos
// - Audio (~32 tok/s): >=2.0 MB (~2.5-3m+)
// - Images (~258-1120 tok/img regardless of file MB): >=6 images in one burst
const VIDEO_BYPASS_MIN_BYTES = 1500 * 1024;
const AUDIO_BYPASS_MIN_BYTES = 2000 * 1024;
const MULTI_IMAGE_BYPASS_MIN_COUNT = 6;
const SINGLE_IMAGE_BYPASS_MIN_BYTES = 4 * 1024 * 1024;

function fileBytesOf(entry) {
  if (!entry) return 0;
  if (typeof entry === "object" && Number.isFinite(Number(entry.sizeBytes)) && Number(entry.sizeBytes) > 0) {
    return Number(entry.sizeBytes);
  }
  const p = typeof entry === "string" ? entry : entry.path;
  if (!p) return 0;
  try {
    const st = fs.statSync(p);
    if (st.isFile()) return st.size;
  } catch {}
  return 0;
}

function sumFileBytes(paths = []) {
  let total = 0;
  for (const p of paths || []) {
    total += fileBytesOf(p);
  }
  return total;
}

function maxFileBytes(paths = []) {
  let max = 0;
  for (const p of paths || []) {
    const sz = fileBytesOf(p);
    if (sz > max) max = sz;
  }
  return max;
}

export function shouldUseMediaBypass({
  videoPaths = [],
  audioPaths = [],
  imagePaths = [],
  isEphemeralTurn = false,
  useAcp = false,
} = {}) {
  if (!useAcp || isEphemeralTurn) return false;
  if (Array.isArray(videoPaths) && videoPaths.length > 0) {
    if (videoPaths.length >= 2 || sumFileBytes(videoPaths) >= VIDEO_BYPASS_MIN_BYTES) return true;
  }
  if (Array.isArray(audioPaths) && audioPaths.length > 0) {
    if (sumFileBytes(audioPaths) >= AUDIO_BYPASS_MIN_BYTES) return true;
  }
  if (Array.isArray(imagePaths) && imagePaths.length > 0) {
    if (imagePaths.length >= MULTI_IMAGE_BYPASS_MIN_COUNT || maxFileBytes(imagePaths) > SINGLE_IMAGE_BYPASS_MIN_BYTES) {
      return true;
    }
  }
  return false;
}

export function buildMediaBypassPrompt(userHint = "") {
  const cleanHint = String(userHint || "").replace(/\s+/g, " ").trim().slice(0, 240);
  const lines = [
    "你是多媒体信息提取助手。请完整观看/聆听随本消息附带的原始视频/图片/语音，输出一份高保真中文结构化摘要，供主对话后续回答使用：",
    "1. 核心主题与场景（画面里发生了什么/谁在说什么）；",
    "2. 关键文字与细节（画面标题、字幕、OCR 文字、人名、品牌、地点、薪资/价格/数字等，务必如实摘录，绝不编造）；",
    "3. 语音/旁白要点（如有对话或解说，概括核心内容和态度）；",
    "4. ≤420 字，高信息密度、纯文本直出，简单内容几句话说完即可，不要注水、寒暄或角色扮演。",
  ];
  if (cleanHint) {
    lines.push(`用户本轮提问/附言（重点关注与此相关的细节）：${cleanHint}`);
  }
  return lines.join("\n");
}

export async function summarizeMediaInEphemeralSession({
  acp,
  cleanupOldConversation,
  cwd,
  model,
  videoPaths = [],
  audioPaths = [],
  imagePaths = [],
  userHint = "",
  recordTokenUsage = null,
  botId = undefined,
  chatKey = "global",
  isAborted = null,
  onSession = null,
  log = () => {},
} = {}) {
  if (!acp) return { ok: false, reason: "no_acp" };
  if (isAborted?.()) return { ok:false, reason:"aborted" };
  const startedAt = Date.now();
  const promptText = buildMediaBypassPrompt(userHint);
  try {
    const reply = await runBackgroundPrompt(acp, async (sid) => {
      if (typeof onSession === "function") {
        try { onSession(sid, acp); } catch {}
      }
      try {
        return await acp.prompt(sid, promptText, {
          timeoutMs: 90000,
          model,
          isBackground: true,
          isAborted,
          images: imagePaths,
          videos: videoPaths,
          audios: audioPaths,
        });
      } finally {
        if (typeof onSession === "function") {
          try { onSession(null, acp); } catch {}
        }
      }
    }, {
      skipBusy:true, isAborted, cleanupOldConversation,
      sessionOptions:{cwd,mcpServers:[],model,isBackground:true},
    });
    const dur = Number(reply?.durationMs) || (Date.now() - startedAt);
    if (typeof recordTokenUsage === "function") {
      const u = reply?.usage;
      if (u && u.totalTokens > 0) {
        recordTokenUsage({
          chatKey,
          ...(botId !== undefined ? { botId } : {}),
          model: reply?.effectiveModel || (reply?.modelSwitchFailed ? "unknown" : model),
          backend: "acp",
          source: "media_bypass",
          isSilent: false,
          inputTokens: u.inputTokens,
          cachedReadTokens: u.cachedReadTokens,
          cachedWriteTokens: u.cachedWriteTokens,
          outputTokens: u.outputTokens,
          thoughtTokens: u.thoughtTokens,
          totalTokens: u.totalTokens,
          estimated: false,
          durationMs: dur,
        });
      }
    }
    // A streamed timeout can carry text with timedOut=false. Only a completed
    // analysis may replace the original attachments in the foreground turn.
    if (reply?.modelSwitchFailed || reply?.requestSent === false) return { ok:false, reason:"model_unavailable" };
    if (reply?.timedOut) return { ok:false, reason:"timeout" };
    if (reply?.truncated) return { ok:false, reason:"truncated" };
    if (reply?.aborted || reply?.cancelled || reply?.canceled || isAborted?.()) return { ok:false, reason:"aborted" };
    const summary = typeof reply?.text === "string" ? reply.text.trim() : "";
    if (!summary || /^NO_REPLY\b/i.test(summary)) return { ok:false, reason:"empty_summary" };
    const allPaths = [...videoPaths, ...audioPaths, ...imagePaths].filter(Boolean);
    log(`Media bypass analyzed ${allPaths.length} file(s) for ${chatKey} in ${dur}ms (${summary.length} chars, model=${reply?.effectiveModel || model})`);
    return { ok: true, summary, mediaPaths: allPaths };
  } catch (err) {
    log(`Media bypass failed for ${chatKey}, falling back to inline:`, err?.message || String(err));
    return { ok: false, reason: err?.message || String(err) };
  }
}

export function formatMediaBypassBlock(summary, mediaPaths = [], { allowReadFile = false, needHeavyOwnerAgent = false } = {}) {
  const clean = String(summary || "").trim();
  if (!clean) return "";
  const lines = [
    "[MEDIA_SUMMARY 独立视觉/听觉会话已完整解析原始媒体，请直接基于此回复]",
    clean,
  ];
  if ((allowReadFile || needHeavyOwnerAgent) && Array.isArray(mediaPaths) && mediaPaths.length > 0) {
    lines.push(`原文件本地路径（保留24h，仅当需二次核对极细微画面时才 read_file）：${mediaPaths.join(", ")}`);
  }
  return lines.join("\n");
}

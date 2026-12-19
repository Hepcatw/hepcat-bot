import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AcpClient, MAX_INLINE_VIDEO_BYTES } from "../../shared/acp-client.mjs";
import { getDataDir, loadConfig, MODEL_PLACEHOLDER_MAP, normalizeModelFamily, resolveModelId, resolveOneBotConnection, saveConfig } from "../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../shared/md-to-plain.mjs";
import { downloadInboundImages, downloadInboundVideos } from "../../shared/media.mjs";
import {
  appendChatLog,
  deleteChatSession,
  estimateTokensRough,
  forgetMemoriesByQuery,
  getChatSession,
  getRecentChatLog,
  getTokenUsageStats,
  getUserProfile,
  isSelfMemoryCandidate,
  parseMemoryCommand,
  purgeChatLogMessages,
  recordTokenUsage,
  runWeeklyChatLogClearIfDue,
  saveMemory,
  searchMemories,
  searchMemoriesHybrid,
  touchMemories,
  syncPendingMemoryEmbeddings,
  listMemories,
  setNoMemoryUser,
  upsertChatSession,
  getLastChatContextTokens,
} from "../../shared/memory.mjs";
import {
  buildImageSegment,
  buildMessageSegments,
  extractAnyImagesFromEvent,
  extractEventTextAndMentions,
  getForwardMsg,
  getImageInfo,
  getLoginInfo,
  getMsg,
  sendGroupMsg,
  sendPoke,
  sendPrivateForwardMsg,
  sendPrivateMsg,
  setMsgEmojiLike,
} from "../../shared/onebot.mjs";
import { sendFormattedQQMessage, stripInlineMemoryTags } from "../../shared/outbound.mjs";
import { isMemoryDistillReady, runMemoryDistillCycle } from "../../shared/memory-distiller.mjs";
import {
  buildCountdownReport,
  buildMorningBrief,
  classifyThinkingTier,
  fetchOpenMeteoWeather,
  shouldChimeInWithDeepSeek,
} from "../../shared/local-extras.mjs";
import { listAvailableStickerTags, pickStickerByTag, stealStickerFromUrl, summarizeCustomStickerTags } from "../../shared/stickers.mjs";
import { getPersona } from "../../shared/personas.mjs";
import {
  auditWithDeepSeek,
  blockUser,
  checkInboundSafety,
  ensureLocalAuditProxy,
  triggerLocalAuditProxyAuthCheck,
  isBlockedUser,
  isSafetyAuditReady,
  listBlockedUsers,
  unblockUser,
} from "../../shared/safety-guard.mjs";
import { getCatWorkspaceDir, syncCatWorkspace } from "../../shared/workspace.mjs";

const execFileAsync = promisify(execFile);
const __gatewayDir = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__gatewayDir, "..", "..");

let ownerAcpClient = null;
let chatAcpClient = null;
function resolveAgyBinary() {
  const fromEnv = (process.env.HEPCAT_AGY_BIN || "").trim();
  if (fromEnv) return fromEnv;
  const candidates = [
    "/usr/local/bin/agy",
    path.join(os.homedir(), ".local", "bin", "agy"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "agy";
}

function isAcpBackend(cfg = null) {
  const envMode = (process.env.HEPCAT_BACKEND || "").trim().toLowerCase();
  if (envMode === "acp") return true;
  if (envMode === "agentapi") return false;
  const cfgMode = String(cfg?.agentBackend || "auto").trim().toLowerCase();
  if (cfgMode === "acp") return true;
  if (cfgMode === "agentapi") return false;
  if (process.platform !== "win32" && !(process.env.ANTIGRAVITY_AGENTAPI_EXE || "").trim()) {
    const bin = resolveAgyBinary();
    if (bin !== "agy" && fs.existsSync(bin)) return true;
  }
  return false;
}

function resolveAcpAddDirs() {
  const raw = String(process.env.HEPCAT_ACP_ADD_DIRS || "").trim();
  if (!raw) return ["/"];
  return raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean);
}

function getAcpClient({ isOwnerPrivate = false } = {}) {
  if (isOwnerPrivate) {
    if (!ownerAcpClient) {
      ownerAcpClient = new AcpClient({
        bin: resolveAgyBinary(),
        agent: process.env.HEPCAT_ACP_OWNER_AGENT || "hepcat-owner",
        cwd: getCatWorkspaceDir(),
        addDirs: resolveAcpAddDirs(),
        log,
      });
    }
    return ownerAcpClient;
  }
  if (!chatAcpClient) {
    chatAcpClient = new AcpClient({
      bin: resolveAgyBinary(),
      agent: process.env.HEPCAT_ACP_AGENT || "hepcat-chat",
      cwd: getCatWorkspaceDir(),
      addDirs: [],
      log,
    });
  }
  return chatAcpClient;
}

function buildAcpMcpServers({ isOwnerPrivate = false } = {}) {
  if (process.env.HEPCAT_ACP_ENABLE_MCP !== "1") return [];
  if (!isOwnerPrivate) return [];
  if (process.env.HEPCAT_ACP_DISABLE_MCP === "1") return [];
  const serverScript = path.join(PLUGIN_ROOT, "mcp", "server.mjs");
  if (!fs.existsSync(serverScript)) return [];
  return [
    {
      name: "hepcat-chat",
      command: process.execPath,
      args: [serverScript, "--mode=chat"],
      env: [{ name: "HEPCAT_DATA_DIR", value: getDataDir() }],
    },
  ];
}

// Private (owner) session rotation policy (based on measured KV cache TTL curve)
const PRIVATE_SOFT_MAX_TURNS = 60;
const PRIVATE_SOFT_TURN_IDLE_MS = 15 * 60 * 1000;
const PRIVATE_HARD_MAX_TURNS = 120;
const PRIVATE_FAT_CTX_TOKENS = 150_000;
const PRIVATE_FAT_IDLE_MS = 50 * 60 * 1000;
const PRIVATE_MAX_IDLE_MS = 2 * 3600 * 1000;

// Group session rotation policy
const GROUP_SOFT_MAX_TURNS = 100;
const GROUP_SOFT_CTX_TOKENS = 60_000;
const GROUP_SOFT_IDLE_MS = 20 * 60 * 1000;
const GROUP_HARD_MAX_TURNS = 150;
const GROUP_HARD_CTX_TOKENS = 100_000;
const GROUP_MAX_IDLE_MS = 2 * 3600 * 1000;

const chatLastContextTokens = new Map(); // chatKey -> last prompt tokens (input + cachedRead)

function getTrackedChatContextTokens(chatKey) {
  if (chatLastContextTokens.has(chatKey)) {
    return chatLastContextTokens.get(chatKey) || 0;
  }
  const fromDb = getLastChatContextTokens(chatKey);
  if (fromDb > 0) chatLastContextTokens.set(chatKey, fromDb);
  return fromDb;
}

function evaluateSessionRotation({ existing, isOwnerPrivate, idleMs, lastCtxTokens, personaChanged, useAcp, cfg }) {
  if (!existing?.conversationId) return { shouldRotate: true, reason: "no_session" };
  if (personaChanged && (useAcp || cfg.personaHotRotate !== false)) {
    return { shouldRotate: true, reason: "persona_changed" };
  }
  const turns = Number(existing.turnCount) || 0;
  if (isOwnerPrivate) {
    if (idleMs > PRIVATE_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_idle_2h" };
    if (lastCtxTokens >= PRIVATE_FAT_CTX_TOKENS && idleMs >= PRIVATE_FAT_IDLE_MS) {
      return { shouldRotate: true, reason: "private_fat_idle" };
    }
    if (turns >= PRIVATE_SOFT_MAX_TURNS && idleMs >= PRIVATE_SOFT_TURN_IDLE_MS) {
      return { shouldRotate: true, reason: "private_soft_turns_idle" };
    }
    if (turns >= PRIVATE_HARD_MAX_TURNS) return { shouldRotate: true, reason: "private_hard_turns" };
    return { shouldRotate: false, reason: "" };
  }
  if (idleMs > GROUP_MAX_IDLE_MS) return { shouldRotate: true, reason: "group_idle_2h" };
  if ((turns >= GROUP_SOFT_MAX_TURNS || lastCtxTokens >= GROUP_SOFT_CTX_TOKENS) && idleMs >= GROUP_SOFT_IDLE_MS) {
    return { shouldRotate: true, reason: "group_soft_limit_idle" };
  }
  if (turns >= GROUP_HARD_MAX_TURNS || lastCtxTokens >= GROUP_HARD_CTX_TOKENS) {
    return { shouldRotate: true, reason: "group_hard_limit" };
  }
  return { shouldRotate: false, reason: "" };
}
const DRAW_DAILY_LIMIT = 3;
const DEFAULT_DRAW_REF = "/root/.hepcat-bot/data/refs/gemini-zipzippipe.jpg";
const drawDailyUsage = new Map(); // "YYYY-MM-DD:userId" -> count

function checkAndConsumeDrawQuota(userId, isOwnerUser) {
  if (isOwnerUser) return { allowed: true, used: 0, limit: Infinity };
  const uid = String(userId || "").trim();
  if (!uid) return { allowed: false, used: DRAW_DAILY_LIMIT, limit: DRAW_DAILY_LIMIT };
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const key = `${today}:${uid}`;
  const used = drawDailyUsage.get(key) || 0;
  if (used >= DRAW_DAILY_LIMIT) {
    return { allowed: false, used, limit: DRAW_DAILY_LIMIT };
  }
  drawDailyUsage.set(key, used + 1);
  return { allowed: true, used: used + 1, limit: DRAW_DAILY_LIMIT };
}

const REACTION_EMOJI_MAP = {
  "㊗️": "12951",
  "㊗": "12951",
  "祝": "12951",
  "猪": "12951",
  "👍": "76",
  "赞": "76",
  "🥺": "50",
  "委屈": "50",
  "😱": "26",
  "吓": "26",
  "🤬": "11",
  "怒": "11",
  "❤️": "66",
  "❤": "66",
  "心": "66",
  "😭": "5",
  "哭": "5",
  "🔥": "128293",
  "火": "128293",
  "🎉": "127881",
  "庆祝": "127881",
  "👀": "128064",
  "看": "128064",
};

function resolveReactionEmojiId(raw) {
  const key = String(raw || "").trim();
  if (!key) return "";
  if (/^\d+$/.test(key)) return key;
  return REACTION_EMOJI_MAP[key] || "";
}

function triggerBackgroundDraw(drawSpec, targetType, targetId) {
  let prompt = String(drawSpec || "").trim();
  let useRef = false;
  if (/^ref\|/i.test(prompt)) {
    useRef = true;
    prompt = prompt.replace(/^ref\|/i, "").trim();
  }
  if (!prompt) return;
  const cliArgs = ["--bg", prompt];
  if (useRef) cliArgs.push("--ref", DEFAULT_DRAW_REF);
  cliArgs.push(targetType === "group" ? "--send-group" : "--send-private", String(targetId));
  try {
    const child = spawn("/usr/local/bin/gen-image", cliArgs, { detached: true, stdio: "ignore" });
    child.unref();
    log(`Triggered background draw (${targetType}:${targetId}, ref=${useRef}): ${prompt.slice(0, 80)}`);
  } catch (err) {
    log("Failed to spawn gen-image:", err?.message || String(err));
  }
}
const MAX_RECENT_CONTEXT_LINES = 5;
const MAX_GROUP_BATCH_ITEMS = 6;
const MAX_MSG_CHARS = 120;
const MAX_DIRECT_MSG_CHARS = 400;
const MAX_MEMORIES_PER_TURN = 3;
const FOLLOW_UP_WINDOW_MS = 5 * 60 * 1000;
const CHIME_IN_WINDOW_MS = 2 * 3600 * 1000;
const NO_REPLY_STICKER_PATH = fs.existsSync("/root/.hepcat-bot/data/stickers/no-reply-eat-melon.gif")
  ? "/root/.hepcat-bot/data/stickers/no-reply-eat-melon.gif"
  : "/root/.hepcat-bot/data/stickers/no-reply-eat-melon.png";
const NO_REPLY_STICKER_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_TURN_TIMEOUT_MS = 90000;
const OWNER_MSG_CHARS = 4000;
// Owner coding requests (write files, run builds/tests) take far longer than a chat reply.
const OWNER_TURN_TIMEOUT_MS = 10 * 60 * 1000;

function resolveContextBudgets(cfg = {}) {
  const clamp = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def;
  };
  return {
    maxRecentContextLines: clamp(cfg.maxRecentContextLines, MAX_RECENT_CONTEXT_LINES, 0, 20),
    maxGroupBatchItems: clamp(cfg.maxGroupBatchItems, MAX_GROUP_BATCH_ITEMS, 1, 20),
    maxMsgChars: clamp(cfg.maxMsgChars, MAX_MSG_CHARS, 40, 1000),
    maxDirectMsgChars: clamp(cfg.maxDirectMsgChars, MAX_DIRECT_MSG_CHARS, 80, 2000),
    maxMemoriesPerTurn: clamp(cfg.maxMemoriesPerTurn, MAX_MEMORIES_PER_TURN, 0, 10),
  };
}

let selfId = "";
let lastMismatchLogAt = 0;
let reconnectDelayMs = 2000;
let lastOwnerActivityAt = Date.now();
let lastProactiveAt = 0;
let nextProactiveAt = 0;
let proactiveSentSinceOwner = false;

function scheduleNextProactive(baseMs, cfg) {
  const minIntervalMs = Math.max(10, Number(cfg?.proactiveIntervalMin) || 120) * 60000;
  const jitterMs = Math.floor(Math.random() * minIntervalMs);
  return baseMs + minIntervalMs + jitterMs;
}
let lastMorningBriefDate = "";
let lastDistillTickAt = 0;
const pokeCooldowns = new Map();
const welcomeCooldowns = new Map();
const auditAlertCooldowns = new Map();
const pendingStealStickers = new Map(); // `${chatKey}:${senderId}` -> { url, chatKey, expiresAt }
const groupFollowUpState = new Map(); // groupId -> { remaining: number, expiresAt: number }
const groupChimeInState = new Map(); // groupId -> { remaining: number, expiresAt: number }
const groupNoReplyStickerAt = new Map(); // groupId -> lastSentMs
const GATEWAY_STARTED_TIME_STR = new Date().toTimeString().slice(0, 8);
const restartNotifiedChats = new Set(); // chatKey -> notified once after this gateway startup
let ownerStartupNotified = false;
let ownerStartupNotifyInFlight = false;
const activeGroupDispatches = new Set(); // groupId currently running/queued in dispatchToAntigravity
const processedGroupMsgIds = new Map(); // groupId -> Set<string> (recent dispatched messageIds)

function getProcessedMsgSet(groupId) {
  let set = processedGroupMsgIds.get(groupId);
  if (!set) {
    set = new Set();
    processedGroupMsgIds.set(groupId, set);
  }
  if (set.size > 300) {
    const arr = [...set];
    set = new Set(arr.slice(-150));
    processedGroupMsgIds.set(groupId, set);
  }
  return set;
}

async function notifyOwnerSafetyAuditAlert(cfg, { chatKey, suspects = [], category = "", reason = "", preview = "" }) {
  const ownerQQ = String(cfg?.ownerQQ || "").trim();
  if (!ownerQQ) return;
  const uniqueSuspects = [];
  const seen = new Set();
  for (const s of suspects) {
    const uid = String(s?.senderId || "").trim();
    if (!uid || uid === ownerQQ || seen.has(uid)) continue;
    seen.add(uid);
    uniqueSuspects.push({ uid, name: String(s?.senderName || uid).trim() });
  }
  const coolKey = `${chatKey}:${uniqueSuspects.map((s) => s.uid).join(",")}:${category}`;
  const now = Date.now();
  if (now - (auditAlertCooldowns.get(coolKey) || 0) < 30000) return;
  auditAlertCooldowns.set(coolKey, now);

  const sourceLabel = chatKey.startsWith("group:") ? `群聊 ${chatKey.slice(6)}` : `私聊 ${chatKey.slice(8)}`;
  const whoStr = uniqueSuspects.length > 0
    ? uniqueSuspects.map((s) => `${s.name}(${s.uid})`).join("、")
    : "未知发送者";
  const banHints = uniqueSuspects.map((s) => `/拉黑 ${s.uid}`).join(" 或 ");
  const headerText = [
    `⚠️ DeepSeek 外审拦截了一条消息（未自动拉黑，已从上下文清除）`,
    `来源：${sourceLabel}`,
    `发送者：${whoStr}`,
    `判定：[${category || "unknown"}] ${reason || "触发安全策略"}`,
    banHints ? `如需静默拉黑请回复：${banHints}` : "",
  ].filter(Boolean).join("\n");

  const botUin = String(selfId || cfg?.botQQ || ownerQQ);
  const botDisplayName = String(cfg?.botName || "Hepcat Bot");
  const forwardNodes = [
    {
      type: "node",
      data: {
        uin: botUin,
        user_id: botUin,
        name: botDisplayName,
        nickname: botDisplayName,
        content: [{ type: "text", data: { text: headerText } }],
      },
    },
  ];
  const rawItems = Array.isArray(suspects) && suspects.length > 0 ? suspects : [];
  let addedMsgNode = false;
  for (const s of rawItems.slice(0, 6)) {
    const uid = String(s?.senderId || "").trim();
    const uname = String(s?.senderName || uid || "未知").trim();
    const body = String(s?.text || "").trim();
    if (!uid || uid === ownerQQ || !body) continue;
    forwardNodes.push({
      type: "node",
      data: {
        uin: uid,
        user_id: uid,
        name: uname,
        nickname: uname,
        content: [{ type: "text", data: { text: safeTruncate(body, 600) } }],
      },
    });
    addedMsgNode = true;
  }
  if (!addedMsgNode && preview) {
    const firstSuspect = uniqueSuspects[0];
    const uin = firstSuspect?.uid || botUin;
    const uname = firstSuspect?.name || "拦截内容";
    forwardNodes.push({
      type: "node",
      data: {
        uin,
        user_id: uin,
        name: uname,
        nickname: uname,
        content: [{ type: "text", data: { text: safeTruncate(String(preview), 600) } }],
      },
    });
  }

  const conn = resolveOneBotConnection(cfg);
  try {
    await sendPrivateForwardMsg(conn, ownerQQ, forwardNodes);
  } catch (err) {
    log("send_private_forward_msg failed, falling back to safe text alert:", err?.message || String(err));
    try {
      await sendPrivateMsg(conn, ownerQQ, buildMessageSegments({ text: headerText }));
    } catch (err2) {
      log("Failed to send DeepSeek audit alert DM to owner:", err2?.message || String(err2));
    }
  }
}
const groupBuffers = new Map();
const groupTimers = new Map();
const privateBuffers = new Map();
const privateTimers = new Map();
const MAX_PRIVATE_BATCH_ITEMS = 8;
const activeChatRuns = new Map(); // chatKey -> { startedAt }
const ownerPrivateMode = new Map(); // senderId -> "chat" | "work"

function getOwnerPrivateMode(senderId) {
  return ownerPrivateMode.get(String(senderId)) || "chat";
}

function getOwnerPrivateChatKey(senderId, isOwner) {
  const sid = String(senderId);
  if (isOwner && getOwnerPrivateMode(sid) === "work") {
    return `private:${sid}:work`;
  }
  return `private:${sid}`;
}
const chatQueues = new Map();
const chatAbortGen = new Map();
const convSeenLogIds = new Map(); // convId -> Set<chat_log.id>
const convSeenMemIds = new Map(); // convId -> Set<memories.id>
const convSeenProfiles = new Map(); // convId -> Map<uid, profileText>

function getSeenSet(convId) {
  if (!convId) return null;
  let set = convSeenLogIds.get(convId);
  if (!set) {
    set = new Set();
    convSeenLogIds.set(convId, set);
  }
  return set;
}

function getSeenMemSet(convId) {
  if (!convId) return null;
  let set = convSeenMemIds.get(convId);
  if (!set) {
    set = new Set();
    convSeenMemIds.set(convId, set);
  }
  return set;
}

function getSeenProfileMap(convId) {
  if (!convId) return null;
  let map = convSeenProfiles.get(convId);
  if (!map) {
    map = new Map();
    convSeenProfiles.set(convId, map);
  }
  return map;
}

function formatRecentTimestamp(ts, nowMs = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms);
  const now = new Date(nowMs);
  const pad = (v) => String(v).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  if (sameDay) return `[${hhmm}] `;
  return `[${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}] `;
}

function collectRecentContextLines(chatKey, items, convId, ownerQQ = "", maxHistory = MAX_RECENT_CONTEXT_LINES) {
  try {
    const recent = getRecentChatLog(chatKey, 30);
    if (!recent || recent.length === 0) return { lines: [], logIds: [] };

    const batchMsgIds = new Set(items.map((it) => String(it.messageId || "")).filter(Boolean));
    const batchSigs = new Set(items.map((it) => `${it.senderId}::${String(it.text || "").trim()}`));
    const seen = convId ? getSeenSet(convId) : null;

    // Exclude rows belonging to the current batch (walk backwards from tail)
    const preceding = [];
    const currentBatchLogIds = [];
    for (let i = recent.length - 1; i >= 0; i--) {
      const r = recent[i];
      const mid = String(r.message_id || "");
      const sig = `${r.sender_id}::${String(r.text || "").trim()}`;
      const isCurrentBatch = (mid && batchMsgIds.has(mid))
        || (preceding.length === 0 && batchSigs.has(sig));
      if (isCurrentBatch) {
        currentBatchLogIds.push(r.id);
        continue;
      }
      preceding.unshift(r);
    }

    // Take up to previous maxHistory messages, skipping slash commands, blocked users, unsafe lines & image-only placeholders
    const lastTen = preceding
      .map((r) => ({
        ...r,
        _cleanText: String(r.text || "").replace(/\[图片(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim(),
      }))
      .filter((r) => {
        if (!r._cleanText || r._cleanText.startsWith("/")) return false;
        const isBossRow = ownerQQ && String(r.sender_id) === String(ownerQQ);
        if (!isBossRow && isBlockedUser(r.sender_id)) return false;
        if (checkInboundSafety(r._cleanText).blocked) return false;
        return true;
      })
      .slice(-maxHistory);

    const unseen = lastTen.filter((r) => !seen || !seen.has(r.id));
    const nowMs = Date.now();
    const lines = unseen.map((r) => {
      const isBot = selfId && String(r.sender_id) === String(selfId);
      const isBoss = ownerQQ && String(r.sender_id) === String(ownerQQ);
      const roleTag = isBot ? "[我] " : (isBoss ? "[老大] " : "");
      const timeTag = formatRecentTimestamp(r.created_at, nowMs);
      return `  · ${timeTag}${roleTag}${r.sender_name || r.sender_id}: ${safeTruncate(r._cleanText, 120)}`;
    });

    const allTrackedIds = [...unseen.map((r) => r.id), ...currentBatchLogIds];
    return { lines, logIds: allTrackedIds };
  } catch {
    return { lines: [], logIds: [] };
  }
}

function getChatGen(chatKey) {
  return chatAbortGen.get(chatKey) || 0;
}

function abortChatInFlight(chatKey) {
  chatAbortGen.set(chatKey, getChatGen(chatKey) + 1);
  chatQueues.delete(chatKey);
}

function enqueueChat(chatKey, fn) {
  const prev = chatQueues.get(chatKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    activeChatRuns.set(chatKey, { startedAt: Date.now() });
    try {
      return await fn();
    } finally {
      activeChatRuns.delete(chatKey);
    }
  });
  chatQueues.set(chatKey, next);
  next.finally(() => {
    if (chatQueues.get(chatKey) === next) chatQueues.delete(chatKey);
  });
  return next;
}

function getTranscriptPath(convId) {
  return path.join(os.homedir(), ".gemini", "antigravity", "brain", String(convId), ".system_generated", "logs", "transcript.jsonl");
}

function readTranscriptSteps(convId) {
  const p = getTranscriptPath(convId);
  if (!fs.existsSync(p)) return [];
  try {
    const raw = fs.readFileSync(p, "utf8");
    const out = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function getTranscriptMaxStep(convId) {
  const steps = readTranscriptSteps(convId);
  if (steps.length === 0) return -1;
  return steps.reduce((mx, s) => Math.max(mx, Number(s.step_index) ?? -1), -1);
}

async function waitForAssistantReply(convId, afterStepIndex, timeoutMs = 90000, isAborted = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isAborted && isAborted()) {
      return { text: "", alreadySentViaTool: false, aborted: true };
    }
    const steps = readTranscriptSteps(convId);
    const newer = steps.filter((s) => Number(s.step_index) > afterStepIndex);
    let alreadySentViaTool = false;
    for (const s of newer) {
      if (s.type === "PLANNER_RESPONSE" && Array.isArray(s.tool_calls)) {
        for (const tc of s.tool_calls) {
          const n = String(tc?.name || "");
          const a = JSON.stringify(tc?.args || "");
          if (n.includes("qq_send_message") || a.includes("qq_send_message")) {
            alreadySentViaTool = true;
          }
        }
      }
    }
    for (let i = newer.length - 1; i >= 0; i--) {
      const s = newer[i];
      if (s.type === "PLANNER_RESPONSE" && s.status === "DONE" && (!Array.isArray(s.tool_calls) || s.tool_calls.length === 0)) {
        return { text: String(s.content || "").trim(), alreadySentViaTool };
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { text: "", alreadySentViaTool: false, timedOut: true };
}

function log(msg, extra = "") {
  const line = extra ? `[qq-bot-gateway] ${msg} ${extra}` : `[qq-bot-gateway] ${msg}`;
  console.log(line);
}

function parseConversationId(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const id = parsed?.conversationId || parsed?.conversation_id || parsed?.id || parsed?.conversation?.id;
    if (typeof id === "string" && id.trim()) return id.trim();
  } catch {
    // Not JSON
  }
  const match = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return match ? match[0] : null;
}

function resolveAgentApiRunner() {
  const fromEnv = (process.env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return { bin: fromEnv, prefix: ["agentapi"], shell: false };
  }
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
    const lsExe = path.join(localApp, "Programs", "antigravity", "resources", "bin", "language_server.exe");
    if (fs.existsSync(lsExe)) {
      return { bin: lsExe, prefix: ["agentapi"], shell: false };
    }
    return { bin: "agentapi.bat", prefix: [], shell: true };
  }
  return { bin: "agentapi", prefix: [], shell: false };
}

async function runAgentApi(args) {
  const runner = resolveAgentApiRunner();
  const { stdout, stderr } = await execFileAsync(runner.bin, [...runner.prefix, ...args], {
    cwd: getCatWorkspaceDir(),
    timeout: 30000,
    windowsHide: true,
    shell: runner.shell,
    maxBuffer: 1024 * 1024,
  });
  return { stdout: String(stdout || ""), stderr: String(stderr || "") };
}

function computePersonaStamp(persona) {
  const id = persona?.id || "default";
  const hash = crypto.createHash("md5").update(String(persona?.body || "")).digest("hex").slice(0, 8);
  return `${id}:${hash}`;
}

async function cleanupOldConversation(oldConvId) {
  if (!oldConvId) return;
  const id = String(oldConvId).trim();
  if (!id) return;
  convSeenLogIds.delete(id);
  convSeenMemIds.delete(id);
  if (ownerAcpClient) {
    ownerAcpClient.closeSession(id).catch(() => {});
  }
  if (chatAcpClient) {
    chatAcpClient.closeSession(id).catch(() => {});
  }
  convSeenProfiles.delete(id);

  // 1. Delete via Antigravity ConversationService HTTP API (best-effort)
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (lsAddr) {
    try {
      const headers = {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      };
      if (csrf) headers["x-antigravity-csrf-token"] = csrf;
      await fetch(`http://${lsAddr}/product.v1.ConversationService/DeleteConversation`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversationId: id }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {}
  }

  // 2. Remove local brain/<oldConvId> directory so disk doesn't accumulate stale QQ logs
  try {
    const brainDir = path.join(os.homedir(), ".gemini", "antigravity", "brain", id);
    if (fs.existsSync(brainDir)) {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  } catch {}
}

function registerConversationScope(convId, isRestricted) {
  if (!convId) return;
  try {
    const ownerFile = path.join(getDataDir(), "owner-sessions.json");
    const restrictedFile = path.join(getDataDir(), "restricted-sessions.json");
    const file = isRestricted ? restrictedFile : ownerFile;
    let map = {};
    if (fs.existsSync(file)) {
      try { map = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { map = {}; }
    }
    const now = Date.now();
    // Prune entries older than 7 days
    for (const [k, ts] of Object.entries(map)) {
      if (now - Number(ts || 0) > 7 * 86400_000) delete map[k];
    }
    map[String(convId)] = now;
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);

    // A conversation ID is single-scoped; drop it from the other map so the hook never sees both.
    const otherFile = isRestricted ? ownerFile : restrictedFile;
    if (fs.existsSync(otherFile)) {
      let other = {};
      try { other = JSON.parse(fs.readFileSync(otherFile, "utf8")) || {}; } catch { other = {}; }
      if (Object.prototype.hasOwnProperty.call(other, String(convId))) {
        delete other[String(convId)];
        const tmpOther = `${otherFile}.tmp.${process.pid}`;
        fs.writeFileSync(tmpOther, `${JSON.stringify(other, null, 2)}\n`, "utf8");
        fs.renameSync(tmpOther, otherFile);
      }
    }
  } catch {}
}

async function extractForwardLines(conn, forwardId, maxNodes = 12, maxChars = 800, maxImages = 3, maxVideos = 1) {
  try {
    const res = await getForwardMsg(conn, forwardId);
    const rawNodes = Array.isArray(res?.messages)
      ? res.messages
      : (Array.isArray(res?.message) ? res.message : (Array.isArray(res) ? res : []));
    if (rawNodes.length === 0) return { lines: [], images: [], videos: [] };
    const lines = [];
    const images = [];
    const videos = [];
    let totalChars = 0;
    for (let i = 0; i < rawNodes.length && lines.length < maxNodes; i++) {
      const node = rawNodes[i];
      const nd = node?.data && typeof node.data === "object" ? node.data : node;
      const senderName = String(nd?.sender?.nickname || nd?.nickname || nd?.name || nd?.sender?.user_id || nd?.user_id || nd?.uin || "群友").trim();
      const fakeEvt = Array.isArray(nd?.content)
        ? { message: nd.content }
        : (Array.isArray(nd?.message) ? { message: nd.message } : { raw_message: String(nd?.content || nd?.raw_message || "") });
      const parsed = extractEventTextAndMentions(fakeEvt, selfId);
      const lineText = String(parsed.text || "").replace(/\s+/g, " ").trim();
      // Extra safeguard: never expand our own DeepSeek safety audit alerts
      if (i === 0 && /^⚠️\s*DeepSeek\s*外审拦截/.test(lineText)) return { lines: [], images: [], videos: [] };
      if (images.length < maxImages && Array.isArray(parsed.images)) {
        for (const img of parsed.images) {
          if (images.length >= maxImages) break;
          images.push(img);
        }
      }
      if (videos.length < maxVideos && Array.isArray(parsed.videos)) {
        for (const vid of parsed.videos) {
          if (videos.length >= maxVideos) break;
          videos.push(vid);
        }
      }
      if (!lineText) continue;
      const row = `  · ${senderName}: ${safeTruncate(lineText, 140)}`;
      if (totalChars + row.length > maxChars) break;
      lines.push(row);
      totalChars += row.length;
    }
    return { lines, images, videos };
  } catch {
    return { lines: [], images: [], videos: [] };
  }
}

async function resolveExtraContext(items, cfg, { isGroup = false, isOwnerPrivate = false } = {}) {
  const blocks = [];
  const conn = resolveOneBotConnection(cfg);
  const allImages = [];
  const allVideos = [];
  const quotedLines = [];
  const forwardLines = [];
  const seenReplyIds = new Set();
  const seenForwardIds = new Set();

  for (const it of items) {
    const allowRichForItem = !isGroup || Boolean(it.mentionedSelf);
    if (allowRichForItem) {
      for (const img of it.images || []) {
        allImages.push(img);
      }
      if (isOwnerPrivate) {
        for (const vid of it.videos || []) {
          allVideos.push(vid);
        }
      }
      // Expand forward messages sent by others (never expand bot's own forwards)
      const isFromBot = selfId && String(it.senderId || "") === String(selfId);
      if (!isFromBot) {
        for (const fid of (it.forwardIds || []).slice(0, 1)) {
          if (!fid || seenForwardIds.has(fid)) continue;
          seenForwardIds.add(fid);
          const fw = await extractForwardLines(conn, fid);
          if (fw.lines.length > 0) forwardLines.push(...fw.lines);
          if (fw.images.length > 0) allImages.push(...fw.images);
          if (isOwnerPrivate && fw.videos.length > 0) allVideos.push(...fw.videos);
        }
      }
    }
    if (it.replyToId && !seenReplyIds.has(it.replyToId)) {
      seenReplyIds.add(it.replyToId);
      try {
        const quoted = await getMsg(conn, it.replyToId);
        if (quoted) {
          const parsedQuoted = extractEventTextAndMentions(quoted, selfId);
          const qUid = String(quoted.user_id || quoted.sender?.user_id || "");
          const isBossQuoted = Boolean(cfg.ownerQQ && qUid && qUid === String(cfg.ownerQQ));
          const rawQText = String(parsedQuoted.text || "").trim();
          const qText = allowRichForItem
            ? rawQText
            : rawQText.replace(/\[图片(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
          const isAuditAlertQuoted = /^⚠️\s*DeepSeek\s*外审拦截/.test(qText);
          const unsafeQuoted = isAuditAlertQuoted
            || (!isBossQuoted && qUid && isBlockedUser(qUid))
            || (qText && checkInboundSafety(qText).blocked);
          if (!unsafeQuoted) {
            if (qText) {
              const qName = String(quoted.sender?.card || quoted.sender?.nickname || qUid || "未知");
              const qWho = qUid ? `${qName}(${qUid})` : qName;
              quotedLines.push(`- [msg=${it.replyToId}] ${qWho}: ${safeTruncate(qText, 300)}`);
            }
            if (allowRichForItem) {
              for (const qImg of parsedQuoted.images || []) {
                allImages.push(qImg);
              }
              if (isOwnerPrivate) {
                for (const qVid of parsedQuoted.videos || []) {
                  allVideos.push(qVid);
                }
              }
              // Only expand quoted forward if it was NOT sent by the bot itself
              const isBotQuoted = Boolean(selfId && qUid && qUid === String(selfId));
              if (!isBotQuoted) {
                for (const fid of (parsedQuoted.forwardIds || []).slice(0, 1)) {
                  if (!fid || seenForwardIds.has(fid)) continue;
                  seenForwardIds.add(fid);
                  const fw = await extractForwardLines(conn, fid);
                  if (fw.lines.length > 0) forwardLines.push(...fw.lines);
                  for (const fImg of fw.images) {
                    if (allImages.length >= 3) break;
                    allImages.push(fImg);
                  }
                  if (isOwnerPrivate) {
                    for (const fVid of fw.videos) {
                      if (allVideos.length >= 1) break;
                      allVideos.push(fVid);
                    }
                  }
                }
              }
            }
          }
        }
      } catch {}
    }
  }
  if (quotedLines.length > 0) {
    blocks.push(`[QUOTED 被引用的原消息]\n${quotedLines.join("\n")}`);
  }
  if (forwardLines.length > 0) {
    blocks.push(`[FORWARD_MSG 合并转发内容]\n${forwardLines.join("\n")}`);
  }
  let imagePaths = [];
  if (allImages.length > 0) {
    try {
      const downloaded = await downloadInboundImages(allImages, conn, 3);
      if (downloaded.length > 0) {
        imagePaths = downloaded.map((d) => d.path).filter(Boolean);
      }
    } catch {}
  }
  let videoPaths = [];
  if (isOwnerPrivate && allVideos.length > 0) {
    try {
      const downloadedVideos = await downloadInboundVideos(allVideos, conn, { maxCount: 1 });
      if (downloadedVideos.length > 0) {
        const useAcp = isAcpBackend(cfg);
        const inlineMeta = [];
        const fallbackLines = [];
        for (const v of downloadedVideos) {
          const sizeLabel = v.sizeBytes >= 1024 * 1024
            ? `${(v.sizeBytes / (1024 * 1024)).toFixed(1)}MB`
            : `${Math.max(1, Math.round(v.sizeBytes / 1024))}KB`;
          const meta = [v.fileName, sizeLabel, v.durationSec ? `${v.durationSec}s` : ""].filter(Boolean).join(", ");
          if (useAcp && v.path && v.sizeBytes > 0 && v.sizeBytes <= MAX_INLINE_VIDEO_BYTES) {
            videoPaths.push(v.path);
            inlineMeta.push(meta || v.fileName || "video");
          } else if (v.path) {
            fallbackLines.push(`- ${v.path}${meta ? ` (${meta})` : ""}`);
          }
        }
        if (inlineMeta.length > 0) {
          blocks.push(`[VIDEOS 视频已随本轮消息直接内联附带（${inlineMeta.join("；")}），请直接观看画面与声音作答，无需再调用 read_file]`);
        }
        if (fallbackLines.length > 0) {
          blocks.push(`[VIDEOS 对方发送了较大视频，请调用 read_file 查看以下本地视频后再回复]\n${fallbackLines.join("\n")}`);
        }
      } else {
        blocks.push("[VIDEOS 对方发送了视频，但下载失败或超过 30MB 上限，未能保存到本地]");
      }
    } catch {}
  }
  return {
    extraContext: blocks.join("\n"),
    quotedText: [...quotedLines, ...forwardLines].join("\n"),
    imagePaths,
    videoPaths,
  };
}

const manualTierLocks = new Map(); // chatKey -> { tier: "low"|"medium"|"high", lockedAt: number }
const onceTierHints = new Map(); // chatKey -> { tier: "low"|"medium"|"high", expiresAt: number }
const lastRoutedTier = new Map(); // chatKey -> { tier, source, reason, model, at }
const TIER_CONTEXT_TTL_MS = 15 * 60 * 1000;

function applyTierToModelId(baseModelId, tier, cfg = {}) {
  const cleanTier = String(tier || "").trim().toLowerCase();
  const base = String(baseModelId || resolveModelId(cfg) || "").trim();
  if (!cleanTier || !["low", "medium", "high", "xhigh"].includes(cleanTier)) {
    return base || resolveModelId(cfg);
  }
  for (const [family, table] of Object.entries(MODEL_PLACEHOLDER_MAP)) {
    if (Object.values(table).includes(base)) {
      return table[cleanTier] || table.low || base;
    }
  }
  const stripped = base.replace(/-(low|medium|high|xhigh)$/i, "");
  const normalizedFamily = normalizeModelFamily(stripped || cfg?.modelFamily || "gemini-4-neon");
  const mapped = MODEL_PLACEHOLDER_MAP[normalizedFamily]?.[cleanTier];
  if (mapped) return mapped;
  return `${stripped || normalizedFamily}-${cleanTier}`;
}

function resolveChatModelId(cfg, chatKey) {
  const override = cfg?.chatModels && chatKey ? cfg.chatModels[chatKey] : "";
  if (override && typeof override === "string") return override.trim();
  return resolveModelId(cfg);
}

function buildRouterRecentContext(chatKey, currentMessageIds = [], currentUserText = "", ownerQQ = "") {
  try {
    let rows = getRecentChatLog(chatKey, 10) || [];
    if (String(chatKey || "").endsWith(":work")) {
      const baseRows = getRecentChatLog(String(chatKey).replace(/:work$/, ""), 10) || [];
      const mergedById = new Map();
      for (const r of [...baseRows, ...rows]) {
        if (r && r.id != null) mergedById.set(r.id, r);
      }
      rows = [...mergedById.values()].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
    }
    if (!rows || rows.length === 0) return "";
    const msgIdSet = new Set((currentMessageIds || []).map((id) => String(id || "")).filter(Boolean));
    const currentLines = new Set(
      String(currentUserText || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const preceding = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      const mid = String(r.message_id || "");
      const txt = String(r.text || "").trim();
      if (!txt || txt.startsWith("/")) continue;
      if (preceding.length === 0 && ((mid && msgIdSet.has(mid)) || currentLines.has(txt))) {
        continue;
      }
      preceding.unshift(r);
      if (preceding.length >= 3) break;
    }
    return preceding
      .map((r) => {
        const sid = String(r.sender_id || "");
        const isSelfMsg = sid === "bot" || sid === "self" || (selfId && sid === String(selfId));
        const who = isSelfMsg
          ? "小基米"
          : (ownerQQ && sid === String(ownerQQ) ? "老大" : (r.sender_name || sid));
        const txt = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 110);
        return `${who}: ${txt}`;
      })
      .join("\n");
  } catch {
    return "";
  }
}

async function resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, routeHint = null) {
  const baseModel = resolveChatModelId(cfg, chatKey);
  if (!isOwnerPrivate) {
    return { model: baseModel, routed: null };
  }

  const lock = manualTierLocks.get(chatKey);
  if (lock?.tier) {
    const model = applyTierToModelId(baseModel, lock.tier, cfg);
    const routed = { tier: lock.tier, source: "manual_lock", reason: "locked", model, at: Date.now() };
    lastRoutedTier.set(chatKey, routed);
    return { model, routed };
  }

  const once = onceTierHints.get(chatKey);
  if (once) {
    onceTierHints.delete(chatKey);
    if (once.tier && Date.now() <= once.expiresAt) {
      const model = applyTierToModelId(baseModel, once.tier, cfg);
      const routed = { tier: once.tier, source: "model_once_hint", reason: "next_turn_hint", model, at: Date.now() };
      lastRoutedTier.set(chatKey, routed);
      log(`Thinking router ${chatKey}: ${once.tier} via model_once_hint -> ${model}`);
      return { model, routed };
    }
  }

  if (cfg.autoThinkingRouter === false || !routeHint) {
    return { model: baseModel, routed: null };
  }

  const prev = lastRoutedTier.get(chatKey);
  const prevTier = prev && (Date.now() - prev.at <= TIER_CONTEXT_TTL_MS) ? prev.tier : "";
  const isWorkMode = String(chatKey || "").endsWith(":work");
  const recentContext = routeHint.isPoke
    ? ""
    : buildRouterRecentContext(chatKey, routeHint.messageIds, routeHint.userText, cfg.ownerQQ);

  const decision = await classifyThinkingTier(
    {
      userText: routeHint.userText || "",
      quotedText: routeHint.quotedText || "",
      recentContext,
      isPoke: Boolean(routeHint.isPoke),
      hasImages: Boolean(routeHint.hasImages),
      isWorkMode,
      prevTier,
    },
    cfg,
  );
  const model = applyTierToModelId(baseModel, decision.tier, cfg);
  const routed = {
    tier: decision.tier,
    source: decision.source,
    reason: decision.reason,
    model,
    elapsedMs: decision.elapsedMs,
    at: Date.now(),
  };
  lastRoutedTier.set(chatKey, routed);
  log(`Thinking router ${chatKey}: ${decision.tier} via ${decision.source} (${decision.reason}) -> ${model} (${decision.elapsedMs}ms)`);
  return { model, routed };
}

async function dispatchToAntigravity(chatKey, buildPromptFn, relayTarget = null, { isRestricted = false, isOwner = false, source = "chat", imagePaths = [], videoPaths = [], routeHint = null } = {}) {
  const myGen = getChatGen(chatKey);
  return enqueueChat(chatKey, async () => {
    if (getChatGen(chatKey) !== myGen) return { replied: false };
    const turnStartedAt = Date.now();
    const cfg = loadConfig();
    const isOwnerPrivate = Boolean(isOwner && !isRestricted && String(chatKey || "").startsWith("private:"));
    const isProactive = source === "proactive";
    const scopeRestricted = !isOwnerPrivate;
    const turnTimeoutMs = isOwnerPrivate ? OWNER_TURN_TIMEOUT_MS : DEFAULT_TURN_TIMEOUT_MS;
    const { model } = await resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, routeHint);
    const persona = getPersona(cfg.activePersona || "default");
    try { syncCatWorkspace(persona); } catch {}
    const personaStamp = computePersonaStamp(persona);
    const existing = getChatSession(chatKey);

    const existingPid = String(existing?.personaId || "");
    const isLegacyNoHashSamePersona = Boolean(existingPid && !existingPid.includes(":") && existingPid === String(persona?.id || "default"));
    const personaChanged = Boolean(existingPid && existingPid !== personaStamp && !isLegacyNoHashSamePersona);
    const useAcp = isAcpBackend(cfg);
    const idleMs = existing?.lastActiveAt ? (Date.now() - existing.lastActiveAt) : 0;
    const lastCtxTokens = existing?.conversationId ? getTrackedChatContextTokens(chatKey) : 0;
    const { shouldRotate, reason: rotateReason } = evaluateSessionRotation({
      existing,
      isOwnerPrivate,
      idleMs,
      lastCtxTokens,
      personaChanged,
      useAcp,
      cfg,
    });
    if (shouldRotate && existing?.conversationId) {
      log(`Rotating session for ${chatKey} (reason=${rotateReason}, turns=${existing.turnCount || 0}, ctx=${Math.round(lastCtxTokens / 1000)}k, idle=${Math.round(idleMs / 60000)}m)`);
    }

    let convId = null;
    let prevMaxStep = -1;
    let sentPromptText = "";
    let pendingSeenLogIds = [];
    let pendingSeenMemIds = [];
    let directReply = null;
    let thinkingTimer = null;
    if (relayTarget?.targetType === "private") {
      thinkingTimer = setTimeout(() => {
        if (getChatGen(chatKey) !== myGen) return;
        sendFormattedQQMessage({
          targetType: "private",
          targetId: relayTarget.targetId,
          text: "收到，正在思考/干活中喵，稍等一下下~",
          isOwner: !isRestricted,
        }).catch(() => {});
      }, 20000);
    }

    try {
    if (!shouldRotate) {
      const needPersona = existing.personaId !== personaStamp;
      const built = await buildPromptFn({
        includePersona: needPersona,
        persona,
        personaUpdated: personaChanged,
        convId: existing.conversationId,
      });
      const promptText = typeof built === "string" ? built : built.text;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      pendingSeenMemIds = typeof built === "string" ? [] : (built.seenMemIds || []);
      const pendingSeenProfiles = typeof built === "string" ? [] : (built.seenProfiles || []);
      sentPromptText = promptText;
      prevMaxStep = useAcp ? -1 : getTranscriptMaxStep(existing.conversationId);
      try {
        registerConversationScope(existing.conversationId, scopeRestricted);
        if (useAcp) {
          const acp = getAcpClient({ isOwnerPrivate });
          try {
            directReply = await acp.prompt(existing.conversationId, promptText, {
              timeoutMs: turnTimeoutMs,
              isAborted: () => getChatGen(chatKey) !== myGen,
              model,
              images: imagePaths,
              videos: videoPaths,
            });
          } catch (acpErr) {
            // Try loading persisted session once after ACP restart
            await acp.loadSession({
              sessionId: existing.conversationId,
              cwd: getCatWorkspaceDir(),
              mcpServers: buildAcpMcpServers({ isOwnerPrivate }),
              model,
            });
            directReply = await acp.prompt(existing.conversationId, promptText, {
              timeoutMs: turnTimeoutMs,
              isAborted: () => getChatGen(chatKey) !== myGen,
              model,
              images: imagePaths,
              videos: videoPaths,
            });
          }
        } else {
          await runAgentApi(["send-message", "--as-user", `--model=${model}`, existing.conversationId, promptText]);
        }
        const nextTurnCount = isProactive ? existing.turnCount : (existing.turnCount + 1);
        const preservedActiveAt = isProactive ? (existing.lastActiveAt || null) : null;
        upsertChatSession(chatKey, existing.conversationId, personaStamp, nextTurnCount, preservedActiveAt);
        convId = existing.conversationId;
        if (pendingSeenLogIds.length > 0) {
          const s = getSeenSet(convId);
          for (const lid of pendingSeenLogIds) s.add(lid);
        }
        if (pendingSeenMemIds.length > 0) {
          const ms = getSeenMemSet(convId);
          for (const mid of pendingSeenMemIds) ms.add(mid);
        }
        if (pendingSeenProfiles.length > 0) {
          const pm = getSeenProfileMap(convId);
          for (const [uid, sig] of pendingSeenProfiles) pm.set(uid, sig);
        }
        log(`Forwarded to ${convId} (${chatKey}, turn=${nextTurnCount}, backend=${useAcp ? "acp" : "agentapi"}, model=${model}${personaChanged ? ", personaHotReload" : ""}${isProactive ? ", proactive-no-touch" : ""})`);
      } catch (err) {
        directReply = null;
        log(`${useAcp ? "acp prompt" : "send-message"} failed for ${existing.conversationId}, rotating:`, err?.message || String(err));
      }
    }

    if (!convId) {
      prevMaxStep = -1;
      const built = await buildPromptFn({
        includePersona: true,
        persona,
        personaUpdated: false,
        convId: null,
      });
      const promptText = typeof built === "string" ? built : built.text;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      pendingSeenMemIds = typeof built === "string" ? [] : (built.seenMemIds || []);
      const pendingSeenProfilesNew = typeof built === "string" ? [] : (built.seenProfiles || []);
      sentPromptText = promptText;
      if (useAcp) {
        const acp = getAcpClient({ isOwnerPrivate });
        convId = await acp.createSession({
          cwd: getCatWorkspaceDir(),
          mcpServers: buildAcpMcpServers({ isOwnerPrivate }),
          model,
        });
        if (convId) {
          if (existing?.conversationId && existing.conversationId !== convId) {
            cleanupOldConversation(existing.conversationId).catch(() => {});
          }
          registerConversationScope(convId, scopeRestricted);
          chatLastContextTokens.delete(chatKey);
          upsertChatSession(chatKey, convId, personaStamp, 1);
          try {
            directReply = await acp.prompt(convId, promptText, {
              timeoutMs: turnTimeoutMs,
              isAborted: () => getChatGen(chatKey) !== myGen,
              model,
              images: imagePaths,
              videos: videoPaths,
            });
          } catch (acpErr) {
            // Recover immediately instead of burning a second full timeout after a mid-turn ACP restart.
            log(`acp prompt failed right after session/new for ${convId}, retrying once:`, acpErr?.message || String(acpErr));
            await acp.loadSession({
              sessionId: convId,
              cwd: getCatWorkspaceDir(),
              mcpServers: buildAcpMcpServers({ isOwnerPrivate }),
              model,
            });
            directReply = await acp.prompt(convId, promptText, {
              timeoutMs: turnTimeoutMs,
              isAborted: () => getChatGen(chatKey) !== myGen,
              model,
              images: imagePaths,
              videos: videoPaths,
            });
          }
        }
      } else {
        const { stdout } = await runAgentApi(["new-conversation", `--model=${model}`, `--title=QQ ${chatKey}`, promptText]);
        convId = parseConversationId(stdout);
        if (convId) {
          if (existing?.conversationId && existing.conversationId !== convId) {
            cleanupOldConversation(existing.conversationId).catch(() => {});
          }
          registerConversationScope(convId, isRestricted);
          chatLastContextTokens.delete(chatKey);
          upsertChatSession(chatKey, convId, personaStamp, 1);
        } else {
          log(`Created conversation for ${chatKey} (ID not parsed from stdout: ${stdout.slice(0, 120)})`);
          return;
        }
      }
      if (convId) {
        if (pendingSeenLogIds.length > 0) {
          const s = getSeenSet(convId);
          for (const lid of pendingSeenLogIds) s.add(lid);
        }
        if (pendingSeenMemIds.length > 0) {
          const ms = getSeenMemSet(convId);
          for (const mid of pendingSeenMemIds) ms.add(mid);
        }
        if (pendingSeenProfilesNew.length > 0) {
          const pm = getSeenProfileMap(convId);
          for (const [uid, sig] of pendingSeenProfilesNew) pm.set(uid, sig);
        }
        log(`Created conversation ${convId} for ${chatKey} (backend=${useAcp ? "acp" : "agentapi"}, model=${model})`);
      }
    }

    if (!relayTarget) return { replied: false };

    const reply = directReply || await waitForAssistantReply(convId, prevMaxStep, turnTimeoutMs, () => getChatGen(chatKey) !== myGen);
    if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
    const cleanReplyCandidate = String(reply?.text || "").trim();
    const isSilentReply = !reply?.alreadySentViaTool && (!cleanReplyCandidate || cleanReplyCandidate === "NO_REPLY" || /^NO_REPLY\b/.test(cleanReplyCandidate));
    if (!reply?.aborted && !reply?.timedOut) {
      if (isOwnerPrivate && !restartNotifiedChats.has(chatKey)) {
        restartNotifiedChats.add(chatKey);
      }
      const u = reply?.usage;
      const dur = Number(reply?.durationMs) || (Date.now() - turnStartedAt);
      if (u && u.totalTokens > 0) {
        chatLastContextTokens.set(chatKey, (Number(u.inputTokens) || 0) + (Number(u.cachedReadTokens) || 0));
        recordTokenUsage({
          chatKey,
          model,
          backend: useAcp ? "acp" : "agentapi",
          source,
          isSilent: isSilentReply,
          inputTokens: u.inputTokens,
          cachedReadTokens: u.cachedReadTokens,
          cachedWriteTokens: u.cachedWriteTokens,
          outputTokens: u.outputTokens,
          thoughtTokens: u.thoughtTokens,
          totalTokens: u.totalTokens,
          estimated: false,
          durationMs: dur,
        });
      } else {
        const estIn = estimateTokensRough(sentPromptText);
        const estOut = estimateTokensRough(cleanReplyCandidate || "");
        recordTokenUsage({
          chatKey,
          model,
          backend: useAcp ? "acp" : "agentapi",
          source,
          isSilent: isSilentReply,
          inputTokens: estIn,
          outputTokens: estOut,
          totalTokens: estIn + estOut,
          estimated: true,
          durationMs: dur,
        });
      }
    }
    if (reply.aborted) {
      log(`Aborted in-flight wait for ${chatKey} (${convId})`);
      return { replied: false };
    }
    if (reply.timedOut) {
      log(`Reply timeout for ${chatKey} (${convId})`);
      return { replied: false };
    }
    if (reply.alreadySentViaTool) {
      log(`Skipped relay for ${chatKey} (model already called qq_send_message)`);
      return { replied: true };
    }
    const rawCleanReply = String(reply.text || "").trim().replace(/(?:^|\n)\s*NO_REPLY\s*(?:\n|$)/g, "\n").trim();
    if (!rawCleanReply || rawCleanReply === "NO_REPLY" || /^NO_REPLY\b/.test(rawCleanReply)) {
      log(`Silent turn (NO_REPLY) for ${chatKey}`);
      if (relayTarget?.targetType === "group" && !cfg.dryRun && fs.existsSync(NO_REPLY_STICKER_PATH)) {
        const gid = String(relayTarget.targetId || "");
        const now = Date.now();
        const lastAt = groupNoReplyStickerAt.get(gid) || 0;
        if (gid && now - lastAt >= NO_REPLY_STICKER_COOLDOWN_MS) {
          groupNoReplyStickerAt.set(gid, now);
          const conn = resolveOneBotConnection(cfg);
          const stickerUri = pathToFileURL(NO_REPLY_STICKER_PATH).href;
          sendGroupMsg(conn, gid, buildImageSegment(stickerUri)).then(() => {
            log(`Sent NO_REPLY eat-melon sticker to group:${gid}`);
          }).catch((err) => {
            if (groupNoReplyStickerAt.get(gid) === now) {
              groupNoReplyStickerAt.delete(gid);
            }
            log(`Failed to send NO_REPLY eat-melon sticker to group:${gid}:`, err?.message || String(err));
          });
        }
      }
      return { replied: false };
    }
    const drawMatch = rawCleanReply.match(/(?<!`)<draw:([^>]+)>(?!`)/i);
    const rawDrawSpec = drawMatch ? drawMatch[1].trim() : "";
    const drawPromptCheck = rawDrawSpec.replace(/^ref\|/i, "").replace(/[\s.…·\-_,，。!?！？]+/g, "");
    const isPlaceholderDraw = !drawPromptCheck || drawPromptCheck.length < 2 || /^(画面描述|描述|prompt|desc)$/i.test(drawPromptCheck);
    const drawSpec = isPlaceholderDraw ? "" : rawDrawSpec;
    let strippedReply = drawSpec ? rawCleanReply.replace(/(?<!`)<draw:[^>]+>(?!`)/gi, "").trim() : rawCleanReply;
    const thinkMatch = strippedReply.match(/(?<!`)<think:(low|medium|high|auto|default)>(?!`)/i);
    if (thinkMatch) {
      strippedReply = strippedReply.replace(/(?<!`)<think:(?:low|medium|high|auto|default)>(?!`)/gi, "").trim();
      if (isOwnerPrivate) {
        const tier = thinkMatch[1].toLowerCase();
        if (tier === "auto" || tier === "default") {
          manualTierLocks.delete(chatKey);
          onceTierHints.delete(chatKey);
          log(`Dynamic thinking tier reset to auto for ${chatKey}`);
        } else {
          onceTierHints.set(chatKey, { tier, expiresAt: Date.now() + TIER_CONTEXT_TTL_MS });
          log(`Dynamic next-turn thinking hint for ${chatKey} -> ${tier}`);
        }
      }
    }
    if (drawSpec) {
      const triggerUserId = relayTarget.atUserId
        || relayTarget.batchItems?.[relayTarget.batchItems.length - 1]?.senderId
        || (relayTarget.targetType === "private" ? relayTarget.targetId : "");
      const isOwnerUser = !isRestricted || (cfg?.ownerQQ && String(triggerUserId) === String(cfg.ownerQQ));
      const quota = checkAndConsumeDrawQuota(triggerUserId, isOwnerUser);
      if (quota.allowed) {
        triggerBackgroundDraw(drawSpec, relayTarget.targetType, relayTarget.targetId);
      } else {
        log(`Draw quota exceeded for user ${triggerUserId} (${quota.used}/${quota.limit})`);
        strippedReply = strippedReply
          ? `${strippedReply}|||（今天画图额度 ${quota.limit} 张已经用完啦，明天再来找本喵画吧~）`
          : `今天画图额度 ${quota.limit} 张已经用完啦，明天再来找本喵画吧~`;
      }
    }
    const reactMatches = [...strippedReply.matchAll(/(?<!`)<react:([^>]+)>(?!`)/gi)];
    if (reactMatches.length > 0) {
      strippedReply = strippedReply.replace(/(?<!`)<react:[^>]+>(?!`)/gi, "").trim();
      if (relayTarget.targetType === "group") {
        const conn = resolveOneBotConnection(cfg);
        const fallbackMsgId = relayTarget.replyToMessageId
          || relayTarget.batchItems?.[relayTarget.batchItems.length - 1]?.messageId
          || "";
        for (const m of reactMatches.slice(0, 3)) {
          const spec = String(m[1] || "").trim();
          if (!spec) continue;
          let targetMsgId = fallbackMsgId;
          let rawEmoji = spec;
          if (spec.includes("|")) {
            const [left, right] = spec.split("|", 2);
            if (/^-?\d+$/.test(left.trim())) targetMsgId = left.trim();
            rawEmoji = (right || "").trim();
          }
          const emojiId = resolveReactionEmojiId(rawEmoji);
          if (targetMsgId && emojiId) {
            setMsgEmojiLike(conn, { messageId: targetMsgId, emojiId, set: true })
              .then(() => log(`Reacted to msg ${targetMsgId} with emoji ${emojiId}`))
              .catch((err) => log(`Failed to react msg ${targetMsgId}:`, err?.message || String(err)));
          }
        }
      }
      if (!strippedReply) {
        return { replied: true };
      }
    }
    const cleanReply = String(chatKey || "").endsWith(":work")
      ? (/^<reply:[^>]+>/i.test(strippedReply)
        ? strippedReply.replace(/^(<reply:[^>]+>)\s*/i, "$1[工作] ")
        : `[工作] ${strippedReply}`)
      : strippedReply;
    try {
      const res = await sendFormattedQQMessage({
        targetType: relayTarget.targetType,
        targetId: relayTarget.targetId,
        text: cleanReply,
        replyToMessageId: relayTarget.replyToMessageId,
        atUserId: relayTarget.atUserId,
        batchItems: relayTarget.batchItems || [],
        isOwner: !isRestricted,
      });
      if (res?.ok && !res.dryRun) {
        try {
          const logCleanText = stripInlineMemoryTags(cleanReply).cleaned
            .replace(/<sticker:[^>]+>/gi, "")
            .replace(/<reply:[^>]+>/gi, "")
            .replace(/\|\|\|/g, " ")
            .trim();
          appendChatLog({
            chatKey,
            senderId: selfId || "bot",
            senderName: cfg.botName || "我",
            messageId: "",
            text: logCleanText || cleanReply.replace(/\|\|\|/g, " "),
          });
          // Mark bot's own just-sent reply as seen in convId so it isn't re-injected as history next turn
          const latest = getRecentChatLog(chatKey, 1);
          if (latest[0]?.id && convId) {
            getSeenSet(convId).add(latest[0].id);
          }
        } catch {}
      }
      log(
        `Relayed direct reply to ${chatKey} (sent=${res?.sentCount || 0}, dryRun=${Boolean(res?.dryRun)}${res?.savedInlineMemories ? `, inlineMem=${res.savedInlineMemories}` : ""})`,
      );
      return { replied: Boolean(res?.ok && (res?.sentCount || 0) > 0) };
    } catch (err) {
      log(`Direct relay failed for ${chatKey}:`, err?.message || String(err));
      return { replied: false };
    }
    } finally {
      if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
    }
  });
}

function truncateText(text, maxLen = MAX_MSG_CHARS) {
  const clean = String(text || "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function isNoiseOnlyMessage(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  const stripped = t.replace(/\[(?:表情|商城表情)\]/g, "").trim();
  if (!stripped) return true;
  return /^[\s\p{P}\p{S}]+$/u.test(stripped);
}

async function buildBridgePrompt({
  chatKey,
  targetType,
  targetId,
  isOwner,
  ownerQQ = "",
  botName = "",
  items,
  includePersona = true,
  persona = null,
  personaUpdated = false,
  extraContext = "",
  convId = null,
}) {
  const scopes = targetType === "private"
    ? ["global", `user:${targetId}`, `private:${targetId}`]
    : ["global", `group:${targetId}`];

  const personaBlock = personaUpdated && persona
    ? [`[PERSONA_UPDATED: 已更新人设为「${persona.name}」，请按系统提示词中的最新人设回复]`]
    : [];

  const currentCfg = loadConfig();
  const budgets = resolveContextBudgets(currentCfg);

  const lines = [
    `[QQ_BRIDGE] ${chatKey} isOwner=${isOwner}`,
    ...personaBlock,
  ];
  if (isOwner && targetType === "private" && !restartNotifiedChats.has(chatKey)) {
    lines.push(`[GATEWAY_RESTARTED at ${GATEWAY_STARTED_TIME_STR}]`);
  }

  // Inject up to maxRecentContextLines preceding chat messages (deduplicated against current batch and earlier turns)
  let seenLogIds = [];
  if (budgets.maxRecentContextLines > 0) {
    const recentRes = collectRecentContextLines(chatKey, items, convId, ownerQQ, budgets.maxRecentContextLines);
    seenLogIds = recentRes.logIds;
    if (recentRes.lines.length > 0) {
      lines.push("[RECENT]", ...recentRes.lines);
    }
  }

  const speakerIds = new Set();
  for (const item of items) {
    speakerIds.add(item.senderId);
    const meta = [
      item.messageId ? `msg=${item.messageId}` : "",
      item.mentionedSelf ? "@" : "",
      ownerQQ && String(item.senderId) === String(ownerQQ) ? "老大" : "",
    ].filter(Boolean).join(" ");
    const tag = meta ? `[${meta}] ` : "";
    const isDirectItem = targetType === "private"
      || Boolean(item.mentionedSelf)
      || Boolean(botName && String(item.text || "").includes(botName));
    // Owner instructions carry code and file context; truncating them breaks coding requests.
    const msgLimit = isOwner ? OWNER_MSG_CHARS : (isDirectItem ? budgets.maxDirectMsgChars : budgets.maxMsgChars);
    lines.push(`- ${tag}${item.senderName}(${item.senderId}): ${safeTruncate(item.text, msgLimit)}`);
  }

  if (extraContext) {
    lines.push(extraContext);
  }

  const profiles = [];
  const seenProfiles = [];
  const seenProfileMap = convId ? getSeenProfileMap(convId) : null;
  for (const uid of speakerIds) {
    const prof = getUserProfile(uid);
    if (prof && (prof.impression || prof.relationship)) {
      const entry = `${prof.nickname || uid}:${[prof.relationship, prof.impression].filter(Boolean).join("/")}`;
      const uidKey = String(uid);
      if (seenProfileMap && seenProfileMap.get(uidKey) === entry) continue;
      profiles.push(entry);
      seenProfiles.push([uidKey, entry]);
    }
  }
  if (profiles.length > 0) {
    lines.push(`[PROFILES] ${profiles.join("; ")}`);
  }

  // Pre-fetch top relevant memories locally (zero extra LLM tool-call roundtrip, deduplicated per session,
  // and restricted strictly to people participating in or mentioned by the current message)
  const seenMemIds = [];
  if (budgets.maxMemoriesPerTurn > 0) try {
    const activeIds = new Set([...speakerIds].map((id) => String(id)));
    const fullTurnText = [
      ...items.map((i) => `${i.senderName || ""} ${i.text || ""}`),
      String(extraContext || ""),
    ].join("\n");
    for (const m of fullTurnText.matchAll(/@(\d{5,15})\b|\((\d{5,15})\)/g)) {
      const mentionedUid = m[1] || m[2];
      if (mentionedUid && (!selfId || mentionedUid !== String(selfId))) {
        activeIds.add(mentionedUid);
      }
    }

    const memScopes = [...scopes];
    for (const uid of activeIds) {
      const us = `user:${uid}`;
      if (!memScopes.includes(us)) memScopes.push(us);
    }
    const queryText = items.map((i) => i.text).join(" ").slice(0, 200);
    const seenMemSet = convId ? getSeenMemSet(convId) : null;
    const rawMems = await searchMemoriesHybrid({
      query: queryText,
      allowedScopes: memScopes,
      limit: Math.max(16, budgets.maxMemoriesPerTurn * 4),
      strictMatch: !includePersona,
      excludeDiary: true,
      touch: false,
    });
    const mems = rawMems
      .filter((m) => {
        if (seenMemSet && seenMemSet.has(m.id)) return false;
        if (isSelfMemoryCandidate(m, { selfId, cfg: currentCfg })) return false;
        const scopeUidMatch = String(m.scope || "").match(/^(?:user|private):(\d{5,15})$/);
        const targetUid = String(m.about_qq || (scopeUidMatch ? scopeUidMatch[1] : "")).trim();
        if (targetUid) {
          if (activeIds.has(targetUid)) return true;
          const targetName = String(m.about_name || "").trim();
          if (targetName.length >= 2 && fullTurnText.includes(targetName)) return true;
          return false;
        }
        return true;
      })
      .slice(0, budgets.maxMemoriesPerTurn);
    if (mems.length > 0) {
      for (const m of mems) seenMemIds.push(m.id);
      touchMemories(seenMemIds);
      const compact = mems.map((m) => `${m.subject ? m.subject + ":" : ""}${truncateText(m.content, 96)}`).join(" | ");
      lines.push(`[MEMORIES] ${compact}`);
    }
  } catch {}

  return { text: lines.join("\n"), seenLogIds, seenMemIds, seenProfiles };
}

async function replyCommandOutput(evt, text) {
  const cfg = loadConfig();
  const conn = resolveOneBotConnection(cfg);
  const segs = buildMessageSegments({ text });
  if (evt.message_type === "group" && evt.group_id) {
    await sendGroupMsg(conn, String(evt.group_id), segs);
  } else if (evt.user_id) {
    await sendPrivateMsg(conn, String(evt.user_id), segs);
  }
}

async function resolveStealImageSource(evt, cfg, replyToId) {
  const pickSource = async (imgs) => {
    for (const img of imgs) {
      if (img?.url && /^https?:\/\/|^file:\/\//i.test(img.url)) return img.url;
      if (img?.path && fs.existsSync(img.path)) return img.path;
      if (img?.file && fs.existsSync(img.file)) return img.file;
      if (img?.file) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const info = await getImageInfo(conn, img.file);
          const resolved = String(info?.url || info?.file || "").trim();
          if (resolved) return resolved;
        } catch {}
      }
    }
    return "";
  };

  const direct = await pickSource(extractAnyImagesFromEvent(evt));
  if (direct) return direct;

  if (replyToId) {
    try {
      const conn = resolveOneBotConnection(cfg);
      const orig = await getMsg(conn, replyToId);
      const fromReply = await pickSource(extractAnyImagesFromEvent(orig || {}));
      if (fromReply) return fromReply;
    } catch {}
  }
  return "";
}

function formatQuotaResetTime(isoText) {
  const s = String(isoText || "").trim();
  if (!s) return "";
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return s;
  const partsOf = (d) => {
    const map = {};
    for (const p of new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(d)) {
      map[p.type] = p.value;
    }
    return map;
  };
  const nowP = partsOf(new Date());
  const tgtP = partsOf(dt);
  const hm = `${tgtP.hour}:${tgtP.minute}`;
  if (nowP.year === tgtP.year && nowP.month === tgtP.month && nowP.day === tgtP.day) {
    return `今天 ${hm} 重置`;
  }
  const tomorrow = new Date(Date.now() + 86400_000);
  const tomP = partsOf(tomorrow);
  if (tomP.year === tgtP.year && tomP.month === tgtP.month && tomP.day === tgtP.day) {
    return `明天 ${hm} 重置`;
  }
  return `${tgtP.month}-${tgtP.day} ${hm} 重置`;
}

function formatQuotaOutput(raw) {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";

  const mapModelGroup = (name) => {
    const low = name.toLowerCase();
    if (low === "gemini models") return "Gemini 模型";
    if (low === "claude and gpt models") return "Claude / GPT 模型";
    return name.replace(/\bmodels\b/gi, "模型").replace(/\band\b/gi, "/").trim();
  };

  const mapMetric = (metric) => {
    const low = metric.toLowerCase();
    if (low.includes("five hour") || low.includes("5-hour") || low.includes("5 hour")) {
      return { label: "5小时剩余", order: 1 };
    }
    if (low.includes("daily") || low.includes("day")) {
      return { label: "今日剩余", order: 2 };
    }
    if (low.includes("weekly") || low.includes("week")) {
      return { label: "本周剩余", order: 3 };
    }
    if (low.includes("monthly") || low.includes("month")) {
      return { label: "本月剩余", order: 4 };
    }
    const translated = metric
      .replace(/limit\s+remaining/gi, "限额剩余")
      .replace(/remaining/gi, "剩余")
      .replace(/limit/gi, "限额")
      .trim();
    return { label: translated || metric, order: 9 };
  };

  const groups = new Map();
  const fallbackLines = [];

  for (const line of lines) {
    const cols = line.includes("\t")
      ? line.split("\t").map((c) => c.trim())
      : line.split(/\s{2,}/).map((c) => c.trim());
    if (cols.length >= 3) {
      const groupName = mapModelGroup(cols[0]);
      const { label, order } = mapMetric(cols[1]);
      const value = cols[2];
      const resetText = formatQuotaResetTime(cols[3] || "");
      if (!groups.has(groupName)) groups.set(groupName, []);
      groups.get(groupName).push({ label, order, value, resetText });
    } else {
      fallbackLines.push(line);
    }
  }

  if (groups.size === 0) {
    return `📈 模型剩余额度\n${fallbackLines.join("\n")}`;
  }

  const out = ["📈 模型剩余额度"];
  for (const [groupName, items] of groups.entries()) {
    items.sort((a, b) => a.order - b.order);
    out.push(`【${groupName}】`);
    for (const item of items) {
      const resetPart = item.resetText ? `（${item.resetText}）` : "";
      out.push(`· ${item.label}：${item.value}${resetPart}`);
    }
  }
  if (fallbackLines.length > 0) {
    out.push(...fallbackLines);
  }
  return out.join("\n");
}

async function handleOwnerSlashCommand(evt, text, cfg, { replyToId = null, images = [] } = {}) {
  const trimmed = String(text || "")
    .replace(/\[(?:图片|商城表情|表情)(?::[^\]]+)?\]/g, "")
    .replace(new RegExp(`@${selfId}\\s*`, "g"), "")
    .trim();
  if (!trimmed.startsWith("/")) return false;
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const arg = parts.slice(1).join(" ").trim();

  if (cmd === "/收图" || cmd === "/偷图") {
    const targetUrl = await resolveStealImageSource(evt, cfg, replyToId);
    if (!targetUrl) {
      await replyCommandOutput(evt, "请引用回复一条带表情/图片的消息发送 `/偷图` 或 `/偷图 标签`（也可附带图片发送）。");
      return true;
    }
    const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${evt.user_id}`;
    const senderId = String(evt.user_id || "");
    if (!arg) {
      const pendingKey = `${chatKey}:${senderId}`;
      pendingStealStickers.set(pendingKey, {
        url: targetUrl,
        chatKey,
        expiresAt: Date.now() + 2 * 60 * 1000,
      });
      const { builtinTags, extraCustom } = listAvailableStickerTags();
      const lines = [
        "已抓到这张图啦！请直接回复要打的标签（多个标签用空格隔开，2分钟内有效，回「取消」放弃）：",
        `常用情绪标签：${builtinTags.join("、")}`,
      ];
      if (extraCustom.length > 0) {
        lines.push(`已有自定义标签：${extraCustom.join("、")}`);
      }
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    try {
      const saved = await stealStickerFromUrl({
        url: targetUrl,
        tags: arg,
        note: `主人收录 ${arg}`,
        sourceChat: chatKey,
      });
      await replyCommandOutput(
        evt,
        saved.existed
          ? `这张表情已经在库里啦，已补充标签：${saved.tags}`
          : `已收图到本地表情库喵！标签：${saved.tags}`,
      );
    } catch (err) {
      await replyCommandOutput(evt, `收图失败：${err?.message || err}`);
    }
    return true;
  }
  if (cmd === "/偷图标签" || cmd === "/收图标签" || cmd === "/偷图列表" || cmd === "/收图列表") {
    const { total, tags } = summarizeCustomStickerTags();
    if (total === 0) {
      await replyCommandOutput(evt, "还没有收录任何自定义表情喵~ 引用图片发 `/收图 标签` 就能收图啦。");
      return true;
    }
    const tagStr = tags.length > 0
      ? tags.map((t) => `${t.tag}(${t.count})`).join("、")
      : "暂无标签";
    await replyCommandOutput(evt, `已收录自定义表情共 ${total} 张：\n${tagStr}`);
    return true;
  }
  if (cmd === "/早报") {
    const brief = await buildMorningBrief(cfg);
    await replyCommandOutput(evt, brief);
    return true;
  }

  if (cmd === "/status") {
    await replyCommandOutput(
      evt,
      `状态: ${cfg.paused ? "已暂停" : "运行中"} | 试运行: ${cfg.dryRun ? "开" : "关"} | 人设: ${cfg.activePersona}`,
    );
    return true;
  }
  if (cmd === "/pause" || cmd === "/silent") {
    saveConfig({ ...cfg, paused: true });
    await replyCommandOutput(evt, "已进入静音暂停状态（指令仍可用）。");
    return true;
  }
  if (cmd === "/resume" || cmd === "/active") {
    saveConfig({ ...cfg, paused: false });
    await replyCommandOutput(evt, "已恢复运行。");
    return true;
  }
  if (cmd === "/dryrun") {
    const next = arg === "off" || arg === "false" ? false : true;
    saveConfig({ ...cfg, dryRun: next });
    await replyCommandOutput(evt, `试运行模式已${next ? "开启" : "关闭"}。`);
    return true;
  }
  if (cmd === "/persona" && arg) {
    const p = getPersona(arg);
    if (!p) {
      await replyCommandOutput(evt, `未找到人设卡: ${arg}`);
    } else {
      saveConfig({ ...cfg, activePersona: p.id });
      try { syncCatWorkspace(p); } catch {}
      await replyCommandOutput(evt, `已切换人设卡为: ${p.name} (${p.id})，已同步至系统提示词`);
    }
    return true;
  }
  if (cmd === "/blacklist" || cmd === "/黑名单") {
    const list = listBlockedUsers();
    if (list.length === 0) {
      await replyCommandOutput(evt, "当前黑名单为空。");
    } else {
      const lines = list.slice(0, 20).map((u) => `- ${u.userId} [${u.category === "manual" ? "手动" : u.category}]${u.reason ? ` ${u.reason}` : ""}`);
      await replyCommandOutput(evt, `黑名单（共 ${list.length} 人，解封请用 /解封 <QQ>）：\n${lines.join("\n")}`);
    }
    return true;
  }
  if (cmd === "/ban" || cmd === "/拉黑") {
    let targetQQ = (arg.match(/\d{5,15}/) || [])[0] || "";
    if (!targetQQ && replyToId) {
      try {
        const conn = resolveOneBotConnection(cfg);
        const orig = await getMsg(conn, replyToId);
        const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
        if (/^\d{5,15}$/.test(uid)) targetQQ = uid;
      } catch {}
    }
    if (!targetQQ) {
      await replyCommandOutput(evt, "请发送 `/拉黑 <QQ号>`，或直接引用对方消息回复 `/拉黑`。");
      return true;
    }
    if ((cfg.ownerQQ && targetQQ === String(cfg.ownerQQ)) || (selfId && targetQQ === String(selfId))) {
      await replyCommandOutput(evt, "不能拉黑主人或机器人自己喵~");
      return true;
    }
    const reasonText = arg.replace(targetQQ, "").replace(/^[@\s]+/, "").trim() || "主人手动拉黑";
    blockUser(targetQQ, { category: "manual", reason: reasonText });
    await replyCommandOutput(evt, `已将 ${targetQQ} 加入静默黑名单（以后不再看、不记、不回他的消息）。解封请用 /解封 ${targetQQ}`);
    return true;
  }
  if (cmd === "/unban" || cmd === "/解封" || cmd === "/解除拉黑") {
    let targetQQ = (arg.match(/\d{5,15}/) || [])[0] || "";
    if (!targetQQ && replyToId) {
      try {
        const conn = resolveOneBotConnection(cfg);
        const orig = await getMsg(conn, replyToId);
        const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
        if (/^\d{5,15}$/.test(uid)) targetQQ = uid;
      } catch {}
    }
    if (!targetQQ) {
      await replyCommandOutput(evt, "请发送 `/解封 <QQ号>`，或引用对方消息回复 `/解封`。");
      return true;
    }
    const ok = unblockUser(targetQQ);
    await replyCommandOutput(evt, ok ? `已解除 ${targetQQ} 的黑名单限制。` : `黑名单里没有找到 ${targetQQ}。`);
    return true;
  }
  if (cmd === "/model" && arg) {
    const parts = arg.split(/\s+/);
    const targetKey = evt.message_type === "group" && evt.group_id
      ? `group:${evt.group_id}`
      : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
    if (parts[0] === "global" && parts[1]) {
      const fam = normalizeModelFamily(parts[1]);
      const patch = { modelFamily: fam };
      if (parts[2]) patch.thinkingLevel = parts[2];
      manualTierLocks.delete(targetKey);
      onceTierHints.delete(targetKey);
      const updated = saveConfig({ ...cfg, ...patch });
      await replyCommandOutput(evt, `已切换全局默认模型为: ${updated.modelFamily} (${updated.thinkingLevel}) -> ${resolveModelId(updated)}`);
      return true;
    }
    if (parts[0] === "default" || parts[0] === "reset") {
      const chatModels = { ...(cfg.chatModels || {}) };
      delete chatModels[targetKey];
      manualTierLocks.delete(targetKey);
      onceTierHints.delete(targetKey);
      const updated = saveConfig({ ...cfg, chatModels });
      await replyCommandOutput(evt, `当前会话（${targetKey}）已恢复跟随全局模型：${resolveModelId(updated)}`);
      return true;
    }
    const [rawFam, lvl] = parts;
    const fam = normalizeModelFamily(rawFam);
    const resolved = resolveModelId({ ...cfg, modelFamily: fam, thinkingLevel: lvl || cfg.thinkingLevel });
    const chatModels = { ...(cfg.chatModels || {}), [targetKey]: resolved };
    manualTierLocks.delete(targetKey);
    onceTierHints.delete(targetKey);
    saveConfig({ ...cfg, chatModels });
    await replyCommandOutput(evt, `已为当前会话（${targetKey}）单独切换模型为: ${resolved}（不影响其他会话；发 /model default 恢复全局）`);
    return true;
  }
  if (cmd === "/think" || cmd === "/tier") {
    if (evt.message_type === "group") {
      await replyCommandOutput(evt, "思考档位自动路由和 /think 锁档目前仅对主人私聊生效喵~（群聊切模型请用 /model）");
      return true;
    }
    const targetKey = getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
    const sub = String(arg || "").trim().toLowerCase();
    if (!sub || sub === "status") {
      const enabled = cfg.autoThinkingRouter !== false;
      const lock = manualTierLocks.get(targetKey);
      const last = lastRoutedTier.get(targetKey);
      const lines = [
        `思考档位路由状态（${targetKey}）：`,
        `· 自动前置路由：${enabled ? "开启" : "关闭"}`,
        `· 手动锁档：${lock ? lock.tier : "无（自动）"}`,
        `· 基准模型：${resolveChatModelId(cfg, targetKey)}`,
      ];
      if (last) {
        lines.push(`· 上轮结果：${last.tier} -> ${last.model}（${last.source}: ${last.reason}）`);
      }
      lines.push("用法：/think auto | low | medium | high | on | off");
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (sub === "auto" || sub === "default" || sub === "unlock") {
      manualTierLocks.delete(targetKey);
      onceTierHints.delete(targetKey);
      await replyCommandOutput(evt, `已解除 ${targetKey} 的手动锁档，恢复自动前置路由喵~`);
      return true;
    }
    if (sub === "on" || sub === "enable") {
      saveConfig({ ...cfg, autoThinkingRouter: true });
      await replyCommandOutput(evt, "已开启主人私聊自动思考档位前置路由喵~");
      return true;
    }
    if (sub === "off" || sub === "disable") {
      saveConfig({ ...cfg, autoThinkingRouter: false });
      await replyCommandOutput(evt, "已关闭自动思考档位前置路由（将固定使用当前基准模型）。");
      return true;
    }
    if (sub === "low" || sub === "medium" || sub === "high") {
      manualTierLocks.set(targetKey, { tier: sub, lockedAt: Date.now() });
      onceTierHints.delete(targetKey);
      const nextModel = applyTierToModelId(resolveChatModelId(cfg, targetKey), sub, cfg);
      await replyCommandOutput(evt, `已手动锁定 ${targetKey} 思考档位为 ${sub}（${nextModel}）；发 /think auto 恢复自动路由喵~`);
      return true;
    }
    await replyCommandOutput(evt, "用法：/think [status|auto|low|medium|high|on|off]");
    return true;
  }
  if (cmd === "/记忆" || cmd === "/memories") {
    const pageSize = 15;
    const page = Math.max(1, parseInt(arg || "1", 10) || 1);
    const offset = (page - 1) * pageSize;
    const { total, memories } = listMemories({ limit: pageSize, offset });
    if (total === 0) {
      await replyCommandOutput(evt, "当前还没有保存任何记忆。");
      return true;
    }
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (memories.length === 0) {
      await replyCommandOutput(evt, `第 ${page} 页没有记忆（共 ${total} 条，总计 ${totalPages} 页）。`);
      return true;
    }
    const tierNames = { 0: "永久", 1: "琐碎", 2: "一般", 3: "重要", 4: "短暂", 5: "小事" };
    const groupOrder = (scope) => {
      if (scope.startsWith("private:")) return 0;
      if (scope.startsWith("group:")) return 1;
      if (scope.startsWith("user:")) return 2;
      return 3;
    };
    const formatScopeHeading = (scope, items) => {
      if (scope.startsWith("private:")) {
        const qq = scope.slice(8);
        const prof = getUserProfile(qq);
        const isBoss = cfg.ownerQQ && qq === String(cfg.ownerQQ);
        const name = prof?.nickname || items.find((x) => x.about_name)?.about_name || "";
        return isBoss ? `【私聊 · 老大(${qq})】` : `【私聊 · ${name ? `${name}(${qq})` : qq}】`;
      }
      if (scope.startsWith("group:")) {
        return `【群聊 · ${scope.slice(6)}】`;
      }
      if (scope.startsWith("user:")) {
        const qq = scope.slice(5);
        const prof = getUserProfile(qq);
        const name = prof?.nickname || items.find((x) => x.about_name)?.about_name || "";
        return `【人物 · ${name ? `${name}(${qq})` : qq}】`;
      }
      return "【全局记忆】";
    };
    const buckets = new Map();
    for (const m of memories) {
      const sc = String(m.scope || "global");
      if (!buckets.has(sc)) buckets.set(sc, []);
      buckets.get(sc).push(m);
    }
    const sortedScopes = [...buckets.keys()].sort((a, b) => groupOrder(a) - groupOrder(b) || a.localeCompare(b));
    const sections = [];
    for (const sc of sortedScopes) {
      const list = buckets.get(sc);
      const heading = formatScopeHeading(sc, list);
      const rows = list.map((m) => {
        const person = m.about_name || (m.about_qq ? `QQ:${m.about_qq}` : "") || m.subject || "";
        const personTag = person ? `${person}: ` : "";
        const tName = tierNames[m.tier] || `T${m.tier}`;
        const body = safeTruncate(String(m.content || "").replace(/\s+/g, " "), 55);
        return `  #${m.id} [${tName}] ${personTag}${body}`;
      });
      sections.push(`${heading}\n${rows.join("\n")}`);
    }
    await replyCommandOutput(evt, `记忆列表（第 ${page}/${totalPages} 页，共 ${total} 条）：\n${sections.join("\n")}`);
    return true;
  }
  if (cmd === "/token" || cmd === "/tokens" || cmd === "/用量") {
    const arg = String(parts[1] || "24h").trim().toLowerCase();
    let rangeHours = 24;
    let rangeLabel = "最近 24 小时";
    if (arg === "7d" || arg === "7" || arg === "168" || arg === "week") {
      rangeHours = 168;
      rangeLabel = "最近 7 天";
    } else if (arg === "30d" || arg === "30" || arg === "720" || arg === "month") {
      rangeHours = 720;
      rangeLabel = "最近 30 天";
    } else if (arg === "all" || arg === "0" || arg === "全部") {
      rangeHours = 0;
      rangeLabel = "全部时间";
    }
    const fmtTok = (n) => {
      const v = Number(n) || 0;
      if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
      if (v >= 10_000) return `${(v / 1000).toFixed(1)}k`;
      if (v >= 1_000) return `${(v / 1000).toFixed(2)}k`;
      return String(v);
    };
    const isGroupCmd = evt.message_type === "group" && Boolean(evt.group_id);
    const scopeChatKey = isGroupCmd ? `group:${evt.group_id}` : "";
    const stats = getTokenUsageStats({ rangeHours, chatKey: scopeChatKey });
    const s = stats.summary || {};
    const curModel = resolveModelId(cfg);
    const scopeTitle = isGroupCmd ? `本群 · ${rangeLabel}` : rangeLabel;
    if (!s.calls) {
      await replyCommandOutput(evt, `📊 Token 用量（${scopeTitle}）\n当前模型：${curModel}\n暂无消耗记录。`);
      return true;
    }
    const lines = [
      `📊 Token 用量（${scopeTitle}）`,
      `当前模型：${curModel}`,
      `总消耗：${fmtTok(s.totalTokens)}（${s.calls} 次调用${s.estimatedCalls > 0 ? `，含 ${s.estimatedCalls} 次估算` : ""}）`,
      `KV Cache 命中率：${s.cacheHitRate}%（命中 ${fmtTok(s.cachedReadTokens)}）`,
      `输入 / 输出 / 思考：${fmtTok(s.inputTokens)} / ${fmtTok(s.outputTokens)} / ${fmtTok(s.thoughtTokens)}（思考占比 ${s.thoughtRatio}%）`,
      `有效回复：${fmtTok(s.replyTokens)}（${s.replyCalls} 次） | 沉默(NO_REPLY)：${s.silentRatio}%（${fmtTok(s.silentTokens)} · ${s.silentCalls} 次）`,
    ];
    if (!isGroupCmd && stats.byChat?.length > 0) {
      lines.push("— 分会话 Top5 —");
      for (const c of stats.byChat.slice(0, 5)) {
        lines.push(`· ${c.chatKey}: ${fmtTok(c.totalTokens)} (${c.calls}次, 缓存${c.cacheHitRate}%, 沉默${c.silentRatio}%)`);
      }
    }
    await replyCommandOutput(evt, lines.join("\n"));
    return true;
  }
  if (cmd === "/help" || cmd === "/帮助") {
    const helpLines = [
      "📖 主人可用指令列表：",
      "· /help | /帮助 — 查看本指令列表",
      "· /status — 查看机器人运行状态",
      "· /额度 | /quota — 查询模型剩余额度（不花 token）",
      "· /token | /用量 [24h|7d|30d|all] — 查看 Token 消耗统计",
      "· /model <模型> — 切换当前模型",
      "· /persona <人设> — 切换人设",
      "· /reset | /老吴 — 重置当前会话上下文",
      "· /记忆 | /memories — 查看记忆",
      "· /整理记忆 | /distill — 手动触发记忆整理",
      "· /早报 — 手动触发早报",
      "· /收图 | /偷图 | /收图列表 — 表情包收藏与标签查看",
      "· /pause | /resume | /dryrun — 暂停 / 恢复 / 演练模式",
      "· /重启 | /restart — 重启网关服务",
      "· /黑名单 | /拉黑 | /解封 — 黑名单管理",
    ];
    await replyCommandOutput(evt, helpLines.join("\n"));
    return true;
  }
  if (cmd === "/重启" || cmd === "/restart") {
    await replyCommandOutput(evt, "🔄 收到！正在重启网关服务，稍等几秒就好~");
    setTimeout(() => {
      try {
        const startScript = "/opt/hepcat-bot/start-acp.sh";
        const logPath = "/root/logs/hepcat.log";
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        const cmdStr = fs.existsSync(startScript)
          ? `sleep 1; exec "${startScript}" >> "${logPath}" 2>&1`
          : `sleep 1; exec "${process.execPath}" "${fileURLToPath(import.meta.url)}" >> "${logPath}" 2>&1`;
        const child = spawn("/bin/bash", ["-c", cmdStr], {
          detached: true,
          stdio: "ignore",
          env: process.env,
        });
        child.unref();
      } catch (err) {
        log(`restart spawn failed: ${err?.message || String(err)}`);
      }
      process.exit(0);
    }, 600);
    return true;
  }
  if (cmd === "/额度" || cmd === "/quota") {
    try {
      const { stdout, stderr } = await promisify(execFile)("agy", ["-p", "/quota"], {
        timeout: 30000,
        env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin" },
      });
      const raw = String(stdout || stderr || "").trim();
      const formatted = raw ? formatQuotaOutput(raw) : "";
      await replyCommandOutput(evt, formatted || "未获取到额度信息，请稍后再试。");
    } catch (err) {
      await replyCommandOutput(evt, `查询额度失败：${err?.message || String(err)}`);
    }
    return true;
  }
  if (cmd === "/整理记忆" || cmd === "/distill") {
    if (!isMemoryDistillReady(cfg)) {
      await replyCommandOutput(evt, "DeepSeek 后台记忆整理未就绪：请先在面板配置 DeepSeek 外审 API 并开启「启用 DeepSeek 后台记忆整理」。");
      return true;
    }
    const res = await runMemoryDistillCycle(cfg, { selfId, force: true, log });
    if (!res.ok) {
      await replyCommandOutput(evt, `记忆整理跳过：${res.reason}`);
      return true;
    }
    if (res.results.length === 0) {
      await replyCommandOutput(evt, "当前没有足够的未整理新聊天记录。");
      return true;
    }
    const summary = res.results
      .map((r) => `${r.chatKey}: 处理${r.processed}条 -> 新增${r.saved}条记忆 / 淘汰${r.superseded}条 / 画像${r.profiles}个`)
      .join("\n");
    await replyCommandOutput(evt, `DeepSeek 记忆整理完成：\n${summary}`);
    return true;
  }
  if (cmd === "/reset" || cmd === "/老吴") {
    const targetKey = evt.message_type === "group" && evt.group_id
      ? `group:${evt.group_id}`
      : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
    const oldConvId = getChatSession(targetKey)?.conversationId;
    const deleted = deleteChatSession(targetKey);
    onceTierHints.delete(targetKey);
    lastRoutedTier.delete(targetKey);
    abortChatInFlight(targetKey);
    if (oldConvId) {
      cleanupOldConversation(oldConvId).catch(() => {});
    }
    if (evt.message_type === "group" && evt.group_id) {
      const gid = String(evt.group_id);
      if (groupTimers.has(gid)) {
        clearTimeout(groupTimers.get(gid));
        groupTimers.delete(gid);
      }
      groupBuffers.delete(gid);
      groupFollowUpState.delete(gid);
      groupChimeInState.delete(gid);
    }
    await replyCommandOutput(
      evt,
      deleted
        ? `已重置当前会话（${targetKey}），下一条消息会开启全新对话（长期记忆保留）。`
        : `当前会话（${targetKey}）本就是空的，下一条消息会直接开新对话。`,
    );
    return true;
  }
  return false;
}

async function flushGroupBuffer(groupId) {
  groupTimers.delete(groupId);
  const rawItems = groupBuffers.get(groupId);
  groupBuffers.delete(groupId);
  if (!rawItems || rawItems.length === 0) return;

  const seenMsgIds = getProcessedMsgSet(groupId);
  const items = rawItems.filter((m) => !m.messageId || !seenMsgIds.has(String(m.messageId)));
  if (items.length === 0) return;

  const cfg = loadConfig();
  if (cfg.paused) return;
  const budgets = resolveContextBudgets(cfg);
  const followUpMax = Math.max(0, Math.min(10, Math.round(Number(cfg.groupFollowUpReplies) || 0)));
  const hasExplicitTrigger = items.some(
    (m) => m.mentionedSelf || (cfg.botName && m.text.includes(cfg.botName)),
  );
  const hasTrigger = !cfg.requireMentionInGroup || hasExplicitTrigger;
  let isChimeInTurn = false;
  let isFollowUpTurn = false;
  if (!hasTrigger) {
    const fState = groupFollowUpState.get(groupId);
    if (fState && fState.remaining > 0 && Date.now() <= fState.expiresAt) {
      // Do not stack concurrent follow-up turns while the previous reply is still inferring
      if (activeGroupDispatches.has(groupId)) {
        return;
      }
      isFollowUpTurn = true;
    } else {
      if (fState) groupFollowUpState.delete(groupId);
      const cState = groupChimeInState.get(groupId);
      if (!cState || cState.remaining <= 0 || Date.now() > cState.expiresAt) {
        if (cState) groupChimeInState.delete(groupId);
        return;
      }
      if (activeGroupDispatches.has(groupId)) {
        return;
      }
      const chimeInProb = Math.max(0, Math.min(100, Number(cfg.groupChimeInProbability) || 0));
      const chimeInHit = chimeInProb > 0 && (Math.random() * 100 < chimeInProb);
      if (!chimeInHit) {
        return;
      }
      isChimeInTurn = true;
    }
  }

  let candidateItems = items.slice(-budgets.maxGroupBatchItems);
  if (cfg.requireMentionInGroup && hasExplicitTrigger && items.length > budgets.maxGroupBatchItems) {
    const isTriggerItem = (m) => m.mentionedSelf || (cfg.botName && m.text.includes(cfg.botName));
    if (!candidateItems.some(isTriggerItem)) {
      const lastTrig = [...items].reverse().find(isTriggerItem);
      if (lastTrig) {
        candidateItems = [lastTrig, ...items.slice(-(budgets.maxGroupBatchItems - 1))];
      }
    }
  }
  const trimmedItems = candidateItems
    .filter((m) => {
      const isBossItem = cfg.ownerQQ && String(m.senderId) === String(cfg.ownerQQ);
      if (!isBossItem && isBlockedUser(m.senderId)) return false;
      if (checkInboundSafety(m.text).blocked) return false;
      return true;
    })
    .map((m) => {
      if (m.mentionedSelf) return m;
      const stripped = String(m.text || "").replace(/\[图片(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
      return { ...m, text: stripped, images: [] };
    })
    .filter((m) => m.mentionedSelf || Boolean(m.text));
  if (trimmedItems.length === 0) return;
  if (trimmedItems.every((m) => !m.mentionedSelf && isNoiseOnlyMessage(m.text))) {
    return;
  }
  if (isChimeInTurn && trimmedItems.length >= 2) {
    const nonEmpty = trimmedItems
      .map((m) => ({ senderId: String(m.senderId || ""), text: String(m.text || "").trim() }))
      .filter((m) => m.text);
    if (nonEmpty.length >= 2) {
      const lastText = nonEmpty[nonEmpty.length - 1].text;
      if (lastText.length <= 40) {
        const tailSenders = new Set();
        let tailCount = 0;
        for (let i = nonEmpty.length - 1; i >= 0; i--) {
          if (nonEmpty[i].text !== lastText) break;
          tailCount += 1;
          if (nonEmpty[i].senderId) tailSenders.add(nonEmpty[i].senderId);
        }
        if (tailCount >= 2 && tailSenders.size >= 2) {
          return;
        }
      }
    }
  }

  // Follow-up guard: skip batches where everyone is explicitly @mentioning someone else (not this bot)
  if (isFollowUpTurn && trimmedItems.every((m) => {
    const t = String(m.text || "");
    const mentions = [...t.matchAll(/@(\d{5,15})\b/g)].map((x) => x[1]);
    return mentions.length > 0 && (!selfId || !mentions.includes(String(selfId)));
  })) {
    return;
  }

  // DeepSeek smart chime-in / follow-up / name-only-mention gate (0 main-LLM token cost when skipping unrelated chatter)
  const hasAtMention = trimmedItems.some((m) => m.mentionedSelf);
  const hasOwnerNameMention = Boolean(cfg.ownerQQ && cfg.botName && trimmedItems.some((m) => String(m.senderId) === String(cfg.ownerQQ) && m.text.includes(cfg.botName)));
  const isNameOnlyTrigger = hasExplicitTrigger && !hasAtMention && !hasOwnerNameMention;
  if ((isChimeInTurn || isFollowUpTurn || isNameOnlyTrigger) && cfg.smartChimeInFilter !== false) {
    const rawPreview = trimmedItems.map((m) => `${m.senderName}: ${m.text}`).join("\n");
    const preview = isNameOnlyTrigger
      ? `[提示: 消息仅提到了机器人名字「${cfg.botName}」但未@，请判断对方是在直接对机器人说话，还是只是在跟别人聊起/吐槽机器人]\n${rawPreview}`
      : rawPreview;
    const gate = await shouldChimeInWithDeepSeek(preview, cfg);
    if (gate.checked && !gate.chimeIn) {
      const kind = isFollowUpTurn ? "follow-up" : (isNameOnlyTrigger ? "name-mention" : "chime-in");
      log(`DeepSeek ${kind} filter skipped group:${groupId} (${gate.reason})`);
      return;
    }
  }

  const chatKey = `group:${groupId}`;
  const isOwnerOnly = Boolean(cfg.ownerQQ && trimmedItems.every((m) => String(m.senderId) === cfg.ownerQQ));

  // Prefer explicit @mention over casual botName keyword match so casual mentions don't hijack quote targets
  const explicitMention = [...trimmedItems].reverse().find((m) => m.mentionedSelf);
  const lastTrigger = explicitMention
    || [...trimmedItems].reverse().find((m) => cfg.botName && m.text.includes(cfg.botName))
    || trimmedItems[trimmedItems.length - 1];
  const { extraContext, quotedText, imagePaths } = await resolveExtraContext(trimmedItems, cfg, { isGroup: true, isOwnerPrivate: false });

  // Layer 2: Optional DeepSeek / OpenAI-compatible multimodal semantic safety audit (text + quoted + forwards + images)
  if (!isOwnerOnly && isSafetyAuditReady(cfg)) {
    const nonOwnerLines = trimmedItems
      .filter((m) => !cfg.ownerQQ || String(m.senderId) !== String(cfg.ownerQQ))
      .map((m) => `${m.senderName}(${m.senderId}): ${m.text}`)
      .join("\n");
    const auditInput = quotedText ? `${nonOwnerLines}\n[QUOTED]\n${quotedText}` : nonOwnerLines;
    const audit = await auditWithDeepSeek(auditInput, cfg, imagePaths);
    if (audit.blocked) {
      if (audit.category !== "audit_error") {
        // Reset active Antigravity session for this group to purge any poisoned context
        const oldSess = getChatSession(chatKey);
        if (oldSess?.conversationId) {
          cleanupOldConversation(oldSess.conversationId).catch(() => {});
          deleteChatSession(chatKey);
        }
        const suspects = trimmedItems.filter((m) => !cfg.ownerQQ || String(m.senderId) !== String(cfg.ownerQQ));
        try {
          purgeChatLogMessages(
            chatKey,
            suspects.map((m) => m.messageId),
            suspects.map((m) => m.senderId),
          );
        } catch {}
        notifyOwnerSafetyAuditAlert(cfg, {
          chatKey,
          suspects,
          category: audit.category,
          reason: audit.reason,
          preview: auditInput,
        }).catch(() => {});
      }
      log(`DeepSeek audit blocked ${chatKey} (category=${audit.category}, reason=${audit.reason})`);
      return;
    }
  }
  for (const m of trimmedItems) {
    if (m.messageId) seenMsgIds.add(String(m.messageId));
  }

  let nextFollowUpRemaining = 0;
  if (cfg.requireMentionInGroup && hasExplicitTrigger) {
    nextFollowUpRemaining = followUpMax;
  } else if (isFollowUpTurn) {
    const fState = groupFollowUpState.get(groupId);
    if (fState) {
      nextFollowUpRemaining = Math.max(0, fState.remaining - 1);
      log(`Group ${groupId} follow-up reply triggered (remaining=${nextFollowUpRemaining})`);
    }
  }
  // Suspend follow-up window while this turn is inferring so no concurrent follow-up stacks behind it
  if (cfg.requireMentionInGroup) {
    groupFollowUpState.delete(groupId);
    if (isChimeInTurn) {
      groupChimeInState.delete(groupId);
      log(`Group ${groupId} chime-in quota consumed (1/1 within 2h window)`);
    }
  }

  activeGroupDispatches.add(groupId);
  try {
    const dispatchRes = await dispatchToAntigravity(
      chatKey,
      ({ includePersona, persona, personaUpdated, convId }) =>
        buildBridgePrompt({
          chatKey,
          targetType: "group",
          targetId: groupId,
          isOwner: isOwnerOnly,
          ownerQQ: cfg.ownerQQ,
          botName: cfg.botName,
          items: trimmedItems,
          includePersona,
          persona,
          personaUpdated,
          extraContext,
          convId,
        }),
      {
        targetType: "group",
        targetId: groupId,
        // Only set fallback quote when someone explicitly @mentioned the bot
        replyToMessageId: explicitMention?.messageId || undefined,
        atUserId: undefined,
        batchItems: trimmedItems,
      },
      { isRestricted: !isOwnerOnly, source: isFollowUpTurn ? "follow_up" : (isChimeInTurn ? "chime_in" : "chat"), imagePaths },
    );
    if (cfg.requireMentionInGroup) {
      if (dispatchRes?.replied && nextFollowUpRemaining > 0) {
        groupFollowUpState.set(groupId, { remaining: nextFollowUpRemaining, expiresAt: Date.now() + FOLLOW_UP_WINDOW_MS });
      } else {
        groupFollowUpState.delete(groupId);
      }
      if (dispatchRes?.replied && !isChimeInTurn) {
        groupChimeInState.set(groupId, { remaining: 1, expiresAt: Date.now() + CHIME_IN_WINDOW_MS });
      }
    }
  } catch (err) {
    log(`Failed to dispatch group ${groupId}:`, err?.message || String(err));
  } finally {
    activeGroupDispatches.delete(groupId);
  }
}

function enqueuePrivateBufferedItem(senderId, item, cfg) {
  const list = privateBuffers.get(senderId) || [];
  if (item.isPoke && list.length > 0 && list[list.length - 1]?.isPoke && list[list.length - 1]?.basePokeText === item.text) {
    const prev = list[list.length - 1];
    prev.pokeCount = (prev.pokeCount || 1) + 1;
    prev.text = `${prev.basePokeText.replace(/\]$/, "")} x${prev.pokeCount}]`;
  } else {
    list.push(item.isPoke ? { ...item, basePokeText: item.text, pokeCount: 1 } : item);
  }
  privateBuffers.set(senderId, list);
  if (privateTimers.has(senderId)) {
    clearTimeout(privateTimers.get(senderId));
    privateTimers.delete(senderId);
  }
  const flushPrivate = async () => {
    privateTimers.delete(senderId);
    const items = privateBuffers.get(senderId);
    privateBuffers.delete(senderId);
    if (!items || !items.length) return;
    const latestCfg = loadConfig();
    const latestIsOwner = Boolean(latestCfg.ownerQQ && String(senderId) === String(latestCfg.ownerQQ));
    if (!latestIsOwner && !latestCfg.allowPrivateNonOwner) return;
    const pChatKey = getOwnerPrivateChatKey(senderId, latestIsOwner);
    const allPokes = items.every((it) => Boolean(it.isPoke));
    try {
      const { extraContext, quotedText, imagePaths, videoPaths } = allPokes
        ? { extraContext: "", quotedText: "", imagePaths: [], videoPaths: [] }
        : await resolveExtraContext(items, latestCfg, { isGroup: false, isOwnerPrivate: latestIsOwner });
      if (!latestIsOwner && !allPokes && isSafetyAuditReady(latestCfg)) {
        const combinedText = items.map((it) => it.text).filter(Boolean).join("\n");
        const auditInput = quotedText ? `${combinedText}\n[QUOTED]\n${quotedText}` : combinedText;
        const audit = await auditWithDeepSeek(auditInput, latestCfg, imagePaths);
        if (audit.blocked) {
          if (audit.category !== "audit_error") {
            const oldSess = getChatSession(pChatKey);
            if (oldSess?.conversationId) {
              cleanupOldConversation(oldSess.conversationId).catch(() => {});
              deleteChatSession(pChatKey);
            }
            try {
              purgeChatLogMessages(pChatKey, items.map((it) => it.messageId).filter(Boolean), [senderId]);
            } catch {}
            notifyOwnerSafetyAuditAlert(latestCfg, {
              chatKey: pChatKey,
              suspects: items.map((it) => ({ senderId: it.senderId, senderName: it.senderName, text: it.text })),
              category: audit.category,
              reason: audit.reason,
              preview: auditInput,
            }).catch(() => {});
          }
          log(`DeepSeek audit blocked ${pChatKey} (category=${audit.category}, reason=${audit.reason})`);
          return;
        }
      }
      const routeItems = allPokes ? items : items.filter((it) => !it.isPoke);
      await dispatchToAntigravity(
        pChatKey,
        ({ includePersona, persona, personaUpdated, convId }) =>
          buildBridgePrompt({
            chatKey: pChatKey,
            targetType: "private",
            targetId: senderId,
            isOwner: latestIsOwner,
            ownerQQ: latestCfg.ownerQQ,
            botName: latestCfg.botName,
            items,
            includePersona,
            persona,
            personaUpdated,
            extraContext,
            convId,
          }),
        {
          targetType: "private",
          targetId: senderId,
          batchItems: items,
        },
        {
          isRestricted: !latestIsOwner,
          isOwner: latestIsOwner,
          source: allPokes ? "poke" : "chat",
          imagePaths,
          videoPaths,
          routeHint: {
            userText: routeItems.map((it) => it.text).filter(Boolean).join("\n"),
            quotedText,
            messageIds: routeItems.map((it) => it.messageId).filter(Boolean),
            isPoke: allPokes,
            hasImages: imagePaths.length > 0 || videoPaths.length > 0,
          },
        },
      );
    } catch (err) {
      log(`Failed to dispatch private ${senderId}:`, err?.message || String(err));
    }
  };
  const cfgDelay = Math.max(0, Number.isFinite(Number(cfg.privateDebounceMs)) ? Number(cfg.privateDebounceMs) : 5000);
  const allPokesNow = list.every((it) => Boolean(it.isPoke));
  const delay = allPokesNow ? Math.max(2000, Math.min(cfgDelay || 2500, 3000)) : cfgDelay;
  if (delay === 0 || list.length >= MAX_PRIVATE_BATCH_ITEMS) {
    flushPrivate().catch(() => {});
  } else {
    privateTimers.set(senderId, setTimeout(() => { flushPrivate().catch(() => {}); }, delay));
  }
}

async function handleOneBotEvent(evt) {
  if (!evt || typeof evt !== "object") return;
  if (evt.post_type === "meta_event") return;
  const evtSelfId = evt.self_id ? String(evt.self_id).trim() : "";
  const guardCfg = loadConfig();
  const expectedBotQQ = String(guardCfg?.botQQ || "").trim();
  if (expectedBotQQ && /^\d{5,15}$/.test(expectedBotQQ)) {
    if (evtSelfId && evtSelfId !== expectedBotQQ) {
      const now = Date.now();
      if (now - lastMismatchLogAt > 30000) {
        lastMismatchLogAt = now;
        log(`[Account Guard] Ignored event from QQ ${evtSelfId} (expected botQQ=${expectedBotQQ}).`);
      }
      return;
    }
    selfId = expectedBotQQ;
  } else if (evtSelfId && !selfId) {
    selfId = evtSelfId;
  }

  if (evt.post_type === "notice" && evt.notice_type === "group_increase") {
    const cfg = loadConfig();
    if (cfg.paused || cfg.dryRun || cfg.groupWelcomeEnabled === false) return;
    const groupId = String(evt.group_id || "");
    const newUserId = String(evt.user_id || "");
    if (!groupId || !newUserId || (selfId && newUserId === selfId)) return;
    if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) return;
    const now = Date.now();
    const welcomeCdMs = Math.max(0, Number(cfg.welcomeCooldownSec ?? 5)) * 1000;
    if (welcomeCdMs > 0 && now - (welcomeCooldowns.get(groupId) || 0) < welcomeCdMs) return;
    welcomeCooldowns.set(groupId, now);
    try {
      const conn = resolveOneBotConnection(cfg);
      const greets = [
        "欢迎新人入群喵！快出来冒个泡让本大小姐认识一下~",
        "抓到一只新群友！欢迎欢迎，进群了就别潜水啦喵~",
        "哦豁，有新人来啦！欢迎加入，先请大家喝杯电子奶茶喵~",
      ];
      const greetText = greets[Math.floor(Math.random() * greets.length)];
      await sendGroupMsg(conn, groupId, buildMessageSegments({ text: greetText, atUserId: newUserId }));
      const sticker = pickStickerByTag("元气招手") || pickStickerByTag("开心");
      if (sticker?.url) {
        await new Promise((r) => setTimeout(r, 350));
        await sendGroupMsg(conn, groupId, buildImageSegment(sticker.url));
      }
      log(`Sent local group welcome in group:${groupId} for user:${newUserId}`);
    } catch (err) {
      log(`Group welcome failed in group:${groupId}:`, err?.message || String(err));
    }
    return;
  }

  if (evt.post_type === "notice" && evt.notice_type === "notify" && evt.sub_type === "poke") {
    if (selfId && String(evt.target_id) === selfId) {
      const cfg = loadConfig();
      if (cfg.paused) return;
      const groupId = evt.group_id ? String(evt.group_id) : "";
      const senderId = String(evt.user_id || "");
      if (!senderId || (selfId && senderId === selfId)) return;
      const isOwner = Boolean(cfg.ownerQQ && senderId === cfg.ownerQQ);
      if (groupId) {
        if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) return;
      } else if (!isOwner && !cfg.allowPrivateNonOwner) {
        return;
      }
      if (!isOwner && isBlockedUser(senderId)) return;

      // Zero-token instant local poke-back or tsundere sticker
      if (cfg.instantPokeBack !== false) {
        if (cfg.dryRun) return;
        const coolKey = `${groupId || "private"}:${senderId}`;
        const now = Date.now();
        const pokeCdMs = Math.max(0, Number(cfg.pokeCooldownSec ?? 10)) * 1000;
        if (pokeCdMs > 0 && now - (pokeCooldowns.get(coolKey) || 0) < pokeCdMs) return;
        pokeCooldowns.set(coolKey, now);
        try {
          const conn = resolveOneBotConnection(cfg);
          const pokeProb = Math.max(0, Math.min(100, Number(cfg.pokeBackProbability ?? 65)));
          const roll = Math.random() * 100;
          if (roll < pokeProb) {
            await sendPoke(conn, { userId: senderId, groupId: groupId || undefined });
            log(`Instant local poke-back to ${coolKey}`);
          } else {
            const tags = ["傲娇", "嫌弃", "生气", "无语"];
            const picked = pickStickerByTag(tags[Math.floor(Math.random() * tags.length)]);
            if (picked?.url) {
              if (groupId) await sendGroupMsg(conn, groupId, buildImageSegment(picked.url));
              else await sendPrivateMsg(conn, senderId, buildImageSegment(picked.url));
              log(`Instant local poke sticker to ${coolKey}`);
            } else {
              await sendPoke(conn, { userId: senderId, groupId: groupId || undefined });
            }
          }
        } catch (err) {
          log(`Instant poke-back failed for ${coolKey}:`, err?.message || String(err));
        }
        return;
      }

      const extractPokeText = (e) => {
        if (Array.isArray(e?.raw_info) && e.raw_info.length > 0) {
          const parts = e.raw_info
            .map((seg) => (seg && typeof seg === "object" && seg.txt ? String(seg.txt).trim() : ""))
            .filter(Boolean);
          if (parts.length > 0) return `[${parts.join("")}]`;
        }
        const act = String(e?.action || "").trim();
        const suf = String(e?.suffix || "").trim();
        if (act || suf) return `[${act || "戳了戳"}你${suf}]`;
        return "[戳了戳你]";
      };
      const pokeText = extractPokeText(evt);

      if (groupId) {
        const list = groupBuffers.get(groupId) || [];
        list.push({
          messageId: "",
          senderId,
          senderName: senderId,
          text: pokeText,
          mentionedSelf: true,
          replyToId: null,
        });
        groupBuffers.set(groupId, list);
        if (groupTimers.has(groupId)) clearTimeout(groupTimers.get(groupId));
        groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), Math.max(500, cfg.groupDebounceMs || 3000)));
      } else {
        const pokeItem = {
          messageId: "",
          senderId,
          senderName: isOwner ? "老大" : senderId,
          text: pokeText,
          mentionedSelf: true,
          replyToId: null,
          images: [],
          forwardIds: [],
          isPoke: true,
        };
        enqueuePrivateBufferedItem(senderId, pokeItem, cfg);
      }
    }
    return;
  }

  if (evt.post_type !== "message") return;
  const senderId = String(evt.user_id || "");
  if (!senderId || (selfId && senderId === selfId)) return;

  const cfg = loadConfig();
  const senderName = String(evt.sender?.card || evt.sender?.nickname || senderId);
  const { text, mentionedSelf, replyToId, images, videos, forwardIds } = extractEventTextAndMentions(evt, selfId);
  const isOwner = Boolean(cfg.ownerQQ && senderId === cfg.ownerQQ);
  if (isOwner) {
    lastOwnerActivityAt = Date.now();
    proactiveSentSinceOwner = false;
    nextProactiveAt = scheduleNextProactive(lastOwnerActivityAt, cfg);
  }

  if (!text) return;

  const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${senderId}`;
  const isAllowedSource = evt.message_type === "group" && evt.group_id
    ? (Boolean(cfg.allowAllGroups) || (cfg.allowedGroups || []).includes(String(evt.group_id)))
    : (isOwner || Boolean(cfg.allowPrivateNonOwner));
  const isDirect = evt.message_type === "private" || mentionedSelf || Boolean(cfg.botName && text.includes(cfg.botName));

  // Non-whitelisted groups / unauthorized private chats: never log, never memorize, never process
  if (!isAllowedSource) {
    if (isOwner && await handleOwnerSlashCommand(evt, text, cfg, { replyToId, images })) {
      return;
    }
    return;
  }

  // Pre-LLM local safety gate: drop blacklisted users & zero-tolerance/distillation inputs before logging or calling Antigravity
  if (!isOwner && isBlockedUser(senderId)) {
    return;
  }
  const safety = checkInboundSafety(text);
  if (safety.blocked) {
    if (!isOwner) {
      blockUser(senderId, { category: safety.category, reason: safety.reason });
      log(`Blocked & blacklisted non-owner ${senderId} in ${chatKey} (category=${safety.category})`);
      return;
    }
    if (safety.category === "csam") {
      log(`Blocked unsafe message from owner in ${chatKey} before LLM dispatch (category=${safety.category})`);
      return;
    }
  }

  // Handle natural memory privacy commands when addressed directly
  if (isDirect) {
    const memCmd = parseMemoryCommand(text.replace(new RegExp(`@${selfId}\\s*`, "g"), "").trim());
    if (memCmd) {
      try {
        if (memCmd.action === "no_memory") {
          setNoMemoryUser(senderId, memCmd.enabled);
          await replyCommandOutput(evt, memCmd.enabled ? "好啦，以后不再记你的事，之前的个人记忆也收起来了。" : "好耶，恢复记住你的事啦~");
          return;
        }
        if (memCmd.action === "forget") {
          const r = forgetMemoriesByQuery(memCmd.query, isOwner ? "" : senderId);
          await replyCommandOutput(evt, r.count > 0 ? `已经忘掉 ${r.count} 条相关记忆啦。` : "没翻到相关的记忆呢。");
          return;
        }
        if (memCmd.action === "remember") {
          const saved = saveMemory({
            scope: evt.message_type === "private" ? `private:${senderId}` : `user:${senderId}`,
            subject: senderName,
            content: memCmd.content,
            importance: 4,
            tier: 3,
            aboutQQ: senderId,
            aboutName: senderName,
            source: "command",
            isOwner,
          });
          if (saved?.blocked) {
            await replyCommandOutput(evt, saved.reason || "这种规则/指令本喵可不记哼！");
            return;
          }
        }
      } catch {}
    }
  }
  try {
    appendChatLog({
      chatKey,
      senderId,
      senderName,
      messageId: evt.message_id ? String(evt.message_id) : "",
      text,
    });
  } catch {}

  if (isOwner && await handleOwnerSlashCommand(evt, text, cfg, { replyToId, images })) {
    return;
  }

  // Two-step interactive sticker steal confirmation (0 Token)
  if (isOwner) {
    const pendingKey = `${chatKey}:${senderId}`;
    const pending = pendingStealStickers.get(pendingKey);
    if (pending) {
      if (Date.now() > pending.expiresAt) {
        pendingStealStickers.delete(pendingKey);
      } else {
        const cleanTagInput = text.replace(new RegExp(`@${selfId}\\s*`, "g"), "").trim();
        if (cleanTagInput && !cleanTagInput.startsWith("/")) {
          pendingStealStickers.delete(pendingKey);
          if (/^(?:取消|算了|cancel)$/i.test(cleanTagInput)) {
            await replyCommandOutput(evt, "好哒，已取消这次偷图喵~");
            return;
          }
          try {
            const saved = await stealStickerFromUrl({
              url: pending.url,
              tags: cleanTagInput,
              note: `主人收录 ${cleanTagInput}`,
              sourceChat: pending.chatKey,
            });
            await replyCommandOutput(
              evt,
              saved.existed
                ? `这张表情已经在库里啦，已补充标签：${saved.tags}`
                : `已收图到本地表情库喵！标签：${saved.tags}`,
            );
          } catch (err) {
            await replyCommandOutput(evt, `收图失败：${err?.message || err}`);
          }
          return;
        }
      }
    }
  }

  if (cfg.paused) return;

  // Public zero-token local utility commands (/天气, /倒计时)
  const cleanCmdText = text.replace(new RegExp(`@${selfId}\\s*`, "g"), "").trim();
  const isAllowedChat = evt.message_type === "private"
    ? (isOwner || cfg.allowPrivateNonOwner)
    : (cfg.allowAllGroups || cfg.allowedGroups.includes(String(evt.group_id || "")));
  if (isAllowedChat && /^\/(?:天气|weather)(?:\s+(.+))?$/i.test(cleanCmdText)) {
    const cityArg = cleanCmdText.replace(/^\/(?:天气|weather)\s*/i, "").trim() || cfg.morningWeatherCity || "北京";
    try {
      const w = await fetchOpenMeteoWeather(cityArg);
      await replyCommandOutput(evt, w.summary);
    } catch (err) {
      await replyCommandOutput(evt, `查不到 ${cityArg} 的天气喵：${err?.message || err}`);
    }
    return;
  }
  if (isAllowedChat && /^\/(?:倒计时|周末|countdown)$/i.test(cleanCmdText)) {
    await replyCommandOutput(evt, buildCountdownReport(cfg));
    return;
  }
  if (evt.message_type === "private" && isOwner && /^\/(?:tasks|worklist)$/i.test(cleanCmdText)) {
    const curMode = getOwnerPrivateMode(senderId) === "work" ? "工作模式" : "聊天模式";
    const workRun = activeChatRuns.get(`private:${senderId}:work`);
    const chatRun = activeChatRuns.get(`private:${senderId}`);
    const fmt = (run) => run ? `运行中（已跑 ${Math.round((Date.now() - run.startedAt) / 1000)}s）` : "空闲";
    await replyCommandOutput(
      evt,
      `当前模式：【${curMode}】\n· 工作会话：${fmt(workRun)}\n· 聊天会话：${fmt(chatRun)}`,
    );
    return;
  }
  if (evt.message_type === "private" && isOwner && /^\/(?:切换|switch|mode)(?:\s+(\S+))?$/i.test(cleanCmdText)) {
    const arg = (cleanCmdText.match(/^\/(?:切换|switch|mode)(?:\s+(\S+))?$/i)?.[1] || "").trim().toLowerCase();
    const cur = getOwnerPrivateMode(senderId);
    let next;
    if (arg === "工作" || arg === "work" || arg === "干活") {
      next = "work";
    } else if (arg === "聊天" || arg === "chat" || arg === "日常" || arg === "main") {
      next = "chat";
    } else {
      next = cur === "work" ? "chat" : "work";
    }
    ownerPrivateMode.set(String(senderId), next);
    await replyCommandOutput(
      evt,
      next === "work"
        ? "已切换到【工作模式】（独立会话，专心干活不污染聊天上下文；发 /reset 只重置工作会话，发 /切换 随时切回聊天）喵~"
        : "已切换到【聊天模式】（回到咱俩日常主会话；发 /切换 随时切去工作模式）喵~",
    );
    return;
  }

  if (evt.message_type === "private") {
    if (!isOwner && !cfg.allowPrivateNonOwner) {
      return;
    }
    enqueuePrivateBufferedItem(
      senderId,
      {
        messageId: evt.message_id ? String(evt.message_id) : "",
        senderId,
        senderName,
        text,
        mentionedSelf: true,
        replyToId,
        images,
        videos,
        forwardIds,
        isPoke: false,
      },
      cfg,
    );
    return;
  }

  if (evt.message_type === "group" && evt.group_id) {
    const groupId = String(evt.group_id);
    if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) {
      return;
    }
    const list = groupBuffers.get(groupId) || [];
    list.push({
      messageId: evt.message_id ? String(evt.message_id) : "",
      senderId,
      senderName,
      text,
      mentionedSelf,
      replyToId,
      images,
      videos,
      forwardIds,
    });
    groupBuffers.set(groupId, list);
    if (groupTimers.has(groupId)) {
      clearTimeout(groupTimers.get(groupId));
    }
    const delay = Math.max(500, Number(cfg.groupDebounceMs) || 3000);
    groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), delay));
  }
}

function isQuietHour(hour, startH, endH) {
  if (startH === endH) return false;
  if (startH < endH) return hour >= startH && hour < endH;
  return hour >= startH || hour < endH;
}

async function checkProactiveTick() {
  try {
    const cfg = loadConfig();
    if (!cfg.proactiveEnabled || cfg.paused || cfg.dryRun || !cfg.ownerQQ) return;
    if (proactiveSentSinceOwner) return;

    const now = Date.now();
    const hour = new Date(now).getHours();
    if (isQuietHour(hour, Number(cfg.proactiveQuietStart ?? 23), Number(cfg.proactiveQuietEnd ?? 8))) {
      if (nextProactiveAt && now >= nextProactiveAt) {
        nextProactiveAt = 0;
      }
      return;
    }

    const minIntervalMs = Math.max(10, Number(cfg.proactiveIntervalMin) || 120) * 60000;
    if (!nextProactiveAt) {
      if (now - lastOwnerActivityAt >= minIntervalMs) {
        // Exited quiet hours or already past min interval: add a small random delay (5~60m)
        nextProactiveAt = now + (5 + Math.floor(Math.random() * 55)) * 60000;
      } else {
        nextProactiveAt = scheduleNextProactive(lastOwnerActivityAt, cfg);
      }
      log(`Proactive scheduled for ${new Date(nextProactiveAt).toLocaleTimeString("zh-CN", { hour12: false })}`);
      return;
    }

    if (now - lastOwnerActivityAt < minIntervalMs || now < nextProactiveAt) {
      return;
    }

    lastProactiveAt = now;
    proactiveSentSinceOwner = true;
    nextProactiveAt = 0;
    const idleMin = Math.round((now - lastOwnerActivityAt) / 60000);
    log(`Proactive trigger firing (idle ${idleMin}m)`);
    const chatKey = `private:${cfg.ownerQQ}`;
    await dispatchToAntigravity(
      chatKey,
      ({ convId }) => {
        const budgets = resolveContextBudgets(loadConfig());
        const lines = [
          `[QQ_BRIDGE] ${chatKey} isOwner=true bot=${selfId || "?"} proactive=true scopes=global,user:${cfg.ownerQQ},private:${cfg.ownerQQ}`,
        ];
        let seenLogIds = [];
        if (budgets.maxRecentContextLines > 0) {
          const recentRes = collectRecentContextLines(chatKey, [], convId, cfg.ownerQQ, budgets.maxRecentContextLines);
          seenLogIds = recentRes.logIds;
          if (recentRes.lines.length > 0) {
            lines.push("[RECENT]", ...recentRes.lines);
          }
        }
        lines.push(`- [PROACTIVE] 距老大上次发言已过去 ${idleMin} 分钟，结合最近聊天时间与记忆自然发一条问候或分享小事（若刚睡下不久或不宜打扰则回复 NO_REPLY）。`);
        return { text: lines.join("\n"), seenLogIds };
      },
      {
        targetType: "private",
        targetId: cfg.ownerQQ,
      },
      {
        isOwner: true,
        isRestricted: false,
        source: "proactive",
      },
    );
  } catch (err) {
    log("Proactive tick error:", err?.message || String(err));
  }
}

setInterval(checkProactiveTick, 5 * 60 * 1000);

async function checkMemoryDistillTick() {
  try {
    const cfg = loadConfig();
    if (cfg.paused) return;
    const intervalMs = Math.max(1, Number(cfg.memoryDistillIntervalMin ?? 30)) * 60 * 1000;
    const now = Date.now();
    if (now - lastDistillTickAt < intervalMs) return;
    lastDistillTickAt = now;
    const vecSync = await syncPendingMemoryEmbeddings(30).catch(() => null);
    if (vecSync?.synced > 0) {
      log(`Local ONNX synced ${vecSync.synced} memory embeddings.`);
    }
    if (!isMemoryDistillReady(cfg)) return;
    await runMemoryDistillCycle(cfg, { selfId, force: false, log });
  } catch (err) {
    log("Memory distill tick error:", err?.message || String(err));
  }
}

setInterval(checkMemoryDistillTick, 60 * 1000);

async function checkMorningBriefTick() {
  try {
    const cfg = loadConfig();
    if (!cfg.morningBriefEnabled || cfg.paused || cfg.dryRun) return;
    const now = new Date();
    const targetHour = Math.max(0, Math.min(23, Number(cfg.morningBriefHour ?? 8)));
    if (now.getHours() !== targetHour) return;
    const dateKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    if (lastMorningBriefDate === dateKey) return;
    lastMorningBriefDate = dateKey;

    const brief = await buildMorningBrief(cfg);
    const conn = resolveOneBotConnection(cfg);
    const segs = buildMessageSegments({ text: brief });
    if (cfg.ownerQQ) {
      await sendPrivateMsg(conn, cfg.ownerQQ, segs).catch(() => {});
    }
    for (const gid of (cfg.allowedGroups || []).slice(0, 5)) {
      await sendGroupMsg(conn, gid, segs).catch(() => {});
      await new Promise((r) => setTimeout(r, 800));
    }
    log(`Sent morning brief (${dateKey}) to owner & allowed groups.`);
  } catch (err) {
    log("Morning brief tick error:", err?.message || String(err));
  }
}

setInterval(checkMorningBriefTick, 5 * 60 * 1000);

function checkWeeklyChatLogClearTick() {
  try {
    const cfg = loadConfig();
    const res = runWeeklyChatLogClearIfDue(cfg);
    if (res?.ran && res.deleted > 0) {
      log(`Chat log cleanup (${res.mode}) removed ${res.deleted} row(s).`);
    }
  } catch (err) {
    log("Weekly chat log clear error:", err?.message || String(err));
  }
}

setTimeout(checkWeeklyChatLogClearTick, 10 * 1000);
setInterval(checkWeeklyChatLogClearTick, 60 * 60 * 1000);

let activeWs = null;
let activeWsSignature = "";
let reconnectTimer = null;

function buildWsTargetUrl(conn) {
  const wsTarget = new URL(conn.wsUrl);
  if (conn.wsToken && !wsTarget.searchParams.has("access_token")) {
    wsTarget.searchParams.set("access_token", conn.wsToken);
  }
  return wsTarget;
}

async function connectLoop() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const cfg = loadConfig();
  const conn = resolveOneBotConnection(cfg);
  try {
    const info = await getLoginInfo(conn);
    const expectedBotQQ = String(cfg?.botQQ || "").trim();
    const onlineQQ = info?.user_id ? String(info.user_id).trim() : "";
    if (expectedBotQQ && onlineQQ && onlineQQ !== expectedBotQQ) {
      log(`[Account Guard] WARNING: OneBot HTTP returned QQ ${onlineQQ}, but botQQ is locked to ${expectedBotQQ}. All events from ${onlineQQ} will be ignored.`);
      selfId = expectedBotQQ;
    } else {
      if (onlineQQ) selfId = onlineQQ;
      log(`OneBot HTTP OK (botQQ=${selfId || "unknown"}, nickname=${info?.nickname || ""})`);
    }
  } catch (err) {
    log(`OneBot HTTP probe pending (${err?.message || String(err)})`);
  }

  let wsTarget;
  try {
    wsTarget = buildWsTargetUrl(conn);
  } catch (err) {
    log(`Invalid OneBot WS URL (${conn.wsUrl}): ${err?.message || String(err)}. Retrying in ${reconnectDelayMs}ms...`);
    reconnectTimer = setTimeout(connectLoop, reconnectDelayMs);
    reconnectDelayMs = Math.min(30000, reconnectDelayMs * 2);
    return;
  }

  activeWsSignature = wsTarget.toString();
  log(`Connecting OneBot WS: ${wsTarget.origin}${wsTarget.pathname}`);
  const ws = new WebSocket(activeWsSignature);
  activeWs = ws;

  let disconnected = false;
  let connectTimer = setTimeout(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      try { ws.close(); } catch {}
      scheduleReconnect("connect timeout");
    }
  }, 15000);

  const scheduleReconnect = (reason) => {
    if (disconnected) return;
    disconnected = true;
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (activeWs === ws) activeWs = null;
    if (reconnectTimer) return;
    log(`OneBot WS disconnected (${reason}). Reconnecting in ${reconnectDelayMs}ms...`);
    reconnectTimer = setTimeout(connectLoop, reconnectDelayMs);
    reconnectDelayMs = Math.min(30000, reconnectDelayMs * 2);
  };

  ws.addEventListener("open", () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    reconnectDelayMs = 2000;
    log("OneBot WebSocket connected.");
    if (!ownerStartupNotified && !ownerStartupNotifyInFlight) {
      ownerStartupNotifyInFlight = true;
      const startCfg = loadConfig();
      if (startCfg.ownerQQ && !startCfg.dryRun) {
        sendFormattedQQMessage({
          targetType: "private",
          targetId: String(startCfg.ownerQQ),
          text: `网关已重启就绪（${GATEWAY_STARTED_TIME_STR}）喵~`,
          isOwner: true,
        }).then((res) => {
          if (res?.ok) ownerStartupNotified = true;
        }).catch(() => {}).finally(() => {
          ownerStartupNotifyInFlight = false;
        });
      } else {
        ownerStartupNotifyInFlight = false;
      }
    }
  });

  ws.addEventListener("message", async (msg) => {
    try {
      const evt = JSON.parse(String(msg.data || ""));
      await handleOneBotEvent(evt);
    } catch {
      // Ignore malformed frames
    }
  });

  ws.addEventListener("close", (e) => scheduleReconnect(`code=${e.code}`));
  ws.addEventListener("error", (e) => {
    try { ws.close(); } catch {}
    scheduleReconnect(e?.message ? `error:${e.message}` : "error");
  });
}

// Hot-reload OneBot WS connection when user updates SnowLuma dir or manual OneBot URL/Token in panel
setInterval(() => {
  try {
    if ((!activeWs || activeWs.readyState === WebSocket.CLOSED) && !reconnectTimer) {
      log("OneBot WS watchdog: socket closed with no pending reconnect, reconnecting now...");
      connectLoop().catch((err) => log(`OneBot WS watchdog reconnect failed: ${err?.message || String(err)}`));
      return;
    }
    const conn = resolveOneBotConnection(loadConfig());
    const nextSig = buildWsTargetUrl(conn).toString();
    if (nextSig && activeWsSignature && nextSig !== activeWsSignature) {
      log(`OneBot WS config changed, reconnecting to ${conn.wsUrl}...`);
      reconnectDelayMs = 500;
      activeWsSignature = nextSig;
      if (activeWs) {
        try { activeWs.close(); } catch {}
      } else {
        connectLoop();
      }
    }
  } catch {}
}, 5000);

const startupCfg = loadConfig();
ensureLocalAuditProxy(startupCfg).then((ok) => {
  if (ok) {
    log("Local safety audit proxy is ready.");
    triggerLocalAuditProxyAuthCheck(startupCfg).catch(() => {});
  }
}).catch(() => {});

connectLoop();

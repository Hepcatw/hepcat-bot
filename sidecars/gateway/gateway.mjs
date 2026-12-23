import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AcpClient } from "../../shared/acp-client.mjs";
import { getDataDir, loadConfig, resolveOneBotConnection } from "../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../shared/md-to-plain.mjs";
import {
  appendChatLog,
  deleteChatSession,
  estimateTokensRough,
  forgetMemoriesByQuery,
  getChatSession,
  getRecentChatLog,
  invalidateBotGroupReply,
  parseMemoryCommand,
  purgeChatLogMessages,
  recordBotGroupReply,
  recordTokenUsage,
  saveMemory,
  listChatSessions,
  setNoMemoryUser,
  touchMemories,
  upsertChatSession,
  getLastChatContextTokens,
} from "../../shared/memory.mjs";
import {
  buildImageSegment,
  buildMessageSegments,
  extractAnyImagesFromEvent,
  extractEventTextAndMentions,
  getImageInfo,
  getLoginInfo,
  getMsg,
  sendGroupMsg,
  sendPrivateForwardMsg,
  sendPrivateMsg,
  setMsgEmojiLike,
} from "../../shared/onebot.mjs";
import { sendFormattedQQMessage, stripInlineMemoryTags } from "../../shared/outbound.mjs";
import { stripAffinityTags } from "../../shared/memory-v2-helpers.mjs";
import {
  fetchOpenMeteoWeather,
  shouldChimeInWithDeepSeek,
} from "../../shared/local-extras.mjs";
import { pickStickerByTag, stealStickerFromUrl } from "../../shared/stickers.mjs";
import { getPersona } from "../../shared/personas.mjs";
import {
  auditWithDeepSeek,
  blockUser,
  checkInboundSafety,
  ensureLocalAuditProxy,
  triggerLocalAuditProxyAuthCheck,
  isBlockedUser,
  isSafetyAuditReady,
} from "../../shared/safety-guard.mjs";
import { getCatWorkspaceDir, syncCatWorkspace } from "../../shared/workspace.mjs";
import { createGatewayReports } from "./lib/reports.mjs";
import { createOwnerSlashCommandHandler } from "./lib/commands.mjs";
import { createContextPromptBuilder } from "./lib/context-prompt.mjs";
import { createThinkingRouter } from "./lib/router.mjs";
import { createScheduledTasks } from "./lib/tasks.mjs";
import { createWeeklyMemoryAuditor } from "./lib/weekly-audit.mjs";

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
const TIER_CONTEXT_TTL_MS = 15 * 60 * 1000;
const BIG_CTX_HINT_COOLDOWN_MS = 30 * 60 * 1000;
const drawDailyUsage = new Map(); // "YYYY-MM-DD:userId" -> count
const bigCtxHintAt = new Map(); // chatKey -> lastHintMs
const turnLimitHintedConv = new Map(); // chatKey -> convId already warned at PRIVATE_HARD_MAX_TURNS

function checkAndConsumeDrawQuota(userId, isOwnerUser) {
  if (isOwnerUser) return { allowed: true, used: 0, limit: Infinity };
  const uid = String(userId || "").trim();
  if (!uid) return { allowed: false, used: DRAW_DAILY_LIMIT, limit: DRAW_DAILY_LIMIT };
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  if (drawDailyUsage.size > 500) {
    for (const k of drawDailyUsage.keys()) {
      if (!k.startsWith(`${today}:`)) drawDailyUsage.delete(k);
    }
  }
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
    firstTurnRecentContextLines: clamp(cfg.firstTurnRecentContextLines, 20, 0, 40),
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
const recentInboundMsgIds = new Map(); // `${chatKey}:${messageId}` -> timestamp (ingress dedup)
const INBOUND_DEDUP_TTL_MS = 5 * 60 * 1000;
const INBOUND_DEDUP_MAX = 2000;

function isDuplicateInboundMessage(chatKey, messageId) {
  const mid = String(messageId || "").trim();
  if (!mid || !chatKey) return false;
  const key = `${chatKey}:${mid}`;
  const now = Date.now();
  const prevAt = recentInboundMsgIds.get(key);
  if (prevAt && now - prevAt < INBOUND_DEDUP_TTL_MS) {
    return true;
  }
  recentInboundMsgIds.set(key, now);
  if (recentInboundMsgIds.size > INBOUND_DEDUP_MAX) {
    for (const [k, at] of recentInboundMsgIds) {
      if (now - at >= INBOUND_DEDUP_TTL_MS || recentInboundMsgIds.size > INBOUND_DEDUP_MAX) {
        recentInboundMsgIds.delete(k);
      }
      if (recentInboundMsgIds.size <= INBOUND_DEDUP_MAX) break;
    }
  }
  return false;
}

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
const groupMutedUntil = new Map(); // groupId -> epochMs

function isGroupMuted(groupId) {
  const gid = String(groupId || "");
  const until = groupMutedUntil.get(gid) || 0;
  if (!until) return false;
  if (Date.now() >= until) {
    groupMutedUntil.delete(gid);
    return false;
  }
  return true;
}

function listActiveMutedGroups() {
  const now = Date.now();
  const out = [];
  for (const [gid, until] of groupMutedUntil.entries()) {
    if (until <= now) {
      groupMutedUntil.delete(gid);
    } else {
      out.push({ groupId: gid, until, remainMs: until - now });
    }
  }
  return out;
}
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
const convSeenExtras = new Map(); // convId -> Map<extraKey, line>

const {
  getSeenSet,
  getSeenMemSet,
  getSeenProfileMap,
  getSeenExtraMap,
  formatRecentTimestamp,
  collectRecentContextLines,
  extractForwardLines,
  resolveExtraContext,
  truncateText,
  isNoiseOnlyMessage,
  buildBridgePrompt,
} = createContextPromptBuilder({
  getSelfId: () => selfId,
  isAcpBackend,
  resolveContextBudgets,
  convSeenLogIds,
  convSeenMemIds,
  convSeenProfiles,
  convSeenExtras,
  restartNotifiedChats,
  GATEWAY_STARTED_TIME_STR,
  MAX_RECENT_CONTEXT_LINES,
  MAX_MSG_CHARS,
  OWNER_MSG_CHARS,
});

function getChatGen(chatKey) {
  return chatAbortGen.get(chatKey) || 0;
}

function handleSafetyAuditBlocked(cfg, { chatKey, suspects = [], messageIds = [], senderIds = [], audit, preview = "" }) {
  if (audit?.category !== "audit_error") {
    const oldSess = getChatSession(chatKey);
    if (oldSess?.conversationId) {
      cleanupOldConversation(oldSess.conversationId).catch(() => {});
      deleteChatSession(chatKey);
    }
    try {
      purgeChatLogMessages(chatKey, messageIds.filter(Boolean), senderIds.filter(Boolean));
    } catch {}
    notifyOwnerSafetyAuditAlert(cfg, {
      chatKey,
      suspects,
      category: audit?.category || "",
      reason: audit?.reason || "",
      preview,
    }).catch(() => {});
  }
  log(`DeepSeek audit blocked ${chatKey} (category=${audit?.category || ""}, reason=${audit?.reason || ""})`);
}

function pruneTimedMap(map, maxAgeMs, maxSize = 500) {
  if (map.size <= maxSize) return;
  const cutoff = Date.now() - maxAgeMs;
  for (const [k, ts] of map.entries()) {
    if (Number(ts || 0) < cutoff) map.delete(k);
  }
}

function abortChatInFlight(chatKey) {
  chatAbortGen.set(chatKey, getChatGen(chatKey) + 1);
}

function enqueueChat(chatKey, fn) {
  const prev = chatQueues.get(chatKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const runInfo = { startedAt: Date.now() };
    activeChatRuns.set(chatKey, runInfo);
    try {
      return await fn();
    } finally {
      if (activeChatRuns.get(chatKey) === runInfo) {
        activeChatRuns.delete(chatKey);
      }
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

function formatLogTimestamp() {
  const map = {};
  for (const p of new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date())) {
    map[p.type] = p.value;
  }
  return `${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`;
}

function log(msg, extra = "") {
  const ts = formatLogTimestamp();
  const line = extra ? `[${ts}] [qq-bot-gateway] ${msg} ${extra}` : `[${ts}] [qq-bot-gateway] ${msg}`;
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
  convSeenExtras.delete(id);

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

const manualTierLocks = new Map(); // chatKey -> { tier: "low"|"medium"|"high"|"xhigh", lockedAt: number }
const onceTierHints = new Map(); // chatKey -> { tier: "low"|"medium"|"high"|"xhigh", expiresAt: number }
const lastRoutedTier = new Map(); // chatKey -> { tier, source, reason, model, at }
const {
  applyTierToModelId,
  resolveChatModelId,
  buildRouterRecentContext,
  isAutoRouterModel,
  resolveTurnModelWithRouter,
} = createThinkingRouter({
  getSelfId: () => selfId,
  manualTierLocks,
  onceTierHints,
  lastRoutedTier,
  log,
});

async function dispatchToAntigravity(chatKey, buildPromptFn, relayTarget = null, { isRestricted = false, isOwner = false, source = "chat", imagePaths = [], videoPaths = [], audioPaths = [], routeHint = null } = {}) {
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
    let pendingTouchMeta = null;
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
      const pendingSeenExtras = typeof built === "string" ? [] : (built.seenExtras || []);
      pendingTouchMeta = typeof built === "string" ? null : (built.touchMeta || null);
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
              audios: audioPaths,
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
              audios: audioPaths,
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
        if (pendingSeenExtras.length > 0) {
          const em = getSeenExtraMap(convId);
          if (em) for (const [ek, ev] of pendingSeenExtras) em.set(ek, ev);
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
      const pendingSeenExtrasNew = typeof built === "string" ? [] : (built.seenExtras || []);
      pendingTouchMeta = typeof built === "string" ? null : (built.touchMeta || null);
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
              audios: audioPaths,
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
              audios: audioPaths,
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
          registerConversationScope(convId, scopeRestricted);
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
        if (pendingSeenExtrasNew.length > 0) {
          const em = getSeenExtraMap(convId);
          if (em) for (const [ek, ev] of pendingSeenExtrasNew) em.set(ek, ev);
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
      const recordedModel = reply?.effectiveModel || model;
      const dur = Number(reply?.durationMs) || (Date.now() - turnStartedAt);
      if (u && u.totalTokens > 0) {
        const promptSum = (Number(u.inputTokens) || 0) + (Number(u.cachedReadTokens) || 0);
        // ACP usage aggregates across internal tool-call steps; divide by tracked LLM steps to avoid false rotations.
        const rawLlmSteps = Math.max(1, Number(reply?.llmSteps) || 1);
        const toolCallCount = Math.max(0, Number(reply?.toolCallCount) || 0);
        const effectiveSteps = toolCallCount > 0 && rawLlmSteps < 2 ? 2 : rawLlmSteps;
        const perStepPrompt = effectiveSteps > 1 ? Math.round(promptSum / effectiveSteps) : promptSum;
        const prevCtx = chatLastContextTokens.get(chatKey) || 0;
        const estCtx = perStepPrompt <= 300_000
          ? perStepPrompt
          : Math.max(Number(u.inputTokens) || 0, prevCtx);
        if (estCtx > 0) chatLastContextTokens.set(chatKey, estCtx);
        recordTokenUsage({
          chatKey,
          model: recordedModel,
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
          model: recordedModel,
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
      if (isOwnerPrivate && relayTarget?.targetType === "private" && !cfg.dryRun) {
        sendFormattedQQMessage({
          targetType: "private",
          targetId: relayTarget.targetId,
          text: `这条任务超时中止啦（已发取消信号），你可以拆小一点再试或发 /reset 轻装重来喵~`,
          isOwner: true,
        }).catch(() => {});
      }
      return { replied: false };
    }
    if (reply.alreadySentViaTool) {
      if (pendingTouchMeta?.ids?.length) {
        try { touchMemories(pendingTouchMeta.ids, pendingTouchMeta); } catch {}
      }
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
    const thinkMatch = strippedReply.match(/(?<!`)<think:(low|medium|high|xhigh|auto|default)>(?!`)/i);
    if (thinkMatch) {
      strippedReply = strippedReply.replace(/(?<!`)<think:(?:low|medium|high|xhigh|auto|default)>(?!`)/gi, "").trim();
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
    const uncachedIn = Number(reply?.usage?.inputTokens) || 0;
    const bigCtxHintNeeded = isOwnerPrivate && uncachedIn >= PRIVATE_FAT_CTX_TOKENS
      && (Date.now() - (bigCtxHintAt.get(chatKey) || 0) >= BIG_CTX_HINT_COOLDOWN_MS);
    if (bigCtxHintNeeded) bigCtxHintAt.set(chatKey, Date.now());
    const currentTurns = Number(getChatSession(chatKey)?.turnCount) || 0;
    const turnLimitHintNeeded = isOwnerPrivate && convId && currentTurns >= PRIVATE_HARD_MAX_TURNS
      && turnLimitHintedConv.get(chatKey) !== convId;
    if (turnLimitHintNeeded) turnLimitHintedConv.set(chatKey, convId);
    const hintLines = [];
    if (bigCtxHintNeeded) {
      hintLines.push(`（💡 本轮未命中输入达 ${Math.round(uncachedIn / 1000)}k，干完活建议发 /切换 或 /reset 省额度）`);
    }
    if (turnLimitHintNeeded) {
      hintLines.push(`（💡 当前私聊会话已满 ${currentTurns} 轮，不会自动重开；干完活想重置可发 /reset 或 /new）`);
    }
    const replyWithHint = hintLines.length > 0
      ? `${strippedReply}\n${hintLines.join("\n")}`
      : strippedReply;
    const cleanReply = String(chatKey || "").endsWith(":work")
      ? (/^<reply:[^>]+>/i.test(replyWithHint)
        ? replyWithHint.replace(/^(<reply:[^>]+>)\s*/i, "$1[工作] ")
        : `[工作] ${replyWithHint}`)
      : replyWithHint;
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
        if (pendingTouchMeta?.ids?.length) {
          try { touchMemories(pendingTouchMeta.ids, pendingTouchMeta); } catch {}
        }
        try {
          const logCleanText = stripInlineMemoryTags(stripAffinityTags(cleanReply)).cleaned
            .replace(/<sticker:[^>]+>/gi, "")
            .replace(/<reply:[^>]+>/gi, "")
            .replace(/\|\|\|/g, " ")
            .trim();
          const sentMsgId = res?.messageIds?.[0] || "";
          const insertedId = appendChatLog({
            chatKey,
            senderId: selfId || "bot",
            senderName: cfg.botName || "我",
            messageId: sentMsgId,
            text: logCleanText || cleanReply.replace(/\|\|\|/g, " "),
          });
          if (relayTarget.targetType === "group" && logCleanText) {
            recordBotGroupReply({
              chatKey,
              messageId: sentMsgId,
              persona: persona?.id || "",
              body: logCleanText,
            });
          }
          // Mark bot's own just-sent reply as seen in convId directly using inserted rowid
          if (insertedId > 0 && convId) {
            getSeenSet(convId).add(insertedId);
          }
        } catch {}
      }
      log(
        `Relayed direct reply to ${chatKey} (sent=${res?.sentCount || 0}, dryRun=${Boolean(res?.dryRun)}${res?.savedInlineMemories ? `, inlineMem=${res.savedInlineMemories}` : ""}${res?.affinityChangesApplied ? `, aff=${res.affinityChangesApplied}` : ""})`,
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

const gatewayReports = createGatewayReports({
  execFileAsync,
  resolveAgyBinary,
  isAcpBackend,
  getAcpClient,
  getOwnerAcpClient: () => ownerAcpClient,
  setOwnerAcpClient: (v) => { ownerAcpClient = v; },
  getChatAcpClient: () => chatAcpClient,
  setChatAcpClient: (v) => { chatAcpClient = v; },
  buildAcpMcpServers,
  enqueueChat,
  abortChatInFlight,
  getOwnerPrivateChatKey,
  getTrackedChatContextTokens,
  listActiveMutedGroups,
  getActiveWs: () => activeWs,
  getNextProactiveAt: () => nextProactiveAt,
  activeChatRuns,
  chatQueues,
  groupBuffers,
  privateBuffers,
  log,
});

const handleOwnerSlashCommand = createOwnerSlashCommandHandler({
  execFileAsync,
  gatewayEntryPath: fileURLToPath(import.meta.url),
  getSelfId: () => selfId,
  runDistillNow: (cfg, opts) => scheduledTasks.runDistillNow(cfg, opts),
  getOwnerAcpClient: () => ownerAcpClient,
  getChatAcpClient: () => chatAcpClient,
  resolveAgyBinary,
  resolveStealImageSource,
  replyCommandOutput,
  getOwnerPrivateMode,
  getOwnerPrivateChatKey,
  isGroupMuted,
  listActiveMutedGroups,
  abortChatInFlight,
  cleanupOldConversation,
  applyTierToModelId,
  resolveChatModelId,
  isAutoRouterModel,
  activeChatRuns,
  chatQueues,
  groupTimers,
  groupBuffers,
  groupMutedUntil,
  groupFollowUpState,
  groupChimeInState,
  pendingStealStickers,
  manualTierLocks,
  onceTierHints,
  lastRoutedTier,
  log,
  reports: gatewayReports,
});

async function flushGroupBuffer(groupId) {
  groupTimers.delete(groupId);
  const rawItems = groupBuffers.get(groupId);
  groupBuffers.delete(groupId);
  if (!rawItems || rawItems.length === 0) return;

  const seenMsgIds = getProcessedMsgSet(groupId);
  const items = rawItems.filter((m) => !m.messageId || !seenMsgIds.has(String(m.messageId)));
  if (items.length === 0) return;

  const cfg = loadConfig();
  if (cfg.paused || isGroupMuted(groupId)) return;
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
      const stripped = String(m.text || "").replace(/\[(?:图片|视频|语音)(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
      return { ...m, text: stripped, images: [], videos: [], audios: [] };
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

  // Serialize chime-in/follow-up/audit checks per group so rapid batches don't race into duplicate calls
  if ((isChimeInTurn || isFollowUpTurn) && activeGroupDispatches.has(groupId)) {
    return;
  }
  const hasAtMention = trimmedItems.some((m) => m.mentionedSelf);
  const hasOwnerNameMention = Boolean(cfg.ownerQQ && cfg.botName && trimmedItems.some((m) => String(m.senderId) === String(cfg.ownerQQ) && m.text.includes(cfg.botName)));
  const isNameOnlyTrigger = hasExplicitTrigger && !hasAtMention && !hasOwnerNameMention;
  const needChimeGate = (isChimeInTurn || isFollowUpTurn || isNameOnlyTrigger) && cfg.smartChimeInFilter !== false;
  if (needChimeGate) {
    activeGroupDispatches.add(groupId);
  }
  try {
  if (needChimeGate) {
    const rawPreview = trimmedItems.map((m) => `${m.senderName}: ${m.text}`).join("\n");
    const preview = isNameOnlyTrigger
      ? `[提示: 消息仅提到了机器人名字「${cfg.botName}」但未@，请判断对方是在直接对机器人说话，还是只是在跟别人聊起/吐槽机器人]\n${rawPreview}`
      : rawPreview;
    const gate = await shouldChimeInWithDeepSeek(preview, cfg);
    if (!gate.chimeIn && (gate.checked || (gate.error && (isChimeInTurn || isFollowUpTurn)))) {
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
  const { extraContext, quotedText, imagePaths, videoPaths, audioPaths } = await resolveExtraContext(trimmedItems, cfg, { isGroup: true, isOwnerPrivate: false });

  // Layer 2: Optional DeepSeek / OpenAI-compatible multimodal semantic safety audit (text + quoted + forwards + images)
  if (!isOwnerOnly && isSafetyAuditReady(cfg)) {
    const nonOwnerLines = trimmedItems
      .filter((m) => !cfg.ownerQQ || String(m.senderId) !== String(cfg.ownerQQ))
      .map((m) => `${m.senderName}(${m.senderId}): ${m.text}`)
      .join("\n");
    const auditInput = quotedText ? `${nonOwnerLines}\n[QUOTED]\n${quotedText}` : nonOwnerLines;
    const audit = await auditWithDeepSeek(auditInput, cfg, imagePaths);
    if (audit.blocked) {
      const suspects = trimmedItems.filter((m) => !cfg.ownerQQ || String(m.senderId) !== String(cfg.ownerQQ));
      handleSafetyAuditBlocked(cfg, {
        chatKey,
        suspects,
        messageIds: suspects.map((m) => m.messageId),
        senderIds: suspects.map((m) => m.senderId),
        audit,
        preview: auditInput,
      });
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
      { isRestricted: !isOwnerOnly, source: isFollowUpTurn ? "follow_up" : (isChimeInTurn ? "chime_in" : "chat"), imagePaths, videoPaths, audioPaths },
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
      const { extraContext, quotedText, imagePaths, videoPaths, audioPaths } = allPokes
        ? { extraContext: "", quotedText: "", imagePaths: [], videoPaths: [], audioPaths: [] }
        : await resolveExtraContext(items, latestCfg, { isGroup: false, isOwnerPrivate: latestIsOwner });
      if (!latestIsOwner && !allPokes && isSafetyAuditReady(latestCfg)) {
        const combinedText = items.map((it) => it.text).filter(Boolean).join("\n");
        const auditInput = quotedText ? `${combinedText}\n[QUOTED]\n${quotedText}` : combinedText;
        const audit = await auditWithDeepSeek(auditInput, latestCfg, imagePaths);
        if (audit.blocked) {
          handleSafetyAuditBlocked(latestCfg, {
            chatKey: pChatKey,
            suspects: items.map((it) => ({ senderId: it.senderId, senderName: it.senderName, text: it.text })),
            messageIds: items.map((it) => it.messageId),
            senderIds: [senderId],
            audit,
            preview: auditInput,
          });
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
          audioPaths,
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

  if (evt.post_type === "notice" && evt.notice_type === "group_recall") {
    const groupId = String(evt.group_id || "");
    const recalledMsgId = String(evt.message_id || "");
    if (groupId && recalledMsgId) {
      const rKey = `group:${groupId}`;
      try {
        const inv = invalidateBotGroupReply(rKey, recalledMsgId);
        const purged = purgeChatLogMessages(rKey, [recalledMsgId]);
        if (inv > 0 || purged > 0) {
          log(`Group recall invalidated ${rKey} msg=${recalledMsgId} (replies=${inv}, logs=${purged})`);
        }
      } catch {}
    }
    return;
  }

  if (evt.post_type === "notice" && evt.notice_type === "group_increase") {
    const cfg = loadConfig();
    if (cfg.paused || cfg.dryRun || cfg.groupWelcomeEnabled === false) return;
    const groupId = String(evt.group_id || "");
    const newUserId = String(evt.user_id || "");
    if (!groupId || !newUserId || (selfId && newUserId === selfId)) return;
    if ((!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) return;
    const now = Date.now();
    const welcomeCdMs = Math.max(0, Number(cfg.welcomeCooldownSec ?? 5)) * 1000;
    if (welcomeCdMs > 0 && now - (welcomeCooldowns.get(groupId) || 0) < welcomeCdMs) return;
    welcomeCooldowns.set(groupId, now);
    pruneTimedMap(welcomeCooldowns, 3600_000, 200);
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
        if ((!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) return;
      } else if (!isOwner && !cfg.allowPrivateNonOwner) {
        return;
      }
      if (!isOwner && isBlockedUser(senderId)) return;

      const coolKey = `${groupId || "private"}:${senderId}`;
      const now = Date.now();
      const pokeCdMs = Math.max(0, Number(cfg.pokeCooldownSec ?? 10)) * 1000;
      if (pokeCdMs > 0 && now - (pokeCooldowns.get(coolKey) || 0) < pokeCdMs) return;
      pokeCooldowns.set(coolKey, now);
      pruneTimedMap(pokeCooldowns, 3600_000, 500);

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
  const { text, mentionedSelf, replyToId, images, videos, audios, forwardIds } = extractEventTextAndMentions(evt, selfId);
  const isOwner = Boolean(cfg.ownerQQ && senderId === cfg.ownerQQ);
  if (isOwner) {
    lastOwnerActivityAt = Date.now();
    proactiveSentSinceOwner = false;
    nextProactiveAt = scheduleNextProactive(lastOwnerActivityAt, cfg);
  }

  if (!text) return;

  const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${senderId}`;
  if (evt.message_id && isDuplicateInboundMessage(chatKey, evt.message_id)) {
    log(`Ignored duplicate inbound message ${chatKey} msg=${evt.message_id}`);
    return;
  }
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
  const stripSelfMention = (s) => (selfId ? String(s || "").replace(new RegExp(`@${selfId}\\s*`, "g"), "") : String(s || "")).trim();
  if (isDirect) {
    const memCmd = parseMemoryCommand(stripSelfMention(text));
    if (memCmd) {
      try {
        if (memCmd.action === "blocked_secret") {
          await replyCommandOutput(evt, memCmd.reason || "包含敏感信息，不会写入长期记忆。");
          return;
        }
        if (memCmd.action === "no_memory") {
          setNoMemoryUser(senderId, memCmd.enabled);
          if (memCmd.enabled) {
            const curSess = getChatSession(chatKey);
            if (curSess?.conversationId) {
              convSeenMemIds.delete(curSess.conversationId);
              convSeenProfiles.delete(curSess.conversationId);
              convSeenExtras.delete(curSess.conversationId);
              if (evt.message_type === "private") {
                cleanupOldConversation(curSess.conversationId).catch(() => {});
                deleteChatSession(chatKey);
              }
            }
          }
          await replyCommandOutput(evt, memCmd.enabled ? "好啦，以后不再记你的事，之前的个人记忆也收起来了。" : "好耶，恢复记住你的事啦~");
          return;
        }
        if (memCmd.action === "forget") {
          const r = forgetMemoriesByQuery(memCmd.query, isOwner ? "" : senderId);
          if (r.count > 0) {
            const curSess = getChatSession(chatKey);
            if (curSess?.conversationId) {
              convSeenMemIds.delete(curSess.conversationId);
              convSeenProfiles.delete(curSess.conversationId);
              convSeenExtras.delete(curSess.conversationId);
              if (evt.message_type === "private") {
                cleanupOldConversation(curSess.conversationId).catch(() => {});
                deleteChatSession(chatKey);
              }
            }
          }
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
        const cleanTagInput = stripSelfMention(text);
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

  // Public zero-token local utility commands (/天气)
  const cleanCmdText = stripSelfMention(text);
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
        audios,
        forwardIds,
        isPoke: false,
      },
      cfg,
    );
    return;
  }

  if (evt.message_type === "group" && evt.group_id) {
    const groupId = String(evt.group_id);
    if ((!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) {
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
      audios,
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

const weeklyMemoryAuditor = createWeeklyMemoryAuditor({
  isAcpBackend,
  getAcpClient,
  cleanupOldConversation,
  reports: gatewayReports,
  log,
});

const scheduledTasks = createScheduledTasks({
  getSelfId: () => selfId,
  getNextProactiveAt: () => nextProactiveAt,
  setNextProactiveAt: (v) => { nextProactiveAt = v; },
  setLastProactiveAt: (v) => { lastProactiveAt = v; },
  getProactiveSentSinceOwner: () => proactiveSentSinceOwner,
  setProactiveSentSinceOwner: (v) => { proactiveSentSinceOwner = v; },
  getLastOwnerActivityAt: () => lastOwnerActivityAt,
  getLastDistillTickAt: () => lastDistillTickAt,
  setLastDistillTickAt: (v) => { lastDistillTickAt = v; },
  scheduleNextProactive,
  resolveContextBudgets,
  collectRecentContextLines,
  dispatchToAntigravity,
  isAcpBackend,
  getAcpClient,
  cleanupOldConversation,
  checkWeeklyMemoryAuditTick: weeklyMemoryAuditor.checkWeeklyMemoryAuditTick,
  log,
});
scheduledTasks.startScheduledTasks();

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

  let errorHandled = false;
  ws.addEventListener("close", (e) => scheduleReconnect(`code=${e.code}`));
  ws.addEventListener("error", (e) => {
    if (errorHandled) return;
    errorHandled = true;
    scheduleReconnect(e?.message ? `error:${e.message}` : "error");
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.close(); } catch {}
    }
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

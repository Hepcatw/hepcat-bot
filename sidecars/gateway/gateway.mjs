import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AcpClient } from "../../shared/acp-client.mjs";
import { getDataDir, loadConfig, resolveOneBotConnection } from "../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../shared/md-to-plain.mjs";
import {
  appendChatLog,
  clearChatSessionSeenState,
  deleteChatSession,
  estimateTokensRough,
  forgetMemoriesByQuery,
  getAppMeta,
  getAffinity,
  getChatSession,
  getRecentChatLog,
  getUserProfile,
  invalidateBotGroupReply,
  listChatParticipantIds,
  listUserProfiles,
  parseMemoryCommand,
  purgeChatLogMessages,
  recordBotGroupReply,
  recordTokenUsage,
  saveChatSessionSeenState,
  saveMemory,
  listChatSessions,
  setAffinity,
  setAppMeta,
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
  needsOwnerCodingTools,
} from "../../shared/local-extras.mjs";
import { pickStickerByTag, stealStickerFromUrl } from "../../shared/stickers.mjs";
import { getPersona } from "../../shared/personas.mjs";
import {
  blockUser,
  checkInboundSafety,
  isBlockedUser,
} from "../../shared/safety-guard.mjs";
import { getCatWorkspaceDir, syncCatWorkspace } from "../../shared/workspace.mjs";
import { ensureSharedMlDaemon } from "../../shared/local-vector.mjs";
import { evaluateSmartDebounceDelay } from "../../shared/smart-debounce.mjs";
import { createGatewayReports } from "./lib/reports.mjs";
import { createOwnerSlashCommandHandler } from "./lib/commands.mjs";
import { createMcBridge, MC_CHAT_KEY } from "./lib/mc-bridge.mjs";
import { createContextPromptBuilder } from "./lib/context-prompt.mjs";
import { createThinkingRouter } from "./lib/router.mjs";
import { createScheduledTasks } from "./lib/tasks.mjs";
import { createWeeklyMemoryAuditor } from "./lib/weekly-audit.mjs";
import { createGroupChimeEngine, FOLLOW_UP_WINDOW_MS } from "./lib/chime-engine.mjs";
import {
  computeTaskFingerprint,
  evaluatePrivateTaskDedup,
  extractTierFromModel,
  getTierRank,
} from "./lib/task-dedup.mjs";
import {
  evaluateSessionRotation,
  PRIVATE_FAT_CTX_TOKENS,
  PRIVATE_HARD_MAX_TURNS,
} from "./lib/session-rotation.mjs";
import {
  formatMediaBypassBlock,
  shouldUseMediaBypass,
  summarizeMediaInEphemeralSession,
} from "./lib/media-bypass.mjs";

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

// Hepcat Bot v2 runs exclusively on Antigravity CLI ACP (agy acp).
function isAcpBackend() {
  return true;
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

const chatLastContextTokens = new Map(); // chatKey -> last prompt tokens (input + cachedRead)

function getTrackedChatContextTokens(chatKey) {
  if (chatLastContextTokens.has(chatKey)) {
    return chatLastContextTokens.get(chatKey) || 0;
  }
  const fromDb = getLastChatContextTokens(chatKey);
  if (fromDb > 0) chatLastContextTokens.set(chatKey, fromDb);
  return fromDb;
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
  if (!prompt || /^(?:英文画面描述|\.\.\.)$/.test(prompt)) return;
  const cliArgs = ["--bg", prompt];
  if (useRef) cliArgs.push("--ref", DEFAULT_DRAW_REF);
  cliArgs.push(targetType === "group" ? "--send-group" : "--send-private", String(targetId));
  try {
    const child = spawn(process.execPath, ["/opt/hepcat-bot/shared/gen-image.mjs", ...cliArgs], { detached: true, stdio: "ignore" });
    child.on("error", (err) => {
      log("Background gen-image error:", err?.message || String(err));
    });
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
const pendingStealStickers = new Map(); // `${chatKey}:${senderId}` -> { url, chatKey, expiresAt }
const groupFollowUpState = new Map(); // groupId -> { remaining: number, expiresAt: number }
const groupPingPongGuard = new Map(); // groupId -> { peerStreaks: Map<string, { count, lastAt }>, peerCooldowns: Map<string, number>, nonOwnerReplyTimes: number[], groupCooldownUntil: number }
const PING_PONG_WINDOW_MS = 2 * 60 * 1000;
const PING_PONG_PEER_MAX = 5;
const PING_PONG_PEER_COOLDOWN_MS = 3 * 60 * 1000;
const PING_PONG_GROUP_BURST_MAX = 10;
const PING_PONG_GROUP_COOLDOWN_MS = 2 * 60 * 1000;

function isIgnoredBotSender(senderId, cfg) {
  const sid = String(senderId || "").trim();
  if (!sid || !Array.isArray(cfg?.ignoredBotIds) || cfg.ignoredBotIds.length === 0) return false;
  return cfg.ignoredBotIds.some((x) => String(x || "").trim() === sid);
}

function getGroupPingPongState(groupId) {
  let st = groupPingPongGuard.get(groupId);
  if (!st) {
    st = { peerStreaks: new Map(), peerCooldowns: new Map(), nonOwnerReplyTimes: [], groupCooldownUntil: 0 };
    groupPingPongGuard.set(groupId, st);
  }
  return st;
}

function checkGroupPingPongGuard(groupId, trimmedItems, cfg) {
  const ownerId = cfg?.ownerQQ ? String(cfg.ownerQQ).trim() : "";
  const hasOwner = Boolean(ownerId && trimmedItems.some((m) => String(m.senderId || "") === ownerId));
  const st = getGroupPingPongState(groupId);
  const now = Date.now();
  if (hasOwner) {
    st.groupCooldownUntil = 0;
    st.nonOwnerReplyTimes = [];
    return { blocked: false };
  }
  if (trimmedItems.length > 0 && trimmedItems.every((m) => isIgnoredBotSender(m.senderId, cfg))) {
    return { blocked: true, reason: "ignored_bot_id" };
  }
  if (st.groupCooldownUntil > now) {
    return { blocked: true, reason: "group_burst_cooldown", remainSec: Math.ceil((st.groupCooldownUntil - now) / 1000) };
  }
  const activeItems = trimmedItems.filter((m) => m.mentionedSelf || m.repliedToBot || Boolean(cfg?.botName && m.text.includes(cfg.botName)));
  const checkItems = activeItems.length > 0 ? activeItems : trimmedItems;
  const senderIds = [...new Set(checkItems.map((m) => String(m.senderId || "")).filter(Boolean))];
  if (senderIds.length === 1) {
    const peerId = senderIds[0];
    const until = st.peerCooldowns.get(peerId) || 0;
    if (until > now) {
      return { blocked: true, reason: "peer_ping_pong_cooldown", peerId, remainSec: Math.ceil((until - now) / 1000) };
    }
  }
  return { blocked: false };
}

function recordGroupPingPongReply(groupId, trimmedItems, cfg) {
  const ownerId = cfg?.ownerQQ ? String(cfg.ownerQQ).trim() : "";
  const hasOwner = Boolean(ownerId && trimmedItems.some((m) => String(m.senderId || "") === ownerId));
  const st = getGroupPingPongState(groupId);
  const now = Date.now();
  if (hasOwner) {
    st.peerStreaks.clear();
    st.groupCooldownUntil = 0;
    st.nonOwnerReplyTimes = [];
    return false;
  }
  let tripped = false;
  st.nonOwnerReplyTimes = st.nonOwnerReplyTimes.filter((t) => now - t <= PING_PONG_WINDOW_MS);
  st.nonOwnerReplyTimes.push(now);
  if (st.nonOwnerReplyTimes.length >= PING_PONG_GROUP_BURST_MAX) {
    st.groupCooldownUntil = now + PING_PONG_GROUP_COOLDOWN_MS;
    st.nonOwnerReplyTimes = [];
    log(`Group ${groupId} ping-pong circuit breaker tripped (group burst >= ${PING_PONG_GROUP_BURST_MAX} in ${PING_PONG_WINDOW_MS / 1000}s, cooldown ${PING_PONG_GROUP_COOLDOWN_MS / 1000}s)`);
    tripped = true;
  }
  const activeItems = trimmedItems.filter((m) => m.mentionedSelf || m.repliedToBot || Boolean(cfg?.botName && m.text.includes(cfg.botName)));
  const checkItems = activeItems.length > 0 ? activeItems : trimmedItems;
  const senderIds = [...new Set(checkItems.map((m) => String(m.senderId || "")).filter(Boolean))];
  if (senderIds.length === 1) {
    const peerId = senderIds[0];
    const prev = st.peerStreaks.get(peerId);
    const count = (prev && now - prev.lastAt <= PING_PONG_WINDOW_MS) ? prev.count + 1 : 1;
    if (count >= PING_PONG_PEER_MAX) {
      st.peerCooldowns.set(peerId, now + PING_PONG_PEER_COOLDOWN_MS);
      st.peerStreaks.delete(peerId);
      log(`Group ${groupId} ping-pong circuit breaker tripped for peer=${peerId} (${count} consecutive replies, cooldown ${PING_PONG_PEER_COOLDOWN_MS / 1000}s)`);
      tripped = true;
    } else {
      st.peerStreaks.set(peerId, { count, lastAt: now });
    }
  }
  return tripped;
}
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
const groupFirstAt = new Map();
const groupDebounceSeq = new Map();
const privateBuffers = new Map();
const privateTimers = new Map();
const privateFirstAt = new Map();
const privateDebounceSeq = new Map();
const MAX_PRIVATE_BATCH_ITEMS = 8;
const activeChatRuns = new Map(); // chatKey -> { startedAt, fingerprint, model, tier, tierRank, convId }
const recentCompletedPrivateTasks = new Map(); // chatKey -> { fingerprint, model, tier, tierRank, finishedAt }
function createPersistedMap(metaKey, validateEntry = null) {
  const map = new Map();
  try {
    const raw = getAppMeta(metaKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (!validateEntry || validateEntry(k, v)) {
            map.set(k, v);
          }
        }
      }
    }
  } catch {}
  const persist = () => {
    try {
      setAppMeta(metaKey, JSON.stringify(Object.fromEntries(map.entries())));
    } catch {}
  };
  const origSet = map.set.bind(map);
  const origDelete = map.delete.bind(map);
  const origClear = map.clear.bind(map);
  map.set = (k, v) => {
    const res = origSet(k, v);
    persist();
    return res;
  };
  map.delete = (k) => {
    const res = origDelete(k);
    if (res) persist();
    return res;
  };
  map.clear = () => {
    const hadItems = map.size > 0;
    origClear();
    if (hadItems) persist();
  };
  return map;
}

const ownerPrivateMode = createPersistedMap(
  "owner_private_modes",
  (_k, v) => v === "chat" || v === "work" || v === "mc",
); // senderId -> "chat" | "work" | "mc"

function getOwnerPrivateMode(senderId) {
  return ownerPrivateMode.get(String(senderId)) || "chat";
}

function getOwnerPrivateChatKey(senderId, isOwner) {
  const sid = String(senderId);
  if (isOwner) {
    const mode = getOwnerPrivateMode(sid);
    if (mode === "work") return `private:${sid}:work`;
    if (mode === "mc") return MC_CHAT_KEY;
  }
  return `private:${sid}`;
}
const chatQueues = new Map();
const chatAbortGen = new Map();
const convSeenLogIds = new Map(); // convId -> Set<chat_log.id>
const convSeenMemIds = new Map(); // convId -> Set<memories.id>
const convSeenProfiles = new Map(); // convId -> Map<uid, profileText>
const convSeenExtras = new Map(); // convId -> Map<extraKey, line>

function hydrateSeenStateForConv(convId, seenState) {
  if (!convId || !seenState || typeof seenState !== "object") return false;
  // Only hydrate if this conversation hasn't been loaded into memory yet (e.g. after gateway restart)
  if (convSeenLogIds.has(convId) || convSeenMemIds.has(convId) || convSeenProfiles.has(convId) || convSeenExtras.has(convId)) {
    return false;
  }
  if (Array.isArray(seenState.logIds) && seenState.logIds.length > 0) {
    convSeenLogIds.set(convId, new Set(seenState.logIds.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)));
  }
  if (Array.isArray(seenState.memIds) && seenState.memIds.length > 0) {
    convSeenMemIds.set(convId, new Set(seenState.memIds.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)));
  }
  if (Array.isArray(seenState.profiles) && seenState.profiles.length > 0) {
    const pm = new Map();
    for (const pair of seenState.profiles) {
      if (Array.isArray(pair) && pair.length >= 2 && pair[0] && typeof pair[1] === "string") {
        pm.set(String(pair[0]), pair[1]);
      }
    }
    if (pm.size > 0) convSeenProfiles.set(convId, pm);
  }
  if (Array.isArray(seenState.extras) && seenState.extras.length > 0) {
    const em = new Map();
    for (const pair of seenState.extras) {
      if (Array.isArray(pair) && pair.length >= 2 && pair[0] && typeof pair[1] === "string") {
        em.set(String(pair[0]), pair[1]);
      }
    }
    if (em.size > 0) convSeenExtras.set(convId, em);
  }
  return true;
}

function persistSeenStateForConv(chatKey, convId) {
  if (!chatKey || !convId) return;
  const logSet = convSeenLogIds.get(convId);
  const memSet = convSeenMemIds.get(convId);
  const profMap = convSeenProfiles.get(convId);
  const extraMap = convSeenExtras.get(convId);
  const snapshot = {
    logIds: logSet ? [...logSet].slice(-80) : [],
    memIds: memSet ? [...memSet].slice(-120) : [],
    profiles: profMap ? [...profMap.entries()].slice(-40) : [],
    extras: extraMap ? [...extraMap.entries()].slice(-12) : [],
  };
  saveChatSessionSeenState(chatKey, convId, snapshot);
}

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

const chimeEngine = createGroupChimeEngine({
  getSelfId: () => selfId,
  getUserProfile,
  isNoiseOnlyMessage,
});
const groupChimeInState = {
  delete: (gid) => chimeEngine.resetGroup(gid),
  clear: () => {},
};

function getChatGen(chatKey) {
  return chatAbortGen.get(chatKey) || 0;
}

function pruneTimedMap(map, maxAgeMs, maxSize = 500) {
  if (map.size <= maxSize) return;
  const cutoff = Date.now() - maxAgeMs;
  for (const [k, ts] of map.entries()) {
    if (Number(ts || 0) < cutoff) map.delete(k);
  }
}

const recalledMessageIds = new Map(); // messageId -> recalledAtMs
const RECALLED_MSG_TTL_MS = 10 * 60 * 1000;

function markMessageRecalled(messageId) {
  const id = String(messageId || "").trim();
  if (!id) return;
  recalledMessageIds.set(id, Date.now());
  pruneTimedMap(recalledMessageIds, RECALLED_MSG_TTL_MS, 500);
}

function isMessageRecalled(messageId) {
  const id = String(messageId || "").trim();
  return Boolean(id && recalledMessageIds.has(id));
}

function extractTriggerMessageIds(batchItems, { isGroup = false } = {}) {
  const ids = new Set();
  if (!Array.isArray(batchItems) || batchItems.length === 0) return ids;
  const targetItems = isGroup
    ? (() => {
        const explicit = batchItems.filter((m) => m && (m.mentionedSelf || m.repliedToBot));
        return explicit.length > 0 ? explicit : batchItems;
      })()
    : batchItems;
  for (const m of targetItems) {
    const id = String(m?.messageId || "").trim();
    if (id) ids.add(id);
  }
  return ids;
}

function cancelActiveChatTurn(chatKey, reason = "recall") {
  const runningInfo = activeChatRuns.get(chatKey);
  if (!runningInfo) return false;
  runningInfo.aborted = true;
  recentCompletedPrivateTasks.delete(chatKey);
  const cancelIds = new Set([runningInfo.convId, getChatSession(chatKey)?.conversationId].filter(Boolean));
  for (const cid of cancelIds) {
    ownerAcpClient?.cancelTurn?.(cid);
    chatAcpClient?.cancelTurn?.(cid);
  }
  log(`Cancelled in-flight turn for ${chatKey} (${reason})`);
  return true;
}

function handleInboundMessageRecall({ targetType, targetId, messageId }) {
  const tid = String(targetId || "").trim();
  const msgId = String(messageId || "").trim();
  if (!tid || !msgId) return;
  markMessageRecalled(msgId);

  if (targetType === "private") {
    const candidateKeys = [`private:${tid}`, `private:${tid}:work`];
    for (const bk of candidateKeys) {
      const buf = privateBuffers.get(bk);
      if (Array.isArray(buf) && buf.length > 0) {
        const remaining = buf.filter((it) => String(it?.messageId || "").trim() !== msgId);
        if (remaining.length !== buf.length) {
          if (remaining.length === 0) {
            privateBuffers.delete(bk);
            if (privateTimers.has(bk)) {
              clearTimeout(privateTimers.get(bk));
              privateTimers.delete(bk);
            }
            privateFirstAt.delete(bk);
            privateDebounceSeq.set(bk, (privateDebounceSeq.get(bk) || 0) + 1);
            log(`Private recall cleared buffered turn for ${bk} msg=${msgId}`);
          } else {
            privateBuffers.set(bk, remaining);
            log(`Private recall removed buffered msg=${msgId} for ${bk} (remaining=${remaining.length})`);
          }
        }
      }
    }
    const logCandidateKeys = [...candidateKeys, MC_CHAT_KEY];
    for (const ck of logCandidateKeys) {
      try {
        const purged = purgeChatLogMessages(ck, [msgId]);
        if (purged > 0) {
          log(`Private recall purged log ${ck} msg=${msgId} (logs=${purged})`);
        }
      } catch {}
    }
    for (const ck of candidateKeys) {
      const runInfo = activeChatRuns.get(ck);
      if (runInfo?.triggerMsgIds?.has(msgId)) {
        runInfo.triggerMsgIds.delete(msgId);
        if (runInfo.triggerMsgIds.size === 0) {
          cancelActiveChatTurn(ck, `friend_recall msg=${msgId}`);
        }
      }
    }
    return;
  }

  if (targetType === "group") {
    const buf = groupBuffers.get(tid);
    if (Array.isArray(buf) && buf.length > 0) {
      const remaining = buf.filter((it) => String(it?.messageId || "").trim() !== msgId);
      if (remaining.length !== buf.length) {
        if (remaining.length === 0) {
          groupBuffers.delete(tid);
          if (groupTimers.has(tid)) {
            clearTimeout(groupTimers.get(tid));
            groupTimers.delete(tid);
          }
          groupFirstAt.delete(tid);
          groupDebounceSeq.set(tid, (groupDebounceSeq.get(tid) || 0) + 1);
          log(`Group recall cleared buffered turn for group:${tid} msg=${msgId}`);
        } else {
          groupBuffers.set(tid, remaining);
          log(`Group recall removed buffered msg=${msgId} for group:${tid} (remaining=${remaining.length})`);
        }
      }
    }
    const rKey = `group:${tid}`;
    try {
      const inv = invalidateBotGroupReply(rKey, msgId);
      const purged = purgeChatLogMessages(rKey, [msgId]);
      if (inv > 0 || purged > 0) {
        log(`Group recall invalidated ${rKey} msg=${msgId} (replies=${inv}, logs=${purged})`);
      }
    } catch {}
    const runInfo = activeChatRuns.get(rKey);
    if (runInfo?.triggerMsgIds?.has(msgId)) {
      runInfo.triggerMsgIds.delete(msgId);
      if (runInfo.triggerMsgIds.size === 0) {
        cancelActiveChatTurn(rKey, `group_recall msg=${msgId}`);
      }
    }
  }
}

function abortChatInFlight(chatKey) {
  chatAbortGen.set(chatKey, getChatGen(chatKey) + 1);
  const runningInfo = activeChatRuns.get(chatKey);
  if (runningInfo) runningInfo.aborted = true;
  recentCompletedPrivateTasks.delete(chatKey);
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
  }).catch(() => {});
  return next;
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

const manualTierLocks = createPersistedMap(
  "manual_tier_locks",
  (_k, v) => Boolean(v && typeof v === "object" && /^(?:low|medium|high|xhigh)$/.test(String(v.tier || ""))),
); // chatKey -> { tier: "low"|"medium"|"high"|"xhigh", lockedAt: number }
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

function isInternalAgentErrorReply(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/^(?:⚠|⚠️)\s*(?:agent executor error|error:|ACP|generating and executing)/i.test(s)) return true;
  if (/^agent executor error:/i.test(s)) return true;
  if (s.length <= 1500 && !/[\u4e00-\u9fff]/.test(s) && /A response attempt was blocked by content safety filters:/i.test(s)) return true;
  return false;
}

function isSafetyFilterErrorText(text) {
  return /blocked by content safety filters|Prohibited Use policy|content_filter/i.test(String(text || ""));
}

async function forwardAgentErrorToOwner(cfg, {
  chatKey = "",
  source = "chat",
  model = "",
  errorText = "",
  batchItems = [],
  sentPromptText = "",
} = {}) {
  const ownerQQ = String(cfg?.ownerQQ || "").trim();
  if (!ownerQQ) return false;
  const conn = resolveOneBotConnection(cfg);
  const botUin = Number(selfId || cfg?.botQQ || ownerQQ) || 10000;
  const botName = String(cfg?.botName || "小基米").trim();
  const makeNode = (uin, name, text) => {
    const uid = Number(uin) || botUin;
    const nick = String(name || uid).trim();
    return {
      type: "node",
      data: {
        user_id: uid,
        uin: String(uid),
        nickname: nick,
        name: nick,
        content: [{ type: "text", data: { text: String(text || "").slice(0, 3500) } }],
      },
    };
  };
  const nowStr = new Date().toLocaleString("zh-CN", { hour12: false });
  const nodes = [
    makeNode(
      botUin,
      `${botName}·报错拦截`,
      `⚠️ Agent 执行报错已拦截（未发往原会话）\n会话：${chatKey || "-"}\n来源：${source}｜模型：${model || "-"}\n时间：${nowStr}`,
    ),
    makeNode(botUin, "报错详情", String(errorText || "(empty error)").trim()),
  ];
  const items = Array.isArray(batchItems) ? batchItems : [];
  if (items.length > 0) {
    for (const it of items.slice(-10)) {
      const senderUin = it?.senderId || botUin;
      const senderName = String(it?.senderName || it?.senderId || "群友").trim();
      const body = String(it?.text || "").trim() || "[非文本消息]";
      const msgTag = it?.messageId ? `[msg=${it.messageId}] ` : "";
      nodes.push(makeNode(senderUin, `原始消息·${senderName}`, `${msgTag}${body}`));
    }
  }
  const promptStr = String(sentPromptText || "");
  const extractPromptSection = (headerRe) => {
    const m = promptStr.match(headerRe);
    return m && m[1] ? m[1].trim() : "";
  };
  const quotedSection = extractPromptSection(/\[QUOTED[^\]]*\]\n([\s\S]*?)(?=\n\[[A-Z_]+|\s*$)/);
  if (quotedSection) {
    nodes.push(makeNode(botUin, "被引用的原消息", quotedSection.slice(0, 1500)));
  }
  const forwardSection = extractPromptSection(/\[FORWARD_MSG[^\]]*\]\n([\s\S]*?)(?=\n\[[A-Z_]+|\s*$)/);
  if (forwardSection) {
    nodes.push(makeNode(botUin, "合并转发上下文", forwardSection.slice(0, 1500)));
  }
  const recentSection = extractPromptSection(/\[RECENT\]\n([\s\S]*?)(?=\n(?:- \[msg=|\[[A-Z_]+)|\s*$)/);
  if (recentSection) {
    nodes.push(makeNode(botUin, "触发时最近上下文", recentSection.slice(0, 2000)));
  } else if (items.length === 0 && promptStr) {
    nodes.push(makeNode(botUin, "触发 Prompt 摘要", promptStr.trim().slice(0, 1500)));
  }
  try {
    await sendPrivateForwardMsg(conn, ownerQQ, nodes);
    log(`Forwarded agent error report to owner ${ownerQQ} for ${chatKey} (nodes=${nodes.length})`);
    return true;
  } catch (fwdErr) {
    log(`Failed to send error forward msg to owner ${ownerQQ}:`, fwdErr?.message || String(fwdErr));
    try {
      const fallback = `⚠️ ${chatKey} 报错拦截（合并转发失败，改发摘要）\n模型：${model || "-"}\n报错：${String(errorText || "").slice(0, 400)}`;
      await sendPrivateMsg(conn, ownerQQ, buildMessageSegments({ text: fallback }));
    } catch {}
    return false;
  }
}

async function dispatchToAntigravity(chatKey, buildPromptFn, relayTarget = null, { isRestricted = false, isOwner = false, source = "chat", imagePaths = [], videoPaths = [], audioPaths = [], routeHint = null, taskFingerprint = "", ephemeral = false, modelOverride = "", useOwnerCodingAgent = null } = {}) {
  const myGen = getChatGen(chatKey);
  return enqueueChat(chatKey, async () => {
    const currentRunInfo = activeChatRuns.get(chatKey);
    const isTurnAborted = () => getChatGen(chatKey) !== myGen || Boolean(currentRunInfo?.aborted);
    if (isTurnAborted()) return { replied: false, aborted: true };
    const triggerMsgIds = extractTriggerMessageIds(relayTarget?.batchItems, {
      isGroup: relayTarget?.targetType === "group",
    });
    if (triggerMsgIds.size > 0) {
      for (const id of [...triggerMsgIds]) {
        if (isMessageRecalled(id)) triggerMsgIds.delete(id);
      }
      if (triggerMsgIds.size === 0) {
        log(`Skipped queued turn for ${chatKey} (all trigger messages recalled)`);
        return { replied: false, aborted: true };
      }
      if (currentRunInfo) currentRunInfo.triggerMsgIds = triggerMsgIds;
    }
    const turnStartedAt = Date.now();
    const cfg = loadConfig();
    const isOwnerPrivate = Boolean(isOwner && !isRestricted && String(chatKey || "").startsWith("private:"));
    const isOwnerWorkMode = Boolean(isOwnerPrivate && String(chatKey || "").endsWith(":work"));
    // Only bind heavy 6-tool hepcat-owner agent to :work mode or explicit coding/shell/phone tasks.
    // Casual owner private chat stays on light hepcat-chat (saves ~3.5k tool-schema tokens, 0 extra RAM).
    const needHeavyOwnerAgent = isOwnerPrivate && (
      useOwnerCodingAgent === true
      || isOwnerWorkMode
      || (useOwnerCodingAgent !== false && needsOwnerCodingTools({
        userText: routeHint?.userText || "",
        quotedText: routeHint?.quotedText || "",
        extraContext: routeHint?.extraContext || "",
        isPoke: Boolean(routeHint?.isPoke),
      }))
    );
    const ephemeralCodingEscalation = Boolean(isOwnerPrivate && !isOwnerWorkMode && needHeavyOwnerAgent);
    const isProactive = source === "proactive";
    const scopeRestricted = !isOwnerPrivate;
    const turnTimeoutMs = needHeavyOwnerAgent ? OWNER_TURN_TIMEOUT_MS : DEFAULT_TURN_TIMEOUT_MS;
    const resolvedRoute = modelOverride
      ? { model: modelOverride, routed: null }
      : await resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, routeHint);
    const { model } = resolvedRoute;
    const tier = extractTierFromModel(model);
    const tierRank = getTierRank(model);
    if (isOwnerPrivate && taskFingerprint) {
      const queuedDedup = evaluatePrivateTaskDedup({
        fingerprint: taskFingerprint,
        desiredTierRank: tierRank,
        activeRun: null,
        lastCompleted: recentCompletedPrivateTasks.get(chatKey) || null,
      });
      if (queuedDedup.action === "skip_recent_done") {
        const agoSec = Math.max(1, Math.round((Date.now() - queuedDedup.lastCompleted.finishedAt) / 1000));
        log(`Skipped duplicate queued private task for ${chatKey} (already finished ${agoSec}s ago at ${queuedDedup.lastCompleted.model})`);
        return { replied: false, deduplicated: true };
      }
      const runInfo = activeChatRuns.get(chatKey);
      if (runInfo) {
        runInfo.fingerprint = taskFingerprint;
        runInfo.model = model;
        runInfo.tier = tier;
        runInfo.tierRank = tierRank;
      }
    }
    const persona = getPersona(cfg.activePersona || "default");
    try { syncCatWorkspace(persona); } catch {}
    const personaStamp = computePersonaStamp(persona);
    const useAcp = isAcpBackend(cfg);
    const isEphemeralTurn = Boolean((ephemeral || resolvedRoute?.ephemeralUpgrade || ephemeralCodingEscalation) && useAcp);
    if (ephemeralCodingEscalation && useAcp) {
      log(`Casual private chat ${chatKey} escalated to isolated hepcat-owner worker for coding/tool task`);
    }
    const existing = isEphemeralTurn ? null : getChatSession(chatKey);

    const existingPid = String(existing?.personaId || "");
    const isLegacyNoHashSamePersona = Boolean(existingPid && !existingPid.includes(":") && existingPid === String(persona?.id || "default"));
    const personaChanged = Boolean(existingPid && existingPid !== personaStamp && !isLegacyNoHashSamePersona);
    const idleMs = existing?.lastActiveAt ? (Date.now() - existing.lastActiveAt) : 0;
    const lastCtxTokens = existing?.conversationId ? getTrackedChatContextTokens(chatKey) : 0;
    const { shouldRotate, reason: rotateReason } = isEphemeralTurn
      ? { shouldRotate: true, reason: "ephemeral_isolated" }
      : evaluateSessionRotation({
          chatKey,
          existing,
          isOwnerPrivate,
          idleMs,
          lastCtxTokens,
          personaChanged,
          useAcp,
          cfg,
        });
    if (!isEphemeralTurn && shouldRotate && existing?.conversationId) {
      log(`Rotating session for ${chatKey} (reason=${rotateReason}, turns=${existing.turnCount || 0}, ctx=${Math.round(lastCtxTokens / 1000)}k, idle=${Math.round(idleMs / 60000)}m)`);
    }

    let convId = null;
    let sentPromptText = "";
    let pendingSeenLogIds = [];
    let pendingSeenMemIds = [];
    let pendingSeenProfiles = [];
    let pendingSeenExtras = [];
    let pendingSessionUpdate = null;
    let directReply = null;
    let thinkingTimer = null;
    const commitSeenAndSession = () => {
      if (!convId || isEphemeralTurn) return;
      if (pendingSessionUpdate) {
        upsertChatSession(
          chatKey,
          convId,
          personaStamp,
          pendingSessionUpdate.turnCount,
          pendingSessionUpdate.preservedActiveAt,
        );
        pendingSessionUpdate = null;
      }
      if (pendingSeenLogIds.length > 0) {
        const s = getSeenSet(convId);
        for (const lid of pendingSeenLogIds) s.add(lid);
        pendingSeenLogIds = [];
      }
      if (pendingSeenMemIds.length > 0) {
        const ms = getSeenMemSet(convId);
        for (const mid of pendingSeenMemIds) ms.add(mid);
        pendingSeenMemIds = [];
      }
      if (pendingSeenProfiles.length > 0) {
        const pm = getSeenProfileMap(convId);
        for (const [uid, sig] of pendingSeenProfiles) pm.set(uid, sig);
        pendingSeenProfiles = [];
      }
      if (pendingSeenExtras.length > 0) {
        const em = getSeenExtraMap(convId);
        if (em) for (const [ek, ev] of pendingSeenExtras) em.set(ek, ev);
        pendingSeenExtras = [];
      }
      persistSeenStateForConv(chatKey, convId);
    };
    if (relayTarget?.targetType === "private") {
      thinkingTimer = setTimeout(() => {
        if (isTurnAborted()) return;
        sendFormattedQQMessage({
          targetType: "private",
          targetId: relayTarget.targetId,
          text: "收到，正在思考/干活中喵，稍等一下下~",
          isOwner: !isRestricted,
        }).catch(() => {});
      }, 20000);
    }

    let effectiveImagePaths = Array.isArray(imagePaths) ? imagePaths : [];
    let effectiveVideoPaths = Array.isArray(videoPaths) ? videoPaths : [];
    let effectiveAudioPaths = Array.isArray(audioPaths) ? audioPaths : [];
    let mediaBypassBlock = "";

    if (
      shouldUseMediaBypass({
        videoPaths: effectiveVideoPaths,
        audioPaths: effectiveAudioPaths,
        imagePaths: effectiveImagePaths,
        isEphemeralTurn,
        useAcp,
      })
    ) {
      const bypassModel = applyTierToModelId(model, "low", cfg);
      const bypassRes = await summarizeMediaInEphemeralSession({
        acp: getAcpClient({ isOwnerPrivate: false }),
        cleanupOldConversation,
        cwd: getCatWorkspaceDir(),
        model: bypassModel,
        videoPaths: effectiveVideoPaths,
        audioPaths: effectiveAudioPaths,
        imagePaths: effectiveImagePaths,
        userHint: routeHint?.userText || "",
        recordTokenUsage,
        chatKey,
        log,
      });
      if (bypassRes?.ok && bypassRes.summary) {
        mediaBypassBlock = formatMediaBypassBlock(bypassRes.summary, bypassRes.mediaPaths, { isOwnerPrivate });
        effectiveImagePaths = [];
        effectiveVideoPaths = [];
        effectiveAudioPaths = [];
      }
      if (isTurnAborted()) {
        if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
        log(`Aborted turn after media bypass for ${chatKey}`);
        return { replied: false, aborted: true };
      }
    }

    try {
    let pendingTouchMeta = null;
    if (!shouldRotate) {
      if (existing.seenState) {
        hydrateSeenStateForConv(existing.conversationId, existing.seenState);
      }
      const needPersona = existing.personaId !== personaStamp;
      const built = await buildPromptFn({
        includePersona: needPersona,
        persona,
        personaUpdated: personaChanged,
        convId: existing.conversationId,
      });
      const basePromptText = typeof built === "string" ? built : built.text;
      const promptText = mediaBypassBlock ? `${basePromptText}\n${mediaBypassBlock}` : basePromptText;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      pendingSeenMemIds = typeof built === "string" ? [] : (built.seenMemIds || []);
      pendingSeenProfiles = typeof built === "string" ? [] : (built.seenProfiles || []);
      pendingSeenExtras = typeof built === "string" ? [] : (built.seenExtras || []);
      pendingTouchMeta = typeof built === "string" ? null : (built.touchMeta || null);
      sentPromptText = promptText;
      try {
        registerConversationScope(existing.conversationId, scopeRestricted);
        const acp = getAcpClient({ isOwnerPrivate: needHeavyOwnerAgent });
        const runInfo = activeChatRuns.get(chatKey);
        if (runInfo) runInfo.convId = existing.conversationId;
        try {
          directReply = await acp.prompt(existing.conversationId, promptText, {
            timeoutMs: turnTimeoutMs,
            isAborted: isTurnAborted,
            model,
            images: effectiveImagePaths,
            videos: effectiveVideoPaths,
            audios: effectiveAudioPaths,
          });
        } catch (acpErr) {
          // Try loading persisted session once after ACP restart
          await acp.loadSession({
            sessionId: existing.conversationId,
            cwd: getCatWorkspaceDir(),
            mcpServers: buildAcpMcpServers({ isOwnerPrivate: needHeavyOwnerAgent }),
            model,
          });
          directReply = await acp.prompt(existing.conversationId, promptText, {
            timeoutMs: turnTimeoutMs,
            isAborted: isTurnAborted,
            model,
            images: effectiveImagePaths,
            videos: effectiveVideoPaths,
            audios: effectiveAudioPaths,
          });
        }
        const nextTurnCount = isProactive ? existing.turnCount : (existing.turnCount + 1);
        const preservedActiveAt = isProactive ? (existing.lastActiveAt || null) : null;
        convId = existing.conversationId;
        pendingSessionUpdate = { turnCount: nextTurnCount, preservedActiveAt };
        log(`Forwarded to ${convId} (${chatKey}, turn=${nextTurnCount}, backend=acp, model=${model}${personaChanged ? ", personaHotReload" : ""}${isProactive ? ", proactive-no-touch" : ""})`);
      } catch (err) {
        directReply = null;
        log(`acp prompt failed for ${existing.conversationId}, rotating:`, err?.message || String(err));
      }
    }

    if (!convId) {
      const built = await buildPromptFn({
        includePersona: true,
        persona,
        personaUpdated: false,
        convId: null,
      });
      const basePromptText = typeof built === "string" ? built : built.text;
      const promptText = mediaBypassBlock ? `${basePromptText}\n${mediaBypassBlock}` : basePromptText;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      pendingSeenMemIds = typeof built === "string" ? [] : (built.seenMemIds || []);
      pendingSeenProfiles = typeof built === "string" ? [] : (built.seenProfiles || []);
      pendingSeenExtras = typeof built === "string" ? [] : (built.seenExtras || []);
      pendingTouchMeta = typeof built === "string" ? null : (built.touchMeta || null);
      sentPromptText = promptText;
      const acp = getAcpClient({ isOwnerPrivate: needHeavyOwnerAgent });
      convId = await acp.createSession({
        cwd: getCatWorkspaceDir(),
        mcpServers: buildAcpMcpServers({ isOwnerPrivate: needHeavyOwnerAgent }),
        model,
      });
      if (convId) {
        if (!isEphemeralTurn && existing?.conversationId && existing.conversationId !== convId) {
          cleanupOldConversation(existing.conversationId).catch(() => {});
        }
        registerConversationScope(convId, scopeRestricted);
        if (!isEphemeralTurn) {
          chatLastContextTokens.delete(chatKey);
          // Bind session immediately with turnCount=0 so /stop can target it; increment to 1 only on non-aborted completion
          upsertChatSession(chatKey, convId, personaStamp, 0);
          pendingSessionUpdate = { turnCount: 1, preservedActiveAt: null };
        }
        const runInfo = activeChatRuns.get(chatKey);
        if (runInfo) runInfo.convId = convId;
        try {
          directReply = await acp.prompt(convId, promptText, {
            timeoutMs: turnTimeoutMs,
            isAborted: isTurnAborted,
            model,
            images: effectiveImagePaths,
            videos: effectiveVideoPaths,
            audios: effectiveAudioPaths,
          });
        } catch (acpErr) {
          // Recover immediately instead of burning a second full timeout after a mid-turn ACP restart.
          log(`acp prompt failed right after session/new for ${convId}, retrying once:`, acpErr?.message || String(acpErr));
          await acp.loadSession({
            sessionId: convId,
            cwd: getCatWorkspaceDir(),
            mcpServers: buildAcpMcpServers({ isOwnerPrivate: needHeavyOwnerAgent }),
            model,
          });
          directReply = await acp.prompt(convId, promptText, {
            timeoutMs: turnTimeoutMs,
            isAborted: isTurnAborted,
            model,
            images: effectiveImagePaths,
            videos: effectiveVideoPaths,
            audios: effectiveAudioPaths,
          });
        }
        log(`Created conversation ${convId} for ${chatKey} (backend=acp, model=${model})`);
      }
    }

    if (!relayTarget) {
      commitSeenAndSession();
      return { replied: false };
    }

    const reply = directReply || { text: "", alreadySentViaTool: false, timedOut: false, aborted: isTurnAborted() };
    if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
    const cleanReplyCandidate = String(reply?.text || "").trim();
    const isInternalErrorCandidate = !reply?.alreadySentViaTool && isInternalAgentErrorReply(cleanReplyCandidate);
    const isSafetyErrorCandidate = isInternalErrorCandidate && isSafetyFilterErrorText(cleanReplyCandidate);
    const isSilentReply = !reply?.alreadySentViaTool && (!cleanReplyCandidate || cleanReplyCandidate === "NO_REPLY" || /^NO_REPLY\b/.test(cleanReplyCandidate));
    if (!reply?.aborted && !reply?.timedOut && !isTurnAborted()) {
      if (isSafetyErrorCandidate && !isEphemeralTurn && convId) {
        log(`Resetting session ${convId} for ${chatKey} after content safety filter block`);
        try { deleteChatSession(chatKey); } catch {}
        try { clearChatSessionSeenState(chatKey); } catch {}
        chatLastContextTokens.delete(chatKey);
        cleanupOldConversation(convId).catch(() => {});
      } else {
        commitSeenAndSession();
      }
      if (isOwnerPrivate && taskFingerprint && !isInternalErrorCandidate) {
        const recordedModelForDedup = reply?.effectiveModel || model;
        recentCompletedPrivateTasks.set(chatKey, {
          fingerprint: taskFingerprint,
          model: recordedModelForDedup,
          tier: extractTierFromModel(recordedModelForDedup) || tier,
          tierRank: getTierRank(recordedModelForDedup) || tierRank,
          finishedAt: Date.now(),
        });
      }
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
        if (estCtx > 0 && !isEphemeralTurn) chatLastContextTokens.set(chatKey, estCtx);
        recordTokenUsage({
          chatKey,
          model: recordedModel,
          backend: "acp",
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
          backend: "acp",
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
    if (reply.aborted || isTurnAborted()) {
      log(`Aborted in-flight wait for ${chatKey} (${convId})`);
      return { replied: false, aborted: true };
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
      log(`Silent turn (NO_REPLY) for ${chatKey} (source=${source})`);
      if (source === "chat" && relayTarget?.targetType === "group" && !cfg.dryRun && fs.existsSync(NO_REPLY_STICKER_PATH)) {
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
    if (isInternalAgentErrorReply(rawCleanReply)) {
      log(`Intercepted internal agent error reply for ${chatKey} (${convId}), forwarding to owner`);
      forwardAgentErrorToOwner(cfg, {
        chatKey,
        source,
        model: reply?.effectiveModel || model,
        errorText: rawCleanReply,
        batchItems: relayTarget?.batchItems || [],
        sentPromptText,
      }).catch(() => {});
      return { replied: false, errorIntercepted: true };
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
        return { replied: true, messageIds: [] };
      }
    }
    const visibleAfterSilentTags = stripInlineMemoryTags(stripAffinityTags(strippedReply)).cleaned.trim();
    const hadReactAction = reactMatches.length > 0;
    if (!visibleAfterSilentTags) {
      // Persist any trailing <mem:...> or <affinity .../> tags cleanly without sending a visible bubble
      try {
        const silentRes = await sendFormattedQQMessage({
          targetType: relayTarget.targetType,
          targetId: relayTarget.targetId,
          text: strippedReply,
          batchItems: relayTarget.batchItems || [],
          isOwner: !isRestricted,
        });
        if (silentRes?.savedInlineMemories || silentRes?.affinityChangesApplied) {
          log(`Persisted silent tags for ${chatKey} (inlineMem=${silentRes.savedInlineMemories || 0}, aff=${silentRes.affinityChangesApplied || 0})`);
        }
      } catch (err) {
        log(`Failed to persist silent tags for ${chatKey}:`, err?.message || String(err));
      }
      return { replied: hadReactAction, messageIds: [] };
    }
    const uncachedIn = Number(reply?.usage?.inputTokens) || 0;
    const trackedCtx = chatLastContextTokens.get(chatKey) || 0;
    const bigCtxMetric = Math.max(uncachedIn, trackedCtx);
    const bigCtxHintNeeded = isOwnerPrivate && bigCtxMetric >= PRIVATE_FAT_CTX_TOKENS
      && (Date.now() - (bigCtxHintAt.get(chatKey) || 0) >= BIG_CTX_HINT_COOLDOWN_MS);
    if (bigCtxHintNeeded) bigCtxHintAt.set(chatKey, Date.now());
    const currentTurns = Number(getChatSession(chatKey)?.turnCount) || 0;
    const turnLimitHintNeeded = isOwnerPrivate && convId && currentTurns >= PRIVATE_HARD_MAX_TURNS
      && turnLimitHintedConv.get(chatKey) !== convId;
    if (turnLimitHintNeeded) turnLimitHintedConv.set(chatKey, convId);
    const hintLines = [];
    if (bigCtxHintNeeded) {
      hintLines.push(`（💡 当前上下文已达 ${Math.round(bigCtxMetric / 1000)}k（>=256k 交接阈值），干完活建议发 /reset 轻装续跑喵）`);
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
      if (res?.ok && !res.dryRun && (res?.sentCount || 0) > 0) {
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
            text: logCleanText || "[表情包]",
          });
          if (relayTarget.targetType === "group" && logCleanText) {
            recordBotGroupReply({
              chatKey,
              messageId: sentMsgId,
              persona: persona?.id || "",
              body: logCleanText,
            });
          }
          // Mark bot's own just-sent reply as seen in convId directly using inserted rowid (skip for ephemeral so main session sees it in [RECENT])
          if (insertedId > 0 && convId && !isEphemeralTurn) {
            getSeenSet(convId).add(insertedId);
            persistSeenStateForConv(chatKey, convId);
          }
        } catch {}
      }
      log(
        `Relayed direct reply to ${chatKey} (sent=${res?.sentCount || 0}, dryRun=${Boolean(res?.dryRun)}${isEphemeralTurn ? ", ephemeral=true" : ""}${res?.savedInlineMemories ? `, inlineMem=${res.savedInlineMemories}` : ""}${res?.affinityChangesApplied ? `, aff=${res.affinityChangesApplied}` : ""})`,
      );
      return {
        replied: Boolean((res?.ok && (res?.sentCount || 0) > 0) || hadReactAction),
        messageIds: Array.isArray(res?.messageIds) ? res.messageIds : [],
        replyText: cleanReply,
      };
    } catch (err) {
      log(`Direct relay failed for ${chatKey}:`, err?.message || String(err));
      return { replied: false };
    }
    } catch (dispatchErr) {
      if (!isTurnAborted()) {
        const errMsg = dispatchErr?.stack || dispatchErr?.message || String(dispatchErr);
        log(`Dispatch error for ${chatKey}:`, dispatchErr?.message || String(dispatchErr));
        forwardAgentErrorToOwner(cfg, {
          chatKey,
          source,
          model,
          errorText: errMsg,
          batchItems: relayTarget?.batchItems || [],
          sentPromptText,
        }).catch(() => {});
      }
      throw dispatchErr;
    } finally {
      if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
      if (isEphemeralTurn && convId) {
        cleanupOldConversation(convId).catch(() => {});
      }
      if (pendingRestartAfterTurn) {
        let readyToRestart = false;
        if (pendingRestartAfterTurn.waitKeys instanceof Set) {
          pendingRestartAfterTurn.waitKeys.delete(chatKey);
          readyToRestart = pendingRestartAfterTurn.waitKeys.size === 0;
        } else if (pendingRestartAfterTurn.chatKey) {
          readyToRestart = pendingRestartAfterTurn.chatKey === chatKey;
        } else {
          readyToRestart = true;
        }
        if (readyToRestart) {
          const reqInfo = pendingRestartAfterTurn;
          pendingRestartAfterTurn = null;
          if (reqInfo.fallbackTimer) clearTimeout(reqInfo.fallbackTimer);
          log(`All awaited turns finished (last=${chatKey}); executing deferred gateway restart (reason=${reqInfo.reason || "agent_requested"})`);
          setTimeout(() => triggerDetachedGatewayRestart(reqInfo.reason || "after_turn"), 500);
        }
      }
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

const mcBridge = createMcBridge({
  resolveAgyBinary,
  getSelfId: () => selfId,
  notifyOwnerQQ: async (text) => {
    const cfg = loadConfig();
    const ownerQQ = String(cfg?.ownerQQ || "").trim();
    if (!ownerQQ) return;
    const conn = resolveOneBotConnection(cfg);
    await sendPrivateMsg(conn, ownerQQ, buildMessageSegments({ text }));
  },
  replyCommandOutput,
  setOwnerPrivateMode: (sid, mode) => ownerPrivateMode.set(String(sid), mode),
  getOwnerPrivateMode,
  setTrackedChatContextTokens: (chatKey, tok) => {
    if (tok > 0) chatLastContextTokens.set(chatKey, tok);
  },
  log,
});

const handleOwnerSlashCommand = createOwnerSlashCommandHandler({
  execFileAsync,
  gatewayEntryPath: fileURLToPath(import.meta.url),
  getSelfId: () => selfId,
  runDistillNow: (cfg, opts) => scheduledTasks.runDistillNow(cfg, opts),
  getOwnerAcpClient: () => ownerAcpClient,
  getChatAcpClient: () => chatAcpClient,
  mcBridge,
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
  privateTimers,
  privateBuffers,
  privateFirstAt,
  privateDebounceSeq,
  groupMutedUntil,
  groupFollowUpState,
  groupChimeInState,
  pendingStealStickers,
  manualTierLocks,
  onceTierHints,
  lastRoutedTier,
  cleanupBeforeExit: () => cleanupGatewayResources(),
  log,
  reports: gatewayReports,
});

async function flushGroupBuffer(groupId) {
  groupTimers.delete(groupId);
  groupFirstAt.delete(groupId);
  groupDebounceSeq.set(groupId, (groupDebounceSeq.get(groupId) || 0) + 1);
  const rawItems = groupBuffers.get(groupId);
  groupBuffers.delete(groupId);
  if (!rawItems || rawItems.length === 0) return;

  const seenMsgIds = getProcessedMsgSet(groupId);
  const items = rawItems
    .filter((m) => !m.messageId || (!seenMsgIds.has(String(m.messageId)) && !isMessageRecalled(m.messageId)))
    .map((m) => ({
      ...m,
      repliedToBot: Boolean(m.repliedToBot || (m.replyToId && chimeEngine.isReplyToBot(groupId, m.replyToId))),
    }));
  if (items.length === 0) return;

  const cfg = loadConfig();
  if (cfg.paused || isGroupMuted(groupId)) return;
  const budgets = resolveContextBudgets(cfg);
  const followUpMax = Math.max(0, Math.min(10, Math.round(Number(cfg.groupFollowUpReplies) || 0)));
  const isTriggerItem = (m) => m.mentionedSelf || m.repliedToBot || Boolean(cfg.botName && m.text.includes(cfg.botName));
  const hasExplicitTrigger = items.some(isTriggerItem);

  let candidateItems = items.slice(-budgets.maxGroupBatchItems);
  if (cfg.requireMentionInGroup && hasExplicitTrigger && items.length > budgets.maxGroupBatchItems) {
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
      if (m.mentionedSelf || m.repliedToBot) return m;
      const stripped = String(m.text || "").replace(/\[(?:图片|视频|语音)(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
      return { ...m, text: stripped, images: [], videos: [], audios: [] };
    })
    .filter((m) => m.mentionedSelf || m.repliedToBot || Boolean(m.text));
  if (trimmedItems.length === 0) return;
  if (trimmedItems.every((m) => !m.mentionedSelf && !m.repliedToBot && isNoiseOnlyMessage(m.text))) {
    return;
  }

  const pingPongCheck = checkGroupPingPongGuard(groupId, trimmedItems, cfg);
  if (pingPongCheck.blocked) {
    log(`Group ${groupId} skipped by ping-pong guard (${pingPongCheck.reason}${pingPongCheck.peerId ? `, peer=${pingPongCheck.peerId}` : ""}${pingPongCheck.remainSec ? `, ${pingPongCheck.remainSec}s left` : ""})`);
    return;
  }

  const hasAtMention = trimmedItems.some((m) => m.mentionedSelf);
  const hasReplyToBot = trimmedItems.some((m) => m.repliedToBot);
  const hasNameMention = Boolean(cfg.botName && trimmedItems.some((m) => m.text.includes(cfg.botName)));
  const hasTrimmedTrigger = hasAtMention || hasReplyToBot || hasNameMention;
  const hasTrigger = !cfg.requireMentionInGroup || hasTrimmedTrigger;

  const chatKey = `group:${groupId}`;
  const existingGroupSess = getChatSession(chatKey);
  const existingGroupCtx = existingGroupSess?.conversationId ? getTrackedChatContextTokens(chatKey) : 0;
  const existingGroupIdleMs = existingGroupSess?.lastActiveAt ? Math.max(0, Date.now() - existingGroupSess.lastActiveAt) : 0;

  let isChimeInTurn = false;
  let isFollowUpTurn = false;
  let turnMode = "chat";
  let chimeHint = "";
  let dispatchSource = "chat";

  if (hasTrigger) {
    if (cfg.requireMentionInGroup && hasTrimmedTrigger && !hasAtMention && !hasReplyToBot) {
      turnMode = "name_mention";
      dispatchSource = "name_mention";
    }
  } else {
    const fState = groupFollowUpState.get(groupId);
    if (fState && fState.remaining > 0 && Date.now() <= fState.expiresAt) {
      // Do not stack concurrent follow-up turns while the previous reply is still inferring
      if (activeGroupDispatches.has(groupId)) return;
      const fuEval = await chimeEngine.evaluateFollowUpSemantic(groupId, trimmedItems, cfg);
      if (!fuEval.allow) {
        if (String(fuEval.reason || "").startsWith("semantic_topic_shift") || fuEval.reason === "other_bot_interaction") {
          log(`Group ${groupId} follow-up skipped locally (${fuEval.reason})`);
        }
        return;
      }
      isFollowUpTurn = true;
      turnMode = "follow_up";
      dispatchSource = "follow_up";
    } else {
      if (fState) groupFollowUpState.delete(groupId);
      if (activeGroupDispatches.has(groupId)) return;
      const chimeEval = chimeEngine.evaluateChimeIn(groupId, trimmedItems, cfg, {
        hasSession: Boolean(existingGroupSess?.conversationId),
        sessionIdleMs: existingGroupIdleMs,
      });
      if (!chimeEval.allow) {
        return;
      }
      isChimeInTurn = true;
      turnMode = "chime_in";
      chimeHint = chimeEval.chimeHint;
      dispatchSource = "chime_in";
      log(`Group ${groupId} chime-in triggered (prob=${chimeEval.effectiveProb}%, mult=${chimeEval.multiplier}x, hint=${chimeHint})`);
    }
  }

  // Serialize chime-in/follow-up checks per group so rapid batches don't race into duplicate calls
  if ((isChimeInTurn || isFollowUpTurn) && activeGroupDispatches.has(groupId)) {
    return;
  }
  const isOwnerOnly = Boolean(cfg.ownerQQ && trimmedItems.every((m) => String(m.senderId) === cfg.ownerQQ));

  // Prefer explicit @mention or quote-reply to bot as fallback quote target
  const directTarget = [...trimmedItems].reverse().find((m) => m.mentionedSelf || m.repliedToBot);
  const { extraContext, quotedText, imagePaths, videoPaths, audioPaths } = await resolveExtraContext(trimmedItems, cfg, { isGroup: true, isOwnerPrivate: false });

  const remainingGroupTriggers = extractTriggerMessageIds(trimmedItems, { isGroup: true });
  if (remainingGroupTriggers.size > 0 && [...remainingGroupTriggers].every((id) => isMessageRecalled(id))) {
    log(`Group ${groupId} skipped after context resolve (trigger messages recalled)`);
    return;
  }

  for (const m of trimmedItems) {
    if (m.messageId) seenMsgIds.add(String(m.messageId));
  }

  let nextFollowUpRemaining = 0;
  if (cfg.requireMentionInGroup && hasTrimmedTrigger) {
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
  }
  if (isChimeInTurn) {
    chimeEngine.recordChimeAttempt(groupId);
  }

  // Isolate chime-in into an ephemeral session ONLY when mathematically cheaper than riding the main KV cache:
  // 1) Hot cache with very large context (>=70k): avoids high cache-read tax & protects fat history from NO_REPLY.
  // 2) Cold cache (>=45m idle, past Neon KV tail) with >=10k unrotated context: avoids full-price cold recompute.
  const isolateChimeIn = Boolean(
    isChimeInTurn && existingGroupSess?.conversationId && (
      existingGroupCtx >= 70_000
      || (existingGroupIdleMs >= 45 * 60 * 1000 && existingGroupCtx >= 10_000)
    ),
  );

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
          turnMode,
          chimeHint,
        }),
      {
        targetType: "group",
        targetId: groupId,
        // Only set fallback quote when someone explicitly @mentioned or quoted the bot
        replyToMessageId: directTarget?.messageId || undefined,
        atUserId: undefined,
        batchItems: trimmedItems,
      },
      {
        isRestricted: !isOwnerOnly,
        source: dispatchSource,
        imagePaths,
        videoPaths,
        audioPaths,
        ephemeral: isolateChimeIn,
        routeHint: {
          userText: trimmedItems.map((m) => m.text).filter(Boolean).join("\n"),
          quotedText,
          hasImages: imagePaths.length > 0 || videoPaths.length > 0,
          isDirectGroup: hasAtMention || hasReplyToBot || hasNameMention,
        },
      },
    );
    let pingPongTripped = false;
    if (dispatchRes?.replied) {
      const directTriggerSpeakers = trimmedItems
        .filter((m) => m.mentionedSelf || m.repliedToBot || (cfg.botName && String(m.text || "").includes(cfg.botName)))
        .map((m) => m.senderId);
      chimeEngine.recordBotGroupSpoke(groupId, {
        isChimeIn: isChimeInTurn,
        messageIds: dispatchRes.messageIds || [],
        replyText: dispatchRes.replyText || "",
        addressedUserIds: directTriggerSpeakers.length > 0 ? directTriggerSpeakers : trimmedItems.map((m) => m.senderId),
      });
      pingPongTripped = recordGroupPingPongReply(groupId, trimmedItems, cfg);
    }
    if (cfg.requireMentionInGroup) {
      if (pingPongTripped) {
        groupFollowUpState.delete(groupId);
      } else if (dispatchRes?.replied && nextFollowUpRemaining > 0) {
        groupFollowUpState.set(groupId, { remaining: nextFollowUpRemaining, expiresAt: Date.now() + FOLLOW_UP_WINDOW_MS });
      } else {
        groupFollowUpState.delete(groupId);
      }
    }
  } catch (err) {
    log(`Failed to dispatch group ${groupId}:`, err?.message || String(err));
  } finally {
    activeGroupDispatches.delete(groupId);
  }
}

function enqueuePrivateBufferedItem(senderId, item, cfg, explicitChatKey = "") {
  const isOwnerNow = Boolean(cfg.ownerQQ && String(senderId) === String(cfg.ownerQQ));
  const resolvedKey = explicitChatKey || getOwnerPrivateChatKey(senderId, isOwnerNow);
  // Lock target session key at enqueue time (never route mc:main into regular private debounce/ACP)
  const bufKey = resolvedKey === MC_CHAT_KEY ? `private:${senderId}` : resolvedKey;

  const list = privateBuffers.get(bufKey) || [];
  if (item.isPoke && list.length > 0 && list[list.length - 1]?.isPoke && list[list.length - 1]?.basePokeText === item.text) {
    const prev = list[list.length - 1];
    prev.pokeCount = (prev.pokeCount || 1) + 1;
    prev.text = `${prev.basePokeText.replace(/\]$/, "")} x${prev.pokeCount}]`;
  } else {
    list.push(item.isPoke ? { ...item, basePokeText: item.text, pokeCount: 1 } : item);
  }
  privateBuffers.set(bufKey, list);
  if (privateTimers.has(bufKey)) {
    clearTimeout(privateTimers.get(bufKey));
    privateTimers.delete(bufKey);
  }
  const nowMs = Date.now();
  if (!privateFirstAt.has(bufKey)) {
    privateFirstAt.set(bufKey, nowMs);
  }
  const firstAtMs = privateFirstAt.get(bufKey) || nowMs;
  const seq = (privateDebounceSeq.get(bufKey) || 0) + 1;
  privateDebounceSeq.set(bufKey, seq);

  const flushPrivate = async () => {
    privateTimers.delete(bufKey);
    privateFirstAt.delete(bufKey);
    privateDebounceSeq.set(bufKey, (privateDebounceSeq.get(bufKey) || 0) + 1);
    const rawItems = privateBuffers.get(bufKey);
    privateBuffers.delete(bufKey);
    const items = Array.isArray(rawItems) ? rawItems.filter((it) => !isMessageRecalled(it?.messageId)) : [];
    if (!items.length) return;
    const latestCfg = loadConfig();
    const latestIsOwner = Boolean(latestCfg.ownerQQ && String(senderId) === String(latestCfg.ownerQQ));
    if (!latestIsOwner && !latestCfg.allowPrivateNonOwner) return;
    const pChatKey = bufKey;
    const allPokes = items.every((it) => Boolean(it.isPoke));
    try {
      const { extraContext, quotedText, imagePaths, videoPaths, audioPaths } = allPokes
        ? { extraContext: "", quotedText: "", imagePaths: [], videoPaths: [], audioPaths: [] }
        : await resolveExtraContext(items, latestCfg, { isGroup: false, isOwnerPrivate: latestIsOwner });
      const activeItems = items.filter((it) => !isMessageRecalled(it?.messageId));
      if (!activeItems.length) {
        log(`Private ${senderId} skipped after context resolve (all messages recalled)`);
        return;
      }
      const routeItems = allPokes ? activeItems : activeItems.filter((it) => !it.isPoke);
      const userTextJoined = routeItems.map((it) => it.text).filter(Boolean).join("\n");
      const hasMedia = imagePaths.length > 0 || videoPaths.length > 0 || audioPaths.length > 0;
      const taskFingerprint = latestIsOwner
        ? computeTaskFingerprint(userTextJoined, { hasMedia, isPoke: allPokes })
        : "";
      const routeHintObj = {
        userText: userTextJoined,
        quotedText,
        extraContext,
        messageIds: routeItems.map((it) => it.messageId).filter(Boolean),
        isPoke: allPokes,
        hasImages: imagePaths.length > 0 || videoPaths.length > 0,
      };
      if (latestIsOwner && taskFingerprint) {
        const activeRun = activeChatRuns.get(pChatKey) || null;
        const lastDone = recentCompletedPrivateTasks.get(pChatKey) || null;
        let desiredRank = 0;
        const manualLock = manualTierLocks.get(pChatKey);
        if (manualLock?.tier) {
          desiredRank = getTierRank(manualLock.tier);
        } else {
          desiredRank = getTierRank(resolveChatModelId(latestCfg, pChatKey));
        }
        const dedupRes = evaluatePrivateTaskDedup({
          fingerprint: taskFingerprint,
          desiredTierRank: desiredRank,
          activeRun,
          lastCompleted: lastDone,
        });
        if (dedupRes.action === "skip_inflight") {
          const runningLabel = dedupRes.activeRun?.model || dedupRes.activeRun?.tier || "当前档位";
          log(`Skipped duplicate in-flight private task for ${pChatKey} (running=${runningLabel})`);
          if (!latestCfg.dryRun) {
            sendFormattedQQMessage({
              targetType: "private",
              targetId: senderId,
              text: `上一条相同指令正在用 ${runningLabel} 跑着呢，已免重复排队喵~`,
              isOwner: true,
            }).catch(() => {});
          }
          return;
        }
        if (dedupRes.action === "skip_recent_done") {
          const agoSec = Math.max(1, Math.round((Date.now() - dedupRes.lastCompleted.finishedAt) / 1000));
          log(`Skipped recently completed duplicate private task for ${pChatKey} (${agoSec}s ago at ${dedupRes.lastCompleted.model})`);
          if (!latestCfg.dryRun) {
            sendFormattedQQMessage({
              targetType: "private",
              targetId: senderId,
              text: `这条相同指令 ${agoSec} 秒前刚用 ${dedupRes.lastCompleted.model} 跑完啦，想重跑可换个说法或先切更高档位喵~`,
              isOwner: true,
            }).catch(() => {});
          }
          return;
        }
        if (dedupRes.action === "preempt_inflight") {
          log(`Preempting lower-tier in-flight duplicate for ${pChatKey} (${dedupRes.activeRun?.model || dedupRes.activeRun?.tier} -> rank ${desiredRank})`);
          abortChatInFlight(pChatKey);
          const cancelCid = dedupRes.activeRun?.convId || getChatSession(pChatKey)?.conversationId || "";
          if (cancelCid) {
            ownerAcpClient?.cancelTurn?.(cancelCid);
            chatAcpClient?.cancelTurn?.(cancelCid);
          }
        }
      }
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
            items: activeItems,
            includePersona,
            persona,
            personaUpdated,
            extraContext,
            convId,
          }),
        {
          targetType: "private",
          targetId: senderId,
          batchItems: activeItems,
        },
        {
          isRestricted: !latestIsOwner,
          isOwner: latestIsOwner,
          source: allPokes ? "poke" : "chat",
          imagePaths,
          videoPaths,
          audioPaths,
          routeHint: routeHintObj,
          taskFingerprint,
        },
      );
    } catch (err) {
      log(`Failed to dispatch private ${senderId}:`, err?.message || String(err));
    }
  };
  const cfgDelay = Math.max(0, Number.isFinite(Number(cfg.privateDebounceMs)) ? Number(cfg.privateDebounceMs) : 5000);
  const allPokesNow = list.every((it) => Boolean(it.isPoke));
  const baseDelay = allPokesNow ? Math.max(2000, Math.min(cfgDelay || 2500, 3000)) : cfgDelay;
  const incompleteMs = Math.max(baseDelay, Number.isFinite(Number(cfg.smartDebounceIncompleteMs)) ? Number(cfg.smartDebounceIncompleteMs) : 15000);
  const maxWaitMs = Math.max(baseDelay, Number.isFinite(Number(cfg.smartDebounceMaxWaitMs)) ? Number(cfg.smartDebounceMaxWaitMs) : 50000);
  const remainingCap = Math.max(0, (firstAtMs + maxWaitMs) - nowMs);
  const initialDelay = Math.min(baseDelay, remainingCap);

  if (initialDelay === 0 || list.length >= MAX_PRIVATE_BATCH_ITEMS) {
    flushPrivate().catch(() => {});
  } else {
    privateTimers.set(bufKey, setTimeout(() => { flushPrivate().catch(() => {}); }, initialDelay));
    if (!allPokesNow && cfg.smartDebounceEnabled !== false) {
      const nonPokeTexts = list.filter((it) => !it.isPoke).map((it) => it.text || "");
      const latestItem = list[list.length - 1];
      const hasMedia = Boolean(
        (latestItem?.images && latestItem.images.length > 0)
        || (latestItem?.videos && latestItem.videos.length > 0)
        || (latestItem?.audios && latestItem.audios.length > 0)
        || (latestItem?.forwardIds && latestItem.forwardIds.length > 0),
      );
      evaluateSmartDebounceDelay({
        texts: nonPokeTexts,
        latestText: latestItem?.text || "",
        hasMedia,
        baseDelayMs: baseDelay,
        incompleteDelayMs: incompleteMs,
        maxWaitMs,
        firstAtMs,
        nowMs,
      }).then((plan) => {
        if (privateDebounceSeq.get(bufKey) !== seq || privateBuffers.get(bufKey) !== list) return;
        const targetAt = nowMs + plan.delayMs;
        const waitMore = Math.max(0, targetAt - Date.now());
        if (plan.delayMs > initialDelay + 250) {
          if (privateTimers.has(bufKey)) clearTimeout(privateTimers.get(bufKey));
          privateTimers.set(bufKey, setTimeout(() => { flushPrivate().catch(() => {}); }, waitMore));
          log(`[SmartDebounce] ${bufKey} extended ${initialDelay}ms -> ${plan.delayMs}ms (${plan.reason})`);
        }
      }).catch(() => {});
    }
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
      handleInboundMessageRecall({ targetType: "group", targetId: groupId, messageId: recalledMsgId });
    }
    return;
  }

  if (evt.post_type === "notice" && evt.notice_type === "friend_recall") {
    const userId = String(evt.user_id || "");
    const recalledMsgId = String(evt.message_id || "");
    if (userId && recalledMsgId) {
      handleInboundMessageRecall({ targetType: "private", targetId: userId, messageId: recalledMsgId });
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
      await sendGroupMsg(conn, groupId, buildMessageSegments({ text: greetText, atUserId: newUserId, parseMentions: true }));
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
            const purgeKeys = evt.message_type === "private" && isOwner
              ? [`private:${senderId}`, `private:${senderId}:work`]
              : [chatKey];
            for (const pk of purgeKeys) {
              const curSess = getChatSession(pk);
              if (curSess?.conversationId) {
                convSeenMemIds.delete(curSess.conversationId);
                convSeenProfiles.delete(curSess.conversationId);
                convSeenExtras.delete(curSess.conversationId);
                clearChatSessionSeenState(pk);
                if (evt.message_type === "private") {
                  cleanupOldConversation(curSess.conversationId).catch(() => {});
                  deleteChatSession(pk);
                }
              }
            }
          }
          await replyCommandOutput(evt, memCmd.enabled ? "好啦，以后不再记你的事，之前的个人记忆也收起来了。" : "好耶，恢复记住你的事啦~");
          return;
        }
        if (memCmd.action === "forget") {
          const r = forgetMemoriesByQuery(memCmd.query, isOwner ? "" : senderId);
          if (r.count > 0) {
            const purgeKeys = evt.message_type === "private" && isOwner
              ? [`private:${senderId}`, `private:${senderId}:work`]
              : [chatKey];
            for (const pk of purgeKeys) {
              const curSess = getChatSession(pk);
              if (curSess?.conversationId) {
                convSeenMemIds.delete(curSess.conversationId);
                convSeenProfiles.delete(curSess.conversationId);
                convSeenExtras.delete(curSess.conversationId);
                clearChatSessionSeenState(pk);
                if (evt.message_type === "private") {
                  cleanupOldConversation(curSess.conversationId).catch(() => {});
                  deleteChatSession(pk);
                }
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
    const logChatKey = (evt.message_type === "private" && isOwner)
      ? getOwnerPrivateChatKey(senderId, true)
      : chatKey;
    appendChatLog({
      chatKey: logChatKey,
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

  // Public zero-token local utility commands (/天气, /github)
  const cleanCmdText = stripSelfMention(text);
  const isAllowedChat = evt.message_type === "private"
    ? (isOwner || cfg.allowPrivateNonOwner)
    : (cfg.allowAllGroups || cfg.allowedGroups.includes(String(evt.group_id || "")));
  if (isAllowedChat && /^\/(?:github|repo|开源)$/i.test(cleanCmdText)) {
    await replyCommandOutput(evt, "📦 Hepcat Bot 开源项目地址：\nhttps://github.com/Hepcatw/hepcat-bot\n欢迎点个 Star 喵~");
    return;
  }
  if (isAllowedChat && /^\/(?:好感度?|affinity)(?:\s+(.+))?$/i.test(cleanCmdText)) {
    const arg = cleanCmdText.replace(/^\/(?:好感度?|affinity)\s*/i, "").trim();
    const isGroupScope = evt.message_type === "group" && Boolean(evt.group_id);
    const scopeChatKey = isGroupScope ? `group:${evt.group_id}` : "";
    const groupParticipants = isGroupScope ? listChatParticipantIds(scopeChatKey) : null;
    if (groupParticipants && senderId) groupParticipants.add(String(senderId));
    const isInCurrentGroup = (uid, prof = null) => {
      if (!isGroupScope) return true;
      const sid = String(uid || "").trim();
      if (groupParticipants?.has(sid)) return true;
      const evs = Array.isArray(prof?.affinityEvents) ? prof.affinityEvents : [];
      return evs.some((ev) => String(ev?.chatKey || "") === scopeChatKey);
    };
    const filterScopedEvents = (events = []) => {
      if (!Array.isArray(events)) return [];
      if (!isGroupScope) return events;
      return events.filter((ev) => String(ev?.chatKey || "") === scopeChatKey);
    };
    const fmtAffEvents = (events = [], limit = 5) => {
      const scoped = filterScopedEvents(events);
      if (scoped.length === 0) return [];
      return scoped.slice(-limit).reverse().map((ev) => {
        const dt = ev.at
          ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ev.at))
          : "";
        const sign = Number(ev.delta) >= 0 ? `+${ev.delta}` : `${ev.delta}`;
        const srcTag = !isGroupScope && ev.chatKey ? ` [${String(ev.chatKey).replace(/^group:/, "群")}]` : "";
        return `  · ${dt ? `[${dt}] ` : ""}${sign} → ${ev.to}${ev.reason ? `（${ev.reason}）` : ""}${srcTag}`;
      });
    };
    const renderOne = (uid, fallbackName = "", maxEvents = 5) => {
      const prof = getUserProfile(uid);
      const aff = getAffinity(uid);
      const displayName = prof?.nickname || fallbackName || uid;
      const isBoss = Boolean(cfg.ownerQQ && String(uid) === String(cfg.ownerQQ));
      const lines = [
        `💗 ${displayName} (${uid}) 的好感度：${aff.score} 分${isBoss ? "（老大专属保护）" : ""}`,
      ];
      const evLines = fmtAffEvents(aff.events, maxEvents);
      if (evLines.length > 0) {
        lines.push(isGroupScope ? "本群最近变动：" : "最近变动：", ...evLines);
      } else {
        lines.push(isGroupScope ? "本群最近变动：暂无记录" : "最近变动：暂无增减记录（初始 60 分）");
      }
      return lines.join("\n");
    };

    if (!arg) {
      await replyCommandOutput(evt, renderOne(senderId, senderName, 5));
      return;
    }

    if (/^(?:榜|排行|榜单|top|rank|list)$/i.test(arg)) {
      const all = listUserProfiles(0) || [];
      const active = all.filter((p) => {
        if (!isInCurrentGroup(p.user_id, p)) return false;
        const scopedEvs = filterScopedEvents(p.affinityEvents);
        return isGroupScope
          ? (scopedEvs.length > 0 || Number(p.affinity) !== 60)
          : (Number(p.affinity) !== 60 || (Array.isArray(p.affinityEvents) && p.affinityEvents.length > 0));
      });
      if (active.length === 0) {
        await replyCommandOutput(evt, isGroupScope ? "💗 本群还没有产生过好感度变动呢，大家目前都是初始 60 分喵~" : "💗 还没有产生过好感度变动呢，大家目前都是初始 60 分喵~");
        return;
      }
      const scoreOf = (p) => (Number.isFinite(Number(p.affinity)) ? Number(p.affinity) : 60);
      const sorted = [...active].sort((a, b) => scoreOf(b) - scoreOf(a));
      const top = sorted.slice(0, 10);
      const title = isGroupScope ? `💗 本群好感度排行榜（共 ${active.length} 人有变动记录）` : `💗 全服好感度排行榜（共 ${active.length} 人有变动记录）`;
      const lines = [title];
      top.forEach((p, idx) => {
        const name = p.nickname || p.user_id;
        const cnt = filterScopedEvents(p.affinityEvents).length;
        lines.push(`${idx + 1}. ${name} (${p.user_id})：${p.affinity} 分${cnt ? `（${isGroupScope ? "本群" : ""}${cnt}次变动）` : ""}`);
      });
      const lows = sorted.filter((p) => Number(p.affinity) < 60).slice(-3).reverse();
      if (lows.length > 0) {
        lines.push("", "💢 好感告急区：");
        for (const p of lows) {
          lines.push(`· ${p.nickname || p.user_id} (${p.user_id})：${p.affinity} 分`);
        }
      }
      lines.push("", "💡 查个人：/好感 [@某人或QQ/昵称]");
      await replyCommandOutput(evt, lines.join("\n"));
      return;
    }

    const deltaMatch = arg.match(/^(加|增|add|\+|扣|减|sub|-)\s+@?(\d{5,15})\s+([+-]?\d+(?:\.\d+)?)(?:\s+(.+))?$/i)
      || arg.match(/^@?(\d{5,15})\s+([+-]\d+(?:\.\d+)?)(?:\s+(.+))?$/i);
    const replyDeltaMatch = (!deltaMatch && replyToId)
      ? arg.match(/^(加|增|add|\+|扣|减|sub|-)\s+([+-]?\d+(?:\.\d+)?)(?:\s+(.+))?$/i)
      : null;
    if (deltaMatch || replyDeltaMatch) {
      if (!isOwner) {
        await replyCommandOutput(evt, "哼，改好感度只有老大才能操作喵！");
        return;
      }
      let targetUid = "";
      let signedDelta = 0;
      let reason = "";
      if (replyDeltaMatch) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const orig = await getMsg(conn, replyToId);
          const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
          if (/^\d{5,15}$/.test(uid)) targetUid = uid;
        } catch {}
        if (!targetUid) {
          await replyCommandOutput(evt, "没读到被引用消息的发送者，请直接写 `/好感 扣 @某人 5 [原因]` 喵~");
          return;
        }
        const op = String(replyDeltaMatch[1] || "").toLowerCase();
        const mag = Math.abs(Number(replyDeltaMatch[2]));
        const isSub = op === "扣" || op === "减" || op === "sub" || op === "-";
        signedDelta = isSub ? -mag : mag;
        reason = (replyDeltaMatch[3] || (isSub ? "老大手动扣分" : "老大手动加分")).trim();
      } else if (deltaMatch.length >= 5 && /^(?:加|增|add|\+|扣|减|sub|-)$/i.test(String(deltaMatch[1] || ""))) {
        const op = String(deltaMatch[1] || "").toLowerCase();
        targetUid = deltaMatch[2];
        const mag = Math.abs(Number(deltaMatch[3]));
        const isSub = op === "扣" || op === "减" || op === "sub" || op === "-";
        signedDelta = isSub ? -mag : mag;
        reason = (deltaMatch[4] || (isSub ? "老大手动扣分" : "老大手动加分")).trim();
      } else {
        targetUid = deltaMatch[1];
        signedDelta = Number(deltaMatch[2]);
        reason = (deltaMatch[3] || (signedDelta < 0 ? "老大手动扣分" : "老大手动加分")).trim();
      }
      if (!Number.isFinite(signedDelta) || signedDelta === 0) {
        await replyCommandOutput(evt, "请输入非零的加减分数值，例如 `/好感 扣 @某人 5 原因`");
        return;
      }
      const before = getAffinity(targetUid);
      const nextRaw = Math.round((before.score + signedDelta) * 10) / 10;
      const res = setAffinity(targetUid, nextRaw, reason, { ownerQQ: cfg.ownerQQ, chatKey: isGroupScope ? scopeChatKey : "" });
      if (!res?.ok) {
        await replyCommandOutput(evt, `调整失败：${res?.reason || "参数无效"}`);
        return;
      }
      const actualDelta = Math.round((res.score - before.score) * 10) / 10;
      const deltaTag = actualDelta >= 0 ? `+${actualDelta}` : `${actualDelta}`;
      const prof = getUserProfile(targetUid);
      await replyCommandOutput(
        evt,
        `✅ 已为 ${prof?.nickname || targetUid} (${targetUid}) ${actualDelta < 0 ? "扣分" : "加分"} ${deltaTag}：${before.score} → ${res.score} 分（原因：${reason}）`,
      );
      return;
    }

    const setMatch = arg.match(/^(?:设|设置|set)\s+@?(\d{5,15})\s+(-?\d+(?:\.\d+)?)(?:\s+(.+))?$/i);
    if (setMatch) {
      if (!isOwner) {
        await replyCommandOutput(evt, "哼，改好感度只有老大才能操作喵！");
        return;
      }
      const targetUid = setMatch[1];
      const targetScore = Number(setMatch[2]);
      const reason = (setMatch[3] || "老大手动调整").trim();
      const res = setAffinity(targetUid, targetScore, reason, { ownerQQ: cfg.ownerQQ, chatKey: isGroupScope ? scopeChatKey : "" });
      if (!res?.ok) {
        await replyCommandOutput(evt, `设置失败：${res?.reason || "参数无效"}`);
        return;
      }
      const prof = getUserProfile(targetUid);
      await replyCommandOutput(
        evt,
        `✅ 已将 ${prof?.nickname || targetUid} (${targetUid}) 的好感度调整为 ${res.score} 分（原因：${reason}）`,
      );
      return;
    }

    const qqMatch = arg.match(/^@?(\d{5,15})$/);
    if (qqMatch) {
      const targetUid = qqMatch[1];
      const targetProf = getUserProfile(targetUid);
      if (isGroupScope && !isInCurrentGroup(targetUid, targetProf)) {
        await replyCommandOutput(evt, "本群里还没见过这位群友喵，不能跨群偷看别人好感哦~");
        return;
      }
      await replyCommandOutput(evt, renderOne(targetUid, targetProf?.nickname || "", 4));
      return;
    }
    const kw = arg.replace(/^@/, "").toLowerCase();
    const all = listUserProfiles(0) || [];
    const hit = all.find((p) =>
      isInCurrentGroup(p.user_id, p)
      && (String(p.nickname || "").toLowerCase().includes(kw) || String(p.alias || "").toLowerCase().includes(kw)),
    );
    if (!hit) {
      await replyCommandOutput(evt, isGroupScope ? `本群没找到叫「${arg}」的群友喵（可以直接 /好感 @对方）` : `没找到叫「${arg}」的群友档案喵（可以直接 /好感 @对方 或 /好感 QQ号）`);
      return;
    }
    await replyCommandOutput(evt, renderOne(hit.user_id, hit.nickname, 4));
    return;
  }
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
  const modeSwitchMatch = evt.message_type === "private" && isOwner
    ? cleanCmdText.match(/^\/(切换|switch|mode|工作|work|干活|聊天|chat|日常|mc模式|玩mc)(?:\s+(\S+))?$/i)
    : null;
  if (modeSwitchMatch) {
    const cmdName = (modeSwitchMatch[1] || "").trim().toLowerCase();
    const arg = (modeSwitchMatch[2] || "").trim().toLowerCase();
    const cur = getOwnerPrivateMode(senderId);
    let next;
    if (cmdName === "mc模式" || cmdName === "玩mc" || arg === "mc" || arg === "minecraft" || arg === "游戏") {
      next = "mc";
    } else if (cmdName === "工作" || cmdName === "work" || cmdName === "干活" || arg === "工作" || arg === "work" || arg === "干活") {
      next = "work";
    } else if (cmdName === "聊天" || cmdName === "chat" || cmdName === "日常" || arg === "聊天" || arg === "chat" || arg === "日常" || arg === "main") {
      next = "chat";
    } else {
      next = cur === "chat" ? "work" : "chat";
    }
    ownerPrivateMode.set(String(senderId), next);
    if (next === "mc") {
      await replyCommandOutput(
        evt,
        `⛏️ 已切换到【MC 模式】（独立会话 ${MC_CHAT_KEY}，专心陪你玩 Minecraft 不污染聊天/工作上下文；发 /mc start 上线，发 /聊天 或 /工作 随时切回）喵~`,
      );
    } else {
      await replyCommandOutput(
        evt,
        next === "work"
          ? "已切换到【工作模式】（独立会话，专心干活不污染聊天上下文；发 /reset 只重置工作会话，发 /聊天 或 /切换 随时切回聊天）喵~"
          : "已切换到【聊天模式】（回到咱俩日常主会话；发 /工作 或 /mc模式 随时切换）喵~",
      );
    }
    return;
  }

  if (evt.message_type === "private") {
    if (!isOwner && !cfg.allowPrivateNonOwner) {
      return;
    }
    if (isOwner && getOwnerPrivateMode(senderId) === "mc") {
      mcBridge.handleOwnerQQMessage(text, { senderId, evt }).catch((err) => {
        log(`MC QQ handler error: ${err?.message || err}`);
      });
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
      getOwnerPrivateChatKey(senderId, isOwner),
    );
    return;
  }

  if (evt.message_type === "group" && evt.group_id) {
    const groupId = String(evt.group_id);
    if ((!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) {
      return;
    }
    const msgIdStr = evt.message_id ? String(evt.message_id) : "";
    let isAutomatedSender = false;
    try {
      isAutomatedSender = chimeEngine.isKnownOtherBot(senderId, cfg);
    } catch {}
    chimeEngine.recordInboundGroupMessage(groupId, {
      messageId: msgIdStr,
      senderId,
      text,
      isAutomated: isAutomatedSender,
      cfg,
    });
    const list = groupBuffers.get(groupId) || [];
    list.push({
      messageId: msgIdStr,
      senderId,
      senderName,
      text,
      mentionedSelf,
      repliedToBot: Boolean(replyToId && chimeEngine.isReplyToBot(groupId, replyToId)),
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
    const gNowMs = Date.now();
    if (!groupFirstAt.has(groupId)) groupFirstAt.set(groupId, gNowMs);
    const gFirstAtMs = groupFirstAt.get(groupId) || gNowMs;
    const gSeq = (groupDebounceSeq.get(groupId) || 0) + 1;
    groupDebounceSeq.set(groupId, gSeq);
    const delay = Math.max(500, Number(cfg.groupDebounceMs) || 3000);
    const gMaxWaitMs = Math.max(delay, Math.min(20000, Number(cfg.smartDebounceMaxWaitMs) || 20000));
    const gInitialDelay = Math.max(0, Math.min(delay, (gFirstAtMs + gMaxWaitMs) - gNowMs));
    groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), gInitialDelay));

    if (cfg.smartDebounceEnabled !== false && gInitialDelay > 0) {
      const distinctSenders = new Set(list.map((m) => String(m.senderId || "")).filter(Boolean));
      const fuState = groupFollowUpState.get(groupId);
      const inFollowUp = Boolean(fuState && fuState.remaining > 0 && fuState.expiresAt > gNowMs);
      const isDirectWake = list.some((m) => m.mentionedSelf || m.repliedToBot) || inFollowUp;
      if (distinctSenders.size === 1 && isDirectWake) {
        const gIncompleteMs = Math.min(
          Math.max(delay * 2, 8000),
          Math.max(delay, Number(cfg.smartDebounceIncompleteMs) || 15000),
        );
        const latestHasMedia = Boolean(
          (images && images.length > 0)
          || (videos && videos.length > 0)
          || (audios && audios.length > 0)
          || (forwardIds && forwardIds.length > 0),
        );
        evaluateSmartDebounceDelay({
          texts: list.map((m) => m.text || ""),
          latestText: text || "",
          hasMedia: latestHasMedia,
          baseDelayMs: delay,
          incompleteDelayMs: gIncompleteMs,
          maxWaitMs: gMaxWaitMs,
          firstAtMs: gFirstAtMs,
          nowMs: gNowMs,
        }).then((plan) => {
          if (groupDebounceSeq.get(groupId) !== gSeq || groupBuffers.get(groupId) !== list) return;
          if (plan.delayMs > gInitialDelay + 250) {
            if (groupTimers.has(groupId)) clearTimeout(groupTimers.get(groupId));
            const waitMore = Math.max(0, (gNowMs + plan.delayMs) - Date.now());
            groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), waitMore));
            log(`[SmartDebounce] group:${groupId} extended ${gInitialDelay}ms -> ${plan.delayMs}ms (${plan.reason})`);
          }
        }).catch(() => {});
      }
    }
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
  execFileAsync,
  resolveAgyBinary,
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
let wsConnecting = false;
let gatewayIpcServer = null;
let pendingRestartAfterTurn = null;
let restartInProgress = false;

function triggerDetachedGatewayRestart(reason = "requested") {
  if (restartInProgress) return;
  restartInProgress = true;
  log(`Triggering detached gateway restart (reason=${reason}, pid=${process.pid})`);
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
    log(`triggerDetachedGatewayRestart spawn failed: ${err?.message || String(err)}`);
  }
  try { cleanupGatewayResources(); } catch {}
  process.exit(0);
}
const GATEWAY_IPC_SOCK = path.join(os.tmpdir(), "hepcat-gateway-ipc.sock");

function cleanupGatewayResources() {
  try { mcBridge?.shutdown?.(); } catch {}
  try { ownerAcpClient?.close(); } catch {}
  try { chatAcpClient?.close(); } catch {}
  try { gatewayIpcServer?.close(); } catch {}
  try {
    if (process.platform !== "win32" && fs.existsSync(GATEWAY_IPC_SOCK)) {
      fs.unlinkSync(GATEWAY_IPC_SOCK);
    }
  } catch {}
}

function buildWsTargetUrl(conn) {
  const wsTarget = new URL(conn.wsUrl);
  if (conn.wsToken && !wsTarget.searchParams.has("access_token")) {
    wsTarget.searchParams.set("access_token", conn.wsToken);
  }
  return wsTarget;
}

async function connectLoop() {
  if (wsConnecting) return;
  wsConnecting = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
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

    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      return;
    }

    activeWsSignature = wsTarget.toString();
    log(`Connecting OneBot WS: ${wsTarget.origin}${wsTarget.pathname}`);
    const ws = new WebSocket(activeWsSignature);
    activeWs = ws;

    let disconnected = false;
    let connectTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        scheduleReconnect("connect timeout");
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.close(); } catch {}
        }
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
      // Avoid calling ws.close() synchronously inside undici's error handler (can cause recursive failWebsocketConnection stack overflow)
      scheduleReconnect(e?.message ? `error:${e.message}` : "error");
    });
  } finally {
    wsConnecting = false;
  }
}

// Hot-reload OneBot WS connection when user updates SnowLuma dir or manual OneBot URL/Token in panel
setInterval(() => {
  try {
    if (!wsConnecting && (!activeWs || activeWs.readyState === WebSocket.CLOSED) && !reconnectTimer) {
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
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        try { activeWs.close(); } catch {}
      } else if (!wsConnecting) {
        connectLoop();
      }
    }
  } catch {}
}, 5000);

function startGatewayControlIpc() {
  if (process.platform === "win32") return;
  const sockPath = GATEWAY_IPC_SOCK;
  try {
    if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
  } catch {}
  const server = http.createServer(async (req, res) => {
    const urlPath = String(req.url || "").split("?")[0];
    const readBody = () => new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
      });
      req.on("error", () => resolve({}));
    });
    const sendJson = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === "POST" && urlPath === "/distill") {
        const body = await readBody();
        const out = await scheduledTasks.runDistillNow(loadConfig(), {
          force: body.force !== false,
          drainAll: Boolean(body.drainAll),
        });
        return sendJson(200, out);
      }
      if (req.method === "POST" && urlPath === "/maintain") {
        const body = await readBody();
        const out = await scheduledTasks.runMaintenanceNow(loadConfig(), { force: Boolean(body.force) });
        return sendJson(200, out);
      }
      if (req.method === "POST" && urlPath === "/compile-wiki") {
        const body = await readBody();
        const out = await scheduledTasks.runWikiCompileNow(loadConfig(), {
          userId: String(body.userId || "").trim(),
          force: Boolean(body.force),
          maxPeople: Number(body.maxPeople) || 12,
        });
        return sendJson(200, out);
      }
      if (req.method === "POST" && urlPath === "/restart-after-turn") {
        const body = await readBody();
        let targetKey = String(body.chatKey || "").trim();
        const reason = String(body.reason || "agent_requested").trim().slice(0, 60);
        // When chatKey is omitted, auto-lock onto active owner :work / private session so other group replies cannot preempt it!
        if (!targetKey && activeChatRuns.size > 0) {
          const curCfg = loadConfig();
          const ownerQQ = String(curCfg?.ownerQQ || "").trim();
          const ownerWorkKey = ownerQQ ? `private:${ownerQQ}:work` : "";
          const ownerChatKey = ownerQQ ? `private:${ownerQQ}` : "";
          if (ownerWorkKey && activeChatRuns.has(ownerWorkKey)) {
            targetKey = ownerWorkKey;
          } else if (ownerChatKey && activeChatRuns.has(ownerChatKey)) {
            targetKey = ownerChatKey;
          } else {
            const anyWork = [...activeChatRuns.keys()].find((k) => String(k).endsWith(":work"));
            if (anyWork) targetKey = anyWork;
          }
        }
        const waitKeys = new Set(activeChatRuns.keys());
        if (targetKey && activeChatRuns.has(targetKey)) waitKeys.add(targetKey);
        const hasActiveTurn = waitKeys.size > 0;
        if (!hasActiveTurn) {
          setTimeout(() => triggerDetachedGatewayRestart(reason), 500);
          return sendJson(200, { ok: true, mode: "immediate_500ms", reason });
        }
        if (pendingRestartAfterTurn?.fallbackTimer) {
          clearTimeout(pendingRestartAfterTurn.fallbackTimer);
        }
        const fallbackTimer = setTimeout(() => {
          if (pendingRestartAfterTurn) {
            const r = pendingRestartAfterTurn.reason || reason;
            pendingRestartAfterTurn = null;
            log(`Deferred restart fallback timeout reached; restarting now (reason=${r})`);
            triggerDetachedGatewayRestart(`${r}:fallback`);
          }
        }, 180_000);
        if (typeof fallbackTimer.unref === "function") fallbackTimer.unref();
        pendingRestartAfterTurn = { chatKey: targetKey, waitKeys, reason, requestedAt: Date.now(), fallbackTimer };
        const waitLabel = targetKey || `all(${[...(waitKeys || [])].join(",")})`;
        log(`Armed deferred gateway restart after current turn finishes (wait=${waitLabel}, reason=${reason})`);
        return sendJson(200, { ok: true, mode: "after_turn", chatKey: targetKey || "*", waitKeys: waitKeys ? [...waitKeys] : [targetKey], reason });
      }
      sendJson(404, { ok: false, reason: "not_found" });
    } catch (err) {
      sendJson(500, { ok: false, reason: err?.message || String(err) });
    }
  });
  gatewayIpcServer = server;
  server.on("error", (err) => {
    log("Gateway IPC error:", err?.message || String(err));
  });
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    log(`Gateway local IPC listening on ${sockPath}`);
  });
}

process.on("unhandledRejection", (reason) => {
  const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  log("Unhandled promise rejection:", detail);
});
process.on("SIGTERM", () => {
  cleanupGatewayResources();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanupGatewayResources();
  process.exit(0);
});

ensureSharedMlDaemon().catch(() => {});
mcBridge.init().catch((err) => log(`MC bridge init error: ${err?.message || err}`));
startGatewayControlIpc();
connectLoop();

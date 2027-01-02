import { shanghaiParts, shortTime } from "../../shared/shanghai-time.mjs";
import { refreshSeenMemory, forgetSeenMemory } from "../../shared/seen-memory.mjs";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readMimicStyleDelta, isMimicTargetRecentlyActive } from "../../shared/mimic.mjs";
import { AcpClient } from "../../shared/acp-client.mjs";
import * as configMod from "../../shared/config.mjs";
import { botTempDir, getDataDir, loadConfig, saveConfig, resolveOneBotConnection } from "../../shared/config.mjs";
import {
  appendChatLog,
  getActiveBotId,
  getChatRevision,
  getRecallRevision,
  recordRecallLog,
  recordMemoryTrace,
  getMemoryChanges,
  isNoMemoryUser,
  warmMemoryIndex,
  retireChatSession,
  estimateTokensRough,
  forgetMemoriesByQuery,
  getAppMeta,
  getAffinity,
  getDb,
  getChatSession,
  getUserProfile,
  invalidateBotGroupReply,
  listChatParticipantIds,
  listUserProfiles,
  parseMemoryCommand,
  purgeChatLogMessages,
  recordBotGroupReply,
  recordTokenUsage,
  saveMemory,
  setAffinity,
  setAppMeta,
  setNoMemoryUser,
  touchMemories,
  upsertChatSession,
  getLastChatContextTokens as getTrackedChatContextTokens,
  saveChatContextTokens,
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
import { checkTargetAllowed, sendFormattedQQMessage, stripInlineMemoryTags } from "../../shared/outbound.mjs";
import { createAffinityEvidence, quoteAuthorRows, sentAddresses } from "./lib/affinity-evidence.mjs";
import { createMemoryToolBridge } from "./lib/memory-tool-bridge.mjs";
import { createWsLivenessMonitor } from "./lib/ws-liveness.mjs";
import {
  commitLayer2CueExposure,
  releaseLayer2EventReservation,
  reserveLayer2Event,
} from "../../shared/memory-layer2-cues.mjs";
import { memoryScopeAllowed, memoryUserAllowed, memoryExcludedIds, mixedProfileEvidence } from "../../shared/memory-access.mjs";
import { stripAffinityTags, normalizeAffinity } from "../../shared/memory-v2-helpers.mjs";
import { inSavepoint } from "../../shared/sqlite-helpers.mjs";
import {
  classifyThinkingTier,
  detectExplicitTierDirective,
  fetchOpenMeteoWeather,
  needsOwnerCodingTools,
} from "../../shared/local-extras.mjs";
import { getDrawStartStickerPath, pickStickerByTag, stealStickerFromUrl } from "../../shared/stickers.mjs";
import { DRAW_LOG_PATH, parseDrawSpec, spawnDetachedDrawProcess } from "../../shared/gen-image.mjs";
import { getPersona } from "../../shared/personas.mjs";
import {
  blockUser,
  checkInboundSafety,
  getBlockedUserEntry,
  isBlockedUser,
} from "../../shared/safety-guard.mjs";
import { getCatWorkspaceDir, syncCatWorkspace } from "../../shared/workspace.mjs";
import { ensureSharedMlDaemon } from "../../shared/local-vector.mjs";
import { evaluateSmartDebounceDelay } from "../../shared/smart-debounce.mjs";
import { createGatewayReports } from "./lib/reports.mjs";
import { createOwnerSlashCommandHandler } from "./lib/commands.mjs";
import { createContextPromptBuilder } from "./lib/context-prompt.mjs";
import { createThinkingRouter } from "./lib/router.mjs";
import { createScheduledTasks } from "./lib/tasks.mjs";
import { createWeeklyMemoryAuditor } from "./lib/weekly-audit.mjs";
import { createGroupChimeEngine, FOLLOW_UP_WINDOW_MS } from "./lib/chime-engine.mjs";
import {
  computeTaskFingerprint,
  claimGroupDispatch,
  pendingTierRank,
  evaluatePrivateTaskDedup,
  extractTierFromModel,
  getTierRank,
} from "./lib/task-dedup.mjs";
import {
  evaluateSessionRotation,
  resolveChatIdleMs,
  chatIdleReason,
  PRIVATE_FAT_CTX_TOKENS,
  PRIVATE_HARD_MAX_TURNS,
} from "./lib/session-rotation.mjs";
import { createSessionReset, rememberLiveTurn } from "./lib/session-reset.mjs";
import {
  formatMediaBypassBlock,
  shouldUseMediaBypass,
  summarizeMediaInEphemeralSession,
} from "./lib/media-bypass.mjs";
import { buildDrawCliArgs, createRecentChatImageStore } from "./lib/draw-refs.mjs";

const execFileAsync = promisify(execFile);
const __gatewayDir = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__gatewayDir, "..", "..");

let ownerAcpClient = null;
let chatAcpClient = null;
let bgAcpClient = null;
let bgAcpIdleTimer = null;
const BG_ACP_IDLE_CLOSE_MS = 2 * 60 * 1000;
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

function touchBgAcpIdleTimer() {
  if (bgAcpIdleTimer) clearTimeout(bgAcpIdleTimer);
  bgAcpIdleTimer = setTimeout(() => {
    bgAcpIdleTimer = null;
    if (!bgAcpClient) return;
    // A multi-batch job may still own the client between calls. Only retire
    // the idle worker, keeping any later calls under the same idle watchdog.
    if (!bgAcpClient.releaseIdleWorker()) {
      touchBgAcpIdleTimer();
    }
  }, BG_ACP_IDLE_CLOSE_MS);
  if (typeof bgAcpIdleTimer.unref === "function") bgAcpIdleTimer.unref();
}

function getAcpClient({ isOwnerPrivate = false, isBackground = false } = {}) {
  if (isBackground) {
    if (!bgAcpClient) {
      try { syncCatWorkspace(); } catch {}
      bgAcpClient = new AcpClient({
        bin: resolveAgyBinary(),
        agent: process.env.HEPCAT_ACP_BG_AGENT || "hepcat-bg",
        onActivity: touchBgAcpIdleTimer,
        cwd: getCatWorkspaceDir(),
        addDirs: [],
        log,
      });
    }
    touchBgAcpIdleTimer();
    return bgAcpClient;
  }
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

function buildAcpMcpServers({
  chatKey = "",
  isOwnerPrivate = false,
  isOwnerWorkMode = false,
  isBackground = false,
  memoryBridgeUrl = "",
  memoryBridgeToken = "",
} = {}) {
  if (isBackground || process.env.HEPCAT_ACP_DISABLE_MCP === "1") return [];
  const servers = [];
  const cfg = loadConfig();
  // Dedicated read-only memory MCP adapter mounted ONLY for authorized foreground chats
  // (normal group chats & non-work DMs), keeping owner tools & background tasks strictly separated.
  const scopeOk = typeof memoryScopeAllowed === "function" ? memoryScopeAllowed(chatKey) : true;
  if (!isOwnerWorkMode && memoryBridgeUrl && memoryBridgeToken && chatKey && !chatKey.endsWith(":work")
      && cfg.memoryOnDemandTools !== false && scopeOk) {
    const readonlyEntry = path.join(PLUGIN_ROOT, "mcp", "memory-readonly-server.mjs");
    if (fs.existsSync(readonlyEntry)) {
      servers.push({
        name: "hepcat-memory",
        command: process.execPath,
        args: [readonlyEntry],
        env: [
          { name: "HEPCAT_MEM_BRIDGE_URL", value: memoryBridgeUrl },
          { name: "HEPCAT_MEM_BRIDGE_TOKEN", value: memoryBridgeToken },
        ],
      });
    }
  }
  if (!isOwnerPrivate) return servers;
  // Casual coding requests also use hepcat-owner. Only an explicit work
  // session owned by the current account gets the extra stdio server.
  if (isOwnerWorkMode) {
    const owner = String(cfg.ownerQQ || "").trim();
    if (!owner || chatKey !== `private:${owner}:work`) return [];
    const entry = path.join(PLUGIN_ROOT, "tools", "agy-fast-work.mjs");
    if (fs.existsSync(entry)) {
      servers.push({ name: "agy-fast", command: process.execPath, args: [entry], env: [] });
    }
  }
  // The pre-existing QQ MCP opt-in remains independent.
  const serverScript = path.join(PLUGIN_ROOT, "mcp", "server.mjs");
  if (process.env.HEPCAT_ACP_ENABLE_MCP === "1" && fs.existsSync(serverScript)) {
    servers.push({
      name: "hepcat-chat",
      command: process.execPath,
      args: [serverScript, "--mode=chat"],
      env: [{ name: "HEPCAT_DATA_DIR", value: getDataDir() }],
    });
  }
  return servers;
}

const DRAW_DAILY_LIMIT = 3;
function recordToolDisclosureIntoActiveTurn({ chatKey = "", userIds = [], scopes = [] } = {}) {
  const key = String(chatKey || "").trim();
  if (!key || key.endsWith(":work")) return;
  const cleanIds = (Array.isArray(userIds) ? userIds : []).map((u) => String(u || "").trim()).filter(Boolean);
  const cleanScopes = (Array.isArray(scopes) ? scopes : []).map((s) => String(s || "").trim()).filter(Boolean);
  if (!cleanIds.length && !cleanScopes.length) return;
  const run = typeof activeChatRuns !== "undefined" ? activeChatRuns.get(key) : null;
  if (run) {
    run.promptSources ??= { ids: [], scopes: [] };
    const idSet = new Set(run.promptSources.ids || []);
    const scopeSet = new Set(run.promptSources.scopes || []);
    for (const uid of cleanIds) idSet.add(uid);
    for (const sc of cleanScopes) scopeSet.add(sc);
    run.promptSources.ids = [...idSet];
    run.promptSources.scopes = [...scopeSet];
  }
  const live = typeof liveChatSessions !== "undefined" ? liveChatSessions.get(key) : null;
  if (live && (!run?.convId || live.id === run.convId)) {
    live.speakers ??= new Set();
    live.sourceScopes ??= new Set();
    for (const uid of cleanIds) live.speakers.add(uid);
    for (const sc of cleanScopes) live.sourceScopes.add(sc);
  }
}
const memoryToolBridge = createMemoryToolBridge({ log, onToolDisclosure: recordToolDisclosureIntoActiveTurn });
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
  "🥺": "111",
  "可怜": "111",
  "委屈": "106",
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
  return REACTION_EMOJI_MAP[key] || REACTION_EMOJI_MAP[key.replace(/\uFE0F/g, "")] || "";
}

const drawImageStore = createRecentChatImageStore({
  isRecalled: (msgId) => isMessageRecalled(msgId),
  isScopeAllowed: (key) => memoryScopeAllowed(key),
  isExcluded: (uid) => memoryExcludedIds().has(String(uid || "")),
  isBlocked: (uid) => isBlockedUser(uid, { fresh: true }),
  getBlockedEntry: (uid) => getBlockedUserEntry(uid, { fresh: true }),
  isExplicitNoMemory: (uid) => Boolean(getDb().prepare("SELECT 1 FROM no_memory_users WHERE user_id = ? LIMIT 1").get(String(uid || ""))),
});

function rememberTurnChatImages(chatKey, imagePaths, imageMeta, relayTarget, isOwnerWorkMode, hasInboundImages = false) {
  const sourceItems = Array.isArray(imageMeta) && imageMeta.length > 0 ? imageMeta : imagePaths;
  const hadExplicitImages = Boolean(hasInboundImages)
    || (Array.isArray(imagePaths) && imagePaths.length > 0)
    || (Array.isArray(imageMeta) && imageMeta.length > 0);
  const fallbackSenderIds = (relayTarget?.batchItems || []).map((m) => m?.senderId);
  const fallbackMsgIds = (relayTarget?.batchItems || []).flatMap((m) => [m?.messageId, m?.replyToId]);
  return drawImageStore.record(chatKey, sourceItems, {
    isOwnerWorkMode,
    hadExplicitImages,
    fallbackSenderIds,
    fallbackMsgIds,
  });
}

function resolveChatDrawRefImages(chatKey, turnState, cfg) {
  try { getDb(); } catch { return []; }
  return drawImageStore.resolveForDraw(chatKey, turnState, {
    ownerQQ: cfg?.ownerQQ || "",
  });
}

function triggerBackgroundDraw(drawSpec, targetType, targetId, opts = {}) {
  const built = buildDrawCliArgs(drawSpec, {
    targetType,
    targetId,
    defaultSelfRef: DEFAULT_DRAW_REF,
    chatImages: opts?.chatImages || [],
    skipStartSticker: Boolean(opts?.skipStartSticker),
    includeBg: false,
  });
  if (!built) return false;
  const { cliArgs, parsed, safeChatRefs } = built;
  const scriptPath = fs.existsSync("/opt/hepcat-bot/shared/gen-image.mjs")
    ? "/opt/hepcat-bot/shared/gen-image.mjs"
    : path.join(PLUGIN_ROOT, "shared", "gen-image.mjs");
  const launched = spawnDetachedDrawProcess(scriptPath, cliArgs, {
    logPath: DRAW_LOG_PATH,
    onError: (err) => log("Background gen-image error:", err?.message || String(err)),
  });
  if (!launched.ok) {
    log(`Failed to spawn gen-image (${launched.stage}):`, launched.error?.message || String(launched.error));
    return false;
  }
  log(`Triggered background draw (${targetType}:${targetId}, pid=${launched.pid}, ref=${parsed.useRef}, img=${parsed.useImg}, chatRefs=${safeChatRefs.length}): ${parsed.prompt.slice(0, 80)}`);
  return true;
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

function pruneGroupPingPongState(st, now) {
  for (const [pid, until] of st.peerCooldowns.entries()) {
    if (until <= now) st.peerCooldowns.delete(pid);
  }
  for (const [pid, info] of st.peerStreaks.entries()) {
    if (!info || now - info.lastAt > PING_PONG_WINDOW_MS) st.peerStreaks.delete(pid);
  }
  if (st.nonOwnerReplyTimes.length > 0) {
    st.nonOwnerReplyTimes = st.nonOwnerReplyTimes.filter((t) => now - t <= PING_PONG_WINDOW_MS);
  }
  if (st.groupCooldownUntil > 0 && st.groupCooldownUntil <= now) {
    st.groupCooldownUntil = 0;
  }
}

function getGroupPingPongState(groupId) {
  let st = groupPingPongGuard.get(groupId);
  if (!st) {
    if (groupPingPongGuard.size > 200) {
      const now = Date.now();
      for (const [gid, entry] of groupPingPongGuard.entries()) {
        pruneGroupPingPongState(entry, now);
        if (entry.peerCooldowns.size === 0 && entry.peerStreaks.size === 0
            && entry.nonOwnerReplyTimes.length === 0 && entry.groupCooldownUntil <= now) {
          groupPingPongGuard.delete(gid);
        }
      }
    }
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
  pruneGroupPingPongState(st, now);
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
  const activeItems = trimmedItems.filter((m) => m.mentionedSelf || m.repliedToBot || chimeEngine.isValidNameMention(groupId, [m], cfg));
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
  pruneGroupPingPongState(st, now);
  if (hasOwner) {
    st.peerStreaks.clear();
    st.groupCooldownUntil = 0;
    st.nonOwnerReplyTimes = [];
    return false;
  }
  let tripped = false;
  st.nonOwnerReplyTimes.push(now);
  if (st.nonOwnerReplyTimes.length >= PING_PONG_GROUP_BURST_MAX) {
    st.groupCooldownUntil = now + PING_PONG_GROUP_COOLDOWN_MS;
    st.nonOwnerReplyTimes = [];
    log(`Group ${groupId} ping-pong circuit breaker tripped (group burst >= ${PING_PONG_GROUP_BURST_MAX} in ${PING_PONG_WINDOW_MS / 1000}s, cooldown ${PING_PONG_GROUP_COOLDOWN_MS / 1000}s)`);
    tripped = true;
  }
  const activeItems = trimmedItems.filter((m) => m.mentionedSelf || m.repliedToBot || chimeEngine.isValidNameMention(groupId, [m], cfg));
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
const liveChatSessions = new Map(); // Only sessions committed by this process.
const GATEWAY_STARTED_TIME_STR = new Date().toTimeString().slice(0, 8);
const restartNotifiedChats = new Set(); // chatKey -> notified once after this gateway startup
// A single maintenance restart can suppress the QQ notification. Do not
// propagate this flag to later restarts requested by the owner.
let ownerStartupNotified = process.env.HEPCAT_SILENT_START === "1";
delete process.env.HEPCAT_SILENT_START;
// The gateway's built-in deferred restart inherits the old process environment.
// Consume an expiring, one-use flag from this installation's private data only.
try {
  const once = path.join(getDataDir(), ".maintenance-silent-once");
  if (fs.existsSync(once) && fs.lstatSync(once).isFile()) {
    const until = Number(fs.readFileSync(once, "utf8"));
    fs.unlinkSync(once);
    if (Date.now() < until && until <= Date.now()+600000) ownerStartupNotified = true;
  }
} catch { /* an unreadable marker must not disable normal notifications */ }
let ownerStartupNotifyInFlight = false;
const activeGroupDispatches = new Map(); // groupId -> preparing, running and queued turn count
let pauseGeneration = 0;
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
  (_k, v) => v === "chat" || v === "work",
); // senderId -> "chat" | "work"

function getOwnerPrivateMode(senderId) {
  return ownerPrivateMode.get(String(senderId)) || "chat";
}

function getOwnerPrivateChatKey(senderId, isOwner) {
  const sid = String(senderId);
  if (isOwner) {
    const mode = getOwnerPrivateMode(sid);
    if (mode === "work") return `private:${sid}:work`;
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
  buildProactiveContext,
  extractForwardLines,
  resolveExtraContext,
  recordReplyAnchor,
  truncateText,
  isNoiseOnlyMessage,
  buildBridgePrompt,
} = createContextPromptBuilder({
  getSelfId: () => selfId,
  isAcpBackend,
  resolveContextBudgets,
  isValidNameMention: (...args) => chimeEngine.isValidNameMention(...args),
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
  listUserProfiles,
  isNoiseOnlyMessage,
  embedTextFn: null,
});
const affinityEvidence = createAffinityEvidence({getSelfId: () => selfId, chimeEngine, isMessageRecalled});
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
  drawImageStore.clear(chatKey);
  const cancelIds = new Set([runningInfo.convId, getChatSession(chatKey)?.conversationId].filter(Boolean));
  for (const cid of cancelIds) {
    ownerAcpClient?.cancelTurn?.(cid);
    chatAcpClient?.cancelTurn?.(cid);
  }
  if (runningInfo.bgCancel) {
    try { runningInfo.bgCancel(); } catch {}
  } else if (runningInfo.bgConvId) {
    runningInfo.bgClient?.cancelTurn?.(runningInfo.bgConvId);
    bgAcpClient?.cancelTurn?.(runningInfo.bgConvId);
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
    for (const ck of candidateKeys) {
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
      drawImageStore.onRecall(ck, msgId);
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
    drawImageStore.onRecall(rKey, msgId);
  }
}

function abortChatInFlight(chatKey, keepRotation = null) {
  chatAbortGen.set(chatKey, getChatGen(chatKey) + 1);
  const runningInfo = activeChatRuns.get(chatKey);
  if (runningInfo && (!keepRotation || runningInfo.rotation !== keepRotation)) runningInfo.aborted = true;
  recentCompletedPrivateTasks.delete(chatKey);
  drawImageStore.clear(chatKey);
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
          requestGatewayRestart(reqInfo.reason || "after_turn", 500, reqInfo.notice ? () => reqInfo.notice : null);
        }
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
  const map = shanghaiParts(new Date());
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

function chatPersonaStamp(cfg, persona, revision, work, style) {
  // Invalidate an older work session once. Its history may contain social
  // memory. Subsequent edits in normal chats must not interrupt coding.
  const stamp = crypto.createHash("sha256").update(JSON.stringify([
    cfg.botQQ || selfId, work ? "work-only-v1" : revision, work ? "work" : "chat", work ? "" : style,
  ])).digest("hex").slice(0, 16);
  return computePersonaStamp(persona) + ":" + stamp;
}

// One unref'ed alarm for each committed ordinary session. No timer may
// start a worker or load an archived conversation.
const idleAlarms = new Map();

function isGroupWake(group, m, cfg) {
  return m.mentionedSelf || m.repliedToBot || (m.replyToId && chimeEngine.isReplyToBot(group, m.replyToId))
    || (!cfg.requireMentionInGroup && !isNoiseOnlyMessage(m.text))
    || chimeEngine.isValidNameMention(group, [m], cfg);
}

function hasPendingWake(chatKey, dueAt, cfg) {
  const timely = m => m.receivedAt < dueAt && !isMessageRecalled(m.messageId);
  if (chatKey.startsWith("private:")) {
    return preparingPrivate.has(chatKey) || privateBuffers.get(chatKey)?.some(timely);
  }
  const group = chatKey.slice(6);
  return activeGroupDispatches.has(group)
    || groupBuffers.get(group)?.some(m => timely(m) && isGroupWake(group, m, cfg));
}

function retireOrdinarySession(chatKey, existing, bot, live) {
  // Compare all persisted turn fields before closing anything. This also
  // leaves short-term replay, the reset boundary and the distill cursor intact.
  if (!retireChatSession(chatKey, existing, bot)) return false;
  const alarm = idleAlarms.get(chatKey);
  if (alarm?.id === existing.conversationId) {
    clearTimeout(alarm.timer);
    idleAlarms.delete(chatKey);
  }
  forgetSeenSets(existing.conversationId);
  if (live && live.id === existing.conversationId && liveChatSessions.get(chatKey) === live) {
    liveChatSessions.delete(chatKey);
    if (live.proc && live.client?.proc === live.proc && !live.proc.killed && live.proc.exitCode === null) {
      live.client.closeSession(live.id).catch(() => {});
    }
  }
  return true;
}

function armIdleMemory(chatKey, live, bot, existing = getChatSession(chatKey)) {
  const initCfg = loadConfig();
  if (!chatIdleReason(chatKey, initCfg)) return;
  const id = existing?.conversationId;
  if (!bot || !id || !existing.turnCount || !existing.lastActiveAt || (live && live.id !== id)) return;
  const prior = idleAlarms.get(chatKey);
  if (prior) clearTimeout(prior.timer);
  const initialDueAt = existing.lastActiveAt + resolveChatIdleMs(initCfg);
  const alarm = { id, lastActiveAt: existing.lastActiveAt, check: idleMemoryDue };
  idleAlarms.set(chatKey, alarm);
  const current = () => idleAlarms.get(chatKey) === alarm && (!live || liveChatSessions.get(chatKey) === live);
  const schedule = ms => {
    alarm.at = Date.now() + Math.max(0, ms);
    alarm.timer = setTimeout(idleMemoryDue, Math.max(0, ms));
    alarm.timer.unref?.();
    if (live) live.timer = alarm.timer;
  };

  async function idleMemoryDue() {
    if (!alarm.timer || idleAlarms.get(chatKey) !== alarm) return;
    clearTimeout(alarm.timer);
    alarm.timer = null;
    try {
      if (!current() || pendingRestartAfterTurn || restartInProgress) return;
      const cfg = loadConfig();
      const dueAt = existing.lastActiveAt + resolveChatIdleMs(cfg);
      const remaining = dueAt - Date.now();
      if (remaining > 0) return schedule(remaining);
      if (String(cfg.botQQ || "") !== bot) return;
      const reason = chatIdleReason(chatKey, cfg);
      if (!reason) return;
      const busy = () => hasPendingWake(chatKey, dueAt, cfg) || live?.client?.activeTurns?.has(id);
      if (chatQueues.has(chatKey) || busy()) return schedule(1000);
      await enqueueChat(chatKey, async () => {
        if (!current() || pendingRestartAfterTurn || restartInProgress) return;
        const freshCfg = loadConfig();
        const freshDueAt = existing.lastActiveAt + resolveChatIdleMs(freshCfg);
        const freshRemaining = freshDueAt - Date.now();
        if (freshRemaining > 0) return schedule(freshRemaining);
        if (String(freshCfg.botQQ || "") !== bot) return;
        const freshReason = chatIdleReason(chatKey, freshCfg);
        if (!freshReason) return;
        if (hasPendingWake(chatKey, freshDueAt, freshCfg) || live?.client?.activeTurns?.has(id)) return schedule(1000);
        const session = getChatSession(chatKey);
        if (session?.conversationId !== id || session.lastActiveAt !== existing.lastActiveAt
            || session.turnCount !== existing.turnCount || session.personaId !== existing.personaId) return;
        try {
          // A missed alarm after a long suspend must not buy a cold model
          // request. The two-hour job retains any unprocessed evidence.
          if (Date.now() - freshDueAt < 60_000 && live?.evidenceIds.size && live.revision === getChatRevision(chatKey)
              && validateLive(chatKey, session, live, freshCfg)) {
            const run = activeChatRuns.get(chatKey);
            await rotate({
              chatKey, existing:session, cfg:freshCfg, client:live.client, model:live.model, reason:freshReason, log,
              evidenceIds:new Set(live.evidenceIds),
              isAborted: () => !current() || live.client.proc !== live.proc || chatAcpClient !== live.client,
              onRequest: () => { run.convId = id; },
            });
          }
        } finally {
          // Empty extraction, disabled memory, a dead worker and malformed
          // JSON all have the same expiry. Never resume a summarizer turn.
          if (current() && String(loadConfig().botQQ || "") === bot) {
            retireOrdinarySession(chatKey, session, bot, live);
          }
        }
      });
    } catch {
      log("Idle rotation deferred for " + chatKey);
    } finally {
      if (!alarm.timer && idleAlarms.get(chatKey) === alarm) idleAlarms.delete(chatKey);
    }
  }
  schedule(initialDueAt - Date.now());
}

function restoreIdleAlarms() {
  const cfg = loadConfig();
  const bot = String(cfg.botQQ || "");
  if (!bot) return;
  const idleMs = resolveChatIdleMs(cfg);
  // Never infer a live ACP context from ordinary group traffic in chat_log.
  const keys = getDb().prepare("SELECT chat_key FROM chat_sessions WHERE context_bot_id=? AND turn_count>0").all(bot);
  for (const {chat_key:key} of keys) {
    if (!chatIdleReason(key, cfg)) continue;
    const session = getChatSession(key);
    if (!session?.lastActiveAt) continue;
    if (Date.now() - session.lastActiveAt >= idleMs) retireOrdinarySession(key, session, bot, null);
    else armIdleMemory(key, null, bot, session);
  }
}

function forgetSeenSets(id) {
  convSeenLogIds.delete(id);
  convSeenMemIds.delete(id);
  forgetSeenMemory(id);
  convSeenProfiles.delete(id);
  convSeenExtras.delete(id);
}

// Revoke only the captured turn. A /reset owns the separate replay fence.
function releaseBoundSession(key, expected, bot) {
  if (!expected?.conversationId || !retireChatSession(key,expected,bot)) return false;
  const id = expected.conversationId;
  const live = liveChatSessions.get(key);
  if (live?.id === id) {
    clearTimeout(live.timer);
    liveChatSessions.delete(key);
  }
  const alarm = idleAlarms.get(key);
  if (alarm?.id === id) {
    clearTimeout(alarm.timer);
    idleAlarms.delete(key);
  }
  forgetSeenSets(id);
  drawImageStore.clear(key);
  const client = live?.id === id ? live.client : key.endsWith(":work") ? ownerAcpClient : chatAcpClient;
  client?.closeSession?.(id)?.catch(() => {});
  return true;
}

// The normal access revision still protects each request. Also free revoked
// sessions during the existing watchdog tick even if no new message arrives.
function reapRevokedSessions(cfg) {
  if (!liveChatSessions.size && !activeChatRuns.size && !drawImageStore.size) return;
  getDb(); // Refresh the connection-local permission snapshot once per sweep.
  const denied = memoryExcludedIds();
  drawImageStore.reap({ ownerQQ: cfg?.ownerQQ || "" });
  // A pending first turn has no committed live entry. A continuation may
  // also have looked up a different person for the first time this turn.
  for (const [key,run] of activeChatRuns) {
    const refs=run.promptSources;
    if (!refs || !run.convId || run.aborted) continue;
    if (memoryScopeAllowed(key) && ![...refs.ids].some(uid=>denied.has(uid))
        && [...refs.scopes].every(memoryScopeAllowed)) continue;
    run.aborted=true;
    run.revokedId=run.convId;
    run.client?.cancelTurn?.(run.convId);
  }
  for (const [key,live] of liveChatSessions) {
    if (!live.binding || !/^(?:private|group):\d+$/.test(key)) continue;
    const privateDenied = key.startsWith("private:") && key.slice(8) !== String(cfg.ownerQQ)
      && !cfg.allowPrivateNonOwner;
    const run = activeChatRuns.get(key);
    if (live.bot === String(cfg.botQQ || "") && memoryScopeAllowed(key) && !privateDenied
        && run?.revokedId!==live.id && [...(live.sourceScopes || [])].every(memoryScopeAllowed)
        && ![...denied].some(uid => live.speakers?.has(uid) || convSeenProfiles.get(live.id)?.has(uid))) continue;
    if (releaseBoundSession(key,live.binding,live.bot)) {
      if (run?.convId === live.id && !run.aborted) {
        run.aborted = true;
        (run.client || live.client)?.cancelTurn?.(live.id);
      }
    }
  }
}

function groupReplySources(key, bot, items, addressed) {
  const sources = new Set([addressed]);
  for (const item of items || []) {
    sources.add(item.senderId);
    if (!item.replyToId) continue;
    const rows = quoteAuthorRows(getDb(),key,bot,String(item.replyToId));
    if (rows.length === 1 && rows[0].memory_visible && !rows[0].is_bot) sources.add(rows[0].sender_id);
  }
  return [...sources].map(String).filter(uid => /^[1-9]\d{4,14}$/.test(uid) && uid !== String(bot));
}

async function cleanupOldConversation(oldConvId, { targetClient = null, skipCloseSession = false } = {}) {
  if (!oldConvId) return;
  const id = String(oldConvId).trim();
  if (!id) return;
  forgetSeenSets(id);
  // P1-3: Only await closeSession on the owning client (never spam all 3 ACP workers unawaited,
  // and skip completely when background-usage.mjs already closed the session inside the worker gate!).
  if (!skipCloseSession) {
    if (targetClient) {
      await targetClient.closeSession?.(id).catch(() => {});
    } else {
      const candidates = [ownerAcpClient, chatAcpClient, bgAcpClient].filter(Boolean);
      const owners = candidates.filter((c) => c.sessionOptions?.has?.(id) || c.activeTurns?.has?.(id) || c.sessionModels?.has?.(id));
      for (const c of owners) {
        await c.closeSession?.(id).catch(() => {});
      }
    }
  }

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

  // 2. Remove local brain/<id>, conversations/<id>.db*/.pb, and annotations/<id>.pbtxt across both desktop & CLI data dirs
  const appDataRoots = [...new Set([
    (process.env.ANTIGRAVITY_APP_DATA_DIR || "").trim(),
    path.join(os.homedir(), ".gemini", "antigravity-cli"),
    path.join(os.homedir(), ".gemini", "antigravity"),
  ].filter(Boolean))];
  for (const rootDir of appDataRoots) {
    try {
      const brainDir = path.join(rootDir, "brain", id);
      if (fs.existsSync(brainDir)) {
        fs.rmSync(brainDir, { recursive: true, force: true });
      }
    } catch {}
    for (const relFile of [
      path.join("conversations", `${id}.db`),
      path.join("conversations", `${id}.db-wal`),
      path.join("conversations", `${id}.db-shm`),
      path.join("conversations", `${id}.pb`),
      path.join("annotations", `${id}.pbtxt`),
    ]) {
      try {
        const fp = path.join(rootDir, relFile);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {}
    }
  }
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

function isInternalAgentErrorReply(text, work = false) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (work && /^(?:\[工作\]\s*)?(?:⚠️?\s*)?(?:failed to construct executor\b|failed to resolve components:\s*unknown component\b|unknown component:\s*tool .+?not found in registry)/i.test(s)) return true;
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
  if (chatKey.endsWith(":work") && (cfg.dryRun || cfg.paused || chatKey !== `private:${ownerQQ}:work`)) return false;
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

async function dispatchToAntigravity(chatKey, buildPromptFn, relayTarget = null, { isRestricted = false, isOwner = false, source = "chat", imagePaths = [], imageMeta = [], hasInboundImages = false, videoPaths = [], audioPaths = [], routeHint = null, taskFingerprint = "", ephemeral = false, modelOverride = "", useOwnerCodingAgent = null } = {}) {
  const myGen = getChatGen(chatKey);
  const admittedAt = pauseGeneration;
  return enqueueChat(chatKey, async () => {
    if (admittedAt !== pauseGeneration) return { replied:false, aborted:true };
    if (relayTarget?.memoryCurrent && !relayTarget.memoryCurrent(relayTarget.batchItems || [])) return {replied:false,aborted:true};
    const currentRunInfo = activeChatRuns.get(chatKey);
    const cfg = loadConfig();
    if (cfg.paused) return { replied:false, aborted:true };
    const isOwnerPrivate = Boolean(isOwner && !isRestricted && String(chatKey || "").startsWith("private:"));
    const ownerQQ = String(cfg.ownerQQ || "").trim();
    const isOwnerWorkMode = Boolean(isOwnerPrivate && ownerQQ && chatKey === `private:${ownerQQ}:work`);
    if (chatKey.endsWith(":work") && !isOwnerWorkMode) return { replied: false, aborted: true };
    let initialRevision = isOwnerWorkMode ? "" : getChatRevision(chatKey);
    const isTurnAborted = () => getChatGen(chatKey) !== myGen || Boolean(currentRunInfo?.aborted)
      || (typeof admittedAt === "number" && typeof pauseGeneration === "number" && admittedAt !== pauseGeneration)
      || (relayTarget?.targetType === "group" && typeof isGroupMuted === "function" && isGroupMuted(relayTarget.targetId))
      || (!isOwnerWorkMode && getChatRevision(chatKey) !== initialRevision);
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
    // Only bind the heavy hepcat-owner agent to :work mode or explicit coding/shell/phone tasks.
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
    if (currentRunInfo) currentRunInfo.ownerWorker = needHeavyOwnerAgent;
    const isProactive = source === "proactive";
    const scopeRestricted = !isOwnerPrivate;
    const turnTimeoutMs = needHeavyOwnerAgent ? OWNER_TURN_TIMEOUT_MS : DEFAULT_TURN_TIMEOUT_MS;
    const resolvedRoute = modelOverride
      ? { model: modelOverride, routed: null }
      : await resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, routeHint);
    const { model } = resolvedRoute;
    if (isTurnAborted()) return { replied: false, aborted: true };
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
      // Once a deliberate higher-tier retry starts, its result supersedes
      // the prior completion even if this attempt fails.
      if (isOwnerWorkMode && recentCompletedPrivateTasks.get(chatKey)?.fingerprint === taskFingerprint) {
        recentCompletedPrivateTasks.delete(chatKey);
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
    const mutedParticipant = (relayTarget?.batchItems || []).some(item => isNoMemoryUser(item.senderId))
      || (chatKey.startsWith("private:") && isNoMemoryUser(chatKey.split(":")[1]));
    const style = !isOwnerWorkMode && cfg.mimicStyleEnabled !== false && cfg.mimicUserQQ
      ? readMimicStyleDelta(cfg) : "";
    // Never hydrate persisted seen sets into a fresh chat. Keep work sessions
    // resumable, and invalidate both modes on edits, opt-outs or account swaps.
    const stamp = () => chatPersonaStamp(cfg, persona, initialRevision, isOwnerWorkMode, style);
    let personaStamp = stamp();
    const useAcp = isAcpBackend(cfg);
    const isEphemeralTurn = Boolean((ephemeral || ephemeralCodingEscalation || mutedParticipant) && useAcp);
    if (ephemeralCodingEscalation && useAcp) {
      log(`Casual private chat ${chatKey} escalated to isolated hepcat-owner worker for coding/tool task`);
    }
    const existing = isEphemeralTurn ? null : getChatSession(chatKey);

    const existingPid = String(existing?.personaId || "");
    const liveSession = liveChatSessions.get(chatKey);
    const priorProcess = Boolean(existing?.conversationId && liveSession?.id !== existing.conversationId);
    const personaChanged = Boolean(existing?.conversationId && existingPid !== personaStamp);
    const now = Date.now();
    const wakeAt = isOwnerWorkMode ? now : Math.min(now, Number(relayTarget?.wakeAt) || now);
    const idleMs = existing?.lastActiveAt ? Math.max(0, wakeAt - existing.lastActiveAt) : 0;
    const lastCtxTokens = existing?.conversationId ? getTrackedChatContextTokens(chatKey) : 0;
    const { shouldRotate, reason: rotateReason } = isEphemeralTurn
      ? { shouldRotate: true, reason: "ephemeral_isolated" }
      : priorProcess && !isOwnerWorkMode
        ? {shouldRotate:true, reason:"restore_from_ledger"}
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
    let retired = false;
    if (!isEphemeralTurn && shouldRotate && existing?.conversationId) {
      const chatIdleMs = isOwnerWorkMode ? 0 : resolveChatIdleMs(cfg);
      const expired = !isOwnerWorkMode && idleMs >= chatIdleMs && chatIdleReason(chatKey, cfg);
      log(`Rotating session for ${chatKey} (reason=${rotateReason}, turns=${existing.turnCount || 0}, ctx=${Math.round(lastCtxTokens / 1000)}k, idle=${Math.round(idleMs / 60000)}m)`);
      // Finish the old session before building the next prompt. This never
      // dispatches a visible reply and never touches the main turn counter.
      let requested = false;
      if (useAcp && !needHeavyOwnerAgent && liveSession?.id === existing.conversationId
          && liveSession.revision === initialRevision
          && liveSession.bot === String(cfg.botQQ || "") && liveSession.client === chatAcpClient
          && liveSession.proc === chatAcpClient?.proc && liveSession.evidenceIds.size
          && (!expired || (now - existing.lastActiveAt < chatIdleMs + 60_000
            && validateLive(chatKey, existing, liveSession, cfg)))) {
        try {
          await rotate({
            chatKey, existing, cfg, reason: rotateReason, model:liveSession.model || model, client: liveSession.client,
            onRequest: () => { requested = true; },
            evidenceIds: new Set(liveSession.evidenceIds),
            openai: false, batchItems: relayTarget?.batchItems || [], log,
            isAborted: () => getChatRevision(chatKey) !== initialRevision || chatAcpClient !== liveSession.client
              || chatAcpClient?.proc !== liveSession.proc,
            onCommitted: () => {
              // An accepted correction may itself invalidate the prior revision.
              initialRevision = getChatRevision(chatKey);
              personaStamp = stamp();
            },
          });
        } catch { log("Rotation memory unavailable for " + chatKey); }
      }
      if ((expired || requested) && String(loadConfig().botQQ || "") === String(cfg.botQQ || "")) {
        retired = retireOrdinarySession(chatKey, existing, String(cfg.botQQ || ""), liveSession);
      }
      if (isTurnAborted() || String(loadConfig().botQQ || "") !== String(cfg.botQQ || "")) return { replied:false, aborted:true };
    }

    let convId = null;
    let sentPromptText = "";
    let pendingSeenLogIds = [];
    let pendingEvidenceLogIds = [];
    let pendingSeenMemIds = [];
    let pendingSeenProfiles = [];
    let pendingSeenExtras = [];
    let promptSources = {ids:[],scopes:[]};
    const bindPromptSources = (id,client,built) => {
      promptSources = {ids:built?.sourceIds || [],scopes:built?.sourceScopes || []};
      if (!currentRunInfo) return;
      currentRunInfo.convId = id;
      currentRunInfo.client = client;
      if (!chatKey.endsWith(":work")) currentRunInfo.promptSources = promptSources;
    };
    let pendingSessionUpdate = null;
    // A zero-turn row is only a /stop handle. Keep the exact version we
    // wrote, not a later snapshot that might already belong to another turn.
    let provisional = null;
    const writeBoundTurn = (write, allowRetired = false) => {
      if (chatKey.endsWith(":work")) { write(); return true; }
      // Keep the comparison and write under one SQLite writer lock. A
      // replacement may retain the same conversation ID but differ in age,
      // turn count or persona revision.
      return inSavepoint(getDb(), () => {
        const expected = provisional || existing;
        const current = getChatSession(chatKey);
        if (String(loadConfig().botQQ || "") !== String(cfg.botQQ || "")) return false;
        if (!current ? expected && !allowRetired :
            current.conversationId !== expected?.conversationId || current.lastActiveAt !== expected?.lastActiveAt ||
            current.turnCount !== expected?.turnCount || current.personaId !== expected?.personaId) return false;
        write();
        return true;
      });
    };
    const bindFirstTurn = () => {
      const lastActiveAt = Date.now();
      if (!writeBoundTurn(() => upsertChatSession(chatKey, convId, personaStamp, 0, lastActiveAt),shouldRotate)) return false;
      provisional = {conversationId:convId, personaId:personaStamp, turnCount:0, lastActiveAt};
      pendingSessionUpdate = {turnCount:1, preservedActiveAt:null};
      return true;
    };
    let directReply = null;
    let thinkingTimer = null;
    const changesAtBuild = isOwnerWorkMode || isEphemeralTurn ? [] : getMemoryChanges(chatKey);
    let sessionCommitted = false;
    let deliveredTask = null;
    const commitSeenAndSession = () => {
      if (!convId || isEphemeralTurn || sessionCommitted || isTurnAborted()) return;
      // Persist lastActiveAt before arming the timer. Even a few milliseconds
      // of skew could otherwise make an on-time callback look premature.
      if (pendingSessionUpdate) {
        if (!writeBoundTurn(() => upsertChatSession(
          chatKey,
          convId,
          personaStamp,
          pendingSessionUpdate.turnCount,
          pendingSessionUpdate.preservedActiveAt,
        ))) return;
        pendingSessionUpdate = null;
      }
      sessionCommitted=true;
      if (isOwnerWorkMode) return;
      const live = rememberLiveTurn(liveChatSessions, chatKey, convId, {
        cfg, client:chatAcpClient, model:directReply?.effectiveModel || (directReply?.modelSwitchFailed ? "unknown" : model), revision:initialRevision,
        batchItems:relayTarget?.batchItems, evidenceLogIds:pendingEvidenceLogIds,
        eligible:useAcp && !needHeavyOwnerAgent && !isProactive,
      }) || liveChatSessions.get(chatKey);
      if (live?.id === convId) {
        live.binding = getChatSession(chatKey);
        live.speakers = liveSession?.id === convId ? liveSession.speakers || new Set() : new Set();
        live.sourceScopes = liveSession?.id === convId ? liveSession.sourceScopes || new Set() : new Set();
        for (const m of relayTarget?.batchItems || []) live.speakers.add(String(m.senderId));
        // Access provenance is separate from the ACP deduplication state.
        // Stateless Responses still needs new cards on later requests.
        for (const uid of promptSources.ids) live.speakers.add(uid);
        for (const scope of promptSources.scopes) live.sourceScopes.add(scope);
        armIdleMemory(chatKey,live,live.bot,live.binding);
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
      if (shouldRotate) refreshSeenMemory(convId,0,changesAtBuild);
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

    const turnBotId = String(cfg?.botQQ || getActiveBotId() || "").trim();
    const turnInboundImages = typeof rememberTurnChatImages === "function"
      ? rememberTurnChatImages(chatKey, imagePaths, imageMeta, relayTarget, isOwnerWorkMode, hasInboundImages)
      : { entries: [], hadExplicitImages: false };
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
      const runInfoRef = typeof currentRunInfo !== "undefined" ? currentRunInfo : null;
      const bypassRes = await summarizeMediaInEphemeralSession({
        acp: getAcpClient({ isBackground: true }),
        cleanupOldConversation,
        cwd: getCatWorkspaceDir(),
        model: bypassModel,
        videoPaths: effectiveVideoPaths,
        audioPaths: effectiveAudioPaths,
        imagePaths: effectiveImagePaths,
        userHint: routeHint?.userText || "",
        isAborted: isTurnAborted,
        onSession: (sid, bgClient) => {
          if (!runInfoRef) return;
          if (sid) {
            runInfoRef.bgConvId = sid;
            runInfoRef.bgClient = bgClient;
            runInfoRef.bgCancel = () => { bgClient?.cancelTurn?.(sid); };
          } else {
            delete runInfoRef.bgConvId;
            delete runInfoRef.bgClient;
            delete runInfoRef.bgCancel;
          }
        },
        recordTokenUsage,
        botId: String(cfg?.botQQ || "").trim(),
        chatKey,
        log,
      });
      if (bypassRes?.ok && bypassRes.summary) {
        mediaBypassBlock = formatMediaBypassBlock(bypassRes.summary, bypassRes.mediaPaths, {
          allowReadFile: Boolean(needHeavyOwnerAgent),
          needHeavyOwnerAgent: Boolean(needHeavyOwnerAgent),
        });
      }
      if (mediaBypassBlock) {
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

    const memoryToolsEligible = Boolean(
      useAcp && !isOwnerWorkMode && !isEphemeralTurn
      && typeof memoryToolBridge !== "undefined"
      && typeof memoryScopeAllowed === "function"
      && cfg.memoryOnDemandTools !== false
      && process.env.HEPCAT_ACP_DISABLE_MCP !== "1"
      && memoryScopeAllowed(chatKey),
    );
    let memoryBridgeUrl = "";
    let memoryBridgeToken = "";
    let memoryTurnHandle = null;
    if (memoryToolsEligible) {
      try {
        const started = await memoryToolBridge.ensureStarted();
        memoryBridgeUrl = started.url;
        memoryBridgeToken = memoryToolBridge.getOrCreateSessionToken(chatKey);
      } catch (err) {
        log("[memory-tool-bridge] failed to start, falling back to legacy prompt recall:", err?.message || String(err));
      }
    }
    const memoryToolsAttached = Boolean(memoryBridgeUrl && memoryBridgeToken);

    const sessionOptions = () => ({
      cwd: getCatWorkspaceDir(),
      mcpServers: buildAcpMcpServers({
        chatKey,
        isOwnerPrivate: needHeavyOwnerAgent,
        isOwnerWorkMode,
        memoryBridgeUrl,
        memoryBridgeToken,
      }),
      model,
    });
    let pendingV5TraceLogs = [];
    let v5TracesCommitted = false;
    let activeTurnInitialRecallRev = "";
    let activeTurnRequesterIds = [];
    const currentRecallRevision = () => (typeof getRecallRevision === "function" ? getRecallRevision(chatKey) : "");
    const activateMemoryTurn = () => {
      memoryTurnHandle?.end?.();
      pendingV5TraceLogs = [];
      activeTurnInitialRecallRev = currentRecallRevision();
      const batch = Array.isArray(relayTarget?.batchItems) ? relayTarget.batchItems : [];
      const reqSenders = [...new Set([
        ...batch.map(it => String(it?.senderId || "").trim()),
        ...(relayTarget?.targetType === "private" && relayTarget?.targetId ? [String(relayTarget.targetId).trim()] : []),
      ].filter(Boolean))];
      activeTurnRequesterIds = reqSenders;
      if (!memoryToolsAttached) {
        memoryTurnHandle = null;
        return;
      }
      const requesterId = reqSenders.length === 1 ? reqSenders[0] : String(batch.at(-1)?.senderId || reqSenders[0] || "");
      memoryTurnHandle = memoryToolBridge.beginTurn({
        chatKey,
        botId: typeof getActiveBotId === "function" ? getActiveBotId() : "",
        requesterId,
        requesterIds: reqSenders,
        isOwner: Boolean(isOwner && !isRestricted),
        ownerQQ: cfg.ownerQQ,
        isAborted: isTurnAborted,
        onToolCallLog: (traceEntry) => {
          pendingV5TraceLogs.push(traceEntry);
        },
        onToolDisclosure: ({ userIds = [], scopes = [] } = {}) => {
          const idSet = new Set(promptSources.ids || []);
          const scopeSet = new Set(promptSources.scopes || []);
          for (const uid of userIds || []) {
            const s = String(uid || "").trim();
            if (s) idSet.add(s);
          }
          for (const sc of scopes || []) {
            const s = String(sc || "").trim();
            if (s) scopeSet.add(s);
          }
          promptSources.ids = [...idSet];
          promptSources.scopes = [...scopeSet];
          if (currentRunInfo && !chatKey.endsWith(":work")) {
            currentRunInfo.promptSources = promptSources;
          }
          const live = liveChatSessions.get(chatKey);
          if (live && (!convId || live.id === convId)) {
            live.speakers ??= new Set();
            live.sourceScopes ??= new Set();
            for (const uid of idSet) live.speakers.add(uid);
            for (const sc of scopeSet) live.sourceScopes.add(sc);
          }
        },
      });
    };
    // Unified single-turn ACP recovery guard (Codex Round 8 A1):
    // - At most 2 prompt attempts and at most 1 recovery flow (hot reload OR cold rebuild, never stacked).
    // - Any side-effecting agent (owner work or heavy owner agent) with indeterminate submission, OR
    //   any turn that already observed tool activity or partial output, NEVER auto-replays.
    // - Recovery state lives in the outer turn context so loadSession failures cannot mask uncertainty.
    const MAX_PROMPT_ATTEMPTS = 2;
    const isSideEffectCapableTurn = Boolean(isOwnerWorkMode || needHeavyOwnerAgent);
    let promptAttempts = 0;
    let recoveryUsed = false;
    let workOutcomeUncertain = false;
    let outcomeUncertain = false;
    const isNonReplayableError = (err) => {
      if (!err) return true;
      // Positive tool/partial-output signals ALWAYS stop replay, even if another field claims requestSent=false.
      if (err.hadToolCalls === true || err.hasPartialOutput === true) return true;
      // Provably never submitted (with no conflicting positive signals above): allow 1 recovery attempt.
      if (err.requestSent === false) return false;
      // Side-effecting turns (owner work or heavy owner agent) NEVER replay after possible submission.
      if (isSideEffectCapableTurn) return true;
      // Ordinary read-only chat turn after possible submission: MUST explicitly prove BOTH
      // hadToolCalls === false AND hasPartialOutput === false (unknown/missing/contradictory metadata stops!).
      if (err.hadToolCalls === false && err.hasPartialOutput === false) return false;
      return true;
    };
    const promptWithRecovery = async (client, sessionId, promptText) => {
      const submit = async () => {
        if (promptAttempts >= MAX_PROMPT_ATTEMPTS) {
          throw Object.assign(new Error("ACP prompt attempt budget exhausted"), { requestSent: false });
        }
        promptAttempts += 1;
        try {
          return await client.prompt(sessionId, promptText, {
            timeoutMs: turnTimeoutMs,
            isAborted: isTurnAborted,
            model,
            images: effectiveImagePaths,
            videos: effectiveVideoPaths,
            audios: effectiveAudioPaths,
          });
        } catch (err) {
          if (isOwnerWorkMode && err?.requestSent !== false) workOutcomeUncertain = true;
          if (isNonReplayableError(err)) outcomeUncertain = true;
          throw err;
        }
      };
      try {
        return await submit();
      } catch (err) {
        if (workOutcomeUncertain || outcomeUncertain) throw err;
        if (isTurnAborted() || client.closed) return { aborted: true };
        if (recoveryUsed || promptAttempts >= MAX_PROMPT_ATTEMPTS) throw err;
        // Explicit missing-session signal or evicted/replaced non-work worker session delegates cleanly
        // to the outer single cold-rebuild path instead of stacking hot reload + cold rebuild.
        const sessionKnownOnWorker = typeof client?.sessionOptions?.has !== "function" || client.sessionOptions.has(sessionId);
        const preferColdRebuild = err?.sessionMissing === true
          || err?.acpCode === -32002
          || (!isOwnerWorkMode && !sessionKnownOnWorker);
        if (preferColdRebuild) throw err;
        recoveryUsed = true;
        log(`Reloading ACP session ${sessionId} before retry:`, err?.message || String(err));
        try {
          await client.loadSession({ sessionId, ...sessionOptions() });
        } catch (loadErr) {
          // Do not mask first submission uncertainty or fall through to cold rebuild after hot reload consumed recovery.
          throw loadErr;
        }
        if (isTurnAborted() || client.closed) return { aborted: true };
        return submit();
      }
    };
    try {
    let pendingTouchMeta = null;
    let pendingReplyAnchor = null;
    let pendingLayer2CueMeta = null;
    let layer2CueCommitted = false;
    const layer2TurnId = crypto.randomBytes(8).toString("hex");
    const releaseLayer2ForTurn = () => {
      if (pendingLayer2CueMeta?.eventKey && typeof releaseLayer2EventReservation === "function") {
        releaseLayer2EventReservation({
          botId: pendingLayer2CueMeta.botId,
          scope: pendingLayer2CueMeta.scope,
          userId: pendingLayer2CueMeta.speakerId,
          eventKey: pendingLayer2CueMeta.eventKey,
          turnId: layer2TurnId,
        });
      }
      pendingLayer2CueMeta = null;
    };
    const reserveLayer2ForTurn = (meta) => {
      releaseLayer2ForTurn();
      pendingLayer2CueMeta = meta || null;
      if (meta?.mode === "inject" && meta.injected && meta.eventKey && typeof reserveLayer2Event === "function") {
        reserveLayer2Event({
          botId: meta.botId,
          scope: meta.scope,
          userId: meta.speakerId,
          eventKey: meta.eventKey,
          turnId: layer2TurnId,
        });
      }
    };
    let evidenceRecorded = false;
    const commitV5MemoryTraces = ({ delivered = true } = {}) => {
      if (v5TracesCommitted) return;
      if (!pendingV5TraceLogs.length) {
        v5TracesCommitted = true;
        return;
      }
      if (
        isTurnAborted() ||
        reply?.aborted ||
        reply?.timedOut ||
        reply?.truncated ||
        reply?.modelSwitchFailed ||
        isInternalErrorCandidate ||
        isOwnerWorkMode ||
        chatKey.endsWith(":work")
      ) {
        return;
      }
      try {
        if (typeof getDb === "function") getDb();
        if (typeof memoryScopeAllowed === "function" && !memoryScopeAllowed(chatKey)) return;
        if (currentRecallRevision() !== activeTurnInitialRecallRev) return;
        for (const rid of activeTurnRequesterIds) {
          if (!rid) continue;
          if ((typeof isNoMemoryUser === "function" && isNoMemoryUser(rid))
              || (typeof isBlockedUser === "function" && isBlockedUser(rid))) {
            return;
          }
        }
        v5TracesCommitted = true;
        if (typeof recordMemoryTrace !== "function") return;
        const writeBot = turnBotId || (typeof getActiveBotId === "function" ? getActiveBotId() : "");
        for (const entry of pendingV5TraceLogs) {
          const traceUids = Array.isArray(entry?.meta?.uids) ? entry.meta.uids : [];
          if (traceUids.some((u) => u && (
            (typeof isNoMemoryUser === "function" && isNoMemoryUser(u))
            || (typeof isBlockedUser === "function" && isBlockedUser(u))
          ))) continue;
          recordMemoryTrace({
            ...entry,
            botId: writeBot,
            meta: {
              ...(entry.meta || {}),
              delivered: Boolean(delivered),
            },
          });
        }
      } catch (error) {
        log("v5 memory trace commit unavailable: " + (error?.message || String(error)));
      }
    };
    const recordDeliveredEvidence = ({ textDelivered = true } = {}) => {
      if (isTurnAborted() || reply.truncated || reply.modelSwitchFailed || isInternalErrorCandidate) return;
      if (textDelivered) commitV5MemoryTraces({ delivered: true });
      if (evidenceRecorded) return;
      commitSeenAndSession();
      if (deliveredTask) recentCompletedPrivateTasks.set(chatKey,{...deliveredTask,finishedAt:Date.now()});
      if (!pendingTouchMeta || chatKey.endsWith(":work")) return;
      evidenceRecorded = true;
      try {
        if (pendingTouchMeta.ids?.length) touchMemories(pendingTouchMeta.ids, pendingTouchMeta);
        if (pendingTouchMeta.recallLog) recordRecallLog(pendingTouchMeta.recallLog);
      } catch (error) { log("Recall accounting unavailable: "+error.message); }
    };
    let groupMentions = null;
    if (!shouldRotate) {
      if (!isOwnerWorkMode) {
        const id = existing.conversationId;
        refreshSeenMemory(id,existing.turnCount,changesAtBuild,convSeenMemIds.get(id),convSeenProfiles.get(id),convSeenExtras.get(id));
      }
      const needPersona = existing.personaId !== personaStamp;
      const built = await buildPromptFn({
        includePersona: needPersona,
        persona,
        personaUpdated: personaChanged,
        convId: existing.conversationId,
        memoryToolsAttached,
        layer2TurnId,
      });
      groupMentions = built?.groupMentions || null;
      const basePromptText = typeof built === "string" ? built : built.text;
      const promptText = mediaBypassBlock ? `${basePromptText}\n${mediaBypassBlock}` : basePromptText;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      pendingEvidenceLogIds = typeof built === "string" ? [] : (built.evidenceLogIds || []);
      pendingSeenMemIds = typeof built === "string" ? [] : (built.seenMemIds || []);
      pendingSeenProfiles = typeof built === "string" ? [] : (built.seenProfiles || []);
      pendingSeenExtras = typeof built === "string" ? [] : (built.seenExtras || []);
      pendingTouchMeta = typeof built === "string" ? null : (built.touchMeta || null);
      pendingReplyAnchor = typeof built === "string" ? null : (built.pendingReplyAnchor || null);
      reserveLayer2ForTurn(typeof built === "string" ? null : (built.layer2CueMeta || null));
      sentPromptText = promptText;
      try {
        if (isTurnAborted()) return { replied: false, aborted: true };
        registerConversationScope(existing.conversationId, scopeRestricted);
        const acp = getAcpClient({ isOwnerPrivate: needHeavyOwnerAgent });
        bindPromptSources(existing.conversationId,acp,built);
        if (isOwnerWorkMode) {
          await prepareOwnerWorkSession(acp, { sessionId: existing.conversationId, ...sessionOptions() });
          if (isTurnAborted() || acp.closed) return { replied: false, aborted: true };
        } else if (memoryToolsAttached && acp.sessionOptions?.has(existing.conversationId)) {
          await prepareOwnerWorkSession(acp, { sessionId: existing.conversationId, ...sessionOptions() });
          if (isTurnAborted() || acp.closed) return { replied: false, aborted: true };
        }
        activateMemoryTurn();
        directReply = await promptWithRecovery(acp, existing.conversationId, promptText);
        const nextTurnCount = isProactive ? existing.turnCount : (existing.turnCount + 1);
        const preservedActiveAt = isProactive ? (existing.lastActiveAt || null) : null;
        convId = existing.conversationId;
        pendingSessionUpdate = { turnCount: nextTurnCount, preservedActiveAt };
        log(`Forwarded to ${convId} (${chatKey}, turn=${nextTurnCount}, backend=acp, model=${model}${personaChanged ? ", personaHotReload" : ""}${isProactive ? ", proactive-no-touch" : ""})`);
      } catch (err) {
        if (isTurnAborted()) return { replied: false, aborted: true };
        if (workOutcomeUncertain || outcomeUncertain || directReply || recoveryUsed || promptAttempts >= MAX_PROMPT_ATTEMPTS) throw err;
        recoveryUsed = true;
        directReply = null;
        log(`acp prompt failed for ${existing.conversationId}, rotating:`, err?.message || String(err));
      }
    }

    if (!convId) {
      if (isTurnAborted()) return { replied: false, aborted: true };
      releaseLayer2ForTurn();
      const built = await buildPromptFn({
        includePersona: true,
        persona,
        personaUpdated: false,
        convId: null,
        memoryToolsAttached,
        layer2TurnId,
      });
      groupMentions = built?.groupMentions || null;
      const basePromptText = typeof built === "string" ? built : built.text;
      const promptText = mediaBypassBlock ? `${basePromptText}\n${mediaBypassBlock}` : basePromptText;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      pendingEvidenceLogIds = typeof built === "string" ? [] : (built.evidenceLogIds || []);
      pendingSeenMemIds = typeof built === "string" ? [] : (built.seenMemIds || []);
      pendingSeenProfiles = typeof built === "string" ? [] : (built.seenProfiles || []);
      pendingSeenExtras = typeof built === "string" ? [] : (built.seenExtras || []);
      pendingTouchMeta = typeof built === "string" ? null : (built.touchMeta || null);
      pendingReplyAnchor = typeof built === "string" ? null : (built.pendingReplyAnchor || null);
      reserveLayer2ForTurn(typeof built === "string" ? null : (built.layer2CueMeta || null));
      sentPromptText = promptText;
      if (isTurnAborted()) return { replied: false, aborted: true };
      const acp = getAcpClient({ isOwnerPrivate: needHeavyOwnerAgent });
      convId = await acp.createSession(sessionOptions());
      if (convId) {
        if (isTurnAborted() || acp.closed) {
          await acp.closeSession(convId);
          return { replied: false, aborted: true };
        }
        if (!isEphemeralTurn && !bindFirstTurn()) {
          if (getChatSession(chatKey)?.conversationId !== convId) await acp.closeSession(convId);
          return {replied:false,aborted:true};
        }
        // The original cleanup also deletes on-disk ACP archives. A cold
        // reconstruction is not permission to erase a previous process's files.
        if (!isEphemeralTurn && existing?.conversationId && existing.conversationId !== convId) {
          if (isOwnerWorkMode) {
            if (acp.sessionOptions?.has(existing.conversationId)) acp.closeSession(existing.conversationId).catch(() => {});
          } else if (!priorProcess && !retired) cleanupOldConversation(existing.conversationId).catch(() => {});
        }
        registerConversationScope(convId, scopeRestricted);
        bindPromptSources(convId,acp,built);
        activateMemoryTurn();
        directReply = await promptWithRecovery(acp, convId, promptText);
        log(`Created conversation ${convId} for ${chatKey} (backend=acp, model=${model})`);
      }
    }

    if (!relayTarget) {
      commitSeenAndSession();
      return { replied: false };
    }

    const reply = directReply || { text: "", alreadySentViaTool: false, timedOut: false, aborted: isTurnAborted() };
    if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
    let pendingWorkCompletion = null;
    const cleanReplyCandidate = String(reply?.text || "").trim();
    const isInternalErrorCandidate = !reply?.alreadySentViaTool && isInternalAgentErrorReply(cleanReplyCandidate, isOwnerWorkMode);
    const isSafetyErrorCandidate = isInternalErrorCandidate && isSafetyFilterErrorText(cleanReplyCandidate);
    const isSilentReply = !reply?.alreadySentViaTool && (!cleanReplyCandidate || cleanReplyCandidate === "NO_REPLY"
      || (!isOwnerWorkMode && /^NO_REPLY\b/.test(cleanReplyCandidate)));
    if (!reply?.aborted && !reply?.timedOut && !isTurnAborted()) {
      if (isSafetyErrorCandidate && !isEphemeralTurn && convId) {
        const expected = provisional || existing;
        if (expected?.conversationId === convId && releaseBoundSession(chatKey, expected, cfg.botQQ)) {
          log(`Closed session ${convId} for ${chatKey} after content safety filter block`);
        }
        provisional = null;
      }
      if (isOwnerPrivate && taskFingerprint && !isInternalErrorCandidate && !reply.truncated && !reply.modelSwitchFailed && !isSilentReply) {
        const recordedModelForDedup = reply?.effectiveModel || model;
        const completed = {
          fingerprint: taskFingerprint,
          model: recordedModelForDedup,
          tier: extractTierFromModel(recordedModelForDedup) || tier,
          tierRank: getTierRank(recordedModelForDedup) || tierRank,
        };
        if (!isOwnerWorkMode) {
          deliveredTask = completed;
        } else if (!isSilentReply && !reply.alreadySentViaTool && (!reply.stopReason || reply.stopReason === "end_turn")) {
          pendingWorkCompletion = completed;
        }
      }
      if (isOwnerPrivate && !restartNotifiedChats.has(chatKey)) {
        restartNotifiedChats.add(chatKey);
      }
      const u = reply?.usage;
      const recordedModel = reply?.effectiveModel || (reply?.modelSwitchFailed ? "unknown" : model);
      const dur = Number(reply?.durationMs) || (Date.now() - turnStartedAt);
      if (u && u.totalTokens > 0) {
        const promptSum = (Number(u.inputTokens) || 0) + (Number(u.cachedReadTokens) || 0) + (Number(u.cachedWriteTokens) || 0);
        // ACP usage aggregates across internal tool-call steps; divide by tracked LLM steps to avoid false rotations.
        const rawLlmSteps = Math.max(1, Number(reply?.llmSteps) || 1);
        const toolCallCount = Math.max(0, Number(reply?.toolCallCount) || 0);
        const effectiveSteps = toolCallCount > 0 && rawLlmSteps < 2 ? 2 : rawLlmSteps;
        const perStepPrompt = effectiveSteps > 1 ? Math.round(promptSum / effectiveSteps) : promptSum;
        const prevCtx = getTrackedChatContextTokens(chatKey);
        const estCtx = perStepPrompt <= 300_000
          ? perStepPrompt
          : Math.max(Number(u.inputTokens) || 0, prevCtx);
        if (estCtx > 0 && !isEphemeralTurn && !isSafetyErrorCandidate) {
          writeBoundTurn(() => saveChatContextTokens(chatKey, convId, estCtx));
        }
        recordTokenUsage({
          chatKey,
          botId: turnBotId,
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
          botId: turnBotId,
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
    else if (reply?.usage?.totalTokens > 0) {
      recordTokenUsage({
        chatKey, botId: turnBotId, model: reply.effectiveModel || (reply.modelSwitchFailed ? "unknown" : model), backend: "acp", source, isSilent: true,
        inputTokens: reply.usage.inputTokens, cachedReadTokens: reply.usage.cachedReadTokens,
        cachedWriteTokens: reply.usage.cachedWriteTokens, outputTokens: reply.usage.outputTokens,
        thoughtTokens: reply.usage.thoughtTokens, totalTokens: reply.usage.totalTokens,
        estimated: false, durationMs: Number(reply.durationMs) || Date.now() - turnStartedAt,
      });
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
          text: isOwnerWorkMode
            ? "[工作] 请求超时，已请求取消。部分操作可能已执行，重试前请核对文件或命令结果。"
            : `这条任务超时中止啦（已发取消信号），你可以拆小一点再试或发 /reset 轻装重来喵~`,
          isOwner: true,
        }).catch(() => {});
      }
      return { replied: false };
    }
    if (reply.alreadySentViaTool) {
      recordDeliveredEvidence();
      log(`Skipped relay for ${chatKey} (model already called qq_send_message)`);
      return { replied: true };
    }
    // Revalidate each direct OneBot action, including reactions without a text bubble.
    const liveDeliveryConfig = () => {
      if (cfg.paused || cfg.dryRun) return null;
      if (typeof admittedAt === "number" && typeof pauseGeneration === "number" && admittedAt !== pauseGeneration) return null;
      if (relayTarget?.targetType === "group" && typeof isGroupMuted === "function" && isGroupMuted(relayTarget.targetId)) return null;
      const live = loadConfig();
      if (live.paused || live.dryRun || live.botQQ !== cfg.botQQ) return null;
      return checkTargetAllowed(live, relayTarget.targetType, relayTarget.targetId).ok ? live : null;
    };
    const rawCleanReply = isOwnerWorkMode ? cleanReplyCandidate
      : String(reply.text || "").trim().replace(/(?:^|\n)\s*NO_REPLY\s*(?:\n|$)/g, "\n").trim();
    if (!rawCleanReply || rawCleanReply === "NO_REPLY" || (!isOwnerWorkMode && /^NO_REPLY\b/.test(rawCleanReply))) {
      commitV5MemoryTraces({ delivered: false });
      log(`Silent turn (NO_REPLY) for ${chatKey} (source=${source})`);
      if (source === "chat" && relayTarget?.targetType === "group" && !cfg.dryRun && fs.existsSync(NO_REPLY_STICKER_PATH)) {
        const gid = String(relayTarget.targetId || "");
        const now = Date.now();
        const lastAt = groupNoReplyStickerAt.get(gid) || 0;
        if (gid && now - lastAt >= NO_REPLY_STICKER_COOLDOWN_MS) {
          const live = liveDeliveryConfig();
          if (!live) return { replied: false };
          groupNoReplyStickerAt.set(gid, now);
          const conn = resolveOneBotConnection(live);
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
    if (isInternalAgentErrorReply(rawCleanReply, isOwnerWorkMode)) {
      log(`Intercepted internal agent error reply for ${chatKey} (${convId}), forwarding to owner`);
      forwardAgentErrorToOwner(cfg, {
        chatKey,
        source,
        model: reply?.effectiveModel || (reply?.modelSwitchFailed ? "unknown" : model),
        errorText: rawCleanReply,
        batchItems: relayTarget?.batchItems || [],
        sentPromptText,
      }).catch(() => {});
      return { replied: false, errorIntercepted: true };
    }
    const drawMatch = isOwnerWorkMode ? null : rawCleanReply.match(/(?<!`)<draw:([^>]+)>(?!`)/i);
    const rawDrawSpec = drawMatch ? drawMatch[1].trim() : "";
    const parsedDraw = rawDrawSpec
      ? (typeof parseDrawSpec === "function"
        ? parseDrawSpec(rawDrawSpec)
        : (() => {
            const c = rawDrawSpec.replace(/^ref\|/i, "").replace(/[\s.…·\-_,，。!?！？]+/g, "");
            const ph = !c || c.length < 2 || /^(画面描述|描述|prompt|desc)$/i.test(c);
            return { useRef: /^ref\|/i.test(rawDrawSpec), useImg: false, prompt: ph ? "" : rawDrawSpec.replace(/^ref\|/i, "").trim(), isPlaceholder: ph };
          })())
      : null;
    const drawSpec = parsedDraw && !parsedDraw.isPlaceholder ? rawDrawSpec : "";
    let strippedReply = drawSpec ? rawCleanReply.replace(/(?<!`)<draw:[^>]+>(?!`)/gi, "").trim() : rawCleanReply;
    const thinkMatch = isOwnerWorkMode ? null : strippedReply.match(/(?<!`)<think:(low|medium|high|xhigh|auto|default)>(?!`)/i);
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
    let drawStarted = false;
    if (drawSpec) {
      const triggerUserId = relayTarget.atUserId
        || relayTarget.batchItems?.[relayTarget.batchItems.length - 1]?.senderId
        || (relayTarget.targetType === "private" ? relayTarget.targetId : "");
      const isOwnerUser = !isRestricted || (cfg?.ownerQQ && String(triggerUserId) === String(cfg.ownerQQ));
      const quota = checkAndConsumeDrawQuota(triggerUserId, isOwnerUser);
      if (quota.allowed) {
        if (cfg.dryRun) {
          drawStarted = true;
        } else if (liveDeliveryConfig()) {
          const chatImages = parsedDraw?.useImg && typeof resolveChatDrawRefImages === "function"
            ? resolveChatDrawRefImages(chatKey, turnInboundImages, cfg)
            : [];
          drawStarted = Boolean(
            triggerBackgroundDraw(drawSpec, relayTarget.targetType, relayTarget.targetId, {
              skipStartSticker: true,
              chatImages,
            }),
          );
        }
      } else {
        log(`Draw quota exceeded for user ${triggerUserId} (${quota.used}/${quota.limit})`);
        strippedReply = strippedReply
          ? `${strippedReply}|||（今天画图额度 ${quota.limit} 张已经用完啦，明天再来找本喵画吧~）`
          : `今天画图额度 ${quota.limit} 张已经用完啦，明天再来找本喵画吧~`;
      }
    }
    let reactionSent=false;
    const reactMatches = isOwnerWorkMode ? [] : [...strippedReply.matchAll(/(?<!`)<react:([^>]+)>(?!`)/gi)];
    if (reactMatches.length > 0) {
      strippedReply = strippedReply.replace(/(?<!`)<react:[^>]+>(?!`)/gi, "").trim();
      if (relayTarget.targetType === "group") {
        const fallbackMsgId = relayTarget.replyToMessageId
          || relayTarget.batchItems?.[relayTarget.batchItems.length - 1]?.messageId
          || "";
        const batchVisibleMsgIds = new Set();
        if (fallbackMsgId) batchVisibleMsgIds.add(String(fallbackMsgId));
        for (const it of relayTarget.batchItems || []) {
          if (it?.messageId) batchVisibleMsgIds.add(String(it.messageId));
          if (it?.replyToId) batchVisibleMsgIds.add(String(it.replyToId));
        }
        const isReactTargetAllowed = (mid) => {
          const idStr = String(mid || "").trim();
          if (!idStr) return false;
          if (typeof isMessageRecalled === "function" && isMessageRecalled(idStr)) return false;
          if (batchVisibleMsgIds.has(idStr)) return true;
          if (typeof getDb === "function" && chatKey) {
            try {
              const bot = String(cfg?.botQQ || selfId || "").trim();
              const row = bot
                ? getDb().prepare(
                    "SELECT 1 FROM memory_chat_log WHERE chat_key = ? AND bot_id = ? AND message_id = ? LIMIT 1",
                  ).get(chatKey, bot, idStr)
                : getDb().prepare(
                    "SELECT 1 FROM memory_chat_log WHERE chat_key = ? AND message_id = ? LIMIT 1",
                  ).get(chatKey, idStr);
              if (row) return true;
            } catch {}
          }
          return false;
        };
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
          if (targetMsgId && emojiId && isReactTargetAllowed(targetMsgId)) {
            const live = liveDeliveryConfig();
            if (!live) break;
            await setMsgEmojiLike(resolveOneBotConnection(live), { messageId: targetMsgId, emojiId, set: true })
              .then(() => { reactionSent=true; recordDeliveredEvidence({ textDelivered: false }); log(`Reacted to msg ${targetMsgId} with emoji ${emojiId}`); })
              .catch((err) => log(`Failed to react msg ${targetMsgId}:`, err?.message || String(err)));
          }
        }
      }
      if (!strippedReply && !drawStarted) {
        if (typeof commitV5MemoryTraces === "function") commitV5MemoryTraces({ delivered: false });
        return { replied: reactionSent, reactedOnly: reactionSent, messageIds: [] };
      }
    }
    const visibleAfterSilentTags = isOwnerWorkMode
      ? workReplyText(strippedReply)
      : stripInlineMemoryTags(stripAffinityTags(strippedReply)).cleaned.trim();
    if (isOwnerWorkMode) strippedReply = visibleAfterSilentTags;
    const hadReactAction = reactionSent;
    if (!visibleAfterSilentTags && !drawStarted) {
      if (isOwnerWorkMode) return { replied: false };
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
      if (typeof commitV5MemoryTraces === "function") commitV5MemoryTraces({ delivered: false });
      return { replied: hadReactAction, reactedOnly: hadReactAction, messageIds: [] };
    }
    const uncachedIn = Number(reply?.usage?.inputTokens) || 0;
    const trackedCtx = getTrackedChatContextTokens(chatKey);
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
    const cleanReply = isOwnerWorkMode ? `[工作] ${replyWithHint}` : replyWithHint;
    const forcedStickerPath = drawStarted ? getDrawStartStickerPath() : "";
    try {
      const sent = chatKey.endsWith(":work") ? null : sentAddresses();
      const res = await sendFormattedQQMessage({
        targetType: relayTarget.targetType,
        targetId: relayTarget.targetId,
        text: cleanReply,
        avoidGroupAts: groupMentions,
        onSentSegments: sent?.onSentSegments,
        replyToMessageId: relayTarget.replyToMessageId,
        atUserId: relayTarget.atUserId,
        batchItems: relayTarget.batchItems || [],
        isOwner: !isRestricted,
        allowInlineMemory: !isOwnerWorkMode,
        literalWork: isOwnerWorkMode,
        forcedStickerPath,
      });
      const sentAny = Boolean(res?.ok && !res.dryRun && (res.sentCount || 0) > 0);
      const workDelivered = sentAny && !res.partial && !res.error && !res.blocked;
      // Do not log an unsent suffix as delivered or suppress a manual retry.
      const deliveredText = isOwnerWorkMode
        ? (workDelivered ? cleanReply : res?.partialWorkText || "")
        : (sentAny ? res.deliveredText ?? "" : "");
      if (sentAny && (!isOwnerWorkMode || deliveredText)) {
        if (pendingWorkCompletion && workDelivered && !isTurnAborted()) {
          recentCompletedPrivateTasks.set(chatKey, { ...pendingWorkCompletion, finishedAt: Date.now() });
        }
        recordDeliveredEvidence();
        // Dedicated Layer 2 conservative 24h exposure cooldown: ONLY on complete visible text delivery
        // (never on silent NO_REPLY, pure emoji reaction, dryRun, partial, truncated, aborted, or failed sends).
        if (typeof commitLayer2CueExposure === "function" && !layer2CueCommitted
            && pendingLayer2CueMeta?.mode === "inject" && pendingLayer2CueMeta.injected
            && workDelivered && Boolean(String(deliveredText || "").trim())
            && !isTurnAborted() && !reply.aborted && !reply.timedOut && !reply.truncated
            && !reply.modelSwitchFailed && !isInternalErrorCandidate && !isSilentReply) {
          layer2CueCommitted = true;
          try {
            const cueRes = commitLayer2CueExposure(pendingLayer2CueMeta, { turnId: layer2TurnId });
            if ((cueRes?.ok || cueRes?.reason === "no_injected_event") && typeof recordMemoryTrace === "function") {
              const cueScope = String(pendingLayer2CueMeta.scope || chatKey || "").trim();
              const cueSpeaker = String(pendingLayer2CueMeta.speakerId || "").trim();
              if (typeof getDb === "function") getDb();
              const scopeOk = typeof memoryScopeAllowed !== "function" || memoryScopeAllowed(cueScope);
              const speakerOk = !cueSpeaker || (
                (typeof isNoMemoryUser !== "function" || !isNoMemoryUser(cueSpeaker)) &&
                (typeof isBlockedUser !== "function" || !isBlockedUser(cueSpeaker))
              );
              if (scopeOk && speakerOk) {
                recordMemoryTrace({
                  whereKey: cueScope,
                  query: `[layer2_cue] ${pendingLayer2CueMeta.shadowSummary || "私聊极薄线索"}`,
                  botId: pendingLayer2CueMeta.botId || turnBotId || (typeof getActiveBotId === "function" ? getActiveBotId() : ""),
                  shownIds: pendingLayer2CueMeta.sourceFactIds || [],
                  meta: {
                    entryType: "layer2_cue",
                    toolName: "layer2_cue",
                    turnId: layer2TurnId,
                    seq: 1,
                    args: {
                      ...(cueSpeaker ? { speakerId: cueSpeaker } : {}),
                      ...(pendingLayer2CueMeta.eventStage ? { stage: pendingLayer2CueMeta.eventStage } : {}),
                      ...(pendingLayer2CueMeta.dayKey ? { day: pendingLayer2CueMeta.dayKey } : {}),
                    },
                    ok: true,
                    delivered: true,
                    responseBytes: Buffer.byteLength(String(pendingLayer2CueMeta.shadowSummary || ""), "utf8"),
                    maxBytes: 6000,
                    counts: { cue: 1 },
                    uids: [cueSpeaker].filter(Boolean),
                    scopes: [cueScope].filter(Boolean),
                  },
                  previews: [{
                    kind: "cue",
                    ...(Number(pendingLayer2CueMeta.eventMemoryId) > 0 ? { id: Number(pendingLayer2CueMeta.eventMemoryId) } : {}),
                    ...(cueSpeaker ? { uid: cueSpeaker } : {}),
                    badge: "私聊线索",
                    text: String(pendingLayer2CueMeta.shadowSummary || "").slice(0, 140),
                    sub: `${pendingLayer2CueMeta.payloadChars || 0} 字`,
                  }],
                });
              }
            }
          } catch {}
        }
        try {
          const logCleanText = deliveredText;
          const sentMsgId = res?.messageIds?.[0] || "";
          const addressed = sent && affinityEvidence.outgoing(chatKey, cfg, relayTarget, sent, logCleanText);
          const insertedId = appendChatLog({
            chatKey,
            botId: selfId,
            isBot: true,
            visible: !isOwnerWorkMode && !mutedParticipant,
            senderId: selfId || "bot",
            senderName: cfg.botName || "我",
            messageId: sentMsgId,
            text: logCleanText || "[表情包]",
            ...addressed,
          });
          if (relayTarget.targetType === "group" && logCleanText && !mutedParticipant) {
            const sourceIds = groupReplySources(chatKey,selfId,relayTarget.batchItems,addressed?.botReplyTo);
            const current = liveChatSessions.get(chatKey);
            if (current?.id === convId) for (const id of sourceIds) current.speakers?.add(id);
            recordBotGroupReply({
              chatKey,
              // A contextual answer may also depend on a speaker or
              // profile shown earlier in this same live conversation.
              sourceIds:[...new Set([...sourceIds,...promptSources.ids,...(current?.id===convId ? current.speakers || [] : []),
                ...(convSeenProfiles.get(convId)?.keys() || [])])],
              logId:insertedId,
              messageId: sentMsgId,
              persona: persona?.id || "",
              body: logCleanText,
            });
            if (pendingReplyAnchor && insertedId > 0 && sentMsgId && workDelivered
                && !isTurnAborted() && !reply.truncated && !reply.modelSwitchFailed && !isInternalErrorCandidate
                && (!pendingReplyAnchor.triggerMessageId || !isMessageRecalled(pendingReplyAnchor.triggerMessageId))) {
              recordReplyAnchor({
                ...pendingReplyAnchor,
                botId: String(selfId || pendingReplyAnchor.botId || cfg.botQQ || ""),
                botMessageId: sentMsgId,
                botLogId: insertedId,
                createdAt: Date.now(),
              });
            }
          }
          // Mark bot's own just-sent reply as seen in convId directly using inserted rowid (skip for ephemeral so main session sees it in [RECENT])
          if (insertedId > 0 && convId && !isEphemeralTurn && !isOwnerWorkMode) {
            getSeenSet(convId).add(insertedId);
          }
        } catch {}
      }
      log(
        `Relayed direct reply to ${chatKey} (sent=${res?.sentCount || 0}, dryRun=${Boolean(res?.dryRun)}${isEphemeralTurn ? ", ephemeral=true" : ""}${res?.savedInlineMemories ? `, inlineMem=${res.savedInlineMemories}` : ""}${res?.affinityChangesApplied ? `, aff=${res.affinityChangesApplied}` : ""})`,
      );
      return {
        replied: isOwnerWorkMode ? workDelivered : Boolean((res?.ok && (res?.sentCount || 0) > 0) || hadReactAction),
        messageIds: Array.isArray(res?.messageIds) ? res.messageIds : [],
        reactedOnly: hadReactAction && !sentAny,
        ...(res?.partial && { partial: true, error: res.error }),
        ...(res?.reason && { reason: res.reason }),
        replyText: deliveredText,
      };
    } catch (err) {
      log(`Direct relay failed for ${chatKey}:`, err?.message || String(err));
      return { replied: hadReactAction, reactedOnly: hadReactAction, messageIds: [], replyText: "" };
    }
    } catch (dispatchErr) {
      if (!isTurnAborted()) {
        const detail = dispatchErr?.stack || dispatchErr?.message || String(dispatchErr);
        const errMsg = workOutcomeUncertain
          ? "工作请求中断，操作可能已执行。为避免重复执行，未自动重发。重试前请核对文件或命令结果。\n" + detail
          : detail;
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
      if (typeof releaseLayer2ForTurn === "function") {
        try { releaseLayer2ForTurn(); } catch {}
      }
      memoryTurnHandle?.end?.();
      memoryTurnHandle = null;
      if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
      // A provisional binding allows /stop while a first response is
      // running. Never give an undelivered turn a fresh idle deadline.
      if (!sessionCommitted && provisional && !chatKey.endsWith(":work")) {
        releaseBoundSession(chatKey, provisional, cfg.botQQ);
      }
      if (isEphemeralTurn && convId) {
        cleanupOldConversation(convId).catch(() => {});
      }
    }
  });
}

// ACP does not persist client-provided MCP servers in conversation history.
// Check the live worker after ensureReady, which clears state on replacement.
async function prepareOwnerWorkSession(acp, options) {
  if (!acp.sessionOptions) return;
  await acp.ensureReady();
  const current = acp.sessionOptions.get(options.sessionId);
  if (current?.cwd === options.cwd && JSON.stringify(current.mcpServers) === JSON.stringify(options.mcpServers)) return;
  await acp.loadSession(options);
}

// Older work sessions may still append silent directives. Ignore them
// outside code and keep every example, including unfinished fences, literal.
function workReplyText(text) {
  if (!/<(?:mem:|affinity\b)/i.test(text)) return text;
  return text.replace(/((`{3,}|~{3,})[\s\S]*?(?:\2|$)|`[^`\n]+`)|<mem:[^<>]+>|<affinity\b[^<>]*>(?:\s*<\/affinity>)?/gi,
    (match, code) => code || "").trim();
}

async function replyCommandOutput(evt, text) {
  const cfg = loadConfig();
  const isOwnerSender = Boolean(cfg.ownerQQ && String(evt?.user_id || "") === String(cfg.ownerQQ));
  if (cfg.dryRun && !isOwnerSender) {
    log(`[dryRun] Suppressed non-owner command reply to ${evt?.message_type === "group" ? `group:${evt.group_id}` : `private:${evt?.user_id}`}`);
    return;
  }
  const conn = resolveOneBotConnection(cfg);
  const segs = buildMessageSegments({ text });
  if (evt.message_type === "group" && evt.group_id) {
    await sendGroupMsg(conn, String(evt.group_id), segs);
  } else if (evt.user_id) {
    await sendPrivateMsg(conn, String(evt.user_id), segs);
  }
}

function isApprovedLocalMediaPath(raw) {
  if (!raw || typeof raw !== "string") return false;
  let candidatePath = raw.trim();
  if (!candidatePath) return false;
  try {
    if (/^file:/i.test(candidatePath)) {
      const u = new URL(candidatePath);
      if (u.hostname || u.search || u.hash) return false;
      candidatePath = fileURLToPath(u);
    }
    if (!path.isAbsolute(candidatePath) || /^[\\/]{2}/.test(candidatePath) || candidatePath.includes("\0")) return false;
    const candidate = path.resolve(candidatePath);
    const lst = fs.lstatSync(candidate);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    const real = fs.realpathSync(candidate);
    const roots = [
      path.join(botTempDir(), "hepcat-media"),
      path.join(getDataDir(), "media"),
      path.join(getDataDir(), "stickers"),
      path.join(PLUGIN_ROOT, "assets", "stickers"),
      path.join(PLUGIN_ROOT, "assets", "special-stickers"),
      ...(process.env.HEPCAT_MEDIA_ROOTS || "").split(path.delimiter).filter((p) => path.isAbsolute(p) && path.resolve(p) !== path.parse(p).root),
    ];
    const within = (dir, file) => {
      const rel = path.relative(dir, file);
      return Boolean(rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
    };
    for (const root of roots) {
      if (!within(root, candidate)) continue;
      try {
        if (fs.lstatSync(root).isSymbolicLink()) continue;
        if (within(fs.realpathSync(root), real)) return true;
      } catch {}
    }
  } catch {}
  return false;
}

async function resolveStealImageSource(evt, cfg, replyToId) {
  const pickSource = async (imgs) => {
    for (const img of imgs) {
      if (img?.url && /^https?:\/\//i.test(img.url)) return img.url;
      if (img?.url && /^file:\/\//i.test(img.url) && isApprovedLocalMediaPath(img.url)) return img.url;
      if (img?.path && isApprovedLocalMediaPath(img.path)) return img.path;
      if (img?.file && isApprovedLocalMediaPath(img.file)) return img.file;
      if (img?.file) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const info = await getImageInfo(conn, img.file);
          const urlCand = String(info?.url || "").trim();
          if (urlCand && /^https?:\/\//i.test(urlCand)) return urlCand;
          for (const localCand of [info?.url, info?.file, info?.path]) {
            const s = String(localCand || "").trim();
            if (s && isApprovedLocalMediaPath(s)) return s;
          }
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
  getBgAcpClient: () => bgAcpClient,
  setBgAcpClient: (v) => {
    if (bgAcpIdleTimer) clearTimeout(bgAcpIdleTimer);
    bgAcpIdleTimer = null;
    bgAcpClient = v;
  },
  buildAcpMcpServers,
  prepareOwnerWorkSession,
  enqueueChat,
  abortChatInFlight,
  getOwnerPrivateChatKey,
  getTrackedChatContextTokens,
  isGroupMuted,
  listActiveMutedGroups,
  getActiveWs: () => activeWs,
  getNextProactiveAt: () => nextProactiveAt,
  activeChatRuns,
  chatQueues,
  groupBuffers,
  privateBuffers,
  log,
});

function validateLive(chatKey,session,live,cfg) {
    if (pendingRestartAfterTurn || restartInProgress
        || (chatKey.startsWith("group:") && isGroupMuted(chatKey.slice(6)))) return false;
    const client = chatAcpClient;
    if (!client || live.client !== client || client.proc !== live.proc || !client.initialized
        || !client.proc || client.proc.killed || client.proc.exitCode !== null
        || client.activeTurns.has(live.id)) return false;
    const persona = getPersona(cfg.activePersona || "default");
    const style = cfg.mimicStyleEnabled !== false && cfg.mimicUserQQ ? readMimicStyleDelta(cfg) : "";
    return session.personaId === chatPersonaStamp(cfg,persona,live.revision,false,style);
}

const {rotate,resetChatSession} = createSessionReset({
  liveChatSessions, activeChatRuns, getChatGen, enqueueChat, abortChatInFlight, cancelActiveChatTurn,
  cleanupOldConversation, openai:false, log, validateLive,
});

const handleOwnerSlashCommand = createOwnerSlashCommandHandler({
  execFileAsync,
  requestGatewayRestart,
  getSelfId: () => selfId,
  runDistillNow: (cfg, opts) => scheduledTasks.runDistillNow(cfg, opts),
  getOwnerAcpClient: () => ownerAcpClient,
  getChatAcpClient: () => chatAcpClient,
  getBgAcpClient: () => bgAcpClient,
  resolveAgyBinary,
  resolveStealImageSource,
  replyCommandOutput,
  getOwnerPrivateMode,
  getOwnerPrivateChatKey,
  isGroupMuted,
  listActiveMutedGroups,
  abortChatInFlight,
  cancelActiveChatTurn,
  resetChatSession,
  applyTierToModelId,
  resolveChatModelId,
  isAutoRouterModel,
  activeChatRuns,
  chatQueues,
  groupTimers,
  groupBuffers,
  groupFirstAt,
  groupDebounceSeq,
  onPause: () => { pauseGeneration++; },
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
  log,
  reports: gatewayReports,
});

// A queued event may wait through several asynchronous attachment lookups.
// Re-check the original room, speaker and quote policy before using the batch.
function memoryBatchAdmission(key, cfg) {
  const work = key.endsWith(":work");
  const revision = work ? null : getChatRevision(key);
  return batch => {
    const now = loadConfig();
    if (now.paused || now.botQQ !== cfg.botQQ || now.ownerQQ !== cfg.ownerQQ) return false;
    if (key.startsWith("group:")) {
      const gid = key.slice(6);
      if (now.memoryLeftGroups?.includes(gid) || (!now.allowAllGroups && !now.allowedGroups.includes(gid))
          || isGroupMuted(gid)) return false;
    } else if (key.split(":")[1] !== String(now.ownerQQ) && !now.allowPrivateNonOwner) return false;
    if (batch.some(m => m.senderId && String(m.senderId)!==String(now.ownerQQ) && isBlockedUser(m.senderId))) return false;
    return work || getChatRevision(key) === revision;
  };
}

function selectGroupRecallRequest(rawValidItems, trimmedItems, groupId, cfg) {
  if (!Array.isArray(trimmedItems) || trimmedItems.length === 0) {
    return { mode: "batch", requestItems: [], introEligible: false, anchorEligible: false };
  }
  const isStrongTrigger = (m) => Boolean(m?.mentionedSelf || m?.repliedToBot);
  const isCompetingTrigger = (m) => isStrongTrigger(m) || chimeEngine.isValidNameMention(groupId, [m], cfg);

  if (Array.isArray(rawValidItems) && rawValidItems.length === 1 && trimmedItems.length === 1) {
    return {
      mode: "single",
      requestItems: trimmedItems,
      introEligible: true,
      anchorEligible: true,
    };
  }
  if (!Array.isArray(rawValidItems) || rawValidItems.length <= 1) {
    return { mode: "batch", requestItems: trimmedItems, introEligible: false, anchorEligible: false };
  }
  // Check trigger uniqueness and same-sender completeness BEFORE maxGroupBatchItems trimming so
  // dropped messages can never make a conflicting batch look like a single isolated request.
  const strong = rawValidItems.filter(isStrongTrigger);
  if (strong.length !== 1) {
    return { mode: "batch", requestItems: trimmedItems, introEligible: false, anchorEligible: false };
  }
  const trigger = strong[0];
  if (rawValidItems.some((m) => m !== trigger && isCompetingTrigger(m))) {
    return { mode: "batch", requestItems: trimmedItems, introEligible: false, anchorEligible: false };
  }
  if (rawValidItems.filter((m) => String(m.senderId) === String(trigger.senderId)).length !== 1) {
    return { mode: "batch", requestItems: trimmedItems, introEligible: false, anchorEligible: false };
  }
  const kept = trimmedItems.find((m) => (
    (trigger.logId > 0 && m.logId === trigger.logId)
    || (trigger.messageId && String(m.messageId) === String(trigger.messageId))
    || (m.senderId === trigger.senderId && m.text === trigger.text && m.receivedAt === trigger.receivedAt)
  ));
  if (!kept || (kept.messageId && isMessageRecalled(kept.messageId))) {
    return { mode: "batch", requestItems: trimmedItems, introEligible: false, anchorEligible: false };
  }
  return {
    mode: "isolated",
    requestItems: [kept],
    introEligible: true,
    anchorEligible: true,
  };
}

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
  const memoryCurrent = memoryBatchAdmission("group:"+groupId,cfg);
  if (!memoryCurrent([])) return;
  const admittedAt = pauseGeneration;
  const budgets = resolveContextBudgets(cfg);
  const fuPolicy = chimeEngine.resolveGroupFollowUpPolicy(groupId, cfg);
  const followUpMax = fuPolicy.maxReplies;
  const isTriggerItem = (m) => m.mentionedSelf || m.repliedToBot
    || (typeof chimeEngine !== "undefined" && typeof groupId !== "undefined"
      ? chimeEngine.isValidNameMention(groupId, [m], cfg)
      : Boolean(cfg.botName && String(m.text || "").includes(cfg.botName)));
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
  if (items.length > budgets.maxGroupBatchItems && typeof groupBuffers !== "undefined") {
    const included = new Set(candidateItems);
    const overflowStrong = items.filter((m) => {
      if (included.has(m) || !(m.mentionedSelf || m.repliedToBot)) return false;
      if (m.messageId && typeof isMessageRecalled === "function" && isMessageRecalled(m.messageId)) return false;
      const isBossItem = cfg.ownerQQ && String(m.senderId) === String(cfg.ownerQQ);
      if (!isBossItem && isBlockedUser(m.senderId)) return false;
      return true;
    });
    if (overflowStrong.length > 0) {
      const nextList = groupBuffers.get(groupId) || [];
      groupBuffers.set(groupId, [...overflowStrong, ...nextList]);
      if (!groupTimers.has(groupId)) {
        const followDelay = Math.max(500, Math.min(2000, Number(cfg.groupDebounceMs) || 1500));
        if (!groupFirstAt.has(groupId)) groupFirstAt.set(groupId, Date.now());
        groupDebounceSeq.set(groupId, (groupDebounceSeq.get(groupId) || 0) + 1);
        groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), followDelay));
      }
      log(`Group ${groupId} preserved ${overflowStrong.length} overflow strong trigger(s) for follow-up flush`);
    }
  }
  const safeItems = candidateItems.filter((m) => {
    const isBossItem = cfg.ownerQQ && String(m.senderId) === String(cfg.ownerQQ);
    if (!isBossItem && isBlockedUser(m.senderId)) return false;
    const safetyRes = checkInboundSafety(m.text);
    if (!safetyRes.blocked) return true;
    return Boolean(isBossItem && safetyRes.category !== "csam");
  });
  // In a free-reply group only the latest target may bring media into a
  // normal reply. A named or quoted request always takes priority.
  const directGroupItem = cfg.requireMentionInGroup === false && !safeItems.some(isTriggerItem)
    ? safeItems.at(-1) : null;
  const trimmedItems = safeItems
    .map((m) => {
      if (isTriggerItem(m)) return m;
      if (m === directGroupItem) return { ...m, directGroupReply: true };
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
  const hasNameMention = chimeEngine.isValidNameMention(groupId, trimmedItems, cfg);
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
        const r = String(fuEval.reason || "");
        if (r.startsWith("semantic_topic_shift") || r === "other_bot_interaction" || r === "pre_bot_reply_batch" || r === "same_speaker_only") {
          log(`Group ${groupId} follow-up skipped locally (${r})`);
        }
        return;
      }
      isFollowUpTurn = true;
      turnMode = "follow_up";
      dispatchSource = "follow_up";
    } else {
      if (fState) groupFollowUpState.delete(groupId);
      if (activeGroupDispatches.has(groupId)) return;
      if (cfg.mimicStyleEnabled !== false && cfg.mimicUserQQ
          && (trimmedItems.some(m => String(m.senderId) === String(cfg.mimicUserQQ))
            || isMimicTargetRecentlyActive(`group:${groupId}`, cfg))) return;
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

  // Claim before resolving attachments. Explicit requests may queue, but
  // background turns never stack behind another pending group turn.
  const releaseGroup = claimGroupDispatch(activeGroupDispatches, groupId, isChimeInTurn || isFollowUpTurn);
  if (!releaseGroup) return;
  try {
    const isOwnerOnly = Boolean(cfg.ownerQQ && trimmedItems.every((m) => String(m.senderId) === cfg.ownerQQ));

    // Prefer explicit @mention or quote-reply to bot as fallback quote target
    const directTarget = [...trimmedItems].reverse().find((m) => m.mentionedSelf || m.repliedToBot);
    let recallRequest = selectGroupRecallRequest(items, trimmedItems, groupId, cfg);
    if (!memoryCurrent(trimmedItems)) return;
    const { extraContext, recallExtraContext, rawRecallExtraContext, quotedText, imagePaths, imageMeta, hasInboundImages, videoPaths, audioPaths } = await resolveExtraContext(trimmedItems, cfg, { chatKey, isCurrent:()=>memoryCurrent(trimmedItems), isGroup: true, isOwnerPrivate: false, recallRequest });
    if (admittedAt !== pauseGeneration || loadConfig().paused) return;

    if (!memoryCurrent(trimmedItems)) return;
    const remainingGroupTriggers = extractTriggerMessageIds(trimmedItems, { isGroup: true });
    if (remainingGroupTriggers.size > 0 && [...remainingGroupTriggers].every((id) => isMessageRecalled(id))) {
      log(`Group ${groupId} skipped after context resolve (trigger messages recalled)`);
      return;
    }
    if (recallRequest.mode === "isolated" && recallRequest.requestItems[0]?.messageId && isMessageRecalled(recallRequest.requestItems[0].messageId)) {
      recallRequest = { mode: "batch", requestItems: trimmedItems, introEligible: false, anchorEligible: false };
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

    // Only an actual trigger protects the old conversation across debounce.
    const wake = trimmedItems.find(m => isGroupWake(groupId, m, cfg)) || trimmedItems.at(-1);
    const wakeAt = wake.receivedAt || Date.now();
    const isolateChimeIn = Boolean(
      isChimeInTurn && existingGroupSess?.conversationId && existingGroupCtx >= 70_000
        && wakeAt - existingGroupSess.lastActiveAt < resolveChatIdleMs(cfg),
    );
    const dispatchRes = await dispatchToAntigravity(
      chatKey,
      ({ includePersona, persona, personaUpdated, convId, memoryToolsAttached, layer2TurnId }) =>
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
          recallExtraContext,
          rawRecallExtraContext,
          recallRequest,
          convId,
          turnMode,
          memoryToolsAttached,
          layer2TurnId,
        }),
      {
        targetType: "group",
        targetId: groupId,
        // Only set fallback quote when someone explicitly @mentioned or quoted the bot
        replyToMessageId: directTarget?.messageId || undefined,
        atUserId: undefined,
        wakeAt,
        batchItems: trimmedItems, memoryCurrent,
      },
      {
        isRestricted: !isOwnerOnly,
        source: dispatchSource,
        imagePaths,
        imageMeta,
        hasInboundImages,
        videoPaths,
        audioPaths,
        ephemeral: isolateChimeIn,
        routeHint: {
          userText: trimmedItems.map((m) => m.text).filter(Boolean).join("\n"),
          quotedText,
          hasImages: imagePaths.length > 0 || videoPaths.length > 0,
        },
      },
    );
    let pingPongTripped = false;
    const isReactOnly = Boolean(dispatchRes?.reactedOnly);
    if (dispatchRes?.replied) {
      const directTriggerSpeakers = trimmedItems
        .filter((m) => m.mentionedSelf || m.repliedToBot || chimeEngine.isValidNameMention(groupId, [m], cfg))
        .map((m) => m.senderId);
      chimeEngine.recordBotGroupSpoke(groupId, {
        isChimeIn: isChimeInTurn,
        isReactOnly,
        messageIds: dispatchRes.messageIds || [],
        replyText: dispatchRes.replyText || "",
        addressedUserIds: directTriggerSpeakers.length > 0 ? directTriggerSpeakers : trimmedItems.map((m) => m.senderId),
        cfg,
      });
      if (!isReactOnly) {
        pingPongTripped = recordGroupPingPongReply(groupId, trimmedItems, cfg);
      }
    }
    if (cfg.requireMentionInGroup) {
      if (pingPongTripped || isReactOnly) {
        groupFollowUpState.delete(groupId);
      } else if (dispatchRes?.replied && nextFollowUpRemaining > 0) {
        groupFollowUpState.set(groupId, { remaining: nextFollowUpRemaining, expiresAt: Date.now() + (fuPolicy.windowMs || FOLLOW_UP_WINDOW_MS) });
      } else {
        groupFollowUpState.delete(groupId);
      }
    }
  } catch (err) {
    log(`Failed to dispatch group ${groupId}:`, err?.message || String(err));
  } finally {
    releaseGroup();
  }
}

function enqueuePrivateBufferedItem(senderId, item, cfg, explicitChatKey = "") {
  item.receivedAt ??= Date.now();
  const isOwnerNow = Boolean(cfg.ownerQQ && String(senderId) === String(cfg.ownerQQ));
  // Keep work and ordinary chat buffers independent across a mode switch.
  const bufKey = explicitChatKey || getOwnerPrivateChatKey(senderId, isOwnerNow);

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
    if (latestCfg.paused) return;
    const admittedAt = pauseGeneration;
    const latestIsOwner = Boolean(latestCfg.ownerQQ && String(senderId) === String(latestCfg.ownerQQ));
    if (!latestIsOwner && !latestCfg.allowPrivateNonOwner) return;
    const memoryCurrent = memoryBatchAdmission(bufKey,latestCfg);
    if (!memoryCurrent(items)) return;
    const pChatKey = bufKey;
    const allPokes = items.every((it) => Boolean(it.isPoke));
    preparingPrivate.set(pChatKey, (preparingPrivate.get(pChatKey) || 0) + 1);
    try {
      const { extraContext, recallExtraContext, rawRecallExtraContext, quotedText, imagePaths, imageMeta, hasInboundImages, videoPaths, audioPaths } = allPokes
        ? { extraContext: "", recallExtraContext: "", rawRecallExtraContext: "", quotedText: "", imagePaths: [], imageMeta: [], hasInboundImages: false, videoPaths: [], audioPaths: [] }
        : await resolveExtraContext(items, latestCfg, { chatKey:bufKey, isCurrent:()=>memoryCurrent(items), isGroup: false, isOwnerPrivate: latestIsOwner });
      if (admittedAt !== pauseGeneration || loadConfig().paused) return;
      if (!memoryCurrent(items)) return;
      const activeItems = items.filter((it) => !isMessageRecalled(it?.messageId));
      if (!activeItems.length) {
        log(`Private ${senderId} skipped after context resolve (all messages recalled)`);
        return;
      }
      const routeItems = allPokes ? activeItems : activeItems.filter((it) => !it.isPoke);
      const userTextJoined = routeItems.map((it) => it.text).filter(Boolean).join("\n");
      const hasMedia = imagePaths.length > 0 || videoPaths.length > 0 || audioPaths.length > 0;
      const taskFingerprint = latestIsOwner
        ? computeTaskFingerprint(userTextJoined, { hasMedia, isPoke: allPokes, items: routeItems, quotedText, work: pChatKey.endsWith(":work") })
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
        const baseModelForDedup = resolveChatModelId(latestCfg, pChatKey);
        const lock = manualTierLocks.get(pChatKey);
        const once = onceTierHints.get(pChatKey);
        const explicitTier = (!lock?.tier && !allPokes && typeof detectExplicitTierDirective === "function")
          ? detectExplicitTierDirective(userTextJoined)
          : "";
        let desiredRank = pendingTierRank(
          lock,
          explicitTier ? { tier: explicitTier, expiresAt: Date.now() + 60_000 } : once,
          baseModelForDedup,
        );
        if (!lock?.tier && !explicitTier && !(once && Date.now() <= once.expiresAt)
            && typeof isAutoRouterModel === "function" && isAutoRouterModel(baseModelForDedup)
            && latestCfg.autoThinkingRouter !== false && typeof classifyThinkingTier === "function") {
          try {
            const prev = typeof lastRoutedTier !== "undefined" ? lastRoutedTier.get(pChatKey) : null;
            const prevTier = prev && (Date.now() - prev.at <= TIER_CONTEXT_TTL_MS) ? prev.tier : "";
            const previewDecision = await classifyThinkingTier({
              userText: userTextJoined,
              quotedText,
              isPoke: allPokes,
              hasImages: routeHintObj.hasImages,
              isWorkMode: pChatKey.endsWith(":work"),
              prevTier,
            }, latestCfg);
            if (previewDecision?.tier) {
              const autoRank = getTierRank(previewDecision.tier);
              if (autoRank > 0) desiredRank = autoRank;
            }
          } catch {}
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
        ({ includePersona, persona, personaUpdated, convId, memoryToolsAttached, layer2TurnId }) =>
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
            recallExtraContext,
            rawRecallExtraContext,
            convId,
            memoryToolsAttached,
            layer2TurnId,
          }),
        {
          targetType: "private",
          targetId: senderId,
          wakeAt: activeItems[0].receivedAt,
          batchItems: activeItems, memoryCurrent,
        },
        {
          isRestricted: !latestIsOwner,
          isOwner: latestIsOwner,
          source: allPokes ? "poke" : "chat",
          imagePaths,
          imageMeta,
          hasInboundImages,
          videoPaths,
          audioPaths,
          routeHint: routeHintObj,
          taskFingerprint,
        },
      );
    } catch (err) {
      log(`Failed to dispatch private ${senderId}:`, err?.message || String(err));
    } finally {
      const remaining = preparingPrivate.get(pChatKey) - 1;
      if (remaining) preparingPrivate.set(pChatKey, remaining);
      else preparingPrivate.delete(pChatKey);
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

// Includes the gap after debounce while quoted messages or files are resolved.
const preparingPrivate = new Map();

function invalidateSocialContext(chatKey) {
  if (!chatKey.endsWith(":work")) releaseBoundSession(chatKey,getChatSession(chatKey),loadConfig().botQQ);
}

async function handleOneBotEvent(evt) {
  const receivedAt = Date.now();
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

  if (evt.post_type === "notice" && ["group_decrease","group_increase"].includes(evt.notice_type)
      && selfId && String(evt.user_id || "")===String(selfId)) {
    const group = String(evt.group_id || "");
    if (!/^\d{5,15}$/.test(group)) return;
    const cfg = loadConfig();
    const left = new Set(cfg.memoryLeftGroups || []);
    const leaving = evt.notice_type === "group_decrease";
    if (left.has(group) !== leaving) {
      if (leaving) left.add(group); else left.delete(group);
      saveConfig({...cfg,memoryLeftGroups:[...left]});
    }
    return;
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
    if (cfg.memoryLeftGroups?.includes(groupId) || (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) return;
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
        if (cfg.memoryLeftGroups?.includes(groupId) || (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) return;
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
          receivedAt,
          senderId,
          senderName: senderId,
          text: pokeText,
          mentionedSelf: true,
          replyToId: null,
        });
        groupBuffers.set(groupId, list);
        if (groupTimers.has(groupId)) clearTimeout(groupTimers.get(groupId));
        const gNowMs = Date.now();
        if (!groupFirstAt.has(groupId)) groupFirstAt.set(groupId, gNowMs);
        const gFirstAtMs = groupFirstAt.get(groupId) || gNowMs;
        groupDebounceSeq.set(groupId, (groupDebounceSeq.get(groupId) || 0) + 1);
        const delay = Math.max(500, Number(cfg.groupDebounceMs) || 3000);
        const gMaxWaitMs = Math.max(delay, Math.min(20000, Number(cfg.smartDebounceMaxWaitMs) || 20000));
        const gInitialDelay = Math.max(0, Math.min(delay, (gFirstAtMs + gMaxWaitMs) - gNowMs));
        groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), gInitialDelay));
      } else {
        const pokeItem = {
          messageId: "",
          receivedAt,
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
  const stripSelfMention = (s) => (selfId ? String(s || "").replace(new RegExp(`@${selfId}(?!\\d)\\s*`, "g"), "") : String(s || "")).trim();
  // Retired commands must not become ordinary prompts, especially in work mode.
  if (isOwner && /^\/(?:mc|minecraft|mc模式|玩mc)(?:\s|$)/i.test(stripSelfMention(text))) return;

  const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${senderId}`;
  // Keep the scope stable if /chat or /work arrives while a previous
  // message is awaiting an async command handler or a debounce timer.
  const logChatKey = evt.message_type === "private" && isOwner
    ? getOwnerPrivateChatKey(senderId, true) : chatKey;
  const workMessage = logChatKey.endsWith(":work");
  if (evt.message_id && isDuplicateInboundMessage(chatKey, evt.message_id)) {
    log(`Ignored duplicate inbound message ${chatKey} msg=${evt.message_id}`);
    return;
  }
  const isAllowedSource = evt.message_type === "group" && evt.group_id
    ? (Boolean(cfg.allowAllGroups) || (cfg.allowedGroups || []).includes(String(evt.group_id)))
    : (isOwner || Boolean(cfg.allowPrivateNonOwner));
  const isGroupNameMention = evt.message_type === "group" && evt.group_id
    ? (typeof chimeEngine !== "undefined"
      ? chimeEngine.isValidNameMention(String(evt.group_id), [{ senderId, text }], cfg)
      : Boolean(cfg.botName && text.includes(cfg.botName)))
    : false;
  const isDirect = evt.message_type === "private" || mentionedSelf || isGroupNameMention;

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
      const isGroupMsg = evt.message_type === "group" && Boolean(evt.group_id);
      const isReplyToBotNow = Boolean(
        isGroupMsg && replyToId && typeof chimeEngine !== "undefined" && chimeEngine.isReplyToBot(String(evt.group_id), replyToId),
      );
      const isGroupMutedNow = Boolean(isGroupMsg && typeof isGroupMuted === "function" && isGroupMuted(String(evt.group_id)));
      const isAddressed = !isGroupMsg || isDirect || isReplyToBotNow;
      if (safety.category !== "csam" && (!isAddressed || cfg.paused || isGroupMutedNow)) {
        log(`Skipped non-csam safety hit from ${senderId} in ${chatKey} without blacklisting (category=${safety.category}, addressed=${isAddressed}, paused=${Boolean(cfg.paused)}, muted=${isGroupMutedNow})`);
        return;
      }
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
  if (isDirect && !workMessage) {
    const memCmd = parseMemoryCommand(stripSelfMention(text));
    if (memCmd) {
      try {
        if (memCmd.action === "blocked_secret" || memCmd.action === "clarify_forget") {
          await replyCommandOutput(evt, memCmd.reason || "包含敏感信息，不会写入长期记忆。");
          return;
        }
        if (memCmd.action === "no_memory") {
          setNoMemoryUser(senderId, memCmd.enabled);
          if (memCmd.enabled) invalidateSocialContext(chatKey);
          await replyCommandOutput(evt, memCmd.enabled ? "好啦，以后不再记你的事，之前的个人记忆也收起来了。" : "好耶，恢复记住你的事啦~");
          return;
        }
        if (memCmd.action === "forget") {
          const r = forgetMemoriesByQuery(memCmd.query, isOwner ? "" : senderId);
          if (r.changed) invalidateSocialContext(chatKey);
          await replyCommandOutput(evt, r.count > 0 ? `已经忘掉 ${r.count} 条相关记忆啦。` : r.changed ? "已经清掉相关的对话记忆啦。" : "没翻到相关的记忆呢。");
          return;
        }
        if (memCmd.action === "remember") {
          const saved = saveMemory({
            scope: chatKey,
            speakerQQ: senderId,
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
  let logId = 0;
  try {
    logId = appendChatLog({
      chatKey: logChatKey,
      visible: !workMessage,
      botId: selfId,
      senderId,
      senderName,
      messageId: evt.message_id ? String(evt.message_id) : "",
      text,
      ...affinityEvidence.incoming(evt, logChatKey, cfg, text),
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
    if (cfg.dryRun && !isOwner) return;
    await replyCommandOutput(evt, "📦 Hepcat Bot 开源项目地址：\nhttps://github.com/Hepcatw/hepcat-bot\n欢迎点个 Star 喵~");
    return;
  }
  if (isAllowedChat && /^\/(?:好感度?|affinity)(?:\s+(.+))?$/i.test(cleanCmdText)) {
    if (cfg.dryRun && !isOwner) return;
    const arg = cleanCmdText.replace(/^\/(?:好感度?|affinity)\s*/i, "").trim();
    const isGroupScope = evt.message_type === "group" && Boolean(evt.group_id);
    const scopeChatKey = chatKey;
    const db = getDb();
    if (workMessage || !memoryScopeAllowed(scopeChatKey) || !memoryUserAllowed(senderId)) {
      await replyCommandOutput(evt,"当前会话不提供好感查询。");
      return;
    }
    // Only owner DMs may inspect all enabled profiles. Public commands never
    // expose another room's reasons or the panel's unscoped detail.
    const admin = !isGroupScope && isOwner;
    const rooms = new Set();
    const activeBot = String(cfg.botQQ || selfId || "").trim();
    if (isGroupScope) rooms.add(scopeChatKey);
    else if (!admin && activeBot) {
      const rows = db.prepare("SELECT DISTINCT chat_key FROM memory_chat_log WHERE sender_id=? AND chat_key LIKE 'group:%' AND bot_id=?").all(senderId, activeBot);
      for (const row of rows) rooms.add(row.chat_key);
    }
    const participants = new Set([senderId]);
    for (const key of rooms) for (const id of listChatParticipantIds(key)) participants.add(id);
    const filterScopedEvents = (events = []) => events.filter(ev => {
      const key = String(ev?.chatKey || "");
      if (!memoryScopeAllowed(key) || key.endsWith(":work")) return false;
      return admin || rooms.has(key) || (!isGroupScope && key === scopeChatKey);
    });
    const allowedUser = uid => /^[1-9]\d{4,14}$/.test(uid) && uid !== String(cfg.botQQ || selfId)
      && memoryUserAllowed(uid) && !isIgnoredBotSender(uid,cfg);
    const publicProfile = row => {
      const uid = row.user_id;
      if (!allowedUser(uid)) return null;
      const {score,events} = normalizeAffinity(row);
      const scoped = filterScopedEvents(events);
      if (!admin && !participants.has(uid) && !scoped.length) return null;
      const restricted = mixedProfileEvidence(db,uid);
      return {user_id:uid, nickname:restricted ? "" : row.nickname, alias:restricted ? "" : row.alias,
        affinity:score, affinityEvents:scoped};
    };
    // Do not use listUserProfiles() here. Its administrative name fallback
    // uses all accounts and rooms, including archived chats.
    const fields = "SELECT user_id,nickname,alias,affinity,affinity_events_json FROM user_profiles WHERE bot_id=?";
    const profiles = () => activeBot ? db.prepare(fields+" ORDER BY updated_at DESC").all(activeBot).map(publicProfile).filter(Boolean) : [];
    const byId = uid => activeBot ? publicProfile(db.prepare(fields+" AND user_id=?").get(activeBot, uid) || {user_id:uid}) : null;
    const unavailable = isGroupScope ? "本群没有可查的这位群友的好感记录。" : "没有可查的好感记录。";
    const fmtAffEvents = (events = [], limit = 5) => {
      const scoped = filterScopedEvents(events);
      if (scoped.length === 0) return [];
      return scoped.slice(-limit).reverse().map((ev) => {
        const dt = ev.at
          ? shortTime(ev.at)
          : "";
        const sign = Number(ev.delta) >= 0 ? `+${ev.delta}` : `${ev.delta}`;
        const srcTag = !isGroupScope && ev.chatKey ? ` [${String(ev.chatKey).replace(/^group:/, "群")}]` : "";
        return `  · ${dt ? `[${dt}] ` : ""}${sign} → ${ev.to}${ev.reason ? `（${ev.reason}）` : ""}${srcTag}`;
      });
    };
    const renderOne = (uid, fallbackName = "", maxEvents = 5) => {
      const prof = byId(uid);
      if (!prof) return unavailable;
      const aff = {score:prof.affinity,events:prof.affinityEvents};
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
      const all = profiles();
      const active = all.filter((p) => {
        const scopedEvs = filterScopedEvents(p.affinityEvents);
        return isGroupScope
          ? scopedEvs.length > 0
          : (Number(p.affinity) !== 60 || (Array.isArray(p.affinityEvents) && p.affinityEvents.length > 0));
      });
      if (active.length === 0) {
        await replyCommandOutput(evt, isGroupScope ? "💗 本群还没有产生过好感度变动呢，大家目前都是初始 60 分喵~" : "💗 还没有产生过好感度变动呢，大家目前都是初始 60 分喵~");
        return;
      }
      const scoreOf = (p) => (Number.isFinite(Number(p.affinity)) ? Number(p.affinity) : 60);
      const sorted = [...active].sort((a, b) => scoreOf(b) - scoreOf(a));
      const top = sorted.slice(0, 10);
      const title = "💗 " + (isGroupScope ? "本群" : admin ? "全服" : "可见") + `好感度排行榜（共 ${active.length} 人有变动记录）`;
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
          // A reply address alone is not a cross-room lookup capability.
          // Resolve one local, still-visible message before editing a score.
          const rows = quoteAuthorRows(db,scopeChatKey,String(cfg.botQQ || selfId),String(replyToId));
          if (rows.length === 1 && rows[0].memory_visible && !rows[0].is_bot &&
              !isMessageRecalled(replyToId)) targetUid = String(rows[0].sender_id);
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
      if (!byId(targetUid)) { await replyCommandOutput(evt,unavailable); return; }
      const before = getAffinity(targetUid);
      const nextRaw = Math.round((before.score + signedDelta) * 10) / 10;
      const res = setAffinity(targetUid, nextRaw, reason, { ownerQQ:cfg.ownerQQ, chatKey:scopeChatKey });
      if (!res?.ok) {
        await replyCommandOutput(evt, `调整失败：${res?.reason || "参数无效"}`);
        return;
      }
      const actualDelta = Math.round((res.score - before.score) * 10) / 10;
      const deltaTag = actualDelta >= 0 ? `+${actualDelta}` : `${actualDelta}`;
      const prof = byId(targetUid);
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
      if (!byId(targetUid)) { await replyCommandOutput(evt,unavailable); return; }
      const targetScore = Number(setMatch[2]);
      const reason = (setMatch[3] || "老大手动调整").trim();
      const res = setAffinity(targetUid, targetScore, reason, { ownerQQ:cfg.ownerQQ, chatKey:scopeChatKey });
      if (!res?.ok) {
        await replyCommandOutput(evt, `设置失败：${res?.reason || "参数无效"}`);
        return;
      }
      const prof = byId(targetUid);
      await replyCommandOutput(
        evt,
        `✅ 已将 ${prof?.nickname || targetUid} (${targetUid}) 的好感度调整为 ${res.score} 分（原因：${reason}）`,
      );
      return;
    }

    const qqMatch = arg.match(/^@?(\d{5,15})$/);
    if (qqMatch) {
      const targetUid = qqMatch[1];
      await replyCommandOutput(evt, renderOne(targetUid, "", 4));
      return;
    }
    const kw = arg.replace(/^@/, "").toLowerCase();
    const all = kw ? profiles() : [];
    const hit = all.find((p) =>
      String(p.nickname || "").toLowerCase().includes(kw) || String(p.alias || "").toLowerCase().includes(kw),
    );
    if (!hit) {
      await replyCommandOutput(evt, isGroupScope ? `本群没找到叫「${arg}」的群友喵（可以直接 /好感 @对方）` : `没找到叫「${arg}」的群友档案喵（可以直接 /好感 @对方 或 /好感 QQ号）`);
      return;
    }
    await replyCommandOutput(evt, renderOne(hit.user_id, hit.nickname, 4));
    return;
  }
  if (isAllowedChat && /^\/(?:天气|weather)(?:\s+(.+))?$/i.test(cleanCmdText)) {
    if (cfg.dryRun && !isOwner) return;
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
    ? cleanCmdText.match(/^\/(切换|switch|mode|工作|work|干活|聊天|chat|日常)(?:\s+(\S+))?$/i)
    : null;
  if (modeSwitchMatch) {
    const cmdName = (modeSwitchMatch[1] || "").trim().toLowerCase();
    const arg = (modeSwitchMatch[2] || "").trim().toLowerCase();
    const cur = getOwnerPrivateMode(senderId);
    let next;
    if (cmdName === "工作" || cmdName === "work" || cmdName === "干活" || arg === "工作" || arg === "work" || arg === "干活") {
      next = "work";
    } else if (cmdName === "聊天" || cmdName === "chat" || cmdName === "日常" || arg === "聊天" || arg === "chat" || arg === "日常" || arg === "main") {
      next = "chat";
    } else if (!arg) {
      next = cur === "chat" ? "work" : "chat";
    } else {
      await replyCommandOutput(evt, "只支持 /工作 和 /聊天，当前模式保持不变。");
      return;
    }
    ownerPrivateMode.set(String(senderId), next);
    await replyCommandOutput(
      evt,
      next === "work"
        ? "已切换到【工作模式】，只保留当前任务上下文，不读取或自动写入聊天记忆。发 /reset 只重置工作会话，发 /聊天 可切回日常聊天。"
        : "已切换到【聊天模式】，发 /工作 可切回工作会话喵~",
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
        logId,
        receivedAt,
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
      logChatKey,
    );
    return;
  }

  if (evt.message_type === "group" && evt.group_id) {
    const groupId = String(evt.group_id);
    if (cfg.memoryLeftGroups?.includes(groupId) || (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) || isGroupMuted(groupId)) {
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
      senderName,
      text,
      isAutomated: isAutomatedSender,
      cfg,
    });
    const list = groupBuffers.get(groupId) || [];
    list.push({
      logId,
      messageId: msgIdStr,
      senderId,
      senderName,
      text,
      receivedAt,
      mentionedSelf,
      groupAtIds: Array.isArray(evt.message)
        ? evt.message.filter(s=>s?.type==="at").map(s=>String(s.data?.qq || "")) : [],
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
      const onlySenderId = distinctSenders.size === 1 ? [...distinctSenders][0] : "";
      const fuState = groupFollowUpState.get(groupId);
      const inFollowUp = Boolean(fuState && fuState.remaining > 0 && fuState.expiresAt > gNowMs);
      const isDirectWake = list.some((m) => m.mentionedSelf || m.repliedToBot)
        || (inFollowUp && Boolean(onlySenderId) && !isAutomatedSender && chimeEngine.isAddressedSpeaker(groupId, onlySenderId));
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
  buildProactiveContext,
  dispatchToAntigravity,
  isAcpBackend,
  getAcpClient,
  cleanupOldConversation,
  checkWeeklyMemoryAuditTick: weeklyMemoryAuditor.checkWeeklyMemoryAuditTick,
  log,
});
if (loadConfig().memoryOnDemandTools === false) warmMemoryIndex(log);
scheduledTasks.startScheduledTasks();

let activeWs = null;
let activeWsSignature = "";
let reconnectTimer = null;
let wsConnecting = false;
const wsLiveness = createWsLivenessMonitor({ log });
let gatewayIpcServer = null;
let pendingRestartAfterTurn = null;
let restartInProgress = false;

function requestGatewayRestart(reason = "requested", delayMs = 0, notify = null) {
  if (restartInProgress) return false;
  const deferred = pendingRestartAfterTurn;
  if (deferred) {
    if (!notify) return false;
    // A manual command may arrive during a silent maintenance reservation.
    // Confirm the existing plan and leave its wait set and deadline alone.
    deferred.notice ??= Promise.resolve().then(() => notify("deferred"))
      .finally(() => { deferred.notice = null; });
    return deferred.notice;
  }
  restartInProgress = true;
  const start = () => {
    if (delayMs > 0) setTimeout(() => triggerDetachedGatewayRestart(reason), delayMs);
    else triggerDetachedGatewayRestart(reason);
    return true;
  };
  // IPC requests stay silent. Reserve synchronously before waiting for QQ.
  return notify ? Promise.resolve().then(() => notify("accepted")).then(start,start) : start();
}

function triggerDetachedGatewayRestart(reason) {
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
const resolveGatewayIpcSock = () => (
  typeof configMod.getGatewayIpcSock === "function"
    ? configMod.getGatewayIpcSock()
    : (process.env.HEPCAT_IPC_SOCK || path.join(botTempDir(), "hepcat-gateway-ipc.sock"))
);
const GATEWAY_IPC_SOCK = resolveGatewayIpcSock();

function cleanupGatewayResources() {
  const ws = activeWs;
  activeWs = null;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  closeOneBotSocket(ws);
  if (bgAcpIdleTimer) { clearTimeout(bgAcpIdleTimer); bgAcpIdleTimer = null; }
  try { bgAcpClient?.close(); } catch {}
  try { ownerAcpClient?.close(); } catch {}
  try { chatAcpClient?.close(); } catch {}
  try { memoryToolBridge?.close?.(); } catch {}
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

function closeOneBotSocket(ws) {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    try { ws.close(); } catch {}
  }
}

async function connectLoop() {
  if (wsConnecting || restartInProgress || (activeWs && activeWs.readyState !== WebSocket.CLOSED)) return;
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

    if (restartInProgress) return;

    activeWsSignature = wsTarget.toString();
    log(`Connecting OneBot WS: ${wsTarget.origin}${wsTarget.pathname}`);
    const ws = new WebSocket(activeWsSignature);
    activeWs = ws;

    let disconnected = false;
    const isCurrent = () => !disconnected && activeWs === ws;
    const liveness = typeof wsLiveness !== "undefined" ? wsLiveness : null;
    let wsGen = 0;
    let connectTimer = setTimeout(() => {
      if (!isCurrent() || ws.readyState === WebSocket.OPEN) return;
      scheduleReconnect("connect timeout");
      closeOneBotSocket(ws);
    }, 15000);

    const scheduleReconnect = (reason) => {
      if (disconnected) return;
      disconnected = true;
      liveness?.onClose(wsGen);
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (activeWs !== ws) return;
      activeWs = null;
      if (reconnectTimer || restartInProgress) return;
      log(`OneBot WS disconnected (${reason}). Reconnecting in ${reconnectDelayMs}ms...`);
      reconnectTimer = setTimeout(connectLoop, reconnectDelayMs);
      reconnectDelayMs = Math.min(30000, reconnectDelayMs * 2);
    };

    if (liveness) {
      wsGen = liveness.attach(ws, {
        onDead: (_gen, reason) => {
          if (!isCurrent()) return;
          scheduleReconnect(reason);
          queueMicrotask(() => closeOneBotSocket(ws));
        },
      });
    }

    ws.addEventListener("open", () => {
      if (!isCurrent()) return closeOneBotSocket(ws);
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      liveness?.onOpen(wsGen);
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
      if (!isCurrent()) return;
      try {
        const evt = JSON.parse(String(msg.data || ""));
        const frameRes = liveness?.onFrame(wsGen, evt);
        if (frameRes?.consumed) return;
        await handleOneBotEvent(evt);
      } catch {
        // Ignore malformed frames
      }
    });

    ws.addEventListener("close", (e) => scheduleReconnect(`code=${e.code}`));
    ws.addEventListener("error", (e) => {
      if (!isCurrent()) return;
      // Avoid calling ws.close() synchronously inside undici's error handler (can cause recursive failWebsocketConnection stack overflow)
      scheduleReconnect(e?.message ? `error:${e.message}` : "error");
      queueMicrotask(() => closeOneBotSocket(ws));
    });
  } finally {
    wsConnecting = false;
  }
}

// Hot-reload OneBot WS connection when user updates SnowLuma dir or manual OneBot URL/Token in panel
setInterval(() => {
  try {
    // Android suspend may delay monotonic timers. Recheck wall time on resume
    // and apply live chatIdleRotateMin reductions to already-armed alarms.
    const pollCfg = loadConfig();
    reapRevokedSessions(pollCfg);
    const now = Date.now();
    const pollIdleMs = resolveChatIdleMs(pollCfg);
    for (const alarm of idleAlarms.values()) {
      const dueAt = alarm.lastActiveAt ? alarm.lastActiveAt + pollIdleMs : alarm.at;
      if (alarm.timer && Math.min(alarm.at, dueAt) <= now) void alarm.check();
    }
    if (!wsConnecting && (!activeWs || activeWs.readyState === WebSocket.CLOSED) && !reconnectTimer) {
      log("OneBot WS watchdog: socket closed with no pending reconnect, reconnecting now...");
      connectLoop().catch((err) => log(`OneBot WS watchdog reconnect failed: ${err?.message || String(err)}`));
      return;
    }
    const conn = resolveOneBotConnection(pollCfg);
    const nextSig = buildWsTargetUrl(conn).toString();
    if (!wsConnecting && nextSig && activeWsSignature && nextSig !== activeWsSignature) {
      log(`OneBot WS config changed, reconnecting to ${conn.wsUrl}...`);
      reconnectDelayMs = 500;
      activeWsSignature = nextSig;
      const previous = activeWs;
      activeWs = null;
      closeOneBotSocket(previous);
      connectLoop().catch((err) => log(`OneBot reconnect failed: ${err?.message || String(err)}`));
      return;
    }
    if (!wsConnecting && activeWs && activeWs.readyState === WebSocket.OPEN) {
      wsLiveness.tick();
    }
  } catch {}
}, 15000);

function startGatewayControlIpc() {
  if (process.platform === "win32") return;
  const sockPath = resolveGatewayIpcSock();
  try {
    if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
  } catch {}
  const IPC_MAX_BODY_BYTES = 256 * 1024;
  const server = http.createServer(async (req, res) => {
    const urlPath = String(req.url || "").split("?")[0];
    const readBody = () => new Promise((resolve, reject) => {
      let bytes = 0;
      const chunks = [];
      let tooLarge = false;
      req.on("data", (c) => {
        if (tooLarge) return;
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        bytes += buf.length;
        if (bytes > IPC_MAX_BODY_BYTES) {
          tooLarge = true;
          reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => {
        if (tooLarge) return;
        const raw = Buffer.concat(chunks).toString("utf8");
        try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
      });
      req.on("error", () => {
        if (!tooLarge) resolve({});
      });
    });
    const sendJson = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === "GET" && urlPath === "/health") {
        return sendJson(200, {
          connected: activeWs?.readyState === 1, running: activeChatRuns.size,
          maintenance: Boolean(pendingRestartAfterTurn || restartInProgress),
        });
      }
      if (req.method === "POST" && urlPath === "/distill") {
        const body = await readBody();
        const out = await scheduledTasks.runDistillNow(loadConfig(), {
          force: body.force !== false,
          drainAll: Boolean(body.drainAll),
        });
        return sendJson(200, out);
      }
      if (req.method === "POST" && ["/mimic-evolve", "/mimic-card-evolve"].includes(urlPath)) {
        const body = await readBody();
        const run = urlPath === "/mimic-card-evolve" ? scheduledTasks.runMimicCardEvolveNow : scheduledTasks.runMimicEvolveNow;
        return sendJson(200, await run(loadConfig(), { force: body.force !== false }));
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
        if (restartInProgress || pendingRestartAfterTurn) return sendJson(200, { ok: true, mode: "already_requested" });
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
          requestGatewayRestart(reason, 500);
          return sendJson(200, { ok: true, mode: "immediate_500ms", reason });
        }
        const fallbackTimer = setTimeout(() => {
          if (pendingRestartAfterTurn) {
            const {notice} = pendingRestartAfterTurn;
            const r = pendingRestartAfterTurn.reason || reason;
            pendingRestartAfterTurn = null;
            log(`Deferred restart fallback timeout reached; restarting now (reason=${r})`);
            requestGatewayRestart(`${r}:fallback`, 0, notice ? () => notice : null);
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
      const code = err?.statusCode === 413 ? 413 : 500;
      if (!res.writableEnded) sendJson(code, { ok: false, reason: err?.message || String(err) });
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

{
  const bootCfg = loadConfig();
  const needMlDaemon = bootCfg.smartDebounceEnabled !== false
    || bootCfg.memoryEmbeddingSyncEnabled !== false
    || String(bootCfg.memoryAuditMode || "local").trim().toLowerCase() !== "cloud";
  if (needMlDaemon) ensureSharedMlDaemon().catch(() => {});
}
try { restoreIdleAlarms(); } catch { log("Could not restore ordinary session timers"); }
startGatewayControlIpc();
connectLoop();

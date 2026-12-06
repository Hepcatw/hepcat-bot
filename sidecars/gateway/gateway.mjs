import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getDataDir, loadConfig, resolveModelId, resolveOneBotConnection, saveConfig } from "../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../shared/md-to-plain.mjs";
import { downloadInboundImages } from "../../shared/media.mjs";
import {
  appendChatLog,
  deleteChatSession,
  forgetMemoriesByQuery,
  getChatSession,
  getRecentChatLog,
  getUserProfile,
  parseMemoryCommand,
  saveMemory,
  searchMemories,
  listMemories,
  setNoMemoryUser,
  upsertChatSession,
} from "../../shared/memory.mjs";
import {
  buildMessageSegments,
  extractEventTextAndMentions,
  getLoginInfo,
  getMsg,
  sendGroupMsg,
  sendPrivateMsg,
} from "../../shared/onebot.mjs";
import { sendFormattedQQMessage } from "../../shared/outbound.mjs";
import { getPersona } from "../../shared/personas.mjs";
import {
  auditWithDeepSeek,
  blockUser,
  checkInboundSafety,
  ensureLocalAuditProxy,
  isBlockedUser,
  isSafetyAuditReady,
  listBlockedUsers,
  unblockUser,
} from "../../shared/safety-guard.mjs";
import { getCatWorkspaceDir, syncCatWorkspace } from "../../shared/workspace.mjs";

const execFileAsync = promisify(execFile);

const MAX_SESSION_TURNS = 45;
const MAX_SESSION_IDLE_MS = 24 * 3600 * 1000;
const MAX_GROUP_BATCH_ITEMS = 8;
const MAX_MSG_CHARS = 180;

let selfId = "";
let reconnectDelayMs = 2000;
let lastOwnerActivityAt = Date.now();
let lastProactiveAt = 0;
const groupBuffers = new Map();
const groupTimers = new Map();
const chatQueues = new Map();
const chatAbortGen = new Map();
const convSeenLogIds = new Map(); // convId -> Set<chat_log.id>

function getSeenSet(convId) {
  if (!convId) return null;
  let set = convSeenLogIds.get(convId);
  if (!set) {
    set = new Set();
    convSeenLogIds.set(convId, set);
  }
  return set;
}

function collectRecentContextLines(chatKey, items, convId, ownerQQ = "", maxHistory = 10) {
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

    // Take up to previous 10 messages, skipping slash commands, blocked users, unsafe lines & image-only placeholders
    const lastTen = preceding
      .map((r) => ({
        ...r,
        _cleanText: String(r.text || "").replace(/\[图片\]/g, "").replace(/\s+/g, " ").trim(),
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
    const lines = unseen.map((r) => {
      const isBot = selfId && String(r.sender_id) === String(selfId);
      const isBoss = ownerQQ && String(r.sender_id) === String(ownerQQ);
      const roleTag = isBot ? "[我] " : (isBoss ? "[老大] " : "");
      return `  · ${roleTag}${r.sender_name || r.sender_id}: ${safeTruncate(r._cleanText, 120)}`;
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
  const next = prev.catch(() => {}).then(fn);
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

function registerRestrictedSession(convId) {
  if (!convId) return;
  try {
    const file = path.join(getDataDir(), "restricted-sessions.json");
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
  } catch {}
}

async function resolveExtraContext(items, cfg, { isGroup = false } = {}) {
  const blocks = [];
  const conn = resolveOneBotConnection(cfg);
  const allImages = [];
  const quotedLines = [];
  const seenReplyIds = new Set();

  for (const it of items) {
    const allowImagesForItem = !isGroup || Boolean(it.mentionedSelf);
    if (allowImagesForItem) {
      for (const img of it.images || []) {
        allImages.push(img);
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
          const qText = String(parsedQuoted.text || "").trim();
          const unsafeQuoted = (!isBossQuoted && qUid && isBlockedUser(qUid))
            || (qText && checkInboundSafety(qText).blocked);
          if (!unsafeQuoted) {
            if (qText) {
              const qName = String(quoted.sender?.card || quoted.sender?.nickname || qUid || "未知");
              const qWho = qUid ? `${qName}(${qUid})` : qName;
              quotedLines.push(`- ${qWho}: ${safeTruncate(qText, 300)}`);
            }
            if (allowImagesForItem) {
              for (const qImg of parsedQuoted.images || []) {
                allImages.push(qImg);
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
  if (allImages.length > 0) {
    try {
      const downloaded = await downloadInboundImages(allImages, conn, 3);
      if (downloaded.length > 0) {
        const imgLines = downloaded.map((d) => `- ${d.path}${d.summary ? ` (${d.summary})` : ""}`);
        blocks.push(`[IMAGES 对方发送了图片，请调用 read_file 查看以下本地图片后再回复]\n${imgLines.join("\n")}`);
      }
    } catch {}
  }
  return {
    extraContext: blocks.join("\n"),
    quotedText: quotedLines.join("\n"),
  };
}

async function dispatchToAntigravity(chatKey, buildPromptFn, relayTarget = null, { isRestricted = false } = {}) {
  const myGen = getChatGen(chatKey);
  return enqueueChat(chatKey, async () => {
    if (getChatGen(chatKey) !== myGen) return;
    const cfg = loadConfig();
    const model = resolveModelId(cfg);
    const persona = getPersona(cfg.activePersona || "default");
    try { syncCatWorkspace(persona); } catch {}
    const personaStamp = computePersonaStamp(persona);
    const existing = getChatSession(chatKey);

    const personaChanged = Boolean(existing?.personaId && existing.personaId !== personaStamp);
    const shouldRotate = !existing?.conversationId
      || existing.turnCount >= MAX_SESSION_TURNS
      || (Date.now() - existing.lastActiveAt) > MAX_SESSION_IDLE_MS;

    let convId = null;
    let prevMaxStep = -1;
    let sentPromptText = "";
    let pendingSeenLogIds = [];

    if (!shouldRotate) {
      const needPersona = existing.personaId !== personaStamp;
      const built = buildPromptFn({
        includePersona: needPersona,
        persona,
        personaUpdated: personaChanged,
        convId: existing.conversationId,
      });
      const promptText = typeof built === "string" ? built : built.text;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      sentPromptText = promptText;
      prevMaxStep = getTranscriptMaxStep(existing.conversationId);
      try {
        if (isRestricted) registerRestrictedSession(existing.conversationId);
        await runAgentApi(["send-message", "--as-user", `--model=${model}`, existing.conversationId, promptText]);
        upsertChatSession(chatKey, existing.conversationId, personaStamp, existing.turnCount + 1);
        convId = existing.conversationId;
        if (pendingSeenLogIds.length > 0) {
          const s = getSeenSet(convId);
          for (const lid of pendingSeenLogIds) s.add(lid);
        }
        log(`Forwarded to ${convId} (${chatKey}, turn=${existing.turnCount + 1}, model=${model}${personaChanged ? ", personaHotReload" : ""})`);
      } catch (err) {
        log(`send-message failed for ${existing.conversationId}, rotating:`, err?.message || String(err));
      }
    }

    if (!convId) {
      prevMaxStep = -1;
      const built = buildPromptFn({
        includePersona: true,
        persona,
        personaUpdated: false,
        convId: null,
      });
      const promptText = typeof built === "string" ? built : built.text;
      pendingSeenLogIds = typeof built === "string" ? [] : (built.seenLogIds || []);
      sentPromptText = promptText;
      const { stdout } = await runAgentApi(["new-conversation", `--model=${model}`, `--title=QQ ${chatKey}`, promptText]);
      convId = parseConversationId(stdout);
      if (convId) {
        if (existing?.conversationId && existing.conversationId !== convId) {
          cleanupOldConversation(existing.conversationId).catch(() => {});
        }
        if (isRestricted) registerRestrictedSession(convId);
        upsertChatSession(chatKey, convId, personaStamp, 1);
        if (pendingSeenLogIds.length > 0) {
          const s = getSeenSet(convId);
          for (const lid of pendingSeenLogIds) s.add(lid);
        }
        log(`Created conversation ${convId} for ${chatKey} (model=${model})`);
      } else {
        log(`Created conversation for ${chatKey} (ID not parsed from stdout: ${stdout.slice(0, 120)})`);
        return;
      }
    }

    if (!relayTarget) return;

    const reply = await waitForAssistantReply(convId, prevMaxStep, 90000, () => getChatGen(chatKey) !== myGen);
    if (reply.aborted) {
      log(`Aborted in-flight wait for ${chatKey} (${convId})`);
      return;
    }
    if (reply.timedOut) {
      log(`Reply timeout for ${chatKey} (${convId})`);
      return;
    }
    if (reply.alreadySentViaTool) {
      log(`Skipped relay for ${chatKey} (model already called qq_send_message)`);
      return;
    }
    const cleanReply = String(reply.text || "").trim();
    if (!cleanReply || cleanReply === "NO_REPLY" || /^NO_REPLY\b/.test(cleanReply)) {
      log(`Silent turn (NO_REPLY) for ${chatKey}`);
      return;
    }
    try {
      const res = await sendFormattedQQMessage({
        targetType: relayTarget.targetType,
        targetId: relayTarget.targetId,
        text: cleanReply,
        replyToMessageId: relayTarget.replyToMessageId,
        atUserId: relayTarget.atUserId,
        batchItems: relayTarget.batchItems || [],
      });
      if (res?.ok && !res.dryRun) {
        try {
          appendChatLog({
            chatKey,
            senderId: selfId || "bot",
            senderName: cfg.botName || "我",
            messageId: "",
            text: cleanReply.replace(/\|\|\|/g, " "),
          });
          // Mark bot's own just-sent reply as seen in convId so it isn't re-injected as history next turn
          const latest = getRecentChatLog(chatKey, 1);
          if (latest[0]?.id && convId) {
            getSeenSet(convId).add(latest[0].id);
          }
        } catch {}
      }
      log(`Relayed direct reply to ${chatKey} (sent=${res?.sentCount || 0}, dryRun=${Boolean(res?.dryRun)})`);
    } catch (err) {
      log(`Direct relay failed for ${chatKey}:`, err?.message || String(err));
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

function buildBridgePrompt({
  chatKey,
  targetType,
  targetId,
  isOwner,
  ownerQQ = "",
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

  const lines = [
    `[QQ_BRIDGE] ${chatKey} isOwner=${isOwner}`,
    ...personaBlock,
  ];

  // Inject up to 10 preceding chat messages (deduplicated against current batch and earlier turns)
  const { lines: recentLines, logIds: seenLogIds } = collectRecentContextLines(chatKey, items, convId, ownerQQ, 10);
  if (recentLines.length > 0) {
    lines.push("[RECENT_CONTEXT 触发前最近消息]", ...recentLines);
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
    lines.push(`- ${tag}${item.senderName}(${item.senderId}): ${safeTruncate(item.text, MAX_MSG_CHARS)}`);
  }

  if (extraContext) {
    lines.push(extraContext);
  }

  const profiles = [];
  for (const uid of speakerIds) {
    const prof = getUserProfile(uid);
    if (prof && (prof.impression || prof.relationship)) {
      profiles.push(`${prof.nickname || uid}:${[prof.relationship, prof.impression].filter(Boolean).join("/")}`);
    }
  }
  if (profiles.length > 0) {
    lines.push(`[PROFILES] ${profiles.join("; ")}`);
  }

  // Pre-fetch top relevant memories locally (zero extra LLM tool-call roundtrip)
  try {
    const memScopes = [...scopes];
    for (const uid of speakerIds) {
      const us = `user:${uid}`;
      if (!memScopes.includes(us)) memScopes.push(us);
    }
    const queryText = items.map((i) => i.text).join(" ").slice(0, 200);
    const mems = searchMemories({
      query: queryText,
      allowedScopes: memScopes,
      limit: 4,
      strictMatch: !includePersona,
      excludeDiary: true,
    });
    if (mems.length > 0) {
      const compact = mems.map((m) => `${m.subject ? m.subject + ":" : ""}${truncateText(m.content, 80)}`).join(" | ");
      lines.push(`[MEMORIES] ${compact}`);
    }
  } catch {}

  return { text: lines.join("\n"), seenLogIds };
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

async function handleOwnerSlashCommand(evt, text, cfg) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("/")) return false;
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const arg = parts.slice(1).join(" ").trim();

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
  if (cmd === "/blacklist") {
    const list = listBlockedUsers();
    if (list.length === 0) {
      await replyCommandOutput(evt, "当前安全黑名单为空。");
    } else {
      const lines = list.slice(0, 20).map((u) => `- ${u.userId} [${u.category}] (${u.hits || 1}次)`);
      await replyCommandOutput(evt, `安全黑名单（共 ${list.length} 人，解封请用 /unban <QQ>）：\n${lines.join("\n")}`);
    }
    return true;
  }
  if (cmd === "/unban" && arg) {
    const ok = unblockUser(arg);
    await replyCommandOutput(evt, ok ? `已解除 ${arg} 的黑名单限制。` : `黑名单里没有找到 ${arg}。`);
    return true;
  }
  if (cmd === "/model" && arg) {
    const [fam, lvl] = arg.split(/\s+/);
    const patch = { modelFamily: fam };
    if (lvl) patch.thinkingLevel = lvl;
    const updated = saveConfig({ ...cfg, ...patch });
    await replyCommandOutput(evt, `已切换模型为: ${updated.modelFamily} (${updated.thinkingLevel}) -> ${resolveModelId(updated)}`);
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
    const lines = memories.map((m) => {
      const subj = m.subject ? `${m.subject}: ` : "";
      const body = safeTruncate(String(m.content || "").replace(/\s+/g, " "), 55);
      return `#${m.id} [T${m.tier}|${m.scope}] ${subj}${body}`;
    });
    await replyCommandOutput(evt, `记忆列表（第 ${page}/${totalPages} 页，共 ${total} 条）：\n${lines.join("\n")}`);
    return true;
  }
  if (cmd === "/reset" || cmd === "/老吴") {
    const targetKey = evt.message_type === "group" && evt.group_id
      ? `group:${evt.group_id}`
      : `private:${evt.user_id}`;
    const oldConvId = getChatSession(targetKey)?.conversationId;
    const deleted = deleteChatSession(targetKey);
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
  const items = groupBuffers.get(groupId);
  groupBuffers.delete(groupId);
  if (!items || items.length === 0) return;

  const cfg = loadConfig();
  if (cfg.paused) return;
  const hasTrigger = !cfg.requireMentionInGroup || items.some(
    (m) => m.mentionedSelf || (cfg.botName && m.text.includes(cfg.botName)),
  );
  if (!hasTrigger) {
    const chimeInProb = Math.max(0, Math.min(100, Number(cfg.groupChimeInProbability) || 0));
    const chimeInHit = chimeInProb > 0 && (Math.random() * 100 < chimeInProb);
    if (!chimeInHit) {
      return;
    }
  }

  const trimmedItems = items
    .slice(-MAX_GROUP_BATCH_ITEMS)
    .filter((m) => {
      const isBossItem = cfg.ownerQQ && String(m.senderId) === String(cfg.ownerQQ);
      if (!isBossItem && isBlockedUser(m.senderId)) return false;
      if (checkInboundSafety(m.text).blocked) return false;
      return true;
    });
  if (trimmedItems.length === 0) return;
  if (trimmedItems.every((m) => !m.mentionedSelf && isNoiseOnlyMessage(m.text))) {
    return;
  }

  const chatKey = `group:${groupId}`;
  const isOwnerOnly = Boolean(cfg.ownerQQ && trimmedItems.every((m) => String(m.senderId) === cfg.ownerQQ));

  // Prefer explicit @mention over casual botName keyword match so casual mentions don't hijack quote targets
  const explicitMention = [...trimmedItems].reverse().find((m) => m.mentionedSelf);
  const lastTrigger = explicitMention
    || [...trimmedItems].reverse().find((m) => cfg.botName && m.text.includes(cfg.botName))
    || trimmedItems[trimmedItems.length - 1];
  const { extraContext, quotedText } = await resolveExtraContext(trimmedItems, cfg, { isGroup: true });

  // Layer 2: Optional DeepSeek / OpenAI-compatible semantic safety audit (includes quoted text) before touching Antigravity
  if (!isOwnerOnly && isSafetyAuditReady(cfg)) {
    const nonOwnerLines = trimmedItems
      .filter((m) => !cfg.ownerQQ || String(m.senderId) !== String(cfg.ownerQQ))
      .map((m) => `${m.senderName}(${m.senderId}): ${m.text}`)
      .join("\n");
    const auditInput = quotedText ? `${nonOwnerLines}\n[QUOTED]\n${quotedText}` : nonOwnerLines;
    const audit = await auditWithDeepSeek(auditInput, cfg);
    if (audit.blocked) {
      if (audit.category !== "audit_error") {
        for (const m of trimmedItems) {
          if (!cfg.ownerQQ || String(m.senderId) !== String(cfg.ownerQQ)) {
            blockUser(m.senderId, { category: audit.category, reason: audit.reason });
          }
        }
        // Reset active Antigravity session for this group to purge any poisoned context
        const oldSess = getChatSession(chatKey);
        if (oldSess?.conversationId) {
          cleanupOldConversation(oldSess.conversationId).catch(() => {});
          deleteChatSession(chatKey);
        }
      }
      log(`DeepSeek audit blocked ${chatKey} (category=${audit.category}, reason=${audit.reason})`);
      return;
    }
  }
  try {
    await dispatchToAntigravity(
      chatKey,
      ({ includePersona, persona, personaUpdated, convId }) =>
        buildBridgePrompt({
          chatKey,
          targetType: "group",
          targetId: groupId,
          isOwner: isOwnerOnly,
          ownerQQ: cfg.ownerQQ,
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
      { isRestricted: !isOwnerOnly },
    );
  } catch (err) {
    log(`Failed to dispatch group ${groupId}:`, err?.message || String(err));
  }
}

async function handleOneBotEvent(evt) {
  if (!evt || typeof evt !== "object") return;
  if (evt.self_id && !selfId) {
    selfId = String(evt.self_id);
  }

  if (evt.post_type === "notice" && evt.notice_type === "notify" && evt.sub_type === "poke") {
    if (selfId && String(evt.target_id) === selfId && evt.group_id) {
      const cfg = loadConfig();
      if (cfg.paused) return;
      const groupId = String(evt.group_id);
      if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(groupId)) return;
      const senderId = String(evt.user_id || "");
      if (selfId && senderId === selfId) return;
      if ((!cfg.ownerQQ || senderId !== cfg.ownerQQ) && isBlockedUser(senderId)) return;
      const list = groupBuffers.get(groupId) || [];
      list.push({
        messageId: "",
        senderId,
        senderName: senderId,
        text: "[戳了戳你]",
        mentionedSelf: true,
        replyToId: null,
      });
      groupBuffers.set(groupId, list);
      if (groupTimers.has(groupId)) clearTimeout(groupTimers.get(groupId));
      groupTimers.set(groupId, setTimeout(() => flushGroupBuffer(groupId), Math.max(500, cfg.groupDebounceMs || 3000)));
    }
    return;
  }

  if (evt.post_type !== "message") return;
  const senderId = String(evt.user_id || "");
  if (!senderId || (selfId && senderId === selfId)) return;

  const cfg = loadConfig();
  const senderName = String(evt.sender?.card || evt.sender?.nickname || senderId);
  const { text, mentionedSelf, replyToId, images } = extractEventTextAndMentions(evt, selfId);
  const isOwner = Boolean(cfg.ownerQQ && senderId === cfg.ownerQQ);
  if (isOwner) lastOwnerActivityAt = Date.now();

  if (!text) return;

  const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${senderId}`;
  const isDirect = evt.message_type === "private" || mentionedSelf || Boolean(cfg.botName && text.includes(cfg.botName));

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

  if (isOwner && await handleOwnerSlashCommand(evt, text, cfg)) {
    return;
  }

  if (cfg.paused) return;

  if (evt.message_type === "private") {
    if (!isOwner && !cfg.allowPrivateNonOwner) {
      return;
    }
    try {
      const privateItem = {
        messageId: evt.message_id ? String(evt.message_id) : "",
        senderId,
        senderName,
        text,
        mentionedSelf: true,
        replyToId,
        images,
      };
      const { extraContext, quotedText } = await resolveExtraContext([privateItem], cfg, { isGroup: false });
      if (!isOwner && isSafetyAuditReady(cfg)) {
        const auditInput = quotedText ? `${text}\n[QUOTED]\n${quotedText}` : text;
        const audit = await auditWithDeepSeek(auditInput, cfg);
        if (audit.blocked) {
          if (audit.category !== "audit_error") {
            blockUser(senderId, { category: audit.category, reason: audit.reason });
            const oldSess = getChatSession(chatKey);
            if (oldSess?.conversationId) {
              cleanupOldConversation(oldSess.conversationId).catch(() => {});
              deleteChatSession(chatKey);
            }
          }
          log(`DeepSeek audit blocked ${chatKey} (category=${audit.category}, reason=${audit.reason})`);
          return;
        }
      }
      await dispatchToAntigravity(
        chatKey,
        ({ includePersona, persona, personaUpdated, convId }) =>
          buildBridgePrompt({
            chatKey,
            targetType: "private",
            targetId: senderId,
            isOwner,
            ownerQQ: cfg.ownerQQ,
            items: [privateItem],
            includePersona,
            persona,
            personaUpdated,
            extraContext,
            convId,
          }),
        {
          targetType: "private",
          targetId: senderId,
        },
        { isRestricted: !isOwner },
      );
    } catch (err) {
      log(`Failed to dispatch private ${senderId}:`, err?.message || String(err));
    }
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
    const hour = new Date().getHours();
    if (isQuietHour(hour, Number(cfg.proactiveQuietStart ?? 23), Number(cfg.proactiveQuietEnd ?? 8))) {
      return;
    }
    const intervalMs = Math.max(10, Number(cfg.proactiveIntervalMin) || 60) * 60000;
    const now = Date.now();
    if (now - lastOwnerActivityAt < intervalMs || now - lastProactiveAt < intervalMs) {
      return;
    }
    lastProactiveAt = now;
    const chatKey = `private:${cfg.ownerQQ}`;
    await dispatchToAntigravity(
      chatKey,
      ({ includePersona, persona }) => [
        `[QQ_BRIDGE] ${chatKey} isOwner=true bot=${selfId || "?"} proactive=true scopes=global,user:${cfg.ownerQQ},private:${cfg.ownerQQ}`,
        "- [PROACTIVE] 老大有一段时间没说话了，结合记忆自然发一条问候或分享小事（不需要打扰则回复 NO_REPLY）。",
      ].join("\n"),
      {
        targetType: "private",
        targetId: cfg.ownerQQ,
      },
    );
  } catch (err) {
    log("Proactive tick error:", err?.message || String(err));
  }
}

setInterval(checkProactiveTick, 5 * 60 * 1000);

async function connectLoop() {
  const cfg = loadConfig();
  const conn = resolveOneBotConnection(cfg);
  try {
    const info = await getLoginInfo(conn);
    if (info?.user_id) selfId = String(info.user_id);
    log(`SnowLuma HTTP OK (botQQ=${selfId || "unknown"}, nickname=${info?.nickname || ""})`);
  } catch (err) {
    log(`SnowLuma HTTP probe pending (${err?.message || String(err)})`);
  }

  const wsTarget = new URL(conn.wsUrl);
  if (conn.wsToken && !wsTarget.searchParams.has("access_token")) {
    wsTarget.searchParams.set("access_token", conn.wsToken);
  }

  log(`Connecting OneBot WS: ${wsTarget.origin}${wsTarget.pathname}`);
  const ws = new WebSocket(wsTarget.toString());

  ws.addEventListener("open", () => {
    reconnectDelayMs = 2000;
    log("OneBot WebSocket connected.");
  });

  ws.addEventListener("message", async (msg) => {
    try {
      const evt = JSON.parse(String(msg.data || ""));
      await handleOneBotEvent(evt);
    } catch {
      // Ignore malformed frames
    }
  });

  const scheduleReconnect = (reason) => {
    log(`OneBot WS disconnected (${reason}). Reconnecting in ${reconnectDelayMs}ms...`);
    setTimeout(connectLoop, reconnectDelayMs);
    reconnectDelayMs = Math.min(30000, reconnectDelayMs * 2);
  };

  ws.addEventListener("close", (e) => scheduleReconnect(`code=${e.code}`));
  ws.addEventListener("error", () => {
    try { ws.close(); } catch {}
  });
}

ensureLocalAuditProxy(loadConfig()).then((ok) => {
  if (ok) log("Local safety audit proxy is ready.");
}).catch(() => {});

connectLoop();

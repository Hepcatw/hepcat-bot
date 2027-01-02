import {neuralAvailable} from "../../../shared/memcore/capabilities.mjs";
import {classifyIntroIntent, buildIntroContinuationQuery} from "../../../shared/memcore/intent.mjs";
import {verifyLocalDocuments} from "../../../shared/memcore/verifier.mjs";
import {rerankLocalPairs,extractContentTermsExcludingNames} from "../../../shared/memcore/index.mjs";
import {cleanField,prepareDocument} from "../../../shared/memcore/verify-input.mjs";
import {turnIntent,personQuestion} from "../../../shared/memcore/assembler.mjs";
// Recent context dedup, quote/forward/media extraction, and bridge prompt builder.
import { MAX_INLINE_AUDIO_BYTES, MAX_INLINE_VIDEO_BYTES } from "../../../shared/acp-client.mjs";
import { loadConfig, resolveOneBotConnection } from "../../../shared/config.mjs";
import { formatShanghaiNowLine } from "../../../shared/shanghai-time.mjs";
import { buildLayer2Revision, selectLayer2Cue } from "../../../shared/memory-layer2-cues.mjs";
import { groupOpeningInstructions } from "../../../shared/workspace.mjs";
import { truncateText as safeTruncate } from "../../../shared/md-to-plain.mjs";
import { downloadInboundAudios, downloadInboundImages, downloadInboundVideos } from "../../../shared/media.mjs";
import { readMimicStyleDelta } from "../../../shared/mimic.mjs";
import { conflictsWithEpisodes, getConversationContext, recentReplayRows } from "../../../shared/conversation-context.mjs";
import { memoryScopeAllowed } from "../../../shared/memory-access.mjs";
import { quoteAuthorRows } from "./affinity-evidence.mjs";
import { introCandidates, roomFactIdentity, prepareGroupWiki, resolveIntroTarget, applyIntroDecision, renderGroupWiki, allowGroupMemory, allowGroupRelation } from "../../../shared/group-wiki.mjs";
import {
  buildIdentityMap,
  conflictingNamesFor,
  formatBoundMemoryDoc,
  normalizePersonClause,
  projectMemoryBody,
  QQ_ID_RE,
} from "../../../shared/memory-identity.mjs";
import {
  getPromptImpression,
  getActiveBotId,
  getDb,
  getNoMemoryUserSet,
  getRecallRevision,getAppMeta,isCurrentFact,
  getRecentChatLog,
  getRecentGroupLogsForCrossSession,
  getPromptProfile,
  isSelfMemoryCandidate,
  listRecentBotGroupReplies,
  listRelations,
  searchMemoriesHybrid,
} from "../../../shared/memory.mjs";
import {
  buildCrossSessionBackdrop,
  selectCrossGroupReplies,
  showBirthday,
  stripLeadingMemoryTs, memoryPreview, hasSensitiveSecret,
  singleRecallTerm,
} from "../../../shared/memory-v2-helpers.mjs";
import {
  extractEventTextAndMentions,
  getForwardMsg,
  getMsg,
} from "../../../shared/onebot.mjs";
import { checkInboundSafety, getBlockedUserEntry, isBlockedUser } from "../../../shared/safety-guard.mjs";

// Maintenance invalidates rows independently of the chat and forget versions.
// Reject the pending context as a unit so partial wiki clauses, seen IDs and
// access counters cannot survive removal of their supporting evidence.
function evidenceChanged(rows,epoch) {
  const now=Date.now();
  const read=getAppMeta("memory_maintenance_epoch")!==epoch
    ? getDb().prepare("SELECT * FROM accessible_facts WHERE id=?") : null;
  const keys=["scope","content","status","obsolete","superseded_by","compressed_into",
    "valid_from","valid_until","speaker_qq","about_name","said_at"];
  for (const original of rows) {
    const row=read?read.get(original.id):original;
    if (!row || row.obsolete || row.superseded_by || row.compressed_into ||
        (!original._historical && !isCurrentFact(row,now))) return true;
    if (read && keys.some(k=>(row[k]??null)!==(original[k]??null))) return true;
  }
  return false;
}

export function createContextPromptBuilder(ctx) {
  const groupAnchors = new Map();
  const replyAnchors = new Map();
  const {
    getSelfId,
    isAcpBackend,
    resolveContextBudgets,
    isValidNameMention = null,
    convSeenLogIds,
    convSeenMemIds,
    convSeenProfiles,
    convSeenExtras,
    restartNotifiedChats,
    GATEWAY_STARTED_TIME_STR,
    MAX_RECENT_CONTEXT_LINES,
    MAX_MSG_CHARS,
    OWNER_MSG_CHARS,
  } = ctx;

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

  function getSeenExtraMap(convId) {
    if (!convId || !convSeenExtras) return null;
    let map = convSeenExtras.get(convId);
    if (!map) {
      map = new Map();
      convSeenExtras.set(convId, map);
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

  function collectRecentContextLines(chatKey, items, convId, ownerQQ = "", maxHistory = MAX_RECENT_CONTEXT_LINES, { includeMsgIdsTail = 0 } = {}) {
    try {
      if (maxHistory <= 0) return { lines: [], logIds: [] };
      const recent = recentReplayRows(getDb(), {
        chatKey, cfg: loadConfig(), selfId: getSelfId(), count: Math.max(30, maxHistory + 12),
      });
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
      const tailStartIdx = includeMsgIdsTail > 0 ? Math.max(0, unseen.length - includeMsgIdsTail) : unseen.length;
      // A clipped preview is seen for replay deduplication, but the unseen
      // suffix must remain available to the scheduled memory pass.
      const evidenceLogIds = [];
      const lines = unseen.map((r, idx) => {
        const sid = String(r.sender_id || "");
        const isBot = Boolean(r.is_bot) || sid === "bot" || (getSelfId() && sid === String(getSelfId()));
        const isBoss = ownerQQ && sid === String(ownerQQ);
        const roleTag = isBot ? "[我] " : (isBoss ? "[老大] " : "");
        const timeTag = formatRecentTimestamp(r.created_at, nowMs);
        const mid = !isBot && idx >= tailStartIdx && r.message_id ? `[msg=${r.message_id}] ` : "";
        const preview = safeTruncate(r._cleanText, 120);
        if (!isBot && preview === r._cleanText) evidenceLogIds.push(r.id);
        return `  · ${timeTag}${mid}${roleTag}${r.sender_name || r.sender_id}: ${preview}`;
      });

      const allTrackedIds = [...unseen.map((r) => r.id), ...currentBatchLogIds];
      return { lines, logIds: allTrackedIds, evidenceLogIds };
    } catch {
      return { lines: [], logIds: [] };
    }
  }

  async function extractForwardLines(conn, forwardId, maxNodes = 12, maxChars = 800, maxImages = 3, maxVideos = 1, maxAudios = 2) {
    try {
      const res = await getForwardMsg(conn, forwardId);
      const rawNodes = Array.isArray(res?.messages)
        ? res.messages
        : (Array.isArray(res?.message) ? res.message : (Array.isArray(res) ? res : []));
      if (rawNodes.length === 0) return { lines: [], images: [], videos: [], audios: [] };
      const lines = [];
      const images = [];
      const videos = [];
      const audios = [];
      let totalChars = 0;
      const excluded = getNoMemoryUserSet();
      for (let i = 0; i < rawNodes.length && lines.length < maxNodes; i++) {
        const node = rawNodes[i];
        const nd = node?.data && typeof node.data === "object" ? node.data : node;
        // Forwarded nodes are individually untrusted. Drop both their text and
        // their attachments before collecting any URLs. Never penalize a sender
        // on the basis of a possibly forged forward.
        const senderIds = [nd?.sender?.user_id, nd?.sender?.uin, nd?.user_id, nd?.uin,
          node?.sender?.user_id, node?.user_id, node?.uin].filter(Boolean).map(id => String(id).trim());
        if (senderIds.some(id => isBlockedUser(id) || excluded.has(id))) continue;
        const senderName = String(nd?.sender?.nickname || nd?.nickname || nd?.name || senderIds[0] || "群友")
          .replace(/\s+/g, " ").trim();
        if (checkInboundSafety(senderName).blocked) continue;
        const fakeEvt = Array.isArray(nd?.content)
          ? { message: nd.content }
          : (Array.isArray(nd?.message) ? { message: nd.message } : { raw_message: String(nd?.content || nd?.raw_message || nd?.message || "") });
        const parsed = extractEventTextAndMentions(fakeEvt, getSelfId());
        const lineText = String(parsed.text || "").replace(/\s+/g, " ").trim();
        if (checkInboundSafety(lineText).blocked) continue;
        // Extra safeguard: never expand our own DeepSeek safety audit alerts
        if (i === 0 && /^⚠️\s*DeepSeek\s*外审拦截/.test(lineText)) return { lines: [], images: [], videos: [], audios: [] };
        if (images.length < maxImages && Array.isArray(parsed.images)) {
          for (const img of parsed.images) {
            if (images.length >= maxImages) break;
            images.push({ ...img, _nodeAuthorUids: senderIds });
          }
        }
        if (videos.length < maxVideos && Array.isArray(parsed.videos)) {
          for (const vid of parsed.videos) {
            if (videos.length >= maxVideos) break;
            videos.push(vid);
          }
        }
        if (audios.length < maxAudios && Array.isArray(parsed.audios)) {
          for (const aud of parsed.audios) {
            if (audios.length >= maxAudios) break;
            audios.push(aud);
          }
        }
        if (!lineText) continue;
        const row = `  · ${senderName}: ${safeTruncate(lineText, 140)}`;
        if (totalChars + row.length > maxChars) break;
        lines.push(row);
        totalChars += row.length;
      }
      return { lines, images, videos, audios };
    } catch {
      return { lines: [], images: [], videos: [], audios: [] };
    }
  }

  // get_msg is keyed by message ID, not by room. An authenticated connection
  // may omit self_id. Missing room/sender evidence needs a unique visible row
  // from exactly this conversation and account, never another chat or :work.
  function verifiedQuoteSender(quoted, requested, chatKey, cfg, isGroup) {
    const live = String(getSelfId() || "");
    const bot = String(cfg.botQQ || live);
    const key = (isGroup ? /^group:(\d+)$/ : /^private:(\d+)(?::work)?$/).exec(chatKey);
    if (!key || !bot || (live && live !== bot)) return "";
    const id = String(requested);
    const optional = value => value == null || String(value) === "0" ? "" : String(value);
    const account = optional(quoted.self_id);
    const type = String(quoted.message_type || "");
    const room = optional(quoted.group_id);
    const target = optional(quoted.target_id);
    const peer = key[1];
    if ((account && account !== bot) || (quoted.message_id != null && String(quoted.message_id) !== id)
        || (type && type !== (isGroup ? "group" : "private"))
        || (room && (!isGroup || room !== peer))) return "";
    let uid = optional(quoted.sender?.user_id);
    const author = optional(quoted.user_id);
    if (uid && author && uid !== author) return "";
    uid ||= author;
    const db = getDb();
    if (!memoryScopeAllowed(chatKey)) return "";
    const rows = chatKey.endsWith(":work") ? [] : quoteAuthorRows(db, chatKey, bot, id);
    if (rows.length > 1 || (rows.length && !rows[0].memory_visible)) return "";
    const recorded = rows[0]?.is_bot ? bot : String(rows[0]?.sender_id || "");
    if (recorded && uid && recorded !== uid) return "";
    uid ||= recorded;
    if (!/^[1-9]\d*$/.test(uid)) return "";
    if (isGroup) return room || recorded ? uid : "";
    if (uid !== peer && uid !== bot) return "";
    if (target && target !== (uid === bot ? peer : bot)) return "";
    return recorded || (type && (uid === peer || target === peer)) ? uid : "";
  }

  function recordReplyAnchor({
    botId,
    chatKey,
    botMessageId,
    botLogId,
    triggerLogId,
    triggerMessageId = "",
    requesterId,
    subjectUid,
    firstDecision = null,
    createdAt = Date.now(),
  } = {}) {
    if (!botId || !chatKey || !botMessageId || !(Number(botLogId) > 0) || !(Number(triggerLogId) > 0) || !requesterId || !subjectUid) return;
    const key = `${String(botId)}/${String(chatKey)}/${String(botMessageId)}`;
    replyAnchors.delete(key);
    replyAnchors.set(key, {
      botLogId: Number(botLogId),
      triggerLogId: Number(triggerLogId),
      triggerMessageId: String(triggerMessageId || ""),
      requesterId: String(requesterId),
      subjectUid: String(subjectUid),
      firstDecision: firstDecision === "subject" || firstDecision === "none" ? firstDecision : null,
      createdAt: Number(createdAt) || Date.now(),
    });
    while (replyAnchors.size > 128) {
      replyAnchors.delete(replyAnchors.keys().next().value);
    }
  }

  function stripBotQuotedLines(text, selfId, botQQ) {
    const raw = String(text || "");
    if (!raw) return "";
    const botIds = new Set([selfId, botQQ].map((v) => String(v || "").trim()).filter(Boolean));
    if (!botIds.size) return raw;
    return raw
      .split("\n")
      .filter((line) => {
        const m = line.match(/^-\s*\[msg=[^\]]+\]\s*[^:：]*\((\d{5,15})\)\s*[:：]/);
        return !(m && botIds.has(m[1]));
      })
      .join("\n")
      .trim();
  }

  async function resolveExtraContext(items, cfg, { isGroup = false, isOwnerPrivate = false, chatKey = "", isCurrent = () => true, recallRequest = null } = {}) {
    const empty = () => ({extraContext:"", recallExtraContext:"", rawRecallExtraContext:"", quotedText:"", imagePaths:[], imageMeta:[], hasInboundImages:false, videoPaths:[], audioPaths:[]});
    const blocks = [];
    const recallBlocks = [];
    const rawRecallParts = [];
    const conn = resolveOneBotConnection(cfg);
    const allImages = [];
    const allVideos = [];
    const allAudios = [];
    const quotedLines = [];
    const forwardLines = [];
    const recallQuotedLines = [];
    const recallForwardLines = [];
    const fetchedReplies = new Map();
    const quotedTextSeen = new Set();
    const quotedRecallSeen = new Set();
    const quotedMediaSeen = new Set();
    const seenForwardIds = new Set();
    const seenRecallForwardIds = new Set();
    const botIds = new Set([getSelfId(), cfg?.botQQ].map((v) => String(v || "").trim()).filter(Boolean));
    const isolatedRequestSet = isGroup && recallRequest?.mode === "isolated"
      && Array.isArray(recallRequest.requestItems) && recallRequest.requestItems.length
      ? new Set(recallRequest.requestItems)
      : null;

    for (const it of items) {
      const isRecallSource = !isolatedRequestSet || isolatedRequestSet.has(it);
      const isNamedSelf = isGroup
        ? (typeof isValidNameMention === "function"
          ? isValidNameMention(chatKey.startsWith("group:") ? chatKey.slice(6) : "", [it], cfg)
          : Boolean(cfg.botName && String(it.text || "").includes(cfg.botName)))
        : Boolean(cfg.botName && String(it.text || "").includes(cfg.botName));
      const explicitlySummoned = !isGroup || Boolean(it.mentionedSelf) || Boolean(it.repliedToBot) || isNamedSelf;
      const allowRichForItem = explicitlySummoned
        || (cfg.requireMentionInGroup === false && it.directGroupReply === true);
      if (allowRichForItem) {
        for (const img of it.images || []) {
          allImages.push({
            ...img,
            _sourceMeta: {
              msgIds: [it.messageId].filter(Boolean).map(String),
              authorUids: [it.senderId].filter(Boolean).map(String),
              quoterUid: String(it.senderId || "").trim(),
              manualBlockedAllowed: false,
            },
          });
        }
        for (const vid of it.videos || []) {
          allVideos.push(vid);
        }
        for (const aud of it.audios || []) {
          allAudios.push(aud);
        }
        // Expand forward messages sent by others (never expand bot's own forwards)
        const isFromBot = botIds.has(String(it.senderId || "").trim());
        if (!isFromBot) {
          for (const fid of (it.forwardIds || []).slice(0, 1)) {
            if (!fid || seenForwardIds.has(fid)) continue;
            seenForwardIds.add(fid);
            if (!isCurrent()) return empty();
            const fw = await extractForwardLines(conn, fid);
            if (fw.lines.length > 0) {
              forwardLines.push(...fw.lines);
              if (isRecallSource && !seenRecallForwardIds.has(fid)) {
                seenRecallForwardIds.add(fid);
                recallForwardLines.push(...fw.lines);
                rawRecallParts.push(...fw.lines);
              }
            }
            if (fw.images.length > 0) {
              for (const fImg of fw.images) {
                allImages.push({
                  ...fImg,
                  _sourceMeta: {
                    msgIds: [it.messageId].filter(Boolean).map(String),
                    authorUids: [...new Set([it.senderId, ...(fImg._nodeAuthorUids || [])].filter(Boolean).map(String))],
                    quoterUid: String(it.senderId || "").trim(),
                    manualBlockedAllowed: false,
                  },
                });
              }
            }
            if (fw.videos.length > 0) allVideos.push(...fw.videos);
            if (fw.audios.length > 0) allAudios.push(...fw.audios);
          }
        }
      }
      const needQuoteText = Boolean(it.replyToId) && !quotedTextSeen.has(it.replyToId);
      const needQuoteRecall = Boolean(it.replyToId) && isRecallSource && !quotedRecallSeen.has(it.replyToId);
      const needQuoteMedia = Boolean(it.replyToId) && !quotedMediaSeen.has(it.replyToId);
      if (needQuoteText || needQuoteRecall || needQuoteMedia) {
        try {
          let quoted;
          if (fetchedReplies.has(it.replyToId)) {
            quoted = fetchedReplies.get(it.replyToId);
          } else {
            if (!isCurrent()) return empty();
            quoted = await getMsg(conn, it.replyToId);
            if (!isCurrent()) return empty();
            fetchedReplies.set(it.replyToId, quoted || null);
          }
          if (quoted) {
            const qUid = verifiedQuoteSender(quoted, it.replyToId, chatKey, cfg, isGroup);
            if (!qUid) continue;
            const parsedQuoted = extractEventTextAndMentions(quoted, getSelfId());
            const rawQText = String(parsedQuoted.text || "").trim();
            const qText = allowRichForItem
              ? rawQText
              : rawQText.replace(/\[(?:图片|视频|语音)(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
            const isAuditAlertQuoted = /^⚠️\s*DeepSeek\s*外审拦截/.test(qText);
            const textUnsafe = isAuditAlertQuoted
              || Boolean(rawQText && checkInboundSafety(rawQText).blocked);
            const senderBlocked = isBlockedUser(qUid, { fresh: true });
            const senderNoMem = getNoMemoryUserSet().has(qUid);
            // Text, media and forwarded nodes share the same sender policy.
            const unsafeQuoted = textUnsafe || senderBlocked || senderNoMem;
            const isBotQuoted = botIds.has(String(qUid || "").trim());
            if (!unsafeQuoted) {
              if (qText && !quotedTextSeen.has(it.replyToId)) {
                quotedTextSeen.add(it.replyToId);
                const qName = String(quoted.sender?.card || quoted.sender?.nickname || qUid || "未知");
                const qWho = qUid ? `${qName}(${qUid})` : qName;
                quotedLines.push(`- [msg=${it.replyToId}] ${qWho}: ${safeTruncate(qText, 300)}`);
              }
              // Keep trusted human quotes for recall relevance, but never feed bot-authored
              // text or bystander quotes into memory retrieval or target extraction.
              if (qText && isRecallSource && !isBotQuoted && !quotedRecallSeen.has(it.replyToId)) {
                quotedRecallSeen.add(it.replyToId);
                const qName = String(quoted.sender?.card || quoted.sender?.nickname || qUid || "未知");
                const qWho = qUid ? `${qName}(${qUid})` : qName;
                recallQuotedLines.push(`- [msg=${it.replyToId}] ${qWho}: ${safeTruncate(qText, 300)}`);
                rawRecallParts.push(rawQText);
              }
              if (allowRichForItem && !quotedMediaSeen.has(it.replyToId)) {
                quotedMediaSeen.add(it.replyToId);
                for (const qImg of parsedQuoted.images || []) {
                  allImages.push({
                    ...qImg,
                    _sourceMeta: {
                      msgIds: [it.replyToId, it.messageId].filter(Boolean).map(String),
                      authorUids: [qUid].filter(Boolean).map(String),
                      quoterUid: String(it.senderId || "").trim(),
                      manualBlockedAllowed: false,
                    },
                  });
                }
                for (const qVid of parsedQuoted.videos || []) {
                  allVideos.push(qVid);
                }
                for (const qAud of parsedQuoted.audios || []) {
                  allAudios.push(qAud);
                }
                // Only expand quoted forward if it was NOT sent by the bot itself or a manually blocked user
                if (!isBotQuoted) {
                  for (const fid of (parsedQuoted.forwardIds || []).slice(0, 1)) {
                    if (!fid || seenForwardIds.has(fid)) continue;
                    seenForwardIds.add(fid);
                    if (!isCurrent()) return empty();
                    const fw = await extractForwardLines(conn, fid);
                    if (fw.lines.length > 0) {
                      forwardLines.push(...fw.lines);
                      if (isRecallSource && !seenRecallForwardIds.has(fid)) {
                        seenRecallForwardIds.add(fid);
                        recallForwardLines.push(...fw.lines);
                        rawRecallParts.push(...fw.lines);
                      }
                    }
                    for (const fImg of fw.images) {
                      if (allImages.length >= 3) break;
                      allImages.push({
                        ...fImg,
                        _sourceMeta: {
                          msgIds: [it.replyToId, it.messageId].filter(Boolean).map(String),
                          authorUids: [...new Set([qUid, ...(fImg._nodeAuthorUids || [])].filter(Boolean).map(String))],
                          quoterUid: String(it.senderId || "").trim(),
                          manualBlockedAllowed: false,
                        },
                      });
                    }
                    for (const fVid of fw.videos) {
                      if (allVideos.length >= 1) break;
                      allVideos.push(fVid);
                    }
                    for (const fAud of fw.audios) {
                      if (allAudios.length >= 2) break;
                      allAudios.push(fAud);
                    }
                  }
                }
              }
            } else if (!textUnsafe && explicitlySummoned && senderBlocked && !quotedMediaSeen.has(it.replyToId)) {
              // Narrow exception: when any non-blocked user (owner or group member)
              // explicitly summons the bot while quoting a manually-blocked account
              // (category === "manual" only, e.g. a group video-parser bot; never safety
              // blocks and never explicit no_memory_users opt-outs), allow reading only
              // its quoted images/videos — never text, audio, forwards, or memory ingestion.
              const ownerStr = String(cfg.ownerQQ || "").trim();
              const quoterId = String(it.senderId || "").trim();
              const quoterAllowed = Boolean(quoterId) && (
                (ownerStr && quoterId === ownerStr)
                || !isBlockedUser(quoterId, { fresh: true })
              );
              if (quoterAllowed) {
                let manualOnly = false;
                let explicitOptOut = true;
                try {
                  const entry = getBlockedUserEntry(qUid, { fresh: true });
                  manualOnly = Boolean(entry && entry.category === "manual");
                  explicitOptOut = Boolean(
                    getDb().prepare("SELECT 1 FROM no_memory_users WHERE user_id = ? LIMIT 1").get(String(qUid)),
                  );
                } catch {
                  manualOnly = false;
                  explicitOptOut = true;
                }
                if (manualOnly && !explicitOptOut) {
                  quotedMediaSeen.add(it.replyToId);
                  for (const qImg of parsedQuoted.images || []) {
                    allImages.push({
                      ...qImg,
                      _sourceMeta: {
                        msgIds: [it.replyToId, it.messageId].filter(Boolean).map(String),
                        authorUids: [qUid].filter(Boolean).map(String),
                        quoterUid: String(it.senderId || "").trim(),
                        manualBlockedAllowed: true,
                      },
                    });
                  }
                  for (const qVid of parsedQuoted.videos || []) {
                    allVideos.push(qVid);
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
    if (recallQuotedLines.length > 0) {
      recallBlocks.push(`[QUOTED 被引用的原消息]\n${recallQuotedLines.join("\n")}`);
    }
    if (recallForwardLines.length > 0) {
      recallBlocks.push(`[FORWARD_MSG 合并转发内容]\n${recallForwardLines.join("\n")}`);
    }
    let imagePaths = [];
    let imageMeta = [];
    if (allImages.length > 0) {
      if (!isCurrent()) return empty();
      try {
        const downloaded = await downloadInboundImages(allImages, conn, 6);
        if (downloaded.length > 0) {
          imagePaths = downloaded.map((d) => d.path).filter(Boolean);
          imageMeta = downloaded
            .filter((d) => d?.path)
            .map((d) => ({ path: d.path, ...(d.sourceMeta || {}) }));
        }
      } catch {}
    }
    let videoPaths = [];
    if (allVideos.length > 0) {
      if (!isCurrent()) return empty();
      const maxDownloadBytes = isOwnerPrivate ? 30 * 1024 * 1024 : MAX_INLINE_VIDEO_BYTES;
      const maxInlineBytes = MAX_INLINE_VIDEO_BYTES;
      const maxGroupDurationSec = 60;
      try {
        const downloadedVideos = await downloadInboundVideos(allVideos, conn, { maxCount: 1, maxBytes: maxDownloadBytes });
        if (downloadedVideos.length > 0) {
          const useAcp = isAcpBackend(cfg);
          const inlineMeta = [];
          const fallbackLines = [];
          let skippedTooLong = false;
          for (const v of downloadedVideos) {
            const sizeLabel = v.sizeBytes >= 1024 * 1024
              ? `${(v.sizeBytes / (1024 * 1024)).toFixed(1)}MB`
              : `${Math.max(1, Math.round(v.sizeBytes / 1024))}KB`;
            const meta = [v.fileName, sizeLabel, v.durationSec ? `${v.durationSec}s` : ""].filter(Boolean).join(", ");
            if (!isOwnerPrivate && v.durationSec && v.durationSec > maxGroupDurationSec) {
              skippedTooLong = true;
              continue;
            }
            if (useAcp && v.path && v.sizeBytes > 0 && v.sizeBytes <= maxInlineBytes) {
              videoPaths.push(v.path);
              inlineMeta.push(meta || v.fileName || "video");
            } else if (isOwnerPrivate && v.path) {
              fallbackLines.push(`- ${v.path}${meta ? ` (${meta})` : ""}`);
            }
          }
          if (fallbackLines.length > 0) {
            blocks.push(`[VIDEOS 请 read_file 查看]\n${fallbackLines.join("\n")}`);
          }
          if (!isOwnerPrivate && inlineMeta.length === 0 && skippedTooLong) {
            blocks.push(`[VIDEOS 对方发送了视频，但时长超过群聊 ${maxGroupDurationSec} 秒上限，未读取]`);
          }
        } else if (isOwnerPrivate) {
          blocks.push("[VIDEOS 对方发送了视频，但下载失败或超过 30MB 上限，未能保存到本地]");
        } else {
          blocks.push("[VIDEOS 对方发送了视频，但下载失败或超过群聊 12MB 上限，未读取]");
        }
      } catch {}
    }
    let audioPaths = [];
    if (allAudios.length > 0) {
      if (!isCurrent()) return empty();
      const maxDownloadBytes = isOwnerPrivate ? 10 * 1024 * 1024 : MAX_INLINE_AUDIO_BYTES;
      const maxInlineBytes = MAX_INLINE_AUDIO_BYTES;
      const maxGroupDurationSec = 60;
      try {
        const downloadedAudios = await downloadInboundAudios(allAudios, conn, { maxCount: 2, maxBytes: maxDownloadBytes });
        if (downloadedAudios.length > 0) {
          const useAcp = isAcpBackend(cfg);
          const inlineMeta = [];
          const fallbackLines = [];
          let skippedTooLong = false;
          for (const a of downloadedAudios) {
            const sizeLabel = a.sizeBytes >= 1024 * 1024
              ? `${(a.sizeBytes / (1024 * 1024)).toFixed(1)}MB`
              : `${Math.max(1, Math.round(a.sizeBytes / 1024))}KB`;
            const meta = [sizeLabel, a.durationSec ? `${a.durationSec}s` : ""].filter(Boolean).join(", ");
            if (!isOwnerPrivate && a.durationSec && a.durationSec > maxGroupDurationSec) {
              skippedTooLong = true;
              continue;
            }
            if (useAcp && a.path && a.sizeBytes > 0 && a.sizeBytes <= maxInlineBytes) {
              audioPaths.push(a.path);
              inlineMeta.push(meta || "voice");
            } else if (isOwnerPrivate && a.path) {
              fallbackLines.push(`- ${a.path}${meta ? ` (${meta})` : ""}`);
            }
          }
          if (fallbackLines.length > 0) {
            blocks.push(`[AUDIOS 请 read_file 收听]\n${fallbackLines.join("\n")}`);
          }
          if (!isOwnerPrivate && inlineMeta.length === 0 && skippedTooLong) {
            blocks.push(`[AUDIOS 对方发送了语音，但时长超过群聊 ${maxGroupDurationSec} 秒上限，未读取]`);
          }
        } else {
          blocks.push("[AUDIOS 对方发送了语音，但拉取或转码失败，未能听清]");
        }
      } catch {}
    }
    return {
      extraContext: blocks.join("\n"),
      recallExtraContext: recallBlocks.join("\n"),
      rawRecallExtraContext: rawRecallParts.join("\n"),
      quotedText: [...quotedLines, ...forwardLines].join("\n"),
      imagePaths,
      imageMeta,
      hasInboundImages: allImages.length > 0,
      videoPaths,
      audioPaths,
    };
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

  function conversation(chatKey, items, cfg, blockedMemory, ownerQQ, mode, episodeTargets=[], queryItems=null) {
    const senders = new Map();
    const allowed = row => {
      const id = String(row.sender_id);
      if (!senders.has(id)) {
        senders.set(id, !blockedMemory.has(id) && (id === String(ownerQQ) || !isBlockedUser(id)));
      }
      return senders.get(id) && !checkInboundSafety(row.text).blocked;
    };
    return getConversationContext(getDb(), { chatKey, items, cfg, selfId: getSelfId(), allowed, mode, episodeTargets, queryItems });
  }

  function currentStatements(text,context,uid) {
    // Preserve independent sentences. Do not split commas, qualifications
    // or a correction that depends on the beginning of its sentence.
    return String(text || "").split(/(?<=[。；;！!\n])/u)
      .filter(s=>!conflictsWithEpisodes(context,s,uid)).join("").trim();
  }

  function validImpression(chatKey, context, uid) {
    const imp = getPromptImpression(chatKey);
    if (!imp) return null;
    const filtered={...imp};
    for(const field of ["vibe","topics","impression","short_term"]) filtered[field]=currentStatements(imp[field],context,uid);
    return filtered;
  }

  function shortTermLine(imp, cfg, now) {
    if (!cfg.memoryShortTermEnabled || !imp?.short_term) return "";
    const hours = Math.max(0.5, Math.min(24, Number(cfg.memoryShortTermHours) || 2));
    if (imp.short_term_through && now - Number(imp.short_term_through) > hours * 3600_000 * 3) return "";
    return `[SHORT_TERM] ${imp.short_term}`;
  }

  function buildProactiveContext(chatKey, convId, now = Date.now()) {
    const cfg = loadConfig();
    const owner = String(cfg.ownerQQ || "");
    const blocked = getNoMemoryUserSet();
    if (!owner || chatKey !== "private:" + owner || blocked.has(owner)) {
      return { lines: [], seenLogIds: [] };
    }
    const context = conversation(chatKey, [{ senderId: owner, text: "" }], cfg, blocked, owner, "ambient");
    const recent = collectRecentContextLines(chatKey, [], convId, owner, resolveContextBudgets(cfg).maxRecentContextLines);
    const lines = [];
    if (recent.lines.length) lines.push("[RECENT]", ...recent.lines);
    if (context.summary) lines.push(context.summary);
    const shortTerm = shortTermLine(validImpression(chatKey, context, owner), cfg, now);
    if (shortTerm) lines.push(shortTerm);
    return { lines, seenLogIds: recent.logIds };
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
    recallExtraContext = undefined,
    rawRecallExtraContext = undefined,
    recallRequest = null,
    convId = null,
    turnMode = "chat",
    memoryToolsAttached = false,
    layer2TurnId = "",
  }) {
    const privateChat = targetType === "private";
    const isWorkMode = privateChat && String(chatKey || "").endsWith(":work");
    const scopes = privateChat
      ? ["global", `user:${targetId}`, chatKey]
      : ["global", chatKey];
    const blockedMemory = isWorkMode ? new Set() : getNoMemoryUserSet();
    const optedOut = !memoryScopeAllowed(chatKey) || (privateChat && blockedMemory.has(String(targetId)));
    const hasOptOut = optedOut || items.some(item => blockedMemory.has(String(item.senderId)));

    const personaBlock = personaUpdated && persona
      ? [`[PERSONA_UPDATED: 已更新人设为「${persona.name}」，请按系统提示词中的最新人设回复]`]
      : [];

    const currentCfg = loadConfig();
    const budgets = resolveContextBudgets(currentCfg);

    const onDemandMemory = Boolean(
      memoryToolsAttached && !isWorkMode && !optedOut && currentCfg.memoryOnDemandTools !== false,
    );
    const lines = [
      `[QQ_BRIDGE] ${chatKey} isOwner=${isOwner}`,
      ...(onDemandMemory ? [`[NOW] ${formatShanghaiNowLine()}`] : []),
      ...personaBlock,
    ];
    if (!isWorkMode && isOwner && privateChat && !restartNotifiedChats.has(chatKey)) {
      lines.push(`[GATEWAY_RESTARTED at ${GATEWAY_STARTED_TIME_STR}]`);
    }

    // Work continuity belongs to the current ACP session. Never replay archived work or social context.
    const isFirstTurn = !convId || Boolean(includePersona);
    if (targetType === "group" && isFirstTurn) lines.push(groupOpeningInstructions(persona));
    if (onDemandMemory && isFirstTurn) {
      lines.push(
        "[MEMORY_TOOLS] 需要回忆某人资料时调 memory_query_person（问“是谁”用 purpose=\"identity”，问“总结/介绍”用 purpose=\"intro\"）；" +
        "查今天上午/昨天/指定日期聊了什么调 memory_query_by_date（timeSpec 传 {date:\"YYYY-MM-DD\",dayPart?} 或 {unit:\"day\",offset:-1,dayPart?}，勿传空对象或自然语言）；" +
        "查某件事/考试/聚餐时间调 memory_query_event；核对原文ID调 memory_query_evidence。普通打招呼或闲聊无需调用。",
      );
    }
    // ACP keeps its own conversation between turns. Rebuild from the local
    // ledger only for a new conversation, then send just unseen messages.
    if (isFirstTurn && !isWorkMode && currentCfg.mimicStyleEnabled !== false && currentCfg.mimicUserQQ) {
      const style = readMimicStyleDelta(currentCfg);
      if (style) lines.push("[风格补充]", style);
    }
    const chime = turnMode === "chime_in";
    const requestItems = targetType === "group" && Array.isArray(recallRequest?.requestItems) && recallRequest.requestItems.length
      ? recallRequest.requestItems
      : items;
    const effectiveRecallExtra = recallExtraContext !== undefined
      ? String(recallExtraContext || "")
      : stripBotQuotedLines(extraContext, getSelfId(), currentCfg.botQQ);
    const rawRecallExtraForSafety = rawRecallExtraContext !== undefined
      ? String(rawRecallExtraContext || "")
      : String(extraContext || "");
    const hasSensitiveInput = items.some((i) => hasSensitiveSecret(i.text))
      || hasSensitiveSecret(rawRecallExtraForSafety);
    const recallAllowed = !onDemandMemory && !hasOptOut && !hasSensitiveInput && budgets.maxMemoriesPerTurn > 0;
    const recallTurn=turnIntent(requestItems,currentCfg).mode!=="SKIP";
    let groupPlan = targetType === "group" && recallAllowed && chatKey === "group:"+targetId
      ? prepareGroupWiki({db:getDb(),chatKey,items,cfg:currentCfg,selfId:getSelfId(),
          ownerQQ,blocked:blockedMemory,anchors:groupAnchors,replyAnchors,recallRequest}) : null;
    let context = !isWorkMode && !optedOut
      ? conversation(chatKey, items, currentCfg, blockedMemory, ownerQQ,
          chime ? "ambient" : isFirstTurn ? "full" : "summary", groupPlan?.episodeIds, requestItems)
      : null;
    const baseRecentLimit = isFirstTurn ? budgets.firstTurnRecentContextLines : budgets.maxRecentContextLines;
    const recentLimit = turnMode === "chime_in" && baseRecentLimit > 0 ? Math.max(baseRecentLimit, 16) : baseRecentLimit;
    let seenLogIds = [];
    const evidenceLogIds = [];
    if (context && isFirstTurn && !chime) {
      // Include intentionally omitted or stale rows in the seen set to avoid
      // bringing them back on the second turn via the original recent feed.
      seenLogIds = getRecentChatLog(chatKey, Math.max(30, budgets.maxRecentContextLines + 12)).map(r => r.id);
      // The working window limits complete turns. The first-turn feed has
      // its own line and character ceilings, always favouring the latest.
      const restored=[];
      const count=Math.max(0,Math.min(40,Math.floor(Number(recentLimit) || 0)));
      const width=Math.max(40,Math.min(1000,Number(budgets.maxMsgChars)||120));
      let left=4096;
      for (let i=context.history.length-1; i>=0 && restored.length<count; i--) {
        const {role,content}=context.history[i];
        const tag=role==="assistant" ? "我: " : privateChat ? "对方: " : "";
        const text=safeTruncate(content,width);
        const line=tag+text+(text.length<content.length ? "…" : "");
        if (line.length+1>left) break;
        restored.unshift({role,content:line.slice(tag.length),line});
        left-=line.length+1;
      }
      if (restored.length) lines.push("[RECENT]", ...restored.map(r=>r.line));
      context.history=restored.map(({role,content})=>({role,content}));
    } else if (!isWorkMode && !optedOut && recentLimit > 0) {
      const recentRes = collectRecentContextLines(
        chatKey,
        items,
        convId,
        ownerQQ,
        recentLimit,
        { includeMsgIdsTail: turnMode === "chime_in" ? 8 : 0 },
      );
      seenLogIds = recentRes.logIds;
      evidenceLogIds.push(...(recentRes.evidenceLogIds || []));
      if (recentRes.lines.length > 0) {
        lines.push("[RECENT]", ...recentRes.lines);
      }
    }

    const turnStart=lines.length;
    if (targetType === "group") {
      if (turnMode === "chime_in") {
        lines.push("[SCENE: 潜水插话]");
      } else if (turnMode === "follow_up") {
        lines.push("[SCENE: 余温接话]");
      } else if (turnMode === "name_mention") {
        lines.push("[SCENE: 提及名字]");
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
        || Boolean(item.mentionedSelf) || Boolean(item.repliedToBot)
        || (currentCfg.requireMentionInGroup === false && item.directGroupReply === true)
        || (typeof isValidNameMention === "function"
          ? isValidNameMention(targetId, [item], { ...currentCfg, botName: botName || currentCfg.botName })
          : Boolean(botName && String(item.text || "").includes(botName)));
      // Owner instructions carry code and file context; truncating them breaks coding requests.
      const msgLimit = isOwner ? OWNER_MSG_CHARS : (isDirectItem ? budgets.maxDirectMsgChars : budgets.maxMsgChars);
      const sentText = safeTruncate(item.text, msgLimit);
      if (!isWorkMode && item.logId > 0 && sentText && sentText === item.text) {
        evidenceLogIds.push(Number(item.logId));
      }
      lines.push(`- ${tag}${item.senderName}(${item.senderId}): ${sentText}`);
    }

    if (isWorkMode) {
      if (extraContext) lines.push(extraContext);
      return { text: lines.join("\n"), seenLogIds: [], seenMemIds: [], seenProfiles: [],
        seenExtras: [], touchMeta: null, pendingReplyAnchor: null, history: [] };
    }

    const current=lines.splice(turnStart);
    if (extraContext) lines.push(extraContext);
    const renderTurn=()=>[...lines,...(lines.length>turnStart ? ["[CURRENT]"] : []),...current].join("\n");
    const profiles = [];
    let visibleWiki = "";
    let privateSources = [];
    const sourceIds = new Set(), sourceScopes = new Set();
    const displayed = new Map();
    const seenProfiles = [];
    const seenExtras = [];
    const seenProfileMap = convId ? getSeenProfileMap(convId) : null;
    const seenExtraMap = convId ? getSeenExtraMap(convId) : null;
    const pushExtraDedup = (key, line) => {
      if (!line) return;
      if (seenExtraMap && seenExtraMap.get(key) === line) return;
      lines.push(line);
      seenExtras.push([key, line]);
    };
    pushExtraDedup("episode", context?.summary);
    const wikiIndex = lines.length;
    if (groupPlan) Object.assign(groupPlan,{context,seen:seenProfileMap});
    const groupMentions = groupPlan?.avoid || null;
    const recallKey = groupPlan ? chatKey : "";
    const initialRevision = getRecallRevision(recallKey);
    const versionStale = () => getRecallRevision(recallKey) !== initialRevision;
    const staleTurn=()=>({text:current.join("\n"),seenLogIds:[],seenMemIds:[],seenProfiles:[],seenExtras:[],touchMeta:null,pendingReplyAnchor:null,history:[]});
    const seenMemSet = convId ? getSeenMemSet(convId) : null;
    let wiki = null;
    let privateProfileObj = null;
    if (onDemandMemory) {
      // Fix Codex Round 5 #1 & #2: use real chatKey + user:U revision (never empty recallKey),
      // return top-level sourceIds/sourceScopes aligned with gateway.mjs bindPromptSources,
      // and run Layer 2 (private DM live inject; public group shadow-only).
      const revUid = privateChat ? String(targetId || "") : "";
      const revBefore = buildLayer2Revision(chatKey, revUid);
      const cue = selectLayer2Cue({
        db: getDb(),
        cfg: currentCfg,
        botId: getActiveBotId(),
        chatKey,
        targetType,
        targetId,
        items,
        requestItems,
        ownerQQ,
        blockedMemory,
        isWorkMode,
        isBackground: false,
        turnMode,
        context,
        convId,
        sessionGen: convId || "cold",
        seenExtraMap,
        turnId: layer2TurnId,
      });
      const revAfter = buildLayer2Revision(chatKey, revUid);
      let layer2CueMeta = null;
      const onDemandSourceIds = [];
      const onDemandSourceScopes = [];
      if (revAfter === revBefore && cue.status === "selected" && cue.meta) {
        layer2CueMeta = cue.meta;
        if (cue.mode === "inject" && cue.text) {
          lines.push(cue.text);
          seenExtras.push([cue.meta.seenKey, cue.meta.fingerprint]);
          if (cue.meta.speakerId) onDemandSourceIds.push(cue.meta.speakerId);
          if (cue.meta.scope) onDemandSourceScopes.push(cue.meta.scope);
        }
      }
      return {
        text: renderTurn(),
        seenLogIds,
        evidenceLogIds,
        seenMemIds: [],
        seenProfiles: [],
        seenExtras,
        touchMeta: null,
        pendingReplyAnchor: null,
        groupMentions: null,
        sourceIds: onDemandSourceIds,
        sourceScopes: onDemandSourceScopes,
        layer2CueMeta,
        history: context?.history || [],
        memoryToolMode: "ondemand",
      };
    }
    // Only a subject's own private chat can receive their full personal card.
    for (const uid of speakerIds) {
      if (optedOut || !privateChat || String(uid) !== String(targetId) || blockedMemory.has(String(uid))) continue;
      const prof = getPromptProfile(uid, {includeWikiSources:true});
      if (prof) privateProfileObj = prof;
      const rawProfile = String(prof?.wiki_card || prof?.impression || "").trim();
      const summaryText = currentStatements(rawProfile,context,uid);
      if (prof && (summaryText || prof.relationship || prof.alias || prof.style || prof.persona || prof.handle || prof.birthday || prof.is_automated)) {
        const bdShown = prof.birthday ? showBirthday(prof.birthday) : "";
        const parts = [
          prof.is_automated ? "自动播报机器人" : "",
          prof.relationship,
          prof.alias && !conflictsWithEpisodes(context, "别称:"+prof.alias,uid) ? `别称:${prof.alias}` : "",
          bdShown ? `生日:${bdShown}` : "",
          prof.style ? `风格:${prof.style}` : "",
          prof.persona || "",
          prof.handle || "",
          summaryText,
        ].filter(Boolean);
        const entry = `${prof.nickname || uid}:${parts.join("/")}`;
        const uidKey = String(uid);
        if (prof.wiki_card && summaryText) visibleWiki=summaryText;
        if (seenProfileMap && seenProfileMap.get(uidKey) === entry) continue;
        if (visibleWiki) privateSources=prof.wikiSources || [];
        sourceIds.add(uidKey);
        profiles.push(entry);
        seenProfiles.push([uidKey, entry]);
      }
    }
    if (profiles.length > 0) {
      lines.push(`[PROFILES] ${profiles.join("; ")}`);
    }

    // Suppress only complete claims from the visible private card. A
    // different speaker, hedge, qualifier or extra clause stays independent.
    const clauses = s=>s.split(/[。；;\n]/u).map(x=>x.trim()).filter(Boolean);
    const privateNames = [
      privateProfileObj?.nickname,
      ...(String(privateProfileObj?.alias || "").split(/[,，、/|]/u)),
      ...items.filter(i=>String(i.senderId)===String(targetId)).map(i=>i.senderName),
    ].map(x=>String(x || "").trim()).filter(Boolean);
    const normPrivateClause = (c, extraNames = [], allowPronouns = true) => normalizePersonClause(c, {
      uid: privateChat ? String(targetId || "") : "",
      names: [...privateNames, ...extraNames],
      allowPronouns,
      allowTA: true,
    }) || c.trim();
    const statements = clauses(visibleWiki);
    const normStatements = statements.map(c=>normPrivateClause(c, [], true));
    const covered = (s, extraNames = [], { allowPronouns = true } = {})=>{
      if (!statements.length) return false;
      const parts=clauses(stripLeadingMemoryTs(s));
      if (!parts.length) return false;
      if (statements.some((start,i)=>start===parts[0] && parts.every((part,j)=>statements[i+j]===part))) return true;
      const normParts=parts.map(p=>normPrivateClause(p, extraNames, allowPronouns));
      return normParts.every(Boolean) && normStatements.some((start,i)=>start===normParts[0] && normParts.every((part,j)=>normStatements[i+j]===part));
    };
    // Source candidates are not proof of delivery. A compiled card must
    // actually carry the complete fact, after removing stale statements.
    for (const row of privateSources) {
      const firstHand = (!row.speaker_qq || String(row.speaker_qq) === String(targetId)) && row.status !== "hearsay";
      if (!covered(row.content, [row.about_name, row.subject], { allowPronouns: firstHand })) continue;
      displayed.set(row.id,{id:row.id,content:row.displayText,_why:["private-wiki"]});
      if (row.scope?.startsWith("group:")) sourceScopes.add(row.scope);
    }
    const duplicate = m=>m.status==="fact" && !m.assocHop && m.memory_scope!=="group"
      && String(m.about_qq)===String(targetId)
      && covered(m.content, [m.about_name, m.subject], { allowPronouns: !m.speaker_qq || String(m.speaker_qq) === String(targetId) });
    // Aurabot-style chat impression / private short-term context (diff-deduped per session)
    try {
      const imp = optedOut ? null : validImpression(chatKey, context, privateChat ? targetId : "");
      if (imp) {
        if (targetType === "group" && currentCfg.memoryGroupImpressionEnabled && (imp.vibe || imp.topics || imp.impression)) {
          const parts = [imp.vibe && `氛围:${imp.vibe}`, imp.topics && `话题:${imp.topics}`, imp.impression].filter(Boolean);
          if (parts.length > 0) pushExtraDedup("chat_imp", `[CHAT_IMPRESSION] ${parts.join(" | ")}`);
        } else if (targetType === "private") {
          const text = shortTermLine(imp, currentCfg, Date.now());
          if (text && !covered(imp.short_term)) pushExtraDedup("short_term", text);
        }
      }
    } catch {}

    // Pre-fetch top relevant memories locally (zero extra LLM tool-call roundtrip, deduplicated per session,
    // and restricted strictly to people participating in or mentioned by the current message)
    let semanticHits = [];
    // Privacy isolation: ANY group chat shares one conversation context across all members,
    // so never inject owner private memories or global owner relations even when owner speaks alone.
    const isPublicGroup = targetType === "group";
    const ownerStr = String(ownerQQ || "").trim();
    const excludeAbout = isPublicGroup && ownerStr ? [ownerStr] : [];
    const cleanQueryBase = requestItems
      .map((i) => String(i.text || "").replace(/\[(?:合并转发|图片|视频|语音|文件|表情)(?::[^\]]*)?\]/g, " ").replace(/@\d{5,15}\b/g, " "))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const extraCleanForQuery = String(effectiveRecallExtra || "")
      .replace(/^\[(?:QUOTED|FORWARD_MSG|IMAGES|VIDEOS|AUDIOS)[^\]]*\]$/gm, " ")
      .replace(/^-\s*\[msg=[^\]]+\]\s*[^:：]+[:：]\s*/gm, " ")
      .replace(/^\s*·\s*[^:：]+[:：]\s*/gm, " ")
      .replace(/\[(?:图片|视频|语音|文件|表情)(?::[^\]]*)?\]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const baseQueryText = [cleanQueryBase, extraCleanForQuery].filter(Boolean).join(" ").slice(0, 260);
    const queryText = groupPlan?.quotedContinuation?.previousHumanQuery
      ? [groupPlan.quotedContinuation.previousHumanQuery, baseQueryText].filter(Boolean).join(" ").slice(0, 260)
      : baseQueryText;
    const canRecall = recallAllowed && recallTurn && !hasSensitiveSecret(queryText);
    const groupActive = targetType !== "group" || Boolean(groupPlan?.intent.active);
    const neuralCap=canRecall && groupActive && await neuralAvailable();
    if (canRecall && groupActive && versionStale()) return staleTurn();
    let neuralIntroConfirmed = false;
    let guardedIntro = false;
    let allowedIntroFactIds = undefined;
    let introDecision = null;
    if (canRecall && groupActive && (queryText.length >= 2 || singleRecallTerm(queryText))) {
      let introPhase = false;
      try {
        if (groupPlan?.introCandidate && neuralCap) {
          introPhase = true;
          const ic = groupPlan.introCandidate;
          const initialEpisodeIds = new Set(groupPlan.episodeIds || []);
          const introOpts = {
            speakerName: ic.speakerName,
            targetName: ic.targetName,
            targetNames: ic.targetNames,
            hasSubject: Boolean(ic.subjectUid),
            hasStrongSubject: Boolean(ic.subjectUid && !ic.isWeakSubject && !ic.isFollowUpSubject),
            hasSelf: Boolean(ic.selfUid),
          };
          let decision = null;
          if (ic.continuation) {
            const combinedQuery = buildIntroContinuationQuery(ic.continuation.previousHumanQuery, ic.query);
            if (combinedQuery) {
              let origAllowed = ic.continuation.firstDecision === "subject";
              if (!origAllowed) {
                const origDec = await classifyIntroIntent(ic.continuation.previousHumanQuery, {
                  ...introOpts,
                  hasSelf: false,
                });
                if (versionStale()) return staleTurn();
                origAllowed = origDec === "subject";
              }
              if (origAllowed) {
                const contDec = await classifyIntroIntent(combinedQuery, {
                  ...introOpts,
                  hasSelf: false,
                });
                decision = contDec === "subject" ? "subject" : (contDec === null ? null : "none");
              } else {
                decision = "none";
              }
            } else {
              decision = "none";
            }
          } else {
            decision = await classifyIntroIntent(ic.query, introOpts);
          }
          introDecision = decision;
          if (versionStale()) return staleTurn();
          const candidateUid = resolveIntroTarget(groupPlan, decision);
          if (candidateUid) {
            // Refresh and merge target episodes BEFORE committing intro authorization so any
            // database failure fails closed without exposing an unguarded full Wiki card.
            if (!isWorkMode && !optedOut && !initialEpisodeIds.has(candidateUid)) {
              const refreshed = conversation(chatKey, items, currentCfg, blockedMemory, ownerQQ, chime ? "ambient" : "summary", [candidateUid], requestItems);
              if (refreshed?.episodes?.length) {
                const existingEps = context?.episodes || [];
                const seenEp = new Set(existingEps.map(e => `${e.log_id}:${e.slot}`));
                const mergedEps = [...existingEps];
                for (const ep of refreshed.episodes) {
                  const k = `${ep.log_id}:${ep.slot}`;
                  if (!seenEp.has(k)) { seenEp.add(k); mergedEps.push(ep); }
                }
                context = context ? { ...context, episodes: mergedEps } : { ...refreshed, episodes: mergedEps };
              }
            }
            if (versionStale()) return staleTurn();
            const committed = applyIntroDecision(groupPlan, decision);
            if (committed.uid) {
              groupPlan = { ...committed.plan, context };
              neuralIntroConfirmed = true;
              guardedIntro = Boolean(context?.episodes?.some(e=>!e.replaced_by && groupPlan.targets.has(e.speaker)));
              allowedIntroFactIds = guardedIntro ? new Set() : undefined;
            }
          }
          introPhase = false;
        }
      } catch {
        if (introPhase) return staleTurn();
      }
      try {
      const recallSpeakerIds = new Set(requestItems.map((i) => String(i.senderId)).filter(Boolean));
      const activeIds = new Set([...recallSpeakerIds]);
      const requestTurnText = requestItems.map((i) => `${i.senderName || ""} ${i.text || ""}`).join("\n");
      const fullTurnText = [
        requestTurnText,
        String(effectiveRecallExtra || ""),
      ].filter(Boolean).join("\n");
      // In public groups, only extract numeric @/() mentions from the human request items themselves
      // (quoted human senders are already bound via `addressed()` -> `groupPlan.extraIds`), never from
      // bot-authored quotes or bystander chatter.
      const mentionScanText = isPublicGroup ? requestTurnText : fullTurnText;
      for (const m of mentionScanText.matchAll(/@(\d{5,15})\b|\((\d{5,15})\)/g)) {
        const mentionedUid = m[1] || m[2];
        if (!mentionedUid || (getSelfId() && mentionedUid === String(getSelfId()))) continue;
        // Privacy fix: never pull owner personal memories via @ownerQQ in any group chat
        if (isPublicGroup && ownerStr && mentionedUid === ownerStr) continue;
        activeIds.add(mentionedUid);
      }

      for (const uid of groupPlan?.extraIds || []) activeIds.add(uid);
      for (const uid of blockedMemory) activeIds.delete(uid);
      const memScopes = [...scopes];
      const assocOn = currentCfg.assocEnabled !== false;
      const assocExtra = assocOn ? Math.max(0, Math.min(4, Number(currentCfg.assocExtraSlots ?? 2))) : 0;
      const authors=new Map(requestItems.filter(i=>i?.senderId).map(i=>[String(i.senderId),i]));
      const author=authors.size===1?[...authors.values()][0]:null;
      const safeName=value=>{
        const clean=cleanField(value,64);
        return !clean || hasSensitiveSecret(clean) || checkInboundSafety(clean).blocked?"":clean;
      };
      const identityMap = buildIdentityMap({
        groupPlan,
        activeIds,
        items: requestItems,
        privateChat,
        targetId,
        privateProfile: privateProfileObj,
        safeName,
      });
      const rosterNames=new Map();
      for (const uid of activeIds) {
        const idInfo = identityMap.get(uid);
        const names=groupPlan?.people.get(uid)?.names;
        const merged=[...(idInfo?.allNames || []), ...(names || [])].map(safeName).filter(Boolean);
        if (merged.length) rosterNames.set(uid,[...new Set(merged)]);
      }
      const labelFor = (uid, fallback = "") => {
        const id = String(uid || "").trim();
        const info = identityMap.get(id);
        if (info?.label) return safeName(info.label) || id;
        const fb = safeName(fallback);
        if (fb && QQ_ID_RE.test(id)) return `${fb}(${id})`;
        return fb || id;
      };
      const recentEpisodeEntries = (context?.episodes || []).filter(e=>!e.replaced_by &&
        !blockedMemory.has(e.speaker) && !excludeAbout.includes(e.speaker) &&
        !hasSensitiveSecret(e.value) && !checkInboundSafety(e.value).blocked)
        .sort((a,b)=>{
          const targetDiff = Number(groupPlan?.targets.has(b.speaker)) - Number(groupPlan?.targets.has(a.speaker));
          return targetDiff || (Number(b.created_at || 0) - Number(a.created_at || 0));
        })
        .slice(0,8)
        .map(e=>{
          const who=labelFor(e.speaker, String(author?.senderId)===e.speaker ? author.senderName : "");
          const date=new Date(e.created_at+28800000).toISOString().slice(0,16);
          const full=cleanField(date+" "+who+" "+e.slot+"="+e.value, 240);
          if (full.length <= 160) return full;
          const compact=cleanField(date+" "+e.speaker+" "+e.slot+"="+e.value, 240);
          return compact.length <= 160 ? compact : "";
        }).filter(Boolean);
      // Pack whole update records within the 480-char verifier budget so the latest correction is never cut mid-entry.
      const recentParts = [];
      let recentLen = 0;
      for (const entry of recentEpisodeEntries) {
        const sep = recentParts.length ? 1 : 0;
        if (recentLen + sep + entry.length > 480) continue;
        recentParts.push(entry);
        recentLen += sep + entry.length;
      }
      const recentUpdates = recentParts.join("；");
      const maintenanceEpoch=getAppMeta("memory_maintenance_epoch");
      if (guardedIntro && recentUpdates && neuralCap) {
        const [uid]=groupPlan.targets;
        const facts=introCandidates(groupPlan);
        if (facts.length) {
          const subject=labelFor(uid, facts[0].about_name);
          const speaker=author ? labelFor(author.senderId, author.senderName) : "";
          const docs=facts.map(f=>formatBoundMemoryDoc(f,{
            identityMap,
            rosterNames,
            people:groupPlan?.people || null,
            dated:true,
            forceLabel:true,
          }).text);
          if (!groupPlan || versionStale()) return staleTurn();
          const ids=await verifyLocalDocuments(queryText,docs,speaker,subject,recentUpdates,{intro:true});
          if (versionStale() || evidenceChanged(facts,maintenanceEpoch)) return staleTurn();
          for (const n of ids || []) allowedIntroFactIds.add(facts[n-1].id);
        }
      }
      // A guarded or neural-verified introduction has one source of evidence ([GROUP_WIKI]).
      // Neither normal recall nor the relation graph may put rejected details back.
      const rawMems = (guardedIntro || neuralIntroConfirmed) ? [] : await searchMemoriesHybrid({neuralCap,recentUpdates,
        query: queryText,
        speakerId:author?.senderId, speakerName:safeName(author?.senderName),rosterNames,
        identityMap, people:groupPlan?.people || null,
        focusIds:personQuestion(groupPlan,queryText)?.focusIds || (groupPlan?.intent?.active ? [...(groupPlan.focus || [])] : []),
        followUpFocus:Boolean(groupPlan?.fromFollowUp),
        allowedScopes: memScopes,
        limit: Math.max(16, budgets.maxMemoriesPerTurn * 4),
        strictMatch: true,
        excludeDiary: true,
        excludeAbout,
        participantIds: [...activeIds],
        includeAssoc: assocOn && assocExtra > 0,
        assocLimit: assocExtra,
        assocHops: Math.max(1, Math.min(2, Number(currentCfg.assocHops ?? 2))),
        minSimilarity: 0.68,
        requireSemanticOrNonNameBm25: true,
        logRecall: false,
        whereKey: chatKey,
        touch: false,
      });
      // Do not use a stale identity or forgotten memory if changed during async inference.
      if (versionStale()) return staleTurn();
      if (groupPlan) wiki = renderGroupWiki(groupPlan,rawMems,seenMemSet,{neuralCap,allowedIntroFactIds});
      semanticHits = rawMems.filter(m=>!m.assocHop && m._vecSim>=0.68).map(m=>m.id);
      const baseMems = [];
      const assocMems = [];
      for (const m of rawMems) {
        if (seenMemSet && seenMemSet.has(m.id)) continue;
        if (isSelfMemoryCandidate(m, { selfId: getSelfId(), cfg: currentCfg })) continue;
        const scopeUidMatch = String(m.scope || "").match(/^(?:user|private):(\d{5,15})$/);
        const targetUid = String(m.about_qq || (scopeUidMatch ? scopeUidMatch[1] : "")).trim();
        if (isPublicGroup && ownerStr && targetUid === ownerStr) continue;
        if (conflictsWithEpisodes(context, m.content, targetUid, m.said_at || m.created_at)) continue;
        if (targetUid) {
          const targetName = String(m.about_name || "").trim();
          const ok = activeIds.has(targetUid) || (targetName.length >= 2 && fullTurnText.includes(targetName));
          if (!ok) continue;
        }
        if (groupPlan && !allowGroupMemory(groupPlan,wiki,m)) continue;
        if (m.assocHop) assocMems.push(m);
        else baseMems.push(m);
      }
      // Apply each budget after coverage and preview checks. Do not promote
      // an association into an ordinary slot or acknowledge a hidden row.
      const mems = [], previews = new Map();
      for (const [pool,limit] of [[baseMems,budgets.maxMemoriesPerTurn],[assocMems,assocExtra]]) {
        let count=0;
        for (const m of pool) {
          if (count>=limit) break;
          if (duplicate(m)) {
            if (profiles.length && !displayed.has(m.id)) displayed.set(m.id,m);
            continue;
          }
          const body=stripLeadingMemoryTs(m.content).trim();
          const isGroupPublic = m.memory_scope === "group";
          const scopeUidMatch = String(m.scope || "").match(/^(?:user|private):(\d{5,15})$/);
          const targetUid = isGroupPublic ? "" : String(m.about_qq || (scopeUidMatch ? scopeUidMatch[1] : "")).trim();
          const validUid = QQ_ID_RE.test(targetUid) ? targetUid : "";
          if (m._verified && m._verifiedText) {
            const verifiedBody = m._verifiedBody ?? m._verifiedText;
            const snippet = cleanField(verifiedBody, 360);
            if (!snippet) continue;
            previews.set(m, {
              body,
              projectedBody: verifiedBody,
              snippet,
              targetUid: validUid,
              verifiedIdentity: m._verifiedIdentity || "",
              verifiedDatePrefix: m._verifiedDatePrefix || "",
              completeDisplay: Boolean(m._completeEvidence),
            });
            mems.push(m);
            count++;
            continue;
          }
          const stripNames = validUid
            ? [m.about_name, m.subject, ...(identityMap.get(validUid)?.allNames || []), ...(rosterNames.get(validUid) || [])].filter(Boolean)
            : [];
          const avoidNames = validUid && groupPlan?.people ? conflictingNamesFor(validUid, groupPlan.people) : null;
          const projected = validUid
            ? projectMemoryBody(body, {
              uid: validUid,
              names: stripNames,
              speakerQQ: m.speaker_qq,
              status: m.status,
              memoryScope: m.memory_scope,
              avoidNames,
            })
            : { text: body, raw: body, projected: false };
          const previewText = memoryPreview(projected.text);
          const snippet = cleanField(previewText, 360);
          if (!snippet) continue;
          previews.set(m, {
            body,
            projectedBody: projected.text,
            snippet,
            targetUid: validUid,
            verifiedIdentity: "",
            verifiedDatePrefix: "",
            completeDisplay: previewText === projected.text && snippet === cleanField(projected.text, 360),
          });
          mems.push(m);
          count++;
        }
      }
      if (mems.length > 0) {
        const compact = mems.map(m => {
          const {snippet, targetUid, verifiedIdentity, verifiedDatePrefix, completeDisplay} = previews.get(m);
          for (const uid of [m.about_qq,m.speaker_qq]) {
            if (/^[1-9]\d{4,14}$/.test(uid)) sourceIds.add(String(uid));
          }
          if (completeDisplay) displayed.set(m.id,m);
          const st = m.status === "hearsay" ? "(听说)" : (m.status === "guess" ? "(猜测)" : (m.status === "joke" ? "(玩梗)" : ""));
          const gp = m.memory_scope === "group" ? "[群公共]" : "";
          const ah = m.assocHop ? `(联想${m.assocHop > 1 ? m.assocHop : ""})` : "";
          const identity = groupPlan && m.scope===chatKey && targetUid
            ? roomFactIdentity(groupPlan,targetUid,m.about_name,snippet) : null;
          let subject = "";
          if (m.memory_scope !== "group") {
            if (m._verified && verifiedIdentity) {
              subject = cleanField(verifiedIdentity + (identity?.note || ""), 80);
            } else if (m._verified && !m._verifiedBody) {
              // Legacy mock verifier row without structured _verifiedBody: preserve identity note if renamed.
              subject = cleanField(identity ? identity.current + identity.note : "", 80);
            } else if (identity) {
              subject = cleanField(identity.current + identity.note, 80);
            } else if (targetUid && identityMap.get(targetUid)?.label) {
              subject = cleanField(identityMap.get(targetUid).label, 64);
            } else {
              subject = cleanField(m.subject, 64);
            }
          }
          const datePrefix = m._verified && m._verifiedBody ? verifiedDatePrefix : "";
          return `${gp}${st}${ah}${datePrefix}${subject ? subject + "：" : ""}${snippet}`;
        }).filter(Boolean).join(" | ");
        if (compact) lines.push(`[MEMORIES] ${compact}`);
      }

      // Inject relevant person relations graph (hide global owner relations in any group or non-owner private room)
      try {
        const relChatKey = String(chatKey || "").replace(/:work$/, "");
        const verifyRelations=isPublicGroup && !groupPlan?.intent.intro && neuralCap;
        const rawRels = (guardedIntro || neuralIntroConfirmed)?[]:listRelations({ requireUserIds:!privateChat, chatKey: relChatKey, userIds: [...activeIds], limit: 12 });
        const rels = rawRels
          .filter((r) => {
            if (isPublicGroup && r.chat_key !== chatKey) return false;
            if (verifyRelations && ![r.subj_qq,r.obj_qq].some(uid=>groupPlan?.focus.has(String(uid)))) return false;
            if (groupPlan && !allowGroupRelation(groupPlan,wiki,r,mems,verifyRelations)) return false;
            if (String(r.subj_qq)===String(targetId) && covered(r.subj_name+r.pred+r.obj_name)) return false;
            if ((isPublicGroup || (!r.chat_key && !isOwner)) && ownerStr && [r.subj_qq,r.obj_qq].map(String).includes(ownerStr)) return false;
            if ([r.subj_qq, r.obj_qq, r.speaker_qq].some(id => blockedMemory.has(String(id)))) return false;
            if (conflictsWithEpisodes(context,r.subj_name+r.pred+r.obj_name,r.subj_qq,r.created_at)) return false;
            return true;
          })
          .map(row=>{
            const liveEnd = (uid, stored) => {
              const id = String(uid || "").trim();
              const info = id ? identityMap.get(id) : null;
              if (!info || !info.primary || info.primary === "群友") return stored;
              if (stored && info.primary.toLowerCase() === String(stored).trim().toLowerCase()) return stored;
              return info.label;
            };
            const text = liveEnd(row.subj_qq, row.subj_name) + row.pred + liveEnd(row.obj_qq, row.obj_name);
            return {row, ...prepareDocument(text)};
          })
          .filter(doc=>doc.text && !doc.truncated).slice(0,verifyRelations?6:8);
        let selected=rels;
        if (verifyRelations && rels.length) {
          const uid=groupPlan.focus.size===1?[...groupPlan.focus][0]:null;
          const subject=uid ? labelFor(uid, rosterNames.get(uid)?.[0] || "") : "";
          const speaker=author && !excludeAbout.includes(String(author.senderId))
            ? labelFor(author.senderId, author.senderName) : "";
          // Screen relation candidates before Qwen verification: positive BGE score passes
          // natively; when BGE is negative or offline, never escalate non-question statements
          // (e.g. "小明早上好", "小明早上好呀") or historical follow-ups — require explicit
          // question punctuation (`?`/`？`), non-follow-up target, and substantive lexical overlap.
          const relNameSet = [];
          for (const id of groupPlan.focus) relNameSet.push(...(identityMap.get(id)?.allNames || []), ...(rosterNames.get(id) || []));
          const qRelTerms = extractContentTermsExcludingNames(queryText, relNameSet);
          const isRelQuestion = /[?？]/u.test(queryText);
          const hasStrongRelLexical = (item) => {
            if (!isRelQuestion || groupPlan.fromFollowUp || qRelTerms.size < 2) return false;
            const predTerms = extractContentTermsExcludingNames(item.row.pred || "", []);
            const exclude = [...relNameSet, item.row.subj_name, item.row.obj_name].filter(Boolean);
            const rTerms = extractContentTermsExcludingNames(item.text, exclude);
            let predOverlap = 0;
            for (const t of qRelTerms) if (predTerms.has(t)) predOverlap++;
            let overlap = 0;
            for (const t of qRelTerms) if (rTerms.has(t)) overlap++;
            const maxOverlap = Math.max(predOverlap, overlap);
            if (!maxOverlap) return false;
            return maxOverlap >= 2 || (predOverlap >= 1 && predTerms.size <= 3);
          };
          const relScores = await rerankLocalPairs(cleanField(queryText, 200), rels.map(r => r.text), { maxLen: 128 });
          if (versionStale()) return staleTurn();
          const screenedRels = rels.filter((item, i) =>
            (relScores !== null && relScores[i] >= 0) || hasStrongRelLexical(item)
          );
          if (!screenedRels.length) {
            selected = [];
          } else {
            if (!groupPlan || versionStale()) return staleTurn();
            const ids=await verifyLocalDocuments(queryText,screenedRels.map(r=>r.text),speaker,subject,recentUpdates);
            if (versionStale()) return staleTurn();
            if (evidenceChanged(rawMems,maintenanceEpoch)) return staleTurn();
            const live=getDb().prepare("SELECT * FROM accessible_relations WHERE id=? AND obsolete=0");
            const fields=["id","chat_key","subj_qq","obj_qq","subj_name","pred","obj_name","speaker_qq","created_at"];
            const blocked=getNoMemoryUserSet(),owner=String(loadConfig().ownerQQ || ownerStr);
            selected=(ids??[]).map(n=>screenedRels[n-1]).filter(({row})=>{
              const current=live.get(row.id);
              return current && fields.every(k=>current[k]===row[k]) &&
                ![current.subj_qq,current.obj_qq,current.speaker_qq].some(id=>id &&
                  (String(id)===owner || blocked.has(String(id)) || isBlockedUser(id)));
            });
          }
        }
        if (selected.length) pushExtraDedup("relations", "[RELATIONS] "+selected.map(r=>r.text).join(" | "));
      } catch {return staleTurn();}
      } catch {
        if (neuralIntroConfirmed || guardedIntro || versionStale()) return staleTurn();
      }
    }

    // Short messages and unavailable search still get the identity guard.
    // Never persist this material in Responses history or the fixed prefix.
    if (groupPlan) {
      wiki ??= renderGroupWiki(groupPlan,[],seenMemSet,{neuralCap,allowedIntroFactIds});
      if (wiki.text) {
        lines.splice(wikiIndex,0,wiki.text);
        for (const uid of wiki.sourceIds) sourceIds.add(uid);
        for (const hit of wiki.hits) displayed.set(hit.id,hit);
      }
      seenProfiles.push(...wiki.seen);
    }
    const seenMemIds = [...displayed.keys()];
    const hits = [...displayed.values()];
    const touchMeta = !hasOptOut && seenMemIds.length ? {
      recallLog: hasOptOut ? null : {whereKey:chatKey,query:queryText,hits,shownIds:seenMemIds},
      ids: seenMemIds,
      incomingText: queryText,
      semanticIds: semanticHits.filter(id=>displayed.has(id)),
      assocHits: hits.filter(m=>m.assocHop && m.assocOf).map(m=>({via:m.assocOf,id:m.id})),
    } : null;

    // Owner DM only: cross-session group digest + bot group-reply ledger (super-agent)
    if (!optedOut && isOwner && targetType === "private" && currentCfg.crossSessionEnabled !== false) {
      try {
        const crossHours = Math.max(1, Math.min(72, Number(currentCfg.crossSessionMaxHours) || 24));
        const groupRows = getRecentGroupLogsForCrossSession({
          allowedGroups: currentCfg.allowedGroups || [],
          allowAllGroups: Boolean(currentCfg.allowAllGroups),
          maxGroups: 8,
          perGroup: 24,
          maxAgeHours: crossHours,
        }).filter((r) => !isBlockedUser(String(r.sender_id || "")) && !checkInboundSafety(r.text).blocked);
        const digest = buildCrossSessionBackdrop(groupRows, queryText, {
          selfId: getSelfId(),
          limit: 12,
          maxChars: Number(currentCfg.crossSessionMaxChars) || 400,
        });
        const allowedSet = new Set((currentCfg.allowedGroups || []).map((g) => String(g).trim()));
        const botRepliesRaw = listRecentBotGroupReplies({ hours: crossHours, limit: 60 }).filter((r) => {
          const gid = String(r.chat_key || "").slice(6);
          return Boolean(currentCfg.allowAllGroups) || allowedSet.has(gid);
        });
        const replyHits = selectCrossGroupReplies(botRepliesRaw, queryText, 3);
        const parts = [];
        if (digest.text) parts.push(digest.text);
        if (replyHits.length > 0) {
          parts.push(`我最近在群里说过: ${replyHits.map((r) => `[群${String(r.chat_key).slice(6)}] ${truncateText(r.body, 72)}`).join(" | ")}`);
        }
        if (parts.length > 0) {
          pushExtraDedup("other_groups", `[OTHER_GROUPS] ${parts.join(" ; ")}`);
        }
      } catch {}
    }

    const pendingReplyAnchor = targetType === "group" && recallAllowed && groupPlan?.anchorCandidate && !versionStale()
      ? {
          botId: String(currentCfg.botQQ || getSelfId() || ""),
          chatKey,
          triggerLogId: groupPlan.anchorCandidate.triggerLogId,
          triggerMessageId: groupPlan.anchorCandidate.triggerMessageId,
          requesterId: groupPlan.anchorCandidate.requesterId,
          subjectUid: groupPlan.anchorCandidate.subjectUid,
          firstDecision: introDecision === "subject" ? "subject" : (introDecision === "none" ? "none" : null),
        }
      : null;

    return { text: renderTurn(), seenLogIds, evidenceLogIds, seenMemIds, seenProfiles, seenExtras, groupMentions, touchMeta, pendingReplyAnchor, sourceIds, sourceScopes, history: context?.history || [] };
  }

  return {
    getSeenSet,
    getSeenMemSet,
    getSeenProfileMap,
    getSeenExtraMap,
    formatRecentTimestamp,
    collectRecentContextLines,
    buildProactiveContext,
    extractForwardLines,
    resolveExtraContext,
    recordReplyAnchor,
    truncateText,
    isNoiseOnlyMessage,
    buildBridgePrompt,
  };
}

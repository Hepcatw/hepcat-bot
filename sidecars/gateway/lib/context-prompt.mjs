// Recent context dedup, quote/forward/media extraction, and bridge prompt builder.
import { MAX_INLINE_AUDIO_BYTES, MAX_INLINE_VIDEO_BYTES } from "../../../shared/acp-client.mjs";
import { loadConfig, resolveOneBotConnection } from "../../../shared/config.mjs";
import { groupOpeningInstructions } from "../../../shared/workspace.mjs";
import { truncateText as safeTruncate } from "../../../shared/md-to-plain.mjs";
import { downloadInboundAudios, downloadInboundImages, downloadInboundVideos } from "../../../shared/media.mjs";
import { readMimicStyleDelta } from "../../../shared/mimic.mjs";
import { conflictsWithEpisodes, getConversationContext, recentReplayRows } from "../../../shared/conversation-context.mjs";
import { memoryScopeAllowed } from "../../../shared/memory-access.mjs";
import { quoteAuthorRows } from "./affinity-evidence.mjs";
import { roomFactIdentity, prepareGroupWiki, renderGroupWiki, allowGroupMemory, allowGroupRelation } from "../../../shared/group-wiki.mjs";
import {
  getPromptImpression,
  getDb,
  getNoMemoryUserSet,
  getChatRevision,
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
  stripLeadingMemoryTs, memoryPreview,
  singleRecallTerm,
} from "../../../shared/memory-v2-helpers.mjs";
import {
  extractEventTextAndMentions,
  getForwardMsg,
  getMsg,
} from "../../../shared/onebot.mjs";
import { checkInboundSafety, isBlockedUser } from "../../../shared/safety-guard.mjs";

export function createContextPromptBuilder(ctx) {
  const groupAnchors = new Map();
  const {
    getSelfId,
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
            images.push(img);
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

  async function resolveExtraContext(items, cfg, { isGroup = false, isOwnerPrivate = false, chatKey = "", isCurrent = () => true } = {}) {
    const empty = () => ({extraContext:"", quotedText:"", imagePaths:[], videoPaths:[], audioPaths:[]});
    const blocks = [];
    const conn = resolveOneBotConnection(cfg);
    const allImages = [];
    const allVideos = [];
    const allAudios = [];
    const quotedLines = [];
    const forwardLines = [];
    const seenReplyIds = new Set();
    const seenForwardIds = new Set();

    for (const it of items) {
      const isNamedSelf = Boolean(cfg.botName && String(it.text || "").includes(cfg.botName));
      const allowRichForItem = !isGroup || Boolean(it.mentionedSelf) || Boolean(it.repliedToBot) || isNamedSelf
        || (cfg.requireMentionInGroup === false && it.directGroupReply === true);
      if (allowRichForItem) {
        for (const img of it.images || []) {
          allImages.push(img);
        }
        for (const vid of it.videos || []) {
          allVideos.push(vid);
        }
        for (const aud of it.audios || []) {
          allAudios.push(aud);
        }
        // Expand forward messages sent by others (never expand bot's own forwards)
        const isFromBot = getSelfId() && String(it.senderId || "") === String(getSelfId());
        if (!isFromBot) {
          for (const fid of (it.forwardIds || []).slice(0, 1)) {
            if (!fid || seenForwardIds.has(fid)) continue;
            seenForwardIds.add(fid);
            if (!isCurrent()) return empty();
            const fw = await extractForwardLines(conn, fid);
            if (fw.lines.length > 0) forwardLines.push(...fw.lines);
            if (fw.images.length > 0) allImages.push(...fw.images);
            if (fw.videos.length > 0) allVideos.push(...fw.videos);
            if (fw.audios.length > 0) allAudios.push(...fw.audios);
          }
        }
      }
      if (it.replyToId && !seenReplyIds.has(it.replyToId)) {
        seenReplyIds.add(it.replyToId);
        try {
          if (!isCurrent()) return empty();
          const quoted = await getMsg(conn, it.replyToId);
          if (!isCurrent()) return empty();
          if (quoted) {
            const qUid = verifiedQuoteSender(quoted, it.replyToId, chatKey, cfg, isGroup);
            if (!qUid) continue;
            const parsedQuoted = extractEventTextAndMentions(quoted, getSelfId());
            const rawQText = String(parsedQuoted.text || "").trim();
            const qText = allowRichForItem
              ? rawQText
              : rawQText.replace(/\[(?:图片|视频|语音)(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
            const isAuditAlertQuoted = /^⚠️\s*DeepSeek\s*外审拦截/.test(qText);
            // Text, media and forwarded nodes share the same sender policy.
            const unsafeQuoted = isAuditAlertQuoted
              || isBlockedUser(qUid) || getNoMemoryUserSet().has(qUid)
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
                for (const qVid of parsedQuoted.videos || []) {
                  allVideos.push(qVid);
                }
                for (const qAud of parsedQuoted.audios || []) {
                  allAudios.push(qAud);
                }
                // Only expand quoted forward if it was NOT sent by the bot itself or a manually blocked user
                const isBotQuoted = Boolean(getSelfId() && qUid && qUid === String(getSelfId()));
                if (!isBotQuoted) {
                  for (const fid of (parsedQuoted.forwardIds || []).slice(0, 1)) {
                    if (!fid || seenForwardIds.has(fid)) continue;
                    seenForwardIds.add(fid);
                    if (!isCurrent()) return empty();
                    const fw = await extractForwardLines(conn, fid);
                    if (fw.lines.length > 0) forwardLines.push(...fw.lines);
                    for (const fImg of fw.images) {
                      if (allImages.length >= 3) break;
                      allImages.push(fImg);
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
      if (!isCurrent()) return empty();
      try {
        const downloaded = await downloadInboundImages(allImages, conn, 6);
        if (downloaded.length > 0) {
          imagePaths = downloaded.map((d) => d.path).filter(Boolean);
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
      quotedText: [...quotedLines, ...forwardLines].join("\n"),
      imagePaths,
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

  function conversation(chatKey, items, cfg, blockedMemory, ownerQQ, mode, episodeTargets=[]) {
    const senders = new Map();
    const allowed = row => {
      const id = String(row.sender_id);
      if (!senders.has(id)) {
        senders.set(id, !blockedMemory.has(id) && (id === String(ownerQQ) || !isBlockedUser(id)));
      }
      return senders.get(id) && !checkInboundSafety(row.text).blocked;
    };
    return getConversationContext(getDb(), { chatKey, items, cfg, selfId: getSelfId(), allowed, mode, episodeTargets });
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
    if (cfg.memoryShortTermEnabled === false || !imp?.short_term) return "";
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
    convId = null,
    turnMode = "chat",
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

    const lines = [
      `[QQ_BRIDGE] ${chatKey} isOwner=${isOwner}`,
      ...personaBlock,
    ];
    if (!isWorkMode && isOwner && privateChat && !restartNotifiedChats.has(chatKey)) {
      lines.push(`[GATEWAY_RESTARTED at ${GATEWAY_STARTED_TIME_STR}]`);
    }

    // Work continuity belongs to the current ACP session. Never replay archived work or social context.
    const isFirstTurn = !convId || Boolean(includePersona);
    if (targetType === "group" && isFirstTurn) lines.push(groupOpeningInstructions(persona));
    // ACP keeps its own conversation between turns. Rebuild from the local
    // ledger only for a new conversation, then send just unseen messages.
    if (isFirstTurn && !isWorkMode && currentCfg.mimicStyleEnabled !== false && currentCfg.mimicUserQQ) {
      const style = readMimicStyleDelta(currentCfg);
      if (style) lines.push("[风格补充]", style);
    }
    const chime = turnMode === "chime_in";
    const groupPlan = targetType === "group" && chatKey === "group:"+targetId && !hasOptOut && budgets.maxMemoriesPerTurn > 0
      ? prepareGroupWiki({db:getDb(),chatKey,items,cfg:currentCfg,selfId:getSelfId(),
          ownerQQ,blocked:blockedMemory,anchors:groupAnchors}) : null;
    const context = !isWorkMode && !optedOut
      ? conversation(chatKey, items, currentCfg, blockedMemory, ownerQQ,
          chime ? "ambient" : isFirstTurn ? "full" : "summary", groupPlan?.episodeIds)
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
        || Boolean(botName && String(item.text || "").includes(botName));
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
        seenExtras: [], touchMeta: null, history: [] };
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
    const groupRevision = groupPlan ? getChatRevision(chatKey) : null;
    const seenMemSet = convId ? getSeenMemSet(convId) : null;
    let wiki = null;
    // Only a subject's own private chat can receive their full personal card.
    for (const uid of speakerIds) {
      if (optedOut || !privateChat || String(uid) !== String(targetId) || blockedMemory.has(String(uid))) continue;
      const prof = getPromptProfile(uid, {includeWikiSources:true});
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
    const statements = clauses(visibleWiki);
    const covered = s=>{
      if (!statements.length) return false;
      const parts=clauses(stripLeadingMemoryTs(s));
      return parts.length>0 && statements.some((start,i)=>start===parts[0] && parts.every((part,j)=>statements[i+j]===part));
    };
    // Source candidates are not proof of delivery. A compiled card must
    // actually carry the complete fact, after removing stale statements.
    for (const row of privateSources) {
      if (!covered(row.content)) continue;
      displayed.set(row.id,{id:row.id,content:row.displayText,_why:["private-wiki"]});
      if (row.scope?.startsWith("group:")) sourceScopes.add(row.scope);
    }
    const duplicate = m=>m.status==="fact" && !m.assocHop && m.memory_scope!=="group"
      && String(m.about_qq)===String(targetId) && covered(m.content);
    // Aurabot-style chat impression / private short-term context (diff-deduped per session)
    try {
      const imp = optedOut ? null : validImpression(chatKey, context, privateChat ? targetId : "");
      if (imp) {
        if (targetType === "group" && currentCfg.memoryGroupImpressionEnabled !== false && (imp.vibe || imp.topics || imp.impression)) {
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
    const cleanQueryBase = items
      .map((i) => String(i.text || "").replace(/\[(?:合并转发|图片|视频|语音|文件|表情)(?::[^\]]*)?\]/g, " ").replace(/@\d{5,15}\b/g, " "))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const extraCleanForQuery = String(extraContext || "")
      .replace(/^\[(?:QUOTED|FORWARD_MSG|IMAGES|VIDEOS|AUDIOS)[^\]]*\]$/gm, " ")
      .replace(/^-\s*\[msg=[^\]]+\]\s*[^:：]+[:：]\s*/gm, " ")
      .replace(/^\s*·\s*[^:：]+[:：]\s*/gm, " ")
      .replace(/\[(?:图片|视频|语音|文件|表情)(?::[^\]]*)?\]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const queryText = [cleanQueryBase, extraCleanForQuery].filter(Boolean).join(" ").slice(0, 260);
    if (!optedOut && budgets.maxMemoriesPerTurn > 0 && (queryText.length >= 2 || singleRecallTerm(queryText))) try {
      const activeIds = new Set([...speakerIds].map((id) => String(id)));
      const fullTurnText = [
        ...items.map((i) => `${i.senderName || ""} ${i.text || ""}`),
        String(extraContext || ""),
      ].join("\n");
      for (const m of fullTurnText.matchAll(/@(\d{5,15})\b|\((\d{5,15})\)/g)) {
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
      const rawMems = await searchMemoriesHybrid({
        query: queryText,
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
      // Do not use a stale identity if it was changed or revoked during
      // vector inference. The gateway also checks before sending the turn.
      if (groupPlan && groupRevision!==getChatRevision(chatKey)) {
        return {text:renderTurn(),seenLogIds:[],seenMemIds:[],seenProfiles:[],seenExtras:[],touchMeta:null,history:[]};
      }
      if (groupPlan) wiki = renderGroupWiki(groupPlan,rawMems,seenMemSet);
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
          const snippet=memoryPreview(body);
          if (!snippet) continue;
          previews.set(m,{body,snippet});
          mems.push(m);
          count++;
        }
      }
      if (mems.length > 0) {
        const compact = mems.map(m => {
          const {body,snippet}=previews.get(m);
          for (const uid of [m.about_qq,m.speaker_qq]) {
            if (/^[1-9]\d{4,14}$/.test(uid)) sourceIds.add(String(uid));
          }
          if (snippet===body) displayed.set(m.id,m);
          const st = m.status === "hearsay" ? "(听说)" : (m.status === "guess" ? "(猜测)" : (m.status === "joke" ? "(玩梗)" : ""));
          const gp = m.memory_scope === "group" ? "[群公共]" : "";
          const ah = m.assocHop ? `(联想${m.assocHop > 1 ? m.assocHop : ""})` : "";
          const identity = groupPlan && m.scope===chatKey && m.about_qq
            ? roomFactIdentity(groupPlan,m.about_qq,m.about_name,snippet) : null;
          const subject = identity ? identity.current+identity.note : m.subject;
          return `${gp}${st}${ah}${subject ? subject + ":" : ""}${snippet}`;
        }).filter(Boolean).join(" | ");
        if (compact) lines.push(`[MEMORIES] ${compact}`);
      }

      // Inject relevant person relations graph (hide global owner relations in any group or non-owner private room)
      try {
        const relChatKey = String(chatKey || "").replace(/:work$/, "");
        const rawRels = listRelations({ chatKey: relChatKey, userIds: [...activeIds], limit: 12 });
        const rels = rawRels
          .filter((r) => {
            if (isPublicGroup && r.chat_key !== chatKey) return false;
            if (groupPlan && !allowGroupRelation(groupPlan,wiki,r,mems)) return false;
            if (String(r.subj_qq)===String(targetId) && covered(r.subj_name+r.pred+r.obj_name)) return false;
            if (!r.chat_key && !isOwner && ownerStr && [r.subj_qq, r.obj_qq].includes(ownerStr)) return false;
            if ([r.subj_qq, r.obj_qq, r.speaker_qq].some(id => blockedMemory.has(String(id)))) return false;
            if (conflictsWithEpisodes(context,r.subj_name+r.pred+r.obj_name,r.subj_qq,r.created_at)) return false;
            return true;
          })
          .slice(0, 8);
        if (rels.length > 0) {
          pushExtraDedup("relations", `[RELATIONS] ${rels.map((r) => `${r.subj_name}${r.pred}${r.obj_name}`).join(" | ")}`);
        }
      } catch {}
    } catch {}

    // Short messages and unavailable search still get the identity guard.
    // Never persist this material in Responses history or the fixed prefix.
    if (groupPlan) {
      wiki ??= renderGroupWiki(groupPlan,[],seenMemSet);
      if (wiki.text) {
        lines.splice(wikiIndex,0,wiki.text);
        for (const uid of wiki.sourceIds) sourceIds.add(uid);
        for (const hit of wiki.hits) displayed.set(hit.id,hit);
      }
      seenProfiles.push(...wiki.seen);
    }
    const seenMemIds = [...displayed.keys()];
    const hits = [...displayed.values()];
    const touchMeta = seenMemIds.length ? {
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

    return { text: renderTurn(), seenLogIds, evidenceLogIds, seenMemIds, seenProfiles, seenExtras, groupMentions, touchMeta, sourceIds, sourceScopes, history: context?.history || [] };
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
    truncateText,
    isNoiseOnlyMessage,
    buildBridgePrompt,
  };
}

// Recent context dedup, quote/forward/media extraction, and bridge prompt builder.
import { MAX_INLINE_VIDEO_BYTES } from "../../../shared/acp-client.mjs";
import { loadConfig, resolveOneBotConnection } from "../../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../../shared/md-to-plain.mjs";
import { downloadInboundImages, downloadInboundVideos } from "../../../shared/media.mjs";
import {
  getRecentChatLog,
  getUserProfile,
  isSelfMemoryCandidate,
  searchMemoriesHybrid,
  touchMemories,
} from "../../../shared/memory.mjs";
import {
  extractEventTextAndMentions,
  getForwardMsg,
  getMsg,
} from "../../../shared/onebot.mjs";
import { checkInboundSafety, isBlockedUser } from "../../../shared/safety-guard.mjs";

export function createContextPromptBuilder(ctx) {
  const {
    getSelfId,
    isAcpBackend,
    resolveContextBudgets,
    convSeenLogIds,
    convSeenMemIds,
    convSeenProfiles,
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
        const sid = String(r.sender_id || "");
        const isBot = sid === "bot" || (getSelfId() && sid === String(getSelfId()));
        const isBoss = ownerQQ && sid === String(ownerQQ);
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
        const parsed = extractEventTextAndMentions(fakeEvt, getSelfId());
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
        for (const vid of it.videos || []) {
          allVideos.push(vid);
        }
        // Expand forward messages sent by others (never expand bot's own forwards)
        const isFromBot = getSelfId() && String(it.senderId || "") === String(getSelfId());
        if (!isFromBot) {
          for (const fid of (it.forwardIds || []).slice(0, 1)) {
            if (!fid || seenForwardIds.has(fid)) continue;
            seenForwardIds.add(fid);
            const fw = await extractForwardLines(conn, fid);
            if (fw.lines.length > 0) forwardLines.push(...fw.lines);
            if (fw.images.length > 0) allImages.push(...fw.images);
            if (fw.videos.length > 0) allVideos.push(...fw.videos);
          }
        }
      }
      if (it.replyToId && !seenReplyIds.has(it.replyToId)) {
        seenReplyIds.add(it.replyToId);
        try {
          const quoted = await getMsg(conn, it.replyToId);
          if (quoted) {
            const parsedQuoted = extractEventTextAndMentions(quoted, getSelfId());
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
                for (const qVid of parsedQuoted.videos || []) {
                  allVideos.push(qVid);
                }
                // Only expand quoted forward if it was NOT sent by the bot itself
                const isBotQuoted = Boolean(getSelfId() && qUid && qUid === String(getSelfId()));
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
                    for (const fVid of fw.videos) {
                      if (allVideos.length >= 1) break;
                      allVideos.push(fVid);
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
    if (allVideos.length > 0) {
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
          if (inlineMeta.length > 0) {
            blocks.push(`[VIDEOS 视频已随本轮消息直接内联附带（${inlineMeta.join("；")}），请直接观看画面与声音作答，无需再调用 read_file]`);
          }
          if (fallbackLines.length > 0) {
            blocks.push(`[VIDEOS 对方发送了较大视频，请调用 read_file 查看以下本地视频后再回复]\n${fallbackLines.join("\n")}`);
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
    return {
      extraContext: blocks.join("\n"),
      quotedText: [...quotedLines, ...forwardLines].join("\n"),
      imagePaths,
      videoPaths,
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

    // Inject preceding chat messages: first turn uses firstTurnRecentContextLines, subsequent turns use maxRecentContextLines
    const isFirstTurn = !convId || Boolean(includePersona);
    const recentLimit = isFirstTurn ? budgets.firstTurnRecentContextLines : budgets.maxRecentContextLines;
    let seenLogIds = [];
    if (recentLimit > 0) {
      const recentRes = collectRecentContextLines(chatKey, items, convId, ownerQQ, recentLimit);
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
        if (mentionedUid && (!getSelfId() || mentionedUid !== String(getSelfId()))) {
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
          if (isSelfMemoryCandidate(m, { selfId: getSelfId(), cfg: currentCfg })) return false;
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

  return {
    getSeenSet,
    getSeenMemSet,
    getSeenProfileMap,
    formatRecentTimestamp,
    collectRecentContextLines,
    extractForwardLines,
    resolveExtraContext,
    truncateText,
    isNoiseOnlyMessage,
    buildBridgePrompt,
  };
}

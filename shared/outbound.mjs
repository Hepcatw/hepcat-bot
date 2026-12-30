// Shared outbound QQ message sender used by both gateway (direct-reply mode) and MCP qq_send_message.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, resolveOneBotConnection } from "./config.mjs";
import { mdToPlain, splitForQQ } from "./md-to-plain.mjs";
import { isNoMemoryUser, saveMemory } from "./memory.mjs";
import { stripAffinityTags } from "./memory-v2-helpers.mjs";
import { buildImageSegment, buildMessageSegments, sendGroupMsg, sendPrivateMsg } from "./onebot.mjs";
import { hasExactStickerCodeword, pickStickerByTag } from "./stickers.mjs";

const INLINE_MEM_TIER_MAP = {
  "永久": { tier: 0, importance: 5 },
  "核心": { tier: 0, importance: 5 },
  "重要": { tier: 3, importance: 4 },
  "一般": { tier: 2, importance: 3 },
  "小事": { tier: 5, importance: 2 },
  "琐碎": { tier: 1, importance: 1 },
  "短暂": { tier: 4, importance: 1 },
};

const INLINE_AFFINITY_MEM_RE = /(?:好感度?(?:为|是|扣|加|归零|清零|掉到|涨到|降到|升到|只有|满分|上限|排行|\d+分)|刷好感|测(?:试)?(?:0|零)好感|转小鱼干|扣了?\d+分|加了?\d+分)/i;

function replaceOutsideCode(text, regex, replacer) {
  const s = String(text || "");
  // Split out fenced code blocks and inline backtick spans so tag examples aren't eaten.
  const segments = s.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < segments.length; i += 2) {
    segments[i] = segments[i].replace(regex, replacer);
  }
  return segments.join("");
}

export function stripInlineMemoryTags(rawText) {
  const memories = [];
  const cleaned = replaceOutsideCode(rawText, /<mem:([^>]+)>/gi, (_, inner) => {
    const raw = String(inner || "").trim();
    if (!raw) return "";
    const segs = raw.split("|").map((s) => s.trim()).filter(Boolean);
    let tier = 2;
    let importance = 3;
    let subject = "";
    let content = "";

    if (segs.length >= 3 && INLINE_MEM_TIER_MAP[segs[0]]) {
      ({ tier, importance } = INLINE_MEM_TIER_MAP[segs[0]]);
      subject = segs[1];
      content = segs.slice(2).join(" | ");
    } else if (segs.length >= 2 && INLINE_MEM_TIER_MAP[segs[0]]) {
      ({ tier, importance } = INLINE_MEM_TIER_MAP[segs[0]]);
      content = segs.slice(1).join(" | ");
    } else if (segs.length >= 2) {
      subject = segs[0];
      content = segs.slice(1).join(" | ");
    } else {
      content = raw;
    }

    const contentCheck = content.replace(/[\s.…·\-_,，。!?！？]+/g, "");
    if (content && contentCheck.length >= 2 && !/^(?:内容|事实|记忆|示例|placeholder|content)$/i.test(contentCheck) && content.length <= 240) {
      memories.push({ tier, importance, subject: subject.slice(0, 32), content });
    }
    return "";
  }).trim();
  return { cleaned, memories };
}

export function checkTargetAllowed(cfg, targetType, targetId) {
  if (targetType === "group") {
    if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(String(targetId))) {
      return { ok: false, reason: `Group ${targetId} is not in allowedGroups.` };
    }
    return { ok: true };
  }
  if (targetType === "private") {
    if (cfg.ownerQQ && String(targetId) === String(cfg.ownerQQ)) {
      return { ok: true };
    }
    if (!cfg.allowPrivateNonOwner) {
      return { ok: false, reason: `Private chat to non-owner ${targetId} is disabled.` };
    }
    return { ok: true };
  }
  return { ok: false, reason: `Invalid targetType: ${targetType}` };
}

export async function sendSegmentsToTarget(conn, targetType, targetId, segments) {
  if (targetType === "group") {
    return sendGroupMsg(conn, targetId, segments);
  }
  return sendPrivateMsg(conn, targetId, segments);
}

function inferReplyTargetForBubble(bubbleText, batchItems = [], usedReplyIds = new Set()) {
  if (!Array.isArray(batchItems) || batchItems.length === 0) return undefined;
  const matchedMsgIds = [];
  const seenSenders = new Set();
  // Walk newest-first so we quote the speaker's latest message in the batch
  for (let i = batchItems.length - 1; i >= 0; i--) {
    const it = batchItems[i];
    const name = String(it?.senderName || "").trim();
    const mid = String(it?.messageId || "").trim();
    if (!name || name.length < 1 || !mid || seenSenders.has(name)) continue;
    seenSenders.add(name);
    if (bubbleText.includes(name)) {
      matchedMsgIds.push(mid);
    }
  }
  if (matchedMsgIds.length === 1 && !usedReplyIds.has(matchedMsgIds[0])) {
    return matchedMsgIds[0];
  }
  return undefined;
}

export async function sendFormattedQQMessage({
  targetType,
  targetId,
  text,
  replyToMessageId,
  atUserId,
  batchItems = [],
  onSentSegments,
  avoidGroupAts = null,
  isOwner = false,
  allowInlineMemory = true,
  literalWork = false,
  forcedStickerPath = "",
}) {
  const cleanType = String(targetType || "").trim();
  const cleanId = String(targetId || "").trim();
  const { cleaned: strippedText, memories: inlineMemories } = literalWork
    ? { cleaned: String(text ?? ""), memories: [] }
    : stripInlineMemoryTags(stripAffinityTags(text));
  const rawText = strippedText.trim();
  if (!cleanId) throw new Error("targetId is required");

  const cfg = loadConfig();
  if (cfg.paused) return { ok: false, blocked: true, reason: "paused", sentCount: 0, deliveredText: "", messageIds: [] };
  const gate = checkTargetAllowed(cfg, cleanType, cleanId);
  if (!gate.ok) return { ok: false, blocked: true, reason: gate.reason };
  if (literalWork && (cfg.paused || !isOwner || cleanType !== "private" || cleanId !== String(cfg.ownerQQ || "").trim())) {
    return { ok: false, blocked: true, reason: "Work output requires an active owner DM." };
  }

  // Persist inline <mem:...> tags silently FIRST so silent / <react:...> / NO_REPLY turns never lose memories
  let savedInlineMemories = 0;
  if (allowInlineMemory && inlineMemories.length > 0 && !cfg.dryRun && !batchItems?.some(item => isNoMemoryUser(item.senderId))) {
    const scope = cleanType === "private" ? `private:${cleanId}` : `group:${cleanId}`;
    const resolveGroupMemAuthor = (mem) => {
      if (!Array.isArray(batchItems) || batchItems.length === 0) return { aboutQQ: "", aboutName: "" };
      const subj = String(mem?.subject || "").trim();
      if (subj) {
        for (let i = batchItems.length - 1; i >= 0; i--) {
          const it = batchItems[i];
          const sname = String(it?.senderName || "").trim();
          const sid = String(it?.senderId || "").trim();
          if (sid && (subj === sname || subj === sid)) {
            return { aboutQQ: sid, aboutName: sname };
          }
        }
      }
      const uniqueSenders = [...new Map(batchItems.filter((it) => it?.senderId).map((it) => [String(it.senderId), String(it.senderName || "")])).entries()];
      if (uniqueSenders.length === 1) {
        return { aboutQQ: uniqueSenders[0][0], aboutName: uniqueSenders[0][1] };
      }
      return { aboutQQ: "", aboutName: "" };
    };
    for (const mem of inlineMemories.slice(0, 3)) {
      if (!(isOwner && cleanType === "private") && INLINE_AFFINITY_MEM_RE.test(String(mem.content || ""))) {
        continue;
      }
      const target = cleanType === "private"
        ? { aboutQQ: cleanId, aboutName: isOwner ? "老大" : "" }
        : resolveGroupMemAuthor(mem);
      try {
        const r = saveMemory({
          scope,
          subject: mem.subject || target.aboutName || (cleanType === "private" && isOwner ? "老大" : ""),
          content: mem.content,
          importance: mem.importance,
          tier: mem.tier,
          aboutQQ: target.aboutQQ,
          aboutName: target.aboutName,
          source: "inline",
          isOwner: Boolean(isOwner),
        });
        if (r && !r.blocked) savedInlineMemories += 1;
      } catch {}
    }
  }

  // Foreground <affinity .../> execution has been retired; affinity changes now run exclusively
  // in background distiller / owner manual commands. Keep affinityChangesApplied=0 for caller parity.
  const affinityChangesApplied = 0;

  const hasForcedSticker = !literalWork && Boolean(forcedStickerPath && fs.existsSync(forcedStickerPath));
  const isSilentText = !rawText || rawText === "NO_REPLY" || (!literalWork && /^NO_REPLY\b/.test(rawText));

  if (isSilentText && !hasForcedSticker) {
    return {
      ok: true,
      dryRun: Boolean(cfg.dryRun),
      targetType: cleanType,
      targetId: cleanId,
      sentCount: 0,
      savedInlineMemories,
      affinityChangesApplied,
      messageIds: [],
      results: [],
    };
  }

  const parts = isSilentText
    ? []
    : (!literalWork && cfg.splitReplies !== false
      ? rawText.split("|||").map((p) => p.trim()).filter((p) => p && p !== "NO_REPLY")
      : [rawText]);

  if (parts.length === 0 && !hasForcedSticker) {
    return {
      ok: true,
      dryRun: Boolean(cfg.dryRun),
      targetType: cleanType,
      targetId: cleanId,
      sentCount: 0,
      savedInlineMemories,
      affinityChangesApplied,
      messageIds: [],
      results: [],
    };
  }

  const stickerProb = Number.isFinite(Number(cfg.stickerSendProbability))
    ? Math.max(0, Math.min(100, Number(cfg.stickerSendProbability)))
    : 25;

  const actions = [];
  const usedReplyIds = new Set();
  let defaultReplyUsed = false;

  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (literalWork) {
      // Send only text segments. Keep Markdown, separators and protocol
      // examples intact, splitting solely to stay within QQ's text limit.
      for (const chunk of splitForQQ(part, 3800)) {
        actions.push({ kind: "text", segments: buildMessageSegments({ text: chunk }) });
      }
      continue;
    }
    // Extract explicit <reply:messageId> if model specified which message this bubble answers
    let explicitReplyId;
    const replyMatch = part.match(/<reply:(-?\d+)>/);
    if (replyMatch) {
      explicitReplyId = replyMatch[1];
    }
    part = part.replace(/<reply:[^>]+>/g, "").trim();

    const stickerTags = [];
    part = replaceOutsideCode(part, /<sticker:([^>]+)>/g, (_, tag) => {
      const cleanTag = String(tag || "").trim();
      if (cleanTag) stickerTags.push(cleanTag);
      return "";
    }).trim();

    part = replaceOutsideCode(part, /:([^\s:：]{1,16}):/g, (full, code) => {
      if (hasExactStickerCodeword(code)) {
        stickerTags.push(code);
        return "";
      }
      return full;
    }).trim();

    part = part.replace(/<\/?voice>/g, "").trim();
    const literalAtTokens = [];
    if (part && cleanType === "group" && part.includes("`")) {
      // Protect `@QQ` / `[CQ:at,...]` inside code spans before mdToPlain strips backticks
      part = part.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, (span) =>
        span.replace(/\[CQ:at,|@(?=[1-9]\d{4,14})/gi, (m) => {
          const token = `\uE000HPAT${literalAtTokens.length}\uE001`;
          literalAtTokens.push(m);
          return token;
        }),
      );
    }
    if (part) {
      part = mdToPlain(part);
    }

    if (part) {
      let bubbleReplyId = explicitReplyId || inferReplyTargetForBubble(part, batchItems, usedReplyIds);
      if (!bubbleReplyId && !defaultReplyUsed && replyToMessageId && !usedReplyIds.has(String(replyToMessageId))) {
        // Only attach default replyToMessageId to the first bubble that doesn't address another speaker
        if (parts.length === 1 || i === 0) {
          bubbleReplyId = String(replyToMessageId);
          defaultReplyUsed = true;
        }
      }
      if (bubbleReplyId) usedReplyIds.add(String(bubbleReplyId));

      const chunks = splitForQQ(part, 3800);
      for (let c = 0; c < chunks.length; c++) {
        const useReply = c === 0 ? bubbleReplyId : undefined;
        const segments = buildMessageSegments({
          text: chunks[c],
          replyToMessageId: useReply,
          // When replyToMessageId is present, QQ already renders the quote + notifies sender;
          // avoid prepending a redundant/mismatched @user text prefix.
          atUserId: !useReply && i === 0 && c === 0 && cleanType === "group" ? atUserId : undefined,
          parseMentions: cleanType === "group",
        });
        if (literalAtTokens.length > 0) {
          for (const seg of segments) {
            if (seg.type === "text" && typeof seg.data?.text === "string" && seg.data.text.includes("\uE000HPAT")) {
              seg.data.text = seg.data.text.replace(/\uE000HPAT(\d+)\uE001/g, (_, idx) => literalAtTokens[Number(idx)] ?? "");
            }
          }
        }
        actions.push({
          kind: "text",
          segments,
        });
      }
    }
    const isStickerOnlyBubble = !part && stickerTags.length > 0;
    if (!hasForcedSticker) {
      for (const tag of stickerTags) {
        // Pure sticker reply must bypass random drop probability so the turn is never silently swallowed
        if (!isStickerOnlyBubble && Math.random() * 100 >= stickerProb) continue;
        const picked = pickStickerByTag(tag);
        if (picked) actions.push({ kind: "sticker", url: picked.url, segments: buildImageSegment(picked.url) });
      }
    }
  }

  if (hasForcedSticker) {
    const forcedUrl = pathToFileURL(forcedStickerPath).href;
    actions.push({ kind: "sticker", url: forcedUrl, segments: buildImageSegment(forcedUrl) });
  }

  // Act on the actual QQ segments after Markdown/CQ parsing. Preserve
  // literal code, reply anchors and genuine targets. Do not guess a new @.
  let filtered = false;
  if (cleanType === "group" && avoidGroupAts?.size) {
    for (let i=actions.length-1; i>=0; i--) {
      const a = actions[i];
      if (a.kind !== "text") continue;
      const kept = a.segments.filter(s=>s.type!=="at" || !avoidGroupAts.has(String(s.data?.qq)));
      if (kept.length===a.segments.length) continue;
      filtered = true;
      if (kept.some(s=>s.type==="at" || (s.type==="text" && s.data?.text?.trim()))) a.segments = kept;
      else actions.splice(i,1);
    }
  }
  if (actions.length === 0) {
    return {
      ok: true,
      dryRun: Boolean(cfg.dryRun),
      targetType: cleanType,
      targetId: cleanId,
      sentCount: 0,
      savedInlineMemories,
      affinityChangesApplied,
      messageIds: [],
      results: [],
    };
  }

  if (cfg.dryRun) {
    return { ok: true, dryRun: true, savedInlineMemories, affinityChangesApplied: 0, messageIds: [], wouldSend: { targetType: cleanType, targetId: cleanId, actions } };
  }

  const results = [];
  let sendError = null;
  let stopped = "";
  for (let i = 0; i < actions.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 420));
    try {
      // The config may change while formatting or waiting between bubbles.
      const live = loadConfig();
      const access = checkTargetAllowed(live, cleanType, cleanId);
      stopped = live.paused ? "paused" : live.dryRun ? "dryRun"
        : live.botQQ !== cfg.botQQ ? "accountChanged"
        : !access.ok ? access.reason
        : literalWork && String(live.ownerQQ || "").trim() !== cleanId ? "ownerChanged" : "";
      if (stopped) break;
      results.push(await sendSegmentsToTarget(resolveOneBotConnection(live), cleanType, cleanId, actions[i].segments));
      // A failed bubble must never be used as evidence that the bot replied.
      try { onSentSegments?.(actions[i].segments); } catch {}
    } catch (err) {
      sendError = err;
      break;
    }
  }
  // A suppressed mention must not re-enter history as the bot's own words.
  const deliveredText = actions.slice(0,results.length).map(a=>a.segments
    .map(s=>s.type==="at" ? "@"+s.data.qq : s.type==="text" ? s.data.text : "").join("").trim())
    .filter(Boolean).join(" ");
  const filteredGroupText = filtered ? deliveredText : undefined;
  const messageIds = results
    .map((r) => String(r?.data?.message_id ?? r?.message_id ?? "").trim())
    .filter(Boolean);
  if (stopped && !results.length) {
    return { ok: false, blocked: true, reason: stopped, dryRun: stopped === "dryRun",
      sentCount: 0, messageIds, results, deliveredText, savedInlineMemories };
  }
  if (sendError || stopped) {
    if (results.length > 0) {
      return {
        ok: true,
        partial: true,
        deliveredText,
        ...(stopped && { reason: stopped }),
        ...(literalWork && { partialWorkText: actions.slice(0, results.length)
          .flatMap(a => a.segments).map(s => s.data.text).join("") }),
        filteredGroupText,
        dryRun: false,
        targetType: cleanType,
        targetId: cleanId,
        sentCount: results.length,
        savedInlineMemories,
        affinityChangesApplied,
        messageIds,
        results,
        error: stopped || sendError?.message || String(sendError),
      };
    }
    throw sendError;
  }
  return { ok: true, dryRun: false, targetType: cleanType, targetId: cleanId, sentCount: results.length, savedInlineMemories, affinityChangesApplied, messageIds, results, filteredGroupText, deliveredText };
}

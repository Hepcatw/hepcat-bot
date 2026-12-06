// Shared outbound QQ message sender used by both gateway (direct-reply mode) and MCP qq_send_message.
import { loadConfig, resolveOneBotConnection } from "./config.mjs";
import { mdToPlain, splitForQQ } from "./md-to-plain.mjs";
import { buildImageSegment, buildMessageSegments, sendGroupMsg, sendPrivateMsg } from "./onebot.mjs";
import { hasExactStickerCodeword, pickStickerByTag } from "./stickers.mjs";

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
}) {
  const cleanType = String(targetType || "").trim();
  const cleanId = String(targetId || "").trim();
  const rawText = String(text || "").trim();
  if (!cleanId) throw new Error("targetId is required");
  if (!rawText) throw new Error("text is required");
  if (rawText === "NO_REPLY" || /^NO_REPLY\b/.test(rawText)) {
    return { ok: false, blocked: true, reason: "NO_REPLY marker is blocked from outbound QQ messages." };
  }

  const cfg = loadConfig();
  const gate = checkTargetAllowed(cfg, cleanType, cleanId);
  if (!gate.ok) return { ok: false, blocked: true, reason: gate.reason };

  const parts = cfg.splitReplies !== false
    ? rawText.split("|||").map((p) => p.trim()).filter((p) => p && p !== "NO_REPLY")
    : [rawText];

  if (parts.length === 0) return { ok: false, blocked: true, reason: "Empty message after filtering." };

  const conn = resolveOneBotConnection(cfg);
  const stickerProb = Number.isFinite(Number(cfg.stickerSendProbability))
    ? Math.max(0, Math.min(100, Number(cfg.stickerSendProbability)))
    : 25;

  const actions = [];
  const usedReplyIds = new Set();
  let defaultReplyUsed = false;

  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    // Extract explicit <reply:messageId> if model specified which message this bubble answers
    let explicitReplyId;
    const replyMatch = part.match(/<reply:(-?\d+)>/);
    if (replyMatch) {
      explicitReplyId = replyMatch[1];
    }
    part = part.replace(/<reply:[^>]+>/g, "").trim();

    const stickerTags = [...part.matchAll(/<sticker:([^>]+)>/g)].map((m) => m[1].trim());
    part = part.replace(/<sticker:[^>]+>/g, "").trim();

    part = part.replace(/:([^\s:：]{1,16}):/g, (full, code) => {
      if (hasExactStickerCodeword(code)) {
        stickerTags.push(code);
        return "";
      }
      return full;
    }).trim();

    part = part.replace(/<\/?voice>/g, "").trim();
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
        actions.push({
          kind: "text",
          segments: buildMessageSegments({
            text: chunks[c],
            replyToMessageId: useReply,
            // When replyToMessageId is present, QQ already renders the quote + notifies sender;
            // avoid prepending a redundant/mismatched @user text prefix.
            atUserId: !useReply && i === 0 && c === 0 && cleanType === "group" ? atUserId : undefined,
          }),
        });
      }
    }
    for (const tag of stickerTags) {
      if (Math.random() * 100 >= stickerProb) continue;
      const picked = pickStickerByTag(tag);
      if (picked) actions.push({ kind: "sticker", url: picked.url, segments: buildImageSegment(picked.url) });
    }
  }

  if (actions.length === 0) {
    return { ok: false, blocked: true, reason: "Empty actions after formatting." };
  }

  if (cfg.dryRun) {
    return { ok: true, dryRun: true, wouldSend: { targetType: cleanType, targetId: cleanId, actions } };
  }

  const results = [];
  for (let i = 0; i < actions.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 420));
    results.push(await sendSegmentsToTarget(conn, cleanType, cleanId, actions[i].segments));
  }
  return { ok: true, dryRun: false, targetType: cleanType, targetId: cleanId, sentCount: results.length, results };
}

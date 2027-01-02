// Shared outbound QQ message sender used by both gateway (direct-reply mode) and MCP qq_send_message.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, resolveOneBotConnection } from "./config.mjs";
import { mdToPlain, splitForQQ } from "./md-to-plain.mjs";
import { completePendingInlineMemory, enqueuePendingInlineMemory, getActiveBotId, getDb, getForgetVersion, getPendingInlineMemoryById, isNoMemoryUser, listPendingInlineMemories, saveMemory } from "./memory.mjs";
import { inSavepoint } from "./sqlite-helpers.mjs";
import { memoryScopeAllowed } from "./memory-access.mjs";
import { stripAffinityTags, supportedMemoryEvidence } from "./memory-v2-helpers.mjs";
import { verifierRequired, verifyLocalWriteFacts } from "./memcore/verifier.mjs";
import { computeWriteEvidenceDigest, resolveAuditConfig, resolveFactAuditor, verifyDecisionMatchesLiveEvidence } from "./memcore/fact-auditor.mjs";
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

  // Persist inline <mem:...> tags silently FIRST so silent / <react:...> / NO_REPLY turns never lose memories.
  // Never block outbound QQ message delivery on local 4B verification: if a local verifier is active,
  // enqueue validated candidates into persistent `pending_inline_memories` and drain asynchronously.
  let savedInlineMemories = 0;
  let pendingInlineMemories = 0;
  if (allowInlineMemory && inlineMemories.length > 0 && !cfg.dryRun && !batchItems?.some(item => isNoMemoryUser(item.senderId))) {
    const scope = cleanType === "private" ? `private:${cleanId}` : `group:${cleanId}`;
    const forgetVersionAtStart = typeof getForgetVersion === "function" ? getForgetVersion() : null;
    const auditCfg = typeof resolveAuditConfig === "function" ? resolveAuditConfig(cfg) : { mode: "local", auditRequired: Boolean(typeof verifierRequired === "function" && verifierRequired()) };
    const needAsyncAudit = Boolean(auditCfg.auditRequired && (auditCfg.mode !== "local" || typeof verifyLocalWriteFacts === "function"));
    const resolveGroupMemAuthor = (mem) => {
      if (!Array.isArray(batchItems) || batchItems.length === 0) return { aboutQQ: "", aboutName: "", rejected: true };
      const uniqueSenders = [...new Map(
        batchItems
          .filter((it) => it?.senderId && /^\d{5,15}$/.test(String(it.senderId).trim()))
          .map((it) => [String(it.senderId).trim(), String(it.senderName || "").trim()]),
      ).entries()];
      const subj = String(mem?.subject || "").trim();
      const body = String(mem?.content || "").trim();
      const danglingTA = /^(?:ta(?![a-z0-9_-])|本人)/iu.test(body);
      if (subj) {
        if (/^(?:群公共|group)$/i.test(subj)) {
          if (danglingTA) return { aboutQQ: "", aboutName: "", rejected: true };
          return { aboutQQ: "", aboutName: "", memoryScope: "group", rejected: false };
        }
        // Match explicit subject strictly and uniquely by QQ first, then exact sender name.
        const qqMatch = uniqueSenders.filter(([sid]) => sid === subj);
        if (qqMatch.length === 1) {
          return { aboutQQ: qqMatch[0][0], aboutName: qqMatch[0][1], rejected: false };
        }
        const nameMatches = uniqueSenders.filter(([, sname]) => sname && sname === subj);
        if (nameMatches.length === 1) {
          return { aboutQQ: nameMatches[0][0], aboutName: nameMatches[0][1], rejected: false };
        }
        // Explicit subject failed to resolve uniquely: never silently attribute to a different speaker or drop QQ.
        return { aboutQQ: "", aboutName: "", rejected: true };
      }
      if (uniqueSenders.length === 1) {
        return { aboutQQ: uniqueSenders[0][0], aboutName: uniqueSenders[0][1], rejected: false };
      }
      // Multi-speaker batch without explicit subject: refuse unattributed personal / dangling TA facts.
      return { aboutQQ: "", aboutName: "", rejected: true };
    };
    const botQQ = String(cfg?.botQQ || "").trim();
    const isHumanBatchItem = (it) => {
      if (!it || it.isBot || it.is_bot || !it.text) return false;
      const sid = String(it.senderId || "").trim();
      if (!/^\d{5,15}$/.test(sid)) return false;
      if (botQQ && sid === botQQ) return false;
      if (typeof isNoMemoryUser === "function" && isNoMemoryUser(sid)) return false;
      return true;
    };
    for (const mem of inlineMemories.slice(0, 3)) {
      if (!(isOwner && cleanType === "private") && INLINE_AFFINITY_MEM_RE.test(String(mem.content || ""))) {
        continue;
      }
      const target = cleanType === "private"
        ? { aboutQQ: cleanId, aboutName: isOwner ? "老大" : "", rejected: false }
        : resolveGroupMemAuthor(mem);
      if (target.rejected) continue;
      if (!target.aboutQQ && target.memoryScope !== "group") continue;
      if (!target.aboutQQ && /^(?:ta(?![a-z0-9_-])|本人)/iu.test(String(mem.content || "").trim())) continue;
      if (!Array.isArray(batchItems) || typeof supportedMemoryEvidence !== "function") continue;
      const claim = String(mem.content || "");
      const nowTs = Date.now();
      let speakerQQ = "";
      let evidenceText = "";
      if (target.aboutQQ) {
        const matchedLines = [];
        for (const it of batchItems) {
          if (!isHumanBatchItem(it) || String(it.senderId).trim() !== target.aboutQQ) continue;
          const text = String(it.text).trim();
          if (supportedMemoryEvidence(
            { ts: nowTs, name: String(it.senderName || target.aboutName || "").trim(), text, isBotRow: false },
            "",
            claim,
          )) {
            matchedLines.push(text);
          }
        }
        if (!matchedLines.length) continue;
        evidenceText = matchedLines.join("；");
        speakerQQ = target.aboutQQ;
      } else {
        const matchedBySpeaker = new Map();
        for (const it of batchItems) {
          if (!isHumanBatchItem(it)) continue;
          const sid = String(it.senderId).trim();
          const text = String(it.text).trim();
          if (!text) continue;
          if (supportedMemoryEvidence(
            { ts: nowTs, name: String(it.senderName || "").trim(), text, isBotRow: false },
            "",
            claim,
          )) {
            if (!matchedBySpeaker.has(sid)) matchedBySpeaker.set(sid, { speakerQQ: sid, lines: [] });
            matchedBySpeaker.get(sid).lines.push(text);
          }
        }
        if (!matchedBySpeaker.size) continue;
        const picked = [...matchedBySpeaker.values()].at(-1);
        speakerQQ = picked.speakerQQ;
        evidenceText = picked.lines.join("；");
      }
      const resolvedSubject = target.memoryScope === "group"
        ? "群公共"
        : (target.aboutName || mem.subject || (cleanType === "private" && isOwner ? "老大" : ""));
      // P0-1: Local Qwen3-4B write verifier is strictly first-person-only and rejects group-public tags.
      // Only queue group-public inline memories into async audit in cloud / shadow_compare modes;
      // in default local mode, commit human-evidenced group-public tags directly!
      const rowNeedsAsyncAudit = target.memoryScope === "group"
        ? Boolean(auditCfg.auditRequired && auditCfg.mode !== "local")
        : needAsyncAudit;
      if (rowNeedsAsyncAudit) {
        try {
          const q = enqueuePendingInlineMemory({
            scope,
            subject: resolvedSubject,
            aboutQQ: target.aboutQQ,
            aboutName: target.aboutName,
            speakerQQ,
            memoryScope: target.memoryScope || "",
            content: mem.content,
            importance: mem.importance,
            tier: mem.tier,
            evidenceText,
            isOwner: Boolean(isOwner),
            forgetVersion: forgetVersionAtStart ?? "",
          });
          if (q?.ok && q.queued) pendingInlineMemories += 1;
        } catch {}
        continue;
      }
      if (forgetVersionAtStart !== null && typeof getForgetVersion === "function" && getForgetVersion() !== forgetVersionAtStart) {
        break;
      }
      try {
        const r = saveMemory({
          scope,
          subject: resolvedSubject,
          content: mem.content,
          importance: mem.importance,
          tier: mem.tier,
          aboutQQ: target.aboutQQ,
          aboutName: target.aboutName,
          speakerQQ,
          memoryScope: target.memoryScope || "",
          source: "inline",
          isOwner: Boolean(isOwner),
          expectedForgetVersion: forgetVersionAtStart,
        });
        if (r && !r.blocked) savedInlineMemories += 1;
      } catch {}
    }
    if (pendingInlineMemories > 0) {
      queueMicrotask(() => { drainPendingInlineMemories().catch(() => {}); });
    }
  }

  // Foreground <affinity .../> execution has been retired; affinity changes now run exclusively
  // in background distiller / owner manual commands. Keep affinityChangesApplied=0 for caller parity.
  const affinityChangesApplied = 0;

  const hasForcedSticker = !literalWork && Boolean(forcedStickerPath && fs.existsSync(forcedStickerPath));
  const isSilentText = !rawText || rawText === "NO_REPLY" || (!literalWork && /^NO_REPLY\b/.test(rawText));

  const noDelivery = () => ({
    ok: true, dryRun: Boolean(cfg.dryRun), targetType: cleanType, targetId: cleanId,
    sentCount: 0, savedInlineMemories, ...(pendingInlineMemories > 0 ? { pendingInlineMemories } : {}), affinityChangesApplied, messageIds: [], results: [],
  });

  const parts = isSilentText
    ? []
    : (!literalWork && cfg.splitReplies !== false
      ? rawText.split("|||").map((p) => p.trim()).filter((p) => p && p !== "NO_REPLY")
      : [rawText]);

  if (!parts.length && !hasForcedSticker) return noDelivery();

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
  if (!actions.length) return noDelivery();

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
      if (!literalWork && cleanType==="private" && cleanId===String(live.ownerQQ) &&
          actions.length===1 && /^<voice>[^<>\n]+<\/voice>$/.test(rawText) &&
          actions[i].segments.length===1 && actions[i].segments[0].type==="text") {
        const {phoneVoice}=await import("./phone-voice.mjs");
        const record=await phoneVoice(actions[i].segments[0].data.text).catch(()=>null);
        const fresh=loadConfig();
        if(fresh.paused || fresh.dryRun || fresh.botQQ!==cfg.botQQ || String(fresh.ownerQQ)!==cleanId){stopped="configChanged";break;}
        if(record){
          results.push(await sendSegmentsToTarget(resolveOneBotConnection(fresh),cleanType,cleanId,record));
          try { onSentSegments?.(actions[i].segments); } catch {}
          continue;
        }
      }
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
  return { ok: true, dryRun: false, targetType: cleanType, targetId: cleanId, sentCount: results.length, savedInlineMemories, ...(pendingInlineMemories > 0 ? { pendingInlineMemories } : {}), affinityChangesApplied, messageIds, results, filteredGroupText, deliveredText };
}

let pendingDrainInFlight = null;
let pendingInlineAuditorFactory = null;

/**
 * Allows the gateway / task runner to supply a configured unified fact auditor factory
 * (e.g. cloud or shadow_compare mode) for automatic pending inline memory draining.
 */
export function registerPendingInlineAuditorFactory(factoryFn) {
  pendingInlineAuditorFactory = typeof factoryFn === "function" ? factoryFn : null;
}

/**
 * Asynchronously verifies and commits queued personal inline memories grouped strictly by
 * identical (bot_id, scope, about_qq, evidence_text) — never mixing claims across different evidence pools.
 * Rechecks account, scope, opt-out, and forgetVersion immediately before commit.
 */
export async function drainPendingInlineMemories({ verifyFn = verifyLocalWriteFacts, factAuditor = null, cfg = null, limit = 24, pendingTtlMs = 24 * 3600_000 } = {}) {
  if (pendingDrainInFlight) return pendingDrainInFlight;
  pendingDrainInFlight = (async () => {
    const bot = getActiveBotId();
    if (!bot) return { processed: 0, saved: 0, rejected: 0, stale: 0, deferred: 0 };
    const rows = listPendingInlineMemories({ limit, botId: bot });
    if (!rows.length) return { processed: 0, saved: 0, rejected: 0, stale: 0, deferred: 0 };

    const effectiveCfg = cfg || loadConfig();
    const auditCfg = resolveAuditConfig(effectiveCfg);
    const useUnifiedAuditor = Boolean(factAuditor || (auditCfg.mode !== "local" && verifyFn === verifyLocalWriteFacts));
    const auditor = factAuditor
      || (useUnifiedAuditor && typeof pendingInlineAuditorFactory === "function" ? pendingInlineAuditorFactory(effectiveCfg) : null)
      || (useUnifiedAuditor ? resolveFactAuditor(effectiveCfg) : null);

    // R16-3: Shared atomic single-transaction commit helper used by BOTH unified and local pending inline paths!
    // Re-reads live row inside SQLite writer lock, verifies status === 'pending', checks TTL, live permissions,
    // unchanged fields, recomputes live evidenceDigest from liveRow, atomically claims status 'pending'->'done',
    // and commits saveMemory in the exact same savepoint.
    const commitVerifiedPendingRow = (origRow, { decisionObj = null, policyVersion = "" } = {}) => {
      const db = getDb();
      return inSavepoint(db, () => {
        const liveRow = getPendingInlineMemoryById(origRow.id, { botId: origRow.bot_id });
        if (!liveRow || liveRow.status !== "pending") return { outcome: "skipped_not_pending" };
        const nowCommit = Date.now();
        if (pendingTtlMs > 0 && nowCommit - (Number(liveRow.created_at) || 0) > pendingTtlMs) {
          completePendingInlineMemory(liveRow.id, "stale", { botId: origRow.bot_id, expectedStatus: "pending" });
          return { outcome: "stale" };
        }
        const liveOwnerQQ = String(loadConfig()?.ownerQQ || "").trim();
        const liveIsOwner = Boolean(liveRow.is_owner) && Boolean(
          liveOwnerQQ && (
            String(liveRow.speaker_qq || "") === liveOwnerQQ
            || String(liveRow.about_qq || "") === liveOwnerQQ
            || liveRow.scope === `private:${liveOwnerQQ}`
          )
        );
        if (
          getActiveBotId() !== liveRow.bot_id
          || !memoryScopeAllowed(liveRow.scope)
          || (liveRow.about_qq && isNoMemoryUser(liveRow.about_qq))
          || (liveRow.speaker_qq && isNoMemoryUser(liveRow.speaker_qq))
          || (liveRow.forget_version && String(getForgetVersion()) !== String(liveRow.forget_version))
          || Boolean(liveRow.is_owner) !== liveIsOwner
          || liveRow.id !== origRow.id
          || liveRow.bot_id !== origRow.bot_id
          || liveRow.scope !== origRow.scope
          || String(liveRow.subject ?? "") !== String(origRow.subject ?? "")
          || liveRow.content !== origRow.content
          || Number(liveRow.importance) !== Number(origRow.importance)
          || Number(liveRow.tier) !== Number(origRow.tier)
          || String(liveRow.about_qq ?? "") !== String(origRow.about_qq ?? "")
          || String(liveRow.about_name ?? "") !== String(origRow.about_name ?? "")
          || String(liveRow.speaker_qq ?? "") !== String(origRow.speaker_qq ?? "")
          || String(liveRow.memory_scope ?? "") !== String(origRow.memory_scope ?? "")
          || Boolean(liveRow.is_owner) !== Boolean(origRow.is_owner)
          || String(liveRow.evidence_text ?? "") !== String(origRow.evidence_text ?? "")
          || String(liveRow.forget_version ?? "") !== String(origRow.forget_version ?? "")
          || Number(liveRow.created_at) !== Number(origRow.created_at)
        ) {
          completePendingInlineMemory(liveRow.id, "stale", { botId: origRow.bot_id, expectedStatus: "pending" });
          return { outcome: "stale" };
        }
        if (decisionObj) {
          const liveDigest = computeWriteEvidenceDigest({
            botId: liveRow.bot_id,
            scope: liveRow.scope,
            operation: "inline",
            speakerQQ: liveRow.speaker_qq,
            aboutQQ: liveRow.about_qq,
            utterance: liveRow.evidence_text,
            claim: liveRow.content,
            candidateId: `pending:${liveRow.id}`,
            forgetVersion: String(liveRow.forget_version ? getForgetVersion() : ""),
            subject: String(liveRow.subject || ""),
            importance: Number.isFinite(Number(liveRow.importance)) ? Number(liveRow.importance) : 3,
            tier: Number.isFinite(Number(liveRow.tier)) ? Number(liveRow.tier) : 2,
            aboutName: String(liveRow.about_name || ""),
            memoryScope: String(liveRow.memory_scope || ""),
            isOwner: liveIsOwner,
            policyVersion,
          });
          if (!verifyDecisionMatchesLiveEvidence(decisionObj, liveDigest)) {
            completePendingInlineMemory(liveRow.id, "stale", { botId: origRow.bot_id, expectedStatus: "pending" });
            return { outcome: "stale" };
          }
        }
        const claimed = completePendingInlineMemory(liveRow.id, "done", { botId: origRow.bot_id, expectedStatus: "pending" });
        if (!claimed) return { outcome: "skipped_not_pending" };
        const res = saveMemory({
          scope: liveRow.scope,
          subject: liveRow.subject || (liveRow.memory_scope === "group" ? "群公共" : ""),
          content: liveRow.content,
          importance: liveRow.importance,
          tier: liveRow.tier,
          aboutQQ: liveRow.about_qq,
          aboutName: liveRow.about_name,
          speakerQQ: liveRow.speaker_qq,
          memoryScope: liveRow.memory_scope,
          source: "inline",
          isOwner: liveIsOwner,
          expectedForgetVersion: liveRow.forget_version || null,
          botId: liveRow.bot_id,
        });
        if (!res || res.blocked) {
          completePendingInlineMemory(liveRow.id, "rejected", { botId: origRow.bot_id, expectedStatus: "done" });
          return { outcome: "rejected" };
        }
        return { outcome: "saved" };
      });
    };

    // Group strictly by (bot_id, scope, speaker_qq, about_qq, about_name, memory_scope, evidence_text, forget_version)
    const groups = new Map();
    const preAuditNow = Date.now();
    let saved = 0, rejected = 0, stale = 0, deferred = 0;
    for (const row of rows) {
      // R16-T08: Pre-audit TTL enforcement before sending to ANY model!
      if (pendingTtlMs > 0 && preAuditNow - (Number(row.created_at) || 0) > pendingTtlMs) {
        if (completePendingInlineMemory(row.id, "stale", { botId: row.bot_id, expectedStatus: "pending" })) stale += 1;
        continue;
      }
      const gKey = [
        row.bot_id, row.scope, row.speaker_qq, row.about_qq, row.about_name,
        row.memory_scope, row.evidence_text, row.forget_version,
      ].join("\x1f");
      if (!groups.has(gKey)) groups.set(gKey, []);
      groups.get(gKey).push(row);
    }

    for (const group of groups.values()) {
      const first = group[0];
      if (getActiveBotId() !== first.bot_id || !memoryScopeAllowed(first.scope)
          || (first.about_qq && isNoMemoryUser(first.about_qq))
          || (first.speaker_qq && isNoMemoryUser(first.speaker_qq))
          || (first.forget_version && String(getForgetVersion()) !== String(first.forget_version))) {
        for (const r of group) {
          if (completePendingInlineMemory(r.id, "stale", { botId: first.bot_id, expectedStatus: "pending" })) stale += 1;
        }
        continue;
      }

      if (useUnifiedAuditor && auditor) {
        const policyVersion = auditor.policyVersion || auditCfg.policyVersion;
        const wRes = await auditor.auditWriteFacts({
          botId: first.bot_id,
          scope: first.scope,
          operation: "inline",
          speakerQQ: first.speaker_qq,
          aboutQQ: first.about_qq,
          speakerName: first.about_name || (first.memory_scope === "group" ? String(first.subject || "群成员") : ""),
          utterance: first.evidence_text,
          forgetVersion: String(first.forget_version || ""),
          isAborted: () => (
            getActiveBotId() !== first.bot_id || !memoryScopeAllowed(first.scope)
            || (first.about_qq && isNoMemoryUser(first.about_qq))
            || (first.speaker_qq && isNoMemoryUser(first.speaker_qq))
            || (first.forget_version && String(getForgetVersion()) !== String(first.forget_version))
          ),
          claims: group.map(r => ({
            candidateId: `pending:${r.id}`,
            claim: r.content,
            operation: "inline",
            subject: String(r.subject || ""),
            importance: Number.isFinite(Number(r.importance)) ? Number(r.importance) : 3,
            tier: Number.isFinite(Number(r.tier)) ? Number(r.tier) : 2,
            aboutName: String(r.about_name || ""),
            memoryScope: String(r.memory_scope || ""),
            isOwner: Boolean(r.is_owner),
          })),
        });
        const nowMs = Date.now();
        for (let i = 0; i < group.length; i++) {
          const r = group[i];
          const dec = wRes.decisions[i];
          if (dec?.decision === "reject") {
            if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
            continue;
          }
          if (dec?.decision !== "approve") {
            const liveCheck = getPendingInlineMemoryById(r.id, { botId: first.bot_id });
            if (!liveCheck || liveCheck.status !== "pending") continue;
            if (pendingTtlMs > 0 && nowMs - (Number(liveCheck.created_at) || 0) > pendingTtlMs) {
              if (completePendingInlineMemory(r.id, "stale", { botId: first.bot_id, expectedStatus: "pending" })) stale += 1;
            } else {
              deferred += 1;
            }
            continue;
          }
          try {
            const tx = commitVerifiedPendingRow(r, { decisionObj: dec, policyVersion });
            if (tx.outcome === "saved") saved += 1;
            else if (tx.outcome === "stale") stale += 1;
            else if (tx.outcome === "rejected") rejected += 1;
          } catch {
            if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
          }
        }
        continue;
      }

      // P0-1: In pure local mode, never send group-public rows to first-person-only local verifier;
      // commit directly via atomic 15-field commitVerifiedPendingRow().
      if (first.memory_scope === "group") {
        for (const r of group) {
          try {
            const tx = commitVerifiedPendingRow(r);
            if (tx.outcome === "saved") saved += 1;
            else if (tx.outcome === "stale") stale += 1;
            else if (tx.outcome === "rejected") rejected += 1;
          } catch {
            if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
          }
        }
        continue;
      }

      let keptIndices = null;
      if (typeof verifyFn === "function") {
        try {
          keptIndices = await verifyFn(first.evidence_text, group.map(r => r.content), first.about_name || "");
        } catch {
          keptIndices = null;
        }
      }
      if (!Array.isArray(keptIndices)) {
        // S3-P1-1: Verifier unavailable -> keep pending for retry unless TTL expired (never permanently reject!)
        const nowMs = Date.now();
        for (const r of group) {
          const liveCheck = getPendingInlineMemoryById(r.id, { botId: first.bot_id });
          if (!liveCheck || liveCheck.status !== "pending") continue;
          if (pendingTtlMs > 0 && nowMs - (Number(liveCheck.created_at) || 0) > pendingTtlMs) {
            if (completePendingInlineMemory(r.id, "stale", { botId: first.bot_id, expectedStatus: "pending" })) stale += 1;
          } else {
            deferred += 1;
          }
        }
        continue;
      }
      const approved = new Set(keptIndices);
      for (let i = 0; i < group.length; i++) {
        const r = group[i];
        if (!approved.has(i + 1)) {
          if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
          continue;
        }
        try {
          const tx = commitVerifiedPendingRow(r);
          if (tx.outcome === "saved") saved += 1;
          else if (tx.outcome === "stale") stale += 1;
          else if (tx.outcome === "rejected") rejected += 1;
        } catch {
          if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
        }
      }
    }
    return { processed: rows.length, saved, rejected, stale, deferred };
  })();
  try {
    return await pendingDrainInFlight;
  } finally {
    pendingDrainInFlight = null;
  }
}

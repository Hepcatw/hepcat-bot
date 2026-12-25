// Smart message-completeness debounce powered by shared local debouncer-small ONNX classifier.
// Inspired by AuraBot's two-tier (quietUntil / incomplete + maxWait cap) strategy:
//   - Complete utterance (score >= 0.8): normal base debounce (default 5s)
//   - Incomplete / lead-in / media-without-caption / short fragment burst: extended wait (default 15s)
//   - Hard cap from first buffered message: maxWaitMs (default 50s)

import { existsSync } from "node:fs";
import {
  SHARED_ML_SOCK,
  ensureSharedMlDaemon,
  requestSharedMlDaemon,
} from "./local-vector.mjs";

export const SMART_DEBOUNCE_THRESHOLD = 0.8;
export const DEFAULT_SMART_INCOMPLETE_MS = 15_000;
export const DEFAULT_SMART_MAX_WAIT_MS = 50_000;

export function isConversationLeadIn(text) {
  const clean = String(text || "").trim();
  if (!clean) return false;
  return /^(?:[哦噢喔哎诶啊嗯][，,、 ]*)?(?:对了|我(?:突然|刚刚|刚才)?想起来了|我想说(?:的是)?|我想问(?:你)?(?:个事|一下)?|是这样的|就是|比如(?:说)?|还有(?:一件事|个事)|话说|顺便(?:说一下|问一下|提一句)?|等一下|等会)[，,。.…：:\s]*$/u.test(clean);
}

export function isShortHanFragment(text) {
  const clean = String(text || "").trim();
  return /^\p{Script=Han}{1,4}$/u.test(clean);
}

export function hasExplicitEnding(text) {
  const clean = String(text || "").trim();
  if (!clean) return false;
  return /[。！？!?～~了啦吗呢吧呀嘛哦喔哟哈啊的]$/u.test(clean)
    || /^(?:好的?|收到|谢谢|明白|可以|没错|嗯嗯?|ok|okay)$/iu.test(clean);
}

export async function scoreMessageCompleteness(text) {
  const clean = String(text || "").trim();
  if (!clean) return null;
  try {
    if (!existsSync(SHARED_ML_SOCK)) {
      await ensureSharedMlDaemon();
    }
    if (!existsSync(SHARED_ML_SOCK)) return null;
    const resp = await requestSharedMlDaemon("/complete", { text: clean }, 2500);
    return typeof resp?.score === "number" && Number.isFinite(resp.score) ? resp.score : null;
  } catch {
    const started = await ensureSharedMlDaemon();
    if (!started) return null;
    try {
      const resp = await requestSharedMlDaemon("/complete", { text: clean }, 2500);
      return typeof resp?.score === "number" && Number.isFinite(resp.score) ? resp.score : null;
    } catch {
      return null;
    }
  }
}

export function stripMediaPlaceholders(text) {
  return String(text || "")
    .replace(/\[(?:图片|视频|语音|文件|表情|商城表情|动画表情|合并转发|戳一戳)(?::[^\]]*)?\]/g, " ")
    .replace(/@\d{5,15}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Evaluate smart debounce delay for a buffered batch of messages from a speaker.
 * Returns { delayMs, reason, score }.
 */
export async function evaluateSmartDebounceDelay({
  texts = [],
  latestText = "",
  hasMedia = false,
  baseDelayMs = 5000,
  incompleteDelayMs = DEFAULT_SMART_INCOMPLETE_MS,
  maxWaitMs = DEFAULT_SMART_MAX_WAIT_MS,
  firstAtMs = Date.now(),
  nowMs = Date.now(),
  threshold = SMART_DEBOUNCE_THRESHOLD,
} = {}) {
  const safeBase = Math.max(0, Number(baseDelayMs) || 0);
  const safeIncomplete = Math.max(safeBase, Number(incompleteDelayMs) || DEFAULT_SMART_INCOMPLETE_MS);
  const safeMaxWait = Math.max(safeBase, Number(maxWaitMs) || DEFAULT_SMART_MAX_WAIT_MS);
  const remainingCap = Math.max(0, (firstAtMs + safeMaxWait) - nowMs);
  const clampDelay = (ms) => Math.max(0, Math.min(ms, remainingCap));

  if (safeBase === 0) {
    return { delayMs: 0, reason: "zero_delay", score: null };
  }

  const cleanList = (texts || []).map((t) => stripMediaPlaceholders(t)).filter(Boolean);
  const cleanLatest = stripMediaPlaceholders(latestText || cleanList[cleanList.length - 1] || "");

  // 1. Media/forward without caption -> wait longer for user's follow-up text
  if (hasMedia && !cleanLatest) {
    return { delayMs: clampDelay(safeIncomplete), reason: "awaiting_caption", score: null };
  }

  // 2. Explicit conversation lead-in ("对了", "我想说的是", "还有一件事")
  if (cleanLatest && isConversationLeadIn(cleanLatest)) {
    return { delayMs: clampDelay(safeIncomplete), reason: "lead_in", score: null };
  }

  // 3. Consecutive short 1-4 Han fragments without sentence ending (e.g. 3+ short bursts)
  let shortRun = 0;
  for (let i = cleanList.length - 1; i >= 0; i--) {
    if (isShortHanFragment(cleanList[i])) shortRun += 1;
    else break;
  }
  const explicitEnd = hasExplicitEnding(cleanLatest);
  if (shortRun >= 3 && !explicitEnd) {
    return { delayMs: clampDelay(safeIncomplete), reason: `short_fragment_run(${shortRun})`, score: null };
  }

  if (!cleanLatest) {
    return { delayMs: clampDelay(safeBase), reason: "empty_text", score: null };
  }

  // 4. Local debouncer-small ONNX completeness scoring
  const combined = cleanList.join("\n").slice(-240) || cleanLatest;
  const score = await scoreMessageCompleteness(combined);
  if (score === null) {
    return { delayMs: clampDelay(safeBase), reason: "model_unavailable", score: null };
  }

  let effectiveScore = score;
  if (cleanList.length >= 2 && isShortHanFragment(cleanLatest) && !explicitEnd && score >= threshold) {
    const tailScore = await scoreMessageCompleteness(cleanLatest);
    if (tailScore !== null) effectiveScore = Math.min(score, tailScore);
  }

  if (effectiveScore < threshold) {
    return {
      delayMs: clampDelay(safeIncomplete),
      reason: `incomplete(score=${effectiveScore.toFixed(2)})`,
      score: effectiveScore,
    };
  }

  return {
    delayMs: clampDelay(safeBase),
    reason: `complete(score=${effectiveScore.toFixed(2)})`,
    score: effectiveScore,
  };
}

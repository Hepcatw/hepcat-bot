import {cleanField} from "./verify-input.mjs";
import {rerankLocalPairs} from "./reranker.mjs";
import * as verifier from "./verifier.mjs";

const INTRO_PROTO_SUBJECT = "全面介绍一下某人的个人简介、背景、特点和整体资料，你对TA了解多少，TA是什么样的人，讲讲TA";
const INTRO_PROTO_SELF = "介绍一下我自己，你对我了解多少，你知道我多少，说说我是什么样的人";
const INTRO_PROTO_SPECIFIC = "询问某人的单一事实细节或日常近况，比如问TA是哪里人、在哪、在干嘛、喜欢什么、用什么";
const INTRO_RERANK_FLOOR = -0.8;
const SPECIFIC_CONFIDENT = 2.0;
const SPECIFIC_MARGIN = 1.5;
const PURE_CONTINUATION_RE = /^(?:再)?(?:详细点|详细一点|具体点|具体一点|展开说说|展开讲讲|多说说|多讲讲|再详细点|再具体点)[。！？!?～~]*$/u;

export function isPureIntroContinuation(query) {
  const clean = cleanField(String(query ?? "").normalize("NFKC"), 64);
  if (!clean || clean.length > 24 || /[\[\]]/.test(clean)) return false;
  return PURE_CONTINUATION_RE.test(clean);
}

export function buildIntroContinuationQuery(previousHumanQuery, currentHumanQuery) {
  const prev = cleanField(String(previousHumanQuery ?? "").normalize("NFKC"), 300);
  const curr = cleanField(String(currentHumanQuery ?? "").normalize("NFKC"), 64);
  if (!prev || !curr || !isPureIntroContinuation(curr)) return "";
  if (/[\[\]]/.test(prev) || /[\[\]]/.test(curr)) return "";
  const combined = `${prev.replace(/[。；;！!？?\s]+$/u, "")}。${curr}`;
  if (combined.length > 300) return "";
  return combined;
}

// Two-stage neural intro-intent classifier (bge-reranker-base screen -> Qwen3-4B decision).
// Returns "subject" | "self" | "none", or null when local neural verification is unavailable.
export async function classifyIntroIntent(query, {speakerName = "", targetName = "", targetNames = [], hasSubject, hasStrongSubject, hasSelf = true} = {}) {
  const rawInput = String(query ?? "");
  // Fail closed on raw length BEFORE whitespace folding/truncation so padded long queries
  // with a trailing attribute qualifier can never be clipped into a full introduction.
  if (rawInput.length > 300) return "none";
  const rawClean = cleanField(rawInput, Number.MAX_SAFE_INTEGER);
  if (!rawClean || rawClean.length > 300) return "none";
  const clean = rawClean;
  if (typeof verifier.verifyLocalIntroIntent !== "function") return null;

  const subjectEnabled = hasSubject ?? Boolean(String(targetName || "").trim() || (Array.isArray(targetNames) && targetNames.some(Boolean)));
  const strongSubject = hasStrongSubject ?? subjectEnabled;
  const selfEnabled = Boolean(hasSelf);
  if (!subjectEnabled && !selfEnabled) return "none";

  const aliases = [...new Set([targetName, ...(Array.isArray(targetNames) ? targetNames : [])]
    .map(s => String(s || "").normalize("NFKC").trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);

  // Case-insensitive literal replacement with structural boundaries for 1-char aliases
  // so folded/lowercase queries match mixed-case nicknames without mangling CJK words (e.g. "鼠标坏了").
  const isSingleBoundary = (ch, isAscii) => !ch || /[\s\p{P}\p{S}]/u.test(ch) || (!isAscii && /[a-z0-9_]/i.test(ch));
  const replaceAlias = (text, needle, rep, { allowHalfBoundary = false } = {}) => {
    if (!needle) return text;
    if ([...needle].length === 1) {
      const isAscii = /^[a-z0-9_]$/i.test(needle);
      const lower = text.toLowerCase(), nLow = needle.toLowerCase();
      let out = "", pos = 0;
      for (let idx = lower.indexOf(nLow, pos); idx >= 0; idx = lower.indexOf(nLow, pos)) {
        const left = text[idx - 1] || "", right = text[idx + needle.length] || "";
        const okL = isSingleBoundary(left, isAscii), okR = isSingleBoundary(right, isAscii);
        if (allowHalfBoundary ? (okL || okR) : (okL && okR)) {
          out += text.slice(pos, idx) + rep;
        } else {
          out += text.slice(pos, idx + needle.length);
        }
        pos = idx + needle.length;
      }
      return out + text.slice(pos);
    }
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text.replace(new RegExp(escaped, "giu"), rep);
  };

  // Structural guard: a bare name with no remaining lexical content is never an introduction request.
  let remainder = clean.normalize("NFKC");
  for (const name of aliases) remainder = replaceAlias(remainder, name, " ");
  const remCore = remainder.replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!remCore) return "none";

  // Stage 1: fast bge-reranker-base prototype screen (~20-40ms on ARM64) avoids invoking Qwen3-4B
  // on ordinary greetings, banter, or specific attribute queries.
  // For Stage 1 prototype matching only, normalize single-char aliases at a left or right structural
  // boundary (e.g. "介绍一下鼠" -> "介绍一下某人") while keeping raw `clean` unmodified for Qwen3-4B.
  let normalized = clean.normalize("NFKC");
  for (const name of aliases) {
    normalized = replaceAlias(normalized, name, "某人", { allowHalfBoundary: true });
  }
  const protos = [];
  if (subjectEnabled) protos.push(INTRO_PROTO_SUBJECT);
  if (selfEnabled) protos.push(INTRO_PROTO_SELF);
  const introCount = protos.length;
  protos.push(INTRO_PROTO_SPECIFIC);
  const scores = await rerankLocalPairs(cleanField(normalized, 200), protos, {maxLen: 128});
  if (scores === null) {
    // When Stage 1 reranker is unavailable, enforce the exact same fail-closed policy as
    // retriever.mjs and context-prompt.mjs: never escalate non-question declarative statements,
    // self-only chat, or weak 1-char hits to Qwen3-4B — require both a strong explicit subject
    // and explicit question punctuation (`?`/`？`). Live BGE (`scores !== null`) handles all
    // non-question intro phrasings natively.
    if (!strongSubject || !/[?？]/u.test(clean)) return "none";
  } else {
    const introScore = Math.max(...scores.slice(0, introCount));
    const specificScore = scores[introCount];
    if (introScore < INTRO_RERANK_FLOOR) return "none";
    // High-confidence specific-fact or casual-status queries bypass Stage 2 Qwen3-4B
    // so they neither incur extra latency nor evict the main verifier's KV cache.
    if (Number.isFinite(specificScore) && specificScore >= SPECIFIC_CONFIDENT && specificScore - introScore >= SPECIFIC_MARGIN) {
      return "none";
    }
  }

  // Stage 2: Qwen3-4B semantic classification ("subject" | "self" | "none").
  return verifier.verifyLocalIntroIntent(clean, speakerName, subjectEnabled ? targetName : "");
}

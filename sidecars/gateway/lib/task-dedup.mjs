// Private task queue deduplication & tier-upgrade preemption helper (0-token).
import crypto from "node:crypto";

const TIER_RANK = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
});

export const DEDUP_MIN_CHARS = 12;
export const DEDUP_COMPLETED_TTL_MS = 10 * 60 * 1000;

export function extractTierFromModel(modelId) {
  const s = String(modelId || "").trim().toLowerCase();
  const m = s.match(/(?:^|[-_])(xhigh|high|medium|low)$/);
  return m ? m[1] : "";
}

export function getTierRank(tierOrModel) {
  const s = String(tierOrModel || "").trim().toLowerCase();
  if (TIER_RANK[s]) return TIER_RANK[s];
  const fromModel = extractTierFromModel(s);
  return TIER_RANK[fromModel] || 0;
}

export function normalizeTaskText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function computeTaskFingerprint(text, { hasMedia = false, isPoke = false } = {}) {
  if (hasMedia || isPoke) return "";
  const norm = normalizeTaskText(text);
  // Short conversational turns ("好", "继续", "下一步", "重试") must never be deduplicated.
  if (norm.length < DEDUP_MIN_CHARS) return "";
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/**
 * Decide how to handle a newly flushed private task against:
 *  - activeRun: currently executing run for this chatKey (if any)
 *  - lastCompleted: most recent successfully completed run for this chatKey (if any)
 * Returns:
 *  - { action: "run" }
 *  - { action: "skip_inflight", activeRun }
 *  - { action: "preempt_inflight", activeRun }
 *  - { action: "skip_recent_done", lastCompleted }
 */
export function evaluatePrivateTaskDedup({
  fingerprint,
  desiredTierRank = 0,
  activeRun = null,
  lastCompleted = null,
  nowMs = Date.now(),
  completedTtlMs = DEDUP_COMPLETED_TTL_MS,
} = {}) {
  if (!fingerprint) return { action: "run" };

  if (activeRun && activeRun.fingerprint && activeRun.fingerprint === fingerprint) {
    const activeRank = Number(activeRun.tierRank) || 0;
    if (desiredTierRank > 0 && activeRank > 0 && desiredTierRank > activeRank) {
      return { action: "preempt_inflight", activeRun };
    }
    return { action: "skip_inflight", activeRun };
  }

  if (
    lastCompleted
    && lastCompleted.fingerprint
    && lastCompleted.fingerprint === fingerprint
    && (nowMs - Number(lastCompleted.finishedAt || 0)) <= completedTtlMs
  ) {
    const doneRank = Number(lastCompleted.tierRank) || 0;
    if (desiredTierRank > 0 && doneRank > 0 && desiredTierRank > doneRank) {
      return { action: "run" };
    }
    return { action: "skip_recent_done", lastCompleted };
  }

  return { action: "run" };
}

// Shared deterministic lifecycle & expiration predicates for events, follow-ups,
// exposure cooldowns, and auto-extracted communication preferences.
// Single source of truth reused by read-time cues, readonly queries, and background pruning.
// Zero natural-language regexes; pure UTC+8 / business-timestamp arithmetic.

export const DAY_MS = 86_400_000;
export const FOLLOW_UP_EXPIRY_MS = 14 * DAY_MS;
export const EVENT_END_EXPIRY_MS = 14 * DAY_MS;
export const POSTPONED_OR_UNDATED_EXPIRY_MS = 30 * DAY_MS;
export const CLOSED_HISTORY_GRACE_MS = 30 * DAY_MS;
export const CUE_EXPOSURE_RETENTION_MS = 7 * DAY_MS;
export const AUTO_STYLE_EXPIRY_MS = 60 * DAY_MS;
const FUTURE_CLOCK_SKEW_MS = 5 * 60_000;

export const TERMINATED_EVENT_STATUSES = new Set(["happened", "cancelled", "revoked"]);
export const ELIGIBLE_EVENT_STATUSES = new Set(["planned", "confirmed", "postponed", "unconfirmed"]);

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    const v = JSON.parse(String(raw));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Effective end timestamp [start, end) for a dated event.
 * - Multi-day explicit end > start uses event_end_at.
 * - Day-precision start (Shanghai 00:00) + DAY_MS is exact next Shanghai midnight.
 * - Exact timestamp without explicit end uses conservative +24h calculation boundary
 *   (never displayed externally as a factual end time).
 */
export function computeEventEffectiveEnd(row) {
  const start = Number(row?.event_start_at) || 0;
  if (start <= 0) return 0;
  const end = Number(row?.event_end_at) || 0;
  return end > start ? end : (start + DAY_MS);
}

export function isPostponedWithoutNewDate(row) {
  const st = String(row?.event_status || "").trim().toLowerCase();
  if (st !== "postponed") return false;
  const start = Number(row?.event_start_at) || 0;
  const orig = Number(row?.original_start_at) || 0;
  return start <= 0 || orig <= 0 || start === orig;
}

/**
 * When an event is postponed without a confirmed new date, any follow-up anchored to
 * the old cancelled schedule is invalidated; only an explicit independent follow-up
 * strictly beyond both the old schedule and the postponement statement survives.
 */
export function isFollowUpInvalidatedByPostponement(row) {
  if (!isPostponedWithoutNewDate(row)) return false;
  const followUpAt = Number(row?.follow_up_at) || 0;
  if (followUpAt <= 0) return false;
  const oldAnchor = Math.max(
    Number(row?.original_start_at) || 0,
    Number(row?.event_start_at) || 0,
    Number(row?.said_at) || 0,
  );
  return oldAnchor > 0 && followUpAt <= oldAnchor + DAY_MS;
}

export function isFollowUpOverdue(row, nowMs = Date.now()) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.revocation_fence) > 0) return false;
  const followUpAt = Number(row.follow_up_at) || 0;
  if (followUpAt <= 0) return false;
  if (Number(row.follow_up_done) !== 0) return false;
  if (String(row.follow_up_closed_reason || "").trim()) return false;
  // Exact boundary (nowMs === followUpAt + 14d) stays active; strictly > is overdue.
  return nowMs > followUpAt + FOLLOW_UP_EXPIRY_MS;
}

export function isFollowUpActive(row, nowMs = Date.now()) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.revocation_fence) > 0) return false;
  const st = String(row.event_status || "").trim().toLowerCase();
  if (TERMINATED_EVENT_STATUSES.has(st)) return false;
  const followUpAt = Number(row.follow_up_at) || 0;
  if (followUpAt <= 0) return false;
  if (Number(row.follow_up_done) !== 0) return false;
  if (String(row.follow_up_closed_reason || "").trim()) return false;
  if (isFollowUpInvalidatedByPostponement(row)) return false;
  return nowMs <= followUpAt + FOLLOW_UP_EXPIRY_MS;
}

/**
 * Evaluates structured event lifecycle WITHOUT overwriting original `event_status`.
 * Separates proactive eligibility, active/closed status, and historical outcome.
 */
export function computeEventLifecycle(row, nowMs = Date.now()) {
  const none = {
    hasEvent: false,
    active: false,
    lifecycle: "none",
    outcome: "none",
    effectiveEnd: 0,
    closeBoundaryMs: 0,
    shouldAutoClose: false,
  };
  if (!row) return none;
  const st = String(row.event_status || "").trim().toLowerCase();
  const start = Number(row.event_start_at) || 0;
  const orig = Number(row.original_start_at) || 0;
  const closedAt = Number(row.event_closed_at) || 0;
  const closeReason = String(row.event_close_reason || "").trim().toLowerCase();
  const effectiveEnd = computeEventEffectiveEnd(row);

  if (Number(row.revocation_fence) > 0 || st === "revoked") {
    return {
      hasEvent: Boolean(start > 0 || st),
      active: false,
      lifecycle: "revoked",
      outcome: "revoked",
      effectiveEnd,
      closeBoundaryMs: closedAt || Number(row.revocation_fence) || 0,
      shouldAutoClose: false,
    };
  }
  if (st === "cancelled") {
    return {
      hasEvent: true,
      active: false,
      lifecycle: "cancelled",
      outcome: "cancelled",
      effectiveEnd,
      closeBoundaryMs: closedAt || Number(row.said_at) || Number(row.created_at) || 0,
      shouldAutoClose: false,
    };
  }
  if (st === "happened") {
    return {
      hasEvent: true,
      active: false,
      lifecycle: "happened",
      outcome: "happened",
      effectiveEnd,
      closeBoundaryMs: closedAt || effectiveEnd || Number(row.said_at) || Number(row.created_at) || 0,
      shouldAutoClose: false,
    };
  }

  const hasStructuredEvent = start > 0 || ELIGIBLE_EVENT_STATUSES.has(st);
  if (!hasStructuredEvent) return none;

  // Compute deterministic business close boundary independent of maintenance run time.
  let closeBoundaryMs = 0;
  let isPostponedUndated = false;
  let isUndatedPlan = false;
  if (st === "postponed" && (start <= 0 || orig <= 0 || start === orig)) {
    isPostponedUndated = true;
    const anchor = Number(row.said_at) || Number(row.created_at) || 0;
    if (anchor <= 0) {
      return {
        hasEvent: true,
        active: false,
        lifecycle: "needs_review",
        outcome: "unknown",
        effectiveEnd: 0,
        closeBoundaryMs: 0,
        shouldAutoClose: false,
      };
    }
    closeBoundaryMs = anchor + POSTPONED_OR_UNDATED_EXPIRY_MS;
  } else if (start > 0) {
    closeBoundaryMs = effectiveEnd + EVENT_END_EXPIRY_MS;
  } else {
    isUndatedPlan = true;
    const anchor = Number(row.said_at) || Number(row.created_at) || 0;
    if (anchor <= 0) {
      return {
        hasEvent: true,
        active: false,
        lifecycle: "needs_review",
        outcome: "unknown",
        effectiveEnd: 0,
        closeBoundaryMs: 0,
        shouldAutoClose: false,
      };
    }
    closeBoundaryMs = anchor + POSTPONED_OR_UNDATED_EXPIRY_MS;
  }

  if (closedAt > 0 || closeReason === "expired") {
    return {
      hasEvent: true,
      active: false,
      lifecycle: "expired",
      outcome: "unknown",
      effectiveEnd,
      closeBoundaryMs: closedAt || closeBoundaryMs,
      shouldAutoClose: false,
    };
  }

  if (nowMs > closeBoundaryMs) {
    return {
      hasEvent: true,
      active: false,
      lifecycle: "expired",
      outcome: "unknown",
      effectiveEnd,
      closeBoundaryMs,
      shouldAutoClose: true,
    };
  }

  if (isPostponedUndated) {
    return {
      hasEvent: true,
      active: false,
      lifecycle: "postponed_undated",
      outcome: "unknown",
      effectiveEnd: 0,
      closeBoundaryMs,
      shouldAutoClose: false,
    };
  }
  if (isUndatedPlan) {
    return {
      hasEvent: true,
      active: false,
      lifecycle: "undated_plan",
      outcome: "pending",
      effectiveEnd: 0,
      closeBoundaryMs,
      shouldAutoClose: false,
    };
  }

  return {
    hasEvent: true,
    active: true,
    lifecycle: "active",
    outcome: "pending",
    effectiveEnd,
    closeBoundaryMs,
    shouldAutoClose: false,
  };
}

/**
 * Deterministic archival retention floor for valid structured events and follow-ups.
 * Prevents future scheduled events (e.g. T1 exam 2 months ahead) from expiring before
 * occurring, and grants a fixed 30-day history grace after business close boundary
 * without shifting forward on repeated maintenance or faking access counts.
 * Explicit `valid_until`, opt-outs, and revocation fences still take precedence.
 */
export function computeEventRetentionFloor(row, nowMs = Date.now()) {
  if (!row || Number(row.revocation_fence) > 0) return 0;
  const st = String(row.event_status || "").trim().toLowerCase();
  if (st === "cancelled" || st === "revoked") return 0;

  let floor = 0;
  const lc = computeEventLifecycle(row, nowMs);
  if (lc.hasEvent && lc.closeBoundaryMs > 0) {
    floor = Math.max(floor, lc.closeBoundaryMs + CLOSED_HISTORY_GRACE_MS);
  }
  const followUpAt = Number(row.follow_up_at) || 0;
  if (followUpAt > 0 && !isFollowUpInvalidatedByPostponement(row)) {
    floor = Math.max(floor, followUpAt + FOLLOW_UP_EXPIRY_MS + CLOSED_HISTORY_GRACE_MS);
  }
  return floor;
}

/**
 * Evaluates whether `user_profiles.style` is valid, locked, or expired (60d without fresh evidence).
 * NEVER uses whole-profile `updated_at` to extend an auto-extracted style.
 * Missing/corrupt/mismatched/future-skewed evidence disables proactive injection without
 * auto-deleting legacy manual profile text.
 */
export function evaluateAutoStyleState(profileRow, { chatKey = "", speakerId = "", nowMs = Date.now() } = {}) {
  const style = String(profileRow?.style || "").trim();
  if (!style) {
    return { allowed: false, locked: false, expired: false, invalidEvidence: false, style: "", evidence: null };
  }
  const ownerFields = parseJsonSafe(profileRow?.owner_fields_json, []);
  const locked = Array.isArray(ownerFields) && ownerFields.includes("style");
  if (locked) {
    return { allowed: true, locked: true, expired: false, invalidEvidence: false, style, evidence: null };
  }

  const evidenceMap = parseJsonSafe(profileRow?.evidence_json, {});
  const ev = evidenceMap && typeof evidenceMap === "object" ? evidenceMap.style : null;
  if (!ev || typeof ev !== "object") {
    return { allowed: false, locked: false, expired: false, invalidEvidence: true, style, evidence: null };
  }

  const uid = String(speakerId || profileRow?.user_id || "").trim();
  const evText = String(ev.text || "").trim();
  const evSpeaker = String(ev.speaker || "").trim();
  const evChatKey = String(ev.chatKey || "").trim();
  const evAt = Number(ev.at);

  // Evidence must match current style text, speaker, optional scope, and sane non-future timestamp.
  if (!evText || evText !== style) {
    return { allowed: false, locked: false, expired: false, invalidEvidence: true, style, evidence: ev };
  }
  if (uid && evSpeaker && evSpeaker !== uid) {
    return { allowed: false, locked: false, expired: false, invalidEvidence: true, style, evidence: ev };
  }
  if (chatKey && evChatKey !== chatKey) {
    return { allowed: false, locked: false, expired: false, invalidEvidence: true, style, evidence: ev };
  }
  if (!Number.isFinite(evAt) || evAt <= 0 || evAt > nowMs + FUTURE_CLOCK_SKEW_MS) {
    return { allowed: false, locked: false, expired: false, invalidEvidence: true, style, evidence: ev };
  }

  const expiredAt = evAt + AUTO_STYLE_EXPIRY_MS;
  if (nowMs > expiredAt) {
    return { allowed: false, locked: false, expired: true, expiredAt, invalidEvidence: false, style, evidence: ev };
  }
  return { allowed: true, locked: false, expired: false, expiredAt, invalidEvidence: false, style, evidence: ev };
}

import { createHash } from "node:crypto";
import {
  activeAccountId,
  memoryScopeAllowed,
  memoryUserAllowed,
  refreshMemoryAccess,
} from "./memory-access.mjs";
import {
  getCueExposure,
  getRecallRevision,
  isCurrentFact,
  recordCueExposure,
  retentionOf,
} from "./memory.mjs";
import { conflictsWithEpisodes } from "./conversation-context.mjs";
import {
  DAY_MS,
  TERMINATED_EVENT_STATUSES,
  computeEventLifecycle,
  evaluateAutoStyleState,
  isFollowUpActive,
} from "./memory-lifecycle.mjs";
import { hasSensitiveSecret, looksLikeRuleMemory, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";
import { checkInboundSafety, isBlockedUser } from "./safety-guard.mjs";
import { getShanghaiDayKey } from "./shanghai-time.mjs";

const QQ_RE = /^[1-9]\d{4,14}$/;
const CUE_COOLDOWN_MS = 24 * 3_600_000;
const RECENT_SHOWN_GUARD_MS = 2 * 3_600_000;
const RESERVATION_TTL_MS = 90_000;
const MAX_EVENT_CHARS = 42;
const MAX_TOPIC_CHARS = 28;
const MAX_CUE_LABEL_CHARS = 16;
const MAX_STYLE_CHARS = 24;
const MAX_TOTAL_VISIBLE_CHARS = 140;

// In-memory short-lived reservation table preventing concurrent turns from double-surfacing
// the exact same event before the first turn finishes delivering.
// Key: `${botId}\x1f${scope}\x1f${userId}\x1f${eventKey}` -> { turnId, expiresAt }
const inFlightReservations = new Map();

function reservationMapKey(botId, scope, userId, eventKey) {
  return [String(botId || ""), String(scope || ""), String(userId || ""), String(eventKey || "")].join("\x1f");
}

function sweepExpiredReservations(nowMs) {
  for (const [k, v] of inFlightReservations.entries()) {
    if (!v || nowMs >= v.expiresAt) inFlightReservations.delete(k);
  }
}

export function reserveLayer2Event({ botId, scope, userId, eventKey, turnId, nowMs = Date.now(), ttlMs = RESERVATION_TTL_MS } = {}) {
  if (!botId || !scope || !userId || !eventKey || !turnId) return false;
  sweepExpiredReservations(nowMs);
  const key = reservationMapKey(botId, scope, userId, eventKey);
  const existing = inFlightReservations.get(key);
  if (existing && existing.turnId !== turnId && nowMs < existing.expiresAt) {
    return false;
  }
  inFlightReservations.set(key, { turnId, expiresAt: nowMs + Math.max(5000, Number(ttlMs) || RESERVATION_TTL_MS) });
  return true;
}

export function releaseLayer2EventReservation({ botId, scope, userId, eventKey, turnId } = {}) {
  if (!botId || !scope || !userId || !eventKey) return;
  const key = reservationMapKey(botId, scope, userId, eventKey);
  const existing = inFlightReservations.get(key);
  if (existing && (!turnId || existing.turnId === turnId)) {
    inFlightReservations.delete(key);
  }
}

export function clearAllLayer2ReservationsForTest() {
  inFlightReservations.clear();
}

function isEventReservedByOther({ botId, scope, userId, eventKey, turnId = "", nowMs = Date.now() }) {
  sweepExpiredReservations(nowMs);
  const key = reservationMapKey(botId, scope, userId, eventKey);
  const existing = inFlightReservations.get(key);
  return Boolean(existing && nowMs < existing.expiresAt && (!turnId || existing.turnId !== turnId));
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function cleanStandaloneText(raw) {
  const s = stripLeadingMemoryTs(String(raw || "")).replace(/\s+/g, " ").trim();
  if (!s) return "";
  if (hasSensitiveSecret(s) || checkInboundSafety(s).blocked || looksLikeRuleMemory(s)) return "";
  if (/[\u0000-\u001f\u007f<>[\]]|好感度|affinity|NO_REPLY|\|\|\||@\d{5,15}/i.test(s)) return "";
  return s;
}

/**
 * Computes a stable cross-session event key for conservative 24h exposure cooldown.
 * Never depends on volatile convId or mutable display index.
 */
export function buildLayer2EventKey(row) {
  const baseBody = cleanStandaloneText(row.follow_up_question || row.content || "")
    .normalize("NFKC")
    .toLowerCase();
  const anchorDay = Number(row.event_start_at) > 0
    ? getShanghaiDayKey(Number(row.event_start_at))
    : (Number(row.follow_up_at) > 0 ? getShanghaiDayKey(Number(row.follow_up_at)) : (row.valid_until || ""));
  const hash = createHash("sha256").update(`${anchorDay}\x1f${baseBody}`).digest("hex").slice(0, 16);
  return `evt:${anchorDay || "open"}:${hash}`;
}

/**
 * Evaluates whether a single memory row qualifies as an active Layer 2 event slot.
 * Strictly enforces Codex Round 5 + Round 6 event lifecycle rules:
 * - Terminated/cancelled/revoked/fenced rows are always excluded FIRST.
 * - Follow-up eligibility and main event window are evaluated SEPARATELY:
 *   - Postponed events without a new date invalidate old schedule-bound follow-ups first.
 *   - An expired/closed early follow-up reminder (`follow_up_done=1`) does NOT prematurely kill
 *     the main future event's ordinary window!
 *   - Active explicit future `follow_up_at` is respected (never surfaced early by ordinary window).
 *   - Exact boundary (`now === follow_up_at + 14d`) stays active; strictly `>` is overdue.
 * - Multi-day events use `[start, end)`; day-precision events treat end as exclusive next midnight.
 */
function evaluateEventCandidate(row, nowMs) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.superseded_by) > 0 || Number(row.revocation_fence) > 0) return null;
  const st = String(row.event_status || "").trim().toLowerCase();
  if (TERMINATED_EVENT_STATUSES.has(st)) return null;

  const followUpAt = Number(row.follow_up_at) || 0;
  const followUpActive = isFollowUpActive(row, nowMs);

  // 1) Active explicit follow-up takes priority over ordinary event window.
  if (followUpActive) {
    // Explicit future follow-up: respect scheduled time (do not surface early via ordinary window).
    if (nowMs < followUpAt) return null;
    const text = cleanStandaloneText(row.follow_up_question || row.content);
    if (!text || [...text].length > MAX_EVENT_CHARS) return null;
    return {
      row,
      kind: "due_follow_up",
      stage: "due",
      dateLabel: getShanghaiDayKey(followUpAt),
      stageLabel: "待跟进",
      text,
      eventKey: buildLayer2EventKey(row),
    };
  }

  // 2) Ordinary event window via single-source lifecycle engine (independent of an earlier closed reminder).
  const lc = computeEventLifecycle(row, nowMs);
  if (!lc.active || lc.lifecycle !== "active") return null;

  const eventStart = Number(row.event_start_at) || 0;
  const effectiveEnd = lc.effectiveEnd;
  if (eventStart <= 0 || effectiveEnd <= 0) return null;

  let stage = "";
  let stageLabel = "";
  if (nowMs < eventStart) {
    if (eventStart - nowMs > 7 * DAY_MS) return null;
    stage = "upcoming";
    stageLabel = st === "unconfirmed" ? "预计/未确认" : "待发生";
  } else if (nowMs < effectiveEnd) {
    stage = "ongoing";
    stageLabel = "进行中/今天";
  } else {
    if (nowMs - effectiveEnd > 3 * DAY_MS) return null;
    stage = "recent_past";
    stageLabel = "刚过/可顺口关心";
  }

  // Zero naive truncation: only use complete short standalone event descriptions.
  const text = cleanStandaloneText(row.content);
  if (!text || [...text].length > MAX_EVENT_CHARS) return null;

  const startDay = getShanghaiDayKey(eventStart);
  const endDay = getShanghaiDayKey(Math.max(eventStart, effectiveEnd - 1));
  const dateLabel = endDay !== startDay ? `${startDay}~${endDay}` : startDay;

  return {
    row,
    kind: "event",
    stage,
    dateLabel,
    stageLabel,
    text,
    eventKey: buildLayer2EventKey(row),
  };
}

/**
 * Evaluates whether a memory row qualifies as a short standalone topic directory item.
 * Zero naive mid-sentence truncation: long multi-clause sentences are skipped instead of sliced.
 * Time-bound events, scheduled/closed follow-ups, and expired events can NEVER sneak through Slot 2.
 */
function evaluateTopicCandidate(row, nowMs) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.superseded_by) > 0 || Number(row.revocation_fence) > 0) return null;
  const st = String(row.event_status || "").trim().toLowerCase();
  // Time-bound events & scheduled/closed follow-ups belong exclusively to Slot 1.
  if (st || Number(row.event_start_at) > 0 || Number(row.event_end_at) > 0
      || Number(row.event_closed_at) > 0 || String(row.event_close_reason || "").trim()
      || Number(row.follow_up_at) > 0 || Number(row.follow_up_done) !== 0
      || String(row.follow_up_closed_reason || "").trim()) {
    return null;
  }
  if (!isCurrentFact(row, nowMs)) return null;
  // Avoid resurfacing something explicitly shown in the last 2 hours.
  if (Number(row.last_shown_at) > 0 && nowMs - Number(row.last_shown_at) < RECENT_SHOWN_GUARD_MS) {
    return null;
  }
  const rawLabel = cleanStandaloneText(row.cue_label);
  if (rawLabel && [...rawLabel].length <= MAX_CUE_LABEL_CHARS && !/[。！？!?\n]/.test(rawLabel.slice(0, -1))) {
    return { row, text: rawLabel, fromCueLabel: true };
  }
  const text = cleanStandaloneText(row.content);
  if (!text) return null;
  // Require complete short standalone text (never truncate mid-sentence!).
  if ([...text].length > MAX_TOPIC_CHARS) return null;
  // Do not slice or emit multi-sentence contrast fragments as directory labels.
  if (/[。！？!?\n]/.test(text.slice(0, -1))) return null;
  return { row, text, fromCueLabel: false };
}

/**
 * Resolves a single same-scope subconscious communication preference (`commStyle`).
 * - Public group: NEVER reads account-level affinity or private-DM user_profiles.style.
 * - Private DM: ONLY reads user_profiles.style if explicitly owner-locked or proven same-DM
 *   within the 60-day auto-style expiry window (never extended by whole-profile `updated_at`).
 * Subordinated strictly to persona > approved mimic > commStyle.
 */
function resolveSameScopeCommStyle({ db, botId, chatKey, speakerId, isPrivate, nowMs }) {
  if (!isPrivate) {
    // Public group: strictly omit account-level affinity & cross-scope profile styles.
    return "";
  }
  const prof = db.prepare(
    "SELECT user_id, style, owner_fields_json, evidence_json FROM accessible_profiles WHERE bot_id=? AND user_id=?",
  ).get(botId, speakerId);
  if (!prof) return "";
  const state = evaluateAutoStyleState(prof, { chatKey, speakerId, nowMs });
  if (!state.allowed) return "";
  const clean = cleanStandaloneText(state.style);
  if (!clean || [...clean].length > MAX_STYLE_CHARS) return "";
  return clean;
}

/**
 * Builds the combined recall/policy revision covering real `chatKey`, private `user:U`,
 * account, opt-outs, and forget version. Never collapses to bare `getForgetVersion()`.
 */
export function buildLayer2Revision(chatKey, speakerId = "") {
  const mainRev = getRecallRevision(chatKey);
  if (String(chatKey || "").startsWith("private:") && speakerId) {
    return `${mainRev}|${getRecallRevision("user:" + speakerId)}`;
  }
  return mainRev;
}

/**
 * Layer 2 lightweight proactive cue selector (memory directory + open event + same-scope preference).
 *
 * Honors all Codex Round 5 invariants:
 * - Single-subject whole-turn budget (same speaker sending N msgs = 1 budget; true multi-speaker batch = skip).
 * - Public group runs in shadow-only mode while ACP persists prompt text in shared session history (zero A->B bleed).
 * - Compliant single-user private DMs inject `[SPEAKER_HINT]` right before `[CURRENT]` with per-session fingerprint dedup.
 * - Zero naive text truncation, zero NL regex, zero extra LLM calls, zero `touchMemories` self-inflation.
 * - Strictly separates `context_included` fingerprint, conservative 24h `cue_exposed_at` cooldown, and `follow_up_done`.
 */
export function selectLayer2Cue({
  db,
  cfg = {},
  botId = "",
  chatKey = "",
  targetType = "",
  targetId = "",
  items = [],
  requestItems = null,
  ownerQQ = "",
  blockedMemory = new Set(),
  isWorkMode = false,
  isBackground = false,
  turnMode = "chat",
  context = null,
  convId = null,
  sessionGen = "",
  seenExtraMap = null,
  turnId = "",
  nowMs = Date.now(),
  shadowOnly = false,
} = {}) {
  const skip = (reason) => ({
    status: "skipped",
    reason,
    mode: "none",
    text: "",
    meta: null,
  });

  if (cfg?.memoryLayer2Enabled === false) return skip("disabled_by_config");
  if (isWorkMode || isBackground || String(chatKey || "").endsWith(":work")) return skip("work_or_background");
  if (turnMode === "chime_in") return skip("ambient_chime");
  if (!db) return skip("missing_db");

  refreshMemoryAccess(db);
  const liveBot = activeAccountId(db);
  const cleanBot = String(botId || liveBot || "").trim();
  if (!liveBot || !cleanBot || cleanBot !== liveBot) return skip("account_unavailable");
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey || !memoryScopeAllowed(cleanKey)) return skip("scope_not_allowed");

  const isGroup = targetType === "group" || cleanKey.startsWith("group:");
  const isPrivate = targetType === "private" || cleanKey.startsWith("private:");
  if (!isGroup && !isPrivate) return skip("unsupported_chat_type");

  const allItems = Array.isArray(items) ? items : [];
  const triggerItems = Array.isArray(requestItems) && requestItems.length ? requestItems : allItems;
  if (!triggerItems.length) return skip("no_trigger_items");

  // Whole-batch privacy & safety gate: any opted-out/blocked/sensitive item blocks the batch.
  for (const it of allItems) {
    const sid = String(it?.senderId || "").trim();
    if (sid && (blockedMemory?.has(sid) || !memoryUserAllowed(sid) || isBlockedUser(sid))) {
      return skip("batch_has_restricted_participant");
    }
    if (hasSensitiveSecret(String(it?.text || ""))) {
      return skip("sensitive_input");
    }
  }

  // Extract unique trusted human trigger senderIds (same speaker sending 5 msgs = 1 unique speaker).
  const uniqueSpeakers = [...new Set(
    triggerItems
      .map(it => String(it?.senderId || "").trim())
      .filter(sid => QQ_RE.test(sid) && sid !== cleanBot),
  )];
  if (uniqueSpeakers.length !== 1) return skip("multi_or_no_speaker");

  const speakerId = uniqueSpeakers[0];
  if (!memoryUserAllowed(speakerId) || isBlockedUser(speakerId) || blockedMemory?.has(speakerId)) {
    return skip("speaker_restricted");
  }
  const cleanOwner = String(ownerQQ || cfg?.ownerQQ || "").trim();
  // Never surface owner's personal cues in any public group.
  if (isGroup && cleanOwner && speakerId === cleanOwner) return skip("owner_in_group");
  if (isPrivate && String(targetId || cleanKey.slice("private:".length)) !== speakerId) {
    return skip("private_speaker_mismatch");
  }

  // Strict same-scope query bounds:
  // - Group: ONLY (bot_id, group:G) + verified first-hand speaker_qq = speakerId.
  // - Private DM: ONLY (bot_id, private:U / authorized user:U) + first-hand speaker_qq IN ('', speakerId).
  const allowedScopes = isGroup
    ? [cleanKey]
    : [cleanKey, `user:${speakerId}`].filter(s => memoryScopeAllowed(s));
  if (!allowedScopes.length) return skip("no_allowed_scopes");

  const ph = allowedScopes.map(() => "?").join(",");
  const speakerClause = isGroup ? "AND speaker_qq = ?" : "AND (speaker_qq = '' OR speaker_qq = ?)";
  const selectCols = `
    id, scope, subject, about_qq, about_name, speaker_qq, content, status, source, tier,
    importance, hit_days, created_at, last_accessed_at, last_shown_at, said_at,
    valid_from, valid_until, obsolete, superseded_by,
    follow_up_at, follow_up_question, follow_up_done, follow_up_closed_reason,
    event_start_at, event_end_at, original_start_at, event_status, event_closed_at, event_close_reason,
    revocation_fence, memory_scope, cue_label
  `;
  // Dedicated bounded query for structured events & follow-ups so recent casual facts
  // (e.g. 64 fresh small-talk memories) can NEVER starve an active due follow-up or event!
  const eventRows = db.prepare(`
    SELECT ${selectCols}
    FROM accessible_facts
    WHERE bot_id = ? AND scope IN (${ph}) AND about_qq = ? ${speakerClause}
      AND obsolete = 0 AND superseded_by = 0 AND revocation_fence = 0 AND status = 'fact'
      AND source != 'diary' AND memory_scope != 'group'
      AND (event_start_at > 0 OR follow_up_at > 0)
    ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 THEN 0 ELSE 1 END,
             COALESCE(NULLIF(event_start_at, 0), follow_up_at, created_at) ASC, id DESC
    LIMIT 32
  `).all(cleanBot, ...allowedScopes, speakerId, speakerId);

  const recentRows = db.prepare(`
    SELECT ${selectCols}
    FROM accessible_facts
    WHERE bot_id = ? AND scope IN (${ph}) AND about_qq = ? ${speakerClause}
      AND obsolete = 0 AND superseded_by = 0 AND revocation_fence = 0 AND status = 'fact'
      AND source != 'diary' AND memory_scope != 'group'
    ORDER BY COALESCE(NULLIF(said_at, 0), created_at) DESC, id DESC
    LIMIT 64
  `).all(cleanBot, ...allowedScopes, speakerId, speakerId);

  const mergedById = new Map();
  for (const r of eventRows) mergedById.set(r.id, r);
  for (const r of recentRows) if (!mergedById.has(r.id)) mergedById.set(r.id, r);

  const safeRows = [...mergedById.values()].filter(r =>
    !conflictsWithEpisodes(context, r.content, speakerId, r.said_at || r.created_at),
  );

  // Slot 1: at most 1 active event (due follow-up > upcoming/ongoing/recent_past) respecting 24h conservative cooldown.
  const eventCandidates = [];
  for (const r of safeRows) {
    const ev = evaluateEventCandidate(r, nowMs);
    if (!ev) continue;
    const prevExp = getCueExposure({ botId: cleanBot, scope: cleanKey, userId: speakerId, eventKey: ev.eventKey });
    if (prevExp && nowMs - Number(prevExp.exposed_at) < CUE_COOLDOWN_MS) continue;
    if (isEventReservedByOther({ botId: cleanBot, scope: cleanKey, userId: speakerId, eventKey: ev.eventKey, turnId, nowMs })) {
      continue;
    }
    const ret = retentionOf(r, nowMs);
    eventCandidates.push({ ...ev, ret });
  }
  eventCandidates.sort((a, b) =>
    (a.kind === "due_follow_up" ? 0 : 1) - (b.kind === "due_follow_up" ? 0 : 1)
    || b.ret - a.ret
    || (Number(b.row.importance) || 0) - (Number(a.row.importance) || 0)
    || (Number(b.row.said_at || b.row.created_at) || 0) - (Number(a.row.said_at || a.row.created_at) || 0)
    || a.row.id - b.row.id,
  );
  const pickedEvent = eventCandidates[0] || null;

  // Slot 2: at most 2 distinct short standalone topics (excluding the chosen event row).
  const topicCandidates = [];
  const seenTexts = new Set(pickedEvent ? [pickedEvent.text.toLowerCase()] : []);
  for (const r of safeRows) {
    if (pickedEvent && r.id === pickedEvent.row.id) continue;
    const tc = evaluateTopicCandidate(r, nowMs);
    if (!tc) continue;
    const norm = tc.text.toLowerCase();
    if (seenTexts.has(norm)) continue;
    seenTexts.add(norm);
    topicCandidates.push({ ...tc, ret: retentionOf(r, nowMs) });
  }
  topicCandidates.sort((a, b) =>
    b.ret - a.ret
    || (Number(b.row.importance) || 0) - (Number(a.row.importance) || 0)
    || (Number(b.row.said_at || b.row.created_at) || 0) - (Number(a.row.said_at || a.row.created_at) || 0)
    || a.row.id - b.row.id,
  );
  const pickedTopics = topicCandidates.slice(0, 2);

  // Slot 3: at most 1 same-scope subconscious preference (private DM only in v1; group omits account-level affinity/style).
  const commStyle = resolveSameScopeCommStyle({ db, botId: cleanBot, chatKey: cleanKey, speakerId, isPrivate, nowMs });

  // Assemble fields under <= 140 visible chars by dropping whole fields (NEVER truncating mid-sentence!).
  const parts = [];
  let charBudget = MAX_TOTAL_VISIBLE_CHARS;
  const tryPush = (segment) => {
    if (!segment) return false;
    const sep = parts.length ? 3 : 0; // " | "
    const len = [...segment].length;
    if (len + sep > charBudget) return false;
    parts.push(segment);
    charBudget -= (len + sep);
    return true;
  };

  let includedEvent = null;
  if (pickedEvent) {
    const seg = `近期事件(${pickedEvent.dateLabel} ${pickedEvent.stageLabel}): ${pickedEvent.text}`;
    if (tryPush(seg)) includedEvent = pickedEvent;
  }

  const includedTopics = [];
  if (pickedTopics.length) {
    const bothSeg = `已知主题: ${pickedTopics.map(t => t.text).join("；")}`;
    if (tryPush(bothSeg)) {
      includedTopics.push(...pickedTopics);
    } else {
      const oneSeg = `已知主题: ${pickedTopics[0].text}`;
      if (tryPush(oneSeg)) includedTopics.push(pickedTopics[0]);
    }
  }

  let includedStyle = "";
  if (commStyle) {
    if (tryPush(`交流偏好: ${commStyle}`)) includedStyle = commStyle;
  }

  if (!parts.length) {
    return skip("no_safe_candidates");
  }

  const policyRevision = buildLayer2Revision(cleanKey, speakerId);
  const selectedRows = [
    ...(includedEvent ? [includedEvent.row] : []),
    ...includedTopics.map(t => t.row),
  ];
  const dayKey = getShanghaiDayKey(nowMs);
  const fingerprintPayload = [
    cleanBot,
    cleanKey,
    String(sessionGen || convId || "cold"),
    speakerId,
    dayKey,
    includedEvent ? [includedEvent.eventKey, includedEvent.stage, includedEvent.row.id, includedEvent.row.event_status] : null,
    selectedRows.map(r => [r.id, r.said_at, r.event_status, r.event_start_at, r.follow_up_done, r.content]),
    includedStyle,
    policyRevision,
  ];
  const fingerprint = createHash("sha256").update(JSON.stringify(fingerprintPayload)).digest("hex").slice(0, 24);

  // Per-session dedup check (only applies when an existing session already saw the exact same fingerprint).
  const seenKey = `layer2_cue:${speakerId}`;
  const alreadySeenInSession = Boolean(convId && seenExtraMap && seenExtraMap.get(seenKey) === fingerprint);

  // Mode rule (Codex Round 5 shared ACP history isolation):
  // - Public groups stay in shadow-only mode (never injected into shared group ACP history!).
  // - Compliant single-user private DMs inject `[SPEAKER_HINT]` unless shadowOnly or already seen in this session.
  const mode = (isGroup || shadowOnly) ? "shadow" : "inject";
  const bodyLine = parts.join(" | ");
  const promptBlock = mode === "inject" && !alreadySeenInSession
    ? `[SPEAKER_HINT 仅作本轮对当前发言者(${speakerId})的可选背景，切勿生硬复述、越权披露或违背人设；对方自述优先，无相关可忽略]\n${bodyLine}`
    : "";

  const meta = {
    mode,
    injected: Boolean(promptBlock),
    deduplicated: alreadySeenInSession,
    botId: cleanBot,
    scope: cleanKey,
    speakerId,
    seenKey,
    fingerprint,
    policyRevision,
    dayKey,
    eventKey: includedEvent?.eventKey || "",
    eventMemoryId: includedEvent?.row?.id || 0,
    eventStage: includedEvent?.stage || "",
    sourceFactIds: selectedRows.map(r => r.id),
    hasCommStyle: Boolean(includedStyle),
    payloadChars: [...bodyLine].length,
    shadowSummary: bodyLine,
  };

  return {
    status: "selected",
    reason: alreadySeenInSession ? "deduplicated_in_session" : (mode === "shadow" ? "shadow_selected" : "injected"),
    mode,
    text: promptBlock,
    meta,
  };
}

/**
 * Commits conservative 24h exposure cooldown ONLY after actual complete visible text delivery.
 * Never sets follow_up_done=1 and never calls touchMemories.
 */
export function commitLayer2CueExposure(meta, { nowMs = Date.now(), turnId = "" } = {}) {
  if (!meta || meta.mode !== "inject" || !meta.injected || !meta.eventKey) {
    return { ok: false, reason: "no_injected_event" };
  }
  try {
    const res = recordCueExposure({
      botId: meta.botId,
      scope: meta.scope,
      userId: meta.speakerId,
      eventKey: meta.eventKey,
      memoryId: meta.eventMemoryId,
      exposedAt: nowMs,
    });
    return res;
  } finally {
    releaseLayer2EventReservation({
      botId: meta.botId,
      scope: meta.scope,
      userId: meta.speakerId,
      eventKey: meta.eventKey,
      turnId,
    });
  }
}

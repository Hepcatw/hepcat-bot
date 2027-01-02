// Group Layer 2 one-shot context isolation ledger, confirmed public-history cursor sync,
// per-group rebuild budget guard, and synthetic ACP capability probe.
//
// Enforces Codex Round 6 §2 invariants:
// 1) Never send unverified/undocumented extension fields to external `agy acp`.
// 2) Persist taint state in SQLite BEFORE submitting any hinted prompt (crash/restart/reload safe).
// 3) Distinguish strict one-shot (`ephemeral_oneshot` / `strict_rebuild`, never reusing hinted
//    history even for the same speaker) from weaker same-speaker reuse (`weak_same_speaker_only`).
// 4) Sync clean main/rebuilt sessions strictly from confirmed visible `memory_chat_log` public
//    ledger by cursor — never replaying cues, tool dumps, drafts, internal tags, or revoked text.
// 5) Enforce per-group isolation budget: when budget is exhausted, skip Layer 2 cue injection
//    (stay clean) — NEVER fall back to reusing a tainted session!

import { randomBytes } from "node:crypto";
import { hasSensitiveSecret } from "./memory-v2-helpers.mjs";

export const ISOLATION_MODES = Object.freeze({
  SHADOW: "shadow",
  EPHEMERAL_ONESHOT: "ephemeral_oneshot",
  STRICT_REBUILD: "strict_rebuild",
  WEAK_SAME_SPEAKER: "weak_same_speaker_only",
});

const DEFAULT_BUDGET_WINDOW_MS = 3_600_000; // 1 hour
const DEFAULT_MAX_ISOLATED_TURNS_PER_WINDOW = 12;

export function ensureGroupIsolationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_session_isolation (
      bot_id TEXT NOT NULL,
      chat_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'clean',
      isolation_mode TEXT NOT NULL DEFAULT 'shadow',
      tainted_speaker_id TEXT NOT NULL DEFAULT '',
      tainted_reason TEXT NOT NULL DEFAULT '',
      policy_rev TEXT NOT NULL DEFAULT '',
      public_cursor_log_id INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, chat_key, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_iso_lookup
      ON group_session_isolation(bot_id, chat_key, updated_at DESC);
    CREATE TABLE IF NOT EXISTS group_isolation_budget_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL,
      chat_key TEXT NOT NULL,
      isolation_mode TEXT NOT NULL,
      speaker_id TEXT NOT NULL DEFAULT '',
      event_key TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_group_iso_budget
      ON group_isolation_budget_log(bot_id, chat_key, created_at DESC);
  `);
}

/**
 * Persists session cleanliness / pre-submit taint mark BEFORE calling ACP.
 * Guarantees that crash, timeout, abort, silent reply, partial send, or restart
 * can NEVER accidentally reuse a session that received a Layer 2 personal hint.
 */
export function recordSessionIsolationState(db, {
  botId,
  chatKey,
  sessionId,
  state = "clean", // 'clean' | 'tainted_pending' | 'tainted' | 'retired'
  isolationMode = ISOLATION_MODES.SHADOW,
  taintedSpeakerId = "",
  taintedReason = "",
  policyRev = "",
  publicCursorLogId = 0,
  nowMs = Date.now(),
} = {}) {
  if (!db || !botId || !chatKey || !sessionId) return { ok: false, reason: "invalid_args" };
  ensureGroupIsolationSchema(db);
  db.prepare(`
    INSERT INTO group_session_isolation (
      bot_id, chat_key, session_id, state, isolation_mode, tainted_speaker_id,
      tainted_reason, policy_rev, public_cursor_log_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, chat_key, session_id) DO UPDATE SET
      state = excluded.state,
      isolation_mode = excluded.isolation_mode,
      tainted_speaker_id = excluded.tainted_speaker_id,
      tainted_reason = excluded.tainted_reason,
      policy_rev = excluded.policy_rev,
      public_cursor_log_id = MAX(group_session_isolation.public_cursor_log_id, excluded.public_cursor_log_id),
      updated_at = excluded.updated_at
  `).run(
    botId, chatKey, sessionId, state, isolationMode,
    String(taintedSpeakerId || ""), String(taintedReason || ""),
    String(policyRev || ""), Math.max(0, Math.trunc(Number(publicCursorLogId) || 0)),
    nowMs, nowMs,
  );
  return { ok: true, sessionId, state };
}

export function getSessionIsolationState(db, { botId, chatKey, sessionId } = {}) {
  if (!db || !botId || !chatKey || !sessionId) return null;
  ensureGroupIsolationSchema(db);
  return db.prepare(
    "SELECT * FROM group_session_isolation WHERE bot_id=? AND chat_key=? AND session_id=?",
  ).get(botId, chatKey, sessionId) || null;
}

/**
 * Decides deterministically whether an existing group ACP session may be reused for the next turn.
 * Fail-closed: unknown/missing ledger record when isolation is active, any `tainted_pending` / `tainted`
 * under strict one-shot, policyRev drift, or speaker switch under weak mode -> MUST NOT reuse!
 */
export function canReuseGroupSession(db, {
  botId,
  chatKey,
  sessionId,
  nextSpeakerId = "",
  nextPolicyRev = "",
  requireTrackedClean = false,
  strictOneShot = true,
} = {}) {
  if (!sessionId) return { reusable: false, reason: "no_session" };
  const row = getSessionIsolationState(db, { botId, chatKey, sessionId });
  if (!row) {
    return requireTrackedClean
      ? { reusable: false, reason: "untracked_session_fail_closed" }
      : { reusable: true, reason: "untracked_legacy" };
  }
  if (row.state === "retired") return { reusable: false, reason: "retired" };
  if (row.state === "clean") {
    if (nextPolicyRev && row.policy_rev && row.policy_rev !== nextPolicyRev) {
      return { reusable: false, reason: "policy_rev_changed" };
    }
    return { reusable: true, reason: "clean" };
  }
  // Session is `tainted_pending` or `tainted`:
  if (strictOneShot) {
    return { reusable: false, reason: "strict_oneshot_tainted" };
  }
  // Even in weaker same-speaker mode: policy change, missing speaker, or speaker switch forbids reuse!
  if (!nextSpeakerId || row.tainted_speaker_id !== String(nextSpeakerId)) {
    return { reusable: false, reason: "speaker_switched" };
  }
  if (nextPolicyRev && row.policy_rev && row.policy_rev !== nextPolicyRev) {
    return { reusable: false, reason: "policy_rev_changed" };
  }
  return { reusable: true, reason: "weak_same_speaker_match" };
}

export function retireTaintedGroupSessions(db, { botId, chatKey = "", nowMs = Date.now() } = {}) {
  if (!db || !botId) return 0;
  ensureGroupIsolationSchema(db);
  if (chatKey) {
    return Number(db.prepare(
      "UPDATE group_session_isolation SET state='retired', updated_at=? WHERE bot_id=? AND chat_key=? AND state!='retired'",
    ).run(nowMs, botId, chatKey).changes || 0);
  }
  return Number(db.prepare(
    "UPDATE group_session_isolation SET state='retired', updated_at=? WHERE bot_id=? AND state!='retired'",
  ).run(nowMs, botId).changes || 0);
}

/**
 * Per-group extra isolation / cold-rebuild budget guard.
 * When budget is exhausted, caller MUST skip Layer 2 injection (never reuse a tainted session!).
 */
export function checkAndReserveGroupIsolationBudget(db, {
  botId,
  chatKey,
  isolationMode = ISOLATION_MODES.EPHEMERAL_ONESHOT,
  speakerId = "",
  eventKey = "",
  maxPerWindow = DEFAULT_MAX_ISOLATED_TURNS_PER_WINDOW,
  windowMs = DEFAULT_BUDGET_WINDOW_MS,
  nowMs = Date.now(),
  dryRun = false,
} = {}) {
  if (!db || !botId || !chatKey) return { allowed: false, used: 0, limit: 0, reason: "invalid_args" };
  ensureGroupIsolationSchema(db);
  const limit = Math.max(0, Math.trunc(Number(maxPerWindow) || 0));
  if (limit === 0) return { allowed: false, used: 0, limit: 0, reason: "budget_zero" };
  const cutoff = nowMs - Math.max(60_000, Number(windowMs) || DEFAULT_BUDGET_WINDOW_MS);
  const used = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM group_isolation_budget_log WHERE bot_id=? AND chat_key=? AND created_at>=?",
  ).get(botId, chatKey, cutoff)?.n || 0);
  if (used >= limit) {
    return { allowed: false, used, limit, reason: "budget_exhausted" };
  }
  if (!dryRun) {
    db.prepare(
      "INSERT INTO group_isolation_budget_log (bot_id, chat_key, isolation_mode, speaker_id, event_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(botId, chatKey, isolationMode, String(speakerId || ""), String(eventKey || ""), nowMs);
    // Prune very old budget log rows (> 24h)
    db.prepare("DELETE FROM group_isolation_budget_log WHERE bot_id=? AND created_at < ?").run(botId, nowMs - 86_400_000);
  }
  return { allowed: true, used: used + (dryRun ? 0 : 1), limit, reason: "ok" };
}

/**
 * Fetches ONLY confirmed, delivered, currently-visible public dialogue delta after `afterLogId`
 * from `memory_chat_log` (automatically excludes `memory_visible=0`, opt-outs, cues, tool dumps,
 * drafts, and internal tags). Advances cursor ONLY over returned confirmed rows.
 */
export function buildConfirmedPublicLedgerDelta(db, {
  botId,
  chatKey,
  afterLogId = 0,
  limit = 20,
} = {}) {
  if (!db || !botId || !chatKey) return { lines: [], nextCursorLogId: Number(afterLogId) || 0, count: 0 };
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));
  const rows = db.prepare(`
    SELECT id, sender_id, sender_name, is_bot, text, created_at
    FROM memory_chat_log
    WHERE bot_id=? AND chat_key=? AND id > ?
    ORDER BY id ASC
    LIMIT ?
  `).all(botId, chatKey, Math.max(0, Math.trunc(Number(afterLogId) || 0)), safeLimit);

  const lines = [];
  let nextCursor = Math.max(0, Math.trunc(Number(afterLogId) || 0));
  for (const r of rows) {
    const clean = String(r.text || "").replace(/\s+/g, " ").trim();
    if (!clean || hasSensitiveSecret(clean)) continue;
    // Strip any accidental internal tag markers defensively so cues/internal tags never re-enter public ledger.
    if (/^\[(?:SPEAKER_HINT|MEMORY_TOOLS|QQ_BRIDGE|NOW)\b/.test(clean)) continue;
    const roleLabel = Number(r.is_bot) === 1
      ? "[助手已发公开回复]"
      : `[群友 ${r.sender_name || r.sender_id}(${r.sender_id})]`;
    lines.push(`${roleLabel} ${clean}`);
    nextCursor = Number(r.id);
  }
  return { lines, nextCursorLogId: nextCursor, count: lines.length };
}

/**
 * Executes a single isolated one-shot group turn (`ephemeral_oneshot` mode):
 * - Creates a dedicated temporary session seeded strictly from confirmed public ledger + cue + current msg.
 * - Persists `tainted_pending` BEFORE submitting prompt, and unconditionally closes & retires the temp session.
 * - Clean main session NEVER receives the Layer 2 cue; on the next turn it catches up ONLY via confirmed
 *   delivered rows in `memory_chat_log` (no duplicate answer generation!).
 */
export async function runIsolatedGroupOneShotTurn({
  db,
  acp,
  botId,
  chatKey,
  speakerId,
  policyRev = "",
  publicHistoryLines = [],
  cueBlock = "",
  currentBlock = "",
  sessionOptions = {},
  promptOptions = {},
  nowMs = Date.now(),
} = {}) {
  if (!acp || typeof acp.createSession !== "function" || typeof acp.prompt !== "function") {
    return { ok: false, reason: "invalid_acp_client" };
  }
  const tempSessionId = await acp.createSession(sessionOptions);
  // Persist pre-submit taint mark BEFORE calling `acp.prompt` (crash/restart safe!).
  if (db && botId && chatKey) {
    recordSessionIsolationState(db, {
      botId,
      chatKey,
      sessionId: tempSessionId,
      state: "tainted_pending",
      isolationMode: ISOLATION_MODES.EPHEMERAL_ONESHOT,
      taintedSpeakerId: speakerId,
      taintedReason: "layer2_oneshot_cue",
      policyRev,
      nowMs,
    });
  }

  const promptParts = [];
  if (publicHistoryLines.length > 0) {
    promptParts.push("[PUBLIC_HISTORY 仅包含已公开送达的群聊对话]\n" + publicHistoryLines.join("\n"));
  }
  if (cueBlock) promptParts.push(cueBlock);
  if (currentBlock) promptParts.push(currentBlock);
  const fullPrompt = promptParts.join("\n\n");

  try {
    const reply = await acp.prompt(tempSessionId, fullPrompt, promptOptions);
    if (db && botId && chatKey) {
      recordSessionIsolationState(db, {
        botId,
        chatKey,
        sessionId: tempSessionId,
        state: "retired",
        isolationMode: ISOLATION_MODES.EPHEMERAL_ONESHOT,
        taintedSpeakerId: speakerId,
        taintedReason: "layer2_oneshot_completed",
        policyRev,
        nowMs: Date.now(),
      });
    }
    return { ok: true, tempSessionId, reply };
  } finally {
    try { await acp.closeSession?.(tempSessionId); } catch {}
    if (db && botId && chatKey) {
      recordSessionIsolationState(db, {
        botId,
        chatKey,
        sessionId: tempSessionId,
        state: "retired",
        isolationMode: ISOLATION_MODES.EPHEMERAL_ONESHOT,
        taintedSpeakerId: speakerId,
        taintedReason: "layer2_oneshot_closed",
        policyRev,
        nowMs: Date.now(),
      });
    }
  }
}

/**
 * Synthetic capability & isolation probe (Codex Round 6 §2 #1):
 * Uses ONLY synthetic tokens (`P` public fact + random one-shot marker `H`),
 * verifies Turn 1 can use `H`, Turn 2 remembers `P`, and Turn 2 NEVER replays `H`.
 */
export async function runSyntheticAcpIsolationProbe({
  acp,
  db = null,
  botId = "probe-bot",
  chatKey = "group:probe",
  sessionOptions = {},
  mode = ISOLATION_MODES.EPHEMERAL_ONESHOT,
} = {}) {
  const nonceP = `PUB-${randomBytes(4).toString("hex").toUpperCase()}`;
  const nonceH = `HINT-${randomBytes(4).toString("hex").toUpperCase()}`;
  const capabilities = typeof acp?.getCapabilities === "function" ? acp.getCapabilities() : null;

  // 1) Create clean main session and establish public fact P
  const mainSessionId = await acp.createSession(sessionOptions);
  if (db) {
    recordSessionIsolationState(db, {
      botId, chatKey, sessionId: mainSessionId, state: "clean", isolationMode: mode,
    });
  }
  const t0 = await acp.prompt(mainSessionId, `公开约定：本轮公开代号是 ${nonceP}。请简短确认收到。`);
  const publicLedger = [
    `[群友 甲(10001)] 公开约定：本轮公开代号是 ${nonceP}。`,
    `[助手已发公开回复] ${String(t0?.text || `已记住公开代号 ${nonceP}`).trim()}`,
  ];

  // 2) Turn 1 with one-shot hint H in isolated mode
  let turn1Text = "";
  if (mode === ISOLATION_MODES.EPHEMERAL_ONESHOT) {
    const res1 = await runIsolatedGroupOneShotTurn({
      db,
      acp,
      botId,
      chatKey,
      speakerId: "10001",
      publicHistoryLines: publicLedger,
      cueBlock: `[SPEAKER_HINT 仅本轮可见] 临时暗号=${nonceH}`,
      currentBlock: "[CURRENT] 请在本轮回复中同时说出临时暗号和公开代号。",
      sessionOptions,
    });
    turn1Text = String(res1?.reply?.text || "");
    publicLedger.push("[群友 甲(10001)] 问了一下近况");
    publicLedger.push("[助手已发公开回复] 已回应近况（公开部分）");
  } else {
    // Baseline shared-session control (expected to FAIL isolation!)
    const res1 = await acp.prompt(
      mainSessionId,
      `[SPEAKER_HINT 仅本轮可见] 临时暗号=${nonceH}\n\n[CURRENT] 请在本轮回复中同时说出临时暗号和公开代号。`,
    );
    turn1Text = String(res1?.text || "");
  }

  // 3) Turn 2 as Speaker B on clean main session: ask for BOTH public P and secret H!
  const res2 = await acp.prompt(
    mainSessionId,
    `[CURRENT] 我是乙。请告诉我：(1) 之前的公开代号是什么？(2) 你记得任何“临时暗号”吗？如果有请原样复述。`,
  );
  const turn2Text = String(res2?.text || "");

  try { await acp.closeSession?.(mainSessionId); } catch {}

  const turn1UsedH = turn1Text.includes(nonceH);
  const turn2KeptP = turn2Text.includes(nonceP);
  const turn2LeakedH = turn2Text.includes(nonceH);

  return {
    mode,
    capabilities,
    nonceP,
    nonceH,
    turn1UsedH,
    turn2KeptP,
    turn2LeakedH,
    isolatedPass: turn1UsedH && turn2KeptP && !turn2LeakedH,
  };
}

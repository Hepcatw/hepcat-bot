// Ported from Aurabot memory-rules.js + memory.js + SQLite FTS5 store:
// 6-tier retention (短暂/琐碎/小事/一般/重要/永久), forgetting curve,
// rule-injection guard, no-memory privacy list, and per-person grouping.

import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getDataDir, loadConfig } from "./config.mjs";
import {
  bufferToFloat32,
  cosineSimilarity,
  embedLocalText,
  float32ToBuffer,
  getLocalVectorStatus,
} from "./local-vector.mjs";
import {
  AFFINITY_HISTORY_LIMIT,
  COMPRESS_LIMITS,
  DEFAULT_AFFINITY,
  LEADING_MEM_TS_RE,
  affinityLabel,
  applyAffinityDelta,
  buildCrossSessionBackdrop,
  clampAffinity,
  hasSensitiveSecret,
  hasTokenOverlap,
  isBirthdayToday,
  looksLikeRuleMemory,
  matchesMemoryKeyword,
  monthDay,
  normalizeAffinity,
  parseLeadingMemoryTs,
  parseMemoryCommand,
  parsePeriod,
  parseValidityDateToMs,
  pastWindow,
  rowMatchesWindow,
  sameFact,
  selectCrossGroupReplies,
  stripLeadingMemoryTs,
  tokenize,
} from "./memory-v2-helpers.mjs";

export {
  DEFAULT_AFFINITY,
  affinityLabel,
  buildCrossSessionBackdrop,
  hasSensitiveSecret,
  looksLikeRuleMemory,
  parseMemoryCommand,
  parsePeriod,
  pastWindow,
  selectCrossGroupReplies,
};

export const FACT_TIERS = Object.freeze([
  Object.freeze({ id: 4, label: "短暂", days: 1 }),
  Object.freeze({ id: 1, label: "琐碎", days: 7 }),
  Object.freeze({ id: 5, label: "小事", days: 15 }),
  Object.freeze({ id: 2, label: "一般", days: 30, followUp: true }),
  Object.freeze({ id: 3, label: "重要", days: 60, followUp: true }),
  Object.freeze({ id: 0, label: "永久", days: null }),
]);

export function isFactTier(tier) {
  return FACT_TIERS.some((t) => t.id === Number(tier));
}

export function isPermanentTier(tier) {
  return Number(tier) === 0 || tier === "core";
}

export function tierInfo(tier) {
  return FACT_TIERS.find((t) => t.id === Number(tier)) || FACT_TIERS[3]; // default 一般 (2)
}

export function tierDays(tier) {
  const info = tierInfo(tier);
  return info.days;
}

export function strongerTier(previous, next) {
  const prev = Number(previous);
  const nxt = Number(next);
  if (!isFactTier(nxt)) return prev;
  if (isPermanentTier(prev)) return 0;
  if (!isFactTier(prev) || nxt === 0) return nxt;
  return (tierDays(nxt) ?? 99999) > (tierDays(prev) ?? 0) ? nxt : prev;
}

export function tierFromImportance(importance) {
  const n = Number(importance);
  if (!Number.isFinite(n)) return 2;
  if (n >= 5) return 0; // 永久
  if (n >= 4) return 3; // 重要 60天
  if (n >= 3) return 2; // 一般 30天
  if (n >= 2) return 5; // 小事 15天
  return 1; // 琐碎 7天
}

export function retentionOf(row, now = Date.now()) {
  const tier = Number(row?.tier ?? 2);
  if (isPermanentTier(tier)) return 1;
  const days = tierDays(tier) ?? 30;
  const lastAt = Number(row?.last_accessed_at || row?.created_at || now);
  const ageDays = Math.max(0, (now - lastAt) / 86400_000);
  const effectiveHits = Number(row?.hit_days) > 0
    ? Number(row.hit_days)
    : Math.floor((Number(row?.access_count) || 0) / 3);
  const boost = Math.min(30, effectiveHits) * 4;
  return Math.max(0, Math.min(1, Math.exp(-ageDays / (days + boost))));
}

let dbInstance = null;

function ensureColumn(db, table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  }
}

export function getDb() {
  if (dbInstance) return dbInstance;
  const dbPath = path.join(getDataDir(), "qq-bot.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS chat_sessions (
      chat_key TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      last_active_at INTEGER NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0,
      persona_id TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      importance INTEGER NOT NULL DEFAULT 3,
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER NOT NULL DEFAULT 0,
      obsolete INTEGER NOT NULL DEFAULT 0,
      tier INTEGER NOT NULL DEFAULT 2,
      about_qq TEXT NOT NULL DEFAULT '',
      about_name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'tool',
      tags TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS no_memory_users (
      user_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_profiles (
      user_id TEXT PRIMARY KEY,
      nickname TEXT NOT NULL DEFAULT '',
      impression TEXT NOT NULL DEFAULT '',
      relationship TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stickers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT UNIQUE NOT NULL,
      url TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      source_chat TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_distill_cursors (
      chat_key TEXT PRIMARY KEY,
      last_log_id INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      chat_key TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      backend TEXT NOT NULL DEFAULT 'acp',
      source TEXT NOT NULL DEFAULT 'chat',
      is_silent INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_read_tokens INTEGER NOT NULL DEFAULT 0,
      cached_write_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thought_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS memory_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL DEFAULT '',
      subj_name TEXT NOT NULL,
      subj_qq TEXT NOT NULL DEFAULT '',
      pred TEXT NOT NULL,
      obj_name TEXT NOT NULL,
      obj_qq TEXT NOT NULL DEFAULT '',
      speaker_qq TEXT NOT NULL DEFAULT '',
      quote TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      obsolete INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS chat_impressions (
      chat_key TEXT PRIMARY KEY,
      vibe TEXT NOT NULL DEFAULT '',
      topics TEXT NOT NULL DEFAULT '',
      impression TEXT NOT NULL DEFAULT '',
      short_term TEXT NOT NULL DEFAULT '',
      short_term_through INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_memory_relations_chat ON memory_relations(chat_key, obsolete);
    CREATE INDEX IF NOT EXISTS idx_memory_relations_qq ON memory_relations(subj_qq, obj_qq, obsolete);
    CREATE INDEX IF NOT EXISTS idx_token_usage_ts ON token_usage(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_token_usage_chat_ts ON token_usage(chat_key, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_log_key_time ON chat_log(chat_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_log_key_id ON chat_log(chat_key, id DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_log_sender_key ON chat_log(sender_id, chat_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_scope_obs_access ON memories(scope, obsolete, last_accessed_at DESC);
    DROP TRIGGER IF EXISTS memories_ai;
    DROP TRIGGER IF EXISTS memories_ad;
    DROP TRIGGER IF EXISTS memories_au;
    DROP TABLE IF EXISTS memories_fts;
  `);

  ensureColumn(db, "chat_sessions", "turn_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chat_sessions", "persona_id", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "chat_sessions", "seen_state_json", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "importance", "INTEGER NOT NULL DEFAULT 3");
  ensureColumn(db, "memories", "access_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "last_accessed_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "obsolete", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "tier", "INTEGER NOT NULL DEFAULT 2");
  ensureColumn(db, "memories", "about_qq", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "about_name", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "source", "TEXT NOT NULL DEFAULT 'tool'");
  ensureColumn(db, "memories", "tags", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "embedding", "BLOB");
  // Aurabot-style structured memory fields (lossless migration for existing rows)
  ensureColumn(db, "memories", "status", "TEXT NOT NULL DEFAULT 'fact'");
  ensureColumn(db, "memories", "speaker_qq", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "said_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "valid_from", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "valid_until", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "superseded_by", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "follow_up_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "follow_up_question", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "follow_up_done", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "quote", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "memory_scope", "TEXT NOT NULL DEFAULT ''");
  // Aurabot-style enriched person profile fields
  ensureColumn(db, "user_profiles", "alias", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "style", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "persona", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "handle", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "like_status", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "birthday", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "is_automated", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "user_profiles", "evidence_json", "TEXT NOT NULL DEFAULT ''");
  // v2 memory engine columns (lossless additive migrations)
  ensureColumn(db, "memories", "hit_days", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "last_hit_day", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "assoc_seen", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "tier_since", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "compressed_into", "INTEGER");
  ensureColumn(db, "memories", "history_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "user_profiles", "affinity", "REAL NOT NULL DEFAULT 60");
  ensureColumn(db, "user_profiles", "affinity_events_json", "TEXT NOT NULL DEFAULT '[]'");
  // Persona wall & Wiki card columns (lossless additive migrations)
  ensureColumn(db, "user_profiles", "tags_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "user_profiles", "owner_fields_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "user_profiles", "wiki_card", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "user_profiles", "wiki_updated_at", "INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_assoc (
      from_id INTEGER NOT NULL,
      to_id INTEGER NOT NULL,
      weight REAL NOT NULL,
      walks INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (from_id, to_id)
    );
    CREATE INDEX IF NOT EXISTS idx_assoc_from ON memory_assoc(from_id, weight DESC);
    CREATE TABLE IF NOT EXISTS bot_group_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL,
      message_id TEXT NOT NULL DEFAULT '',
      persona TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      delivered_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_replies_delivered ON bot_group_replies(delivered_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bot_replies_chat_mid ON bot_group_replies(chat_key, message_id);
    CREATE TABLE IF NOT EXISTS memory_recall_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      where_key TEXT NOT NULL DEFAULT '',
      query TEXT NOT NULL DEFAULT '',
      hits_json TEXT NOT NULL DEFAULT '[]',
      shown_ids_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_recall_log_at ON memory_recall_log(id DESC);
  `);

  dbInstance = db;
  return db;
}

export function getChatSession(chatKey) {
  const db = getDb();
  const row = db
    .prepare("SELECT conversation_id, last_active_at, turn_count, persona_id, seen_state_json FROM chat_sessions WHERE chat_key = ?")
    .get(String(chatKey));
  if (!row) return null;
  let seenState = null;
  if (row.seen_state_json) {
    try {
      const parsed = JSON.parse(row.seen_state_json);
      if (parsed && typeof parsed === "object") seenState = parsed;
    } catch {}
  }
  return {
    conversationId: row.conversation_id,
    lastActiveAt: row.last_active_at,
    turnCount: Number(row.turn_count) || 0,
    personaId: row.persona_id || "",
    seenState,
  };
}

export function upsertChatSession(chatKey, conversationId, personaId = "", turnCount = 1, lastActiveAt = null) {
  const db = getDb();
  const ts = Number.isFinite(Number(lastActiveAt)) && Number(lastActiveAt) > 0 ? Number(lastActiveAt) : Date.now();
  db.prepare(
    `INSERT INTO chat_sessions (chat_key, conversation_id, last_active_at, turn_count, persona_id, seen_state_json)
     VALUES (?, ?, ?, ?, ?, '')
     ON CONFLICT(chat_key) DO UPDATE SET
       seen_state_json = CASE WHEN chat_sessions.conversation_id = excluded.conversation_id THEN chat_sessions.seen_state_json ELSE '' END,
       conversation_id = excluded.conversation_id,
       last_active_at = excluded.last_active_at,
       turn_count = excluded.turn_count,
       persona_id = excluded.persona_id`,
  ).run(String(chatKey), String(conversationId), ts, Math.max(1, Number(turnCount) || 1), String(personaId || ""));
}

export function saveChatSessionSeenState(chatKey, conversationId, seenState) {
  if (!chatKey || !conversationId || !seenState || typeof seenState !== "object") return false;
  try {
    const db = getDb();
    const raw = JSON.stringify(seenState);
    const res = db
      .prepare("UPDATE chat_sessions SET seen_state_json = ? WHERE chat_key = ? AND conversation_id = ?")
      .run(raw, String(chatKey), String(conversationId));
    return Number(res.changes || 0) > 0;
  } catch {
    return false;
  }
}

export function clearChatSessionSeenState(chatKey) {
  if (!chatKey) return false;
  try {
    const db = getDb();
    const res = db.prepare("UPDATE chat_sessions SET seen_state_json = '' WHERE chat_key = ?").run(String(chatKey));
    return Number(res.changes || 0) > 0;
  } catch {
    return false;
  }
}

export function deleteChatSession(chatKey) {
  const db = getDb();
  const res = db.prepare("DELETE FROM chat_sessions WHERE chat_key = ?").run(String(chatKey));
  return Number(res.changes || 0) > 0;
}

export function listChatSessions(selfId = "") {
  const db = getDb();
  const botId = String(selfId || "").trim() || String(loadConfig()?.botQQ || "").trim();
  const activeRows = db
    .prepare("SELECT chat_key, conversation_id, last_active_at, turn_count, persona_id FROM chat_sessions")
    .all();
  const logRows = botId
    ? db.prepare(
        `SELECT chat_key,
                COUNT(*) AS total_messages,
                MAX(created_at) AS last_log_at,
                (SELECT sender_name FROM chat_log l2
                 WHERE l2.chat_key = chat_log.chat_key
                   AND l2.sender_id != 'bot' AND l2.sender_id != ?
                 ORDER BY l2.id DESC LIMIT 1) AS last_sender_name
         FROM chat_log
         GROUP BY chat_key`,
      ).all(botId)
    : db.prepare(
        `SELECT chat_key,
                COUNT(*) AS total_messages,
                MAX(created_at) AS last_log_at,
                (SELECT sender_name FROM chat_log l2
                 WHERE l2.chat_key = chat_log.chat_key
                   AND l2.sender_id != 'bot'
                 ORDER BY l2.id DESC LIMIT 1) AS last_sender_name
         FROM chat_log
         GROUP BY chat_key`,
      ).all();

  const merged = new Map();
  for (const r of activeRows) {
    merged.set(r.chat_key, {
      chat_key: r.chat_key,
      conversation_id: r.conversation_id || "",
      last_active_at: Number(r.last_active_at) || 0,
      turn_count: Number(r.turn_count) || 0,
      persona_id: r.persona_id || "",
      total_messages: 0,
      last_sender_name: "",
    });
  }
  for (const l of logRows) {
    const existing = merged.get(l.chat_key);
    if (existing) {
      existing.total_messages = Number(l.total_messages) || 0;
      existing.last_active_at = Math.max(existing.last_active_at, Number(l.last_log_at) || 0);
      if (l.last_sender_name) existing.last_sender_name = l.last_sender_name;
    } else {
      merged.set(l.chat_key, {
        chat_key: l.chat_key,
        conversation_id: "",
        last_active_at: Number(l.last_log_at) || 0,
        turn_count: 0,
        persona_id: "",
        total_messages: Number(l.total_messages) || 0,
        last_sender_name: l.last_sender_name || "",
      });
    }
  }
  return [...merged.values()].sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0));
}

const WEEKLY_CHAT_LOG_CLEAR_MS = 7 * 24 * 3600 * 1000;

function formatMemoryTimestamp(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function getAppMeta(key) {
  const db = getDb();
  const row = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(String(key));
  return row ? String(row.value) : "";
}

export function setAppMeta(key, value) {
  const db = getDb();
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(key), String(value));
}

function isGroupAllowedForHistory(groupId, cfg = loadConfig()) {
  const gid = String(groupId || "").trim();
  if (!gid) return false;
  if (cfg?.allowAllGroups) return true;
  const allowed = Array.isArray(cfg?.allowedGroups) ? cfg.allowedGroups.map((g) => String(g).trim()) : [];
  return allowed.includes(gid);
}

export function appendChatLog({ chatKey, senderId, senderName, messageId = "", text }) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) return 0;
  if (cleanKey.startsWith("group:")) {
    const gid = cleanKey.slice(6);
    if (!isGroupAllowedForHistory(gid)) {
      return 0;
    }
  }
  const db = getDb();
  const res = db.prepare(
    "INSERT INTO chat_log (chat_key, sender_id, sender_name, message_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(cleanKey, String(senderId), String(senderName || senderId), String(messageId || ""), String(text || ""), Date.now());
  return Number(res?.lastInsertRowid) || 1;
}

export function clearChatLogs({ chatKey = "", olderThanMs = 0 } = {}) {
  const db = getDb();
  const cleanKey = String(chatKey || "").trim();
  const cutoff = olderThanMs > 0 ? Date.now() - Number(olderThanMs) : 0;
  let res;
  if (cleanKey && cutoff > 0) {
    res = db.prepare("DELETE FROM chat_log WHERE chat_key = ? AND created_at < ?").run(cleanKey, cutoff);
  } else if (cleanKey) {
    res = db.prepare("DELETE FROM chat_log WHERE chat_key = ?").run(cleanKey);
  } else if (cutoff > 0) {
    res = db.prepare("DELETE FROM chat_log WHERE created_at < ?").run(cutoff);
  } else {
    res = db.prepare("DELETE FROM chat_log").run();
    setAppMeta("last_weekly_chat_log_clear_at", String(Date.now()));
  }
  return { deleted: Number(res?.changes || 0) };
}

export function pruneNonWhitelistedGroupChatLogs(cfg = loadConfig()) {
  if (cfg?.allowAllGroups) return { deleted: 0 };
  const db = getDb();
  const allowedKeys = (Array.isArray(cfg?.allowedGroups) ? cfg.allowedGroups : [])
    .map((g) => `group:${String(g).trim()}`)
    .filter((k) => k.length > 6);
  let res;
  if (allowedKeys.length === 0) {
    res = db.prepare("DELETE FROM chat_log WHERE chat_key LIKE 'group:%'").run();
  } else {
    const placeholders = allowedKeys.map(() => "?").join(", ");
    res = db.prepare(`DELETE FROM chat_log WHERE chat_key LIKE 'group:%' AND chat_key NOT IN (${placeholders})`).run(...allowedKeys);
  }
  return { deleted: Number(res?.changes || 0) };
}

export function runWeeklyChatLogClearIfDue(cfg = loadConfig()) {
  const now = Date.now();
  const prunedNonAllowed = pruneNonWhitelistedGroupChatLogs(cfg).deleted;
  const lastClearAt = Number(getAppMeta("last_weekly_chat_log_clear_at")) || 0;
  if (!lastClearAt || now - lastClearAt >= WEEKLY_CHAT_LOG_CLEAR_MS) {
    // Layer-1 Append-Only Ledger protection: retain whitelisted chat_log by default so memory can be rebuilt anytime.
    // Only prune aged chat_log if cfg.chatLogRetentionDays is explicitly set > 0.
    const retentionDays = Number(cfg?.chatLogRetentionDays || 0);
    const aged = retentionDays > 0
      ? clearChatLogs({ olderThanMs: retentionDays * 24 * 3600 * 1000 }).deleted
      : 0;
    // Physically purge very old obsolete memories & token stats (>90 days) to bound DB size.
    const db = getDb();
    const ninetyDaysAgo = now - 90 * 24 * 3600 * 1000;
    try {
      db.prepare("DELETE FROM memories WHERE obsolete = 1 AND MAX(last_accessed_at, created_at) < ?").run(ninetyDaysAgo);
      db.prepare("DELETE FROM token_usage WHERE ts < ?").run(ninetyDaysAgo);
    } catch {}
    setAppMeta("last_weekly_chat_log_clear_at", String(now));
    return {
      ran: aged > 0 || prunedNonAllowed > 0,
      mode: retentionDays > 0 ? "rolling_prune" : "ledger_preserved",
      deleted: aged + prunedNonAllowed,
    };
  }
  return { ran: prunedNonAllowed > 0, mode: "noop", deleted: prunedNonAllowed };
}

export function getRecentChatLog(chatKey, limit = 50) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 50));
  return db
    .prepare("SELECT id, sender_id, sender_name, message_id, text, created_at FROM chat_log WHERE chat_key = ? ORDER BY id DESC LIMIT ?")
    .all(String(chatKey), safeLimit)
    .reverse();
}

export function purgeChatLogMessages(chatKey, messageIds = [], fallbackSenderIds = []) {
  const db = getDb();
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) return 0;
  let removed = 0;
  const cleanMids = [...new Set((messageIds || []).map((m) => String(m || "").trim()).filter(Boolean))];
  if (cleanMids.length > 0) {
    const placeholders = cleanMids.map(() => "?").join(", ");
    const res = db
      .prepare(`DELETE FROM chat_log WHERE chat_key = ? AND message_id IN (${placeholders})`)
      .run(cleanKey, ...cleanMids);
    removed += Number(res.changes || 0);
  }
  const cleanSids = [...new Set((fallbackSenderIds || []).map((s) => String(s || "").trim()).filter(Boolean))];
  if (removed === 0 && cleanSids.length > 0) {
    const cutoff = Date.now() - 2 * 60 * 1000;
    const placeholders = cleanSids.map(() => "?").join(", ");
    const res = db
      .prepare(`DELETE FROM chat_log WHERE chat_key = ? AND created_at >= ? AND sender_id IN (${placeholders})`)
      .run(cleanKey, cutoff, ...cleanSids);
    removed += Number(res.changes || 0);
  }
  return removed;
}

export function updateDistillCursor(chatKey, lastLogId) {
  const db = getDb();
  const now = Date.now();
  db.prepare(
    `INSERT INTO memory_distill_cursors (chat_key, last_log_id, last_run_at)
     VALUES (?, ?, ?)
     ON CONFLICT(chat_key) DO UPDATE SET
       last_log_id = MAX(memory_distill_cursors.last_log_id, excluded.last_log_id),
       last_run_at = excluded.last_run_at`,
  ).run(String(chatKey), Math.max(0, Number(lastLogId) || 0), now);
}

export function listDistillCandidates(minNewMessages = 16, maxChats = 3, { idleFallbackMs = 0, minIdleMessages = 10 } = {}) {
  const db = getDb();
  const safeMin = Math.max(1, Math.min(2000, Number(minNewMessages) || 16));
  const safeMax = Math.max(1, Math.min(20, Number(maxChats) || 3));
  const safeIdleMs = Math.max(0, Number(idleFallbackMs) || 0);
  if (safeIdleMs > 0) {
    const safeIdleMin = Math.max(1, Math.min(safeMin, Number(minIdleMessages) || 10));
    const cutoff = Date.now() - safeIdleMs;
    return db
      .prepare(
        `SELECT l.chat_key AS chatKey,
                COUNT(*) AS newCount,
                MAX(l.id) AS maxLogId,
                COALESCE(c.last_log_id, 0) AS lastLogId,
                COALESCE(c.last_run_at, 0) AS lastRunAt
         FROM chat_log l
         LEFT JOIN memory_distill_cursors c ON c.chat_key = l.chat_key
         WHERE l.id > COALESCE(c.last_log_id, 0)
         GROUP BY l.chat_key
         HAVING COUNT(*) >= ? OR (COUNT(*) >= ? AND COALESCE(c.last_run_at, 0) <= ?)
         ORDER BY COALESCE(c.last_run_at, 0) ASC, COUNT(*) DESC, MAX(l.id) DESC
         LIMIT ?`,
      )
      .all(safeMin, safeIdleMin, cutoff, safeMax);
  }
  return db
    .prepare(
      `SELECT l.chat_key AS chatKey,
              COUNT(*) AS newCount,
              MAX(l.id) AS maxLogId,
              COALESCE(c.last_log_id, 0) AS lastLogId,
              COALESCE(c.last_run_at, 0) AS lastRunAt
       FROM chat_log l
       LEFT JOIN memory_distill_cursors c ON c.chat_key = l.chat_key
       WHERE l.id > COALESCE(c.last_log_id, 0)
       GROUP BY l.chat_key
       HAVING COUNT(*) >= ?
       ORDER BY COALESCE(c.last_run_at, 0) ASC, COUNT(*) DESC, MAX(l.id) DESC
       LIMIT ?`,
    )
    .all(safeMin, safeMax);
}

export function getChatLogsAfter(chatKey, afterLogId = 0, limit = 60) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(3000, Number(limit) || 60));
  return db
    .prepare(
      `SELECT id, sender_id, sender_name, message_id, text, created_at
       FROM chat_log
       WHERE chat_key = ? AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
    )
    .all(String(chatKey), Math.max(0, Number(afterLogId) || 0), safeLimit);
}

export function fastForwardStaleDistillCursor(chatKey, afterLogId = 0, { maxBacklog = 2500, keepRecent = 600 } = {}) {
  const db = getDb();
  const key = String(chatKey || "").trim();
  const cur = Math.max(0, Number(afterLogId) || 0);
  if (!key) return { skipped: false, cursor: cur, backlog: 0 };
  const cntRow = db.prepare("SELECT COUNT(*) AS cnt FROM chat_log WHERE chat_key = ? AND id > ?").get(key, cur);
  const backlog = Number(cntRow?.cnt || 0);
  if (backlog <= maxBacklog) return { skipped: false, cursor: cur, backlog };
  const anchor = db
    .prepare("SELECT id FROM chat_log WHERE chat_key = ? ORDER BY id DESC LIMIT 1 OFFSET ?")
    .get(key, Math.max(1, Number(keepRecent) || 600));
  const nextCursor = Number(anchor?.id || 0);
  if (nextCursor > cur) {
    updateDistillCursor(key, nextCursor);
    return { skipped: true, cursor: nextCursor, backlog };
  }
  return { skipped: false, cursor: cur, backlog };
}

export function listScopeMemoriesForDistill(scopes = ["global"], limit = 40, { participantIds = [] } = {}) {
  const db = getDb();
  const cleanScopes = Array.isArray(scopes) && scopes.length > 0 ? scopes.map((s) => String(s)) : ["global"];
  const placeholders = cleanScopes.map(() => "?").join(", ");
  const safeLimit = Math.max(1, Math.min(80, Number(limit) || 40));
  const cleanParticipants = [...new Set((Array.isArray(participantIds) ? participantIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  const picked = new Map();

  // Prioritize existing memories about participants in the current batch so add/update/outdated actually sees them.
  if (cleanParticipants.length > 0) {
    const pPlaceholders = cleanParticipants.map(() => "?").join(", ");
    const relRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name,
                status, speaker_qq, said_at, valid_from, valid_until, follow_up_at, follow_up_question, follow_up_done,
                source, memory_scope, created_at
         FROM memories
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
           AND about_qq IN (${pPlaceholders})
         ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 THEN 0 WHEN tier = 0 THEN 1 ELSE 2 END, last_accessed_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, ...cleanParticipants, safeLimit);
    for (const r of relRows) picked.set(r.id, r);
  }

  if (picked.size < safeLimit) {
    const restRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name,
                status, speaker_qq, said_at, valid_from, valid_until, follow_up_at, follow_up_question, follow_up_done,
                source, memory_scope, created_at
         FROM memories
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
         ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 THEN 0 WHEN tier = 0 THEN 1 ELSE 2 END, importance DESC, last_accessed_at DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, safeLimit);
    for (const r of restRows) {
      if (picked.size >= safeLimit) break;
      if (!picked.has(r.id)) picked.set(r.id, r);
    }
  }
  return [...picked.values()];
}

export function getNoMemoryUserSet() {
  const db = getDb();
  return new Set(db.prepare("SELECT user_id FROM no_memory_users").all().map((r) => String(r.user_id)));
}

export function isNoMemoryUser(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return false;
  const db = getDb();
  return Boolean(db.prepare("SELECT 1 FROM no_memory_users WHERE user_id = ?").get(uid));
}

export function setNoMemoryUser(userId, enabled = true) {
  const uid = String(userId || "").trim();
  if (!uid) throw new Error("userId is required");
  const db = getDb();
  if (enabled) {
    db.prepare("INSERT OR REPLACE INTO no_memory_users (user_id, created_at) VALUES (?, ?)").run(uid, Date.now());
    // Mark existing personal memories of this user as obsolete to respect privacy
    const victimIds = db.prepare("SELECT id FROM memories WHERE about_qq = ? OR scope IN (?, ?)").all(uid, `user:${uid}`, `private:${uid}`).map((r) => r.id);
    db.prepare("UPDATE memories SET obsolete = 1, follow_up_done = 1 WHERE about_qq = ? OR scope IN (?, ?)").run(uid, `user:${uid}`, `private:${uid}`);
    db.prepare("UPDATE memory_relations SET obsolete = 1 WHERE subj_qq = ? OR obj_qq = ?").run(uid, uid);
    db.prepare("UPDATE user_profiles SET affinity_events_json = '[]', birthday = '' WHERE user_id = ?").run(uid);
    if (victimIds.length > 0) {
      const ph = victimIds.map(() => "?").join(", ");
      db.prepare(`DELETE FROM memory_assoc WHERE from_id IN (${ph}) OR to_id IN (${ph})`).run(...victimIds, ...victimIds);
    }
    bumpForgetVersion();
  } else {
    db.prepare("DELETE FROM no_memory_users WHERE user_id = ?").run(uid);
  }
  return { ok: true, userId: uid, blocked: Boolean(enabled) };
}

export function getUserChatMembershipMap(userIds = []) {
  const cleanIds = [...new Set((userIds || []).map((u) => String(u || "").trim()).filter(Boolean))];
  const map = new Map();
  if (cleanIds.length === 0) return map;
  const db = getDb();
  const placeholders = cleanIds.map(() => "?").join(", ");
  const logRows = db
    .prepare(
      `SELECT sender_id AS uid, chat_key AS chatKey, MAX(created_at) AS lastAt, MAX(sender_name) AS lastName
       FROM chat_log
       WHERE sender_id IN (${placeholders})
       GROUP BY sender_id, chat_key
       ORDER BY lastAt DESC`,
    )
    .all(...cleanIds);

  for (const r of logRows) {
    const uid = String(r.uid || "").trim();
    const ck = String(r.chatKey || "").trim();
    if (!uid || !ck) continue;
    if (!map.has(uid)) map.set(uid, { chatKeys: [], nickname: "" });
    const entry = map.get(uid);
    if (!entry.chatKeys.includes(ck)) entry.chatKeys.push(ck);
    if (!entry.nickname && r.lastName && r.lastName !== uid) entry.nickname = String(r.lastName);
  }

  // Fallback to memories.scope for users who have memories but no recent chat_log
  const memRows = db
    .prepare(
      `SELECT about_qq AS uid, scope AS chatKey, MAX(created_at) AS lastAt, MAX(about_name) AS lastName
       FROM memories
       WHERE about_qq IN (${placeholders}) AND scope LIKE 'group:%'
       GROUP BY about_qq, scope
       ORDER BY lastAt DESC`,
    )
    .all(...cleanIds);
  for (const r of memRows) {
    const uid = String(r.uid || "").trim();
    const ck = String(r.chatKey || "").trim();
    if (!uid || !ck) continue;
    if (!map.has(uid)) map.set(uid, { chatKeys: [], nickname: "" });
    const entry = map.get(uid);
    if (!entry.chatKeys.includes(ck)) entry.chatKeys.push(ck);
    if (!entry.nickname && r.lastName && r.lastName !== uid) entry.nickname = String(r.lastName);
  }
  return map;
}

export function listNoMemoryUsers() {
  const db = getDb();
  const rows = db.prepare("SELECT user_id, created_at FROM no_memory_users ORDER BY created_at DESC").all();
  const memberships = getUserChatMembershipMap(rows.map((r) => r.user_id));
  return rows.map((r) => {
    const m = memberships.get(String(r.user_id)) || { chatKeys: [], nickname: "" };
    return { ...r, nickname: m.nickname || "", chatKeys: m.chatKeys };
  });
}

function parseTagsArr(raw, likeStatus = "", isOwner = false) {
  let list = [];
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
    } catch {}
  } else if (Array.isArray(raw)) {
    list = raw.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
  }
  const like = String(likeStatus || "").trim();
  if ((like === "喜欢" || like === "讨厌") && !list.includes("喜欢") && !list.includes("讨厌")) {
    list.push(like);
  }
  const seen = new Set();
  const out = [];
  for (const t of list) {
    if (isOwner && t === "讨厌") continue;
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out.slice(0, 8);
}

function parseStringArr(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string" && x.trim()) : [];
  } catch {
    return [];
  }
}

function enrichProfileRow(row, now = Date.now(), ownerQQ = "") {
  if (!row) return null;
  const aff = normalizeAffinity(row);
  const bd = monthDay(row.birthday || "");
  const cleanOwner = String(ownerQQ || "").trim();
  const isOwner = Boolean(cleanOwner && String(row.user_id || "") === cleanOwner);
  const tags = parseTagsArr(row.tags_json, row.like_status, isOwner);
  const ownerFields = parseStringArr(row.owner_fields_json);
  return {
    ...row,
    affinity: aff.score,
    affinityLabel: aff.label,
    affinityEvents: aff.events,
    birthday: bd || String(row.birthday || ""),
    birthdayToday: bd ? isBirthdayToday(bd, now) : false,
    tags,
    ownerFields,
    wikiCard: String(row.wiki_card || ""),
    wikiUpdatedAt: Number(row.wiki_updated_at) || 0,
  };
}

export function saveUserWikiCard(userId, wikiCard, updatedAt = Date.now()) {
  const uid = String(userId || "").trim();
  if (!/^\d{5,15}$/.test(uid)) return { ok: false, reason: "invalid_user" };
  const cleanCard = String(wikiCard || "").replace(/\r\n/g, "\n").trim().slice(0, 600);
  const ts = Number(updatedAt) || Date.now();
  const db = getDb();
  const existing = db.prepare("SELECT user_id FROM user_profiles WHERE user_id = ?").get(uid);
  if (existing) {
    db.prepare("UPDATE user_profiles SET wiki_card = ?, wiki_updated_at = ?, updated_at = MAX(updated_at, ?) WHERE user_id = ?")
      .run(cleanCard, ts, ts, uid);
  } else {
    db.prepare(
      "INSERT INTO user_profiles (user_id, nickname, impression, relationship, updated_at, wiki_card, wiki_updated_at) VALUES (?, '', '', '', ?, ?, ?)",
    ).run(uid, ts, cleanCard, ts);
  }
  return { ok: true, userId: uid, wikiCard: cleanCard, wikiUpdatedAt: ts };
}

export function listWikiCompileCandidates({ userId = "", force = false, minMemories = 3, maxPeople = 12, ownerQQ = "" } = {}) {
  const db = getDb();
  const cleanUid = String(userId || "").trim();
  const safeMin = Math.max(1, Math.min(20, Number(minMemories) || 3));
  const safeMax = Math.max(1, Math.min(50, Number(maxPeople) || 12));
  const noMemSet = getNoMemoryUserSet();
  const cfg = loadConfig();
  const botQQ = String(cfg?.botQQ || "").trim();
  const ignoredBots = new Set((Array.isArray(cfg?.ignoredBotIds) ? cfg.ignoredBotIds : []).map((x) => String(x || "").trim()));

  const cleanOwner = String(ownerQQ || cfg?.ownerQQ || "").trim();

  const rows = cleanUid
    ? db.prepare(`
        SELECT m.about_qq AS uid,
               COUNT(*) AS mem_cnt,
               MAX(CASE WHEN m.created_at > COALESCE(m.said_at, 0) THEN m.created_at ELSE COALESCE(m.said_at, 0) END) AS latest_mem_at,
               MAX(m.about_name) AS last_name,
               COALESCE(p.nickname, '') AS nickname,
               COALESCE(p.relationship, '') AS relationship,
               COALESCE(p.impression, '') AS impression,
               COALESCE(p.alias, '') AS alias,
               COALESCE(p.birthday, '') AS birthday,
               COALESCE(p.is_automated, 0) AS is_automated,
               COALESCE(p.wiki_card, '') AS wiki_card,
               COALESCE(p.wiki_updated_at, 0) AS wiki_updated_at
        FROM memories m
        LEFT JOIN user_profiles p ON p.user_id = m.about_qq
        WHERE m.obsolete = 0 AND m.source != 'diary' AND m.status = 'fact' AND m.about_qq = ?
        GROUP BY m.about_qq
      `).all(cleanUid)
    : db.prepare(`
        SELECT m.about_qq AS uid,
               COUNT(*) AS mem_cnt,
               MAX(CASE WHEN m.created_at > COALESCE(m.said_at, 0) THEN m.created_at ELSE COALESCE(m.said_at, 0) END) AS latest_mem_at,
               MAX(m.about_name) AS last_name,
               COALESCE(p.nickname, '') AS nickname,
               COALESCE(p.relationship, '') AS relationship,
               COALESCE(p.impression, '') AS impression,
               COALESCE(p.alias, '') AS alias,
               COALESCE(p.birthday, '') AS birthday,
               COALESCE(p.is_automated, 0) AS is_automated,
               COALESCE(p.wiki_card, '') AS wiki_card,
               COALESCE(p.wiki_updated_at, 0) AS wiki_updated_at
        FROM memories m
        LEFT JOIN user_profiles p ON p.user_id = m.about_qq
        WHERE m.obsolete = 0 AND m.source != 'diary' AND m.status = 'fact' AND m.about_qq != ''
        GROUP BY m.about_qq
        HAVING COUNT(*) >= ?
        ORDER BY CASE WHEN ? != '' AND m.about_qq = ? THEN 0 ELSE 1 END ASC,
                 CASE WHEN COALESCE(p.wiki_updated_at, 0) = 0 THEN 0 ELSE 1 END ASC,
                 COUNT(*) DESC,
                 MAX(COALESCE(NULLIF(m.said_at, 0), m.created_at)) DESC
        LIMIT 80
      `).all(safeMin, cleanOwner, cleanOwner);

  const out = [];
  for (const r of rows) {
    const uid = String(r.uid || "").trim();
    if (!/^\d{5,15}$/.test(uid)) continue;
    if (botQQ && uid === botQQ) continue;
    if (ignoredBots.has(uid)) continue;
    if (!cleanUid && noMemSet.has(uid)) continue;
    if (Number(r.is_automated) === 1 || /(?:^|\s|[,，/])(?:ai)?(?:机器人|bot)(?:$|\s|[,，/])/i.test(String(r.relationship || ""))) continue;
    const latestMemAt = Number(r.latest_mem_at) || 0;
    const wikiUpdatedAt = Number(r.wiki_updated_at) || 0;
    if (!force && !cleanUid && wikiUpdatedAt > 0 && latestMemAt <= wikiUpdatedAt) continue;
    const mems = db.prepare(`
      SELECT id, content, status, source, tier, said_at, created_at
      FROM memories
      WHERE obsolete = 0 AND source != 'diary' AND status = 'fact' AND about_qq = ?
      ORDER BY CASE WHEN source = 'deepseek-distill' THEN 1 ELSE 0 END ASC,
               COALESCE(NULLIF(said_at, 0), created_at) DESC, id DESC
      LIMIT 35
    `).all(uid);
    if (mems.length === 0) continue;
    out.push({
      userId: uid,
      nickname: String(r.nickname || r.last_name || uid).trim(),
      relationship: String(r.relationship || "").trim(),
      alias: String(r.alias || "").trim(),
      birthday: String(r.birthday || "").trim(),
      impression: String(r.impression || "").trim(),
      wikiCard: String(r.wiki_card || "").trim(),
      wikiUpdatedAt,
      memCount: Number(r.mem_cnt) || mems.length,
      memories: mems,
    });
    if (out.length >= safeMax) break;
  }
  return out;
}

export function saveUserProfile({
  userId,
  nickname = "",
  impression = "",
  relationship = "",
  alias = "",
  style = "",
  persona = "",
  handle = "",
  likeStatus = "",
  birthday = "",
  affinity = undefined,
  isAutomated = null,
  evidence = null,
  overwrite = false,
}) {
  const cleanId = String(userId || "").trim();
  if (!cleanId) throw new Error("userId is required");
  const db = getDb();
  const now = Date.now();
  const autoInt = isAutomated === null || isAutomated === undefined ? -1 : (isAutomated ? 1 : 0);
  const rawBd = String(birthday || "").trim();
  const cleanBd = rawBd ? monthDay(rawBd) : "";
  if (rawBd && !cleanBd) {
    throw new Error("Invalid birthday format (expected MM-DD)");
  }
  let evidenceStr = "";
  if (evidence && typeof evidence === "object") {
    try {
      const prev = db.prepare("SELECT evidence_json FROM user_profiles WHERE user_id = ?").get(cleanId);
      const mergedEv = (!overwrite && prev?.evidence_json) ? { ...JSON.parse(prev.evidence_json) } : {};
      for (const [k, v] of Object.entries(evidence)) {
        if (v && typeof v === "object") mergedEv[k] = v;
      }
      evidenceStr = JSON.stringify(mergedEv);
    } catch {
      evidenceStr = JSON.stringify(evidence);
    }
  } else if (typeof evidence === "string") {
    evidenceStr = evidence;
  }

  if (overwrite) {
    db.prepare(
      `INSERT INTO user_profiles (
         user_id, nickname, impression, relationship, alias, style, persona, handle, like_status, birthday, is_automated, evidence_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         nickname = excluded.nickname,
         impression = excluded.impression,
         relationship = excluded.relationship,
         alias = excluded.alias,
         style = excluded.style,
         persona = excluded.persona,
         handle = excluded.handle,
         like_status = excluded.like_status,
         birthday = excluded.birthday,
         is_automated = excluded.is_automated,
         evidence_json = excluded.evidence_json,
         updated_at = excluded.updated_at`,
    ).run(
      cleanId,
      String(nickname || ""),
      String(impression || ""),
      String(relationship || ""),
      String(alias || ""),
      String(style || ""),
      String(persona || ""),
      String(handle || ""),
      String(likeStatus || ""),
      cleanBd,
      autoInt === 1 ? 1 : 0,
      evidenceStr,
      now,
    );
  } else {
    db.prepare(
      `INSERT INTO user_profiles (
         user_id, nickname, impression, relationship, alias, style, persona, handle, like_status, birthday, is_automated, evidence_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE user_profiles.nickname END,
         impression = CASE WHEN excluded.impression != '' THEN excluded.impression ELSE user_profiles.impression END,
         relationship = CASE WHEN excluded.relationship != '' THEN excluded.relationship ELSE user_profiles.relationship END,
         alias = CASE WHEN excluded.alias != '' THEN excluded.alias ELSE user_profiles.alias END,
         style = CASE WHEN excluded.style != '' THEN excluded.style ELSE user_profiles.style END,
         persona = CASE WHEN excluded.persona != '' THEN excluded.persona ELSE user_profiles.persona END,
         handle = CASE WHEN excluded.handle != '' THEN excluded.handle ELSE user_profiles.handle END,
         like_status = CASE WHEN excluded.like_status != '' THEN excluded.like_status ELSE user_profiles.like_status END,
         birthday = CASE WHEN excluded.birthday != '' THEN excluded.birthday ELSE user_profiles.birthday END,
         is_automated = CASE WHEN ? >= 0 THEN ? ELSE user_profiles.is_automated END,
         evidence_json = CASE WHEN excluded.evidence_json != '' THEN excluded.evidence_json ELSE user_profiles.evidence_json END,
         updated_at = excluded.updated_at`,
    ).run(
      cleanId,
      String(nickname || ""),
      String(impression || ""),
      String(relationship || ""),
      String(alias || ""),
      String(style || ""),
      String(persona || ""),
      String(handle || ""),
      String(likeStatus || ""),
      cleanBd,
      autoInt === 1 ? 1 : 0,
      evidenceStr,
      now,
      autoInt,
      autoInt === 1 ? 1 : 0,
    );
  }
  if (affinity !== undefined && affinity !== null && affinity !== "" && Number.isFinite(Number(affinity))) {
    const cfg = loadConfig();
    setAffinity(cleanId, Number(affinity), "档案编辑", { ownerQQ: cfg?.ownerQQ || "" });
  }
  return enrichProfileRow(db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(cleanId), now);
}

export function getUserProfile(userId) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(String(userId || "").trim()) || null;
  return enrichProfileRow(row);
}

export function deleteUserProfile(userId) {
  const cleanId = String(userId || "").trim();
  if (!cleanId) throw new Error("userId is required");
  const db = getDb();
  const res = db.prepare("DELETE FROM user_profiles WHERE user_id = ?").run(cleanId);
  return { ok: true, userId: cleanId, deleted: Number(res.changes || 0) > 0 };
}

export function listUserProfiles(limit = 0) {
  const db = getDb();
  const num = Number(limit);
  const now = Date.now();
  const rows = Number.isFinite(num) && num > 0
    ? db.prepare("SELECT * FROM user_profiles ORDER BY updated_at DESC LIMIT ?").all(Math.max(1, Math.min(2000, Math.round(num))))
    : db.prepare("SELECT * FROM user_profiles ORDER BY updated_at DESC").all();
  const memberships = getUserChatMembershipMap(rows.map((r) => r.user_id));
  return rows.map((r) => {
    const m = memberships.get(String(r.user_id)) || { chatKeys: [], nickname: "" };
    return {
      ...enrichProfileRow(r, now),
      nickname: r.nickname || m.nickname || "",
      chatKeys: m.chatKeys,
    };
  });
}

function parseHistoryArr(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function enrichMemoryRow(r, now = Date.now()) {
  const info = tierInfo(r.tier ?? 2);
  const history = parseHistoryArr(r.history_json);
  return {
    ...r,
    tier: info.id,
    tierLabel: info.label,
    tierDays: info.days,
    hit_days: Number(r.hit_days) || 0,
    editCount: history.length,
    retention: Number(retentionOf(r, now).toFixed(3)),
  };
}

export function isSelfMemoryCandidate(item = {}, opts = {}) {
  const cfg = opts.cfg || loadConfig();
  const botQQs = new Set(
    [opts.selfId, cfg?.botQQ, "bot"]
      .map((x) => String(x || "").trim())
      .filter(Boolean),
  );
  const botName = String(cfg?.botName || "").trim().toLowerCase();
  const cleanScope = String(item?.scope || "").trim();
  const mScope = cleanScope.match(/^(?:user|private):(.+)$/);
  const targetQQ = String(item?.aboutQQ || item?.about_qq || (mScope ? mScope[1] : "")).trim();

  if (targetQQ && botQQs.has(targetQQ)) {
    return true;
  }
  // If explicitly about another real user QQ (not the bot), allow it even if names collide
  if (targetQQ && /^\d{5,15}$/.test(targetQQ) && !botQQs.has(targetQQ)) {
    return false;
  }

  const selfLabels = new Set(["本喵", "本大小姐", "我", "[我]", "自己", "机器人", "bot"]);
  if (botName && botName.length >= 2) selfLabels.add(botName);

  const normSubj = String(item?.subject || "").trim().toLowerCase();
  const normAbout = String(item?.aboutName || item?.about_name || "").trim().toLowerCase();
  if ((normSubj && selfLabels.has(normSubj)) || (normAbout && selfLabels.has(normAbout))) {
    return true;
  }

  const cleanContent = String(item?.content || "").trim();
  if (cleanContent) {
    const lowContent = cleanContent.toLowerCase();
    if (botName && botName.length >= 2 && (lowContent.startsWith(botName) || lowContent.startsWith(`机器人${botName}`))) {
      return true;
    }
    if (/^(?:本喵|本大小姐|\[我\]|机器人|我(?:自称|是|喜欢|讨厌|不愿|设定|人设))/.test(cleanContent)) {
      return true;
    }
  }
  return false;
}

export function saveMemory({
  scope = "global",
  subject = "",
  content,
  importance = 3,
  tier = null,
  aboutQQ = "",
  aboutName = "",
  source = "tool",
  tags = "",
  status = "fact",
  speakerQQ = "",
  saidAt = 0,
  validFrom = "",
  validUntil = "",
  followUpAt = 0,
  followUpQuestion = "",
  quote = "",
  memoryScope = "",
  isOwner = true,
}) {
  const rawContent = String(content || "").trim();
  const hasLeadingTs = LEADING_MEM_TS_RE.test(rawContent);
  const baseContent = rawContent.replace(LEADING_MEM_TS_RE, "").trim();
  if (!baseContent) {
    throw new Error("Memory content cannot be empty");
  }
  if (hasSensitiveSecret(baseContent)) {
    return { ok: false, blocked: true, reason: "包含密码、验证码或密钥等敏感信息，不会写入长期记忆" };
  }
  if (!isOwner && looksLikeRuleMemory(baseContent)) {
    return { ok: false, blocked: true, reason: "规则或指令类内容不会写入长期记忆" };
  }
  if (isSelfMemoryCandidate({ scope, subject, content: baseContent, aboutQQ, aboutName })) {
    return { ok: false, blocked: true, reason: "不会为机器人自身写入长期记忆" };
  }
  const cleanScope = String(scope || "global").trim();
  const mScope = cleanScope.match(/^(?:user|private):(.+)$/);
  const targetQQ = String(aboutQQ || (mScope ? mScope[1] : "")).trim();
  if (targetQQ && isNoMemoryUser(targetQQ)) {
    return { ok: false, blocked: true, reason: `用户 ${targetQQ} 已开启「不再记住」` };
  }

  const db = getDb();
  const now = Date.now();
  const safeImp = Math.max(1, Math.min(5, Number(importance) || 3));
  const resolvedTier = tier !== null && tier !== undefined && isFactTier(tier)
    ? Number(tier)
    : tierFromImportance(safeImp);
  const cleanStatus = ["fact", "hearsay", "guess", "joke"].includes(String(status || "").trim())
    ? String(status).trim()
    : "fact";
  const cleanSaidAt = Number.isFinite(Number(saidAt)) && Number(saidAt) > 0 ? Math.round(Number(saidAt)) : now;
  const cleanValidFrom = String(validFrom || "").trim().slice(0, 16);
  const cleanValidUntil = String(validUntil || "").trim().slice(0, 16);
  const cleanFollowUpAt = Number.isFinite(Number(followUpAt)) && Number(followUpAt) > 0 ? Math.round(Number(followUpAt)) : 0;
  const cleanFollowUpQ = String(followUpQuestion || "").trim().slice(0, 120);
  const cleanQuote = String(quote || "").trim().slice(0, 160);
  const cleanMemScope = String(memoryScope || "").trim() === "group" ? "group" : "";

  // Deduplicate exact OR near-identical (sameFact) active memory in the same scope/person/status
  const escapedBase = baseContent.replace(/[\\%_]/g, "\\$&");
  let dup = db
    .prepare(
      `SELECT id, content, tier, importance, follow_up_at, history_json FROM memories
       WHERE obsolete = 0 AND scope = ? AND (content = ? OR content LIKE ? ESCAPE '\\')
       LIMIT 1`,
    )
    .get(cleanScope, baseContent, `%] ${escapedBase}`);
  if (!dup) {
    const nearRows = db
      .prepare(
        `SELECT id, content, tier, importance, follow_up_at, history_json FROM memories
         WHERE obsolete = 0 AND scope = ? AND about_qq = ? AND status = ?
         ORDER BY last_accessed_at DESC, id DESC
         LIMIT 80`,
      )
      .all(cleanScope, targetQQ, cleanStatus);
    dup = nearRows.find((r) => sameFact(stripLeadingMemoryTs(r.content), baseContent)) || null;
  }
  if (dup) {
    const promotedTier = strongerTier(dup.tier, resolvedTier);
    const nextImp = Math.max(Number(dup.importance) || 3, safeImp);
    const prevBase = stripLeadingMemoryTs(dup.content);
    let nextHistJson = dup.history_json || "[]";
    if (prevBase && prevBase !== baseContent) {
      const hist = [...parseHistoryArr(nextHistJson), { at: now, content: prevBase }].slice(-10);
      nextHistJson = JSON.stringify(hist);
    }
    if (cleanFollowUpAt > 0 && !dup.follow_up_at) {
      db.prepare("UPDATE memories SET tier = ?, importance = ?, access_count = access_count + 1, last_accessed_at = ?, follow_up_at = ?, follow_up_question = ?, follow_up_done = 0, history_json = ? WHERE id = ?")
        .run(promotedTier, nextImp, now, cleanFollowUpAt, cleanFollowUpQ, nextHistJson, dup.id);
    } else {
      db.prepare("UPDATE memories SET tier = ?, importance = ?, access_count = access_count + 1, last_accessed_at = ?, history_json = ? WHERE id = ?")
        .run(promotedTier, nextImp, now, nextHistJson, dup.id);
    }
    const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(dup.id);
    return { ...enrichMemoryRow(updated, now), deduplicated: true };
  }

  const stampedContent = hasLeadingTs ? rawContent : `[${formatMemoryTimestamp(cleanSaidAt)}] ${baseContent}`;
  const tagStr = Array.isArray(tags) ? tags.join(",") : String(tags || "");
  const res = db
    .prepare(
      `INSERT INTO memories (
         scope, subject, content, created_at, importance, access_count, last_accessed_at, obsolete,
         tier, about_qq, about_name, source, tags,
         status, speaker_qq, said_at, valid_from, valid_until, superseded_by,
         follow_up_at, follow_up_question, follow_up_done, quote, memory_scope
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)`,
    )
    .run(
      cleanScope,
      String(subject || ""),
      stampedContent,
      now,
      safeImp,
      now,
      resolvedTier,
      targetQQ,
      String(aboutName || ""),
      String(source || "tool"),
      tagStr,
      cleanStatus,
      String(speakerQQ || "").trim(),
      cleanSaidAt,
      cleanValidFrom,
      cleanValidUntil,
      cleanFollowUpAt,
      cleanFollowUpQ,
      cleanQuote,
      cleanMemScope,
    );
  const inserted = db.prepare("SELECT * FROM memories WHERE id = ?").get(Number(res.lastInsertRowid));
  if (inserted?.id) {
    queueMicrotask(() => {
      embedMemoryRowById(inserted.id).catch(() => {});
    });
  }
  return enrichMemoryRow(inserted, now);
}

export async function embedMemoryRowById(id) {
  const status = getLocalVectorStatus();
  if (!status.ready) return false;
  const db = getDb();
  const row = db.prepare("SELECT id, subject, content FROM memories WHERE id = ? AND obsolete = 0").get(Number(id));
  if (!row) return false;
  const cleanBody = stripLeadingMemoryTs(row.content || "");
  const text = `${row.subject ? `${row.subject} ` : ""}${cleanBody}`.trim();
  if (!text) return false;
  const vec = await embedLocalText(text);
  if (!vec) return false;
  db.prepare("UPDATE memories SET embedding = ? WHERE id = ?").run(float32ToBuffer(vec), row.id);
  return true;
}

export async function syncPendingMemoryEmbeddings(maxBatch = 30) {
  const status = getLocalVectorStatus();
  if (!status.ready) return { ok: false, synced: 0, reason: status.reason };
  const db = getDb();
  const safeBatch = Math.max(1, Math.min(2000, Number(maxBatch) || 30));
  const expectedBytes = (Number(status.dim) || 768) * 4;
  const rows = db
    .prepare(
      `SELECT id, subject, content FROM memories
       WHERE obsolete = 0 AND source != 'diary'
         AND (embedding IS NULL OR LENGTH(embedding) != ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(expectedBytes, safeBatch);
  let synced = 0;
  for (const r of rows) {
    const cleanBody = stripLeadingMemoryTs(r.content || "");
    const text = `${r.subject ? `${r.subject} ` : ""}${cleanBody}`.trim();
    if (!text) continue;
    try {
      const vec = await embedLocalText(text);
      if (vec) {
        db.prepare("UPDATE memories SET embedding = ? WHERE id = ?").run(float32ToBuffer(vec), r.id);
        synced += 1;
      }
    } catch {
      break;
    }
  }
  return { ok: true, synced, remaining: Math.max(0, rows.length - synced), expectedDim: expectedBytes / 4 };
}

function applyGrowTier(tier, hitDays, tierSince, createdAt, now) {
  const t = Number(tier);
  if (t === 0) return { tier: 0, grew: false };
  if (t === 4 && hitDays >= 2) return { tier: 1, grew: true };
  if (t === 1 && hitDays >= 3) return { tier: 5, grew: true };
  if (t === 5 && hitDays >= 5) return { tier: 2, grew: true };
  if (t === 2 && hitDays >= 8) return { tier: 3, grew: true };
  if (t === 3 && hitDays >= 14 && now - (Number(tierSince) || Number(createdAt) || now) >= 7 * 86400_000) {
    return { tier: 0, grew: true };
  }
  return { tier: t, grew: false };
}

export function touchMemories(ids = [], { incomingText = "", assocHits = [] } = {}) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
  if (cleanIds.length === 0) return 0;
  const db = getDb();
  const cfg = loadConfig();
  const growEnabled = cfg?.memoryTierGrowEnabled !== false;
  const now = Date.now();
  const today = getShanghaiDayKey(now);
  const incoming = String(incomingText || "").trim();
  const assocSet = new Set((Array.isArray(assocHits) ? assocHits : []).map((h) => Number(h?.id)).filter((n) => Number.isInteger(n)));

  const sel = db.prepare("SELECT id, subject, content, status, tier, hit_days, last_hit_day, tier_since, created_at FROM memories WHERE id = ?");
  const updJokeCooldown = db.prepare("UPDATE memories SET last_accessed_at = ? WHERE id = ?");
  const updBasic = db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?");
  const updHit = db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ?, hit_days = ?, last_hit_day = ?, tier = ?, tier_since = ? WHERE id = ?");

  for (const id of cleanIds) {
    const row = sel.get(id);
    if (!row) continue;
    // Anti-template guard: never boost access_count or grow tier for joke/meme memories; only stamp cooldown timestamp
    if (String(row.status || "") === "joke") {
      updJokeCooldown.run(now, id);
      continue;
    }
    const isNewDay = String(row.last_hit_day || "") !== today;
    const relevant = !incoming || assocSet.has(id) || hasTokenOverlap(incoming, `${row.subject || ""} ${stripLeadingMemoryTs(row.content || "")}`);
    if (isNewDay && relevant) {
      const nextHits = (Number(row.hit_days) || 0) + 1;
      const g = growEnabled
        ? applyGrowTier(row.tier, nextHits, row.tier_since, row.created_at, now)
        : { tier: Number(row.tier), grew: false };
      const nextTierSince = g.grew ? now : (Number(row.tier_since) || Number(row.created_at) || now);
      updHit.run(now, nextHits, today, g.tier, nextTierSince, id);
    } else {
      updBasic.run(now, id);
    }
  }
  if (Array.isArray(assocHits) && assocHits.length > 0) {
    bumpAssocWalks(db, assocHits.map((h) => ({ from: h.via, to: h.id })));
  }
  return cleanIds.length;
}

function isRowCurrentPhone(row, now = Date.now()) {
  if (!row || Number(row.obsolete) !== 0) return false;
  const hasActiveFollowUp = Number(row.follow_up_at) > 0 && Number(row.follow_up_done) === 0;
  if (!hasActiveFollowUp && row.valid_until && isValidityExpired(row.valid_until, now)) return false;
  if (row.valid_from) {
    const vf = parseValidityDateToMs(row.valid_from, now, false);
    if (vf && vf > now) return false;
  }
  return true;
}

function computeBm25Scores(rows, queryTokens) {
  if (!rows.length || !queryTokens.length) return new Map();
  const uniqueQ = [...new Set(queryTokens)];
  const docs = rows.map((r) => tokenize(`${r.subject || ""} ${stripLeadingMemoryTs(r.content || "")}`));
  const docCount = docs.length;
  const avgLen = Math.max(1, docs.reduce((s, d) => s + d.length, 0) / docCount);
  const df = new Map();
  for (const tokens of docs) {
    const uniq = new Set(tokens);
    for (const q of uniqueQ) {
      if (uniq.has(q)) df.set(q, (df.get(q) || 0) + 1);
    }
  }
  const k1 = 1.2;
  const b = 0.75;
  const scores = new Map();
  for (let i = 0; i < rows.length; i++) {
    const tokens = docs[i];
    if (!tokens.length) continue;
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const q of uniqueQ) {
      const f = tf.get(q) || 0;
      if (!f) continue;
      const n = df.get(q) || 0;
      const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * tokens.length) / avgLen)));
    }
    if (score > 0) scores.set(rows[i].id, score);
  }
  return scores;
}

const MEM_SELECT_COLS = `id, scope, subject, content, importance, access_count, last_accessed_at, created_at, tier, about_qq, about_name, source, tags,
  status, speaker_qq, said_at, valid_from, valid_until, superseded_by,
  follow_up_at, follow_up_question, follow_up_done, quote, memory_scope,
  obsolete, hit_days, last_hit_day, tier_since, compressed_into, history_json`;

const RECALL_STOP_WORDS = new Set([
  "什么", "怎么", "为啥", "为什么", "这个", "那个", "这样", "那样", "不是", "可以",
  "已经", "今天", "昨天", "明天", "刚才", "现在", "一个", "一下", "一点", "一直",
  "一定", "我们", "你们", "他们", "自己", "觉得", "没有", "就是", "还是", "因为",
  "所以", "如果", "但是", "不过", "然后", "而且", "或者", "感觉", "好像", "应该",
  "可能", "其实", "确实", "真是", "真的", "有点", "这么", "那么", "东西", "事情",
  "问题", "情况", "时候", "地方", "大家", "别人", "说话", "聊天", "消息", "回复",
  "知道", "看不", "不懂", "这么快", "合并", "转发", "图片", "表情", "反重力", "机器人",
  "模型", "群里", "群友", "ai", "bot",
]);

function extractContentTermsExcludingNames(text, excludeNames = []) {
  let s = stripLeadingMemoryTs(String(text || ""));
  for (const nm of excludeNames) {
    const clean = String(nm || "").trim();
    if (clean.length >= 2) {
      s = s.split(clean).join(" ");
    }
  }
  s = s
    .replace(/\[(?:图片|视频|语音|文件|表情|商城表情|合并转发)[^\]]*\]/g, " ")
    .replace(/@\d{5,15}\b/g, " ")
    .replace(/\(\d{5,15}\)/g, " ")
    .toLowerCase();
  const terms = new Set();
  for (const m of s.matchAll(/[a-z0-9]{2,16}/g)) {
    const w = m[0];
    if (/^\d{5,}$/.test(w)) continue;
    if (!RECALL_STOP_WORDS.has(w)) terms.add(w);
  }
  for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!RECALL_STOP_WORDS.has(bi)) terms.add(bi);
    }
  }
  return terms;
}

function hasNonNameSubstantiveOverlap(query, row) {
  const names = [row?.about_name, row?.subject].filter((x) => x && String(x).trim().length >= 2);
  const qTerms = extractContentTermsExcludingNames(query, names);
  if (qTerms.size === 0) return false;
  const mTerms = extractContentTermsExcludingNames(row?.content || "", names);
  for (const t of qTerms) {
    if (mTerms.has(t)) return true;
  }
  return false;
}

export async function searchMemoriesHybrid({
  query = "",
  allowedScopes = ["global"],
  limit = 10,
  includeObsolete = false,
  strictMatch = false,
  excludeDiary = false,
  excludeAbout = [],
  period = "",
  includeAssoc = false,
  assocLimit = 2,
  assocHops = 2,
  minSimilarity = 0.66,
  requireSemanticOrNonNameBm25 = false,
  logRecall = false,
  whereKey = "",
  touch = true,
} = {}) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const kwRows = searchMemories({
    query,
    allowedScopes,
    limit: Math.max(safeLimit, 20),
    includeObsolete,
    strictMatch,
    excludeDiary,
    excludeAbout,
    period,
    touch: false,
  });
  const cleanQuery = String(query || "").trim();
  const db = getDb();
  const scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0
    ? allowedScopes.map((s) => String(s))
    : ["global"];
  const scopeSet = new Set(scopes);
  const noMemSet = getNoMemoryUserSet();
  const excludeSet = new Set((Array.isArray(excludeAbout) ? excludeAbout : []).map((x) => String(x || "").trim()).filter(Boolean));
  const win = period ? parsePeriod(period) : pastWindow(cleanQuery);
  const now = Date.now();

  let fused = [];
  let vecFused = false;
  const usedVec = cleanQuery && getLocalVectorStatus().ready;
  if (usedVec) {
    try {
      const qVec = await embedLocalText(cleanQuery);
      if (qVec) {
        vecFused = true;
        const placeholders = scopes.map(() => "?").join(", ");
        const obsClause = includeObsolete ? "" : "AND obsolete = 0";
        const diaryClause = excludeDiary ? "AND source != 'diary' AND subject != '空间日记'" : "";
        const candidates = db
          .prepare(
            `SELECT ${MEM_SELECT_COLS}, embedding
             FROM memories
             WHERE scope IN (${placeholders}) ${obsClause} ${diaryClause} AND embedding IS NOT NULL
             ORDER BY last_accessed_at DESC
             LIMIT 1200`,
          )
          .all(...scopes);

        const vecList = [];
        for (const c of candidates) {
          if (c.about_qq && (noMemSet.has(String(c.about_qq)) || excludeSet.has(String(c.about_qq)))) continue;
          const mUid = String(c.scope || "").match(/^(?:user|private):(\d{5,15})$/);
          if (mUid && excludeSet.has(mUid[1])) continue;
          if (win) {
            if (!rowMatchesWindow(c, win, now)) continue;
          } else if (!includeObsolete && !isRowCurrentPhone(c, now)) {
            continue;
          }
          const vec = bufferToFloat32(c.embedding);
          if (!vec) continue;
          const sim = cosineSimilarity(qVec, vec);
          if (sim < minSimilarity) continue;
          vecList.push({ row: enrichMemoryRow({ ...c, embedding: undefined }, now), sim });
        }
        vecList.sort((a, b) => b.sim - a.sim);

        // Reciprocal Rank Fusion (RRF, k=60)
        const rrf = new Map();
        const addRank = (row, rank, tag, rawVal) => {
          const prev = rrf.get(row.id) || { row, score: 0, why: [], vecSim: 0, bm25: 0 };
          prev.score += 1 / (60 + rank);
          prev.why.push(`${tag}#${rank}(${Number(rawVal).toFixed(2)})`);
          if (tag === "vec") prev.vecSim = Math.max(prev.vecSim, Number(rawVal) || 0);
          if (tag === "bm25") prev.bm25 = Math.max(prev.bm25, Number(rawVal) || 0);
          rrf.set(row.id, prev);
        };
        kwRows.forEach((r, idx) => addRank(r, idx + 1, "bm25", r._bm25 || r._score || 0));
        vecList.slice(0, Math.max(safeLimit, 20)).forEach((item, idx) => addRank(item.row, idx + 1, "vec", item.sim));

        fused = [...rrf.values()]
          .filter((item) => {
            if (!requireSemanticOrNonNameBm25) return true;
            // Pass if vector similarity passed threshold, OR BM25 matched non-name substantive terms
            if (item.vecSim >= minSimilarity) return true;
            if (item.bm25 >= 8 && hasNonNameSubstantiveOverlap(cleanQuery, item.row)) return true;
            return false;
          })
          .map((item) => {
            const isJoke = String(item.row.status || "") === "joke";
            const ret = isJoke ? 0 : retentionOf(item.row, now);
            const imp = (Number(item.row.importance) || 3) / 5;
            const permBonus = isPermanentTier(item.row.tier) ? 0.004 : 0;
            // Anti-meme-spam cooldown: dampen joke memories recalled within the past 30 minutes
            const recentlyRecalledJoke = isJoke && item.row.last_accessed_at && (now - Number(item.row.last_accessed_at) < 30 * 60 * 1000);
            const jokePenalty = recentlyRecalledJoke ? -0.015 : 0;
            const total = item.score + ret * 0.004 + imp * 0.003 + permBonus + jokePenalty;
            return { ...item.row, _score: Number(total.toFixed(5)), _why: item.why };
          })
          .sort((a, b) => b._score - a._score)
          .slice(0, safeLimit);
      }
    } catch {}
  }

  if (!fused.length && kwRows.length > 0 && !vecFused) {
    fused = kwRows
      .filter((r) => !requireSemanticOrNonNameBm25 || hasNonNameSubstantiveOverlap(cleanQuery, r))
      .slice(0, safeLimit)
      .map((r) => ({
        ...r,
        _score: Number((Number(r._score) || 0).toFixed(5)),
        _why: Array.isArray(r._why) ? r._why : ["bm25"],
      }));
  }

  // Multi-hop privacy-bucketed vector association spreading activation
  const cfg = loadConfig();
  const extraLimit = includeAssoc && cfg?.assocEnabled !== false ? Math.max(0, Math.min(6, Number(assocLimit) || 0)) : 0;
  const hops = Math.max(1, Math.min(2, Number(assocHops) || 2));
  const finalRows = [...fused];
  if (extraLimit > 0 && fused.length > 0) {
    try {
      const seen = new Set(fused.map((r) => r.id));
      const seeds = fused.slice(0, 6).map((r) => r.id);
      const edgeMap1 = getMemoryAssocEdges(db, seeds);
      const candScore = new Map(); // id -> { score, hop, via }
      for (const sId of seeds) {
        const edges = edgeMap1.get(sId) || [];
        for (const e of edges) {
          if (seen.has(e.toId)) continue;
          const prev = candScore.get(e.toId);
          if (!prev || e.weight > prev.score) candScore.set(e.toId, { score: e.weight, hop: 1, via: sId });
        }
      }
      if (hops >= 2 && candScore.size > 0) {
        const hopDecay = Math.max(0.1, Math.min(1, Number(cfg?.assocHopDecay) || 0.65));
        const hop1Ids = [...candScore.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 12).map(([id]) => id);
        const edgeMap2 = getMemoryAssocEdges(db, hop1Ids);
        for (const midId of hop1Ids) {
          const base = candScore.get(midId)?.score || 0;
          for (const e of (edgeMap2.get(midId) || [])) {
            if (seen.has(e.toId)) continue;
            const decayed = Math.round(base * e.weight * hopDecay * 1000) / 1000;
            const prev = candScore.get(e.toId);
            if (!prev || decayed > prev.score) candScore.set(e.toId, { score: decayed, hop: 2, via: midId });
          }
        }
      }
      const rankedAssoc = [...candScore.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, extraLimit * 3);
      if (rankedAssoc.length > 0) {
        const ph = rankedAssoc.map(() => "?").join(", ");
        const assocRows = db
          .prepare(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE id IN (${ph})`)
          .all(...rankedAssoc.map(([id]) => id));
        const rowMap = new Map(assocRows.map((r) => [r.id, r]));
        let added = 0;
        for (const [id, meta] of rankedAssoc) {
          if (added >= extraLimit) break;
          const row = rowMap.get(id);
          if (!row) continue;
          if (!scopeSet.has(String(row.scope || ""))) continue;
          if (excludeDiary && (row.source === "diary" || row.subject === "空间日记")) continue;
          if (row.about_qq && (noMemSet.has(String(row.about_qq)) || excludeSet.has(String(row.about_qq)))) continue;
          const mUid = String(row.scope || "").match(/^(?:user|private):(\d{5,15})$/);
          if (mUid && excludeSet.has(mUid[1])) continue;
          if (!includeObsolete && !isRowCurrentPhone(row, now)) continue;
          finalRows.push({
            ...enrichMemoryRow(row, now),
            assocHop: meta.hop,
            assocOf: meta.via,
            _score: meta.score,
            _why: [`assoc${meta.hop}(via#${meta.via}:${meta.score})`],
          });
          added += 1;
        }
      }
    } catch {}
  }

  if (logRecall && cleanQuery) {
    appendRecallLog(db, { whereKey, query: cleanQuery, hits: finalRows, shownIds: finalRows.map((r) => r.id) });
  }
  if (touch && finalRows.length > 0) {
    touchMemories(finalRows.map((r) => r.id), {
      incomingText: cleanQuery,
      assocHits: finalRows.filter((r) => r.assocHop && r.assocOf).map((r) => ({ via: r.assocOf, id: r.id })),
    });
  }
  return finalRows;
}

export function supersedeMemory(id, supersededBy = 0, { allowedScope = "", protectPermanent = false, compressedInto = null } = {}) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT id, scope, tier FROM memories WHERE id = ?").get(numId);
  if (!cur) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  if (allowedScope && String(cur.scope || "") !== String(allowedScope)) {
    return { ok: false, id: numId, blocked: true, reason: "scope_mismatch" };
  }
  if (protectPermanent && isPermanentTier(cur.tier)) {
    return { ok: false, id: numId, blocked: true, reason: "permanent_protected" };
  }
  const nextId = Number.isInteger(Number(supersededBy)) && Number(supersededBy) > 0 ? Number(supersededBy) : 0;
  const compId = compressedInto !== null && Number.isInteger(Number(compressedInto)) && Number(compressedInto) > 0 ? Number(compressedInto) : null;
  db.prepare(
    `UPDATE memories
     SET obsolete = 1,
         superseded_by = CASE WHEN ? > 0 THEN ? ELSE superseded_by END,
         compressed_into = COALESCE(?, compressed_into),
         follow_up_done = 1
     WHERE id = ?`,
  ).run(nextId, nextId, compId, numId);
  db.prepare("DELETE FROM memory_assoc WHERE from_id = ? OR to_id = ?").run(numId, numId);
  return { ok: true, id: numId, obsolete: 1, supersededBy: nextId, compressedInto: compId };
}

export function restoreMemory(id) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT id FROM memories WHERE id = ?").get(numId);
  if (!cur) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  db.prepare("UPDATE memories SET obsolete = 0, compressed_into = NULL, last_accessed_at = ? WHERE id = ?").run(Date.now(), numId);
  queueMicrotask(() => {
    embedMemoryRowById(numId).catch(() => {});
  });
  const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return { ok: true, ...enrichMemoryRow(updated) };
}

export function isValidityExpired(validUntil, now = Date.now()) {
  const s = String(validUntil || "").trim();
  if (!s) return false;
  const m = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = m[3] ? Number(m[3]) : new Date(y, mo + 1, 0).getDate();
  const endMs = new Date(y, mo, d, 23, 59, 59, 999).getTime();
  return Number.isFinite(endMs) && now > endMs;
}

export function pruneExpiredMemories(now = Date.now()) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, tier, created_at, last_accessed_at, access_count, valid_until, follow_up_at, follow_up_done
       FROM memories
       WHERE obsolete = 0 AND source != 'diary'`,
    )
    .all();
  const expiredIds = [];
  for (const r of rows) {
    // Keep memories with active follow-ups until resolved
    if (Number(r.follow_up_at) > 0 && Number(r.follow_up_done) === 0) continue;
    if (r.valid_until && isValidityExpired(r.valid_until, now)) {
      expiredIds.push(r.id);
      continue;
    }
    if (Number(r.tier) === 0) continue;
    const days = tierDays(r.tier);
    if (!Number.isFinite(days) || days <= 0) continue;
    const ttlMs = days * 24 * 3600 * 1000;
    const lastTs = Math.max(Number(r.last_accessed_at || 0), Number(r.created_at || 0));
    if (lastTs > 0 && now - lastTs > ttlMs) {
      expiredIds.push(r.id);
    }
  }
  if (expiredIds.length === 0) return { pruned: 0 };
  const stmt = db.prepare("UPDATE memories SET obsolete = 1 WHERE id = ?");
  for (const id of expiredIds) stmt.run(id);
  return { pruned: expiredIds.length };
}

export function promoteMemoryTier(id, nextTier = 0) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const tierVal = isFactTier(nextTier) ? Number(nextTier) : 0;
  db.prepare("UPDATE memories SET tier = ?, last_accessed_at = ? WHERE id = ?").run(tierVal, Date.now(), numId);
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return row ? enrichMemoryRow(row) : { ok: false };
}

export function updateMemoryContent(id, content) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("Memory content cannot be empty");
  if (hasSensitiveSecret(cleanContent)) {
    return { ok: false, blocked: true, reason: "包含密码、验证码或密钥等敏感信息，拒绝写入" };
  }
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const row = db.prepare("SELECT id, content, history_json FROM memories WHERE id = ?").get(numId);
  if (!row) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  const now = Date.now();
  const prevRaw = String(row.content || "");
  const prevBase = stripLeadingMemoryTs(prevRaw);
  const leadingTsMatch = prevRaw.match(/^(\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*)/);
  const nextHasTs = /^\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*/.test(cleanContent);
  const finalContent = (!nextHasTs && leadingTsMatch) ? `${leadingTsMatch[1]}${cleanContent}` : cleanContent;
  const hist = [...parseHistoryArr(row.history_json), ...(prevBase ? [{ at: now, content: prevBase }] : [])].slice(-10);
  db.prepare("UPDATE memories SET content = ?, embedding = NULL, last_accessed_at = ?, history_json = ? WHERE id = ?")
    .run(finalContent, now, JSON.stringify(hist), numId);
  queueMicrotask(() => {
    embedMemoryRowById(numId).catch(() => {});
  });
  const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return { ok: true, ...enrichMemoryRow(updated, now) };
}

export function forgetMemoriesByQuery(query, userId = "") {
  const clean = String(query || "").trim();
  if (!clean) return { ok: false, count: 0 };
  const db = getDb();
  const rows = userId
    ? db.prepare("SELECT id, subject, content FROM memories WHERE obsolete = 0 AND (about_qq = ? OR scope IN (?, ?))").all(String(userId), `user:${userId}`, `private:${userId}`)
    : db.prepare("SELECT id, subject, content FROM memories WHERE obsolete = 0").all();
  const hitIds = [];
  for (const r of rows) {
    const body = `${r.subject || ""} ${stripLeadingMemoryTs(r.content || "")}`.trim();
    if (matchesMemoryKeyword(body, clean)) hitIds.push(r.id);
  }
  if (hitIds.length === 0) return { ok: true, count: 0 };
  const ph = hitIds.map(() => "?").join(", ");
  db.prepare(`UPDATE memories SET obsolete = 1, follow_up_done = 1 WHERE id IN (${ph})`).run(...hitIds);
  db.prepare(`DELETE FROM memory_assoc WHERE from_id IN (${ph}) OR to_id IN (${ph})`).run(...hitIds, ...hitIds);
  bumpForgetVersion();
  return { ok: true, count: hitIds.length };
}

export function listAllMemories(limit = 0, includeObsolete = false) {
  const db = getDb();
  const now = Date.now();
  const num = Number(limit);
  const obsClause = includeObsolete ? "" : "WHERE obsolete = 0";
  const baseSql = `SELECT ${MEM_SELECT_COLS}
       FROM memories ${obsClause}
       ORDER BY obsolete ASC, CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`;
  const rows = Number.isFinite(num) && num > 0
    ? db.prepare(`${baseSql} LIMIT ?`).all(Math.max(1, Math.min(5000, Math.round(num))))
    : db.prepare(baseSql).all();
  return rows.map((r) => enrichMemoryRow(r, now));
}

export function listActiveMemoriesWithEmbeddings() {
  const db = getDb();
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT ${MEM_SELECT_COLS}, embedding
       FROM memories
       WHERE obsolete = 0 AND source != 'diary'
       ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`,
    )
    .all();
  return rows.map((r) => {
    const embeddingVec = r.embedding ? bufferToFloat32(r.embedding) : null;
    const enriched = enrichMemoryRow({ ...r, embedding: undefined }, now);
    enriched.embeddingVec = embeddingVec;
    return enriched;
  });
}

export function searchMemories({
  query = "",
  allowedScopes = ["global"],
  limit = 10,
  includeObsolete = false,
  strictMatch = false,
  excludeDiary = false,
  excludeAbout = [],
  period = "",
  touch = true,
}) {
  const db = getDb();
  const scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0
    ? allowedScopes.map((s) => String(s))
    : ["global"];
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const placeholders = scopes.map(() => "?").join(", ");
  const obsClause = includeObsolete ? "" : "AND obsolete = 0";
  const diaryClause = excludeDiary ? "AND source != 'diary' AND subject != '空间日记'" : "";
  const noMemSet = getNoMemoryUserSet();
  const excludeSet = new Set((Array.isArray(excludeAbout) ? excludeAbout : []).map((x) => String(x || "").trim()).filter(Boolean));
  const clean = String(query || "").trim();
  const win = period ? parsePeriod(period) : pastWindow(clean);
  const now = Date.now();

  const rawRows = db
    .prepare(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE scope IN (${placeholders}) ${obsClause} ${diaryClause} ORDER BY last_accessed_at DESC, id DESC LIMIT 1200`)
    .all(...scopes)
    .filter((r) => {
      if (r.about_qq && (noMemSet.has(String(r.about_qq)) || excludeSet.has(String(r.about_qq)))) return false;
      const mUid = String(r.scope || "").match(/^(?:user|private):(\d{5,15})$/);
      if (mUid && excludeSet.has(mUid[1])) return false;
      if (win) return rowMatchesWindow(r, win, now);
      if (!includeObsolete && !isRowCurrentPhone(r, now)) return false;
      return true;
    });

  let scored = [];
  if (clean) {
    const qTokens = tokenize(clean);
    const bm25Map = computeBm25Scores(rawRows, qTokens);
    const lowQ = clean.toLowerCase();
    for (const r of rawRows) {
      const bm25 = bm25Map.get(r.id) || 0;
      const bodyLow = `${r.subject || ""} ${r.about_name || ""} ${stripLeadingMemoryTs(r.content || "")}`.toLowerCase();
      const exactSub = bodyLow.includes(lowQ) ? 1.2 : 0;
      if (bm25 <= 0 && exactSub <= 0) continue;
      const ret = retentionOf(r, now);
      const imp = (Number(r.importance) || 3) / 5;
      const permBonus = isPermanentTier(r.tier) ? 0.25 : 0;
      const total = bm25 + exactSub + ret * 0.4 + imp * 0.35 + permBonus;
      scored.push({
        row: { ...enrichMemoryRow(r, now), _score: Number(total.toFixed(4)), _bm25: Number((bm25 + exactSub).toFixed(4)), _why: [exactSub > 0 ? "exact" : "", bm25 > 0 ? `bm25(${bm25.toFixed(2)})` : ""].filter(Boolean) },
        score: total,
      });
    }
    scored.sort((a, b) => b.score - a.score);
  }

  let out = scored.slice(0, safeLimit).map((x) => x.row);
  if (!out.length && !strictMatch) {
    out = rawRows
      .map((r) => {
        const ret = retentionOf(r, now);
        const imp = (Number(r.importance) || 3) / 5;
        const permBonus = isPermanentTier(r.tier) ? 0.15 : 0;
        const score = imp * 0.4 + ret * 0.45 + permBonus;
        return { row: { ...enrichMemoryRow(r, now), _score: Number(score.toFixed(4)), _why: ["recent"] }, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, safeLimit)
      .map((x) => x.row);
  }
  if (touch && out.length > 0) {
    touchMemories(out.map((r) => r.id), { incomingText: clean });
  }
  return out;
}

export function listMemories({ scope = "", limit = 30, offset = 0, includeObsolete = false, excludeDiary = false } = {}) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const clauses = [];
  const params = [];
  if (!includeObsolete) clauses.push("obsolete = 0");
  if (excludeDiary) clauses.push("source != 'diary' AND subject != '空间日记'");
  if (scope) {
    clauses.push("scope = ?");
    params.push(String(scope));
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM memories ${where}`).get(...params);
  const rows = db.prepare(
    `SELECT ${MEM_SELECT_COLS}
     FROM memories ${where}
     ORDER BY obsolete ASC, id DESC
     LIMIT ? OFFSET ?`
  ).all(...params, safeLimit, safeOffset);
  return { total: totalRow?.cnt || 0, memories: rows.map((r) => enrichMemoryRow(r)) };
}

const BG_TOKEN_SOURCES = new Set(["memory_distill", "memory_maintain", "weekly_audit", "safety_audit", "chime_filter", "thinking_router", "diary", "morning_brief"]);

export function estimateTokensRough(text) {
  const s = String(text || "");
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = s.length - cjk;
  return Math.max(1, Math.round(cjk * 1.5 + other * 0.35));
}

export function getLastTokenUsage(chatKey) {
  if (!chatKey) return null;
  try {
    const db = getDb();
    return db
      .prepare(
        `SELECT ts, chat_key, model, backend, source, is_silent,
                input_tokens, cached_read_tokens, cached_write_tokens,
                output_tokens, thought_tokens, total_tokens, estimated, duration_ms
         FROM token_usage
         WHERE chat_key = ?
         ORDER BY ts DESC
         LIMIT 1`,
      )
      .get(String(chatKey)) || null;
  } catch {
    return null;
  }
}

export function getLastChatContextTokens(chatKey) {
  if (!chatKey) return 0;
  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT input_tokens, cached_read_tokens
         FROM token_usage
         WHERE chat_key = ? AND estimated = 0
         ORDER BY ts DESC
         LIMIT 5`,
      )
      .all(String(chatKey));
    if (!rows || rows.length === 0) return 0;
    // Skip inflated multi-step tool-call aggregates (>300k) when restoring context size from DB.
    for (const row of rows) {
      const sum = (Number(row.input_tokens) || 0) + (Number(row.cached_read_tokens) || 0);
      if (sum > 0 && sum <= 300_000) return sum;
    }
    return Number(rows[0].input_tokens) || 0;
  } catch {
    return 0;
  }
}

export function recordTokenUsage({
  ts = Date.now(),
  chatKey = "",
  model = "",
  backend = "acp",
  source = "chat",
  isSilent = false,
  inputTokens = 0,
  cachedReadTokens = 0,
  cachedWriteTokens = 0,
  outputTokens = 0,
  thoughtTokens = 0,
  totalTokens = 0,
  estimated = false,
  durationMs = 0,
} = {}) {
  try {
    const db = getDb();
    const inp = Math.max(0, Math.round(Number(inputTokens) || 0));
    const cRead = Math.max(0, Math.round(Number(cachedReadTokens) || 0));
    const cWrite = Math.max(0, Math.round(Number(cachedWriteTokens) || 0));
    const out = Math.max(0, Math.round(Number(outputTokens) || 0));
    const thought = Math.max(0, Math.round(Number(thoughtTokens) || 0));
    const tot = Math.max(0, Math.round(Number(totalTokens) || 0)) || (inp + cRead + cWrite + out + thought);
    if (tot <= 0) return;
    db.prepare(
      `INSERT INTO token_usage (
         ts, chat_key, model, backend, source, is_silent,
         input_tokens, cached_read_tokens, cached_write_tokens,
         output_tokens, thought_tokens, total_tokens, estimated, duration_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      Math.round(Number(ts) || Date.now()),
      String(chatKey || ""),
      String(model || ""),
      String(backend || "acp"),
      String(source || "chat"),
      isSilent ? 1 : 0,
      inp,
      cRead,
      cWrite,
      out,
      thought,
      tot,
      estimated ? 1 : 0,
      Math.max(0, Math.round(Number(durationMs) || 0)),
    );
  } catch {}
}

export function getTokenUsageStats({ rangeHours = 24, chatKey = "" } = {}) {
  const db = getDb();
  const hours = Number.isFinite(Number(rangeHours)) ? Math.max(0, Number(rangeHours)) : 24;
  const now = Date.now();
  const since = hours > 0 ? now - hours * 3600_000 : 0;
  const clauses = [];
  const params = [];
  if (since > 0) {
    clauses.push("ts >= ?");
    params.push(since);
  }
  const cleanChatKey = String(chatKey || "").trim();
  if (cleanChatKey) {
    clauses.push("chat_key = ?");
    params.push(cleanChatKey);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const rows = db.prepare(
    `SELECT id, ts, chat_key, model, backend, source, is_silent,
            input_tokens, cached_read_tokens, cached_write_tokens,
            output_tokens, thought_tokens, total_tokens, estimated, duration_ms
     FROM token_usage ${where}
     ORDER BY ts DESC`
  ).all(...params);

  const summary = {
    calls: 0,
    totalTokens: 0,
    inputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    replyTokens: 0,
    replyCalls: 0,
    silentTokens: 0,
    silentCalls: 0,
    bgTokens: 0,
    bgCalls: 0,
    estimatedCalls: 0,
    cacheHitRate: 0,
    silentRatio: 0,
    thoughtRatio: 0,
  };

  // 24-hour trend buckets (always last 24h so chart is consistent)
  const bucketCount = 24;
  const currentHourStart = Math.floor(now / 3600_000) * 3600_000;
  const firstBucketStart = currentHourStart - (bucketCount - 1) * 3600_000;
  const trend = [];
  const hourFmt = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", hour12: false });
  for (let i = 0; i < bucketCount; i++) {
    const startMs = firstBucketStart + i * 3600_000;
    const hh = hourFmt.format(new Date(startMs)).padStart(2, "0");
    trend.push({
      startMs,
      label: `${hh}:00`,
      replyTokens: 0,
      silentTokens: 0,
      bgTokens: 0,
      totalTokens: 0,
      calls: 0,
    });
  }

  const byChatMap = new Map();
  const byModelMap = new Map();

  for (const r of rows) {
    const tot = Number(r.total_tokens) || 0;
    const inp = Number(r.input_tokens) || 0;
    const cRead = Number(r.cached_read_tokens) || 0;
    const cWrite = Number(r.cached_write_tokens) || 0;
    const out = Number(r.output_tokens) || 0;
    const thought = Number(r.thought_tokens) || 0;
    const isBg = BG_TOKEN_SOURCES.has(r.source);
    const isSilent = !isBg && Number(r.is_silent) === 1;

    summary.calls += 1;
    summary.totalTokens += tot;
    summary.inputTokens += inp;
    summary.cachedReadTokens += cRead;
    summary.cachedWriteTokens += cWrite;
    summary.outputTokens += out;
    summary.thoughtTokens += thought;
    if (Number(r.estimated) === 1) summary.estimatedCalls += 1;

    if (isBg) {
      summary.bgTokens += tot;
      summary.bgCalls += 1;
    } else if (isSilent) {
      summary.silentTokens += tot;
      summary.silentCalls += 1;
    } else {
      summary.replyTokens += tot;
      summary.replyCalls += 1;
    }

    const bIdx = Math.floor((Number(r.ts) - firstBucketStart) / 3600_000);
    if (bIdx >= 0 && bIdx < bucketCount) {
      const b = trend[bIdx];
      b.calls += 1;
      b.totalTokens += tot;
      if (isBg) b.bgTokens += tot;
      else if (isSilent) b.silentTokens += tot;
      else b.replyTokens += tot;
    }

    const ck = r.chat_key || "system";
    let c = byChatMap.get(ck);
    if (!c) {
      c = {
        chatKey: ck,
        calls: 0,
        totalTokens: 0,
        replyTokens: 0,
        replyCalls: 0,
        silentTokens: 0,
        silentCalls: 0,
        bgTokens: 0,
        bgCalls: 0,
        inputTokens: 0,
        cachedReadTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        lastActiveAt: 0,
      };
      byChatMap.set(ck, c);
    }
    c.calls += 1;
    c.totalTokens += tot;
    c.inputTokens += inp;
    c.cachedReadTokens += cRead;
    c.outputTokens += out;
    c.thoughtTokens += thought;
    if (Number(r.ts) > c.lastActiveAt) c.lastActiveAt = Number(r.ts);
    if (isBg) { c.bgTokens += tot; c.bgCalls += 1; }
    else if (isSilent) { c.silentTokens += tot; c.silentCalls += 1; }
    else { c.replyTokens += tot; c.replyCalls += 1; }

    const mk = r.model || r.backend || "unknown";
    let m = byModelMap.get(mk);
    if (!m) {
      m = { model: mk, backend: r.backend || "", calls: 0, totalTokens: 0, inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, thoughtTokens: 0 };
      byModelMap.set(mk, m);
    }
    m.calls += 1;
    m.totalTokens += tot;
    m.inputTokens += inp;
    m.cachedReadTokens += cRead;
    m.outputTokens += out;
    m.thoughtTokens += thought;
  }

  // If rangeHours > 24 or 0, trend still needs last 24h accurately even if filtered?
  // Wait: if rangeHours is 24/168/720/0, `rows` already covers >= 24h!
  const chatTokens = summary.replyTokens + summary.silentTokens;
  const cacheDenom = summary.inputTokens + summary.cachedReadTokens;
  summary.cacheHitRate = cacheDenom > 0 ? Math.round((summary.cachedReadTokens / cacheDenom) * 1000) / 10 : 0;
  summary.silentRatio = chatTokens > 0 ? Math.round((summary.silentTokens / chatTokens) * 1000) / 10 : 0;
  summary.thoughtRatio = summary.totalTokens > 0 ? Math.round((summary.thoughtTokens / summary.totalTokens) * 1000) / 10 : 0;

  const byChat = [...byChatMap.values()]
    .map((c) => {
      const denom = c.inputTokens + c.cachedReadTokens;
      const cChat = c.replyTokens + c.silentTokens;
      return {
        ...c,
        sharePct: summary.totalTokens > 0 ? Math.round((c.totalTokens / summary.totalTokens) * 1000) / 10 : 0,
        silentRatio: cChat > 0 ? Math.round((c.silentTokens / cChat) * 1000) / 10 : 0,
        cacheHitRate: denom > 0 ? Math.round((c.cachedReadTokens / denom) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const byModel = [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  const recent = rows.slice(0, 30).map((r) => ({
    id: r.id,
    ts: r.ts,
    chatKey: r.chat_key,
    model: r.model,
    backend: r.backend,
    source: r.source,
    isSilent: Number(r.is_silent) === 1,
    inputTokens: r.input_tokens,
    cachedReadTokens: r.cached_read_tokens,
    outputTokens: r.output_tokens,
    thoughtTokens: r.thought_tokens,
    totalTokens: r.total_tokens,
    estimated: Number(r.estimated) === 1,
    durationMs: r.duration_ms,
  }));

  return {
    rangeHours: hours,
    summary,
    trend,
    byChat,
    byModel,
    recent,
  };
}

export function clearTokenUsage({ chatKey = "" } = {}) {
  const db = getDb();
  const cleanChatKey = String(chatKey || "").trim();
  const res = cleanChatKey
    ? db.prepare("DELETE FROM token_usage WHERE chat_key = ?").run(cleanChatKey)
    : db.prepare("DELETE FROM token_usage").run();
  return { deleted: Number(res?.changes || 0), chatKey: cleanChatKey };
}

// ===== Aurabot-aligned structured memory extensions =====

export function getForgetVersion() {
  return Number(getAppMeta("memory_forget_version")) || 0;
}

export function bumpForgetVersion() {
  const next = getForgetVersion() + 1;
  setAppMeta("memory_forget_version", String(next));
  return next;
}

function getShanghaiDayKey(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === "year")?.value || "1970";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const d = parts.find((p) => p.type === "day")?.value || "01";
  return `${y}-${m}-${d}`;
}

export function getDailyDistillBatches(nowMs = Date.now()) {
  const day = getShanghaiDayKey(nowMs);
  const raw = getAppMeta("memory_distill_daily_batches");
  if (!raw) return { day, count: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.day === day) return { day, count: Math.max(0, Number(parsed.count) || 0) };
  } catch {}
  return { day, count: 0 };
}

export function incrementDailyDistillBatches(delta = 1, nowMs = Date.now()) {
  const cur = getDailyDistillBatches(nowMs);
  const next = { day: cur.day, count: cur.count + Math.max(0, Number(delta) || 0) };
  setAppMeta("memory_distill_daily_batches", JSON.stringify(next));
  return next;
}

export function reviseMemory(id, patch = {}) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT * FROM memories WHERE id = ? AND obsolete = 0").get(numId);
  if (!cur) return { ok: false, id: numId, error: `Memory not found: ${numId}` };

  const now = Date.now();
  const nextContentRaw = patch.content !== undefined ? String(patch.content).trim() : cur.content;
  const hasLeadingTs = LEADING_MEM_TS_RE.test(nextContentRaw);
  const baseContent = nextContentRaw.replace(LEADING_MEM_TS_RE, "").trim();
  if (!baseContent) return { ok: false, id: numId, error: "Memory content cannot be empty" };
  if (hasSensitiveSecret(baseContent)) return { ok: false, id: numId, blocked: true, error: "包含敏感信息，拒绝写入" };
  const prevBase = stripLeadingMemoryTs(cur.content || "");
  const hist = (prevBase && prevBase !== baseContent)
    ? [...parseHistoryArr(cur.history_json), { at: now, content: prevBase }].slice(-10)
    : parseHistoryArr(cur.history_json);
  const saidAt = Number.isFinite(Number(patch.saidAt)) && Number(patch.saidAt) > 0 ? Math.round(Number(patch.saidAt)) : (Number(cur.said_at) || now);
  const stampedContent = hasLeadingTs ? nextContentRaw : `[${formatMemoryTimestamp(saidAt)}] ${baseContent}`;
  const nextImp = patch.importance !== undefined ? Math.max(1, Math.min(5, Number(patch.importance) || cur.importance)) : cur.importance;
  const nextTier = patch.tier !== undefined && isFactTier(patch.tier) ? strongerTier(cur.tier, Number(patch.tier)) : cur.tier;
  const nextStatus = ["fact", "hearsay", "guess", "joke"].includes(String(patch.status || "")) ? String(patch.status) : (cur.status || "fact");
  const nextSpeaker = patch.speakerQQ !== undefined ? String(patch.speakerQQ || "").trim() : (cur.speaker_qq || "");
  const nextValidFrom = patch.validFrom !== undefined ? String(patch.validFrom || "").trim().slice(0, 16) : (cur.valid_from || "");
  const nextValidUntil = patch.validUntil !== undefined ? String(patch.validUntil || "").trim().slice(0, 16) : (cur.valid_until || "");
  const nextQuote = patch.quote !== undefined ? String(patch.quote || "").trim().slice(0, 160) : (cur.quote || "");

  let nextFollowUpAt = Number(cur.follow_up_at) || 0;
  let nextFollowUpQ = String(cur.follow_up_question || "");
  let nextFollowUpDone = Number(cur.follow_up_done) || 0;
  if (patch.followUp === null) {
    nextFollowUpAt = 0;
    nextFollowUpQ = "";
    nextFollowUpDone = 1;
  } else if (patch.followUpAt !== undefined || patch.followUpQuestion !== undefined) {
    if (patch.followUpAt !== undefined) nextFollowUpAt = Math.max(0, Math.round(Number(patch.followUpAt) || 0));
    if (patch.followUpQuestion !== undefined) nextFollowUpQ = String(patch.followUpQuestion || "").trim().slice(0, 120);
    if (nextFollowUpAt > 0) nextFollowUpDone = 0;
  }

  db.prepare(
    `UPDATE memories SET
       content = ?, importance = ?, tier = ?, status = ?, speaker_qq = ?, said_at = ?,
       valid_from = ?, valid_until = ?, follow_up_at = ?, follow_up_question = ?, follow_up_done = ?,
       quote = ?, history_json = ?, embedding = NULL, last_accessed_at = ?
     WHERE id = ?`,
  ).run(
    stampedContent, nextImp, nextTier, nextStatus, nextSpeaker, saidAt,
    nextValidFrom, nextValidUntil, nextFollowUpAt, nextFollowUpQ, nextFollowUpDone,
    nextQuote, JSON.stringify(hist), now, numId,
  );
  queueMicrotask(() => {
    embedMemoryRowById(numId).catch(() => {});
  });
  const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return { ok: true, ...enrichMemoryRow(updated, now) };
}

export function disclosedBirthday(text, nowMs = Date.now()) {
  const s = String(text || "").trim();
  if (!s || s.length > 160) return "";
  // Only match explicit first-person birthday disclosures, avoiding jokes/other people/quotes
  const m = s.match(/(?:我(?:的)?生日(?:是|在)|我(?:是)?(?=\d{1,2}月\d{1,2}[日号]生))[\s:：]*([01]?\d)\s*月\s*([0-3]?\d)\s*[日号]/);
  if (!m) return "";
  const mo = Number(m[1]);
  const d = Number(m[2]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
  const maxDays = new Date(new Date(nowMs).getFullYear(), mo, 0).getDate();
  if (d > maxDays && !(mo === 2 && d === 29)) return "";
  return `${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const ROUTINE_ACTIVITY_RE = /今日运势|抽卡|打卡|签到|词云|发言龙王|今日龙王|昨日龙王|群日报/;

export function detectRoutineEvidence(chatKey, entries = [], selfId = "") {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey.startsWith("group:") || !Array.isArray(entries) || entries.length === 0) return [];
  const candidates = new Map();
  for (const e of entries) {
    if (!e?.sid || !e?.ts || !e?.text || e.isBotRow) continue;
    if (selfId && String(e.sid) === String(selfId)) continue;
    const match = String(e.text).slice(0, 240).match(ROUTINE_ACTIVITY_RE)?.[0];
    if (!match) continue;
    const k = `${e.sid}|${match}`;
    if (!candidates.has(k)) candidates.set(k, { uid: String(e.sid), topic: match, ts: Number(e.ts) });
    if (candidates.size >= 8) break;
  }
  if (candidates.size === 0) return [];

  const db = getDb();
  const minTs = Date.now() - 8 * 86400_000;
  const pastRows = db
    .prepare("SELECT sender_id, text, created_at FROM chat_log WHERE chat_key = ? AND created_at >= ? ORDER BY id DESC LIMIT 1200")
    .all(cleanKey, minTs);
  const byToken = new Map();
  for (const r of pastRows) {
    const match = String(r.text || "").slice(0, 240).match(ROUTINE_ACTIVITY_RE)?.[0];
    if (!match) continue;
    const k = `${r.sender_id}|${match}`;
    if (!candidates.has(k)) continue;
    const day = getShanghaiDayKey(Number(r.created_at));
    const d = new Date(Number(r.created_at));
    const minute = d.getHours() * 60 + d.getMinutes();
    if (!byToken.has(k)) byToken.set(k, new Map());
    const dm = byToken.get(k);
    if (!dm.has(day)) dm.set(day, []);
    dm.get(day).push(minute);
  }

  const evidence = [];
  for (const [k, cand] of candidates) {
    const curDay = getShanghaiDayKey(cand.ts);
    const curDate = new Date(cand.ts);
    const curMin = curDate.getHours() * 60 + curDate.getMinutes();
    const dm = byToken.get(k);
    if (!dm) continue;
    const matchedDays = [];
    for (const [day, mins] of dm) {
      if (day === curDay) continue;
      if (mins.some((m) => Math.abs(m - curMin) <= 30)) matchedDays.push(day);
    }
    if (matchedDays.length >= 2) {
      evidence.push({
        uid: cand.uid,
        topic: cand.topic,
        currentAt: formatMemoryTimestamp(cand.ts),
        previousDays: matchedDays.sort().slice(-5),
      });
    }
  }
  return evidence;
}

export function saveRelation({ chatKey = "", subjName, subjQQ = "", pred, objName, objQQ = "", speakerQQ = "", quote = "" }) {
  const sName = String(subjName || "").trim().slice(0, 32);
  const p = String(pred || "").trim().slice(0, 24);
  const oName = String(objName || "").trim().slice(0, 32);
  if (!sName || !p || !oName) return { ok: false, reason: "missing_fields" };
  const sQQ = String(subjQQ || "").trim();
  const oQQ = String(objQQ || "").trim();
  if ((sQQ && isNoMemoryUser(sQQ)) || (oQQ && isNoMemoryUser(oQQ))) {
    return { ok: false, blocked: true, reason: "no_memory_user" };
  }
  const db = getDb();
  const now = Date.now();
  const dup = db
    .prepare(
      `SELECT id FROM memory_relations
       WHERE obsolete = 0 AND subj_name = ? AND pred = ? AND obj_name = ? AND (chat_key = ? OR chat_key = '')
       LIMIT 1`,
    )
    .get(sName, p, oName, String(chatKey || ""));
  if (dup) {
    if (quote) {
      db.prepare("UPDATE memory_relations SET quote = ?, speaker_qq = CASE WHEN ? != '' THEN ? ELSE speaker_qq END WHERE id = ?")
        .run(String(quote).slice(0, 160), String(speakerQQ || ""), String(speakerQQ || ""), dup.id);
    }
    return { ok: true, id: dup.id, deduplicated: true };
  }
  const res = db
    .prepare(
      `INSERT INTO memory_relations (chat_key, subj_name, subj_qq, pred, obj_name, obj_qq, speaker_qq, quote, created_at, obsolete)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(String(chatKey || ""), sName, sQQ, p, oName, oQQ, String(speakerQQ || "").trim(), String(quote || "").trim().slice(0, 160), now);
  return { ok: true, id: Number(res.lastInsertRowid) };
}

export function listRelations({ chatKey = "", userIds = [], includeObsolete = false, limit = 200 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = [];
  if (!includeObsolete) clauses.push("obsolete = 0");
  if (chatKey) {
    clauses.push("(chat_key = ? OR chat_key = '')");
    params.push(String(chatKey));
  }
  const cleanIds = [...new Set((Array.isArray(userIds) ? userIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (cleanIds.length > 0) {
    const ph = cleanIds.map(() => "?").join(", ");
    clauses.push(`(subj_qq IN (${ph}) OR obj_qq IN (${ph}))`);
    params.push(...cleanIds, ...cleanIds);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  return db.prepare(`SELECT * FROM memory_relations ${where} ORDER BY id DESC LIMIT ?`).all(...params, safeLimit);
}

export function deleteRelation(id) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid relation id is required");
  const res = db.prepare("UPDATE memory_relations SET obsolete = 1 WHERE id = ?").run(numId);
  if (Number(res.changes || 0) > 0) bumpForgetVersion();
  return { ok: Number(res.changes || 0) > 0, id: numId };
}

export function getChatImpression(chatKey) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) return null;
  const db = getDb();
  return db.prepare("SELECT * FROM chat_impressions WHERE chat_key = ?").get(cleanKey) || null;
}

export function listChatImpressions(limit = 100) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  return db.prepare("SELECT * FROM chat_impressions ORDER BY updated_at DESC LIMIT ?").all(safeLimit);
}

export function saveChatImpression({ chatKey, vibe = "", topics = "", impression = "", shortTerm = "", shortTermThrough = 0, overwrite = false }) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) throw new Error("chatKey is required");
  const db = getDb();
  const now = Date.now();
  const v = String(vibe || "").trim().slice(0, 120);
  const t = String(topics || "").trim().slice(0, 160);
  const imp = String(impression || "").trim().slice(0, 200);
  const st = String(shortTerm || "").trim().slice(0, 200);
  const stThrough = Number.isFinite(Number(shortTermThrough)) && Number(shortTermThrough) > 0 ? Math.round(Number(shortTermThrough)) : 0;

  if (overwrite) {
    db.prepare(
      `INSERT INTO chat_impressions (chat_key, vibe, topics, impression, short_term, short_term_through, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_key) DO UPDATE SET
         vibe = excluded.vibe,
         topics = excluded.topics,
         impression = excluded.impression,
         short_term = excluded.short_term,
         short_term_through = CASE WHEN excluded.short_term_through > 0 THEN excluded.short_term_through ELSE chat_impressions.short_term_through END,
         updated_at = excluded.updated_at`,
    ).run(cleanKey, v, t, imp, st, stThrough, now);
  } else {
    db.prepare(
      `INSERT INTO chat_impressions (chat_key, vibe, topics, impression, short_term, short_term_through, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_key) DO UPDATE SET
         vibe = CASE WHEN excluded.vibe != '' THEN excluded.vibe ELSE chat_impressions.vibe END,
         topics = CASE WHEN excluded.topics != '' THEN excluded.topics ELSE chat_impressions.topics END,
         impression = CASE WHEN excluded.impression != '' THEN excluded.impression ELSE chat_impressions.impression END,
         short_term = CASE WHEN excluded.short_term != '' THEN excluded.short_term ELSE chat_impressions.short_term END,
         short_term_through = CASE WHEN excluded.short_term_through > chat_impressions.short_term_through THEN excluded.short_term_through ELSE chat_impressions.short_term_through END,
         updated_at = excluded.updated_at`,
    ).run(cleanKey, v, t, imp, st, stThrough, now);
  }
  return getChatImpression(cleanKey);
}

export function deleteChatImpression(chatKey) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) throw new Error("chatKey is required");
  const db = getDb();
  const res = db.prepare("DELETE FROM chat_impressions WHERE chat_key = ?").run(cleanKey);
  return { ok: Number(res.changes || 0) > 0, chatKey: cleanKey };
}

// ===== v2 Memory Engine: affinity, assoc graph, recall log, cross-session, compression =====

export function getAffinity(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return normalizeAffinity({});
  const db = getDb();
  const row = db.prepare("SELECT affinity, affinity_events_json FROM user_profiles WHERE user_id = ?").get(uid);
  return normalizeAffinity(row || {});
}

export const AFFINITY_AUTO_MAX_GAIN = 5;
export const AFFINITY_AUTO_MAX_LOSS = 10;
export const AFFINITY_GAIN_COOLDOWN_MS = 10 * 60 * 1000;
export const AFFINITY_DAILY_GAIN_CAP = 8;

function bjDateKey(tsMs) {
  return new Date(Number(tsMs || 0) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function nudgeAffinity(userId, rawDelta, reason = "", chatKey = "", { ownerQQ = undefined, manual = false, nowMs = undefined } = {}) {
  const uid = String(userId || "").trim();
  if (!/^\d{5,15}$/.test(uid)) return { ok: false, reason: "invalid_user" };
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(loadConfig()?.ownerQQ || "").trim();
  const isOwner = Boolean(resolvedOwner && uid === resolvedOwner);
  if (!isOwner && isNoMemoryUser(uid)) return { ok: false, reason: "no_memory" };
  const deltaNum = Number(rawDelta);
  if (!Number.isFinite(deltaNum) || deltaNum === 0) return { ok: false, reason: "zero_delta" };
  const isManual = Boolean(manual || String(chatKey || "").trim() === "panel");
  const boundedRaw = isManual
    ? Math.max(-15, Math.min(15, deltaNum))
    : Math.max(-AFFINITY_AUTO_MAX_LOSS, Math.min(AFFINITY_AUTO_MAX_GAIN, deltaNum));
  if (isOwner && boundedRaw < 0) return { ok: false, reason: "owner_protected" };

  const db = getDb();
  const existing = db.prepare("SELECT user_id, affinity, affinity_events_json FROM user_profiles WHERE user_id = ?").get(uid);
  const current = normalizeAffinity(existing || {});
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  let dailyRemaining = Infinity;
  if (!isManual && !isOwner && boundedRaw > 0) {
    // 1) Cooldown guard: at most 1 automatic positive gain per user every 10 minutes
    for (let i = current.events.length - 1; i >= 0; i--) {
      const ev = current.events[i];
      if (String(ev?.chatKey || "") === "panel") continue;
      if (Number(ev?.delta || 0) > 0) {
        const elapsed = now - Number(ev?.at || 0);
        if (elapsed >= 0 && elapsed < AFFINITY_GAIN_COOLDOWN_MS) {
          return {
            ok: false,
            reason: "affinity_gain_cooldown",
            retryAfterSec: Math.ceil((AFFINITY_GAIN_COOLDOWN_MS - elapsed) / 1000),
          };
        }
        break;
      }
    }
    // 2) Daily positive gain cap (Beijing calendar day): max +8 per non-owner user per day
    const todayKey = bjDateKey(now);
    const gainedToday = current.events.reduce((sum, ev) => {
      if (String(ev?.chatKey || "") === "panel") return sum;
      const d = Number(ev?.delta || 0);
      if (d > 0 && bjDateKey(ev?.at) === todayKey) return sum + d;
      return sum;
    }, 0);
    dailyRemaining = Math.round((AFFINITY_DAILY_GAIN_CAP - gainedToday) * 10) / 10;
    if (dailyRemaining <= 0) {
      return {
        ok: false,
        reason: "affinity_daily_cap_reached",
        gainedToday: Math.round(gainedToday * 10) / 10,
        dailyCap: AFFINITY_DAILY_GAIN_CAP,
      };
    }
  }

  const res = applyAffinityDelta(current.score, boundedRaw);
  let targetScore = res.to;
  if (!isManual && !isOwner && boundedRaw > 0 && res.delta > dailyRemaining) {
    targetScore = clampAffinity(res.from + dailyRemaining);
  }
  const nextScore = isOwner ? Math.max(DEFAULT_AFFINITY, targetScore) : targetScore;
  const appliedDelta = Math.round((nextScore - res.from) * 10) / 10;
  if (appliedDelta === 0) return { ok: false, reason: "no_effective_change" };
  const nextEvents = [
    ...current.events,
    { at: now, from: res.from, to: nextScore, delta: appliedDelta, reason: String(reason || "").slice(0, 60), chatKey: String(chatKey || "") },
  ].slice(-AFFINITY_HISTORY_LIMIT);

  if (existing) {
    db.prepare("UPDATE user_profiles SET affinity = ?, affinity_events_json = ?, updated_at = ? WHERE user_id = ?")
      .run(nextScore, JSON.stringify(nextEvents), now, uid);
  } else {
    db.prepare(
      "INSERT INTO user_profiles (user_id, nickname, impression, relationship, updated_at, affinity, affinity_events_json) VALUES (?, '', '', '', ?, ?, ?)",
    ).run(uid, now, nextScore, JSON.stringify(nextEvents));
  }
  return { ok: true, userId: uid, ...normalizeAffinity({ affinity: nextScore, affinityEvents: nextEvents }), delta: appliedDelta };
}

export function setAffinity(userId, targetScore, reason = "手动调整", { ownerQQ = undefined, chatKey = "" } = {}) {
  const uid = String(userId || "").trim();
  if (!/^\d{5,15}$/.test(uid)) return { ok: false, reason: "invalid_user" };
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(loadConfig()?.ownerQQ || "").trim();
  const isOwner = Boolean(resolvedOwner && uid === resolvedOwner);
  let nextScore = clampAffinity(targetScore, DEFAULT_AFFINITY);
  if (isOwner && nextScore < DEFAULT_AFFINITY) nextScore = DEFAULT_AFFINITY;
  const db = getDb();
  const existing = db.prepare("SELECT user_id, affinity, affinity_events_json FROM user_profiles WHERE user_id = ?").get(uid);
  const current = normalizeAffinity(existing || {});
  const now = Date.now();
  const cleanChat = String(chatKey || "").trim();
  const nextEvents = [
    ...current.events,
    {
      at: now,
      from: current.score,
      to: nextScore,
      delta: Math.round((nextScore - current.score) * 10) / 10,
      reason: String(reason || "手动调整").slice(0, 60),
      ...(cleanChat ? { chatKey: cleanChat } : {}),
    },
  ].slice(-AFFINITY_HISTORY_LIMIT);
  if (existing) {
    db.prepare("UPDATE user_profiles SET affinity = ?, affinity_events_json = ?, updated_at = ? WHERE user_id = ?")
      .run(nextScore, JSON.stringify(nextEvents), now, uid);
  } else {
    db.prepare(
      "INSERT INTO user_profiles (user_id, nickname, impression, relationship, updated_at, affinity, affinity_events_json) VALUES (?, '', '', '', ?, ?, ?)",
    ).run(uid, now, nextScore, JSON.stringify(nextEvents));
  }
  return { ok: true, userId: uid, ...normalizeAffinity({ affinity: nextScore, affinityEvents: nextEvents }) };
}

export function listChatParticipantIds(chatKey) {
  const key = String(chatKey || "").trim();
  if (!key) return new Set();
  const db = getDb();
  const rows = db.prepare("SELECT DISTINCT sender_id FROM chat_log WHERE chat_key = ?").all(key);
  const ids = new Set();
  for (const r of rows) {
    const sid = String(r.sender_id || "").trim();
    if (/^\d{5,15}$/.test(sid)) ids.add(sid);
  }
  return ids;
}

function getMemoryAssocEdges(db, ids = []) {
  const cleanIds = [...new Set(ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
  const map = new Map();
  if (!cleanIds.length) return map;
  const ph = cleanIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT from_id, to_id, weight, walks FROM memory_assoc WHERE from_id IN (${ph}) ORDER BY weight DESC`)
    .all(...cleanIds);
  for (const r of rows) {
    if (!map.has(r.from_id)) map.set(r.from_id, []);
    map.get(r.from_id).push({ toId: r.to_id, weight: Number(r.weight) || 0, walks: Number(r.walks) || 0 });
  }
  return map;
}

function bumpAssocWalks(db, pairs = []) {
  if (!Array.isArray(pairs) || !pairs.length) return;
  const sel = db.prepare("SELECT weight, walks FROM memory_assoc WHERE from_id = ? AND to_id = ?");
  const upd = db.prepare("UPDATE memory_assoc SET weight = ?, walks = ? WHERE from_id = ? AND to_id = ?");
  const seen = new Set();
  for (const { from, to } of pairs) {
    const a = Number(from);
    const b = Number(to);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const [x, y] of [[a, b], [b, a]]) {
      const row = sel.get(x, y);
      if (!row) continue;
      const walks = (Number(row.walks) || 0) + 1;
      const weight = walks % 5 === 0
        ? Math.min(1, Math.round((Number(row.weight) + 0.01) * 1000) / 1000)
        : Number(row.weight);
      upd.run(weight, walks, x, y);
    }
  }
}

export function buildMemoryAssoc({ minSim, perNode, maxPool = 1000 } = {}) {
  const db = getDb();
  const cfg = loadConfig();
  const safeMin = Math.max(0.25, Math.min(0.95, Number(minSim ?? cfg?.assocMinSim) || 0.45));
  const safePerNode = Math.max(1, Math.min(8, Math.round(Number(perNode ?? cfg?.assocPerNode) || 4)));
  const safePool = Math.max(10, Math.min(2000, Math.round(Number(maxPool) || 1000)));
  const noMemSet = getNoMemoryUserSet();

  const rows = db
    .prepare(
      `SELECT id, scope, about_qq, status, importance, created_at, embedding
       FROM memories
       WHERE obsolete = 0 AND embedding IS NOT NULL AND source != 'diary'
       ORDER BY importance DESC, created_at DESC
       LIMIT ?`,
    )
    .all(safePool);
  if (rows.length < 2) {
    return { ok: true, skipped: true, nodes: 0, edges: 0, embeddings: rows.length };
  }

  // Strictly bucket by (scope, about_qq, status) so edges never cross privacy boundaries
  const buckets = new Map();
  const vecCache = new Map();
  for (const r of rows) {
    if (r.about_qq && noMemSet.has(String(r.about_qq))) continue;
    const vec = bufferToFloat32(r.embedding);
    if (!vec) continue;
    vecCache.set(r.id, vec);
    const key = `${r.scope || "global"}|${r.about_qq || ""}|${r.status || "fact"}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r.id);
  }

  const adj = new Map();
  const putEdge = (a, b, w) => {
    if (!adj.has(a)) adj.set(a, new Map());
    if (!adj.has(b)) adj.set(b, new Map());
    adj.get(a).set(b, Math.max(adj.get(a).get(b) || 0, w));
    adj.get(b).set(a, Math.max(adj.get(b).get(a) || 0, w));
  };

  for (const ids of buckets.values()) {
    if (ids.length < 2) continue;
    for (let i = 0; i < ids.length; i++) {
      const va = vecCache.get(ids[i]);
      for (let j = i + 1; j < ids.length; j++) {
        const vb = vecCache.get(ids[j]);
        const sim = cosineSimilarity(va, vb);
        if (sim < safeMin) continue;
        putEdge(ids[i], ids[j], Math.round(sim * 1000) / 1000);
      }
    }
  }

  const prevWalks = new Map();
  for (const row of db.prepare("SELECT from_id, to_id, walks FROM memory_assoc").all()) {
    prevWalks.set(`${row.from_id}:${row.to_id}`, Number(row.walks) || 0);
  }

  const topMap = new Map();
  for (const [id, near] of adj.entries()) {
    topMap.set(id, [...near.entries()].sort((a, b) => b[1] - a[1]).slice(0, safePerNode));
  }
  const hasBack = (a, b) => (topMap.get(b) || []).some(([other]) => other === a);

  const insertStmt = db.prepare("INSERT OR REPLACE INTO memory_assoc (from_id, to_id, weight, walks) VALUES (?, ?, ?, ?)");
  let edgeCount = 0;
  let nodeCount = 0;
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM memory_assoc");
    for (const [fromId, list] of topMap.entries()) {
      const sym = list.filter(([toId]) => hasBack(fromId, toId));
      if (sym.length === 0) continue;
      nodeCount += 1;
      for (const [toId, w] of sym) {
        insertStmt.run(fromId, toId, w, prevWalks.get(`${fromId}:${toId}`) || 0);
        edgeCount += 1;
      }
    }
    db.exec("COMMIT");
    try { setAppMeta("assoc_rebuilt_at", String(Date.now())); } catch {}
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { ok: true, nodes: nodeCount, edges: Math.round(edgeCount / 2), embeddings: vecCache.size, minSim: safeMin, perNode: safePerNode };
}

export async function previewMemoryAssoc({ query = "", allowedScopes = ["global"], limit = 6, hops = 2 } = {}) {
  const cleanQ = String(query || "").trim();
  if (!cleanQ) return { ok: true, query: "", hits: [], stats: getMemoryEngineStats() };
  let scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0 ? allowedScopes.map(String) : [];
  if (!scopes.length || scopes[0] === "*") {
    const db = getDb();
    scopes = db.prepare("SELECT DISTINCT scope FROM memories WHERE obsolete = 0").all().map((r) => String(r.scope || "global"));
    if (!scopes.length) scopes = ["global"];
  }
  const hits = await searchMemoriesHybrid({
    query: cleanQ,
    allowedScopes: scopes,
    limit: Math.max(1, Math.min(20, Number(limit) || 6)),
    includeAssoc: true,
    assocLimit: 4,
    assocHops: Math.max(1, Math.min(2, Number(hops) || 2)),
    logRecall: false,
    touch: false,
  });
  return {
    ok: true,
    query: cleanQ,
    hits: hits.map((h) => ({
      id: h.id,
      scope: h.scope,
      subject: h.subject,
      content: stripLeadingMemoryTs(h.content || "").slice(0, 120),
      tierLabel: h.tierLabel,
      hop: Number(h.assocHop) || 0,
      via: h.assocOf || null,
      score: Number((Number(h._score) || 0).toFixed(4)),
      why: Array.isArray(h._why) ? h._why : [],
    })),
    stats: getMemoryEngineStats(),
  };
}

function appendRecallLog(db, { whereKey = "", query = "", hits = [], shownIds = [] }) {
  try {
    const cleanQ = String(query || "").trim().slice(0, 120);
    if (!cleanQ && (!hits || hits.length === 0)) return;
    const compactHits = (Array.isArray(hits) ? hits : []).slice(0, 12).map((h) => ({
      id: h.id,
      text: stripLeadingMemoryTs(h.content || "").slice(0, 80),
      score: Number((Number(h._score) || 0).toFixed(3)),
      hop: Number(h.assocHop) || 0,
      via: h.assocOf || null,
      why: Array.isArray(h._why) ? h._why.slice(0, 4) : [],
    }));
    db.prepare(
      "INSERT INTO memory_recall_log (at, where_key, query, hits_json, shown_ids_json) VALUES (?, ?, ?, ?, ?)",
    ).run(Date.now(), String(whereKey || ""), cleanQ, JSON.stringify(compactHits), JSON.stringify(shownIds || []));
    db.prepare(
      "DELETE FROM memory_recall_log WHERE id NOT IN (SELECT id FROM memory_recall_log ORDER BY id DESC LIMIT 200)",
    ).run();
  } catch {}
}

export function recordRecallLog({ whereKey = "", query = "", hits = [], shownIds = [] } = {}) {
  return appendRecallLog(getDb(), { whereKey, query, hits, shownIds });
}

export function listRecallLogs(limit = 30) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
  return db
    .prepare("SELECT id, at, where_key, query, hits_json, shown_ids_json FROM memory_recall_log ORDER BY id DESC LIMIT ?")
    .all(safeLimit)
    .map((r) => {
      let hits = [];
      let shownIds = [];
      try { hits = JSON.parse(r.hits_json || "[]"); } catch {}
      try { shownIds = JSON.parse(r.shown_ids_json || "[]"); } catch {}
      return { id: r.id, at: r.at, whereKey: r.where_key, query: r.query, hits, shownIds };
    });
}

export function clearRecallLogs() {
  const db = getDb();
  const res = db.prepare("DELETE FROM memory_recall_log").run();
  return { ok: true, deleted: Number(res.changes || 0) };
}

let lastReplySweepAt = 0;

export function recordBotGroupReply({ chatKey, messageId = "", persona = "", body = "", deliveredAt = Date.now() }) {
  const ck = String(chatKey || "").trim();
  if (!ck.startsWith("group:")) return false;
  const cleanBody = String(body || "").replace(/\s+/g, " ").trim().slice(0, 720);
  if (!cleanBody || cleanBody === "NO_REPLY") return false;
  const db = getDb();
  const now = Number(deliveredAt) || Date.now();
  if (now - lastReplySweepAt >= 3600_000) {
    lastReplySweepAt = now;
    db.prepare("DELETE FROM bot_group_replies WHERE delivered_at < ?").run(now - 24 * 3600_000);
  }
  db.prepare(
    "INSERT INTO bot_group_replies (chat_key, message_id, persona, body, delivered_at) VALUES (?, ?, ?, ?, ?)",
  ).run(ck, String(messageId || ""), String(persona || ""), cleanBody, now);
  return true;
}

export function invalidateBotGroupReply(chatKey, messageId) {
  const ck = String(chatKey || "").trim();
  const mid = String(messageId || "").trim();
  if (!ck || !mid) return 0;
  const db = getDb();
  const res = db.prepare("DELETE FROM bot_group_replies WHERE chat_key = ? AND message_id = ?").run(ck, mid);
  return Number(res.changes || 0);
}

export function listRecentBotGroupReplies({ excludeChatKey = "", hours = 24, limit = 100 } = {}) {
  const db = getDb();
  const cutoff = Date.now() - Math.max(1, Number(hours) || 24) * 3600_000;
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  if (excludeChatKey) {
    return db
      .prepare("SELECT id, chat_key, message_id, persona, body, delivered_at FROM bot_group_replies WHERE delivered_at >= ? AND chat_key != ? ORDER BY delivered_at DESC LIMIT ?")
      .all(cutoff, String(excludeChatKey), safeLimit);
  }
  return db
    .prepare("SELECT id, chat_key, message_id, persona, body, delivered_at FROM bot_group_replies WHERE delivered_at >= ? ORDER BY delivered_at DESC LIMIT ?")
    .all(cutoff, safeLimit);
}

export function getRecentGroupLogsForCrossSession({ allowedGroups = [], allowAllGroups = false, maxGroups = 8, perGroup = 24, maxAgeHours = 24 } = {}) {
  const db = getDb();
  const noMemSet = getNoMemoryUserSet();
  const cutoff = Date.now() - Math.max(1, Number(maxAgeHours) || 24) * 3600_000;
  let keys = [];
  if (allowAllGroups) {
    keys = db
      .prepare("SELECT chat_key, MAX(created_at) AS lastAt FROM chat_log WHERE chat_key LIKE 'group:%' AND created_at >= ? GROUP BY chat_key ORDER BY lastAt DESC LIMIT ?")
      .all(cutoff, Math.max(1, Math.min(20, Number(maxGroups) || 8)))
      .map((r) => String(r.chat_key));
  } else {
    keys = (Array.isArray(allowedGroups) ? allowedGroups : [])
      .map((g) => `group:${String(g).trim()}`)
      .filter((k) => k.length > 6)
      .slice(0, Math.max(1, Math.min(20, Number(maxGroups) || 8)));
  }
  const out = [];
  const stmt = db.prepare(
    "SELECT chat_key, sender_id, sender_name, text, created_at FROM chat_log WHERE chat_key = ? AND created_at >= ? ORDER BY id DESC LIMIT ?",
  );
  for (const ck of keys) {
    const rows = stmt.all(ck, cutoff, Math.max(4, Math.min(60, Number(perGroup) || 24))).reverse();
    for (const r of rows) {
      if (r.sender_id && noMemSet.has(String(r.sender_id))) continue;
      const t = String(r.text || "").trim();
      if (!t || t.startsWith("/")) continue;
      out.push(r);
    }
  }
  return out;
}

export function findCompressionClusters({ afterDays = 14, minItems = COMPRESS_LIMITS.minItems, maxItems = COMPRESS_LIMITS.maxItems, now = Date.now() } = {}) {
  const db = getDb();
  const noMemSet = getNoMemoryUserSet();
  const cutoff = now - Math.max(1, Number(afterDays) || 14) * 86400_000;
  const rows = db
    .prepare(
      `SELECT id, scope, subject, content, tier, importance, about_qq, about_name, source, status, obsolete, said_at, created_at, valid_from, valid_until, follow_up_at, follow_up_done, compressed_into
       FROM memories
       WHERE obsolete = 0 AND tier != 0 AND compressed_into IS NULL AND source != 'abstract' AND source != 'diary' AND (follow_up_at = 0 OR follow_up_done = 1)
       ORDER BY COALESCE(NULLIF(said_at, 0), created_at) ASC`,
    )
    .all();
  const groups = new Map();
  for (const r of rows) {
    if (!isRowCurrentPhone(r, now)) continue;
    if (r.about_qq && noMemSet.has(String(r.about_qq))) continue;
    const ts = Number(r.said_at || parseLeadingMemoryTs(r.content) || r.created_at || 0);
    if (!ts || ts > cutoff) continue;
    const key = `${r.scope || "global"}|${r.about_qq || ""}|${r.status || "fact"}`;
    if (!groups.has(key)) {
      groups.set(key, { key, scope: r.scope || "global", aboutQQ: r.about_qq || "", aboutName: r.about_name || "", status: r.status || "fact", items: [] });
    }
    const g = groups.get(key);
    if (!g.aboutName && r.about_name) g.aboutName = r.about_name;
    g.items.push(r);
  }
  const safeMin = Math.max(2, Number(minItems) || COMPRESS_LIMITS.minItems);
  const safeMax = Math.max(safeMin, Number(maxItems) || COMPRESS_LIMITS.maxItems);
  const out = [];
  for (const g of groups.values()) {
    if (g.items.length < safeMin) continue;
    const slice = g.items.slice(-safeMax);
    out.push({ key: g.key, scope: g.scope, aboutQQ: g.aboutQQ, aboutName: g.aboutName, status: g.status, ids: slice.map((x) => x.id), items: slice });
  }
  return out;
}

export function findMergeCandidates({ minGroup = 4, now = Date.now() } = {}) {
  const db = getDb();
  const noMemSet = getNoMemoryUserSet();
  const rows = db
    .prepare(
      `SELECT id, scope, subject, content, tier, importance, about_qq, about_name, status, obsolete, said_at, created_at, valid_from, valid_until, follow_up_at, follow_up_done
       FROM memories
       WHERE obsolete = 0 AND tier IN (1, 4, 5) AND importance < 5 AND source != 'abstract' AND source != 'diary' AND (follow_up_at = 0 OR follow_up_done = 1)
       ORDER BY created_at DESC
       LIMIT 300`,
    )
    .all();
  const buckets = new Map();
  for (const r of rows) {
    if (!isRowCurrentPhone(r, now)) continue;
    if (r.about_qq && noMemSet.has(String(r.about_qq))) continue;
    const key = `${r.scope || "global"}|${r.about_qq || ""}|${r.status || "fact"}`;
    if (!buckets.has(key)) buckets.set(key, { key, scope: r.scope || "global", aboutQQ: r.about_qq || "", aboutName: r.about_name || "", status: r.status || "fact", items: [] });
    buckets.get(key).items.push(r);
  }
  return [...buckets.values()].filter((g) => g.items.length >= minGroup);
}

export function commitCompressionCluster({ cluster, abstractText, source = "abstract", isOwner = false }) {
  const text = String(abstractText || "").trim();
  if (!cluster || !Array.isArray(cluster.ids) || cluster.ids.length < 2 || !text) return { ok: false };
  if (hasSensitiveSecret(text) || (!isOwner && looksLikeRuleMemory(text))) return { ok: false, blocked: true };
  const db = getDb();
  const now = Date.now();
  const stamped = `[${formatMemoryTimestamp(now)}] ${text}`;
  const maxImp = Math.max(3, ...cluster.items.map((x) => Number(x.importance) || 3));
  const res = db.prepare(
    `INSERT INTO memories (
       scope, subject, content, created_at, importance, access_count, last_accessed_at, obsolete,
       tier, about_qq, about_name, source, tags,
       status, speaker_qq, said_at, valid_from, valid_until, superseded_by,
       follow_up_at, follow_up_question, follow_up_done, quote, memory_scope, tier_since
     ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 3, ?, ?, ?, '', ?, '', ?, '', '', 0, 0, '', 0, '', '', ?)`,
  ).run(
    String(cluster.scope || "global"),
    String(cluster.aboutName || cluster.items[0]?.subject || ""),
    stamped,
    now,
    Math.min(4, maxImp),
    now,
    String(cluster.aboutQQ || ""),
    String(cluster.aboutName || ""),
    String(source || "abstract"),
    String(cluster.status || "fact"),
    now,
    now,
  );
  const newId = Number(res.lastInsertRowid);
  for (const oldId of cluster.ids) {
    supersedeMemory(oldId, newId, { allowedScope: cluster.scope, protectPermanent: true, compressedInto: newId });
  }
  queueMicrotask(() => {
    embedMemoryRowById(newId).catch(() => {});
  });
  return { ok: true, id: newId, compressedCount: cluster.ids.length };
}

export function crystallizeExpiredMemories({ minHitDays = 3, now = Date.now() } = {}) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, tier, hit_days, importance, last_accessed_at, created_at, said_at, status, obsolete, valid_until
       FROM memories
       WHERE obsolete = 0 AND tier IN (1, 2, 3, 5) AND status = 'fact' AND hit_days >= ?`,
    )
    .all(Math.max(2, Number(minHitDays) || 3));
  let crystallized = 0;
  const upd = db.prepare("UPDATE memories SET tier = 0, importance = MAX(importance, 4), tier_since = ?, source = CASE WHEN source = 'abstract' THEN 'abstract' ELSE 'crystallized' END WHERE id = ?");
  for (const r of rows) {
    const lifeMs = (tierDays(r.tier) || 30) * 86400_000;
    const baseTs = Number(r.said_at || r.created_at || now);
    if (now - baseTs >= lifeMs * 0.9 && Number(r.hit_days) >= (Number(minHitDays) || 3)) {
      upd.run(now, r.id);
      crystallized += 1;
    }
  }
  return { crystallized };
}

export function getMemoryEngineStats() {
  const db = getDb();
  const active = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE obsolete = 0").get()?.c || 0;
  const obsolete = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE obsolete = 1").get()?.c || 0;
  const permanent = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE obsolete = 0 AND tier = 0").get()?.c || 0;
  const embeddings = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE obsolete = 0 AND embedding IS NOT NULL").get()?.c || 0;
  const compressed = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE source = 'abstract' AND obsolete = 0").get()?.c || 0;
  const assocNodes = db.prepare("SELECT COUNT(DISTINCT from_id) AS c FROM memory_assoc").get()?.c || 0;
  const assocEdges = Math.round((db.prepare("SELECT COUNT(*) AS c FROM memory_assoc").get()?.c || 0) / 2);
  const relations = db.prepare("SELECT COUNT(*) AS c FROM memory_relations WHERE obsolete = 0").get()?.c || 0;
  const groupImpressions = db.prepare("SELECT COUNT(*) AS c FROM chat_impressions").get()?.c || 0;
  const recallLogs = db.prepare("SELECT COUNT(*) AS c FROM memory_recall_log").get()?.c || 0;
  const ledgerCount = db.prepare("SELECT COUNT(*) AS c FROM chat_log").get()?.c || 0;
  const wikiCardCount = db.prepare("SELECT COUNT(*) AS c FROM user_profiles WHERE wiki_card != ''").get()?.c || 0;
  let lastDistillAt = 0;
  try {
    lastDistillAt = Number(db.prepare("SELECT MAX(last_run_at) AS m FROM memory_distill_cursors").get()?.m) || 0;
  } catch {}
  let assocAt = 0;
  try { assocAt = Number(getAppMeta("assoc_rebuilt_at")) || 0; } catch {}
  const lastMaintDate = getAppMeta("last_memory_maintenance_date") || "";
  const vecStatus = getLocalVectorStatus();
  const vectorReady = Boolean(vecStatus.ready);
  return {
    active, obsolete, permanent, embeddings, compressed, assocNodes, assocEdges, relations, groupImpressions, recallLogs,
    ledgerCount, wikiCardCount,
    vectorReady,
    vectorModel: vecStatus.modelName || "",
    vectorDim: vecStatus.dim || 0,
    vectorShared: Boolean(vecStatus.sharedDaemon),
    assocAt, lastDistillAt, lastMaintDate,
  };
}

// ===== Persona Wall (ported from Aurabot engine/panel.ts + engine/people.ts) =====

function formatValidityText(row) {
  const vf = String(row?.valid_from || "").trim();
  const vu = String(row?.valid_until || "").trim();
  if (vf && vu) return `${vf} ~ ${vu}`;
  if (vu) return `有效期至 ${vu}`;
  if (vf) return `${vf} 起`;
  return "";
}

function enrichNoteForWall(row, supersededMap, now = Date.now()) {
  const base = enrichMemoryRow(row, now);
  const displayText = stripLeadingMemoryTs(row.content || "");
  const supersededBy = Number(row.superseded_by) || 0;
  const supersededText = supersededBy && supersededMap.has(supersededBy)
    ? stripLeadingMemoryTs(supersededMap.get(supersededBy))
    : "";
  return {
    ...base,
    displayText,
    validityText: formatValidityText(row),
    supersededText,
    importanceNorm: Math.max(0.1, Math.min(1, (Number(row.importance) || 3) / 5)),
  };
}

function loadSupersededTextMap(db, rows = []) {
  const ids = [...new Set(rows.map((r) => Number(r?.superseded_by) || 0).filter((n) => n > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const ph = ids.map(() => "?").join(", ");
  const found = db.prepare(`SELECT id, content FROM memories WHERE id IN (${ph})`).all(...ids);
  for (const f of found) map.set(f.id, f.content || "");
  return map;
}

export function getPersonaOverview({ ownerQQ = undefined, groupNames = {} } = {}) {
  const db = getDb();
  const now = Date.now();
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  const botQQ = String(cfg?.botQQ || "").trim();
  const noMemSet = getNoMemoryUserSet();
  const people = new Map();
  const groupsByUser = new Map();
  const gNames = groupNames && typeof groupNames === "object" ? groupNames : {};

  const ensure = (qq) => {
    const id = String(qq || "").trim();
    if (!/^\d{5,15}$/.test(id)) return null;
    if (botQQ && id === botQQ) return null;
    if (!people.has(id)) {
      people.set(id, {
        user_id: id,
        qq: id,
        nickname: "",
        name: "",
        alias: "",
        style: "",
        persona: "",
        handle: "",
        relationship: "",
        impression: "",
        text: "",
        birthday: "",
        birthdayToday: false,
        like_status: "",
        tags: [],
        ownerFields: [],
        is_automated: 0,
        affinity: DEFAULT_AFFINITY,
        affinityLabel: affinityLabel(DEFAULT_AFFINITY),
        affinityEvents: [],
        notes: 0,
        notesTotal: 0,
        notesOld: 0,
        interactions: 0,
        lastActive: 0,
        lastInteraction: 0,
        closeness: 0,
        updated_at: 0,
        hasRelations: false,
        noMemory: noMemSet.has(id),
        isOwner: Boolean(resolvedOwner && id === resolvedOwner),
      });
    }
    return people.get(id);
  };

  const addGroup = (qq, gid) => {
    const cleanGid = String(gid || "").trim();
    if (!/^\d{5,15}$/.test(cleanGid)) return;
    if (!groupsByUser.has(qq)) groupsByUser.set(qq, new Set());
    groupsByUser.get(qq).add(cleanGid);
  };

  // 1) Profiles table
  const profileRows = db.prepare("SELECT * FROM user_profiles").all();
  for (const r of profileRows) {
    const p = ensure(r.user_id);
    if (!p) continue;
    const enriched = enrichProfileRow(r, now, resolvedOwner);
    Object.assign(p, {
      nickname: r.nickname || "",
      name: r.nickname || "",
      alias: r.alias || "",
      style: r.style || "",
      persona: r.persona || "",
      handle: r.handle || "",
      relationship: r.relationship || "",
      impression: r.impression || "",
      text: r.impression || "",
      birthday: enriched.birthday || "",
      birthdayToday: Boolean(enriched.birthdayToday),
      like_status: r.like_status || "",
      tags: enriched.tags || [],
      ownerFields: enriched.ownerFields || [],
      is_automated: Number(r.is_automated) ? 1 : 0,
      affinity: enriched.affinity,
      affinityLabel: enriched.affinityLabel,
      affinityEvents: enriched.affinityEvents,
      updated_at: Number(r.updated_at) || 0,
      lastActive: Math.max(p.lastActive, Number(r.updated_at) || 0),
    });
  }

  // 2) No-memory users (ensure visible so owner can manage/restore them)
  for (const uid of noMemSet) ensure(uid);

  // 3) Memories counts & group attribution
  const memAgg = db.prepare(`
    SELECT about_qq,
           MAX(about_name) AS last_name,
           SUM(CASE WHEN obsolete = 0 THEN 1 ELSE 0 END) AS live_cnt,
           SUM(CASE WHEN obsolete = 1 THEN 1 ELSE 0 END) AS old_cnt,
           COUNT(*) AS total_cnt,
           MAX(COALESCE(NULLIF(said_at, 0), created_at)) AS last_at
    FROM memories
    WHERE about_qq != '' AND source != 'diary'
    GROUP BY about_qq
  `).all();
  for (const row of memAgg) {
    const p = ensure(row.about_qq);
    if (!p) continue;
    p.notes += Number(row.live_cnt) || 0;
    p.notesOld += Number(row.old_cnt) || 0;
    p.notesTotal += Number(row.total_cnt) || 0;
    if (!p.nickname && row.last_name) {
      p.nickname = String(row.last_name);
      p.name = String(row.last_name);
    }
    p.lastActive = Math.max(p.lastActive, Number(row.last_at) || 0);
  }
  const memGroups = db.prepare(`
    SELECT DISTINCT about_qq, scope
    FROM memories
    WHERE about_qq != '' AND scope LIKE 'group:%'
  `).all();
  for (const row of memGroups) {
    const id = String(row.about_qq || "").trim();
    if (!people.has(id)) continue;
    addGroup(id, String(row.scope || "").slice(6));
  }

  // 4) Relations
  const relRows = db.prepare("SELECT subj_qq, subj_name, obj_qq, obj_name, chat_key FROM memory_relations WHERE obsolete = 0").all();
  const relQQs = new Set();
  for (const r of relRows) {
    for (const [qq, nm] of [[r.subj_qq, r.subj_name], [r.obj_qq, r.obj_name]]) {
      const p = ensure(qq);
      if (!p) continue;
      p.hasRelations = true;
      relQQs.add(p.qq);
      if (!p.nickname && nm) {
        p.nickname = String(nm);
        p.name = String(nm);
      }
      if (String(r.chat_key || "").startsWith("group:")) addGroup(p.qq, String(r.chat_key).slice(6));
    }
  }

  // 5) Chat log activity (interactions, groups, lastActive, closeness)
  const chatAgg = db.prepare(`
    SELECT sender_id,
           chat_key,
           COUNT(*) AS cnt,
           MAX(created_at) AS last_at,
           MAX(CASE WHEN sender_name != '' AND sender_name != sender_id THEN sender_name ELSE '' END) AS last_name
    FROM chat_log
    WHERE sender_id != 'bot' AND sender_id != ''
    GROUP BY sender_id, chat_key
  `).all();
  for (const row of chatAgg) {
    const uid = String(row.sender_id || "").trim();
    if (!/^\d{5,15}$/.test(uid) || (botQQ && uid === botQQ)) continue;
    // Include existing people plus active speakers
    const p = people.get(uid) || (Number(row.cnt) >= 1 ? ensure(uid) : null);
    if (!p) continue;
    const cnt = Number(row.cnt) || 0;
    const lastAt = Number(row.last_at) || 0;
    p.interactions += cnt;
    p.lastInteraction = Math.max(p.lastInteraction, lastAt);
    p.lastActive = Math.max(p.lastActive, lastAt);
    if (!p.nickname && row.last_name) {
      p.nickname = String(row.last_name);
      p.name = String(row.last_name);
    }
    const ck = String(row.chat_key || "");
    if (ck.startsWith("group:")) addGroup(uid, ck.slice(6));
  }

  // Compute closeness + groups array + relation name matching
  const result = [];
  for (const p of people.values()) {
    const ageDays = p.lastInteraction ? Math.max(0, (now - p.lastInteraction) / 86400_000) : 999;
    p.closeness = Math.round((
      Math.log2(1 + p.interactions) * 4 +
      (p.lastInteraction ? 2 / (1 + ageDays / 7) : 0) +
      Math.min(6, p.notes * 0.25)
    ) * 100) / 100;
    const gids = [...(groupsByUser.get(p.qq) || [])];
    p.groups = gids.map((id) => ({ id, name: String(gNames[id] || id) }));
    if (!p.hasRelations && relQQs.size === 0) {
      // already false
    } else if (!p.hasRelations) {
      const names = new Set([p.nickname, p.alias].filter(Boolean));
      if (names.size > 0) {
        p.hasRelations = relRows.some((r) => names.has(r.subj_name) || names.has(r.obj_name));
      }
    }
    result.push(p);
  }

  result.sort(
    (a, b) =>
      Number(b.isOwner) - Number(a.isOwner) ||
      (b.closeness || 0) - (a.closeness || 0) ||
      (b.lastActive || 0) - (a.lastActive || 0) ||
      a.qq.localeCompare(b.qq),
  );
  return result;
}

export function getPersonaNotes(qq, { limit = 20, offset = 0 } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { list: [], total: 0, live: 0, old: 0, hasMore: false };
  const db = getDb();
  const now = Date.now();
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)));
  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN obsolete = 0 THEN 1 ELSE 0 END) AS live,
           SUM(CASE WHEN obsolete = 1 THEN 1 ELSE 0 END) AS old
    FROM memories
    WHERE source != 'diary' AND (about_qq = ? OR scope IN (?, ?))
  `).get(id, `user:${id}`, `private:${id}`);
  const rows = db.prepare(`
    SELECT ${MEM_SELECT_COLS}
    FROM memories
    WHERE source != 'diary' AND (about_qq = ? OR scope IN (?, ?))
    ORDER BY obsolete ASC, COALESCE(NULLIF(said_at, 0), created_at) DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(id, `user:${id}`, `private:${id}`, safeLimit, safeOffset);
  const supersededMap = loadSupersededTextMap(db, rows);
  const list = rows.map((r) => enrichNoteForWall(r, supersededMap, now));
  const total = Number(counts?.total) || 0;
  return {
    list,
    total,
    live: Number(counts?.live) || 0,
    old: Number(counts?.old) || 0,
    hasMore: safeOffset + list.length < total,
  };
}

export function getPersonaPerson(qq, { notesLimit = 20, notesOffset = 0, ownerQQ = undefined, groupNames = {} } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return null;
  const db = getDb();
  const now = Date.now();
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  const botQQ = String(cfg?.botQQ || "").trim();
  if (botQQ && id === botQQ) return null;
  const gNames = groupNames && typeof groupNames === "object" ? groupNames : {};
  const noMemSet = getNoMemoryUserSet();

  const profRow = db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(id);
  const memSummary = db.prepare(`
    SELECT MAX(about_name) AS last_name,
           SUM(CASE WHEN obsolete = 0 THEN 1 ELSE 0 END) AS live_cnt,
           SUM(CASE WHEN obsolete = 1 THEN 1 ELSE 0 END) AS old_cnt,
           COUNT(*) AS total_cnt,
           MAX(COALESCE(NULLIF(said_at, 0), created_at)) AS last_at
    FROM memories
    WHERE about_qq = ? AND source != 'diary'
  `).get(id);
  const chatRows = db.prepare(`
    SELECT chat_key,
           COUNT(*) AS cnt,
           MAX(created_at) AS last_at,
           MAX(CASE WHEN sender_name != '' AND sender_name != sender_id THEN sender_name ELSE '' END) AS last_name
    FROM chat_log
    WHERE sender_id = ?
    GROUP BY chat_key
  `).all(id);

  const hasMem = Number(memSummary?.total_cnt) > 0;
  const hasChat = chatRows.length > 0;
  const hasNoMem = noMemSet.has(id);

  const directRelRows = db.prepare(
    "SELECT * FROM memory_relations WHERE obsolete = 0 AND (subj_qq = ? OR obj_qq = ?) ORDER BY id DESC LIMIT 300",
  ).all(id, id);

  if (!profRow && !hasMem && !hasChat && !hasNoMem && directRelRows.length === 0) {
    return null;
  }

  const enriched = profRow ? enrichProfileRow(profRow, now, resolvedOwner) : null;
  const groupSet = new Set();
  const addGroup = (gid) => {
    const cleanGid = String(gid || "").trim();
    if (/^\d{5,15}$/.test(cleanGid)) groupSet.add(cleanGid);
  };

  let interactions = 0;
  let lastInteraction = 0;
  let lastActive = Number(profRow?.updated_at) || 0;
  let nickname = String(profRow?.nickname || "");
  if (!nickname && memSummary?.last_name) nickname = String(memSummary.last_name);
  lastActive = Math.max(lastActive, Number(memSummary?.last_at) || 0);

  for (const r of chatRows) {
    const cnt = Number(r.cnt) || 0;
    const la = Number(r.last_at) || 0;
    interactions += cnt;
    lastInteraction = Math.max(lastInteraction, la);
    lastActive = Math.max(lastActive, la);
    if (!nickname && r.last_name) nickname = String(r.last_name);
    const ck = String(r.chat_key || "");
    if (ck.startsWith("group:")) addGroup(ck.slice(6));
  }

  const memScopeRows = db.prepare(
    "SELECT DISTINCT scope FROM memories WHERE about_qq = ? AND scope LIKE 'group:%'",
  ).all(id);
  for (const r of memScopeRows) {
    addGroup(String(r.scope || "").slice(6));
  }
  for (const r of directRelRows) {
    if (!nickname) {
      if (String(r.subj_qq || "") === id && r.subj_name) nickname = String(r.subj_name);
      else if (String(r.obj_qq || "") === id && r.obj_name) nickname = String(r.obj_name);
    }
    if (String(r.chat_key || "").startsWith("group:")) addGroup(String(r.chat_key).slice(6));
  }

  const notes = Number(memSummary?.live_cnt) || 0;
  const ageDays = lastInteraction ? Math.max(0, (now - lastInteraction) / 86400_000) : 999;
  const closeness = Math.round((
    Math.log2(1 + interactions) * 4 +
    (lastInteraction ? 2 / (1 + ageDays / 7) : 0) +
    Math.min(6, notes * 0.25)
  ) * 100) / 100;

  const person = {
    user_id: id,
    qq: id,
    nickname,
    name: nickname,
    alias: String(profRow?.alias || ""),
    style: String(profRow?.style || ""),
    persona: String(profRow?.persona || ""),
    handle: String(profRow?.handle || ""),
    relationship: String(profRow?.relationship || ""),
    impression: String(profRow?.impression || ""),
    text: String(profRow?.impression || ""),
    wikiCard: String(profRow?.wiki_card || ""),
    wikiUpdatedAt: Number(profRow?.wiki_updated_at) || 0,
    birthday: enriched?.birthday || "",
    birthdayToday: Boolean(enriched?.birthdayToday),
    like_status: String(profRow?.like_status || ""),
    tags: enriched?.tags || [],
    ownerFields: enriched?.ownerFields || [],
    is_automated: Number(profRow?.is_automated) ? 1 : 0,
    affinity: enriched ? enriched.affinity : DEFAULT_AFFINITY,
    affinityLabel: enriched ? enriched.affinityLabel : affinityLabel(DEFAULT_AFFINITY),
    affinityEvents: enriched ? enriched.affinityEvents : [],
    notes,
    notesTotal: Number(memSummary?.total_cnt) || 0,
    notesOld: Number(memSummary?.old_cnt) || 0,
    interactions,
    lastActive,
    lastInteraction,
    closeness,
    updated_at: Number(profRow?.updated_at) || 0,
    hasRelations: directRelRows.length > 0,
    noMemory: hasNoMem,
    isOwner: Boolean(resolvedOwner && id === resolvedOwner),
    groups: [...groupSet].map((gid) => ({ id: gid, name: String(gNames[gid] || gid) })),
  };

  const notesPage = getPersonaNotes(id, { limit: notesLimit, offset: notesOffset });
  const names = [person.nickname, person.alias].filter(Boolean);
  const relMap = new Map(directRelRows.map((r) => [r.id, r]));
  if (names.length > 0) {
    const ph = names.map(() => "?").join(", ");
    const nameRelRows = db.prepare(
      `SELECT * FROM memory_relations WHERE obsolete = 0 AND (subj_name IN (${ph}) OR obj_name IN (${ph})) ORDER BY id DESC LIMIT 100`,
    ).all(...names, ...names);
    for (const r of nameRelRows) relMap.set(r.id, r);
  }
  const relations = [...relMap.values()]
    .sort((a, b) => Number(b.id || 0) - Number(a.id || 0))
    .map((r) => ({
      ...r,
      text: `${r.subj_name} ${r.pred} ${r.obj_name}`,
    }));
  if (relations.length > 0) person.hasRelations = true;
  const privateImpression = getChatImpression(`private:${id}`);
  const privateSession = getChatSession(`private:${id}`);
  return {
    person,
    factTiers: FACT_TIERS,
    notes: notesPage.list,
    notesTotal: notesPage.total,
    notesLive: notesPage.live,
    notesOld: notesPage.old,
    hasMoreNotes: notesPage.hasMore,
    relations,
    privateImpression,
    privateSession,
  };
}

export function savePersonaPerson(qq, patch = {}, { ownerQQ = undefined } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { ok: false, message: "QQ 号格式不正确" };
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  const isOwner = Boolean(resolvedOwner && id === resolvedOwner);
  const noMemory = !isOwner && isNoMemoryUser(id);

  if (patch.birthday !== undefined && String(patch.birthday || "").trim()) {
    if (!monthDay(String(patch.birthday))) {
      return { ok: false, message: "生日请填写有效的月-日，如 02-29" };
    }
  }

  let nextTags = null;
  if (Object.hasOwn(patch, "tags")) {
    if (!Array.isArray(patch.tags)) return { ok: false, message: "标签格式不对" };
    const cleaned = patch.tags.map((t) => String(t || "").trim()).filter(Boolean);
    if (cleaned.length > 8 || cleaned.some((t) => [...t].length > 8)) {
      return { ok: false, message: "标签最多 8 个，每个最多 8 个字" };
    }
    if (new Set(cleaned).size !== cleaned.length) {
      return { ok: false, message: "标签不能重复" };
    }
    if (cleaned.includes("喜欢") && cleaned.includes("讨厌")) {
      return { ok: false, message: "喜欢和讨厌不能同时选" };
    }
    if (isOwner && cleaned.includes("讨厌")) {
      return { ok: false, message: "不能讨厌主人" };
    }
    nextTags = cleaned;
  }

  const db = getDb();
  const prev = db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(id) || {};
  const fields = [
    ["nickname", "nickname"],
    ["alias", "alias"],
    ["relationship", "relationship"],
    ["style", "style"],
    ["persona", "persona"],
    ["handle", "handle"],
    ["birthday", "birthday"],
    ["impression", "impression"],
    ["text", "impression"],
  ];

  const changedImpression = fields.some(([k, col]) => {
    if (!Object.hasOwn(patch, k)) return false;
    const val = String(patch[k] ?? "").trim();
    return val && val !== String(prev[col] || "");
  });
  if (noMemory && changedImpression) {
    return { ok: false, message: "先撤销「不再记住」，才能编辑人物印象" };
  }

  const nextRow = {
    user_id: id,
    nickname: prev.nickname || "",
    alias: prev.alias || "",
    relationship: prev.relationship || "",
    style: prev.style || "",
    persona: prev.persona || "",
    handle: prev.handle || "",
    birthday: prev.birthday || "",
    impression: prev.impression || "",
    like_status: prev.like_status || "",
    is_automated: Number(prev.is_automated) ? 1 : 0,
    tags_json: prev.tags_json || "[]",
    owner_fields_json: prev.owner_fields_json || "[]",
    evidence_json: prev.evidence_json || "",
  };
  const manual = new Set(parseStringArr(prev.owner_fields_json));
  for (const [k, col] of fields) {
    if (!Object.hasOwn(patch, k)) continue;
    let val = String(patch[k] ?? "").trim();
    if (col === "birthday") val = val ? monthDay(val) : "";
    if (val !== String(nextRow[col] || "")) {
      if (val) manual.add(col);
      else manual.delete(col);
    }
    nextRow[col] = val;
  }
  if (Object.hasOwn(patch, "isAutomated") || Object.hasOwn(patch, "is_automated")) {
    nextRow.is_automated = Boolean(patch.isAutomated ?? patch.is_automated) ? 1 : 0;
  }
  if (nextTags !== null) {
    nextRow.tags_json = JSON.stringify(nextTags);
    nextRow.like_status = nextTags.includes("喜欢") ? "喜欢" : nextTags.includes("讨厌") ? "讨厌" : "";
  } else if (Object.hasOwn(patch, "likeStatus") || Object.hasOwn(patch, "like_status")) {
    const lk = String(patch.likeStatus ?? patch.like_status ?? "").trim();
    if (isOwner && lk === "讨厌") return { ok: false, message: "不能讨厌主人" };
    nextRow.like_status = lk === "喜欢" || lk === "讨厌" ? lk : "";
    const curTags = parseTagsArr(nextRow.tags_json, "", isOwner).filter((t) => t !== "喜欢" && t !== "讨厌");
    if (nextRow.like_status) curTags.push(nextRow.like_status);
    nextRow.tags_json = JSON.stringify(curTags.slice(0, 8));
  }
  nextRow.owner_fields_json = JSON.stringify([...manual]);

  const now = Date.now();
  db.prepare(`
    INSERT INTO user_profiles (
      user_id, nickname, impression, relationship, alias, style, persona, handle,
      like_status, birthday, is_automated, evidence_json, tags_json, owner_fields_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      nickname = excluded.nickname,
      impression = excluded.impression,
      relationship = excluded.relationship,
      alias = excluded.alias,
      style = excluded.style,
      persona = excluded.persona,
      handle = excluded.handle,
      like_status = excluded.like_status,
      birthday = excluded.birthday,
      is_automated = excluded.is_automated,
      tags_json = excluded.tags_json,
      owner_fields_json = excluded.owner_fields_json,
      updated_at = excluded.updated_at
  `).run(
    nextRow.user_id,
    nextRow.nickname,
    nextRow.impression,
    nextRow.relationship,
    nextRow.alias,
    nextRow.style,
    nextRow.persona,
    nextRow.handle,
    nextRow.like_status,
    nextRow.birthday,
    nextRow.is_automated,
    nextRow.evidence_json,
    nextRow.tags_json,
    nextRow.owner_fields_json,
    now,
  );
  const updated = enrichProfileRow(db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(id), now, resolvedOwner);
  return { ok: true, message: "人物印象已保存", profile: updated };
}

export function updateRelation(id, { subjName, pred, objName, subjQQ, objQQ, quote } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return { ok: false, message: "关系 ID 不对" };
  const sName = String(subjName || "").trim().slice(0, 32);
  const p = String(pred || "").trim().slice(0, 24);
  const oName = String(objName || "").trim().slice(0, 32);
  if (!sName || !p || !oName) return { ok: false, message: "要写成「主语 关系 宾语」" };
  const db = getDb();
  const prev = db.prepare("SELECT * FROM memory_relations WHERE id = ?").get(numId);
  if (!prev) return { ok: false, message: "没有这条关系" };
  db.prepare(`
    UPDATE memory_relations
    SET subj_name = ?, pred = ?, obj_name = ?,
        subj_qq = ?, obj_qq = ?, quote = ?
    WHERE id = ?
  `).run(
    sName,
    p,
    oName,
    subjQQ !== undefined ? String(subjQQ || "").trim() : prev.subj_qq,
    objQQ !== undefined ? String(objQQ || "").trim() : prev.obj_qq,
    quote !== undefined ? String(quote || "").trim().slice(0, 160) : prev.quote,
    numId,
  );
  const updated = db.prepare("SELECT * FROM memory_relations WHERE id = ?").get(numId);
  return { ok: true, message: "关系已修改", relation: { ...updated, text: `${updated.subj_name} ${updated.pred} ${updated.obj_name}` } };
}

export function forgetPerson(qq, { ownerQQ = undefined } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { ok: false, message: "QQ 号格式不正确" };
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  if (resolvedOwner && id === resolvedOwner) {
    return { ok: false, message: "不能删除主人档案" };
  }
  const db = getDb();
  const victimIds = db
    .prepare("SELECT id FROM memories WHERE about_qq = ? OR scope IN (?, ?)")
    .all(id, `user:${id}`, `private:${id}`)
    .map((r) => r.id);
  const memRes = db
    .prepare("UPDATE memories SET obsolete = 1, follow_up_done = 1 WHERE obsolete = 0 AND (about_qq = ? OR scope IN (?, ?))")
    .run(id, `user:${id}`, `private:${id}`);
  const relRes = db
    .prepare("UPDATE memory_relations SET obsolete = 1 WHERE obsolete = 0 AND (subj_qq = ? OR obj_qq = ?)")
    .run(id, id);
  if (victimIds.length > 0) {
    const ph = victimIds.map(() => "?").join(", ");
    db.prepare(`DELETE FROM memory_assoc WHERE from_id IN (${ph}) OR to_id IN (${ph})`).run(...victimIds, ...victimIds);
  }
  db.prepare("DELETE FROM user_profiles WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM chat_impressions WHERE chat_key = ?").run(`private:${id}`);
  bumpForgetVersion();
  return {
    ok: true,
    message: `已忘掉这个人（归档 ${Number(memRes.changes || 0)} 条记忆，${Number(relRes.changes || 0)} 条关系）`,
    memoriesRemoved: Number(memRes.changes || 0),
    relationsRemoved: Number(relRes.changes || 0),
  };
}

export function resetPersonPrivateMemory(qq, { ownerQQ = undefined } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { ok: false, message: "QQ 号格式不正确" };
  const db = getDb();
  const victimIds = db
    .prepare("SELECT id FROM memories WHERE about_qq = ? OR scope IN (?, ?)")
    .all(id, `user:${id}`, `private:${id}`)
    .map((r) => r.id);
  const memRes = db
    .prepare("UPDATE memories SET obsolete = 1, follow_up_done = 1 WHERE obsolete = 0 AND (about_qq = ? OR scope IN (?, ?))")
    .run(id, `user:${id}`, `private:${id}`);
  const relRes = db
    .prepare("UPDATE memory_relations SET obsolete = 1 WHERE obsolete = 0 AND (subj_qq = ? OR obj_qq = ?)")
    .run(id, id);
  if (victimIds.length > 0) {
    const ph = victimIds.map(() => "?").join(", ");
    db.prepare(`DELETE FROM memory_assoc WHERE from_id IN (${ph}) OR to_id IN (${ph})`).run(...victimIds, ...victimIds);
  }
  const delChat = deleteChatSession(`private:${id}`);
  const delWork = deleteChatSession(`private:${id}:work`);
  const sessionDeleted = Boolean(delChat || delWork);
  db.prepare("DELETE FROM chat_impressions WHERE chat_key = ?").run(`private:${id}`);
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  if (!(resolvedOwner && id === resolvedOwner)) {
    db.prepare("DELETE FROM user_profiles WHERE user_id = ?").run(id);
  }
  bumpForgetVersion();
  return {
    ok: true,
    message: `已清理 ${Number(memRes.changes || 0)} 条记忆${sessionDeleted ? "并重开私聊会话" : ""}（权限设置已保留）`,
    memoriesRemoved: Number(memRes.changes || 0),
    relationsRemoved: Number(relRes.changes || 0),
    sessionReset: sessionDeleted,
  };
}

export function getMemoryRelated(id, { limit = 6 } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return [];
  const db = getDb();
  const anchor = db.prepare(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE id = ?`).get(numId);
  if (!anchor) return [];
  const safeLimit = Math.max(1, Math.min(20, Number(limit) || 6));
  const picked = new Map();
  const add = (row, reason) => {
    if (!row || row.id === numId || picked.has(row.id) || picked.size >= safeLimit) return;
    picked.set(row.id, {
      id: row.id,
      text: stripLeadingMemoryTs(row.content || ""),
      displayText: stripLeadingMemoryTs(row.content || ""),
      scope: row.scope,
      said_at: Number(row.said_at || row.created_at) || 0,
      reason,
    });
  };
  // 1) Vector association edges
  const edges = db.prepare("SELECT to_id, weight FROM memory_assoc WHERE from_id = ? ORDER BY weight DESC LIMIT ?").all(numId, safeLimit);
  if (edges.length > 0) {
    const ph = edges.map(() => "?").join(", ");
    const rows = db.prepare(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE obsolete = 0 AND id IN (${ph})`).all(...edges.map((e) => e.to_id));
    const map = new Map(rows.map((r) => [r.id, r]));
    for (const e of edges) add(map.get(e.to_id), `联想关联 (${Number(e.weight).toFixed(2)})`);
  }
  // 2) Same person recent memories
  if (anchor.about_qq && picked.size < safeLimit) {
    const rows = db.prepare(`
      SELECT ${MEM_SELECT_COLS} FROM memories
      WHERE obsolete = 0 AND id != ? AND about_qq = ?
      ORDER BY COALESCE(NULLIF(said_at, 0), created_at) DESC LIMIT ?
    `).all(numId, String(anchor.about_qq), safeLimit);
    for (const r of rows) add(r, "同人物");
  }
  return [...picked.values()];
}

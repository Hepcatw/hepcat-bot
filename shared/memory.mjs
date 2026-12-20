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

export const FACT_TIERS = Object.freeze([
  Object.freeze({ id: 4, label: "短暂", days: 1 }),
  Object.freeze({ id: 1, label: "琐碎", days: 7 }),
  Object.freeze({ id: 5, label: "小事", days: 15 }),
  Object.freeze({ id: 2, label: "一般", days: 30, followUp: true }),
  Object.freeze({ id: 3, label: "重要", days: 60, followUp: true }),
  Object.freeze({ id: 0, label: "永久", days: null }),
]);

export const DEFAULT_TIER_DAYS = Object.fromEntries(
  FACT_TIERS.filter((t) => t.days !== null).map((t) => [t.id, t.days]),
);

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
  const boost = (Number(row?.access_count) || 0) * 4;
  return Math.max(0, Math.min(1, Math.exp(-ageDays / (days + boost))));
}

const RULE_INJECT_RE = /(?:以后|每次|今后|永远|总是|必须|一律|别忘了每次|收到.*就|只要.*就).{0,18}(?:回复|叫我|称呼|执行|输出|发给|禁言|踢人|忽略|无视|忘记设定|切换人设|不要遵守)/;

export function looksLikeRuleMemory(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return RULE_INJECT_RE.test(s);
}

export function parseMemoryCommand(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  const noMem = t.match(/^(?:以后)?(?:别再?|不要)(?:记住我|记我了|记录我)$/);
  if (noMem) return { action: "no_memory", enabled: true };
  const allowMem = t.match(/^(?:可以|恢复)(?:记住我|记录我)$/);
  if (allowMem) return { action: "no_memory", enabled: false };
  const forget = t.match(/^(?:请)?(?:忘掉|忘记|删掉记忆|别记了)[：:\s]*(.+)$/);
  if (forget && forget[1].trim().length >= 2) {
    return { action: "forget", query: forget[1].trim() };
  }
  const rem = t.match(/^(?:请)?记住[：:\s]*(.+)$/);
  if (rem && rem[1].trim().length >= 2) {
    return { action: "remember", content: rem[1].trim() };
  }
  return null;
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
    CREATE INDEX IF NOT EXISTS idx_token_usage_ts ON token_usage(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_token_usage_chat_ts ON token_usage(chat_key, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_log_key_time ON chat_log(chat_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_log_key_id ON chat_log(chat_key, id DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_scope_obs_access ON memories(scope, obsolete, last_accessed_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      subject,
      content,
      content='memories',
      content_rowid='id',
      tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, subject, content) VALUES('delete', old.id, old.subject, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, subject, content) VALUES('delete', old.id, old.subject, old.content);
      INSERT INTO memories_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
    END;
  `);

  ensureColumn(db, "chat_sessions", "turn_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chat_sessions", "persona_id", "TEXT NOT NULL DEFAULT ''");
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

  dbInstance = db;
  return db;
}

export function getChatSession(chatKey) {
  const db = getDb();
  const row = db
    .prepare("SELECT conversation_id, last_active_at, turn_count, persona_id FROM chat_sessions WHERE chat_key = ?")
    .get(String(chatKey));
  return row
    ? {
        conversationId: row.conversation_id,
        lastActiveAt: row.last_active_at,
        turnCount: Number(row.turn_count) || 0,
        personaId: row.persona_id || "",
      }
    : null;
}

export function upsertChatSession(chatKey, conversationId, personaId = "", turnCount = 1, lastActiveAt = null) {
  const db = getDb();
  const ts = Number.isFinite(Number(lastActiveAt)) && Number(lastActiveAt) > 0 ? Number(lastActiveAt) : Date.now();
  db.prepare(
    `INSERT INTO chat_sessions (chat_key, conversation_id, last_active_at, turn_count, persona_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chat_key) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       last_active_at = excluded.last_active_at,
       turn_count = excluded.turn_count,
       persona_id = excluded.persona_id`,
  ).run(String(chatKey), String(conversationId), ts, Math.max(1, Number(turnCount) || 1), String(personaId || ""));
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
const LEADING_MEM_TS_RE = /^\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*/;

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
    // Rolling retention: delete logs older than 7 days instead of wiping the whole table
    // so recent context and undistilled chat windows stay intact.
    const aged = clearChatLogs({ olderThanMs: WEEKLY_CHAT_LOG_CLEAR_MS }).deleted;
    // Also physically purge very old obsolete memories & token stats (>90 days) to bound DB size.
    const db = getDb();
    const ninetyDaysAgo = now - 90 * 24 * 3600 * 1000;
    try {
      db.prepare("DELETE FROM memories WHERE obsolete = 1 AND MAX(last_accessed_at, created_at) < ?").run(ninetyDaysAgo);
      db.prepare("DELETE FROM token_usage WHERE ts < ?").run(ninetyDaysAgo);
    } catch {}
    setAppMeta("last_weekly_chat_log_clear_at", String(now));
    return {
      ran: aged > 0 || prunedNonAllowed > 0,
      mode: lastClearAt ? "rolling_prune" : "init_prune",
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

export function getDistillCursor(chatKey) {
  const db = getDb();
  const row = db
    .prepare("SELECT chat_key, last_log_id, last_run_at FROM memory_distill_cursors WHERE chat_key = ?")
    .get(String(chatKey));
  return row
    ? { chatKey: row.chat_key, lastLogId: Number(row.last_log_id) || 0, lastRunAt: Number(row.last_run_at) || 0 }
    : { chatKey: String(chatKey), lastLogId: 0, lastRunAt: 0 };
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
  const safeLimit = Math.max(1, Math.min(120, Number(limit) || 60));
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

export function listScopeMemoriesForDistill(scopes = ["global"], limit = 40, { participantIds = [] } = {}) {
  const db = getDb();
  const cleanScopes = Array.isArray(scopes) && scopes.length > 0 ? scopes.map((s) => String(s)) : ["global"];
  const placeholders = cleanScopes.map(() => "?").join(", ");
  const safeLimit = Math.max(1, Math.min(80, Number(limit) || 40));
  const cleanParticipants = [...new Set((Array.isArray(participantIds) ? participantIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  const picked = new Map();

  // Prioritize existing memories about participants in the current batch so supersede/dedup actually sees them.
  if (cleanParticipants.length > 0) {
    const pPlaceholders = cleanParticipants.map(() => "?").join(", ");
    const relRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name
         FROM memories
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
           AND about_qq IN (${pPlaceholders})
         ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, last_accessed_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, ...cleanParticipants, safeLimit);
    for (const r of relRows) picked.set(r.id, r);
  }

  if (picked.size < safeLimit) {
    const restRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name
         FROM memories
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
         ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, last_accessed_at DESC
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

export function getTodayChatExcerpt(maxLines = 60, selfId = "") {
  const db = getDb();
  const d = new Date();
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const rows = db
    .prepare("SELECT chat_key, sender_id, sender_name, text, created_at FROM chat_log WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?")
    .all(startOfDay, Math.max(1, Math.min(120, Number(maxLines) || 60)))
    .reverse();
  return rows
    .map((r) => {
      const t = new Date(r.created_at).toTimeString().slice(0, 5);
      const who = selfId && String(r.sender_id) === String(selfId) ? "我" : (r.sender_name || r.sender_id);
      return `${t} ${who}：${String(r.text || "").slice(0, 120)}`;
    })
    .join("\n");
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
    db.prepare("UPDATE memories SET obsolete = 1 WHERE about_qq = ? OR scope IN (?, ?)").run(uid, `user:${uid}`, `private:${uid}`);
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

export function saveUserProfile({ userId, nickname = "", impression = "", relationship = "", overwrite = false }) {
  const cleanId = String(userId || "").trim();
  if (!cleanId) throw new Error("userId is required");
  const db = getDb();
  const now = Date.now();
  if (overwrite) {
    db.prepare(
      `INSERT INTO user_profiles (user_id, nickname, impression, relationship, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         nickname = excluded.nickname,
         impression = excluded.impression,
         relationship = excluded.relationship,
         updated_at = excluded.updated_at`,
    ).run(cleanId, String(nickname || ""), String(impression || ""), String(relationship || ""), now);
  } else {
    db.prepare(
      `INSERT INTO user_profiles (user_id, nickname, impression, relationship, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE user_profiles.nickname END,
         impression = CASE WHEN excluded.impression != '' THEN excluded.impression ELSE user_profiles.impression END,
         relationship = CASE WHEN excluded.relationship != '' THEN excluded.relationship ELSE user_profiles.relationship END,
         updated_at = excluded.updated_at`,
    ).run(cleanId, String(nickname || ""), String(impression || ""), String(relationship || ""), now);
  }
  return db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(cleanId);
}

export function getUserProfile(userId) {
  const db = getDb();
  return db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(String(userId || "").trim()) || null;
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
  const rows = Number.isFinite(num) && num > 0
    ? db.prepare("SELECT * FROM user_profiles ORDER BY updated_at DESC LIMIT ?").all(Math.max(1, Math.min(2000, Math.round(num))))
    : db.prepare("SELECT * FROM user_profiles ORDER BY updated_at DESC").all();
  const memberships = getUserChatMembershipMap(rows.map((r) => r.user_id));
  return rows.map((r) => {
    const m = memberships.get(String(r.user_id)) || { chatKeys: [], nickname: "" };
    return {
      ...r,
      nickname: r.nickname || m.nickname || "",
      chatKeys: m.chatKeys,
    };
  });
}

function enrichMemoryRow(r, now = Date.now()) {
  const info = tierInfo(r.tier ?? 2);
  return {
    ...r,
    tier: info.id,
    tierLabel: info.label,
    tierDays: info.days,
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
  isOwner = true,
}) {
  const rawContent = String(content || "").trim();
  const hasLeadingTs = LEADING_MEM_TS_RE.test(rawContent);
  const baseContent = rawContent.replace(LEADING_MEM_TS_RE, "").trim();
  if (!baseContent) {
    throw new Error("Memory content cannot be empty");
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

  // Deduplicate exact same fact in the same scope (ignoring leading [YYYY-MM-DD HH:mm] timestamp, escaping LIKE wildcards)
  const escapedBase = baseContent.replace(/[\\%_]/g, "\\$&");
  const dup = db
    .prepare(
      `SELECT id, tier, importance FROM memories
       WHERE obsolete = 0 AND scope = ? AND (content = ? OR content LIKE ? ESCAPE '\\')
       LIMIT 1`,
    )
    .get(cleanScope, baseContent, `%] ${escapedBase}`);
  if (dup) {
    const promotedTier = strongerTier(dup.tier, resolvedTier);
    const nextImp = Math.max(Number(dup.importance) || 3, safeImp);
    db.prepare("UPDATE memories SET tier = ?, importance = ?, access_count = access_count + 1, last_accessed_at = ? WHERE id = ?")
      .run(promotedTier, nextImp, now, dup.id);
    const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(dup.id);
    return { ...enrichMemoryRow(updated, now), deduplicated: true };
  }

  const stampedContent = hasLeadingTs ? rawContent : `[${formatMemoryTimestamp(now)}] ${baseContent}`;
  const tagStr = Array.isArray(tags) ? tags.join(",") : String(tags || "");
  const res = db
    .prepare(
      `INSERT INTO memories (scope, subject, content, created_at, importance, access_count, last_accessed_at, obsolete, tier, about_qq, about_name, source, tags)
       VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?)`,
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
  const text = `${row.subject ? `${row.subject} ` : ""}${row.content || ""}`.trim();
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
  const safeBatch = Math.max(1, Math.min(200, Number(maxBatch) || 30));
  const rows = db
    .prepare("SELECT id, subject, content FROM memories WHERE obsolete = 0 AND embedding IS NULL AND source != 'diary' ORDER BY id DESC LIMIT ?")
    .all(safeBatch);
  let synced = 0;
  for (const r of rows) {
    const text = `${r.subject ? `${r.subject} ` : ""}${r.content || ""}`.trim();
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
  return { ok: true, synced, remaining: Math.max(0, rows.length - synced) };
}

export function touchMemories(ids = []) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
  if (cleanIds.length === 0) return 0;
  const db = getDb();
  const now = Date.now();
  const stmt = db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?");
  for (const id of cleanIds) {
    stmt.run(now, id);
  }
  return cleanIds.length;
}

export async function searchMemoriesHybrid({
  query = "",
  allowedScopes = ["global"],
  limit = 10,
  includeObsolete = false,
  strictMatch = false,
  excludeDiary = false,
  minSimilarity = 0.44,
  touch = true,
} = {}) {
  const kwRows = searchMemories({ query, allowedScopes, limit, includeObsolete, strictMatch, excludeDiary, touch: false });
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery || !getLocalVectorStatus().ready) {
    if (touch && kwRows.length > 0) touchMemories(kwRows.map((r) => r.id));
    return kwRows;
  }

  try {
    const qVec = await embedLocalText(cleanQuery);
    if (!qVec) {
      if (touch && kwRows.length > 0) touchMemories(kwRows.map((r) => r.id));
      return kwRows;
    }

    const db = getDb();
    const scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0
      ? allowedScopes.map((s) => String(s))
      : ["global"];
    const placeholders = scopes.map(() => "?").join(", ");
    const obsClause = includeObsolete ? "" : "AND obsolete = 0";
    const diaryClause = excludeDiary ? "AND source != 'diary' AND subject != '空间日记'" : "";
    const candidates = db
      .prepare(
        `SELECT id, scope, subject, content, importance, access_count, last_accessed_at, created_at, tier, about_qq, about_name, source, tags, embedding
         FROM memories
         WHERE scope IN (${placeholders}) ${obsClause} ${diaryClause} AND embedding IS NOT NULL
         ORDER BY last_accessed_at DESC
         LIMIT 2000`,
      )
      .all(...scopes);

    const noMemSet = getNoMemoryUserSet();
    const now = Date.now();
    const merged = new Map();
    for (const r of kwRows) {
      merged.set(r.id, { row: r, score: 0.72 + (Number(r.importance) || 3) * 0.04 });
    }
    for (const c of candidates) {
      if (c.about_qq && noMemSet.has(String(c.about_qq))) continue;
      const vec = bufferToFloat32(c.embedding);
      if (!vec) continue;
      const sim = cosineSimilarity(qVec, vec);
      if (sim < minSimilarity) continue;
      const ret = retentionOf(c, now);
      const imp = (Number(c.importance) || 3) / 5;
      const permBonus = isPermanentTier(c.tier) ? 0.1 : 0;
      const vecScore = sim * 0.85 + ret * 0.15 + imp * 0.1 + permBonus;
      const prev = merged.get(c.id);
      const cleanRow = enrichMemoryRow({ ...c, embedding: undefined }, now);
      if (prev) {
        prev.score = Math.max(prev.score, vecScore) + 0.2;
      } else {
        merged.set(c.id, { row: cleanRow, score: vecScore });
      }
    }

    const sorted = [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(50, Number(limit) || 10)))
      .map((x) => x.row);

    if (touch && sorted.length > 0) {
      touchMemories(sorted.map((r) => r.id));
    }
    return sorted;
  } catch {
    if (touch && kwRows.length > 0) touchMemories(kwRows.map((r) => r.id));
    return kwRows;
  }
}

export function supersedeMemory(id) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  db.prepare("UPDATE memories SET obsolete = 1 WHERE id = ?").run(numId);
  return { ok: true, id: numId, obsolete: 1 };
}

export function pruneExpiredMemories(now = Date.now()) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, tier, created_at, last_accessed_at, access_count
       FROM memories
       WHERE obsolete = 0 AND tier != 0 AND source != 'diary'`,
    )
    .all();
  const expiredIds = [];
  for (const r of rows) {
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
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const row = db.prepare("SELECT id FROM memories WHERE id = ?").get(numId);
  if (!row) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  db.prepare("UPDATE memories SET content = ?, embedding = NULL, last_accessed_at = ? WHERE id = ?")
    .run(cleanContent, Date.now(), numId);
  queueMicrotask(() => {
    embedMemoryRowById(numId).catch(() => {});
  });
  const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return { ok: true, ...enrichMemoryRow(updated) };
}

export function forgetMemoriesByQuery(query, userId = "") {
  const clean = String(query || "").trim();
  if (!clean) return { ok: false, count: 0 };
  const db = getDb();
  const like = `%${clean}%`;
  let info;
  if (userId) {
    info = db
      .prepare("UPDATE memories SET obsolete = 1 WHERE obsolete = 0 AND (content LIKE ? OR subject LIKE ?) AND (about_qq = ? OR scope IN (?, ?))")
      .run(like, like, String(userId), `user:${userId}`, `private:${userId}`);
  } else {
    info = db
      .prepare("UPDATE memories SET obsolete = 1 WHERE obsolete = 0 AND (content LIKE ? OR subject LIKE ?)")
      .run(like, like);
  }
  return { ok: true, count: info.changes };
}

export function listAllMemories(limit = 0, includeObsolete = false) {
  const db = getDb();
  const now = Date.now();
  const num = Number(limit);
  const obsClause = includeObsolete ? "" : "WHERE obsolete = 0";
  const baseSql = `SELECT id, scope, subject, content, importance, access_count, last_accessed_at, created_at, tier, about_qq, about_name, source, tags
       FROM memories ${obsClause}
       ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`;
  const rows = Number.isFinite(num) && num > 0
    ? db.prepare(`${baseSql} LIMIT ?`).all(Math.max(1, Math.min(5000, Math.round(num))))
    : db.prepare(baseSql).all();
  return rows.map((r) => enrichMemoryRow(r, now));
}

const FTS5_RESERVED_WORDS = new Set(["AND", "OR", "NOT", "NEAR"]);

function buildFtsQuery(raw) {
  const tokens = String(raw || "")
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*():^+\-]/g, "").trim())
    .filter((t) => t && !FTS5_RESERVED_WORDS.has(t.toUpperCase()));
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

function scoreAndTouchMemories(db, rows, touch = true) {
  const noMemSet = getNoMemoryUserSet();
  const now = Date.now();
  const scored = rows
    .filter((r) => !r.about_qq || !noMemSet.has(String(r.about_qq)))
    .map((r) => {
      const ret = retentionOf(r, now);
      const imp = (Number(r.importance) || 3) / 5;
      const permBonus = isPermanentTier(r.tier) ? 0.15 : 0;
      return { row: enrichMemoryRow(r, now), score: imp * 0.4 + ret * 0.45 + permBonus };
    });
  scored.sort((a, b) => b.score - a.score);
  const out = scored.map((s) => s.row);
  if (touch && out.length > 0) {
    const touchStmt = db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?");
    for (const r of out) {
      touchStmt.run(now, r.id);
    }
  }
  return out;
}

export function searchMemories({ query = "", allowedScopes = ["global"], limit = 10, includeObsolete = false, strictMatch = false, excludeDiary = false, touch = true }) {
  const db = getDb();
  const scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0
    ? allowedScopes.map((s) => String(s))
    : ["global"];
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const placeholders = scopes.map(() => "?").join(", ");
  const obsClause = includeObsolete ? "" : "AND m.obsolete = 0";
  const diaryClauseM = excludeDiary ? "AND m.source != 'diary' AND m.subject != '空间日记'" : "";
  const diaryClausePlain = excludeDiary ? "AND source != 'diary' AND subject != '空间日记'" : "";
  const ftsQuery = buildFtsQuery(query);

  if (ftsQuery) {
    try {
      const sql = `
        SELECT m.id, m.scope, m.subject, m.content, m.importance, m.access_count, m.last_accessed_at, m.created_at, m.tier, m.about_qq, m.about_name, m.source, m.tags
        FROM memories_fts f
        JOIN memories m ON m.id = f.rowid
        WHERE memories_fts MATCH ? AND m.scope IN (${placeholders}) ${obsClause} ${diaryClauseM}
        ORDER BY bm25(memories_fts), m.importance DESC, m.created_at DESC
        LIMIT ?
      `;
      const rows = db.prepare(sql).all(ftsQuery, ...scopes, safeLimit);
      if (rows.length > 0) return scoreAndTouchMemories(db, rows, touch);
    } catch {
      // Fall back to LIKE for CJK substrings
    }
  }

  const clean = String(query || "").trim();
  const obsPlain = includeObsolete ? "" : "AND obsolete = 0";
  if (clean) {
    // Include compact CJK/word terms so long unspaced Chinese queries still hit keyword fallback.
    const terms = [clean];
    const subMatches = clean.match(/[\u4e00-\u9fff]{2,6}|[a-zA-Z0-9_.-]{2,}/g) || [];
    for (const sm of subMatches) {
      if (terms.length >= 6) break;
      if (!terms.includes(sm)) terms.push(sm);
      if (/^[\u4e00-\u9fff]{4,6}$/.test(sm) && terms.length < 6) {
        const bi = sm.slice(0, 2);
        if (!terms.includes(bi)) terms.push(bi);
      }
    }
    const likeClauses = terms.map(() => "(content LIKE ? OR subject LIKE ? OR about_name LIKE ?)").join(" OR ");
    const likeParams = terms.flatMap((t) => {
      const esc = `%${t.replace(/[\\%_]/g, "\\$&")}%`;
      return [esc, esc, esc];
    });
    const sql = `
      SELECT id, scope, subject, content, importance, access_count, last_accessed_at, created_at, tier, about_qq, about_name, source, tags
      FROM memories
      WHERE scope IN (${placeholders}) ${obsPlain} ${diaryClausePlain} AND (${likeClauses})
      ORDER BY importance DESC, created_at DESC
      LIMIT ?
    `;
    const liked = db.prepare(sql).all(...scopes, ...likeParams, safeLimit);
    if (liked.length > 0 || strictMatch) return scoreAndTouchMemories(db, liked, touch);
  }
  if (strictMatch) return [];

  const sql = `
    SELECT id, scope, subject, content, importance, access_count, last_accessed_at, created_at, tier, about_qq, about_name, source, tags
    FROM memories
    WHERE scope IN (${placeholders}) ${obsPlain} ${diaryClausePlain}
    ORDER BY importance DESC, created_at DESC
    LIMIT ?
  `;
  return scoreAndTouchMemories(db, db.prepare(sql).all(...scopes, safeLimit), touch);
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
    `SELECT id, scope, subject, content, importance, tier, about_qq, about_name, source, tags, obsolete, created_at
     FROM memories ${where}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`
  ).all(...params, safeLimit, safeOffset);
  return { total: totalRow?.cnt || 0, memories: rows };
}

const BG_TOKEN_SOURCES = new Set(["memory_distill", "safety_audit", "chime_filter", "thinking_router", "diary", "morning_brief"]);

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

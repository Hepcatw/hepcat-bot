import { accessEpoch, installMemoryAccess, memoryExcludedIds, memoryScopeAllowed, memoryUserAllowed, mixedProfileEvidence, roomRestrictionSince, refreshMemoryAccess } from "./memory-access.mjs";
// Ported from Aurabot memory-rules.js + memory.js + SQLite FTS5 store:
// 6-tier retention (短暂/琐碎/小事/一般/重要/永久), forgetting curve,
// rule-injection guard, no-memory privacy list, and per-person grouping.

import path from "node:path";
import { createHash } from "node:crypto";
import { inSavepoint, rowsOf } from "./sqlite-helpers.mjs";
import { installConversationSchema, resetConversationContext } from "./conversation-context.mjs";
import { affinityRouting, installAffinitySchema } from "./affinity-evidence.mjs";
import { DatabaseSync } from "node:sqlite";
import { installRecallIndex, indexedCandidates, syncRecallIndex, recallPlan, selectEvidence, singleFactKey } from "./recall-index.mjs";
import { archivePerson, bumpMemoryVersion, chatRevision, expireFacts, forgetKeywordEvidence, invalidateFact, involvesBlockedUser, retireDerivedFacts, retireGroupIdentity, scopePeer, markDataChanged } from "./memory-privacy.mjs";
import { getDataDir, loadConfig } from "./config.mjs";
import {
  bufferToFloat32,
  cosineSimilarity,
  embedLocalText,
  float32ToBuffer,
  getLocalVectorStatus,
  getReadyVectorStatus,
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
  strongRecallOverlap,
  isBirthdayToday,
  looksLikeRuleMemory,
  simpleAliasRequest,
  matchesMemoryKeyword,
  singleRecallTerm,
  monthDay,
  normalizeAffinity,
  parseLeadingMemoryTs,
  parseMemoryCommand,
  parsePeriod,
  parseValidityDateToMs,
  pastWindow,
  sameFact,
  selectCrossGroupReplies,
  stripLeadingMemoryTs,
  shanghaiClock,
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
  Object.freeze({ id: 4, label: "短暂", days: 3 }),
  Object.freeze({ id: 1, label: "琐碎", days: 14 }),
  Object.freeze({ id: 5, label: "小事", days: 30 }),
  Object.freeze({ id: 2, label: "一般", days: 90, followUp: true }),
  Object.freeze({ id: 3, label: "重要", days: 180, followUp: true }),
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
  if (n >= 4) return 3; // 重要 180天
  if (n >= 3) return 2; // 一般 90天
  if (n >= 2) return 5; // 小事 30天
  return 1; // 琐碎 14天
}

const DAY_MS = 86400_000;

function retentionWindow(row, now) {
  // A scheduled fact cannot age out before it has even started. An explicit
  // end date, including for T0, wins over both recency and repeated mentions.
  const start = Math.max(Number(row.created_at) || 0, Number(row.last_accessed_at) || 0,
    parseValidityDateToMs(row.valid_from, now, false) || 0) || now;
  const end = parseValidityDateToMs(row.valid_until, now, true);
  const days = tierDays(row.tier ?? 2);
  const boost = Math.min(days ?? 0, 4 * Math.min(30, Math.max(0, Number(row.hit_days) || 0)));
  const span = days == null ? Infinity : (days + boost) * DAY_MS;
  return { start, span, expires: end || start + span };
}

export function retentionOf(row = {}, now = Date.now()) {
  const {start, span, expires} = retentionWindow(row, now);
  if (now > expires) return 0;
  return Math.exp(-Math.max(0, now - start) / span);
}

let dbInstance = null;

function ensureColumn(db, table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  }
}

export function getDb() {
  if (dbInstance) {
    const before=accessEpoch();
    refreshMemoryAccess(dbInstance);
    if (before!==accessEpoch() && !warmingIndex) warmMemoryIndex(undefined,dbInstance);
    return dbInstance;
  }
  const dbPath = path.join(getDataDir(), "qq-bot.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    // Keep the original full commit durability on mobile. Acquire one
    // writer lock before any read/ALTER pair on a legacy database.
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA journal_size_limit=4194304");
    if (needsMemoryMigration(db)) inSavepoint(db, () => {
      if (needsMemoryMigration(db)) migrateMemorySchema(db);
    });
    installMemoryAccess(db);
    installVectorRevision(db);
    cursorPrefix(db);
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
  dbInstance = db;
  // Closing one of several readers must never wait on a busy peer or
  // discard its WAL. SQLite handles final cleanup on the last close.
  process.once("exit", () => {
    if (db.isOpen === false) return;
    try {
      if (!db.isTransaction) db.exec("PRAGMA busy_timeout=0; PRAGMA wal_checkpoint(PASSIVE)");
    } catch {}
    try { db.close(); } catch {}
  });
  return db;
}

function needsMemoryMigration(db) {
  if (db.prepare("PRAGMA user_version").get().user_version !== 1) return true;
  // A foreign or partly upgraded database may use the same version value.
  // Also handle an index re-created by opening a rollback binary.
  return db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE name IN (
    'idx_memories_about_obs','idx_memory_assoc_to','memory_archive_update',
    'memory_archive_insert','idx_terms_id','memory_chat_log')`).get().n !== 6
    || !db.prepare("SELECT 1 FROM pragma_table_info('chat_log') WHERE name='affinity_scored'").get()
    || !db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name='embedding_model'").get()
    || !db.prepare("SELECT 1 FROM pragma_table_info('chat_log') WHERE name='distill_deferred'").get()
    || !db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name='last_shown_at'").get()
    || !db.prepare("SELECT 1 FROM pragma_table_info('bot_group_replies') WHERE name='provenance_json'").get()
    || !db.prepare("SELECT 1 FROM pragma_table_info('chat_impressions') WHERE name='provenance_json'").get()
    || !db.prepare("SELECT 1 FROM pragma_table_info('chat_impressions') WHERE name='isolated_json'").get()
    || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_distill_deferred' AND type='index'").get()
    || !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('idx_chat_log_key','idx_recall_log_at')").get();
}

function migrateMemorySchema(db) {
  db.exec(`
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
    DROP TRIGGER IF EXISTS memories_ai;
    DROP TRIGGER IF EXISTS memories_ad;
    DROP TRIGGER IF EXISTS memories_au;
    DROP TABLE IF EXISTS memories_fts;
  `);

  ensureColumn(db, "chat_log", "memory_visible", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "chat_log", "is_bot", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chat_log", "bot_id", "TEXT NOT NULL DEFAULT ''");
  // A live session may have seen only part of the pending group history.
  ensureColumn(db, "chat_log", "rotation_done", "INTEGER NOT NULL DEFAULT 0");
  installConversationSchema(db);
  installAffinitySchema(db, ensureColumn);
  ensureColumn(db, "chat_context", "reset_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chat_context", "pending_at_reset", "INTEGER NOT NULL DEFAULT 0");
  // Preserve old reset boundaries even after log retention removes the marker.
  db.prepare(`UPDATE chat_context SET reset_at=COALESCE(
    (SELECT NULLIF(created_at,0) FROM chat_log l WHERE l.id=chat_context.reset_after AND l.chat_key=chat_context.chat_key),?)
    WHERE reset_after>0 AND reset_at=0`).run(Date.now());
  ensureColumn(db, "chat_sessions", "context_tokens", "INTEGER");
  ensureColumn(db, "chat_sessions", "context_bot_id", "TEXT NOT NULL DEFAULT ''");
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
  ensureColumn(db, "user_profiles", "wiki_sources_json", "TEXT NOT NULL DEFAULT '[]'");
  db.exec(`
    -- Create these indexes after legacy databases have received the required columns.
    CREATE INDEX IF NOT EXISTS idx_memories_scope_obs_access ON memories(scope, obsolete, last_accessed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_permanent_access
      ON memories(scope, obsolete, last_accessed_at DESC, id DESC) WHERE tier = 0;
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
  `);

  ensureColumn(db, "memories", "archived_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "embedding_model", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "memories", "embedding_dim", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "memories", "last_shown_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chat_log", "distill_deferred", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "bot_group_replies", "provenance_json", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "chat_impressions", "provenance_json", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "chat_impressions", "isolated_json", "TEXT NOT NULL DEFAULT ''");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_distill_deferred ON chat_log(chat_key,id) WHERE distill_deferred=1;
    CREATE INDEX IF NOT EXISTS idx_memories_about_obs ON memories(about_qq, obsolete);
    CREATE INDEX IF NOT EXISTS idx_memory_assoc_to ON memory_assoc(to_id);
    CREATE TRIGGER IF NOT EXISTS memory_archive_insert AFTER INSERT ON memories
      WHEN NEW.obsolete=1 AND NEW.archived_at=0 BEGIN
      UPDATE memories SET archived_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_archive_update AFTER UPDATE OF obsolete ON memories
      WHEN NEW.obsolete!=OLD.obsolete BEGIN
      UPDATE memories SET archived_at=CASE WHEN NEW.obsolete=1
        THEN CAST(unixepoch('subsec')*1000 AS INTEGER) ELSE 0 END WHERE id=NEW.id;
    END;
  `);
  // Legacy archives have no reliable archive time. Give them the full grace period.
  db.prepare("UPDATE memories SET archived_at=? WHERE obsolete=1 AND archived_at=0").run(Date.now());
  const indexColumns = name => db.prepare("SELECT name,desc,coll FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno").all(name);
  const oldKey = indexColumns("idx_chat_log_key");
  if (oldKey.length && JSON.stringify(oldKey) === JSON.stringify(indexColumns("idx_chat_log_key_time"))
      && db.prepare("SELECT 1 FROM pragma_index_list('chat_log') WHERE name='idx_chat_log_key' AND partial=0 AND [unique]=0").get()) {
    db.exec("DROP INDEX IF EXISTS idx_chat_log_key");
  }
  const recallOrder = indexColumns("idx_recall_log_at");
  if (recallOrder.length===1 && recallOrder[0].name==="id" && recallOrder[0].desc===1 && recallOrder[0].coll==="BINARY" &&
      db.prepare("SELECT 1 FROM pragma_table_info('memory_recall_log') WHERE name='id' AND type='INTEGER' AND pk=1").get() &&
      db.prepare("SELECT 1 FROM pragma_index_list('memory_recall_log') WHERE name='idx_recall_log_at' AND partial=0 AND [unique]=0").get()) {
    db.exec("DROP INDEX IF EXISTS idx_recall_log_at");
  }
  installRecallIndex(db);
  // Older versions could retain Wiki cards and log evidence after opting out.
  if (!db.prepare("SELECT 1 FROM app_meta WHERE key='privacy_cleanup_v1'").get()) {
    inSavepoint(db, () => {
      // Legacy rows stored the numeric QQ as sender without a role. Identify
      // assistant echoes before applying existing privacy choices.
      const cfg = loadConfig();
      const knownBots = new Set([cfg.botQQ, ...Object.keys(cfg.accounts || {})].filter(Boolean));
      const mark = db.prepare("UPDATE chat_log SET is_bot=1 WHERE bot_id='' AND sender_id=? AND is_bot=0");
      for (const bot of knownBots) mark.run(String(bot));
      for (const r of db.prepare("SELECT user_id FROM no_memory_users").all()) archivePerson(db,r.user_id);
      db.prepare("INSERT OR IGNORE INTO app_meta(key,value) VALUES ('privacy_cleanup_v1','1')").run();
    });
  }
  // Never lower an unknown schema version on a database from a newer build.
  if (!db.prepare("PRAGMA user_version").get().user_version) db.exec("PRAGMA user_version=1");
}

// No synchronous catch-up on chat reads. Busy writers get priority. When
// deferred, pending rows remain directly searchable even across a restart.
let warmingIndex = false;
export function warmMemoryIndex(log = () => {}, connection = null) {
  if (warmingIndex) return;
  const db = connection || getDb();
  warmingIndex = true;
  function batch() {
    warmingIndex = false;
    if (db.isOpen===false) return;
    try {
      refreshMemoryAccess(db);
      const prior = db.prepare("PRAGMA busy_timeout").get().timeout;
      let n;
      try {
        db.exec("PRAGMA busy_timeout=0");
        n=syncRecallIndex(db,1);
      } finally { db.exec("PRAGMA busy_timeout="+(Number(prior)||5000)); }
      if (n>=128) { warmingIndex=true; setImmediate(batch).unref(); }
    } catch (err) { log("Memory index warmup deferred:",err.message); }
  }
  setImmediate(batch).unref();
}

export function getChatSession(chatKey) {
  const db = getDb();
  const row = db
    .prepare("SELECT conversation_id, last_active_at, turn_count, persona_id, seen_state_json FROM chat_sessions WHERE chat_key=? AND context_bot_id IN ('',?)")
    .get(String(chatKey), String(loadConfig().botQQ || ""));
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
    `INSERT INTO chat_sessions (chat_key, conversation_id, last_active_at, turn_count, persona_id, seen_state_json, context_bot_id, context_tokens)
     VALUES (?, ?, ?, ?, ?, '', ?, 0)
     ON CONFLICT(chat_key) DO UPDATE SET
       seen_state_json = CASE WHEN chat_sessions.conversation_id = excluded.conversation_id
         AND chat_sessions.context_bot_id IN ('',excluded.context_bot_id) THEN chat_sessions.seen_state_json ELSE '' END,
       context_tokens = CASE WHEN chat_sessions.conversation_id = excluded.conversation_id
         AND chat_sessions.context_bot_id = excluded.context_bot_id THEN COALESCE(chat_sessions.context_tokens,0) ELSE 0 END,
       context_bot_id = excluded.context_bot_id,
       conversation_id = excluded.conversation_id,
       last_active_at = excluded.last_active_at,
       turn_count = excluded.turn_count,
       persona_id = excluded.persona_id`,
  ).run(String(chatKey), String(conversationId), ts, Math.max(0, Number(turnCount) || 0),
    String(personaId || ""), String(loadConfig().botQQ || ""));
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

// End this exact ACP session without changing the reset fence or the ledger.
export function retireChatSession(chatKey, session, botId) {
  if (!botId || !session?.conversationId) return false;
  return getDb().prepare(`DELETE FROM chat_sessions WHERE chat_key=? AND context_bot_id=?
    AND conversation_id=? AND last_active_at=? AND turn_count=? AND persona_id=?`)
    .run(chatKey, String(botId), session.conversationId, session.lastActiveAt,
      session.turnCount, session.personaId).changes === 1;
}

// Capture before any asynchronous work, including an existing rotation.
export function captureChatResetPoint(chatKey) {
  const afterId = getDb().prepare("SELECT MAX(id) AS id FROM chat_log WHERE chat_key=?").get(String(chatKey))?.id || 0;
  return { afterId, at: Date.now() };
}

export function deleteChatSession(chatKey, point = null) {
  const db = getDb();
  const bot = String(loadConfig().botQQ || "");
  return inSavepoint(db, () => {
    resetConversationContext(db, String(chatKey), bot, point);
    // A manual reset may leave earlier human rows for the scheduled job.
    // Protect their high-water mark without replaying them in the new chat.
    let pending = 0;
    if (point && /^(?:private|group):\d{5,15}$/.test(chatKey)) {
      const legacy = Number(Object.keys(loadConfig().accounts || {}).every(id => id === bot));
      pending = db.prepare(`SELECT MAX(id) AS id FROM memory_chat_log WHERE chat_key=?
        AND (bot_id=? OR (bot_id='' AND ?)) AND is_bot=0 AND rotation_done=0 AND id>? AND id<=?
        AND trim(text) NOT LIKE '/%' AND trim(text) NOT LIKE '@%/reset%'`)
        .get(String(chatKey),bot,legacy,getDistillCursor(chatKey).lastLogId,point.afterId)?.id || 0;
    }
    db.prepare("UPDATE chat_context SET pending_at_reset=? WHERE chat_key=? AND bot_id=?")
      .run(pending,String(chatKey),bot);
    const res = db.prepare("DELETE FROM chat_sessions WHERE chat_key = ? AND context_bot_id IN ('',?)").run(String(chatKey), bot);
    return Number(res.changes || 0) > 0;
  });
}

export function listChatSessions(selfId = "") {
  const db = getDb();
  const cfg = loadConfig();
  const botId = String(selfId || "").trim() || String(cfg.botQQ || "").trim();
  const ledger = activeLedger({...cfg, botQQ:botId});
  const activeRows = db
    .prepare("SELECT chat_key, conversation_id, last_active_at, turn_count, persona_id FROM chat_sessions WHERE context_bot_id IN ('',?)")
    .all(botId);
  const logRows = db.prepare(
        `SELECT chat_key,
                COUNT(*) AS total_messages,
                MAX(created_at) AS last_log_at,
                (SELECT sender_name FROM chat_log l2
                 WHERE l2.chat_key = chat_log.chat_key
                   AND (l2.bot_id=? OR (l2.bot_id='' AND ?))
                   AND l2.sender_id != 'bot' AND l2.sender_id != ?
                 ORDER BY l2.id DESC LIMIT 1) AS last_sender_name
         FROM chat_log
         WHERE (bot_id=? OR (bot_id='' AND ?))
         GROUP BY chat_key`,
      ).all(...ledger,botId,...ledger);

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
  const d = shanghaiClock(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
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
  if (!gid || cfg?.memoryLeftGroups?.includes(gid)) return false;
  if (cfg?.allowAllGroups) return true;
  const allowed = Array.isArray(cfg?.allowedGroups) ? cfg.allowedGroups.map((g) => String(g).trim()) : [];
  return allowed.includes(gid);
}

export function appendChatLog({ chatKey, senderId, senderName, messageId = "", text, isBot = false, botId = "",
    visible = true, affinityTarget = "", replyToId = "", botReplyTo = "" }) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) return 0;
  const cfg = loadConfig();
  if (cleanKey.startsWith("group:") && !isGroupAllowedForHistory(cleanKey.slice(6), cfg)) return 0;
  const db = getDb();
  const bot = String(botId || cfg.botQQ || "");
  const privatePeer = cleanKey.match(/^private:(\d+)/)?.[1];
  if (isNoMemoryUser(senderId) || (privatePeer && isNoMemoryUser(privatePeer))) return 0;
  const uid = String(senderId);
  const row = {chat_key:cleanKey, bot_id:bot, sender_id:uid, message_id:String(messageId || ""),
    text:String(text || ""), created_at:Date.now(), is_bot:Number(isBot || uid === "bot" || uid === bot),
    memory_visible:Number(Boolean(visible))};
  let route = {};
  try { route = affinityRouting(db,cfg,row,{affinityTarget,replyToId,botReplyTo}); }
  catch { /* An unavailable routing hint cannot block ordinary chat logging. */ }
  const res = db.prepare(
    "INSERT INTO chat_log (chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible, " +
    "affinity_target, reply_to_id, bot_reply_to, affinity_pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(cleanKey, uid, String(senderName || senderId), row.message_id, row.text, row.created_at,
    bot, row.is_bot, row.memory_visible, route.target || "", route.reply || "", route.peer || "", route.pending || 0);
  return Number(res?.lastInsertRowid) || 1;
}

export function discardPendingAffinity() {
  return getDb().prepare("UPDATE chat_log SET affinity_pending=0 WHERE affinity_pending>0").run().changes;
}

export function clearChatLogs({ chatKey = "", olderThanMs = 0 } = {}) {
  const db = getDb();
  const cleanKey = String(chatKey || "").trim();
  const cutoff = olderThanMs > 0 ? Date.now() - Number(olderThanMs) : 0;
  let res;
  if (cleanKey && cutoff > 0) {
    res = db.prepare("DELETE FROM chat_log WHERE chat_key=? AND (bot_id=? OR (bot_id='' AND ?)) AND created_at < ?")
      .run(cleanKey, ...activeLedger(), cutoff);
  } else if (cleanKey) {
    res = db.prepare("DELETE FROM chat_log WHERE chat_key=? AND (bot_id=? OR (bot_id='' AND ?))")
      .run(cleanKey, ...activeLedger());
  } else if (cutoff > 0) {
    res = db.prepare("DELETE FROM chat_log WHERE created_at < ?").run(cutoff);
  } else {
    res = db.prepare("DELETE FROM chat_log").run();
    setAppMeta("last_weekly_chat_log_clear_at", String(Date.now()));
  }
  return { deleted: Number(res?.changes || 0) };
}

// Kept for older panel clients. Removing a room suspends access only.
export function pruneNonWhitelistedGroupChatLogs() {
  return { deleted: 0 };
}

export function runWeeklyChatLogClearIfDue(cfg = loadConfig()) {
  const now = Date.now();
  const lastClearAt = Number(getAppMeta("last_weekly_chat_log_clear_at")) || 0;
  if (!lastClearAt || now - lastClearAt >= WEEKLY_CHAT_LOG_CLEAR_MS) {
    const retentionDays = Number(cfg?.chatLogRetentionDays || 0);
    const ledger = getDb();
    // Only age the current account's accessible history. In particular, a
    // de-listed group or a blocked participant must be recoverable.
    const aged = retentionDays > 0
      ? Number(ledger.prepare(`DELETE FROM chat_log WHERE id IN (SELECT id FROM memory_chat_log
          WHERE distill_deferred=0 AND created_at < ? AND (bot_id=? OR (bot_id='' AND ?)))`)
        .run(now-retentionDays*DAY_MS,...activeLedger(cfg)).changes) : 0;
    // Physically purge very old obsolete memories & token stats (>90 days) to bound DB size.
    const db = getDb();
    const ninetyDaysAgo = now - 90 * 24 * 3600 * 1000;
    try {
      db.prepare("DELETE FROM memories WHERE obsolete = 1 AND archived_at > 0 AND archived_at < ? AND memory_allowed(scope,about_qq,speaker_qq)").run(ninetyDaysAgo);
      db.prepare("DELETE FROM token_usage WHERE ts < ?").run(ninetyDaysAgo);
    } catch {}
    setAppMeta("last_weekly_chat_log_clear_at", String(now));
    return {
      ran: aged > 0,
      mode: retentionDays > 0 ? "rolling_prune" : "ledger_preserved",
      deleted: aged,
    };
  }
  return { ran: false, mode: "noop", deleted: 0 };
}

// Scope all consumers of recent dialogue, including the hot ACP feed,
// distiller, follow-up routing and owner cross-session digest.
function activeLedger(cfg = loadConfig()) {
  const id = String(cfg.botQQ || "");
  return [id, Number(Object.keys(cfg.accounts || {}).every(key => key === id))];
}

export function getRecentChatLog(chatKey, limit = 50) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 50));
  return db
    .prepare("SELECT id, sender_id, sender_name, message_id, text, created_at FROM memory_chat_log WHERE chat_key = ? AND (bot_id=? OR (bot_id='' AND ?)) ORDER BY id DESC LIMIT ?")
    .all(String(chatKey), ...activeLedger(), safeLimit)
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

// The deployed table originally keyed cursors by chat only. Keep those keys
// for the upgrade account; subsequent accounts use their own namespace.
// The rows themselves already carry bot_id, including rotation_done.
function cursorPrefix(db, cfg=loadConfig()) {
  const bot = String(cfg.botQQ || "");
  const owner = db.prepare("SELECT value FROM app_meta WHERE key='distill_cursor_owner'").get()?.value;
  if (!owner && bot) {
    // The first account opened after an upgrade need not own the old
    // unprefixed cursors. Infer ownership from the exact ledger boundaries.
    // On ambiguous evidence leave legacy keys intact and start namespaced.
    const prior = db.prepare(`SELECT DISTINCT COALESCE(l.bot_id,'') AS id
      FROM memory_distill_cursors c LEFT JOIN chat_log l ON l.id=c.last_log_id AND l.chat_key=c.chat_key
      WHERE (c.chat_key LIKE 'group:%' OR c.chat_key LIKE 'private:%') AND c.last_log_id>0`).all();
    const accounts = new Set([bot,...Object.keys(cfg.accounts || {})]);
    const established = prior.length === 1 && prior[0].id ? prior[0].id
      : prior.length && (accounts.size>1 || prior.length>1) ? "unassigned" : bot;
    db.prepare("INSERT OR IGNORE INTO app_meta(key,value) VALUES ('distill_cursor_owner',?)").run(established);
    return cursorPrefix(db,cfg);
  }
  return !owner || bot===owner ? "" : "bot:"+bot+":";
}

function storedDistillCursor(db, key, cfg) {
  return db.prepare("SELECT last_log_id,last_run_at FROM memory_distill_cursors WHERE chat_key=?")
    .get(cursorPrefix(db,cfg)+key);
}

// The persistent cursor only moves forward. A resumed conversation exposes a
// read position before its earliest newly eligible exception, without replaying
// all intervening messages. A blocked row is never acknowledged as processed.
export function getDistillCursor(chatKey) {
  const db = getDb(), cfg = loadConfig(), key = String(chatKey);
  const row = storedDistillCursor(db,key,cfg);
  const high = Number(row?.last_log_id) || 0;
  const suspended = high && db.prepare(`SELECT d.id FROM main.chat_log d INDEXED BY idx_distill_deferred
    CROSS JOIN memory_chat_log l ON l.id=d.id
    WHERE d.distill_deferred=1 AND d.chat_key=? AND d.id<=? AND d.rotation_done=0
      AND (d.bot_id=? OR (d.bot_id='' AND ?)) ORDER BY d.id LIMIT 1`).get(key,high,...activeLedger(cfg));
  return {chatKey:key,lastLogId:suspended?.id ? suspended.id-1 : high,lastRunAt:Number(row?.last_run_at)||0};
}

export function updateDistillCursor(chatKey, lastLogId, afterLogId = 0) {
  const db = getDb(), key = String(chatKey);
  if (!memoryScopeAllowed(key)) return;
  const cfg=loadConfig(), ledger=activeLedger(cfg), through=Math.max(0,Number(lastLogId)||0);
  return inSavepoint(db,()=>{
    const prior=Number(storedDistillCursor(db,key,cfg)?.last_log_id)||0;
    const start=Math.max(0,Number(afterLogId) || 0);
    // An async queue may carry an old start past rows just re-enabled.
    // Acknowledge only the interval actually read by this batch.
    if (start>prior) db.prepare(`UPDATE chat_log SET distill_deferred=1
      WHERE chat_key=? AND id>? AND id<=? AND (bot_id=? OR (bot_id='' AND ?))
      AND rotation_done=0 AND memory_visible=1 AND distill_deferred=0`)
      .run(key,prior,Math.min(start,through),...ledger);
    if (through>prior && memoryExcludedIds().size) {
      // Inspect just this new interval. Include replies quoting suspended
      // speakers as well as their own lines. The originals remain untouched.
      db.prepare(`UPDATE chat_log SET distill_deferred=1
        WHERE chat_key=? AND id>? AND id<=? AND (bot_id=? OR (bot_id='' AND ?))
        AND rotation_done=0 AND memory_visible=1 AND distill_deferred=0
        AND id NOT IN (SELECT id FROM memory_chat_log WHERE chat_key=? AND id>? AND id<=?)`)
        .run(key,prior,through,...ledger,key,prior,through);
    }
    if (start<Math.min(prior,through)) {
      db.prepare(`UPDATE chat_log SET distill_deferred=0 WHERE id IN (
        SELECT d.id FROM main.chat_log d INDEXED BY idx_distill_deferred
        CROSS JOIN memory_chat_log l ON l.id=d.id
        WHERE d.distill_deferred=1 AND d.chat_key=? AND d.id>? AND d.id<=?
          AND (d.bot_id=? OR (d.bot_id='' AND ?)))`).run(key,start,Math.min(prior,through),...ledger);
    }
    db.prepare(`INSERT INTO memory_distill_cursors (chat_key,last_log_id,last_run_at) VALUES (?,?,?)
      ON CONFLICT(chat_key) DO UPDATE SET last_log_id=MAX(memory_distill_cursors.last_log_id,excluded.last_log_id),
        last_run_at=excluded.last_run_at`).run(cursorPrefix(db,cfg)+key,through,Date.now());
  });
}

export function listDistillCandidates(minNewMessages = 16, maxChats = 3, { idleFallbackMs = 0, minIdleMessages = 10, allowChatKey = null } = {}) {
  const db = getDb();
  const safeMin = Math.max(1, Math.min(2000, Number(minNewMessages) || 16));
  const safeMax = Math.max(1, Math.min(20, Number(maxChats) || 3));
  const safeIdleMs = Math.max(0, Number(idleFallbackMs) || 0);
  const idleMin = safeIdleMs > 0 ? Math.max(1, Math.min(safeMin, Number(minIdleMessages) || 10)) : safeMin;
  // Derive room boundaries from the covering index first. CROSS JOIN keeps
  // SQLite on (chat_key,id>cursor) before it evaluates individual messages.
  // All pending rows still pass through the complete visibility view.
  const filtered = typeof allowChatKey === "function";
  const rows = rowsOf(db.prepare(
    `WITH rooms AS MATERIALIZED (
       SELECT DISTINCT chat_key FROM main.chat_log
       WHERE chat_key NOT LIKE '%:work'
     ), boundaries AS MATERIALIZED (
       SELECT r.chat_key,COALESCE(c.last_log_id,0) AS last_log_id,COALESCE(c.last_run_at,0) AS last_run_at
       FROM rooms r LEFT JOIN memory_distill_cursors c ON c.chat_key = (? || r.chat_key)
       WHERE memory_allowed(r.chat_key,'','')
     ), pending AS (
       SELECT l.chat_key,l.id,l.created_at,c.last_log_id AS start,c.last_run_at
       FROM boundaries c CROSS JOIN memory_chat_log l ON l.chat_key=c.chat_key AND l.id>c.last_log_id
       WHERE l.memory_visible=1 AND l.rotation_done=0 AND (l.bot_id=? OR (l.bot_id='' AND ?))
       UNION ALL
       SELECT d.chat_key,d.id,d.created_at,d.id-1,c.last_run_at
       FROM main.chat_log d INDEXED BY idx_distill_deferred
         CROSS JOIN memory_chat_log l ON l.id=d.id
         JOIN boundaries c ON c.chat_key=d.chat_key AND d.id<=c.last_log_id
       WHERE d.distill_deferred=1 AND d.rotation_done=0 AND (d.bot_id=? OR (d.bot_id='' AND ?))
     )
     SELECT chat_key AS chatKey,COUNT(*) AS newCount,MAX(id) AS maxLogId,
            MIN(start) AS lastLogId,last_run_at AS lastRunAt
     FROM pending GROUP BY chat_key
     HAVING COUNT(*) >= ? OR (COUNT(*) >= ? AND MAX(last_run_at, MIN(created_at)) <= ?)
     ORDER BY last_run_at ASC, COUNT(*) DESC, MAX(id) DESC
     LIMIT ?`,
  ), cursorPrefix(db), ...activeLedger(), ...activeLedger(), safeMin, idleMin, Date.now() - safeIdleMs, filtered ? -1 : safeMax);
  const selected = [];
  for (const row of rows) {
    if (filtered && !allowChatKey(row.chatKey, row)) continue;
    selected.push(row);
    if (selected.length >= safeMax) break;
  }
  return selected;
}

export function getChatLogsAfter(chatKey, afterLogId = 0, limit = 60, throughId = Number.MAX_SAFE_INTEGER, pendingOnly = false) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(3000, Number(limit) || 60));
  const key=String(chatKey), cfg=loadConfig(), ledger=activeLedger(cfg);
  const after=Math.max(0,Number(afterLogId)||0);
  const high = pendingOnly===true ? Number(storedDistillCursor(db,key,cfg)?.last_log_id)||0 : 0;
  const cols="l.id,l.sender_id,l.sender_name,l.message_id,l.reply_to_id,l.bot_id,l.text,l.created_at,l.is_bot";
  const rows = high > after ? db.prepare(`SELECT ${cols}
      FROM main.chat_log d INDEXED BY idx_distill_deferred CROSS JOIN memory_chat_log l ON l.id=d.id
      WHERE d.distill_deferred=1 AND d.chat_key=? AND d.id>? AND d.id<=? AND d.rotation_done=0
        AND (d.bot_id=? OR (d.bot_id='' AND ?)) ORDER BY d.id LIMIT ?`)
    .all(key,after,Math.min(throughId,high),...ledger,safeLimit) : [];
  if (rows.length >= safeLimit || high >= throughId) return rows;
  return rows.concat(db.prepare(`SELECT ${cols} FROM memory_chat_log l
      WHERE l.chat_key=? AND (l.bot_id=? OR (l.bot_id='' AND ?)) AND l.id>? AND l.id<=?
        ${pendingOnly ? "AND l.rotation_done=0" : ""} ORDER BY l.id LIMIT ?`)
    .all(key,...ledger,Math.max(after,high),throughId,safeLimit-rows.length));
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
  const blocked = getNoMemoryUserSet();
  const now = Date.now();
  const allowed = row => isCurrentFact(row, now) && !involvesBlockedUser(row, blocked);

  // Prioritize existing memories about participants in the current batch so add/update/outdated actually sees them.
  if (cleanParticipants.length > 0) {
    const pPlaceholders = cleanParticipants.map(() => "?").join(", ");
    const relRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name,
                status, speaker_qq, said_at, valid_from, valid_until, follow_up_at, follow_up_question, follow_up_done,
                source, memory_scope, created_at, obsolete, superseded_by
         FROM accessible_facts
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
           AND about_qq IN (${pPlaceholders})
         ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 THEN 0 WHEN tier = 0 THEN 1 ELSE 2 END, last_accessed_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, ...cleanParticipants, safeLimit);
    for (const r of relRows) if (allowed(r)) picked.set(r.id, r);
  }

  if (picked.size < safeLimit) {
    const restRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name,
                status, speaker_qq, said_at, valid_from, valid_until, follow_up_at, follow_up_question, follow_up_done,
                source, memory_scope, created_at, obsolete, superseded_by
         FROM accessible_facts
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
         ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 THEN 0 WHEN tier = 0 THEN 1 ELSE 2 END, importance DESC, last_accessed_at DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, safeLimit);
    for (const r of restRows) {
      if (picked.size >= safeLimit) break;
      if (!picked.has(r.id) && allowed(r)) picked.set(r.id, r);
    }
  }
  return [...picked.values()];
}

export function getNoMemoryUserSet() {
  getDb();
  return memoryExcludedIds();
}

export function isNoMemoryUser(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return false;
  getDb();
  return !memoryUserAllowed(uid);
}

export function setNoMemoryUser(userId, enabled = true) {
  const uid = String(userId || "").trim();
  if (!uid) throw new Error("userId is required");
  const db = getDb();
  inSavepoint(db, () => {
    if (enabled) {
      db.prepare("INSERT OR REPLACE INTO no_memory_users (user_id, created_at) VALUES (?, ?)").run(uid, Date.now());
      archivePerson(db, uid);
    } else {
      db.prepare("DELETE FROM no_memory_users WHERE user_id = ?").run(uid);
    }
  });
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
      `SELECT sender_id AS uid, chat_key AS chatKey, MAX(created_at) AS lastAt,
         (SELECT p.sender_name FROM chat_log p WHERE p.sender_id=l.sender_id AND p.chat_key=l.chat_key
          AND p.sender_name!='' AND p.sender_name!=p.sender_id ORDER BY p.created_at DESC,p.id DESC LIMIT 1) AS lastName
       FROM chat_log l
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
  const { wiki_sources_json, ...profile } = row;
  return {
    ...profile,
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

const WIKI_SOURCE_LIMIT = 35;

// These are the model's actual inputs, never a claim that it cited every
// supplied fact. Persist IDs and versions only, not a second copy of text.
function wikiSourceRows(db, uid, blocked, refs = null, room = "", ids = []) {
  const wanted = refs ? refs.map(r=>r.id) : ids;
  const restrict = (room ? " AND COALESCE(compressed_into,0)=0" : "")
    + (wanted.length ? " AND id IN (" + wanted.map(() => "?").join(",") + ")" : "");
  const rows = db.prepare(`
    SELECT id, scope, content, status, source, tier, said_at, created_at, speaker_qq,
           valid_from, valid_until, obsolete, superseded_by, about_name, history_json
    FROM accessible_facts
    WHERE obsolete=0 AND source!='diary' AND subject!='空间日记' AND status='fact' AND about_qq=?
      AND ${room ? "scope=?" : "(scope IN ('global', ?, ?) OR scope GLOB 'group:*')"} ${restrict}
    ORDER BY CASE WHEN source='deepseek-distill' THEN 1 ELSE 0 END,
             COALESCE(NULLIF(said_at,0),created_at) DESC,id DESC`);
  const result = [];
  const bot = String(loadConfig().botQQ || "");
  const scopes = room ? [room] : ["private:"+uid, "user:"+uid];
  for (const row of rowsOf(rows, uid, ...scopes, ...wanted)) {
    if (row.scope.startsWith("group:") && !/^group:\d{5,15}$/.test(row.scope)) continue;
    if (!isCurrentFact(row) || involvesBlockedUser(row, blocked) || hasSensitiveSecret(row.content)) continue;
    const revision = createHash("sha256").update(JSON.stringify([bot, uid, row])).digest("hex").slice(0,32);
    if (refs && !refs.some(r=>r.id === row.id && r.revision === revision)) continue;
    const {history_json, ...fact} = row;
    result.push({...fact, revision});
    if (result.length === WIKI_SOURCE_LIMIT) break;
  }
  return result;
}

// Apply the room boundary before the 35-row cap. Do not retroactively
// assert that the current candidates were the sources of an old card.
export function groupWikiFacts(db, uid, blocked, room, recalled = []) {
  if (!/^group:\d{5,15}$/.test(room) || blocked.has(uid)) return [];
  const facts = wikiSourceRows(db, uid, blocked, null, room);
  // Older, specifically recalled evidence can fall outside the compiler's
  // window. Check it with the very same scope and current-version predicates.
  if (recalled.length && facts.length === WIKI_SOURCE_LIMIT) {
    const have = new Set(facts.map(f=>f.id));
    const ids = recalled.filter(id=>Number.isSafeInteger(id) && id>0 && !have.has(id)).slice(0,20);
    if (ids.length) facts.push(...wikiSourceRows(db,uid,blocked,null,room,ids));
  }
  return facts;
}

function groupCardDigest(room, text, facts) {
  const source = facts.map(r=>[r.id,r.revision]);
  return createHash("sha256").update(JSON.stringify([room,text,source])).digest("hex").slice(0,32);
}

export function readGroupCard(db, uid, room, facts) {
  const p = db.prepare("SELECT wiki_card,wiki_sources_json FROM user_profiles WHERE user_id=?").get(uid);
  const text = String(p?.wiki_card || "");
  let refs;
  try { refs = JSON.parse(p?.wiki_sources_json); } catch {}
  const current = Boolean(text && facts.length && Array.isArray(refs) && refs.length===facts.length
    && refs[0]?.roomCard === groupCardDigest(room,text,facts)
    && refs.every((ref,i)=>ref.id===facts[i].id && ref.revision===facts[i].revision));
  return {text,current};
}

function wikiSourceDetails(uid, profile, blocked, cfg) {
  let refs = [];
  if (profile?.wiki_card) {
    try { refs = JSON.parse(profile.wiki_sources_json || "[]"); } catch {}
  }
  const compiled = Array.isArray(refs) && refs.length > 0 && refs.length <= WIKI_SOURCE_LIMIT
    && refs.every(r => Number.isSafeInteger(r?.id) && r.id > 0 && /^[a-f0-9]{32}$/.test(r.revision));
  const excluded = blocked.has(uid) || uid === String(cfg.botQQ || "")
    || (Array.isArray(cfg.ignoredBotIds) && cfg.ignoredBotIds.some(id => String(id).trim() === uid))
    || Number(profile?.is_automated) === 1 || /(?:^|\s|[,，/])(?:ai)?(?:机器人|bot)(?:$|\s|[,，/])/i.test(profile?.relationship || "");
  const sources = excluded ? [] : wikiSourceRows(getDb(), uid, blocked, compiled ? refs : null);
  return {
    wikiSourceMode: compiled ? "compiled" : "candidate",
    wikiSources: sources.map(({id,scope,content,source,tier,said_at,created_at,revision})=>({
      id, scope, content, displayText:stripLeadingMemoryTs(content), source, tier, said_at, created_at, revision,
    })),
  };
}

export function editWikiSource({qq, id, expectedRevision, content}, operation) {
  const uid = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(uid) || !Number.isSafeInteger(id) || id < 1 || !["update","supersede"].includes(operation))
    return {ok:false, reason:"invalid_source", message:"请选择有效的人物和记忆。"};
  const db = getDb();
  return inSavepoint(db,()=>{
    const blocked = getNoMemoryUserSet();
    if (blocked.has(uid)) return {ok:false, blocked:true, reason:"no_memory_user", message:"已开启不记忆，不能修改。"};
    const profile = db.prepare("SELECT * FROM user_profiles WHERE user_id=?").get(uid);
    const {wikiSources} = wikiSourceDetails(uid, profile, blocked, loadConfig());
    if (!wikiSources.some(m => m.id === id && m.revision === expectedRevision)) {
      return {ok:false, reason:"wiki_source_conflict", message:"这条记忆或其来源已变化，请刷新后重试。"};
    }
    if (operation === "supersede") return supersedeMemory(id);
    if (typeof content !== "string" || !content.trim() || hasSensitiveSecret(content) || looksLikeRuleMemory(content))
      return {ok:false, blocked:true, reason:"invalid_content", message:"请填写有效的事实，不能包含敏感信息或指令。"};
    return updateMemoryContent(id, content);
  });
}

function wikiDraftState(p) {
  return JSON.stringify([p.userId,p.wikiCard,p.wikiUpdatedAt,p.nickname,p.alias,p.birthday,
    p.memories.map(m=>m.revision)]);
}

export function saveUserWikiCard(userId, wikiCard, updatedAt = Date.now(), draft = null) {
  const uid = String(userId || "").trim();
  if (!/^\d{5,15}$/.test(uid)) return { ok: false, reason: "invalid_user" };
  if (isNoMemoryUser(uid)) return { ok: false, blocked: true, reason: "no_memory_user" };
  const cleanCard = String(wikiCard || "").replace(/\r\n/g, "\n").trim().slice(0, 600);
  const ts = Number(updatedAt) || Date.now();
  const db = getDb();
  return inSavepoint(db, () => {
    if (isNoMemoryUser(uid)) return { ok:false, blocked:true, reason:"no_memory_user" };
    let refs = [];
    if (draft) {
      // Recheck under the writer lock. A concurrent source edit, a new
      // candidate or another completed compilation supersedes this draft.
      const current = listWikiCompileCandidates({userId:uid,force:true})[0];
      if (!current || draft.version !== getForgetVersion() || wikiDraftState(current) !== wikiDraftState(draft.person))
        return {ok:false,reason:"wiki_source_conflict"};
      refs = current.memories.map(({id,revision})=>({id,revision}));
      if (refs.length && /^group:\d{5,15}$/.test(draft.room) && current.memories.every(m=>m.scope===draft.room))
        refs[0].roomCard = groupCardDigest(draft.room,cleanCard,refs);
    }
    db.prepare(`INSERT INTO user_profiles
      (user_id,nickname,impression,relationship,updated_at,wiki_card,wiki_updated_at,wiki_sources_json)
      VALUES (?, '', '', '', ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET wiki_card=excluded.wiki_card, wiki_updated_at=excluded.wiki_updated_at,
        wiki_sources_json=excluded.wiki_sources_json, updated_at=MAX(user_profiles.updated_at,excluded.updated_at)`)
      .run(uid,ts,cleanCard,ts,JSON.stringify(refs));
    profileChanged(db,uid);
    return { ok: true, userId: uid, wikiCard: cleanCard, wikiUpdatedAt: ts };
  });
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

  // Stream past unchanged, automated and out-of-scope profiles. Cap
  // actual compilation candidates, not the unfiltered aggregate.
  const rows = rowsOf(db.prepare(`
      SELECT m.about_qq AS uid, MAX(MAX(m.created_at,COALESCE(m.said_at,0))) AS latest_mem_at,
             COALESCE(p.is_automated,0) AS is_automated, COALESCE(p.wiki_updated_at,0) AS wiki_updated_at,
             p.wiki_sources_json AS source_refs
      FROM accessible_facts m LEFT JOIN user_profiles p ON p.user_id=m.about_qq
      WHERE m.obsolete=0 AND m.source!='diary' AND m.status='fact' AND m.about_qq!=''
        AND COALESCE(p.is_automated,0)=0 ${cleanUid ? "AND m.about_qq=?" : ""}
      GROUP BY m.about_qq HAVING COUNT(*) >= ?
      ORDER BY CASE WHEN m.about_qq=? THEN 0 ELSE 1 END,
               CASE WHEN COALESCE(p.wiki_updated_at,0)=0 THEN 0 ELSE 1 END,
               COUNT(*) DESC, latest_mem_at DESC, m.about_qq`),
      ...(cleanUid ? [cleanUid,1] : [safeMin]),cleanOwner);

  const out = [];
  for (const r of rows) {
    const uid = String(r.uid || "").trim();
    if (!/^\d{5,15}$/.test(uid)) continue;
    if (botQQ && uid === botQQ) continue;
    if (ignoredBots.has(uid)) continue;
    if (noMemSet.has(uid)) continue;
    const profile = getPromptProfile(uid);
    // Candidate text, including any prior card, must use the very same
    // access checks as normal conversation.
    for (const k of ["nickname","relationship","impression","alias","birthday","wiki_card"])
      r[k] = profile?.[k] || "";
    if (!r.wiki_card) r.wiki_updated_at = 0;
    if (Number(r.is_automated) === 1 || /(?:^|\s|[,，/])(?:ai)?(?:机器人|bot)(?:$|\s|[,，/])/i.test(String(r.relationship || ""))) continue;
    const latestMemAt = Number(r.latest_mem_at) || 0;
    const wikiUpdatedAt = Number(r.wiki_updated_at) || 0;
    // A newly accessible source can predate the card by both timestamps.
    // Only compare against a verified draft, never assume legacy provenance.
    let refs;
    try { refs = JSON.parse(r.source_refs || "[]"); } catch {}
    const authored = Array.isArray(refs) && refs.length>0 && refs.length<=WIKI_SOURCE_LIMIT;
    if (!force && !cleanUid && wikiUpdatedAt>0 && !authored && latestMemAt<=wikiUpdatedAt) continue;
    // Limit the usable sources. Expired entries, work conversations and a
    // different person's private chat must neither contribute nor crowd out
    // older valid evidence for this card.
    const mems = wikiSourceRows(db,uid,noMemSet);
    if (!mems.length || (!cleanUid && mems.length < safeMin)) continue;
    if (!force && !cleanUid && wikiUpdatedAt>0) {
      const changed = authored
        ? refs.length!==mems.length || mems.some(m=>!refs.some(ref=>ref?.id===m.id && ref.revision===m.revision))
        : mems.some(m=>Math.max(m.created_at,m.said_at || 0)>wikiUpdatedAt);
      if (!changed) continue;
    }
    out.push({
      userId: uid,
      nickname: String(r.nickname || mems.find(m=>m.about_name)?.about_name || uid).trim(),
      relationship: String(r.relationship || "").trim(),
      alias: String(r.alias || "").trim(),
      birthday: String(r.birthday || "").trim(),
      impression: String(r.impression || "").trim(),
      wikiCard: String(r.wiki_card || "").trim(),
      wikiUpdatedAt,
      memCount: mems.length,
      memories: mems,
    });
    if (out.length >= safeMax) break;
  }
  return out;
}

function parseRecord(json) {
  try {
    const value = JSON.parse(json);
    if (value && typeof value==="object" && !Array.isArray(value)) return value;
  } catch {}
  return {};
}

function combineImpressions(previous, next) {
  const prev = String(previous || "").trim();
  const extra = String(next || "").trim();
  if (!extra || prev.includes(extra)) return prev;
  if (!prev || extra.includes(prev) || hasSensitiveSecret(prev) || looksLikeRuleMemory(prev)) return extra;
  // Multiple hobbies can be true at once. Replace only an exclusive field.
  const field = singleFactKey(extra);
  const kept = prev.split(/[；。\n]/).filter(x=>x && (!field || singleFactKey(x)!==field));
  while (kept.length && kept.join("；").length + extra.length + 1 > 160) kept.shift();
  return [...kept,extra].join("；");
}

function profileChanged(db,uid) {
  const rooms = db.prepare(`SELECT DISTINCT chat_key FROM chat_log WHERE sender_id=? AND is_bot=0 AND chat_key GLOB 'group:*'
    UNION SELECT scope FROM memories WHERE about_qq=? AND scope GLOB 'group:*' AND obsolete=0`).all(uid,uid);
  const changed = new Map([["private:"+uid,[[0,uid]]]]);
  for (const {chat_key} of rooms) if (memoryScopeAllowed(chat_key)) changed.set(chat_key,[[0,uid]]);
  markDataChanged(db,changed);
}

export function saveUserProfile(input) {
  return inSavepoint(getDb(), () => writeUserProfile(input));
}

function writeUserProfile({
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
  if (isNoMemoryUser(cleanId)) return { ok: false, blocked: true, reason: "no_memory_user" };
  // Owner edits can only be changed/unlocked by savePersonaPerson. Protect
  // both the value and its supporting evidence, including bulk replacements.
  const previous = db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(cleanId);
  const manual = new Set(parseStringArr(previous?.owner_fields_json));
  if (manual.has("nickname")) nickname = previous.nickname;
  if (manual.has("impression")) impression = previous.impression;
  if (manual.has("relationship")) relationship = previous.relationship;
  if (manual.has("alias")) alias = previous.alias;
  if (manual.has("style")) style = previous.style;
  if (manual.has("persona")) persona = previous.persona;
  if (manual.has("handle")) handle = previous.handle;
  if (manual.has("birthday")) birthday = previous.birthday;
  if (manual.has("like_status")) likeStatus = previous.like_status;
  if (manual.has("is_automated")) isAutomated = previous.is_automated;
  const autoInt = isAutomated === null || isAutomated === undefined ? -1 : (isAutomated ? 1 : 0);
  const rawBd = String(birthday || "").trim();
  const cleanBd = rawBd ? monthDay(rawBd) : "";
  if (rawBd && !cleanBd) {
    throw new Error("Invalid birthday format (expected MM-DD)");
  }
  if (typeof evidence==="string") evidence = parseRecord(evidence);
  const prior = parseRecord(previous?.evidence_json);
  const merged = overwrite ? {} : { ...prior };
  for (const k of manual) if (Object.hasOwn(prior,k)) merged[k] = prior[k];
  for (const [k,v] of Object.entries(evidence || {})) {
    if (!manual.has(k) && v && typeof v==="object" && !k.startsWith("_")) merged[k]=v;
  }
  if (!manual.has("impression") && impression && !overwrite && evidence?.impression?.logId) {
    // A suppressed summary is not an empty original. Keep it intact. Only
    // independently attributable snippets can cross a mixed-source boundary.
    const parts = Array.isArray(prior._parts) ? prior._parts : [prior.impression].filter(Boolean);
    const latest = evidence.impression;
    merged._parts = [...parts.filter(p=>p?.logId && p.logId!==latest.logId),latest].slice(-12);
    if (previous?.impression && mixedProfileEvidence(db,cleanId)) {
      impression = previous.impression;
      merged._overlay = true;
    } else {
      impression = (prior._overlay ? merged._parts : [latest])
        .reduce((text,p)=>combineImpressions(text,p.text),previous?.impression || "");
      delete merged._overlay;
    }
  } else if (!manual.has("impression") && (impression || overwrite)) {
    delete merged._parts;
    delete merged._overlay;
    if (!evidence?.impression) delete merged.impression;
  }
  if (evidence && previous?.nickname && !manual.has("nickname") && !overwrite && mixedProfileEvidence(db,cleanId))
    nickname=previous.nickname;
  const evidenceStr = Object.keys(merged).length || previous?.evidence_json ? JSON.stringify(merged) : "";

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
  const row = db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(cleanId);
  const identity = ["nickname","alias","relationship","is_automated"];
  const changed = k=>String(row[k] || "")!==String(previous?.[k] || "");
  if ([...identity,"impression","birthday","style","handle","persona","evidence_json"].some(changed))
    profileChanged(db,cleanId);
  if (previous && !evidence && identity.some(changed)) retireGroupIdentity(db,cleanId);
  return enrichProfileRow(row, now);
}

export function getUserProfile(userId) {
  if (isNoMemoryUser(userId)) return null;
  const db = getDb();
  const row = db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(String(userId || "").trim()) || null;
  return enrichProfileRow(row);
}

// Administrative profile inspection stays separate from model access.
export function getPromptProfile(userId,{includeWikiSources=false}={}) {
  const uid = String(userId || "").trim();
  const db = getDb();
  if (!uid || !memoryUserAllowed(uid)) return null;
  // Read the original refs. The administrative view intentionally omits them.
  const raw = db.prepare("SELECT * FROM user_profiles WHERE user_id=?").get(uid);
  if (!raw) return null;
  const mixed = mixedProfileEvidence(db, uid);
  const cfg = loadConfig();
  const manual = new Set(parseStringArr(raw.owner_fields_json));
  const ev = parseRecord(raw.evidence_json);
  const result = {user_id:uid, is_automated:raw.is_automated, wiki_card:"", impression:""};
  let refs;
  try { refs=JSON.parse(raw.wiki_sources_json || "[]"); } catch {}
  if (raw.wiki_card && Array.isArray(refs) && !hasSensitiveSecret(raw.wiki_card)) {
    const compiled = refs.length && refs.length<=WIKI_SOURCE_LIMIT
      && wikiSourceDetails(uid,raw,getNoMemoryUserSet(),cfg);
    if ((!mixed && refs.length===0) || (compiled?.wikiSourceMode==="compiled" && compiled.wikiSources.length===refs.length))
      result.wiki_card = raw.wiki_card;
    if (includeWikiSources && result.wiki_card && compiled?.wikiSourceMode==="compiled")
      result.wikiSources=compiled.wikiSources;
  }
  const proof = db.prepare(`SELECT l.text FROM memory_chat_log l
    WHERE l.id=? AND l.chat_key=? AND l.sender_id=? AND l.is_bot=0 AND
      (l.bot_id=? OR (l.bot_id='' AND ? AND NOT EXISTS (
        SELECT 1 FROM main.chat_log p WHERE p.chat_key=l.chat_key AND p.bot_id<>'' AND p.bot_id<>?)))`);
  const verified = p => {
    if (!p || !Number.isSafeInteger(p.logId) || p.speaker!==uid || !p.text || !p.quote ||
        !/^(?:group|private):\d+$/.test(p.chatKey) || !memoryScopeAllowed(p.chatKey)
        || hasSensitiveSecret(p.text) || hasSensitiveSecret(p.quote) || looksLikeRuleMemory(p.text)) return false;
    const row=proof.get(p.logId,p.chatKey,uid,...activeLedger(cfg),String(cfg.botQQ || ""));
    const clean = x=>String(x).replace(/[\s\p{P}\p{S}]+/gu,"");
    return Boolean(row && clean(p.quote) && clean(row.text).includes(clean(p.quote)));
  };
  for (const k of ["nickname","relationship","alias","birthday","style","handle","persona","impression"]) {
    const text = String(raw[k] || "");
    if (!text || hasSensitiveSecret(text)) continue;
    if (!mixed || manual.has(k) || (k!=="impression" && ev[k]?.text===text && verified(ev[k])))
      result[k]=text;
  }
  if (raw.impression && !manual.has("impression") && (mixed || ev._overlay)) {
    const parts = Array.isArray(ev._parts) ? ev._parts : [ev.impression];
    for (const p of parts) if (verified(p)) result.impression=combineImpressions(result.impression,p.text);
  }
  return result;
}

export function deleteUserProfile(userId) {
  const cleanId = String(userId || "").trim();
  if (!cleanId) throw new Error("userId is required");
  const db = getDb();
  const res = inSavepoint(db, () => {
    const result = db.prepare("DELETE FROM user_profiles WHERE user_id = ?").run(cleanId);
    if (result.changes) retireGroupIdentity(db,cleanId);
    return result;
  });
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
  const mScope = cleanScope.match(/^(?:user|private):(\d+)(?::work)?$/);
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

export function saveMemory(input) {
  return inSavepoint(getDb(), () => saveMemoryLocked(input));
}

function saveMemoryLocked({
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
  if ((!isOwner || !["panel","command","tool"].includes(source)) && looksLikeRuleMemory(baseContent) && !simpleAliasRequest(baseContent)) {
    return { ok: false, blocked: true, reason: "规则或指令类内容不会写入长期记忆" };
  }
  if (isSelfMemoryCandidate({ scope, subject, content: baseContent, aboutQQ, aboutName })) {
    return { ok: false, blocked: true, reason: "不会为机器人自身写入长期记忆" };
  }
  const cleanScope = String(scope || "global").trim();
  getDb();
  if (!memoryScopeAllowed(cleanScope)) return {ok:false,blocked:true,reason:"inactive_scope"};
  const mScope = cleanScope.match(/^(?:user|private):(\d+)(?::work)?$/);
  const targetQQ = String(aboutQQ || (mScope ? mScope[1] : "")).trim();
  if ([targetQQ, mScope?.[1], speakerQQ].some(uid => uid && isNoMemoryUser(uid))) {
    return { ok: false, blocked: true, reason: `用户 ${targetQQ} 已开启「不再记住」` };
  }

  const db = getDb();
  const now = Date.now();
  const safeImp = Math.max(1, Math.min(5, Number(importance) || 3));
  let resolvedTier = tier !== null && tier !== undefined && isFactTier(tier)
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

  // A clear first-hand correction of a single-valued fact keeps its identity,
  // tier and audit trail. Ambiguous statements and multi-valued preferences
  // remain independent until an explicit edit or distillation resolves them.
  const field = singleFactKey(baseContent);
  const firstHand = speakerQQ ? String(speakerQQ) === targetQQ
    : (source === "tool" && isOwner) || source === "command" || (source === "inline" && scopePeer(cleanScope) === targetQQ);
  if (firstHand && targetQQ && cleanStatus==="fact" && !cleanValidFrom && !cleanValidUntil
    && !cleanFollowUpAt && !["command","panel","tool","diary"].includes(source)
    && !/今天|明天|这次|最近|临时|暂时|以前|计划|打算|假如|如果|也许|好像|[?？]/.test(baseContent)
    && /过敏|长期|一直喜欢|平时喜欢|常住|生日是|从来不吃|忌口|乳糖不耐/.test(baseContent)) {
    resolvedTier = strongerTier(resolvedTier, /过敏|乳糖不耐|忌口|生日是/.test(baseContent) ? 3 : 2);
  }
  if (field && firstHand && targetQQ && cleanStatus === "fact" && !cleanValidFrom && !cleanValidUntil
      && /现在|目前|已经|现居|搬到|搬去|改成|改叫|更正|改为|以后叫我/.test(baseContent)) {
    const sameField = db.prepare(`SELECT * FROM accessible_facts WHERE scope=? AND about_qq=?
        AND obsolete=0 AND status='fact' AND source!='diary' ORDER BY said_at DESC,id DESC`).all(cleanScope, targetQQ);
    for (const prior of sameField) {
      if (singleFactKey(prior.content) !== field || !isCurrentFact(prior,now)) continue;
      if (stripLeadingMemoryTs(prior.content) === baseContent) break;
      const explicit = source === "command" || source === "panel" || (source === "tool" && isOwner);
      if (!explicit && (prior.source === "command" || prior.source === "panel" || prior.tier === 0)) {
        return {ok:false,blocked:true,reason:"protected_fact",id:prior.id};
      }
      return reviseMemory(prior.id,{
        maintenance:!explicit, content:baseContent, tier:resolvedTier, importance:Math.max(safeImp,prior.importance),
        speakerQQ, saidAt:cleanSaidAt, quote:cleanQuote, validFrom:"",validUntil:"",
        ...(cleanFollowUpAt ? {followUpAt:cleanFollowUpAt,followUpQuestion:cleanFollowUpQ} : {followUp:null}),
      });
    }
  }

  // Match only the same provenance and validity window. An archived remark,
  // someone else's report or a different appointment cannot refresh this one.
  const candidates = db.prepare(`SELECT * FROM accessible_facts WHERE obsolete=0 AND scope=? AND about_qq=?
    AND status=? AND valid_from=? AND valid_until=? AND source!='diary' AND memory_scope=?
    AND (speaker_qq=? OR (about_qq<>'' AND (speaker_qq='' OR speaker_qq=about_qq) AND (?='' OR ?=about_qq)))
    ORDER BY last_accessed_at DESC,id DESC`);
  const who = String(speakerQQ || "").trim();
  let dup;
  if (source !== "diary") {
    for (const prior of rowsOf(candidates,cleanScope,targetQQ,cleanStatus,cleanValidFrom,cleanValidUntil,
        cleanMemScope,who,who,who)) {
      if (!targetQQ && prior.subject !== String(subject || "").trim()) continue;
      if (sameFact(prior.content,baseContent)) { dup=prior; break; }
    }
  }
  if (dup) {
    const explicit = ["panel","command"].includes(source) || (source === "tool" && isOwner);
    const protectedFact = !explicit && (dup.tier === 0 || ["command","panel"].includes(dup.source));
    const prev = stripLeadingMemoryTs(dup.content);
    if (!protectedFact && cleanSaidAt>=Number(dup.said_at || 0)) {
      const changed = prev !== baseContent;
      const hist = parseHistoryArr(dup.history_json);
      if (changed && hist.at(-1)?.content !== prev) hist.push({at:now,content:prev});
      const stamped = hasLeadingTs ? rawContent : `[${formatMemoryTimestamp(cleanSaidAt)}] ${baseContent}`;
      const follow = cleanFollowUpAt>0 && (!dup.follow_up_at || dup.follow_up_done);
      db.prepare(`UPDATE memories SET content=?,tier=?,importance=?,history_json=?,
        access_count=access_count+CASE WHEN status='joke' THEN 0 ELSE 1 END,last_accessed_at=?,
        follow_up_at=?,follow_up_question=?,follow_up_done=?,said_at=?,quote=?,source=?
        WHERE id=?`).run(changed ? stamped : dup.content,strongerTier(dup.tier,resolvedTier),
          Math.max(dup.importance,safeImp),JSON.stringify(hist.slice(-10)),now,
          follow?cleanFollowUpAt:dup.follow_up_at,follow?cleanFollowUpQ:dup.follow_up_question,
          follow?0:dup.follow_up_done,changed?cleanSaidAt:dup.said_at,changed?cleanQuote:dup.quote,
          ["command","panel"].includes(source) ? source : dup.source,dup.id);
      if (changed) {
        db.prepare("UPDATE memories SET embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=?").run(dup.id);
        retireDerivedFacts(db,[dup]);
        if (explicit) bumpMemoryVersion(db);
        queueMicrotask(()=>embedMemoryRowById(dup.id).catch(()=>{}));
      }
    }
    const updated = db.prepare("SELECT * FROM memories WHERE id=?").get(dup.id);
    return { ...enrichMemoryRow(updated,now), deduplicated:true };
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

// Cache only vectors, never free-form profile text, scores or eligibility.
// SQLite data_version detects other processes. The TEMP revision detects
// same-connection edits (including imports) without flushing on every hit.
let vectorCache = { version:"", bytes:0, batches:new Map() };
const VECTOR_CACHE_LIMIT = 2 * 1024 * 1024;
function installVectorRevision(db) {
  db.exec(`CREATE TEMP TABLE memory_vector_revision (version INTEGER NOT NULL);
    INSERT INTO memory_vector_revision VALUES(0);
    CREATE TEMP TRIGGER vector_insert AFTER INSERT ON main.memories
      WHEN NEW.embedding IS NOT NULL BEGIN UPDATE memory_vector_revision SET version=version+1; END;
    CREATE TEMP TRIGGER vector_update AFTER UPDATE OF embedding,embedding_model,embedding_dim,
      obsolete,scope,about_qq,speaker_qq,source,content ON main.memories
      WHEN OLD.embedding IS NOT NULL OR NEW.embedding IS NOT NULL
      BEGIN UPDATE memory_vector_revision SET version=version+1; END;
    CREATE TEMP TRIGGER vector_delete AFTER DELETE ON main.memories
      WHEN OLD.embedding IS NOT NULL BEGIN UPDATE memory_vector_revision SET version=version+1; END;`);
}

function* scopedVectors(db,scopes,status,includeObsolete,excludeDiary) {
  const ver = () => [db.prepare("PRAGMA data_version").get().data_version,
    db.prepare("SELECT version FROM memory_vector_revision").get().version,accessEpoch()].join(":");
  const before = ver();
  if (vectorCache.version!==before) vectorCache={version:before,bytes:0,batches:new Map()};
  const key = JSON.stringify([[...new Set(scopes)].sort(),status.modelKey,status.dim,includeObsolete,excludeDiary]);
  const cached = vectorCache.batches.get(key);
  const batch = new Map();
  let bytes = 0;
  const sql = `SELECT ${MEM_SELECT_COLS}${cached ? "" : ",embedding"} FROM accessible_facts
    WHERE scope IN (${scopes.map(()=>"?").join(",")}) ${includeObsolete?"":"AND obsolete=0"}
      ${excludeDiary?"AND source!='diary' AND subject!='空间日记'":""}
      AND embedding_model=? AND embedding_dim=? AND LENGTH(embedding)=?`;
  for (const row of rowsOf(db.prepare(sql),...scopes,status.modelKey,status.dim,status.dim*4)) {
    const vec = cached ? cached.vectors.get(row.id) : bufferToFloat32(row.embedding);
    if (!vec || (!cached && !validVector(vec,status,false))) continue;
    if (!cached) {
      bytes += vec.byteLength+64;
      if (bytes<=VECTOR_CACHE_LIMIT) batch.set(row.id,vec);
      delete row.embedding;
    }
    yield [row,vec];
  }
  if (cached || !bytes || bytes>VECTOR_CACHE_LIMIT || before!==ver()) return;
  while (vectorCache.bytes+bytes>VECTOR_CACHE_LIMIT || vectorCache.batches.size>=8) {
    const first = vectorCache.batches.keys().next().value;
    vectorCache.bytes -= vectorCache.batches.get(first).bytes;
    vectorCache.batches.delete(first);
  }
  vectorCache.batches.set(key,{bytes,vectors:batch});
  vectorCache.bytes += bytes;
}

function validVector(vec, status, verifyModel = true) {
  return Boolean(status?.ready && status.modelKey && vec?.length > 0 && vec.length === Number(status.dim)
    && (!verifyModel || vec.modelKey === status.modelKey) && vec.every(Number.isFinite));
}

// Inference can wait for the shared worker. Do not hold a SQLite writer
// lock across it. Validate again when committing at most eight results.
async function computeEmbedding(row,status) {
  const text = [row.subject,stripLeadingMemoryTs(row.content || "")].filter(Boolean).join(" ").trim();
  if (!text || hasSensitiveSecret(text)) return null;
  const vec = await embedLocalText(text,{kind:"passage"});
  return validVector(vec,status) ? {row,bytes:float32ToBuffer(vec)} : null;
}

function commitEmbeddings(db,items,status) {
  if (!items.length) return 0;
  return inSavepoint(db,()=>{
    refreshMemoryAccess(db);
    const current=getLocalVectorStatus();
    if (!current.ready || current.modelKey!==status.modelKey || current.dim!==status.dim) return 0;
    const update=db.prepare(`UPDATE memories SET embedding=?,embedding_model=?,embedding_dim=?
      WHERE id=? AND obsolete=0 AND subject=? AND content=? AND source!='diary'
        AND memory_allowed(scope,about_qq,speaker_qq) AND memory_safe(subject,content,quote,about_name)`);
    let count=0;
    for (const {row,bytes} of items)
      count+=Number(update.run(bytes,status.modelKey,status.dim,row.id,row.subject,row.content).changes);
    return count;
  });
}

export async function embedMemoryRowById(id) {
  const db = getDb();
  // Capture the requested body before any asynchronous operation.
  const row = db.prepare("SELECT id,subject,content FROM accessible_facts WHERE id=? AND obsolete=0 AND source!='diary'").get(Number(id));
  if (!row) return false;
  const current = getLocalVectorStatus();
  const status = current.pending ? await getReadyVectorStatus() : current;
  if (!status?.ready || !status.modelKey) return false;
  const item=await computeEmbedding(row,status);
  return Boolean(item && commitEmbeddings(db,[item],status));
}

export async function syncPendingMemoryEmbeddings(maxBatch = 30) {
  const status = await getReadyVectorStatus();
  if (!status?.ready || !status.modelKey || !status.dim) return {ok:false,synced:0,reason:status?.reason || "unverified_model"};
  const db = getDb();
  const safeBatch = Math.max(1,Math.min(2000,Math.trunc(Number(maxBatch) || 30)));
  const where = `FROM accessible_facts WHERE obsolete=0 AND source!='diary'
    AND (embedding IS NULL OR embedding_model!=? OR embedding_dim!=? OR LENGTH(embedding)!=?)`;
  const args = [status.modelKey, status.dim, status.dim*4];
  const rows = db.prepare("SELECT id,subject,content "+where+" ORDER BY id DESC LIMIT ?").all(...args,safeBatch);
  let synced = 0;
  for (let at=0; at<rows.length; at+=8) {
    const batch = rows.slice(at,at+8);
    const results = await Promise.allSettled(batch.map(r=>computeEmbedding(r,status)));
    synced += commitEmbeddings(db,results.filter(r=>r.status==="fulfilled" && r.value).map(r=>r.value),status);
    if (results.every(r=>r.status==="rejected")) break;
  }
  const remaining = db.prepare("SELECT COUNT(*) AS n "+where).get(...args).n;
  return {ok:true,synced,remaining,expectedDim:status.dim};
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

export function touchMemories(ids, options) {
  return inSavepoint(getDb(), () => touchMemoriesLocked(ids, options));
}

function touchMemoriesLocked(ids = [], { incomingText = "", assocHits = [], semanticIds = [] } = {}) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
  if (cleanIds.length === 0) return 0;
  const db = getDb();
  const cfg = loadConfig();
  const growEnabled = cfg?.memoryTierGrowEnabled !== false;
  const now = Date.now();
  const today = getShanghaiDayKey(now);
  const incoming = String(incomingText || "").trim();
  const semantic = new Set(Array.isArray(semanticIds) ? semanticIds.map(Number) : []);
  // Display activity, including a joke cooldown or an association walk, is
  // independent of a confirmed recall. Only the latter resets the ageing clock.
  const sel = db.prepare(`SELECT id,subject,content,status,tier,hit_days,last_hit_day,tier_since,
    created_at,valid_from,valid_until,obsolete,superseded_by FROM accessible_facts WHERE id=? AND obsolete=0`);
  const shown = db.prepare(`UPDATE memories SET last_shown_at=?,
    access_count=access_count+CASE WHEN status='joke' THEN 0 ELSE 1 END WHERE id=?`);
  const hit = db.prepare(`UPDATE memories SET access_count=access_count+1,last_accessed_at=?,last_shown_at=?,
    hit_days=?,last_hit_day=?,tier=?,tier_since=? WHERE id=?`);
  let touched=0;
  for (const id of cleanIds) {
    const row = sel.get(id);
    if (!row || !isCurrentFact(row,now)) continue;
    touched++;
    const relevant = row.status !== "joke" && (semantic.has(id)
      || (incoming && strongRecallOverlap(incoming, stripLeadingMemoryTs(row.content), row.subject)));
    if (!relevant) {
      shown.run(now,id);
      continue;
    }
    const newDay = String(row.last_hit_day || "") !== today;
    const nextHits = (Number(row.hit_days) || 0) + Number(newDay);
    const growth = newDay && growEnabled && !row.valid_until
      ? applyGrowTier(row.tier, nextHits, row.tier_since, row.created_at, now)
      : {tier:Number(row.tier),grew:false};
    const since = growth.grew ? now : (Number(row.tier_since) || Number(row.created_at) || now);
    hit.run(now,now,nextHits,today,growth.tier,since,id);
  }
  if (Array.isArray(assocHits) && assocHits.length > 0) {
    bumpAssocWalks(db, assocHits.map((h) => ({ from: h.via, to: h.id })));
  }
  return touched;
}

export function isCurrentFact(row, now = Date.now()) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.superseded_by) > 0) return false;
  if (row.valid_until && isValidityExpired(row.valid_until, now)) return false;
  if (row.valid_from) {
    const vf = parseValidityDateToMs(row.valid_from, now, false);
    if (vf && vf > now) return false;
  }
  return true;
}

function computeBm25Scores(rows, queryTokens, stats) {
  if (!rows.length || !queryTokens.length) return new Map();
  const uniqueQ = [...new Set(queryTokens)];
  const docs = rows.map((r) => tokenize(`${r.subject || ""} ${stripLeadingMemoryTs(r.content || "")}`));
  const docCount = Math.max(docs.length,Number(stats?.total)||0);
  const avgLen = Math.max(1, docs.reduce((s, d) => s + d.length, 0) / docs.length);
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
      const n = Math.min(docCount,Math.max(df.get(q)||0,stats?.df?.get(q)||0));
      const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * tokens.length) / avgLen)));
    }
    if (score > 0) scores.set(rows[i].id, score);
  }
  return scores;
}

const MEM_SELECT_COLS = `id, scope, subject, content, importance, access_count, last_accessed_at, last_shown_at, created_at, tier, about_qq, about_name, source, tags,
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
  const single = singleRecallTerm(query);
  if (single) return stripLeadingMemoryTs(row?.content).includes(single);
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
  participantIds = [],
  period = "",
  includeAssoc = false,
  assocLimit = 2,
  assocHops = 2,
  minSimilarity = 0.66,
  requireSemanticOrNonNameBm25 = false,
  logRecall = false,
  allowUnscoped = false,
  whereKey = "",
  touch = true,
} = {}) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  // The administrative panel opts in at its own boundary. For ordinary
  // chat, refuse an unknown caller and intersect requested scopes locally.
  if (whereKey || allowUnscoped!==true) {
    if (typeof whereKey!=="string" || !/^(?:group|private):\d{5,15}$/.test(whereKey)) return [];
    getDb();
    if (!memoryScopeAllowed(whereKey)) return [];
    const room = whereKey.startsWith("group:");
    const cfg = loadConfig();
    const peer = scopePeer(whereKey);
    if (!room && peer!==String(cfg.ownerQQ || "") && !cfg.allowPrivateNonOwner) return [];
    if (room && cfg.ownerQQ) excludeAbout=[...(Array.isArray(excludeAbout)?excludeAbout:[]),String(cfg.ownerQQ)];
    const allowed = new Set(["global",whereKey,...(room?[]:["user:"+peer])]);
    allowedScopes = (Array.isArray(allowedScopes)?allowedScopes:[]).filter(scope=>allowed.has(scope));
    if (!allowedScopes.length) return [];
  }
  const kwRows = searchMemories({
    query,
    allowedScopes,
    limit: Math.max(safeLimit, 20),
    includeObsolete,
    strictMatch,
    excludeDiary,
    excludeAbout,
    participantIds, whereKey,
    period,
    touch: false,
  });
  // A non-strict search may return a recency fallback *instead* of hits.
  // Keep it for an empty result only. It has no BM25 rank to contribute.
  const recentFallback = kwRows.length > 0 && kwRows.every(r => r._why?.includes("recent"));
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

  const plan = recallPlan({query:cleanQuery, participantIds, whereKey, noMemSet, excludeSet, win, now, includeObsolete, excludeDiary});
  const readVersion = whereKey ? () => getChatRevision(whereKey) : getForgetVersion;
  const dataEpoch = getAppMeta("memory_maintenance_epoch");
  const version = readVersion();
  let fused = [];
  let vecFused = false, vectorStatus;
  const usedVec = cleanQuery && !singleRecallTerm(cleanQuery) && !hasSensitiveSecret(cleanQuery);
  if (usedVec) {
    try {
      const current = getLocalVectorStatus();
      const status = current.pending ? await getReadyVectorStatus() : current;
      const qVec = status?.ready && status.modelKey ? await embedLocalText(cleanQuery,{kind:"query"}) : null;
      if (validVector(qVec,status)) {
        if (readVersion() !== version) return [];
        vectorStatus=status;
        const candidates = scopedVectors(db,scopes,status,includeObsolete,excludeDiary);
        const vecList = [];
        const top = Math.max(safeLimit, 20);
        for (const [c,vec] of candidates) {
          if (!plan.eligible(c)) continue;
          const sim = cosineSimilarity(qVec, vec);
          if (!Number.isFinite(sim) || sim < minSimilarity || (vecList.length >= top && sim <= vecList.at(-1).sim)) continue;
          const sig = plan.signals(c);
          if (!plan.relevant(c,sig)) continue;
          const row = enrichMemoryRow({ ...c, embedding: undefined }, now);
          vecList.push({ row: { ...row, _fields:sig.hits, _target:sig.target, _key:sig.key, _named:sig.named }, sim });
          vecList.sort((a,b) => b.sim-a.sim);
          if (vecList.length > top) vecList.pop();
        }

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
        if (!recentFallback) kwRows.forEach((r, idx) => addRank(r, idx + 1, "bm25", r._bm25 || r._score || 0));
        vecList.slice(0, Math.max(safeLimit, 20)).forEach((item, idx) => addRank(item.row, idx + 1, "vec", item.sim));

        fused = [...rrf.values()]
          .filter((item) => {
            if (!requireSemanticOrNonNameBm25) return true;
            // Pass if vector similarity passed threshold, OR BM25 matched non-name substantive terms
            if (item.vecSim >= minSimilarity) return true;
            if ((plan.isQuestion && item.row._fields?.length) || hasNonNameSubstantiveOverlap(cleanQuery, item.row)) return true;
            return false;
          })
          .map((item) => {
            const isJoke = String(item.row.status || "") === "joke";
            const ret = isJoke ? 0 : retentionOf(item.row, now);
            const imp = (Number(item.row.importance) || 3) / 5;
            const permBonus = isPermanentTier(item.row.tier) ? 0.0008 : 0;
            // Anti-meme-spam cooldown: dampen joke memories recalled within the past 30 minutes
            const lastDisplay = item.row.last_shown_at || item.row.last_accessed_at;
            const recentlyRecalledJoke = isJoke && lastDisplay && (now - Number(lastDisplay) < 30 * 60 * 1000);
            const jokePenalty = recentlyRecalledJoke ? -0.015 : 0;
            const total = item.score + ret * 0.0008 + imp * 0.0006 + permBonus + jokePenalty
              + Math.min(3,item.row._fields?.length || 0) * 0.003 + (item.row._named ? 0.005 : 0);
            return { ...item.row, _score: Number(total.toFixed(5)), _why: item.why, _vecSim: item.vecSim };
          })
          .sort((a, b) => b._score - a._score);
        vecFused = true;
      }
    } catch { fused=[]; vecFused=false; }
  }

  if (!fused.length && kwRows.length > 0 && (!vecFused || recentFallback)) {
    fused = kwRows
      .filter((r) => !requireSemanticOrNonNameBm25 || (plan.isQuestion && r._fields?.length) || hasNonNameSubstantiveOverlap(cleanQuery, r))
      .slice(0, safeLimit)
      .map((r) => ({
        ...r,
        _score: Number((Number(r._score) || 0).toFixed(5)),
        _why: Array.isArray(r._why) ? r._why : ["bm25"],
      }));
  }

  if (readVersion() !== version) return [];
  // Keyword candidates can predate an async embedding query. Recheck only
  // affected rows if maintenance ran meanwhile, never abort unrelated chats.
  if (dataEpoch !== getAppMeta("memory_maintenance_epoch")) {
    const same = db.prepare(`SELECT 1 FROM accessible_facts WHERE id=? AND content=? AND obsolete=?
      AND status=? AND valid_from=? AND valid_until=?`);
    fused = fused.filter(r=>same.get(r.id,r.content,r.obsolete || 0,r.status,r.valid_from || "",r.valid_until || ""));
  }
  fused = selectEvidence(fused, plan, safeLimit, {historical:Boolean(win || includeObsolete)});
  // Multi-hop privacy-bucketed vector association spreading activation
  const cfg = loadConfig();
  const extraLimit = includeAssoc && vecFused && cfg?.assocEnabled !== false ? Math.max(0, Math.min(6, Number(assocLimit) || 0)) : 0;
  const hops = Math.max(1, Math.min(2, Number(assocHops) || 2));
  const finalRows = [...fused];
  if (extraLimit > 0 && fused.length > 0) {
    try {
      const seen = new Set(fused.map((r) => r.id));
      const seeds = fused.slice(0, 6).map((r) => r.id);
      const edgeMap1 = getMemoryAssocEdges(db, seeds,vectorStatus);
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
        const edgeMap2 = getMemoryAssocEdges(db, hop1Ids,vectorStatus);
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
          .prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE id IN (${ph})`)
          .all(...rankedAssoc.map(([id]) => id));
        const rowMap = new Map(assocRows.map((r) => [r.id, r]));
        let added = 0;
        for (const [id, meta] of rankedAssoc) {
          if (added >= extraLimit) break;
          const row = rowMap.get(id);
          if (!row) continue;
          if (!scopeSet.has(String(row.scope || ""))) continue;
          if (!plan.eligible(row)) continue;
          const sig = plan.signals(row);
          if (!plan.relevant(row,sig)) continue;
          if (plan.isQuestion && !sig.hits.length && !hasNonNameSubstantiveOverlap(cleanQuery,row)) continue;
          if (sig.key && finalRows.some(r => r._target === sig.target && r._key === sig.key)) continue;
          finalRows.push({
            ...enrichMemoryRow(row, now),
            _target:sig.target, _key:sig.key, _fields:sig.hits,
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
      semanticIds: finalRows.filter(r=>!r.assocHop && r._vecSim>=Math.max(0.68,minSimilarity)).map(r=>r.id),
      assocHits: finalRows.filter((r) => r.assocHop && r.assocOf).map((r) => ({ via: r.assocOf, id: r.id })),
    });
  }
  return finalRows;
}

export function supersedeMemory(id, supersededBy, options) {
  return inSavepoint(getDb(), () => supersedeMemoryLocked(id, supersededBy, options));
}

function supersedeMemoryLocked(id, supersededBy = 0, { allowedScope = "", protectPermanent = false, compressedInto = null, maintenance = false } = {}) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  if (!cur) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  if (allowedScope && String(cur.scope || "") !== String(allowedScope)) {
    return { ok: false, id: numId, blocked: true, reason: "scope_mismatch" };
  }
  if (maintenance && (cur.obsolete || involvesBlockedUser(cur,getNoMemoryUserSet()) || ["panel","command","diary"].includes(cur.source))) return {ok:false,blocked:true,reason:"protected_fact"};
  if ((protectPermanent || maintenance) && isPermanentTier(cur.tier)) {
    return { ok: false, id: numId, blocked: true, reason: "permanent_protected" };
  }
  const nextId = Number.isInteger(Number(supersededBy)) && Number(supersededBy) > 0 ? Number(supersededBy) : 0;
  const compId = compressedInto !== null && Number.isInteger(Number(compressedInto)) && Number(compressedInto) > 0 ? Number(compressedInto) : null;
  if (numId === nextId) return { ok:false, id:numId, blocked:true, reason:"self_supersession" };
  inSavepoint(db, () => {
    db.prepare(`UPDATE memories SET obsolete=1, embedding=NULL,embedding_model='',embedding_dim=0,
      superseded_by=CASE WHEN ?>0 THEN ? ELSE superseded_by END,
      compressed_into=COALESCE(?,compressed_into), follow_up_done=1 WHERE id=?`)
      .run(nextId, nextId, compId, numId);
    if (compId || maintenance) retireDerivedFacts(db,[cur]);
    else { invalidateFact(db, cur); bumpMemoryVersion(db); }
  });
  return { ok: true, id: numId, obsolete: 1, supersededBy: nextId, compressedInto: compId };
}

export function restoreMemory(id) {
  return inSavepoint(getDb(), () => restoreMemoryLocked(id));
}

function restoreMemoryLocked(id) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  if (!cur) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  if (involvesBlockedUser(cur, getNoMemoryUserSet())) return { ok:false, blocked:true, reason:"no_memory_user" };
  if (cur.superseded_by && db.prepare("SELECT 1 FROM memories WHERE id=? AND obsolete=0").get(cur.superseded_by)) {
    return { ok:false, blocked:true, reason:"active_replacement" };
  }
  if (cur.obsolete && cur.about_qq && cur.status === "fact") {
    const field = singleFactKey(cur.content);
    if (field) {
      const active = db.prepare(`SELECT * FROM memories
        WHERE scope=? AND about_qq=? AND status='fact' AND obsolete=0`);
      for (const newer of rowsOf(active, cur.scope,cur.about_qq)) {
        if (singleFactKey(newer.content) === field && isCurrentFact(newer)) {
          return { ok:false, blocked:true, reason:"active_replacement", activeId:newer.id };
        }
      }
    }
  }
  if (!cur.obsolete) return {ok:true,...enrichMemoryRow(cur)};
  db.prepare("UPDATE memories SET obsolete=0,superseded_by=0,compressed_into=NULL,last_accessed_at=? WHERE id=?").run(Date.now(),numId);
  retireDerivedFacts(db,[cur]);
  bumpMemoryVersion(db);
  queueMicrotask(() => {
    embedMemoryRowById(numId).catch(() => {});
  });
  const updated = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return { ok: true, ...enrichMemoryRow(updated) };
}

export function isValidityExpired(validUntil, now = Date.now()) {
  const end = parseValidityDateToMs(validUntil, now, true);
  return Boolean(end && now > end);
}

export function pruneExpiredMemories(now = Date.now()) {
  const db = getDb();
  return inSavepoint(db, () => {
    const rows = db.prepare(`SELECT id, scope, subject, content, about_qq, speaker_qq, tier, created_at, last_accessed_at,
      hit_days, valid_from, valid_until FROM accessible_facts WHERE obsolete=0 AND source!='diary'
      AND (tier!=0 OR valid_until!='') AND NOT (follow_up_at>0 AND follow_up_done=0)`).all();
    const expired = rows.filter(r => now > retentionWindow(r, now).expires);
    return expired.length ? expireFacts(db, expired) : {pruned:0};
  });
}

export function promoteMemoryTier(id, nextTier) {
  return inSavepoint(getDb(), () => promoteMemoryTierLocked(id, nextTier));
}

function promoteMemoryTierLocked(id, nextTier = 0) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const tierVal = isFactTier(nextTier) ? Number(nextTier) : 0;
  const now = Date.now();
  if (!db.prepare("UPDATE memories SET tier=?,tier_since=?,last_accessed_at=? WHERE id=? AND obsolete=0 AND memory_allowed(scope,about_qq,speaker_qq)")
    .run(tierVal,now,now,numId).changes) return {ok:false};
  bumpMemoryVersion(db);
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  return row ? enrichMemoryRow(row) : { ok: false };
}

export function updateMemoryContent(id, content, options) {
  return inSavepoint(getDb(), () => updateMemoryContentLocked(id, content, options));
}

function updateMemoryContentLocked(id, content, {maintenance=false}={}) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("Memory content cannot be empty");
  if (hasSensitiveSecret(cleanContent)) {
    return { ok: false, blocked: true, reason: "包含密码、验证码或密钥等敏感信息，拒绝写入" };
  }
  const db = getDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
  if (!row) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  const now = Date.now();
  if (maintenance && (row.obsolete || isPermanentTier(row.tier) || ["panel","command","diary"].includes(row.source)
      || row.valid_from || row.valid_until || (row.follow_up_at && !row.follow_up_done))) return {ok:false,blocked:true,reason:"protected_fact"};
  const prevRaw = String(row.content || "");
  const prevBase = stripLeadingMemoryTs(prevRaw);
  const leadingTsMatch = prevRaw.match(/^(\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*)/);
  const nextHasTs = /^\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*/.test(cleanContent);
  const finalContent = (!nextHasTs && leadingTsMatch) ? `${leadingTsMatch[1]}${cleanContent}` : cleanContent;
  const hist = [...parseHistoryArr(row.history_json), ...(prevBase ? [{ at: now, content: prevBase }] : [])].slice(-10);
  if (involvesBlockedUser(row, getNoMemoryUserSet())) return { ok:false, blocked:true, reason:"no_memory_user" };
  if (prevBase === stripLeadingMemoryTs(finalContent)) return { ok:true, ...enrichMemoryRow(row,now) };
  inSavepoint(db, () => {
    db.prepare("UPDATE memories SET content=?,embedding=NULL,embedding_model='',embedding_dim=0,quote=?,said_at=?,last_accessed_at=?,history_json=? WHERE id=?")
      .run(finalContent, maintenance ? row.quote : "", maintenance ? row.said_at : now, maintenance ? row.last_accessed_at : now, JSON.stringify(hist), numId);
    if (maintenance) retireDerivedFacts(db,[row]);
    else { invalidateFact(db, row); bumpMemoryVersion(db); }
  });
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
  const uid = String(userId || "").trim();
  return inSavepoint(db, () => {
    const rows = db.prepare(`SELECT * FROM memories WHERE obsolete=0 AND
      (?='' OR about_qq=? OR speaker_qq=? OR scope IN (?,?,?))`)
      .all(uid, uid, uid, "user:"+uid, "private:"+uid, "private:"+uid+":work");
    const hits = rows.filter(r => matchesMemoryKeyword(r.subject, clean)
      || matchesMemoryKeyword(stripLeadingMemoryTs(r.content), clean)
      || matchesMemoryKeyword(r.quote, clean));
    const archive = db.prepare("UPDATE memories SET obsolete=1,follow_up_done=1,embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=?");
    for (const r of hits) {
      archive.run(r.id);
      invalidateFact(db,r,{mask:false,query:clean});
    }
    // A revised fact can retain an obsolete detail in its change history.
    // Remove just the matching snapshots, even on archived originals.
    const prior = db.prepare(`SELECT id,scope,history_json FROM memories WHERE history_json!='[]'
      AND (?='' OR about_qq=? OR speaker_qq=? OR scope IN (?,?,?))`)
      .all(uid, uid, uid, "user:"+uid, "private:"+uid, "private:"+uid+":work");
    const rewrite = db.prepare("UPDATE memories SET history_json=? WHERE id=?");
    let history = 0;
    const linkedIds = new Set(hits.map(r=>r.id));
    const keys = new Set(hits.map(r=>r.scope.replace(/^user:/,"private:")));
    for (const row of prior) {
      const old = parseHistoryArr(row.history_json);
      const keep = old.filter(e=>![typeof e==="string" ? e : e?.content,e?.quote,e?.text]
        .some(value=>value && matchesMemoryKeyword(stripLeadingMemoryTs(value),clean)));
      if (keep.length === old.length) continue;
      linkedIds.add(row.id);
      history += old.length-keep.length;
      rewrite.run(JSON.stringify(keep),row.id);
      keys.add(row.scope.replace(/^user:/,"private:"));
    }
    const removed = forgetKeywordEvidence(db,clean,uid,keys,linkedIds);
    const changed = Boolean(hits.length || history || removed.recall || removed.affectedChats || removed.cards || removed.relations);
    if (changed) bumpMemoryVersion(db);
    return { ok:true, count:hits.length, changed, history, ...removed };
  });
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
  const status = getLocalVectorStatus();
  const rows = db
    .prepare(
      `SELECT ${MEM_SELECT_COLS}, CASE WHEN embedding_model=? AND embedding_dim=? AND LENGTH(embedding)=?
              THEN embedding END AS embedding
       FROM accessible_facts
       WHERE obsolete = 0 AND source != 'diary'
       ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`,
    )
    .all(status.modelKey || "",status.dim || 0,(status.dim || 0)*4);
  return rows.filter(r=>isCurrentFact(r,now)).map((r) => {
    const data = r.embedding ? bufferToFloat32(r.embedding) : null;
    const embeddingVec = validVector(data,status,false) ? data : null;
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
  participantIds = [],
  period = "",
  whereKey = "",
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

  const plan = recallPlan({query:clean, participantIds, whereKey, noMemSet, excludeSet, win, now, includeObsolete, excludeDiary});
  const base = `scope IN (${placeholders}) ${obsClause} ${diaryClause}`;
  const recent = () => db.prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE ${base}
    ORDER BY last_accessed_at DESC,id DESC LIMIT 256`).all(...scopes).filter(plan.eligible);
  let rawRows;
  const stats = {};
  if (clean && !includeObsolete && plan.terms.length) {
    rawRows = indexedCandidates(db,{plan,scopes,query:clean,columns:MEM_SELECT_COLS,limit:safeLimit,excludeDiary,stats,onPending:warmMemoryIndex});
  } else if (clean && !includeObsolete && !/[\p{L}\d]/u.test(clean)) {
    return [];
  } else if (clean) {
    // Rare administrative searches may explicitly include archived evidence.
    rawRows = db.prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE ${base}`).all(...scopes).filter(plan.eligible);
  } else rawRows = recent();

  let scored = [];
  if (clean) {
    const qTokens = tokenize(clean);
    const bm25Map = computeBm25Scores(rawRows, qTokens, stats);
    const lowQ = clean.toLowerCase();
    for (const r of rawRows) {
      const bm25 = bm25Map.get(r.id) || 0;
      const bodyLow = `${r.subject || ""} ${r.about_name || ""} ${stripLeadingMemoryTs(r.content || "")}`.toLowerCase();
      const exactSub = bodyLow.includes(lowQ) ? 1.2 : 0;
      const sig = plan.signals(r);
      if (!plan.relevant(r, sig) || (bm25 <= 0 && exactSub <= 0 && !(plan.isQuestion && sig.hits.length))) continue;
      const ret = retentionOf(r, now);
      const imp = (Number(r.importance) || 3) / 5;
      const permBonus = isPermanentTier(r.tier) ? 0.25 : 0;
      const total = bm25 + exactSub + ret * 0.4 + imp * 0.35 + permBonus + sig.bonus;
      scored.push({
        row: { ...enrichMemoryRow(r, now), _fields:sig.hits, _named:sig.named, _target:sig.target, _key:sig.key,
          _score: Number(total.toFixed(4)), _bm25: Number((bm25 + exactSub).toFixed(4)), _why: [...sig.hits.map(k => "属性:" + k), exactSub > 0 ? "exact" : "", bm25 > 0 ? `bm25(${bm25.toFixed(2)})` : ""].filter(Boolean) },
        score: total,
      });
    }
    scored.sort((a, b) => b.score - a.score);
  }

  let out = selectEvidence(scored.map(x=>x.row), plan, safeLimit, {historical:Boolean(win || includeObsolete)});
  if (!out.length && !strictMatch && (!clean || !plan.isQuestion)) {
    out = (clean ? recent() : rawRows)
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

const BG_TOKEN_SOURCES = new Set(["memory_distill", "rotation_memory", "memory_maintain", "weekly_audit", "safety_audit", "chime_filter", "thinking_router", "media_bypass", "diary", "morning_brief", "wiki_compile", "mimic_evolve", "mimic_card_evolve"]);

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

// Only the committed conversation can update its own size. Background calls,
// isolated chimes and delayed completions never become a new session's size.
export function saveChatContextTokens(chatKey, conversationId, tokens) {
  const count = Math.round(Number(tokens));
  if (!chatKey || !conversationId || !Number.isSafeInteger(count) || count <= 0) return false;
  const result = getDb().prepare(`UPDATE chat_sessions SET context_tokens=?
    WHERE chat_key=? AND conversation_id=? AND context_bot_id=?`)
    .run(count, String(chatKey), String(conversationId), String(loadConfig().botQQ || ""));
  return result.changes > 0;
}

export function getLastChatContextTokens(chatKey) {
  if (!chatKey) return 0;
  const db = getDb();
  const row = db.prepare(`SELECT context_tokens,context_bot_id,last_active_at,turn_count
    FROM chat_sessions WHERE chat_key=?`).get(String(chatKey));
  if (!row || (row.context_bot_id && row.context_bot_id !== String(loadConfig().botQQ || ""))) return 0;
  if (row.context_tokens != null) return Number(row.context_tokens) || 0;
  // One compatibility path for sessions created before this field existed.
  // Only a main reply near the last activity is attributable. Older chimes
  // do not say whether they ran in an isolated session.
  if (!row.turn_count) return 0;
  const usage = db.prepare(`SELECT input_tokens+cached_read_tokens+cached_write_tokens AS size
    FROM token_usage WHERE chat_key=? AND estimated=0
    AND source IN ('chat','name_mention','follow_up','poke')
    AND ts BETWEEN ? AND ? ORDER BY ts DESC,id DESC LIMIT 1`)
    .get(String(chatKey), row.last_active_at - 60_000, row.last_active_at + 60_000);
  return usage?.size > 0 && usage.size <= 300_000 ? usage.size : 0;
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
    estimatedTokens: 0,
    measuredCalls: 0,
    measuredTokens: 0,
    measuredInputTokens: 0,
    measuredCachedTokens: 0,
    measuredOutputTokens: 0,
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
    if (Number(r.estimated) === 1) {
      summary.estimatedCalls += 1;
      summary.estimatedTokens += tot;
    } else {
      summary.measuredCalls += 1;
      summary.measuredTokens += tot;
      summary.measuredInputTokens += inp + cRead + cWrite;
      summary.measuredCachedTokens += cRead;
      summary.measuredOutputTokens += out;
    }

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
        measuredInputTokens: 0,
        measuredCachedTokens: 0,
        cachedWriteTokens: 0,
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
    c.cachedWriteTokens += cWrite;
    if (!Number(r.estimated)) {
      c.measuredInputTokens += inp + cRead + cWrite;
      c.measuredCachedTokens += cRead;
    }
    c.outputTokens += out;
    c.thoughtTokens += thought;
    if (Number(r.ts) > c.lastActiveAt) c.lastActiveAt = Number(r.ts);
    if (isBg) { c.bgTokens += tot; c.bgCalls += 1; }
    else if (isSilent) { c.silentTokens += tot; c.silentCalls += 1; }
    else { c.replyTokens += tot; c.replyCalls += 1; }

    const mk = r.model || r.backend || "unknown";
    let m = byModelMap.get(mk);
    if (!m) {
      m = { model: mk, backend: r.backend || "", calls: 0, totalTokens: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, thoughtTokens: 0 };
      byModelMap.set(mk, m);
    }
    m.calls += 1;
    m.totalTokens += tot;
    m.inputTokens += inp;
    m.cachedReadTokens += cRead;
    m.cachedWriteTokens += cWrite;
    m.outputTokens += out;
    m.thoughtTokens += thought;
  }

  // If rangeHours > 24 or 0, trend still needs last 24h accurately even if filtered?
  // Wait: if rangeHours is 24/168/720/0, `rows` already covers >= 24h!
  const chatTokens = summary.replyTokens + summary.silentTokens;
  const cacheDenom = summary.measuredInputTokens;
  summary.cacheHitRate = cacheDenom > 0 ? Math.round((summary.measuredCachedTokens / cacheDenom) * 1000) / 10 : 0;
  summary.silentRatio = chatTokens > 0 ? Math.round((summary.silentTokens / chatTokens) * 1000) / 10 : 0;
  summary.thoughtRatio = summary.totalTokens > 0 ? Math.round((summary.thoughtTokens / summary.totalTokens) * 1000) / 10 : 0;

  const byChat = [...byChatMap.values()]
    .map((c) => {
      const denom = c.measuredInputTokens;
      const cChat = c.replyTokens + c.silentTokens;
      return {
        ...c,
        sharePct: summary.totalTokens > 0 ? Math.round((c.totalTokens / summary.totalTokens) * 1000) / 10 : 0,
        silentRatio: cChat > 0 ? Math.round((c.silentTokens / cChat) * 1000) / 10 : 0,
        cacheHitRate: denom > 0 ? Math.round((c.measuredCachedTokens / denom) * 1000) / 10 : 0,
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
    isBackground: BG_TOKEN_SOURCES.has(r.source),
    isSilent: Number(r.is_silent) === 1,
    inputTokens: r.input_tokens,
    cachedReadTokens: r.cached_read_tokens,
    cachedWriteTokens: r.cached_write_tokens,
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

export function getChatRevision(chatKey) {
  const revision = chatRevision(getDb(), String(chatKey));
  return accessEpoch() ? revision + ":" + accessEpoch() : revision;
}

export function getMemoryChanges(chatKey) {
  return getDb().prepare(`SELECT key,value FROM app_meta WHERE key IN ('memory_data_rev:global', ?)`)
    .all("memory_data_rev:"+String(chatKey)).map(r=>[r.key, JSON.parse(r.value)]);
}

export function getForgetVersion() {
  const version = Number(getAppMeta("memory_forget_version")) || 0;
  return accessEpoch() ? version + ":" + accessEpoch() : version;
}

export function bumpForgetVersion() {
  return bumpMemoryVersion(getDb());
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

export function reviseMemory(id, patch) {
  return inSavepoint(getDb(), () => reviseMemoryLocked(id, patch));
}

function reviseMemoryLocked(id, patch = {}) {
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
  const saidAt = Number.isFinite(Number(patch.saidAt)) && Number(patch.saidAt) > 0 ? Math.round(Number(patch.saidAt))
    : (prevBase === baseContent ? Number(cur.said_at) || now : now);
  const stampedContent = hasLeadingTs ? nextContentRaw : `[${formatMemoryTimestamp(saidAt)}] ${baseContent}`;
  const nextImp = patch.importance !== undefined ? Math.max(1, Math.min(5, Number(patch.importance) || cur.importance)) : cur.importance;
  const nextTier = patch.tier !== undefined && isFactTier(patch.tier) ? strongerTier(cur.tier, Number(patch.tier)) : cur.tier;
  const nextStatus = ["fact", "hearsay", "guess", "joke"].includes(String(patch.status || "")) ? String(patch.status) : (cur.status || "fact");
  const nextSpeaker = patch.speakerQQ !== undefined ? String(patch.speakerQQ || "").trim() : (cur.speaker_qq || "");
  const nextValidFrom = patch.validFrom !== undefined ? String(patch.validFrom || "").trim().slice(0, 16) : (cur.valid_from || "");
  const nextValidUntil = patch.validUntil !== undefined ? String(patch.validUntil || "").trim().slice(0, 16) : (cur.valid_until || "");
  const nextQuote = patch.quote !== undefined ? String(patch.quote || "").trim().slice(0, 160) : (prevBase === baseContent ? cur.quote || "" : "");
  if (involvesBlockedUser(cur,getNoMemoryUserSet()) || isNoMemoryUser(nextSpeaker)) return { ok:false, blocked:true, reason:"no_memory_user" };
  if (patch.saidAt && saidAt < Number(cur.said_at)) return { ok:false, blocked:true, reason:"older_evidence" };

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

  inSavepoint(db, () => {
    db.prepare(
    `UPDATE memories SET
       content = ?, importance = ?, tier = ?, status = ?, speaker_qq = ?, said_at = ?,
       valid_from = ?, valid_until = ?, follow_up_at = ?, follow_up_question = ?, follow_up_done = ?,
       quote = ?, history_json = ?, embedding=NULL,embedding_model='',embedding_dim=0, last_accessed_at = ?
     WHERE id = ?`,
  ).run(
    stampedContent, nextImp, nextTier, nextStatus, nextSpeaker, saidAt,
    nextValidFrom, nextValidUntil, nextFollowUpAt, nextFollowUpQ, nextFollowUpDone,
    nextQuote, JSON.stringify(hist), now, numId,
    );
    if (prevBase !== baseContent || cur.status !== nextStatus || cur.valid_from !== nextValidFrom || cur.valid_until !== nextValidUntil) {
      if (patch.maintenance) retireDerivedFacts(db,[cur]);
      else {
        invalidateFact(db,cur,{ confirmed: nextStatus === "fact" && prevBase !== baseContent ? baseContent : "" });
        bumpMemoryVersion(db);
      }
    }
  });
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
    .prepare("SELECT sender_id, text, created_at FROM memory_chat_log WHERE chat_key = ? AND (bot_id=? OR (bot_id='' AND ?)) AND created_at >= ? ORDER BY id DESC LIMIT 1200")
    .all(cleanKey, ...activeLedger(), minTs);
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

export function saveRelation(input) {
  return inSavepoint(getDb(), () => saveRelationLocked(input));
}

function saveRelationLocked({ chatKey = "", subjName, subjQQ = "", pred, objName, objQQ = "", speakerQQ = "", quote = "" }) {
  const sName = String(subjName || "").trim().slice(0, 32);
  const p = String(pred || "").trim().slice(0, 24);
  const oName = String(objName || "").trim().slice(0, 32);
  if (!sName || !p || !oName) return { ok: false, reason: "missing_fields" };
  const sQQ = String(subjQQ || "").trim();
  const oQQ = String(objQQ || "").trim();
  if ([sQQ,oQQ,speakerQQ].some(uid => uid && isNoMemoryUser(uid))) {
    return { ok: false, blocked: true, reason: "no_memory_user" };
  }
  const db = getDb();
  const now = Date.now();
  if (!memoryScopeAllowed(chatKey)) return {ok:false,blocked:true,reason:"scope_unavailable"};
  const changed = () => markDataChanged(db,new Map([[String(chatKey || "global"),
    [...new Set([sQQ,oQQ].filter(Boolean).concat(!sQQ && !oQQ ? [""] : []))].map(id=>[0,id])]]));
  const dup = db
    .prepare(
      `SELECT id,quote,speaker_qq FROM accessible_relations
       WHERE obsolete = 0 AND subj_name = ? AND pred = ? AND obj_name = ? AND chat_key = ?
       LIMIT 1`,
    )
    .get(sName, p, oName, String(chatKey || ""));
  if (dup) {
    if (quote && (dup.quote!==String(quote).slice(0,160) || (speakerQQ && dup.speaker_qq!==String(speakerQQ)))) {
      changed();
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
  changed();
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
  return db.prepare(`SELECT * FROM accessible_relations ${where} ORDER BY id DESC LIMIT ?`).all(...params, safeLimit);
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
  return db.prepare("SELECT chat_key,vibe,topics,impression,short_term,short_term_through,updated_at FROM chat_impressions WHERE chat_key = ?").get(cleanKey) || null;
}

// A manual reset leaves the underlying impression available for inspection.
// Do not seed the next conversation or a new distillation with the old text.
export function getChatResetBoundary(chatKey) {
  return getDb().prepare(`SELECT reset_after,reset_at,pending_at_reset FROM chat_context
    WHERE chat_key=? AND bot_id=? AND (reset_after>0 OR reset_at>0)`)
    .get(String(chatKey), String(loadConfig().botQQ || ""));
}

const impressionKeys = ["vibe","topics","impression","short_term"];
function roomSource(ids, bot, at) {
  const users = Array.isArray(ids) ? [...new Set(ids.filter(Boolean).map(String))] : [];
  return users.length && users.every(id=>/^\d{5,15}$/.test(id))
    ? {bot,at,ids:users} : {bot,at,ids:[],legacyAt:at};
}

function roomSourceAllowed(source, bot, restriction) {
  return Boolean(source && (!source.bot || source.bot===bot) && Array.isArray(source.ids)
    && (source.ids.length>0 || source.legacyAt>0 || (source.manual===true && source.bot===bot && !!bot)) && source.ids.every(id=>typeof id==="string" && memoryUserAllowed(id))
    && (!source.legacyAt || source.legacyAt < restriction()));
}

// Legacy fields are conservative. Verified newer fields do not inherit a
// restriction from an unrelated utterance that was never in their input.
function impressionState(db,key,boundary,bot) {
  const row = db.prepare("SELECT * FROM chat_impressions WHERE chat_key=?").get(key);
  const sources = parseRecord(row?.provenance_json);
  const held = parseRecord(row?.isolated_json);
  const visible = {};
  let first;
  const restriction = ()=>first ??= roomRestrictionSince(db,key);
  const allowed = proof=>memoryScopeAllowed(key) && roomSourceAllowed(proof,bot,restriction);
  for (const k of impressionKeys) {
    if (row?.[k] && !sources[k]) sources[k]=roomSource([], "", row.updated_at);
    if (!Array.isArray(held[k])) held[k]=[];
    const current = row?.[k] && {value:row[k],source:sources[k],through:k==="short_term" ? row.short_term_through : 0};
    for (const item of [current,...held[k]]) {
      if (!item?.value || !allowed(item.source) || hasSensitiveSecret(item.value)) continue;
      if (boundary && (!boundary.reset_at || !(item.source.at>boundary.reset_at)
          || (item.through && item.through<boundary.reset_at))) continue;
      visible[k]=item;
      break;
    }
  }
  return {row,sources,held,visible,allowed};
}

export function getPromptImpression(chatKey) {
  const key=String(chatKey || "").trim(), db=getDb();
  if (!key || !memoryScopeAllowed(key) || key.endsWith(":work")) return null;
  const {visible}=impressionState(db,key,getChatResetBoundary(key),String(loadConfig().botQQ || ""));
  const fields=Object.values(visible);
  if (!fields.length) return null;
  const result={chat_key:key,updated_at:Math.max(...fields.map(x=>x.source.at)),short_term_through:visible.short_term?.through || 0};
  for (const k of impressionKeys) result[k]=visible[k]?.value || "";
  return result;
}

export function listChatImpressions(limit = 100) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  return db.prepare("SELECT chat_key,vibe,topics,impression,short_term,short_term_through,updated_at FROM chat_impressions ORDER BY updated_at DESC LIMIT ?").all(safeLimit);
}

export function saveChatImpression(input,{panel=false}={}) {
  return inSavepoint(getDb(),()=>writeChatImpression(input,panel));
}

function writeChatImpression({ chatKey, vibe = "", topics = "", impression = "", shortTerm = "", shortTermThrough = 0, overwrite = false, sourceIds },panel) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) throw new Error("chatKey is required");
  const db = getDb();
  const boundary = getChatResetBoundary(cleanKey);
  const now = Math.max(Date.now(), (boundary?.reset_at || 0) + 1);
  const v = String(vibe || "").trim().slice(0, 120);
  const t = String(topics || "").trim().slice(0, 160);
  const imp = String(impression || "").trim().slice(0, 200);
  const st = String(shortTerm || "").trim().slice(0, 200);
  const stThrough = Number.isFinite(Number(shortTermThrough)) && Number(shortTermThrough) > 0
    ? Math.round(Number(shortTermThrough)) : (st && boundary ? now : 0);

  const bot=String(loadConfig().botQQ || "");
  if (!memoryScopeAllowed(cleanKey)) return null;
  const {row,sources,held,visible,allowed}=impressionState(db,cleanKey,boundary,bot);
  const manual=panel===true && /^group:\d{5,15}$/.test(cleanKey) && !!bot;
  const incoming=manual ? {bot,at:now,manual:true,ids:[]} : roomSource(sourceIds,bot,now);
  if (Array.isArray(sourceIds) && sourceIds.some(id=>!memoryUserAllowed(id))) return null;
  if (!overwrite && incoming.ids.length) {
    // The extractor can see all permitted previous fields. Carry only the
    // actual prior contributors, never the suppressed branch.
    const previous=Object.values(visible).map(x=>x.source);
    incoming.ids=[...new Set([...incoming.ids,...previous.flatMap(x=>x.ids)])];
    const legacyAt=Math.max(0,...previous.map(x=>x.legacyAt || 0));
    if (legacyAt) incoming.legacyAt=legacyAt;
  }
  const next={vibe:v,topics:t,impression:imp,short_term:st};
  let through=stThrough;
  for (const k of impressionKeys) {
    // The editor posts the whole form. Only newly authored fields can
    // acquire panel provenance. Preserve untouched fields and reset fences.
    if (manual && row && next[k]===row[k]) {
      if (k==="short_term") through=row.short_term_through || 0;
      continue;
    }
    if (manual && next[k]) {
      if (hasSensitiveSecret(next[k]) || looksLikeRuleMemory(next[k])) throw Error("群印象包含敏感信息或指令。");
      const normalize=x=>String(x || "").normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu,"").toLowerCase();
      for (const f of impressionKeys) {
        const prior=[{value:row?.[f],source:sources[f]},...held[f]];
        if (prior.some(x=>x?.value && !allowed(x.source) && normalize(x.value) && normalize(next[k]).includes(normalize(x.value))))
          throw Error("不能把受限来源的原文转为手写群印象。");
      }
    }
    if (!overwrite && !next[k]) {
      next[k]=row?.[k] || "";
      if (k==="short_term") through=row?.short_term_through || 0;
      continue;
    }
    if (overwrite && !manual) held[k]=[];
    else if (row?.[k] && !allowed(sources[k])) {
      held[k].unshift({value:row[k],source:sources[k],through:k==="short_term" ? row.short_term_through : 0});
    }
    sources[k]=incoming;
  }
  for (const k of impressionKeys) if (!held[k].length) delete held[k];
  db.prepare(`INSERT INTO chat_impressions(chat_key,vibe,topics,impression,short_term,short_term_through,updated_at,provenance_json,isolated_json)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(chat_key) DO UPDATE SET
    vibe=excluded.vibe,topics=excluded.topics,impression=excluded.impression,short_term=excluded.short_term,
    short_term_through=excluded.short_term_through,updated_at=excluded.updated_at,
    provenance_json=excluded.provenance_json,isolated_json=excluded.isolated_json`)
    .run(cleanKey,next.vibe,next.topics,next.impression,next.short_term,through,now,JSON.stringify(sources),
      Object.keys(held).length ? JSON.stringify(held) : "");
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
export const AFFINITY_DAILY_LOSS_CAP = 10;

function bjDateKey(tsMs) {
  return new Date(Number(tsMs || 0) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function nudgeAffinity(userId, rawDelta, reason, chatKey, options) {
  return inSavepoint(getDb(), () => nudgeAffinityLocked(userId, rawDelta, reason, chatKey, options));
}

function nudgeAffinityLocked(userId, rawDelta, reason = "", chatKey = "", { ownerQQ = undefined, manual = false, nowMs = undefined } = {}) {
  const uid = String(userId || "").trim();
  if (!/^\d{5,15}$/.test(uid)) return { ok: false, reason: "invalid_user" };
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(loadConfig()?.ownerQQ || "").trim();
  const isOwner = Boolean(resolvedOwner && uid === resolvedOwner);
  if (isNoMemoryUser(uid)) return { ok: false, reason: "no_memory" };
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
  if (!isManual && isOwner) return {ok:false,reason:"owner_protected"};
  if (!isManual && !memoryScopeAllowed(chatKey)) return {ok:false,reason:"inactive_scope"};
  if (!isManual && !isOwner) {
    const sign = Math.sign(boundedRaw);
    const cap = sign>0 ? AFFINITY_DAILY_GAIN_CAP : AFFINITY_DAILY_LOSS_CAP;
    // 1) Cooldown guard: at most 1 automatic change per user in the same direction every 10 minutes
    for (let i = current.events.length - 1; i >= 0; i--) {
      const ev = current.events[i];
      if (String(ev?.chatKey || "") === "panel") continue;
      if (sign * Number(ev?.delta || 0) > 0) {
        const elapsed = now - Number(ev?.at || 0);
        if (elapsed >= 0 && elapsed < AFFINITY_GAIN_COOLDOWN_MS) {
          return {
            ok: false,
            reason: sign>0 ? "affinity_gain_cooldown" : "affinity_loss_cooldown",
            retryAfterSec: Math.ceil((AFFINITY_GAIN_COOLDOWN_MS - elapsed) / 1000),
          };
        }
        break;
      }
    }
    // Independent positive and negative budgets, on a Beijing calendar day.
    const todayKey = bjDateKey(now);
    const gainedToday = current.events.reduce((sum, ev) => {
      if (String(ev?.chatKey || "") === "panel") return sum;
      const d = Number(ev?.delta || 0);
      if (sign * d > 0 && bjDateKey(ev?.at) === todayKey) return sum + Math.abs(d);
      return sum;
    }, 0);
    dailyRemaining = Math.round((cap - gainedToday) * 10) / 10;
    if (dailyRemaining <= 0) {
      return {
        ok: false,
        reason: "affinity_daily_cap_reached",
        gainedToday: Math.round(gainedToday * 10) / 10,
        dailyCap: cap,
      };
    }
  }

  const res = applyAffinityDelta(current.score, boundedRaw);
  let targetScore = res.to;
  if (!isManual && !isOwner && Math.abs(res.delta) > dailyRemaining) {
    targetScore = clampAffinity(res.from + Math.sign(res.delta) * dailyRemaining);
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

export function setAffinity(userId, targetScore, reason, options) {
  return inSavepoint(getDb(), () => setAffinityLocked(userId, targetScore, reason, options));
}

function setAffinityLocked(userId, targetScore, reason = "手动调整", { ownerQQ = undefined, chatKey = "" } = {}) {
  const uid = String(userId || "").trim();
  if (isNoMemoryUser(uid)) return { ok: false, blocked: true, reason: "no_memory_user" };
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
  const rows = db.prepare("SELECT DISTINCT sender_id FROM memory_chat_log WHERE chat_key = ? AND (bot_id=? OR (bot_id='' AND ?))").all(key, ...activeLedger());
  const ids = new Set();
  for (const r of rows) {
    const sid = String(r.sender_id || "").trim();
    if (/^\d{5,15}$/.test(sid)) ids.add(sid);
  }
  return ids;
}

function getMemoryAssocEdges(db, ids, status) {
  const cleanIds = [...new Set(ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
  const map = new Map();
  if (!cleanIds.length) return map;
  const ph = cleanIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT e.from_id,e.to_id,e.weight,e.walks FROM memory_assoc e
      JOIN accessible_facts a ON a.id=e.from_id JOIN accessible_facts b ON b.id=e.to_id
      WHERE e.from_id IN (${ph}) AND a.scope=b.scope AND a.about_qq=b.about_qq AND a.status=b.status
      AND a.embedding_model=? AND a.embedding_dim=? AND LENGTH(a.embedding)=?
      AND b.embedding_model=? AND b.embedding_dim=? AND LENGTH(b.embedding)=?
      AND a.obsolete=0 AND b.obsolete=0 AND e.weight>0 AND e.weight<=1 ORDER BY e.weight DESC`)
    .all(...cleanIds,...[status.modelKey,status.dim,status.dim*4],status.modelKey,status.dim,status.dim*4);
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

export async function buildMemoryAssoc({ minSim, perNode, maxPool = 1000 } = {}) {
  const status = await getReadyVectorStatus();
  if (!status?.ready || !status.modelKey) return {ok:true,skipped:true,nodes:0,edges:0};
  const graphVersion = () => [getForgetVersion(),getAppMeta("memory_maintenance_epoch")].join("/");
  const version = graphVersion();
  const db = getDb();
  const cfg = loadConfig();
  const safeMin = Math.max(0.25, Math.min(0.95, Number(minSim ?? cfg?.assocMinSim) || 0.45));
  const safePerNode = Math.max(1, Math.min(8, Math.round(Number(perNode ?? cfg?.assocPerNode) || 4)));
  const safePool = Math.max(10, Math.min(2000, Math.round(Number(maxPool) || 1000)));
  const noMemSet = getNoMemoryUserSet();

  const rows = db
    .prepare(
      `SELECT id, scope, about_qq, status, importance, created_at, embedding
       FROM accessible_facts
       WHERE obsolete = 0 AND embedding IS NOT NULL AND source != 'diary'
         AND embedding_model=? AND embedding_dim=? AND LENGTH(embedding)=?
       ORDER BY importance DESC, created_at DESC
       LIMIT ?`,
    )
    .all(status.modelKey,status.dim,status.dim*4,safePool);
  if (rows.length < 2) {
    return { ok: true, skipped: true, nodes: 0, edges: 0, embeddings: rows.length };
  }

  // Strictly bucket by (scope, about_qq, status) so edges never cross privacy boundaries
  const buckets = new Map();
  const vecCache = new Map();
  for (const r of rows) {
    if (r.about_qq && noMemSet.has(String(r.about_qq))) continue;
    const vec = bufferToFloat32(r.embedding);
    if (!validVector(vec,status,false)) continue;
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

  let comparisons=0;
  for (const ids of buckets.values()) {
    if (ids.length < 2) continue;
    for (let i = 0; i < ids.length; i++) {
      const va = vecCache.get(ids[i]);
      for (let j = i + 1; j < ids.length; j++) {
        const vb = vecCache.get(ids[j]);
        const sim = cosineSimilarity(va, vb);
        if (++comparisons % 384===0) {
          await new Promise(resolve=>setImmediate(resolve));
          if (version!==graphVersion()) return {ok:true,skipped:true,reason:"changed"};
        }
        if (!Number.isFinite(sim) || sim < safeMin) continue;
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
  return inSavepoint(db,()=>{
    if (version!==graphVersion()) return {ok:true,skipped:true,reason:"changed"};
    db.exec(`DELETE FROM memory_assoc WHERE from_id IN (SELECT id FROM accessible_facts)
      AND to_id IN (SELECT id FROM accessible_facts)`);
    for (const [fromId, list] of topMap.entries()) {
      const sym = list.filter(([toId]) => hasBack(fromId, toId));
      if (sym.length === 0) continue;
      nodeCount += 1;
      for (const [toId, w] of sym) {
        insertStmt.run(fromId, toId, w, prevWalks.get(`${fromId}:${toId}`) || 0);
        edgeCount += 1;
      }
    }
    setAppMeta("assoc_rebuilt_at", String(Date.now()));
    return { ok: true, nodes: nodeCount, edges: Math.round(edgeCount / 2), embeddings: vecCache.size, minSim: safeMin, perNode: safePerNode };
  });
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
    allowUnscoped: true,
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

// A missing source on older rows requires a conservative, time-bounded
// room check. Cache one cut-off per room instead of rescanning every reply.
function replyAccess(db) {
  const bot=String(loadConfig().botQQ || "");
  const cutoffs=new Map();
  const live=db.prepare(`SELECT 1 FROM memory_chat_log WHERE id=? AND bot_id=? AND chat_key=? AND is_bot=1`);
  return (r,sweep=false)=>{
    const source=r.provenance_json ? parseRecord(r.provenance_json) : roomSource([],"",r.delivered_at);
    const restriction=()=>{
      if (!cutoffs.has(r.chat_key)) cutoffs.set(r.chat_key,roomRestrictionSince(db,r.chat_key));
      return cutoffs.get(r.chat_key);
    };
    if (!memoryScopeAllowed(r.chat_key) || !roomSourceAllowed(source,bot,restriction)) return false;
    // A missing or recalled original cannot authorize a cross-group quote.
    return Boolean(sweep || !source.logId || live.get(source.logId,bot,r.chat_key));
  };
}

export function recordBotGroupReply({ chatKey, messageId = "", persona = "", body = "", deliveredAt = Date.now(), sourceIds, logId = 0 }) {
  const ck = String(chatKey || "").trim();
  if (!ck.startsWith("group:")) return false;
  const cleanBody = String(body || "").replace(/\s+/g, " ").trim().slice(0, 720);
  if (!cleanBody || cleanBody === "NO_REPLY") return false;
  const db = getDb();
  const now = Number(deliveredAt) || Date.now();
  if (now - lastReplySweepAt >= 3600_000) {
    inSavepoint(db,()=>{
      const visible=replyAccess(db);
      const rows=db.prepare(`SELECT id,chat_key,delivered_at,provenance_json FROM bot_group_replies
        WHERE delivered_at<? AND memory_allowed(chat_key,'','')`);
      const ids=[];
      for (const r of rowsOf(rows,now-24*3600_000)) if (visible(r,true)) ids.push(r.id);
      if (ids.length) db.prepare("DELETE FROM bot_group_replies WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
    });
    lastReplySweepAt = now;
  }
  const source=roomSource(sourceIds,String(loadConfig().botQQ || ""),now);
  if (Number.isSafeInteger(logId) && logId>0) source.logId=logId;
  db.prepare(
    "INSERT INTO bot_group_replies (chat_key, message_id, persona, body, delivered_at,provenance_json) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(ck,String(messageId || ""),String(persona || ""),cleanBody,now,JSON.stringify(source));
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
  const visible = replyAccess(db);
  const out = [];
  const rows = db.prepare(`SELECT id,chat_key,message_id,persona,body,delivered_at,provenance_json FROM bot_group_replies
    WHERE delivered_at>=? AND chat_key!=? AND memory_allowed(chat_key,'','') ORDER BY delivered_at DESC,id DESC`);
  for (const r of rowsOf(rows,cutoff,String(excludeChatKey))) {
    if (!visible(r) || hasSensitiveSecret(r.body)) continue;
    const {provenance_json,...reply}=r;
    out.push(reply);
    if (out.length >= safeLimit) break;
  }
  return out;
}

export function getRecentGroupLogsForCrossSession({ allowedGroups = [], allowAllGroups = false, maxGroups = 8, perGroup = 24, maxAgeHours = 24 } = {}) {
  const db = getDb();
  const noMemSet = getNoMemoryUserSet();
  const cutoff = Date.now() - Math.max(1, Number(maxAgeHours) || 24) * 3600_000;
  let keys = [];
  if (allowAllGroups) {
    keys = db
      .prepare("SELECT chat_key, MAX(created_at) AS lastAt FROM memory_chat_log WHERE chat_key LIKE 'group:%' AND created_at >= ? GROUP BY chat_key ORDER BY lastAt DESC LIMIT ?")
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
    "SELECT chat_key, sender_id, sender_name, text, created_at FROM memory_chat_log WHERE chat_key = ? AND (bot_id=? OR (bot_id='' AND ?)) AND created_at >= ? ORDER BY id DESC LIMIT ?",
  );
  const ledger = activeLedger();
  for (const ck of keys) {
    const rows = stmt.all(ck, ...ledger, cutoff, Math.max(4, Math.min(60, Number(perGroup) || 24))).reverse();
    for (const r of rows) {
      if (r.sender_id && noMemSet.has(String(r.sender_id))) continue;
      const t = String(r.text || "").trim();
      if (!t || t.startsWith("/") || hasSensitiveSecret(t)) continue;
      out.push(r);
    }
  }
  return out;
}

// A shared author is not a topic. Each cluster must have one common
// subject term or domain for *all* items. Do not chain unrelated A-B-C
// links or count a person's name, date or generic preference as a topic.
const compressionDomains=[
  /合唱|乐队|乐团|乐器|演奏|音乐|调音|作曲|排练|吉他|钢琴|古筝/,
  /盆栽|园艺|浇水|施肥|花盆|花园|鲜花|绿植|花卉|向日葵|(?:种|养|赏|浇|看|栽|摘|插).{0,4}花(?!钱|费|销)/,
  /打本|组队|团本|副本|开荒|开团|打团/,
  /咖啡|美式|拿铁|手冲|卡布奇诺|意式浓缩/,
  /骑行|自行车|公路车|山地车|单车/,
];
const weakTopic=/^(?:喜欢|欢吃|欢喝|平时|经常|习惯|讨厌|周末|最近|今年|去年|准备|打算|计划|今天|昨天|正在|每周|每天|爱吃|热爱|兴趣|开始|以前|我.|.的|的.|\d+)$/u;
function topicalGroups(groups,minimum) {
  const result=[];
  for (const group of groups) {
    if (group.items.length<minimum) continue;
    const candidates=new Map(),used=new Set();
    for (const r of group.items) {
      const body=stripLeadingMemoryTs(r.content);
      const tags=extractContentTermsExcludingNames(body,[r.subject,r.about_name]);
      for (const [i,domain] of compressionDomains.entries()) if (domain.test(body)) tags.add("#"+i);
      for (const tag of tags) if (!weakTopic.test(tag)) {
        if (!candidates.has(tag)) candidates.set(tag,[]);
        candidates.get(tag).push(r);
      }
    }
    for (const [topic,rows] of [...candidates].filter(([,items])=>items.length>=minimum).sort((a,b)=>b[1].length-a[1].length)) {
      const items=rows.filter(r=>!used.has(r.id));
      if (items.length<minimum) continue;
      for (const item of items) used.add(item.id);
      result.push({...group,key:group.key+":"+topic,items});
    }
  }
  return result;
}

export function findCompressionClusters({ afterDays = 14, minItems = COMPRESS_LIMITS.minItems, maxItems = COMPRESS_LIMITS.maxItems, now = Date.now() } = {}) {
  const db = getDb();
  const noMemSet = getNoMemoryUserSet();
  const cutoff = now - Math.max(1, Number(afterDays) || 14) * 86400_000;
  const rows = db
    .prepare(
      `SELECT id, scope, subject, content, tier, importance, about_qq, about_name, speaker_qq, source, status, obsolete, superseded_by, said_at, created_at, valid_from, valid_until, follow_up_at, follow_up_done, compressed_into
       FROM accessible_facts
       WHERE obsolete = 0 AND tier != 0 AND compressed_into IS NULL AND source NOT IN ('abstract','diary','panel','command') AND valid_from='' AND valid_until=''
         AND (follow_up_at = 0 OR follow_up_done = 1)
       ORDER BY COALESCE(NULLIF(said_at, 0), created_at) ASC`,
    )
    .all();
  const groups = new Map();
  for (const r of rows) {
    if (!isCurrentFact(r, now) || involvesBlockedUser(r,noMemSet)) continue;
    const ts = Number(r.said_at || parseLeadingMemoryTs(r.content) || r.created_at || 0);
    if (!ts || ts > cutoff) continue;
    const key = JSON.stringify([r.scope,r.about_qq,r.speaker_qq,r.status]);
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
  for (const g of topicalGroups(groups.values(),safeMin)) {
    const slice = g.items.slice(-safeMax);
    out.push({ key: g.key, scope: g.scope, aboutQQ: g.aboutQQ, aboutName: g.aboutName, status: g.status, ids: slice.map((x) => x.id), items: slice });
  }
  return out;
}

export function findMergeCandidates({ minGroup = 4, afterDays = loadConfig().memoryCompressAfterDays, now = Date.now() } = {}) {
  const cutoff = now - Math.max(1, Number(afterDays) || 14) * DAY_MS;
  const db = getDb();
  const noMemSet = getNoMemoryUserSet();
  const rows = db
    .prepare(
      `SELECT id, scope, subject, content, tier, importance, about_qq, about_name, speaker_qq, status, obsolete, superseded_by, said_at, created_at, valid_from, valid_until, follow_up_at, follow_up_done
       FROM accessible_facts
       WHERE obsolete = 0 AND tier IN (1, 4, 5) AND importance < 5 AND source NOT IN ('abstract','diary','panel','command') AND valid_from='' AND valid_until=''
         AND (follow_up_at = 0 OR follow_up_done = 1)
       AND COALESCE(NULLIF(said_at,0),created_at)<=?
       ORDER BY created_at DESC
       LIMIT 300`,
    )
    .all(cutoff);
  const buckets = new Map();
  for (const r of rows) {
    if (!isCurrentFact(r, now) || involvesBlockedUser(r,noMemSet)) continue;
    const key = JSON.stringify([r.scope,r.about_qq,r.speaker_qq,r.status]);
    if (!buckets.has(key)) buckets.set(key, { key, scope: r.scope || "global", aboutQQ: r.about_qq || "", aboutName: r.about_name || "", status: r.status || "fact", items: [] });
    buckets.get(key).items.push(r);
  }
  return topicalGroups(buckets.values(),Math.max(2,Number(minGroup)||4));
}

export function commitCompressionCluster({ cluster, abstractText, source = "abstract", isOwner = false }) {
  const text = String(abstractText || "").trim();
  if (!cluster || !Array.isArray(cluster.ids) || cluster.ids.length < 2 || !text) return { ok: false };
  if (hasSensitiveSecret(text) || (!isOwner && looksLikeRuleMemory(text))) return { ok: false, blocked: true };
  const db = getDb();
  const now = Date.now();
  // Recheck the originals within the same transaction as their replacement.
  // In particular, a group summary must not lose the speaker needed for opt-out.
  if (cluster.items?.length !== cluster.ids.length) return {ok:false,reason:"invalid_cluster"};
  const newId = inSavepoint(db, () => {
    const blocked = getNoMemoryUserSet();
    const originals = db.prepare(`SELECT * FROM accessible_facts WHERE id IN (${cluster.ids.map(()=>"?").join(",")})`)
      .all(...cluster.ids);
    if (originals.length !== cluster.ids.length) return 0;
    const base = originals[0];
    const input = new Map(cluster.items.map(r=>[r.id,r]));
    for (const r of originals) {
      if (r.scope !== cluster.scope || r.about_qq !== (cluster.aboutQQ || "") || r.status !== (cluster.status || "fact")
        || r.speaker_qq !== base.speaker_qq || r.speaker_qq!==input.get(r.id)?.speaker_qq
        || r.content!==input.get(r.id)?.content || r.tier!==input.get(r.id)?.tier
        || r.said_at!==input.get(r.id)?.said_at || !isCurrentFact(r,now)
        || r.tier === 0 || r.valid_from || r.valid_until || (r.follow_up_at && !r.follow_up_done)
        || ["abstract","diary","panel","command"].includes(r.source) || involvesBlockedUser(r,blocked)) return 0;
    }
    const at = Math.max(...originals.map(r=>Number(r.said_at || r.created_at)));
    // Combining a set of minor notes does not turn it into an important fact.
    const summaryTier = originals.reduce((tier,r)=>strongerTier(tier,r.tier),base.tier);
    const importance = Math.min(4,Math.max(...originals.map(r=>r.importance)));
    const res = db.prepare(`INSERT INTO memories (
        scope,subject,content,created_at,importance,last_accessed_at,tier,about_qq,about_name,
        source,status,speaker_qq,said_at,memory_scope,tier_since
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(base.scope, cluster.aboutName || base.subject, `[${formatMemoryTimestamp(at)}] ${text}`, now,
        importance, now, summaryTier, base.about_qq, cluster.aboutName || "", source || "abstract", base.status,
        base.speaker_qq, at, base.memory_scope, now);
    const id = Number(res.lastInsertRowid);
    for (const r of originals) {
      const archived = supersedeMemory(r.id,id,{allowedScope:base.scope,protectPermanent:true,compressedInto:id});
      if (!archived.ok) throw Error("Source changed during compression");
    }
    return id;
  });
  if (!newId) return {ok:false,blocked:true,reason:"stale_cluster"};
  queueMicrotask(() => {
    embedMemoryRowById(newId).catch(() => {});
  });
  return { ok: true, id: newId, compressedCount: cluster.ids.length };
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
           (SELECT p.sender_name FROM chat_log p WHERE p.chat_key=l.chat_key AND p.sender_id=l.sender_id
              AND p.sender_name!='' AND p.sender_name!=p.sender_id ORDER BY p.created_at DESC,p.id DESC LIMIT 1) AS last_name
    FROM chat_log l
    WHERE sender_id != 'bot' AND sender_id != ''
    GROUP BY sender_id, chat_key ORDER BY last_at DESC, MAX(id) DESC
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
           (SELECT p.sender_name FROM chat_log p WHERE p.chat_key=l.chat_key AND p.sender_id=l.sender_id
              AND p.sender_name!='' AND p.sender_name!=p.sender_id ORDER BY p.created_at DESC,p.id DESC LIMIT 1) AS last_name
    FROM chat_log l
    WHERE sender_id = ?
    GROUP BY chat_key ORDER BY last_at DESC, MAX(id) DESC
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
    ...wikiSourceDetails(id, profRow, noMemSet, cfg),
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

export function savePersonaPerson(qq, patch = {}, options = {}) {
  return inSavepoint(getDb(),()=>writePersonaPerson(qq,patch,options));
}

function writePersonaPerson(qq, patch, { ownerQQ = undefined }) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { ok: false, message: "QQ 号格式不正确" };
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  const isOwner = Boolean(resolvedOwner && id === resolvedOwner);
  if (isNoMemoryUser(id)) {
    return { ok: false, blocked: true, reason: "no_memory_user", message: "先撤销「不再记住」，才能编辑人物印象" };
  }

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
  if (nextRow.like_status !== (prev.like_status || "")) {
    if (nextRow.like_status) manual.add("like_status");
    else manual.delete("like_status");
  }
  if (nextRow.is_automated !== Number(prev.is_automated || 0)) manual.add("is_automated");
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
  if (!isOwner && (["nickname","alias","relationship"].some(k=>String(prev[k] || "")!==nextRow[k])
      || Number(prev.is_automated || 0)!==nextRow.is_automated)) retireGroupIdentity(db,id);
  const updated = enrichProfileRow(db.prepare("SELECT * FROM user_profiles WHERE user_id = ?").get(id), now, resolvedOwner);
  return { ok: true, message: "人物印象已保存", profile: updated };
}

export function updateRelation(id, patch) {
  return inSavepoint(getDb(), () => updateRelationLocked(id, patch));
}

function updateRelationLocked(id, { subjName, pred, objName, subjQQ, objQQ, quote } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return { ok: false, message: "关系 ID 不对" };
  const sName = String(subjName || "").trim().slice(0, 32);
  const p = String(pred || "").trim().slice(0, 24);
  const oName = String(objName || "").trim().slice(0, 32);
  if (!sName || !p || !oName) return { ok: false, message: "要写成「主语 关系 宾语」" };
  const db = getDb();
  const prev = db.prepare("SELECT * FROM memory_relations WHERE id = ?").get(numId);
  if (!prev) return { ok: false, message: "没有这条关系" };
  const nextSubject = subjQQ !== undefined ? String(subjQQ || "").trim() : prev.subj_qq;
  const nextObject = objQQ !== undefined ? String(objQQ || "").trim() : prev.obj_qq;
  if ([nextSubject, nextObject, prev.speaker_qq].some(uid => uid && isNoMemoryUser(uid))) {
    return { ok: false, blocked: true, reason: "no_memory_user", message: "涉及已开启「不再记住」的用户" };
  }
  db.prepare(`
    UPDATE memory_relations
    SET subj_name = ?, pred = ?, obj_name = ?,
        subj_qq = ?, obj_qq = ?, quote = ?
    WHERE id = ?
  `).run(
    sName,
    p,
    oName,
    nextSubject,
    nextObject,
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
  const removed = inSavepoint(db, () => archivePerson(db,id));
  return {
    ok:true, ...removed,
    message: `已忘掉这个人（归档 ${removed.memoriesRemoved} 条记忆，${removed.relationsRemoved} 条关系）`,
  };
}

export function resetPersonPrivateMemory(qq, { ownerQQ = undefined } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { ok:false, message:"QQ 号格式不正确" };
  const db = getDb();
  const keepIdentity = id === String(ownerQQ ?? loadConfig()?.ownerQQ ?? "").trim();
  const removed = inSavepoint(db, () => archivePerson(db,id,{ keepIdentity }));
  return {
    ok:true, ...removed,
    message: `已清理 ${removed.memoriesRemoved} 条记忆${removed.sessionReset ? "并重开私聊会话" : ""}（权限设置已保留）`,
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

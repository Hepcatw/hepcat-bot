import { getShanghaiDayKey } from "./shanghai-time.mjs";
import { accessEpoch, activeAccountId, installMemoryAccess, memoryExcludedIds, memoryScopeAllowed, memoryUserAllowed, mixedProfileEvidence, roomRestrictionSince, refreshMemoryAccess } from "./memory-access.mjs";
// Ported from Aurabot memory-rules.js + memory.js + SQLite FTS5 store:
// 6-tier retention (短暂/琐碎/小事/一般/重要/永久), forgetting curve,
// rule-injection guard, no-memory privacy list, and per-person grouping.

import path from "node:path";
import { createHash } from "node:crypto";
import { inSavepoint, readStatement, rowsOf } from "./sqlite-helpers.mjs";
import { installConversationSchema, resetConversationContext } from "./conversation-context.mjs";
import { affinityRouting, installAffinitySchema } from "./affinity-evidence.mjs";
import { DatabaseSync } from "node:sqlite";
import {installRecallIndex,syncRecallIndex,singleFactKey,installVectorRevision,createWriter,
  createRetriever,extractContentTermsExcludingNames} from "./memcore/index.mjs";
import { archivePerson, bumpMemoryVersion, chatRevision, clearDerivedContext, clearRecallEvidence, expireFacts, forgetKeywordEvidence, invalidateFact, involvesBlockedUser, retireDerivedFacts, retireGroupIdentity, scopePeer, markDataChanged } from "./memory-privacy.mjs";
import { ensureMemoryFtsInstalled, indexFtsLogRow, indexFtsMemoryRow } from "./memory-search-fts.mjs";
import { ensureGroupIsolationSchema } from "./memory-group-isolation.mjs";
import {
  CUE_EXPOSURE_RETENTION_MS,
  FOLLOW_UP_EXPIRY_MS,
  computeEventLifecycle,
  computeEventRetentionFloor,
  evaluateAutoStyleState,
  isFollowUpActive,
  isFollowUpOverdue,
} from "./memory-lifecycle.mjs";
import {
  detachAgedLogRefs,
  getProvenanceCoverageStats,
  purgeMemorySourceRefs,
  resolveMemoryProvenance,
  revokeLogRefs,
  writeMemorySourceGroup,
} from "./memory-provenance.mjs";
import { projectMemoryBody } from "./memory-identity.mjs";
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
  matchesMemoryKeyword,
  monthDay,
  normalizeAffinity,
  parseLeadingMemoryTs,
  parseMemoryCommand,
  parsePeriod,
  parseValidityDateToMs,
  pastWindow,
  selectCrossGroupReplies,
  stripLeadingMemoryTs,
  shanghaiClock,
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
  const eventFloor = computeEventRetentionFloor(row, now);
  const naturalExpires = days == null ? Infinity : Math.max(start + span, eventFloor);
  return { start, span, expires: end || naturalExpires };
}

export function retentionOf(row = {}, now = Date.now()) {
  const {start, span, expires} = retentionWindow(row, now);
  if (now > expires) return 0;
  return Math.exp(-Math.max(0, now - start) / span);
}

const EARLY_ROOM_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_chat_sender_room_vis
    ON chat_log(sender_id, chat_key, bot_id, created_at DESC, id DESC)
    WHERE memory_visible=1 AND is_bot=0;
  CREATE INDEX IF NOT EXISTS idx_memories_room_about_fact
    ON memories(scope, about_qq)
    WHERE obsolete=0 AND status='fact' AND source!='diary';
`;

const ACCOUNT_ISOLATION_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_memories_bot_scope_about_fact
    ON memories(bot_id, scope, about_qq)
    WHERE obsolete=0 AND status='fact' AND source!='diary';
  CREATE INDEX IF NOT EXISTS idx_memories_bot_about_obs
    ON memories(bot_id, about_qq, obsolete);
  CREATE INDEX IF NOT EXISTS idx_memory_relations_bot_chat
    ON memory_relations(bot_id, chat_key, obsolete);
  CREATE INDEX IF NOT EXISTS idx_user_profiles_bot_updated
    ON user_profiles(bot_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_bot_replies_bot_delivered
    ON bot_group_replies(bot_id, delivered_at DESC);
  CREATE INDEX IF NOT EXISTS idx_recall_log_bot_at
    ON memory_recall_log(bot_id, at DESC);
`;

const VALID_BOT_ID_RE = /^\d{5,15}$/;

export function getActiveBotId(db = getDb()) {
  const id = activeAccountId(db);
  return VALID_BOT_ID_RE.test(id) ? id : "";
}

function resolveWriteBotId(db, pinnedBotId = undefined) {
  const active = getActiveBotId(db);
  if (!active) return "";
  if (pinnedBotId !== undefined) {
    const pinned = String(pinnedBotId ?? "").trim();
    if (!pinned || pinned !== active) return "";
    return pinned;
  }
  return active;
}

let dbInstance = null;

export function getDb() {
  if (dbInstance) {
    const before=accessEpoch();
    refreshMemoryAccess(dbInstance);
    if (before!==accessEpoch() && !warmingIndex && loadConfig().memoryOnDemandTools === false) warmMemoryIndex(undefined,dbInstance);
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
    // Also upgrade already-current files without replaying data migrations.
    db.exec(EARLY_ROOM_INDEXES);
    db.exec(ACCOUNT_ISOLATION_INDEXES);
    if (needsMemoryV5Extensions(db)) {
      inSavepoint(db, () => {
        if (needsMemoryV5Extensions(db)) installMemoryV5Extensions(db);
      });
    } else {
      ensureMemoryFtsInstalled(db);
    }
    installMemoryAccess(db);
    installVectorRevision(db);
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

function tablePkCount(db, table) {
  return Number(db.prepare(`SELECT count(*) AS n FROM pragma_table_info('${table}') WHERE pk>0`).get()?.n) || 0;
}

function hasTableColumn(db, table, col) {
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(col));
}

const MEMORY_V5_REQUIRED_COLS = [
  "event_start_at",
  "event_end_at",
  "original_start_at",
  "event_status",
  "revocation_fence",
  "follow_up_closed_reason",
  "event_closed_at",
  "event_close_reason",
  "source_log_id",
  "source_version",
  "cue_label",
];

const MEMORY_V5_REQUIRED_OBJECTS = [
  "pending_inline_memories",
  "memory_cue_exposures",
  "memory_source_refs",
  "group_session_isolation",
  "group_isolation_budget_log",
  "trg_stickers_ver_ins",
  "trg_stickers_ver_upd",
  "trg_stickers_ver_del",
];

function needsMemoryV5Extensions(db) {
  const existingCols = new Set(
    db.prepare("SELECT name FROM pragma_table_info('memories')").all().map((r) => String(r.name)),
  );
  for (const col of MEMORY_V5_REQUIRED_COLS) {
    if (!existingCols.has(col)) return true;
  }
  const ph = MEMORY_V5_REQUIRED_OBJECTS.map(() => "?").join(",");
  const count = Number(
    db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE name IN (${ph})`).get(...MEMORY_V5_REQUIRED_OBJECTS)?.n,
  ) || 0;
  if (count < MEMORY_V5_REQUIRED_OBJECTS.length) return true;
  if (!hasTableColumn(db, "token_usage", "bot_id")) return true;
  return false;
}

function installMemoryV5Extensions(db) {
  const zero = "INTEGER NOT NULL DEFAULT 0";
  const empty = "TEXT NOT NULL DEFAULT ''";
  const addCol = (table, name, def) => {
    if (!hasTableColumn(db, table, name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
    }
  };
  addCol("token_usage", "bot_id", empty);
  addCol("memories", "event_start_at", zero);
  addCol("memories", "event_end_at", zero);
  addCol("memories", "original_start_at", zero);
  addCol("memories", "event_status", empty);
  addCol("memories", "revocation_fence", zero);
  addCol("memories", "follow_up_closed_reason", empty);
  addCol("memories", "event_closed_at", zero);
  addCol("memories", "event_close_reason", empty);
  addCol("memories", "source_log_id", zero);
  addCol("memories", "source_version", "INTEGER NOT NULL DEFAULT 1");
  addCol("memories", "cue_label", empty);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_inline_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT '',
      about_qq TEXT NOT NULL DEFAULT '',
      about_name TEXT NOT NULL DEFAULT '',
      speaker_qq TEXT NOT NULL DEFAULT '',
      memory_scope TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 3,
      tier INTEGER NOT NULL DEFAULT 2,
      evidence_text TEXT NOT NULL DEFAULT '',
      is_owner INTEGER NOT NULL DEFAULT 0,
      forget_version TEXT NOT NULL DEFAULT '',
      op_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      UNIQUE(bot_id, op_key)
    );
    CREATE INDEX IF NOT EXISTS idx_pending_inline_bot_status
      ON pending_inline_memories(bot_id, status, id);
    CREATE TABLE IF NOT EXISTS memory_cue_exposures (
      bot_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      user_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      memory_id INTEGER NOT NULL DEFAULT 0,
      exposed_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, scope, user_id, event_key)
    );
    CREATE INDEX IF NOT EXISTS idx_cue_exposures_lookup
      ON memory_cue_exposures(bot_id, scope, user_id, exposed_at);
    CREATE INDEX IF NOT EXISTS idx_cue_exposures_bot_exposed
      ON memory_cue_exposures(bot_id, exposed_at);
    CREATE TABLE IF NOT EXISTS memory_source_refs (
      bot_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      memory_id INTEGER NOT NULL,
      source_version INTEGER NOT NULL DEFAULT 1,
      group_no INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL DEFAULT 'primary',
      live_log_id INTEGER,
      source_token TEXT NOT NULL DEFAULT '',
      speaker_id TEXT NOT NULL DEFAULT '',
      said_at INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot_id, scope, memory_id, source_version, group_no, role, source_token)
    );
    CREATE INDEX IF NOT EXISTS idx_mem_source_refs_live_log
      ON memory_source_refs(bot_id, live_log_id) WHERE live_log_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_mem_source_refs_mem
      ON memory_source_refs(bot_id, memory_id, source_version, state);
    CREATE INDEX IF NOT EXISTS idx_memories_bot_source_log
      ON memories(bot_id, source_log_id) WHERE source_log_id > 0;
    CREATE INDEX IF NOT EXISTS idx_memories_bot_active_events
      ON memories(bot_id, scope, about_qq, event_start_at, follow_up_at)
      WHERE obsolete = 0 AND revocation_fence = 0 AND (event_start_at > 0 OR follow_up_at > 0);
    CREATE TRIGGER IF NOT EXISTS trg_stickers_ver_ins AFTER INSERT ON stickers BEGIN
      INSERT INTO app_meta(key, value) VALUES ('stickers_data_version', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_stickers_ver_upd AFTER UPDATE ON stickers BEGIN
      INSERT INTO app_meta(key, value) VALUES ('stickers_data_version', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_stickers_ver_del AFTER DELETE ON stickers BEGIN
      INSERT INTO app_meta(key, value) VALUES ('stickers_data_version', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
    END;
  `);
  ensureMemoryFtsInstalled(db);
  ensureGroupIsolationSchema(db);
}

function needsMemoryMigration(db) {
  if (db.prepare("PRAGMA user_version").get().user_version < 2) return true;
  // A foreign or partly upgraded database may use the same version value.
  // Also handle an index re-created by opening a rollback binary.
  return db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE name IN (
    'idx_memories_about_obs','idx_memory_assoc_to','memory_archive_update',
    'memory_archive_insert','idx_terms_id','memory_chat_log',
    'idx_memories_bot_scope_about_fact','idx_memories_bot_about_obs',
    'idx_memory_relations_bot_chat','idx_user_profiles_bot_updated',
    'idx_bot_replies_bot_delivered','idx_recall_log_bot_at')`).get().n !== 12
    || !db.prepare("SELECT 1 FROM app_meta WHERE key='recall_terms_v3'").get()
    || !db.prepare("SELECT 1 FROM app_meta WHERE key='account_isolation_v1'").get()
    || !hasTableColumn(db, "chat_log", "affinity_scored")
    || !hasTableColumn(db, "memories", "embedding_model")
    || !hasTableColumn(db, "chat_log", "distill_deferred")
    || !hasTableColumn(db, "memories", "last_shown_at")
    || !hasTableColumn(db, "memories", "bot_id")
    || !hasTableColumn(db, "memory_relations", "bot_id")
    || !hasTableColumn(db, "user_profiles", "bot_id")
    || !hasTableColumn(db, "chat_impressions", "bot_id")
    || !hasTableColumn(db, "memory_distill_cursors", "bot_id")
    || !hasTableColumn(db, "bot_group_replies", "bot_id")
    || !hasTableColumn(db, "memory_recall_log", "bot_id")
    || !hasTableColumn(db, "bot_group_replies", "provenance_json")
    || !hasTableColumn(db, "chat_impressions", "provenance_json")
    || !hasTableColumn(db, "chat_impressions", "isolated_json")
    || tablePkCount(db, "user_profiles") !== 2
    || tablePkCount(db, "chat_sessions") !== 2
    || tablePkCount(db, "chat_impressions") !== 2
    || tablePkCount(db, "memory_distill_cursors") !== 2
    || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_distill_deferred' AND type='index'").get()
    || !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('idx_chat_log_key','idx_recall_log_at')").get();
}

function migrateMemorySchema(db) {
  // New databases and additive upgrades use the same column definitions and order.
  const zero = "INTEGER NOT NULL DEFAULT 0", empty = "TEXT NOT NULL DEFAULT ''";
  const list = "TEXT NOT NULL DEFAULT '[]'";
  const columns = {
    chat_sessions: { turn_count:zero, persona_id:empty, context_tokens:"INTEGER", context_bot_id:empty, seen_state_json:empty },
    memories: {
      importance:"INTEGER NOT NULL DEFAULT 3", access_count:zero, last_accessed_at:zero,
      obsolete:zero, tier:"INTEGER NOT NULL DEFAULT 2", about_qq:empty, about_name:empty,
      source:"TEXT NOT NULL DEFAULT 'tool'", tags:empty, embedding:"BLOB",
      status:"TEXT NOT NULL DEFAULT 'fact'", speaker_qq:empty, said_at:zero,
      valid_from:empty, valid_until:empty, superseded_by:zero, follow_up_at:zero,
      follow_up_question:empty, follow_up_done:zero, quote:empty, memory_scope:empty,
      hit_days:zero, last_hit_day:empty, assoc_seen:zero, tier_since:zero,
      compressed_into:"INTEGER", history_json:list, archived_at:zero,
      embedding_model:empty, embedding_dim:zero, last_shown_at:zero, bot_id:empty,
    },
    user_profiles: {
      alias:empty, style:empty, persona:empty, handle:empty, like_status:empty, birthday:empty,
      is_automated:zero, evidence_json:empty, affinity:"REAL NOT NULL DEFAULT 60",
      affinity_events_json:list, tags_json:list, owner_fields_json:list,
      wiki_card:empty, wiki_updated_at:zero, wiki_sources_json:list, bot_id:empty,
    },
    chat_impressions: { provenance_json:empty, isolated_json:empty, bot_id:empty },
    bot_group_replies: { provenance_json:empty, bot_id:empty },
    memory_relations: { bot_id:empty },
    memory_distill_cursors: { bot_id:empty },
    memory_recall_log: { bot_id:empty },
  };
  const definitions = table => Object.entries(columns[table]).map(([key, ddl]) => key+" "+ddl).join(", ");
  function upgrade(table, fields = columns[table]) {
    const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
    for (const [key, ddl] of Object.entries(fields)) {
      if (!existing.has(key)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${key} ${ddl}`);
    }
  }
  const chatSessionsDdl = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
      chat_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      last_active_at INTEGER NOT NULL,
      ${definitions("chat_sessions")},
      PRIMARY KEY (context_bot_id, chat_key)
    )`;
  const userProfilesDdl = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
      user_id TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      impression TEXT NOT NULL DEFAULT '',
      relationship TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      ${definitions("user_profiles")},
      PRIMARY KEY (bot_id, user_id)
    )`;
  const chatImpressionsDdl = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
      chat_key TEXT NOT NULL,
      vibe TEXT NOT NULL DEFAULT '',
      topics TEXT NOT NULL DEFAULT '',
      impression TEXT NOT NULL DEFAULT '',
      short_term TEXT NOT NULL DEFAULT '',
      short_term_through INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      ${definitions("chat_impressions")},
      PRIMARY KEY (bot_id, chat_key)
    )`;
  const distillCursorsDdl = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
      chat_key TEXT NOT NULL,
      last_log_id INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER NOT NULL DEFAULT 0,
      ${definitions("memory_distill_cursors")},
      PRIMARY KEY (bot_id, chat_key)
    )`;
  db.exec(`
    ${chatSessionsDdl("chat_sessions")};
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      ${definitions("memories")}
    );
    CREATE TABLE IF NOT EXISTS no_memory_users (
      user_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    ${userProfilesDdl("user_profiles")};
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
    ${distillCursorsDdl("memory_distill_cursors")};
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL DEFAULT '',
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
      obsolete INTEGER NOT NULL DEFAULT 0,
      ${definitions("memory_relations")}
    );
    ${chatImpressionsDdl("chat_impressions")};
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

  upgrade("chat_log", { memory_visible:"INTEGER NOT NULL DEFAULT 1", is_bot:zero, bot_id:empty, rotation_done:zero });
  installConversationSchema(db);
  installAffinitySchema(db, (_, table, name, ddl) => upgrade(table, {[name]:ddl}));
  upgrade("chat_context", {reset_at:zero, pending_at_reset:zero});
  // Preserve old reset boundaries even after log retention removes the marker.
  db.prepare(`UPDATE chat_context SET reset_at=COALESCE(
    (SELECT NULLIF(created_at,0) FROM chat_log l WHERE l.id=chat_context.reset_after AND l.chat_key=chat_context.chat_key),?)
    WHERE reset_after>0 AND reset_at=0`).run(Date.now());
  // Legacy sessions predate both turn_count and persona_id. Keep their ALTER order.
  const session = columns.chat_sessions;
  upgrade("chat_sessions", {context_tokens:session.context_tokens, context_bot_id:session.context_bot_id, ...session});
  upgrade("memories");
  upgrade("user_profiles");
  upgrade("memory_relations");
  upgrade("memory_distill_cursors");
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
      delivered_at INTEGER NOT NULL,
      ${definitions("bot_group_replies")}
    );
    CREATE INDEX IF NOT EXISTS idx_bot_replies_delivered ON bot_group_replies(delivered_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bot_replies_chat_mid ON bot_group_replies(chat_key, message_id);
    CREATE TABLE IF NOT EXISTS memory_recall_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      where_key TEXT NOT NULL DEFAULT '',
      query TEXT NOT NULL DEFAULT '',
      hits_json TEXT NOT NULL DEFAULT '[]',
      shown_ids_json TEXT NOT NULL DEFAULT '[]',
      ${definitions("memory_recall_log")}
    );
  `);

  upgrade("chat_log", {distill_deferred:zero});
  upgrade("bot_group_replies");
  upgrade("chat_impressions");
  upgrade("memory_recall_log");

  // Losslessly upgrade single-column PK tables to per-account composite PKs.
  const rebuildTable = (table, ddlFn) => {
    const tmp = table + "__acct_v2";
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
    const colList = cols.map(c => `"${c}"`).join(", ");
    db.exec(`DROP TABLE IF EXISTS ${tmp}`);
    db.exec(ddlFn(tmp));
    db.exec(`INSERT INTO ${tmp} (${colList}) SELECT ${colList} FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
  };
  if (tablePkCount(db, "chat_sessions") !== 2) rebuildTable("chat_sessions", chatSessionsDdl);
  if (tablePkCount(db, "user_profiles") !== 2) rebuildTable("user_profiles", userProfilesDdl);
  if (tablePkCount(db, "chat_impressions") !== 2) rebuildTable("chat_impressions", chatImpressionsDdl);
  if (tablePkCount(db, "memory_distill_cursors") !== 2) {
    const tmp = "memory_distill_cursors__acct_v2";
    db.exec(`DROP TABLE IF EXISTS ${tmp}`);
    db.exec(distillCursorsDdl(tmp));
    const ins = db.prepare(`INSERT INTO ${tmp}(chat_key,last_log_id,last_run_at,bot_id) VALUES(?,?,?,?)
      ON CONFLICT(bot_id,chat_key) DO UPDATE SET
        last_log_id=MAX(${tmp}.last_log_id,excluded.last_log_id),
        last_run_at=MAX(${tmp}.last_run_at,excluded.last_run_at)`);
    for (const row of db.prepare("SELECT chat_key,last_log_id,last_run_at,bot_id FROM memory_distill_cursors").all()) {
      let ck = String(row.chat_key || "");
      let b = String(row.bot_id || "").trim();
      if (!b && ck.startsWith("bot:")) {
        const secondColon = ck.indexOf(":", 4);
        if (secondColon > 4) {
          const candidateBot = ck.slice(4, secondColon);
          if (VALID_BOT_ID_RE.test(candidateBot)) {
            b = candidateBot;
            ck = ck.slice(secondColon + 1);
          }
        }
      }
      ins.run(ck, Number(row.last_log_id) || 0, Number(row.last_run_at) || 0, b);
    }
    db.exec("DROP TABLE memory_distill_cursors");
    db.exec(`ALTER TABLE ${tmp} RENAME TO memory_distill_cursors`);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_distill_deferred ON chat_log(chat_key,id) WHERE distill_deferred=1;
    CREATE INDEX IF NOT EXISTS idx_chat_room_bot_visible_time ON chat_log(chat_key, bot_id, created_at DESC, id DESC) WHERE memory_visible=1 AND is_bot=0;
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
  db.exec(EARLY_ROOM_INDEXES);
  db.exec(ACCOUNT_ISOLATION_INDEXES);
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
  // One-time persistent legacy account attribution. Bind rows only when reliable
  // per-row or DB-level single-account provenance exists. Never guess or delete
  // ambiguous/unattributed rows: leave them isolated with bot_id='' for explicit claim.
  if (!db.prepare("SELECT 1 FROM app_meta WHERE key='account_isolation_v1'").get()) {
    inSavepoint(db, () => {
      const cfg = loadConfig();
      // 1) Per-row reliable provenance
      const logBotById = db.prepare("SELECT bot_id FROM chat_log WHERE id=? AND bot_id<>''");
      const bindReply = db.prepare("UPDATE bot_group_replies SET bot_id=? WHERE id=? AND bot_id=''");
      for (const row of db.prepare("SELECT id,provenance_json FROM bot_group_replies WHERE bot_id=''").all()) {
        const prov = parseRecord(row.provenance_json);
        let owner = VALID_BOT_ID_RE.test(String(prov?.bot || "")) ? String(prov.bot) : "";
        if (!owner && Number.isSafeInteger(prov?.logId) && prov.logId > 0) {
          const found = String(logBotById.get(prov.logId)?.bot_id || "");
          if (VALID_BOT_ID_RE.test(found)) owner = found;
        }
        if (owner) bindReply.run(owner, row.id);
      }
      const hasImp = db.prepare("SELECT 1 FROM chat_impressions WHERE bot_id=? AND chat_key=?");
      const bindImp = db.prepare("UPDATE chat_impressions SET bot_id=? WHERE bot_id='' AND chat_key=?");
      for (const row of db.prepare("SELECT chat_key,provenance_json,isolated_json FROM chat_impressions WHERE bot_id=''").all()) {
        const prov = parseRecord(row.provenance_json);
        const held = parseRecord(row.isolated_json);
        const bots = new Set();
        let anyMissing = false;
        for (const k of ["vibe","topics","impression","short_term"]) {
          if (prov[k]) {
            const b = String(prov[k]?.bot || "").trim();
            if (VALID_BOT_ID_RE.test(b)) bots.add(b);
            else anyMissing = true;
          }
          if (Array.isArray(held[k])) {
            for (const item of held[k]) {
              const b = String(item?.source?.bot || "").trim();
              if (VALID_BOT_ID_RE.test(b)) bots.add(b);
              else anyMissing = true;
            }
          }
        }
        if (!anyMissing && bots.size === 1) {
          const owner = [...bots][0];
          if (!hasImp.get(owner, row.chat_key)) bindImp.run(owner, row.chat_key);
        }
      }
      const cursorOwnerMeta = String(db.prepare("SELECT value FROM app_meta WHERE key='distill_cursor_owner'").get()?.value || "").trim();
      const hasCursor = db.prepare("SELECT 1 FROM memory_distill_cursors WHERE bot_id=? AND chat_key=?");
      const bindCursor = db.prepare("UPDATE memory_distill_cursors SET bot_id=? WHERE bot_id='' AND chat_key=?");
      const logBotAt = db.prepare("SELECT bot_id FROM chat_log WHERE id=? AND chat_key=? AND bot_id<>''");
      for (const row of db.prepare("SELECT chat_key,last_log_id FROM memory_distill_cursors WHERE bot_id=''").all()) {
        let owner = "";
        if (row.last_log_id > 0) {
          const found = String(logBotAt.get(row.last_log_id, row.chat_key)?.bot_id || "");
          if (VALID_BOT_ID_RE.test(found)) owner = found;
        }
        if (!owner && VALID_BOT_ID_RE.test(cursorOwnerMeta)) owner = cursorOwnerMeta;
        if (owner && !hasCursor.get(owner, row.chat_key)) bindCursor.run(owner, row.chat_key);
      }

      // 2) Reliable DB-level single-account provenance (never guesses from an empty DB)
      const dbBots = new Set();
      let ambiguous = cursorOwnerMeta === "unassigned";
      const addBot = (raw) => {
        const s = String(raw || "").trim();
        if (VALID_BOT_ID_RE.test(s)) dbBots.add(s);
      };
      const botSources = [
        "SELECT DISTINCT bot_id AS b FROM chat_log WHERE bot_id<>''",
        "SELECT DISTINCT sender_id AS b FROM chat_log WHERE is_bot=1 AND sender_id<>'' AND sender_id<>'bot'",
        "SELECT DISTINCT context_bot_id AS b FROM chat_sessions WHERE context_bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM chat_context WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM chat_episodes WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM memories WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM memory_relations WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM user_profiles WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM chat_impressions WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM bot_group_replies WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM memory_distill_cursors WHERE bot_id<>''",
        "SELECT DISTINCT bot_id AS b FROM memory_recall_log WHERE bot_id<>''",
      ];
      for (const sql of botSources) {
        for (const r of db.prepare(sql).all()) addBot(r.b);
      }
      if (VALID_BOT_ID_RE.test(cursorOwnerMeta)) dbBots.add(cursorOwnerMeta);
      for (const r of db.prepare(`SELECT key FROM app_meta WHERE key GLOB 'mimic_approved:*'
          OR key GLOB 'mimic_sources:*' OR key GLOB 'weekly_mem_audit_progress:*'
          OR key GLOB 'weekly_mem_audit_done_reset_key:*'`).all()) {
        const tail = String(r.key || "").split(":")[1] || "";
        addBot(tail);
      }
      const cfgAccounts = new Set(
        [cfg.botQQ, ...Object.keys(cfg.accounts || {})]
          .map(s => String(s || "").trim())
          .filter(s => VALID_BOT_ID_RE.test(s)),
      );
      const soleDbBot = !ambiguous && dbBots.size === 1 ? [...dbBots][0] : "";
      const reliableSingleOwner = soleDbBot && (cfgAccounts.size === 0 || (cfgAccounts.size === 1 && cfgAccounts.has(soleDbBot)))
        ? soleDbBot
        : "";
      if (reliableSingleOwner) {
        db.prepare("UPDATE memories SET bot_id=? WHERE bot_id=''").run(reliableSingleOwner);
        db.prepare("UPDATE memory_relations SET bot_id=? WHERE bot_id=''").run(reliableSingleOwner);
        db.prepare("UPDATE bot_group_replies SET bot_id=? WHERE bot_id=''").run(reliableSingleOwner);
        db.prepare("UPDATE memory_recall_log SET bot_id=? WHERE bot_id=''").run(reliableSingleOwner);
        db.prepare("UPDATE chat_log SET bot_id=? WHERE bot_id=''").run(reliableSingleOwner);
        db.prepare(`UPDATE user_profiles SET bot_id=? WHERE bot_id=''
          AND NOT EXISTS (SELECT 1 FROM user_profiles u2 WHERE u2.bot_id=? AND u2.user_id=user_profiles.user_id)`)
          .run(reliableSingleOwner, reliableSingleOwner);
        db.prepare(`UPDATE chat_sessions SET context_bot_id=? WHERE context_bot_id=''
          AND NOT EXISTS (SELECT 1 FROM chat_sessions s2 WHERE s2.context_bot_id=? AND s2.chat_key=chat_sessions.chat_key)`)
          .run(reliableSingleOwner, reliableSingleOwner);
        db.prepare(`UPDATE chat_impressions SET bot_id=? WHERE bot_id=''
          AND NOT EXISTS (SELECT 1 FROM chat_impressions i2 WHERE i2.bot_id=? AND i2.chat_key=chat_impressions.chat_key)`)
          .run(reliableSingleOwner, reliableSingleOwner);
        db.prepare(`UPDATE memory_distill_cursors SET bot_id=? WHERE bot_id=''
          AND NOT EXISTS (SELECT 1 FROM memory_distill_cursors c2 WHERE c2.bot_id=? AND c2.chat_key=memory_distill_cursors.chat_key)`)
          .run(reliableSingleOwner, reliableSingleOwner);
      }
      db.prepare("INSERT OR IGNORE INTO app_meta(key,value) VALUES ('account_isolation_v1',?)")
        .run(JSON.stringify({ owner: reliableSingleOwner || "unassigned", dbBots: [...dbBots].sort() }));
    });
  }
  // Never lower an unknown schema version on a database from a newer build.
  if (db.prepare("PRAGMA user_version").get().user_version < 2) db.exec("PRAGMA user_version=2");
}

const LEGACY_CLAIM_TABLES = Object.freeze([
  { name: "memories", botCol: "bot_id", keyCol: "id", composite: false },
  { name: "memory_relations", botCol: "bot_id", keyCol: "id", composite: false },
  { name: "user_profiles", botCol: "bot_id", keyCol: "user_id", composite: true },
  { name: "chat_sessions", botCol: "context_bot_id", keyCol: "chat_key", composite: true },
  { name: "chat_impressions", botCol: "bot_id", keyCol: "chat_key", composite: true },
  { name: "memory_distill_cursors", botCol: "bot_id", keyCol: "chat_key", composite: true },
  { name: "bot_group_replies", botCol: "bot_id", keyCol: "id", composite: false },
  { name: "memory_recall_log", botCol: "bot_id", keyCol: "id", composite: false },
  { name: "chat_log", botCol: "bot_id", keyCol: "id", composite: false },
]);

export function inspectLegacyUnattributedRecords({ sampleLimit = 10 } = {}) {
  const db = getDb();
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(sampleLimit) || 10)));
  const summary = {};
  let total = 0;
  for (const t of LEGACY_CLAIM_TABLES) {
    const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t.name} WHERE ${t.botCol}=''`).get()?.n) || 0;
    total += count;
    const samples = count > 0
      ? db.prepare(`SELECT ${t.keyCol} AS key FROM ${t.name} WHERE ${t.botCol}='' LIMIT ?`).all(limit).map(r => r.key)
      : [];
    summary[t.name] = { count, samples };
  }
  return { ok: true, total, tables: summary };
}

export function claimLegacyAccountRecords(targetBotId, { tables = null, ids = null, dryRun = false, confirmed = false } = {}) {
  const bot = String(targetBotId || "").trim();
  if (!VALID_BOT_ID_RE.test(bot)) return { ok: false, reason: "invalid_bot_id" };
  if (!dryRun && confirmed !== true) return { ok: false, reason: "confirmation_required" };
  const db = getDb();
  const selected = Array.isArray(tables) && tables.length
    ? LEGACY_CLAIM_TABLES.filter(t => tables.includes(t.name))
    : LEGACY_CLAIM_TABLES;
  if (!selected.length) return { ok: false, reason: "no_tables_selected" };
  return inSavepoint(db, () => {
    const claimed = {};
    const conflicts = {};
    let totalClaimed = 0;
    for (const t of selected) {
      const idFilter = ids && typeof ids === "object" && Array.isArray(ids[t.name]) && ids[t.name].length
        ? ids[t.name] : null;
      const whereId = idFilter ? ` AND ${t.keyCol} IN (${idFilter.map(() => "?").join(",")})` : "";
      const params = idFilter ? idFilter : [];
      if (t.composite) {
        const colliding = db.prepare(`SELECT a.${t.keyCol} AS key FROM ${t.name} a
          WHERE a.${t.botCol}=''${whereId}
            AND EXISTS (SELECT 1 FROM ${t.name} b WHERE b.${t.botCol}=? AND b.${t.keyCol}=a.${t.keyCol})`)
          .all(...params, bot).map(r => r.key);
        const eligible = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t.name} a
          WHERE a.${t.botCol}=''${whereId}
            AND NOT EXISTS (SELECT 1 FROM ${t.name} b WHERE b.${t.botCol}=? AND b.${t.keyCol}=a.${t.keyCol})`)
          .get(...params, bot)?.n) || 0;
        if (!dryRun && eligible > 0) {
          db.prepare(`UPDATE ${t.name} SET ${t.botCol}=? WHERE ${t.botCol}=''${whereId}
            AND NOT EXISTS (SELECT 1 FROM ${t.name} b WHERE b.${t.botCol}=? AND b.${t.keyCol}=${t.name}.${t.keyCol})`)
            .run(bot, ...params, bot);
        }
        claimed[t.name] = eligible;
        if (colliding.length) conflicts[t.name] = colliding;
        totalClaimed += eligible;
      } else {
        const eligible = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t.name} WHERE ${t.botCol}=''${whereId}`)
          .get(...params)?.n) || 0;
        if (!dryRun && eligible > 0) {
          db.prepare(`UPDATE ${t.name} SET ${t.botCol}=? WHERE ${t.botCol}=''${whereId}`).run(bot, ...params);
        }
        claimed[t.name] = eligible;
        totalClaimed += eligible;
      }
    }
    if (!dryRun && totalClaimed > 0) {
      let log = [];
      try {
        const prev = JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key='legacy_claim_audit_log'").get()?.value || "[]");
        if (Array.isArray(prev)) log = prev;
      } catch {}
      log.push({ at: Date.now(), targetBotId: bot, claimed, conflicts });
      db.prepare("INSERT INTO app_meta(key,value) VALUES('legacy_claim_audit_log',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(JSON.stringify(log.slice(-64)));
      bumpMemoryVersion(db);
    }
    return { ok: true, dryRun: Boolean(dryRun), targetBotId: bot, totalClaimed, claimed, conflicts };
  });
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

export function getChatSession(chatKey, botId = undefined) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return null;
  const row = db
    .prepare("SELECT conversation_id, last_active_at, turn_count, persona_id, seen_state_json FROM chat_sessions WHERE chat_key=? AND context_bot_id=?")
    .get(String(chatKey), bot);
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

export function upsertChatSession(chatKey, conversationId, personaId = "", turnCount = 1, lastActiveAt = null, botId = undefined) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return false;
  const ts = Number.isFinite(Number(lastActiveAt)) && Number(lastActiveAt) > 0 ? Number(lastActiveAt) : Date.now();
  db.prepare(
    `INSERT INTO chat_sessions (chat_key, conversation_id, last_active_at, turn_count, persona_id, seen_state_json, context_bot_id, context_tokens)
     VALUES (?, ?, ?, ?, ?, '', ?, 0)
     ON CONFLICT(context_bot_id, chat_key) DO UPDATE SET
       seen_state_json = CASE WHEN chat_sessions.conversation_id = excluded.conversation_id
         AND chat_sessions.context_bot_id = excluded.context_bot_id THEN chat_sessions.seen_state_json ELSE '' END,
       context_tokens = CASE WHEN chat_sessions.conversation_id = excluded.conversation_id
         AND chat_sessions.context_bot_id = excluded.context_bot_id THEN COALESCE(chat_sessions.context_tokens,0) ELSE 0 END,
       conversation_id = excluded.conversation_id,
       last_active_at = excluded.last_active_at,
       turn_count = excluded.turn_count,
       persona_id = excluded.persona_id`,
  ).run(String(chatKey), String(conversationId), ts, Math.max(0, Number(turnCount) || 0),
    String(personaId || ""), bot);
  return true;
}

export function saveChatSessionSeenState(chatKey, conversationId, seenState, botId = undefined) {
  if (!chatKey || !conversationId || !seenState || typeof seenState !== "object") return false;
  try {
    const db = getDb();
    const bot = resolveWriteBotId(db, botId);
    if (!bot) return false;
    const raw = JSON.stringify(seenState);
    const res = db
      .prepare("UPDATE chat_sessions SET seen_state_json = ? WHERE context_bot_id = ? AND chat_key = ? AND conversation_id = ?")
      .run(raw, bot, String(chatKey), String(conversationId));
    return Number(res.changes || 0) > 0;
  } catch {
    return false;
  }
}

// End this exact ACP session without changing the reset fence or the ledger.
export function retireChatSession(chatKey, session, botId) {
  const cleanBot = String(botId || "").trim();
  if (!VALID_BOT_ID_RE.test(cleanBot) || !session?.conversationId) return false;
  return getDb().prepare(`DELETE FROM chat_sessions WHERE chat_key=? AND context_bot_id=?
    AND conversation_id=? AND last_active_at=? AND turn_count=? AND persona_id=?`)
    .run(chatKey, cleanBot, session.conversationId, session.lastActiveAt,
      session.turnCount, session.personaId).changes === 1;
}

// Capture before any asynchronous work, including an existing rotation.
export function captureChatResetPoint(chatKey, botId = undefined) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  const afterId = bot
    ? (db.prepare("SELECT MAX(id) AS id FROM chat_log WHERE chat_key=? AND bot_id=?").get(String(chatKey), bot)?.id || 0)
    : 0;
  return { afterId, at: Date.now() };
}

export function deleteChatSession(chatKey, point = null, botId = undefined) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return false;
  return inSavepoint(db, () => {
    resetConversationContext(db, String(chatKey), bot, point);
    // A manual reset may leave earlier human rows for the scheduled job.
    // Protect their high-water mark without replaying them in the new chat.
    let pending = 0;
    if (point && /^(?:private|group):\d{5,15}$/.test(chatKey)) {
      pending = db.prepare(`SELECT MAX(id) AS id FROM memory_chat_log WHERE chat_key=?
        AND bot_id=? AND is_bot=0 AND rotation_done=0 AND id>? AND id<=?
        AND trim(text) NOT LIKE '/%' AND trim(text) NOT LIKE '@%/reset%'`)
        .get(String(chatKey),bot,getDistillCursor(chatKey, bot).lastLogId,point.afterId)?.id || 0;
    }
    db.prepare("UPDATE chat_context SET pending_at_reset=? WHERE chat_key=? AND bot_id=?")
      .run(pending,String(chatKey),bot);
    const res = db.prepare("DELETE FROM chat_sessions WHERE chat_key = ? AND context_bot_id = ?").run(String(chatKey), bot);
    return Number(res.changes || 0) > 0;
  });
}

export function listChatSessions(selfId = "") {
  const db = getDb();
  const requested = String(selfId || "").trim();
  const botId = requested ? (VALID_BOT_ID_RE.test(requested) ? requested : "") : getActiveBotId(db);
  if (!botId) return [];
  const activeRows = db
    .prepare("SELECT chat_key, conversation_id, last_active_at, turn_count, persona_id FROM chat_sessions WHERE context_bot_id = ?")
    .all(botId);
  const logRows = db.prepare(
        `SELECT chat_key,
                COUNT(*) AS total_messages,
                MAX(created_at) AS last_log_at,
                (SELECT sender_name FROM chat_log l2
                 WHERE l2.chat_key = chat_log.chat_key
                   AND l2.bot_id=?
                   AND l2.sender_id != 'bot' AND l2.sender_id != ?
                 ORDER BY l2.id DESC LIMIT 1) AS last_sender_name
         FROM chat_log
         WHERE bot_id=?
         GROUP BY chat_key`,
      ).all(botId,botId,botId);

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
  const row = readStatement(db, "SELECT value FROM app_meta WHERE key = ?").get(String(key));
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

export function appendChatLog({ chatKey, senderId, senderName, messageId = "", text, isBot = false, botId = undefined,
    visible = true, affinityTarget = "", replyToId = "", botReplyTo = "" }) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) return 0;
  const cfg = loadConfig();
  if (cleanKey.startsWith("group:") && !isGroupAllowedForHistory(cleanKey.slice(6), cfg)) return 0;
  const db = getDb();
  const explicit = botId !== undefined ? String(botId ?? "").trim() : "";
  const bot = explicit ? (VALID_BOT_ID_RE.test(explicit) ? explicit : "") : getActiveBotId(db);
  if (!bot) return 0;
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
  const insertedId = Number(res?.lastInsertRowid) || 1;
  if (row.memory_visible === 1) {
    try {
      indexFtsLogRow(db, {
        id: insertedId,
        bot_id: bot,
        chat_key: cleanKey,
        sender_name: String(senderName || senderId),
        text: row.text,
        memory_visible: row.memory_visible,
      });
    } catch {}
  }
  return insertedId;
}

export function discardPendingAffinity() {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return 0;
  return db.prepare("UPDATE chat_log SET affinity_pending=0 WHERE bot_id=? AND affinity_pending>0").run(bot).changes;
}

export function clearChatLogs({ chatKey = "", olderThanMs = 0 } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return { deleted: 0 };
  const cleanKey = String(chatKey || "").trim();
  const cutoff = olderThanMs > 0 ? Date.now() - Number(olderThanMs) : 0;
  return inSavepoint(db, () => {
    let victimRows;
    let res;
    if (cleanKey && cutoff > 0) {
      victimRows = db.prepare("SELECT id FROM chat_log WHERE bot_id=? AND chat_key=? AND created_at < ?").all(bot, cleanKey, cutoff);
      res = db.prepare("DELETE FROM chat_log WHERE bot_id=? AND chat_key=? AND created_at < ?").run(bot, cleanKey, cutoff);
    } else if (cleanKey) {
      victimRows = db.prepare("SELECT id FROM chat_log WHERE bot_id=? AND chat_key=?").all(bot, cleanKey);
      res = db.prepare("DELETE FROM chat_log WHERE bot_id=? AND chat_key=?").run(bot, cleanKey);
    } else if (cutoff > 0) {
      victimRows = db.prepare("SELECT id FROM chat_log WHERE bot_id=? AND created_at < ?").all(bot, cutoff);
      res = db.prepare("DELETE FROM chat_log WHERE bot_id=? AND created_at < ?").run(bot, cutoff);
    } else {
      victimRows = db.prepare("SELECT id FROM chat_log WHERE bot_id=?").all(bot);
      res = db.prepare("DELETE FROM chat_log WHERE bot_id=?").run(bot);
      setAppMeta("last_weekly_chat_log_clear_at", String(Date.now()));
    }
    if (victimRows.length > 0) {
      const victimIds = victimRows.map(r => Number(r.id)).filter(n => n > 0);
      detachAgedLogRefs(db, { botId: bot, logIds: victimIds });
      clearRecallEvidence(db, { logIds: new Set(victimIds), botId: bot });
    }
    if (cutoff === 0) {
      if (cleanKey) {
        db.prepare("DELETE FROM memory_distill_cursors WHERE bot_id=? AND chat_key=?").run(bot, cleanKey);
      } else {
        db.prepare("DELETE FROM memory_distill_cursors WHERE bot_id=?").run(bot);
      }
    }
    return { deleted: Number(res?.changes || 0) };
  });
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
    const bot = resolveWriteBotId(ledger, cfg?.botQQ !== undefined ? cfg.botQQ : undefined);
    // Only age the current account's accessible history. In particular, a
    // de-listed group or a blocked participant must be recoverable.
    let aged = 0;
    if (retentionDays > 0 && bot) {
      aged = inSavepoint(ledger, () => {
        const cutoff = now - retentionDays * DAY_MS;
        const victimRows = ledger.prepare(
          "SELECT id FROM memory_chat_log WHERE distill_deferred=0 AND created_at < ? AND bot_id=?",
        ).all(cutoff, bot);
        if (!victimRows.length) return 0;
        const logIds = victimRows.map(r => r.id);
        const del = Number(ledger.prepare(`DELETE FROM chat_log WHERE id IN (SELECT id FROM memory_chat_log
          WHERE distill_deferred=0 AND created_at < ? AND bot_id=?)`).run(cutoff, bot).changes || 0);
        detachAgedLogRefs(ledger, { botId: bot, logIds });
        return del;
      });
    }
    // Physically purge very old obsolete memories & token stats (>90 days) to bound DB size,
    // strictly preserving revocation_fence > 0 boundaries so revoked claims can never resurrect.
    const db = getDb();
    const ninetyDaysAgo = now - 90 * 24 * 3600 * 1000;
    try {
      if (bot) {
        db.prepare("DELETE FROM memories WHERE bot_id=? AND obsolete = 1 AND revocation_fence = 0 AND archived_at > 0 AND archived_at < ? AND memory_allowed(scope,about_qq,speaker_qq)").run(bot, ninetyDaysAgo);
        db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=? AND status!='pending' AND created_at < ?").run(bot, now - 7 * DAY_MS);
      }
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

export function getRecentChatLog(chatKey, limit = 50) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 50));
  return db
    .prepare("SELECT id, sender_id, sender_name, message_id, text, created_at FROM memory_chat_log WHERE chat_key = ? AND bot_id=? ORDER BY id DESC LIMIT ?")
    .all(String(chatKey), bot, safeLimit)
    .reverse();
}

export function purgeChatLogMessages(chatKey, messageIds = [], fallbackSenderIds = []) {
  const db = getDb();
  const bot = getActiveBotId(db);
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey || !bot) return 0;
  return inSavepoint(db, () => {
    let removed = 0;
    const purgedIds = [];
    const cleanMids = [...new Set((messageIds || []).map((m) => String(m || "").trim()).filter(Boolean))];
    if (cleanMids.length > 0) {
      const placeholders = cleanMids.map(() => "?").join(", ");
      const found = db.prepare(`SELECT id FROM chat_log WHERE bot_id = ? AND chat_key = ? AND message_id IN (${placeholders})`)
        .all(bot, cleanKey, ...cleanMids);
      for (const r of found) purgedIds.push(r.id);
      const res = db
        .prepare(`DELETE FROM chat_log WHERE bot_id = ? AND chat_key = ? AND message_id IN (${placeholders})`)
        .run(bot, cleanKey, ...cleanMids);
      removed += Number(res.changes || 0);
    }
    const cleanSids = [...new Set((fallbackSenderIds || []).map((s) => String(s || "").trim()).filter(Boolean))];
    if (removed === 0 && cleanSids.length > 0) {
      const cutoff = Date.now() - 2 * 60 * 1000;
      const placeholders = cleanSids.map(() => "?").join(", ");
      const found = db.prepare(`SELECT id FROM chat_log WHERE bot_id = ? AND chat_key = ? AND created_at >= ? AND sender_id IN (${placeholders})`)
        .all(bot, cleanKey, cutoff, ...cleanSids);
      for (const r of found) purgedIds.push(r.id);
      const res = db
        .prepare(`DELETE FROM chat_log WHERE bot_id = ? AND chat_key = ? AND created_at >= ? AND sender_id IN (${placeholders})`)
        .run(bot, cleanKey, cutoff, ...cleanSids);
      removed += Number(res.changes || 0);
    }
    if (purgedIds.length > 0) {
      const retiredMemIds = new Set();
      revokeLogRefs(db, {
        botId: bot,
        logIds: purgedIds,
        reason: "purged",
        fenceAt: Date.now(),
        onRetireRows: (retired) => {
          retireDerivedFacts(db, retired);
          for (const r of retired || []) {
            if (Number(r?.id) > 0) retiredMemIds.add(Number(r.id));
          }
        },
      });
      clearRecallEvidence(db, {
        ids: retiredMemIds,
        logIds: new Set(purgedIds.map(Number).filter(n => n > 0)),
        botId: bot,
      });
    }
    if (removed > 0) {
      clearDerivedContext(db, [cleanKey], bot);
      bumpMemoryVersion(db);
    }
    return removed;
  });
}

function storedDistillCursor(db, key, bot) {
  if (!bot) return null;
  return db.prepare("SELECT last_log_id,last_run_at FROM memory_distill_cursors WHERE bot_id=? AND chat_key=?")
    .get(bot, key);
}

// The persistent cursor only moves forward. A resumed conversation exposes a
// read position before its earliest newly eligible exception, without replaying
// all intervening messages. A blocked row is never acknowledged as processed.
export function getDistillCursor(chatKey, botId = undefined) {
  const db = getDb(), key = String(chatKey);
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { chatKey: key, lastLogId: 0, lastRunAt: 0 };
  const row = storedDistillCursor(db, key, bot);
  const high = Number(row?.last_log_id) || 0;
  const suspended = high && db.prepare(`SELECT d.id FROM main.chat_log d INDEXED BY idx_distill_deferred
    CROSS JOIN memory_chat_log l ON l.id=d.id
    WHERE d.distill_deferred=1 AND d.chat_key=? AND d.id<=? AND d.rotation_done=0
      AND d.bot_id=? ORDER BY d.id LIMIT 1`).get(key, high, bot);
  return {chatKey:key,lastLogId:suspended?.id ? suspended.id-1 : high,lastRunAt:Number(row?.last_run_at)||0};
}

export function updateDistillCursor(chatKey, lastLogId, afterLogId = 0, botId = undefined) {
  const db = getDb(), key = String(chatKey);
  if (!memoryScopeAllowed(key)) return;
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return;
  const through=Math.max(0,Number(lastLogId)||0);
  return inSavepoint(db,()=>{
    const prior=Number(storedDistillCursor(db,key,bot)?.last_log_id)||0;
    const start=Math.max(0,Number(afterLogId) || 0);
    // An async queue may carry an old start past rows just re-enabled.
    // Acknowledge only the interval actually read by this batch.
    if (start>prior) db.prepare(`UPDATE chat_log SET distill_deferred=1
      WHERE chat_key=? AND id>? AND id<=? AND bot_id=?
      AND rotation_done=0 AND memory_visible=1 AND distill_deferred=0`)
      .run(key,prior,Math.min(start,through),bot);
    if (through>prior && memoryExcludedIds().size) {
      // Inspect just this new interval. Include replies quoting suspended
      // speakers as well as their own lines. The originals remain untouched.
      db.prepare(`UPDATE chat_log SET distill_deferred=1
        WHERE chat_key=? AND id>? AND id<=? AND bot_id=?
        AND rotation_done=0 AND memory_visible=1 AND distill_deferred=0
        AND id NOT IN (SELECT id FROM memory_chat_log WHERE chat_key=? AND id>? AND id<=?)`)
        .run(key,prior,through,bot,key,prior,through);
    }
    if (start<Math.min(prior,through)) {
      db.prepare(`UPDATE chat_log SET distill_deferred=0 WHERE id IN (
        SELECT d.id FROM main.chat_log d INDEXED BY idx_distill_deferred
        CROSS JOIN memory_chat_log l ON l.id=d.id
        WHERE d.distill_deferred=1 AND d.chat_key=? AND d.id>? AND d.id<=?
          AND d.bot_id=?)`).run(key,start,Math.min(prior,through),bot);
    }
    db.prepare(`INSERT INTO memory_distill_cursors (bot_id,chat_key,last_log_id,last_run_at) VALUES (?,?,?,?)
      ON CONFLICT(bot_id,chat_key) DO UPDATE SET last_log_id=MAX(memory_distill_cursors.last_log_id,excluded.last_log_id),
        last_run_at=excluded.last_run_at`).run(bot,key,through,Date.now());
  });
}

export function listDistillCandidates(minNewMessages = 16, maxChats = 3, { idleFallbackMs = 0, minIdleMessages = 10, allowChatKey = null } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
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
       WHERE bot_id=? AND chat_key NOT LIKE '%:work'
     ), boundaries AS MATERIALIZED (
       SELECT r.chat_key,COALESCE(c.last_log_id,0) AS last_log_id,COALESCE(c.last_run_at,0) AS last_run_at
       FROM rooms r LEFT JOIN memory_distill_cursors c ON c.bot_id=? AND c.chat_key = r.chat_key
       WHERE memory_allowed(r.chat_key,'','')
     ), pending AS (
       SELECT l.chat_key,l.id,l.created_at,c.last_log_id AS start,c.last_run_at
       FROM boundaries c CROSS JOIN memory_chat_log l ON l.chat_key=c.chat_key AND l.id>c.last_log_id
       WHERE l.memory_visible=1 AND l.rotation_done=0 AND l.bot_id=?
       UNION ALL
       SELECT d.chat_key,d.id,d.created_at,d.id-1,c.last_run_at
       FROM main.chat_log d INDEXED BY idx_distill_deferred
         CROSS JOIN memory_chat_log l ON l.id=d.id
         JOIN boundaries c ON c.chat_key=d.chat_key AND d.id<=c.last_log_id
       WHERE d.distill_deferred=1 AND d.rotation_done=0 AND d.bot_id=?
     )
     SELECT chat_key AS chatKey,COUNT(*) AS newCount,MAX(id) AS maxLogId,
            MIN(start) AS lastLogId,last_run_at AS lastRunAt
     FROM pending GROUP BY chat_key
     HAVING COUNT(*) >= ? OR (COUNT(*) >= ? AND MAX(last_run_at, MIN(created_at)) <= ?)
     ORDER BY last_run_at ASC, COUNT(*) DESC, MAX(id) DESC
     LIMIT ?`,
  ), bot, bot, bot, bot, safeMin, idleMin, Date.now() - safeIdleMs, filtered ? -1 : safeMax);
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
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const safeLimit = Math.max(1, Math.min(3000, Number(limit) || 60));
  const key=String(chatKey);
  const after=Math.max(0,Number(afterLogId)||0);
  const high = pendingOnly===true ? Number(storedDistillCursor(db,key,bot)?.last_log_id)||0 : 0;
  const cols="l.id,l.sender_id,l.sender_name,l.message_id,l.reply_to_id,l.bot_id,l.text,l.created_at,l.is_bot";
  const rows = high > after ? db.prepare(`SELECT ${cols}
      FROM main.chat_log d INDEXED BY idx_distill_deferred CROSS JOIN memory_chat_log l ON l.id=d.id
      WHERE d.distill_deferred=1 AND d.chat_key=? AND d.id>? AND d.id<=? AND d.rotation_done=0
        AND d.bot_id=? ORDER BY d.id LIMIT ?`)
    .all(key,after,Math.min(throughId,high),bot,safeLimit) : [];
  if (rows.length >= safeLimit || high >= throughId) return rows;
  return rows.concat(db.prepare(`SELECT ${cols} FROM memory_chat_log l
      WHERE l.chat_key=? AND l.bot_id=? AND l.id>? AND l.id<=?
        ${pendingOnly ? "AND l.rotation_done=0" : ""} ORDER BY l.id LIMIT ?`)
    .all(key,bot,Math.max(after,high),throughId,safeLimit-rows.length));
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
    const activeFollowUpCutoff = Date.now() - FOLLOW_UP_EXPIRY_MS;
    const relRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name,
                status, speaker_qq, said_at, valid_from, valid_until, follow_up_at, follow_up_question, follow_up_done,
                source, memory_scope, created_at, obsolete, superseded_by
         FROM accessible_facts
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
           AND about_qq IN (${pPlaceholders})
         ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 AND follow_up_closed_reason = '' AND follow_up_at >= ? THEN 0 WHEN tier = 0 THEN 1 ELSE 2 END, last_accessed_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, ...cleanParticipants, activeFollowUpCutoff, safeLimit);
    for (const r of relRows) if (allowed(r)) picked.set(r.id, r);
  }

  if (picked.size < safeLimit) {
    const activeFollowUpCutoff = Date.now() - FOLLOW_UP_EXPIRY_MS;
    const restRows = db
      .prepare(
        `SELECT id, scope, subject, content, tier, importance, about_qq, about_name,
                status, speaker_qq, said_at, valid_from, valid_until, follow_up_at, follow_up_question, follow_up_done,
                source, memory_scope, created_at, obsolete, superseded_by
         FROM accessible_facts
         WHERE obsolete = 0 AND scope IN (${placeholders}) AND source != 'diary'
         ORDER BY CASE WHEN follow_up_at > 0 AND follow_up_done = 0 AND follow_up_closed_reason = '' AND follow_up_at >= ? THEN 0 WHEN tier = 0 THEN 1 ELSE 2 END, importance DESC, last_accessed_at DESC
         LIMIT ?`,
      )
      .all(...cleanScopes, activeFollowUpCutoff, safeLimit);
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

export function setNoMemoryUser(userId, enabled = true, { protectOwner = false } = {}) {
  const uid = String(userId || "").trim();
  if (!uid) throw new Error("userId is required");
  const db = getDb();
  const bot = getActiveBotId(db);
  const cfg = loadConfig();
  const ownerQQ = String(cfg?.ownerQQ || "").trim();
  if (enabled && ((protectOwner && ownerQQ && uid === ownerQQ) || (bot && uid === bot))) {
    return { ok: false, userId: uid, blocked: false, reason: "protected_account" };
  }
  inSavepoint(db, () => {
    if (enabled) {
      db.prepare("INSERT OR REPLACE INTO no_memory_users (user_id, created_at) VALUES (?, ?)").run(uid, Date.now());
      if (bot) {
        db.prepare("DELETE FROM memory_cue_exposures WHERE bot_id=? AND user_id=?").run(bot, uid);
        db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=? AND (about_qq=? OR speaker_qq=?)").run(bot, uid, uid);
      }
      archivePerson(db, uid, bot ? { botId: bot } : {});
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
  const bot = getActiveBotId(db);
  if (!bot) return map;
  const placeholders = cleanIds.map(() => "?").join(", ");
  function collect(rows) {
    for (const r of rows) {
      const uid = String(r.uid || "").trim();
      const ck = String(r.chatKey || "").trim();
      if (!uid || !ck) continue;
      if (!map.has(uid)) map.set(uid, { chatKeys: new Set(), nickname: "" });
      const entry = map.get(uid);
      entry.chatKeys.add(ck);
      if (!entry.nickname && r.lastName && r.lastName !== uid) entry.nickname = String(r.lastName);
    }
  }
  collect(rowsOf(db.prepare(
      `SELECT sender_id AS uid, chat_key AS chatKey, MAX(created_at) AS lastAt,
         (SELECT p.sender_name FROM chat_log p WHERE p.bot_id=l.bot_id AND p.sender_id=l.sender_id AND p.chat_key=l.chat_key
          AND p.sender_name!='' AND p.sender_name!=p.sender_id ORDER BY p.created_at DESC,p.id DESC LIMIT 1) AS lastName
       FROM chat_log l
       WHERE bot_id=? AND sender_id IN (${placeholders})
       GROUP BY sender_id, chat_key
       ORDER BY lastAt DESC`,
    ), bot, ...cleanIds));

  // Fallback to memories.scope for users who have memories but no recent chat_log
  collect(rowsOf(db.prepare(
      `SELECT about_qq AS uid, scope AS chatKey, MAX(created_at) AS lastAt, MAX(about_name) AS lastName
       FROM memories
       WHERE bot_id=? AND about_qq IN (${placeholders}) AND scope LIKE 'group:%'
       GROUP BY about_qq, scope
       ORDER BY lastAt DESC`,
    ), bot, ...cleanIds));
  for (const entry of map.values()) entry.chatKeys = [...entry.chatKeys];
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
  const { wiki_sources_json, bot_id, ...profile } = row;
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
           valid_from, valid_until, obsolete, superseded_by, about_name, history_json,
           about_qq, subject, memory_scope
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
    // Preserve exact 15-column revision hash structure for 100% compatibility with existing compiled wiki_sources_json.
    const { about_qq, subject, memory_scope, ...revRow } = row;
    const revision = createHash("sha256").update(JSON.stringify([bot, uid, revRow])).digest("hex").slice(0,32);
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
  const bot = getActiveBotId(db);
  if (!bot) return { text: "", current: false, auditVersion: 0 };
  const p = db.prepare("SELECT wiki_card,wiki_sources_json FROM user_profiles WHERE bot_id=? AND user_id=?").get(bot, uid);
  const text = String(p?.wiki_card || "");
  let refs;
  try { refs = JSON.parse(p?.wiki_sources_json); } catch {}
  const current = Boolean(text && facts.length && Array.isArray(refs) && refs.length===facts.length
    && refs[0]?.roomCard === groupCardDigest(room,text,facts)
    && refs.every((ref,i)=>ref.id===facts[i].id && ref.revision===facts[i].revision));
  const auditVersion = Number(refs?.[0]?.auditVersion || 0);
  return {text,current,auditVersion};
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
  const profileNames = [
    profile?.nickname,
    ...(String(profile?.alias || "").split(/[,，、/|]/u)),
  ].map(x => String(x || "").trim()).filter(Boolean);
  return {
    wikiSourceMode: compiled ? "compiled" : "candidate",
    wikiSources: sources.map(({id,scope,content,source,tier,said_at,created_at,revision,about_qq,about_name,subject,speaker_qq,status,memory_scope})=>{
      const displayText = stripLeadingMemoryTs(content);
      const presentationText = projectMemoryBody(displayText, {
        uid: about_qq || uid,
        names: [...profileNames, about_name, subject].filter(Boolean),
        speakerQQ: speaker_qq,
        status,
        memoryScope: memory_scope,
      }).text;
      return {
        id, scope, content, displayText, presentationText, about_qq, about_name, subject, source, tier, said_at, created_at, revision,
      };
    }),
  };
}

export function editWikiSource({qq, id, expectedRevision, content, botId = undefined}, operation) {
  const uid = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(uid) || !Number.isSafeInteger(id) || id < 1 || !["update","supersede"].includes(operation))
    return {ok:false, reason:"invalid_source", message:"请选择有效的人物和记忆。"};
  const db = getDb();
  return inSavepoint(db,()=>{
    const bot = resolveWriteBotId(db, botId);
    if (!bot) return {ok:false, reason:"account_unavailable", message:"当前未绑定有效机器人账号。"};
    const blocked = getNoMemoryUserSet();
    if (blocked.has(uid)) return {ok:false, blocked:true, reason:"no_memory_user", message:"已开启不记忆，不能修改。"};
    const profile = db.prepare("SELECT * FROM user_profiles WHERE bot_id=? AND user_id=?").get(bot, uid);
    const {wikiSources} = wikiSourceDetails(uid, profile, blocked, loadConfig());
    if (!wikiSources.some(m => m.id === id && m.revision === expectedRevision)) {
      return {ok:false, reason:"wiki_source_conflict", message:"这条记忆或其来源已变化，请刷新后重试。"};
    }
    if (operation === "supersede") return supersedeMemory(id, 0, { botId: bot });
    if (typeof content !== "string" || !content.trim() || hasSensitiveSecret(content) || looksLikeRuleMemory(content))
      return {ok:false, blocked:true, reason:"invalid_content", message:"请填写有效的事实，不能包含敏感信息或指令。"};
    return updateMemoryContent(id, content, { botId: bot });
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
    const bot = resolveWriteBotId(db, draft?.botId);
    if (!bot) return { ok: false, blocked: true, reason: "account_unavailable" };
    if (isNoMemoryUser(uid)) return { ok:false, blocked:true, reason:"no_memory_user" };
    let refs = [];
    if (draft) {
      // Recheck under the writer lock. A concurrent source edit, a new
      // candidate or another completed compilation supersedes this draft.
      const current = listWikiCompileCandidates({userId:uid,force:true})[0];
      if (!current || draft.version !== getForgetVersion() || wikiDraftState(current) !== wikiDraftState(draft.person))
        return {ok:false,reason:"wiki_source_conflict"};
      refs = current.memories.map(({id,revision})=>({id,revision}));
      if (refs.length && /^group:\d{5,15}$/.test(draft.room) && current.memories.every(m=>m.scope===draft.room)) {
        refs[0].roomCard = groupCardDigest(draft.room,cleanCard,refs);
        if (draft.audited) refs[0].auditVersion = 1;
      }
    }
    db.prepare(`INSERT INTO user_profiles
      (bot_id,user_id,nickname,impression,relationship,updated_at,wiki_card,wiki_updated_at,wiki_sources_json)
      VALUES (?, ?, '', '', '', ?, ?, ?, ?)
      ON CONFLICT(bot_id,user_id) DO UPDATE SET wiki_card=excluded.wiki_card, wiki_updated_at=excluded.wiki_updated_at,
        wiki_sources_json=excluded.wiki_sources_json, updated_at=MAX(user_profiles.updated_at,excluded.updated_at)`)
      .run(bot,uid,ts,cleanCard,ts,JSON.stringify(refs));
    profileChanged(db,uid,bot);
    return { ok: true, userId: uid, wikiCard: cleanCard, wikiUpdatedAt: ts };
  });
}

export function listWikiCompileCandidates({ userId = "", force = false, minMemories = 3, maxPeople = 12, ownerQQ = "" } = {}) {
  const db = getDb();
  const botId = getActiveBotId(db);
  if (!botId) return [];
  const cleanUid = String(userId || "").trim();
  const safeMin = Math.max(1, Math.min(20, Number(minMemories) || 3));
  const safeMax = Math.max(1, Math.min(50, Number(maxPeople) || 12));
  const noMemSet = getNoMemoryUserSet();
  const cfg = loadConfig();
  const botQQ = botId;
  const ignoredBots = new Set((Array.isArray(cfg?.ignoredBotIds) ? cfg.ignoredBotIds : []).map((x) => String(x || "").trim()));

  const cleanOwner = String(ownerQQ || cfg?.ownerQQ || "").trim();

  // Stream past unchanged, automated and out-of-scope profiles. Cap
  // actual compilation candidates, not the unfiltered aggregate.
  const rows = rowsOf(db.prepare(`
      SELECT m.about_qq AS uid, MAX(MAX(m.created_at,COALESCE(m.said_at,0))) AS latest_mem_at,
             COALESCE(p.is_automated,0) AS is_automated, COALESCE(p.wiki_updated_at,0) AS wiki_updated_at,
             p.wiki_sources_json AS source_refs
      FROM accessible_facts m LEFT JOIN user_profiles p ON p.bot_id=m.bot_id AND p.user_id=m.about_qq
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

function profileChanged(db, uid, botId = "") {
  const bot = String(botId || getActiveBotId(db) || "").trim();
  const rooms = bot
    ? db.prepare(`SELECT DISTINCT chat_key FROM chat_log WHERE bot_id=? AND sender_id=? AND is_bot=0 AND chat_key GLOB 'group:*'
      UNION SELECT scope FROM memories WHERE bot_id=? AND about_qq=? AND scope GLOB 'group:*' AND obsolete=0`).all(bot,uid,bot,uid)
    : db.prepare(`SELECT DISTINCT chat_key FROM chat_log WHERE sender_id=? AND is_bot=0 AND chat_key GLOB 'group:*'
      UNION SELECT scope FROM memories WHERE about_qq=? AND scope GLOB 'group:*' AND obsolete=0`).all(uid,uid);
  const changed = new Map([["private:"+uid,[[0,uid]]]]);
  for (const {chat_key} of rooms) if (memoryScopeAllowed(chat_key)) changed.set(chat_key,[[0,uid]]);
  markDataChanged(db,changed,bot);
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
  botId = undefined,
}) {
  const cleanId = String(userId || "").trim();
  if (!cleanId) throw new Error("userId is required");
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, blocked: true, reason: "account_unavailable" };
  const now = Date.now();
  if (isNoMemoryUser(cleanId)) return { ok: false, blocked: true, reason: "no_memory_user" };
  // Owner edits can only be changed/unlocked by savePersonaPerson. Protect
  // both the value and its supporting evidence, including bulk replacements.
  const previous = readStatement(db, "SELECT * FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, cleanId);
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
         bot_id, user_id, nickname, impression, relationship, alias, style, persona, handle, like_status, birthday, is_automated, evidence_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, user_id) DO UPDATE SET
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
      bot,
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
         bot_id, user_id, nickname, impression, relationship, alias, style, persona, handle, like_status, birthday, is_automated, evidence_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, user_id) DO UPDATE SET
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
      bot,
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
    setAffinity(cleanId, Number(affinity), "档案编辑", { ownerQQ: cfg?.ownerQQ || "", botId: bot });
  }
  const row = readStatement(db, "SELECT * FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, cleanId);
  const identity = ["nickname","alias","relationship","is_automated"];
  const changed = k=>String(row[k] || "")!==String(previous?.[k] || "");
  if ([...identity,"impression","birthday","style","handle","persona","evidence_json"].some(changed))
    profileChanged(db,cleanId,bot);
  if (previous && !evidence && identity.some(changed)) retireGroupIdentity(db,cleanId,bot);
  return enrichProfileRow(row, now);
}

export function getUserProfile(userId) {
  if (isNoMemoryUser(userId)) return null;
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return null;
  const row = readStatement(db, "SELECT * FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, String(userId || "").trim()) || null;
  return enrichProfileRow(row);
}

// Administrative profile inspection stays separate from model access.
export function getPromptProfile(userId,{includeWikiSources=false}={}) {
  const uid = String(userId || "").trim();
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!uid || !bot || !memoryUserAllowed(uid)) return null;
  // Read the original refs. The administrative view intentionally omits them.
  const raw = db.prepare("SELECT * FROM user_profiles WHERE bot_id=? AND user_id=?").get(bot, uid);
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
    WHERE l.id=? AND l.chat_key=? AND l.sender_id=? AND l.is_bot=0 AND l.bot_id=?`);
  const verified = p => {
    if (!p || !Number.isSafeInteger(p.logId) || p.speaker!==uid || !p.text || !p.quote ||
        !/^(?:group|private):\d+$/.test(p.chatKey) || !memoryScopeAllowed(p.chatKey)
        || hasSensitiveSecret(p.text) || hasSensitiveSecret(p.quote) || looksLikeRuleMemory(p.text)) return false;
    const row=proof.get(p.logId,p.chatKey,uid,bot);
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

export function deleteUserProfile(userId, { botId = undefined } = {}) {
  const cleanId = String(userId || "").trim();
  if (!cleanId) throw new Error("userId is required");
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, userId: cleanId, deleted: false, reason: "account_unavailable" };
  const res = inSavepoint(db, () => {
    const result = db.prepare("DELETE FROM user_profiles WHERE bot_id = ? AND user_id = ?").run(bot, cleanId);
    if (result.changes) retireGroupIdentity(db,cleanId,bot);
    return result;
  });
  return { ok: true, userId: cleanId, deleted: Number(res.changes || 0) > 0 };
}

export function listUserProfiles(limit = 0) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const num = Number(limit);
  const now = Date.now();
  const rows = Number.isFinite(num) && num > 0
    ? db.prepare("SELECT * FROM user_profiles WHERE bot_id = ? ORDER BY updated_at DESC LIMIT ?").all(bot, Math.max(1, Math.min(2000, Math.round(num))))
    : db.prepare("SELECT * FROM user_profiles WHERE bot_id = ? ORDER BY updated_at DESC").all(bot);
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
  const {
    event_start_at,
    event_end_at,
    original_start_at,
    event_status,
    revocation_fence,
    follow_up_closed_reason: _dropFollowUpClosedReason,
    event_closed_at: _dropEventClosedAt,
    event_close_reason: _dropEventCloseReason,
    source_log_id: _dropSourceLogId,
    source_version: _dropSourceVersion,
    cue_label: _dropCueLabel,
    ...base
  } = r;
  return {
    ...base,
    ...(Number(event_start_at) > 0 ? { event_start_at: Number(event_start_at) } : {}),
    ...(Number(event_end_at) > 0 ? { event_end_at: Number(event_end_at) } : {}),
    ...(Number(original_start_at) > 0 ? { original_start_at: Number(original_start_at) } : {}),
    ...(event_status ? { event_status } : {}),
    ...(Number(revocation_fence) > 0 ? { revocation_fence: Number(revocation_fence) } : {}),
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
        AND memory_account_allowed(bot_id)
        AND memory_allowed(scope,about_qq,speaker_qq) AND memory_safe(subject,content,quote,about_name)`);
    let count=0;
    for (const {row,bytes} of items)
      count+=Number(update.run(bytes,status.modelKey,status.dim,row.id,row.subject,row.content).changes);
    return count;
  });
}

export function isMemoryEmbeddingSyncEnabled(cfg = null) {
  const c = cfg && typeof cfg === "object" ? cfg : loadConfig();
  return c?.memoryEmbeddingSyncEnabled !== false;
}

export async function embedMemoryRowById(id, { force = false, cfg = null } = {}) {
  if (!force && !isMemoryEmbeddingSyncEnabled(cfg)) return false;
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

export async function syncPendingMemoryEmbeddings(maxBatch = 30, { force = false, cfg = null } = {}) {
  if (!force && !isMemoryEmbeddingSyncEnabled(cfg)) {
    return { ok: true, synced: 0, remaining: 0, skipped: true, reason: "embedding_sync_disabled" };
  }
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
    access_count=access_count+CASE WHEN status='joke' THEN 0 ELSE 1 END WHERE id=? AND memory_account_allowed(bot_id)`);
  const hit = db.prepare(`UPDATE memories SET access_count=access_count+1,last_accessed_at=?,last_shown_at=?,
    hit_days=?,last_hit_day=?,tier=?,tier_since=? WHERE id=? AND memory_account_allowed(bot_id)`);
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

const MEM_SELECT_COLS = `id, scope, subject, content, importance, access_count, last_accessed_at, last_shown_at, created_at, tier, about_qq, about_name, source, tags,
  status, speaker_qq, said_at, valid_from, valid_until, superseded_by,
  follow_up_at, follow_up_question, follow_up_done, quote, memory_scope,
  obsolete, hit_days, last_hit_day, tier_since, compressed_into, history_json,
  event_start_at, event_end_at, original_start_at, event_status, revocation_fence,
  follow_up_closed_reason, event_closed_at, event_close_reason, source_log_id, source_version, cue_label`;

export function supersedeMemory(id, supersededBy, options) {
  return inSavepoint(getDb(), () => supersedeMemoryLocked(id, supersededBy, options));
}

function supersedeMemoryLocked(id, supersededBy = 0, { allowedScope = "", protectPermanent = false, compressedInto = null, maintenance = false, botId = undefined } = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, id: Number(id) || 0, blocked: true, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ?").get(numId, bot);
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
    if (!compId) {
      db.prepare("UPDATE memory_source_refs SET state='detached', live_log_id=NULL WHERE bot_id=? AND memory_id=? AND state='active'")
        .run(bot, numId);
    }
    if (compId || maintenance) retireDerivedFacts(db,[cur]);
    else { invalidateFact(db, cur); bumpMemoryVersion(db); }
  });
  return { ok: true, id: numId, obsolete: 1, supersededBy: nextId, compressedInto: compId };
}

export function restoreMemory(id) {
  return inSavepoint(getDb(), () => restoreMemoryLocked(id));
}

function restoreMemoryLocked(id, { botId = undefined } = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, id: Number(id) || 0, blocked: true, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ?").get(numId, bot);
  if (!cur) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  if (involvesBlockedUser(cur, getNoMemoryUserSet())) return { ok:false, blocked:true, reason:"no_memory_user" };
  if (Number(cur.revocation_fence) > 0) return { ok:false, blocked:true, reason:"revocation_fenced" };
  const curVer = Math.max(1, Number(cur.source_version) || 1);
  const refs = db.prepare(
    "SELECT state, live_log_id FROM memory_source_refs WHERE bot_id=? AND scope=? AND memory_id=? AND source_version=?",
  ).all(bot, cur.scope, numId, curVer);
  if (refs.length > 0 && refs.every(x => x.state === "revoked" || x.state === "forgotten")) {
    return { ok:false, blocked:true, reason:"revoked_source" };
  }
  if (cur.superseded_by && db.prepare("SELECT 1 FROM memories WHERE id=? AND bot_id=? AND obsolete=0").get(cur.superseded_by, bot)) {
    return { ok:false, blocked:true, reason:"active_replacement" };
  }
  if (cur.obsolete && cur.about_qq && cur.status === "fact") {
    const field = singleFactKey(cur.content, { uid: cur.about_qq, names: [cur.about_name, cur.subject] });
    if (field) {
      const active = db.prepare(`SELECT * FROM memories
        WHERE bot_id=? AND scope=? AND about_qq=? AND status='fact' AND obsolete=0`);
      for (const newer of rowsOf(active, bot, cur.scope,cur.about_qq)) {
        if (singleFactKey(newer.content, { uid: newer.about_qq, names: [newer.about_name, newer.subject] }) === field && isCurrentFact(newer)) {
          return { ok:false, blocked:true, reason:"active_replacement", activeId:newer.id };
        }
      }
    }
  }
  if (!cur.obsolete) return {ok:true,...enrichMemoryRow(cur)};
  let nextSourceLogId = Number(cur.source_log_id) || 0;
  if (nextSourceLogId > 0) {
    const liveLog = db.prepare("SELECT 1 FROM memory_chat_log WHERE id=? AND bot_id=?").get(nextSourceLogId, bot);
    if (!liveLog) nextSourceLogId = 0;
  }
  db.prepare("UPDATE memories SET obsolete=0,superseded_by=0,compressed_into=NULL,source_log_id=?,last_accessed_at=?,embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=? AND bot_id=?").run(nextSourceLogId,Date.now(),numId,bot);
  retireDerivedFacts(db,[cur]);
  bumpMemoryVersion(db);
  const updated = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ?").get(numId, bot);
  try { indexFtsMemoryRow(db, updated); } catch {}
  queueMicrotask(() => {
    embedMemoryRowById(numId).catch(() => {});
  });
  return { ok: true, ...enrichMemoryRow(updated) };
}

export function isValidityExpired(validUntil, now = Date.now()) {
  const end = parseValidityDateToMs(validUntil, now, true);
  return Boolean(end && now > end);
}

/**
 * Full per-account expiry sweep (Codex Round 6):
 * 1) Close overdue follow-ups (>14d past follow_up_at) with `follow_up_closed_reason='expired'`.
 * 2) Close overdue active events (>14d past end or >30d undated/postponed) via `event_closed_at`
 *    while preserving original `event_status` evidence.
 * 3) Prune `memory_cue_exposures` older than 7 days for current `bot_id` (no forget version bump).
 * 4) Clear expired non-locked auto `user_profiles.style` (>60d verified `evidence.style.at`),
 *    never extending lifetime via whole-profile `updated_at` and never clobbering manual locks.
 * 5) Archive facts past `retentionWindow` (which enforces structured event/follow-up retention floors).
 */
export function runMemoryExpirySweep(now = Date.now()) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) {
    return { pruned: 0, closedFollowUps: 0, closedEvents: 0, prunedExposures: 0, expiredStyles: 0 };
  }
  return inSavepoint(db, () => {
    refreshMemoryAccess(db);
    let closedFollowUps = 0;
    let closedEvents = 0;
    let expiredStyles = 0;
    const affectedScopes = new Set();

    // 1) Close overdue follow-ups (> 14d past follow_up_at)
    const openFollowUps = db.prepare(`
      SELECT id, scope, obsolete, revocation_fence, follow_up_at, follow_up_done, follow_up_closed_reason
      FROM accessible_facts
      WHERE bot_id=? AND obsolete=0 AND source!='diary' AND follow_up_at > 0 AND follow_up_done = 0
    `).all(bot);
    const closeFu = db.prepare(
      "UPDATE memories SET follow_up_done=1, follow_up_closed_reason='expired' WHERE id=? AND bot_id=? AND follow_up_done=0",
    );
    for (const r of openFollowUps) {
      if (!isFollowUpOverdue(r, now)) continue;
      if (closeFu.run(r.id, bot).changes) {
        closedFollowUps += 1;
        affectedScopes.add(r.scope);
      }
    }

    // 2) Close overdue active events without overwriting original `event_status`
    const openEvents = db.prepare(`
      SELECT id, scope, obsolete, revocation_fence, created_at, said_at,
             event_start_at, event_end_at, original_start_at, event_status,
             event_closed_at, event_close_reason
      FROM accessible_facts
      WHERE bot_id=? AND obsolete=0 AND source!='diary'
        AND event_closed_at = 0 AND event_close_reason = ''
        AND (event_start_at > 0 OR event_status != '')
    `).all(bot);
    const closeEv = db.prepare(
      "UPDATE memories SET event_closed_at=?, event_close_reason='expired' WHERE id=? AND bot_id=? AND event_closed_at=0",
    );
    for (const r of openEvents) {
      const lc = computeEventLifecycle(r, now);
      if (!lc.shouldAutoClose || lc.lifecycle !== "expired") continue;
      const boundary = lc.closeBoundaryMs || now;
      if (closeEv.run(boundary, r.id, bot).changes) {
        closedEvents += 1;
        affectedScopes.add(r.scope);
      }
    }

    // 3) Prune exposure cooldown ledger older than 7 days for current bot_id (no forget-version bump)
    const expCutoff = now - CUE_EXPOSURE_RETENTION_MS;
    const prunedExposures = Number(
      db.prepare("DELETE FROM memory_cue_exposures WHERE bot_id=? AND exposed_at < ?").run(bot, expCutoff).changes || 0,
    );

    // 4) Expire non-locked auto `user_profiles.style` (>60d verified evidence.style.at)
    const styledProfiles = db.prepare(
      "SELECT user_id, style, owner_fields_json, evidence_json FROM accessible_profiles WHERE bot_id=? AND style != ''",
    ).all(bot);
    for (const prof of styledProfiles) {
      const st = evaluateAutoStyleState(prof, { speakerId: prof.user_id, nowMs: now });
      if (st.locked || !st.expired) continue;
      // Transactional re-read to guard against concurrent manual lock or fresh preference edit.
      const fresh = db.prepare(
        "SELECT user_id, style, owner_fields_json, evidence_json FROM user_profiles WHERE bot_id=? AND user_id=?",
      ).get(bot, prof.user_id);
      if (!fresh || fresh.style !== prof.style || fresh.evidence_json !== prof.evidence_json) continue;
      const recheck = evaluateAutoStyleState(fresh, { speakerId: fresh.user_id, nowMs: now });
      if (recheck.locked || !recheck.expired) continue;
      let evObj = {};
      try { evObj = JSON.parse(fresh.evidence_json || "{}") || {}; } catch { evObj = {}; }
      const originChat = String(evObj?.style?.chatKey || "").trim();
      delete evObj.style;
      db.prepare("UPDATE user_profiles SET style='', evidence_json=? WHERE bot_id=? AND user_id=? AND style=?")
        .run(JSON.stringify(evObj), bot, prof.user_id, fresh.style);
      expiredStyles += 1;
      affectedScopes.add("private:" + prof.user_id);
      affectedScopes.add("user:" + prof.user_id);
      if (originChat) affectedScopes.add(originChat);
    }

    // 5) Archive facts past retentionWindow (respecting active follow-ups and structured event retention floors)
    const rows = db.prepare(`SELECT id, bot_id, scope, subject, content, quote, about_qq, speaker_qq, tier,
      created_at, last_accessed_at, said_at, hit_days, valid_from, valid_until, obsolete, revocation_fence,
      follow_up_at, follow_up_done, follow_up_closed_reason,
      event_start_at, event_end_at, original_start_at, event_status, event_closed_at, event_close_reason
      FROM accessible_facts WHERE obsolete=0 AND source!='diary'
      AND (tier!=0 OR valid_until!='')`).all();
    const expired = rows.filter(r => !isFollowUpActive(r, now) && now > retentionWindow(r, now).expires);
    const { pruned } = expired.length ? expireFacts(db, expired) : { pruned: 0 };

    if (affectedScopes.size > 0) {
      clearDerivedContext(db, affectedScopes, bot);
    }
    if (closedFollowUps > 0 || closedEvents > 0 || expiredStyles > 0 || pruned > 0) {
      bumpMemoryVersion(db);
    }
    return { pruned, closedFollowUps, closedEvents, prunedExposures, expiredStyles };
  });
}

export function pruneExpiredMemories(now = Date.now()) {
  const { pruned } = runMemoryExpirySweep(now);
  return { pruned };
}

export function promoteMemoryTier(id, nextTier) {
  return inSavepoint(getDb(), () => promoteMemoryTierLocked(id, nextTier));
}

function promoteMemoryTierLocked(id, nextTier = 0) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const tierVal = isFactTier(nextTier) ? Number(nextTier) : 0;
  const now = Date.now();
  if (!db.prepare("UPDATE memories SET tier=?,tier_since=?,last_accessed_at=? WHERE id=? AND bot_id=? AND obsolete=0 AND memory_allowed(scope,about_qq,speaker_qq)")
    .run(tierVal,now,now,numId,bot).changes) return {ok:false};
  bumpMemoryVersion(db);
  const row = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ?").get(numId, bot);
  return row ? enrichMemoryRow(row) : { ok: false };
}

export function updateMemoryContent(id, content, options) {
  return inSavepoint(getDb(), () => updateMemoryContentLocked(id, content, options));
}

function updateMemoryContentLocked(id, content, {maintenance=false, botId=undefined}={}) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("Memory content cannot be empty");
  if (hasSensitiveSecret(cleanContent)) {
    return { ok: false, blocked: true, reason: "包含密码、验证码或密钥等敏感信息，拒绝写入" };
  }
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, id: Number(id) || 0, blocked: true, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const row = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ?").get(numId, bot);
  if (!row) return { ok: false, id: numId, error: `Memory not found: ${numId}` };
  const now = Date.now();
  if (maintenance && (row.obsolete || isPermanentTier(row.tier) || ["panel","command","diary"].includes(row.source)
      || row.valid_from || row.valid_until || isFollowUpActive(row, now))) return {ok:false,blocked:true,reason:"protected_fact"};
  const prevRaw = String(row.content || "");
  const prevBase = stripLeadingMemoryTs(prevRaw);
  const leadingTsMatch = prevRaw.match(/^(\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*)/);
  const nextHasTs = /^\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*/.test(cleanContent);
  const finalContent = (!nextHasTs && leadingTsMatch) ? `${leadingTsMatch[1]}${cleanContent}` : cleanContent;
  const hist = [...parseHistoryArr(row.history_json), ...(prevBase ? [{ at: now, content: prevBase }] : [])].slice(-10);
  if (involvesBlockedUser(row, getNoMemoryUserSet())) return { ok:false, blocked:true, reason:"no_memory_user" };
  if (prevBase === stripLeadingMemoryTs(finalContent)) return { ok:true, ...enrichMemoryRow(row,now) };
  inSavepoint(db, () => {
    const nextVer = Math.max(1, Number(row.source_version) || 1) + 1;
    db.prepare("UPDATE memories SET content=?,embedding=NULL,embedding_model='',embedding_dim=0,quote=?,said_at=?,last_accessed_at=?,history_json=?,source_version=?,source_log_id=0,cue_label='' WHERE id=? AND bot_id=?")
      .run(finalContent, maintenance ? row.quote : "", maintenance ? row.said_at : now, maintenance ? row.last_accessed_at : now, JSON.stringify(hist), nextVer, numId, bot);
    if (maintenance) retireDerivedFacts(db,[row]);
    else { invalidateFact(db, row); bumpMemoryVersion(db); }
    const fresh = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
    try { indexFtsMemoryRow(db, fresh); } catch {}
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
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, count: 0, reason: "account_unavailable" };
  const uid = String(userId || "").trim();
  return inSavepoint(db, () => {
    const rows = db.prepare(`SELECT * FROM memories WHERE bot_id=? AND obsolete=0 AND
      (?='' OR about_qq=? OR speaker_qq=? OR scope IN (?,?,?))`)
      .all(bot, uid, uid, uid, "user:"+uid, "private:"+uid, "private:"+uid+":work");
    const hits = rows.filter(r => matchesMemoryKeyword(r.subject, clean)
      || matchesMemoryKeyword(stripLeadingMemoryTs(r.content), clean)
      || matchesMemoryKeyword(r.quote, clean));
    const archive = db.prepare("UPDATE memories SET obsolete=1,follow_up_done=1,embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=? AND bot_id=?");
    for (const r of hits) {
      archive.run(r.id, bot);
      invalidateFact(db,r,{mask:false,query:clean});
    }
    if (hits.length > 0) {
      purgeMemorySourceRefs(db, { botId: bot, memoryIds: hits.map(r => r.id) });
    }
    // Purge matching pending inline memories so forgotten keywords cannot be committed asynchronously.
    const pendRows = db.prepare(`SELECT id, subject, content, evidence_text FROM pending_inline_memories
      WHERE bot_id=? AND status='pending' AND (?='' OR about_qq=? OR speaker_qq=? OR scope IN (?,?,?))`)
      .all(bot, uid, uid, uid, "user:"+uid, "private:"+uid, "private:"+uid+":work");
    const delPend = db.prepare("DELETE FROM pending_inline_memories WHERE id=? AND bot_id=?");
    for (const pr of pendRows) {
      if (matchesMemoryKeyword(pr.subject, clean) || matchesMemoryKeyword(pr.content, clean) || matchesMemoryKeyword(pr.evidence_text, clean)) {
        delPend.run(pr.id, bot);
      }
    }
    // A revised fact can retain an obsolete detail in its change history.
    // Remove just the matching snapshots, even on archived originals.
    const prior = db.prepare(`SELECT id,scope,history_json FROM memories WHERE bot_id=? AND history_json!='[]'
      AND (?='' OR about_qq=? OR speaker_qq=? OR scope IN (?,?,?))`)
      .all(bot, uid, uid, uid, "user:"+uid, "private:"+uid, "private:"+uid+":work");
    const rewrite = db.prepare("UPDATE memories SET history_json=? WHERE id=? AND bot_id=?");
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
      rewrite.run(JSON.stringify(keep),row.id,bot);
      keys.add(row.scope.replace(/^user:/,"private:"));
    }
    const removed = forgetKeywordEvidence(db,clean,uid,keys,linkedIds,bot);
    const changed = Boolean(hits.length || history || removed.recall || removed.affectedChats || removed.cards || removed.relations);
    if (changed) bumpMemoryVersion(db);
    return { ok:true, count:hits.length, changed, history, ...removed };
  });
}

export function listAllMemories(limit = 0, includeObsolete = false) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const now = Date.now();
  const num = Number(limit);
  const obsClause = includeObsolete ? "WHERE bot_id = ?" : "WHERE bot_id = ? AND obsolete = 0";
  const baseSql = `SELECT ${MEM_SELECT_COLS}
       FROM memories ${obsClause}
       ORDER BY obsolete ASC, CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`;
  const rows = Number.isFinite(num) && num > 0
    ? db.prepare(`${baseSql} LIMIT ?`).all(bot, Math.max(1, Math.min(5000, Math.round(num))))
    : db.prepare(baseSql).all(bot);
  return rows.map((r) => enrichMemoryRow(r, now));
}

const WEEKLY_AUDIT_SNAPSHOT_COLS = `id, bot_id, scope, subject, content, importance, access_count, last_accessed_at, last_shown_at,
  created_at, tier, about_qq, about_name, source, tags,
  status, speaker_qq, said_at, valid_from, valid_until, superseded_by,
  follow_up_at, follow_up_question, follow_up_done, follow_up_closed_reason,
  quote, memory_scope, obsolete, hit_days, last_hit_day, tier_since, compressed_into, history_json,
  event_start_at, event_end_at, original_start_at, event_status, event_closed_at, event_close_reason,
  revocation_fence, source_log_id, source_version, cue_label`;

/**
 * S2-A: Dedicated full-projection snapshot reader for weekly memory audit (vector + vectorless).
 * Returns ALL audit, account, lifecycle, and provenance fields without stripping internal v5 columns.
 * When `includeEmbeddings === false`, does NOT touch BGE/vector status or read `embedding` BLOBs.
 */
export function listWeeklyAuditSnapshot({ botId = "", includeEmbeddings = true, nowMs = Date.now() } = {}) {
  const db = getDb();
  const cleanBot = String(botId || "").trim();
  const botClause = cleanBot ? "AND bot_id = ?" : "";
  if (!includeEmbeddings) {
    const rows = db
      .prepare(
        `SELECT ${WEEKLY_AUDIT_SNAPSHOT_COLS}
         FROM accessible_facts
         WHERE obsolete = 0 AND source != 'diary' ${botClause}
         ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`,
      )
      .all(...(cleanBot ? [cleanBot] : []));
    return rows.filter(r => isCurrentFact(r, nowMs)).map((r) => ({
      ...r,
      tierDays: tierDays(r.tier),
      embeddingVec: null,
    }));
  }
  const status = getLocalVectorStatus();
  const rows = db
    .prepare(
      `SELECT ${WEEKLY_AUDIT_SNAPSHOT_COLS}, CASE WHEN embedding_model=? AND embedding_dim=? AND LENGTH(embedding)=?
              THEN embedding END AS embedding
       FROM accessible_facts
       WHERE obsolete = 0 AND source != 'diary' ${botClause}
       ORDER BY CASE WHEN tier = 0 THEN 0 ELSE 1 END, importance DESC, created_at DESC`,
    )
    .all(status.modelKey || "", status.dim || 0, (status.dim || 0) * 4, ...(cleanBot ? [cleanBot] : []));
  return rows.filter(r => isCurrentFact(r, nowMs)).map((r) => {
    const data = r.embedding ? bufferToFloat32(r.embedding) : null;
    const embeddingVec = validVector(data, status, false) ? data : null;
    const { embedding: _dropEmb, ...fullRow } = r;
    return {
      ...fullRow,
      tierDays: tierDays(r.tier),
      embeddingVec,
    };
  });
}

export function listActiveMemoriesWithEmbeddings() {
  const db = getDb();
  const now = Date.now();
  const status = getLocalVectorStatus();
  const rows = db
    .prepare(
      `SELECT bot_id, ${MEM_SELECT_COLS}, CASE WHEN embedding_model=? AND embedding_dim=? AND LENGTH(embedding)=?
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

export function listMemories({ scope = "", limit = 30, offset = 0, includeObsolete = false, excludeDiary = false } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return { total: 0, memories: [] };
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const clauses = ["bot_id = ?"];
  const params = [bot];
  if (!includeObsolete) clauses.push("obsolete = 0");
  if (excludeDiary) clauses.push("source != 'diary' AND subject != '空间日记'");
  if (scope) {
    clauses.push("scope = ?");
    params.push(String(scope));
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM memories ${where}`).get(...params);
  const rows = db.prepare(
    `SELECT ${MEM_SELECT_COLS}
     FROM memories ${where}
     ORDER BY obsolete ASC, id DESC
     LIMIT ? OFFSET ?`
  ).all(...params, safeLimit, safeOffset);
  return { total: totalRow?.cnt || 0, memories: rows.map((r) => enrichMemoryRow(r)) };
}

const BG_TOKEN_SOURCES = new Set(["memory_distill", "rotation_memory", "memory_maintain", "weekly_audit", "safety_audit", "chime_filter", "thinking_router", "media_bypass", "diary", "morning_brief", "wiki_compile", "mimic_evolve", "mimic_card_evolve", "memory_fact_audit", "memory_fact_audit_shadow"]);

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
    const bot = getActiveBotId(db);
    // R19-2: Fail closed when no active account is bound so accounts never bleed into each other.
    if (!bot) return null;
    return db
      .prepare(
        `SELECT ts, chat_key, model, backend, source, is_silent,
                input_tokens, cached_read_tokens, cached_write_tokens,
                output_tokens, thought_tokens, total_tokens, estimated, duration_ms
         FROM token_usage
         WHERE chat_key = ? AND bot_id = ?
         ORDER BY ts DESC
         LIMIT 1`,
      )
      .get(String(chatKey), bot) || null;
  } catch {
    return null;
  }
}

// Only the committed conversation can update its own size. Background calls,
// isolated chimes and delayed completions never become a new session's size.
export function saveChatContextTokens(chatKey, conversationId, tokens, botId = undefined) {
  const count = Math.round(Number(tokens));
  if (!chatKey || !conversationId || !Number.isSafeInteger(count) || count <= 0) return false;
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return false;
  const result = db.prepare(`UPDATE chat_sessions SET context_tokens=?
    WHERE context_bot_id=? AND chat_key=? AND conversation_id=?`)
    .run(count, bot, String(chatKey), String(conversationId));
  return result.changes > 0;
}

export function getLastChatContextTokens(chatKey, botId = undefined) {
  if (!chatKey) return 0;
  const db = getDb();
  const bot = botId !== undefined ? String(botId || "").trim() : getActiveBotId(db);
  if (!bot) return 0;
  const row = db.prepare(`SELECT context_tokens,context_bot_id,last_active_at,turn_count
    FROM chat_sessions WHERE context_bot_id=? AND chat_key=?`).get(bot, String(chatKey));
  if (!row) return 0;
  if (row.context_tokens != null) return Number(row.context_tokens) || 0;
  // One compatibility path for sessions created before this field existed.
  // Only a main reply near the last activity is attributable. Older chimes
  // do not say whether they ran in an isolated session.
  if (!row.turn_count) return 0;
  const usage = db.prepare(`SELECT input_tokens+cached_read_tokens+cached_write_tokens AS size
    FROM token_usage WHERE chat_key=? AND bot_id=? AND estimated=0
    AND source IN ('chat','name_mention','follow_up','poke')
    AND ts BETWEEN ? AND ? ORDER BY ts DESC,id DESC LIMIT 1`)
    .get(String(chatKey), bot, row.last_active_at - 60_000, row.last_active_at + 60_000);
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
  botId = undefined,
} = {}) {
  try {
    const db = getDb();
    const bot = botId !== undefined ? String(botId || "").trim() : getActiveBotId(db);
    const inp = Math.max(0, Math.round(Number(inputTokens) || 0));
    const cRead = Math.max(0, Math.round(Number(cachedReadTokens) || 0));
    const cWrite = Math.max(0, Math.round(Number(cachedWriteTokens) || 0));
    const out = Math.max(0, Math.round(Number(outputTokens) || 0));
    const thought = Math.max(0, Math.round(Number(thoughtTokens) || 0));
    const tot = Math.max(0, Math.round(Number(totalTokens) || 0)) || (inp + cRead + cWrite + out + thought);
    if (tot <= 0) return;
    db.prepare(
      `INSERT INTO token_usage (
         bot_id, ts, chat_key, model, backend, source, is_silent,
         input_tokens, cached_read_tokens, cached_write_tokens,
         output_tokens, thought_tokens, total_tokens, estimated, duration_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      bot || "",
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
  const bot = getActiveBotId(db);
  const hours = Number.isFinite(Number(rangeHours)) ? Math.max(0, Number(rangeHours)) : 24;
  const now = Date.now();
  const since = hours > 0 ? now - hours * 3600_000 : 0;
  const clauses = [];
  const params = [];
  if (bot) {
    clauses.push("bot_id = ?");
    params.push(bot);
  } else {
    // R19-2: When no active account is bound, NEVER mix Bot A / Bot B / legacy rows into summary!
    clauses.push("1 = 0");
  }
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

  const statement = db.prepare(
    `SELECT id, ts, chat_key, model, backend, source, is_silent,
            input_tokens, cached_read_tokens, cached_write_tokens,
            output_tokens, thought_tokens, total_tokens, estimated, duration_ms
     FROM token_usage ${where}
     ORDER BY ts DESC`
  );
  const latest = [];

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
    chatMeasuredInputTokens: 0,
    chatMeasuredCachedTokens: 0,
    bgMeasuredInputTokens: 0,
    bgMeasuredCachedTokens: 0,
    cacheHitRate: 0,
    chatCacheHitRate: 0,
    bgCacheHitRate: 0,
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

  for (const r of rowsOf(statement, ...params)) {
    if (latest.length < 30) latest.push(r);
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
      const measuredIn = inp + cRead + cWrite;
      summary.measuredCalls += 1;
      summary.measuredTokens += tot;
      summary.measuredInputTokens += measuredIn;
      summary.measuredCachedTokens += cRead;
      summary.measuredOutputTokens += out;
      if (isBg) {
        summary.bgMeasuredInputTokens += measuredIn;
        summary.bgMeasuredCachedTokens += cRead;
      } else {
        summary.chatMeasuredInputTokens += measuredIn;
        summary.chatMeasuredCachedTokens += cRead;
      }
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
        chatMeasuredInputTokens: 0,
        chatMeasuredCachedTokens: 0,
        bgMeasuredInputTokens: 0,
        bgMeasuredCachedTokens: 0,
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
      const measuredIn = inp + cRead + cWrite;
      c.measuredInputTokens += measuredIn;
      c.measuredCachedTokens += cRead;
      if (isBg) {
        c.bgMeasuredInputTokens += measuredIn;
        c.bgMeasuredCachedTokens += cRead;
      } else {
        c.chatMeasuredInputTokens += measuredIn;
        c.chatMeasuredCachedTokens += cRead;
      }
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

  const pct = (value, total, fallback = 0) =>
    total > 0 ? Math.round((value / total) * 1000) / 10 : fallback;
  function ratios(row, missing) {
    return {
      silentRatio: pct(row.silentTokens, row.replyTokens + row.silentTokens),
      cacheHitRate: pct(row.measuredCachedTokens, row.measuredInputTokens),
      chatCacheHitRate: pct(row.chatMeasuredCachedTokens, row.chatMeasuredInputTokens, missing),
      bgCacheHitRate: pct(row.bgMeasuredCachedTokens, row.bgMeasuredInputTokens, missing),
    };
  }
  Object.assign(summary, ratios(summary, 0));
  summary.thoughtRatio = pct(summary.thoughtTokens, summary.totalTokens);
  const byChat = [...byChatMap.values()]
    .map(c => ({ ...c, sharePct: pct(c.totalTokens, summary.totalTokens), ...ratios(c, null) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const byModel = [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  const recent = latest.map((r) => ({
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

  let legacyUnattributed = { calls: 0, totalTokens: 0 };
  try {
    const legClauses = ["bot_id = ''"];
    const legParams = [];
    if (since > 0) { legClauses.push("ts >= ?"); legParams.push(since); }
    if (cleanChatKey) { legClauses.push("chat_key = ?"); legParams.push(cleanChatKey); }
    const legRow = db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(total_tokens), 0) AS totalTokens FROM token_usage WHERE ${legClauses.join(" AND ")}`).get(...legParams);
    legacyUnattributed = { calls: Number(legRow?.calls || 0), totalTokens: Number(legRow?.totalTokens || 0) };
  } catch {}

  return {
    rangeHours: hours,
    summary,
    trend,
    byChat,
    byModel,
    recent,
    ...(legacyUnattributed.calls > 0 ? { legacyUnattributed } : {}),
  };
}

export function clearTokenUsage({ chatKey = "", includeLegacy = false, allAccounts = false } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  const cleanChatKey = String(chatKey || "").trim();
  // R19-2: Cross-account clearing requires an explicit allAccounts: true scope; when no active
  // account is bound, default clearTokenUsage() is a strict no-op (deleted: 0).
  if (allAccounts === true) {
    const res = cleanChatKey
      ? db.prepare("DELETE FROM token_usage WHERE chat_key = ?").run(cleanChatKey)
      : db.prepare("DELETE FROM token_usage").run();
    return { deleted: Number(res?.changes || 0), chatKey: cleanChatKey };
  }
  if (!bot) {
    if (includeLegacy === true) {
      const res = cleanChatKey
        ? db.prepare("DELETE FROM token_usage WHERE bot_id = '' AND chat_key = ?").run(cleanChatKey)
        : db.prepare("DELETE FROM token_usage WHERE bot_id = ''").run();
      return { deleted: Number(res?.changes || 0), chatKey: cleanChatKey };
    }
    return { deleted: 0, chatKey: cleanChatKey };
  }
  const res = includeLegacy
    ? (cleanChatKey
      ? db.prepare("DELETE FROM token_usage WHERE (bot_id = ? OR bot_id = '') AND chat_key = ?").run(bot, cleanChatKey)
      : db.prepare("DELETE FROM token_usage WHERE bot_id = ? OR bot_id = ''").run(bot))
    : (cleanChatKey
      ? db.prepare("DELETE FROM token_usage WHERE bot_id = ? AND chat_key = ?").run(bot, cleanChatKey)
      : db.prepare("DELETE FROM token_usage WHERE bot_id = ?").run(bot));
  return { deleted: Number(res?.changes || 0), chatKey: cleanChatKey };
}

// ===== Aurabot-aligned structured memory extensions =====

export function getChatRevision(chatKey) {
  const db = getDb();
  const bot = getActiveBotId(db);
  const revision = chatRevision(db, String(chatKey), bot);
  return accessEpoch() ? revision + ":" + accessEpoch() : revision;
}

export function getMemoryChanges(chatKey) {
  const db = getDb();
  const bot = getActiveBotId(db);
  const key = String(chatKey);
  if (bot) {
    return readStatement(db, `SELECT key,value FROM app_meta WHERE key IN ('memory_data_rev:global', ?, ?, ?)`)
      .all(`memory_data_rev:${bot}:global`, `memory_data_rev:${bot}:${key}`, "memory_data_rev:" + key)
      .map(r=>[r.key, JSON.parse(r.value)]);
  }
  return readStatement(db, `SELECT key,value FROM app_meta WHERE key IN ('memory_data_rev:global', ?)`)
    .all("memory_data_rev:" + key).map(r=>[r.key, JSON.parse(r.value)]);
}

export function getForgetVersion() {
  const version = Number(getAppMeta("memory_forget_version")) || 0;
  return accessEpoch() ? version + ":" + accessEpoch() : version;
}

// Take one SQLite snapshot of both counters at each async boundary. getDb()
// also rechecks the account, opt-outs and blacklist, even on the fast path.
export function getRecallRevision(chatKey) {
  if (!chatKey) return getForgetVersion();
  const db = getDb();
  const bot = getActiveBotId(db);
  const revisionQuery = bot
    ? readStatement(db, `SELECT
        (SELECT value FROM app_meta WHERE key='memory_forget_version') AS forgotten,
        (SELECT SUM(CAST(value AS INTEGER)) FROM app_meta WHERE key IN ('memory_rev:global', ?, ?, ?)) AS revision`)
    : readStatement(db, `SELECT
        (SELECT value FROM app_meta WHERE key='memory_forget_version') AS forgotten,
        (SELECT SUM(CAST(value AS INTEGER)) FROM app_meta WHERE key IN ('memory_rev:global', ?)) AS revision`);
  const {forgotten, revision} = bot
    ? revisionQuery.get(`memory_rev:${bot}:global`, `memory_rev:${bot}:${chatKey}`, "memory_rev:" + chatKey)
    : revisionQuery.get("memory_rev:" + chatKey);
  return [accessEpoch(), Number(forgotten) || 0, revision || 0].join("/");
}

export function bumpForgetVersion() {
  return bumpMemoryVersion(getDb());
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
  const bot = resolveWriteBotId(db, patch?.botId);
  if (!bot) return { ok: false, id: Number(id) || 0, blocked: true, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid memory id is required");
  const cur = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ? AND obsolete = 0").get(numId, bot);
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
  if (saidAt<Number(cur.said_at) && cur.status==="fact") return {ok:false,blocked:true,id:numId,reason:"late_arrival"};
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
  let nextFollowUpClosedReason = String(cur.follow_up_closed_reason || "");
  if (patch.followUp === null) {
    nextFollowUpAt = 0;
    nextFollowUpQ = "";
    nextFollowUpDone = 1;
    nextFollowUpClosedReason = "cancelled";
  } else if (patch.followUpAt !== undefined || patch.followUpQuestion !== undefined) {
    if (patch.followUpAt !== undefined) nextFollowUpAt = Math.max(0, Math.round(Number(patch.followUpAt) || 0));
    if (patch.followUpQuestion !== undefined) nextFollowUpQ = String(patch.followUpQuestion || "").trim().slice(0, 120);
    if (nextFollowUpAt > 0) {
      nextFollowUpDone = 0;
      nextFollowUpClosedReason = "";
    }
  }

  inSavepoint(db, () => {
    const nextEventStartAt = patch.eventStartAt !== undefined ? Math.max(0, Math.round(Number(patch.eventStartAt) || 0)) : (Number(cur.event_start_at) || 0);
    const nextEventEndAt = patch.eventEndAt !== undefined ? Math.max(0, Math.round(Number(patch.event_end_at) || 0)) : (Number(cur.event_end_at) || 0);
    const nextOriginalStartAt = patch.originalStartAt !== undefined
      ? Math.max(0, Math.round(Number(patch.originalStartAt) || 0))
      : ((Number(cur.original_start_at) || 0) || (nextEventStartAt > 0 && Number(cur.event_start_at) > 0 && nextEventStartAt !== Number(cur.event_start_at) ? Number(cur.event_start_at) : 0));
    const nextEventStatus = patch.eventStatus !== undefined ? String(patch.eventStatus || "").trim().slice(0, 24) : String(cur.event_status || "");
    const semanticChanged = prevBase !== baseContent
      || cur.status !== nextStatus
      || cur.valid_from !== nextValidFrom
      || cur.valid_until !== nextValidUntil
      || nextEventStartAt !== (Number(cur.event_start_at) || 0)
      || nextEventEndAt !== (Number(cur.event_end_at) || 0)
      || nextEventStatus !== String(cur.event_status || "");
    const curSourceVer = Math.max(1, Number(cur.source_version) || 1);
    const nextSourceVer = semanticChanged ? curSourceVer + 1 : curSourceVer;
    let nextSourceLogId = semanticChanged ? 0 : (Number(cur.source_log_id) || 0);
    if (Array.isArray(patch.sourceRefs) && patch.sourceRefs.length > 0) {
      const grp = writeMemorySourceGroup(db, {
        botId: bot,
        scope: cur.scope,
        memoryId: numId,
        sourceVersion: nextSourceVer,
        appendGroup: !semanticChanged,
        refs: patch.sourceRefs,
        now,
      });
      if (grp.ok && grp.primaryLogId > 0) nextSourceLogId = grp.primaryLogId;
    }
    const rawCue = patch.cueLabel !== undefined ? String(patch.cueLabel || "").trim() : undefined;
    const cleanCue = rawCue !== undefined && [...rawCue].length <= 16 && !hasSensitiveSecret(rawCue) && !looksLikeRuleMemory(rawCue) ? rawCue : "";
    const nextCueLabel = rawCue !== undefined ? cleanCue : (semanticChanged ? "" : String(cur.cue_label || ""));
    const reopenEvent = (nextEventStartAt > 0 && nextEventStartAt !== (Number(cur.event_start_at) || 0))
      || (nextEventStatus && ["planned", "confirmed", "unconfirmed"].includes(nextEventStatus) && nextEventStatus !== String(cur.event_status || ""));
    const nextEventClosedAt = reopenEvent ? 0 : (Number(cur.event_closed_at) || 0);
    const nextEventCloseReason = reopenEvent ? "" : String(cur.event_close_reason || "");
    db.prepare(
    `UPDATE memories SET
       content = ?, importance = ?, tier = ?, status = ?, speaker_qq = ?, said_at = ?,
       valid_from = ?, valid_until = ?, follow_up_at = ?, follow_up_question = ?, follow_up_done = ?,
       follow_up_closed_reason = ?, quote = ?, history_json = ?,
       event_start_at = ?, event_end_at = ?, original_start_at = ?, event_status = ?,
       event_closed_at = ?, event_close_reason = ?,
       source_log_id = ?, source_version = ?, cue_label = ?,
       embedding=NULL,embedding_model='',embedding_dim=0, last_accessed_at = ?
     WHERE id = ? AND bot_id = ?`,
  ).run(
    stampedContent, nextImp, nextTier, nextStatus, nextSpeaker, saidAt,
    nextValidFrom, nextValidUntil, nextFollowUpAt, nextFollowUpQ, nextFollowUpDone,
    nextFollowUpClosedReason, nextQuote, JSON.stringify(hist),
    nextEventStartAt, nextEventEndAt, nextOriginalStartAt, nextEventStatus,
    nextEventClosedAt, nextEventCloseReason,
    nextSourceLogId, nextSourceVer, nextCueLabel,
    now, numId, bot,
    );
    if (prevBase !== baseContent || cur.status !== nextStatus || cur.valid_from !== nextValidFrom || cur.valid_until !== nextValidUntil) {
      if (patch.maintenance) retireDerivedFacts(db,[cur]);
      else {
        invalidateFact(db,cur,{ confirmed: nextStatus === "fact" && prevBase !== baseContent ? baseContent : "" });
        bumpMemoryVersion(db);
      }
    }
    const fresh = db.prepare("SELECT * FROM memories WHERE id = ?").get(numId);
    try { indexFtsMemoryRow(db, fresh); } catch {}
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
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const minTs = Date.now() - 8 * 86400_000;
  const pastRows = db
    .prepare("SELECT sender_id, text, created_at FROM memory_chat_log WHERE chat_key = ? AND bot_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 1200")
    .all(cleanKey, bot, minTs);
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

function saveRelationLocked({ chatKey = "", subjName, subjQQ = "", pred, objName, objQQ = "", speakerQQ = "", quote = "", botId = undefined }) {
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
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, blocked: true, reason: "account_unavailable" };
  const now = Date.now();
  if (!memoryScopeAllowed(chatKey)) return {ok:false,blocked:true,reason:"scope_unavailable"};
  const changed = () => markDataChanged(db,new Map([[String(chatKey || "global"),
    [...new Set([sQQ,oQQ].filter(Boolean).concat(!sQQ && !oQQ ? [""] : []))].map(id=>[0,id])]]), bot);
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
      db.prepare("UPDATE memory_relations SET quote = ?, speaker_qq = CASE WHEN ? != '' THEN ? ELSE speaker_qq END WHERE id = ? AND bot_id = ?")
        .run(String(quote).slice(0, 160), String(speakerQQ || ""), String(speakerQQ || ""), dup.id, bot);
    }
    return { ok: true, id: dup.id, deduplicated: true };
  }
  const res = db
    .prepare(
      `INSERT INTO memory_relations (bot_id, chat_key, subj_name, subj_qq, pred, obj_name, obj_qq, speaker_qq, quote, created_at, obsolete)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(bot, String(chatKey || ""), sName, sQQ, p, oName, oQQ, String(speakerQQ || "").trim(), String(quote || "").trim().slice(0, 160), now);
  changed();
  return { ok: true, id: Number(res.lastInsertRowid) };
}

export function listRelations({ requireUserIds = false, chatKey = "", userIds = [], includeObsolete = false, limit = 200 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = [];
  if (!includeObsolete) clauses.push("obsolete = 0");
  if (chatKey) {
    clauses.push("(chat_key = ? OR chat_key = '')");
    params.push(String(chatKey));
  }
  const cleanIds = [...new Set((Array.isArray(userIds) ? userIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (requireUserIds && !cleanIds.length) return [];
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
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, id: Number(id) || 0, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error("Valid relation id is required");
  return inSavepoint(db,()=>{
    const row=db.prepare("UPDATE memory_relations SET obsolete=1 WHERE id=? AND bot_id=? RETURNING chat_key").get(numId, bot);
    if (row) {
      bumpForgetVersion();
      if (row.chat_key) db.prepare(`INSERT INTO app_meta(key,value) VALUES(?,'1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`).run(`memory_rev:${bot}:${row.chat_key}`);
    }
    return {ok:Boolean(row),id:numId};
  });
}

export function getChatImpression(chatKey) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) return null;
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return null;
  return db.prepare("SELECT chat_key,vibe,topics,impression,short_term,short_term_through,updated_at FROM chat_impressions WHERE bot_id = ? AND chat_key = ?").get(bot, cleanKey) || null;
}

// A manual reset leaves the underlying impression available for inspection.
// Do not seed the next conversation or a new distillation with the old text.
export function getChatResetBoundary(chatKey) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return null;
  return db.prepare(`SELECT reset_after,reset_at,pending_at_reset FROM chat_context
    WHERE chat_key=? AND bot_id=? AND (reset_after>0 OR reset_at>0)`)
    .get(String(chatKey), bot);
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
  const row = bot ? db.prepare("SELECT * FROM chat_impressions WHERE bot_id=? AND chat_key=?").get(bot, key) : null;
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
  const bot=getActiveBotId(db);
  if (!key || !bot || !memoryScopeAllowed(key) || key.endsWith(":work")) return null;
  const {visible}=impressionState(db,key,getChatResetBoundary(key),bot);
  const fields=Object.values(visible);
  if (!fields.length) return null;
  const result={chat_key:key,updated_at:Math.max(...fields.map(x=>x.source.at)),short_term_through:visible.short_term?.through || 0};
  for (const k of impressionKeys) result[k]=visible[k]?.value || "";
  return result;
}

export function listChatImpressions(limit = 100) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  return db.prepare("SELECT chat_key,vibe,topics,impression,short_term,short_term_through,updated_at FROM chat_impressions WHERE bot_id = ? ORDER BY updated_at DESC LIMIT ?").all(bot, safeLimit);
}

export function saveChatImpression(input,{panel=false}={}) {
  return inSavepoint(getDb(),()=>writeChatImpression(input,panel));
}

function writeChatImpression({ chatKey, vibe = "", topics = "", impression = "", shortTerm = "", shortTermThrough = 0, overwrite = false, sourceIds, botId = undefined },panel) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) throw new Error("chatKey is required");
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return null;
  const boundary = getChatResetBoundary(cleanKey);
  const now = Math.max(Date.now(), (boundary?.reset_at || 0) + 1);
  const v = String(vibe || "").trim().slice(0, 120);
  const t = String(topics || "").trim().slice(0, 160);
  const imp = String(impression || "").trim().slice(0, 200);
  const st = String(shortTerm || "").trim().slice(0, 200);
  const stThrough = Number.isFinite(Number(shortTermThrough)) && Number(shortTermThrough) > 0
    ? Math.round(Number(shortTermThrough)) : (st && boundary ? now : 0);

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
  db.prepare(`INSERT INTO chat_impressions(bot_id,chat_key,vibe,topics,impression,short_term,short_term_through,updated_at,provenance_json,isolated_json)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(bot_id,chat_key) DO UPDATE SET
    vibe=excluded.vibe,topics=excluded.topics,impression=excluded.impression,short_term=excluded.short_term,
    short_term_through=excluded.short_term_through,updated_at=excluded.updated_at,
    provenance_json=excluded.provenance_json,isolated_json=excluded.isolated_json`)
    .run(bot,cleanKey,next.vibe,next.topics,next.impression,next.short_term,through,now,JSON.stringify(sources),
      Object.keys(held).length ? JSON.stringify(held) : "");
  return getChatImpression(cleanKey);
}

export function deleteChatImpression(chatKey) {
  const cleanKey = String(chatKey || "").trim();
  if (!cleanKey) throw new Error("chatKey is required");
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, chatKey: cleanKey };
  const res = db.prepare("DELETE FROM chat_impressions WHERE bot_id = ? AND chat_key = ?").run(bot, cleanKey);
  return { ok: Number(res.changes || 0) > 0, chatKey: cleanKey };
}

// ===== v2 Memory Engine: affinity, assoc graph, recall log, cross-session, compression =====

export function getAffinity(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return normalizeAffinity({});
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return normalizeAffinity({});
  const row = readStatement(db, "SELECT affinity, affinity_events_json FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, uid);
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

function storeAffinity(db, bot, existing, uid, now, nextScore, nextEvents) {
  if (existing) {
    db.prepare("UPDATE user_profiles SET affinity = ?, affinity_events_json = ?, updated_at = ? WHERE bot_id = ? AND user_id = ?")
      .run(nextScore, JSON.stringify(nextEvents), now, bot, uid);
  } else {
    db.prepare(
      "INSERT INTO user_profiles (bot_id, user_id, nickname, impression, relationship, updated_at, affinity, affinity_events_json) VALUES (?, ?, '', '', '', ?, ?, ?)",
    ).run(bot, uid, now, nextScore, JSON.stringify(nextEvents));
  }
}

export function nudgeAffinity(userId, rawDelta, reason, chatKey, options) {
  return inSavepoint(getDb(), () => nudgeAffinityLocked(userId, rawDelta, reason, chatKey, options));
}

function nudgeAffinityLocked(userId, rawDelta, reason = "", chatKey = "", { ownerQQ = undefined, manual = false, nowMs = undefined, botId = undefined } = {}) {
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
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  const existing = readStatement(db, "SELECT user_id, affinity, affinity_events_json FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, uid);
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

  storeAffinity(db, bot, existing, uid, now, nextScore, nextEvents);
  return { ok: true, userId: uid, ...normalizeAffinity({ affinity: nextScore, affinityEvents: nextEvents }), delta: appliedDelta };
}

export function setAffinity(userId, targetScore, reason, options) {
  return inSavepoint(getDb(), () => setAffinityLocked(userId, targetScore, reason, options));
}

function setAffinityLocked(userId, targetScore, reason = "手动调整", { ownerQQ = undefined, chatKey = "", botId = undefined } = {}) {
  const uid = String(userId || "").trim();
  if (isNoMemoryUser(uid)) return { ok: false, blocked: true, reason: "no_memory_user" };
  if (!/^\d{5,15}$/.test(uid)) return { ok: false, reason: "invalid_user" };
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(loadConfig()?.ownerQQ || "").trim();
  const isOwner = Boolean(resolvedOwner && uid === resolvedOwner);
  let nextScore = clampAffinity(targetScore, DEFAULT_AFFINITY);
  if (isOwner && nextScore < DEFAULT_AFFINITY) nextScore = DEFAULT_AFFINITY;
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  const existing = readStatement(db, "SELECT user_id, affinity, affinity_events_json FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, uid);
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
  storeAffinity(db, bot, existing, uid, now, nextScore, nextEvents);
  return { ok: true, userId: uid, ...normalizeAffinity({ affinity: nextScore, affinityEvents: nextEvents }) };
}

export function listChatParticipantIds(chatKey) {
  const key = String(chatKey || "").trim();
  if (!key) return new Set();
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return new Set();
  const rows = db.prepare("SELECT DISTINCT sender_id FROM memory_chat_log WHERE chat_key = ? AND bot_id = ?").all(key, bot);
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

export async function buildMemoryAssoc({ minSim, perNode, maxPool = 1000, force = false } = {}) {
  const cfg = loadConfig();
  if (!force && !isMemoryEmbeddingSyncEnabled(cfg)) {
    return { ok: true, skipped: true, reason: "embedding_sync_disabled", nodes: 0, edges: 0 };
  }
  const status = await getReadyVectorStatus();
  if (!status?.ready || !status.modelKey) return {ok:true,skipped:true,nodes:0,edges:0};
  const graphVersion = () => [getForgetVersion(),getAppMeta("memory_maintenance_epoch")].join("/");
  const version = graphVersion();
  const db = getDb();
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
    const bot = getActiveBotId(db);
    scopes = bot ? db.prepare("SELECT DISTINCT scope FROM memories WHERE bot_id = ? AND obsolete = 0").all(bot).map((r) => String(r.scope || "global")) : [];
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

function appendRecallLog(db, { whereKey = "", query = "", hits = [], shownIds = [], botId = undefined }) {
  try {
    const bot = resolveWriteBotId(db, botId);
    if (!bot) return;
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
      "INSERT INTO memory_recall_log (bot_id, at, where_key, query, hits_json, shown_ids_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(bot, Date.now(), String(whereKey || ""), cleanQ, JSON.stringify(compactHits), JSON.stringify(shownIds || []));
    db.prepare(
      "DELETE FROM memory_recall_log WHERE bot_id = ? AND id NOT IN (SELECT id FROM memory_recall_log WHERE bot_id = ? ORDER BY id DESC LIMIT 200)",
    ).run(bot, bot);
  } catch {}
}

export function recordRecallLog({ whereKey = "", query = "", hits = [], shownIds = [], botId = undefined } = {}) {
  return appendRecallLog(getDb(), { whereKey, query, hits, shownIds, botId });
}

export function recordMemoryTrace({
  whereKey = "",
  query = "",
  meta = {},
  previews = [],
  shownIds = [],
  botId = undefined,
  at = undefined,
} = {}) {
  try {
    const db = getDb();
    const bot = resolveWriteBotId(db, botId);
    if (!bot) return false;
    const cleanQ = String(query || "").trim().slice(0, 160);
    const safeMeta = meta && typeof meta === "object" ? meta : {};
    const cleanShownIds = [...new Set(
      (Array.isArray(shownIds) ? shownIds : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0),
    )];
    const metaEntry = {
      _meta: true,
      v: 5,
      entryType: String(safeMeta.entryType || "tool"),
      toolName: String(safeMeta.toolName || ""),
      turnId: String(safeMeta.turnId || ""),
      seq: Number(safeMeta.seq) || 1,
      args: safeMeta.args && typeof safeMeta.args === "object" && !Array.isArray(safeMeta.args) ? safeMeta.args : {},
      ok: safeMeta.ok !== false,
      reason: String(safeMeta.reason || ""),
      elapsedMs: Math.max(0, Math.round(Number(safeMeta.elapsedMs) || 0)),
      responseBytes: Math.max(0, Math.round(Number(safeMeta.responseBytes) || 0)),
      maxBytes: Math.max(0, Math.round(Number(safeMeta.maxBytes) || 6000)),
      budgetTrimmed: Boolean(safeMeta.budgetTrimmed),
      cacheHit: Boolean(safeMeta.cacheHit),
      ftsDegraded: Boolean(safeMeta.ftsDegraded),
      delivered: safeMeta.delivered !== false,
      counts: safeMeta.counts && typeof safeMeta.counts === "object" && !Array.isArray(safeMeta.counts) ? safeMeta.counts : {},
      uids: [...new Set((Array.isArray(safeMeta.uids) ? safeMeta.uids : []).map((u) => String(u || "").trim()).filter(Boolean))],
      logIds: [...new Set((Array.isArray(safeMeta.logIds) ? safeMeta.logIds : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))],
      scopes: [...new Set((Array.isArray(safeMeta.scopes) ? safeMeta.scopes : []).map((s) => String(s || "").trim()).filter(Boolean))],
      text: String(safeMeta.summaryText || cleanQ).slice(0, 160),
    };
    const compactPreviews = (Array.isArray(previews) ? previews : []).slice(0, 12).map((p) => {
      const item = p && typeof p === "object" ? p : {};
      const id = Number(item.id);
      const logId = Number(item.logId);
      const uid = String(item.uid || "").trim();
      return {
        kind: String(item.kind || "item").slice(0, 24),
        ...(Number.isInteger(id) && id > 0 ? { id } : {}),
        ...(Number.isInteger(logId) && logId > 0 ? { logId } : {}),
        ...(uid ? { uid } : {}),
        badge: String(item.badge || "").slice(0, 32),
        text: String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 140),
        sub: String(item.sub || "").replace(/\s+/g, " ").trim().slice(0, 80),
      };
    });
    for (const p of compactPreviews) {
      if (p.uid && !metaEntry.uids.includes(p.uid)) metaEntry.uids.push(p.uid);
      if (p.logId && !metaEntry.logIds.includes(p.logId)) metaEntry.logIds.push(p.logId);
    }
    const ts = Number.isFinite(Number(at)) && Number(at) > 0 ? Math.round(Number(at)) : Date.now();
    db.prepare(
      "INSERT INTO memory_recall_log (bot_id, at, where_key, query, hits_json, shown_ids_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(bot, ts, String(whereKey || ""), cleanQ, JSON.stringify([metaEntry, ...compactPreviews]), JSON.stringify(cleanShownIds));
    db.prepare(
      "DELETE FROM memory_recall_log WHERE bot_id = ? AND id NOT IN (SELECT id FROM memory_recall_log WHERE bot_id = ? ORDER BY id DESC LIMIT 200)",
    ).run(bot, bot);
    return true;
  } catch {
    return false;
  }
}

export function listRecallLogs(limit = 30) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
  const rawRows = db
    .prepare("SELECT id, at, where_key, query, hits_json, shown_ids_json FROM memory_recall_log WHERE bot_id = ? ORDER BY id DESC LIMIT 200")
    .all(bot);
  let hiddenLogStmt = null;
  const isLogHidden = (lid) => {
    const num = Number(lid);
    if (!Number.isInteger(num) || num <= 0) return false;
    hiddenLogStmt ??= db.prepare("SELECT memory_visible FROM chat_log WHERE bot_id = ? AND id = ? LIMIT 1");
    const row = hiddenLogStmt.get(bot, num);
    return Boolean(row && Number(row.memory_visible) === 0);
  };
  const out = [];
  for (const r of rawRows) {
    let hits = [];
    let shownIds = [];
    try { hits = JSON.parse(r.hits_json || "[]"); } catch {}
    try { shownIds = JSON.parse(r.shown_ids_json || "[]"); } catch {}
    const head = Array.isArray(hits) && hits[0] && hits[0]._meta === true ? hits[0] : null;
    if (head) {
      if (Array.isArray(head.uids) && head.uids.some((u) => u && isNoMemoryUser(u))) {
        continue;
      }
      if (Array.isArray(head.logIds) && head.logIds.some(isLogHidden)) {
        continue;
      }
    }
    out.push({ id: r.id, at: r.at, whereKey: r.where_key, query: r.query, hits, shownIds });
    if (out.length >= safeLimit) break;
  }
  return out;
}

export function clearRecallLogs() {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, deleted: 0 };
  const res = db.prepare("DELETE FROM memory_recall_log WHERE bot_id = ?").run(bot);
  return { ok: true, deleted: Number(res.changes || 0) };
}

let lastReplySweepAt = 0;

// A missing source on older rows requires a conservative, time-bounded
// room check. Cache one cut-off per room instead of rescanning every reply.
function replyAccess(db) {
  const bot = getActiveBotId(db);
  const cutoffs=new Map();
  const live=db.prepare(`SELECT 1 FROM memory_chat_log WHERE id=? AND bot_id=? AND chat_key=? AND is_bot=1`);
  return (r,sweep=false)=>{
    if (!bot || String(r.bot_id || "") !== bot) return false;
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

export function recordBotGroupReply({ chatKey, messageId = "", persona = "", body = "", deliveredAt = Date.now(), sourceIds, logId = 0, botId = undefined }) {
  const ck = String(chatKey || "").trim();
  if (!ck.startsWith("group:")) return false;
  const cleanBody = String(body || "").replace(/\s+/g, " ").trim().slice(0, 720);
  if (!cleanBody || cleanBody === "NO_REPLY") return false;
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return false;
  const now = Number(deliveredAt) || Date.now();
  if (now - lastReplySweepAt >= 3600_000) {
    inSavepoint(db,()=>{
      const visible=replyAccess(db);
      const rows=db.prepare(`SELECT id,bot_id,chat_key,delivered_at,provenance_json FROM bot_group_replies
        WHERE bot_id=? AND delivered_at<? AND memory_allowed(chat_key,'','')`);
      const ids=[];
      for (const r of rowsOf(rows,bot,now-24*3600_000)) if (visible(r,true)) ids.push(r.id);
      if (ids.length) db.prepare("DELETE FROM bot_group_replies WHERE bot_id=? AND id IN (SELECT value FROM json_each(?))").run(bot, JSON.stringify(ids));
    });
    lastReplySweepAt = now;
  }
  const source=roomSource(sourceIds,bot,now);
  if (Number.isSafeInteger(logId) && logId>0) source.logId=logId;
  db.prepare(
    "INSERT INTO bot_group_replies (bot_id, chat_key, message_id, persona, body, delivered_at, provenance_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(bot,ck,String(messageId || ""),String(persona || ""),cleanBody,now,JSON.stringify(source));
  return true;
}

export function invalidateBotGroupReply(chatKey, messageId) {
  const ck = String(chatKey || "").trim();
  const mid = String(messageId || "").trim();
  if (!ck || !mid) return 0;
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return 0;
  const res = db.prepare("DELETE FROM bot_group_replies WHERE bot_id = ? AND chat_key = ? AND message_id = ?").run(bot, ck, mid);
  return Number(res.changes || 0);
}

export function listRecentBotGroupReplies({ excludeChatKey = "", hours = 24, limit = 100 } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const cutoff = Date.now() - Math.max(1, Number(hours) || 24) * 3600_000;
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const visible = replyAccess(db);
  const out = [];
  const rows = db.prepare(`SELECT id,bot_id,chat_key,message_id,persona,body,delivered_at,provenance_json FROM bot_group_replies
    WHERE bot_id=? AND delivered_at>=? AND chat_key!=? AND memory_allowed(chat_key,'','') ORDER BY delivered_at DESC,id DESC`);
  for (const r of rowsOf(rows,bot,cutoff,String(excludeChatKey))) {
    if (!visible(r) || hasSensitiveSecret(r.body)) continue;
    const {provenance_json,bot_id,...reply}=r;
    out.push(reply);
    if (out.length >= safeLimit) break;
  }
  return out;
}

export function getRecentGroupLogsForCrossSession({ allowedGroups = [], allowAllGroups = false, maxGroups = 8, perGroup = 24, maxAgeHours = 24 } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const noMemSet = getNoMemoryUserSet();
  const cutoff = Date.now() - Math.max(1, Number(maxAgeHours) || 24) * 3600_000;
  let keys = [];
  if (allowAllGroups) {
    keys = db
      .prepare("SELECT chat_key, MAX(created_at) AS lastAt FROM memory_chat_log WHERE bot_id = ? AND chat_key LIKE 'group:%' AND created_at >= ? GROUP BY chat_key ORDER BY lastAt DESC LIMIT ?")
      .all(bot, cutoff, Math.max(1, Math.min(20, Number(maxGroups) || 8)))
      .map((r) => String(r.chat_key));
  } else {
    keys = (Array.isArray(allowedGroups) ? allowedGroups : [])
      .map((g) => `group:${String(g).trim()}`)
      .filter((k) => k.length > 6)
      .slice(0, Math.max(1, Math.min(20, Number(maxGroups) || 8)));
  }
  const out = [];
  const stmt = db.prepare(
    "SELECT chat_key, sender_id, sender_name, text, created_at FROM memory_chat_log WHERE chat_key = ? AND bot_id = ? AND created_at >= ? ORDER BY id DESC LIMIT ?",
  );
  for (const ck of keys) {
    const rows = stmt.all(ck, bot, cutoff, Math.max(4, Math.min(60, Number(perGroup) || 24))).reverse();
    for (const r of rows) {
      if (r.sender_id && noMemSet.has(String(r.sender_id))) continue;
      const t = String(r.text || "").trim();
      if (!t || t.startsWith("/") || hasSensitiveSecret(t)) continue;
      out.push(r);
    }
  }
  return out;
}

const weakTopic=/^(?:喜欢|欢吃|欢喝|平时|经常|习惯|讨厌|周末|最近|今年|去年|准备|打算|计划|今天|昨天|正在|每周|每天|爱吃|热爱|兴趣|开始|以前|我.|.的|的.|\d+)$/u;
function topicalGroups(groups,minimum) {
  const result=[];
  for (const group of groups) {
    if (group.items.length<minimum) continue;
    const candidates=new Map(),used=new Set();
    for (const r of group.items) {
      const body=stripLeadingMemoryTs(r.content);
      const tags=extractContentTermsExcludingNames(body,[r.subject,r.about_name]);

      for (const tag of tags) if (!weakTopic.test(tag)) {
        if (!candidates.has(tag)) candidates.set(tag,[]);
        candidates.get(tag).push(r);
      }
    }
    // Complete-link clustering prevents a bridge vector joining unrelated endpoints.
    const embedSyncAllowed = isMemoryEmbeddingSyncEnabled(loadConfig());
    const status = embedSyncAllowed ? getLocalVectorStatus() : { ready: false };
    if (!status.ready) {
      // Offline, retain an explicit shared subject or a single low-tier
      // extraction batch with a repeated content character as its anchor.
      const byBatch=new Map();
      for (const r of group.items) {
        if (r.subject && r.subject!==r.about_name && !/^\d+$/.test(r.subject)) {
          const key="subject:"+r.subject;
          if (!candidates.has(key)) candidates.set(key,[]);
          candidates.get(key).push(r);
        }
        if (r.tier!==4 || !r.said_at) continue;
        if (!byBatch.has(r.said_at)) byBatch.set(r.said_at,[]);
        byBatch.get(r.said_at).push(r);
      }
      for (const [at,items] of byBatch) {
        const counts=new Map();
        for (const item of items) for (const c of new Set(stripLeadingMemoryTs(item.content))) {
          if (/^[\p{Script=Han}]$/u.test(c) && !/[我的了在是有很喜欢要不]/.test(c)) counts.set(c,(counts.get(c)||0)+1);
        }
        if ([...counts.values()].some(n=>n>=Math.max(3,items.length*0.75))) candidates.set("batch:"+at,items);
      }
    }
    if (status.ready && status.modelKey) {
      const clusters=[];
      for (const r of group.items) {
        if (r.embedding_model!==status.modelKey || r.embedding_dim!==status.dim || r.embedding?.length!==4*status.dim) continue;
        const vector=bufferToFloat32(r.embedding);
        const norm=Math.sqrt(vector.reduce((s,v)=>s+v*v,0));
        if (!norm || !Number.isFinite(norm)) continue;
        const unit=vector.map(x=>x/norm);
        let cluster=clusters.find(c=>c.every(item=>cosineSimilarity(item.unit,unit)>=0.82));
        if (!cluster) clusters.push(cluster=[]);
        cluster.push({unit,r});
      }
      for (const cluster of clusters) if (cluster.length>=minimum)
        candidates.set("vec-"+cluster[0].r.id,cluster.map(item=>item.r));
    }
    for (const r of group.items) {
      delete r.embedding;
      delete r.embedding_model;
      delete r.embedding_dim;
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
      `SELECT embedding,embedding_model,embedding_dim,id, scope, subject, content, tier, importance, about_qq, about_name, speaker_qq, source, status, obsolete, superseded_by, said_at, created_at, valid_from, valid_until, follow_up_at, follow_up_done, follow_up_closed_reason, event_status, event_start_at, original_start_at, revocation_fence, compressed_into
       FROM accessible_facts
       WHERE obsolete = 0 AND tier != 0 AND compressed_into IS NULL AND source NOT IN ('abstract','diary','panel','command') AND valid_from='' AND valid_until=''
       ORDER BY COALESCE(NULLIF(said_at, 0), created_at) ASC`,
    )
    .all();
  const groups = new Map();
  for (const r of rows) {
    if (!isCurrentFact(r, now) || isFollowUpActive(r, now) || involvesBlockedUser(r,noMemSet)) continue;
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
      `SELECT embedding,embedding_model,embedding_dim,id, scope, subject, content, tier, importance, about_qq, about_name, speaker_qq, status, obsolete, superseded_by, said_at, created_at, valid_from, valid_until, follow_up_at, follow_up_done, follow_up_closed_reason, event_status, event_start_at, original_start_at, revocation_fence
       FROM accessible_facts
       WHERE obsolete = 0 AND tier IN (1, 4, 5) AND importance < 5 AND source NOT IN ('abstract','diary','panel','command') AND valid_from='' AND valid_until=''
       AND COALESCE(NULLIF(said_at,0),created_at)<=?
       ORDER BY created_at DESC
       LIMIT 300`,
    )
    .all(cutoff);
  const buckets = new Map();
  for (const r of rows) {
    if (!isCurrentFact(r, now) || isFollowUpActive(r, now) || involvesBlockedUser(r,noMemSet)) continue;
    const key = JSON.stringify([r.scope,r.about_qq,r.speaker_qq,r.status]);
    if (!buckets.has(key)) buckets.set(key, { key, scope: r.scope || "global", aboutQQ: r.about_qq || "", aboutName: r.about_name || "", status: r.status || "fact", items: [] });
    buckets.get(key).items.push(r);
  }
  return topicalGroups(buckets.values(),Math.max(2,Number(minGroup)||4));
}

export function commitCompressionCluster({ cluster, abstractText, source = "abstract", isOwner = false, botId = undefined }) {
  const text = String(abstractText || "").trim();
  if (!cluster || !Array.isArray(cluster.ids) || cluster.ids.length < 2 || !text) return { ok: false };
  if (hasSensitiveSecret(text) || (!isOwner && looksLikeRuleMemory(text))) return { ok: false, blocked: true };
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, blocked: true, reason: "account_unavailable" };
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
        || r.tier === 0 || r.valid_from || r.valid_until || isFollowUpActive(r, now)
        || ["abstract","diary","panel","command"].includes(r.source) || involvesBlockedUser(r,blocked)) return 0;
    }
    const at = Math.max(...originals.map(r=>Number(r.said_at || r.created_at)));
    // Combining a set of minor notes does not turn it into an important fact.
    const summaryTier = originals.reduce((tier,r)=>strongerTier(tier,r.tier),base.tier);
    const importance = Math.min(4,Math.max(...originals.map(r=>r.importance)));
    const res = db.prepare(`INSERT INTO memories (
        bot_id,scope,subject,content,created_at,importance,last_accessed_at,tier,about_qq,about_name,
        source,status,speaker_qq,said_at,memory_scope,tier_since,source_log_id,source_version,cue_label
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,1,'')`)
      .run(bot, base.scope, cluster.aboutName || base.subject, `[${formatMemoryTimestamp(at)}] ${text}`, now,
        importance, now, summaryTier, base.about_qq, cluster.aboutName || "", source || "abstract", base.status,
        base.speaker_qq, at, base.memory_scope, now);
    const id = Number(res.lastInsertRowid);
    for (const r of originals) {
      const archived = supersedeMemory(r.id,id,{allowedScope:base.scope,protectPermanent:true,compressedInto:id,botId:bot});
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
  const bot = getActiveBotId(db);
  const active = bot ? db.prepare("SELECT COUNT(*) AS c FROM memories WHERE bot_id = ? AND obsolete = 0").get(bot)?.c || 0 : 0;
  const obsolete = bot ? db.prepare("SELECT COUNT(*) AS c FROM memories WHERE bot_id = ? AND obsolete = 1").get(bot)?.c || 0 : 0;
  const permanent = bot ? db.prepare("SELECT COUNT(*) AS c FROM memories WHERE bot_id = ? AND obsolete = 0 AND tier = 0").get(bot)?.c || 0 : 0;
  const embeddings = bot ? db.prepare("SELECT COUNT(*) AS c FROM memories WHERE bot_id = ? AND obsolete = 0 AND embedding IS NOT NULL").get(bot)?.c || 0 : 0;
  const compressed = bot ? db.prepare("SELECT COUNT(*) AS c FROM memories WHERE bot_id = ? AND source = 'abstract' AND obsolete = 0").get(bot)?.c || 0 : 0;
  const assocNodes = bot ? db.prepare("SELECT COUNT(DISTINCT e.from_id) AS c FROM memory_assoc e JOIN memories m ON m.id=e.from_id WHERE m.bot_id = ?").get(bot)?.c || 0 : 0;
  const assocEdges = bot ? Math.round((db.prepare("SELECT COUNT(*) AS c FROM memory_assoc e JOIN memories m ON m.id=e.from_id WHERE m.bot_id = ?").get(bot)?.c || 0) / 2) : 0;
  const relations = bot ? db.prepare("SELECT COUNT(*) AS c FROM memory_relations WHERE bot_id = ? AND obsolete = 0").get(bot)?.c || 0 : 0;
  const groupImpressions = bot ? db.prepare("SELECT COUNT(*) AS c FROM chat_impressions WHERE bot_id = ?").get(bot)?.c || 0 : 0;
  const recallLogs = bot ? db.prepare("SELECT COUNT(*) AS c FROM memory_recall_log WHERE bot_id = ?").get(bot)?.c || 0 : 0;
  const ledgerCount = bot ? db.prepare("SELECT COUNT(*) AS c FROM chat_log WHERE bot_id = ?").get(bot)?.c || 0 : 0;
  const wikiCardCount = bot ? db.prepare("SELECT COUNT(*) AS c FROM user_profiles WHERE bot_id = ? AND wiki_card != ''").get(bot)?.c || 0 : 0;
  let lastDistillAt = 0;
  try {
    lastDistillAt = bot ? Number(db.prepare("SELECT MAX(last_run_at) AS m FROM memory_distill_cursors WHERE bot_id = ?").get(bot)?.m) || 0 : 0;
  } catch {}
  let assocAt = 0;
  try { assocAt = Number(getAppMeta("assoc_rebuilt_at")) || 0; } catch {}
  const lastMaintDate = (bot ? getAppMeta(`last_memory_maintenance_date:${bot}`) : "")
    || (bot ? getAppMeta(`last_memory_cleanup_date:${bot}`) : "")
    || getAppMeta("last_memory_maintenance_date")
    || "";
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

function enrichNoteForWall(row, supersededMap, now = Date.now(), personNames = []) {
  const base = enrichMemoryRow(row, now);
  const displayText = stripLeadingMemoryTs(row.content || "");
  const uid = String(row.about_qq || scopePeer(row.scope) || "").trim();
  const presentationText = projectMemoryBody(displayText, {
    uid,
    names: [...(Array.isArray(personNames) ? personNames : []), row.about_name, row.subject].filter(Boolean),
    speakerQQ: row.speaker_qq,
    status: row.status,
    memoryScope: row.memory_scope,
  }).text;
  const supersededBy = Number(row.superseded_by) || 0;
  const supersededText = supersededBy && supersededMap.has(supersededBy)
    ? stripLeadingMemoryTs(supersededMap.get(supersededBy))
    : "";
  return {
    ...base,
    displayText,
    presentationText,
    validityText: formatValidityText(row),
    supersededText,
    importanceNorm: Math.max(0.1, Math.min(1, (Number(row.importance) || 3) / 5)),
  };
}

function loadSupersededTextMap(db, rows = [], bot = getActiveBotId(db)) {
  const ids = [...new Set(rows.map((r) => Number(r?.superseded_by) || 0).filter((n) => n > 0))];
  const map = new Map();
  if (!ids.length || !bot) return map;
  const ph = ids.map(() => "?").join(", ");
  const found = db.prepare(`SELECT id, content FROM memories WHERE bot_id = ? AND id IN (${ph})`).all(bot, ...ids);
  for (const f of found) map.set(f.id, f.content || "");
  return map;
}

const PERSON_NOTES = `MAX(about_name) AS last_name,
           SUM(CASE WHEN obsolete = 0 THEN 1 ELSE 0 END) AS live_cnt,
           SUM(CASE WHEN obsolete = 1 THEN 1 ELSE 0 END) AS old_cnt,
           COUNT(*) AS total_cnt,
           MAX(COALESCE(NULLIF(said_at, 0), created_at)) AS last_at`;
const PERSON_ACTIVITY = `chat_key,
           COUNT(*) AS cnt,
           MAX(created_at) AS last_at,
           (SELECT p.sender_name FROM chat_log p WHERE p.bot_id=l.bot_id AND p.chat_key=l.chat_key AND p.sender_id=l.sender_id
              AND p.sender_name!='' AND p.sender_name!=p.sender_id ORDER BY p.created_at DESC,p.id DESC LIMIT 1) AS last_name`;

function closenessScore(interactions, lastInteraction, notes, now) {
  const ageDays = lastInteraction ? Math.max(0, (now - lastInteraction) / 86400_000) : 999;
  return Math.round((
    Math.log2(1 + interactions) * 4 +
    (lastInteraction ? 2 / (1 + ageDays / 7) : 0) +
    Math.min(6, notes * 0.25)
  ) * 100) / 100;
}

// Both views start with the same profile. Only the detail view includes the Wiki card.
function personaSummary(id, row, owner, noMemory, now, detail = false) {
  const profile = row && enrichProfileRow(row, now, owner);
  const updated = Number(row?.updated_at) || 0;
  return {
    user_id: id, qq: id,
    nickname: row?.nickname || "", name: row?.nickname || "",
    alias: row?.alias || "", style: row?.style || "",
    persona: row?.persona || "", handle: row?.handle || "",
    relationship: row?.relationship || "",
    impression: row?.impression || "", text: row?.impression || "",
    // Preserve the original MCP text payload's field order as well as its values.
    ...(detail && {
      wikiCard: String(row?.wiki_card || ""),
      wikiUpdatedAt: Number(row?.wiki_updated_at) || 0,
    }),
    birthday: profile?.birthday || "", birthdayToday: Boolean(profile?.birthdayToday),
    like_status: row?.like_status || "",
    tags: profile?.tags || [], ownerFields: profile?.ownerFields || [],
    is_automated: Number(row?.is_automated) ? 1 : 0,
    affinity: profile ? profile.affinity : DEFAULT_AFFINITY,
    affinityLabel: profile ? profile.affinityLabel : affinityLabel(DEFAULT_AFFINITY),
    affinityEvents: profile ? profile.affinityEvents : [],
    notes: 0, notesTotal: 0, notesOld: 0, interactions: 0,
    lastActive: updated, lastInteraction: 0, closeness: 0, updated_at: updated,
    hasRelations: false, noMemory, isOwner: Boolean(owner && id === owner),
  };
}

export function getPersonaOverview({ ownerQQ = undefined, groupNames = {} } = {}) {
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const now = Date.now();
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  const botQQ = bot;
  const noMemSet = getNoMemoryUserSet();
  const people = new Map();
  const groupsByUser = new Map();
  const gNames = groupNames && typeof groupNames === "object" ? groupNames : {};

  const ensure = (qq, profile = null) => {
    const id = String(qq || "").trim();
    if (!/^\d{5,15}$/.test(id) || id === botQQ) return null;
    const current = people.get(id);
    if (current && !profile) return current;
    const person = personaSummary(id, profile, resolvedOwner, noMemSet.has(id), now);
    if (profile) person.lastActive = Math.max(current?.lastActive || 0, person.lastActive);
    people.set(id, person);
    return person;
  };

  const addGroup = (qq, gid) => {
    const cleanGid = String(gid || "").trim();
    if (!/^\d{5,15}$/.test(cleanGid)) return;
    if (!groupsByUser.has(qq)) groupsByUser.set(qq, new Set());
    groupsByUser.get(qq).add(cleanGid);
  };

  // 1) Profiles table
  for (const row of rowsOf(db.prepare("SELECT * FROM user_profiles WHERE bot_id = ?"), bot)) ensure(row.user_id, row);

  // 2) No-memory users (ensure visible so owner can manage/restore them)
  for (const uid of noMemSet) ensure(uid);

  // 3) Memories counts & group attribution
  const memAgg = rowsOf(db.prepare(`
    SELECT about_qq,
           ${PERSON_NOTES}
    FROM memories
    WHERE bot_id = ? AND about_qq != '' AND source != 'diary'
    GROUP BY about_qq
  `), bot);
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
  const memGroups = rowsOf(db.prepare(`
    SELECT DISTINCT about_qq, scope
    FROM memories
    WHERE bot_id = ? AND about_qq != '' AND scope LIKE 'group:%'
  `), bot);
  for (const row of memGroups) {
    const id = String(row.about_qq || "").trim();
    if (!people.has(id)) continue;
    addGroup(id, String(row.scope || "").slice(6));
  }

  // 4) Relations
  const relRows = rowsOf(db.prepare("SELECT subj_qq, subj_name, obj_qq, obj_name, chat_key FROM memory_relations WHERE bot_id = ? AND obsolete = 0"), bot);
  const relationNames = new Set();
  let hasKnownEndpoint = false;
  for (const r of relRows) {
    // Include name-only endpoints, but preserve the original gate for unbound graphs.
    if (r.subj_name) relationNames.add(r.subj_name);
    if (r.obj_name) relationNames.add(r.obj_name);
    for (const [qq, nm] of [[r.subj_qq, r.subj_name], [r.obj_qq, r.obj_name]]) {
      const p = ensure(qq);
      if (!p) continue;
      p.hasRelations = true;
      hasKnownEndpoint = true;
      if (!p.nickname && nm) {
        p.nickname = String(nm);
        p.name = String(nm);
      }
      if (String(r.chat_key || "").startsWith("group:")) addGroup(p.qq, String(r.chat_key).slice(6));
    }
  }

  // 5) Chat log activity (interactions, groups, lastActive, closeness)
  const chatAgg = rowsOf(db.prepare(`
    SELECT sender_id,
           ${PERSON_ACTIVITY}
    FROM chat_log l
    WHERE l.bot_id = ? AND sender_id != 'bot' AND sender_id != ''
    GROUP BY sender_id, chat_key ORDER BY last_at DESC, MAX(id) DESC
  `), bot);
  for (const row of chatAgg) {
    const p = ensure(row.sender_id);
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
    if (ck.startsWith("group:")) addGroup(p.qq, ck.slice(6));
  }

  // Compute closeness + groups array + relation name matching
  const result = [];
  for (const p of people.values()) {
    p.closeness = closenessScore(p.interactions, p.lastInteraction, p.notes, now);
    const gids = [...(groupsByUser.get(p.qq) || [])];
    p.groups = gids.map((id) => ({ id, name: String(gNames[id] || id) }));
    if (!p.hasRelations && hasKnownEndpoint) {
      p.hasRelations = relationNames.has(p.nickname) || relationNames.has(p.alias);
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
  const bot = getActiveBotId(db);
  if (!bot) return { list: [], total: 0, live: 0, old: 0, hasMore: false };
  const now = Date.now();
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)));
  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN obsolete = 0 THEN 1 ELSE 0 END) AS live,
           SUM(CASE WHEN obsolete = 1 THEN 1 ELSE 0 END) AS old
    FROM memories
    WHERE bot_id = ? AND source != 'diary' AND (about_qq = ? OR scope IN (?, ?))
  `).get(bot, id, `user:${id}`, `private:${id}`);
  const rows = db.prepare(`
    SELECT ${MEM_SELECT_COLS}
    FROM memories
    WHERE bot_id = ? AND source != 'diary' AND (about_qq = ? OR scope IN (?, ?))
    ORDER BY obsolete ASC, COALESCE(NULLIF(said_at, 0), created_at) DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(bot, id, `user:${id}`, `private:${id}`, safeLimit, safeOffset);
  const profForNames = readStatement(db, "SELECT nickname, alias FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, id);
  const personNames = [
    profForNames?.nickname,
    ...(String(profForNames?.alias || "").split(/[,，、/|]/u)),
  ].map((x) => String(x || "").trim()).filter(Boolean);
  const supersededMap = loadSupersededTextMap(db, rows, bot);
  const list = rows.map((r) => enrichNoteForWall(r, supersededMap, now, personNames));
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
  const bot = getActiveBotId(db);
  if (!bot) return null;
  const now = Date.now();
  const cfg = loadConfig();
  const resolvedOwner = ownerQQ !== undefined ? String(ownerQQ || "").trim() : String(cfg?.ownerQQ || "").trim();
  if (id === bot) return null;
  const gNames = groupNames && typeof groupNames === "object" ? groupNames : {};
  const noMemSet = getNoMemoryUserSet();

  const profRow = readStatement(db, "SELECT * FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, id);
  const memSummary = db.prepare(`
    SELECT ${PERSON_NOTES}
    FROM memories
    WHERE bot_id = ? AND about_qq = ? AND source != 'diary'
  `).get(bot, id);
  const chatRows = db.prepare(`
    SELECT ${PERSON_ACTIVITY}
    FROM chat_log l
    WHERE l.bot_id = ? AND sender_id = ?
    GROUP BY chat_key ORDER BY last_at DESC, MAX(id) DESC
  `).all(bot, id);

  const hasMem = Number(memSummary?.total_cnt) > 0;
  const hasChat = chatRows.length > 0;
  const hasNoMem = noMemSet.has(id);

  const directRelRows = db.prepare(
    "SELECT * FROM memory_relations WHERE bot_id = ? AND obsolete = 0 AND (subj_qq = ? OR obj_qq = ?) ORDER BY id DESC LIMIT 300",
  ).all(bot, id, id);

  if (!profRow && !hasMem && !hasChat && !hasNoMem && directRelRows.length === 0) {
    return null;
  }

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
    "SELECT DISTINCT scope FROM memories WHERE bot_id = ? AND about_qq = ? AND scope LIKE 'group:%'",
  ).all(bot, id);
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
  const person = personaSummary(id, profRow, resolvedOwner, hasNoMem, now, true);
  Object.assign(person, {
    nickname, name: nickname, notes,
    notesTotal: Number(memSummary?.total_cnt) || 0,
    notesOld: Number(memSummary?.old_cnt) || 0,
    interactions, lastActive, lastInteraction,
    closeness: closenessScore(interactions, lastInteraction, notes, now),
    hasRelations: directRelRows.length > 0,
    groups: [...groupSet].map(gid => ({ id: gid, name: String(gNames[gid] || gid) })),
  });

  const notesPage = getPersonaNotes(id, { limit: notesLimit, offset: notesOffset });
  const names = [person.nickname, person.alias].filter(Boolean);
  const relMap = new Map(directRelRows.map((r) => [r.id, r]));
  if (names.length > 0) {
    const ph = names.map(() => "?").join(", ");
    const nameRelRows = db.prepare(
      `SELECT * FROM memory_relations WHERE bot_id = ? AND obsolete = 0 AND (subj_name IN (${ph}) OR obj_name IN (${ph})) ORDER BY id DESC LIMIT 100`,
    ).all(bot, ...names, ...names);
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

function writePersonaPerson(qq, patch, { ownerQQ = undefined, botId = undefined } = {}) {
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
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, blocked: true, reason: "account_unavailable", message: "当前机器人账号不可用" };
  const prev = readStatement(db, "SELECT * FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, id) || {};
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
      bot_id, user_id, nickname, impression, relationship, alias, style, persona, handle,
      like_status, birthday, is_automated, evidence_json, tags_json, owner_fields_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, user_id) DO UPDATE SET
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
    bot,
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
      || Number(prev.is_automated || 0)!==nextRow.is_automated)) retireGroupIdentity(db,id,bot);
  const updated = enrichProfileRow(readStatement(db, "SELECT * FROM user_profiles WHERE bot_id = ? AND user_id = ?").get(bot, id), now, resolvedOwner);
  return { ok: true, message: "人物印象已保存", profile: updated };
}

export function updateRelation(id, patch) {
  return inSavepoint(getDb(), () => updateRelationLocked(id, patch));
}

function updateRelationLocked(id, { subjName, pred, objName, subjQQ, objQQ, quote, botId = undefined } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return { ok: false, message: "关系 ID 不对" };
  const sName = String(subjName || "").trim().slice(0, 32);
  const p = String(pred || "").trim().slice(0, 24);
  const oName = String(objName || "").trim().slice(0, 32);
  if (!sName || !p || !oName) return { ok: false, message: "要写成「主语 关系 宾语」" };
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, blocked: true, reason: "account_unavailable", message: "当前机器人账号不可用" };
  const prev = db.prepare("SELECT * FROM memory_relations WHERE id = ? AND bot_id = ?").get(numId, bot);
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
    WHERE id = ? AND bot_id = ?
  `).run(
    sName,
    p,
    oName,
    nextSubject,
    nextObject,
    quote !== undefined ? String(quote || "").trim().slice(0, 160) : prev.quote,
    numId,
    bot,
  );
  const updated = db.prepare("SELECT * FROM memory_relations WHERE id = ? AND bot_id = ?").get(numId, bot);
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
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, message: "当前账号未就绪" };
  const removed = inSavepoint(db, () => {
    db.prepare("DELETE FROM memory_cue_exposures WHERE bot_id=? AND user_id=?").run(bot, id);
    db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=? AND (about_qq=? OR speaker_qq=?)").run(bot, id, id);
    return archivePerson(db,id,{ botId: bot });
  });
  return {
    ok:true, ...removed,
    message: `已忘掉这个人（归档 ${removed.memoriesRemoved} 条记忆，${removed.relationsRemoved} 条关系）`,
  };
}

export function resetPersonPrivateMemory(qq, { ownerQQ = undefined } = {}) {
  const id = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(id)) return { ok:false, message:"QQ 号格式不正确" };
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return { ok: false, message: "当前账号未就绪" };
  const keepIdentity = id === String(ownerQQ ?? loadConfig()?.ownerQQ ?? "").trim();
  const removed = inSavepoint(db, () => {
    db.prepare("DELETE FROM memory_cue_exposures WHERE bot_id=? AND user_id=?").run(bot, id);
    db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=? AND (about_qq=? OR speaker_qq=?)").run(bot, id, id);
    return archivePerson(db,id,{ keepIdentity, botId: bot });
  });
  return {
    ok:true, ...removed,
    message: `已清理 ${removed.memoriesRemoved} 条记忆${removed.sessionReset ? "并重开私聊会话" : ""}（权限设置已保留）`,
  };
}

export function enqueuePendingInlineMemory({
  scope,
  subject = "",
  aboutQQ = "",
  aboutName = "",
  speakerQQ = "",
  memoryScope = "",
  content,
  importance = 3,
  tier = 2,
  evidenceText = "",
  isOwner = false,
  forgetVersion = "",
  botId = undefined,
} = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  const cleanScope = String(scope || "").trim();
  const cleanContent = String(content || "").trim();
  if (!cleanScope || !cleanContent) return { ok: false, reason: "missing_fields" };
  const cleanAbout = String(aboutQQ || "").trim();
  const opKey = [cleanScope, cleanAbout, cleanContent.normalize("NFKC").toLowerCase()].join("\x1f");
  // S3-P1-1: Clear any terminal (done/rejected/stale) tombstone for this op_key so a fact
  // previously rejected/expired/committed can be re-queued legitimately on new evidence!
  const res = inSavepoint(db, () => {
    db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=? AND op_key=? AND status!='pending'").run(bot, opKey);
    return db.prepare(`
      INSERT OR IGNORE INTO pending_inline_memories (
        bot_id, scope, subject, about_qq, about_name, speaker_qq, memory_scope,
        content, importance, tier, evidence_text, is_owner, forget_version, op_key, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      bot,
      cleanScope,
      String(subject || "").trim(),
      cleanAbout,
      String(aboutName || "").trim(),
      String(speakerQQ || "").trim(),
      String(memoryScope || "").trim(),
      cleanContent,
      Math.max(1, Math.min(5, Number(importance) || 3)),
      isFactTier(tier) ? Number(tier) : 2,
      String(evidenceText || "").slice(0, 1200),
      isOwner ? 1 : 0,
      String(forgetVersion ?? ""),
      opKey,
      Date.now(),
    );
  });
  return { ok: true, queued: Number(res.changes || 0) > 0, id: Number(res.lastInsertRowid) || 0, botId: bot };
}

export function listPendingInlineMemories({ limit = 24, botId = undefined } = {}) {
  const db = getDb();
  const bot = botId !== undefined ? resolveWriteBotId(db, botId) : getActiveBotId(db);
  if (!bot) return [];
  return db.prepare(
    "SELECT * FROM pending_inline_memories WHERE bot_id=? AND status='pending' ORDER BY id ASC LIMIT ?",
  ).all(bot, Math.max(1, Math.min(100, Number(limit) || 24)));
}

export function getPendingInlineMemoryById(id, { botId = undefined } = {}) {
  const db = getDb();
  const bot = botId !== undefined ? resolveWriteBotId(db, botId) : getActiveBotId(db);
  if (!bot) return null;
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  return db.prepare(
    "SELECT * FROM pending_inline_memories WHERE id=? AND bot_id=?",
  ).get(numId, bot) || null;
}

export function completePendingInlineMemory(id, status = "done", { botId = undefined, expectedStatus = null } = {}) {
  const db = getDb();
  const bot = botId !== undefined ? resolveWriteBotId(db, botId) : getActiveBotId(db);
  if (!bot) return false;
  const cleanStatus = ["done", "rejected", "stale"].includes(status) ? status : "done";
  if (typeof expectedStatus === "string" && expectedStatus) {
    const res = db.prepare(
      "UPDATE pending_inline_memories SET status=? WHERE id=? AND bot_id=? AND status=?",
    ).run(cleanStatus, Number(id), bot, expectedStatus);
    return Number(res.changes || 0) === 1;
  }
  const res = db.prepare(
    "UPDATE pending_inline_memories SET status=? WHERE id=? AND bot_id=?",
  ).run(cleanStatus, Number(id), bot);
  return Number(res.changes || 0) > 0;
}

/**
 * Forward-fences all prior active/hidden memories for a revoked fact/event so late-arriving
 * stale observations (said_at <= fenceMs) can never resurrect the retracted claim.
 * Never physically deletes referenced revision rows (non-destructive invalidation).
 */
export function fenceRevokedMemory(id, { fenceAt = Date.now(), reason = "revoked", botId = undefined } = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return { ok: false, reason: "invalid_id" };
  const fence = Math.max(1, Math.round(Number(fenceAt) || Date.now()));
  return inSavepoint(db, () => {
    const cur = db.prepare("SELECT * FROM memories WHERE id=? AND bot_id=?").get(numId, bot);
    if (!cur) return { ok: false, reason: "not_found" };
    const hist = [...parseHistoryArr(cur.history_json), { at: fence, content: stripLeadingMemoryTs(cur.content), status: reason }].slice(-12);
    const cleanReason = String(reason || "revoked").slice(0, 24);
    db.prepare(`
      UPDATE memories SET
        obsolete = 1,
        follow_up_done = 1,
        follow_up_closed_reason = CASE WHEN follow_up_at > 0 AND follow_up_closed_reason = '' THEN ? ELSE follow_up_closed_reason END,
        event_status = ?,
        event_closed_at = CASE WHEN event_closed_at = 0 THEN ? ELSE event_closed_at END,
        event_close_reason = CASE WHEN event_close_reason = '' THEN ? ELSE event_close_reason END,
        revocation_fence = MAX(revocation_fence, ?),
        source_log_id = 0,
        cue_label = '',
        history_json = ?,
        embedding = NULL,
        embedding_model = '',
        embedding_dim = 0
      WHERE id = ? AND bot_id = ?
    `).run(cleanReason, cleanReason, fence, cleanReason, fence, JSON.stringify(hist), numId, bot);
    db.prepare("UPDATE memory_source_refs SET state='revoked', live_log_id=NULL WHERE bot_id=? AND memory_id=? AND state='active'")
      .run(bot, numId);
    invalidateFact(db, cur);
    // Also forward-fence any earlier rows for the exact same (bot, scope, about_qq, singleFactKey)
    const key = cur.about_qq ? singleFactKey(cur.content, { uid: cur.about_qq, names: [cur.about_name, cur.subject] }) : "";
    let fencedPeers = 0;
    if (key) {
      const peers = db.prepare(
        "SELECT * FROM memories WHERE bot_id=? AND scope=? AND about_qq=? AND id<>?",
      ).all(bot, cur.scope, cur.about_qq, numId);
      const upd = db.prepare("UPDATE memories SET obsolete=1, revocation_fence=MAX(revocation_fence,?), event_status=CASE WHEN event_status='' THEN ? ELSE event_status END, embedding=NULL, embedding_model='', embedding_dim=0 WHERE id=? AND bot_id=?");
      const delAssoc = db.prepare("DELETE FROM memory_assoc WHERE from_id=? OR to_id=?");
      for (const p of peers) {
        if (singleFactKey(p.content, { uid: p.about_qq, names: [p.about_name, p.subject] }) !== key) continue;
        if (Number(p.said_at || p.created_at) <= fence) {
          upd.run(fence, String(reason || "revoked").slice(0, 24), p.id, bot);
          delAssoc.run(p.id, p.id);
          fencedPeers += 1;
        }
      }
    }
    bumpMemoryVersion(db);
    return { ok: true, id: numId, fenceAt: fence, fencedPeers };
  });
}

export function getCueExposure({ scope, userId, eventKey, botId = undefined } = {}) {
  const db = getDb();
  const bot = botId !== undefined ? String(botId || "").trim() : getActiveBotId(db);
  const cleanScope = String(scope || "").trim();
  const cleanUser = String(userId || "").trim();
  const cleanEvent = String(eventKey || "").trim();
  if (!bot || !cleanScope || !cleanUser || !cleanEvent) return null;
  return db.prepare(
    "SELECT bot_id, scope, user_id, event_key, memory_id, exposed_at FROM memory_cue_exposures WHERE bot_id=? AND scope=? AND user_id=? AND event_key=?",
  ).get(bot, cleanScope, cleanUser, cleanEvent) || null;
}

export function recordCueExposure({ scope, userId, eventKey, memoryId = 0, exposedAt = Date.now(), botId = undefined } = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  const cleanScope = String(scope || "").trim();
  const cleanUser = String(userId || "").trim();
  const cleanEvent = String(eventKey || "").trim();
  if (!bot || !cleanScope || !cleanUser || !cleanEvent) return { ok: false, reason: "invalid_fields" };
  const ts = Math.max(1, Math.round(Number(exposedAt) || Date.now()));
  db.prepare(`
    INSERT INTO memory_cue_exposures (bot_id, scope, user_id, event_key, memory_id, exposed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, scope, user_id, event_key) DO UPDATE SET
      memory_id = excluded.memory_id,
      exposed_at = MAX(memory_cue_exposures.exposed_at, excluded.exposed_at)
  `).run(bot, cleanScope, cleanUser, cleanEvent, Number(memoryId) || 0, ts);
  return { ok: true, botId: bot, scope: cleanScope, userId: cleanUser, eventKey: cleanEvent, exposedAt: ts };
}

export function getMemorySourceProvenance(memoryId, { includeContext = false, contextWindow = 3, botId = undefined } = {}) {
  const db = getDb();
  const bot = botId !== undefined ? String(botId || "").trim() : getActiveBotId(db);
  if (!bot) return { ok: false, reason: "not_found" };
  refreshMemoryAccess(db);
  return resolveMemoryProvenance(db, { botId: bot, memoryId, includeContext, contextWindow });
}

export function attachMemorySourceGroup({ scope, memoryId, sourceVersion = undefined, refs = [], appendGroup = true, botId = undefined } = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  const numId = Number(memoryId);
  if (!Number.isInteger(numId) || numId <= 0) return { ok: false, reason: "invalid_memory_id" };
  return inSavepoint(db, () => {
    const cur = db.prepare("SELECT id, scope, source_version, source_log_id FROM memories WHERE id=? AND bot_id=? AND obsolete=0").get(numId, bot);
    if (!cur) return { ok: false, reason: "not_found" };
    const ver = sourceVersion !== undefined ? Math.max(1, Math.trunc(Number(sourceVersion) || 1)) : Math.max(1, Number(cur.source_version) || 1);
    const res = writeMemorySourceGroup(db, {
      botId: bot,
      scope: scope || cur.scope,
      memoryId: numId,
      sourceVersion: ver,
      appendGroup,
      refs,
    });
    if (res.ok && res.primaryLogId > 0 && Number(cur.source_log_id) <= 0) {
      db.prepare("UPDATE memories SET source_log_id=? WHERE id=? AND bot_id=?").run(res.primaryLogId, numId, bot);
    }
    return res;
  });
}

export function revokeMemoryLogs(logIds = [], { reason = "revoked", fenceAt = Date.now(), botId = undefined } = {}) {
  const db = getDb();
  const bot = resolveWriteBotId(db, botId);
  if (!bot) return { ok: false, reason: "account_unavailable" };
  return inSavepoint(db, () => {
    const retiredMemIds = new Set();
    const res = revokeLogRefs(db, {
      botId: bot,
      logIds,
      reason,
      fenceAt,
      onRetireRows: (retired) => {
        retireDerivedFacts(db, retired);
        for (const r of retired || []) {
          if (Number(r?.id) > 0) retiredMemIds.add(Number(r.id));
        }
      },
    });
    const cleanLogIds = new Set((logIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0));
    if (cleanLogIds.size > 0 || retiredMemIds.size > 0) {
      clearRecallEvidence(db, { ids: retiredMemIds, logIds: cleanLogIds, botId: bot });
    }
    if (res.invalidatedMemories > 0 || res.reanchored > 0) bumpMemoryVersion(db);
    return { ok: true, ...res };
  });
}

export function getMemoryProvenanceStats({ botId = undefined } = {}) {
  const db = getDb();
  const bot = botId !== undefined ? String(botId || "").trim() : getActiveBotId(db);
  if (!bot) return { totalActive: 0, hasPrimaryAnchor: 0, completeVisibleEvidence: 0, detachedLongTermSource: 0, unknownSource: 0 };
  refreshMemoryAccess(db);
  return getProvenanceCoverageStats(db, { botId: bot });
}

export function getMemoryRelated(id, { limit = 6 } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return [];
  const db = getDb();
  const bot = getActiveBotId(db);
  if (!bot) return [];
  const anchor = db.prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE id = ? AND bot_id = ? AND source != 'diary'`).get(numId, bot);
  if (!anchor) return [];
  const now = Date.now();
  const safeLimit = Math.max(1, Math.min(20, Number(limit) || 6));
  const picked = new Map();
  const add = (row, reason) => {
    if (!row || row.id === numId || picked.has(row.id) || picked.size >= safeLimit) return;
    if (!isCurrentFact(row, now) || row.source === "diary") return;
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
    const rows = db.prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE bot_id = ? AND obsolete = 0 AND source != 'diary' AND id IN (${ph})`).all(bot, ...edges.map((e) => e.to_id));
    const map = new Map(rows.map((r) => [r.id, r]));
    for (const e of edges) add(map.get(e.to_id), `联想关联 (${Number(e.weight).toFixed(2)})`);
  }
  // 2) Same person recent memories
  if (anchor.about_qq && picked.size < safeLimit) {
    const rows = db.prepare(`
      SELECT ${MEM_SELECT_COLS} FROM accessible_facts
      WHERE bot_id = ? AND obsolete = 0 AND source != 'diary' AND id != ? AND about_qq = ?
      ORDER BY COALESCE(NULLIF(said_at, 0), created_at) DESC LIMIT ?
    `).all(bot, numId, String(anchor.about_qq), safeLimit);
    for (const r of rows) add(r, "同人物");
  }
  return [...picked.values()];
}

const saveMemoryLocked=createWriter({getDb,resolveWriteBotId,getForgetVersion,isSelfMemoryCandidate,isNoMemoryUser,isFactTier,tierFromImportance,
  strongerTier,isCurrentFact,reviseMemory,parseHistoryArr,formatMemoryTimestamp,embedMemoryRowById,
  enrichMemoryRow,getLocalVectorStatus});
export const {searchMemories,searchMemoriesHybrid}=createRetriever({
  getDb,getAppMeta,getRecallRevision,getNoMemoryUserSet,getLocalVectorStatus,
  getReadyVectorStatus,embedLocalText,validVector,enrichMemoryRow,retentionOf,isPermanentTier,
  MEM_SELECT_COLS,getMemoryAssocEdges,appendRecallLog,touchMemories,warmMemoryIndex});

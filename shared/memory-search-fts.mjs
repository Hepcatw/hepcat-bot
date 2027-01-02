import { inSavepoint } from "./sqlite-helpers.mjs";
import { stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";

const FTS_CATALOG_KEY = "memory_fts_catalog_v1";
const FTS_CATALOG_VERSION = "2";

const ftsStateByDb = new WeakMap();

function isCjkCodePoint(cp) {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2a6df)
  );
}

function isWordCodePoint(cp) {
  return (
    (cp >= 0x30 && cp <= 0x39) || // 0-9
    (cp >= 0x61 && cp <= 0x7a) || // a-z
    cp === 0x5f || // _
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana + Katakana
    (cp >= 0xac00 && cp <= 0xd7af) // Hangul
  );
}

/**
 * Pure Unicode character-code tokenizer for Chinese/multilingual FTS5 indexing (zero natural-language regexes).
 * Emits CJK unigrams + adjacent bigrams plus contiguous ASCII/alphanumeric/kana/hangul tokens.
 */
export function tokenizeForFts(rawText, { maxTokens = 512 } = {}) {
  const normalized = stripLeadingMemoryTs(String(rawText || "")).normalize("NFKC").toLowerCase();
  if (!normalized) return "";
  const out = [];
  let wordBuf = "";
  let cjkBuf = [];

  const flushWord = () => {
    if (!wordBuf) return;
    out.push(wordBuf);
    wordBuf = "";
  };
  const flushCjk = () => {
    if (!cjkBuf.length) return;
    for (let i = 0; i < cjkBuf.length; i++) {
      out.push(cjkBuf[i]);
      if (i + 1 < cjkBuf.length) out.push(cjkBuf[i] + cjkBuf[i + 1]);
    }
    cjkBuf = [];
  };

  for (const ch of normalized) {
    if (out.length >= maxTokens) break;
    const cp = ch.codePointAt(0);
    if (isCjkCodePoint(cp)) {
      flushWord();
      cjkBuf.push(ch);
    } else if (isWordCodePoint(cp)) {
      flushCjk();
      wordBuf += ch;
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();
  return out.slice(0, maxTokens).join(" ");
}

/**
 * Extract compact query tokens for FTS5 MATCH + JS visible-domain scoring.
 * Uses adjacent CJK bigrams for >=2-char runs (with unigram fallback for 1-char runs) and full ASCII/digit words.
 */
export function extractSearchTokens(rawTerm) {
  const normalized = String(rawTerm || "").normalize("NFKC").toLowerCase().trim();
  if (!normalized) return [];
  const tokens = [];
  const seen = new Set();
  const push = (tok) => {
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    tokens.push(tok);
  };
  let wordBuf = "";
  let cjkBuf = [];
  const flushWord = () => {
    if (!wordBuf) return;
    push(wordBuf);
    wordBuf = "";
  };
  const flushCjk = () => {
    if (!cjkBuf.length) return;
    if (cjkBuf.length === 1) {
      push(cjkBuf[0]);
    } else {
      for (let i = 0; i + 1 < cjkBuf.length; i++) {
        push(cjkBuf[i] + cjkBuf[i + 1]);
      }
    }
    cjkBuf = [];
  };
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    if (isCjkCodePoint(cp)) {
      flushWord();
      cjkBuf.push(ch);
    } else if (isWordCodePoint(cp)) {
      flushCjk();
      wordBuf += ch;
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();
  return tokens.slice(0, 24);
}

function escapeFtsToken(tok) {
  return `"${String(tok).replaceAll('"', '""')}"`;
}

export function buildFtsMatchExpression(terms) {
  const list = Array.isArray(terms) ? terms : [terms];
  const groups = [];
  for (const raw of list) {
    const toks = extractSearchTokens(raw);
    if (!toks.length) continue;
    if (toks.length === 1) {
      groups.push(escapeFtsToken(toks[0]));
    } else {
      groups.push(`(${toks.map(escapeFtsToken).join(" AND ")})`);
    }
    if (groups.length >= 12) break;
  }
  return groups.join(" OR ");
}

export function isFtsAvailable(db) {
  if (!db) return false;
  const cached = ftsStateByDb.get(db);
  if (cached) return cached.available;
  return ensureMemoryFtsInstalled(db).available;
}

export function setFtsAvailableOverrideForTest(db, available) {
  if (!db) return;
  if (available === null || available === undefined) {
    ftsStateByDb.delete(db);
  } else {
    ftsStateByDb.set(db, { available: Boolean(available), installed: true });
  }
}

/**
 * Installs independent FTS5 catalog (`memory_fts_map` + `memory_fts` + atomic cleanup triggers)
 * without bumping PRAGMA user_version. Degrades gracefully if host SQLite lacks FTS5.
 */
export function ensureMemoryFtsInstalled(db) {
  if (!db) return { available: false, installed: false };
  const cached = ftsStateByDb.get(db);
  if (cached?.installed) return cached;

  try {
    // Fast read-only check: if the complete FTS5 catalog, triggers, and version marker
    // are already installed, populate per-connection state without acquiring a writer lock.
    const existingObjCount = Number(
      db.prepare(
        `SELECT count(*) AS n FROM sqlite_schema WHERE name IN (
          'memory_fts_map', 'memory_fts',
          'trg_fts_chat_log_delete', 'trg_fts_chat_log_hide', 'trg_fts_chat_log_update',
          'trg_fts_memories_delete', 'trg_fts_memories_obsolete', 'trg_fts_memories_update'
        )`,
      ).get()?.n,
    ) || 0;
    const metaVer = db.prepare("SELECT value FROM app_meta WHERE key=?").get(FTS_CATALOG_KEY)?.value;
    if (existingObjCount === 8 && String(metaVer || "") === FTS_CATALOG_VERSION) {
      const state = { available: true, installed: true };
      ftsStateByDb.set(db, state);
      return state;
    }
    const versionChanged = String(metaVer || "") !== FTS_CATALOG_VERSION;
    inSavepoint(db, () => {
      if (versionChanged) {
        db.exec(`
          DROP TRIGGER IF EXISTS trg_fts_chat_log_delete;
          DROP TRIGGER IF EXISTS trg_fts_chat_log_hide;
          DROP TRIGGER IF EXISTS trg_fts_chat_log_update;
          DROP TRIGGER IF EXISTS trg_fts_memories_delete;
          DROP TRIGGER IF EXISTS trg_fts_memories_obsolete;
          DROP TRIGGER IF EXISTS trg_fts_memories_update;
        `);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_fts_map (
          doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('log', 'mem')),
          source_id INTEGER NOT NULL,
          tokens TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL DEFAULT 0,
          UNIQUE(bot_id, scope, source_kind, source_id)
        );
        CREATE INDEX IF NOT EXISTS idx_memory_fts_map_source
          ON memory_fts_map(source_kind, source_id);
        CREATE INDEX IF NOT EXISTS idx_memory_fts_map_bot_scope
          ON memory_fts_map(bot_id, scope, source_kind, source_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          tokens,
          content='',
          tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS trg_fts_chat_log_delete AFTER DELETE ON chat_log
        BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, tokens)
            SELECT 'delete', doc_id, tokens FROM memory_fts_map
            WHERE source_kind='log' AND source_id=old.id AND tokens<>'';
          DELETE FROM memory_fts_map WHERE source_kind='log' AND source_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_fts_chat_log_hide AFTER UPDATE OF memory_visible ON chat_log
        WHEN new.memory_visible != 1
        BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, tokens)
            SELECT 'delete', doc_id, tokens FROM memory_fts_map
            WHERE source_kind='log' AND source_id=old.id AND tokens<>'';
          DELETE FROM memory_fts_map WHERE source_kind='log' AND source_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_fts_chat_log_update AFTER UPDATE OF text, sender_name ON chat_log
        WHEN old.text IS NOT new.text OR old.sender_name IS NOT new.sender_name
        BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, tokens)
            SELECT 'delete', doc_id, tokens FROM memory_fts_map
            WHERE source_kind='log' AND source_id=old.id AND tokens<>'';
          DELETE FROM memory_fts_map WHERE source_kind='log' AND source_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_fts_memories_delete AFTER DELETE ON memories
        BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, tokens)
            SELECT 'delete', doc_id, tokens FROM memory_fts_map
            WHERE source_kind='mem' AND source_id=old.id AND tokens<>'';
          DELETE FROM memory_fts_map WHERE source_kind='mem' AND source_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_fts_memories_obsolete AFTER UPDATE OF obsolete ON memories
        WHEN new.obsolete != 0
        BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, tokens)
            SELECT 'delete', doc_id, tokens FROM memory_fts_map
            WHERE source_kind='mem' AND source_id=old.id AND tokens<>'';
          DELETE FROM memory_fts_map WHERE source_kind='mem' AND source_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_fts_memories_update AFTER UPDATE OF content, subject, about_name, quote ON memories
        WHEN old.content IS NOT new.content OR old.subject IS NOT new.subject
          OR old.about_name IS NOT new.about_name OR old.quote IS NOT new.quote
        BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, tokens)
            SELECT 'delete', doc_id, tokens FROM memory_fts_map
            WHERE source_kind='mem' AND source_id=old.id AND tokens<>'';
          DELETE FROM memory_fts_map WHERE source_kind='mem' AND source_id=old.id;
        END;
      `);
      db.prepare(
        "INSERT INTO app_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(FTS_CATALOG_KEY, FTS_CATALOG_VERSION);
    });
    const state = { available: true, installed: true };
    ftsStateByDb.set(db, state);
    return state;
  } catch (err) {
    const state = { available: false, installed: true, error: err?.message || String(err) };
    ftsStateByDb.set(db, state);
    return state;
  }
}

export function deleteFtsDoc(db, sourceKind, sourceId) {
  if (!db || !isFtsAvailable(db)) return false;
  const kind = sourceKind === "mem" ? "mem" : "log";
  const id = Number(sourceId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const existing = db.prepare(
    "SELECT doc_id, tokens FROM memory_fts_map WHERE source_kind=? AND source_id=?",
  ).all(kind, id);
  if (!existing.length) return false;
  const delFts = db.prepare("INSERT INTO memory_fts(memory_fts, rowid, tokens) VALUES('delete', ?, ?)");
  const delMap = db.prepare("DELETE FROM memory_fts_map WHERE doc_id=?");
  for (const row of existing) {
    if (row.tokens) delFts.run(row.doc_id, row.tokens);
    delMap.run(row.doc_id);
  }
  return true;
}

export function upsertFtsDoc(db, { botId, scope, sourceKind, sourceId, text }) {
  if (!db || !isFtsAvailable(db)) return false;
  const bot = String(botId || "").trim();
  const cleanScope = String(scope || "").trim();
  const kind = sourceKind === "mem" ? "mem" : "log";
  const id = Number(sourceId);
  if (!bot || !cleanScope || !Number.isInteger(id) || id <= 0) return false;

  const tokens = tokenizeForFts(text);
  const existing = db.prepare(
    "SELECT doc_id, bot_id, scope, tokens FROM memory_fts_map WHERE source_kind=? AND source_id=?",
  ).all(kind, id);

  if (existing.length === 1 && existing[0].bot_id === bot && existing[0].scope === cleanScope && existing[0].tokens === tokens) {
    return true;
  }

  const delFts = db.prepare("INSERT INTO memory_fts(memory_fts, rowid, tokens) VALUES('delete', ?, ?)");
  const delMap = db.prepare("DELETE FROM memory_fts_map WHERE doc_id=?");
  for (const row of existing) {
    if (row.tokens) delFts.run(row.doc_id, row.tokens);
    delMap.run(row.doc_id);
  }
  // Always record a memory_fts_map row (with tokens='' for tokenless rows like pure emoji/punctuation)
  // so incremental backfill never stalls re-scanning the same tokenless rows forever.
  // Empty-token rows are NOT inserted into the FTS5 virtual table, and UPDATE/HIDE/DELETE triggers
  // clear their map entry automatically if text changes or visibility is retracted/restored.
  const now = Date.now();
  const inserted = db.prepare(
    "INSERT INTO memory_fts_map(bot_id, scope, source_kind, source_id, tokens, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
  ).run(bot, cleanScope, kind, id, tokens, now);
  if (tokens) {
    const docId = Number(inserted.lastInsertRowid);
    db.prepare("INSERT INTO memory_fts(rowid, tokens) VALUES(?, ?)").run(docId, tokens);
  }
  return true;
}

export function indexFtsLogRow(db, row) {
  if (!db || !row || Number(row.memory_visible ?? 1) !== 1) return false;
  const text = [row.sender_name || "", row.text || ""].filter(Boolean).join(" ");
  return upsertFtsDoc(db, {
    botId: row.bot_id,
    scope: row.chat_key,
    sourceKind: "log",
    sourceId: row.id,
    text,
  });
}

export function indexFtsMemoryRow(db, row) {
  if (!db || !row) return false;
  if (Number(row.obsolete || 0) !== 0) {
    deleteFtsDoc(db, "mem", row.id);
    return false;
  }
  const text = [row.subject || "", row.about_name || "", stripLeadingMemoryTs(row.content || ""), row.quote || ""]
    .filter(Boolean)
    .join(" ");
  return upsertFtsDoc(db, {
    botId: row.bot_id,
    scope: row.scope,
    sourceKind: "mem",
    sourceId: row.id,
    text,
  });
}

/**
 * Incrementally backfills unindexed visible chat_log and active memories for a given (botId, allowedScopes).
 * Rechecks visibility/obsolete inside the savepoint so concurrent retractions are never resurrected.
 */
export function syncMemoryFtsForScopes(db, {
  botId,
  scopes = [],
  maxLogs = 4000,
  maxMemories = 2000,
  syncMems = true,
  syncLogs = true,
} = {}) {
  if (!db || !isFtsAvailable(db)) {
    return { ok: false, ftsAvailable: false, indexedLogs: 0, indexedMems: 0, hasMoreLogs: false, hasMoreMems: false, incomplete: false };
  }
  const bot = String(botId || "").trim();
  const cleanScopes = [...new Set((scopes || []).map(s => String(s || "").trim()).filter(Boolean))];
  if (!bot || !cleanScopes.length || (!syncMems && !syncLogs)) {
    return { ok: true, ftsAvailable: true, indexedLogs: 0, indexedMems: 0, hasMoreLogs: false, hasMoreMems: false, incomplete: false };
  }

  let indexedLogs = 0;
  let indexedMems = 0;
  let hasMoreMems = false;
  let hasMoreLogs = false;
  const memLimit = Math.max(1, Number(maxMemories) || 2000);
  const logLimit = Math.max(1, Number(maxLogs) || 4000);
  const ph = cleanScopes.map(() => "?").join(",");

  inSavepoint(db, () => {
    if (syncMems) {
      const missingMems = db.prepare(`
        SELECT f.id, f.bot_id, f.scope, f.subject, f.about_name, f.content, f.quote, f.obsolete
        FROM accessible_facts f
        WHERE f.bot_id = ? AND f.scope IN (${ph}) AND f.obsolete = 0
          AND NOT EXISTS (
            SELECT 1 FROM memory_fts_map m
            WHERE m.bot_id = f.bot_id AND m.scope = f.scope AND m.source_kind = 'mem' AND m.source_id = f.id
          )
        ORDER BY f.id DESC
        LIMIT ?
      `).all(bot, ...cleanScopes, memLimit + 1);
      if (missingMems.length > memLimit) {
        hasMoreMems = true;
        missingMems.length = memLimit;
      }
      for (const row of missingMems) {
        if (indexFtsMemoryRow(db, row)) indexedMems += 1;
      }
    }

    if (syncLogs) {
      const missingLogs = db.prepare(`
        SELECT l.id, l.bot_id, l.chat_key, l.sender_name, l.text, l.memory_visible
        FROM memory_chat_log l
        WHERE l.bot_id = ? AND l.chat_key IN (${ph}) AND l.memory_visible = 1
          AND NOT EXISTS (
            SELECT 1 FROM memory_fts_map m
            WHERE m.bot_id = l.bot_id AND m.scope = l.chat_key AND m.source_kind = 'log' AND m.source_id = l.id
          )
        ORDER BY l.id DESC
        LIMIT ?
      `).all(bot, ...cleanScopes, logLimit + 1);
      if (missingLogs.length > logLimit) {
        hasMoreLogs = true;
        missingLogs.length = logLimit;
      }
      for (const row of missingLogs) {
        if (indexFtsLogRow(db, row)) indexedLogs += 1;
      }
    }
  });

  return {
    ok: true,
    ftsAvailable: true,
    indexedLogs,
    indexedMems,
    hasMoreLogs,
    hasMoreMems,
    incomplete: Boolean(hasMoreLogs || hasMoreMems),
  };
}

/**
 * Visible-domain FTS5 search: joins memory_chat_log / accessible_facts BEFORE LIMIT,
 * so hidden, blocked, other-account, or other-room rows can NEVER crowd out visible hits
 * or contaminate ranking scores.
 */
export function searchFtsVisible(db, {
  botId,
  scopes = [],
  terms = [],
  sourceKind = "both", // "log" | "mem" | "both"
  senderId = "",
  aboutQQ = "",
  startMs = null,
  endMs = null,
  limit = 60,
  autoSync = true,
} = {}) {
  if (!db) return { ok: false, ftsAvailable: false, logs: [], memories: [] };
  if (!isFtsAvailable(db)) return { ok: false, ftsAvailable: false, degraded: true, logs: [], memories: [] };

  const bot = String(botId || "").trim();
  const cleanScopes = [...new Set((scopes || []).map(s => String(s || "").trim()).filter(Boolean))];
  if (!bot || !cleanScopes.length) return { ok: true, ftsAvailable: true, logs: [], memories: [] };

  if (autoSync) {
    syncMemoryFtsForScopes(db, {
      botId: bot,
      scopes: cleanScopes,
      syncMems: sourceKind === "mem" || sourceKind === "both",
      syncLogs: sourceKind === "log" || sourceKind === "both",
    });
  }

  const matchExpr = buildFtsMatchExpression(terms);
  if (!matchExpr) return { ok: true, ftsAvailable: true, logs: [], memories: [] };

  const ph = cleanScopes.map(() => "?").join(",");
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 60));
  let memories = [];
  let logs = [];

  if (sourceKind === "mem" || sourceKind === "both") {
    const clauses = [
      "m.bot_id = ?",
      `m.scope IN (${ph})`,
      "m.source_kind = 'mem'",
      "f.obsolete = 0",
    ];
    const params = [matchExpr, bot, ...cleanScopes];
    if (aboutQQ) {
      clauses.push("f.about_qq = ?");
      params.push(String(aboutQQ));
    }
    if (startMs !== null && startMs !== undefined && endMs !== null && endMs !== undefined && Number.isFinite(Number(startMs)) && Number.isFinite(Number(endMs))) {
      clauses.push("COALESCE(NULLIF(f.said_at, 0), f.created_at) >= ? AND COALESCE(NULLIF(f.said_at, 0), f.created_at) < ?");
      params.push(Number(startMs), Number(endMs));
    }
    params.push(safeLimit);
    memories = db.prepare(`
      WITH hits AS (
        SELECT rowid AS doc_id, bm25(memory_fts) AS rank_score FROM memory_fts WHERE memory_fts MATCH ?
      )
      SELECT f.*
      FROM hits
      CROSS JOIN memory_fts_map m ON m.doc_id = hits.doc_id
      CROSS JOIN accessible_facts f ON f.id = m.source_id AND f.bot_id = m.bot_id AND f.scope = m.scope
      WHERE ${clauses.join(" AND ")}
      ORDER BY hits.rank_score ASC, COALESCE(NULLIF(f.said_at, 0), f.created_at) DESC, f.id DESC
      LIMIT ?
    `).all(...params);
  }

  if (sourceKind === "log" || sourceKind === "both") {
    const clauses = [
      "m.bot_id = ?",
      `m.scope IN (${ph})`,
      "m.source_kind = 'log'",
    ];
    const params = [matchExpr, bot, ...cleanScopes];
    if (senderId) {
      clauses.push("l.sender_id = ?");
      params.push(String(senderId));
    }
    if (startMs !== null && startMs !== undefined && endMs !== null && endMs !== undefined && Number.isFinite(Number(startMs)) && Number.isFinite(Number(endMs))) {
      clauses.push("l.created_at >= ? AND l.created_at < ?");
      params.push(Number(startMs), Number(endMs));
    }
    params.push(safeLimit);
    logs = db.prepare(`
      WITH hits AS (
        SELECT rowid AS doc_id, bm25(memory_fts) AS rank_score FROM memory_fts WHERE memory_fts MATCH ?
      )
      SELECT l.id, l.chat_key, l.sender_id, l.sender_name, l.message_id, l.reply_to_id, l.text, l.created_at, l.is_bot
      FROM hits
      CROSS JOIN memory_fts_map m ON m.doc_id = hits.doc_id
      CROSS JOIN memory_chat_log l ON l.id = m.source_id AND l.bot_id = m.bot_id AND l.chat_key = m.scope
      WHERE ${clauses.join(" AND ")}
      ORDER BY hits.rank_score ASC, l.created_at DESC, l.id DESC
      LIMIT ?
    `).all(...params);
  }

  return { ok: true, ftsAvailable: true, logs, memories };
}

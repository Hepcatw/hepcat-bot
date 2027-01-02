// Versioned primary anchor (`source_log_id`) & internal support-group provenance
// (`memory_source_refs`) for Hepcatbot v5.
//
// Invariants (Codex Round 7):
// - `source_log_id = 0` is strictly an unbound/unknown sentinel, never a valid FK.
// - Support groups are atomic: all required refs in a `group_no` must be live and
//   authorized in `memory_chat_log`; deleting/hiding ANY member invalidates the group.
// - Independent alternate `group_no` for the same `source_version` can sustain a memory
//   after one source is revoked (re-promoting primary `source_log_id` atomically).
// - All reads re-authorize through `accessible_facts` + `memory_chat_log` (never ID±N).
// - Normal log aging/clear detaches live pointers + verbatim quote (`detached_aged`),
//   distinct from privacy revocation/forget (`revoked` / `forgotten`).

import { indexFtsMemoryRow } from "./memory-search-fts.mjs";

const VALID_ROLES = new Set(["primary", "question", "answer"]);

function expectedChatKeyForScope(scope) {
  const s = String(scope || "").trim();
  if (s.startsWith("group:") || s.startsWith("private:")) return s;
  if (s.startsWith("user:")) return "private:" + s.slice("user:".length);
  return "";
}

function makeSourceToken(logRow) {
  const mid = String(logRow?.message_id || "").trim();
  if (mid) return `msg:${mid}`;
  return `log:${Number(logRow?.id) || 0}`;
}

/**
 * Validates all candidate refs in-transaction against `memory_chat_log`.
 * Returns `{ ok: false }` if ANY required ref fails account/scope/visibility/speaker checks.
 */
export function validateSourceRefGroup(db, { botId, scope, refs = [] } = {}) {
  const cleanBot = String(botId || "").trim();
  const cleanScope = String(scope || "").trim();
  const expectedKey = expectedChatKeyForScope(cleanScope);
  if (!cleanBot || !cleanScope || !expectedKey || !Array.isArray(refs) || refs.length === 0) {
    return { ok: false, reason: "empty_or_invalid_scope", validated: [] };
  }

  const lookup = db.prepare(
    "SELECT id, bot_id, chat_key, sender_id, message_id, created_at FROM memory_chat_log WHERE id=? AND bot_id=?",
  );
  const seenKey = new Set();
  const validated = [];

  for (const raw of refs) {
    const logId = Number(raw?.logId ?? raw?.liveLogId ?? raw?.id);
    if (!Number.isInteger(logId) || logId <= 0) {
      return { ok: false, reason: "invalid_log_id", validated: [] };
    }
    const role = VALID_ROLES.has(String(raw?.role || "primary")) ? String(raw?.role || "primary") : "primary";
    const row = lookup.get(logId, cleanBot);
    if (!row) {
      return { ok: false, reason: "log_not_visible_or_missing", validated: [] };
    }
    if (String(row.chat_key || "") !== expectedKey) {
      return { ok: false, reason: "scope_mismatch", validated: [] };
    }
    const reqSpeaker = String(raw?.speakerId || "").trim();
    if (reqSpeaker && String(row.sender_id || "") !== reqSpeaker) {
      return { ok: false, reason: "speaker_mismatch", validated: [] };
    }
    const token = makeSourceToken(row);
    const dedup = `${role}\x1f${token}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);
    validated.push({
      logId: Number(row.id),
      role,
      sourceToken: token,
      speakerId: String(row.sender_id || ""),
      saidAt: Number(row.created_at) || 0,
    });
  }

  if (validated.length === 0) {
    return { ok: false, reason: "no_valid_refs", validated: [] };
  }

  // Primary anchor selection: explicit 'answer' (for Q&A confirmation) > 'primary' > first validated.
  // Never blindly pick MAX(logId).
  const anchor = validated.find(r => r.role === "answer")
    || validated.find(r => r.role === "primary")
    || validated[0];

  return {
    ok: true,
    primaryLogId: anchor.logId,
    validated,
  };
}

/**
 * Atomically writes one support group for `(botId, scope, memoryId, sourceVersion)`.
 * Picks next unused `groupNo` if `appendGroup` is true; otherwise writes into `groupNo`.
 */
export function writeMemorySourceGroup(db, {
  botId,
  scope,
  memoryId,
  sourceVersion = 1,
  groupNo = 1,
  appendGroup = false,
  refs = [],
  now = Date.now(),
} = {}) {
  const numMemId = Number(memoryId);
  const ver = Math.max(1, Math.trunc(Number(sourceVersion) || 1));
  if (!Number.isInteger(numMemId) || numMemId <= 0) {
    return { ok: false, reason: "invalid_memory_id", primaryLogId: 0 };
  }
  const check = validateSourceRefGroup(db, { botId, scope, refs });
  if (!check.ok) {
    return { ok: false, reason: check.reason, primaryLogId: 0 };
  }

  let targetGroupNo = Math.max(1, Math.trunc(Number(groupNo) || 1));
  if (appendGroup) {
    const existingRows = db.prepare(
      "SELECT group_no, role, source_token, state FROM memory_source_refs WHERE bot_id=? AND scope=? AND memory_id=? AND source_version=?",
    ).all(botId, scope, numMemId, ver);
    const wantedSig = check.validated.map(r => `${r.role}\x1f${r.sourceToken}`).sort().join("\x1e");
    const byGroup = new Map();
    let maxG = 0;
    for (const r of existingRows) {
      if (r.group_no > maxG) maxG = r.group_no;
      if (!byGroup.has(r.group_no)) byGroup.set(r.group_no, []);
      byGroup.get(r.group_no).push(r);
    }
    let matchedGroup = 0;
    for (const [gno, list] of byGroup.entries()) {
      const sig = list.map(r => `${r.role}\x1f${r.source_token}`).sort().join("\x1e");
      if (sig === wantedSig) {
        matchedGroup = gno;
        break;
      }
    }
    targetGroupNo = matchedGroup > 0 ? matchedGroup : (maxG + 1);
  }

  const ins = db.prepare(`
    INSERT INTO memory_source_refs (
      bot_id, scope, memory_id, source_version, group_no, role, live_log_id,
      source_token, speaker_id, said_at, state, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    ON CONFLICT(bot_id, scope, memory_id, source_version, group_no, role, source_token) DO UPDATE SET
      live_log_id = excluded.live_log_id,
      speaker_id = excluded.speaker_id,
      said_at = excluded.said_at,
      state = 'active'
  `);
  for (const r of check.validated) {
    ins.run(botId, scope, numMemId, ver, targetGroupNo, r.role, r.logId, r.sourceToken, r.speakerId, r.saidAt, now);
  }
  return {
    ok: true,
    primaryLogId: check.primaryLogId,
    groupNo: targetGroupNo,
    count: check.validated.length,
  };
}

/**
 * Finds all complete, currently visible support groups for a given `(botId, scope, memoryId, sourceVersion)`.
 * Every member ref in a group must be `state='active'`, non-null `live_log_id`, AND present in `memory_chat_log`.
 */
function findCompleteVisibleGroups(db, { botId, scope, memoryId, sourceVersion }) {
  const expectedKey = expectedChatKeyForScope(scope);
  if (!expectedKey) return [];
  const rows = db.prepare(`
    SELECT r.group_no, r.role, r.live_log_id, r.source_token, r.speaker_id, r.said_at, r.state,
           l.id AS visible_id, l.chat_key AS visible_chat_key, l.sender_id AS visible_sender_id,
           l.sender_name AS visible_sender_name, l.message_id AS visible_message_id,
           l.reply_to_id AS visible_reply_to_id, l.text AS visible_text, l.created_at AS visible_created_at
    FROM memory_source_refs r
    LEFT JOIN memory_chat_log l ON l.id = r.live_log_id AND l.bot_id = r.bot_id AND l.chat_key = ?
    WHERE r.bot_id = ? AND r.scope = ? AND r.memory_id = ? AND r.source_version = ?
    ORDER BY r.group_no ASC, CASE r.role WHEN 'question' THEN 0 WHEN 'answer' THEN 1 ELSE 2 END, r.live_log_id ASC
  `).all(expectedKey, botId, scope, memoryId, sourceVersion);

  const byGroup = new Map();
  for (const r of rows) {
    if (!byGroup.has(r.group_no)) byGroup.set(r.group_no, []);
    byGroup.get(r.group_no).push(r);
  }

  const complete = [];
  for (const [gno, members] of byGroup.entries()) {
    if (members.length === 0) continue;
    const allLive = members.every(m =>
      m.state === "active" && Number(m.live_log_id) > 0 && Number(m.visible_id) === Number(m.live_log_id),
    );
    if (!allLive) continue;
    const anchor = members.find(m => m.role === "answer")
      || members.find(m => m.role === "primary")
      || members[0];
    complete.push({
      groupNo: gno,
      primaryLogId: Number(anchor.live_log_id),
      members: members.map(m => ({
        role: m.role,
        logId: Number(m.live_log_id),
        speakerId: m.visible_sender_id,
        speakerName: m.visible_sender_name || "",
        messageId: m.visible_message_id || "",
        replyToId: m.visible_reply_to_id || "",
        text: m.visible_text || "",
        createdAt: Number(m.visible_created_at) || 0,
      })),
    });
  }
  return complete;
}

/**
 * Re-authorizes a memory and resolves its current-version provenance strictly through
 * `accessible_facts` + `memory_chat_log`. Invisible and non-existent rows return the
 * exact same `{ ok: false, reason: "not_found" }` response.
 */
export function resolveMemoryProvenance(db, {
  botId,
  memoryId,
  includeContext = false,
  contextWindow = 3,
} = {}) {
  const numId = Number(memoryId);
  if (!botId || !Number.isInteger(numId) || numId <= 0) {
    return { ok: false, reason: "not_found" };
  }
  const mem = db.prepare(
    "SELECT id, bot_id, scope, source_log_id, source_version, obsolete, revocation_fence FROM accessible_facts WHERE bot_id=? AND id=?",
  ).get(botId, numId);
  if (!mem) {
    return { ok: false, reason: "not_found" };
  }

  const ver = Math.max(1, Number(mem.source_version) || 1);
  const allRefs = db.prepare(
    "SELECT group_no, role, live_log_id, state FROM memory_source_refs WHERE bot_id=? AND scope=? AND memory_id=? AND source_version=?",
  ).all(botId, mem.scope, numId, ver);

  const completeGroups = findCompleteVisibleGroups(db, {
    botId,
    scope: mem.scope,
    memoryId: numId,
    sourceVersion: ver,
  });

  if (completeGroups.length > 0) {
    const primaryGroup = completeGroups[0];
    let context = [];
    if (includeContext && primaryGroup.primaryLogId > 0) {
      const expectedKey = expectedChatKeyForScope(mem.scope);
      const win = Math.max(1, Math.min(10, Math.trunc(Number(contextWindow) || 3)));
      const before = db.prepare(
        "SELECT id, sender_id, sender_name, message_id, reply_to_id, text, created_at FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id < ? ORDER BY id DESC LIMIT ?",
      ).all(botId, expectedKey, primaryGroup.primaryLogId, win).reverse();
      const after = db.prepare(
        "SELECT id, sender_id, sender_name, message_id, reply_to_id, text, created_at FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id > ? ORDER BY id ASC LIMIT ?",
      ).all(botId, expectedKey, primaryGroup.primaryLogId, win);
      context = [...before, ...after];
    }
    return {
      ok: true,
      memoryId: numId,
      sourceVersion: ver,
      provenanceState: "complete_visible",
      primaryLogId: primaryGroup.primaryLogId,
      groups: completeGroups,
      ...(includeContext ? { context } : {}),
    };
  }

  if (allRefs.length === 0 && (!Number(mem.source_log_id) || Number(mem.source_log_id) <= 0)) {
    return {
      ok: true,
      memoryId: numId,
      sourceVersion: ver,
      provenanceState: "unknown",
      primaryLogId: 0,
      groups: [],
    };
  }

  const hasDetachedAged = allRefs.some(r => r.state === "detached_aged");
  const hasRevoked = allRefs.some(r => r.state === "revoked" || r.state === "forgotten");
  return {
    ok: true,
    memoryId: numId,
    sourceVersion: ver,
    provenanceState: hasRevoked ? "revoked_or_missing" : (hasDetachedAged ? "detached_long_term" : "revoked_or_missing"),
    primaryLogId: 0,
    groups: [],
  };
}

/**
 * Normal rolling retention or operator `clearChatLogs`:
 * Detaches live log pointers (`state='detached_aged'`, `live_log_id=NULL`) and strips
 * raw verbatim `quote` / `source_log_id` from affected memories without deleting the
 * already-verified long-term facts themselves.
 */
export function detachAgedLogRefs(db, { botId, logIds = [] } = {}) {
  const cleanIds = [...new Set((logIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!botId || cleanIds.length === 0) return { detachedRefs: 0, detachedMemories: 0 };

  const ph = cleanIds.map(() => "?").join(",");
  const affectedMems = db.prepare(`
    SELECT DISTINCT memory_id, scope, source_version FROM memory_source_refs
    WHERE bot_id=? AND live_log_id IN (${ph}) AND state='active'
  `).all(botId, ...cleanIds);

  const directAnchorMems = db.prepare(`
    SELECT id AS memory_id, scope, source_version FROM memories
    WHERE bot_id=? AND source_log_id IN (${ph})
  `).all(botId, ...cleanIds);

  const detachedRefs = Number(db.prepare(`
    UPDATE memory_source_refs SET state='detached_aged', live_log_id=NULL
    WHERE bot_id=? AND live_log_id IN (${ph}) AND state='active'
  `).run(botId, ...cleanIds).changes || 0);

  const memIds = new Set([
    ...affectedMems.map(r => r.memory_id),
    ...directAnchorMems.map(r => r.memory_id),
  ]);

  let detachedMemories = 0;
  for (const mid of memIds) {
    const cur = db.prepare("SELECT * FROM memories WHERE id=? AND bot_id=?").get(mid, botId);
    if (!cur) continue;
    const ver = Math.max(1, Number(cur.source_version) || 1);
    const remaining = findCompleteVisibleGroups(db, { botId, scope: cur.scope, memoryId: mid, sourceVersion: ver });
    if (remaining.length > 0) {
      if (Number(cur.source_log_id) !== remaining[0].primaryLogId) {
        db.prepare("UPDATE memories SET source_log_id=? WHERE id=? AND bot_id=?").run(remaining[0].primaryLogId, mid, botId);
      }
      continue;
    }
    const ch = Number(db.prepare(
      "UPDATE memories SET source_log_id=0, quote='' WHERE id=? AND bot_id=? AND (source_log_id>0 OR quote!='')",
    ).run(mid, botId).changes || 0);
    if (ch > 0) {
      detachedMemories += 1;
      const fresh = db.prepare("SELECT * FROM memories WHERE id=? AND bot_id=?").get(mid, botId);
      if (fresh) {
        try { indexFtsMemoryRow(db, fresh); } catch {}
      }
    }
  }
  return { detachedRefs, detachedMemories };
}

/**
 * Privacy retraction / message purge / log hiding (`memory_visible -> 0`):
 * Marks matching refs as `revoked` (detaching `live_log_id`), checks if each affected
 * memory's CURRENT `source_version` still has another complete visible independent group.
 * - If yes: promotes that alternate group's primary anchor.
 * - If no: invalidates & fences the memory so unsupported facts cannot persist or resurrect.
 * Note: revoking an older superseded `source_version` does NOT kill a newer independently-proven version!
 */
export function revokeLogRefs(db, {
  botId,
  logIds = [],
  reason = "revoked",
  fenceAt = Date.now(),
  clearQuoteAndLabel = true,
  onRetireRows = null,
} = {}) {
  const cleanIds = [...new Set((logIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!botId || cleanIds.length === 0) return { revokedRefs: 0, reanchored: 0, invalidatedMemories: 0 };

  const ph = cleanIds.map(() => "?").join(",");
  const affectedRows = db.prepare(`
    SELECT DISTINCT memory_id, scope, source_version FROM memory_source_refs
    WHERE bot_id=? AND live_log_id IN (${ph}) AND state='active'
  `).all(botId, ...cleanIds);

  const directMems = db.prepare(`
    SELECT id AS memory_id, scope, source_version FROM memories
    WHERE bot_id=? AND source_log_id IN (${ph}) AND obsolete=0
  `).all(botId, ...cleanIds);

  const revokedRefs = Number(db.prepare(`
    UPDATE memory_source_refs SET state='revoked', live_log_id=NULL
    WHERE bot_id=? AND live_log_id IN (${ph}) AND state='active'
  `).run(botId, ...cleanIds).changes || 0);

  const touchedCurrent = new Set();
  for (const r of [...affectedRows, ...directMems]) {
    touchedCurrent.add(r.memory_id);
  }

  let reanchored = 0;
  let invalidatedMemories = 0;
  const retiredRows = [];
  const cleanReason = String(reason || "revoked").slice(0, 24);
  const fence = Math.max(1, Math.round(Number(fenceAt) || Date.now()));

  for (const mid of touchedCurrent) {
    const cur = db.prepare("SELECT * FROM memories WHERE id=? AND bot_id=?").get(mid, botId);
    if (!cur || Number(cur.obsolete) !== 0) continue;
    const curVer = Math.max(1, Number(cur.source_version) || 1);
    // Check if the revoked log belonged to the CURRENT version (not just a retired older version!).
    const currentVersionWasTouched = affectedRows.some(r => r.memory_id === mid && Number(r.source_version) === curVer)
      || cleanIds.includes(Number(cur.source_log_id));
    if (!currentVersionWasTouched) continue;

    const alternate = findCompleteVisibleGroups(db, { botId, scope: cur.scope, memoryId: mid, sourceVersion: curVer });
    if (alternate.length > 0) {
      db.prepare("UPDATE memories SET source_log_id=? WHERE id=? AND bot_id=?")
        .run(alternate[0].primaryLogId, mid, botId);
      reanchored += 1;
      continue;
    }

    db.prepare(`
      UPDATE memories SET
        obsolete = 1,
        follow_up_done = 1,
        follow_up_closed_reason = CASE WHEN follow_up_at > 0 AND follow_up_closed_reason = '' THEN ? ELSE follow_up_closed_reason END,
        event_closed_at = CASE WHEN event_closed_at = 0 THEN ? ELSE event_closed_at END,
        event_close_reason = CASE WHEN event_close_reason = '' THEN ? ELSE event_close_reason END,
        revocation_fence = MAX(revocation_fence, ?),
        source_log_id = 0,
        quote = CASE WHEN ? THEN '' ELSE quote END,
        cue_label = CASE WHEN ? THEN '' ELSE cue_label END,
        embedding = NULL,
        embedding_model = '',
        embedding_dim = 0
      WHERE id = ? AND bot_id = ?
    `).run(cleanReason, fence, cleanReason, fence, clearQuoteAndLabel ? 1 : 0, clearQuoteAndLabel ? 1 : 0, mid, botId);
    retiredRows.push(cur);
    invalidatedMemories += 1;
  }

  if (retiredRows.length > 0 && typeof onRetireRows === "function") {
    try { onRetireRows(retiredRows); } catch {}
  }
  return { revokedRefs, reanchored, invalidatedMemories };
}

/**
 * Explicit forget / permanent deletion cleanup across ALL versions of target memories.
 */
export function purgeMemorySourceRefs(db, { botId, memoryIds = [] } = {}) {
  const cleanIds = [...new Set((memoryIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!botId || cleanIds.length === 0) return 0;
  const ph = cleanIds.map(() => "?").join(",");
  const deleted = Number(db.prepare(
    `DELETE FROM memory_source_refs WHERE bot_id=? AND memory_id IN (${ph})`,
  ).run(botId, ...cleanIds).changes || 0);
  db.prepare(
    `UPDATE memories SET source_log_id=0, cue_label='', quote='' WHERE bot_id=? AND id IN (${ph})`,
  ).run(botId, ...cleanIds);
  return deleted;
}

/**
 * Honest provenance coverage breakdown for active memories, kept strictly separate from
 * raw `quote` coverage (Codex Round 7 §6).
 */
export function getProvenanceCoverageStats(db, { botId } = {}) {
  if (!botId) {
    return { totalActive: 0, hasPrimaryAnchor: 0, completeVisibleEvidence: 0, detachedLongTermSource: 0, unknownSource: 0 };
  }
  const rows = db.prepare(
    "SELECT id, scope, source_log_id, source_version FROM accessible_facts WHERE bot_id=? AND obsolete=0 AND source!='diary'",
  ).all(botId);

  let hasPrimaryAnchor = 0;
  let completeVisibleEvidence = 0;
  let detachedLongTermSource = 0;
  let unknownSource = 0;

  for (const r of rows) {
    if (Number(r.source_log_id) > 0) hasPrimaryAnchor += 1;
    const ver = Math.max(1, Number(r.source_version) || 1);
    const complete = findCompleteVisibleGroups(db, { botId, scope: r.scope, memoryId: r.id, sourceVersion: ver });
    if (complete.length > 0) {
      completeVisibleEvidence += 1;
      continue;
    }
    const refs = db.prepare(
      "SELECT state FROM memory_source_refs WHERE bot_id=? AND scope=? AND memory_id=? AND source_version=?",
    ).all(botId, r.scope, r.id, ver);
    if (refs.some(x => x.state === "detached_aged")) {
      detachedLongTermSource += 1;
    } else if (refs.length === 0 && Number(r.source_log_id) <= 0) {
      unknownSource += 1;
    }
  }

  return {
    totalActive: rows.length,
    hasPrimaryAnchor,
    completeVisibleEvidence,
    detachedLongTermSource,
    unknownSource,
  };
}

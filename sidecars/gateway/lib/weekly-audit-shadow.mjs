// Batch B1: Strictly read-only shadow classifier for pre-reset weekly memory audit.
//
// Invariants (Codex Round 8 Batch B):
// - Zero DB mutations, zero cursor/progress/access_count/reminder updates, zero LLM calls,
//   zero extra owner notifications, and zero raw content/quote copying in shadow reports.
// - Zero natural-language regexes: uses only structural placeholder detection, exact
//   normalized statement equivalence, UTC+8 business calendar day checks, and v5 structured
//   lifecycle / provenance metadata.
// - Conservatively skips any partial overlap / shared-prefix conflict, distinct event dates,
//   distinct business calendar days without shared provenance, independent provenance groups
//   that survive revocation separately, active follow-ups, revocation fences, or T0/manual rows.

import { stripLeadingMemoryTs, shanghaiClock } from "../../../shared/memory-v2-helpers.mjs";
import { isFollowUpActive } from "../../../shared/memory-lifecycle.mjs";

const SHADOW_META_BASE_COLS = [
  "id",
  "bot_id",
  "scope",
  "said_at",
  "created_at",
  "valid_from",
  "valid_until",
  "follow_up_at",
  "follow_up_done",
];

const SHADOW_META_OPTIONAL_COLS = [
  "event_start_at",
  "event_end_at",
  "original_start_at",
  "event_status",
  "event_closed_at",
  "event_close_reason",
  "follow_up_closed_reason",
  "revocation_fence",
  "source_log_id",
  "source_version",
  "cue_label",
];

const dbTableColumnsCache = new WeakMap();

function getMemoriesColumns(db) {
  let cols = dbTableColumnsCache.get(db);
  if (cols) return cols;
  cols = new Set();
  try {
    const info = db.prepare("PRAGMA table_info(memories)").all();
    for (const c of info) {
      if (c?.name) cols.add(String(c.name));
    }
  } catch {}
  dbTableColumnsCache.set(db, cols);
  return cols;
}

function normLower(v) {
  return String(v || "").trim().toLowerCase();
}

function normTrim(v) {
  return String(v || "").trim();
}

function shanghaiDayKey(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return "";
  const dt = shanghaiClock(n);
  if (!Number.isFinite(dt.getTime())) return "";
  return dt.toISOString().slice(0, 10);
}

/**
 * Strictly read-only SELECT of v5 structured lifecycle & provenance metadata
 * for the exact batch IDs inside the same SQLite snapshot.
 */
export function readShadowMetaMap(db, ids = []) {
  const metaMap = new Map();
  if (!db || !Array.isArray(ids) || ids.length === 0) {
    return { metaMap, provenanceReadOk: true };
  }
  const cleanIds = [...new Set(ids.map(Number).filter(Number.isSafeInteger))];
  if (cleanIds.length === 0) {
    return { metaMap, provenanceReadOk: true };
  }

  const existingCols = getMemoriesColumns(db);
  const selectCols = [
    ...SHADOW_META_BASE_COLS.filter((c) => existingCols.size === 0 || existingCols.has(c)),
    ...SHADOW_META_OPTIONAL_COLS.filter((c) => existingCols.has(c)),
  ];
  if (selectCols.length === 0) {
    return { metaMap, provenanceReadOk: false };
  }

  const placeholders = cleanIds.map(() => "?").join(",");
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT ${selectCols.join(", ")} FROM accessible_facts WHERE id IN (${placeholders})`,
    ).all(...cleanIds);
  } catch {
    return { metaMap, provenanceReadOk: false };
  }

  let botId = "";
  for (const r of rows) {
    const id = Number(r.id);
    if (!botId && r.bot_id) botId = String(r.bot_id);
    metaMap.set(id, {
      id,
      bot_id: String(r.bot_id || ""),
      scope: String(r.scope || ""),
      said_at: Number(r.said_at) || 0,
      created_at: Number(r.created_at) || 0,
      valid_from: normTrim(r.valid_from),
      valid_until: normTrim(r.valid_until),
      follow_up_at: Number(r.follow_up_at) || 0,
      follow_up_done: Number(r.follow_up_done) || 0,
      follow_up_closed_reason: normTrim(r.follow_up_closed_reason),
      event_start_at: Number(r.event_start_at) || 0,
      event_end_at: Number(r.event_end_at) || 0,
      original_start_at: Number(r.original_start_at) || 0,
      event_status: normLower(r.event_status),
      event_closed_at: Number(r.event_closed_at) || 0,
      event_close_reason: normLower(r.event_close_reason),
      revocation_fence: Number(r.revocation_fence) || 0,
      source_log_id: Number(r.source_log_id) || 0,
      source_version: Math.max(1, Number(r.source_version) || 1),
      cue_label: normTrim(r.cue_label),
      activeRefGroups: new Set(),
      activeRefLogIds: new Set(),
    });
  }

  // Read active support groups from memory_source_refs for current source_version only.
  // If reading provenance fails on a DB that has memory_source_refs (or cannot confirm its absence),
  // fail closed so duplicates are never assumed provenance-equivalent on read error.
  let provenanceReadOk = true;
  if (botId && metaMap.size > 0) {
    let hasSourceRefsTable = false;
    try {
      hasSourceRefsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_source_refs'").get(),
      );
    } catch {
      provenanceReadOk = false;
    }
    if (provenanceReadOk && hasSourceRefsTable) {
      try {
        const refRows = db.prepare(
          `SELECT memory_id, source_version, group_no, role, source_token, live_log_id
           FROM memory_source_refs
           WHERE bot_id = ? AND state = 'active' AND memory_id IN (${placeholders})`,
        ).all(botId, ...cleanIds);

        const byMemGroup = new Map();
        for (const ref of refRows) {
          const mid = Number(ref.memory_id);
          const meta = metaMap.get(mid);
          if (!meta) continue;
          if (Math.max(1, Number(ref.source_version) || 1) !== meta.source_version) continue;
          const gno = Number(ref.group_no) || 0;
          const key = `${mid}:${gno}`;
          let list = byMemGroup.get(key);
          if (!list) {
            list = [];
            byMemGroup.set(key, list);
          }
          list.push(`${normLower(ref.role) || "primary"}\x1f${normTrim(ref.source_token)}`);
          const lid = Number(ref.live_log_id) || 0;
          if (lid > 0) meta.activeRefLogIds.add(lid);
        }
        for (const [key, tokens] of byMemGroup.entries()) {
          const mid = Number(key.split(":")[0]);
          const meta = metaMap.get(mid);
          if (!meta || tokens.length === 0) continue;
          meta.activeRefGroups.add([...tokens].sort().join("\x1e"));
        }
      } catch {
        provenanceReadOk = false;
      }
    }
  }

  return { metaMap, provenanceReadOk };
}

function buildRowMeta(row, dbMeta) {
  if (dbMeta) return dbMeta;
  const activeRefGroups = new Set();
  const activeRefLogIds = new Set();
  if (Array.isArray(row?.activeRefGroups)) {
    for (const g of row.activeRefGroups) {
      if (typeof g === "string" && g) activeRefGroups.add(g);
    }
  } else if (row?.activeRefGroups instanceof Set) {
    for (const g of row.activeRefGroups) activeRefGroups.add(g);
  }
  if (Array.isArray(row?.activeRefLogIds)) {
    for (const lid of row.activeRefLogIds) {
      if (Number(lid) > 0) activeRefLogIds.add(Number(lid));
    }
  } else if (row?.activeRefLogIds instanceof Set) {
    for (const lid of row.activeRefLogIds) activeRefLogIds.add(Number(lid));
  }
  return {
    id: Number(row?.id) || 0,
    bot_id: String(row?.bot_id || ""),
    scope: String(row?.scope || ""),
    said_at: Number(row?.said_at) || 0,
    created_at: Number(row?.created_at) || 0,
    valid_from: normTrim(row?.valid_from),
    valid_until: normTrim(row?.valid_until),
    follow_up_at: Number(row?.follow_up_at) || 0,
    follow_up_done: Number(row?.follow_up_done) || 0,
    follow_up_closed_reason: normTrim(row?.follow_up_closed_reason),
    event_start_at: Number(row?.event_start_at) || 0,
    event_end_at: Number(row?.event_end_at) || 0,
    original_start_at: Number(row?.original_start_at) || 0,
    event_status: normLower(row?.event_status),
    event_closed_at: Number(row?.event_closed_at) || 0,
    event_close_reason: normLower(row?.event_close_reason),
    revocation_fence: Number(row?.revocation_fence) || 0,
    source_log_id: Number(row?.source_log_id) || 0,
    source_version: Math.max(1, Number(row?.source_version) || 1),
    cue_label: normTrim(row?.cue_label),
    activeRefGroups,
    activeRefLogIds,
  };
}

function hasSharedProvenance(fromMeta, keepMeta) {
  if (fromMeta.source_log_id > 0 && fromMeta.source_log_id === keepMeta.source_log_id) return true;
  if (fromMeta.activeRefGroups.size > 0 && keepMeta.activeRefGroups.size > 0) {
    for (const g of fromMeta.activeRefGroups) {
      if (keepMeta.activeRefGroups.has(g)) return true;
    }
  }
  return false;
}

/**
 * Checks whether `from` can be provably losslessly superseded by `keep`
 * without dropping any statement, business event date, version, cue_label,
 * or independently surviving revocation provenance group.
 */
function checkLosslessDuplicatePair(batch, from, keep, fromMeta, keepMeta, { canReplaceFn, factsFn, evidenceTimeFn }) {
  if (!canReplaceFn(batch, from, keep)) {
    return { ok: false, reason: "cannot_replace_order_or_bucket" };
  }

  // 1. Exact statement equivalence (zero partial overlap, zero shared-prefix conflict).
  const fromFacts = factsFn(from.content);
  const keepFacts = factsFn(keep.content);
  if (fromFacts.length === 0 || keepFacts.length === 0) {
    return { ok: false, reason: "empty_statements" };
  }
  if (fromFacts.join("。") !== keepFacts.join("。")) {
    const hasSharedClause = fromFacts.some((clause) => keepFacts.includes(clause));
    return { ok: false, reason: hasSharedClause ? "partial_overlap_or_conflict" : "distinct_statements" };
  }

  // 2. Structured event & validity window equivalence.
  if (fromMeta.valid_from !== keepMeta.valid_from || fromMeta.valid_until !== keepMeta.valid_until) {
    return { ok: false, reason: "distinct_validity_window" };
  }
  if (
    fromMeta.event_status !== keepMeta.event_status
    || fromMeta.event_start_at !== keepMeta.event_start_at
    || fromMeta.event_end_at !== keepMeta.event_end_at
    || fromMeta.original_start_at !== keepMeta.original_start_at
    || fromMeta.event_closed_at !== keepMeta.event_closed_at
    || fromMeta.event_close_reason !== keepMeta.event_close_reason
  ) {
    return { ok: false, reason: "distinct_event_metadata" };
  }

  // 3. Version & cue_label equivalence (never drop cue_label or mix source versions).
  if (fromMeta.source_version !== keepMeta.source_version) {
    return { ok: false, reason: "distinct_source_version" };
  }
  if (fromMeta.cue_label && fromMeta.cue_label !== keepMeta.cue_label) {
    return { ok: false, reason: "distinct_cue_label" };
  }

  // 4. Revocation survival provenance equivalence:
  //    Every active support group of `from` must also be active on `keep`;
  //    distinct source_log_ids or asymmetric source anchors are never merged.
  for (const g of fromMeta.activeRefGroups) {
    if (!keepMeta.activeRefGroups.has(g)) {
      return { ok: false, reason: "independent_provenance_groups" };
    }
  }
  const fromAnchored = fromMeta.source_log_id > 0 || fromMeta.activeRefGroups.size > 0;
  const keepAnchored = keepMeta.source_log_id > 0 || keepMeta.activeRefGroups.size > 0;
  if (fromAnchored !== keepAnchored) {
    return { ok: false, reason: "asymmetric_source_anchor" };
  }
  if (fromMeta.source_log_id > 0) {
    const coveredByKeep = fromMeta.source_log_id === keepMeta.source_log_id
      || keepMeta.activeRefLogIds.has(fromMeta.source_log_id);
    if (!coveredByKeep) {
      return { ok: false, reason: "independent_source_log_id" };
    }
  }

  // 5. Same text on different Shanghai calendar days (distinct occurrence / 场次) must not merge
  //    unless both rows provably share the exact same live provenance anchor.
  const fromDay = shanghaiDayKey(evidenceTimeFn(from));
  const keepDay = shanghaiDayKey(evidenceTimeFn(keep));
  if (fromDay && keepDay && fromDay !== keepDay && !hasSharedProvenance(fromMeta, keepMeta)) {
    return { ok: false, reason: "distinct_business_date" };
  }

  return { ok: true, reason: "lossless_duplicate" };
}

/**
 * Pure read-only Batch B1 shadow classifier.
 * Accepts the locked pre-mutation batch snapshot and returns minimal ID/count diagnostics only.
 */
export function classifyWeeklyAuditShadowBatch(
  batch,
  {
    editable = null,
    db = null,
    nowMs = Date.now(),
    mayAuditFn,
    canReplaceFn,
    factsFn,
    evidenceTimeFn,
    tierDaysFn,
    junkRe,
  } = {},
) {
  const sourceRows = editable instanceof Map
    ? [...editable.values()]
    : (Array.isArray(batch?.items) ? [...batch.items] : []);
  const ordered = sourceRows
    .filter((r) => r && Number.isSafeInteger(Number(r.id)))
    .sort((a, b) => Number(a.id) - Number(b.id));

  const ids = ordered.map((r) => Number(r.id));
  const { metaMap: dbMetaMap, provenanceReadOk } = readShadowMetaMap(db, ids);
  const metaById = new Map();
  for (const row of ordered) {
    const id = Number(row.id);
    metaById.set(id, buildRowMeta(row, dbMetaMap.get(id)));
  }

  const placeholderIds = [];
  const placeholderSet = new Set();
  const duplicatePairs = [];
  const duplicateFromSet = new Set();
  const keptWinnerSet = new Set();
  const skippedItems = [];
  const skippedByReason = {};
  const recordSkip = (id, reason) => {
    skippedItems.push({ id, reason });
    skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
  };

  // Pass 1: Eligibility & explicit placeholder detection.
  const clusterBuckets = new Map();
  const unclusteredEligible = [];
  for (const row of ordered) {
    const id = Number(row.id);
    const meta = metaById.get(id);
    if (!mayAuditFn(row)) {
      recordSkip(id, "ineligible_may_audit");
      continue;
    }
    if (meta.revocation_fence > 0) {
      recordSkip(id, "revocation_fenced");
      continue;
    }
    const lifecycleRow = {
      ...row,
      obsolete: Number(row.obsolete) || 0,
      revocation_fence: meta.revocation_fence,
      event_status: meta.event_status,
      event_start_at: meta.event_start_at,
      original_start_at: meta.original_start_at,
      follow_up_at: meta.follow_up_at || Number(row.follow_up_at) || 0,
      follow_up_done: meta.follow_up_done || Number(row.follow_up_done) || 0,
      follow_up_closed_reason: meta.follow_up_closed_reason,
    };
    if (isFollowUpActive(lifecycleRow, nowMs) || (meta.follow_up_at > 0 && !meta.follow_up_done)) {
      recordSkip(id, "active_followup");
      continue;
    }

    const cleanText = stripLeadingMemoryTs(row.content);
    if (junkRe.test(cleanText)) {
      if (meta.event_start_at > 0 || meta.event_status || meta.follow_up_at > 0) {
        recordSkip(id, "placeholder_has_structured_metadata");
      } else {
        placeholderIds.push(id);
        placeholderSet.add(id);
      }
      continue;
    }

    const clusterId = batch?.clusterById?.get?.(id);
    if (clusterId === undefined) {
      unclusteredEligible.push(row);
      recordSkip(id, "unclustered_requires_review");
      continue;
    }
    let list = clusterBuckets.get(clusterId);
    if (!list) {
      list = [];
      clusterBuckets.set(clusterId, list);
    }
    list.push(row);
  }

  // Pass 2: Within each cluster, sort candidates from strongest canonical keeper to weakest
  // so no cycle can ever form and a chosen keeper is never itself superseded.
  for (const [clusterId, members] of clusterBuckets.entries()) {
    if (members.length < 2) {
      for (const m of members) recordSkip(Number(m.id), "singleton_cluster");
      continue;
    }
    const ranked = [...members].sort((a, b) => (
      evidenceTimeFn(b) - evidenceTimeFn(a)
      || tierDaysFn(b.tier) - tierDaysFn(a.tier)
      || (Number(b.importance) || 0) - (Number(a.importance) || 0)
      || Number(b.id) - Number(a.id)
    ));

    const keepers = [];
    for (const candidate of ranked) {
      const cid = Number(candidate.id);
      const cMeta = metaById.get(cid);
      let matchedKeeper = null;
      let firstRejectReason = "";

      for (const keep of keepers) {
        if (!provenanceReadOk) {
          firstRejectReason = "provenance_read_failed";
          break;
        }
        const kid = Number(keep.id);
        const kMeta = metaById.get(kid);
        const check = checkLosslessDuplicatePair(batch, candidate, keep, cMeta, kMeta, {
          canReplaceFn,
          factsFn,
          evidenceTimeFn,
        });
        if (check.ok) {
          matchedKeeper = keep;
          break;
        }
        if (!firstRejectReason) firstRejectReason = check.reason;
      }

      if (matchedKeeper) {
        const kid = Number(matchedKeeper.id);
        duplicatePairs.push({ fromId: cid, keepId: kid, clusterId });
        duplicateFromSet.add(cid);
        keptWinnerSet.add(kid);
      } else {
        keepers.push(candidate);
        if (firstRejectReason) {
          recordSkip(cid, firstRejectReason);
        }
      }
    }

    // Any surviving keeper that did NOT absorb a duplicate still represents an unresolved cluster peer.
    for (const keep of keepers) {
      const kid = Number(keep.id);
      if (!keptWinnerSet.has(kid)) {
        // Avoid double-recording if already skipped with a specific pair rejection reason.
        if (!skippedItems.some((s) => s.id === kid)) {
          recordSkip(kid, "unresolved_cluster_peer");
        }
      }
    }
  }

  placeholderIds.sort((a, b) => a - b);
  duplicatePairs.sort((a, b) => a.fromId - b.fromId);
  skippedItems.sort((a, b) => a.id - b.id);

  const candidateCount = placeholderIds.length + duplicatePairs.length;
  // A batch is locally fully covered ONLY when every single row in the batch is either:
  // (a) a provably lossless placeholder/duplicate, OR
  // (b) a canonical keeper that actually absorbed at least one lossless duplicate,
  // with ZERO skipped/unresolved/unclustered items remaining.
  const unresolvedCount = ordered.filter((r) => {
    const id = Number(r.id);
    return !placeholderSet.has(id) && !duplicateFromSet.has(id) && !keptWinnerSet.has(id);
  }).length;
  const batchFullyCoveredLocally = ordered.length > 0 && candidateCount > 0 && unresolvedCount === 0 && skippedItems.length === 0;

  return {
    batchSize: ordered.length,
    candidateCount,
    placeholderIds,
    duplicatePairs,
    skippedCount: skippedItems.length,
    skippedByReason,
    skippedItems,
    unresolvedCount,
    batchFullyCoveredLocally,
  };
}

/**
 * Compares Batch B1 shadow classification against what `applyAuditBatch` ACTUALLY committed
 * (never comparing against raw unvalidated LLM proposals).
 */
export function compareShadowWithApplied(shadow, applied = {}) {
  const shadowIds = new Set([
    ...(shadow?.placeholderIds || []),
    ...((shadow?.duplicatePairs || []).map((p) => p.fromId)),
  ]);
  const appliedRemovedIds = [...new Set((applied?.removedIds || []).map(Number).filter(Number.isSafeInteger))].sort((a, b) => a - b);
  const appliedUpdatedIds = [...new Set((applied?.updatedIds || []).map(Number).filter(Number.isSafeInteger))].sort((a, b) => a - b);
  const appliedRemovedSet = new Set(appliedRemovedIds);

  const agreedRemovedIds = [...shadowIds].filter((id) => appliedRemovedSet.has(id)).sort((a, b) => a - b);
  const shadowOnlyIds = [...shadowIds].filter((id) => !appliedRemovedSet.has(id)).sort((a, b) => a - b);
  const appliedOnlyIds = appliedRemovedIds.filter((id) => !shadowIds.has(id));

  const suggestionsCount = Math.max(0, Number(applied?.suggestionsCount) || 0);
  // A cloud review call could only be considered avoidable when the batch was locally covered,
  // zero updates were applied, zero shadow/applied divergences existed, and cloud produced zero suggestions.
  const batchAvoidableCloudCall = Boolean(
    shadow?.batchFullyCoveredLocally
    && appliedUpdatedIds.length === 0
    && appliedOnlyIds.length === 0
    && shadowOnlyIds.length === 0
    && suggestionsCount === 0,
  );

  return {
    batchSize: Number(shadow?.batchSize) || 0,
    shadowCandidates: shadowIds.size,
    appliedRemoved: appliedRemovedIds.length,
    appliedUpdated: appliedUpdatedIds.length,
    suggestionsCount,
    agreedRemovedIds,
    shadowOnlyIds,
    appliedOnlyIds,
    batchFullyCoveredLocally: Boolean(shadow?.batchFullyCoveredLocally),
    batchAvoidableCloudCall,
  };
}

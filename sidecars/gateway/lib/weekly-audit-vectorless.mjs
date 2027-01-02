// Step 2: Vector-free weekly memory audit candidate generator, bounded endpoint-scoped
// deduplicated batch packer, and 4-level packed-batch shadow comparator.
//
// Invariants (Codex Round 13 S2-1~S2-4 + Round 15 S2-A~S2-E + Round 16 R16-1/R16-2):
// - S2-1 / S2-A: Preserves FULL 7-field identity & status bucketing over full-projection DB snapshots
//         [bot_id, scope, memory_scope, about_qq, about_qq ? "" : subject, speaker_qq, status]
//         and full mayAudit() protection.
// - S2-2: Structural whole-clause matching ONLY (exact_duplicate, clause_subset, shared_clause —
//         NEVER raw substring containment, NEVER transitive false chaining A~B & B~C => A~C).
// - S2-3 / S2-B: Cross-day/cross-week stable bucketDigest covering all audit + v5 lifecycle/provenance
//         fields + policyVersion + algoVersion + computed lifecycle state + `nextRecheckAt`.
// - S2-C / R16-1: Endpoint-contained per-batch relations (`batch.relations` & `batch.allowedPairs`
//         ONLY contain pairs where BOTH endpoints exist in THIS batch).
//         - Normal groups (<= maxItemsPerBatch): deduplicated, each ID at most once, all relations intact.
//         - Oversized exact_duplicate / star groups (> maxItemsPerBatch): deterministic canonical anchor
//           keeper is included in every chunk `[anchor, ...59 others]` with O(N) direct star relations
//           so ZERO executable relations are lost and 1,000+ duplicate clusters stay bounded!
//         - Oversized general overlapping groups (> maxItemsPerBatch): greedy connected chunking with
//           endpoint-scoped relations ONLY; any cross-chunk uncovered relation marks the bucket in
//           `incompleteBuckets` (`pendingBuckets`) so it is NEVER falsely marked completed!
// - S2-4 / S2-D: Strictly read-only 4-level full-pool comparator computed over ACTUALLY PACKED
//         batches (plus honest pre-measured vectorCpuMs and bounded shadow relation caps).
// - S2-E: Separates `observedBucketDigests`, `cleanBucketDigests`, `completedBucketDigests`,
//         `includedCandidateBuckets`, `pendingBuckets`, and `budgetTruncated`.

import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  checkAbstractText,
  hasSensitiveSecret,
  looksLikeRuleMemory,
  parseLeadingMemoryTs,
  shanghaiClock,
  stripLeadingMemoryTs,
} from "../../../shared/memory-v2-helpers.mjs";
import { extractSearchTokens } from "../../../shared/memory-search-fts.mjs";
import {
  FOLLOW_UP_EXPIRY_MS,
  computeEventLifecycle,
  isFollowUpActive,
} from "../../../shared/memory-lifecycle.mjs";
import { tierDays } from "../../../shared/memory.mjs";

export const VECTORLESS_ALGO_VERSION = "v5-vectorless-4";
export const WEEKLY_AUDIT_POLICY_VERSION = "v5-weekly-policy-2";
export const JUNK_PLACEHOLDER_RE = /^(?:[.…]{2,}|placeholder|待补充)$/i;

export function hasEventIdentity(row) {
  return Boolean(
    Number(row?.event_start_at) > 0
    || Number(row?.event_end_at) > 0
    || Number(row?.original_start_at) > 0
    || String(row?.event_status || "").trim()
    || Number(row?.event_closed_at) > 0
    || String(row?.event_close_reason || "").trim(),
  );
}

/**
 * R17-1: Strict event identity key isolating plain facts vs events, different event dates,
 * and different event statuses/closures so distinct dated events are NEVER merged/superseded.
 */
export function eventIdentityKey(row) {
  if (!hasEventIdentity(row)) return "plain";
  return JSON.stringify([
    Number(row?.event_start_at) || 0,
    Number(row?.event_end_at) || 0,
    Number(row?.original_start_at) || 0,
    String(row?.event_status || "").trim().toLowerCase(),
    Number(row?.event_closed_at) || 0,
    String(row?.event_close_reason || "").trim().toLowerCase(),
  ]);
}

export function areEventsAuditCompatible(a, b) {
  return eventIdentityKey(a) === eventIdentityKey(b);
}

export function isSafeJunkPlaceholder(row) {
  if (!row) return false;
  if (!JUNK_PLACEHOLDER_RE.test(stripLeadingMemoryTs(row.content))) return false;
  return !(
    Number(row.event_start_at) > 0
    || Number(row.event_end_at) > 0
    || Number(row.original_start_at) > 0
    || String(row.event_status || "").trim()
    || Number(row.follow_up_at) > 0
  );
}

export const BUCKET_DIGEST_FIELDS = Object.freeze([
  "bot_id",
  "scope",
  "subject",
  "content",
  "about_qq",
  "source",
  "tier",
  "status",
  "quote",
  "valid_from",
  "valid_until",
  "said_at",
  "history_json",
  "tags",
  "obsolete",
  "compressed_into",
  "about_name",
  "memory_scope",
  "speaker_qq",
  "superseded_by",
  "importance",
  "created_at",
  "follow_up_at",
  "follow_up_done",
  "follow_up_question",
  // v5 lifecycle & provenance fields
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
]);

function parseDayBoundaryShanghaiMs(dayStr, endOfDay = false) {
  const m = String(dayStr || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 0;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+08:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function evidenceTimeVectorless(row) {
  return Number(row?.said_at || parseLeadingMemoryTs(row?.content) || row?.created_at || 0);
}

/**
 * Deterministic keeper preference ordering: stronger tierDays -> higher importance ->
 * newer evidenceTime -> higher id. Matches `weekly-audit.mjs` `canReplace()` dominance.
 */
function compareKeeperPriorityDesc(a, b) {
  const td = tierDays(b.tier) - tierDays(a.tier);
  if (td !== 0) return td;
  const imp = (Number(b.importance) || 0) - (Number(a.importance) || 0);
  if (imp !== 0) return imp;
  const ts = evidenceTimeVectorless(b) - evidenceTimeVectorless(a);
  if (ts !== 0) return ts;
  return Number(b.id) - Number(a.id);
}

export function mayAuditVectorless(row, nowMs = Date.now()) {
  if (
    !row ||
    row.obsolete ||
    row.superseded_by ||
    row.compressed_into ||
    !row.scope ||
    String(row.scope).endsWith(":work") ||
    ![1, 2, 3, 4, 5].includes(Number(row.tier)) ||
    row.valid_from ||
    row.valid_until ||
    (row.follow_up_at && !row.follow_up_done) ||
    Number(row.revocation_fence) > 0
  ) {
    return false;
  }
  if (isFollowUpActive(row, nowMs)) return false;
  if (["panel", "command", "manual", "owner", "diary", "import"].includes(String(row.source || "").trim().toLowerCase())) {
    return false;
  }
  const text = `${String(row.subject || "")} ${stripLeadingMemoryTs(row.content)}`;
  return !hasSensitiveSecret(text) && !looksLikeRuleMemory(text);
}

/**
 * S2-1: Full 7-field isolation bucket key (bot_id + scope + memory_scope + about_qq/subject + speaker_qq + status).
 */
export function vectorlessBucketKey(row) {
  const aboutQQ = String(row?.about_qq || "").trim();
  return JSON.stringify([
    String(row?.bot_id || "").trim(),
    String(row?.scope || "").trim(),
    String(row?.memory_scope || "").trim(),
    aboutQQ,
    aboutQQ ? "" : String(row?.subject || "").trim(),
    String(row?.speaker_qq || "").trim(),
    String(row?.status || "fact").trim() || "fact",
  ]);
}

/**
 * S2-2: Exact whole-clause segmentation (identical to weekly-audit.mjs `facts()`).
 */
export function extractWholeClauses(content) {
  return [...new Set(stripLeadingMemoryTs(String(content || "")).split("。").map(s => s.trim()).filter(Boolean))];
}

/**
 * S2-B: Computes a row's current time-dependent lifecycle eligibility projection and earliest
 * future state transition timestamp `nextRecheckAt` (0 if no scheduled transition exists).
 */
export function computeRowAuditLifecycleState(row, nowMs = Date.now()) {
  const followUpActive = isFollowUpActive(row, nowMs);
  const followUpAt = Number(row?.follow_up_at) || 0;
  const evLc = computeEventLifecycle(row, nowMs);
  const mayAuditNow = mayAuditVectorless(row, nowMs);

  let nextRecheckAt = 0;
  const consider = (ts) => {
    if (Number.isFinite(ts) && ts > nowMs) {
      nextRecheckAt = nextRecheckAt === 0 ? ts : Math.min(nextRecheckAt, ts);
    }
  };
  if (followUpActive && followUpAt > 0) {
    consider(followUpAt + FOLLOW_UP_EXPIRY_MS + 1);
  }
  if (evLc.hasEvent && evLc.closeBoundaryMs > nowMs && evLc.lifecycle !== "expired") {
    consider(evLc.closeBoundaryMs + 1);
  }
  if (row?.valid_from) {
    const vf = parseDayBoundaryShanghaiMs(row.valid_from, false);
    consider(vf);
  }
  if (row?.valid_until) {
    const vu = parseDayBoundaryShanghaiMs(row.valid_until, true);
    if (vu > 0) consider(vu + 1);
  }

  return {
    mayAuditNow,
    followUpActive,
    eventLifecycle: evLc.lifecycle,
    eventActive: Boolean(evLc.active),
    nextRecheckAt,
  };
}

/**
 * S2-B: Computes both the cross-day/cross-week stable bucket digest AND `nextRecheckAt`.
 */
export function computeBucketState(bucketKey, rows, {
  policyVersion = WEEKLY_AUDIT_POLICY_VERSION,
  algoVersion = VECTORLESS_ALGO_VERSION,
  nowMs = Date.now(),
} = {}) {
  const ordered = [...(rows || [])].sort((a, b) => Number(a.id) - Number(b.id));
  let nextRecheckAt = 0;
  const rowEntries = ordered.map(r => {
    const lc = computeRowAuditLifecycleState(r, nowMs);
    if (lc.nextRecheckAt > 0) {
      nextRecheckAt = nextRecheckAt === 0 ? lc.nextRecheckAt : Math.min(nextRecheckAt, lc.nextRecheckAt);
    }
    return [
      Number(r.id),
      ...BUCKET_DIGEST_FIELDS.map(f => r[f] ?? null),
      lc.mayAuditNow ? 1 : 0,
      lc.followUpActive ? 1 : 0,
      lc.eventLifecycle,
      lc.eventActive ? 1 : 0,
    ];
  });
  const payload = [
    algoVersion,
    String(policyVersion || ""),
    bucketKey,
    rowEntries,
  ];
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return { digest, nextRecheckAt };
}

export function computeBucketDigest(bucketKey, rows, opts = {}) {
  return computeBucketState(bucketKey, rows, opts).digest;
}

function normalizeSavedBucketEntry(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    return { digest: raw, nextRecheckAt: 0, partial: false, coveredRelKeys: [], coveredRelRanges: null, coveredRelPacked: "" };
  }
  if (typeof raw === "object" && typeof raw.digest === "string" && raw.digest) {
    const coveredRelKeys = Array.isArray(raw.coveredRelKeys)
      ? raw.coveredRelKeys.filter((k) => typeof k === "string" && k)
      : [];
    const coveredRelRanges = raw.coveredRelRanges && typeof raw.coveredRelRanges === "object" && !Array.isArray(raw.coveredRelRanges)
      ? raw.coveredRelRanges
      : null;
    const coveredRelPacked = typeof raw.coveredRelPacked === "string" ? raw.coveredRelPacked : "";
    return {
      digest: raw.digest,
      nextRecheckAt: Number(raw.nextRecheckAt) || 0,
      partial: Boolean(raw.partial),
      coveredRelKeys,
      coveredRelRanges,
      coveredRelPacked,
    };
  }
  return null;
}

function pairOrdinal(ia, ib) {
  const lo = ia < ib ? ia : ib;
  const hi = ia < ib ? ib : ia;
  return (hi * (hi - 1)) / 2 + lo;
}

function mergeSortedIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const valid = [];
  for (const iv of intervals) {
    if (!Array.isArray(iv) || iv.length < 2) continue;
    const lo = Number(iv[0]);
    const hi = Number(iv[1]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) continue;
    valid.push([lo, hi]);
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    const last = out[out.length - 1];
    if (cur[0] <= last[1] + 1) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      out.push(cur);
    }
  }
  return out;
}

function hasInSortedIntervals(intervals, val) {
  if (!Array.isArray(intervals) || intervals.length === 0) return false;
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const iv = intervals[mid];
    if (val < iv[0]) hi = mid - 1;
    else if (val > iv[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function buildBucketIdIndexMap(rows) {
  const ordered = [...(rows || [])].sort((a, b) => Number(a.id) - Number(b.id));
  const idToIdx = new Map();
  for (let i = 0; i < ordered.length; i++) {
    idToIdx.set(Number(ordered[i].id), i);
  }
  return idToIdx;
}

function decodeCoveredRangesMap(entry, idToIdx) {
  const byKind = new Map();
  const pushIv = (kind, lo, hi) => {
    let arr = byKind.get(kind);
    if (!arr) { arr = []; byKind.set(kind, arr); }
    arr.push([lo, hi]);
  };
  let rawRanges = entry?.coveredRelRanges && typeof entry.coveredRelRanges === "object" ? entry.coveredRelRanges : null;
  if (!rawRanges && typeof entry?.coveredRelPacked === "string" && entry.coveredRelPacked) {
    try {
      const json = inflateRawSync(Buffer.from(entry.coveredRelPacked, "base64")).toString("utf8");
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rawRanges = parsed;
    } catch {}
  }
  if (rawRanges) {
    for (const [kind, ivs] of Object.entries(rawRanges)) {
      if (!Array.isArray(ivs)) continue;
      for (const iv of ivs) {
        if (Array.isArray(iv) && iv.length >= 2) pushIv(kind, Number(iv[0]), Number(iv[1]));
      }
    }
  }
  if (Array.isArray(entry?.coveredRelKeys) && entry.coveredRelKeys.length > 0 && idToIdx) {
    for (const k of entry.coveredRelKeys) {
      if (typeof k !== "string") continue;
      const parts = k.split(":");
      if (parts.length < 3) continue;
      const ia = idToIdx.get(Number(parts[0]));
      const ib = idToIdx.get(Number(parts[1]));
      const kind = parts.slice(2).join(":");
      if (ia === undefined || ib === undefined || ia === ib || !kind) continue;
      const ord = pairOrdinal(ia, ib);
      pushIv(kind, ord, ord);
    }
  }
  for (const [kind, ivs] of byKind.entries()) {
    byKind.set(kind, mergeSortedIntervals(ivs));
  }
  return byKind;
}

/**
 * R20-1: Lossless canonical interval + deflate codec for multi-round continuation progress.
 * Bound to the bucket's sorted row-ID table (locked by `liveState.digest`), eliminating any
 * FIFO eviction cap so even 26,335+ edge cliques advance strictly monotonically with 0 repeats!
 */
export function encodeCoveredRelations(bucketRows, prevEntry = null, newCoveredRelKeys = []) {
  const idToIdx = buildBucketIdIndexMap(bucketRows);
  const byKind = decodeCoveredRangesMap(prevEntry, idToIdx);
  for (const k of newCoveredRelKeys || []) {
    if (typeof k !== "string") continue;
    const parts = k.split(":");
    if (parts.length < 3) continue;
    const ia = idToIdx.get(Number(parts[0]));
    const ib = idToIdx.get(Number(parts[1]));
    const kind = parts.slice(2).join(":");
    if (ia === undefined || ib === undefined || ia === ib || !kind) continue;
    const ord = pairOrdinal(ia, ib);
    let arr = byKind.get(kind);
    if (!arr) { arr = []; byKind.set(kind, arr); }
    arr.push([ord, ord]);
  }
  const plain = {};
  let totalIntervals = 0;
  let totalCount = 0;
  for (const [kind, ivs] of byKind.entries()) {
    const merged = mergeSortedIntervals(ivs);
    if (!merged.length) continue;
    plain[kind] = merged;
    totalIntervals += merged.length;
    for (const [lo, hi] of merged) totalCount += hi - lo + 1;
  }
  if (totalCount === 0) return null;
  if (totalIntervals <= 512) {
    return { coveredRelRanges: plain, coveredCount: totalCount };
  }
  const packed = deflateRawSync(Buffer.from(JSON.stringify(plain), "utf8")).toString("base64");
  return { coveredRelPacked: packed, coveredCount: totalCount };
}

function createCoveredRelationMatcher(bucketRows, prevEntry) {
  if (!prevEntry || !prevEntry.partial) return null;
  const hasAny = (prevEntry.coveredRelKeys && prevEntry.coveredRelKeys.length > 0)
    || Boolean(prevEntry.coveredRelRanges)
    || Boolean(prevEntry.coveredRelPacked);
  if (!hasAny) return null;
  const idToIdx = buildBucketIdIndexMap(bucketRows);
  const byKind = decodeCoveredRangesMap(prevEntry, idToIdx);
  const fallbackKeys = prevEntry.coveredRelKeys && prevEntry.coveredRelKeys.length > 0
    ? new Set(prevEntry.coveredRelKeys)
    : null;
  if (byKind.size === 0 && (!fallbackKeys || fallbackKeys.size === 0)) return null;
  return {
    has(rel) {
      if (!rel) return false;
      const kind = String(rel.kind || "");
      const ivs = byKind.get(kind);
      if (ivs) {
        const ia = idToIdx.get(Number(rel.a));
        const ib = idToIdx.get(Number(rel.b));
        if (ia !== undefined && ib !== undefined && ia !== ib) {
          if (hasInSortedIntervals(ivs, pairOrdinal(ia, ib))) return true;
        }
      }
      return fallbackKeys ? fallbackKeys.has(relationKey(rel)) : false;
    },
  };
}

function isRelCovered(prevCovered, rel) {
  if (!prevCovered) return false;
  if (prevCovered instanceof Set) return prevCovered.has(relationKey(rel));
  return Boolean(prevCovered.has(rel));
}

function shouldSkipBucket(prevEntry, curState, nowMs) {
  if (!prevEntry || !curState) return false;
  if (prevEntry.partial) return false;
  if (prevEntry.digest !== curState.digest) return false;
  if (prevEntry.nextRecheckAt > 0 && nowMs >= prevEntry.nextRecheckAt) return false;
  return true;
}

function relationKey(rel) {
  return `${pairKey(rel.a, rel.b)}:${String(rel.kind || "")}`;
}

function pairKey(idA, idB) {
  const a = Number(idA);
  const b = Number(idB);
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function tokenSetWithoutSubject(row) {
  const subjectTokens = new Set([
    ...extractSearchTokens(row.subject || ""),
    ...extractSearchTokens(row.about_name || ""),
  ]);
  const contentTokens = extractSearchTokens(stripLeadingMemoryTs(row.content || ""));
  const out = new Set();
  for (const t of contentTokens) {
    if (!subjectTokens.has(t)) out.add(t);
  }
  return out;
}

function canDominateOrder(from, keep) {
  return Number(from.id) !== Number(keep.id)
    && tierDays(keep.tier) >= tierDays(from.tier)
    && (Number(keep.importance) || 0) >= (Number(from.importance) || 0)
    && evidenceTimeVectorless(keep) >= evidenceTimeVectorless(from);
}

/**
 * R17-2: Computes Pareto-optimal stratified keeper anchors for an exact-duplicate set.
 * Each (tierDays, importance) stratum selects its newest item; any stratum keeper strictly
 * dominated by another stratum keeper on all 3 axes becomes a victim of that dominator.
 * Guarantees every replaceable item has at least one valid maximal keeper anchor even when
 * the highest-importance item is the oldest!
 */
function buildParetoExactDuplicateStars(items, { maxExactDupItems = 240, budget = 2000, prevCoveredSet = null } = {}) {
  const byStratum = new Map();
  for (const r of items) {
    const sk = `${tierDays(r.tier)}:${Number(r.importance) || 0}`;
    const prev = byStratum.get(sk);
    if (!prev || compareKeeperPriorityDesc(r, prev) < 0) {
      byStratum.set(sk, r);
    }
  }
  const stratumKeepers = [...byStratum.values()].sort(compareKeeperPriorityDesc);
  const paretoAnchors = [];
  for (const cand of stratumKeepers) {
    const dominated = paretoAnchors.some((other) => canDominateOrder(cand, other));
    if (!dominated) paretoAnchors.push(cand);
  }
  const anchorIdSet = new Set(paretoAnchors.map((a) => Number(a.id)));
  const victimsByAnchorId = new Map(paretoAnchors.map((a) => [Number(a.id), []]));
  const orderedOthers = items.filter((r) => !anchorIdSet.has(Number(r.id))).sort(compareKeeperPriorityDesc);
  for (const v of orderedOthers) {
    // Pick highest-priority Pareto anchor that validly dominates this victim
    const keeper = paretoAnchors.find((a) => canDominateOrder(v, a));
    if (keeper) victimsByAnchorId.get(Number(keeper.id)).push(v);
  }

  const activeStars = [];
  for (const anchor of paretoAnchors) {
    const victims = victimsByAnchorId.get(Number(anchor.id)) || [];
    if (victims.length > 0) activeStars.push({ anchor, victims });
  }
  const keptItemMap = new Map();
  const relations = [];
  let truncated = false;
  let remainingItems = Number.isFinite(maxExactDupItems) ? Math.max(0, maxExactDupItems) : Infinity;
  let remainingEdges = Number.isFinite(budget) ? Math.max(0, budget) : Infinity;

  for (const star of activeStars) {
    const aId = Number(star.anchor.id);
    // R19-1 / R20-1: Exclude already-covered star edges BEFORE applying maxExactDupItems/budget so
    // oversized exact-duplicate clusters advance monotonically across rounds without repeating prefixes!
    const uncoveredVictims = prevCoveredSet
      ? star.victims.filter((v) => {
          const vId = Number(v.id);
          return !isRelCovered(prevCoveredSet, { a: Math.min(aId, vId), b: Math.max(aId, vId), kind: "exact_duplicate" });
        })
      : star.victims;
    if (uncoveredVictims.length === 0) continue;
    const anchorCost = keptItemMap.has(aId) ? 0 : 1;
    if (remainingItems < anchorCost + 1 || remainingEdges < 1) {
      truncated = true;
      break;
    }
    const maxV = Math.min(uncoveredVictims.length, remainingItems - anchorCost, remainingEdges);
    if (maxV < uncoveredVictims.length) truncated = true;
    const chosen = uncoveredVictims.slice(0, maxV);
    if (!chosen.length) continue;
    if (!keptItemMap.has(aId)) {
      keptItemMap.set(aId, star.anchor);
      remainingItems -= 1;
    }
    for (const v of chosen) {
      const vId = Number(v.id);
      keptItemMap.set(vId, v);
      relations.push({ a: Math.min(aId, vId), b: Math.max(aId, vId), kind: "exact_duplicate" });
      remainingItems -= 1;
      remainingEdges -= 1;
    }
  }
  const keptItems = [...keptItemMap.values()].sort((a, b) => Number(a.id) - Number(b.id));
  const usedAnchorIds = activeStars
    .filter((s) => keptItemMap.has(Number(s.anchor.id)))
    .map((s) => Number(s.anchor.id));
  return {
    items: keptItems,
    relations,
    anchorIds: usedAnchorIds,
    activeStars,
    paretoAnchors,
    truncated,
  };
}

/**
 * R16-1 / R16-T14 / R17-2: Builds bounded exact pairwise relations for a cluster.
 * - For `exact_duplicate` clusters with size > starThreshold (default 60): builds O(N)
 *   Pareto-stratified anchor-star relations so even when the highest-importance item is oldest,
 *   ALL replaceable items keep valid keeper relations without O(N^2) blowup!
 * - For `clause_subset` / `shared_clause`: skips duplicate canonical pairs (already emitted in
 *   exact_duplicate) and enforces `maxRelationsPerCluster` & global remaining relation budget!
 */
function buildClusterRelationsBounded(
  items,
  matchKind,
  clauseSetsById,
  canonById,
  {
    starThreshold = 60,
    maxExactDupItems = 240,
    maxRelationsPerCluster = 2000,
    remainingGlobalBudget = 8000,
    prevCoveredSet = null,
  } = {},
) {
  const budget = Math.max(0, Math.min(maxRelationsPerCluster, remainingGlobalBudget));
  if (matchKind === "lexical_near") {
    if (items.length < 2) return { items: [], relations: [], anchorIds: [], truncated: false };
    const idA = Number(items[0].id);
    const idB = Number(items[1].id);
    const rel = { a: Math.min(idA, idB), b: Math.max(idA, idB), kind: "lexical_near" };
    if (isRelCovered(prevCoveredSet, rel)) {
      return { items: [], relations: [], anchorIds: [], truncated: false };
    }
    if (budget < 1) return { items, relations: [], anchorIds: [], truncated: true };
    return {
      items,
      relations: [rel],
      anchorIds: [],
      truncated: false,
    };
  }

  // Exact duplicate cluster: when large (> starThreshold), use O(N) Pareto-stratified anchor stars!
  if (matchKind === "exact_duplicate" && items.length > starThreshold) {
    const built = buildParetoExactDuplicateStars(items, { maxExactDupItems, budget, prevCoveredSet });
    return {
      items: built.items,
      relations: built.relations,
      anchorIds: built.anchorIds,
      truncated: built.truncated,
    };
  }

  // General bounded pairwise relations (prefer highest-priority keepers first if budget hits;
  // R19-1: skip prevCoveredSet relations BEFORE enforcing budget so multi-round continuation converges!)
  const prioritized = items.length > starThreshold ? [...items].sort(compareKeeperPriorityDesc) : items;
  const relations = [];
  let truncated = false;
  outer: for (let i = 0; i < prioritized.length; i++) {
    const idA = Number(prioritized[i].id);
    for (let j = i + 1; j < prioritized.length; j++) {
      const idB = Number(prioritized[j].id);
      const lo = Math.min(idA, idB);
      const hi = Math.max(idA, idB);
      const cA = canonById.get(idA) || "";
      const cB = canonById.get(idB) || "";
      let rel = null;
      if (cA && cA === cB) {
        if (matchKind !== "exact_duplicate") continue;
        rel = { a: lo, b: hi, kind: "exact_duplicate" };
      } else {
        const setA = clauseSetsById.get(idA);
        const setB = clauseSetsById.get(idB);
        if (!setA || !setB) continue;
        let shared = false;
        for (const c of setA) {
          if (setB.has(c)) { shared = true; break; }
        }
        if (!shared) continue;
        const aSubB = setA.size < setB.size && [...setA].every(c => setB.has(c));
        const bSubA = setB.size < setA.size && [...setB].every(c => setA.has(c));
        if (aSubB) {
          rel = { a: lo, b: hi, kind: "clause_subset", subsetId: idA, supersetId: idB };
        } else if (bSubA) {
          rel = { a: lo, b: hi, kind: "clause_subset", subsetId: idB, supersetId: idA };
        } else {
          rel = { a: lo, b: hi, kind: "shared_clause" };
        }
      }
      if (!rel) continue;
      if (isRelCovered(prevCoveredSet, rel)) continue;
      if (relations.length >= budget) { truncated = true; break outer; }
      relations.push(rel);
    }
  }
  const keptItems = (truncated || prevCoveredSet)
    ? (() => {
        const coveredIds = new Set();
        for (const r of relations) { coveredIds.add(r.a); coveredIds.add(r.b); }
        return prioritized.filter(it => coveredIds.has(Number(it.id))).sort((a, b) => Number(a.id) - Number(b.id));
      })()
    : [...items].sort((a, b) => Number(a.id) - Number(b.id));
  return { items: keptItems, relations, anchorIds: [], truncated };
}

/**
 * S2-C: Deduplicates overlapping clusters (within the same 7-field bucket) into relation-preserving
 * review groups where each memory ID appears AT MOST ONCE while retaining exact pairwise relations.
 */
export function buildDeduplicatedReviewGroups(clusters = []) {
  const byBucket = new Map();
  for (const c of clusters) {
    if (!c || !Array.isArray(c.items) || c.items.length < 2) continue;
    const bKey = c.bucketKey || vectorlessBucketKey(c.items[0]);
    let arr = byBucket.get(bKey);
    if (!arr) { arr = []; byBucket.set(bKey, arr); }
    arr.push(c);
  }

  const reviewGroups = [];
  for (const [bKey, list] of byBucket.entries()) {
    const n = list.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x) => {
      while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };
    const ownerClusterByItemId = new Map();
    for (let i = 0; i < n; i++) {
      for (const row of list[i].items) {
        const id = Number(row.id);
        if (ownerClusterByItemId.has(id)) {
          union(ownerClusterByItemId.get(id), i);
        } else {
          ownerClusterByItemId.set(id, i);
        }
      }
    }
    const grouped = new Map();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      let g = grouped.get(root);
      if (!g) { g = []; grouped.set(root, g); }
      g.push(list[i]);
    }
    for (const grpClusters of grouped.values()) {
      const itemMap = new Map();
      const relMap = new Map();
      let maxSim = 0;
      const kinds = new Set();
      const anchorIdSet = new Set();
      let truncated = false;
      for (const c of grpClusters) {
        maxSim = Math.max(maxSim, Number(c.maxSim) || 0);
        if (c.matchKind) kinds.add(c.matchKind);
        if (c.anchorId) anchorIdSet.add(Number(c.anchorId));
        if (Array.isArray(c.anchorIds)) {
          for (const aid of c.anchorIds) if (Number(aid) > 0) anchorIdSet.add(Number(aid));
        }
        if (c.truncated) truncated = true;
        for (const r of c.items) itemMap.set(Number(r.id), r);
        for (const rel of (c.relations || [])) {
          const pk = `${pairKey(rel.a, rel.b)}:${rel.kind}`;
          if (!relMap.has(pk)) relMap.set(pk, { ...rel });
        }
      }
      const items = [...itemMap.values()].sort((a, b) => Number(a.id) - Number(b.id));
      const relations = [...relMap.values()].sort((x, y) => x.a - y.a || x.b - y.b || x.kind.localeCompare(y.kind));
      const anchorIds = [...anchorIdSet].sort((a, b) => a - b);
      reviewGroups.push({
        bucketKey: bKey,
        scope: items[0]?.scope || "",
        maxSim,
        matchKinds: [...kinds].sort(),
        anchorId: anchorIds[0] || 0,
        anchorIds,
        truncated,
        items,
        relations,
        sourceClusters: grpClusters,
      });
    }
  }
  reviewGroups.sort((a, b) => b.maxSim - a.maxSim || b.items.length - a.items.length || Number(a.items[0]?.id || 0) - Number(b.items[0]?.id || 0));
  return reviewGroups;
}

/**
 * S2-C: Checks whether two IDs have an explicit direct relation inside a vectorless batch.
 */
export function hasDirectAuditRelation(batch, idA, idB, { structuralOnly = false } = {}) {
  const a = Number(idA);
  const b = Number(idB);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return false;
  if (!batch?.allowedPairs) return true;
  const kinds = batch.allowedPairs.get(pairKey(a, b));
  if (!kinds || kinds.size === 0) return false;
  if (!structuralOnly) return true;
  for (const k of kinds) {
    if (k !== "lexical_near") return true;
  }
  return false;
}

function isPureExactDuplicateGroup(grp) {
  if (!grp?.items?.length || grp.items.length < 2) return false;
  const kinds = grp.matchKinds || [];
  if (kinds.length === 1 && kinds[0] === "exact_duplicate") return true;
  const firstCanon = extractWholeClauses(grp.items[0].content).join("。");
  if (!firstCanon) return false;
  return grp.items.every(r => extractWholeClauses(r.content).join("。") === firstCanon);
}

const RELATION_PRIORITY = {
  exact_duplicate: 4,
  clause_subset: 3,
  shared_clause: 2,
  lexical_near: 1,
};

/**
 * S2-P1-1: Partitions an oversized general overlapping review group into connected chunks of
 * size <= safeMax, prioritizing higher-value edges (exact_duplicate > clause_subset > shared_clause)
 * and avoiding orphaned singletons so duplicate pairs inside mixed oversized graphs NEVER starve!
 */
function partitionGeneralOversizedGroup(grp, safeMax) {
  const itemById = new Map(grp.items.map(r => [Number(r.id), r]));
  const adj = new Map();
  const edgeWeight = new Map();
  for (const id of itemById.keys()) adj.set(id, new Set());
  for (const rel of grp.relations || []) {
    const a = Number(rel.a), b = Number(rel.b);
    if (adj.has(a) && adj.has(b)) {
      adj.get(a).add(b);
      adj.get(b).add(a);
      const pk = pairKey(a, b);
      const w = RELATION_PRIORITY[rel.kind] || 1;
      if (w > (edgeWeight.get(pk) || 0)) edgeWeight.set(pk, w);
    }
  }
  const remaining = new Set([...itemById.keys()].sort((a, b) => a - b));
  const chunks = [];
  while (remaining.size > 0) {
    // Pick highest-value seed (max priority edge first, then highest remaining degree)
    let seed = -1;
    let bestMaxW = -1;
    let bestDeg = -1;
    for (const id of remaining) {
      let deg = 0;
      let maxW = 0;
      for (const nb of adj.get(id)) {
        if (!remaining.has(nb)) continue;
        deg += 1;
        const w = edgeWeight.get(pairKey(id, nb)) || 1;
        if (w > maxW) maxW = w;
      }
      if (maxW > bestMaxW || (maxW === bestMaxW && deg > bestDeg) || (maxW === bestMaxW && deg === bestDeg && id < seed)) {
        bestMaxW = maxW;
        bestDeg = deg;
        seed = id;
      }
    }
    // Avoid leaving a stranded 1-node tail when remaining has exactly safeMax + 1 nodes
    const targetCap = remaining.size === safeMax + 1 && safeMax >= 3 ? safeMax - 1 : safeMax;
    const chunkIds = [];
    const queue = [seed];
    const visited = new Set([seed]);
    while (queue.length > 0 && chunkIds.length < targetCap) {
      const cur = queue.shift();
      if (!remaining.has(cur)) continue;
      chunkIds.push(cur);
      remaining.delete(cur);
      const neighbors = [...adj.get(cur)]
        .filter(nb => remaining.has(nb) && !visited.has(nb))
        .sort((x, y) => {
          const dw = (edgeWeight.get(pairKey(cur, y)) || 1) - (edgeWeight.get(pairKey(cur, x)) || 1);
          if (dw !== 0) return dw;
          return x - y;
        });
      for (const nb of neighbors) {
        visited.add(nb);
        queue.push(nb);
      }
    }
    if (chunkIds.length >= 2) {
      const idSet = new Set(chunkIds);
      const chunkItems = chunkIds.map(id => itemById.get(id)).sort((a, b) => Number(a.id) - Number(b.id));
      const chunkRels = (grp.relations || []).filter(r => idSet.has(Number(r.a)) && idSet.has(Number(r.b)));
      chunks.push({ items: chunkItems, relations: chunkRels, idSet });
    } else if (chunkIds.length === 1) {
      // Stranded singleton: ONLY borrow a true leaf donor (internal degree === 1 in prevChunk,
      // whose unique neighbor inside prevChunk still has degree >= 2) so borrowing can NEVER rip
      // a hub/anchor out of a chunk or create 0-relation zombie batches!
      const orphan = chunkIds[0];
      const safeDonors = [];
      for (const ch of chunks) {
        if (ch.items.length < 3) continue;
        for (const nb of adj.get(orphan)) {
          if (!ch.idSet.has(nb)) continue;
          let donorInternalDeg = 0;
          let soleNeighbor = -1;
          for (const r of ch.relations) {
            const ra = Number(r.a);
            const rb = Number(r.b);
            if (ra === nb) { donorInternalDeg += 1; soleNeighbor = rb; }
            else if (rb === nb) { donorInternalDeg += 1; soleNeighbor = ra; }
          }
          if (donorInternalDeg !== 1 || soleNeighbor < 0) continue;
          let soleNeighborDeg = 0;
          for (const r of ch.relations) {
            if (Number(r.a) === soleNeighbor || Number(r.b) === soleNeighbor) soleNeighborDeg += 1;
          }
          if (soleNeighborDeg < 2) continue;
          safeDonors.push({ ch, donor: nb, weight: edgeWeight.get(pairKey(orphan, nb)) || 1 });
        }
      }
      safeDonors.sort((x, y) => y.weight - x.weight || x.donor - y.donor);
      if (safeDonors.length > 0) {
        const { ch: prevChunk, donor } = safeDonors[0];
        prevChunk.idSet.delete(donor);
        prevChunk.items = prevChunk.items.filter((r) => Number(r.id) !== donor);
        prevChunk.relations = prevChunk.relations.filter((r) => prevChunk.idSet.has(Number(r.a)) && prevChunk.idSet.has(Number(r.b)));
        const pairSet = new Set([donor, orphan]);
        const pairItems = [itemById.get(donor), itemById.get(orphan)].sort((a, b) => Number(a.id) - Number(b.id));
        const pairRels = (grp.relations || []).filter((r) => pairSet.has(Number(r.a)) && pairSet.has(Number(r.b)));
        chunks.push({ items: pairItems, relations: pairRels, idSet: pairSet });
      }
    }
  }
  // Track any relation whose endpoints ended up in different chunks (uncovered!)
  const coveredRelKeys = new Set();
  for (const ch of chunks) {
    for (const r of ch.relations) coveredRelKeys.add(`${pairKey(r.a, r.b)}:${r.kind}`);
  }
  const uncoveredRelations = (grp.relations || []).filter(r => !coveredRelKeys.has(`${pairKey(r.a, r.b)}:${r.kind}`));
  return { chunks, uncoveredRelations };
}

/**
 * R16-1 / S2-C: Endpoint-scoped deduplicated batch planner for vectorless selections.
 * - Guarantees EVERY batch's `relations` & `allowedPairs` ONLY reference IDs inside THAT batch!
 * - Normal groups (<= maxItemsPerBatch): each ID appears AT MOST ONCE across all batches.
 * - Oversized exact_duplicate groups (> maxItemsPerBatch): chunks `[anchor, ...59 others]` reuse
 *   ONLY the canonical keeper anchor across chunks so ALL duplicates keep a direct executable
 *   relation to the anchor inside their own batch (0 lost relations for 61, 120, 121 items!).
 * - Oversized general overlapping groups (> maxItemsPerBatch): partitions greedily into connected
 *   chunks with strictly internal relations and marks `grp.bucketKey` in `incompleteBuckets` whenever
 *   any cross-chunk relation remains uncovered!
 */
export function packVectorlessAuditPlan(selection = {}, maxItemsPerBatch = 60) {
  const safeMax = Math.max(2, Number(maxItemsPerBatch) || 60);
  const junkItems = Array.isArray(selection.junkItems) ? selection.junkItems : [];
  const reviewGroups = Array.isArray(selection.reviewGroups)
    ? selection.reviewGroups
    : buildDeduplicatedReviewGroups(selection.clusters || []);

  const byScope = new Map();
  const scopeBag = (scope) => {
    let b = byScope.get(scope);
    if (!b) { b = { junkItems: [], reviewGroups: [] }; byScope.set(scope, b); }
    return b;
  };
  const seenGlobalIds = new Set();
  for (const row of junkItems) {
    const id = Number(row.id);
    if (seenGlobalIds.has(id)) continue;
    seenGlobalIds.add(id);
    scopeBag(row.scope).junkItems.push(row);
  }
  for (const grp of reviewGroups) {
    const first = grp.items?.[0];
    if (!first || !grp.items.every(r => r.scope === first.scope)) continue;
    const dedupItems = grp.items.filter(r => !seenGlobalIds.has(Number(r.id)));
    if (dedupItems.length < 2) continue;
    const keptSet = new Set(dedupItems.map(r => Number(r.id)));
    for (const r of dedupItems) seenGlobalIds.add(Number(r.id));
    const filteredRels = (grp.relations || []).filter(rel => keptSet.has(Number(rel.a)) && keptSet.has(Number(rel.b)));
    scopeBag(first.scope).reviewGroups.push({
      ...grp,
      items: dedupItems,
      relations: filteredRels,
    });
  }

  const allBatches = [];
  const incompleteBuckets = new Set(Array.isArray(selection.pendingBuckets) ? selection.pendingBuckets : []);
  const coveredRelKeysByBucket = {};
  const recordCoveredRel = (bKey, rel) => {
    if (!bKey || !rel) return;
    if (!coveredRelKeysByBucket[bKey]) coveredRelKeysByBucket[bKey] = new Set();
    coveredRelKeysByBucket[bKey].add(relationKey(rel));
  };
  let uncoveredRelationCount = 0;
  let uncoveredExecutableRelationCount = 0;
  let uncoveredAdvisoryRelationCount = 0;

  const makeEmptyBatch = () => ({
    vectorless: true,
    items: [],
    itemIdSet: new Set(),
    lines: [],
    clusterById: new Map(),
    relations: [],
    allowedPairs: new Map(),
    bucketKeys: new Set(),
    title: "",
  });

  const formatRowLine = (row) => {
    const ts = evidenceTimeVectorless(row);
    const date = shanghaiClock(ts);
    const time = ts > 0 && Number.isFinite(date.getTime())
      ? date.toISOString().slice(0, 16).replace("T", " ") : "未知";
    const body = `${String(row.subject || "")} ${stripLeadingMemoryTs(row.content)}`.replace(/\s+/g, " ").trim();
    const window = `${row.valid_from || "无"}/${row.valid_until || "无"}`;
    return `#${row.id} [${row.scope}] [T${row.tier} ${row.status || "fact"} ${time} 有效期${window}] ${JSON.stringify(body)}`;
  };

  const attachEndpointScopedRelations = (batch, rels, bKey = "") => {
    for (const rel of rels || []) {
      const a = Number(rel.a);
      const b = Number(rel.b);
      if (!batch.itemIdSet.has(a) || !batch.itemIdSet.has(b) || a === b) continue;
      batch.relations.push(rel);
      const pk = pairKey(a, b);
      let ks = batch.allowedPairs.get(pk);
      if (!ks) { ks = new Set(); batch.allowedPairs.set(pk, ks); }
      ks.add(rel.kind);
      if (bKey) recordCoveredRel(bKey, rel);
    }
  };

  for (const bag of byScope.values()) {
    let cur = makeEmptyBatch();
    let groupSeq = 0;
    const flush = () => {
      if (cur.items.length > 0) allBatches.push(cur);
      cur = makeEmptyBatch();
    };
    const pushItem = (batch, row, title, groupIdx) => {
      if (batch.title !== title) {
        batch.title = title;
        batch.lines.push(title);
      }
      batch.items.push(row);
      batch.itemIdSet.add(Number(row.id));
      batch.bucketKeys.add(vectorlessBucketKey(row));
      if (groupIdx !== undefined) batch.clusterById.set(Number(row.id), groupIdx);
      batch.lines.push(formatRowLine(row));
    };

    for (const row of bag.junkItems) {
      if (cur.items.length >= safeMax) flush();
      pushItem(cur, row, "[疑似占位符]");
    }

    for (const grp of bag.reviewGroups) {
      if (grp.truncated) incompleteBuckets.add(grp.bucketKey);

      if (grp.items.length <= safeMax) {
        // Normal review group fits completely in ONE batch!
        if (cur.items.length > 0 && cur.items.length + grp.items.length > safeMax) flush();
        const gIdx = groupSeq++;
        const kindTag = grp.matchKinds?.length ? grp.matchKinds.join("+") : "structural";
        const title = `[候选组 #${gIdx + 1} ${kindTag} sim=${Number(grp.maxSim || 0).toFixed(2)}]`;
        for (const row of grp.items) pushItem(cur, row, title, gIdx);
        attachEndpointScopedRelations(cur, grp.relations, grp.bucketKey);
        continue;
      }

      // Oversized review group (> safeMax): flush pending batch first
      flush();

      if (isPureExactDuplicateGroup(grp)) {
        // R16-1 / R17-2 / S2-P0-1: Pareto-stratified multi-keeper anchor chunking with
        // read-only anchor protection (`batch.anchorId` + `batch.anchorIds`) so Batch 1 can
        // NEVER archive or rewrite an anchor needed by Batch 2, and older high-importance rows
        // never block newer lower-importance duplicates from deduplicating!
        const built = buildParetoExactDuplicateStars(grp.items, { maxExactDupItems: Infinity, budget: Infinity });
        if (built.truncated) incompleteBuckets.add(grp.bucketKey);
        const chunkCap = safeMax - 1;
        for (const star of built.activeStars) {
          const anchor = star.anchor;
          const anchorId = Number(anchor.id);
          const others = star.victims;
          for (let at = 0; at < others.length; at += chunkCap) {
            const slice = others.slice(at, at + chunkCap);
            const chunkItems = [anchor, ...slice].sort((a, b) => Number(a.id) - Number(b.id));
            const chunkBatch = makeEmptyBatch();
            chunkBatch.anchorId = anchorId;
            chunkBatch.anchorIds = new Set([anchorId]);
            const gIdx = groupSeq++;
            const title = `[候选组 #${gIdx + 1} exact_duplicate(anchor-chunk) sim=${Number(grp.maxSim || 1).toFixed(2)}]`;
            for (const row of chunkItems) pushItem(chunkBatch, row, title, gIdx);
            const chunkRels = slice.map(r => {
              const rid = Number(r.id);
              return { a: Math.min(anchorId, rid), b: Math.max(anchorId, rid), kind: "exact_duplicate" };
            });
            attachEndpointScopedRelations(chunkBatch, chunkRels, grp.bucketKey);
            allBatches.push(chunkBatch);
          }
        }
        continue;
      }

      // P1-1: Mixed oversized group containing an oversized exact_duplicate star + clause_subset/shared_clause
      // edges (e.g. 61 duplicates + 1 superset) -> pack exact_duplicate star chunks FIRST with protected
      // read-only anchors, then pack non-duplicate relations cleanly so ZERO hubs are lost and ZERO
      // 0-relation zombie batches are emitted!
      const dupRels = (grp.relations || []).filter((r) => r.kind === "exact_duplicate");
      const otherRels = (grp.relations || []).filter((r) => r.kind !== "exact_duplicate");
      const dupNodeIds = new Set();
      for (const r of dupRels) { dupNodeIds.add(Number(r.a)); dupNodeIds.add(Number(r.b)); }
      if (dupRels.length > 0 && otherRels.length > 0 && dupNodeIds.size > safeMax) {
        const grpItemMap = new Map(grp.items.map((r) => [Number(r.id), r]));
        const dupItems = [...dupNodeIds].map((id) => grpItemMap.get(id)).filter(Boolean);
        // Group exact-duplicate items by canonical whole-clause text so distinct duplicate sets stay pure.
        const byCanon = new Map();
        for (const row of dupItems) {
          const canon = extractWholeClauses(row.content).join("。");
          if (!canon) continue;
          let arr = byCanon.get(canon);
          if (!arr) { arr = []; byCanon.set(canon, arr); }
          arr.push(row);
        }
        const chunkCap = safeMax - 1;
        for (const sameRows of byCanon.values()) {
          if (sameRows.length < 2) continue;
          const built = buildParetoExactDuplicateStars(sameRows, { maxExactDupItems: Infinity, budget: Infinity });
          if (built.truncated) incompleteBuckets.add(grp.bucketKey);
          for (const star of built.activeStars) {
            const anchor = star.anchor;
            const anchorId = Number(anchor.id);
            const others = star.victims;
            for (let at = 0; at < others.length; at += chunkCap) {
              const slice = others.slice(at, at + chunkCap);
              const chunkItems = [anchor, ...slice].sort((a, b) => Number(a.id) - Number(b.id));
              const chunkBatch = makeEmptyBatch();
              chunkBatch.anchorId = anchorId;
              chunkBatch.anchorIds = new Set([anchorId]);
              const gIdx = groupSeq++;
              const title = `[候选组 #${gIdx + 1} exact_duplicate(anchor-chunk) sim=${Number(grp.maxSim || 1).toFixed(2)}]`;
              for (const row of chunkItems) pushItem(chunkBatch, row, title, gIdx);
              const chunkRels = slice.map((r) => {
                const rid = Number(r.id);
                return { a: Math.min(anchorId, rid), b: Math.max(anchorId, rid), kind: "exact_duplicate" };
              });
              attachEndpointScopedRelations(chunkBatch, chunkRels, grp.bucketKey);
              allBatches.push(chunkBatch);
            }
          }
        }
        const otherNodeIds = new Set();
        for (const r of otherRels) { otherNodeIds.add(Number(r.a)); otherNodeIds.add(Number(r.b)); }
        const otherItems = [...otherNodeIds].map((id) => grpItemMap.get(id)).filter(Boolean).sort((a, b) => Number(a.id) - Number(b.id));
        if (otherItems.length >= 2) {
          const otherKinds = [...new Set(otherRels.map((r) => r.kind))].sort().join("+") || "structural";
          if (otherItems.length <= safeMax) {
            const otherBatch = makeEmptyBatch();
            const gIdx = groupSeq++;
            const title = `[候选组 #${gIdx + 1} ${otherKinds} sim=${Number(grp.maxSim || 0.9).toFixed(2)}]`;
            for (const row of otherItems) pushItem(otherBatch, row, title, gIdx);
            attachEndpointScopedRelations(otherBatch, otherRels, grp.bucketKey);
            allBatches.push(otherBatch);
          } else {
            const sub = partitionGeneralOversizedGroup({ ...grp, items: otherItems, relations: otherRels }, safeMax);
            if (sub.uncoveredRelations.length > 0) {
              let execUncov = 0;
              let advUncov = 0;
              for (const ur of sub.uncoveredRelations) {
                const rA = grpItemMap.get(Number(ur.a));
                const rB = grpItemMap.get(Number(ur.b));
                if (!rA || !rB || ur.kind === "lexical_near") { advUncov += 1; continue; }
                const testPairSet = new Set();
                const testOpMap = new Map();
                evaluateGroupPairsAndOps([rA, rB], { pairSet: testPairSet, opMap: testOpMap });
                if (testOpMap.size > 0) execUncov += 1;
                else advUncov += 1;
              }
              uncoveredRelationCount += sub.uncoveredRelations.length;
              uncoveredExecutableRelationCount += execUncov;
              uncoveredAdvisoryRelationCount += advUncov;
              incompleteBuckets.add(grp.bucketKey);
            }
            for (const ch of sub.chunks) {
              if (!ch.relations || ch.relations.length === 0) continue;
              const chunkBatch = makeEmptyBatch();
              const gIdx = groupSeq++;
              const title = `[候选组 #${gIdx + 1} ${otherKinds}(chunk) sim=${Number(grp.maxSim || 0.9).toFixed(2)}]`;
              for (const row of ch.items) pushItem(chunkBatch, row, title, gIdx);
              attachEndpointScopedRelations(chunkBatch, ch.relations, grp.bucketKey);
              allBatches.push(chunkBatch);
            }
          }
        }
        continue;
      }

      // R16-1 / R16-T02 / R18-2: General oversized overlapping group -> connected chunks +
      // explicit executable-vs-advisory uncovered tracking + digest-bound continuation progress!
      const { chunks, uncoveredRelations } = partitionGeneralOversizedGroup(grp, safeMax);
      if (uncoveredRelations.length > 0) {
        const grpItemMap = new Map(grp.items.map((r) => [Number(r.id), r]));
        let execUncov = 0;
        let advUncov = 0;
        for (const ur of uncoveredRelations) {
          const rA = grpItemMap.get(Number(ur.a));
          const rB = grpItemMap.get(Number(ur.b));
          if (!rA || !rB || ur.kind === "lexical_near") {
            advUncov += 1;
            continue;
          }
          const testPairSet = new Set();
          const testOpMap = new Map();
          evaluateGroupPairsAndOps([rA, rB], { pairSet: testPairSet, opMap: testOpMap });
          if (testOpMap.size > 0) execUncov += 1;
          else advUncov += 1;
        }
        uncoveredRelationCount += uncoveredRelations.length;
        uncoveredExecutableRelationCount += execUncov;
        uncoveredAdvisoryRelationCount += advUncov;
        incompleteBuckets.add(grp.bucketKey);
      }
      for (const ch of chunks) {
        if (!ch.relations || ch.relations.length === 0) continue;
        const chunkBatch = makeEmptyBatch();
        const gIdx = groupSeq++;
        const kindTag = grp.matchKinds?.length ? grp.matchKinds.join("+") : "structural";
        const title = `[候选组 #${gIdx + 1} ${kindTag}(chunk) sim=${Number(grp.maxSim || 0).toFixed(2)}]`;
        for (const row of ch.items) pushItem(chunkBatch, row, title, gIdx);
        attachEndpointScopedRelations(chunkBatch, ch.relations, grp.bucketKey);
        allBatches.push(chunkBatch);
      }
    }
    flush();
  }

  const coveredOut = {};
  for (const [bk, set] of Object.entries(coveredRelKeysByBucket)) {
    coveredOut[bk] = [...set].sort();
  }

  return {
    batches: allBatches,
    incompleteBuckets: [...incompleteBuckets],
    uncoveredRelationCount,
    uncoveredExecutableRelationCount,
    uncoveredAdvisoryRelationCount,
    coveredRelKeysByBucket: coveredOut,
  };
}

/**
 * Backward-compatible array-returning wrapper over `packVectorlessAuditPlan`,
 * attaching `.incompleteBuckets` and `.uncoveredRelationCount` for callers.
 */
export function packVectorlessAuditBatches(selection = {}, maxItemsPerBatch = 60) {
  const plan = packVectorlessAuditPlan(selection, maxItemsPerBatch);
  const arr = plan.batches;
  arr.incompleteBuckets = plan.incompleteBuckets;
  arr.uncoveredRelationCount = plan.uncoveredRelationCount;
  return arr;
}

/**
 * S2-1 ~ S2-E + R16-1: Vector-free candidate selection over an authorized full-projection pool.
 */
export function selectVectorlessWeeklyAuditCandidates(
  memories = [],
  {
    maxClusters = 60,
    includeLexicalNear = true,
    maxLexicalClusters = 12,
    lexicalThreshold = 0.55,
    minSharedLexicalTokens = 3,
    maxLexicalPostingSize = 80,
    maxRelationsPerCluster = 2000,
    maxRelationsTotal = 8000,
    maxExactDupItems = 240,
    starThreshold = 60,
    previousBucketDigests = null,
    policyVersion = WEEKLY_AUDIT_POLICY_VERSION,
    nowMs = Date.now(),
  } = {},
) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return {
      algoVersion: VECTORLESS_ALGO_VERSION,
      policyVersion: String(policyVersion || ""),
      junkItems: [],
      clusters: [],
      reviewGroups: [],
      unembeddedItems: [],
      bucketDigests: {},
      observedBucketDigests: {},
      cleanBucketDigests: {},
      completedBucketDigests: {},
      includedCandidateBuckets: [],
      pendingBuckets: [],
      skippedUnchangedBuckets: 0,
      evaluatedBuckets: 0,
      structuralClusterCount: 0,
      lexicalClusterCount: 0,
      truncatedClusterCount: 0,
      totalRelationsBuilt: 0,
      budgetTruncated: false,
      totalCandidates: 0,
    };
  }

  const prevLookup = (key) => {
    if (!previousBucketDigests) return null;
    if (previousBucketDigests instanceof Map) return normalizeSavedBucketEntry(previousBucketDigests.get(key));
    if (typeof previousBucketDigests === "object") return normalizeSavedBucketEntry(previousBucketDigests[key]);
    return null;
  };

  // S2-P0-2: Bucket over the FULL snapshot domain FIRST (matching `buildVerifiedCompletedVlDigests`)
  // so buckets containing T0/manual/active-follow-up rows compute identical digests AND honor nextRecheckAt!
  const allBuckets = new Map();
  for (const m of memories) {
    if (!m) continue;
    const key = vectorlessBucketKey(m);
    let list = allBuckets.get(key);
    if (!list) {
      list = [];
      allBuckets.set(key, list);
    }
    list.push(m);
  }

  const junkItems = [];
  const bucketDigests = {};
  const observedBucketDigests = {};
  const cleanBucketDigests = {};
  let skippedUnchangedBuckets = 0;
  let evaluatedBuckets = 0;
  const structuralClusters = [];
  const lexicalClusters = [];
  const seenClusterSignatures = new Set();
  const budgetTruncatedBuckets = new Set();
  let totalRelationsBuilt = 0;

  for (const [bKey, fullList] of allBuckets.entries()) {
    const state = computeBucketState(bKey, fullList, { policyVersion, nowMs });
    bucketDigests[bKey] = state.digest;
    observedBucketDigests[bKey] = state;
    const prev = prevLookup(bKey);
    if (shouldSkipBucket(prev, state, nowMs)) {
      skippedUnchangedBuckets += 1;
      cleanBucketDigests[bKey] = state;
      continue;
    }
    evaluatedBuckets += 1;
    // R18-2 / R20-1: If this unchanged bucket has digest-bound partial continuation progress
    // (lossless interval/packed ranges or legacy coveredRelKeys), skip already-reviewed edges!
    const prevCoveredSet = prev && prev.partial && prev.digest === state.digest
      ? createCoveredRelationMatcher(fullList, prev)
      : null;

    const auditable = [];
    let bucketHasJunk = false;
    for (const m of fullList) {
      if (!mayAuditVectorless(m, nowMs)) continue;
      if (JUNK_PLACEHOLDER_RE.test(stripLeadingMemoryTs(m.content))) {
        if (isSafeJunkPlaceholder(m)) {
          junkItems.push(m);
          bucketHasJunk = true;
        }
        continue;
      }
      auditable.push(m);
    }

    if (auditable.length < 2) {
      if (!bucketHasJunk) cleanBucketDigests[bKey] = state;
      continue;
    }

    // R17-1: Sub-partition auditable items by strict eventIdentityKey so distinct dated events,
    // different event_status values, and event-vs-plain facts are NEVER clustered together!
    const byEventIdentity = new Map();
    for (const m of auditable) {
      const ek = eventIdentityKey(m);
      let sub = byEventIdentity.get(ek);
      if (!sub) { sub = []; byEventIdentity.set(ek, sub); }
      sub.push(m);
    }

    let bucketProducedCluster = false;

    for (const list of byEventIdentity.values()) {
      if (list.length < 2) continue;
      const clausesList = list.map(m => extractWholeClauses(m.content));
      const clauseSets = clausesList.map(cs => new Set(cs));
      const canonicalJoined = clausesList.map(cs => cs.join("。"));
      const clauseSetsById = new Map();
      const canonById = new Map();
      for (let i = 0; i < list.length; i++) {
        clauseSetsById.set(Number(list[i].id), clauseSets[i]);
        canonById.set(Number(list[i].id), canonicalJoined[i]);
      }

      const pushCluster = (targetList, items, matchKind, maxSim) => {
        if (!Array.isArray(items) || items.length < 2) return;
        const ordered = [...items].sort((a, b) => Number(a.id) - Number(b.id));
        const sig = `${matchKind}:${ordered.map(r => Number(r.id)).join(",")}`;
        if (seenClusterSignatures.has(sig)) return;
        seenClusterSignatures.add(sig);
        const remaining = Math.max(0, maxRelationsTotal - totalRelationsBuilt);
        const built = buildClusterRelationsBounded(ordered, matchKind, clauseSetsById, canonById, {
          starThreshold,
          maxExactDupItems,
          maxRelationsPerCluster,
          remainingGlobalBudget: remaining,
          prevCoveredSet,
        });
        if (built.truncated) budgetTruncatedBuckets.add(bKey);
        const filteredRelations = prevCoveredSet
          ? built.relations.filter((rel) => !isRelCovered(prevCoveredSet, rel))
          : built.relations;
        if (filteredRelations.length === 0) {
          if (built.truncated) bucketProducedCluster = true;
          return;
        }
        const filteredItems = prevCoveredSet
          ? (() => {
              const liveIds = new Set();
              for (const rel of filteredRelations) { liveIds.add(Number(rel.a)); liveIds.add(Number(rel.b)); }
              return built.items.filter((it) => liveIds.has(Number(it.id)));
            })()
          : built.items;
        if (filteredItems.length < 2) {
          if (built.truncated) bucketProducedCluster = true;
          return;
        }
        totalRelationsBuilt += filteredRelations.length;
        targetList.push({
          maxSim,
          matchKind,
          bucketKey: bKey,
          anchorId: built.anchorIds?.[0] || 0,
          anchorIds: built.anchorIds || [],
          truncated: Boolean(built.truncated),
          items: filteredItems,
          relations: filteredRelations,
        });
        bucketProducedCluster = true;
      };

      const structurallyClusteredIds = new Set();

      // 1) Exact whole-statement duplicates
      const byExact = new Map();
      for (let i = 0; i < list.length; i++) {
        const canon = canonicalJoined[i];
        if (!canon) continue;
        let grp = byExact.get(canon);
        if (!grp) { grp = []; byExact.set(canon, grp); }
        grp.push(i);
      }
      // Track canonical representatives for step 2 so large exact_duplicate groups do NOT
      // explode O(N^2) inside byClause when paired with 1 subset/superset item (S2-P1-1)!
      const canonRepIndices = new Set();
      for (const idxs of byExact.values()) {
        if (idxs.length >= 2) {
          const items = idxs.map(i => list[i]);
          pushCluster(structuralClusters, items, "exact_duplicate", 1.0);
          for (const it of items) structurallyClusteredIds.add(Number(it.id));
          if (idxs.length > starThreshold) {
            const stars = buildParetoExactDuplicateStars(items, { maxExactDupItems: Infinity, budget: Infinity });
            const repIdSet = new Set(stars.paretoAnchors.map((a) => Number(a.id)));
            for (const i of idxs) {
              if (repIdSet.has(Number(list[i].id))) canonRepIndices.add(i);
            }
          } else {
            for (const i of idxs) canonRepIndices.add(i);
          }
        } else if (idxs.length === 1) {
          canonRepIndices.add(idxs[0]);
        }
      }

      // 2) Exact whole-clause inverted index (over representatives for oversized exact-dup sets)
      const byClause = new Map();
      for (const i of canonRepIndices) {
        for (const clause of clauseSets[i]) {
          let arr = byClause.get(clause);
          if (!arr) { arr = []; byClause.set(clause, arr); }
          arr.push(i);
        }
      }
      for (const idxs of byClause.values()) {
        if (idxs.length < 2) continue;
        const uniqueCanon = new Set(idxs.map(i => canonicalJoined[i]));
        if (uniqueCanon.size <= 1) continue;

        let hasStrictSubset = false;
        for (let a = 0; a < idxs.length && !hasStrictSubset; a++) {
          const setA = clauseSets[idxs[a]];
          for (let b = 0; b < idxs.length; b++) {
            if (a === b) continue;
            const setB = clauseSets[idxs[b]];
            if (setA.size < setB.size && [...setA].every(c => setB.has(c))) {
              hasStrictSubset = true;
              break;
            }
          }
        }
        const items = idxs.map(i => list[i]);
        pushCluster(
          structuralClusters,
          items,
          hasStrictSubset ? "clause_subset" : "shared_clause",
          hasStrictSubset ? 0.96 : 0.90,
        );
        for (const it of items) structurallyClusteredIds.add(Number(it.id));
      }

      // 3) Token inverted index for bounded pairwise lexical-near advisory candidates
      if (includeLexicalNear && maxLexicalClusters > 0) {
        const residual = list.filter(m => !structurallyClusteredIds.has(Number(m.id)));
        if (residual.length >= 2) {
          const tokSets = residual.map(tokenSetWithoutSubject);
          const postingLists = new Map();
          for (let i = 0; i < residual.length; i++) {
            if (tokSets[i].size < minSharedLexicalTokens) continue;
            for (const tok of tokSets[i]) {
              let arr = postingLists.get(tok);
              if (!arr) { arr = []; postingLists.set(tok, arr); }
              arr.push(i);
            }
          }
          const pairShared = new Map();
          const stride = residual.length;
          for (const arr of postingLists.values()) {
            if (arr.length < 2 || arr.length > maxLexicalPostingSize) continue;
            for (let a = 0; a < arr.length; a++) {
              const ia = arr[a];
              for (let b = a + 1; b < arr.length; b++) {
                const ib = arr[b];
                const pk = ia * stride + ib;
                pairShared.set(pk, (pairShared.get(pk) || 0) + 1);
              }
            }
          }
          const scoredPairs = [];
          for (const [pk, shared] of pairShared.entries()) {
            if (shared < minSharedLexicalTokens) continue;
            const i = Math.floor(pk / stride);
            const j = pk % stride;
            const union = tokSets[i].size + tokSets[j].size - shared;
            const jaccard = union > 0 ? shared / union : 0;
            if (jaccard >= lexicalThreshold) {
              scoredPairs.push({ i, j, score: Math.min(0.89, Number(jaccard.toFixed(3))) });
            }
          }
          scoredPairs.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
          const usedPairIdx = new Set();
          for (const p of scoredPairs) {
            if (usedPairIdx.has(p.i) || usedPairIdx.has(p.j)) continue;
            usedPairIdx.add(p.i);
            usedPairIdx.add(p.j);
            pushCluster(lexicalClusters, [residual[p.i], residual[p.j]], "lexical_near", p.score);
          }
        }
      }
    }

    if (!bucketProducedCluster && !bucketHasJunk && !budgetTruncatedBuckets.has(bKey)) {
      cleanBucketDigests[bKey] = state;
    }
  }

  // S2-P1-2: Deduplicate overlapping structural clusters into reviewGroups BEFORE applying
  // `maxClusters` cap, and NEVER let uncommittable advisory `droppedLexical` block bucket completion!
  const allStructuralGroups = buildDeduplicatedReviewGroups(structuralClusters);
  lexicalClusters.sort((a, b) => b.maxSim - a.maxSim || b.items.length - a.items.length || Number(a.items[0]?.id || 0) - Number(b.items[0]?.id || 0));

  const safeMaxClusters = Math.max(0, Number(maxClusters) || 0);
  const selectedStructuralGroups = allStructuralGroups.slice(0, safeMaxClusters);
  const droppedStructuralGroups = allStructuralGroups.slice(safeMaxClusters);
  const remainingSlots = Math.max(0, safeMaxClusters - selectedStructuralGroups.length);
  const lexicalCap = includeLexicalNear ? Math.min(maxLexicalClusters, remainingSlots) : 0;
  const selectedLexical = lexicalCap > 0 ? lexicalClusters.slice(0, lexicalCap) : [];
  const droppedLexical = includeLexicalNear ? lexicalClusters.slice(lexicalCap) : [];

  const selectedLexicalGroups = buildDeduplicatedReviewGroups(selectedLexical);
  const reviewGroups = [...selectedStructuralGroups, ...selectedLexicalGroups];
  const selectedClusters = [
    ...selectedStructuralGroups.flatMap((g) => (
      Array.isArray(g.sourceClusters) && g.sourceClusters.length
        ? g.sourceClusters
        : [{
            maxSim: g.maxSim,
            matchKind: g.matchKinds[0] || "structural",
            bucketKey: g.bucketKey,
            anchorId: g.anchorId,
            anchorIds: g.anchorIds,
            truncated: g.truncated,
            items: g.items,
            relations: g.relations,
          }]
    )),
    ...selectedLexical,
  ];

  const pendingBucketSet = new Set(budgetTruncatedBuckets);
  for (const g of droppedStructuralGroups) pendingBucketSet.add(g.bucketKey);

  const includedCandidateBucketSet = new Set();
  for (const g of reviewGroups) {
    if (!pendingBucketSet.has(g.bucketKey)) includedCandidateBucketSet.add(g.bucketKey);
  }
  for (const m of junkItems) {
    const bk = vectorlessBucketKey(m);
    delete cleanBucketDigests[bk];
    if (!pendingBucketSet.has(bk)) includedCandidateBucketSet.add(bk);
  }

  const candidateIds = new Set(junkItems.map(m => Number(m.id)));
  for (const grp of reviewGroups) {
    for (const it of grp.items) candidateIds.add(Number(it.id));
  }

  return {
    algoVersion: VECTORLESS_ALGO_VERSION,
    policyVersion: String(policyVersion || ""),
    junkItems,
    clusters: selectedClusters,
    reviewGroups,
    unembeddedItems: [],
    bucketDigests,
    observedBucketDigests,
    cleanBucketDigests,
    completedBucketDigests: { ...cleanBucketDigests },
    includedCandidateBuckets: [...includedCandidateBucketSet],
    pendingBuckets: [...pendingBucketSet],
    skippedUnchangedBuckets,
    evaluatedBuckets,
    structuralClusterCount: selectedStructuralGroups.length,
    lexicalClusterCount: selectedLexical.length,
    truncatedClusterCount: droppedStructuralGroups.length + droppedLexical.length,
    totalRelationsBuilt,
    budgetTruncated: budgetTruncatedBuckets.size > 0,
    totalCandidates: candidateIds.size,
  };
}

export function extractCommitEligibleIds(selection) {
  const eligible = new Set((selection?.junkItems || []).filter(isSafeJunkPlaceholder).map(m => Number(m.id)));
  const pairSet = new Set();
  const opMap = new Map();
  for (const cluster of selection?.clusters || []) {
    const items = cluster?.items || [];
    if (items.length < 2) continue;
    evaluateGroupPairsAndOps(items, { pairSet, opMap });
  }
  for (const op of opMap.values()) {
    if (op.fromId > 0) eligible.add(op.fromId);
    if (op.keepId > 0) eligible.add(op.keepId);
  }
  return eligible;
}

function evaluateGroupPairsAndOps(items, { clusterById = null, allowedPairs = null, anchorIds = null, pairSet, opMap }) {
  if (!Array.isArray(items) || items.length < 2) return;
  const clausesArr = items.map(m => extractWholeClauses(m.content));
  const clauseSets = clausesArr.map(cs => new Set(cs));
  const joined = clausesArr.map(cs => cs.join("。"));

  const checkCanReplace = (from, keep) => (
    Number(from.id) !== Number(keep.id)
    && !(anchorIds && anchorIds.has(Number(from.id)))
    && vectorlessBucketKey(from) === vectorlessBucketKey(keep)
    && areEventsAuditCompatible(from, keep)
    && Boolean(from.about_qq || from.subject)
    && evidenceTimeVectorless(keep) >= evidenceTimeVectorless(from)
    && tierDays(keep.tier) >= tierDays(from.tier)
    && Number(keep.importance) >= Number(from.importance)
  );

  for (let i = 0; i < items.length; i++) {
    const idA = Number(items[i].id);
    const cA = clusterById ? clusterById.get(idA) : 0;
    if (clusterById && cA === undefined) continue;
    for (let j = i + 1; j < items.length; j++) {
      const idB = Number(items[j].id);
      const cB = clusterById ? clusterById.get(idB) : 0;
      if (clusterById && cA !== cB) continue;
      const pk = pairKey(idA, idB);
      if (allowedPairs && (!allowedPairs.has(pk) || allowedPairs.get(pk).size === 0)) continue;
      pairSet.add(pk);

      for (const [fIdx, kIdx] of [[i, j], [j, i]]) {
        const from = items[fIdx];
        const keep = items[kIdx];
        if (!checkCanReplace(from, keep)) continue;
        const fromId = Number(from.id);
        const keepId = Number(keep.id);

        if (joined[fIdx] && joined[fIdx] === joined[kIdx]) {
          const key = `supersede_dup:${fromId}->${keepId}`;
          opMap.set(key, { key, op: "supersede_dup", fromId, keepId });
          continue;
        }
        // S2-P0-3: Proper whole-clause subset (from ⊂ keep) can be superseded losslessly without rewriting keep!
        if (
          clausesArr[fIdx].length > 0
          && clausesArr[fIdx].length < clausesArr[kIdx].length
          && clausesArr[fIdx].every((c) => clauseSets[kIdx].has(c))
        ) {
          const key = `supersede_subset:${fromId}->${keepId}`;
          opMap.set(key, { key, op: "supersede_subset", fromId, keepId });
          continue;
        }
        const sharesClause = clausesArr[fIdx].some(c => clauseSets[kIdx].has(c));
        if (!sharesClause) continue;
        const mergedSet = new Set([...clausesArr[kIdx], ...clausesArr[fIdx]]);
        const mergedText = [...mergedSet].join("。");
        const keepNorm = joined[kIdx];
        const mergedLen = [...mergedText].length;
        if (
          mergedText !== keepNorm
          && mergedLen >= 10
          && mergedLen <= 80
          && !/[\r\n<>]/.test(mergedText)
          && checkAbstractText(mergedText, [keep.content, from.content]).ok
        ) {
          const key = `merge_update:${fromId}->${keepId}`;
          opMap.set(key, { key, op: "merge_update", fromId, keepId });
        }
      }
    }
  }
}

/**
 * R16-1 / R16-T15: Computes exact executable candidate pairs & directed operations over
 * ACTUALLY PACKED batches (matching `weekly-audit.mjs` `canReplace` + `supportedUpdate`!).
 */
export function extractPackedBatchPairsAndEligibleOps(batches = []) {
  const pairSet = new Set();
  const opMap = new Map();
  for (const batch of batches || []) {
    const items = Array.isArray(batch?.items) ? batch.items : [];
    for (const row of items) {
      if (isSafeJunkPlaceholder(row)) {
        const id = Number(row.id);
        const key = `supersede_junk:${id}->0`;
        opMap.set(key, { key, op: "supersede_junk", fromId: id, keepId: 0 });
      }
    }
    const anchorIds = batch?.anchorIds instanceof Set
      ? batch.anchorIds
      : (batch?.anchorId ? new Set([Number(batch.anchorId)]) : null);
    evaluateGroupPairsAndOps(items, {
      clusterById: batch?.clusterById instanceof Map ? batch.clusterById : null,
      allowedPairs: batch?.allowedPairs instanceof Map ? batch.allowedPairs : null,
      anchorIds,
      pairSet,
      opMap,
    });
  }
  return { pairs: pairSet, ops: opMap };
}

/**
 * Selection-stage helper retained for unit/diagnostic compatibility.
 */
export function extractCandidatePairsAndEligibleOps(selection, { requireDirectRelation = false } = {}) {
  const pairSet = new Set();
  const opMap = new Map();
  for (const row of selection?.junkItems || []) {
    const id = Number(row.id);
    if (JUNK_PLACEHOLDER_RE.test(stripLeadingMemoryTs(row.content))) {
      const key = `supersede_junk:${id}->0`;
      opMap.set(key, { key, op: "supersede_junk", fromId: id, keepId: 0 });
    }
  }
  if (requireDirectRelation && Array.isArray(selection?.reviewGroups)) {
    for (const grp of selection.reviewGroups) {
      const allowed = new Map();
      for (const r of grp.relations || []) {
        const pk = pairKey(r.a, r.b);
        if (!allowed.has(pk)) allowed.set(pk, new Set());
        allowed.get(pk).add(r.kind);
      }
      evaluateGroupPairsAndOps(grp.items, { allowedPairs: allowed, pairSet, opMap });
    }
  } else {
    for (const cluster of selection?.clusters || []) {
      let allowed = null;
      if (requireDirectRelation && Array.isArray(cluster.relations)) {
        allowed = new Map();
        for (const r of cluster.relations) {
          const pk = pairKey(r.a, r.b);
          if (!allowed.has(pk)) allowed.set(pk, new Set());
          allowed.get(pk).add(r.kind);
        }
      }
      evaluateGroupPairsAndOps(cluster.items, { allowedPairs: allowed, pairSet, opMap });
    }
  }
  return { pairs: pairSet, ops: opMap };
}

/**
 * S2-4 / S2-D / R16-T15: Strictly read-only 4-level full-pool bidirectional shadow comparator
 * computed on ACTUALLY PACKED batches (matching true runtime `canReplace` + `allowedPairs`!).
 */
export function compareVectorVsVectorlessCandidates(allMems = [], {
  vectorSelectorFn,
  packBatchesFn = null,
  maxItemsPerBatch = 60,
  precomputedVectorCpuMs = null,
  vectorOpts = {},
  vectorlessOpts = {},
  actualCommittedOps = null,
} = {}) {
  const tVec0 = performance.now();
  const vecSel = typeof vectorSelectorFn === "function"
    ? vectorSelectorFn(allMems, vectorOpts)
    : { junkItems: [], clusters: [], unembeddedItems: [], totalCandidates: 0 };
  const measuredVecMs = Number((performance.now() - tVec0).toFixed(3));
  const vectorCpuMs = Number.isFinite(precomputedVectorCpuMs) ? Number(precomputedVectorCpuMs.toFixed(3)) : measuredVecMs;

  const tVl0 = performance.now();
  const vlSel = selectVectorlessWeeklyAuditCandidates(allMems, vectorlessOpts);
  const vlPlan = packVectorlessAuditPlan(vlSel, maxItemsPerBatch);
  const vectorlessCpuMs = Number((performance.now() - tVl0).toFixed(3));

  const collectIds = (sel) => {
    const ids = new Set();
    for (const r of sel?.junkItems || []) ids.add(Number(r.id));
    for (const c of sel?.clusters || []) {
      for (const r of c?.items || []) ids.add(Number(r.id));
    }
    for (const r of sel?.unembeddedItems || []) ids.add(Number(r.id));
    return ids;
  };

  // Level 1: candidateIdCoverage
  const vecIds = collectIds(vecSel);
  const vlIds = collectIds(vlSel);
  const bothIds = [...vecIds].filter(id => vlIds.has(id)).sort((a, b) => a - b);
  const vectorOnlyIds = [...vecIds].filter(id => !vlIds.has(id)).sort((a, b) => a - b);
  const vectorlessOnlyIds = [...vlIds].filter(id => !vecIds.has(id)).sort((a, b) => a - b);

  // Level 2 & Level 3: ACTUALLY PACKED batch pair & directed executable operation coverage!
  const vecBatches = typeof packBatchesFn === "function" ? packBatchesFn(vecSel, maxItemsPerBatch) : null;
  const vecDetails = vecBatches
    ? extractPackedBatchPairsAndEligibleOps(vecBatches)
    : extractCandidatePairsAndEligibleOps(vecSel, { requireDirectRelation: false });
  const vlDetails = extractPackedBatchPairsAndEligibleOps(vlPlan.batches);

  const missedPairs = [...vecDetails.pairs].filter(p => !vlDetails.pairs.has(p)).sort();
  const extraPairs = [...vlDetails.pairs].filter(p => !vecDetails.pairs.has(p)).sort();

  // R18-3: Strict verified duplicate-equivalence check!
  // A `supersede_dup:fromId->origKeepId` is equivalently covered ONLY if BOTH `fromId` and `origKeepId`
  // exist in `allMems`, share exact 7-field bucket, event identity, and canonical clauses, satisfy
  // `canDominateOrder(from, origKeep)`, AND `vlDetails.ops` contains a valid `supersede_dup:fromId->vlKeepId`
  // where `vlKeepId` ALSO exists in `allMems` with matching bucket/event/clauses and valid dominance!
  const rowById = new Map((Array.isArray(allMems) ? allMems : []).map((r) => [Number(r.id), r]));
  const vlDupKeepersByFrom = new Map();
  for (const op of vlDetails.ops.values()) {
    if (op.op !== "supersede_dup") continue;
    let list = vlDupKeepersByFrom.get(op.fromId);
    if (!list) { list = []; vlDupKeepersByFrom.set(op.fromId, list); }
    list.push(op.keepId);
  }
  const vecDupKeepersByFrom = new Map();
  for (const op of vecDetails.ops.values()) {
    if (op.op !== "supersede_dup") continue;
    let list = vecDupKeepersByFrom.get(op.fromId);
    if (!list) { list = []; vecDupKeepersByFrom.set(op.fromId, list); }
    list.push(op.keepId);
  }
  const sameValidDupPair = (fromRow, keepRow) => {
    if (!fromRow || !keepRow || Number(fromRow.id) === Number(keepRow.id)) return false;
    if (vectorlessBucketKey(fromRow) !== vectorlessBucketKey(keepRow)) return false;
    if (!areEventsAuditCompatible(fromRow, keepRow)) return false;
    if (!canDominateOrder(fromRow, keepRow)) return false;
    const cFrom = extractWholeClauses(fromRow.content).join("。");
    const cKeep = extractWholeClauses(keepRow.content).join("。");
    return Boolean(cFrom && cFrom === cKeep);
  };
  const isEquivalentDupCovered = (key, targetKeepersByFrom) => {
    const m = /^supersede_dup:(\d+)->(\d+)$/.exec(key);
    if (!m) return false;
    const fromId = Number(m[1]);
    const origKeepId = Number(m[2]);
    const fromRow = rowById.get(fromId);
    const origKeepRow = rowById.get(origKeepId);
    if (!sameValidDupPair(fromRow, origKeepRow)) return false;
    const altKeepIds = targetKeepersByFrom.get(fromId);
    if (!altKeepIds || altKeepIds.length === 0) return false;
    return altKeepIds.some((altId) => sameValidDupPair(fromRow, rowById.get(altId)));
  };
  const isOpCoveredByVl = (key) => {
    if (vlDetails.ops.has(key)) return true;
    return isEquivalentDupCovered(key, vlDupKeepersByFrom);
  };

  const exactMissedOps = [...vecDetails.ops.keys()].filter(k => !vlDetails.ops.has(k)).sort();
  const equivalentCoveredOps = exactMissedOps.filter(k => isEquivalentDupCovered(k, vlDupKeepersByFrom));
  const missedOps = [...vecDetails.ops.keys()].filter(k => !isOpCoveredByVl(k)).sort();
  const extraOps = [...vlDetails.ops.keys()].filter(k => {
    if (vecDetails.ops.has(k)) return false;
    if (isEquivalentDupCovered(k, vecDupKeepersByFrom)) return false;
    return true;
  }).sort();

  // Level 4: actualCommittedOperationCoverage
  let actualCommittedOperationCoverage = { evaluated: false, totalCommitted: 0, exactCoveredCount: 0, equivalentCoveredCount: 0, coveredCount: 0, missedCommittedOps: [], complete: null };
  if (Array.isArray(actualCommittedOps)) {
    const normKeys = actualCommittedOps.map(op =>
      typeof op === "string" ? op : `${op.op}:${Number(op.fromId)}->${Number(op.keepId || 0)}`,
    );
    let exactCoveredCount = 0;
    let equivalentCoveredCount = 0;
    const missedCommittedOps = [];
    for (const k of normKeys) {
      if (vlDetails.ops.has(k)) exactCoveredCount += 1;
      else if (isEquivalentDupCovered(k, vlDupKeepersByFrom)) equivalentCoveredCount += 1;
      else missedCommittedOps.push(k);
    }
    missedCommittedOps.sort();
    actualCommittedOperationCoverage = {
      evaluated: true,
      totalCommitted: normKeys.length,
      exactCoveredCount,
      equivalentCoveredCount,
      coveredCount: exactCoveredCount + equivalentCoveredCount,
      missedCommittedOps,
      complete: missedCommittedOps.length === 0,
    };
  }

  const commitVec = extractCommitEligibleIds(vecSel);
  const commitVl = extractCommitEligibleIds(vlSel);
  const missedCommitEligibleIds = [...commitVec].filter(id => !commitVl.has(id)).sort((a, b) => a - b);
  const extraCommitEligibleIds = [...commitVl].filter(id => !commitVec.has(id)).sort((a, b) => a - b);

  const estimatedBatchesVector = vecBatches ? vecBatches.length : null;
  const estimatedBatchesVectorless = vlPlan.batches.length;

  // R17-3: Explicit sub-flags + strict aggregate commitCoverageComplete incorporating
  // incompleteBuckets AND evaluated actualCommittedOperationCoverage!
  const candidateCoverageComplete = vectorOnlyIds.length === 0;
  const eligibleOperationCoverageComplete = missedOps.length === 0;
  const actualCommitCoverageEvaluated = Boolean(actualCommittedOperationCoverage.evaluated);
  const actualCommitCoverageComplete = actualCommittedOperationCoverage.complete;
  const commitCoverageComplete =
    missedCommitEligibleIds.length === 0
    && eligibleOperationCoverageComplete
    && !vlSel.budgetTruncated
    && vlPlan.uncoveredRelationCount === 0
    && vlPlan.incompleteBuckets.length === 0
    && (!actualCommitCoverageEvaluated || actualCommitCoverageComplete === true);

  return {
    poolSize: Array.isArray(allMems) ? allMems.length : 0,
    algoVersion: vlSel.algoVersion,
    policyVersion: vlSel.policyVersion,
    vectorCandidateCount: vecIds.size,
    vectorlessCandidateCount: vlIds.size,
    bothIds,
    vectorOnlyIds,
    vectorlessOnlyIds,
    vectorClusterCount: (vecSel.clusters || []).length,
    vectorUnembeddedDumpCount: (vecSel.unembeddedItems || []).length,
    vectorlessClusterCount: (vlSel.clusters || []).length,
    vectorlessReviewGroupCount: (vlSel.reviewGroups || []).length,
    vectorlessStructuralClusterCount: vlSel.structuralClusterCount || 0,
    vectorlessLexicalClusterCount: vlSel.lexicalClusterCount || 0,
    vectorlessSkippedUnchangedBuckets: vlSel.skippedUnchangedBuckets || 0,
    vectorlessPendingBucketCount: vlPlan.incompleteBuckets.length,
    vectorlessUncoveredRelations: vlPlan.uncoveredRelationCount,
    vectorlessUncoveredExecutableRelations: vlPlan.uncoveredExecutableRelationCount,
    vectorlessUncoveredAdvisoryRelations: vlPlan.uncoveredAdvisoryRelationCount,
    vectorlessBudgetTruncated: Boolean(vlSel.budgetTruncated),
    vectorlessRelationsBuilt: vlSel.totalRelationsBuilt || 0,
    commitEligibleVectorCount: commitVec.size,
    commitEligibleVectorlessCount: commitVl.size,
    missedCommitEligibleIds,
    extraCommitEligibleIds,
    coverageBasis: "packed_batches",
    candidateCoverageComplete,
    eligibleOperationCoverageComplete,
    actualCommitCoverageEvaluated,
    actualCommitCoverageComplete,
    exactOperationCoverage: {
      vectorCount: vecDetails.ops.size,
      exactCoveredCount: vecDetails.ops.size - exactMissedOps.length,
      missedExactOps: exactMissedOps,
      complete: exactMissedOps.length === 0,
    },
    equivalentDupCoverage: {
      equivalentCoveredCount: equivalentCoveredOps.length,
      equivalentCoveredOps,
      totalCoveredCount: vecDetails.ops.size - missedOps.length,
      missedOps,
      complete: missedOps.length === 0,
    },
    candidateIdCoverage: {
      vectorCount: vecIds.size,
      vectorlessCount: vlIds.size,
      bothCount: bothIds.length,
      vectorOnlyIds,
      vectorlessOnlyIds,
      complete: candidateCoverageComplete,
    },
    candidatePairCoverage: {
      vectorCount: vecDetails.pairs.size,
      vectorlessCount: vlDetails.pairs.size,
      missedPairs,
      extraPairs,
      complete: missedPairs.length === 0,
    },
    eligibleOperationCoverage: {
      vectorCount: vecDetails.ops.size,
      vectorlessCount: vlDetails.ops.size,
      missedOps,
      extraOps,
      complete: eligibleOperationCoverageComplete,
    },
    actualCommittedOperationCoverage,
    commitCoverageComplete,
    estimatedBatchesVector,
    estimatedBatchesVectorless,
    vectorCpuMs,
    vectorlessCpuMs,
  };
}

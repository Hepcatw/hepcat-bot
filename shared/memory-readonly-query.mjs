import {
  activeAccountId,
  memoryScopeAllowed,
  memoryUserAllowed,
  refreshMemoryAccess,
} from "./memory-access.mjs";
import { hasSensitiveSecret, parseValidityDateToMs, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";
import { checkInboundSafety, isBlockedUser } from "./safety-guard.mjs";
import {
  formatShanghaiIso,
  resolveStructuredTimeSpec,
} from "./shanghai-time.mjs";
import {
  extractSearchTokens,
  isFtsAvailable,
  searchFtsVisible,
  syncMemoryFtsForScopes,
} from "./memory-search-fts.mjs";
import { computeEventLifecycle } from "./memory-lifecycle.mjs";

const QQ_RE = /^[1-9]\d{4,14}$/;
export const MAX_TOOL_RESPONSE_BYTES = 6000;
const DATE_SCAN_CAP = 6000;

function fold(s) {
  return String(s || "").normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function wellFormedString(str) {
  const s = String(str ?? "");
  return typeof s.toWellFormed === "function" ? s.toWellFormed() : s;
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function sanitizeWellFormedDeep(val) {
  if (typeof val === "string") return wellFormedString(val);
  if (Array.isArray(val)) return val.map(sanitizeWellFormedDeep);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = sanitizeWellFormedDeep(v);
    }
    return out;
  }
  return val;
}

function clipChars(str, maxChars) {
  const s = wellFormedString(str);
  if (s.length <= maxChars) return { text: s, clipped: false };
  const chars = Array.from(s);
  if (chars.length <= maxChars) return { text: s, clipped: false };
  return { text: `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`, clipped: true };
}

function sanitizeHistoryEntries(rawHistory, maxChars = 160) {
  const arr = Array.isArray(rawHistory) ? rawHistory : [];
  const entries = [];
  let clipped = false;
  for (const entry of arr) {
    if (typeof entry === "string") {
      const sn = safeSnippetTracked(entry, maxChars);
      if (!sn.text) continue;
      if (sn.clipped) clipped = true;
      entries.push({ content: sn.text });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawText = typeof entry.content === "string"
      ? entry.content
      : (typeof entry.text === "string" ? entry.text : "");
    const sn = safeSnippetTracked(rawText, maxChars);
    if (!sn.text) continue;
    if (sn.clipped) clipped = true;
    const clean = { content: sn.text };
    if (Number.isFinite(Number(entry.at)) && Number(entry.at) > 0) {
      clean.at = Number(entry.at);
    }
    if (typeof entry.status === "string" && entry.status.trim()) {
      const stSn = safeSnippetTracked(entry.status, 32);
      if (stSn.text) {
        clean.status = stSn.text;
        if (stSn.clipped) clipped = true;
      }
    }
    entries.push(clean);
  }
  return { entries, clipped };
}

function isCurrentFactRow(row, nowMs = Date.now()) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.superseded_by) > 0 || Number(row.revocation_fence) > 0) {
    return false;
  }
  if (row.valid_until) {
    const end = parseValidityDateToMs(row.valid_until, nowMs, true);
    if (end && nowMs > end) return false;
  }
  if (row.valid_from) {
    const vf = parseValidityDateToMs(row.valid_from, nowMs, false);
    if (vf && vf > nowMs) return false;
  }
  return true;
}

function safeSnippetTracked(text, maxChars = 220) {
  const clean = stripLeadingMemoryTs(String(text || "")).replace(/\s+/g, " ").trim();
  if (!clean || hasSensitiveSecret(clean) || checkInboundSafety(clean).blocked) {
    return { text: "", clipped: false };
  }
  return clipChars(clean, maxChars);
}

function safeSnippet(text, maxChars = 220) {
  return safeSnippetTracked(text, maxChars).text;
}

function utf8JsonBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

function stripTimelineMeta(items) {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!item || typeof item !== "object" || !Object.hasOwn(item, "_prio")) return item;
    const { _prio, ...rest } = item;
    return rest;
  });
}

function dropLowestPriorityItem(arr, { protectEdges = false } = {}) {
  if (!Array.isArray(arr) || !arr.length) return false;
  if (arr.length === 1) {
    arr.pop();
    return true;
  }
  const hasPrio = arr.some(x => x && typeof x === "object" && Number.isFinite(x._prio));
  if (hasPrio) {
    let minPrio = Infinity;
    let victimIdx = -1;
    const start = protectEdges && arr.length > 2 ? 1 : 0;
    const end = protectEdges && arr.length > 2 ? arr.length - 1 : arr.length;
    for (let i = start; i < end; i++) {
      const p = Number(arr[i]?._prio ?? 1);
      if (p < minPrio || (p === minPrio && i > victimIdx)) {
        minPrio = p;
        victimIdx = i;
      }
    }
    if (victimIdx >= 0) {
      arr.splice(victimIdx, 1);
      return true;
    }
  }
  if (protectEdges && arr.length > 2) {
    arr.splice(Math.floor(arr.length / 2), 1);
    return true;
  }
  arr.pop();
  return true;
}

function mergeAdjacentBuckets(buckets, maxBuckets) {
  if (!Array.isArray(buckets) || buckets.length <= maxBuckets) return buckets;
  const target = Math.max(1, Math.trunc(maxBuckets));
  const merged = buckets.map(b => ({ ...b }));
  while (merged.length > target) {
    let bestIdx = 0;
    let bestSum = Infinity;
    for (let i = 0; i + 1 < merged.length; i++) {
      const sum = (Number(merged[i].totalCount) || 0) + (Number(merged[i + 1].totalCount) || 0);
      if (sum < bestSum) {
        bestSum = sum;
        bestIdx = i;
      }
    }
    const a = merged[bestIdx];
    const b = merged[bestIdx + 1];
    merged.splice(bestIdx, 2, {
      startIso: a.startIso,
      endIso: b.endIso,
      totalCount: (Number(a.totalCount) || 0) + (Number(b.totalCount) || 0),
      sampledCount: (Number(a.sampledCount) || 0) + (Number(b.sampledCount) || 0),
      firstLogId: a.firstLogId,
      lastLogId: b.lastLogId,
    });
  }
  return merged;
}

function recountBucketSamples(buckets, timeline) {
  if (!Array.isArray(buckets) || !buckets.length) return buckets;
  const items = Array.isArray(timeline) ? timeline : [];
  for (const b of buckets) {
    delete b.startMs;
    delete b.endMs;
    b.sampledCount = 0;
  }
  if (buckets.length === 1) {
    buckets[0].sampledCount = items.length;
    return buckets;
  }
  for (const item of items) {
    const iso = typeof item?.atIso === "string" ? item.atIso : "";
    const id = Number(item?.id);
    let matched = -1;
    if (iso) {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        const inStart = !b.startIso || iso >= b.startIso;
        const inEnd = !b.endIso || (i === buckets.length - 1 ? iso <= b.endIso : iso < b.endIso);
        if (inStart && inEnd) { matched = i; break; }
      }
    }
    if (matched < 0 && Number.isFinite(id)) {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (Number.isFinite(b.firstLogId) && Number.isFinite(b.lastLogId) && id >= b.firstLogId && id <= b.lastLogId) {
          matched = i;
          break;
        }
      }
    }
    if (matched < 0) matched = buckets.length - 1;
    buckets[matched].sampledCount += 1;
  }
  return buckets;
}

function buildDateCoverageNote(cov) {
  const scanned = Number(cov.scannedVisibleMessages ?? cov.totalVisibleMessages ?? 0);
  const shown = Number(cov.sampledMessages ?? 0);
  const cursorHint = cov.nextAfterCreatedAt > 0
    ? `afterCreatedAt=${cov.nextAfterCreatedAt}, afterLogId=${cov.nextAfterLogId}, snapshotMaxLogId=${cov.snapshotMaxLogId}`
    : `afterLogId=${cov.nextAfterLogId}`;

  if (cov.isContinuationPage) {
    if (cov.scanTruncated) {
      return `续页扫描再次触及 ${DATE_SCAN_CAP} 条上限，本页基于当前分片 ${scanned} 条返回 ${shown} 条，可用 ${cursorHint} 继续翻页（非完整时间段）。`;
    }
    if (cov.pageFullCoverage) {
      return `本页返回剩余 ${shown} 条可见消息，已到达快照末尾；此前页面包含抽样或分片，不能视为已阅读完整时间段。`;
    }
    return `续页当前分片有 ${scanned} 条可见消息，返回 ${shown} 条，已到达快照末尾但不能视为已阅读完整时间段。`;
  }
  if (cov.scanTruncated) {
    return `该时间段超过 ${DATE_SCAN_CAP} 条扫描上限，当前仅基于前 ${scanned} 条可见消息返回 ${shown} 条，可用 ${cursorHint} 继续翻页。`;
  }
  if (cov.fullCoverage) {
    return cov.textTruncated
      ? `已返回该时间段全部 ${shown} 条可见消息（部分较长正文已缩略）。`
      : "已返回该时间段全部可见消息。";
  }
  if (cov.budgetTrimmed) {
    return `受 ${MAX_TOOL_RESPONSE_BYTES} 字节上限限制，该时间段 ${scanned} 条可见消息中当前返回 ${shown} 条，切勿宣称已读完全部细节；可缩小 timeSpec 查看完整原文。`;
  }
  return `该时间段共有 ${scanned} 条可见消息，当前返回 ${shown} 条线程与低频保护抽样，切勿宣称已读完全部细节；可缩小 timeSpec 查看完整原文。`;
}

/**
 * Enforces a strict UTF-8 JSON byte cap across ALL return paths of ALL 4 read-only memory tools
 * (including early returns: not_found, ambiguous, identity, error) so responses always stay inline
 * while keeping valid structured JSON, honest coverage/truncation flags, and consistent bucket counts.
 */
export function enforceToolPayloadBudget(toolName, payload, { maxBytes = MAX_TOOL_RESPONSE_BYTES, rawAllLogs = null } = {}) {
  if (!payload || typeof payload !== "object") return payload;
  const limit = Math.max(1024, Math.trunc(Number(maxBytes) || MAX_TOOL_RESPONSE_BYTES));
  const stripInternal = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    if (Array.isArray(obj.timeline) && obj.timeline.some(x => x && Object.hasOwn(x, "_prio"))) {
      return { ...obj, timeline: stripTimelineMeta(obj.timeline) };
    }
    return obj;
  };
  const fast = stripInternal(payload);
  const fastJson = JSON.stringify(fast);
  if (Buffer.byteLength(fastJson, "utf8") <= limit) {
    if (!LONE_SURROGATE_RE.test(fastJson)) return fast;
    const cleaned = sanitizeWellFormedDeep(fast);
    if (utf8JsonBytes(cleaned) <= limit) return cleaned;
  }

  const out = sanitizeWellFormedDeep(structuredClone(payload));
  const dropped = {};
  let bucketCap = 6;
  const recordDrop = (key, count = 1) => {
    if (count > 0) dropped[key] = (dropped[key] || 0) + count;
  };
  const markTextTruncated = () => {
    out.textTruncated = true;
    if (out.coverage && typeof out.coverage === "object") out.coverage.textTruncated = true;
  };
  const syncMeta = ({ compactNote = false } = {}) => {
    out.budgetTrimmed = true;
    if (out.coverage && typeof out.coverage === "object") {
      out.coverage.budgetTrimmed = true;
      if (Array.isArray(out.timeline)) {
        out.coverage.sampledMessages = out.timeline.length;
        const scannedTotal = Number(out.coverage.scannedVisibleMessages ?? out.coverage.totalVisibleMessages ?? out.timeline.length);
        const pageFull = Boolean(
          !out.coverage.scanTruncated &&
          !(dropped.timeline > 0) &&
          out.timeline.length >= scannedTotal,
        );
        out.coverage.pageFullCoverage = pageFull;
        out.coverage.fullCoverage = Boolean(!out.coverage.isContinuationPage && pageFull);
        if (Array.isArray(rawAllLogs) && rawAllLogs.length && Array.isArray(out.coverage.timeBuckets) && out.coverage.timeBuckets.length > 0) {
          out.coverage.timeBuckets = buildBuckets(rawAllLogs, out.timeline, bucketCap);
        } else if (Array.isArray(out.coverage.timeBuckets) && out.coverage.timeBuckets.length > 0) {
          out.coverage.timeBuckets = mergeAdjacentBuckets(out.coverage.timeBuckets, bucketCap);
          recountBucketSamples(out.coverage.timeBuckets, out.timeline);
        }
      }
      if (Object.keys(dropped).length) out.coverage.dropped = { ...dropped };
      out.coverage.note = compactNote
        ? (out.coverage.isContinuationPage
          ? `续页返回 ${out.coverage.sampledMessages}/${Number(out.coverage.scannedVisibleMessages ?? out.coverage.totalVisibleMessages ?? out.coverage.sampledMessages)} 条，不代表已读完全部时间段。`
          : out.coverage.fullCoverage
          ? `已返回全部 ${out.coverage.sampledMessages} 条（正文已缩略）。`
          : `受字节上限限制仅返回 ${out.coverage.sampledMessages}/${Number(out.coverage.scannedVisibleMessages ?? out.coverage.totalVisibleMessages ?? out.coverage.sampledMessages)} 条，非完整记录。`)
        : buildDateCoverageNote(out.coverage);
    } else if (Object.keys(dropped).length) {
      out.dropped = { ...dropped };
    }
  };
  const exportClean = (opts) => {
    syncMeta(opts);
    return stripInternal(out);
  };
  const fits = (opts) => utf8JsonBytes(exportClean(opts)) <= limit;
  const clipListField = (arr, field, maxChars, markItemTrunc = false) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item[field] !== "string") continue;
      const c = clipChars(item[field], maxChars);
      if (c.clipped) {
        item[field] = c.text;
        if (markItemTrunc) item.textTruncated = true;
        markTextTruncated();
      }
    }
  };
  const clipStringArray = (arr, maxChars) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] !== "string") continue;
      const c = clipChars(arr[i], maxChars);
      if (c.clipped) {
        arr[i] = c.text;
        markTextTruncated();
      }
    }
  };
  const boundCommonMetadata = ({
    termCap = 48,
    tagCap = 32,
    birthdayCap = 32,
    nameCap = 40,
    slotCap = 48,
    personFieldCap = 80,
  } = {}) => {
    clipStringArray(out.topicTerms, termCap);
    if (out.person && typeof out.person === "object") {
      if (typeof out.person.birthday === "string") {
        const c = clipChars(out.person.birthday, birthdayCap);
        if (c.clipped) { out.person.birthday = c.text; markTextTruncated(); }
      }
      clipStringArray(out.person.tags, tagCap);
      for (const f of ["displayName", "roomName", "nickname", "alias", "relationship", "handle"]) {
        if (typeof out.person[f] === "string") {
          const c = clipChars(out.person[f], personFieldCap);
          if (c.clipped) { out.person[f] = c.text; markTextTruncated(); }
        }
      }
    }
    clipListField(out.logs, "senderName", nameCap);
    if (Array.isArray(out.logs)) {
      for (const hit of out.logs) {
        if (Array.isArray(hit?.surroundingContext)) {
          clipListField(hit.surroundingContext, "senderName", nameCap);
        }
      }
    }
    clipListField(out.timeline, "senderName", nameCap);
    clipListField(out.coverage?.topSpeakers, "name", nameCap);
    clipListField(out.memories, "aboutName", nameCap);
    clipListField(out.episodes, "slot", slotCap);
  };

  syncMeta();

  // Handle early/non-standard shapes first (error, not_found, ambiguous, identity) without mutating their status!
  if (out.ok === false || out.status === "not_found" || out.status === "ambiguous" || out.purpose === "identity") {
    if (typeof out.personRef === "string") {
      const c = clipChars(out.personRef, 120);
      if (c.clipped) { out.personRef = c.text; markTextTruncated(); }
    }
    if (typeof out.hint === "string") {
      const c = clipChars(out.hint, 200);
      if (c.clipped) { out.hint = c.text; markTextTruncated(); }
    }
    if (typeof out.note === "string") {
      const c = clipChars(out.note, 140);
      if (c.clipped) { out.note = c.text; markTextTruncated(); }
    }
    if (Array.isArray(out.candidates)) {
      for (const f of ["displayName", "roomName", "nickname"]) clipListField(out.candidates, f, 48);
      while (out.candidates.length > 2 && !fits()) {
        out.candidates.pop();
        recordDrop("candidates", 1);
      }
    }
    boundCommonMetadata();
    if (fits()) return exportClean();
  }

  // Stage 1: compact verbose fields first without dropping primary evidence IDs.
  boundCommonMetadata();
  if (fits()) return exportClean();

  if (toolName === "memory_query_by_date") {
    bucketCap = 6;
    if (Array.isArray(out.coverage?.topSpeakers) && out.coverage.topSpeakers.length > 5) {
      recordDrop("topSpeakers", out.coverage.topSpeakers.length - 5);
      out.coverage.topSpeakers = out.coverage.topSpeakers.slice(0, 5);
    }
    clipListField(out.timeline, "text", 72);
    clipListField(out.memories, "content", 110);
    clipListField(out.episodes, "value", 64);
    if (fits()) return exportClean();

    bucketCap = 4;
    if (Array.isArray(out.episodes) && out.episodes.length > 4) {
      recordDrop("episodes", out.episodes.length - 4);
      out.episodes = out.episodes.slice(-4);
    }
    if (fits({ compactNote: true })) return exportClean({ compactNote: true });
  } else if (toolName === "memory_query_event") {
    if (Array.isArray(out.logs)) {
      out.logs.forEach((hit, idx) => {
        if (!Array.isArray(hit.surroundingContext)) return;
        if (idx >= 3) {
          delete hit.surroundingContext;
        } else {
          hit.surroundingContext = hit.surroundingContext.slice(0, 2);
          clipListField(hit.surroundingContext, "text", 80);
        }
      });
    }
    if (Array.isArray(out.memories)) {
      for (const m of out.memories) {
        if (Array.isArray(m.history)) {
          if (m.history.length > 2) {
            m.history = m.history.slice(-2);
            markTextTruncated();
          }
          clipListField(m.history, "content", 120);
        }
      }
    }
    clipListField(out.logs, "text", 140);
    clipListField(out.memories, "content", 150);
    clipListField(out.episodes, "value", 80);
    if (fits()) return exportClean();

    if (Array.isArray(out.logs)) {
      for (const hit of out.logs) delete hit.surroundingContext;
    }
    if (Array.isArray(out.memories)) {
      for (const m of out.memories) delete m.history;
    }
    if (Array.isArray(out.episodes) && out.episodes.length > 4) {
      recordDrop("episodes", out.episodes.length - 4);
      out.episodes = out.episodes.slice(0, 4);
    }
    if (fits()) return exportClean();
  } else if (toolName === "memory_query_person") {
    if (typeof out.wikiCard === "string" && out.wikiCard) {
      const c = clipChars(out.wikiCard, 700);
      if (c.clipped) { out.wikiCard = c.text; markTextTruncated(); }
    }
    clipListField(out.recentMessages, "text", 110);
    clipListField(out.memories, "content", 140);
    clipListField(out.relations, "quote", 60);
    if (fits()) return exportClean();

    if (typeof out.wikiCard === "string" && out.wikiCard) {
      const c = clipChars(out.wikiCard, 420);
      if (c.clipped) { out.wikiCard = c.text; markTextTruncated(); }
    }
    if (Array.isArray(out.person?.tags) && out.person.tags.length > 12) {
      recordDrop("tags", out.person.tags.length - 12);
      out.person.tags = out.person.tags.slice(0, 12);
    }
    if (Array.isArray(out.relations) && out.relations.length > 6) {
      recordDrop("relations", out.relations.length - 6);
      out.relations = out.relations.slice(0, 6);
    }
    if (Array.isArray(out.recentMessages) && out.recentMessages.length > 8) {
      recordDrop("recentMessages", out.recentMessages.length - 8);
      out.recentMessages = out.recentMessages.slice(-8);
    }
    if (fits()) return exportClean();
  } else if (toolName === "memory_query_evidence") {
    clipListField(out.logs, "text", 180, true);
    clipListField(out.memories, "content", 180, true);
    if (fits()) return exportClean();

    clipListField(out.logs, "text", 110, true);
    clipListField(out.memories, "content", 110, true);
    if (fits()) return exportClean();
  }

  // Stage 2: iteratively drop lowest-priority items until within UTF-8 hard cap.
  // For queryByDate, merge buckets down to 2 before dropping timeline items, keeping full-window span!
  if (toolName === "memory_query_by_date" && !fits({ compactNote: true })) {
    bucketCap = 2;
    if (fits({ compactNote: true })) return exportClean({ compactNote: true });
  }
  const shrinkPlan =
    toolName === "memory_query_by_date"
      ? [
          { get: () => out.episodes, key: "episodes", min: 0 },
          { get: () => out.timeline, key: "timeline", min: 4, protectEdges: true },
          { get: () => out.memories, key: "memories", min: 3 },
          { get: () => out.timeline, key: "timeline", min: 1, protectEdges: true },
          { get: () => out.memories, key: "memories", min: 0 },
          { get: () => out.coverage?.topSpeakers, key: "topSpeakers", min: 0 },
          { get: () => out.coverage?.timeBuckets, key: "timeBuckets", min: 0 },
          { get: () => out.timeline, key: "timeline", min: 0 },
        ]
      : toolName === "memory_query_event"
      ? [
          { get: () => out.episodes, key: "episodes", min: 0 },
          { get: () => out.logs, key: "logs", min: 3 },
          { get: () => out.memories, key: "memories", min: 3 },
          { get: () => out.logs, key: "logs", min: 1 },
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.logs, key: "logs", min: 0 },
          { get: () => out.memories, key: "memories", min: 0 },
        ]
      : toolName === "memory_query_person"
      ? [
          { get: () => out.relations, key: "relations", min: 0 },
          { get: () => out.recentMessages, key: "recentMessages", min: 2 },
          { get: () => out.memories, key: "memories", min: 4 },
          { get: () => out.recentMessages, key: "recentMessages", min: 0 },
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.memories, key: "memories", min: 0 },
        ]
      : [
          { get: () => out.logs, key: "logs", min: 1 },
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.logs, key: "logs", min: 0 },
          { get: () => out.memories, key: "memories", min: 0 },
        ];

  const useCompactNote = toolName === "memory_query_by_date";
  for (let step = 0; step < 300 && !fits({ compactNote: useCompactNote }); step++) {
    let shrank = false;
    for (const rule of shrinkPlan) {
      const arr = rule.get();
      if (Array.isArray(arr) && arr.length > rule.min) {
        dropLowestPriorityItem(arr, { protectEdges: Boolean(rule.protectEdges) });
        recordDrop(rule.key, 1);
        shrank = true;
        break;
      }
    }
    if (!shrank) break;
  }
  if (fits({ compactNote: useCompactNote })) return exportClean({ compactNote: useCompactNote });

  // Stage 3: tight string floor for adversarial long single fields.
  for (const cap of [90, 60, 40, 24]) {
    if (typeof out.personRef === "string" && out.personRef) {
      const c = clipChars(out.personRef, cap);
      if (c.clipped) { out.personRef = c.text; markTextTruncated(); }
    }
    if (typeof out.wikiCard === "string" && out.wikiCard) {
      const c = clipChars(out.wikiCard, cap);
      if (c.clipped) { out.wikiCard = c.text; markTextTruncated(); }
    }
    if (typeof out.note === "string" && out.note) out.note = clipChars(out.note, cap).text;
    boundCommonMetadata({
      termCap: Math.min(48, cap),
      tagCap: Math.min(32, cap),
      birthdayCap: Math.min(32, cap),
      nameCap: Math.min(40, cap),
      slotCap: Math.min(48, cap),
      personFieldCap: cap,
    });
    if (Array.isArray(out.topicTerms) && out.topicTerms.length > 6 && cap <= 40) {
      recordDrop("topicTerms", out.topicTerms.length - 6);
      out.topicTerms = out.topicTerms.slice(0, 6);
    }
    if (out.person && typeof out.person === "object") {
      if (typeof out.person.impression === "string" && out.person.impression) {
        const c = clipChars(out.person.impression, cap);
        if (c.clipped) { out.person.impression = c.text; markTextTruncated(); }
      }
      if (Array.isArray(out.person.tags) && out.person.tags.length > 4) out.person.tags = out.person.tags.slice(0, 4);
    }
    clipListField(out.timeline, "text", cap);
    clipListField(out.timeline, "senderName", Math.min(24, cap));
    clipListField(out.memories, "content", cap);
    clipListField(out.logs, "text", cap);
    clipListField(out.recentMessages, "text", cap);
    clipListField(out.relations, "text", cap);
    clipListField(out.episodes, "value", cap);
    if (fits({ compactNote: useCompactNote })) return exportClean({ compactNote: useCompactNote });
  }

  return {
    ok: false,
    reason: "response_too_large",
    budgetTrimmed: true,
    ...(out.status ? { status: out.status } : {}),
    ...(Object.keys(dropped).length ? { dropped } : {}),
    note: "结果超出 6000 字节上限且无法在保真范围内压缩，请缩小查询范围或改查单条证据 ID。",
  };
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Validates server-injected turn context against live DB access state.
 * Never trusts model-supplied botId, scope, or requesterId.
 */
function verifyTurnContext(ctx) {
  if (!ctx || !ctx.db) return { ok: false, reason: "missing_context" };
  const db = ctx.db;
  refreshMemoryAccess(db);
  const liveBot = activeAccountId(db);
  const botId = String(ctx.botId || "").trim();
  if (!liveBot || !botId || liveBot !== botId) {
    return { ok: false, reason: "account_changed_or_unavailable" };
  }
  const chatKey = String(ctx.chatKey || "").trim();
  if (!chatKey || chatKey.endsWith(":work") || !memoryScopeAllowed(chatKey)) {
    return { ok: false, reason: "scope_not_allowed" };
  }
  const requesterId = String(ctx.requesterId || "").trim();
  const requesterIds = [...new Set([
    ...(Array.isArray(ctx.requesterIds) ? ctx.requesterIds : []),
    ...(requesterId ? [requesterId] : []),
  ].map(id => String(id || "").trim()).filter(Boolean))];
  for (const rid of requesterIds) {
    if (!memoryUserAllowed(rid) || isBlockedUser(rid)) {
      return { ok: false, reason: "requester_blocked" };
    }
  }
  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }
  const isGroup = chatKey.startsWith("group:");
  const isPrivate = chatKey.startsWith("private:");
  const ownerQQ = String(ctx.ownerQQ || "").trim();
  const isOwnerPrivate = Boolean(isPrivate && ownerQQ && chatKey === `private:${ownerQQ}`);
  const privatePeer = isPrivate ? chatKey.slice("private:".length) : "";

  let allowedScopes;
  if (Array.isArray(ctx.allowedScopes) && ctx.allowedScopes.length) {
    allowedScopes = ctx.allowedScopes.filter(s => memoryScopeAllowed(s));
    if (isGroup) {
      allowedScopes = allowedScopes.filter(s => s === chatKey);
    } else if (isPrivate && !isOwnerPrivate && privatePeer) {
      const allowedPrivate = new Set([chatKey, `user:${privatePeer}`]);
      allowedScopes = allowedScopes.filter(s => allowedPrivate.has(s));
    }
  } else if (isGroup) {
    allowedScopes = [chatKey];
  } else if (isOwnerPrivate && privatePeer) {
    allowedScopes = [chatKey, `user:${privatePeer}`, "global"];
  } else if (isPrivate && privatePeer) {
    allowedScopes = [chatKey, `user:${privatePeer}`];
  } else {
    allowedScopes = [chatKey];
  }
  if (!allowedScopes.length) {
    return { ok: false, reason: "scope_not_allowed" };
  }

  return {
    ok: true,
    db,
    botId,
    chatKey,
    isGroup,
    isPrivate,
    isOwnerPrivate,
    privatePeer,
    ownerQQ,
    requesterId,
    requesterIds,
    allowedScopes: [...new Set(allowedScopes)],
    nowMs: Number.isFinite(Number(ctx.nowMs)) ? Number(ctx.nowMs) : Date.now(),
  };
}

function isTargetAllowedInContext(v, uid) {
  const id = String(uid || "").trim();
  if (!QQ_RE.test(id)) return false;
  if (id === v.botId) return false;
  if (!memoryUserAllowed(id) || isBlockedUser(id)) return false;
  // Privacy rule: outside owner's private DM, NEVER disclose owner personal profile/memories.
  if (!v.isOwnerPrivate && v.ownerQQ && id === v.ownerQQ) return false;
  // In a non-owner private DM, only allow the DM peer themselves.
  if (v.isPrivate && !v.isOwnerPrivate && id !== v.privatePeer) return false;
  return true;
}

function isMemoryRowAllowedInContext(v, r) {
  if (!r) return false;
  const about = String(r.about_qq || "").trim();
  if (!v.isOwnerPrivate && v.ownerQQ && about === v.ownerQQ) return false;
  if (v.isPrivate && !v.isOwnerPrivate) {
    if (r.scope === "global" && about !== v.privatePeer) return false;
    if (about && about !== v.privatePeer) return false;
  }
  return true;
}

function hasOutsideScopeProvenance(v, uid, allowedScopeSet) {
  const scopes = [...allowedScopeSet];
  if (!scopes.length) return true;
  const sph = scopes.map(() => "?").join(",");
  const outsideMem = v.db.prepare(
    `SELECT 1 FROM memories WHERE bot_id=? AND about_qq=? AND scope NOT IN (${sph}) AND obsolete=0 LIMIT 1`,
  ).get(v.botId, String(uid), ...scopes);
  if (outsideMem) return true;
  const outsideLog = v.db.prepare(
    "SELECT 1 FROM chat_log WHERE bot_id=? AND sender_id=? AND chat_key<>? AND memory_visible!=0 LIMIT 1",
  ).get(v.botId, String(uid), v.chatKey);
  return Boolean(outsideLog);
}

/**
 * Resolves a personRef (QQ or name/alias/room card) strictly within visible rows of (botId, allowedScopes).
 * Returns { status: "resolved", userId, displayName } | { status: "ambiguous", candidates } | { status: "not_found" }.
 */
function resolveVisiblePerson(v, personRef) {
  const raw = String(personRef || "").trim();
  if (!raw) return { status: "not_found", candidates: [] };

  const { db, botId, chatKey, isGroup, isOwnerPrivate, allowedScopes } = v;
  const ph = allowedScopes.map(() => "?").join(",");

  // Collect visible person candidates in allowed scope(s)
  const candidates = new Map(); // uid -> { userId, names: Set, roomName, nickname, alias, relationship, hasProfile, hasFacts, inRoom }
  const ensure = (uid) => {
    const id = String(uid || "").trim();
    if (!isTargetAllowedInContext(v, id)) return null;
    if (!candidates.has(id)) {
      candidates.set(id, {
        userId: id,
        names: new Set(),
        roomName: "",
        roomFactName: "",
        nickname: "",
        alias: "",
        relationship: "",
        hasProfile: false,
        hasFacts: false,
        inRoom: false,
      });
    }
    return candidates.get(id);
  };

  // 1) Visible speakers in chat_log for current chatKey (or all visible logs if owner DM)
  const speakerSql = isOwnerPrivate
    ? `SELECT sender_id, sender_name FROM memory_chat_log WHERE bot_id=? AND is_bot=0 GROUP BY sender_id`
    : `SELECT sender_id,
              (SELECT l2.sender_name FROM memory_chat_log l2
               WHERE l2.chat_key=l.chat_key AND l2.bot_id=l.bot_id AND l2.sender_id=l.sender_id AND l2.is_bot=0
               ORDER BY l2.created_at DESC, l2.id DESC LIMIT 1) AS sender_name
       FROM memory_chat_log l
       WHERE l.chat_key=? AND l.bot_id=? AND l.is_bot=0
       GROUP BY l.sender_id`;
  const speakerRows = isOwnerPrivate
    ? db.prepare(speakerSql).all(botId)
    : db.prepare(speakerSql).all(chatKey, botId);
  for (const r of speakerRows) {
    const c = ensure(r.sender_id);
    if (!c) continue;
    c.inRoom = true;
    const rn = String(r.sender_name || "").trim();
    if (rn) {
      c.roomName = rn;
      c.names.add(rn);
      const base = rn.replace(/[（(][^）)]+[）)]$/u, "").trim();
      if (base) c.names.add(base);
    }
  }

  // 2) Visible active facts in allowedScopes
  const factPeople = db.prepare(`
    SELECT DISTINCT about_qq, about_name, subject
    FROM accessible_facts
    WHERE bot_id=? AND scope IN (${ph}) AND obsolete=0 AND about_qq<>'' AND source!='diary'
  `).all(botId, ...allowedScopes);
  for (const r of factPeople) {
    const c = ensure(r.about_qq);
    if (!c) continue;
    c.hasFacts = true;
    const aboutName = wellFormedString(r.about_name || "").trim();
    const subj = wellFormedString(r.subject || "").trim();
    if (aboutName) {
      c.names.add(aboutName);
      if (!c.roomFactName) c.roomFactName = aboutName;
    }
    if (subj) {
      c.names.add(subj);
      if (!c.roomFactName) c.roomFactName = subj;
    }
  }

  // 3) Enrich ONLY already-scoped visible candidates (or all accessible_profiles in owner DM) with accessible_profiles
  // In public groups, do NOT enrich with account-wide profile fields when the user has cross-room provenance.
  const profiles = db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=?").all(botId);
  const groupScopeSet = new Set([chatKey]);
  for (const p of profiles) {
    const uid = String(p.user_id || "").trim();
    if (!isOwnerPrivate && !candidates.has(uid)) {
      // In a non-owner DM, include the DM peer's own profile even if no chat_log yet
      if (!(v.isPrivate && uid === v.privatePeer)) continue;
    }
    const c = ensure(uid);
    if (!c) continue;
    c.hasProfile = true;
    if (isGroup && hasOutsideScopeProvenance(v, uid, groupScopeSet)) continue;
    if (p.nickname) { c.nickname = wellFormedString(p.nickname); c.names.add(c.nickname); }
    if (p.handle) c.names.add(wellFormedString(p.handle));
    if (p.relationship) c.relationship = wellFormedString(p.relationship);
    if (p.alias) {
      c.alias = wellFormedString(p.alias);
      for (const a of c.alias.split(/[,，、/|]/u)) {
        const clean = a.trim();
        if (clean) c.names.add(clean);
      }
    }
  }

  // Direct QQ match
  const qqMatch = raw.match(/^(?:@)?(\d{5,15})$/);
  if (qqMatch) {
    const uid = qqMatch[1];
    if (!isTargetAllowedInContext(v, uid)) return { status: "not_found", candidates: [] };
    const found = candidates.get(uid);
    if (!found) return { status: "not_found", candidates: [] };
    return {
      status: "resolved",
      userId: found.userId,
      displayName: found.roomName || found.nickname || found.userId,
      candidate: found,
    };
  }

  // Exact folded name/alias match first, then substring containment fallback (with ambiguity guard)
  const needle = fold(raw);
  const exactMatches = [];
  const partialMatches = [];
  for (const c of candidates.values()) {
    const foldedNames = [...c.names].map(fold).filter(Boolean);
    if (foldedNames.includes(needle)) {
      exactMatches.push(c);
    } else if (needle.length >= 2 && foldedNames.some(n => n.includes(needle) || (n.length >= 2 && needle.includes(n)))) {
      partialMatches.push(c);
    }
  }

  const hits = exactMatches.length ? exactMatches : partialMatches;
  if (!hits.length) return { status: "not_found", candidates: [] };
  if (hits.length === 1) {
    const c = hits[0];
    return {
      status: "resolved",
      userId: c.userId,
      displayName: c.roomName || c.nickname || c.userId,
      candidate: c,
    };
  }
  return {
    status: "ambiguous",
    candidates: hits.slice(0, 8).map(c => ({
      userId: c.userId,
      displayName: c.roomName || c.nickname || c.userId,
      roomName: c.roomName || "",
      nickname: c.nickname || "",
    })),
  };
}

/**
 * Checks whether an account-level user_profiles.wiki_card is safe to disclose inside the current scope.
 * Prevents cross-group / private-to-group Wiki card leakage (Codex Trap #3).
 */
function resolveScopedWikiCard(v, profileRow) {
  if (!profileRow || !String(profileRow.wiki_card || "").trim()) {
    return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "empty" };
  }
  const cardSn = safeSnippetTracked(profileRow.wiki_card, 1200);
  const card = cardSn.text;
  if (!card) return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "filtered" };
  const updatedAt = Number(profileRow.wiki_updated_at) || 0;

  // Owner private DM may view compiled cards across scopes.
  // Non-owner private DMs MUST still verify wiki_sources_json against allowedScopes so cross-group cards never leak!
  if (v.isOwnerPrivate) {
    return { wikiCard: card, wikiUpdatedAt: updatedAt, wikiCardScoped: true, textTruncated: cardSn.clipped, reason: "owner_private_scope" };
  }

  // In public groups and non-owner private DMs: verify EVERY source in wiki_sources_json belongs strictly to
  // allowed target scope(s), is owned by this user, and is currently valid (not obsolete/superseded/fenced/expired).
  const targetScopes = v.isGroup ? new Set([v.chatKey]) : new Set(v.allowedScopes);
  const sources = parseJsonSafe(profileRow.wiki_sources_json, []);
  if (Array.isArray(sources) && sources.length > 0) {
    const validIds = sources.map(s => Number(s?.id)).filter(id => Number.isInteger(id) && id > 0);
    if (!validIds.length || validIds.length !== sources.length) {
      return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "unverified_sources" };
    }
    const uniqueSourceIds = [...new Set(validIds)];
    const ph = uniqueSourceIds.map(() => "?").join(",");
    const rows = v.db.prepare(
      `SELECT id, scope, about_qq, speaker_qq, obsolete, superseded_by, revocation_fence, valid_from, valid_until
       FROM memories WHERE bot_id=? AND id IN (${ph})`,
    ).all(v.botId, ...uniqueSourceIds);
    const targetUid = String(profileRow.user_id || "").trim();
    const allInScope = rows.length === uniqueSourceIds.length && rows.every(r =>
      targetScopes.has(r.scope) &&
      String(r.about_qq || "").trim() === targetUid &&
      Number(r.obsolete) === 0 &&
      Number(r.superseded_by) === 0 &&
      Number(r.revocation_fence) === 0 &&
      isCurrentFactRow(r, v.nowMs) &&
      memoryScopeAllowed(r.scope) &&
      memoryUserAllowed(r.speaker_qq) &&
      isMemoryRowAllowedInContext(v, r),
    );
    if (allInScope) {
      return {
        wikiCard: card,
        wikiUpdatedAt: updatedAt,
        wikiCardScoped: true,
        textTruncated: cardSn.clipped,
        reason: v.isGroup ? "verified_group_sources" : "verified_private_sources",
      };
    }
    return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "cross_scope_sources_withheld" };
  }

  // Legacy card without wiki_sources_json: ONLY allow if user has ZERO active memories/logs outside target scope(s)
  // for this bot account (fail-closed otherwise).
  if (!hasOutsideScopeProvenance(v, String(profileRow.user_id), targetScopes)) {
    return { wikiCard: card, wikiUpdatedAt: updatedAt, wikiCardScoped: true, textTruncated: cardSn.clipped, reason: "single_room_provenance" };
  }
  return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "mixed_room_provenance_withheld" };
}

/**
 * Tool 1: memory_query_person
 * Answers "总结一下 10000009" / "介绍一下 V" / "阿梨是谁".
 */
function queryPersonRaw(ctx, {
  personRef = "",
  purpose = "intro", // "identity" | "intro" | "topic"
  facets = [],
  maxRecent = 12,
} = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const cleanPurpose = ["identity", "intro", "topic"].includes(String(purpose || "").trim())
    ? String(purpose).trim()
    : "intro";

  const resolved = resolveVisiblePerson(v, personRef);
  if (resolved.status === "not_found") {
    return { ok: true, status: "not_found", personRef: String(personRef || "") };
  }
  if (resolved.status === "ambiguous") {
    return {
      ok: true,
      status: "ambiguous",
      personRef: String(personRef || ""),
      candidates: resolved.candidates,
      note: "群内存在多个重名或近名成员，请先向用户确认具体指哪一位，切勿猜测。",
    };
  }

  const uid = resolved.userId;
  const cand = resolved.candidate;
  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const profileRow = db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=? AND user_id=?").get(botId, uid) || null;
  const hasCrossRoomProvenance = isGroup && hasOutsideScopeProvenance(v, uid, new Set([chatKey]));

  const roomSafeDisplayName = wellFormedString(cand.roomName || cand.roomFactName || uid);
  const identity = hasCrossRoomProvenance
    ? {
        userId: uid,
        displayName: roomSafeDisplayName,
        roomName: wellFormedString(cand.roomName || ""),
      }
    : {
        userId: uid,
        displayName: wellFormedString(cand.roomName || profileRow?.nickname || uid),
        roomName: wellFormedString(cand.roomName || ""),
        nickname: wellFormedString(profileRow?.nickname || ""),
        alias: wellFormedString(profileRow?.alias || ""),
        relationship: wellFormedString(profileRow?.relationship || ""),
        handle: wellFormedString(profileRow?.handle || ""),
      };

  if (cleanPurpose === "identity") {
    return {
      ok: true,
      status: "resolved",
      purpose: "identity",
      person: identity,
    };
  }

  const ph = allowedScopes.map(() => "?").join(",");
  const memRows = db.prepare(`
    SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, status, tier, importance, source,
           said_at, created_at, valid_from, valid_until
    FROM accessible_facts
    WHERE bot_id=? AND about_qq=? AND scope IN (${ph}) AND obsolete=0 AND source!='diary'
    ORDER BY tier ASC, COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
    LIMIT 45
  `).all(botId, uid, ...allowedScopes);

  const facetTokens = (Array.isArray(facets) ? facets : [facets])
    .flatMap(f => extractSearchTokens(f));

  let textTruncated = false;
  const memories = [];
  for (const r of memRows) {
    if (!isMemoryRowAllowedInContext(v, r)) continue;
    const contentSn = safeSnippetTracked(r.content, 200);
    const content = contentSn.text;
    if (!content) continue;
    if (contentSn.clipped) textTruncated = true;
    const saidAt = Number(r.said_at || r.created_at) || 0;
    const item = {
      id: r.id,
      scope: r.scope,
      content,
      status: r.status || "fact",
      tier: Number(r.tier) || 0,
      saidAt,
      saidAtIso: saidAt ? formatShanghaiIso(saidAt) : "",
      ...(r.valid_from ? { validFrom: r.valid_from } : {}),
      ...(r.valid_until ? { validUntil: r.valid_until } : {}),
    };
    if (facetTokens.length) {
      const hay = fold(content);
      item._facetHits = facetTokens.filter(t => hay.includes(t)).length;
    }
    memories.push(item);
  }
  if (cleanPurpose === "topic" && facetTokens.length) {
    memories.sort((a, b) => (b._facetHits || 0) - (a._facetHits || 0) || b.saidAt - a.saidAt);
  }
  const cleanMemories = memories.slice(0, 28).map(({ _facetHits, ...rest }) => rest);

  // Scoped wiki card (with anti-cross-group leak protection)
  const wikiInfo = resolveScopedWikiCard(v, profileRow);
  if (wikiInfo.textTruncated) textTruncated = true;

  // Visible relations in allowed scopes (excluding owner endpoints in public group)
  const relRows = db.prepare(`
    SELECT id, chat_key, subj_qq, subj_name, pred, obj_qq, obj_name, quote, created_at
    FROM accessible_relations
    WHERE bot_id=? AND obsolete=0 AND (subj_qq=? OR obj_qq=?)
      AND (chat_key IN (${ph})${v.isOwnerPrivate ? " OR chat_key=''" : ""})
    ORDER BY id DESC LIMIT 20
  `).all(botId, uid, uid, ...allowedScopes);
  const relations = [];
  for (const r of relRows) {
    if (!v.isOwnerPrivate && v.ownerQQ && (String(r.subj_qq || "") === v.ownerQQ || String(r.obj_qq || "") === v.ownerQQ)) continue;
    if (v.isPrivate && !v.isOwnerPrivate) {
      const subj = String(r.subj_qq || "").trim();
      const obj = String(r.obj_qq || "").trim();
      if (subj && subj !== v.privatePeer) continue;
      if (obj && obj !== v.privatePeer) continue;
    }
    const textSn = safeSnippetTracked(`${r.subj_name} ${r.pred} ${r.obj_name}`, 120);
    if (!textSn.text) continue;
    if (textSn.clipped) textTruncated = true;
    const quoteSn = safeSnippetTracked(r.quote, 90);
    if (quoteSn.clipped) textTruncated = true;
    relations.push({ id: r.id, text: textSn.text, ...(quoteSn.text ? { quote: quoteSn.text } : {}) });
  }

  // Recent visible substantive messages in this scope (prioritizing post-wiki / post-cursor updates)
  const safeMaxRecent = Math.max(0, Math.min(25, Number(maxRecent) || 12));
  const recentLogs = [];
  if (safeMaxRecent > 0) {
    const afterTs = wikiInfo.wikiCardScoped && wikiInfo.wikiUpdatedAt > 0 ? wikiInfo.wikiUpdatedAt : 0;
    const logSql = isGroup
      ? `SELECT id, sender_name, text, created_at, reply_to_id FROM memory_chat_log
         WHERE bot_id=? AND chat_key=? AND sender_id=? AND is_bot=0
         ORDER BY created_at DESC, id DESC LIMIT ?`
      : `SELECT id, chat_key, sender_name, text, created_at, reply_to_id FROM memory_chat_log
         WHERE bot_id=? AND sender_id=? AND is_bot=0 ${v.isOwnerPrivate ? "" : "AND chat_key=? "}
         ORDER BY created_at DESC, id DESC LIMIT ?`;
    const logParams = isGroup
      ? [botId, chatKey, uid, safeMaxRecent * 3]
      : (v.isOwnerPrivate ? [botId, uid, safeMaxRecent * 3] : [botId, uid, chatKey, safeMaxRecent * 3]);
    const rawLogs = db.prepare(logSql).all(...logParams);
    for (const l of rawLogs) {
      const sn = safeSnippetTracked(l.text, 180);
      const text = sn.text;
      if (!text || text.length < 3 || text.startsWith("/")) continue;
      if (sn.clipped) textTruncated = true;
      recentLogs.push({
        id: l.id,
        saidAt: Number(l.created_at) || 0,
        saidAtIso: l.created_at ? formatShanghaiIso(Number(l.created_at)) : "",
        afterWiki: afterTs > 0 ? Number(l.created_at) > afterTs : undefined,
        text,
      });
      if (recentLogs.length >= safeMaxRecent) break;
    }
    recentLogs.reverse();
  }

  const totalLogsRow = db.prepare(
    v.isOwnerPrivate
      ? "SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM memory_chat_log WHERE bot_id=? AND sender_id=? AND is_bot=0"
      : "SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND sender_id=? AND is_bot=0",
  ).get(...(v.isOwnerPrivate ? [botId, uid] : [botId, chatKey, uid]));

  // Final revision recheck before returning
  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  const impSn = !isGroup && profileRow?.impression ? safeSnippetTracked(profileRow.impression, 200) : { text: "", clipped: false };
  if (impSn.clipped) textTruncated = true;
  const rawTags = hasCrossRoomProvenance ? [] : parseJsonSafe(profileRow?.tags_json, []);
  const cleanTags = Array.isArray(rawTags) ? rawTags.map(t => wellFormedString(t)).filter(Boolean) : [];

  return {
    ok: true,
    status: "resolved",
    purpose: cleanPurpose,
    ...(textTruncated ? { textTruncated: true } : {}),
    person: hasCrossRoomProvenance
      ? { ...identity }
      : {
          ...identity,
          ...(profileRow?.birthday ? { birthday: wellFormedString(profileRow.birthday) } : {}),
          tags: cleanTags,
          ...(impSn.text ? { impression: impSn.text } : {}),
        },
    wikiCard: wikiInfo.wikiCard,
    wikiUpdatedAtIso: wikiInfo.wikiUpdatedAt ? formatShanghaiIso(wikiInfo.wikiUpdatedAt) : "",
    wikiCardScoped: wikiInfo.wikiCardScoped,
    ...(wikiInfo.wikiCardScoped ? {} : { wikiCardNote: wikiInfo.reason }),
    memories: cleanMemories,
    relations,
    recentMessages: recentLogs,
    stats: {
      totalVisibleMemories: cleanMemories.length,
      totalVisibleLogsInScope: Number(totalLogsRow?.n) || 0,
      latestLogIso: totalLogsRow?.latest ? formatShanghaiIso(Number(totalLogsRow.latest)) : "",
    },
  };
}

export function queryPerson(ctx, args = {}) {
  return enforceToolPayloadBudget("memory_query_person", queryPersonRaw(ctx, args));
}

/**
 * Thread-aware sampler with dedicated quota for low-frequency / short-thread / un-replied messages
 * (Codex Round 4 Trap #2: never lets a 1,200-msg high-traffic burst drown out a 3-min decision or standalone note).
 */
function sampleTimelineLogs(rows, budget = 48) {
  const total = rows.length;
  if (total <= budget) {
    return {
      sampled: rows,
      fullCoverage: true,
      buckets: buildBuckets(rows, rows),
    };
  }

  // 1) Group into reply threads via message_id <-> reply_to_id
  const byMsgId = new Map();
  for (let i = 0; i < rows.length; i++) {
    const mid = String(rows[i].message_id || "").trim();
    if (mid) byMsgId.set(mid, i);
  }
  const parent = rows.map((_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  for (let i = 0; i < rows.length; i++) {
    const rto = String(rows[i].reply_to_id || "").trim();
    if (rto && byMsgId.has(rto)) {
      union(byMsgId.get(rto), i);
    }
  }

  const threads = new Map(); // rootIdx -> [idx...]
  for (let i = 0; i < rows.length; i++) {
    const root = find(i);
    if (!threads.has(root)) threads.set(root, []);
    threads.get(root).push(i);
  }

  // Speaker message frequency inside this window
  const speakerCount = new Map();
  for (const r of rows) {
    const sid = String(r.sender_id || "");
    speakerCount.set(sid, (speakerCount.get(sid) || 0) + 1);
  }

  const pickedIdx = new Map(); // idx -> priority (3=high-signal boundary/isolated/thread-end, 2=thread-start/gap, 1=filler)
  const addIdx = (idx, prio = 1) => {
    if (idx < 0 || idx >= rows.length) return;
    if (pickedIdx.has(idx)) {
      if (prio > pickedIdx.get(idx)) pickedIdx.set(idx, prio);
      return;
    }
    if (pickedIdx.size < budget) pickedIdx.set(idx, prio);
  };

  // Quota C (~15%): timeline boundary anchors (first 2, last 3, plus quiet-gap transition markers)
  const boundaryQuota = Math.max(4, Math.floor(budget * 0.15));
  addIdx(0, 3);
  addIdx(1, 2);
  addIdx(rows.length - 1, 3);
  addIdx(rows.length - 2, 2);
  addIdx(rows.length - 3, 2);

  // Detect quiet-gap transitions (topic shifts where gap >= 10 minutes)
  const gapTransitions = [];
  for (let i = 1; i < rows.length; i++) {
    const gap = (Number(rows[i].created_at) || 0) - (Number(rows[i - 1].created_at) || 0);
    if (gap >= 10 * 60_000) gapTransitions.push({ idx: i, gap });
  }
  gapTransitions.sort((a, b) => b.gap - a.gap);
  for (const g of gapTransitions) {
    if (pickedIdx.size >= boundaryQuota) break;
    addIdx(g.idx, 2);
  }

  // Quota B (~30%): DEDICATED quota for short threads (1-3 msgs), un-replied substantive messages,
  // and low-frequency speakers (so a 3-min isolated decision or single cancellation is NEVER drowned out!).
  const shortQuotaTarget = pickedIdx.size + Math.max(8, Math.floor(budget * 0.30));
  const isolatedCandidates = [];
  for (const [, indices] of threads.entries()) {
    if (indices.length > 3) continue;
    for (const idx of indices) {
      const r = rows[idx];
      if (r.is_bot) continue;
      const text = safeSnippet(r.text, 200);
      if (!text || text.length < 4) continue;
      const freq = speakerCount.get(String(r.sender_id)) || 1;
      // Score favors: low-frequency speaker, substantive length (10-140 chars), un-replied / short thread,
      // and isolated temporal neighborhood (messages sitting outside a massive same-minute spam burst).
      const prevGap = idx > 0 ? Math.max(0, Number(r.created_at) - Number(rows[idx - 1].created_at)) : 60_000;
      const nextGap = idx + 1 < rows.length ? Math.max(0, Number(rows[idx + 1].created_at) - Number(r.created_at)) : 60_000;
      const isolationBoost = Math.min(3, Math.log10(1 + (prevGap + nextGap) / 2000));
      const rarityBoost = 3 / Math.sqrt(freq);
      const lengthBoost = Math.min(2.5, text.length / 20);
      const score = rarityBoost + isolationBoost + lengthBoost + (indices.length === 1 ? 0.8 : 0.4);
      isolatedCandidates.push({ idx, score, ts: Number(r.created_at) || 0 });
    }
  }
  // Spread Quota B across time quartiles so one dense hour cannot eat all short-thread slots
  isolatedCandidates.sort((a, b) => b.score - a.score);
  const minTs = Number(rows[0].created_at) || 0;
  const span = Math.max(1, (Number(rows[rows.length - 1].created_at) || minTs) - minTs);
  const quartileCount = [0, 0, 0, 0];
  const maxPerQuartile = Math.max(3, Math.ceil((shortQuotaTarget - pickedIdx.size) / 3));
  for (const cand of isolatedCandidates) {
    if (pickedIdx.size >= shortQuotaTarget) break;
    const q = Math.min(3, Math.floor(((cand.ts - minTs) / span) * 4));
    if (quartileCount[q] >= maxPerQuartile) continue;
    quartileCount[q] += 1;
    addIdx(cand.idx, 3);
  }
  for (const cand of isolatedCandidates) {
    if (pickedIdx.size >= shortQuotaTarget) break;
    addIdx(cand.idx, 3);
  }

  // Quota A (remaining ~55%): major reply threads (start + conclusion) + burst-density timeline coverage
  const multiThreads = [...threads.values()]
    .filter(indices => indices.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const indices of multiThreads) {
    if (pickedIdx.size >= budget) break;
    addIdx(indices[0], 2); // thread start
    if (pickedIdx.size < budget) addIdx(indices[indices.length - 1], 3); // thread end / update / decision
    if (indices.length >= 5 && pickedIdx.size < budget) {
      addIdx(indices[Math.floor(indices.length / 2)], 2);
    }
  }

  // Fill any remaining budget evenly across uncovered temporal slices (preferring substantive non-bot rows)
  if (pickedIdx.size < budget) {
    const remainingSlots = budget - pickedIdx.size;
    const sliceSize = Math.max(1, Math.floor(rows.length / remainingSlots));
    for (let s = 0; s < rows.length && pickedIdx.size < budget; s += sliceSize) {
      const end = Math.min(rows.length, s + sliceSize);
      let best = -1;
      let bestLen = -1;
      for (let i = s; i < end; i++) {
        if (pickedIdx.has(i)) continue;
        const txt = safeSnippet(rows[i].text, 200);
        if (!txt) continue;
        const score = (rows[i].is_bot ? 0.5 : 1) * Math.min(80, txt.length);
        if (score > bestLen) { bestLen = score; best = i; }
      }
      if (best >= 0) addIdx(best, 1);
    }
  }

  const sortedIndices = [...pickedIdx.keys()].sort((a, b) => a - b);
  const sampled = sortedIndices.map(i => ({ ...rows[i], _prio: pickedIdx.get(i) || 1 }));
  return {
    sampled,
    fullCoverage: sampled.length >= total,
    buckets: buildBuckets(rows, sampled),
  };
}

function buildBuckets(allRows, sampledRows, maxBuckets = 6) {
  if (!allRows.length) return [];
  const sampledSet = new Set(sampledRows.map(r => r.id));
  const minTs = Number(allRows[0].created_at) || 0;
  const maxTs = Number(allRows[allRows.length - 1].created_at) || minTs;
  const span = Math.max(1, maxTs - minTs);
  const bucketCount = Math.min(Math.max(1, maxBuckets), Math.max(1, Math.ceil(allRows.length / 150)));
  const bucketMs = Math.max(60_000, Math.ceil(span / bucketCount));

  const map = new Map();
  for (const r of allRows) {
    const ts = Number(r.created_at) || minTs;
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ts - minTs) / bucketMs)));
    if (!map.has(idx)) {
      const bStart = minTs + idx * bucketMs;
      const startIso = formatShanghaiIso(bStart);
      const rawEnd = Math.min(maxTs + 1000, bStart + bucketMs);
      let endIso = formatShanghaiIso(rawEnd);
      if (endIso <= startIso) {
        // Ensure same-minute buckets display a non-zero [start, nextMinute) range.
        endIso = formatShanghaiIso((Math.floor(bStart / 60_000) + 1) * 60_000);
      }
      map.set(idx, {
        startIso,
        endIso,
        totalCount: 0,
        sampledCount: 0,
        firstLogId: r.id,
        lastLogId: r.id,
      });
    }
    const b = map.get(idx);
    b.totalCount += 1;
    if (sampledSet.has(r.id)) b.sampledCount += 1;
    b.lastLogId = r.id;
  }
  return mergeAdjacentBuckets([...map.values()], maxBuckets);
}

/**
 * Tool 2: memory_query_by_date
 * Answers "今天早上群里在聊什么" / "昨天发生了什么" / "12月29号说了什么".
 * Accepts ONLY structured numeric/enum timeSpec (zero natural-language regex!).
 */
function queryByDateRaw(ctx, {
  timeSpec = null,
  personRef = "",
  budget = undefined,
  limit = undefined,
  maxLogId = 0,
  snapshotMaxLogId = 0,
  afterLogId = 0,
  afterCreatedAt = 0,
} = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const resolvedTime = resolveStructuredTimeSpec(timeSpec, v.nowMs);
  if (!resolvedTime.ok) {
    return {
      ok: false,
      reason: resolvedTime.reason,
      hint: "timeSpec must be a non-empty structured object with one form: { date: 'YYYY-MM-DD', dayPart? }, { year, month, day, dayPart? }, { unit: 'day'|'week'|'month', offset, weekday?, dayPart? }, or { startMs, endMs }",
    };
  }

  let personFilter = null;
  if (personRef) {
    const rp = resolveVisiblePerson(v, personRef);
    if (rp.status === "ambiguous") {
      return { ok: true, status: "ambiguous", candidates: rp.candidates };
    }
    if (rp.status === "not_found") {
      return { ok: true, status: "not_found", personRef };
    }
    personFilter = rp.userId;
  }

  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const { startMs, endMs, dayKey, endDayKey } = resolvedTime;
  const ph = allowedScopes.map(() => "?").join(",");

  // Snapshot boundary for stable pagination
  const snapshotRow = db.prepare(
    "SELECT COALESCE(MAX(id), 0) AS maxId FROM memory_chat_log WHERE bot_id=? AND chat_key=?",
  ).get(botId, chatKey);
  const liveMaxId = Number(snapshotRow?.maxId) || 0;
  const reqCeiling = Number(snapshotMaxLogId) > 0 ? Number(snapshotMaxLogId) : (Number(maxLogId) > 0 ? Number(maxLogId) : 0);
  const ceilingId = reqCeiling > 0 ? Math.min(reqCeiling, liveMaxId) : liveMaxId;
  const floorId = Math.max(0, Math.trunc(Number(afterLogId) || 0));
  const rawAfterTs = Number(afterCreatedAt);
  let cursorCreatedAt = Number.isSafeInteger(rawAfterTs) && rawAfterTs > 0 ? rawAfterTs : 0;
  if (!cursorCreatedAt && floorId > 0) {
    const anchorRow = db.prepare(
      "SELECT created_at FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id=?",
    ).get(botId, chatKey, floorId);
    const ts = Number(anchorRow?.created_at) || 0;
    if (ts >= startMs && ts < endMs) cursorCreatedAt = ts;
  }

  // Layer 1: active memories said in [startMs, endMs) OR scheduled/valid overlapping [dayKey, endDayKey]
  const memClauses = [
    "bot_id = ?",
    `scope IN (${ph})`,
    "obsolete = 0",
    "source != 'diary'",
    `((COALESCE(NULLIF(said_at, 0), created_at) >= ? AND COALESCE(NULLIF(said_at, 0), created_at) < ?)
      OR (valid_from <> '' AND valid_from <= ? AND (valid_until = '' OR valid_until >= ?))
      OR (valid_until <> '' AND valid_until >= ? AND valid_until <= ?))`,
  ];
  const memParams = [botId, ...allowedScopes, startMs, endMs, endDayKey, dayKey, dayKey, endDayKey];
  if (personFilter) {
    memClauses.push("(about_qq = ? OR speaker_qq = ?)");
    memParams.push(personFilter, personFilter);
  }
  if (!v.isOwnerPrivate && v.ownerQQ) {
    memClauses.push("about_qq != ?");
    memParams.push(v.ownerQQ);
  }
  if (v.isPrivate && !v.isOwnerPrivate) {
    memClauses.push("(about_qq = '' OR about_qq = ?)");
    memParams.push(v.privatePeer);
    memClauses.push("(scope != 'global' OR about_qq = ?)");
    memParams.push(v.privatePeer);
  }
  let textTruncated = false;
  const memories = db.prepare(`
    SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, status, tier, said_at, created_at, valid_from, valid_until
    FROM accessible_facts
    WHERE ${memClauses.join(" AND ")}
    ORDER BY COALESCE(NULLIF(said_at,0), created_at) ASC, id ASC
    LIMIT 18
  `).all(...memParams).filter(r => isMemoryRowAllowedInContext(v, r)).map(r => {
    const sn = safeSnippetTracked(r.content, 140);
    if (sn.clipped) textTruncated = true;
    return {
      id: r.id,
      scope: r.scope,
      ...(r.about_qq ? { aboutQQ: r.about_qq } : {}),
      aboutName: wellFormedString(r.about_name || r.subject || ""),
      content: sn.text,
      status: r.status || "fact",
      saidAtIso: formatShanghaiIso(Number(r.said_at || r.created_at) || startMs),
      ...(r.valid_from ? { validFrom: r.valid_from } : {}),
      ...(r.valid_until ? { validUntil: r.valid_until } : {}),
    };
  }).filter(r => r.content);

  // Layer 2: live episodes in [startMs, endMs) (compact cap to keep MCP response inline without file spill)
  const epRows = db.prepare(`
    SELECT speaker, slot, value, log_id, replaced_by, created_at
    FROM chat_episodes
    WHERE chat_key=? AND bot_id=? AND created_at >= ? AND created_at < ?
    ORDER BY created_at DESC, log_id DESC LIMIT 8
  `).all(chatKey, botId, startMs, endMs).reverse();
  const episodes = [];
  for (const ep of epRows) {
    if (!memoryUserAllowed(ep.speaker) || isBlockedUser(ep.speaker)) continue;
    if (!v.isOwnerPrivate && v.ownerQQ && ep.speaker === v.ownerQQ) continue;
    if (v.isPrivate && !v.isOwnerPrivate && ep.speaker !== v.privatePeer) continue;
    if (personFilter && ep.speaker !== personFilter) continue;
    const valSn = safeSnippetTracked(ep.value, 85);
    if (!valSn.text) continue;
    if (valSn.clipped) textTruncated = true;
    episodes.push({
      speaker: ep.speaker,
      slot: wellFormedString(ep.slot),
      value: valSn.text,
      ...(Number(ep.replaced_by) > 0 ? { replacedBy: Number(ep.replaced_by) } : {}),
      logId: ep.log_id,
      atIso: formatShanghaiIso(Number(ep.created_at) || startMs),
    });
  }

  // Layer 3: live visible chat_log in [startMs, endMs) ordered strictly by (created_at ASC, id ASC).
  // Composite cursor (created_at, id) guarantees zero skipped/duplicated rows even when IDs are out-of-order
  // relative to created_at or when multiple rows share an identical millisecond timestamp.
  const logClauses = [
    "bot_id = ?",
    "chat_key = ?",
    "created_at >= ?",
    "created_at < ?",
    "id <= ?",
  ];
  const logParams = [botId, chatKey, startMs, endMs, ceilingId];
  if (cursorCreatedAt > 0) {
    logClauses.push("(created_at > ? OR (created_at = ? AND id > ?))");
    logParams.push(cursorCreatedAt, cursorCreatedAt, floorId);
  } else if (floorId > 0) {
    logClauses.push("id > ?");
    logParams.push(floorId);
  }
  if (personFilter) {
    logClauses.push("sender_id = ?");
    logParams.push(personFilter);
  }
  const rawWindowLogs = db.prepare(`
    SELECT id, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
    FROM memory_chat_log
    WHERE ${logClauses.join(" AND ")}
    ORDER BY created_at ASC, id ASC
    LIMIT ${DATE_SCAN_CAP + 1}
  `).all(...logParams);
  const scanTruncated = rawWindowLogs.length > DATE_SCAN_CAP;
  const scannedWindowLogs = scanTruncated ? rawWindowLogs.slice(0, DATE_SCAN_CAP) : rawWindowLogs;
  const lastScanned = scanTruncated && scannedWindowLogs.length ? scannedWindowLogs[scannedWindowLogs.length - 1] : null;
  const nextAfterLogId = lastScanned ? Number(lastScanned.id) || 0 : 0;
  const nextAfterCreatedAt = lastScanned ? Number(lastScanned.created_at) || 0 : 0;
  const allLogs = scannedWindowLogs.filter(r => {
    if (!v.isOwnerPrivate && v.ownerQQ && String(r.sender_id) === v.ownerQQ && (!isGroup || personFilter === v.ownerQQ)) return false;
    if (v.isPrivate && !v.isOwnerPrivate && !r.is_bot && String(r.sender_id) !== v.privatePeer) return false;
    return Boolean(safeSnippet(r.text, 220));
  });

  // Top active speakers summary
  const speakerTally = new Map();
  for (const r of allLogs) {
    if (r.is_bot) continue;
    const key = String(r.sender_id);
    const cur = speakerTally.get(key) || { userId: key, name: r.sender_name || key, count: 0 };
    cur.count += 1;
    if (r.sender_name) cur.name = r.sender_name;
    speakerTally.set(key, cur);
  }
  const topSpeakers = [...speakerTally.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  const isContinuationPage = Boolean(cursorCreatedAt > 0 || floorId > 0);
  const requestedBudget = budget !== undefined ? Number(budget) : (limit !== undefined ? Number(limit) : 20);
  // Keep inline MCP tool responses comfortably below ACP file-spill thresholds (~8 KB) so restricted
  // group sessions (which cannot call read_file on spill artifacts) always receive the timeline inline.
  const safeBudget = Math.max(10, Math.min(28, Number.isFinite(requestedBudget) && requestedBudget > 0 ? requestedBudget : 20));
  const { sampled, fullCoverage: sampledFull, buckets } = sampleTimelineLogs(allLogs, safeBudget);
  const pageFullCoverage = !scanTruncated && sampledFull;
  const fullCoverage = !isContinuationPage && pageFullCoverage;

  const timeline = sampled.map(r => {
    const sn = safeSnippetTracked(r.text, 90);
    if (sn.clipped) textTruncated = true;
    return {
      id: r.id,
      atIso: formatShanghaiIso(Number(r.created_at) || startMs),
      senderId: r.sender_id,
      senderName: r.sender_name || r.sender_id,
      ...(r.is_bot ? { isBot: true } : {}),
      ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
      text: sn.text,
      _prio: r._prio || 1,
    };
  });

  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  const coverage = {
    isContinuationPage,
    pageFullCoverage,
    fullCoverage,
    windowTotalKnown: !isContinuationPage && !scanTruncated,
    scanTruncated,
    hasMore: scanTruncated,
    ...(nextAfterCreatedAt > 0 ? { nextAfterCreatedAt } : {}),
    ...(nextAfterLogId > 0 ? { nextAfterLogId } : {}),
    textTruncated,
    budgetTrimmed: false,
    scannedVisibleMessages: allLogs.length,
    totalVisibleMessages: allLogs.length,
    totalIsLowerBound: scanTruncated || isContinuationPage,
    sampledMessages: timeline.length,
    activeSpeakers: speakerTally.size,
    topSpeakers,
    timeBuckets: Array.isArray(buckets) ? mergeAdjacentBuckets(buckets, 6) : [],
    snapshotMaxLogId: ceilingId,
    note: "",
  };
  coverage.note = buildDateCoverageNote(coverage);

  return {
    payload: {
      ok: true,
      window: {
        startMs,
        endMs,
        startIso: resolvedTime.startIso,
        endIso: resolvedTime.endIso,
        dayKey,
        endDayKey,
        precision: resolvedTime.precision,
      },
      memories,
      episodes,
      timeline,
      coverage,
    },
    rawAllLogs: allLogs,
  };
}

export function queryByDate(ctx, args = {}) {
  const raw = queryByDateRaw(ctx, args);
  if (raw && Object.hasOwn(raw, "payload") && Object.hasOwn(raw, "rawAllLogs")) {
    return enforceToolPayloadBudget("memory_query_by_date", raw.payload, { rawAllLogs: raw.rawAllLogs });
  }
  return enforceToolPayloadBudget("memory_query_by_date", raw);
}

/**
 * Tool 3: memory_query_event
 * Answers "阿明的考试是什么时候" / "上次聚餐改到哪天了" / topic + person + date provenance lookup.
 * Uses FTS5 visible-domain search + speaker-first prioritization + surrounding visible context.
 */
function queryEventRaw(ctx, {
  topicTerms = [],
  personRef = "",
  timeSpec = null,
  includeHistory = true,
  limit = 15,
} = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const cleanTerms = (Array.isArray(topicTerms) ? topicTerms : [topicTerms])
    .map(t => String(t || "").trim())
    .filter(Boolean)
    .slice(0, 12);

  let person = null;
  if (personRef) {
    const rp = resolveVisiblePerson(v, personRef);
    if (rp.status === "ambiguous") {
      return { ok: true, status: "ambiguous", personRef, candidates: rp.candidates };
    }
    if (rp.status === "not_found") {
      return { ok: true, status: "not_found", personRef };
    }
    person = rp;
  }

  let timeRange = null;
  if (timeSpec) {
    const rt = resolveStructuredTimeSpec(timeSpec, v.nowMs);
    if (!rt.ok) return { ok: false, reason: rt.reason };
    timeRange = rt;
  }

  if (!cleanTerms.length && !person && !timeRange) {
    return { ok: false, reason: "missing_query_criteria" };
  }

  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const ftsReady = isFtsAvailable(db);
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 15));
  const ph = allowedScopes.map(() => "?").join(",");

  // Single merged FTS backfill for this entire tool invocation (instead of repeating per sub-query).
  let ftsIncomplete = false;
  if (ftsReady && cleanTerms.length) {
    const syncScopes = [...new Set([...allowedScopes, chatKey])];
    const syncRes = syncMemoryFtsForScopes(db, { botId, scopes: syncScopes, syncMems: true, syncLogs: true });
    ftsIncomplete = Boolean(syncRes?.incomplete);
  }

  // 1) Memories matching topicTerms / person / timeRange (including history_json if requested)
  const memMap = new Map();
  if (ftsReady && cleanTerms.length) {
    const ftsRes = searchFtsVisible(db, {
      botId,
      scopes: allowedScopes,
      terms: cleanTerms,
      sourceKind: "mem",
      aboutQQ: person?.userId || "",
      startMs: timeRange?.startMs ?? null,
      endMs: timeRange?.endMs ?? null,
      limit: 60,
      autoSync: false,
    });
    for (const r of ftsRes.memories) memMap.set(r.id, r);
  }
  // Also always scan target person's own active memories in allowedScopes (bounded, catches paraphrases!)
  if (person) {
    const ownMems = db.prepare(`
      SELECT * FROM accessible_facts
      WHERE bot_id=? AND scope IN (${ph}) AND about_qq=? AND obsolete=0 AND source!='diary'
      ORDER BY COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
      LIMIT 60
    `).all(botId, ...allowedScopes, person.userId);
    for (const r of ownMems) {
      if (!memMap.has(r.id)) memMap.set(r.id, r);
    }
  } else if (!ftsReady && cleanTerms.length) {
    // Graceful non-FTS fallback for memories (bounded visible scan)
    const fallbackMems = db.prepare(`
      SELECT * FROM accessible_facts
      WHERE bot_id=? AND scope IN (${ph}) AND obsolete=0 AND source!='diary'
      ORDER BY COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
      LIMIT 200
    `).all(botId, ...allowedScopes);
    for (const r of fallbackMems) {
      const hay = fold([r.subject, r.about_name, r.content, r.quote].join(" "));
      if (cleanTerms.some(t => hay.includes(fold(t)))) memMap.set(r.id, r);
    }
  }

  const queryTokens = cleanTerms.flatMap(extractSearchTokens);
  const scoreText = (text) => {
    const hay = fold(text);
    let score = 0;
    for (const t of cleanTerms) {
      const ft = fold(t);
      if (ft && hay.includes(ft)) score += 4;
    }
    for (const tok of queryTokens) {
      if (tok && hay.includes(tok)) score += 1;
    }
    return score;
  };

  let textTruncated = false;
  const memoryHits = [];
  for (const r of memMap.values()) {
    if (!isMemoryRowAllowedInContext(v, r)) continue;
    const contentSn = safeSnippetTracked(r.content, 280);
    const content = contentSn.text;
    if (!content) continue;
    if (contentSn.clipped) textTruncated = true;
    const saidAt = Number(r.said_at || r.created_at) || 0;
    if (timeRange && (saidAt < timeRange.startMs || saidAt >= timeRange.endMs)) {
      const vf = String(r.valid_from || "");
      const vu = String(r.valid_until || "");
      const evStart = Number(r.event_start_at) || 0;
      const evEnd = Number(r.event_end_at) || (evStart > 0 ? evStart + 86_400_000 : 0);
      const eventOverlaps = evStart > 0 && evStart < timeRange.endMs && evEnd > timeRange.startMs;
      const overlaps = eventOverlaps
        || (vf && vf <= timeRange.endDayKey && (!vu || vu >= timeRange.dayKey))
        || (vu && vu >= timeRange.dayKey && vu <= timeRange.endDayKey);
      if (!overlaps) continue;
    }
    const lexScore = cleanTerms.length ? scoreText(content + " " + (r.quote || "")) : 1;
    if (cleanTerms.length && lexScore === 0) continue;
    const personBoost = person && String(r.about_qq) === person.userId ? 6 : 0;
    const histRes = includeHistory ? sanitizeHistoryEntries(parseJsonSafe(r.history_json, []), 160) : { entries: [], clipped: false };
    if (histRes.clipped) textTruncated = true;
    const history = histRes.entries;
    const lc = computeEventLifecycle(r, v.nowMs);
    memoryHits.push({
      sourceKind: "memory",
      id: r.id,
      scope: r.scope,
      ...(r.about_qq ? { aboutQQ: r.about_qq } : {}),
      aboutName: wellFormedString(r.about_name || r.subject || ""),
      ...(r.speaker_qq ? { speakerQQ: r.speaker_qq } : {}),
      content,
      status: r.status || "fact",
      tier: Number(r.tier) || 0,
      saidAt,
      saidAtIso: saidAt ? formatShanghaiIso(saidAt) : "",
      ...(r.valid_from ? { validFrom: r.valid_from } : {}),
      ...(r.valid_until ? { validUntil: r.valid_until } : {}),
      ...(Number(r.event_start_at) > 0 ? { eventStartAt: Number(r.event_start_at), eventStartIso: formatShanghaiIso(Number(r.event_start_at)) } : {}),
      ...(Number(r.event_end_at) > 0 ? { eventEndAt: Number(r.event_end_at) } : {}),
      ...(Number(r.original_start_at) > 0 ? { originalStartAt: Number(r.original_start_at), originalStartIso: formatShanghaiIso(Number(r.original_start_at)) } : {}),
      ...(r.event_status ? { eventStatus: r.event_status } : {}),
      lifecycle: lc.lifecycle,
      outcome: lc.outcome,
      ...(Number(r.event_closed_at) > 0 ? { eventClosedAt: Number(r.event_closed_at), eventCloseReason: r.event_close_reason || "" } : {}),
      ...(r.follow_up_closed_reason ? { followUpClosedReason: r.follow_up_closed_reason } : {}),
      ...(history.length ? { history: history.slice(-3) } : {}),
      _score: lexScore + personBoost,
    });
  }
  memoryHits.sort((a, b) => b._score - a._score || b.saidAt - a.saidAt);

  // 2) Chat log FTS5 search: speaker-first priority + full-room visible match
  const logMap = new Map();
  const logScopes = v.isOwnerPrivate ? allowedScopes : [chatKey];
  let ftsDegraded = false;
  if (cleanTerms.length) {
    if (ftsReady) {
      if (person) {
        const ownLogs = searchFtsVisible(db, {
          botId,
          scopes: logScopes,
          terms: cleanTerms,
          sourceKind: "log",
          senderId: person.userId,
          startMs: timeRange?.startMs ?? null,
          endMs: timeRange?.endMs ?? null,
          limit: 40,
          autoSync: false,
        });
        for (const r of ownLogs.logs) logMap.set(r.id, { row: r, ownSpeaker: true });
      }
      const roomLogs = searchFtsVisible(db, {
        botId,
        scopes: logScopes,
        terms: cleanTerms,
        sourceKind: "log",
        startMs: timeRange?.startMs ?? null,
        endMs: timeRange?.endMs ?? null,
        limit: 60,
        autoSync: false,
      });
      for (const r of roomLogs.logs) {
        if (!logMap.has(r.id)) logMap.set(r.id, { row: r, ownSpeaker: Boolean(person && r.sender_id === person.userId) });
      }
    } else {
      ftsDegraded = true;
    }
  } else if (person) {
    // Person + optional timeRange without topicTerms: fetch visible logs by that person
    const sql = timeRange
      ? `SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
         FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND sender_id=? AND created_at>=? AND created_at<?
         ORDER BY created_at DESC, id DESC LIMIT 30`
      : `SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
         FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND sender_id=?
         ORDER BY created_at DESC, id DESC LIMIT 30`;
    const params = timeRange
      ? [botId, chatKey, person.userId, timeRange.startMs, timeRange.endMs]
      : [botId, chatKey, person.userId];
    for (const r of db.prepare(sql).all(...params)) {
      logMap.set(r.id, { row: r, ownSpeaker: true });
    }
  }

  const logHits = [];
  for (const { row: r, ownSpeaker } of logMap.values()) {
    if (v.isPrivate && !v.isOwnerPrivate && String(r.chat_key || "") !== chatKey) continue;
    if (!v.isOwnerPrivate && v.ownerQQ && String(r.sender_id || "") === v.ownerQQ && !isGroup) continue;
    const textSn = safeSnippetTracked(r.text, 240);
    const text = textSn.text;
    if (!text) continue;
    if (textSn.clipped) textTruncated = true;
    const lexScore = cleanTerms.length ? scoreText(text) : 1;
    const personMentionBoost = person && !ownSpeaker && [...person.candidate.names].some(n => n && text.includes(n)) ? 3 : 0;
    const score = lexScore + (ownSpeaker ? 8 : 0) + personMentionBoost;
    logHits.push({
      sourceKind: "chat_log",
      id: r.id,
      chatKey: r.chat_key,
      senderId: r.sender_id,
      senderName: wellFormedString(r.sender_name || r.sender_id),
      ...(ownSpeaker ? { ownSpeaker: true } : {}),
      saidAt: Number(r.created_at) || 0,
      saidAtIso: formatShanghaiIso(Number(r.created_at) || 0),
      ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
      text,
      _score: score,
    });
  }
  logHits.sort((a, b) => b._score - a._score || b.saidAt - a.saidAt);

  // Attach visible surrounding context (±2 messages) for top 3 log hits so follow-ups & reschedules are never missed
  const topLogs = logHits.slice(0, safeLimit);
  const aroundBefore = db.prepare(`
    SELECT id, sender_id, sender_name, text, created_at FROM memory_chat_log
    WHERE bot_id=? AND chat_key=? AND id < ? ORDER BY id DESC LIMIT 2
  `);
  const aroundAfter = db.prepare(`
    SELECT id, sender_id, sender_name, text, created_at FROM memory_chat_log
    WHERE bot_id=? AND chat_key=? AND id > ? ORDER BY id ASC LIMIT 2
  `);
  for (let i = 0; i < Math.min(3, topLogs.length); i++) {
    const hit = topLogs[i];
    const before = aroundBefore.all(botId, hit.chatKey, hit.id).reverse();
    const after = aroundAfter.all(botId, hit.chatKey, hit.id);
    const ctxRows = [...before, ...after]
      .filter(c => !(!v.isOwnerPrivate && v.ownerQQ && String(c.sender_id || "") === v.ownerQQ && !isGroup))
      .map(c => {
        const sn = safeSnippetTracked(c.text, 120);
        if (sn.clipped) textTruncated = true;
        return {
          id: c.id,
          atIso: formatShanghaiIso(Number(c.created_at) || 0),
          senderId: c.sender_id,
          senderName: wellFormedString(c.sender_name || c.sender_id),
          text: sn.text,
        };
      })
      .filter(c => c.text);
    if (ctxRows.length) hit.surroundingContext = ctxRows;
  }

  // 3) Also check live episodes in this chat
  const epRows = db.prepare(`
    SELECT speaker, slot, value, log_id, replaced_by, created_at
    FROM chat_episodes WHERE chat_key=? AND bot_id=? ORDER BY created_at DESC LIMIT 40
  `).all(chatKey, botId);
  const episodes = [];
  for (const ep of epRows) {
    if (!memoryUserAllowed(ep.speaker) || isBlockedUser(ep.speaker)) continue;
    if (!v.isOwnerPrivate && v.ownerQQ && ep.speaker === v.ownerQQ) continue;
    if (v.isPrivate && !v.isOwnerPrivate && ep.speaker !== v.privatePeer) continue;
    if (person && ep.speaker !== person.userId) continue;
    const text = `${ep.slot}=${ep.value}`;
    if (cleanTerms.length && scoreText(text) === 0 && !person) continue;
    const valSn = safeSnippetTracked(ep.value, 110);
    if (!valSn.text) continue;
    if (valSn.clipped) textTruncated = true;
    episodes.push({
      sourceKind: "episode",
      speaker: ep.speaker,
      slot: wellFormedString(ep.slot),
      value: valSn.text,
      ...(Number(ep.replaced_by) > 0 ? { replacedBy: Number(ep.replaced_by) } : {}),
      logId: ep.log_id,
      atIso: formatShanghaiIso(Number(ep.created_at) || 0),
    });
  }

  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  return {
    ok: true,
    ftsAvailable: ftsReady,
    degraded: ftsDegraded,
    ...(ftsIncomplete ? { ftsIncomplete: true } : {}),
    ...(textTruncated ? { textTruncated: true } : {}),
    person: person ? { userId: person.userId, displayName: person.displayName } : null,
    topicTerms: cleanTerms,
    memories: memoryHits.slice(0, safeLimit).map(({ _score, ...rest }) => rest),
    logs: topLogs.map(({ _score, ...rest }) => rest),
    episodes: episodes.slice(0, 8),
    note: ftsDegraded
      ? "当前运行环境不支持全文索引，聊天记录全文检索已降级，请勿把空结果当成没有聊过。"
      : ftsIncomplete
      ? "历史全文索引仍在分批补齐中，当前检索可能尚未覆盖更早的历史记录，请勿把空结果当成历史上从未发生。"
      : "请按时间顺序核对每条记录的 saidAtIso、状态与后续更正；区分计划/推测/已改期/未确认，不要把未确认推测说成正式安排。",
  };
}

export function queryEvent(ctx, args = {}) {
  return enforceToolPayloadBudget("memory_query_event", queryEventRaw(ctx, args));
}

/**
 * Tool 4: memory_query_evidence
 * Returns ONLY live, currently authorized chat_log / memory rows by explicit IDs.
 * Never exposes deleted, hidden, aged-out, cross-account, or blocked rows.
 */
function queryEvidenceRaw(ctx, { logIds = [], memoryIds = [] } = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const cleanLogIds = [...new Set((Array.isArray(logIds) ? logIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 20);
  const cleanMemIds = [...new Set((Array.isArray(memoryIds) ? memoryIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 20);

  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const ph = allowedScopes.map(() => "?").join(",");

  let textTruncated = false;
  const logs = [];
  if (cleanLogIds.length) {
    const lph = cleanLogIds.map(() => "?").join(",");
    const logScopes = v.isOwnerPrivate ? allowedScopes : [chatKey];
    const sph = logScopes.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
      FROM memory_chat_log
      WHERE bot_id=? AND chat_key IN (${sph}) AND id IN (${lph})
      ORDER BY created_at ASC, id ASC
    `).all(botId, ...logScopes, ...cleanLogIds);
    for (const r of rows) {
      if (v.isPrivate && !v.isOwnerPrivate && String(r.chat_key || "") !== chatKey) continue;
      if (!v.isOwnerPrivate && v.ownerQQ && String(r.sender_id || "") === v.ownerQQ && !isGroup) continue;
      const sn = safeSnippetTracked(r.text, 280);
      if (!sn.text) continue;
      if (sn.clipped) textTruncated = true;
      logs.push({
        id: r.id,
        chatKey: r.chat_key,
        senderId: r.sender_id,
        senderName: wellFormedString(r.sender_name || r.sender_id),
        atIso: formatShanghaiIso(Number(r.created_at) || 0),
        ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
        ...(sn.clipped ? { textTruncated: true } : {}),
        text: sn.text,
      });
    }
  }

  const memories = [];
  if (cleanMemIds.length) {
    const mph = cleanMemIds.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, status, tier, said_at, created_at, valid_from, valid_until
      FROM accessible_facts
      WHERE bot_id=? AND scope IN (${ph}) AND obsolete=0 AND id IN (${mph})
      ORDER BY id ASC
    `).all(botId, ...allowedScopes, ...cleanMemIds);
    for (const r of rows) {
      if (!isMemoryRowAllowedInContext(v, r)) continue;
      const sn = safeSnippetTracked(r.content, 240);
      if (!sn.text) continue;
      if (sn.clipped) textTruncated = true;
      const saidAt = Number(r.said_at || r.created_at) || 0;
      memories.push({
        id: r.id,
        scope: r.scope,
        ...(r.about_qq ? { aboutQQ: r.about_qq } : {}),
        ...(r.speaker_qq ? { speakerQQ: r.speaker_qq } : {}),
        aboutName: wellFormedString(r.about_name || r.subject || ""),
        content: sn.text,
        ...(sn.clipped ? { textTruncated: true } : {}),
        status: r.status || "fact",
        saidAtIso: saidAt ? formatShanghaiIso(saidAt) : "",
        ...(r.valid_from ? { validFrom: r.valid_from } : {}),
        ...(r.valid_until ? { validUntil: r.valid_until } : {}),
      });
    }
  }

  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  const foundLogIds = new Set(logs.map(r => r.id));
  const foundMemIds = new Set(memories.map(r => r.id));
  return {
    ok: true,
    ...(textTruncated ? { textTruncated: true } : {}),
    logs,
    memories,
    unavailableLogCount: cleanLogIds.filter(id => !foundLogIds.has(id)).length,
    unavailableMemoryCount: cleanMemIds.filter(id => !foundMemIds.has(id)).length,
  };
}

export function queryEvidence(ctx, args = {}) {
  return enforceToolPayloadBudget("memory_query_evidence", queryEvidenceRaw(ctx, args));
}

export { syncMemoryFtsForScopes, isFtsAvailable };

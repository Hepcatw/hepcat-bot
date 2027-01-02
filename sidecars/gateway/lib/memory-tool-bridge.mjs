import http from "node:http";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { getDb, getActiveBotId, getRecallRevision } from "../../../shared/memory.mjs";
import { memoryUserAllowed, refreshMemoryAccess } from "../../../shared/memory-access.mjs";
import { isBlockedUser } from "../../../shared/safety-guard.mjs";
import { MEMORY_READONLY_TOOL_NAMES } from "../../../shared/memory-tool-schemas.mjs";
import {
  MAX_TOOL_RESPONSE_BYTES,
  queryPerson,
  queryByDate,
  queryEvent,
  queryEvidence,
} from "../../../shared/memory-readonly-query.mjs";

const MAX_BODY_BYTES = 32 * 1024;
const ALLOWED_TOOLS = MEMORY_READONLY_TOOL_NAMES;
const DEFAULT_MAX_CALLS_PER_TURN = 8;
const MAX_DUPLICATE_REPEATS_PER_TURN = 2;

function stripNullValues(val) {
  if (Array.isArray(val)) {
    return val.filter(v => v !== null && v !== undefined).map(stripNullValues);
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === null || v === undefined) continue;
      out[k] = stripNullValues(v);
    }
    return out;
  }
  return val;
}

function extractToolDisclosures(result, fallbackChatKey = "") {
  const userIds = new Set();
  const scopes = new Set();
  const addUser = (v) => {
    const id = String(v ?? "").trim();
    if (id) userIds.add(id);
  };
  const addScope = (v) => {
    const s = String(v ?? "").trim();
    if (s) scopes.add(s);
  };
  const inspectItem = (it) => {
    if (!it || typeof it !== "object") return;
    addUser(it.userId);
    addUser(it.aboutQQ);
    addUser(it.speakerQQ);
    addUser(it.senderId);
    addUser(it.speaker);
    addScope(it.scope);
    addScope(it.chatKey);
    if (Array.isArray(it.surroundingContext)) {
      for (const sc of it.surroundingContext) inspectItem(sc);
    }
  };
  if (result && typeof result === "object") {
    addScope(result.scope);
    addScope(result.chatKey);
    if (result.person && typeof result.person === "object") inspectItem(result.person);
    if (result.item && typeof result.item === "object") inspectItem(result.item);
    for (const arr of [
      result.candidates,
      result.memories,
      result.logs,
      result.timeline,
      result.episodes,
      result.hits,
      result.topSpeakers,
      result.coverage?.topSpeakers,
      result.recentMessages,
    ]) {
      if (Array.isArray(arr)) {
        for (const el of arr) inspectItem(el);
      }
    }
  }
  if (fallbackChatKey && (userIds.size > 0 || scopes.size > 0 || result?.ok === true)) {
    addScope(fallbackChatKey);
  }
  return {
    userIds: [...userIds],
    scopes: [...scopes],
  };
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
}

const QQ_TRACE_RE = /^[1-9]\d{4,14}$/;

function sanitizeTraceArgs(val, depth = 0) {
  if (depth > 3 || val === null || val === undefined) return undefined;
  if (typeof val === "string") return val.replace(/\s+/g, " ").trim().slice(0, 120);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val.slice(0, 20).map((item) => sanitizeTraceArgs(item, depth + 1)).filter((v) => v !== undefined);
  }
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const clean = sanitizeTraceArgs(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

function formatTimeSpecSummary(ts) {
  if (!ts || typeof ts !== "object") return "";
  if (ts.date) return `${ts.date}${ts.dayPart ? ` (${ts.dayPart})` : ""}`;
  if (ts.year && ts.month && ts.day) {
    return `${ts.year}-${String(ts.month).padStart(2, "0")}-${String(ts.day).padStart(2, "0")}${ts.dayPart ? ` (${ts.dayPart})` : ""}`;
  }
  if (ts.unit !== undefined) {
    const off = Number(ts.offset) || 0;
    const anchor = ts.reference === "anchor_date" && ts.anchorDate?.year
      ? `${ts.anchorDate.year}-${String(ts.anchorDate.month || 1).padStart(2, "0")}-${String(ts.anchorDate.day || 1).padStart(2, "0")} `
      : "";
    return `${anchor}${ts.unit}${off >= 0 ? `+${off}` : off}${ts.weekday ? ` w${ts.weekday}` : ""}${ts.dayPart ? ` (${ts.dayPart})` : ""}`;
  }
  if (ts.startMs || ts.endMs) return `${ts.startMs || 0}~${ts.endMs || 0}`;
  return "";
}

function formatToolTraceQuery(toolName, args = {}) {
  if (toolName === "memory_query_person") {
    const ref = String(args.personRef ?? "").trim();
    const purpose = String(args.purpose || "intro").trim();
    const facets = Array.isArray(args.facets)
      ? args.facets.map((s) => String(s || "").trim()).filter(Boolean).join(",")
      : String(args.facets || "").trim();
    return `[memory_query_person] ${[ref || "(未指定)", purpose, facets].filter(Boolean).join(" · ")}`.slice(0, 160);
  }
  if (toolName === "memory_query_by_date") {
    const tLabel = formatTimeSpecSummary(args.timeSpec);
    const pref = String(args.personRef || "").trim();
    return `[memory_query_by_date] ${[tLabel || "(时间未指定)", pref].filter(Boolean).join(" · ")}`.slice(0, 160);
  }
  if (toolName === "memory_query_event") {
    const rawTerms = Array.isArray(args.topicTerms) ? args.topicTerms : (args.topicTerms ? [args.topicTerms] : []);
    const terms = rawTerms.map((s) => String(s || "").trim()).filter(Boolean).join(" ");
    const pref = String(args.personRef || "").trim();
    return `[memory_query_event] ${[terms, pref].filter(Boolean).join(" · ") || "(全部事件)"}`.slice(0, 160);
  }
  if (toolName === "memory_query_evidence") {
    const lids = (Array.isArray(args.logIds) ? args.logIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).map((n) => `#${n}`);
    const mids = (Array.isArray(args.memoryIds) ? args.memoryIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).map((n) => `#${n}`);
    const detail = lids.length && mids.length
      ? `原话${lids.join(",")} · 记忆${mids.join(",")}`
      : (lids.length ? lids.join(",") : (mids.length ? `记忆${mids.join(",")}` : "(空)"));
    return `[memory_query_evidence] ${detail}`.slice(0, 160);
  }
  return `[${toolName}]`.slice(0, 160);
}

function buildToolTraceEntry({
  turn,
  db,
  toolName,
  args,
  result,
  elapsedMs = 0,
  cacheHit = false,
  responseBytes = 0,
}) {
  const ok = result?.ok !== false;
  const reason = ok ? "" : String(result?.reason || "");
  const wikiCardText = ok ? String(result?.wikiCard || result?.person?.wikiCard || "").trim() : "";
  const counts = {
    wiki: wikiCardText ? 1 : 0,
    memories: ok && Array.isArray(result?.memories) ? result.memories.length : 0,
    logs: ok
      ? (Array.isArray(result?.recentMessages) ? result.recentMessages.length : 0)
        + (Array.isArray(result?.timeline) ? result.timeline.length : 0)
        + (Array.isArray(result?.logs) ? result.logs.length : 0)
      : 0,
    episodes: ok && Array.isArray(result?.episodes) ? result.episodes.length : 0,
    relations: ok && Array.isArray(result?.relations) ? result.relations.length : 0,
    candidates: ok && Array.isArray(result?.candidates) ? result.candidates.length : 0,
  };

  const shownIdSet = new Set();
  const addShownId = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) shownIdSet.add(n);
  };
  if (Array.isArray(args?.memoryIds)) {
    for (const mid of args.memoryIds) addShownId(mid);
  }
  if (ok) {
    if (Array.isArray(result?.memories)) {
      for (const m of result.memories) addShownId(m?.id);
    }
    for (const srcArr of [result?.wikiSourceIds, result?.person?.wikiSourceIds]) {
      if (Array.isArray(srcArr)) {
        for (const sid of srcArr) addShownId(typeof sid === "object" ? sid?.id : sid);
      }
    }
    if (wikiCardText && db && turn.botId && result?.person?.userId) {
      try {
        const pRow = db.prepare("SELECT wiki_sources_json FROM user_profiles WHERE bot_id=? AND user_id=?").get(turn.botId, String(result.person.userId));
        const parsed = pRow?.wiki_sources_json ? JSON.parse(pRow.wiki_sources_json) : [];
        if (Array.isArray(parsed)) {
          for (const s of parsed) addShownId(typeof s === "object" ? s?.id : s);
        }
      } catch {}
    }
  }

  const disclosures = extractToolDisclosures(ok ? result : null, turn.chatKey);
  const uidSet = new Set();
  const addUid = (v) => {
    const s = String(v ?? "").trim();
    if (s && s !== "bot" && s !== turn.botId) uidSet.add(s);
  };
  addUid(turn.requesterId);
  for (const rid of turn.requesterIds || []) addUid(rid);
  for (const uid of disclosures.userIds) addUid(uid);
  const argPref = String(args?.personRef || "").trim();
  if (QQ_TRACE_RE.test(argPref)) addUid(argPref);
  if (ok && Array.isArray(result?.relations) && result.relations.length > 0 && db && turn.botId) {
    try {
      const relStmt = db.prepare("SELECT subj_qq, obj_qq, speaker_qq FROM memory_relations WHERE bot_id=? AND id=?");
      for (const rel of result.relations) {
        if (Number(rel?.id) > 0) {
          const rr = relStmt.get(turn.botId, Number(rel.id));
          if (rr) {
            addUid(rr.subj_qq);
            addUid(rr.obj_qq);
            addUid(rr.speaker_qq);
          }
        }
      }
    } catch {}
  }

  const logIdSet = new Set();
  const addLogId = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) logIdSet.add(n);
  };
  if (Array.isArray(args?.logIds)) {
    for (const lid of args.logIds) addLogId(lid);
  }
  if (ok) {
    for (const arr of [result?.recentMessages, result?.timeline, result?.logs]) {
      if (!Array.isArray(arr)) continue;
      for (const l of arr) {
        addLogId(l?.id);
        if (Array.isArray(l?.surroundingContext)) {
          for (const sc of l.surroundingContext) addLogId(sc?.id);
        }
      }
    }
    if (Array.isArray(result?.episodes)) {
      for (const ep of result.episodes) addLogId(ep?.logId ?? ep?.log_id);
    }
  }

  const scopeSet = new Set([turn.chatKey, ...disclosures.scopes].map((s) => String(s || "").trim()).filter(Boolean));

  const previews = [];
  const pushPreview = (item) => {
    if (previews.length >= 10) return;
    if (!item || !item.text) return;
    previews.push(item);
  };

  if (ok) {
    const pUid = String(result?.person?.userId || "").trim();
    const pName = String(result?.person?.displayName || result?.person?.nickname || pUid || "").trim();
    // 1. 人物Wiki
    if (wikiCardText) {
      pushPreview({
        kind: "wiki",
        ...(pUid ? { uid: pUid } : {}),
        badge: "人物Wiki",
        text: wikiCardText.replace(/\s+/g, " ").trim().slice(0, 140),
        sub: [pName, result?.wikiUpdatedAtIso].filter(Boolean).join(" · ").slice(0, 80),
      });
    } else if (result?.purpose === "identity" && result?.person) {
      pushPreview({
        kind: "person",
        ...(pUid ? { uid: pUid } : {}),
        badge: "人物档案",
        text: `${pName}${pUid && pName !== pUid ? ` (${pUid})` : ""}`.slice(0, 140),
        sub: [result.person.relationship, result.person.alias].filter(Boolean).join(" · ").slice(0, 80),
      });
    }
    // 2. 候选人物
    if (Array.isArray(result?.candidates)) {
      for (const c of result.candidates) {
        if (previews.length >= 10) break;
        const cuid = String(c?.userId || "").trim();
        pushPreview({
          kind: "candidate",
          ...(cuid ? { uid: cuid } : {}),
          badge: "候选人物",
          text: `${c?.displayName || c?.nickname || cuid}${cuid ? ` (${cuid})` : ""}`.slice(0, 140),
          sub: [c?.roomName && `群名:${c.roomName}`, c?.nickname && `昵称:${c.nickname}`].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
    // 3. 长期记忆
    if (Array.isArray(result?.memories)) {
      for (const m of result.memories) {
        if (previews.length >= 10) break;
        const mid = Number(m?.id) || 0;
        const mUid = String(m?.aboutQQ || pUid || "").trim();
        pushPreview({
          kind: "memory",
          ...(mid > 0 ? { id: mid } : {}),
          ...(mUid ? { uid: mUid } : {}),
          badge: mid > 0 ? `记忆#${mid}` : "记忆",
          text: String(m?.content || m?.text || "").replace(/\s+/g, " ").trim().slice(0, 140),
          sub: [m?.aboutName, m?.scope, m?.saidAtIso || m?.validUntil].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
    // 4. 人物关系
    if (Array.isArray(result?.relations)) {
      for (const r of result.relations) {
        if (previews.length >= 10) break;
        pushPreview({
          kind: "relation",
          ...(pUid ? { uid: pUid } : {}),
          badge: "关系",
          text: String(r?.text || "").replace(/\s+/g, " ").trim().slice(0, 140),
          sub: String(r?.quote ? `依据: ${r.quote}` : "").slice(0, 80),
        });
      }
    }
    // 5. 近期动态
    if (Array.isArray(result?.episodes)) {
      for (const ep of result.episodes) {
        if (previews.length >= 10) break;
        const epLid = Number(ep?.logId ?? ep?.log_id) || 0;
        const epUid = String(ep?.speaker || "").trim();
        pushPreview({
          kind: "episode",
          ...(epLid > 0 ? { logId: epLid } : {}),
          ...(epUid ? { uid: epUid } : {}),
          badge: "动态",
          text: `${ep?.slot ? `${ep.slot}: ` : ""}${ep?.value || ""}`.replace(/\s+/g, " ").trim().slice(0, 140),
          sub: [ep?.atIso, epLid > 0 ? `原话#${epLid}` : ""].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
    // 6. 原始聊天记录
    for (const arr of [result?.recentMessages, result?.timeline, result?.logs]) {
      if (!Array.isArray(arr)) continue;
      for (const l of arr) {
        if (previews.length >= 10) break;
        const lid = Number(l?.id) || 0;
        const rawSenderId = String(l?.senderId || pUid || "").trim();
        const lUid = rawSenderId && rawSenderId !== "bot" && rawSenderId !== turn.botId ? rawSenderId : "";
        const sender = String(l?.senderName || pName || l?.senderId || "").trim();
        const bodyText = String(l?.text || "").replace(/\s+/g, " ").trim();
        if (!bodyText) continue;
        pushPreview({
          kind: "log",
          ...(lid > 0 ? { logId: lid } : {}),
          ...(lUid ? { uid: lUid } : {}),
          badge: lid > 0 ? `原话#${lid}` : "原话",
          text: `${sender ? `${sender}: ` : ""}${bodyText}`.slice(0, 140),
          sub: [l?.chatKey, l?.saidAtIso || l?.atIso].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
  }

  turn.traceSeq += 1;
  const query = formatToolTraceQuery(toolName, args);
  const safeArgs = sanitizeTraceArgs(args) || {};
  return {
    whereKey: turn.chatKey,
    query,
    at: Date.now(),
    shownIds: [...shownIdSet],
    previews,
    meta: {
      entryType: "tool",
      toolName,
      turnId: turn.turnId,
      seq: turn.traceSeq,
      args: safeArgs,
      ok,
      reason,
      elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0)),
      responseBytes: Math.max(0, Math.round(Number(responseBytes) || 0)),
      maxBytes: MAX_TOOL_RESPONSE_BYTES,
      budgetTrimmed: Boolean(result?.budgetTrimmed || result?.coverage?.budgetTrimmed),
      cacheHit: Boolean(cacheHit),
      ftsDegraded: Boolean(result?.degraded || result?.ftsAvailable === false),
      delivered: true,
      counts,
      uids: [...uidSet],
      logIds: [...logIdSet],
      scopes: [...scopeSet],
      summaryText: query,
    },
  };
}

/**
 * Localhost-only, per-session & per-turn authenticated IPC bridge for the
 * read-only memory MCP adapter (`mcp/memory-readonly-server.mjs`).
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1 on an ephemeral port (never LAN-accessible).
 * - Each mounted chat session gets its own random 256-bit bearer token scoped
 *   strictly to a single `chatKey`.
 * - Every tool call looks up the *currently active foreground turn* for that
 *   `chatKey` (set before prompt submission, cleared immediately in `finally`).
 * - Server injects `(botId, chatKey, requesterId, isOwner, ownerQQ, allowedScopes)`
 *   directly from the active turn and runs queries on the gateway's own `getDb()`
 *   connection (inheriting connection-level TEMP VIEWs).
 * - Model-supplied `botId`, `scope`, `chatKey`, or `requesterId` are NEVER trusted.
 * - Next speaker in the same group gets a fresh turn entry; prior speaker's
 *   permissions or context can never leak across turns.
 */
export function createMemoryToolBridge({ log = () => {}, onToolDisclosure: bridgeOnToolDisclosure = null } = {}) {
  let server = null;
  let port = 0;
  let startingPromise = null;

  // sessionToken -> { chatKey, createdAt }
  const sessionTokens = new Map();
  // chatKey -> sessionToken (reused cleanly per chatKey session)
  const chatSessionToken = new Map();
  // chatKey -> { turnId, botId, chatKey, requesterId, isOwner, ownerQQ, allowedScopes, initialRevision, aborted, startedAt, expiresAt, nowMs, requestCount, executionCount, maxCalls, maxRequests, cache }
  const activeTurns = new Map();
  const stats = {
    requestCount: 0,
    executionCount: 0,
    cacheHitCount: 0,
    errorCount: 0,
    totalCalls: 0,
    byTool: {
      memory_query_person: 0,
      memory_query_by_date: 0,
      memory_query_event: 0,
      memory_query_evidence: 0,
    },
    deduplicated: 0,
    duplicateBlocked: 0,
    budgetBlocked: 0,
    trimmedResponses: 0,
    maxResponseBytes: 0,
    totalResponseBytes: 0,
  };

  function getOrCreateSessionToken(chatKey) {
    const key = String(chatKey || "").trim();
    if (!key || key.endsWith(":work")) return "";
    let token = chatSessionToken.get(key);
    if (!token || !sessionTokens.has(token)) {
      token = crypto.randomBytes(32).toString("hex");
      chatSessionToken.set(key, token);
      sessionTokens.set(token, { chatKey: key, createdAt: Date.now() });
    }
    return token;
  }

  function revokeSessionToken(tokenOrChatKey) {
    const key = String(tokenOrChatKey || "").trim();
    if (!key) return false;
    const sess = sessionTokens.get(key);
    if (sess) {
      sessionTokens.delete(key);
      if (chatSessionToken.get(sess.chatKey) === key) {
        chatSessionToken.delete(sess.chatKey);
      }
      const cur = activeTurns.get(sess.chatKey);
      if (cur) {
        cur.cache?.clear?.();
        activeTurns.delete(sess.chatKey);
      }
      return true;
    }
    const token = chatSessionToken.get(key);
    let revoked = false;
    if (token) {
      sessionTokens.delete(token);
      chatSessionToken.delete(key);
      revoked = true;
    }
    const cur = activeTurns.get(key);
    if (cur) {
      cur.cache?.clear?.();
      activeTurns.delete(key);
      revoked = true;
    }
    return revoked;
  }

  function notifyDisclosure(turn, toolName, result) {
    if (!result || result.ok !== true) return;
    const turnCb = typeof turn.onToolDisclosure === "function" ? turn.onToolDisclosure : null;
    const bridgeCb = typeof bridgeOnToolDisclosure === "function" ? bridgeOnToolDisclosure : null;
    if (!turnCb && !bridgeCb) return;
    const { userIds, scopes } = extractToolDisclosures(result, turn.chatKey);
    const payload = {
      sessionKey: turn.sessionKey || turn.chatKey,
      chatKey: turn.chatKey,
      turnId: turn.turnId,
      toolName,
      userIds,
      scopes,
    };
    if (turnCb) {
      try { turnCb(payload); } catch {}
    }
    if (bridgeCb && bridgeCb !== turnCb) {
      try { bridgeCb(payload); } catch {}
    }
  }

  function recordToolCallTrace(turn, db, params) {
    const entry = buildToolTraceEntry({ turn, db, ...params });
    turn.traceRecords.push(entry);
    if (typeof turn.onToolCallLog === "function") {
      try { turn.onToolCallLog(entry); } catch {}
    }
    return entry;
  }

  function beginTurn({
    chatKey,
    sessionKey = "",
    botId,
    requesterId = "",
    requesterIds = null,
    isOwner = false,
    ownerQQ = "",
    allowedScopes = null,
    ttlMs = 10 * 60_000,
    maxCalls = DEFAULT_MAX_CALLS_PER_TURN,
    maxRequests = undefined,
    nowMs = Date.now(),
    isAborted = () => false,
    onToolDisclosure = null,
    onToolCallLog = null,
  }) {
    const key = String(chatKey || "").trim();
    const cleanBot = String(botId || "").trim();
    if (!key || key.endsWith(":work") || !cleanBot) return null;
    const turnId = crypto.randomBytes(12).toString("hex");
    const initialRevision = getRecallRevision(key);
    const safeMaxCalls = Math.max(1, Math.min(20, Math.trunc(Number(maxCalls) || DEFAULT_MAX_CALLS_PER_TURN)));
    const safeMaxRequests = Math.max(
      safeMaxCalls,
      Math.min(40, Math.trunc(Number(maxRequests) || Math.max(safeMaxCalls * 2, safeMaxCalls + 4))),
    );
    const fixedNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const cleanRequesterId = String(requesterId || "").trim();
    const cleanRequesterIds = [...new Set([
      ...(Array.isArray(requesterIds) ? requesterIds : []),
      ...(cleanRequesterId ? [cleanRequesterId] : []),
    ].map(id => String(id || "").trim()).filter(Boolean))];
    const record = {
      turnId,
      botId: cleanBot,
      chatKey: key,
      sessionKey: String(sessionKey || key).trim() || key,
      requesterId: cleanRequesterId,
      requesterIds: cleanRequesterIds,
      isOwner: Boolean(isOwner),
      ownerQQ: String(ownerQQ || "").trim(),
      allowedScopes: Array.isArray(allowedScopes) ? [...allowedScopes] : null,
      initialRevision,
      isAborted,
      onToolDisclosure: typeof onToolDisclosure === "function" ? onToolDisclosure : null,
      onToolCallLog: typeof onToolCallLog === "function" ? onToolCallLog : null,
      traceSeq: 0,
      traceRecords: [],
      startedAt: Date.now(),
      nowMs: fixedNow,
      expiresAt: Date.now() + Math.max(10_000, Number(ttlMs) || 600_000),
      requestCount: 0,
      executionCount: 0,
      maxCalls: safeMaxCalls,
      maxRequests: safeMaxRequests,
      cache: new Map(),
    };
    activeTurns.set(key, record);
    return {
      turnId,
      getTraceRecords: () => [...record.traceRecords],
      clearTraceRecords: () => { record.traceRecords.length = 0; },
      end: () => {
        const cur = activeTurns.get(key);
        if (cur && cur.turnId === turnId) {
          cur.cache?.clear?.();
          activeTurns.delete(key);
        }
      },
    };
  }

  function dispatchToolCall(token, toolName, rawArgs) {
    const sess = sessionTokens.get(String(token || ""));
    if (!sess) return { status: 401, body: { ok: false, reason: "unauthorized_session" } };
    if (!ALLOWED_TOOLS.has(toolName)) {
      return { status: 403, body: { ok: false, reason: "tool_not_allowed" } };
    }
    const turn = activeTurns.get(sess.chatKey);
    if (!turn) {
      return { status: 403, body: { ok: false, reason: "no_active_turn" } };
    }
    if (Date.now() > turn.expiresAt || (typeof turn.isAborted === "function" && turn.isAborted())) {
      return { status: 403, body: { ok: false, reason: "turn_expired_or_aborted" } };
    }
    const db = getDb();
    const liveBot = getActiveBotId(db);
    if (!liveBot || liveBot !== turn.botId) {
      return { status: 403, body: { ok: false, reason: "account_switched" } };
    }
    const isRevisionStale = () => getRecallRevision(turn.chatKey) !== turn.initialRevision;
    if (isRevisionStale()) {
      return { status: 409, body: { ok: false, reason: "turn_revision_stale" } };
    }
    refreshMemoryAccess(db);
    for (const rid of turn.requesterIds || []) {
      if (!memoryUserAllowed(rid) || isBlockedUser(rid)) {
        return { status: 200, body: { ok: false, reason: "requester_blocked" } };
      }
    }

    // Strip null/undefined OpenAI JSON args and any spoofed privilege/scope fields from model arguments.
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? stripNullValues({ ...rawArgs })
      : {};
    delete args.botId;
    delete args.bot_id;
    delete args.scope;
    delete args.chatKey;
    delete args.chat_key;
    delete args.groupId;
    delete args.group_id;
    delete args.requesterId;
    delete args.requesterIds;
    delete args.isOwner;
    delete args.ownerQQ;
    delete args.allowedScopes;

    turn.requestCount += 1;
    stats.requestCount += 1;
    if (turn.requestCount > turn.maxRequests) {
      stats.budgetBlocked += 1;
      const body = {
        ok: false,
        reason: "turn_request_budget_exceeded",
        hint: "Total memory tool request limit reached for this turn; answer concisely using evidence already gathered.",
      };
      recordToolCallTrace(turn, db, {
        toolName,
        args,
        result: body,
        elapsedMs: 0,
        cacheHit: false,
        responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
      });
      return { status: 200, body };
    }

    const cacheKey = `${toolName}:${stableJson(args)}`;
    const cached = turn.cache.get(cacheKey);
    if (cached) {
      cached.hits += 1;
      if (cached.hits > MAX_DUPLICATE_REPEATS_PER_TURN) {
        stats.duplicateBlocked += 1;
        const body = {
          ok: false,
          reason: "duplicate_tool_call_limit",
          hint: "Already returned identical result in this turn; synthesize your answer from the prior result or adjust query parameters.",
        };
        recordToolCallTrace(turn, db, {
          toolName,
          args,
          result: body,
          elapsedMs: 0,
          cacheHit: false,
          responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
        });
        return { status: 200, body };
      }
      stats.cacheHitCount += 1;
      stats.deduplicated += 1;
      notifyDisclosure(turn, toolName, cached.result);
      recordToolCallTrace(turn, db, {
        toolName,
        args,
        result: cached.result,
        elapsedMs: 0,
        cacheHit: true,
        responseBytes: cached.bytes ?? Buffer.byteLength(JSON.stringify(cached.result), "utf8"),
      });
      return { status: 200, body: cached.result };
    }

    if (turn.executionCount >= turn.maxCalls) {
      stats.budgetBlocked += 1;
      const body = {
        ok: false,
        reason: "turn_tool_budget_exceeded",
        hint: "Memory tool call budget reached for this turn; answer concisely using evidence already gathered.",
      };
      recordToolCallTrace(turn, db, {
        toolName,
        args,
        result: body,
        elapsedMs: 0,
        cacheHit: false,
        responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
      });
      return { status: 200, body };
    }

    const ctx = {
      db,
      botId: turn.botId,
      chatKey: turn.chatKey,
      requesterId: turn.requesterId,
      requesterIds: turn.requesterIds,
      isOwner: turn.isOwner,
      ownerQQ: turn.ownerQQ,
      allowedScopes: turn.allowedScopes,
      nowMs: turn.nowMs,
      isRevisionStale,
    };

    turn.executionCount += 1;
    stats.executionCount += 1;
    stats.totalCalls += 1;
    if (Object.hasOwn(stats.byTool, toolName)) stats.byTool[toolName] += 1;

    const t0 = performance.now();
    try {
      let result;
      if (toolName === "memory_query_person") result = queryPerson(ctx, args);
      else if (toolName === "memory_query_by_date") result = queryByDate(ctx, args);
      else if (toolName === "memory_query_event") result = queryEvent(ctx, args);
      else if (toolName === "memory_query_evidence") result = queryEvidence(ctx, args);
      else result = { ok: false, reason: "unknown_tool" };
      const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
      const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
      stats.totalResponseBytes += bytes;
      if (bytes > stats.maxResponseBytes) stats.maxResponseBytes = bytes;
      if (result?.budgetTrimmed) stats.trimmedResponses += 1;
      const cacheable = result?.ok === true && result?.ftsIncomplete !== true;
      if (result?.ok === false) {
        stats.errorCount += 1;
      } else if (cacheable) {
        turn.cache.set(cacheKey, { result, hits: 1, bytes });
      }
      if (result?.reason !== "turn_stale" && !isRevisionStale()) {
        recordToolCallTrace(turn, db, {
          toolName,
          args,
          result,
          elapsedMs,
          cacheHit: false,
          responseBytes: bytes,
        });
      }
      notifyDisclosure(turn, toolName, result);
      return { status: 200, body: result };
    } catch (err) {
      const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
      stats.errorCount += 1;
      log("[memory-tool-bridge] tool error:", toolName, err?.message || String(err));
      const body = { ok: false, reason: "query_error" };
      if (!isRevisionStale()) {
        recordToolCallTrace(turn, db, {
          toolName,
          args,
          result: body,
          elapsedMs,
          cacheHit: false,
          responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
        });
      }
      return { status: 500, body };
    }
  }

  async function ensureStarted() {
    if (server && port > 0) return { url: `http://127.0.0.1:${port}`, port };
    if (startingPromise) return startingPromise;
    startingPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        if (req.method !== "POST" || req.url !== "/query") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, reason: "not_found" }));
          return;
        }
        const auth = String(req.headers.authorization || "");
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        let bytes = 0;
        const chunks = [];
        let aborted = false;
        req.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_BODY_BYTES) {
            aborted = true;
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, reason: "payload_too_large" }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (aborted) return;
          let payload;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, reason: "invalid_json" }));
            return;
          }
          const out = dispatchToolCall(token, String(payload?.tool || ""), payload?.args);
          res.writeHead(out.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out.body));
        });
      });
      srv.on("error", (err) => {
        startingPromise = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        server = srv;
        port = typeof addr === "object" && addr ? addr.port : 0;
        server.unref?.();
        resolve({ url: `http://127.0.0.1:${port}`, port });
      });
    });
    return startingPromise;
  }

  function getBridgeUrl() {
    return port > 0 ? `http://127.0.0.1:${port}` : "";
  }

  async function close() {
    for (const turn of activeTurns.values()) {
      turn.cache?.clear?.();
    }
    activeTurns.clear();
    sessionTokens.clear();
    chatSessionToken.clear();
    const srv = server;
    server = null;
    port = 0;
    startingPromise = null;
    if (!srv) return;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  function getStats() {
    return {
      ...stats,
      byTool: { ...stats.byTool },
      avgResponseBytes: stats.totalCalls ? Math.round(stats.totalResponseBytes / stats.totalCalls) : 0,
    };
  }

  return {
    ensureStarted,
    getBridgeUrl,
    getOrCreateSessionToken,
    revokeSessionToken,
    beginTurn,
    dispatchToolCall,
    getStats,
    close,
  };
}

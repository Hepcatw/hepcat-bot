import http from "node:http";
import crypto from "node:crypto";
import { getDb, getActiveBotId, getRecallRevision } from "../../../shared/memory.mjs";
import { memoryUserAllowed, refreshMemoryAccess } from "../../../shared/memory-access.mjs";
import { isBlockedUser } from "../../../shared/safety-guard.mjs";
import { MEMORY_READONLY_TOOL_NAMES } from "../../../shared/memory-tool-schemas.mjs";
import {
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
      return {
        status: 200,
        body: {
          ok: false,
          reason: "turn_request_budget_exceeded",
          hint: "Total memory tool request limit reached for this turn; answer concisely using evidence already gathered.",
        },
      };
    }

    const cacheKey = `${toolName}:${stableJson(args)}`;
    const cached = turn.cache.get(cacheKey);
    if (cached) {
      cached.hits += 1;
      if (cached.hits > MAX_DUPLICATE_REPEATS_PER_TURN) {
        stats.duplicateBlocked += 1;
        return {
          status: 200,
          body: {
            ok: false,
            reason: "duplicate_tool_call_limit",
            hint: "Already returned identical result in this turn; synthesize your answer from the prior result or adjust query parameters.",
          },
        };
      }
      stats.cacheHitCount += 1;
      stats.deduplicated += 1;
      notifyDisclosure(turn, toolName, cached.result);
      return { status: 200, body: cached.result };
    }

    if (turn.executionCount >= turn.maxCalls) {
      stats.budgetBlocked += 1;
      return {
        status: 200,
        body: {
          ok: false,
          reason: "turn_tool_budget_exceeded",
          hint: "Memory tool call budget reached for this turn; answer concisely using evidence already gathered.",
        },
      };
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

    try {
      let result;
      if (toolName === "memory_query_person") result = queryPerson(ctx, args);
      else if (toolName === "memory_query_by_date") result = queryByDate(ctx, args);
      else if (toolName === "memory_query_event") result = queryEvent(ctx, args);
      else if (toolName === "memory_query_evidence") result = queryEvidence(ctx, args);
      else result = { ok: false, reason: "unknown_tool" };
      const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
      stats.totalResponseBytes += bytes;
      if (bytes > stats.maxResponseBytes) stats.maxResponseBytes = bytes;
      if (result?.budgetTrimmed) stats.trimmedResponses += 1;
      const cacheable = result?.ok === true && result?.ftsIncomplete !== true;
      if (result?.ok === false) {
        stats.errorCount += 1;
      } else if (cacheable) {
        turn.cache.set(cacheKey, { result, hits: 1 });
      }
      notifyDisclosure(turn, toolName, result);
      return { status: 200, body: result };
    } catch (err) {
      stats.errorCount += 1;
      log("[memory-tool-bridge] tool error:", toolName, err?.message || String(err));
      return { status: 500, body: { ok: false, reason: "query_error" } };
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

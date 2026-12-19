// Shared OpenAI-compatible / DeepSeek chat-completions helper.
// Centralizes URL normalization, local-proxy detection & retry, balanced JSON extraction,
// and optional token_usage logging for auxiliary calls (safety audit, chime filter, router, distill).

import { recordTokenUsage } from "./memory.mjs";

export function buildChatCompletionsUrl(baseUrl) {
  const raw = String(baseUrl || "https://api.deepseek.com").trim().replace(/\/+$/, "");
  if (!raw) return "https://api.deepseek.com/chat/completions";
  if (/\/chat\/completions$/i.test(raw)) return raw;
  return `${raw}/chat/completions`;
}

export function isLocalEndpointUrl(baseUrl) {
  try {
    const u = new URL(buildChatCompletionsUrl(baseUrl));
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export function isAuxApiReady(cfg = {}) {
  const apiKey = String(cfg?.safetyAuditApiKey || "").trim();
  if (apiKey) return true;
  return isLocalEndpointUrl(cfg?.safetyAuditBaseUrl);
}

export function extractBalancedJsonObjects(input) {
  const s = String(input || "");
  const out = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        out.push(s.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

export function parseFirstJsonObject(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  for (const cand of extractBalancedJsonObjects(text)) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

function recordAuxUsage(data, { model, source, chatKey = "", durationMs = 0 }) {
  if (!source) return;
  const u = data?.usage;
  if (!u || typeof u !== "object") return;
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens) || 0;
  const cachedReadTokens = Number(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0) || 0;
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens) || 0;
  const thoughtTokens = Number(u.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens) || (inputTokens + outputTokens);
  if (totalTokens <= 0) return;
  // OpenAI/DeepSeek prompt_tokens already includes cached tokens; subtract so input+cachedRead isn't double-counted.
  const uncachedInput = Math.max(0, inputTokens - cachedReadTokens);
  recordTokenUsage({
    chatKey,
    model,
    backend: "aux-api",
    source,
    isSilent: false,
    inputTokens: uncachedInput,
    cachedReadTokens,
    outputTokens,
    thoughtTokens,
    totalTokens,
    estimated: false,
    durationMs,
  });
}

export async function callAuxChatCompletion({
  cfg = {},
  messages = [],
  temperature = 0,
  maxTokens = 96,
  timeoutMs = 8000,
  source = "",
  chatKey = "",
  ensureLocalProxy = null,
  onFallbackRetryBody = null,
} = {}) {
  const endpoint = buildChatCompletionsUrl(cfg.safetyAuditBaseUrl);
  const apiKey = String(cfg?.safetyAuditApiKey || "").trim();
  const model = String(cfg.safetyAuditModel || "deepseek-chat").trim() || "deepseek-chat";
  const isOfficialDeepSeek = /^https:\/\/api\.deepseek\.com\b/i.test(endpoint);

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const makeBody = (msgs) => {
    const body = {
      model,
      temperature,
      max_tokens: maxTokens,
      messages: msgs,
    };
    if (isOfficialDeepSeek) {
      body.response_format = { type: "json_object" };
    } else {
      body.reasoning_effort = "none";
    }
    return body;
  };

  const postOnce = async (msgs, reqTimeoutMs = timeoutMs) => {
    const startedAt = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), reqTimeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(makeBody(msgs)),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      recordAuxUsage(data, { model, source, chatKey, durationMs: Date.now() - startedAt });
      return data;
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    return await postOnce(messages);
  } catch (firstErr) {
    if (onFallbackRetryBody && (firstErr?.status === 400 || firstErr?.status === 422)) {
      const alt = onFallbackRetryBody(firstErr);
      if (alt) return await postOnce(alt.messages || messages, alt.timeoutMs || timeoutMs);
    }
    if (ensureLocalProxy && isLocalEndpointUrl(cfg.safetyAuditBaseUrl) && cfg.safetyAuditAutoStartScript) {
      const started = await ensureLocalProxy(cfg);
      if (started) return await postOnce(messages);
    }
    throw firstErr;
  }
}

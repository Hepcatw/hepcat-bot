// Pre-reset weekly memory audit: runs in an isolated temporary ACP session (low tier)
// 1-2 hours before Gemini weekly quota resets, deduplicating and pruning stale memories
// while strictly protecting permanent (tier 0) memories.

import { loadConfig, resolveModelId } from "../../../shared/config.mjs";
import {
  estimateTokensRough,
  getAppMeta,
  listAllMemories,
  recordTokenUsage,
  setAppMeta,
  supersedeMemory,
  updateMemoryContent,
} from "../../../shared/memory.mjs";
import { isTransientUpstreamReply } from "../../../shared/memory-distiller.mjs";
import { parseFirstJsonObject } from "../../../shared/json-extract.mjs";
import { sendFormattedQQMessage } from "../../../shared/outbound.mjs";
import { getCatWorkspaceDir } from "../../../shared/workspace.mjs";

const META_LAST_PROBE_AT = "weekly_mem_audit_last_probe_at";
const META_CACHED_RESET_MS = "weekly_mem_audit_next_reset_ms";
const META_DONE_RESET_KEY = "weekly_mem_audit_done_reset_key";

const PROBE_INTERVAL_MS = 6 * 3600_000;
const TRIGGER_WINDOW_MS = 2 * 3600_000;
const BATCH_SIZE = 150;

export function parseGeminiWeeklyResetMs(rawUsageText) {
  const lines = String(rawUsageText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let inGemini = false;
  for (const line of lines) {
    const boldGroup = line.match(/^-\s*\*\*(.+?)\*\*$/);
    if (boldGroup) {
      inGemini = /gemini/i.test(boldGroup[1]);
      continue;
    }
    const cols = line.includes("\t")
      ? line.split("\t").map((c) => c.trim())
      : line.split(/\s{2,}/).map((c) => c.trim());
    if (cols.length >= 4 && /gemini/i.test(cols[0]) && /week/i.test(cols[1])) {
      const parsed = parseResetTimeToMs(cols[3]);
      if (parsed > 0) return parsed;
    }
    if (inGemini && /week/i.test(line)) {
      const m = line.match(/resets\s+([^)]+)/i);
      if (m?.[1]) {
        const parsed = parseResetTimeToMs(m[1].trim());
        if (parsed > 0) return parsed;
      }
    }
  }
  return 0;
}

function parseResetTimeToMs(isoText) {
  const s = String(isoText || "").trim();
  if (!s) return 0;
  const cstMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s*(?:CST|Asia\/Shanghai|\+08:?00))?$/i);
  const dt = cstMatch
    ? new Date(`${cstMatch[1]}-${cstMatch[2]}-${cstMatch[3]}T${cstMatch[4]}:${cstMatch[5]}:${cstMatch[6] || "00"}+08:00`)
    : new Date(s);
  const ms = dt.getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

const AUDIT_PROMPT_HEADER = [
  "你是 QQ 机器人的每周记忆整理器。请在下面这批记忆中找出真正应该淘汰/合并的内容：",
  "1. supersedeIds：明显重复的旧条目、废占位符（如 `...`）、纯一次性水群梗或无意义吐槽。",
  "2. updates：若两条信息互补但重复，可保留一条并在 updates 里精炼合并（content 10~80字，保留时间前缀如有）。",
  "3. permanentIds：仅在标为 [永久/T0] 的条里确实出现明显废弃占位符（如 `...`）、已失效或纯无意义垃圾时才放进 supersedeIds；正常核心身份/偏好/规则必须保留！",
  '只输出纯 JSON：{"supersedeIds":[123],"updates":[{"id":456,"content":"精炼后"}],"permanentSuggestions":["可选提醒"]}',
].join("\n");

export function createWeeklyMemoryAuditor(ctx) {
  const {
    isAcpBackend,
    getAcpClient,
    cleanupOldConversation,
    reports,
    log,
  } = ctx;

  let running = false;

  async function runAuditNow(cfg, { resetKey = "" } = {}) {
    if (!isAcpBackend(cfg)) {
      log("[weekly-mem-audit] Skipped: requires ACP backend.");
      return { ok: false, reason: "not_acp" };
    }
    const allMems = listAllMemories(0, false).filter((m) => m.source !== "diary");
    if (allMems.length < 20) {
      return { ok: true, reviewed: allMems.length, superseded: 0, updated: 0, suggestions: [] };
    }

    const acp = getAcpClient({ isOwnerPrivate: false });
    const primaryModel = "gemini-helium-medium";
    const fallbackModel = resolveModelId({ ...cfg, thinkingLevel: "medium" });
    let activeModel = primaryModel;
    const sessionId = await acp.createSession({
      cwd: getCatWorkspaceDir(),
      mcpServers: [],
      model: activeModel,
    });

    let totalSuperseded = 0;
    let totalUpdated = 0;
    const suggestions = [];

    try {
      for (let i = 0; i < allMems.length; i += BATCH_SIZE) {
        const batch = allMems.slice(i, i + BATCH_SIZE);
        const editableIds = new Set(batch.map((m) => Number(m.id)));
        const lines = batch.map((m) => {
          const tTag = Number(m.tier) === 0 ? "永久/T0" : `T${m.tier}`;
          return `#${m.id} [${m.scope}] [${tTag}] ${m.subject || ""}: ${String(m.content || "").replace(/\s+/g, " ").trim()}`;
        });
        const prompt = `${AUDIT_PROMPT_HEADER}\n\n[记忆批次 ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(allMems.length / BATCH_SIZE)}]\n${lines.join("\n")}`;
        const startedAt = Date.now();
        let reply = await acp.prompt(sessionId, prompt, { timeoutMs: 90000, model: activeModel });
        if ((reply?.modelSwitchFailed || isTransientUpstreamReply(reply?.text)) && fallbackModel && activeModel !== fallbackModel) {
          log(`[weekly-mem-audit] Model ${activeModel} unavailable, falling back to ${fallbackModel}`);
          activeModel = fallbackModel;
          reply = await acp.prompt(sessionId, prompt, { timeoutMs: 90000, model: activeModel });
        }
        try {
          const u = reply?.usage;
          const dur = Number(reply?.durationMs) || (Date.now() - startedAt);
          if (u && u.totalTokens > 0) {
            recordTokenUsage({
              chatKey: "global",
              model: reply?.effectiveModel || activeModel,
              backend: "acp",
              source: "weekly_audit",
              isSilent: false,
              inputTokens: u.inputTokens,
              cachedReadTokens: u.cachedReadTokens,
              cachedWriteTokens: u.cachedWriteTokens,
              outputTokens: u.outputTokens,
              thoughtTokens: u.thoughtTokens,
              totalTokens: u.totalTokens,
              estimated: false,
              durationMs: dur,
            });
          } else {
            const estIn = estimateTokensRough(prompt);
            const estOut = estimateTokensRough(reply?.text || "");
            recordTokenUsage({
              chatKey: "global",
              model: reply?.effectiveModel || activeModel,
              backend: "acp",
              source: "weekly_audit",
              isSilent: false,
              inputTokens: estIn,
              outputTokens: estOut,
              totalTokens: estIn + estOut,
              estimated: true,
              durationMs: dur,
            });
          }
        } catch {}
        const parsed = parseFirstJsonObject(reply?.text || "");
        if (!parsed) continue;

        for (const rawId of (Array.isArray(parsed.supersedeIds) ? parsed.supersedeIds : [])) {
          const id = Number(rawId);
          if (!Number.isInteger(id) || !editableIds.has(id)) continue;
          try {
            supersedeMemory(id);
            totalSuperseded += 1;
          } catch {}
        }
        for (const upd of (Array.isArray(parsed.updates) ? parsed.updates : [])) {
          const id = Number(upd?.id);
          const content = String(upd?.content || "").trim();
          if (!Number.isInteger(id) || !editableIds.has(id) || content.length < 4) continue;
          try {
            const res = updateMemoryContent(id, content);
            if (res?.ok) totalUpdated += 1;
          } catch {}
        }
        for (const s of (Array.isArray(parsed.permanentSuggestions) ? parsed.permanentSuggestions : [])) {
          const clean = String(s || "").trim();
          if (clean && suggestions.length < 8) suggestions.push(clean);
        }
      }
    } finally {
      cleanupOldConversation(sessionId).catch(() => {});
    }

    if (resetKey) setAppMeta(META_DONE_RESET_KEY, resetKey);
    const summaryLines = [
      `🧹 周额度重置前记忆整理完成（独立会话 · medium 档）`,
      `· 审查记忆：${allMems.length} 条`,
      `· 淘汰重复/水梗/废条目：${totalSuperseded} 条`,
      `· 合并精炼：${totalUpdated} 条`,
      `· 永久记忆（T0）：已允许谨慎清理明显废条目/占位符`,
    ];
    if (suggestions.length > 0) {
      summaryLines.push("· 永久记忆复核建议：", ...suggestions.map((s) => `  - ${s}`));
    }
    log(`[weekly-mem-audit] Done: reviewed=${allMems.length}, superseded=${totalSuperseded}, updated=${totalUpdated}`);
    if (cfg.ownerQQ && !cfg.dryRun) {
      await sendFormattedQQMessage({
        targetType: "private",
        targetId: String(cfg.ownerQQ),
        text: summaryLines.join("\n"),
        isOwner: true,
      }).catch(() => {});
    }
    return { ok: true, reviewed: allMems.length, superseded: totalSuperseded, updated: totalUpdated, suggestions };
  }

  async function checkWeeklyMemoryAuditTick() {
    if (running) return;
    running = true;
    try {
      const cfg = loadConfig();
      if (cfg.paused || !cfg.ownerQQ || !isAcpBackend(cfg)) return;
      const now = Date.now();
      let resetMs = Number(getAppMeta(META_CACHED_RESET_MS)) || 0;
      const lastProbeAt = Number(getAppMeta(META_LAST_PROBE_AT)) || 0;

      if (!resetMs || resetMs <= now || now - lastProbeAt >= PROBE_INTERVAL_MS) {
        setAppMeta(META_LAST_PROBE_AT, String(now));
        const fakeEvt = { message_type: "private", user_id: String(cfg.ownerQQ) };
        const snap = await reports.queryQuotaSnapshot(fakeEvt, cfg).catch(() => null);
        const parsedMs = parseGeminiWeeklyResetMs(snap?.raw || "");
        if (parsedMs > 0) {
          resetMs = parsedMs;
          setAppMeta(META_CACHED_RESET_MS, String(resetMs));
        }
      }

      if (!resetMs || resetMs <= now) return;
      const remainMs = resetMs - now;
      if (remainMs > TRIGGER_WINDOW_MS) return;
      const resetKey = String(resetMs);
      if (getAppMeta(META_DONE_RESET_KEY) === resetKey) return;

      log(`[weekly-mem-audit] Gemini weekly reset in ${Math.round(remainMs / 60000)}m; starting isolated audit...`);
      await runAuditNow(cfg, { resetKey });
    } catch (err) {
      log("[weekly-mem-audit] Tick error:", err?.message || String(err));
    } finally {
      running = false;
    }
  }

  return { checkWeeklyMemoryAuditTick, runAuditNow };
}

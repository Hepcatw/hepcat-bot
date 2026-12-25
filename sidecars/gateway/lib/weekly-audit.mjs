// Pre-reset weekly memory audit: runs in an isolated temporary ACP session (low tier)
// 1-2 hours before Gemini weekly quota resets, deduplicating and pruning stale memories
// while strictly protecting permanent (tier 0) memories.

import { loadConfig, resolveModelId } from "../../../shared/config.mjs";
import { cosineSimilarity } from "../../../shared/local-vector.mjs";
import {
  estimateTokensRough,
  getAppMeta,
  listActiveMemoriesWithEmbeddings,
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
const AUDIT_CLUSTER_SIM_THRESHOLD = 0.82;
const AUDIT_MAX_ITEMS_PER_BATCH = 60;
const AUDIT_MAX_CLUSTERS = 60;
const AUDIT_MAX_UNEMBEDDED = 40;

const JUNK_PLACEHOLDER_RE = /^(?:[\s.…·\-_,，。!?！？~～]+|placeholder|test|测试|无|暂无|待补充|内容|事实)$/i;

export function selectWeeklyAuditCandidates(
  memories = [],
  {
    simThreshold = AUDIT_CLUSTER_SIM_THRESHOLD,
    maxClusters = AUDIT_MAX_CLUSTERS,
    maxUnembedded = AUDIT_MAX_UNEMBEDDED,
  } = {},
) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return { junkItems: [], clusters: [], unembeddedItems: [], totalCandidates: 0 };
  }

  const junkItems = [];
  const junkIds = new Set();
  const unembeddedItems = [];
  const normTextMap = new Map(); // bucketKey::normText -> memory[]

  const normContent = (s) => String(s || "").replace(/\s+/g, "").replace(/[\p{P}\p{S}]+/gu, "").toLowerCase();

  // 1. Rule-based junk & exact normalized duplicate detection (0 token)
  const buckets = new Map(); // groupKey -> memory[]
  for (const m of memories) {
    const raw = String(m.content || "").replace(/\s+/g, " ").trim();
    const clean = normContent(raw);
    if (clean.length < 4 || JUNK_PLACEHOLDER_RE.test(raw)) {
      junkItems.push(m);
      junkIds.add(Number(m.id));
      continue;
    }
    const aboutKey = String(m.about_qq || "").trim();
    const bucketKey = aboutKey ? `u:${aboutKey}` : `s:${String(m.scope || "global")}`;
    let arr = buckets.get(bucketKey);
    if (!arr) {
      arr = [];
      buckets.set(bucketKey, arr);
    }
    arr.push(m);

    const exactKey = `${bucketKey}::${clean}`;
    let dupArr = normTextMap.get(exactKey);
    if (!dupArr) {
      dupArr = [];
      normTextMap.set(exactKey, dupArr);
    }
    dupArr.push(m);

    if (!m.embeddingVec && unembeddedItems.length < maxUnembedded) {
      unembeddedItems.push(m);
    }
  }

  // 2. 0-token local ONNX cosine similarity clustering within each bucket (Union-Find)
  const clusters = [];
  const clusteredIds = new Set();

  for (const [, list] of buckets.entries()) {
    if (list.length < 2) continue;
    const n = list.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };

    const pairMaxSim = new Map(); // rootIdx -> maxSim
    for (let i = 0; i < n; i += 1) {
      const vi = list[i].embeddingVec;
      const ni = normContent(list[i].content);
      for (let j = i + 1; j < n; j += 1) {
        let sim = 0;
        if (ni && ni === normContent(list[j].content)) {
          sim = 1.0;
        } else if (vi && list[j].embeddingVec) {
          sim = cosineSimilarity(vi, list[j].embeddingVec);
        }
        if (sim >= simThreshold) {
          union(i, j);
          const r = find(i);
          pairMaxSim.set(r, Math.max(pairMaxSim.get(r) || 0, sim));
        }
      }
    }

    const groups = new Map();
    for (let i = 0; i < n; i += 1) {
      const r = find(i);
      let g = groups.get(r);
      if (!g) {
        g = [];
        groups.set(r, g);
      }
      g.push(list[i]);
    }

    for (const [r, items] of groups.entries()) {
      if (items.length < 2) continue;
      let maxSim = pairMaxSim.get(r) || simThreshold;
      for (const it of items) clusteredIds.add(Number(it.id));
      clusters.push({ maxSim, items });
    }
  }

  clusters.sort((a, b) => b.maxSim - a.maxSim || b.items.length - a.items.length);
  const selectedClusters = clusters.slice(0, maxClusters);
  const selectedClusterIds = new Set();
  for (const c of selectedClusters) {
    for (const it of c.items) selectedClusterIds.add(Number(it.id));
  }
  const filteredUnembedded = unembeddedItems.filter(
    (m) => !junkIds.has(Number(m.id)) && !selectedClusterIds.has(Number(m.id)),
  );

  const totalCandidates = junkItems.length + selectedClusterIds.size + filteredUnembedded.length;
  return {
    junkItems,
    clusters: selectedClusters,
    unembeddedItems: filteredUnembedded,
    totalCandidates,
  };
}

function packAuditBatches({ junkItems = [], clusters = [], unembeddedItems = [] }, maxItemsPerBatch = AUDIT_MAX_ITEMS_PER_BATCH) {
  const batches = [];
  let cur = { items: [], lines: [] };
  const flush = () => {
    if (cur.items.length > 0) {
      batches.push(cur);
      cur = { items: [], lines: [] };
    }
  };
  const fmtMem = (m) => {
    const tTag = Number(m.tier) === 0 ? "永久/T0" : `T${m.tier}`;
    return `#${m.id} [${m.scope}] [${tTag}] ${m.subject || ""}: ${String(m.content || "").replace(/\s+/g, " ").trim()}`;
  };

  if (junkItems.length > 0) {
    cur.lines.push("[疑似废条目/占位符]");
    for (const m of junkItems) {
      if (cur.items.length >= maxItemsPerBatch) {
        flush();
        cur.lines.push("[疑似废条目/占位符(续)]");
      }
      cur.items.push(m);
      cur.lines.push(fmtMem(m));
    }
  }

  for (let idx = 0; idx < clusters.length; idx += 1) {
    const c = clusters[idx];
    if (cur.items.length > 0 && cur.items.length + c.items.length > maxItemsPerBatch) {
      flush();
    }
    cur.lines.push(`[相似簇 #${idx + 1} sim=${c.maxSim.toFixed(2)}]`);
    for (const m of c.items) {
      cur.items.push(m);
      cur.lines.push(fmtMem(m));
    }
  }

  if (unembeddedItems.length > 0) {
    if (cur.items.length > 0 && cur.items.length + unembeddedItems.length > maxItemsPerBatch) {
      flush();
    }
    cur.lines.push("[待向量化抽检]");
    for (const m of unembeddedItems) {
      if (cur.items.length >= maxItemsPerBatch) {
        flush();
        cur.lines.push("[待向量化抽检(续)]");
      }
      cur.items.push(m);
      cur.lines.push(fmtMem(m));
    }
  }

  flush();
  return batches;
}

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
  "你是 QQ 机器人的每周记忆整理器。请在下面这批记忆中找出真正应该淘汰或合并的内容：",
  "1. supersedeIds：明显重复的旧条目、废占位符（如 `...`）、纯一次性水群梗或无意义吐槽。",
  "2. updates：若两条信息互补但重复，可保留一条并在 updates 里精炼合并（content 10~80字，保留时间前缀如有）。",
  "3. 永久记忆 [永久/T0]：正常核心身份/偏好/规则必须保留；仅在明显为废占位符或纯垃圾时才放进 supersedeIds；若拿不准但疑似过时或冲突，写入 permanentSuggestions 提醒主人复核。",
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
    const allMems = listActiveMemoriesWithEmbeddings();
    if (allMems.length < 20) {
      return { ok: true, reviewed: allMems.length, candidates: 0, superseded: 0, updated: 0, suggestions: [] };
    }

    const pre = selectWeeklyAuditCandidates(allMems);
    const batches = packAuditBatches(pre, AUDIT_MAX_ITEMS_PER_BATCH);
    if (batches.length === 0) {
      if (resetKey) setAppMeta(META_DONE_RESET_KEY, resetKey);
      log(`[weekly-mem-audit] Local ONNX pre-filter scanned ${allMems.length} memories: 0 duplicate/junk candidates (0 LLM tokens used).`);
      return { ok: true, reviewed: allMems.length, candidates: 0, superseded: 0, updated: 0, suggestions: [] };
    }

    const acp = getAcpClient({ isOwnerPrivate: false });
    const primaryModel = "gemini-helium-low";
    const fallbackModel = resolveModelId({ ...cfg, thinkingLevel: "low" });
    let activeModel = primaryModel;

    const runIsolatedBatch = async (promptText, modelToUse) => {
      let sid = "";
      try {
        sid = await acp.createSession({
          cwd: getCatWorkspaceDir(),
          mcpServers: [],
          model: modelToUse,
        });
        return await acp.prompt(sid, promptText, { timeoutMs: 90000, model: modelToUse });
      } finally {
        if (sid && cleanupOldConversation) {
          cleanupOldConversation(sid).catch(() => {});
        }
      }
    };

    let totalSuperseded = 0;
    let totalUpdated = 0;
    const suggestions = [];

    for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
      const batch = batches[bIdx];
      const editableIds = new Set(batch.items.map((m) => Number(m.id)));
      const prompt = `${AUDIT_PROMPT_HEADER}\n\n[向量预筛批次 ${bIdx + 1}/${batches.length} · 候选 ${batch.items.length}/${allMems.length} 条]\n${batch.lines.join("\n")}`;
      const startedAt = Date.now();
      let reply = await runIsolatedBatch(prompt, activeModel);
      if ((reply?.modelSwitchFailed || isTransientUpstreamReply(reply?.text)) && fallbackModel && activeModel !== fallbackModel) {
        log(`[weekly-mem-audit] Model ${activeModel} unavailable, falling back to ${fallbackModel}`);
        activeModel = fallbackModel;
        reply = await runIsolatedBatch(prompt, activeModel);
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

    if (resetKey) setAppMeta(META_DONE_RESET_KEY, resetKey);
    const summaryLines = [
      `🧹 周额度重置前记忆整理完成（ONNX 预聚类 + 每批独立会话 · low 档）`,
      `· 扫描总量：${allMems.length} 条 → 本地向量预筛候选：${pre.totalCandidates} 条（${pre.clusters.length} 相似簇 / ${pre.junkItems.length} 废条目，分 ${batches.length} 批）`,
      `· 淘汰重复/水梗/废条目：${totalSuperseded} 条`,
      `· 合并精炼：${totalUpdated} 条`,
      `· 永久记忆（T0）：已允许谨慎清理明显废条目/占位符`,
    ];
    if (suggestions.length > 0) {
      summaryLines.push("· 永久记忆复核建议：", ...suggestions.map((s) => `  - ${s}`));
    }
    log(`[weekly-mem-audit] Done: reviewed=${allMems.length}, candidates=${pre.totalCandidates}, batches=${batches.length}, superseded=${totalSuperseded}, updated=${totalUpdated}`);
    if (cfg.ownerQQ && !cfg.dryRun) {
      await sendFormattedQQMessage({
        targetType: "private",
        targetId: String(cfg.ownerQQ),
        text: summaryLines.join("\n"),
        isOwner: true,
      }).catch(() => {});
    }
    return { ok: true, reviewed: allMems.length, candidates: pre.totalCandidates, batches: batches.length, superseded: totalSuperseded, updated: totalUpdated, suggestions };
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

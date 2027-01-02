import { getShanghaiHour } from "../../../shared/shanghai-time.mjs";
// Periodic background tasks (proactive chat, memory distill, weekly cleanup).
import fs from "node:fs";
import os from "node:os";
import { backgroundPrompt } from "./background-usage.mjs";
import { loadConfig, resolveModelId } from "../../../shared/config.mjs";
import { runMimicStyleEvolution, runPersonaCardEvolution } from "../../../shared/mimic.mjs";
import {
  DISTILL_SYSTEM_PROMPT,
  compilePersonWikiCards,
  extractDistillJson,
  isTransientUpstreamReply,
  runMemoryDistillCycle,
  runMemoryMaintenanceCycle,
} from "../../../shared/memory-distiller.mjs";
import { getCatWorkspaceDir } from "../../../shared/workspace.mjs";
import {
  buildMemoryAssoc,
  getAppMeta,
  getForgetVersion,
  runWeeklyChatLogClearIfDue,
  setAppMeta,
  syncPendingMemoryEmbeddings,
} from "../../../shared/memory.mjs";
import {
  createFactAuditor,
  getSharedShadowBudgetPool,
  registerDefaultFactAuditorProvider,
  resolveAuditConfig,
} from "../../../shared/memcore/fact-auditor.mjs";
import { drainPendingInlineMemories, registerPendingInlineAuditorFactory } from "../../../shared/outbound.mjs";

export function createScheduledTasks(ctx) {
  const {
    execFileAsync,
    resolveAgyBinary,
    getSelfId,
    getNextProactiveAt,
    setNextProactiveAt,
    setLastProactiveAt,
    getProactiveSentSinceOwner,
    setProactiveSentSinceOwner,
    getLastOwnerActivityAt,
    getLastDistillTickAt,
    setLastDistillTickAt,
    scheduleNextProactive,
    buildProactiveContext,
    dispatchToAntigravity,
    isAcpBackend,
    getAcpClient,
    cleanupOldConversation,
    log,
  } = ctx;

  function isQuietHour(hour, startH, endH) {
    if (startH === endH) return false;
    if (startH < endH) return hour >= startH && hour < endH;
    return hour >= startH || hour < endH;
  }

  let proactiveTickRunning = false;
  let distillTickRunning = false;
  let distillRunInFlight = false;

  async function checkProactiveTick() {
    if (proactiveTickRunning) return;
    proactiveTickRunning = true;
    try {
      const cfg = loadConfig();
      if (!cfg.proactiveEnabled || cfg.paused || cfg.dryRun || !cfg.ownerQQ) return;
      if (getProactiveSentSinceOwner()) return;

      const now = Date.now();
      const hour = getShanghaiHour(now);
      if (isQuietHour(hour, Number(cfg.proactiveQuietStart ?? 23), Number(cfg.proactiveQuietEnd ?? 8))) {
        if (getNextProactiveAt() && now >= getNextProactiveAt()) {
          setNextProactiveAt(0);
        }
        return;
      }

      const minIntervalMs = Math.max(10, Number(cfg.proactiveIntervalMin) || 120) * 60000;
      if (!getNextProactiveAt()) {
        if (now - getLastOwnerActivityAt() >= minIntervalMs) {
          // Exited quiet hours or already past min interval: add a small random delay (5~60m)
          setNextProactiveAt(now + (5 + Math.floor(Math.random() * 55)) * 60000);
        } else {
          setNextProactiveAt(scheduleNextProactive(getLastOwnerActivityAt(), cfg));
        }
        log(`Proactive scheduled for ${new Date(getNextProactiveAt()).toLocaleTimeString("zh-CN", { hour12: false })}`);
        return;
      }

      if (now - getLastOwnerActivityAt() < minIntervalMs || now < getNextProactiveAt()) {
        return;
      }

      setLastProactiveAt(now);
      setProactiveSentSinceOwner(true);
      setNextProactiveAt(0);
      const idleMin = Math.round((now - getLastOwnerActivityAt()) / 60000);
      log(`Proactive trigger firing (idle ${idleMin}m)`);
      const chatKey = `private:${cfg.ownerQQ}`;
      await dispatchToAntigravity(
        chatKey,
        ({ convId }) => {
          const { lines: contextLines, seenLogIds } = buildProactiveContext(chatKey, convId, now);
          const lines = [
            `[QQ_BRIDGE] ${chatKey} isOwner=true proactive=true`,
            ...contextLines,
          ];
          const bjNow = new Date(now + 8 * 3600 * 1000);
          const hh = String(bjNow.getUTCHours()).padStart(2, "0");
          const mm = String(bjNow.getUTCMinutes()).padStart(2, "0");
          const hNum = bjNow.getUTCHours();
          const period = hNum < 6 ? "凌晨" : hNum < 9 ? "早上" : hNum < 12 ? "上午" : hNum < 14 ? "中午" : hNum < 18 ? "下午" : hNum < 20 ? "傍晚" : hNum < 23 ? "晚上" : "深夜";
          lines.push(`- [PROACTIVE] 北京时间 ${hh}:${mm}（${period}）· 距老大上次发言 ${idleMin} 分钟（结合时段/未完话题或记忆随口分享小事或轻量关心 1~2 句，禁机械早安晚安打卡；不宜打扰回 NO_REPLY）`);
          return { text: lines.join("\n"), seenLogIds };
        },
        {
          targetType: "private",
          targetId: cfg.ownerQQ,
        },
        {
          isOwner: true,
          isRestricted: false,
          source: "proactive",
        },
      );
    } catch (err) {
      log("Proactive tick error:", err?.message || String(err));
    } finally {
      proactiveTickRunning = false;
    }
  }


  function resolveBgModels(cfg, tier = "low") {
    const primary = `gemini-helium-${tier}`;
    const fallback = resolveModelId({ ...cfg, thinkingLevel: tier });
    return { primary, fallback: fallback && fallback !== primary ? fallback : "" };
  }

  // One stateless request per attempt. A prompt that failed halfway through
  // must not become context for the fallback model or the next batch.
  function isolatedRequest(cfg, source, timeoutMs) {
    const client = getAcpClient({ isBackground: true });
    const { primary, fallback } = resolveBgModels(cfg, "low");
    let model = primary;
    const distill = source === "memory_distill";
    async function request(text, chatKey, version) {
      const isAborted = () => {
        const current = loadConfig();
        return version!==getForgetVersion() || (!cfg.paused && current.paused) || (!cfg.dryRun && current.dryRun);
      };
      if (isAborted()) throw Object.assign(Error("Memory policy changed"),{retry:false,code:"DISTILL_MODEL_UNAVAILABLE"});
      try {
        const reply = await backgroundPrompt(client,null,text,{
          cfg,model,timeoutMs,source,chatKey,isAborted,cleanupOldConversation,
          sessionOptions:{cwd:getCatWorkspaceDir(),mcpServers:[],model,isBackground:true},
        });
        const raw = String(reply?.text || "").trim();
        const interrupted = reply?.aborted || reply?.cancelled || reply?.canceled || reply?.truncated || reply?.timedOut;
        if (interrupted || reply?.modelSwitchFailed || reply?.requestSent === false || !raw) {
          const error = new Error(source + ": no complete response from " + model);
          error.code = "DISTILL_MODEL_UNAVAILABLE";
          error.globalUnavailable = Boolean(reply?.modelSwitchFailed || (!interrupted && reply?.requestSent===false));
          error.retry = !interrupted;
          throw error;
        }
        // Validate the structured result before checking quota-related text.
        // A quoted HTTP error inside a valid fact must never trigger a retry.
        if (distill) return extractDistillJson(raw);
        if (isTransientUpstreamReply(raw,{wiki:source === "wiki_compile"})) {
          const error = new Error(source + ": upstream unavailable");
          error.code = "DISTILL_QUOTA_OR_TRANSIENT";
          throw error;
        }
        return raw;
      } catch (cause) {
        // A failed provider call cannot be repaired by splitting the same
        // Wiki batch into one paid request per person. Preserve typed errors.
        if (source !== "wiki_compile" || cause?.code === "DISTILL_MODEL_UNAVAILABLE"
            || cause?.code === "DISTILL_QUOTA_OR_TRANSIENT") throw cause;
        const error = new Error("Wiki model request failed", {cause});
        error.code = "DISTILL_MODEL_UNAVAILABLE";
        error.retry = false;
        throw error;
      }
    }
    return async (text, chatKey) => {
      const version = getForgetVersion();
      try {
        return await request(text, chatKey, version);
      } catch (error) {
        const retryable = error?.code === "DISTILL_QUOTA_OR_TRANSIENT" || error?.retry === true
          || (distill && error?.retry !== false && error?.code !== "DISTILL_JSON_PARSE");
        if (!retryable || !fallback || model === fallback || client.closed) throw error;
        log(source + " failed on " + model + ", retrying on " + fallback);
        model = fallback;
        return request(text, chatKey, version);
      }
    };
  }

  // R16-6 & R16-7: Shared per-(account, mode, backend) fact auditor with structured provider usage,
  // cancellation forwarding, fallback attempt accounting, and cross-instance shadow budget pool!
  const sharedAuditors = new Map();

  function mergeProviderUsage(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const sum = (k) => (Number(a[k]) || 0) + (Number(b[k]) || 0);
    return {
      inputTokens: sum("inputTokens"),
      cachedReadTokens: sum("cachedReadTokens"),
      cachedWriteTokens: sum("cachedWriteTokens"),
      outputTokens: sum("outputTokens"),
      thoughtTokens: sum("thoughtTokens"),
      totalTokens: sum("totalTokens"),
    };
  }

  function createStructuredCloudAuditFn(accountKey, auditMode, { initialPaused = false, initialDryRun = false } = {}) {
    return async (prompt, { kind = "audit", isShadow = false, isAborted = null } = {}) => {
      const liveCfg = loadConfig();
      const liveAccount = String(liveCfg?.botQQ || "").trim();
      const liveMode = resolveAuditConfig(liveCfg).mode;
      const checkAborted = () => {
        if (typeof isAborted === "function" && isAborted()) return true;
        const cur = loadConfig();
        if (String(cur?.botQQ || "").trim() !== accountKey) return true;
        if (resolveAuditConfig(cur).mode !== auditMode) return true;
        if ((!initialPaused && cur.paused) || (!initialDryRun && cur.dryRun)) return true;
        return false;
      };
      if (liveAccount !== accountKey || liveMode !== auditMode || checkAborted()) {
        return { text: "", aborted: true, requestSent: false, attempts: 0, fallbackAttempts: 0, usage: null };
      }
      if (!isAcpBackend?.(liveCfg) || !getAcpClient) {
        return { text: "", aborted: false, requestSent: false, attempts: 0, fallbackAttempts: 0, usage: null };
      }
      const client = getAcpClient({ isBackground: true });
      const { primary, fallback } = resolveBgModels(liveCfg, "low");
      const source = isShadow ? "memory_fact_audit_shadow" : "memory_fact_audit";
      let attempts = 0;
      let fallbackAttempts = 0;
      let mergedUsage = null;

      const requestBotId = liveAccount || String(getSelfId?.() || "").trim();
      const callOnce = async (modelId) => {
        const reply = await backgroundPrompt(client, null, prompt, {
          cfg: liveCfg,
          botId: requestBotId,
          model: modelId,
          timeoutMs: isShadow ? 15000 : 45000,
          source,
          chatKey: kind || "fact-audit",
          isAborted: checkAborted,
          skipBusy: isShadow,
          cleanupOldConversation,
          sessionOptions: { cwd: getCatWorkspaceDir(), mcpServers: [], model: modelId, isBackground: true },
        });
        if (reply?.requestSent !== false) attempts += 1;
        if (reply?.usage && typeof reply.usage === "object") {
          mergedUsage = mergeProviderUsage(mergedUsage, {
            inputTokens: reply.usage.inputTokens ?? reply.usage.input_tokens ?? 0,
            cachedReadTokens: reply.usage.cachedReadTokens ?? reply.usage.cacheReadTokens ?? reply.usage.cachedInputTokens ?? 0,
            cachedWriteTokens: reply.usage.cachedWriteTokens ?? reply.usage.cacheWriteTokens ?? 0,
            outputTokens: reply.usage.outputTokens ?? reply.usage.output_tokens ?? 0,
            thoughtTokens: reply.usage.thoughtTokens ?? reply.usage.thought_tokens ?? 0,
            totalTokens: reply.usage.totalTokens ?? reply.usage.total_tokens ?? 0,
          });
        }
        return reply;
      };

      let reply = null;
      let primaryFailed = false;
      let fallbackFailed = false;
      try {
        reply = await callOnce(primary);
      } catch (err) {
        primaryFailed = true;
        if (err?.requestSent !== false) attempts += 1;
        reply = { text: "", requestSent: err?.requestSent !== false };
      }
      const interrupted = Boolean(reply?.aborted || reply?.cancelled || reply?.canceled || reply?.timedOut || reply?.truncated);
      const rawText = String(reply?.text || "").trim();
      const shouldFallback = !checkAborted() && !interrupted && !client.closed
        && Boolean(fallback && fallback !== primary)
        && (primaryFailed || reply?.modelSwitchFailed || (reply?.requestSent !== false && (!rawText || isTransientUpstreamReply(rawText))));
      if (shouldFallback) {
        const attemptsBeforeFallback = attempts;
        try {
          reply = await callOnce(fallback);
        } catch (err) {
          fallbackFailed = true;
          if (err?.requestSent !== false) attempts += 1;
          reply = { text: "", requestSent: err?.requestSent !== false };
        }
        // R20-2: Only count a fallback attempt if the fallback actually sent a provider request.
        if (attempts > attemptsBeforeFallback) fallbackAttempts += 1;
      }
      return {
        text: fallbackFailed ? "" : String(reply?.text || ""),
        aborted: Boolean(reply?.aborted || checkAborted()),
        cancelled: Boolean(reply?.cancelled || reply?.canceled),
        timedOut: Boolean(reply?.timedOut),
        truncated: Boolean(reply?.truncated),
        modelSwitchFailed: Boolean(reply?.modelSwitchFailed),
        requestSent: attempts > 0,
        attempts,
        fallbackAttempts,
        usage: mergedUsage,
      };
    };
  }

  function buildFactAuditorForConfig(cfg) {
    if (typeof resolveAuditConfig !== "function" || typeof createFactAuditor !== "function") return null;
    const auditCfg = resolveAuditConfig(cfg);
    if (auditCfg.mode === "local") return null;
    const accountKey = String(cfg?.botQQ || "").trim();
    const cacheAccount = accountKey || "default";
    const cacheKey = `${cacheAccount}:${auditCfg.mode}:${String(cfg?.agentBackend || "auto")}:${Boolean(cfg?.paused)}:${Boolean(cfg?.dryRun)}`;
    const shadowPool = typeof getSharedShadowBudgetPool === "function"
      ? getSharedShadowBudgetPool(`${cacheAccount}:${auditCfg.mode}`, {
          maxInFlight: Math.max(1, Number(cfg?.memoryAuditShadowConcurrency) || 2),
          maxCallsPerWindow: Math.max(1, Number(cfg?.memoryAuditShadowHourlyCalls) || 100),
          maxTokensPerWindow: Math.max(1000, Number(cfg?.memoryAuditShadowHourlyTokens) || 200_000),
          windowMs: 3600_000,
        })
      : null;
    if (sharedAuditors.has(cacheKey)) return sharedAuditors.get(cacheKey);
    const auditor = createFactAuditor({
      mode: auditCfg.mode,
      awaitShadow: false,
      shadowPool,
      cloudAuditFn: createStructuredCloudAuditFn(accountKey, auditCfg.mode, {
        initialPaused: Boolean(cfg?.paused),
        initialDryRun: Boolean(cfg?.dryRun),
      }),
      onShadowComplete: ({ kind, comparison }) => {
        if (comparison && (comparison.localApproveCloudReject > 0 || comparison.localRejectCloudApprove > 0 || comparison.cloudUnknown > 0)) {
          log(`[fact-audit][shadow] kind=${kind} total=${comparison.total} bothOk=${comparison.bothApprove} bothRej=${comparison.bothReject} locOkCldRej=${comparison.localApproveCloudReject} locRejCldOk=${comparison.localRejectCloudApprove} cldUnk=${comparison.cloudUnknown} locMs=${comparison.localLatencyMs} cldMs=${comparison.cloudLatencyMs}`);
        }
      },
    });
    sharedAuditors.set(cacheKey, auditor);
    return auditor;
  }

  if (typeof registerDefaultFactAuditorProvider === "function") {
    registerDefaultFactAuditorProvider((c) => buildFactAuditorForConfig(c));
  }
  if (typeof registerPendingInlineAuditorFactory === "function") {
    registerPendingInlineAuditorFactory((c) => buildFactAuditorForConfig(c));
  }

  async function runDistillNow(cfg, { force = false, drainAll = false } = {}) {
    if (!force && cfg.memoryDistillEnabled === false) {
      return { ok: false, reason: "disabled", results: [] };
    }
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, reason: "acp_not_ready", results: [] };
    }
    if (distillRunInFlight) {
      return { ok: false, reason: "busy", results: [] };
    }
    distillRunInFlight = true;
    try {
      const request = isolatedRequest(cfg,"memory_distill",90000);
      const customDistillFn = (userPrompt,chatKey,sysPrompt) =>
        request((sysPrompt || DISTILL_SYSTEM_PROMPT) + "\n\n" + userPrompt, chatKey);
      const factAuditor = buildFactAuditorForConfig(cfg);
      return await runMemoryDistillCycle(cfg, {
        selfId:getSelfId(), force, drainAll, log, customDistillFn, ...(factAuditor ? { factAuditor } : {}), sourceLabel:"self-distill",
      });
    } finally {
      distillRunInFlight = false;
    }
  }

  function isolatedSummary(cfg, source, timeoutMs = 60000) {
    const request = isolatedRequest(cfg,source,timeoutMs);
    return (userPrompt,sysPrompt) => request(sysPrompt + "\n\n" + userPrompt);
  }

  async function runMaintenanceNow(cfg, { force = false, skipWiki = false } = {}) {
    const customAbstractFn = cfg.memoryCompressEnabled && isAcpBackend?.(cfg) && getAcpClient
      ? isolatedSummary(cfg,"memory_maintain") : null;
    const maintRes = await runMemoryMaintenanceCycle(cfg, { force, log, customAbstractFn });
    if (!skipWiki && maintRes?.ran && customAbstractFn && cfg.memoryDistillEnabled !== false) {
      try {
        const wikiRes = await runWikiCompileNow(cfg, { force: false, maxPeople: 8 });
        if (wikiRes?.compiled > 0) maintRes.wikiCompiled = wikiRes.compiled;
      } catch (err) {
        log("Wiki compile in maintenance error:", err?.message || String(err));
      }
    }
    return maintRes;
  }

  async function runWikiCompileNow(cfg, { userId = "", force = false, maxPeople = 12 } = {}) {
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, reason: "acp_not_ready", compiled: 0, results: [] };
    }
    const customCompileFn = isolatedSummary(cfg,"wiki_compile");
    const factAuditor = buildFactAuditorForConfig(cfg);
    return compilePersonWikiCards(cfg, { userId, force, maxPeople, customCompileFn, ...(factAuditor ? { factAuditor } : {}), log, requireTA: true });
  }

  async function runMimicEvolveNow(cfg, { force = false } = {}) {
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, ran: false, reason: "no_backend" };
    }
    const customSummarizeFn = isolatedSummary(cfg,"mimic_evolve");
    return runMimicStyleEvolution(cfg, { force, log, customSummarizeFn });
  }

  async function runMimicCardEvolveNow(cfg, { force = false } = {}) {
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, ran: false, reason: "no_backend" };
    }
    const customSummarizeFn = isolatedSummary(cfg,"mimic_card_evolve",90000);
    return runPersonaCardEvolution(cfg, { force, log, customSummarizeFn });
  }

  async function checkMemoryDistillTick() {
    if (distillTickRunning) return;
    distillTickRunning = true;
    try {
      const cfg = loadConfig();
      if (cfg.paused || cfg.dryRun) return;
      // Lightweight 10m poll so active chats hitting 200 filtered lines trigger promptly,
      // while quieter chats still honor their per-chat memoryDistillIntervalMin (default 2h).
      const pollMs = Math.min(10 * 60 * 1000, Math.max(60 * 1000, Number(cfg.memoryDistillIntervalMin ?? 120) * 60 * 1000));
      const now = Date.now();
      if (now - getLastDistillTickAt() < pollMs) return;
      setLastDistillTickAt(now);
      const embeddingSyncEnabled = cfg.memoryEmbeddingSyncEnabled !== false;
      if (typeof drainPendingInlineMemories === "function") {
        const inlineAuditor = buildFactAuditorForConfig(cfg);
        await drainPendingInlineMemories({ ...(inlineAuditor ? { factAuditor: inlineAuditor } : {}), cfg }).catch(() => null);
      }
      const vecSync = embeddingSyncEnabled
        ? await syncPendingMemoryEmbeddings(30).catch(() => null)
        : null;
      if (vecSync?.synced > 0) {
        log(`Local ONNX synced ${vecSync.synced} memory embeddings.`);
      }
      const distillRes = await runDistillNow(cfg, { force: false });
      const hadNewMems = Array.isArray(distillRes?.results)
        && distillRes.results.some((r) => (r?.saved || 0) > 0 || (r?.updated || 0) > 0 || (r?.superseded || 0) > 0);
      let postSyncCount = 0;
      if (hadNewMems && embeddingSyncEnabled) {
        const postSync = await syncPendingMemoryEmbeddings(30).catch(() => null);
        postSyncCount = postSync?.synced || 0;
        if (postSyncCount > 0) {
          log(`Local ONNX synced ${postSyncCount} post-distill memory embeddings.`);
        }
      }
      const autoAssocAllowed = embeddingSyncEnabled
        && cfg.assocEnabled !== false
        && (cfg.memoryOnDemandTools === false || cfg.assocAutoRebuild === true);
      if (autoAssocAllowed && ((vecSync?.synced || 0) > 0 || postSyncCount > 0 || hadNewMems)) {
        try {
          const assocRes = await buildMemoryAssoc();
          if (assocRes?.ok && !assocRes.skipped) {
            log(`Memory assoc rebuilt: nodes=${assocRes.nodes}, edges=${assocRes.edges}`);
          }
        } catch (err) {
          log("Memory assoc rebuild error:", err?.message || String(err));
        }
      }
      let wikiCheckedThisTick = false;
      if (cfg.memoryDistillEnabled !== false) {
        try {
          const lastWikiAt = Number(getAppMeta("last_auto_wiki_compile_at")) || 0;
          const wikiIntervalMs = 30 * 60 * 1000;
          if (hadNewMems || !lastWikiAt || now - lastWikiAt >= wikiIntervalMs) {
            wikiCheckedThisTick = true;
            const wikiRes = await runWikiCompileNow(cfg, { force: false, maxPeople: 6 });
            setAppMeta("last_auto_wiki_compile_at", String(Date.now()));
            if (wikiRes?.compiled > 0) {
              log(`Auto-compiled ${wikiRes.compiled} person Wiki card(s).`);
            }
          }
        } catch (err) {
          log("Auto Wiki compile tick error:", err?.message || String(err));
        }
      }
      if (cfg.mimicStyleEnabled !== false && cfg.mimicUserQQ) {
        try { await runMimicEvolveNow(cfg); } catch (err) { log("Mimic proposal error:", err?.message); }
        try { await runMimicCardEvolveNow(cfg); } catch (err) { log("Persona proposal error:", err?.message); }
      }
      // Expiration still runs daily when optional compression is disabled.
      try {
        const maint = await runMaintenanceNow(cfg, { force: false, skipWiki: wikiCheckedThisTick });
        if (maint?.ran && (maint.pruned > 0 || maint.compressed > 0 || maint.merged > 0)) {
          log(`Memory maintenance: pruned=${maint.pruned}, compressed=${maint.compressed}, merged=${maint.merged}`);
        }
      } catch (err) {
        log("Memory maintenance error:", err?.message || String(err));
      }
    } catch (err) {
      log("Memory distill tick error:", err?.message || String(err));
    } finally {
      distillTickRunning = false;
    }
  }


  let agyCleanRunning = false;

  async function checkWeeklyAgyConversationClean() {
    if (agyCleanRunning || typeof execFileAsync !== "function" || typeof resolveAgyBinary !== "function") return;
    const now = new Date();
    // Run at most once every 7 days
    const lastCleanAt = Number(getAppMeta("last_agy_conv_clean_at")) || 0;
    if (lastCleanAt && Date.now() - lastCleanAt < 7 * 86400_000) return;
    agyCleanRunning = true;
    try {
      const env = { ...process.env, HOME: os.homedir(), PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" };
      const { stdout, stderr } = await execFileAsync(
        resolveAgyBinary(),
        ["conversations", "clean", "--older-than", "7d", "--keep-recent", "20", "--yes"],
        { timeout: 60000, env },
      );
      setAppMeta("last_agy_conv_clean_at", String(Date.now()));
      const summary = String(stdout || stderr || "").replace(/\s+/g, " ").trim().slice(0, 160);
      log(`Weekly agy conversation cleanup done: ${summary || "ok"}`);
    } catch (err) {
      log("Weekly agy conversation cleanup error:", err?.message || String(err));
    } finally {
      agyCleanRunning = false;
    }
  }

  function capLogFile(logPath, maxBytes, keepBytes) {
    if (typeof fs === "undefined") return;
    try {
      const st = fs.lstatSync(logPath);
      if (!st.isFile() || st.size <= maxBytes) return;
      const buf = Buffer.alloc(keepBytes);
      const fd = fs.openSync(logPath, "r");
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, keepBytes, st.size - keepBytes);
      } finally {
        fs.closeSync(fd);
      }
      let tail = buf.subarray(0, bytesRead);
      const nl = tail.indexOf(0x0a);
      if (nl >= 0 && nl < Math.min(4096, tail.length - 1)) {
        tail = tail.subarray(nl + 1);
      }
      fs.writeFileSync(logPath, tail);
      log(`Capped log ${logPath} (${st.size} -> ${tail.length} bytes).`);
    } catch {}
  }

  function checkWeeklyChatLogClearTick() {
    try {
      const cfg = loadConfig();
      const res = runWeeklyChatLogClearIfDue(cfg);
      if (res?.ran && res.deleted > 0) {
        log(`Chat log cleanup (${res.mode}) removed ${res.deleted} row(s).`);
      }
    } catch (err) {
      log("Weekly chat log clear error:", err?.message || String(err));
    }
    capLogFile("/root/logs/hepcat.log", 20 * 1024 * 1024, 5 * 1024 * 1024);
    capLogFile("/tmp/hepcat-draw.log", 2 * 1024 * 1024, 512 * 1024);
    checkWeeklyAgyConversationClean().catch(() => {});
  }

  function startScheduledTasks() {
    setInterval(checkProactiveTick, 5 * 60 * 1000);
    setInterval(checkMemoryDistillTick, 5 * 60 * 1000);
    setTimeout(checkWeeklyChatLogClearTick, 10 * 1000);
    setInterval(checkWeeklyChatLogClearTick, 60 * 60 * 1000);
    if (typeof ctx.checkWeeklyMemoryAuditTick === "function") {
      setTimeout(() => ctx.checkWeeklyMemoryAuditTick(), 60 * 1000);
      setInterval(() => ctx.checkWeeklyMemoryAuditTick(), 30 * 60 * 1000);
    }
  }

  return {
    isQuietHour,
    buildFactAuditorForConfig,
    runDistillNow,
    runMaintenanceNow,
    runWikiCompileNow,
    runMimicEvolveNow,
    runMimicCardEvolveNow,
    checkProactiveTick,
    checkMemoryDistillTick,
    checkWeeklyChatLogClearTick,
    startScheduledTasks,
  };
}

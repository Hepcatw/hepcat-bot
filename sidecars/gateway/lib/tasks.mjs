// Periodic background tasks (proactive chat, memory distill, weekly cleanup).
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

  function getShanghaiHour(ms) {
    const h = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      hour12: false,
    }).format(new Date(ms));
    const n = Number(h);
    return Number.isFinite(n) ? (n % 24) : new Date(ms).getHours();
  }

  let proactiveTickRunning = false;
  let distillTickRunning = false;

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

  async function runDistillNow(cfg, { force = false, drainAll = false } = {}) {
    if (!force && cfg.memoryDistillEnabled === false) {
      return { ok: false, reason: "disabled", results: [] };
    }
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, reason: "acp_not_ready", results: [] };
    }
    const request = isolatedRequest(cfg,"memory_distill",90000);
    const customDistillFn = (userPrompt,chatKey,sysPrompt) =>
      request((sysPrompt || DISTILL_SYSTEM_PROMPT) + "\n\n" + userPrompt, chatKey);
    return runMemoryDistillCycle(cfg, {
      selfId:getSelfId(), force, drainAll, log, customDistillFn, sourceLabel:"self-distill",
    });
  }

  function isolatedSummary(cfg, source, timeoutMs = 60000) {
    const request = isolatedRequest(cfg,source,timeoutMs);
    return (userPrompt,sysPrompt) => request(sysPrompt + "\n\n" + userPrompt);
  }

  async function runMaintenanceNow(cfg, { force = false } = {}) {
    const customAbstractFn = cfg.memoryCompressEnabled && isAcpBackend?.(cfg) && getAcpClient
      ? isolatedSummary(cfg,"memory_maintain") : null;
    const maintRes = await runMemoryMaintenanceCycle(cfg, { force, log, customAbstractFn });
    if (maintRes?.ran && customAbstractFn && cfg.memoryDistillEnabled !== false) {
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
    return compilePersonWikiCards(cfg, { userId, force, maxPeople, customCompileFn, log });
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
      const vecSync = await syncPendingMemoryEmbeddings(30).catch(() => null);
      if (vecSync?.synced > 0) {
        log(`Local ONNX synced ${vecSync.synced} memory embeddings.`);
      }
      const distillRes = await runDistillNow(cfg, { force: false });
      const hadNewMems = Array.isArray(distillRes?.results)
        && distillRes.results.some((r) => (r?.saved || 0) > 0 || (r?.updated || 0) > 0 || (r?.superseded || 0) > 0);
      let postSyncCount = 0;
      if (hadNewMems) {
        const postSync = await syncPendingMemoryEmbeddings(30).catch(() => null);
        postSyncCount = postSync?.synced || 0;
        if (postSyncCount > 0) {
          log(`Local ONNX synced ${postSyncCount} post-distill memory embeddings.`);
        }
      }
      if (cfg.assocEnabled !== false && ((vecSync?.synced || 0) > 0 || postSyncCount > 0 || hadNewMems)) {
        try {
          const assocRes = await buildMemoryAssoc();
          if (assocRes?.ok && !assocRes.skipped) {
            log(`Memory assoc rebuilt: nodes=${assocRes.nodes}, edges=${assocRes.edges}`);
          }
        } catch (err) {
          log("Memory assoc rebuild error:", err?.message || String(err));
        }
      }
      if (cfg.memoryDistillEnabled !== false) {
        try {
          const lastWikiAt = Number(getAppMeta("last_auto_wiki_compile_at")) || 0;
          const wikiIntervalMs = 30 * 60 * 1000;
          if (hadNewMems || !lastWikiAt || now - lastWikiAt >= wikiIntervalMs) {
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
        const maint = await runMaintenanceNow(cfg, { force: false });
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
    checkWeeklyAgyConversationClean().catch(() => {});
  }

  function startScheduledTasks() {
    setInterval(checkProactiveTick, 5 * 60 * 1000);
    setInterval(checkMemoryDistillTick, 60 * 1000);
    setTimeout(checkWeeklyChatLogClearTick, 10 * 1000);
    setInterval(checkWeeklyChatLogClearTick, 60 * 60 * 1000);
    if (typeof ctx.checkWeeklyMemoryAuditTick === "function") {
      setTimeout(() => ctx.checkWeeklyMemoryAuditTick(), 60 * 1000);
      setInterval(() => ctx.checkWeeklyMemoryAuditTick(), 30 * 60 * 1000);
    }
  }

  return {
    isQuietHour,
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

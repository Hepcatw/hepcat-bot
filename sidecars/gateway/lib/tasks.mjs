// Periodic background tasks (proactive chat, memory distill, weekly cleanup).
import os from "node:os";
import { loadConfig, resolveModelId } from "../../../shared/config.mjs";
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
  estimateTokensRough,
  getAppMeta,
  getChatImpression,
  recordTokenUsage,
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
    resolveContextBudgets,
    collectRecentContextLines,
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
          const currentCfg = loadConfig();
          const budgets = resolveContextBudgets(currentCfg);
          const lines = [
            `[QQ_BRIDGE] ${chatKey} isOwner=true proactive=true`,
          ];
          let seenLogIds = [];
          if (budgets.maxRecentContextLines > 0) {
            const recentRes = collectRecentContextLines(chatKey, [], convId, cfg.ownerQQ, budgets.maxRecentContextLines);
            seenLogIds = recentRes.logIds;
            if (recentRes.lines.length > 0) {
              lines.push("[RECENT]", ...recentRes.lines);
            }
          }
          try {
            if (currentCfg.memoryShortTermEnabled !== false) {
              const imp = getChatImpression(chatKey);
              if (imp?.short_term) {
                const stHours = Math.max(0.5, Math.min(24, Number(currentCfg.memoryShortTermHours) || 2));
                if (!imp.short_term_through || now - Number(imp.short_term_through) <= stHours * 3600_000 * 3) {
                  lines.push(`[SHORT_TERM] ${imp.short_term}`);
                }
              }
            }
          } catch {}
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

  function recordBgUsage(reply, { chatKey = "global", model = "", source = "memory_distill", promptText = "", startedAt = Date.now() }) {
    try {
      const u = reply?.usage;
      const dur = Number(reply?.durationMs) || (Date.now() - startedAt);
      const recordedModel = reply?.effectiveModel || model || "unknown";
      if (u && u.totalTokens > 0) {
        recordTokenUsage({
          chatKey,
          model: recordedModel,
          backend: "acp",
          source,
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
        const estIn = estimateTokensRough(promptText);
        const estOut = estimateTokensRough(reply?.text || "");
        recordTokenUsage({
          chatKey,
          model: recordedModel,
          backend: "acp",
          source,
          isSilent: false,
          inputTokens: estIn,
          outputTokens: estOut,
          totalTokens: estIn + estOut,
          estimated: true,
          durationMs: dur,
        });
      }
    } catch {}
  }

  async function runDistillNow(cfg, { force = false, drainAll = false } = {}) {
    if (!force && cfg.memoryDistillEnabled === false) {
      return { ok: false, reason: "disabled", results: [] };
    }

    // Distill strictly via the main ACP model in isolated per-batch low-tier sessions
    // (never reuse one session across chats/batches, avoiding O(B^2) context growth).
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, reason: "acp_not_ready", results: [] };
    }
    const acp = getAcpClient({ isOwnerPrivate: false });
    const { primary, fallback } = resolveBgModels(cfg, "low");
    let activeModel = primary;
    const runIsolatedPrompt = async (promptText, modelToUse, timeoutMs = 90000) => {
      let sid = "";
      try {
        sid = await acp.createSession({
          cwd: getCatWorkspaceDir(),
          mcpServers: [],
          model: modelToUse,
        });
        return await acp.prompt(sid, promptText, { timeoutMs, model: modelToUse });
      } finally {
        if (sid && cleanupOldConversation) {
          cleanupOldConversation(sid).catch(() => {});
        }
      }
    };
    const customDistillFn = async (userPrompt, chatKey, sysPrompt) => {
      const prompt = `${sysPrompt || DISTILL_SYSTEM_PROMPT}\n\n${userPrompt}`;
      const startedAt = Date.now();
      let reply;
      try {
        reply = await runIsolatedPrompt(prompt, activeModel, 90000);
        if ((reply?.modelSwitchFailed || isTransientUpstreamReply(reply?.text)) && fallback && activeModel !== fallback) {
          log(`Self-distill model ${activeModel} unavailable/switched-failed, falling back to ${fallback}`);
          activeModel = fallback;
          reply = await runIsolatedPrompt(prompt, activeModel, 90000);
        }
      } catch (err) {
        if (fallback && activeModel !== fallback) {
          log(`Self-distill failed on ${activeModel} (${err?.message || err}), retrying on ${fallback}`);
          activeModel = fallback;
          reply = await runIsolatedPrompt(prompt, activeModel, 90000);
        } else {
          throw err;
        }
      }
      recordBgUsage(reply, { chatKey: chatKey || "global", model: activeModel, source: "memory_distill", promptText: prompt, startedAt });
      if (reply?.timedOut) {
        const err = new Error("Self-distill ACP turn timed out");
        err.code = "DISTILL_QUOTA_OR_TRANSIENT";
        throw err;
      }
      return extractDistillJson(reply?.text || "");
    };
    return await runMemoryDistillCycle(cfg, {
      selfId: getSelfId(),
      force,
      drainAll,
      log,
      customDistillFn,
      sourceLabel: "self-distill",
    });
  }

  async function runMaintenanceNow(cfg, { force = false } = {}) {
    let customAbstractFn = null;
    if (isAcpBackend?.(cfg) && getAcpClient) {
      const acp = getAcpClient({ isOwnerPrivate: false });
      const { primary, fallback } = resolveBgModels(cfg, "low");
      let activeModel = primary;
      const runIsolatedAbstract = async (promptText, modelToUse) => {
        let sid = "";
        try {
          sid = await acp.createSession({
            cwd: getCatWorkspaceDir(),
            mcpServers: [],
            model: modelToUse,
          });
          return await acp.prompt(sid, promptText, { timeoutMs: 60000, model: modelToUse });
        } finally {
          if (sid && cleanupOldConversation) {
            cleanupOldConversation(sid).catch(() => {});
          }
        }
      };
      customAbstractFn = async (userPrompt, sysPrompt) => {
        const fullPrompt = `${sysPrompt}\n\n${userPrompt}`;
        const startedAt = Date.now();
        let reply = await runIsolatedAbstract(fullPrompt, activeModel);
        if ((reply?.modelSwitchFailed || isTransientUpstreamReply(reply?.text)) && fallback && activeModel !== fallback) {
          activeModel = fallback;
          reply = await runIsolatedAbstract(fullPrompt, activeModel);
        }
        recordBgUsage(reply, { chatKey: "global", model: activeModel, source: "memory_maintain", promptText: fullPrompt, startedAt });
        const txt = String(reply?.text || "").trim();
        if (reply?.timedOut || isTransientUpstreamReply(txt)) {
          throw new Error(`Transient ACP error during memory maintenance: ${txt.slice(0, 120) || "timeout"}`);
        }
        return txt;
      };
    }
    const maintRes = await runMemoryMaintenanceCycle(cfg, { force, log, customAbstractFn });
    if (maintRes?.ran) {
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
    const acp = getAcpClient({ isOwnerPrivate: false });
    const { primary, fallback } = resolveBgModels(cfg, "low");
    let activeModel = primary;
    const runIsolatedCompile = async (promptText, modelToUse) => {
      let sid = "";
      try {
        sid = await acp.createSession({
          cwd: getCatWorkspaceDir(),
          mcpServers: [],
          model: modelToUse,
        });
        return await acp.prompt(sid, promptText, { timeoutMs: 60000, model: modelToUse });
      } finally {
        if (sid && cleanupOldConversation) {
          cleanupOldConversation(sid).catch(() => {});
        }
      }
    };
    const customCompileFn = async (userPrompt, sysPrompt) => {
      const fullPrompt = `${sysPrompt}\n\n${userPrompt}`;
      const startedAt = Date.now();
      let reply = await runIsolatedCompile(fullPrompt, activeModel);
      if ((reply?.modelSwitchFailed || isTransientUpstreamReply(reply?.text)) && fallback && activeModel !== fallback) {
        activeModel = fallback;
        reply = await runIsolatedCompile(fullPrompt, activeModel);
      }
      recordBgUsage(reply, { chatKey: "global", model: activeModel, source: "wiki_compile", promptText: fullPrompt, startedAt });
      const txt = String(reply?.text || "").trim();
      if (reply?.timedOut || isTransientUpstreamReply(txt)) {
        throw new Error(`Transient ACP error during wiki compile: ${txt.slice(0, 120) || "timeout"}`);
      }
      return txt;
    };
    return await compilePersonWikiCards(cfg, { userId, force, maxPeople, customCompileFn, log });
  }

  async function checkMemoryDistillTick() {
    if (distillTickRunning) return;
    distillTickRunning = true;
    try {
      const cfg = loadConfig();
      if (cfg.paused) return;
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
      if (cfg.assocEnabled !== false && ((vecSync?.synced || 0) > 0 || Math.random() < 0.25)) {
        try {
          const assocRes = buildMemoryAssoc();
          if (assocRes?.ok && !assocRes.skipped) {
            log(`Memory assoc rebuilt: nodes=${assocRes.nodes}, edges=${assocRes.edges}`);
          }
        } catch (err) {
          log("Memory assoc rebuild error:", err?.message || String(err));
        }
      }
      const distillRes = await runDistillNow(cfg, { force: false });
      if (cfg.memoryDistillEnabled !== false) {
        try {
          const hadNewMems = Array.isArray(distillRes?.results)
            && distillRes.results.some((r) => (r?.saved || 0) > 0 || (r?.updated || 0) > 0);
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
      if (cfg.memoryCompressEnabled) {
        try {
          const maint = await runMaintenanceNow(cfg, { force: false });
          if (maint?.ran && (maint.crystallized > 0 || maint.compressed > 0 || maint.merged > 0)) {
            log(`Memory maintenance: crystallized=${maint.crystallized}, compressed=${maint.compressed}, merged=${maint.merged}`);
          }
        } catch (err) {
          log("Memory maintenance error:", err?.message || String(err));
        }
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
    checkProactiveTick,
    checkMemoryDistillTick,
    checkWeeklyChatLogClearTick,
    startScheduledTasks,
  };
}

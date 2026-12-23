// Periodic background tasks (proactive chat, memory distill, weekly cleanup).
import { loadConfig } from "../../../shared/config.mjs";
import {
  DISTILL_SYSTEM_PROMPT,
  extractDistillJson,
  isMemoryDistillReady,
  runMemoryDistillCycle,
  runMemoryMaintenanceCycle,
} from "../../../shared/memory-distiller.mjs";
import { getCatWorkspaceDir } from "../../../shared/workspace.mjs";
import {
  buildMemoryAssoc,
  runWeeklyChatLogClearIfDue,
  syncPendingMemoryEmbeddings,
} from "../../../shared/memory.mjs";

export function createScheduledTasks(ctx) {
  const {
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
          const budgets = resolveContextBudgets(loadConfig());
          const lines = [
            `[QQ_BRIDGE] ${chatKey} isOwner=true bot=${getSelfId() || "?"} proactive=true scopes=global,user:${cfg.ownerQQ},private:${cfg.ownerQQ}`,
          ];
          let seenLogIds = [];
          if (budgets.maxRecentContextLines > 0) {
            const recentRes = collectRecentContextLines(chatKey, [], convId, cfg.ownerQQ, budgets.maxRecentContextLines);
            seenLogIds = recentRes.logIds;
            if (recentRes.lines.length > 0) {
              lines.push("[RECENT]", ...recentRes.lines);
            }
          }
          lines.push(`- [PROACTIVE] 距老大上次发言已过去 ${idleMin} 分钟，结合最近聊天时间与记忆自然发一条问候或分享小事（若刚睡下不久或不宜打扰则回复 NO_REPLY）。`);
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


  async function runDistillNow(cfg, { force = false } = {}) {
    if (cfg.memoryDistillEnabled !== false) {
      if (!isMemoryDistillReady(cfg)) {
        return { ok: false, reason: "deepseek_not_ready", results: [] };
      }
      return await runMemoryDistillCycle(cfg, { selfId: getSelfId(), force, log });
    }

    // Unchecked DeepSeek => distill via main model in an isolated temporary ACP session (low tier)
    if (!isAcpBackend?.(cfg) || !getAcpClient) {
      return { ok: false, reason: "acp_not_ready", results: [] };
    }
    let tempSessionId = "";
    const acp = getAcpClient({ isOwnerPrivate: false });
    const model = "gemini-helium-low";
    const customDistillFn = async (userPrompt, _chatKey, sysPrompt) => {
      if (!tempSessionId) {
        tempSessionId = await acp.createSession({
          cwd: getCatWorkspaceDir(),
          mcpServers: [],
          model,
        });
      }
      const prompt = `${sysPrompt || DISTILL_SYSTEM_PROMPT}\n\n${userPrompt}`;
      const reply = await acp.prompt(tempSessionId, prompt, { timeoutMs: 90000, model });
      return extractDistillJson(reply?.text || "");
    };
    try {
      return await runMemoryDistillCycle(cfg, {
        selfId: getSelfId(),
        force,
        log,
        customDistillFn,
        sourceLabel: "self-distill",
      });
    } finally {
      if (tempSessionId && cleanupOldConversation) {
        cleanupOldConversation(tempSessionId).catch(() => {});
      }
    }
  }

  async function checkMemoryDistillTick() {
    if (distillTickRunning) return;
    distillTickRunning = true;
    try {
      const cfg = loadConfig();
      if (cfg.paused) return;
      const intervalMs = Math.max(1, Number(cfg.memoryDistillIntervalMin ?? 30)) * 60 * 1000;
      const now = Date.now();
      if (now - getLastDistillTickAt() < intervalMs) return;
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
      await runDistillNow(cfg, { force: false });
      if (cfg.memoryCompressEnabled) {
        try {
          const maint = await runMemoryMaintenanceCycle(cfg, { force: false, log });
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
    checkProactiveTick,
    checkMemoryDistillTick,
    checkWeeklyChatLogClearTick,
    startScheduledTasks,
  };
}

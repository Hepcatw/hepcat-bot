// Owner slash-command dispatcher extracted from gateway.mjs.
import os from "node:os";
import {
  MODEL_PLACEHOLDER_MAP,
  VALID_THINKING_LEVELS,
  canonicalizeGeminiModelId,
  isKnownModelFamily,
  isValidThinkingLevel,
  normalizeModelFamily,
  resolveModelId,
  resolveOneBotConnection,
  saveConfig,
} from "../../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../../shared/md-to-plain.mjs";
import {
  clearTokenUsage,
  getActiveBotId,
  getChatSession,
  getDb,
  getLastChatContextTokens,
  getLastTokenUsage,
  getTokenUsageStats,
  getUserProfile,
  isNoMemoryUser,
  listMemories,
} from "../../../shared/memory.mjs";
import { memoryScopeAllowed } from "../../../shared/memory-access.mjs";
import { buildMessageSegments, getMsg, sendPrivateMsg } from "../../../shared/onebot.mjs";
import { getPersona } from "../../../shared/personas.mjs";
import {
  blockUser,
  listBlockedUsers,
  unblockUser,
} from "../../../shared/safety-guard.mjs";
import {
  listAvailableStickerTags,
  stealStickerFromUrl,
  summarizeCustomStickerTags,
} from "../../../shared/stickers.mjs";
import { syncCatWorkspace } from "../../../shared/workspace.mjs";
import { resetNotice } from "./session-reset.mjs";

export function createOwnerSlashCommandHandler(ctx) {
  const {
    execFileAsync,
    requestGatewayRestart,
    getSelfId,
    getOwnerAcpClient,
    getChatAcpClient,
    getBgAcpClient,
    resolveAgyBinary,
    resolveStealImageSource,
    replyCommandOutput,
    getOwnerPrivateMode,
    getOwnerPrivateChatKey,
    isGroupMuted,
    listActiveMutedGroups,
    abortChatInFlight,
    cancelActiveChatTurn,
    resetChatSession,
    applyTierToModelId,
    resolveChatModelId,
    isAutoRouterModel,
    activeChatRuns,
    chatQueues,
    groupTimers,
    groupBuffers,
    groupFirstAt,
    groupDebounceSeq,
    onPause,
    privateTimers,
    privateBuffers,
    privateFirstAt,
    privateDebounceSeq,
    groupMutedUntil,
    groupFollowUpState,
    groupChimeInState,
    pendingStealStickers,
    manualTierLocks,
    onceTierHints,
    lastRoutedTier,
    log,
    reports,
  } = ctx;

  const {
    formatQuotaOutput,
    queryQuotaSnapshot,
    formatDurationZh,
    readAgySummariesSnapshot,
    buildMonitorOverview,
    buildMonitorSessions,
    buildMonitorLogs,
    recoverAcpClients,
    formatClockHmZh,
    buildPhoneHealthReport,
    buildServicesStatusReport,
    restartAllowedService,
    controlSillyTavern,
    formatProfileReport,
  } = reports;

  function discardGroup(gid) {
    if (groupTimers.has(gid)) clearTimeout(groupTimers.get(gid));
    groupTimers.delete(gid);
    groupBuffers.delete(gid);
    groupFirstAt?.delete(gid);
    groupDebounceSeq?.set(gid,(groupDebounceSeq.get(gid) || 0) + 1);
  }

  async function handleOwnerSlashCommand(evt, text, cfg, { replyToId = null, images = [] } = {}) {
    const selfIdStr = String(getSelfId() || "").trim();
    let trimmed = String(text || "")
      .replace(/\[(?:图片|商城表情|表情)(?::[^\]]+)?\]/g, "");
    if (selfIdStr) {
      trimmed = trimmed.replace(new RegExp(`@${selfIdStr}(?!\\d)\\s*`, "g"), "");
    }
    trimmed = trimmed.trim();
    if (!trimmed.startsWith("/")) return false;
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(" ").trim();

    if (cmd === "/收图" || cmd === "/偷图") {
      const targetUrl = await resolveStealImageSource(evt, cfg, replyToId);
      if (!targetUrl) {
        await replyCommandOutput(evt, "请引用回复一条带表情/图片的消息发送 `/偷图` 或 `/偷图 标签`（也可附带图片发送）。");
        return true;
      }
      const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${evt.user_id}`;
      const senderId = String(evt.user_id || "");
      if (!arg) {
        const pendingKey = `${chatKey}:${senderId}`;
        pendingStealStickers.set(pendingKey, {
          url: targetUrl,
          chatKey,
          expiresAt: Date.now() + 2 * 60 * 1000,
        });
        const { builtinTags, extraCustom } = listAvailableStickerTags();
        const lines = [
          "已抓到这张图啦！请直接回复要打的标签（多个标签用空格隔开，2分钟内有效，回「取消」放弃）：",
          `常用情绪标签：${builtinTags.join("、")}`,
        ];
        if (extraCustom.length > 0) {
          lines.push(`已有自定义标签：${extraCustom.join("、")}`);
        }
        await replyCommandOutput(evt, lines.join("\n"));
        return true;
      }
      try {
        const saved = await stealStickerFromUrl({
          url: targetUrl,
          tags: arg,
          note: `主人收录 ${arg}`,
          sourceChat: chatKey,
        });
        await replyCommandOutput(
          evt,
          saved.existed
            ? `这张表情已经在库里啦，已补充标签：${saved.tags}`
            : `已收图到本地表情库喵！标签：${saved.tags}`,
        );
      } catch (err) {
        await replyCommandOutput(evt, `收图失败：${err?.message || err}`);
      }
      return true;
    }
    if (cmd === "/偷图标签" || cmd === "/收图标签" || cmd === "/偷图列表" || cmd === "/收图列表") {
      const { total, tags } = summarizeCustomStickerTags();
      if (total === 0) {
        await replyCommandOutput(evt, "还没有收录任何自定义表情喵~ 引用图片发 `/收图 标签` 就能收图啦。");
        return true;
      }
      const tagStr = tags.length > 0
        ? tags.map((t) => `${t.tag}(${t.count})`).join("、")
        : "暂无标签";
      await replyCommandOutput(evt, `已收录自定义表情共 ${total} 张：\n${tagStr}`);
      return true;
    }
    if (cmd === "/上下文" || cmd === "/ctx" || cmd === "/context") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const sess = getChatSession(targetKey);
      const model = resolveChatModelId(cfg, targetKey);
      if (!sess?.conversationId) {
        await replyCommandOutput(evt, `🧠 当前会话（${targetKey}）还没有活跃上下文\n· 默认模型：${model}\n（下一条消息会自动开启新会话）`);
        return true;
      }
      const idleMin = sess.lastActiveAt ? Math.round((Date.now() - sess.lastActiveAt) / 60000) : 0;
      const ctxTok = getLastChatContextTokens(targetKey);
      const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      const lines = [
        `🧠 当前会话上下文（${targetKey}）`,
        `· 会话 ID：${String(sess.conversationId).slice(0, 8)}…`,
        `· 轮次：${sess.turnCount || 0} 轮`,
        `· 估算上下文：${ctxTok > 0 ? fmtTok(ctxTok) : "暂无记录"}`,
        `· 上次活跃：${idleMin} 分钟前`,
        `· 当前模型：${model}`,
        `· 人设戳：${sess.personaId || "默认"}`,
      ];
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/本轮用量" || cmd === "/last" || cmd === "/lastusage") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const u = getLastTokenUsage(targetKey);
      if (!u) {
        await replyCommandOutput(evt, `📊 会话（${targetKey}）暂无用量记录喵~`);
        return true;
      }
      const inp = Number(u.input_tokens) || 0;
      const cread = Number(u.cached_read_tokens) || 0;
      const denom = inp + cread;
      const hitPct = denom > 0 ? ((cread / denom) * 100).toFixed(1) : "0.0";
      const fmtTok = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)));
      const timeStr = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(new Date(Number(u.ts) || Date.now()));
      const lines = [
        `📊 本轮用量（${targetKey} · ${timeStr}）`,
        `· 模型：${canonicalizeGeminiModelId(u.model) || "未知"}${u.estimated ? "（估算）" : ""}`,
        `· 未命中输入：${fmtTok(inp)} | 缓存命中：${fmtTok(cread)}（${hitPct}%）`,
        `· 输出：${fmtTok(Number(u.output_tokens) || 0)} | 思考：${fmtTok(Number(u.thought_tokens) || 0)}`,
        `· 账面总计：${fmtTok(Number(u.total_tokens) || 0)} | 耗时：${((Number(u.duration_ms) || 0) / 1000).toFixed(1)}s`,
      ];
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/控制台" || cmd === "/panel" || cmd === "/webui") {
      const port = Number(process.env.HEPCAT_WEB_PORT) || 8091;
      const lines = [`🖥️ Hepcat Web 控制台：`, `· 本机打开：http://127.0.0.1:${port}`];
      const ifaces = os.networkInterfaces();
      const lanIps = [];
      for (const addrs of Object.values(ifaces)) {
        for (const a of addrs || []) {
          if (a && a.family === "IPv4" && !a.internal && a.address) {
            lanIps.push(a.address);
          }
        }
      }
      if (lanIps.length > 0) {
        lines.push(`· 局域网打开：${lanIps.map((ip) => `http://${ip}:${port}`).join(" | ")}`);
      }
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/status") {
      await replyCommandOutput(
        evt,
        `状态: ${cfg.paused ? "已暂停" : "运行中"} | 试运行: ${cfg.dryRun ? "开" : "关"} | 人设: ${cfg.activePersona}`,
      );
      return true;
    }
    if (evt.message_type === "private" && (cmd === "/tasks" || cmd === "/worklist")) {
      const senderId = String(evt.user_id || "");
      const modeVal = getOwnerPrivateMode(senderId);
      const curMode = modeVal === "work" ? "工作模式" : "聊天模式";
      const workRun = activeChatRuns.get(`private:${senderId}:work`);
      const chatRun = activeChatRuns.get(`private:${senderId}`);
      const fmt = (run) => (run ? `运行中（已跑 ${Math.round((Date.now() - run.startedAt) / 1000)}s）` : "空闲");
      await replyCommandOutput(
        evt,
        `当前模式：【${curMode}】\n· 工作会话：${fmt(workRun)}\n· 聊天会话：${fmt(chatRun)}`,
      );
      return true;
    }
    if (cmd === "/监控" || cmd === "/排障" || cmd === "/diag" || cmd === "/monitor") {
      const subParts = arg ? arg.split(/\s+/) : [];
      const sub = (subParts[0] || "").toLowerCase();
      const subRest = subParts.slice(1).join(" ").trim();
      let replyText = "";
      if (!sub || sub === "总览" || sub === "overview") {
        replyText = buildMonitorOverview(cfg);
      } else if (sub === "会话" || sub === "sessions" || sub === "session" || sub === "agentview") {
        replyText = buildMonitorSessions();
      } else if (sub === "日志" || sub === "log" || sub === "logs") {
        replyText = buildMonitorLogs(subRest);
      } else if (sub === "恢复" || sub === "recover" || sub === "resetacp") {
        replyText = recoverAcpClients(subRest);
      } else {
        // Allow shorthand: /监控 123456789 -> search logs by keyword
        replyText = buildMonitorLogs(arg);
      }
      await replyCommandOutput(evt, safeTruncate(replyText, 2800));
      return true;
    }

    // 1) /停 — Abort current in-flight reply without clearing conversation context
    if (cmd === "/停" || cmd === "/stop" || cmd === "/cancel") {
      const isGroup = Boolean(evt.message_type === "group" && evt.group_id);
      const isOwnerPriv = Boolean(!isGroup && cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ));
      const targetKey = isGroup
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, isOwnerPriv);
      const existing = getChatSession(targetKey);
      const runningInfo = activeChatRuns.get(targetKey);
      const hadPrivBuffered = Boolean(!isGroup && privateBuffers?.has?.(targetKey));
      const wasRunning = Boolean(runningInfo || chatQueues.has(targetKey) || hadPrivBuffered);
      abortChatInFlight(targetKey);
      if (isGroup) {
        const gid = String(evt.group_id);
        discardGroup(gid);
      } else {
        if (privateTimers?.has?.(targetKey)) {
          clearTimeout(privateTimers.get(targetKey));
          privateTimers.delete(targetKey);
        }
        privateBuffers?.delete?.(targetKey);
        privateFirstAt?.delete?.(targetKey);
        if (privateDebounceSeq) privateDebounceSeq.set(targetKey, (privateDebounceSeq.get(targetKey) || 0) + 1);
      }
      const cancelIds = new Set([runningInfo?.convId, existing?.conversationId].filter(Boolean));
      for (const cid of cancelIds) {
        getOwnerAcpClient()?.cancelTurn?.(cid);
        getChatAcpClient()?.cancelTurn?.(cid);
      }
      if (runningInfo?.bgCancel) {
        try { runningInfo.bgCancel(); } catch {}
      } else if (runningInfo?.bgConvId) {
        runningInfo.bgClient?.cancelTurn?.(runningInfo.bgConvId);
        getBgAcpClient?.()?.cancelTurn?.(runningInfo.bgConvId);
      }
      await replyCommandOutput(
        evt,
        wasRunning
          ? `⏹️ 已中止当前正在生成的回复（${targetKey}），聊天上下文与记忆已保留。`
          : `当前会话（${targetKey}）没有正在生成的回复，上下文保持不变。`,
      );
      return true;
    }

    // 2) /静音 & /解禁 — Single-group temporary mute
    if (cmd === "/静音" || cmd === "/闭嘴" || cmd === "/mute") {
      const tokens = arg ? arg.split(/\s+/) : [];
      if (tokens[0] === "列表" || tokens[0] === "list") {
        const list = listActiveMutedGroups();
        await replyCommandOutput(
          evt,
          list.length === 0
            ? "当前没有任何群处于静音状态。"
            : `🔇 当前静音群（${list.length}）：\n${list.map((m) => `· ${m.groupId}（剩余 ${formatDurationZh(m.remainMs)}，${formatClockHmZh(m.until)} 恢复）`).join("\n")}`,
        );
        return true;
      }
      let gid = evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "";
      let minRaw = tokens[0] || "";
      if (!gid) {
        if (tokens[0] && /^\d{5,15}$/.test(tokens[0])) {
          gid = tokens[0];
          minRaw = tokens[1] || "";
        } else {
          await replyCommandOutput(evt, "私聊请指定群号，例如：/静音 123456789 30（或在群内直接发 /静音 30）");
          return true;
        }
      }
      if (/^(?:0|关|off|解除)$/i.test(minRaw)) {
        groupMutedUntil.delete(gid);
        await replyCommandOutput(evt, `🔊 群 ${gid} 已解除静音。`);
        return true;
      }
      const mins = minRaw && /^\d+$/.test(minRaw) ? Math.max(1, Math.min(10080, Number(minRaw))) : 60;
      const until = Date.now() + mins * 60_000;
      groupMutedUntil.set(gid, until);
      discardGroup(gid);
      cancelActiveChatTurn?.(`group:${gid}`, "mute");
      abortChatInFlight?.(`group:${gid}`);
      groupFollowUpState.delete(gid);
      groupChimeInState.delete(gid);
      await replyCommandOutput(
        evt,
        `🔇 群 ${gid} 已静音 ${mins} 分钟（至 ${formatClockHmZh(until)} 自动恢复），不影响私聊和其他群；发 /解禁 可随时提前解除。`,
      );
      return true;
    }
    if (cmd === "/解禁" || cmd === "/取消静音" || cmd === "/unmute") {
      const low = arg.toLowerCase();
      if (low === "全部" || low === "all") {
        const count = listActiveMutedGroups().length;
        groupMutedUntil.clear();
        await replyCommandOutput(evt, count > 0 ? `🔊 已解除全部 ${count} 个群的静音。` : "当前没有任何群处于静音状态。");
        return true;
      }
      const gid = (arg && /^\d{5,15}$/.test(arg))
        ? arg
        : (evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "");
      if (!gid) {
        await replyCommandOutput(evt, "请在群内发 /解禁，或在私聊发 /解禁 <群号> 或 /解禁 全部");
        return true;
      }
      const existed = isGroupMuted(gid);
      groupMutedUntil.delete(gid);
      await replyCommandOutput(evt, existed ? `🔊 群 ${gid} 已解除静音，恢复正常聊天。` : `群 ${gid} 当前未处于静音状态。`);
      return true;
    }

    // 3) /加白 & /退白 & /白名单 — Quick group whitelist management
    if (cmd === "/加白" || cmd === "/入白" || cmd === "/加群白名单" || cmd === "/allowgroup") {
      const gid = (arg && /^\d{5,15}$/.test(arg))
        ? arg
        : (evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "");
      if (!gid) {
        await replyCommandOutput(evt, "请在群里直接发 /加白，或在私聊发 /加白 <群号>");
        return true;
      }
      const curList = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
      const existed = curList.includes(gid);
      const nextList = existed ? curList : [...curList, gid];
      if (!existed) {
        saveConfig({ ...cfg, allowedGroups: nextList });
      }
      const modeNote = cfg.allowAllGroups ? "（注：当前为「允许所有群」模式，已同时记入白名单列表）" : "";
      await replyCommandOutput(
        evt,
        existed
          ? `✅ 群 ${gid} 已经在白名单里啦（当前共 ${nextList.length} 个白名单群）${modeNote}`
          : `✅ 已将群 ${gid} 加入白名单（当前共 ${nextList.length} 个白名单群）${modeNote}`,
      );
      return true;
    }
    if (cmd === "/退白" || cmd === "/移白" || cmd === "/删白" || cmd === "/取消白名单" || cmd === "/denygroup") {
      const gid = (arg && /^\d{5,15}$/.test(arg))
        ? arg
        : (evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "");
      if (!gid) {
        await replyCommandOutput(evt, "请在群里直接发 /退白，或在私聊发 /退白 <群号>");
        return true;
      }
      const curList = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
      const existed = curList.includes(gid);
      const nextList = curList.filter((g) => g !== gid);
      if (existed) {
        saveConfig({ ...cfg, allowedGroups: nextList });
      }
      discardGroup(gid);
      groupFollowUpState.delete(gid);
      groupChimeInState.delete(gid);
      const warn = cfg.allowAllGroups ? "\n⚠️ 注意：当前「允许所有群」开关仍为开启状态，发 /白名单 仅白名单 后退白才会拦截该群。" : "";
      await replyCommandOutput(
        evt,
        existed
          ? `✅ 已将群 ${gid} 移出白名单（剩余 ${nextList.length} 个白名单群）。${warn}`
          : `群 ${gid} 本来就不在白名单中（当前共 ${nextList.length} 个白名单群）。${warn}`,
      );
      return true;
    }
    if (cmd === "/白名单" || cmd === "/whitelist" || cmd === "/群列表") {
      const low = arg.toLowerCase();
      if (low === "全开" || low === "all" || low === "on") {
        saveConfig({ ...cfg, allowAllGroups: true });
        await replyCommandOutput(evt, "🔓 已切换为【允许所有群】模式（白名单列表仍保留）。");
        return true;
      }
      if (low === "仅白名单" || low === "白名单" || low === "only" || low === "off" || low === "strict") {
        saveConfig({ ...cfg, allowAllGroups: false });
        await replyCommandOutput(evt, `🔒 已切换为【仅白名单群】模式（当前允许 ${(cfg.allowedGroups || []).length} 个群）。`);
        return true;
      }
      const curGid = evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "";
      const list = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
      const muted = listActiveMutedGroups();
      const lines = [
        `📋 群白名单配置（模式：${cfg.allowAllGroups ? "允许所有群 🔓" : "仅白名单群 🔒"}）`,
        `· 白名单群（${list.length}）：${list.length > 0 ? list.map((g) => (g === curGid ? `${g}(本群)` : g)).join("、") : "空"}`,
      ];
      if (muted.length > 0) {
        lines.push(`· 静音中：${muted.map((m) => `${m.groupId}(剩${formatDurationZh(m.remainMs)})`).join("、")}`);
      }
      lines.push("💡 快捷操作：群内发 /加白 /退白 ｜ 切模式：/白名单 仅白名单 或 /白名单 全开");
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }

    // 4) /档案 — User profile viewer & cleaner
    if (cmd === "/档案" || cmd === "/profile" || cmd === "/profiles") {
      const reportText = safeTruncate(formatProfileReport(arg), 2800);
      if (evt.message_type === "group") {
        const ownerId = String(cfg.ownerQQ || evt.user_id || "").trim();
        if (ownerId && typeof sendPrivateMsg === "function" && typeof buildMessageSegments === "function") {
          try {
            await sendPrivateMsg(resolveOneBotConnection(cfg), ownerId, buildMessageSegments({ text: reportText }));
            await replyCommandOutput(evt, "已私聊发你，避免在群里泄露跨群/私聊档案。");
            return true;
          } catch {}
        }
        await replyCommandOutput(evt, "为避免在群里泄露跨群/私聊档案，请私聊发送 /档案 查看。");
        return true;
      }
      await replyCommandOutput(evt, reportText);
      return true;
    }

    // 5) /手机 — Hardware & battery health check
    if (cmd === "/手机" || cmd === "/phone" || cmd === "/机身") {
      try {
        const report = await buildPhoneHealthReport();
        await replyCommandOutput(evt, report);
      } catch (err) {
        await replyCommandOutput(evt, `获取手机状态失败：${err?.message || String(err)}`);
      }
      return true;
    }

    // 6) /服务 — Service status + WorkBuddy proxy health + safe single-service restart
    if (cmd === "/服务" || cmd === "/service" || cmd === "/svc") {
      const subParts = arg ? arg.split(/\s+/) : [];
      const sub = (subParts[0] || "").toLowerCase();
      const target = subParts.slice(1).join(" ").trim();
      try {
        if (!sub || sub === "状态" || sub === "status") {
          await replyCommandOutput(evt, await buildServicesStatusReport());
        } else if (sub === "重启" || sub === "restart") {
          await replyCommandOutput(evt, `🔄 正在重启服务 ${target || "(未指定)"}...`);
          const msg = await restartAllowedService(target);
          await replyCommandOutput(evt, msg);
        } else {
          await replyCommandOutput(evt, "用法：/服务（查看状态与WorkBuddy签到）｜ /服务 重启 <snow|dsh|web|qq2|hepcatui|wbproxy|st>");
        }
      } catch (err) {
        await replyCommandOutput(evt, `服务操作失败：${err?.message || String(err)}`);
      }
      return true;
    }

    // 6.5) /酒馆 — SillyTavern local service control (status/start/stop/restart/open/log/update)
    if (cmd === "/酒馆" || cmd === "/st" || cmd === "/tavern" || cmd === "/sillytavern") {
      const subParts = arg ? arg.split(/\s+/) : [];
      const sub = (subParts[0] || "状态").toLowerCase();
      const extra = subParts.slice(1).join(" ").trim();
      try {
        if (sub === "更新" || sub === "update" || sub === "upgrade") {
          await replyCommandOutput(evt, "🔄 正在拉取 SillyTavern 最新版本并更新依赖，请稍候...");
        } else if (sub === "重启" || sub === "restart" || sub === "reload") {
          await replyCommandOutput(evt, "🔄 正在重启 SillyTavern 酒馆，请稍候...");
        } else if (sub === "启动" || sub === "开" || sub === "start" || sub === "up") {
          await replyCommandOutput(evt, "🚀 正在检查/启动 SillyTavern 酒馆...");
        }
        const msg = await controlSillyTavern(sub, extra);
        await replyCommandOutput(evt, safeTruncate(msg, 2800));
      } catch (err) {
        await replyCommandOutput(evt, `酒馆操作失败：${err?.message || String(err)}`);
      }
      return true;
    }

    // 7) /账号 — agy CLI version, login email, and one-click update
    if (cmd === "/账号" || cmd === "/agy" || cmd === "/account") {
      const low = arg.toLowerCase();
      const env = { ...process.env, HOME: os.homedir(), PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" };
      if (low === "更新" || low === "update" || low === "upgrade") {
        await replyCommandOutput(evt, "🔄 正在检查并更新 agy CLI，请稍候...");
        try {
          const beforeVer = String((await execFileAsync(resolveAgyBinary(), ["--version"], { timeout: 10000, env })).stdout || "").trim();
          const { stdout, stderr } = await execFileAsync(resolveAgyBinary(), ["update"], { timeout: 120000, env });
          const afterVer = String((await execFileAsync(resolveAgyBinary(), ["--version"], { timeout: 10000, env })).stdout || "").trim();
          const outText = String(stdout || stderr || "").trim();
          const changed = beforeVer && afterVer && beforeVer !== afterVer;
          const tip = changed ? "\n💡 版本已更新，建议发 /监控 恢复 让后台 ACP 进程加载新版。" : "";
          await replyCommandOutput(evt, `⬆️ agy 更新结果（${beforeVer || "?"} → ${afterVer || "?"}）：\n${safeTruncate(outText, 1200)}${tip}`);
        } catch (err) {
          await replyCommandOutput(evt, `agy 更新失败：${err?.message || String(err)}`);
        }
        return true;
      }
      try {
        const [verRes, loginRes] = await Promise.all([
          execFileAsync(resolveAgyBinary(), ["--version"], { timeout: 10000, env }).catch((e) => ({ stdout: "", stderr: e?.message })),
          execFileAsync(resolveAgyBinary(), ["login", "--status"], { timeout: 15000, env }).catch((e) => ({ stdout: e?.stdout || "", stderr: e?.stderr || e?.message })),
        ]);
        const ver = String(verRes.stdout || verRes.stderr || "未知").trim();
        const loginInfo = String(loginRes.stdout || loginRes.stderr || "未知").trim();
        await replyCommandOutput(
          evt,
          `🤖 agy CLI 状态\n· 版本：${ver}\n· 账号：${loginInfo}\n💡 发 /账号 更新 可检查升级；发 /额度 可实时查剩余额度。`,
        );
      } catch (err) {
        await replyCommandOutput(evt, `查询 agy 状态失败：${err?.message || String(err)}`);
      }
      return true;
    }

    // 8) /清理会话 — Clean old agy conversations safely (preview by default, confirm to delete)
    if (cmd === "/清理会话" || cmd === "/clean") {
      const env = { ...process.env, HOME: os.homedir(), PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" };
      const tokens = arg ? arg.split(/\s+/) : [];
      const confirmed = tokens.some((t) => /^(?:确认|执行|yes|-y|ok)$/i.test(t));
      const dayToken = tokens.find((t) => /^\d+d?$/i.test(t));
      const days = dayToken ? Math.max(1, Math.min(365, Number(dayToken.replace(/d$/i, "")))) : 7;
      const args = ["conversations", "clean", "--older-than", `${days}d`, "--keep-recent", "15", confirmed ? "--yes" : "--dry-run"];
      try {
        const { stdout, stderr } = await execFileAsync(resolveAgyBinary(), args, { timeout: 30000, env });
        const raw = String(stdout || stderr || "").trim() || "没有符合清理条件的旧会话。";
        const snap = readAgySummariesSnapshot();
        const header = confirmed
          ? `🧹 已清理 ${days} 天前的旧会话（保留最近 15 个）：`
          : `🧹 清理预览（${days} 天前，保留最近 15 个，未实际删除）：`;
        const footer = confirmed
          ? (snap.ok ? `\n当前剩余：${snap.total} 个会话（约 ${snap.diskMb}MB）` : "")
          : `\n💡 确认删除请发：/清理会话 ${days} 确认`;
        await replyCommandOutput(evt, safeTruncate(`${header}\n${raw}${footer}`, 2600));
      } catch (err) {
        await replyCommandOutput(evt, `清理会话失败：${err?.message || String(err)}`);
      }
      return true;
    }
    if (cmd === "/pause" || cmd === "/silent") {
      saveConfig({ ...cfg, paused: true });
      onPause?.();
      if (activeChatRuns) {
        for (const runKey of [...activeChatRuns.keys()]) {
          cancelActiveChatTurn?.(runKey, "pause");
          abortChatInFlight?.(runKey);
        }
      }
      for (const gid of new Set([...groupTimers.keys(), ...groupBuffers.keys()])) discardGroup(gid);
      for (const timer of privateTimers.values()) clearTimeout(timer);
      privateTimers.clear();
      privateBuffers.clear();
      privateFirstAt?.clear();
      privateDebounceSeq?.clear();
      await replyCommandOutput(evt, "已进入静音暂停状态（指令仍可用）。");
      return true;
    }
    if (cmd === "/resume" || cmd === "/active") {
      saveConfig({ ...cfg, paused: false });
      await replyCommandOutput(evt, "已恢复运行。");
      return true;
    }
    if (cmd === "/dryrun") {
      const lowArg = arg.trim().toLowerCase();
      const next = ["off", "false", "0", "关", "关闭"].includes(lowArg) ? false : true;
      saveConfig({ ...cfg, dryRun: next });
      await replyCommandOutput(evt, `试运行模式已${next ? "开启" : "关闭"}。`);
      return true;
    }
    if (cmd === "/persona") {
      if (!arg) {
        const cur = getPersona(cfg.activePersona || "default");
        const curLabel = cur ? `${cur.name} (${cur.id})` : (cfg.activePersona || "default");
        await replyCommandOutput(evt, `当前人设卡: ${curLabel}\n用法：/persona <人设ID>`);
        return true;
      }
      const p = getPersona(arg);
      if (!p) {
        await replyCommandOutput(evt, `未找到人设卡: ${arg}`);
      } else {
        saveConfig({ ...cfg, activePersona: p.id });
        try { syncCatWorkspace(p); } catch {}
        await replyCommandOutput(evt, `已切换人设卡为: ${p.name} (${p.id})，已同步至系统提示词`);
      }
      return true;
    }
    if (cmd === "/blacklist" || cmd === "/黑名单") {
      const list = listBlockedUsers();
      if (list.length === 0) {
        await replyCommandOutput(evt, "当前黑名单为空。");
      } else {
        const lines = list.slice(0, 20).map((u) => `- ${u.userId} [${u.category === "manual" ? "手动" : u.category}]${u.reason ? ` ${u.reason}` : ""}`);
        await replyCommandOutput(evt, `黑名单（共 ${list.length} 人，解封请用 /解封 <QQ>）：\n${lines.join("\n")}`);
      }
      return true;
    }
    if (cmd === "/ban" || cmd === "/拉黑") {
      let targetQQ = (arg.match(/\d{5,15}/) || [])[0] || "";
      if (!targetQQ && replyToId) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const orig = await getMsg(conn, replyToId);
          const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
          if (/^\d{5,15}$/.test(uid)) targetQQ = uid;
        } catch {}
      }
      if (!targetQQ) {
        await replyCommandOutput(evt, "请发送 `/拉黑 <QQ号>`，或直接引用对方消息回复 `/拉黑`。");
        return true;
      }
      if ((cfg.ownerQQ && targetQQ === String(cfg.ownerQQ)) || (getSelfId() && targetQQ === String(getSelfId()))) {
        await replyCommandOutput(evt, "不能拉黑主人或机器人自己喵~");
        return true;
      }
      const reasonText = arg.replace(targetQQ, "").replace(/^[@\s]+/, "").trim() || "主人手动拉黑";
      blockUser(targetQQ, { category: "manual", reason: reasonText });
      await replyCommandOutput(evt, `已将 ${targetQQ} 加入静默黑名单（以后不再看、不记、不回他的消息）。解封请用 /解封 ${targetQQ}`);
      return true;
    }
    if (cmd === "/unban" || cmd === "/解封" || cmd === "/解除拉黑") {
      let targetQQ = (arg.match(/\d{5,15}/) || [])[0] || "";
      if (!targetQQ && replyToId) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const orig = await getMsg(conn, replyToId);
          const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
          if (/^\d{5,15}$/.test(uid)) targetQQ = uid;
        } catch {}
      }
      if (!targetQQ) {
        await replyCommandOutput(evt, "请发送 `/解封 <QQ号>`，或引用对方消息回复 `/解封`。");
        return true;
      }
      const ok = unblockUser(targetQQ);
      await replyCommandOutput(evt, ok ? `已解除 ${targetQQ} 的黑名单限制。` : `黑名单里没有找到 ${targetQQ}。`);
      return true;
    }
    if (cmd === "/model" || cmd === "/模型") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const famListText = Object.keys(MODEL_PLACEHOLDER_MAP).join("、");
      const lvlListText = VALID_THINKING_LEVELS.join(" | ");
      const normalizeLevelArg = (raw) => {
        const s = String(raw || "").trim().toLowerCase();
        if (!s) return "";
        if (s === "med") return "medium";
        if (s === "x-high") return "xhigh";
        return s;
      };
      const parseFamilyAndLevel = (tokens) => {
        let first = String(tokens[0] || "").trim();
        let second = normalizeLevelArg(tokens[1] || "");
        if (!first) return { family: "", level: "", error: "" };
        // Allow changing only thinking level (e.g. "/model 全局 medium")
        const asLevelOnly = normalizeLevelArg(first);
        if (!second && isValidThinkingLevel(asLevelOnly)) {
          return { family: cfg.modelFamily || "gemini-helium", level: asLevelOnly, error: "" };
        }
        // Allow combined "<family>-<level>" (e.g. "carbon-medium" / "gemini-neon-high")
        if (!second) {
          const m = first.match(/^(.+?)-(low|med|medium|high|x-?high)$/i);
          if (m && isKnownModelFamily(m[1])) {
            first = m[1];
            second = normalizeLevelArg(m[2]);
          }
        }
        if (!isKnownModelFamily(first)) {
          return {
            family: "",
            level: "",
            error: `未知模型家族：${first}\n可用家族：${famListText}（支持别名 neon/helium/hydrogen/carbon/opus/sonnet）`,
          };
        }
        if (second && !isValidThinkingLevel(second)) {
          return {
            family: "",
            level: "",
            error: `未知思考档位：${second}\n可用档位：${lvlListText}`,
          };
        }
        return { family: normalizeModelFamily(first), level: second, error: "" };
      };

      if (!arg) {
        const globalModel = resolveModelId(cfg);
        const overrides = cfg.chatModels && typeof cfg.chatModels === "object" ? cfg.chatModels : {};
        const currentOverride = overrides[targetKey] ? String(overrides[targetKey]).trim() : "";
        const currentModel = currentOverride || globalModel;
        const lock = manualTierLocks.get(targetKey);
        const effectiveModel = lock?.tier ? applyTierToModelId(currentModel, lock.tier, cfg) : currentModel;
        const last = lastRoutedTier.get(targetKey);
        const currentNote = lock?.tier
          ? (currentOverride ? `（手动锁档：${lock.tier}；会话覆盖 ${currentModel}）` : `（手动锁档：${lock.tier}）`)
          : (currentOverride ? "（单独覆盖）" : "（跟随全局）");
        const lines = [
          `🤖 当前模型状态：`,
          `· 当前会话（${targetKey}）：${effectiveModel}${currentNote}`,
          `· 全局默认：${globalModel}`,
        ];
        if (!lock?.tier && last?.model) {
          lines.push(`· 上次自动路由：${last.model}（${last.tier} / ${last.source}）`);
        }
        const others = Object.entries(overrides).filter(([k, v]) => k !== targetKey && v);
        if (others.length) {
          lines.push(`· 其他覆盖：${others.map(([k, v]) => `${k} → ${v}`).join("，")}`);
        }
        lines.push(`用法：/model <家族> [档位]（仅当前会话）`);
        lines.push(`      /model 全局 <家族> [档位]（切全局并清覆盖，也支持 global/all）`);
        lines.push(`      /model default [all]（恢复跟随全局）`);
        await replyCommandOutput(evt, lines.join("\n"));
        return true;
      }
      const modelParts = arg.split(/\s+/);
      const firstLow = modelParts[0].toLowerCase();
      const isGlobalSub = firstLow === "global" || firstLow === "全局" || firstLow === "all" || firstLow === "全部";
      if (isGlobalSub) {
        if (!modelParts[1]) {
          await replyCommandOutput(
            evt,
            `🌐 当前全局默认模型：${resolveModelId(cfg)}\n用法：/model 全局 <家族> [档位]（例：/model 全局 carbon medium、/model 全局 neon-high、/model 全局 low）\n可用家族：${famListText}（别名 neon/helium/hydrogen/carbon/opus/sonnet）`,
          );
          return true;
        }
        const parsed = parseFamilyAndLevel(modelParts.slice(1));
        if (parsed.error) {
          await replyCommandOutput(evt, parsed.error);
          return true;
        }
        const prevOverrides = cfg.chatModels && typeof cfg.chatModels === "object" ? Object.keys(cfg.chatModels).length : 0;
        const patch = {
          modelFamily: parsed.family,
          chatModels: {},
        };
        if (parsed.level) patch.thinkingLevel = parsed.level;
        manualTierLocks.clear();
        onceTierHints.clear();
        const updated = saveConfig({ ...cfg, ...patch });
        const clearedNote = prevOverrides > 0 ? `（已清除 ${prevOverrides} 个会话单独覆盖，全部会话同步生效）` : "（全部会话同步生效）";
        await replyCommandOutput(
          evt,
          `🌐 已切换全局模型为: ${updated.modelFamily} (${updated.thinkingLevel}) -> ${resolveModelId(updated)}${clearedNote}`,
        );
        return true;
      }
      if (firstLow === "default" || firstLow === "reset" || firstLow === "恢复") {
        const subLow = String(modelParts[1] || "").toLowerCase();
        if (subLow === "all" || subLow === "全部" || subLow === "全局") {
          const prevOverrides = cfg.chatModels && typeof cfg.chatModels === "object" ? Object.keys(cfg.chatModels).length : 0;
          manualTierLocks.clear();
          onceTierHints.clear();
          const updated = saveConfig({ ...cfg, chatModels: {} });
          await replyCommandOutput(evt, `已清除全部 ${prevOverrides} 个会话模型覆盖，所有会话均跟随全局模型：${resolveModelId(updated)}`);
          return true;
        }
        const chatModels = { ...(cfg.chatModels || {}) };
        delete chatModels[targetKey];
        manualTierLocks.delete(targetKey);
        onceTierHints.delete(targetKey);
        const updated = saveConfig({ ...cfg, chatModels });
        await replyCommandOutput(evt, `当前会话（${targetKey}）已恢复跟随全局模型：${resolveModelId(updated)}`);
        return true;
      }
      const parsed = parseFamilyAndLevel(modelParts);
      if (parsed.error) {
        await replyCommandOutput(evt, parsed.error);
        return true;
      }
      const resolved = resolveModelId({
        ...cfg,
        modelFamily: parsed.family,
        thinkingLevel: parsed.level || cfg.thinkingLevel,
      });
      const chatModels = { ...(cfg.chatModels || {}), [targetKey]: resolved };
      manualTierLocks.delete(targetKey);
      onceTierHints.delete(targetKey);
      saveConfig({ ...cfg, chatModels });
      await replyCommandOutput(evt, `已为当前会话（${targetKey}）单独切换模型为: ${resolved}（不影响其他会话；切全局请用 /model 全局 <家族> [档位]）`);
      return true;
    }
    if (cmd === "/think" || cmd === "/tier" || cmd === "/low" || cmd === "/medium" || cmd === "/med" || cmd === "/high" || cmd === "/xhigh") {
      if (evt.message_type === "group") {
        await replyCommandOutput(evt, "思考档位自动路由和 /think 锁档目前仅对主人私聊生效喵~（群聊切模型请用 /model）");
        return true;
      }
      const targetKey = getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      let sub = (cmd === "/think" || cmd === "/tier") ? String(arg || "").trim().toLowerCase() : cmd.slice(1);
      if (sub === "med") sub = "medium";
      if (!sub || sub === "status") {
        const enabled = cfg.autoThinkingRouter !== false;
        const lock = manualTierLocks.get(targetKey);
        const last = lastRoutedTier.get(targetKey);
        const baseModel = resolveChatModelId(cfg, targetKey);
        const neonEligible = isAutoRouterModel(baseModel);
        const lines = [
          `思考档位路由状态（${targetKey}）：`,
          `· 自动前置路由：${enabled ? (neonEligible ? "开启（仅 Neon 生效）" : "开启（当前非 Neon，已跳过）") : "关闭"}`,
          `· 手动锁档：${lock ? lock.tier : "无（自动）"}`,
          `· 基准模型：${baseModel}`,
        ];
        if (last) {
          lines.push(`· 上轮结果：${last.tier} -> ${last.model}（${last.source}: ${last.reason}）`);
        }
        lines.push("用法：/think auto | low | medium | high | xhigh | on | off");
        await replyCommandOutput(evt, lines.join("\n"));
        return true;
      }
      if (sub === "auto" || sub === "default" || sub === "unlock") {
        manualTierLocks.delete(targetKey);
        onceTierHints.delete(targetKey);
        await replyCommandOutput(evt, `已解除 ${targetKey} 的手动锁档，恢复自动前置路由喵~`);
        return true;
      }
      if (sub === "on" || sub === "enable") {
        saveConfig({ ...cfg, autoThinkingRouter: true });
        await replyCommandOutput(evt, "已开启主人私聊自动思考档位前置路由喵~");
        return true;
      }
      if (sub === "off" || sub === "disable") {
        saveConfig({ ...cfg, autoThinkingRouter: false });
        await replyCommandOutput(evt, "已关闭自动思考档位前置路由（将固定使用当前基准模型）。");
        return true;
      }
      if (sub === "low" || sub === "medium" || sub === "high" || sub === "xhigh") {
        manualTierLocks.set(targetKey, { tier: sub, lockedAt: Date.now() });
        onceTierHints.delete(targetKey);
        const nextModel = applyTierToModelId(resolveChatModelId(cfg, targetKey), sub, cfg);
        await replyCommandOutput(evt, `已手动锁定 ${targetKey} 思考档位为 ${sub}（${nextModel}）；发 /think auto 恢复自动路由喵~`);
        return true;
      }
      await replyCommandOutput(evt, "用法：/think [status|auto|low|medium|high|xhigh|on|off]");
      return true;
    }
    if (cmd === "/记忆" || cmd === "/memories") {
      const pageSize = 15;
      const page = Math.max(1, parseInt(arg || "1", 10) || 1);
      const offset = (page - 1) * pageSize;
      const isGroupMemoryView = evt.message_type === "group" && Boolean(evt.group_id);
      let total = 0;
      let memories = [];
      if (isGroupMemoryView) {
        const groupScope = `group:${evt.group_id}`;
        if (typeof memoryScopeAllowed === "function" && !memoryScopeAllowed(groupScope)) {
          await replyCommandOutput(evt, "当前群已暂停或未开启记忆访问，无法在群里展示记忆（可在私聊发 /记忆 查看）。");
          return true;
        }
        const db = typeof getDb === "function" ? getDb() : null;
        const bot = typeof getActiveBotId === "function" ? getActiveBotId(db) : String(cfg.botQQ || "");
        if (db && bot) {
          const totalRow = db.prepare(
            "SELECT COUNT(*) AS cnt FROM accessible_facts WHERE bot_id = ? AND scope = ? AND obsolete = 0",
          ).get(bot, groupScope);
          const rows = db.prepare(
            "SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, tier FROM accessible_facts WHERE bot_id = ? AND scope = ? AND obsolete = 0 ORDER BY id DESC LIMIT ? OFFSET ?",
          ).all(bot, groupScope, pageSize, offset);
          const noMem = (uid) => Boolean(uid && typeof isNoMemoryUser === "function" && isNoMemoryUser(uid));
          total = Number(totalRow?.cnt || 0);
          memories = rows.filter((m) => !noMem(m.about_qq) && !noMem(m.speaker_qq));
        } else {
          const listed = listMemories({ scope: groupScope, limit: pageSize, offset });
          const noMem = (uid) => Boolean(uid && typeof isNoMemoryUser === "function" && isNoMemoryUser(uid));
          total = listed.total;
          memories = listed.memories.filter((m) => !noMem(m.about_qq) && !noMem(m.speaker_qq));
        }
      } else {
        ({ total, memories } = listMemories({ limit: pageSize, offset }));
      }
      if (total === 0) {
        await replyCommandOutput(evt, isGroupMemoryView ? "本群当前还没有可展示的记忆。" : "当前还没有保存任何记忆。");
        return true;
      }
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (memories.length === 0) {
        await replyCommandOutput(evt, `第 ${page} 页没有记忆（共 ${total} 条，总计 ${totalPages} 页）。`);
        return true;
      }
      const tierNames = { 0: "永久", 1: "琐碎", 2: "一般", 3: "重要", 4: "短暂", 5: "小事" };
      const groupOrder = (scope) => {
        if (scope.startsWith("private:")) return 0;
        if (scope.startsWith("group:")) return 1;
        if (scope.startsWith("user:")) return 2;
        return 3;
      };
      const formatScopeHeading = (scope, items) => {
        if (scope.startsWith("private:")) {
          const qq = scope.slice(8);
          const prof = getUserProfile(qq);
          const isBoss = cfg.ownerQQ && qq === String(cfg.ownerQQ);
          const name = prof?.nickname || items.find((x) => x.about_name)?.about_name || "";
          return isBoss ? `【私聊 · 老大(${qq})】` : `【私聊 · ${name ? `${name}(${qq})` : qq}】`;
        }
        if (scope.startsWith("group:")) {
          return `【群聊 · ${scope.slice(6)}】`;
        }
        if (scope.startsWith("user:")) {
          const qq = scope.slice(5);
          const prof = getUserProfile(qq);
          const name = prof?.nickname || items.find((x) => x.about_name)?.about_name || "";
          return `【人物 · ${name ? `${name}(${qq})` : qq}】`;
        }
        return "【全局记忆】";
      };
      const buckets = new Map();
      for (const m of memories) {
        const sc = String(m.scope || "global");
        if (!buckets.has(sc)) buckets.set(sc, []);
        buckets.get(sc).push(m);
      }
      const sortedScopes = [...buckets.keys()].sort((a, b) => groupOrder(a) - groupOrder(b) || a.localeCompare(b));
      const sections = [];
      for (const sc of sortedScopes) {
        const list = buckets.get(sc);
        const heading = formatScopeHeading(sc, list);
        const rows = list.map((m) => {
          const person = m.about_name || (m.about_qq ? `QQ:${m.about_qq}` : "") || m.subject || "";
          const personTag = person ? `${person}: ` : "";
          const tName = tierNames[m.tier] || `T${m.tier}`;
          const body = safeTruncate(String(m.content || "").replace(/\s+/g, " "), 55);
          return `  #${m.id} [${tName}] ${personTag}${body}`;
        });
        sections.push(`${heading}\n${rows.join("\n")}`);
      }
      await replyCommandOutput(evt, `记忆列表（第 ${page}/${totalPages} 页，共 ${total} 条）：\n${sections.join("\n")}`);
      return true;
    }
    if (cmd === "/token" || cmd === "/tokens" || cmd === "/用量" || cmd === "/清空token" || cmd === "/token清空" || cmd === "/清空用量") {
      const isDirectClearCmd = cmd === "/清空token" || cmd === "/token清空" || cmd === "/清空用量";
      const firstArg = String(parts[1] || "").trim().toLowerCase();
      const clearKeywords = new Set(["clear", "reset", "clean", "清空", "清除", "重置", "清零", "清空统计"]);
      const isGroupCmd = evt.message_type === "group" && Boolean(evt.group_id);
      if (isDirectClearCmd || clearKeywords.has(firstArg)) {
        const scopeArgRaw = String(isDirectClearCmd ? (parts[1] || "") : (parts[2] || "")).trim();
        const scopeArg = scopeArgRaw.toLowerCase();
        const isAllScope = scopeArg === "all" || scopeArg === "全部" || scopeArg === "global" || scopeArg === "全局";
        let targetChatKey = "";
        if (!isAllScope) {
          if (scopeArgRaw) {
            targetChatKey = scopeArgRaw;
          } else if (isGroupCmd) {
            targetChatKey = `group:${evt.group_id}`;
          }
        }
        const { deleted } = clearTokenUsage({ chatKey: targetChatKey });
        if (targetChatKey) {
          const isCurrentGroup = isGroupCmd && targetChatKey === `group:${evt.group_id}`;
          const label = isCurrentGroup ? "本群" : targetChatKey;
          const hint = isCurrentGroup ? "（清空全局请发 /token 清空 all）" : "";
          await replyCommandOutput(evt, `🧹 已清空${label}的 Token 统计记录（共 ${deleted} 条）。${hint}`);
        } else {
          await replyCommandOutput(evt, `🧹 已清空全部 Token 统计记录（共 ${deleted} 条）。`);
        }
        return true;
      }
      const arg = firstArg || "24h";
      let rangeHours = 24;
      let rangeLabel = "最近 24 小时";
      if (arg === "7d" || arg === "7" || arg === "168" || arg === "week") {
        rangeHours = 168;
        rangeLabel = "最近 7 天";
      } else if (arg === "30d" || arg === "30" || arg === "720" || arg === "month") {
        rangeHours = 720;
        rangeLabel = "最近 30 天";
      } else if (arg === "all" || arg === "0" || arg === "全部") {
        rangeHours = 0;
        rangeLabel = "全部时间";
      }
      const fmtTok = (n) => {
        const v = Number(n) || 0;
        if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
        if (v >= 10_000) return `${(v / 1000).toFixed(1)}k`;
        if (v >= 1_000) return `${(v / 1000).toFixed(2)}k`;
        return String(v);
      };
      const scopeChatKey = isGroupCmd ? `group:${evt.group_id}` : "";
      const stats = getTokenUsageStats({ rangeHours, chatKey: scopeChatKey });
      const s = stats.summary || {};
      const curModel = resolveModelId(cfg);
      const scopeTitle = isGroupCmd ? `本群 · ${rangeLabel}` : rangeLabel;
      if (!s.calls) {
        await replyCommandOutput(evt, `📊 Token 用量（${scopeTitle}）\n当前模型：${curModel}\n暂无消耗记录。`);
        return true;
      }
      const lines = [
        `📊 Token 用量（${scopeTitle}）`,
        `当前模型：${curModel}`,
        `总消耗：${fmtTok(s.totalTokens)}（${s.calls} 次调用${s.estimatedCalls > 0 ? `，含 ${s.estimatedCalls} 次估算` : ""}）`,
        `KV Cache 命中率：${s.cacheHitRate}%（命中 ${fmtTok(s.cachedReadTokens)}）`,
        `输入 / 输出 / 思考：${fmtTok(s.inputTokens)} / ${fmtTok(s.outputTokens)} / ${fmtTok(s.thoughtTokens)}（思考占比 ${s.thoughtRatio}%）`,
        `有效回复：${fmtTok(s.replyTokens)}（${s.replyCalls} 次） | 沉默(NO_REPLY)：${s.silentRatio}%（${fmtTok(s.silentTokens)} · ${s.silentCalls} 次）`,
      ];
      if (!isGroupCmd && stats.byChat?.length > 0) {
        lines.push("— 分会话 Top5 —");
        for (const c of stats.byChat.slice(0, 5)) {
          lines.push(`· ${c.chatKey}: ${fmtTok(c.totalTokens)} (${c.calls}次, 缓存${c.cacheHitRate}%, 沉默${c.silentRatio}%)`);
        }
      }
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/help" || cmd === "/帮助") {
      const helpLines = [
        "📖 主人可用指令列表：",
        "· /help | /帮助 — 查看本指令列表",
        "· /status | /tasks | /切换 | /工作 | /聊天 — 运行状态与工作、聊天会话",
        "· /控制台 | /panel — 获取 Web 控制台地址",
        "· /监控 [会话|日志 词|恢复] — 全局排障监控与单点恢复 ACP",
        "· /手机 | /服务 [重启 名] — 手机电量温度体检 & 遥控外围服务",
        "· /酒馆 [状态|启动|停止|重启|打开|日志|更新] — SillyTavern 启停/唤起/一键更新",
        "· /账号 [更新] | /清理会话 [天数] — agy 版本账号与会话瘦身",
        "· /额度 | /quota — 实时查询模型剩余额度与会话上下文（ACP）",
        "· /token | /用量 [24h|7d|30d|all|清空] | /本轮用量 | /上下文 — 用量与上下文",
        "· /停 | /reset 或 /new — 中止当前回复（保留上下文）/ 重置会话",
        "· /静音 [分钟] | /解禁 — 单群临时静音与解除",
        "· /加白 | /退白 | /白名单 — 群白名单快速管理",
        "· /model [全局] <家族> [档位] | /think [auto|off|low|med|high|xhigh] | /persona <人设> — 模型/思考路由/人设",
        "· /记忆 | /档案 [QQ/昵称|删 QQ] | /整理记忆 — 记忆与群友档案",
        "· /收图 | /偷图标签 — 表情包收藏与标签查看",
        "· /天气 [城市] | /好感 [榜/@某人] | /github — 本地零 Token 实用查询",
        "· /pause | /resume | /dryrun | /重启 — 暂停/演练/重启网关",
        "· /黑名单 | /拉黑 | /解封 — 黑名单管理",
      ];
      await replyCommandOutput(evt, helpLines.join("\n"));
      return true;
    }
    if (cmd === "/重启" || cmd === "/restart") {
      await requestGatewayRestart("owner_command", 600, async state => {
        const text = state === "deferred"
          ? "已安排重启，等当前任务结束后执行。"
          : "🔄 收到！正在重启网关服务，稍等几秒就好~";
        try {
          // OneBot normally times out in 8s. A stuck transport must not leave
          // the gateway permanently reserved for a restart.
          const deadline = globalThis.AbortSignal?.timeout?.(10000);
          const sent = replyCommandOutput(evt,text);
          if (!deadline) await sent;
          else await Promise.race([sent,new Promise(done => deadline.addEventListener("abort",done,{once:true}))]);
        } catch (err) {
          log?.("Restart confirmation failed", err?.message || String(err));
        }
      });
      return true;
    }
    if (cmd === "/额度" || cmd === "/quota") {
      try {
        const snap = await queryQuotaSnapshot(evt, cfg);
        log(`Quota queried via ${snap.via}${snap.durationMs ? ` (${snap.durationMs}ms)` : ""}`);
        const formatted = snap.raw ? formatQuotaOutput(snap.raw, snap) : "";
        await replyCommandOutput(evt, formatted || "未获取到额度信息，请稍后再试。");
      } catch (err) {
        await replyCommandOutput(evt, `查询额度失败：${err?.message || String(err)}`);
      }
      return true;
    }
    if (cmd === "/整理记忆" || cmd === "/distill") {
      if (typeof ctx.runDistillNow !== "function") {
        await replyCommandOutput(evt, "后台记忆整理未就绪（需要主模型 ACP 连接）。");
        return true;
      }
      await replyCommandOutput(evt, "🧹 收到！已在后台开始全服记忆整理并追平积压，跑完给你发总战报喵~");
      ctx.runDistillNow(cfg, { force: true, drainAll: true })
        .then(async (res) => {
          if (!res.ok) {
            await replyCommandOutput(evt, `记忆整理跳过：${res.reason}`);
            return;
          }
          if (!res.results || res.results.length === 0) {
            await replyCommandOutput(evt, "当前所有群都已是最新，没有需要整理的新聊天记录喵~");
            return;
          }
          const byChat = new Map();
          for (const r of res.results) {
            const cur = byChat.get(r.chatKey) || { processed: 0, saved: 0, updated: 0, superseded: 0, profiles: 0, batches: 0 };
            cur.processed += Number(r.processed || 0);
            cur.saved += Number(r.saved || 0);
            cur.updated += Number(r.updated || 0);
            cur.superseded += Number(r.superseded || 0);
            cur.profiles += Number(r.profiles || 0);
            cur.batches += 1;
            byChat.set(r.chatKey, cur);
          }
          const summary = [...byChat.entries()]
            .map(([k, v]) => `· ${k}: 扫${v.processed}条(${v.batches}批) → 新增${v.saved}/更新${v.updated}/淘汰${v.superseded}记忆 · 画像${v.profiles}个`)
            .join("\n");
          await replyCommandOutput(evt, safeTruncate(`✅ 全服记忆整理完成：\n${summary}`, 2800));
        })
        .catch(async (err) => {
          await replyCommandOutput(evt, safeTruncate(`记忆整理失败：${err?.message || err}`, 1000)).catch(() => {});
        });
      return true;
    }
    if (cmd === "/reset" || cmd === "/new" || cmd === "/老吴") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const reset = await resetChatSession(targetKey, cfg, () => {
        onceTierHints.delete(targetKey);
        lastRoutedTier.delete(targetKey);
        if (evt.message_type === "group" && evt.group_id) {
          const gid = String(evt.group_id);
          discardGroup(gid);
          groupFollowUpState.delete(gid);
          groupChimeInState.delete(gid);
        } else {
          if (privateTimers?.has?.(targetKey)) {
            clearTimeout(privateTimers.get(targetKey));
            privateTimers.delete(targetKey);
          }
          privateBuffers?.delete?.(targetKey);
          privateFirstAt?.delete?.(targetKey);
          if (privateDebounceSeq) privateDebounceSeq.set(targetKey, (privateDebounceSeq.get(targetKey) || 0) + 1);
        }
      });
      const workReset = targetKey.endsWith(":work") && !reset.changed;
      await replyCommandOutput(evt, workReset
        ? (reset.hadSession ? "已重置当前会话，下一条工作消息将开启新任务。" : "当前会话已为空，下一条工作消息将开启新任务。")
        : resetNotice(targetKey,reset));
      return true;
    }
    return false;
  }

  return handleOwnerSlashCommand;
}

// Gateway quota, monitor, health, service, and profile reporting helpers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  deleteUserProfile,
  getChatSession,
  getUserProfile,
  listChatSessions,
  listUserProfiles,
} from "../../../shared/memory.mjs";
import { getCatWorkspaceDir } from "../../../shared/workspace.mjs";

export function createGatewayReports(ctx) {
  const {
    execFileAsync,
    resolveAgyBinary,
    isAcpBackend,
    getAcpClient,
    getOwnerAcpClient,
    setOwnerAcpClient,
    getChatAcpClient,
    setChatAcpClient,
    buildAcpMcpServers,
    enqueueChat,
    abortChatInFlight,
    getOwnerPrivateChatKey,
    getTrackedChatContextTokens,
    listActiveMutedGroups,
    getActiveWs,
    getNextProactiveAt,
    activeChatRuns,
    chatQueues,
    groupBuffers,
    privateBuffers,
    log,
  } = ctx;

  function formatQuotaResetTime(isoText) {
    const s = String(isoText || "").trim();
    if (!s) return "";
    let dt;
    const cstMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s*(?:CST|Asia\/Shanghai|\+08:?00))?$/i);
    if (cstMatch) {
      const [, y, mo, d, h, mi, sec = "00"] = cstMatch;
      dt = new Date(`${y}-${mo}-${d}T${h}:${mi}:${sec}+08:00`);
    } else {
      dt = new Date(s);
    }
    if (Number.isNaN(dt.getTime())) return s;
    const partsOf = (d) => {
      const map = {};
      for (const p of new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(d)) {
        map[p.type] = p.value;
      }
      return map;
    };
    const nowP = partsOf(new Date());
    const tgtP = partsOf(dt);
    const hm = `${tgtP.hour}:${tgtP.minute}`;
    if (nowP.year === tgtP.year && nowP.month === tgtP.month && nowP.day === tgtP.day) {
      return `今天 ${hm} 重置`;
    }
    const tomorrow = new Date(Date.now() + 86400_000);
    const tomP = partsOf(tomorrow);
    if (tomP.year === tgtP.year && tomP.month === tgtP.month && tomP.day === tgtP.day) {
      return `明天 ${hm} 重置`;
    }
    return `${tgtP.month}-${tgtP.day} ${hm} 重置`;
  }

  function formatCompactTokenCount(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num < 0) return String(n);
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(Math.round(num));
  }

  function formatQuotaOutput(raw, { via = "", includeSession = false, durationMs = 0 } = {}) {
    const lines = String(raw || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return "";

    const mapModelGroup = (name) => {
      const low = name.toLowerCase();
      if (low === "gemini models") return "Gemini 模型";
      if (low === "claude and gpt models") return "Claude / GPT 模型";
      return name.replace(/\bmodels\b/gi, "模型").replace(/\band\b/gi, "/").trim();
    };

    const mapMetric = (metric) => {
      const low = metric.toLowerCase();
      if (low.includes("five hour") || low.includes("5-hour") || low.includes("5 hour")) {
        return { label: "5小时剩余", order: 1 };
      }
      if (low.includes("daily") || low.includes("day")) {
        return { label: "今日剩余", order: 2 };
      }
      if (low.includes("weekly") || low.includes("week")) {
        return { label: "本周剩余", order: 3 };
      }
      if (low.includes("monthly") || low.includes("month")) {
        return { label: "本月剩余", order: 4 };
      }
      const translated = metric
        .replace(/limit\s+remaining/gi, "限额剩余")
        .replace(/remaining/gi, "剩余")
        .replace(/limit/gi, "限额")
        .trim();
      return { label: translated || metric, order: 9 };
    };

    const groups = new Map();
    const sessionLines = [];
    const fallbackLines = [];
    let section = "";
    let currentGroup = "";

    for (const line of lines) {
      if (/^#{1,6}\s*session$/i.test(line)) {
        section = "session";
        currentGroup = "";
        continue;
      }
      if (/^#{1,6}\s*quota$/i.test(line)) {
        section = "quota";
        currentGroup = "";
        continue;
      }

      if (section === "session") {
        const ctxMatch = line.match(/^-\s*Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens(?:\s*\(([^)]+)\))?/i);
        if (ctxMatch) {
          const used = Number(ctxMatch[1].replace(/,/g, ""));
          const limit = Number(ctxMatch[2].replace(/,/g, ""));
          const pct = ctxMatch[3] ? `（${ctxMatch[3]}）` : "";
          sessionLines.push(`· 上下文：${formatCompactTokenCount(used)} / ${formatCompactTokenCount(limit)}${pct}`);
          continue;
        }
        const totMatch = line.match(/^-\s*Total\s+tokens:\s*([\d,]+)/i);
        if (totMatch) {
          const tot = Number(totMatch[1].replace(/,/g, ""));
          sessionLines.push(`· 累计消耗：${formatCompactTokenCount(tot)} tokens`);
          continue;
        }
        continue;
      }

      const boldGroupMatch = line.match(/^-\s*\*\*(.+?)\*\*$/);
      if (boldGroupMatch) {
        currentGroup = mapModelGroup(boldGroupMatch[1].trim());
        if (!groups.has(currentGroup)) groups.set(currentGroup, []);
        continue;
      }

      if (currentGroup && line.startsWith("-")) {
        const itemMatch = line.match(/^-\s*([^:]+):\s*([^()]+?)(?:\s*\(resets\s+([^)]+)\))?$/i);
        if (itemMatch) {
          const { label, order } = mapMetric(itemMatch[1].trim());
          const value = itemMatch[2].trim();
          const resetText = formatQuotaResetTime(itemMatch[3] || "");
          groups.get(currentGroup).push({ label, order, value, resetText });
          continue;
        }
      }

      const cols = line.includes("\t")
        ? line.split("\t").map((c) => c.trim())
        : line.split(/\s{2,}/).map((c) => c.trim());
      if (cols.length >= 3) {
        const groupName = mapModelGroup(cols[0]);
        const { label, order } = mapMetric(cols[1]);
        const value = cols[2];
        const resetText = formatQuotaResetTime(cols[3] || "");
        if (!groups.has(groupName)) groups.set(groupName, []);
        groups.get(groupName).push({ label, order, value, resetText });
      } else if (section !== "quota") {
        fallbackLines.push(line);
      }
    }

    const viaTag = via === "acp"
      ? `（ACP 实时${durationMs > 0 ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}）`
      : (via === "cli" ? "（CLI 回退）" : "");
    const header = `📈 模型剩余额度${viaTag}`;

    if (groups.size === 0) {
      return `${header}\n${fallbackLines.join("\n")}`;
    }

    const out = [header];
    for (const [groupName, items] of groups.entries()) {
      items.sort((a, b) => a.order - b.order);
      out.push(`【${groupName}】`);
      for (const item of items) {
        const resetPart = item.resetText ? `（${item.resetText}）` : "";
        out.push(`· ${item.label}：${item.value}${resetPart}`);
      }
    }
    if (includeSession && sessionLines.length > 0) {
      out.push("【当前会话上下文】", ...sessionLines);
    }
    if (fallbackLines.length > 0) {
      out.push(...fallbackLines);
    }
    return out.join("\n");
  }

  async function queryAcpUsageOnSession(acp, chatKey, sessionId, isOwnerScope) {
    return enqueueChat(chatKey, async () => {
      try {
        const res = await acp.prompt(sessionId, "/usage", { timeoutMs: 15000 });
        if (res?.text && res.text.trim()) {
          return { raw: res.text.trim(), durationMs: res.durationMs || 0 };
        }
      } catch {
        await acp.loadSession({
          sessionId,
          cwd: getCatWorkspaceDir(),
          mcpServers: buildAcpMcpServers({ isOwnerPrivate: isOwnerScope }),
        });
        const res = await acp.prompt(sessionId, "/usage", { timeoutMs: 15000 });
        if (res?.text && res.text.trim()) {
          return { raw: res.text.trim(), durationMs: res.durationMs || 0 };
        }
      }
      return null;
    });
  }

  async function queryQuotaSnapshot(evt, cfg) {
    const isGroup = Boolean(evt.message_type === "group" && evt.group_id);
    const isOwnerPrivate = Boolean(!isGroup && cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ));
    const targetKey = isGroup
      ? `group:${evt.group_id}`
      : getOwnerPrivateChatKey(evt.user_id, isOwnerPrivate);

    if (isAcpBackend(cfg)) {
      // 1. Prefer the current chat's own idle ACP session (zero cold-start + includes live context)
      const existing = getChatSession(targetKey);
      if (existing?.conversationId && !chatQueues.has(targetKey)) {
        const acp = getAcpClient({ isOwnerPrivate });
        if (!acp.activeTurns.has(existing.conversationId)) {
          try {
            const hit = await queryAcpUsageOnSession(acp, targetKey, existing.conversationId, isOwnerPrivate);
            if (hit?.raw) {
              return { raw: hit.raw, via: "acp", includeSession: true, durationMs: hit.durationMs };
            }
          } catch (err) {
            log(`ACP /usage on ${targetKey} failed, trying fallback:`, err?.message || String(err));
          }
        }
      }

      // 2. Borrow another already-warm, idle ACP session (quota only, zero new process)
      try {
        const sessions = listChatSessions()
          .filter((s) => s.conversation_id && s.chat_key !== targetKey)
          .sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0));
        for (const s of sessions) {
          const isOwnerScope = String(s.chat_key || "").startsWith("private:");
          const client = isOwnerScope ? getOwnerAcpClient() : getChatAcpClient();
          const isWarm = Boolean(client && client.initialized && client.proc && !client.proc.killed && client.proc.exitCode === null);
          if (!isWarm || chatQueues.has(s.chat_key) || client.activeTurns.has(s.conversation_id)) continue;
          try {
            const hit = await queryAcpUsageOnSession(client, s.chat_key, s.conversation_id, isOwnerScope);
            if (hit?.raw) {
              return { raw: hit.raw, via: "acp", includeSession: false, durationMs: hit.durationMs };
            }
          } catch (err) {
            log(`ACP /usage borrow on ${s.chat_key} failed:`, err?.message || String(err));
          }
        }
      } catch {}
    }

    // 3. Fallback to lightweight `agy usage` CLI (replaces heavy `agy -p /quota`)
    const { stdout, stderr } = await execFileAsync(resolveAgyBinary(), ["usage"], {
      timeout: 30000,
      env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin" },
    });
    return { raw: String(stdout || stderr || "").trim(), via: "cli", includeSession: false, durationMs: 0 };
  }

  function formatDurationZh(ms) {
    const sec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remS = sec % 60;
    if (min < 60) return `${min}m${remS}s`;
    const hr = Math.floor(min / 60);
    const remM = min % 60;
    if (hr < 24) return `${hr}h${remM}m`;
    const day = Math.floor(hr / 24);
    const remH = hr % 24;
    return `${day}d${remH}h`;
  }

  function readProcRssMb(pid) {
    if (!pid) return null;
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (!m) return null;
      return Math.round(Number(m[1]) / 1024);
    } catch {
      return null;
    }
  }

  function readSystemMemorySummary() {
    try {
      const txt = fs.readFileSync("/proc/meminfo", "utf8");
      const getKb = (key) => {
        const m = txt.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m"));
        return m ? Number(m[1]) : 0;
      };
      const memTotal = getKb("MemTotal");
      const memAvail = getKb("MemAvailable") || getKb("MemFree");
      const swapTotal = getKb("SwapTotal");
      const swapFree = getKb("SwapFree");
      const swapUsed = Math.max(0, swapTotal - swapFree);
      const fmtGb = (kb) => (kb >= 1024 * 1024 ? `${(kb / 1048576).toFixed(1)}GB` : `${Math.round(kb / 1024)}MB`);
      return `可用 ${fmtGb(memAvail)} / ${fmtGb(memTotal)}｜Swap 已用 ${fmtGb(swapUsed)} / ${fmtGb(swapTotal)}`;
    } catch {
      return "读取失败";
    }
  }

  function describeAcpClientHealth(label, client) {
    if (!client) return `· ${label}：未启动（懒加载）`;
    const alive = Boolean(client.proc && !client.proc.killed && client.proc.exitCode === null);
    if (!alive) return `· ${label}：已退出（下次调用自动拉起，或发 /监控 恢复）`;
    const pid = client.proc.pid;
    const rss = readProcRssMb(pid);
    const rssStr = rss !== null ? `, ${rss}MB` : "";
    const active = client.activeTurns?.size || 0;
    const pending = client.pending?.size || 0;
    const warn = pending > active + 2 ? " ⚠️RPC堆积" : "";
    return `· ${label}：运行中 (PID ${pid}${rssStr}, 活跃turn=${active}, 挂起RPC=${pending})${warn}`;
  }

  function readAgySummariesSnapshot() {
    const dbPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db");
    const convDir = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
    const out = { ok: false, total: 0, diskMb: 0, stuck: [], recent: [] };

    try {
      if (fs.existsSync(convDir)) {
        let bytes = 0;
        for (const name of fs.readdirSync(convDir)) {
          try {
            const st = fs.statSync(path.join(convDir, name));
            if (st.isFile()) bytes += st.size;
          } catch {}
        }
        out.diskMb = Number((bytes / 1048576).toFixed(1));
      }
    } catch {}

    if (!fs.existsSync(dbPath)) return out;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const row = db.prepare("SELECT COUNT(*) AS c FROM conversation_summaries").get();
      out.total = Number(row?.c || 0);
      out.stuck = db.prepare(
        `SELECT conversation_id, title, agent_name, status, not_fully_idle, step_count, last_modified_time
         FROM conversation_summaries
         WHERE (status != 'CASCADE_RUN_STATUS_IDLE' AND status != '') OR not_fully_idle = 1
         ORDER BY last_modified_time DESC
         LIMIT 8`
      ).all();
      out.recent = db.prepare(
        `SELECT conversation_id, title, agent_name, status, not_fully_idle, step_count, last_modified_time
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT 8`
      ).all();
      out.ok = true;
    } catch (err) {
      out.error = err?.message || String(err);
    } finally {
      try { db?.close(); } catch {}
    }
    return out;
  }

  function readRecentHepcatLogs({ maxLines = 12, errorsOnly = true, filter = "" } = {}) {
    const logPath = "/root/logs/hepcat.log";
    if (!fs.existsSync(logPath)) return [];
    let fd = null;
    try {
      const st = fs.statSync(logPath);
      const readBytes = Math.min(st.size, 131072);
      const buf = Buffer.alloc(readBytes);
      fd = fs.openSync(logPath, "r");
      fs.readSync(fd, buf, 0, readBytes, Math.max(0, st.size - readBytes));
      const rawLines = buf.toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const cleaned = rawLines.filter((l) => !/ExperimentalWarning:|trace-warnings/i.test(l));
      const kw = String(filter || "").trim().toLowerCase();
      let matched;
      if (kw) {
        matched = cleaned.filter((l) => l.toLowerCase().includes(kw));
      } else if (errorsOnly) {
        matched = cleaned.filter((l) => /failed|error|aborted|rejected|timeout|HTTP\s+[45]\d\d|exited|stderr|崩溃|失败|异常/i.test(l));
      } else {
        matched = cleaned;
      }
      return matched.slice(-maxLines).map((l) => {
        const compact = l.replace(/^(\[\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\]\s*)?\[qq-bot-gateway\]\s*/i, "$1");
        return compact.length > 130 ? `${compact.slice(0, 127)}...` : compact;
      });
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  function buildMonitorOverview(cfg) {
    const wsOpen = Boolean(getActiveWs() && getActiveWs().readyState === 1);
    const gwRss = Math.round(process.memoryUsage().rss / 1048576);
    const upStr = formatDurationZh(process.uptime() * 1000);
    const modeStr = `${cfg.paused ? "已暂停" : "运行中"}｜试运行:${cfg.dryRun ? "开" : "关"}｜WS:${wsOpen ? "已连接✅" : "未连接⚠️"}`;
    const proStr = getNextProactiveAt() > Date.now()
      ? new Date(getNextProactiveAt()).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
      : "未排程";

    const lines = [
      "🩺 Hepcat 排障监控总览",
      `· 网关：${modeStr}`,
      `· 运行：${upStr}（GW ${gwRss}MB）｜下次主动：${proStr}`,
      `· 手机内存：${readSystemMemorySummary()}`,
      "【ACP 子进程】",
      describeAcpClientHealth("主人(owner)", getOwnerAcpClient()),
      describeAcpClientHealth("群聊(chat)", getChatAcpClient()),
    ];

    // Active & queued tasks across all chats
    const runningEntries = [];
    for (const [k, info] of activeChatRuns.entries()) {
      runningEntries.push(`${k} (${formatDurationZh(Date.now() - info.startedAt)})`);
    }
    let bufferedGroupMsgs = 0;
    for (const list of groupBuffers.values()) bufferedGroupMsgs += list.length;
    let bufferedPrivMsgs = 0;
    for (const list of privateBuffers.values()) bufferedPrivMsgs += list.length;
    lines.push("【任务队列】");
    lines.push(
      runningEntries.length > 0
        ? `· 运行中(${runningEntries.length})：${runningEntries.join("、")}`
        : "· 运行中：无（全部空闲）"
    );
    const mutedList = listActiveMutedGroups();
    const mutedTag = mutedList.length > 0 ? `｜静音群：${mutedList.map((m) => `${m.groupId}(${formatDurationZh(m.remainMs)})`).join(",")}` : "";
    lines.push(`· 排队会话：${chatQueues.size}｜缓冲消息：群 ${bufferedGroupMsgs} / 私聊 ${bufferedPrivMsgs}${mutedTag}`);

    // agy conversation_summaries.db check
    const agySnap = readAgySummariesSnapshot();
    lines.push("【agy 会话状态】");
    if (agySnap.ok) {
      lines.push(`· 本地会话：${agySnap.total} 个（约 ${agySnap.diskMb}MB）｜未空闲/卡住：${agySnap.stuck.length} 个`);
      for (const s of agySnap.stuck.slice(0, 3)) {
        const sid = String(s.conversation_id || "").slice(0, 8);
        const st = String(s.status || "").replace(/^CASCADE_RUN_STATUS_/, "");
        lines.push(`  ⚠️ ${sid} [${s.agent_name || "-"}] ${st} (step=${s.step_count})`);
      }
    } else {
      lines.push(`· agy 摘要库读取跳过${agySnap.error ? `：${agySnap.error}` : ""}`);
    }

    // Recent errors from hepcat.log
    const errs = readRecentHepcatLogs({ maxLines: 5, errorsOnly: true });
    lines.push("【近期报错（最多5条）】");
    if (errs.length === 0) {
      lines.push("· 近期日志未发现报错 ✅");
    } else {
      for (const e of errs) lines.push(`· ${e}`);
    }

    lines.push("💡 子指令：/监控 会话 ｜ /监控 日志 [关键词/全部] ｜ /监控 恢复 [owner|chat|all]");
    return lines.join("\n");
  }

  function buildMonitorSessions() {
    const sessions = listChatSessions()
      .filter((s) => s.conversation_id)
      .sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0));
    const lines = ["📋 活跃会话视图（QQ 版 agentview）"];

    lines.push(`【网关绑定会话（共 ${sessions.length} 个，显示前 10）】`);
    if (sessions.length === 0) {
      lines.push("· 暂无已绑定的活跃会话");
    } else {
      for (const s of sessions.slice(0, 10)) {
        const run = activeChatRuns.get(s.chat_key);
        const runTag = run ? `运行中(${formatDurationZh(Date.now() - run.startedAt)})` : "空闲";
        const ago = s.last_active_at ? `${formatDurationZh(Date.now() - s.last_active_at)}前` : "-";
        const ctx = getTrackedChatContextTokens(s.chat_key);
        const ctxStr = ctx > 0 ? `ctx ${formatCompactTokenCount(ctx)}` : "ctx -";
        const sid = String(s.conversation_id).slice(0, 8);
        lines.push(`· ${s.chat_key}｜${runTag}｜${s.turn_count}轮｜${ctxStr}｜${ago}｜${sid}`);
      }
    }

    const agySnap = readAgySummariesSnapshot();
    lines.push("【agy 底层未空闲 / 卡住会话】");
    if (!agySnap.ok) {
      lines.push(`· 摘要库读取失败${agySnap.error ? `：${agySnap.error}` : ""}`);
    } else if (agySnap.stuck.length === 0) {
      lines.push(`· 无卡住/待处理会话 ✅（共 ${agySnap.total} 个，占 ${agySnap.diskMb}MB）`);
    } else {
      for (const s of agySnap.stuck) {
        const sid = String(s.conversation_id || "").slice(0, 8);
        const st = String(s.status || "").replace(/^CASCADE_RUN_STATUS_/, "");
        const title = String(s.title || "(无标题)").slice(0, 24);
        lines.push(`· ⚠️ ${sid} [${s.agent_name || "-"}] ${st}｜step=${s.step_count}｜${title}`);
      }
      lines.push(`· 共 ${agySnap.total} 个历史会话，占 ${agySnap.diskMb}MB`);
    }
    return lines.join("\n");
  }

  function buildMonitorLogs(rawArg) {
    const kw = String(rawArg || "").trim();
    const showAll = /^(?:全部|all)$/i.test(kw);
    const filter = showAll ? "" : kw;
    const entries = readRecentHepcatLogs({
      maxLines: 15,
      errorsOnly: !showAll && !filter,
      filter,
    });
    const title = showAll
      ? "📜 最近 15 条网关日志"
      : (filter ? `📜 日志检索「${filter}」（最多15条）` : "📜 最近报错日志（最多15条）");
    if (entries.length === 0) {
      return `${title}\n· 未匹配到相关日志`;
    }
    return `${title}\n${entries.map((l) => `· ${l}`).join("\n")}`;
  }

  function recoverAcpClients(scopeArg) {
    const low = String(scopeArg || "").trim().toLowerCase();
    const doOwner = !low || low === "all" || low === "全部" || low === "owner" || low === "主人";
    const doChat = !low || low === "all" || low === "全部" || low === "chat" || low === "群聊" || low === "group";
    if (!doOwner && !doChat) {
      return "用法：/监控 恢复 [owner|chat|all]";
    }
    const actions = [];
    let abortedChats = 0;

    if (doOwner) {
      if (getOwnerAcpClient()) {
        try { getOwnerAcpClient().close(); } catch {}
        setOwnerAcpClient(null);
        actions.push("已释放主人 ACP(owner) 进程");
      } else {
        actions.push("主人 ACP(owner) 本未运行");
      }
      for (const k of [...activeChatRuns.keys(), ...chatQueues.keys()]) {
        if (String(k).startsWith("private:")) {
          abortChatInFlight(k);
          activeChatRuns.delete(k);
          abortedChats++;
        }
      }
    }

    if (doChat) {
      if (getChatAcpClient()) {
        try { getChatAcpClient().close(); } catch {}
        setChatAcpClient(null);
        actions.push("已释放群聊 ACP(chat) 进程");
      } else {
        actions.push("群聊 ACP(chat) 本未运行");
      }
      for (const k of [...activeChatRuns.keys(), ...chatQueues.keys()]) {
        if (String(k).startsWith("group:")) {
          abortChatInFlight(k);
          activeChatRuns.delete(k);
          abortedChats++;
        }
      }
    }

    log(`Manual ACP recovery executed (scope=${low || "all"}, abortedChats=${abortedChats})`);
    return `🛠️ 单点恢复完成（网关与 OneBot 连接保持在线）：\n· ${actions.join("\n· ")}\n· 清理卡住队列：${abortedChats} 个\n下一条消息会自动重新拉起 ACP 并接续原会话。`;
  }

  function formatClockHmZh(epochMs) {
    return new Date(epochMs).toLocaleTimeString("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function readSmallFile(p) {
    try {
      return fs.readFileSync(p, "utf8").trim();
    } catch {
      return "";
    }
  }

  async function probeWbProxyHealth() {
    const result = { alive: false, status: 0, latencyMs: 0, checkin: null };
    const t0 = Date.now();
    try {
      const res = await fetch("http://127.0.0.1:3212/v1/models", {
        signal: AbortSignal.timeout(2500),
      });
      result.alive = true;
      result.status = res.status;
      result.latencyMs = Date.now() - t0;
    } catch {}
    try {
      const raw = readSmallFile("/root/.dsh/wbproxy/checkin.state.json");
      if (raw) result.checkin = JSON.parse(raw);
    } catch {}
    return result;
  }

  async function buildPhoneHealthReport() {
    const cap = readSmallFile("/sys/class/power_supply/battery/capacity");
    const rawStatus = readSmallFile("/sys/class/power_supply/battery/status");
    const rawTemp = readSmallFile("/sys/class/power_supply/battery/temp");
    const rawVolt = readSmallFile("/sys/class/power_supply/battery/voltage_now");
    const rawCurr = readSmallFile("/sys/class/power_supply/battery/current_now");

    const statusMap = {
      Charging: "充电中 ⚡",
      Discharging: "放电中 🔋",
      Full: "已充满 ✅",
      "Not charging": "未充电/旁路供电 🔌",
    };
    const statusZh = statusMap[rawStatus] || rawStatus || "未知";
    const tempStr = rawTemp ? `${(Number(rawTemp) / 10).toFixed(1)}°C` : "未知";
    const voltStr = rawVolt ? `${(Number(rawVolt) / 1e6).toFixed(2)}V` : "";
    const currStr = rawCurr ? `${Math.round(Number(rawCurr) / 1000)}mA` : "";
    const elecExtra = [voltStr, currStr].filter(Boolean).join(" / ");

    const loadRaw = readSmallFile("/proc/loadavg").split(/\s+/).slice(0, 3).join(" / ") || "未知";
    const upSec = Number(readSmallFile("/proc/uptime").split(/\s+/)[0] || 0);
    const upStr = upSec > 0 ? formatDurationZh(upSec * 1000) : "未知";

    let diskStr = "读取失败";
    try {
      const { stdout } = await execFileAsync("df", ["-h", "/sdcard"], { timeout: 3000 });
      const dfLine = String(stdout || "").trim().split(/\r?\n/).slice(-1)[0] || "";
      const cols = dfLine.trim().split(/\s+/);
      if (cols.length >= 5) {
        diskStr = `已用 ${cols[2]} / ${cols[1]}（${cols[4]}），剩余 ${cols[3]}`;
      }
    } catch {}

    const netDev = readSmallFile("/proc/net/dev");
    const hasTun = /\btun0:/i.test(netDev);
    const wb = await probeWbProxyHealth();

    const lines = [
      "📱 手机硬件体检",
      `· 电量：${cap ? `${cap}%` : "未知"}（${statusZh}${elecExtra ? `，${elecExtra}` : ""}）`,
      `· 电池温度：${tempStr}`,
      `· 内存：${readSystemMemorySummary()}`,
      `· 存储：${diskStr}`,
      `· CPU 负载：${loadRaw}｜开机：${upStr}`,
      `· 网络代理：Clash(tun0) ${hasTun ? "在线✅" : "未开启⚠️"}｜WorkBuddy反代 ${wb.alive ? `HTTP ${wb.status} (${wb.latencyMs}ms)` : "离线⚠️"}`,
    ];
    return lines.join("\n");
  }

  async function isPatternRunning(pattern) {
    try {
      await execFileAsync("pgrep", ["-f", pattern], { timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  async function buildServicesStatusReport() {
    const checks = [
      ["QQ 主号", "/opt/QQ/qq"],
      ["QQ2", "user-data-dir=/root/qq2-home/.config/QQ"],
      ["SnowLuma", "snowluma"],
      ["DSH 面板", "profile web"],
      ["WebUI(:8090)", "webui.mjs"],
      ["Hepcat 网关", "hepcat-bot/sidecars/gateway/gateway.mjs"],
      ["HepcatUI(:8091)", "hepcat-bot/app/web-panel.mjs"],
      ["WorkBuddy(:3212)", "wbproxy/proxy.mjs"],
      ["Xvfb", "Xvfb :1"],
    ];
    const [statuses, wb] = await Promise.all([
      Promise.all(checks.map(async ([name, pat]) => [name, await isPatternRunning(pat)])),
      probeWbProxyHealth(),
    ]);

    const lines = ["🖥️ 手机服务运行状态"];
    for (const [name, alive] of statuses) {
      lines.push(`· ${name}：${alive ? "运行中 ✅" : "未运行 ❌"}`);
    }
    lines.push("【WorkBuddy 反代体检】");
    lines.push(`· 接口连通：${wb.alive ? `正常 (HTTP ${wb.status}, ${wb.latencyMs}ms)` : "不可达 ⚠️"}`);
    if (wb.checkin) {
      const d = wb.checkin.lastDate || "-";
      const rep = wb.checkin.lastReport || wb.checkin.lastResult || "-";
      lines.push(`· 签到状态：${d}｜${rep}`);
    }
    lines.push("💡 重启单项：/服务 重启 snow | dsh | web | qq2 | hepcatui | wbproxy");
    return lines.join("\n");
  }

  async function restartAllowedService(targetRaw) {
    const t = String(targetRaw || "").trim().toLowerCase();
    const env = {
      ...process.env,
      HOME: "/root",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      DISPLAY: ":1",
      TZ: "Asia/Shanghai",
    };
    if (t === "snow" || t === "snowluma") {
      await execFileAsync("/bin/bash", ["/root/ctl.sh", "snow"], { timeout: 30000, env });
      return "✅ SnowLuma 已重启。";
    }
    if (t === "dsh") {
      await execFileAsync("/bin/bash", ["/root/ctl.sh", "dsh"], { timeout: 30000, env });
      return "✅ DSH 面板已重启。";
    }
    if (t === "web" || t === "webui") {
      await execFileAsync("/bin/bash", ["/root/ctl.sh", "webrestart"], { timeout: 20000, env });
      return "✅ WebUI (:8090) 已重启。";
    }
    if (t === "qq2") {
      await execFileAsync("/bin/bash", ["-c", "/root/ctl.sh qq2stop; sleep 1; /root/ctl.sh qq2"], { timeout: 30000, env });
      return "✅ QQ2 已重启（如掉登录请去 noVNC 扫码）。";
    }
    if (t === "hepcatui" || t === "panel") {
      await execFileAsync("/bin/bash", ["-c", "pkill -f 'hepcat-bot/app/web-panel.mjs' 2>/dev/null || true; sleep 1; /root/ctl.sh hepcatui"], { timeout: 20000, env });
      return "✅ HepcatUI (:8091) 已重启。";
    }
    if (t === "wbproxy" || t === "workbuddy" || t === "wb") {
      const { stdout } = await execFileAsync("/bin/bash", ["-c", "/root/.dsh/wbproxy/wb.sh stop >/dev/null 2>&1 || true; sleep 1; /root/.dsh/wbproxy/wb.sh start"], { timeout: 20000, env });
      const wb = await probeWbProxyHealth();
      return `✅ WorkBuddy 反代已重启：${wb.alive ? `HTTP ${wb.status} (${wb.latencyMs}ms)` : (String(stdout || "").trim() || "请稍候检查")}`;
    }
    if (t === "hepcat" || t === "gateway") {
      return "重启 Hepcat 网关本身请直接发 /重启（或只恢复卡死 ACP 发 /监控 恢复）。";
    }
    if (t === "qq" || t === "qq主号") {
      return "⚠️ 重启 QQ 主号会断开当前 OneBot 连接且可能需扫码，为防失联已禁止误触；如确需重启请在控制台 http://127.0.0.1:8090 操作。";
    }
    return "支持重启的服务：snow、dsh、web、qq2、hepcatui、wbproxy（用法：/服务 重启 wbproxy）";
  }

  function formatProfileReport(argRaw) {
    const raw = String(argRaw || "").trim();
    const subParts = raw ? raw.split(/\s+/) : [];
    const first = (subParts[0] || "").toLowerCase();

    if (first === "删" || first === "删除" || first === "del" || first === "delete" || first === "清空") {
      const qqMatch = raw.match(/(\d{5,15})/);
      if (!qqMatch) return "请指定要删除档案的 QQ 号，例如：/档案 删 123456789";
      const res = deleteUserProfile(qqMatch[1]);
      return res.deleted
        ? `✅ 已删除 QQ ${qqMatch[1]} 的人物档案，后续聊天会重新学习印象。`
        : `未找到 QQ ${qqMatch[1]} 的人物档案。`;
    }

    const all = listUserProfiles(200);
    if (all.length === 0) {
      return "📇 当前还没有建立任何群友人物档案。";
    }

    if (!raw || first === "列表" || first === "list" || first === "全部") {
      const top = all.slice(0, 20);
      const lines = [`📇 群友人物档案（共 ${all.length} 人，显示最近 ${top.length} 条）`];
      for (const p of top) {
        const name = p.nickname || p.user_id;
        const rel = p.relationship ? `[${p.relationship}]` : "";
        const imp = String(p.impression || "").slice(0, 50) || "暂无印象";
        lines.push(`· ${name}(${p.user_id})${rel}：${imp}`);
      }
      lines.push("💡 查看单人：/档案 <QQ号或昵称> ｜ 删除重学：/档案 删 <QQ号>");
      return lines.join("\n");
    }

    const qqMatch = raw.match(/^@?(\d{5,15})$/);
    let hits = [];
    if (qqMatch) {
      const exact = getUserProfile(qqMatch[1]);
      if (exact) hits = [exact];
    }
    if (hits.length === 0) {
      const kw = raw.replace(/^@/, "").toLowerCase();
      hits = all.filter((p) =>
        String(p.user_id || "").includes(kw)
        || String(p.nickname || "").toLowerCase().includes(kw)
        || String(p.relationship || "").toLowerCase().includes(kw)
        || String(p.impression || "").toLowerCase().includes(kw)
      ).slice(0, 8);
    }
    if (hits.length === 0) {
      return `未找到匹配「${raw}」的人物档案（发 /档案 列表 可看全部）。`;
    }
    const lines = [`📇 人物档案检索「${raw}」（命中 ${hits.length} 条）`];
    for (const p of hits) {
      const ago = p.updated_at ? `${formatDurationZh(Date.now() - p.updated_at)}前更新` : "";
      lines.push(`· ${p.nickname || p.user_id} (${p.user_id}) [${p.relationship || "未标注"}]${ago ? ` · ${ago}` : ""}`);
      lines.push(`  印象：${p.impression || "暂无"}`);
    }
    lines.push("💡 删除重学：/档案 删 <QQ号>");
    return lines.join("\n");
  }

  return {
    formatQuotaResetTime,
    formatCompactTokenCount,
    formatQuotaOutput,
    queryAcpUsageOnSession,
    queryQuotaSnapshot,
    formatDurationZh,
    readProcRssMb,
    readSystemMemorySummary,
    describeAcpClientHealth,
    readAgySummariesSnapshot,
    readRecentHepcatLogs,
    buildMonitorOverview,
    buildMonitorSessions,
    buildMonitorLogs,
    recoverAcpClients,
    formatClockHmZh,
    readSmallFile,
    probeWbProxyHealth,
    buildPhoneHealthReport,
    isPatternRunning,
    buildServicesStatusReport,
    restartAllowedService,
    formatProfileReport,
  };
}

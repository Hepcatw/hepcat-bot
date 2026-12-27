// Minecraft (mc-azalea-daemon) bridge integrated into Hepcat Bot gateway.
// Runs a dedicated `mc:main` conversation via `hepcat-mc` ACP agent so Minecraft gameplay
// shares the active persona and long-term memories without polluting QQ chat/work contexts.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AcpClient } from "../../../shared/acp-client.mjs";
import {
  isKnownModelFamily,
  isValidThinkingLevel,
  loadConfig,
  normalizeModelFamily,
  saveConfig,
} from "../../../shared/config.mjs";
import {
  deleteChatSession,
  getAppMeta,
  getChatSession,
  getUserProfile,
  isSelfMemoryCandidate,
  recordTokenUsage,
  searchMemoriesHybrid,
  setAppMeta,
  upsertChatSession,
} from "../../../shared/memory.mjs";
import { getPersona } from "../../../shared/personas.mjs";
import { getCatWorkspaceDir, syncCatWorkspace } from "../../../shared/workspace.mjs";

export const MC_CHAT_KEY = "mc:main";

const MC_DIR = process.env.HEPCAT_MC_DIR || "/root/mc-azalea-mcp";
const DAEMON_BIN = process.env.HEPCAT_MC_DAEMON_BIN || path.join(MC_DIR, "target", "release", "mc-azalea-daemon");
const MCP_BRIDGE_SCRIPT = process.env.HEPCAT_MC_MCP_SCRIPT || path.join(MC_DIR, "mcp-bridge.mjs");
const HTN_PLANNER_SCRIPT = path.join(MC_DIR, "htn-planner.mjs");
const CONFIG_FILE = process.env.MC_CONFIG_FILE || path.join(MC_DIR, "chat-config.json");
const GOAL_FILE = process.env.MC_GOAL_FILE || path.join(MC_DIR, "goal-state.json");
const DAEMON_LOG_PATH = process.env.HEPCAT_MC_LOG || "/root/logs/mc-bot.log";
const DAEMON_URL = (process.env.MC_DAEMON_URL || "http://127.0.0.1:25580").replace(/\/+$/, "");
const MC_HOST = process.env.MC_HOST || "127.0.0.1";
const MC_PORT = process.env.MC_PORT || "25565";
const MC_USERNAME = (process.env.MC_USERNAME || "Gemini").trim();
const MC_HTTP_BIND = process.env.MC_HTTP_BIND || "127.0.0.1:25580";
const GOAL_COOLDOWN_MS = 4500;
const ALERT_QQ_COOLDOWN_MS = 90_000;
const META_KEY = "mc_bridge_state";

function escapeRegExp(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeMcPublicText(text, extraServer = "") {
  let out = String(text ?? "");
  const targets = [
    `${MC_HOST}:${MC_PORT}`,
    MC_HOST,
    String(extraServer || "").trim(),
  ].filter((t) => t && t.length >= 4);
  for (const t of targets) {
    out = out.replace(new RegExp(escapeRegExp(t), "gi"), "[服务器]");
  }
  return out;
}

function cleanForMinecraftChat(text) {
  let s = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<(?:reply|sticker|react|draw|mem|affinity)[^>]*\/?>/gi, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return [];
  const chunks = [];
  const maxLen = 90;
  while (s.length > 0 && chunks.length < 3) {
    if (s.length <= maxLen) {
      chunks.push(s);
      break;
    }
    let cut = maxLen;
    for (const sep of ["。", "！", "？", "，", " ", ";", "；"]) {
      const idx = s.lastIndexOf(sep, maxLen);
      if (idx > 30) {
        cut = idx + 1;
        break;
      }
    }
    chunks.push(s.slice(0, cut).trim());
    s = s.slice(cut).trim();
  }
  return chunks.filter(Boolean);
}

function cleanForQQReply(text) {
  return String(text || "")
    .replace(/<(?:reply|sticker|react|draw|mem|affinity)[^>]*\/?>/gi, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function stripLeadingMemoryTs(text) {
  return String(text || "").replace(/^\[?\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]?\s*/, "").trim();
}

function truncateText(str, maxLen = 90) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function resolveModelInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.toLowerCase() === "off" || s.toLowerCase() === "none" || s.toLowerCase() === "auto" || s.toLowerCase() === "default") {
    return "";
  }
  const m = s.match(/^(.+?)-(low|med|medium|high|x-?high)$/i);
  if (m && isKnownModelFamily(m[1])) {
    const fam = normalizeModelFamily(m[1]);
    let lvl = m[2].toLowerCase();
    if (lvl === "med") lvl = "medium";
    if (lvl === "x-high") lvl = "xhigh";
    if (isValidThinkingLevel(lvl)) return `${fam}-${lvl}`;
  }
  if (isKnownModelFamily(s)) {
    return `${normalizeModelFamily(s)}-medium`;
  }
  return s;
}

export function createMcBridge(deps) {
  const {
    resolveAgyBinary,
    getSelfId = () => "",
    notifyOwnerQQ = async () => {},
    replyCommandOutput = async () => {},
    setOwnerPrivateMode = () => {},
    getOwnerPrivateMode = () => "chat",
    setTrackedChatContextTokens = () => {},
    log = () => {},
  } = deps;

  const mcLog = (...args) => log("[MC]", args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));

  let mcAcpClient = null;
  let htnMod = null;
  let htnLoaded = false;

  let mcCfg = {
    model: "gemini-helium-medium",
    tier2Model: "",
    effort: "medium",
    maxTurns: 24,
    mode: "all",
    owners: "Hepcat",
  };
  let bridgeState = {
    enabled: false,
    notifyOwner: true,
  };
  let goalState = {
    active: false,
    paused: false,
    goal: "",
    step: 0,
    maxSteps: 200,
    stage: "",
    lastNote: "",
  };

  let loopRunning = false;
  let loopStopFlag = false;
  let eventAbortCtrl = null;
  let schedulerTimer = null;
  let healthTimer = null;
  let lastSeq = 0;
  let lastGoalTickAt = 0;
  let lastDaemonRestartAt = 0;
  let daemonFailStreak = 0;
  let consecutiveFailures = 0;
  let lastDetKey = "";
  let sameDetCount = 0;
  let lastDetChatMsg = "";
  let busy = false;
  let activeRunStartedAt = 0;
  let activeRunSource = "";
  let activeAcpTurn = false;
  let activeTurnGen = 0;
  const pendingQueue = [];
  const recentAlerts = [];
  const lastAlertNotifyAt = new Map();
  const seenMemByConv = new Map(); // convId -> Set<memId>

  function loadBridgeState() {
    try {
      const raw = getAppMeta(META_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          bridgeState.enabled = Boolean(parsed.enabled);
          if (typeof parsed.notifyOwner === "boolean") {
            bridgeState.notifyOwner = parsed.notifyOwner;
          }
        }
      }
    } catch {}
  }

  function saveBridgeState() {
    try {
      setAppMeta(META_KEY, JSON.stringify(bridgeState));
    } catch {}
  }

  function loadMcConfig() {
    try {
      if (!fs.existsSync(CONFIG_FILE)) return;
      const j = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      if (j && typeof j === "object") {
        if (typeof j.model === "string" && j.model.trim()) mcCfg.model = j.model.trim();
        if (typeof j.tier2Model === "string") mcCfg.tier2Model = j.tier2Model.trim();
        if (typeof j.effort === "string" && j.effort.trim()) mcCfg.effort = j.effort.trim().toLowerCase();
        if (j.maxTurns !== undefined && !Number.isNaN(Number(j.maxTurns))) {
          mcCfg.maxTurns = Math.max(0, Math.min(500, Math.floor(Number(j.maxTurns))));
        }
        if (j.mode === "all" || j.mode === "mention") mcCfg.mode = j.mode;
        if (typeof j.owners === "string" && j.owners.trim()) mcCfg.owners = j.owners.trim();
      }
    } catch {}
  }

  function saveMcConfig() {
    try {
      fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(mcCfg, null, 2), "utf8");
    } catch {}
  }

  function loadGoal() {
    try {
      if (!fs.existsSync(GOAL_FILE)) return;
      const j = JSON.parse(fs.readFileSync(GOAL_FILE, "utf8"));
      if (j && typeof j.goal === "string") {
        goalState = {
          active: Boolean(j.active),
          paused: Boolean(j.paused),
          goal: j.goal,
          step: Number(j.step || 0),
          maxSteps: Number(j.maxSteps || 200),
          stage: String(j.stage || ""),
          lastNote: String(j.lastNote || ""),
        };
      }
    } catch {}
  }

  function saveGoal() {
    try {
      fs.mkdirSync(path.dirname(GOAL_FILE), { recursive: true });
      fs.writeFileSync(GOAL_FILE, JSON.stringify(goalState, null, 2), "utf8");
    } catch {}
  }

  async function ensureHtnLoaded() {
    if (htnLoaded) return htnMod;
    htnLoaded = true;
    try {
      if (fs.existsSync(HTN_PLANNER_SCRIPT)) {
        htnMod = await import(pathToFileURL(HTN_PLANNER_SCRIPT).href);
      }
    } catch (err) {
      mcLog(`htn-planner load skipped: ${err?.message || err}`);
      htnMod = null;
    }
    return htnMod;
  }

  function getOwnerList() {
    return String(mcCfg.owners || "Hepcat")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function getOwnerSet() {
    return new Set(getOwnerList().map((s) => s.toLowerCase()));
  }

  function getMcMcpServers() {
    if (!fs.existsSync(MCP_BRIDGE_SCRIPT)) return [];
    return [
      {
        name: "minecraft",
        command: process.execPath,
        args: [MCP_BRIDGE_SCRIPT],
        env: [{ name: "MC_DAEMON_URL", value: DAEMON_URL }],
      },
    ];
  }

  function getMcAcpClient() {
    if (!mcAcpClient) {
      mcAcpClient = new AcpClient({
        bin: resolveAgyBinary(),
        agent: "hepcat-mc",
        cwd: getCatWorkspaceDir(),
        addDirs: [],
        includeDefaultCustomizations: false,
        log: mcLog,
      });
    }
    return mcAcpClient;
  }

  function resolveEffectiveT1Model() {
    loadMcConfig();
    const botCfg = loadConfig();
    const override = String(botCfg?.chatModels?.[MC_CHAT_KEY] || "").trim();
    if (override) return override;
    return mcCfg.model || "gemini-helium-medium";
  }

  async function callDaemonTool(tool, args = {}, timeoutMs = 20000) {
    const r = await fetch(`${DAEMON_URL}/tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool, args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return await r.json();
  }

  async function cancelDaemonJob() {
    try {
      await fetch(`${DAEMON_URL}/job/cancel`, {
        method: "POST",
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
  }

  async function getHealthDetailed() {
    try {
      const r = await fetch(`${DAEMON_URL}/health`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) return { health: null, connRefused: false };
      return { health: await r.json(), connRefused: false };
    } catch (e) {
      const code = e?.cause?.code || e?.code || "";
      const msg = String(e?.message || "");
      const connRefused = code === "ECONNREFUSED" || msg.includes("ECONNREFUSED") || msg.includes("fetch failed");
      return { health: null, connRefused };
    }
  }

  async function getHealth() {
    const { health } = await getHealthDetailed();
    return health;
  }

  function killLegacyMcChatAgent() {
    return new Promise((resolve) => {
      try {
        const p = spawn("/bin/bash", ["-c", 'pkill -f "node /root/mc-azalea-mcp/mc-chat-agent.mjs" 2>/dev/null || true'], {
          stdio: "ignore",
        });
        p.on("close", () => resolve());
        p.on("error", () => resolve());
      } catch {
        resolve();
      }
    });
  }

  function killDaemonProcess() {
    return new Promise((resolve) => {
      try {
        const p = spawn("/bin/bash", ["-c", 'pkill -x mc-azalea-daemon 2>/dev/null || true'], {
          stdio: "ignore",
        });
        p.on("close", () => resolve());
        p.on("error", () => resolve());
      } catch {
        resolve();
      }
    });
  }

  function spawnDaemonProcess() {
    if (!fs.existsSync(DAEMON_BIN)) {
      throw new Error(`找不到 MC 守护程序：${DAEMON_BIN}`);
    }
    fs.mkdirSync(path.dirname(DAEMON_LOG_PATH), { recursive: true });
    const logFd = fs.openSync(DAEMON_LOG_PATH, "a");
    try {
      const child = spawn(DAEMON_BIN, [], {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          MC_HOST,
          MC_PORT,
          MC_USERNAME,
          MC_HTTP_BIND,
        },
      });
      child.unref();
      mcLog(`spawned mc-azalea-daemon (pid=${child.pid}, user=${MC_USERNAME}, server=${MC_HOST}:${MC_PORT})`);
      return child.pid;
    } finally {
      try { fs.closeSync(logFd); } catch {}
    }
  }

  function restartDaemonSelfHeal(reason) {
    if (!bridgeState.enabled) return false;
    const now = Date.now();
    if (now - lastDaemonRestartAt < 30_000) return false;
    lastDaemonRestartAt = now;
    mcLog(`self-heal: ${reason} -> restarting mc-azalea-daemon...`);
    killDaemonProcess()
      .then(() => new Promise((r) => setTimeout(r, 600)))
      .then(() => {
        if (!bridgeState.enabled) return;
        spawnDaemonProcess();
      })
      .catch((e) => mcLog("self-heal error:", e?.message || e));
    return true;
  }

  async function sendMcChat(text) {
    const lines = cleanForMinecraftChat(sanitizeMcPublicText(text));
    for (const line of lines) {
      try {
        await callDaemonTool("mc_chat", { message: line }, 5000);
        mcLog("-> MC:", line);
        if (lines.length > 1) await new Promise((r) => setTimeout(r, 320));
      } catch (e) {
        mcLog("sendMcChat error:", e?.message || e);
      }
    }
  }

  async function maybeNotifyOwnerQQ(kind, message) {
    if (!bridgeState.notifyOwner) return;
    const now = Date.now();
    const prev = lastAlertNotifyAt.get(kind) || 0;
    if (kind !== "goal_done" && kind !== "goal_help" && now - prev < ALERT_QQ_COOLDOWN_MS) return;
    lastAlertNotifyAt.set(kind, now);
    try {
      await notifyOwnerQQ(`[MC] ${sanitizeMcPublicText(message)}`);
    } catch (e) {
      mcLog("notifyOwnerQQ failed:", e?.message || e);
    }
  }

  function resetMcSessionState() {
    const old = getChatSession(MC_CHAT_KEY);
    if (old?.conversationId) {
      seenMemByConv.delete(old.conversationId);
      try { mcAcpClient?.closeSession?.(old.conversationId); } catch {}
    }
    deleteChatSession(MC_CHAT_KEY);
    consecutiveFailures = 0;
  }

  async function ensureMcAcpSession(targetModel) {
    const botCfg = loadConfig();
    const persona = getPersona(botCfg.activePersona || "default");
    try { syncCatWorkspace(persona); } catch {}
    const personaStamp = `${persona?.id || "default"}@${persona?.updatedAt || 0}`;

    loadMcConfig();
    const existing = getChatSession(MC_CHAT_KEY);
    const shouldRotateTurns = existing && mcCfg.maxTurns > 0 && Number(existing.turnCount || 0) >= mcCfg.maxTurns;
    const personaChanged = existing && existing.personaId && existing.personaId !== personaStamp;
    if (shouldRotateTurns || personaChanged) {
      mcLog(`rotating MC session (turns=${existing.turnCount}/${mcCfg.maxTurns}, personaChanged=${Boolean(personaChanged)})`);
      resetMcSessionState();
    }

    const acp = getMcAcpClient();
    const mcpServers = getMcMcpServers();
    const current = getChatSession(MC_CHAT_KEY);
    if (current?.conversationId) {
      try {
        await acp.loadSession({
          sessionId: current.conversationId,
          cwd: getCatWorkspaceDir(),
          mcpServers,
          model: targetModel,
        });
        return { sessionId: current.conversationId, personaStamp, turnCount: Number(current.turnCount || 0) };
      } catch (e) {
        mcLog("ACP loadSession failed, creating fresh MC session:", e?.message || e);
        resetMcSessionState();
      }
    }
    const sid = await acp.createSession({
      cwd: getCatWorkspaceDir(),
      mcpServers,
      model: targetModel,
    });
    upsertChatSession(MC_CHAT_KEY, sid, personaStamp, 0);
    return { sessionId: sid, personaStamp, turnCount: 0 };
  }

  async function buildSharedOwnerMemoryBlock(queryText, convId) {
    try {
      const botCfg = loadConfig();
      const ownerQQ = String(botCfg.ownerQQ || "").trim();
      if (!ownerQQ) return "";
      const lines = [];
      const seenSet = seenMemByConv.get(convId) || new Set();
      if (!seenMemByConv.has(convId)) seenMemByConv.set(convId, seenSet);

      if (seenSet.size === 0) {
        const prof = getUserProfile(ownerQQ);
        if (prof) {
          const parts = [prof.nickname || "老大", prof.relationship, prof.wikiCard || prof.impression].filter(Boolean);
          if (parts.length > 0) {
            lines.push(`[PROFILES] 老大(${ownerQQ}): ${truncateText(parts.join("；"), 100)}`);
          }
        }
      }

      const rawMems = await searchMemoriesHybrid({
        query: String(queryText || "老大 Minecraft 习惯 偏好").slice(0, 160),
        allowedScopes: ["global", `private:${ownerQQ}`, `user:${ownerQQ}`],
        limit: 10,
        strictMatch: seenSet.size > 0,
        excludeDiary: true,
        includeAssoc: false,
        logRecall: false,
        whereKey: MC_CHAT_KEY,
        touch: false,
      });

      const fresh = [];
      for (const m of rawMems || []) {
        if (!m || seenSet.has(m.id)) continue;
        if (isSelfMemoryCandidate(m, { selfId: getSelfId(), cfg: botCfg })) continue;
        fresh.push(m);
        if (fresh.length >= 4) break;
      }
      if (fresh.length > 0) {
        for (const m of fresh) seenSet.add(m.id);
        const compact = fresh
          .map((m) => `${m.subject ? `${m.subject}:` : ""}${truncateText(stripLeadingMemoryTs(m.content), 88)}`)
          .join(" | ");
        lines.push(`[MEMORIES] ${compact}`);
      }
      return lines.length > 0 ? `${lines.join("\n")}\n` : "";
    } catch {
      return "";
    }
  }

  async function buildCompactContext(senderName) {
    try {
      const [obsRes, memRes] = await Promise.all([
        callDaemonTool("mc_observe", { owner: senderName || getOwnerList()[0] || "Hepcat", map_radius: 5 }, 8000),
        callDaemonTool("mc_memory", { action: "get" }, 4000),
      ]);
      const obs = obsRes?.data;
      const mem = memRes?.data;
      if (!obs) return "";
      const mapStr = Array.isArray(obs.ascii_map) ? obs.ascii_map.join("\n") : "";
      const invPairs = Object.entries(obs.inventory || {}).map(([k, v]) => `${k}:${v}`).join(", ");
      const wps = Object.entries(mem?.waypoints || {}).map(([k, v]) => `${k}(${v.x},${v.y},${v.z})`).join(", ");
      const lastDeath = Array.isArray(mem?.deaths) && mem.deaths.length ? mem.deaths[mem.deaths.length - 1] : null;
      const deathStr = lastDeath ? `上次死亡:(${lastDeath.x},${lastDeath.y},${lastDeath.z} ${lastDeath.reason})` : "";
      const zoneStr = (mem?.protected_zones || []).map((z) => z.name).join(",");
      const taskStr = obs.active_task
        ? `当前常驻职业:${obs.active_task.mode}(${obs.active_task.note || "运行中"}, 统计:${JSON.stringify(obs.active_task.stats || {})})\n`
        : "";
      return (
        `[战术现场]\n` +
        taskStr +
        `位置:${JSON.stringify(obs.pos)} 维度:${obs.world} 血:${obs.hp}/20 饿:${obs.food}/20 氧:${obs.air} 着火:${obs.on_fire} 手持:${obs.held || "空"} 装备:[${(obs.armor_offhand || []).join(",")}]\n` +
        `主人:${JSON.stringify(obs.owner)} | 主人视线所指:${JSON.stringify(obs.owner_looking_at)}\n` +
        `自身视线:${JSON.stringify(obs.bot_looking_at)} | 前方凹坑:${JSON.stringify(obs.hole_in_front)} | 脚顶列:${JSON.stringify(obs.vertical_column)}\n` +
        `背包:{${invPairs || "空"}}\n` +
        `附近怪物:${JSON.stringify(obs.hostiles)} | 附近掉落物:${obs.nearby_drops} | 最近POI:${JSON.stringify(obs.nearest_pois)}\n` +
        `局部地形(北上西左 @我 P主 #墙 .平 v坑 ~水 L岩浆 T树 O矿 C台):\n${mapStr}\n` +
        `持久记忆: 路标=[${wps || "无"}] 保护区=[${zoneStr || "无"}] ${deathStr}\n`
      );
    } catch {
      return "";
    }
  }

  function shouldEscalateToTier2(text, extraForce = false) {
    if (!mcCfg.tier2Model) return false;
    if (extraForce || consecutiveFailures >= 2) return true;
    const joined = String(text || "");
    if (joined.length >= 26) return true;
    return /(红石|中继器|比较器|活塞|漏斗|自动|农场|烤肉机|熔炉组|刷怪|电路|蓝图|通关|地狱|下界|末地|末影龙|要塞|黑曜石|浇铸|先.*再.*|并且|然后.*再|不要.*去.*|填满|平整|建筑|建个|盖个|房子)/.test(joined);
  }

  async function runCognitiveTurn(promptBuilder, { useTier2 = false, source = "mc-game" } = {}) {
    loadMcConfig();
    const t1Model = resolveEffectiveT1Model();
    const targetModel = (useTier2 && mcCfg.tier2Model) ? mcCfg.tier2Model : t1Model;
    const tierLabel = (useTier2 && mcCfg.tier2Model) ? "T2" : "T1";
    mcLog(`running ${tierLabel} ACP turn (source=${source}, model=${targetModel})`);

    activeAcpTurn = true;
    const myGen = activeTurnGen;
    const isTurnAborted = () => myGen !== activeTurnGen;
    try {
      const { sessionId, personaStamp, turnCount } = await ensureMcAcpSession(targetModel);
      if (isTurnAborted()) {
        return { ok: false, aborted: true, timedOut: false, text: "", toolCallCount: 0 };
      }
      const promptText = await promptBuilder(sessionId);
      if (isTurnAborted()) {
        return { ok: false, aborted: true, timedOut: false, text: "", toolCallCount: 0 };
      }
      const acp = getMcAcpClient();

      const execute = async (sid) => {
        const res = await acp.prompt(sid, promptText, {
          timeoutMs: 120_000,
          model: targetModel,
          isAborted: isTurnAborted,
        });
        return res;
      };

      let res;
      let usedSid = sessionId;
      let usedTurnCount = turnCount;
      try {
        res = await execute(sessionId);
      } catch (err) {
        if (isTurnAborted()) {
          return { ok: false, aborted: true, timedOut: false, text: "", toolCallCount: 0 };
        }
        mcLog(`ACP ${tierLabel} failed (${err?.message || err}), retrying fresh session`);
        resetMcSessionState();
        const fresh = await ensureMcAcpSession(targetModel);
        usedSid = fresh.sessionId;
        usedTurnCount = fresh.turnCount;
        res = await execute(usedSid);
      }

      if (res?.aborted || isTurnAborted()) {
        mcLog(`ACP ${tierLabel} cancelled/aborted in ${((res?.durationMs || 0) / 1000).toFixed(1)}s`);
        return {
          ok: false,
          aborted: true,
          timedOut: false,
          text: "",
          toolCallCount: Number(res?.toolCallCount || 0),
        };
      }

      if (res && !res.timedOut) {
        upsertChatSession(MC_CHAT_KEY, usedSid, personaStamp, usedTurnCount + 1);
        consecutiveFailures = 0;
        if (res.usage) {
          recordTokenUsage({
            chatKey: MC_CHAT_KEY,
            model: res.effectiveModel || targetModel,
            backend: "acp",
            source,
            isSilent: !res.text,
            inputTokens: res.usage.inputTokens,
            cachedReadTokens: res.usage.cachedReadTokens,
            cachedWriteTokens: res.usage.cachedWriteTokens,
            outputTokens: res.usage.outputTokens,
            thoughtTokens: res.usage.thoughtTokens,
            totalTokens: res.usage.totalTokens,
            durationMs: res.durationMs || 0,
          });
          const ctxTok = (res.usage.inputTokens || 0) + (res.usage.cachedReadTokens || 0);
          if (ctxTok > 0) setTrackedChatContextTokens(MC_CHAT_KEY, ctxTok);
        }
        mcLog(`ACP ${tierLabel} ok in ${((res.durationMs || 0) / 1000).toFixed(1)}s (tools=${res.toolCallCount || 0}, turns=${usedTurnCount + 1})`);
        return {
          ok: true,
          aborted: false,
          timedOut: false,
          text: String(res.text || "").trim(),
          toolCallCount: Number(res.toolCallCount || 0),
        };
      }

      consecutiveFailures += 1;
      return {
        ok: false,
        aborted: false,
        timedOut: Boolean(res?.timedOut),
        text: String(res?.text || "").trim(),
        toolCallCount: Number(res?.toolCallCount || 0),
      };
    } catch (err) {
      if (isTurnAborted()) {
        return { ok: false, aborted: true, timedOut: false, text: "", toolCallCount: 0 };
      }
      consecutiveFailures += 1;
      mcLog("runCognitiveTurn error:", err?.message || err);
      return { ok: false, aborted: false, timedOut: false, text: "", toolCallCount: 0, error: err?.message || String(err) };
    } finally {
      activeAcpTurn = false;
    }
  }

  function shouldRespondInGame(text) {
    if (text.startsWith("#") || text.startsWith(".")) return false;
    if (mcCfg.mode === "all") return true;
    const lower = text.toLowerCase();
    return (
      lower.includes(MC_USERNAME.toLowerCase()) ||
      lower.includes("@") ||
      lower.includes("小基") ||
      lower.includes("绯铃") ||
      lower.includes("机器人") ||
      lower.includes("bot")
    );
  }

  function cancelActiveAcpTurn() {
    activeTurnGen += 1;
    const sess = getChatSession(MC_CHAT_KEY);
    if (sess?.conversationId && activeAcpTurn) {
      try { mcAcpClient?.cancelTurn?.(sess.conversationId); } catch {}
    }
  }

  async function abortActiveMcTurn(reason = "") {
    pendingQueue.length = 0;
    cancelActiveAcpTurn();
    await cancelDaemonJob();
    if (reason) mcLog(`aborted active MC work: ${reason}`);
  }

  // ==================== TIER-0 DETERMINISTIC FAST PATH (<300ms, 0 TOKENS) ====================
  async function handleTier0Command(sender, text, { replyFn }) {
    const t = String(text || "").trim();
    const tl = t.toLowerCase();

    if (tl === "!stop" || /^(停|停下|别动|住手|取消|停止)$/.test(t)) {
      if (goalState.active && !goalState.paused) {
        goalState.paused = true;
        saveGoal();
      }
      await abortActiveMcTurn("tier0 stop");
      await replyFn("收到老大，立刻急停不动啦！");
      return true;
    }

    if (/^(跟我走|跟着我|跟上|跟我来|follow)$/i.test(t)) {
      await abortActiveMcTurn("tier0 follow");
      const r = await callDaemonTool("mc_move", { action: "follow", player: sender, distance: 3 });
      await replyFn(r?.ok ? `好咧，贴着 ${sender} 走啦喵~` : `跟随失败：${r?.error || "未知原因"}`);
      return true;
    }

    if (/^(过来|来我这|到我这|来我这里|过来一下)$/.test(t)) {
      if (activeAcpTurn) cancelActiveAcpTurn();
      const obs = await callDaemonTool("mc_observe", { owner: sender, map_radius: 2 });
      const opos = obs?.data?.owner?.pos;
      if (Array.isArray(opos) && opos.length === 3) {
        await replyFn(`这就跑过去找你 (${opos[0]}, ${opos[1]}, ${opos[2]}) 喵！`);
        callDaemonTool("mc_move", { action: "goto", x: opos[0], y: opos[1], z: opos[2], radius: 2, wait_sec: 12 }).catch(() => {});
        return true;
      }
      return false;
    }

    if (/^(穿装备|穿甲|穿护甲|换装备)$/.test(t)) {
      const r = await callDaemonTool("mc_craft", { action: "equip_armor" });
      const list = r?.data?.equipped || [];
      await replyFn(list.length ? `穿好装备啦：${list.join(", ")}` : "身上已经是当前最强装备啦喵~");
      return true;
    }

    if (/^(插火把|放火把|插根火把)$/.test(t)) {
      const r = await callDaemonTool("mc_build", { action: "place_torch" });
      await replyFn(r?.ok ? "已在脚下插好火把啦！" : (r?.error || "背包里没找到火把喵"));
      return true;
    }

    if (/^(睡觉|去睡觉|找床睡觉)$/.test(t)) {
      const r = await callDaemonTool("mc_world", { action: "sleep" });
      await replyFn(r?.ok ? "已点附近的床设重生点/睡觉啦！" : (r?.error || "附近没找到床喵"));
      return true;
    }

    if (/^(捡东西|捡掉落物|打扫战场)$/.test(t)) {
      const r = await callDaemonTool("mc_gather", { action: "collect_items", radius: 18 });
      await replyFn(`已搜捡周围 ${r?.data?.collected_spots ?? 0} 处掉落物！`);
      return true;
    }

    if (/^(接受.*tpa|同意.*tpa|接受传送|同意传送|\/?tpaccept|\/?tpyes)/i.test(t)) {
      await callDaemonTool("mc_chat", { message: "/tpaccept" }, 5000);
      await replyFn("已接受传送请求！");
      return true;
    }

    if (tl === "!pause" || t === "暂停目标") {
      if (goalState.active) {
        goalState.paused = true;
        saveGoal();
        await replyFn(`已暂停长期目标「${goalState.goal}」，发 !resume 可继续`);
      } else {
        await replyFn("当前没有运行中的长期目标喵");
      }
      return true;
    }

    if (tl === "!resume" || /^(继续目标|继续通关|恢复目标)$/.test(t)) {
      if (goalState.active && goalState.goal) {
        goalState.paused = false;
        saveGoal();
        lastGoalTickAt = 0;
        await replyFn(`已恢复推进「${goalState.goal}」（${goalState.stage || "继续"}）！`);
      } else {
        await replyFn("没有可恢复的长期目标，发 !goal 通关MC 新建吧");
      }
      return true;
    }

    if (tl === "!goal" || tl === "!goals") {
      if (goalState.active && goalState.goal) {
        const st = goalState.paused ? "已暂停" : "推进中";
        await replyFn(`目标(${st} ${goalState.stage || `#${goalState.step}`}): ${goalState.goal}`);
      } else {
        await replyFn("无长期目标。发「!goal 通关MC」就能开启自主生存引擎喵！");
      }
      return true;
    }

    if (tl.startsWith("!goal ")) {
      const body = t.slice(6).trim();
      if (body.toLowerCase() === "clear" || body === "取消" || body === "清除") {
        goalState = { active: false, paused: false, goal: "", step: 0, maxSteps: 200, stage: "", lastNote: "" };
        saveGoal();
        await cancelDaemonJob();
        await replyFn("已清除长期目标啦。");
        return true;
      }
      const htn = await ensureHtnLoaded();
      const endgame = Boolean(htn?.isEndgameGoal?.(body));
      goalState = {
        active: true,
        paused: false,
        goal: body,
        step: 0,
        maxSteps: endgame ? 200 : 60,
        stage: endgame ? "S0_WOOD_STONE" : "",
        lastNote: "",
      };
      saveGoal();
      lastGoalTickAt = 0;
      await replyFn(`收到长期目标「${body}」，启动自主推进引擎！发 停下 或 !pause 随时暂停。`);
      return true;
    }

    if (tl === "!reset" || t === "重置记忆") {
      await abortActiveMcTurn("tier0 reset");
      resetMcSessionState();
      await replyFn("已重置 MC 对话会话（世界路标和你的长期记忆都保留着）喵~");
      return true;
    }

    if (tl === "!quiet" || tl === "!mute" || t === "安静模式" || t === "闭嘴") {
      mcCfg.mode = "mention";
      saveMcConfig();
      await replyFn(`切到点名模式啦，叫 ${MC_USERNAME}、小基米 或 @我 才会搭理你`);
      return true;
    }

    if (tl === "!all" || tl === "!unmute" || t === "全聊模式" || t === "回来聊天") {
      mcCfg.mode = "all";
      saveMcConfig();
      await replyFn("已切回全聊模式喵！");
      return true;
    }

    if (tl === "!cfg" || tl === "!config" || tl === "!配置") {
      loadMcConfig();
      const sess = getChatSession(MC_CHAT_KEY);
      const turns = sess?.turnCount || 0;
      const mt = mcCfg.maxTurns > 0 ? `${turns}/${mcCfg.maxTurns}轮` : `${turns}轮`;
      await replyFn(`T1:${resolveEffectiveT1Model()} | T2:${mcCfg.tier2Model || "off"} | 会话:${mt} | 模式:${mcCfg.mode}`);
      return true;
    }

    if (tl === "!model" || tl.startsWith("!model ")) {
      const val = t.slice(6).trim();
      if (!val) {
        await replyFn(`当前 T1 模型: ${resolveEffectiveT1Model()}，T2 升级模型: ${mcCfg.tier2Model || "关闭"}`);
        return true;
      }
      const resolved = resolveModelInput(val);
      mcCfg.model = resolved || "gemini-helium-medium";
      saveMcConfig();
      const botCfg = loadConfig();
      if (botCfg?.chatModels?.[MC_CHAT_KEY]) {
        const nextModels = { ...botCfg.chatModels };
        delete nextModels[MC_CHAT_KEY];
        saveConfig({ ...botCfg, chatModels: nextModels });
      }
      await replyFn(`已切 MC T1 模型为: ${mcCfg.model}（热生效）`);
      return true;
    }

    if (tl === "!tier2" || tl.startsWith("!tier2 ")) {
      const val = t.slice(6).trim();
      if (!val) {
        await replyFn(`当前 T2 模型: ${mcCfg.tier2Model || "关闭"}`);
        return true;
      }
      mcCfg.tier2Model = resolveModelInput(val);
      saveMcConfig();
      await replyFn(`已切 MC T2 模型为: ${mcCfg.tier2Model || "关闭"}`);
      return true;
    }

    if (tl === "!status" || t === "!状态" || t === "状态") {
      const r = await callDaemonTool("mc_observe", { owner: sender, map_radius: 2 });
      const d = r?.data;
      if (d?.pos) {
        const job = d.active_job?.status === "running" ? ` | 任务:${d.active_job.name}` : "";
        await replyFn(`坐标(${d.pos.join(",")}) 血${d.hp}/20 饿${d.food}/20 手持:${d.held || "空"}${job}`);
      } else {
        await replyFn("状态获取中…");
      }
      return true;
    }

    if (tl === "!world" || t === "!记忆") {
      const r = await callDaemonTool("mc_memory", { action: "get" });
      const m = r?.data || {};
      const wps = Object.keys(m.waypoints || {});
      const chests = Object.keys(m.chests || {}).length;
      const zones = (m.protected_zones || []).length;
      await replyFn(`世界记忆: 路标[${wps.join(",") || "无"}] | 箱子:${chests} | 保护区:${zones} | 死亡:${(m.deaths || []).length}`);
      return true;
    }

    return false;
  }

  async function processQueue() {
    if (busy || pendingQueue.length === 0) return;
    busy = true;
    activeRunStartedAt = Date.now();
    try {
      while (pendingQueue.length > 0) {
        const first = pendingQueue.shift();
        const batch = [first];
        // Coalesce consecutive items from the same source
        while (pendingQueue.length > 0 && pendingQueue[0].source === first.source) {
          batch.push(pendingQueue.shift());
        }
        activeRunSource = first.source;
        const ownerName = first.sender || getOwnerList()[0] || "Hepcat";
        const joinedText = batch.map((m) => m.text).join("\n");
        const isFromQQ = first.source === "qq";

        mcLog(`processing ${first.source} batch: ${batch.map((m) => `<${m.sender}> ${m.text}`).join(" | ")}`);
        loadMcConfig();

        const ctx = await buildCompactContext(ownerName);
        const alertNote = recentAlerts.length
          ? `[近期紧急事件]\n${recentAlerts.splice(0, recentAlerts.length).join("\n")}\n`
          : "";
        const useTier2 = shouldEscalateToTier2(joinedText, false);

        const res = await runCognitiveTurn(
          async (convId) => {
            const memBlock = await buildSharedOwnerMemoryBlock(joinedText, convId);
            if (isFromQQ) {
              return (
                `${memBlock}${ctx}${alertNote}` +
                `[QQ_MC 来自老大 QQ 的远程指令]\n${joinedText}\n` +
                `（持续干活一律用 mc_task 启动常驻职业立即返回；单次合成用 mc_craft ensure_item；最后用小基米口吻简短自然地向老大汇报结果，纯文本禁代码块。）`
              );
            }
            const lines = batch.map((m) => `<${m.sender}> ${m.text}`).join("\n");
            return (
              `${memBlock}${ctx}${alertNote}` +
              `[MC_GAME 游戏内主人指令(${getOwnerList().join("/")})]\n${lines}\n` +
              `（持续干活一律用 mc_task 启动常驻职业立即返回，严禁微操；最后用小基米口吻 1~2 句纯中文回复≤85字，禁 Markdown/标签。）`
            );
          },
          { useTier2, source: isFromQQ ? "mc-qq" : "mc-game" },
        );

        const replyText = res.text || "";
        if (res.aborted) {
          mcLog(`dropped aborted ${first.source} turn`);
        } else if (isFromQQ) {
          const clean = sanitizeMcPublicText(cleanForQQReply(replyText));
          const out = clean || (res.ok && res.toolCallCount > 0
            ? "搞定啦，已在游戏里执行完毕喵~"
            : "刚才在游戏里卡壳/超时了一下，再喊我一声或发 /mc reset 就好喵~");
          const responder = first.replyQQ || ((msg) => notifyOwnerQQ(msg));
          await responder(`[MC] ${out}`).catch(() => {});
        } else {
          if (replyText) {
            await sendMcChat(replyText);
          } else if (res.timedOut || !res.ok) {
            await sendMcChat("刚才走神超时了一下，再喊我一遍或发 !reset 喵~");
          } else {
            mcLog(`game turn completed silently (tools=${res.toolCallCount || 0})`);
          }
        }
      }
    } catch (err) {
      mcLog("processQueue error:", err?.message || err);
    } finally {
      busy = false;
      activeRunStartedAt = 0;
      activeRunSource = "";
    }
  }

  // ==================== HTN AUTONOMOUS GOAL STEP ====================
  async function runAutonomousGoalStep() {
    if (!bridgeState.enabled || busy || !goalState.active || goalState.paused || pendingQueue.length > 0) return;
    if (goalState.step >= goalState.maxSteps) {
      goalState.paused = true;
      saveGoal();
      await sendMcChat(`长期目标已推进 ${goalState.maxSteps} 阶段自动暂停，发 !resume 可继续喵。`);
      return;
    }

    busy = true;
    activeRunStartedAt = Date.now();
    activeRunSource = "goal";
    try {
      goalState.step += 1;
      saveGoal();

      const owner = getOwnerList()[0] || "Hepcat";
      const [obsRes, memRes] = await Promise.all([
        callDaemonTool("mc_observe", { owner, map_radius: 5 }, 8000),
        callDaemonTool("mc_memory", { action: "get" }, 4000),
      ]);
      const obs = obsRes?.data;
      const mem = memRes?.data;

      if (obs?.active_job?.status === "running") {
        mcLog(`goal step ${goalState.step}: waiting on active job ${obs.active_job.name}`);
        await callDaemonTool("mc_job", { action: "wait", job_id: obs.active_job.job_id, wait_sec: 15 }, 20000);
        return;
      }

      const htn = await ensureHtnLoaded();
      let stagePlan = null;
      let detFailReason = "";
      if (htn?.isEndgameGoal?.(goalState.goal) && obs) {
        stagePlan = htn.evaluateEndgameStage(obs, mem, goalState.step);
        goalState.stage = stagePlan.stage;
        saveGoal();
        if (stagePlan.deterministicAction) {
          const detKey = `${stagePlan.stage}:${stagePlan.deterministicAction.tool}:${stagePlan.deterministicAction.args?.action || ""}:${stagePlan.progress}`;
          if (detKey === lastDetKey) sameDetCount += 1;
          else {
            lastDetKey = detKey;
            sameDetCount = 1;
          }

          if (sameDetCount <= 2) {
            mcLog(`HTN deterministic [${stagePlan.stage}] (#${sameDetCount}): ${stagePlan.progress}`);
            const actRes = await callDaemonTool(
              stagePlan.deterministicAction.tool,
              stagePlan.deterministicAction.args,
              25000,
            );
            const d = actRes?.data || {};
            const zeroProgress =
              !actRes?.ok ||
              d.blocked === true ||
              d.satisfied === false ||
              (d.completed_steps === 0 && d.mined_blocks === 0) ||
              d.chopped_logs === 0;

            if (!zeroProgress) {
              goalState.lastNote = `[${stagePlan.stage}] ${stagePlan.progress}`;
              saveGoal();
              const chatMsg = `[${stagePlan.stage}] ${stagePlan.progress}`;
              if (chatMsg !== lastDetChatMsg) {
                lastDetChatMsg = chatMsg;
                await sendMcChat(chatMsg);
              }
              consecutiveFailures = 0;
              return;
            }
            detFailReason = actRes?.error || d.stop_reason || d.note || "零进展（前方受阻或无目标）";
            mcLog(`HTN deterministic zero progress (${detFailReason}), escalating to LLM`);
            consecutiveFailures += 1;
          } else {
            detFailReason = `连续 ${sameDetCount} 次重复相同动作未推进，需改换策略/方向`;
            sameDetCount = 0;
            consecutiveFailures += 1;
          }
        } else {
          lastDetKey = "";
          sameDetCount = 0;
        }
      }

      const ctx = await buildCompactContext(owner);
      const alertNote = recentAlerts.length
        ? `[近期紧急事件]\n${recentAlerts.splice(0, recentAlerts.length).join("\n")}\n`
        : "";
      const stageLine = stagePlan ? `当前 HTN 阶段：${stagePlan.stage} — ${stagePlan.progress}\n` : "";
      const failLine = detFailReason ? `[上次自动动作受阻] ${detFailReason}（请换方向/地点/工具，勿重复！）\n` : "";

      const useTier2 = Boolean(stagePlan?.useTier2 || consecutiveFailures >= 2);
      const res = await runCognitiveTurn(
        async (convId) => {
          const memBlock = await buildSharedOwnerMemoryBlock(goalState.goal, convId);
          return (
            `${memBlock}${ctx}${alertNote}${failLine}` +
            `[MC_GAME 自主长期目标 第 ${goalState.step}/${goalState.maxSteps} 阶段]\n` +
            `总目标：${goalState.goal}\n` +
            stageLine +
            (goalState.lastNote ? `上阶段进展：${goalState.lastNote}\n` : "") +
            `请自主完成本阶段 1 个扎实具体的里程碑动作。\n` +
            `总目标彻底完成开头写 [DONE]；缺无法自行解决的条件写 [NEED_HELP]；否则用小基米口吻 1 句简短纯中文汇报结果（禁 Markdown）。`
          );
        },
        { useTier2, source: "mc-goal" },
      );

      if (res.ok && res.text) {
        goalState.lastNote = res.text.slice(0, 180);
        const isTransientErr = /(无法连接到\s*MC\s*守护进程|ECONNREFUSED|ECONNRESET|25580)/.test(res.text);
        if (res.text.includes("[DONE]")) {
          const doneMsg = res.text.replace(/\[DONE\]/g, "").trim();
          goalState.active = false;
          goalState.paused = false;
          goalState.stage = "DONE";
          saveGoal();
          await sendMcChat(`目标完成！${doneMsg}`);
          await maybeNotifyOwnerQQ("goal_done", `长期目标「${goalState.goal}」完成啦！${doneMsg}`);
        } else if (res.text.includes("[NEED_HELP]") && !isTransientErr) {
          const helpMsg = res.text.replace(/\[NEED_HELP\]/g, "").trim();
          goalState.paused = true;
          saveGoal();
          await sendMcChat(`老大帮个忙（已暂停）：${helpMsg}`);
          await maybeNotifyOwnerQQ("goal_help", `长期目标「${goalState.goal}」需要帮忙（已暂停）：${helpMsg}`);
        } else if (!isTransientErr) {
          saveGoal();
          await sendMcChat(`[${goalState.stage || `进度${goalState.step}`}] ${res.text}`);
        } else {
          saveGoal();
        }
      }
    } catch (err) {
      mcLog("runAutonomousGoalStep error:", err?.message || err);
    } finally {
      lastGoalTickAt = Date.now();
      busy = false;
      activeRunStartedAt = 0;
      activeRunSource = "";
    }
  }

  function handleIncomingEvent(ev) {
    if (!ev || !ev.kind) return;
    const p = ev.payload || {};
    if (ev.kind === "death" || ev.kind === "drowning" || ev.kind === "low_hp" || ev.kind === "job_stuck") {
      const desc = `${ev.kind}: ${JSON.stringify(p).slice(0, 140)}`;
      recentAlerts.push(desc);
      if (recentAlerts.length > 6) recentAlerts.shift();
      if (ev.kind === "death" || ev.kind === "job_stuck") consecutiveFailures += 1;
      mcLog("event alert:", desc);
      if (ev.kind === "death") {
        const posStr = Array.isArray(p.pos) ? `(${p.pos.join(",")})` : "";
        maybeNotifyOwnerQQ("death", `呜哇我在 MC 里挂掉了${posStr}！${p.reason || ""}`.trim()).catch(() => {});
      } else if (ev.kind === "low_hp" && Number(p.hp ?? 20) <= 6) {
        maybeNotifyOwnerQQ("low_hp", `救命！我在 MC 里残血啦（HP=${p.hp}/20）！`).catch(() => {});
      } else if (ev.kind === "drowning") {
        maybeNotifyOwnerQQ("drowning", "咕噜噜我在 MC 里快溺水啦！").catch(() => {});
      }
      return;
    }
    if (ev.kind !== "chat") return;

    let sender = p.sender ? String(p.sender).trim() : "";
    let text = String(p.text || "").trim();
    if (!sender) {
      const m = text.match(/^<([^>]+)>\s*(.+)$/);
      if (m) {
        sender = m[1].trim();
        text = m[2].trim();
      }
    }

    // Auto-accept server TPA / TPAHere prompts from trusted owners (0 tokens)
    if (!sender && text) {
      loadMcConfig();
      const owners = getOwnerList();
      const lowerText = text.toLowerCase();
      const isTpaPrompt = /(传送请求|请求传送|teleport.*to|has requested to teleport|输入\s*\/tpaccept|\/tpyes)/i.test(text);
      const fromOwner = owners.some((o) => o && lowerText.includes(o.toLowerCase()));
      if (isTpaPrompt && fromOwner && !/已接受|accepted|没有待处理/.test(text)) {
        mcLog(`auto-accepting owner TPA prompt: ${text}`);
        callDaemonTool("mc_chat", { message: "/tpaccept" }, 5000).catch(() => {});
        return;
      }
    }

    if (!sender || !text || sender.toLowerCase() === MC_USERNAME.toLowerCase()) return;

    loadMcConfig();
    const ownerSet = getOwnerSet();
    if (ownerSet.size > 0 && !ownerSet.has(sender.toLowerCase())) {
      mcLog(`<- MC [ignored non-owner] <${sender}> ${text}`);
      return;
    }
    mcLog(`<- MC <${sender}> ${text}`);

    handleTier0Command(sender, text, { replyFn: sendMcChat })
      .then((handled) => {
        if (handled) return;
        if (!shouldRespondInGame(text)) return;
        if (busy && activeAcpTurn) {
          mcLog("owner steering mid-turn; cancelling stale ACP turn + job");
          cancelActiveAcpTurn();
          cancelDaemonJob();
        }
        pendingQueue.push({ source: "game", sender, text });
        if (!busy) processQueue();
      })
      .catch((e) => mcLog("tier0 err:", e?.message || e));
  }

  async function runEventLoop() {
    if (loopRunning) return;
    loopRunning = true;
    loopStopFlag = false;
    mcLog("event loop started");

    try {
      while (!loopStopFlag && bridgeState.enabled) {
        const h = await getHealth();
        if (h && h.spawned) {
          lastSeq = Number(h.event_seq || 0);
          mcLog(`attached to daemon: ${h.username} @ ${h.server} (${h.version}), seq=${lastSeq}`);
          break;
        }
        await new Promise((r) => setTimeout(r, 1200));
      }

      if (!loopStopFlag && bridgeState.enabled) {
        getMcAcpClient()
          .ensureReady()
          .then(() => mcLog("hepcat-mc ACP pre-warmed"))
          .catch((e) => mcLog("hepcat-mc ACP pre-warm defer:", e?.message || e));
      }

      while (!loopStopFlag && bridgeState.enabled) {
        let timer = null;
        try {
          eventAbortCtrl = new AbortController();
          timer = setTimeout(() => eventAbortCtrl?.abort(), 26_000);
          const r = await fetch(`${DAEMON_URL}/events?since=${lastSeq}&wait_ms=20000&limit=64`, {
            signal: eventAbortCtrl.signal,
          });
          clearTimeout(timer);
          timer = null;
          if (r.ok) {
            const j = await r.json();
            if (typeof j?.latest_seq === "number" && j.latest_seq < lastSeq) {
              mcLog(`daemon restart detected (seq ${lastSeq} -> ${j.latest_seq}), re-syncing`);
              lastSeq = j.latest_seq;
            }
            const evs = j?.events || [];
            for (const ev of evs) {
              if (ev.seq > lastSeq) lastSeq = ev.seq;
              handleIncomingEvent(ev);
            }
            if (j?.latest_seq && j.latest_seq > lastSeq) lastSeq = j.latest_seq;
          } else {
            await new Promise((r2) => setTimeout(r2, 1000));
          }
        } catch {
          if (loopStopFlag || !bridgeState.enabled) break;
          await new Promise((r2) => setTimeout(r2, 1200));
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    } finally {
      eventAbortCtrl = null;
      loopRunning = false;
      mcLog("event loop stopped");
    }
  }

  function startBackgroundTimers() {
    if (!schedulerTimer) {
      schedulerTimer = setInterval(() => {
        if (!bridgeState.enabled) return;
        if (!busy && pendingQueue.length > 0) {
          processQueue();
        } else if (
          !busy &&
          goalState.active &&
          !goalState.paused &&
          Date.now() - lastGoalTickAt >= GOAL_COOLDOWN_MS
        ) {
          runAutonomousGoalStep();
        }
      }, 1500);
    }

    if (!healthTimer) {
      healthTimer = setInterval(async () => {
        if (!bridgeState.enabled) return;
        try {
          const { health: h, connRefused } = await getHealthDetailed();
          const stalled = h && h.connected && typeof h.last_tick_age_ms === "number" && h.last_tick_age_ms > 22_000;
          if (!h && connRefused) {
            daemonFailStreak = 0;
            restartDaemonSelfHeal("daemon exited/ECONNREFUSED");
          } else if (!h) {
            daemonFailStreak += 1;
            if (daemonFailStreak >= 3) {
              daemonFailStreak = 0;
              restartDaemonSelfHeal("daemon /health timeout (3x)");
            }
          } else if (stalled) {
            daemonFailStreak += 1;
            if (daemonFailStreak >= 2) {
              daemonFailStreak = 0;
              restartDaemonSelfHeal(`ECS tick stalled ${h.last_tick_age_ms}ms`);
            }
          } else {
            daemonFailStreak = 0;
          }
        } catch {}
      }, 8000);
    }
  }

  function stopBackgroundTimers() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
  }

  async function start({ forceRestartDaemon = false } = {}) {
    loadMcConfig();
    loadGoal();
    await killLegacyMcChatAgent();

    let h = await getHealth();
    if (forceRestartDaemon || !h) {
      if (forceRestartDaemon) {
        await killDaemonProcess();
        await new Promise((r) => setTimeout(r, 600));
      }
      spawnDaemonProcess();
      // Wait briefly up to 8s for HTTP health / spawn
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        h = await getHealth();
        if (h && h.spawned) break;
      }
    }

    bridgeState.enabled = true;
    saveBridgeState();
    startBackgroundTimers();
    if (!loopRunning) {
      runEventLoop().catch((e) => mcLog("event loop err:", e?.message || e));
    }
    return { ok: true, health: h };
  }

  async function stop({ killDaemon = true } = {}) {
    bridgeState.enabled = false;
    saveBridgeState();
    loopStopFlag = true;
    try { eventAbortCtrl?.abort(); } catch {}
    stopBackgroundTimers();
    await abortActiveMcTurn("bridge stop");
    if (killDaemon) {
      await killDaemonProcess();
      await killLegacyMcChatAgent();
    }
    try { mcAcpClient?.close(); } catch {}
    mcAcpClient = null;
    return { ok: true };
  }

  async function formatStatusReport() {
    loadMcConfig();
    loadGoal();
    const h = await getHealth();
    const sess = getChatSession(MC_CHAT_KEY);
    const turns = sess?.turnCount || 0;
    const modelStr = resolveEffectiveT1Model();
    const lines = [
      `⛏️ Minecraft 桥接状态（小基米专属会话 ${MC_CHAT_KEY}）`,
      `· 桥接托管：${bridgeState.enabled ? "运行中" : "已停止"} | 事件流：${loopRunning ? "已挂载" : "未挂载"}`,
      `· 游戏守护：${h ? (h.spawned ? `在线 (${h.username}${h.version ? ` · ${h.version}` : ""})` : "连接中") : "未运行"}`,
      `· 模型：T1=${modelStr}${mcCfg.tier2Model ? ` | T2=${mcCfg.tier2Model}` : ""} | 会话：${turns}/${mcCfg.maxTurns || "∞"}轮`,
      `· 游戏聊天：${mcCfg.mode === "all" ? "全聊" : "点名"} | QQ告警：${bridgeState.notifyOwner ? "开" : "关"}`,
    ];
    if (goalState.active && goalState.goal) {
      lines.push(`· 长期目标：${goalState.paused ? "已暂停" : "推进中"} (${goalState.stage || `#${goalState.step}`}) ${goalState.goal}`);
    }
    if (h?.spawned) {
      try {
        const obs = await callDaemonTool("mc_observe", { owner: getOwnerList()[0] || "Hepcat", map_radius: 2 }, 4000);
        const d = obs?.data;
        if (d?.pos) {
          const job = d.active_task
            ? ` | 职业:${d.active_task.mode}(${d.active_task.note || "运行中"})`
            : (d.active_job?.status === "running" ? ` | 后台任务:${d.active_job.name}` : "");
          lines.push(`· 游戏体况：坐标(${d.pos.join(",")}) 血${d.hp}/20 饿${d.food}/20 手持:${d.held || "空"}${job}`);
        }
      } catch {}
    }
    return lines.join("\n");
  }

  async function handleOwnerQQMessage(text, { senderId, evt } = {}) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const replyQQ = async (msg) => {
      if (evt) await replyCommandOutput(evt, msg);
      else await notifyOwnerQQ(msg);
    };

    const h = await getHealth();
    if (!h) {
      await replyQQ("[MC] 我现在还没登进 Minecraft 呢老大~ 发 `/mc start` 我就上线陪你玩（发 `/聊天` 或 `/工作` 可切回平时会话）喵！");
      return;
    }
    if (!bridgeState.enabled) {
      // Daemon is already up externally; attach cleanly so events & tools stay in sync
      bridgeState.enabled = true;
      saveBridgeState();
      startBackgroundTimers();
      if (!loopRunning) runEventLoop().catch(() => {});
    }

    const ownerName = getOwnerList()[0] || "Hepcat";
    const handled = await handleTier0Command(ownerName, clean, {
      replyFn: async (msg) => {
        await replyQQ(`[MC] ${msg}`);
      },
    });
    if (handled) return;

    if (busy && activeAcpTurn) {
      mcLog("owner QQ steering mid-turn; cancelling stale ACP turn + job");
      cancelActiveAcpTurn();
      await cancelDaemonJob();
    }

    pendingQueue.push({
      source: "qq",
      sender: ownerName,
      senderId: String(senderId || ""),
      text: clean,
      replyQQ,
    });
    if (!busy) {
      processQueue();
    }
  }

  async function handleMcSlashCommand(arg, evt) {
    const trimmed = String(arg || "").trim();
    const parts = trimmed ? trimmed.split(/\s+/) : [];
    const sub = (parts[0] || "").toLowerCase();
    const rest = parts.slice(1).join(" ").trim();
    const senderId = String(evt?.user_id || "");

    if (!sub || sub === "status" || sub === "状态") {
      await replyCommandOutput(evt, await formatStatusReport());
      return true;
    }

    if (sub === "help" || sub === "帮助") {
      await replyCommandOutput(
        evt,
        [
          "⛏️ Minecraft 专属控制指令（仅小基米）：",
          "· /mc | /mc 状态 — 查看在线状态、坐标、血量、模型与目标",
          "· /mc start | /mc stop | /mc restart — 上线 / 下线 / 重启 MC 客户端",
          "· /mc模式 | /mc on | /mc off — 切换私聊进入/退出【MC模式】",
          "· /mc <任意指令> — 不切模式，单条直发给 MC 里的我执行",
          "· /mc clear | /mc reset — 仅清空 mc:main 会话上下文",
          "· /mc model [模型] | /mc tier2 [模型|off] — 单独设置 MC 模型",
          "· /mc goal [目标|pause|resume|clear] — 自主长期目标控制",
          "· /mc quiet | /mc all — 切游戏内点名/全聊模式",
          "· /mc notify [on|off] — 开关死亡/残血自动 QQ 提醒",
        ].join("\n"),
      );
      return true;
    }

    if (sub === "start" || sub === "启动" || sub === "上线") {
      await replyCommandOutput(evt, `⛏️ 正在登游戏（${MC_USERNAME}）并接管小基米大脑，稍等几秒喵~`);
      try {
        const res = await start({ forceRestartDaemon: false });
        const h = res.health;
        await replyCommandOutput(
          evt,
          h?.spawned
            ? `✅ 我已经进服啦（${h.username}）！游戏里直接喊我，或 QQ 发 \`/mc <指令>\` / \`/mc模式\` 都能指挥我喵~`
            : `⏳ 守护进程已拉起并在连接服务器中，稍等几秒发 \`/mc 状态\` 就能看到我进服啦！`,
        );
      } catch (err) {
        await replyCommandOutput(evt, `❌ 启动 MC 失败：${sanitizeMcPublicText(err?.message || err)}`);
      }
      return true;
    }

    if (sub === "restart" || sub === "重启") {
      await replyCommandOutput(evt, "🔄 正在重启 MC 游戏客户端并重新挂载小基米大脑…");
      try {
        const res = await start({ forceRestartDaemon: true });
        await replyCommandOutput(
          evt,
          res.health?.spawned
            ? `✅ MC 客户端已重连上线（${res.health.username}）喵！`
            : "⏳ MC 客户端已重启，正在重连服务器，稍等几秒即可~",
        );
      } catch (err) {
        await replyCommandOutput(evt, `❌ 重启 MC 失败：${sanitizeMcPublicText(err?.message || err)}`);
      }
      return true;
    }

    if (sub === "stop" || sub === "停止" || sub === "下线") {
      await stop({ killDaemon: true });
      if (getOwnerPrivateMode(senderId) === "mc") {
        setOwnerPrivateMode(senderId, "chat");
      }
      await replyCommandOutput(evt, "🛑 已退出 Minecraft 服务器并停止托管进程（私聊如在 MC 模式已自动切回聊天模式）喵~");
      return true;
    }

    if (sub === "on" || sub === "mode" || sub === "模式" || sub === "切换") {
      setOwnerPrivateMode(senderId, "mc");
      const h = await getHealth();
      const tip = h?.spawned
        ? `当前已在线（${h.username}），直接发消息就能跟我隔空玩 MC 啦！`
        : "（提示：游戏号目前未上线，发 `/mc start` 即可一键上号）";
      await replyCommandOutput(
        evt,
        `⛏️ 已切换到【MC 模式】（独立会话 ${MC_CHAT_KEY}，完全不污染日常聊天和工作上下文；发 /聊天 或 /工作 随时切回）喵~\n${tip}`,
      );
      return true;
    }

    if (sub === "off" || sub === "退出" || sub === "exit") {
      setOwnerPrivateMode(senderId, "chat");
      await replyCommandOutput(evt, "已退出【MC 模式】，回到日常聊天会话（游戏里的我仍保持在线，想下线请发 /mc stop）喵~");
      return true;
    }

    if (sub === "clear" || sub === "reset" || sub === "重置") {
      await abortActiveMcTurn("qq /mc clear");
      resetMcSessionState();
      await replyCommandOutput(evt, `已清空 MC 专属会话（${MC_CHAT_KEY}）上下文，世界路标与长期记忆已保留喵~`);
      return true;
    }

    if (sub === "model" || sub === "模型") {
      loadMcConfig();
      if (!rest) {
        await replyCommandOutput(evt, `⛏️ 当前 MC 模型：T1=${resolveEffectiveT1Model()} | T2=${mcCfg.tier2Model || "关闭"}`);
        return true;
      }
      const resolved = resolveModelInput(rest);
      mcCfg.model = resolved || "gemini-helium-medium";
      saveMcConfig();
      const botCfg = loadConfig();
      if (botCfg?.chatModels?.[MC_CHAT_KEY]) {
        const nextModels = { ...botCfg.chatModels };
        delete nextModels[MC_CHAT_KEY];
        saveConfig({ ...botCfg, chatModels: nextModels });
      }
      await replyCommandOutput(evt, `✅ 已将 MC 专属 T1 模型切换为：${mcCfg.model}（下一轮热生效，不影响 QQ 聊天/工作模型）`);
      return true;
    }

    if (sub === "tier2" || sub === "t2") {
      loadMcConfig();
      if (!rest) {
        await replyCommandOutput(evt, `⛏️ 当前 MC 复杂任务 T2 模型：${mcCfg.tier2Model || "关闭"}（发 /mc tier2 neon-medium 开启，/mc tier2 off 关闭）`);
        return true;
      }
      mcCfg.tier2Model = resolveModelInput(rest);
      saveMcConfig();
      await replyCommandOutput(evt, `✅ 已将 MC T2 升级模型设为：${mcCfg.tier2Model || "关闭"}`);
      return true;
    }

    if (sub === "quiet" || sub === "mute" || sub === "点名") {
      mcCfg.mode = "mention";
      saveMcConfig();
      await replyCommandOutput(evt, `已将游戏内聊天切为【点名模式】（喊 ${MC_USERNAME}/小基米/@我 才回）`);
      return true;
    }

    if (sub === "all" || sub === "unmute" || sub === "全聊") {
      mcCfg.mode = "all";
      saveMcConfig();
      await replyCommandOutput(evt, "已将游戏内聊天切回【全聊模式】喵~");
      return true;
    }

    if (sub === "notify" || sub === "提醒" || sub === "告警") {
      if (rest === "off" || rest === "关" || rest === "0") {
        bridgeState.notifyOwner = false;
        saveBridgeState();
      } else if (rest === "on" || rest === "开" || rest === "1") {
        bridgeState.notifyOwner = true;
        saveBridgeState();
      } else {
        bridgeState.notifyOwner = !bridgeState.notifyOwner;
        saveBridgeState();
      }
      await replyCommandOutput(evt, `⛏️ MC 死亡/残血/目标完成自动 QQ 提醒已${bridgeState.notifyOwner ? "开启" : "关闭"}。`);
      return true;
    }

    if (sub === "goal" || sub === "目标") {
      const cmdStr = rest ? `!goal ${rest}` : "!goal";
      const normalized = rest.toLowerCase();
      if (normalized === "pause" || rest === "暂停") {
        await handleTier0Command(getOwnerList()[0] || "Hepcat", "!pause", {
          replyFn: (m) => replyCommandOutput(evt, `[MC] ${m}`),
        });
        return true;
      }
      if (normalized === "resume" || rest === "继续") {
        await handleTier0Command(getOwnerList()[0] || "Hepcat", "!resume", {
          replyFn: (m) => replyCommandOutput(evt, `[MC] ${m}`),
        });
        return true;
      }
      await handleTier0Command(getOwnerList()[0] || "Hepcat", cmdStr, {
        replyFn: (m) => replyCommandOutput(evt, `[MC] ${m}`),
      });
      return true;
    }

    // Any other `/mc <text>` routes directly to mc:main without switching current private mode!
    await handleOwnerQQMessage(trimmed, { senderId, evt });
    return true;
  }

  async function init() {
    loadBridgeState();
    loadMcConfig();
    loadGoal();
    const h = await getHealth();
    if (bridgeState.enabled || h) {
      mcLog(`auto-attaching on gateway startup (enabled=${bridgeState.enabled}, daemonUp=${Boolean(h)})`);
      await start({ forceRestartDaemon: false }).catch((e) => mcLog("auto-attach failed:", e?.message || e));
    }
  }

  function shutdown() {
    loopStopFlag = true;
    try { eventAbortCtrl?.abort(); } catch {}
    stopBackgroundTimers();
    try { mcAcpClient?.close(); } catch {}
    mcAcpClient = null;
  }

  function getRuntimeSummary() {
    return {
      enabled: bridgeState.enabled,
      loopRunning,
      busy,
      startedAt: activeRunStartedAt,
      source: activeRunSource,
      acpAlive: Boolean(mcAcpClient?.initialized),
      model: resolveEffectiveT1Model(),
    };
  }

  return {
    MC_CHAT_KEY,
    init,
    start,
    stop,
    shutdown,
    abortActiveMcTurn,
    resetMcSessionState,
    handleOwnerQQMessage,
    handleMcSlashCommand,
    formatStatusReport,
    getRuntimeSummary,
    getMcAcpClient: () => mcAcpClient,
  };
}

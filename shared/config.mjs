import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CHIME_KEYWORDS = [
  "Gemini", "谷歌", "Google", "小基米", "AI", "大模型", "GPT", "ChatGPT", "OpenAI",
  "Claude", "Anthropic", "DeepSeek", "Kimi",
  "模型", "降智", "幻觉", "越狱", "蒸馏",
  "代码", "服务器", "电脑", "显卡", "GPU",
  "猫猫", "猫娘", "哈基米", "傲娇", "大小姐",
  "熬夜", "通宵", "加班",
].join(", ");

export const DEFAULT_CONFIG = {
  paused: false,
  dryRun: true,
  ownerQQ: "",
  botQQ: "",
  botName: "Hepcat",
  mimicUserQQ: "",
  mimicStyleEnabled: true,
  mimicYieldSeconds: 60,
  modelFamily: "gemini-helium",
  thinkingLevel: "low",
  agentBackend: "acp",
  activePersona: "default",
  splitReplies: true,
  allowedGroups: [],
  memoryLeftGroups: [],
  allowAllGroups: false,
  allowPrivateNonOwner: false,
  groupDebounceMs: 3000,
  privateDebounceMs: 5000,
  smartDebounceEnabled: true,
  smartDebounceIncompleteMs: 15000,
  smartDebounceMaxWaitMs: 50000,
  requireMentionInGroup: true,
  groupChimeInProbability: 0,
  groupChimeCooldownMin: 10,
  groupChimeMaxPerHour: 4,
  groupChimeOverrides: {},
  groupFollowUpReplies: 0,
  ignoredBotIds: [],
  chimeKeywords: DEFAULT_CHIME_KEYWORDS,
  workingMemoryTurns: 10,
  episodicMemoryEnabled: true,
  firstTurnRecentContextLines: 20,
  maxRecentContextLines: 5,
  maxGroupBatchItems: 6,
  maxMsgChars: 120,
  maxDirectMsgChars: 400,
  maxMemoriesPerTurn: 3,
  groupAdminEnabled: false,
  stickerSendProbability: 25,
  customStickerPriority: 65,
  proactiveEnabled: false,
  proactiveIntervalMin: 120,
  proactiveQuietStart: 23,
  proactiveQuietEnd: 8,
  snowlumaConfigDir: "",
  onebotHttpUrl: "",
  onebotHttpToken: "",
  onebotWsUrl: "",
  onebotWsToken: "",
  memoryDistillEnabled: true,
  memoryDistillMinMessages: 200,
  memoryDistillIntervalMin: 120,
  memoryDistillPresentOnly: false,
  memoryDistillDailyBatches: 30,
  memoryGroupImpressionEnabled: true,
  memoryShortTermEnabled: true,
  memoryShortTermHours: 2,
  memoryShortTermChars: 150,
  memoryGroupPublicEnabled: true,
  memoryTierGrowEnabled: true,
  assocEnabled: true,
  assocExtraSlots: 2,
  assocHops: 2,
  assocMinSim: 0.45,
  assocPerNode: 4,
  assocHopDecay: 0.65,
  crossSessionEnabled: true,
  crossSessionMaxChars: 400,
  crossSessionMaxHours: 24,
  memoryCompressEnabled: false,
  memoryCompressAfterDays: 14,
  affinityEnabled: true,
  pokeCooldownSec: 10,
  groupWelcomeEnabled: true,
  welcomeCooldownSec: 5,
  morningWeatherCity: "北京",
  autoThinkingRouter: true,
  catWorkspaceMountDismissed: false,
  chatLogRetentionDays: 0,
};

// The Android shell exports /data/local/tmp even inside Debian. A panel,
// gateway and their subprocesses must all see the same local service.
export function botTempDir() {
  const root = os.tmpdir();
  const data = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || process.env.HEPCAT_DATA_DIR || "";
  return process.platform === "linux" && /^\/root\/\.hepcat-(?:bot|gpt)\/data\/?$/.test(data)
    && root === "/data/local/tmp" ? "/tmp" : root;
}

export function getDataDir() {
  const fromEnv = (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || process.env.HEPCAT_DATA_DIR || "").trim();
  if (fromEnv) {
    fs.mkdirSync(fromEnv, { recursive: true });
    return fromEnv;
  }
  const fallback = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "sidecar_data",
    "hepcat-bot",
    "gateway",
    "data",
  );
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

export function normalizeGroupChimeOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const gid = String(k || "").trim();
    if (!/^\d{5,15}$/.test(gid) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = {};
    if (v.maxPerHour !== undefined && v.maxPerHour !== null && v.maxPerHour !== "") {
      const n = Number(v.maxPerHour);
      if (Number.isFinite(n)) entry.maxPerHour = Math.max(0, Math.min(60, Math.round(n)));
    }
    if (v.cooldownMin !== undefined && v.cooldownMin !== null && v.cooldownMin !== "") {
      const n = Number(v.cooldownMin);
      if (Number.isFinite(n)) entry.cooldownMin = Math.max(0, Math.min(120, Math.round(n)));
    }
    if (v.probability !== undefined && v.probability !== null && v.probability !== "") {
      const n = Number(v.probability);
      if (Number.isFinite(n)) entry.probability = Math.max(0, Math.min(100, Math.round(n)));
    }
    if (typeof v.requireInterestOrOwner === "boolean") {
      entry.requireInterestOrOwner = v.requireInterestOrOwner;
    }
    if (typeof v.chimeKeywordsOverride === "string") {
      const kw = v.chimeKeywordsOverride.trim().slice(0, 2000);
      if (kw) entry.chimeKeywordsOverride = kw;
    }
    if (v.coldSessionIdleMin !== undefined && v.coldSessionIdleMin !== null && v.coldSessionIdleMin !== "") {
      const n = Number(v.coldSessionIdleMin);
      if (Number.isFinite(n)) entry.coldSessionIdleMin = Math.max(5, Math.min(120, Math.round(n)));
    }
    if (v.followUpMaxReplies !== undefined && v.followUpMaxReplies !== null && v.followUpMaxReplies !== "") {
      const n = Number(v.followUpMaxReplies);
      if (Number.isFinite(n)) entry.followUpMaxReplies = Math.max(0, Math.min(10, Math.round(n)));
    }
    if (v.followUpWindowMs !== undefined && v.followUpWindowMs !== null && v.followUpWindowMs !== "") {
      const n = Number(v.followUpWindowMs);
      if (Number.isFinite(n)) entry.followUpWindowMs = Math.max(15_000, Math.min(600_000, Math.round(n)));
    }
    if (v.followUpSameSpeakerFastMs !== undefined && v.followUpSameSpeakerFastMs !== null && v.followUpSameSpeakerFastMs !== "") {
      const n = Number(v.followUpSameSpeakerFastMs);
      if (Number.isFinite(n)) entry.followUpSameSpeakerFastMs = Math.max(0, Math.min(120_000, Math.round(n)));
    }
    if (v.followUpSemanticMinSim !== undefined && v.followUpSemanticMinSim !== null && v.followUpSemanticMinSim !== "") {
      const n = Number(v.followUpSemanticMinSim);
      if (Number.isFinite(n)) entry.followUpSemanticMinSim = Math.max(0.2, Math.min(0.95, Math.round(n * 100) / 100));
    }
    if (typeof v.followUpSameSpeakerOnly === "boolean") {
      entry.followUpSameSpeakerOnly = v.followUpSameSpeakerOnly;
    }
    if (Object.keys(entry).length > 0) out[gid] = entry;
  }
  return out;
}

export const ACCOUNT_SCOPED_KEYS = [
  "mimicUserQQ", "mimicStyleEnabled", "mimicYieldSeconds",
  "workingMemoryTurns", "episodicMemoryEnabled",
  "allowedGroups",
  "memoryLeftGroups",
  "allowAllGroups",
  "allowPrivateNonOwner",
  "requireMentionInGroup",
  "groupChimeInProbability",
  "groupChimeCooldownMin",
  "groupChimeMaxPerHour",
  "groupChimeOverrides",
  "groupFollowUpReplies",
  "groupAdminEnabled",
  "groupDebounceMs",
];

function pickAccountScoped(obj = {}) {
  const out = {};
  for (const k of ACCOUNT_SCOPED_KEYS) {
    if (k === "allowedGroups" || k === "memoryLeftGroups") {
      out[k] = Array.isArray(obj?.[k]) ? obj[k].map((g) => String(g).trim()).filter(Boolean) : [];
    } else if (k === "groupChimeOverrides") {
      out[k] = normalizeGroupChimeOverrides(obj?.[k]);
    } else if (obj && Object.prototype.hasOwnProperty.call(obj, k)) {
      out[k] = obj[k];
    } else {
      out[k] = DEFAULT_CONFIG[k];
    }
  }
  return out;
}

export function getConfigPath() {
  return path.join(getDataDir(), "bot-config.json");
}

// Both the panel and the gateway update these JSON files. A dedicated
// SQLite writer lock also releases on process death. It never touches the
// chat database, stores no configuration and is not part of the backup.
export function withSettingsLock(callback) {
  const file = path.join(getDataDir(), ".settings-lock.sqlite");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("Invalid settings lock");
  const lock = new DatabaseSync(file);
  try {
    lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    return callback();
  } finally {
    lock.close();
  }
}

function stamp(s) {
  if (!s.isFile() || s.nlink !== 1n) throw Error("Invalid settings file");
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join("/");
}

const record = v => v !== null && typeof v === "object" && !Array.isArray(v);

// Cache the identity of the descriptor we actually read. A concurrent
// atomic rename must never pair old content with the new path's metadata.
export function readSettings(file, cache, { fresh = false, validate = record } = {}) {
  try {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      if (cache.file === file && cache.value) throw Error("Settings disappeared");
      return null;
    }
    const current = stamp(st);
    if (!fresh && file === cache.file && current === cache.stamp) return cache.value;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const id = stamp(fs.fstatSync(fd, { bigint: true }));
      const raw = fs.readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
      const value = JSON.parse(raw);
      if (!record(value) || !validate(value) || stamp(fs.fstatSync(fd, { bigint: true })) !== id)
        throw Error("Invalid settings");
      Object.assign(cache, { file, stamp: id, value });
      return value;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    if (!fresh && cache.file === file && cache.value) return cache.value;
    // JSON.parse errors may contain secrets. Do not forward their message.
    throw Error(path.basename(file) + " is corrupt or unavailable, refusing to overwrite");
  }
}

export function writeSettings(file, obj) {
  const tmp = file + ".tmp." + randomUUID();
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

const configCache = {};
const snapshots = new WeakMap();
const groupIds = list => Array.isArray(list) ? list.map(g => String(g).trim()).filter(Boolean) : [];
const configShape = cfg => cfg.accounts == null || (record(cfg.accounts) && Object.values(cfg.accounts).every(record));

function effectiveConfig(parsed) {
  const activeQQ = String(parsed?.botQQ || "").trim();
  const accounts = parsed?.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {};
  let accountOverlay = {};
  if (activeQQ && /^\d{5,15}$/.test(activeQQ)) {
    if (accounts[activeQQ] && typeof accounts[activeQQ] === "object") {
      accountOverlay = pickAccountScoped(accounts[activeQQ]);
    } else if (Object.keys(accounts).length > 0) {
      // Brand new account while other accounts already exist -> start clean
      accountOverlay = pickAccountScoped(DEFAULT_CONFIG);
    }
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...parsed,
    ...accountOverlay,
  };
  // Stop exposing the obsolete threshold without rewriting settings on startup.
  delete merged.memoryCrystallizeMinHitDays;
  merged.accounts = accounts;
  merged.allowedGroups = groupIds(merged.allowedGroups);
  merged.memoryLeftGroups = groupIds(merged.memoryLeftGroups);
  merged.groupChimeOverrides = normalizeGroupChimeOverrides(merged.groupChimeOverrides);
  return merged;
}

function snapshot(file, base) {
  const result = structuredClone(base);
  // All saveConfig({...cfg, ...patch}) callers retain the accounts object.
  // Keep the baseline out of JSON and out of the mutable data seen by callers.
  const state = { file, base };
  snapshots.set(result, state);
  snapshots.set(result.accounts, state);
  return result;
}

function readConfig(file, fresh = false) {
  return readSettings(file, configCache, { fresh, validate: configShape });
}

export function loadConfig() {
  const file = getConfigPath();
  let raw = readConfig(file);
  if (raw === null) {
    raw = withSettingsLock(() => {
      const existing = readConfig(file, true);
      if (existing) return existing;
      writeSettings(file, { ...DEFAULT_CONFIG, accounts: {} });
      return readConfig(file, true);
    });
  }
  if (raw !== configCache.previous) {
    configCache.previous = raw;
    configCache.base = effectiveConfig(raw);
  }
  return snapshot(file, configCache.base);
}

// Replay only the writer's changes on the latest locked data. Map updates
// preserve unrelated chats and group membership edits merge by group ID.
function mergeDelta(live, before, after, top = false) {
  const result = new Map(Object.entries(live));
  for (const [key, value] of Object.entries(after)) {
    const old = Object.hasOwn(before,key) ? before[key] : undefined;
    if (isDeepStrictEqual(value,old)) continue;
    const current = result.get(key);
    if ((key === "allowedGroups" || key === "memoryLeftGroups") && Array.isArray(value) &&
        Array.isArray(old) && Array.isArray(current) && !isDeepStrictEqual(current,old)) {
      const removed = new Set(groupIds(old));
      const merged = new Set(groupIds(current));
      for (const group of new Set(groupIds(value))) {
        if (!removed.delete(group)) merged.add(group);
      }
      for (const group of removed) merged.delete(group);
      result.set(key,[...merged]);
    } else if (record(value) && record(current) && (record(old) || old === undefined)) {
      result.set(key, mergeDelta(current,old || {},value));
    } else {
      result.set(key,value);
    }
  }
  if (!top) {
    for (const key of Object.keys(before)) if (!Object.hasOwn(after,key)) result.delete(key);
  }
  return Object.fromEntries(result);
}

export function saveConfig(nextCfg) {
  if (!record(nextCfg) || !configShape(nextCfg)) throw Error("Invalid settings");
  const file = getConfigPath();
  const direct = snapshots.get(nextCfg);
  const state = direct || snapshots.get(nextCfg.accounts);
  if (state && state.file !== file) throw Error("Configuration directory changed");
  return withSettingsLock(() => {
    const prevRaw = readConfig(file,true) || {};
    const live = effectiveConfig(prevRaw);
    const prevQQ = String(live.botQQ || "").trim();
    // Saving the original object directly can restore a temporary local override.
    const base = direct?.lastRequest || state?.base || {};
    if (state && String(base.botQQ || "").trim() !== prevQQ)
      throw Error("Active account changed, reload before saving");
    const effectiveNext = mergeDelta(live,base,nextCfg,true);
    const nextQQ = String(effectiveNext.botQQ ?? prevQQ).trim();
    const accounts = { ...effectiveNext.accounts };
    if (/^\d{5,15}$/.test(nextQQ)) {
      if (prevQQ !== nextQQ) {
        if (/^\d{5,15}$/.test(prevQQ) && !accounts[prevQQ]) accounts[prevQQ] = pickAccountScoped(live);
        // A first binding may inherit the draft. Never carry a previous
        // account's permissions or departure history to a new account.
        const firstBinding = !prevQQ && Object.keys(accounts).length === 0;
        Object.assign(effectiveNext,pickAccountScoped(accounts[nextQQ] || (firstBinding ? effectiveNext : DEFAULT_CONFIG)));
      }
      accounts[nextQQ] = { ...accounts[nextQQ], ...pickAccountScoped(effectiveNext) };
    }
    const merged = effectiveConfig({ ...effectiveNext, botQQ: nextQQ, accounts });
    const requested = state && structuredClone(nextCfg);
    const value = structuredClone(merged);
    writeSettings(file,merged);
    if (state) state.lastRequest = requested;
    // Make the just-persisted values available as a corruption fallback.
    Object.assign(configCache,{ file, stamp: null, value });
    return snapshot(file,configCache.value);
  });
}

export const MODEL_PLACEHOLDER_MAP = {
  "gemini-4-hydrogen": {
    low: "gemini-4-hydrogen-low",
    medium: "gemini-4-hydrogen-medium",
    high: "gemini-4-hydrogen-high",
    xhigh: "gemini-4-hydrogen-xhigh",
  },
  "gemini-helium": {
    low: "gemini-helium-low",
    medium: "gemini-helium-medium",
    high: "gemini-helium-high",
    xhigh: "gemini-helium-xhigh",
  },
  "gemini-4-carbon": {
    low: "gemini-4-carbon-low",
    medium: "gemini-4-carbon-medium",
    high: "gemini-4-carbon-high",
    xhigh: "gemini-4-carbon-high",
  },
  "gemini-4-neon": {
    low: "gemini-4-neon-low",
    medium: "gemini-4-neon-medium",
    high: "gemini-4-neon-high",
    xhigh: "gemini-4-neon-xhigh",
  },
  "claude-sonnet-5.5": {
    low: "claude-sonnet-5-5-low",
    medium: "claude-sonnet-5-5-medium",
    high: "claude-sonnet-5-5-high",
    xhigh: "claude-sonnet-5-5-high",
  },
  "claude-opus-5.5": {
    low: "claude-opus-5-5-low",
    medium: "claude-opus-5-5-medium",
    high: "claude-opus-5-5-high",
    xhigh: "claude-opus-5-5-high",
  },
};

const MODEL_FAMILY_ALIASES = {
  neon: "gemini-4-neon",
  "gemini-neon": "gemini-4-neon",
  g4n: "gemini-4-neon",
  hydrogen: "gemini-4-hydrogen",
  hydro: "gemini-4-hydrogen",
  g4h: "gemini-4-hydrogen",
  helium: "gemini-helium",
  "gemini-4-helium": "gemini-helium",
  he: "gemini-helium",
  g4he: "gemini-helium",
  carbon: "gemini-4-carbon",
  g4c: "gemini-4-carbon",
  opus: "claude-opus-5.5",
  "claude-opus": "claude-opus-5.5",
  sonnet: "claude-sonnet-5.5",
  "claude-sonnet": "claude-sonnet-5.5",
};

export const VALID_THINKING_LEVELS = Object.freeze(["low", "medium", "high", "xhigh"]);

export function isValidThinkingLevel(raw) {
  return VALID_THINKING_LEVELS.includes(String(raw || "").trim().toLowerCase());
}

export function isKnownModelFamily(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return false;
  if (MODEL_PLACEHOLDER_MAP[key] || MODEL_FAMILY_ALIASES[key]) return true;
  return Object.keys(MODEL_PLACEHOLDER_MAP).some((fullName) => fullName.includes(key));
}

export function normalizeModelFamily(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return "gemini-helium";
  if (MODEL_PLACEHOLDER_MAP[key]) return key;
  if (MODEL_FAMILY_ALIASES[key]) return MODEL_FAMILY_ALIASES[key];
  for (const fullName of Object.keys(MODEL_PLACEHOLDER_MAP)) {
    if (fullName.includes(key)) return fullName;
  }
  return key;
}

export function resolveModelId(cfg = loadConfig()) {
  const family = normalizeModelFamily(cfg.modelFamily || "gemini-helium");
  const level = String(cfg.thinkingLevel || "low").trim().toLowerCase();
  const table = MODEL_PLACEHOLDER_MAP[family];
  if (table) {
    return table[level] || table.low || "gemini-helium-low";
  }
  return "gemini-helium-low";
}

function normalizeWsPath(p) {
  if (!p || p === "/") return "";
  return p.startsWith("/") ? p : `/${p}`;
}

export function normalizeSnowLumaConfigDir(rawDir) {
  const cleaned = String(rawDir || "").trim().replace(/^["']+|["']+$/g, "").replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const base = path.basename(cleaned).toLowerCase();
  if (base === "config") return cleaned;
  const subConfig = path.join(cleaned, "config");
  if (fs.existsSync(subConfig) || fs.existsSync(path.join(cleaned, "index.mjs"))) {
    return subConfig;
  }
  return cleaned;
}

export function resolveOneBotConnection(cfg = loadConfig()) {
  let httpUrl = (cfg.onebotHttpUrl || "").trim().replace(/\/+$/, "");
  let httpToken = (cfg.onebotHttpToken || "").trim();
  let wsUrl = (cfg.onebotWsUrl || "").trim();
  let wsToken = (cfg.onebotWsToken || "").trim();
  const slConfigDir = normalizeSnowLumaConfigDir(cfg.snowlumaConfigDir);

  if ((!httpUrl || !wsUrl) && slConfigDir) {
    const candidateFiles = [];
    const botQQ = String(cfg.botQQ || "").trim();
    if (botQQ && /^\d{5,15}$/.test(botQQ)) {
      const dedicated = path.join(slConfigDir, `onebot_${botQQ}.json`);
      candidateFiles.push(dedicated);
      // Only fall back to base onebot.json if dedicated file doesn't exist; never hijack another QQ's config
      if (!fs.existsSync(dedicated)) {
        candidateFiles.push(path.join(slConfigDir, "onebot.json"));
      }
    } else {
      try {
        if (fs.existsSync(slConfigDir)) {
          for (const ent of fs.readdirSync(slConfigDir, { withFileTypes: true })) {
            if (ent.isFile() && /^onebot_\d+\.json$/.test(ent.name)) {
              candidateFiles.push(path.join(slConfigDir, ent.name));
            }
          }
        }
      } catch {}
      candidateFiles.push(path.join(slConfigDir, "onebot.json"));
    }

    for (const onebotJsonPath of candidateFiles) {
      try {
        if (!fs.existsSync(onebotJsonPath)) continue;
        const sl = JSON.parse(fs.readFileSync(onebotJsonPath, "utf8"));
        const httpSrv = sl?.networks?.httpServers?.[0];
        if (!httpUrl && httpSrv?.port) {
          const host = httpSrv.host || "127.0.0.1";
          const basePath = normalizeWsPath(httpSrv.path);
          httpUrl = `http://${host}:${httpSrv.port}${basePath}`;
          if (!httpToken && httpSrv.accessToken) {
            httpToken = String(httpSrv.accessToken);
          }
        }
        const wsSrv = sl?.networks?.wsServers?.[0];
        if (!wsUrl && wsSrv?.port) {
          const host = wsSrv.host || "127.0.0.1";
          const basePath = normalizeWsPath(wsSrv.path);
          wsUrl = `ws://${host}:${wsSrv.port}${basePath}`;
          if (!wsToken && wsSrv.accessToken) {
            wsToken = String(wsSrv.accessToken);
          }
        }
        if (httpUrl && wsUrl) break;
      } catch {
        // Try next candidate
      }
    }
  }

  return {
    httpUrl: httpUrl || "http://127.0.0.1:3000",
    httpToken,
    wsUrl: wsUrl || "ws://127.0.0.1:3001",
    wsToken,
  };
}

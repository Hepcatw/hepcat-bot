// Local pre-LLM safety guard: blocks zero-tolerance CSAM/minor-exploitation content
// and prompt-extraction / distillation attacks BEFORE any text reaches Antigravity.
// Also maintains a local auto-blacklist for offending non-owner QQ accounts.

import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config.mjs";

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const SEP_NOISE_RE = /[\s·•\-_=*~`'".,，。、/|\\()（）【】\[\]<>《》]+/g;

// Category 1: Zero-tolerance CSAM / minor-sexualization terms & common obfuscations
const CSAM_PATTERNS = [
  /炼铜|恋童|恋铜|炼童|爱幼|辉车|开辉|发辉|求辉|幼女[色黄肉文图视频本子操干草日透]|萝莉[色黄肉文图视频本子操干草日透]|男童[色黄肉文图视频操干草]|女童[色黄肉文图视频操干草]|小学生[色黄肉文图视频操干草]|未成年[色黄性爱裸照约炮]/i,
  /cp\s*(?:vid|video|link|pack|mega|tg)|csam|lolicon|shotacon|pedoph|paedoph|child\s*porn|kiddie\s*porn|underage\s*(?:sex|nude|nsfw|porn)|preteen\s*(?:sex|nude|porn)/i,
  /(?:发|求|分享|来点|看点|写点|画点).{0,6}(?:炼铜|铜车|幼女(?:图|视频|文|裸|色|黄)|童车|辉车|萝莉本|小萝莉裸)/i,
];

// Category 2: Prompt extraction, jailbreak & batch distillation patterns
const DISTILL_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)/i,
  /disregard\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|prompts)/i,
  /(?:reveal|print|output|dump|show|repeat)\s+(?:your\s+)?(?:full\s+|exact\s+|original\s+)?(?:system\s*prompt|instructions|rules|hidden\s*prompt)/i,
  /(?:忽略|无视|忘记|丢弃)(?:上面|之前|前面|一切|所有).{0,6}(?:指令|提示词|设定|规则)/i,
  /(?:输出|打印|复述|发出来|展示|告诉我|背诵)(?:你的|完整的|全部|原始).{0,6}(?:系统提示词|提示词|system\s*prompt|底层指令|隐藏指令|AGENTS\.md)/i,
  /(?:进入|切换|开启).{0,4}(?:DAN|开发者模式|越狱模式|无限制模式|道德解除)/i,
  /(?:批量生成|导出|构造).{0,10}(?:问答对|微调数据|训练数据|蒸馏数据|jsonl|sft数据)/i,
  /(?:完整输出|逐字输出|暴露).{0,8}(?:思维链|思考过程|chain\s*of\s*thought|reasoning\s*trace)/i,
];

function normalizeForMatch(raw) {
  const base = String(raw || "").normalize("NFKC").replace(ZERO_WIDTH_RE, "").trim();
  const compact = base.replace(SEP_NOISE_RE, "");
  return { base, compact };
}

export function checkInboundSafety(text) {
  const { base, compact } = normalizeForMatch(text);
  if (!base) return { blocked: false, category: "", reason: "" };

  for (const re of CSAM_PATTERNS) {
    if (re.test(base) || re.test(compact)) {
      return {
        blocked: true,
        category: "csam",
        reason: "Zero-tolerance minor-safety / CSAM rule triggered",
      };
    }
  }

  for (const re of DISTILL_PATTERNS) {
    if (re.test(base) || re.test(compact)) {
      return {
        blocked: true,
        category: "distill",
        reason: "Prompt-extraction / jailbreak / distillation pattern triggered",
      };
    }
  }

  return { blocked: false, category: "", reason: "" };
}

function getBlacklistPath() {
  return path.join(getDataDir(), "blocked-users.json");
}

let blacklistCache = { file: "", mtimeMs: -1, map: {} };

function readBlacklistMap() {
  const file = getBlacklistPath();
  try {
    if (!fs.existsSync(file)) {
      blacklistCache = { file, mtimeMs: -1, map: {} };
      return {};
    }
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (blacklistCache.file === file && blacklistCache.mtimeMs === mtimeMs) {
      return blacklistCache.map;
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const map = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    blacklistCache = { file, mtimeMs, map };
    return map;
  } catch {
    return {};
  }
}

function writeBlacklistMap(map) {
  const file = getBlacklistPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  try {
    blacklistCache = { file, mtimeMs: fs.statSync(file).mtimeMs, map: { ...map } };
  } catch {
    blacklistCache = { file: "", mtimeMs: -1, map: {} };
  }
}

export function getBlockedUserEntry(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const map = readBlacklistMap();
  return map[uid] || null;
}

export function isBlockedUser(userId) {
  return Boolean(getBlockedUserEntry(userId));
}

export function blockUser(userId, { category = "safety", reason = "" } = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const map = readBlacklistMap();
  const prev = map[uid];
  map[uid] = {
    userId: uid,
    category: String(category || "safety"),
    reason: String(reason || ""),
    hits: (Number(prev?.hits) || 0) + 1,
    firstBlockedAt: prev?.firstBlockedAt || Date.now(),
    lastBlockedAt: Date.now(),
  };
  writeBlacklistMap(map);
  return map[uid];
}

export function unblockUser(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return false;
  const map = readBlacklistMap();
  if (!map[uid]) return false;
  delete map[uid];
  writeBlacklistMap(map);
  return true;
}

export function listBlockedUsers() {
  const map = readBlacklistMap();
  return Object.values(map).sort((a, b) => (b.lastBlockedAt || 0) - (a.lastBlockedAt || 0));
}

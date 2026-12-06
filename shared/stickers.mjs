import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDataDir } from "./config.mjs";
import { sanitizeSingleLine } from "./md-to-plain.mjs";
import { getDb } from "./memory.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_STICKERS_DIR = path.resolve(__dirname, "..", "assets", "stickers");

const SEMANTIC_ALIASES = {
  开心: ["元气招手", "闭眼大笑", "咧嘴露齿", "幸福被宠", "满地打滚", "欢庆派对"],
  笑: ["闭眼大笑", "咧嘴露齿", "满地打滚", "汗颜苦笑", "捂嘴噗嗤"],
  偷笑: ["捂嘴噗嗤", "歪嘴坏笑", "单眼眨眼"],
  卖萌: ["调皮吐舌", "双眼爱心", "飞吻比心", "单眼眨眼", "软萌委屈"],
  傲娇: ["傲娇喷气", "歪嘴坏笑", "单眼眨眼"],
  委屈: ["软萌委屈", "含泪微笑", "垂头丧气"],
  哭: ["崩溃大哭", "含泪微笑", "痛苦抓狂"],
  生气: ["红脸暴怒", "傲娇喷气", "嘴巴贴乱码"],
  无语: ["面瘫无语", "大翻白眼", "汗颜苦笑", "斜嘴角纠结"],
  疑惑: ["深度思考", "单边挑眉", "单片眼镜"],
  好奇: ["双眼放星", "单边挑眉", "单片眼镜", "深度思考", "指缝偷看"],
  思考: ["深度思考", "单片眼镜", "脑洞大开"],
  震惊: ["震惊呆滞", "目瞪口呆", "惊恐倒吸凉气", "脑洞大开"],
  害怕: ["惊恐倒吸凉气", "震惊呆滞", "左右狂晃"],
  慌: ["惊恐倒吸凉气", "左右狂晃", "汗颜苦笑"],
  期待: ["双眼放星", "双眼爱心", "元气招手"],
  喜欢: ["双眼爱心", "飞吻比心", "幸福被宠"],
  贴贴: ["幸福被宠", "张臂求抱", "飞吻比心"],
  抱抱: ["张臂求抱", "幸福被宠", "软萌委屈"],
  害羞: ["双颊爆红", "幸福被宠", "飞吻比心", "指缝偷看"],
  得意: ["从容装酷", "歪嘴坏笑", "咧嘴露齿", "傲娇喷气"],
  酷: ["从容装酷", "极客学霸"],
  嘲讽: ["歪嘴坏笑", "大翻白眼", "从容装酷"],
  尴尬: ["汗颜苦笑", "虚线隐身", "融化一滩", "双颊爆红"],
  社死: ["虚线隐身", "融化一滩", "双颊爆红", "汗颜苦笑"],
  偷看: ["指缝偷看", "单片眼镜", "大胡子假面"],
  吃瓜: ["指缝偷看", "单片眼镜", "捂嘴噗嗤"],
  嘘: ["食指抵唇", "指缝偷看"],
  馋: ["流口水", "双眼放星"],
  饿: ["流口水", "垂头丧气", "融化一滩"],
  早安: ["元气招手", "天使纯良", "大打哈欠"],
  晚安: ["休眠待机", "大打哈欠", "幸福被宠"],
  早晚安: ["元气招手", "休眠待机", "大打哈欠"],
  打招呼: ["元气招手", "礼貌微笑"],
  困: ["休眠待机", "大打哈欠", "融化一滩"],
  累: ["融化一滩", "长叹一口气", "休眠待机", "垂头丧气"],
  摆烂: ["融化一滩", "休眠待机", "上下颠倒", "长叹一口气"],
  叹气: ["长叹一口气", "斜嘴角纠结", "汗颜苦笑"],
  无奈: ["汗颜苦笑", "长叹一口气", "面瘫无语", "上下颠倒"],
  晕: ["蚊香眼", "微醺恍惚", "上下颠倒"],
  懵: ["蚊香眼", "目瞪口呆", "单边挑眉"],
  发癫: ["大小眼发癫", "调皮吐舌", "满地打滚", "左右狂晃"],
  庆祝: ["欢庆派对", "双眼放星", "满地打滚"],
  好耶: ["欢庆派对", "元气招手", "双眼放星", "闭眼大笑"],
  赞: ["双眼放星", "举手敬礼", "欢庆派对"],
  敬礼: ["举手敬礼", "上下点头"],
  收到: ["举手敬礼", "上下点头"],
  点头: ["上下点头", "礼貌微笑"],
  摇头: ["摇头摇手", "傲娇喷气"],
  拒绝: ["摇头摇手", "面瘫无语", "傲娇喷气"],
  嫌弃: ["大翻白眼", "恶心反胃", "面瘫无语"],
  热: ["热到融化", "融化一滩"],
  冷: ["冷到结冰"],
  聪明: ["极客学霸", "脑洞大开", "单片眼镜"],
  心虚: ["皮诺曹长鼻", "指缝偷看", "汗颜苦笑"],
  受伤: ["负伤病号", "软萌委屈", "痛苦抓狂"],
  有钱: ["见钱眼开", "双眼放星"],
};

let cachedBuiltin = null;

function loadStickerIndexMeta() {
  const indexPath = path.join(BUILTIN_STICKERS_DIR, "stickers_index.json");
  const byFile = new Map();
  try {
    if (!fs.existsSync(indexPath)) return byFile;
    const items = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item?.filename) byFile.set(item.filename, item);
      }
    }
  } catch {
    // Ignore malformed optional index metadata.
  }
  return byFile;
}

export function getStickersDir() {
  const dir = path.join(getDataDir(), "stickers");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadBuiltinStickers() {
  if (cachedBuiltin) return cachedBuiltin;
  const out = [];
  if (!fs.existsSync(BUILTIN_STICKERS_DIR)) {
    cachedBuiltin = out;
    return out;
  }
  const indexMeta = loadStickerIndexMeta();

  const scanDir = (dir, packName = "hepcat") => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        scanDir(path.join(dir, ent.name), ent.name);
        continue;
      }
      if (!ent.isFile() || !/\.(png|jpe?g|gif|webp)$/i.test(ent.name)) continue;
      const base = ent.name.replace(/\.[^.]+$/, "");
      let name = base;
      let emoji = "";
      if (base.includes("_")) {
        // Format: 01_元气招手_😄
        const parts = base.split("_");
        name = parts.length >= 2 ? parts[1] : base;
        emoji = parts.length >= 3 ? parts[2] : "";
      } else if (/^\d{2,3}-/.test(base)) {
        // Format: 055-吃瓜中 or 064-疑问-满头问号
        name = base.replace(/^\d{2,3}-/, "").trim() || base;
      }
      const meta = packName === "hepcat" ? indexMeta.get(ent.name) : null;
      const filePath = path.join(dir, ent.name);
      const cleanName = sanitizeSingleLine(name, 40);
      const tagParts = [cleanName, emoji, meta?.category, meta?.keywords].filter(Boolean);
      out.push({
        id: `builtin:${packName}:${base}`,
        name: cleanName,
        emoji,
        pack: packName,
        tags: sanitizeSingleLine(tagParts.join(" "), 200),
        note: `内置表情(${packName}) ${cleanName}`,
        filePath,
        url: pathToFileURL(filePath).href,
        source: "builtin",
      });
    }
  };

  scanDir(BUILTIN_STICKERS_DIR, "hepcat");
  cachedBuiltin = out;
  return out;
}

export function saveSticker({ url, tags = "", note = "", sourceChat = "" }) {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) throw new Error("Sticker url is required");
  const hash = crypto.createHash("md5").update(cleanUrl).digest("hex");
  const db = getDb();
  const existing = db.prepare("SELECT * FROM stickers WHERE hash = ?").get(hash);
  if (existing) return existing;

  const now = Date.now();
  const res = db.prepare(
    "INSERT INTO stickers (hash, url, tags, note, source_chat, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(hash, cleanUrl, String(tags || ""), String(note || ""), String(sourceChat || ""), now);
  return db.prepare("SELECT * FROM stickers WHERE id = ?").get(Number(res.lastInsertRowid));
}

export function listStickers(tagQuery = "", limit = 80) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 80));
  const clean = String(tagQuery || "").trim().toLowerCase();

  const builtins = loadBuiltinStickers().filter((b) => {
    if (!clean) return true;
    return b.name.toLowerCase().includes(clean) || b.tags.toLowerCase().includes(clean);
  });

  return builtins.slice(0, safeLimit);
}

export function pickStickerByTag(rawTag) {
  const tag = String(rawTag || "").trim();
  if (!tag) return null;

  const builtins = loadBuiltinStickers();
  // 1. Exact built-in codeword match (e.g. "满地打滚")
  const exact = builtins.find((b) => b.name === tag);
  if (exact) return exact;

  // 2. Semantic alias match (e.g. "开心", "委屈", "傲娇")
  const aliasTargets = SEMANTIC_ALIASES[tag];
  if (Array.isArray(aliasTargets) && aliasTargets.length > 0) {
    const candidates = builtins.filter((b) => aliasTargets.includes(b.name));
    if (candidates.length > 0) {
      return candidates[Math.floor(Math.random() * candidates.length)];
    }
  }

  // 3. Substring match on built-in name/keywords/category
  const list = listStickers(tag, 30);
  if (list.length > 0) {
    return list[Math.floor(Math.random() * list.length)];
  }

  // 4. Fuzzy alias match (e.g. "很好奇" -> "好奇", "有点委屈" -> "委屈")
  const matchedAliasTargets = [];
  for (const [key, targets] of Object.entries(SEMANTIC_ALIASES)) {
    if (tag.includes(key) || (tag.length >= 2 && key.includes(tag))) {
      matchedAliasTargets.push(...targets);
    }
  }
  if (matchedAliasTargets.length > 0) {
    const uniqueTargets = new Set(matchedAliasTargets);
    const candidates = builtins.filter((b) => uniqueTargets.has(b.name));
    if (candidates.length > 0) {
      return candidates[Math.floor(Math.random() * candidates.length)];
    }
  }
  return null;
}

export function hasExactStickerCodeword(name) {
  const clean = String(name || "").trim();
  if (!clean) return false;
  if (SEMANTIC_ALIASES[clean]) return true;
  return loadBuiltinStickers().some((b) => b.name === clean);
}

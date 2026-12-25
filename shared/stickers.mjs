import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDataDir, loadConfig } from "./config.mjs";
import { sanitizeSingleLine } from "./md-to-plain.mjs";
import { getDb } from "./memory.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_STICKERS_DIR = path.resolve(__dirname, "..", "assets", "stickers");

const SEMANTIC_ALIASES = {
  开心: ["元气招手", "闭眼大笑", "咧嘴露齿", "幸福被宠", "满地打滚", "欢庆派对", "猫娘双赞好耶", "猫娘拉礼花庆祝", "猫娘挥棒疯狂打Call", "猫耳眨眼比耶", "测试全绿通过", "哈哈哈", "好耶", "恭喜呀", "感叹号-惊喜", "来啦", "欢迎呀", "哇比耶", "快乐喝奶茶", "最喜欢你了"],
  笑: ["闭眼大笑", "咧嘴露齿", "满地打滚", "汗颜苦笑", "捂嘴噗嗤", "猫娘叉腰嚣张笑", "猫娘掩嘴狡黠坏笑", "猫娘摊手无奈笑", "哈哈哈", "省略号-强颜欢笑", "嘿嘿坏笑", "哇比耶"],
  偷笑: ["捂嘴噗嗤", "歪嘴坏笑", "单眼眨眼", "猫娘掩嘴狡黠坏笑", "猫耳眨眼比耶", "嘿嘿坏笑"],
  卖萌: ["调皮吐舌", "双眼爱心", "飞吻比心", "单眼眨眼", "软萌委屈", "薄荷猫耳伸肉垫", "猫娘享受摸摸头", "猫娘抱尾害羞看", "猫耳眨眼比耶", "哈基米？喵？", "北美大豆包 · 哈基米表情版", "比心", "抱抱", "想你啦", "给你比心", "哇比耶", "喜欢抱心", "害羞躲被子"],
  傲娇: ["傲娇喷气", "歪嘴坏笑", "单眼眨眼", "猫娘鼓脸傲娇哼", "猫娘抱尾害羞看", "气鼓鼓", "随你呀", "算了吧", "短句-行吧", "短句-当我没说", "短句-撤回", "短句-你继续", "哼傲娇", "害羞躲被子", "脸红害羞"],
  委屈: ["软萌委屈", "含泪微笑", "垂头丧气", "猫娘咬手帕委屈", "猫娘乖巧跪坐道歉", "省略号-委屈沉默", "呜呜呜", "救救我", "对不起", "呜呜委屈哭", "呜呜大哭", "唉趴桌"],
  哭: ["崩溃大哭", "含泪微笑", "痛苦抓狂", "猫娘趴地大哭", "猫娘咬手帕委屈", "呜呜呜", "呜呜大哭", "呜呜委屈哭"],
  生气: ["红脸暴怒", "傲娇喷气", "嘴巴贴乱码", "哈气警告！炸毛了", "猫娘抓狂敲键盘", "猫娘鼓脸傲娇哼", "猫娘狂记小本本", "气鼓鼓", "哈——！", "感叹号-吓到炸毛", "生气了", "生气炸毛", "哼傲娇"],
  无语: ["面瘫无语", "大翻白眼", "汗颜苦笑", "斜嘴角纠结", "猫娘捂脸没眼看", "猫娘死鱼眼嫌弃", "无语了", "省略号-无语凝视", "省略号-静静看着你", "省略号-装没看见", "短句-哦", "短句-行吧", "短句-你继续", "无语省略号", "唉趴桌"],
  疑惑: ["深度思考", "单边挑眉", "单片眼镜", "猫娘歪头满脸问号", "猫娘拿放大镜查Bug", "啥情况", "不知道", "疑问-没听懂", "疑问-你认真的", "疑问-你有问题", "疑问-我吗", "疑问-没跟上", "疑问-满头问号", "疑问-怀疑", "疑问-你再说一遍", "哈基米？喵？", "短句-啊", "疑惑问号", "嗯思考", "嗯疑惑"],
  好奇: ["双眼放星", "单边挑眉", "单片眼镜", "深度思考", "指缝偷看", "猫娘歪头满脸问号", "猫娘扒边暗中观察", "猫娘拿放大镜查Bug", "啥情况", "疑问-满头问号", "哈基米？喵？", "在吗", "疑惑问号", "嗯疑惑", "偷看", "暗中偷看"],
  思考: ["深度思考", "单片眼镜", "脑洞大开", "猫娘CPU烧干思考", "猫娘拿放大镜查Bug", "让我再想想…", "我反思一下…", "省略号-脑内加载", "降智中", "短句-嗯", "嗯思考", "嗯疑惑"],
  震惊: ["震惊呆滞", "目瞪口呆", "惊恐倒吸凉气", "脑洞大开", "猫娘石化触电震惊", "猫娘脑洞宇宙爆炸", "？！及其！？", "吓一跳", "感叹号-吓到炸毛", "感叹号-突然发现", "感叹号-恍然大悟", "感叹号-警觉", "感叹号-突然想起来", "短句-啊", "震惊问叹", "震惊感叹"],
  害怕: ["惊恐倒吸凉气", "震惊呆滞", "左右狂晃", "猫娘石化触电震惊", "猫娘抱头汗流浃背", "吓一跳", "救救我", "感叹号-吓到炸毛", "感叹号-警觉", "震惊问叹", "震惊感叹"],
  慌: ["惊恐倒吸凉气", "左右狂晃", "汗颜苦笑", "猫娘抱头汗流浃背", "猫娘抓狂敲键盘", "救救我", "等我下", "短句-等一下", "短句-撤回", "震惊感叹"],
  期待: ["双眼放星", "双眼爱心", "元气招手", "猫娘星星眼崇拜", "猫娘挥棒疯狂打Call", "猫娘捧心发射", "拜托啦", "感叹号-惊喜", "哇比耶", "加油打Call"],
  喜欢: ["双眼爱心", "飞吻比心", "幸福被宠", "猫娘捧心发射", "猫娘星星眼崇拜", "猫娘害羞献花", "猫娘享受摸摸头", "比心", "抱抱", "想你啦", "谢谢你", "给你比心", "最喜欢你了", "喜欢抱心"],
  贴贴: ["幸福被宠", "张臂求抱", "飞吻比心", "猫娘享受摸摸头", "猫娘张手求抱抱", "薄荷猫耳伸肉垫", "抱抱", "想你啦", "最喜欢你了", "喜欢抱心"],
  抱抱: ["张臂求抱", "幸福被宠", "软萌委屈", "猫娘张手求抱抱", "猫娘享受摸摸头", "抱抱", "最喜欢你了", "喜欢抱心"],
  害羞: ["双颊爆红", "幸福被宠", "飞吻比心", "指缝偷看", "猫娘抱尾害羞看", "猫娘害羞献花", "害羞啦", "省略号-欲言又止", "害羞捂嘴", "害羞躲被子", "脸红害羞"],
  得意: ["从容装酷", "歪嘴坏笑", "咧嘴露齿", "傲娇喷气", "猫娘叉腰嚣张笑", "猫娘墨镜抱胸酷笑", "猫娘推墨镜耍帅", "猫娘披风战神气场", "放心本喵极其靠谱", "猫娘比OK稳了", "极其极其极其…", "香蕉模式启动！", "吉米启动！", "切换Gemini模式", "搞定啦", "帅墨镜", "耍帅墨镜", "嘿嘿坏笑"],
  酷: ["从容装酷", "极客学霸", "极光孪星", "猫娘墨镜抱胸酷笑", "猫娘推墨镜耍帅", "猫娘披风战神气场", "猫娘摇高脚杯致敬", "猫娘淡定喝咖啡", "切换Gemini模式", "吉米启动！", "帅墨镜", "耍帅墨镜"],
  嘲讽: ["歪嘴坏笑", "大翻白眼", "从容装酷", "猫娘死鱼眼嫌弃", "猫娘掩嘴狡黠坏笑", "猫娘叉腰嚣张笑", "疑问-你认真的", "疑问-你有问题", "嘿嘿坏笑"],
  尴尬: ["汗颜苦笑", "虚线隐身", "融化一滩", "双颊爆红", "龇牙咧嘴", "猫娘抱头汗流浃背", "猫娘捂脸没眼看", "省略号-尴尬", "省略号-强颜欢笑", "省略号-欲言又止", "短句-当我没说", "短句-撤回", "无语省略号"],
  社死: ["虚线隐身", "融化一滩", "双颊爆红", "汗颜苦笑", "猫娘抱头汗流浃背", "猫娘彻底燃尽融化", "省略号-尴尬", "短句-撤回", "害羞躲被子", "脸红害羞"],
  偷看: ["指缝偷看", "单片眼镜", "大胡子假面", "猫娘扒边暗中观察", "省略号-静静看着你", "省略号-装没看见", "偷看", "暗中偷看"],
  吃瓜: ["指缝偷看", "单片眼镜", "捂嘴噗嗤", "猫娘前排快乐吃瓜", "猫娘扒边暗中观察", "吃瓜中", "短句-你继续", "偷看", "暗中偷看", "喝奶茶", "快乐喝奶茶"],
  嘘: ["食指抵唇", "指缝偷看", "猫娘扒边暗中观察", "省略号-装没看见", "偷看", "暗中偷看"],
  馋: ["流口水", "双眼放星", "猫娘吸奶茶回血", "猫娘大厨端菜交付", "干饭啦", "饿扁了", "喝奶茶", "快乐喝奶茶"],
  饿: ["流口水", "垂头丧气", "融化一滩", "饿扁了", "干饭啦", "喝口水", "猫娘吸奶茶回血", "喝奶茶", "快乐喝奶茶"],
  早安: ["元气招手", "天使纯良", "大打哈欠", "早呀", "你好呀", "开工啦", "吉米启动！", "你好"],
  晚安: ["休眠待机", "大打哈欠", "幸福被宠", "猫娘抱星星晚安", "晚安", "拜拜", "路上小心", "晚安睡觉", "晚安好梦"],
  早晚安: ["元气招手", "休眠待机", "大打哈欠", "早呀", "晚安", "猫娘抱星星晚安", "你好", "晚安睡觉", "晚安好梦"],
  打招呼: ["元气招手", "礼貌微笑", "薄荷猫耳伸肉垫", "早呀", "你好呀", "在吗", "来啦", "欢迎呀", "拜拜", "路上小心", "哈基米？喵？", "你好", "哇比耶"],
  困: ["休眠待机", "大打哈欠", "融化一滩", "猫娘抱星星晚安", "好困呀", "躺平了", "摸鱼中", "降智中", "晚安睡觉", "晚安好梦", "累了趴桌"],
  累: ["融化一滩", "长叹一口气", "休眠待机", "垂头丧气", "猫娘彻底燃尽融化", "猫娘CPU烧干思考", "猫娘吸奶茶回血", "躺平了", "好困呀", "辛苦啦", "下班啦", "喝口水", "累了趴桌", "唉趴桌", "喝奶茶"],
  摆烂: ["融化一滩", "休眠待机", "上下颠倒", "长叹一口气", "猫娘彻底燃尽融化", "躺平了", "摸鱼中", "算了吧", "随你呀", "降智中", "累了趴桌", "唉趴桌"],
  叹气: ["长叹一口气", "斜嘴角纠结", "汗颜苦笑", "猫娘摊手无奈笑", "猫娘捂脸没眼看", "算了吧", "无语了", "唉趴桌", "累了趴桌"],
  无奈: ["汗颜苦笑", "长叹一口气", "面瘫无语", "上下颠倒", "猫娘摊手无奈笑", "猫娘捂脸没眼看", "省略号-强颜欢笑", "算了吧", "行吧", "短句-行吧", "没关系", "唉趴桌", "无语省略号"],
  晕: ["蚊香眼", "微醺恍惚", "上下颠倒", "猫娘CPU烧干思考", "降智中", "疑问-没跟上", "省略号-脑内加载", "累了趴桌"],
  懵: ["蚊香眼", "目瞪口呆", "单边挑眉", "猫娘歪头满脸问号", "猫娘石化触电震惊", "啥情况", "不知道", "疑问-没听懂", "疑问-我吗", "降智中", "疑惑问号", "震惊问叹"],
  发癫: ["大小眼发癫", "调皮吐舌", "满地打滚", "左右狂晃", "猫娘抓狂敲键盘", "猫娘脑洞宇宙爆炸", "极其极其极其…", "？！及其！？", "香蕉模式启动！", "哈——！", "北美大豆包 · 哈基米表情版", "加油打Call"],
  庆祝: ["欢庆派对", "双眼放星", "满地打滚", "猫娘拉礼花庆祝", "猫娘双赞好耶", "猫娘摇高脚杯致敬", "测试全绿通过", "恭喜呀", "好耶", "哇比耶", "加油打Call"],
  好耶: ["欢庆派对", "元气招手", "双眼放星", "闭眼大笑", "猫娘双赞好耶", "猫娘拉礼花庆祝", "猫娘挥棒疯狂打Call", "测试全绿通过", "好耶", "搞定啦", "下班啦", "哇比耶", "加油元气"],
  赞: ["双眼放星", "举手敬礼", "欢庆派对", "猫娘双赞好耶", "猫娘比OK稳了", "猫娘挥棒疯狂打Call", "你说得太对了！", "稳稳接住AI文学", "放心本喵极其靠谱", "哇比耶"],
  敬礼: ["举手敬礼", "上下点头", "猫娘敬礼保证完成", "猫娘摇高脚杯致敬", "收到", "没问题", "好哒"],
  收到: ["举手敬礼", "上下点头", "猫娘敬礼保证完成", "猫娘比OK稳了", "收到", "好哒", "懂了", "没问题", "马上来"],
  点头: ["上下点头", "礼貌微笑", "你说得太对了！", "好哒", "懂了", "没问题", "短句-嗯", "短句-哦"],
  摇头: ["摇头摇手", "傲娇喷气", "不可以", "不知道", "算了吧", "哼傲娇"],
  拒绝: ["摇头摇手", "面瘫无语", "傲娇喷气", "不可以", "算了吧", "省略号-装没看见", "哼傲娇"],
  嫌弃: ["大翻白眼", "恶心反胃", "面瘫无语", "猫娘死鱼眼嫌弃", "猫娘捂脸没眼看", "无语了", "省略号-无语凝视", "无语省略号", "哼傲娇"],
  热: ["热到融化", "融化一滩", "猫娘彻底燃尽融化", "喝奶茶"],
  冷: ["冷到结冰", "猫娘石化触电震惊"],
  聪明: ["极客学霸", "脑洞大开", "单片眼镜", "猫娘敲黑板指正", "猫娘抓到Bug啦", "猫娘狂飙敲代码", "猫娘大厨端菜交付", "放心本喵极其靠谱", "稳稳接住AI文学", "感叹号-恍然大悟", "帅墨镜"],
  心虚: ["皮诺曹长鼻", "指缝偷看", "汗颜苦笑", "猫娘乖巧跪坐道歉", "我反思一下…", "省略号-装没看见", "省略号-欲言又止", "短句-当我没说", "短句-撤回", "害羞躲被子"],
  受伤: ["负伤病号", "软萌委屈", "痛苦抓狂", "猫娘彻底燃尽融化", "猫娘咬手帕委屈", "救救我", "呜呜委屈哭"],
  有钱: ["见钱眼开", "双眼放星", "猫娘摇高脚杯致敬", "猫娘推墨镜耍帅", "耍帅墨镜"],
  道歉: ["猫娘乖巧跪坐道歉", "汗颜苦笑", "软萌委屈", "对不起", "我反思一下…", "拜托啦", "呜呜委屈哭"],
  感谢: ["幸福被宠", "飞吻比心", "猫娘害羞献花", "猫娘摇高脚杯致敬", "谢谢你", "辛苦啦", "比心", "给你比心", "最喜欢你了"],
  加油: ["元气招手", "猫娘挥棒疯狂打Call", "猫娘披风战神气场", "加油呀", "开工啦", "吉米启动！", "加油打Call", "加油元气"],
  工作: ["猫娘狂飙敲代码", "猫娘抓到Bug啦", "猫娘拿放大镜查Bug", "猫娘敲黑板指正", "猫娘大厨端菜交付", "猫娘淡定喝咖啡", "测试全绿通过", "在忙呢", "开工啦", "搞定啦", "下班啦", "摸鱼中", "等我下", "马上来", "累了趴桌"],
  记仇: ["猫娘狂记小本本", "傲娇喷气", "歪嘴坏笑", "哈气警告！炸毛了", "生气炸毛", "哼傲娇"],
  再见: ["拜拜", "路上小心", "晚安", "猫娘抱星星晚安", "下班啦", "晚安睡觉", "晚安好梦"],
};

let cachedBuiltin = null;
let cachedReverseAliasMap = null;

function getReverseAliasMap() {
  if (cachedReverseAliasMap) return cachedReverseAliasMap;
  const map = new Map();
  for (const [alias, targets] of Object.entries(SEMANTIC_ALIASES)) {
    if (!Array.isArray(targets)) continue;
    for (const target of targets) {
      if (!map.has(target)) map.set(target, []);
      map.get(target).push(alias);
    }
  }
  cachedReverseAliasMap = map;
  return map;
}

export function getStickerSemanticTags(sticker) {
  if (!sticker) return [];
  if (sticker.source === "custom") {
    return [...new Set(String(sticker.tags || "").split(/[\s,，、]+/).map((t) => t.trim()).filter(Boolean))];
  }
  const rev = getReverseAliasMap();
  return [...(rev.get(sticker.name) || [])];
}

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
  if (existing) {
    const cleanNewTags = String(tags || "").trim();
    if (cleanNewTags) {
      const merged = [...new Set(`${existing.tags || ""} ${cleanNewTags}`.split(/\s+/).filter(Boolean))].join(" ");
      db.prepare("UPDATE stickers SET tags = ?, note = COALESCE(NULLIF(?, ''), note) WHERE id = ?")
        .run(merged, String(note || ""), existing.id);
      return db.prepare("SELECT * FROM stickers WHERE id = ?").get(existing.id);
    }
    return existing;
  }

  const now = Date.now();
  const res = db.prepare(
    "INSERT INTO stickers (hash, url, tags, note, source_chat, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(hash, cleanUrl, String(tags || ""), String(note || ""), String(sourceChat || ""), now);
  return db.prepare("SELECT * FROM stickers WHERE id = ?").get(Number(res.lastInsertRowid));
}

function guessImageExt(contentType = "", rawUrl = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("png")) return ".png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  const m = String(rawUrl || "").match(/\.(png|jpe?g|gif|webp)(?:[?#]|$)/i);
  return m ? `.${m[1].toLowerCase().replace("jpeg", "jpg")}` : ".png";
}

export async function stealStickerFromUrl({ url, tags = "", note = "", sourceChat = "" }) {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) throw new Error("Sticker url is required");
  const cleanTags = sanitizeSingleLine(String(tags || "").trim(), 120);
  let buf;
  let ext = ".png";

  if (/^file:\/\//i.test(cleanUrl)) {
    const localPath = fileURLToPath(cleanUrl);
    buf = fs.readFileSync(localPath);
    ext = guessImageExt("", localPath);
  } else if (!/^https?:\/\//i.test(cleanUrl) && fs.existsSync(cleanUrl)) {
    buf = fs.readFileSync(cleanUrl);
    ext = guessImageExt("", cleanUrl);
  } else {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(cleanUrl, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      ext = guessImageExt(res.headers.get("content-type") || "", cleanUrl);
      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength === 0) throw new Error("Empty image response");
      if (arrBuf.byteLength > 8 * 1024 * 1024) throw new Error("Image too large (>8MB)");
      buf = Buffer.from(arrBuf);
    } finally {
      clearTimeout(timer);
    }
  }

  const hash = crypto.createHash("md5").update(buf).digest("hex");
  const dir = getStickersDir();
  const filePath = path.join(dir, `${hash}${ext}`);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, buf);
  }
  const fileUrl = pathToFileURL(filePath).href;
  const db = getDb();
  const existing = db.prepare("SELECT * FROM stickers WHERE hash = ?").get(hash);
  if (existing) {
    const merged = [...new Set(`${existing.tags || ""} ${cleanTags}`.split(/\s+/).filter(Boolean))].join(" ");
    db.prepare("UPDATE stickers SET url = ?, tags = ?, note = COALESCE(NULLIF(?, ''), note) WHERE id = ?")
      .run(fileUrl, merged, String(note || ""), existing.id);
    return { ...db.prepare("SELECT * FROM stickers WHERE id = ?").get(existing.id), existed: true, filePath };
  }
  const now = Date.now();
  const res = db.prepare(
    "INSERT INTO stickers (hash, url, tags, note, source_chat, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(hash, fileUrl, cleanTags, String(note || `自定义表情 ${cleanTags}`), String(sourceChat || ""), now);
  return { ...db.prepare("SELECT * FROM stickers WHERE id = ?").get(Number(res.lastInsertRowid)), existed: false, filePath };
}

export function listCustomStickers(tagQuery = "", limit = 80) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 80));
  const clean = String(tagQuery || "").trim().toLowerCase();
  const rows = db.prepare("SELECT id, hash, url, tags, note, source_chat, created_at FROM stickers ORDER BY id DESC LIMIT 300").all();
  const filtered = rows
    .filter((r) => {
      if (!r.url) return false;
      if (r.url.startsWith("file://")) {
        try {
          if (!fs.existsSync(fileURLToPath(r.url))) return false;
        } catch {}
      }
      if (!clean) return true;
      return String(r.tags || "").toLowerCase().includes(clean) || String(r.note || "").toLowerCase().includes(clean);
    })
    .map((r) => ({
      id: `custom:${r.id}`,
      name: String(r.tags || "").split(/\s+/)[0] || `custom_${r.id}`,
      emoji: "",
      pack: "custom",
      tags: String(r.tags || ""),
      note: String(r.note || ""),
      url: r.url,
      source: "custom",
    }));
  return filtered.slice(0, safeLimit);
}

export function summarizeCustomStickerTags() {
  const customs = listCustomStickers("", 300);
  const counts = new Map();
  for (const s of customs) {
    const tokens = String(s.tags || "").split(/[\s,，、]+/).map((t) => t.trim()).filter(Boolean);
    for (const tok of tokens) {
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
  }
  const tags = [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN"));
  return { total: customs.length, tags };
}

export function listAvailableStickerTags() {
  const builtinTags = Object.keys(SEMANTIC_ALIASES);
  const { tags: customTags } = summarizeCustomStickerTags();
  const extraCustom = customTags
    .map((t) => t.tag)
    .filter((t) => !SEMANTIC_ALIASES[t]);
  return { builtinTags, extraCustom };
}

export function listStickers(tagQuery = "", limit = 80) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 80));
  const clean = String(tagQuery || "").trim().toLowerCase();

  const customs = listCustomStickers(clean, safeLimit).map((c) => ({
    ...c,
    matchedTags: getStickerSemanticTags(c),
  }));
  const builtins = loadBuiltinStickers()
    .map((b) => ({
      ...b,
      matchedTags: getStickerSemanticTags(b),
    }))
    .filter((b) => {
      if (!clean) return true;
      return b.name.toLowerCase().includes(clean)
        || b.tags.toLowerCase().includes(clean)
        || b.matchedTags.some((t) => t.toLowerCase().includes(clean));
    });

  return [...customs, ...builtins].slice(0, safeLimit);
}

export function pickStickerByTag(rawTag) {
  const tag = String(rawTag || "").trim();
  if (!tag) return null;
  const tagLower = tag.toLowerCase();

  const customMatches = listCustomStickers(tag, 50);
  const builtins = loadBuiltinStickers();
  const aliasTargets = SEMANTIC_ALIASES[tag];
  const aliasSet = Array.isArray(aliasTargets) && aliasTargets.length > 0 ? new Set(aliasTargets) : null;

  // 1. Combined pool: custom matches + exact built-in + semantic aliases + substring name matches across all packs
  const exactBuiltins = builtins.filter((b) => b.name === tag);
  const aliasBuiltins = aliasSet ? builtins.filter((b) => aliasSet.has(b.name)) : [];
  const substrBuiltins = builtins.filter(
    (b) => b.name.toLowerCase().includes(tagLower) || b.tags.toLowerCase().includes(tagLower),
  );

  const dedupByUrl = (arr) => {
    const seen = new Set();
    return arr.filter((item) => {
      if (!item?.url || seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    });
  };
  const customPool = dedupByUrl(customMatches);
  const builtinPool = dedupByUrl([...exactBuiltins, ...aliasBuiltins, ...substrBuiltins]);

  // 1. Honor customStickerPriority (0..100) when both custom & built-in pools match
  if (customPool.length > 0 && builtinPool.length > 0) {
    const cfg = loadConfig();
    const rawPri = Number(cfg?.customStickerPriority);
    const customPri = Number.isFinite(rawPri) ? Math.max(0, Math.min(100, rawPri)) : 65;
    const chosenPool = Math.random() * 100 < customPri ? customPool : builtinPool;
    return chosenPool[Math.floor(Math.random() * chosenPool.length)];
  }
  if (customPool.length > 0) {
    return customPool[Math.floor(Math.random() * customPool.length)];
  }
  if (builtinPool.length > 0) {
    return builtinPool[Math.floor(Math.random() * builtinPool.length)];
  }

  // 2. Fuzzy alias match (e.g. "很好奇" -> "好奇", "有点委屈" -> "委屈")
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

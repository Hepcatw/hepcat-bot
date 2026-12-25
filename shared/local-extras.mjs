// Zero-main-LLM-token utilities:
// 1. Free Open-Meteo weather forecast (no API key needed)
// 2. Local rule-based owner thinking-tier router (zero external model calls)

const WEATHER_CODE_ZH = {
  0: "晴朗 ☀️",
  1: "大部晴朗 🌤️",
  2: "多云 ⛅",
  3: "阴天 ☁️",
  45: "有雾 🌫️",
  48: "冻雾 🌫️",
  51: "毛毛雨 🌦️",
  53: "小雨 🌦️",
  55: "中雨 🌧️",
  61: "小雨 🌧️",
  63: "中雨 🌧️",
  65: "大雨 🌧️",
  71: "小雪 ❄️",
  73: "中雪 ❄️",
  75: "大雪 ❄️",
  80: "阵雨 🌦️",
  81: "中阵雨 🌧️",
  82: "强阵雨 ⛈️",
  95: "雷阵雨 ⛈️",
  96: "雷阵雨伴冰雹 ⛈️",
  99: "强雷暴 ⛈️",
};

const cityGeoCache = new Map();
const MAX_CITY_GEO_CACHE = 200;

export async function fetchOpenMeteoWeather(cityName = "北京") {
  const city = String(cityName || "北京").trim() || "北京";
  let geo = cityGeoCache.get(city);
  if (!geo) {
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(geoUrl, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`Geocoding HTTP ${res.status}`);
      const data = await res.json();
      const first = data?.results?.[0];
      if (!first) throw new Error(`找不到城市：${city}`);
      geo = {
        name: first.name || city,
        admin: first.admin1 || "",
        lat: first.latitude,
        lon: first.longitude,
      };
      if (cityGeoCache.size >= MAX_CITY_GEO_CACHE) {
        const oldestKey = cityGeoCache.keys().next().value;
        if (oldestKey !== undefined) cityGeoCache.delete(oldestKey);
      }
      cityGeoCache.set(city, geo);
    } finally {
      clearTimeout(timer);
    }
  }

  const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FShanghai&forecast_days=1`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(wUrl, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`Weather HTTP ${res.status}`);
    const w = await res.json();
    const cur = w?.current || {};
    const daily = w?.daily || {};
    const curDesc = WEATHER_CODE_ZH[cur.weather_code] || "多云";
    const dayDesc = WEATHER_CODE_ZH[daily.weather_code?.[0]] || curDesc;
    const tMin = Math.round(Number(daily.temperature_2m_min?.[0] ?? cur.temperature_2m ?? 0));
    const tMax = Math.round(Number(daily.temperature_2m_max?.[0] ?? cur.temperature_2m ?? 0));
    const tNow = Math.round(Number(cur.temperature_2m ?? tMax));
    const rainProb = Number(daily.precipitation_probability_max?.[0] ?? 0);

    const tip = rainProb >= 50
      ? "今天可能会下雨，出门记得带伞喵！"
      : tMax >= 32
        ? "外面热成铁板烧了，记得多喝水防晒喵！"
        : tMin <= 5
          ? "外面挺冷的，多穿点别冻成冰棍喵！"
          : "天气还不错，适合摸鱼（不是）喵~";

    return {
      ok: true,
      city: geo.name,
      summary: `${geo.name}今日天气：${dayDesc}，${tMin}~${tMax}°C（当前 ${tNow}°C），降水概率 ${rainProb}%。${tip}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

const HARD_TECH_FILE_RE = /(?:```|\/(?:opt|root|etc|mnt|var|usr|home|tmp|data|sdcard)\/[^\s]+|\b[\w.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|sh|json|sql|ya?ml|toml|conf|ini|go|rs|java|cpp|c|h|md|css|html|vue|svelte|log)\b)/i;
const HARD_TECH_ACTION_RE = /(?:(?:写|改|修|重构|优化|审查|评审|排查|调试|分析|设计|实现|加个|加上|新增|删掉|移除|检查|补上|重写).{0,8}(?:代码|脚本|函数|接口|插件|网关|路由|配置|bug|报错|错误|异常|日志|逻辑|方案|功能|命令|架构|内存|sql|数据库|正则|提示词|钩子|hook|acp|api)|(?:查|看|翻).{0,6}(?:日志|报错|源码|代码|进程|端口|内存|配置|堆栈|trace)|(?:推|push|同步|发).{0,6}(?:github|release|tag|仓库|git)|(?:高档位|切(?:成|到|换)?\s*high|开(?:成|到)?\s*high|深度思考|仔细想想|认真分析)|\b(?:git\s+(?:push|pull|commit|diff|status|merge|rebase)|npm\s+|pnpm\s+|node\s+|systemctl|docker|phonectl|curl\s+-|grep\s+-|traceback|stack\s*trace|failed_precondition|econnrefused|syntaxerror|typeerror|referenceerror)\b)/i;
const PURE_DRAW_RE = /^(?:帮我|给我|请|再)?画(?:一张|个|幅|一下|点)?/i;
const PURE_CHAT_SHORT_RE = /^(?:早|早安|早上好|晚安|午安|睡了|睡觉|摸摸|贴贴|抱抱|蹭蹭|亲亲|拍拍|揉揉|哈哈+|嘿嘿+|嘻嘻+|呜呜+|啊啊+|嗯+|哦+|好耶|收到|好哒|好的|猪|笨蛋|小笨猫|猫猫|小基米|在吗|在不在|来啦|来了|唉|哎|无语|笑死|草|离谱|何意味|牛逼|nb|666|ok|okay|nice|good|bye|拜拜|撒花|辛苦了|谢啦|谢谢|谢谢喵|爱你|么么哒)$/i;
const CONTINUATION_HINT_RE = /(?:开搞|开干|动手|改吧|写吧|修吧|继续|接着|试试|试一下|看看|咋回事|怎么回事|为什么|怎么改|怎么弄|行吧|可以|走起|安排|搞起|推吧|重启|测一下|跑一下)/i;

const EXPLICIT_TIER_QUERY_EXCLUDE_RE = /(?:没生效|怎么没|为啥没|为什么没|是不是没|无效|失败|报错|为什么不能|能不能|怎么切|咋切|如何切|会掉缓存|吗[？?]*$)/i;
const EXPLICIT_TIER_NEGATE_RE = /(?:不要|别|不用|无需|禁止)\s*(?:再)?\s*(?:切|换|开|调|改|用)(?:成|到|换(?:成|到)?)?\s*(?:x-?high|high|medium|med|low|超高|极高|高|中|低)/i;
const EXPLICIT_TIER_EN_RE = /(?:切(?:成|到|换(?:成|到)?)?|换(?:成|到)?|开(?:成|到)?|调(?:成|到)?|改(?:成|到)?|用)\s*(?:成|到)?\s*(x-?high|high|medium|med|low)(?![a-z0-9])/i;
const EXPLICIT_TIER_ZH_RE = /(?:切(?:成|到|换(?:成|到)?)?|换(?:成|到)?|开(?:成|到)?|调(?:成|到)?|改(?:成|到)?|用)\s*(?:成|到)?\s*(超高|极高|高|中|低)\s*(?:档(?:位)?|思考)/;

function normalizeTierValue(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "xhigh" || s === "x-high" || s === "超高" || s === "极高") return "xhigh";
  if (s === "high" || s === "med" || s === "medium" || s === "low") {
    return s === "med" ? "medium" : s;
  }
  if (s === "高") return "high";
  if (s === "中") return "medium";
  if (s === "低") return "low";
  return "";
}

export function detectExplicitTierDirective(text) {
  const clean = stripPlaceholdersForRoute(text)
    .replace(/[“”"'`][^“”"'`]{0,30}[”"'`]/g, " ")
    .trim();
  if (!clean) return "";
  if (EXPLICIT_TIER_QUERY_EXCLUDE_RE.test(clean) || EXPLICIT_TIER_NEGATE_RE.test(clean)) return "";
  const enMatch = clean.match(EXPLICIT_TIER_EN_RE);
  if (enMatch) return normalizeTierValue(enMatch[1]);
  const zhMatch = clean.match(EXPLICIT_TIER_ZH_RE);
  if (zhMatch) return normalizeTierValue(zhMatch[1]);
  return "";
}

function stripPlaceholdersForRoute(text) {
  return String(text || "")
    .replace(/\[(?:图片|语音|视频|文件|表情|商城表情|动画表情|戳一戳)(?::[^\]]*)?\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function classifyThinkingTier(
  {
    userText = "",
    quotedText = "",
    recentContext = "",
    isPoke = false,
    hasImages = false,
    isWorkMode = false,
    prevTier = "",
  } = {},
  cfg = {},
) {
  const startedAt = Date.now();
  const cleanUser = stripPlaceholdersForRoute(userText);
  const cleanQuoted = stripPlaceholdersForRoute(quotedText);
  const combinedForTech = cleanQuoted ? `${cleanUser}\n${cleanQuoted}` : cleanUser;
  const fallbackTier = isWorkMode ? "medium" : "low";

  // 0. Pure poke fast-path (0ms, 0 token)
  if (isPoke) {
    return { tier: "low", source: "rule:poke", reason: "poke", elapsedMs: Date.now() - startedAt };
  }

  // 0.5. Explicit user-named tier directive (e.g. "切成xhigh档位想想")
  const explicitTier = detectExplicitTierDirective(cleanUser);
  if (explicitTier) {
    return { tier: explicitTier, source: "rule:explicit_tier", reason: "user_named_tier", elapsedMs: Date.now() - startedAt };
  }

  // 1. Explicit hard-tech / coding / debugging fast-path (0ms, 0 token)
  const cleanUserNoUrls = cleanUser.replace(/https?:\/\/\S+/gi, " ");
  const cleanQuotedNoUrls = cleanQuoted.replace(/https?:\/\/\S+/gi, " ");
  if (HARD_TECH_FILE_RE.test(cleanUserNoUrls) || HARD_TECH_ACTION_RE.test(cleanUser)) {
    return { tier: "high", source: "rule:hard_tech", reason: "code_or_ops_keyword", elapsedMs: Date.now() - startedAt };
  }
  if (cleanQuoted && (HARD_TECH_FILE_RE.test(cleanQuotedNoUrls) || HARD_TECH_ACTION_RE.test(cleanQuoted)) && CONTINUATION_HINT_RE.test(cleanUser)) {
    return { tier: "high", source: "rule:quoted_tech", reason: "quoted_tech_followup", elapsedMs: Date.now() - startedAt };
  }

  // 2. Strict low fast-path (0ms, 0 token): only when NOT in work mode, NOT right after high, and no quoted text
  const safeForFastLow = !isWorkMode && prevTier !== "high" && !cleanQuoted;
  if (safeForFastLow) {
    if (!cleanUser && hasImages) {
      return { tier: "low", source: "rule:image_only", reason: "image_only_casual", elapsedMs: Date.now() - startedAt };
    }
    const strippedPunct = cleanUser.replace(/[\s~～!！?？.。…·,，、'"“”‘’()（）\[\]【】<>《》\-—_]+/g, "");
    if (!strippedPunct || PURE_CHAT_SHORT_RE.test(strippedPunct)) {
      return { tier: "low", source: "rule:casual_short", reason: "casual_chatter", elapsedMs: Date.now() - startedAt };
    }
    if (PURE_DRAW_RE.test(cleanUser) && !HARD_TECH_ACTION_RE.test(combinedForTech)) {
      return { tier: "low", source: "rule:draw", reason: "draw_request", elapsedMs: Date.now() - startedAt };
    }
  }

  // 3. Local rule-only fallback (no external model calls)
  if (prevTier === "high" && CONTINUATION_HINT_RE.test(cleanUser)) {
    return { tier: "high", source: "rule:high_continuation", reason: "continue_high_task", elapsedMs: Date.now() - startedAt };
  }
  const defaultTier = prevTier === "high" || isWorkMode ? "medium" : fallbackTier;
  return {
    tier: defaultTier,
    source: "rule:default",
    reason: isWorkMode ? "work_default" : (prevTier === "high" ? "post_high_medium" : "chat_default"),
    elapsedMs: Date.now() - startedAt,
  };
}

const GROUP_DEEP_QUERY_RE = /(?:分析|总结|解释|对比|区别|原理|怎么(?:写|修|解决|实现|排查)|为什么|帮我看|帮我查|错在哪|报错|评价一下|深入)/i;

export function classifyGroupThinkingTier({
  userText = "",
  quotedText = "",
  isDirect = false,
} = {}) {
  if (!isDirect) {
    return { tier: "low", upgrade: false, reason: "group_ambient_low" };
  }
  const cleanUser = stripPlaceholdersForRoute(userText);
  const cleanQuoted = stripPlaceholdersForRoute(quotedText);
  const cleanUserNoUrls = cleanUser.replace(/https?:\/\/\S+/gi, " ");
  const cleanQuotedNoUrls = cleanQuoted.replace(/https?:\/\/\S+/gi, " ");

  if (HARD_TECH_FILE_RE.test(cleanUserNoUrls) || HARD_TECH_ACTION_RE.test(cleanUser)) {
    return { tier: "medium", upgrade: true, reason: "group_hard_tech" };
  }
  if (cleanQuoted && (HARD_TECH_FILE_RE.test(cleanQuotedNoUrls) || HARD_TECH_ACTION_RE.test(cleanQuoted)) && GROUP_DEEP_QUERY_RE.test(cleanUser)) {
    return { tier: "medium", upgrade: true, reason: "group_quoted_tech" };
  }
  if (cleanUser.length >= 160 && (/[?？]/.test(cleanUser) || GROUP_DEEP_QUERY_RE.test(cleanUser))) {
    return { tier: "medium", upgrade: true, reason: "group_long_analysis" };
  }
  return { tier: "low", upgrade: false, reason: "group_casual_low" };
}

const OWNER_TOOL_EXTRA_RE = /(?:phonectl|bilictl|截屏|手机电量|手机温度|看看手机|打开(?:微信|qq|b站|应用|app)|点一下屏幕|酒馆|sillytavern|snowluma|重启网关|拉起服务|清缓存|发\s*release|打\s*tag|改(?:一下|个)?代码|帮我(?:改|写|修|查|看|跑|装|删|推|发|部署)|read_file|\[(?:VIDEOS|AUDIOS)\s+请\s+read_file)/i;

export function needsOwnerCodingTools({
  userText = "",
  quotedText = "",
  extraContext = "",
  isPoke = false,
} = {}) {
  if (isPoke) return false;
  const cleanUser = stripPlaceholdersForRoute(userText);
  const cleanUserNoUrls = cleanUser.replace(/https?:\/\/\S+/gi, " ");
  if (HARD_TECH_FILE_RE.test(cleanUserNoUrls) || HARD_TECH_ACTION_RE.test(cleanUser) || OWNER_TOOL_EXTRA_RE.test(cleanUser)) {
    return true;
  }
  if (extraContext && /\[(?:VIDEOS|AUDIOS)\s+请\s+read_file/.test(extraContext)) {
    return true;
  }
  const cleanQuoted = stripPlaceholdersForRoute(quotedText);
  const cleanQuotedNoUrls = cleanQuoted.replace(/https?:\/\/\S+/gi, " ");
  if (cleanQuoted && (HARD_TECH_FILE_RE.test(cleanQuotedNoUrls) || HARD_TECH_ACTION_RE.test(cleanQuoted)) && CONTINUATION_HINT_RE.test(cleanUser)) {
    return true;
  }
  return false;
}

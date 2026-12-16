// Zero-main-LLM-token utilities:
// 1. Free Open-Meteo weather forecast (no API key needed)
// 2. Weekend / off-work countdown calculator
// 3. DeepSeek-powered smart group chime-in filter (reuses safetyAudit API)

import { ensureLocalAuditProxy } from "./safety-guard.mjs";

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

export function buildCountdownReport(_cfg = {}, now = new Date()) {
  const day = now.getDay(); // 0=Sun, 6=Sat
  const weekdayNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const dateStr = `${now.getMonth() + 1}月${now.getDate()}日 ${weekdayNames[day]}`;

  let weekendLine = "";
  if (day === 0 || day === 6) {
    const mon = new Date(now);
    mon.setDate(now.getDate() + (day === 6 ? 2 : 1));
    mon.setHours(9, 0, 0, 0);
    const hoursLeft = Math.max(1, Math.round((mon.getTime() - now.getTime()) / 3600000));
    weekendLine = `今天是周末啦！距离周一还剩约 ${hoursLeft} 小时，珍惜余额喵~`;
  } else {
    const daysToSat = 6 - day;
    weekendLine = daysToSat === 1
      ? "明天就是周六啦！最后坚持一天喵！"
      : `距离周末还有 ${daysToSat} 天`;
  }

  return `📅 ${dateStr}\n🏖️ ${weekendLine}`;
}

export async function buildMorningBrief(cfg = {}) {
  const lines = ["早安喵！本大小姐来播报今天的摸鱼情报啦~"];
  const city = String(cfg.morningWeatherCity || "").trim();
  if (city) {
    try {
      const w = await fetchOpenMeteoWeather(city);
      if (w?.summary) lines.push(`🌤️ ${w.summary}`);
    } catch {}
  }
  lines.push(buildCountdownReport(cfg));
  return lines.join("\n");
}

function buildChatCompletionsUrl(baseUrl) {
  const raw = String(baseUrl || "https://api.deepseek.com").trim().replace(/\/+$/, "");
  if (!raw) return "https://api.deepseek.com/chat/completions";
  if (/\/chat\/completions$/i.test(raw)) return raw;
  return `${raw}/chat/completions`;
}

function isLocalUrl(baseUrl) {
  try {
    const u = new URL(buildChatCompletionsUrl(baseUrl));
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export function isDeepSeekFilterReady(cfg = {}) {
  const apiKey = String(cfg?.safetyAuditApiKey || "").trim();
  if (apiKey) return true;
  return isLocalUrl(cfg?.safetyAuditBaseUrl);
}

const CHIME_SYSTEM_PROMPT = [
  "你是一个 QQ 群聊插话路由器。群里没人直接 @ 机器人，请你判断机器人此时自然插一句嘴是否合适。",
  "只在以下情况返回 chimeIn=true：有人聊到有趣话题/抛梗/提问求助/聊到科技AI游戏二次元/氛围活跃且适合接一句吐槽或捧场。",
  "以下情况必须返回 chimeIn=false：纯表情/水群刷屏/别人在一对一聊私事或吵架/无意义短词(如哈哈、嗯、？、1)。",
  '只输出纯 JSON：{"chimeIn": true/false, "reason": "简短理由"}',
].join("\n");

export async function shouldChimeInWithDeepSeek(messagesText, cfg = {}) {
  if (!isDeepSeekFilterReady(cfg)) {
    return { checked: false, chimeIn: true, reason: "deepseek_not_ready" };
  }
  const text = String(messagesText || "").trim();
  if (!text) return { checked: false, chimeIn: false, reason: "empty" };

  const endpoint = buildChatCompletionsUrl(cfg.safetyAuditBaseUrl);
  const apiKey = String(cfg?.safetyAuditApiKey || "").trim();
  const model = String(cfg.safetyAuditModel || "deepseek-chat").trim() || "deepseek-chat";
  const isOfficialDeepSeek = /^https:\/\/api\.deepseek\.com\b/i.test(endpoint);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const reqBody = {
    model,
    temperature: 0.1,
    max_tokens: 48,
    messages: [
      { role: "system", content: CHIME_SYSTEM_PROMPT },
      { role: "user", content: text.slice(0, 800) },
    ],
  };
  if (isOfficialDeepSeek) {
    reqBody.response_format = { type: "json_object" };
  } else {
    reqBody.reasoning_effort = "none";
  }

  const postOnce = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let data;
    try {
      data = await postOnce();
    } catch (firstErr) {
      if (isLocalUrl(cfg.safetyAuditBaseUrl) && cfg.safetyAuditAutoStartScript) {
        const started = await ensureLocalAuditProxy(cfg);
        if (started) data = await postOnce();
        else throw firstErr;
      } else {
        throw firstErr;
      }
    }
    const raw = String(data?.choices?.[0]?.message?.content || "").trim();
    const match = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : raw);
    return {
      checked: true,
      chimeIn: Boolean(parsed?.chimeIn),
      reason: String(parsed?.reason || ""),
    };
  } catch (err) {
    return { checked: false, chimeIn: false, reason: `error: ${err?.message || err}` };
  }
}

const THINKING_ROUTER_SYSTEM_PROMPT = [
  "你是主人私聊AI助手的思考档位路由器。根据最近对话、引用内容和当前消息，为本轮回复选择最合适的思考档位：",
  "- low：日常闲聊、撒娇斗嘴、开玩笑、发图吐槽、画图请求、纯情绪回应、简短寒暄、简单手机操作（如看电量/截屏）。",
  "- medium：一般技术讨论、方案对比、总结整理、多步查资料、轻度改配置或中等复杂度分析。",
  "- high：写/改代码、修bug、排障查日志、深度审查方案或代码漏洞、复杂架构设计、多文件改动、以及上一轮正在做高难技术任务时主人发的简短继续/执行指令（如“开搞”“改吧”“继续”“行”“试试看”）。",
  '只输出纯 JSON：{"tier":"low"|"medium"|"high","reason":"10字内理由"}',
].join("\n");

const HARD_TECH_FILE_RE = /(?:```|\/(?:opt|root|etc|mnt|var|usr|home|tmp|data|sdcard)\/[^\s]+|\b[\w.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|sh|json|sql|ya?ml|toml|conf|ini|go|rs|java|cpp|c|h|md|css|html|vue|svelte|log)\b)/i;
const HARD_TECH_ACTION_RE = /(?:(?:写|改|修|重构|优化|审查|评审|排查|调试|分析|设计|实现|加个|加上|新增|删掉|移除|检查|补上|重写).{0,8}(?:代码|脚本|函数|接口|插件|网关|路由|配置|bug|报错|错误|异常|日志|逻辑|方案|功能|命令|架构|内存|sql|数据库|正则|提示词|钩子|hook|acp|api)|(?:查|看|翻).{0,6}(?:日志|报错|源码|代码|进程|端口|内存|配置|堆栈|trace)|(?:推|push|同步|发).{0,6}(?:github|release|tag|仓库|git)|(?:高档位|切(?:成|到|换)?\s*high|开(?:成|到)?\s*high|深度思考|仔细想想|认真分析)|\b(?:git\s+(?:push|pull|commit|diff|status|merge|rebase)|npm\s+|pnpm\s+|node\s+|systemctl|docker|phonectl|curl\s+-|grep\s+-|traceback|stack\s*trace|failed_precondition|econnrefused|syntaxerror|typeerror|referenceerror)\b)/i;
const PURE_DRAW_RE = /^(?:帮我|给我|请|再)?画(?:一张|个|幅|一下|点)?/i;
const PURE_CHAT_SHORT_RE = /^(?:早|早安|早上好|晚安|午安|睡了|睡觉|摸摸|贴贴|抱抱|蹭蹭|亲亲|拍拍|揉揉|哈哈+|嘿嘿+|嘻嘻+|呜呜+|啊啊+|嗯+|哦+|好耶|收到|好哒|好的|猪|笨蛋|小笨猫|猫猫|小基米|在吗|在不在|来啦|来了|唉|哎|无语|笑死|草|离谱|何意味|牛逼|nb|666|ok|okay|nice|good|bye|拜拜|撒花|辛苦了|谢啦|谢谢|谢谢喵|爱你|么么哒)$/i;
const CONTINUATION_HINT_RE = /(?:开搞|开干|动手|改吧|写吧|修吧|继续|接着|试试|试一下|看看|咋回事|怎么回事|为什么|怎么改|怎么弄|行吧|可以|走起|安排|搞起|推吧|重启|测一下|跑一下)/i;

function normalizeTierValue(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "high" || s === "medium" || s === "low") return s;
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

  // 3. Ambiguous / context-dependent -> DeepSeek semantic router
  if (!isDeepSeekFilterReady(cfg)) {
    return { tier: fallbackTier, source: "fallback:no_deepseek", reason: "deepseek_not_ready", elapsedMs: Date.now() - startedAt };
  }

  const endpoint = buildChatCompletionsUrl(cfg.safetyAuditBaseUrl);
  const apiKey = String(cfg?.safetyAuditApiKey || "").trim();
  const model = String(cfg.safetyAuditModel || "deepseek-chat").trim() || "deepseek-chat";
  const isOfficialDeepSeek = /^https:\/\/api\.deepseek\.com\b/i.test(endpoint);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const sections = [];
  if (isWorkMode) sections.push("[模式] 工作模式（偏重技术与执行）");
  if (prevTier) sections.push(`[上轮档位] ${prevTier}`);
  if (recentContext) sections.push(`[最近对话]\n${String(recentContext).slice(0, 420)}`);
  if (cleanQuoted) sections.push(`[引用消息]\n${cleanQuoted.slice(0, 180)}`);
  const userDesc = cleanUser
    ? `${cleanUser.slice(0, 320)}${hasImages ? " (附带图片)" : ""}`
    : (hasImages ? "(仅发送图片，无文字)" : String(userText || "").slice(0, 120));
  sections.push(`[当前消息]\n${userDesc}`);

  const reqBody = {
    model,
    temperature: 0,
    max_tokens: 48,
    messages: [
      { role: "system", content: THINKING_ROUTER_SYSTEM_PROMPT },
      { role: "user", content: sections.join("\n") },
    ],
  };
  if (isOfficialDeepSeek) {
    reqBody.response_format = { type: "json_object" };
  } else {
    reqBody.reasoning_effort = "none";
  }

  const postOnce = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let data;
    try {
      data = await postOnce();
    } catch (firstErr) {
      if (isLocalUrl(cfg.safetyAuditBaseUrl) && cfg.safetyAuditAutoStartScript) {
        const started = await ensureLocalAuditProxy(cfg);
        if (started) data = await postOnce();
        else throw firstErr;
      } else {
        throw firstErr;
      }
    }
    const raw = String(data?.choices?.[0]?.message?.content || "").trim();
    let tier = "";
    let reason = "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        tier = normalizeTierValue(parsed?.tier);
        reason = String(parsed?.reason || "").trim();
      } catch {}
    }
    if (!tier) {
      const wordMatch = raw.match(/\b(high|medium|low)\b/i);
      if (wordMatch) tier = normalizeTierValue(wordMatch[1]);
    }
    if (!tier) {
      return {
        tier: prevTier === "high" || isWorkMode ? "medium" : "low",
        source: "fallback:parse",
        reason: `unparsed:${raw.slice(0, 30)}`,
        elapsedMs: Date.now() - startedAt,
      };
    }
    return {
      tier,
      source: `deepseek:${model}`,
      reason: reason || "classified",
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      tier: prevTier === "high" || isWorkMode ? "medium" : "low",
      source: "fallback:error",
      reason: String(err?.message || err).slice(0, 40),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

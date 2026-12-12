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

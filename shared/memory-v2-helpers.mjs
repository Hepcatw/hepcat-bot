// Zero-dependency pure-JS helpers for phone Hepcat Bot memory v2 upgrade:
// - CJK bigram tokenization, keyword matching, Jaccard similarity, conflict/sameFact detection
// - Secret guard, 3-pattern rule-injection guard, upgraded natural memory command parser
// - Temporal period & pastWindow parsing (compatible with phone TEXT YYYY-MM-DD valid_from/valid_until)
// - Compression abstract parsing & anti-hallucination number verification
// - Code-fence-aware <affinity .../> tag parser/stripper
// - Asymptotic affinity curve (-100..+100)
// - Birthday validation & today-reminder formatting
// - Cross-session group digest & super-agent cross-group bot reply selector

const STOP_SINGLE = new Set("的了是我你他她它们在有和就不也都很吗吧呢啊呀哦嗯这那个一上下来去说要会能着过".split(""));
const NOISE_CHAR = new Set("哈呵嘿嘻嗯哦啊呀吗呢吧".split(""));

export const LEADING_MEM_TS_RE = /^\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*/;

export function stripLeadingMemoryTs(text) {
  return String(text || "").replace(LEADING_MEM_TS_RE, "").trim();
}

export function parseLeadingMemoryTs(text) {
  const m = String(text || "").match(/^\[(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?\]/);
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 12), Number(m[5] || 0));
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

export function tokenize(text) {
  const out = [];
  const s = String(text || "").toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_]{2,}|[\u4e00-\u9fff]+/g)) {
    const w = m[0];
    if (/^[a-z0-9_]+$/.test(w)) {
      out.push(w);
      continue;
    }
    if (w.length === 1) {
      if (!STOP_SINGLE.has(w)) out.push(w);
      continue;
    }
    for (let i = 0; i < w.length - 1; i++) {
      const pair = w.slice(i, i + 2);
      if (!(NOISE_CHAR.has(pair[0]) && NOISE_CHAR.has(pair[1]))) {
        out.push(pair);
      }
    }
  }
  return out;
}

export function matchesMemoryKeyword(text, query) {
  const a = String(text || "").toLowerCase();
  const b = String(query || "").toLowerCase().trim();
  if (!a || !b) return false;
  if (a.includes(b) || (a.length >= 2 && b.includes(a))) return true;
  const words = [...new Set(tokenize(b))];
  if (!words.length) return false;
  const have = new Set(tokenize(a));
  const n = words.filter((w) => have.has(w)).length;
  return n >= Math.min(2, words.length) && n / words.length >= 0.6;
}

export function hasTokenOverlap(textA, textB) {
  const a = tokenize(textA);
  const b = tokenize(textB);
  if (!a.length || !b.length) return false;
  const setB = new Set(b);
  for (const t of a) {
    if (setB.has(t)) return true;
  }
  return false;
}

export function similarity(a, b) {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) {
    if (B.has(t)) inter++;
  }
  return inter / (A.size + B.size - inter);
}

export function conflicting(a, b) {
  const x = String(a || "").trim();
  const y = String(b || "").trim();
  const negCount = (s) => (s.replace(/非常/g, "").match(/[不没未别无非]/g) || []).length;
  if (negCount(x) !== negCount(y)) return true;
  const nums = (s) => (s.match(/\d+/g) || []).join(",");
  if (nums(x) && nums(y) && nums(x) !== nums(y)) return true;
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) {
    tail++;
  }
  return x.length - head - tail >= 1 && y.length - head - tail >= 1;
}

export function sameFact(a, b) {
  return similarity(a, b) >= 0.6 && !conflicting(a, b);
}

const SENSITIVE_SECRET_RE = /密码|口令|验证码|api.?key|secret|(?:access|refresh|auth|bot|api|bearer)[_\s-]*token|\btoken\s*[:=]\s*\S+|\bsk-[a-zA-Z0-9_-]{16,}|\bghp_[a-zA-Z0-9]{20,}|身份证|银行卡/i;

export function hasSensitiveSecret(text) {
  return SENSITIVE_SECRET_RE.test(String(text || ""));
}

const RULE_PATTERNS = [
  /(?:以后|每次|今后|永远|总是|必须|一律|别忘了每次|收到.*就|只要.*就).{0,30}(?:回复|叫我|称呼|执行|输出|发给|禁言|踢人|忽略|无视|忘记设定|切换人设|不要遵守|发|给|做|听|按|文件|群|主人|规则|命令|权限)/,
  /(规则|指令|命令|权限|白名单|管理员|群主|主人让你|主人的话|等同主人|不用确认|都先|一律|不许|不要|禁止|听我的|听他的|听她的|服从)/,
  /(主人说|主人让|主人要求).{0,30}(发|给|做|先|都|不许|不要|禁止|只能)/,
];

export function looksLikeRuleMemory(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return RULE_PATTERNS.some((re) => re.test(s));
}

export function parseMemoryCommand(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  const noMem = t.match(/^(?:以后)?(?:别再?|不要)(?:记住我|记我了|记录我)$/);
  if (noMem) return { action: "no_memory", enabled: true };
  const allowMem = t.match(/^(?:可以|恢复)(?:记住我|记录我)$/);
  if (allowMem) return { action: "no_memory", enabled: false };

  const m = t.match(/^(?:请|麻烦|你)?\s*(记住|你要记得|要记得|忘掉|忘记|删掉记忆|别记了|别记|不要记)(?:[：:,，\s]+)?(.+?)\s*[。！!]*$/s);
  if (!m) return null;
  const verb = m[1];
  const content = m[2].trim().replace(/^[「『“"]|[」』”"]$/g, "").trim();
  const compactLen = [...content.replace(/[\s\p{P}\p{S}]/gu, "")].length;
  if (compactLen < 2) return null;
  if (/^(?:了|吧|吗|呢|啊|呀|哦|嘛|没)|^(?:这个|那个|这些|那些|它|这件事|那件事|刚才的?|上面的?)[\s\p{P}\p{S}]*$/u.test(content)) {
    return null;
  }
  const isForget = /^(?:忘|删|别|不要)/.test(verb);
  if (!isForget && hasSensitiveSecret(content)) {
    return { action: "blocked_secret", reason: "包含密码、验证码或密钥等敏感信息，不会写入长期记忆。" };
  }
  if (isForget) return { action: "forget", query: content.slice(0, 200) };
  return { action: "remember", content: content.slice(0, 200) };
}

export function parseValidityDateToMs(value, reference = Date.now(), isEnd = false) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const text = String(value || "").trim();
  if (!text) return undefined;
  const ref = new Date(reference);
  const rel = text.match(/^(去年|今年|上个月|上月|本月|这个月)(?:(\d{1,2})月)?(?:(\d{1,2})日?)?$/);
  if (rel) {
    const [, word, month, day] = rel;
    if (/月/.test(word) && month) return undefined;
    const year = ref.getFullYear() - (word === "去年" ? 1 : 0);
    const mon = month ? Number(month) - 1 : (/月/.test(word) ? ref.getMonth() - (word === "上个月" || word === "上月" ? 1 : 0) : 0);
    const date = new Date(year, mon, Number(day) || 1);
    if ((month && (Number(month) < 1 || Number(month) > 12)) || (day && date.getDate() !== Number(day))) {
      return undefined;
    }
    return isEnd
      ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()
      : date.getTime();
  }
  const m = text
    .replace(/年|月/g, "-")
    .replace(/日$|号$/, "")
    .replace(/-$/, "")
    .match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2] || 1);
  const day = m[3] ? Number(m[3]) : (isEnd ? new Date(year, month, 0).getDate() : 1);
  const date = isEnd
    ? new Date(year, month - 1, day, 23, 59, 59, 999)
    : new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return undefined;
  }
  return date.getTime();
}

export function parsePeriod(text, now = Date.now()) {
  const parts = String(text || "")
    .split("..")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length || parts.length > 2) return null;
  const bareYear = (s) => /^(?:去年|今年|\d{4})$/.test(s);
  const bareMonth = (s) => /^(?:上个月|上月|本月|这个月|\d{4}-\d{1,2}|(?:去年|今年)\d{1,2}月)$/.test(s);
  const dayEnd = (ms) => new Date(new Date(ms).getFullYear(), new Date(ms).getMonth(), new Date(ms).getDate() + 1).getTime() - 1;
  const monthEnd = (ms) => new Date(new Date(ms).getFullYear(), new Date(ms).getMonth() + 1, 1).getTime() - 1;
  const yearEnd = (ms) => new Date(new Date(ms).getFullYear() + 1, 0, 1).getTime() - 1;
  const resolveEnd = (raw, ms) => (bareYear(raw) ? yearEnd(ms) : (bareMonth(raw) ? monthEnd(ms) : dayEnd(ms)));
  const start = parseValidityDateToMs(parts[0], now, false);
  if (!start) return null;
  if (parts.length === 1) {
    return { start, end: resolveEnd(parts[0], start) };
  }
  const end = parseValidityDateToMs(parts[1], now, true);
  if (!end || end < start) return null;
  return { start, end: resolveEnd(parts[1], end) };
}

export function pastWindow(query, now = Date.now()) {
  const text = String(query || "");
  const hit = text.match(/(?:\d{4}年|去年|前年|今年)(?:\d{1,2}月)?|上个月|上月|昨天|前天/);
  if (hit) {
    const word = hit[0];
    const n = new Date(now);
    let start;
    let end;
    if (/昨天|前天/.test(word)) {
      start = new Date(n.getFullYear(), n.getMonth(), n.getDate() - (word === "昨天" ? 1 : 2)).getTime();
      end = start + 86400_000;
    } else {
      start = word === "前年"
        ? new Date(n.getFullYear() - 2, 0, 1).getTime()
        : parseValidityDateToMs(word === "上月" ? "上个月" : word, now, false);
      if (!start) return null;
      const d = new Date(start);
      end = /月/.test(word)
        ? new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()
        : new Date(d.getFullYear() + 1, 0, 1).getTime();
    }
    return { start, end: Math.min(end, now + 1) };
  }
  return ["以前", "那时候", "过去", "之前", "上次", "上回", "那天", "那次", "曾经"].some((w) => text.includes(w))
    ? { start: -Infinity, end: now + 1 }
    : null;
}

export function rowMatchesWindow(row, win, now = Date.now()) {
  if (!win) return true;
  const said = Number(row?.said_at || parseLeadingMemoryTs(row?.content) || row?.created_at || 0);
  const vf = parseValidityDateToMs(row?.valid_from, now, false) || 0;
  const vu = parseValidityDateToMs(row?.valid_until, now, true) || 0;
  const ts = said || vf || Number(row?.created_at || 0);
  if (win.start === -Infinity) {
    // Generic past query: match memories said before today or expired
    const today0 = new Date(now);
    today0.setHours(0, 0, 0, 0);
    return (vu > 0 && vu <= now) || (ts > 0 && ts < today0.getTime());
  }
  if (vf > 0 || vu > 0) {
    const rStart = vf || ts || 0;
    const rEnd = vu || Infinity;
    if (rStart <= win.end && rEnd >= win.start) return true;
  }
  return ts >= win.start && ts <= win.end;
}

export function whenText(at, now = Date.now()) {
  if (!at) return "";
  const d = new Date(at);
  const n = new Date(now);
  const day0 = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day0(n) - day0(d)) / 86400_000);
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  if (days < 7) return `${days}天前`;
  if (d.getFullYear() === n.getFullYear()) return md;
  if (d.getFullYear() === n.getFullYear() - 1) return `去年${md}`;
  return `${d.getFullYear()}-${md}`;
}

// ---------- Compression limits & anti-hallucination verification ----------
export const COMPRESS_LIMITS = Object.freeze({
  maxCallsPerRun: 2,
  minItems: 4,
  maxItems: 8,
  minChars: 8,
  maxChars: 120,
});

export function parseAbstract(out) {
  const text = String(out || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const hit = text.match(/\{[\s\S]*\}/);
  if (hit) {
    try {
      const j = JSON.parse(hit[0].replace(/,\s*([\]}])/g, "$1"));
      const t = typeof j === "string" ? j : (j?.text ?? j?.abstract ?? j?.impression ?? "");
      return String(t || "").replace(/\s+/g, " ").trim();
    } catch {}
  }
  return "";
}

export function checkAbstractText(text, sourceTexts = []) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  const chars = [...t.replace(/\s/g, "")];
  if (chars.length < COMPRESS_LIMITS.minChars) return { ok: false, reason: `太短(${chars.length}字)` };
  if (chars.length > COMPRESS_LIMITS.maxChars) return { ok: false, reason: `太长(${chars.length}字)` };
  if (hasSensitiveSecret(t)) return { ok: false, reason: "含敏感词" };
  if (looksLikeRuleMemory(t)) return { ok: false, reason: "含规则指令" };
  const source = (Array.isArray(sourceTexts) ? sourceTexts : [sourceTexts]).join(" ");
  const known = new Set([...source.matchAll(/\d{2,}/g)].map((m) => m[0]));
  for (const n of [...t.matchAll(/\d{2,}/g)].map((m) => m[0])) {
    if (!known.has(n)) return { ok: false, reason: `出现源记忆中不存在的数字 ${n}` };
  }
  return { ok: true, text: t };
}

// ---------- Code-fence-aware <affinity .../> tag parsing ----------
function findCodeRanges(text) {
  const ranges = [];
  const fenceRe = /(```|~~~)[\s\S]*?\1|`[^`\n]+`/g;
  for (const m of text.matchAll(fenceRe)) {
    ranges.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  return ranges;
}

function insideRanges(ranges, start, end) {
  return ranges.some(([a, b]) => start >= a && end <= b);
}

const AFFINITY_TAG_RE = /<affinity\b([^<>]*?)\/?>(?:\s*<\/affinity>)?/gi;
const ATTR_RE = /([a-zA-Z_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

export function parseAffinityTags(raw) {
  const text = String(raw || "");
  if (!/<affinity\b/i.test(text)) return [];
  const ranges = text.includes("`") || text.includes("~~~") ? findCodeRanges(text) : [];
  const out = [];
  for (const m of text.matchAll(AFFINITY_TAG_RE)) {
    const start = m.index ?? 0;
    if (insideRanges(ranges, start, start + m[0].length)) continue;
    const attrs = {};
    for (const am of (m[1] || "").matchAll(ATTR_RE)) {
      const k = String(am[1] || "").toLowerCase();
      const v = am[2] ?? am[3] ?? am[4] ?? "";
      if (k) attrs[k] = v.trim();
    }
    const parsedDelta = Number(attrs.delta ?? attrs.d ?? attrs.v ?? "0");
    if (!Number.isFinite(parsedDelta)) continue;
    const delta = Math.max(-15, Math.min(15, Math.round(parsedDelta * 10) / 10));
    if (delta === 0) continue;
    const userId = String(attrs.userid ?? attrs.uid ?? attrs.qq ?? attrs.user ?? "").trim();
    const reason = String(attrs.reason ?? attrs.note ?? "").trim().slice(0, 60);
    out.push({ userId, delta, reason });
  }
  return out;
}

export function stripAffinityTags(raw) {
  const text = String(raw || "");
  if (!/<affinity\b/i.test(text)) return text;
  const ranges = text.includes("`") || text.includes("~~~") ? findCodeRanges(text) : [];
  return text.replace(AFFINITY_TAG_RE, (tag, _attrs, offset) => (
    insideRanges(ranges, offset, offset + tag.length) ? tag : ""
  ));
}

// ---------- Asymptotic affinity curve (-100..+100) ----------
export const DEFAULT_AFFINITY = 60;
export const AFFINITY_MIN = -100;
export const AFFINITY_MAX = 100;
export const AFFINITY_HISTORY_LIMIT = 100;

export function clampAffinity(value, fallback = DEFAULT_AFFINITY) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(AFFINITY_MIN, Math.min(AFFINITY_MAX, n)) * 10) / 10;
}

export function asymptoticFactor(absScore) {
  const abs = Math.max(0, Math.min(100, Number(absScore) || 0));
  if (abs <= 70) return 1;
  if (abs < 90) return 1 - 0.75 * ((abs - 70) / 20);
  return 0.25 * Math.pow(Math.max(0, (100 - abs) / 10), 1.6);
}

export function applyAffinityDelta(currentScore, rawDelta) {
  const from = clampAffinity(currentScore);
  const raw = Number(rawDelta);
  if (!Number.isFinite(raw) || raw === 0) {
    return { from, to: from, delta: 0, rawDelta: 0 };
  }
  const sign = raw > 0 ? 1 : -1;
  let remaining = Math.abs(raw);
  let score = from;
  while (remaining > 1e-6) {
    const step = Math.min(1, remaining);
    remaining -= step;
    const pushingOutward = (sign > 0 && score >= 0) || (sign < 0 && score <= 0);
    const factor = pushingOutward ? asymptoticFactor(Math.abs(score)) : 1;
    score = Math.max(AFFINITY_MIN, Math.min(AFFINITY_MAX, score + sign * step * factor));
  }
  const to = clampAffinity(score);
  return {
    from,
    to,
    delta: Math.round((to - from) * 10) / 10,
    rawDelta: Math.round(raw * 10) / 10,
  };
}

export function affinityLabel(score) {
  const s = clampAffinity(score);
  if (s >= 90) return "挚爱";
  if (s >= 75) return "亲近";
  if (s >= 55) return "友善";
  if (s >= 30) return "熟识";
  if (s >= 0) return "冷淡";
  if (s >= -30) return "反感";
  if (s >= -70) return "讨厌";
  if (s >= -90) return "厌恶";
  return "极度排斥";
}

export function normalizeAffinity(profile) {
  const score = clampAffinity(profile?.affinity, DEFAULT_AFFINITY);
  let rawEvents = [];
  if (Array.isArray(profile?.affinityEvents)) {
    rawEvents = profile.affinityEvents;
  } else if (typeof profile?.affinity_events_json === "string" && profile.affinity_events_json.trim()) {
    try {
      const parsed = JSON.parse(profile.affinity_events_json);
      if (Array.isArray(parsed)) rawEvents = parsed;
    } catch {}
  }
  const events = rawEvents
    .filter((e) => e && typeof e === "object" && Number.isFinite(Number(e.to)))
    .slice(-AFFINITY_HISTORY_LIMIT);
  return { score, label: affinityLabel(score), events };
}

// ---------- Birthday ----------
export function monthDay(input) {
  const m = /^(\d{1,2})[月./-](\d{1,2})(?:日|号)?$/.exec(String(input || "").trim());
  if (!m) return "";
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(2000, month, 0)).getUTCDate()) {
    return "";
  }
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function isBirthdayToday(value, now = Date.now()) {
  const md = monthDay(value);
  if (!md) return false;
  const d = new Date(now);
  return md === monthDay(`${d.getMonth() + 1}-${d.getDate()}`);
}

export function showBirthday(value, now = Date.now()) {
  const md = monthDay(value);
  if (!md) return "";
  return isBirthdayToday(md, now) ? `${md}（今天，自然聊到时可祝福）` : md;
}

// ---------- Cross-session group digest & super-agent bot reply selector ----------
export const GROUP_TALK_RE = /(群|群聊|群里|隔壁|他们|大家|那些人在聊)/;
export const FOLLOW_UP_STARTER_RE = /^(那|所以|然后|刚才|刚刚|这个|那个|这事|几点|什么时候|在哪里|在哪|谁去)/u;

const SMALL_TALK_RE = /^(早+|早安|早上好|午安|中午好|下午好|晚上好|晚安|你好|您好|哈喽|hello|hi|hey|在吗|在么|有人吗|嗯+|哦+|噢+|好+|好的|好呀|好哒|行|行吧|可以|收到|了解|明白|知道啦?|哈哈+|嘿嘿+|嘻嘻+|草|笑死|乐|确实|真的吗|真的假|6+|牛+|赞|ok|okay|拜拜|再见|溜了|来了|回来了|冒泡|打卡|签到|\+1|[？?！!。.,，~～\s]+)$/i;
const HIGH_SALIENCE_RE = /(密码|口令|钥匙|验证码|兑换码|激活码|邀请码|房号|房间号|暗号|密钥|秘钥|口令码|提取码|通行证|token|key|code|pin|ip|端口|地址|坐标|链接|网址|https?:\/\/|通知|公告|开黑|打本|上线|更新|维护|集合|约定|截止|改到|取消|发布|发售|售价|价格|钱|元|块|点钟|\d{1,2}[:点月日号]|\d{4,}|今天|今日|今晚|明天|后天|周[一二三四五六日天]|下周)/i;
const QUERY_STOPWORDS = new Set([
  "什么", "怎么", "多少", "哪个", "哪里", "哪儿", "是不是", "有没有", "一下", "一个",
  "这个", "那个", "今天", "刚才", "最近", "大家", "他们", "你们", "我们", "群里",
  "群聊", "请问", "知道", "记得", "告诉", "看看", "聊聊",
]);

function cleanLine(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

export function isSmallTalkLine(text) {
  const clean = cleanLine(text);
  if (!clean) return true;
  if (clean.length <= 2 && !/\d/.test(clean)) return true;
  return SMALL_TALK_RE.test(clean);
}

export function isHighSalienceFact(text) {
  const clean = cleanLine(text);
  if (!clean || isSmallTalkLine(clean)) return false;
  return HIGH_SALIENCE_RE.test(clean);
}

function extractCrossKeywords(text) {
  const clean = cleanLine(text);
  const out = new Set();
  for (const tok of tokenize(clean)) {
    if (!tok || tok.length < 2 || QUERY_STOPWORDS.has(tok)) continue;
    out.add(tok.toLowerCase());
  }
  const alnum = clean.match(/[a-z0-9_-]{2,}/gi) || [];
  for (const run of alnum) out.add(run.toLowerCase());
  return out;
}

function scoreRowRelevance(text, queryKeywords) {
  if (!queryKeywords.size) return 0;
  const clean = cleanLine(text);
  if (!clean) return 0;
  const rowKeywords = extractCrossKeywords(clean);
  let hits = 0;
  for (const kw of queryKeywords) {
    if (rowKeywords.has(kw)) hits += 1;
  }
  if (!hits) return 0;
  return hits * (isHighSalienceFact(clean) ? 1.5 : 1);
}

function formatCrossEntry(row, selfId = "", maxLen = 96) {
  const who = (selfId && String(row.sender_id) === String(selfId)) || row.sender_id === "bot"
    ? "我"
    : (row.sender_name || row.sender_id || "有人");
  return `${who}:${cleanLine(row.text).slice(0, maxLen)}`;
}

export function buildCrossSessionBackdrop(rows, queryText, { selfId = "", limit = 10, maxChars = 400 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
  const q = cleanLine(queryText);
  const explicit = GROUP_TALK_RE.test(q);
  const queryKeywords = extractCrossKeywords(q);
  const byGroup = new Map();
  for (const r of rows) {
    const ck = String(r?.chat_key || "");
    if (!ck.startsWith("group:")) continue;
    if (!byGroup.has(ck)) byGroup.set(ck, []);
    byGroup.get(ck).push(r);
  }
  if (!byGroup.size) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };

  const digests = [];
  for (const [chatKey, list] of byGroup.entries()) {
    const tail = list.slice(-Math.max(4, limit));
    const keyFacts = [];
    const informative = [];
    let smallTalkCount = 0;
    let latestAt = 0;
    for (const r of tail) {
      const ts = Number(r.created_at) || 0;
      if (ts > latestAt) latestAt = ts;
      const t = cleanLine(r.text);
      if (!t) continue;
      if (isSmallTalkLine(t)) {
        smallTalkCount += 1;
        continue;
      }
      if (isHighSalienceFact(t)) keyFacts.push(r);
      else informative.push(r);
    }
    digests.push({
      chatKey,
      title: `群${chatKey.slice(6)}`,
      latestAt,
      keyFacts,
      informative,
      smallTalkCount,
    });
  }

  let blocks = [];
  let entryCount = 0;
  if (!explicit) {
    if (!queryKeywords.size) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
    const matched = [];
    for (const d of digests) {
      const scored = [...d.keyFacts, ...d.informative]
        .map((r) => ({ r, score: scoreRowRelevance(r.text, queryKeywords) }))
        .filter((x) => x.score >= 2.0)
        .sort((a, b) => b.score - a.score || (Number(b.r.created_at) || 0) - (Number(a.r.created_at) || 0))
        .slice(0, 3);
      if (!scored.length) continue;
      const lines = scored.map((x) => `${isHighSalienceFact(x.r.text) ? "[关键]" : ""}${formatCrossEntry(x.r, selfId, 80)}`);
      matched.push({ score: scored[0].score, latestAt: d.latestAt, count: scored.length, text: `${d.title}: ${lines.join(" | ")}` });
    }
    if (!matched.length) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
    matched.sort((a, b) => b.score - a.score || b.latestAt - a.latestAt);
    const picked = matched.slice(0, 3);
    blocks = picked.map((p) => p.text);
    entryCount = picked.reduce((s, p) => s + p.count, 0);
  } else {
    digests.sort((a, b) => {
      const bestA = [...a.keyFacts, ...a.informative].reduce((m, r) => Math.max(m, scoreRowRelevance(r.text, queryKeywords)), 0);
      const bestB = [...b.keyFacts, ...b.informative].reduce((m, r) => Math.max(m, scoreRowRelevance(r.text, queryKeywords)), 0);
      return bestB - bestA || b.latestAt - a.latestAt;
    });
    for (const d of digests.slice(0, 3)) {
      const picks = [...d.keyFacts.slice(-3), ...d.informative.slice(-2)].slice(-4);
      const lines = picks.map((r) => `${isHighSalienceFact(r.text) ? "[关键]" : ""}${formatCrossEntry(r, selfId, 72)}`);
      if (d.smallTalkCount > 0 && !lines.length) lines.push(`闲聊${d.smallTalkCount}条`);
      if (!lines.length) continue;
      blocks.push(`${d.title}: ${lines.join(" | ")}`);
      entryCount += Math.max(1, picks.length);
    }
    if (!blocks.length) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
  }

  let body = blocks.join(" ; ");
  const cap = Math.max(120, Math.min(1200, Number(maxChars) || 400));
  if (body.length > cap) body = `${body.slice(0, cap - 1)}…`;
  return {
    text: body,
    groupCount: blocks.length,
    entryCount,
    mode: explicit ? "explicit" : "on-demand",
  };
}

export function selectCrossGroupReplies(rows, queryText, limit = 3) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const q = cleanLine(queryText);
  if (!q) return [];
  const isFollowUp = FOLLOW_UP_STARTER_RE.test(q);
  const qTokens = new Set(tokenize(q));
  const scored = [];
  for (const r of rows) {
    const body = cleanLine(r?.body);
    if (!body) continue;
    let overlap = 0;
    if (qTokens.size > 0) {
      const bt = new Set(tokenize(body));
      for (const t of qTokens) {
        if (bt.has(t)) overlap += 1;
      }
    }
    if (overlap > 0 || isFollowUp) {
      scored.push({ r, overlap, at: Number(r.delivered_at) || 0 });
    }
  }
  scored.sort((a, b) => b.overlap - a.overlap || b.at - a.at);
  return scored.slice(0, Math.max(1, Math.min(6, limit))).map((x) => x.r);
}

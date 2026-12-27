// Pure local 0-token group chime-in & follow-up gating engine.
// Replaces external-model chime filters with cooldowns, message-spacing,
// filler/repeat/automated-bot vetoes, reply-to-bot tracking, and topic interest scoring.

import { DEFAULT_CHIME_KEYWORDS } from "../../../shared/config.mjs";
import { cosineSimilarity, embedLocalText } from "../../../shared/local-vector.mjs";

export const FOLLOW_UP_WINDOW_MS = 2 * 60 * 1000;
export const FOLLOW_UP_SEMANTIC_MIN_SIM = 0.55;
export const FOLLOW_UP_SAME_SPEAKER_FAST_MS = 45 * 1000;
const OTHER_BOT_BANTER_WINDOW_MS = 20 * 1000;
const OTHER_BOT_LEARN_TTL_MS = 24 * 3600 * 1000;

// Unmistakable other-bot command/menu/automated reply signatures (0-token auto-detection)
const OTHER_BOT_OUTPUT_RE = /^(?:当前会话模型[:：]|已重置当前会话上下文|不认识模型「|可选模型[:：]|思考深度[:：]|模型剩余额度|今日运势|签到成功|抽卡结果|本群龙王|词云已生成|网关已重启就绪|已切换(?:全局)?模型)/;
const OTHER_BOT_REL_RE = /(?:^|\s|[,，/])(?:ai)?(?:机器人|bot)(?:$|\s|[,，/])/i;

export function isProfileMarkedAsOtherBot(profile) {
  if (!profile) return false;
  if (profile.is_automated) return true;
  const rel = String(profile.relationship || "");
  return OTHER_BOT_REL_RE.test(rel);
}
const FOLLOW_UP_DIRECT_CUE_RE = /(?:猫猫|猫娘|大小姐|哈基米|真的吗|为啥|为什么|然后呢|继续|展开说说|啥意思|什么意思|怎么说)/i;
const SLASH_CMD_RE = /^(?:@\d{5,15}\s+)*\/[^\s]+/;
export const CHIME_COOLDOWN_MS = 10 * 60 * 1000;
export const CHIME_AFTER_BOT_SPOKE_MS = 3 * 60 * 1000;
export const CHIME_NO_REPLY_BACKOFF_MS = 15 * 60 * 1000;
export const CHIME_COLD_SESSION_IDLE_MS = 30 * 60 * 1000;
export const CHIME_WINDOW_MS = 60 * 60 * 1000;
export const CHIME_MAX_PER_WINDOW = 4;
export const CHIME_MIN_HUMAN_MSGS_SINCE_BOT = 5;
const LIVELY_WINDOW_MS = 3 * 60 * 1000;
const LIVELY_MIN_RECENT_MSGS = 6;
const MAX_TRACKED_MSG_IDS = 120;

// Compile & cache dynamic keyword regex from user-editable comma/space-separated string.
// Short ASCII words (<=4 chars like AI/GPT/bug/GPU/CPU/iOS/LOL/cos) get word boundaries.
let cachedKeywordsRaw = null;
let cachedKeywordsRe = null;

function escapeRegexLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileChimeKeywordsRegex(rawKeywords) {
  const raw = rawKeywords === undefined || rawKeywords === null
    ? DEFAULT_CHIME_KEYWORDS
    : String(rawKeywords);
  if (raw === cachedKeywordsRaw) return cachedKeywordsRe;

  const tokens = [...new Set(
    raw
      .split(/[,，、;\n\r\t]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40),
  )];

  if (tokens.length === 0) {
    cachedKeywordsRaw = raw;
    cachedKeywordsRe = null;
    return null;
  }

  const parts = tokens.map((tok) => {
    const esc = escapeRegexLiteral(tok);
    return /^[a-z0-9]{1,4}$/i.test(tok) ? `\\b${esc}\\b` : esc;
  });

  try {
    cachedKeywordsRe = new RegExp(`(?:${parts.join("|")})`, "i");
  } catch {
    cachedKeywordsRe = null;
  }
  cachedKeywordsRaw = raw;
  return cachedKeywordsRe;
}

// Profanity, gaming trash-talk, insults, or crude/vulgar banter — never barge into these on chime-in
const PROFANITY_CONFLICT_RE = /(?:你妈|尼玛|你玛|妈的|他妈|她妈|特么|操你|草泥马|艹你|日你|狗日|日烂|肏|傻逼|煞笔|沙比|傻比|妈逼|马逼|麻痹|死全家|死妈|司马|杂种|畜生|贱人|婊子|滚蛋|滚粗|给我滚|去死吧|脑残|智障|鸡巴|jb|逼养|操逼|骚逼|母狗|做爱|性交|口交|约炮|自慰|黄片|\b(?:sb|cnm|nmsl|tmd|mmp|fuck|fucking|bitch|motherfucker|shithead)\b)/i;

// Question, debate, or banter cues
const QUESTION_BANTER_RE = /[?？]|怎么(?:办|回事|弄|搞|样|了)|为(?:什|啥)么|为啥|谁懂|有没有|求推荐|推荐一下|咋回事|离谱|笑死|绷不住|逆天|抽象|居然|竟然|真的假的|卧槽|我靠|绝了|太难了|救命|破防|锐评|评价一下|怎么看|是不是/i;

// Pure short filler / low-value water messages
const LOW_VALUE_FILLER_RE = /^(?:哈+|呵+|嘿+|嘻+|嗯+|哦+|噢+|喔+|啊+|呀+|唉+|哎+|诶+|好|好的|好哒|好耶|行|可以|收到|明白|了解|知道了|ok|okay|yes|no|nice|good|cool|wow|草|艹|典|孝|急|乐|麻|赢|寄|润|6+|233+|88+|1|0|\+1|确实|的确|同意|附议|有道理|牛|牛逼|nb|强|厉害|绝|真假|真的吗|是吗|对|对的|不对|没有|没|有|在|在吗|在的|来了|走了|睡了|早|早安|晚安|拜拜|再见|谢了|谢谢|辛苦了|加油|冲|笑死|无语|服了|行吧|算了|随便|不知道|不清楚|等等|稍等)$/i;

// Dead-end acknowledgments for follow-up (keeps conversational continuations like "真的吗?" / "然后呢" / "为什么")
const FOLLOW_UP_DEAD_END_RE = /^(?:哈+|呵+|嘿+|嘻+|嗯+|哦+|噢+|喔+|啊+|好|好的|好哒|好耶|行|行吧|可以|收到|明白|了解|知道了|ok|okay|nice|good|草|艹|6+|233+|88+|1|\+1|确实|的确|同意|牛|牛逼|nb|强|厉害|谢了|谢谢|辛苦了|拜拜|再见|睡了|早|早安|晚安|算了|随便)$/i;

function stripForQualityCheck(raw) {
  return String(raw || "")
    .replace(/\[(?:图片|视频|语音|文件|表情|商城表情|动画表情|合并转发)(?::[^\]]*)?\]/g, " ")
    .replace(/@\d{5,15}\b/g, " ")
    .replace(/[\s~～!！?？.。…·,，、'"“”‘’()（）\[\]【】<>《》\-—_]+/g, "")
    .trim();
}

export function isLowValueFillerText(text) {
  const clean = stripForQualityCheck(text);
  if (!clean) return true;
  return LOW_VALUE_FILLER_RE.test(clean);
}

export function isFollowUpDeadEndText(text) {
  const raw = String(text || "").trim();
  if (/[?？]/.test(raw)) return false;
  const clean = stripForQualityCheck(raw);
  if (!clean) return true;
  return FOLLOW_UP_DEAD_END_RE.test(clean);
}

function getShanghaiHour(ms = Date.now()) {
  const h = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    hour12: false,
  }).format(new Date(ms));
  const n = Number(h);
  return Number.isFinite(n) ? (n % 24) : new Date(ms).getHours();
}

function isOnlyMentioningOthers(items, selfId, ownerQQ = "") {
  const selfStr = String(selfId || "").trim();
  const ownerStr = String(ownerQQ || "").trim();
  return items.every((m) => {
    const t = String(m.text || "");
    const mentions = [...t.matchAll(/@(\d{5,15})\b/g)].map((x) => x[1]);
    if (mentions.length === 0) return false;
    if (selfStr && mentions.includes(selfStr)) return false;
    if (ownerStr && mentions.includes(ownerStr)) return false;
    return true;
  });
}

function isRepeatPlusOneChain(items) {
  if (items.length < 2) return false;
  const nonEmpty = items
    .map((m) => ({ senderId: String(m.senderId || ""), text: String(m.text || "").trim() }))
    .filter((m) => m.text);
  if (nonEmpty.length < 2) return false;
  const lastText = nonEmpty[nonEmpty.length - 1].text;
  if (lastText.length > 40) return false;
  const tailSenders = new Set();
  let tailCount = 0;
  for (let i = nonEmpty.length - 1; i >= 0; i--) {
    if (nonEmpty[i].text !== lastText) break;
    tailCount += 1;
    if (nonEmpty[i].senderId) tailSenders.add(nonEmpty[i].senderId);
  }
  return tailCount >= 2 && tailSenders.size >= 2;
}

function addBoundedId(map, groupId, msgId) {
  const gid = String(groupId || "").trim();
  const mid = String(msgId || "").trim();
  if (!gid || !mid) return;
  let set = map.get(gid);
  if (!set) {
    set = new Set();
    map.set(gid, set);
  }
  set.add(mid);
  if (set.size > MAX_TRACKED_MSG_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function createGroupChimeEngine({
  getSelfId = () => "",
  getUserProfile = () => null,
  isNoiseOnlyMessage = () => false,
  embedTextFn = embedLocalText,
  nowFn = () => Date.now(),
  randomFn = () => Math.random(),
} = {}) {
  const groupState = new Map(); // groupId -> activity/cooldown state
  const recentBotMsgIds = new Map(); // groupId -> Set<messageId>
  const recentHumanMsgIds = new Map(); // groupId -> Set<messageId>
  const recentOtherBotMsgIds = new Map(); // groupId -> Set<messageId>
  const detectedOtherBots = new Map(); // senderId -> detectedAtMs

  function ensureState(groupId) {
    const gid = String(groupId || "");
    let s = groupState.get(gid);
    if (!s) {
      // Cold-start friendly: start with 3 so a lively group only needs 2 more messages post-restart,
      // without needing a prior @mention to unlock chime-in.
      s = {
        humanMsgsSinceBot: Math.max(0, CHIME_MIN_HUMAN_MSGS_SINCE_BOT - 2),
        recentMsgTimestamps: [],
        lastBotSpokeAt: 0,
        lastBotReplyText: "",
        lastBotReplyVec: null,
        lastAddressedUsers: new Set(),
        lastOtherBotSpokeAt: 0,
        lastChimeSuccessAt: 0,
        lastChimeAttemptAt: 0,
        chimeSuccessTimestamps: [],
      };
      groupState.set(gid, s);
    }
    return s;
  }

  function isKnownOtherBot(senderId, cfg = {}) {
    const sid = String(senderId || "").trim();
    if (!sid) return false;
    const selfStr = String(getSelfId() || "").trim();
    const ownerStr = String(cfg?.ownerQQ || "").trim();
    if ((selfStr && sid === selfStr) || (ownerStr && sid === ownerStr)) return false;
    if (Array.isArray(cfg?.ignoredBotIds) && cfg.ignoredBotIds.map((x) => String(x).trim()).includes(sid)) {
      return true;
    }
    const detectedAt = detectedOtherBots.get(sid) || 0;
    if (detectedAt && nowFn() - detectedAt <= OTHER_BOT_LEARN_TTL_MS) {
      return true;
    }
    if (detectedAt) detectedOtherBots.delete(sid);
    try {
      return isProfileMarkedAsOtherBot(getUserProfile(sid));
    } catch {
      return false;
    }
  }

  function markDetectedOtherBot(senderId, cfg = {}) {
    const sid = String(senderId || "").trim();
    if (!sid) return;
    const selfStr = String(getSelfId() || "").trim();
    const ownerStr = String(cfg?.ownerQQ || "").trim();
    if ((selfStr && sid === selfStr) || (ownerStr && sid === ownerStr)) return;
    detectedOtherBots.set(sid, nowFn());
    if (detectedOtherBots.size > 300) {
      const oldest = detectedOtherBots.keys().next().value;
      if (oldest !== undefined) detectedOtherBots.delete(oldest);
    }
  }

  function recordBotMessageIds(groupId, messageIds = []) {
    for (const id of messageIds || []) {
      addBoundedId(recentBotMsgIds, groupId, id);
    }
  }

  function recordInboundGroupMessage(groupId, { messageId = "", senderId = "", text = "", isAutomated = false, cfg = {} } = {}) {
    const gid = String(groupId || "");
    if (!gid) return;
    const sid = String(senderId || "").trim();
    const cleanText = String(text || "").trim();
    const looksLikeBotOutput = Boolean(cleanText && OTHER_BOT_OUTPUT_RE.test(cleanText));
    if (looksLikeBotOutput && sid) {
      markDetectedOtherBot(sid, cfg);
    }
    const isOtherBot = Boolean(isAutomated || looksLikeBotOutput || isKnownOtherBot(sid, cfg));
    if (isOtherBot) {
      if (messageId) addBoundedId(recentOtherBotMsgIds, gid, messageId);
      const s = ensureState(gid);
      s.lastOtherBotSpokeAt = nowFn();
      return;
    }
    if (messageId) addBoundedId(recentHumanMsgIds, gid, messageId);
    const s = ensureState(gid);
    const now = nowFn();
    s.humanMsgsSinceBot += 1;
    s.recentMsgTimestamps.push(now);
    const cutoff = now - LIVELY_WINDOW_MS;
    while (s.recentMsgTimestamps.length > 0 && s.recentMsgTimestamps[0] < cutoff) {
      s.recentMsgTimestamps.shift();
    }
    if (s.recentMsgTimestamps.length > 60) {
      s.recentMsgTimestamps.splice(0, s.recentMsgTimestamps.length - 60);
    }
  }

  function isReplyToBot(groupId, replyToId) {
    const mid = String(replyToId || "").trim();
    if (!mid) return false;
    return Boolean(recentBotMsgIds.get(String(groupId || ""))?.has(mid));
  }

  function isReplyToOtherBot(groupId, replyToId) {
    const mid = String(replyToId || "").trim();
    if (!mid) return false;
    return Boolean(recentOtherBotMsgIds.get(String(groupId || ""))?.has(mid));
  }

  function isReplyToOtherHuman(groupId, replyToId) {
    const mid = String(replyToId || "").trim();
    if (!mid) return false;
    if (isReplyToBot(groupId, mid)) return false;
    return Boolean(recentHumanMsgIds.get(String(groupId || ""))?.has(mid));
  }

  function recordChimeAttempt(groupId) {
    const s = ensureState(groupId);
    s.lastChimeAttemptAt = nowFn();
  }

  function recordBotGroupSpoke(groupId, { isChimeIn = false, messageIds = [], replyText = "", addressedUserIds = [] } = {}) {
    const s = ensureState(groupId);
    const now = nowFn();
    s.humanMsgsSinceBot = 0;
    s.lastBotSpokeAt = now;
    const cleanReply = String(replyText || "").replace(/\s+/g, " ").trim().slice(0, 220);
    if (cleanReply) {
      s.lastBotReplyText = cleanReply;
      s.lastBotReplyVec = null;
    }
    if (Array.isArray(addressedUserIds) && addressedUserIds.length > 0) {
      s.lastAddressedUsers = new Set(addressedUserIds.map((u) => String(u || "").trim()).filter(Boolean));
    }
    if (isChimeIn) {
      s.lastChimeSuccessAt = now;
      s.chimeSuccessTimestamps.push(now);
      const cutoff = now - CHIME_WINDOW_MS;
      s.chimeSuccessTimestamps = s.chimeSuccessTimestamps.filter((ts) => ts >= cutoff);
    }
    if (messageIds.length > 0) {
      recordBotMessageIds(groupId, messageIds);
    }
  }

  function resetGroup(groupId) {
    groupState.delete(String(groupId || ""));
  }

  function isAllAutomatedSenders(items, cfg = {}) {
    if (!items.length) return true;
    return items.every((m) => isKnownOtherBot(m.senderId, cfg));
  }

  function isOtherBotInteraction(groupId, items, cfg = {}) {
    if (!items || items.length === 0) return false;
    const selfStr = String(getSelfId() || "").trim();
    const ownerStr = String(cfg?.ownerQQ || "").trim();
    const botName = String(cfg?.botName || "").trim();

    // 1. Every message is a slash command (often directed at other bots like `/模型` or `@otherBot /new`)
    if (items.every((m) => SLASH_CMD_RE.test(String(m.text || "").trim()))) {
      return true;
    }
    // 2. Every message explicitly @mentions or quotes a known/detected other bot
    const allTargetOtherBot = items.every((m) => {
      if (m.replyToId && isReplyToOtherBot(groupId, m.replyToId)) return true;
      const mentions = [...String(m.text || "").matchAll(/@(\d{5,15})\b/g)].map((x) => x[1]);
      if (mentions.length === 0) return false;
      if (selfStr && mentions.includes(selfStr)) return false;
      return mentions.some((uid) => isKnownOtherBot(uid, cfg));
    });
    if (allTargetOtherBot) return true;

    // 3. Tight 20s banter immediately after another bot replied (unless owner/self/botName is involved)
    const s = groupState.get(String(groupId || ""));
    if (s && s.lastOtherBotSpokeAt && (nowFn() - s.lastOtherBotSpokeAt) <= OTHER_BOT_BANTER_WINDOW_MS) {
      const combined = items.map((m) => String(m.text || "")).join("\n");
      const mentionsOwnerOrSelf = Boolean(
        (ownerStr && (items.some((m) => String(m.senderId) === ownerStr) || combined.includes(`@${ownerStr}`)))
        || (selfStr && combined.includes(`@${selfStr}`))
        || (botName && combined.includes(botName)),
      );
      if (!mentionsOwnerOrSelf && items.every((m) => String(m.text || "").trim().length <= 35)) {
        return true;
      }
    }
    return false;
  }

  function evaluateFollowUp(groupId, items, cfg = {}) {
    if (!items || items.length === 0) return { allow: false, reason: "empty" };
    if (isAllAutomatedSenders(items, cfg)) return { allow: false, reason: "automated_bot" };
    if (isOtherBotInteraction(groupId, items, cfg)) return { allow: false, reason: "other_bot_interaction" };
    if (isOnlyMentioningOthers(items, getSelfId())) return { allow: false, reason: "mentioning_others" };
    if (items.every((m) => m.replyToId && isReplyToOtherHuman(groupId, m.replyToId))) {
      return { allow: false, reason: "replying_to_other_human" };
    }
    if (items.every((m) => isNoiseOnlyMessage(m.text) || isFollowUpDeadEndText(m.text))) {
      return { allow: false, reason: "dead_end_filler" };
    }
    if (items.every((m) => stripForQualityCheck(m.text).length === 0)) {
      return { allow: false, reason: "media_only_no_text" };
    }
    return { allow: true, reason: "ok" };
  }

  async function evaluateFollowUpSemantic(groupId, items, cfg = {}) {
    const syncEval = evaluateFollowUp(groupId, items, cfg);
    if (!syncEval.allow) return syncEval;

    const s = groupState.get(String(groupId || ""));
    if (!s || !s.lastBotReplyText) return { allow: true, reason: "ok_no_ref" };

    const botName = String(cfg?.botName || "").trim();
    const combined = items.map((m) => String(m.text || "").trim()).filter(Boolean).join(" ");
    // Fast allow: same addressed speaker within tight 45s window, or explicit bot-directed cue
    const fromAddressedSpeaker = items.some((m) => s.lastAddressedUsers?.has(String(m.senderId || "").trim()));
    const sinceBotSpokeMs = s.lastBotSpokeAt ? (nowFn() - s.lastBotSpokeAt) : Infinity;
    if (fromAddressedSpeaker && sinceBotSpokeMs <= FOLLOW_UP_SAME_SPEAKER_FAST_MS) {
      return { allow: true, reason: "same_speaker_fast" };
    }
    if (FOLLOW_UP_DIRECT_CUE_RE.test(combined) || (botName && combined.includes(botName))) {
      return { allow: true, reason: "direct_cue" };
    }

    // Different speaker without direct cue -> verify semantic continuity via local 0-token ONNX
    if (typeof embedTextFn !== "function") return { allow: true, reason: "no_embedder" };
    try {
      if (!s.lastBotReplyVec) {
        s.lastBotReplyVec = await embedTextFn(s.lastBotReplyText);
      }
      if (!s.lastBotReplyVec) return { allow: true, reason: "embed_unavailable" };
      const msgVec = await embedTextFn(combined.slice(0, 220));
      if (!msgVec) return { allow: true, reason: "embed_unavailable" };
      const sim = cosineSimilarity(s.lastBotReplyVec, msgVec);
      if (sim < FOLLOW_UP_SEMANTIC_MIN_SIM) {
        return { allow: false, reason: `semantic_topic_shift(sim=${sim.toFixed(2)})`, sim };
      }
      return { allow: true, reason: `semantic_hit(sim=${sim.toFixed(2)})`, sim };
    } catch {
      return { allow: true, reason: "embed_fallback" };
    }
  }

  function evaluateChimeIn(groupId, items, cfg = {}, { hasSession = true, sessionIdleMs = 0 } = {}) {
    if (!items || items.length === 0) return { allow: false, reason: "empty" };
    const gid = String(groupId || "").trim();
    const ov = (cfg.groupChimeOverrides && typeof cfg.groupChimeOverrides === "object" && cfg.groupChimeOverrides[gid]) || {};
    const rawProb = (ov.probability !== undefined && ov.probability !== null && ov.probability !== "")
      ? Number(ov.probability)
      : Number(cfg.groupChimeInProbability || 0);
    const baseProb = Math.max(0, Math.min(100, Number.isFinite(rawProb) ? rawProb : 0));
    if (baseProb <= 0) return { allow: false, reason: "prob_zero" };

    const rawCooldownMin = (ov.cooldownMin !== undefined && ov.cooldownMin !== null && ov.cooldownMin !== "")
      ? Number(ov.cooldownMin)
      : (cfg.groupChimeCooldownMin !== undefined && cfg.groupChimeCooldownMin !== null ? Number(cfg.groupChimeCooldownMin) : Math.round(CHIME_COOLDOWN_MS / 60000));
    const cooldownMs = Math.max(0, Math.min(120, Number.isFinite(rawCooldownMin) ? rawCooldownMin : Math.round(CHIME_COOLDOWN_MS / 60000))) * 60 * 1000;

    const rawMaxPerHour = (ov.maxPerHour !== undefined && ov.maxPerHour !== null && ov.maxPerHour !== "")
      ? Number(ov.maxPerHour)
      : (cfg.groupChimeMaxPerHour !== undefined && cfg.groupChimeMaxPerHour !== null ? Number(cfg.groupChimeMaxPerHour) : CHIME_MAX_PER_WINDOW);
    const maxPerHour = Math.max(0, Math.min(60, Number.isFinite(rawMaxPerHour) ? Math.round(rawMaxPerHour) : CHIME_MAX_PER_WINDOW));

    const s = ensureState(groupId);
    const now = nowFn();
    const afterBotSpokeMs = Math.min(CHIME_AFTER_BOT_SPOKE_MS, cooldownMs);
    if (afterBotSpokeMs > 0 && s.lastBotSpokeAt && now - s.lastBotSpokeAt < afterBotSpokeMs) {
      return { allow: false, reason: "recent_bot_spoke" };
    }
    if (cooldownMs > 0 && s.lastChimeSuccessAt && now - s.lastChimeSuccessAt < cooldownMs) {
      return { allow: false, reason: "chime_cooldown" };
    }
    const backoffMs = cooldownMs > 0 ? Math.max(CHIME_NO_REPLY_BACKOFF_MS, cooldownMs) : 0;
    if (backoffMs > 0 && s.lastChimeAttemptAt && now - s.lastChimeAttemptAt < backoffMs) {
      return { allow: false, reason: "no_reply_backoff" };
    }
    s.chimeSuccessTimestamps = s.chimeSuccessTimestamps.filter((ts) => now - ts < CHIME_WINDOW_MS);
    if (maxPerHour > 0 && s.chimeSuccessTimestamps.length >= maxPerHour) {
      return { allow: false, reason: `window_cap(${s.chimeSuccessTimestamps.length}/${maxPerHour})` };
    }
    if (s.humanMsgsSinceBot < CHIME_MIN_HUMAN_MSGS_SINCE_BOT) {
      return { allow: false, reason: `too_few_msgs(${s.humanMsgsSinceBot}/${CHIME_MIN_HUMAN_MSGS_SINCE_BOT})` };
    }

    const ownerQQ = String(cfg.ownerQQ || "").trim();

    // Quality vetoes
    if (isAllAutomatedSenders(items, cfg)) return { allow: false, reason: "automated_bot" };
    if (isOtherBotInteraction(groupId, items, cfg)) return { allow: false, reason: "other_bot_interaction" };
    if (isOnlyMentioningOthers(items, getSelfId(), ownerQQ)) return { allow: false, reason: "mentioning_others" };
    if (isRepeatPlusOneChain(items)) return { allow: false, reason: "repeat_chain" };
    if (items.every((m) => isNoiseOnlyMessage(m.text) || isLowValueFillerText(m.text))) {
      return { allow: false, reason: "low_value_filler" };
    }

    const distinctSpeakers = new Set(items.map((m) => String(m.senderId || "")).filter(Boolean));
    // Avoid barging into a single-speaker direct quote-reply to another human
    if (distinctSpeakers.size === 1 && items.every((m) => m.replyToId && isReplyToOtherHuman(groupId, m.replyToId))) {
      return { allow: false, reason: "private_quote_exchange" };
    }

    const combinedText = items.map((m) => String(m.text || "")).join("\n");
    if (PROFANITY_CONFLICT_RE.test(combinedText)) {
      return { allow: false, reason: "profanity_or_conflict" };
    }
    const cleanLen = stripForQualityCheck(combinedText).length;

    const interestRe = compileChimeKeywordsRegex(cfg.chimeKeywords);
    const hitInterest = Boolean(interestRe && interestRe.test(combinedText));
    const hitOwner = Boolean(
      (ownerQQ && (items.some((m) => String(m.senderId) === ownerQQ) || combinedText.includes(`@${ownerQQ}`)))
      || /老大/.test(combinedText),
    );
    const hitQuestionOrBanter = QUESTION_BANTER_RE.test(combinedText);

    const recentCutoff = now - LIVELY_WINDOW_MS;
    const recentCount = s.recentMsgTimestamps.filter((ts) => ts >= recentCutoff).length;
    const hitLively = distinctSpeakers.size >= 2 || recentCount >= LIVELY_MIN_RECENT_MSGS;

    if (cleanLen < 8 && !hitInterest && !hitOwner && !hitQuestionOrBanter) {
      return { allow: false, reason: "too_short" };
    }

    // Cold-session guard: avoid 0-cache cold starts on generic banter when KV cache is already cold (>=30m or no session)
    const isColdSession = !hasSession || sessionIdleMs >= CHIME_COLD_SESSION_IDLE_MS;
    if (isColdSession && !hitInterest && !hitOwner) {
      return { allow: false, reason: "cold_session_low_signal" };
    }

    let multiplier = 1.0;
    const hints = [];
    if (hitInterest) {
      multiplier *= 2.0;
      hints.push("聊到你擅长的AI/科技或感兴趣的话题");
    }
    if (hitOwner) {
      multiplier *= 2.0;
      hints.push("老大在群里说话/被提到");
    }
    if (hitQuestionOrBanter) {
      multiplier *= 1.8;
      hints.push("群友在提问或抛梗吐槽");
    }
    if (hitLively) {
      multiplier *= 1.5;
      hints.push("群里正在热闹讨论");
    }
    if (hints.length === 0) {
      multiplier *= 0.5;
    }

    const shHour = getShanghaiHour(now);
    if (shHour >= 2 && shHour < 7) {
      multiplier *= 0.5;
    }

    const effectiveProb = Math.min(85, Number((baseProb * multiplier).toFixed(2)));
    const roll = randomFn() * 100;
    if (roll >= effectiveProb) {
      return { allow: false, reason: `roll_miss(${roll.toFixed(1)}>=${effectiveProb})`, effectiveProb, multiplier };
    }

    return {
      allow: true,
      reason: "hit",
      effectiveProb,
      multiplier,
      chimeHint: hints.slice(0, 2).join("；") || "群里正在闲聊，挑个有趣切入点简短插一句",
    };
  }

  return {
    recordBotMessageIds,
    recordInboundGroupMessage,
    isReplyToBot,
    isReplyToOtherHuman,
    recordChimeAttempt,
    recordBotGroupSpoke,
    resetGroup,
    evaluateFollowUp,
    evaluateFollowUpSemantic,
    evaluateChimeIn,
    isKnownOtherBot,
  };
}

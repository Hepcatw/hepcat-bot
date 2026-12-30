import { getDb, isNoMemoryUser } from "../../../shared/memory.mjs";
import { hasSensitiveSecret } from "../../../shared/memory-v2-helpers.mjs";

const QQ = /^[1-9]\d{4,14}$/;
const MESSAGE_ID = /^-?[1-9]\d{0,19}$/;
const SELF = "self", OTHER = "other", UNKNOWN = "unknown";

// Only protocol segments convey an actual mention or quote. A typed nickname
// stays unclassified for the background pass. Never parse CQ pasted inside a
// structured text segment as a protocol instruction.
function inboundSegments(evt) {
  if (Array.isArray(evt.message)) return evt.message;
  const raw = String(evt.raw_message || evt.message || "");
  const segments = [];
  for (const m of raw.matchAll(/\[CQ:(at|reply|forward|node|json|xml)(?:,([^\]]*))?\]/g)) {
    const data = {};
    for (const field of (m[2] || "").split(",")) {
      const [k,v] = field.split("=");
      if (k === "qq" || k === "id") data[k] = v;
    }
    segments.push({type:m[1],data});
  }
  return segments;
}

function ordinary(chatKey, cfg, bot) {
  return !cfg.paused && QQ.test(bot)
    && String(cfg.botQQ || "") === bot
    && /^(?:group|private):[1-9]\d{4,14}$/.test(chatKey);
}

// Keep only routing IDs, never a copy of the sent message, image or voice.
// Invoked once per successfully delivered bubble, before the gateway folds
// text into a single chat_log row.
export function sentAddresses() {
  const recipients = new Set(), quotes = new Set();
  const onSentSegments = segments => {
    for (const seg of segments) {
      if (seg?.type === "at") recipients.add(String(seg.data?.qq || "").trim());
      if (seg?.type === "reply") quotes.add(String(seg.data?.id || "").trim());
    }
  };
  return {recipients,quotes,onSentSegments};
}

// Only the visibility-filtered view supplies user data. A left join against
// the exact ledger key distinguishes hidden rows (all-null) from a cold
// start (no row) without retrieving private content from the archive.
export function quoteAuthorRows(db, chatKey, bot, id) {
  return db.prepare(`SELECT v.sender_id, v.is_bot, v.memory_visible FROM chat_log l
    LEFT JOIN memory_chat_log v ON v.id=l.id
    WHERE l.chat_key=? AND l.bot_id=? AND l.message_id=? LIMIT 2`).all(chatKey,bot,id);
}

export function createAffinityEvidence({getSelfId, chimeEngine, isMessageRecalled}) {
  function quotedSender(chatKey, bot, id) {
    if (!MESSAGE_ID.test(id) || isMessageRecalled(id)) return "";
    const rows = quoteAuthorRows(getDb(),chatKey,bot,id);
    if (rows.length > 1) return "";
    const group = chatKey.startsWith("group:") && chatKey.slice(6);
    // A split bot reply has one persisted row but several OneBot message IDs.
    const sent = group && chimeEngine.isReplyToBot(group,id);
    if (!rows.length) return sent ? bot : "";
    const row = rows[0];
    if (!row.memory_visible || isNoMemoryUser(row.sender_id)) return "";
    if (row.sender_id === bot || row.sender_id === "bot") return bot;
    return !sent && !row.is_bot && QQ.test(row.sender_id) ? row.sender_id : "";
  }

  function incoming(evt, chatKey, cfg, text) {
    try {
      const bot = String(getSelfId() || ""), uid = String(evt.user_id || "");
      if (!ordinary(chatKey,cfg,bot) || uid === bot || !QQ.test(uid)
          || (chatKey.startsWith("private:") && chatKey !== "private:"+uid)) return {};
      // A protocol reply ID is needed by access checks even in unscored
      // conversations. Do not infer an affinity target for those rows.
      const scoring = cfg.affinityEnabled !== false && cfg.memoryDistillEnabled !== false
        && !cfg.dryRun && uid !== String(cfg.ownerQQ);
      const excluded = scoring ? {affinityTarget:UNKNOWN} : {};
      if ((evt.self_id && String(evt.self_id) !== bot) || hasSensitiveSecret(text)
          || chimeEngine.isKnownOtherBot(uid,cfg) || isNoMemoryUser(uid)) return excluded;
      const targets = new Set(), quotes = new Set();
      for (const seg of inboundSegments(evt)) {
        if (["forward","node","json","xml"].includes(seg?.type)) return excluded;
        if (seg?.type === "at") targets.add(String(seg.data?.qq || "").trim());
        if (seg?.type === "reply") quotes.add(String(seg.data?.id || "").trim());
      }
      if (quotes.size > 1) return excluded;
      const [replyToId] = quotes;
      if (!scoring) return MESSAGE_ID.test(replyToId) ? {replyToId} : {};
      if (quotes.size) {
        if (!MESSAGE_ID.test(replyToId)) return {affinityTarget:UNKNOWN};
        targets.add(quotedSender(chatKey,bot,replyToId));
      }
      const [target] = targets;
      const affinityTarget = !targets.size ? ""
        : targets.size !== 1 || !QQ.test(target) ? UNKNOWN : target === bot ? SELF : OTHER;
      return replyToId ? {affinityTarget,replyToId} : {affinityTarget};
    } catch {
      // A metadata failure must never drop a message or turn uncertainty into a hit.
      return {affinityTarget:UNKNOWN};
    }
  }

  function outgoing(chatKey, cfg, relay, sent, text) {
    try {
      const bot = String(getSelfId() || "");
      if (!ordinary(chatKey,cfg,bot) || hasSensitiveSecret(text)
          || chatKey !== relay.targetType + ":" + relay.targetId) return {};
      const batch = relay.batchItems || [];
      if (batch.some(m => isNoMemoryUser(m.senderId))) return {};
      const recipients = new Set(sent.recipients);
      for (const id of sent.quotes) recipients.add(quotedSender(chatKey,bot,id));
      if (relay.targetType === "private") recipients.add(String(relay.targetId || ""));
      // Unquoted group messages only have an attributable addressee if one
      // participant summoned the bot. Never pick the last speaker by time.
      if (!recipients.size && relay.targetType === "group") {
        for (const m of batch) {
          if (m.mentionedSelf || m.repliedToBot || chimeEngine.isValidNameMention(relay.targetId,[m],cfg)) {
            if (!m.logId || !m.messageId || isMessageRecalled(m.messageId) || m.forwardIds?.length
                || (m.replyToId && !m.repliedToBot)
                || hasSensitiveSecret(m.text)) return {};
            recipients.add(String(m.senderId || ""));
          }
        }
      }
      const [uid] = recipients;
      if (recipients.size !== 1 || !QQ.test(uid) || uid === bot
          || isNoMemoryUser(uid) || chimeEngine.isKnownOtherBot(uid,cfg)) return {};
      return sent.quotes.size === 1
        ? {botReplyTo:uid, replyToId:[...sent.quotes][0]} : {botReplyTo:uid};
    } catch {
      return {};
    }
  }
  return {incoming,outgoing};
}

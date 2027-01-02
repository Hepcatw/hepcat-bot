import { oneBotMediaId } from "./media-source.mjs";

export async function callOneBotApi(conn, action, params = {}, timeoutMs = 8000) {
  const baseUrl = String(conn?.httpUrl || "http://127.0.0.1:3000").replace(/\/+$/, "");
  const cleanAction = String(action || "").replace(/^\/+/, "");
  const headers = {
    "Content-Type": "application/json",
  };
  if (conn?.httpToken) {
    headers.Authorization = `Bearer ${conn.httpToken}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/${cleanAction}`, {
      method: "POST",
      headers,
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`OneBot HTTP ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    if (data && data.status === "failed") {
      throw new Error(data.wording || data.message || `OneBot action ${cleanAction} failed (retcode=${data.retcode})`);
    }
    return data?.data ?? data;
  } finally {
    clearTimeout(timer);
  }
}

export async function getLoginInfo(conn) {
  return callOneBotApi(conn, "get_login_info", {});
}

export async function getMsg(conn, messageId) {
  const numId = Number(messageId);
  return callOneBotApi(conn, "get_msg", { message_id: Number.isFinite(numId) ? numId : String(messageId || "") });
}

export async function getForwardMsg(conn, id) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  try {
    return await callOneBotApi(conn, "get_forward_msg", { id: cleanId, message_id: cleanId });
  } catch {
    return await callOneBotApi(conn, "get_forward_msg", { message_id: cleanId });
  }
}

export async function sendPrivateMsg(conn, userId, messageSegments) {
  return callOneBotApi(conn, "send_private_msg", {
    user_id: Number(userId) || String(userId),
    message: messageSegments,
  });
}

export async function sendPrivateForwardMsg(conn, userId, nodes = []) {
  return callOneBotApi(conn, "send_private_forward_msg", {
    user_id: Number(userId) || String(userId),
    messages: nodes,
  });
}

export async function sendGroupMsg(conn, groupId, messageSegments) {
  return callOneBotApi(conn, "send_group_msg", {
    group_id: Number(groupId) || String(groupId),
    message: messageSegments,
  });
}

export async function sendPoke(conn, { userId, groupId }) {
  const params = { user_id: Number(userId) || String(userId) };
  if (groupId) params.group_id = Number(groupId) || String(groupId);
  return callOneBotApi(conn, "send_poke", params);
}

export async function setMsgEmojiLike(conn, { messageId, emojiId, set = true }) {
  return callOneBotApi(conn, "set_msg_emoji_like", {
    message_id: Number(messageId) || String(messageId),
    emoji_id: String(emojiId),
    set: Boolean(set),
  });
}

export async function setGroupBan(conn, { groupId, userId, durationSec = 600 }) {
  return callOneBotApi(conn, "set_group_ban", {
    group_id: Number(groupId) || String(groupId),
    user_id: Number(userId) || String(userId),
    duration: Math.max(0, Number(durationSec) || 0),
  });
}

export async function setGroupCard(conn, { groupId, userId, card = "" }) {
  return callOneBotApi(conn, "set_group_card", {
    group_id: Number(groupId) || String(groupId),
    user_id: Number(userId) || String(userId),
    card: String(card || ""),
  });
}

export async function setGroupSpecialTitle(conn, { groupId, userId, title = "" }) {
  return callOneBotApi(conn, "set_group_special_title", {
    group_id: Number(groupId) || String(groupId),
    user_id: Number(userId) || String(userId),
    special_title: String(title || ""),
  });
}

export async function setGroupKick(conn, { groupId, userId, rejectAddRequest = false }) {
  return callOneBotApi(conn, "set_group_kick", {
    group_id: Number(groupId) || String(groupId),
    user_id: Number(userId) || String(userId),
    reject_add_request: Boolean(rejectAddRequest),
  });
}

const CODE_SPAN_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;
const INLINE_MENTION_RE = /\[CQ:at,qq=([1-9]\d{4,14})(?:,[^\]]*)?\]|(?<![A-Za-z0-9._%+/\-])@([1-9]\d{4,14})(?![0-9A-Za-z_]|\.[A-Za-z0-9])/gi;

function pushTextSegment(segments, text) {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === "text") {
    last.data.text += text;
  } else {
    segments.push({ type: "text", data: { text } });
  }
}

export function parseTextWithMentions(rawText) {
  const s = String(rawText ?? "");
  if (!s) return [];
  const segments = [];
  const parts = s.split(CODE_SPAN_RE);
  for (let i = 0; i < parts.length; i++) {
    const chunk = parts[i];
    if (!chunk) continue;
    if (i % 2 === 1) {
      pushTextSegment(segments, chunk);
      continue;
    }
    let lastIndex = 0;
    INLINE_MENTION_RE.lastIndex = 0;
    let m;
    while ((m = INLINE_MENTION_RE.exec(chunk)) !== null) {
      if (m.index > lastIndex) {
        pushTextSegment(segments, chunk.slice(lastIndex, m.index));
      }
      const qq = m[1] || m[2];
      segments.push({ type: "at", data: { qq } });
      const endIdx = m.index + m[0].length;
      const nextChar = chunk.slice(endIdx, endIdx + 1);
      if (nextChar && !/[\s\p{P}\p{S}]/u.test(nextChar)) {
        pushTextSegment(segments, " ");
      }
      lastIndex = endIdx;
    }
    if (lastIndex < chunk.length) {
      pushTextSegment(segments, chunk.slice(lastIndex));
    }
  }
  return segments;
}

export function buildMessageSegments({ text, replyToMessageId, atUserId, parseMentions = false }) {
  const segments = [];
  if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== "") {
    segments.push({ type: "reply", data: { id: String(replyToMessageId).trim() } });
  }
  const bodyText = String(text ?? "");
  const bodySegments = parseMentions
    ? parseTextWithMentions(bodyText)
    : [{ type: "text", data: { text: bodyText } }];
  const cleanAt = atUserId !== undefined && atUserId !== null ? String(atUserId).trim() : "";
  if (cleanAt !== "") {
    const first = bodySegments[0];
    const alreadyLeadingAt = Boolean(first && first.type === "at" && String(first.data?.qq || "") === cleanAt);
    if (!alreadyLeadingAt) {
      segments.push({ type: "at", data: { qq: cleanAt } });
      if (!first || first.type !== "text" || !/^\s/.test(first.data?.text || "")) {
        pushTextSegment(segments, " ");
      }
    }
  }
  for (const seg of bodySegments) {
    if (seg.type === "text") {
      pushTextSegment(segments, seg.data.text);
    } else {
      segments.push(seg);
    }
  }
  if (segments.length === 0) {
    segments.push({ type: "text", data: { text: "" } });
  }
  return segments;
}

export function buildImageSegment(fileOrUrl, { sticker = true } = {}) {
  const data = { file: String(fileOrUrl || "") };
  if (sticker) {
    data.sub_type = 1;
    data.subType = 1;
  }
  return [{ type: "image", data }];
}

// Split the CQ arguments first. Decode once, keeping literal "&amp;#91;"
// distinct from a bracket and preserving the original segmented IDs.
function cqMediaFile(value) {
  return value.replace(/&#91;/g, "[").replace(/&#93;/g, "]").replace(/&amp;/g, "&").trim();
}

export function extractAnyImagesFromEvent(evt) {
  const out = [];
  const segs = Array.isArray(evt?.message) ? evt.message : [];
  for (const seg of segs) {
    if (!seg || typeof seg !== "object") continue;
    if (seg.type === "image" || seg.type === "mface") {
      const d = seg.data && typeof seg.data === "object" ? seg.data : {};
      const url = String(d.url || "").trim();
      const file = String(d.file || "").trim();
      const pathStr = String(d.path || "").trim();
      if (url || pathStr || file) {
        out.push({
          url: url || ( /^https?:\/\/|^file:\/\//i.test(file) ? file : "" ),
          file,
          path: pathStr,
          note: String(d.summary || ""),
        });
      }
    }
  }
  if (out.length === 0) {
    const raw = typeof evt?.message === "string" ? evt.message : String(evt?.raw_message || "");
    const cqRe = /\[CQ:(?:image|mface),([^\]]+)\]/gi;
    let m;
    while ((m = cqRe.exec(raw)) !== null) {
      const body = m[1] || "";
      const urlMatch = body.match(/(?:^|,)url=([^,\]]+)/i);
      const fileMatch = body.match(/(?:^|,)file=([^,\]]+)/i);
      const url = urlMatch ? urlMatch[1].replace(/&amp;/g, "&").trim() : "";
      const file = fileMatch ? cqMediaFile(fileMatch[1]) : "";
      if (url || file) {
        out.push({ url, file, path: "", note: "" });
      }
    }
  }
  return out;
}

export async function getImageInfo(conn, file) {
  if (!oneBotMediaId(file)) return null;
  return callOneBotApi(conn, "get_image", { file: String(file || "") });
}

export function extractEventTextAndMentions(evt, selfId) {
  const rawSegments = Array.isArray(evt?.message) ? evt.message : null;
  let text = "";
  let mentionedSelf = false;
  let replyToId = null;

  if (rawSegments) {
    const parts = [];
    for (const seg of rawSegments) {
      if (!seg || typeof seg !== "object") continue;
      if (seg.type === "text") {
        parts.push(String(seg.data?.text || ""));
      } else if (seg.type === "at") {
        const qq = String(seg.data?.qq || "");
        if (selfId && qq === String(selfId)) {
          mentionedSelf = true;
          parts.push(`@${qq}`);
        } else if (qq === "all") {
          parts.push("@全体成员");
        } else {
          parts.push(`@${qq}`);
        }
      } else if (seg.type === "reply") {
        replyToId = seg.data?.id ? String(seg.data.id) : null;
      } else if (seg.type === "image") {
        const sum = String(seg.data?.summary || "").trim();
        const isGeneric = !sum || /^\[?(?:图片|动画表情|表情|商城表情)\]?$/.test(sum);
        parts.push(!isGeneric ? `[图片:${sum}]` : "[图片]");
      } else if (seg.type === "face") {
        parts.push("[表情]");
      } else if (seg.type === "mface") {
        const sum = String(seg.data?.summary || "").trim();
        const isGeneric = !sum || /^\[?(?:图片|动画表情|表情|商城表情)\]?$/.test(sum);
        parts.push(!isGeneric ? `[商城表情:${sum}]` : "[商城表情]");
      } else if (seg.type === "record") {
        parts.push("[语音]");
      } else if (seg.type === "video") {
        parts.push("[视频]");
      } else if (seg.type === "forward") {
        parts.push("[合并转发]");
      } else {
        parts.push(`[${seg.type}]`);
      }
    }
    text = parts.join("").trim();
  } else {
    const raw = String(evt?.raw_message || (typeof evt?.message === "string" ? evt.message : "") || "");
    if (selfId) {
      const escapedSelf = String(selfId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\[CQ:at,(?:[^\\]]*,)?qq=${escapedSelf}(?:,|\\])`, "i").test(raw)) {
        mentionedSelf = true;
      }
    }
    const cqReplyMatch = raw.match(/\[CQ:reply,([^\]]+)\]/i);
    if (cqReplyMatch) {
      const idMatch = cqReplyMatch[1].match(/(?:^|,)id=([^,\]]+)/i);
      if (idMatch && idMatch[1]) replyToId = idMatch[1].trim();
    }
    text = raw.trim().replace(/\[CQ:[^\]]+\]/g, (m) => {
      if (/^\[CQ:at,/i.test(m)) {
        const qqMatch = m.slice(1, -1).match(/(?:^|,)qq=([^,\]]+)/i);
        const q = qqMatch ? qqMatch[1].trim() : "";
        if (q === "all") return "@全体成员";
        return q ? `@${q}` : "";
      }
      if (/^\[CQ:image/i.test(m)) return "[图片]";
      if (/^\[CQ:mface/i.test(m)) return "[商城表情]";
      if (/^\[CQ:video/i.test(m)) return "[视频]";
      if (/^\[CQ:record/i.test(m)) return "[语音]";
      if (/^\[CQ:face/i.test(m)) return "[表情]";
      if (/^\[CQ:forward/i.test(m)) return "[合并转发]";
      return "";
    }).trim();
  }

  const images = [];
  const videos = [];
  const audios = [];
  const forwardIds = [];
  if (rawSegments) {
    for (const seg of rawSegments) {
      if (!seg || typeof seg !== "object") continue;
      if (seg.type === "forward") {
        const fid = String(seg.data?.id || seg.data?.resid || seg.data?.res_id || "").trim();
        if (fid) forwardIds.push(fid);
        continue;
      }
      if (seg.type === "record") {
        const d = seg.data && typeof seg.data === "object" ? seg.data : {};
        const url = String(d.url || "").trim();
        const file = String(d.file || "").trim();
        const pathStr = String(d.path || "").trim();
        if (url || pathStr || file) {
          audios.push({
            url: url || (/^https?:\/\//i.test(file) ? file : ""),
            file,
            path: pathStr,
          });
        }
        continue;
      }
      if (seg.type === "video") {
        const d = seg.data && typeof seg.data === "object" ? seg.data : {};
        const url = String(d.url || "").trim();
        const file = String(d.file || "").trim();
        const pathStr = String(d.path || "").trim();
        if (url || pathStr || file) {
          videos.push({
            url: url || (/^https?:\/\//i.test(file) ? file : ""),
            file,
            path: pathStr,
          });
        }
        continue;
      }
      if (seg.type === "image" || seg.type === "mface") {
        const d = seg.data && typeof seg.data === "object" ? seg.data : {};
        const url = String(d.url || "").trim();
        const file = String(d.file || "").trim();
        const summary = String(d.summary || "").trim();
        const isSticker = seg.type === "mface" || d.sub_type === 1 || d.subType === 1 || Boolean(d.emoji_id);
        const hasUsefulSummary = Boolean(summary) && !/^\[?(?:图片|动画表情|表情|商城表情)\]?$/.test(summary);
        // Skip downloading ordinary stickers that already carry a descriptive summary (saves a full 2-turn vision roundtrip)
        if (isSticker && hasUsefulSummary) continue;
        if (url || file) {
          images.push({ url, file, summary });
        }
      }
    }
  } else {
    const raw = typeof evt?.message === "string" ? evt.message : String(evt?.raw_message || "");
    const cqImgRe = /\[CQ:(image|mface),([^\]]+)\]/gi;
    let m;
    while ((m = cqImgRe.exec(raw)) !== null) {
      const cqType = String(m[1] || "").toLowerCase();
      const body = m[2] || "";
      const urlMatch = body.match(/(?:^|,)url=([^,\]]+)/i);
      const fileMatch = body.match(/(?:^|,)file=([^,\]]+)/i);
      const sumMatch = body.match(/(?:^|,)summary=([^,\]]+)/i);
      const subTypeMatch = body.match(/(?:^|,)sub_?[tT]ype=([^,\]]+)/i);
      const emojiMatch = body.match(/(?:^|,)emoji_id=([^,\]]+)/i);
      const url = urlMatch ? urlMatch[1].replace(/&amp;/g, "&").trim() : "";
      const file = fileMatch ? cqMediaFile(fileMatch[1]) : "";
      const summary = sumMatch ? cqMediaFile(sumMatch[1]) : "";
      const isSticker = cqType === "mface" || (subTypeMatch && subTypeMatch[1].trim() === "1") || Boolean(emojiMatch);
      const hasUsefulSummary = Boolean(summary) && !/^\[?(?:图片|动画表情|表情|商城表情)\]?$/.test(summary);
      if (isSticker && hasUsefulSummary) continue;
      if (url || file) {
        images.push({ url, file, summary });
      }
    }
    const cqFwdRe = /\[CQ:forward,([^\]]+)\]/gi;
    while ((m = cqFwdRe.exec(raw)) !== null) {
      const body = m[1] || "";
      const idMatch = body.match(/(?:^|,)(?:id|resid|res_id)=([^,\]]+)/i);
      const fid = idMatch ? cqMediaFile(idMatch[1]) : "";
      if (fid) forwardIds.push(fid);
    }
    const cqVidRe = /\[CQ:video,([^\]]+)\]/gi;
    while ((m = cqVidRe.exec(raw)) !== null) {
      const body = m[1] || "";
      const urlMatch = body.match(/(?:^|,)url=([^,\]]+)/i);
      const fileMatch = body.match(/(?:^|,)file=([^,\]]+)/i);
      const url = urlMatch ? urlMatch[1].replace(/&amp;/g, "&").trim() : "";
      const file = fileMatch ? cqMediaFile(fileMatch[1]) : "";
      if (url || file) {
        videos.push({ url, file, path: "" });
      }
    }
    const cqRecRe = /\[CQ:record,([^\]]+)\]/gi;
    while ((m = cqRecRe.exec(raw)) !== null) {
      const body = m[1] || "";
      const urlMatch = body.match(/(?:^|,)url=([^,\]]+)/i);
      const fileMatch = body.match(/(?:^|,)file=([^,\]]+)/i);
      const url = urlMatch ? urlMatch[1].replace(/&amp;/g, "&").trim() : "";
      const file = fileMatch ? cqMediaFile(fileMatch[1]) : "";
      if (url || file) {
        audios.push({ url, file, path: "" });
      }
    }
  }

  return { text, mentionedSelf, replyToId, images, videos, audios, forwardIds };
}

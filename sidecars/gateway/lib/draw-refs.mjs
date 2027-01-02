import { isSafeChatRefImage, parseDrawSpec } from "../../../shared/gen-image.mjs";

export const RECENT_CHAT_IMAGE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_CHAT_IMAGES = 2;

function cleanIds(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((x) => String(x || "").trim()).filter(Boolean))];
}

function normalizeEntry(item, { fallbackSenderIds = [], fallbackMsgIds = [], validatePath }) {
  const rawPath = typeof item === "string" ? item : item?.path;
  const safePath = validatePath(rawPath);
  if (!safePath) return null;
  const msgIds = cleanIds(typeof item === "object" && item?.msgIds ? item.msgIds : fallbackMsgIds);
  const authorUids = cleanIds(typeof item === "object" && item?.authorUids ? item.authorUids : fallbackSenderIds);
  const quoterUid = typeof item === "object" && item?.quoterUid
    ? String(item.quoterUid).trim()
    : (fallbackSenderIds.length === 1 ? String(fallbackSenderIds[0]).trim() : "");
  const manualBlockedAllowed = Boolean(typeof item === "object" && item?.manualBlockedAllowed);
  return { path: safePath, msgIds, authorUids, quoterUid, manualBlockedAllowed };
}

export function createRecentChatImageStore({
  ttlMs = RECENT_CHAT_IMAGE_TTL_MS,
  maxImages = DEFAULT_MAX_CHAT_IMAGES,
  validatePath = (p) => isSafeChatRefImage(p),
  isRecalled = () => false,
  isScopeAllowed = () => true,
  isExcluded = () => false,
  isBlocked = () => false,
  getBlockedEntry = () => null,
  isExplicitNoMemory = () => false,
} = {}) {
  const store = new Map(); // chatKey -> { entries: Entry[], at: number }

  function isEntryAllowed(chatKey, entry, { ownerQQ = "" } = {}) {
    if (!entry || !validatePath(entry.path)) return false;
    if (!isScopeAllowed(chatKey)) return false;
    if ((entry.msgIds || []).some((id) => isRecalled(id))) return false;
    const ownerStr = String(ownerQQ || "").trim();

    if (entry.quoterUid && (!ownerStr || entry.quoterUid !== ownerStr)) {
      if (isBlocked(entry.quoterUid) || isExcluded(entry.quoterUid)) return false;
    }

    const authors = Array.isArray(entry.authorUids) ? entry.authorUids.filter(Boolean) : [];
    if (entry.manualBlockedAllowed && authors.length === 0) return false;

    for (const uid of authors) {
      if (ownerStr && uid === ownerStr) continue;
      if (entry.manualBlockedAllowed) {
        try {
          const blk = getBlockedEntry(uid);
          if (!blk || blk.category !== "manual") return false;
          if (isExplicitNoMemory(uid)) return false;
        } catch {
          return false;
        }
      } else {
        if (isExcluded(uid) || isBlocked(uid)) return false;
      }
    }
    return true;
  }

  function record(chatKey, items, {
    isOwnerWorkMode = false,
    hadExplicitImages = false,
    fallbackSenderIds = [],
    fallbackMsgIds = [],
    now = Date.now(),
  } = {}) {
    const cleanFallbackSenders = cleanIds(fallbackSenderIds);
    const cleanFallbackMsgs = cleanIds(fallbackMsgIds);
    const rawHasImages = Boolean(hadExplicitImages) || (Array.isArray(items) && items.length > 0);
    const entries = [];
    const seen = new Set();
    for (const item of Array.isArray(items) ? items : []) {
      if (entries.length >= maxImages) break;
      const norm = normalizeEntry(item, {
        fallbackSenderIds: cleanFallbackSenders,
        fallbackMsgIds: cleanFallbackMsgs,
        validatePath,
      });
      if (!norm || seen.has(norm.path)) continue;
      seen.add(norm.path);
      entries.push(norm);
    }
    if (!isOwnerWorkMode) {
      if (entries.length > 0) {
        store.set(chatKey, { entries, at: now });
      } else if (rawHasImages) {
        store.delete(chatKey);
      }
    }
    return { entries, hadExplicitImages: rawHasImages };
  }

  function resolveForDraw(chatKey, turnState, { ownerQQ = "", now = Date.now() } = {}) {
    const turnEntries = Array.isArray(turnState)
      ? turnState
      : (Array.isArray(turnState?.entries) ? turnState.entries : []);
    const hadExplicit = Array.isArray(turnState)
      ? turnState.length > 0
      : (Boolean(turnState?.hadExplicitImages) || turnEntries.length > 0);
    if (hadExplicit) {
      return turnEntries
        .filter((e) => isEntryAllowed(chatKey, e, { ownerQQ }))
        .map((e) => e.path)
        .slice(0, maxImages);
    }

    const rec = store.get(chatKey);
    if (!rec) return [];
    if (now - rec.at > ttlMs) {
      store.delete(chatKey);
      return [];
    }
    const validCached = rec.entries.filter((e) => isEntryAllowed(chatKey, e, { ownerQQ }));
    if (validCached.length === 0) {
      store.delete(chatKey);
      return [];
    }
    if (validCached.length !== rec.entries.length) {
      store.set(chatKey, { entries: validCached, at: rec.at });
    }
    return validCached.map((e) => e.path).slice(0, maxImages);
  }

  function onRecall(chatKey, messageId) {
    const mid = String(messageId || "").trim();
    if (!mid) return;
    const rec = store.get(chatKey);
    if (!rec) return;
    const remaining = rec.entries.filter((e) => !(e.msgIds || []).includes(mid));
    if (remaining.length === 0) store.delete(chatKey);
    else if (remaining.length !== rec.entries.length) store.set(chatKey, { entries: remaining, at: rec.at });
  }

  function clear(chatKey) {
    store.delete(chatKey);
  }

  function reap({ ownerQQ = "", now = Date.now() } = {}) {
    for (const [key, rec] of [...store.entries()]) {
      if (now - rec.at > ttlMs || !isScopeAllowed(key)) {
        store.delete(key);
        continue;
      }
      const valid = rec.entries.filter((e) => isEntryAllowed(key, e, { ownerQQ }));
      if (valid.length === 0) store.delete(key);
      else if (valid.length !== rec.entries.length) store.set(key, { entries: valid, at: rec.at });
    }
  }

  return {
    record,
    resolveForDraw,
    onRecall,
    clear,
    reap,
    get size() { return store.size; },
  };
}

export function buildDrawCliArgs(drawSpec, {
  targetType,
  targetId,
  defaultSelfRef,
  chatImages = [],
  skipStartSticker = false,
  includeBg = true,
  validatePath = (p) => isSafeChatRefImage(p),
} = {}) {
  const parsed = parseDrawSpec(drawSpec);
  if (parsed.isPlaceholder || !parsed.prompt) return null;
  const safeChatRefs = parsed.useImg
    ? (Array.isArray(chatImages) ? chatImages : []).map((p) => validatePath(p)).filter(Boolean).slice(0, DEFAULT_MAX_CHAT_IMAGES)
    : [];
  const cliArgs = includeBg ? ["--bg"] : [];
  if (skipStartSticker) cliArgs.push("--no-start-sticker");
  if (parsed.useRef && defaultSelfRef) cliArgs.push("--self-ref", String(defaultSelfRef));
  for (const chatImg of safeChatRefs) cliArgs.push("--chat-ref", chatImg);
  cliArgs.push(targetType === "group" ? "--send-group" : "--send-private", String(targetId));
  cliArgs.push("--", parsed.prompt);
  return { cliArgs, parsed, safeChatRefs };
}

// Unified session-scoped QQ identity resolution and safe leading-subject TA projection.
// Database rows stay raw for provenance, evidence verification, and rollback safety;
// retrieval, verification, prompt injection, and Persona Wall presentation bind live QQ identity dynamically.
import { hasSensitiveSecret, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";
import { scopePeer } from "./memory-privacy.mjs";

export const QQ_ID_RE = /^\d{5,15}$/;

export function foldIdentityName(value) {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

export function prevCodePointChar(str, idx) {
  if (idx <= 0) return "";
  const lo = str.charCodeAt(idx - 1);
  if (lo >= 0xDC00 && lo <= 0xDFFF && idx >= 2) {
    const hi = str.charCodeAt(idx - 2);
    if (hi >= 0xD800 && hi <= 0xDBFF) return str.slice(idx - 2, idx);
  }
  return str[idx - 1];
}

export function nextCodePointChar(str, idx) {
  if (idx >= str.length) return "";
  const cp = str.codePointAt(idx);
  return cp > 0xFFFF ? str.slice(idx, idx + 2) : str[idx];
}

/**
 * Pure structural literal-name matcher with NFKC/case folding, Unicode codepoint lengths & neighbors,
 * independent head/tail ASCII word boundaries (prevents "ab" in "table" AND "a.b" in "data.base"),
 * and strict double-sided structural boundaries for single characters (prevents "a" in "我爱a吗"
 * and "𠀀" in "𠀀x", while allowing symbols/emoji like "😀鼠😀").
 */
export function matchesIdentityLiteral(text, candidate, { allowSingleChar = false, requireBoundary = false } = {}) {
  const needle = foldIdentityName(candidate);
  if (!needle) return false;
  const chars = [...needle];
  const cpLen = chars.length;
  if (cpLen === 1 && !allowSingleChar) return false;
  const hay = foldIdentityName(text);
  if (!hay) return false;
  const isStrictBound = (ch) => !ch || /[\s\p{P}\p{S}]/u.test(ch);
  const isAsciiWord = (ch) => /^[a-z0-9_]$/i.test(ch);
  const strictSingle = cpLen === 1 || requireBoundary;
  const headAscii = !strictSingle && isAsciiWord(chars[0]);
  const tailAscii = !strictSingle && isAsciiWord(chars[cpLen - 1]);
  let pos = 0;
  for (let idx = hay.indexOf(needle, pos); idx >= 0; idx = hay.indexOf(needle, pos)) {
    if (!strictSingle && !headAscii && !tailAscii) return true;
    const left = prevCodePointChar(hay, idx);
    const right = nextCodePointChar(hay, idx + needle.length);
    if (strictSingle) {
      if (isStrictBound(left) && isStrictBound(right)) return true;
    } else {
      const okL = !headAscii || !left || !isAsciiWord(left);
      const okR = !tailAscii || !right || !isAsciiWord(right);
      if (okL && okR) return true;
    }
    pos = idx + needle.length;
  }
  return false;
}

/**
 * Remove only boundary-valid occurrences of multi-char identity names (longest first, NFKC + case-folded)
 * so short ASCII or dotted names (e.g. "ab", "a.b") never carve substrings out of unrelated words ("table", "data.base").
 */
export function stripIdentityLiterals(text, excludeNames = []) {
  let s = String(text || "").normalize("NFKC").toLowerCase();
  const unique = [...new Set(
    (Array.isArray(excludeNames) ? excludeNames : [])
      .map((n) => foldIdentityName(n))
      .filter((n) => [...n].length >= 2)
  )].sort((a, b) => b.length - a.length);
  const isAsciiWord = (ch) => /^[a-z0-9_]$/i.test(ch);
  for (const needle of unique) {
    const chars = [...needle];
    const headAscii = isAsciiWord(chars[0]);
    const tailAscii = isAsciiWord(chars[chars.length - 1]);
    let out = "", pos = 0;
    for (let idx = s.indexOf(needle, pos); idx >= 0; idx = s.indexOf(needle, pos)) {
      const left = prevCodePointChar(s, idx);
      const right = nextCodePointChar(s, idx + needle.length);
      const okL = !headAscii || !left || !isAsciiWord(left);
      const okR = !tailAscii || !right || !isAsciiWord(right);
      if (okL && okR) out += s.slice(pos, idx) + " ";
      else out += s.slice(pos, idx + needle.length);
      pos = idx + needle.length;
    }
    s = out + s.slice(pos);
  }
  return s;
}

export function cleanIdentityText(value, max = 32) {
  if (typeof value !== "string") return "";
  const clean = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replaceAll("<", "＜")
    .replaceAll(">", "＞")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max)
    .replace(/[\uD800-\uDBFF]$/, "");
  if (!clean || hasSensitiveSecret(clean)) return "";
  return clean;
}

function isSafeSubjectName(name) {
  const clean = cleanIdentityText(name, 32);
  if (!clean || /^[\d\p{P}\p{S}\s]+$/u.test(clean)) return false;
  return [...clean].length >= 2;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiIdentChar(ch) {
  return Boolean(ch && /[A-Za-z0-9_-]/.test(ch));
}

/**
 * Strip an unambiguous leading self-subject prefix from a stripped memory body (single-pass).
 * Pure structural rules only (zero Chinese word-list regexes):
 * never performs global replaceAll, never strips single-char nicknames without a matching (QQ),
 * never strips arbitrary leading prefixes before (QQ) unless exact known self-name or empty,
 * never strips names in `avoidNames` (same-name collision), and never matches technical English words like TAP/Tailscale.
 */
export function stripSelfSubjectCore(rawBody, {
  uid = "",
  names = [],
  allowPronouns = false,
  allowTA = true,
  avoidNames = null,
} = {}) {
  const body = stripLeadingMemoryTs(String(rawBody || "")).trim();
  if (!body) return { matched: false, kind: "", rest: "" };
  const cleanUid = QQ_ID_RE.test(String(uid || "").trim()) ? String(uid).trim() : "";
  const blocked = typeof avoidNames?.has === "function" ? avoidNames : new Set(Array.isArray(avoidNames) ? avoidNames.map(foldIdentityName) : []);
  const knownFolded = new Set(
    (Array.isArray(names) ? names : [])
      .map((n) => foldIdentityName(cleanIdentityText(n, 32)))
      .filter(Boolean),
  );

  const stripColon = (s) => s.replace(/^[：:]\s*/u, "").trimStart();

  // 1) Explicit leading `Name(uid)` / `Name（uid）` / `（QQ: uid）` where digits strictly match `cleanUid`.
  //    Pure structural identity check: lead must be empty or strictly match a known name of this person.
  if (cleanUid) {
    const qqRe = new RegExp(
      `^([^\\s，,。；;：:、！？!?()（）]{0,24})\\s*[（(](?:QQ[号]?[：:\\s]*)?${escapeRegExp(cleanUid)}[）)](?:[：:]\\s*)?`,
      "iu",
    );
    const m = body.match(qqRe);
    if (m) {
      const lead = String(m[1] || "").trim();
      const leadOk = !lead || knownFolded.has(foldIdentityName(lead));
      const rest = stripColon(body.slice(m[0].length));
      if (leadOk && rest) {
        // Also peel a redundant leading TA right after `学长(745824406)：TA喜欢...`
        const afterTa = allowTA ? rest.match(/^ta(?![A-Za-z0-9_-])(?:[：:]\s*)?/iu) : null;
        const finalRest = afterTa ? stripColon(rest.slice(afterTa[0].length)) : rest;
        if (finalRest && [...finalRest].length >= 2) {
          return { matched: true, kind: "qq", rest: finalRest };
        }
      }
    }
  }

  // 2) Explicit leading `TA` (not followed by ASCII identifier char so TAP/Tailscale/TA1 stay untouched).
  if (allowTA) {
    const taMatch = body.match(/^ta(?![A-Za-z0-9_-])(?:[：:]\s*)?/iu);
    if (taMatch) {
      const rest = stripColon(body.slice(taMatch[0].length));
      if (rest && [...rest].length >= 2) {
        return { matched: true, kind: "ta", rest };
      }
    }
  }

  // 3) Leading known self-name (longest first, >= 2 chars, not colliding with another room member).
  const candidateNames = [...new Set(
    (Array.isArray(names) ? names : [])
      .map((n) => cleanIdentityText(n, 32))
      .filter((n) => isSafeSubjectName(n) && !blocked.has(foldIdentityName(n))),
  )].sort((a, b) => b.length - a.length);

  const foldedBody = body.normalize("NFKC");
  const lowerBody = foldedBody.toLowerCase();
  for (const name of candidateNames) {
    const normName = name.normalize("NFKC");
    const lowerName = normName.toLowerCase();
    if (!lowerBody.startsWith(lowerName)) continue;
    const nextChar = foldedBody[normName.length] || "";
    if (isAsciiIdentChar(normName.at(-1)) && isAsciiIdentChar(nextChar)) continue;
    // Skip if followed by a DIFFERENT QQ in parens (e.g. another person with same name)
    const afterParen = foldedBody.slice(normName.length).match(/^\s*[（(](?:QQ[号]?[：:\s]*)?(\d{5,15})[）)]/iu);
    if (afterParen && cleanUid && afterParen[1] !== cleanUid) continue;
    const afterRaw = stripColon(foldedBody.slice(normName.length));
    if (!afterRaw || [...afterRaw].length < 2) continue;
    return { matched: true, kind: "name", rest: afterRaw };
  }

  // 4) Leading first-person pronoun (only when caller confirms first-hand personal evidence).
  if (allowPronouns) {
    const pMatch = body.match(/^(?:本人|我|俺|咱)(?!们|俩)(?:[：:]\s*)?/u);
    if (pMatch) {
      const rest = stripColon(body.slice(pMatch[0].length));
      if (rest && [...rest].length >= 2) {
        return { matched: true, kind: "pronoun", rest };
      }
    }
  }

  return { matched: false, kind: "", rest: body };
}

/**
 * Project a personal memory body for TA display or model injection.
 * Keeps raw text unchanged when identity is group-public, unknown, colliding, or third-party-led.
 */
export function projectMemoryBody(rawText, {
  uid = "",
  names = [],
  speakerQQ = "",
  status = "fact",
  memoryScope = "",
  avoidNames = null,
} = {}) {
  const raw = stripLeadingMemoryTs(String(rawText || "")).trim();
  const cleanUid = QQ_ID_RE.test(String(uid || "").trim()) ? String(uid).trim() : "";
  if (!raw || !cleanUid || memoryScope === "group") {
    return { text: raw, raw, projected: false, kind: "" };
  }
  const sp = String(speakerQQ || "").trim();
  const firstHand = !sp || sp === cleanUid;
  const allowPronouns = firstHand && status !== "hearsay";
  const stripped = stripSelfSubjectCore(raw, {
    uid: cleanUid,
    names,
    allowPronouns,
    allowTA: true,
    avoidNames,
  });
  if (!stripped.matched) {
    return { text: raw, raw, projected: false, kind: "" };
  }
  // Never strip a possessive like `的` alone unless substantive text follows.
  if (stripped.rest.startsWith("的") && [...stripped.rest].length < 3) {
    return { text: raw, raw, projected: false, kind: "" };
  }
  return {
    text: "TA" + stripped.rest,
    raw,
    projected: true,
    kind: stripped.kind,
  };
}

const conflictCache = new WeakMap();

/**
 * Build (and cache per `people` Map) the set of folded names belonging to OTHER people in the room (not `uid`),
 * preventing unsafe stripping when someone else currently uses `uid`'s historical name.
 */
export function conflictingNamesFor(uid, people) {
  const target = String(uid || "").trim();
  if (!people || typeof people.values !== "function") return new Set();
  let perUid = conflictCache.get(people);
  if (!perUid) {
    perUid = new Map();
    conflictCache.set(people, perUid);
  }
  if (perUid.has(target)) return perUid.get(target);
  const conflict = new Set();
  for (const p of people.values()) {
    if (!p || String(p.uid || "") === target) continue;
    for (const n of p.names || []) {
      const f = foldIdentityName(n);
      if (f) conflict.add(f);
    }
  }
  perUid.set(target, conflict);
  return conflict;
}

/**
 * Resolve a single QQ's session-scoped live identity.
 * Group priority: current turn trusted sender card -> room latest visible card -> manual nickname/alias -> 群友(QQ).
 * Private priority: current speaker name -> private profile nickname -> fallback -> QQ.
 */
function resolveSessionIdentity(uid, {
  isGroup = true,
  person = null,
  currentName = "",
  speakerName = "",
  privateProfile = null,
  fallbackName = "",
} = {}) {
  const id = String(uid || "").trim();
  if (!QQ_ID_RE.test(id)) return null;
  const liveTurn = cleanIdentityText(speakerName || currentName, 32);
  const room = cleanIdentityText(currentName || person?.room || "", 32);
  const manual = cleanIdentityText(person?.name || "", 32);
  const aliases = (Array.isArray(person?.aliases) ? person.aliases : [])
    .map((x) => cleanIdentityText(x, 32))
    .filter(Boolean);
  const selfAlias = cleanIdentityText(person?.selfAlias || "", 32);

  let primary = "";
  if (isGroup) {
    primary = liveTurn || room || manual || aliases[0] || selfAlias || "群友";
  } else {
    const profNick = cleanIdentityText(privateProfile?.nickname || "", 32);
    primary = liveTurn || profNick || cleanIdentityText(fallbackName, 32) || "";
  }

  const allNames = [...new Set([
    primary === "群友" ? "" : primary,
    room,
    manual,
    ...aliases,
    selfAlias,
    cleanIdentityText(privateProfile?.nickname || "", 32),
  ].filter(Boolean))];

  const otherNames = allNames.filter((n) => foldIdentityName(n) !== foldIdentityName(primary));
  const label = primary ? `${primary}(${id})` : id;
  return {
    uid: id,
    primary,
    room,
    manual,
    aliases,
    selfAlias,
    allNames,
    otherNames,
    label,
  };
}

/**
 * Build unified live identity map for all active/relevant QQ users in this turn.
 */
export function buildIdentityMap({
  groupPlan = null,
  activeIds = [],
  items = [],
  privateChat = false,
  targetId = "",
  privateProfile = null,
  safeName = cleanIdentityText,
} = {}) {
  const map = new Map();
  const turnNames = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const sid = String(item?.senderId || "").trim();
    const sname = safeName(item?.senderName || "");
    if (QQ_ID_RE.test(sid) && sname) turnNames.set(sid, sname);
  }
  const allUids = new Set();
  for (const uid of activeIds || []) if (QQ_ID_RE.test(String(uid))) allUids.add(String(uid));
  for (const uid of turnNames.keys()) allUids.add(uid);
  if (groupPlan?.people) {
    for (const uid of groupPlan.people.keys()) allUids.add(uid);
  }
  if (privateChat && QQ_ID_RE.test(String(targetId))) allUids.add(String(targetId));

  for (const uid of allUids) {
    const person = groupPlan?.people?.get(uid) || null;
    const currentName = safeName(groupPlan?.currentNames?.get(uid) || "");
    const speakerName = turnNames.get(uid) || "";
    const resolved = resolveSessionIdentity(uid, {
      isGroup: !privateChat,
      person,
      currentName,
      speakerName,
      privateProfile: privateChat && uid === String(targetId) ? privateProfile : null,
    });
    if (resolved) map.set(uid, resolved);
  }
  return map;
}

/**
 * Format a memory row into a structured candidate document for Stage-2 reranking,
 * Stage-3 verification, and downstream `[MEMORIES]` / `[GROUP_WIKI]` rendering.
 */
export function formatBoundMemoryDoc(row, {
  identityMap = null,
  rosterNames = null,
  people = null,
  dated = false,
  forceLabel = false,
  speakerId = "",
  speakerName = "",
} = {}) {
  const rawBody = stripLeadingMemoryTs(String(row?.content || "")).trim();
  const isGroupPublic = String(row?.memory_scope || "") === "group";
  const uid = isGroupPublic ? "" : String(row?._target || row?.about_qq || scopePeer(row?.scope) || "").trim();
  const validUid = QQ_ID_RE.test(uid) ? uid : "";
  const idInfo = validUid ? identityMap?.get(validUid) || null : null;
  const roster = validUid ? (rosterNames?.get(validUid) || []) : [];
  const storedName = cleanIdentityText(row?.about_name || row?.subject || "", 32);

  // Build names allowed to be stripped for THIS row's owner.
  const stripNames = [
    storedName,
    cleanIdentityText(row?.subject || "", 32),
    ...(idInfo?.allNames || []),
    ...roster,
  ].filter(Boolean);
  const avoidNames = validUid && people ? conflictingNamesFor(validUid, people) : null;

  const projected = validUid
    ? projectMemoryBody(rawBody, {
      uid: validUid,
      names: stripNames,
      speakerQQ: row?.speaker_qq,
      status: row?.status,
      memoryScope: row?.memory_scope,
      avoidNames,
    })
    : { text: rawBody, raw: rawBody, projected: false, kind: "" };

  let datePrefix = "";
  if (dated || row?.valid_from || row?.valid_until) {
    const date = new Date(Number(row?.said_at || row?.created_at) + 28800000);
    const parts = [];
    if (Number.isFinite(date.getTime())) parts.push(date.toISOString().slice(0, 10));
    for (const [label, value] of [["from", row?.valid_from], ["until", row?.valid_until]]) {
      if (/^\d{4}-\d\d-\d\d/.test(String(value || ""))) parts.push(label + " " + String(value).slice(0, 10));
    }
    if (parts.length) datePrefix = "[" + parts.join(" ") + "] ";
  }

  let identityLabel = "";
  if (!isGroupPublic && validUid) {
    if (idInfo) {
      identityLabel = idInfo.label;
    } else {
      const liveFromTurn = String(speakerId || "") === validUid ? cleanIdentityText(speakerName, 32) : "";
      const liveName = liveFromTurn || cleanIdentityText(roster[0] || "", 32);
      const renamed = Boolean(liveName && storedName && foldIdentityName(liveName) !== foldIdentityName(storedName));
      if (forceLabel || renamed || (liveName && projected.projected)) {
        identityLabel = liveName ? `${liveName}(${validUid})` : (storedName ? `${storedName}(${validUid})` : validUid);
      } else if (storedName && !projected.text.includes(storedName)) {
        identityLabel = storedName;
      }
    }
  } else if (!isGroupPublic && storedName && !projected.text.includes(storedName)) {
    identityLabel = storedName;
  }

  const body = projected.text;
  const statement = identityLabel
    ? (body.startsWith(identityLabel + "：") || body.startsWith(identityLabel + ":") ? body : `${identityLabel}：${body}`)
    : body;

  return {
    text: datePrefix + statement,
    statement,
    body,
    rawBody,
    projected: projected.projected,
    identityLabel,
    datePrefix,
    uid: validUid,
  };
}

/**
 * Normalize a clause conservatively for same-person comparison (Wiki coverage, dedup, grounded checks).
 * Preserves semantic numeric separators (1.5 vs 15, 10:30 vs 1030, dates, ranges).
 */
export function normalizePersonClause(text, {
  uid = "",
  names = [],
  allowPronouns = true,
  allowTA = true,
  avoidNames = null,
} = {}) {
  const raw = stripLeadingMemoryTs(String(text || "")).trim();
  if (!raw) return "";
  const stripped = stripSelfSubjectCore(raw, { uid, names, allowPronouns, allowTA, avoidNames });
  let core = stripped.matched ? stripped.rest : raw;
  // Strip a stray leading possessive `的` only when a self-subject was actually stripped.
  if (stripped.matched) core = core.replace(/^的(?=[\p{L}\p{N}])/u, "");
  return core
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(?<=\d)[.:/~-](?=\d)/g, (ch) => ({ ".": "小数点", ":": "时", "/": "斜线", "-": "横线", "~": "至" }[ch]))
    .replace(/[\s\p{P}]+/gu, "");
}

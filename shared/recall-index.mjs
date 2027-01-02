import {tokenize,singleRecallTerm} from "./memcore/fts-index.mjs";
import { stripLeadingMemoryTs, parseValidityDateToMs, rowMatchesWindow } from "./memory-v2-helpers.mjs";
import { stripSelfSubjectCore, foldIdentityName, matchesIdentityLiteral } from "./memory-identity.mjs";
export {installRecallIndex,syncRecallIndex,indexedCandidates} from "./memcore/fts-index.mjs";
export {personQuestion,relativeWinner} from "./memcore/assembler.mjs";
import { involvesBlockedUser, scopePeer } from "./memory-privacy.mjs";

// Pure structural exclusive-slot detection (zero Chinese kinship/preference blacklist regexes):
// strip at most one verified leading self-subject, then anchor the exclusive slot predicate at `^`.
// Any third-party subject ("我妈", "妹妹", "朋友") or attitude/modal/temporal prefix ("喜欢", "想", "以前", "可能", "出差")
// before the predicate naturally fails the `^` anchor.
export function singleFactKey(text, { uid = "", names = [] } = {}) {
  const raw = stripLeadingMemoryTs(text);
  if (!raw || /[?？]|(?:。|；|;|，|,).{2,}/u.test(raw)) return "";
  const stripped = stripSelfSubjectCore(raw, {
    uid,
    names: Array.isArray(names) ? names : [names],
    allowPronouns: true,
    allowTA: true,
  });
  const body = (stripped.matched ? stripped.rest : raw).replace(/^的(?=[\p{L}\p{N}])/u, "");
  if (/^(?:现在|目前|已经)?(?:现居|常住|常驻|住在|定居|搬到|搬去了?|居住在)/.test(body)) return "居住地";
  if (/^(?:生日|生辰|出生日期)(?:是|为|在)?\s*\d/.test(body)) return "生日";
  if (/^(?:(?:以后|现在|请)?(?:叫我|称呼我)|(?:的)?(?:昵称|别名)(?:是|改成|改为))/.test(body)) return "称呼";
  if (/^(?:籍贯|老家|家乡)(?:是|在|为)/.test(body)) return "籍贯";
  return "";
}

export function recallPlan({query, neural=false, participantIds=[], focusIds=[], whereKey="", noMemSet, excludeSet, win, now, includeObsolete, excludeDiary, factsOnly=false}) {
  const users = new Set((Array.isArray(participantIds) ? participantIds : []).filter(Boolean).map(String));
  const focusSet = new Set((Array.isArray(focusIds) ? focusIds : []).filter(Boolean).map(String));
  const single = singleRecallTerm(query);
  const terms = single ? ["~" + single] : [...new Set(tokenize(query))].slice(0,128);
  const group = String(whereKey || "").startsWith("group:");
  const privatePeer = scopePeer(whereKey);
  const chatScoped = Boolean(whereKey);
  const nameMentioned = row => [row.about_name, row.subject].some(n => {
    const folded = foldIdentityName(n);
    if (!folded || /^\d{5,15}$/.test(folded)) return false;
    return matchesIdentityLiteral(query, folded, { allowSingleChar: false });
  });
  function eligible(row) {
    return eligibleAt(row,now);
  }
  function eligibleAt(row,at) {
    if (single && !stripLeadingMemoryTs(row.content).includes(single)) return false;
    const uid = String(row.about_qq || scopePeer(row.scope));
    if (involvesBlockedUser(row,noMemSet) || excludeSet.has(uid) || excludeSet.has(scopePeer(row.scope))) return false;
    if (group && row.scope !== whereKey && !(row.scope === "global" && !uid && !row.speaker_qq)) return false;
    if (privatePeer && row.scope !== whereKey && row.scope !== "global" && row.scope !== "user:"+privatePeer) return false;
    if (privatePeer && row.scope === "global" && uid && uid !== privatePeer) return false;
    if (users.size && uid && !users.has(uid) && !focusSet.has(uid) && !nameMentioned(row)) return false;
    if (excludeDiary && (row.source==="diary" || row.subject==="空间日记")) return false;
    if (!includeObsolete && (row.obsolete || row.superseded_by || row.compressed_into)) return false;
    if (factsOnly && row.status && row.status !== "fact") return false;
    if (chatScoped && row.status === "guess") return false;
    if (win && !rowMatchesWindow(row,win,now)) return false;
    if (!includeObsolete && !win) {
      const start = parseValidityDateToMs(row.valid_from,at,false);
      const end = parseValidityDateToMs(row.valid_until,at,true);
      if ((start && start>at) || (end && end<at)) return false;
    }
    return true;
  }
  function signals(row) {
    const target=String(row.about_qq || scopePeer(row.scope));
    const focused=Boolean(target && focusSet.has(target));
    const mentioned=nameMentioned(row);
    const named=focused || mentioned;
    return {named,focused,mentioned,target,bonus:(focused?3.5:(named?3:0))+(users.has(target)?1:0)+(row.status==="fact"?0.5:0)};
  }
  return {query,neural,users,focusSet,terms,eligible,eligibleAt,signals};
}

export function selectEvidence(rows,plan,limit,{historical=false}={}) {
  // Without neural inference, collapse ONLY anchored exclusive slots (residence/birthday/alias/hometown)
  // after stripping each row's verified self-subject; multi-valued preferences coexist untouched.
  if (!historical && !plan.neural) {
    const latest=new Map(),keys=new Map();
    for (const row of rows) {
      if (!row._target || row.status!=="fact") continue;
      const slot=singleFactKey(row.content,{uid:row._target,names:[row.about_name,row.subject]});
      if (!slot) continue;
      const key=JSON.stringify([row.scope,row._target,row.speaker_qq,slot]);
      keys.set(row,key);
      const previous=latest.get(key);
      if (!previous || (row.said_at||row.created_at)>(previous.said_at||previous.created_at)) latest.set(key,row);
    }
    rows=rows.filter(row=>!keys.has(row) || latest.get(keys.get(row))===row);
  }
  // Prioritize explicitly focused targets (by QQ / live identity) strictly ahead of
  // historical-nickname matches so an old nickname holder never crowds out the explicit target.
  const hasFocused = !plan.neural && rows.some(r => r._focused && r._target);
  const orderedRows = hasFocused
    ? [...rows.filter(r => r._focused), ...rows.filter(r => !r._focused)]
    : rows;
  const chosen=[],contents=new Set();
  const named=new Set(orderedRows.filter(r=>r._named && r._target).map(r=>r._target));
  for (const row of orderedRows) {
    if (!plan.neural && !row._verified && named.size && row._target && !named.has(row._target)) continue;
    const key=row._target+"/"+stripLeadingMemoryTs(row.content);
    if (contents.has(key)) continue;
    contents.add(key);
    chosen.push(row);
    if (chosen.length>=limit) break;
  }
  return chosen;
}

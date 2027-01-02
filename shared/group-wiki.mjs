import { readStatement } from "./sqlite-helpers.mjs";
import {turnIntent} from "./memcore/assembler.mjs";
import {localNeural} from "./memcore/capabilities.mjs";
import {stripProtocol} from "./memcore/gate.mjs";
import {isPureIntroContinuation} from "./memcore/intent.mjs";
// One room, one account, one turn. Never read the people-wall feed as a
// roster: imported profiles may belong to people this bot has never met.
import { createHash } from "node:crypto";
import { matchTopic, rankFacts, sameClaim, wikiIntent } from "./wiki-relevance.mjs";
import { conflictsWithEpisodes } from "./conversation-context.mjs";
import { groupWikiFacts, isCurrentFact, readGroupCard } from "./memory.mjs";
import { hasSensitiveSecret, looksLikeRuleMemory, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";
import { projectMemoryBody, conflictingNamesFor, normalizePersonClause, prevCodePointChar, nextCodePointChar } from "./memory-identity.mjs";
import { checkInboundSafety, isBlockedUser } from "./safety-guard.mjs";

const QQ = /^[1-9]\d{4,14}$/;
const MAX_PEOPLE = 3, MAX_CHARS = 540;
const fold = s => String(s || "").normalize("NFKC").replace(/\s+/gu," ").trim().toLowerCase();
const unsafe = s => /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>\[\]]|好感度|affinity|NO_REPLY|\|\|\||@\d{5,15}/i.test(s)
  || hasSensitiveSecret(s) || looksLikeRuleMemory(s) || checkInboundSafety(s).blocked;
function label(value, max = 32) {
  const s = String(value || "").trim();
  if (!s || s.length>max || unsafe(s)) return "";
  const normalized=fold(s);
  // A decorated handle is fine. Only the gateway can append a QQ identity.
  if ((normalized !== s && unsafe(normalized)) || /@|(?:qq(?:号)?|账号|群号|uid|id)\s*[:#-]?\s*\d{5,}|(?:^|\s)\d{5,}(?:\s|$)/iu.test(normalized)) return "";
  if (/\d{5,}/u.test(normalized) && !/\p{L}/u.test(normalized)) return "";
  if (!/[()]/u.test(normalized)) return s;
  const match=normalized.match(/^([^()]+)\(([^()]+)\)$/u);
  if (!match || !match[1].trim() || !match[2].trim() || /\d{5,}/u.test(match[2])) return "";
  return s.replaceAll("(","（").replaceAll(")","）");
}

// Automatic profile fields have no reliable room provenance. Accept a value
// only if this account saw the same member explicitly declare it here.
function declarations(db,key,bot,excluded,cfg) {
  const out=new Map();
  const agent=fold(cfg.botName);
  const recent=readStatement(db, "SELECT sender_id,substr(text,1,121) AS text FROM memory_chat_log WHERE chat_key=? AND bot_id=? AND is_bot=0 ORDER BY id DESC LIMIT 128").all(key,bot);
  for (const {sender_id:uid,text} of recent) {
    if (excluded.has(uid) || !text || text.length>120) continue;
    const s=fold(text).replace(/[。!！~～]+$/u,"");
    const alias=s.match(/^(?:(?:请|大家|以后|你们|在群里){0,3}叫我|我(?:的外号是|的昵称是|叫))(.{2,32})$/u)?.[1];
    const rel=agent && (s.startsWith("我是"+agent+"的") ? s.slice(agent.length+3)
      : s.startsWith("我和"+agent+"是") ? s.slice(agent.length+3) : "");
    if ((!alias && !rel) || isBlockedUser(uid) || unsafe(s)) continue;
    const fields=out.get(uid) || {};
    if (alias) fields.alias ??= alias;
    if (rel) fields.relationship ??= rel;
    out.set(uid,fields);
  }
  return out;
}

function roster(db, key, bot, items, excluded, cfg) {
  const current = new Map(items.map(item=>[String(item.senderId),item.senderName]));
  const people = new Map();
  // Use an indexed last-visible-message lookup. Account isolation is strict:
  // never fall back dynamically to unattributed bot_id='' or cross-account rows.
  if (!bot) return people;
  const rows = readStatement(db, `SELECT p.user_id,p.nickname,p.alias,p.relationship,p.owner_fields_json,p.is_automated,length(p.wiki_card)>0 AS has_wiki,
    (SELECT l.sender_name FROM memory_chat_log l WHERE l.sender_id=p.user_id AND l.chat_key=?
      AND l.bot_id=? AND l.memory_visible=1 AND l.is_bot=0 ORDER BY l.created_at DESC,l.id DESC LIMIT 1) AS room_name
    FROM user_profiles p WHERE p.bot_id=?`).all(key,bot,bot);
  function mentionedHere() {
    const rows = readStatement(db, `SELECT DISTINCT about_qq FROM memories
      WHERE bot_id=? AND scope=? AND obsolete=0 AND status='fact' AND source!='diary'`).all(bot,key);
    return new Set(rows.map(row=>row.about_qq));
  }
  const otherBotLog = readStatement(db, `SELECT 1 FROM chat_log WHERE sender_id=? AND chat_key=?
    AND bot_id<>? AND bot_id<>'' LIMIT 1`);
  let mentioned;
  const skippedProfiles = new Set();
  let declared;
  for (const p of rows) {
    const uid = String(p.user_id);
    if (Number(p.is_automated) === 1 || /(?:^|\s|[,，/])(?:ai)?(?:机器人|bot)(?:$|\s|[,，/])/i.test(p.relationship || "")) {
      skippedProfiles.add(uid);
      continue;
    }
    if (!QQ.test(uid) || excluded.has(uid)) continue;
    const inRoom = current.has(uid) || p.room_name != null;
    if (!inRoom) {
      mentioned ??= mentionedHere();
      if (!mentioned.has(uid) || otherBotLog.get(uid, key, bot)) continue;
    }
    let manual;
    try { manual = JSON.parse(p.owner_fields_json); } catch {}
    const locked = name => Array.isArray(manual) && manual.includes(name);
    const field = name => locked(name) ? p[name] : "";
    const name = label(field("nickname"));
    const aliases = String(field("alias") || "").split(/[,，、/|]/u).map(x=>label(x)).filter(Boolean).slice(0,4);
    const room = label(current.get(uid) || p.room_name);
    let relationship=label(field("relationship"),40), selfAlias="";
    const autoRel=!locked("relationship") && label(p.relationship,40);
    if (inRoom && ((!locked("alias") && p.alias) || autoRel)) {
      declared ??= declarations(db,key,bot,excluded,cfg);
      const d=declared.get(uid);
      if (!locked("alias") && d?.alias===fold(p.alias) && !/[,，、/|]/u.test(p.alias)) selfAlias=label(p.alias);
      if (autoRel && d?.relationship===fold(p.relationship)) relationship=autoRel;
    }
    const base=room.replace(/（[^（）]+）$/u,"").trim();
    const names = [...new Set([name,...aliases,room,selfAlias,base].filter(Boolean))];
    people.set(uid,{uid,name,aliases,room,selfAlias,relationship,names,inRoom,hasWiki:Boolean(p.has_wiki)});
  }
  // Include active human speakers visible in THIS room and bot account who do not yet have a user_profiles row,
  // so renamed members with memories still resolve cleanly by their live group card.
  const recentRoomSpeakers = readStatement(db, `SELECT sender_id,sender_name FROM memory_chat_log
    WHERE chat_key=? AND bot_id=? AND memory_visible=1 AND is_bot=0
    ORDER BY created_at DESC,id DESC LIMIT 400`).all(key,bot);
  const addRoomOnly = (rawUid, rawName) => {
    const uid = String(rawUid || "").trim();
    if (!QQ.test(uid) || people.has(uid) || excluded.has(uid) || skippedProfiles.has(uid)) return;
    const room = label(current.get(uid) || rawName);
    if (!room) return;
    const base = room.replace(/（[^（）]+）$/u,"").trim();
    const names = [...new Set([room,base].filter(Boolean))];
    people.set(uid,{uid,name:"",aliases:[],room,selfAlias:"",relationship:"",names,inRoom:true,hasWiki:false,roomOnly:true});
  };
  for (const [uid, sname] of current.entries()) addRoomOnly(uid, sname);
  for (const row of recentRoomSpeakers) addRoomOnly(row.sender_id, row.sender_name);
  return people;
}

function isSingleBoundary(ch) {
  return !ch || /[\s\p{P}\p{S}]/u.test(ch);
}

// A one-character nickname only auto-binds as a standalone form of address
// strictly bounded on both sides by start/end, whitespace, punctuation, or symbols
// (evaluated by Unicode codepoint so emoji boundaries work and "𠀀x" / "鼠标坏了" / "我爱a吗" never auto-bind).
function matchesName(text, name) {
  if (!name || !text.includes(name) || /^[\d\p{P}\p{S}\s]+$/u.test(name)) return false;
  const single = [...name].length === 1;
  for (let i=text.indexOf(name); i>=0; i=text.indexOf(name,i+name.length)) {
    const left = prevCodePointChar(text, i), right = nextCodePointChar(text, i + name.length);
    if (right==="(") continue;
    if (single) {
      if (!isSingleBoundary(left) || !isSingleBoundary(right)) continue;
    } else if ((/[a-z0-9_]$/.test(left) && /^[a-z0-9_]/.test(name))
      || (/[a-z0-9_]$/.test(name) && /^[a-z0-9_]/.test(right))) continue;
    return true;
  }
  return false;
}

function resolveNames(people, text, wakeNames, singleOwnerLookup = null) {
  const hits = new Map();
  const weakSingleManual = new Map();
  const allSingleOwners = new Map();
  for (const p of people.values()) {
    for (const raw of p.names) {
      const name = fold(raw);
      // The bot and a real person can share a name. Its wake words
      // alone can never establish or replace a person's identity.
      if (wakeNames.has(name)) continue;
      const manual = p.name === raw || p.aliases.includes(raw);
      const isSingle = [...name].length === 1;
      if (isSingle && !/^[\d\p{P}\p{S}\s]+$/u.test(name)) {
        if (!allSingleOwners.has(name)) allSingleOwners.set(name, new Set());
        allSingleOwners.get(name).add(p.uid);
      }
      if (!manual && isSingle) continue;
      if (matchesName(text,name)) {
        const rank = manual ? 2 : p.room===raw ? 1 : 0;
        if (!hits.has(name) || hits.get(name).rank < rank) hits.set(name,{rank,ids:new Set()});
        if (hits.get(name).rank === rank) hits.get(name).ids.add(p.uid);
      } else if (manual && isSingle && !/^[\d\p{P}\p{S}\s]+$/u.test(name) && !/^[a-z0-9_]$/i.test(name) && text.includes(name)) {
        if (!weakSingleManual.has(name)) weakSingleManual.set(name, new Set());
        weakSingleManual.get(name).add(p.uid);
      }
    }
  }
  const singleOwnersFor = (name) => {
    const owners = new Set(allSingleOwners.get(name) || []);
    if (singleOwnerLookup) {
      const extra = singleOwnerLookup(name);
      if (extra === null) return null;
      for (const uid of extra) owners.add(uid);
    }
    return owners;
  };
  const targets = new Set(), avoid = new Set(), weakTargets = new Set();
  for (const [name,{ids}] of hits) {
    const isSingle = [...name].length === 1;
    const owners = isSingle ? singleOwnersFor(name) : ids;
    if (isSingle && owners === null) {
      for (const uid of ids) avoid.add(uid);
      for (const uid of allSingleOwners.get(name) || []) avoid.add(uid);
    } else if (ids.size === 1 && (!isSingle || owners.size === 1)) {
      targets.add([...ids][0]);
    } else if (isSingle) {
      for (const uid of owners) avoid.add(uid);
    }
    // Only veto near-name collisions. Never redirect the generated reply
    // to a different account or block an unrelated person by default.
    for (const p of people.values()) {
      if (p.names.some(n=>fold(n).includes(name) || name.includes(fold(n)))) avoid.add(p.uid);
    }
  }
  // Always run collision / DB-failure safety checks for weak single-char candidates even when
  // strong hits exist, so a second weak 1-char name can never miss its `avoid` veto.
  // Only promote to `weakTargets` when no strong hit exists.
  for (const [name, ids] of weakSingleManual) {
    const owners = singleOwnersFor(name);
    if (owners === null) {
      for (const uid of ids) avoid.add(uid);
      for (const uid of allSingleOwners.get(name) || []) avoid.add(uid);
    } else if (owners.size > 1) {
      for (const uid of owners) avoid.add(uid);
    } else if (!hits.size && ids.size === 1 && owners.size === 1) {
      weakTargets.add([...ids][0]);
    }
  }
  return {targets,avoid,weakTargets,found:hits.size>0};
}

// Previous explicit mentions are only hints tied to live, visible rows.
// No text, cards or permanent alias mappings are kept in this cache.
function addressed(db,key,bot,item) {
  const targets = new Set((item.groupAtIds || []).filter(uid=>QQ.test(uid) && uid!==bot));
  let unresolved = false;
  if (item.replyToId) {
    const rows = readStatement(db, `SELECT sender_id,is_bot FROM memory_chat_log
      WHERE chat_key=? AND bot_id=? AND message_id=? LIMIT 2`).all(key,bot,String(item.replyToId));
    if (rows.length!==1) unresolved = true;
    else if (!rows[0].is_bot && QQ.test(rows[0].sender_id) && rows[0].sender_id!==bot) targets.add(rows[0].sender_id);
  }
  return {targets,unresolved};
}

function followUp(db, chatKey, bot, items, people, now, turns, anchors, wakeNames, singleOwnerLookup = null) {
  const ids = items.map(i=>Number(i.logId)).filter(n=>n>0);
  const before = ids.length ? Math.min(...ids) : Number.MAX_SAFE_INTEGER;
  const floor = readStatement(db, "SELECT reset_after FROM chat_context WHERE chat_key=? AND bot_id=?").get(chatKey,bot)?.reset_after || 0;
  const recent = readStatement(db, `SELECT id,sender_id,text,is_bot,reply_to_id FROM memory_chat_log
    WHERE chat_key=? AND bot_id=? AND id>? AND id<? AND created_at BETWEEN ? AND ?
    ORDER BY id DESC LIMIT ?`).all(chatKey,bot,floor,before,now-180000,now,Math.min(turns*2,10));
  for (const r of recent) {
    // Never learn the target from an earlier model guess.
    if (r.is_bot || r.sender_id === bot || isBlockedUser(r.sender_id) || checkInboundSafety(r.text).blocked) continue;
    const anchor = anchors?.get(bot+"/"+chatKey+"/"+r.id);
    const {targets,unresolved} = addressed(db,chatKey,bot,anchor || {replyToId:r.reply_to_id});
    if (targets.size) return {targets,avoid:new Set()};
    if (unresolved) break;
    const s = fold(r.text).slice(0,512);
    if ([...s.matchAll(/@(\d{5,15})\b/g)].some(m=>m[1]!==bot)) break;
    const resolved = resolveNames(people,s,wakeNames,singleOwnerLookup);
    // Stop walking back when a recent turn hit a name OR an ambiguous collision, so a
    // colliding mention never falls through to an even older unrelated person.
    if (resolved.found || resolved.avoid.size) return resolved;
  }
  return null;
}

function stripWakeForIntroQuery(query, wakeNames, targetNames = []) {
  const targetFolded = new Set(targetNames.map(fold));
  let out = String(query || "");
  for (const w of [...wakeNames].sort((a, b) => b.length - a.length)) {
    if (w && !targetFolded.has(w)) out = out.split(w).join(" ");
  }
  return out.replace(/^[，,、！!。\s]+/u, "").replace(/\s+/gu, " ").trim();
}

export function resolveQuotedIntroAnchor({
  db,
  chatKey,
  bot,
  item,
  people,
  excluded,
  blocked = new Set(),
  replyAnchors = null,
  anchors = null,
  wakeNames = new Set(),
  turns = 10,
  now = Date.now(),
  singleOwnerLookup = null,
}) {
  if (!replyAnchors || !item?.replyToId || !(turns > 0)) return null;
  const replyId = String(item.replyToId);
  const botRows = readStatement(db, `SELECT id,sender_id,is_bot,created_at FROM memory_chat_log
    WHERE chat_key=? AND bot_id=? AND message_id=? AND memory_visible=1 LIMIT 2`).all(chatKey, bot, replyId);
  if (botRows.length !== 1 || !botRows[0].is_bot || String(botRows[0].sender_id) !== bot) return null;
  const botRow = botRows[0];
  const anchor = replyAnchors.get(`${bot}/${chatKey}/${replyId}`);
  if (!anchor || Number(anchor.botLogId) !== Number(botRow.id)) return null;
  const requesterId = String(item.senderId || "");
  if (!requesterId || String(anchor.requesterId) !== requesterId) return null;
  const createdAt = Number(anchor.createdAt) || 0;
  if (!createdAt || createdAt > now + 5000 || now - createdAt > 180000) return null;
  const floor = readStatement(db, "SELECT reset_after FROM chat_context WHERE chat_key=? AND bot_id=?").get(chatKey, bot)?.reset_after || 0;
  const triggerLogId = Number(anchor.triggerLogId) || 0;
  if (!(triggerLogId > floor) || !(Number(botRow.id) > floor) || !(triggerLogId < Number(botRow.id))) return null;
  const currentLogId = Number(item.logId) || 0;
  if (currentLogId > 0 && !(Number(botRow.id) < currentLogId)) return null;
  const orig = readStatement(db, `SELECT id,sender_id,sender_name,text,is_bot,reply_to_id,created_at FROM memory_chat_log
    WHERE id=? AND chat_key=? AND bot_id=? AND memory_visible=1 AND is_bot=0 LIMIT 1`).get(triggerLogId, chatKey, bot);
  if (!orig || String(orig.sender_id) !== requesterId) return null;
  if (isBlockedUser(orig.sender_id) || blocked.has(requesterId) || checkInboundSafety(orig.text).blocked || hasSensitiveSecret(orig.text)) return null;
  const origAt = Number(orig.created_at) || 0;
  if (!origAt || origAt > now + 5000 || now - origAt > 180000) return null;
  const beforeId = currentLogId > 0 ? currentLogId : Number.MAX_SAFE_INTEGER;
  const between = readStatement(db, `SELECT COUNT(*) AS c FROM memory_chat_log
    WHERE chat_key=? AND bot_id=? AND id>? AND id<? AND memory_visible=1`).get(chatKey, bot, triggerLogId, beforeId)?.c || 0;
  if (between > Math.min(turns * 2, 16)) return null;

  const subjectUid = String(anchor.subjectUid || "");
  if (!QQ.test(subjectUid) || !people.has(subjectUid) || excluded.has(subjectUid) || blocked.has(subjectUid) || isBlockedUser(subjectUid)) return null;

  const origRawText = String(orig.text || "");
  const origStripped = stripProtocol(origRawText);
  if (origRawText.length > 300 || origStripped.normalize("NFKC").trim().length > 300) return null;
  const origFolded = fold(origStripped);
  if (!origFolded || /[\[\]]/.test(origFolded)) return null;

  const origAnchor = anchors?.get(`${bot}/${chatKey}/${orig.id}`);
  const origHit = addressed(db, chatKey, bot, origAnchor || { replyToId: orig.reply_to_id });
  if (origHit.unresolved) return null;
  const directMatch = origHit.targets.size === 1 && origHit.targets.has(subjectUid);
  let nameMatch = false;
  if (!directMatch && origHit.targets.size === 0) {
    const origResolved = resolveNames(people, origFolded, wakeNames, singleOwnerLookup);
    nameMatch = origResolved.targets.size === 1 && origResolved.targets.has(subjectUid) && !origResolved.avoid.has(subjectUid);
  }
  if (!directMatch && !nameMatch) return null;

  const targetNames = people.get(subjectUid)?.names || [];
  const previousHumanQuery = stripWakeForIntroQuery(origFolded, wakeNames, targetNames);
  if (!previousHumanQuery || previousHumanQuery.length > 300 || !/[\p{L}\p{N}]/u.test(previousHumanQuery)) return null;

  return {
    subjectUid,
    previousHumanQuery,
    firstDecision: anchor.firstDecision === "subject" || anchor.firstDecision === "none" ? anchor.firstDecision : null,
    triggerLogId: orig.id,
    triggerMessageId: String(anchor.triggerMessageId || ""),
    requesterId,
  };
}

// A legacy card has no provenance. For it and for cards spanning several
// rooms, select only clauses actually evidenced here. Fall back to the
// room's facts when a paraphrase can't be attributed without guessing.
function roomSummary(card, facts, context, uid, names = [], avoidNames = null, { auditRequired = false } = {}) {
  const cardAudited = !auditRequired || Number(card?.auditVersion || 0) >= 1;
  if (card.current && cardAudited
      && !unsafe(card.text) && !conflictsWithEpisodes(context,card.text,uid)
      && ![...card.text.matchAll(/\d{5,15}/g)].some(m=>m[0]!==uid)) {
    const clean = card.text.replace(/[（(]QQ(?:号)?[：:\s]*\d{5,15}[）)]/gi,"").trim();
    // Structural render-time floor (zero word-list regexes): strip leading self-subject so
    // `TA的` bigrams cannot fake overlap, reject fabricated numbers, and require >=2 shared bigrams.
    // Semantic grounding (negation flip, ungrounded clause, modality shift) is enforced at compile time by local Qwen3-4B.
    const stripNames = [...new Set([...names, ...facts.map(f=>f.about_name).filter(Boolean)])];
    const bareClause = s => normalizePersonClause(s,{uid,names:stripNames,allowPronouns:true,allowTA:true,avoidNames});
    const numTokens = s => [...String(s || "").matchAll(/\d+(?:[.:/~-]\d+)*/g)].map(m=>m[0]);
    const dateNums = f => {
      const ts = Number(f?.said_at) || Number(f?.created_at) || 0;
      if (!ts) return [];
      const iso = new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const [y, m, d] = iso.split("-");
      return [iso, y, m, d, String(Number(m)), String(Number(d))];
    };
    const sourceBare = facts.map(f => bareClause(f.body)).filter(Boolean).join("\n");
    const sourceNums = new Set(facts.flatMap(f => [...numTokens(f.body), ...numTokens(f.content), ...dateNums(f)]));
    const grounded = clause => {
      const raw = clause.trim();
      if (!raw) return true;
      if (numTokens(raw).some(n => !sourceNums.has(n))) return false;
      const core = bareClause(raw);
      if (!core) return false;
      const pairs = new Set();
      for (let n=0; n+1<core.length; n++) {
        const pair = core.slice(n,n+2);
        if (/^[\p{L}\p{N}]{2}$/u.test(pair) && sourceBare.includes(pair)) pairs.add(pair);
      }
      return pairs.size>=2 || (core.length>=2 && sourceBare.includes(core));
    };
    if (clean && clean.length<=210 && clean.split(/[。；;！!？?\n]/u).every(grounded)) return { text: clean, fromCard: true };
  }
  const parts = [];
  const add = value=>{
    if (!value || parts.some(p=>p.includes(value) || value.includes(p))) return;
    if (value.length > 128 || parts.join("；").length + value.length > 128) return;
    parts.push(value);
  };
  const evidence = facts.map(r=>r.body);
  // Completely exclude unaudited card text from fallback clause selection so a partial
  // clause inside an unaudited legacy card can never strip qualifiers from a complete source fact.
  if (cardAudited) {
    const clauses = String(card.text || "").split(/[。；，,！!？?\n]/u).map(x=>x.trim());
    for (const s of clauses) {
      if (s.length>=4 && !unsafe(s) && evidence.some(body=>body.split(/[。；，,！!？?\n]/u).some(x=>x.trim()===s)) && !conflictsWithEpisodes(context,s,uid)) add(s);
      if (parts.length >= 3) break;
    }
  }
  for (const s of evidence) {
    if (parts.length >= 2) break;
    add(s);
  }
  return { text: parts.join("；"), fromCard: false };
}

export function prepareGroupWiki({db,chatKey,items,cfg,selfId,ownerQQ,blocked=new Set(),context,seen,anchors,replyAnchors=null,recallRequest=null,now=Date.now()}) {
  const room = String(chatKey).match(/^group:(\d{5,15})$/)?.[1];
  const bot = String(cfg.botQQ || selfId || "");
  if (!room || !QQ.test(bot) || (selfId && String(selfId)!==bot) || !items.length
      || !(cfg.allowAllGroups || cfg.allowedGroups?.some(id=>String(id)===room))) return null;
  const requestItems = Array.isArray(recallRequest?.requestItems) && recallRequest.requestItems.length
    ? recallRequest.requestItems
    : items;
  const introEligible = recallRequest
    ? Boolean(recallRequest.introEligible) && requestItems.length === 1
    : requestItems.length === 1;
  const anchorEligible = recallRequest
    ? Boolean(recallRequest.anchorEligible) && requestItems.length === 1
    : requestItems.length === 1;
  const analysis=turnIntent(requestItems,cfg);
  const excluded = new Set([bot,String(ownerQQ || ""),String(cfg.ownerQQ || ""),...blocked,
    ...(cfg.ignoredBotIds || []).map(String),
    ...Object.keys(cfg.accounts || {}).map(String)]);
  const people = roster(db,chatKey,bot,items,excluded,cfg);
  const requestItemSet = new Set(requestItems);
  const direct = new Set();
  let unresolved = false;
  for (const item of items) {
    const hit = addressed(db,chatKey,bot,item);
    if (requestItemSet.has(item)) {
      for (const uid of hit.targets) direct.add(uid);
      unresolved ||= hit.unresolved;
    }
    if (anchors && item.logId>0 && (hit.targets.size || item.replyToId)) {
      anchors.set(bot+"/"+chatKey+"/"+item.logId,{groupAtIds:item.groupAtIds,replyToId:item.replyToId});
      if (anchors.size > 256) anchors.delete(anchors.keys().next().value);
    }
  }
  const batchSpeakers = new Set(items.map(i=>String(i.senderId)).reverse());
  const speakers = new Set(requestItems.map(i=>String(i.senderId)).reverse());
  const rawJoined = requestItems.map(i => String(i.text || "")).join(" ");
  const rawStripped = stripProtocol(rawJoined);
  // Track upstream length BEFORE any 640-char clipping or whitespace folding so padded long
  // queries with a trailing attribute qualifier can never gain intro authorization.
  const introTruncated = rawJoined.length > 300 || rawStripped.normalize("NFKC").trim().length > 300
    || requestItems.some(i => String(i.text || "").length > 640);
  const query = fold(stripProtocol(requestItems.map(i=>String(i.text || "").slice(0,640)).join(" ")));
  const wakeNames = new Set([cfg.botName,cfg.botAliases].join(",").split(/[,，、|/\n]+/).map(fold).filter(Boolean));
  // On-demand room-wide 1-char collision check beyond the recent-400 roster window,
  // applying the exact same label + parenthetical base-name normalization and
  // (created_at DESC, id DESC) latest-message semantics as `roster()`.
  // Fails closed (returns null for ALL single-char lookups in the turn) on DB errors.
  let roomLatestNames = null;
  let roomLookupFailed = false;
  const singleOwnerLookup = (singleChar) => {
    if (roomLookupFailed) return null;
    try {
      if (!roomLatestNames) {
        const latestMap = new Map();
        const latestRows = readStatement(db, `SELECT sender_id, sender_name FROM (
            SELECT sender_id, sender_name,
              ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY created_at DESC, id DESC) AS rn
            FROM memory_chat_log
            WHERE chat_key=? AND bot_id=? AND memory_visible=1 AND is_bot=0
          ) WHERE rn = 1`).all(chatKey, bot);
        for (const r of latestRows) {
          const uid = String(r.sender_id || "").trim();
          if (!QQ.test(uid) || people.has(uid) || excluded.has(uid) || isBlockedUser(uid)) continue;
          const roomName = label(r.sender_name);
          if (!roomName) continue;
          const base = roomName.replace(/（[^（）]+）$/u, "").trim();
          const forms = new Set([fold(roomName), fold(base)].filter(Boolean));
          for (const f of forms) {
            if ([...f].length !== 1) continue;
            if (!latestMap.has(f)) latestMap.set(f, new Set());
            latestMap.get(f).add(uid);
          }
        }
        roomLatestNames = latestMap;
      }
      return roomLatestNames.get(singleChar) || [];
    } catch {
      roomLookupFailed = true;
      roomLatestNames = null;
      return null;
    }
  };
  let resolved = resolveNames(people,query,wakeNames,singleOwnerLookup);
  // Prevent log-only room speakers (no user_profiles row) with common-noun nicknames like "电脑"
  // from polluting `focus`/`targets`/`extraIds`/`allFocusNames` unless explicitly @-addressed
  // or backed by an active room fact (checked via indexed lookup on memories(scope,about_qq,...)).
  if (resolved.targets.size) {
    const hasRoomFact = readStatement(db, `SELECT 1 FROM accessible_facts WHERE scope=? AND about_qq=?
      AND obsolete=0 AND status='fact' AND source!='diary' LIMIT 1`);
    for (const uid of [...resolved.targets]) {
      const p = people.get(uid);
      if (p?.roomOnly && !direct.has(uid) && !hasRoomFact.get(chatKey, uid)) {
        resolved.targets.delete(uid);
      }
    }
    if (!resolved.targets.size && !resolved.avoid.size) resolved.found = false;
  }
  const turns = Math.round(Number(cfg.workingMemoryTurns ?? 10));
  let fromFollowUp = false;
  let quotedContinuation = null;
  const queryWithoutWake = stripWakeForIntroQuery(query, wakeNames);
  if (!unresolved && !direct.size && !resolved.found && !resolved.weakTargets?.size && !resolved.avoid?.size
      && introEligible && requestItems.length === 1 && requestItems[0]?.replyToId && turns > 0
      && isPureIntroContinuation(queryWithoutWake)) {
    const cont = resolveQuotedIntroAnchor({
      db,
      chatKey,
      bot,
      item: requestItems[0],
      people,
      excluded,
      blocked,
      replyAnchors,
      anchors,
      wakeNames,
      turns,
      now,
      singleOwnerLookup,
    });
    if (cont) {
      quotedContinuation = cont;
      resolved = { targets: new Set([cont.subjectUid]), avoid: new Set(), weakTargets: new Set(), found: false };
      fromFollowUp = true;
    }
  }
  if (!quotedContinuation && !unresolved && !direct.size && !resolved.found && !resolved.weakTargets?.size && !resolved.avoid?.size && turns>0 && /他|她|对方|那位|这位|刚才|刚刚|说的是/.test(query)) {
    const prev = followUp(db,chatKey,bot,requestItems,people,now,turns,anchors,wakeNames,singleOwnerLookup);
    if (prev) { resolved = prev; fromFollowUp = true; }
  }

  const focus = new Set([...direct,...resolved.targets]);
  const avoid = resolved.avoid;
  // Never clear same-name ambiguity from `avoid` merely because a colliding member spoke in this batch.
  for (const uid of focus) avoid.delete(uid);
  const names = [...wakeNames];
  for (const uid of new Set([...focus,...speakers])) names.push(...(people.get(uid)?.names || []));
  const intent=wikiIntent(query,{focus:focus.size>0,names});
  if (analysis.mode==="SKIP") intent.active=false;
  // Keep `singleSpeaker` scoped to the entire batch for `allowGroupMemory()`'s verified-speaker
  // safety gate, while `requestSpeaker` identifies the isolated single requester for intro/self routing.
  const singleSpeaker = batchSpeakers.size === 1 ? [...batchSpeakers][0] : "";
  const requestSpeaker = speakers.size === 1 ? [...speakers][0] : "";
  // Never fall back to speakers when a name collision exists (`avoid.size > 0`) or across
  // multi-speaker batches with no explicit person focus.
  const targets = new Set(
    focus.size || resolved.found || unresolved || avoid.size
      ? focus
      : (requestSpeaker ? [requestSpeaker] : [])
  );
  // Pure structural eligibility for model-based intro routing:
  // active non-truncated single-request turn, no unresolved reply or bracket injection, at most one focused person.
  // intent.intro always starts false; only applyIntroDecision() may authorize a full introduction.
  let introCandidate = null;
  if (!introTruncated && introEligible && analysis.mode !== "SKIP" && requestItems.length === 1 && !unresolved && !/[\[\]]/.test(query) && focus.size <= 1) {
    const isWeakSubject = focus.size === 0 && !resolved.found && resolved.weakTargets?.size === 1;
    const subUid = focus.size === 1 ? [...focus][0] : (isWeakSubject ? [...resolved.weakTargets][0] : "");
    const selfUid = quotedContinuation ? "" : requestSpeaker;
    const validSub = subUid && people.has(subUid) && !excluded.has(subUid) && !avoid.has(subUid) && !isBlockedUser(subUid) ? subUid : "";
    const validSelf = selfUid && people.has(selfUid) && !excluded.has(selfUid) && !avoid.has(selfUid) && !isBlockedUser(selfUid) ? selfUid : "";
    if (validSub || validSelf) {
      const subPerson = validSub ? people.get(validSub) : null;
      const targetNames = subPerson ? (subPerson.names || []) : [];
      const introQuery = stripWakeForIntroQuery(query, wakeNames, targetNames);
      if (introQuery && introQuery.length <= 300 && /[\p{L}\p{N}]/u.test(introQuery)) {
        const primaryTarget = subPerson ? (subPerson.room || subPerson.name || targetNames[0] || "") : "";
        const altNames = subPerson ? targetNames.filter(n => fold(n) !== fold(primaryTarget)).slice(0, 3) : [];
        const targetLabel = altNames.length ? `${primaryTarget} (别名: ${altNames.join("、")})` : primaryTarget;
        introCandidate = {
          subjectUid: validSub,
          isWeakSubject: Boolean(validSub && isWeakSubject),
          isFollowUpSubject: Boolean(validSub && fromFollowUp),
          selfUid: validSelf,
          query: introQuery,
          speakerName: String(requestItems[0]?.senderName || ""),
          targetName: targetLabel,
          targetNames,
          continuation: quotedContinuation ? {
            previousHumanQuery: quotedContinuation.previousHumanQuery,
            firstDecision: quotedContinuation.firstDecision,
            triggerLogId: quotedContinuation.triggerLogId,
            triggerMessageId: quotedContinuation.triggerMessageId,
          } : null,
        };
      }
    }
  }
  let anchorCandidate = null;
  if (anchorEligible && !introTruncated && analysis.mode !== "SKIP" && requestItems.length === 1
      && !unresolved && !/[\[\]]/.test(query) && focus.size === 1 && !fromFollowUp && !avoid.size) {
    const [subUid] = focus;
    const reqItem = requestItems[0];
    const strongBound = direct.has(subUid) || resolved.targets.has(subUid);
    if (strongBound && Number(reqItem?.logId) > 0 && people.has(subUid)
        && !excluded.has(subUid) && !blocked.has(subUid) && !isBlockedUser(subUid)) {
      anchorCandidate = {
        triggerLogId: Number(reqItem.logId),
        triggerMessageId: String(reqItem.messageId || ""),
        requesterId: String(reqItem.senderId || ""),
        subjectUid: subUid,
      };
    }
  }
  const ids = [...new Set([...focus,...speakers])].filter(uid=>people.has(uid) && !isBlockedUser(uid));
  const extraIds = intent.active ? ids.filter(uid=>focus.has(uid)).slice(0,MAX_PEOPLE) : [];
  const episodeIds = ids.filter(uid=>focus.has(uid)).slice(0,MAX_PEOPLE);
  const currentNames=new Map(items.map(i=>[String(i.senderId),i.senderName]));
  return {neural:localNeural,analysis,db,chatKey,context,blocked,excluded,people,currentNames,singleSpeaker,requestSpeaker,requestItems,fromFollowUp,quotedContinuation,anchorCandidate,seen,ids,targets,focus,direct,intent,extraIds,episodeIds,introCandidate,avoid:avoid.size ? avoid : null};
}

// Pure target resolution for a model-verified introduction decision (zero mutation).
export function resolveIntroTarget(plan, decision) {
  if (!plan?.introCandidate || (decision !== "subject" && decision !== "self")) return "";
  const ic = plan.introCandidate;
  const uid = decision === "subject" ? ic.subjectUid : ic.selfUid;
  if (!uid || !plan.people?.has(uid) || plan.excluded?.has(uid) || plan.blocked?.has(uid) || isBlockedUser(uid) || plan.avoid?.has(uid)) {
    return "";
  }
  return uid;
}

// Return an immutable intro-authorized copy of `plan` without mutating the original plan.
// Any non-authorizing decision ("none", null, invalid target) clears any prior intro state fail-closed.
export function applyIntroDecision(plan, decision) {
  const uid = resolveIntroTarget(plan, decision);
  if (!uid) {
    if (!plan?.intent?.intro && !plan?.introAuthorized) return { plan, uid: "" };
    return {
      uid: "",
      plan: {
        ...plan,
        introAuthorized: false,
        intent: { ...plan.intent, intro: false },
        targets: new Set(),
        focus: new Set(),
        ids: [],
        extraIds: [],
        episodeIds: [],
      },
    };
  }
  return {
    uid,
    plan: {
      ...plan,
      introAuthorized: true,
      intent: { ...plan.intent, intro: true, active: true },
      targets: new Set([uid]),
      focus: new Set([uid]),
      ids: [uid],
      extraIds: [uid],
      episodeIds: [uid],
    },
  };
}

const digest = text => createHash("sha256").update(text).digest("hex").slice(0,24);
const claimHash = text => digest(fold(text).replace(/[。；;\s]+$/u,""));
const pieces = body => body.split(/[。；;\n]/u).map(s=>s.trim()).filter(Boolean);
const splitClauses = body => body.split(/[。；;，,\n]/u).map(s=>s.trim()).filter(Boolean);
function eligibleFacts(plan,uid,ranked) {
  const {db,chatKey,blocked,context}=plan;
  return groupWikiFacts(db,uid,blocked,chatKey,ranked.map(m=>m.id))
    .map(r=>({...r,body:stripLeadingMemoryTs(r.content).trim()}))
    .filter(r=>r.body && !unsafe(r.body) && !isBlockedUser(r.speaker_qq)
      && !conflictsWithEpisodes(context,r.body,uid,r.said_at || r.created_at));
}

export function introCandidates(plan) {
  if (!plan?.intent.intro || plan.targets.size!==1) return [];
  const [uid]=plan.targets;
  return plan.people.has(uid)?eligibleFacts(plan,uid,[]).filter(f=>f.body.length<=128).slice(0,6):[];
}

// The first digest describes the identity. The remaining bounded digests
// represent only clauses actually delivered to this ACP conversation.
// A header never acknowledges a fact, and an old full-card hash is harmless.
function entryFor(plan,person,matches,knownIds) {
  const {uid,room,relationship,names}=person;
  const {db,chatKey,context,seen,intent,targets,focus}=plan;
  // Never emit personal identity or facts for an ambiguously colliding member in `avoid`.
  if (plan.avoid?.has(uid)) return null;
  const named=focus.has(uid);
  const title=person.name || person.aliases[0] || room || person.selfAlias;
  const addsIdentity=(title && title!==room) || person.aliases.some(n=>n!==room)
    || (relationship && !/^(?:普通)?(?:群友|群成员|网友|成员)$/.test(relationship));
  const verifiedMatch = m => Boolean(m._verified);
  const detailed = targets.has(uid) && intent.active && (named || intent.subject || person.hasWiki)
    && (intent.intro || (!plan.neural && intent.words.size) || matches.some(m=>matchTopic(intent,m.content,m._vecSim,verifiedMatch(m))));
  // Log-only room speakers (no user_profiles row) must not emit bare identity headers
  // on ordinary noun substring collisions (e.g. a nickname "电脑" in "电脑怎么升级显卡").
  if (person.roomOnly && !detailed && !plan.direct?.has(uid)) return null;
  if (!named && !addsIdentity && !detailed) return null;
  const guarded=intent.intro && plan.allowedIntroFactIds!=null;
  const facts = (detailed || !person.inRoom) ? eligibleFacts(plan,uid,intent.intro ? [] : matches)
    .filter(f=>!guarded || plan.allowedIntroFactIds.has(f.id)) : [];
  if (!person.inRoom && !facts.length && !(guarded && named)) return null;
  const name = title || label(facts[0]?.about_name) || "群友";
  const identity = name+"("+uid+")";
  const otherNames = [...new Set([room,...person.aliases,person.selfAlias].filter(n=>n && n!==name))].slice(0,2);
  const header = guarded ? identity : [identity,otherNames.join("/"),relationship].filter(Boolean).join(" · ");
  const stamp = digest(chatKey+"\n"+header);
  const [old,...history] = (seen?.get(uid) || "").split(".");
  const known = old===stamp;
  const previous = new Set(known ? history : []);
  const choices=[];
  const avoidNames = conflictingNamesFor(uid, plan.people);
  const projectFact = (f, rawText) => {
    const knownNames = [...new Set([...names, f?.about_name, f?.subject].filter(Boolean))];
    return projectMemoryBody(rawText, {
      uid,
      names: knownNames,
      speakerQQ: f?.speaker_qq,
      status: f?.status,
      memoryScope: f?.memory_scope,
      avoidNames,
    }).text;
  };
  if (detailed && facts.length) {
    const claimNames = [...new Set([...names, ...facts.map(f=>f.about_name).filter(Boolean)])];
    if (intent.intro) {
      const auditRequired = Boolean(plan.neural || localNeural || process.env.HEPCAT_ML_DAEMON !== "0");
      let cardFacts = facts;
      if (!guarded) {
        const rawRoomFacts = groupWikiFacts(db, uid, plan.blocked, chatKey, []);
        if (rawRoomFacts.length > facts.length && rawRoomFacts.every(r =>
          !isBlockedUser(r.speaker_qq) && !conflictsWithEpisodes(context, stripLeadingMemoryTs(r.content).trim(), uid, r.said_at || r.created_at)
        )) {
          cardFacts = rawRoomFacts;
        }
      }
      const card = guarded ? {text:"",current:false,auditVersion:0} : readGroupCard(db,uid,chatKey,cardFacts);
      const { text: body, fromCard } = roomSummary(card,facts,context,uid,names,avoidNames,{auditRequired});
      for (const part of pieces(body)) {
        const source=facts.find(f=>sameClaim(f.body,part,claimNames,uid,avoidNames));
        // A card can split one fact across several sentences. Keep the
        // attribution of a partial quote, without crediting the whole fact.
        const row=source || facts.find(f=>splitClauses(f.body).some(s=>s===part || sameClaim(s,part,claimNames,uid,avoidNames)));
        const renderedPart = fromCard ? part : (row ? projectFact(row, part) : part);
        choices.push({body:renderedPart,id:row?.id,complete:Boolean(source)});
      }
      if (fromCard && body.endsWith("。") && choices.length) choices.at(-1).body+="。";
    } else {
      const scores=new Map(matches.map(m=>[m.id,{verified:Boolean(m._verified),semantic:Boolean(m._semanticMatch),sim:m._vecSim||0}]));
      const evidence=plan.neural
        ? facts.filter(f=>{ const s=scores.get(f.id); return s && (s.verified || (!s.semantic && matchTopic(intent,f.body,0,false)>0)); })
        : (matches.some(verifiedMatch) ? facts.filter(f=>scores.has(f.id)) : facts);
      const verifiedBody=new Map(matches.filter(m=>m._verifiedBody || m._verifiedText)
        .map(m=>[m.id,m._verifiedBody || m._verifiedText]));
      const ranked=rankFacts(evidence.map(f=>verifiedBody.has(f.id)?{...f,body:verifiedBody.get(f.id)}:f),intent,scores,claimNames);
      for (const item of ranked) {
        const src = facts.find(f=>f.id===item.id);
        const displayBody = verifiedBody.has(item.id) ? item.body : (src ? projectFact(src, item.body) : item.body);
        choices.push({...item, body:displayBody});
      }
    }
  }
  const fresh = choices.filter(x=>!previous.has(claimHash(x.body)) && !(x.id && knownIds?.has(x.id)));
  if (person.roomOnly && !fresh.length && !plan.direct?.has(uid)) return null;
  if (!named && (!addsIdentity || known) && !fresh.length) return null;
  const prefix = (named ? "提到 " : "发言 ") + (known ? identity : header);
  const priorPartial=new Set(choices.filter(x=>x.id && !x.complete && previous.has(claimHash(x.body))).map(x=>x.id));
  return {uid,stamp,prefix,previous,fresh,priorPartial,facts};
}

// A snapshot name is context for this fact only. Never register it as a current alias.
export function roomFactIdentity(plan,uid,snapshot,body) {
  const current=plan?.people?.get(String(uid))?.room || label(plan?.currentNames?.get(String(uid)));
  const past=label(snapshot);
  if (!current || !QQ.test(String(uid)) || !past || fold(past)===fold(current)) return null;
  return {current:current+"("+uid+")", note:body.includes(past) ? "〔当时名片："+past+"〕" : ""};
}

export function renderGroupWiki(plan, matches=[], knownIds=null, {neuralCap=plan?.neural,allowedIntroFactIds}={}) {
  // Synchronous callers cannot infer approval from an empty match list.
  if (plan?.intent.intro && plan.context?.episodes?.some(e=>!e.replaced_by && plan.targets.has(e.speaker)))
    allowedIntroFactIds??=new Set();
  if (plan) plan={...plan,neural:neuralCap,allowedIntroFactIds};
  const result = {text:"",seen:[],avoid:plan?.avoid || null,ids:[],hits:[],covered:new Map(),sourceIds:new Set()};
  if (!plan) return result;
  const {people,ids,chatKey,avoid}=plan;
  const hint = avoid ? " 同名或近名别猜号，指向不明时不@。" : "";
  const lines=[];
  let remaining=MAX_CHARS-"[GROUP_WIKI]".length-hint.length;
  for (const uid of ids) {
    if (lines.length>=MAX_PEOPLE) break;
    const rows=matches.filter(m=>m.scope===chatKey && m.about_qq===uid && m.status==="fact" && !m.assocHop);
    const card=entryFor(plan,people.get(uid),rows,knownIds);
    if (!card || card.prefix.length+1>remaining) continue;
    result.sourceIds.add(uid);
    let line=card.prefix;
    const bodies=[],routed=new Set(),rendered=new Map();
    for (const hit of card.fresh) {
      const source=hit.id ? card.facts.find(f=>f.id===hit.id)
        : card.facts.find(f=>f.about_name && hit.body.startsWith(f.about_name));
      const identity=source && roomFactIdentity(plan,uid,source.about_name,hit.body);
      const next=(bodies.length ? "；" : " · ")+(identity?.note || "")+hit.body;
      if (line.length+next.length+1>remaining) continue;
      line+=next;
      bodies.push(hit.body);
      if (hit.id) {
        routed.add(hit.id);
        if (!rendered.has(hit.id)) rendered.set(hit.id,[]);
        rendered.get(hit.id).push(hit);
      }
      for (const part of splitClauses(hit.body)) card.previous.add(claimHash(part));
      card.previous.add(claimHash(hit.body));
    }
    for (const [id,shown] of rendered) {
      const fact=card.facts.find(f=>f.id===id);
      if (!fact) continue;
      if (QQ.test(fact.speaker_qq)) result.sourceIds.add(String(fact.speaker_qq));
      // Only use this turn's output. A clause dropped for space or known
      // from an earlier session is not a fresh display of the full fact.
      const parts=splitClauses(fact.body);
      const emitted=shown.flatMap(h=>splitClauses(h.body));
      const claimNames=[...new Set([...(people.get(uid)?.names || []), fact.about_name, fact.subject].filter(Boolean))];
      const avoidNames=conflictingNamesFor(uid,people);
      if (!shown.some(h=>h.complete) && !(parts.length && parts.length===emitted.length
          && parts.every((s,i)=>s===emitted[i] || sameClaim(s,emitted[i],claimNames,uid,avoidNames)))) continue;
      if (result.ids.includes(id)) continue;
      result.ids.push(id);
      result.hits.push({id,content:shown.map(h=>h.body).join("；"),_why:["group-wiki"]});
    }
    // A candidate over budget stays eligible for normal recall. Keep prior
    // partial clauses separate to avoid replaying a whole unrelated row.
    result.covered.set(uid,{parts:bodies,routed,hashes:card.previous,priorPartial:card.priorPartial});
    result.seen.push([uid,[card.stamp,...[...card.previous].slice(-16)].join(".")]);
    lines.push(line);
    remaining-=line.length+1;
  }
  if (lines.length || hint) result.text="[GROUP_WIKI]"+hint+(lines.length ? "\n"+lines.join("\n") : "");
  return result;
}

export function buildGroupWiki(options) {
  return renderGroupWiki(prepareGroupWiki(options),options.matches,options.knownIds,options);
}

function coveredByWiki(plan,wiki,uid,body,extraNames=[]) {
  const cover=wiki.covered.get(uid);
  if (!cover) return false;
  const names=[...new Set([...(plan.people.get(uid)?.names || []), ...(extraNames || [])].filter(Boolean))];
  const avoidNames=conflictingNamesFor(uid,plan.people);
  return cover.hashes.has(claimHash(body)) || pieces(body).every(s=>
    cover.hashes.has(claimHash(s)) || cover.parts.some(x=>sameClaim(x,s,names,uid,avoidNames)));
}

// Route the other prompt sections through the same person and topic checks.
// Group announcements with no personal subject keep the normal recall path.
export function allowGroupMemory(plan,wiki,m) {
  if (!plan) return true;
  const uid=String(m.about_qq || "");
  const speaker=String(m.speaker_qq || "");
  const explicitGroupPublic=!uid && m.memory_scope==="group";
  if (explicitGroupPublic) {
    const sameRoom=m.scope===plan.chatKey || (m.scope==="global" && !speaker);
    if (!sameRoom || (speaker && (plan.blocked?.has(speaker) || isBlockedUser(speaker)))) return false;
    if (m.status==="fact" && (!m._historical && !isCurrentFact(m) || unsafe(stripLeadingMemoryTs(m.content)))) return false;
    if (plan.neural) return Boolean(m._verified);
    return true;
  }
  if (!uid) {
    // Legacy unattributed room rows (`about_qq===''` and `memory_scope!=='group'`) are NEVER
    // exempt from room, privacy, or topic authorization, and cannot leak via raw vector similarity.
    if (m.scope!==plan.chatKey || !plan.intent.active) return false;
    if (speaker && (plan.blocked?.has(speaker) || plan.excluded?.has(speaker) || plan.avoid?.has(speaker) || isBlockedUser(speaker))) return false;
    if (m.status==="fact" && (!m._historical && !isCurrentFact(m) || unsafe(stripLeadingMemoryTs(m.content)))) return false;
    if (plan.neural) return Boolean(m._verified);
    if (m._verified) return true;
    const body=stripLeadingMemoryTs(m.content).trim();
    const parts=splitClauses(body);
    if (parts.length>1) return parts.every(part=>matchTopic(plan.intent,part,0,false)>0);
    return Boolean(matchTopic(plan.intent,body,0,false));
  }
  if (m.scope!==plan.chatKey || plan.avoid?.has(uid) || plan.blocked?.has(uid) || plan.blocked?.has(speaker)
      || plan.excluded?.has(uid) || isBlockedUser(uid) || isBlockedUser(speaker)) return false;
  const {intent,targets,people}=plan;
  // In a single-speaker turn comparing themselves with at most one explicit target, allow verified
  // self-memories; disabled for multi-speaker batches and ambiguous collisions.
  const verifiedSpeaker = Boolean(m._verified && !intent.intro && plan.singleSpeaker && uid === plan.singleSpeaker && plan.focus.size <= 1);
  if (!targets.has(uid) && !verifiedSpeaker && !(!plan.focus.size && !people.has(uid) && m._named)) return false;
  // Do not let another section put back a whole row from which we
  // intentionally selected one clause. Partial rows stay off the seen list.
  if (m.status==="fact" && (!m._historical && !isCurrentFact(m) || unsafe(stripLeadingMemoryTs(m.content))
    || wiki.covered.get(uid)?.routed.has(m.id) || wiki.covered.get(uid)?.priorPartial?.has(m.id)
    || coveredByWiki(plan,wiki,uid,m.content,[m.about_name,m.subject]))) return false;
  if (!intent.active) return false;
  if (intent.intro && people.has(uid)) return false;
  if (plan.neural) return Boolean(m._verified);
  if (m._verified) return true;
  // Keep multi-clause display consistency with rankFacts: unverified multi-clause facts
  // cannot backfill wholesale into [MEMORIES] unless every clause matches the topic.
  const body=stripLeadingMemoryTs(m.content).trim();
  const parts=splitClauses(body);
  if (parts.length>1) return parts.every(part=>matchTopic(intent,part,0,false)>0);
  return Boolean(matchTopic(intent,body,0,false));
}

export function allowGroupRelation(plan,wiki,r,shown,verify=false) {
  if (!plan) return true;
  const {intent,targets,people}=plan;
  const ids=[r.subj_qq,r.obj_qq].map(id=>String(id || "")).filter(Boolean);
  if (!ids.some(uid=>targets.has(uid)) || ids.some(uid=>plan.avoid?.has(uid) || isBlockedUser(uid))) return false;
  const body=r.subj_name+r.pred+r.obj_name;
  if (unsafe(body) || isBlockedUser(r.speaker_qq) || !(intent.intro || (verify && intent.active) || matchTopic(intent,body))) return false;
  const uid=String(r.subj_qq || ""), person=people.get(uid);
  if (coveredByWiki(plan,wiki,uid,body,[r.subj_name])) return false;
  if (person?.relationship && wiki.covered.has(uid) && person.relationship===r.obj_name && /^(?:是|属于)$/.test(r.pred)) return false;
  const avoidNames = conflictingNamesFor(uid, people);
  return !shown.some(m=>m.about_qq===uid && m.status==="fact" && sameClaim(m.content,body,[...(person?.names||[]),m.about_name,r.subj_name].filter(Boolean),uid,avoidNames));
}

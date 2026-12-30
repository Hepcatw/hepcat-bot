// One room, one account, one turn. Never read the people-wall feed as a
// roster: imported profiles may belong to people this bot has never met.
import { createHash } from "node:crypto";
import { matchTopic, rankFacts, sameClaim, wikiIntent } from "./wiki-relevance.mjs";
import { conflictsWithEpisodes } from "./conversation-context.mjs";
import { groupWikiFacts, isCurrentFact, readGroupCard } from "./memory.mjs";
import { hasSensitiveSecret, looksLikeRuleMemory, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";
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
  if (unsafe(normalized) || /@|(?:qq(?:号)?|账号|群号|uid|id)\s*[:#-]?\s*\d{5,}|(?:^|\s)\d{5,}(?:\s|$)/iu.test(normalized)) return "";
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
  const recent=db.prepare("SELECT sender_id,substr(text,1,121) AS text FROM memory_chat_log WHERE chat_key=? AND bot_id=? AND is_bot=0 ORDER BY id DESC LIMIT 128").all(key,bot);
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
  // Use an indexed last-visible-message lookup. A group-scoped fact covers
  // members who have only been mentioned, or outlived chat-log retention.
  const solo = Object.keys(cfg.accounts || {}).every(id=>id===bot);
  const rows = db.prepare(`SELECT p.user_id,p.nickname,p.alias,p.relationship,p.owner_fields_json,length(p.wiki_card)>0 AS has_wiki,
    (SELECT l.sender_name FROM memory_chat_log l WHERE l.sender_id=p.user_id AND l.chat_key=?
      AND l.bot_id=? AND l.memory_visible=1 AND l.is_bot=0 ORDER BY l.created_at DESC,l.id DESC LIMIT 1) AS room_name
    FROM user_profiles p WHERE p.is_automated=0`).all(key,bot);
  // SQLite may evaluate both sides of AND in a SELECT result. Only look for
  // cross-account evidence on a roster miss, never scan a regular's whole log.
  const hasFact = solo && db.prepare(`SELECT 1 FROM memories m WHERE m.scope=? AND m.about_qq=?
    AND m.obsolete=0 AND m.status='fact' AND m.source!='diary' LIMIT 1`);
  const otherBot = solo && db.prepare(`SELECT 1 FROM chat_log WHERE sender_id=? AND chat_key=?
    AND bot_id<>? AND bot_id<>'' LIMIT 1`);
  let declared;
  for (const p of rows) {
    const uid = String(p.user_id);
    if (!QQ.test(uid) || excluded.has(uid) || /(?:^|\s|[,，/])(?:ai)?(?:机器人|bot)(?:$|\s|[,，/])/i.test(p.relationship || "")) continue;
    const inRoom = current.has(uid) || p.room_name != null;
    if (!inRoom && (!solo || !hasFact.get(key,uid) || otherBot.get(uid,key,bot))) continue;
    let manual;
    try { manual = JSON.parse(p.owner_fields_json); } catch {}
    const locked = name => Array.isArray(manual) && manual.includes(name);
    const field = name => locked(name) ? p[name] : "";
    const name = label(field("nickname"));
    const aliases = String(field("alias") || "").split(/[,，、/|]/u).map(x=>label(x)).filter(Boolean).slice(0,4);
    const room = label(current.get(uid) || p.room_name);
    let relationship=label(field("relationship"),40), selfAlias="";
    const autoRel=!locked("relationship") && /^(?:游戏搭档|队友|朋友|同学|同事|搭档|搭子|校友|同好)$/u.test(p.relationship);
    if (inRoom && ((!locked("alias") && p.alias) || autoRel)) {
      declared ??= declarations(db,key,bot,excluded,cfg);
      const d=declared.get(uid);
      if (!locked("alias") && d?.alias===fold(p.alias) && !/[,，、/|]/u.test(p.alias)) selfAlias=label(p.alias);
      if (autoRel && d?.relationship===fold(p.relationship)) relationship=p.relationship;
    }
    const base=room.replace(/（[^（）]+）$/u,"").trim();
    const names = [...new Set([name,...aliases,room,selfAlias,base].filter(Boolean))];
    people.set(uid,{uid,name,aliases,room,selfAlias,relationship,names,inRoom,hasWiki:Boolean(p.has_wiki)});
  }
  return people;
}

// A one-character nickname only counts as a standalone form of address.
// In particular, 鼠 in 老鼠洗完头 / 松鼠 / 鼠标 is not the person called 鼠.
function matchesName(text, name) {
  if (!name || !text.includes(name) || /^[\d\p{P}\p{S}\s]+$/u.test(name)) return false;
  const single = [...name].length === 1;
  for (let i=text.indexOf(name); i>=0; i=text.indexOf(name,i+name.length)) {
    const left = text[i-1] || "", right = text[i+name.length] || "";
    if (right==="(") continue;
    if (single) {
      if (left && !/[\s\p{P}\p{S}是叫给让跟对找问说和看骂催请喊由把像等谈聊邀与]/u.test(left)
        && !/(?:介绍(?:一下|下)?|说说|认识|关于|请问|提到|问一下|问下|叫做|记得|联系|告诉|说一下|找一下|比如)$/u.test(text.slice(0,i))) continue;
      if (right && !/[\s\p{P}\p{S}的呢啊呀在吗来要也又被让给说有会不还去为跟和真他她怎就是啥打哪从学喜爱做认养听叫几多常用刚把想这]/u.test(right)
        && !/^(?:以前|之前|平时|最近|什么时候|上次|原来|当时|后来|到底|工作|现在|擅长|负责|参加|周末|好像|读过|读的|为啥|什么|开始|最喜欢|毕业|过去|非得|何时|职业|家乡|生日|聊起)/u.test(text.slice(i+name.length))) continue;
    } else if ((/[a-z0-9_]$/.test(left) && /^[a-z0-9_]/.test(name))
      || (/[a-z0-9_]$/.test(name) && /^[a-z0-9_]/.test(right))) continue;
    return true;
  }
  return false;
}

function resolveNames(people, text, wakeNames) {
  const hits = new Map();
  for (const p of people.values()) {
    for (const raw of p.names) {
      const name = fold(raw);
      // The bot and a real person can share a name. Its wake words
      // alone can never establish or replace a person's identity.
      if (wakeNames.has(name)) continue;
      const manual = p.name === raw || p.aliases.includes(raw);
      if ((!manual && [...name].length < 2) || !matchesName(text,name)) continue;
      const rank = manual ? 2 : p.room===raw ? 1 : 0;
      if (!hits.has(name) || hits.get(name).rank < rank) hits.set(name,{rank,ids:new Set()});
      if (hits.get(name).rank === rank) hits.get(name).ids.add(p.uid);
    }
  }
  const targets = new Set(), avoid = new Set();
  for (const [name,{ids}] of hits) {
    if (ids.size === 1) targets.add([...ids][0]);
    // Only veto near-name collisions. Never redirect the generated reply
    // to a different account or block an unrelated person by default.
    for (const p of people.values()) {
      if (p.names.some(n=>fold(n).includes(name) || name.includes(fold(n)))) avoid.add(p.uid);
    }
  }
  return {targets,avoid,found:hits.size>0};
}

// Previous explicit mentions are only hints tied to live, visible rows.
// No text, cards or permanent alias mappings are kept in this cache.
function addressed(db,key,bot,item) {
  const targets = new Set((item.groupAtIds || []).filter(uid=>QQ.test(uid) && uid!==bot));
  let unresolved = false;
  if (item.replyToId) {
    const rows = db.prepare(`SELECT sender_id,is_bot FROM memory_chat_log
      WHERE chat_key=? AND bot_id=? AND message_id=? LIMIT 2`).all(key,bot,String(item.replyToId));
    if (rows.length!==1) unresolved = true;
    else if (!rows[0].is_bot && QQ.test(rows[0].sender_id) && rows[0].sender_id!==bot) targets.add(rows[0].sender_id);
  }
  return {targets,unresolved};
}

function followUp(db, chatKey, bot, items, people, now, turns, anchors, wakeNames) {
  const ids = items.map(i=>Number(i.logId)).filter(n=>n>0);
  const before = ids.length ? Math.min(...ids) : Number.MAX_SAFE_INTEGER;
  const floor = db.prepare("SELECT reset_after FROM chat_context WHERE chat_key=? AND bot_id=?").get(chatKey,bot)?.reset_after || 0;
  const recent = db.prepare(`SELECT id,sender_id,text,is_bot,reply_to_id FROM memory_chat_log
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
    const resolved = resolveNames(people,s,wakeNames);
    if (resolved.found) return resolved;
  }
  return null;
}

// A legacy card has no provenance. For it and for cards spanning several
// rooms, select only clauses actually evidenced here. Fall back to the
// room's facts when a paraphrase can't be attributed without guessing.
function roomSummary(card, facts, context, uid) {
  if (card.current && !unsafe(card.text) && !conflictsWithEpisodes(context,card.text,uid)
      && ![...card.text.matchAll(/\d{5,15}/g)].some(m=>m[0]!==uid)) {
    const clean = card.text.replace(/[（(]QQ(?:号)?[：:\s]*\d{5,15}[）)]/gi,"").trim();
    // Room-only batching proves provenance of the input, not of every
    // generated sentence. If the text is unrelated or borrows unsupported
    // numbers, use the room's evidence below. Do not hide it as "covered".
    const source = facts.map(f=>f.body).join("\n").toLowerCase();
    const numbers = new Set(source.match(/\d+/g) || []);
    const grounded = clause => {
      const raw = clause.trim().toLowerCase();
      if (!raw) return true;
      if ((raw.match(/\d+/g) || []).some(n=>!numbers.has(n))) return false;
      const pairs = new Set();
      for (let n=0; n+1<raw.length; n++) {
        const pair=raw.slice(n,n+2);
        if (/^[\p{L}\p{N}]{2}$/u.test(pair) && source.includes(pair)) pairs.add(pair);
      }
      return pairs.size>=2 || (raw.length>=2 && source.includes(raw));
    };
    if (clean && clean.length<=210 && clean.split(/[。；;！!？?\n]/u).every(grounded)) return clean;
  }
  const parts = [];
  const add = value=>{
    if (!value || parts.some(p=>p.includes(value) || value.includes(p))) return;
    if (value.length > 128 || parts.join("；").length + value.length > 128) return;
    parts.push(value);
  };
  const evidence = facts.map(r=>r.body);
  const clauses = String(card.text || "").split(/[。；，,！!？?\n]/u).map(x=>x.trim());
  for (const s of clauses) {
    if (s.length>=4 && !unsafe(s) && evidence.some(body=>body.split(/[。；，,！!？?\n]/u).some(x=>x.trim()===s)) && !conflictsWithEpisodes(context,s,uid)) add(s);
    if (parts.length >= 3) break;
  }
  for (const s of evidence) {
    if (parts.length >= 2) break;
    add(s);
  }
  return parts.join("；");
}

export function prepareGroupWiki({db,chatKey,items,cfg,selfId,ownerQQ,blocked=new Set(),context,seen,anchors,now=Date.now()}) {
  const room = String(chatKey).match(/^group:(\d{5,15})$/)?.[1];
  const bot = String(cfg.botQQ || selfId || "");
  if (!room || !QQ.test(bot) || (selfId && String(selfId)!==bot) || !items.length
      || !(cfg.allowAllGroups || cfg.allowedGroups?.some(id=>String(id)===room))) return null;
  const excluded = new Set([bot,String(ownerQQ || ""),String(cfg.ownerQQ || ""),...blocked,
    ...(cfg.ignoredBotIds || []).map(String)]);
  const people = roster(db,chatKey,bot,items,excluded,cfg);
  const direct = new Set();
  let unresolved = false;
  for (const item of items) {
    const hit = addressed(db,chatKey,bot,item);
    for (const uid of hit.targets) direct.add(uid);
    unresolved ||= hit.unresolved;
    if (anchors && item.logId>0 && (hit.targets.size || item.replyToId)) {
      anchors.set(bot+"/"+chatKey+"/"+item.logId,{groupAtIds:item.groupAtIds,replyToId:item.replyToId});
      if (anchors.size > 128) anchors.delete(anchors.keys().next().value);
    }
  }
  const speakers = new Set(items.map(i=>String(i.senderId)).reverse());
  const query = fold(items.map(i=>String(i.text || "").slice(0,640)).join(" ")
    .replace(/\[[^\]]{0,500}\]|@\d{5,15}\b/g," "));
  const wakeNames = new Set([cfg.botName,cfg.botAliases].join(",").split(/[,，、|/\n]+/).map(fold).filter(Boolean));
  let resolved = resolveNames(people,query,wakeNames);
  const turns = Math.round(Number(cfg.workingMemoryTurns ?? 10));
  if (!unresolved && !direct.size && !resolved.found && turns>0 && /他|她|对方|那位|这位|刚才|刚刚|是谁|骂回去|怼回去|怎么不|然后呢|说的是/.test(query)) {
    resolved = followUp(db,chatKey,bot,items,people,now,turns,anchors,wakeNames) || resolved;
  }

  const focus = new Set([...direct,...resolved.targets]);
  const avoid = resolved.avoid;
  for (const uid of [...focus,...speakers]) avoid.delete(uid);
  const names = [...wakeNames];
  for (const uid of new Set([...focus,...speakers])) names.push(...(people.get(uid)?.names || []));
  const intent=wikiIntent(query,{focus:focus.size>0,names});
  const targets = focus.size || resolved.found || unresolved ? focus : speakers;
  const ids = [...new Set([...focus,...speakers])].filter(uid=>people.has(uid) && !isBlockedUser(uid));
  const extraIds = intent.active ? ids.filter(uid=>focus.has(uid)).slice(0,MAX_PEOPLE) : [];
  // An alias question may use this room's explicit short-term correction
  // without turning an identity-only lookup into a full Wiki request.
  const episodeIds = !intent.active && /叫什么|叫啥|怎么叫|怎么喊|称呼|昵称|外号|别名|约定|约好/.test(query)
    ? ids.filter(uid=>focus.has(uid)).slice(0,MAX_PEOPLE) : extraIds;
  const currentNames=new Map(items.map(i=>[String(i.senderId),i.senderName]));
  return {db,chatKey,context,blocked,people,currentNames,seen,ids,targets,focus,intent,extraIds,episodeIds,avoid:avoid.size ? avoid : null};
}

const digest = text => createHash("sha256").update(text).digest("hex").slice(0,24);
const claimHash = text => digest(fold(text).replace(/[。；;\s]+$/u,""));
const pieces = body => body.split(/[。；;\n]/u).map(s=>s.trim()).filter(Boolean);
function eligibleFacts(plan,uid,ranked) {
  const {db,chatKey,blocked,context}=plan;
  return groupWikiFacts(db,uid,blocked,chatKey,ranked.map(m=>m.id))
    .map(r=>({...r,body:stripLeadingMemoryTs(r.content).trim()}))
    .filter(r=>r.body && !unsafe(r.body) && !isBlockedUser(r.speaker_qq)
      && !conflictsWithEpisodes(context,r.body,uid,r.said_at || r.created_at));
}

// The first digest describes the identity. The remaining bounded digests
// represent only clauses actually delivered to this ACP conversation.
// A header never acknowledges a fact, and an old full-card hash is harmless.
function entryFor(plan,person,matches,knownIds) {
  const {uid,room,relationship,names}=person;
  const {db,chatKey,context,seen,intent,targets,focus}=plan;
  const named=focus.has(uid);
  const title=person.name || person.aliases[0] || room || person.selfAlias;
  const addsIdentity=(title && title!==room) || person.aliases.some(n=>n!==room)
    || (relationship && !/^(?:普通)?(?:群友|群成员|网友|成员)$/.test(relationship));
  const detailed = targets.has(uid) && intent.active && (named || intent.subject || person.hasWiki)
    && (intent.cue || intent.intro || intent.fields.size || matches.some(m=>matchTopic(intent,m.content,m._vecSim)));
  if (!named && !addsIdentity && !detailed) return null;
  const facts = (detailed || !person.inRoom) ? eligibleFacts(plan,uid,intent.intro ? [] : matches) : [];
  if (!person.inRoom && !facts.length) return null;
  const name = title || label(facts[0]?.about_name) || "群友";
  const identity = name+"("+uid+")";
  const otherNames = [...new Set([room,...person.aliases,person.selfAlias].filter(n=>n && n!==name))].slice(0,2);
  const header = [identity,otherNames.join("/"),relationship].filter(Boolean).join(" · ");
  const stamp = digest(chatKey+"\n"+header);
  const [old,...history] = (seen?.get(uid) || "").split(".");
  const known = old===stamp;
  const previous = new Set(known ? history : []);
  const choices=[];
  if (detailed && facts.length) {
    if (intent.intro) {
      const card = readGroupCard(db,uid,chatKey,facts);
      const body = roomSummary(card,facts,context,uid);
      for (const part of pieces(body)) {
        const source=facts.find(f=>sameClaim(f.body,part,names));
        // A card can split one fact across several sentences. Keep the
        // attribution of a partial quote, without crediting the whole fact.
        const row=source || facts.find(f=>f.body.split(/[。；;，,\n]/u).some(s=>s.trim()===part));
        choices.push({body:part,id:row?.id,complete:Boolean(source)});
      }
      if (card.current && body.endsWith("。") && choices.length) choices.at(-1).body+="。";
    } else {
      const scores=new Map(matches.map(m=>[m.id,m._vecSim || 0]));
      choices.push(...rankFacts(facts,intent,scores,names));
    }
  }
  const fresh = choices.filter(x=>!previous.has(claimHash(x.body)) && !(x.id && knownIds?.has(x.id)));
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

export function renderGroupWiki(plan, matches=[], knownIds=null) {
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
      for (const part of hit.body.split(/[。；;，,\n]/u).filter(Boolean)) card.previous.add(claimHash(part));
      card.previous.add(claimHash(hit.body));
    }
    for (const [id,shown] of rendered) {
      const fact=card.facts.find(f=>f.id===id);
      if (!fact) continue;
      if (QQ.test(fact.speaker_qq)) result.sourceIds.add(String(fact.speaker_qq));
      // Only use this turn's output. A clause dropped for space or known
      // from an earlier session is not a fresh display of the full fact.
      const split=s=>s.split(/[。；;，,\n]/u).map(x=>x.trim()).filter(Boolean);
      const parts=split(fact.body);
      const emitted=shown.flatMap(h=>split(h.body));
      if (!shown.some(h=>h.complete) && !(parts.length && parts.length===emitted.length
          && parts.every((s,i)=>s===emitted[i]))) continue;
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
  return renderGroupWiki(prepareGroupWiki(options),options.matches,options.knownIds);
}

function coveredByWiki(plan,wiki,uid,body) {
  const cover=wiki.covered.get(uid);
  if (!cover) return false;
  const names=plan.people.get(uid)?.names || [];
  return cover.hashes.has(claimHash(body)) || pieces(body).every(s=>
    cover.hashes.has(claimHash(s)) || cover.parts.some(x=>sameClaim(x,s,names)));
}

// Route the other prompt sections through the same person and topic checks.
// Group announcements with no personal subject keep the normal recall path.
export function allowGroupMemory(plan,wiki,m) {
  const uid=String(m.about_qq || "");
  if (!plan || !uid) return true;
  if (plan.avoid?.has(uid) || isBlockedUser(uid) || isBlockedUser(m.speaker_qq)) return false;
  const {intent,targets,people}=plan;
  if (!targets.has(uid) && !(!plan.focus.size && !people.has(uid) && m._named)) return false;
  // Do not let another section put back a whole row from which we
  // intentionally selected one clause. Partial rows stay off the seen list.
  if (m.status==="fact" && (!isCurrentFact(m) || unsafe(stripLeadingMemoryTs(m.content))
    || wiki.covered.get(uid)?.routed.has(m.id) || wiki.covered.get(uid)?.priorPartial?.has(m.id)
    || coveredByWiki(plan,wiki,uid,m.content))) return false;
  if (!intent.active) return false;
  if (intent.intro && people.has(uid)) return false;
  return Boolean(matchTopic(intent,m.content,m._vecSim));
}

export function allowGroupRelation(plan,wiki,r,shown) {
  if (!plan) return true;
  const {intent,targets,people}=plan;
  const ids=[r.subj_qq,r.obj_qq].map(id=>String(id || "")).filter(Boolean);
  if (!ids.some(uid=>targets.has(uid)) || ids.some(uid=>plan.avoid?.has(uid) || isBlockedUser(uid))) return false;
  const body=r.subj_name+r.pred+r.obj_name;
  if (unsafe(body) || isBlockedUser(r.speaker_qq) || !(intent.intro || intent.relation || matchTopic(intent,body))) return false;
  const uid=String(r.subj_qq || ""), person=people.get(uid);
  if (coveredByWiki(plan,wiki,uid,body)) return false;
  if (person?.relationship && wiki.covered.has(uid) && person.relationship===r.obj_name && /^(?:是|属于)$/.test(r.pred)) return false;
  return !shown.some(m=>m.about_qq===uid && m.status==="fact" && sameClaim(m.content,body,person?.names));
}

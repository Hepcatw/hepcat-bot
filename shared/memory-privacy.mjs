import { forgetMimicEvidence } from "./mimic-privacy.mjs";
import { memoryScopeAllowed, memoryUserAllowed } from "./memory-access.mjs";
// Invalidation is part of the same SQLite transaction as editing a fact.
// The operator's chat ledger remains auditable. Hidden evidence cannot be used
// for replay, distillation, mimicry, cross-room summaries or re-indexing.
import { rowsOf } from "./sqlite-helpers.mjs";
import { matchesMemoryKeyword, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";

export function scopePeer(scope) {
  return String(scope || "").match(/^(?:user|private):(\d+)(?::work)?$/)?.[1] || "";
}

export function involvesBlockedUser(row, blocked) {
  return !memoryScopeAllowed(row.scope) || [row.about_qq, row.speaker_qq, scopePeer(row.scope)]
    .some(id => id && (!memoryUserAllowed(id) || blocked.has(String(id))));
}

export function bumpMemoryVersion(db) {
  return Number(db.prepare(`INSERT INTO app_meta(key,value) VALUES ('memory_forget_version','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1 RETURNING value`).get().value);
}

export function chatRevision(db, chatKey) {
  return String(db.prepare(`SELECT SUM(CAST(value AS INTEGER)) AS rev FROM app_meta
    WHERE key IN ('memory_rev:global',?)`).get("memory_rev:" + chatKey)?.rev || 0);
}

export function clearDerivedContext(db, keys) {
  const impression = db.prepare("DELETE FROM chat_impressions WHERE chat_key=?");
  const seen = db.prepare("UPDATE chat_sessions SET seen_state_json='' WHERE chat_key=?");
  const recall = db.prepare("DELETE FROM memory_recall_log WHERE where_key=?");
  const changed = db.prepare(`INSERT INTO app_meta(key,value) VALUES(?,'1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
  for (const key of keys) {
    if (!key) continue;
    changed.run("memory_rev:"+key);
    impression.run(key);
    seen.run(key);
    recall.run(key);
  }
}

// Keep only matching rows in memory, even on a global keyword search. Finish
// reading before updating visibility so a scan never mutates its own cursor.
function matchingLogs(db, condition, args, keywords) {
  const statement = db.prepare(`SELECT id,chat_key,sender_id,bot_id,is_bot,message_id,text
    FROM chat_log WHERE memory_visible<>0 AND (${condition})`);
  const matches = [];
  for (const row of rowsOf(statement,...args)) {
    if (keywords.some(q => matchesMemoryKeyword(row.text, q))) matches.push(row);
  }
  return matches;
}

function maskLogs(db, rows, keys, confirmed = "") {
  if (!rows.length) return;
  // 1 = normal, 0 = fully excluded, 2 = retain only an already superseded
  // appointment in the episode ledger. The raw message never goes back to
  // replay or distillation. An explicit forget always transitions 2 to 0.
  const hide = db.prepare("UPDATE chat_log SET memory_visible=? WHERE id=? AND memory_visible<>0");
  const revised = confirmed && db.prepare(`SELECT 1 FROM chat_episodes old
    JOIN chat_episodes next ON next.bot_id=old.bot_id AND next.log_id=old.replaced_by
      AND next.slot=old.slot AND next.speaker=old.speaker AND next.replaced_by=0
    WHERE old.log_id=? AND instr(old.slot,'/')>0 AND instr(?,next.value)>0
      AND NOT EXISTS (SELECT 1 FROM chat_episodes active WHERE active.log_id=old.log_id
        AND active.bot_id=old.bot_id AND active.replaced_by=0 AND instr(?,active.value)=0)
    LIMIT 1`);
  const replies = db.prepare(`SELECT id,message_id,text FROM chat_log
    WHERE chat_key=? AND bot_id=? AND id>? AND (is_bot=1 OR sender_id='bot' OR sender_id=?)
    AND id < COALESCE((SELECT MIN(id) FROM chat_log WHERE chat_key=? AND bot_id=? AND id>?
      AND is_bot=0 AND sender_id<>'bot' AND sender_id<>?),9223372036854775807)`);
  const digest = db.prepare("DELETE FROM bot_group_replies WHERE chat_key=? AND ((message_id<>'' AND message_id=?) OR body=?)");
  const hideRow = r => {
    const keepEpisode = revised && revised.get(r.id,confirmed,confirmed);
    hide.run(keepEpisode ? 2 : 0, r.id);
    if (r.chat_key.startsWith("group:")) digest.run(r.chat_key, r.message_id || "", r.text);
  };
  for (const row of rows) {
    keys.add(row.chat_key);
    hideRow(row);
    if (row.is_bot || row.sender_id === "bot" || row.sender_id === row.bot_id) continue;
    for (const reply of replies.all(row.chat_key,row.bot_id,row.id,row.bot_id,row.chat_key,row.bot_id,row.id,row.bot_id)) {
      hideRow({ ...reply, chat_key:row.chat_key });
    }
  }
}

// Retire the affected group sessions if a human binding changes. Leave
// room impressions and unrelated conversations (including DMs) untouched.
export function retireGroupIdentity(db, uid) {
  const keys = db.prepare(`SELECT DISTINCT chat_key FROM chat_log WHERE sender_id=? AND is_bot=0 AND chat_key GLOB 'group:*'
    UNION SELECT scope FROM memories WHERE about_qq=? AND scope GLOB 'group:*'
    UNION SELECT chat_key FROM chat_sessions WHERE chat_key GLOB 'group:*'
      AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(seen_state_json) THEN seen_state_json ELSE '{}' END,'$.profiles') p
        WHERE p.type='array' AND json_extract(p.value,'$[0]')=?)`).all(uid,uid,uid);
  const changed = db.prepare(`INSERT INTO app_meta(key,value) VALUES(?,'1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
  const clear = db.prepare("UPDATE chat_sessions SET seen_state_json='' WHERE chat_key=?");
  for (const {chat_key} of keys) {
    changed.run("memory_rev:"+chat_key);
    clear.run(chat_key);
  }
}

const profileFields = ["impression","alias","relationship","style","persona","handle","birthday","like_status","wiki_card","evidence_json","tags_json","affinity_events_json"];
function clearProfileEvidence(db, uid, keywords, invalidateWiki, forgetName = false) {
  const profile = db.prepare("SELECT * FROM user_profiles WHERE user_id=?").get(uid);
  if (!profile) return false;
  const fields = profileFields.filter(k => profile[k] && keywords.some(q => matchesMemoryKeyword(profile[k], q)));
  if (forgetName && profile.nickname && keywords.some(q=>matchesMemoryKeyword(profile.nickname,q))) fields.push("nickname");
  if (!invalidateWiki && !fields.length) return false;
  if (fields.some(k=>["nickname","alias","relationship"].includes(k) && profile.owner_fields_json?.includes('"'+k+'"')))
    retireGroupIdentity(db,uid);
  const clear = new Set(["wiki_card", ...fields]);
  // Automatically generated impressions are paraphrases and may not contain
  // the literal keyword. Retain unrelated manually curated fields.
  if (!profile.owner_fields_json?.includes('"impression"')) clear.add("impression");
  if (clear.has("impression") && !clear.has("evidence_json")) {
    db.prepare(`UPDATE user_profiles SET evidence_json=CASE WHEN json_valid(evidence_json)
      THEN json_remove(evidence_json,'$.impression','$._overlay','$._parts') ELSE '' END WHERE user_id=?`).run(uid);
  }
  const sets = [...clear].map(k => k === "tags_json" || k === "affinity_events_json" ? k + "='[]'" : k + "=''");
  let locked;
  try { locked = JSON.parse(profile.owner_fields_json); } catch {}
  const keep = Array.isArray(locked) ? locked.filter(k => !clear.has(k)) : [];
  db.prepare(`UPDATE user_profiles SET wiki_updated_at=0, wiki_sources_json='[]', owner_fields_json=?, ${sets.join(",")} WHERE user_id=?`).run(JSON.stringify(keep),uid);
  return true;
}

// Ordinary maintenance should not cancel an in-flight answer or mask a
// speaker's words. A bounded list lets a warm session refresh changed facts
// only. Sessions older than the list refresh their memory section once.
export function retireDerivedFacts(db, rows) {
  const affected = new Map();
  function changed(key, id, uid) {
    if (!key) return;
    if (!affected.has(key)) affected.set(key, []);
    affected.get(key).push([id,uid]);
  }
  const detach = db.prepare("DELETE FROM memory_assoc WHERE from_id=? OR to_id=?");
  const card = db.prepare("SELECT wiki_card,wiki_sources_json,impression,owner_fields_json,evidence_json FROM user_profiles WHERE user_id=?");
  const impression = db.prepare("SELECT * FROM chat_impressions WHERE chat_key=?");
  for (const row of rows) {
    const uid = String(row.about_qq || scopePeer(row.scope) || "");
    const room = String(row.scope || "global").replace(/^user:/,"private:");
    changed(room,row.id,uid);
    detach.run(row.id,row.id);
    const matches = text => literalEvidence(text, row.content) || literalEvidence(text, row.quote);
    const imp = impression.get(room);
    if (imp) {
      const fields = ["topics","impression","short_term","vibe"].filter(k=>matches(imp[k]));
      let held={};
      try { held=JSON.parse(imp.isolated_json || "{}"); } catch {}
      let dirty=false;
      for (const [k,items] of Object.entries(held || {})) {
        if (!Array.isArray(items)) continue;
        const keep=items.filter(item=>!matches(item?.value));
        if (keep.length!==items.length) {
          dirty=true;
          if (keep.length) held[k]=keep; else delete held[k];
        }
      }
      if (dirty) db.prepare("UPDATE chat_impressions SET isolated_json=? WHERE chat_key=?")
        .run(Object.keys(held).length ? JSON.stringify(held) : "",room);
      if (fields.length) {
        db.prepare("UPDATE chat_impressions SET "+fields.map(k=>k+"=''").join(",")+" WHERE chat_key=?").run(room);
        db.prepare("DELETE FROM chat_impressions WHERE chat_key=? AND topics='' AND impression='' AND short_term='' AND vibe='' AND isolated_json=''").run(room);
      }
    }
    if (!uid) continue;
    const p = card.get(uid);
    if (!p) continue;
    let refs;
    try { refs = JSON.parse(p.wiki_sources_json); } catch {}
    const linked = Array.isArray(refs) && refs.length ? refs.some(ref=>Number(ref?.id)===row.id)
      : matches(p.wiki_card);
    const stale = !p.owner_fields_json?.includes('"impression"') && matches(p.impression);
    if (linked) db.prepare("UPDATE user_profiles SET wiki_card='',wiki_updated_at=0,wiki_sources_json='[]' WHERE user_id=?").run(uid);
    if (stale) db.prepare(`UPDATE user_profiles SET impression='',evidence_json=CASE WHEN json_valid(evidence_json)
      THEN json_remove(evidence_json,'$.impression','$._overlay','$._parts') ELSE '' END WHERE user_id=?`).run(uid);
    if (!stale && p.evidence_json) {
      let ev;
      try { ev=JSON.parse(p.evidence_json); } catch {}
      if (Array.isArray(ev?._parts) && ev._parts.some(x=>matches(x?.text) || matches(x?.quote))) {
        ev._parts=ev._parts.filter(x=>!matches(x?.text) && !matches(x?.quote));
        if (matches(ev.impression?.text) || matches(ev.impression?.quote)) delete ev.impression;
        db.prepare("UPDATE user_profiles SET evidence_json=? WHERE user_id=?").run(JSON.stringify(ev),uid);
        changed("private:"+uid,row.id,uid);
      }
    }
    if (linked || stale) changed("private:"+uid,row.id,uid);
  }
  if (rows.length) db.prepare(`INSERT INTO app_meta(key,value) VALUES('memory_maintenance_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`).run();
  markDataChanged(db,affected);
}

export function markDataChanged(db, affected) {
  const read = db.prepare("SELECT value FROM app_meta WHERE key=?");
  const write = db.prepare("INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  for (const [scope,entries] of affected) {
    const key = "memory_data_rev:"+scope;
    let changes;
    try { changes = JSON.parse(read.get(key)?.value); } catch {}
    if (!Array.isArray(changes)) changes = [];
    let sequence = Number(changes.at(-1)?.[0]) || 0;
    for (const [id,uid] of entries) changes.push([++sequence,id,uid]);
    write.run(key,JSON.stringify(changes.slice(-128)));
  }
}

function literalEvidence(value, content) {
  if (!value || !content) return false;
  const clean = s => stripLeadingMemoryTs(s).replace(/[\s\p{P}\p{S}]+/gu,"");
  const fact = clean(content), text = clean(value);
  if (fact.length < 3 || !text) return false;
  if (text.includes(fact)) return true;
  // Old summaries have no source IDs. Accept a short, ordered extract such
  // as 周五见面 from 约好了周五八点见面, never a single common word.
  if (text.length < 4 || text.length > fact.length) return false;
  let at = 0;
  for (const c of text) {
    at = fact.indexOf(c,at);
    if (at < 0) return false;
    at++;
  }
  return true;
}

export function expireFacts(db, rows) {
  const archived = [];
  const archive = db.prepare("UPDATE memories SET obsolete=1, embedding=NULL, embedding_model='', embedding_dim=0 WHERE id=? AND obsolete=0");
  for (const row of rows) if (archive.run(row.id).changes) archived.push(row);
  if (archived.length) {
    retireDerivedFacts(db, archived);
  }
  return { pruned: archived.length };
}

// These cleanups run only on an explicit forget/correction. Changing
// permissions never invokes them. Trace both displayed and unshown hits.
function clearRecallEvidence(db, { ids = new Set(), query = "", uid = "", related = new Set() }) {
  const del = db.prepare("DELETE FROM memory_recall_log WHERE id=?");
  const array = raw => {
    try { const x = JSON.parse(raw); return Array.isArray(x) ? x : []; }
    catch { return []; }
  };
  let count = 0;
  for (const row of db.prepare("SELECT * FROM memory_recall_log").all()) {
    const hits = array(row.hits_json);
    const linked = array(row.shown_ids_json).some(id=>ids.has(Number(id)))
      || hits.some(h=>ids.has(Number(h?.id)) || ids.has(Number(h?.via)));
    const active = !uid || scopePeer(row.where_key)===uid || related.has(row.where_key);
    const literal = value => query ? matchesMemoryKeyword(value,query)
      : Boolean(uid && String(value || "").match(/\d{5,15}/g)?.includes(uid));
    if (linked || ((active || !query) && (literal(row.query) || hits.some(h=>literal(h?.text || h?.content)))))
      count += del.run(row.id).changes;
  }
  return count;
}

function personNames(db, uid) {
  const profile = db.prepare("SELECT nickname,alias,handle FROM user_profiles WHERE user_id=?").get(uid);
  const names = new Set([profile?.nickname,profile?.handle,...String(profile?.alias || "").split(/[、,，/]/u).map(x=>x.trim())]);
  for (const r of db.prepare("SELECT DISTINCT sender_name FROM chat_log WHERE sender_id=? AND is_bot=0").all(uid))
    names.add(r.sender_name);
  const used = db.prepare("SELECT 1 FROM chat_log WHERE sender_id!=? AND sender_name=? LIMIT 1");
  for (const name of names) {
    if (!name || name.trim()!==name || name.length<2 || /^(?:\d+|用户|群友|群主|机器人|主人|管理员|朋友|同学|匿名)$/u.test(name)
        || used.get(uid,name)) names.delete(name);
  }
  if (names.size) for (const p of db.prepare("SELECT nickname,alias,handle FROM user_profiles WHERE user_id!=?").all(uid)) {
    names.delete(p.nickname);
    names.delete(p.handle);
    for (const alias of String(p.alias || "").split(/[、,，/]/u)) names.delete(alias.trim());
  }
  return names;
}

function sourcesContain(json, uid) {
  try {
    const source = JSON.parse(json);
    return Array.isArray(source?.ids) && source.ids.includes(String(uid));
  } catch { return false; }
}

function clearReplyEvidence(db, keys, predicate) {
  const remove = db.prepare("DELETE FROM bot_group_replies WHERE id=?");
  for (const row of db.prepare("SELECT id,chat_key,body,provenance_json FROM bot_group_replies").all()) {
    if (!predicate(row)) continue;
    remove.run(row.id);
    keys.add(row.chat_key);
  }
}

export function invalidateFact(db, row, { mask = true, query = "", confirmed = "" } = {}) {
  const uid = String(row.about_qq || scopePeer(row.scope));
  // The owner of a user: scope selects its source conversation. A fact can
  // be about a different participant, whose own DM may contain the same text.
  const privatePeer = /^user:(\d+)$/.exec(row.scope)?.[1];
  const scope = privatePeer ? "private:" + privatePeer : row.scope;
  const keys = new Set([row.scope, scope]);
  if (uid && !privatePeer) {
    keys.add("private:" + uid);
    keys.add("private:" + uid + ":work");
  }
  const needles = [query, stripLeadingMemoryTs(row.content), row.quote].filter(x => x && x.length >= 2);
  if (uid) clearProfileEvidence(db, uid, needles, true);
  if (mask && needles.length) {
    // A group correction must never hide a coincidentally identical DM.
    // Identical text by someone else in the same group is independent evidence.
    const speaker = String(row.speaker_qq || uid || "");
    const rows = scope.startsWith("group:") && speaker
      ? matchingLogs(db, "chat_key=? AND sender_id=?", [scope, speaker], needles)
      : matchingLogs(db, "chat_key=?", [scope], needles);
    if (rows.length) forgetMimicEvidence(db,{logIds:rows.map(r=>r.id)});
    maskLogs(db, rows, keys, confirmed);
  }
  // Old evidence can also appear as a relation (for example "小桥 住在 西城").
  if (needles.length) {
    const relations = db.prepare(`SELECT id,subj_qq,subj_name,pred,obj_name,quote FROM memory_relations
      WHERE obsolete=0 AND chat_key IN (?,?) AND (?='' OR subj_qq=? OR obj_qq=? OR speaker_qq=?)`)
      .all(row.scope === "global" ? "" : row.scope, scope === "global" ? "" : scope, uid, uid, uid, uid);
    const retire = db.prepare("UPDATE memory_relations SET obsolete=1 WHERE id=?");
    for (const r of relations) {
      // First-person evidence may have been stored with a resolved display
      // name. Substitute only the verified subject, never an arbitrary speaker.
      const own = uid && r.subj_qq === uid ? "我"+r.pred+r.obj_name : "";
      if (needles.some(q => matchesMemoryKeyword(r.subj_name+r.pred+r.obj_name, q)
        || (own && matchesMemoryKeyword(own, q))
        || (r.quote && matchesMemoryKeyword(r.quote, q)))) retire.run(r.id);
    }
  }
  db.prepare("DELETE FROM memory_assoc WHERE from_id=? OR to_id=?").run(row.id,row.id);
  clearRecallEvidence(db,{ids:new Set([row.id])});
  clearDerivedContext(db, keys);
}

export function forgetKeywordEvidence(db, query, uid, linkedKeys = [], ids = new Set()) {
  const keys = new Set(linkedKeys);
  const matches = uid
    ? matchingLogs(db, "sender_id=? OR chat_key=? OR chat_key=?", [uid, "private:"+uid, "private:"+uid+":work"], [query])
    : matchingLogs(db, "1", [], [query]);
  const slots = db.prepare("SELECT rowid AS ref,* FROM chat_episodes WHERE ?='' OR speaker=?").all(uid,uid);
  const extraIds = new Set(slots.filter(r => matchesMemoryKeyword(r.value,query)
    || matchesMemoryKeyword(r.slot.replaceAll("/","")+r.value,query)).map(r=>r.log_id));
  const known = new Set(matches.map(r=>r.id));
  const lookup = db.prepare("SELECT * FROM chat_log WHERE id=? AND memory_visible!=0 AND (?='' OR sender_id=?)");
  for (const id of extraIds) {
    const row = lookup.get(id,uid,uid);
    if (row && !known.has(id)) matches.push(row);
  }
  for (const r of slots) if (extraIds.has(r.log_id)) {
    keys.add(r.chat_key);
    db.prepare("DELETE FROM chat_episodes WHERE rowid=?").run(r.ref);
  }
  const senders = new Set(matches.filter(r => !r.is_bot && r.sender_id !== r.bot_id).map(r => r.sender_id));
  let cards = forgetMimicEvidence(db,{userId:uid,query,logIds:matches.map(r=>r.id)});
  maskLogs(db, matches, keys);
  const users = uid ? [uid] : db.prepare("SELECT user_id FROM user_profiles").all().map(p => p.user_id);
  for (const id of users) {
    if (clearProfileEvidence(db, id, [query], senders.has(id), true)) {
      keys.add("private:" + id);
      keys.add("private:" + id + ":work");
      cards++;
    }
  }
  const relations = db.prepare(`SELECT * FROM memory_relations WHERE obsolete=0 AND
    (?='' OR subj_qq=? OR obj_qq=? OR speaker_qq=?)`).all(uid,uid,uid,uid);
  let count = 0;
  for (const r of relations) {
    const triple = [r.subj_name,r.pred,r.obj_name];
    // Chinese relation phrases often have no spaces. Never concatenate the
    // independent quote to the triple or reverse-match a short stored value.
    if (!matchesMemoryKeyword(triple.join(""),query)
        && !matchesMemoryKeyword(triple.join(" "),query)
        && !matchesMemoryKeyword(r.quote,query)) continue;
    count++;
    db.prepare("UPDATE memory_relations SET obsolete=1 WHERE id=?").run(r.id);
    keys.add(r.chat_key);
  }
  const rooms = new Set(uid ? db.prepare("SELECT DISTINCT chat_key FROM chat_log WHERE sender_id=?").all(uid).map(r=>r.chat_key) : []);
  const impressions = db.prepare("SELECT * FROM chat_impressions").all().filter(r=>
    !uid || scopePeer(r.chat_key)===uid || rooms.has(r.chat_key) || keys.has(r.chat_key));
  for (const r of impressions) {
    if (matchesMemoryKeyword([r.vibe,r.topics,r.impression,r.short_term,r.isolated_json].join(" "),query)) keys.add(r.chat_key);
  }

  clearReplyEvidence(db,keys,r=>(!uid || keys.has(r.chat_key)) && matchesMemoryKeyword(r.body,query));
  const recall = clearRecallEvidence(db,{ids,query,uid,related:keys});
  clearDerivedContext(db, keys);
  return { logs:matches.length, cards, relations:count, recall, affectedChats:keys.size };
}

export function archivePerson(db, uid, { keepIdentity = false } = {}) {
  const direct = "private:" + uid, work = direct + ":work";
  const keys = new Set([direct,work]);
  const names = personNames(db,uid);
  const rows = db.prepare(`SELECT * FROM chat_log WHERE memory_visible<>0 AND
    (sender_id=? OR chat_key IN (?,?))`).all(uid,direct,work);
  forgetMimicEvidence(db,{userId:uid,logIds:rows.map(r=>r.id)});
  maskLogs(db,rows,keys);
  const victims = db.prepare(`SELECT id,scope,about_qq FROM memories
    WHERE about_qq=? OR speaker_qq=? OR scope IN (?,?,?)`).all(uid,uid,"user:"+uid,direct,work);
  // Permanent opt-out / explicit person deletion also covers revisions on
  // already archived rows. Access-policy changes never enter this path.
  db.prepare(`UPDATE memories SET history_json='[]' WHERE history_json NOT IN ('','[]')
    AND (about_qq=? OR speaker_qq=? OR scope IN (?,?,?))`).run(uid,uid,"user:"+uid,direct,work);
  const archive = db.prepare("UPDATE memories SET obsolete=1,follow_up_done=1,embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=? AND obsolete=0");
  const removeEdge = db.prepare("DELETE FROM memory_assoc WHERE from_id=? OR to_id=?");
  let memoriesRemoved = 0;
  const ids = new Set(), otherSubjects = new Set();
  for (const row of victims) {
    memoriesRemoved += Number(archive.run(row.id).changes);
    removeEdge.run(row.id,row.id);
    ids.add(row.id);
    keys.add(row.scope);
    if (row.about_qq && row.about_qq !== uid) otherSubjects.add(row.about_qq);
  }
  for (const id of otherSubjects) {
    if (!clearProfileEvidence(db, id, [], true)) continue;
    keys.add("private:" + id);
    keys.add("private:" + id + ":work");
  }
  clearRecallEvidence(db,{ids,uid});
  const relations = db.prepare("SELECT * FROM memory_relations WHERE obsolete=0").all();
  const mark = db.prepare("UPDATE memory_relations SET obsolete=1 WHERE id=?");
  let relationsRemoved = 0;
  for (const r of relations) {
    if (![r.subj_qq,r.obj_qq,r.speaker_qq].includes(uid) && r.chat_key!==direct && r.chat_key!==work
        && (r.subj_qq || !names.has(r.subj_name)) && (r.obj_qq || !names.has(r.obj_name))) continue;
    relationsRemoved += mark.run(r.id).changes;
    keys.add(r.chat_key);
  }
  clearReplyEvidence(db,keys,r=>sourcesContain(r.provenance_json,uid) || String(r.body).match(/\d{5,15}/g)?.includes(uid)
    || (keys.has(r.chat_key) && [...names].some(name=>String(r.body).includes("@"+name))));
  db.prepare("DELETE FROM chat_episodes WHERE speaker=? OR chat_key IN (?,?)").run(uid,direct,work);
  const prior = keepIdentity && db.prepare("SELECT nickname FROM user_profiles WHERE user_id=?").get(uid);
  db.prepare("DELETE FROM user_profiles WHERE user_id=?").run(uid);
  if (prior) db.prepare("INSERT INTO user_profiles(user_id,nickname,updated_at) VALUES(?,?,?)").run(uid,prior.nickname,Date.now());
  clearDerivedContext(db, keys);
  const sessions = db.prepare("DELETE FROM chat_sessions WHERE chat_key IN (?,?)").run(direct,work);

  bumpMemoryVersion(db);
  return { memoriesRemoved, relationsRemoved, sessionReset:sessions.changes > 0 };
}

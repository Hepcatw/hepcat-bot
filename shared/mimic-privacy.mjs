// Only provenance and approval state live here. The forget hook runs inside
// memory's transaction, including during migration before getDb() is ready.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { getDataDir, loadConfig } from "./config.mjs";
import { memoryExcludedIds, memoryScopeAllowed, memoryUserAllowed } from "./memory-access.mjs";
import { matchesMemoryKeyword } from "./memory-v2-helpers.mjs";

export const fingerprint = text => createHash("sha256").update(text).digest("hex");

function asJson(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}

// Older approved notes have no source IDs. Limit the fallback to group rooms
// where this target actually spoke on this account. Never read the dialogue.
function legacyRooms(db, bot, uid, cfg) {
  const shared = Object.keys(cfg.accounts || {}).every(id => id === bot);
  return db.prepare(`SELECT DISTINCT chat_key FROM main.chat_log
    WHERE sender_id=? AND chat_key GLOB 'group:*' AND (bot_id=? OR (bot_id='' AND ?))`)
    .all(uid,bot,Number(shared)).map(r=>r.chat_key);
}

function participated(db, rooms, bot, users, cfg) {
  if (!rooms.length || !users.length) return false;
  const shared = Object.keys(cfg.accounts || {}).every(id => id === bot);
  return Boolean(db.prepare(`SELECT 1 FROM main.chat_log WHERE sender_id IN (SELECT value FROM json_each(?))
    AND chat_key IN (SELECT value FROM json_each(?)) AND (bot_id=? OR (bot_id='' AND ?)) LIMIT 1`)
    .get(JSON.stringify(users),JSON.stringify(rooms),bot,Number(shared)));
}

export function mimicSourcesAllowed(db, cfg, refs) {
  const uid = String(cfg.mimicUserQQ || ""), bot = String(cfg.botQQ || "");
  if (!uid || !memoryUserAllowed(uid)) return false;
  const allowed = key => typeof key === "string" && key.startsWith("group:") && memoryScopeAllowed(key)
    && !cfg.memoryLeftGroups?.map(String).includes(key.slice(6))
    && (cfg.allowAllGroups || !Array.isArray(cfg.allowedGroups) || cfg.allowedGroups.map(String).includes(key.slice(6)));
  if (refs != null) {
    if (!Array.isArray(refs.rooms) || !refs.rooms.every(allowed)
        || !Array.isArray(refs.users) || !refs.users.every(memoryUserAllowed)
        || !Array.isArray(refs.ids)) return false;
    if (!refs.legacy) return true;
  }
  const rooms = legacyRooms(db,bot,uid,cfg);
  return rooms.every(allowed) && !participated(db,rooms,bot,[...memoryExcludedIds()],cfg);
}

// Capture only the displayed sample and any actual preceding prompt, reply
// author or bot addressee. An approved summary is itself input to the next
// round, so its dependencies must survive rephrasing and log retention.
export function collectMimicSources(db, ids, prior = undefined) {
  const requested = [...new Set(ids.filter(Boolean))];
  const rows = db.prepare(`SELECT l.id,l.chat_key,l.sender_id,l.bot_reply_to,
      q.id AS quoted_id,q.sender_id AS author,q.bot_reply_to AS recipient,
      p.id AS preceding_id,p.sender_id AS preceding_user
    FROM memory_chat_log l
    LEFT JOIN main.chat_log q ON q.id=CASE WHEN l.reply_to_id<>'' THEN
      (SELECT id FROM main.chat_log WHERE chat_key=l.chat_key AND bot_id=l.bot_id
        AND message_id=l.reply_to_id AND id<l.id ORDER BY id DESC LIMIT 1) END
    LEFT JOIN main.chat_log p ON p.id=CASE WHEN l.is_bot=1 AND l.bot_reply_to='' THEN
      (SELECT id FROM main.chat_log WHERE chat_key=l.chat_key AND bot_id=l.bot_id
        AND id<l.id AND is_bot=0 ORDER BY id DESC LIMIT 1) END
    WHERE l.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(requested));
  if (!rows.length || rows.length!==requested.length) return false;
  // Group and sender restrictions outlive chat retention. IDs are useful
  // only for erasing specific utterances that still exist in the ledger.
  const rooms = new Set(prior?.rooms), users = new Set(prior?.users), logs = new Set();
  if (prior?.ids?.length) {
    for (const r of db.prepare("SELECT id FROM main.chat_log WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(prior.ids))) logs.add(r.id);
  }
  for (const r of rows) {
    rooms.add(r.chat_key);
    for (const id of [r.sender_id,r.bot_reply_to,r.author,r.recipient,r.preceding_user]) if (id) users.add(id);
    for (const id of [r.id,r.quoted_id,r.preceding_id]) if (id) logs.add(id);
  }
  return {rooms:[...rooms],users:[...users],ids:[...logs],legacy:prior===null || !!prior?.legacy};
}

// Keep the old approved text key intact. Bind its sources to the reviewed
// bytes, preventing a mismatched or damaged record from becoming unscoped.
export function readMimicSources(db, owner, text) {
  const row = db.prepare("SELECT value FROM app_meta WHERE key=?").get("mimic_sources:"+owner);
  if (!row) return null;
  const record = asJson(row.value);
  return record?.digest===fingerprint(text) && record.refs ? record.refs : false;
}

export function saveMimicSources(db, owner, text, refs) {
  const key = "mimic_sources:"+owner;
  if (text && refs) {
    db.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)")
      .run(key,JSON.stringify({digest:fingerprint(text),refs}));
  } else db.prepare("DELETE FROM app_meta WHERE key=?").run(key);
}

// No persona files or backups are eligible. Only remove an ordinary managed
// note whose contents still match the approval. A manual edit stays on disk
// but cannot be loaded after its database approval was revoked.
function removeManagedNote(owner, text) {
  if (!text || !/^(?:local|\d+):[a-z0-9_-]+:(?:none|\d+)$/.test(owner)) return;
  let dir = getDataDir();
  for (const part of ["mimic",...owner.split(":")]) {
    dir = path.join(dir,part);
    if (!fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return;
  }
  const file = path.join(dir,"approved.md");
  const stat = fs.lstatSync(file,{throwIfNoEntry:false});
  if (stat?.isFile() && stat.nlink===1 && fs.readFileSync(file,"utf8").trim()===text) fs.unlinkSync(file);
}

// This hook is exclusively for explicit erasure. Blocking and allow-list
// changes use mimicSourcesAllowed and never call it.
export function forgetMimicEvidence(db, {userId="", query="", logIds=[]} = {}) {
  const uid = String(userId || "").trim(), phrase = String(query || "").trim();
  const logs = new Set(logIds.map(Number).filter(id=>Number.isSafeInteger(id) && id>0));
  if (!uid && !phrase && !logs.size) return 0;
  const cfg = loadConfig();
  const rows = db.prepare(`SELECT key,value FROM app_meta WHERE key GLOB 'mimic_approved:*'
    OR key GLOB 'mimic_pending:*' OR key GLOB 'mimic_versions:*'`).all();
  // Resolve matching source hashes before editing any of the versions.
  // A manually reviewed note can be the only remaining source of a rephrase.
  const matched = new Map();
  if (phrase) for (const {key,value} of rows) {
    const m = /^mimic_(approved|versions):(.+)$/.exec(key);
    if (!m) continue;
    const notes = m[1]==="approved" ? [value] : asJson(value);
    if (!Array.isArray(notes)) continue;
    for (const item of notes) {
      const text = typeof item==="string" ? item : item?.text;
      if (typeof text!=="string" || !matchesMemoryKeyword(text,phrase)) continue;
      if (!matched.has(m[2])) matched.set(m[2],new Set());
      matched.get(m[2]).add(fingerprint(text));
    }
  }
  const drop = db.prepare("DELETE FROM app_meta WHERE key=?");
  let removed = 0;
  for (const {key,value} of rows) {
    const match = /^mimic_(approved|pending:(?:card|delta)|versions):((local|\d+):[a-z0-9_-]+:(none|\d+))$/.exec(key);
    if (!match) continue;
    const [,kind,owner,account,target] = match;
    const bot = account==="local" ? "" : account;
    // Shared membership alone is a reason to pause a legacy note, never
    // proof that this person contributed to it for destructive erasure.
    const related = (fields,refs) => uid===target || refs?.users?.includes(uid)
      || ((!refs || refs.legacy) && fields.some(field=>String(field || "").match(/\d+/g)?.includes(uid))
          && participated(db,legacyRooms(db,bot,target,cfg),bot,[uid],cfg));
    const affected = (fields,refs,base) => {
      if (logs.size && refs?.ids?.some(id=>logs.has(id))) return true;
      if (!phrase) return Boolean(uid && related(fields,refs));
      if (uid && !related(fields,refs)) return false;
      const hashes = matched.get(owner);
      return fields.some(field=>matchesMemoryKeyword(field,phrase)) || hashes?.has(base)
        || (hashes && Array.isArray(refs?.parents) && refs.parents.some(digest=>hashes.has(digest)));
    };
    if (kind==="versions") {
      const versions = asJson(value);
      if (!Array.isArray(versions)) {
        if (uid===target && !phrase) { drop.run(key); removed++; }
        continue;
      }
      const kept = versions.filter(v=>!affected([typeof v==="string" ? v : v?.text],v?.refs));
      if (kept.length===versions.length) continue;
      if (kept.length) db.prepare("UPDATE app_meta SET value=? WHERE key=?").run(JSON.stringify(kept),key);
      else drop.run(key);
      removed+=versions.length-kept.length;
      continue;
    }
    if (kind==="approved") {
      if (!affected([value],readMimicSources(db,owner,value))) continue;
      drop.run("mimic_sources:"+owner);
      removeManagedNote(owner,value);
    } else {
      const draft = asJson(value);
      if (!affected([draft?.text,draft?.focus,draft?.fewShots],draft?.refs,draft?.base)) continue;
    }
    drop.run(key);
    removed++;
  }
  if (uid && !phrase) {
    db.prepare(`DELETE FROM app_meta WHERE (key GLOB 'mimic_sources:*' OR key GLOB 'mimic_last_log_id_*'
      OR key GLOB 'mimic_card_last_log_id_*' OR key GLOB 'mimic_last_evolve_at:*'
      OR key GLOB 'mimic_card_last_evolve_at:*') AND substr(key,-length(?))=?`).run(":"+uid,":"+uid);
  }
  // A pre-migration file has no trusted owner. Never remove that file, but
  // don't let an unhandled copy revive a forgotten target on the next boot.
  if ((!uid || uid===String(cfg.mimicUserQQ || "")) && (uid || phrase)
      && !db.prepare("SELECT 1 FROM app_meta WHERE key='phone_legacy_mimic_v1'").get()) {
    const old = path.join(getDataDir(),"mimic-style-delta.md");
    if (fs.lstatSync(old,{throwIfNoEntry:false})?.isFile()
        && (!phrase || matchesMemoryKeyword(fs.readFileSync(old,"utf8"),phrase))) {
      db.prepare("INSERT OR IGNORE INTO app_meta(key,value) VALUES ('phone_legacy_mimic_v1','1')").run();
      removed++;
    }
  }
  return removed;
}

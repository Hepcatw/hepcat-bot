// Reversible restrictions. Authoritative rows remain in main.* for the
// operator, explicit deletion and restoration. Conversational reads use views
// local to this connection, so they cannot alter the archive on a policy change.
import { loadConfig } from "./config.mjs";
import { listBlockedUsers } from "./safety-guard.mjs";
import { hasSensitiveSecret } from "./memory-v2-helpers.mjs";

let policy = null;
let epoch = 0;

export function refreshMemoryAccess(db) {
  const cfg = loadConfig();
  let unavailable = false, ids;
  try { ids = listBlockedUsers().map(r=>String(r.userId)); }
  catch { unavailable = true; ids = []; }
  const opted = db.prepare("SELECT user_id FROM no_memory_users").all().map(r=>r.user_id);
  const groups = new Set((cfg.allowedGroups || []).map(String));
  const left = new Set((Array.isArray(cfg.memoryLeftGroups) ? cfg.memoryLeftGroups : []).map(String));
  const denied = new Set([...ids, ...opted]);
  const fingerprint = JSON.stringify([cfg.botQQ, !!cfg.allowAllGroups, [...groups].sort(),
    [...left].sort(), ids.sort(), opted.sort(), unavailable]);
  if (policy?.fingerprint === fingerprint) return policy;
  if (policy) epoch++;
  policy = {unavailable, fingerprint, denied, groups, left, all:!!cfg.allowAllGroups, bot:String(cfg.botQQ || "")};
  // Bind policy data as values. Never interpolate identifiers supplied by a group.
  policy.deniedJson = JSON.stringify([...denied].map(String));
  policy.roomsJson = JSON.stringify([...(policy.all ? left : groups)].filter(g=>policy.all || !left.has(g)).map(g=>"group:"+g));
  return policy;
}

export function accessEpoch() { return epoch; }
export function memoryUserAllowed(uid) {
  if (!policy) return true;
  return !policy.unavailable && (!uid || !policy.denied.has(String(uid)));
}
export function memoryScopeAllowed(scope) {
  if (!policy) return true;
  if (policy.unavailable) return false;
  const key = String(scope || "");
  if (key.startsWith("group:")) {
    const gid = key.slice(6);
    return !policy.left.has(gid) && (policy.all || policy.groups.has(gid));
  }
  const peer = /^(?:private|user):([^:]+)/.exec(key)?.[1];
  return memoryUserAllowed(peer);
}
export function memoryExcludedIds() { return new Set(policy?.denied || []); }

// Uncorrelated subqueries read a fresh list once per statement, including
// statements prepared before a block or unblock. Avoid crossing into JS per
// message during a long scan. Private sub-sessions share their peer's policy.
const DENIED = "(SELECT value FROM json_each(memory_denied_list()))";
const ROOMS = "(SELECT value FROM json_each(memory_room_list()))";
const VISIBLE_CHAT = `(SELECT memory_policy_ready()) AND
  CASE WHEN substr(l.chat_key,1,6)='group:' THEN
    CASE WHEN (SELECT memory_all_rooms()) THEN l.chat_key NOT IN ${ROOMS}
         ELSE l.chat_key IN ${ROOMS} END
  WHEN (SELECT memory_denied_any()) AND (substr(l.chat_key,1,8)='private:' OR substr(l.chat_key,1,5)='user:')
    THEN memory_allowed(l.chat_key,'','')
  ELSE 1 END`;
const EXCLUDED_PARTY = `(l.sender_id IN ${DENIED} OR l.bot_reply_to IN ${DENIED})`;

export function installMemoryAccess(db) {
  refreshMemoryAccess(db);
  db.function("memory_allowed", (scope, user, speaker) =>
    Number(memoryScopeAllowed(scope) && memoryUserAllowed(user) && memoryUserAllowed(speaker)));
  db.function("memory_denied_any", () => Number(policy.unavailable || policy.denied.size > 0));
  db.function("memory_denied_list", () => policy.deniedJson);
  db.function("memory_room_list", () => policy.roomsJson);
  db.function("memory_policy_ready", () => Number(!policy.unavailable));
  db.function("memory_all_rooms", () => Number(policy.all));
  // Older databases may predate filtering on ingestion, including the
  // subject or supporting quote. Keep those originals available to the panel.
  db.function("memory_safe", (subject, content, quote, name) => Number(
    !hasSensitiveSecret([subject,content].filter(Boolean).join(" ")) &&
    !hasSensitiveSecret(quote) && !hasSensitiveSecret(name)));
  db.exec(`
    CREATE TEMP VIEW memory_chat_log AS
      SELECT l.* FROM main.memory_chat_log l WHERE ${VISIBLE_CHAT}
        AND CASE WHEN (SELECT memory_denied_any())=0 THEN 1 ELSE
          NOT ${EXCLUDED_PARTY} AND
          (l.reply_to_id='' OR NOT EXISTS (
            SELECT 1 FROM main.chat_log q WHERE q.chat_key=l.chat_key AND q.bot_id=l.bot_id
              AND q.message_id=l.reply_to_id AND q.id<l.id AND (q.sender_id IN ${DENIED} OR q.bot_reply_to IN ${DENIED})))
          AND (l.is_bot=0 OR l.bot_reply_to<>'' OR COALESCE((
            SELECT p.sender_id NOT IN ${DENIED} FROM main.chat_log p
            WHERE p.chat_key=l.chat_key AND p.bot_id=l.bot_id AND p.id<l.id AND p.is_bot=0
            ORDER BY p.id DESC LIMIT 1),1)) END;
    CREATE TEMP VIEW accessible_facts AS
      SELECT * FROM main.memories WHERE memory_allowed(scope,about_qq,speaker_qq)
        AND memory_safe(subject,content,quote,about_name);
    CREATE TEMP VIEW accessible_relations AS
      SELECT * FROM main.memory_relations r WHERE memory_allowed(chat_key,subj_qq,obj_qq)
        AND memory_allowed('',speaker_qq,'')
        AND (NOT memory_denied_any() OR NOT EXISTS (
          SELECT 1 FROM main.user_profiles u WHERE NOT memory_allowed('',u.user_id,'')
            AND ((r.subj_qq='' AND r.subj_name<>'' AND r.subj_name IN (u.nickname,u.alias,u.handle))
              OR (r.obj_qq='' AND r.obj_name<>'' AND r.obj_name IN (u.nickname,u.alias,u.handle)))));
  `);
}

// A free-form summary cannot be separated into sentences by source reliably.
// Suppress it in place while excluded contributors can still be represented.
export function mixedRoomEvidence(db, key, before = Number.MAX_SAFE_INTEGER) {
  return !memoryScopeAllowed(key) || Boolean(policy.denied.size && db.prepare(`SELECT 1 FROM main.chat_log l
    WHERE l.chat_key=? AND l.created_at<=? AND l.memory_visible!=0
      AND ${EXCLUDED_PARTY} LIMIT 1`).get(key,before));
}
export function roomRestrictionSince(db, key) {
  if (!memoryScopeAllowed(key)) return 0;
  if (!policy.denied.size) return Infinity;
  return db.prepare(`SELECT MIN(l.created_at) AS first FROM main.chat_log l
    WHERE l.chat_key=? AND l.memory_visible!=0 AND ${EXCLUDED_PARTY}`).get(key)?.first ?? Infinity;
}
export function mixedProfileEvidence(db, uid) {
  return !memoryUserAllowed(uid) || Boolean(db.prepare(`SELECT 1 FROM main.memories
    WHERE about_qq=? AND obsolete=0 AND NOT memory_allowed(scope,about_qq,speaker_qq) LIMIT 1`).get(uid)
    || db.prepare(`SELECT 1 FROM main.chat_log l WHERE l.sender_id=? AND l.memory_visible!=0
      AND l.is_bot=0 AND (NOT (${VISIBLE_CHAT}) OR (l.reply_to_id<>'' AND EXISTS (
        SELECT 1 FROM main.chat_log q WHERE q.chat_key=l.chat_key AND q.bot_id=l.bot_id
          AND q.id<l.id AND q.message_id=l.reply_to_id
          AND (q.sender_id IN ${DENIED} OR q.bot_reply_to IN ${DENIED})))) LIMIT 1`).get(uid));
}

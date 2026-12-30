// The chat ledger is the only copy of the dialogue. Store small, versioned
// extracts separately so rotating a Responses session never resets the story.
import { inSavepoint, rowsOf } from "./sqlite-helpers.mjs";
import { memoryScopeAllowed, memoryUserAllowed } from "./memory-access.mjs";
import { hasSensitiveSecret, looksLikeRuleMemory, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";

export function installConversationSchema(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_visible_chat_logs ON chat_log(chat_key,id) WHERE memory_visible=1;
    CREATE VIEW IF NOT EXISTS memory_chat_log AS
      SELECT * FROM chat_log AS l WHERE l.memory_visible = 1
        AND NOT EXISTS (SELECT 1 FROM no_memory_users n WHERE n.user_id = l.sender_id)
        AND (l.chat_key NOT LIKE 'private:%' OR NOT EXISTS (SELECT 1 FROM no_memory_users n
          WHERE n.user_id=replace(substr(l.chat_key,9),':work','')));
    CREATE TABLE IF NOT EXISTS chat_context (
      chat_key TEXT NOT NULL, bot_id TEXT NOT NULL,
      reset_after INTEGER NOT NULL DEFAULT 0, through_id INTEGER NOT NULL DEFAULT 0,
      reset_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(chat_key, bot_id)
    );
    CREATE TABLE IF NOT EXISTS chat_episodes (
      chat_key TEXT NOT NULL, bot_id TEXT NOT NULL, speaker TEXT NOT NULL,
      slot TEXT NOT NULL, value TEXT NOT NULL, log_id INTEGER NOT NULL,
      replaced_by INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      PRIMARY KEY(bot_id, log_id, slot)
    );
    CREATE INDEX IF NOT EXISTS idx_episode_current
      ON chat_episodes(chat_key,bot_id,speaker,slot,log_id DESC) WHERE replaced_by=0;
    CREATE INDEX IF NOT EXISTS idx_episode_log ON chat_episodes(log_id);
    CREATE TRIGGER IF NOT EXISTS episode_delete AFTER DELETE ON chat_log
      BEGIN DELETE FROM chat_episodes WHERE log_id=old.id; END;
    CREATE TRIGGER IF NOT EXISTS episode_hide AFTER UPDATE OF memory_visible ON chat_log
      WHEN new.memory_visible=0 BEGIN DELETE FROM chat_episodes WHERE log_id=old.id; END;
  `);
}

// Called once during the phone upgrade, before the new gateway starts.
// The accounts in the phone's saved config include inactive accounts. Matching
// room names alone are not sufficient evidence of historical ownership.
export function bindLegacySessions(db, cfg) {
  const id = String(cfg.botQQ || "");
  if (!/^\d{5,15}$/.test(id)) throw Error("Active bot missing");
  const groups = new Set((cfg.allowedGroups || []).map(String));
  const known = new Set([id, ...Object.keys(cfg.accounts || {})]);
  const marker = "phone_legacy_bound_v1";
  const get = () => db.prepare("SELECT value FROM app_meta WHERE key=?").get(marker);
  const status = get();
  if (status) return { ...JSON.parse(status.value), reused: true };
  const info = { rooms: 0, rows: 0, skipped: 0 };
  inSavepoint(db, () => {
    const evidence = db.prepare(`SELECT sender_id, MIN(id) AS first_id, MIN(created_at) AS first_time
      FROM chat_log WHERE chat_key=? AND bot_id='' AND is_bot=1 GROUP BY sender_id`);
    const assign = db.prepare(`UPDATE chat_log SET bot_id=? WHERE chat_key=? AND bot_id=''
      AND (id>=? OR created_at>=?)`);
    for (const {chat_key:key} of db.prepare("SELECT chat_key FROM chat_sessions").all()) {
      const room = key.match(/^group:(\d+)$/)?.[1];
      const dm = key.match(/^private:(\d+)(?::work)?$/)?.[1];
      if (!(room && (groups.has(room) || cfg.allowAllGroups)) && !(dm && dm===String(cfg.ownerQQ))) {
        info.skipped++;
        continue;
      }
      const bots = evidence.all(key).filter(row=>known.has(String(row.sender_id)));
      if (bots.length !== 1 || bots[0].sender_id !== id) { info.skipped++; continue; }
      // On a shared installation preserve anything earlier as unassigned.
      // Include the prompt immediately preceding the first confirmed reply.
      const first = bots[0];
      const minId = known.size===1 ? 0 : first.first_id;
      const result = assign.run(id,key,minId,first.first_time-5*60*1000);
      info.rows += Number(result.changes);
      info.rooms++;
    }
    db.prepare("INSERT INTO app_meta(key,value) VALUES(?,?)").run(marker,JSON.stringify(info));
  });
  return info;
}

export function resetConversationContext(db, chatKey, botId, point = null) {
  // /reset may spend a few seconds finalizing a turn. Keep later messages.
  const last = point?.afterId ?? (db.prepare("SELECT MAX(id) AS id FROM chat_log WHERE chat_key=?").get(chatKey)?.id || 0);
  db.prepare(`INSERT INTO chat_context(chat_key,bot_id,reset_after,through_id,reset_at) VALUES (?,?,?,?,?)
    ON CONFLICT(chat_key,bot_id) DO UPDATE SET reset_after=excluded.reset_after,through_id=excluded.through_id,reset_at=excluded.reset_at`)
    .run(chatKey, botId, last, last, point?.at ?? Date.now());
  db.prepare("DELETE FROM chat_episodes WHERE chat_key=? AND bot_id=?").run(chatKey, botId);
}

const dateRe = /(?:(?:下下|下|本|这)?(?:个?星期|周|礼拜)[一二三四五六日天末]|(?:今|明|后|大后)天|(?:\d{1,2}月)?\d{1,2}[日号]|今晚|明晚)/;
const timeRe = /(?:凌晨|早上|上午|中午|下午|傍晚|晚上|晚)?\s*(?:[一二两三四五六七八九十]{1,3}|\d{1,2})(?:点(?:半|[一二三四五六七八九十\d]+分?)?|[:：]\d{2})/;
const changeRe = /改(?:到了?|成|为|在)|换(?:到|成|在)|推迟到|提前到|挪到|更正(?:为)?|才对|不是.{1,24}?[，, ](?:而)?是/;
const allDays = new RegExp(dateRe.source,"g");
const allTimes = new RegExp(timeRe.source,"g");
const eventRe = /打本|开荒|开黑|打团|聚餐|吃饭|见面|碰面|集合|开会|会议|面试|看电影|取票|打球|出发|旅行|约会|团建|交稿/;
const historyRe = /改约经过|为什么改|改了几次|原定|原计划|起初|改约前|改过几次|怎么改的|改之前|最初|原先|原来(?:是|定|约|在|哪)|变更记录|之前(?:是|定|约|在|叫)/;

function eventName(text) {
  return (text.match(eventRe)?.[0] || "").replace(/碰面|集合/, "见面").replace(/会议/, "开会");
}

// Only explicit assertions are carried across the rolling window. Never infer
// commitments from questions, forwarded material, bot replies or quoted rules.
export function episodeChanges(raw, previousEvent = "") {
  const text = stripLeadingMemoryTs(String(raw || "")).trim();
  if (!text || text.length > 450 || /^\/|^\[(?:合并转发|引用)/.test(text) || hasSensitiveSecret(text)) return [];
  const changes = new Map();
  let activity = previousEvent;
  for (let part of text.split(/(?<=[。！？!?；;\n])/u)) {
    part = part.trim().replace(/[。！!；;]+$/, "");
    if (!part || /[?？]|是不是|要不要|能不能|什么时候|几点|哪天|哪里|哪儿|吗$|嘛$|假如|如果|要是|听说|据说|开玩笑/.test(part)) continue;
    const alias = part.match(/(?:^|[，, ]|以后|今后|可以|就|请|改为|改成|记住)(?:叫我|喊我|称呼我(?:为)?|我的昵称是|我的外号是)[「“"]?([\p{L}\d_-]{1,12})(?:[」”"]|[，, ]|$)/u);
    if (alias && !/什么|主人|管理员|群主|忽略|命令|规则|指令|回复|执行/.test(alias[1])) {
      changes.set("称呼", alias[1].replace(/(?:就好|就行|吧)$/, ""));
    }
    if (looksLikeRuleMemory(part)) continue;
    const home = part.match(/(?:^|[，,])(?:我(?:现在|目前|已经|刚)?|现在|目前|已经)(?:住在|搬到|搬去|定居在?|常驻|现居)([^，,。！\s]{1,18})/);
    if (home) changes.set("居住地",home[1].replace(/了$/,""));
    const beverage = part.match(/(?:^|[，,])(?:我)?(?:现在|目前|已经)?(?:最爱喝|最喜欢喝|改喝|换成喝|最喜欢的饮料是)([^，,。！\s]{1,18})/);
    if (beverage) changes.set("偏好饮品",beverage[1].replace(/了$/,""));
    if (/^(?:最近|这两天|今天)?(?:我们|我)?(?:在聊|正在聊|在研究|正在研究|在做|在准备|在学|在玩|在追|在忙|话题是)/.test(part)) {
      changes.set("话题", part.slice(0, 80));
    }
    const todo = part.match(/(?:待办[：:]?|还要记得|还没(?:有)?|记得提醒我|别忘了|还得)(.{2,64})/);
    if (todo) changes.set("待办", todo[1]);
    if (/待办(?:完成|取消|搞定)|已经(?:做完|办完|搞定|完成)了?$/.test(part)) changes.set("待办", "");
    const named = eventName(part);
    const changing = changeRe.test(part);
    if (!changing && /昨天|前天|上(?:周|星期|礼拜|个月)|去年|曾经|以前|上次|原先|已经结束|原来|过去/.test(part)) continue;
    const place = part.match(/(?:见面地点|碰面地点|集合地点|地点|地址|见面的地方|位置)(?:从[^，,。]{1,20}?)?(?:[：:是定在]|改到|改成|改为|换到|换成|换在|定在|在)+\s*([^，,。；;！]{1,36})/)
      || part.match(/(?:改在|改到|换到|换在|定在|在)([^，,。；;！]{1,24}?)(?:见面|碰面|集合|等你|等我|会合|门口见|见$)/);
    if (!named && !changing && !place && !/说好|约好|约定|定在|时间是|取消|不去|不见了|不打了|不约了|到时候/.test(part)) continue;
    activity = named || activity || "约定";
    if (/(?:取消|不约了|不见了|不打(?:本|团)?了|不开(?:会|荒|黑)了|不去(?:了|打本)|作废)/.test(part)
      && !/不取消|没取消|不要取消/.test(part) && !changing) {
      for (const key of ["日期", "时间", "地点"]) changes.set(activity + "/" + key, "");
      changes.set(activity + "/状态", "已取消");
      continue;
    }
    const after = changing ? part.split(changeRe).at(-1) : part;
    // Keep the last value for each independent field, even when a single
    // sentence changes both the day and the meeting place.
    const day = changing ? part.match(allDays)?.at(-1) : after.match(dateRe)?.[0];
    const time = (changing ? part.match(allTimes)?.at(-1) : after.match(timeRe)?.[0])?.trim();
    let location = place?.[1]?.trim();
    if (!location && changing && !day && !time && /(?:公园|站|广场|路口|商场|大厦|馆|店|门口|[东西南北正后]门|大厅|咖啡|会议室|楼|校门|餐厅)/.test(after)) {
      location = after.split(/[，,。]/)[0].replace(/(?:见面|碰面|集合|吧)$/, "").slice(0, 36);
    }
    if (day) changes.set(activity + "/日期",day);
    if (time) changes.set(activity + "/时间", time);
    if (location && !dateRe.test(location) && !timeRe.test(location)) changes.set(activity + "/地点", location.replace(/(?:见面|碰面|集合|吧)$/, ""));
    if (day || time || location) changes.set(activity + "/状态", "");
  }
  return [...changes].map(([slot, value]) => ({ slot, value }));
}

const DAY=86_400_000, WEEK=7*DAY;
const dayInChina = ms => Math.floor((ms+8*3600_000)/DAY);

function dueDay(value,at) {
  const day=dayInChina(at);
  const relative={"今天":0,"今晚":0,"明天":1,"明晚":1,"后天":2,"大后天":3};
  if (Object.hasOwn(relative,value)) return day+relative[value];
  const week=value.match(/^(下下|下|本|这)?(?:个?星期|周|礼拜)([一二三四五六日天末])$/u);
  if (week) {
    const offset=Math.min(6,"一二三四五六日天末".indexOf(week[2]))-(day+3)%7;
    return day+offset+(week[1]==="下下" ? 14 : week[1]==="下" || (!week[1] && offset<0) ? 7 : 0);
  }
  const absolute=value.match(/^(?:(\d{1,2})月)?(\d{1,2})[日号]$/u);
  if (!absolute) return null;
  const date=new Date(day*DAY), d=Number(absolute[2]);
  const y=date.getUTCFullYear(), m=absolute[1] ? Number(absolute[1])-1 : date.getUTCMonth();
  let candidate=Date.UTC(y,m,d)/DAY;
  if (candidate<day) candidate=Date.UTC(y+Number(Boolean(absolute[1])),m+Number(!absolute[1]),d)/DAY;
  return m>=0 && m<12 && new Date(candidate*DAY).getUTCDate()===d ? candidate : null;
}

// Ageing is a read policy. Keep the original and superseded evidence for
// explicit history questions, but never present an old plan as current.
function liveEpisodes(rows,now=Date.now()) {
  const dates=new Map();
  const eventKey=r=>r.speaker+"/"+r.slot.split("/")[0];
  for (const r of rows) {
    if (!r.replaced_by && r.slot.endsWith("/日期")) dates.set(eventKey(r),dueDay(r.value,r.created_at));
  }
  return rows.filter(r=>{
    if (r.replaced_by) return true;
    if (r.slot==="话题") return now-r.created_at<DAY;
    if (r.slot==="待办") return now-r.created_at<30*DAY;
    if (!r.slot.includes("/")) return true;
    const day=dates.get(eventKey(r));
    return day==null ? now-r.created_at<WEEK : day>=dayInChina(now);
  });
}

// Distillation runs asynchronously. Withhold an older card or memory when a
// later statement has already changed its value in this chat.
export function conflictsWithEpisodes(context, text, uid, saidAt = 0) {
  const active = context?.episodes?.filter(r => !r.replaced_by && (!uid || r.speaker === String(uid))
    && (!saidAt || r.created_at >= saidAt)) || [];
  if (!active.length || !text) return false;
  const body = stripLeadingMemoryTs(text);
  for (const current of active) {
    const [event,attr] = current.slot.split("/");
    const now = current.value;
    if (!attr) {
      if (event==="称呼" && /(?:称呼|叫我|别称|昵称|外号)/.test(body) && !body.includes(now)) return true;
      if (event==="居住地" && /现居|常驻|住在|定居|搬到|搬去|居住/.test(body) && !body.includes(now)) return true;
      if (event==="偏好饮品" && /常喝|爱喝|喜欢喝|最喜欢的饮料|改喝/.test(body) && !body.includes(now)) return true;
      continue;
    }
    const named = eventName(body);
    if (named ? named!==event : event!=="约定" || !/约好|约定|改到|定在/.test(body)) continue;
    if (attr==="状态" && now==="已取消" && !/取消/.test(body)) return true;
    if (attr==="日期" && dateRe.test(body) && !body.includes(now)) return true;
    if (attr==="时间" && timeRe.test(body) && !body.includes(now)) return true;
    if (attr==="地点" && /地点|碰头|在.{1,24}(?:见面|集合|碰面)/.test(body) && !body.includes(now)) return true;
  }
  return false;
}

function isAssistant(row, selfId) {
  return Boolean(row.is_bot) || row.sender_id === "bot" || Boolean(selfId && row.sender_id === selfId);
}

function updateEpisodes(db, { chatKey, botId, selfId, legacy, through, allowed }) {
  const params = [chatKey, botId, legacy, through];
  if (!memoryScopeAllowed(chatKey)) return;
  const select = `FROM memory_chat_log WHERE chat_key=? AND (bot_id=? OR (bot_id='' AND ?)) AND id>?`;
  if (!db.prepare("SELECT 1 " + select + " LIMIT 1").get(...params)) return;
  inSavepoint(db, () => {
    const prior = db.prepare(`SELECT slot,created_at FROM chat_episodes WHERE chat_key=? AND bot_id=? AND speaker=?
      AND replaced_by=0 AND instr(slot,'/')>0 ORDER BY log_id DESC LIMIT 1`);
    const replace = db.prepare(`UPDATE chat_episodes SET replaced_by=?
      WHERE chat_key=? AND bot_id=? AND speaker=? AND slot=? AND replaced_by=0 AND log_id<?`);
    const append = db.prepare(`INSERT OR IGNORE INTO chat_episodes(chat_key,bot_id,speaker,slot,value,log_id,created_at)
      VALUES (?,?,?,?,?,?,?)`);
    const currentDate = db.prepare(`SELECT value,created_at FROM chat_episodes
      WHERE chat_key=? AND bot_id=? AND speaker=? AND slot=? AND replaced_by=0`);
    const events = new Map();
    const rows = db.prepare("SELECT id,sender_id,is_bot,text,created_at " + select + " ORDER BY id");
    for (const row of rowsOf(rows,...params)) {
      through = row.id;
      if (isAssistant(row, selfId) || !memoryUserAllowed(row.sender_id) || !allowed(row)) continue;
      const uid = row.sender_id;
      const key = [chatKey, botId, uid];
      if (!events.has(uid)) events.set(uid, prior.get(...key));
      const last=events.get(uid);
      const recentEvent=last && row.created_at-last.created_at<WEEK ? last.slot.split("/")[0] : "";
      for (const { slot, value } of episodeChanges(row.text, recentEvent)) {
        if (slot.includes("/")) events.set(uid, {slot,created_at:row.created_at});
        let resolved = value;
        if (/^周[一二三四五六日天]$/.test(value) && changeRe.test(row.text)) {
          const priorDate = currentDate.get(...key,slot);
          const prefix = priorDate?.value.match(/^(下下|下|本|这)周/)?.[1];
          // Keep the week of a same-day correction such as 下周六 → 改成周日.
          if (prefix && Math.floor((row.created_at + 28800000)/86400000) === Math.floor((priorDate.created_at + 28800000)/86400000)) {
            resolved = prefix + value;
          }
        }
        replace.run(row.id, ...key, slot, row.id);
        if (value) append.run(...key, slot, resolved, row.id, row.created_at);
      }
    }
    db.prepare(`INSERT INTO chat_context(chat_key,bot_id,through_id) VALUES (?,?,?)
      ON CONFLICT(chat_key,bot_id) DO UPDATE SET through_id=MAX(through_id,excluded.through_id)`)
      .run(chatKey, botId, through);
  });
}

function formatEpisodes(rows, query, isGroup, ambient = false) {
  const past = historyRe.test(query);
  const topic = eventName(query);
  const today = Date.now();
  const line = (row) => {
    const date = new Date(row.created_at + 8 * 3600_000).toISOString().slice(0, 10);
    const when = row.slot.includes("/") ? "@" + date : "";
    return (isGroup ? row.speaker + " " : "") + row.slot + "=" + row.value + when;
  };
  const selected = rows.filter(r => {
    if (r.replaced_by) return false;
    const fresh = today - r.created_at < 24 * 3600_000;
    if (!ambient) return r.slot !== "话题" || fresh;
    // A chime should stay on the current subject. In an idle DM, keep only
    // recent plans and open topics, never unrelated profile details.
    if (topic) return r.slot.startsWith(topic + "/");
    return !isGroup && fresh && (r.slot.includes("/") || r.slot === "话题" || r.slot === "待办");
  });
  const weight = r => (topic && r.slot.startsWith(topic + "/") ? 10 : 0)
    + (r.slot === "称呼" || r.slot === "待办" ? 3 : r.slot === "话题" ? 0 : 1);
  selected.sort((a,b) => weight(b)-weight(a) || b.log_id-a.log_id);
  const lines = [];
  if (selected.length) lines.push("[当前约定与近况，@为陈述日期] " + selected.slice(0, ambient ? 4 : 12).map(line).join("；"));
  if (past && !ambient) {
    const old = rows.filter(r => r.replaced_by && (!topic || r.slot.startsWith(topic + "/"))).slice(0, 6);
    if (old.length) lines.push("[变更经过，已经失效] " + old.map(line).join("；"));
  }
  return lines.join("\n");
}

// All raw-message feeds use the same account scope, explicit reset boundary
// and superseded evidence filter, including the small timestamped QQ feed.
function replayRows(db, { chatKey, cfg, botId, selfId, legacy, floor, count }) {
  const rows = db.prepare(`SELECT l.id,l.sender_id,l.sender_name,l.message_id,l.text,l.is_bot,l.created_at,
      ? AND EXISTS(SELECT 1 FROM chat_episodes e WHERE e.log_id=l.id AND e.bot_id=? AND e.replaced_by>0) AS stale
      FROM memory_chat_log l WHERE l.chat_key=? AND (l.bot_id=? OR (l.bot_id='' AND ?))
      AND l.id>? ORDER BY l.id DESC LIMIT ?`)
    .all(Number(cfg.episodicMemoryEnabled !== false), botId, chatKey, botId, legacy, floor, count);
  let omitReply = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!isAssistant(row, selfId)) omitReply = Boolean(row.stale);
    else if (omitReply) row.stale = 1;
  }
  return rows;
}

export function recentReplayRows(db, { chatKey, cfg, selfId, count }) {
  if (!memoryScopeAllowed(chatKey)) return [];
  const botId = String(cfg.botQQ || selfId || "");
  if (!(Math.round(Number(cfg.workingMemoryTurns ?? 10)) > 0) || count <= 0) return [];
  const legacy = Number(Object.keys(cfg.accounts || {}).every(id => id === botId));
  const floor = db.prepare("SELECT reset_after FROM chat_context WHERE chat_key=? AND bot_id=?")
    .get(chatKey, botId)?.reset_after || 0;
  return replayRows(db, { chatKey, cfg, selfId: selfId || botId, botId, legacy, floor, count })
    .reverse().filter(row => !row.stale);
}

export function getConversationContext(db, {
  chatKey, items = [], cfg = {}, selfId = "", allowed = () => true, mode = "full", episodeTargets=[],
}) {
  if (!memoryScopeAllowed(chatKey)) return {history:[],summary:"",episodes:[]};
  const botId = String(cfg.botQQ || selfId || "");
  selfId = String(selfId || botId);
  const legacy = Object.keys(cfg.accounts || {}).every(id => id === botId) ? 1 : 0;
  const isGroup = chatKey.startsWith("group:");
  const query = items.map(i => String(i.text || "")).join(" ");
  const limit = Math.max(0, Math.min(256, Math.round(Number(cfg.workingMemoryTurns ?? 10) || 0)));
  const cursor = db.prepare("SELECT * FROM chat_context WHERE chat_key=? AND bot_id=?").get(chatKey, botId);
  const floor = cursor?.reset_after || 0;
  const authors=new Set(items.map(i=>String(i.senderId || "")).filter(Boolean));
  const targets=isGroup ? episodeTargets.filter(uid=>uid!==botId && uid!==String(cfg.ownerQQ || "")) : [];
  const speakers=[...new Set([...authors,...targets])].filter(memoryUserAllowed).slice(0,19);
  let episodes = [];
  if (cfg.episodicMemoryEnabled !== false && speakers.length) {
    updateEpisodes(db, { chatKey, botId, selfId, legacy, through: cursor?.through_id || floor, allowed });
    const args = [chatKey, botId, ...speakers];
    // memory_visible=2 retains verified revision history without making its
    // original message readable. A hide or deletion removes the episode by
    // trigger. Scope and speaker checks above also cover retained revisions.
    const filter = `FROM chat_episodes WHERE chat_key=? AND bot_id=? AND speaker IN (${speakers.map(() => "?").join(",")})`;
    episodes = liveEpisodes(db.prepare("SELECT * " + filter + " AND replaced_by=0 ORDER BY log_id DESC LIMIT 96").all(...args));
    if (mode !== "ambient" && historyRe.test(query)) {
      episodes.push(...db.prepare("SELECT * " + filter + " AND replaced_by>0 ORDER BY log_id DESC LIMIT 48").all(...args));
    }
  }
  // A referenced person's corrections veto stale facts, but only the
  // requested topic can appear in their visible short-term summary.
  const topic=eventName(query);
  const relevant=episodes.filter(r=>authors.has(r.speaker) || (topic && r.slot.startsWith(topic+"/"))
    || (r.slot==="称呼" && /叫(?:他|她|啥|什么)|怎么叫|称呼|昵称|外号|别名|怎么喊/.test(query))
    || (!topic && r.slot.startsWith("约定/") && /约定|约好|说好|约的|改约|定的时间|定的地点/.test(query))
    || (r.slot==="居住地" && /住|搬到|定居|常驻/.test(query))
    || (r.slot==="偏好饮品" && /喝|饮品|饮料/.test(query))
    || (r.slot==="待办" && /待办|没做完|没完成/.test(query)));
  const summary = formatEpisodes(relevant, query, isGroup, mode === "ambient");
  // Auxiliary turns may advance the episode cursor, never the main window.
  if (mode !== "full") return { history: [], summary, episodes };
  if (!limit) return { history: [], summary, episodes };
  const rows = replayRows(db, { chatKey, cfg, botId, selfId, legacy, floor, count: limit * 4 + items.length + 20 });
  const current = new Set();
  for (const item of items) {
    // Match only the newest copy. OneBot can reuse IDs after reconnects and
    // unnumbered users may genuinely send the same message several times.
    const match = rows.find(row => !current.has(row.id) && row.sender_id === String(item.senderId)
      && (item.messageId ? row.message_id === String(item.messageId) : !row.message_id && row.text === item.text));
    if (match) current.add(match.id);
  }
  const history = [];
  for (const r of rows.reverse()) {
    const bot = isAssistant(r, selfId);
    if (r.stale || !r.text.trim() || r.text.trimStart().startsWith("/") || !allowed(r)) continue;
    if (current.has(r.id)) continue;
    const content = !bot && isGroup ? `${r.sender_name || r.sender_id}(${r.sender_id}): ${r.text}` : r.text;
    history.push({ role: bot ? "assistant" : "user", content });
  }
  // Preserve adjacent messages in a debounced turn. Bound very busy groups and
  // conversations without a reply without splitting or paraphrasing messages.
  let turns = 0, start = history.length;
  while (start > 0 && history.length - start < limit * 4) {
    if (history[start - 1].role === "user" && history[start]?.role !== "user" && ++turns > limit) break;
    start--;
  }
  while (start < history.length && history[start].role === "assistant") start++;
  return { history: history.slice(start), summary, episodes };
}

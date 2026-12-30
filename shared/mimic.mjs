// Background jobs can propose changes only. Operator approval applies a
// version-bound draft to the marked zones or the optional style note.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir, loadConfig } from "./config.mjs";
import { inSavepoint, rowsOf } from "./sqlite-helpers.mjs";
import { collectMimicSources, fingerprint, mimicSourcesAllowed, readMimicSources, saveMimicSources } from "./mimic-privacy.mjs";
import { getAppMeta, getDb, getForgetVersion, hasSensitiveSecret, isNoMemoryUser, setAppMeta } from "./memory.mjs";
import { getUserPersonasDir, sanitizePersonaId } from "./personas.mjs";

const AUTO_MIN_NEW_MSGS = 30;
const AUTO_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MANUAL_MIN_MSGS = 3;
const MAX_DELTA_CHARS = 450;

const CARD_AUTO_MIN_NEW_MSGS = 200;
const CARD_AUTO_MIN_INTERVAL_MS = 72 * 60 * 60 * 1000;
const CARD_MANUAL_MIN_MSGS = 12;
const MAX_BACKUPS_PER_PERSONA = 10;

const FOCUS_START = "<!-- EVOLVE:FOCUS:START -->";
const FOCUS_END = "<!-- EVOLVE:FOCUS:END -->";
const FEWSHOT_START = "<!-- EVOLVE:FEWSHOT:START -->";
const FEWSHOT_END = "<!-- EVOLVE:FEWSHOT:END -->";

function styleOwner(cfg) {
  const persona = sanitizePersonaId(cfg.activePersona || "default");
  const id = String(cfg.mimicUserQQ || "").replace(/\D/g, "") || "none";
  const bot = String(cfg.botQQ || "").replace(/\D/g, "") || "local";
  return `${bot}:${persona}:${id}`;
}

function atomicWrite(file, content) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.mkdirSync(path.dirname(file), { recursive:true });
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

export function getMimicDeltaPath(cfg = loadConfig()) {
  return path.join(getDataDir(),"mimic", ...styleOwner(cfg).split(":"), "approved.md");
}

function approvedState(cfg) {
  const db = getDb(), owner = styleOwner(cfg);
  const empty = {text:"",refs:undefined,blocked:false};
  const content = getAppMeta("mimic_approved:"+owner);
  if (!content) return empty;
  const refs = readMimicSources(db,owner,content);
  if (!mimicSourcesAllowed(db,cfg,refs)) return {...empty,blocked:true};
  const file = getMimicDeltaPath(cfg);
  // A file alone never grants approval, even after opt-in or a restart.
  if (!fs.existsSync(file) || fs.readFileSync(file,"utf8").trim()!==content) return empty;
  return {text:content,refs,blocked:false};
}

export function readMimicStyleDelta(cfg = loadConfig()) {
  return approvedState(cfg).text;
}

function metaJson(key, fallback = null) {
  try { return JSON.parse(getAppMeta(key) || "null") ?? fallback; } catch { return fallback; }
}

const restricted = () => ({ok:false,ran:false,reason:"相关群或参与者已暂停记忆，原有笔记和候选已保留"});

function saveDelta(text, cfg, backup, refs) {
  const clean = String(text || "").trim().slice(0, MAX_DELTA_CHARS * 2);
  const old = approvedState(cfg);
  if (old.blocked || isNoMemoryUser(cfg.mimicUserQQ)) throw new Error(restricted().reason);
  if (old.text===clean && refs===undefined) return clean;
  const owner = styleOwner(cfg), key = "mimic_versions:"+owner;
  if (backup && old.text!==clean) {
    const version = old.refs ? {text:old.text,refs:old.refs} : old.text;
    setAppMeta(key,JSON.stringify([...metaJson(key,[]),version].slice(-MAX_BACKUPS_PER_PERSONA)));
  }
  atomicWrite(getMimicDeltaPath(cfg), clean ? clean+"\n" : "");
  setAppMeta("mimic_approved:"+owner,clean);
  saveMimicSources(getDb(),owner,clean,refs===undefined ? old.refs : refs);
  return clean;
}

export function writeMimicStyleDelta(text, cfg = loadConfig(), {backup=true} = {}) {
  return inSavepoint(getDb(),()=>saveDelta(text,cfg,backup));
}

export function rollbackMimicStyle(cfg = loadConfig()) {
  const db = getDb();
  return inSavepoint(db,()=>{
    const key = "mimic_versions:" + styleOwner(cfg);
    const versions = metaJson(key,[]);
    if (!versions.length) return {ok:false,reason:"没有上一版动态笔记"};
    const previous = versions.at(-1);
    const text = typeof previous==="string" ? previous : previous?.text;
    if (typeof text!=="string") return {ok:false,reason:"上一版动态笔记格式无效"};
    const refs = previous.refs ?? null;
    if (approvedState(cfg).blocked || isNoMemoryUser(cfg.mimicUserQQ)
        || (text && !mimicSourcesAllowed(db,cfg,refs))) return restricted();
    saveDelta(text,cfg,false,refs);
    setAppMeta(key,JSON.stringify(versions.slice(0,-1)));
    return {ok:true};
  });
}

function pendingKey(cfg, kind) {
  return `mimic_pending:${kind}:${styleOwner(cfg)}`;
}

// Source IDs stay inside SQLite, never in the panel response or prompt.
function draftState(cfg, kind) {
  const record = metaJson(pendingKey(cfg,kind));
  if (!record) return {};
  const {refs,...draft} = record;
  if (!mimicSourcesAllowed(getDb(),cfg,refs)) return {blocked:true};
  return {draft,refs:refs ?? null};
}

function pending(cfg, kind) {
  return draftState(cfg,kind).draft || null;
}

function propose(cfg, kind, original, changes, version, sampleCount, refs, progress) {
  const db = getDb();
  return inSavepoint(db,()=>{
    if (getForgetVersion() !== version || !mimicSourcesAllowed(db,cfg,refs)) {
      return { ok:false, reason:"样本已变更，本次候选已丢弃" };
    }
    if (draftState(cfg,kind).blocked || (kind==="delta" && approvedState(cfg).blocked)) return restricted();
    const payload = JSON.stringify(changes);
    if (hasSensitiveSecret(payload) || /<!--|<mem:|<reply:|<sticker:|\[QQ_BRIDGE\]/i.test(payload)) {
      return {ok:false,reason:"候选包含敏感信息或控制标记"};
    }
    const draft = { id:randomUUID(), kind, createdAt:Date.now(), sampleCount, base:fingerprint(original), ...changes };
    setAppMeta(pendingKey(cfg,kind),JSON.stringify({...draft,refs}));
    if (progress) {
      setAppMeta(progress.cursorKey,String(progress.maxLogId));
      setAppMeta((kind==="card" ? "mimic_card_last_evolve_at:" : "mimic_last_evolve_at:")+styleOwner(cfg),String(progress.now));
    }
    return {ok:true, pending:true, draft};
  });
}

// Only the operator action passes a candidate ID. A stale panel cannot approve
// a replacement candidate or overwrite a manual edit made during generation.
export function reviewMimicCandidate(cfg, args) {
  return inSavepoint(getDb(),()=>applyCandidate(cfg,args));
}

function applyCandidate(cfg, { kind, id, approve = false }) {
  if (!["delta","card"].includes(kind)) return {ok:false,reason:"未知候选类型"};
  const {draft,refs,blocked} = draftState(cfg,kind);
  if (blocked || (kind==="delta" && approvedState(cfg).blocked)) return restricted();
  if (!id || draft?.id !== id) return {ok:false,reason:"候选已变更，请刷新后重试"};
  if (!approve) {
    setAppMeta(pendingKey(cfg,kind),"");
    return {ok:true,rejected:true};
  }
  const persona = sanitizePersonaId(cfg.activePersona || "default");
  const file = getPersonaFilePath(persona);
  const original = kind === "card" ? (fs.existsSync(file) ? fs.readFileSync(file,"utf8") : "") : readMimicStyleDelta(cfg);
  if (fingerprint(original) !== draft.base) return {ok:false,reason:"原文已修改，请重新生成候选"};
  let backup = "";
  if (kind === "delta") {
    saveDelta(draft.text,cfg,true,refs);
  } else {
    if (!hasEvolvableMarkers(original)) return {ok:false,reason:"人设缺少可编辑区块"};
    let next = replaceMarkerBlock(original, FOCUS_START, FOCUS_END, draft.focus);
    next = next && replaceMarkerBlock(next, FEWSHOT_START, FEWSHOT_END, draft.fewShots);
    if (!next) return {ok:false,reason:"人设区块无效"};
    backup = backupPersonaFile(persona);
    if (!backup) return {ok:false,reason:"未能备份原卡"};
    atomicWrite(file,next);
  }
  setAppMeta(pendingKey(cfg,kind),"");
  return {ok:true,approved:true,backup};
}

function sampleRows(cfg, uid, {after=0,limit=180,latest=false,count=false,clean=false}={}) {
  if (!uid || isNoMemoryUser(uid)) return count ? 0 : [];
  const groups = (cfg.allowedGroups || []).map(id => "group:"+id);
  if (!cfg.allowAllGroups && !groups.length) return count ? 0 : [];
  const bot = String(cfg.botQQ || "");
  const legacy = Object.keys(cfg.accounts || {}).every(id => id === bot) ? 1 : 0;
  const where = cfg.allowAllGroups ? "chat_key LIKE 'group:%'" : `chat_key IN (${groups.map(()=>"?").join(",")})`;
  const args = [uid, after, bot, legacy, ...(cfg.allowAllGroups ? [] : groups)];
  const from = `FROM memory_chat_log WHERE sender_id=? AND id>? AND (bot_id=? OR (bot_id='' AND ?)) AND ${where}`;
  if (count) return Number(getDb().prepare("SELECT COUNT(*) AS n " + from).get(...args).n);
  const select = `SELECT id,chat_key,bot_id,text ${from} ORDER BY id ${latest ? "DESC" : "ASC"}`;
  if (!clean) return getDb().prepare(select+" LIMIT ?").all(...args,limit);
  // Apply the limit to usable samples. A long sequence of stickers or
  // commands must not permanently trap the learning cursor.
  const rows = [];
  for (const row of rowsOf(getDb().prepare(select),...args)) {
    const text = cleanUtterance(row.text);
    if (!text || [...text].length < 2) continue;
    rows.push({...row,text});
    if (rows.length >= limit) break;
  }
  return rows;
}

function getPersonaFilePath(personaId) {
  const cleanId = sanitizePersonaId(personaId || "default");
  return path.join(getUserPersonasDir(), `${cleanId}.md`);
}

function getPersonaBackupDir() {
  const dir = path.join(getUserPersonasDir(), ".backups");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function listPersonaBackups(personaId) {
  const cleanId = sanitizePersonaId(personaId || "default");
  const dir = getPersonaBackupDir();
  if (!fs.existsSync(dir)) return [];
  const prefix = `${cleanId}-`;
  const files = fs.readdirSync(dir)
    .filter(f => f.startsWith(prefix) && /^\d{8}-\d{6}(?:-\d{3}-[a-f0-9]+)?\.md$/.test(f.slice(prefix.length)))
    .map((filename) => {
      const full = path.join(dir, filename);
      const st = fs.statSync(full);
      return { filename, mtime: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return files;
}

export function backupPersonaFile(personaId) {
  const cleanId = sanitizePersonaId(personaId || "default");
  const srcPath = getPersonaFilePath(cleanId);
  if (!fs.existsSync(srcPath)) return null;
  const dir = getPersonaBackupDir();
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const filename = `${cleanId}-${stamp}-${String(d.getMilliseconds()).padStart(3,"0")}-${randomUUID().slice(0,8)}.md`;
  const dstPath = path.join(dir, filename);
  fs.copyFileSync(srcPath, dstPath);

  // Prune older backups beyond MAX_BACKUPS_PER_PERSONA
  const all = listPersonaBackups(cleanId);
  for (const old of all.slice(MAX_BACKUPS_PER_PERSONA)) {
    try { fs.unlinkSync(path.join(dir, old.filename)); } catch {}
  }
  return filename;
}

export function rollbackPersonaFile(personaId, targetFilename = "") {
  const cleanId = sanitizePersonaId(personaId || "default");
  const backups = listPersonaBackups(cleanId);
  if (backups.length === 0) {
    return { ok: false, reason: "没有可回滚的历史人设备份" };
  }
  const chosen = targetFilename
    ? backups.find((b) => b.filename === path.basename(targetFilename))
    : backups[0];
  if (!chosen) {
    return { ok: false, reason: "指定的历史备份不存在" };
  }
  const srcBackup = path.join(getPersonaBackupDir(), chosen.filename);
  const dstPath = getPersonaFilePath(cleanId);
  const content = fs.readFileSync(srcBackup, "utf8");
  const live = fs.existsSync(dstPath) ? fs.readFileSync(dstPath, "utf8") : "";
  if (!hasEvolvableMarkers(live) || !hasEvolvableMarkers(content)) {
    return { ok:false,reason:"原卡或备份缺少活区标记，已保留当前人设" };
  }
  const focus = extractMarkerBlock(content,FOCUS_START,FOCUS_END);
  const shots = extractMarkerBlock(content,FEWSHOT_START,FEWSHOT_END);
  let restored = replaceMarkerBlock(live,FOCUS_START,FOCUS_END,focus);
  restored = restored && replaceMarkerBlock(restored,FEWSHOT_START,FEWSHOT_END,shots);
  if (!restored) return {ok:false,reason:"无法还原活区"};
  atomicWrite(dstPath,restored);
  // Remove the restored backup so repeated rollback steps back through history cleanly
  try { fs.unlinkSync(srcBackup); } catch {}
  return { ok: true, restored: chosen.filename, remainingBackups: listPersonaBackups(cleanId).length };
}

function hasEvolvableMarkers(mdText) {
  const s = String(mdText || "");
  const tags = [FOCUS_START,FOCUS_END,FEWSHOT_START,FEWSHOT_END];
  if (tags.some(t => s.split(t).length !== 2)) return false;
  const [a,b,c,d] = tags.map(t=>s.indexOf(t));
  return a<b && c<d && (b<c || d<a);
}

function extractMarkerBlock(mdText, startTag, endTag) {
  const si = mdText.indexOf(startTag);
  const ei = mdText.indexOf(endTag);
  if (si === -1 || ei === -1 || ei <= si) return null;
  return mdText.slice(si + startTag.length, ei).trim();
}

function replaceMarkerBlock(mdText, startTag, endTag, nextInner) {
  const si = mdText.indexOf(startTag);
  const ei = mdText.indexOf(endTag);
  if (si === -1 || ei === -1 || ei <= si) return null;
  return mdText.slice(0, si + startTag.length) + "\n" + nextInner.trim() + "\n" + mdText.slice(ei);
}

function cleanUtterance(raw) {
  let s = String(raw || "")
    .replace(/\[(?:图片|视频|语音|表情|回复|转发)[^\]]*\]/g, " ")
    .replace(/@\S+/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || s.startsWith("/") || hasSensitiveSecret(s)) return "";
  if (/^[\d\s.,!?;:'"()（）【】[\]~～\-_+=/?？。，！…]+$/.test(s)) return "";
  return s;
}

export function getRecentMimicSamples(userId, { limit = 18, minLen = 2, maxLen = 28, cfg = loadConfig() } = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return [];
  try {
    const rows = sampleRows(cfg,uid,{latest:true});
    const seen = new Set();
    const picked = [];
    for (const r of rows) {
      const s = cleanUtterance(r.text);
      if (!s) continue;
      const len = [...s].length;
      if (len < minLen || len > maxLen) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(s);
      if (picked.length >= limit) break;
    }
    return picked.reverse();
  } catch {
    return [];
  }
}

export function isMimicTargetRecentlyActive(chatKey, cfg = {}, now = Date.now()) {
  if (cfg?.mimicStyleEnabled === false) return false;
  const uid = String(cfg?.mimicUserQQ || "").trim();
  const yieldSec = Math.max(0, Math.min(600, Number(cfg?.mimicYieldSeconds ?? 60) || 0));
  if (!uid || yieldSec <= 0 || !chatKey) return false;
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT MAX(created_at) AS ts FROM memory_chat_log WHERE chat_key = ? AND sender_id = ?")
      .get(String(chatKey), uid);
    const ts = Number(row?.ts || 0);
    return ts > 0 && now - ts < yieldSec * 1000;
  } catch {
    return false;
  }
}

export function getMimicStatus(cfg = {}) {
  const uid = String(cfg?.mimicUserQQ || "").trim();
  const personaId = sanitizePersonaId(cfg?.activePersona || "default");
  const enabled = cfg?.mimicStyleEnabled !== false && Boolean(uid);
  const yieldSeconds = Math.max(0, Math.min(600, Number(cfg?.mimicYieldSeconds ?? 60) || 0));
  const deltaText = readMimicStyleDelta(cfg);
  const updatedAt = Number(getAppMeta("mimic_last_evolve_at:"+styleOwner(cfg), "0")) || 0;
  const cardUpdatedAt = Number(getAppMeta("mimic_card_last_evolve_at:"+styleOwner(cfg), "0")) || 0;
  const cardPath = getPersonaFilePath(personaId);
  const cardHasMarkers = fs.existsSync(cardPath) && hasEvolvableMarkers(fs.readFileSync(cardPath, "utf8"));
  const cardBackups = listPersonaBackups(personaId);

  const base = {
    enabled,
    targetQQ: uid,
    yieldSeconds,
    totalLogged: 0,
    sampleCount: 0,
    pendingCount: 0,
    neededForAuto: AUTO_MIN_NEW_MSGS,
    updatedAt,
    deltaText,
    pendingDelta:pending(cfg,"delta"),
    pendingCard:pending(cfg,"card"),
    deltaBackupsCount:metaJson("mimic_versions:"+styleOwner(cfg),[]).length,
    cardPersonaId: personaId,
    cardHasMarkers,
    cardPendingCount: 0,
    cardNeededForAuto: CARD_AUTO_MIN_NEW_MSGS,
    cardUpdatedAt,
    cardBackupsCount: cardBackups.length,
    cardLatestBackup: cardBackups[0]?.filename || "",
  };
  if (!uid) return base;
  try {
    base.totalLogged = sampleRows(cfg,uid,{count:true});
    const lastId = Number(getAppMeta("mimic_last_log_id_"+styleOwner(cfg))) || 0;
    const cardLastId = Number(getAppMeta("mimic_card_last_log_id_"+styleOwner(cfg))) || 0;
    base.pendingCount = sampleRows(cfg,uid,{after:lastId,limit:250,latest:true}).filter(r=>cleanUtterance(r.text).length>=2).length;
    base.cardPendingCount = sampleRows(cfg,uid,{after:cardLastId,limit:400,latest:true}).filter(r=>cleanUtterance(r.text).length>=2).length;
    base.sampleCount = getRecentMimicSamples(uid,{limit:18,cfg}).length;
    return base;
  } catch {
    return base;
  }
}

const MIMIC_EVOLVE_SYSTEM = [
  "你是一个人物语言风格与近期动态提炼器。",
  "请阅读「既有动态笔记」与「目标人物近期真实发言」，合并提炼出一份极其精简的中文更新摘要，供聊天分身同步其最新近况与口癖。",
  "硬性要求：",
  "1. 总字数严格控制在 350 字以内，用 3~5 条短要点（`- ` 开头）列出：",
  "   - 近期在玩的新游戏/职业/流派/活动",
  "   - 近期高频出现的新口头禅、新梗、新用词习惯",
  "   - 近期生活/作息/情绪近况",
  "   - 对群友的新称呼或新互动梗（若有）",
  "2. 只写发言中明确体现的新事实，严禁编造；过时且与近期矛盾的旧动态直接替换掉。",
  "3. 只输出纯要点文本，不要加标题、不要解释过程。",
].join("\n");

export async function runMimicStyleEvolution(cfg = {}, { customSummarizeFn = null, force = false, log = () => {} } = {}) {
  const uid = String(cfg?.mimicUserQQ || "").trim();
  if (!uid) return { ok: false, ran: false, reason: "no_target_qq" };
  if (!force && cfg?.mimicStyleEnabled === false) {
    return { ok: false, ran: false, reason: "disabled" };
  }
  if (typeof customSummarizeFn !== "function") {
    return { ok: false, ran: false, reason: "no_summarizer" };
  }

  const now = Date.now();
  const lastEvolveAt = Number(getAppMeta("mimic_last_evolve_at:"+styleOwner(cfg), "0")) || 0;
  if (!force && lastEvolveAt > 0 && now - lastEvolveAt < AUTO_MIN_INTERVAL_MS) {
    return { ok: true, ran: false, reason: "cooldown" };
  }

  const version = getForgetVersion();
  const previous = approvedState(cfg), waiting = draftState(cfg,"delta");
  if (previous.blocked || waiting.blocked) return restricted();
  if (!force && waiting.draft) return {ok:true, ran:false, reason:"已有候选待审核"};
  const cursorKey = "mimic_last_log_id_"+styleOwner(cfg);
  const lastId = Number(getAppMeta(cursorKey)) || 0;
  let valid = sampleRows(cfg,uid,{after:lastId,limit:120,clean:true});

  if (!force && valid.length < AUTO_MIN_NEW_MSGS) {
    return { ok: true, ran: false, reason: "not_enough_new_msgs", pendingCount: valid.length, needed: AUTO_MIN_NEW_MSGS };
  }

  if (force && valid.length < MANUAL_MIN_MSGS) {
    valid = sampleRows(cfg,uid,{limit:80,latest:true,clean:true}).reverse();
  }

  if (valid.length < MANUAL_MIN_MSGS) {
    return {
      ok: false,
      ran: false,
      reason: `目标 QQ(${uid}) 在本地聊天记录里有效发言不足 ${MANUAL_MIN_MSGS} 条（当前 ${valid.length} 条），等本尊在群里多说几句即可自动学习。`,
      pendingCount: valid.length,
    };
  }

  const prevDelta = previous.text, samples = valid.slice(-80);
  const refs = collectMimicSources(getDb(),samples.map(r=>r.id),previous.refs);
  if (getForgetVersion()!==version || !mimicSourcesAllowed(getDb(),cfg,refs)) return restricted();
  // A previously reviewed note may outlive its original speech samples.
  // Remember only the digests of the rollback window, not another copy.
  if (prevDelta) refs.parents = [...(previous.refs?.parents || []),fingerprint(prevDelta)].slice(-MAX_BACKUPS_PER_PERSONA);
  const sampleLines = samples.map((r) => `- ${r.text.slice(0, 80)}`).join("\n");
  const userPrompt = [
    `目标人物 QQ：${uid}`,
    prevDelta ? `【既有动态笔记】\n${prevDelta}` : "【既有动态笔记】\n（暂无）",
    `【近期新增真实发言（共 ${valid.length} 条）】\n${sampleLines}`,
  ].join("\n\n");

  const summary = String((await customSummarizeFn(userPrompt, MIMIC_EVOLVE_SYSTEM)) || "").trim();
  if (!summary) {
    return { ok: false, ran: false, reason: "empty_summary" };
  }

  const clipped = summary.length > MAX_DELTA_CHARS ? summary.slice(0, MAX_DELTA_CHARS).trim() : summary;
  const maxLogId = Math.max(lastId, ...valid.map((r) => Number(r.id) || 0));
  const proposal = propose(cfg,"delta",prevDelta,{text:clipped},version,valid.length,refs,{cursorKey,maxLogId,now});
  if (!proposal.ok) return { ...proposal,ran:false };
  log(`Mimic style candidate prepared for ${uid}: processed=${valid.length}, deltaChars=${clipped.length}`);
  return {
    ok: true,
    ran: true,
    processed: valid.length,
    ...proposal,
    updatedAt: now,
  };
}

const CARD_EVOLVE_SYSTEM = [
  "你是一个 QQ 人设卡「活区」增量维护器，只负责在严格定长上限内更新两个区块，绝对不能破坏人物原有零标点极短碎句风格。",
  "请严格只输出一个合法 JSON 对象（不要用 markdown 代码块，不要解释）：",
  '{ "focus": "- **当前主玩游戏与近期焦点**：...", "fewShots": [ { "user": "群友原话或概括", "reply": "本尊原味短句1 ||| 短句2" } ] }',
  "硬性约束：",
  "1. focus：仅一行，以 `- **当前主玩游戏与近期焦点**：` 开头，总字数 40~220 字。基于新发言更新他最近真正爱玩的游戏/流派/关注焦点，过时的可精简或替换，没变化则保持。",
  "2. fewShots：严格保持 8 组！从「现有 8 组范例」里保留最经典的 5~6 组，只把最旧/最过时的 2~3 组替换成「近期真实对话片段」里最传神、最地道的新对话。",
  "3. fewShots 每组 reply 必须严格遵守零标点（严禁出现 ，。！~…、），单段 2~14 字，多条气泡用 ` ||| ` 分隔；且 8 组里带「喵」的最多 2 组，严禁堆砌口癖。",
].join("\n");

function parseJsonObjectLoose(raw) {
  const s = String(raw || "").trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : s).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

function sanitizeFewShotReply(raw) {
  return String(raw || "")
    .replace(/[，。！~～…、；;]/g, " ")
    .replace(/\s*\|\|\|\s*/g, " ||| ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function collectRecentDialogSnippets(db, cfg, uid, afterId, limit = 180) {
  const targetRows = sampleRows(cfg,uid,{after:afterId,limit,latest:!afterId,clean:true});
  if (!afterId) targetRows.reverse();
  const valid = [];
  const prevStmt = db.prepare("SELECT id, text FROM memory_chat_log WHERE chat_key = ? AND bot_id=? AND id < ? AND sender_id != ? ORDER BY id DESC LIMIT 1");
  for (const r of targetRows) {
    const clean = r.text;
    let prevPrompt = "", prevId = 0;
    try {
      const prev = prevStmt.get(r.chat_key, r.bot_id, r.id, uid);
      if (prev?.text) prevPrompt = cleanUtterance(prev.text).slice(0, 45);
      if (prevPrompt) prevId = Number(prev.id);
    } catch {}
    valid.push({ id: Number(r.id), prevId, prevPrompt, text: clean.slice(0, 60) });
  }
  return { rawRows: targetRows, valid };
}

export async function runPersonaCardEvolution(cfg = {}, { customSummarizeFn = null, force = false, log = () => {} } = {}) {
  const uid = String(cfg?.mimicUserQQ || "").trim();
  if (!uid) return { ok: false, ran: false, reason: "no_target_qq" };
  if (!force && cfg?.mimicStyleEnabled === false) {
    return { ok: false, ran: false, reason: "disabled" };
  }
  if (typeof customSummarizeFn !== "function") {
    return { ok: false, ran: false, reason: "no_summarizer" };
  }

  const personaId = sanitizePersonaId(cfg?.activePersona || "default");
  const cardPath = getPersonaFilePath(personaId);
  if (!fs.existsSync(cardPath)) {
    return { ok: false, ran: false, reason: `未找到用户人设文件：${personaId}.md` };
  }
  const origMd = fs.readFileSync(cardPath, "utf8");
  if (!hasEvolvableMarkers(origMd)) {
    return { ok: false, ran: false, reason: `当前人设 ${personaId}.md 未配置活区标记，跳过自动改写以保护原卡` };
  }

  const now = Date.now();
  const lastAt = Number(getAppMeta("mimic_card_last_evolve_at:"+styleOwner(cfg), "0")) || 0;
  if (!force && lastAt > 0 && now - lastAt < CARD_AUTO_MIN_INTERVAL_MS) {
    return { ok: true, ran: false, reason: "card_cooldown" };
  }

  const db = getDb();
  const waiting = draftState(cfg,"card");
  if (waiting.blocked) return restricted();
  if (!force && waiting.draft) return {ok:true, ran:false, reason:"已有候选待审核"};
  const version = getForgetVersion();
  const cursorKey = "mimic_card_last_log_id_"+styleOwner(cfg);
  const lastId = Number(getAppMeta(cursorKey, "0")) || 0;

  let { rawRows, valid } = collectRecentDialogSnippets(db, cfg, uid, lastId, 240);
  if (!force && valid.length < CARD_AUTO_MIN_NEW_MSGS) {
    return { ok: true, ran: false, reason: "not_enough_for_card", pendingCount: valid.length, needed: CARD_AUTO_MIN_NEW_MSGS };
  }
  if (force && valid.length < CARD_MANUAL_MIN_MSGS) {
    ({ rawRows, valid } = collectRecentDialogSnippets(db, cfg, uid, 0, 150));
  }
  if (valid.length < CARD_MANUAL_MIN_MSGS) {
    return {
      ok: false,
      ran: false,
      reason: `目标 QQ(${uid}) 有效发言不足 ${CARD_MANUAL_MIN_MSGS} 条（当前 ${valid.length} 条），暂不更新固定人设活区。`,
      pendingCount: valid.length,
    };
  }

  const curFocus = extractMarkerBlock(origMd, FOCUS_START, FOCUS_END) || "";
  const curFewShot = extractMarkerBlock(origMd, FEWSHOT_START, FEWSHOT_END) || "";
  const samples = valid.slice(-100);
  const refs = collectMimicSources(db,samples.flatMap(r=>[r.id,r.prevId]));
  if (getForgetVersion()!==version || !mimicSourcesAllowed(db,cfg,refs)) return restricted();
  const recentSnippetLines = samples.map((it) =>
    it.prevPrompt ? `- 群友：${it.prevPrompt} -> 本尊：${it.text}` : `- 本尊：${it.text}`
  ).join("\n");

  const userPrompt = [
    `【当前焦点区】\n${curFocus}`,
    `【当前 8 组 Few-Shot 范例】\n${curFewShot}`,
    `【本尊近期真实对话样本（共 ${valid.length} 条）】\n${recentSnippetLines}`,
  ].join("\n\n");

  const rawOut = await customSummarizeFn(userPrompt, CARD_EVOLVE_SYSTEM);
  const parsed = parseJsonObjectLoose(rawOut);
  if (!parsed || typeof parsed.focus !== "string" || !Array.isArray(parsed.fewShots)) {
    return { ok: false, ran: false, reason: "模型返回格式异常，已中止写入以保护原人设卡" };
  }

  const nextFocus = parsed.focus.trim().replace(/\n+/g, " ");
  if (!nextFocus.startsWith("- **当前主玩游戏与近期焦点**：") || [...nextFocus].length < 20 || [...nextFocus].length > 260) {
    return { ok: false, ran: false, reason: "焦点区校验未通过（格式或长度超限），已保护原卡" };
  }

  const cleanPairs = parsed.fewShots
    .map((p) => ({
      user: String(p?.user || "").replace(/\s+/g, " ").trim().slice(0, 60),
      reply: sanitizeFewShotReply(p?.reply || "").slice(0, 70),
    }))
    .filter((p) => p.user && p.reply);

  if (cleanPairs.length < 6 || cleanPairs.length > 8) {
    return { ok: false, ran: false, reason: `Few-Shot 数量校验未通过（得到 ${cleanPairs.length} 组，需 6~8 组），已保护原卡` };
  }

  const nextFewShotText = cleanPairs.map((p) => `群友：${p.user}\n小哈：${p.reply}`).join("\n\n");
  if ([...nextFewShotText].length > 900) {
    return { ok: false, ran: false, reason: "Few-Shot 总字数超限，已保护原卡" };
  }

  let nextMd = replaceMarkerBlock(origMd, FOCUS_START, FOCUS_END, nextFocus);
  nextMd = nextMd ? replaceMarkerBlock(nextMd, FEWSHOT_START, FEWSHOT_END, nextFewShotText) : null;
  if (!nextMd) {
    return { ok: false, ran: false, reason: "活区替换失败，已保护原卡" };
  }

  const maxLogId = Math.max(lastId, ...rawRows.map((r) => Number(r.id) || 0));
  const proposal = propose(cfg,"card",origMd,{focus:nextFocus, fewShots:nextFewShotText},version,valid.length,refs,{cursorKey,maxLogId,now});
  if (!proposal.ok) return {...proposal,ran:false};
  log(`Persona card (${personaId}) candidate prepared from ${uid}: processed=${valid.length}`);
  return {
    ok: true,
    ran: true,
    personaId,
    processed: valid.length,
    ...proposal,
    fewShotCount: cleanPairs.length,
    updatedAt: now,
  };
}

import {cleanField,prepareDocument} from "./verify-input.mjs";
import {formatBoundMemoryDoc,stripSelfSubjectCore,cleanIdentityText,foldIdentityName,matchesIdentityLiteral,stripIdentityLiterals,QQ_ID_RE} from "../memory-identity.mjs";
import {memoryScopeAllowed} from "../memory-access.mjs";
import {scopePeer} from "../memory-privacy.mjs";
import {loadConfig} from "../config.mjs";
import {indexedCandidates,recallPlan,selectEvidence} from "../recall-index.mjs";
import {tokenize,singleRecallTerm} from "./fts-index.mjs";
import {hasSensitiveSecret,stripLeadingMemoryTs,parsePeriod,pastWindow} from "../memory-v2-helpers.mjs";
import {queryVector,denseCandidates} from "./vector-store.mjs";
import {analyzeQuery} from "./gate.mjs";
import * as verifier from "./verifier.mjs";
import {localNeural,neuralAvailable} from "./capabilities.mjs";
import {rerankLocalPairs} from "./reranker.mjs";

function computeBm25Scores(rows, queryTokens, stats) {
  const scores = new Map();
  if (!rows.length || !queryTokens.length) return scores;
  // Keep only query term postings. Iterate them in query order to preserve floating-point sums.
  const postings = new Map(queryTokens.map(q => [q, []]));
  const lengths = new Array(rows.length);
  let total = 0;
  for (const [i, row] of rows.entries()) {
    const tokens = tokenize(`${row.subject || ""} ${stripLeadingMemoryTs(row.content || "")}`);
    total += lengths[i] = tokens.length;
    for (const t of tokens) {
      const hits = postings.get(t);
      if (!hits) continue;
      if (hits.at(-1)?.i === i) hits.at(-1).count++;
      else hits.push({i, count:1});
    }
  }
  const docs = Math.max(rows.length, Number(stats?.total) || 0);
  const avgLen = Math.max(1, total / rows.length);
  const sums = new Float64Array(rows.length);
  const k1 = 1.2, b = 0.75;
  for (const [q, hits] of postings) {
    const n = Math.min(docs, Math.max(hits.length, stats?.df?.get(q) || 0));
    const idf = Math.log(1 + (docs - n + 0.5) / (n + 0.5));
    for (const {i, count} of hits) {
      sums[i] += idf * ((count * (k1 + 1)) / (count + k1 * (1 - b + (b * lengths[i]) / avgLen)));
    }
  }
  for (let i=0; i<rows.length; i++) if (sums[i]>0) scores.set(rows[i].id, sums[i]);
  return scores;
}

// Build once per retrieval phase, never across requests. A null owner means a shared alias.
// Use the same normalization for live cards, historical aliases, and the current roster.
function sessionConflicts(people, identityMap, rosterNames) {
  let owners;
  function add(uid, names) {
    for (const raw of names || []) {
      const name = foldIdentityName(raw);
      if (!name) continue;
      const owner = owners.get(name);
      if (owner !== uid) owners.set(name, owner === undefined ? uid : null);
    }
  }
  return uid => {
    if (!owners) {
      owners = new Map();
      for (const p of people?.values() || []) if (p) add(String(p.uid || ""), p.names);
      for (const [id, info] of identityMap || []) add(String(id), info?.allNames);
      for (const [id, names] of rosterNames || []) add(String(id), names);
    }
    const target = String(uid || "").trim();
    return {has: name => owners.has(name) && owners.get(name) !== target};
  };
}

export function extractContentTermsExcludingNames(text, excludeNames = []) {
  let s = stripIdentityLiterals(stripLeadingMemoryTs(String(text || "")), excludeNames);
  s = s
    .replace(/\[(?:图片|视频|语音|文件|表情|商城表情|合并转发)[^\]]*\]/g, " ")
    .replace(/@\d{5,15}\b/g, " ")
    .replace(/[（(]\d{5,15}[）)]/g, " ")
    .replace(/(?<![a-z0-9_])ta(?![a-z0-9_])|本人/giu, " ")
    .toLowerCase();
  return new Set(tokenize(s).filter(t=>t.length>=2 && !/^\d{5,}$/.test(t)));
}

function lexicalOverlap(query, row, ownNames=[], queryExcludeNames=[], conflictNames=null) {
  const single = singleRecallTerm(query);
  if (single) return stripLeadingMemoryTs(row?.content).includes(single) ? 2 : 0;
  const selfNames = [...new Set([row?.about_name, row?.subject, ...(Array.isArray(ownNames) ? ownNames : [])]
    .filter((x) => x && [...String(x).trim()].length >= 2))];
  const qExclude = [...new Set([...selfNames, ...(Array.isArray(queryExcludeNames) ? queryExcludeNames : [])]
    .filter((x) => x && [...String(x).trim()].length >= 2))];
  const qTerms = extractContentTermsExcludingNames(query, qExclude);
  if (qTerms.size === 0) return 0;
  const mTerms = extractContentTermsExcludingNames(row?.content || "", selfNames);
  // 0 = no overlap, 1 = weak, 2 = meets the strict gate.
  let matched = false;
  for (const term of qTerms) {
    if (!mTerms.has(term)) continue;
    if (matched || qTerms.size < 4) return 2;
    matched = true;
  }
  if (!matched) return 0;
  // A single bigram in a longer question needs corroboration by an unambiguous prefix.
  // Use unified leading-subject stripping with THIS row's own names only (never another target's name)
  // and safe boundary-checked literal name matching excluding pure-digit QQs and cross-UID conflicting aliases.
  const body=stripLeadingMemoryTs(row.content);
  const uid=String(row?._target || row?.about_qq || "").trim();
  const stripped=stripSelfSubjectCore(body,{
    uid,
    names:selfNames,
    allowPronouns:!row?.speaker_qq || !uid || String(row.speaker_qq)===uid,
    allowTA:true,
    avoidNames:conflictNames,
  });
  const rest=stripped.matched ? stripped.rest.replace(/^的(?=[\p{L}\p{N}])/u,"") : body;
  const foldedRest=foldIdentityName(rest);
  const nameMatchedInQuery=(n)=>{
    const fn=foldIdentityName(n);
    if (!fn || /^\d{5,15}$/.test(fn) || conflictNames?.has(fn)) return false;
    return matchesIdentityLiteral(query,fn,{allowSingleChar:false});
  };
  const foldedBody=foldIdentityName(body);
  const prefix=selfNames.some(nameMatchedInQuery) &&
    (qTerms.has(foldedRest.slice(0,2)) || selfNames.some(n=>{
      if (!nameMatchedInQuery(n)) return false;
      const fn=foldIdentityName(n);
      return fn && foldedBody.startsWith(fn) && qTerms.has(foldedBody.slice(fn.length,fn.length+2));
    }));
  return prefix ? 2 : 1;
}

export function createRetriever({getDb,getChatRevision,getAppMeta,getForgetVersion,getNoMemoryUserSet,
  getRecallRevision = key => JSON.stringify([key && getChatRevision(key), getForgetVersion()]),
  getLocalVectorStatus,getReadyVectorStatus,embedLocalText,validVector,enrichMemoryRow,retentionOf,
  isPermanentTier,MEM_SELECT_COLS,getMemoryAssocEdges,appendRecallLog,touchMemories,warmMemoryIndex}) {
  return {searchMemories,searchMemoriesHybrid};

function searchMemories({
  query = "", neural=false,
  allowedScopes = ["global"],
  limit = 10,
  includeObsolete = false,
  strictMatch = false,
  excludeDiary = false,
  excludeAbout = [],
  participantIds = [],
  focusIds = [],
  period = "",
  whereKey = "",
  factsOnly = false,
  touch = true,
}) {
  if (hasSensitiveSecret(query)) return [];
  const db = getDb();
  const scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0
    ? allowedScopes.map((s) => String(s))
    : ["global"];
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const placeholders = scopes.map(() => "?").join(", ");
  const obsClause = includeObsolete ? "" : "AND obsolete = 0";
  const diaryClause = excludeDiary ? "AND source != 'diary' AND subject != '空间日记'" : "";
  const noMemSet = getNoMemoryUserSet();
  const excludeSet = new Set((Array.isArray(excludeAbout) ? excludeAbout : []).map((x) => String(x || "").trim()).filter(Boolean));
  const clean = String(query || "").trim();
  const win = period ? parsePeriod(period) : pastWindow(clean);
  const now = Date.now();

  const plan = recallPlan({query:clean, neural, participantIds, focusIds, whereKey, noMemSet, excludeSet, win, now, includeObsolete, excludeDiary, factsOnly});
  const base = `scope IN (${placeholders}) ${obsClause} ${diaryClause}`;
  const recent = () => db.prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE ${base}
    ORDER BY last_accessed_at DESC,id DESC LIMIT 256`).all(...scopes).filter(plan.eligible);
  let rawRows;
  const stats = {};
  if (clean && !includeObsolete && plan.terms.length) {
    rawRows = indexedCandidates(db,{plan,scopes,query:clean,columns:MEM_SELECT_COLS,limit:safeLimit,excludeDiary,stats,onPending:warmMemoryIndex});
  } else if (clean && !includeObsolete && !/[\p{L}\d]/u.test(clean)) {
    return [];
  } else if (clean) {
    // Rare administrative searches may explicitly include archived evidence.
    rawRows = db.prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE ${base}`).all(...scopes).filter(plan.eligible);
  } else rawRows = recent();

  let scored = [];
  if (clean) {
    const qTokens = tokenize(clean);
    const bm25Map = computeBm25Scores(rawRows, qTokens, stats);
    const lowQ = clean.toLowerCase();
    const literal = singleRecallTerm(lowQ) || lowQ;
    for (const r of rawRows) {
      const bm25 = bm25Map.get(r.id) || 0;
      const bodyLow = `${r.subject || ""} ${r.about_name || ""} ${stripLeadingMemoryTs(r.content || "")}`.toLowerCase();
      const exactSub = bodyLow.includes(literal) ? 1.2 : 0;
      const sig = plan.signals(r);
      if (bm25<=0 && exactSub<=0) continue;
      const ret = retentionOf(r, now);
      const imp = (Number(r.importance) || 3) / 5;
      const permBonus = isPermanentTier(r.tier) ? 0.25 : 0;
      const total = bm25 + exactSub + ret * 0.4 + imp * 0.35 + permBonus + sig.bonus;
      scored.push({
        row: { ...enrichMemoryRow(r, now), _named:sig.named, _mentioned:sig.mentioned, _focused:sig.focused, _target:sig.target,
          _score: Number(total.toFixed(4)), _bm25: Number((bm25 + exactSub).toFixed(4)), _why: [exactSub > 0 ? "exact" : "", bm25 > 0 ? `bm25(${bm25.toFixed(2)})` : ""].filter(Boolean) },
        score: total,
      });
    }
    scored.sort((a, b) => b.score - a.score);
  }

  let out = selectEvidence(scored.map(x=>x.row), plan, safeLimit, {historical:Boolean(win || includeObsolete)});
  if (!out.length && !strictMatch) {
    out = (clean ? recent() : rawRows)
      .map((r) => {
        const ret = retentionOf(r, now);
        const imp = (Number(r.importance) || 3) / 5;
        const permBonus = isPermanentTier(r.tier) ? 0.15 : 0;
        const score = imp * 0.4 + ret * 0.45 + permBonus;
        return { row: { ...enrichMemoryRow(r, now), _score: Number(score.toFixed(4)), _why: ["recent"] }, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, safeLimit)
      .map((x) => x.row);
  }
  if (touch && out.length > 0) {
    touchMemories(out.map((r) => r.id), { incomingText: clean });
  }
  return out;
}

async function searchMemoriesHybrid({
  query = "",
  allowedScopes = ["global"],
  limit = 10,
  includeObsolete = false,
  strictMatch = false,
  excludeDiary = false,
  excludeAbout = [],
  participantIds = [], focusIds = [], followUpFocus = false, neuralCap, recentUpdates="", speakerId="", speakerName="", rosterNames=new Map(), identityMap=null, people=null,
  period = "",
  includeAssoc = false,
  assocLimit = 2,
  assocHops = 2,
  minSimilarity = 0.66,
  requireSemanticOrNonNameBm25 = false,
  logRecall = false,
  allowUnscoped = false,
  whereKey = "",
  touch = true,
} = {}) {
  if (hasSensitiveSecret(query)) return [];
  const unscopedAdmin = allowUnscoped === true && !whereKey;
  const analysis=analyzeQuery(query);
  if (analysis.mode==="SKIP" && (whereKey || (!unscopedAdmin && query))) return [];
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  // The administrative panel opts in at its own boundary. For ordinary
  // chat, refuse an unknown caller and intersect requested scopes locally.
  if (whereKey || allowUnscoped!==true) {
    if (typeof whereKey!=="string" || !/^(?:group|private):\d{5,15}$/.test(whereKey)) return [];
    getDb();
    if (!memoryScopeAllowed(whereKey)) return [];
    const room = whereKey.startsWith("group:");
    const cfg = loadConfig();
    const peer = scopePeer(whereKey);
    if (!room && peer!==String(cfg.ownerQQ || "") && !cfg.allowPrivateNonOwner) return [];
    if (room && cfg.ownerQQ) excludeAbout=[...(Array.isArray(excludeAbout)?excludeAbout:[]),String(cfg.ownerQQ)];
    const allowed = new Set(["global",whereKey,...(room?[]:["user:"+peer])]);
    allowedScopes = (Array.isArray(allowedScopes)?allowedScopes:[]).filter(scope=>allowed.has(scope));
    if (!allowedScopes.length) return [];
  }
  const db = getDb();
  const dataEpoch = getAppMeta("memory_maintenance_epoch");
  const initialRevision = getRecallRevision(whereKey);
  const versionChanged = () => getRecallRevision(whereKey) !== initialRevision;
  const neural=!unscopedAdmin && !includeObsolete && analysis.mode!=="SKIP" &&
    (neuralCap ?? (localNeural || (process.env.HEPCAT_ML_DAEMON!=="0" && await neuralAvailable())));
  if (versionChanged()) return [];
  const floor=neural?0.40:minSimilarity;
  const similarities=neural?new Map():null;
  const offlineFactsOnly = !neural && requireSemanticOrNonNameBm25 && !includeObsolete;
  const kwRows = searchMemories({
    query,neural,
    allowedScopes,
    limit: Math.max(safeLimit, 20),
    includeObsolete,
    strictMatch,
    excludeDiary,
    excludeAbout,
    participantIds, focusIds, whereKey,
    period,
    factsOnly: offlineFactsOnly,
    touch: false,
  });
  // A non-strict search may return a recency fallback *instead* of hits.
  // Keep it for an empty result only. It has no BM25 rank to contribute.
  const recentFallback = kwRows.length > 0 && kwRows.every(r => r._why?.includes("recent"));
  const cleanQuery = String(query || "").trim();
  const scopes = Array.isArray(allowedScopes) && allowedScopes.length > 0
    ? allowedScopes.map((s) => String(s))
    : ["global"];
  const scopeSet = new Set(scopes);
  const noMemSet = getNoMemoryUserSet();
  const excludeSet = new Set((Array.isArray(excludeAbout) ? excludeAbout : []).map((x) => String(x || "").trim()).filter(Boolean));
  const win = period ? parsePeriod(period) : pastWindow(cleanQuery);
  const now = Date.now();

  const plan = recallPlan({query:cleanQuery, neural, participantIds, focusIds, whereKey, noMemSet, excludeSet, win, now, includeObsolete, excludeDiary, factsOnly: offlineFactsOnly});
  let fused = [];
  let vecFused = false, vectorStatus;
  const usedVec = cleanQuery && !singleRecallTerm(cleanQuery) && !hasSensitiveSecret(cleanQuery);
  const allFocusNames = [];
  for (const uid of focusIds || []) {
    const id = String(uid || "").trim();
    if (!id) continue;
    allFocusNames.push(...(identityMap?.get(id)?.allNames || []), ...(rosterNames?.get(id) || []));
  }
  const liveNamesFor = (row) => {
    const uid = String(row?._target || row?.about_qq || "");
    const fromMap = uid ? (identityMap?.get(uid)?.allNames || []) : [];
    const fromRoster = uid ? (rosterNames?.get(uid) || []) : [];
    return [...fromMap, ...fromRoster];
  };
  const conflictsForUid = sessionConflicts(people, identityMap, rosterNames);
  const strictOverlap = row => lexicalOverlap(cleanQuery, row, liveNamesFor(row), allFocusNames,
    conflictsForUid(row?._target || row?.about_qq || "")) === 2;
  const embedSyncAllowed = loadConfig()?.memoryEmbeddingSyncEnabled !== false;
  if (usedVec && embedSyncAllowed) {
    try {
      const current = getLocalVectorStatus();
      const status = current.pending ? await getReadyVectorStatus() : current;
      const qVec = status?.ready && status.modelKey ? (neural ? await queryVector(db,status,cleanQuery,embedLocalText) : await embedLocalText(cleanQuery,{kind:"query"})) : null;
      if (validVector(qVec,status)) {
        if (versionChanged()) return [];
        vectorStatus=status;
        const candidates = denseCandidates(db,scopes,status,includeObsolete,qVec,floor,MEM_SELECT_COLS,plan,similarities);
        const vecList = [];
        const top = Math.max(safeLimit, 20);
        for (const [c,sim] of candidates) {
          // denseCandidates already applies eligibility and yields descending scores.
          if (!Number.isFinite(sim) || sim < floor) continue;
          const sig = plan.signals(c);
          const row = enrichMemoryRow({ ...c, embedding: undefined }, now);
          vecList.push({ row: { ...row, _target:sig.target, _named:sig.named, _mentioned:sig.mentioned, _focused:sig.focused }, sim });
          if (vecList.length >= top) break;
        }

        // Reciprocal Rank Fusion (RRF, k=60)
        const rrf = new Map();
        const addRank = (row, rank, tag, rawVal) => {
          const prev = rrf.get(row.id) || { row, score: 0, why: [], vecSim: 0, bm25: 0 };
          prev.score += 1 / (60 + rank);
          prev.why.push(`${tag}#${rank}(${Number(rawVal).toFixed(2)})`);
          if (tag === "vec") prev.vecSim = Math.max(prev.vecSim, Number(rawVal) || 0);
          if (tag === "bm25") prev.bm25 = Math.max(prev.bm25, Number(rawVal) || 0);
          rrf.set(row.id, prev);
        };
        if (!recentFallback) kwRows.forEach((r, idx) => addRank(r, idx + 1, "bm25", r._bm25 || r._score || 0));
        vecList.forEach((item, idx) => addRank(item.row, idx + 1, "vec", item.sim));

        fused = [...rrf.values()]
          .filter((item) => {
            if (neural || !requireSemanticOrNonNameBm25) return true;
            // Pass if vector similarity passed threshold, OR BM25 matched non-name substantive terms
            if (item.vecSim >= minSimilarity) return true;
            if (strictOverlap(item.row)) return true;
            return false;
          })
          .map((item) => {
            const isJoke = String(item.row.status || "") === "joke";
            const ret = isJoke ? 0 : retentionOf(item.row, now);
            const imp = (Number(item.row.importance) || 3) / 5;
            const permBonus = isPermanentTier(item.row.tier) ? 0.0008 : 0;
            // Anti-meme-spam cooldown: dampen joke memories recalled within the past 30 minutes
            const lastDisplay = item.row.last_shown_at || item.row.last_accessed_at;
            const recentlyRecalledJoke = isJoke && lastDisplay && (now - Number(lastDisplay) < 30 * 60 * 1000);
            const jokePenalty = recentlyRecalledJoke ? -0.015 : 0;
            const total = item.score + ret * 0.0008 + imp * 0.0006 + permBonus + jokePenalty
              + (item.row._named ? 0.005 : 0);
            return { ...item.row, _score: Number(total.toFixed(5)), _why: item.why, _vecSim: item.vecSim };
          })
          .sort((a, b) => b._score - a._score);
        vecFused = true;
      }
    } catch { fused=[]; vecFused=false; }
  }

  if (!fused.length && kwRows.length > 0 && (!vecFused || recentFallback)) {
    fused = kwRows
      .filter((r) => neural || !requireSemanticOrNonNameBm25 || strictOverlap(r))
      .slice(0, neural?24:safeLimit)
      .map((r) => ({
        ...r,
        _score: Number((Number(r._score) || 0).toFixed(5)),
        _why: Array.isArray(r._why) ? r._why : ["bm25"],
      }));
  }

  if (versionChanged()) return [];
  let evidencePlan=plan;
  if (neural) {
    const ranked=await verifyPool({analysis,db,plan,win,recentUpdates,scopes,excludeSet,noMemSet,similarities,fused:fused.filter(r=>!r._why.includes("recent")),
      columns:MEM_SELECT_COLS,enrichMemoryRow,now,focusIds,followUpFocus,speakerId,speakerName,rosterNames,identityMap,people,kwRows});
    if (versionChanged()) return [];
    // An unsupported daemon route or overload can only fall back to
    // independently retrieved evidence, never the expanded person pool.
    if (ranked===null) evidencePlan={...plan,neural:false};
    const groupChat=String(whereKey || "").startsWith("group:");
    fused=ranked??fused.filter(r=>!r._why.includes("recent") &&
      (((!groupChat || (r.memory_scope==="group" && !r._target)) && r._vecSim>=minSimilarity) || (r._bm25>0 && strictOverlap(r))));
    includeAssoc=false;
    const live=db.prepare('SELECT '+MEM_SELECT_COLS+' FROM accessible_facts WHERE id=?');
    fused=fused.filter(r=>{
      const row=live.get(r.id);
      return row && row.scope===r.scope && row.content===r.content && row.about_qq===r.about_qq &&
        row.subject===r.subject && row.about_name===r.about_name && row.quote===r.quote &&
        row.speaker_qq===r.speaker_qq && row.status===r.status && plan.eligibleAt(row,Date.now()) &&
        row.valid_from===r.valid_from && row.valid_until===r.valid_until;
    });
  }
  // Keyword candidates can predate an async embedding query. Recheck only
  // affected rows if maintenance ran meanwhile, never abort unrelated chats.
  if (dataEpoch !== getAppMeta("memory_maintenance_epoch")) {
    const same = db.prepare(`SELECT 1 FROM accessible_facts WHERE id=? AND content=? AND obsolete=?
      AND status=? AND valid_from=? AND valid_until=?`);
    fused = fused.filter(r=>same.get(r.id,r.content,r.obsolete || 0,r.status,r.valid_from || "",r.valid_until || ""));
  }
  fused = selectEvidence(fused, evidencePlan, safeLimit, {historical:Boolean(win || includeObsolete)});
  // Multi-hop privacy-bucketed vector association spreading activation
  const cfg = loadConfig();
  const extraLimit = includeAssoc && vecFused && cfg?.assocEnabled !== false && cfg?.memoryEmbeddingSyncEnabled !== false ? Math.max(0, Math.min(6, Number(assocLimit) || 0)) : 0;
  const hops = Math.max(1, Math.min(2, Number(assocHops) || 2));
  let finalRows = [...fused];
  if (extraLimit > 0 && fused.length > 0) {
    try {
      const seen = new Set(fused.map((r) => r.id));
      const seeds = fused.slice(0, 6).map((r) => r.id);
      const edgeMap1 = getMemoryAssocEdges(db, seeds,vectorStatus);
      const candScore = new Map(); // id -> { score, hop, via }
      for (const sId of seeds) {
        const edges = edgeMap1.get(sId) || [];
        for (const e of edges) {
          if (seen.has(e.toId)) continue;
          const prev = candScore.get(e.toId);
          if (!prev || e.weight > prev.score) candScore.set(e.toId, { score: e.weight, hop: 1, via: sId });
        }
      }
      if (hops >= 2 && candScore.size > 0) {
        const hopDecay = Math.max(0.1, Math.min(1, Number(cfg?.assocHopDecay) || 0.65));
        const hop1Ids = [...candScore.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 12).map(([id]) => id);
        const edgeMap2 = getMemoryAssocEdges(db, hop1Ids,vectorStatus);
        for (const midId of hop1Ids) {
          const base = candScore.get(midId)?.score || 0;
          for (const e of (edgeMap2.get(midId) || [])) {
            if (seen.has(e.toId)) continue;
            const decayed = Math.round(base * e.weight * hopDecay * 1000) / 1000;
            const prev = candScore.get(e.toId);
            if (!prev || decayed > prev.score) candScore.set(e.toId, { score: decayed, hop: 2, via: midId });
          }
        }
      }
      const rankedAssoc = [...candScore.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, extraLimit * 3);
      if (rankedAssoc.length > 0) {
        const ph = rankedAssoc.map(() => "?").join(", ");
        const assocRows = db
          .prepare(`SELECT ${MEM_SELECT_COLS} FROM accessible_facts WHERE id IN (${ph})`)
          .all(...rankedAssoc.map(([id]) => id));
        const rowMap = new Map(assocRows.map((r) => [r.id, r]));
        let added = 0;
        for (const [id, meta] of rankedAssoc) {
          if (added >= extraLimit) break;
          const row = rowMap.get(id);
          if (!row) continue;
          if (!scopeSet.has(String(row.scope || ""))) continue;
          if (!plan.eligibleAt(row,Date.now())) continue;
          const sig = plan.signals(row);
          if (requireSemanticOrNonNameBm25 && !strictOverlap(row)) continue;
          finalRows.push({
            ...enrichMemoryRow(row, now),
            _target:sig.target,  
            assocHop: meta.hop,
            assocOf: meta.via,
            _score: meta.score,
            _why: [`assoc${meta.hop}(via#${meta.via}:${meta.score})`],
          });
          added += 1;
        }
      }
    } catch {}
  }

  const finishedAt=Date.now();
  finalRows=finalRows.filter(row=>plan.eligibleAt(row,finishedAt));
  const seeds=new Set(finalRows.filter(row=>!row.assocHop).map(row=>row.id));
  finalRows=finalRows.filter(row=>!row.assocHop || seeds.has(row.assocOf));
  if (logRecall && cleanQuery) {
    appendRecallLog(db, { whereKey, query: cleanQuery, hits: finalRows, shownIds: finalRows.map((r) => r.id) });
  }
  if (touch && finalRows.length > 0) {
    touchMemories(finalRows.map((r) => r.id), {
      incomingText: cleanQuery,
      semanticIds: finalRows.filter(r=>!r.assocHop && r._vecSim>=Math.max(0.68,minSimilarity)).map(r=>r.id),
      assocHits: finalRows.filter((r) => r.assocHop && r.assocOf).map((r) => ({ via: r.assocOf, id: r.id })),
    });
  }
  return finalRows;
}

}

function document(row,dated,ctx={}) {
  return formatBoundMemoryDoc(row,{...ctx,dated:Boolean(dated)});
}

function identity(uid,pool,rosterNames,extra="",identityMap=null) {
  const seen=new Set();
  const ordered=[];
  const add=(raw,{keepLabel=false}={})=>{
    const clean=cleanField(raw,keepLabel?48:32);
    if (!clean || hasSensitiveSecret(clean)) return;
    const base=keepLabel ? clean.replace(/\(\d{5,15}\)$/,"") : clean;
    const key=foldIdentityName(base);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(clean);
  };
  const live=identityMap?.get(String(uid));
  const roster=rosterNames.get(uid)||[];
  const stored=[...pool.values()].filter(r=>r._target===uid);
  // Live session identity ALWAYS takes priority over historical stored snapshots.
  if (live?.label) add(live.label,{keepLabel:true});
  add(extra);
  for (const name of (live?.otherNames || [])) add(name);
  for (const name of roster) add(name);
  // Historical stored names are demoted to bounded aliases only.
  for (const r of stored) {
    const past=cleanIdentityText(r.about_name || r.subject || "",32);
    if (past) add(past);
  }
  const [name,...aliases]=ordered;
  return cleanField(aliases.length?name+" (别名: "+aliases.slice(0,4).join("、")+")":name);
}

async function verifyPool({analysis,db,plan,win,recentUpdates,scopes,excludeSet,noMemSet,similarities,fused,columns,enrichMemoryRow,now,focusIds,followUpFocus=false,speakerId,speakerName,rosterNames,identityMap=null,people=null,kwRows}) {
  const query=cleanField(analysis.text,300);
  const named=new Set(fused.filter(r=>r._named && r._target).map(r=>r._target));
  const sessionConflictsFor=sessionConflicts(people,identityMap,rosterNames);
  const explicitlyMentioned=new Set(fused.filter(r=>{
    if (!r._mentioned || !r._target) return false;
    const uid=String(r._target);
    const conflicts=sessionConflictsFor(uid);
    const cands=[
      ...(identityMap?.get(uid)?.allNames||[]),
      ...(rosterNames?.get(uid)||[]),
      r.about_name,
      r.subject,
    ].filter(Boolean);
    return cands.some(n=>{
      const f=foldIdentityName(n);
      if (!f || /^\d{5,15}$/.test(f) || conflicts.has(f)) return false;
      return matchesIdentityLiteral(query,f,{allowSingleChar:false});
    });
  }).map(r=>r._target));
  const validSpeaker=speakerId && !excludeSet.has(String(speakerId)) && !noMemSet.has(String(speakerId))
    ? String(speakerId) : "";
  const focus=focusIds.length?new Set(focusIds.map(String)):named.size?named:new Set(plan.users);
  if (!focus.size && validSpeaker) focus.add(validSpeaker);
  const focused=focus.size>0 && focus.size<=2;
  const includeSpeaker=Boolean(validSpeaker && !focus.has(validSpeaker) && focus.size<=1);
  const poolIds=new Set(focus);
  if (includeSpeaker) poolIds.add(validSpeaker);
  const pool=new Map();
  for (const row of fused) {
    if (focused && row._target && !poolIds.has(row._target)) continue;
    if (plan.eligible(row)) pool.set(row.id,row);
  }
  if (focused) {
    const stmt=db.prepare("SELECT "+columns+" FROM accessible_facts WHERE scope IN ("+scopes.map(()=>"?")+
      ") AND about_qq IN ("+[...focus].map(()=>"?")+") AND obsolete=0 AND status='fact' "+
      "AND superseded_by=0 AND coalesce(compressed_into,0)=0");
    for (const row of stmt.iterate(...scopes,...focus)) {
      if (pool.has(row.id) || !plan.eligible(row)) continue;
      const sig=plan.signals(row);
      pool.set(row.id,{...enrichMemoryRow(row,now),_target:sig.target,_named:sig.named,_mentioned:sig.mentioned,_focused:sig.focused,_why:["focus"]});
    }
  }
  if (includeSpeaker) {
    const spStmt=db.prepare("SELECT "+columns+" FROM accessible_facts WHERE scope IN ("+scopes.map(()=>"?")+
      ") AND about_qq=? AND obsolete=0 AND status='fact' "+
      "AND superseded_by=0 AND coalesce(compressed_into,0)=0 ORDER BY last_accessed_at DESC,id DESC LIMIT 48");
    for (const row of spStmt.iterate(...scopes,validSpeaker)) {
      if (pool.has(row.id) || !plan.eligible(row)) continue;
      const sig=plan.signals(row);
      pool.set(row.id,{...enrichMemoryRow(row,now),_target:sig.target,_named:sig.named,_mentioned:sig.mentioned,_focused:sig.focused,_why:["speaker"]});
    }
  }
  const ranks=new Map(kwRows.filter(r=>r._bm25>0).map((r,i)=>[r.id,i]));
  const hasDense=[...pool.values()].some(r=>(similarities?.get(r.id)??r._vecSim??0)>0);
  const cap=focused && !hasDense?24:12;
  const docCtx={identityMap,rosterNames,people,forceLabel:focus.size>1,speakerId,speakerName};
  const focusAll=[...poolIds].flatMap(uid=>[...(identityMap?.get(uid)?.allNames||[]),...(rosterNames?.get(uid)||[])]);
  const allCandidates=[...pool.values()].map(row=>{
    const sim=similarities?.get(row.id)??row._vecSim??0;
    const extraNames=[...(identityMap?.get(row._target)?.allNames||[]),...(rosterNames?.get(row._target)||[])];
    const rowConflicts=row._target?sessionConflictsFor(row._target):null;
    const overlap=lexicalOverlap(query,row,extraNames,focusAll,rowConflicts);
    const lexical=overlap>0, strictLexical=overlap===2;
    const bonus=ranks.has(row.id)?1.2/(1+ranks.get(row.id)*0.25):0;
    const focusBonus=focus.has(row._target)?0.5:0;
    const rank=sim*3+bonus+focusBonus+(lexical?0.6:0)+(row.tier===0?0.1:0)+row.importance*0.02;
    const doc=document(row,win || recentUpdates,docCtx);
    return {row,doc,sim,lexical,strictLexical,rank,...prepareDocument(doc.text)};
  }).filter(c=>c.text && !c.truncated).sort((a,b)=>b.rank-a.rank);
  let candidates;
  if (includeSpeaker && allCandidates.length>cap) {
    const speakerCands=allCandidates.filter(c=>c.row._target===validSpeaker);
    const speakerReserve=Math.min(speakerCands.length,Math.max(2,Math.floor(cap/4)));
    const focusReserve=Math.max(1,cap-speakerReserve);
    const reservedFocus=allCandidates.filter(c=>focus.has(c.row._target)).slice(0,focusReserve);
    const reservedSpeaker=speakerCands.slice(0,speakerReserve);
    const taken=new Set([...reservedFocus,...reservedSpeaker].map(c=>c.row.id));
    const rest=allCandidates.filter(c=>!taken.has(c.row.id)).slice(0,Math.max(0,cap-taken.size));
    candidates=[...reservedFocus,...reservedSpeaker,...rest].sort((a,b)=>b.rank-a.rank);
  } else {
    candidates=allCandidates.slice(0,cap);
  }
  if (!candidates.length) return [];
  const subject=focus.size===1?identity([...focus][0],pool,rosterNames,"",identityMap):"";
  // Track genuine per-UID explicit targeting separately from `focusSet`-derived `_named`
  // so historical follow-up focus (`followUpFocus=true`) can never upgrade itself to explicit.
  const explicitTargets=new Set([
    ...(!followUpFocus ? focusIds.map(String) : []),
    ...explicitlyMentioned,
  ]);
  const explicitFocus=explicitTargets.size>0;
  const canVerify=typeof verifier.verifierRequired==="function"?verifier.verifierRequired():typeof verifier.verifyLocalDocuments==="function";
  // Supply the bound grammatical referent to the cross-encoder ONLY for an explicit or
  // third-person referenced target — never prepend the speaker's own name on unaddressed chat,
  // and never duplicate `name(QQ)：` when the query already mentions the target cleanly
  // (using shared NFKC folding, Unicode codepoint lengths, ASCII word boundaries,
  // strict 1-char boundaries, and cross-UID alias collision exclusion).
  const focusUid=focus.size===1?[...focus][0]:"";
  const name=subject.split(" (别名: ")[0];
  const qqSuffix=focusUid?"("+focusUid+")":"";
  const hasFullUidTag=Boolean(qqSuffix && name.endsWith(qqSuffix));
  const baseName=hasFullUidTag?name.slice(0,-qqSuffix.length).trim():name.trim();
  const focusConflicts=focusUid?sessionConflictsFor(focusUid):new Set();
  const focusKnownNames=focusUid?[...new Set([
    baseName,
    ...(identityMap?.get(focusUid)?.allNames||[]),
    ...(rosterNames?.get(focusUid)||[]),
  ].filter(Boolean))]:[];
  const queryMentionsTarget=Boolean(
    focusUid && (
      (hasFullUidTag && matchesIdentityLiteral(query,name,{allowSingleChar:false}))
      || focusKnownNames.some(cand=>{
        const norm=foldIdentityName(cand);
        if (!norm || /^\d{5,15}$/.test(norm) || focusConflicts.has(norm)) return false;
        if ([...norm].length===1) {
          return explicitTargets.has(focusUid) && matchesIdentityLiteral(query,norm,{allowSingleChar:true,requireBoundary:true});
        }
        return matchesIdentityLiteral(query,norm,{allowSingleChar:false});
      })
    )
  );
  const foldedBase=foldIdentityName(baseName);
  const pairPrefix=baseName && foldedBase && !QQ_ID_RE.test(foldedBase) && !focusConflicts.has(foldedBase)?baseName:"";
  const queryMentionsCanonical=Boolean(
    focusUid && (
      (hasFullUidTag && matchesIdentityLiteral(query,name,{allowSingleChar:false}))
      || (pairPrefix && ([...foldedBase].length===1
        ? explicitTargets.has(focusUid) && matchesIdentityLiteral(query,foldedBase,{allowSingleChar:true,requireBoundary:true})
        : matchesIdentityLiteral(query,foldedBase,{allowSingleChar:false})))
    )
  );
  // When a uniquely bound target is referenced via a non-colliding alias rather than its canonical
  // document label, unify the alias to canonical `pairPrefix` for Stage-1 cross-encoder scoring only
  // (raw `query` stays untouched for Stage-2 Qwen3-4B verification).
  const referencedTarget=focus.size===1 && focusUid!==validSpeaker;
  const isWordAscii=ch=>{
    if (!ch) return false;
    const c=ch.charCodeAt(0);
    return (c>=48 && c<=57) || (c>=65 && c<=90) || (c>=97 && c<=122) || c===95;
  };
  const isSingleCharBound=(ch,isAscii)=>!ch || (!isAscii && isWordAscii(ch)) || (ch.trim()==="" || (ch.toLowerCase()===ch.toUpperCase() && !isWordAscii(ch) && ch.codePointAt(0)<0x3400));
  let rerankQuery=query;
  if (pairPrefix && queryMentionsTarget && !queryMentionsCanonical && (explicitFocus || referencedTarget)) {
    const aliasCands=focusKnownNames
      .filter(cand=>{
        const norm=foldIdentityName(cand);
        return norm && norm!==foldedBase && !QQ_ID_RE.test(norm) && !focusConflicts.has(norm);
      })
      .sort((a,b)=>b.length-a.length);
    for (const cand of aliasCands) {
      const norm=foldIdentityName(cand);
      const isSingle=[...norm].length===1;
      if (isSingle && (!explicitTargets.has(focusUid) || !matchesIdentityLiteral(rerankQuery,norm,{allowSingleChar:true,requireBoundary:true}))) continue;
      if (!isSingle && !matchesIdentityLiteral(rerankQuery,norm,{allowSingleChar:false})) continue;
      const isAscii=[...norm].every(isWordAscii);
      const lower=rerankQuery.toLowerCase();
      let out="",pos=0;
      for (let idx=lower.indexOf(norm,pos);idx>=0;idx=lower.indexOf(norm,pos)) {
        const left=rerankQuery[idx-1]||"",right=rerankQuery[idx+cand.length]||"";
        const ok=isSingle
          ? (isSingleCharBound(left,isAscii) && isSingleCharBound(right,isAscii))
          : (!isAscii || (!isWordAscii(left) && !isWordAscii(right)));
        out+=ok?rerankQuery.slice(pos,idx)+pairPrefix:rerankQuery.slice(pos,idx+cand.length);
        pos=idx+cand.length;
      }
      rerankQuery=out+rerankQuery.slice(pos);
    }
  }
  const pairQuery=pairPrefix && (explicitFocus || referencedTarget) && !queryMentionsTarget?pairPrefix+"："+query:rerankQuery;
  const scores=await rerankLocalPairs(cleanField(pairQuery,200),candidates.map(c=>c.text),{maxLen:192});
  // Per-target UID evidence floor: track which individual target UID(s) have genuine dense or
  // multi-term lexical evidence, so two targets never share a relaxed floor and brief 1-2 term
  // greetings (e.g. "小明早安", "小明和青梨早安") never lower the floor below 0.
  const focusAllNames=[...focus].flatMap(uid=>[
    ...(identityMap?.get(uid)?.allNames||[]),
    ...(rosterNames?.get(uid)||[]),
    ...[...pool.values()].filter(r=>r._target===uid).flatMap(r=>[r.about_name,r.subject]),
  ]);
  const qTopicTerms=extractContentTermsExcludingNames(query,focusAllNames);
  const isExplicitQuestion=/[?？]/u.test(query);
  // Structural floor unified with relation screening:
  // - Live BGE positive scores (`logit >= 0`) pass natively for ALL statements & questions.
  // - Non-question statements NEVER override a negative BGE verdict or call Qwen when BGE is
  //   offline, guaranteeing 0 extra Qwen calls on ordinary greetings/blessings of any length.
  // - Explicit questions (`?`/`？`) may use per-UID signal or high dense similarity (>=0.68),
  //   except historical follow-ups (`followUpFocus && !explicitTargets.has(uid)`), which ALWAYS
  //   require strict multi-term lexical grounding (`qTopicTerms.size >= 4`) before dense/floor bypass.
  const isHistoricalFollowUp=(uid)=>followUpFocus && !explicitTargets.has(uid);
  const hasTargetSignal=(c)=>{
    if (!isExplicitQuestion) return false;
    if (isHistoricalFollowUp(c.row._target)) return c.strictLexical && qTopicTerms.size>=4;
    return c.sim>=0.68 || (c.lexical && qTopicTerms.size>=3);
  };
  const signalTargets=new Set();
  if (focused && canVerify && isExplicitQuestion && (explicitFocus || referencedTarget) && qTopicTerms.size>=3) {
    for (const c of candidates) {
      if (!focus.has(c.row._target)) continue;
      if (hasTargetSignal(c)) signalTargets.add(c.row._target);
    }
  }
  const candidateFloor=(c)=>{
    if (!focused || !canVerify || !isExplicitQuestion || !focus.has(c.row._target)) return 0;
    if (isHistoricalFollowUp(c.row._target)) {
      return signalTargets.has(c.row._target) && c.strictLexical && qTopicTerms.size>=4 ? -2.5 : 0;
    }
    if ((explicitTargets.has(c.row._target) || referencedTarget) && c.sim>=0.68) return -2.5;
    if (!signalTargets.has(c.row._target)) return 0;
    if (qTopicTerms.size>=4) return -2.5;
    if (qTopicTerms.size>=3 && c.lexical) return -2.5;
    return 0;
  };
  let top;
  if (scores) {
    top=candidates.map((c,i)=>({...c,logit:scores[i],score:scores[i]+c.sim}))
      .filter(c=>c.logit>=candidateFloor(c)).sort((a,b)=>b.score-a.score).slice(0,6);
  } else {
    // When Stage 1 reranker is unavailable, enforce the exact same fail-closed offline gate
    // as intent.mjs and context-prompt.mjs: require BOTH explicit question punctuation (`?`/`？`)
    // AND a strong explicit (non-follow-up) target with >=2 topic terms. Never escalate
    // unaddressed questions (even at sim >= 0.68) or historical follow-ups to Qwen3-4B offline.
    const grounded=isExplicitQuestion
      ? candidates.filter(c=>explicitTargets.has(c.row._target) && focus.has(c.row._target) && qTopicTerms.size>=2)
      : [];
    top=grounded.slice(0,6).map(c=>({...c,score:c.rank}));
  }
  if (!top.length) return [];
  const speaker=validSpeaker?identity(validSpeaker,pool,rosterNames,speakerName,identityMap):"";
  const expectedLabel=focusUid && hasFullUidTag?name:"";
  const plainDatePrefixRe=/^\[\d{4}-\d{2}-\d{2}\] $/;
  const sameOwner=Boolean(
    focusUid && expectedLabel && !win && !followUpFocus && top.length>=3
    && top.every(c=>
      String(c.row._target||"")===focusUid
      && String(c.row.about_qq||"")===focusUid
      && c.row.memory_scope!=="group"
      && String(c.doc?.uid||"")===focusUid
      && c.doc?.identityLabel===expectedLabel
      && (!c.doc?.datePrefix || plainDatePrefixRe.test(c.doc.datePrefix))
      && Boolean(c.doc?.body)
      && !plainDatePrefixRe.test(c.doc.body.slice(0,13))
      && !c.doc.body.startsWith(expectedLabel+"：")
      && !c.doc.body.startsWith(expectedLabel+":")
      && !c.truncated
    )
  );
  const ids=await verifier.verifyLocalDocuments(query,top.map(c=>c.text),speaker,subject,recentUpdates,sameOwner?{sameOwner:true}:undefined);
  if (recentUpdates && ids===null) return [];
  if (!scores && ids===null) return null;
  const selected=ids===null?top.filter(c=>c.logit>=2.5 && (c.lexical || c.sim>=0.68)).slice(0,2)
    :ids.map(n=>top[n-1]);
  return selected.map(({row,doc,logit,sim,score,text,truncated})=>({...row,
    _verifiedText:ids===null?undefined:text,
    _verifiedBody:ids===null?undefined:cleanField(doc.body,360),
    _verifiedIdentity:ids===null?undefined:doc.identityLabel,
    _verifiedDatePrefix:ids===null?undefined:doc.datePrefix,
    _completeEvidence:ids!==null && !truncated,
    _historical:Boolean(win && ids!==null),_semanticMatch:true,_verified:ids!==null,
    _rerank:logit,_score:score,_vecSim:sim,_why:[...row._why,...(scores?["rerank("+logit.toFixed(2)+")"]:[]),ids===null?"fallback":"verified"]}));
}

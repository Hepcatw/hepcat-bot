// Per-chat reset barrier. Automatic rotation and /reset share the gateway's
// queue, not a second transport, conversation, or memory database.
import { loadConfig } from "../../../shared/config.mjs";
import {
  captureChatResetPoint, deleteChatSession, getChatResetBoundary, getChatRevision, getChatSession,
} from "../../../shared/memory.mjs";
import { flushRotationMemory } from "../../../shared/rotation-memory.mjs";

const ordinary = /^(?:group|private):\d{5,15}$/;

// Keep only row IDs from successful turns in this process. A cold replay may
// contain past sessions, so the first inbound batch defines the lower bound.
export function rememberLiveTurn(sessions, key, id, {
  cfg, client, model, revision, batchItems, evidenceLogIds, eligible,
}) {
  const prior = sessions.get(key);
  if (prior?.timer) clearTimeout(prior.timer);
  const bot = String(cfg.botQQ || "");
  const continuing = prior?.id === id && prior.bot === bot && prior.client === client && prior.proc === client?.proc;
  const live = { id, bot, client, proc:client?.proc, model, revision,
    firstLogId: continuing ? prior.firstLogId : 0,
    evidenceIds: continuing ? prior.evidenceIds : new Set() };
  sessions.set(key,live);
  if (!eligible || !ordinary.test(key) || !client || !bot || cfg.paused || cfg.dryRun
      || cfg.memoryDistillEnabled === false) return null;
  const ids = (batchItems || []).map(m=>Number(m.logId)).filter(id=>id>0);
  if (!ids.length) return null;
  live.firstLogId ||= Math.min(...ids);
  const last = Math.max(...ids);
  // The batch sets bounds only. Seen IDs can include partial text, stale
  // rows and intentionally omitted material, none of which is complete evidence.
  for (const lid of evidenceLogIds || []) if (lid >= live.firstLogId && lid <= last) live.evidenceIds.add(lid);
  // Same bound as the rotation ledger scan.
  while (live.evidenceIds.size > 1000) live.evidenceIds.delete(live.evidenceIds.values().next().value);
  return live;
}

export function createSessionReset({
  liveChatSessions, activeChatRuns, getChatGen, enqueueChat, abortChatInFlight,
  cancelActiveChatTurn, cleanupOldConversation, validateLive, openai, log,
}) {
  const pending = new Map();

  // If /reset arrives while a rotation owns the old conversation, allow only
  // its memory pass to finish. The rest of that chat turn stays cancelled.
  async function rotate(options) {
    const {chatKey,existing,isAborted} = options;
    const run = activeChatRuns.get(chatKey);
    if (!run || run.aborted) return {skipped:"inactive"};
    const phase = {id:existing.conversationId, generation:getChatGen(chatKey), result:null};
    run.rotation = phase;
    try {
      phase.result = await flushRotationMemory({...options,
        isAborted: () => !!run.aborted || getChatGen(chatKey) !== phase.generation || !!isAborted?.(),
      });
      return phase.result;
    } finally {
      delete run.rotation;
    }
  }

  function resetChatSession(chatKey, cfg, clearBuffers) {
    const bot = String(cfg.botQQ || "");
    const key = bot + "/" + chatKey;
    if (pending.has(key)) return pending.get(key);
    const existing = getChatSession(chatKey);
    const id = existing?.conversationId;
    const live = liveChatSessions.get(chatKey);
    const point = captureChatResetPoint(chatKey);
    const run = activeChatRuns.get(chatKey);
    const joining = id && !run?.aborted && run?.rotation?.id === id ? run.rotation : null;
    if (live?.timer) clearTimeout(live.timer);
    clearBuffers();
    if (run && !joining) cancelActiveChatTurn(chatKey,"reset");
    abortChatInFlight(chatKey,joining);
    const generation = getChatGen(chatKey);
    if (joining) joining.generation = generation;

    const sameAccount = () => String(loadConfig().botQQ || "") === bot;
    function finish(result) {
      const end = getChatSession(chatKey);
      const newer = getChatResetBoundary(chatKey);
      // A finished idle pass may already have retired the ID. Never delete
      // a replacement or move another reset's replay boundary backwards.
      if (!sameAccount() || newer?.reset_after > point.afterId || newer?.reset_at > point.at
          || (end && (end.conversationId !== id || end.turnCount !== existing?.turnCount
            || end.lastActiveAt !== existing?.lastActiveAt))) return {changed:true};
      const deleted = deleteChatSession(chatKey,point);
      if (liveChatSessions.get(chatKey) === live) liveChatSessions.delete(chatKey);
      if (id && ((end?.conversationId && deleted) || (joining && !end))) {
        cleanupOldConversation(id).catch(()=>{});
      }
      return {hadSession:!!id, result, joined:!!joining};
    }

    // Preserve immediate reset for work, empty/cold or disabled sessions.
    // In particular, never wait for a long-running owner tool to finish.
    if (!joining && (!id || !existing.turnCount || !ordinary.test(chatKey)
        || !live || live.id !== id || live.bot !== bot || !live.evidenceIds.size
        || cfg.paused || cfg.dryRun || cfg.memoryDistillEnabled === false)) {
      return finish();
    }

    const job = enqueueChat(chatKey, async () => {
      const resetRun = activeChatRuns.get(chatKey);
      const current = getChatSession(chatKey);
      if (!sameAccount() || (current && current.conversationId !== id)) return {changed:true};
      let result = joining?.result;
      try {
        const currentCfg = loadConfig();
        if (!joining && current?.turnCount && live.revision === getChatRevision(chatKey)
            && validateLive(chatKey,current,live,currentCfg)) {
          const cancelled = () => !!resetRun.aborted || getChatGen(chatKey) !== generation
            || liveChatSessions.get(chatKey) !== live || !sameAccount();
          result = await flushRotationMemory({
            chatKey, existing:current, cfg:currentCfg, client:live.client, model:live.model, openai,
            reason:chatKey.startsWith("group:") ? "group_manual_reset" : "private_manual_reset",
            evidenceIds:live.evidenceIds, isAborted:cancelled, log,
            onRequest:() => { resetRun.convId = id; },
          });
        }
      } catch {
        log("Manual reset memory deferred for "+chatKey);
        result = {skipped:"failed"};
      }
      return finish(result);
    });
    pending.set(key,job);
    job.finally(()=>{ if (pending.get(key) === job) pending.delete(key); }).catch(()=>{});
    return job;
  }

  return {rotate, resetChatSession};
}

export function resetNotice(chatKey,{hadSession,changed,result,joined}) {
  if (changed) return "账号或会话已变化，未重置新的会话。";
  if (!hadSession) return "当前会话已为空，已清除短期上下文。长期记忆保留，没有重复整理。";
  const base = "已重置当前会话（"+chatKey+"），下一条消息会开启全新对话。";
  if (["no_new_facts","no_evidence","up_to_date","empty"].includes(result?.skipped))
    return base+"没有需要整理的新事实，长期记忆保留。";
  if (result?.skipped === "daily_budget") return base+"今日整理额度已用完，长期记忆保留。";
  if (["failed","timeout","superseded","evidence_changed"].includes(result?.skipped))
    return base+"本次整理未完成，已保存的长期记忆保留。";
  if (result && !result.skipped && result.processed > 0) {
    const n = Number(result.saved || 0) + Number(result.updated || 0);
    return base+(joined ? "已沿用本轮自动整理结果。" : "")+(n ? "已写入或更新 "+n+" 条长期记忆。" : "整理后没有新增或更改长期记忆。");
  }
  return base+"长期记忆保留。";
}

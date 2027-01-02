import { estimateTokensRough, getActiveBotId, recordTokenUsage } from "../../../shared/memory.mjs";

// The worker's selector is stateful during creation as well as prompting.
// One gate covers a disposable session from creation through cleanup.
// Independent clients never wait on each other's queues.
const queues = new WeakMap();
const activeShadows = new WeakMap();

function markUnsentError(err) {
  if (err && typeof err === "object") {
    try {
      err.requestSent = false;
      return err;
    } catch {}
  }
  const wrapped = new Error(err instanceof Error ? err.message : String(err || "session_create_failed"));
  wrapped.requestSent = false;
  wrapped.cause = err;
  return wrapped;
}

export async function runBackgroundPrompt(client, task, {
  skipBusy=false, sessionOptions=null, cleanupOldConversation, isAborted, shadowCancelGraceMs = 3000,
}={}) {
  const cancelled = () => ({aborted:true,requestSent:false});
  if (!skipBusy) {
    const activeShadow = activeShadows.get(client);
    if (activeShadow) {
      activeShadow.cancelled = true;
      activeShadow.cancel(shadowCancelGraceMs);
    }
  }
  const previous = queues.get(client);
  if (previous && skipBusy) return cancelled();
  let release, sid;
  const gate = new Promise(resolve=>{release=resolve;});
  queues.set(client,gate);
  let resolvePreemptGrace = null;
  let preemptGraceTimer = null;
  let workerRecycled = false;
  const preemptGracePromise = skipBusy ? new Promise((resolve) => { resolvePreemptGrace = resolve; }) : null;
  const defaultGraceMs = Math.max(10, Number(shadowCancelGraceMs) || 3000);
  const recycleWorkerOnce = (sidToCancel) => {
    if (workerRecycled) return;
    workerRecycled = true;
    if (sidToCancel) {
      try { client.cancelTurn?.(sidToCancel); } catch {}
    }
    try { client._cleanupProc?.(); } catch {}
  };
  const shadowState = skipBusy ? {
    sid: null,
    phase: "queued",
    cancelled: false,
    preemptedByTimeout: false,
    cancelHooks: new Set(),
    cancel(graceOverrideMs) {
      this.cancelled = true;
      if (this.sid) {
        try { client.cancelTurn?.(this.sid); } catch {}
      }
      for (const hook of this.cancelHooks) {
        try { hook(); } catch {}
      }
      this.cancelHooks.clear();
      // R18-5 / R19-3: Bound formal task wait across createSession, prompt, AND cleanup!
      if (!preemptGraceTimer && resolvePreemptGrace) {
        const ms = Math.max(10, Number(graceOverrideMs) || defaultGraceMs);
        preemptGraceTimer = setTimeout(() => {
          preemptGraceTimer = null;
          this.preemptedByTimeout = true;
          // Recycle an unresponsive stateful ACP worker BEFORE releasing queue so a late
          // create/prompt/close can NEVER collide with formal work on the same selector.
          recycleWorkerOnce(this.sid);
          resolvePreemptGrace({ aborted: true, preempted: true, requestSent: this.phase === "prompting" });
        }, ms);
        preemptGraceTimer.unref?.();
      }
    },
  } : null;
  if (shadowState) activeShadows.set(client, shadowState);
  const effectiveIsAborted = shadowState
    ? () => Boolean(shadowState.cancelled || isAborted?.())
    : isAborted;
  const taskCtx = {
    isAborted: effectiveIsAborted,
    setSid(nextSid) {
      if (!shadowState || !nextSid) return;
      shadowState.sid = nextSid;
      if (shadowState.cancelled) {
        try { client.cancelTurn?.(nextSid); } catch {}
      }
    },
    onCancel(hook) {
      if (!shadowState || typeof hook !== "function") return () => {};
      if (shadowState.cancelled) {
        try { hook(); } catch {}
        return () => {};
      }
      shadowState.cancelHooks.add(hook);
      return () => shadowState.cancelHooks.delete(hook);
    },
  };
  let deferredCleanupSid = null;
  try {
    if (previous) await previous;
    if (client.closed || effectiveIsAborted?.()) return cancelled();
    if (sessionOptions) {
      if (shadowState && preemptGracePromise) {
        shadowState.phase = "creating";
        const createP = Promise.resolve()
          .then(() => client.createSession(sessionOptions))
          .then(
            (value) => ({ ok: true, value }),
            (error) => ({ ok: false, error }),
          );
        const created = await Promise.race([
          createP,
          preemptGracePromise.then(() => ({ ok: false, preempted: true })),
        ]);
        if (created.preempted || shadowState.preemptedByTimeout || (!created.ok && shadowState.cancelled)) {
          // R19-3 / R20-2: Preempted or cancelled before prompt() ever ran -> requestSent MUST remain false!
          // If createSession resolves later, clean up the orphaned conversation off-queue.
          createP.then((r) => {
            if (r?.ok && r.value && typeof cleanupOldConversation === "function") {
              Promise.resolve().then(() => cleanupOldConversation(r.value, { skipCloseSession: true })).catch(() => {});
            }
          });
          return { aborted: true, preempted: true, requestSent: false };
        }
        if (!created.ok) throw markUnsentError(created.error);
        sid = created.value;
      } else {
        try {
          sid = await client.createSession(sessionOptions);
        } catch (err) {
          throw markUnsentError(err);
        }
      }
      if (shadowState && sid) shadowState.sid = sid;
      if (!sid || client.closed || effectiveIsAborted?.()) {
        if (shadowState?.cancelled && sid) {
          try { client.cancelTurn?.(sid); } catch {}
        }
        return cancelled();
      }
    }
    if (shadowState && preemptGracePromise) {
      if (effectiveIsAborted?.()) return cancelled();
      shadowState.phase = "prompting";
      const taskP = Promise.resolve()
        .then(() => task(sid, taskCtx))
        .then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        );
      const raced = await Promise.race([
        taskP,
        preemptGracePromise.then(() => ({ ok: false, preempted: true })),
      ]);
      if (raced.preempted || shadowState.preemptedByTimeout) {
        return { aborted: true, preempted: true, requestSent: true };
      }
      if (!raced.ok) throw raced.error;
      return raced.value;
    }
    return await task(sid, taskCtx);
  } finally {
    try {
      if (sid) {
        if (shadowState && preemptGracePromise) {
          shadowState.phase = "cleaning";
          // P1-3: Inside the worker gate, ONLY close the in-process ACP session (under bounded grace);
          // ALWAYS defer external HTTP/FS cleanupOldConversation off-queue with skipCloseSession:true
          // so slow external cleanup never triggers false worker kills or races against formal tasks!
          if (!shadowState.preemptedByTimeout && typeof client.closeSession === "function") {
            const closeP = Promise.resolve().then(() => client.closeSession(sid)).catch(() => {});
            await Promise.race([closeP, preemptGracePromise]);
          }
          if (typeof cleanupOldConversation === "function") deferredCleanupSid = sid;
        } else {
          if (typeof client.closeSession === "function") {
            try { await client.closeSession(sid); } catch {}
          }
          if (typeof cleanupOldConversation === "function") {
            await cleanupOldConversation(sid, { skipCloseSession: true });
          }
        }
      }
    } catch {} finally {
      if (preemptGraceTimer) {
        clearTimeout(preemptGraceTimer);
        preemptGraceTimer = null;
      }
      if (shadowState && activeShadows.get(client) === shadowState) {
        activeShadows.delete(client);
      }
      if (queues.get(client)===gate) queues.delete(client);
      release();
      if (deferredCleanupSid && typeof cleanupOldConversation === "function") {
        Promise.resolve().then(() => cleanupOldConversation(deferredCleanupSid, { skipCloseSession: true })).catch(() => {});
      }
    }
  }
}

// Measure the request at the point it returns, before callers decide to retry
// a transient response with the configured fallback model.
export async function backgroundPrompt(client, sessionId, text, {
  cfg, botId = undefined, model, timeoutMs, source, chatKey = "global", isAborted, sessionOptions, cleanupOldConversation, skipBusy = false, shadowCancelGraceMs = 3000,
}) {
  // R18-4: Freeze initiating account identity BEFORE the async request starts so a mid-flight
  // account switch never attributes provider token usage to the newly active account!
  let requestBotId = botId !== undefined ? String(botId || "").trim() : String(cfg?.botQQ || "").trim();
  if (!requestBotId && botId === undefined) {
    try { requestBotId = String(getActiveBotId() || "").trim(); } catch { requestBotId = ""; }
  }
  let started, elapsed;
  let reply;
  try {
    reply = await runBackgroundPrompt(client, async (sid, ctx) => {
      const promptAbort = ctx?.isAborted || isAborted;
      const targetSid = sid ?? sessionId;
      if (targetSid) ctx?.setSid?.(targetSid);
      if (promptAbort?.()) return { aborted: true, requestSent: false };
      started = Date.now();
      const response = await client.prompt(targetSid, text, { timeoutMs, model, isBackground: true, isAborted: promptAbort });
      elapsed = Date.now()-started;
      return response;
    }, { sessionOptions, cleanupOldConversation, isAborted, skipBusy, shadowCancelGraceMs });
  } catch (err) {
    if (!started) throw markUnsentError(err);
    throw err;
  }
  const usage = reply?.usage;
  const estimated = !(usage && usage.totalTokens > 0);
  if (reply?.requestSent !== false && (!estimated || (reply && !reply.aborted && !reply.timedOut && !reply.modelSwitchFailed))) {
    const tokens = estimated
      ? { inputTokens:estimateTokensRough(text), outputTokens:estimateTokensRough(reply.text || "") }
      : usage;
    recordTokenUsage({
      ...tokens, estimated, source, chatKey:chatKey || "global",
      botId: requestBotId,
      model:reply.effectiveModel || (reply.modelSwitchFailed ? "unknown" : model || "unknown"),
      backend:"acp",
      webSearchCalls:reply.webSearchCalls ?? usage?.webSearchCalls ?? 0,
      durationMs:Number(reply.durationMs) || elapsed || 0,
    });
  }
  return reply;
}

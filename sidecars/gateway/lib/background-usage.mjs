import { estimateTokensRough, recordTokenUsage } from "../../../shared/memory.mjs";

// The worker's selector is stateful during creation as well as prompting.
// One gate covers a disposable session from creation through cleanup.
// Independent clients never wait on each other's queues.
const queues = new WeakMap();
export async function runBackgroundPrompt(client, task, {
  skipBusy=false, sessionOptions=null, cleanupOldConversation, isAborted,
}={}) {
  const previous = queues.get(client);
  const cancelled = () => ({aborted:true,requestSent:false});
  if (previous && skipBusy) return cancelled();
  let release, sid;
  const gate = new Promise(resolve=>{release=resolve;});
  queues.set(client,gate);
  try {
    if (previous) await previous;
    if (client.closed || isAborted?.()) return cancelled();
    if (sessionOptions) {
      sid = await client.createSession(sessionOptions);
      if (!sid || client.closed || isAborted?.()) return cancelled();
    }
    return await task(sid);
  } finally {
    if (sid) {
      try {
        if (typeof cleanupOldConversation === "function") await cleanupOldConversation(sid);
        else await client.closeSession?.(sid);
      } catch {}
    }
    if (queues.get(client)===gate) queues.delete(client);
    release();
  }
}

// Measure the request at the point it returns, before callers decide to retry
// a transient response with the configured fallback model.
export async function backgroundPrompt(client, sessionId, text, {
  cfg, model, timeoutMs, source, chatKey = "global", isAborted, sessionOptions, cleanupOldConversation,
}) {
  let started, elapsed;
  const reply = await runBackgroundPrompt(client,async sid=>{
    started = Date.now();
    const response = await client.prompt(sid ?? sessionId,text,{timeoutMs,model,isBackground:true,isAborted});
    elapsed = Date.now()-started;
    return response;
  },{sessionOptions,cleanupOldConversation,isAborted});
  const usage = reply?.usage;
  const estimated = !(usage && usage.totalTokens > 0);
  if (!estimated || (reply && !reply.aborted && !reply.timedOut && !reply.modelSwitchFailed)) {
    const tokens = estimated
      ? { inputTokens:estimateTokensRough(text), outputTokens:estimateTokensRough(reply.text || "") }
      : usage;
    recordTokenUsage({
      ...tokens, estimated, source, chatKey:chatKey || "global",
      model:reply.effectiveModel || (reply.modelSwitchFailed ? "unknown" : model || "unknown"),
      backend:"acp",
      webSearchCalls:reply.webSearchCalls ?? usage?.webSearchCalls ?? 0,
      durationMs:Number(reply.durationMs) || elapsed || 0,
    });
  }
  return reply;
}

import test from "node:test";
import assert from "node:assert/strict";
import {isolate,bot,config} from "./support/sandbox.mjs";

test("context size belongs to a committed session, independently of the billing ledger",async t=>{
  const {mem,db}=await isolate(t);
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {backgroundPrompt}=await import("../sidecars/gateway/lib/background-usage.mjs");
  const {evaluateSessionRotation}=await import("../sidecars/gateway/lib/session-rotation.mjs");
  const key="group:123456", idleMs=31*60_000, at=Date.now()-idleMs;
  const size=()=>mem.getLastChatContextTokens(key);
  const rotation=()=>evaluateSessionRotation({
    chatKey:key,existing:mem.getChatSession(key),idleMs,lastCtxTokens:size(),
    isOwnerPrivate:false,personaChanged:false,useAcp:true,cfg:loadConfig(),
  }).reason;
  mem.upsertChatSession(key,"primary","active",7,at);
  assert.equal(size(),0);
  assert.equal(mem.saveChatContextTokens(key,"primary",75000),true);
  mem.recordTokenUsage({ts:at,chatKey:key,backend:config.agentBackend,source:"chat",inputTokens:5000,cachedReadTokens:70000,outputTokens:10,totalTokens:75010});
  const usage={inputTokens:1200,outputTokens:2,totalTokens:1202};
  await backgroundPrompt({prompt:async()=>({usage,text:"{}"})},"worker","fixture",{
    cfg:loadConfig(),model:"offline",source:"memory_distill",chatKey:key,
  });
  for (const source of ["chime_in","media_tool","memory_distill"]) {
    mem.recordTokenUsage({...usage,chatKey:key,source});
  }
  assert.equal(size(),75000);
  assert.equal(rotation(),"group_idle_10m");
  assert.equal(mem.getTokenUsageStats().summary.measuredCalls,5);
  assert.equal(mem.saveChatContextTokens(key,"isolated",1200),false);
  mem.upsertChatSession(key,"primary","active",8,at);
  assert.equal(size(),75000);

  // Upgrade path. Pre-existing rows lack a session-scoped measurement.
  db.prepare("UPDATE chat_sessions SET context_tokens=NULL WHERE context_bot_id=? AND chat_key=?").run(bot,key);
  assert.equal(size(),75000);
  assert.equal(rotation(),"group_idle_10m");
  // Unattributed context_bot_id='' rows are isolated from active accounts.
  db.prepare("UPDATE chat_sessions SET context_bot_id='' WHERE context_bot_id=? AND chat_key=?").run(bot,key);
  assert.equal(size(),0);
  db.prepare("UPDATE chat_sessions SET context_bot_id=? WHERE context_bot_id='' AND chat_key=?").run(bot,key);
  mem.upsertChatSession(key,"next","active",0);
  assert.equal(size(),0);
  assert.equal(mem.saveChatContextTokens(key,"primary",100000),false);
  assert.ok(mem.saveChatContextTokens(key,"next",2300));
  assert.equal(size(),2300);
  saveConfig({...loadConfig(),botQQ:"10000007"});
  assert.equal(size(),0);
  assert.equal(mem.getChatSession(key),null);
  assert.equal(mem.saveChatContextTokens(key,"next",56000),false);
  saveConfig({...loadConfig(),botQQ:bot});
  assert.equal(size(),2300);
  mem.deleteChatSession(key);
  assert.equal(size(),0);
  assert.equal(mem.saveChatContextTokens(key,"next",2300),false);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import {stripAffinityTags, parseMemoryCommand} from "../shared/memory-v2-helpers.mjs";
import {evaluateSessionRotation, resolveChatIdleMs, chatIdleReason} from "../sidecars/gateway/lib/session-rotation.mjs";

const read = file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8").replace(/\r\n/g,"\n");
const src = read("sidecars/gateway/gateway.mjs");
function slice(code,start,end) {
  const i=code.indexOf(start), j=code.indexOf(end,i+start.length);
  assert.ok(i>=0 && j>i, start);
  return code.slice(i,j);
}
const stampCode = slice(src,"function computePersonaStamp(", "// One unref'ed alarm");
const dispatchCode = slice(src,"async function dispatchToAntigravity(", "async function replyCommandOutput(");
const parseCode = slice(read("shared/outbound.mjs"), "const INLINE_MEM_TIER_MAP", "export function checkTargetAllowed(");
const key = "private:owner:work";
const cfg = {botQQ:"bot",ownerQQ:"owner",botName:"助手"};
const persona = {id:"demo",body:"测试"};

test("work input bypasses natural memory commands but preserves explicit slash commands",async()=>{
  const log = [], commands = [], saves = [], queued = [];
  let work = true;
  const env = {
    selfId:"bot",loadConfig:()=>cfg,isDuplicateInboundMessage:()=>false,affinityEvidence:{incoming:()=>({})},
    getOwnerPrivateChatKey:()=>work ? key : "private:owner",
    extractEventTextAndMentions: evt=>({text:evt.text}),
    scheduleNextProactive(){},checkInboundSafety:()=>({blocked:false}),
    handleOwnerSlashCommand:async (evt,text)=>{if(text.startsWith("/")){commands.push(text);return true;}return false;},
    pendingStealStickers:new Map(),parseMemoryCommand,
    saveMemory:req=>saves.push(req),appendChatLog:row=>log.push(row),
    enqueuePrivateBufferedItem:(uid,data,cfg,chatKey)=>queued.push(chatKey)
  };
  vm.runInNewContext(slice(src,"async function handleOneBotEvent(", "const weeklyMemoryAuditor ="),env);
  const emit = text => env.handleOneBotEvent({post_type:"message",message_type:"private",user_id:"owner",text});
  const inFlight = emit("记住这条编译规则");
  work=false; // switch modes while the owner-command handler is awaiting
  await inFlight;
  work=true;
  await emit("忘掉刚才的缓存设置");
  await emit("不要记住我");
  await emit("/reset");
  await emit("/记忆");
  assert.deepEqual(commands, ["/reset","/记忆"]);
  assert.equal(saves.length,0);
  assert.deepEqual(queued,[key,key,key]);
  assert.equal(log.length,5);
  assert.ok(log.every(row=>row.chatKey===key && row.visible===false));
  work=false;
  await emit("记住我喜欢喝茶");
  assert.equal(saves.length,1);
  assert.equal(saves[0].scope,"private:owner");
  assert.equal(log.at(-1).visible,true);
});

test("work starts clean once, then keeps the active task and never commits social tags",async()=>{
  const sent=[],logs=[],prompts=[],sideEffects=[];
  let reply="已完成 <mem:重要|测试事实><affinity delta=\"4\"/>";
  const acp = {
    async createSession(){return "fresh";},
    async prompt(id,text){prompts.push([id,text]);return {text:reply};}
  };
  const env = {
    crypto,stripAffinityTags,evaluateSessionRotation,resolveChatIdleMs,chatIdleReason,selfId:"bot",pauseGeneration:0,
    enqueueChat:(_,fn)=>fn(),activeChatRuns:new Map([[key,{}]]),getChatGen:()=>0,
    extractTriggerMessageIds:()=>new Set(),loadConfig:()=>cfg,getPersona:()=>persona,
    OWNER_TURN_TIMEOUT_MS:1000,getTierRank:()=>0,extractTierFromModel:()=>"",
    isAcpBackend:()=>true,isNoMemoryUser:()=>false,liveChatSessions:new Map(),
    getTrackedChatContextTokens:()=>0,log(){},setTimeout:()=>1,clearTimeout(){},
    shouldUseMediaBypass:()=>false,getAcpClient:()=>acp,registerConversationScope(){},
    getCatWorkspaceDir:()=>"sandbox",buildAcpMcpServers:()=>[],
    getChatSession:()=>session, upsertChatSession:(k,id,stamp,count)=>{
      session={conversationId:id,personaId:stamp,turnCount:count,lastActiveAt:Date.now()};
    },
    isInternalAgentErrorReply:()=>false,restartNotifiedChats:new Set(),
    recordTokenUsage(){},estimateTokensRough:()=>1,PRIVATE_FAT_CTX_TOKENS:256000,PRIVATE_HARD_MAX_TURNS:120,
    sendFormattedQQMessage:async opts=>{sent.push(opts);return {ok:true,sentCount:1};},
    appendChatLog:row=>logs.push(row),
    forwardAgentErrorToOwner:async()=>{},rememberLiveTurn:()=>sideEffects.push("remember"),
    cleanupOldConversation:async()=>sideEffects.push("delete"),rotate:async()=>sideEffects.push("rotate"),
    touchMemories:()=>sideEffects.push("touch"),getChatRevision:()=>sideEffects.push("read"),
  };
  vm.runInNewContext(stampCode+parseCode.replace(/^export /gm,"")+dispatchCode,env);
  let session = {conversationId:"old",personaId:env.computePersonaStamp(persona),turnCount:4,lastActiveAt:Date.now()};
  const turn=text=>env.dispatchToAntigravity(key,()=>({text,touchMeta:{ids:[1]}}),
    {targetType:"private",targetId:"owner",batchItems:[{senderId:"owner"}]},
    {isOwner:true,modelOverride:"demo"});
  assert.equal((await turn("编译")).replied,true);
  assert.equal(sent[0].text,"[工作] 已完成");
  assert.equal(sent[0].allowInlineMemory,false);
  reply="<mem:重要|旧版测试信息>";
  assert.equal((await turn("继续")).replied,false);
  assert.equal(sent.length,1);
  reply="示例 " + String.fromCharCode(96) + "<mem:级别|内容>" + String.fromCharCode(96);
  assert.equal((await turn("给个示例")).replied,true);
  assert.match(sent[1].text,/示例 .*<mem:级别\|内容>/);
  assert.equal(session.turnCount,2,"only the two delivered messages count as turns");
  assert.deepEqual(prompts,[["fresh","编译"],["fresh","继续"],["fresh","给个示例"]]);
  assert.equal(logs.length,2);
  assert.ok(logs.every(row=>row.chatKey===key && row.visible===false));
  assert.deepEqual(sideEffects,[]);
  assert.equal(env.chatPersonaStamp(cfg,persona,"other",true,"变动"), session.personaId);
  const chatHash = crypto.createHash("sha256").update(JSON.stringify([cfg.botQQ,"rev","chat","style"])).digest("hex").slice(0,16);
  assert.equal(env.chatPersonaStamp(cfg,persona,"rev",false,"style"),env.computePersonaStamp(persona)+":"+chatHash);
});

test("private debounce batches use the original work and chat keys independently",async()=>{
  const batches=[], calls=[], timers=new Map(), ordinary="private:owner";
  const config={...cfg,privateDebounceMs:10,smartDebounceEnabled:false};
  const env={
    memoryBatchAdmission:()=>()=>true, privateBuffers:new Map(),privateTimers:new Map(),privateFirstAt:new Map(),privateDebounceSeq:new Map(),pauseGeneration:0,
    MAX_PRIVATE_BATCH_ITEMS:8, loadConfig:()=>config,
    setTimeout(fn){timers.set(fn,fn);return fn;},clearTimeout:id=>timers.delete(id),
    getOwnerPrivateChatKey:()=>ordinary, isMessageRecalled:()=>false,
    resolveExtraContext:async items=>{
      batches.push(items.map(i=>i.text).join(" "));
      return {imagePaths:[],videoPaths:[],audioPaths:[]};
    },
    computeTaskFingerprint:()=>"",buildBridgePrompt:opts=>opts,
    dispatchToAntigravity:async (chatKey,build,relay,opts)=>{
      const prompt=build({});
      calls.push([chatKey,prompt.chatKey,opts.routeHint.userText,relay.batchItems.map(i=>i.text).join(" ")]);
    },
    log:msg=>assert.fail(msg)
  };
  vm.runInNewContext(slice(src,"function enqueuePrivateBufferedItem(", "function invalidateSocialContext("),env);
  env.enqueuePrivateBufferedItem("owner",{text:"编译"},config,key);
  env.enqueuePrivateBufferedItem("owner",{text:"聊天"},config,ordinary);
  env.enqueuePrivateBufferedItem("owner",{text:"测试"},config,key);
  assert.equal(timers.size,2);
  for(const fn of timers.values()) fn();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(batches,["聊天","编译 测试"]);
  assert.deepEqual(calls,[[ordinary,ordinary,"聊天","聊天"],[key,key,"编译\n测试","编译 测试"]]);
  // A pause may arrive before debounce or while quoted context is loading.
  // A fast resume must not re-admit a batch from the previous generation.
  timers.clear();
  env.enqueuePrivateBufferedItem("owner",{text:"旧缓冲"},config,key);
  config.paused=true;
  for(const fn of timers.values()) fn();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(batches.length,2);
  config.paused=false;
  timers.clear();
  env.enqueuePrivateBufferedItem("owner",{text:"暂停前已进入解析"},config,ordinary);
  for(const fn of timers.values()) fn();
  env.pauseGeneration++;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(batches.length,3);
  assert.equal(calls.length,2);
});

test("ordinary rotation passes only a snapshot of this worker's accepted evidence",async()=>{
  const block=slice(src,"let requested = false;\n      if (useAcp && !needHeavyOwnerAgent", "let convId = null;");
  const proc={}, chatAcpClient={proc};
  const liveSession={id:"session",bot:"bot",client:chatAcpClient,proc,revision:"10",evidenceIds:new Set([10,12])};
  const calls=[];
  const env={initialRevision:"10", useAcp:true, needHeavyOwnerAgent:false, liveSession, existing:{conversationId:"session"},
    chatKey:"group:demo",cfg,chatAcpClient,expired:false,rotateReason:"group_hard_limit",model:"demo",relayTarget:{batchItems:[]},
    isTurnAborted:()=>false,loadConfig:()=>cfg,rotate:async opts=>calls.push(opts),log(){}};
  const run=vm.runInNewContext("(async()=>{"+block.slice(0,block.lastIndexOf("}"))+"})",env);
  await run();
  liveSession.evidenceIds.add(13);
  assert.deepEqual([...calls[0].evidenceIds],[10,12]);
  env.initialRevision="11";
  await run();
  assert.equal(calls.length,1,"a revoked session cannot be used even for rotation");
  env.initialRevision="10";
  chatAcpClient.proc={};
  await run();
  assert.equal(calls.length,1);
});

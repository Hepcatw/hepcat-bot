import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {AcpClient} from "../shared/acp-client.mjs";
import {claimGroupDispatch,computeTaskFingerprint,pendingTierRank,evaluatePrivateTaskDedup} from "../sidecars/gateway/lib/task-dedup.mjs";

// Evaluate only factories, as in acp-reliability.test. No real workers, IPC or network.
const read = file => fs.readFileSync(new URL("../sidecars/gateway/"+file+".mjs",import.meta.url),"utf8");
const gateway=read("gateway");
const api=gateway.includes("OpenAiResponsesClient");
function factory(file,name,env={}) {
  const src=read("lib/"+file);
  const start=src.indexOf("export function "+name+"(");
  assert.ok(start>=0,name);
  return vm.runInNewContext(src.slice(start+7)+"\n"+name,env);
}

test("ambient turns claim the group before context resolution and wait for all direct turns",()=>{
  const active=new Map();
  const a=claimGroupDispatch(active,"g",true);
  assert.equal(claimGroupDispatch(active,"g",true),null);
  const b=claimGroupDispatch(active,"g",false);
  a();
  assert.equal(claimGroupDispatch(active,"g",true),null);
  b();
  assert.equal(active.size,0);
  const claim=gateway.indexOf("const releaseGroup = claimGroupDispatch(");
  assert.ok(claim>=0 && claim<gateway.indexOf("await resolveExtraContext(trimmedItems"));
  assert.match(gateway,/finally\s*\{\s*releaseGroup\(\)/);
});

test("quotes, forwards and pending tier upgrades distinguish private tasks",()=>{
  const text="请检查引用材料中的目录结构和入口";
  const fingerprint=(id,quote="",forwardIds=[])=>computeTaskFingerprint(text,{items:[{replyToId:id,forwardIds}],quotedText:quote});
  assert.notEqual(fingerprint("1"),fingerprint("2"));
  assert.notEqual(fingerprint("1","甲"),fingerprint("1","乙"));
  assert.notEqual(fingerprint("","",["3"]),fingerprint("","",["4"]));
  assert.equal(computeTaskFingerprint(text,{items:[{messageId:"7"}]}),computeTaskFingerprint(text));
  const once={tier:"high",expiresAt:500};
  const rank=pendingTierRank(null,once,"example-low",400);
  assert.equal(rank,3);
  assert.equal(pendingTierRank({tier:"medium"},once,"example-low",400),2);
  assert.equal(pendingTierRank(null,once,"example-low",501),1);
  const old={fingerprint:fingerprint("1"),finishedAt:Date.now(),tierRank:1};
  const req={fingerprint:old.fingerprint,desiredTierRank:rank};
  assert.equal(evaluatePrivateTaskDedup({...req,lastCompleted:old}).action,"run");
  assert.equal(evaluatePrivateTaskDedup({...req,activeRun:old}).action,"preempt_inflight");
  assert.match(gateway,/taskFingerprint && !isInternalErrorCandidate && !reply.truncated && !reply.modelSwitchFailed/);
});

test("/new honors reset hooks, /pause drops all pending batches and debounce anchors",async()=>{
  const changes=[],clear=[],resets=[];
  const handler=factory("commands","createOwnerSlashCommandHandler",{
    saveConfig:cfg=>changes.push(cfg.paused),clearTimeout:id=>clear.push(id),resetNotice:()=>"reset",
  });
  const owner="10000009",priv="private:"+owner,gid="123456";
  const state={reports:{},getSelfId:()=>"10000001",replyCommandOutput:async()=>{},
    groupTimers:new Map([[gid,1]]),groupBuffers:new Map([[gid,[]]]),groupFirstAt:new Map([[gid,3]]),
    privateTimers:new Map([[priv,2]]),privateBuffers:new Map([[priv,[]]]),privateFirstAt:new Map([[priv,4]]),
    privateDebounceSeq:new Map(),groupDebounceSeq:new Map(),onceTierHints:new Map(),lastRoutedTier:new Map(),
    groupFollowUpState:new Map(),groupChimeInState:new Map(),onPause:()=>changes.push("paused"),
    resetChatSession:async(key,cfg,reset)=>{resets.push(key);reset();return {hadSession:true};}};
  const handle=handler(state);
  const evt={message_type:"group",group_id:gid,user_id:owner};
  assert.equal(await handle(evt,"/new",{ownerQQ:owner}),true);
  assert.deepEqual(resets,["group:"+gid]);
  assert.equal(state.groupFirstAt.size,0);
  assert.equal(state.groupDebounceSeq.get(gid),1);
  state.groupTimers.set(gid,3);
  state.groupBuffers.set(gid,[]);
  state.groupFirstAt.set(gid,1);
  assert.equal(await handle(evt,"/pause",{ownerQQ:owner}),true);
  assert.deepEqual(changes,[true,"paused"]);
  assert.deepEqual(clear,[1,3,2]);
  for (const map of [state.privateTimers,state.privateBuffers,state.privateFirstAt,state.groupTimers,state.groupBuffers,state.groupFirstAt])
    assert.equal(map.size,0);
});

if (!api) test("background recovery never cancels chats and all includes the background worker",()=>{
  const closed=[];
  const worker=name=>({close:()=>closed.push(name)});
  let bg=worker("bg");
  const reports=factory("reports","createGatewayReports")({
    log(){},activeChatRuns:new Map([["group:123456",{}]]),chatQueues:new Map(),
    abortChatInFlight:key=>closed.push(key),getOwnerAcpClient:()=>worker("owner"),setOwnerAcpClient(){},
    getChatAcpClient:()=>worker("chat"),setChatAcpClient(){},getBgAcpClient:()=>bg,setBgAcpClient:v=>{bg=v;},
  });
  reports.recoverAcpClients("bg");
  assert.deepEqual(closed,["bg"]);
  assert.equal(bg,null);
  bg=worker("new-bg");
  reports.recoverAcpClients("all");
  assert.deepEqual(closed,["bg","group:123456","owner","chat","new-bg"]);
});

test("short ACP prompts have a real cap and rejected models are never reported as selected",async()=>{
  const client=new AcpClient();
  client.ensureReady=async()=>{};
  client.proc={};
  const budgets=[];
  client._sendRequest=async(method,params,hard,options)=>{
    if (method==="session/set_model") throw Error("synthetic selection failure");
    assert.equal(method,"session/prompt");
    budgets.push([hard,options?.idleTimeoutMs]);
    return {text:"ok"};
  };
  const opts={model:"requested-high",timeoutMs:2000};
  const unknown=await client.prompt("demo","sample",opts);
  assert.equal(unknown.modelSwitchFailed,true);
  assert.equal(unknown.effectiveModel,"");
  assert.deepEqual(budgets,[[2000,api?undefined:2000]]);
  client.sessionModels.set("demo","known-low");
  const rejected=await client.prompt("demo","sample",{...opts,isBackground:true});
  assert.equal(rejected.effectiveModel,"known-low");
  assert.equal(rejected.requestSent,false);
  assert.equal(budgets.length,1);
  const known=await client.prompt("demo","sample",opts);
  assert.equal(known.effectiveModel,"known-low");
});

function scheduler(replies,allowFallback=true) {
  const ids=[],closed=[],parsed=[];
  const primary=api?"fast":"gemini-helium-low";
  const create=factory("tasks","createScheduledTasks",{
    getForgetVersion:()=>1,loadConfig:()=>({}),
    isOpenAiBackend:()=>api,resolveFastModelId:()=>primary,resolveModelId:()=>allowFallback?"backup":primary,
    getCatWorkspaceDir:()=>"offline",process:{cwd:()=>"offline"},DISTILL_SYSTEM_PROMPT:"task",
    runMemoryDistillCycle:async(_,opts)=>opts.customDistillFn("input","group:123456"),
    runMemoryMaintenanceCycle:async(_,opts)=>opts.customAbstractFn("input","task"),
    runMimicStyleEvolution:async(_,opts)=>opts.customSummarizeFn("input","task"),
    runPersonaCardEvolution:async(_,opts)=>opts.customSummarizeFn("input","task"),
    isTransientUpstreamReply:text=>text==="HTTP 503",
    extractDistillJson:text=>{parsed.push(text);return JSON.parse(text);},
    backgroundPrompt:async (client,sid,text,opts)=>{
      assert.equal(sid,null);
      assert.equal(opts.sessionOptions.model,opts.model);
      const id=await client.createSession(opts.sessionOptions);
      try { ids.push([id,opts.model]); return replies.shift(); }
      finally { await opts.cleanupOldConversation(id); }
    },
  });
  let serial=0;
  const tasks=create({getSelfId:()=>"10000001",isAcpBackend:()=>true,log(){},
    getAcpClient:()=>({createSession:async()=>String(++serial)}),cleanupOldConversation:async id=>closed.push(id)});
  return {tasks,ids,closed,parsed,primary};
}

test("model or empty-output failures never count as malformed distillation JSON, even on fallback",async()=>{
  for (const failure of [{modelSwitchFailed:true,text:""},{text:"  "},{modelSwitchFailed:true,text:"partial"}]) {
    for (const fallback of [false,true]) {
      for (const name of ["runDistillNow","runMaintenanceNow"]) {
        const {tasks,parsed,ids,closed}=scheduler([failure,failure],fallback);
        await assert.rejects(tasks[name]({memoryCompressEnabled:true}),{code:"DISTILL_MODEL_UNAVAILABLE"});
        assert.deepEqual(parsed,[]);
        assert.equal(ids.length,fallback?2:1);
        assert.deepEqual(closed,ids.map(([id])=>id));
      }
    }
  }
});

test("style and card evolution each use a clean fallback session and close both attempts",async()=>{
  for (const name of ["runMimicEvolveNow","runMimicCardEvolveNow"]) {
    const {tasks,ids,closed,primary}=scheduler([{text:"HTTP 503"},{text:"ok"}]);
    assert.equal(await tasks[name]({}),"ok");
    assert.deepEqual(ids,[["1",primary],["2","backup"]]);
    assert.deepEqual(closed,["1","2"]);
  }
});

test("selection failures and incomplete weekly audits do not consume the completion marker",async()=>{
  for (const failure of [{modelSwitchFailed:true,text:""},{truncated:true,text:"{}"},{text:"invalid"}]) {
    const completed=[];
    const create=factory("weekly-audit","createWeeklyMemoryAuditor",{
      isOpenAiBackend:()=>api,resolveFastModelId:()=>"fast",resolveModelId:()=>"backup",
      getCatWorkspaceDir:()=>"offline",process:{cwd:()=>"offline"},getForgetVersion:()=>1,
      listActiveMemoriesWithEmbeddings:()=>Array(20).fill({id:1}),
      selectWeeklyAuditCandidates:()=>({totalCandidates:1}),AUDIT_MAX_ITEMS_PER_BATCH:10,
      packAuditBatches:()=>[{items:[{id:1}],lines:["sample"]}],AUDIT_PROMPT_HEADER:"task",
      readAuditInputs:()=>({}),
      backgroundPrompt:async()=>failure,isTransientUpstreamReply:()=>false,
      parseFirstJsonObject:text=>text==="{}" ? {} : null,
      loadConfig:()=>({botQQ:"10000001",dryRun:true}),
      META_DONE_RESET_KEY:"week",setAppMeta:(...args)=>completed.push(args),
    });
    const audit=create({isAcpBackend:()=>true,log(){},getAcpClient:()=>({createSession:async()=>"demo"})});
    const result=await audit.runAuditNow({botQQ:"10000001",dryRun:true},{resetKey:"next"});
    assert.notEqual(result.reason,"disabled");
    assert.equal(result.ok,false);
    assert.deepEqual(completed,[]);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {config, isolate, peer} from "./support/sandbox.mjs";

const api=config.agentBackend==="openai";
const read=name=>fs.readFileSync(new URL("../sidecars/gateway/"+name+".mjs",import.meta.url),"utf8").replaceAll("\r","");
const gateway=read("gateway");
const tick=()=>new Promise(done=>setImmediate(done));
function factory(file,name,env={}) {
  const src=read("lib/"+file);
  const start=src.indexOf("export function "+name+"(");
  assert.ok(start>=0,name);
  return vm.runInNewContext(src.slice(start+7)+"\n"+name,env);
}
function action(name) {
  const start=gateway.indexOf("function "+name+"(");
  assert.ok(start>=0,name);
  return gateway.slice(start,gateway.indexOf("\n}",start)+2);
}

if (!api) test("media bypass keeps originals on an incomplete background response",async()=>{
  const media=await import("../sidecars/gateway/lib/media-bypass.mjs");
  const start=gateway.indexOf("let effectiveImagePaths =");
  const stop=gateway.indexOf("let pendingTouchMeta",start);
  const block=gateway.slice(start,gateway.lastIndexOf("try {",stop));
  assert.ok(start>0 && stop>start);
  const paths={imagePaths:Array.from({length:6},(_,i)=>"image"+i),videoPaths:["v1","v2"],audioPaths:["a1"]};
  assert.equal(media.shouldUseMediaBypass({useAcp:true,imagePaths:paths.imagePaths.slice(0,5)}),false);
  assert.equal(media.shouldUseMediaBypass({useAcp:true,imagePaths:paths.imagePaths}),true);
  assert.equal(media.shouldUseMediaBypass({useAcp:true,...paths,isEphemeralTurn:true}),false);
  const failures=[{truncated:true},{modelSwitchFailed:true},{timedOut:true},{aborted:true},
    {cancelled:true},{requestSent:false},{text:" "},{text:"NO_REPLY"},{throws:true}];
  for (const failure of [...failures,null]) {
    const requests=[],created=[],cleaned=[],usage=[];
    const acp={
      async createSession(opts){created.push(opts);return "media";},
      async prompt(id,text,opts) {
        requests.push(opts);
        if (failure?.throws) throw Error("offline");
        return {text:failure?"半截内容":"完整内容",usage:{totalTokens:32},...failure};
      },
    };
    const result=await vm.runInNewContext("(async()=>{"+block+
      "return [mediaBypassBlock,effectiveImagePaths,effectiveVideoPaths,effectiveAudioPaths,promptWithRecovery];})()",{
      ...paths,...media,chatKey:"private:10000009",routeHint:{},cfg:{},useAcp:true,isEphemeralTurn:false,
      model:"test",getCatWorkspaceDir:()=>"offline",isOwnerPrivate:false,applyTierToModelId:()=>"demo-low",
      isOwnerWorkMode:false,needHeavyOwnerAgent:false,turnTimeoutMs:1000,buildAcpMcpServers:()=>[],
      getAcpClient:()=>acp,cleanupOldConversation:async id=>cleaned.push(id),
      recordTokenUsage:u=>usage.push(u),isTurnAborted:()=>false,log(){},
    });
    assert.equal(requests.length,1);
    assert.equal(created[0].isBackground,true);
    assert.equal(requests[0].isBackground,true);
    assert.equal(requests[0].timeoutMs,90000);
    assert.deepEqual(cleaned,["media"]);
    assert.equal(usage.length,failure?.throws?0:1);
    if (failure) {
      assert.equal(result[0],"");
      assert.equal(result[1],paths.imagePaths);
      assert.equal(result[2],paths.videoPaths);
      assert.equal(result[3],paths.audioPaths);
    } else {
      assert.match(result[0],/完整内容/);
      assert.doesNotMatch(result[0],/v1|image0/);
      assert.equal(result[1].length+result[2].length+result[3].length,0);
    }
    // Inspect what the main ACP request actually receives after the bypass.
    // Recovery must preserve the same originals, or omit them on success.
    const sent = [];
    const main = {
      async loadSession({sessionId}) { assert.equal(sessionId,"main"); },
      async prompt(id,text,opts) {
        sent.push(opts);
        if (sent.length===1) throw Object.assign(Error("worker not ready"),{requestSent:false});
        return {text:"ok"};
      },
    };
    await result[4](main,"main","sample");
    assert.equal(sent.length,2);
    for (const opts of sent) {
      assert.equal(opts.images,result[1]);
      assert.equal(opts.videos,result[2]);
      assert.equal(opts.audios,result[3]);
    }
  }
});

test("weekly audit protects permanent, human and work facts and rechecks a promoted row under lock",async t=>{
  const {mem,db}=await isolate(t,{ownerQQ:"99999999"});
  const {createWeeklyMemoryAuditor}=await import("../sidecars/gateway/lib/weekly-audit.mjs");
  const cfg={...config,dryRun:true};
  const insert=(content,source="rotation",tier=2,scope="private:"+peer)=>{
    const row=mem.saveMemory({content,subject:"远山",aboutQQ:peer,source,tier,scope});
    assert.ok(row.id,JSON.stringify(row));
    return row.id;
  };
  const protectedIds=[insert("永久样本甲","rotation",0),insert("手填样本乙","panel"),insert("指令样本丙","command"),
    insert("工作样本丁","rotation",2,"private:"+peer+":work")];
  const ids=Array.from({length:23},(_,i)=>insert("常规样本第"+i+"条"));
  const row=id=>db.prepare("SELECT content,source,scope,obsolete,tier FROM memories WHERE id=?").get(id);
  const before=protectedIds.map(row);
  let response;
  const calls=[];
  const client={createSession:async()=>"audit",async prompt(id,text,opts) {
    calls.push({text,opts});
    return {text:JSON.stringify(response()),usage:{totalTokens:50,inputTokens:30,outputTokens:20}};
  }};
  const auditor=createWeeklyMemoryAuditor({isAcpBackend:()=>true,getAcpClient:()=>client,log(){},cleanupOldConversation:async()=>{}});
  const content="远山周末喜欢在湖边慢跑";
  // Simulate a duplicate pair stored before exact-duplicate checks existed.
  const seed=db.prepare("UPDATE memories SET content=?,said_at=? WHERE id=?");
  seed.run(content,Date.now()-90_000,ids[0]);
  seed.run(content+"。"+content,Date.now()-60_000,ids[1]);
  const unrelated=[row(ids[7]),row(ids[8])];
  response=()=>({
    supersedeIds:[...protectedIds,ids[0],ids[0],ids[2],ids[7]],
    updates:[...[...protectedIds,ids[1],ids[2]].map(id=>({id,content})),
      {id:ids[8],content:"无依据的新事实，明天改去另一个城市"}],
  });
  const result=await auditor.runAuditNow(cfg);
  assert.ok(result.ok,JSON.stringify(result));
  assert.equal(result.superseded,1);
  assert.equal(result.updated,1);
  assert.deepEqual(protectedIds.map(row),before);
  assert.equal(row(ids[0]).obsolete,1);
  assert.ok(row(ids[1]).content.endsWith(content));
  assert.equal(row(ids[2]).obsolete,0);
  assert.ok(!row(ids[2]).content.endsWith(content));
  assert.deepEqual([row(ids[7]),row(ids[8])],unrelated);
  assert.ok(calls.every(c=>c.opts.isBackground && !/永久样本甲|手填样本乙|指令样本丙|工作样本丁/.test(c.text)));
  for (const change of ["promote","manual","replace","forget"]) {
    const target=ids[3+["promote","manual","replace","forget"].indexOf(change)];
    const untouched=row(ids[9]);
    response=()=>{
      if (change==="promote") mem.promoteMemoryTier(target,0);
      if (change==="manual") db.prepare("UPDATE memories SET source='panel' WHERE id=?").run(target);
      if (change==="replace") db.prepare("UPDATE memories SET content='更新的原文' WHERE id=?").run(target);
      if (change==="forget") mem.bumpForgetVersion();
      return {supersedeIds:[ids[9]],updates:[{id:target,content}]};
    };
    const stale=await auditor.runAuditNow(cfg,{resetKey:"test"});
    assert.equal(stale.reason,"concurrent_edit",change);
    assert.deepEqual(row(ids[9]),untouched);
    assert.ok(!row(target).content.endsWith(content));
    assert.notEqual(mem.getAppMeta("weekly_mem_audit_done_reset_key:"+config.botQQ),"test");
  }

  // A person can appear in a DM and several groups. No model invocation
  // should see both, or be able to write a private detail into a group.
  const {selectWeeklyAuditCandidates}=await import("../sidecars/gateway/lib/weekly-audit.mjs");
  const scopes=["private:"+peer,"group:123456","group:234567"];
  const targets=[ids[10],insert("甲群里在聊篮球","rotation",2,scopes[1]),
    insert("乙群里在学日语","rotation",2,scopes[2])];
  const prior=targets.map(row);
  calls.length=0;
  response=()=>{
    const prompt=calls.at(-1).text;
    if (prompt.includes("["+scopes[0]+"]")) {
      return {updates:[{id:targets[1],content:"只在私信里说过的合成内容"}],supersedeIds:[targets[2]]};
    }
    return {updates:[{id:targets[0],content:"只在群里说过的合成内容"}]};
  };
  const separated=await auditor.runAuditNow(cfg);
  assert.equal(separated.updated,0);
  assert.equal(separated.superseded,0);
  assert.deepEqual(targets.map(row),prior);
  assert.equal(calls.length,scopes.length);
  for(const s of scopes)assert.equal(calls.filter(c=>c.text.includes("["+s+"]")).length,1);
  for(const c of calls)assert.equal(scopes.filter(s=>c.text.includes("["+s+"]")).length,1);
  const duplicates=scopes.map((scope,id)=>({scope,id,about_qq:peer,content:"同一段合成事实",tier:1}));
  assert.equal(selectWeeklyAuditCandidates(duplicates).clusters.length,0);
  assert.equal(selectWeeklyAuditCandidates([...duplicates,{...duplicates[1],id:3}]).clusters.length,1);
});

test("weekly quota probe uses 30m failure and 6h success intervals and neither resolves the owner's mode nor starts or borrows an ACP worker",async()=>{
  const calls=[],meta=new Map();
  const work=()=>{calls.push("worker");throw Error("unexpected ACP use");};
  const reports=factory("reports","createGatewayReports",{process:{env:{}}})({
    getOwnerPrivateChatKey:work,getAcpClient:work,getOwnerAcpClient:work,getChatAcpClient:work,
    isAcpBackend:()=>true,resolveAgyBinary:()=>"offline",
    execFileAsync:async(bin,args)=>{calls.push(args.join(" "));return {stdout:"no reset yet"};},
  });
  let now=24*3600000;
  const make=factory("weekly-audit","createWeeklyMemoryAuditor",{
    loadConfig:()=>({ownerQQ:"10000009",botQQ:"10000001"}),process:{env:{}},Date:{now:()=>now},
    getDb:()=>({}),inSavepoint:(db,job)=>job(db),META_DONE_RESET_KEY:"done",
    META_CACHED_RESET_MS:"reset",META_LAST_PROBE_AT:"last",PROBE_INTERVAL_MS:6*3600000,
    getAppMeta:key=>meta.get(key),setAppMeta:(key,v)=>meta.set(key,v),TRIGGER_WINDOW_MS:7200000,parseGeminiWeeklyResetMs:()=>calls.length===1?0:now+7*86400000,
  });
  const audit=make({isAcpBackend:()=>true,reports,log:msg=>assert.fail(msg)});
  await audit.checkWeeklyMemoryAuditTick();
  now+=30*60000-1;
  await audit.checkWeeklyMemoryAuditTick();
  assert.deepEqual(calls,["usage"]);
  now++;
  await audit.checkWeeklyMemoryAuditTick();
  assert.deepEqual(calls,["usage","usage"]);
  now+=6*3600000-1;
  await audit.checkWeeklyMemoryAuditTick();
  assert.deepEqual(calls,["usage","usage"]);
  now++;
  await audit.checkWeeklyMemoryAuditTick();
  assert.deepEqual(calls,["usage","usage","usage"]);
});

function restarter(deferred=false) {
  const scheduled=[],started=[],messages=[];
  const env={
    Set,restartInProgress:false,log(){},activeChatRuns:new Map(),chatQueues:new Map(),
    pendingRestartAfterTurn:deferred ? {waitKeys:new Set(["test"]),reason:"maintenance"} : null,
    setTimeout:(fn,delay)=>scheduled.push({fn,delay}),clearTimeout(){},
    triggerDetachedGatewayRestart:reason=>started.push(reason),
  };
  vm.runInNewContext(action("requestGatewayRestart")+"\n"+action("enqueueChat"),env);
  const signal=new EventTarget();
  const create=factory("commands","createOwnerSlashCommandHandler",{AbortSignal:{timeout:()=>signal}});
  const ack=Promise.withResolvers();
  const command=create({getSelfId:()=>"",reports:{},requestGatewayRestart:env.requestGatewayRestart,log(){},
    replyCommandOutput:async(evt,msg)=>{messages.push(msg);await ack.promise;}});
  return {env,scheduled,started,messages,ack,signal,command:()=>command({},"/重启",{})};
}

test("restart reserves immediately and exits only after the confirmation, error or send deadline",async()=>{
  for (const mode of ["ok","error","blocked"]) {
    const {env,scheduled,started,messages,ack,signal,command}=restarter();
    const jobs=[command(),command()];
    await tick();
    assert.equal(messages.length,1);
    assert.equal(scheduled.length,0);
    assert.equal(env.requestGatewayRestart("other",500),false);
    if (mode==="ok") ack.resolve();
    if (mode==="error") ack.reject(Error("offline"));
    if (mode==="blocked") signal.dispatchEvent(new Event("abort"));
    await Promise.all(jobs);
    assert.equal(scheduled.length,1);
    assert.equal(scheduled[0].delay,600);
    scheduled[0].fn();
    assert.deepEqual(started,["owner_command"]);
  }
});

test("deferred restart preserves the pending work and acknowledges only explicit owner messages",async()=>{
  const {env,scheduled,started,messages,ack,command}=restarter(true);
  const jobs=[command(),command()];
  await tick();
  assert.equal(messages.length,1);
  assert.match(messages[0],/任务结束/);
  assert.equal(env.pendingRestartAfterTurn.waitKeys.size,1);
  await env.enqueueChat("test",async()=>{});
  assert.equal(scheduled.length,0);
  ack.resolve();
  await Promise.all(jobs);
  await tick();
  assert.equal(scheduled.length,1);
  scheduled[0].fn();
  assert.deepEqual(started,["maintenance"]);
  const quiet=restarter(true);
  await quiet.env.enqueueChat("test",async()=>{});
  assert.equal(quiet.messages.length,0);
  assert.equal(quiet.scheduled.length,1);
  assert.equal(quiet.scheduled[0].delay,500);
});

test("Wiki task propagates typed selection, transport and upstream errors",async()=>{
  for(const mode of ["transport","selection","transient","empty","cancelled"]) {
    const sent=[];
    const create=factory("tasks","createScheduledTasks",{
      isOpenAiBackend:()=>api,process:{cwd:()=>"offline"},getCatWorkspaceDir:()=>"offline",
      resolveFastModelId:()=>"same",resolveModelId:()=>api?"same":"gemini-helium-low",
      loadConfig:()=>({}),getForgetVersion:()=>0,isTransientUpstreamReply:s=>s==="HTTP 503",
      compilePersonWikiCards:async(_,opts)=>opts.customCompileFn("input","task"),
      backgroundPrompt:async()=>{
        sent.push(mode);
        if(mode==="transport")throw Error("worker closed");
        if(mode==="selection")return {text:"",modelSwitchFailed:true};
        if(mode==="transient")return {text:"HTTP 503"};
        if(mode==="cancelled")return {text:"partial",cancelled:true};
        return {text:""};
      },
    });
    const tasks=create({isAcpBackend:()=>true,getAcpClient:()=>({createSession:async()=>"test"}),log(){}});
    await assert.rejects(tasks.runWikiCompileNow({}),{
      code:mode==="transient" ? "DISTILL_QUOTA_OR_TRANSIENT" : "DISTILL_MODEL_UNAVAILABLE",
    });
    assert.equal(sent.length,1);
  }
});

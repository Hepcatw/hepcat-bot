import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { bot, config, isolate, peer } from "./support/sandbox.mjs";

const api=config.agentBackend==="openai";
const next=()=>new Promise(resolve=>setImmediate(resolve));
function latch() {
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  return {wait,release};
}
function scheduler(deps,client,cleanupOldConversation) {
  const body=fs.readFileSync(new URL("../sidecars/gateway/lib/tasks.mjs",import.meta.url),"utf8");
  const start=body.indexOf("export function createScheduledTasks");
  assert.ok(start>=0);
  const create=vm.runInNewContext(body.slice(start+7)+"\ncreateScheduledTasks",{
    process:{cwd:()=>"offline"},isOpenAiBackend:()=>api,
    getCatWorkspaceDir:()=>"offline",resolveFastModelId:()=>"worker-low",resolveModelId:()=>"main",
    isTransientUpstreamReply:()=>false,getForgetVersion:()=>0,
    runMimicStyleEvolution:(_,opts)=>opts.customSummarizeFn("模仿","说明"),
    compilePersonWikiCards:(_,opts)=>opts.customCompileFn("人物卡","说明"),
    ...deps,
  });
  return create({
    isAcpBackend:()=>true,getAcpClient:()=>client,getSelfId:()=>bot,cleanupOldConversation,
    getLastDistillTickAt:()=>0,setLastDistillTickAt(){},log(){},
  });
}

test("background work serializes the whole ephemeral session per client",async t=>{
  const ownerQQ="10000012";
  const {mem,db}=await isolate(t,{ownerQQ,dryRun:false});
  const {backgroundPrompt,runBackgroundPrompt}=await import("../sidecars/gateway/lib/background-usage.mjs");

  await t.test("creation, selection, request and disposal cannot overlap across scheduler jobs",async()=>{
    const cfg={...config,ownerQQ};
    const entering=latch(), creation=latch(), cleanup=latch(), disposing=latch(), events=[];
    const client={
      async createSession(req) {
        assert.equal(req.isBackground,true);
        assert.equal(req.mcpServers.length,0);
        const id=events.length?"two":"one";
        events.push("new-"+id);
        entering.release();
        if(id==="one") await creation.wait;
        events.push("select-"+id);
        return id;
      },
      async prompt(id,_text,opts){
        assert.equal(opts.model,api?"worker-low":"gemini-helium-low");
        events.push("prompt-"+id);
        return {text:"好",usage:{totalTokens:9,inputTokens:8,outputTokens:1}};
      },
    };
    const tasks=scheduler({loadConfig:()=>cfg,backgroundPrompt},client,async id=>{
      events.push("closing-"+id);
      disposing.release();
      if(id==="one") await cleanup.wait;
      events.push("closed-"+id);
    });
    const first=tasks.runMimicEvolveNow(cfg);
    await entering.wait;
    const second=tasks.runWikiCompileNow(cfg);
    assert.equal(await runBackgroundPrompt({},async()=>"independent"),"independent");
    if (!api) {
      const {summarizeMediaInEphemeralSession}=await import("../sidecars/gateway/lib/media-bypass.mjs");
      const res=await summarizeMediaInEphemeralSession({acp:client,cwd:"offline",model:"media"});
      assert.equal(res.ok,false);
    }
    await next();
    assert.deepEqual(events,["new-one"]);
    creation.release();
    await disposing.wait;
    await next();
    assert.deepEqual(events,["new-one","select-one","prompt-one","closing-one"]);
    cleanup.release();
    assert.deepEqual(await Promise.all([first,second]),["好","好"]);
    assert.deepEqual(events,["one","two"].flatMap(id=>["new","select","prompt","closing","closed"].map(k=>k+"-"+id)));
  });

  await t.test("cancelled waiters do not select a model and failures never strand the lock",async()=>{
    const gate=latch(), notes=[];
    let stopped=false;
    const client={async createSession(){notes.push("create");return "demo";},async closeSession(){notes.push("close");}};
    const occupy=runBackgroundPrompt(client,()=>gate.wait);
    const pending=runBackgroundPrompt(client,()=>assert.fail("cancelled prompt"),
      {sessionOptions:{model:"low"},isAborted:()=>stopped});
    stopped=true;
    gate.release();
    await occupy;
    assert.equal((await pending).requestSent,false);
    assert.deepEqual(notes,[]);
    const blocked=await runBackgroundPrompt(client,()=>assert.fail("policy changed during creation"),
      {sessionOptions:{model:"low"},isAborted:()=>notes.length>0});
    assert.equal(blocked.aborted,true);
    assert.deepEqual(notes,["create","close"]);
    await assert.rejects(runBackgroundPrompt(client,async()=>{throw Error("offline");},{sessionOptions:{}}),/offline/);
    assert.equal(await runBackgroundPrompt(client,async()=>"free"),"free");
    assert.deepEqual(notes,["create","close","create","close"]);
  });

  await t.test("only real changes or newly completed vectors trigger the association rebuild",async()=>{
    const cfg={...config,dryRun:false,mimicStyleEnabled:false,memoryCompressEnabled:false,memoryOnDemandTools:false,assocEnabled:true};
    for(const change of [null,"saved","updated","superseded","synced"]){
      const sequence=[];
      let syncCount=0;
      const tasks=scheduler({
        loadConfig:()=>cfg,getAppMeta:()=>String(Date.now()),setAppMeta(){},
        runMemoryDistillCycle:async()=>{sequence.push("distill");return {results:[change ? {[change]:1} : {}]};},
        syncPendingMemoryEmbeddings:async()=>{
          sequence.push("sync");
          return {synced:Number(change==="synced" || ++syncCount>1)};
        },
        buildMemoryAssoc:async()=>{sequence.push("assoc");return {ok:true};},
        compilePersonWikiCards:async()=>{sequence.push("wiki");return {};},
        runMemoryMaintenanceCycle:async()=>{sequence.push("maintenance");return {ran:true,pruned:1};},
      },{});
      await tasks.checkMemoryDistillTick();
      const steps=!change ? [] : change==="synced" ? ["assoc"] : ["sync","assoc","wiki"];
      assert.deepEqual(sequence,["sync","distill",...steps,"maintenance"],change || "unchanged");
    }
  });

  await t.test("a weekly retry skips intact evidence after a version change and rechecks a changed source", async()=>{
    const {createWeeklyMemoryAuditor}=await import("../sidecars/gateway/lib/weekly-audit.mjs");
    const scopes=["group:123456","group:234567"],seen=[];
    for(let i=0;i<24;i++) {
      assert.ok(mem.saveMemory({scope:scopes[i%2],content:"周审离线样本"+i,
        subject:"远山",source:"rotation",tier:2,aboutQQ:peer,speakerQQ:peer}).id);
    }
    let stop=2,opened=0,closed=0;
    const client={
      async createSession(opts){ assert.equal(opts.isBackground,true); return "weekly-"+(++opened); },
      async prompt(_sid,prompt){
        seen.push(scopes.find(scope=>prompt.includes("["+scope+"]")));
        return seen.length===stop ? {text:"",timedOut:true} : {text:'{"updates":[],"supersedeIds":[]}'};
      },
    };
    // Only synthetic SQLite is writable. The request config disables QQ notification.
    const run=()=>createWeeklyMemoryAuditor({
      isAcpBackend:()=>true,getAcpClient:()=>client,log(){},cleanupOldConversation:async()=>{closed++;},
    }).runAuditNow({...config,ownerQQ,dryRun:true},{automatic:true,resetKey:"review-week"});
    assert.equal((await run()).reason,"model_unavailable");
    const [first,second]=seen;
    assert.ok(first && second && first!==second);
    const oldVersion=mem.getForgetVersion();
    mem.bumpForgetVersion();
    assert.notEqual(mem.getForgetVersion(),oldVersion);
    stop=3;
    assert.equal((await run()).reason,"model_unavailable");
    assert.deepEqual(seen,[first,second,second]);
    db.prepare("UPDATE memories SET quote=? WHERE scope=?").run("原话已有修订",first);
    assert.equal((await run()).ok,true);
    assert.deepEqual(seen.slice(3),[first,second]);
    assert.equal(closed,opened);
    assert.equal(mem.getAppMeta("weekly_mem_audit_progress:"+config.botQQ),"");
  });
  await t.test("an audit's own placeholder removal cannot force another paid review of the survivors", async()=>{
    const {createWeeklyMemoryAuditor}=await import("../sidecars/gateway/lib/weekly-audit.mjs");
    const scope="group:123456", other="group:234567";
    const stale=db.prepare("SELECT id FROM memories WHERE scope=? AND obsolete=0 ORDER BY id LIMIT 1").get(scope).id;
    db.prepare("UPDATE memories SET content='待补充' WHERE id=?").run(stale);
    const seen=[];
    const client={
      async createSession(){return "audit-"+seen.length;},
      async prompt(_sid,prompt){
        seen.push(prompt.includes("["+scope+"]") ? scope : other);
        if(seen.length===2) return {timedOut:true,text:""};
        return {text:JSON.stringify({updates:[],supersedeIds:seen.length===1?[stale]:[]})};
      },
    };
    const run=()=>createWeeklyMemoryAuditor({
      isAcpBackend:()=>true,getAcpClient:()=>client,log(){},cleanupOldConversation:async()=>{},
    }).runAuditNow({...config,ownerQQ,dryRun:true},{automatic:true,resetKey:"review-with-edits"});
    assert.equal((await run()).reason,"model_unavailable");
    assert.deepEqual(seen,[scope,other]);
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(stale).obsolete,1);
    assert.equal((await run()).ok,true);
    assert.deepEqual(seen,[scope,other,other]);
  });
  await t.test("weekly review rechecks stale input before committing or queuing another batch",async()=>{
    const {createWeeklyMemoryAuditor}=await import("../sidecars/gateway/lib/weekly-audit.mjs");
    const read=id=>db.prepare("SELECT content FROM memories WHERE id=?").get(id).content;
    for(const phase of ["active","next","outside"]){
      const version=mem.getForgetVersion();
      let calls=0, target;
      const fresh="另一次维护已更正记录 "+phase;
      const client={
        async createSession(){return "audit-"+phase+"-"+calls;},
        async prompt(_sid,prompt){
          if(++calls===1) {
            const match=prompt.match(/#(\d+) \[(group:[^\]]+)\]/);
            assert.ok(match);
            if(phase==="active") target=Number(match[1]);
            if(phase==="next") target=db.prepare("SELECT id FROM memories WHERE scope IN ('group:123456','group:234567') AND scope<>? AND obsolete=0 LIMIT 1").get(match[2]).id;
            if(phase==="outside") target=mem.saveMemory({scope:"private:10000851",aboutQQ:"10000851",
              speakerQQ:"10000851",content:"独立对话中的旧记录",source:"rotation",tier:2}).id;
            assert.ok(mem.updateMemoryContent(target,fresh,{maintenance:true}).ok);
            assert.equal(mem.getForgetVersion(),version);
          }
          return {text:'{"updates":[],"supersedeIds":[]}'};
        },
      };
      const result=await createWeeklyMemoryAuditor({
        isAcpBackend:()=>true,getAcpClient:()=>client,log(){},cleanupOldConversation:async()=>{},
      }).runAuditNow({...config,ownerQQ,dryRun:true});
      assert.ok(read(target).endsWith(fresh));
      if(phase==="outside"){
        assert.equal(result.ok,true,JSON.stringify(result));
        assert.equal(calls,2);
      } else {
        assert.equal(result.reason,"concurrent_edit",JSON.stringify(result));
        assert.equal(result.reviewedBatches,Number(phase==="next"));
        assert.equal(calls,1);
      }
    }
  });
});

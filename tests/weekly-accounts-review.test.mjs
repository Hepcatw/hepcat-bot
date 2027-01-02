import test from "node:test";
import assert from "node:assert/strict";
import { bot, isolate, peer } from "./support/sandbox.mjs";

test("quota, completion and interrupted weekly work cannot migrate between accounts",async t=>{
  const A=bot, B="10000002", ownerQQ="10000012";
  const {mem,db}=await isolate(t,{ownerQQ,dryRun:false,agentBackend:"acp"});
  process.env.HEPCAT_BACKEND="acp";
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {createWeeklyMemoryAuditor}=await import("../sidecars/gateway/lib/weekly-audit.mjs");
  const {getAppMeta:get,setAppMeta:set}=mem;
  const last="weekly_mem_audit_last_probe_at",cached="weekly_mem_audit_next_reset_ms";
  const done="weekly_mem_audit_done_reset_key",progress="weekly_mem_audit_progress";
  const key=(name,account)=>name+":"+account;
  const select=botQQ=>{
    if(loadConfig().botQQ!==botQQ) saveConfig({...loadConfig(),botQQ});
    saveConfig({...loadConfig(),botQQ,ownerQQ,dryRun:false,paused:false,agentBackend:"acp",
      allowedGroups:["123456","234567"]});
    assert.equal(loadConfig().botQQ,botQQ);
  };
  const now=Date.now(),soon=now+3600000,far=now+86400000;
  const scopes=["group:123456","group:234567"];
  const probes=[],starts=[],calls=[],errors=[];
  let onProbe,onCreate,onPrompt,opened=0,closed=0;
  const success={text:'{"updates":[],"supersedeIds":[]}'};
  const fail={text:"{",truncated:true};
  const client={
    async createSession(){onCreate?.();return "offline-"+(++opened);},
    async prompt(_sid,prompt){
      calls.push(scopes.find(s=>prompt.includes("["+s+"]")));
      return onPrompt?.(prompt) || success;
    },
  };
  const auditor=createWeeklyMemoryAuditor({
    isAcpBackend:()=>true, getAcpClient:()=>client,cleanupOldConversation:async()=>{closed++;},
    reports:{async queryQuotaSnapshot(_id,cfg){
      probes.push(cfg.botQQ);
      onProbe?.();
      return {raw:"Gemini\tWeekly\t0%\t"+new Date(far).toISOString()};
    }},
    log(msg,error){
      if(String(msg).includes("Tick error")) errors.push(error);
      // Avoid a real probe of the vector service if a tick wants to start.
      if(String(msg).includes("starting isolated audit")){
        starts.push(loadConfig().botQQ);
        saveConfig({...loadConfig(),paused:true});
      }
    },
  });
  const tick=()=>auditor.checkWeeklyMemoryAuditTick();
  // The production guard reads the live fixture, while dryRun on the call
  // explicitly suppresses both readiness checks and outbound notifications.
  const run=(resetKey,automatic=true)=>auditor.runAuditNow({...loadConfig(),dryRun:true},{resetKey,automatic});
  await t.test("an in-flight probe is discarded after account, owner or pause changes",async()=>{
    set(last,String(now)); set(cached,String(far)); set(last+":failed","1");
    for(const change of [()=>select(B),()=>saveConfig({...loadConfig(),ownerQQ:"10000014"}),
      ()=>saveConfig({...loadConfig(),paused:true})]){
      select(A);onProbe=change;
      await tick();
      for(const account of [A,B]){
        assert.equal(get(key(last,account)),"");
        assert.equal(get(key(cached,account)),"");
        assert.equal(get(key(last,account)+":failed"),"");
      }
    }
    onProbe=null;
    for(const account of [B,A,B,A]){select(account);await tick();}
    assert.deepEqual(probes,[A,A,A,B,A]);
    for(const account of [A,B]){
      assert.equal(get(key(cached,account)),String(far));
      assert.equal(get(key(last,account)+":failed"),"0");
    }
    assert.deepEqual(errors,[]);
  });
  await t.test("only a bound legacy marker is accepted and A to B to A preserves both completions",async()=>{
    select(A);set(key(cached,A),String(soon));set(key(cached,B),String(soon));
    set(done,String(soon));
    await tick();
    assert.deepEqual(starts,[A]);
    select(A);set(done,soon+":"+A);
    await tick();
    assert.equal(get(key(done,A)),soon+":"+A);
    select(B);await tick();
    assert.deepEqual(starts,[A,B]);
    select(B);
    assert.equal((await run(soon+":"+B)).ok,true);
    assert.equal(get(key(done,B)),soon+":"+B);
    set(done,"");
    for(const account of [A,B,A]){select(account);await tick();}
    assert.deepEqual(starts,[A,B]);
    assert.deepEqual(errors,[]);
  });
  for (const account of [A, B]) {
    select(account);
    for (let i=0;i<24;i++) assert.ok(mem.saveMemory({scope:scopes[i%2],subject:"远山",source:"rotation",tier:2,
      aboutQQ:peer,speakerQQ:peer,content:"周审合成记录第"+i+"项"}).id);
  }
  select(A);
  await t.test("legacy checkpoints resume only for their recorded owner, even when reset labels collide",async()=>{
    onPrompt=()=>calls.length===2 || calls.length===4 ? fail : success;
    assert.equal((await run("same-label")).reason,"model_unavailable");
    const [first,second]=calls;
    assert.ok(first && second && first!==second);
    const prior=get(key(progress,A));
    assert.equal(JSON.parse(prior).account,A);
    set(progress,prior);set(key(progress,A),"");
    select(B);
    assert.equal((await run("same-label")).reason,"model_unavailable");
    assert.deepEqual(calls,[first,second,first,second]);
    const other=get(key(progress,B));
    assert.equal(JSON.parse(other).account,B);
    select(A);
    assert.equal((await run("same-label")).ok,true);
    assert.deepEqual(calls,[first,second,first,second,second]);
    assert.equal(get(key(progress,B)),other);
    select(B);
    assert.equal((await run("same-label")).ok,true);
    assert.deepEqual(calls,[first,second,first,second,second,second]);
    assert.equal(get(key(progress,A)),"");
    assert.equal(get(key(progress,B)),"");
    assert.equal(get(key(done,A)),"same-label");
    assert.equal(get(key(done,B)),"same-label");
  });
  await t.test("changing account or owner before send or before commit discards automatic and manual work",async()=>{
    select(A);
    const n=calls.length;
    onCreate=()=>select(B);
    assert.equal((await run("during-create")).reason,"disabled");
    onCreate=null;
    assert.equal(calls.length,n);
    for(const automatic of [true,false]){
      select(A);
      onPrompt=()=>{saveConfig({...loadConfig(),ownerQQ:"10000015"});return success;};
      assert.equal((await run("during-model",automatic)).reason,"disabled");
      assert.equal(get(key(progress,A)),"");
      assert.equal(get(key(done,A)),"same-label");
    }
    assert.equal(opened,closed);
  });
  await t.test("an account switch while writing a checkpoint rolls the edited evidence back",async()=>{
    select(A);
    const id=db.prepare("SELECT id FROM memories WHERE scope=? AND obsolete=0 ORDER BY id LIMIT 1").get(calls[0]).id;
    db.prepare("UPDATE memories SET content='待补充' WHERE id=?").run(id);
    let changed=0;
    db.function("test_switch_during_write",()=>{
      changed++;
      assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(id).obsolete,1);
      select(B);return 0;
    });
    db.exec(`CREATE TEMP TRIGGER test_account_change AFTER UPDATE ON main.app_meta
      WHEN new.key='weekly_mem_audit_progress:${A}' AND new.value<>''
      BEGIN SELECT test_switch_during_write(); END;`);
    onPrompt=()=>({text:JSON.stringify({supersedeIds:[id]})});
    const result=await run("during-write");
    assert.equal(changed,1);
    assert.equal(result.reason,"disabled");
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(id).obsolete,0);
    assert.equal(get(key(progress,A)),"");
    assert.equal(get(key(done,A)),"same-label");
    assert.equal(get(key(done,B)),"same-label");
  });
});

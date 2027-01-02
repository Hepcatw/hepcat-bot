import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import test from "node:test";
import {fixture,isolate,root,config,peer,bot} from "./support/sandbox.mjs";

const gpt=config.agentBackend==="openai";
const cases=["basic","group","group-owner","noise","inline","work","work-busy","inflight","cold","none","delete","optout",
  "disabled","quota","fail","empty-result","double","repeat","message-race","privacy","replaced",
  "rotate-skip","rotate-new","rotate-race",...gpt?[]:["idle-skip","idle-race","idle-done"]];
for (const job of cases) test("owner /reset: "+job,t=>{
  const {env}=fixture(t,{ownerQQ:(job==="group" || job.startsWith("rotate-"))?"99999999":peer,dryRun:false,openaiWebSearchEnabled:true,
    memoryDistillEnabled:job!=="disabled",memoryOnDemandTools:false,episodicMemoryEnabled:true,workingMemoryTurns:10,
    memoryDistillDailyBatches:30,memoryGroupImpressionEnabled:false});
  const proc=spawnSync(process.execPath,["tests/support/gateway-fixture.mjs","manual-"+job],
    {cwd:root,env,encoding:"utf8",windowsHide:true,maxBuffer:4*1024*1024,timeout:16500});
  if (proc.status!==0) throw proc.error || Error(proc.stderr.slice(-2300));
  const d=JSON.parse(proc.stdout);
  const memory=d.packets.filter(p=>p.extracting);
  const noCharge=["group-owner","noise","inline","work","work-busy","cold","none","delete","optout","disabled","quota"].includes(job);
  const n=noCharge?0:job==="rotate-new"?2:1;
  assert.equal(memory.length,n);
  assert.equal(d.events.filter(e=>e.source==="rotation_memory").length,n);
  assert.equal(d.leak,false);
  assert.doesNotMatch(d.actions.join("\n"),/ROTATION_MEMORY|小林吃火锅从来不放|"facts"|无效的 JSON/);
  if (job==="replaced") assert.equal(d.afterReset,"replacement");
  else if (job==="message-race") {
    assert.ok(d.lateId>d.resetId);
    assert.equal(d.fence.reset_after,d.resetId);
    assert.ok(d.afterReset && d.afterReset!==d.old);
    assert.deepEqual(d.packets.map(p=>p.extracting),[false,false,true,false]);
    assert.match(d.packets.at(-1).text,/这条是重置后才到的新消息/);
    assert.doesNotMatch(JSON.stringify(memory),/这条是重置后才到的新消息/);
  } else assert.equal(d.afterReset,"");
  if (n) {
    assert.equal(memory[0].session,d.packets[0].session);
    assert.doesNotMatch(JSON.stringify(memory),/\/reset|已经到了下一轮|未完成新回合/);
    if (gpt) {
      assert.equal(memory[0].data.tool_choice,"none");
      assert.equal(memory[0].data.model,d.packets[0].data.model);
      assert.deepEqual(memory[0].data.tools,d.packets[0].data.tools);
      if (["basic","group"].includes(job)) {
        const accepted=d.packets[1].data;
        assert.deepEqual(memory[0].data.input.slice(0,-1),accepted.input.slice(0,-1));
        assert.deepEqual(memory[0].data.reasoning,accepted.reasoning);
        assert.equal(memory[0].data.prompt_cache_key,accepted.prompt_cache_key);
        assert.equal(JSON.stringify(memory[0].data.input).match(/我吃火锅从来不放香菜/g)?.length,1);
      }
    } else assert.equal(memory[0].session,d.old);
  }
  if (["basic","group","fail"].includes(job)) {
    const next=d.packets.at(-1);
    assert.ok(!next.extracting && next.session!==memory[0].session);
    assert.doesNotMatch(JSON.stringify(next),/ROTATION_MEMORY|"facts"|旧会话标记七二一|\/reset/);
    if (job!=="fail") {
      assert.match(next.text,/\[MEMORIES\] 小林\(10000009\)：TA吃火锅从来不放香菜/);
      assert.equal(d.cursor.lastLogId,0);
      assert.ok(d.completed.length===1 && d.completed[0]<d.resetId);
    } else {
      assert.equal(d.cursor.lastLogId,0);
      assert.ok(d.fence.pending_at_reset>0);
      assert.match(d.actions.join(""),/整理未完成/);
    }
  }
  if (["rotate-new","rotate-skip"].includes(job)) {
    assert.ok(d.recent && d.old!==d.recent);
    assert.equal(d.packets[2].extracting,false);
    if (job==="rotate-new") {
      assert.equal(memory[1].session,d.packets[2].session);
      assert.notEqual(memory[0].session,memory[1].session);
      assert.match(memory[1].text,/打本固定负责治疗/);
      assert.doesNotMatch(memory[0].text,/打本固定负责治疗/);
    }
  }
  if (job==="rotate-race" || job==="idle-race") {
    assert.equal(d.packets.length,2);
    assert.match(d.actions.join(""),/沿用本轮自动整理/);
  }
  if (["none","delete","idle-done","repeat"].includes(job)) assert.match(d.actions.at(-1),/已为空/);
  if (job==="double" || job==="repeat") assert.equal(d.actions.length,3);
  if (job==="work-busy" || job==="inflight") assert.equal(d.actions.length,2);
  const failed=["privacy","replaced","fail","empty-result"].includes(job);
  assert.equal(d.facts.filter(f=>f.source==="rotation").length,failed?0:n);
  if (job==="inline") assert.equal(d.facts.filter(f=>f.source==="inline").length,1);
});

test("failed manual pass and gapped history survive a later successful rotation",async t=>{
  const {mem,db}=await isolate(t,{ownerQQ:peer,dryRun:false,memoryDistillEnabled:true});
  const {loadConfig}=await import("../shared/config.mjs");
  const {flushRotationMemory}=await import("../shared/rotation-memory.mjs");
  const {distillChatKey}=await import("../shared/memory-distiller.mjs");
  const cfg=loadConfig(),chatKey="private:"+peer;
  const append=text=>mem.appendChatLog({chatKey,botId:bot,senderId:peer,senderName:"小林",text});
  const first=[append("我从小住在云南昆明"),append("我喜欢喝茶"),append("我的生日是九月五号")];
  const pass=(ids,prompt,timeoutMs=1000)=>flushRotationMemory({chatKey,cfg,existing:mem.getChatSession(chatKey),
    client:{prompt},reason:"private_manual_reset",evidenceIds:new Set(ids),openai:gpt,timeoutMs});
  mem.upsertChatSession(chatKey,"before","test",1);
  const resetId=append("/reset");
  const point=mem.captureChatResetPoint(chatKey);
  const answer=await pass(first,()=>new Promise(()=>{}),55);
  assert.equal(answer.skipped,"timeout");
  const next=append("我打本固定负责治疗");
  mem.deleteChatSession(chatKey,point);
  const fence=mem.getChatResetBoundary(chatKey);
  assert.equal(fence.reset_after,resetId);
  assert.equal(fence.pending_at_reset,first.at(-1));
  assert.ok(next>fence.reset_after);
  mem.upsertChatSession(chatKey,"next","test",1);
  let sent;
  const res=await pass([next],async (id,text,options)=>{
    sent={id,prompt:gpt?options.rotation.build([]).text:text};
    return {text:'{"facts":[]}'};
  });
  assert.equal(res.skipped,undefined);
  assert.equal(sent.id,"next");
  assert.doesNotMatch(sent.prompt,/昆明|喜欢喝茶|生日|\/reset/);
  assert.match(sent.prompt,/固定负责治疗/);
  assert.equal(res.saved,0);
  assert.equal(mem.getDistillCursor(chatKey).lastLogId,0);
  assert.equal(db.prepare("SELECT rotation_done FROM chat_log WHERE id=?").get(next).rotation_done,0);
  const scheduled=await distillChatKey(chatKey,cfg,{selfId:bot,afterLogId:0,force:true,
    customDistillFn:async text=>{
      assert.match(text,/昆明/);
      assert.match(text,/喜欢喝茶/);
      assert.match(text,/生日/);
      assert.match(text,/固定负责治疗/);
      assert.doesNotMatch(text,/\/reset/);
      return {facts:[]};
    }});
  assert.ok(scheduled.processed>0);
  assert.equal(mem.getDistillCursor(chatKey).lastLogId,next);
});

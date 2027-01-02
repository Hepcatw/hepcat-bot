import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import test from "node:test";
import {fixture, isolate, root, bot, peer} from "./support/sandbox.mjs";
import {evaluateSessionRotation, resolveChatIdleMin, resolveChatIdleMs, chatIdleReason} from "../sidecars/gateway/lib/session-rotation.mjs";

const options = {dryRun:false, ownerQQ:"99999999", memoryDistillEnabled:true, memoryOnDemandTools:false,
  memoryGroupImpressionEnabled:false, episodicMemoryEnabled:true, workingMemoryTurns:10,
  memoryDistillDailyBatches:30};
const statement = "我吃火锅从来不放香菜";
function simulate(t, job, extraCfg = {}) {
  const {env} = fixture(t,{...options, ownerQQ:job==="owner" ? peer : options.ownerQQ,
    memoryDistillEnabled:job!=="disabled",privateDebounceMs:job==="debounce" ? 260 : 0, ...extraCfg});
  const r = spawnSync(process.execPath,["tests/support/gateway-fixture.mjs","idle-"+job],
    {env,cwd:root,encoding:"utf8",windowsHide:true,timeout:18000,maxBuffer:4*1024*1024});
  if (r.status!==0) throw r.error || Error(r.stderr.slice(-2200));
  return JSON.parse(r.stdout);
}
for (const job of ["success","owner","group","reset-clock","clock-edge","early","error","empty","race","gap"]) {
  test("idle ACP gateway: " + job, t => {
    const d = simulate(t,job);
    const n = job==="reset-clock" ? 2 : 1;
    const resumed = job!=="gap";
    assert.equal(d.outgoing,n+Number(resumed));
    assert.equal(d.leaked,false);
    assert.equal(d.fenceKept,true);
    assert.ok(d.rows>=d.outgoing*2);
    assert.equal(d.after,"");
    assert.deepEqual(d.closed,[d.old]);
    const extract = d.packets.filter(p=>p.extracting);
    assert.equal(extract.length,1);
    assert.equal(extract[0].session,d.old);
    assert.equal(d.packets[n].extracting,true);
    assert.doesNotMatch(extract[0].text,/我吃火锅不放什么|北城|每周六去游泳/);
    const memEvents = d.events.filter(e=>e.source==="rotation_memory");
    assert.equal(memEvents.length,1);
    assert.equal(memEvents[0].cached_read_tokens,30);
    if (resumed) {
      assert.notEqual(d.packets.at(-1).session,d.old);
      assert.doesNotMatch(d.packets.at(-1).text,/ROTATION_MEMORY|"facts"|交接摘要/);
    }
    if (job==="error" || job==="empty") assert.equal(d.facts.length,0);
    else {
      assert.equal(d.facts.length,1);
      assert.equal(d.facts[0].source,"rotation");
      if (resumed) assert.match(d.packets.at(-1).text,/\[MEMORIES\] 小林\(10000009\)：TA吃火锅从来不放香菜/);
    }
    if (job==="gap") assert.deepEqual(d.marked,["@"+bot+statement]);
    assert.equal(d.through,0);
    assert.equal(d.marked.length,job==="error" || job==="empty"?0:1);
  });
}
for (const job of ["noise","inline","optout","replaced","dead","reset","paused","limit","missed","disabled"]) {
  test("idle ACP no new request: " + job, t => {
    const d=simulate(t,job);
    assert.equal(d.packets.some(p=>p.extracting),false);
    assert.equal(d.events.some(e=>e.source==="rotation_memory"),false);
    assert.equal(d.through,0);
    assert.equal(d.facts.length,job==="inline" ? 1 : 0);
    if (job==="replaced") assert.equal(d.after,"replacement");
    else assert.equal(d.after,"");
    if (job==="inline" || job==="noise") {
      assert.notEqual(d.packets.at(-1).session,d.old);
      assert.deepEqual(d.closed,[d.old]);
      assert.equal(d.fenceKept,true);
    }
  });
}

test("restart schedules only committed ordinary sessions for the current bot without loading ACP", t=>{
  assert.deepEqual(simulate(t,"startup"),{packets:[],closed:[],alarms:0,outgoing:0});
});

for (const job of ["debounce","group-debounce","inflight","group-unheard","wake","suspend"]) {
  test("10 minute ACP boundary: "+job,t=>{
    const d=simulate(t,job);
    const messages=d.packets.filter(p=>!p.extracting);
    assert.equal(messages.length,job==="group-unheard"?1:2);
    assert.equal(d.packets.filter(p=>p.extracting).length,job==="wake"?1:0);
    if (job==="wake") assert.equal(d.packets[1].session,d.old);
    if (["wake","suspend","group-unheard"].includes(job)) {
      assert.deepEqual(d.closed,[d.old]);
      if(job!=="group-unheard") assert.notEqual(messages.at(-1).session,d.old);
    } else {
      assert.deepEqual(d.closed,[]);
      assert.ok(messages.every(p=>p.session===d.old));
    }
  });
}

test("ordinary 10 minute expiry preserves the hot-session caps and work thresholds",()=>{
  const evaluate=(chatKey,isOwnerPrivate,idleMs,turnCount=1,lastCtxTokens=0)=>evaluateSessionRotation({
    existing:{conversationId:"test",turnCount},chatKey,isOwnerPrivate,idleMs,lastCtxTokens,
  }).reason;
  const dm="private:"+peer;
  for (const [key,owner] of [[dm,true],[dm,false],["group:123456",false]]) {
    assert.equal(evaluate(key,owner,599999),"");
    assert.equal(evaluate(key,owner,600000),owner||key===dm?"private_idle_10m":"group_idle_10m");
    if(!owner) {
      assert.equal(evaluate(key,owner,0,100),"group_hard_limit");
      assert.equal(evaluate(key,owner,0,2,100000),"group_hard_limit");
    }
  }
  assert.equal(evaluate(dm,true,0,120,256000),"");
  assert.equal(evaluate(dm+":work",true,600000),"");
  assert.equal(evaluate(dm+":work",true,900000,1,256000),"private_work_fat_256k_idle");
  assert.equal(evaluate(dm+":work",true,1800000),"");
  assert.equal(evaluate(dm+":work",true,1800001),"private_work_idle_30m");
});

test("custom chatIdleRotateMin clamps 1..1440, updates rotation reasons, and reschedules live gateway alarms", async t => {
  assert.equal(resolveChatIdleMin(), 10);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: "" }), 10);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: null }), 10);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: "abc" }), 10);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: 0 }), 1);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: -5 }), 1);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: 3.6 }), 4);
  assert.equal(resolveChatIdleMin({ chatIdleRotateMin: 2000 }), 1440);
  assert.equal(resolveChatIdleMs({ chatIdleRotateMin: 3 }), 180000);
  assert.equal(chatIdleReason("group:123456", { chatIdleRotateMin: 25 }), "group_idle_25m");
  assert.equal(chatIdleReason("private:" + peer, { chatIdleRotateMin: 25 }), "private_idle_25m");
  assert.equal(chatIdleReason("private:" + peer + ":work", { chatIdleRotateMin: 25 }), "");

  const evalCustom = (chatKey, idleMs, chatIdleRotateMin) => evaluateSessionRotation({
    existing: { conversationId: "test", turnCount: 1 },
    chatKey,
    isOwnerPrivate: false,
    idleMs,
    lastCtxTokens: 0,
    cfg: { chatIdleRotateMin },
  }).reason;
  assert.equal(evalCustom("group:123456", 179999, 3), "");
  assert.equal(evalCustom("group:123456", 180000, 3), "group_idle_3m");
  assert.equal(evalCustom("private:" + peer, 1799999, 30), "");
  assert.equal(evalCustom("private:" + peer, 1800000, 30), "private_idle_30m");

  await t.test("gateway arms custom chatIdleRotateMin, normalizes config, and extends armed alarm live", st => {
    const d = simulate(st, "custom", { chatIdleRotateMin: 3 });
    assert.equal(d.outgoing, 2);
    assert.equal(d.leaked, false);
    assert.equal(d.after, "");
    assert.deepEqual(d.closed, [d.old]);
    assert.equal(d.packets.filter(p => p.extracting).length, 1);
    assert.equal(d.facts.length, 1);
    assert.equal(d.facts[0].source, "rotation");
  });
});

test("local candidate screen and shared scheduled cursor", async t => {
  const {db,mem}=await isolate(t,{...options,allowAllGroups:true});
  const {loadConfig}=await import("../shared/config.mjs");
  const {flushRotationMemory,hasNewMemoryCandidate}=await import("../shared/rotation-memory.mjs");
  const {distillChatKey}=await import("../shared/memory-distiller.mjs");
  const cfg=loadConfig(), key="group:654321";
  const candidate=(text,existing=[])=>hasNewMemoryCandidate({chatKey:key,existing,
    humanEntries:[{sid:peer,name:"小林",text}]});
  await t.test("plans, corrections and durable preferences only",()=>{
    for (const s of ["下周六打本","改成周日","改到东门","以后叫我小桥","记住我家猫叫毛球","我喜欢喝冰美式",
      "花生过敏","我打本固定负责治疗","我现在住在昆明","我生日是六月二日","下周六见","取消周日的聚会",statement]) {
      assert.equal(candidate(s),true,s);
    }
    for (const s of ["我在吃饭，今天挺热闹的","今天吃饭了","今天打本好好玩","今天的饭很好吃","我在开会",
      "还记得我喜欢什么吗？","要不要改成周日","假如我喜欢吃鱼","听说我打本改到周日","给我刷好感度",
      "你记得我家猫叫什么吗","[引用] 我固定每周去跑步","/记住我喜欢喝茶","哈哈哈","谢谢你"]) {
      assert.equal(candidate(s),false,s);
    }
    const saved={status:"fact",scope:key,about_qq:peer,content:"小林吃火锅从来不放香菜"};
    assert.equal(candidate(statement,[saved]),false);
    assert.equal(candidate("@"+bot+" 记住我吃火锅从来不放香菜。",[saved]),false);
    assert.equal(candidate(statement,[{...saved,scope:"private:"+peer}]),true);
    assert.equal(candidate(statement,[{...saved,about_qq:"123456789"}]),true);
    assert.equal(candidate("改成周日",[{...saved,content:"改成周六"}]),true);
    assert.equal(candidate("我喜欢吃香菜",[{...saved,content:"小林不喜欢吃香菜"}]),true);
    assert.equal(candidate("我固定跑15公里",[{...saved,content:"我固定跑1.5公里"}]),true);
  });
  const append=(chatKey,text)=>mem.appendChatLog({chatKey,senderId:peer,senderName:"小林",text,botId:bot});
  const collect=(chatKey,ids,answer)=> {
    mem.upsertChatSession(chatKey,"active-"+chatKey,"stamp",2);
    return flushRotationMemory({chatKey,cfg,existing:mem.getChatSession(chatKey),
      client:{prompt:answer},reason:"group_idle_10m",evidenceIds:new Set(ids)});
  };
  const empty=async()=>({text:'{"facts":[]}'});
  const accept=async()=>({text:JSON.stringify({facts:[{speaker:peer,quote:statement,text:statement}]})});
  await t.test("scheduled job does not receive an already covered row or skip earlier ambient messages",async()=>{
    const id1=append(key,"我平时喜欢玩桌游，周末固定和朋友在东街玩桌游");
    const id2=append(key,statement);
    const id3=append(key,"我最喜欢的运动是游泳，每周会去两三次游泳馆");
    const id4=append(key,"我现在住在龙湖区西边，平时在学校上学");
    let calls=0;
    const first=await collect(key,[id2],async(id,text)=>{
      calls++;
      assert.match(text,/不放香菜/);
      assert.doesNotMatch(text,/桌游|游泳馆|龙湖区/);
      return accept();
    });
    assert.equal(calls,1);
    assert.equal(first.nextCursor,0);
    assert.deepEqual(mem.getChatLogsAfter(key).map(r=>r.id),[id1,id2,id3,id4]);
    assert.equal(mem.listDistillCandidates(3,10).find(c=>c.chatKey===key).newCount,3);
    const second=await collect(key,[id2],async()=>{calls++;return empty();});
    assert.equal(second.skipped,"no_evidence");
    const normal=await distillChatKey(key,cfg,{force:true,selfId:bot,afterLogId:0,customDistillFn:async text=>{
      calls++;
      assert.match(text,/桌游/);
      assert.match(text,/游泳馆/);
      assert.match(text,/龙湖区/);
      assert.match(text.split("[聊天记录]")[0],/不放香菜/);
      assert.doesNotMatch(text.split("[聊天记录]")[1],/不放香菜/);
      return {facts:[]};
    }});
    assert.equal(calls,2);
    assert.equal(normal.nextCursor,id4);
    assert.equal(mem.getDistillCursor(key).lastLogId,id4);
    assert.equal(mem.listDistillCandidates(1,10).some(c=>c.chatKey===key),false);
  });
  await t.test("no evidence, no valuable signal or already processed means zero model and quota use",async()=>{
    const other="group:654322";
    let calls=0;
    const before=mem.getDailyDistillBatches().count;
    const low=append(other,"今天吃饭了");
    const no=await collect(other,[low],async()=>{calls++;return empty();});
    assert.equal(no.skipped,"no_new_facts");
    assert.equal(mem.getDailyDistillBatches().count,before);
    const high=append(other,"改成周日");
    const pass=await collect(other,[low,high],async()=>{calls++;return empty();});
    assert.equal(pass.nextCursor,0);
    assert.deepEqual(mem.getChatLogsAfter(other,0,10,undefined,true).map(r=>r.id),[low,high]);
    assert.equal(mem.getDailyDistillBatches().count,before+1);
    const scheduled=await distillChatKey(other,cfg,{selfId:bot,afterLogId:0,force:true,customDistillFn:async()=>{calls++;return {facts:[]};}});
    assert.equal(scheduled.processed,2);
    assert.equal(calls,2);
    assert.equal(mem.getDistillCursor(other).lastLogId,high);
  });
  await t.test("unrelated account/session, opt-out and failed writes never consume data",async()=>{
    const k="group:654323";
    append(k,"我叫留在这里");
    const id=append(k,statement);
    const start=mem.getDailyDistillBatches().count;
    db.exec("CREATE TEMP TRIGGER reject_idle BEFORE UPDATE OF rotation_done ON chat_log BEGIN SELECT RAISE(ABORT,'test'); END;");
    try {
      const res=await collect(k,[id],accept);
      assert.equal(res.skipped,"failed");
      assert.equal(mem.getDailyDistillBatches().count,start);
      assert.equal(mem.getDistillCursor(k).lastLogId,0);
      assert.equal(db.prepare("SELECT rotation_done FROM chat_log WHERE id=?").get(id).rotation_done,0);
    } finally {db.exec("DROP TRIGGER reject_idle");}
    const old=mem.getChatSession(k);
    assert.equal(mem.retireChatSession(k,old,"99999999"),false);
    mem.upsertChatSession(k,old.conversationId,old.personaId,3);
    assert.equal(mem.retireChatSession(k,old,bot),false);
    assert.equal(mem.getChatSession(k).turnCount,3);
    mem.setNoMemoryUser(peer,true);
    let calls=0;
    await collect(k,[id],async()=>{calls++;return empty();});
    assert.equal(calls,0);
  });
});

import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import test from "node:test";
import {fixture, isolate, root, config, bot, peer} from "./support/sandbox.mjs";

const gpt = config.agentBackend === "openai";
const model = gpt ? "gpt-6.3-astra" : "gemini-4-neon-low";
const options = {dryRun:false,ownerQQ:"99999999",openaiModel:model,openaiWebSearchEnabled:true,
  memoryDistillEnabled:true,memoryOnDemandTools:false,memoryGroupImpressionEnabled:false,episodicMemoryEnabled:true,workingMemoryTurns:10};

for (const job of ["rotate","rotate-error"]) test("gateway rotates after exactly one silent old-session memory pass: "+job, t => {
  const {env} = fixture(t,options);
  const res=spawnSync(process.execPath,["tests/support/gateway-fixture.mjs",job],
    {env,cwd:root,encoding:"utf8",windowsHide:true,timeout:18000,maxBuffer:4*1024*1024});
  if (res.status!==0) throw res.error || Error(res.stderr.slice(-1500));
  const data=JSON.parse(res.stdout);
  const {packets,events,facts}=data;
  assert.equal(data.outgoing,4);
  assert.equal(data.leaked,false);
  assert.equal(data.consumedNew,false);
  assert.ok(data.changed && data.unchanged);
  assert.deepEqual(data.turns,[2,1,2]);
  assert.deepEqual(packets.map(p=>p.extracting),[false,false,true,false,false]);
  const [first,last,memory,next,later]=packets;
  assert.ok(first.session && last.session && memory.session && next.session);
  assert.equal(first.session,last.session);
  assert.equal(memory.session,last.session);
  assert.notEqual(next.session,last.session);
  assert.equal(next.session,later.session);
  assert.doesNotMatch(JSON.stringify(memory),/新消息标记/);
  assert.doesNotMatch(next.text,/ROTATION_MEMORY|交接摘要|"facts"/);
  assert.match(next.text,/新消息标记/);
  assert.deepEqual(events.map(e=>e.source),["chat","chat","rotation_memory","chat","chat"]);
  assert.equal(events[2].cached_read_tokens,30);
  if(gpt){
    assert.equal(memory.data.tool_choice,"none");
    assert.deepEqual(memory.data.tools,last.data.tools);
    assert.deepEqual(memory.data.reasoning,last.data.reasoning);
    assert.equal(memory.data.model,last.data.model);
    assert.deepEqual(memory.data.input.slice(0,-1),last.data.input.slice(0,-1));
    assert.doesNotMatch(memory.text,/我吃火锅从来不放香菜/);
    assert.match(memory.text,/鸳鸯锅/);
    assert.equal(JSON.stringify(memory.data.input).match(/我吃火锅从来不放香菜/g)?.length,1);
  }
  if (job==="rotate") {
    assert.equal(facts.length,1);
    assert.equal(facts[0].source,"rotation");
    assert.match(next.text,/\[MEMORIES\] 小林\(10000009\)：TA吃火锅从来不放香菜/);
    assert.equal(data.through,0);
    assert.deepEqual(data.accounted,["601"]);
  } else {
    assert.equal(facts.length,0);
    assert.equal(data.through,0);
  }
});

test("Rotation writes only valid, visible facts and leaves failures retryable", async t => {
  const {db,mem} = await isolate(t,{...options,allowAllGroups:true});
  const {loadConfig}=await import("../shared/config.mjs");
  const {flushRotationMemory}=await import("../shared/rotation-memory.mjs");
  const {distillChatKey}=await import("../shared/memory-distiller.mjs");
  const cfg=loadConfig();
  const statement="我习惯用手摇磨豆机磨咖啡";
  const fact={speaker:peer,quote:statement,text:"小林习惯用手摇磨豆机磨咖啡",tier:3};
  const respond=(facts=[fact])=>({text:JSON.stringify({facts}),usage:{inputTokens:123,outputTokens:24,totalTokens:147}});
  const count=key=>db.prepare("SELECT count(*) n FROM memories WHERE obsolete=0 AND scope=?").get(key).n;
  const cursor=key=>mem.getDistillCursor(key).lastLogId;
  let seq=400000;
  function room(){
    const chatKey="group:"+(++seq);
    const append=(text,over={})=>mem.appendChatLog({chatKey,senderId:peer,senderName:"小林",text,botId:bot,...over});
    const start=()=>{
      mem.upsertChatSession(chatKey,"old-"+seq,"sample",100);
      return mem.getChatSession(chatKey);
    };
    const run=(prompt,over={})=>flushRotationMemory({chatKey,cfg,existing:mem.getChatSession(chatKey),
      client:{prompt},reason:"group_hard_limit",openai:gpt,model,...over});
    return {chatKey,append,start,run};
  }
  await t.test("same short inline rule in the two chat agents", async()=>{
    const fs=await import("node:fs");
    const file=gpt?"shared/openai-client.mjs":"shared/workspace.mjs";
    const code=fs.readFileSync(file,"utf8");
    const rules=code.split("\n").filter(l=>l.includes("3. 只记主人和群友"));
    assert.ok(rules.length>0);
    for(const line of rules){
      assert.match(line,/<mem:级别\|内容>.*永久\/重要\/一般\/小事/);
      assert.ok(line.length<95);
    }
    assert.doesNotMatch(code,/假装转账|背包\/货币|好感度由后台自动结算/);
  });
  await t.test("ignore disabled, isolated, stale, non-policy and empty sessions",async()=>{
    const {chatKey,append,start,run}=room();
    let calls=0;
    const provider=async()=>{calls++;return respond()};
    start();
    await run(provider);
    append(statement);
    start();
    for(const reason of ["","restore_from_ledger","persona_changed","no_session","ephemeral_isolated","manual_reset"]) await run(provider,{reason});
    for(const off of [{dryRun:true},{paused:true},{memoryDistillEnabled:false},{allowAllGroups:false,allowedGroups:[]}]) {
      await run(provider,{cfg:{...cfg,...off}});
    }
    await run(provider,{isAborted:()=>true});
    await run(provider,{chatKey:"private:"+peer+":work",reason:"private_work_idle_30m"});
    await run(provider,{chatKey:"mc:123456"});
    assert.equal(calls,0);
    assert.equal(cursor(chatKey),0);
    assert.equal(count(chatKey),0);
  });
  await t.test("account and reset boundary, invisible messages, invalid facts, and deduplication",async()=>{
    const {chatKey,append,start,run}=room();
    append("上次会话已经清空");
    start();
    mem.deleteChatSession(chatKey);
    append("另一个账号的秘密",{botId:"10000088"});
    append("不可见的秘密",{visible:false});
    append("机器人说的秘密",{senderId:"10000078",isBot:true});
    const missed=append("我正在计划学习滑雪");
    const last=append(statement);
    const old=start();
    const incoming=append("刚到的新提问");
    let calls=0,task="";
    const provider=async(sid,instruction,opts)=>{
      assert.equal(sid,old.conversationId);
      task=gpt?opts.rotation.build([]).text:instruction;
      calls++;
      return respond([
        {...fact,speaker:bot},{...fact,speaker:"10000088"},
        {...fact,quote:"从未说过"}, {...fact,text:"小林只喝茉莉花茶"},
        {...fact,text:"小林不习惯用手摇磨豆机磨咖啡"},
        {...fact,text:"小林习惯用电动磨豆机磨咖啡"},
        {...fact,text:"小林习惯用手摇磨豆机磨咖啡，住在710号"},
        fact, fact,
      ]);
    };
    const over={batchItems:[{logId:incoming,senderId:peer}]};
    const out=await run(provider,over);
    assert.equal(out.saved,1);
    assert.equal(count(chatKey),1);
    assert.equal(cursor(chatKey),0);
    assert.deepEqual(db.prepare("SELECT id FROM chat_log WHERE rotation_done=1 AND chat_key=?").all(chatKey).map(r=>r.id),[last]);
    assert.equal(mem.getChatLogsAfter(chatKey,0,50,undefined,true).some(r=>r.id===missed),true);
    assert.doesNotMatch(task,/秘密|刚到的新提问|上次会话/);
    assert.match(task,/手摇磨豆机/);
    assert.match((await run(provider,{...over,evidenceIds:new Set([last])})).skipped,/empty|no_evidence|up_to_date/);
    assert.equal(calls,1);
    assert.equal(mem.getChatSession(chatKey).conversationId,old.conversationId);
    assert.equal(db.prepare("SELECT quote FROM memories WHERE scope=?").get(chatKey).quote,statement);
    assert.equal(db.prepare("SELECT count(*) n FROM chat_impressions WHERE chat_key=?").get(chatKey).n,0);
  });
  await t.test("provider response cannot save recalled, reset, blocked, edited, or forgotten evidence",async()=>{
    for(const action of ["withdraw","reset","forget","edit","switch","opt_out"]){
      const {chatKey,append,start,run}=room();
      const senderId=action==="opt_out"?"12340044":peer;
      const id=append(statement,{senderId});
      start();
      let ran=false;
      await run(async()=>{
        ran=true;
        if(action==="withdraw") db.prepare("UPDATE chat_log SET memory_visible=0 WHERE id=?").run(id);
        if(action==="reset") mem.deleteChatSession(chatKey);
        if(action==="forget") mem.bumpForgetVersion();
        if(action==="edit") db.prepare("UPDATE chat_log SET text='已经改口' WHERE id=?").run(id);
        if(action==="switch") mem.upsertChatSession(chatKey,"different","sample",1);
        if(action==="opt_out") mem.setNoMemoryUser(senderId,true);
        return respond([{...fact,speaker:senderId}]);
      });
      assert.equal(ran,true,action);
      assert.equal(count(chatKey),0,action);
      assert.equal(cursor(chatKey),0,action);
    }
  });
  await t.test("timeout releases the lock and late replies cannot write",async()=>{
    const {chatKey,append,start,run}=room();
    append(statement);
    start();
    let release,cancelled=0;
    const client={prompt:()=>new Promise(res=>{release=res}),cancelTurn:()=>{cancelled++}};
    const slow=run(null,{client,timeoutMs:100});
    assert.equal((await run(async()=>respond())).skipped,"busy");
    const result=await slow;
    assert.equal(result.skipped,"timeout");
    assert.equal(cancelled,1);
    assert.equal(cursor(chatKey),0);
    assert.equal(count(chatKey),0);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal((await run(async()=>respond([]))).saved,0);
    release(respond());
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(count(chatKey),0);
    assert.equal(cursor(chatKey),0);
    assert.ok(mem.getChatLogsAfter(chatKey,0,50,undefined,true).length>0);
  });
  await t.test("existing scheduled extraction wins the lease and avoids a second request",async()=>{
    const {chatKey,append,start,run}=room();
    append(statement);
    append("我的家乡在云南昆明，小时候住在老街附近");
    const last=append("我最喜欢的运动是滑雪，每年冬天都会去");
    start();
    let finish,calls=0;
    const pending=distillChatKey(chatKey,cfg,{force:true,selfId:bot,afterLogId:0,
      customDistillFn:()=>new Promise(resolve=>{finish=resolve})});
    const flushing=run(async()=>{calls++;return respond()});
    assert.equal(typeof finish,"function");
    finish({facts:[]});
    await pending;
    assert.equal((await flushing).skipped,"up_to_date");
    assert.equal(cursor(chatKey),last);
    assert.equal(calls,0);
  });
  await t.test("a failed SQLite write rolls back the fact, quota and cursor",async()=>{
    const {chatKey,append,start,run}=room();
    append(statement);
    start();
    const before=mem.getDailyDistillBatches().count;
    db.exec("CREATE TEMP TRIGGER abort_flush BEFORE UPDATE OF rotation_done ON chat_log BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
    try{
      assert.equal((await run(async()=>respond())).skipped,"failed");
      assert.equal(count(chatKey),0);
      assert.equal(cursor(chatKey),0);
      assert.equal(mem.getDailyDistillBatches().count,before);
    }finally{ db.exec("DROP TRIGGER abort_flush"); }
    assert.equal((await run(async()=>respond())).saved,1);
    assert.equal(count(chatKey),1);
    assert.equal((await run(async()=>respond(),{cfg:{...cfg,memoryDistillDailyBatches:1}})).skipped,"daily_budget");
  });
  await t.test("large backlog never expands a GPT request without limit or skips unseen history",async()=>{
    const {chatKey,append,start,run}=room();
    for(let i=0;i<120;i++)append("我打算在周末去郊外"+i+"，"+"散步".repeat(119));
    append(statement);
    start();
    let task="";
    const res=await run(async(s,t,opts)=>{
      task=opts.rotation.build([]).text;
      return respond();
    },{openai:true});
    assert.ok(task.length<26000);
    assert.match(task,/手摇磨豆机/);
    assert.equal(res.saved,1);
    assert.equal(cursor(chatKey),0);
  });
});

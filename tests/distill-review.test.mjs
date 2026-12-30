import test from "node:test";
import assert from "node:assert/strict";
import { bot, config, isolate, peer } from "./support/sandbox.mjs";

test("scheduled extraction keeps traceable context without inventing claims", async t=>{
  const cfg={...config,allowAllGroups:true,memoryGroupImpressionEnabled:true};
  const {mem,db}=await isolate(t,cfg);
  const {distillChatKey,filterEntriesForDistill,runMemoryMaintenanceCycle}=await import("../shared/memory-distiller.mjs");
  const asker="10000007", stranger="10000008";
  let nextGroup=801000;
  const fresh=()=>"group:"+(nextGroup++);
  const say=(chatKey,senderId,text,extra={})=>mem.appendChatLog({chatKey,senderId,
    senderName:senderId===peer?"小林":senderId===asker?"小舟":"小白",botId:bot,text,...extra});
  const facts=scope=>db.prepare("SELECT content,quote,speaker_qq,about_qq,status,said_at FROM memories WHERE scope=? AND obsolete=0 ORDER BY id").all(scope);
  const extract=(chatKey,customDistillFn,options={})=>distillChatKey(chatKey,cfg,
    {afterLogId:0,selfId:bot,force:true,customDistillFn,...options});
  const when=Date.UTC(2026,9,13,4);
  const stamp=(id,time)=>db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(time,id);

  await t.test("literal mentions retain the original short answer, with no inference from adjacency",()=>{
    for(const text of ["对的","不去","@"+asker+" 对的","@"+asker+"不去","＠"+asker+"，对的！"]){
      const keep=filterEntriesForDistill([{sid:asker,text:"明天去打网球吗？",ts:when},
        {sid:peer,text,ts:when+1000}],{isGroupChat:true});
      assert.equal(keep.length,2,text);
      assert.equal(keep[1].text,text);
      assert.ok(keep[1].contextualAnswer);
      assert.equal(keep[1].confirmation,undefined);
    }
  });

  const question="@"+peer+" 你明天去打网球吗？";
  const exercise=async ({asked=question,answer="不去",address=asker,ref="352",at=when,delay=3000,
    change=null,claim="小林明天不去打网球",extra={},filler=false,echo=false,source=asker}={})=>{
    const scope=fresh();
    const q=say(scope,source,asked,{messageId:"352"});
    stamp(q,at);
    if(filler) say(scope,stranger,"我喜欢周末骑自行车看湖边风景");
    if(echo) say(scope,stranger,asked,{messageId:"352"});
    const body=address?"@"+address+" "+answer:answer;
    const r=say(scope,peer,body,{messageId:"353",replyToId:ref});
    stamp(r,at+delay);
    let sent="";
    const res=await extract(scope,async transcript=>{
      sent=transcript;
      if(change) change(q,r);
      return {facts:[{speaker:peer,about_qq:peer,text:claim,quote:answer,status:"fact",tier:2,...extra}]};
    });
    return {scope,res,sent,rows:facts(scope),body,at:at+delay};
  };

  await t.test("a directed, timely, native same-room reply can confirm the exact statement or decline the stated activity",async()=>{
    for(const input of [{},{answer:"对的",claim:"小林明天去打网球"},
      {address:"",answer:"是的",asked:"@"+peer+" 你喜欢喝绿茶吗？",claim:"小林喜欢喝绿茶"}]){
      const {rows,res,sent,body,at}=await exercise(input);
      assert.equal(res.saved,1,JSON.stringify(res));
      assert.equal(rows[0].speaker_qq,peer);
      assert.equal(rows[0].about_qq,peer);
      assert.equal(rows[0].quote,body);
      assert.equal(rows[0].said_at,at);
      assert.match(sent,/核实的群引用/);
      assert.ok(rows[0].content.includes(input.claim || "小林明天不去打网球"));
    }
  });

  await t.test("incomplete evidence, ambiguity, unrelated people, invented details or lost references cannot commit",async()=>{
    for(const input of [
      {ref:""},{ref:"865"},{address:stranger},{asked:"明天去打网球吗？"},
      {asked:"@"+stranger+" 明天去打网球吗？"},{asked:"@"+peer+" 你明天不去打网球吗？"},
      {asked:"@"+peer+" 如果明天有空去打网球吗？"},{asked:"@"+peer+" 你明天去打网球还是游泳？"},
      {source:peer,address:peer},{source:bot,address:bot},{echo:true},
      {delay:-1},{delay:180001},{at:Date.UTC(2026,9,13,15,59,59),delay:2000},
      {answer:"对的"},{claim:"小林明天不去打篮球"},{claim:"小林后天不去打网球"},
      {extra:{quote:"对的"}},{extra:{about_qq:asker}},{extra:{tier:0}},
      {extra:{validUntil:"2099-02-01"}},{extra:{op:"outdated",id:1}},
    ]){
      const {rows}=await exercise({...input,filler:true});
      assert.equal(rows.length,0,JSON.stringify(input));
    }
    const changed=await exercise({change:(_q,r)=>db.prepare("UPDATE chat_log SET reply_to_id='' WHERE id=?").run(r)});
    assert.equal(changed.res.skipped,"evidence_changed");
    assert.equal(changed.rows.length,0);
    assert.equal(mem.getDistillCursor(changed.scope).lastLogId,0);
  });

  await t.test("third-party mood remains distinct from the identified speaker",async()=>{
    const scope=fresh();
    const items=[["小林喜欢夜跑","joke"],["小林爱喝咖啡","guess"],["小林喜欢游泳","fact"]];
    say(scope,asker,items[0][0]);
    say(scope,peer,"我喜欢到公园散步");
    for(const [text] of items.slice(1)) say(scope,asker,text);
    const res=await extract(scope,async()=>({facts:items.map(([text,status])=>
      ({text,quote:text,status,speaker:asker,about_qq:peer,tier:2}))}));
    const rows=facts(scope);
    assert.equal(res.saved,3,JSON.stringify(res));
    assert.deepEqual(rows.map(r=>r.status),["joke","guess","hearsay"]);
    assert.ok(rows.every(r=>r.speaker_qq===asker && r.about_qq===peer));
  });

  await t.test("ordinary cursor stays forward while explicit replay remains available", async()=>{
    const scope=fresh();
    const id=say(scope,peer,"我每周都喜欢去骑行");
    let calls=0;
    const summarize=async()=>{calls++; return {facts:[]};};
    assert.equal((await extract(scope,summarize)).processed,1);
    assert.equal(mem.getDistillCursor(scope).lastLogId,id);
    assert.equal((await extract(scope,summarize)).processed,0);
    assert.equal((await extract(scope,summarize,{afterLogId:undefined})).processed,1);
    assert.equal(calls,2);
  });


  await t.test("same evidence changes abort the transaction, unrelated maintenance and profile fan-out do not",async()=>{
    for(const action of ["revise","archive","promote","other"]){
      const key=fresh(), other=fresh(), before=Date.now()-3600000;
      const add=scope=>mem.saveMemory({scope,aboutQQ:peer,speakerQQ:peer,subject:"小林",
        content:"小林喜欢骑车兜风",source:"rotation",tier:2,saidAt:before}).id;
      const id=add(key), otherId=add(other);
      const phrase="我喜欢去海边散步";
      const line=say(key,peer,phrase);
      const start=mem.getForgetVersion(), count=mem.getDailyDistillBatches().count;
      const result=await extract(key,async prompt=>{
        assert.ok(prompt.includes("#"+id+" "));
        if(action==="revise") assert.ok(mem.updateMemoryContent(id,"小林习惯清晨慢跑",{maintenance:true}).ok);
        if(action==="archive") assert.ok(mem.supersedeMemory(id,0,{maintenance:true,allowedScope:key}).ok);
        if(action==="promote") db.prepare("UPDATE memories SET tier=0 WHERE id=?").run(id);
        if(action==="other") {
          assert.ok(mem.updateMemoryContent(otherId,"小林在另一群聊骑行路线",{maintenance:true}).ok);
          mem.saveUserProfile({userId:peer,impression:"另一群更新的独立介绍"});
        }
        assert.equal(mem.getForgetVersion(),start);
        return {facts:[{op:"update",id,speaker:peer,about_qq:peer,quote:phrase,text:"小林喜欢去海边散步"}]};
      });
      const row=db.prepare("SELECT obsolete,content FROM memories WHERE id=?").get(id);
      if(action==="other"){
        assert.equal(result.updated,1,JSON.stringify(result));
        assert.equal(mem.getDistillCursor(key).lastLogId,line);
        assert.match(row.content,/去海边散步/);
      } else {
        assert.equal(result.skipped,"evidence_changed",action);
        assert.equal(mem.getDailyDistillBatches().count,count);
        assert.equal(mem.getDistillCursor(key).lastLogId,0);
        assert.doesNotMatch(row.content,/去海边散步/);
        if(action==="revise") assert.match(row.content,/清晨慢跑/);
        if(action==="archive") assert.equal(row.obsolete,1);
      }
    }
  });

  await t.test("the prior profile actually displayed in a private prompt is checked on return",async()=>{
    const uid="10000452", key="private:"+uid;
    mem.saveUserProfile({userId:uid,nickname:"小白",impression:"先前爱喝绿茶"});
    say(key,uid,"我喜欢散步去图书馆");
    const result=await extract(key,async prompt=>{
      assert.match(prompt,/先前爱喝绿茶/);
      mem.saveUserProfile({userId:uid,impression:"已改成爱喝红茶"});
      return {facts:[],people:[{qq:uid,impression:"喜欢散步去图书馆"}]};
    });
    assert.equal(result.skipped,"evidence_changed");
    assert.equal(mem.getDistillCursor(key).lastLogId,0);
    assert.equal(mem.getUserProfile(uid).impression,"已改成爱喝红茶");
  });

  await t.test("a hidden source cannot overwrite an old profile and a clean snippet remains independently usable",async()=>{
    const {loadConfig,saveConfig}=await import("../shared/config.mjs");
    const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
    const old=fresh(), recent=fresh(), uid="10000571", source="10000572";
    const oldLine="我喜欢画水彩画", newLine="我喜欢喝薄荷茶";
    const first=say(old,uid,oldLine);
    const oldWrite=await extract(old,async()=>({facts:[],people:[{qq:uid,impression:oldLine.slice(1)}]}));
    assert.equal(oldWrite.profiles,1);
    assert.equal(mem.getUserProfile(uid).impression,oldLine.slice(1));
    saveConfig({...loadConfig(),memoryLeftGroups:[old.slice(6)]});
    try {
      assert.equal(mem.getPromptProfile(uid).impression,"");
      const second=say(recent,uid,newLine);
      const existing=mem.saveMemory({scope:recent,aboutQQ:uid,speakerQQ:source,
        content:"小白会画速写",source:"rotation",tier:2,status:"hearsay"});
      assert.ok(existing.id);
      const latest=await extract(recent,async prompt=>{
        assert.doesNotMatch(prompt,/水彩画/);
        assert.ok(prompt.includes("#"+existing.id+" "));
        return {facts:[],profiles:[{userId:uid,impression:newLine.slice(1)}],chat:{impression:"在讨论薄荷茶"}};
      });
      assert.equal(latest.profiles,1,JSON.stringify(latest));
      assert.equal(latest.impressions,1);
      const raw=mem.getUserProfile(uid);
      assert.equal(raw.impression,oldLine.slice(1));
      const proof=JSON.parse(raw.evidence_json);
      assert.deepEqual(proof._parts.map(p=>p.logId),[first,second]);
      assert.equal(proof.impression.text,newLine.slice(1));
      assert.equal(proof.impression.chatKey,recent);
      assert.equal(proof.impression.quote,newLine);
      assert.equal(mem.getPromptProfile(uid).impression,newLine.slice(1));
      assert.equal(mem.getPromptImpression(recent).impression,"在讨论薄荷茶");
      blockUser(source);
      try {
        assert.ok(!mem.getPromptImpression(recent)?.impression);
      } finally {unblockUser(source);}
      assert.equal(mem.getPromptImpression(recent).impression,"在讨论薄荷茶");
    } finally {saveConfig({...loadConfig(),memoryLeftGroups:[]});}
    assert.match(mem.getPromptProfile(uid).impression,/水彩画/);
    assert.match(mem.getPromptProfile(uid).impression,/薄荷茶/);
  });

  await t.test("daily local maintenance prunes expired entries and retains past permanent promotions",async()=>{
    const scope=fresh();
    const add=(content,tier)=>mem.saveMemory({scope,aboutQQ:peer,speakerQQ:peer,content,tier,source:"rotation"}).id;
    const old=add("周末计划带上几本书",4);
    const permanent=add("常住青岛喜欢登山",0);
    db.prepare("UPDATE memories SET source='crystallized',tier=0 WHERE id=?").run(permanent);
    const ts=Date.now()-400*86400000;
    db.prepare("UPDATE memories SET created_at=?,last_accessed_at=?,said_at=? WHERE id IN (?,?)").run(ts,ts,ts,old,permanent);
    const result=await runMemoryMaintenanceCycle({...cfg,memoryCompressEnabled:false},
      {force:true,customAbstractFn:()=>assert.fail("compression disabled")});
    assert.equal(result.ran,true);
    assert.ok(result.pruned>=1);
    assert.equal("crystallized" in result,false);
    const remaining=db.prepare("SELECT tier,source FROM memories WHERE scope=? AND obsolete=0").all(scope);
    assert.equal(remaining.length,1);
    assert.equal(remaining[0].tier,0);
    assert.equal(remaining[0].source,"crystallized");
    assert.equal((await runMemoryMaintenanceCycle(cfg)).reason,"already_ran_today");
  });
});

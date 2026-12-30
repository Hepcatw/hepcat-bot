import test from "node:test";
import assert from "node:assert/strict";
import {isolate, bot, peer} from "./support/sandbox.mjs";

test("memory recovery and privacy under partial, delayed and failed extraction",async t=>{
  const owner="10000002", other="10000003", dm="private:"+peer, group="group:123456";
  const {mem,db}=await isolate(t,{ownerQQ:owner,allowAllGroups:true,dryRun:false,memoryDistillEnabled:true,
    memoryDistillDailyBatches:50,memoryDistillIntervalMin:120,memoryDistillMinMessages:200,
    memoryShortTermEnabled:true,memoryGroupImpressionEnabled:true,memoryDistillPresentOnly:false});
  const cfg=(await import("../shared/config.mjs")).loadConfig();
  const d=await import("../shared/memory-distiller.mjs");
  const {flushRotationMemory}=await import("../shared/rotation-memory.mjs");
  const say=(key,text)=>mem.appendChatLog({botId:bot,chatKey:key,senderId:peer,senderName:"小桥",text});
  const old=Date.now()-3*3600000;
  const age=key=>db.prepare("UPDATE chat_log SET created_at=? WHERE chat_key=?").run(old,key);
  const clear=()=>db.exec("DELETE FROM chat_log; DELETE FROM memory_distill_cursors");
  const cursor=key=>mem.getDistillCursor(key).lastLogId;
  const pending=key=>mem.getChatLogsAfter(key,cursor(key),100,undefined,true).map(r=>r.id);
  const attempt=(key,fn,force=false)=>d.distillChatKey(key,cfg,{selfId:bot,afterLogId:cursor(key),force,customDistillFn:fn});
  const cycle=(fn,extra={})=>d.runMemoryDistillCycle({...cfg,...extra},{selfId:bot,customDistillFn:fn});
  const off=()=>assert.fail("unexpected model call");

  await t.test("bad JSON cannot advance the cursor or block a healthy chat",async t=>{
    clear();
    const blocked = "group:998877";
    const id = say(blocked,"我养了一只猫");
    age(blocked);
    let now = Date.now();
    t.mock.method(Date,"now",()=>now);
    for (let n = 0; n < 3; n++) {
      await assert.rejects(attempt(blocked,()=>"invalid json",true),{code:"DISTILL_JSON_PARSE"});
      assert.deepEqual(pending(blocked),[id]);
    }
    assert.equal((await attempt(blocked,off)).skipped,"json_retry_later");
    say(group,"我养了小狗");
    age(group);
    const seen = [];
    await cycle(async (_body,key)=>{ seen.push(key); return {facts:[]}; });
    assert.deepEqual(seen,[group]);
    assert.deepEqual(pending(blocked),[id]);
    now += 31 * 60_000;
    await cycle(async (_body,key)=>{ seen.push(key); return {facts:[]}; });
    assert.deepEqual(seen,[group,blocked]);
    assert.deepEqual(pending(blocked),[]);
    clear();
  });

  await t.test("an old cursor does not mature a new fact or spend a call",async()=>{
    for(const text of ["我养了猫","我养了一只橘色的小猫","未来几年最大的目标就是能够坚持每周在图书馆参加一次读书会"]){
      clear();
      mem.updateDistillCursor(group,0);
      db.prepare("UPDATE memory_distill_cursors SET last_run_at=? WHERE chat_key=?").run(old,group);
      const id=say(group,text);
      let calls=0;
      const extract=async body=>{calls++;assert.ok(body.includes(text));return {facts:[]}};
      await cycle(extract);
      assert.equal(calls,0);
      assert.equal((await attempt(group,off)).skipped,"below_threshold");
      assert.deepEqual(pending(group),[id]);
      age(group);
      await cycle(extract);
      assert.equal(calls,1);
      assert.deepEqual(pending(group),[]);
    }
    clear();
    say(group,"哈哈哈");
    age(group);
    let calls=0;
    await cycle(()=>{calls++;return {facts:[]}});
    assert.equal(calls,0);
  });

  await t.test("a 36k split retains the prefix and the full following paste",async()=>{
    clear();
    const first=say(group,"我养了猫");
    const second=say(group,"我计划读一段很长的文字"+"丙".repeat(35981)+"最后的证据");
    assert.equal((await attempt(group,off)).skipped,"below_threshold");
    assert.deepEqual(pending(group),[first,second]);
    age(group);
    let calls=0;
    await attempt(group,text=>{
      calls++;
      assert.match(text,/我养了猫/);
      assert.doesNotMatch(text,/最后的证据/);
      return {facts:[]};
    });
    assert.equal(calls,1);
    assert.deepEqual(pending(group),[second]);
    await attempt(group,text=>{
      calls++;
      assert.match(text,/最后的证据/);
      return {facts:[]};
    },true);
    assert.equal(calls,2);
    assert.equal(cursor(group),second);
  });

  await t.test("twenty disallowed rooms cannot exclude an eligible chat",async()=>{
    clear();
    say(group,"我喜欢喝热拿铁");
    for(let i=0;i<20;i++) say("group:"+(456001+i),"我养了猫");
    db.prepare("UPDATE chat_log SET created_at=?").run(old);
    const seen=[];
    await cycle((_,key)=>{seen.push(key);return {facts:[]}}, {allowAllGroups:false,allowedGroups:["123456"]});
    assert.deepEqual(seen,[group]);
    assert.deepEqual(pending(group),[]);
    for(const key of [dm+":work","group:123456:work","unknown:123456"]){
      assert.equal(d.isChatKeyAllowedForDistill(key,cfg),false);
      assert.equal((await attempt(key,off,true)).reason,"isolated_mode_excluded");
    }
  });

  await t.test("missing responses never become a poisoned JSON batch",async()=>{
    clear();
    const id=say(group,"我喜欢喝热拿铁");
    assert.throws(()=>d.extractDistillJson(""),{code:"DISTILL_MODEL_UNAVAILABLE"});
    for(let i=0;i<3;i++) {
      await assert.rejects(attempt(group,()=>({text:"",modelSwitchFailed:true}),true),{code:"DISTILL_MODEL_UNAVAILABLE"});
      assert.deepEqual(pending(group),[id]);
    }
    await attempt(group,()=>({facts:[]}),true);
    assert.equal(cursor(group),id);
  });

  await t.test("forget a continuous Chinese triple without deleting a neighbor",()=>{
    clear();
    for(const area of ["西城","东城"]) {
      mem.saveRelation({chatKey:group,subjName:"小桥",subjQQ:peer,pred:"住在",objName:area,speakerQQ:peer});
    }
    assert.equal(mem.forgetMemoriesByQuery("小桥住在西城",peer).relations,1);
    assert.deepEqual(mem.listRelations({chatKey:group}).map(x=>x.obj_name),["东城"]);
  });

  await t.test("a gap permits exact single-row quotes, never invented or missing evidence",async()=>{
    for(const key of [group,dm]){
      for(const missing of [false,true]){
        clear();
        mem.deleteChatImpression(key);
        const first=say(key,"我喜欢吃橘子"), mid=say(key,"我喜欢牛奶"), last=say(key,"我打算周六去图书馆");
        mem.upsertChatSession(key,"sim"+key,"demo",5);
        const openai=cfg.agentBackend==="openai";
        const client={prompt:async(_id,task,opts)=>{
          if(openai) opts.rotation.build([]);
          return {text:JSON.stringify({facts:[],shortTerm:missing?"我喜欢牛奶":"我打算周六去图书馆",
            chat:{topics:missing?"牛奶":"橘子"}})};
        }};
        const result=await flushRotationMemory({chatKey:key,cfg,existing:mem.getChatSession(key),openai,client,
          reason:key===group?"group_hard_limit":"private_idle_3h",evidenceIds:new Set([first,last])});
        assert.deepEqual(pending(key),[first,mid,last],JSON.stringify(result));
        const impression=mem.getChatImpression(key);
        assert.equal((key===group?impression?.topics:impression?.short_term)||"",missing?"":key===group?"橘子":"我打算周六去图书馆");
      }
    }
  });

  await t.test("automatic profile writes preserve manual values and their evidence",()=>{
    const userId="10000377";
    const person=mem.savePersonaPerson(userId,{alias:"手工别名",impression:"手工印象"},{ownerQQ:owner});
    assert.equal(person.ok,true);
    for(const overwrite of [false,true]){
      const p=mem.saveUserProfile({userId,overwrite,alias:"模型别名",impression:"模型印象",style:"新风格",
        evidence:{alias:{quote:"模型别名"},style:{quote:"新风格"}}});
      assert.equal(p.alias,"手工别名");
      assert.equal(p.impression,"手工印象");
      assert.equal(p.style,"新风格");
      assert.equal(JSON.parse(p.evidence_json).alias,undefined);
      assert.equal(JSON.parse(p.evidence_json).style.quote,"新风格");
    }
    mem.savePersonaPerson(userId,{alias:""},{ownerQQ:owner});
    assert.equal(mem.saveUserProfile({userId,alias:"新别名"}).alias,"新别名");
  });

  await t.test("opt-out prevents affinity, tags, automated flags and relation edits",()=>{
    const id="10000391";
    mem.setNoMemoryUser(id,true);
    assert.equal(mem.setAffinity(id,38,"测试",{ownerQQ:owner}).blocked,true);
    for(const patch of [{tags:["喜欢"]},{isAutomated:true},{impression:"不能写"}]){
      assert.equal(mem.savePersonaPerson(id,patch,{ownerQQ:owner}).blocked,true);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM user_profiles WHERE user_id=?").get(id).n,0);
    const args={chatKey:group,subjName:"小桥",subjQQ:peer,pred:"认识",objName:"小白",objQQ:other};
    const rel=mem.saveRelation(args);
    for(const key of ["subjQQ","objQQ"]){
      assert.equal(mem.updateRelation(rel.id,{...args,[key]:id}).blocked,true);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM memory_relations WHERE subj_qq=? OR obj_qq=?").get(id,id).n,0);
    mem.setNoMemoryUser(id,false);
    assert.equal(mem.setAffinity(id,38,"测试",{ownerQQ:owner}).ok,true);
  });

  await t.test("maintenance respects deadlines and preserves tiers and legacy source labels",()=>{
    assert.equal("crystallizeExpiredMemories" in mem,false);
    for (const [src,validity] of [["command",""],["panel",""],["diary",""],["crystallized",""],
        ["self-distill","2099-08-09"],["self-distill","2000-08-09"],["tool",""]]) {
      const userId="10000411";
      const item=mem.saveMemory({scope:"private:"+userId,content:"合成记录"+src+validity,aboutQQ:userId});
      db.prepare("UPDATE memories SET source=?,valid_until=?,hit_days=8,tier=2,said_at=?,created_at=?,last_accessed_at=? WHERE id=?")
        .run(src,validity,...Array(3).fill(Date.now()-112*86400_000),item.id);
      mem.pruneExpiredMemories();
      const actual=db.prepare("SELECT tier,source,obsolete FROM memories WHERE id=?").get(item.id);
      assert.deepEqual({...actual},{tier:2,source:src,obsolete:Number(validity==="2000-08-09")});
    }
  });

  await t.test("valid Wiki cards may discuss provider errors without triggering retries",async()=>{
    for(const word of ["HTTP 429","rate limit","overloaded"]){
      const bio="长期研究 "+word+" 的恢复方法。";
      assert.equal(d.isTransientUpstreamReply(JSON.stringify({cards:{"10000501":bio}})),false);
      assert.equal(d.isTransientUpstreamReply(bio,{wiki:true}),false);
      assert.equal(d.isTransientUpstreamReply(JSON.stringify({error:word}),{wiki:true}),true);
      assert.equal(d.isTransientUpstreamReply(word+"; please retry later",{wiki:true}),true);
    }
    const ids=["10000501","10000502"];
    for(const userId of ids){
      mem.saveUserProfile({userId,nickname:"合成人"});
      for(const text of ["养了一只白猫","周末下棋","喜欢吃巧克力","专业是物理"]){
        mem.saveMemory({scope:"group:123456",content:text,aboutQQ:userId,speakerQQ:userId,subject:"合成人",tier:0});
      }
    }
    let calls=0;
    const result=await d.compilePersonWikiCards(cfg,{force:true,customCompileFn:async(_u,_s,targets)=>{
      if (ids.some(id=>targets.includes(id))) calls++;
      if (!targets.includes(",")) return "长期研究 HTTP 429 的恢复方法。";
      return JSON.stringify({cards:Object.fromEntries(String(targets).split(",").map(id=>[id,"长期研究 HTTP 429 的恢复方法。"]))});
    }});
    assert.ok(result.compiled>=2,JSON.stringify(result));
    assert.equal(calls,1);
    for(const id of ids)assert.match(mem.getUserProfile(id).wiki_card,/HTTP 429/);
  });

  await t.test("a failed compression request leaves maintenance retryable",async()=>{
    const uid="10000988";
    for(const content of ["养了一只叫小丸的西高地","最近开始学习古筝演奏","山地车骑行上周已改到近郊","手冲咖啡也不想放糖","准备年底去北海道旅行"]){
      const item=mem.saveMemory({scope:"private:"+uid,aboutQQ:uid,speakerQQ:uid,content,tier:2,source:"self-distill"});
      db.prepare("UPDATE memories SET said_at=?,hit_days=0 WHERE id=?").run(Date.now()-20*86400_000,item.id);
    }
    const options={...cfg,memoryCompressEnabled:true,memoryCompressAfterDays:14};
    const scope="private:"+uid;
    assert.equal(mem.findCompressionClusters({afterDays:14}).some(r=>r.scope===scope),false);
    for(const content of ["喜欢古筝合奏","周末学习古筝指法","在社团排练曲目","音乐课上会弹钢琴","古筝老师帮忙调音"]){
      const item=mem.saveMemory({scope,aboutQQ:uid,speakerQQ:uid,content,tier:2,source:"self-distill"});
      db.prepare("UPDATE memories SET said_at=?,hit_days=0 WHERE id=?").run(Date.now()-20*86400_000,item.id);
    }
    assert.ok(mem.findCompressionClusters({afterDays:14}).some(r=>r.scope===scope && r.items.length>=4));
    let calls=0;
    for(const fail of [()=>({text:"",modelSwitchFailed:true}),()=>{throw Error("unavailable")}]){
      const r=await d.runMemoryMaintenanceCycle(options,{customAbstractFn:async()=>{calls++;return fail()}});
      assert.equal(r.ran,false);
      assert.equal(r.reason,"maintenance_incomplete");
    }
    assert.equal(calls,2);
  });
});

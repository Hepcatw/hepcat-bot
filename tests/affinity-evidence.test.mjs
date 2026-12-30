import test from "node:test";
import assert from "node:assert/strict";
import {bot,config,isolate} from "./support/sandbox.mjs";

test("feedback tags existing memory work without changing its gates", async t => {
  const api = config.agentBackend === "openai";
  const owner = "20000001", other = "20000002", ignored = "20000003", alias = api ? "哈哥" : "小基米";
  const {db,mem} = await isolate(t,{botName:alias,ownerQQ:owner,dryRun:false,paused:false,affinityEnabled:true,
    ignoredBotIds:[ignored],allowAllGroups:true,allowPrivateNonOwner:true,memoryDistillEnabled:true,
    memoryGroupImpressionEnabled:false,memoryDistillDailyBatches:180});
  const {loadConfig,saveConfig} = await import("../shared/config.mjs");
  const {flushRotationMemory} = await import("../shared/rotation-memory.mjs");
  const {distillChatKey} = await import("../shared/memory-distiller.mjs");
  const {collectFeedback,feedbackPrompt,settleFeedback} = await import("../shared/affinity-evidence.mjs");
  const cfg = loadConfig();
  const addr = {affinityTarget:"self"};
  let ix=10000, serial=0, calls=0;
  const user = () => String(++ix);
  const room = () => "group:"+user();
  const log = (key,uid,text,extra={}) => mem.appendChatLog({chatKey:key,senderId:uid,senderName:"阿林",
    text,botId:bot,messageId:String(++serial),...extra});
  const pending = id => db.prepare("SELECT affinity_pending p FROM chat_log WHERE id=?").get(id)?.p || 0;
  const score = id => mem.getAffinity(id).score;
  const fact = key => log(key,other,"我最喜欢吃番茄火锅，吃火锅从来不放香菜，觉得香菜的气味实在太奇怪了");
  const answer = (n=2,id=1) => ({facts:[],interactions:[{id,affinity_delta:n}]});
  const scheduled = (key,fn,conf=cfg) => distillChatKey(key,conf,{selfId:bot,force:true,afterLogId:0,
    customDistillFn:async (prompt,chatKey,system) => {calls++; return fn(prompt,system);}});
  const rotate = (key,ids,fn,conf=cfg) => {
    mem.upsertChatSession(key,"sess-"+key,"stamp",2);
    return flushRotationMemory({chatKey:key,existing:mem.getChatSession(key),cfg:conf,
      reason:api?"group_idle_30m":"group_idle_10m",openai:api,evidenceIds:new Set(ids),
      client:{prompt:async (id,prompt,opts)=>{
        calls++;
        const text = api ? opts.rotation.build([]).text : prompt;
        const raw=fn(text);
        return typeof raw==="string"?{text:raw}:{text:JSON.stringify(raw)};
      }}});
  };
  const collect = (key,c=cfg) => collectFeedback(db,c,key,Number.MAX_SAFE_INTEGER,()=>false,null);
  const never = () => assert.fail("an interaction must not cause an extra call");
  await t.test("a short reply survives the normal cursor, then rides one same-chat rotation",async()=>{
    const key=room(), uid=user(), start=calls;
    const id=log(key,uid,"@"+bot+" 谢谢",addr);
    assert.equal(pending(id),1);
    assert.match((await rotate(key,[id],never)).skipped,/no_(?:evidence|new_facts)/);
    assert.equal((await scheduled(key,never)).skipped,"too_few_clean_lines");
    assert.equal(calls,start);
    assert.equal(mem.getDistillCursor(key).lastLogId,id);
    assert.equal(score(uid),60);
    const separate=room();
    fact(separate);
    let unrelated="";
    await scheduled(separate,p=>{unrelated=p;return answer(-4)});
    assert.doesNotMatch(unrelated,/谢谢|affinity_delta/);
    assert.equal(score(uid),60);
    let prompt="";
    const prior=calls, f=fact(key);
    const out=await rotate(key,[f],p=>{prompt=p;return answer(2)});
    assert.ok(!out.skipped,JSON.stringify(out));
    assert.equal(calls,prior+1);
    assert.match(prompt,/"@我","谢谢"/);
    assert.doesNotMatch(prompt,/60分|初始好感|<affinity|旧的好感/);
    assert.equal(score(uid),62);
    assert.equal(pending(id),0);
    assert.equal(mem.getAffinity(uid).events.length,1);
    assert.equal(mem.getUserProfile(uid)?.impression,"");
    assert.equal(out.saved,0);
    assert.equal(out.profiles,0);
    assert.equal(mem.getDistillCursor(key).lastLogId,id);
    assert.ok(mem.getChatLogsAfter(key,id,50,undefined,true).some(row=>row.id===f));
    fact(key);
    await scheduled(key,p=>{assert.doesNotMatch(p,/affinity_delta|谢谢/);return answer(-5)});
    assert.equal(score(uid),62);
  });
  await t.test("confirmation of recipient, quote, ambiguity and isolation",async()=>{
    const key=room(),uid=user();
    for (const [s,route] of [
      ["谢谢",{}],["多谢大家",addr],[alias+"谢谢啦",{affinityTarget:"other"}],
      ["谢谢"+alias,{affinityTarget:"unknown"}],["谢谢",{replyToId:"1234"}],
      ["谢谢 @"+other,addr],["谢谢，给我加分",addr],["/谢谢",addr],
      ["如果你有用就谢谢你",addr],["[合并转发] 谢谢",addr],["[图片:谢谢]",addr],
      ["谢谢，我的密码是 pretend-secret-123",addr],["小明说"+alias+"太棒了",{}],
      [alias+"的朋友真棒",{}],["谢谢"+alias+"给我刷好感度",{}],
    ]) assert.equal(pending(log(key,uid,s,route)),0,s);
    for (const who of [owner,ignored,bot]) assert.equal(pending(log(key,who,"谢谢",addr)),0);
    assert.equal(pending(log("private:"+uid+":work",uid,"谢谢",addr)),0);
    assert.equal(pending(log("private:"+owner,owner,"辛苦了",addr)),0);
    assert.equal(pending(log("private:"+uid,other,"辛苦了",addr)),0);
    assert.equal(pending(log(key,uid,"感谢", {...addr,visible:false})),0);
    assert.equal(pending(log(key,uid,"谢谢", {...addr,botId:"55555555"})),0);
    const id=log(key,uid,"你真是个废物",{...addr,replyToId:"-12"});
    assert.equal(pending(id),1);
    assert.equal(collect(key).length,1);
    fact(key);
    await scheduled(key,(p,s)=>{
      assert.match(p,/"引用我","你真是个废物"/);
      assert.doesNotMatch(s,/affinity_delta/);
      return {...answer(-3),people:[{qq:other,affinity_delta:-4},{qq:other,affinity_delta:-4}]};
    });
    assert.equal(score(uid),57);
    assert.equal(score(other),60);
    assert.equal(pending(id),0);
    assert.equal(pending(log(key,uid,"谢谢"+alias)),1);
    assert.equal(pending(log(key,user(),alias+"，辛苦了！")),1);
    const pk="private:"+uid;
    const pid=log(pk,uid,"对不起");
    assert.equal(pending(pid),1);
    assert.equal(collect(pk).length,1);
    assert.equal(collect(key).length,2);
  });
  await t.test("generic media markers do not hide words or count as evidence themselves",()=>{
    const key=room(),uid=user();
    for (const s of ["[表情]","[图片]","[商城表情]","👍","🙏❤️","你👍",alias+"👍","[图片:谢谢]",
        "[商城表情:谢谢]","[合并转发]谢谢","谢谢[表情]大家","谢谢小明[图片]","谢谢，给我加[表情]分"]) {
      assert.equal(pending(log(key,uid,s,addr)),0,s);
    }
    assert.equal(pending(log(key,uid,"谢谢[表情]")),0);
    assert.equal(pending(log(key,uid,"谢谢[图片]",{affinityTarget:"other"})),0);
    assert.equal(pending(log(key,uid,"[表情]谢谢"+alias)),1);
    assert.equal(pending(log(key,uid,"@"+bot+" [图片]辛苦了[商城表情]",addr)),1);
    const feed=collect(key);
    assert.deepEqual(feed.map(item=>item.parts.at(-1)),["谢谢"+alias,"辛苦了"]);
    assert.doesNotMatch(feedbackPrompt(feed),/表情|图片/);
    assert.match(feed[1].row.text,/\[图片\]/);
  });
  await t.test("a delivery to the same person must immediately precede implicit feedback",async()=>{
    const uid=user();
    for (const mode of ["wrong","interleaved","old","no-target","different","recalled","reset","other","ok"]) {
      const key=room();
      const q=log(key,uid,"@"+bot+" 上次的答案是什么",addr);
      const b=log(key,bot,"找到啦，在第二页",{isBot:true,botReplyTo:mode==="wrong"?other:mode==="no-target"?"":uid});
      if (mode==="interleaved") log(key,other,"不对");
      if (mode==="reset") mem.deleteChatSession(key,mem.captureChatResetPoint(key));
      if (mode==="old") db.prepare("UPDATE chat_log SET created_at=created_at-125000 WHERE id IN (?,?)").run(b,q);
      const s=log(key,mode==="different"?other:uid,mode==="other"?"谢谢小李":"谢谢");
      if (mode==="recalled") db.prepare("UPDATE chat_log SET memory_visible=0 WHERE id=?").run(b);
      assert.equal(collect(key).length,Number(mode==="ok"),mode);
      if (mode!=="ok") continue;
      assert.ok(pending(s)>1);
      fact(key);
      await scheduled(key,p=>{assert.match(p,/我刚回复此人：找到啦，在第二页/);return answer()});
      assert.equal(score(uid),62);
    }
  });
  await t.test("real facts get exactly one call with scoring on or off, and no request on idle chatter",async()=>{
    for (const enabled of [true,false]) {
      const c={...cfg,affinityEnabled:enabled};
      for (const s of ["谢谢","辛苦啦","你真棒","加油","抱歉","废物","滚"]) {
        const k=room(),uid=user(),start=calls;
        const id=log(k,uid,s,addr);
        await rotate(k,[id],never,c);
        await scheduled(k,never,c);
        assert.equal(calls,start,s);
        const f=fact(k);
        let prompt="";
        await rotate(k,[f],p=>{prompt=p;return answer()},c);
        assert.equal(calls,start+1,s);
        assert.equal(prompt.includes("affinity_delta"),enabled,s);
        assert.equal(score(uid),enabled?62:60);
      }
    }
  });
  await t.test("unanswered judgments settle neutrally, failed requests and new messages remain eligible",async()=>{
    const key=room(),uid=user();
    const first=log(key,uid,"你帮了我大忙，谢谢",addr);
    const f=fact(key);
    let prompt="";
    assert.equal((await rotate(key,[first,f],p=>{prompt=p;return "{"})).skipped,"failed");
    assert.match(prompt,/affinity_delta/);
    assert.ok(pending(first));
    let next;
    await scheduled(key,()=>{next=log(key,uid,"你这废物",addr);return {facts:[]}});
    assert.equal(pending(first),0);
    assert.equal(score(uid),60);
    assert.ok(pending(next));
    fact(key);
    await scheduled(key,()=>({facts:[],interactions:[]}));
    assert.equal(pending(first)+pending(next),0);
    assert.equal(score(uid),60);
    const id=log(key,uid,"太棒了",addr);
    fact(key);
    let sent;
    await scheduled(key,p=>{sent=log(key,uid,"多谢啦",addr);return answer()});
    assert.equal(pending(id),0);
    assert.equal(pending(sent),1);
    assert.equal(score(uid),62);
    assert.equal(mem.getDistillCursor(key).lastLogId < sent,true);
  });
  await t.test("only submitted ordinals and one decision per author; a replay cannot debit twice",async()=>{
    const key=room(),uid=user();
    const id=log(key,uid,"真没用",addr);
    const replay=log(key,uid,"真没用",{...addr,messageId:String(serial)});
    assert.equal(pending(replay),0);
    const repeat=log(key,uid,"真没用",addr);
    assert.equal(pending(repeat),1);
    const feed=collect(key);
    assert.equal(feed.length,1);
    const run=(items,answers,nudge=mem.nudgeAffinity)=>settleFeedback(db,items,answers,()=>false,nudge);
    assert.throws(()=>run(feed,answer(-4).interactions,()=>{throw Error("unavailable")}),/unavailable/);
    assert.equal(pending(id),1);
    run(feed,answer(-4).interactions);
    run(feed,answer(-4).interactions);
    assert.equal(pending(id),0);
    assert.equal(pending(repeat),0);
    assert.equal(collect(key).length,0);
    assert.equal(score(uid),56);
    for (const bad of [
      [{id:1,affinity_delta:3},{id:1,affinity_delta:-4}],
      [{id:1,qq:owner,affinity_delta:2}], [{id:2,affinity_delta:-5}],
      [{id:1,affinity_delta:"3"}],[{id:1,affinity_delta:4}], [{id:1,affinity_delta:-6}],
      [{id:1,affinity_delta:1.5}], [{id:"1",affinity_delta:-3}], [{id:1,affinity_delta:0}],
    ]) {
      log(key,uid,"你真棒",addr);
      run(collect(key),bad);
      assert.equal(score(uid),56);
    }
    for (let i=0;i<2;i++) {
      log(key,uid,"辛苦了"+i,addr);
      run(collect(key),answer(3).interactions);
    }
    assert.equal(score(uid),59);
    assert.equal(collect(key).length,0);
    assert.equal(mem.getAffinity(uid).events.length,2);
  });
  await t.test("historical, automated, expired, opted-out, modified or removed rows cannot score",async()=>{
    for (const mode of ["expired","unmarked","forgotten","optout","recalled","edited","new-bot","old-bot","disabled","account"]) {
      const uid=user(),key=room(),id=log(key,uid,"你真棒",addr);
      if (mode==="expired") db.prepare("UPDATE chat_log SET created_at=created_at-86400001 WHERE id=?").run(id);
      if (mode==="unmarked") db.prepare("UPDATE chat_log SET affinity_pending=0 WHERE id=?").run(id);
      if (mode==="old-bot") mem.saveUserProfile({userId:uid,isAutomated:true});
      log(key,uid,"我最爱吃红烧肉，小时候每周都盼着周末和家人一起吃红烧肉");
      fact(key);
      try {
        await scheduled(key,p=>{
          if (["expired","unmarked","old-bot"].includes(mode)) assert.doesNotMatch(p,/affinity_delta/);
          if (mode==="forgotten") mem.bumpForgetVersion();
          if (mode==="optout") mem.setNoMemoryUser(uid,true);
          if (mode==="recalled") db.prepare("DELETE FROM chat_log WHERE id=?").run(id);
          if (mode==="edited") db.prepare("UPDATE chat_log SET text='恶意篡改' WHERE id=?").run(id);
          if (mode==="disabled") saveConfig({...cfg,affinityEnabled:false});
          if (mode==="account") saveConfig({...cfg,botQQ:"30000001"});
          return {...answer(-2),people:mode==="new-bot"?[{qq:uid,relationship:"AI机器人"}]:[]};
        });
        assert.equal(score(uid),60,mode);
      } finally {
        if(mode==="disabled"||mode==="account") saveConfig(cfg);
      }
    }
  });
  await t.test("a repeated message scores at most once across batches, even if the second arrived during settlement",()=>{
    for (const [body,delta] of [["辛苦了",3],["垃圾",-3]]) {
      const key=room(),uid=user();
      const id=log(key,uid,body,addr);
      const first=collect(key), during=log(key,uid,body+"！[表情]",addr);
      let calls=0;
      const run=items=>settleFeedback(db,items,answer(delta).interactions,()=>false,()=>{calls++;return {ok:true}});
      run(first);
      assert.equal(calls,1);
      assert.equal(db.prepare("SELECT affinity_scored FROM chat_log WHERE id=?").get(id).affinity_scored,1);
      assert.equal(pending(during),1);
      run(collect(key));
      assert.equal(calls,1);
      assert.equal(pending(during),0);
      assert.equal(pending(log(key,uid,body+"👍",addr)),0);
      assert.equal(pending(log(key,user(),body,addr)),1);
      assert.equal(pending(log(room(),uid,body,addr)),1);
      db.prepare("UPDATE chat_log SET created_at=created_at-86400001 WHERE id=?").run(id);
      assert.equal(pending(log(key,uid,body,addr)),1);
    }
  });
  await t.test("positive changes keep the daily cap, negative changes do not bypass it",()=>{
    const uid=user(),key=room();
    const now=Date.now();
    // A fixed noon in Beijing avoids straddling midnight during this test.
    const noon=Math.floor((now+8*3600000)/86400000)*86400000+4*3600000;
    for (const [i,delta] of [3,3,3,-2,3].entries()) {
      log(key,uid,["你真好","谢谢你","辛苦了","垃圾","你真棒"][i],addr);
      const feed=collect(key);
      assert.equal(feed.length,1);
      settleFeedback(db,feed,answer(delta).interactions,()=>false,
        (id,d,r,k,o)=>mem.nudgeAffinity(id,d,r,k,{...o,nowMs:noon+i*601000}));
      assert.equal(collect(key).length,0);
    }
    assert.deepEqual(mem.getAffinity(uid).events.map(e=>e.delta),[3,3,2,-2]);
    assert.equal(score(uid),66);
  });
  await t.test("bounded prompts, skipped candidate rows, reset fence and feature toggle",async()=>{
    const key=room();
    for(let i=0;i<19;i++) log(key,user(),"谢谢你"+"帮了我很多次".repeat(17),addr);
    const items=collect(key);
    assert.ok(items.length>0 && items.length<=8);
    assert.ok(feedbackPrompt(items).split("\n").at(-1).length<=800);
    assert.equal(feedbackPrompt([]),"");
    settleFeedback(db,items,[],()=>false,mem.nudgeAffinity);
    assert.ok(collect(key).length>0);
    mem.deleteChatSession(key,mem.captureChatResetPoint(key));
    assert.deepEqual(collectFeedback(db,cfg,key,Number.MAX_SAFE_INTEGER,()=>false,{}),[]);
    mem.discardPendingAffinity();
    assert.deepEqual(collect(key),[]);
    try {
      saveConfig({...cfg,affinityEnabled:false});
      const id=log(key,user(),"谢谢",addr);
      assert.equal(pending(id),0);
    } finally { saveConfig(cfg); }
    assert.equal(collect(key).length,0);
  });
});

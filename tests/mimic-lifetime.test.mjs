import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bot, config, isolate, peer } from "./support/sandbox.mjs";

test("reviewed style obeys temporary restrictions and explicit erasure independently", async t=>{
  const cfg = {...config,ownerQQ:"10000002",mimicUserQQ:peer,mimicStyleEnabled:true,activePersona:"hage"};
  const {mem,db,base} = await isolate(t,cfg);
  const mimic = await import("../shared/mimic.mjs");
  const {forgetMimicEvidence} = await import("../shared/mimic-privacy.mjs");
  const {saveUserPersona} = await import("../shared/personas.mjs");
  const {loadConfig,saveConfig} = await import("../shared/config.mjs");
  const {blockUser,unblockUser} = await import("../shared/safety-guard.mjs");
  const [A,B] = cfg.allowedGroups, other="10000007", stranger="10000018";
  const room = id=>"group:"+id;
  const set = patch=>saveConfig({...loadConfig(),...patch});
  const log = (group,senderId,text,extra={})=>mem.appendChatLog({chatKey:room(group),senderId,botId:bot,text,...extra});
  const onlyA = {...cfg,allowedGroups:[A]};
  const key = bot+":hage:"+peer;
  const ownerRows = ()=>db.prepare("SELECT key,value FROM app_meta WHERE key GLOB 'mimic_*' ORDER BY key").all();
  const approve = (draft,c=cfg)=>mimic.reviewMimicCandidate(c,{kind:draft.kind,id:draft.id,approve:true});
  const propose = (c,summary)=>mimic.runMimicStyleEvolution(c,{force:true,customSummarizeFn:summary});
  const current = ()=>mimic.readMimicStyleDelta(cfg);
  const note = mimic.getMimicDeltaPath(cfg);
  const card = saveUserPersona({id:"hage",name:"哈哥",body:[
    "保留这份人工主卡","<!-- EVOLVE:FOCUS:START -->","初始焦点","<!-- EVOLVE:FOCUS:END -->",
    "<!-- EVOLVE:FEWSHOT:START -->","示例","<!-- EVOLVE:FEWSHOT:END -->",
  ].join("\n")});
  const original = fs.readFileSync(card.filePath,"utf8");
  const generated = "喜欢研究海边的建筑";
  const updated = "喜欢沿岸旅行，常看自然风景";
  let cardDraft;
  const otherLog = log(A,other,"周末打算去哪玩呀");
  const first = log(A,peer,"蓝色灯塔值得去打卡");
  for (let i=0;i<12;i++) log(A,peer,"周末去海边散步第"+i+"趟");
  log(B,stranger,"不相关的话题");
  log(B,peer,"那边天气不错");
  mem.appendChatLog({chatKey:"private:"+peer,botId:bot,senderId:peer,text:"私聊不作学习样本"});

  await t.test("withdrawal and leaving a group hide a draft without replacing or advancing it",async()=>{
    const proposal = await propose(onlyA,async prompt=>{
      assert.match(prompt,/蓝色灯塔/);
      assert.doesNotMatch(prompt,/天气不错|私聊不作学习样本/);
      return generated;
    });
    assert.equal(proposal.pending,true,proposal.reason);
    assert.equal("refs" in proposal.draft,false);
    const before = ownerRows(), count=db.prepare("SELECT count(*) n FROM chat_log").get().n;
    for (const patch of [{allowedGroups:[B]},{allowAllGroups:true,memoryLeftGroups:[A]}]) {
      set(patch);
      assert.equal(mimic.getMimicStatus(cfg).pendingDelta,null);
      assert.equal(approve(proposal.draft).ok,false);
      assert.equal((await propose(cfg,async()=>assert.fail("must not summarize a suspended draft"))).ran,false);
      assert.deepEqual(ownerRows(),before);
      assert.equal(db.prepare("SELECT count(*) n FROM chat_log").get().n,count);
      set({allowedGroups:[A,B],allowAllGroups:false,memoryLeftGroups:[]});
      assert.deepEqual(mimic.getMimicStatus(cfg).pendingDelta,proposal.draft);
    }
    assert.ok(approve(proposal.draft).approved);
    assert.equal(current(),generated);
    assert.equal(mimic.readMimicStyleDelta({...cfg,allowedGroups:[B]}),"");
    const stored = JSON.parse(mem.getAppMeta("mimic_sources:"+key)).refs;
    assert.deepEqual(stored.rooms,[room(A)]);
    assert.deepEqual(stored.users,[peer]);
    assert.ok(stored.ids.includes(first));
    assert.ok(!stored.ids.includes(otherLog));
  });

  await t.test("preceding speakers gate the actual few-shot candidate without suppressing other samples",async()=>{
    const res = await mimic.runPersonaCardEvolution(onlyA,{force:true,customSummarizeFn:async prompt=>{
      assert.match(prompt,/周末打算去哪玩呀/);
      return JSON.stringify({focus:"- **当前主玩游戏与近期焦点**：喜欢在周末和伙伴沿海散步",
        fewShots:Array.from({length:8},(_,i)=>({user:"明天散步吗"+i,reply:"走呀"}))});
    }});
    assert.ok(res.pending,res.reason);
    cardDraft=res.draft;
    assert.equal("refs" in cardDraft,false);
    const before=ownerRows();
    blockUser(other,{category:"manual"});
    assert.equal(current(),generated);
    assert.equal(mimic.getMimicStatus(cfg).pendingCard,null);
    assert.equal(approve(cardDraft).ok,false);
    assert.equal((await mimic.runPersonaCardEvolution(cfg,{force:true,customSummarizeFn:async()=>assert.fail()})).ran,false);
    assert.deepEqual(ownerRows(),before);
    unblockUser(other);
    assert.deepEqual(mimic.getMimicStatus(cfg).pendingCard,cardDraft);
    blockUser(peer);
    assert.equal(current(),"");
    assert.equal(mimic.rollbackMimicStyle(cfg).ok,false);
    assert.throws(()=>mimic.writeMimicStyleDelta("覆盖旧版",cfg));
    assert.deepEqual(ownerRows(),before);
    unblockUser(peer);
    assert.equal(current(),generated);
    assert.equal(fs.readFileSync(card.filePath,"utf8"),original);
  });

  await t.test("a rewritten note inherits earlier evidence and no restricted version can be restored",async()=>{
    for(let i=0;i<4;i++) log(B,peer,"今天沿岸认识了第"+i+"种鸟");
    const next=await propose(cfg,async prompt=>{
      assert.ok(prompt.includes(generated));
      assert.doesNotMatch(prompt,/蓝色灯塔|周末去海边/);
      return updated;
    });
    assert.ok(next.pending,next.reason);
    assert.ok(approve(next.draft).approved);
    const before=ownerRows(), disk=fs.readFileSync(note,"utf8");
    for (const group of [A,B]) {
      set({memoryLeftGroups:[group]});
      assert.equal(current(),"");
      assert.equal(mimic.rollbackMimicStyle(cfg).ok,false);
      assert.equal((await propose(cfg,async()=>assert.fail("must not forward the old note"))).ok,false);
      assert.deepEqual(ownerRows(),before);
      assert.equal(fs.readFileSync(note,"utf8"),disk);
      set({memoryLeftGroups:[]});
      assert.equal(current(),updated);
    }
    assert.deepEqual(new Set(JSON.parse(mem.getAppMeta("mimic_sources:"+key)).refs.rooms),new Set([room(A),room(B)]));
    assert.equal(forgetMimicEvidence(db,{userId:stranger,query:"喜欢"}),0);
    assert.equal(current(),updated);
    assert.equal(forgetMimicEvidence(db,{logIds:[otherLog]}),1);
    assert.equal(mimic.getMimicStatus(cfg).pendingCard,null);
    assert.equal(current(),updated);
    assert.equal(fs.readFileSync(card.filePath,"utf8"),original);
  });

  await t.test("an explicitly forgotten source cannot come back via a paraphrase, draft or rollback",async()=>{
    const again=await propose(cfg,async()=>"周日常郊游");
    assert.ok(again.pending,again.reason);
    const result=mem.forgetMemoriesByQuery("蓝色灯塔",peer);
    assert.equal(result.cards,3);
    assert.equal(result.logs,1);
    assert.equal(current(),"");
    assert.equal(fs.existsSync(note),false);
    assert.equal(approve(again.draft).ok,false);
    assert.equal(mem.getAppMeta("mimic_sources:"+key),"");
    assert.equal(mimic.getMimicStatus(cfg).pendingDelta,null);
    assert.ok(mimic.rollbackMimicStyle(cfg).ok); // only the original blank remains
    assert.equal(current(),"");
    assert.equal(mimic.rollbackMimicStyle(cfg).ok,false);
    assert.equal(fs.readFileSync(card.filePath,"utf8"),original);
  });

  await t.test("manual legacy notes only pause when a connected room or participant is excluded",()=>{
    const legacy={...cfg,mimicUserQQ:"10000022"};
    const read=()=>mimic.readMimicStyleDelta(legacy);
    const old="手工审核的旧动态笔记";
    log(A,legacy.mimicUserQQ,"今天也在这里呀");
    mimic.writeMimicStyleDelta(old,legacy);
    const before=ownerRows();
    blockUser(stranger);
    set({memoryLeftGroups:[B]});
    assert.equal(read(),old);
    blockUser(other);
    assert.equal(read(),"");
    unblockUser(other);
    assert.equal(read(),old);
    set({memoryLeftGroups:[A]});
    assert.equal(read(),"");
    set({memoryLeftGroups:[]});
    unblockUser(stranger);
    assert.equal(read(),old);
    assert.deepEqual(ownerRows(),before);
    assert.ok(mem.forgetPerson(other).ok);
    assert.equal(read(),old);
    const file=mimic.getMimicDeltaPath(legacy);
    fs.writeFileSync(file,"文件由用户另外编辑过\n");
    assert.ok(mem.forgetPerson(legacy.mimicUserQQ).ok);
    assert.equal(fs.readFileSync(file,"utf8"),"文件由用户另外编辑过\n");
    fs.writeFileSync(file,old);
    assert.equal(read(),"");
  });

  await t.test("policy changes during generation discard the draft and leave the cursor where it was",async()=>{
    const before=ownerRows();
    const proposal=await propose(onlyA,async()=>{
      set({memoryLeftGroups:[A]});
      return "不可通过的候选";
    });
    assert.equal(proposal.ok,false);
    assert.deepEqual(ownerRows(),before);
    set({memoryLeftGroups:[]});
  });


  await t.test("quoted authors and suspended history are checked again on approval and rollback",async()=>{
    const subject="10000031", author="10000032";
    const opt={...cfg,mimicUserQQ:subject};
    log(A,author,"上次说的帆船我们周末去看吗",{messageId:"9941"});
    const reply=log(A,subject,"当然一起去呀",{messageId:"9942",replyToId:"9941"});
    assert.equal(db.prepare("SELECT reply_to_id FROM chat_log WHERE id=?").get(reply).reply_to_id,"9941");
    log(A,subject,"已经看好天气了");
    log(A,subject,"等你消息呀");
    const near=await propose(opt,async()=>"钟爱海上运动");
    assert.ok(near.pending,near.reason);
    blockUser(author);
    assert.equal(approve(near.draft,opt).ok,false);
    unblockUser(author);
    assert.ok(approve(near.draft,opt).approved);
    mimic.writeMimicStyleDelta("",opt);
    const before=ownerRows();
    blockUser(author);
    assert.equal(mimic.rollbackMimicStyle(opt).ok,false);
    assert.deepEqual(ownerRows(),before);
    unblockUser(author);
    assert.ok(mimic.rollbackMimicStyle(opt).ok);
    assert.equal(mimic.readMimicStyleDelta(opt),"钟爱海上运动");
    assert.ok(mem.forgetPerson(author).ok);
    assert.equal(mimic.readMimicStyleDelta(opt),"");
    assert.equal(fs.existsSync(mimic.getMimicDeltaPath(opt)),false);
    assert.equal(mimic.rollbackMimicStyle(opt).ok,true);
    assert.equal(mimic.readMimicStyleDelta(opt),"");
  });

  await t.test("a reviewed note can be the last source of a paraphrase after raw log expiry",async()=>{
    const target="10000043", opt={...cfg,mimicUserQQ:target};
    mimic.writeMimicStyleDelta("旧资料说他爱收集贝壳",opt);
    log(A,target,"今天想看看新书");
    log(A,target,"还是喜欢散步");
    log(A,target,"有空就去公园坐坐");
    const first=await propose(opt,async prompt=>{
      assert.match(prompt,/贝壳/);
      return "爱好海边收藏，也常去公园";
    });
    assert.ok(approve(first.draft,opt).approved);
    const pending=await propose(opt,async prompt=>{
      assert.doesNotMatch(prompt,/贝壳/);
      return "乐于收集海洋纪念品";
    });
    assert.ok(pending.pending,pending.reason);
    const result=mem.forgetMemoriesByQuery("贝壳",target);
    assert.equal(result.logs,0);
    assert.equal(result.cards,3);
    assert.equal(approve(pending.draft,opt).ok,false);
    assert.equal(mimic.readMimicStyleDelta(opt),"");
    assert.equal(mimic.getMimicStatus(opt).pendingDelta,null);
  });

  await t.test("explicit opt-out does not edit manual persona files or import a legacy copy on restart",()=>{
    const old=path.join(base,"mimic-style-delta.md");
    fs.writeFileSync(old,"先前的未迁移笔记\n");
    mimic.writeMimicStyleDelta("即将清除的笔记",cfg);
    assert.equal(current(),"即将清除的笔记");
    mem.setNoMemoryUser(peer,true);
    mem.setNoMemoryUser(peer,false);
    assert.equal(current(),"");
    assert.equal(fs.existsSync(note),false);
    assert.equal(mimic.rollbackMimicStyle(cfg).ok,false);
    if (mimic.stageLegacyMimicNote) assert.equal(mimic.stageLegacyMimicNote(cfg),"absent-or-handled");
    assert.equal(fs.readFileSync(old,"utf8"),"先前的未迁移笔记\n");
    assert.equal(fs.readFileSync(card.filePath,"utf8"),original);
  });
});

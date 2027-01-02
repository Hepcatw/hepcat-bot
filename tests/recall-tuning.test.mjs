import test from "node:test";
import assert from "node:assert/strict";
import {isolate,bot,peer,config} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";
import {strongRecallOverlap,memoryPreview} from "../shared/memory-v2-helpers.mjs";

test("short names, preferences and complete previews",()=>{
  assert.equal(strongRecallOverlap("我喜欢看电影","我喜欢吃辣椒"),false);
  assert.equal(strongRecallOverlap("小桥喜欢看电影","小桥喜欢吃辣椒","小桥"),false);
  assert.ok(strongRecallOverlap("你喜欢吃辣吗","我喜欢吃辣椒"));
  assert.ok(strongRecallOverlap("栗","昵称叫栗"));
  assert.ok(strongRecallOverlap("阿夏","朋友叫阿夏"));
  const lead="平时在河边散步。"+"沿着石桥向东走，".repeat(14);
  for (const suffix of ["但是最近不去","只到周五","except today","除非下雨","改成室内"]) assert.equal(memoryPreview(lead+suffix),"");
  assert.ok(memoryPreview(lead+"到了老城").endsWith("，…"));
  assert.equal(memoryPreview("长".repeat(100)),"");
  assert.equal(memoryPreview("长".repeat(96)).length,96);
});

test("account-scoped delivery, private coverage, and changing group cards",async t=>{
  const owner="99999999", room="group:123456", dm="private:"+peer;
  const {mem,db}=await isolate(t,{ownerQQ:owner,ignoredBotIds:[],assocEnabled:false,maxMemoriesPerTurn:2,memoryTierGrowEnabled:true});
  const bridge=await makeBridge();
  const add=(uid,scope,content,name="小桥")=>{
    const id=mem.saveMemory({scope,subject:name,content,aboutQQ:uid,aboutName:name,speakerQQ:uid,tier:1,source:"panel"}).id;
    assert.ok(id);return id;
  };
  await t.test("a shared generic phrase alone cannot renew a displayed row",()=>{
    const id=add(peer,dm,"我喜欢吃辣椒");
    const read=()=>db.prepare("select last_shown_at,last_accessed_at,hit_days from memories where id=?").get(id);
    const before=read();
    mem.touchMemories([id],{incomingText:"我喜欢看电影"});
    assert.ok(read().last_shown_at>0);
    assert.equal(read().last_accessed_at,before.last_accessed_at);
    assert.equal(read().hit_days,before.hit_days);
    mem.touchMemories([id],{incomingText:"你喜欢吃辣椒吗"});
    mem.touchMemories([id],{incomingText:"口味偏重吗",semanticIds:[id]});
    assert.equal(read().hit_days,1);
    assert.ok(read().last_accessed_at>0);
  });
  await t.test("private Wiki coverage frees ordinary slots",async()=>{
    const texts=["青岛咖啡馆有露台","青岛咖啡馆养了两只猫","青岛咖啡馆周末举办绘画课","青岛咖啡馆主打手冲"];
    const ids=texts.map(s=>add(peer,dm,s));
    const initial=await bridge(dm,"青岛咖啡馆");
    const first=initial.seenMemIds;
    assert.equal(first.length,2);
    const card=first.map(i=>texts[ids.indexOf(i)]).join("。")+"。";
    assert.ok(mem.saveUserWikiCard(peer,card).ok);
    const turn=await bridge(dm,"青岛咖啡馆");
    const line=turn.text.split("\n").find(l=>l.includes("[MEMORIES]"))||"";
    for(const [i,id] of ids.entries()) assert.equal(line.includes(texts[i]),!first.includes(id),line);
    assert.deepEqual([...turn.seenMemIds].sort(),[...ids].sort());
  });
  await t.test("room names follow stable QQ, not a subsequent holder of the old name",async()=>{
    const uid="11000881",other="11000882",old="青梨",now="红枫";
    const {prepareGroupWiki,renderGroupWiki,applyIntroDecision}=await import("../shared/group-wiki.mjs");
    for(const id of [uid,other]) mem.saveUserProfile({userId:id,nickname:"私下名字"});
    const log=(senderId,senderName,createdAt)=>mem.appendChatLog({chatKey:room,senderId,senderName,botId:bot,text:"来聊天",createdAt});
    log(uid,old,Date.now()-30000);
    const id=add(uid,room,"青梨家有一只白猫，叫甜甜。",old);
    log(uid,now,Date.now()-2000);
    log(other,old,Date.now()-1000);
    const ask=text=>renderGroupWiki(applyIntroDecision(prepareGroupWiki({db,chatKey:room,selfId:bot,ownerQQ:owner,cfg:{...config,botQQ:bot,ownerQQ:owner},
      items:[{senderId:owner,senderName:"群主",text}],blocked:mem.getNoMemoryUserSet()}),"subject").plan).text;
    const body=ask("详细介绍一下红枫");
    assert.ok(body.includes(now+"("+uid+")") && body.includes("甜甜"),body);
    assert.ok(body.includes("当时名片：青梨"),body);
    assert.doesNotMatch(ask("详细介绍一下青梨"),/甜甜/);
    assert.equal(db.prepare("select about_name from memories where id=?").get(id).about_name,old);
  });
});

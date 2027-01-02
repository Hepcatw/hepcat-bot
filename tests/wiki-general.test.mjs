import test from "node:test";
import assert from "node:assert/strict";
import {isolate,bot,peer,config} from "./support/sandbox.mjs";

test("room evidence uses general lexical and semantic signals",async t=>{
  const owner="99999999",room="group:123456",other="group:234567";
  const {mem,db}=await isolate(t,{ownerQQ:owner,ignoredBotIds:[]});
  const {wikiIntent,matchTopic,rankFacts}=await import("../shared/wiki-relevance.mjs");
  const {prepareGroupWiki,renderGroupWiki,allowGroupMemory,applyIntroDecision}=await import("../shared/group-wiki.mjs");
  const add=(uid,name)=>{
    mem.appendChatLog({chatKey:room,senderId:uid,senderName:name,botId:bot,text:"早上好"});
    mem.savePersonaPerson(uid,{nickname:name});
  };
  add(peer,"青梨");
  const cfg={...config,ownerQQ:owner,botQQ:bot};
  const plan=(text,extras={})=>prepareGroupWiki({db,cfg,selfId:bot,ownerQQ:owner,chatKey:room,
    items:[{senderId:owner,text,...extras}],blocked:mem.getNoMemoryUserSet()});
  const save=(content,scope=room)=>{
    const r=mem.saveMemory({scope,content,subject:"青梨",aboutQQ:peer,speakerQQ:peer,source:"panel",tier:0});
    assert.ok(r.id);
    return db.prepare("SELECT * FROM memories WHERE id=?").get(r.id);
  };
  await t.test("introductions authorize one explicit person only",()=>{
    const sender="10000017";
    add(sender,"枫叶");
    for (const [text,uid] of [["介绍一下青梨",peer],["介绍一下青梨[的项目]",null],["介绍一下[游戏]青梨",null],
      ["青梨，介绍一下我",sender],["介绍一下我自己",sender],["帮我介绍青梨",peer],["介绍一下青梨和枫叶",null],
      ["介绍一下青梨[图片的拍摄地点]",null],["介绍一下青梨[文件格式]",null],
      ["青梨，你对我了解多少？",sender],["青梨，你知道我多少？",sender]]) {
      const p=plan(text,{senderId:sender,senderName:"枫叶"});
      assert.equal(p.intent.intro,false,text);
      const decision=uid===sender?"self":"subject";
      const approved=applyIntroDecision(p,decision);
      assert.equal(approved.plan.intent.intro,Boolean(uid),text);
      assert.equal(approved.uid,uid || "",text);
      if (uid) assert.deepEqual([...approved.plan.targets],[uid],text);
      assert.equal(applyIntroDecision(p,"none").plan.intent.intro,false);
    }
  });
  const hit=save("青梨利用菌丝培育食用真菌");
  const unrelated=save("青梨收集老式火车票");
  const query="青梨还在种蘑菇";
  await t.test("a focused statement can use calibrated similarity below the fixed cutoff",()=>{
    const p=plan(query);
    const strong={...hit,_vecSim:0.558,_semanticMatch:true,_verified:true};
    const result=renderGroupWiki(p,[strong,{...unrelated,_vecSim:0.42}]);
    assert.match(result.text,/真菌/);
    assert.doesNotMatch(result.text,/火车票/);
    assert.deepEqual(result.ids,[hit.id]);
    assert.ok(allowGroupMemory(p,renderGroupWiki(p),strong));
    assert.deepEqual(renderGroupWiki(p,[{...hit,_vecSim:0.558,_semanticMatch:true}]).ids,[]);
    assert.deepEqual(renderGroupWiki(p,[{...hit,_vecSim:0.558}]).ids,[]);
    // Unverified raw dense similarity cannot release group personal facts without lexical overlap or calibration.
    assert.deepEqual(renderGroupWiki(p,[{...hit,_vecSim:0.759}]).ids,[]);
    assert.deepEqual(renderGroupWiki(p,[{...hit,_vecSim:0.76}]).ids,[]);
    assert.deepEqual(renderGroupWiki(p,[{...hit,_vecSim:0.92}]).ids,[]);
    assert.equal(allowGroupMemory(p,renderGroupWiki(p),{...hit,_vecSim:0.92}),false);
    assert.deepEqual(renderGroupWiki(plan("青梨是谁"),[{...hit,_vecSim:0.92}]).ids,[]);
  });
  await t.test("word routing works with concepts that have no predefined category",()=>{
    assert.deepEqual(renderGroupWiki(plan("青梨的菌丝怎么样")).ids,[hit.id]);
    assert.deepEqual(renderGroupWiki(plan("青梨还在收集火车票吗")).ids,[unrelated.id]);
    const intent=wikiIntent("琥珀刻印",{focus:true});
    const oneChar=wikiIntent("琥珀在哪里？",{focus:true});
    assert.deepEqual(rankFacts([{body:"青梨收集珀金",id:12}],oneChar,new Map(),["青梨"]),[]);
    const data=[{body:"青梨制作琥珀刻印，另存两枚锡版",id:42}];
    assert.deepEqual(rankFacts(data,intent,new Map(),["青梨"]).map(r=>[r.body,r.complete]),[["青梨制作琥珀刻印",false]]);
  });
  await t.test("identity and social turns without verified hits cannot dump details",()=>{
    for(const q of ["青梨","你跟青梨打个招呼","青梨早上好","青梨是谁来着","青梨怎么称呼","跟青梨问个好"]){
      const p=plan(q),row={...hit,_vecSim:1,_semanticMatch:["青梨","青梨是谁来着","青梨怎么称呼"].includes(q)};
      const result=renderGroupWiki(p,[row]);
      assert.match(result.text,/青梨/,q);
      assert.deepEqual(result.ids,[],q);
      assert.equal(allowGroupMemory(p,result,row),false,q);
    }
    assert.equal(matchTopic(wikiIntent("生日是哪天",{focus:true}),"现居西安"),0);
  });
  await t.test("topic questions never authorize a full introduction",()=>{
    for(const q of ["青梨对这个游戏了解多少？","介绍一下青梨住哪？"]) {
      assert.equal(plan(q).intent.intro,false);
      assert.deepEqual(renderGroupWiki(plan(q)).ids,[]);
    }
    assert.ok(plan("青梨住在哪，平时怎么称呼？").intent.active);
  });
  await t.test("a score cannot grant another room, another subject or revoked access",()=>{
    const rows=[save("天台机密棚架",other),save("后院私密花坛","private:"+peer)]
      .map(row=>({...row,_vecSim:1,_semanticMatch:true}));
    const p=plan(query);
    const result=renderGroupWiki(p,rows);
    assert.doesNotMatch(result.text,/天台|后院/);
    for(const row of rows) assert.equal(allowGroupMemory(p,result,row),false);
    mem.setNoMemoryUser(peer,true);
    assert.equal(renderGroupWiki(plan(query),[{...hit,_vecSim:1,_semanticMatch:true}]).text,"");
  });
  await t.test("single glyph names require boundaries and a unique account",()=>{
    add("11334771","雨");
    for(const s of ["雨，来一下","雨 的近况","问 雨 呢","🌧雨🌧"]) assert.ok(plan(s).focus.has("11334771"),s);
    for(const s of ["暴雨","雨伞","雷雨","雨的近况","问雨呢"]) assert.ok(!plan(s).focus.has("11334771"),s);
    add("11334772","雨");
    assert.equal(plan("雨 的近况").focus.size,0);
    assert.deepEqual([...plan("雨的近况",{groupAtIds:["11334772"]}).focus],["11334772"]);
  });
});

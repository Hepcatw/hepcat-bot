import {makeIntroBridge} from "./support/intro-bridge.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {isolate,config,bot,peer} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

const owner="99999999", key="group:123456", other="group:234567";
const sections=turn=>turn.text.split(/\n(?=\[[A-Z_]+\])/u)
  .filter(s=>/^\[(?:GROUP_WIKI|MEMORIES|RELATIONS)\]/.test(s)).join("\n");

test("person routing in group prompts",async t=>{
  const {mem,db}=await isolate(t,{ownerQQ:owner,allowPrivateNonOwner:false,botName:"阿哈",botAliases:"阿哈,哈哥"});
  const {buildGroupWiki}=await import("../shared/group-wiki.mjs");
  const bridge=await makeBridge();
  const settings={...config,ownerQQ:owner,botName:"阿哈",botAliases:"阿哈,哈哥"};
  const m="11000013", empty="11000014", split="11000015", now=Date.now();
  const add=(uid,name,content,scope=key,extra={})=>mem.saveMemory({scope,content,subject:name,
    aboutQQ:uid,aboutName:name,speakerQQ:uid,source:"panel",tier:0,...extra}).id;
  function user(uid,senderName,patch={}) {
    mem.appendChatLog({chatKey:key,senderId:uid,senderName,botId:bot,text:"晚上好"});
    mem.savePersonaPerson(uid,patch);
  }
  user(m,"SWARM IT",{nickname:"鼠",relationship:"群友"});
  user(empty,"阿南",{nickname:"阿南",relationship:"群友"});
  user(peer,"小林",{nickname:"小林",alias:"队长",relationship:"跑步搭档"});
  user(split,"星海",{nickname:"星海"});
  const school="鼠曾就读的学校开设有空乘专业";
  const ai="鼠从上半年开始使用AI";
  const aiId=add(m,"鼠",ai);
  const schoolId=add(m,"鼠",school);
  const spareId=add(m,"鼠","鼠的老家在春山");
  add(m,"鼠","鼠的私下学校是极光小学","private:"+m);
  add(m,"鼠","鼠收藏黑昼明信片",other);
  add(m,"鼠","过期历史大学资料",key,{validUntil:"2020-01-01"});
  add(empty,"阿南","阿南喜欢吃很辣的火锅");
  add(peer,"小林","小林喜欢在高原徒步");
  const multi=add(split,"星海","星海在南山大学就读。星海最爱喝咖啡。");
  mem.saveUserWikiCard(m,school+"。"+ai+"。鼠的老家在春山。私下学校是极光小学。");
  mem.saveUserWikiCard(empty,"阿南喜欢吃很辣的火锅。");
  mem.saveUserWikiCard(peer,"小林喜欢在高原徒步。");
  mem.saveUserWikiCard(split,"星海在南山大学就读。星海最爱喝咖啡。");
  mem.saveRelation({chatKey:key,subjName:"鼠",subjQQ:m,pred:"就读",objName:"南海职业学院"});
  mem.saveRelation({chatKey:key,subjName:"鼠",subjQQ:m,pred:"是",objName:"电竞队长"});
  mem.saveRelation({chatKey:key,subjName:"鼠",subjQQ:m,pred:"从上半年开始",objName:"使用AI"});
  mem.saveRelation({chatKey:key,subjName:"小林",subjQQ:peer,pred:"喜欢",objName:"攀岩"});
  const senderName=uid=>uid===owner?"群主":uid===m?"SWARM IT":uid===empty?"阿南":"小林";
  const item=(text,uid=owner,more={})=>({senderName:senderName(uid),senderId:uid,text,messageId:"701",...more});
  const ask=(text,uid=owner,more={})=>bridge(key,text,uid,{items:[item(text,uid,more)],convId:null,includePersona:true});
  const wiki=(text,uid=owner,opts={})=>buildGroupWiki({db,cfg:settings,chatKey:key,selfId:bot,
    ownerQQ:owner,items:[item(text,uid)],blocked:mem.getNoMemoryUserSet(),now,...opts});
  await t.test("ordinary chat needs neither an extra identity nor a personal record lookup",async()=>{
    const touched=[];
    const spy={prepare(sql){
      if(/FROM memories\s+WHERE obsolete=0|wiki_sources_json/.test(sql)) touched.push(sql);
      return db.prepare(sql);
    }};
    for (const q of ["今天天气如何","收到","哈哈哈哈","今天吃什么","早上好","今天吃什么？"]) {
      assert.equal(wiki(q,empty,{db:spy}).text,"",q);
      assert.equal(sections(await ask(q,empty)),"",q);
    }
    assert.equal(touched.length,0);
    const reserved=sections(await ask("早上好",peer));
    assert.match(reserved,/队长/);
    assert.match(reserved,/跑步搭档/);
    assert.doesNotMatch(reserved,/高原|徒步|攀岩/);
  });
  await t.test("explicit person, reference and follow-up can stay identity only",async()=>{
    for (const q of ["鼠 是谁","鼠 又来了","哈哥，特别是 鼠，非得赖你","跟 鼠 打个招呼","鼠 又在背后说你坏话","问一下 鼠","鼠 这个人怎么这么欠"]) {
      const out=await ask(q);
      assert.match(sections(out),/鼠\(11000013\).*SWARM IT/,q);
      assert.doesNotMatch(sections(out),/学校|空乘|AI|春山|学院|电竞|高原|极光|黑昼|攀岩/,q);
      assert.equal(out.touchMeta,null);
    }
    const tagged=sections(await ask("打个招呼",owner,{groupAtIds:[m]}));
    assert.match(tagged,/鼠\(11000013\)/);
    assert.doesNotMatch(tagged,/空乘|使用AI/);
  });
  await t.test("school, AI and introductions are independently routed; no duplication in relations",async()=>{
    for (const q of ["鼠 以前那个学校是干什么的？","详细介绍一下 鼠 的学校","鼠 之前学的什么专业","鼠 以前就读的学校在哪里？"]) {
      const r=await ask(q);
      assert.match(sections(r),/空乘专业/,q);
      assert.doesNotMatch(sections(r),/使用AI|春山|极光|过期历史|黑昼|电竞/,q);
      assert.equal((sections(r).match(/空乘专业/g)||[]).length,1);
      assert.ok(r.seenMemIds.includes(schoolId));
      assert.ok(!r.seenMemIds.includes(aiId) && !r.seenMemIds.includes(spareId));
    }
    for(const q of ["鼠 什么时候开始玩 AI 的？","鼠 又开始折腾 AI 了","鼠 使用 AI 吗"]) {
      const p=await ask(q);
      assert.equal((sections(p).match(/使用AI/g)||[]).length,1,q);
      assert.doesNotMatch(sections(p),/学校|空乘|春山|极光|黑昼|职业学院|电竞/);
      assert.equal(p.seenMemIds.filter(id=>id===aiId).length,1);
      assert.deepEqual(p.touchMeta.ids,[aiId]);
    }
    const withIntent=await makeIntroBridge();
    const introduce=text=>withIntent(key,text,owner,{items:[item(text)],convId:null,includePersona:true});
    const intro=sections(await introduce("哈哥，你对 鼠 这个人了解多少？"));
    // The mixed-source card is unaudited. Only the two newest room
    // facts are eligible for the introduction fallback.
    assert.match(intro,/春山/);
    assert.match(intro,/空乘专业/);
    assert.doesNotMatch(intro,/使用AI/);
    assert.doesNotMatch(intro,/极光|黑昼|过期历史/);
    const repeat=sections(await introduce("介绍一下 鼠"));
    assert.match(repeat,/春山/);
    assert.doesNotMatch(repeat,/极光|黑昼|过期历史/);
  });
  await t.test("ACP identity does not acknowledge unshown details and a second topic stays reachable",()=>{
    const seen=new Map(), knownIds=new Set();
    const request=text=>{
      const result=wiki(text,owner,{seen,knownIds});
      for(const [k,v] of result.seen)seen.set(k,v);
      for(const id of result.ids)knownIds.add(id);
      return result.text;
    };
    assert.doesNotMatch(request("鼠 是谁"),/空乘/);
    assert.equal(knownIds.size,0);
    assert.match(request("鼠 的学校"),/空乘/);
    assert.doesNotMatch(request("鼠 以前在哪读书"),/空乘/);
    assert.match(request("鼠 又开始折腾AI了"),/使用AI/);
    assert.doesNotMatch(request("鼠 的学校"),/空乘|使用AI/);
    assert.doesNotMatch(JSON.stringify([...seen]),/空乘|使用AI|SWARM/);
    assert.match(wiki("鼠 的学校").text,/空乘/);
  });
  await t.test("a partial hit may not mark a second clause as seen",async()=>{
    const p=await ask("星海在哪所大学就读");
    assert.match(sections(p),/南山大学/);
    assert.doesNotMatch(sections(p),/咖啡/);
    assert.ok(!p.seenMemIds.includes(multi));
    const r=wiki("星海喝咖啡吗",owner,{seen:new Map(p.seenProfiles)});
    assert.match(r.text,/咖啡/);
    assert.doesNotMatch(r.text,/南山大学/);
  });
  await t.test("keep independent comma-separated topics apart without breaking corrections",async()=>{
    const {rankFacts,wikiIntent}=await import("../shared/wiki-relevance.mjs");
    const route=(body,query)=>rankFacts([{body,id:1}],wikiIntent(query,{focus:true}),new Map(),["星海"]);
    const comma="星海在南山大学就读，最爱喝咖啡";
    assert.deepEqual(route(comma,"哪所大学").map(x=>[x.body,x.complete]),[["星海在南山大学就读",false]]);
    assert.deepEqual(route(comma,"他爱喝什么").map(x=>x.body),["最爱喝咖啡"]);
    const correction="星海以前在南山大学就读，现在改为在天河学院读书";
    assert.deepEqual(rankFacts([{body:correction,id:1}],wikiIntent("他的学校",{focus:true}),new Map([[1,{verified:true}]]),["星海"]).map(x=>[x.body,x.complete]),[[correction,true]]);
  });
  await t.test("non-personal room facts and underlying DM behavior remain available",async()=>{
    add("","团建","周日春分茶会在杏花园举办");
    assert.match(sections(await ask("春分茶会在哪举办？")),/杏花园/);
    assert.doesNotMatch((await bridge("private:"+owner,"鼠 的学校",owner)).text,/\[GROUP_WIKI\]/);
    assert.doesNotMatch((await bridge("private:"+owner+":work","鼠 的学校",owner)).text,/\[GROUP_WIKI\]/);
  });
  await t.test("correction wins immediately and no-memory blocks both routing and dedup evidence",async()=>{
    assert.ok(mem.updateMemoryContent(schoolId,"鼠 的学校只有烘焙专业").ok);
    const p=sections(await ask("鼠 的学校有什么专业？"));
    assert.match(p,/烘焙/);
    assert.doesNotMatch(p,/空乘/);
    mem.setNoMemoryUser(m,true);
    assert.doesNotMatch(sections(await ask("鼠 的学校有什么专业？")),/烘焙|空乘|11000013/);
  });
  await t.test("solo opted-out group speaker cannot trigger room-wide recall",async()=>{
    mem.setNoMemoryUser(m,true);
    const out=await ask("春分茶会在哪举办？",m);
    assert.doesNotMatch(out.text,/\[(?:RELATIONS|MEMORIES|GROUP_WIKI)\]|杏花园|电竞队长/);
    assert.equal(out.touchMeta,null);
    assert.deepEqual(mem.listRelations({chatKey:key,userIds:[],requireUserIds:true}),[]);
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {isolate,peer,bot} from "./support/sandbox.mjs";
import {turnIntent} from "../shared/memcore/assembler.mjs";

test("turn intent accepts missing configuration",()=>{
  assert.equal(turnIntent().mode,"SKIP");
  assert.deepEqual(turnIntent([{text:"几点见？"}],null),{mode:"ACTIVE",text:"几点见？"});
});

test("cascade budgets, speaker metadata and fail-closed degradation",async t=>{
  const calls=[],requests=[];
  let score=-8,selection=[],onVerify;
  globalThis.verifyBatch=async(query,documents,speaker,subject,recentUpdates)=>{
    requests.push({query,documents,speaker,subject,recentUpdates});
    onVerify?.();
    return typeof selection==="function"?selection(documents):selection;
  };
  globalThis.recordBatch=(query,passages,options)=>{
    calls.push({query,passages,...options});
    return score===null?null:passages.map(()=>score);
  };
  const stub="data:text/javascript,"+encodeURIComponent(
    "export const rerankAvailable=true, rerankLocalPairs=globalThis.recordBatch;");
  const hooks=registerHooks({resolve(specifier,context,next){
    if (specifier.endsWith("/verifier.mjs") && /(?:retriever|context-prompt)\.mjs$/.test(context.parentURL))
      return {shortCircuit:true,url:"data:text/javascript,export const verifyLocalDocuments=globalThis.verifyBatch"};
    if (specifier==="./reranker.mjs" && context.parentURL?.includes("/memcore/"))
      return {shortCircuit:true,url:stub};
    return next(specifier,context);
  }});
  t.after(()=>{hooks.deregister();delete globalThis.recordBatch;delete globalThis.verifyBatch;});
  const {mem,db}=await isolate(t);
  const scope="group:123456";
  const ask=query=>mem.searchMemoriesHybrid({query,whereKey:scope,allowedScopes:[scope],
    participantIds:[peer],speakerId:peer,speakerName:"晴岚",touch:false,strictMatch:true});
  const insert=db.prepare("INSERT INTO memories(bot_id,scope,about_qq,subject,content,created_at,said_at) VALUES(?,?,?,?,?,?,?)");
  const add=(body,n)=>Number(insert.run(bot,scope,peer,"晴岚","晴岚"+body,n,n).lastInsertRowid);
  for(let i=0;i<45;i++) add("观测记录编号"+i,i+3);
  for(const q of ["🤗","[图片]","@123456"]) assert.deepEqual(await ask(q),[]);
  assert.equal(calls.length,0);
  assert.deepEqual(await ask("晚安"),[]);
  assert.equal(calls.length,1);
  assert.equal(requests.length,0);
  score=4;
  const query="我的观测记录编号有哪些？";
  assert.deepEqual(await ask(query),[]);
  assert.equal(calls.at(-1).passages.length,24);
  assert.equal(requests.length,1);
  assert.equal(requests[0].documents.length,6);
  assert.equal(requests[0].query,query);
  assert.equal(requests[0].speaker,"晴岚");
  selection=[2,4];
  assert.equal((await ask(query)).length,2);
  selection=null;
  assert.deepEqual(await ask("完全无交集"),[]);
  assert.equal((await ask(query)).length,2);

  assert.equal(calls.at(-1).maxLen,192);
  const other="10000012";
  insert.run(bot,scope,other,"禾","禾在南门",1,1);
  const askGroup=query=>mem.searchMemoriesHybrid({query,whereKey:scope,allowedScopes:[scope],
    participantIds:[peer,other],focusIds:[other],speakerId:peer,speakerName:"新名",
    rosterNames:new Map([[other,["禾","小禾"]]]),touch:false,strictMatch:true});
  selection=[1];
  await askGroup("她在哪里？");
  assert.equal(requests.at(-1).subject,"禾 (别名: 小禾)");
  await askGroup("我和禾在哪里？");
  assert.equal(requests.at(-1).speaker,"新名 (别名: 晴岚)");
  assert.ok(calls.at(-1).passages.some(s=>s.includes("禾")));
  assert.ok(calls.at(-1).passages.some(s=>s.includes("新名")),JSON.stringify(calls.at(-1).passages.slice(0,3)));
  score=null;
  const direct=await askGroup("她在哪里？");
  assert.equal(direct[0]._verifiedText,"禾在南门");
  assert.equal(requests.at(-1).documents[0],direct[0]._verifiedText);
  assert.ok(requests.at(-1).documents.length<=6);
  score=4;
  const clock=Date.now;
  let now=Date.parse("2031-02-01T23:59:59+08:00");
  try {
    Date.now=()=>now;
    db.prepare("UPDATE memories SET valid_until=? WHERE about_qq=?").run("2031-02-01",other);
    assert.equal((await askGroup("她在哪里？")).length,1);
    onVerify=()=>{now+=2000;};
    assert.deepEqual(await askGroup("她在哪里？"),[]);
  } finally {Date.now=clock;onVerify=null;}

  await t.test("historical neural recall sees expired facts only inside their window",async()=>{
    const uid="10000044";
    const at=Date.parse("2025-03-01T12:00:00+08:00");
    const id=insert.run(bot,scope,uid,"雪松","雪松住在杭州",at,at).lastInsertRowid;
    db.prepare("UPDATE memories SET valid_until='2025-12-31' WHERE id=?").run(id);
    const search=query=>mem.searchMemoriesHybrid({query,whereKey:scope,allowedScopes:[scope],
      participantIds:[uid],focusIds:[uid],strictMatch:true,touch:false});
    try {
      Date.now=()=>Date.parse("2026-03-01T12:00:00+08:00");
      const rows=await search("他去年住在哪里？");
      assert.equal(rows[0]?.id,id);
      assert.match(rows[0]._verifiedText,/2025-03-01.*2025-12-31/);
      assert.deepEqual(await search("他现在住在哪里？"),[]);
    } finally {Date.now=clock;}
  });

  await t.test("updated introductions use only approved room facts and never old card prose",async()=>{
    const {makeBridge}=await import("./support/bridge.mjs");
    const bridge=await makeBridge();
    for (const [uid,name,message,update,keep,omit] of [
      ["10000031","青梨","我现在住在南京","南京","常喝咖啡","杭州"],
      ["10000032","青杏","我改喝红茶","红茶","住在杭州","咖啡"],
      ["10000033","青桃","我现在住在南京","南京",null,"杭州|咖啡"]
    ]) {
      mem.savePersonaPerson(uid,{nickname:name});
      const facts=["住在杭州","常喝咖啡"];
      for (const body of facts) insert.run(bot,scope,uid,name,name+body,1,1);
      mem.saveUserWikiCard(uid,name+"住在杭州。"+name+"常喝咖啡。");
      mem.appendChatLog({chatKey:scope,senderId:uid,senderName:name,botId:"10000001",text:message});
      const before=requests.length;
      selection=keep?docs=>[docs.findIndex(d=>d.includes(keep))+1]:null;
      const out=await bridge(scope,"介绍一下"+name,"10000018");
      assert.equal(requests.length,before+1);
      assert.ok(requests.at(-1).recentUpdates.includes(update));
      assert.equal(requests.at(-1).documents.length,2);
      assert.ok(out.text.includes("提到 "+name+"("+uid+")"));
      assert.doesNotMatch(out.text,new RegExp(omit));
      if (keep) assert.ok(out.text.includes(keep));
      else assert.equal(out.touchMeta,null);
    }
  });

  await t.test("maintenance during relation inference invalidates wiki evidence and touches",async()=>{
    const {makeBridge}=await import("./support/bridge.mjs");
    const bridge=await makeBridge();
    const uid="10000039",name="青杉";
    mem.savePersonaPerson(uid,{nickname:name});
    mem.appendChatLog({chatKey:scope,senderId:uid,senderName:name,botId:"10000001",text:"早上好"});
    const id=insert.run(bot,scope,uid,name,name+"经常在紫竹林散步",1,1).lastInsertRowid;
    db.prepare("UPDATE memories SET tier=2 WHERE id=?").run(id);
    mem.saveRelation({chatKey:scope,subjQQ:uid,subjName:name,pred:"认识",objName:"小桥"});
    score=4;
    selection=[1];
    const ask=()=>bridge(scope,name+"在哪里散步？","10000018");
    assert.match((await ask()).text,/紫竹林/);
    const revision=mem.getChatRevision(scope),forget=mem.getForgetVersion();
    let changed;
    onVerify=()=>{
      if (requests.at(-1).documents.includes(name+"认识小桥"))
        changed=mem.supersedeMemory(id,0,{maintenance:true});
    };
    const out=await ask();
    onVerify=null;
    assert.ok(changed?.ok,JSON.stringify(changed));
    assert.equal(mem.getChatRevision(scope),revision);
    assert.equal(mem.getForgetVersion(),forget);
    assert.doesNotMatch(out.text,/紫竹林/);
    assert.deepEqual(out.seenMemIds,[]);
    assert.equal(out.touchMeta,null);
  });

  await t.test("group relations require verification and exclude both owner endpoints",async()=>{
    const {makeBridge}=await import("./support/bridge.mjs");
    const bridge=await makeBridge();
    mem.savePersonaPerson(peer,{nickname:"晴岚"});
    mem.appendChatLog({chatKey:scope,senderId:peer,senderName:"晴岚",botId:"10000001",text:"早上好"});
    const owner="99999999";
    for(const [subjQQ,objQQ,objName] of [[peer,other,"禾"],[peer,owner,"私有甲"],[owner,peer,"私有乙"]]) {
      mem.saveRelation({chatKey:scope,subjQQ,subjName:subjQQ===peer?"晴岚":"主人",pred:"认识",objQQ,objName});
    }
    score=-9;
    const askRelation=()=>bridge(scope,"晴岚认识谁？","10000018");
    for(const answer of [[],null,[1]]) {
      selection=answer;
      const out=await askRelation();
      assert.deepEqual(requests.at(-1).documents,["晴岚认识禾"]);
      if(answer?.length) assert.match(out.text,/\[RELATIONS\] 晴岚认识禾/);
      else assert.doesNotMatch(out.text,/\[RELATIONS\]/);
    }
    const row=mem.listRelations({chatKey:scope}).find(r=>r.obj_name==="禾");
    const rev=mem.getChatRevision(scope);
    onVerify=()=>db.prepare("UPDATE memory_relations SET pred='曾经认识' WHERE id=?").run(row.id);
    assert.doesNotMatch((await askRelation()).text,/\[RELATIONS\]/);
    assert.equal(mem.getChatRevision(scope),rev);
    onVerify=()=>mem.deleteRelation(row.id);
    assert.doesNotMatch((await askRelation()).text,/\[RELATIONS\]/);
    assert.notEqual(mem.getChatRevision(scope),rev);
    onVerify=null;
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isolate, peer, bot, root, config } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

function call(env,name,args,readonly=false) {
  const input=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})+"\n";
  const r=spawnSync(process.execPath,["tests/support/mcp-fixture.mjs",...(readonly?["--mode=chat"]:[])],{
    input,cwd:root,env,windowsHide:true,encoding:"utf8",timeout:15000,maxBuffer:8*1024*1024,
  });
  assert.equal(r.status,0,r.stderr);
  const {result}=JSON.parse(r.stdout.trim());
  if(readonly) return result;
  assert.ok(!result.isError,JSON.stringify(result.content).slice(0,400));
  return result.structuredContent;
}

test("Wiki sources, corrections and in-flight drafts use only current eligible facts", async t => {
  const {mem,db,env,base} = await isolate(t,{ownerQQ:"99999999",ignoredBotIds:[]});
  const {loadConfig} = await import("../shared/config.mjs");
  const {compilePersonWikiCards} = await import("../shared/memory-distiller.mjs");
  const cfg=loadConfig(), other="10000025", dm="private:"+peer, group="group:123456";
  const add=(text,scope=dm,extra={})=>{
    const item=mem.saveMemory({scope,content:text,subject:"小林",aboutQQ:peer,speakerQQ:peer,tier:0,...extra});
    assert.ok(item.id,JSON.stringify(item));
    return item.id;
  };
  const compile=customCompileFn=>compilePersonWikiCards(cfg,{userId:peer,force:true,maxPeople:1,customCompileFn});
  const candidate=()=>mem.listWikiCompileCandidates({userId:peer,force:true})[0];
  const facts=()=>candidate()?.memories.map(m=>m.id) || [];
  const refs=()=>JSON.parse(db.prepare("SELECT wiki_sources_json FROM user_profiles WHERE user_id=?").get(peer).wiki_sources_json);
  const detail=()=>call(env,"qq_persona_wall_person",{qq:peer,includeAvatars:false});
  const fresh=add("小林每逢周末弹钢琴");
  const valid=add("小林平时爱打羽毛球",group);
  await t.test("scope, validity and privacy exclusions run before the 35-item limit",()=>{
    add("旧工作记录",dm+":work");
    add("他人私聊记录","private:"+other);
    add("他人用户记录","user:"+other);
    add("传闻人物爱好",dm,{status:"hearsay"});
    add("未来才生效的习惯",dm,{validFrom:"2099-01-01"});
    const insert=db.prepare("INSERT INTO memories(scope,subject,content,source,status,created_at,about_qq,speaker_qq,valid_until) VALUES(?,?,?,?,?,?,?,?,?)");
    for (let i=0;i<36;i++) insert.run(dm,"小林","已过期的资料"+i,"panel","fact",Date.now()+i+10,peer,peer,"2020-01-01");
    assert.deepEqual(facts(),[valid,fresh]);
    assert.equal(mem.listWikiCompileCandidates({maxPeople:5,minMemories:3,force:true}).length,0);
  });
  await t.test("source correction clears the old card and blocks the pending draft",async()=>{
    mem.saveUserWikiCard(peer,"小林周末在家练习钢琴。");
    const old=detail();
    assert.equal(old.wikiSourceMode,"candidate");
    assert.deepEqual(old.wikiSources.map(r=>r.id),[valid,fresh]);
    const result=await compile(async body=>{
      assert.match(body,/弹钢琴/);
      assert.doesNotMatch(body,/旧工作记录|他人私聊|他人用户|已过期/);
      assert.ok(mem.updateMemoryContent(fresh,"小林每逢周末弹吉他").ok);
      return "小林喜欢在家里练习钢琴曲。";
    });
    assert.equal(result.compiled,0);
    assert.equal(mem.getPersonaPerson(peer).person.wikiCard,"");
    assert.equal(mem.getPersonaPerson(peer).person.wikiUpdatedAt,0);
  });
  await t.test("single-person recompilation and supersession respect the existing chat boundaries",async()=>{
    const result=await compile(async body=>{
      assert.match(body,/弹吉他/);
      assert.doesNotMatch(body,/钢琴/);
      return "小林会在周末练习吉他，也喜欢打羽毛球。";
    });
    assert.equal(result.compiled,1);
    const page=detail();
    assert.equal(page.wikiSourceMode,"compiled");
    assert.deepEqual(page.wikiSources.map(r=>r.id),facts());
    assert.deepEqual(page.wikiSources.map(r=>r.id).sort((a,b)=>a-b),[fresh,valid]);
    assert.deepEqual(refs(),page.wikiSources.map(({id,revision})=>({id,revision})));
    assert.equal("wiki_sources_json" in mem.getUserProfile(peer),false);
    const bridge=await makeBridge();
    const rendered=async key=>JSON.stringify(await bridge(key,"你好",peer,{convId:null,includePersona:true}));
    assert.match(await rendered(dm),/周末练习吉他/);
    assert.doesNotMatch(await rendered(group),/周末练习吉他/);
    assert.ok(mem.supersedeMemory(fresh).ok);
    assert.deepEqual(refs(),[]);
    assert.equal(mem.getUserProfile(peer).wikiCard,"");
    assert.deepEqual(facts(),[valid]);
    assert.equal(mem.getPersonaPerson(peer).person.wikiUpdatedAt,0);
  });
  await t.test("new facts and concurrent recompile invalidate drafts without writing stale text",async()=>{
    let version=mem.getForgetVersion();
    const result=await compile(async()=>{
      add("小林每逢暑假去江边游泳");
      assert.equal(mem.getForgetVersion(),version);
      return "小林目前只在室内打羽毛球。";
    });
    assert.equal(result.compiled,0);
    assert.equal(mem.getUserProfile(peer).wikiCard,"");
    const racing=await compile(async()=>{
      const other=await compile(async()=>"小林除了打羽毛球，夏天也会去游泳。");
      assert.equal(other.compiled,1);
      return "小林目前只在室内打羽毛球。";
    });
    assert.equal(racing.compiled,0);
    assert.match(mem.getUserProfile(peer).wikiCard,/游泳/);
    assert.equal(mem.listWikiCompileCandidates({minMemories:2}).length,0);
  });
  await t.test("panel only edits a matching current source and leaves recompilation optional",async()=>{
    const previous=refs();
    const newer=add("小林在家自己冲咖啡");
    const page=detail();
    assert.equal(page.wikiSourceMode,"compiled");
    assert.deepEqual(page.wikiSources.map(x=>x.id),previous.map(x=>x.id));
    assert.equal(page.wikiSources.some(x=>x.id===newer),false);
    const row=page.wikiSources.find(x=>x.id===valid);
    const args={qq:peer,id:valid,expectedRevision:row.revision,content:"小林平时爱打乒乓球"};
    assert.equal(call(env,"qq_memory_update",args,true).isError,true);
    assert.equal(call(env,"qq_memory_update",{...args,qq:other}).reason,"wiki_source_conflict");
    assert.ok(call(env,"qq_memory_update",args).ok);
    assert.deepEqual(refs(),[]);
    assert.equal(mem.getUserProfile(peer).wikiCard,"");
    assert.equal(call(env,"qq_memory_update",{...args,content:"过时的旧页面修改"}).reason,"wiki_source_conflict");
    assert.equal(call(env,"qq_memory_supersede",args).reason,"wiki_source_conflict");
    const res=await compile(async body=>{
      assert.match(body,/乒乓球/);
      assert.doesNotMatch(body,/羽毛球|旧页面/);
      return "小林喜欢打乒乓球，也在家冲咖啡。";
    });
    assert.equal(res.compiled,1);
    const updated=detail().wikiSources.find(x=>x.id===valid);
    assert.notEqual(updated.revision,row.revision);
    assert.ok(call(env,"qq_memory_supersede",{qq:peer,id:valid,expectedRevision:updated.revision}).ok);
    assert.deepEqual(refs(),[]);
    assert.equal(mem.getUserProfile(peer).wikiCard,"");
    const source=detail().wikiSources.find(x=>x.id===newer);
    mem.setNoMemoryUser(peer,true);
    assert.equal(call(env,"qq_memory_update",{...args,id:newer,expectedRevision:source.revision}).reason,"no_memory_user");
    assert.deepEqual(mem.getPersonaPerson(peer)?.wikiSources || [],[]);
  });
  await t.test("history, last nickname, active sessions and deletion stay scoped to the current account",()=>{
    const key="private:"+other,otherBot="10000002";
    const log=(botId,senderName)=>mem.appendChatLog({chatKey:key,senderId:other,senderName,text:"本地合成记录",botId});
    const first=log(bot,"甲");
    log(otherBot,"乙");
    assert.equal(mem.getRecentChatLog(key).length,1);
    const history=mem.listChatSessions().find(s=>s.chat_key===key);
    assert.equal(history.total_messages,1);
    assert.equal(history.last_sender_name,"甲");
    assert.equal(mem.listChatSessions(otherBot).find(s=>s.chat_key===key).last_sender_name,"乙");
    db.prepare("UPDATE chat_log SET created_at=1 WHERE chat_key=?").run(key);
    mem.clearChatLogs({chatKey:key,olderThanMs:1000});
    assert.equal(db.prepare("SELECT id FROM chat_log WHERE id=?").get(first),undefined);
    log(bot,"丙");
    mem.clearChatLogs({chatKey:key});
    assert.deepEqual(db.prepare("SELECT bot_id FROM chat_log WHERE chat_key=?").all(key).map(x=>x.bot_id),[otherBot]);
    for(let i=0;i<53;i++) mem.upsertChatSession("private:"+(700000+i),"test-"+i);
    db.prepare("UPDATE chat_sessions SET context_bot_id=? WHERE conversation_id='test-0'").run(otherBot);
    db.prepare("UPDATE chat_sessions SET conversation_id='' WHERE conversation_id='test-1'").run();
    const status=call(env,"qq_get_status",{includeAvatars:false,summaryOnly:true});
    assert.equal(status.activeSessionCount,51);
    assert.equal(status.sessions.length,50);
    assert.equal(status.sessions.some(s=>s.conversation_id==="test-0"),false);
  });
  await t.test("background usage, manual affinity and panel memory retain their source",()=>{
    for (const source of ["chat","media_bypass"]) {
      mem.recordTokenUsage({source,model:"demo",chatKey:group,inputTokens:3,cachedWriteTokens:7,totalTokens:10});
    }
    const stats=mem.getTokenUsageStats();
    assert.equal(stats.recent.find(r=>r.source==="media_bypass").isBackground,true);
    assert.equal(stats.recent.find(r=>r.source==="chat").isBackground,false);
    assert.equal(stats.recent.find(r=>r.source==="media_bypass").cachedWriteTokens,7);
    assert.equal(stats.byModel.find(r=>r.model==="demo").cachedWriteTokens,14);
    assert.ok(call(env,"qq_memory_affinity",{userId:other,score:55}).ok);
    assert.equal(mem.getAffinity(other).events.at(-1).chatKey,"panel");
    const manual=call(env,"qq_memory_save",{scope:group,subject:"测试",aboutQQ:other,content:"喜欢骑自行车",source:"panel"});
    assert.equal(db.prepare("SELECT source FROM memories WHERE id=?").get(manual.memory.id).source,"panel");
  });
  if (config.agentBackend==="openai") await t.test("API persona changes leave the ACP work agent intact",()=>{
    const owner=path.join(base,".gemini","antigravity","sidecar_data","hepcat-bot","cat-workspace",".agents","agents","hepcat-owner.md");
    fs.mkdirSync(path.dirname(owner),{recursive:true});
    fs.writeFileSync(owner,"Keep working");
    call(env,"qq_config_update",{activePersona:"default"});
    assert.equal(fs.readFileSync(owner,"utf8"),"Keep working");
  });
});

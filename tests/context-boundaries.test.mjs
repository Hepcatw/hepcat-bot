import assert from "node:assert/strict";
import test from "node:test";
import {isolate,bot,peer,config} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

test("short-term scope, delivery order and prompt bounds",async t=>{
  const owner="99999999", day=86_400_000;
  const {mem,db}=await isolate(t,{ownerQQ:owner,workingMemoryTurns:0,episodicMemoryEnabled:true,
    firstTurnRecentContextLines:3,maxMsgChars:40,memoryGroupImpressionEnabled:false});
  const {getConversationContext,conflictsWithEpisodes}=await import("../shared/conversation-context.mjs");
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const bridge=await makeBridge();
  let serial=0;
  const log=(key,uid,text,name="南星",age=0)=>{
    const id=mem.appendChatLog({chatKey:key,botId:bot,senderId:uid,senderName:name,
      text,messageId:String(++serial),isBot:uid===bot});
    assert.ok(id);
    if(age) db.prepare("UPDATE chat_log SET created_at=created_at-? WHERE id=?").run(age,id);
    return id;
  };
  const ctx=(chatKey,senderId,text="现在怎样？")=>getConversationContext(db,{
    cfg:loadConfig(),chatKey,items:[{text,senderId}],selfId:bot});
  const combined=b=>[...(b.history||[]).map(h=>h.content),b.text].join("\n");
  await t.test("expire old plans and statuses without expiring pending future commitments",()=>{
    const stale="11000111", key="private:"+stale;
    log(key,stale,"约定取消","甲",11*day);
    log(key,stale,"今天正在研究木工","甲",2*day);
    log(key,stale,"待办：给兰花浇水","甲",2*day);
    const old=ctx(key,stale);
    assert.match(old.summary,/给兰花浇水/);
    assert.doesNotMatch(old.summary,/木工|已取消/);
    assert.equal(conflictsWithEpisodes(old,"约定周五",stale),false);
    const related="11000112", room="private:"+related;
    log(room,related,"下下周日晚八点打本","乙",8*day);
    const active=ctx(room,related);
    assert.match(active.summary,/打本\/日期=下下周日/);
    assert.match(active.summary,/打本\/时间=晚八点/);
    assert.equal(conflictsWithEpisodes(active,"周一打本",related),true);
    assert.equal(conflictsWithEpisodes(active,"周一开会",related),false);
    const done="11000113", direct="private:"+done;
    log(direct,done,"今晚八点开会","丙",2*day);
    log(direct,done,"明天下午见面","丙",3*day);
    assert.doesNotMatch(ctx(direct,done).summary,/开会|见面/);
    const generic="11000114", plain="private:"+generic;
    log(plain,generic,"约定取消");
    const r=ctx(plain,generic);
    assert.equal(conflictsWithEpisodes(r,"约定周一",generic),true);
    assert.equal(conflictsWithEpisodes(r,"周一打本",generic),false);
    assert.equal(conflictsWithEpisodes(r,"周一面试",generic),false);
  });
  await t.test("a question about another speaker uses only their visible correction on this subject",async()=>{
    const group="group:123456", uid="11000221", name="青山";
    mem.saveUserProfile({userId:uid,nickname:name});
    mem.saveMemory({scope:group,aboutQQ:uid,speakerQQ:uid,subject:name,tier:0,source:"panel",content:"青山下周六打本"});
    log(group,uid,"下周六打本",name);
    log(group,uid,"改成周日",name);
    log(group,uid,"我住在北山镇",name);
    log("group:234567",uid,"下周三打本",name);
    const question="青山哪天打本？";
    const text=combined(await bridge(group,question,peer));
    assert.match(text,/打本\/日期=下周日/);
    assert.doesNotMatch(text,/周六|周三|北山镇/);
    assert.ok(text.endsWith(question));
    const who=combined(await bridge(group,"青山是谁来着？",peer));
    assert.match(who,/青山\(11000221\)/);
    assert.doesNotMatch(who,/打本|北山镇/);
    const askAddress=combined(await bridge(group,"青山现在住在哪里？",peer));
    assert.match(askAddress,/北山镇/);
    assert.doesNotMatch(askAddress,/打本/);
    const cfg=loadConfig();
    try {
      saveConfig({...cfg,allowedGroups:["234567"],allowAllGroups:false});
      assert.doesNotMatch(combined(await bridge(group,question,peer)),/打本\/日期|11000221|北山镇/);
    } finally {saveConfig(cfg);}
    assert.match(combined(await bridge(group,question,peer)),/下周日/);
    mem.setNoMemoryUser(uid,true);
    assert.doesNotMatch(combined(await bridge(group,question,peer)),/周日|11000221|北山镇/);
  });
  await t.test("one corrected sentence does not erase a private card or duplicate its exact facts",async()=>{
    const dm="private:"+peer, fact="咖啡口味是海盐拿铁", q="咖啡口味";
    const saved=mem.saveMemory({scope:dm,aboutQQ:peer,subject:"南星",content:fact});
    mem.saveUserProfile({userId:peer,nickname:"南星"});
    mem.saveUserWikiCard(peer,"以前叫我旧友。"+fact+"。经常去海边散步。");
    mem.saveChatImpression({chatKey:dm,shortTerm:fact,shortTermThrough:Date.now()});
    log(dm,peer,"以后叫我小枝");
    const logCount=()=>db.prepare("SELECT COUNT(*) AS n FROM memory_recall_log").get().n;
    const before=logCount();
    const turn=await bridge(dm,q,peer,{extraContext:"[QUOTED]\n参考资料仅供本次"});
    const text=combined(turn);
    assert.equal(text.split(fact).length-1,1,text);
    assert.match(text,/小枝/);
    assert.match(text,/海边散步/);
    assert.doesNotMatch(text,/旧友/);
    assert.equal(text.split("参考资料仅供本次").length-1,1);
    assert.ok(text.endsWith(q),text);
    assert.equal(logCount(),before);
    assert.ok(turn.touchMeta?.recallLog?.shownIds.includes(saved.id));
    assert.equal(turn.touchMeta.recallLog.whereKey,dm);
    mem.recordRecallLog(turn.touchMeta.recallLog);
    assert.equal(logCount(),before+1);
  });
  await t.test("only the dedicated work conversation can supply any coding history",async()=>{
    saveConfig({...loadConfig(),workingMemoryTurns:10});
    const dm="private:"+owner, work=dm+":work";
    mem.saveUserProfile({userId:owner,nickname:"仅普通人设",alias:"私聊别称"});
    mem.saveUserWikiCard(owner,"私聊个人卡");
    mem.saveMemory({scope:"user:"+owner,subject:"个人",aboutQQ:owner,content:"咖啡口味是山茶拿铁"});
    log(dm,owner,"仅普通私聊原话");
    log(work,owner,"工作段落一");
    const r=await bridge(work,"咖啡口味",owner,{ownerQQ:owner,isOwner:true,extraContext:"[QUOTED]\n引用代码"});
    const text=combined(r);
    assert.match(text,/引用代码/);
    assert.doesNotMatch(text,/私聊|仅普通|山茶拿铁|PROFILES|MEMORIES|SHORT_TERM|OTHER_GROUPS|RESTARTED/);
    if(config.agentBackend==="openai") assert.match(text,/工作段落一/);
    else assert.doesNotMatch(text,/工作段落一/);
  });
  await t.test("the restored ACP feed honours both limits while Responses keeps its stable history prefix",async()=>{
    const uid="11000331", dm="private:"+uid;
    for(let i=1;i<=6;i++)log(dm,uid,"原话"+i+"甲".repeat(200)+"完整结尾");
    const q="最新消息";
    const first=await bridge(dm,q,uid);
    assert.ok(first.text.endsWith(q));
    if(config.agentBackend==="openai") {
      assert.equal(first.history.length,6);
      assert.ok(first.history.every(m=>m.content.endsWith("完整结尾")));
      log(dm,uid,"下一轮");
      const second=await bridge(dm,q,uid,{convId:"offline",includePersona:false});
      assert.deepEqual(second.history.slice(0,first.history.length),first.history);
    } else {
      assert.match(first.text,/\[RECENT\]/);
      assert.doesNotMatch(first.text,/原话[123]|完整结尾/);
      for(const i of [4,5,6])assert.match(first.text,new RegExp("原话"+i));
      assert.equal(first.history.length,3);
      assert.ok(first.history.every(m=>m.content.length<=41));
      saveConfig({...loadConfig(),firstTurnRecentContextLines:0});
      assert.doesNotMatch(combined(await bridge(dm,q,uid)),/RECENT|原话/);
      saveConfig({...loadConfig(),firstTurnRecentContextLines:40,maxMsgChars:1000});
      for(let i=1;i<=15;i++)log(dm,uid,"长记录"+i+"乙".repeat(2000));
      const capped=await bridge(dm,q,uid);
      assert.ok(capped.text.length<4300,capped.text.length);
      assert.match(capped.text,/长记录15/);
    }
  });
});

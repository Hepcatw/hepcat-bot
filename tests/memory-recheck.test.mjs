import test from "node:test";
import assert from "node:assert/strict";
import {isolate,peer,bot} from "./support/sandbox.mjs";

test("memory recheck on a synthetic mobile store",async t=>{
  const owner="12000444",hidden="12000888",room="group:123456",other="group:234567",day=86400000;
  const groups=["123456","234567","345678","456789","567890","678901","789012","890123"];
  const {mem:m,db}=await isolate(t,{ownerQQ:owner,dryRun:false,allowedGroups:groups,
    memoryDistillEnabled:true,memoryDistillMinMessages:10,memoryDistillDailyBatches:50,
    memoryDistillPresentOnly:false,memoryTierGrowEnabled:true,memoryCompressEnabled:false});
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
  const {distillChatKey,runMemoryDistillCycle}=await import("../shared/memory-distiller.mjs");
  const a=await import("../shared/memory-access.mjs");
  const one=(sql,...args)=>db.prepare(sql).get(...args);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  const fact=id=>one("SELECT * FROM memories WHERE id=?",id);
  const row=id=>one("SELECT * FROM chat_log WHERE id=?",id);
  const say=(chatKey,text,senderId=peer,extra={})=>m.appendChatLog({senderId,senderName:senderId===peer?"小林":"小湖",botId:bot,chatKey,text,...extra});
  const save=(content,patch={})=>{
    const r=m.saveMemory({subject:"小林",scope:room,tier:2,content,source:"rotation",aboutQQ:peer,speakerQQ:peer,...patch});
    assert.ok(r.id,JSON.stringify(r)); return r.id;
  };
  const pending=k=>m.getChatLogsAfter(k,m.getDistillCursor(k).lastLogId,200,undefined,true).map(r=>r.id);
  const restrictTeam=enabled=>saveConfig({...loadConfig(),allowedGroups:enabled?groups.filter(g=>g!=="234567"):groups});

  await t.test("legacy cursor ownership follows an exact ledger boundary, never the first process",()=>{
    const k="group:890123",primary="12000333";
    const id=say(k,"这是一条主账号的历史记录",peer,{botId:primary});
    run("DELETE FROM app_meta WHERE key='distill_cursor_owner'");
    run("INSERT OR REPLACE INTO memory_distill_cursors(bot_id,chat_key,last_log_id,last_run_at) VALUES('',?,?,?)",k,id,Date.now());
    assert.equal(m.getDistillCursor(k).lastLogId,0);
    assert.notEqual(m.getAppMeta("distill_cursor_owner"),bot);
    assert.equal(one("SELECT last_log_id n FROM memory_distill_cursors WHERE bot_id='' AND chat_key=?",k).n,id);
  });

  await t.test("one suspended speaker cannot repeatedly pin 35 allowed lines",async()=>{
    const blocked=say(room,"我喜欢在山里慢跑",hidden);
    const clean=Array.from({length:35},(_,j)=>say(room,"今年打算去城里学画画，第"+(j+1)+"件事要准备完成"));
    db.exec("CREATE TEMP TABLE writes(id INTEGER); CREATE TEMP TRIGGER counts AFTER UPDATE OF rotation_done ON main.chat_log BEGIN INSERT INTO writes VALUES(old.id); END;");
    blockUser(hidden,{category:"test"});
    const calls=[];
    try {
      const res=await runMemoryDistillCycle(loadConfig(),{selfId:bot,force:true,drainAll:true,customDistillFn:async prompt=>{
        assert.doesNotMatch(prompt,/山里慢跑/);
        calls.push(...prompt.match(/第\d+件/g)||[]);
        return {facts:[]};
      }});
      assert.deepEqual(res.results.filter(r=>r.chatKey===room).map(r=>r.processed),[10,10,10,5]);
      assert.equal(calls.length,35);
      assert.equal(new Set(calls).size,35);
      assert.equal(row(blocked).distill_deferred,1);
      assert.equal(m.getDistillCursor(room).lastLogId,clean.at(-1));
      assert.deepEqual(pending(room),[]);
      assert.equal(one("SELECT count(*) n FROM writes").n,0);
    } finally {unblockUser(hidden);}
    assert.deepEqual(pending(room),[blocked]);
    assert.deepEqual(m.listDistillCandidates(1,20).filter(r=>r.chatKey===room).map(r=>r.newCount),[1]);
    const queued=say(room,"刚刚收到的消息");
    m.updateDistillCursor(room,queued,clean.at(-1));
    assert.deepEqual(pending(room),[blocked]);
    m.updateDistillCursor(room,blocked);
    assert.equal(row(blocked).distill_deferred,0);
    assert.equal(m.getDistillCursor(room).lastLogId,queued);
    assert.deepEqual(pending(room),[]);
    assert.equal(row(blocked).memory_visible,1);
  });

  await t.test("proof-linked impressions survive an intervening room exclusion without copying private text",async()=>{
    say(room,"我的昵称是小林");
    const version=m.getChatRevision(room);
    m.saveUserProfile({userId:peer,nickname:"小林",impression:"熟悉航天历史"});
    const old=JSON.stringify(m.getMemoryChanges(room));
    m.saveRelation({chatKey:room,subjName:"小林",subjQQ:peer,pred:"同事",objName:"小乔",speakerQQ:peer});
    assert.notEqual(JSON.stringify(m.getMemoryChanges(room)),old);
    assert.equal(m.getChatRevision(room),version);
    say(other,"我在这里分享航天故事");
    restrictTeam(true);
    try {
      assert.equal(m.getPromptProfile(peer).impression,"");
      const quote="我周末喜欢在湖边慢跑";
      const start=say(room,quote);
      for(const s of ["我今年在市里工作了三个月","对了我们下午一起看电影吧","下个月去看山上的红叶"]) say(room,s);
      const result=await distillChatKey(room,loadConfig(),{selfId:bot,force:true,afterLogId:start-1,
        customDistillFn:async prompt=>{
          assert.doesNotMatch(prompt,/航天历史/);
          return {people:[{qq:peer,impression:{text:"周末喜欢在湖边慢跑",quote}}]};
        }});
      assert.equal(result.profiles,1,JSON.stringify(result));
      assert.equal(one("SELECT impression FROM user_profiles WHERE user_id=?",peer).impression,"熟悉航天历史");
      assert.equal(m.getPromptProfile(peer).impression,"周末喜欢在湖边慢跑");
      assert.ok(!("evidence_json" in m.getPromptProfile(peer)));
      const id=save("小林喜欢周末慢跑");
      const person=m.listWikiCompileCandidates({userId:peer,force:true})[0];
      assert.ok(person.memories.some(r=>r.id===id));
      assert.doesNotMatch(JSON.stringify(person),/航天历史/);
      assert.ok(m.saveUserWikiCard(peer,"周末常去慢跑。",Date.now(),{person,version:m.getForgetVersion(),room}).ok);
      assert.equal(m.getPromptProfile(peer).wiki_card,"周末常去慢跑。");
      run("UPDATE memories SET content='已经改成游泳' WHERE id=?",id);
      assert.equal(m.getPromptProfile(peer).wiki_card,"");
      run("UPDATE chat_log SET memory_visible=0 WHERE id=?",start);
      assert.equal(m.getPromptProfile(peer).impression,"");
      run("UPDATE chat_log SET memory_visible=1 WHERE id=?",start);
    } finally {restrictTeam(false);}
    assert.equal(m.getPromptProfile(peer).impression,"熟悉航天历史；周末喜欢在湖边慢跑");
  });

  await t.test("a human reply is traced by message id in its own account and room",()=>{
    const who="14000123", k="group:345678";
    say(k,"这是原先被引用的消息",hidden,{messageId:"901"});
    say(room,"另一个群同号记录",peer,{messageId:"901"});
    const q=say(k,"我引用刚才的发言",who,{replyToId:"901"});
    blockUser(hidden,{category:"test"});
    try {
      m.getDb();
      assert.equal(a.mixedProfileEvidence(db,who),true);
      run("UPDATE chat_log SET bot_id='90000123' WHERE id=?",q);
      assert.equal(a.mixedProfileEvidence(db,who),false);
    } finally {unblockUser(hidden);}
  });

  await t.test("verified summaries and delivered replies stay separate from hidden sources; old proof is reversible",()=>{
    const k="group:456789",clean="14000555";
    say(k,"我养了一只宠物",hidden);
    m.saveChatImpression({chatKey:k,topics:"宠物饲养",vibe:"海风",sourceIds:[hidden]});
    const at=Date.now();
    m.recordBotGroupReply({chatKey:k,body:"很久前的海风",sourceIds:[hidden],deliveredAt:at-3*day});
    m.recordBotGroupReply({chatKey:k,body:"很久前的阳光",sourceIds:[clean],deliveredAt:at-3*day});
    m.recordBotGroupReply({chatKey:k,body:"受限的回复",sourceIds:[hidden],deliveredAt:at-3*day+1});
    blockUser(hidden,{category:"test"});
    try {
      assert.equal(m.getPromptImpression(k),null);
      say(k,"明天一起去夜跑",clean);
      m.saveChatImpression({chatKey:k,topics:"夜跑",sourceIds:[clean]});
      const imp=m.getPromptImpression(k);
      assert.equal(imp.topics,"夜跑");
      assert.equal(imp.vibe,"");
      assert.doesNotMatch(JSON.stringify(imp),/海风|宠物|isolated_json/);
      const logId=say(k,"一起跑步吧",bot,{isBot:true,botReplyTo:clean,messageId:"8844"});
      m.recordBotGroupReply({chatKey:k,messageId:"8844",logId,body:"一起跑步吧",sourceIds:[clean]});
      m.recordBotGroupReply({chatKey:k,body:"没有可验证来源的旧记录"});
      assert.deepEqual(m.listRecentBotGroupReplies().filter(r=>r.chat_key===k).map(r=>r.body),["一起跑步吧"]);
      assert.equal(one("SELECT COUNT(*) n FROM bot_group_replies WHERE body='很久前的阳光'").n,0);
      assert.equal(one("SELECT COUNT(*) n FROM bot_group_replies WHERE body='很久前的海风'").n,1);
      run("UPDATE chat_log SET memory_visible=0 WHERE id=?",logId);
      assert.equal(m.listRecentBotGroupReplies().some(r=>r.chat_key===k),false);
    } finally {unblockUser(hidden);}
    assert.equal(m.getPromptImpression(k).vibe,"海风");
    blockUser(clean,{category:"test"});
    try {assert.equal(m.getPromptImpression(k).topics,"宠物饲养");}
    finally {unblockUser(clean);}
    m.deleteChatSession(k);
    assert.equal(m.getPromptImpression(k),null);
    m.saveChatImpression({chatKey:k,topics:"看电影",sourceIds:[clean]});
    assert.equal(m.getPromptImpression(k).topics,"看电影");
    assert.equal(m.getPromptImpression(k).vibe,"");
  });

  await t.test("temporary blocks keep history; explicit forget clears even older archived revisions and alias-only relations",()=>{
    const uid="14000433",k="group:567890";
    m.saveUserProfile({userId:uid,nickname:"小秋",alias:"阿桥, 小山"});
    const rel=m.saveRelation({chatKey:k,subjName:"小山",pred:"喜欢",objName:"夜景"});
    const ids=["今天爬山","周末看海"].map(content=>save(content,{aboutQQ:uid,speakerQQ:uid,scope:k}));
    for (const id of ids) run("UPDATE memories SET history_json=? WHERE id=?",JSON.stringify([{content:"曾经住在东城"}]),id);
    run("UPDATE memories SET obsolete=1 WHERE id=?",ids[0]);
    m.recordBotGroupReply({chatKey:k,body:"没有写出名字的回复",sourceIds:[uid]});
    blockUser(uid,{category:"test"});
    try {
      assert.equal(m.getPromptProfile(uid),null);
      for(const id of ids) assert.match(fact(id).history_json,/东城/);
    } finally {unblockUser(uid);}
    assert.equal(m.forgetPerson(uid).ok,true);
    for(const id of ids) assert.equal(fact(id).history_json,"[]");
    assert.equal(one("SELECT obsolete FROM memory_relations WHERE id=?",rel.id).obsolete,1);
    assert.equal(one("SELECT COUNT(*) n FROM bot_group_replies WHERE chat_key=?",k).n,0);
  });

  await t.test("semantic confirmation grows on different days; accidental associations and joke display cannot reset expiry",()=>{
    const now=Date.now(),ago=now-day;
    const ids=["爱喝绿茶","会打网球","外星来的技师"].map((s,j)=>save(s,{tier:4,status:j===2?"joke":"fact"}));
    for (const id of ids) run("UPDATE memories SET tier=4,hit_days=1,last_accessed_at=?,last_hit_day='2000-01-01' WHERE id=?",ago,id);
    for(let n=0;n<2;n++) m.touchMemories(ids,{incomingText:"天气预报",semanticIds:[ids[0],ids[2]],assocHits:[{id:ids[1],via:ids[0]}]});
    const [strong,weak,joke]=ids.map(fact);
    assert.equal(strong.hit_days,2);
    assert.equal(strong.tier,1);
    assert.ok(strong.last_accessed_at>=now);
    for(const f of [weak,joke]) {
      assert.equal(f.hit_days,1);
      assert.equal(f.last_accessed_at,ago);
      assert.ok(f.last_shown_at>=now);
    }
    assert.equal(typeof m.crystallizeExpiredMemories,"undefined");
    assert.equal(Object.hasOwn(loadConfig(),"memoryCrystallizeMinHitDays"),false);
    const k="group:678901", notes=["爱养杜鹃花","阳台种了向日葵","春天看桃花","经常给玫瑰花浇水"]
      .map(s=>save(s,{scope:k,tier:4,importance:1}));
    const group=()=>m.findMergeCandidates({afterDays:14}).find(r=>r.scope===k);
    assert.equal(group(),undefined);
    for (const id of notes) run("UPDATE memories SET tier=4,said_at=?,created_at=? WHERE id=?",now-17*day,now-17*day,id);
    const cluster=group();
    assert.equal(cluster.items.length,4);
    const before=m.getForgetVersion();
    const summary=m.commitCompressionCluster({cluster:{...cluster,ids:notes},abstractText:"喜欢养花，家里有杜鹃、向日葵和玫瑰。"});
    assert.ok(summary.ok);
    assert.equal(fact(summary.id).tier,4);
    assert.equal(m.getForgetVersion(),before);
    assert.ok(m.getMemoryChanges(k).length);
  });
  assert.equal(one("PRAGMA integrity_check").integrity_check,"ok");
});

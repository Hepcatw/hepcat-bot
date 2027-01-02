import test from "node:test";
import assert from "node:assert/strict";
import {isolate,peer,bot} from "./support/sandbox.mjs";

test("candidate reads stay bounded and suspended sources stay recoverable",async t=>{
  const owner="10000002",hidden="10000004",room="group:123456",other="group:234567";
  const {db,mem}=await isolate(t,{ownerQQ:owner,allowedGroups:["123456"]});
  const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const auth=await import("../shared/memory-access.mjs");
  const dm="private:"+peer,when=Date.now()-500000;
  const insert=db.prepare("INSERT INTO chat_log(chat_key,sender_id,text,created_at,bot_id,message_id,reply_to_id,bot_reply_to,is_bot) VALUES(?,?,?,?,?,?,?,?,?)");
  const add=(key,user,mid="",ref="",target="")=>Number(insert.run(key,user,"测试消息",when,bot,mid,ref,target,Number(user===bot)).lastInsertRowid);
  await t.test("one prepared statement follows block, unblock, leave and whitelist edits without deleting evidence",()=>{
    const check=db.prepare("SELECT id FROM memory_chat_log WHERE chat_key=? ORDER BY id");
    const read=key=>{mem.getDb();return check.all(key).map(r=>r.id);};
    const a=add(room,hidden,"901"),b=add(room,bot),c=add(room,owner,"902","901");
    const d=add(room,peer),e=add(room,bot,"","",hidden),f=add(room,bot,"","",peer);
    const g=add(other,owner),h=add("private:"+hidden+":work",bot),j=add("user:"+hidden,owner);
    const orig=loadConfig();
    assert.deepEqual(read(room),[a,b,c,d,e,f]);
    assert.deepEqual(read(other),[]);
    blockUser(hidden,{category:"test"});
    try {
      assert.deepEqual(read(room),[d,f]);
      assert.deepEqual(read("private:"+hidden+":work"),[]);
      assert.deepEqual(read("user:"+hidden),[]);
      assert.ok(auth.mixedRoomEvidence(db,room));
      assert.ok(auth.mixedProfileEvidence(db,owner));
      saveConfig({...loadConfig(),allowAllGroups:true,memoryLeftGroups:["123456"]});
      assert.deepEqual(read(room),[]);
      assert.deepEqual(read(other),[g]);
      saveConfig({...loadConfig(),allowAllGroups:false,allowedGroups:["123456","234567"],memoryLeftGroups:["123456"]});
      assert.deepEqual(read(room),[]);
      assert.deepEqual(read(other),[g]);
    } finally {
      saveConfig({...loadConfig(),allowAllGroups:orig.allowAllGroups,allowedGroups:orig.allowedGroups,memoryLeftGroups:[]});
      unblockUser(hidden);
    }
    assert.deepEqual(read(room),[a,b,c,d,e,f]);
    assert.deepEqual(read("private:"+hidden+":work"),[h]);
    assert.deepEqual(read("user:"+hidden),[j]);
    assert.ok(!auth.mixedRoomEvidence(db,room));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_log").get().n,9);
  });
  await t.test("SQL reads pending ids after the cursor and skips work before per-row authorization",()=>{
    db.exec("BEGIN");
    for(let i=0;i<10000;i++) add(dm,peer);
    for(let i=0;i<1000;i++) add(dm+":work",peer);
    db.exec("COMMIT");
    const before=add(dm,peer);
    mem.updateDistillCursor(dm,before);
    add(dm,peer);
    const last=add(dm,peer);
    const done=add(dm,peer);
    db.prepare("UPDATE chat_log SET rotation_done=1 WHERE id=?").run(done);
    blockUser(hidden,{category:"test"});
    try {
      let checks=0;
      db.function("memory_allowed",(scope,user,speaker)=>{
        checks++;
        return Number(auth.memoryScopeAllowed(scope)&&auth.memoryUserAllowed(user)&&auth.memoryUserAllowed(speaker));
      });
      const all=mem.listDistillCandidates(1,20);
      const found=all.find(r=>r.chatKey===dm);
      assert.equal(found.newCount,2);
      assert.equal(found.maxLogId,last);
      assert.equal(found.lastLogId,before);
      assert.ok(all.every(r=>!r.chatKey.endsWith(":work")&&r.chatKey!==other));
      assert.ok(checks>0&&checks<40,"authorization calls: "+checks);
      assert.deepEqual(all.filter(r=>r.chatKey===room).map(r=>r.newCount),[2]);
      assert.equal(mem.listDistillCandidates(5,20,{idleFallbackMs:7200000,minIdleMessages:1}).some(r=>r.chatKey===dm),false);
    } finally {unblockUser(hidden);}
  });
  await t.test("legacy sensitive content stays panel-only and does not consume embedding slots",()=>{
    const at=Date.now()-40*86400000;
    const addFact=db.prepare("INSERT INTO memories (bot_id,scope,subject,content,quote,about_name,about_qq,speaker_qq,created_at,last_accessed_at,tier) VALUES(?,?,?,?,?,?,?,?,?,?,1)");
    const guarded=[];
    for(let i=0;i<4;i++){
      const fields=["小雨","小雨在灯塔旁种薄荷","种了薄荷","小雨"];
      fields[i]+=" 合成验证码样本";
      guarded.push(Number(addFact.run(bot,room,...fields,peer,peer,at,at).lastInsertRowid));
    }
    const publicId=Number(addFact.run(bot,room,"小雨","小雨喜欢茶叶","喜欢茶叶","小雨",peer,peer,at,at).lastInsertRowid);
    const panel=mem.listMemories({scope:room}).memories;
    assert.ok(guarded.every(id=>panel.some(r=>r.id===id)));
    assert.deepEqual(db.prepare("SELECT id FROM accessible_facts WHERE scope=?").all(room).map(r=>r.id),[publicId]);
    assert.deepEqual(mem.searchMemories({query:"灯塔",allowedScopes:[room],whereKey:room,strictMatch:true}),[]);
    assert.deepEqual(mem.listScopeMemoriesForDistill([room]).map(r=>r.id),[publicId]);
    assert.deepEqual(mem.findCompressionClusters({minItems:2}),[]);
    assert.deepEqual(mem.findMergeCandidates({minGroup:2}),[]);
    db.prepare("UPDATE memories SET quote='' WHERE id=?").run(guarded[2]);
    assert.deepEqual(mem.searchMemories({query:"灯塔",allowedScopes:[room],whereKey:room,strictMatch:true}).map(r=>r.id),[guarded[2]]);
  });
});

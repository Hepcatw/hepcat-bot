import test from "node:test";
import assert from "node:assert/strict";
import {isolate,bot,peer} from "./support/sandbox.mjs";

test("legacy migration requires a live room and a single matching bot",async t=>{
  const other="10000002";
  const accounts={[bot]:{allowedGroups:["123456","234567"]},[other]:{allowedGroups:["123456","234567"]}};
  const {db,mem}=await isolate(t,{accounts,ownerQQ:peer});
  const {bindLegacySessions,getConversationContext}=await import("../shared/conversation-context.mjs");
  const {loadConfig}=await import("../shared/config.mjs");
  const cfg=loadConfig();
  const seen="group:123456",uncertain="group:234567",noSession="private:"+peer;
  const stmt=db.prepare("INSERT INTO chat_log(chat_key,sender_id,text,created_at,is_bot) VALUES(?,?,?,?,?)");
  const baseTime=Date.now()-1_002_000;
  for(const key of [seen,uncertain,noSession]) {
    if(key!==noSession)mem.upsertChatSession(key,"legacy_"+key);
    stmt.run(key,peer,"旧账号历史",baseTime+1000,0);
    stmt.run(key,peer,"下周五打本",baseTime+1000000,0);
    stmt.run(key,bot,"没问题",baseTime+1001000,1);
  }
  stmt.run(uncertain,other,"另一个账号",baseTime+1002000,1);
  mem.appendChatLog({chatKey:seen,senderId:peer,botId:other,text:"其他账号发言"});
  assert.equal(mem.getRecentChatLog(seen).length,0);
  const info=bindLegacySessions(db,cfg);
  assert.equal(info.rooms,1);
  assert.equal(info.rows,2);
  assert.ok(bindLegacySessions(db,cfg).reused);
  assert.equal(mem.getRecentChatLog(uncertain).length,0);
  assert.equal(mem.getRecentChatLog(noSession).length,0);
  for(const rows of [mem.getRecentChatLog(seen),mem.getChatLogsAfter(seen)]) {
    assert.deepEqual(rows.map(r=>r.text),["下周五打本","没问题"]);
  }
  assert.equal(mem.listDistillCandidates(1,5).length,1);
  const items=[{senderId:peer,text:"是哪天？"}];
  const active=getConversationContext(db,{chatKey:seen,items,cfg});
  assert.match(active.summary,/周五/);
  const switched=getConversationContext(db,{chatKey:seen,items,cfg:{...cfg,botQQ:other}});
  assert.equal(switched.summary,"");
  assert.doesNotMatch(JSON.stringify(switched.history),/周五|旧账号|没问题/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_log").get().n,11);
});

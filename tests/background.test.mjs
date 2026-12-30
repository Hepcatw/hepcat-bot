import test from "node:test";
import assert from "node:assert/strict";
import {isolate,config,peer,bot} from "./support/sandbox.mjs";

test("background processing respects provenance and measures each API response",async t=>{
  const {mem,db}=await isolate(t);
  const room="group:123456",dm="private:"+peer;
  const {distillChatKey}=await import("../shared/memory-distiller.mjs");
  const {createScheduledTasks}=await import("../sidecars/gateway/lib/tasks.mjs");
  const {loadConfig}=await import("../shared/config.mjs");
  const cfg={...loadConfig(),...config,mimicUserQQ:peer};
  const add=(text)=>mem.appendChatLog({chatKey:room,senderId:peer,senderName:"远山",text,botId:bot});
  for(let i=0;i<40;i++)add("我每周三都喜欢和大家一起打本，这次要带上新做的装备，商量一下第"+i+"关怎么打");
  mem.saveUserProfile({userId:peer,alias:"私人别名",impression:"私有印象"});
  mem.saveUserWikiCard(peer,"私有卡片");
  mem.saveMemory({scope:dm,subject:"远山",aboutQQ:peer,content:"私有记忆"});
  mem.saveMemory({scope:"global",subject:"远山",aboutQQ:peer,content:"私有全局信息"});
  const pub=mem.saveMemory({scope:"global",subject:"通告",content:"跨群公共资料"});
  let checked=false;
  const first=await distillChatKey(room,cfg,{selfId:bot,force:true,customDistillFn:async input=>{
    checked=true;
    assert.doesNotMatch(input,/私有|私人别名/);
    assert.match(input,/装备/);
    return {facts:[{op:"update",id:pub.id,speaker:peer,about_qq:peer,text:"跨群错误改写"}]};
  }});
  assert.ok(checked,JSON.stringify(first));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%跨群错误改写%'").get().n,0);
  assert.ok(mem.getChatRevision(dm) === "0");
  const responses=["HTTP 503 service unavailable","新口癖是开团去"];
  const scheduled=createScheduledTasks({
    getSelfId:()=>bot,isAcpBackend:()=>true,log:()=>{},cleanupOldConversation:async()=>{},
    getAcpClient:()=>({createSession:async()=>"background",
      prompt:async(_session,_text,opts)=>({
        text:responses.shift(),effectiveModel:opts.model,usage:{inputTokens:50,outputTokens:20,totalTokens:70},
      }),
    }),
  });
  const r=await scheduled.runMimicEvolveNow(cfg,{force:true});
  assert.equal(r.pending,true,r.reason);
  assert.equal(responses.length,0);
  const stats=mem.getTokenUsageStats();
  assert.equal(stats.summary.measuredCalls,2);
  assert.equal(stats.summary.bgTokens,140);
  assert.equal(stats.byModel.length,2);

  const ver=mem.getChatRevision("group:234567");
  const conflict=await distillChatKey(room,cfg,{selfId:bot,force:true,customDistillFn:async()=>{
    mem.setNoMemoryUser(peer,true);
    return {facts:[{op:"add",speaker:peer,about_qq:peer,text:"过时的装备"}]};
  }});
  assert.equal(conflict.skipped,"forget_version_conflict");
  assert.equal(mem.getChatRevision("group:234567")!==ver,true,"changing a global record invalidates its consumers");
  assert.equal(mem.getRecentChatLog(room).length,0);
  assert.equal(mem.getUserProfile(peer),null);
  mem.setNoMemoryUser(peer,false);
  const before=mem.getChatRevision("group:234567");
  const v=mem.getChatRevision(dm);
  const f=mem.saveMemory({scope:dm,aboutQQ:peer,content:"住在武昌"});
  mem.updateMemoryContent(f.id,"搬到汉口");
  assert.notEqual(mem.getChatRevision(dm),v);
  assert.equal(mem.getChatRevision("group:234567"),before);
});

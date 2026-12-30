import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, peer } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

test("working window, explicit corrections and episode revision history",async t=>{
  const {db,mem}=await isolate(t);
  const {getConversationContext}=await import("../shared/conversation-context.mjs");
  const bridge=await makeBridge();
  const key="private:"+peer;
  let id=0;
  const add=(text,from=peer,keyOverride=key,botId=bot)=>mem.appendChatLog({
    chatKey:keyOverride,senderId:from,text,botId,messageId:String(++id),
  });
  const ctx=(query="",cfg={})=>getConversationContext(db,{chatKey:key,items:[{senderId:peer,text:query}],cfg:{botQQ:bot,...cfg},selfId:bot});
  const prompt=async(q)=>{const b=await bridge(key,q);return JSON.stringify([b.history,b.text]);};
  const previous="下周六晚上八点打本";
  const plan=mem.saveMemory({scope:key,subject:"小桥",aboutQQ:peer,tier:0,content:previous});
  mem.saveUserWikiCard(peer,"原先下周六晚上八点打本");
  mem.saveChatImpression({chatKey:key,shortTerm:previous});
  add("以后叫我阿梨");
  add("好呀",bot);
  add(previous);add("周六见",bot);
  add("改成周日");add("记住了",bot);
  add("见面地点定在北门");add("北门哦",bot);
  add("见面地点改成东门");add("东门见",bot);
  add("待办：给猫买粮");add("行",bot);
  const request=await prompt("哪天打本？");
  assert.match(request,/下周日/);
  assert.match(request,/阿梨/);
  assert.match(request,/八点/);
  assert.match(request,/东门/);
  assert.match(request,/给猫买粮/);
  assert.doesNotMatch(request,/周六|北门/);
  const old=await prompt("打本原来定在哪天，怎么改的？");
  assert.match(old,/变更经过/);
  assert.match(old,/周六/);
  assert.match(old,/周日/);
  assert.doesNotMatch(old,/北门/);
  const rawOnly=ctx("",{workingMemoryTurns:80,episodicMemoryEnabled:false});
  assert.equal(rawOnly.summary,"");
  assert.equal(rawOnly.history.length,12);
  assert.equal(rawOnly.history[2].content,previous);
  // A later distill pass can reconcile the same plan after the user rescheduled it.
  assert.ok(mem.reviseMemory(plan.id,{content:"下周日晚上八点打本"}).ok);
  const afterDistill = await prompt("打本的改约经过呢？");
  assert.match(afterDistill,/变更经过[^\]]*\][^\n]*周六/);
  assert.match(afterDistill,/周日/);
  assert.doesNotMatch(await prompt("打本现在约哪天？"),/周六/);
  assert.doesNotMatch(JSON.stringify(mem.getChatLogsAfter(key)),/周六/);
  const firstSize=db.prepare("SELECT COUNT(*) AS n FROM chat_episodes").get().n;
  ctx();ctx();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_episodes").get().n,firstSize);

  add("待办完成");add("搞定",bot);
  for(let i=1;i<=131;i++){
    add("原话第"+i+"轮\n第二行");
    add("答复第"+i+"轮",bot);
    if(i===130||i===131){
      const now=ctx();
      assert.equal(now.history.length,20);
      assert.equal(now.history[0].content,"原话第"+(i-9)+"轮\n第二行");
      assert.match(now.summary,/下周日/);
      assert.doesNotMatch(now.summary,/给猫买粮/);
    }
  }
  assert.equal(ctx("",{workingMemoryTurns:80}).history.length,160);
  assert.equal(ctx("",{workingMemoryTurns:0}).history.length,0);
  assert.equal(ctx("",{episodicMemoryEnabled:false}).summary,"");
  add("别的账号",peer,key,"98765432");
  add("另一工作模式",peer,key+":work");
  assert.doesNotMatch(JSON.stringify(ctx()),/别的账号|另一工作模式/);
  assert.match(ctx("打本改约经过").summary,/周六/);
  assert.ok(mem.forgetMemoriesByQuery("周六",peer).changed);
  assert.doesNotMatch(ctx("打本改约经过").summary,/周六/);
  assert.match(ctx("打本改约经过").summary,/周日/);
  mem.deleteChatSession(key);
  assert.equal(ctx().history.length,0);
  assert.equal(ctx().summary,"");
  add("新的原话");
  assert.equal(ctx().history.length,1);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM chat_log").get().n>260);
});

test("episode extraction ignores questions, sensitive values and speculative plans", async()=>{
  const {episodeChanges}=await import("../shared/conversation-context.mjs");
  const change = text => Object.fromEntries(episodeChanges(text,"打本").map(c=>[c.slot,c.value]));
  assert.equal(change("不是周六，是周日")["打本/日期"],"周日");
  assert.equal(change("周日才对")["打本/日期"],"周日");
  assert.equal(change("这次不打本了")["打本/状态"],"已取消");
  assert.equal(change("周日改到周一，地点改到南门")["打本/日期"],"周一");
  assert.equal(change("周日改到周一，地点改到南门")["打本/地点"],"南门");
  assert.equal(change("改到西门")["打本/地点"],"西门");
  for(const s of ["上周五晚上一起打本","昨天晚上开会","下周六打本吗？","要不要把时间改成周日","验证码是123456，周六见面","如果下雨就周日打本","听说小林周六打本","/reset"]) assert.deepEqual(episodeChanges(s),[],s);
});

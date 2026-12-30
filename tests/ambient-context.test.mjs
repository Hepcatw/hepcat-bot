import test from "node:test";
import assert from "node:assert/strict";
import {isolate,config,bot,peer} from "./support/sandbox.mjs";

test("short QQ feeds observe the same memory boundaries as the main feed", async t => {
  const {mem,db} = await isolate(t,{
    ownerQQ:peer, workingMemoryTurns:10, firstTurnRecentContextLines:20,
    maxRecentContextLines:config.agentBackend==="acp" ? 10 : 5,
    proactiveEnabled:true, proactiveQuietStart:0, proactiveQuietEnd:0,
    proactiveIntervalMin:20, dryRun:false, memoryShortTermEnabled:true, episodicMemoryEnabled:true,
  });
  const {createScheduledTasks} = await import("../sidecars/gateway/lib/tasks.mjs");
  const {createContextPromptBuilder} = await import("../sidecars/gateway/lib/context-prompt.mjs");
  const {distillChatKey,buildDistillSystemPrompt} = await import("../shared/memory-distiller.mjs");
  const {loadConfig,saveConfig} = await import("../shared/config.mjs");
  const {getConversationContext} = await import("../shared/conversation-context.mjs");
  const seen=new Map();
  const ctx=createContextPromptBuilder({
    getSelfId:()=>bot, isAcpBackend:()=>true, resolveContextBudgets:cfg=>cfg,
    convSeenLogIds:seen, convSeenMemIds:new Map(), convSeenProfiles:new Map(), convSeenExtras:new Map(),
    restartNotifiedChats:new Set(), GATEWAY_STARTED_TIME_STR:"offline",
    MAX_RECENT_CONTEXT_LINES:5, MAX_MSG_CHARS:120, OWNER_MSG_CHARS:4000,
  });
  const group="group:123456", dm="private:"+peer;
  let seq=0;
  function add(chatKey,text,from=peer,botId=bot) {
    return mem.appendChatLog({chatKey,senderId:from,text,messageId:String(++seq),
      senderName:from===bot?"agent":"user",botId,isBot:from===bot});
  }
  const build=async(key,turnMode="chat",convId=null,query="哪天打本呀")=>{
    const [targetType,targetId]=key.split(":");
    const b=await ctx.buildBridgePrompt({
      chatKey:key,targetType,targetId,ownerQQ:peer,
      items:[{senderId:peer,senderName:"user",text:query,messageId:"now"}],
      convId,turnMode,includePersona:!convId,isOwner:targetType==="private",
    });
    return [b.text,...(b.history||[]).map(m=>m.content)].join("\n");
  };
  async function proactive(convId=null) {
    let got="";
    const errors=[];
    const tasks=createScheduledTasks({
      getSelfId:()=>bot, getNextProactiveAt:()=>Date.now()-1000, setNextProactiveAt:()=>{},
      setLastProactiveAt:()=>{}, getProactiveSentSinceOwner:()=>false, setProactiveSentSinceOwner:()=>{},
      getLastOwnerActivityAt:()=>Date.now()-3*3600*1000,buildProactiveContext:ctx.buildProactiveContext,
      dispatchToAntigravity:async(key,make)=>{
        assert.equal(key,dm);
        got=(await make({convId})).text;
        return {};
      }, isAcpBackend:()=>true,log:(...s)=>{if(String(s[0]).includes("error"))errors.push(s)},
    });
    await tasks.checkProactiveTick();
    assert.deepEqual(errors,[]);
    assert.match(got,/\[PROACTIVE\]/);
    return got;
  }
  const all=async()=>[await build(group), await build(dm), await build(group,"chime_in"),
    await build(group,"chime_in","warm"), await proactive(), await proactive("warm")];

  await t.test("corrections survive short and long gaps without replaying conflicting impressions",async()=>{
    for (const key of [dm,group]) {
      add(key,"下周六晚上八点打本");
      add(key,"周六见",bot);
      add(key,"改成周日");
      add(key,"好的",bot);
    }
    mem.saveChatImpression({chatKey:dm, shortTerm:"下周六晚上八点打本",shortTermThrough:Date.now()-1800000});
    mem.saveChatImpression({chatKey:group,impression:"下周六晚上八点打本"});
    // Exercise the auxiliary routes before the regular route has indexed anything.
    const check=async()=>{
      for(const s of [await proactive(),await build(group,"chime_in"),...await all()]){
        assert.doesNotMatch(s,/周六/);
        assert.match(s,/下周日/);
      }
    };
    await check();
    for (let i=0;i<22;i++) {
      add(group,"群里闲聊 "+i);
      add(dm,"私聊其他话题 "+i);
    }
    await check();
    assert.doesNotMatch(await build(group,"chime_in","warm","今晚有新番吗"),/周六|周日|私聊其他话题/);
    assert.match(await build(group,"chat",null,"打本原来定在哪天，怎么改的？"),/变更经过.*周六/);
    const stamp=()=>db.prepare("SELECT * FROM chat_context ORDER BY chat_key").all();
    const old=stamp();
    const short=await build(group,"chime_in","warm");
    assert.equal(short.match(/^  · /gm)?.length,16);
    assert.equal(short.match(/^  · .*\[msg=/gm)?.length,8);
    assert.equal((await proactive()).match(/^  · /gm)?.length,loadConfig().maxRecentContextLines);
    assert.deepEqual(stamp(),old);
  });

  await t.test("explicit reset, zero history and opting out cover every feed",async()=>{
    for(const key of [group,dm]){
      add(key,"PRE_RESET_ONLY");
      mem.deleteChatSession(key);
      add(key,"POST_RESET_ONLY");
      add(key,"OTHER_ACCOUNT",peer,"12345000");
    }
    for(const s of await all()){
      assert.doesNotMatch(s,/PRE_RESET_ONLY|周六|周日|OTHER_ACCOUNT/);
      assert.match(s,/POST_RESET_ONLY/);
    }
    assert.ok(mem.getChatImpression(dm),"reset must not erase the original record");
    assert.equal(mem.getPromptImpression(dm),null);
    saveConfig({...loadConfig(),workingMemoryTurns:0});
    for(const key of [group,dm])add(key,"明天晚上八点打本");
    for(const s of await all()){
      assert.doesNotMatch(s,/POST_RESET_ONLY|明天晚上八点打本/);
      assert.match(s,/明天/);
    }
    saveConfig({...loadConfig(),workingMemoryTurns:10});
    assert.ok(mem.forgetMemoriesByQuery("POST_RESET_ONLY",peer).changed);
    for(const s of await all())assert.doesNotMatch(s,/POST_RESET_ONLY/);
    mem.setNoMemoryUser(peer,true);
    assert.doesNotMatch(await proactive(),/明天|SHORT_TERM|RECENT/);
    assert.doesNotMatch(await build(group,"chime_in"),/明天/);
    mem.setNoMemoryUser(peer,false);
  });

  await t.test("late distillation cannot resurrect an impression across a manual reset",async()=>{
    const key="group:234567";
    for(let i=0;i<35;i++)add(key,"我们每周三都喜欢打本，商量一下第"+i+"关的地图和装备");
    let called=false;
    await distillChatKey(key,loadConfig(),{selfId:bot,force:true,customDistillFn:async()=>{
      called=true;mem.deleteChatSession(key);return {facts:[],chat:{impression:"OLD_BATCH"}};
    }});
    assert.ok(called);
    assert.equal(mem.getPromptImpression(key),null);
    const a=buildDistillSystemPrompt({},{firstAt:1e12,lastAt:1e12+60000}).split("\n");
    const b=buildDistillSystemPrompt({},{firstAt:2e12,lastAt:2e12+60000}).split("\n");
    assert.notEqual(a.pop(),b.pop());
    assert.deepEqual(a,b);
    const raw=mem.getChatLogsAfter(key);
    assert.ok(raw.length>0);
    assert.deepEqual(getConversationContext(db,{chatKey:key,cfg:loadConfig(),items:[]}).history,[]);
  });
});

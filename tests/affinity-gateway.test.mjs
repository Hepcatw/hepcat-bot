import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {isolate,fixture,root,bot,peer} from "./support/sandbox.mjs";

const owner="99999999", other="10000008", automated="10000007", room="group:123456";
const at=qq=>({type:"at",data:{qq}});
const reply=id=>({type:"reply",data:{id}});
const say=text=>({type:"text",data:{text}});

// The gateway owns process-wide timers and a socket. Run it only in a child
// with the fixture's temporary home, denied child processes and fake network.
if (process.argv[2]==="--offline-affinity-gateway") {
  try {
    await exerciseGateway();
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

test("gateway records the delivered addressee without another OneBot or model request",t=>{
  const {env}=fixture(t,{ownerQQ:owner,dryRun:false,paused:false,affinityEnabled:true,memoryDistillEnabled:true,
    requireMentionInGroup:true,maxGroupBatchItems:6,privateDebounceMs:6000,groupDebounceMs:500,
    groupFollowUpReplies:0,ignoredBotIds:[automated],groupChimeInProbability:0});
  const r=spawnSync(process.execPath,["tests/affinity-gateway.test.mjs","--offline-affinity-gateway"],{
    env,cwd:root,windowsHide:true,encoding:"utf8",timeout:15000,
  });
  assert.equal(r.status,0,r.stderr || r.error?.message || r.stdout);
});

async function exerciseGateway() {
  const {default:fs}=await import("node:fs");
  const {default:path}=await import("node:path");
  const {default:os}=await import("node:os");
  const {default:children}=await import("node:child_process");
  const {syncBuiltinESMExports}=await import("node:module");
  const {setTimeout:wait}=await import("node:timers/promises");
  const base=process.env.HEPCAT_TEST_TEMP;
  assert.ok(base && base===process.env.HEPCAT_DATA_DIR && base===process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  assert.ok(fs.existsSync(path.join(base,".fixture")));
  os.homedir=()=>base;
  children.spawn=children.exec=children.execFile=()=>{throw Error("Offline gateway fixture");};
  syncBuiltinESMExports();
  const {AcpClient}=await import("../shared/acp-client.mjs");
  const sent=[],calls=[],prompts=[];
  const answer="<reply:601>收到啦";
  Object.assign(AcpClient.prototype,{
    async createSession(){return "isolated-gateway-test";},
    async prompt(id,text,opts){
      prompts.push(text);
      return {text:answer,effectiveModel:opts.model,usage:{inputTokens:18,outputTokens:6,totalTokens:24}};
    },
  });
  globalThis.fetch=async(url,init={})=>{
    const api=new URL(url).pathname;
    calls.push(api);
    if(api==="/get_login_info") return Response.json({data:{user_id:Number(bot),nickname:"测试账号"}});
    if(api==="/get_group_list") return Response.json({data:[]});
    if(api==="/") return new Response("mock");
    if(api==="/v1/responses") {
      const request=JSON.parse(init.body);
      prompts.push(JSON.stringify(request.input));
      return Response.json({model:request.model,output_text:answer,usage:{input_tokens:18,output_tokens:6,total_tokens:24}});
    }
    if(api==="/send_group_msg") {
      sent.push(JSON.parse(init.body));
      return Response.json({data:{message_id:8000+sent.length}});
    }
    if(api==="/send_private_msg" && /网关已重启就绪/.test(init.body)) return Response.json({data:{message_id:7999}});
    throw Error("Blocked "+api);
  };
  let ws;
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1;
    static CLOSED=3;
    readyState=1;
    constructor(){super();ws=this;queueMicrotask(()=>this.dispatchEvent(new Event("open")));}
    close(){this.readyState=3;}
  };
  const mem=await import("../shared/memory.mjs");
  const db=mem.getDb();
  mem.setAppMeta("owner_private_modes",JSON.stringify({[owner]:"work"}));
  assert.ok(mem.setAffinity(peer,94.5,"后台专用记录不得发送",{ownerQQ:owner,chatKey:"panel"}).ok);
  const until=async fn=>{
    const deadline=performance.now()+5000;
    while(!fn()){
      if(performance.now()>deadline)throw Error("Gateway timeout "+JSON.stringify({calls,sent,requests:prompts.length}));
      await wait(5);
    }
  };
  const row=mid=>db.prepare("SELECT * FROM chat_log WHERE message_id=?").get(String(mid));
  const emit=(user_id,message_id,message,privateChat=false)=>{
    const evt={self_id:bot,user_id,message_id,message,post_type:"message",sender:{nickname:user_id===other?"小陈":"小林"},
      message_type:privateChat?"private":"group",group_id:privateChat?undefined:123456};
    ws.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
  };
  await import("../sidecars/gateway/gateway.mjs");
  await until(()=>ws);
  emit(other,601,[say("我刚下班")]);
  emit(peer,602,[at(bot),say("请看看上一句")]);
  await until(()=>row(8001));
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].message[0],reply("601"));
  assert.equal(row(602).affinity_target,"self");
  assert.equal(row(602).text,"@"+bot+"请看看上一句");
  assert.equal(row(8001).bot_reply_to,other);
  assert.equal(row(8001).reply_to_id,"601");
  emit(peer,603,[say("谢谢")]);
  emit(peer,604,[reply(601),say("谢谢你")]);
  emit(peer,605,[reply(8001),say("辛苦啦")]);
  emit(peer,606,[reply(9191),say("谢谢你")]);
  emit(owner,607,[at(bot),say("谢谢")],true);
  await until(()=>row(607) && row(606));
  assert.equal(row(603).affinity_pending,0);
  assert.equal(row(604).affinity_target,"other");
  assert.equal(row(605).affinity_target,"self");
  assert.equal(row(605).affinity_pending,1);
  assert.equal(row(606).affinity_target,"unknown");
  assert.equal(row(606).affinity_pending,0);
  assert.equal(row(607).chat_key,"private:"+owner+":work");
  assert.equal(row(607).affinity_target,"");
  assert.equal(row(607).affinity_pending,0);
  assert.equal(calls.includes("/get_msg"),false);
  assert.equal(prompts.length,1);
  assert.doesNotMatch(prompts[0],/affinity[_A-Z]|bot_reply_to|reply_to_id|后台专用记录不得发送|94\.5/);
}

test("affinity routing requires protocol evidence in the current account and conversation",async t=>{
  const cfg={ownerQQ:owner,botQQ:bot,botName:"小橘",ignoredBotIds:[automated],dryRun:false,paused:false,
    affinityEnabled:true,memoryDistillEnabled:true,splitReplies:true};
  const {mem}=await isolate(t,cfg);
  const {createAffinityEvidence,sentAddresses}=await import("../sidecars/gateway/lib/affinity-evidence.mjs");
  const {createGroupChimeEngine}=await import("../sidecars/gateway/lib/chime-engine.mjs");
  const getSelfId=()=>bot;
  const chimeEngine=createGroupChimeEngine({getSelfId,getUserProfile:mem.getUserProfile,listUserProfiles:mem.listUserProfiles,isNoiseOnlyMessage:()=>false});
  const evidence=createAffinityEvidence({getSelfId,chimeEngine,isMessageRecalled:id=>id==="77"});
  const {extractEventTextAndMentions}=await import("../shared/onebot.mjs");
  const incoming=(segments,uid=peer,chatKey=room,opts={})=>{
    const evt={self_id:bot,user_id:uid,...(typeof segments==="string"?{raw_message:segments}:{message:segments})};
    const {text}=extractEventTextAndMentions(evt,bot);
    return evidence.incoming(evt,chatKey,{...cfg,...opts},text);
  };
  const add=(mid,uid,key=room,account=bot,visible=true)=>mem.appendChatLog({
    chatKey:key,botId:account,messageId:mid,senderId:uid,senderName:uid,text:"本地记录",isBot:uid===account,visible,
  });
  const trigger={messageId:"61",logId:add("61",peer),senderId:peer,senderName:"小林",mentionedSelf:true,text:"请帮我看看"};
  const bystander={messageId:"62",logId:add("62",other),senderId:other,senderName:"小陈",text:"我先走啦"};
  const group={targetType:"group",targetId:"123456",batchItems:[trigger,bystander]};
  const outgoing=(segments,relay=group,key=room)=>{
    const sent=sentAddresses();
    sent.onSentSegments(segments);
    return evidence.outgoing(key,cfg,relay,sent,"好的");
  };
  await t.test("ordinary text remains unmarked, direct mentions are distinguishable from other people and pasted CQ",()=>{
    assert.deepEqual(incoming([say("谢谢小橘帮我")]),{affinityTarget:""});
    assert.deepEqual(incoming([say("谢谢")]),{affinityTarget:""});
    assert.deepEqual(incoming([say("[CQ:at,qq="+bot+"]谢谢")]),{affinityTarget:""});
    assert.deepEqual(incoming([at(bot),say("谢谢")]),{affinityTarget:"self"});
    assert.deepEqual(incoming("[CQ:at,qq="+bot+"]谢谢"),{affinityTarget:"self"});
    assert.deepEqual(incoming([at(other),say("小橘谢谢你")]),{affinityTarget:"other"});
    assert.deepEqual(incoming([at(bot),at(other),say("多谢你们")]),{affinityTarget:"unknown"});
    assert.deepEqual(incoming([at("all"),say("多谢各位")]),{affinityTarget:"unknown"});
  });
  await t.test("quotes resolve signed message IDs after restart and reject unknown, duplicate, mixed or recalled anchors",()=>{
    add("-52",bot);
    add("77",bot);
    add("78",bot,"group:234567");
    add("79",other,room,other);
    add("80",bot,room,bot,false);
    add("81",bot); add("81",other);
    chimeEngine.recordBotMessageIds("123456",["80","82"]);
    assert.deepEqual(incoming([reply(-52),at(bot),say("谢谢")]),{affinityTarget:"self",replyToId:"-52"});
    assert.deepEqual(incoming("[CQ:reply,id=-52]抱歉"),{affinityTarget:"self",replyToId:"-52"});
    assert.deepEqual(incoming([reply(62),say("谢谢小橘")]),{affinityTarget:"other",replyToId:"62"});
    assert.deepEqual(incoming([reply(62),at(bot),say("谢谢")]),{affinityTarget:"unknown",replyToId:"62"});
    assert.deepEqual(incoming([reply(82),say("谢谢")]),{affinityTarget:"self",replyToId:"82"});
    for(const id of ["77","78","79","80","81","999"]) {
      assert.deepEqual(incoming([reply(id),say("谢谢小橘")]),{affinityTarget:"unknown",replyToId:id});
    }
    assert.deepEqual(incoming([reply("bad"),say("谢谢")]),{affinityTarget:"unknown"});
    assert.deepEqual(incoming([reply(62),reply(-52),say("谢谢")]),{affinityTarget:"unknown"});
    assert.deepEqual(incoming([reply(-52),say("谢谢")],peer,"private:"+peer),{affinityTarget:"unknown",replyToId:"-52"});
  });
  await t.test("owner, work, ignored accounts, sensitive and forwarded material cannot provide affinity evidence",()=>{
    const msg=[at(bot),reply(-52),say("谢谢")];
    assert.deepEqual(incoming(msg,owner),{replyToId:"-52"});
    assert.deepEqual(incoming(msg,owner,"private:"+owner+":work"),{});
    for(const opts of [{affinityEnabled:false},{memoryDistillEnabled:false},{dryRun:true}]) {
      assert.deepEqual(incoming(msg,peer,room,opts),{replyToId:"-52"});
      assert.deepEqual(incoming([at(bot),say("谢谢")],peer,room,opts),{});
      assert.deepEqual(incoming([reply("bad"),say("谢谢")],peer,room,opts),{});
      assert.deepEqual(incoming([reply(61),reply(62),say("谢谢")],peer,room,opts),{});
    }
    for(const opts of [{paused:true},{botQQ:""},{botQQ:other}]) {
      assert.deepEqual(incoming(msg,peer,room,opts),{});
    }
    assert.deepEqual(incoming(msg,automated),{affinityTarget:"unknown"});
    assert.deepEqual(incoming([...msg,{type:"forward",data:{id:"42"}}]),{affinityTarget:"unknown"});
    assert.deepEqual(incoming([...msg,say("我的密码是 offline-only-123456")]),{affinityTarget:"unknown"});
    assert.deepEqual(outgoing([at(owner)]),{botReplyTo:owner});
    assert.deepEqual(outgoing([at(automated)]),{});
    assert.deepEqual(outgoing([],{targetType:"private",targetId:owner},"private:"+owner+":work"),{});
    mem.setNoMemoryUser("10000006",true);
    assert.deepEqual(incoming(msg,"10000006"),{affinityTarget:"unknown"});
    assert.deepEqual(outgoing([at("10000006")]),{});
  });
  await t.test("actual recipient or unique wake wins, never the latest speaker or a nearby message",()=>{
    assert.deepEqual(outgoing([say("收到")]),{botReplyTo:peer});
    assert.deepEqual(outgoing([reply(62),say("收到")]),{botReplyTo:other,replyToId:"62"});
    assert.deepEqual(outgoing([reply(62),at(other)]),{botReplyTo:other,replyToId:"62"});
    assert.deepEqual(outgoing([reply(62),at(peer)]),{});
    assert.deepEqual(outgoing([reply(999)]),{});
    assert.deepEqual(outgoing([at(other)]),{botReplyTo:other});
    assert.deepEqual(outgoing([say("好")],{...group,batchItems:[bystander]}),{});
    assert.deepEqual(outgoing([say("好")],{...group,batchItems:[trigger,{...bystander,mentionedSelf:true}]}),{});
    assert.deepEqual(outgoing([say("好")],{targetType:"private",targetId:peer},"private:"+peer),{botReplyTo:peer});
    const sent=sentAddresses();
    sent.onSentSegments([reply("61")]);
    sent.onSentSegments([reply("62")]);
    assert.deepEqual(evidence.outgoing(room,cfg,group,sent,"你好"),{});
  });
  await t.test("the real formatter reports only delivered segments, including its inferred reply instead of the fallback",async()=>{
    const {sendFormattedQQMessage}=await import("../shared/outbound.mjs");
    const payloads=[];
    globalThis.fetch=async(url,init)=>{
      assert.equal(new URL(url).pathname,"/send_group_msg");
      payloads.push(JSON.parse(init.body));
      if(payloads.length===2) throw Error("offline delivery interrupted");
      return Response.json({data:{message_id:500+payloads.length}});
    };
    const sent=sentAddresses();
    const res=await sendFormattedQQMessage({...group,text:"小陈，已收到|||<reply:61>小林，再见",
      replyToMessageId:"61",onSentSegments:sent.onSentSegments});
    assert.equal(res.partial,true);
    assert.equal(res.sentCount,1);
    assert.equal(payloads.length,2);
    assert.deepEqual(payloads[0].message[0],reply("62"));
    assert.deepEqual(payloads[1].message[0],reply("61"));
    assert.deepEqual(evidence.outgoing(room,cfg,group,sent,"好的"),{botReplyTo:other,replyToId:"62"});
  });
  await t.test("evidence joins the existing ledger without extra fetches, attribution across speakers or changing text",()=>{
    const db=mem.getDb();
    const row=id=>db.prepare("SELECT * FROM chat_log WHERE id=?").get(id);
    let mid=1000;
    const inbound=(senderId,segments)=>{
      const evt={self_id:bot,user_id:senderId,message:segments};
      const {text}=extractEventTextAndMentions(evt,bot);
      return row(mem.appendChatLog({chatKey:room,botId:bot,messageId:++mid,senderId,text,...evidence.incoming(evt,room,cfg,text)}));
    };
    const outbound=request=>row(mem.appendChatLog({chatKey:room,botId:bot,messageId:++mid,senderId:bot,isBot:true,text:"已经办好了",
      ...outgoing([reply(request.message_id),say("已经办好了")])}));
    const request=inbound(peer,[at(bot),say("请帮我看看")]);
    assert.equal(request.text,"@"+bot+"请帮我看看");
    assert.equal(request.affinity_target,"self");
    const delivered=outbound(request);
    assert.equal(delivered.reply_to_id,request.message_id);
    assert.equal(delivered.bot_reply_to,peer);
    assert.equal(inbound(other,[say("谢谢")]).affinity_pending,0);
    assert.equal(inbound(peer,[say("谢谢")]).affinity_pending,0);
    const answer=outbound(inbound(peer,[at(bot),say("再检查一次")]));
    assert.equal(inbound(peer,[say("谢谢")]).affinity_pending,answer.id+1);
    assert.equal(inbound(peer,[say("谢谢小橘")]).affinity_pending,1);
    assert.equal(inbound(peer,[reply(answer.message_id),say("谢谢")]).affinity_pending,1);
    assert.equal(inbound(peer,[at(bot),say("谢谢"),{type:"face",data:{id:8}}]).affinity_pending,1);
    assert.equal(inbound(peer,[at(bot),{type:"face",data:{id:8}}]).affinity_pending,0);
    assert.equal(inbound(peer,[at(bot),{type:"image",data:{}}]).affinity_pending,0);
    assert.equal(inbound(peer,[at(bot),say("谢谢小林"),{type:"image",data:{}}]).affinity_pending,0);
    assert.equal(inbound(peer,[reply(62),say("谢谢小橘")]).affinity_pending,0);
    assert.equal(inbound(peer,[reply(999),say("谢谢小橘")]).affinity_pending,0);
    assert.equal(inbound(peer,[at(bot),at(other),say("谢谢")]).affinity_pending,0);
    assert.equal(inbound(automated,[at(bot),say("谢谢")]).affinity_pending,0);
    assert.equal(inbound(owner,[at(bot),say("谢谢")]).affinity_pending,0);
    assert.equal(inbound(peer,[at(bot),say("谢谢"),{type:"forward",data:{id:"87"}}]).affinity_pending,0);
  });
  await t.test("visibility keeps verified routes when scoring is off, without delayed attribution",async()=>{
    const {loadConfig,saveConfig}=await import("../shared/config.mjs");
    const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
    const initial=loadConfig();
    const row=id=>mem.getDb().prepare("SELECT * FROM chat_log WHERE id=?").get(id);
    const visible=id=>!!mem.getDb().prepare("SELECT 1 FROM memory_chat_log WHERE id=?").get(id);
    let mid=7000;
    const save=(uid,text,attrs,chatKey=room)=>row(mem.appendChatLog({chatKey,botId:bot,
      senderId:uid,senderName:uid,messageId:++mid,isBot:uid===bot,text,...attrs}));
    for(const mode of [{affinityEnabled:false},{memoryDistillEnabled:false},{dryRun:true}]) {
      saveConfig({...initial,...mode});
      const settings=loadConfig();
      const request=save(peer,"小橘看看这条",incoming([reply(62),say("小橘看看这条")],peer,room,settings));
      assert.equal(request.reply_to_id,"62");
      assert.equal(request.affinity_pending,0);
      const sent=sentAddresses();
      sent.onSentSegments([reply(request.message_id)]);
      const response=save(bot,"好的",evidence.outgoing(room,settings,group,sent,"好的"));
      assert.equal(response.bot_reply_to,peer);
      assert.equal(response.reply_to_id,request.message_id);
      assert.equal(response.affinity_pending,0);
      saveConfig({...initial});
      assert.equal(save(peer,"谢谢",{}).affinity_pending,0);
      assert.ok(visible(request.id) && visible(response.id));
      blockUser(other);
      assert.equal(visible(request.id),false);
      unblockUser(other);
      blockUser(peer);
      assert.equal(visible(response.id),false);
      unblockUser(peer);
      assert.ok(visible(request.id) && visible(response.id));
    }
    const fromOwner=save(owner,"谢谢",incoming([reply(62),say("谢谢")],owner));
    assert.equal(fromOwner.reply_to_id,"62");
    assert.equal(fromOwner.affinity_pending,0);
    const ownerChat="private:"+owner;
    const toOwner=save(bot,"你好",outgoing([],{targetType:"private",targetId:owner},ownerChat),ownerChat);
    assert.equal(toOwner.bot_reply_to,owner);
    assert.equal(toOwner.affinity_pending,0);
    const work=save(bot,"工作回复",{botReplyTo:owner,replyToId:"62"},ownerChat+":work");
    assert.deepEqual([work.bot_reply_to,work.reply_to_id,work.affinity_pending],["","",0]);
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import {spawnSync} from "node:child_process";
import {fixture,root,bot} from "./support/sandbox.mjs";

const owner="99999999",room="123456",elsewhere="234567",author="10000900",debounce=1493;
if (process.argv[2]==="--queued-visibility") {
  try {
    const report=await exercise();
    await new Promise(done=>process.stdout.write(JSON.stringify(report),done));
    process.exit(0);
  } catch(error) {
    console.error(error);
    process.exit(1);
  }
}

test("queued chat and quoted images stay bound to the current account and room",async t=>{
  const {env}=fixture(t,{ownerQQ:owner,dryRun:false,paused:false,requireMentionInGroup:true,
    groupDebounceMs:debounce,maxGroupBatchItems:6,groupFollowUpReplies:0,groupChimeInProbability:0,
    ignoredBotIds:[],memoryDistillEnabled:true,affinityEnabled:false,proactiveEnabled:false});
  const child=spawnSync(process.execPath,["tests/queued-visibility.test.mjs","--queued-visibility"],{
    cwd:root,env,windowsHide:true,timeout:25000,encoding:"utf8"});
  assert.equal(child.status,0,child.stderr || child.error?.message);
  const {results,unexpected}=JSON.parse(child.stdout);
  assert.deepEqual(unexpected,[]);
  for(const row of results) await t.test(row.name,()=>{
    const expected=row.status==="visible";
    assert.equal(row.lookups,row.status==="dropBeforeLookup" ? 0 : 1);
    assert.equal(row.calls,row.status.startsWith("drop") ? 0 : 1);
    assert.equal(row.added,expected);
    assert.equal(row.downloads,Number(expected));
    assert.equal(row.images,Number(expected));
    assert.equal(row.sent,row.calls);
  });
});

// Pause the actual debounce callback so policy changes can happen after
// receipt, or inside the asynchronous OneBot lookup. All inputs are synthetic.
async function exercise() {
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
  children.spawn=children.exec=children.execFile=()=>{throw Error("No external services in the queue fixture");};
  syncBuiltinESMExports();

  const trace=[],unexpected=[],results=[];
  let pending,ws,session=0,serial=0,tick;
  console.log=(...parts)=>trace.push(parts.join(" "));
  fs.mkdirSync(path.join(base,"media"),{recursive:true});
  const picture=path.join(base,"media","quote.png");
  fs.writeFileSync(picture,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64"));
  const reply=(text,images)=>{
    pending.calls++;
    pending.added ||= text.includes("[QUOTED") && text.includes("引用图案"+pending.mid);
    pending.images+=images;
    return "收到"+pending.mid;
  };
  const {AcpClient}=await import("../shared/acp-client.mjs");
  Object.assign(AcpClient.prototype,{
    async createSession(){return "synthetic-"+ ++session;},
    async loadSession({sessionId}){return sessionId;},
    async closeSession(){},
    async prompt(sid,text,opts){
      return {text:reply(text,opts.images?.length || 0),effectiveModel:opts.model,usage:{inputTokens:50,outputTokens:7,totalTokens:57}};
    },
  });
  globalThis.fetch=async(url,init={})=>{
    const api=new URL(url).pathname;
    if(api==="/get_login_info")return Response.json({data:{user_id:Number(bot),nickname:"测试账号"}});
    if(api==="/get_group_list")return Response.json({data:[]});
    if(api==="/")return new Response("mock");
    const req=JSON.parse(init.body || "{}");
    if(api==="/v1/responses") {
      const input=JSON.stringify(req.input);
      const text=reply(input,(input.match(/"type":"input_image"/g)||[]).length);
      return Response.json({model:req.model,output_text:text,usage:{input_tokens:50,output_tokens:7,total_tokens:57}});
    }
    if(api==="/get_msg" && req.message_id===pending.mid) {
      pending.lookups++;
      if(pending.name==="removedDuringLookup")authorize(false);
      return Response.json({data:pending.quote});
    }
    if(api==="/get_image" && req.file==="test-picture.png") {
      pending.downloads++;
      return Response.json({data:{file:picture}});
    }
    if(api==="/send_group_msg" && String(req.group_id)===room) {
      pending.sent++;
      return Response.json({data:{message_id:90000+serial}});
    }
    if(api.startsWith("/send_private") && String(req.user_id)===owner)return Response.json({data:{message_id:60000}});
    unexpected.push(api);
    throw Error("Unexpected local request "+api);
  };
  const nativeTimer=globalThis.setTimeout;
  // Keep independent cases outside the ten-reply burst limiter without
  // sleeping or changing the production throttle.
  const now=Date.now;
  Date.now=()=>now()+serial*18000;
  globalThis.setTimeout=(fn,ms,...args)=>{
    if(ms!==debounce)return nativeTimer(fn,ms,...args);
    tick=()=>fn(...args);
    return {unref(){}};
  };
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
  const authorize=on=>{
    const cfg=loadConfig();
    cfg.allowedGroups=on ? [room,elsewhere] : [elsewhere];
    saveConfig(cfg);
  };
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1;
    static CLOSED=3;
    readyState=1;
    constructor(){super();ws=this;queueMicrotask(()=>this.dispatchEvent(new Event("open")));}
    close(){this.readyState=3;}
  };
  const mem=await import("../shared/memory.mjs");
  mem.getDb();
  const until=async predicate=>{
    const end=performance.now()+5000;
    while(!predicate()) {
      if(performance.now()>end)throw Error(JSON.stringify({phase:pending?.name,calls:pending?.calls,trace:trace.slice(-7),unexpected}));
      await wait(5);
    }
  };
  await import("../sidecars/gateway/gateway.mjs");
  await until(()=>ws);
  const run=async(name,status="skipQuote",overrides={})=>{
    const mid=5000+ ++serial,uid=String(10100000+serial);
    const quote={message_type:"group",message_id:mid,group_id:Number(room),
      sender:{user_id:author,card:"合成发言人"},message:[
        {type:"text",data:{text:"引用图案"+mid}},{type:"image",data:{file:"test-picture.png"}}],...overrides};
    pending={name,status,quote,mid,sent:0,calls:0,lookups:0,downloads:0,images:0,added:false};
    const ledger=(gid=room,botId=bot,senderId=author)=>assert.ok(mem.appendChatLog({
      chatKey:"group:"+gid,botId,senderId,senderName:"合成发言人",messageId:mid,text:"引用图案"+mid+"[图片]"}));
    if(name==="wrongRoomRow")ledger(elsewhere);
    if(name==="wrongAccountRow")ledger(room,"10000899");
    if(name==="conflictingSender")ledger(room,bot,"10000899");
    if(name==="ambiguous"){ledger();ledger();}
    if(name==="roomFromLedger" || name==="senderFromLedger")ledger();
    if(name==="closedBotReply")assert.ok(mem.appendChatLog({chatKey:"group:"+room,botId:bot,
      senderId:bot,isBot:true,botReplyTo:author,messageId:mid,text:"原本只回复该群友"}));
    if(name==="closedHumanReply") {
      assert.ok(mem.appendChatLog({chatKey:"group:"+room,botId:bot,senderId:author,
        messageId:mid+20000,text:"该群友的原消息"}));
      assert.ok(mem.appendChatLog({chatKey:"group:"+room,botId:bot,senderId:"10000899",
        messageId:mid,replyToId:mid+20000,text:"该群友的被引用内容"}));
    }
    const blockAuthor=name==="blockedQuote" || name==="closedBotReply" || name==="closedHumanReply";
    if(blockAuthor)blockUser(author);
    if(name==="optOut")mem.setNoMemoryUser(author,true);
    const evt={self_id:bot,user_id:uid,message_id:mid+10000,post_type:"message",message_type:"group",
      group_id:Number(room),sender:{nickname:"合成提问者"},message:[
        {type:"reply",data:{id:mid}},{type:"at",data:{qq:bot}},{type:"text",data:{text:" 看看这条消息"+mid}}]};
    ws.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
    await until(()=>tick);
    const flush=tick;
    tick=null;
    if(name==="removedBeforeFlush")authorize(false);
    if(name==="blockedBeforeFlush")blockUser(uid);
    await flush();
    if(name==="removedBeforeFlush" || name==="removedDuringLookup")authorize(true);
    if(name==="blockedBeforeFlush")unblockUser(uid);
    if(blockAuthor)unblockUser(author);
    if(name==="optOut")mem.setNoMemoryUser(author,false);
    results.push(pending);
  };
  await run("blockedBeforeFlush","dropBeforeLookup");
  await run("removedBeforeFlush","dropBeforeLookup");
  await run("removedDuringLookup","dropDuringLookup");
  await run("blockedQuote");
  await run("closedBotReply","skipQuote",{sender:{user_id:bot}});
  await run("closedHumanReply","skipQuote",{sender:{user_id:"10000899"}});
  await run("optOut");
  await run("foreignRoom","skipQuote",{group_id:elsewhere});
  await run("foreignAccount","skipQuote",{self_id:"10000899"});
  await run("foreignMessage","skipQuote",{message_id:9999});
  await run("wrongType","skipQuote",{message_type:"private"});
  await run("anonymous","skipQuote",{sender:{}});
  await run("wrongRoomRow","skipQuote",{group_id:undefined});
  await run("wrongAccountRow","skipQuote",{group_id:undefined});
  await run("ambiguous","skipQuote",{group_id:undefined});
  await run("conflictingSender");
  await run("noSelfId","visible");
  await run("roomFromLedger","visible",{group_id:undefined});
  await run("senderFromLedger","visible",{sender:{}});
  return {results,unexpected};
}

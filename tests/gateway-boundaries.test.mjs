import assert from "node:assert/strict";
import test from "node:test";
import {spawnSync} from "node:child_process";
import {fixture,root,bot,peer} from "./support/sandbox.mjs";

const owner="99999999",room="123456",other="234567",debounce=1493;
if (process.argv[2]==="--gateway-boundaries") {
  try {
    const results=await exercise();
    await new Promise(done=>process.stdout.write(JSON.stringify(results),done));
    process.exit(0);
  } catch(error) {
    console.error(error);
    process.exit(1);
  }
}

test("session retirement, access changes and public affinity commands use the real gateway",async t=>{
  const {env}=fixture(t,{ownerQQ:owner,dryRun:false,paused:false,requireMentionInGroup:true,
    groupDebounceMs:debounce,maxGroupBatchItems:6,groupFollowUpReplies:0,groupChimeInProbability:0,
    ignoredBotIds:[],memoryDistillEnabled:true,memoryOnDemandTools:false,affinityEnabled:true,proactiveEnabled:false});
  const child=spawnSync(process.execPath,["tests/gateway-boundaries.test.mjs","--gateway-boundaries"],{
    cwd:root,env,windowsHide:true,timeout:30000,encoding:"utf8"});
  assert.equal(child.status,0,child.stderr || child.error?.message);
  const report=JSON.parse(child.stdout);
  assert.deepEqual(report.unexpected,[]);
  for(const testCase of report.turns) await t.test(testCase.name,()=>{
    assert.ok(testCase.calls>0);
    assert.equal(testCase.retained,true,"prior labels, plans and replay survived");
    assert.equal(testCase.reset,0);
    assert.equal(testCase.changed,false,"a failed turn never touched its replacement");
    assert.equal(testCase.released,testCase.shouldRelease,"only retire a matching session");
  });
  assert.ok(report.turns.length>=12);
  assert.ok(report.scope && report.commands && report.wiki);
});

// The real gateway, scheduler and SQLite store run with synthetic QQ events.
// Replace only transport, model calls and the debounce/watchdog clocks.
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

  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
  const {getConversationContext}=await import("../shared/conversation-context.mjs");
  const mem=await import("../shared/memory.mjs");
  const db=mem.getDb(),sent=[],closed=[],trace=[],turns=[],unexpected=[];
  let pending,ws,serial=0,session=0,tick,watchdog;
  console.log=(...parts)=>trace.push(parts.join(" "));
  const request=(name,body)=>({name,body});
  const nativeTimer=globalThis.setTimeout,nativeInterval=globalThis.setInterval;
  globalThis.setTimeout=(fn,ms,...args)=>{
    if(ms!==debounce)return nativeTimer(fn,ms,...args);
    tick=()=>fn(...args);
    return {unref(){}};
  };
  globalThis.setInterval=(fn,ms,...args)=>{
    if((ms===5000 || ms===15000) && String(fn).includes("reapRevokedSessions")) {
      watchdog=()=>fn(...args);
      return {unref(){}};
    }
    return nativeInterval(fn,ms,...args);
  };
  const acp=(await import("../shared/acp-client.mjs")).AcpClient;
  const responses=fs.existsSync(path.join(root,"shared","openai-client.mjs"))
    ? (await import("../shared/openai-client.mjs")).OpenAiResponsesClient : null;
  const cancelled=[];
  for(const Client of [acp,responses].filter(Boolean)) Object.assign(Client.prototype,{
    async createSession(){return "synthetic-"+ ++session;},
    async loadSession({sessionId}){return sessionId;},
    async closeSession(id){closed.push(id);},
    cancelTurn(id){cancelled.push([id,Client===acp?"acp":"responses"]);return true;},
    async prompt(sid,text,opts){
      const p=pending;
      p.prompt=text;
      p.calls++;
      p.id=sid;
      const row=mem.getChatSession(p.key);
      if (!p.captured) p.captured=row;
      if (p.takeover) {
        p.takeover(row);
        p.replacement=db.prepare("SELECT * FROM chat_sessions WHERE chat_key=?").get(p.key);
      }
      if (p.mode==="error") throw Error("synthetic request failed");
      opts.onStepUsage?.({model:opts.model,usage:{inputTokens:50,outputTokens:7,totalTokens:57}});
      return {text:p.mode==="silent" ? "NO_REPLY" : p.mode==="safety"
        ? "A response attempt was blocked by content safety filters: content_filter" : "合成回复",
        timedOut:p.mode==="timeout",effectiveModel:opts.model,usage:{inputTokens:50,outputTokens:7,totalTokens:57}};
    },
  });
  globalThis.fetch=async(url,init={})=>{
    const api=new URL(url).pathname;
    if(api==="/get_login_info")return Response.json({data:{user_id:Number(bot),nickname:"测试账号"}});
    if(api==="/get_group_list")return Response.json({data:[]});
    if(api==="/")return new Response("mock");
    const req=JSON.parse(init.body || "{}");
    if(api==="/send_group_msg" || api==="/send_private_msg"){
      if(!/网关已重启就绪/.test(init.body))sent.push(request(api,req));
      return Response.json({data:{message_id:90000+sent.length}});
    }
    if(api==="/send_private_forward_msg" && String(req.user_id)===owner)return Response.json({data:{message_id:60000}});
    unexpected.push(api);
    throw Error("Unexpected local request "+api);
  };
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1;
    static CLOSED=3;
    readyState=1;
    constructor(){super();ws=this;queueMicrotask(()=>this.dispatchEvent(new Event("open")));}
    close(){this.readyState=3;}
  };
  const until=async predicate=>{
    const end=performance.now()+5000;
    while(!predicate()) {
      if(performance.now()>end)throw Error(JSON.stringify({phase:pending?.name,calls:pending?.calls,trace:trace.slice(-7),unexpected}));
      await wait(5);
    }
  };
  await import("../sidecars/gateway/gateway.mjs");
  await until(()=>ws);
  assert.ok(watchdog);
  const set=patch=>saveConfig({...loadConfig(),...patch});
  const emit=(uid,text,gid=room,quoted=null)=>{
    const evt={self_id:bot,user_id:uid,message_id:++serial+20000,post_type:"message",
      message_type:gid?"group":"private",group_id:gid && Number(gid),sender:{nickname:"测试提问者"},
      message:[...(quoted?[{type:"reply",data:{id:quoted}}]:[]),
        ...(gid?[{type:"at",data:{qq:bot}}]:[]),{type:"text",data:{text:" "+text}}]};
    ws.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
  };
  const rooms=Array.from({length:14},(_,n)=>String(400001+n));
  set({allowedGroups:[room,other,...rooms]});
  const ledger=(gid,uid,text)=>mem.appendChatLog({chatKey:"group:"+gid,senderId:uid,
    senderName:"合成昵称",text,botId:bot,messageId:++serial+1000});
  const seed=gid=>{
    for(const text of ["以后叫我阿梨","下周六晚上八点打本","见面地点定在北门"]) ledger(gid,peer,text);
  };
  const context=key=>getConversationContext(db,{chatKey:key,cfg:loadConfig(),selfId:bot,
    items:[{senderId:peer,text:"哪天打本？"}]});
  const run=async(gid,name,mode,takeover,uid=peer)=>{
    const key="group:"+gid;
    const before=mem.getChatSession(key);
    if(!before)seed(gid);
    const initial=context(key);
    assert.ok(initial.episodes.length>=3 && initial.history.length>=3,name);
    if(mode==="dry")set({dryRun:true});
    const p=pending={key,name,mode,takeover,calls:0};
    emit(uid,"看看这条消息"+serial,gid);
    await until(()=>tick);
    const flush=tick;
    tick=null;
    await flush();
    if(mode==="dry")set({dryRun:false});
    assert.ok(p.captured?.conversationId,name+" "+trace.slice(-4));
    assert.equal(p.captured.turnCount,before?.turnCount || 0,name);
    const status=db.prepare("SELECT * FROM chat_sessions WHERE chat_key=?").get(key);
    const reset=db.prepare("SELECT reset_after,reset_at FROM chat_context WHERE chat_key=? AND bot_id=?").get(key,bot);
    const next=context(key);
    const shouldRelease=!takeover && (mode==="safety" || (!before && mode!=="ok"));
    if(mode==="ok")assert.equal(status?.turn_count,(before?.turnCount || 0)+1);
    if(shouldRelease)assert.equal(status,undefined,name);
    if(before && !takeover && !shouldRelease && mode!=="ok")assert.deepEqual(mem.getChatSession(key),before,name);
    turns.push({name,calls:p.calls,reset:(reset?.reset_at || reset?.reset_after || 0),
      retained:next.episodes.length>=initial.episodes.length && /阿梨/.test(JSON.stringify(next.history))
        && /北门/.test(JSON.stringify(next.history)) && /八点/.test(JSON.stringify(next.history)),
      changed:!!p.replacement && JSON.stringify(status)!==JSON.stringify(p.replacement),
      released:closed.includes(p.id),shouldRelease});
  };
  for(const [n,mode] of ["silent","timeout","error","dry","safety"].entries())await run(rooms[n],"first "+mode,mode);
  await run(rooms[5],"successful first turn","ok");
  await run(rooms[5],"silent continuation","silent");
  await run(rooms[5],"timed out continuation","timeout");
  await run(rooms[5],"filtered continuation","safety");
  await run(rooms[6],"same ID newer zero-turn row","silent",r=>mem.upsertChatSession("group:"+rooms[6],r.conversationId,r.personaId,0,r.lastActiveAt+1));
  await run(rooms[7],"other account took over","silent",()=>db.prepare("UPDATE chat_sessions SET context_bot_id=? WHERE chat_key=?").run("10888222","group:"+rooms[7]));
  await run(rooms[8],"filter must not retire a newer session","safety",()=>mem.upsertChatSession("group:"+rooms[8],"fresh","new",3));
  await run(rooms[9],"first turn now committed elsewhere","silent",r=>mem.upsertChatSession("group:"+rooms[9],r.conversationId,r.personaId,1,r.lastActiveAt));
  await run(rooms[10],"group pending removal","ok");
  await run(rooms[11],"member pending block","ok");
  await run(rooms[12],"unaffected live room","ok",null,"10000232");
  const work="private:"+owner+":work";
  mem.upsertChatSession(work,"work-preserved","work-only",4);
  const stable=mem.getChatSession("group:"+rooms[12]);
  const denied=[rooms[10],rooms[11]].map(g=>mem.getChatSession("group:"+g));
  set({allowedGroups:[room,other,...rooms.filter(g=>g!==rooms[10])]});
  blockUser(peer);
  watchdog();
  for(const [index,gid] of [rooms[10],rooms[11]].entries()) {
    assert.equal(mem.getChatSession("group:"+gid),null);
    assert.ok(closed.includes(denied[index].conversationId));
    assert.ok(db.prepare("SELECT count(*) AS n FROM chat_episodes WHERE chat_key=?").get("group:"+gid).n>=3);
  }
  assert.deepEqual(mem.getChatSession("group:"+rooms[12]),stable);
  assert.equal(mem.getChatSession(work).conversationId,"work-preserved");
  unblockUser(peer);
  const scope=true;
  const allowed="10161001",blocked="10161002",opted="10161003",outsider="10161004",otherBot="10161005";
  const people=[[allowed,"霜月",80],[blocked,"空山",92],[opted,"晚霞",90],[outsider,"远风",85],[otherBot,"北原",89]];
  for(const [uid,nickname,score] of people){
    mem.saveUserProfile({userId:uid,nickname,alias:nickname+"别称"});
    if(uid===otherBot) {
      mem.appendChatLog({chatKey:"group:"+room,botId:"10665544",senderId:uid,text:"另一账号可见"});
      mem.setAffinity(uid,score,nickname+"仅后台",{ownerQQ:owner,chatKey:"panel"});
    } else {
      const gid=uid===outsider ? other : room;
      ledger(gid,uid,"本人出现过");
      mem.setAffinity(uid,score,nickname+"本群原因",{ownerQQ:owner,chatKey:"group:"+gid});
    }
  }
  mem.setAffinity(allowed,81,"另一个群的原因",{ownerQQ:owner,chatKey:"group:"+other});
  mem.setAffinity(allowed,82,"私聊原因",{ownerQQ:owner,chatKey:"private:"+allowed});
  blockUser(blocked);
  mem.setNoMemoryUser(opted,true);
  const command=async(arg,uid=peer,gid=room,quoted=null)=>{
    const n=sent.length;
    emit(uid,"/好感"+(arg?" "+arg:""),gid,quoted);
    await until(()=>sent.length>n || tick);
    assert.ok(!tick,"a local command reached normal chat");
    return sent.at(-1).body.message.map(s=>s.data.text || "").join("");
  };
  const restricted=/空山本群原因|晚霞本群原因|远风本群原因|北原仅后台|另一个群的原因|私聊原因/;
  const board=await command("榜");
  assert.ok(board.includes(allowed) && board.includes("霜月"),board);
  for(const [uid,nick] of people.slice(1)) {
    assert.ok(!board.includes(uid) && !board.includes(nick));
    for(const query of [uid,nick,nick+"别称"]) {
      const res=await command(query);
      assert.doesNotMatch(res,/的好感度|分|次变动/);
      assert.doesNotMatch(res,restricted);
    }
  }
  for(const query of [allowed,"霜月","霜月别称"]) {
    const res=await command(query);
    assert.ok(res.includes(allowed) && res.includes("霜月本群原因"),res);
    assert.doesNotMatch(res,restricted);
  }
  assert.doesNotMatch(await command(blocked,peer,null),/空山|分/);
  assert.doesNotMatch(await command(outsider,peer,null),/远风|分/);
  assert.doesNotMatch(await command(allowed,peer,null),restricted);
  const prior=mem.getAffinity(blocked);
  await command("设 "+blocked+" 99 受限",owner);
  assert.deepEqual(mem.getAffinity(blocked),prior);
  for(const op of ["设 "+allowed+" 76 手动指定","加 "+allowed+" 2 手动加分"]) {
    const res=await command(op,owner);
    assert.equal(mem.getAffinity(allowed).events.at(-1).chatKey,"group:"+room,res);
  }
  assert.equal(mem.getAffinity(allowed).score,78);
  assert.match(await command(allowed),/手动指定/);
  const quoted=(gid,uid,messageId,botId=bot)=>mem.appendChatLog({
    chatKey:"group:"+gid,senderId:uid,messageId,botId,text:"被引用的本地发言"});
  quoted(other,allowed,50001);
  quoted(room,allowed,50002,"10888222");
  quoted(room,allowed,50003);
  quoted(room,peer,50003);
  quoted(room,blocked,50004);
  for (const mid of [50001,50002,50003,50004]) {
    await command("加 2 不应执行",owner,room,mid);
    assert.equal(mem.getAffinity(allowed).score,78);
    assert.deepEqual(mem.getAffinity(blocked),prior);
  }
  quoted(room,allowed,50005);
  quoted(other,outsider,50005);
  await command("加 2 引用调分",owner,room,50005);
  assert.equal(mem.getAffinity(allowed).score,80);
  assert.equal(mem.getAffinity(allowed).events.at(-1).chatKey,"group:"+room);
  unblockUser(blocked);
  assert.ok((await command("榜")).includes(blocked));
  assert.match(await command("空山"),/空山本群原因/);
  // Only the Wiki knows about this person. The question does not contain
  // an @, a quoted message, an account number or their original statement.
  const gid=rooms[13],key="group:"+gid,person="11774001";
  ledger(gid,person,"天气不错");
  mem.savePersonaPerson(person,{nickname:"夏栗"});
  const fact=mem.saveMemory({scope:key,aboutQQ:person,subject:"夏栗",speakerQQ:person,
    content:"夏栗读书的学校是松风大学建筑学院",tier:0,source:"panel"});
  assert.ok(fact.id);
  const ask=async(text,takeover)=>{
    const p=pending={key,name:text,mode:"ok",takeover,calls:0};
    emit(peer,text,gid);
    await until(()=>tick);
    const flush=tick;
    tick=null;
    await flush();
    assert.equal(p.calls,1,trace.slice(-5).join("\n"));
    return p;
  };
  const latest=()=>db.prepare("SELECT * FROM bot_group_replies WHERE chat_key=? ORDER BY id DESC LIMIT 1").get(key);
  const first=await ask("夏栗的学校是什么");
  assert.match(first.prompt,/\[GROUP_WIKI\][\s\S]*松风大学/);
  assert.ok(JSON.parse(latest().provenance_json).ids.includes(person));
  const again=await ask("夏栗之前在哪读书");
  assert.equal(again.id,first.id);
  if(responses){
    assert.match(again.prompt,/松风大学/);
    assert.equal(mem.getChatSession(key).seenState,null);
  } else assert.doesNotMatch(again.prompt,/松风大学/);
  assert.equal(db.prepare("SELECT access_count AS n FROM memories WHERE id=?").get(fact.id).n,responses?2:1);
  const revoke=async(kind,expected,text="再说一遍吧")=>{
    const before=sent.length;
    const p=await ask(text,()=>{blockUser(person);watchdog();});
    if(expected) assert.equal(p.id,expected);
    assert.equal(mem.getChatSession(key),null);
    assert.ok(closed.includes(p.id));
    assert.deepEqual(cancelled.at(-1),[p.id,kind]);
    assert.equal(sent.length,before);
    assert.ok(!mem.listRecentBotGroupReplies().some(r=>r.chat_key===key));
    unblockUser(person);
  };
  await revoke(responses?"responses":"acp",first.id);
  await revoke(responses?"responses":"acp",null,"夏栗的学校是什么");
  if(responses){
    // Reuse the same gateway with a mock ACP client. The existing Responses
    // client must not receive cancellation for a stateful ACP session.
    process.env.HEPCAT_BACKEND="acp";
    mem.upsertChatSession(key,"legacy-id","default",2);
    const opened=await ask("夏栗的学校是什么");
    assert.notEqual(opened.id,"legacy-id");
    assert.match(mem.getChatSession(key).personaId,/:[a-f0-9]{8}:[a-f0-9]{16}$/);
    assert.ok(mem.updateMemoryContent(fact.id,"夏栗读书的学校是云帆大学建筑学院").ok);
    const changed=await ask("夏栗的学校是什么");
    assert.notEqual(changed.id,opened.id);
    assert.match(changed.prompt,/云帆大学/);
    assert.doesNotMatch(changed.prompt,/松风大学/);
    await revoke("acp",changed.id);
  }
  return {scope,commands:true,turns,unexpected,wiki:true};
}

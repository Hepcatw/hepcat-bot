import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { bot, peer, fixture } from "./support/sandbox.mjs";
import { evaluateSessionRotation } from "../sidecars/gateway/lib/session-rotation.mjs";
import * as dedup from "../sidecars/gateway/lib/task-dedup.mjs";
import { AcpClient } from "../shared/acp-client.mjs";
import { stripInlineMemoryTags, sendFormattedQQMessage } from "../shared/outbound.mjs";
import { stripAffinityTags } from "../shared/memory-v2-helpers.mjs";

const read = file => fs.readFileSync(new URL("../sidecars/gateway/" + file + ".mjs", import.meta.url), "utf8").replaceAll("\r", "");
const gateway = read("gateway"), reports = read("lib/reports");
function section(start, end) {
  const i = gateway.indexOf(start), j = gateway.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return gateway.slice(i, j);
}
const code = section("function buildAcpMcpServers(", "const DRAW_DAILY_LIMIT")
  + section("function computePersonaStamp(", "// One unref'ed alarm")
  + section("async function dispatchToAntigravity(", "async function replyCommandOutput(")
  + reports.slice(reports.indexOf("export function createGatewayReports(") + 7);
const dm = "private:" + peer, work = dm + ":work";
const other = "10000022";

// Exercise the actual dispatch and usage functions without running gateway
// startup, spawning tools, or connecting to ACP or QQ.
function setup(t) {
  const { base, env } = fixture(t, { ownerQQ: peer });
  const entry = path.join(base, "tools", "agy-fast-work.mjs");
  const chat = path.join(base, "mcp", "server.mjs");
  const files = new Set([entry, chat]);
  const calls = [], sessions = new Map();
  const cfg = { botQQ: bot, ownerQQ: peer };
  let next = 0;
  function worker(role) {
    return {
      initialized: true, proc: {killed:false, exitCode:null}, activeTurns: new Map(), sessionOptions: new Map(),
      async ensureReady() {
        if (this.replaced) {
          this.replaced = false;
          this.sessionOptions.clear();
        }
      },
      async createSession(options) {
        const id = "session-" + ++next;
        calls.push({op:"new", role, id, options});
        this.sessionOptions.set(id, options);
        return id;
      },
      async loadSession(options) {
        const id = options.sessionId;
        calls.push({op:"load", role, id, options});
        if (this.failLoad) throw Error("archived session unavailable");
        this.sessionOptions.set(id, options);
      },
      async prompt(id, text, request) {
        calls.push({op:"prompt", role, id, text, request, options:this.sessionOptions.get(id)});
        if (this.failPrompt) {
          this.failPrompt = false;
          throw Object.assign(Error("worker restarted before submission"), { requestSent: false });
        }
        return {text:"ok", effectiveModel:"demo"};
      },
      async closeSession(id) { this.sessionOptions.delete(id); },
    };
  }
  const owner = worker("owner"), light = worker("chat");
  const ctx = {
    crypto, path, process:{env, execPath:process.execPath}, PLUGIN_ROOT:base,
    fs:{existsSync:file=>files.has(file)}, getDataDir:()=>base, getCatWorkspaceDir:()=>base,
    selfId:bot, pauseGeneration:0, loadConfig:()=>cfg, getPersona:()=>({id:"test", body:"sample"}),
    enqueueChat:(_,fn)=>fn(), activeChatRuns:new Map(), chatQueues:new Map(), liveChatSessions:new Map(),
    getChatGen:()=>0, getChatRevision:()=>"rev", extractTriggerMessageIds:()=>new Set(),
    isAcpBackend:()=>true, evaluateSessionRotation, needsOwnerCodingTools:()=>false,
    isNoMemoryUser:()=>false, extractTierFromModel:()=>"", getTierRank:()=>0,
    getTrackedChatContextTokens:()=>0, OWNER_TURN_TIMEOUT_MS:1000, DEFAULT_TURN_TIMEOUT_MS:1000,
    getAcpClient:opts=>opts.isOwnerPrivate ? owner : light, chatAcpClient:light,
    getChatAcpClient:()=>light, getOwnerAcpClient:()=>owner,
    getChatSession:key=>sessions.get(key),
    getDb:()=>null, inSavepoint:(_,write)=>write(),
    listChatSessions:()=>Array.from(sessions, ([chat_key,s])=>({chat_key,conversation_id:s.conversationId})),
    upsertChatSession:(key,conversationId,personaId,turnCount,lastActiveAt)=>{
      sessions.set(key,{conversationId,personaId,turnCount,lastActiveAt:lastActiveAt || Date.now()});
    },
    getOwnerPrivateChatKey:(id,isOwner)=>isOwner ? work : "private:"+id,
    shouldUseMediaBypass:()=>false, registerConversationScope(){}, log(){}, syncCatWorkspace(){},
    rememberLiveTurn(){}, getMemoryChanges:()=>[], refreshSeenMemory(){}, async cleanupOldConversation(){},
    convSeenMemIds:new Map(),convSeenProfiles:new Map(),convSeenExtras:new Map(),
    async forwardAgentErrorToOwner(){},
    resolveAgyBinary:()=>"offline", execFileAsync:async()=>({stdout:"CLI"}),
  };
  vm.runInNewContext(code, ctx);
  const turn = (key=work, opts={})=>ctx.dispatchToAntigravity(key, ()=>"task", null,
    {isOwner:true,modelOverride:"demo",...opts});
  const take = () => calls.splice(0);
  const fast = {name:"agy-fast", command:process.execPath, args:[entry], env:[]};
  const check = (batch, ops, expected=[fast]) => {
    assert.deepEqual(batch.map(c=>c.op),ops);
    for (const c of batch) assert.deepEqual(structuredClone(c.options?.mcpServers),expected, c.op+" "+c.id);
  };
  return {ctx,cfg,owner,env,entry,chat,base,files,turn,take,sessions,check,fast};
}

test("only the exact current owner's work key gets agy-fast, including on the shared owner worker", async t=>{
  const {ctx,cfg,turn,take,check,sessions} = setup(t);
  await turn();
  check(take(), ["new","prompt"]);
  for (const [key,opts,role] of [
    [dm,{useOwnerCodingAgent:true},"owner"], [dm,{},"chat"],
    ["private:"+other,{isOwner:false,isRestricted:true},"chat"],
    ["group:123456",{isRestricted:true},"chat"],
  ]) {
    await turn(key,opts);
    const calls = take();
    assert.equal(calls[0].role,role);
    check(calls,["new","prompt"],[]);
  }
  for (const [key,opts] of [["private:"+other+":work",{}],[work,{isRestricted:true}],
    [work,{isOwner:false}],["private:"+peer+":other:work",{}]]) {
    assert.ok((await turn(key,opts)).aborted);
  }
  const scope = {isOwnerPrivate:true,isOwnerWorkMode:true,chatKey:work};
  assert.equal(ctx.buildAcpMcpServers({...scope,isBackground:true}).length,0);
  cfg.ownerQQ = other;
  assert.equal(ctx.buildAcpMcpServers(scope).length,0);
  assert.ok((await turn()).aborted);
  assert.equal(sessions.get(work).turnCount,1);
  assert.equal(take().length,0);
});

test("new, warm, cold, retry and missing-session recovery keep the same work tools", async t=>{
  const {owner,turn,take,check,sessions} = setup(t);
  owner.failPrompt = true;
  await turn();
  check(take(),["new","prompt","load","prompt"]);
  const id = sessions.get(work).conversationId;
  await turn();
  check(take(),["prompt"]);
  owner.replaced = true;
  await turn();
  check(take(),["load","prompt"]);
  owner.failPrompt = true;
  await turn();
  check(take(),["prompt","load","prompt"]);
  assert.equal(sessions.get(work).conversationId,id);
  owner.sessionOptions.clear();
  owner.failLoad = true;
  await turn();
  check(take(),["load","new","prompt"]);
  assert.notEqual(sessions.get(work).conversationId,id);
});

test("new and resumed turns retain every media kind on safe recovery", async t=>{
  const {owner,turn,take}=setup(t);
  const media={imagePaths:["image.png"],videoPaths:["video.mp4"],audioPaths:["voice.amr"]};
  for (const first of [true,false]) {
    owner.failPrompt=true;
    await turn(work,media);
    const batch=take();
    assert.deepEqual(batch.map(c=>c.op),[...(first?["new"]:[]),"prompt","load","prompt"]);
    for (const {request} of batch.filter(c=>c.op==="prompt")) {
      assert.deepEqual(request.images,media.imagePaths);
      assert.deepEqual(request.videos,media.videoPaths);
      assert.deepEqual(request.audios,media.audioPaths);
    }
  }
});

test("the QQ MCP opt-in, missing entry and global disable are independent", async t=>{
  const {env,entry,chat,base,files,turn,take,check,fast} = setup(t);
  files.delete(entry);
  await turn();
  check(take(),["new","prompt"],[]);
  files.add(entry);
  env.HEPCAT_ACP_ENABLE_MCP = "1";
  const qq={name:"hepcat-chat",command:process.execPath,args:[chat,"--mode=chat"],
    env:[{name:"HEPCAT_DATA_DIR",value:base}]};
  await turn();
  check(take(),["load","prompt"],[fast,qq]);
  await turn(dm,{useOwnerCodingAgent:true});
  check(take(),["new","prompt"],[qq]);
  env.HEPCAT_ACP_DISABLE_MCP = "1";
  await turn();
  check(take(),["load","prompt"],[]);
  await turn(dm,{useOwnerCodingAgent:true});
  check(take(),["new","prompt"],[]);
});

test("manual usage restores work tools before prompting and other quota requests never borrow work", async t=>{
  const {ctx,cfg,owner,turn,take,check,sessions} = setup(t);
  const {queryQuotaSnapshot} = ctx.createGatewayReports(ctx);
  await turn();
  take();
  owner.replaced = true;
  const evt = {message_type:"private",user_id:peer};
  assert.equal((await queryQuotaSnapshot(evt,cfg)).via,"acp");
  const first = take();
  check(first,["load","prompt"]);
  assert.equal(first[1].text,"/usage");
  owner.failPrompt = true;
  await queryQuotaSnapshot(evt,cfg);
  check(take(),["prompt","load","prompt"]);
  await turn();
  check(take(),["prompt"]);
  sessions.set("private:"+other+":work",{conversationId:"other-work"});
  for (const req of [{...evt,user_id:other},{message_type:"group",group_id:"123456",user_id:peer}]) {
    assert.equal((await queryQuotaSnapshot(req,cfg)).via,"cli");
  }
  assert.equal((await queryQuotaSnapshot(null,cfg,{background:true})).via,"cli");
  cfg.ownerQQ = other;
  assert.equal((await queryQuotaSnapshot({...evt,user_id:other},cfg)).via,"cli");
  assert.equal(take().length,0);
});

const workTask = "Please run the test suite in fixture A.";
const registryError = '⚠ failed to construct executor: failed to resolve components: unknown component: tool "call_mcp_tool" not found in registry';

function workFixture(t) {
  const h = setup(t), {ctx} = h;
  const sent = [], errors = [], draws = [], logs = [];
  Object.assign(ctx, dedup, {
    setTimeout, clearTimeout, recentCompletedPrivateTasks:new Map(), restartNotifiedChats:new Set(),
    manualTierLocks:new Map(), onceTierHints:new Map(), TIER_CONTEXT_TTL_MS:600000, stripAffinityTags, stripInlineMemoryTags,
    bigCtxHintAt:new Map(), turnLimitHintedConv:new Map(), PRIVATE_FAT_CTX_TOKENS:256000, PRIVATE_HARD_MAX_TURNS:120,
    BIG_CTX_HINT_COOLDOWN_MS:1000, estimateTokensRough:()=>20, recordTokenUsage(){},
    appendChatLog(row){ logs.push(row); return 1; },
    async forwardAgentErrorToOwner(cfg, info){ errors.push(info.errorText); },
    async sendFormattedQQMessage(opts) {
      sent.push(opts);
      if (h.relayError) throw Error("relay offline");
      return h.delivery ?? {ok:true, sentCount:1, messageIds:["100"]};
    },
    checkAndConsumeDrawQuota(){ draws.push("quota"); return {allowed:true}; },
    triggerBackgroundDraw(){ draws.push("draw"); return true; },
    getDrawStartStickerPath(){ return ""; },
  });
  vm.runInNewContext(section("function isInternalAgentErrorReply(", "async function forwardAgentErrorToOwner("), ctx);
  const req = (text=workTask, modelOverride="demo-low") => ctx.dispatchToAntigravity(work, ()=>text,
    {targetType:"private", targetId:peer, batchItems:[{senderId:peer, messageId:"1", text}]},
    {isOwner:true, modelOverride, taskFingerprint:dedup.computeTaskFingerprint(text,{work:true})});
  return Object.assign(h, {req, sent, errors, draws, logs});
}

// Exercise the real ACP request, streamed tool events and gateway recovery
// together. The only side effect is a marker in this test's private fixture.
test("work never replays a submitted command on RPC failure, including first and resumed turns", async t=>{
  for (const mode of ["new","warm","warm-persistent","warm-streamed-error","normal","missing-session","no-tool-event"]) {
    const h = workFixture(t), rpc = [];
    const acp = new AcpClient({cwd:h.base}), marker = path.join(h.base,"marker.txt");
    Object.assign(acp,{proc:{killed:false,exitCode:null},initialized:true});
    let armed=false, attempt=0, seq=0;
    const answer = obj=>acp._handleLine(JSON.stringify({jsonrpc:"2.0",...obj}));
    acp._writeJson = ({id,method,params})=>{
      rpc.push(method);
      const sessionId=params.sessionId;
      const emit=update=>answer({method:"session/update",params:{sessionId,update}});
      if (method==="session/new") return answer({id,result:{sessionId:"session-"+ ++seq,models:{currentModelId:"demo-low"}}});
      if (method==="session/load" && mode==="missing-session") return answer({id,error:{code:-32002,message:"Session not found"}});
      if (method!=="session/prompt" || !armed) return answer({id,result:method==="session/prompt"?{text:"ok"}:{}});
      attempt++;
      if (mode==="warm-streamed-error") {
        emit({sessionUpdate:"agent_message_chunk",content:{type:"text",text:registryError}});
        return answer({id,result:{stopReason:"end_turn"}});
      }
      const toolCallId="step-"+attempt;
      if (mode!=="no-tool-event") emit({sessionUpdate:"tool_call",kind:"execute",toolCallId,status:"in_progress"});
      fs.appendFileSync(marker,"one completed operation\n");
      if (mode!=="no-tool-event") emit({sessionUpdate:"tool_call_update",kind:"execute",toolCallId,status:"completed"});
      if (mode==="warm-persistent" || (["new","warm","no-tool-event"].includes(mode) && attempt===1)) {
        return answer({id,error:{code:-32603,message:"Stream interrupted after the tool completed"}});
      }
      emit({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}});
      return answer({id,result:{stopReason:"end_turn"}});
    };
    h.ctx.getAcpClient=()=>acp;
    if (!["new","normal"].includes(mode)) await h.req("seed");
    if (mode==="missing-session") acp.sessionOptions.clear();
    armed=true;
    rpc.length=0;
    if (mode==="warm-streamed-error") {
      assert.ok((await h.req()).errorIntercepted);
      assert.equal(h.ctx.recentCompletedPrivateTasks.size,0);
      assert.equal(h.errors[0],registryError);
      assert.equal(fs.existsSync(marker),false);
      assert.ok((await h.req()).errorIntercepted);
      assert.equal(attempt,2);
      continue;
    }
    if (mode==="normal" || mode==="missing-session") {
      assert.ok((await h.req()).replied);
      assert.ok((await h.req()).deduplicated);
      if (mode==="missing-session") assert.deepEqual(rpc,["session/load","session/new","session/prompt"]);
    } else {
      await assert.rejects(h.req(),/Stream interrupted/);
      assert.deepEqual(rpc,mode==="new" ? ["session/new","session/prompt"] : ["session/prompt"],mode);
      assert.equal(h.ctx.recentCompletedPrivateTasks.size,0);
      assert.match(h.errors[0],/未自动重发/);
    }
    assert.equal(attempt,1,mode);
    assert.equal(fs.readFileSync(marker,"utf8"),"one completed operation\n",mode);
    assert.equal(acp.activeTurns.size,0);
  }
});

test("only failed ACP preparation is retryable, without mutating a shared transport error", async t=>{
  const h=workFixture(t), acp=new AcpClient({cwd:h.base}), shared=Error("worker disconnected");
  acp.ensureReady=async()=>{ throw shared; };
  await assert.rejects(acp.prompt("s","fixture"), err=>err.requestSent===false && err.cause===shared);
  assert.equal(shared.requestSent,undefined);
  acp.ensureReady=async()=>{};
  acp.proc={killed:false,exitCode:null};
  acp._sendRequest=async()=>{ throw shared; };
  await assert.rejects(acp.prompt("s","fixture"), err=>err.requestSent!==false);
  assert.equal(acp.activeTurns.size,0);
  // An ambiguous failure of a safe retry must also stop the outer fallback.
  await h.req("seed");
  let n=0;
  h.owner.prompt=async()=>{
    if (++n===1) throw Object.assign(Error("not submitted"),{requestSent:false});
    throw shared;
  };
  await assert.rejects(h.req(),/worker disconnected/);
  assert.equal(n,2);
  assert.equal(h.errors.length,1);
});

test("only a fully delivered work result suppresses a repeat request", async t=>{
  const cases = {
    executor:{text:registryError}, otherError:{text:"⚠ agent executor error: test only"},
    empty:{text:""}, silent:{text:"NO_REPLY"}, legacy:{text:"<mem:重要|不要写入>"},
    cut:{text:"partial",truncated:true}, limited:{text:"incomplete",stopReason:"max_tokens"},
    timeout:{timedOut:true}, aborted:{aborted:true}, rejected:{text:"reply",modelSwitchFailed:true},
    external:{alreadySentViaTool:true}, refused:{text:"not completed",stopReason:"refusal"},
  };
  const deliveries = {
    partial:{ok:true,sentCount:1,partial:true,partialWorkText:"[工作] do"}, blocked:{ok:false,blocked:true},
    zero:{ok:true,sentCount:0}, dry:{ok:true,sentCount:1,dryRun:true},
    error:{ok:true,sentCount:1,error:"failed"}, offline:null,
  };
  for (const key of [...Object.keys(cases), ...Object.keys(deliveries)]) {
    const h=workFixture(t);
    let count=0;
    h.owner.prompt=async()=>{count++; return cases[key] ?? {text:"done"};};
    h.relayError=key==="offline";
    h.delivery=deliveries[key];
    const res=await h.req();
    if (key in deliveries) assert.equal(res.replied,false,key);
    if (key==="partial") assert.equal(h.logs[0].text,"[工作] do");
    if (key==="executor" || key==="otherError") {
      assert.ok(res.errorIntercepted,key);
      assert.equal(h.sent.length,0,key);
      assert.equal(h.sessions.get(work).turnCount,0,key);
    }
    assert.equal(h.ctx.recentCompletedPrivateTasks.size,0,key);
    assert.ok(!(await h.req()).deduplicated,key);
    assert.equal(count,2,key);
  }
  const h=workFixture(t);
  let finish;
  const result=new Promise(resolve=>{finish=resolve;});
  h.ctx.sendFormattedQQMessage=async()=>result;
  const task=h.req();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.ctx.recentCompletedPrivateTasks.size,0);
  finish({ok:true,sentCount:2});
  assert.ok((await task).replied);
  assert.ok((await h.req()).deduplicated);
  h.owner.prompt=async()=>({text:registryError});
  assert.ok((await h.req(workTask,"demo-high")).errorIntercepted);
  assert.equal(h.ctx.recentCompletedPrivateTasks.size,0);
});

test("work replies keep code, Markdown and QQ protocol examples literal through both layers", async t=>{
  const h=workFixture(t);
  const f=fixture(t,{ownerQQ:peer,splitReplies:true,dryRun:true});
  const previous={...process.env};
  Object.assign(process.env,f.env);
  t.after(()=>{
    for (const k of Object.keys(f.env)) {
      if (previous[k]===undefined) delete process.env[k];
      else process.env[k]=previous[k];
    }
  });
  const tick=String.fromCharCode(96).repeat(3);
  const code=[
    "<reply:789654> **程序示例**",tick+"js","const delimiter = '|||';",
    "const draw = '<draw:a cat on a hill>';","const command = '<think:high><react:10|🔥><sticker:开心>';",
    "const fields = '<mem:重要|测试><affinity delta=\"4\"/>';","NO_REPLY",tick,
    "~~~","<mem:一般|样例>","~~~",
  ].join("\n");
  h.owner.prompt=async()=>({text:code});
  const res=await h.req();
  assert.equal(res.replyText,"[工作] "+code);
  assert.equal(h.sent.length,1);
  assert.equal(h.logs[0].text,res.replyText);
  assert.equal(h.ctx.onceTierHints.size,0);
  assert.deepEqual(h.draws,[]);
  const opts=h.sent[0];
  assert.equal(opts.literalWork,true);
  assert.equal(opts.allowInlineMemory,false);
  for (const text of [opts.text, opts.text+"\n"+"a".repeat(3799)+"🎉"+"b".repeat(3900)]) {
    const out=await sendFormattedQQMessage({...opts,text,replyToMessageId:"321",forcedStickerPath:h.entry});
    assert.equal(out.dryRun,true);
    assert.equal(out.savedInlineMemories,0);
    const actions=out.wouldSend.actions;
    assert.equal(actions.length===1,text.length<3800);
    const segs=actions.flatMap(a=>a.segments);
    assert.ok(segs.every(s=>s.type==="text" && s.data.text.length<=3800 && !/[\uD800-\uDBFF]$/.test(s.data.text)));
    assert.equal(segs.map(s=>s.data.text).join(""),text);
  }
  for (const bad of [{targetId:other},{isOwner:false},{targetType:"group",targetId:"123456"}]) {
    assert.ok((await sendFormattedQQMessage({...opts,...bad})).blocked);
  }
  const ordinary=await sendFormattedQQMessage({...opts,text:"<reply:789654>hello|||world",literalWork:false});
  assert.equal(ordinary.wouldSend.actions.length,2);
  assert.equal(ordinary.wouldSend.actions[0].segments[0].type,"reply");
});

test("the actual work queue distinguishes paths, quoted whitespace, references and message boundaries", async t=>{
  const {ctx,cfg}=workFixture(t), keys=[];
  const timers=new Map();
  Object.assign(cfg,{smartDebounceEnabled:false,privateDebounceMs:10});
  Object.assign(ctx,{
    privateBuffers:new Map(),privateTimers:new Map(),privateFirstAt:new Map(),privateDebounceSeq:new Map(),
    MAX_PRIVATE_BATCH_ITEMS:8, isMessageRecalled:()=>false,
    setTimeout(fn){timers.set(fn,fn);return fn;},clearTimeout:id=>timers.delete(id),
    resolveExtraContext:async()=>({imagePaths:[],videoPaths:[],audioPaths:[]}),
    resolveChatModelId:()=>"demo-low",
    dispatchToAntigravity:async(key,build,relay,opts)=>keys.push(opts.taskFingerprint),
  });
  vm.runInNewContext(section("function memoryBatchAdmission(", "async function flushGroupBuffer("),ctx);
  vm.runInNewContext(section("function enqueuePrivateBufferedItem(", "function invalidateSocialContext("),ctx);
  async function fingerprint(key,...items) {
    const before=keys.length;
    for (const entry of items) ctx.enqueuePrivateBufferedItem(peer,typeof entry==="string"?{text:entry}:entry,cfg,key);
    for (const fn of timers.values()) fn();
    timers.clear();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(keys.length,before+1);
    return keys.at(-1);
  }
  const a="node --check Foo.js", b="node --check foo.js";
  assert.notEqual(await fingerprint(work,a),await fingerprint(work,b));
  assert.equal(await fingerprint(dm,a),await fingerprint(dm,b));
  assert.notEqual(await fingerprint(work,'search "word  pair"'),await fingerprint(work,'search "word pair"'));
  assert.notEqual(await fingerprint(work,a,b),await fingerprint(work,a+"\n"+b));
  const quoted=(id,msg)=>fingerprint(work,{text:a,messageId:msg,replyToId:id});
  assert.equal(await quoted("10","1"),await quoted("10","2"));
  assert.notEqual(await quoted("10","1"),await quoted("11","1"));
  assert.equal(await fingerprint(work,"继续"),"");
});

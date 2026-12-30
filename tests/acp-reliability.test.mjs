import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Evaluate the actual handlers with local stubs, without importing a gateway
// entry point (which would open sockets and start timers).
const read = path => fs.readFileSync(new URL("../" + path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const gateway = read("sidecars/gateway/gateway.mjs");
const isApi = gateway.includes("OpenAiResponsesClient");
function section(src, start, end) {
  const i = src.indexOf(start);
  const j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start + " .. " + end);
  return src.slice(i, j);
}
function factory(file, name, env = {}) {
  const src = read("sidecars/gateway/lib/" + file + ".mjs");
  const i = src.indexOf("export function " + name + "(");
  assert.ok(i >= 0);
  return vm.runInNewContext(src.slice(i + 7) + "\n" + name, env);
}

test("a timed-out socket cannot send events or schedule a second reconnect", async () => {
  const sockets = [], timers = new Set(), received = [];
  class Socket {
    static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
    readyState = 0;
    listeners = {};
    constructor() { sockets.push(this); }
    addEventListener(name, cb) { this.listeners[name] = cb; }
    close() { this.readyState = 3; this.listeners.close({code:1000}); }
    open() { this.readyState = 1; this.listeners.open(); }
    message(n) { return this.listeners.message({data:JSON.stringify(n)}); }
  }
  const env = {
    WebSocket: Socket, URL, queueMicrotask, activeWs: null, activeWsSignature: "", wsConnecting:false,
    reconnectTimer:null, reconnectDelayMs:2000, ownerStartupNotified:true, restartInProgress:false,
    selfId:"", log(){}, loadConfig:()=>({}), getLoginInfo:async()=>({}),
    resolveOneBotConnection:()=>({wsUrl:"ws://localhost/demo"}),
    setTimeout(fn, ms) {const t = {fn, ms}; timers.add(t); return t;},
    clearTimeout:t=>timers.delete(t), handleOneBotEvent:async n=>received.push(n)
  };
  vm.runInNewContext(section(gateway, "function buildWsTargetUrl(", "// Hot-reload OneBot"), env);
  await Promise.all([env.connectLoop(), env.connectLoop()]);
  assert.equal(sockets.length, 1);
  const [timeout] = timers;
  assert.equal(timeout.ms, 15000);
  timeout.fn();
  const [reconnect] = timers;
  assert.equal(timers.size, 1);
  assert.equal(sockets[0].readyState, 3);
  await reconnect.fn();
  sockets[1].open();
  sockets[0].open();
  await sockets[0].message(1);
  await sockets[1].message(2);
  assert.deepEqual(received, [2]);
  assert.equal(env.activeWs, sockets[1]);
  assert.equal(timers.size, 0);
  sockets[1].listeners.error({});
  await Promise.resolve();
  assert.equal(timers.size, 1);
  assert.equal(sockets[1].readyState, 3);
});

test("manual and deferred restarts share one reservation before any await", async () => {
  const scheduled = [], started = [];
  const env = { pendingRestartAfterTurn:null, restartInProgress:false,
    setTimeout: fn=>scheduled.push(fn), triggerDetachedGatewayRestart: reason=>started.push(reason) };
  vm.runInNewContext(section(gateway, "function requestGatewayRestart(", "function triggerDetachedGatewayRestart("), env);
  const create = factory("commands", "createOwnerSlashCommandHandler");
  let replies = 0;
  const cmd = create({getSelfId:()=>"", reports:{}, requestGatewayRestart:env.requestGatewayRestart,
    replyCommandOutput: async()=>{ replies++; }});
  await Promise.all([cmd({}, "/restart", {}),cmd({}, "/重启", {})]);
  assert.equal(env.requestGatewayRestart("deferred", 500), false);
  assert.equal(scheduled.length, 1);
  assert.equal(replies, 1);
  scheduled[0]();
  assert.deepEqual(started, ["owner_command"]);
  if (isApi) assert.ok(gateway.includes('const logPath = "/root/logs/hepcat-gpt.log"'));
});

test("manual recovery cancels the requested scope only", () => {
  const create = factory("reports", "createGatewayReports", { isOpenAiBackend:()=>isApi });
  const keys = ["private:test:work","group:demo"];
  const pending = new Map(keys.map((k,i)=>[k, {ownerWorker:i===0}]));
  const events = [];
  let owner = {close(){events.push("close")}};
  const reports = create({
    activeChatRuns:pending, chatQueues:new Map(pending), getOwnerAcpClient:()=>owner,
    setOwnerAcpClient:c=>{owner=c;}, getOpenAiClient:()=>null, log(){},
    abortChatInFlight:key=>events.push(key), cancelActiveChatTurn:key=>events.push("cancel:" + key)
  });
  reports.recoverAcpClients("owner", {});
  assert.deepEqual([...pending.keys()], [keys[1]]);
  assert.deepEqual(events, isApi ? ["cancel:" + keys[0], keys[0]] : [keys[0],"close"]);
});

test("only named, explicitly addressed or direct free-reply group items retain attachments", () => {
  const src = section(gateway, "const isTriggerItem =", "if (trimmedItems.length === 0)");
  const filter = vm.runInNewContext("(items,cfg)=>{const budgets={maxGroupBatchItems:8};\n"+src+"return trimmedItems;}",{
    checkInboundSafety:()=>({blocked:false}), isBlockedUser:id=>id==="blocked",
    matchesBotWakeName:(s,cfg)=>s.includes(cfg.botName)
  });
  const make = (text, senderId = "sender") => ({text, senderId, images:["i"], videos:["v"], audios:["a"]});
  const count = (items, required) => Array.from(filter(items, {botName:"助手",requireMentionInGroup:required}),
    m=>m.images.length + m.videos.length + m.audios.length);
  const ordinary = make("今天的安排"), named = make("助手看一下附件");
  assert.deepEqual(count([ordinary,named],true), [0,3]);
  assert.deepEqual(count([ordinary,ordinary],true), [0,0]);
  assert.deepEqual(count([ordinary,make("再看这个")],false), [0,3]);
  assert.deepEqual(count([named,ordinary],false), [3,0]);
  assert.deepEqual(count([ordinary,make("附件","blocked")],false), [3]);
  assert.deepEqual(count([{...ordinary,mentionedSelf:true},{...ordinary,repliedToBot:true}],true), [3,3]);
});

test("strict follow-ups require the latest speaker, including after 45 seconds", async () => {
  const src = read("sidecars/gateway/lib/chime-engine.mjs").replace(/^import .*;$/gm, "").replace(/^export /gm,"");
  const create = vm.runInNewContext(src + "\ncreateGroupChimeEngine", {
    DEFAULT_CHIME_KEYWORDS:[], matchesBotWakeName:()=>false, embedLocalText:null
  });
  let time = 100000;
  const engine = create({nowFn:()=>time});
  const cfg = {groupChimeOverrides:{demo:{followUpSameSpeakerOnly:true}}};
  const speaker = {senderId:"first",text:"明天晚上还是七点出发吗"};
  const other = {senderId:"second",text:"那你觉得呢"};
  const check = async items => (await engine.evaluateFollowUpSemantic("demo",items,cfg)).allow;
  assert.equal(await check([other]),false);
  engine.recordBotGroupSpoke("demo", {addressedUserIds:["first"],replyText:"明天早点出发",cfg});
  time += 46000;
  assert.equal(await check([speaker]),true);
  assert.equal(await check([other]),false);
  assert.equal(await check([speaker,other]),false);
});

test("local expiry pruning runs without model compression or an extra Wiki call", async () => {
  const cfg = {assocEnabled:false, memoryCompressEnabled:false, memoryDistillEnabled:false};
  let calls = 0, workers = 0;
  const create = factory("tasks", "createScheduledTasks", {
    loadConfig:()=>cfg, syncPendingMemoryEmbeddings:async()=>({}),
    runMemoryMaintenanceCycle:async (_,opts)=>{
      assert.equal(opts.customAbstractFn, null); calls++;
      return {ran:true,pruned:1,compressed:0,merged:0};
    }
  });
  const tasks = create({getLastDistillTickAt:()=>0, setLastDistillTickAt(){}, log(){},
    isAcpBackend:()=>true, getAcpClient(){workers++;}});
  await tasks.checkMemoryDistillTick();
  assert.equal(calls, 1);
  assert.equal(workers, 0);
});

test("style and persona jobs select the background backend", async () => {
  const jobs = [], sessions = [], selections = [];
  const cfg={paused:false,dryRun:false};
  const checks=[];
  let version=1;
  const run = async (_,opts)=>opts.customSummarizeFn("样本", "摘要");
  const create = factory("tasks", "createScheduledTasks", {
    getForgetVersion:()=>version, loadConfig:()=>cfg,
    runMimicStyleEvolution:run, runPersonaCardEvolution:run,
    isOpenAiBackend:()=>isApi, resolveFastModelId:()=>"fast", resolveModelId:()=>"model",
    getCatWorkspaceDir:()=>"sandbox", process:{cwd:()=>"sandbox"}, isTransientUpstreamReply:()=>false,
    backgroundPrompt:async (client,id,text,opts)=>{
      assert.equal(id,null);
      await client.createSession(opts.sessionOptions);
      assert.equal(opts.isAborted(),false);
      checks.push(opts.isAborted);
      jobs.push(opts.source);
      return {text:"好"};
    }
  });
  const tasks = create({isAcpBackend:()=>true,log(){},getAcpClient:opts=>{
    selections.push(opts);
    return {createSession:async opts=>{ sessions.push(opts); return "session"; }};
  }});
  await tasks.runMimicEvolveNow(cfg);
  await tasks.runMimicCardEvolveNow(cfg);
  assert.deepEqual(jobs, ["mimic_evolve","mimic_card_evolve"]);
  version++;
  assert.ok(checks.every(aborted=>aborted()));
  assert.equal(sessions.length,2);
  assert.ok(sessions.every(req=>req.isBackground===true && req.mcpServers.length===0));
  assert.ok((isApi ? sessions : selections).every(req=>req.isBackground === true));
});

test("the group list treats labels and IDs as text, not HTML", () => {
  const panel = read("app/panel.html");
  const name = "甲 & 乙 <开发群>";
  let rendered;
  const fields = new Map();
  const row = {querySelector(k) {
    if (!fields.has(k)) fields.set(k, {dataset:{},addEventListener(){}});
    return fields.get(k);
  }};
  const box = {appendChild(node) {rendered = node;}};
  const env = {
    $:id=>id==="groupListBox" ? box : {}, document:{createElement:()=>row},
    cachedGroups:[{group_id:"id",group_name:name,member_count:2}],selectedWhitelist:new Set(["id"])
  };
  vm.runInNewContext(section(panel, "function renderGroupList()", "$('refreshGroupsBtn')")+"renderGroupList()", env);
  assert.ok(!rendered.innerHTML.includes(name));
  assert.equal(fields.get(".group-label").textContent, name);
  assert.equal(fields.get("input").dataset.gid, "id");
  assert.equal(fields.get("input").checked, true);
  const server = read("app/web-panel.mjs");
  assert.match(server, /Content-Security-Policy.*nonce-/);
  assert.match(server, /randomBytes\(18\)/);
});

test("midnight survives a save and failed saves stop before success", async () => {
  const panel = read("app/panel.html");
  const env = {
    $:id=>({value:id}), window:{addEventListener(){}},
    app:{callServerTool:async req=>req.arguments}
  };
  vm.runInNewContext(section(panel, "function parseToolResult(", "let statusSequence"),env);
  assert.equal(env.quietHour("0",23),0);
  assert.equal(env.quietHour("",23),23);
  assert.throws(()=>env.quietHour("24",8));
  for (const argument of [
    {structuredContent:{ok:false,error:"失败"}},
    {isError:true,content:[{type:"text",text:"失败"}]},
    {structuredContent:{ok:true,memory:{blocked:true}}},
    {content:[{type:"text",text:"没有确认"}]}, {}
  ]) await assert.rejects(env.callTool("qq_config_update", argument));
  assert.equal((await env.callTool("qq_config_update",{structuredContent:{ok:true}})).ok,true);
});

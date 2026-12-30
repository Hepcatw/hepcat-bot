import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { checkInboundSafety } from "../shared/safety-guard.mjs";

// Only evaluate individual functions. No bridge process, network, gateway,
// live settings, real credentials or application database are required.
const read = rel => readFileSync(new URL("../" + rel, import.meta.url), "utf8").replace(/\r\n/g,"\n");
const panel = read("app/panel.html"), web = read("app/web-panel.mjs");
const guard = read("hooks/guard-hook.mjs"), mcp = read("mcp/server.mjs");
function section(text, from, until) {
  const a = text.indexOf(from), b = text.indexOf(until, a + from.length);
  assert.ok(a >= 0 && b > a, from);
  return text.slice(a,b);
}
function evaluate(src, context) {
  return vm.runInNewContext(src, context, {timeout:1500, contextCodeGeneration:{strings:false,wasm:false}});
}

test("ordinary copy commands, filenames, identifiers and networking terms pass", () => {
  for (const value of ["cp package.json /tmp/", "cp -v id", "cp /video/a.mp4", "cp ./tgz",
      "cp_link", "TCP packet", "ACP link", "MCP package", "GCP video"]) {
    assert.equal(checkInboundSafety(value).blocked, false, value);
  }
});

test("read roots use native case rules and shared media temp directory", () => {
  const fn = section(guard, "function readPathKey", "const WORKSPACE_DIR_NORM");
  const linux = evaluate(fn + "\nreadPathKey", {path:path.posix,process:{platform:"linux"}});
  const windows = evaluate(fn + "\nreadPathKey", {path:path.win32,process:{platform:"win32"}});
  assert.equal(linux("/tmp/Example Media"), "/tmp/Example Media");
  assert.equal(windows("C:\\Example Media"), windows("c:\\example media"));
  assert.match(guard, /TEMP_MEDIA_DIR_NORM = readPathKey\(path\.join\(botTempDir\(\)/);
});

test("read-only tool policy is shared by direct and wrapped list calls", () => {
  const src = section(guard,"const CHAT_READONLY_TOOLS","const BLOCKED_QQ_TOOLS")
    + section(guard, "function extractShortToolName", "function normalizePosix")
    + section(guard, "function readOnlyChatCall", "function checkAntiBrickGuard")
    + section(guard, "function isAllowedInRestrictedSession", "  // Record once");
  const end = src.lastIndexOf("return false;");
  const sandbox = {};
  evaluate(src.slice(0,end) + "return false;\n}", sandbox);
  for(const name of ["qq_chat_history","qq_memory_search","qq_profile_get"]) {
    assert.equal(sandbox.isAllowedInRestrictedSession(name, {action:"list"}),false);
    assert.equal(sandbox.isAllowedInRestrictedSession("mcp_hepcat-chat_"+name, {}),false);
    assert.equal(sandbox.isAllowedInRestrictedSession("call_mcp_tool",
      { ServerName:"hepcat-chat", ToolName:name, Arguments:{action:"list"} }),false);
    assert.equal(sandbox.readOnlyChatCall(name,{action:"unknown"},"hepcat-chat"),false);
  }
  assert.equal(sandbox.isAllowedInRestrictedSession("mcp_hepcat-chat_qq_sticker_list",{}),true);
  assert.equal(sandbox.isAllowedInRestrictedSession("mcp__hepcat-bot_chat__qq_sticker_list",{}),true);
  assert.equal(sandbox.isAllowedInRestrictedSession("mcp__hepcat__qq_sticker_list",{}),false);
  assert.match(guard, /return checkAntiBrickGuard\(inner,/);
});

function serverContext(mode, config={}, authenticated=false) {
  const stub = {
    paused:false,dryRun:true,allowedGroups:["100010"],ownerQQ:"100020",groupAdminEnabled:true,
    accounts:{synthetic:{privateOnly:"omit"}},privateOnly:"omit",...config,
  };
  const sandbox = {
    process:{argv:[],env:{HEPCAT_MCP_MODE:mode,HEPCAT_WEB_TOKEN:authenticated ? "synthetic" : ""}},
    loadConfig:()=>stub, saveConfig:value=>Object.assign(stub,value),
    getRecentChatLog:()=>[], normalizeGroupChimeOverrides:() => ({}),
  };
  const src = section(mcp,"const IS_CHAT_READONLY_MODE", "const SERVER_INFO")
    + section(mcp, "function checkTargetAllowed", "async function sendSegmentsToTarget")
    + section(mcp, "async function handleToolCall", "function callGatewayIpc");
  evaluate(src, sandbox);
  return sandbox;
}

test("configuration update returns only public boolean values, no account data", async () => {
  const ctx = serverContext("panel");
  const result = await ctx.handleToolCall("qq_config_update", {paused:true});
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    ok:true, updated:{paused:true,dryRun:true,proactiveEnabled:false}
  });
});

test("MCP permission checks use the management channel, target, pause and dry run",async () => {
  const ctx = serverContext("panel");
  const approved = {userId:"100020",groupId:"100010"};
  assert.equal((await ctx.handleToolCall("qq_poke",approved)).dryRun,true);
  assert.equal((await ctx.handleToolCall("qq_poke",{userId:"100020"})).dryRun,true);
  assert.equal(ctx.checkTargetAllowed(ctx.loadConfig(),"group","100011").ok,false);
  const action = {...approved,action:"card",value:"sample"};
  assert.equal((await ctx.handleToolCall("qq_group_admin",action)).blocked,true);
  const unverified = serverContext("authenticated-panel");
  assert.equal((await unverified.handleToolCall("qq_group_admin",action)).blocked,true);
  const owner = serverContext("authenticated-panel",{},true);
  assert.equal((await owner.handleToolCall("qq_group_admin",action)).dryRun,true);
  const paused = serverContext("authenticated-panel",{paused:true},true);
  assert.equal((await paused.handleToolCall("qq_group_admin",action)).blocked,true);
  assert.equal((await paused.handleToolCall("qq_poke",approved)).blocked,true);
  const chat = serverContext("chat");
  await assert.rejects(chat.handleToolCall("qq_chat_history",{action:"list",includeAvatars:false}),/not permitted/);
  const history = await owner.handleToolCall("qq_chat_history",{action:"list",includeAvatars:false});
  assert.equal(history.ok,true);
  assert.equal(history.count,0);
  assert.match(web, /WEB_TOKEN \? "authenticated-panel" : "panel"/);
  assert.match(web, /if \(!isSameOriginRequest\(req\) \|\| !isAuthorizedRequest\(req\)\)/);
});

test("shutdown is idempotent and targets only the panel's own synthetic child", () => {
  const timers = [];
  const bridge = evaluate(section(web, "class McpBridge", "const bridge = new McpBridge") + "\nnew McpBridge()", {
    setTimeout(fn) { const t = {fn, unref(){}}; timers.push(t); return t; }, clearTimeout(t) { t.cancelled = true; },
  });
  let ended = 0, rejected = 0;
  const child = Object.assign(new EventEmitter(), {stdin:{end(){ended++;}}, kill(){assert.fail("should already have exited");}});
  bridge.proc = child;
  bridge.pending.set(1,{timer:{},reject(){rejected++;}});
  bridge.close();
  bridge.close();
  assert.equal(ended,1);
  assert.equal(rejected,1);
  assert.equal(bridge.pending.size,0);
  child.emit("exit");
  assert.ok(timers.every(t=>t.cancelled));
  assert.match(web,/process\.once\("SIGTERM", stopPanel\)/);
  assert.match(mcp,/process\.once\("SIGTERM", finishMcp\)/);
});

test("request parser handles a local parser exception with 400", () => {
  const src = section(web, "  let url;\n  try {\n    url = new URL(req.url", '  if (req.method === "GET"');
  let status, body;
  evaluate("(function(){\n" + src + "\n})()", {
    URL:class {constructor(){throw Error("synthetic parser error");}},
    req:{url:"/"},res:{writeHead(value){status=value;},end(value){body=value;}},
  });
  assert.equal(status,400);
  assert.equal(body,"Bad Request");
});

test("group display uses fetched group list and status metadata", () => {
  const ctx = {cachedGroups:[],state:{groupMeta:{demo:{name:"Example"}}}};
  evaluate(section(panel,"function getGroupLabelForId", "function collectGroupChimeOverrides"),ctx);
  assert.equal(ctx.getGroupLabelForId("demo"),"Example");
  ctx.cachedGroups.push({group_id:"demo",group_name:"Fresh"});
  assert.equal(ctx.getGroupLabelForId("demo"),"Fresh");
  assert.equal(ctx.getGroupLabelForId("missing"),"");
});

const quickSettings = {
  topMasterToggle:"paused", swDryRun:"dryRun", swProactive:"proactiveEnabled",
};

function toggleFixture() {
  const elements = Object.fromEntries(Object.keys(quickSettings).map(id=>[id,{
    checked:id==="topMasterToggle",disabled:false,
    addEventListener(evt, fn){this[evt]=fn;},
  }]));
  const messages=[];
  const ctx={
    $:id=>elements[id], state:{config:{paused:false,dryRun:false,proactiveEnabled:false}},
    callTool:async()=>{throw Error("synthetic save error");},
    refreshStatus:async()=>{throw Error("synthetic refresh error");},
    toast:(msg,err)=>messages.push({msg,err}),
  };
  evaluate(section(panel,"function bindQuickSetting","$('memQuery').addEventListener"),ctx);
  return {elements,ctx,messages};
}

test("each quick setting has one live switch and rolls back after a failed save",async () => {
  assert.doesNotMatch(panel, /id="(?:swMaster|pillPaused|pillDryRun)"/);
  const {elements,ctx,messages} = toggleFixture();
  for (const [id,key] of Object.entries(quickSettings)) {
    assert.equal(panel.split('id="'+id+'"').length,2,id);
    const el = elements[id], original = el.checked;
    el.checked = !original;
    await el.change();
    assert.equal(el.checked,original,id);
    assert.equal(ctx.state.config[key],false,key);
    assert.deepEqual(messages.pop(),{msg:"synthetic save error",err:true});
    assert.ok(Object.values(elements).every(x=>!x.disabled));
  }
});

test("a confirmed save survives refresh failure in both switch directions",async () => {
  const {elements,ctx,messages} = toggleFixture();
  const requests=[];
  ctx.callTool = async (name,next)=>{
    requests.push([name,{...next}]);
    return {ok:true,updated:next};
  };
  for (const [id,key] of Object.entries(quickSettings)) {
    const el=elements[id];
    for (const value of [true,false]) {
      const checked=key==="paused" ? !value : value;
      el.checked=checked;
      await el.change();
      assert.deepEqual(requests.pop(),["qq_config_update",{[key]:value}]);
      assert.equal(el.checked,checked,id);
      assert.equal(ctx.state.config[key],value,key);
      assert.equal(el.disabled,false,id);
      assert.match(messages.pop().msg,/已保存/);
    }
  }
  assert.equal(requests.length,0);
});

test("each quick switch blocks duplicate changes until save and refresh settle",async () => {
  for (const [id,key] of Object.entries(quickSettings)) {
    const {elements,ctx}=toggleFixture();
    const el=elements[id], save=Promise.withResolvers(), refresh=Promise.withResolvers();
    let calls=0, reads=0;
    ctx.callTool=()=>{calls++; return save.promise;};
    ctx.refreshStatus=()=>{reads++; return refresh.promise;};
    el.checked=!el.checked;
    const first=el.change();
    assert.equal(el.disabled,true,id);
    const duringSave=el.change();
    assert.equal(calls,1,id);
    assert.equal(reads,0,id);
    save.resolve({ok:true,updated:{[key]:true}});
    // Let promises cross the VM boundary before checking the pending refresh.
    await new Promise(setImmediate);
    assert.equal(reads,1,id);
    assert.equal(el.disabled,true,id);
    const duringRefresh=el.change();
    assert.equal(calls,1,id);
    refresh.resolve();
    await Promise.all([first,duringSave,duringRefresh]);
    assert.equal(calls,1,id);
    assert.equal(reads,1,id);
    assert.equal(el.disabled,false,id);
    assert.equal(ctx.state.config[key],true,key);
    ctx.callTool=async (_,next)=>{calls++; return {ok:true,updated:next};};
    el.checked=!el.checked;
    await el.change();
    assert.equal(calls,2,id);
    assert.equal(ctx.state.config[key],false,key);
  }
});

test("persona edit preserves draft and retries only the failed step",async () => {
  let click;
  const calls = [];
  const ctx = {
    ta:{value:"new"}, textDiv:{textContent:"initial"}, m:{id:1,tier:2},
    tierSel:{value:"3"}, sv:{addEventListener(_,f){click=f;}}, cn:{},
    pwSelectedQQ:"synthetic",pwEditing:true,pwDetailData:null,toast(){},
    loadPwDetail:async()=>{}, callTool:async(name)=>{
      calls.push(name);
      if (calls.length===1 || calls.length===3) throw Error("synthetic failure");
      return {ok:true};
    },
  };
  evaluate(section(panel,"sv.addEventListener('click', async () => {","ctrl.appendChild(tierSel)"),ctx);
  await click();
  assert.equal(ctx.ta.value,"new");
  assert.equal(ctx.sv.disabled,false);
  assert.equal(ctx.textDiv.textContent,"initial");
  await click();
  assert.equal(ctx.sv.disabled,false);
  assert.equal(ctx.textDiv.textContent,"new");
  assert.equal(ctx.m.tier,2);
  await click();
  assert.equal(ctx.m.tier,3);
  assert.deepEqual(calls,["qq_memory_update","qq_memory_update","qq_memory_promote","qq_memory_promote"]);
  assert.ok([ctx.ta,ctx.cn,ctx.tierSel,ctx.sv].every(el=>!el.disabled));
});

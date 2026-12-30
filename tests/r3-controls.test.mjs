import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Extract the actual view functions without running the app, creating a
// session, loading user data, or sending requests to a service.
const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const guard = read("hooks/guard-hook.mjs");
const panel = read("app/panel.html");
function section(src, from, to) {
  const start = src.indexOf(from);
  const stop = src.indexOf(to, start + from.length);
  assert.ok(start >= 0 && stop > start, from);
  return src.slice(start, stop);
}
function evaluate(src, ctx) {
  return vm.runInNewContext(src, ctx, {timeout:1000, contextCodeGeneration:{strings:false, wasm:false}});
}

test("the same three read-only methods stay owner-only with both MCP loading styles", () => {
  const ctx = {
    process:{cwd:()=>"/synthetic"},
    readSessionMap:filename => filename === "owner-sessions.json"
      ? {owner:Date.now(), overlap:Date.now(), expired:1}
      : {restricted:true, overlap:true},
  };
  const code = section(guard,"const CHAT_READONLY_TOOLS", "function respond")
    + section(guard,"function isOwnerConversation","let convId =")
    + "function decide(convId, toolName, toolArgs) { try {\n"
    + section(guard,"// Check restricted scope FIRST", "} catch {\n  respond({ decision: \"deny\", reason: \"Could not validate")
      .replaceAll("respond(", "return (")
    + "} catch { return {decision:'deny'}; } }";
  evaluate(code,ctx);
  for (const method of ["batch_search","read_slices","quick_outline"]) {
    const eager = "mcp_agy-fast_fast_" + method;
    const decide = (scope,tool,args) => ctx.decide(scope,tool,args).decision;
    assert.equal(decide("owner",eager,{}),"allow");
    for (const ToolName of [method,"fast_"+method,eager]) {
      const args = {ServerName:"agy-fast", ToolName, Arguments:{}};
      assert.equal(decide("owner","call_mcp_tool",args),"allow");
      assert.equal(decide("owner","call_mcp_tool",{server_name:"agy-fast",tool_name:ToolName,arguments:"{}"}),"allow");
      assert.equal(decide("owner","call_mcp_tool",{...args,ServerName:"other"}),"deny");
      for (const who of ["restricted","overlap","unknown","expired"]) {
        assert.equal(decide(who,"call_mcp_tool",args),"deny");
        assert.equal(decide(who,eager,{}),"deny");
      }
    }
  }
  for (const ToolName of ["unknown","fast_apply_edits","fast_run_checks"]) {
    const out = ctx.decide("owner","call_mcp_tool",{ServerName:"agy-fast",ToolName,Arguments:{}});
    assert.equal(out.decision,"deny");
  }
  assert.equal(ctx.decide("restricted","call_mcp_tool",
    {ServerName:"hepcat-chat",ToolName:"qq_chat_history",Arguments:{action:"list"}}).decision,"deny");
  assert.equal(ctx.decide("restricted","call_mcp_tool",
    {ServerName:"hepcat-chat",ToolName:"qq_sticker_list",Arguments:{}}).decision,"allow");
  assert.equal(ctx.decide("restricted","call_mcp_tool",
    {ServerName:"hepcat",ToolName:"qq_sticker_list",Arguments:{}}).decision,"deny");
});

function element(label = "") {
  let text = label, html = "";
  const children = [];
  const node = {
    children, disabled:false, style:{},
    set innerHTML(v) {html=v; text="";children.length=0;}, get innerHTML(){return html;},
    set textContent(v) {text=String(v);html="";children.length=0;}, get textContent(){return text;},
    addEventListener(name,fn){this[name]=fn;},
    appendChild(child){children.push(child);child.remove=()=>children.splice(children.indexOf(child),1);},
    querySelector(sel){return children.find(c=>c.className?.split(" ").includes(sel.slice(1)));},
  };
  let hidden = true;
  node.classList = {contains:()=>hidden,toggle:(_,v)=>{hidden=v;}};
  return node;
}

function view(source, vars = {}) {
  const timers = new Set();
  const elements = {};
  const ctx = {
    $:id=>elements[id], elements, timers, state:null, toast(){}, PanelToolError:Error,
    document:{createElement:()=>element()},
    setTimeout(fn, ms){assert.equal(ms,35000); timers.add(fn); return fn;},
    clearTimeout(fn){timers.delete(fn);},
    callTool:async()=>{throw Error("read failed");},
    ...vars,
  };
  evaluate(section(panel, "async function readPanelTool", "function needsDetailedStatus") + source,ctx);
  return ctx;
}

test("the full panel compiles and client timeouts are limited to read-only loads", () => {
  const module = section(panel,"<script type=\"module\">","</script>").split("from 'ext-apps-inline';")[1];
  assert.ok(module);
  new vm.Script(module);
  const timed = [...panel.matchAll(/await readPanelTool\('(\w+)'/g)].map(m=>m[1]);
  assert.deepEqual(timed.sort(), ["qq_chat_history","qq_get_status","qq_memory_related",
    "qq_persona_wall_notes","qq_persona_wall_overview","qq_persona_wall_person","qq_sticker_list","qq_token_usage"]);
  assert.doesNotMatch(panel, /qq_memory_list|memListContainer|loadMemoryList\(/);
  assert.match(panel, /id="memGroups"/);
  assert.match(panel, /renderGroupedMemories\(data\.memories/);
  assert.match(panel,/await callTool\('qq_chat_history', \{ action: 'clear'/);
  assert.match(panel,/await callTool\('qq_token_usage', \{ action: 'clear'/);
});

test("history clears previous messages, recovers from failure and ignores late results",async()=>{
  const ctx = view(section(panel,"async function loadSessionHistory","$('sessRefreshBtn')"),
    {currentSessKey:""});
  const box = ctx.elements.sessMessages = element("previous messages");
  const first = ctx.loadSessionHistory("first");
  assert.doesNotMatch(box.textContent,/previous/);
  await first;
  assert.match(box.textContent,/加载失败/);
  const pending = Promise.withResolvers();
  ctx.callTool = (_,args)=>args.chatKey==="older" ? pending.promise : {ok:true,messages:[]};
  const older=ctx.loadSessionHistory("older");
  await ctx.loadSessionHistory("latest");
  pending.reject(Error("old"));
  await older;
  assert.match(box.innerHTML,/暂无/);
  assert.equal(ctx.timers.size,0);
});

test("token timeout clears stale statistics and refresh ignores late data",async()=>{
  const ctx = view(section(panel,"function fmtTok(","$('tokRefreshBtn')"));
  const el=ctx.elements;
  el.tokTotal=element("999"); el.tokTotalSub=element();
  el.tokKpiGrid={querySelectorAll:()=>[el.tokTotal,el.tokTotalSub]};
  el.tokChatList=element("previous");
  const late=Promise.withResolvers();
  ctx.callTool=()=>late.promise;
  const first=ctx.loadTokenUsage();
  for (const timeout of ctx.timers) timeout();
  await first;
  assert.match(el.tokTotalSub.textContent,/加载失败/);
  assert.equal(el.tokTotal.textContent,"--");
  assert.doesNotMatch(el.tokChatList.textContent,/previous/);
  const pending=Promise.withResolvers();
  ctx.callTool=()=>pending.promise;
  const older=ctx.loadTokenUsage();
  ctx.callTool=async()=>({ok:true,summary:{totalTokens:12}});
  await ctx.loadTokenUsage();
  pending.resolve({ok:true,summary:{totalTokens:30}});
  late.resolve({ok:true,summary:{totalTokens:99}});
  await older;
  assert.equal(el.tokTotal.textContent,"12");
  assert.equal(ctx.timers.size,0);
});

test("sticker preview and pagination errors preserve the page and allow retry",async()=>{
  const ctx = view(section(panel,"let stickerOffset = 0;","function renderStolenTags"));
  const grid = ctx.elements.stickerGrid=element();
  await ctx.renderStickers();
  assert.match(grid.textContent,/加载失败/);
  const offsets=[];
  ctx.callTool=async(_,args)=>{
    offsets.push(args.offset);
    if(offsets.length===2) throw Error("retry");
    return {ok:true,stickers:[{name:"sample"}],hasMore:!args.offset,nextOffset:1};
  };
  await ctx.renderStickers();
  assert.equal(grid.children.length,2);
  const more=grid.querySelector(".sticker-load-more");
  await more.click();
  assert.equal(more.disabled,false);
  assert.match(more.textContent,/重试/);
  assert.equal(grid.children.length,2);
  await more.click();
  assert.deepEqual(offsets,[0,1,1]);
  assert.equal(grid.children.length,2);
  assert.equal(grid.querySelector(".sticker-load-more"),undefined);
});

test("failed related memories can be retried immediately without caching the failure",async()=>{
  const ctx = view(section(panel,"let relatedSequence =", "relWrap.appendChild(relBtn)"),
    {pwDetailData:{},m:{id:1},relBtn:element(),relBody:element(),pwRelatedCache:new Map(),
      renderRelItems:(el,items)=>{el.textContent=items.join(" ");}});
  await ctx.relBtn.click();
  assert.match(ctx.relBtn.textContent,/重试/);
  assert.match(ctx.relBody.textContent,/失败/);
  assert.equal(ctx.pwRelatedCache.size,0);
  ctx.callTool=async()=>({ok:true,list:["synthetic"]});
  await ctx.relBtn.click();
  assert.equal(ctx.relBody.textContent,"synthetic");
  assert.equal(ctx.pwRelatedCache.size,1);
});

test("loading more restores label on failure and cannot add notes to another person",async()=>{
  const d={notes:[1]}, p={qq:"sample"};
  const ctx=view(section(panel, "moreBtn.addEventListener('click', async () => {", "moreWrap.appendChild(moreBtn)"),
    {moreBtn:element("more"),d,p,notes:d.notes,pwDetailData:d,pwSelectedQQ:p.qq,renderPwDetail(){}});
  await ctx.moreBtn.click();
  assert.equal(ctx.moreBtn.disabled,false);
  assert.equal(ctx.moreBtn.textContent,"more");
  const pending=Promise.withResolvers();
  ctx.callTool=()=>pending.promise;
  const loading=ctx.moreBtn.click();
  ctx.pwDetailData={notes:[2]};
  ctx.pwSelectedQQ="another";
  pending.resolve({ok:true,list:[3]});
  await loading;
  assert.deepEqual(ctx.pwDetailData.notes,[2]);
  assert.equal(ctx.moreBtn.disabled,false);
  assert.equal(ctx.moreBtn.textContent,"more");
});

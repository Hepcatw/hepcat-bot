import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { checkAntiBrickGuard } from "../hooks/guard-hook.mjs";

// No MCP process, real command, edit or account is used. The fake policy
// marks a normal string and a note as unavailable to observe every check.
const source = readFileSync(new URL("../hooks/guard-hook.mjs", import.meta.url), "utf8").replace(/\r\n/g,"\n");
const edit = {path:"notes.txt",create:"sample"};
const checks = {commands:["sample test"]};
function section(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}
function harness() {
  const calls = [], files = [];
  const ctx = {
    path:path.posix, process:{cwd:()=>"/hook"}, os:{homedir:()=>"/sandbox"},
    readSessionMap:key => key === "owner-sessions.json"
      ? {owner:Date.now(),overlap:Date.now(),expired:1} : {overlap:true,group:true},
  };
  const snippet = section("const CHAT_READONLY_TOOLS","function respond")
    + section("function isOwnerConversation","let convId =")
    + "function decide(payload) {let convId,toolName,toolArgs; try {\n"
    + section("convId = payload?.conversationId", "} catch {\n  respond({ decision: \"deny\", reason: \"Could not validate")
        .replaceAll("respond(", "return (")
    + "} catch { return {decision:'deny'}; } }";
  vm.runInNewContext(snippet, ctx, {timeout:1000, contextCodeGeneration:{strings:false,wasm:false}});
  ctx.checkCommandAntiBrick = cmd => {
    calls.push(cmd);
    return cmd === "reserved check" ? "synthetic policy denial" : "";
  };
  ctx.isProtectedWritePath = (p,cwd) => {
    const file = path.posix.resolve(cwd,p);
    files.push(file);
    return ["/work/reserved.txt","/work/reserved-dir"].includes(file) ? "synthetic" : "";
  };
  return {
    calls, files,
    decide:(name,args,conversationId="owner")=>ctx.decide({conversationId,toolCall:{name,args},cwd:"/work"}).decision,
    guard:ctx.checkAntiBrickGuard,
  };
}

test("import exposes the reusable policy without initiating the CLI", async()=>{
  const before = process.stdin.listenerCount("data");
  const again = await import("../hooks/guard-hook.mjs?as-module");
  assert.equal(process.stdin.listenerCount("data"),before);
  assert.equal(typeof again.checkAntiBrickGuard,"function");
  assert.equal(checkAntiBrickGuard("apply_edits", {edits:[edit],verify:{command:"sample test"}}, true),"");
  assert.equal(checkAntiBrickGuard("run_checks", JSON.stringify(checks), true),"");
  assert.ok(checkAntiBrickGuard("run_checks", checks));
  assert.ok(checkAntiBrickGuard("apply_edits", {edits:[]}, true));
  assert.ok(checkAntiBrickGuard("run_checks", {commands:"unreadable"}, true));
});

test("five tools require an authenticated owner with direct or lazy dispatch",()=>{
  const {decide}=harness();
  for(const [method,args] of Object.entries({
    batch_search:{queries:[]},quick_outline:{paths:["sample.txt"]},read_slices:{outlines:["sample.txt"]},
    apply_edits:{edits:[edit]},run_checks:checks,
  })) {
    for(const prefix of ["","fast_","mcp_agy-fast_","mcp_agy-fast_fast_"]) {
      const name=prefix+method;
      const lazy={ServerName:"agy-fast",ToolName:name,Arguments:JSON.stringify(args)};
      assert.equal(decide(name,JSON.stringify(args)),"allow");
      assert.equal(decide("call_mcp_tool",lazy),"allow");
      assert.equal(decide("call_mcp_tool",{...lazy,ServerName:"other"}),"deny");
      for (const role of ["group","unknown","expired","overlap"]) {
        assert.equal(decide(name,args,role),"deny");
        assert.equal(decide("call_mcp_tool",lazy,role),"deny");
      }
    }
  }
  assert.equal(decide("mcp_agy-fast_unknown",{}),"deny");
  assert.equal(decide("call_mcp_tool",{ServerName:"agy-fast",ToolName:"unknown"}),"deny");
});

test("every command is checked across JSON arrays, raw strings, objects and serialized command specs",()=>{
  const {calls,files,decide}=harness();
  const commands = [
    "sample one", {command:"sample two",cwd:"subfolder"},
    JSON.stringify({name:"demo",command:"reserved check"}),
  ];
  const args={commands:JSON.stringify(commands)};
  assert.equal(decide("mcp_agy-fast_run_checks",args),"deny");
  assert.deepEqual(calls,["sample one","sample two","reserved check"]);
  assert.ok(files.includes("/work/subfolder"));
  calls.length=0;
  assert.equal(decide("call_mcp_tool",{serverName:"agy-fast",toolName:"fast_run_checks",
    toolArguments:JSON.stringify(args)}),"deny");
  assert.deepEqual(calls,["sample one","sample two","reserved check"]);
  assert.equal(decide("run_checks",{commands:[{command:"sample",cwd:"reserved-dir"}]}),"deny");
});

test("the MCP and hook resolve relative cwd against the session root, not the Node process",()=>{
  const {guard,decide,files}=harness();
  const args={cwd:"project",edits:[edit],verify:{command:"sample",cwd:"tests"}};
  assert.equal(guard("apply_edits",args,true,"/work"),"");
  assert.ok(files.includes("/work/project/notes.txt"));
  assert.ok(files.includes("/work/project/tests"));
  files.length=0;
  assert.equal(decide("call_mcp_tool",{ServerName:"agy-fast",ToolName:"apply_edits",Arguments:args}),"allow");
  assert.ok(files.includes("/work/project/notes.txt"));
  assert.ok(files.includes("/work/project/tests"));
  assert.equal(decide("run_checks",{...checks,cwd:0}),"deny");
});

test("file batches check the effective path and nested verification command",()=>{
  const {calls,files,decide}=harness();
  for (const verify of ["reserved check",{command:"reserved check",cwd:"tests"}]) {
    const args={edits:JSON.stringify([edit]),verify};
    assert.equal(decide("mcp_agy-fast_apply_edits",args),"deny");
    assert.equal(decide("call_mcp_tool",{server_name:"agy-fast",tool_name:"apply_edits",
      arguments:JSON.stringify(args)}),"deny");
  }
  assert.deepEqual(calls,Array(4).fill("reserved check"));
  assert.ok(files.includes("/work/tests"));
  assert.equal(decide("apply_edits",{edits:[edit],verify:{command:"sample",cwd:"reserved-dir"}}),"deny");
  assert.equal(decide("mcp_agy-fast_fast_apply_edits",{
    edits:JSON.stringify([edit,{...edit,path:"reserved.txt",cwd:"auxiliary"}]),
  }),"deny");
  assert.ok(files.includes("/work/reserved.txt"));
  assert.equal(decide("apply_edits",{cwd:"docs",edits:[edit],verify:{command:"sample",cwd:"tests"}}),"allow");
  assert.ok(files.includes("/work/docs/notes.txt"));
  assert.ok(files.includes("/work/docs/tests"));
});

test("invalid write arguments fail closed without invoking a command",()=>{
  const {calls,guard}=harness();
  for(const commands of [null,1,{},[],[{}],[false],[" "],"{",[JSON.stringify({name:"missing"})],
    [{command:1}],[{command:"sample",cwd:7}],Array(13).fill("sample")]) {
    assert.ok(guard("run_checks",{commands},true));
  }
  for(const edits of ["not an array",null,{},[],[{}],[null],[{path:" "}],[{path:7}],Array(51).fill(edit)]) {
    assert.ok(guard("apply_edits",{edits},true));
  }
  for(const verify of [1,false,[],{}," ","{",JSON.stringify({command:"sample"}),{command:"",cwd:"a"},
    {command:"sample",cwd:{}}]) {
    assert.ok(guard("apply_edits",{edits:[edit],verify},true));
  }
  assert.ok(guard("call_mcp_tool",{ServerName:"agy-fast",ToolName:"run_checks",Arguments:"invalid"},true));
  assert.deepEqual(calls,[]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fixture, root } from "./support/sandbox.mjs";

const api = path.join(root,"tools","agy-fast-work.mjs");
const known = ["apply_edits","batch_search","quick_outline","read_slices","run_checks"];
const record = p => fs.readFileSync(p,"utf8");

test("the guarded agy-fast 0.4.1 service works offline in an isolated project", {timeout:40000}, async t=>{
  const {base,env}=fixture(t);
  const cwd=path.join(base,"project with spaces");
  fs.mkdirSync(cwd);
  const file=path.join(cwd,"math.js");
  const content="function projectSum(a,b) {\n  return a - b;\n}\nmodule.exports = projectSum;\n";
  fs.writeFileSync(file,content);
  fs.writeFileSync(path.join(cwd,"verify.cjs"),
    'const sum=require("./math.js");\nrequire("node:assert/strict").equal(sum(4,2),6);\n'+
    'if (process.env.HEPCAT_TEST_CREDENTIAL) throw Error("inherited gateway secret");\n'+
    'require("node:fs").writeFileSync("verified.txt","passed");\n');
  fs.writeFileSync(path.join(cwd,"check.cjs"),'require("node:fs").writeFileSync("checked.txt","passed");\n');
  const child=spawn(process.execPath,[api],{cwd,env:{...env,HEPCAT_TEST_CREDENTIAL:"synthetic"},windowsHide:true});
  const done=once(child,"close");
  t.after(async()=>{
    if (child.exitCode===null && !child.signalCode) child.kill();
    await done;
  });
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  let errors="";
  child.stderr.on("data",b=>{ errors+=String(b).slice(0,300); });
  let seq=0;
  function send(body) { child.stdin.write(JSON.stringify({jsonrpc:"2.0",...body})+"\n"); }
  async function request(method,params) {
    const id=++seq;
    send({id,method,params});
    const {value}=await lines.next();
    assert.ok(value,"service exited unexpectedly "+errors);
    const out=JSON.parse(value);
    assert.equal(out.id,id);
    return out;
  }
  async function tool(name,params) {
    const result=await request("tools/call",{name,arguments:{cwd,...params}});
    assert.ok(!result.error && !result.result?.isError,JSON.stringify(result));
    return result.result.content.map(part=>part.text).join("\n");
  }
  await t.test("stdio initialization exposes exactly the five approved tools",async()=>{
    const init=await request("initialize",{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"test",version:"1.0"}});
    assert.equal(init.result.serverInfo.name,"agy-fast");
    assert.equal(init.result.serverInfo.version,"0.4.1");
    send({method:"notifications/initialized",params:{}});
    const list=await request("tools/list",{});
    assert.deepEqual(list.result.tools.map(x=>x.name).sort(),known);
  });
  await t.test("batch search, outline and selected lines use the requested project",async()=>{
    const results=await tool("batch_search",{queries:[
      {type:"text",pattern:"projectSum",path:"math.js"},
      {type:"text",pattern:"return a",path:"math.js"},
    ]});
    assert.match(results,/projectSum/);
    assert.match(results,/return a/);
    assert.match(await tool("quick_outline",{paths:["math.js"]}),/projectSum/);
    const slice=await tool("read_slices",{slices:[{path:"math.js",ranges:[[2,2]]}]});
    assert.match(slice,/return a - b/);
    assert.doesNotMatch(slice,/module\.exports/);
  });
  const edits=[{path:"math.js",hunks:[{target:"return a - b;",replacement:"return a + b;"}]}];
  await t.test("invalid commands, protected paths and protected nested verification are blocked before editing",async()=>{
    for(const [name,args] of [
      ["unknown",{}],
      ["apply_edits",{edits:[{path:"/system/guard-test-only.js",create:"demo"}],dryRun:true}],
      ["apply_edits",{edits,verify:"node --check /system/guard-test-only.js"}],
      ["run_checks",{commands:[{command:"node check.cjs"},{command:"node --check /system/guard-test-only.js"}]}],
      ["run_checks",{commands:[]}],
    ]) {
      const res=await request("tools/call",{name,arguments:{cwd,...args}});
      assert.equal(res.error?.code,-32602,JSON.stringify(res));
      assert.equal(record(file),content);
      assert.ok(!fs.existsSync(path.join(cwd,"checked.txt")));
    }
  });
  await t.test("edit with verification and independent concurrent checks work inside the fixture",async()=>{
    const out=await tool("apply_edits",{edits,verify:"node verify.cjs"});
    assert.equal(record(file),content.replace("a - b","a + b"),out);
    assert.equal(record(path.join(cwd,"verified.txt")),"passed");
    const checks=await tool("run_checks",{commands:[
      {name:"syntax",command:"node --check math.js"},
      {name:"fixture",command:"node check.cjs"},
    ],concurrency:2});
    assert.equal(record(path.join(cwd,"checked.txt")),"passed",checks);
  });
  child.stdin.end();
  assert.deepEqual(await done,[0,null],errors);
});

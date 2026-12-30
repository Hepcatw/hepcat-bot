import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, root } from "./support/sandbox.mjs";

function run({env}, job) {
  const r = spawnSync(process.execPath, ["tests/support/gateway-fixture.mjs",job], {
    cwd:root, env, encoding:"utf8", windowsHide:true, timeout:20000, maxBuffer:4*1024*1024,
  });
  if (r.error || r.status !== 0) throw r.error || new Error(job+"\n"+r.stderr+"\n"+r.stdout);
  return JSON.parse(r.stdout.trim());
}

test("cold restart restores context and only hot sessions deduplicate", t => {
  const f = fixture(t,{dryRun:false});
  const first = run(f,"first");
  assert.equal(first.turns,1);
  const archive=path.join(f.base,".gemini","antigravity","brain",first.responses[0].session);
  fs.mkdirSync(archive,{recursive:true});
  const marker=path.join(archive,"untouched.txt");
  fs.writeFileSync(marker,"pre-existing work");
  const next = run(f,"restart");
  assert.equal(fs.readFileSync(marker,"utf8"),"pre-existing work");
  assert.notEqual(first.responses[0].session,next.responses[0].session);
  const {text}=next.responses[0];
  assert.match(text,/青桔计划837/);
  assert.match(text,/周五完成419/);
  assert.equal(text.match(/QQ_BRIDGE/g).length,1);
  assert.equal(next.usage.measuredTokens,72);
  assert.equal(next.usage.measuredInputTokens,60);
  assert.equal(next.usage.measuredCachedTokens,24);
  assert.equal(next.usage.cacheHitRate,40);
  const hot = run(fixture(t,{dryRun:false}),"hot");
  assert.equal(hot.turns,2);
  assert.equal(hot.responses[0].session,hot.responses[1].session);
  assert.doesNotMatch(hot.responses[1].text,/青桔计划837|周五完成419/);
  const retry = run(fixture(t,{dryRun:false}),"recovery");
  assert.notEqual(retry.responses[0].session,retry.responses[1].session);
  assert.match(retry.responses[1].text,/青桔计划837/);
  assert.match(retry.responses[1].text,/周五完成419/);
});

test("a correction or opt-out cannot reuse stale ACP history",t=>{
  const c=run(fixture(t,{dryRun:false}),"correct");
  assert.notEqual(c.responses[0].session,c.responses[1].session);
  assert.doesNotMatch(c.responses[1].text,/周四/);
  const n=run(fixture(t,{dryRun:false}),"optout");
  assert.notEqual(n.responses[0].session,n.responses[1].session);
  assert.doesNotMatch(n.responses[1].text,/青桔计划837|周五完成419/);
  assert.equal(n.logs,0);
  const forget=run(fixture(t,{dryRun:false}),"forget-during");
  assert.equal(forget.usage.measuredTokens,36);
  assert.equal(forget.usage.silentTokens,36);
  assert.equal(forget.outgoing.length,0);
  assert.equal(forget.logs,0);
});

test("300 turns, reboots and reconciliation preserve the corrected plan and its history", t => {
  const f=fixture(t,{dryRun:false});
  run(f, "long");
  for(let i=0;i<2;i++){
    if(i===1) {
      const past=run(f,"long-history").responses[0].text;
      assert.match(past,/变更经过.*周六/);
      assert.match(past,/下周日/);
    }
    const {text}=run(f, "long-restart").responses[0];
    assert.match(text,/小桥/);
    assert.match(text,/周日/);
    assert.match(text,/八点/);
    assert.match(text,/东门/);
    assert.doesNotMatch(text,/北门|周六|聊到 10\b/);
    assert.ok((text.match(/中间聊到 /g)||[]).length <= 10);
  }
});

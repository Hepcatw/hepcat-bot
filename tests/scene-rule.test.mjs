import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {isolate,root,bot,peer} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

const rule = "群聊无 @ 时宁缺毋滥，潜水只接最新话题且限一句，礼貌收尾或顺口提及时可仅贴表情，无合适切入点输出 `NO_REPLY`。";

test("ACP sends group-only instructions on the first turn, never in DMs or on ordinary repeated mentions", async t => {
  const {base} = await isolate(t,{workingMemoryTurns:10,maxRecentContextLines:10,firstTurnRecentContextLines:20});
  const {syncCatWorkspace,getCatWorkspaceDir} = await import("../shared/workspace.mjs");
  // Only sync the sandbox. Do not touch an existing legacy rules file.
  assert.ok(getCatWorkspaceDir().startsWith(base+path.sep));
  assert.equal(fs.existsSync(path.join(root,"rules","AGENTS.md")),false);
  const persona = {id:"sample", name:"测试猫",body:"固定人设样本"};
  const {wsDir}=syncCatWorkspace(persona);
  const agent=path.join(wsDir,".agents","agents","hepcat-chat.md");
  const fixed=fs.readFileSync(agent,"utf8");
  const rules=fixed.split("## 核心协议\n").at(-1).trimEnd().split("\n");
  assert.equal(rules.length,3);
  assert.doesNotMatch(fixed,/群聊无 @|潜水只接最新|<react:|@QQ号/);
  assert.match(rules[0],/NO_REPLY/);
  assert.match(rules[1],/<reply:.*<sticker:.*<draw:/);
  assert.match(rules[2],/<mem:级别\|内容>/);
  const build=await makeBridge();
  for (const [key,turnMode,text,scene] of [
    ["private:"+peer,"chat","在吗",""],
    ["group:123456","chat","@"+bot+" 在吗",""],
    ["group:123456","chime_in","今天出门了","潜水插话"],
    ["group:123456","follow_up","谢谢啦","余温接话"],
    ["group:123456","name_mention","测试猫在吗","提及名字"],
  ]) {
    await t.test(key.split(":")[0]+" "+turnMode,async()=>{
      for (const convId of [null,"same-session","same-session"]) {
        const message=await build(key,text,peer,{turnMode,convId,includePersona:!convId,persona});
        const firstGroup = !convId && key.startsWith("group:");
        assert.equal(message.text.split(rule).length-1, Number(firstGroup));
        assert.equal(message.text.includes("<react:"),firstGroup);
        assert.equal(message.text.includes("@QQ号"),firstGroup);
        assert.deepEqual(message.text.match(/\[SCENE: [^\]]+\]/g)||[],scene?["[SCENE: "+scene+"]"]:[]);
      }
      assert.equal(syncCatWorkspace(persona).chatAgentChanged,false);
      assert.equal(fs.readFileSync(agent,"utf8"),fixed);
    });
  }
});

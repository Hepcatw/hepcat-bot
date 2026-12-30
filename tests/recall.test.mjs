import test from "node:test";
import assert from "node:assert/strict";
import { isolate,peer } from "./support/sandbox.mjs";
import { dialogueCases } from "./support/dialogue-cases.mjs";
import { variedCases } from "./support/varied-cases.mjs";
import { recallCases,evaluateRecall } from "./support/recall-cases.mjs";

test("scoped recall across the complete local index",async t=>{
  // The evaluation corpus uses four independent, explicitly enabled rooms.
  const {mem,db}=await isolate(t,{allowedGroups:["123456","234567","987654","823456"]});
  const tests=recallCases(db);
  const results=await evaluateRecall(mem,tests);
  t.diagnostic(JSON.stringify({...results,failures:results.failures.slice(0,5)}));
  assert.equal(results.questions,60);
  assert.equal(results.complete,42);
  assert.equal(results.paraphraseComplete,18);
  assert.equal(results.falsePositives,0);
  assert.equal(results.irrelevant,0);
  const varied=await evaluateRecall(mem,variedCases(db));
  t.diagnostic(JSON.stringify({...varied,failures:varied.failures.slice(0,5)}));
  assert.equal(varied.questions,36);
  assert.equal(varied.complete,24);
  assert.equal(varied.paraphraseComplete,18);
  assert.equal(varied.falsePositives,0);
  assert.equal(varied.irrelevant,0);
  const dialogue=await evaluateRecall(mem,dialogueCases(db));
  t.diagnostic(JSON.stringify({...dialogue,failures:dialogue.failures.slice(0,5)}));
  assert.equal(dialogue.questions,24);
  assert.equal(dialogue.complete,16);
  assert.equal(dialogue.falsePositives,0);
  assert.equal(dialogue.irrelevant,0);
  const group="group:123456",opts={allowedScopes:[group],touch:false,strictMatch:true,participantIds:[peer],whereKey:group};
  const save = (content,extra={})=>mem.saveMemory({content,scope:group,aboutQQ:peer,subject:"飞鱼",...extra});
  const old=save("常驻临安",{saidAt:Date.now()-60000});
  const latest=save("现在搬到沧州");
  assert.equal(latest.id,old.id,"the first-hand correction must replace the earlier value");
  const ask = query=>mem.searchMemoriesHybrid({...opts,query,requireSemanticOrNonNameBm25:true});
  assert.deepEqual((await ask("飞鱼住在哪里？")).map(m=>m.id),[latest.id]);
  mem.updateMemoryContent(latest.id,"现在搬到临海");
  assert.equal((await ask("沧州")).length,0);
  assert.equal((await ask("临海"))[0].id,latest.id);
  for (const [query,body,distractor] of [
    ["他养的猫多大了？","飞鱼家黑猫今年三岁","飞鱼养了一只一岁的狗"],
    ["他住在几楼？","飞鱼家在七楼","飞鱼住在滨江"],
    ["他喜欢喝什么茶？","飞鱼最爱喝普洱","飞鱼最爱喝冰拿铁"],
    ["他一般什么时候下班？","飞鱼通常晚上六点收工","飞鱼上午八点上班"],
    ["他学的是什么乐器？","飞鱼在自学小提琴","飞鱼学的是日语"],
    ["他家养的狗叫什么？","飞鱼的狗叫栗子","飞鱼的猫叫团团"],
    ["他哪年出生的？","飞鱼出生于1994年","飞鱼生日在8月14日"],
  ]) {
    save(distractor);
    const fact=save(body);
    assert.deepEqual((await ask(query)).map(m=>m.id),[fact.id],query);
  }
  const fake = save("见面地点改到了水星",{validFrom:"2099-01-01"});
  const actual = save("见面地点改到大桥",{tier:0});
  const expired=save("地点在旧码头",{validUntil:"2019-06-30",followUpAt:Date.now()+60000});
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(actual.id,expired.id);
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(actual.id,fake.id);
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(actual.id,old.id);
  assert.deepEqual((await mem.searchMemoriesHybrid({...opts,query:"在哪儿碰头？",includeAssoc:true})).map(m=>m.id),[actual.id]);
  mem.supersedeMemory(actual.id);
  assert.equal((await ask("在哪儿碰头？")).length,0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_terms WHERE memory_id=?").get(actual.id).n,0);
});

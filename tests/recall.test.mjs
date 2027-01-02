import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import { isolate,peer } from "./support/sandbox.mjs";
import { dialogueCases } from "./support/dialogue-cases.mjs";
import { variedCases } from "./support/varied-cases.mjs";
import { evaluateRecall,recallCases } from "./support/recall-cases.mjs";

test("real neural evaluateRecall across all 120 prompts",async t=>{
  // Run in a fresh child because isolate() deliberately disables networking
  // and uses an empty model directory for the offline assertions.
  const script=`
    import {rerankAvailable} from "./shared/memcore/reranker.mjs";
    import {verifierAvailable} from "./shared/memcore/verifier.mjs";
    if(!rerankAvailable || !verifierAvailable){console.log('{"skip":true}');process.exit(0)}
    import fs from "node:fs";import os from "node:os";import path from "node:path";
    import {recallCases,evaluateRecall} from "./tests/support/recall-cases.mjs";
    import {variedCases} from "./tests/support/varied-cases.mjs";
    import {dialogueCases} from "./tests/support/dialogue-cases.mjs";
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mc5-"));
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR=process.env.HEPCAT_DATA_DIR=dir;
    process.env.HEPCAT_ML_DAEMON="0";
    fs.writeFileSync(path.join(dir,"bot-config.json"),JSON.stringify({botQQ:"10000001",allowedGroups:["123456","234567","987654","823456"]}));
    const m=await import("./shared/memory.mjs"),db=m.getDb(),v=await import("./shared/memcore/verifier.mjs");
    try{let all=[...recallCases(db),...variedCases(db),...dialogueCases(db)];
    console.log(JSON.stringify(await evaluateRecall(m,all)))}finally{await v.stopVerifier();db.close();fs.rmSync(dir,{recursive:true})}
  `;
  const result=JSON.parse(execFileSync(process.execPath,["--input-type=module","-e",script],
    {encoding:"utf8",windowsHide:true}).trim().split("\n").at(-1));
  if(result.skip) return t.skip("local models unavailable");
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.questions,120);
  assert.equal(result.answerable,82);
  assert.equal(result.unanswerable,38);
  assert.equal(result.wrongPerson,0);
  assert.equal(result.irrelevant,0,JSON.stringify(result.failures));
  assert.equal(result.falsePositives,0);
  assert.ok(result.complete>=70,JSON.stringify(result.failures));
});

test("scoped recall across the complete local index",async t=>{
  // The evaluation corpus uses four independent, explicitly enabled rooms.
  const {mem,db}=await isolate(t,{allowedGroups:["123456","234567","987654","823456"]});
  const tests=recallCases(db);
  // This fixture intentionally has no models. Exercise the full posting
  // index and exact retrieval without assuming semantic equivalents.
  const all=[...tests,...variedCases(db),...dialogueCases(db)];
  assert.equal(all.length,120);
  const offline=await evaluateRecall(mem,all.filter(x=>!x.expected.length || x.kind==="literal"));
  assert.equal(offline.unanswerable,38);
  assert.equal(offline.wrongPerson,0);
  assert.equal(offline.irrelevant,0,JSON.stringify(offline.failures));
  assert.equal(offline.falsePositives,0,JSON.stringify(offline.failures));
  assert.equal(offline.answerable,18);
  assert.equal(offline.complete,18,JSON.stringify(offline.failures));
  for (const {query,uid,group} of all) {
    const rows=await mem.searchMemoriesHybrid({query,whereKey:group,allowedScopes:[group,"global"],
      participantIds:[uid],limit:16,touch:false,strictMatch:true,excludeDiary:true,requireSemanticOrNonNameBm25:true});
    for (const row of rows) {
      assert.equal(row.scope,group);
      assert.equal(row.about_qq,uid);
      assert.equal(row.obsolete,0);
      assert.equal(row.status,"fact");
      assert.ok(!row.valid_until || Date.parse(row.valid_until)>=Date.now());
      assert.ok(!row._verified);
    }
  }
  const oldest=tests[0];
  const literal=await mem.searchMemoriesHybrid({query:"常驻南昌",allowedScopes:[oldest.group],
    participantIds:[oldest.uid],whereKey:oldest.group,strictMatch:true,touch:false});
  assert.equal(literal[0].id,oldest.expected[0]);
  const {installRecallIndex,syncRecallIndex}=await import("../shared/recall-index.mjs");
  // Simulate an existing v2 posting on this isolated database.
  db.exec("DELETE FROM app_meta WHERE key='recall_terms_v3'; INSERT OR IGNORE INTO app_meta VALUES('recall_terms_v2','1')");
  db.prepare("INSERT INTO memory_terms(term,memory_id) VALUES(?,?)").run("#legacy",literal[0].id);
  installRecallIndex(db);
  syncRecallIndex(db,100);
  assert.ok(db.prepare("SELECT 1 FROM memory_terms WHERE term=?").get("~昌"));
  assert.ok(db.prepare("SELECT 1 FROM app_meta WHERE key=?").get("recall_terms_v3"));
  assert.equal(db.prepare("SELECT count(*) n FROM memory_terms WHERE term LIKE '#%'").get().n,0);
  const group="group:123456",opts={allowedScopes:[group],touch:false,strictMatch:true,participantIds:[peer],whereKey:group};
  const save = (content,extra={})=>mem.saveMemory({content,scope:group,aboutQQ:peer,subject:"飞鱼",...extra});
  const old=save("常驻临安",{saidAt:Date.now()-60000});
  const latest=save("现在搬到沧州");
  assert.equal(latest.id,old.id,"the first-hand correction must replace the earlier value");
  const ask = query=>mem.searchMemoriesHybrid({...opts,query,requireSemanticOrNonNameBm25:true});
  assert.deepEqual((await ask("飞鱼搬到沧州了吗？")).map(m=>m.id),[latest.id]);
  mem.updateMemoryContent(latest.id,"现在搬到临海");
  assert.equal((await ask("沧州")).length,0);
  assert.equal((await ask("临海"))[0].id,latest.id);
  const fake = save("见面地点改到了水星",{validFrom:"2099-01-01"});
  const actual = save("见面地点改到大桥",{tier:0});
  const expired=save("地点在旧码头",{validUntil:"2019-06-30",followUpAt:Date.now()+60000});
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(actual.id,expired.id);
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(actual.id,fake.id);
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(actual.id,old.id);
  assert.deepEqual((await mem.searchMemoriesHybrid({...opts,query:"见面地点改到大桥",includeAssoc:true})).map(m=>m.id),[actual.id]);
  mem.supersedeMemory(actual.id);
  assert.equal((await ask("见面地点改到大桥")).length,0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_terms WHERE memory_id=?").get(actual.id).n,0);
});

test("wrong-person evidence after the display limit is counted",async()=>{
  const rows=["a","a","a","b"].map((about_qq,id)=>({about_qq,id}));
  const result=await evaluateRecall({searchMemoriesHybrid:async()=>rows},[{uid:"a",expected:[0,1,2]}]);
  assert.equal(result.wrongPerson,1);
  assert.equal(result.injected,3);
});

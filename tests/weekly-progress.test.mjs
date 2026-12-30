import test from "node:test";
import assert from "node:assert/strict";
import { config, isolate, peer } from "./support/sandbox.mjs";

test("automatic weekly retry resumes only unchanged batches of the same week without storing prompt text", async t => {
  const ownerQQ = "99999999";
  const {mem,db} = await isolate(t,{ownerQQ,dryRun:false,agentBackend:"acp"});
  const {createWeeklyMemoryAuditor} = await import("../sidecars/gateway/lib/weekly-audit.mjs");
  const scopes = ["group:123456","group:234567"];
  for(let n=0;n<24;n++){
    assert.ok(mem.saveMemory({scope:scopes[n%2],content:"合成周审样本编号"+n,
      subject:"远山",source:"rotation",tier:2,aboutQQ:peer,speakerQQ:peer}).id);
  }
  const seen=[];
  let errorAt=2;
  const auditor = () => createWeeklyMemoryAuditor({
    isAcpBackend:()=>true, log(){},cleanupOldConversation:async()=>{},
    getAcpClient:()=>({
      createSession:async()=>"demo",
      async prompt(_sid,prompt){
        seen.push(scopes.find(scope=>prompt.includes("["+scope+"]")));
        return seen.length===errorAt ? {text:"{",truncated:true} :
          {text:'{"updates":[],"supersedeIds":[]}'};
      },
    }),
  });
  // Test the scheduler's real config checks with a fake model, never notify QQ.
  const run=resetKey=>auditor().runAuditNow({...config,ownerQQ,dryRun:true},{automatic:true,resetKey});
  assert.equal((await run("week-a")).reason,"model_unavailable");
  assert.equal(seen.length,2);
  const [first,second]=seen;
  assert.ok(first && second && first!==second);
  const progress=()=>mem.getAppMeta("weekly_mem_audit_progress:"+config.botQQ);
  assert.equal(JSON.parse(progress()).completed.length,1);
  assert.doesNotMatch(progress(),/合成周审样本|远山|group:/);
  assert.notEqual(mem.getAppMeta("weekly_mem_audit_done_reset_key:"+config.botQQ),"week-a");
  errorAt=3;
  assert.equal((await run("week-a")).reason,"model_unavailable");
  assert.deepEqual(seen,[first,second,second]);
  db.prepare("UPDATE memories SET content=content||'修订' WHERE scope=?").run(first);
  errorAt=5;
  assert.equal((await run("week-a")).reason,"model_unavailable");
  assert.deepEqual(seen.slice(3),[first,second]);
  assert.ok((await run("week-b")).ok);
  assert.deepEqual(seen.slice(5),[first,second]);
  assert.equal(progress(),"");
  assert.equal(mem.getAppMeta("weekly_mem_audit_done_reset_key:"+config.botQQ),"week-b");
});

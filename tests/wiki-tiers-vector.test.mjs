import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { isolate, peer, bot } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

test("group routing shares the existing local vector request and rechecks revocation",async t=>{
  // Keep the production vector encoding, scoring, SQL and RRF. Stub only inference.
  const modelKey = "wp2:2:" + "a".repeat(64);
  const vectorModule = new URL("../shared/local-vector.mjs", import.meta.url).href;
  const stub = "data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(vectorModule)};
    const modelKey = ${JSON.stringify(modelKey)};
    export function getLocalVectorStatus() { return {ready:true, dim:2, modelKey}; }
    export async function getReadyVectorStatus() { return getLocalVectorStatus(); }
    export async function embedLocalText(s, options) {
      const vector = await globalThis.fixtureVector(s, options);
      if (vector && !Object.hasOwn(vector, "modelKey")) Object.defineProperty(vector,"modelKey",{ value:modelKey });
      return vector;
    }
  `);
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (specifier === "./local-vector.mjs" && ctx.parentURL?.endsWith("/shared/memory.mjs")) {
        return {shortCircuit:true, url:stub};
      }
      return next(specifier, ctx);
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.fixtureVector; });
  let calls=0;
  const owner="99999999";
  const {mem,db}=await isolate(t,{ownerQQ:owner,allowPrivateNonOwner:false});
  const bridge=await makeBridge();
  const room="group:123456";
  const ask=q=>bridge(room,q,owner,{items:[{senderId:owner,senderName:"群主",text:q}],convId:null,includePersona:true});
  mem.appendChatLog({senderId:peer,senderName:"青梨",chatKey:room,botId:bot,text:"嗨"});
  mem.savePersonaPerson(peer,{nickname:"青梨",alias:"阿梨",relationship:"同学"});
  const insert = db.prepare("INSERT INTO memories(bot_id,scope,subject,about_qq,content,status,source,created_at,embedding,embedding_model,embedding_dim) VALUES (?,?,?,?,?,?,?,?,?,?,2)");
  const add=(body,id,v,scope=room)=>Number(insert.run(bot,scope,"青梨",peer,body,"fact","panel",id,Buffer.from(new Float32Array(v).buffer),modelKey).lastInsertRowid);
  const target=add("曾在阳台培育紫藤花",1,[1,0]);
  for(let i=0;i<42;i++) add("周边散步记录"+i,i+2,[0,1]);
  add("私人花圃",80,[1,0],"private:"+peer);
  add("别群花圃",81,[1,0],"group:234567");
  globalThis.fixtureVector=()=>{calls++;return new Float32Array([1,0]);};
  await t.test("even a perfect vector match cannot turn a greeting into an unsolicited biography",async()=>{
    const p=await ask("跟阿梨打个招呼");
    assert.match(p.text,/青梨/);
    assert.doesNotMatch(p.text,/紫藤花|周边散步|私人花圃|别群花圃/);
    assert.ok(calls<=1);
  });
  await t.test("one semantic query reaches an older source without a second embedding",async()=>{
    calls=0;
    // Unverified offline raw vector match stays gated for group personal facts; lexical grounding still reaches the older source in one request.
    const blocked=await ask("阿梨还在照料蔓生绿植吗？");
    assert.equal(calls,1);
    assert.doesNotMatch(blocked.text,/紫藤花|周边散步|私人花圃|别群花圃/);
    calls=0;
    const p=await ask("阿梨阳台上的紫藤花怎么样了？");
    assert.equal(calls,1);
    const wikiPart=(p.text.split(/\n(?=\[[A-Z_]+\])/u).find(s=>s.startsWith("[GROUP_WIKI]"))||"");
    assert.equal((wikiPart.match(/紫藤花/g)||[]).length,1,p.text);
    assert.doesNotMatch(p.text,/\[MEMORIES\][\s\S]*紫藤花/);
    assert.doesNotMatch(p.text,/周边散步|私人花圃|别群花圃/);
    assert.deepEqual(p.seenMemIds,[target]);
    assert.deepEqual(p.touchMeta.ids,[target]);
  });
  await t.test("account edits and opt-out while awaiting a vector drop pending personal details",async()=>{
    for (const mode of ["rename","optout"]) {
      const gate=Promise.withResolvers(), ready=Promise.withResolvers();
      globalThis.fixtureVector=()=>{ready.resolve();return gate.promise;};
      const request=ask("阿梨还在照料蔓生绿植吗？");
      await ready.promise;
      if (mode==="rename") mem.savePersonaPerson(peer,{nickname:"雪松"});
      else mem.setNoMemoryUser(peer,true);
      gate.resolve(new Float32Array([1,0]));
      const result=await request;
      assert.doesNotMatch(result.text,/\[GROUP_WIKI\]|紫藤花|周边散步/);
      assert.deepEqual(result.seenProfiles,[]);
      assert.deepEqual(result.seenMemIds,[]);
    }
  });
});

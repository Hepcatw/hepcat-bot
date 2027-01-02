import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {isolate,peer,bot} from "./support/sandbox.mjs";

test("compression needs shared words or compatible stored embeddings across all source rows",async t=>{
  const modelKey="wp2:2:"+"c".repeat(64);
  const vector=new URL("../shared/local-vector.mjs",import.meta.url).href;
  const stub="data:text/javascript,"+encodeURIComponent(`
    export * from ${JSON.stringify(vector)};
    export function getLocalVectorStatus(){return {ready:true,dim:2,modelKey:${JSON.stringify(modelKey)}};}
    export async function embedLocalText(){throw Error("No inference allowed");}
  `);
  const hooks=registerHooks({resolve(specifier,ctx,next){
    if(specifier==="./local-vector.mjs" && ctx.parentURL?.endsWith("/shared/memory.mjs")) return {shortCircuit:true,url:stub};
    return next(specifier,ctx);
  }});
  t.after(()=>hooks.deregister());
  const {mem,db}=await isolate(t);
  const room="group:123456", earlier=Date.now()-18*86400000;
  const insert=db.prepare(`INSERT INTO memories(bot_id,scope,subject,content,about_qq,speaker_qq,said_at,created_at,tier,source,importance,status)
    VALUES (?,?,'远山',?,?,?,?,?,1,'self-distill',2,?)`);
  const add=(uid,text,speaker=peer,status="fact",scope=room)=>
    Number(insert.run(bot,scope,text,uid,speaker,earlier,earlier,status).lastInsertRowid);
  const embed=(id,vec,key=modelKey)=>db.prepare("UPDATE memories SET embedding=?,embedding_model=?,embedding_dim=? WHERE id=?")
    .run(Buffer.from(new Float32Array(vec).buffer),key,vec.length,id);
  const groups=(uid,min=4)=>[mem.findCompressionClusters({minItems:min}),mem.findMergeCandidates({minGroup:min})]
    .map(list=>list.filter(g=>g.aboutQQ===uid).map(g=>g.items.map(r=>r.id).sort((a,b)=>a-b)));
  const expect=(uid,want,min)=>assert.deepEqual(groups(uid,min),[want,want]);
  const a="10000151", b="10000152", c="10000153", d="10000154";
  const lexical=["远山校准望远镜","望远镜沾上灰尘","维修望远镜","望远镜更换支架"].map(s=>add(a,s));
  for(const s of ["远山喜欢航海","远山喜欢木雕","远山喜欢散步","远山喜欢滑翔"]) add(a,s);
  expect(a,[lexical]);

  // No shared word, including the old domain-dependent fixtures.
  const flowers=["爱养杜鹃花","阳台种了向日葵","春天看桃花","经常给玫瑰花浇水"].map(s=>add(b,s));
  expect(b,[]);
  flowers.forEach((id,n)=>embed(id,[1,n/20]));
  expect(b,[flowers]);
  for(const [vec,key] of [[[1,0],"unrelated"],[[1,0],""],[[1,0,0],modelKey],[[NaN,0],modelKey],[[0,0],modelKey]]){
    embed(flowers[0],vec,key);
    expect(b,[]);
  }
  const pair=[add(c,"喜欢周末和大家合唱"),add(c,"排练时负责调音")];
  expect(c,[],2);
  pair.forEach(id=>embed(id,[0,1]));
  for(const id of [add(c,"乐团平常会邀请指挥老师","10000555"),add(c,"钢琴维修",peer,"joke"),
      add(c,"舞台布景",peer,"fact","group:234567")]) embed(id,[0,1]);
  expect(c,[pair],2);

  // Adjacent cosine 0.866, but the outer pair is only 0.5.
  const bridge=["大漠驼铃","水下探险","电路仿真"].map(s=>add(d,s));
  bridge.forEach((id,i)=>embed(id,[Math.cos(i*Math.PI/6),Math.sin(i*Math.PI/6)]));
  expect(d,[],3);
  bridge.forEach((id,i)=>embed(id,[1,i/50]));
  expect(d,[bridge],3);

  // Even a perfect match cannot replace a new revision, a manual fact,
  // a permanent record or a statement with a limited validity window.
  const cluster=mem.findCompressionClusters({minItems:3}).find(g=>g.aboutQQ===d);
  for (const guard of ["tier=0","source='command'","valid_until='2099-12-31'","speaker_qq='10000455'"]) {
    db.exec("SAVEPOINT protected");
    db.prepare("UPDATE memories SET "+guard+" WHERE id=?").run(bridge[0]);
    expect(d,[],3);
    assert.equal(mem.commitCompressionCluster({cluster,abstractText:"曾记下驼铃、探险和电路仿真的经历。"}).blocked,true);
    db.exec("ROLLBACK TO protected; RELEASE protected");
  }
  db.prepare("UPDATE memories SET content='已更正的合成资料' WHERE id=?").run(bridge[1]);
  assert.equal(mem.commitCompressionCluster({cluster,abstractText:"曾记下驼铃、探险和电路仿真的经历。"}).blocked,true);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE obsolete<>0").get().n,0);
});

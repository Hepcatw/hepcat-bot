import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { isolate, peer, bot } from "./support/sandbox.mjs";

test("semantic retrieval streams beyond 1,200 rows and drops stale asynchronous results", async t => {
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
  const queryVec = new Float32Array([1,0]);
  globalThis.fixtureVector = () => queryVec;
  const {mem, db} = await isolate(t);
  const room = "group:123456";
  const other = "group:234567";
  const insert = db.prepare(`INSERT INTO memories
    (bot_id,scope,subject,about_qq,content,created_at,last_accessed_at,tier,embedding,obsolete,valid_until,embedding_model,embedding_dim)
    VALUES (?,?,'测试',?,'珍藏的某种植物',?,?,0,?,?,?,?,2)`);
  function add(at, vec, scope=room, uid=peer, obsolete=0, end="") {
    return Number(insert.run(bot,scope,uid,at,at,Buffer.from(new Float32Array(vec).buffer),obsolete,end,modelKey).lastInsertRowid);
  }
  db.exec("BEGIN");
  const first = add(1,[1,0]);
  for (let i=0; i<1350; i++) add(i+2,[0,1]);
  add(2000,[1,0],other);
  add(2001,[1,0],room,peer,1);
  add(2002,[1,0],room,peer,0,"2000-01-01");
  add(2003,[1,0],"global");
  add(2004,[NaN,NaN]);
  const blocked = "90100001";
  add(2005,[1,0],room,blocked);
  db.exec("COMMIT");
  mem.setNoMemoryUser(blocked,true);
  const opts = {query:"藤蔓", allowedScopes:[room,other,"global"], whereKey:room,
    requireSemanticOrNonNameBm25:true, strictMatch:true, touch:false, limit:3};
  assert.deepEqual(mem.searchMemories(opts), []);
  const found = await mem.searchMemoriesHybrid(opts);
  assert.deepEqual(found.map(r=>r.id), [first]);
  assert.match(found[0]._why.join(" "), /vec#/);
  await t.test("a warm scoped vector cache never returns other chats or stale values",async()=>{
    assert.deepEqual((await mem.searchMemoriesHybrid(opts)).map(r=>r.id),[first]);
    assert.deepEqual(await mem.searchMemoriesHybrid({...opts,whereKey:""}),[]);
    assert.deepEqual(await mem.searchMemoriesHybrid({...opts,whereKey:"private:"+peer+":work"}),[]);
    const change=db.prepare("UPDATE memories SET embedding=? WHERE id=?");
    change.run(Buffer.from(new Float32Array([0,1]).buffer),first);
    assert.deepEqual(await mem.searchMemoriesHybrid(opts),[]);
    change.run(Buffer.from(new Float32Array([1,0]).buffer),first);
    assert.deepEqual((await mem.searchMemoriesHybrid(opts)).map(r=>r.id),[first]);
    const {DatabaseSync}=await import("node:sqlite");
    const external=new DatabaseSync(db.prepare("PRAGMA database_list").all().find(r=>r.name==="main").file);
    try {
      external.prepare("UPDATE memories SET embedding=? WHERE id=?").run(Buffer.from(new Float32Array([0,1]).buffer),first);
      assert.deepEqual(await mem.searchMemoriesHybrid(opts),[]);
      external.prepare("UPDATE memories SET embedding=? WHERE id=?").run(Buffer.from(new Float32Array([1,0]).buffer),first);
      assert.deepEqual((await mem.searchMemoriesHybrid(opts)).map(r=>r.id),[first]);
    } finally {external.close();}
  });
  await t.test("vector-only candidates expire during asynchronous embedding",async()=>{
    const clock=Date.now;
    let now=Date.parse("2031-02-01T23:59:59+08:00");
    const end=db.prepare("UPDATE memories SET valid_until=? WHERE id=?");
    try {
      Date.now=()=>now;
      end.run("2031-02-01",first);
      assert.equal((await mem.searchMemoriesHybrid(opts))[0]?.id,first);
      globalThis.fixtureVector=async()=>{now+=2000;return queryVec;};
      assert.deepEqual(await mem.searchMemoriesHybrid(opts),[]);
    } finally {
      Date.now=clock;
      globalThis.fixtureVector=()=>queryVec;
      end.run("",first);
    }
  });
  const delayed = Promise.withResolvers();
  globalThis.fixtureVector = () => delayed.promise;
  const embedding = mem.embedMemoryRowById(first);
  const search = mem.searchMemoriesHybrid({...opts,query:"珍藏的某种植物"});
  globalThis.fixtureVector = () => null;
  assert.ok(mem.updateMemoryContent(first,"已换成文具").ok);
  delayed.resolve(queryVec);
  assert.equal(await embedding, false);
  assert.deepEqual(await search, []);
  assert.equal(db.prepare("SELECT embedding FROM memories WHERE id=?").get(first).embedding,null);

  await t.test("unmarked, mismatched, nonfinite and malformed vectors cannot supply evidence or associations",async()=>{
    const scope = "private:"+peer;
    const oldKey = "wp2:2:" + "c".repeat(64);
    const insert = db.prepare("INSERT INTO memories(bot_id,scope,subject,about_qq,speaker_qq,content,source,importance,created_at,tier,embedding,embedding_model,embedding_dim) VALUES (?,?,'远山',?,?,?,'rotation',5,?,2,?,?,?)");
    const add = (content,vec=[1,0],key=modelKey,dim=2) => Number(insert.run(bot,scope,peer,peer,content,
      Date.now(),Buffer.from(new Float32Array(vec).buffer),key,dim).lastInsertRowid);
    const a = add("在阳台上种过绿植");
    const b = add("经常照看花圃里的爬墙虎");
    const legacy = add("未标记的旧记录",[0,1],"",0);
    const wrong = add("长廊玻璃屋里摆了一盆绿植",[0,1],oldKey);
    const missing = add("不明模型的相同维数",[1,0],"",2);
    const mismatch = add("不同模型的相同维数",[1,0],oldKey);
    const badDim = add("错误维数的旧记录",[1,0],modelKey,3);
    const invalid = add("无效数值的旧记录",[NaN,Infinity]);
    const short = add("截断数据的旧记录",[1]);
    const skipped = [legacy,wrong,missing,mismatch,badDim,invalid,short];
    const lookup = { ...opts, whereKey:scope, allowedScopes:[scope], limit:12 };
    const kinds = [];
    globalThis.fixtureVector = (_text,options)=>{ kinds.push(options.kind); return queryVec; };
    const result = await mem.searchMemoriesHybrid(lookup);
    assert.deepEqual(kinds,["query"]);
    assert.ok(result.length>0 && result.every(r=>r.id===a || r.id===b));
    const rows = mem.listActiveMemoriesWithEmbeddings().filter(row=>row.scope===scope);
    assert.equal(rows.length,2+skipped.length);
    assert.ok(rows.filter(r=>skipped.includes(r.id)).every(r=>r.embeddingVec===null));
    assert.equal(rows.filter(r=>r.embeddingVec).length,2);
    const graph = await mem.buildMemoryAssoc({maxPool:24,minSim:0.8});
    assert.ok(graph.ok && !graph.skipped);
    const edges = db.prepare("SELECT from_id,to_id,weight FROM memory_assoc WHERE from_id>=? OR to_id>=? ORDER BY from_id").all(a,a);
    assert.deepEqual(edges.map(e=>[e.from_id,e.to_id,e.weight]),[[a,b,1],[b,a,1]]);

    const current = id => db.prepare("SELECT embedding,embedding_model,embedding_dim FROM memories WHERE id=?").get(id);
    const before = skipped.map(current);
    globalThis.fixtureVector = () => { throw Error("offline ML error"); };
    const fallback = await mem.searchMemoriesHybrid({...lookup,query:"长廊玻璃屋"});
    assert.ok(fallback.some(r=>r.id===wrong));
    assert.ok(fallback.every(r=>!r._why.join(" ").includes("vec#")));
    const failed = await mem.syncPendingMemoryEmbeddings(30);
    assert.equal(failed.synced,0);
    assert.deepEqual(skipped.map(current),before);
    for (const bad of [null, Object.assign(new Float32Array([1,0]),{modelKey:oldKey}),
      Object.assign(new Float32Array([1,0]),{modelKey:""}),new Float32Array([NaN,0]),new Float32Array([1])]) {
      globalThis.fixtureVector = ()=>bad;
      assert.deepEqual(await mem.searchMemoriesHybrid(lookup),[]);
      assert.equal(await mem.embedMemoryRowById(wrong),false);
      assert.deepEqual(skipped.map(current),before);
    }
    kinds.length = 0;
    globalThis.fixtureVector = (_text,options)=>{ kinds.push(options.kind); return queryVec; };
    const backfill = await mem.syncPendingMemoryEmbeddings(30);
    assert.ok(backfill.ok && backfill.synced>=6);
    assert.ok(kinds.length && kinds.every(k=>k==="passage"));
    for (const id of [legacy,wrong,missing,mismatch,badDim,short]) {
      const row = current(id);
      assert.equal(row.embedding_model,modelKey);
      assert.equal(row.embedding_dim,2);
      assert.ok(Buffer.from(row.embedding).equals(Buffer.from(queryVec.buffer)));
    }
    const second = await mem.syncPendingMemoryEmbeddings(30);
    assert.equal(second.synced,0);
    const targets=[a,b,legacy,wrong,missing,mismatch,badDim,short];
    const reset=db.prepare("UPDATE memories SET embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=?");
    for (const id of targets) reset.run(id);
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    let calls=0;
    globalThis.fixtureVector=async()=>{
      assert.equal(db.isTransaction,false);
      if (++calls===8) started.resolve();
      await gate.promise;
      return queryVec;
    };
    const job=mem.syncPendingMemoryEmbeddings(8);
    await started.promise;
    assert.equal(db.isTransaction,false);
    db.prepare("UPDATE memories SET quote=? WHERE id=?").run("token=mock_password",a);
    db.prepare("UPDATE memories SET content=? WHERE id=?").run("已在计算过程中更正",b);
    db.prepare("UPDATE memories SET obsolete=1 WHERE id=?").run(legacy);
    let commits=0;
    const exec=db.exec.bind(db);
    db.exec=(sql)=>{if(sql==="COMMIT") commits++;return exec(sql);};
    try {
      gate.resolve();
      const result=await job;
      assert.equal(result.synced,5);
      assert.equal(commits,1);
      for (const id of [a,b,legacy]) assert.equal(current(id).embedding,null);
      for (const id of targets.slice(3)) assert.ok(current(id).embedding);
    } finally { db.exec=exec; }
  });
});

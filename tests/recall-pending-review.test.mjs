import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { isolate, peer, bot } from "./support/sandbox.mjs";

test("a restricted pending prefix is visited once and restored without altering the archive or schema", async t=>{
  const hidden="group:234567", visible="group:123456", locked="10000555";
  const {db,mem}=await isolate(t,{allowAllGroups:false,memoryLeftGroups:["234567"]});
  const {syncRecallIndex}=await import("../shared/recall-index.mjs");
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {memoryScopeAllowed,memoryUserAllowed,installMemoryAccess}=await import("../shared/memory-access.mjs");
  const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
  const one=(sql,...params)=>db.prepare(sql).get(...params);
  const mainSchema=()=>db.prepare("SELECT type,name,sql FROM main.sqlite_schema ORDER BY type,name").all();
  const before=mainSchema();
  const path=one("SELECT file FROM pragma_database_list WHERE name='main'").file;
  const insert=db.prepare("INSERT INTO memories(bot_id,scope,subject,content,created_at,about_qq) VALUES(?,?,'远山',?,?,?)");
  const add=(scope,content,uid=peer)=>Number(insert.run(bot,scope,content,Date.now(),uid).lastInsertRowid);
  const pending=id=>!!one("SELECT 1 FROM memory_index_pending WHERE memory_id=?",id);
  const terms=id=>one("SELECT COUNT(*) n FROM memory_terms WHERE memory_id=?",id).n;
  const count=()=>one("SELECT COUNT(*) n FROM memory_index_pending").n;
  const search=(query,whereKey=visible)=>mem.searchMemories({query,whereKey,allowedScopes:[whereKey],
    touch:false,strictMatch:true}).map(row=>row.id);
  let visits=0;
  db.function("memory_allowed",(scope,user,speaker)=>{
    visits++;
    return Number(memoryScopeAllowed(scope) && memoryUserAllowed(user) && memoryUserAllowed(speaker));
  });
  const n=2048;
  db.exec("BEGIN IMMEDIATE");
  const rows=Array.from({length:n},(_,i)=>add(hidden,"北边观测站第"+i+"条记录"));
  const first=add(visible,"南岸灯塔");
  const archived=add(hidden,"归档样本");
  db.prepare("UPDATE memories SET obsolete=1 WHERE id=?").run(archived);
  db.exec("INSERT INTO memory_index_pending VALUES(900000);COMMIT");
  assert.equal(count(),n+3);
  // A caller can roll back an outer transaction, including the first call.
  db.exec("BEGIN IMMEDIATE");
  assert.equal(syncRecallIndex(db,40),n+3);
  assert.ok(terms(first));
  db.exec("ROLLBACK");
  assert.equal(terms(first),0);
  assert.equal(count(),n+3);

  visits=0;
  for(let i=0;i<n/128;i++) {
    const old=visits;
    assert.equal(syncRecallIndex(db),128);
    assert.ok(visits-old<=128,"a page must not re-evaluate the restricted prefix");
    assert.equal(terms(first),0);
  }
  assert.equal(syncRecallIndex(db),3);
  assert.ok(visits>=n && visits<=n+2);
  assert.equal(count(),n);
  assert.ok(pending(rows[0]) && !pending(first) && !pending(archived) && !pending(900000));
  assert.equal(terms(rows[0]),0);
  assert.ok(terms(first));
  const settled=visits;
  for(let i=0;i<8;i++) assert.equal(syncRecallIndex(db,20),0);
  assert.equal(visits,settled);
  const newest=add(visible,"东坡白塔");
  assert.equal(syncRecallIndex(db),1);
  assert.equal(visits,settled+1);
  assert.ok(terms(newest));

  // Old pending rows can become visible without another INSERT event.
  db.prepare("UPDATE memories SET scope=?,content='南山天文台' WHERE id=?").run(visible,rows[0]);
  assert.deepEqual(search("南山天文台"),[rows[0]]);
  assert.equal(syncRecallIndex(db,40),n);
  assert.ok(terms(rows[0]));
  // An earlier indexed ID can also be returned to the queue.
  db.prepare("UPDATE memories SET content='海滨图书馆' WHERE id=?").run(rows[0]);
  assert.equal(terms(rows[0]),0);
  assert.deepEqual(search("海滨图书馆"),[rows[0]]);
  syncRecallIndex(db,40);
  const other=new DatabaseSync(path);
  try {
    other.prepare("UPDATE memories SET scope=?,content='小溪画廊' WHERE id=?").run(visible,rows[1]);
    assert.deepEqual(search("小溪画廊"),[rows[1]]);
    syncRecallIndex(db,40);
    assert.ok(terms(rows[1]));
    installMemoryAccess(other);
    assert.equal(syncRecallIndex(other,40),n-2);
    assert.equal(syncRecallIndex(other),0);
    assert.equal(terms(rows[2]),0);
  } finally {other.close();}

  blockUser(locked);
  try {
    const blocked=add(visible,"浅水码头",locked);
    mem.getDb();
    syncRecallIndex(db,40);
    assert.ok(pending(blocked));
    assert.equal(terms(blocked),0);
    assert.deepEqual(search("浅水码头"),[]);
    assert.deepEqual(search("北边观测站",hidden),[]);
    unblockUser(locked);
    assert.deepEqual(search("浅水码头"),[blocked]);
    syncRecallIndex(db,40);
    assert.ok(!pending(blocked) && terms(blocked)>0);
    assert.equal(count(),n-2);
  } finally {unblockUser(locked);}
  saveConfig({...loadConfig(),memoryLeftGroups:[]});
  mem.getDb();
  // The permission refresh alone schedules bounded warmup without a query.
  for(let tick=0;tick<32 && count();tick++) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(syncRecallIndex(db,40),0);
  assert.ok(terms(rows[2]));
  assert.equal(count(),0);
  assert.equal(one("SELECT COUNT(*) n FROM memories").n,n+4);
  assert.deepEqual(mainSchema(),before);
});

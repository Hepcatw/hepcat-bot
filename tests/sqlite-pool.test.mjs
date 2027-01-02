import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {isolate, bot, peer} from "./support/sandbox.mjs";
import {readStatement, inSavepoint} from "../shared/sqlite-helpers.mjs";

test("statements stay local to a connection and read current policy after rollback", async t=>{
  let other;
  t.after(()=>other?.close());
  const {db, mem}=await isolate(t);
  other=new DatabaseSync(db.location());
  const sql="SELECT user_id FROM no_memory_users WHERE user_id=?";
  const a=readStatement(db,sql);
  const b=readStatement(other,sql);
  assert.equal(readStatement(db,sql),a);
  assert.notEqual(a,b);
  const key="group:123456";
  db.prepare("INSERT INTO chat_log(chat_key,sender_id,bot_id,text,created_at) VALUES(?,?,?,'test',1)")
    .run(key,peer,bot);
  const lookup=()=>readStatement(mem.getDb(),
    "SELECT text FROM memory_chat_log WHERE chat_key=? AND sender_id=?").get(key,peer)?.text;
  assert.equal(lookup(),"test");
  const insert="INSERT INTO no_memory_users VALUES(?,1)";
  assert.throws(()=>inSavepoint(db,()=>{
    db.prepare(insert).run(peer);
    assert.equal(a.get(peer).user_id,peer);
    assert.equal(a.get(bot),undefined);
    assert.equal(b.get(peer),undefined);
    assert.equal(lookup(),undefined);
    throw Error("cancel insertion");
  }),/cancel insertion/);
  assert.equal(lookup(),"test");
  assert.equal(a.get(peer),undefined);
  other.prepare(insert).run(peer);
  assert.equal(lookup(),undefined);
  other.exec("DELETE FROM no_memory_users");
  assert.equal(lookup(),"test");
  db.exec("VACUUM");
  assert.equal(lookup(),"test");
  assert.equal(readStatement(db,sql),a);
});

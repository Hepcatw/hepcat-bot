import test from "node:test";
import assert from "node:assert/strict";
import {bot,isolate,config,peer} from "./support/sandbox.mjs";

test("room queries use sender and fact indexes without bypassing visibility",async t=>{
  const {db}=await isolate(t);
  const {prepareGroupWiki}=await import("../shared/group-wiki.mjs");
  const room="group:123456";
  const insert=db.prepare("INSERT INTO user_profiles(bot_id,user_id,updated_at) VALUES(?,?,1)");
  db.exec("BEGIN");
  for (let id=12345000; id<12345500; id++) insert.run(bot,String(id));
  db.exec("COMMIT");
  const statements=[];
  let factQueries=0;
  const trace={
    prepare(sql) {
      statements.push(sql);
      const stmt=db.prepare(sql);
      if (!/FROM memories\b/.test(sql)) return stmt;
      return {
        get(...params) {
          factQueries++;
          return stmt.get(...params);
        },
        all(...params) {
          factQueries++;
          return stmt.all(...params);
        },
      };
    },
  };
  prepareGroupWiki({db:trace,chatKey:room,cfg:config,selfId:bot,
    items:[{senderId:peer,senderName:"小林",text:"今天有活动吗"}],seen:new Map()});
  function explain(pattern,...args) {
    const sql=statements.find(s=>pattern.test(s));
    assert.ok(sql,"missing statement "+pattern);
    return db.prepare("EXPLAIN QUERY PLAN "+sql).all(...args).map(r=>r.detail).join("\n");
  }
  const roster=explain(/AS room_name/,room,bot,bot);
  const facts=explain(/SELECT DISTINCT about_qq FROM memories/,bot,room);
  assert.equal(factQueries,1);
  t.diagnostic(roster.split("\n").find(s=>s.includes("SEARCH l "))||"no sender seek");
  t.diagnostic(facts);
  assert.match(roster,/idx_chat_sender_room_vis/);
  assert.match(facts,/idx_memories_(?:bot_scope|room)_about_fact/);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
});

import test from "node:test";
import assert from "node:assert/strict";
import {isolate,peer} from "./support/sandbox.mjs";

test("compression preserves source identity and refuses stale or mixed evidence", async t => {
  const {mem,db} = await isolate(t);
  const room = "group:123456", other = "92170004", subject = "91122223";
  const saidAt = Date.now()-86400000*18;
  const add = (speakerQQ,content,extra={}) => mem.saveMemory({
    scope:room,subject:"乐团",content,aboutQQ:subject,speakerQQ,source:"self-distill",tier:1,saidAt,...extra,
  });
  const a = add(peer,"喜欢周末和大家合唱");
  const b = add(peer,"排练时负责调音");
  const x = add(other,"乐团平常会邀请指挥老师");
  const y = add(other,"乐队用的是手工吉他");
  add(peer,"临时义演的活动安排",{validUntil:"2099-12"});
  add(peer,"永久保留的排班备注",{tier:0});
  add(peer,"手动确认的事项",{source:"command"});
  const grouped = mem.findCompressionClusters({minItems:2});
  assert.equal(grouped.length,2);
  assert.equal(mem.findMergeCandidates({minGroup:2}).length,2);
  const bySpeaker = id => grouped.find(c=>c.items[0].speaker_qq===id);
  const mine = bySpeaker(peer), theirs=bySpeaker(other);
  assert.deepEqual(new Set(mine.ids),new Set([a.id,b.id]));
  assert.deepEqual(new Set(theirs.ids),new Set([x.id,y.id]));
  const combine = cluster=>mem.commitCompressionCluster({cluster,abstractText:"喜欢合唱，在乐团排练时负责调音。"});
  assert.ok(combine({...mine,ids:[a.id,x.id],items:[mine.items.find(m=>m.id===a.id),theirs.items.find(m=>m.id===x.id)]}).blocked);
  assert.ok(mem.updateMemoryContent(x.id,"最近换了一位指挥").ok);
  assert.ok(combine(theirs).blocked);
  assert.equal(mem.listAllMemories().length,7);
  const failure = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE source='abstract'");
  // An interruption halfway through replacing the source rows must roll back everything.
  db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE OF obsolete ON memories
    WHEN new.id=${b.id} AND new.obsolete=1 BEGIN SELECT RAISE(ABORT,'simulated interruption'); END;`);
  assert.throws(()=>combine(mine),/simulated interruption/);
  assert.equal(failure.get().n,0);
  assert.equal(mem.listAllMemories().length,7);
  db.exec("DROP TRIGGER fail_second");
  const result=combine(mine);
  assert.ok(result.ok);
  const summary=db.prepare("SELECT * FROM memories WHERE id=?").get(result.id);
  assert.equal(summary.speaker_qq,peer);
  assert.equal(summary.said_at,saidAt);
  assert.equal(summary.about_qq,subject);
  mem.saveUserWikiCard(subject,"曾经在乐团调音");
  mem.setNoMemoryUser(peer,true);
  assert.equal(mem.getUserProfile(subject).wiki_card,"");
  assert.deepEqual(new Set(mem.listAllMemories().map(m=>m.id)),new Set([x.id,y.id]));
  assert.equal(combine(mine).blocked,true);
});

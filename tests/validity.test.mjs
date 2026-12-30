import test from "node:test";
import assert from "node:assert/strict";
import { isolate, peer, bot } from "./support/sandbox.mjs";
import { parsePeriod, parseValidityDateToMs, rowMatchesWindow } from "../shared/memory-v2-helpers.mjs";

test("explicit dates take precedence over the time a record was written", () => {
  const now = new Date(2026, 5, 10).getTime();
  const y = parsePeriod("2025",now);
  assert.equal(parseValidityDateToMs("去年",now,true), new Date(2026,0,1).getTime()-1);
  assert.equal(parseValidityDateToMs("2025",now,true), y.end);
  assert.equal(parseValidityDateToMs("上个月",now,true), new Date(2026,5,1).getTime()-1);
  assert.equal(rowMatchesWindow({said_at:y.end},y,now),true);
  assert.equal(rowMatchesWindow({said_at:y.start,valid_from:"2026-01"},y,now),false);
  assert.equal(rowMatchesWindow({said_at:now,valid_from:"2024-11",valid_until:"2025-01"},y,now),true);
  assert.equal(rowMatchesWindow({said_at:1,valid_from:"2030"},{start:-Infinity,end:now},now),false);
});

test("correction, stale cards, time limits and restoration stay consistent", async t => {
  const {mem,db} = await isolate(t);
  const group="group:123456", dm="private:"+peer;
  const text="我住在西城";
  const save = (scope,content,extra={}) => mem.saveMemory({scope,aboutQQ:peer,content,...extra});
  for (const chatKey of [group,dm]) {
    mem.appendChatLog({chatKey,senderId:peer,botId:bot,text});
    mem.appendChatLog({chatKey,senderId:bot,botId:bot,text:"好，西城"});
    mem.saveRelation({chatKey,subjName:"小桥",subjQQ:peer,pred:"住在",objName:"西城"});
  }
  const a = save(group,text);
  const b = save(dm,text);
  assert.ok(mem.updateMemoryContent(a.id,"我现在搬到北城").ok);
  assert.equal(mem.getRecentChatLog(group).length,0);
  assert.equal(mem.getRecentChatLog(dm).length,2);
  assert.equal(mem.listRelations({chatKey:group}).length,0);
  assert.equal(mem.listRelations({chatKey:dm}).length,1);
  assert.deepEqual(mem.searchMemories({allowedScopes:[dm],query:"西城",strictMatch:true}).map(r=>r.id),[b.id]);
  assert.ok(mem.supersedeMemory(a.id).ok);
  const c = save(group,"我住在南城");
  assert.equal(mem.restoreMemory(a.id).reason,"active_replacement");
  const locked=save(group,"我的昵称是青橙",{tier:0,source:"command"});
  const weak=save(group,"昵称改成小雪",{source:"self-distill",speakerQQ:peer,isOwner:false});
  assert.equal(weak.reason,"protected_fact");
  assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(locked.id).obsolete,0);
  const expired = save(group,"约好了周五八点见面",{validUntil:"2001-01-01",tier:0});
  save(group,"在夏天安排了见面",{validFrom:"2099-01-01"});
  mem.saveUserWikiCard(peer,"周五见面");
  mem.saveChatImpression({chatKey:group,impression:"周五见面"});
  db.prepare("INSERT INTO memory_assoc VALUES(?,?,1,0)").run(c.id,expired.id);
  assert.deepEqual(mem.listScopeMemoriesForDistill([group],40,{participantIds:[peer]}).map(r=>r.id),[locked.id,c.id]);
  assert.deepEqual(mem.pruneExpiredMemories(),{pruned:1});
  assert.equal(mem.getUserProfile(peer).wiki_card,"");
  assert.equal(mem.getChatImpression(group),null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_assoc").get().n,0);
  assert.deepEqual(mem.pruneExpiredMemories(),{pruned:0});
  const candidates=await mem.searchMemoriesHybrid({allowedScopes:[group],whereKey:group,query:"周三晚上看电影",
    requireSemanticOrNonNameBm25:true,strictMatch:true,touch:false});
  assert.deepEqual(candidates,[]);
});

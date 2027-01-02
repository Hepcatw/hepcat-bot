import {makeIntroBridge} from "./support/intro-bridge.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {isolate,bot,peer} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

test("only complete claims delivered now are accounted for", async t=>{
  const owner="99999999", room="group:123456", dm="private:"+peer;
  const {mem,db}=await isolate(t,{ownerQQ:owner,ignoredBotIds:[],assocEnabled:false,maxMemoriesPerTurn:5});
  const bridge=await makeBridge();
  const save=(uid,scope,content,speakerQQ=uid)=>{
    const saved=mem.saveMemory({scope,subject:"青梨",content,aboutQQ:uid,speakerQQ,tier:0,source:"panel"});
    assert.ok(saved.id);
    return saved.id;
  };
  const compile=(uid,body,room="")=>{
    const person=mem.listWikiCompileCandidates({userId:uid,force:true})[0];
    assert.ok(person?.memories.length);
    assert.ok(mem.saveUserWikiCard(uid,body,Date.now(),{person,version:mem.getForgetVersion(),room}).ok);
  };
  const shown=(turn,ids)=>{
    const check=list=>assert.deepEqual([...list].sort(),[...ids].sort());
    check(turn.seenMemIds);
    if (!ids.length) return assert.equal(turn.touchMeta,null);
    check(turn.touchMeta.ids);
    check(turn.touchMeta.recallLog.shownIds);
    check(turn.touchMeta.recallLog.hits.map(m=>m.id));
    assert.ok(turn.touchMeta.semanticIds.every(id=>ids.includes(id)));
    assert.ok(turn.touchMeta.assocHits.every(h=>ids.includes(h.id)));
  };
  const fact="咖啡口味是海盐拿铁", other="在夜校学习架子鼓";
  const id=save(peer,dm,fact), absent=save(peer,dm,other);
  const wiki=fact+"。周三傍晚会沿河慢跑，喜欢在下过雨的路面拍照。每个月会到旧城区的社区活动中心上课，在那里认识了几个同样喜欢做手工的朋友。";
  compile(peer,wiki);
  await t.test("a private Wiki can be the only source, even with the search path skipped",async()=>{
    assert.equal(mem.getPromptProfile(peer,{includeWikiSources:true}).wikiSources.length,2);
    const turn=await bridge(dm,"嗯");
    assert.ok(JSON.stringify([turn.text,turn.history]).includes(wiki));
    assert.doesNotMatch(turn.text,/MEMORIES/);
    shown(turn,[id]);
    assert.deepEqual(turn.touchMeta.recallLog.hits[0]._why,["private-wiki"]);
    assert.ok(!turn.seenMemIds.includes(absent));
    const duplicate=await bridge(dm,"咖啡口味");
    assert.equal(JSON.stringify([duplicate.text,duplicate.history]).split(fact).length,2);
    shown(duplicate,[id]);
    assert.equal(db.prepare("SELECT access_count AS n FROM memories WHERE id=?").get(id).n,0);
  });
  await t.test("an unbound legacy Wiki has no implicit sources, but an exact search hit counts",async()=>{
    assert.ok(mem.saveUserWikiCard(peer,wiki).ok);
    shown(await bridge(dm,"嗯"),[]);
    shown(await bridge(dm,"咖啡口味"),[id]);
  });
  await t.test("a shortened match does not renew a memory or enter the seen set",async()=>{
    const uid="11000421", key="private:"+uid;
    const long="紫藤花展的参观路线沿着长廊向东，"+"途经旧门楼和小溪再向北朝石桥方向步行，".repeat(7)+"终点是空谷亭";
    const longId=save(uid,key,long);
    const turn=await bridge(key,"紫藤花展的参观路线",uid);
    assert.match(turn.text,/\[MEMORIES\].*紫藤花展.*…/);
    assert.doesNotMatch(turn.text,/空谷亭/);
    shown(turn,[]);
    assert.equal(db.prepare("SELECT last_shown_at AS at FROM memories WHERE id=?").get(longId).at || 0,0);
  });
  await t.test("a multi-sentence source is credited once only when all parts reach the room",async()=>{
    const target="11000422",author="11000423";
    const multi="青梨读书的学校是南山大学。周六喜欢喝薄荷咖啡";
    mem.appendChatLog({chatKey:room,botId:bot,senderId:target,senderName:"青梨",text:"早上好"});
    mem.savePersonaPerson(target,{nickname:"青梨"});
    const multiId=save(target,room,multi,author);
    compile(target,multi+"。",room);
    const ask=text=>bridge(room,text,owner,{isOwner:true,convId:null,includePersona:true});
    const part=await ask("青梨的学校是什么");
    assert.match(part.text,/\[GROUP_WIKI\][\s\S]*南山大学/);
    assert.doesNotMatch(part.text,/薄荷咖啡/);
    assert.ok(part.sourceIds.has(author) && part.sourceIds.has(target));
    shown(part,[]);
    const offline=await ask("详细介绍一下青梨");
    assert.doesNotMatch(offline.text,/薄荷咖啡/);
    const withIntent=await makeIntroBridge();
    const full=await withIntent(room,"详细介绍一下青梨",owner,{isOwner:true,convId:null,includePersona:true});
    assert.match(full.text,/南山大学.*薄荷咖啡/);
    shown(full,[multiId]);
    assert.ok(full.sourceIds.has(author));
    const label=await ask("青梨是谁");
    assert.ok(label.sourceIds.has(target) && !label.sourceIds.has(author));
    shown(label,[]);
  });
});

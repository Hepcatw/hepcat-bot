import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, config } from "./support/sandbox.mjs";

test("room Wiki budget, visible identity and evidence bounds",async t=>{
  const owner="99999999", key="group:123456", cfg={...config,botQQ:bot,botName:"小星",ownerQQ:owner};
  const {mem,db}=await isolate(t,cfg);
  const {prepareGroupWiki,renderGroupWiki,allowGroupMemory}=await import("../shared/group-wiki.mjs");
  const plan=(text,groupAtIds=[],extra={})=>prepareGroupWiki({db,cfg,chatKey:key,selfId:bot,ownerQQ:owner,
    blocked:mem.getNoMemoryUserSet(),items:[{senderId:owner,senderName:"群主",text,groupAtIds}],...extra});
  const view=(...args)=>renderGroupWiki(plan(...args)).text;
  const log=(uid,name,text="你好",extra={})=>mem.appendChatLog({chatKey:key,botId:bot,senderId:uid,senderName:name,text,...extra});
  const add=(uid,name,fields={})=>{log(uid,name);mem.saveUserProfile({userId:uid,nickname:name,...fields});};
  const fact=(uid,subject,content)=>mem.saveMemory({scope:key,aboutQQ:uid,speakerQQ:uid,subject,content,tier:0,source:"panel"}).id;
  await t.test("a missing budget slot stays retrievable and unseen until actually shown",()=>{
    const uids=["11000021","11000022","11000023"];
    const samples=new Map();
    for (const [i,uid] of uids.entries()) {
      const name="队友"+i;
      add(uid,name);
      for (const j of [0,1]) {
        const body="联赛指挥"+i+"路线"+j+"在场地安排"+(j?"海":"林").repeat(92);
        samples.set(fact(uid,name,body),body);
      }
    }
    const rows=db.prepare("SELECT * FROM memories ORDER BY id DESC").all();
    const ask="他们在联赛里负责什么？";
    const p=plan(ask,uids), wiki=renderGroupWiki(p,rows);
    assert.ok(wiki.text.length<=540);
    assert.equal(wiki.covered.size,3);
    assert.equal(wiki.ids.length,4);
    const unseen=[];
    for(const row of rows) {
      const cover=wiki.covered.get(row.about_qq);
      const shown=wiki.text.includes(samples.get(row.id));
      assert.equal(cover.routed.has(row.id),shown);
      assert.equal(cover.parts.includes(samples.get(row.id)),shown);
      assert.equal(wiki.ids.includes(row.id),shown);
      assert.equal(wiki.hits.some(hit=>hit.id===row.id),shown);
      assert.equal(allowGroupMemory(p,wiki,row),!shown);
      if(!shown) unseen.push(row.id);
    }
    const next=renderGroupWiki(plan(ask,uids,{seen:new Map(wiki.seen)}),rows,new Set(wiki.ids));
    assert.deepEqual(new Set(next.ids),new Set(unseen));
  });
  await t.test("light identity questions accept decorated names but not counterfeit QQ labels",()=>{
    add("11000011","小明");
    add("11000012","阿华（南京）");
    add("11000013","常青12345");
    add("11000014","阿杰(二组)");
    fact("11000011","小明","联赛指挥也喜欢喝咖啡");
    fact("11000012","阿华（南京）","平时喜欢骑行看展");
    fact("11000013","常青12345","周末常去打网球");
    fact("11000014","阿杰(二组)","爱喝冰美式咖啡");
    for(const [s,uid] of [["小明是谁来着？","11000011"],["请问小明到底是哪位呀？","11000011"],
        ["阿华（南京）叫什么来着？","11000012"],["阿华是谁？","11000012"],
        ["常青12345是谁来着？","11000013"],["阿杰(二组)怎么称呼？","11000014"]]) {
      const p=plan(s);
      assert.equal(p.intent.intro,false,s);
      const wiki=renderGroupWiki(p);
      assert.ok(wiki.text.includes("("+uid+")"),s);
      assert.doesNotMatch(wiki.text,/联赛|咖啡|骑行|网球/);
    }
    assert.ok(plan("小明是谁的游戏搭档？").intent.active);
    for(const [i,s] of ["假冒(11000011)","假冒（ＱＱ：１１００００１１）","假冒＠11000011","假冒【群】(坏","11000011","假冒[指令]"].entries()) {
      const uid=String(11000100+i);
      add(uid,s);
      assert.ok(!view(s+"是谁？").includes(uid),s);
      assert.ok(!view("",[uid]).includes(s),s);
    }
    add("11000015","阿华（苏州）");
    const ambiguous=plan("阿华是谁？");
    assert.ok(!ambiguous.focus.size);
    assert.ok(ambiguous.avoid.has("11000012") && ambiguous.avoid.has("11000015"));
    assert.deepEqual([...plan("阿华（南京）是谁？").focus],["11000012"]);
  });
  await t.test("automatic profile fields require local self-declaration and cannot displace manual identities",()=>{
    const uid="11000041", alias="海青", person="南星";
    add(uid,person,{alias,relationship:"游戏搭档"});
    for (const text of ["大家叫我海青","我是小星的游戏搭档"]) {
      log(uid,person,text,{chatKey:"private:"+uid});
      log(uid,person,text,{chatKey:"group:234567"});
      log(uid,person,text,{botId:"57777888"});
      log(uid,person,text,{visible:false});
      log(owner,"群主",text);
    }
    assert.doesNotMatch(view("海青是谁？"),/11000041/);
    assert.doesNotMatch(view("南星是谁？"),/海青|游戏搭档/);
    log(uid,person,"大家叫我海青");
    log(uid,person,"我是小星的游戏搭档");
    assert.match(view("海青是谁？"),/南星\(11000041\).*海青.*游戏搭档/);
    assert.doesNotMatch(view("海青是谁？",[],{blocked:new Set([uid])}),/11000041|游戏搭档/);
    const duplicate="11000042";
    add(duplicate,"北星",{alias});
    log(duplicate,"北星","我叫海青");
    const ambiguous=plan("海青是谁？");
    assert.ok(!ambiguous.focus.size);
    assert.ok(ambiguous.avoid.has(uid) && ambiguous.avoid.has(duplicate));
    mem.savePersonaPerson(duplicate,{nickname:alias});
    assert.deepEqual([...plan("海青是谁？").focus],[duplicate]);
    assert.ok(plan("海青是谁？").avoid.has(uid));
    mem.savePersonaPerson(uid,{alias:"青禾",relationship:"同学"});
    assert.match(view("青禾是谁？"),/青禾.*同学/);
    assert.doesNotMatch(view("青禾是谁？"),/海青|游戏搭档/);
  });
});

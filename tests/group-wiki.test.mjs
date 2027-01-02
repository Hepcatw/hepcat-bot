import {makeIntroBridge} from "./support/intro-bridge.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {isolate,bot,config,peer} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

test("group Wiki source boundaries, account identity, control and expiry", async t=>{
  const owner="99999999", room="group:123456", other="group:234567";
  const {mem,db}=await isolate(t,{ownerQQ:owner,allowPrivateNonOwner:false});
  const {buildGroupWiki,prepareGroupWiki,applyIntroDecision,renderGroupWiki}=await import("../shared/group-wiki.mjs");
  const {compilePersonWikiCards}=await import("../shared/memory-distiller.mjs");
  const cfg={...config,botQQ:bot,ownerQQ:owner,allowPrivateNonOwner:false};
  const bridge=await makeBridge();
  const add=(uid,body,scope=room,extra={})=>mem.saveMemory({scope,subject:"测试组",tier:0,
    source:"panel",content:body,aboutQQ:uid,speakerQQ:uid,...extra}).id;
  const log=(uid,name,text,key=room,extra={})=>mem.appendChatLog({chatKey:key,senderId:uid,senderName:name,
    text,botId:bot,...extra});
  const view=(text,who=owner,opts={})=>buildGroupWiki({db,chatKey:room,selfId:bot,ownerQQ:owner,cfg,
    items:[{text,senderId:who,senderName:who===owner?"群主":"当场名片"}],blocked:mem.getNoMemoryUserSet(),...opts});
  const introduce=text=>{
    const plan=prepareGroupWiki({db,chatKey:room,selfId:bot,ownerQQ:owner,cfg,
      items:[{text,senderId:owner,senderName:"群主"}],blocked:mem.getNoMemoryUserSet()});
    assert.equal(plan.intent.intro,false);
    const result=applyIntroDecision(plan,"subject");
    assert.ok(result.uid);
    return renderGroupWiki(result.plan);
  };
  const mouse="11000011", similar="11000012", guest="11000013";
  log(mouse,"SWARM IT","晚上一起联赛");
  log(similar,"老鼠洗完头","今晚不参加");
  mem.savePersonaPerson(mouse,{nickname:"鼠",alias:"小鼠、小队长",relationship:"游戏搭档",impression:"不公开的评语"});
  mem.savePersonaPerson(similar,{nickname:"老鼠洗完头",relationship:"摄影同好"});
  const prior=add(mouse,"经常负责指挥联赛，周六组织训练。");
  assert.ok(prior);
  await t.test("a short nickname has boundaries and the room identity is explicit",()=>{
    for (const text of ["特别是 鼠，非得赖你","问 鼠 呢","鼠 在哪","小队长","swarm it"]) {
      const entry=view(text);
      assert.ok(entry.text.includes("鼠("+mouse+")"),text);
      assert.match(entry.text,/SWARM IT/);
      assert.match(entry.text,/游戏搭档/);
      assert.doesNotMatch(entry.text,/不公开的评语|好感度/);
      assert.ok(!entry.avoid?.has(mouse));
    }
    assert.ok(view("特别是 鼠，非得赖你").avoid.has(similar));
    for(const phrase of ["特别是鼠，非得赖你","问鼠呢","鼠在哪","仓鼠","松鼠","鼠标","老鼠洗完头","鼠年","松鼠在吃饭","[图片:叫鼠]","SWARM ITEM"])
      assert.ok(!view(phrase).text.includes(mouse),phrase);
    assert.ok(view("老鼠洗完头").text.includes(similar));
  });
  await t.test("only humans present in this account and room can supply a binding",()=>{
    for (const [uid,name] of [[owner,"私有主人"],[bot,"自己档案"],[guest,"历史档案"]])
      mem.savePersonaPerson(uid,{nickname:name,relationship:"特定隐私"});
    log(guest,"旧人","嗨",other);
    log(guest,"旧人","嗨",room,{botId:"57777888"});
    add(guest,"旧号码的残留证据");
    const text="问问私有主人、历史档案和自己档案";
    assert.doesNotMatch(view(text).text,/主人|历史|自己|特定隐私|残留/);
    assert.equal(view("鼠 呢",owner,{selfId:"55555555"}).text,"");
    assert.equal(view("鼠 呢",owner,{chatKey:"group:888888"}).text,"");
    assert.equal(view("鼠 呢",owner,{chatKey:"private:"+owner+":work"}).text,"");
    assert.equal(view("鼠 呢",owner,{cfg:{...cfg,ignoredBotIds:[mouse]}}).text,"");
    assert.equal(view("鼠 呢",owner,{cfg:{...cfg,accounts:{"57777888":{}}}}).text.includes(mouse),true);
  });
  await t.test("expired, future, ambiguous, disallowed and private evidence never crowds out useful old facts",()=>{
    const insert=db.prepare("INSERT INTO memories(bot_id,scope,subject,source,status,content,created_at,about_qq,speaker_qq,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?)");
    for(let i=0;i<40;i++) {
      insert.run(bot,other,"测试","panel","fact","别群消息"+i,Date.now()+i,mouse,mouse,"");
      insert.run(bot,room,"测试","panel","fact","过期资料"+i,Date.now()+i,mouse,mouse,"2020-01-01");
    }
    add(mouse,"仅限私下蓝鲸","private:"+mouse);
    add(mouse,"本人与小名","user:"+mouse);
    add(mouse,"跨库导入资料","global",{source:"import"});
    add(mouse,"后年才生效",room,{validFrom:"2099-01-01"});
    add(mouse,"日记专属",room,{source:"diary"});
    add(mouse,"被禁记的来源说过什么",room,{speakerQQ:guest});
    mem.saveUserWikiCard(mouse,"仅限私下蓝鲸。经常负责指挥联赛。跨库导入资料。");
    assert.doesNotMatch(view("叫鼠").text,/联赛|训练|私下|导入/);
    const {text}=view("鼠 平时怎么带队打联赛？",owner,{blocked:new Set([guest])});
    assert.match(text,/负责指挥联赛/);
    assert.doesNotMatch(text,/私下|本人与|别群|过期|导入|生效|日记|被禁记/);
    const second="11000014";
    mem.savePersonaPerson(second,{nickname:"鼠"});
    log(second,"小秦","早安");
    const clash=view("问 鼠 呢");
    assert.ok(!clash.text.includes(second) && !clash.text.includes(mouse));
    assert.ok([second,mouse].every(id=>clash.avoid?.has(id)));
    const explicit=view("",owner,{items:[{senderId:owner,text:"问 鼠 呢",groupAtIds:[second]}]});
    assert.ok(explicit.text.includes(second) && !explicit.avoid?.has(second));
    mem.setNoMemoryUser(second,true);
  });
  await t.test("ACP seen state is a fingerprint and only verified focus repeats",()=>{
    const first=view("鼠 呢");
    const seen=new Map(first.seen);
    assert.match(seen.get(mouse),/^[a-f0-9]{24}$/);
    const again=view("鼠 呢",owner,{seen});
    assert.ok(again.text.includes("鼠("+mouse+")"));
    assert.ok(again.text.length<first.text.length);
    const speaking=view("早",mouse);
    assert.equal(view("早",mouse,{seen:new Map(speaking.seen)}).text,"");
    assert.equal(view("鼠 呢",owner,{blocked:new Set([mouse])}).text.includes(mouse),false);
  });
  await t.test("a sole-room compilation can use its full paraphrase, but not DM headers or stale revisions",async()=>{
    const uid="11000051";
    mem.saveUserProfile({userId:uid,nickname:"私下小称呼",alias:"私下不用的外号",birthday:"10-26"});
    log(uid,"红枫","我养了一只叫甜甜的白猫");
    const id=add(uid,"红枫家有只白猫，叫甜甜。",room,{aboutName:"红枫"});
    const card="红枫养了一只小白猫，平常唤作甜甜。";
    let cost=0;
    const run=()=>compilePersonWikiCards(cfg,{userId:uid,force:true,customCompileFn:async block=>{
      assert.doesNotMatch(block,/私下|10-26/);
      assert.match(block,/红枫家/);
      cost++;
      return card;
    }});
    assert.equal((await run()).compiled,1);
    assert.doesNotMatch(view("红枫").text,/小白猫|甜甜|私下/);
    const one=introduce("详细介绍一下红枫").text;
    assert.ok(one.includes(card));
    assert.doesNotMatch(one,/私下|10-26/);
    assert.equal(cost,1);
    const identityOnly=(await bridge(room,"红枫是谁",owner)).text;
    // ACP's original visible chat contains the pet name. Inspect only the added sections.
    const additions=identityOnly.split(/\n(?=\[[A-Z_]+\])/u)
      .filter(x=>/^\[(?:GROUP_WIKI|MEMORIES|RELATIONS)\]/.test(x)).join("\n");
    assert.ok(additions.includes("红枫("+uid+")"));
    assert.doesNotMatch(additions,/甜甜|小白猫/);
    const withIntent=await makeIntroBridge();
    const unaudited=await withIntent(room,"详细介绍一下红枫",owner);
    assert.doesNotMatch(unaudited.text,/平常唤作/);
    assert.match(unaudited.text,/白猫.*甜甜/);
    const person=mem.listWikiCompileCandidates({userId:uid,force:true})[0];
    assert.ok(mem.saveUserWikiCard(uid,card,Date.now(),{
      person,version:mem.getForgetVersion(),room,audited:true,
    }).ok);
    const p=await withIntent(room,"详细介绍一下红枫",owner);
    assert.ok(p.text.includes(card));
    assert.doesNotMatch(JSON.stringify(p.history),/\[GROUP_WIKI\]|平常唤作/);
    assert.doesNotMatch((await bridge(other,"红枫是谁",owner)).text,/平常唤作/);
    assert.doesNotMatch((await bridge("private:"+owner,"红枫是谁",owner)).text,/\[GROUP_WIKI\]/);
    db.prepare("UPDATE memories SET content='小猫的名字叫小椰' WHERE id=?").run(id);
    assert.doesNotMatch(introduce("详细介绍一下红枫").text,/甜甜/);
    assert.match(introduce("详细介绍一下红枫").text,/小椰/);
  });
  await t.test("a mixed batch cannot publish private wording or leak a different person's header",async()=>{
    const ids=["11000052","11000053"];
    for(const [i,id] of ids.entries()) {
      log(id,"晚风"+i,"早啊");
      mem.saveUserProfile({userId:id,nickname:"晚风"+i,alias:"私有字段"+i});
      for (let j=0;j<3;j++) add(id,"晚风收藏各地明信片"+i+"编号"+j,i===1?"private:"+id:room);
    }
    let calls=0;
    const result=await compilePersonWikiCards(cfg,{force:true,maxPeople:12,customCompileFn:async (input,_instructions,joined)=>{
      calls++;
      const cards=Object.fromEntries(joined.split(",").map(id=>[id,"私有字段的描述只属于人物墙。这是一段额外的卡文。"]));
      return joined.includes(",") ? JSON.stringify({cards}) : cards[joined];
    }});
    assert.ok(result.compiled>=2 && calls>0);
    assert.doesNotMatch(view("晚风0").text,/收藏|私有|额外/);
    assert.doesNotMatch(introduce("详细介绍一下晚风0").text,/私有|额外/);
    assert.match(introduce("详细介绍一下晚风0").text,/收藏各地明信片/);
  });
  await t.test("an intervening wake word shared with a human alias never steals the follow-up",()=>{
    const namesake="11000072", witness="11000073";
    mem.savePersonaPerson(namesake,{nickname:"真人甲",alias:"哈哥",relationship:"同学"});
    log(namesake,"真人甲","晚上好");
    log(owner,"群主","特别是 鼠，非得赖你");
    log(witness,"同学乙","哈哥只是怕了");
    log(bot,"小哈","我怕鼠给我开个批斗会",room,{messageId:"91007",isBot:true});
    const quoteId=log(witness,"同学乙","@"+bot+" 昨天开了");
    const lastId=log(owner,"群主","你怎么不骂他回去");
    const items=[{senderId:witness,text:"@"+bot+" 昨天开了",replyToId:"91007",logId:quoteId},
      {senderId:owner,text:"你怎么不骂他回去",logId:lastId}];
    for (const botAliases of ["小哈，哈哥",["小哈","哈哥"]]) {
      const local={...cfg,botName:"小哈",botAliases};
      for(const turn of [items,items.slice(-1)]) {
        const w=view("",owner,{items:turn,cfg:local});
        assert.ok(w.text.includes("鼠("+mouse+")"));
        assert.ok(!w.text.includes(namesake));
        assert.ok(w.avoid?.has(similar));
      }
      assert.equal(view("哈哥只是怕了",owner,{cfg:local}).text,"");
      const direct=view("",owner,{cfg:local,items:[{senderId:owner,text:"哈哥",groupAtIds:[namesake]}]});
      assert.ok(direct.text.includes(namesake));
    }
  });
  await t.test("the anchor window respects resets, age, room, bot account and disabled replay",()=>{
    const anchor=log(owner,"主人","特别是 鼠，非得赖你");
    log(bot,"机器人","那问问老鼠洗完头",room,{isBot:true});
    assert.ok(view("你怎么不骂他回去").text.includes(mouse));
    assert.ok(!view("今天吃什么").text.includes(mouse));
    assert.ok(!view("他是谁",owner,{now:Date.now()+181000}).text.includes(mouse));
    assert.ok(!view("他是谁",owner,{cfg:{...cfg,workingMemoryTurns:0}}).text.includes(mouse));
    db.prepare("INSERT INTO chat_context(chat_key,bot_id,reset_after) VALUES(?,?,?) ON CONFLICT(chat_key,bot_id) DO UPDATE SET reset_after=excluded.reset_after")
      .run(room,bot,anchor);
    log(owner,"主人","特别是 鼠，非得赖你",other);
    log(owner,"主人","特别是 鼠，非得赖你",room,{botId:"55555555"});
    assert.ok(!view("他是谁").text.includes(mouse));
  });
  await t.test("manual corrections retire old identities only in affected groups; forgetting revokes them",()=>{
    const before=mem.getChatRevision(room);
    // Both room and other have valid group evidence for this person.
    const elsewhere="group:555000";
    const otherBefore=mem.getChatRevision(other), untouched=mem.getChatRevision(elsewhere);
    mem.upsertChatSession(room,"wiki-manual");
    mem.saveChatSessionSeenState(room,"wiki-manual",{profiles:view("鼠 呢").seen});
    assert.ok(mem.savePersonaPerson(mouse,{style:"私下风格",birthday:"12-20"}).ok);
    assert.equal(mem.getChatRevision(room),before);
    assert.ok(mem.savePersonaPerson(mouse,{nickname:"小松饼",alias:"团团"}).ok);
    assert.notEqual(mem.getChatRevision(room),before);
    assert.notEqual(mem.getChatRevision(other),otherBefore);
    assert.equal(mem.getChatRevision(elsewhere),untouched);
    assert.equal(db.prepare("SELECT seen_state_json FROM chat_sessions WHERE chat_key=?").get(room).seen_state_json,"");
    assert.ok(!view("鼠 呢").text.includes(mouse));
    assert.ok(view("团团").text.includes(mouse));
    const rev=mem.getChatRevision(room);
    assert.ok(mem.forgetMemoriesByQuery("小松饼",mouse).changed);
    assert.notEqual(mem.getChatRevision(room),rev);
    assert.ok(!view("小松饼").text.includes(mouse));
    mem.setNoMemoryUser(mouse,true);
    assert.ok(!view("团团").text.includes(mouse));
    mem.setNoMemoryUser(mouse,false);
    assert.ok(!view("团团").text.includes(mouse));
  });
  await t.test("only a small set is injected even when a message mentions an entire roster",()=>{
    const items=[];
    for(let i=0;i<10;i++) {
      const senderId=String(20000010+i), senderName="联赛成员"+i;
      mem.savePersonaPerson(senderId,{nickname:senderName,relationship:"队友"});
      add(senderId,"每周五固定打团。");
      items.push({senderId,senderName,text:"收到"});
    }
    const result=view("",peer,{items});
    assert.equal(result.seen.length,3);
    assert.ok(result.text.length<=540);
    assert.match(result.text,/联赛成员9/);
    assert.doesNotMatch(result.text,/联赛成员0/);
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {fixture,root,bot,peer,config} from "./support/sandbox.mjs";

const room="123456", elsewhere="234567", owner="99999999";
const mouse="10000021", lookalike="10000022", outsider="10000023", forgotten="10000024";
const at=qq=>({type:"at",data:{qq}});
const reply=id=>({type:"reply",data:{id:String(id)}});
const say=text=>({type:"text",data:{text}});
const card="霜松联赛指挥", speakerCard="银杉观星社成员", otherCard="霞浦摄影爱好者";
const schedule="习惯周六带队", team="红杉跑团", speakerTeam="流云攀岩队", debounceMs=543;

// Inspect what the real gateway passes to the model and what OneBot would
// deliver. In particular a typed @, a CQ tag and a real at segment differ.
if (process.argv[2]==="--group-wiki-child") {
  try {
    const result=await replay();
    await new Promise(resolve=>process.stdout.write(JSON.stringify(result),resolve));
    process.exit(0);
  } catch(err) {
    console.error(err);
    process.exit(1);
  }
}

test("group Wiki resolves nicknames, follow-ups and actual message destinations",async t=>{
  const {env}=fixture(t,{ownerQQ:owner,dryRun:false,paused:false,requireMentionInGroup:true,
    groupDebounceMs:debounceMs,maxGroupBatchItems:6,groupFollowUpReplies:0,groupChimeInProbability:0,
    ignoredBotIds:[],memoryDistillEnabled:true,memoryOnDemandTools:false,affinityEnabled:true});
  const r=spawnSync(process.execPath,["tests/group-wiki-gateway.test.mjs","--group-wiki-child"],{
    cwd:root,env,windowsHide:true,encoding:"utf8",timeout:30000,maxBuffer:4*1024*1024,
  });
  assert.equal(r.status,0,r.stderr || r.error?.message);
  const {turns,lookups,unexpected}=JSON.parse(r.stdout);
  const chain=turns.slice(0,3);
  const wiki=turn=>turn.text.split(/\n(?=\[[A-Z][A-Z_]*(?:\]|:|\s))/)
    .filter(s=>s.startsWith("[GROUP_WIKI]")).join("\n");
  const includes=(turn,value)=>assert.ok(wiki(turn).includes(value),"Turn "+turn.id+" missing "+value);
  const without=(turn,markers)=>{
    for(const marker of markers) {
      const leak=turn.text.split("\n").find(line=>line.includes(marker));
      const section=leak?.match(/^\[[A-Z_]+\]/)?.[0] || "prompt";
      assert.ok(!leak,"Turn "+turn.id+" unexpectedly includes "+marker+" in "+section);
    }
  };
  const mentions=(turn,marker)=>turn.text.split(marker).length-1;
  await t.test("an exact human-edited nickname supplies identity and the curated relationship",()=>{
    includes(chain[0],"[GROUP_WIKI]");
    includes(chain[0],"鼠("+mouse+") · SWARM IT · 游戏搭档");
    assert.ok(!wiki(chain[0]).includes("老鼠洗完头("+lookalike+")"),"a partial nickname match is not a second subject");
  });
  await t.test("the next two questions retain the mouse's identity without fetching interests",()=>{
    for(const turn of chain.slice(1)) {
      includes(turn,"[GROUP_WIKI]");
      includes(turn,"鼠("+mouse+")");
      assert.ok(!wiki(turn).includes("老鼠洗完头("+lookalike+")"),"wrong subject on turn "+turn.id);
    }
  });
  await t.test("casual chat, greetings and identity questions carry no facts through Wiki, memories or relations",()=>{
    const markers=[card,schedule,speakerCard,"周末组织观星",otherCard,"热衷海边摄影",team,speakerTeam,"青藤剧社","东堤夜游团"];
    for(const turn of [...turns.slice(0,9),turns[12]]) without(turn,markers);
    includes(turns[12],"鼠("+mouse+")");
    assert.deepEqual(turns[12].ats,[mouse]);
  });
  await t.test("a model-supplied wrong QQ or CQ mention never pings a bystander",()=>{
    for(const turn of chain) {
      assert.deepEqual(turn.ats.filter(uid=>uid!==mouse),[],"unexpected at on turn "+turn.id);
      assert.ok(!turn.quotes.includes("602"),"unrequested quote on turn "+turn.id);
      assert.ok(!turn.logged.includes(lookalike),"wrong number persisted on turn "+turn.id);
      assert.equal(turn.logged,turn.delivered);
    }
    assert.deepEqual(chain.map(t=>t.logged),["别赖我啦","这次真不怪我","我记得呀"]);
  });
  await t.test("an intentional quote and a real user mention can address the other person",()=>{
    const quoted=turns[3],mentioned=turns[5];
    includes(quoted,"[GROUP_WIKI]");
    includes(quoted,"老鼠洗完头("+lookalike+")");
    includes(mentioned,"老鼠洗完头("+lookalike+")");
    assert.deepEqual(quoted.quotes,["602"]);
    assert.deepEqual(quoted.ats,[lookalike]);
    assert.deepEqual(mentioned.ats,[lookalike]);
    assert.ok(quoted.logged.includes("@"+lookalike) && mentioned.logged.includes("@"+lookalike));
    assert.ok(lookups.length<=1 && lookups.every(x=>x==="602"),"only the normal quoted-message lookup is allowed");
  });
  for(const [i,anchor] of [[4,"quoted speaker"],[6,"owner's real mention"]]) {
    await t.test("a follow-up after the "+anchor+" refers to the new subject and lets the bot ping them",()=>{
      const turn=turns[i];
      includes(turn,"老鼠洗完头("+lookalike+")");
      assert.ok(!wiki(turn).includes("鼠("+mouse+")"),"an older reference overrode the new subject");
      assert.ok(!wiki(turn).includes(otherCard));
      assert.deepEqual(turn.ats,[lookalike]);
      assert.ok(turn.logged.includes("@"+lookalike));
    });
  }
  await t.test("specific inquiry, paraphrased follow-up and introduction use the same grounded league fact",()=>{
    const details=turns.slice(9,12);
    for(const turn of details) {
      includes(turn,"鼠("+mouse+")");
      without(turn,[speakerCard,speakerTeam,otherCard,"热衷海边摄影","周末组织观星"]);
    }
    for(const turn of details.slice(0,2)) without(turn,[team]);
    // Inspect the complete model input: an additional copy in [MEMORIES]
    // would defeat reuse even if [GROUP_WIKI] itself had been deduplicated.
    includes(details[0],card);
    if(config.agentBackend==="acp") {
      assert.equal(new Set([...chain,...details,turns[12]].map(t=>t.session)).size,1);
      assert.deepEqual(details.map(t=>mentions(t,card)),[1,0,0]);
      // An offline introduction cannot release unasked details. The
      // schedule stays available on a subsequent explicit topic request.
      assert.equal(details.reduce((n,t)=>n+mentions(t,schedule),0),0);
      assert.equal(mentions(turns[13],schedule),1);
      without(turns[13],[card,otherCard,speakerCard]);
    } else {
      for(const turn of details) includes(turn,card);
      assert.deepEqual(details.map(t=>mentions(t,card)),[1,1,1]);
      assert.equal(mentions(details[2],schedule),1);
    }
  });
  await t.test("owner data, opted-out people and unrelated rooms stay isolated",()=>{
    for(const turn of turns) {
      assert.ok(!/私人星图|主人专属关系|不可公开昵称|禁记私密|远群专属|同名外群|蓝石私聊笔记|另一账号名片/.test(turn.text),"unexpected private marker on turn "+turn.id);
    }
    const otherRoom=turns[8];
    assert.ok(!otherRoom.text.includes("鼠("+mouse+")") && !otherRoom.text.includes(card));
    assert.deepEqual(turns.map(t=>t.group),[...Array(8).fill(room),elsewhere,...Array(5).fill(room)]);
    assert.deepEqual(unexpected,[]);
  });
});

async function replay() {
  const {default:fs}=await import("node:fs");
  const {default:path}=await import("node:path");
  const {default:os}=await import("node:os");
  const {default:children}=await import("node:child_process");
  const {syncBuiltinESMExports}=await import("node:module");
  const {setTimeout:wait}=await import("node:timers/promises");
  const base=process.env.HEPCAT_TEST_TEMP;
  assert.ok(base && base===process.env.HEPCAT_DATA_DIR && base===process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  assert.ok(fs.existsSync(path.join(base,".fixture")));
  os.homedir=()=>base;
  children.spawn=children.exec=children.execFile=()=>{throw Error("No external services in the Wiki fixture");};
  syncBuiltinESMExports();
  // Only shorten the fixture's group buffer delay. The application still
  // performs its normal grouping, cooldown, dispatch and receipt handling.
  const timer=globalThis.setTimeout;
  globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===debounceMs?5:ms,...args);
  console.log=()=>{};
  const {AcpClient}=await import("../shared/acp-client.mjs");
  const sent=[],prompts=[],lookups=[],unexpected=[],turns=[];
  let sequence=0,answer="",ws;
  Object.assign(AcpClient.prototype,{
    async createSession(){return "wiki-"+(++sequence);},
    async loadSession({sessionId}){return sessionId;},
    async prompt(session,text,opts){
      prompts.push({session,text});
      return {text:answer,effectiveModel:opts.model,usage:{inputTokens:50,outputTokens:7,totalTokens:57}};
    },
  });
  globalThis.fetch=async(url,init={})=>{
    const api=new URL(url).pathname;
    if(api==="/get_login_info") return Response.json({data:{user_id:Number(bot),nickname:"测试账号"}});
    if(api==="/get_group_list") return Response.json({data:[]});
    if(api==="/") return new Response("mock");
    if(api==="/v1/responses") {
      const body=JSON.parse(init.body);
      const content=x=>typeof x==="string"?x:Array.isArray(x)?x.map(content).join("\n"):String(x?.text || "");
      const input=typeof body.input==="string"?body.input:body.input.map(m=>content(m.content)).join("\n");
      prompts.push({text:[body.instructions,input].join("\n")});
      return Response.json({model:body.model,output_text:answer,usage:{input_tokens:50,output_tokens:7,total_tokens:57}});
    }
    if(api==="/get_msg") {
      const id=String(JSON.parse(init.body).message_id);
      lookups.push(id);
      assert.equal(id,"602");
      return Response.json({data:{message_type:"group",message_id:602,group_id:Number(room),user_id:Number(lookalike),
        sender:{card:"老鼠洗完头",user_id:Number(lookalike)},message:[say("今晚有空拍照")] }});
    }
    if(api==="/send_group_msg") {
      sent.push(JSON.parse(init.body));
      return Response.json({data:{message_id:8000+sent.length}});
    }
    if(api==="/send_private_msg" && /网关已重启就绪/.test(init.body)) return Response.json({data:{message_id:7999}});
    unexpected.push(api);
    throw Error("Blocked "+api);
  };
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1;
    static CLOSED=3;
    readyState=1;
    constructor(){super();ws=this;queueMicrotask(()=>this.dispatchEvent(new Event("open")));}
    close(){this.readyState=3;}
  };
  const mem=await import("../shared/memory.mjs");
  const db=mem.getDb();
  function person(uid,mid,name,patch,fact,wiki,gid=room) {
    const scope="group:"+gid;
    assert.ok(mem.appendChatLog({chatKey:scope,botId:bot,messageId:mid,senderId:uid,senderName:name,
      text:uid===lookalike?"今晚有空拍照":"大家晚上好"}));
    assert.ok(mem.savePersonaPerson(uid,patch,{ownerQQ:owner}).ok);
    assert.ok(mem.saveMemory({scope,content:fact,subject:name,aboutQQ:uid,speakerQQ:uid,source:"panel",tier:0}).id);
    assert.ok(mem.saveUserWikiCard(uid,wiki).ok);
  }
  assert.ok(mem.saveMemory({scope:"private:"+mouse,subject:"鼠",content:"蓝石私聊笔记从来不对外展示。",aboutQQ:mouse,speakerQQ:mouse,source:"panel",tier:0}).id);
  person(mouse,601,"SWARM IT",{nickname:"鼠",relationship:"游戏搭档"},card+"，习惯周六带队。",card+"，习惯周六带队。蓝石私聊笔记从来不对外展示。");
  const manual=JSON.parse(db.prepare("SELECT owner_fields_json FROM user_profiles WHERE user_id=?").get(mouse).owner_fields_json);
  assert.ok(manual.includes("nickname") && manual.includes("relationship"));
  // The quote is unique only within the account and the room. Never resolve
  // the first matching message_id from another account or another chat.
  assert.ok(mem.appendChatLog({chatKey:"group:"+room,botId:"10000002",messageId:602,senderId:outsider,senderName:"另一账号名片",text:"晚安"}));
  assert.ok(mem.appendChatLog({chatKey:"group:"+elsewhere,botId:bot,messageId:602,senderId:outsider,senderName:"访客",text:"晚安"}));
  // Lexical matches deliberately overlap a casual follow-up and quoted text.
  // Neither is a request to recall the speaker's unrelated activities.
  const incidental=(uid,subject,content)=>mem.saveMemory({scope:"group:"+room,subject,content,aboutQQ:uid,speakerQQ:uid,source:"panel",tier:0});
  assert.ok(incidental(peer,"小林","小林在青藤剧社排练过台词「你怎么不骂他回去」。").id);
  assert.ok(incidental(lookalike,"老鼠洗完头","东堤夜游团的通知写着今晚有空拍照。").id);
  person(lookalike,602,"老鼠洗完头",{nickname:"老鼠洗完头",relationship:"摄影同好"},otherCard+"，热衷海边摄影。",otherCard+"，热衷海边摄影。");
  person(peer,603,"小林",{nickname:"小林",relationship:"冒险队友"},speakerCard+"，周末组织观星。",speakerCard+"，周末组织观星。");
  assert.ok(mem.saveRelation({chatKey:"group:"+room,subjName:"小林",subjQQ:peer,pred:"加入",objName:speakerTeam,speakerQQ:peer}).ok);
  assert.ok(mem.saveRelation({chatKey:"group:"+room,subjName:"鼠",subjQQ:mouse,pred:"加入",objName:team,speakerQQ:mouse}).ok);
  person(outsider,604,"外群访客",{nickname:"鼠",relationship:"同名外群"},"远群专属资料", "远群专属人物资料。",elsewhere);
  person(forgotten,605,"禁记私密群卡",{nickname:"禁记私密昵称"},"禁记私密资料","禁记私密卡片。");
  mem.setNoMemoryUser(forgotten,true);
  assert.ok(mem.savePersonaPerson(owner,{nickname:"不可公开昵称",relationship:"主人专属关系"},{ownerQQ:owner}).ok);
  assert.ok(mem.saveMemory({scope:"private:"+owner,subject:"管理员",content:"私人星图收藏",aboutQQ:owner,speakerQQ:owner,source:"panel",tier:0}).id);
  assert.ok(mem.saveUserWikiCard(owner,"私人星图保存在主人的抽屉里。").ok);
  const until=async fn=>{
    const deadline=performance.now()+6000;
    while(!fn()){
      if(performance.now()>deadline)throw Error("Offline timeout "+JSON.stringify({requests:prompts.length,sent:sent.length,unexpected}));
      await wait(5);
    }
  };
  const logged=db.prepare("SELECT text FROM chat_log WHERE message_id=? AND bot_id=? AND chat_key=? AND is_bot=1");
  const turn=async(message,output,uid=peer,gid=room)=>{
    const n=turns.length,id=701+n;
    answer=output;
    const evt={self_id:bot,user_id:uid,message_id:id,message:[at(bot),say(" "),...message],post_type:"message",
      sender:{card:uid===owner?"群主":uid===peer?"小林":uid==="10000026"?"小唐":"小陈"},message_type:"group",group_id:Number(gid)};
    ws.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
    const read=()=>logged.get(String(8001+n),bot,"group:"+gid);
    await until(read);
    assert.equal(prompts.length,n+1);
    assert.equal(sent.length,n+1);
    const to=type=>sent[n].message.filter(s=>s.type===type).map(s=>String(type==="at"?s.data.qq:s.data.id));
    const delivered=sent[n].message.map(s=>s.type==="at"?"@"+s.data.qq:s.type==="text"?s.data.text:"").join("").trim();
    turns.push({id,...prompts[n],ats:to("at"),quotes:to("reply"),group:String(sent[n].group_id),logged:read().text,delivered});
  };
  await import("../sidecars/gateway/gateway.mjs");
  await until(()=>ws);
  await turn([say("特别是 鼠，非得赖你")],"@"+lookalike+" 别赖我啦");
  await turn([say("你怎么不骂他回去")],"[CQ:at,qq="+lookalike+"] 这次真不怪我");
  await turn([say("那你说他是谁")],"@"+lookalike+" 我记得呀");
  await turn([reply(602),say("这位怎么称呼")],"<reply:602>@"+lookalike+" 你好");
  await turn([say("那他是谁")],"@"+lookalike+" 我知道这位");
  await turn([say("鼠说，和 "),at(lookalike),say(" 打个招呼")],"@"+lookalike+" 早上好",owner);
  await turn([say("那他是谁")],"@"+lookalike+" 我记得呀",owner);
  // The fifth consecutive reply puts the first speaker on the normal
  // ping-pong cooldown. A different member asks the privacy question.
  await turn([at(owner),say(" 和 "),at(forgotten),say(" 呢")],"不确定呢","10000025");
  await turn([say("刚才说的是谁呀")],"没听清楚",owner,elsewhere);
  // No synthetic answer includes the fact or its schedule. A later match
  // can only have come from retrieval, never from replaying the response.
  await turn([say("鼠 在联赛里负责什么？")],"我知道他的分工。","10000026");
  await turn([say("他在比赛里担任什么职位？")],"明白你的意思。","10000026");
  await turn([say("详细介绍一下 鼠")],"好，我来讲讲。","10000026");
  await turn([say("跟 鼠 打个招呼")],"@"+mouse+" 早呀","10000026");
  await turn([say("鼠 周六带队有什么习惯？")],"我知道了。","10000028");
  return {turns,lookups,unexpected};
}

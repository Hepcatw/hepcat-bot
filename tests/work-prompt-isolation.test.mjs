import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolate, root, bot, peer } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

const dm = "private:"+peer, work = dm+":work", group = "group:123456";
const persona = Object.freeze({
  id:"gemini-cat", name:"Gemini 猫猫 (Gemini 娘)",
  body:"小基米，测试外观。精明不上当，有人挑拨就调转矛头。喜欢简短聊天，别人之间的不用管，示例群聊句。认真时很靠谱。"
});
const owner = { ownerQQ:peer, isOwner:true, persona };
const scenes = {chat:"", chime_in:"潜水插话", follow_up:"余温接话", name_mention:"提及名字"};

test("Jimi work, ordinary DM and group prompts stay separate across sessions", async t => {
  const {mem,base}=await isolate(t,{
    ownerQQ:peer, workingMemoryTurns:10, firstTurnRecentContextLines:20, maxRecentContextLines:10,
    maxDirectMsgChars:160, maxMsgChars:120, dryRun:false,
    crossSessionEnabled:true, crossSessionMaxHours:24, crossSessionMaxChars:400, maxMemoriesPerTurn:4,
    memoryShortTermEnabled:true, episodicMemoryEnabled:true, assocEnabled:true, assocExtraSlots:2,
  });
  const {syncCatWorkspace,getCatWorkspaceDir}=await import("../shared/workspace.mjs");
  const {createContextPromptBuilder}=await import("../sidecars/gateway/lib/context-prompt.mjs");
  assert.ok(getCatWorkspaceDir().startsWith(base+path.sep));
  assert.equal(fs.existsSync(path.join(root,"rules","AGENTS.md")),false);
  const {wsDir}=syncCatWorkspace(persona);
  const read=name=>fs.readFileSync(path.join(wsDir,".agents","agents","hepcat-"+name+".md"),"utf8");
  const workAgent=read("owner"), chatAgent=read("chat");
  const build=await makeBridge();

  await t.test("owner declares only built-ins, with MCP supplied independently by ACP",()=>{
    const tools=workAgent.split("tools:\n")[1].split("mainAgent:")[0].trim().split("\n").map(s=>s.trim().slice(2));
    assert.deepEqual(tools,["read_file","write_file","edit_file","run_command","manage_task","search_web"]);
    assert.doesNotMatch(workAgent.split("---")[1],/call_mcp_tool|agy-fast|mcpServers/);
    assert.doesNotMatch(chatAgent,/call_mcp_tool|agy-fast/);
    assert.doesNotMatch(read("bg"),/call_mcp_tool|agy-fast/);
    for(const part of ["小基米","Gemini 猫娘","老大","傲娇","喵","测试","phonectl --help",
      "/mnt/android-tmp/phone-screen.png","/mnt/projects/","/opt/hepcat-gpt","/data/adb","/dev/block","/system"]) {
      assert.ok(workAgent.includes(part),part);
    }
    assert.doesNotMatch(workAgent,/测试外观|挑拨|示例群聊句|<mem:|<sticker:|<react:|gen-image|NO_REPLY|交接摘要|\|\|\|/);
    assert.match(chatAgent,/小基米，测试外观。精明不上当/);
    assert.match(chatAgent,/喜欢简短聊天。认真时很靠谱。/);
    assert.doesNotMatch(chatAgent,/挑拨|示例群聊句|<react:|@QQ号|群聊无 @/);
    assert.match(chatAgent,/<reply:.*<sticker:.*<draw:.*ref\|/);
    assert.match(chatAgent,/<mem:级别\|内容>/);
    t.diagnostic("owner agent characters="+[...workAgent].length+
      ", work section characters="+[...workAgent.slice(workAgent.indexOf("## 工作模式"))].length);
  });

  await t.test("resync corrects stale MCP dispatcher entries without changing chat or background",()=>{
    const ownerPath=path.join(wsDir,".agents","agents","hepcat-owner.md");
    const bg=read("bg");
    fs.writeFileSync(ownerPath,workAgent.replace("  - search_web\n","  - search_web\n  - call_mcp_tool\n"));
    assert.match(read("owner"),/call_mcp_tool/);
    const changed=syncCatWorkspace(persona);
    assert.equal(changed.ownerAgentChanged,true);
    assert.equal(read("owner"),workAgent);
    assert.equal(read("chat"),chatAgent);
    assert.equal(read("bg"),bg);
    assert.equal(syncCatWorkspace(persona).ownerAgentChanged,false);
  });

  const say=(chatKey,text)=>mem.appendChatLog({chatKey,botId:bot,senderId:peer,senderName:"小桥",text});
  say(dm,"普通私聊旧记录");
  say(work,"历史工作记录");
  say(group,"咖啡口味的群聊讨论");
  mem.saveUserProfile({userId:peer,alias:"仅私聊别称",impression:"普通印象"});
  mem.saveUserWikiCard(peer,"普通人物卡");
  mem.saveRelation({chatKey:dm,subjName:"小桥",subjQQ:peer,pred:"住在",objName:"测试镇"});
  for (const key of [dm,work]) {
    mem.saveChatImpression({chatKey:key,shortTerm:"印象"+key,shortTermThrough:Date.now()});
  }
  for(const [scope,subject] of [[dm,"普通事实"],[work,"工作事实"],["user:"+peer,"跨范围事实"]]) {
    mem.saveMemory({scope,content:"咖啡口味"+subject,aboutQQ:peer,subject:"小桥"});
  }
  const query="检查咖啡口味模块的构建";
  await t.test("ordinary DMs still receive relevant profile, recent chat, facts and scoped relations",async()=>{
    const direct=await build(dm,query,peer,owner);
    for(const part of ["[PROFILES]","普通人物卡","[MEMORIES]","普通事实","[SHORT_TERM]","[RECENT]","普通私聊旧记录","测试镇"]) {
      assert.ok(direct.text.includes(part),part);
    }
    assert.doesNotMatch(direct.text,/工作事实|历史工作记录|群聊补充|SCENE:|示例群聊句/);
  });

  await t.test("fresh, continuing and reopened work send only the current request and explicit material",async()=>{
    const extraContext="[QUOTED 被引用的原消息]\n- [msg=error] 测试失败\n[VIDEOS 请 read_file 查看]\n- /tmp/demo.mp4";
    const msg="[QQ_BRIDGE] "+work+" isOwner=true\n- [msg=now 老大] 小桥("+peer+"): "+query;
    for(const [convId,attachments] of [[null,""],["work-a",extraContext],["work-a",""],[null,extraContext],["work-b",""]]) {
      const got=await build(work,query,peer,{...owner,convId,includePersona:!convId,extraContext:attachments});
      assert.equal(got.text,msg+(attachments?"\n"+attachments:""));
      for(const field of ["seenLogIds","seenMemIds","seenProfiles","seenExtras","history"]) assert.deepEqual(got[field],[]);
      assert.equal(got.touchMeta,null);
    }
    const ctx=createContextPromptBuilder({getSelfId:()=>bot, resolveContextBudgets:cfg=>cfg});
    assert.deepEqual(ctx.buildProactiveContext(work,"work-b"),{lines:[],seenLogIds:[]});
  });

  await t.test("group opening is sent once per fresh session and only relevant turns carry a scene",async()=>{
    for(const id of ["group-1","group-2"]) {
      for(const [i,[mode,scene]] of [["chat",""],...Object.entries(scenes)].entries()) {
        const opening=i===0;
        const sent=await build(group,"测试消息",peer,{persona,ownerQQ:peer,turnMode:mode,
          convId:opening?null:id,includePersona:opening,chimeHint:"不要透传的触发提示",
          items:[{senderId:peer,senderName:"小桥",text:"测试消息",mentionedSelf:mode==="chat",messageId:"now"}]});
        for (const part of ["[群聊补充]","有人挑拨就调转矛头。","示例群聊句","<react:","@QQ号","群聊无 @"]) {
          assert.equal(sent.text.split(part).length-1,Number(opening),part);
        }
        assert.equal(sent.text.includes("[msg=now @ 老大]"),mode==="chat");
        assert.deepEqual(sent.text.match(/\[SCENE: [^\]]+\]/g)||[],scene?["[SCENE: "+scene+"]"]:[]);
        assert.doesNotMatch(sent.text,/不要透传|普通人物卡|普通事实|工作事实|历史工作记录/);
      }
    }
    assert.equal(read("chat"),chatAgent);
  });

  await t.test("switching personas never hardcodes Jimi into another agent",async()=>{
    const other={id:"other",name:"演示角色",body:"另一张角色卡，有人挑拨就调转矛头。"};
    syncCatWorkspace(other);
    for (const name of ["owner","chat"]) {
      const agent=read(name);
      assert.ok(agent.includes(other.body));
      assert.doesNotMatch(agent,/小基米|Gemini 猫娘/);
    }
    const first=await build(group,"新消息",peer,{persona:other});
    assert.doesNotMatch(first.text,/挑拨|示例群聊句/);
    syncCatWorkspace(persona);
    assert.equal(read("chat"),chatAgent);
    assert.equal(read("owner"),workAgent);
  });

  await t.test("truncated previews and direct messages stay pending, including after a cold first turn",async()=>{
    const {rememberLiveTurn}=await import("../sidecars/gateway/lib/session-reset.mjs");
    const {flushRotationMemory}=await import("../shared/rotation-memory.mjs");
    const {loadConfig}=await import("../shared/config.mjs");
    const cfg=loadConfig(), key="group:234567", uid="10000055", session="mock-acp";
    const sessions=new Map(), client={proc:{},prompt:async()=>({text:'{"facts":[]}'})};
    let seq=0;
    const record=(text,mentionedSelf=false)=>{
      const msg={senderId:uid,senderName:"小白",text,messageId:String(++seq),mentionedSelf};
      return {...msg,logId:mem.appendChatLog({...msg,botId:bot,chatKey:key})};
    };
    const send=async(items,convId)=>{
      const built=await build(key,"",uid,{items,convId,includePersona:!convId});
      const live=rememberLiveTurn(sessions,key,session,{cfg,client,model:"mock",revision:"0",
        batchItems:items,seenLogIds:built.seenLogIds,evidenceLogIds:built.evidenceLogIds,eligible:true});
      return {built,live};
    };
    const old=record("早先的群聊消息");
    const initial=record("早".repeat(160)+"我喜欢蓝莓",true);
    const first=await send([initial],null);
    assert.ok(first.built.seenLogIds.includes(old.logId));
    assert.doesNotMatch(first.built.text,/蓝莓/);
    assert.equal(first.live.evidenceIds.size,0);
    const completePreview=record("整".repeat(120));
    const clippedPreview=record("截".repeat(120)+"我喜欢火龙果");
    const clippedDirect=record("长".repeat(160)+"我喜欢蜜柚",true);
    const completeDirect=record("我喜欢吃苹果".padEnd(160,"甜"),true);
    const {built,live}=await send([clippedDirect,completeDirect],session);
    assert.ok(built.seenLogIds.includes(clippedPreview.logId));
    assert.ok(built.seenLogIds.includes(clippedDirect.logId));
    assert.doesNotMatch(built.text,/火龙果|蜜柚/);
    assert.ok(built.text.includes(completePreview.text) && built.text.includes(completeDirect.text));
    assert.deepEqual([...live.evidenceIds],[completePreview.logId,completeDirect.logId]);
    mem.upsertChatSession(key,session,"mock",2);
    const result=await flushRotationMemory({chatKey:key,cfg,existing:mem.getChatSession(key),
      reason:"group_hard_limit",client,model:"mock",evidenceIds:live.evidenceIds});
    assert.equal(result.skipped,undefined);
    const pending=mem.getChatLogsAfter(key,mem.getDistillCursor(key).lastLogId,50,undefined,true);
    assert.deepEqual(pending.map(row=>row.id),[old,initial,completePreview,clippedPreview,clippedDirect,completeDirect].map(m=>m.logId));
  });
});

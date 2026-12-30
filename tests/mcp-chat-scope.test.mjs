import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import vm from "node:vm";
import {bot,peer,root,isolate} from "./support/sandbox.mjs";

function requests(env,options,steps) {
  const input=steps.map(([method,params={}],i)=>JSON.stringify({jsonrpc:"2.0",id:i+1,method,params})).join("\n")+"\n";
  const r=spawnSync(process.execPath,["tests/support/mcp-fixture.mjs",...(options.args||[])],{
    cwd:root,env:{...env,...options.env},input,windowsHide:true,encoding:"utf8",timeout:15000,maxBuffer:4*1024*1024});
  assert.equal(r.status,0,r.stderr || r.error?.message);
  const rows=r.stdout.trim().split("\n").map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id);
  assert.deepEqual(rows.map(row=>row.id),steps.map((_,i)=>i+1));
  for(const row of rows)assert.ok(!row.error,JSON.stringify(row.error));
  return rows.map(row=>row.result);
}
const call=(name,args={})=>["tools/call",{name,arguments:args}];

test("only the management process can look up social records",async t=>{
  const owner="99999999",dm="private:"+owner,group="group:123456",other="group:234567";
  const {mem,env}=await isolate(t,{ownerQQ:owner});
  mem.saveUserProfile({userId:owner,nickname:"合成用户",impression:"仅合成管理信息"});
  mem.appendChatLog({botId:bot,chatKey:dm,senderId:owner,text:"管理员可见记录"});
  mem.appendChatLog({botId:bot,chatKey:other,senderId:peer,text:"另一个群的记录"});
  const saved=mem.saveMemory({scope:dm,subject:"合成用户",content:"咖啡口味是红糖拿铁",aboutQQ:owner,speakerQQ:owner});
  assert.ok(saved.id);
  const lookups=[
    call("qq_chat_history",{chatKey:dm,action:"list",includeAvatars:false}),
    call("qq_profile_get",{userId:owner}),
    call("qq_memory_search",{query:"咖啡口味",allowedScopes:[dm]}),
    call("qq_chat_history",{chatKey:other,action:"list",includeAvatars:false}),
  ];
  const untrusted=[
    ...lookups,call("qq_memory_search",{query:"咖啡",whereKey:group,allowedScopes:["*"],allowUnscoped:true}),
    call("qq_persona_wall_person",{userId:owner}),call("qq_memory_list",{scope:group}),
    call("qq_profile_get",{userId:peer}),call("qq_chat_history",{chatKey:group}),
    call("qq_profile_get",{userId:bot}),call("qq_get_status",{summaryOnly:true}),
  ];
  const {blockUser,unblockUser}=await import("../shared/safety-guard.mjs");
  const denied="14444555";
  mem.appendChatLog({chatKey:group,botId:bot,senderId:denied,text:"曾经发过言"});
  mem.saveChatImpression({chatKey:group,vibe:"旧的气氛",sourceIds:[denied]});
  blockUser(denied,{category:"test"});
  const update=call("qq_memory_impression_save",{chatKey:group,vibe:"旧的气氛",topics:"本月一起赏花",overwrite:true});
  untrusted.push(update);
  const panel={HEPCAT_MCP_MODE:"authenticated-panel",HEPCAT_WEB_TOKEN:"synthetic"};
  for (const mode of [{args:["--mode=chat"],env:panel},{env:{HEPCAT_MCP_MODE:"chat"}}]) {
    const [listed,resources,stickers,...results]=requests(env,mode,[
      ["tools/list"],["resources/list"],call("qq_sticker_list",{limit:4,includePreview:true}),...untrusted]);
    assert.deepEqual(listed.tools.map(tool=>tool.name),["qq_sticker_list"]);
    assert.deepEqual(resources.resources,[]);
    assert.ok(stickers.structuredContent?.ok);
    assert.doesNotMatch(JSON.stringify(stickers),/previewDataUri|filePath|sourceChat|source_chat|file:\/\/|note"|url"/);
    for(const result of results) {
      assert.equal(result.isError,true);
      assert.equal(result.structuredContent,undefined);
      assert.doesNotMatch(JSON.stringify(result),/合成用户|另一个群|拿铁|管理员可见/);
    }
  }
  assert.equal(mem.getPromptImpression(group),null);
  for(const mode of [{env:panel},{env:{HEPCAT_MCP_MODE:"panel"}}]) {
    const [result]=requests(env,mode,[update]);
    assert.equal(result.structuredContent?.ok,true);
    assert.equal(mem.getPromptImpression(group).topics,"本月一起赏花");
    assert.equal(mem.getPromptImpression(group).vibe,"");
    const [listing,history,profile,search,another]=requests(env,mode,[["tools/list"],...lookups]);
    for(const [,params] of lookups)assert.ok(listing.tools.some(tool=>tool.name===params.name));
    assert.match(JSON.stringify(history.structuredContent),/管理员可见记录/);
    assert.match(JSON.stringify(another.structuredContent),/另一个群的记录/);
    assert.equal(profile.structuredContent.profile.nickname,"合成用户");
    assert.ok(search.structuredContent.memories.some(m=>m.id===saved.id));
  }
  unblockUser(denied);
  assert.equal(mem.getPromptImpression(group).vibe,"旧的气氛");
});

test("the public sticker catalog searches only its safe display labels",()=>{
  const mcp=fs.readFileSync(new URL("../mcp/server.mjs",import.meta.url),"utf8");
  const source=mcp.slice(mcp.indexOf("const PUBLIC_EMOTIONS="),mcp.indexOf("async function handleToolCall"));
  const listStickers=query=>{
    assert.equal(query,"");
    return [{id:"custom:1",note:"仅管理员标签",tags:"微光私名 开心",sourceChat:"private:"+peer},
      {id:"ab112233",category:"加油",filePath:"私下路径",description:"内部资料",tags:"另一个群"},
      {id:"builtin:public",source:"builtin",name:"打招呼",url:"内部地址",tags:"你好"}];
  };
  const view=vm.runInNewContext(source+"\nchatStickers",{listStickers},{timeout:1000});
  const labels=JSON.stringify(view(""));
  assert.match(labels,/开心/);
  assert.match(labels,/加油/);
  assert.match(labels,/打招呼/);
  assert.doesNotMatch(labels,/管理员|微光|私下|内部|另一个群|private:/);
  assert.equal(view("仅管理员标签").length,0);
  assert.equal(view("开心").length,1);
});

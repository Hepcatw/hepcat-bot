import assert from "node:assert/strict";
import test from "node:test";
import {spawnSync} from "node:child_process";
import {fixture,root,bot,peer} from "./support/sandbox.mjs";

const owner="99999999", old="黑松咖啡口味是海盐拿铁", revised="黑松咖啡口味是海盐拿铁，通常不加冰";
const question="黑松咖啡口味是什么？";
if (process.argv[2]==="--maintenance-gateway") {
  try {
    const report=await exercise();
    await new Promise(done=>process.stdout.write(JSON.stringify(report),done));
    process.exit(0);
  } catch(error) {
    console.error(error);
    process.exit(1);
  }
}

test("maintenance and delivery state in the actual gateway",async t=>{
  const {env}=fixture(t,{ownerQQ:owner,dryRun:false,paused:false,allowPrivateNonOwner:true,
    memoryDistillEnabled:true,memoryOnDemandTools:false,affinityEnabled:false,proactiveEnabled:false,maxMemoriesPerTurn:4});
  const child=spawnSync(process.execPath,["tests/maintenance-gateway.test.mjs","--maintenance-gateway"],{
    cwd:root,env,windowsHide:true,timeout:30000,encoding:"utf8",maxBuffer:2*1024*1024});
  assert.equal(child.status,0,child.stderr || child.error?.message);
  const data=JSON.parse(child.stdout);
  assert.deepEqual(data.unexpected,[]);
  for(const name of ["silent","executor","success","maintenance","revoked","deliveryFailure","groupMaintenance","groupRevoked"]) {
    await t.test(name,()=>{
      const r=data[name];
      assert.equal(r.calls,1,"one ordinary model request");
      assert.ok(r.hadFact,"the prompt must actually use the seeded fact");
      assert.equal(r.beforeLog,r.heldLog,"building a prompt must not record a recall");
      if(name==="silent" || name==="executor") {
        assert.ok(r.before?.turnCount>0);
        assert.deepEqual(r.after,r.before,"the active session and seen state are unchanged");
      }
      if(r.maintaining) {
        assert.ok(r.maintenanceApplied);
        assert.equal(r.beforeRevision,r.afterRevision);
        assert.equal(r.after.conversationId,r.before.conversationId);
      }
      if(name==="revoked" || name==="groupRevoked") assert.ok(r.denied);
      if(name==="success" || r.maintaining) {
        assert.equal(r.delivered,1);
        assert.equal(r.after.turnCount,r.before.turnCount+1);
        assert.ok(r.after.lastActiveAt>r.before.lastActiveAt);
        assert.equal(r.afterLog,r.beforeLog+1);
        assert.ok(r.shown.includes(r.id));
      } else {
        assert.equal(r.delivered,0);
        assert.equal(r.afterLog,r.beforeLog,"a failed or silent turn is not a delivered recall");
      }
      if(name==="deliveryFailure") {
        assert.ok(r.attempts>0);
        assert.ok(r.before.turnCount>0);
        assert.deepEqual([r.after.lastActiveAt,r.after.turnCount],[r.before.lastActiveAt,r.before.turnCount],
          "a failed QQ delivery must not renew or advance the previous successful conversation");
      }
    });
  }
});

// The real queue, prompt builder, client wrapper, OneBot formatter and SQLite
// journal run in a child. Pause only the synthetic model response, so a live
// maintenance/revocation transaction can finish between build and delivery.
async function exercise() {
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
  children.spawn=children.exec=children.execFile=()=>{throw Error("No external services in the maintenance fixture");};
  syncBuiltinESMExports();

  const trace=[],unexpected=[],report={unexpected};
  let pending,ws,serial=0,session=0,counter=0;
  console.log=(...parts)=>trace.push(parts.join(" "));
  const reply=async text=>{
    const p=pending;
    p.calls++;
    p.hadFact ||= text.includes(old);
    await p.hold;
    return p.answer;
  };
  const {AcpClient}=await import("../shared/acp-client.mjs");
  Object.assign(AcpClient.prototype,{
    async createSession(){return "synthetic-"+ ++session;},
    async loadSession({sessionId}){return sessionId;},
    async closeSession(){},
    async prompt(sid,text,opts){
      return {text:await reply(text),effectiveModel:opts.model,usage:{inputTokens:50,outputTokens:7,totalTokens:57}};
    },
  });
  globalThis.fetch=async(url,init={})=>{
    const api=new URL(url).pathname;
    if(api==="/get_login_info")return Response.json({data:{user_id:Number(bot),nickname:"测试账号"}});
    if(api==="/get_group_list")return Response.json({data:[]});
    if(api==="/")return new Response("mock");
    if(api==="/v1/responses") {
      const payload=JSON.parse(init.body);
      const text=await reply(JSON.stringify(payload.input));
      return Response.json({model:payload.model,output_text:text,usage:{input_tokens:50,output_tokens:7,total_tokens:57}});
    }
    if(api==="/send_private_forward_msg" && String(JSON.parse(init.body).user_id)===owner) {
      return Response.json({data:{message_id:70000+ ++counter}});
    }
    if(api==="/send_group_msg" && pending?.group && String(JSON.parse(init.body).group_id)===pending.group) {
      pending.attempts++;
      pending.delivered++;
      return Response.json({data:{message_id:90000+ ++counter}});
    }
    if(api==="/send_private_msg") {
      const req=JSON.parse(init.body);
      if(String(req.user_id)===owner)return Response.json({data:{message_id:60000+ ++counter}});
      assert.equal(String(req.user_id),pending.uid);
      pending.attempts++;
      if(pending.name==="deliveryFailure")throw Error("offline synthetic delivery failure");
      pending.delivered++;
      return Response.json({data:{message_id:80000+ ++counter}});
    }
    unexpected.push(api);
    throw Error("Unexpected local request "+api);
  };
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1;
    static CLOSED=3;
    readyState=1;
    constructor(){super();ws=this;queueMicrotask(()=>this.dispatchEvent(new Event("open")));}
    close(){this.readyState=3;}
  };
  const mem=await import("../shared/memory.mjs");
  const {loadConfig,saveConfig}=await import("../shared/config.mjs");
  const {memoryScopeAllowed}=await import("../shared/memory-access.mjs");
  const db=mem.getDb();
  const until=async predicate=>{
    const end=performance.now()+5000;
    while(!predicate()) {
      if(performance.now()>end)throw Error(JSON.stringify({phase:pending?.name,calls:pending?.calls,trace:trace.slice(-7),unexpected}));
      await wait(5);
    }
  };
  await import("../sidecars/gateway/gateway.mjs");
  await until(()=>ws);
  const initial=["silent","executor","success"];
  const warmed=new Map();
  const run=async(uid,name,group="")=>{
    const key=group ? "group:"+group : "private:"+uid;
    const maintaining=name==="maintenance" || name==="groupMaintenance";
    const snapshot=()=>mem.getChatSession(key);
    const recall=()=>db.prepare("SELECT shown_ids_json FROM memory_recall_log WHERE where_key=? ORDER BY id").all(key);
    const before=snapshot(),beforeRevision=mem.getChatRevision(key),beforeLog=recall().length;
    const baseline=trace.length;
    let resume;
    const p=pending={name,uid,group,calls:0,hadFact:false,attempts:0,delivered:0,
      answer:name==="silent" ? "NO_REPLY" : name==="executor" ? "agent executor error: simulated" : "收到普通答复",
      hold:new Promise(resolve=>{resume=resolve;})};
    const evt={self_id:bot,user_id:uid,message_id:501+ ++serial,post_type:"message",message_type:group?"group":"private",
      group_id:group || undefined,sender:{nickname:"小林"},message:[
        ...(group ? [{type:"at",data:{qq:bot}}] : []),
        {type:"text",data:{text:name==="warm" ? "初次问好" : question}}]};
    ws.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
    await until(()=>p.calls>0);
    const heldLog=recall().length;
    const id=warmed.get(uid);
    let maintenanceApplied=false,denied=false;
    if(maintaining) {
      const result=mem.updateMemoryContent(id,revised,{maintenance:true});
      maintenanceApplied=Boolean(result.ok && db.prepare("SELECT content FROM memories WHERE id=?").get(id).content.includes(revised));
    }
    if(name==="revoked") {
      mem.setNoMemoryUser(uid,true);
      denied=mem.isNoMemoryUser(uid);
    }
    if(name==="groupRevoked") {
      const cfg=loadConfig();
      saveConfig({...cfg,allowAllGroups:false,allowedGroups:cfg.allowedGroups.filter(g=>String(g)!==group)});
      mem.getDb();
      denied=!memoryScopeAllowed(key);
    }
    const afterRevision=mem.getChatRevision(key);
    resume();
    await until(()=>trace.slice(baseline).some(s=>/Silent turn|Intercepted internal agent error|Relayed direct reply|Direct relay failed|Aborted in-flight|Failed to dispatch private/.test(s)));
    await wait(8);
    const after=snapshot(),logs=recall();
    if(name==="warm") {
      assert.equal(p.delivered,1);
      assert.ok(after?.turnCount>0);
      const saved=mem.saveMemory({scope:key,speakerQQ:uid,aboutQQ:uid,subject:"小林",source:"distill",tier:3,content:old});
      assert.ok(saved.id);
      warmed.set(uid,saved.id);
    } else {
      report[name]={before,after,id,beforeLog,heldLog,maintaining,afterLog:logs.length,shown:JSON.parse(logs.at(-1)?.shown_ids_json || "[]"),
        beforeRevision,afterRevision,maintenanceApplied,denied,calls:p.calls,hadFact:p.hadFact,attempts:p.attempts,delivered:p.delivered};
    }
  };
  await run(peer,"warm");
  for(const name of initial)await run(peer,name);
  for(const [uid,scenario] of [["10000101","maintenance"],["10000102","deliveryFailure"],["10000103","revoked"]]) {
    await run(uid,"warm");
    await run(uid,scenario);
  }
  for(const [uid,group,scenario] of [["10000104","123456","groupMaintenance"],["10000105","234567","groupRevoked"]]) {
    await run(uid,"warm",group);
    await run(uid,scenario,group);
  }
  return report;
}

// Offline ACP and OneBot stubs.
import children from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

const base = process.env.HEPCAT_TEST_TEMP;
assert.ok(base && fs.existsSync(path.join(base, ".fixture")), "请运行 run.mjs");
assert.equal(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, base);
assert.equal(process.env.HEPCAT_DATA_DIR, base);
os.homedir = () => base;
const load = file => import(pathToFileURL(path.join(process.cwd(), file)).href);
const job = process.argv[2];
const bot = "10000001", peer = "10000009";
const answers = [], outgoing = [];
const packets = [];
const manual = job.startsWith("manual-");
const actions = [];
let releaseManual;
const holdManual = new Promise(resolve => { releaseManual=resolve; });
async function manualReply(session,text,data) {
  const extracting = text.includes("[ROTATION_MEMORY]");
  const pass = packets.filter(p=>p.extracting).length;
  packets.push({session,text,extracting,data});
  if (!extracting && text.includes("未完成新回合")) await holdManual;
  if (!extracting) return job==="manual-inline" ? "记好啦<mem:重要|小林吃火锅从来不放香菜>" : "收到消息";
  if (["manual-double","manual-idle-race","manual-rotate-race","manual-message-race","manual-privacy","manual-replaced"].includes(job))
    await holdManual;
  if (job === "manual-fail") return "无效的 JSON";
  if (job === "manual-empty-result") return '{"facts":[]}';
  const fact = pass===0 ? {speaker:peer,quote:"我吃火锅从来不放香菜",text:"小林吃火锅从来不放香菜",tier:3}
    : {speaker:peer,quote:"我打本固定负责治疗",text:"小林打本固定负责治疗",tier:2};
  return JSON.stringify({facts:[fact]});
}
// Freeze only the idle alarm. WebSocket stubs and debounce timers still
// exercise the real asynchronous paths without contacting an external service.
const idle = job.startsWith("idle-") || manual;
const alarms = new Set(), closed = [];
let fakeNow = Date.now(), idleClient, unblock;
const held = new Promise(resolve => { unblock = resolve; });
if (idle) {
  Date.now = () => fakeNow;
  const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (fn.name !== "idleMemoryDue") return schedule(fn,ms,...args);
    const alarm = {at:fakeNow+ms,fn,unref(){this.unrefed=true;}};
    alarms.add(alarm);
    // Advance the clock between scheduling and the following statement.
    if (job === "idle-clock-edge") fakeNow += 3;
    return alarm;
  };
  globalThis.clearTimeout = alarm => { if (!alarms.delete(alarm)) cancel(alarm); };
}
async function advance(ms) {
  fakeNow += ms;
  for (const alarm of [...alarms]) {
    if (alarm.at > fakeNow) continue;
    assert.ok(alarm.unrefed);
    alarms.delete(alarm);
    await alarm.fn();
  }
}

function rotationReply(session, text, data) {
  const extracting = text.includes("[ROTATION_MEMORY]");
  packets.push({session,text,data,extracting});
  if (!extracting) return job === "idle-inline" && packets.length === 1 ? "记好啦<mem:重要|小林吃火锅从来不放香菜>" : "收到消息";
  if (job === "idle-error") return "bad JSON";
  if (job === "idle-empty") return '{"facts":[]}';
  if (job === "rotate-error") return "这不是 JSON";
  return JSON.stringify({facts:[{speaker:peer,quote:"我吃火锅从来不放香菜",text:"小林吃火锅从来不放香菜",tier:3}]});
}
process.env.HEPCAT_AGY_BIN = path.join(base, "disabled");
children.spawn = () => { throw Error("Test cannot launch services"); };
children.execFile = children.exec = children.spawn;
syncBuiltinESMExports();
const {AcpClient} = await load("shared/acp-client.mjs");
let sessionCount = 0;
Object.assign(AcpClient.prototype, {
  async createSession() {
    if (idle) {
      idleClient = this;
      this.initialized = true;
      this.proc ??= {killed:false,exitCode:null};
    }
    return job + "-" + ++sessionCount;
  },
  async closeSession(id) { closed.push(id); },
  async loadSession() { throw Error("Old session is unavailable"); },
  async prompt(session, text, opts) {
    if (job === "recovery" && answers.length === 1 && session.endsWith("-1")) {
      throw Object.assign(Error("Missing session"), {
        requestSent: true,
        hadToolCalls: false,
        hasPartialOutput: false,
        acpCode: -32002,
        sessionMissing: true,
      });
    }
    answers.push({session,text});
    if (manual) {
      const answer=await manualReply(session,text,null);
      if (text.includes("[ROTATION_MEMORY]")) assert.equal(opts.model,undefined);
      return {text:answer,effectiveModel:opts.model,usage:{inputTokens:40,cachedReadTokens:30,outputTokens:12,totalTokens:82}};
    }
    if (idle) {
      const answer = rotationReply(session,text,null);
      if (job === "idle-inflight" && text.includes("请等一下")) await held;
      if (text.includes("[ROTATION_MEMORY]")) {
        assert.equal(opts.model,undefined);
        if (job === "idle-race") await held;
      }
      return {text:answer,effectiveModel:opts.model,usage:{inputTokens:40,cachedReadTokens:30,outputTokens:12,totalTokens:82}};
    }
    if (job.startsWith("rotate")) return {text:rotationReply(session,text,null),effectiveModel:opts.model,
      usage:{inputTokens:40,cachedReadTokens:30,outputTokens:12,totalTokens:82}};
    if (job === "forget-during") {
      const mem = await load("shared/memory.mjs");
      mem.setNoMemoryUser(peer,true);
    }
    return {
      text: "周五完成419", effectiveModel: opts.model,
      usage: {inputTokens:18,cachedReadTokens:12,outputTokens:6,totalTokens:36},
    };
  },
});
let sock, sent = 0;

// 进程级模拟，全程不转发到真实 HTTP 服务。
globalThis.fetch = async (url, init = {}) => {
  const endpoint = new URL(url).pathname;
  if (endpoint === "/get_login_info") return Response.json({data:{user_id: Number(bot), nickname:"样本"}});
  if (endpoint === "/get_group_list") return Response.json({data:[]});
  if (endpoint === "/") return new Response("mock");
  if (endpoint.startsWith("/send_")) {
    if (manual) {
      if (/网关已重启就绪/.test(init.body)) return Response.json({data:{message_id:69999}});
      actions.push(init.body);
    }
    if (job.startsWith("rotate") || (idle && !manual)) {
      const req = JSON.parse(init.body);
      // Startup notifications go to the owner, not the test conversation.
      if (/网关已重启就绪/.test(init.body)) return Response.json({data:{message_id:69999}});
      if (idle && req.group_id) assert.equal(String(req.group_id),"123456");
      else assert.equal(String(req.user_id),peer);
      assert.doesNotMatch(init.body,/ROTATION_MEMORY|小林吃火锅|facts/);
    }
    outgoing.push(endpoint);
    return Response.json({data:{message_id: 70000 + ++sent}});
  }
  throw new Error("未模拟的请求已拦截 " + endpoint);
};
globalThis.WebSocket = class extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 1;
  constructor() {
    super();
    sock = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  close() { this.readyState = 3; }
};

async function until(fn, ms = 3000) {
  const deadline = performance.now() + ms;
  while (!fn()) {
    if (performance.now() > deadline) throw new Error("模拟事件超时 " + JSON.stringify({answers, outgoing}));
    await wait(8);
  }
}

async function gateway() {
  const trace = [];
  console.log = (...parts) => trace.push(parts.join(" "));
  const mem = await load("shared/memory.mjs");
  if (job === "idle-startup") {
    const add = (key,age,count=2) => mem.upsertChatSession(key,key+"-id","sample",count,fakeNow-age);
    add("private:"+peer,60000);
    add("group:123456",600001);
    add("group:234567",600001,0);
    add("private:"+peer+":work",600001);
    add("private:10000088",600001);
    mem.getDb().prepare("UPDATE chat_sessions SET context_bot_id='123123' WHERE chat_key=?").run("private:10000088");
    mem.appendChatLog({chatKey:"group:345678",botId:bot,senderId:peer,senderName:"小林",text:"未唤醒"});
  }
  if (job.startsWith("manual-work")) mem.setAppMeta("owner_private_modes",JSON.stringify({[peer]:"work"}));
  await load("sidecars/gateway/gateway.mjs");
  await until(() => sock);
  const group = job === "batch" || job.startsWith("idle-group") || job === "idle-gap" || job==="manual-group" || job==="manual-group-owner" || job.startsWith("manual-rotate-");
  const chatKey = group ? "group:123456" : "private:" + peer;
  const emit = (id, text, mention = false) => {
    const evt = {
      self_id:Number(bot), user_id:manual && group && text==="/reset" && job!=="manual-group-owner"
        ? 99999999 : Number(peer), sender:{nickname:"小林"},
      post_type:"message", message_type:group ? "group" : "private",
      group_id:group ? 123456 : undefined, message_id:id,
      message:[...(mention ? [{type:"at",data:{qq:bot}}] : []), {type:"text",data:{text}}],
    };
    sock.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
  };
  async function successful(id, text) {
    const before = outgoing.length;
    emit(id, text, idle && group);
    await until(() => outgoing.length > before);
    await wait(15);
  }
  try {
    if (idle && !manual) {
      const db = mem.getDb();
      if (job === "idle-startup") {
        assert.equal(alarms.size,1);
        assert.equal([...alarms][0].at-fakeNow,540000);
        assert.equal(mem.getChatSession("group:123456"),null);
        await advance(539999);
        assert.ok(mem.getChatSession(chatKey));
        await advance(1);
        assert.equal(mem.getChatSession(chatKey),null);
        assert.ok(mem.getChatSession(chatKey+":work"));
        assert.ok(mem.getChatSession("group:234567"));
        assert.equal(mem.getChatSession("group:345678"),null);
        assert.ok(db.prepare("SELECT 1 FROM chat_sessions WHERE context_bot_id='123123'").get());
        return {packets,closed,alarms:alarms.size,outgoing:outgoing.length};
      }
      const statement = "我吃火锅从来不放香菜";
      const noise = job === "idle-noise";
      const isolated = job === "idle-gap";
      const log = text => mem.appendChatLog({chatKey,senderId:peer,senderName:"小林",botId:bot,text});
      if (isolated) log("我以前住在北城");
      await successful(701,noise || job === "idle-group-unheard" ? "我在吃饭，今天挺热闹的" : statement);
      const old = mem.getChatSession(chatKey);
      assert.equal(alarms.size,1);
      const delay = [...alarms][0].at - fakeNow;
      if (job === "idle-custom") {
        assert.equal(delay, 180000);
        const config = await load("shared/config.mjs");
        config.saveConfig({ ...config.loadConfig(), chatIdleRotateMin: 9999 });
        assert.equal(config.loadConfig().chatIdleRotateMin, 1440);
        config.saveConfig({ ...config.loadConfig(), chatIdleRotateMin: 0 });
        assert.equal(config.loadConfig().chatIdleRotateMin, 1);
        config.saveConfig({ ...config.loadConfig(), chatIdleRotateMin: 15 });
        assert.equal(config.loadConfig().chatIdleRotateMin, 15);
        await advance(180000);
        assert.equal(packets.length, 1);
        assert.equal(mem.getChatSession(chatKey)?.conversationId, old.conversationId);
        assert.equal(alarms.size, 1);
        assert.equal([...alarms][0].at - fakeNow, 720000);
        await advance(719999);
        assert.equal(packets.length, 1);
      } else {
        assert.equal(delay,job === "idle-clock-edge" ? 599997 : 600000);
        await advance(delay-1);
        assert.equal(packets.length,1);
      }
      if (["idle-debounce","idle-group-debounce","idle-group-unheard","idle-inflight"].includes(job)) {
        emit(702,"请等一下",job === "idle-group-debounce");
        if (job === "idle-inflight") await until(()=>packets.length===2);
        else await until(()=>db.prepare("SELECT 1 FROM chat_log WHERE message_id=?").get("702"));
        await advance(1);
        if (job === "idle-group-unheard") {
          assert.equal(mem.getChatSession(chatKey),null);
        } else {
          assert.equal(mem.getChatSession(chatKey)?.conversationId,old.conversationId);
          if (job === "idle-inflight") {
            await advance(10000);
            assert.equal(mem.getChatSession(chatKey)?.conversationId,old.conversationId);
            unblock();
          }
          await until(()=>outgoing.length===2);
          await wait(15);
          assert.equal(mem.getChatSession(chatKey).conversationId,old.conversationId);
          assert.equal(alarms.size,1);
          assert.equal([...alarms][0].at-fakeNow,600000);
        }
        return {packets,closed,old:old.conversationId};
      }
      if (job === "idle-wake" || job === "idle-suspend") {
        // Move wall time without firing the previous monotonic timer.
        fakeNow += job === "idle-wake" ? 1 : 300001;
        await successful(702,"再聊两句吧");
        assert.notEqual(mem.getChatSession(chatKey).conversationId,old.conversationId);
        return {packets,closed,old:old.conversationId};
      }
      if (job === "idle-early") {
        const alarm = [...alarms][0];
        alarms.delete(alarm);
        await alarm.fn();
        assert.equal(packets.length,1);
        assert.equal(alarms.size,1);
        assert.equal([...alarms][0].at-fakeNow,1);
      }
      if (job === "idle-reset-clock") {
        await successful(702,"嗯那就这样吧");
        assert.equal(alarms.size,1);
        await advance(1);
        assert.equal(packets.length,2);
        await advance(599998);
        assert.equal(packets.length,2);
      }
      const fence = mem.getChatResetBoundary(chatKey);
      if (job === "idle-optout") mem.setNoMemoryUser(peer,true);
      if (job === "idle-replaced") mem.upsertChatSession(chatKey,"replacement",old.personaId,1);
      if (job === "idle-dead") idleClient.proc.exitCode=1;
      if (job === "idle-reset") mem.deleteChatSession(chatKey);
      if (job === "idle-limit") mem.incrementDailyDistillBatches(30);
      if (job === "idle-paused") {
        const config = await load("shared/config.mjs");
        config.saveConfig({...config.loadConfig(),paused:true});
      }
      if (isolated) log("我固定每周六去游泳");
      const due = advance(job === "idle-missed" ? 300001 : 1);
      if (job === "idle-race") {
        await until(() => packets.some(p=>p.extracting));
        emit(703,"我吃火锅不放什么？");
        await wait(65);
        assert.equal(packets.length,2);
        assert.equal(outgoing.length,1);
        unblock();
      }
      await due;
      const after = mem.getChatSession(chatKey)?.conversationId || "";
      const through = mem.getDistillCursor(chatKey).lastLogId;
      const fenceKept = JSON.stringify(fence) === JSON.stringify(mem.getChatResetBoundary(chatKey));
      if (job === "idle-race") await until(() => outgoing.length === 2);
      if (["idle-success","idle-owner","idle-group","idle-error","idle-empty","idle-reset-clock","idle-clock-edge","idle-early","idle-custom"].includes(job)) {
        assert.equal(after,"");
        await successful(704,"我吃火锅不放什么？");
      }
      if (noise || job === "idle-inline") {
        assert.equal(after, "");
        await advance(600000);
        assert.equal(alarms.size,0);
        await successful(705,"吃得开心");
        assert.notEqual(mem.getChatSession(chatKey).conversationId,old.conversationId);
      }
      const events=db.prepare("SELECT source,cached_read_tokens FROM token_usage ORDER BY id").all();
      const facts=db.prepare("SELECT source,content FROM memories WHERE obsolete=0").all();
      const rows = mem.getRecentChatLog(chatKey,50);
      const marked = db.prepare("SELECT text FROM chat_log WHERE rotation_done=1").all().map(r=>r.text);
      return {packets,events,facts,outgoing:outgoing.length,closed,through,marked,after,old:old.conversationId,
        rows:rows.length,fenceKept,leaked:rows.some(r=>/ROTATION_MEMORY|小林吃火锅|"facts"/.test(r.text))};
    }
    if (manual) {
      const db = mem.getDb();
      const key = job.startsWith("manual-work") ? chatKey+":work" : chatKey;
      const current = () => mem.getChatSession(key);
      const extracting = () => packets.filter(p=>p.extracting).length;
      const command = id => emit(id,"/reset",group);
      const confirmed = () => actions.filter(raw=>/已重置当前会话|当前会话已为空|账号或会话已变化/.test(raw)).length;
      const first = "我吃火锅从来不放香菜";
      const after = "这条是重置后才到的新消息";
      let old="", recent="", afterReset=null;
      if (job==="manual-cold") {
        mem.appendChatLog({chatKey:key,botId:bot,senderId:peer,senderName:"小林",text:first});
        mem.upsertChatSession(key,"offline-old","sample",3);
      } else if (job!=="manual-none") {
        await successful(801,job==="manual-noise"?"今天吃饭了":first);
        assert.ok(current()?.turnCount);
        old=current().conversationId;
        if (["manual-basic","manual-group","manual-message-race"].includes(job)) await successful(802,"旧会话标记七二一");
      }
      if (job==="manual-work" || job==="manual-basic") {
        const before = [packets.length, outgoing.length, current().turnCount];
        emit(771, "/mc start");
        emit(772, "/玩mc");
        await wait(40);
        assert.deepEqual([packets.length, outgoing.length, current().turnCount], before);
        assert.equal(mem.getChatSession("mc:main"), null);
      }
      if (job==="manual-optout") mem.setNoMemoryUser(peer,true);
      if (job==="manual-quota") mem.incrementDailyDistillBatches(30);
      if (job==="manual-delete") mem.deleteChatSession(key);
      if (job.startsWith("manual-rotate-")) {
        const s=current();
        mem.upsertChatSession(key,s.conversationId,s.personaId,100,s.lastActiveAt);
        emit(803,job==="manual-rotate-new" ? "我打本固定负责治疗" : "已经到了下一轮",true);
        if (job==="manual-rotate-race") await until(()=>extracting()===1);
        else {
          await until(()=>current()?.turnCount===1 && current().conversationId!==old && outgoing.length>=2);
          recent=current().conversationId;
        }
      }
      let advancing;
      if (job==="manual-idle-race" || job==="manual-idle-done") {
        advancing=advance(600000);
        if (job==="manual-idle-race") await until(()=>extracting()===1);
        else {
          await advancing;
          assert.equal(current(),null);
          assert.equal(extracting(),1);
        }
      }
      if (job==="manual-inflight" || job==="manual-work-busy") {
        emit(803,"未完成新回合，请等一下");
        await until(()=>packets.length===2);
      }
      command(804);
      if (job==="manual-work-busy") {
        await until(()=>confirmed()===1,1200);
        assert.equal(current(),null);
      }
      if (["manual-double","manual-message-race","manual-privacy","manual-replaced"].includes(job))
        await until(()=>extracting()===1);
      if (job==="manual-double") command(805);
      if (job==="manual-message-race") emit(806,after);
      if (job==="manual-privacy") mem.setNoMemoryUser(peer,true);
      if (job==="manual-replaced") mem.upsertChatSession(key,"replacement","other",1);
      await wait(40);
      releaseManual();
      if (advancing) await advancing;
      await until(()=>confirmed()>=(job==="manual-double"?2:1),5000);
      if (job==="manual-repeat") {
        command(805);
        await until(()=>confirmed()===2);
      }
      if (job==="manual-message-race") await until(()=>current()?.turnCount===1 && outgoing.length===4);
      afterReset=current()?.conversationId || "";
      const fence=mem.getChatResetBoundary(key);
      if (job==="manual-basic" || job==="manual-group" || job==="manual-fail") {
        await successful(807,"我吃火锅时不放什么？");
        assert.notEqual(old,current().conversationId);
        assert.equal(current().turnCount,1);
      }
      if (job==="manual-idle-skip") await advance(600000);
      await wait(25);
      const events=db.prepare("SELECT source,cached_read_tokens FROM token_usage ORDER BY id").all();
      const facts=db.prepare("SELECT source,content FROM memories WHERE obsolete=0").all();
      const rows=mem.getRecentChatLog(key,35);
      return {packets,events,facts,actions,old,recent,afterReset,fence,cursor:mem.getDistillCursor(key),
        completed:db.prepare("SELECT id FROM chat_log WHERE chat_key=? AND rotation_done=1").all(key).map(r=>r.id),
        resetId:rows.find(r=>String(r.message_id)==="804")?.id,
        lateId:rows.find(r=>String(r.message_id)==="806")?.id,
        leak:rows.some(r=>/ROTATION_MEMORY|"facts"|小林吃火锅从来不放/.test(r.text))};
    }
    if (job === "rotate" || job === "rotate-error") {
      await successful(601,"我吃火锅从来不放香菜");
      await successful(602,"我刚买了一个鸳鸯锅");
      const old=mem.getChatSession(chatKey);
      // Simulate the same policy decision as turn 100 without sleeping.
      mem.upsertChatSession(chatKey,old.conversationId,old.personaId,100,old.lastActiveAt);
      await successful(603,"新消息标记，现在吃火锅我不放什么？");
      const next=mem.getChatSession(chatKey);
      await successful(604,"谢谢，准备开饭了");
      const events=mem.getDb().prepare("SELECT source,cached_read_tokens FROM token_usage ORDER BY id").all();
      const facts=mem.getDb().prepare("SELECT source,content FROM memories WHERE obsolete=0").all();
      const cursor=mem.getDistillCursor(chatKey);
      const accounted=mem.getDb().prepare("SELECT message_id FROM chat_log WHERE chat_key=? AND rotation_done=1 ORDER BY id").all(chatKey).map(r=>String(r.message_id));
      const logRows=mem.getRecentChatLog(chatKey,20);
      return {packets,events,facts,outgoing:outgoing.length,turns:[old.turnCount,next.turnCount,mem.getChatSession(chatKey).turnCount],
        changed:old.conversationId!==next.conversationId,unchanged:next.conversationId===mem.getChatSession(chatKey).conversationId,
        consumedNew:cursor.lastLogId>=logRows.find(r=>String(r.message_id)==="603").id, through:cursor.lastLogId,accounted,
        leaked:logRows.some(r=>/ROTATION_MEMORY|小林吃火锅|\"facts\"/.test(r.text))};
    }
    if (job === "long") {
      mem.saveMemory({scope:chatKey,subject:"小桥",aboutQQ:peer,content:"下周六晚上八点打本"});
      for (let i=0; i<300; i++) {
        mem.appendChatLog({chatKey,botId:bot,senderId:peer,text:["叫我小桥","下周六晚上八点打本","改成周日","见面地点定在北门","见面地点改成东门"][i] || "中间聊到 "+i});
        mem.appendChatLog({chatKey,botId:bot,senderId:bot,text:"回应 "+i});
      }
    }
    if (job === "long-history") {
      const prior=mem.listAllMemories().find(m=>m.content.includes("下周六"));
      assert.ok(mem.reviseMemory(prior.id,{content:"下周日晚上八点打本"}).ok);
      await successful(501,"打本的改约经过还记得吗？");
    }
    if (job === "long-restart") await successful(500,"还记得我们几点打本、在哪见吗？");
    if (["first","hot","recovery","correct","optout"].includes(job)) {
      if (job === "correct") mem.saveMemory({scope:chatKey,subject:"小桥",aboutQQ:peer,content:"青桔计划截止在周四"});
      await successful(100,"青桔计划837的截止日期是哪天？");
    }
    if (job === "correct") {
      const m=mem.listAllMemories().find(r=>r.content.includes("周四"));
      mem.updateMemoryContent(m.id,"青桔计划截止在周日");
    }
    if (job === "optout") mem.setNoMemoryUser(peer,true);
    if (["restart","hot","recovery","correct","optout"].includes(job)) await successful(101,"青桔计划截止在哪天？");
    if (job === "forget-during") {
      emit(300,"安排一个测试");
      await until(() => mem.getTokenUsageStats().summary.measuredCalls >= 1);
      await wait(20);
    }
    if (group) {
      emit(200, "请帮忙看下今天的计划", true);
      emit(201, "稍后我们再聊这件事");
      emit(202, "这个话题下次再说吧");
      await until(() => answers.length > 0);
      await wait(20);
    }
    const s = mem.getChatSession(chatKey);
    return {
      turns:s?.turnCount, seen:s?.seenState?.logIds?.length ?? 0,
      logs:mem.getRecentChatLog(chatKey, 50).length,
      usage:mem.getTokenUsageStats().summary, responses:answers, outgoing,
    };
  } catch (e) {
    console.error(trace.slice(-15));
    throw e;
  }
}

const result = await gateway();
process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));

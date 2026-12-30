import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as plain from "../shared/md-to-plain.mjs";
import { buildImageSegment, buildMessageSegments } from "../shared/onebot.mjs";

const read = file => fs.readFileSync(new URL("../"+file, import.meta.url), "utf8").replaceAll("\r","");
const gateway=read("sidecars/gateway/gateway.mjs");
const outbound=read("shared/outbound.mjs").replace(/^import .*$/gm,"").replaceAll("export ","");
const AsyncFunction = (async()=>{}).constructor;
const api=gateway.includes("const deliverGeneratedMedia =");
function block(start,end) {
  const i=gateway.indexOf(start), j=gateway.indexOf(end,i+start.length);
  assert.ok(i>=0 && j>i,start);
  return gateway.slice(i,j);
}
const code=[
  block("function resolveReactionEmojiId", "\n}")+"\n}",
  block("const liveDeliveryConfig =", "\n    };")+"\n    };",
  block("let reactionSent=false;", "const uncachedIn ="),
  "const cleanReply = strippedReply;",
  block('try {\n      const sent = chatKey.endsWith(":work") ? null : sentAddresses();',
        'log(\x60Direct relay failed') + block('log(\x60Direct relay failed','\n    }')+"\n    }",
].join("\n");

function simulation({fail=0,stop="",dryRun=false,paused=false,rejectReact=false,media=0,beforeFirst=""}={}) {
  const cfg={allowAllGroups:true,splitReplies:true,stickerSendProbability:100,dryRun,paused,ownerQQ:"12345"};
  const live={...cfg}, calls=[], logs=[], groups=[], affinity=[], reactions=[], evidence=[];
  const send=async (_conn,_id,segments)=>{
    calls.push(segments);
    if (calls.length===fail) throw Error("rejected");
    if(stop) live[stop]=true;
    return {message_id:calls.length};
  };
  let reads=0;
  const stubs={...plain,buildImageSegment,buildMessageSegments,fs,loadConfig:()=>{ if(++reads===2 && beforeFirst) live[beforeFirst]=true; return {...live}; },resolveOneBotConnection:()=>({}),
    stripAffinityTags:t=>t,hasExactStickerCodeword:()=>false,pickStickerByTag:()=>({url:"https://example.invalid/s.png"}),
    sendGroupMsg:send,sendPrivateMsg:send,setTimeout:fn=>fn(),isNoMemoryUser:()=>false};
  const methods=Function(...Object.keys(stubs),outbound+"\nreturn {stripInlineMemoryTags,sendFormattedQQMessage,checkTargetAllowed}")( ...Object.values(stubs));
  const env={...stubs,...methods,cfg,chatKey:"group:12345",relayTarget:{targetType:"group",targetId:"12345",replyToMessageId:"66"},
    isOwnerWorkMode:false,drawStarted:false,isRestricted:true,isEphemeralTurn:false,mutedParticipant:false,
    pendingWorkCompletion:null,forcedStickerPath:"",groupMentions:new Set(["23456"]),selfId:"34567",convId:"c",persona:null,
    sentAddresses:()=>({}),affinityEvidence:{outgoing:(...args)=>affinity.push(args.at(-1))},
    appendChatLog:r=>logs.push(r.text),recordBotGroupReply:r=>groups.push(r.body),groupReplySources:()=>[],
    promptSources:{ids:[]},convSeenProfiles:new Map(),liveChatSessions:new Map(),getSeenSet:()=>new Set(),
    hasGeneratedMedia:media>0,deliverGeneratedMedia:async()=>({sentMediaCount:media,mediaMsgIds:["9"]}),
    log:()=>{},recordDeliveredEvidence:()=>evidence.push(1),setMsgEmojiLike:async()=>{
      reactions.push(1); if(rejectReact) throw Error("reaction rejected"); if(stop) live[stop]=true;
    }};
  const run=new AsyncFunction(...Object.keys(env),"strippedReply",code);
  return {go:t=>run(...Object.values(env),t),live,calls,logs,groups,affinity,reactions,evidence,...methods};
}

test("history, cross-group replies and affinity use only successful segments",async()=>{
  for(const [fail,input,expected] of [[0,"first|||second","first second"],[1,"first|||second",""],[2,"first|||second","first"],[2,"@23456 first|||second","first"]]){
    const s=simulation({fail}), r=await s.go(input);
    assert.equal(r.replyText,expected);
    assert.equal(Boolean(r.partial),fail===2);
    for(const xs of [s.logs,s.groups,s.affinity]) assert.deepEqual(xs,expected?[expected]:[]);
    assert.equal(s.evidence.length,expected?1:0);
  }
});
test("no group text or reaction during dry run or pause, including stale gateway config",async()=>{
  for(const key of ["dryRun","paused"]) for(const text of ["<react:66>","<react:66>hello","hello"]){
    for(const stale of [false,true]){
      const s=simulation({[key]:!stale}); s.live[key]=true;
      const r=await s.go(text);
      assert.equal(r.replied,false);
      assert.equal(s.calls.length+s.reactions.length+s.evidence.length+s.logs.length,0);
    }
  }
});
test("stop between bubbles preserves the prefix and reason",async()=>{
  for(const stop of ["paused","dryRun"]){
    const s=simulation({stop}),r=await s.go("one|||two");
    assert.equal(s.calls.length,1);
    assert.deepEqual(s.logs,["one"]);
    assert.equal(r.reason,stop);
    assert.equal(r.partial,true);
    assert.equal(r.replyText,"one");
    s.live[stop]=false;
    await s.go("new");
    assert.deepEqual(s.logs,["one","new"]);
  }
});
test("a reaction is the sole delivery when the accompanying action is silent, blocked or rejected",async()=>{
  for(const [suffix,opts,only] of [["",{},true],["<mem:重要|记录>",{},true],["hi",{fail:1},true],["hi",{stop:"paused"},true],["hi",{},false],["<sticker:happy>",{},false],["<sticker:happy>",{fail:1},true],...(api?[["",{media:1},false]]:[])]){
    const s=simulation(opts),r=await s.go("<react:66>"+suffix);
    assert.equal(s.reactions.length,1);
    assert.equal(r.replied,true);
    assert.equal(r.reactedOnly,only,suffix);
  }
  const s=simulation({rejectReact:true});
  assert.equal((await s.go("<react:66>")).replied,false);
  assert.equal(s.evidence.length,0);
  const t=simulation({stop:"paused"});
  await t.go("<react:66><react:66>");
  assert.equal(t.reactions.length,1);
});
test("sticker alone is visible but never logs unsent text",async()=>{
  const s=simulation(),r=await s.go("<sticker:happy>");
  assert.equal(r.replied,true);
  assert.equal(r.replyText,"");
  assert.deepEqual(s.logs,["[表情包]"]);
  assert.deepEqual(s.groups,[]);
});
if(!api) test("a paused literal work message retains the sent prefix",async()=>{
  const s=simulation({stop:"paused"});
  const r=await s.sendFormattedQQMessage({targetType:"private",targetId:"12345",isOwner:true,literalWork:true,text:"a".repeat(5000)});
  assert.equal(r.partial,true);
  assert.equal(r.sentCount,1);
  assert.ok(r.partialWorkText.length>0 && r.partialWorkText.length<5000);
});

test("entry and first actual send both check current state",async()=>{
  for(const beforeFirst of ["paused","dryRun"]){
    const s=simulation({beforeFirst});
    const r=await s.go("first");
    assert.equal(r.reason,beforeFirst);
    assert.equal(s.calls.length+s.evidence.length,0);
  }
});
test("a sticker delivered before a rejected bubble cannot leak the suffix",async()=>{
  const s=simulation({fail:2}), r=await s.go("<sticker:happy>|||secret suffix");
  assert.equal(r.partial,true);
  assert.equal(r.replyText,"");
  assert.deepEqual(s.logs,["[表情包]"]);
  assert.deepEqual(s.groups,[]);
  assert.deepEqual(s.affinity,[""]);
});

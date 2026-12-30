import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import fs from "node:fs";
import http from "node:http";
import children from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { fixture } from "./support/sandbox.mjs";

const key = "wp2:2:"+"a".repeat(64);
const cold = {ok:true, protocol:2, pid:32, embedModel:"fixture", embedAvailable:true,
  embedLoaded:false, embedDim:0, embedModelKey:"", embedError:""};
const ready = {...cold, embedLoaded:true, embedDim:2, embedModelKey:key};
const batch = fn => Promise.all(Array.from({length:80},fn));
let instance = 0;

// No native model or worker is used. Reuse the daemon transport's real
// response parser and coalescing logic with a synthetic local socket.
async function harness(t) {
  const {env}=fixture(t);
  Object.assign(process.env,env,{HEPCAT_ML_DAEMON:"1"});
  fs.writeFileSync(env.HEPCAT_ML_SOCK,"fixture");
  let now=100000,nativeLoads=0,starts=0;
  t.mock.method(Date,"now",()=>now);
  const hooks=registerHooks({resolve(name,ctx,next){
    if(name==="onnxruntime-node"){nativeLoads++; throw Error("unexpected native session");}
    return next(name,ctx);
  }});
  const spawn=t.mock.method(children,"spawn",()=>{starts++; throw Error("unexpected worker start");});
  syncBuiltinESMExports();
  t.after(()=>{
    hooks.deregister();
    spawn.mock.restore();
    syncBuiltinESMExports();
    assert.equal(nativeLoads,0);
    assert.equal(starts,0);
  });
  const paths=[];
  const state={advance(ms){now+=ms;}, paths, reply:send=>send(cold)};
  t.mock.method(http,"request",(options,callback)=>{
    const request=new EventEmitter();
    request.write=()=>{};
    request.end=()=>{
      assert.equal(options.socketPath,env.HEPCAT_ML_SOCK);
      paths.push(options.path);
      const send=value=>callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]),{statusCode:200}));
      if(options.path==="/health") return state.reply(send);
      assert.equal(options.path,"/embed");
      send({ok:true,dim:2,model:"fixture",modelKey:key,health:ready,
        vectorB64:Buffer.from(new Float32Array([1,0]).buffer).toString("base64")});
    };
    return request;
  });
  state.client=await import("../shared/local-vector.mjs?readiness="+ ++instance);
  return state;
}

test("loading is briefly pending and concurrent refreshes share one probe",async t=>{
  const h=await harness(t);
  const {client,paths}=h;
  const read=()=>client.getReadyVectorStatus();
  const first=await batch(read);
  assert.ok(first.every(s=>s.pending && !s.ready && s.modelKey===""));
  assert.deepEqual(paths,["/health"]);
  h.reply=send=>send(ready);
  h.advance(249);
  assert.ok((await batch(read)).every(s=>s.pending && !s.ready));
  assert.equal(paths.length,1);
  h.advance(1);
  assert.ok(client.getLocalVectorStatus().pending);
  assert.equal(paths.length,2,"a synchronous check can initiate the short recheck");
  assert.ok((await batch(read)).every(s=>s.ready && s.modelKey===key));
  h.advance(4999);
  assert.ok((await batch(read)).every(s=>s.ready));
  assert.equal(paths.length,2);
  h.advance(1);
  assert.ok((await batch(read)).every(s=>s.ready));
  assert.equal(paths.length,3);
});

test("a successful embedding wins over an older, still-loading health reply",async t=>{
  const h=await harness(t);
  const {client,paths}=h;
  assert.equal((await client.getReadyVectorStatus()).ready,false);
  h.advance(250);
  let finish;
  h.reply=send=>{finish=send;};
  const checks=batch(()=>client.getReadyVectorStatus());
  assert.equal(typeof finish,"function");
  assert.equal((await client.embedLocalText("模拟查询",{kind:"query"})).modelKey,key);
  assert.equal(client.getLocalVectorStatus().ready,true);
  finish(cold);
  assert.ok((await checks).every(s=>s.ready && s.modelKey===key));
  h.advance(4000);
  assert.equal((await client.getReadyVectorStatus()).ready,true);
  assert.deepEqual(paths,["/health","/health","/embed"]);
});

test("missing model and explicit loader errors are not fast-polled",async t=>{
  const h=await harness(t);
  for(const packet of [{...cold,embedAvailable:false},{...cold,embedError:"load failed"}]){
    h.reply=send=>send(packet);
    await h.client.getSharedMlHealth({refresh:true});
    const n=h.paths.length;
    h.advance(1000);
    const results=await batch(()=>h.client.getReadyVectorStatus());
    assert.ok(results.every(s=>!s.ready && !s.pending));
    assert.equal(h.paths.length,n);
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import vm from "node:vm";
import {fixture, root} from "./support/sandbox.mjs";

const guid="{A1B2C3D4-E5F6-4321-AB90-1234567890AB}";
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

test("OneBot opaque GUID, bracketed and duplicate file names", async t=>{
  const {base,env}=fixture(t);
  Object.assign(process.env,env,{HEPCAT_MEDIA_ROOTS:""});
  const {oneBotMediaId}=await import("../shared/media-source.mjs");
  const {downloadInboundImages,downloadInboundVideos,downloadInboundAudios}=await import("../shared/media.mjs");
  const bot=await import("../shared/onebot.mjs");
  const dir=path.join(base,"media");
  fs.mkdirSync(dir,{recursive:true});
  const img=path.join(dir,"a.png"),vid=path.join(dir,"v.mp4");
  const video=Buffer.from("000000186674797069736f6d00000001","hex");
  const audio=Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00","latin1");
  fs.writeFileSync(img,png);
  fs.writeFileSync(vid,video);
  const conn={httpUrl:"https://onebot.invalid"};
  const calls=[];
  t.mock.method(globalThis,"fetch",async (raw,opts)=>{
    const url=new URL(raw);
    assert.equal(url.host,"onebot.invalid");
    const action=url.pathname.slice(1);
    const params=JSON.parse(opts.body);
    calls.push([action,params]);
    const data=action==="get_record" ? {base64:audio.toString("base64")} :
      action==="get_image" ? {file:img} : action==="get_file" ? {file:vid} : null;
    return {ok:true,json:async()=>({status:"ok",data})};
  });

  await t.test("opaque names only, with a bounded length",()=>{
    for(const name of [guid+".jpg",guid+".amr","video (1).mp4","(1) 副本.png","[表情] 喵.jpg","file[2].silk","a".repeat(1024)]) {
      assert.equal(oneBotMediaId(name),true,name);
    }
    for(const name of [null,{},1,"","foo..jpg","..","..\\x","foo/bar.png","foo\\x","file:///x","a:b",".hidden"," x","x\n","a\tb","a\x00b","a\u007fb","z".repeat(1025)]) {
      assert.equal(oneBotMediaId(name),false,String(name));
    }
  });
  await t.test("missing URL queries get_record in MP3, get_image and get_file exactly once",async()=>{
    const voice=guid+".amr",image=guid+".jpg",movie="video (1).mp4";
    const [a]=await downloadInboundAudios([{file:voice}],conn);
    const [i]=await downloadInboundImages([{file:image}],conn);
    const [v]=await downloadInboundVideos([{file:movie}],conn);
    assert.deepEqual(calls,[
      ["get_record",{file:voice,out_format:"mp3"}],
      ["get_image",{file:image}],
      ["get_file",{file:movie,file_id:movie}],
    ]);
    assert.deepEqual(fs.readFileSync(a.path),audio);
    assert.match(a.fileName,/\.mp3$/);
    assert.deepEqual(fs.readFileSync(i.path),png);
    assert.deepEqual(fs.readFileSync(v.path),video);
  });
  await t.test("segmented and escaped CQ media IDs round-trip without double decoding",async()=>{
    const cq={message:"[CQ:image,file=&#91;1&#93;"+guid+".jpg]"+
      "[CQ:record,file=&#91;2&#93;语音.amr][CQ:video,file=&#91;3&#93;video (1).mp4]"};
    const [image]=bot.extractAnyImagesFromEvent(cq);
    const {audios,videos}=bot.extractEventTextAndMentions(cq,"");
    assert.equal(image.file,"[1]"+guid+".jpg");
    assert.equal(audios[0].file,"[2]语音.amr");
    assert.equal(videos[0].file,"[3]video (1).mp4");
    const payload=[["image",image],["record",audios[0]],["video",videos[0]]];
    const segments={message:payload.map(([type,{file}])=>({type,data:{file}}))};
    const event=bot.extractEventTextAndMentions(segments,"");
    assert.deepEqual([event.images[0].file,event.audios[0].file,event.videos[0].file],
      payload.map(([,item])=>item.file));
    for(const [,data] of payload) assert.equal(oneBotMediaId(data.file),true);
    const [nested]=bot.extractAnyImagesFromEvent({message:"[CQ:image,file=&amp;#91;1&amp;#93;a.png]"});
    assert.equal(nested.file,"&#91;1&#93;a.png");
    assert.equal(await bot.getImageInfo(conn,nested.file),null);
  });
  await t.test("manual sticker lookup accepts an opaque id but never passes a path or command",async()=>{
    const id="[1]"+guid+".jpg";
    assert.equal((await bot.getImageInfo(conn,id)).file,img);
    assert.equal(calls.at(-1)[1].file,id);
    const before=calls.length;
    for(const invalid of ["../abc","test\\file","a..b","file:///invalid", "a\nb"]) {
      assert.equal(await bot.getImageInfo(conn,invalid),null);
      if(bot.getRecordInfo)assert.equal(await bot.getRecordInfo(conn,invalid),null);
      assert.deepEqual(await downloadInboundAudios([{file:invalid}],conn),[]);
      assert.deepEqual(await downloadInboundVideos([{file:invalid}],conn),[]);
      assert.deepEqual(await downloadInboundImages([{file:invalid}],conn),[]);
    }
    assert.equal(calls.length,before);
  });
});

test("shared model health survives expiry and process replacement without renewing stale PIDs",async t=>{
  const {env}=fixture(t);
  Object.assign(process.env,env,{HEPCAT_ML_DAEMON:"1"});
  fs.writeFileSync(env.HEPCAT_ML_SOCK,"mock");
  const ml=await import("../shared/local-vector.mjs?test-shared-status");
  let now=50000,pid=101,legacy=false;
  t.mock.method(Date,"now",()=>now);
  const calls=[];
  t.mock.method(http,"request",(opts,cb)=>{
    const req=new EventEmitter();
    let payload="";
    req.write=s=>{payload+=s};
    req.end=()=>{
      assert.equal(opts.socketPath,env.HEPCAT_ML_SOCK);
      calls.push(opts.path);
      const h={ok:true,pid,embedAvailable:true,embedLoaded:true,embedDim:2,embedModel:"test",embedDir:"test-dir"};
      const out=opts.path==="/health"?h:{
        ok:true,model:"test",dim:2,vectorB64:Buffer.alloc(8).toString("base64"),
        health:!legacy && JSON.parse(payload).includeHealth ? h : undefined
      };
      cb(Object.assign(Readable.from([Buffer.from(JSON.stringify(out))]),{statusCode:200}));
    };
    return req;
  });
  assert.equal((await ml.getSharedMlHealth()).pid,101);
  now+=5001;
  pid=102;
  assert.equal((await ml.embedLocalText("第一条")).length,2);
  assert.equal(ml.getLocalVectorStatus().daemonPid,pid);
  assert.equal((await ml.getSharedMlHealth()).pid,pid);
  assert.deepEqual(calls,["/health","/embed"]);
  now+=4999;
  assert.equal(ml.getLocalVectorStatus().daemonPid,pid);
  now+=3;
  legacy=true;
  pid=103;
  assert.equal((await ml.embedLocalText("旧版兼容")).length,2);
  assert.equal(ml.getLocalVectorStatus().daemonPid,pid);
  assert.deepEqual(calls,["/health","/embed","/embed","/health"]);
});

test("stale socket cleanup tolerates only a missing inode and leaves a replacement alone",async ()=>{
  const code=fs.readFileSync(path.join(root,"shared/ml-daemon.mjs"),"utf8");
  const block=code.match(/async function availableSocket\([\s\S]*?\n\}/)[0];
  let refusal="ENOENT",replaced=false,reads=0,unlinks=0;
  const probe=vm.runInNewContext("("+block+")",{
    http:{request(){const req=new EventEmitter();req.end=()=>req.emit("error",{code:"ECONNREFUSED"});return req;}},
    fs:{lstatSync(){return {dev:1,ino:replaced ? ++reads:1,isSocket:()=>true}},
        unlinkSync(){unlinks++;throw Object.assign(Error("simulated"),{code:refusal})}},
  });
  assert.equal(await probe("mock.sock"),true);
  refusal="EACCES";
  await assert.rejects(probe("mock.sock"),{code:"EACCES"});
  replaced=true;
  assert.equal(await probe("mock.sock"),false);
  assert.equal(unlinks,2);
});

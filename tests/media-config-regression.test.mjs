import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import https from "node:https";
import http from "node:http";
import dns from "node:dns";
import { fixture, root } from "./support/sandbox.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

test("bounded local and remote attachments", async t => {
  const { env, base } = fixture(t);
  Object.assign(process.env, env, { HEPCAT_MEDIA_ROOTS:"" });
  const source = await import("../shared/media-source.mjs");
  const media = await import("../shared/media.mjs");
  const onebot = await import("../shared/onebot.mjs");
  const stickers = await import("../shared/stickers.mjs");
  const folder = path.join(base, "media");
  fs.mkdirSync(folder);
  const file = path.join(folder, "sample.png");
  fs.writeFileSync(file, png);
  const elsewhere = path.join(base, "outside.png");
  fs.writeFileSync(elsewhere, png);
  const temp = media.getMediaDir();
  assert.equal(path.dirname(temp), base);
  const saved = () => fs.readdirSync(temp).sort();
  t.mock.method(globalThis, "fetch", async () => { throw Error("unmocked network"); });
  await t.test("only known roots, single-link regular files, non-empty content and valid sizes", async () => {
    const fileUrl = pathToFileURL(file).href;
    assert.deepEqual(await source.readStickerBytes(fileUrl, png.length), png);
    await assert.rejects(source.readStickerBytes(file, png.length - 1));
    for (const name of [elsewhere, pathToFileURL(elsewhere).href, "", "../outside.png"]) {
      await assert.rejects(source.readStickerBytes(name, 1024));
      await assert.rejects(stickers.stealStickerFromUrl({url:name}));
    }
    assert.equal((await media.downloadInboundImages([{file:elsewhere}], {})).length, 0);
    assert.equal((await media.downloadInboundVideos([{path:elsewhere}], {})).length, 0);
    assert.equal((await media.downloadInboundAudios([{file:elsewhere}], {})).length, 0);
    assert.equal(await onebot.getImageInfo({}, elsewhere), null);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    if (process.platform !== "win32") {
      const link = path.join(folder,"image-link.png");
      fs.symlinkSync(elsewhere,link);
      await assert.rejects(source.readStickerBytes(link, 1024));
      const hard = path.join(folder,"image-hard.png");
      fs.linkSync(elsewhere,hard);
      await assert.rejects(source.readStickerBytes(hard, 1024));
    }
    const [got] = await media.downloadInboundImages([{url:fileUrl, summary:"小图"}], null);
    assert.equal(got.summary,"小图");
    assert.ok(/^img-\d+-[a-f0-9]{10}\.png$/.test(path.basename(got.path)));
    assert.deepEqual(fs.readFileSync(got.path), png);
    assert.equal(source.oneBotMediaId("0123_abcdef.image"), true);
  });

  await t.test("only approved address families and normal HTTP(S) endpoints", () => {
    assert.equal(source.isPublicMediaAddress("8.8.8.8"),true);
    assert.equal(source.isPublicMediaAddress("2606:4700:4700::1111"),true);
    for (const a of ["127.0.0.1", "192.168.0.1", "0.0.0.0", "::1", "fc00::1", "::ffff:127.0.0.1", "fe80::1"]) {
      assert.equal(source.isPublicMediaAddress(a), false);
    }
    for (const url of ["https://localhost/", "https://media.invalid:9000/", "https://[::1]/", "file:///example", "http://127.0.0.1/"]) {
      assert.throws(() => source.mediaUrl(url));
    }
  });

  await t.test("mocked redirects are checked, actual streamed bytes are capped and failures clean up", async t => {
    const url = "https://media.invalid/one";
    let statusCode = 200, chunks = [png.subarray(0,8),png.subarray(8)], headers = {};
    const get = t.mock.method(https, "get", (_url, opts, cb) => {
      assert.equal(opts.agent,false);
      assert.equal(typeof opts.lookup, "function");
      const stream = Readable.from(chunks, { objectMode:false });
      queueMicrotask(() => cb(Object.assign(stream,{statusCode,headers})));
      return new EventEmitter();
    });
    assert.deepEqual(await source.readStickerBytes(url,png.length),png);
    const lookup = get.mock.calls[0].arguments[1].lookup;
    const resolve = () => new Promise((yes,no) => lookup("media.invalid",{},(e,v) => e ? no(e) : yes(v)));
    const answers = [{ family:4, address:"8.8.8.8" }];
    t.mock.method(dns, "lookup", (_host,_options,done)=>done(null,answers));
    assert.equal(await resolve(), "8.8.8.8");
    answers[0].address = "127.0.0.1";
    await assert.rejects(resolve());
    await assert.rejects(source.readStickerBytes(url,png.length-1),/size limit/);
    headers = { location:"https://localhost/" };
    statusCode = 302;
    const count = get.mock.callCount();
    await assert.rejects(source.readStickerBytes(url,1024),/not allowed/);
    assert.equal(get.mock.callCount(), count+1);
    headers = {};
    statusCode = 200;
    const before = saved();
    assert.deepEqual(await media.downloadInboundVideos([{url}], null, {maxBytes:8}),[]);
    chunks = [Buffer.from("not an image")];
    assert.deepEqual(await media.downloadInboundImages([{url}],null),[]);
    chunks = [png];
    const original = fs.createWriteStream;
    t.mock.method(fs,"createWriteStream",(p,opts)=>{
      const ws=original(p,opts);
      ws._final = cb => cb(Error("synthetic final write failure"));
      return ws;
    });
    assert.deepEqual(await media.downloadInboundImages([{url}],null),[]);
    assert.deepEqual(saved(),before);
  });
});

test("account, routing and model status", async t => {
  const {env,base}=fixture(t,{botQQ:"",allowedGroups:["123456"],ownerQQ:"10000009",allowPrivateNonOwner:false});
  Object.assign(process.env,env);
  const cfg = await import("../shared/config.mjs");
  await t.test("first binding keeps draft settings, changing accounts separates them", ()=>{
    cfg.saveConfig({...cfg.loadConfig(), botQQ:"10000001"});
    assert.deepEqual(cfg.loadConfig().allowedGroups,["123456"]);
    cfg.saveConfig({...cfg.loadConfig(), botQQ:"10000002"});
    assert.deepEqual(cfg.loadConfig().allowedGroups,[]);
    cfg.saveConfig({...cfg.loadConfig(), botQQ:"10000001"});
    assert.deepEqual(cfg.loadConfig().allowedGroups,["123456"]);
  });
  await t.test("xhigh followup keeps its tier and explicit choices still win",async()=>{
    const {classifyThinkingTier}=await import("../shared/local-extras.mjs");
    const follow = await classifyThinkingTier({prevTier:"xhigh",userText:"继续"});
    assert.equal(follow.tier,"xhigh");
    assert.equal((await classifyThinkingTier({prevTier:"high",userText:"继续"})).tier,"high");
    assert.notEqual((await classifyThinkingTier({userText:"继续"})).tier,"xhigh");
    assert.notEqual((await classifyThinkingTier({prevTier:"xhigh",userText:"你好"})).tier,"xhigh");
  });
  await t.test("drawing checks permissions again before sending a result or failure",async t=>{
    const {sendTextToQQ,sendImageToQQ} = await import("../shared/gen-image.mjs");
    const stub = t.mock.method(globalThis,"fetch",async()=>({ok:true,json:async()=>({status:"ok"})}));
    const missing=path.join(base,"absent.png");
    const original=cfg.loadConfig();
    const good={groupId:"123456"};
    assert.equal((await sendImageToQQ(missing,good)).status,"skipped");
    cfg.saveConfig({...original, dryRun:false, paused:false,allowAllGroups:false,allowPrivateNonOwner:false});
    for (const target of [{groupId:"999999"},{userId:"999999"}, {},{userId:"10000009",...good}]) {
      assert.equal((await sendImageToQQ(missing,target)).status,"skipped");
      assert.equal((await sendTextToQQ("offline",target)).status,"skipped");
    }
    assert.equal(stub.mock.callCount(),0);
    assert.equal((await sendTextToQQ("offline",good)).status,"ok");
    assert.equal(stub.mock.callCount(),1);
    cfg.saveConfig({...original,dryRun:false,paused:true});
    assert.equal((await sendTextToQQ("offline",good)).status,"skipped");
    assert.equal(stub.mock.callCount(),1);
  });
  await t.test("model search respects data directory and synced health expires",async t=>{
    const {resolveLocalModelMeta}=await import("../shared/model-paths.mjs");
    const models = path.join(base,"models");
    fs.mkdirSync(models,{recursive:true});
    for(const name of ["model_int8.onnx","vocab.txt"])fs.writeFileSync(path.join(models,name),"stub");
    assert.equal(resolveLocalModelMeta().dir,models);
    process.env.HEPCAT_ML_DAEMON="1";
    let now=100000,ok=true;
    t.mock.method(Date,"now",()=>now);
    const request=t.mock.method(http,"request",(_opts,cb)=>{
      const req = new EventEmitter();
      req.end = () => {
        if(!ok)return req.emit("error",Error("fake stale"));
        const res = Readable.from([Buffer.from(JSON.stringify({ok:true,pid:789,embedAvailable:true,embedDim:768}))]);
        cb(Object.assign(res,{statusCode:200}));
      };
      return req;
    });
    const vec=await import("../shared/local-vector.mjs?isolated-model-status");
    await vec.getSharedMlHealth();
    assert.equal(vec.getLocalVectorStatus().daemonPid,789);
    now+=4999;
    assert.equal(vec.getLocalVectorStatus().sharedDaemon,true);
    assert.equal(request.mock.callCount(),1);
    now++;
    assert.equal(vec.getLocalVectorStatus().sharedDaemon,false);
    ok=false;
    assert.equal(await vec.getSharedMlHealth(),null);
    assert.equal(vec.getLocalVectorStatus().sharedDaemon,false);
    assert.equal(request.mock.callCount(),2);
    process.env.HEPCAT_ML_DAEMON="0";
  });
});

test("retired game agent is absent from executable routes and generated cards", () => {
  const read = p=>fs.readFileSync(path.join(root,p),"utf8");
  const gateway = read("sidecars/gateway/gateway.mjs");
  const workspace = read("shared/workspace.mjs");
  assert.equal(fs.existsSync(path.join(root,"sidecars/gateway/lib/mc-bridge.mjs")),false);
  for(const src of [gateway, workspace, read("sidecars/gateway/lib/commands.mjs"), read("app/panel.html")]) {
    assert.doesNotMatch(src,/mc-bridge|hepcat-mc|MC_CHAT_KEY|mc:main|mc_task|mcBridge/);
  }
  assert.match(gateway,/只支持 \/工作 和 \/聊天/);
  assert.match(workspace,/hepcat-owner/);
  assert.match(workspace,/hepcat-chat/);
});

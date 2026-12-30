import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { registerHooks } from "node:module";
import { setImmediate as tick } from "node:timers/promises";
import { fixture } from "./support/sandbox.mjs";

const key = "wp2:2:" + "e".repeat(64);
const health = () => ({ ok:true, protocol:2, pid:45, embedAvailable:true, embedLoaded:true,
  embedDim:2, embedModelKey:key, embedModel:"fixture", embedDir:"/fixture" });
const encoded = (values = [1,0]) => Buffer.from(new Float32Array(values).buffer).toString("base64");
function packet(body) {
  return { ok:true, dim:2, model:"fixture", modelKey:key, health:health(),
    ...(body.texts ? { vectors:body.texts.map(() => encoded()) } : { vectorB64:encoded() }) };
}
let version = 0;
async function fakeClient(t, reply) {
  const { base, env } = fixture(t);
  Object.assign(process.env, env, { HEPCAT_ML_DAEMON:"1" });
  fs.writeFileSync(env.HEPCAT_ML_SOCK, "fixture");
  const models = path.join(base, "models");
  fs.mkdirSync(models);
  for (const f of ["model_int8.onnx","vocab.txt"]) fs.writeFileSync(path.join(models, f), "fixture");
  let attempts = 0;
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "onnxruntime-node") {
        attempts++;
        throw Error("no native inference permitted in shared clients");
      }
      return next(name, context);
    },
  });
  t.after(() => { hooks.deregister(); assert.equal(attempts, 0); });
  const calls = [];
  t.mock.method(http, "request", (options, cb) => {
    const req = new EventEmitter();
    let body = "";
    req.write = chunk => { body += chunk; };
    req.destroy = () => { req.destroyed = true; };
    req.end = () => {
      assert.equal(options.socketPath, env.HEPCAT_ML_SOCK);
      const data = body ? JSON.parse(body) : null;
      calls.push({ route:options.path, data });
      const send = (value, statusCode = 200) => {
        const raw = typeof value === "string" ? value : JSON.stringify(value);
        cb(Object.assign(Readable.from([Buffer.from(raw)]), { statusCode }));
      };
      reply({ req, route:options.path, data, send, cb });
    };
    return req;
  });
  const client = await import("../shared/local-vector.mjs?isolated=" + ++version);
  return { client, calls };
}

test("shared mode coalesces health and requests, tags vectors, and caps admitted rows", async t => {
  let running = 0, maximum = 0;
  const { client, calls } = await fakeClient(t, ({ route, data, send }) => {
    if (route === "/health") return send(health());
    maximum = Math.max(maximum, ++running);
    setImmediate(() => { running--; send(packet(data)); });
  });
  const statuses = await Promise.all(Array.from({ length:80 }, () => client.getReadyVectorStatus()));
  assert.ok(statuses.every(s => s.ready && s.modelKey === key && s.dim === 2));
  assert.equal(calls.length, 1);
  const values = await Promise.all(Array.from({ length:90 }, (_, i) => client.embedLocalText("条目" + i)));
  assert.equal(values.filter(Boolean).length, 64);
  assert.ok(values.slice(0, 64).every(v => v instanceof Float32Array && v.modelKey === key && v.length === 2));
  assert.deepEqual(Object.keys(values[0]), ["0","1"]);
  assert.equal(maximum, 1);
  assert.equal(calls.length, 9);
  assert.ok(calls.slice(1).every(c => c.route === "/embed" && c.data.kind === "passage" && c.data.texts.length === 8));
  const [passage, query] = await Promise.all([client.embedLocalText("写入"), client.embedLocalText("搜索", { kind:"query" })]);
  assert.equal(passage.modelKey, query.modelKey);
  assert.deepEqual(calls.slice(-2).map(c => c.data.kind), ["query", "passage"]);
  const backlog = Array.from({length:64}, () => client.embedLocalText("queued passage"));
  const priority = client.embedLocalText("urgent", {kind:"query"});
  assert.equal((await priority).modelKey,key);
  assert.equal((await Promise.all(backlog)).filter(Boolean).length,63);
});

test("a shared timeout drops the backlog, prevents a second ONNX load and recovers", async t => {
  let now = 100_000, failing = true;
  t.mock.method(Date, "now", () => now);
  const { client, calls } = await fakeClient(t, ({ req, route, data, send }) => {
    if (route === "/health") return send(health());
    if (failing) req.emit("timeout");
    else send(packet(data));
  });
  assert.equal((await client.getReadyVectorStatus()).modelKey, key);
  assert.deepEqual(await Promise.all(Array.from({ length:36 }, () => client.embedLocalText("fixture"))), Array(36).fill(null));
  assert.equal(client.getLocalVectorStatus().ready, false);
  assert.equal(client.getLocalVectorStatus().dim, 0);
  assert.equal(await client.embedLocalText("still cooling down"), null);
  assert.equal(calls.length, 2);
  failing = false;
  now += 2100;
  assert.equal((await client.getReadyVectorStatus()).modelKey, key);
  assert.equal((await client.embedLocalText("recovered")).modelKey, key);
});

test("failed health and unversioned workers cannot lend a guessed local key to old vectors", async t => {
  let legacy = false, now = 50000;
  t.mock.method(Date,"now",()=>now);
  const { client, calls } = await fakeClient(t, ({ req, route, data, send }) => {
    if (!legacy) return req.emit("timeout");
    const h = { ...health(), protocol:undefined, embedModelKey:undefined };
    send(route === "/health" ? h : { ...packet(data), health:h, modelKey:undefined });
  });
  const stale = await client.getReadyVectorStatus();
  assert.equal(stale.ready, false);
  assert.equal(stale.modelKey, "");
  assert.equal(stale.dim, 0);
  legacy = true;
  assert.equal((await client.getReadyVectorStatus()).ready,false);
  assert.equal(calls.length,1);
  now += 2100;
  const prior = await client.getReadyVectorStatus();
  assert.equal(prior.ready, false);
  assert.equal(prior.modelKey, "");
  assert.equal((await client.embedLocalText("legacy")).modelKey, "");
});

test("malformed, interrupted, over-limit, nonfinite and mismatched packets fail closed", async t => {
  let now = 200_000, scenario;
  t.mock.method(Date, "now", () => now);
  const { client } = await fakeClient(t, args => scenario(args));
  for (scenario of [
    ({ send }) => send("{"),
    ({ send }) => send({ ok:false, error:"busy" }, 503),
    ({ send }) => send("x".repeat(2 * 1024 * 1024 + 1)),
    ({ cb }) => { const res = new EventEmitter(); cb(res); res.emit("aborted"); },
    ({ send, data }) => send({ ...packet(data), vectorB64:encoded([NaN,0]) }),
    ({ send, data }) => send({ ...packet(data), vectorB64:encoded([0,0]) }),
    ({ send, data }) => send({ ...packet(data), vectorB64:encoded([1,0,0]) }),
    ({ send, data }) => send({ ...packet(data), dim:512 }),
    ({ send, data }) => send({ ...packet(data), health:undefined }),
    ({ send, data }) => send({ ...packet(data), health:{ ...health(), protocol:1 } }),
    ({ send, data }) => send({ ...packet(data), modelKey:key.replace("wp2:2","wp2:3") }),
    ({ send, data }) => send({ ...packet(data), health:{ ...health(), embedModelKey:key.replaceAll("e","b") } }),
  ]) {
    now += 3000;
    assert.equal(await client.embedLocalText("synthetic"), null);
    assert.equal(client.getLocalVectorStatus().ready, false);
  }
  assert.equal(client.cosineSimilarity([NaN], [1]), 0);
  assert.equal(client.cosineSimilarity(Object.assign([1],{modelKey:key}), Object.assign([1],{modelKey:"old"})),0);
  assert.equal(client.cosineSimilarity(Object.assign([1],{modelKey:""}), [1]),0);
});

test("real tokenizer, synthetic ONNX output and a versioned fingerprint independent of location", async t => {
  const { base, env } = fixture(t);
  Object.assign(process.env, env);
  const { buildWordPieceTokenizer, loadEmbeddingModel } = await import("../shared/model-paths.mjs");
  const vocab = ["[UNK]","[CLS]","[SEP]","a","##bc","が","ニ","𠮷","㐀","猫","为"].join("\n");
  const vocabPath = path.join(base, "vocab.txt");
  const weights = path.join(base, "model_int8.onnx");
  fs.writeFileSync(vocabPath, vocab);
  fs.writeFileSync(weights, "test weights");
  const encode = buildWordPieceTokenizer(vocabPath);
  assert.deepEqual(encode("ＡＢＣがﾆ𠮷㐀猫"), [1,3,4,5,6,7,8,9,2]);
  assert.deepEqual(encode("v".repeat(10_000)), [1,0,2]);
  assert.equal(encode("猫".repeat(800)).length, 256);
  const seen = [];
  let values = [3,4], released = 0;
  const ort = {
    Tensor:class { constructor(type, data) { this.data = data; } },
    InferenceSession:{ create:async () => ({
      inputNames:["token_type_ids"],
      async run(feeds) {
        seen.push(Array.from(feeds.input_ids.data, Number));
        return { output:{ dims:[1,1,values.length], data:values } };
      },
      release:async () => { released++; },
    }) },
  };
  const meta = { dir:base, name:"bge-base-zh-v1.5-int8", dim:768 };
  const model = await loadEmbeddingModel(meta, ort);
  assert.equal(model.dim, 2);
  assert.match(model.modelKey, /^wp2:2:[a-f0-9]{64}$/);
  const vec = await model.run("猫");
  assert.deepEqual(seen.at(-1), [1,9,2]);
  assert.ok(Math.abs(vec[0] - 0.6) < 1e-6 && Math.abs(vec[1] - 0.8) < 1e-6);
  await model.run("猫", "query");
  assert.equal(seen.at(-1)[1], 10);
  const copy = path.join(base, "copy");
  fs.mkdirSync(copy);
  for (const f of [vocabPath, weights]) fs.copyFileSync(f, path.join(copy, path.basename(f)));
  assert.equal((await loadEmbeddingModel({ ...meta, dir:copy }, ort)).modelKey, model.modelKey);
  fs.writeFileSync(weights, "test Weights");
  const alternate = await loadEmbeddingModel(meta, ort);
  assert.notEqual(alternate.modelKey, model.modelKey);
  fs.appendFileSync(vocabPath, "\n词");
  assert.notEqual((await loadEmbeddingModel(meta, ort)).modelKey, alternate.modelKey);
  values = [1,0,0];
  await assert.rejects(model.run("猫"), /dimensions/);
  values = [NaN,1];
  await assert.rejects(loadEmbeddingModel(meta, ort), /values/);
  assert.equal(released, 1);
});

function invoke(handler, body, url = "/embed", gone = false) {
  const req = Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  Object.assign(req, { method:url === "/health" ? "GET" : "POST", url });
  const res = Object.assign(new EventEmitter(), {
    destroyed:gone, calls:0,
    writeHead(code) { this.code = code; this.calls++; this.headersSent = true; },
    end(s) { this.body = JSON.parse(s); this.writableEnded = true; },
  });
  return { req, res, done:handler(req, res) };
}

test("both daemon lanes bound requests and skip disconnected or expired work", async t => {
  const { env } = fixture(t);
  Object.assign(process.env, env);
  const { createMlHandler } = await import("../shared/ml-daemon.mjs");
  const seen = [];
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const gate = Promise.withResolvers();
  const handler = createMlHandler({
    health, embed:async () => ({
      modelKey:key, dim:2, meta:{ name:"fixture" },
      async run(text, kind) {
        seen.push([text,kind]);
        await gate.promise;
        return new Float32Array([1,0]);
      },
    }),
    complete:async () => { await gate.promise; return 0.75; },
  });
  const first = invoke(handler, { texts:["one","two"], kind:"query", includeHealth:true });
  await tick();
  const rest = Array.from({ length:15 }, (_, i) => invoke(handler, { text:String(i) }));
  const classify = Array.from({ length:10 }, () => invoke(handler, { text:"ok" }, "/complete"));
  await tick();
  const check = invoke(handler, {}, "/health");
  await check.done;
  assert.equal(check.res.body.pendingEmbed, 12);
  assert.equal(check.res.body.pendingComplete, 8);
  assert.equal(rest.filter(item => item.res.code === 503).length, 4);
  assert.equal(classify.filter(item => item.res.code === 503).length, 2);
  first.res.destroyed = true;
  rest[0].res.closed = true;
  rest[1].res.writableEnded = true;
  rest[2].res.emit("error", Error("fixture"));
  now += 5100;
  gate.resolve();
  await Promise.all([first, ...rest, ...classify].map(item => item.done));
  assert.deepEqual(seen, [["one","query"]]);
  assert.equal(first.res.calls + rest[0].res.calls + rest[1].res.calls, 0);
  const batch = invoke(handler, { texts:["a","b"], includeHealth:true });
  await batch.done;
  assert.deepEqual(batch.res.body.vectors, [encoded(),encoded()]);
  assert.equal(batch.res.body.modelKey, key);
  assert.equal(batch.res.body.health.embedModelKey, key);
  const classifyOk = invoke(handler, { text:"ok" }, "/complete");
  await classifyOk.done;
  assert.equal(classifyOk.res.body.score, 0.75);
  const bad = invoke(handler, "{");
  const oversized = invoke(handler, { text:"x".repeat(256 * 1024) });
  const closed = invoke(handler, { text:"hello" }, "/embed", true);
  const broken = invoke(handler, { text:"broken" });
  broken.res.end = () => { throw Error("disconnected"); };
  await Promise.all([bad.done, oversized.done, closed.done, broken.done]);
  assert.equal(bad.res.code, 400);
  assert.equal(oversized.res.code, 413);
  assert.equal(closed.res.calls, 0);
  assert.equal(broken.res.calls, 1);
});

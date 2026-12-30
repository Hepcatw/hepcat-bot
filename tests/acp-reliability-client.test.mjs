import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import children from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { AcpClient } from "../shared/acp-client.mjs";

// Install a local JSON-RPC peer before touching the client. No binaries,
// workspaces, chat services or network connections are needed.
function setup(t, { rejectModel = () => false, hold = () => false } = {}) {
  const workers = [], requests = [], touches = [];
  const original = children.spawn;
  children.spawn = () => {
    const index = workers.length;
    const p = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, killed: false,
      kill() { this.killed = true; },
      send(value) { this.stdout.write(JSON.stringify(value) + "\n"); },
    });
    p.stdin = new Writable({
      write(buf, _, done) {
        const req = JSON.parse(buf.toString());
        requests.push({ ...req, index });
        done();
        if (hold(req.method, index)) return;
        const result = req.method === "session/new" ? {sessionId: "s" + index}
          : req.method === "session/prompt" ? {text: "ok"} : {};
        const error = req.method === "session/set_model" && rejectModel(index);
        queueMicrotask(() => p.send(error
          ? {id: req.id, error:{code: -1, message:"Unknown model ID: demo"}}
          : {id: req.id, result}));
      }
    });
    workers.push(p);
    return p;
  };
  syncBuiltinESMExports();
  const client = new AcpClient({onActivity: () => touches.push(Date.now())});
  t.after(() => {
    client.close();
    children.spawn = original;
    syncBuiltinESMExports();
  });
  return {client, workers, requests, touches};
}

test("disposal forbids resurrection even after the worker exits", async t => {
  const {client, workers} = setup(t);
  await client.ensureReady();
  client.close();
  workers[0].emit("exit", 0);
  await assert.rejects(client.ensureReady(), /closed/);
  await assert.rejects(client.createSession(), /closed/);
  await assert.rejects(client.prompt("s0", "不应发出"), /closed/);
  assert.equal(workers.length, 1);
});

test("late exits, errors and lines cannot disturb a replacement worker", async t => {
  const {client, workers, requests} = setup(t, {hold: m => m === "session/prompt"});
  await client.ensureReady();
  const old = workers[0], oldReader = client.rl;
  old.emit("error", new Error("模拟断开"));
  await client.ensureReady();
  const pending = client.prompt("session", "测试");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.releaseIdleWorker(), false);
  const id = requests.at(-1).id;
  old.emit("exit", 1);
  old.emit("error", new Error("迟到错误"));
  oldReader.emit("line", JSON.stringify({id, result: {text:"旧结果"}}));
  assert.equal(client.proc, workers[1]);
  assert.equal(client.initialized, true);
  assert.equal(client.activeTurns.size, 1);
  assert.equal(client.pending.size, 1);
  workers[1].send({id, result:{text:"新结果"}});
  assert.equal((await pending).text, "新结果");
  assert.equal(client.activeTurns.size, 0);
  assert.equal(client.pending.size, 0);
});

test("stale rejected initialization leaves the next initialization intact", async t => {
  const {client, workers} = setup(t, {hold: (m,i) => i === 0 && m === "initialize"});
  const first = client.ensureReady();
  assert.equal(client.releaseIdleWorker(), false);
  workers[0].emit("error", new Error("连接关闭"));
  const next = client.ensureReady();
  await assert.rejects(first, /连接关闭/);
  await next;
  assert.equal(workers.length, 2);
  assert.equal(client.initialized, true);
  assert.equal(client.proc, workers[1]);
});

test("an idle release leaves a later batch under the same watchdog", async t => {
  const {client, workers, touches} = setup(t);
  await client.createSession();
  const first = touches.length;
  assert.equal(client.releaseIdleWorker(), true);
  assert.equal(workers[0].killed, true);
  assert.equal(client.proc, null);
  assert.equal(await client.createSession(), "s1");
  assert.ok(touches.length > first);
  assert.equal(client.proc, workers[1]);
  assert.equal(client.releaseIdleWorker(), true);
  assert.equal(workers[1].killed, true);
});

test("an aborted prompt never starts a worker", async t => {
  const {client, workers} = setup(t);
  assert.equal((await client.prompt("s0", "测试", {isAborted: () => true})).aborted, true);
  assert.equal(workers.length, 0);
});

test("model selection refreshes one idle worker before sending the prompt once", async t => {
  const {client, workers, requests} = setup(t, {rejectModel: i => i === 0});
  const session = await client.createSession({model:"demo", cwd:"test-dir", mcpServers:[]});
  assert.equal(session, "s1");
  assert.equal((await client.prompt(session, "测试", {model:"demo"})).text, "ok");
  assert.equal(workers.length, 2);
  assert.equal(workers[0].killed, true);
  assert.equal(requests.filter(r => r.method === "session/prompt").length, 1);
  assert.ok(requests.filter(r => r.method === "session/new").every(r => r.params.cwd === "test-dir"));
});

test("persistent model failure neither loops nor buys a wrong-model background turn", async t => {
  const {client, workers, requests} = setup(t, {rejectModel: () => true});
  const session = await client.createSession({model:"demo"});
  const out = await client.prompt(session, "测试", {model:"demo", isBackground:true});
  assert.equal(out.modelSwitchFailed, true);
  assert.equal(workers.length, 2);
  assert.equal(requests.filter(r => r.method === "session/set_model").length, 2);
  assert.equal(requests.filter(r => r.method === "session/prompt").length, 0);
});

test("selection failure never interrupts another active turn", async t => {
  const {client, workers} = setup(t, {rejectModel: () => true});
  await client.ensureReady();
  client.activeTurns.set("other", {});
  await client.createSession({model:"demo"});
  assert.equal(workers.length, 1);
  assert.equal(workers[0].killed, false);
  assert.equal(client.activeTurns.size, 1);
});

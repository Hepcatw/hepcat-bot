import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isolate, bot } from "./support/sandbox.mjs";
import { AcpClient } from "../shared/acp-client.mjs";
import { buildDrawCliArgs } from "../sidecars/gateway/lib/draw-refs.mjs";
import { spawnDetachedDrawProcess } from "../shared/gen-image.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").replace(/\r\n/g, "\n");
function sliceBetween(src, start, end) {
  const i = src.indexOf(start);
  const j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, `Missing slice ${start} .. ${end}`);
  return src.slice(i, j);
}

test("A1: AcpClient error classification (never mutates shared error) & gateway unified <=2 prompt recovery boundary", async () => {
  // 1) AcpClient pre-submit stdin unwritable -> requestSent=false, shared error untouched
  const acp = new AcpClient({ cwd: REPO_ROOT });
  acp.ensureReady = async () => {};
  acp.proc = { killed: false, exitCode: null, stdin: { writable: false } };
  await assert.rejects(acp.prompt("s1", "hello"), (err) => err.requestSent === false);

  // 2) Post-submit transport failure AFTER permission request / tool call / partial output ->
  //    wraps in fresh Error with hadToolCalls / hasPartialOutput without mutating original shared Error!
  const sharedErr = new Error("transport dropped");
  acp.proc = { killed: false, exitCode: null, stdin: { writable: true, write() {} } };
  acp._sendRequest = async (_m, _p) => {
    // Simulate permission request & partial chunk arriving before disconnect
    acp._handleLine(JSON.stringify({ id: 99, method: "session/request_permission", params: { sessionId: "s1", options: [] } }));
    acp._handleLine(JSON.stringify({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: "partial" } } }));
    throw sharedErr;
  };
  await assert.rejects(
    acp.prompt("s1", "hello"),
    (err) => err !== sharedErr && err.cause === sharedErr && err.requestSent === true && err.hadToolCalls === true && err.hasPartialOutput === true,
  );
  assert.equal(sharedErr.requestSent, undefined, "shared Error must never be mutated");
  assert.equal(sharedErr.hadToolCalls, undefined);

  // 3) Verify gateway promptWithRecovery rules directly in isolated VM
  const gw = readRepo("sidecars/gateway/gateway.mjs");
  const recoverySrc = sliceBetween(gw, "    const MAX_PROMPT_ATTEMPTS = 2;", "    try {\n    let pendingTouchMeta");
  const heavyRun = async ({ isOwnerWorkMode = false, needHeavyOwnerAgent = false, sessionOptions = null, promptImpl, loadImpl = async () => {} }) => {
    let loadCalls = 0;
    let promptCalls = 0;
    const client = {
      closed: false,
      ...(sessionOptions ? { sessionOptions } : {}),
      async prompt(sid, txt) { promptCalls += 1; return promptImpl(promptCalls, sid, txt); },
      async loadSession() { loadCalls += 1; return loadImpl(loadCalls); },
    };
    const ctx = {
      isOwnerWorkMode, needHeavyOwnerAgent, turnTimeoutMs: 5000, isTurnAborted: () => false, model: "m",
      effectiveImagePaths: [], effectiveVideoPaths: [], effectiveAudioPaths: [], sessionOptions: () => ({}), log: () => {},
    };
    const api = await vm.runInNewContext(
      `(async () => {\n${recoverySrc}\nreturn { promptWithRecovery, getState: () => ({ promptAttempts, recoveryUsed, workOutcomeUncertain, outcomeUncertain }) };\n})()`,
      ctx,
    );
    return { client, ...api, getCounts: () => ({ promptCalls, loadCalls }) };
  };

  // Case A: non-work heavy owner post-submit -> NO replay (1 prompt, 0 loads)
  {
    const h = await heavyRun({
      needHeavyOwnerAgent: true,
      promptImpl: async () => { throw Object.assign(new Error("dropped"), { requestSent: true, hadToolCalls: false, hasPartialOutput: false }); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /dropped/);
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 0 });
    assert.equal(h.getState().outcomeUncertain, true);
  }
  // Case B: ordinary chat WITH tool calls -> NO replay (1 prompt, 0 loads)
  {
    const h = await heavyRun({
      promptImpl: async () => { throw Object.assign(new Error("tool drop"), { requestSent: true, hadToolCalls: true, hasPartialOutput: false }); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /tool drop/);
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 0 });
  }
  // Case C: ordinary chat with partial output -> NO replay
  {
    const h = await heavyRun({
      promptImpl: async () => { throw Object.assign(new Error("partial drop"), { requestSent: true, hadToolCalls: false, hasPartialOutput: true }); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /partial drop/);
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 0 });
  }
  // Case D: ordinary chat no tools/no output -> 1 hot reload recovery, succeeds on attempt 2
  {
    const h = await heavyRun({
      promptImpl: async (n) => {
        if (n === 1) throw Object.assign(new Error("transient"), { requestSent: true, hadToolCalls: false, hasPartialOutput: false });
        return { text: "recovered" };
      },
    });
    const out = await h.promptWithRecovery(h.client, "s1", "hi");
    assert.equal(out.text, "recovered");
    assert.deepEqual(h.getCounts(), { promptCalls: 2, loadCalls: 1 });
    assert.equal(h.getState().recoveryUsed, true);
  }
  // Case E: hot reload fails -> recoveryUsed is ALREADY true so outer cold rebuild CANNOT stack!
  {
    const h = await heavyRun({
      promptImpl: async () => { throw Object.assign(new Error("transient"), { requestSent: false }); },
      loadImpl: async () => { throw new Error("load failed"); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /load failed/);
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 1 });
    assert.equal(h.getState().recoveryUsed, true);
  }
  // Case F: two requestSent=false failures stop strictly at MAX_PROMPT_ATTEMPTS=2
  {
    const h = await heavyRun({
      isOwnerWorkMode: true,
      promptImpl: async () => { throw Object.assign(new Error("not sent"), { requestSent: false }); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /not sent/);
    assert.deepEqual(h.getCounts(), { promptCalls: 2, loadCalls: 1 });
  }
  // Case G: explicit -32002 missing session OR ordinary session absent from worker's sessionOptions
  // delegates directly to the single outer cold rebuild without burning a futile loadSession call
  {
    const h = await heavyRun({
      sessionOptions: new Map(), // "s1" not tracked on current worker
      promptImpl: async () => { throw Object.assign(new Error("missing"), { requestSent: true, hadToolCalls: false, hasPartialOutput: false }); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /missing/);
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 0 });
    assert.equal(h.getState().recoveryUsed, false, "outer catch gets the single cold-rebuild slot");
  }
  {
    const h = await heavyRun({
      isOwnerWorkMode: true,
      sessionOptions: new Map([["s1", {}]]),
      promptImpl: async () => { throw Object.assign(new Error("not found"), { requestSent: false, acpCode: -32002, sessionMissing: true }); },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"), /not found/);
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 0 });
    assert.equal(h.getState().recoveryUsed, false);
  }

  // Case H (Codex R9-1): unlabeled, missing-boolean, or contradictory metadata MUST STOP on ordinary chat turns!
  const mustStopErrors = [
    new Error("plain unlabeled error"),
    Object.assign(new Error("only requestSent"), { requestSent: true }),
    Object.assign(new Error("missing hasPartialOutput"), { requestSent: true, hadToolCalls: false }),
    Object.assign(new Error("missing hadToolCalls"), { requestSent: true, hasPartialOutput: false }),
    Object.assign(new Error("contradictory tool + not sent"), { requestSent: false, hadToolCalls: true }),
    Object.assign(new Error("contradictory output + not sent"), { requestSent: false, hasPartialOutput: true }),
    Object.assign(new Error("sessionMissing with unlabeled fields"), { sessionMissing: true }),
    Object.assign(new Error("sessionMissing after tool call"), { requestSent: true, hadToolCalls: true, hasPartialOutput: false, sessionMissing: true }),
  ];
  for (const errObj of mustStopErrors) {
    const h = await heavyRun({
      promptImpl: async () => { throw errObj; },
    });
    await assert.rejects(() => h.promptWithRecovery(h.client, "s1", "hi"));
    assert.deepEqual(h.getCounts(), { promptCalls: 1, loadCalls: 0 }, `must not replay: ${errObj.message}`);
    assert.equal(h.getState().outcomeUncertain, true, `must mark outcomeUncertain: ${errObj.message}`);
  }

  // Case I (Codex R9-1): full outer-branch harness combining inner promptWithRecovery + outer catch + !convId cold rebuild
  const fullOuterTurn = async ({
    isOwnerWorkMode = false,
    needHeavyOwnerAgent = false,
    existingSession = "old-1",
    knownOnWorker = true,
    promptImpl,
    loadImpl = async () => {},
    createImpl = async () => "cold-2",
    postReplyHook = null,
  }) => {
    const outerSlice = sliceBetween(gw, "    const MAX_PROMPT_ATTEMPTS = 2;", "    if (!relayTarget) {");
    const counts = { prompt: 0, load: 0, create: 0 };
    const sessionOptionsMap = new Map(knownOnWorker ? [[existingSession, {}]] : []);
    const client = {
      closed: false,
      sessionOptions: sessionOptionsMap,
      async prompt(sid, txt) {
        counts.prompt += 1;
        const res = await promptImpl(counts.prompt, sid, txt);
        if (postReplyHook) postReplyHook(res);
        return res;
      },
      async loadSession(opts) {
        counts.load += 1;
        await loadImpl(counts.load, opts);
        sessionOptionsMap.set(opts.sessionId, opts);
      },
      async createSession(opts) {
        counts.create += 1;
        const id = await createImpl(counts.create, opts);
        sessionOptionsMap.set(id, opts);
        return id;
      },
      async closeSession() {},
    };
    const ctx = {
      crypto: { randomBytes: () => ({ toString: () => "turn1234" }) },
      isOwnerWorkMode,
      needHeavyOwnerAgent,
      turnTimeoutMs: 5000,
      isTurnAborted: () => false,
      model: "m",
      effectiveImagePaths: [],
      effectiveVideoPaths: [],
      effectiveAudioPaths: [],
      sessionOptions: () => ({}),
      log: () => {},
      shouldRotate: false,
      existing: { conversationId: existingSession, turnCount: 1, personaId: "p1", lastActiveAt: Date.now() },
      personaStamp: "p1",
      persona: { id: "p1" },
      personaChanged: false,
      changesAtBuild: [],
      convSeenMemIds: new Map(),
      convSeenProfiles: new Map(),
      convSeenExtras: new Map(),
      refreshSeenMemory() {},
      buildPromptFn: async () => ({ text: "hello" }),
      mediaBypassBlock: "",
      memoryToolsAttached: false,
      pendingSeenLogIds: [],
      pendingEvidenceLogIds: [],
      pendingSeenMemIds: [],
      pendingSeenProfiles: [],
      pendingSeenExtras: [],
      sentPromptText: "",
      registerConversationScope() {},
      scopeRestricted: false,
      getAcpClient: () => client,
      bindPromptSources() {},
      prepareOwnerWorkSession: async () => {},
      activateMemoryTurn() {},
      isProactive: false,
      convId: null,
      directReply: null,
      pendingSessionUpdate: null,
      isEphemeralTurn: false,
      bindFirstTurn: () => true,
      getChatSession: () => null,
      chatKey: "private:999",
      priorProcess: false,
      retired: false,
      cleanupOldConversation: async () => {},
      commitSeenAndSession() {},
      deliveredTask: null,
      recentCompletedPrivateTasks: new Map(),
      touchMemories() {},
      recordRecallLog() {},
    };
    const run = vm.runInNewContext(
      `(async () => {\n${outerSlice}\nreturn { convId, directReply, promptAttempts, recoveryUsed, outcomeUncertain };\n} finally {}\n})()`,
      ctx,
    );
    try {
      const res = await run;
      return { ok: true, res, counts };
    } catch (error) {
      return { ok: false, error, counts };
    }
  };

  // I1: hot reload fails on known session -> NEVER falls through to cold rebuild (1 prompt, 1 load, 0 create)
  {
    const out = await fullOuterTurn({
      knownOnWorker: true,
      promptImpl: async () => { throw Object.assign(new Error("transient"), { requestSent: true, hadToolCalls: false, hasPartialOutput: false }); },
      loadImpl: async () => { throw new Error("hot reload failed"); },
    });
    assert.equal(out.ok, false);
    assert.deepEqual(out.counts, { prompt: 1, load: 1, create: 0 });
  }
  // I2: explicit -32002 missing session on ordinary turn -> single cold rebuild succeeds (2 prompts, 0 loads, 1 create)
  {
    const out = await fullOuterTurn({
      knownOnWorker: true,
      promptImpl: async (n, sid) => {
        if (n === 1) throw Object.assign(new Error("missing"), { requestSent: true, hadToolCalls: false, hasPartialOutput: false, acpCode: -32002, sessionMissing: true });
        return { text: `rebuilt:${sid}` };
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.res.directReply.text, "rebuilt:cold-2");
    assert.deepEqual(out.counts, { prompt: 2, load: 0, create: 1 });
  }
  // I3: explicit missing session cold rebuild ALSO fails on attempt 2 -> strictly stops at 2 prompts, NEVER loops!
  {
    const out = await fullOuterTurn({
      knownOnWorker: true,
      promptImpl: async () => {
        throw Object.assign(new Error("still broken"), { requestSent: false, acpCode: -32002, sessionMissing: true });
      },
    });
    assert.equal(out.ok, false);
    assert.deepEqual(out.counts, { prompt: 2, load: 0, create: 1 });
  }
  // I4: unlabeled error on ordinary turn NEVER triggers load or cold rebuild
  {
    const out = await fullOuterTurn({
      knownOnWorker: false,
      promptImpl: async () => { throw new Error("unlabeled"); },
    });
    assert.equal(out.ok, false);
    assert.deepEqual(out.counts, { prompt: 1, load: 0, create: 0 });
  }
});

test("A2: single-spawn draw preserves literal --bg in prompt, handles fd=0, log open errors, closeSync errors, and zero fd leak", () => {
  // 1) includeBg=false strips ONLY control --bg while preserving literal --bg after --
  const gwBuilt = buildDrawCliArgs("画一只戴着 --bg 徽章的猫", {
    targetType: "group",
    targetId: "123456",
    includeBg: false,
  });
  assert.ok(gwBuilt);
  assert.equal(gwBuilt.cliArgs[0], "--send-group");
  assert.equal(gwBuilt.cliArgs.at(-2), "--");
  assert.equal(gwBuilt.cliArgs.at(-1), "画一只戴着 --bg 徽章的猫");

  // Default CLI compatibility keeps --bg
  const cliBuilt = buildDrawCliArgs("一只猫", { targetType: "private", targetId: "10001" });
  assert.equal(cliBuilt.cliArgs[0], "--bg");

  // 2) spawnDetachedDrawProcess closes fd=0 cleanly and does not misreport closeSync failure after spawn
  const closedFds = [];
  let unrefCalled = false;
  let asyncErrCaught = "";
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 43210,
    unref() { unrefCalled = true; },
  });
  const okRes = spawnDetachedDrawProcess("gen-image.mjs", gwBuilt.cliArgs, {
    logPath: "/tmp/draw.log",
    fsMod: {
      openSync() { return 0; }, // fd === 0 edge case!
      closeSync(fd) { closedFds.push(fd); throw new Error("harmless close error"); },
    },
    spawnFn(_bin, argv, opts) {
      assert.equal(opts.detached, true);
      assert.deepEqual(opts.stdio, ["ignore", 0, 0]);
      assert.ok(!argv.slice(0, argv.indexOf("--")).includes("--bg"));
      return fakeChild;
    },
    onError(err) { asyncErrCaught = err.message; },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.pid, 43210);
  assert.deepEqual(closedFds, [0], "fd=0 must still be closed by parent");
  assert.equal(unrefCalled, true);
  fakeChild.emit("error", new Error("async spawn err"));
  assert.equal(asyncErrCaught, "async spawn err");

  // 3) Unwritable log path refuses spawn cleanly without invoking spawnFn
  let spawnAttempted = false;
  const badLog = spawnDetachedDrawProcess("gen-image.mjs", [], {
    fsMod: { openSync() { throw new Error("EACCES"); }, closeSync() {} },
    spawnFn() { spawnAttempted = true; },
  });
  assert.equal(badLog.ok, false);
  assert.equal(badLog.stage, "log_open");
  assert.equal(spawnAttempted, false);

  // 4) Sync spawn failure closes logFd cleanly (zero fd leak across repeated calls)
  const leaked = new Set();
  let fdSeq = 10;
  for (let i = 0; i < 5; i++) {
    const res = spawnDetachedDrawProcess("gen-image.mjs", [], {
      fsMod: {
        openSync() { const fd = fdSeq++; leaked.add(fd); return fd; },
        closeSync(fd) { leaked.delete(fd); },
      },
      spawnFn() { throw new Error("ENOENT"); },
    });
    assert.equal(res.ok, false);
    assert.equal(res.stage, "spawn_sync");
  }
  assert.equal(leaked.size, 0);
});

test("A3: cross-connection versioned sticker cache, same-hash tag update, rollback safety, defensive cloning, and pre-send disk recheck", async (t) => {
  const { db, base } = await isolate(t, { botQQ: bot, customStickerPriority: 100 });
  const { listCustomStickers, pickStickerByTag } = await import("../shared/stickers.mjs");

  const img1 = path.join(base, "s1.png");
  const img2 = path.join(base, "s2.png");
  fs.writeFileSync(img1, Buffer.from("fake-png-1"));
  fs.writeFileSync(img2, Buffer.from("fake-png-2"));
  const url1 = pathToFileURL(img1).href;
  const url2 = pathToFileURL(img2).href;

  db.prepare("INSERT INTO stickers (hash, url, tags, note, source_chat, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("h1", url1, "开心", "初版", "group:1", Date.now());
  db.prepare("INSERT INTO stickers (hash, url, tags, note, source_chat, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("h2", url2, "坏链接", "损坏测试", "group:1", Date.now());
  // Also insert a malformed file:// URL row to ensure it is treated as missing cleanly
  db.prepare("INSERT INTO stickers (hash, url, tags, note, source_chat, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("h3", "file://invalid%ZZpath", "损坏", "坏URL", "group:1", Date.now());

  const first = listCustomStickers("开心", 20);
  assert.equal(first.length, 1);
  assert.equal(first[0].tags, "开心");
  // Mutating returned object MUST NOT mutate cache!
  first[0].tags = "被篡改";
  assert.equal(listCustomStickers("开心", 20)[0].tags, "开心");

  // Cross-connection update on the EXACT SAME hash (COUNT and MAX(id) unchanged!) -> trigger bumps version!
  const dbPath = db.prepare("PRAGMA database_list").all()[0].file;
  const connB = new DatabaseSync(dbPath);
  try {
    connB.prepare("UPDATE stickers SET tags = ? WHERE hash = ?").run("超级开心", "h1");
    const afterCrossConn = listCustomStickers("超级开心", 20);
    assert.equal(afterCrossConn.length, 1);
    assert.equal(afterCrossConn[0].tags, "超级开心");

    // Rolled-back transaction on connB must NOT leak uncommitted tag!
    connB.exec("BEGIN");
    connB.prepare("UPDATE stickers SET tags = ? WHERE hash = ?").run("未提交幽灵标签", "h1");
    connB.exec("ROLLBACK");
    assert.equal(listCustomStickers("未提交幽灵标签", 20).length, 0);
    assert.equal(listCustomStickers("超级开心", 20).length, 1);
  } finally {
    connB.close();
  }

  // Delete img1 externally on disk while cache is still warm -> pickStickerByTag re-verifies file, invalidates cache, and does NOT return dead file!
  fs.unlinkSync(img1);
  const picked = pickStickerByTag("超级开心");
  assert.ok(!picked || picked.url !== url1, "pre-send file recheck must never return a deleted local file");

  // Hardening (Codex R9 A3 + v5 schema): verify boolean isTransaction, idempotent v5 schema, FTS5, and 3 sticker triggers
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.equal(typeof db.isTransaction, "boolean", "host Node sqlite exposes boolean isTransaction");
  const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'trg_stickers_ver_%'").all();
  assert.equal(triggers.length, 3);
  const fts = db.prepare("SELECT name FROM sqlite_schema WHERE name='memory_fts'").get();
  assert.ok(fts, "FTS5 virtual table installed");
});

test("R9 hardening: shanghai-time deterministic Saturday midnight-crossing and 7-day ASCII weekday format", async () => {
  const { formatShanghaiNowLine } = await import("../shared/shanghai-time.mjs");
  // 2027-01-01T15:59:59Z = 2027-01-01 23:59:59 CST (Fri)
  // 2027-01-01T16:00:00Z = 2027-01-02 00:00:00 CST (Sat)
  const friLine = formatShanghaiNowLine(Date.UTC(2027, 0, 1, 15, 59, 59));
  const satLine = formatShanghaiNowLine(Date.UTC(2027, 0, 1, 16, 0, 0));
  assert.equal(friLine, "2027-01-01 23:59 Fri (UTC+8)");
  assert.equal(satLine, "2027-01-02 00:00 Sat (UTC+8)");
  assert.doesNotMatch(satLine, /周六/);
  for (let d = 0; d < 7; d += 1) {
    const line = formatShanghaiNowLine(Date.UTC(2027, 0, 3 + d, 4, 0, 0));
    assert.match(line, /\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \(UTC\+8\)$/);
    assert.doesNotMatch(line, /周[日一二三四五六]/);
  }
});

test("A4 (Codex R9-2): real write action classification, zero mid-write render, coalesced post-write catch-up, zero unhandledRejection, and web+embedded modes", async () => {
  const html = readRepo("app/panel.html");
  const code = sliceBetween(html, "    class PanelToolError extends Error {}", "    document.querySelectorAll('.tab').forEach");

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    const makePanelEnv = ({ webMode = true, wallVisible = false } = {}) => {
      const serverCalls = [];
      const rendered = [];
      const wallLoads = [];
      const deferreds = [];
      const elements = { botBadge: { textContent: "" }, heroStatus: { textContent: "" }, memGroups: { textContent: "" } };
      const ctx = {
        window: { __HEPCAT_WEB_MODE__: webMode, addEventListener() {} },
        document: { querySelector: () => ({ dataset: { tab: "overview" } }) },
        $: (id) => elements[id] || null,
        state: { config: { botQQ: "10001" } },
        toast() {},
        parseToolResult: (r) => r,
        render: (d) => { ctx.state = d; rendered.push(d); },
        pwWallVisible: () => wallVisible,
        pwHasEditor: () => false,
        loadPersonaWall: async (opts) => { wallLoads.push(opts); },
        setTimeout,
        clearTimeout,
        queueMicrotask,
        app: {
          callServerTool({ name, arguments: args }) {
            const d = Promise.withResolvers();
            serverCalls.push({ name, args });
            deferreds.push({ name, args, ...d });
            return d.promise;
          },
        },
      };
      vm.runInNewContext(`${code}\nthis.__api = { callTool, refreshStatus, isConfirmedReadOnlyPanelCall };`, ctx);
      return { api: ctx.__api, serverCalls, rendered, wallLoads, deferreds, elements, ctx };
    };

    // 1) Real panel UI payloads: positive readonly allowlist; action='rebuild'/'clear'/unknown are WRITES!
    const p = makePanelEnv({ webMode: true, wallVisible: true });
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_get_status", {}), true);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_chat_history", {}), true);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_chat_history", { action: "list" }), true);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_chat_history", { action: "clear" }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_chat_history", { action: "other" }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_token_usage", { action: "stats" }), true);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_token_usage", { action: "clear" }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_memory_recalls", { action: "list", limit: 30 }), true);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_memory_recalls", { action: "clear" }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_memory_recalls", { action: "mutate" }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_memory_assoc_preview", { action: "preview", query: "q" }), true);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_memory_assoc_preview", { action: "rebuild" }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_memory_assoc_preview", { rebuild: true }), false);
    assert.equal(p.api.isConfirmedReadOnlyPanelCall("qq_unknown_future_tool", {}), false);

    // 2) 10 concurrent identical refreshStatus() calls issue EXACTLY ONE qq_get_status RPC!
    const ten = Array.from({ length: 10 }, () => p.api.refreshStatus({ skipWall: true }));
    assert.equal(p.serverCalls.length, 1);
    p.deferreds[0].resolve({ ok: true, config: { botQQ: "10001" }, rev: 1 });
    await Promise.all(ten);
    assert.equal(p.rendered.length, 1);
    assert.equal(p.rendered[0].rev, 1);

    // 3) Slow write (using real panel payload qq_memory_assoc_preview action:'rebuild') with fast reads during write,
    //    WITHOUT caller calling refreshStatus afterward -> ZERO mid-write renders/RPCs, EXACTLY ONE post-write catch-up!
    const wRebuild = p.api.callTool("qq_memory_assoc_preview", { action: "rebuild" }); // index 1
    // Two interleaved writes: start second write (qq_memory_recalls action:'clear') while first is still open
    const wClear = p.api.callTool("qq_memory_recalls", { action: "clear" }); // index 2
    // Reads requested mid-write (skipWall:false then skipWall:true -> skipWall:true MUST NOT swallow full refresh!)
    await p.api.refreshStatus({ skipWall: false });
    await p.api.refreshStatus({ skipWall: true });
    assert.equal(p.serverCalls.length, 3, "no mid-write status RPC issued while writes are active");
    assert.equal(p.rendered.length, 1, "zero mid-write renders");

    // Finish first write -> still 1 active write, so STILL no catch-up read!
    p.deferreds[1].resolve({ ok: true, nodes: 4, edges: 3 });
    await wRebuild;
    await flushMicrotasks();
    assert.equal(p.serverCalls.length, 3, "catch-up waits until ALL active writes settle");

    // Second write FAILS -> write still completes cleanly without waiting for read, and ONE catch-up refresh fires!
    p.deferreds[2].reject(new Error("clear failed"));
    await assert.rejects(() => wClear, /clear failed/);
    await flushMicrotasks();
    assert.equal(p.serverCalls.length, 4, "exactly one post-write catch-up read after last write settles (even on failure)");
    assert.equal(p.serverCalls[3].name, "qq_get_status");
    p.deferreds[3].resolve({ ok: true, config: { botQQ: "10001" }, rev: 2 });
    await flushMicrotasks();
    assert.equal(p.rendered.at(-1).rev, 2);
    assert.equal(p.wallLoads.length, 1, "skipWall:true must not swallow earlier full refresh request");

    // 4) Pre-write read that fails AFTER a write starts is silently discarded (no stale error banner, no unhandledRejection)
    const staleFailRead = p.api.refreshStatus({ skipWall: true }); // index 4
    const w3 = p.api.callTool("qq_config_update", { paused: true }); // index 5
    p.deferreds[4].reject(new Error("stale timeout"));
    await staleFailRead; // swallowed cleanly because write invalidated pre-write read!
    p.deferreds[5].resolve({ ok: true });
    await w3;
    await flushMicrotasks();
    // Catch-up read index 6 queued because staleFailRead failed while write was active
    assert.equal(p.serverCalls.length, 7);
    p.deferreds[6].resolve({ ok: true, config: { botQQ: "10001", paused: true }, rev: 3 });
    await flushMicrotasks();
    assert.equal(p.rendered.at(-1).rev, 3);

    // 5) Direct read rejection caught by caller -> ZERO unhandledRejection (fixes dangling created.finally())!
    const directFail = p.api.refreshStatus({ skipWall: true }); // index 7
    p.deferreds[7].reject(new Error("network down"));
    await assert.rejects(() => directFail, /network down/);
    await flushMicrotasks();
    assert.equal(unhandled.length, 0, "catching refreshStatus must never leak an unhandledRejection");

    // 6) force:true evicts older in-flight read and prevents subsequent normal call from joining old read
    const oldRead = p.api.refreshStatus({ skipWall: true }); // index 8
    const forced = p.api.refreshStatus({ skipWall: true, force: true }); // index 9
    const follower = p.api.refreshStatus({ skipWall: true }); // joins index 9, NOT index 8!
    assert.equal(p.serverCalls.length, 10);
    p.deferreds[9].resolve({ ok: true, config: { botQQ: "10001" }, rev: 9 });
    p.deferreds[8].resolve({ ok: true, config: { botQQ: "10001" }, rev: 8 });
    await Promise.all([oldRead, forced, follower]);
    assert.equal(p.rendered.at(-1).rev, 9);

    // 7) 35s read timeout rejects cleanly, cleans inFlightStatusReads so next call retries, and emits 0 unhandledRejection
    {
      const timers = [];
      const tp = makePanelEnv({ webMode: true });
      tp.ctx.setTimeout = (fn, ms) => { assert.equal(ms, 35000); timers.push(fn); return fn; };
      tp.ctx.clearTimeout = () => {};
      const slow = tp.api.refreshStatus({ skipWall: true });
      assert.equal(timers.length, 1);
      timers[0]();
      await assert.rejects(() => slow, /读取超时/);
      await flushMicrotasks();
      const retryAfterTimeout = tp.api.refreshStatus({ skipWall: true });
      assert.equal(tp.serverCalls.length, 2, "timed-out in-flight entry cleaned so next call issues a fresh RPC");
      tp.deferreds[1].resolve({ ok: true, config: { botQQ: "10001" }, rev: 11 });
      await retryAfterTimeout;
      assert.equal(tp.rendered.at(-1).rev, 11);
      assert.equal(unhandled.length, 0);
    }

    // 8) Embedded host mode (__HEPCAT_WEB_MODE__ = false) also coalesces & catches up cleanly
    const emb = makePanelEnv({ webMode: false });
    const eBoth = Promise.all([emb.api.refreshStatus(), emb.api.refreshStatus()]);
    assert.equal(emb.serverCalls.length, 1);
    assert.equal(emb.serverCalls[0].args.summaryOnly, undefined);
    emb.deferreds[0].resolve({ ok: true, config: { botQQ: "10001" }, rev: 1 });
    await eBoth;
    assert.equal(emb.rendered.length, 1);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

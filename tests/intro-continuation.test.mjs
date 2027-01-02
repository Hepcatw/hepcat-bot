import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isolate, fixture, root, bot, config } from "./support/sandbox.mjs";

const owner = "99999999";
const room = "123456";
const chatKey = `group:${room}`;
const emilia = "2601993974";
const kjiang = "3664498204";
const decoy = "1154574770";

if (process.argv[2] === "--mock-neural-child") {
  runMockNeuralChild().then(
    (result) => process.stdout.write(JSON.stringify(result), () => process.exit(0)),
    (err) => { console.error(err); process.exit(1); },
  );
} else {
  test("P0/P1 group-wiki request isolation, sensitive guard, and quoted continuation", async (t) => {
    const { mem, db } = await isolate(t, {
      ownerQQ: owner,
      botQQ: bot,
      botName: "小基米",
      allowedGroups: [room],
      ignoredBotIds: [],
      workingMemoryTurns: 10,
      maxMemoriesPerTurn: 2,
    });
    const { prepareGroupWiki, resolveQuotedIntroAnchor } = await import("../shared/group-wiki.mjs");
    const { isPureIntroContinuation, buildIntroContinuationQuery } = await import("../shared/memcore/intent.mjs");
    const { createContextPromptBuilder } = await import("../sidecars/gateway/lib/context-prompt.mjs");
    const cfg = {
      ...config,
      ownerQQ: owner,
      botQQ: bot,
      botName: "小基米",
      allowedGroups: [room],
      workingMemoryTurns: 10,
      maxMemoriesPerTurn: 2,
    };

    mem.appendChatLog({ chatKey, botId: bot, senderId: emilia, senderName: "Emilia", text: "大家好" });
    mem.appendChatLog({ chatKey, botId: bot, senderId: kjiang, senderName: "月球上的小K酱", text: "大家好" });
    mem.appendChatLog({ chatKey, botId: bot, senderId: decoy, senderName: "露米娜", text: "大家好" });
    mem.savePersonaPerson(emilia, { nickname: "Emilia", relationship: "群友" }, { ownerQQ: owner });
    mem.savePersonaPerson(decoy, { nickname: "露米娜", relationship: "群友" }, { ownerQQ: owner });
    mem.saveMemory({ scope: chatKey, content: "Emilia发现codex没额度后可以让豆龙干活", subject: "Emilia", aboutQQ: emilia, speakerQQ: emilia, source: "panel", tier: 2 });
    mem.saveMemory({ scope: chatKey, content: "Emilia在养名为洛晞的AI角色", subject: "Emilia", aboutQQ: emilia, speakerQQ: emilia, source: "panel", tier: 2 });
    mem.saveMemory({ scope: chatKey, content: "露米娜有微星X870E暗黑主板", subject: "露米娜", aboutQQ: decoy, speakerQQ: decoy, source: "panel", tier: 2 });

    await t.test("P0: isolated single trigger in 3-message debounced batch builds clean introCandidate", () => {
      const trigLogId = mem.appendChatLog({
        chatKey, botId: bot, messageId: "-858569093", senderId: owner, senderName: "Hepcat",
        text: `@${bot} 介绍一下@${emilia}`,
      });
      const triggerItem = {
        logId: trigLogId,
        messageId: "-858569093",
        senderId: owner,
        senderName: "Hepcat",
        text: `@${bot} 介绍一下@${emilia}`,
        mentionedSelf: true,
        groupAtIds: [bot, emilia],
      };
      const bystander1 = {
        logId: trigLogId + 1,
        messageId: "1276633596",
        senderId: kjiang,
        senderName: "月球上的小K酱",
        text: "这类自动生成的卡片经常会混进别的东西，准不准也只有本人知道" + "很长".repeat(180),
        groupAtIds: [],
      };
      const bystander2 = {
        logId: trigLogId + 2,
        messageId: "2101918585",
        senderId: emilia,
        senderName: "Emilia",
        text: "但我说实话豆龙真好用吧，这能写东西还不用codex额度",
        groupAtIds: [],
      };
      const anchors = new Map();
      const plan = prepareGroupWiki({
        db, chatKey, cfg, selfId: bot, ownerQQ: owner,
        items: [triggerItem, bystander1, bystander2],
        blocked: mem.getNoMemoryUserSet(),
        anchors,
        recallRequest: { mode: "isolated", requestItems: [triggerItem], introEligible: true, anchorEligible: true },
      });
      assert.ok(plan);
      assert.deepEqual([...plan.focus], [emilia]);
      assert.equal(plan.singleSpeaker, "");
      assert.equal(plan.requestSpeaker, owner);
      assert.ok(plan.introCandidate);
      assert.equal(plan.introCandidate.subjectUid, emilia);
      assert.equal(plan.introCandidate.query, "介绍一下");
      assert.doesNotMatch(plan.introCandidate.query, /豆龙|codex|卡片/);
      assert.equal(plan.anchorCandidate?.subjectUid, emilia);
      assert.equal(plan.anchorCandidate?.triggerLogId, trigLogId);
    });

    await t.test("P0: conflicting pre-trim batch stays introEligible=false even if trimmed to 1 item", () => {
      const item = {
        logId: 5001,
        messageId: "5001",
        senderId: owner,
        senderName: "Hepcat",
        text: `@${bot} 介绍一下@${emilia}`,
        mentionedSelf: true,
        groupAtIds: [bot, emilia],
      };
      const plan = prepareGroupWiki({
        db, chatKey, cfg, selfId: bot, ownerQQ: owner,
        items: [item],
        blocked: mem.getNoMemoryUserSet(),
        recallRequest: { mode: "batch", requestItems: [item], introEligible: false, anchorEligible: false },
      });
      assert.equal(plan.introCandidate, null);
      assert.equal(plan.anchorCandidate, null);
    });

    await t.test("P0: pure continuation classifier helpers accept narrow forms and reject attribute qualifiers", () => {
      assert.equal(isPureIntroContinuation("详细点"), true);
      assert.equal(isPureIntroContinuation("再展开说说！"), true);
      assert.equal(isPureIntroContinuation("详细说说她的学校"), false);
      assert.equal(isPureIntroContinuation("详细点，尤其是codex"), false);
      assert.equal(isPureIntroContinuation("详细点[项目]"), false);
      assert.equal(buildIntroContinuationQuery("介绍一下", "详细点"), "介绍一下。详细点");
      assert.equal(buildIntroContinuationQuery("介绍一下", "详细说说学校"), "");
    });

    await t.test("P1: resolveQuotedIntroAnchor recovers Emilia via verified replyAnchors and ignores bot text", () => {
      const now = Date.now();
      const origId = mem.appendChatLog({
        chatKey, botId: bot, messageId: "-9001", senderId: owner, senderName: "Hepcat",
        text: `@${bot} 介绍一下@${emilia}`, createdAt: now - 40_000,
      });
      // Bot message deliberately contains a hallucinated wrong @decoy and empty reply_to_id/bot_reply_to.
      const botLogId = mem.appendChatLog({
        chatKey, botId: bot, isBot: true, messageId: "-1426814644", senderId: bot, senderName: "小基米",
        text: `老大，这位 @${decoy} 就是大名鼎鼎的大师！`, createdAt: now - 10_000,
      });
      const followLogId = mem.appendChatLog({
        chatKey, botId: bot, messageId: "-265906381", senderId: owner, senderName: "Hepcat",
        text: `@${bot} 详细点`, replyToId: "-1426814644", createdAt: now,
      });
      const checkNow = Date.now();
      const anchors = new Map();
      anchors.set(`${bot}/${chatKey}/${origId}`, { groupAtIds: [bot, emilia], replyToId: "" });
      const replyAnchors = new Map();
      replyAnchors.set(`${bot}/${chatKey}/-1426814644`, {
        botLogId,
        triggerLogId: origId,
        triggerMessageId: "-9001",
        requesterId: owner,
        subjectUid: emilia,
        firstDecision: null,
        createdAt: checkNow - 10_000,
      });

      const followItem = {
        logId: followLogId,
        messageId: "-265906381",
        senderId: owner,
        senderName: "Hepcat",
        text: `@${bot} 详细点`,
        mentionedSelf: true,
        repliedToBot: true,
        replyToId: "-1426814644",
        groupAtIds: [bot],
      };
      const plan = prepareGroupWiki({
        db, chatKey, cfg, selfId: bot, ownerQQ: owner,
        items: [followItem],
        blocked: mem.getNoMemoryUserSet(),
        anchors,
        replyAnchors,
        recallRequest: { mode: "single", requestItems: [followItem], introEligible: true, anchorEligible: true },
        now: checkNow,
      });
      assert.deepEqual([...plan.focus], [emilia]);
      assert.equal(plan.fromFollowUp, true);
      assert.equal(plan.introCandidate?.subjectUid, emilia);
      assert.equal(plan.introCandidate?.selfUid, "");
      assert.equal(plan.introCandidate?.isFollowUpSubject, true);
      assert.equal(plan.introCandidate?.continuation?.previousHumanQuery, "介绍一下");
      assert.equal(plan.anchorCandidate, null, "follow-up turns do not chain new reply anchors");

      // Different requester must fail closed.
      const otherReq = resolveQuotedIntroAnchor({
        db, chatKey, bot,
        item: { ...followItem, senderId: kjiang },
        people: plan.people, excluded: plan.excluded, blocked: mem.getNoMemoryUserSet(),
        replyAnchors, anchors, wakeNames: new Set(["小基米"]), turns: 10, now: checkNow,
      });
      assert.equal(otherReq, null);

      // Expired anchor (>180s) must fail closed.
      const expired = resolveQuotedIntroAnchor({
        db, chatKey, bot,
        item: followItem,
        people: plan.people, excluded: plan.excluded, blocked: mem.getNoMemoryUserSet(),
        replyAnchors, anchors, wakeNames: new Set(["小基米"]), turns: 10, now: checkNow + 200_000,
      });
      assert.equal(expired, null);

      // Opted-out subject after Round 1 must fail closed.
      const optedOutBlock = new Set([emilia]);
      const optedOutRes = resolveQuotedIntroAnchor({
        db, chatKey, bot,
        item: followItem,
        people: plan.people, excluded: new Set([...plan.excluded, emilia]), blocked: optedOutBlock,
        replyAnchors, anchors, wakeNames: new Set(["小基米"]), turns: 10, now: checkNow,
      });
      assert.equal(optedOutRes, null);

      // Missing anchor must fail closed (never guess from bot text).
      const noAnchor = resolveQuotedIntroAnchor({
        db, chatKey, bot,
        item: followItem,
        people: plan.people, excluded: plan.excluded, blocked: mem.getNoMemoryUserSet(),
        replyAnchors: new Map(), anchors, wakeNames: new Set(["小基米"]), turns: 10, now: checkNow,
      });
      assert.equal(noAnchor, null);
    });

    await t.test("P0: secret beyond char 260 blocks both groupPlan and ordinary recall", async () => {
      const builder = createContextPromptBuilder({
        getSelfId: () => bot,
        isAcpBackend: () => true,
        resolveContextBudgets: () => ({ maxMemoriesPerTurn: 2, firstTurnRecentContextLines: 5, maxRecentContextLines: 5, maxMsgChars: 180, maxDirectMsgChars: 400 }),
        convSeenLogIds: new Map(),
        convSeenMemIds: new Map(),
        convSeenProfiles: new Map(),
        convSeenExtras: new Map(),
        restartNotifiedChats: new Set(),
        GATEWAY_STARTED_TIME_STR: "2027-01-01 00:00:00",
        MAX_RECENT_CONTEXT_LINES: 5,
        MAX_MSG_CHARS: 180,
        OWNER_MSG_CHARS: 4000,
      });
      const paddedSecret = `Emilia的豆龙和codex怎么用？${"说明".repeat(150)} ${"sk-" + "proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"}`;
      const built = await builder.buildBridgePrompt({
        chatKey,
        targetType: "group",
        targetId: room,
        isOwner: true,
        ownerQQ: owner,
        botName: "小基米",
        items: [{ logId: 6001, messageId: "6001", senderId: owner, senderName: "Hepcat", text: paddedSecret, mentionedSelf: true, groupAtIds: [bot] }],
        convId: "conv-secret",
      });
      assert.doesNotMatch(built.text, /\[GROUP_WIKI\]|\[MEMORIES\]|\[RELATIONS\]|洛晞/);
      assert.equal(built.pendingReplyAnchor, null);
    });
  });

  test("P0/P1 end-to-end neural mock: isolated Round 1, timeout recovery on Round 2, and attribute rejection", async (t) => {
    const { base, env } = fixture(t, {
      ownerQQ: owner,
      botQQ: bot,
      botName: "小基米",
      allowedGroups: [room],
      ignoredBotIds: [],
      workingMemoryTurns: 10,
      maxMemoriesPerTurn: 2,
    });
    const sockPath = process.platform === "win32"
      ? "\\\\.\\pipe\\hepcat-test-" + path.basename(base)
      : path.join(base, "mock-ml.sock");
    const r = spawnSync(process.execPath, ["tests/intro-continuation.test.mjs", "--mock-neural-child", sockPath], {
      cwd: root,
      env: { ...env, HEPCAT_ML_DAEMON: "1", HEPCAT_ML_SOCK: sockPath },
      windowsHide: true,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(r.status, 0, r.stderr || r.error?.message);
    const out = JSON.parse(r.stdout);

    // 1. Round 1 (3-message batch with isolated trigger) gets full Emilia Wiki card.
    assert.match(out.round1Prompt, /\[GROUP_WIKI\][\s\S]*Emilia\(2601993974\)[\s\S]*洛晞/);
    assert.equal(out.round1Anchor?.subjectUid, emilia);
    assert.equal(out.round1Anchor?.firstDecision, "subject");
    assert.equal(out.calls.some((c) => c.route === "/verify" && c.body?.introIntent && /豆龙|卡片/.test(c.body.query)), false);

    // 2. Round 2 after Round 1 timeout (firstDecision=null) re-verifies original query then combined query -> recovers Emilia Wiki!
    assert.match(out.round2RecoveryPrompt, /\[GROUP_WIKI\][\s\S]*Emilia\(2601993974\)[\s\S]*洛晞/);
    assert.doesNotMatch(out.round2RecoveryPrompt, /暗黑主板|\[MEMORIES\]/, "wrong bot text @decoy must never leak decoy facts");
    const wikiOnly = out.round2RecoveryPrompt.split("[GROUP_WIKI]")[1]?.split("[CURRENT]")[0] || "";
    assert.doesNotMatch(wikiOnly, /露米娜|1154574770|微星X870E/);

    // 3. Round 2 after specific attribute query ("Emilia 的学校在哪") -> original check returns none -> NEVER dumps full Wiki!
    assert.doesNotMatch(out.round2AttrPrompt, /海龟汤|创作漫画|洛晞/);
  });
}

async function runMockNeuralChild() {
  const sockPath = process.argv[3];
  const calls = [];
  let failNextIntro = false;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      calls.push({ route: req.url, body });
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true, protocol: 2,
          rerankAvailable: true, rerankLoaded: true, rerankModel: "bge-reranker-base",
          verifierAvailable: true, verifierLoaded: true, verifierModel: "mock-qwen",
          embedAvailable: false, embedLoaded: false,
        }));
        return;
      }
      if (req.url === "/rerank") {
        const passages = Array.isArray(body.passages) ? body.passages : [];
        const q = String(body.query || "");
        const scores = passages.map((p) => {
          if (p.includes("全面介绍")) return /介绍/.test(q) ? 2.5 : -1.8;
          if (p.includes("单一事实")) return /学校|项目/.test(q) ? 2.2 : 0.1;
          return 0.0;
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, model: "bge-reranker-base", scores }));
        return;
      }
      if (req.url === "/verify") {
        if (body.introIntent) {
          if (failNextIntro) {
            failNextIntro = false;
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "timeout" }));
            return;
          }
          const q = String(body.query || "");
          const isSpecific = /学校|项目|codex/.test(q);
          const isIntro = /介绍/.test(q) && !isSpecific;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, model: "mock-qwen", introIntent: true, decision: isIntro ? "subject" : "none", indices: [] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, model: "mock-qwen", indices: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, resolve);
  });
  try {
    const mem = await import("../shared/memory.mjs");
    const db = mem.getDb();
    const { createContextPromptBuilder } = await import("../sidecars/gateway/lib/context-prompt.mjs");
    const cfg = {
      ...config,
      ownerQQ: owner,
      botQQ: bot,
      botName: "小基米",
      allowedGroups: [room],
      workingMemoryTurns: 10,
      maxMemoriesPerTurn: 2,
    };

    mem.appendChatLog({ chatKey, botId: bot, senderId: emilia, senderName: "Emilia", text: "hi" });
    mem.appendChatLog({ chatKey, botId: bot, senderId: kjiang, senderName: "月球上的小K酱", text: "hi" });
    mem.appendChatLog({ chatKey, botId: bot, senderId: decoy, senderName: "露米娜", text: "hi" });
    mem.savePersonaPerson(emilia, { nickname: "Emilia", relationship: "群友" }, { ownerQQ: owner });
    mem.savePersonaPerson(decoy, { nickname: "露米娜", relationship: "群友" }, { ownerQQ: owner });
    const f1 = mem.saveMemory({ scope: chatKey, content: "Emilia平时进行AI开发并用豆龙辅助", subject: "Emilia", aboutQQ: emilia, speakerQQ: emilia, source: "panel", tier: 2 });
    const f2 = mem.saveMemory({ scope: chatKey, content: "Emilia在养名为洛晞的AI角色，业余创作漫画并准备海龟汤", subject: "Emilia", aboutQQ: emilia, speakerQQ: emilia, source: "panel", tier: 2 });
    mem.saveMemory({ scope: chatKey, content: "露米娜有微星X870E暗黑主板", subject: "露米娜", aboutQQ: decoy, speakerQQ: decoy, source: "panel", tier: 2 });
    const facts = mem.groupWikiFacts(db, emilia, new Set(), chatKey, []);
    const cardText = "TA平时进行AI开发并用豆龙辅助。TA在养名为洛晞的AI角色，业余创作漫画并准备海龟汤。";
    mem.saveUserWikiCard(emilia, cardText, {
      sources: facts.map((f, idx) => ({ id: f.id, ...(idx === 0 ? { auditVersion: 1 } : {}) })),
      roomScope: chatKey,
      auditVersion: 1,
    });

    const builder = createContextPromptBuilder({
      getSelfId: () => bot,
      isAcpBackend: () => true,
      resolveContextBudgets: () => ({ maxMemoriesPerTurn: 2, firstTurnRecentContextLines: 5, maxRecentContextLines: 5, maxMsgChars: 180, maxDirectMsgChars: 400 }),
      convSeenLogIds: new Map(),
      convSeenMemIds: new Map(),
      convSeenProfiles: new Map(),
      convSeenExtras: new Map(),
      restartNotifiedChats: new Set(),
      GATEWAY_STARTED_TIME_STR: "2027-01-01 00:00:00",
      MAX_RECENT_CONTEXT_LINES: 5,
      MAX_MSG_CHARS: 180,
      OWNER_MSG_CHARS: 4000,
    });

    // Scenario 1: Round 1 3-message debounced batch -> isolated trigger -> full Emilia Wiki card!
    const t1LogId = mem.appendChatLog({ chatKey, botId: bot, messageId: "-858569093", senderId: owner, senderName: "Hepcat", text: `@${bot} 介绍一下@${emilia}` });
    const t1Items = [
      { logId: t1LogId, messageId: "-858569093", senderId: owner, senderName: "Hepcat", text: `@${bot} 介绍一下@${emilia}`, mentionedSelf: true, groupAtIds: [bot, emilia] },
      { logId: t1LogId + 1, messageId: "1276633596", senderId: kjiang, senderName: "月球上的小K酱", text: "这类自动生成的卡片经常会混进别的东西", groupAtIds: [] },
      { logId: t1LogId + 2, messageId: "2101918585", senderId: emilia, senderName: "Emilia", text: "但我说实话豆龙真好用吧，这能写东西还不用codex额度", groupAtIds: [] },
    ];
    const r1 = await builder.buildBridgePrompt({
      chatKey, targetType: "group", targetId: room, isOwner: false, ownerQQ: owner, botName: "小基米",
      items: t1Items,
      recallRequest: { mode: "isolated", requestItems: [t1Items[0]], introEligible: true, anchorEligible: true },
      convId: "conv-1",
    });

    // Scenario 2: Round 1 timed out (firstDecision=null), bot gave short reply mentioning WRONG @decoy; Round 2 quotes bot and says "详细点" -> recovers Emilia Wiki!
    failNextIntro = true;
    const t2aLogId = mem.appendChatLog({ chatKey, botId: bot, messageId: "-9101", senderId: owner, senderName: "Hepcat", text: `@${bot} 介绍一下@${emilia}` });
    const t2aItem = { logId: t2aLogId, messageId: "-9101", senderId: owner, senderName: "Hepcat", text: `@${bot} 介绍一下@${emilia}`, mentionedSelf: true, groupAtIds: [bot, emilia] };
    const r2a = await builder.buildBridgePrompt({
      chatKey, targetType: "group", targetId: room, isOwner: true, ownerQQ: owner, botName: "小基米",
      items: [t2aItem],
      recallRequest: { mode: "single", requestItems: [t2aItem], introEligible: true, anchorEligible: true },
      convId: "conv-2",
    });
    assert.equal(r2a.pendingReplyAnchor?.firstDecision, null);
    const bot2LogId = mem.appendChatLog({
      chatKey, botId: bot, isBot: true, messageId: "-1426814644", senderId: bot, senderName: "小基米",
      text: `老大，这位 @${decoy} 就是微星X870E大师！`,
    });
    builder.recordReplyAnchor({ ...r2a.pendingReplyAnchor, botMessageId: "-1426814644", botLogId: bot2LogId });
    const t2bLogId = mem.appendChatLog({
      chatKey, botId: bot, messageId: "-265906381", senderId: owner, senderName: "Hepcat",
      text: `@${bot} 详细点`, replyToId: "-1426814644",
    });
    const t2bItem = {
      logId: t2bLogId, messageId: "-265906381", senderId: owner, senderName: "Hepcat",
      text: `@${bot} 详细点`, mentionedSelf: true, repliedToBot: true, replyToId: "-1426814644", groupAtIds: [bot],
    };
    const r2b = await builder.buildBridgePrompt({
      chatKey, targetType: "group", targetId: room, isOwner: true, ownerQQ: owner, botName: "小基米",
      items: [t2bItem],
      extraContext: `[QUOTED 被引用的原消息]\n- [msg=-1426814644] 小基米(${bot}): 老大，这位 @${decoy} 就是微星X870E大师！`,
      recallExtraContext: "",
      rawRecallExtraContext: "",
      recallRequest: { mode: "single", requestItems: [t2bItem], introEligible: true, anchorEligible: true },
      convId: "conv-2",
    });

    // Scenario 3: Original was specific attribute question ("Emilia 的学校在哪") -> Round 2 "详细点" MUST NOT dump full Wiki!
    const t3aLogId = mem.appendChatLog({ chatKey, botId: bot, messageId: "-9201", senderId: owner, senderName: "Hepcat", text: `@${bot} @${emilia} 的学校在哪` });
    const t3aItem = { logId: t3aLogId, messageId: "-9201", senderId: owner, senderName: "Hepcat", text: `@${bot} @${emilia} 的学校在哪`, mentionedSelf: true, groupAtIds: [bot, emilia] };
    const r3a = await builder.buildBridgePrompt({
      chatKey, targetType: "group", targetId: room, isOwner: true, ownerQQ: owner, botName: "小基米",
      items: [t3aItem],
      recallRequest: { mode: "single", requestItems: [t3aItem], introEligible: true, anchorEligible: true },
      convId: "conv-3",
    });
    const bot3LogId = mem.appendChatLog({
      chatKey, botId: bot, isBot: true, messageId: "-1426814655", senderId: bot, senderName: "小基米",
      text: "这个我不太确定呢",
    });
    builder.recordReplyAnchor({ ...r3a.pendingReplyAnchor, botMessageId: "-1426814655", botLogId: bot3LogId });
    const t3bLogId = mem.appendChatLog({
      chatKey, botId: bot, messageId: "-265906399", senderId: owner, senderName: "Hepcat",
      text: `@${bot} 详细点`, replyToId: "-1426814655",
    });
    const t3bItem = {
      logId: t3bLogId, messageId: "-265906399", senderId: owner, senderName: "Hepcat",
      text: `@${bot} 详细点`, mentionedSelf: true, repliedToBot: true, replyToId: "-1426814655", groupAtIds: [bot],
    };
    const r3b = await builder.buildBridgePrompt({
      chatKey, targetType: "group", targetId: room, isOwner: true, ownerQQ: owner, botName: "小基米",
      items: [t3bItem],
      recallRequest: { mode: "single", requestItems: [t3bItem], introEligible: true, anchorEligible: true },
      convId: "conv-3",
    });

    return {
      round1Prompt: r1.text,
      round1Anchor: r1.pendingReplyAnchor,
      round2RecoveryPrompt: r2b.text,
      round2AttrPrompt: r3b.text,
      calls,
    };
  } finally {
    server.close();
  }
}

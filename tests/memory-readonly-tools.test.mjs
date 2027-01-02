import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { isolate, bot, peer, root } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

test("v5 memory upgrade: Shanghai time, FTS5 isolation, high-traffic sampling, MCP turn-auth, and anti-resurrection", async t => {
  const owner = "99999999";
  const room = "group:123456";
  const otherRoom = "group:234567";
  const userA = peer;
  const userB = "10000022";
  const userC = "10000023";
  const blockedUid = "10000099";

  const { mem, db } = await isolate(t, {
    botQQ: bot,
    ownerQQ: owner,
    allowedGroups: ["123456", "234567"],
    dryRun: false,
    memoryDistillEnabled: true,
    memoryDistillMinMessages: 2,
    memoryDistillPresentOnly: false,
  });

  const { resolveStructuredTimeSpec } = await import("../shared/shanghai-time.mjs");
  const {
    isFtsAvailable,
    searchFtsVisible,
    setFtsAvailableOverrideForTest,
  } = await import("../shared/memory-search-fts.mjs");
  const {
    queryPerson,
    queryByDate,
    queryEvent,
    queryEvidence,
  } = await import("../shared/memory-readonly-query.mjs");
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");
  const { distillChatKey } = await import("../shared/memory-distiller.mjs");
  const { drainPendingInlineMemories } = await import("../shared/outbound.mjs");
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const { blockUser, unblockUser } = await import("../shared/safety-guard.mjs");

  const mkCtx = (overrides = {}) => ({
    db,
    botId: bot,
    chatKey: room,
    requesterId: userB,
    isOwner: false,
    ownerQQ: owner,
    ...overrides,
  });

  await t.test("deterministic Shanghai calendar math rejects natural language strings and resolves exact UTC+8 bounds", () => {
    const nowMs = Date.parse("2027-01-01T21:05:00+08:00");
    assert.equal(resolveStructuredTimeSpec("今天早上", nowMs).ok, false);
    assert.equal(resolveStructuredTimeSpec(null, nowMs).ok, false);

    const morning = resolveStructuredTimeSpec({ unit: "day", offset: 0, dayPart: "morning" }, nowMs);
    assert.equal(morning.ok, true);
    assert.equal(morning.startIso, "2027-01-01T05:00+08:00");
    assert.equal(morning.endIso, "2027-01-01T12:00+08:00");
    assert.equal(morning.dayKey, "2027-01-01");

    // 2026-12-29 + 5 days = 2027-01-03 (exact Shanghai midnight)
    const fiveDays = resolveStructuredTimeSpec({
      reference: "anchor_date",
      anchorDate: { year: 2026, month: 12, day: 29 },
      unit: "day",
      offset: 5,
    }, nowMs);
    assert.equal(fiveDays.ok, true);
    assert.equal(fiveDays.dayKey, "2027-01-03");
    assert.equal(fiveDays.startIso, "2027-01-03T00:00+08:00");

    // Leap year date
    const leap = resolveStructuredTimeSpec({ year: 2028, month: 2, day: 29 }, nowMs);
    assert.equal(leap.ok, true);
    assert.equal(leap.dayKey, "2028-02-29");
    assert.equal(resolveStructuredTimeSpec({ year: 2027, month: 2, day: 29 }, nowMs).ok, false);
  });

  await t.test("FTS5 doc_map separates chat_log.id === memories.id, rolls back cleanly, deletes on retract/forget, and never lets 96 hidden rows crowd out #97", () => {
    assert.equal(isFtsAvailable(db), true);
    // Force identical numeric source_id across chat_log and memories.
    const logId = mem.appendChatLog({
      chatKey: room,
      senderId: userA,
      senderName: "阿明",
      botId: bot,
      text: "还有五天考流体力学和蒸馏塔",
    });
    const saved = mem.saveMemory({
      scope: room,
      subject: "阿明",
      aboutQQ: userA,
      aboutName: "阿明",
      speakerQQ: userA,
      content: "阿明一月初要考流体力学",
      tier: 2,
    });
    assert.ok(logId > 0 && saved.id > 0);
    // Even when IDs coincide (both = 1), doc_map keeps independent doc_ids!
    assert.equal(logId, saved.id);
    const mapRows = db.prepare("SELECT source_kind, source_id, doc_id FROM memory_fts_map WHERE source_id=? ORDER BY source_kind").all(logId);
    assert.equal(mapRows.length, 2);
    assert.notEqual(mapRows[0].doc_id, mapRows[1].doc_id);

    // Transactional ROLLBACK leaves FTS5 untouched.
    db.exec("BEGIN");
    let rolledLog = 0;
    try {
      rolledLog = mem.appendChatLog({
        chatKey: room,
        senderId: userA,
        senderName: "阿明",
        botId: bot,
        text: "回滚专属量子热力学实验",
      });
      assert.ok(searchFtsVisible(db, { botId: bot, scopes: [room], terms: ["量子热力学"], autoSync: false }).logs.some(r => r.id === rolledLog));
    } finally {
      db.exec("ROLLBACK");
    }
    assert.equal(searchFtsVisible(db, { botId: bot, scopes: [room], terms: ["量子热力学"], autoSync: false }).logs.length, 0);

    // 96 hidden/blocked/other-room rows MUST NOT crowd out the #97 visible row!
    blockUser(blockedUid, { category: "test" });
    try {
      for (let i = 0; i < 48; i++) {
        mem.appendChatLog({ chatKey: room, senderId: blockedUid, senderName: "屏蔽者", botId: bot, text: `热传递干扰消息${i}` });
        mem.appendChatLog({ chatKey: otherRoom, senderId: userB, senderName: "别群者", botId: bot, text: `热传递别群消息${i}` });
      }
      const visible97 = mem.appendChatLog({ chatKey: room, senderId: userA, senderName: "阿明", botId: bot, text: "热传递复习重点在第九章" });
      const res = searchFtsVisible(db, { botId: bot, scopes: [room], terms: ["热传递"], limit: 5, autoSync: false });
      assert.deepEqual(res.logs.map(r => r.id), [visible97]);
    } finally {
      unblockUser(blockedUid);
    }

    // Immediate deletion on hide / supersede / clearChatLogs (zero ghost tokens).
    db.prepare("UPDATE chat_log SET memory_visible=0 WHERE id=?").run(logId);
    assert.equal(searchFtsVisible(db, { botId: bot, scopes: [room], terms: ["蒸馏塔"], sourceKind: "log", autoSync: false }).logs.length, 0);
    // Memory with identical source_id is STILL intact!
    assert.equal(searchFtsVisible(db, { botId: bot, scopes: [room], terms: ["流体力学"], sourceKind: "mem", autoSync: false }).memories.length, 1);
    db.prepare("UPDATE chat_log SET memory_visible=1 WHERE id=?").run(logId);

    // FTS5 unavailable graceful degradation: person & date queries still work; event search reports degraded=true.
    setFtsAvailableOverrideForTest(db, false);
    try {
      const evDeg = queryEvent(mkCtx(), { topicTerms: ["流体力学"] });
      assert.equal(evDeg.ok, true);
      assert.equal(evDeg.ftsAvailable, false);
      assert.equal(evDeg.degraded, true);
      const pRes = queryPerson(mkCtx(), { personRef: userA, purpose: "intro" });
      assert.equal(pRes.ok, true);
      assert.equal(pRes.status, "resolved");
    } finally {
      setFtsAvailableOverrideForTest(db, null);
    }
  });

  await t.test("high-traffic 1,200-msg morning sampling preserves 3-min isolated decision, un-replied cancellation, and thread correction with honest coverage counts", () => {
    const busyRoom = "group:123456";
    // Use an isolated future date (2027-02-10 morning 05:00-12:00 UTC+8) with ZERO memories to prove
    // queryByDate reads live chat_log and never falsely claims "nothing happened".
    const baseMs = Date.parse("2027-02-10T06:00:00+08:00");
    const insertLog = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible, reply_to_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
    `);
    db.exec("BEGIN");
    let seq = 10000;
    // 1,180 high-frequency banter messages from 2 chatty speakers
    for (let i = 0; i < 1180; i++) {
      const ts = baseMs + i * 15_000; // spread over ~5 hours
      const sid = i % 2 === 0 ? userB : userC;
      const sname = i % 2 === 0 ? "水群甲" : "水群乙";
      insertLog.run(busyRoom, sid, sname, String(++seq), `日常闲聊灌水第${i}条哈哈`, ts, bot, "");
    }
    // Inject a 3-min isolated decision by a low-frequency speaker
    const decisionSpeaker = "10000051";
    insertLog.run(busyRoom, decisionSpeaker, "组长", String(++seq), "大家注意，下周二下午三点在东门开项目评审会，不要迟到", baseMs + 420 * 15_000 + 3000, bot, "");
    // Inject a single un-replied cancellation by a low-frequency speaker
    const cancelSpeaker = "10000052";
    insertLog.run(busyRoom, cancelSpeaker, "小舟", String(++seq), "明早七点的公园晨跑因为下大雨临时取消了", baseMs + 810 * 15_000 + 5000, bot, "");
    // Inject a reply-chain with an initial proposal and a thread-end reschedule
    const rootMid = String(++seq);
    insertLog.run(busyRoom, "10000053", "阿林", rootMid, "周五晚上聚餐先定在老街烧烤吧", baseMs + 950 * 15_000, bot, "");
    for (let k = 0; k < 5; k++) {
      insertLog.run(busyRoom, userB, "水群甲", String(++seq), `烧烤不错附议${k}`, baseMs + 950 * 15_000 + (k + 1) * 2000, bot, rootMid);
    }
    insertLog.run(busyRoom, "10000053", "阿林", String(++seq), "刚问了满座，周五聚餐地点最终改到西溪餐厅了", baseMs + 950 * 15_000 + 30_000, bot, rootMid);
    db.exec("COMMIT");

    const res = queryByDate(mkCtx({ nowMs: Date.parse("2027-02-10T14:00:00+08:00") }), {
      timeSpec: { year: 2027, month: 2, day: 10, dayPart: "morning" },
      budget: 48,
    });
    assert.equal(res.ok, true);
    assert.equal(res.memories.length, 0);
    assert.equal(res.coverage.fullCoverage, false);
    assert.ok(res.coverage.totalVisibleMessages >= 1185);
    assert.ok(res.coverage.sampledMessages <= 48);
    assert.ok(res.coverage.timeBuckets.length >= 2);
    const joined = res.timeline.map(r => r.text).join("\n");
    assert.match(joined, /项目评审会/, "3-minute isolated decision must survive 1,200-msg burst");
    assert.match(joined, /晨跑.*取消/, "single un-replied cancellation must survive 1,200-msg burst");
    assert.match(joined, /西溪餐厅/, "thread-end correction must survive 1,200-msg burst");

    // Drill-down on a narrow 2-minute window gives fullCoverage = true
    const narrowStart = baseMs + 950 * 15_000 - 1000;
    const narrow = queryByDate(mkCtx({ nowMs: Date.parse("2027-02-10T14:00:00+08:00") }), {
      timeSpec: { startMs: narrowStart, endMs: narrowStart + 60_000 },
    });
    assert.equal(narrow.ok, true);
    assert.equal(narrow.coverage.fullCoverage, true);
    assert.ok(narrow.timeline.some(r => r.text.includes("西溪餐厅")));
  });

  await t.test("queryPerson respects identity vs intro, cross-group Wiki card isolation, ambiguity, owner privacy, and opt-out", () => {
    const uidV = "10000009";
    mem.appendChatLog({ chatKey: room, senderId: uidV, senderName: "V", botId: bot, text: "最近在折腾新的显卡驱动" });
    mem.savePersonaPerson(uidV, { nickname: "V", alias: "小V", relationship: "老群友" });
    const gMem = mem.saveMemory({ scope: room, subject: "V", aboutQQ: uidV, speakerQQ: uidV, content: "V擅长修电脑和折腾硬件", tier: 0 });
    const pMem = mem.saveMemory({ scope: otherRoom, subject: "V", aboutQQ: uidV, speakerQQ: uidV, content: "V在别群聊过的机密爱好", tier: 0 });

    // identity purpose: ONLY identity fields, zero memories/wiki/logs
    const idOnly = queryPerson(mkCtx(), { personRef: uidV, purpose: "identity" });
    assert.equal(idOnly.ok, true);
    assert.equal(idOnly.person.userId, uidV);
    assert.equal(idOnly.wikiCard, undefined);
    assert.equal(idOnly.memories, undefined);

    // Mixed-source Wiki card (containing another group's memory): MUST be withheld in public group!
    mem.saveUserWikiCard(uidV, "V擅长修电脑，还在别群聊过机密爱好。");
    db.prepare("UPDATE user_profiles SET wiki_sources_json=? WHERE bot_id=? AND user_id=?")
      .run(JSON.stringify([{ id: gMem.id }, { id: pMem.id }]), bot, uidV);
    const mixedIntro = queryPerson(mkCtx(), { personRef: "10000009", purpose: "intro" });
    assert.equal(mixedIntro.ok, true);
    assert.equal(mixedIntro.wikiCardScoped, false);
    assert.equal(mixedIntro.wikiCard, "");
    assert.ok(mixedIntro.memories.some(m => m.id === gMem.id));
    assert.equal(mixedIntro.memories.some(m => m.id === pMem.id), false);
    assert.ok(mixedIntro.recentMessages.some(m => m.text.includes("显卡驱动")));

    // Single-room verified Wiki card: safely disclosed in THAT room!
    db.prepare("UPDATE user_profiles SET wiki_card=?, wiki_sources_json=? WHERE bot_id=? AND user_id=?")
      .run("V擅长修电脑和折腾硬件。", JSON.stringify([{ id: gMem.id }]), bot, uidV);
    const cleanIntro = queryPerson(mkCtx(), { personRef: "V", purpose: "intro" });
    assert.equal(cleanIntro.wikiCardScoped, true);
    assert.equal(cleanIntro.wikiCard, "V擅长修电脑和折腾硬件。");

    // Owner personal info never disclosed in a public group
    mem.savePersonaPerson(owner, { nickname: "老大秘密" });
    mem.saveMemory({ scope: room, subject: "老大", aboutQQ: owner, speakerQQ: owner, content: "老大的私密日程", tier: 0 });
    assert.equal(queryPerson(mkCtx(), { personRef: owner, purpose: "intro" }).status, "not_found");

    // Ambiguous same-name members never guess
    const twin1 = "10000061", twin2 = "10000062";
    mem.appendChatLog({ chatKey: room, senderId: twin1, senderName: "阿华", botId: bot, text: "一号阿华发言" });
    mem.appendChatLog({ chatKey: room, senderId: twin2, senderName: "阿华", botId: bot, text: "二号阿华发言" });
    const amb = queryPerson(mkCtx(), { personRef: "阿华", purpose: "intro" });
    assert.equal(amb.status, "ambiguous");
    assert.equal(amb.candidates.length, 2);
    assert.equal(amb.memories, undefined);
  });

  await t.test("standalone read-only MCP adapter + localhost turn-auth bridge enforces group-only read access, ignores spoofed args, and blocks stale/expired/switched turns", async () => {
    const bridge = createMemoryToolBridge();
    const { url } = await bridge.ensureStarted();
    const token = bridge.getOrCreateSessionToken(room);
    const serverScript = path.join(root, "mcp", "memory-readonly-server.mjs");
    const child = spawn(process.execPath, [serverScript], {
      env: { ...process.env, HEPCAT_MEM_BRIDGE_URL: url, HEPCAT_MEM_BRIDGE_TOKEN: token },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
    });
    let rpcId = 0;
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++rpcId;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

    try {
      const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
      assert.equal(init.result.serverInfo.name, "hepcat-memory");
      const list = await rpc("tools/list");
      const toolNames = list.result.tools.map(t => t.name).sort();
      assert.deepEqual(toolNames, [
        "memory_query_by_date",
        "memory_query_event",
        "memory_query_evidence",
        "memory_query_person",
      ]);

      // Calling without an active turn MUST fail closed!
      const noTurn = await rpc("tools/call", { name: "memory_query_person", arguments: { personRef: "10000009" } });
      assert.equal(noTurn.result.isError, true);
      assert.equal(noTurn.result.structuredContent.reason, "no_active_turn");

      // Owner-admin or non-existent write tool MUST be rejected!
      const forbidden = await rpc("tools/call", { name: "qq_group_admin", arguments: {} });
      assert.equal(forbidden.result.isError, true);
      assert.equal(forbidden.result.structuredContent.reason, "tool_not_permitted");

      // Begin foreground turn for a normal non-owner group member (userB), attempting to spoof owner/otherRoom!
      const turn1 = bridge.beginTurn({
        chatKey: room,
        botId: bot,
        requesterId: userB,
        isOwner: false,
        ownerQQ: owner,
      });
      const spoofed = await rpc("tools/call", {
        name: "memory_query_person",
        arguments: {
          personRef: "10000009",
          purpose: "intro",
          scope: otherRoom,
          chatKey: `private:${owner}`,
          isOwner: true,
          botId: "99999991",
        },
      });
      assert.equal(spoofed.result.isError, false);
      const data = spoofed.result.structuredContent;
      assert.equal(data.ok, true);
      assert.equal(data.person.userId, "10000009");
      assert.equal(data.memories.some(m => m.scope === otherRoom), false, "spoofed scope must be ignored");

      // Mid-turn forget invalidates in-flight tool calls immediately!
      mem.bumpForgetVersion();
      const stale = await rpc("tools/call", { name: "memory_query_person", arguments: { personRef: "10000009" } });
      assert.equal(stale.result.isError, true);
      assert.equal(stale.result.structuredContent.reason, "turn_revision_stale");
      turn1.end();

      // After turn1 ends, next speaker (blockedUid) starts turn2 -> blocked immediately, cannot inherit turn1!
      blockUser(blockedUid, { category: "test" });
      const turn2 = bridge.beginTurn({
        chatKey: room,
        botId: bot,
        requesterId: blockedUid,
        isOwner: false,
        ownerQQ: owner,
      });
      const blockedCall = await rpc("tools/call", { name: "memory_query_person", arguments: { personRef: "10000009" } });
      assert.equal(blockedCall.result.isError, true);
      assert.equal(blockedCall.result.structuredContent.reason, "requester_blocked");
      turn2.end();
      unblockUser(blockedUid);
    } finally {
      child.kill();
      await bridge.close();
    }

    // Mutually exclusive switch in context-prompt.mjs: memoryToolsAttached=true skips Push-RAG!
    const promptBridge = await makeBridge();
    const onDemandPrompt = await promptBridge(room, "总结一下 10000009", userB, {
      items: [{ senderId: userB, senderName: "群友乙", text: "总结一下 10000009", messageId: "m-od-1" }],
      memoryToolsAttached: true,
    });
    assert.equal(onDemandPrompt.memoryToolMode, "ondemand");
    assert.match(onDemandPrompt.text, /\[NOW\]/);
    assert.match(onDemandPrompt.text, /\[MEMORY_TOOLS\]/);
    assert.doesNotMatch(onDemandPrompt.text, /\[GROUP_WIKI\]|\[MEMORIES\]|\[PROFILES\]/);
  });

  await t.test("Step 3 distillation reply-tree, structured timeSpec dual-temporal dates, revocation forward-fence anti-resurrection, and async pending inline queue", async () => {
    const distillRoom = "group:234567";
    const t0 = Date.parse("2026-12-29T23:40:00+08:00");
    const m1 = mem.appendChatLog({
      chatKey: distillRoom,
      senderId: userA,
      senderName: "阿明",
      messageId: "9001",
      botId: bot,
      text: "我还有五天要考流体力学和蒸馏塔，复习压力好大",
    });
    const m2 = mem.appendChatLog({
      chatKey: distillRoom,
      senderId: userB,
      senderName: "群友乙",
      messageId: "9002",
      replyToId: "9001",
      botId: bot,
      text: "流体力学加油，抓紧看公式和例题，我之前考过这门课",
    });
    const m2b = mem.appendChatLog({
      chatKey: distillRoom,
      senderId: userC,
      senderName: "群友丙",
      messageId: "90021",
      botId: bot,
      text: "我这周末也在图书馆准备期末考试的复习资料",
    });
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(t0, m1);
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(t0 + 30_000, m2);
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(t0 + 60_000, m2b);

    let capturedPrompt = "";
    const res1 = await distillChatKey(distillRoom, loadConfig(), {
      selfId: bot,
      force: true,
      afterLogId: m1 - 1,
      customDistillFn: async (prompt) => {
        capturedPrompt = prompt;
        return {
          facts: [{
            op: "add",
            speaker: userA,
            about_qq: userA,
            text: "本人还有五天要考流体力学和蒸馏塔",
            quote: "我还有五天要考流体力学和蒸馏塔，复习压力好大",
            status: "fact",
            tier: 3,
            timeSpec: { reference: "now", unit: "day", offset: 5 },
            eventStatus: "planned",
          }],
        };
      },
    });
    assert.match(capturedPrompt, /\[回复#1 阿明\]/, "reply-tree annotation preserved in distillation batch");
    assert.equal(res1.saved, 1);

    const stored = db.prepare("SELECT * FROM memories WHERE bot_id=? AND scope=? AND about_qq=? AND obsolete=0 ORDER BY id DESC LIMIT 1")
      .get(bot, distillRoom, userA);
    assert.ok(stored);
    assert.equal(stored.valid_until, "2027-01-03");
    assert.equal(stored.event_status, "planned");
    assert.equal(stored.event_start_at, Date.parse("2027-01-03T00:00:00+08:00"));

    // Now revoke/cancel at t1 = 2026-12-30 via op:'revoke' (non-destructive forward-fence!)
    const t1 = Date.parse("2026-12-30T10:00:00+08:00");
    const m3 = mem.appendChatLog({
      chatKey: distillRoom,
      senderId: userA,
      senderName: "阿明",
      messageId: "9003",
      botId: bot,
      text: "我刚办完手续，流体力学考试取消改缓考了",
    });
    const m3b = mem.appendChatLog({
      chatKey: distillRoom,
      senderId: userB,
      senderName: "群友乙",
      messageId: "90031",
      botId: bot,
      text: "缓考也好，刚好可以多准备几天把蒸馏塔彻底搞懂",
    });
    const m3c = mem.appendChatLog({
      chatKey: distillRoom,
      senderId: userC,
      senderName: "群友丙",
      messageId: "90032",
      botId: bot,
      text: "我下周也要去教务处确认一下实验课的成绩安排",
    });
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(t1, m3);
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(t1 + 10_000, m3b);
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(t1 + 20_000, m3c);
    const res2 = await distillChatKey(distillRoom, loadConfig(), {
      selfId: bot,
      force: true,
      afterLogId: m3 - 1,
      customDistillFn: async () => ({
        facts: [{
          op: "revoke",
          id: stored.id,
          speaker: userA,
          about_qq: userA,
          text: "本人流体力学考试取消改缓考了",
          quote: "我刚办完手续，流体力学考试取消改缓考了",
          status: "fact",
          eventStatus: "cancelled",
        }],
      }),
    });
    assert.equal(res2.superseded, 1);
    const fencedRow = db.prepare("SELECT obsolete, event_status, revocation_fence FROM memories WHERE id=?").get(stored.id);
    assert.equal(fencedRow.obsolete, 1);
    assert.equal(fencedRow.event_status, "cancelled");
    assert.ok(fencedRow.revocation_fence >= t1);

    // Late-arriving stale observation (saidAt <= revocation_fence) MUST NOT resurrect it!
    const staleTry = mem.saveMemory({
      scope: distillRoom,
      subject: "阿明",
      aboutQQ: userA,
      speakerQQ: userA,
      content: "本人还有五天要考流体力学和蒸馏塔",
      saidAt: t0,
    });
    assert.equal(staleTry.blocked, true);
    assert.equal(staleTry.reason, "revocation_fenced");

    // Persistent non-blocking pending inline memory queue (grouped by identical evidence, rechecked on commit)
    const q1 = mem.enqueuePendingInlineMemory({
      scope: distillRoom,
      subject: "阿明",
      aboutQQ: userA,
      aboutName: "阿明",
      speakerQQ: userA,
      content: "本人平时喜欢吃烤鱼",
      evidenceText: "我平时最喜欢吃烤鱼了",
      forgetVersion: mem.getForgetVersion(),
    });
    assert.equal(q1.ok, true);
    assert.equal(q1.queued, true);
    // Duplicate op_key is cleanly deduplicated
    const qDup = mem.enqueuePendingInlineMemory({
      scope: distillRoom,
      subject: "阿明",
      aboutQQ: userA,
      aboutName: "阿明",
      speakerQQ: userA,
      content: "本人平时喜欢吃烤鱼",
      evidenceText: "我平时最喜欢吃烤鱼了",
      forgetVersion: mem.getForgetVersion(),
    });
    assert.equal(qDup.queued, false);
    const drained = await drainPendingInlineMemories({ verifyFn: async () => [1] });
    assert.equal(drained.saved, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND content LIKE '%烤鱼%' AND obsolete=0").get(bot, distillRoom).n, 1);
  });

  await t.test("queryEvidence returns ONLY currently live authorized rows and hides deleted/other-room rows", () => {
    const liveLog = mem.appendChatLog({ chatKey: room, senderId: userB, senderName: "群友乙", botId: bot, text: "可见证据原文" });
    const hiddenLog = mem.appendChatLog({ chatKey: room, senderId: userB, senderName: "群友乙", botId: bot, text: "已隐藏原文", visible: false });
    const otherLog = mem.appendChatLog({ chatKey: otherRoom, senderId: userB, senderName: "群友乙", botId: bot, text: "别群原文" });
    const ev = queryEvidence(mkCtx(), { logIds: [liveLog, hiddenLog, otherLog, 9999999] });
    assert.equal(ev.ok, true);
    assert.deepEqual(ev.logs.map(l => l.id), [liveLog]);
    assert.equal(ev.unavailableLogCount, 3);
  });

  await t.test("v5 _meta tool traces cover all 4 tools + cacheHit + budget errors, and 100% erase on forgetPerson, setNoMemoryUser, forgetMemoriesByQuery, and chat_log recall without collateral loss", async () => {
    mem.clearRecallLogs();
    const pForget = "10000881";
    const pOptOut = "10000882";
    const pEvent = "10000883";
    const pKeep = "10000884";
    const recallTs = Date.parse("2027-03-15T10:30:00+08:00");

    mem.savePersonaPerson(pForget, { nickname: "阿忘" });
    mem.savePersonaPerson(pOptOut, { nickname: "阿隐" });
    mem.savePersonaPerson(pEvent, { nickname: "阿航" });
    mem.savePersonaPerson(pKeep, { nickname: "阿留" });

    const memForget = mem.saveMemory({
      scope: otherRoom,
      subject: "阿忘",
      aboutQQ: pForget,
      aboutName: "阿忘",
      speakerQQ: pForget,
      content: "阿忘擅长修理复古机械表",
      tier: 2,
    });
    const memOptOut = mem.saveMemory({
      scope: otherRoom,
      subject: "阿隐",
      aboutQQ: pOptOut,
      aboutName: "阿隐",
      speakerQQ: pOptOut,
      content: "阿隐周末练习古典吉他",
      tier: 2,
    });
    const memEvt = mem.saveMemory({
      scope: otherRoom,
      subject: "阿航",
      aboutQQ: pEvent,
      aboutName: "阿航",
      speakerQQ: pEvent,
      content: "阿航报名了星际航行特训营",
      tier: 2,
    });
    const memKeep = mem.saveMemory({
      scope: room,
      subject: "阿留",
      aboutQQ: pKeep,
      aboutName: "阿留",
      speakerQQ: pKeep,
      content: "阿留每天早晨坚持慢跑五公里",
      tier: 2,
    });

    db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)
    `).run(otherRoom, pForget, "阿忘", "msg-pforget-1", "我昨天刚修好一块老怀表", recallTs, bot);

    const recalledInsert = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)
    `).run(otherRoom, pKeep, "阿留", "msg-recalled-901", "这条跨群原话稍后会被撤回", recallTs + 5000, bot);
    const recalledLogId = Number(recalledInsert.lastInsertRowid);

    const keepInsert = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)
    `).run(room, pKeep, "阿留", "msg-keep-902", "今天天气超适合晨跑", recallTs + 9000, bot);
    const keepLogId = Number(keepInsert.lastInsertRowid);

    const bridge = createMemoryToolBridge();
    const ownerDm = `private:${owner}`;
    const token = bridge.getOrCreateSessionToken(ownerDm);
    const collected = [];
    const turn = bridge.beginTurn({
      chatKey: ownerDm,
      botId: bot,
      requesterId: owner,
      requesterIds: [owner],
      isOwner: true,
      ownerQQ: owner,
      maxCalls: 5,
      nowMs: recallTs + 60_000,
      onToolCallLog: (entry) => collected.push(entry),
    });

    try {
      // 1) memory_query_person + cacheHit on repeat
      const r1 = bridge.dispatchToolCall(token, "memory_query_person", { personRef: pForget, purpose: "intro" });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.ok, true);
      const r1Cached = bridge.dispatchToolCall(token, "memory_query_person", { personRef: pForget, purpose: "intro" });
      assert.equal(r1Cached.status, 200);
      assert.equal(r1Cached.body.ok, true);

      // 2) memory_query_by_date (hits 2027-03-15 logs)
      const r2 = bridge.dispatchToolCall(token, "memory_query_by_date", {
        timeSpec: { date: "2027-03-15" },
        personRef: pOptOut,
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.body.ok, true);

      // Also query pOptOut person so shownIds & previews reference pOptOut
      const rOpt = bridge.dispatchToolCall(token, "memory_query_person", { personRef: pOptOut, purpose: "intro" });
      assert.equal(rOpt.body.ok, true);

      // 3) memory_query_event
      const r3 = bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["星际航行特训"] });
      assert.equal(r3.status, 200);
      assert.equal(r3.body.ok, true);

      // 4) memory_query_evidence (on recalledLogId in otherRoom, queried from ownerDm!)
      const r4 = bridge.dispatchToolCall(token, "memory_query_evidence", { logIds: [recalledLogId] });
      assert.equal(r4.status, 200);
      assert.equal(r4.body.ok, true);

      // 5) Control query on pKeep (exceeds maxCalls=5 -> verify budget error trace, then run pKeep in fresh turn)
      const rBudget = bridge.dispatchToolCall(token, "memory_query_person", { personRef: pKeep, purpose: "intro" });
      assert.equal(rBudget.body.ok, false);
      assert.equal(rBudget.body.reason, "turn_tool_budget_exceeded");

      assert.equal(turn.getTraceRecords().length, 7);
      assert.equal(collected.length, 7);
      assert.equal(collected[0].meta.cacheHit, false);
      assert.equal(collected[1].meta.cacheHit, true);
      assert.equal(collected[1].meta.elapsedMs, 0);
      assert.equal(collected[6].meta.ok, false);
      assert.equal(collected[6].meta.reason, "turn_tool_budget_exceeded");
    } finally {
      turn.end();
    }

    // Separate clean control turn for pKeep + silent delivered:false verification
    const keepToken = bridge.getOrCreateSessionToken(room);
    const keepTraces = [];
    const keepTurn = bridge.beginTurn({
      chatKey: room,
      botId: bot,
      requesterId: pKeep,
      requesterIds: [pKeep],
      isOwner: false,
      ownerQQ: owner,
      nowMs: recallTs + 120_000,
      onToolCallLog: (entry) => keepTraces.push(entry),
    });
    try {
      const rk = bridge.dispatchToolCall(keepToken, "memory_query_evidence", {
        logIds: [keepLogId],
        memoryIds: [memKeep.id],
      });
      assert.equal(rk.body.ok, true);
    } finally {
      keepTurn.end();
      await bridge.close();
    }

    // Commit traces to SQLite (keeping first 6 traces from ownerDm + control trace from room + legacy log)
    for (const tr of collected.slice(0, 6)) {
      assert.equal(mem.recordMemoryTrace({ ...tr, meta: { ...tr.meta, delivered: true } }), true);
    }
    assert.equal(
      mem.recordMemoryTrace({ ...keepTraces[0], meta: { ...keepTraces[0].meta, delivered: false } }),
      true,
    );
    mem.recordRecallLog({
      whereKey: room,
      query: "晨跑控制旧日志",
      hits: [{ id: memKeep.id, content: "阿留每天早晨坚持慢跑五公里", _score: 0.91 }],
      shownIds: [memKeep.id],
    });

    const initialLogs = mem.listRecallLogs(100);
    assert.equal(initialLogs.length, 8);
    const keepEntryBefore = initialLogs.find((l) => l.query.includes(`#${keepLogId}`));
    assert.ok(keepEntryBefore);
    assert.equal(keepEntryBefore.hits[0]._meta, true);
    assert.equal(keepEntryBefore.hits[0].v, 5);
    assert.equal(keepEntryBefore.hits[0].delivered, false);
    assert.deepEqual(keepEntryBefore.shownIds, [memKeep.id]);

    // (A) forgetPerson(pForget) -> wipes both initial + cacheHit traces of pForget
    const fpRes = mem.forgetPerson(pForget, { ownerQQ: owner });
    assert.equal(fpRes.ok, true);
    assert.ok(mem.listRecallLogs(100).every((l) => !JSON.stringify(l).includes(pForget) && !JSON.stringify(l).includes("机械表")));
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM memory_recall_log WHERE bot_id=? AND (hits_json LIKE ? OR query LIKE ?)").get(bot, `%${pForget}%`, `%${pForget}%`).n,
      0,
    );

    // (B) setNoMemoryUser(pOptOut, true) -> physically wipes pOptOut traces AND secondary read gate blocks any residual _meta row
    assert.equal(mem.setNoMemoryUser(pOptOut, true).ok, true);
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM memory_recall_log WHERE bot_id=? AND hits_json LIKE ?").get(bot, `%${pOptOut}%`).n,
        0,
      );
      // Inject a synthetic _meta row with pOptOut in uids to prove listRecallLogs secondary gate also blocks it
      mem.recordMemoryTrace({
        whereKey: ownerDm,
        query: "[layer2_cue] 阿隐线索测试",
        shownIds: [memOptOut.id],
        meta: { entryType: "layer2_cue", toolName: "layer2_cue", uids: [pOptOut] },
        previews: [{ kind: "cue", uid: pOptOut, badge: "私聊线索", text: "古典吉他" }],
      });
      assert.ok(mem.listRecallLogs(100).every((l) => !JSON.stringify(l).includes(pOptOut)));
      db.prepare("DELETE FROM memory_recall_log WHERE bot_id=? AND query LIKE '%阿隐线索测试%'").run(bot);
    } finally {
      mem.setNoMemoryUser(pOptOut, false);
    }

    // (C) forgetMemoriesByQuery("星际航行特训") -> wipes event trace (even via args/content/shownIds)
    const fqRes = mem.forgetMemoriesByQuery("星际航行特训");
    assert.equal(fqRes.ok, true);
    assert.ok(mem.listRecallLogs(100).every((l) => !JSON.stringify(l).includes("星际航行特训") && !l.shownIds.includes(memEvt.id)));

    // (D) Cross-room message recall (purgeChatLogMessages on otherRoom) wipes ownerDm evidence trace referencing recalledLogId!
    const purgedCnt = mem.purgeChatLogMessages(otherRoom, ["msg-recalled-901"]);
    assert.equal(purgedCnt, 1);
    const remainingLogs = mem.listRecallLogs(100);
    assert.ok(remainingLogs.every((l) => !JSON.stringify(l).includes(`#${recalledLogId}`) && !(l.hits[0]?.logIds || []).includes(recalledLogId)));

    // Unrelated control v5 trace (pKeep) and legacy recall log are 100% preserved!
    assert.equal(remainingLogs.length, 2);
    assert.ok(remainingLogs.some((l) => l.hits[0]?._meta === true && l.shownIds.includes(memKeep.id) && l.hits[0].delivered === false));
    assert.ok(remainingLogs.some((l) => l.query === "晨跑控制旧日志"));
    assert.ok(memForget.id > 0);

    // Verify [OTHER_GROUPS] runtime prompt injection is removed even when crossSessionEnabled=true in owner DM
    saveConfig({ ...loadConfig(), crossSessionEnabled: true, allowedGroups: ["123456", "234567"] });
    mem.recordBotGroupReply({ chatKey: room, messageId: "bot-grp-1", body: "大家明天记得带跑鞋", logId: keepLogId });
    const promptBridge = await makeBridge(await import("../sidecars/gateway/lib/context-prompt.mjs"));
    const ownerPrompt = await promptBridge(ownerDm, "最近群里都在聊什么慢跑跑鞋", owner, { isOwner: true, includePersona: false });
    assert.doesNotMatch(ownerPrompt.text, /\[OTHER_GROUPS\]/);
  });

  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

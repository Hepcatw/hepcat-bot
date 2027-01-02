import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, peer } from "./support/sandbox.mjs";

test("strict multi-account isolation across shared groups, users, mutations and legacy claims", async t => {
  const A = bot;
  const B = "10000002";
  const owner = "99999999";
  const room = "group:123456";
  const dm = "private:" + peer;
  const { mem, db } = await isolate(t, {
    botQQ: A,
    ownerQQ: owner,
    allowedGroups: ["123456"],
    accounts: {
      [A]: { botQQ: A, allowedGroups: ["123456"] },
      [B]: { botQQ: B, allowedGroups: ["123456"] },
    },
  });
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const useBot = botQQ => {
    saveConfig({ ...loadConfig(), botQQ, allowedGroups: ["123456"] });
    assert.equal(mem.getActiveBotId(), botQQ);
  };

  await t.test("account A and account B isolate all state for the exact same group and UID", () => {
    useBot(A);
    const logA = mem.appendChatLog({ chatKey: room, senderId: peer, senderName: "小青A", text: "账号A可见发言", botId: A });
    assert.ok(logA > 0);
    const memA = mem.saveMemory({ scope: room, subject: "小青A", aboutQQ: peer, speakerQQ: peer, content: "喜欢去西湖喝茶", tier: 0 });
    assert.ok(memA.id > 0);
    mem.savePersonaPerson(peer, { nickname: "小青A", alias: "阿A", impression: "A号印象" });
    mem.saveUserWikiCard(peer, "A号人物卡：西湖喝茶。");
    const relA = mem.saveRelation({ chatKey: room, subjQQ: peer, subjName: "小青A", pred: "喜欢", objName: "龙井茶", speakerQQ: peer });
    assert.ok(relA.ok);
    mem.saveChatImpression({ chatKey: room, topics: "A号话题", vibe: "安静" });
    mem.setAffinity(peer, 78, "A号好感");
    mem.upsertChatSession(room, "conv-A", "default", 3);
    assert.equal(mem.saveChatContextTokens(room, "conv-A", 12345), true);
    mem.updateDistillCursor(room, logA);
    mem.recordBotGroupReply({ chatKey: room, body: "A号群回复", sourceIds: [peer] });

    // Switch to account B: zero leakage from A.
    useBot(B);
    assert.deepEqual(mem.getRecentChatLog(room), []);
    assert.deepEqual(mem.listAllMemories(), []);
    assert.deepEqual(mem.searchMemories({ query: "西湖喝茶", allowedScopes: [room], whereKey: room, strictMatch: true, touch: false }), []);
    assert.equal(mem.getUserProfile(peer), null);
    assert.equal(mem.getPromptProfile(peer), null);
    assert.deepEqual(mem.listRelations({ chatKey: room }), []);
    assert.equal(mem.getChatImpression(room), null);
    assert.equal(mem.getAffinity(peer).score, 60);
    assert.equal(mem.getChatSession(room), null);
    assert.equal(mem.getLastChatContextTokens(room), 0);
    assert.equal(mem.getDistillCursor(room).lastLogId, 0);
    assert.deepEqual(mem.listRecentBotGroupReplies(), []);

    // Account B writes independent records for the exact same group and UID.
    const logB = mem.appendChatLog({ chatKey: room, senderId: peer, senderName: "小青B", text: "账号B可见发言", botId: B });
    assert.ok(logB > 0);
    const memB = mem.saveMemory({ scope: room, subject: "小青B", aboutQQ: peer, speakerQQ: peer, content: "喜欢去海边冲浪", tier: 0 });
    assert.ok(memB.id > 0);
    mem.savePersonaPerson(peer, { nickname: "小青B", alias: "阿B", impression: "B号印象" });
    mem.saveUserWikiCard(peer, "B号人物卡：海边冲浪。");
    const relB = mem.saveRelation({ chatKey: room, subjQQ: peer, subjName: "小青B", pred: "喜欢", objName: "冲浪板", speakerQQ: peer });
    assert.ok(relB.ok);
    mem.saveChatImpression({ chatKey: room, topics: "B号话题", vibe: "热闹" });
    mem.setAffinity(peer, 32, "B号好感");
    mem.upsertChatSession(room, "conv-B", "default", 5);
    assert.equal(mem.saveChatContextTokens(room, "conv-B", 54321), true);
    mem.updateDistillCursor(room, logB);
    mem.recordBotGroupReply({ chatKey: room, body: "B号群回复", sourceIds: [peer] });

    // Verify B sees only B.
    assert.deepEqual(mem.getRecentChatLog(room).map(r => r.text), ["账号B可见发言"]);
    assert.deepEqual(mem.listAllMemories().map(r => r.id), [memB.id]);
    assert.equal(mem.getUserProfile(peer).wiki_card, "B号人物卡：海边冲浪。");
    assert.equal(mem.getAffinity(peer).score, 32);
    assert.equal(mem.getChatSession(room).conversationId, "conv-B");
    assert.equal(mem.getLastChatContextTokens(room), 54321);
    assert.equal(mem.getDistillCursor(room).lastLogId, logB);

    // Switch back to A: A is 100% untouched.
    useBot(A);
    assert.deepEqual(mem.getRecentChatLog(room).map(r => r.text), ["账号A可见发言"]);
    assert.deepEqual(mem.listAllMemories().map(r => r.id), [memA.id]);
    assert.equal(mem.getUserProfile(peer).wiki_card, "A号人物卡：西湖喝茶。");
    assert.equal(mem.getAffinity(peer).score, 78);
    assert.equal(mem.getChatSession(room).conversationId, "conv-A");
    assert.equal(mem.getLastChatContextTokens(room), 12345);
    assert.equal(mem.getDistillCursor(room).lastLogId, logA);

    // Forgetting / clearing on A NEVER touches B.
    assert.equal(mem.forgetPerson(peer, { ownerQQ: owner }).ok, true);
    assert.equal(mem.getUserProfile(peer), null);
    assert.deepEqual(mem.listAllMemories(), []);
    mem.clearChatLogs({ chatKey: room });
    assert.deepEqual(mem.getRecentChatLog(room), []);

    useBot(B);
    assert.equal(mem.getUserProfile(peer).wiki_card, "B号人物卡：海边冲浪。");
    assert.deepEqual(mem.listAllMemories().map(r => r.id), [memB.id]);
    assert.deepEqual(mem.getRecentChatLog(room).map(r => r.text), ["账号B可见发言"]);
    assert.equal(mem.listRelations({ chatKey: room }).length, 1);
  });

  await t.test("unattributed bot_id='' rows stay hidden until explicitly claimed with confirmation", () => {
    useBot(A);
    const legacyUid = "10000777";
    const now = Date.now();
    const legacyMemId = Number(db.prepare(
      "INSERT INTO memories(bot_id,scope,subject,about_qq,speaker_qq,content,status,source,created_at,said_at,tier) VALUES('',?,?,?,?,?,'fact','panel',?,?,0)",
    ).run(room, "旧成员", legacyUid, legacyUid, "旧库未归属记录", now, now).lastInsertRowid);
    db.prepare("INSERT INTO user_profiles(bot_id,user_id,nickname,updated_at) VALUES('',?,?,?)").run(legacyUid, "旧昵称", now);

    // Hidden before explicit claim.
    assert.equal(mem.listAllMemories().some(r => r.id === legacyMemId), false);
    assert.equal(mem.getUserProfile(legacyUid), null);

    // Requires explicit confirmation.
    assert.equal(mem.claimLegacyAccountRecords(A).reason, "confirmation_required");
    const preview = mem.claimLegacyAccountRecords(A, { dryRun: true });
    assert.equal(preview.ok, true);
    assert.equal(preview.claimed.memories, 1);
    assert.equal(preview.claimed.user_profiles, 1);
    // Dry run does not mutate.
    assert.equal(mem.getUserProfile(legacyUid), null);

    const applied = mem.claimLegacyAccountRecords(A, { confirmed: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.totalClaimed, 2);
    assert.equal(mem.listAllMemories().some(r => r.id === legacyMemId), true);
    assert.equal(mem.getUserProfile(legacyUid).nickname, "旧昵称");

    // Still invisible to account B.
    useBot(B);
    assert.equal(mem.listAllMemories().some(r => r.id === legacyMemId), false);
    assert.equal(mem.getUserProfile(legacyUid), null);
  });

  await t.test("missing active bot fails closed on both reads and writes", () => {
    saveConfig({ ...loadConfig(), botQQ: "" });
    assert.equal(mem.getActiveBotId(), "");
    assert.equal(mem.saveMemory({ scope: dm, subject: "测试", aboutQQ: peer, content: "不应写入" }).reason, "account_unavailable");
    assert.deepEqual(mem.listAllMemories(), []);
    assert.equal(mem.getUserProfile(peer), null);
    useBot(A);
  });

  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

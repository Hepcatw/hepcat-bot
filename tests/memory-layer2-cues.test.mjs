import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, peer } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

test("Layer 2 proactive cues (16 Codex Round 5 invariants) + HTTP unread body cleanup", async t => {
  const owner = "99999999";
  const room = "group:123456";
  const otherRoom = "group:234567";
  const userA = peer; // 10000009
  const userB = "10000022";
  const dmA = "private:" + userA;
  const botB = "10000002";

  const { mem, db } = await isolate(t, {
    botQQ: bot,
    ownerQQ: owner,
    allowedGroups: ["123456", "234567"],
    accounts: {
      [bot]: { botQQ: bot, allowedGroups: ["123456", "234567"] },
      [botB]: { botQQ: botB, allowedGroups: ["123456", "234567"] },
    },
    allowPrivateNonOwner: true,
    dryRun: false,
  });

  const {
    buildLayer2Revision,
    clearAllLayer2ReservationsForTest,
    commitLayer2CueExposure,
    releaseLayer2EventReservation,
    reserveLayer2Event,
    selectLayer2Cue,
  } = await import("../shared/memory-layer2-cues.mjs");
  const { queryEvent } = await import("../shared/memory-readonly-query.mjs");
  const { callOneBotApi } = await import("../shared/onebot.mjs");
  const { inspectSnowLuma } = await import("../shared/snowluma.mjs");
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const { blockUser, unblockUser } = await import("../shared/safety-guard.mjs");

  const jan2 = Date.parse("2027-01-02T10:00:00+08:00");
  const jan3Start = Date.parse("2027-01-03T00:00:00+08:00");
  const jan4 = Date.parse("2027-01-04T15:00:00+08:00");
  const jan6Start = Date.parse("2027-01-06T00:00:00+08:00");
  const jan7 = Date.parse("2027-01-07T10:00:00+08:00");

  await t.test("single-subject budget (5 msgs same person ok, true multi-speaker skipped, owner/opted-out/chime/work skipped)", () => {
    mem.saveMemory({
      scope: dmA,
      subject: "阿明",
      aboutQQ: userA,
      speakerQQ: userA,
      content: "流体力学考试",
      eventStartAt: jan3Start,
      eventStatus: "planned",
      tier: 3,
    });
    // 5 consecutive messages from the exact same human share 1 budget!
    const fiveMsgs = Array.from({ length: 5 }, (_, i) => ({ senderId: userA, senderName: "阿明", text: `第${i + 1}条消息` }));
    const samePerson = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmA, targetType: "private", targetId: userA,
      items: fiveMsgs, ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(samePerson.status, "selected");
    assert.equal(samePerson.mode, "inject");
    assert.match(samePerson.text, /流体力学考试/);
    assert.ok(samePerson.meta.payloadChars <= 140);

    // True multi-speaker batch in group -> whole turn skipped!
    mem.saveMemory({
      scope: room, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "喜欢拍风景", tier: 2,
    });
    const multi = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: room, targetType: "group", targetId: "123456",
      items: [{ senderId: userA, text: "早" }, { senderId: userB, text: "早呀" }],
      ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(multi.status, "skipped");
    assert.equal(multi.reason, "multi_or_no_speaker");

    // Owner in public group -> skipped!
    mem.saveMemory({ scope: room, subject: "老大", aboutQQ: owner, speakerQQ: owner, content: "老大的爱好", tier: 0 });
    const ownerGroup = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: room, targetType: "group", targetId: "123456",
      items: [{ senderId: owner, text: "累死了" }], ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(ownerGroup.status, "skipped");
    assert.equal(ownerGroup.reason, "owner_in_group");

    // Ambient chime_in, work mode, background, disabled config -> all skipped!
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmA, targetType: "private", targetId: userA,
      items: [{ senderId: userA, text: "累死了" }], turnMode: "chime_in", nowMs: jan2,
    }).reason, "ambient_chime");
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmA + ":work", targetType: "private", targetId: userA,
      items: [{ senderId: userA, text: "累死了" }], isWorkMode: true, nowMs: jan2,
    }).reason, "work_or_background");
    assert.equal(selectLayer2Cue({
      db, cfg: { ...loadConfig(), memoryLayer2Enabled: false }, botId: bot, chatKey: dmA, targetType: "private", targetId: userA,
      items: [{ senderId: userA, text: "累死了" }], nowMs: jan2,
    }).reason, "disabled_by_config");

    // Whole-batch restriction: one blocked bystander blocks the entire batch!
    blockUser(userB, { category: "test" });
    try {
      const blockedBatch = selectLayer2Cue({
        db, cfg: loadConfig(), botId: bot, chatKey: room, targetType: "group", targetId: "123456",
        items: [{ senderId: userA, text: "嗨" }, { senderId: userB, text: "插一句" }],
        requestItems: [{ senderId: userA, text: "嗨" }],
        ownerQQ: owner, nowMs: jan2,
      });
      assert.equal(blockedBatch.status, "skipped");
      assert.equal(blockedBatch.reason, "batch_has_restricted_participant");
    } finally {
      unblockUser(userB);
    }
  });

  await t.test("group shadow-only prevents A->B bleed, drops account-level affinity, and obeys Two-World DM isolation", () => {
    // Seed identical group fact for userA and userB
    mem.saveMemory({ scope: room, subject: "阿明", aboutQQ: userA, speakerQQ: userA, content: "喜欢打羽毛球", tier: 2 });
    mem.saveMemory({ scope: room, subject: "小白", aboutQQ: userB, speakerQQ: userB, content: "喜欢弹钢琴", tier: 2 });

    // World 1: baseline group shadow cue for userA
    const world1 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: room, targetType: "group", targetId: "123456",
      items: [{ senderId: userA, text: "累死了" }], ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(world1.status, "selected");
    assert.equal(world1.mode, "shadow");
    assert.equal(world1.text, "", "group shadow mode MUST NOT inject into shared ACP history");
    assert.doesNotMatch(world1.meta.shadowSummary, /好感|熟络|普通|钢琴/);

    // World 2: mutate private DM affinity, private DM style, and another group's memories ONLY
    mem.setAffinity(userA, 98, "私聊高好感");
    mem.savePersonaPerson(userA, { style: "喜欢简短调侃" });
    mem.saveMemory({ scope: otherRoom, subject: "阿明", aboutQQ: userA, speakerQQ: userA, content: "别群机密兴趣", tier: 0 });
    mem.saveMemory({ scope: dmA, subject: "阿明", aboutQQ: userA, speakerQQ: userA, content: "私聊秘密爱好", tier: 0 });

    const world2 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: room, targetType: "group", targetId: "123456",
      items: [{ senderId: userA, text: "累死了" }], ownerQQ: owner, nowMs: jan2,
    });
    // Group shadow summary MUST be byte-for-byte identical despite DM/other-group mutations!
    assert.equal(world2.meta.shadowSummary, world1.meta.shadowSummary);
    assert.doesNotMatch(world2.meta.shadowSummary, /简短调侃|别群|私聊秘密|熟络|98/);

    // User B turn immediately after User A only ever sees User B's own shadow summary (never User A's)
    const turnB = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: room, targetType: "group", targetId: "123456",
      items: [{ senderId: userB, text: "终于结束了" }], ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(turnB.mode, "shadow");
    assert.equal(turnB.text, "");
    assert.match(turnB.meta.shadowSummary, /钢琴/);
    assert.doesNotMatch(turnB.meta.shadowSummary, /羽毛球|流体力学/);
  });

  await t.test("zero naive sentence truncation: long contrast sentence is skipped, never sliced into a false claim", () => {
    const uidLong = "10000088";
    const dmLong = "private:" + uidLong;
    // Long sentence (> 28 chars) whose first half would invert the meaning if truncated!
    mem.saveMemory({
      scope: dmLong, subject: "阿明", aboutQQ: uidLong, speakerQQ: uidLong,
      content: "原本定好周六上午和大家去东湖爬山但是因为天气预报有大雨已经彻底取消了",
      tier: 2,
    });
    const res = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmLong, targetType: "private", targetId: uidLong,
      items: [{ senderId: uidLong, text: "周末好无聊" }], ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "no_safe_candidates");
    assert.equal(res.text, "", "must not emit an empty [SPEAKER_HINT] block or truncated false sentence");
  });

  await t.test("multi-day event stages, postponed without new date, explicit future follow_up_at, terminated exclusion, 24h conservative cooldown, concurrency reservation, and Layer 3 unaffected", () => {
    const uidE = "10000089";
    const dmE = "private:" + uidE;

    // 1) Postponed without a new confirmed date -> must NOT reuse old date!
    mem.saveMemory({
      scope: dmE, subject: "小星", aboutQQ: uidE, speakerQQ: uidE,
      content: "画展延期未定新期", eventStartAt: jan3Start, originalStartAt: jan3Start, eventStatus: "postponed", tier: 3,
    });
    // 2) Explicit future follow_up_at -> must NOT surface early on jan2!
    mem.saveMemory({
      scope: dmE, subject: "小星", aboutQQ: uidE, speakerQQ: uidE,
      content: "下个月项目复盘", followUpAt: Date.parse("2027-02-01T10:00:00+08:00"), tier: 3,
    });
    // 3) Terminated happened event -> excluded even if follow_up_at is in the past!
    const doneRow = mem.saveMemory({
      scope: dmE, subject: "小星", aboutQQ: uidE, speakerQQ: uidE,
      content: "已完成旧体检", eventStartAt: jan3Start, eventStatus: "happened", followUpAt: jan2 - 1000, tier: 3,
    });
    assert.ok(doneRow.id > 0);
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "嗨" }], ownerQQ: owner, nowMs: jan2,
    }).status, "skipped");

    // 4) Multi-day event [2027-01-03, 2027-01-06)
    const multiDay = mem.saveMemory({
      scope: dmE, subject: "小星", aboutQQ: uidE, speakerQQ: uidE,
      content: "三天杭州出差", eventStartAt: jan3Start, eventEndAt: jan6Start, eventStatus: "confirmed", tier: 3,
    });
    const beforeAccess = db.prepare("SELECT access_count FROM memories WHERE id=?").get(multiDay.id).access_count;

    // On jan2 -> upcoming
    const rJan2 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "收拾行李" }], ownerQQ: owner, nowMs: jan2,
    });
    assert.equal(rJan2.meta.eventStage, "upcoming");
    assert.match(rJan2.text, /2027-01-03~2027-01-05 待发生/);
    // Layer 2 selection NEVER self-inflates access_count!
    assert.equal(db.prepare("SELECT access_count FROM memories WHERE id=?").get(multiDay.id).access_count, beforeAccess);

    // On jan4 (day 2 of multi-day event) -> ongoing (not falsely expired at jan3 00:00!)
    const rJan4 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "累死了" }], ownerQQ: owner, nowMs: jan4,
    });
    assert.equal(rJan4.meta.eventStage, "ongoing");
    assert.notEqual(rJan4.meta.fingerprint, rJan2.meta.fingerprint, "day/stage boundary must rotate fingerprint");

    // Concurrency reservation blocks a simultaneous second turn while Turn 1 is in-flight
    assert.equal(reserveLayer2Event({
      botId: bot, scope: dmE, userId: uidE, eventKey: rJan4.meta.eventKey, turnId: "t1", nowMs: jan4,
    }), true);
    // Same turn retry is idempotent!
    assert.equal(reserveLayer2Event({
      botId: bot, scope: dmE, userId: uidE, eventKey: rJan4.meta.eventKey, turnId: "t1", nowMs: jan4,
    }), true);
    const concurrentT2 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "又发一条" }], ownerQQ: owner, turnId: "t2", nowMs: jan4,
    });
    assert.equal(concurrentT2.status, "skipped");
    // Release on failure/silent/react-only makes it immediately eligible again (no cooldown written!)
    releaseLayer2EventReservation({ botId: bot, scope: dmE, userId: uidE, eventKey: rJan4.meta.eventKey, turnId: "t1" });
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "还在出差" }], ownerQQ: owner, turnId: "t3", nowMs: jan4,
    }).status, "selected");

    // On jan7 (after multi-day end jan6 00:00) -> recent_past
    const rJan7 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "回来了" }], ownerQQ: owner, nowMs: jan7,
    });
    assert.equal(rJan7.meta.eventStage, "recent_past");
    assert.match(rJan7.text, /刚过\/可顺口关心/);

    // Complete visible text delivery commits 24h conservative cooldown WITHOUT setting follow_up_done=1!
    const committed = commitLayer2CueExposure(rJan7.meta, { nowMs: jan7, turnId: "t-deliver" });
    assert.equal(committed.ok, true);
    assert.equal(db.prepare("SELECT follow_up_done FROM memories WHERE id=?").get(multiDay.id).follow_up_done, 0);

    // Within 24h (even on a brand-new cold session!) Layer 2 does NOT nag again...
    const within24h = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "又聊起来" }], ownerQQ: owner, convId: null, nowMs: jan7 + 6 * 3_600_000,
    });
    assert.equal(within24h.status, "skipped");

    // ...yet explicit Layer 3 queryEvent STILL finds it cleanly!
    const l3 = queryEvent({ db, botId: bot, chatKey: dmE, requesterId: uidE, isOwner: false, ownerQQ: owner, nowMs: jan7 + 6 * 3_600_000 }, {
      topicTerms: ["杭州出差"],
    });
    assert.equal(l3.ok, true);
    assert.ok(l3.memories.some(m => m.id === multiDay.id));

    // After 24h (still inside 3-day window), eligible again; after >3 days past end, excluded.
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "汇报一下" }], ownerQQ: owner, nowMs: jan7 + 25 * 3_600_000,
    }).status, "selected");
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmE, targetType: "private", targetId: uidE,
      items: [{ senderId: uidE, text: "很久以后" }], ownerQQ: owner, nowMs: jan6Start + 4 * 86_400_000,
    }).status, "skipped");
    clearAllLayer2ReservationsForTest();
  });

  await t.test("context-prompt integration: top-level sourceIds/sourceScopes, user:U revision tracking, session dedup, and dual-account isolation", async () => {
    const uidP = "10000091";
    const dmP = "private:" + uidP;
    mem.saveMemory({
      scope: dmP, subject: "阿林", aboutQQ: uidP, speakerQQ: uidP,
      content: "平时爱喝拿铁", tier: 2,
    });
    // Owner-locked style is allowed in private DM; unproven style in non-locked profile is withheld.
    mem.savePersonaPerson(uidP, { nickname: "阿林", style: "喜欢简短直接" });
    const rev1 = buildLayer2Revision(dmP, uidP);
    const bridge = await makeBridge();

    // Cold session (convId: null) injects [SPEAKER_HINT] and outputs top-level sourceIds/sourceScopes!
    const cold = await bridge(dmP, "今天有点累", uidP, {
      items: [{ senderId: uidP, senderName: "阿林", text: "今天有点累", messageId: "p1" }],
      memoryToolsAttached: true,
      convId: null,
    });
    assert.equal(cold.memoryToolMode, "ondemand");
    assert.match(cold.text, /\[SPEAKER_HINT/);
    assert.match(cold.text, /平时爱喝拿铁/);
    assert.match(cold.text, /交流偏好: 喜欢简短直接/);
    assert.deepEqual(cold.sourceIds, [uidP]);
    assert.deepEqual(cold.sourceScopes, [dmP]);
    assert.ok(cold.layer2CueMeta?.sourceFactIds?.length === 1);

    // Warm session with identical fingerprint deduplicates cleanly!
    const seenExtraMap = new Map(cold.seenExtras);
    const dedupCheck = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dmP, targetType: "private", targetId: uidP,
      items: [{ senderId: uidP, text: "下一句" }], ownerQQ: owner,
      convId: "warm-c1", sessionGen: "cold", seenExtraMap, nowMs: Date.now(),
    });
    assert.equal(dedupCheck.meta.deduplicated, true);
    assert.equal(dedupCheck.text, "");

    // Updating user:U memory changes buildLayer2Revision (not stuck on bare forgetVersion!)
    const uMem = mem.saveMemory({ scope: "user:" + uidP, subject: "阿林", aboutQQ: uidP, speakerQQ: uidP, content: "喜欢黑咖啡", tier: 2 });
    assert.ok(mem.updateMemoryContent(uMem.id, "改喝手冲咖啡").ok);
    const rev2 = buildLayer2Revision(dmP, uidP);
    assert.notEqual(rev2, rev1);

    // Dual-account isolation: botB sees zero cues from botA
    const prevCfg = loadConfig();
    try {
      saveConfig({ ...prevCfg, botQQ: botB });
      const otherBotCue = selectLayer2Cue({
        db, cfg: loadConfig(), botId: botB, chatKey: dmP, targetType: "private", targetId: uidP,
        items: [{ senderId: uidP, text: "累死了" }], ownerQQ: owner,
      });
      assert.equal(otherBotCue.status, "skipped");
    } finally {
      saveConfig(prevCfg);
    }

    // Forgetting clears memory_cue_exposures cleanly
    mem.recordCueExposure({ scope: dmP, userId: uidP, eventKey: "evt:test:1", memoryId: 1 });
    assert.ok(mem.getCueExposure({ scope: dmP, userId: uidP, eventKey: "evt:test:1" }));
    assert.equal(mem.forgetPerson(uidP, { ownerQQ: owner }).ok, true);
    assert.equal(mem.getCueExposure({ scope: dmP, userId: uidP, eventKey: "evt:test:1" }), null);
  });

  await t.test("HTTP unread response bodies are explicitly cancelled in onebot.mjs and snowluma.mjs while preserving error semantics", async () => {
    const origFetch = globalThis.fetch;
    let onebotCancelled = 0;
    let snowlumaCancelled = 0;
    try {
      globalThis.fetch = async (url) => {
        if (String(url).includes("get_login_info")) {
          return {
            ok: false,
            status: 502,
            statusText: "Bad Gateway",
            body: { cancel: async () => { onebotCancelled += 1; } },
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          body: { cancel: async () => { snowlumaCancelled += 1; } },
        };
      };
      await assert.rejects(
        () => callOneBotApi({ httpUrl: "http://127.0.0.1:3000" }, "get_login_info", {}),
        /OneBot HTTP 502 Bad Gateway/,
      );
      assert.equal(onebotCancelled, 1);

      const sl = await inspectSnowLuma({ botQQ: bot });
      assert.equal(typeof sl.webuiAlive, "boolean");
      assert.equal(snowlumaCancelled, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

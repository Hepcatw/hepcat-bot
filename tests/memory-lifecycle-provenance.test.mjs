import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, peer } from "./support/sandbox.mjs";

test("Round 6 + Round 7: lifecycle expiry, 4 bug fixes, and versioned source_log_id provenance", async (t) => {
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
    memoryCompressEnabled: false,
  });

  const { selectLayer2Cue } = await import("../shared/memory-layer2-cues.mjs");
  const { queryEvent } = await import("../shared/memory-readonly-query.mjs");
  const { runMemoryMaintenanceCycle } = await import("../shared/memory-distiller.mjs");
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const DAY = 86_400_000;

  await t.test("exact +-1ms follow-up boundary, multi-day month-end event expiry, preserved event_status, and 30d history grace", () => {
    const uid = "10000101";
    const dm = "private:" + uid;
    const fuAt = Date.parse("2027-01-10T10:00:00+08:00");
    const fu = mem.saveMemory({
      scope: dm, subject: "阿哲", aboutQQ: uid, speakerQQ: uid,
      content: "面试结果回访", followUpAt: fuAt, followUpQuestion: "面试结果出来了吗", tier: 1,
    });
    // Exact boundary fuAt + 14d: still active!
    const atBoundary = fuAt + 14 * DAY;
    assert.deepEqual(mem.pruneExpiredMemories(atBoundary), { pruned: 0 });
    assert.equal(db.prepare("SELECT follow_up_done, follow_up_closed_reason FROM memories WHERE id=?").get(fu.id).follow_up_done, 0);
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dm, targetType: "private", targetId: uid,
      items: [{ senderId: uid, text: "嗨" }], ownerQQ: owner, nowMs: atBoundary,
    }).status, "selected");

    // +1ms past boundary: auto-closed as expired, NOT immediately deleted (30d history grace)!
    const sweep1 = mem.runMemoryExpirySweep(atBoundary + 1);
    assert.equal(sweep1.closedFollowUps, 1);
    assert.equal(sweep1.pruned, 0);
    const fuRow = db.prepare("SELECT obsolete, follow_up_done, follow_up_closed_reason FROM memories WHERE id=?").get(fu.id);
    assert.equal(fuRow.obsolete, 0);
    assert.equal(fuRow.follow_up_done, 1);
    assert.equal(fuRow.follow_up_closed_reason, "expired");
    // No-op rerun does NOT bump forget version!
    const verBeforeNoop = mem.getForgetVersion();
    const sweepNoop = mem.runMemoryExpirySweep(atBoundary + 2);
    assert.equal(sweepNoop.closedFollowUps, 0);
    assert.equal(sweepNoop.pruned, 0);
    assert.equal(mem.getForgetVersion(), verBeforeNoop);

    // Month-end multi-day event [2027-01-31, 2027-02-02)
    const jan31 = Date.parse("2027-01-31T00:00:00+08:00");
    const feb2 = Date.parse("2027-02-02T00:00:00+08:00");
    const ev = mem.saveMemory({
      scope: dm, subject: "阿哲", aboutQQ: uid, speakerQQ: uid,
      content: "跨月上海漫展", eventStartAt: jan31, eventEndAt: feb2, eventStatus: "confirmed", tier: 1,
    });
    // Backdate created_at/last_accessed_at so T1 (14d) would otherwise have expired BEFORE Jan 31!
    const wayEarlier = Date.parse("2026-12-01T00:00:00+08:00");
    db.prepare("UPDATE memories SET created_at=?, last_accessed_at=? WHERE id=?").run(wayEarlier, wayEarlier, ev.id);

    // On Jan 15 (45 days after creation, 16 days BEFORE event): retention floor protects future T1 event!
    assert.deepEqual(mem.pruneExpiredMemories(Date.parse("2027-01-15T12:00:00+08:00")), { pruned: 0 });
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(ev.id).obsolete, 0);

    // Exactly at feb2 + 14d: still active; at feb2 + 14d + 1ms: auto-closes while preserving event_status='confirmed'
    assert.equal(mem.runMemoryExpirySweep(feb2 + 14 * DAY).closedEvents, 0);
    const evClose = mem.runMemoryExpirySweep(feb2 + 14 * DAY + 1);
    assert.equal(evClose.closedEvents, 1);
    assert.equal(evClose.pruned, 0);
    const evRow = db.prepare("SELECT obsolete, event_status, event_closed_at, event_close_reason FROM memories WHERE id=?").get(ev.id);
    assert.equal(evRow.obsolete, 0);
    assert.equal(evRow.event_status, "confirmed", "original event_status evidence must be preserved");
    assert.equal(evRow.event_close_reason, "expired");
    assert.equal(evRow.event_closed_at, feb2 + 14 * DAY);

    // Layer 3 queryEvent returns original eventStatus + derived lifecycle='expired', outcome='unknown'
    const q = queryEvent({ db, botId: bot, chatKey: dm, requesterId: uid, isOwner: false, ownerQQ: owner, nowMs: feb2 + 20 * DAY }, {
      topicTerms: ["漫展"],
    });
    assert.equal(q.ok, true);
    const hit = q.memories.find(m => m.id === ev.id);
    assert.ok(hit);
    assert.equal(hit.eventStatus, "confirmed");
    assert.equal(hit.lifecycle, "expired");
    assert.equal(hit.outcome, "unknown");

    // Past 30-day history grace (feb2 + 44d + 1ms): archives cleanly!
    const archived = mem.pruneExpiredMemories(feb2 + 44 * DAY + 1);
    assert.ok(archived.pruned >= 1);
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(ev.id).obsolete, 1);

    // T0 permanent event closes active status but is NEVER archived; explicit valid_until still wins
    const t0Ev = mem.saveMemory({
      scope: dm, subject: "阿哲", aboutQQ: uid, speakerQQ: uid,
      content: "永久纪念婚礼", eventStartAt: jan31, eventStatus: "planned", tier: 0,
    });
    const vuEv = mem.saveMemory({
      scope: dm, subject: "阿哲", aboutQQ: uid, speakerQQ: uid,
      content: "短期限定展", eventStartAt: feb2, eventStatus: "planned", tier: 3, validUntil: "2027-01-20",
    });
    mem.runMemoryExpirySweep(Date.parse("2027-06-01T00:00:00+08:00"));
    assert.equal(db.prepare("SELECT obsolete, event_close_reason FROM memories WHERE id=?").get(t0Ev.id).obsolete, 0);
    assert.equal(db.prepare("SELECT event_close_reason FROM memories WHERE id=?").get(t0Ev.id).event_close_reason, "expired");
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(vuEv.id).obsolete, 1);
  });

  await t.test("postponed old follow-up blocked, early reminder expiry does not kill future event, and 65th event is never starved by 64 casual facts", () => {
    const uid = "10000102";
    const dm = "private:" + uid;
    const jan2 = Date.parse("2027-01-02T10:00:00+08:00");
    const jan3 = Date.parse("2027-01-03T00:00:00+08:00");
    const apr10 = Date.parse("2027-04-10T00:00:00+08:00");

    // 1) Postponed without new date + old follow_up_at -> MUST NOT pop up!
    mem.saveMemory({
      scope: dm, subject: "小羽", aboutQQ: uid, speakerQQ: uid,
      content: "画展延期未定", eventStartAt: jan3, originalStartAt: jan3, eventStatus: "postponed",
      followUpAt: jan2 - 3600_000, followUpQuestion: "旧画展去了吗", saidAt: jan2 - 7200_000, tier: 2,
    });
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dm, targetType: "private", targetId: uid,
      items: [{ senderId: uid, text: "累死了" }], ownerQQ: owner, nowMs: jan2,
    }).status, "skipped");

    // 2) Early registration follow-up expired in Jan, but main event is Apr 10 -> MUST surface on Apr 6!
    const earlyFu = mem.saveMemory({
      scope: dm, subject: "小羽", aboutQQ: uid, speakerQQ: uid,
      content: "四月春季马拉松", eventStartAt: apr10, eventStatus: "confirmed",
      followUpAt: jan2, followUpQuestion: "报名成功了吗", tier: 2,
    });
    // Expire the early follow-up on Jan 20
    mem.runMemoryExpirySweep(jan2 + 15 * DAY);
    assert.equal(db.prepare("SELECT follow_up_done, follow_up_closed_reason FROM memories WHERE id=?").get(earlyFu.id).follow_up_closed_reason, "expired");
    // Now add 64 brand-new casual facts AFTER the marathon memory to test LIMIT 64 starvation!
    for (let i = 0; i < 64; i++) {
      mem.saveMemory({
        scope: dm, subject: "小羽", aboutQQ: uid, speakerQQ: uid,
        content: `日常闲聊记录编号${i + 1}今天路过便利店买了一瓶气泡水顺便逛了公园`, // >28 chars so won't distract
        saidAt: apr10 - 5 * DAY + i * 1000, tier: 2,
      });
    }
    const apr6 = Date.parse("2027-04-06T10:00:00+08:00");
    const cue = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dm, targetType: "private", targetId: uid,
      items: [{ senderId: uid, text: "有点紧张" }], ownerQQ: owner, nowMs: apr6,
    });
    assert.equal(cue.status, "selected");
    assert.match(cue.text, /四月春季马拉松/);
  });

  await t.test("exposure 7d cleanup, 60d auto style expiry (never renewed by updated_at), manual lock immunity, and per-bot maintenance stamps", async () => {
    const uid = "10000103";
    const dm = "private:" + uid;
    const t0 = Date.parse("2027-01-01T10:00:00+08:00");
    const t61 = t0 + 61 * DAY;

    // 1) Exposure > 7d pruned without bumping global forget version
    mem.recordCueExposure({ scope: dm, userId: uid, eventKey: "evt:old:1", memoryId: 1, exposedAt: t0 });
    mem.recordCueExposure({ scope: dm, userId: uid, eventKey: "evt:fresh:2", memoryId: 2, exposedAt: t0 + 6 * DAY });
    const ver0 = mem.getForgetVersion();
    const expSweep = mem.runMemoryExpirySweep(t0 + 8 * DAY);
    assert.equal(expSweep.prunedExposures, 1);
    assert.equal(mem.getForgetVersion(), ver0, "pruning expired cue exposures must not bump forget version");
    assert.equal(mem.getCueExposure({ scope: dm, userId: uid, eventKey: "evt:old:1" }), null);
    assert.ok(mem.getCueExposure({ scope: dm, userId: uid, eventKey: "evt:fresh:2" }));

    // 2) Auto style expires after 60d even if unrelated nickname/affinity updates refresh user_profiles.updated_at!
    mem.saveUserProfile({
      userId: uid,
      nickname: "小蓝",
      style: "喜欢简短直给",
      impression: "爱画画",
      evidence: {
        style: { text: "喜欢简短直给", speaker: uid, quote: "简短点说就行", at: t0, chatKey: dm },
        impression: { text: "爱画画", speaker: uid, quote: "平时爱画画", at: t0, chatKey: dm },
      },
    });
    // Mutate nickname at day 59 -> bumps updated_at, MUST NOT renew style!
    mem.saveUserProfile({ userId: uid, nickname: "蓝蓝" });
    db.prepare("UPDATE user_profiles SET updated_at=? WHERE bot_id=? AND user_id=?").run(t61 - DAY, bot, uid);
    // At day 61: Layer 2 stops injecting expired auto style even before sweep, and sweep clears ONLY style!
    assert.equal(selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: dm, targetType: "private", targetId: uid,
      items: [{ senderId: uid, text: "早" }], ownerQQ: owner, nowMs: t61,
    }).status, "skipped");
    const stSweep = mem.runMemoryExpirySweep(t61);
    assert.equal(stSweep.expiredStyles, 1);
    const profAfter = db.prepare("SELECT nickname, impression, style, evidence_json FROM user_profiles WHERE bot_id=? AND user_id=?").get(bot, uid);
    assert.equal(profAfter.style, "");
    assert.equal(profAfter.nickname, "蓝蓝");
    assert.equal(profAfter.impression, "爱画画");
    assert.equal(JSON.parse(profAfter.evidence_json).style, undefined);
    assert.ok(JSON.parse(profAfter.evidence_json).impression);

    // 3) Owner-locked style survives > 60d; legacy unproven style without evidence is NOT auto-deleted
    const uidLock = "10000104";
    mem.savePersonaPerson(uidLock, { nickname: "阿锁", style: "温柔耐心" });
    const uidLegacy = "10000105";
    db.prepare("INSERT INTO user_profiles (bot_id, user_id, nickname, style, updated_at) VALUES (?, ?, '旧档', '老手工风格', ?)").run(bot, uidLegacy, t0);
    mem.runMemoryExpirySweep(t61);
    assert.equal(db.prepare("SELECT style FROM user_profiles WHERE bot_id=? AND user_id=?").get(bot, uidLock).style, "温柔耐心");
    assert.equal(db.prepare("SELECT style FROM user_profiles WHERE bot_id=? AND user_id=?").get(bot, uidLegacy).style, "老手工风格");

    // 4) Per-bot maintenance clock: Bot A completing today must NOT cause Bot B to skip!
    const prevCfg = loadConfig();
    try {
      const mA1 = await runMemoryMaintenanceCycle({ ...prevCfg, botQQ: bot, memoryCompressEnabled: false });
      assert.equal(mA1.ran, true);
      const mA2 = await runMemoryMaintenanceCycle({ ...prevCfg, botQQ: bot, memoryCompressEnabled: false });
      assert.equal(mA2.reason, "already_ran_today");

      saveConfig({ ...prevCfg, botQQ: botB, memoryCompressEnabled: false });
      const mB1 = await runMemoryMaintenanceCycle({ ...loadConfig(), botQQ: botB, memoryCompressEnabled: false });
      assert.equal(mB1.ran, true, "Bot B must run its own daily maintenance independently of Bot A");
    } finally {
      saveConfig(prevCfg);
    }
  });

  await t.test("Round 7 provenance: direct & Q&A support groups, independent corroboration, revision v1->v2->v3, non-empty internal column stripping, aging vs purge, and 90d fence retention", () => {
    // Seed chat logs in room and otherRoom
    const log1 = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-1", text: "我平时喜欢打羽毛球" });
    const logOther = mem.appendChatLog({ chatKey: otherRoom, botId: bot, senderId: userB, senderName: "小白", messageId: "m-other", text: "隔壁群机密" });
    const log2 = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-2", text: "对了羽毛球拍坏了" });
    const logQ = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userB, senderName: "小白", messageId: "m-q", text: "@阿明 周六去东湖吗" });
    const logAns = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-a", text: "去", replyToId: "m-q" });
    const logCorr = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-c", text: "我真的喜欢打羽毛球" });
    const logRev2 = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-r2", text: "我改打乒乓球了" });
    const logRev3 = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-r3", text: "我最后定了打网球" });

    // 1) Ordinary single-turn direct proof + non-empty cue_label -> internal columns MUST NOT leak in enrichMemoryRow!
    const m1 = mem.saveMemory({
      scope: room, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "平时喜欢打羽毛球", quote: "我平时喜欢打羽毛球", source: "self-distill",
      sourceRefs: [{ logId: log1, role: "primary", speakerId: userA }],
      cueLabel: "喜欢打羽毛球",
    });
    assert.equal("source_log_id" in m1, false, "source_log_id must never leak via enrichMemoryRow even when non-empty");
    assert.equal("source_version" in m1, false);
    assert.equal("cue_label" in m1, false, "cue_label must never leak via enrichMemoryRow even when non-empty");
    assert.equal("follow_up_closed_reason" in m1, false);
    assert.equal("event_closed_at" in m1, false);
    assert.equal("event_close_reason" in m1, false);

    // Provenance lookup resolves primary anchor + same-scope context ONLY (never leaks logOther from otherRoom!)
    const prov1 = mem.getMemorySourceProvenance(m1.id, { includeContext: true, contextWindow: 3 });
    assert.equal(prov1.ok, true);
    assert.equal(prov1.provenanceState, "complete_visible");
    assert.equal(prov1.primaryLogId, log1);
    assert.ok(prov1.context.every(c => c.id !== logOther));

    // Identical retry must NOT bump source_version or create duplicate support group!
    const verBeforeRetry = db.prepare("SELECT source_version FROM memories WHERE id=?").get(m1.id).source_version;
    mem.saveMemory({
      scope: room, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "平时喜欢打羽毛球", quote: "我平时喜欢打羽毛球", source: "self-distill",
      sourceRefs: [{ logId: log1, role: "primary", speakerId: userA }],
    });
    assert.equal(db.prepare("SELECT source_version FROM memories WHERE id=?").get(m1.id).source_version, verBeforeRetry);
    assert.equal(db.prepare("SELECT COUNT(DISTINCT group_no) AS c FROM memory_source_refs WHERE bot_id=? AND memory_id=?").get(bot, m1.id).c, 1);

    // Independent corroboration (group 2 at logCorr): revoking log1 re-anchors to logCorr cleanly!
    const grp2 = mem.attachMemorySourceGroup({
      scope: room, memoryId: m1.id, refs: [{ logId: logCorr, role: "primary", speakerId: userA }], appendGroup: true,
    });
    assert.equal(grp2.ok, true);
    assert.equal(grp2.groupNo, 2);
    const revLog1 = mem.revokeMemoryLogs([log1], { reason: "retracted" });
    assert.equal(revLog1.reanchored, 1);
    assert.equal(revLog1.invalidatedMemories, 0);
    assert.equal(db.prepare("SELECT obsolete, source_log_id FROM memories WHERE id=?").get(m1.id).source_log_id, logCorr);

    // 2) Q&A confirmation group (question + answer): primary anchor is answer (logAns); revoking question invalidates whole memory!
    const mQA = mem.saveMemory({
      scope: room, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "周六去东湖", quote: "去", source: "self-distill",
      sourceRefs: [
        { logId: logQ, role: "question" },
        { logId: logAns, role: "answer", speakerId: userA },
      ],
    });
    assert.equal(db.prepare("SELECT source_log_id FROM memories WHERE id=?").get(mQA.id).source_log_id, logAns);
    const revQ = mem.revokeMemoryLogs([logQ], { reason: "question_retracted" });
    assert.equal(revQ.invalidatedMemories, 1);
    const qaAfter = db.prepare("SELECT obsolete, source_log_id, revocation_fence FROM memories WHERE id=?").get(mQA.id);
    assert.equal(qaAfter.obsolete, 1);
    assert.equal(qaAfter.source_log_id, 0);
    assert.ok(qaAfter.revocation_fence > 0);
    // Restoring a fenced/revoked-source memory is blocked!
    assert.equal(mem.restoreMemory(mQA.id).blocked, true);

    // 3) Revisions v1 -> v2 -> v3: revoking middle v2 log (logRev2) must NOT invalidate v3 (logRev3)!
    const mRev = mem.saveMemory({
      scope: room, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "主项是跑步", source: "self-distill",
      sourceRefs: [{ logId: log2, role: "primary", speakerId: userA }],
    });
    mem.reviseMemory(mRev.id, {
      content: "主项改成乒乓球", speakerQQ: userA,
      sourceRefs: [{ logId: logRev2, role: "primary", speakerId: userA }],
    });
    mem.reviseMemory(mRev.id, {
      content: "主项最终定了网球", speakerQQ: userA,
      sourceRefs: [{ logId: logRev3, role: "primary", speakerId: userA }],
    });
    assert.equal(db.prepare("SELECT source_version, source_log_id FROM memories WHERE id=?").get(mRev.id).source_version, 3);
    mem.revokeMemoryLogs([logRev2], { reason: "middle_retracted" });
    assert.equal(db.prepare("SELECT obsolete, source_log_id FROM memories WHERE id=?").get(mRev.id).obsolete, 0);
    assert.equal(db.prepare("SELECT source_log_id FROM memories WHERE id=?").get(mRev.id).source_log_id, logRev3);

    // 4) Manual content edit clears source_log_id & cue_label and bumps source_version
    mem.updateMemoryContent(m1.id, "手动改写：偶尔打羽毛球");
    const m1Manual = db.prepare("SELECT source_log_id, cue_label, source_version FROM memories WHERE id=?").get(m1.id);
    assert.equal(m1Manual.source_log_id, 0);
    assert.equal(m1Manual.cue_label, "");
    assert.equal(m1Manual.source_version, 2);

    // 5) Manual clearChatLogs detaches aged refs + removes verbatim quote while preserving verified fact
    const logAge = mem.appendChatLog({ chatKey: dmA, botId: bot, senderId: userA, senderName: "阿明", messageId: "m-age", text: "老对话里的爱喝美式" });
    const mAge = mem.saveMemory({
      scope: dmA, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "爱喝冰美式", quote: "老对话里的爱喝美式", source: "self-distill",
      sourceRefs: [{ logId: logAge, role: "primary", speakerId: userA }],
    });
    mem.clearChatLogs({ chatKey: dmA });
    const mAgeAfter = db.prepare("SELECT obsolete, source_log_id, quote FROM memories WHERE id=?").get(mAge.id);
    assert.equal(mAgeAfter.obsolete, 0, "verified fact survives normal log clearing");
    assert.equal(mAgeAfter.source_log_id, 0, "live pointer detached");
    assert.equal(mAgeAfter.quote, "", "verbatim quote removed when chat log cleared");
    assert.equal(mem.getMemorySourceProvenance(mAge.id).provenanceState, "detached_long_term");

    // 6) 90-day physical purge NEVER deletes revocation_fence > 0 rows!
    const oldArchivedAt = Date.now() - 100 * DAY;
    db.prepare("UPDATE memories SET archived_at=? WHERE id=?").run(oldArchivedAt, mQA.id);
    mem.setAppMeta("last_weekly_chat_log_clear_at", "0");
    mem.runWeeklyChatLogClearIfDue({ ...loadConfig(), botQQ: bot, chatLogRetentionDays: 0 });
    assert.ok(db.prepare("SELECT id, revocation_fence FROM memories WHERE id=?").get(mQA.id), "fenced tombstone must survive 90d physical purge");

    // 7) Provenance coverage stats distinguish primary anchor, complete visible, detached, and unknown cleanly
    const stats = mem.getMemoryProvenanceStats();
    assert.ok(stats.totalActive >= 3);
    assert.ok(stats.hasPrimaryAnchor >= 1);
    assert.ok(stats.completeVisibleEvidence >= 1);
    assert.ok(stats.detachedLongTermSource >= 1);
    assert.ok(stats.unknownSource >= 1);
  });

  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

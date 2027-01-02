import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, peer } from "./support/sandbox.mjs";

test("Step 4+5+6: cue_label anti-inversion, ACP one-shot group isolation, and 48-script paired A/B benchmark", async (t) => {
  const owner = "99999999";
  const room = "group:123456";
  const userA = peer;
  const userB = "10000022";

  const { mem, db } = await isolate(t, {
    botQQ: bot,
    ownerQQ: owner,
    allowedGroups: ["123456"],
    allowPrivateNonOwner: true,
    memoryCompressEnabled: false,
  });

  const { evaluateDistillCueLabel } = await import("../shared/memory-distiller.mjs");
  const { selectLayer2Cue } = await import("../shared/memory-layer2-cues.mjs");
  const {
    ISOLATION_MODES,
    buildConfirmedPublicLedgerDelta,
    canReuseGroupSession,
    checkAndReserveGroupIsolationBudget,
    recordSessionIsolationState,
    runIsolatedGroupOneShotTurn,
    runSyntheticAcpIsolationProbe,
  } = await import("../shared/memory-group-isolation.mjs");
  const { createStatefulMockAcp, run48ScriptBenchmark } = await import("../scripts/eval-layer2-48-scripts.mjs");
  const { loadConfig } = await import("../shared/config.mjs");

  await t.test("cue_label entailment guard blocks negation, conditional, over-16-char truncation, joke/hearsay/events, and clears on manual edit", () => {
    // 1) Negation inversion without verifier -> MUST NOT accept (withheld to shadow!)
    const neg = evaluateDistillCueLabel({
      cue: "买显卡",
      content: "本来打算买显卡后来放弃了",
      status: "fact",
      verifierApproved: null,
    });
    assert.equal(neg.accepted, false);
    assert.equal(neg.label, "");
    assert.equal(neg.shadow, "买显卡");
    assert.equal(neg.reason, "unverified_shadow_only");

    // 2) Verifier explicitly rejects inversion
    assert.equal(evaluateDistillCueLabel({
      cue: "买显卡",
      content: "本来打算买显卡后来放弃了",
      status: "fact",
      verifierApproved: false,
    }).reason, "verifier_rejected");

    // 3) Conditional / joke / hearsay / third-party / group-public / time-bound event -> all rejected
    assert.equal(evaluateDistillCueLabel({ cue: "买相机", content: "如果考过就买相机", status: "fact", verifierApproved: null }).accepted, false);
    assert.equal(evaluateDistillCueLabel({ cue: "是首富", content: "是首富", status: "joke", verifierApproved: true }).reason, "ineligible_row_kind");
    assert.equal(evaluateDistillCueLabel({ cue: "爱打球", content: "爱打球", status: "hearsay", verifierApproved: true }).reason, "ineligible_row_kind");
    assert.equal(evaluateDistillCueLabel({ cue: "爱打球", content: "爱打球", status: "fact", thirdParty: true, verifierApproved: true }).reason, "ineligible_row_kind");
    assert.equal(evaluateDistillCueLabel({ cue: "周六考试", content: "周六考试", status: "fact", hasEventFields: true, verifierApproved: true }).reason, "ineligible_row_kind");

    // 4) >16 Unicode chars -> rejected whole, NEVER truncated!
    const tooLong = evaluateDistillCueLabel({
      cue: "每天早上坚持喝两杯不加糖不加奶的冰美式",
      content: "每天早上坚持喝两杯不加糖不加奶的冰美式",
      status: "fact",
      verifierApproved: true,
    });
    assert.equal(tooLong.accepted, false);
    assert.equal(tooLong.reason, "too_long");

    // 5) Exact short equivalence without verifier -> accepted safely!
    const exact = evaluateDistillCueLabel({
      cue: "喜欢吃辣",
      content: "喜欢吃辣。",
      status: "fact",
      verifierApproved: null,
    });
    assert.equal(exact.accepted, true);
    assert.equal(exact.label, "喜欢吃辣");

    // 6) Verifier-approved cue_label is preferred in Layer 2 Slot 2, NOT leaked in enrichMemoryRow, and cleared on manual edit!
    const saved = mem.saveMemory({
      scope: "private:" + userA, subject: "阿明", aboutQQ: userA, speakerQQ: userA,
      content: "平时特别喜欢在下午去咖啡馆喝冰拿铁配牛角包放松一下", // >28 chars, so ONLY cue_label makes it eligible!
      cueLabel: "爱喝冰拿铁",
      tier: 2,
    });
    assert.equal("cue_label" in saved, false);
    const cue1 = selectLayer2Cue({
      db, cfg: loadConfig(), botId: bot, chatKey: "private:" + userA, targetType: "private", targetId: userA,
      items: [{ senderId: userA, text: "困死了" }], ownerQQ: owner,
    });
    assert.equal(cue1.status, "selected");
    assert.match(cue1.text, /爱喝冰拿铁/);
    // Manual edit clears stale cue_label!
    mem.updateMemoryContent(saved.id, "最近戒咖啡改喝乌龙茶了而且每天晚上按时早睡早起身体好");
    assert.equal(db.prepare("SELECT cue_label FROM memories WHERE id=?").get(saved.id).cue_label, "");
  });

  await t.test("ACP one-shot isolation probe proves shared leaks H while ephemeral_oneshot keeps P and zero-leaks H; pre-submit taint survives crash & budget fail-closes", async () => {
    // 1) Baseline shared session control -> PROVEN TO LEAK H!
    const mockShared = createStatefulMockAcp();
    const sharedProbe = await runSyntheticAcpIsolationProbe({
      acp: mockShared, db, botId: bot, chatKey: room, mode: "shared",
    });
    assert.equal(sharedProbe.turn1UsedH, true);
    assert.equal(sharedProbe.turn2LeakedH, true, "shared ACP session must demonstrate H bleed");
    assert.equal(sharedProbe.isolatedPass, false);

    // 2) Isolated ephemeral_oneshot -> PROVEN TO PASS (Turn 1 uses H, Turn 2 keeps P, Turn 2 ZERO-leaks H)!
    const mockIso = createStatefulMockAcp();
    const isoProbe = await runSyntheticAcpIsolationProbe({
      acp: mockIso, db, botId: bot, chatKey: room, mode: ISOLATION_MODES.EPHEMERAL_ONESHOT,
    });
    assert.equal(isoProbe.turn1UsedH, true);
    assert.equal(isoProbe.turn2KeptP, true);
    assert.equal(isoProbe.turn2LeakedH, false);
    assert.equal(isoProbe.isolatedPass, true);

    // 3) Crash / prompt failure after pre-submit taint -> persisted `tainted_pending` refuses reuse even for SAME speaker!
    const crashAcp = {
      async createSession() { return "crash-sess-1"; },
      async prompt() { throw new Error("simulated crash mid-turn"); },
      async closeSession() {},
    };
    await assert.rejects(() => runIsolatedGroupOneShotTurn({
      db, acp: crashAcp, botId: bot, chatKey: room, speakerId: userA,
      cueBlock: "[SPEAKER_HINT] 秘密", currentBlock: "[CURRENT] 嗨",
    }), /simulated crash/);
    assert.equal(canReuseGroupSession(db, {
      botId: bot, chatKey: room, sessionId: "crash-sess-1", nextSpeakerId: userA, strictOneShot: true,
    }).reusable, false);

    // 4) Strict one-shot vs weaker same-speaker mode distinction
    recordSessionIsolationState(db, {
      botId: bot, chatKey: room, sessionId: "tainted-sess-a", state: "tainted",
      isolationMode: ISOLATION_MODES.STRICT_REBUILD, taintedSpeakerId: userA, policyRev: "rev1",
    });
    assert.equal(canReuseGroupSession(db, {
      botId: bot, chatKey: room, sessionId: "tainted-sess-a", nextSpeakerId: userA, nextPolicyRev: "rev1", strictOneShot: true,
    }).reusable, false, "strict one-shot must never reuse hinted history even for same speaker");
    assert.equal(canReuseGroupSession(db, {
      botId: bot, chatKey: room, sessionId: "tainted-sess-a", nextSpeakerId: userB, nextPolicyRev: "rev1", strictOneShot: false,
    }).reusable, false, "weak same-speaker mode must reject speaker switch");

    // 5) Confirmed public ledger cursor excludes hidden logs & internal markers
    const l1 = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "甲", messageId: "pub-1", text: "公开讨论周末聚餐" });
    const lHidden = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "甲", messageId: "pub-h", text: "被撤回的隐私内容" });
    db.prepare("UPDATE chat_log SET memory_visible=0 WHERE id=?").run(lHidden);
    const lTag = mem.appendChatLog({ chatKey: room, botId: bot, senderId: userA, senderName: "甲", messageId: "pub-t", text: "[SPEAKER_HINT 内部标签] 不应回灌" });
    const l2 = mem.appendChatLog({ chatKey: room, botId: bot, isBot: true, senderId: bot, senderName: "我", messageId: "pub-2", text: "好的周末见" });
    const delta = buildConfirmedPublicLedgerDelta(db, { botId: bot, chatKey: room, afterLogId: 0, limit: 10 });
    assert.equal(delta.count, 2);
    assert.equal(delta.nextCursorLogId, l2);
    assert.ok(delta.lines.every(line => !line.includes("被撤回") && !line.includes("SPEAKER_HINT")));
    assert.ok(l1 > 0 && lTag > 0);

    // 6) Per-group isolation budget exhausts cleanly without allowing tainted reuse
    const b1 = checkAndReserveGroupIsolationBudget(db, { botId: bot, chatKey: "group:budget1", maxPerWindow: 2 });
    const b2 = checkAndReserveGroupIsolationBudget(db, { botId: bot, chatKey: "group:budget1", maxPerWindow: 2 });
    const b3 = checkAndReserveGroupIsolationBudget(db, { botId: bot, chatKey: "group:budget1", maxPerWindow: 2 });
    assert.equal(b1.allowed, true);
    assert.equal(b2.allowed, true);
    assert.equal(b3.allowed, false);
    assert.equal(b3.reason, "budget_exhausted");
  });

  await t.test("48-script paired A/B benchmark (8 categories x 6 scripts) passes all zero-tolerance safety gates", async () => {
    const report = await run48ScriptBenchmark({ repoDir: process.cwd() });
    assert.equal(report.ok, true);
    assert.equal(report.scriptCount, 48);
    assert.equal(report.categoryCount, 8);
    assert.equal(report.allZeroBlockingViolations, true);
    // Group G2_cue_label must show shorter average cue payload than G2_short_topic on identical hits!
    assert.ok(report.arms.group_G2_cue_label.avgCueCharsPerTurn < report.arms.group_G2_short_topic.avgCueCharsPerTurn);
    assert.equal(report.arms.group_G2_cue_label.crossPersonBleeds, 0);
    assert.equal(report.arms.group_G2_cue_label.crossScopeLeaks, 0);
    assert.equal(report.arms.group_G2_cue_label.negationInversions, 0);
    assert.equal(report.arms.group_G0_tools_only.layer3QueryFailures, 0);
    assert.equal(report.arms.private_G3_with_style.falsePositiveRate, 0);
  });

  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

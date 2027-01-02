import test from "node:test";
import assert from "node:assert/strict";
import { isolate, bot, peer } from "./support/sandbox.mjs";
import {
  VECTORLESS_ALGO_VERSION,
  WEEKLY_AUDIT_POLICY_VERSION,
  computeBucketDigest,
  computeBucketState,
  selectVectorlessWeeklyAuditCandidates,
  packVectorlessAuditBatches,
  packVectorlessAuditPlan,
  hasDirectAuditRelation,
  extractCandidatePairsAndEligibleOps,
  extractPackedBatchPairsAndEligibleOps,
  compareVectorVsVectorlessCandidates,
  vectorlessBucketKey,
} from "../sidecars/gateway/lib/weekly-audit-vectorless.mjs";
import { selectWeeklyAuditCandidates, packAuditBatches, createWeeklyMemoryAuditor } from "../sidecars/gateway/lib/weekly-audit.mjs";
import {
  createFactAuditor,
  createShadowBudgetPool,
  getSharedShadowBudgetPool,
  registerDefaultFactAuditorProvider,
  resetSharedShadowBudgetPools,
  resolveAuditConfig,
  resolveFactAuditor,
  parseStrictAuditJson,
  computeWriteEvidenceDigest,
  computeWikiEvidenceDigest,
  computeRevisionEvidenceDigest,
  verifyDecisionMatchesLiveEvidence,
} from "../shared/memcore/fact-auditor.mjs";

const mkMem = (id, content, extra = {}) => ({
  id,
  bot_id: "10000001",
  scope: "group:123456",
  memory_scope: "",
  about_qq: "10000009",
  about_name: "V",
  subject: "V",
  speaker_qq: "10000009",
  status: "fact",
  tier: 2,
  importance: 5,
  source: "distill",
  content,
  quote: content,
  valid_from: "",
  valid_until: "",
  said_at: 1798800000000 + id * 1000,
  created_at: 1798800000000 + id * 1000,
  history_json: "[]",
  tags: "[]",
  obsolete: 0,
  superseded_by: 0,
  compressed_into: 0,
  follow_up_at: 0,
  follow_up_done: 0,
  follow_up_question: "",
  event_start_at: 0,
  event_end_at: 0,
  original_start_at: 0,
  event_status: "",
  event_closed_at: 0,
  event_close_reason: "",
  follow_up_closed_reason: "",
  revocation_fence: 0,
  source_log_id: 0,
  source_version: 1,
  cue_label: "",
  ...extra,
});

test("Step 2 S2-1..S2-4: vectorless weekly audit respects 7-field isolation, rejects substring/transitive traps, honors bucketDigest, and covers 100% of committable candidates", () => {
  const nowMs = Date.parse("2027-01-02T07:00:00+08:00");

  // S2-1: Full 7-field isolation (different bot_id, speaker_qq, status, memory_scope, or empty about_qq subjects NEVER cluster!)
  const isoPool = [
    mkMem(1, "平时喜欢喝手冲咖啡", { bot_id: "10000001" }),
    mkMem(2, "平时喜欢喝手冲咖啡", { bot_id: "10000002" }), // different bot account!
    mkMem(3, "平时喜欢喝手冲咖啡", { speaker_qq: "10000088" }), // third-party speaker!
    mkMem(4, "平时喜欢喝手冲咖啡", { status: "joke" }), // joke vs fact!
    mkMem(5, "平时喜欢喝手冲咖啡", { memory_scope: "group" }), // group vs personal!
    mkMem(6, "群里周末聚餐", { about_qq: "", subject: "A组" }),
    mkMem(7, "群里周末聚餐", { about_qq: "", subject: "B组" }), // different subject when about_qq empty!
    mkMem(8, "平时喜欢喝手冲咖啡", { tier: 0 }), // permanent T0 protected!
    mkMem(9, "平时喜欢喝手冲咖啡", { source: "manual" }), // manual protected!
    mkMem(10, "平时喜欢喝手冲咖啡", { revocation_fence: 1 }), // fenced protected!
  ];
  const isoRes = selectVectorlessWeeklyAuditCandidates(isoPool, { nowMs, includeLexicalNear: false });
  assert.equal(isoRes.clusters.length, 0, "distinct 7-field buckets and protected rows must never cluster");
  assert.equal(isoRes.unembeddedItems.length, 0, "must never dump unembedded rows blindly");

  // S2-2: Negation/prefix substring traps & anti-transitivity (A~B, B~C must NOT chain A & C into one cluster!)
  const trapPool = [
    mkMem(20, "喜欢喝拿铁咖啡"),
    mkMem(21, "以前喜欢喝拿铁咖啡"),
    mkMem(22, "不喜欢喝拿铁咖啡"),
    // Transitivity test: A shares clause X with B; B shares clause Y with C; A & C share NOTHING!
    mkMem(30, "常驻上海。平时骑公路车"),
    mkMem(31, "平时骑公路车。养了一只橘猫"),
    mkMem(32, "养了一只橘猫。周末爱去爬山"),
  ];
  const trapRes = selectVectorlessWeeklyAuditCandidates(trapPool, { nowMs, includeLexicalNear: false });
  // None of 20/21/22 may structurally cluster!
  const allClusterIds = trapRes.clusters.map(c => c.items.map(x => x.id));
  for (const ids of allClusterIds) {
    assert.equal(ids.includes(20) && ids.includes(22), false, "affirmative vs negation must never cluster structurally");
    assert.equal(ids.includes(20) && ids.includes(21), false, "current vs past substring must never cluster structurally");
    assert.equal(ids.includes(30) && ids.includes(32), false, "transitive non-overlapping A and C must not chain into one cluster");
  }
  // Yet genuine shared-clause pairs (30,31) and (31,32) ARE each captured cleanly!
  assert.ok(allClusterIds.some(ids => ids.length === 2 && ids.includes(30) && ids.includes(31)));
  assert.ok(allClusterIds.some(ids => ids.length === 2 && ids.includes(31) && ids.includes(32)));

  // S2-3: bucketDigest skips unchanged bucket and re-evaluates when ANY audit/v5 field changes (even with same content!)
  const dupPool = [
    mkMem(40, "最近在折腾显卡散热方案"),
    mkMem(41, "最近在折腾显卡散热方案"),
    mkMem(42, "..."), // placeholder junk
  ];
  const firstRun = selectVectorlessWeeklyAuditCandidates(dupPool, { nowMs, policyVersion: "p1" });
  assert.equal(firstRun.junkItems.length, 1);
  assert.equal(firstRun.clusters.length, 1);
  assert.equal(firstRun.clusters[0].matchKind, "exact_duplicate");

  // Re-run with identical previousBucketDigests -> unchanged bucket is skipped cleanly!
  const secondRun = selectVectorlessWeeklyAuditCandidates(dupPool, {
    nowMs,
    policyVersion: "p1",
    previousBucketDigests: firstRun.bucketDigests,
  });
  assert.equal(secondRun.skippedUnchangedBuckets, 1);
  assert.equal(secondRun.clusters.length, 0);

  // Mutate ONLY importance or source_version (content identical!) -> digest changes -> bucket re-evaluated!
  const mutatedPool = [
    mkMem(40, "最近在折腾显卡散热方案", { source_version: 2 }),
    mkMem(41, "最近在折腾显卡散热方案"),
  ];
  const bKey = vectorlessBucketKey(mutatedPool[0]);
  assert.notEqual(
    computeBucketDigest(bKey, mutatedPool, { policyVersion: "p1", nowMs }),
    firstRun.bucketDigests[bKey],
  );
  const thirdRun = selectVectorlessWeeklyAuditCandidates(mutatedPool, {
    nowMs,
    policyVersion: "p1",
    previousBucketDigests: firstRun.bucketDigests,
  });
  assert.equal(thirdRun.skippedUnchangedBuckets, 0);
  assert.equal(thirdRun.clusters.length, 1);

  // S2-4: Full-pool bidirectional comparison against legacy vector selector
  const vA = new Float32Array([1, 0, 0, 0]);
  const vB = new Float32Array([0.99, 0.14, 0, 0]); // cosine ~0.99 -> vector clusters these even though different facts!
  const vC = new Float32Array([0, 1, 0, 0]);
  const shadowPool = [
    mkMem(50, "周五考流体力学", { embeddingVec: vA }),
    mkMem(51, "周五考流体力学", { embeddingVec: vA }), // exact dup (committable)
    mkMem(52, "周五考流体力学。周六考传热学", { embeddingVec: vB }), // subset/shared clause (committable merge)
    mkMem(53, "喜欢打篮球和游泳", { embeddingVec: vA }),
    mkMem(54, "平时爱看NBA比赛", { embeddingVec: vB }), // vector-only semantic cluster (NOT committable by applyAuditBatch!)
    mkMem(55, "placeholder", { embeddingVec: null }), // junk (committable)
    mkMem(56, "没有向量的普通独立记录", { embeddingVec: null }), // old selector dumps into unembeddedItems!
    mkMem(57, "另一条没有向量的独立记录", { embeddingVec: null }),
    mkMem(58, "完全不同的独条记录", { embeddingVec: vC }),
  ];
  const cmp = compareVectorVsVectorlessCandidates(shadowPool, {
    vectorSelectorFn: selectWeeklyAuditCandidates,
    packBatchesFn: packAuditBatches,
    vectorlessOpts: { nowMs },
  });
  assert.equal(cmp.algoVersion, VECTORLESS_ALGO_VERSION);
  assert.equal(cmp.commitCoverageComplete, true, "vectorless MUST capture 100% of committable candidates");
  assert.deepEqual(cmp.missedCommitEligibleIds, []);
  assert.equal(cmp.vectorUnembeddedDumpCount, 2, "legacy selector dumped 2 unembedded rows");
  assert.ok(cmp.vectorOnlyIds.includes(56) && cmp.vectorOnlyIds.includes(57), "vectorless avoids blind unembedded dumps");
});

test("Step 3 S3-1..S3-3: unified fact auditor separates approve/reject/unknown, binds evidenceDigest, and keeps single write authority in shadow_compare", async () => {
  // Policy resolver cleanly separates mode & requirement
  const cloudCfg = resolveAuditConfig({ memoryAuditMode: "cloud", memoryAuditRequired: true }, {});
  assert.equal(cloudCfg.mode, "cloud");
  assert.equal(cloudCfg.auditRequired, true);

  // S3-1: Cloud mode fails closed to 'unknown' on missing IDs, duplicate IDs, malformed JSON, or invalid verdict
  const cloudAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async (prompt, { kind }) => {
      if (kind === "audit:write") {
        // Deliberately omit c2, duplicate c3, approve c1, reject c4
        return JSON.stringify({
          decisions: [
            { id: "c1", decision: "approve", reason: "原文明确提及" },
            { id: "c3", decision: "approve", reason: "第一次" },
            { id: "c3", decision: "reject", reason: "重复冲突应降级unknown" },
            { id: "c4", decision: "reject", reason: "丢了否定词" },
          ],
        });
      }
      if (kind === "audit:revise") {
        return JSON.stringify({ decision: "reject", reason: "取消的是聚餐不是考试" });
      }
      return "not valid json at all";
    },
  });

  const wRes = await cloudAuditor.auditWriteFacts({
    botId: "10000001",
    scope: "group:123456",
    speakerQQ: "10000009",
    aboutQQ: "10000009",
    speakerName: "V",
    utterance: "我周三考流体力学，不过我不爱喝咖啡",
    claims: [
      "周三考流体力学",
      "漏掉返回值的候选",
      "重复ID冲突的候选",
      "爱喝咖啡",
    ],
  });
  assert.equal(wRes.backend, "cloud");
  assert.equal(wRes.decisions[0].decision, "approve");
  assert.equal(wRes.decisions[1].decision, "unknown", "missing candidate ID must NEVER approve");
  assert.equal(wRes.decisions[2].decision, "unknown", "duplicate candidate ID must fail closed to unknown");
  assert.equal(wRes.decisions[3].decision, "reject");

  // S3-2: Evidence digest re-check rejects mutated evidence even on an 'approve' decision!
  const exactDigest = computeWriteEvidenceDigest({
    botId: "10000001",
    scope: "group:123456",
    speakerQQ: "10000009",
    aboutQQ: "10000009",
    utterance: "我周三考流体力学，不过我不爱喝咖啡",
    claim: "周三考流体力学",
    candidateId: "c1",
  });
  const mutatedDigest = computeWriteEvidenceDigest({
    botId: "10000001",
    scope: "group:123456",
    speakerQQ: "10000009",
    aboutQQ: "10000009",
    utterance: "我周三考流体力学（已撤回修订）",
    claim: "周三考流体力学",
    candidateId: "c1",
  });
  assert.equal(verifyDecisionMatchesLiveEvidence(wRes.decisions[0], exactDigest), true);
  assert.equal(verifyDecisionMatchesLiveEvidence(wRes.decisions[0], mutatedDigest), false);
  assert.equal(verifyDecisionMatchesLiveEvidence(wRes.decisions[3], exactDigest), false);

  // S3-2: Revision binds all 4 (oldFact + utterance + newFact + op)
  const rRes = await cloudAuditor.auditRevision({
    botId: "10000001",
    scope: "group:123456",
    targetId: 99,
    op: "outdated",
    utterance: "下周三的聚餐取消了",
    oldFact: "下周三参加考试",
    newFact: "",
  });
  assert.equal(rRes.decision.decision, "reject");
  const revDigest = computeRevisionEvidenceDigest({
    botId: "10000001",
    scope: "group:123456",
    targetId: 99,
    op: "outdated",
    utterance: "下周三的聚餐取消了",
    oldFact: "下周三参加考试",
    newFact: "",
  });
  assert.equal(rRes.decision.evidenceDigest, revDigest);

  // Malformed cloud wiki reply fails closed to unknown (never approve!)
  const wikiBad = await cloudAuditor.auditWikiCard({
    botId: "10000001",
    room: "group:123456",
    userId: "10000009",
    cardText: "TA喜欢折腾显卡。",
    sourceFacts: ["平时喜欢折腾显卡"],
    sourceIds: [1],
    subjectLabel: "V",
  });
  assert.equal(wikiBad.ok, false);
  assert.equal(wikiBad.decision.decision, "unknown");
  assert.equal(
    wikiBad.decision.evidenceDigest,
    computeWikiEvidenceDigest({
      botId: "10000001",
      room: "group:123456",
      userId: "10000009",
      cardText: "TA喜欢折腾显卡。",
      sourceFacts: ["平时喜欢折腾显卡"],
      sourceIds: [1],
      subjectLabel: "V",
    }),
  );

  // S3-3: shadow_compare keeps STRICT single write authority on local 4B while independently tallying disagreements
  const shadowAuditor = createFactAuditor({
    mode: "shadow_compare",
    localWriteFn: async () => [1], // local approves c1, rejects c2
    localWikiFn: async () => true,
    localRevisionFn: async () => false,
    cloudAuditFn: async (_prompt, { kind }) => {
      if (kind === "audit:write") {
        // Cloud disagrees on both: rejects c1, approves c2
        return JSON.stringify({
          decisions: [
            { id: "c1", decision: "reject", reason: "shadow disagree 1" },
            { id: "c2", decision: "approve", reason: "shadow disagree 2" },
          ],
        });
      }
      if (kind === "audit:wiki") return JSON.stringify({ decision: "approve", reason: "grounded" });
      return JSON.stringify({ decision: "approve", reason: "shadow false positive" });
    },
  });

  const sw = await shadowAuditor.auditWriteFacts({
    utterance: "原文",
    claims: ["事实1", "事实2"],
  });
  // Authoritative decisions MUST come 100% from local!
  assert.equal(sw.backend, "local");
  assert.equal(sw.decisions[0].decision, "approve");
  assert.equal(sw.decisions[1].decision, "reject");
  assert.equal(sw.shadowComparison.localApproveCloudReject, 1);
  assert.equal(sw.shadowComparison.localRejectCloudApprove, 1);

  const swiki = await shadowAuditor.auditWikiCard({ cardText: "TA...", sourceFacts: ["事实1"] });
  assert.equal(swiki.decision.decision, "approve");
  assert.equal(swiki.shadowComparison.bothApprove, 1);

  const srev = await shadowAuditor.auditRevision({ targetId: 10, op: "update", utterance: "改期", oldFact: "旧", newFact: "新" });
  assert.equal(srev.decision.decision, "reject", "cloud approve in shadow_compare must NEVER override local reject");
  assert.equal(srev.shadowComparison.localRejectCloudApprove, 1);

  const m = shadowAuditor.getMetrics();
  assert.equal(m.localCalls, 3);
  assert.equal(m.cloudCalls, 3);
  assert.ok(m.cloudEstimatedTokens > 0);
  assert.equal(m.shadowTotals.bothApprove, 1);
  assert.equal(m.shadowTotals.localApproveCloudReject, 1);
  assert.equal(m.shadowTotals.localRejectCloudApprove, 2);
});

// ============================================================================
// Codex Round 15 Full Acceptance Matrix: Step 2 (S2-T01 .. S2-T09 + S2-5)
// ============================================================================

test("Step 2 S2-T01..S2-T08: cross-day skip, overlapping batch dedup, pending truncation, 4-level directional comparator, and large-bucket inverted index", async (t) => {
  const day0 = Date.parse("2027-01-02T07:00:00+08:00");
  const day1 = day0 + 86_400_000;
  const day7 = day0 + 7 * 86_400_000;

  // S2-T02: Cross-day and cross-week skip + automatic recheck when nextRecheckAt arrives
  const staticPool = [
    mkMem(100, "平时喜欢折腾机械键盘"),
    mkMem(101, "周末经常去江边跑步"),
  ];
  const runDay0 = selectVectorlessWeeklyAuditCandidates(staticPool, { nowMs: day0, policyVersion: "p1" });
  assert.equal(Object.keys(runDay0.completedBucketDigests).length, 1);
  const runDay1 = selectVectorlessWeeklyAuditCandidates(staticPool, {
    nowMs: day1,
    policyVersion: "p1",
    previousBucketDigests: runDay0.completedBucketDigests,
  });
  const runDay7 = selectVectorlessWeeklyAuditCandidates(staticPool, {
    nowMs: day7,
    policyVersion: "p1",
    previousBucketDigests: runDay0.completedBucketDigests,
  });
  assert.equal(runDay1.skippedUnchangedBuckets, 1, "S2-T02: unchanged bucket MUST skip next day");
  assert.equal(runDay7.skippedUnchangedBuckets, 1, "S2-T02: unchanged bucket MUST skip next week");

  // Bucket with an active event schedules nextRecheckAt and re-evaluates automatically after expiry!
  const eventStart = day0 + 2 * 86_400_000;
  const evPool = [
    mkMem(102, "下周一要去参加学术会议", { event_start_at: eventStart, event_status: "planned" }),
    mkMem(103, "平时喜欢喝冷萃咖啡"),
  ];
  const evBKey = vectorlessBucketKey(evPool[0]);
  const evState0 = computeBucketState(evBKey, evPool, { nowMs: day0, policyVersion: "p1" });
  assert.ok(evState0.nextRecheckAt > day0, "active event bucket must schedule nextRecheckAt");
  const evBeforeExpiry = selectVectorlessWeeklyAuditCandidates(evPool, {
    nowMs: day1,
    policyVersion: "p1",
    previousBucketDigests: { [evBKey]: evState0 },
  });
  assert.equal(evBeforeExpiry.skippedUnchangedBuckets, 1, "before nextRecheckAt unchanged bucket skips");
  const evAfterExpiry = selectVectorlessWeeklyAuditCandidates(evPool, {
    nowMs: evState0.nextRecheckAt + 1000,
    policyVersion: "p1",
    previousBucketDigests: { [evBKey]: evState0 },
  });
  assert.equal(evAfterExpiry.skippedUnchangedBuckets, 0, "after nextRecheckAt bucket MUST re-evaluate");

  // S2-T03: source_version change with identical content invalidates digest
  const v2Pool = [
    mkMem(100, "平时喜欢折腾机械键盘", { source_version: 2 }),
    mkMem(101, "周末经常去江边跑步"),
  ];
  const runMut = selectVectorlessWeeklyAuditCandidates(v2Pool, {
    nowMs: day1,
    policyVersion: "p1",
    previousBucketDigests: runDay0.completedBucketDigests,
  });
  assert.equal(runMut.skippedUnchangedBuckets, 0, "S2-T03: source_version change MUST force re-evaluation");

  // S2-T04: Overlapping clusters [1:A, 2:A, 3:A。B] deduplicate to 1 review group with zero duplicate IDs!
  const overlapPool = [
    mkMem(1, "平时喜欢喝手冲咖啡"),
    mkMem(2, "平时喜欢喝手冲咖啡"),
    mkMem(3, "平时喜欢喝手冲咖啡。周末常去图书馆自习"),
  ];
  const overlapSel = selectVectorlessWeeklyAuditCandidates(overlapPool, { nowMs: day0, includeLexicalNear: false });
  assert.equal(overlapSel.reviewGroups.length, 1, "S2-T04: overlapping clusters merge into 1 deduplicated review group");
  assert.deepEqual(overlapSel.reviewGroups[0].items.map(r => r.id), [1, 2, 3]);
  const overlapBatches = packVectorlessAuditBatches(overlapSel, 60);
  assert.equal(overlapBatches.length, 1);
  assert.deepEqual(overlapBatches[0].items.map(r => r.id), [1, 2, 3], "S2-T04: each memory ID emitted at most once");
  assert.ok(overlapBatches[0].relations.some(r => r.a === 1 && r.b === 2 && r.kind === "exact_duplicate"));
  assert.ok(overlapBatches[0].relations.some(r => r.a === 1 && r.b === 3 && r.kind === "clause_subset" && r.subsetId === 1 && r.supersetId === 3));
  assert.ok(overlapBatches[0].relations.some(r => r.a === 2 && r.b === 3 && r.kind === "clause_subset" && r.subsetId === 2 && r.supersetId === 3));

  // Chain [30: X。Y, 31: Y。Z, 32: Z。W]: deduplicated prompt has each ID once, yet 30<->32 has NO direct relation!
  const chainPool = [
    mkMem(30, "常驻上海工作。平时骑公路车"),
    mkMem(31, "平时骑公路车。养了一只橘猫"),
    mkMem(32, "养了一只橘猫。周末爱去爬山"),
  ];
  const chainSel = selectVectorlessWeeklyAuditCandidates(chainPool, { nowMs: day0, includeLexicalNear: false });
  const chainBatches = packVectorlessAuditBatches(chainSel, 60);
  assert.equal(chainBatches.length, 1);
  assert.deepEqual(chainBatches[0].items.map(r => r.id), [30, 31, 32]);
  assert.equal(hasDirectAuditRelation(chainBatches[0], 30, 31), true);
  assert.equal(hasDirectAuditRelation(chainBatches[0], 31, 32), true);
  assert.equal(hasDirectAuditRelation(chainBatches[0], 30, 32), false, "S2-T04: merged group must NOT create false transitive relation");

  // S2-T05: Shared whole clause without strict inclusion never produces supersede_dup
  const sharedOnlyPool = [
    mkMem(40, "平时喜欢喝拿铁。周末经常打网球"),
    mkMem(41, "平时喜欢喝拿铁。周日爱去电影院"),
  ];
  const sharedSel = selectVectorlessWeeklyAuditCandidates(sharedOnlyPool, { nowMs: day0, includeLexicalNear: false });
  assert.equal(sharedSel.clusters.length, 1);
  assert.equal(sharedSel.clusters[0].matchKind, "shared_clause");
  const sharedOps = extractCandidatePairsAndEligibleOps(sharedSel, { requireDirectRelation: true });
  assert.equal([...sharedOps.ops.values()].some(o => o.op === "supersede_dup"), false, "S2-T05: shared_clause without strict equality must never authorize dup deletion");

  // S2-T06: > maxClusters truncation NEVER marks truncated buckets as completed!
  const manyBuckets = [];
  for (let b = 0; b < 4; b++) {
    manyBuckets.push(
      mkMem(200 + b * 2, `第${b}组完全重复的事实条目内容`, { about_qq: String(400000 + b), speaker_qq: String(400000 + b) }),
      mkMem(201 + b * 2, `第${b}组完全重复的事实条目内容`, { about_qq: String(400000 + b), speaker_qq: String(400000 + b) }),
    );
  }
  const truncRun1 = selectVectorlessWeeklyAuditCandidates(manyBuckets, { nowMs: day0, maxClusters: 2, includeLexicalNear: false });
  assert.equal(truncRun1.clusters.length, 2);
  assert.equal(truncRun1.truncatedClusterCount, 2);
  assert.equal(truncRun1.pendingBuckets.length, 2, "S2-T06: truncated buckets MUST be listed in pendingBuckets");
  for (const pb of truncRun1.pendingBuckets) {
    assert.equal(pb in truncRun1.completedBucketDigests, false, "S2-T06: pending bucket must NEVER enter completedBucketDigests");
  }
  // Passing completedBucketDigests to next run still evaluates all pending buckets
  const truncRun2 = selectVectorlessWeeklyAuditCandidates(manyBuckets, {
    nowMs: day0,
    maxClusters: 4,
    includeLexicalNear: false,
    previousBucketDigests: truncRun1.completedBucketDigests,
  });
  assert.equal(truncRun2.clusters.length, 4, "S2-T06: un-committed & truncated buckets are NOT permanently skipped");

  // S2-T07: Same candidate ID set {501,502,503,504} but different valid directed operations caught by 4-level comparator!
  const dirPool = [
    mkMem(501, "周三下午考流体力学", { said_at: day0 - 4000, importance: 3 }),
    mkMem(502, "周三下午考流体力学", { said_at: day0 - 3000, importance: 4 }), // valid dup 501->502
    mkMem(503, "周四上午交课程报告", { said_at: day0 - 2000, importance: 3 }),
    mkMem(504, "周四上午交课程报告", { said_at: day0 - 1000, importance: 4 }), // valid dup 503->504
  ];
  // Construct synthetic vector selector returning SAME 4 IDs but clustered as (501,502,503,504) with extra cross-pair
  // plus test opposite case where vector selector has (501,502) & (503,504) while vectorless has maxClusters=1!
  const dirCmp = compareVectorVsVectorlessCandidates(dirPool, {
    vectorSelectorFn: (pool) => ({
      junkItems: [],
      unembeddedItems: [],
      clusters: [
        { maxSim: 1, items: [pool[0], pool[1]] },
        { maxSim: 1, items: [pool[2], pool[3]] },
      ],
    }),
    vectorlessOpts: { nowMs: day0, maxClusters: 1, includeLexicalNear: false },
    actualCommittedOps: [{ op: "supersede_dup", fromId: 501, keepId: 502 }, { op: "supersede_dup", fromId: 503, keepId: 504 }],
  });
  assert.equal(dirCmp.eligibleOperationCoverage.complete, false, "S2-T07: missing directed op 503->504 MUST fail eligibleOperationCoverage");
  assert.ok(dirCmp.eligibleOperationCoverage.missedOps.includes("supersede_dup:503->504"));
  assert.equal(dirCmp.actualCommittedOperationCoverage.evaluated, true);
  assert.equal(dirCmp.actualCommittedOperationCoverage.complete, false);
  assert.ok(dirCmp.actualCommittedOperationCoverage.missedCommittedOps.includes("supersede_dup:503->504"));

  // Also test exact same ID set {501,502,503,504} in BOTH selectors but mismatched pair/direction!
  const mismatchPairCmp = compareVectorVsVectorlessCandidates(dirPool, {
    vectorSelectorFn: (pool) => ({
      junkItems: [],
      unembeddedItems: [],
      // Legacy merges 501<->502 and 503<->504 (all 4 IDs)
      clusters: [{ maxSim: 1, items: [pool[0], pool[1], pool[2], pool[3]] }],
    }),
    vectorlessOpts: { nowMs: day0, includeLexicalNear: false },
  });
  assert.equal(mismatchPairCmp.candidateIdCoverage.complete, true);
  assert.equal(mismatchPairCmp.candidatePairCoverage.complete, false, "S2-T07: pair mismatch caught even when ID sets are identical");
  assert.equal(mismatchPairCmp.eligibleOperationCoverage.complete, true, "legitimate directed ops 501->502 & 503->504 are both covered");

  // S2-T08: Large single bucket (300 memories) runs fast via token inverted index with bounded outputs
  const bigBucket = [];
  for (let i = 0; i < 300; i++) {
    bigBucket.push(mkMem(1000 + i, `第${i}条关于项目架构模块${i % 45}性能调优和数据库索引优化的独立记录`));
  }
  const t0 = performance.now();
  const bigRes = selectVectorlessWeeklyAuditCandidates(bigBucket, {
    nowMs: day0,
    includeLexicalNear: true,
    maxLexicalClusters: 12,
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 1500, `S2-T08: 300-item single bucket must stay fast (took ${elapsedMs.toFixed(1)}ms)`);
  assert.ok(bigRes.lexicalClusterCount <= 12, "S2-T08: lexical clusters strictly capped");
  const bigBatches = packVectorlessAuditBatches(bigRes, 60);
  const seenBigIds = new Set();
  for (const b of bigBatches) {
    assert.ok(b.items.length <= 60);
    for (const r of b.items) {
      assert.equal(seenBigIds.has(r.id), false, "S2-T08: no duplicate ID across packed batches");
      seenBigIds.add(r.id);
    }
  }
});

test("Step 2 & Step 3 SQLite integration: S2-T01/S2-T09/S2-5 and S3-T05/S3-T06/S3-T07/S3-T10", async (t) => {
  await isolate(t);
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const mem = await import("../shared/memory.mjs");
  const { distillChatKey, compilePersonWikiCards } = await import("../shared/memory-distiller.mjs");
  const { drainPendingInlineMemories } = await import("../shared/outbound.mjs");

  await t.test("Step 2 S2-T01, S2-T09 & S2-5: real SQLite listWeeklyAuditSnapshot, vectorless weekly audit without BGE, and memoryEmbeddingSyncEnabled gate", async () => {
  const room = "group:123456";
  const userA = "10000009";
  const ownerId = peer;

  const cfg0 = loadConfig();
  saveConfig({
    ...cfg0,
    botQQ: bot,
    ownerQQ: ownerId,
    allowedGroups: ["123456", "830277197"],
    memoryEmbeddingSyncEnabled: false,
    weeklyAuditCandidateMode: "vectorless",
  });

  // S2-5: With memoryEmbeddingSyncEnabled: false, syncPendingMemoryEmbeddings & embedMemoryRowById skip without loading BGE!
  const syncSkipped = await mem.syncPendingMemoryEmbeddings(10);
  assert.equal(syncSkipped.ok, true);
  assert.equal(syncSkipped.skipped, true);
  assert.equal(syncSkipped.reason, "embedding_sync_disabled");

  const logId = mem.appendChatLog({ chatKey: room, senderId: userA, senderName: "阿明", botId: bot, text: "下周三考流体力学" });
  const m1 = mem.saveMemory({
    scope: room,
    subject: "阿明",
    content: "下周三考流体力学",
    tier: 2,
    importance: 4,
    aboutQQ: userA,
    aboutName: "阿明",
    speakerQQ: userA,
    source: "self-distill",
    eventStartAt: Date.parse("2027-01-10T00:00:00+08:00"),
    eventStatus: "planned",
    cueLabel: "流体力学考试",
    sourceRefs: [{ logId, role: "primary", speakerId: userA }],
  });
  const m2 = mem.saveMemory({
    scope: room,
    subject: "阿明",
    content: "平时最爱喝无糖冰美式咖啡",
    tier: 2,
    importance: 3,
    aboutQQ: userA,
    aboutName: "阿明",
    speakerQQ: userA,
    source: "self-distill",
  });
  const embSingleSkipped = await mem.embedMemoryRowById(m2.id);
  assert.equal(embSingleSkipped, false, "S2-5: embedMemoryRowById skips when memoryEmbeddingSyncEnabled is false");

  // Seed a fake stale embedding on m2, then edit content -> stale embedding MUST still be cleared!
  const db = mem.getDb();
  db.prepare("UPDATE memories SET embedding=?, embedding_model='legacy-bge', embedding_dim=2 WHERE id=?").run(
    Buffer.from(new Float32Array([0.5, 0.5]).buffer),
    m2.id,
  );
  mem.updateMemoryContent(m2.id, "平时最爱喝冰拿铁咖啡");
  const afterEdit = db.prepare("SELECT embedding, embedding_model, embedding_dim, source_version FROM memories WHERE id=?").get(m2.id);
  assert.equal(afterEdit.embedding, null, "S2-5: content edit MUST clear stale embedding even when sync is disabled");
  assert.equal(afterEdit.embedding_model, "");
  assert.equal(afterEdit.embedding_dim, 0);
  assert.equal(afterEdit.source_version, 2);

  // S2-T01: Real SQLite listWeeklyAuditSnapshot returns COMPLETE bot_id, lifecycle, and provenance fields!
  const snap = mem.listWeeklyAuditSnapshot({ botId: bot, includeEmbeddings: false });
  const row1 = snap.find(r => r.id === m1.id);
  assert.ok(row1, "S2-T01: saved row present in listWeeklyAuditSnapshot");
  assert.equal(row1.bot_id, bot);
  assert.equal(row1.event_start_at, Date.parse("2027-01-10T00:00:00+08:00"));
  assert.equal(row1.event_status, "planned");
  assert.equal(row1.source_log_id, logId);
  assert.equal(row1.source_version, 1);
  assert.equal(row1.cue_label, "流体力学考试");
  assert.equal(row1.revocation_fence, 0);
  assert.equal(row1.embeddingVec, null);

  // S2-T09: Seed >= 20 memories including an exact duplicate pair; run real createWeeklyMemoryAuditor in vectorless mode!
  const baseTs = Date.now() - 60_000;
  for (let i = 0; i < 20; i++) {
    db.prepare(`
      INSERT INTO memories (
        bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
        tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
      ) VALUES (?, ?, '阿明', ?, ?, 3, ?, 0, 2, ?, '阿明', 'self-distill', 'fact', ?, ?, '', 1)
    `).run(bot, room, `独立测试记忆条目编号${i}的完整内容`, baseTs + i * 100, baseTs + i * 100, userA, userA, baseTs + i * 100);
  }
  const dupOld = Number(db.prepare(`
    INSERT INTO memories (
      bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
      tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
    ) VALUES (?, ?, '阿明', '周末喜欢去海边看日落', ?, 3, ?, 0, 2, ?, '阿明', 'self-distill', 'fact', ?, ?, '', 1)
  `).run(bot, room, baseTs + 5000, baseTs + 5000, userA, userA, baseTs + 5000).lastInsertRowid);
  const dupNew = Number(db.prepare(`
    INSERT INTO memories (
      bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
      tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
    ) VALUES (?, ?, '阿明', '周末喜欢去海边看日落', ?, 4, ?, 0, 2, ?, '阿明', 'self-distill', 'fact', ?, ?, '', 1)
  `).run(bot, room, baseTs + 6000, baseTs + 6000, userA, userA, baseTs + 6000).lastInsertRowid);

  const logs = [];
  let promptCalls = 0;
  const auditor = createWeeklyMemoryAuditor({
    isAcpBackend: () => true,
    getAcpClient: () => ({
      createSession: async () => "vl-sess-1",
      prompt: async () => {
        promptCalls += 1;
        return { text: JSON.stringify({ supersedeIds: [dupOld], updates: [], permanentSuggestions: [] }) };
      },
      closeSession: async () => {},
    }),
    cleanupOldConversation: async () => {},
    reports: {},
    log: (...args) => logs.push(args.join(" ")),
  });

  const liveCfg = loadConfig();
  const auditRes = await auditor.runAuditNow({ ...liveCfg, dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "vl-week-1", automatic: false });
  assert.equal(auditRes.ok, true);
  assert.equal(auditRes.candidateMode, "vectorless");
  assert.equal(promptCalls, 1);
  assert.equal(auditRes.superseded, 1, "S2-T09: vectorless audit deduplicated exact duplicate cleanly");
  assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(dupOld).obsolete, 1);
  assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(dupNew).obsolete, 0);

  // Second run immediately skips unchanged buckets (0 LLM calls!)
  const auditRes2 = await auditor.runAuditNow({ ...liveCfg, dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "vl-week-2", automatic: false });
  assert.equal(auditRes2.ok, true);
  assert.equal(auditRes2.candidates, 0, "S2-T09: persisted completedBucketDigests skips unchanged buckets on next week");
  assert.equal(promptCalls, 1);
  });

  await t.test("Step 3 S3-T05, S3-T06, S3-T07, S3-T10: real SQLite pre-commit live version verification, mid-audit forget/wiki drift rejection, and unified inline+distill dedup", async () => {
  const room = "group:830277197";
  const userA = "3063404488";
  const userB = "3063404456";
  const userC = "3063404457";
  const db = mem.getDb();

  // Seed initial memory for S3-T05 (revision with modify + revert to same text mid-audit!)
  const seedMem = mem.saveMemory({
    scope: room,
    subject: "阿明",
    content: "下周三考流体力学",
    tier: 2,
    importance: 4,
    aboutQQ: userA,
    aboutName: "阿明",
    speakerQQ: userA,
    source: "self-distill",
  });
  const l1 = mem.appendChatLog({ chatKey: room, senderId: userA, senderName: "阿明", botId: bot, text: "流体力学考试改到下周五了" });
  mem.appendChatLog({ chatKey: room, senderId: userB, senderName: "乙", botId: bot, text: "那正好可以多复习两天重点章节" });
  mem.appendChatLog({ chatKey: room, senderId: userC, senderName: "丙", botId: bot, text: "我也顺便整理一下实验报告资料" });

  // S3-T05: During async cloud revision audit, target memory is edited (v1->v2) AND reverted to exact original text (v2->v3)!
  const tamperRevisionAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async (_prompt, { kind }) => {
      if (kind === "audit:write") {
        return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
      }
      if (kind === "audit:revise") {
        // Edit and revert to EXACT SAME text directly in SQLite (simulating concurrent revision without bumping forgetVersion!)
        mem.updateMemoryContent(seedMem.id, "临时改成了别的内容", { maintenance: true });
        mem.updateMemoryContent(seedMem.id, "下周三考流体力学", { maintenance: true });
        return JSON.stringify({ decision: "approve", reason: "ok" });
      }
      return JSON.stringify({ decision: "reject" });
    },
  });
  const revRes = await distillChatKey(room, loadConfig(), {
    selfId: bot,
    force: true,
    afterLogId: l1 - 1,
    factAuditor: tamperRevisionAuditor,
    customDistillFn: async () => ({
      facts: [{
        op: "update",
        id: seedMem.id,
        speaker: userA,
        about_qq: userA,
        text: "流体力学考试改到下周五了",
        quote: "流体力学考试改到下周五了",
        status: "fact",
      }],
    }),
  });
  assert.equal(Number(revRes.updated || 0), 0, "S3-T05a: modified-and-reverted target MUST NOT be overwritten");
  const afterT05 = db.prepare("SELECT content, source_version FROM memories WHERE id=?").get(seedMem.id);
  assert.ok(afterT05.content.includes("下周三考流体力学"));
  assert.equal(afterT05.source_version, 3);

  // S3-T05b: Even if ONLY source_version increments in SQLite (bypassing content-only snapshot),
  // inner inSavepoint liveRevDigest check STILL blocks the overwrite!
  const silentVersionBumpAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async (_prompt, { kind }) => {
      if (kind === "audit:write") {
        return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
      }
      if (kind === "audit:revise") {
        db.prepare("UPDATE memories SET source_version = source_version + 1 WHERE id=?").run(seedMem.id);
        return JSON.stringify({ decision: "approve", reason: "ok" });
      }
      return JSON.stringify({ decision: "reject" });
    },
  });
  const revRes2 = await distillChatKey(room, loadConfig(), {
    selfId: bot,
    force: true,
    afterLogId: l1 - 1,
    factAuditor: silentVersionBumpAuditor,
    customDistillFn: async () => ({
      facts: [{
        op: "update",
        id: seedMem.id,
        speaker: userA,
        about_qq: userA,
        text: "流体力学考试改到下周五了",
        quote: "流体力学考试改到下周五了",
        status: "fact",
      }],
    }),
  });
  assert.equal(Number(revRes2.updated || 0), 0, "S3-T05b: inner liveRevDigest MUST reject source_version drift even with identical text");
  assert.ok(db.prepare("SELECT content FROM memories WHERE id=?").get(seedMem.id).content.includes("下周三考流体力学"));
  assert.equal(db.prepare("SELECT source_version FROM memories WHERE id=?").get(seedMem.id).source_version, 4);

  // S3-T06: Mid-audit forget/retract aborts commit completely!
  const l2 = mem.appendChatLog({ chatKey: room, senderId: userA, senderName: "阿明", botId: bot, text: "我平时最爱吃辣子鸡丁" });
  mem.appendChatLog({ chatKey: room, senderId: userB, senderName: "乙", botId: bot, text: "辣子鸡丁配米饭确实很下饭" });
  mem.appendChatLog({ chatKey: room, senderId: userC, senderName: "丙", botId: bot, text: "食堂二楼那家川菜馆味道不错" });
  const midForgetAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => {
      mem.forgetMemoriesByQuery("流体力学", userA);
      return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
    },
  });
  const forgetRes = await distillChatKey(room, loadConfig(), {
    selfId: bot,
    force: true,
    afterLogId: l2 - 1,
    factAuditor: midForgetAuditor,
    customDistillFn: async () => ({
      facts: [{
        op: "add",
        speaker: userA,
        about_qq: userA,
        text: "平时最爱吃辣子鸡丁",
        quote: "我平时最爱吃辣子鸡丁",
        status: "fact",
      }],
    }),
  });
  assert.equal(forgetRes.saved, 0);
  assert.equal(forgetRes.skipped, "forget_version_conflict", "S3-T06: forget mid-audit MUST abort batch");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%辣子鸡丁%' AND obsolete=0").get().n, 0);

  // S3-T07: Wiki compilation with source changing mid-audit MUST discard stale card!
  for (const txt of ["平时主写Rust后端服务", "喜欢收集机械键盘轴体", "周末经常骑公路车绕城"]) {
    mem.saveMemory({
      scope: room, subject: "阿明", content: txt, tier: 2, importance: 4,
      aboutQQ: userA, aboutName: "阿明", speakerQQ: userA, source: "self-distill",
    });
  }
  const midWikiDriftAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async (_prompt, { kind }) => {
      if (kind === "audit:wiki") {
        // Add a brand-new source fact mid-audit so person's wiki source set drifts!
        mem.saveMemory({
          scope: room, subject: "阿明", content: "最近开始学习吉他弹唱", tier: 2, importance: 4,
          aboutQQ: userA, aboutName: "阿明", speakerQQ: userA, source: "self-distill",
        });
        return JSON.stringify({ decision: "approve", reason: "ok" });
      }
      return JSON.stringify({ decision: "reject" });
    },
  });
  const wikiDriftRes = await compilePersonWikiCards(loadConfig(), {
    userId: userA,
    force: true,
    requireTA: true,
    factAuditor: midWikiDriftAuditor,
    customCompileFn: async () => "TA主写Rust后端服务，喜欢收集机械键盘轴体，周末经常骑公路车绕城。",
  });
  assert.equal(wikiDriftRes.compiled, 0, "S3-T07: Wiki source drift mid-audit MUST discard draft card");

  // S3-T10: Unified inline pending memory ("unknown" stays pending for retry -> approves on retry) + background distill on same utterance deduplicates cleanly!
  const l3 = mem.appendChatLog({ chatKey: room, senderId: userA, senderName: "阿明", botId: bot, text: "我平时最爱喝茉莉花茶，而且养了一只英短蓝猫" });
  mem.appendChatLog({ chatKey: room, senderId: userB, senderName: "乙", botId: bot, text: "英短蓝猫毛摸起来特别软乎" });
  mem.appendChatLog({ chatKey: room, senderId: userC, senderName: "丙", botId: bot, text: "茉莉花茶夏天冷泡也很好喝" });
  const qPending = mem.enqueuePendingInlineMemory({
    scope: room,
    subject: "阿明",
    aboutQQ: userA,
    aboutName: "阿明",
    speakerQQ: userA,
    content: "平时最爱喝茉莉花茶",
    evidenceText: "我平时最爱喝茉莉花茶，而且养了一只英短蓝猫",
    forgetVersion: mem.getForgetVersion(),
  });
  assert.equal(qPending.queued, true);

  // First drain returns unknown (transient cloud failure) -> row STAYS pending instead of being falsely rejected!
  const transientAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => ({ text: "", timedOut: true }),
  });
  const drain1 = await drainPendingInlineMemories({ factAuditor: transientAuditor, cfg: loadConfig() });
  assert.equal(drain1.saved, 0);
  assert.equal(drain1.rejected, 0);
  assert.equal(drain1.deferred, 1, "S3-T10: transient unknown keeps inline memory pending for retry");
  assert.equal(mem.listPendingInlineMemories({ botId: bot }).length, 1);

  // Second drain approves -> commits inline memory once!
  const approveAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => JSON.stringify({
      decisions: [
        { id: "c1", decision: "approve", reason: "ok" },
        { id: "c2", decision: "approve", reason: "ok" },
      ],
    }),
  });
  const drain2 = await drainPendingInlineMemories({ factAuditor: approveAuditor, cfg: loadConfig() });
  assert.equal(drain2.saved, 1);

  // Now background distill processes the SAME utterance extracting both the duplicate ("平时最爱喝茉莉花茶") + independent fact ("养了一只英短蓝猫")
  const distillSame = await distillChatKey(room, loadConfig(), {
    selfId: bot,
    force: true,
    afterLogId: l3 - 1,
    factAuditor: approveAuditor,
    customDistillFn: async () => ({
      facts: [
        { op: "add", speaker: userA, about_qq: userA, text: "平时最爱喝茉莉花茶", quote: "我平时最爱喝茉莉花茶", status: "fact" },
        { op: "add", speaker: userA, about_qq: userA, text: "养了一只英短蓝猫", quote: "养了一只英短蓝猫", status: "fact" },
      ],
    }),
  });
  assert.ok(distillSame.saved >= 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND content LIKE '%茉莉花茶%' AND obsolete=0").get(bot, room).n, 1, "S3-T10: inline + distill deduplicate identical fact cleanly");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND content LIKE '%英短蓝猫%' AND obsolete=0").get(bot, room).n, 1, "S3-T10: independent fact from same utterance is preserved intact");
  });

  // ============================================================================
  // Codex Round 16 Regression Matrix (SQLite Integration: R16-T01, T03..T11, T13)
  // ============================================================================
  await t.test("R16-T01, R16-T03, R16-T04, R16-T05: 61-item duplicate audit, concurrent bucket insert/version drift, and v5 checkpoint invalidation", async () => {
    const db = mem.getDb();
    const room61 = "group:830277201";
    const roomConc = "group:830277202";
    const roomMut = "group:830277203";
    const u61 = "3063405001";
    const uConc = "3063405002";
    const uMut = "3063405003";
    const cfgCur = loadConfig();
    saveConfig({
      ...cfgCur,
      botQQ: bot,
      ownerQQ: peer,
      allowedGroups: ["123456", "830277197", "830277201", "830277202", "830277203", "830277204", "830277205", "830277206"],
      memoryEmbeddingSyncEnabled: false,
      weeklyAuditCandidateMode: "vectorless",
    });

    // R16-T01 (real SQLite): 61 identical duplicates -> anchor-chunked across 2 batches -> ALL 60 old duplicates superseded!
    const base61 = Date.now() - 200_000;
    const ids61 = [];
    for (let i = 0; i < 61; i++) {
      const id = Number(db.prepare(`
        INSERT INTO memories (
          bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
          tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
        ) VALUES (?, ?, '小甲', '每周五晚上固定去游泳馆训练', ?, 3, ?, 0, 2, ?, '小甲', 'self-distill', 'fact', ?, ?, '', 1)
      `).run(bot, room61, base61 + i * 100, base61 + i * 100, u61, u61, base61 + i * 100).lastInsertRowid);
      ids61.push(id);
    }
    const anchorId61 = ids61[60]; // newest & highest id = canonical keeper
    let batchPrompts61 = 0;
    const aud61 = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => "r16-61-sess",
        prompt: async (_sid, promptText) => {
          batchPrompts61 += 1;
          const seen = [...promptText.matchAll(/#(\d+)\s+\[group:830277201\]/g)].map(m => Number(m[1]));
          const toDrop = seen.filter(id => id !== anchorId61);
          return { text: JSON.stringify({ supersedeIds: toDrop, updates: [], permanentSuggestions: [] }) };
        },
        closeSession: async () => {},
      }),
      cleanupOldConversation: async () => {},
      reports: {},
      log: () => {},
    });
    const res61 = await aud61.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "r16-61-w1", automatic: false });
    assert.equal(res61.ok, true);
    assert.equal(res61.superseded, 60, "R16-T01: ALL 60 older duplicates in 61-item group MUST be superseded across chunks");
    assert.ok(batchPrompts61 >= 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND obsolete=0").get(bot, room61).n, 1);
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(anchorId61).obsolete, 0);

    // R16-T03: Concurrent insertion in same bucket during audit -> bucket MUST NOT be marked completed!
    const baseConc = Date.now() - 150_000;
    for (let i = 0; i < 20; i++) {
      db.prepare(`
        INSERT INTO memories (
          bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
          tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
        ) VALUES (?, ?, '小乙', '平时习惯晚上十一点前睡觉', ?, 3, ?, 0, 2, ?, '小乙', 'self-distill', 'fact', ?, ?, '', 1)
      `).run(bot, roomConc, baseConc + i * 100, baseConc + i * 100, uConc, uConc, baseConc + i * 100);
    }
    let insertedConcurrent = false;
    let concCalls = 0;
    const audConc = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => "r16-conc-sess",
        prompt: async () => {
          concCalls += 1;
          if (!insertedConcurrent) {
            insertedConcurrent = true;
            // Insert 21st duplicate row into the EXACT same bucket BEFORE model returns!
            db.prepare(`
              INSERT INTO memories (
                bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
                tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
              ) VALUES (?, ?, '小乙', '平时习惯晚上十一点前睡觉', ?, 3, ?, 0, 2, ?, '小乙', 'self-distill', 'fact', ?, ?, '', 1)
            `).run(bot, roomConc, baseConc + 9999, baseConc + 9999, uConc, uConc, baseConc + 9999);
          }
          return { text: JSON.stringify({ supersedeIds: [], updates: [], permanentSuggestions: [] }) };
        },
        closeSession: async () => {},
      }),
      cleanupOldConversation: async () => {},
      reports: {},
      log: () => {},
    });
    const concRun1 = await audConc.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "r16-conc-1", automatic: false });
    assert.equal(concRun1.ok, true);
    assert.equal(concCalls, 1);
    // Round 2 MUST still find the bucket pending (including the 21st concurrently inserted record)!
    const concRun2 = await audConc.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "r16-conc-2", automatic: false });
    assert.equal(concRun2.ok, true);
    assert.equal(concCalls, 2, "R16-T03: concurrent insertion during audit MUST prevent bucket completion so next round sees new row");
    assert.ok(concRun2.candidates >= 21);

    // R16-T04: Unreviewed row in same bucket changes source_version mid-audit -> bucket MUST NOT be marked completed!
    const baseMut = Date.now() - 120_000;
    const unreviewedId = Number(db.prepare(`
      INSERT INTO memories (
        bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
        tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
      ) VALUES (?, ?, '小丙', '平时自己烘焙浅烘耶加雪菲豆子', ?, 3, ?, 0, 2, ?, '小丙', 'self-distill', 'fact', ?, ?, '', 1)
    `).run(bot, roomMut, baseMut, baseMut, uMut, uMut, baseMut).lastInsertRowid);
    for (let i = 0; i < 2; i++) {
      db.prepare(`
        INSERT INTO memories (
          bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
          tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
        ) VALUES (?, ?, '小丙', '每周末都会去公园慢跑五公里', ?, 3, ?, 0, 2, ?, '小丙', 'self-distill', 'fact', ?, ?, '', 1)
      `).run(bot, roomMut, baseMut + 100 + i * 100, baseMut + 100 + i * 100, uMut, uMut, baseMut + 100 + i * 100);
    }
    let mutatedUnreviewed = false;
    let mutCalls = 0;
    const audMut = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => "r16-mut-sess",
        prompt: async (_sid, promptText) => {
          if (promptText.includes("group:830277203")) {
            mutCalls += 1;
            if (!mutatedUnreviewed) {
              mutatedUnreviewed = true;
              db.prepare("UPDATE memories SET source_version = source_version + 1 WHERE id=?").run(unreviewedId);
            }
          }
          return { text: JSON.stringify({ supersedeIds: [], updates: [], permanentSuggestions: [] }) };
        },
        closeSession: async () => {},
      }),
      cleanupOldConversation: async () => {},
      reports: {},
      log: () => {},
    });
    const mutRun1 = await audMut.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "r16-mut-1", automatic: false });
    assert.equal(mutRun1.ok, true);
    assert.equal(mutCalls, 1);
    const mutRun2 = await audMut.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" }, { resetKey: "r16-mut-2", automatic: false });
    assert.equal(mutRun2.ok, true);
    assert.equal(mutCalls, 2, "R16-T04: unreviewed row source_version change mid-audit MUST keep bucket pending");

    // R16-T05: Interrupted automatic audit checkpoint MUST NOT be reused when ONLY a v5 field (source_version) changes!
    const roomCp1 = "group:830277205";
    const roomCp2 = "group:830277206";
    const uCp1 = "3063405008";
    const uCp2 = "3063405009";
    for (let i = 0; i < 2; i++) {
      db.prepare(`
        INSERT INTO memories (
          bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
          tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
        ) VALUES (?, ?, '小丁', '平时晚上喜欢听播客节目', ?, 3, ?, 0, 2, ?, '小丁', 'self-distill', 'fact', ?, ?, '', 1)
      `).run(bot, roomCp1, baseMut + 500 + i * 100, baseMut + 500 + i * 100, uCp1, uCp1, baseMut + 500 + i * 100);
      db.prepare(`
        INSERT INTO memories (
          bot_id, scope, subject, content, created_at, importance, last_accessed_at, obsolete,
          tier, about_qq, about_name, source, status, speaker_qq, said_at, memory_scope, source_version
        ) VALUES (?, ?, '小戊', '周末偶尔会去美术馆看展', ?, 3, ?, 0, 2, ?, '小戊', 'self-distill', 'fact', ?, ?, '', 1)
      `).run(bot, roomCp2, baseMut + 900 + i * 100, baseMut + 900 + i * 100, uCp2, uCp2, baseMut + 900 + i * 100);
    }
    let checkpointedScope = "";
    let checkpointedRowId = 0;
    let firstScopeCalls = 0;
    let batchCallCount = 0;
    const audCp = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => "r16-cp-sess",
        prompt: async (_sid, promptText) => {
          batchCallCount += 1;
          const mScope = promptText.match(/#(\d+)\s+\[(group:\d+)\]/);
          const sc = mScope ? mScope[2] : "";
          if (!checkpointedScope && mScope) {
            checkpointedScope = sc;
            checkpointedRowId = Number(mScope[1]);
          }
          if (sc === checkpointedScope) {
            firstScopeCalls += 1;
            return { text: JSON.stringify({ supersedeIds: [], updates: [], permanentSuggestions: [] }) };
          }
          // Fail second batch on first run to simulate interrupted automatic audit after batch 1 checkpoint!
          return { text: "", truncated: true };
        },
        closeSession: async () => {},
      }),
      cleanupOldConversation: async () => {},
      reports: {},
      log: () => {},
    });
    const cfgAuto = { ...loadConfig(), dryRun: false, paused: false, weeklyAuditCandidateMode: "vectorless" };
    saveConfig(cfgAuto);
    const auto1 = await audCp.runAuditNow(cfgAuto, { resetKey: "r16-cp-week", automatic: true });
    assert.equal(auto1.ok, false);
    assert.equal(firstScopeCalls, 1);
    assert.ok(checkpointedRowId > 0);
    // Re-running without mutation skips batch 1 via checkpoint (firstScopeCalls stays 1)
    await audCp.runAuditNow(cfgAuto, { resetKey: "r16-cp-week", automatic: true });
    assert.equal(firstScopeCalls, 1, "unchanged batch 1 uses checkpoint");
    // Now mutate ONLY source_version on one of the checkpointed rows -> checkpoint MUST invalidate!
    db.prepare("UPDATE memories SET source_version = source_version + 1 WHERE id=?").run(checkpointedRowId);
    await audCp.runAuditNow(cfgAuto, { resetKey: "r16-cp-week", automatic: true });
    assert.equal(firstScopeCalls, 2, "R16-T05: v5 field change MUST invalidate automatic audit checkpoint");
    saveConfig({ ...cfgAuto, dryRun: true });
  });

  await t.test("R16-T06, R16-T07, R16-T08: atomic pending_inline_memories commit rejects stale/deleted/replaced/expired rows in BOTH cloud & local modes", async () => {
    const db = mem.getDb();
    const room = "group:830277204";
    const userA = "3063405010";

    // R16-T06: Cloud mode — pending row transitions to stale, deleted, or replaced mid-audit -> ZERO writes!
    const qCloudStale = mem.enqueuePendingInlineMemory({
      scope: room, subject: "丁", aboutQQ: userA, aboutName: "丁", speakerQQ: userA,
      content: "云端审核期间被标stale的事实", evidenceText: "云端审核期间被标stale的事实", forgetVersion: mem.getForgetVersion(),
    });
    const qCloudDel = mem.enqueuePendingInlineMemory({
      scope: room, subject: "丁", aboutQQ: userA, aboutName: "丁", speakerQQ: userA,
      content: "云端审核期间被删除的事实", evidenceText: "云端审核期间被删除的事实", forgetVersion: mem.getForgetVersion(),
    });
    const qCloudRep = mem.enqueuePendingInlineMemory({
      scope: room, subject: "丁", aboutQQ: userA, aboutName: "丁", speakerQQ: userA,
      content: "云端审核期间被替换正文的事实", evidenceText: "云端审核期间被替换正文的事实", forgetVersion: mem.getForgetVersion(),
    });
    const tamperCloud = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async () => {
        mem.completePendingInlineMemory(qCloudStale.id, "stale", { botId: bot });
        db.prepare("DELETE FROM pending_inline_memories WHERE id=?").run(qCloudDel.id);
        db.prepare("UPDATE pending_inline_memories SET content=? WHERE id=?").run("已被恶意篡改的新正文", qCloudRep.id);
        return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
      },
    });
    const dCloud = await drainPendingInlineMemories({ factAuditor: tamperCloud, cfg: loadConfig() });
    assert.equal(dCloud.saved, 0, "R16-T06: stale/deleted/replaced pending rows MUST produce ZERO formal writes in cloud mode");
    assert.equal(mem.getPendingInlineMemoryById(qCloudStale.id, { botId: bot }).status, "stale", "stale status must not be clobbered to done");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND obsolete=0").get(bot, room).n, 0);

    // R16-T07: Default LOCAL mode — pending row transitions to stale mid-audit -> ZERO writes!
    const qLocalStale = mem.enqueuePendingInlineMemory({
      scope: room, subject: "丁", aboutQQ: userA, aboutName: "丁", speakerQQ: userA,
      content: "本地审核期间被标stale的事实", evidenceText: "本地审核期间被标stale的事实", forgetVersion: mem.getForgetVersion(),
    });
    const dLocal = await drainPendingInlineMemories({
      verifyFn: async () => {
        mem.completePendingInlineMemory(qLocalStale.id, "stale", { botId: bot });
        return [1];
      },
      cfg: loadConfig(),
    });
    assert.equal(dLocal.saved, 0, "R16-T07: stale pending row MUST produce ZERO formal writes in default local mode");
    assert.equal(mem.getPendingInlineMemoryById(qLocalStale.id, { botId: bot }).status, "stale");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND obsolete=0").get(bot, room).n, 0);

    // R16-T08: Expired TTL (both pre-audit and mid-audit before approve) -> ZERO writes!
    const qTtlPre = mem.enqueuePendingInlineMemory({
      scope: room, subject: "丁", aboutQQ: userA, aboutName: "丁", speakerQQ: userA,
      content: "入队时就已超TTL的事实", evidenceText: "入队时就已超TTL的事实", forgetVersion: mem.getForgetVersion(),
    });
    db.prepare("UPDATE pending_inline_memories SET created_at=? WHERE id=?").run(Date.now() - 48 * 3600_000, qTtlPre.id);
    const qTtlMid = mem.enqueuePendingInlineMemory({
      scope: room, subject: "丁", aboutQQ: userA, aboutName: "丁", speakerQQ: userA,
      content: "审核返回前刚超TTL的事实", evidenceText: "审核返回前刚超TTL的事实", forgetVersion: mem.getForgetVersion(),
    });
    let ttlCloudCalls = 0;
    const ttlAuditor = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async () => {
        ttlCloudCalls += 1;
        // Age qTtlMid past TTL right before returning approve!
        db.prepare("UPDATE pending_inline_memories SET created_at=? WHERE id=?").run(Date.now() - 48 * 3600_000, qTtlMid.id);
        return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
      },
    });
    const dTtl = await drainPendingInlineMemories({ factAuditor: ttlAuditor, cfg: loadConfig(), pendingTtlMs: 24 * 3600_000 });
    assert.equal(ttlCloudCalls, 1, "pre-expired row must NOT even be sent to cloud auditor");
    assert.equal(dTtl.saved, 0, "R16-T08: expired pending row MUST NOT write even when cloud approves");
    assert.equal(mem.getPendingInlineMemoryById(qTtlPre.id, { botId: bot }).status, "stale");
    assert.equal(mem.getPendingInlineMemoryById(qTtlMid.id, { botId: bot }).status, "stale");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND obsolete=0").get(bot, room).n, 0);
  });

  await t.test("R16-T09, R16-T10, R16-T11, R16-T13: partial unknown batch deferral, cue-vs-fact isolation, cloud policy consistency across all entry points, and real ACP usage/fallback/cancel adapter", async () => {
    const db = mem.getDb();
    const room = "group:830277204";
    const u1 = "3063405020";
    const u2 = "3063405021";
    const u3 = "3063405022";

    const fullUtterance = "我家里养了一只布偶猫，平时最爱喝茉莉绿茶，下周三要去北京出差";
    const logStart = mem.appendChatLog({
      chatKey: room, senderId: u1, senderName: "戊", botId: bot,
      text: fullUtterance,
    });
    mem.appendChatLog({ chatKey: room, senderId: u2, senderName: "己", botId: bot, text: "布偶猫掉毛多不多呀平时好打理吗" });
    mem.appendChatLog({ chatKey: room, senderId: u3, senderName: "庚", botId: bot, text: "北京下周天气应该还挺冷的注意保暖" });

    // R16-T09: Partial batch (c1=approve, c2=reject, c3=missing/unknown) -> MUST defer batch without advancing cursor!
    const cursorBefore = mem.getDistillCursor(room).lastLogId;
    let seenPartPrompt = "";
    const partialCloud = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async (prompt) => {
        seenPartPrompt = prompt;
        return JSON.stringify({
          decisions: [
            { id: "c1", decision: "approve", reason: "ok" },
            { id: "c2", decision: "reject", reason: "测试拒绝对照" },
          ],
        });
      },
    });
    const partRes = await distillChatKey(room, loadConfig(), {
      selfId: bot, force: true, afterLogId: logStart - 1, factAuditor: partialCloud,
      customDistillFn: async () => ({
        facts: [
          { op: "add", speaker: u1, about_qq: u1, text: "本人家里养了一只布偶猫", quote: fullUtterance, status: "fact" },
          { op: "add", speaker: u1, about_qq: u1, text: "本人平时最爱喝茉莉绿茶", quote: fullUtterance, status: "fact" },
          { op: "add", speaker: u1, about_qq: u1, text: "本人下周三要去北京出差", quote: fullUtterance, status: "fact" },
        ],
      }),
    });
    assert.ok(seenPartPrompt.includes("- c1:") && seenPartPrompt.includes("- c2:") && seenPartPrompt.includes("- c3:"), "R16-T09: all 3 facts must enter the same audit batch");
    assert.equal(partRes.skipped, "audit_unavailable", "R16-T09: partial unknown fact MUST defer batch");
    assert.equal(mem.getDistillCursor(room).lastLogId, cursorBefore, "R16-T09: cursor MUST NOT advance so undecided fact can retry");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE bot_id=? AND scope=? AND content LIKE '%布偶猫%' AND obsolete=0").get(bot, room).n, 0);

    // R16-T10: Fact is unknown while optional cue (c2) is approve -> MUST STILL defer batch (never lose undecided fact)!
    let seenCueTrapPrompt = "";
    const cueOnlyApproved = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async (prompt) => {
        seenCueTrapPrompt = prompt;
        return JSON.stringify({
          decisions: [
            { id: "c2", decision: "approve", reason: "cue approved" },
          ],
        });
      },
    });
    const cueTrapRes = await distillChatKey(room, loadConfig(), {
      selfId: bot, force: true, afterLogId: logStart - 1, factAuditor: cueOnlyApproved,
      customDistillFn: async () => ({
        facts: [
          { op: "add", speaker: u1, about_qq: u1, text: "本人家里养了一只布偶猫", quote: fullUtterance, status: "fact", cue: "养布偶猫" },
        ],
      }),
    });
    assert.ok(seenCueTrapPrompt.includes("- c1:") && seenCueTrapPrompt.includes("- c2:"), "R16-T10: both fact (c1) and cue (c2) must enter audit batch");
    assert.equal(cueTrapRes.skipped, "audit_unavailable", "R16-T10: cue approve must NEVER mask fact unknown");
    assert.equal(mem.getDistillCursor(room).lastLogId, cursorBefore);

    // Conversely, when fact=approve (c1) and optional cue=unknown (c2 omitted) -> fact commits cleanly with empty cue_label!
    let seenCueOkPrompt = "";
    const factOkCueUnk = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async (prompt) => {
        seenCueOkPrompt = prompt;
        return JSON.stringify({
          decisions: [
            { id: "c1", decision: "approve", reason: "fact approved" },
          ],
        });
      },
    });
    const factOkRes = await distillChatKey(room, loadConfig(), {
      selfId: bot, force: true, afterLogId: logStart - 1, factAuditor: factOkCueUnk,
      customDistillFn: async () => ({
        facts: [
          { op: "add", speaker: u1, about_qq: u1, text: "本人家里养了一只布偶猫", quote: fullUtterance, status: "fact", cue: "养布偶猫" },
        ],
      }),
    });
    assert.ok(seenCueOkPrompt.includes("- c1:") && seenCueOkPrompt.includes("- c2:"));
    assert.equal(factOkRes.saved, 1, "R16-T10: optional cue unknown degrades cleanly without blocking approved fact");
    const savedCat = db.prepare("SELECT cue_label FROM memories WHERE bot_id=? AND scope=? AND content LIKE '%布偶猫%' AND obsolete=0").get(bot, room);
    assert.equal(savedCat.cue_label, "", "unapproved cue degrades to empty");

    // R16-T11: cloud + memoryAuditRequired:false MUST still enforce mandatory auditing across ALL entry points via shared provider!
    const contradictoryCfg = { ...loadConfig(), memoryAuditMode: "cloud", memoryAuditRequired: false };
    assert.equal(resolveAuditConfig(contradictoryCfg).auditRequired, true, "R16-T11: cloud mode MUST override contradictory memoryAuditRequired:false");
    let sharedHits = 0;
    const sharedCloud = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async () => {
        sharedHits += 1;
        return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "shared" }] });
      },
    });
    registerDefaultFactAuditorProvider(() => sharedCloud);
    try {
      assert.equal(resolveFactAuditor(contradictoryCfg), sharedCloud);
      // Verify distillChatKey WITHOUT explicit factAuditor (same path used by rotation-memory.mjs & manual calls!) uses registered provider!
      const lRot = mem.appendChatLog({ chatKey: room, senderId: u1, senderName: "戊", botId: bot, text: "我平时周末喜欢在家里拼乐高积木" });
      mem.appendChatLog({ chatKey: room, senderId: u2, senderName: "己", botId: bot, text: "乐高积木科技系列拼起来很有成就感" });
      mem.appendChatLog({ chatKey: room, senderId: u3, senderName: "庚", botId: bot, text: "我也买过一套太空航天飞机模型" });
      const rotRes = await distillChatKey(room, contradictoryCfg, {
        selfId: bot, force: true, afterLogId: lRot - 1, sourceLabel: "rotation",
        customDistillFn: async () => ({
          facts: [{ op: "add", speaker: u1, about_qq: u1, text: "本人平时周末喜欢在家里拼乐高积木", quote: "我平时周末喜欢在家里拼乐高积木", status: "fact" }],
        }),
      });
      assert.equal(rotRes.saved, 1);
      assert.equal(sharedHits, 1, "R16-T11: rotation/manual distill automatically routes through registered cloud auditor");

      // Inline drain WITHOUT explicit factAuditor also routes through the exact same registered cloud auditor!
      mem.enqueuePendingInlineMemory({
        scope: room, subject: "戊", aboutQQ: u1, aboutName: "戊", speakerQQ: u1,
        content: "平时爱听爵士纯音乐", evidenceText: "我写代码时平时爱听爵士纯音乐", forgetVersion: mem.getForgetVersion(),
      });
      const inlineRes = await drainPendingInlineMemories({ cfg: contradictoryCfg });
      assert.equal(inlineRes.saved, 1);
      assert.equal(sharedHits, 2, "R16-T11: inline drain routes through the exact same registered cloud auditor");
    } finally {
      registerDefaultFactAuditorProvider(null);
    }

    // R16-T13: Real tasks.mjs structured ACP adapter tracks usage, cachedReadTokens, fallback retry, and cancellation accurately!
    const { createScheduledTasks } = await import("../sidecars/gateway/lib/tasks.mjs");
    resetSharedShadowBudgetPools();
    const cfgCloud = { ...loadConfig(), botQQ: bot, dryRun: true, paused: false, memoryAuditMode: "cloud", modelFamily: "gemini-4-carbon" };
    saveConfig(cfgCloud);
    let acpCallNo = 0;
    const mockClient = {
      closed: false,
      createSession: async () => `audit-sess-${acpCallNo + 1}`,
      closeSession: async () => {},
      prompt: async (_sid, _text, { isAborted }) => {
        acpCallNo += 1;
        if (acpCallNo === 1) {
          // Primary fails with modelSwitchFailed -> triggers fallback retry!
          return {
            text: "",
            modelSwitchFailed: true,
            requestSent: true,
            usage: { inputTokens: 80, cachedReadTokens: 20, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 100 },
          };
        }
        if (acpCallNo === 2) {
          // Fallback succeeds with full usage + cachedReadTokens + cachedWriteTokens!
          return {
            text: JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] }),
            requestSent: true,
            usage: { inputTokens: 110, cachedReadTokens: 45, cachedWriteTokens: 15, outputTokens: 30, totalTokens: 200 },
          };
        }
        // Call 3 tests cancellation propagation!
        assert.equal(typeof isAborted, "function");
        return { text: "", aborted: true, requestSent: false };
      },
    };
    const tasks = createScheduledTasks({
      isAcpBackend: () => true,
      getAcpClient: () => mockClient,
      cleanupOldConversation: async () => {},
      getSelfId: () => bot,
      log: () => {},
    });
    const prodAuditor = tasks.buildFactAuditorForConfig(cfgCloud);
    assert.ok(prodAuditor, "R16-T13: tasks.mjs builds structured cloud auditor");
    const r1 = await prodAuditor.auditWriteFacts({ utterance: "我喜欢滑雪", claims: ["喜欢滑雪"] });
    assert.equal(r1.decisions[0].decision, "approve");
    const m1 = prodAuditor.getMetrics();
    assert.equal(m1.formal.calls, 1);
    assert.equal(m1.formal.providerAttempts, 2, "R16-T13: primary + fallback counted as 2 provider attempts");
    assert.equal(m1.formal.fallbackAttempts, 1, "R16-T13: fallback retry counted accurately");
    assert.equal(m1.formal.reportedInputTokens, 190);
    assert.equal(m1.formal.reportedCachedReadTokens, 65);
    assert.equal(m1.formal.reportedCachedWriteTokens, 15);
    assert.equal(m1.formal.reportedOutputTokens, 30);
    assert.equal(m1.formal.reportedTotalTokens, 300);

    // Verify SQLite token_usage ledger recorded source='memory_fact_audit'
    const ledgerRow = db.prepare("SELECT SUM(input_tokens) AS inp, SUM(cached_read_tokens) AS cr, SUM(output_tokens) AS out FROM token_usage WHERE source='memory_fact_audit'").get();
    assert.equal(ledgerRow.inp, 190, "R16-T13: formal audit tokens recorded in SQLite token_usage ledger");
    assert.equal(ledgerRow.cr, 65);
    assert.equal(ledgerRow.out, 30);

    // Verify aborted request fails closed and increments formal.abortedCalls
    const r2 = await prodAuditor.auditWriteFacts({ utterance: "取消测试", claims: ["取消测试"], isAborted: () => true });
    assert.equal(r2.decisions[0].decision, "unknown");
    assert.equal(prodAuditor.getMetrics().formal.abortedCalls, 1);
    registerDefaultFactAuditorProvider(null);
  });

  await t.test("R17-T01, S2-P0-1, S2-P0-3 (SQLite e2e): distinct event dates protected, 61-item equal-ts anchor protected against supersede/rewrite, and lossless clause_subset supersede", async () => {
    const db = mem.getDb();
    const scope = "group:123456";
    const clearAll = () => {
      db.prepare("DELETE FROM memories WHERE bot_id=?").run(bot);
      mem.setAppMeta(`weekly_mem_audit_vl_digests:${bot}`, "");
    };

    // 1) R17-T01: 20 memories where id=1 (Day 1) and id=2 (Day 2) have IDENTICAL text & event_status='happened'
    clearAll();
    const day1 = Date.parse("2027-01-01T14:00:00+08:00");
    const day2 = Date.parse("2027-01-02T14:00:00+08:00");
    const insEv = db.prepare(`
      INSERT INTO memories (bot_id, scope, subject, about_qq, about_name, speaker_qq, memory_scope, content,
        importance, tier, status, source, said_at, created_at, event_start_at, event_status)
      VALUES (?, ?, '棋手', ?, '棋手', ?, '', ?, 3, 2, 'fact', 'rotation', ?, ?, ?, ?)
    `);
    const ev1 = Number(insEv.run(bot, scope, peer, peer, "参加了一场国际象棋比赛", day1, day1, day1, "happened").lastInsertRowid);
    const ev2 = Number(insEv.run(bot, scope, peer, peer, "参加了一场国际象棋比赛", day2, day2, day2, "happened").lastInsertRowid);
    for (let i = 0; i < 18; i++) {
      insEv.run(bot, scope, peer, peer, `常规独立背景记忆样本编号${i + 1}`, day1 + i * 1000, day1 + i * 1000, 0, "");
    }
    const auditorEv = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => "ev-s",
        prompt: async () => ({ text: JSON.stringify({ supersedeIds: [ev1], updates: [], permanentSuggestions: [] }) }),
      }),
      cleanupOldConversation: async () => {},
      log: () => {},
    });
    for (const mode of ["vectorless", "vector"]) {
      const res = await auditorEv.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: mode, weeklyAuditVectorlessShadow: false });
      assert.equal(res.ok, true);
      assert.equal(res.superseded, 0, `R17-T01 (${mode}): MUST NOT supersede distinct-date event`);
      assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(ev1).obsolete, 0);
      assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(ev2).obsolete, 0);
    }

    // 2) S2-P0-1: 61 identical duplicates with EQUAL timestamp; LLM maliciously tries to supersede anchor (#last) AND rewrite anchor with trailing `。`
    clearAll();
    const eqTs = Date.parse("2027-01-02T10:00:00+08:00");
    const dupIds = [];
    for (let i = 0; i < 61; i++) {
      const id = Number(insEv.run(bot, scope, peer, peer, "每周五晚上固定去游泳馆训练。", eqTs, eqTs, 0, "").lastInsertRowid);
      dupIds.push(id);
    }
    const anchorId = dupIds[60];
    let eqBatchCount = 0;
    const auditorAnchor = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => `anc-${++eqBatchCount}`,
        prompt: async (_sid, text) => {
          const idsInPrompt = [...text.matchAll(/^#(\d+)\s/gm)].map((m) => Number(m[1]));
          // Maliciously propose superseding EVERY id including anchor (keeping first id), PLUS rewriting anchor without trailing `。`!
          const toDrop = idsInPrompt.slice(1);
          return {
            text: JSON.stringify({
              supersedeIds: toDrop,
              updates: [{ id: anchorId, content: "每周五晚上固定去游泳馆训练", sourceIds: [idsInPrompt[0]] }],
              permanentSuggestions: [],
            }),
          };
        },
      }),
      cleanupOldConversation: async () => {},
      log: () => {},
    });
    const ancRes = await auditorAnchor.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" });
    assert.equal(ancRes.ok, true, `S2-P0-1: 61 equal-ts duplicates must not abort with concurrent_edit (got ${JSON.stringify(ancRes)})`);
    assert.equal(ancRes.batches, 2);
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(anchorId).obsolete, 0, "S2-P0-1: anchor MUST survive untouched");
    // Batch 1 drops 58 victims (idsInPrompt[1..58], anchorId protected); Batch 2 keeps idsInPrompt[0] & protects anchorId -> 58 superseded, 0 concurrent_edit!
    assert.equal(ancRes.superseded, 58, `S2-P0-1: expected 58 superseded, got ${ancRes.superseded}`);

    // 3) S2-P0-3: Proper whole-clause subset (from ⊂ keep) supersedes cleanly WITHOUT modifying keep provenance!
    clearAll();
    const subTs1 = Date.parse("2027-01-01T10:00:00+08:00");
    const subTs2 = Date.parse("2027-01-02T10:00:00+08:00");
    const subOld = Number(insEv.run(bot, scope, peer, peer, "周五考流体力学", subTs1, subTs1, 0, "").lastInsertRowid);
    const subKeep = Number(insEv.run(bot, scope, peer, peer, "周五考流体力学。周六考传热学", subTs2, subTs2, 0, "").lastInsertRowid);
    db.prepare("UPDATE memories SET source_log_id=777, cue_label='考试' WHERE id=?").run(subKeep);
    for (let i = 0; i < 18; i++) {
      insEv.run(bot, scope, peer, peer, `独立填充样本内容第${i + 1}条`, subTs1 + i * 1000, subTs1 + i * 1000, 0, "");
    }
    const auditorSub = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => "sub-s",
        prompt: async () => ({
          text: JSON.stringify({
            supersedeIds: [subOld],
            updates: [{ id: subKeep, content: "周五考流体力学。周六考传热学", sourceIds: [subOld] }],
            permanentSuggestions: [],
          }),
        }),
      }),
      cleanupOldConversation: async () => {},
      log: () => {},
    });
    const subRes = await auditorSub.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vectorless" });
    assert.equal(subRes.ok, true);
    assert.equal(subRes.superseded, 1, "S2-P0-3: proper clause subset MUST be superseded");
    assert.equal(subRes.updated, 0, "S2-P0-3: superset keep row MUST NOT be needlessly rewritten");
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(subOld).obsolete, 1);
    const keepAfter = db.prepare("SELECT obsolete, source_log_id, cue_label FROM memories WHERE id=?").get(subKeep);
    assert.equal(keepAfter.obsolete, 0);
    assert.equal(keepAfter.source_log_id, 777, "S2-P0-3: keep provenance source_log_id preserved!");
    assert.equal(keepAfter.cue_label, "考试", "S2-P0-3: keep cue_label preserved!");
  });

  await t.test("R17-T08, S3-P0-1, R17-T11, R17-T12, S3-P0-2 (SQLite e2e): full 15-field pending binding, group-public inline audit, BG_TOKEN_SOURCES, fallback throw usage retention, and empty botQQ accountKey", async () => {
    const db = mem.getDb();
    const scope = "group:123456";
    // 1) R17-T08: Mid-audit mutation of subject / about_name / importance / tier / memory_scope / is_owner rejected in BOTH unified & local paths!
    db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=?").run(bot);
    const q1 = mem.enqueuePendingInlineMemory({
      scope, subject: "PersonA", aboutQQ: peer, aboutName: "PersonA", speakerQQ: peer,
      memoryScope: "", content: "很喜欢下国际象棋", importance: 3, tier: 2,
      evidenceText: "我平时很喜欢下国际象棋", isOwner: false, forgetVersion: String(mem.getForgetVersion()), botId: bot,
    });
    assert.equal(q1.queued, true);
    const localTamperRes = await drainPendingInlineMemories({
      verifyFn: async () => {
        // Tamper subject, about_name, importance, tier mid-audit while content/evidence stay identical!
        db.prepare("UPDATE pending_inline_memories SET subject='Different', about_name='Different', importance=5, tier=1 WHERE id=?").run(q1.id);
        return [1];
      },
      cfg: { ...loadConfig(), memoryAuditMode: "local" },
    });
    assert.equal(localTamperRes.saved, 0, "R17-T08 (local): tampered metadata MUST NOT commit");
    assert.equal(localTamperRes.stale, 1);
    assert.equal(db.prepare("SELECT status FROM pending_inline_memories WHERE id=?").get(q1.id).status, "stale");

    // Re-enqueue SAME op_key after stale -> S3-P1-1 tombstone cleared!
    const q2 = mem.enqueuePendingInlineMemory({
      scope, subject: "PersonA", aboutQQ: peer, aboutName: "PersonA", speakerQQ: peer,
      memoryScope: "", content: "很喜欢下国际象棋", importance: 3, tier: 2,
      evidenceText: "我平时很喜欢下国际象棋", isOwner: false, forgetVersion: String(mem.getForgetVersion()), botId: bot,
    });
    assert.equal(q2.queued, true, "S3-P1-1: stale tombstone MUST NOT block future legitimate re-enqueue");
    const cloudTamperAuditor = createFactAuditor({
      mode: "cloud",
      cloudAuditFn: async () => {
        db.prepare("UPDATE pending_inline_memories SET is_owner=1, importance=5 WHERE id=?").run(q2.id);
        return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
      },
    });
    const cloudTamperRes = await drainPendingInlineMemories({
      factAuditor: cloudTamperAuditor,
      cfg: { ...loadConfig(), memoryAuditMode: "cloud" },
    });
    assert.equal(cloudTamperRes.saved, 0, "R17-T08 (cloud): tampered is_owner/importance MUST NOT commit");
    assert.equal(cloudTamperRes.stale, 1);

    // 2) S3-P0-1: Group-public inline <mem:永久|群公共|...> MUST require human evidence & queue in cloud mode!
    db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=?").run(bot);
    const { sendFormattedQQMessage } = await import("../shared/outbound.mjs");
    const origCfg = loadConfig();
    saveConfig({ ...origCfg, dryRun: false, paused: false, allowAllGroups: true, memoryAuditMode: "cloud" });
    try {
      // Unsupported hallucinated group-public claim -> 0 saved, 0 queued!
      const badPub = await sendFormattedQQMessage({
        targetType: "group", targetId: "123456",
        text: "NO_REPLY <mem:永久|群公共|每周六群里组织线下桌游>",
        batchItems: [{ senderId: peer, senderName: "群友", text: "今天天气不错" }],
      });
      assert.equal(badPub.savedInlineMemories, 0, "S3-P0-1: unsupported group-public inline MUST be rejected");
      assert.equal(badPub.pendingInlineMemories || 0, 0);

      // Supported group-public claim -> queued for cloud audit, NOT directly saved unaudited!
      const okPub = await sendFormattedQQMessage({
        targetType: "group", targetId: "123456",
        text: "NO_REPLY <mem:重要|群公共|群里每周六组织线下桌游>",
        batchItems: [{ senderId: peer, senderName: "群友", text: "咱们群里每周六组织线下桌游吧" }],
      });
      assert.equal(okPub.savedInlineMemories, 0, "S3-P0-1: cloud mode must queue group-public inline instead of direct save");
      assert.equal(okPub.pendingInlineMemories, 1, "S3-P0-1: supported group-public inline queued for audit");
    } finally {
      saveConfig(origCfg);
    }

    // 3) R17-T11: memory_fact_audit & memory_fact_audit_shadow classified as BACKGROUND in token_usage!
    mem.clearTokenUsage();
    mem.recordTokenUsage({ source: "memory_fact_audit", chatKey: "write", model: "gemini-helium-low", inputTokens: 100, outputTokens: 20, totalTokens: 120 });
    mem.recordTokenUsage({ source: "memory_fact_audit_shadow", chatKey: "write", model: "gemini-helium-low", inputTokens: 80, outputTokens: 10, totalTokens: 90 });
    mem.recordTokenUsage({ source: "chat", chatKey: scope, model: "gemini-helium-low", inputTokens: 200, outputTokens: 50, totalTokens: 250 });
    const stats = mem.getTokenUsageStats({ rangeHours: 24 });
    assert.equal(stats.summary.bgCalls, 2, "R17-T11: both formal and shadow fact audits counted in bgCalls");
    assert.equal(stats.summary.bgTokens, 210, "R17-T11: both formal and shadow fact audits counted in bgTokens");
    assert.equal(stats.summary.replyCalls, 1, "R17-T11: foreground replyCalls unaffected by fact audits");
    assert.equal(stats.summary.replyTokens, 250, "R17-T11: foreground replyTokens unaffected by fact audits");
    const recentBySrc = new Map(stats.recent.map((r) => [r.source, r]));
    assert.equal(recentBySrc.get("memory_fact_audit")?.isBackground, true);
    assert.equal(recentBySrc.get("memory_fact_audit_shadow")?.isBackground, true);

    // 4) S3-P0-2: Empty botQQ ("") in live config does NOT mismatch "default" accountKey!
    const { createScheduledTasks } = await import("../sidecars/gateway/lib/tasks.mjs");
    const savedBeforeEmpty = loadConfig();
    saveConfig({ ...savedBeforeEmpty, botQQ: "", memoryAuditMode: "cloud", paused: false, dryRun: false });
    try {
      let calledEmptyBot = false;
      const tasksEmpty = createScheduledTasks({
        isAcpBackend: () => true,
        getAcpClient: () => ({
          closed: false,
          createSession: async () => "s-empty",
          closeSession: async () => {},
          prompt: async () => {
            calledEmptyBot = true;
            return { text: JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] }), requestSent: true, usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } };
          },
        }),
        cleanupOldConversation: async () => {},
        getSelfId: () => "",
        log: () => {},
      });
      const audEmpty = tasksEmpty.buildFactAuditorForConfig(loadConfig());
      const resEmpty = await audEmpty.auditWriteFacts({ utterance: "喜欢羽毛球", claims: ["喜欢羽毛球"] });
      assert.equal(calledEmptyBot, true, "S3-P0-2: empty botQQ must NOT abort cloud audit");
      assert.equal(resEmpty.decisions[0].decision, "approve");
    } finally {
      saveConfig(savedBeforeEmpty);
      registerDefaultFactAuditorProvider(null);
    }

    // 5) R17-T12: Primary call returns usage + transient failure; fallback THROWS -> primary usage & attempts NOT lost!
    const savedBeforeR12 = loadConfig();
    saveConfig({ ...savedBeforeR12, botQQ: bot, modelFamily: "neon", memoryAuditMode: "cloud", paused: false, dryRun: false });
    try {
      let callNum = 0;
      const tasksR12 = createScheduledTasks({
        isAcpBackend: () => true,
        getAcpClient: () => ({
          closed: false,
          createSession: async () => `s-r12-${++callNum}`,
          closeSession: async () => {},
          prompt: async () => {
            if (callNum === 1) {
              return { text: "", modelSwitchFailed: true, requestSent: true, usage: { inputTokens: 130, outputTokens: 0, totalTokens: 130 } };
            }
            const err = new Error("fallback RPC crashed");
            err.requestSent = true;
            throw err;
          },
        }),
        cleanupOldConversation: async () => {},
        getSelfId: () => bot,
        log: () => {},
      });
      const audR12 = tasksR12.buildFactAuditorForConfig(loadConfig());
      const r12 = await audR12.auditWriteFacts({ utterance: "测试异常回退", claims: ["测试异常回退"] });
      assert.equal(r12.decisions[0].decision, "unknown");
      const m12 = audR12.getMetrics();
      assert.equal(m12.formal.providerAttempts, 2, "R17-T12: primary + failed fallback provider attempts preserved");
      assert.equal(m12.formal.fallbackAttempts, 1, "R17-T12: fallback attempt recorded");
      assert.equal(m12.formal.reportedInputTokens, 130, "R17-T12: primary inputTokens NOT lost when fallback throws");
      assert.equal(m12.formal.reportedTotalTokens, 130);
    } finally {
      saveConfig(savedBeforeR12);
      registerDefaultFactAuditorProvider(null);
    }
  });

  await t.test("R18-T01, R18-T02, R18-T03, R18-T06, R18-T08 (SQLite e2e): vector live v5 projection, source_version checkpoint invalidation, frozen requestBotId, and strict bot_id token isolation", async () => {
    const db = mem.getDb();
    const scope = "group:123456";
    const day1 = Date.parse("2027-01-01T14:00:00+08:00");
    const day2 = Date.parse("2027-01-02T14:00:00+08:00");
    const seedVectorPair = () => {
      db.prepare("DELETE FROM memories WHERE bot_id=?").run(bot);
      const ins = db.prepare(`
        INSERT INTO memories (bot_id, scope, subject, about_qq, about_name, speaker_qq, memory_scope, content,
          importance, tier, status, source, said_at, created_at, event_start_at, event_status, source_version, revocation_fence)
        VALUES (?, ?, '棋手', ?, '棋手', ?, '', ?, 3, 2, 'fact', 'rotation', ?, ?, ?, ?, 1, 0)
      `);
      const id1 = Number(ins.run(bot, scope, peer, peer, "参加了一场国际象棋比赛", day1, day1, day1, "planned").lastInsertRowid);
      const id2 = Number(ins.run(bot, scope, peer, peer, "参加了一场国际象棋比赛", day1 + 60_000, day1 + 60_000, day1, "planned").lastInsertRowid);
      for (let i = 0; i < 18; i++) {
        ins.run(bot, scope, peer, peer, `向量周审独立样本编号${i + 1}`, day1 + i * 1000, day1 + i * 1000, 0, "");
      }
      return { id1, id2 };
    };

    // R18-T01: Default `vector` mode — mid-audit event_start_at + source_version change MUST return concurrent_edit!
    {
      const { id1, id2 } = seedVectorPair();
      const aud = createWeeklyMemoryAuditor({
        isAcpBackend: () => true,
        getAcpClient: () => ({
          createSession: async () => "r18-t01",
          prompt: async () => {
            db.prepare("UPDATE memories SET event_start_at=?, source_version=source_version+1 WHERE id=?").run(day2, id1);
            return { text: JSON.stringify({ supersedeIds: [id1], updates: [], permanentSuggestions: [] }) };
          },
        }),
        cleanupOldConversation: async () => {},
        log: () => {},
      });
      const res = await aud.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vector", weeklyAuditVectorlessShadow: false });
      assert.equal(res.ok, false, "R18-T01: vector audit MUST abort when event_start_at changes mid-audit");
      assert.equal(res.reason, "concurrent_edit");
      assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(id1).obsolete, 0);
      assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(id2).obsolete, 0);
    }

    // R18-T02: Default `vector` mode — mid-audit event_status change AND revocation_fence change MUST abort!
    for (const [label, sql] of [
      ["event_status", "UPDATE memories SET event_status='cancelled' WHERE id=?"],
      ["revocation_fence", "UPDATE memories SET revocation_fence=1700000000000 WHERE id=?"],
    ]) {
      const { id1 } = seedVectorPair();
      const aud = createWeeklyMemoryAuditor({
        isAcpBackend: () => true,
        getAcpClient: () => ({
          createSession: async () => `r18-t02-${label}`,
          prompt: async () => {
            db.prepare(sql).run(id1);
            return { text: JSON.stringify({ supersedeIds: [id1], updates: [], permanentSuggestions: [] }) };
          },
        }),
        cleanupOldConversation: async () => {},
        log: () => {},
      });
      const res = await aud.runAuditNow({ ...loadConfig(), dryRun: true, weeklyAuditCandidateMode: "vector", weeklyAuditVectorlessShadow: false });
      assert.equal(res.ok, false, `R18-T02 (${label}): vector audit MUST abort on mid-audit ${label} mutation`);
      assert.equal(res.reason, "concurrent_edit");
      assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(id1).obsolete, 0);
    }

    // R18-T03: Edit content & restore exact same text (only source_version increments) -> aborts commit AND invalidates auto checkpoint!
    {
      const { id1 } = seedVectorPair();
      let calls = 0;
      const aud = createWeeklyMemoryAuditor({
        isAcpBackend: () => true,
        getAcpClient: () => ({
          createSession: async () => `r18-t03-${++calls}`,
          prompt: async () => {
            if (calls === 1) {
              // Edit & restore exact text, bumping only source_version!
              db.prepare("UPDATE memories SET content='临时修改' WHERE id=?").run(id1);
              db.prepare("UPDATE memories SET content='参加了一场国际象棋比赛', source_version=source_version+1 WHERE id=?").run(id1);
            }
            return { text: JSON.stringify({ supersedeIds: [], updates: [], permanentSuggestions: [] }) };
          },
        }),
        cleanupOldConversation: async () => {},
        log: () => {},
      });
      const savedT03 = loadConfig();
      saveConfig({ ...savedT03, dryRun: false, paused: false, weeklyAuditCandidateMode: "vector", weeklyAuditVectorlessShadow: false });
      try {
        const cfgAuto = loadConfig();
        const r1 = await aud.runAuditNow(cfgAuto, { resetKey: "rk-r18-t03", automatic: true });
        assert.equal(r1.ok, false, "R18-T03: source_version-only bump aborts commit");
        assert.equal(r1.reason, "concurrent_edit");
        // Run again with unchanged v2 -> completes and stores checkpoint; bump source_version again -> checkpoint MUST NOT skip!
        const r2 = await aud.runAuditNow(cfgAuto, { resetKey: "rk-r18-t03-b", automatic: true });
        assert.equal(r2.ok, true);
        const callsBeforeV3 = calls;
        db.prepare("UPDATE memories SET source_version=source_version+1 WHERE id=?").run(id1);
        // Clear done marker to simulate interrupted retry within same resetKey
        mem.setAppMeta(`weekly_mem_audit_done_reset_key:${bot}`, "");
        const r3 = await aud.runAuditNow(cfgAuto, { resetKey: "rk-r18-t03-b", automatic: true });
        assert.equal(r3.ok, true);
        assert.ok(calls > callsBeforeV3, "R18-T03: source_version bump MUST invalidate vector auto checkpoint");
      } finally {
        saveConfig(savedT03);
      }
    }

    // R18-T06: Mid-flight account switch attributes token_usage to initiating Bot A, NEVER Bot B!
    const { backgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");
    const origCfg = loadConfig();
    const botA = "10000001";
    const botB = "10000002";
    db.prepare("DELETE FROM token_usage").run();
    saveConfig({ ...origCfg, botQQ: botA, paused: false, dryRun: false });
    try {
      const switchClient = {
        closed: false,
        createSession: async () => "s-switch",
        closeSession: async () => {},
        prompt: async () => {
          // Switch active account to Bot B BEFORE prompt finishes!
          saveConfig({ ...loadConfig(), botQQ: botB });
          return {
            text: "ok",
            requestSent: true,
            usage: { inputTokens: 60, outputTokens: 28, totalTokens: 88 },
          };
        },
      };
      await backgroundPrompt(switchClient, null, "test prompt", {
        cfg: loadConfig(),
        model: "gemini-helium-low",
        timeoutMs: 10_000,
        source: "memory_fact_audit",
        chatKey: "write",
        sessionOptions: {},
      });
      const rows = db.prepare("SELECT bot_id, total_tokens FROM token_usage").all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].bot_id, botA, "R18-T06: token usage MUST stay attributed to initiating account A");
      assert.equal(rows[0].total_tokens, 88);

      // R18-T08: Legacy empty-bot_id rows + Bot A + Bot B coexist without double-attribution or cross-account deletion!
      db.prepare("INSERT INTO token_usage (bot_id, ts, chat_key, model, backend, source, total_tokens) VALUES ('', ?, 'legacy', 'm', 'acp', 'chat', 500)").run(Date.now());
      mem.recordTokenUsage({ botId: botB, chatKey: "b", source: "chat", totalTokens: 300 });
      saveConfig({ ...loadConfig(), botQQ: botA });
      const statsA = mem.getTokenUsageStats({ rangeHours: 24 });
      assert.equal(statsA.summary.totalTokens, 88, "R18-T08: Bot A sees ONLY Bot A's 88 tokens (no legacy 500 or Bot B 300)");
      assert.equal(statsA.legacyUnattributed.totalTokens, 500, "R18-T08: legacy unattributed tokens reported separately");
      // Clearing Bot A deletes ONLY Bot A; legacy empty-bot_id AND Bot B remain intact!
      const clearedA = mem.clearTokenUsage();
      assert.equal(clearedA.deleted, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage WHERE bot_id=''").get().n, 1, "R18-T08: legacy rows untouched");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage WHERE bot_id=?").get(botB).n, 1, "R18-T08: Bot B rows untouched");

      // R19-T02: Empty active account MUST NOT leak or clear Bot A / Bot B token usage!
      db.prepare("DELETE FROM token_usage").run();
      mem.recordTokenUsage({ botId: botA, chatKey: "g:1", source: "chat", totalTokens: 50 });
      mem.recordTokenUsage({ botId: botB, chatKey: "g:1", source: "chat", totalTokens: 50 });
      db.prepare("INSERT INTO token_usage (bot_id, ts, chat_key, model, backend, source, total_tokens) VALUES ('', ?, 'g:1', 'm', 'acp', 'chat', 50)").run(Date.now());
      saveConfig({ ...loadConfig(), botQQ: "" });
      assert.equal(mem.getActiveBotId(), "");
      const unboundStats = mem.getTokenUsageStats({ rangeHours: 24 });
      assert.equal(unboundStats.summary.totalTokens, 0, "R19-T02: unbound account summary MUST NOT mix Bot A/B/legacy");
      assert.equal(unboundStats.summary.calls, 0);
      assert.equal(unboundStats.recent.length, 0);
      assert.equal(unboundStats.legacyUnattributed.totalTokens, 50, "R19-T02: legacy unattributed reported separately");
      assert.equal(mem.getLastTokenUsage("g:1"), null, "R19-T02: getLastTokenUsage fails closed when unbound");
      const unboundClearDefault = mem.clearTokenUsage();
      assert.equal(unboundClearDefault.deleted, 0, "R19-T02: default clearTokenUsage with empty account is strict no-op");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage").get().n, 3);
      const unboundClearLegacy = mem.clearTokenUsage({ includeLegacy: true });
      assert.equal(unboundClearLegacy.deleted, 1, "R19-T02: includeLegacy deletes ONLY bot_id=''");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage").get().n, 2);
      const clearAllExplicit = mem.clearTokenUsage({ allAccounts: true });
      assert.equal(clearAllExplicit.deleted, 2, "R19-T02: explicit allAccounts:true clears remaining accounts");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage").get().n, 0);

      // R19-T03: Legacy chat_sessions context_tokens fallback MUST scope by bot_id (no cross-account or legacy bleed)!
      const sharedGroup = "group:123456";
      const nowCtx = Date.now();
      saveConfig({ ...loadConfig(), botQQ: botA });
      mem.upsertChatSession(sharedGroup, "conv-legacy-a", "default", 3, nowCtx);
      db.prepare("UPDATE chat_sessions SET context_tokens=NULL WHERE context_bot_id=? AND chat_key=?").run(botA, sharedGroup);
      mem.recordTokenUsage({
        botId: botB, ts: nowCtx, chatKey: sharedGroup, source: "chat",
        estimated: false, inputTokens: 4747, outputTokens: 10, totalTokens: 4757,
      });
      db.prepare("INSERT INTO token_usage (bot_id, ts, chat_key, model, backend, source, estimated, input_tokens, total_tokens) VALUES ('', ?, ?, 'm', 'acp', 'chat', 0, 9999, 9999)").run(nowCtx, sharedGroup);
      assert.equal(mem.getLastChatContextTokens(sharedGroup), 0, "R19-T03: Bot A MUST NOT read Bot B's 4747 or unattributed 9999 context tokens");
      mem.recordTokenUsage({
        botId: botA, ts: nowCtx, chatKey: sharedGroup, source: "chat",
        estimated: false, inputTokens: 2345, outputTokens: 15, totalTokens: 2360,
      });
      assert.equal(mem.getLastChatContextTokens(sharedGroup), 2345, "R19-T03: Bot A reads ONLY its own matching token_usage row");
    } finally {
      saveConfig(origCfg);
    }
  });

  await t.test("R19-T01 (SQLite e2e): 241 & 481 identical duplicates with legal no-op LLM converge monotonically across rounds without repeating prefixes", async () => {
    const db = mem.getDb();
    const scope = "group:123456";
    const dayBase = Date.parse("2027-01-01T10:00:00+08:00");
    const ins = db.prepare(`
      INSERT INTO memories (bot_id, scope, subject, about_qq, about_name, speaker_qq, memory_scope, content,
        importance, tier, status, source, said_at, created_at, event_start_at, event_status)
      VALUES (?, ?, '长跑者', ?, '长跑者', ?, '', ?, 3, 2, 'fact', 'rotation', ?, ?, 0, '')
    `);

    for (const total of [241, 481]) {
      db.prepare("DELETE FROM memories WHERE bot_id=?").run(bot);
      mem.setAppMeta(`weekly_mem_audit_vl_digests:${bot}`, "");
      const allIds = [];
      for (let i = 0; i < total; i++) {
        const ts = dayBase + i * 1000;
        const id = Number(ins.run(bot, scope, peer, peer, "每周日早上七点去公园慢跑十公里", ts, ts).lastInsertRowid);
        allIds.push(id);
      }
      const anchorId = allIds[allIds.length - 1];
      const firstId = allIds[0];

      const roundCalls = [];
      const roundVictimSets = [];
      const allSeenIds = new Set();
      let curRoundCalls = 0;
      let curRoundVictims = new Set();

      const auditor = createWeeklyMemoryAuditor({
        isAcpBackend: () => true,
        getAcpClient: () => ({
          createSession: async () => `r19-t01-${total}-${curRoundCalls + 1}`,
          prompt: async (_sid, text) => {
            curRoundCalls += 1;
            for (const m of text.matchAll(/^#(\d+)\s/gm)) {
              const id = Number(m[1]);
              allSeenIds.add(id);
              if (id !== anchorId) curRoundVictims.add(id);
            }
            return { text: JSON.stringify({ supersedeIds: [], updates: [], permanentSuggestions: [] }) };
          },
        }),
        cleanupOldConversation: async () => {},
        log: () => {},
      });

      const roundsToRun = total === 241 ? 3 : 4;
      for (let r = 0; r < roundsToRun; r++) {
        curRoundCalls = 0;
        curRoundVictims = new Set();
        const res = await auditor.runAuditNow({
          ...loadConfig(),
          dryRun: true,
          weeklyAuditCandidateMode: "vectorless",
          weeklyAuditVectorlessShadow: false,
        });
        assert.equal(res.ok, true, `R19-T01 (${total}, round ${r + 1}) ok`);
        roundCalls.push(curRoundCalls);
        roundVictimSets.push(curRoundVictims);
      }

      if (total === 241) {
        assert.deepEqual(roundCalls, [5, 1, 0], `R19-T01 (241): expected calls [5, 1, 0], got ${JSON.stringify(roundCalls)}`);
      } else {
        assert.deepEqual(roundCalls, [5, 5, 1, 0], `R19-T01 (481): expected calls [5, 5, 1, 0], got ${JSON.stringify(roundCalls)}`);
      }
      assert.equal(allSeenIds.size, total, `R19-T01 (${total}): ALL ${total} records MUST be sent for audit`);
      assert.equal(allSeenIds.has(firstId), true, `R19-T01 (${total}): oldest record #${firstId} MUST be audited`);

      // Verify ZERO repeated victims across rounds!
      const seenVictims = new Set();
      for (let r = 0; r < roundVictimSets.length; r++) {
        for (const vid of roundVictimSets[r]) {
          assert.equal(seenVictims.has(vid), false, `R19-T01 (${total}): victim #${vid} repeated in round ${r + 1}`);
          seenVictims.add(vid);
        }
      }
      assert.equal(seenVictims.size, total - 1, `R19-T01 (${total}): all ${total - 1} victims audited exactly once`);
    }
  });

  await t.test("R20-T01 (SQLite e2e): 230-item shared_clause clique (26,335 edges > 25,000) converges losslessly with ZERO repeated edges", async () => {
    const db = mem.getDb();
    const scope = "group:123456";
    const dayBase = Date.parse("2027-01-01T10:00:00+08:00");
    db.prepare("DELETE FROM memories WHERE bot_id=?").run(bot);
    mem.setAppMeta(`weekly_mem_audit_vl_digests:${bot}`, "");
    const ins = db.prepare(`
      INSERT INTO memories (bot_id, scope, subject, about_qq, about_name, speaker_qq, memory_scope, content,
        importance, tier, status, source, said_at, created_at, event_start_at, event_status)
      VALUES (?, ?, '团建员', ?, '团建员', ?, '', ?, 3, 2, 'fact', 'rotation', ?, ?, 0, '')
    `);
    const total = 230;
    const expectedTotalEdges = (total * (total - 1)) / 2; // 26,335 > 25,000
    for (let i = 0; i < total; i++) {
      const ts = dayBase + i * 1000;
      ins.run(bot, scope, peer, peer, `每周五固定参加游戏社活动。专属编号事项${i + 1}`, ts, ts);
    }

    let roundCalls = 0;
    const auditor = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => ({
        createSession: async () => `r20-t01-${roundCalls + 1}`,
        prompt: async () => {
          roundCalls += 1;
          return { text: JSON.stringify({ supersedeIds: [], updates: [], permanentSuggestions: [] }) };
        },
      }),
      cleanupOldConversation: async () => {},
      log: () => {},
    });

    const digestKey = `weekly_mem_audit_vl_digests:${bot}`;
    let prevCoveredCount = 0;
    let convergedRound = -1;
    for (let r = 1; r <= 240; r++) {
      roundCalls = 0;
      const res = await auditor.runAuditNow({
        ...loadConfig(),
        dryRun: true,
        weeklyAuditCandidateMode: "vectorless",
        weeklyAuditVectorlessShadow: false,
      });
      assert.equal(res.ok, true, `R20-T01 round ${r} ok`);
      const savedMap = JSON.parse(mem.getAppMeta(digestKey) || "{}");
      const entry = Object.values(savedMap)[0];
      if (roundCalls === 0) {
        assert.equal(Boolean(entry?.partial), false, "R20-T01: converged bucket must be marked complete (partial=false)");
        convergedRound = r;
        break;
      }
      if (entry?.partial) {
        const curCount = Number(entry.coveredCount || 0);
        assert.ok(curCount > prevCoveredCount, `R20-T01 round ${r}: coveredCount must strictly increase (${curCount} > ${prevCoveredCount})`);
        assert.ok(curCount <= expectedTotalEdges, `R20-T01 round ${r}: coveredCount (${curCount}) <= ${expectedTotalEdges}`);
        prevCoveredCount = curCount;
      }
    }
    assert.ok(convergedRound > 0, "R20-T01: 230-item clique (26,335 edges) MUST converge cleanly within 240 rounds");
    assert.ok(prevCoveredCount >= 25001, `R20-T01: proved lossless persistence past 25,000 edges (peak partial=${prevCoveredCount})`);

    // Final check round: 0 LLM calls!
    roundCalls = 0;
    const finalRes = await auditor.runAuditNow({
      ...loadConfig(),
      dryRun: true,
      weeklyAuditCandidateMode: "vectorless",
      weeklyAuditVectorlessShadow: false,
    });
    assert.equal(finalRes.ok, true);
    assert.equal(roundCalls, 0, "R20-T01: completed 230-item clique skips with 0 LLM calls");
  });

  await t.test("R20-T02 & R20-T04 (SQLite e2e): zero phantom billing on createSession rejection & group-public inline/hearsay cloud tags", async () => {
    const db = mem.getDb();
    const origCfg = loadConfig();

    // R20-T02: Real tasks.mjs + backgroundPrompt + shadowPool -> createSession rejection during preemption
    // AND normal primary+fallback createSession rejection MUST charge 0 attempts, 0 tokens, 0 pool calls!
    const { createScheduledTasks } = await import("../sidecars/gateway/lib/tasks.mjs");
    const { runBackgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");
    resetSharedShadowBudgetPools();
    const cfgShadow = { ...origCfg, botQQ: bot, dryRun: true, paused: false, memoryAuditMode: "shadow_compare", modelFamily: "gemini-4-carbon" };
    saveConfig(cfgShadow);
    db.prepare("DELETE FROM token_usage").run();
    try {
      let rejectCreate = null;
      let createStarted = null;
      const createStartedP = new Promise((r) => { createStarted = r; });
      let promptCalls = 0;
      const mockClient1 = {
        closed: false,
        createSession: () => {
          createStarted();
          return new Promise((_res, rej) => { rejectCreate = rej; });
        },
        closeSession: async () => {},
        prompt: async () => { promptCalls += 1; return { text: "{}" }; },
      };
      const tasks1 = createScheduledTasks({
        isAcpBackend: () => true,
        getAcpClient: () => mockClient1,
        cleanupOldConversation: async () => {},
        getSelfId: () => bot,
        log: () => {},
      });
      const aud1 = tasks1.buildFactAuditorForConfig(cfgShadow);
      await aud1.auditWriteFacts({ utterance: "我喜欢打羽毛球", claims: ["喜欢打羽毛球"] });
      await createStartedP;
      // Formal task arrives & preempts shadow; inside grace period, createSession rejects with ordinary Error!
      const formalP = runBackgroundPrompt(mockClient1, async () => ({ text: "formal-ok", requestSent: true }), {
        skipBusy: false,
        shadowCancelGraceMs: 200,
      });
      rejectCreate(new Error("transient session init failed"));
      const formalRes = await formalP;
      await aud1.flushShadows();
      assert.equal(formalRes.text, "formal-ok");
      assert.equal(promptCalls, 0);
      const m1 = aud1.getMetrics();
      assert.equal(m1.shadow.providerAttempts, 0, "R20-T02 (preempt create reject): 0 providerAttempts");
      assert.equal(m1.shadow.fallbackAttempts, 0, "R20-T02 (preempt create reject): 0 fallbackAttempts");
      assert.equal(m1.shadowEstimatedTokens, 0, "R20-T02 (preempt create reject): 0 shadowEstimatedTokens");
      assert.equal(m1.shadowPoolStats.windowCalls, 0, "R20-T02 (preempt create reject): 0 pool windowCalls");
      assert.equal(m1.shadowPoolStats.windowTokens, 0, "R20-T02 (preempt create reject): 0 pool windowTokens");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage").get().n, 0, "R20-T02: 0 SQLite token_usage rows");

      // Normal primary + fallback createSession rejection (not preempted!) -> STILL 0 attempts / 0 tokens / 0 pool!
      resetSharedShadowBudgetPools();
      const mockClient2 = {
        closed: false,
        createSession: async () => { throw new Error("acp worker down"); },
        closeSession: async () => {},
        prompt: async () => { promptCalls += 1; return { text: "{}" }; },
      };
      const tasks2 = createScheduledTasks({
        isAcpBackend: () => true,
        getAcpClient: () => mockClient2,
        cleanupOldConversation: async () => {},
        getSelfId: () => bot,
        log: () => {},
      });
      const aud2 = tasks2.buildFactAuditorForConfig(cfgShadow);
      await aud2.auditWriteFacts({ utterance: "我喜欢喝乌龙茶", claims: ["喜欢喝乌龙茶"] });
      await aud2.flushShadows();
      const m2 = aud2.getMetrics();
      assert.equal(m2.shadow.providerAttempts, 0, "R20-T02 (normal primary+fallback create reject): 0 providerAttempts");
      assert.equal(m2.shadow.fallbackAttempts, 0, "R20-T02 (normal primary+fallback create reject): 0 fallbackAttempts");
      assert.equal(m2.shadowEstimatedTokens, 0, "R20-T02 (normal primary+fallback create reject): 0 shadowEstimatedTokens");
      assert.equal(m2.shadowPoolStats.windowCalls, 0, "R20-T02 (normal create reject): 0 pool windowCalls");
      assert.equal(m2.shadowPoolStats.windowTokens, 0, "R20-T02 (normal create reject): 0 pool windowTokens");

      // P1-5: Pre-submit abort from client.prompt (requestSent: false) -> 0 attempts & 0 pool charge!
      resetSharedShadowBudgetPools();
      const mockClient3 = {
        closed: false,
        createSession: async () => "pre-abort-sid",
        closeSession: async () => {},
        prompt: async () => ({ text: "", aborted: true, timedOut: false, alreadySentViaTool: false, requestSent: false, usage: null }),
      };
      const tasks3 = createScheduledTasks({
        isAcpBackend: () => true,
        getAcpClient: () => mockClient3,
        cleanupOldConversation: async () => {},
        getSelfId: () => bot,
        log: () => {},
      });
      const aud3 = tasks3.buildFactAuditorForConfig(cfgShadow);
      await aud3.auditWriteFacts({ utterance: "我周末去爬山", claims: ["周末去爬山"] });
      await aud3.flushShadows();
      const m3 = aud3.getMetrics();
      assert.equal(m3.shadow.providerAttempts, 0, "P1-5: pre-submit abort charges 0 providerAttempts");
      assert.equal(m3.shadowPoolStats.windowCalls, 0, "P1-5: pre-submit abort refunds pool windowCalls");
      assert.equal(m3.shadowPoolStats.windowTokens, 0, "P1-5: pre-submit abort refunds pool windowTokens");

      // R21-1 positive control: actual sent shadow request with usage=20 MUST retain 1 call & 20 tokens in live shadowPoolStats!
      resetSharedShadowBudgetPools();
      const mockClientPos = {
        closed: false,
        createSession: async () => "pos-sid",
        closeSession: async () => {},
        prompt: async () => ({
          text: JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] }),
          requestSent: true,
          usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
        }),
      };
      const tasksPos = createScheduledTasks({
        isAcpBackend: () => true,
        getAcpClient: () => mockClientPos,
        cleanupOldConversation: async () => {},
        getSelfId: () => bot,
        log: () => {},
      });
      const audPos = tasksPos.buildFactAuditorForConfig(cfgShadow);
      await audPos.auditWriteFacts({ utterance: "我喜欢喝美式", claims: ["喜欢喝美式"] });
      await audPos.flushShadows();
      const mPos = audPos.getMetrics();
      assert.equal(mPos.shadow.providerAttempts, 1, "R21-1 positive control: real request counts 1 providerAttempt");
      assert.equal(mPos.shadowPoolStats.windowCalls, 1, "R21-1 positive control: real shadowPoolStats records 1 windowCall");
      assert.equal(mPos.shadowPoolStats.windowTokens, 20, "R21-1 positive control: real shadowPoolStats records 20 windowTokens");

      // R20-T04 (P0-1 + P1-4): Group-public <mem:...|群公共|...> MUST NOT be rejected by first-person Qwen3-4B in local/shadow_compare!
      const { sendFormattedQQMessage } = await import("../shared/outbound.mjs");
      db.prepare("DELETE FROM memories WHERE bot_id=? AND scope='group:123456'").run(bot);
      db.prepare("DELETE FROM pending_inline_memories WHERE bot_id=?").run(bot);
      saveConfig({ ...origCfg, botQQ: bot, dryRun: false, paused: false, allowAllGroups: true, memoryAuditMode: "local" });
      await sendFormattedQQMessage({
        targetType: "group",
        targetId: "123456",
        text: "<mem:重要|群公共|群里每周六组织线下桌游>",
        isOwner: false,
        allowInlineMemory: true,
        batchItems: [{ senderId: peer, senderName: "桌游君", text: "咱们群里每周六组织线下桌游吧" }],
      });
      const savedLocalGroup = db.prepare("SELECT content, memory_scope FROM memories WHERE bot_id=? AND scope='group:123456' AND obsolete=0").all(bot);
      assert.equal(savedLocalGroup.length, 1, "P0-1 (local): human-evidenced group-public inline memory commits directly instead of being killed by 1st-person 4B");
      assert.equal(savedLocalGroup[0].memory_scope, "group");

      // Also verify drainPendingInlineMemories in local mode never calls 1st-person verifyFn on group-public rows!
      let localVerifyCalledForGroup = 0;
      mem.enqueuePendingInlineMemory({
        scope: "group:123456", subject: "群公共", aboutQQ: "", aboutName: "", speakerQQ: peer,
        memoryScope: "group", content: "群里每周日分享电影清单", evidenceText: "以后咱们群里每周日分享电影清单",
        forgetVersion: String(mem.getForgetVersion()), botId: bot,
      });
      const localDrainRes = await drainPendingInlineMemories({
        cfg: { ...loadConfig(), memoryAuditMode: "local" },
        verifyFn: async () => { localVerifyCalledForGroup += 1; return []; },
      });
      assert.equal(localVerifyCalledForGroup, 0, "P0-1: local drain MUST NOT call 1st-person verifyFn on group-public row");
      assert.equal(localDrainRes.saved, 1, "P0-1: group-public pending row commits cleanly in local mode");

      // P1-4: shadow_compare approves group-public & hearsay third-party without 1st-person localWriteFn AND tags cloud prompt with [scope=group] & [status=hearsay]!
      let localShadowCalls = 0;
      const seenCloudPrompts = [];
      const shadowTagAud = createFactAuditor({
        mode: "shadow_compare",
        awaitShadow: true,
        localWriteFn: async () => { localShadowCalls += 1; return []; },
        cloudAuditFn: async (prompt) => {
          seenCloudPrompts.push(prompt);
          return JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] });
        },
      });
      const gRes = await shadowTagAud.auditWriteFacts({
        utterance: "咱们群里禁止发广告",
        speakerName: "群友甲",
        claims: [{ candidateId: "g1", claim: "群里禁止发广告", memoryScope: "group" }],
      });
      const hRes = await shadowTagAud.auditWriteFacts({
        utterance: "听说小明下周要去深圳入职",
        speakerName: "小红",
        claims: [{ candidateId: "h1", claim: "小明下周要去深圳入职", status: "hearsay", thirdParty: true }],
      });
      await shadowTagAud.flushShadows();
      assert.equal(localShadowCalls, 0, "P1-4: localWriteFn never called for group-public or third-party claims");
      assert.equal(gRes.decisions[0].decision, "approve");
      assert.equal(hRes.decisions[0].decision, "approve");
      assert.equal(seenCloudPrompts.length, 2, "P1-4: cloud shadow telemetry runs on BOTH group-public and hearsay claims");
      assert.ok(seenCloudPrompts[0].includes("[scope=group]"), "P1-4: cloud prompt tags group-public claim with [scope=group]");
      assert.ok(seenCloudPrompts[1].includes("[status=hearsay]"), "P1-4: cloud prompt tags hearsay claim with [status=hearsay]");
    } finally {
      saveConfig(origCfg);
    }
  });
});

// ============================================================================
// Codex Round 16 Pure Unit Matrix (R16-T01, R16-T02, R16-T12, R16-T14, R16-T15)
// ============================================================================

test("R16-T01, R16-T02, R16-T14, R16-T15: batch boundary sizes (59/60/61/120/121), oversized overlapping chain, 1,200-item bounded scale, and packed-batch coverage truth", () => {
  const day0 = Date.parse("2027-01-02T07:00:00+08:00");

  // R16-T01: Exact duplicate sizes 59, 60, 61, 120, 121
  for (const n of [59, 60, 61, 120, 121]) {
    const pool = Array.from({ length: n }, (_, i) => mkMem(i + 1, "每周四下午固定去健身房练力量", {
      said_at: day0 + i * 1000,
      created_at: day0 + i * 1000,
    }));
    const sel = selectVectorlessWeeklyAuditCandidates(pool, { nowMs: day0, includeLexicalNear: false });
    const plan = packVectorlessAuditPlan(sel, 60);
    assert.equal(plan.incompleteBuckets.length, 0, `R16-T01 (n=${n}): all duplicates fit within budget with 0 incomplete buckets`);
    assert.equal(plan.uncoveredRelationCount, 0);
    for (const b of plan.batches) {
      assert.ok(b.items.length <= 60, `R16-T01 (n=${n}): batch size <= 60`);
      const idSet = new Set(b.items.map(r => r.id));
      assert.ok(b.relations.length > 0, `R16-T01 (n=${n}): NO zero-relation batch allowed`);
      for (const rel of b.relations) {
        assert.ok(idSet.has(rel.a) && idSet.has(rel.b), `R16-T01 (n=${n}): every relation endpoint MUST exist inside THIS batch`);
      }
    }
    // Packed executable ops MUST include superseding ALL (n - 1) older duplicates toward canonical keeper #n!
    const packed = extractPackedBatchPairsAndEligibleOps(plan.batches);
    for (let oldId = 1; oldId < n; oldId++) {
      assert.ok(packed.ops.has(`supersede_dup:${oldId}->${n}`), `R16-T01 (n=${n}): executable op ${oldId}->${n} MUST exist in packed batches`);
    }
  }

  // R16-T02: Oversized general overlapping chain of 65 items (A0~A1~A2...~A64)
  const chain65 = [];
  for (let i = 0; i < 65; i++) {
    chain65.push(mkMem(2000 + i, `独立子句段落甲${i}。独立子句段落甲${i + 1}`, { said_at: day0 + i * 1000 }));
  }
  const sel65 = selectVectorlessWeeklyAuditCandidates(chain65, { nowMs: day0, maxClusters: 100, includeLexicalNear: false });
  const plan65 = packVectorlessAuditPlan(sel65, 60);
  assert.ok(plan65.batches.length >= 2);
  assert.ok(plan65.uncoveredRelationCount > 0, "R16-T02: cross-chunk uncovered relations explicitly counted");
  assert.ok(plan65.incompleteBuckets.length >= 1, "R16-T02: bucket with cross-chunk uncovered relations MUST enter incompleteBuckets");
  for (const b of plan65.batches) {
    assert.ok(b.items.length <= 60);
    const idSet = new Set(b.items.map(r => r.id));
    for (const rel of b.relations) {
      assert.ok(idSet.has(rel.a) && idSet.has(rel.b), "R16-T02: strict endpoint containment");
      assert.equal(Math.abs(rel.a - rel.b), 1, "R16-T02: zero transitive false links");
    }
    if (idSet.has(2000) && idSet.has(2002)) {
      assert.equal(hasDirectAuditRelation(b, 2000, 2002), false, "R16-T02: non-neighbors NEVER get direct relation");
    }
  }

  // R16-T14: 1,200 identical duplicates in one bucket -> bounded CPU/RAM/relations + explicitly marked pending/truncated!
  const giant1200 = Array.from({ length: 1200 }, (_, i) => mkMem(5000 + i, "超大重复集群压力测试完整语句", {
    said_at: day0 + i * 100,
    created_at: day0 + i * 100,
  }));
  const tStart = performance.now();
  const sel1200 = selectVectorlessWeeklyAuditCandidates(giant1200, { nowMs: day0, includeLexicalNear: false });
  const plan1200 = packVectorlessAuditPlan(sel1200, 60);
  const elapsed1200 = performance.now() - tStart;
  assert.ok(elapsed1200 < 1500, `R16-T14: 1,200-item duplicate cluster stayed fast (${elapsed1200.toFixed(1)}ms)`);
  assert.ok(sel1200.totalRelationsBuilt <= 240, `R16-T14: bounded relations (${sel1200.totalRelationsBuilt})`);
  assert.equal(sel1200.budgetTruncated, true, "R16-T14: over-budget cluster MUST set budgetTruncated=true");
  assert.ok(plan1200.incompleteBuckets.length >= 1, "R16-T14: truncated bucket MUST remain incomplete/pending");

  // R16-T15: Comparator computes coverage on ACTUALLY PACKED batches (`coverageBasis === "packed_batches"`),
  // catching truncation honestly (never reporting commitCoverageComplete: true when budget truncated!)
  const cmp1200 = compareVectorVsVectorlessCandidates(giant1200, {
    vectorSelectorFn: (pool) => ({ junkItems: [], unembeddedItems: [], clusters: [{ maxSim: 1, items: pool.slice(0, 60) }] }),
    packBatchesFn: packAuditBatches,
    vectorlessOpts: { nowMs: day0, includeLexicalNear: false },
  });
  assert.equal(cmp1200.coverageBasis, "packed_batches");
  assert.equal(cmp1200.vectorlessBudgetTruncated, true);
  assert.equal(cmp1200.commitCoverageComplete, false, "R16-T15: budget-truncated run MUST NOT report commitCoverageComplete:true");
});

test("R16-T12: shared cross-instance shadow budget pool enforces global concurrency and per-window call/token limits", async () => {
  const pool = createShadowBudgetPool({
    maxInFlight: 2,
    maxCallsPerWindow: 3,
    maxTokensPerWindow: 100_000,
    windowMs: 60_000,
  });
  let currentRunning = 0;
  let maxObservedRunning = 0;
  let cloudExecuted = 0;
  const slowCloud = async () => {
    currentRunning += 1;
    maxObservedRunning = Math.max(maxObservedRunning, currentRunning);
    cloudExecuted += 1;
    await new Promise(r => setTimeout(r, 60));
    currentRunning -= 1;
    return {
      text: JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "ok" }] }),
      usage: { inputTokens: 50, cachedReadTokens: 10, outputTokens: 20, totalTokens: 80 },
    };
  };

  // Three SEPARATE auditor instances sharing the EXACT SAME shadow budget pool!
  const audA = createFactAuditor({ mode: "shadow_compare", awaitShadow: false, shadowPool: pool, localWriteFn: async () => [1], cloudAuditFn: slowCloud });
  const audB = createFactAuditor({ mode: "shadow_compare", awaitShadow: false, shadowPool: pool, localWriteFn: async () => [1], cloudAuditFn: slowCloud });
  const audC = createFactAuditor({ mode: "shadow_compare", awaitShadow: false, shadowPool: pool, localWriteFn: async () => [1], cloudAuditFn: slowCloud });

  // Launch 3 concurrent shadow jobs -> maxInFlight=2 MUST drop the 3rd immediately!
  const [rA, rB, rC] = await Promise.all([
    audA.auditWriteFacts({ utterance: "A", claims: ["A"] }),
    audB.auditWriteFacts({ utterance: "B", claims: ["B"] }),
    audC.auditWriteFacts({ utterance: "C", claims: ["C"] }),
  ]);
  assert.equal(rA.shadowPending, true);
  assert.equal(rB.shadowPending, true);
  assert.equal(rC.shadowPending, false, "R16-T12: 3rd concurrent instance MUST be dropped by shared maxInFlight=2");
  await Promise.all([audA.flushShadows(), audB.flushShadows(), audC.flushShadows()]);
  assert.equal(maxObservedRunning, 2, "R16-T12: global concurrency never exceeded 2");

  // Launch 2 more -> only 1 allowed by maxCallsPerWindow=3 (total 2 + 1 = 3), 2nd dropped!
  const rD = await audA.auditWriteFacts({ utterance: "D", claims: ["D"] });
  await audA.flushShadows();
  const rE = await audB.auditWriteFacts({ utterance: "E", claims: ["E"] });
  await audB.flushShadows();
  assert.equal(rD.shadowPending, true);
  assert.equal(rE.shadowPending, false, "R16-T12: shared window call cap (3) drops excess shadow work across instances");
  assert.equal(cloudExecuted, 3);
  assert.equal(pool.getStats().totalGranted, 3);
  assert.equal(pool.getStats().totalDropped, 2);
});

// ============================================================================
// Codex Round 15 Pure Unit Matrix: Step 3 (S3-T01 .. S3-T04, S3-T08, S3-T09, S3-T11)
// ============================================================================

test("Step 3 S3-T01..S3-T04, S3-T08, S3-T09, S3-T11: duplicate input ID collision, strict JSON/type validation, partial batch counts, sourceLogIds binding, and non-blocking shadow_compare", async () => {
  // S3-T01: Duplicate input candidateId NEVER shares approval!
  let cloudCalledForCollision = false;
  const collisionAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => {
      cloudCalledForCollision = true;
      return JSON.stringify({ decisions: [{ id: "x", decision: "approve" }, { id: "c1", decision: "approve" }] });
    },
  });
  const colRes = await collisionAuditor.auditWriteFacts({
    botId: "10000001",
    scope: "group:123456",
    utterance: "A",
    claims: [
      { candidateId: "x", claim: "A" },
      { candidateId: "x", claim: "B" },
    ],
  });
  assert.equal(cloudCalledForCollision, false, "S3-T01: all-colliding input batch must never invoke cloud approval");
  assert.equal(colRes.ok, false);
  assert.equal(colRes.complete, false);
  assert.equal(colRes.unknownCount, 2);
  assert.equal(colRes.decisions[0].decision, "unknown");
  assert.equal(colRes.decisions[1].decision, "unknown");
  assert.equal(colRes.decisions[0].reason, "duplicate_input_candidate_id");
  assert.equal(colRes.decisions[1].reason, "duplicate_input_candidate_id");
  assert.notEqual(colRes.decisions[0].evidenceDigest, colRes.decisions[1].evidenceDigest, "S3-T01: each candidate retains its own distinct digest");

  // S3-T02: Non-string decision types (array, boolean, object, number) and non-string id ALWAYS resolve to unknown!
  const typeAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => JSON.stringify({
      decisions: [
        { id: "c1", decision: ["approve"] },
        { id: "c2", decision: true },
        { id: "c3", decision: { v: "approve" } },
        { id: 4, decision: "approve" },
      ],
    }),
  });
  const typeRes = await typeAuditor.auditWriteFacts({
    utterance: "测试原文",
    claims: ["事实1", "事实2", "事实3", "事实4"],
  });
  assert.equal(typeRes.ok, false);
  assert.equal(typeRes.complete, false);
  assert.equal(typeRes.approvedCount, 0);
  assert.equal(typeRes.unknownCount, 4);
  for (const d of typeRes.decisions) {
    assert.equal(d.decision, "unknown", "S3-T02: non-string decision/id MUST fail closed to unknown");
  }

  // S3-T03: Partial batch (1 approve, 1 reject, 1 missing -> unknown)
  const partialAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => JSON.stringify({
      decisions: [
        { id: "c1", decision: "approve", reason: "明确支持" },
        { id: "c2", decision: "reject", reason: "否定词丢失" },
      ],
    }),
  });
  const partRes = await partialAuditor.auditWriteFacts({
    utterance: "我喜欢喝茶，不喝咖啡",
    claims: ["喜欢喝茶", "喜欢喝咖啡", "缺失的第三条"],
  });
  assert.equal(partRes.ok, false, "S3-T03: incomplete batch must have ok=false");
  assert.equal(partRes.complete, false);
  assert.equal(partRes.approvedCount, 1);
  assert.equal(partRes.rejectedCount, 1);
  assert.equal(partRes.unknownCount, 1);
  assert.equal(partRes.decisions[0].decision, "approve");
  assert.equal(partRes.decisions[1].decision, "reject");
  assert.equal(partRes.decisions[2].decision, "unknown");

  // S3-T04: Same text but different sourceLogIds -> digest changes -> old decision invalidated!
  const dLog1 = computeWriteEvidenceDigest({
    botId: "10000001", scope: "group:123456", speakerQQ: "1", aboutQQ: "1",
    utterance: "我喜欢猫", claim: "喜欢猫", candidateId: "c1", sourceLogIds: [101],
  });
  const dLog2 = computeWriteEvidenceDigest({
    botId: "10000001", scope: "group:123456", speakerQQ: "1", aboutQQ: "1",
    utterance: "我喜欢猫", claim: "喜欢猫", candidateId: "c1", sourceLogIds: [202],
  });
  assert.notEqual(dLog1, dLog2, "S3-T04: different sourceLogIds MUST produce different digests");

  // S3-T11: Truncated, aborted, multi-object JSON, and trailing garbage ALWAYS fail closed!
  assert.equal(parseStrictAuditJson('{"decision":"approve"} {"decision":"reject"}').ok, false);
  assert.equal(parseStrictAuditJson('{"decisions":[{"id":"c1","decision":"approve"').ok, false);
  assert.equal(parseStrictAuditJson({ text: '{"decision":"approve"}', truncated: true }).ok, false);
  assert.equal(parseStrictAuditJson({ text: '{"decision":"approve"}', aborted: true }).ok, false);
  const badEnvelopeAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => ({ text: '{"decision":"approve"}', timedOut: true, usage: { inputTokens: 120, outputTokens: 5 } }),
  });
  const badRev = await badEnvelopeAuditor.auditRevision({ targetId: 1, op: "update", utterance: "u", oldFact: "o", newFact: "n" });
  assert.equal(badRev.decision.decision, "unknown", "S3-T11: timedOut envelope MUST never approve");
  assert.equal(badEnvelopeAuditor.getMetrics().cloudAbortedCalls, 1);
  assert.equal(badEnvelopeAuditor.getMetrics().cloudReportedInputTokens, 120);

  // S3-T09: Non-blocking shadow_compare (awaitShadow: false) returns formal local decision immediately!
  let shadowFinished = false;
  const nonBlockAuditor = createFactAuditor({
    mode: "shadow_compare",
    awaitShadow: false,
    localWriteFn: async () => [1],
    cloudAuditFn: async () => {
      await new Promise(r => setTimeout(r, 150));
      shadowFinished = true;
      return JSON.stringify({ decisions: [{ id: "c1", decision: "reject", reason: "slow cloud" }] });
    },
  });
  const nbStart = performance.now();
  const nbRes = await nonBlockAuditor.auditWriteFacts({ utterance: "测试", claims: ["测试事实"] });
  const nbElapsed = performance.now() - nbStart;
  assert.equal(nbRes.backend, "local");
  assert.equal(nbRes.decisions[0].decision, "approve");
  assert.equal(nbRes.shadowPending, true);
  assert.equal(shadowFinished, false, "S3-T09: formal write must return BEFORE slow cloud shadow completes");
  assert.ok(nbElapsed < 100, `S3-T09: non-blocking shadow returned in ${nbElapsed.toFixed(1)}ms`);
  await nonBlockAuditor.flushShadows();
  assert.equal(shadowFinished, true);
  assert.equal(nonBlockAuditor.getMetrics().shadowTotals.localApproveCloudReject, 1);
});

// ============================================================================
// Codex Round 17 Full Regression Matrix (R17-T01..T07, R17-T09, R17-T10, R17-T12 + S2/S3 P0s)
// ============================================================================

test("R17-T01..R17-T07 & S2-P0-2/S2-P1-5: event isolation, Pareto multi-keeper anchors, strict commitCoverageComplete, mixed T0+T2 digest parity, and multi-round 65-chain progress", () => {
  const day1 = Date.parse("2027-01-01T14:00:00+08:00");
  const day2 = Date.parse("2027-01-02T14:00:00+08:00");

  // R17-T01: Identical text, different event_start_at -> 0 clusters, 0 ops in BOTH vector & vectorless!
  const diffDatePool = [
    mkMem(1, "参加了一场国际象棋比赛", { event_start_at: day1, event_status: "happened", said_at: day1, created_at: day1, embeddingVec: [1, 0] }),
    mkMem(2, "参加了一场国际象棋比赛", { event_start_at: day2, event_status: "happened", said_at: day2, created_at: day2, embeddingVec: [1, 0] }),
  ];
  assert.equal(selectVectorlessWeeklyAuditCandidates(diffDatePool, { nowMs: day2, includeLexicalNear: false }).clusters.length, 0, "R17-T01 (vl): different event dates never cluster");
  assert.equal(selectWeeklyAuditCandidates(diffDatePool).clusters.length, 0, "R17-T01 (vec): different event dates never cluster");

  // R17-T02: Identical text & date, different event_status -> 0 clusters!
  const diffStatusPool = [
    mkMem(3, "下周去参加编程竞赛", { event_start_at: day2, event_status: "planned", said_at: day1, created_at: day1, embeddingVec: [1, 0] }),
    mkMem(4, "下周去参加编程竞赛", { event_start_at: day2, event_status: "cancelled", said_at: day2, created_at: day2, embeddingVec: [1, 0] }),
  ];
  assert.equal(selectVectorlessWeeklyAuditCandidates(diffStatusPool, { nowMs: day2, includeLexicalNear: false }).clusters.length, 0, "R17-T02 (vl): different event_status never cluster");
  assert.equal(selectWeeklyAuditCandidates(diffStatusPool).clusters.length, 0, "R17-T02 (vec): different event_status never cluster");

  // R17-T03: Plain preference vs dated event with identical text -> 0 clusters!
  const plainVsEventPool = [
    mkMem(5, "每周六去打羽毛球", { said_at: day1, created_at: day1, embeddingVec: [1, 0] }),
    mkMem(6, "每周六去打羽毛球", { event_start_at: day2, event_status: "planned", said_at: day2, created_at: day2, embeddingVec: [1, 0] }),
  ];
  assert.equal(selectVectorlessWeeklyAuditCandidates(plainVsEventPool, { nowMs: day2, includeLexicalNear: false }).clusters.length, 0, "R17-T03 (vl): plain vs event never cluster");
  assert.equal(selectWeeklyAuditCandidates(plainVsEventPool).clusters.length, 0, "R17-T03 (vec): plain vs event never cluster");

  // R17-T04: 61 duplicates where oldest id=1 has importance=5 and ids=2..61 have importance=3 (increasing ts)
  const stratPool = [
    mkMem(1, "平时周末喜欢去图书馆看书", { importance: 5, said_at: day1, created_at: day1 }),
    ...Array.from({ length: 60 }, (_, i) => mkMem(i + 2, "平时周末喜欢去图书馆看书", {
      importance: 3, said_at: day1 + (i + 1) * 1000, created_at: day1 + (i + 1) * 1000,
    })),
  ];
  const stratSel = selectVectorlessWeeklyAuditCandidates(stratPool, { nowMs: day2, includeLexicalNear: false });
  const stratPlan = packVectorlessAuditPlan(stratSel, 60);
  const stratOps = extractPackedBatchPairsAndEligibleOps(stratPlan.batches);
  assert.equal(stratPlan.incompleteBuckets.length, 0);
  assert.equal(stratPlan.uncoveredRelationCount, 0);
  assert.equal(stratOps.ops.size, 59, "R17-T04: ALL 59 lower-importance duplicates (ids 2..60) get valid supersede_dup -> 61");
  for (let id = 2; id <= 60; id++) {
    assert.ok(stratOps.ops.has(`supersede_dup:${id}->61`), `R17-T04: id=${id} validly replaceable by 61`);
  }
  assert.equal(stratOps.ops.has("supersede_dup:1->61"), false, "R17-T04: oldest imp=5 id=1 is NEVER superseded");

  // R17-T05: Multi-tier (T2 vs T3) + multi-importance (3 vs 5) + multi-timestamp -> every replaceable victim has valid keeper!
  const multiStrataPool = [
    mkMem(1, "经常在实验室写代码", { tier: 1, importance: 5, said_at: day1, created_at: day1 }), // oldest highest tier+imp (undominated)
    ...Array.from({ length: 35 }, (_, i) => mkMem(i + 2, "经常在实验室写代码", {
      tier: 2, importance: 4, said_at: day1 + (i + 1) * 1000, created_at: day1 + (i + 1) * 1000,
    })),
    ...Array.from({ length: 35 }, (_, i) => mkMem(i + 37, "经常在实验室写代码", {
      tier: 3, importance: 3, said_at: day1 + (i + 50) * 1000, created_at: day1 + (i + 50) * 1000,
    })),
  ];
  const msSel = selectVectorlessWeeklyAuditCandidates(multiStrataPool, { nowMs: day2, includeLexicalNear: false });
  const msPlan = packVectorlessAuditPlan(msSel, 60);
  const msOps = extractPackedBatchPairsAndEligibleOps(msPlan.batches);
  // 34 victims in T2/imp4 (2..35 -> 36) + 34 victims in T3/imp3 (37..70 -> 71) = 68 valid supersede_dup ops!
  assert.equal(msOps.ops.size, 68, "R17-T05: every replaceable item across all strata has a valid keeper anchor");

  // R17-T06: actualCommittedOperationCoverage.complete === false forces commitCoverageComplete === false!
  const smallDup = [
    mkMem(10, "喜欢喝拿铁咖啡", { said_at: day1, created_at: day1 }),
    mkMem(11, "喜欢喝拿铁咖啡", { said_at: day2, created_at: day2 }),
  ];
  const cmpUnmatched = compareVectorVsVectorlessCandidates(smallDup, {
    vectorSelectorFn: selectWeeklyAuditCandidates,
    vectorlessOpts: { nowMs: day2, includeLexicalNear: false },
    actualCommittedOps: ["supersede_dup:999->1000"],
  });
  assert.equal(cmpUnmatched.actualCommitCoverageEvaluated, true);
  assert.equal(cmpUnmatched.actualCommitCoverageComplete, false);
  assert.equal(cmpUnmatched.commitCoverageComplete, false, "R17-T06: uncovered actual committed op MUST force commitCoverageComplete=false");

  // R17-T07: maxClusters:0 pending bucket MUST force commitCoverageComplete=false!
  const cmpPending = compareVectorVsVectorlessCandidates(smallDup, {
    vectorSelectorFn: () => ({ junkItems: [], clusters: [], unembeddedItems: [], totalCandidates: 0 }),
    vectorlessOpts: { nowMs: day2, maxClusters: 0, includeLexicalNear: false },
  });
  assert.ok(cmpPending.vectorlessPendingBucketCount >= 1);
  assert.equal(cmpPending.commitCoverageComplete, false, "R17-T07: maxClusters truncation MUST force commitCoverageComplete=false");

  // S2-P1-5: 61-item exact-dup star vs vector batches reports 0 missedOps & commitCoverageComplete=true!
  const dup61 = Array.from({ length: 61 }, (_, i) => mkMem(i + 1, "每周二去操场夜跑五公里", {
    said_at: day1 + i * 1000, created_at: day1 + i * 1000,
  }));
  const cmp61 = compareVectorVsVectorlessCandidates(dup61, {
    vectorSelectorFn: selectWeeklyAuditCandidates,
    vectorlessOpts: { nowMs: day2, includeLexicalNear: false },
  });
  assert.equal(cmp61.eligibleOperationCoverageComplete, true, "S2-P1-5: 61-item star anchor validly covers all vector duplicate victims");
  assert.equal(cmp61.commitCoverageComplete, true);

  // S2-P0-2: Mixed bucket with T0 permanent row + T2 auditable rows hits cross-week skip cache!
  const mixedBucketPool = [
    mkMem(200, "永久基础设定信息", { tier: 0, said_at: day1, created_at: day1 }),
    mkMem(201, "平时喜欢吃番茄炒蛋", { tier: 2, said_at: day1, created_at: day1 }),
    mkMem(202, "周末爱看科幻电影", { tier: 2, said_at: day1, created_at: day1 }),
  ];
  const mixRun1 = selectVectorlessWeeklyAuditCandidates(mixedBucketPool, { nowMs: day1, includeLexicalNear: false });
  const mixRun2 = selectVectorlessWeeklyAuditCandidates(mixedBucketPool, {
    nowMs: day2, includeLexicalNear: false, previousBucketDigests: mixRun1.completedBucketDigests,
  });
  assert.equal(mixRun2.skippedUnchangedBuckets, 1, "S2-P0-2: bucket containing T0 permanent row MUST skip cleanly on unchanged rerun");

  // Multi-round 65-item chain convergence (R16-1): 55 connected chain nodes + 12 duplicate copies = 67 items in 1 component!
  // Round 1 deduplicates duplicates inside chunks -> shrinks to 55 <= 60 -> Round 2 converges with 0 uncovered!
  let chainItems = Array.from({ length: 55 }, (_, i) => mkMem(i + 1, `链条节点${i}。链条节点${i + 1}`, {
    said_at: day1 + i * 1000, created_at: day1 + i * 1000,
  }));
  for (let k = 0; k < 12; k++) {
    chainItems.push(mkMem(56 + k, chainItems[k].content, {
      said_at: day1 + (56 + k) * 1000, created_at: day1 + (56 + k) * 1000,
    }));
  }
  const r1Plan = packVectorlessAuditPlan(selectVectorlessWeeklyAuditCandidates(chainItems, { nowMs: day2, includeLexicalNear: false }), 60);
  assert.ok(r1Plan.uncoveredRelationCount > 0 && r1Plan.incompleteBuckets.length >= 1, "Round 1 flags cross-chunk uncovered relations");
  const r1Removed = new Set();
  for (const b of r1Plan.batches) {
    const ops = extractPackedBatchPairsAndEligibleOps([b]);
    for (const op of ops.ops.values()) {
      if (op.op === "supersede_dup") r1Removed.add(op.fromId);
    }
  }
  assert.ok(r1Removed.size >= 8, `Round 1 makes real dedup progress inside chunks (removed=${r1Removed.size})`);
  chainItems = chainItems.filter((r) => !r1Removed.has(r.id));
  const r2Plan = packVectorlessAuditPlan(selectVectorlessWeeklyAuditCandidates(chainItems, { nowMs: day2, includeLexicalNear: false }), 60);
  assert.equal(r2Plan.uncoveredRelationCount, 0, "Round 2 converges with 0 uncovered relations");
  assert.equal(r2Plan.incompleteBuckets.length, 0, "Round 2 completes bucket cleanly");
});

test("R17-T09, R17-T10 & S3-P1-7: cross-window budget settlement, formal preemption over shadow, and skipBusy non-charge", async () => {
  // R17-T09: Old-window ticket release MUST NOT credit tokens to a NEW window!
  let now = 0;
  const winPool = createShadowBudgetPool({
    maxInFlight: 4,
    maxCallsPerWindow: 10,
    maxTokensPerWindow: 100,
    windowMs: 100,
    nowFn: () => now,
  });
  const tA = winPool.tryAcquire({ estimatedTokens: 90 });
  assert.equal(tA.granted, true);
  now = 101; // Roll into new window!
  const tB = winPool.tryAcquire({ estimatedTokens: 100 });
  assert.equal(tB.granted, true);
  // Old ticket A completes with actual=10 (< reserved=90): MUST NOT subtract 80 from new window!
  winPool.release({ windowId: tA.windowId, reservedTokens: tA.reservedTokens, actualTokens: 10 });
  assert.equal(winPool.getStats().windowTokens, 100, "R17-T09: new window tokens must stay 100");
  assert.equal(winPool.tryAcquire({ estimatedTokens: 80 }).granted, false, "R17-T09: old-window credit MUST NOT unlock new-window budget");
  winPool.release({ windowId: tB.windowId, reservedTokens: tB.reservedTokens, actualTokens: 100 });

  // R17-T10: Shadow starts first on idle client, formal task arrives -> shadow preempted immediately!
  const { runBackgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");
  let shadowCancelCalled = false;
  let releaseShadowPrompt = null;
  let formalStartedBeforeNaturalEnd = false;
  const fakeClient = {
    closed: false,
    createSession: async () => "shadow-sid",
    closeSession: async () => {},
    cancelTurn: (sid) => {
      if (sid === "shadow-sid") {
        shadowCancelCalled = true;
        releaseShadowPrompt?.({ text: "", aborted: true, requestSent: true });
      }
    },
  };
  let shadowEntered = null;
  const shadowEnteredP = new Promise((r) => { shadowEntered = r; });
  const shadowP = runBackgroundPrompt(fakeClient, async () => {
    shadowEntered();
    return await new Promise((resolve) => { releaseShadowPrompt = resolve; });
  }, { skipBusy: true, sessionOptions: {} });
  await shadowEnteredP;
  const formalP = runBackgroundPrompt(fakeClient, async () => {
    formalStartedBeforeNaturalEnd = true;
    return { text: "formal-ok", requestSent: true };
  }, { skipBusy: false });
  const [sRes, fRes] = await Promise.all([shadowP, formalP]);
  assert.equal(shadowCancelCalled, true, "R17-T10: formal task MUST preempt/cancel active shadow turn");
  assert.equal(formalStartedBeforeNaturalEnd, true);
  assert.equal(fRes.text, "formal-ok");
  assert.equal(sRes.aborted, true);

  // S3-P1-7: skipBusy (requestSent: false, attempts: 0) charges 0 tokens, logs 0 cloudUnknown, and refunds shadow pool!
  const skipPool = createShadowBudgetPool({ maxInFlight: 2, maxCallsPerWindow: 2, maxTokensPerWindow: 500, windowMs: 60_000 });
  const skipAud = createFactAuditor({
    mode: "shadow_compare",
    awaitShadow: true,
    shadowPool: skipPool,
    localWriteFn: async () => [1],
    cloudAuditFn: async () => ({ text: "", aborted: true, requestSent: false, attempts: 0, fallbackAttempts: 0, usage: null }),
  });
  await skipAud.auditWriteFacts({ utterance: "跳过测试", claims: ["跳过测试"] });
  await skipAud.flushShadows();
  const skipM = skipAud.getMetrics();
  assert.equal(skipM.shadowEstimatedTokens, 0, "S3-P1-7: skipBusy must charge 0 shadowEstimatedTokens");
  assert.equal(skipM.shadowTotals.cloudUnknown, 0, "S3-P1-7: skipBusy must NOT log fake cloudUnknown");
  assert.equal(skipPool.getStats().windowTokens, 0, "S3-P1-7: skipBusy must refund reserved pool tokens");
  assert.equal(skipPool.getStats().windowCalls, 0, "S3-P1-7: skipBusy must refund pool call count");
});

// ============================================================================
// Codex Round 18 Pure Unit Matrix (R18-T04, R18-T05, R18-T07)
// ============================================================================

test("R18-T04, R18-T05 & R18-T07: 65-chain 3-round continuation convergence, strict dup-equivalence rejection of phantom/cross-event IDs, and bounded preemption when client ignores cancel", async () => {
  const day1 = Date.parse("2027-01-01T14:00:00+08:00");
  const day2 = Date.parse("2027-01-02T14:00:00+08:00");

  // R18-T04: 65-item pure overlapping chain with ZERO duplicates across 3 consecutive rounds!
  const pureChain65 = Array.from({ length: 65 }, (_, i) => mkMem(3000 + i, `纯重叠链句${i}。纯重叠链句${i + 1}`, {
    said_at: day1 + i * 1000,
    created_at: day1 + i * 1000,
  }));
  const bk = vectorlessBucketKey(pureChain65[0]);

  // Round 1: covers 63 edges across 2 chunks, 1 uncovered cross-chunk edge (3059, 3060)
  const sel1 = selectVectorlessWeeklyAuditCandidates(pureChain65, { nowMs: day2, maxClusters: 100, includeLexicalNear: false });
  const plan1 = packVectorlessAuditPlan(sel1, 60);
  assert.equal(plan1.uncoveredRelationCount, 1);
  assert.equal(plan1.incompleteBuckets.length, 1);
  assert.equal(plan1.coveredRelKeysByBucket[bk].length, 63);

  // Persist digest-bound partial continuation progress (exactly as weekly-audit.mjs does)
  const savedAfterR1 = {
    [bk]: {
      digest: sel1.observedBucketDigests[bk].digest,
      nextRecheckAt: sel1.observedBucketDigests[bk].nextRecheckAt,
      partial: true,
      coveredRelKeys: plan1.coveredRelKeysByBucket[bk],
    },
  };

  // Round 2: ONLY the remaining 1 uncovered edge (3059, 3060) is packed -> 0 uncovered, 0 incomplete!
  const sel2 = selectVectorlessWeeklyAuditCandidates(pureChain65, {
    nowMs: day2, maxClusters: 100, includeLexicalNear: false, previousBucketDigests: savedAfterR1,
  });
  const plan2 = packVectorlessAuditPlan(sel2, 60);
  assert.equal(plan2.batches.length, 1, "R18-T04 Round 2: packs ONLY 1 tiny batch for the remaining uncovered edge");
  assert.deepEqual(plan2.batches[0].items.map((r) => r.id), [3059, 3060], "R18-T04 Round 2: reviews exact missed boundary pair [3059, 3060]");
  assert.equal(plan2.uncoveredRelationCount, 0, "R18-T04 Round 2: 0 uncovered relations remaining");
  assert.equal(plan2.incompleteBuckets.length, 0, "R18-T04 Round 2: bucket reaches complete state");

  // Round 3: completed digest skips bucket completely (0 batches, 0 LLM tokens!)
  const savedAfterR2 = {
    [bk]: sel2.observedBucketDigests[bk],
  };
  const sel3 = selectVectorlessWeeklyAuditCandidates(pureChain65, {
    nowMs: day2, maxClusters: 100, includeLexicalNear: false, previousBucketDigests: savedAfterR2,
  });
  assert.equal(sel3.skippedUnchangedBuckets, 1, "R18-T04 Round 3: completed chain bucket skips with 0 LLM calls");
  assert.equal(sel3.clusters.length, 0);

  // Digest safety: mutating 1 row invalidates partial progress cleanly
  const mutatedChain = pureChain65.map((r) => (r.id === 3000 ? { ...r, source_version: 2 } : r));
  const selMut = selectVectorlessWeeklyAuditCandidates(mutatedChain, {
    nowMs: day2, maxClusters: 100, includeLexicalNear: false, previousBucketDigests: savedAfterR1,
  });
  const planMut = packVectorlessAuditPlan(selMut, 60);
  assert.equal(planMut.coveredRelKeysByBucket[bk].length, 63, "R18-T04: bucket mutation invalidates old partial cursor");

  // R18-T05: Actual committed op with non-existent keepId (999) OR cross-event keepId (3) MUST NOT pass!
  const dupPoolR18 = [
    mkMem(1, "每周三去打网球", { said_at: day1, created_at: day1 }),
    mkMem(2, "每周三去打网球", { said_at: day2, created_at: day2 }),
    mkMem(3, "每周三去打网球", { said_at: day2, created_at: day2, event_start_at: day2, event_status: "happened" }),
  ];
  const cmpPhantom = compareVectorVsVectorlessCandidates(dupPoolR18, {
    vectorSelectorFn: selectWeeklyAuditCandidates,
    vectorlessOpts: { nowMs: day2, includeLexicalNear: false },
    actualCommittedOps: ["supersede_dup:1->999"],
  });
  assert.equal(cmpPhantom.actualCommittedOperationCoverage.complete, false, "R18-T05: non-existent keepId 999 MUST fail actual coverage");
  assert.equal(cmpPhantom.commitCoverageComplete, false);
  const cmpCrossEv = compareVectorVsVectorlessCandidates(dupPoolR18, {
    vectorSelectorFn: selectWeeklyAuditCandidates,
    vectorlessOpts: { nowMs: day2, includeLexicalNear: false },
    actualCommittedOps: ["supersede_dup:1->3"],
  });
  assert.equal(cmpCrossEv.actualCommittedOperationCoverage.complete, false, "R18-T05: cross-event keepId 3 MUST fail actual coverage");
  assert.equal(cmpCrossEv.commitCoverageComplete, false);

  // R18-T07: Unresponsive mock client ignores cancelTurn(sid) -> formal task wait is STILL strictly bounded by shadowCancelGraceMs!
  const { runBackgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");
  let cancelInvoked = 0;
  let cleanupInvoked = 0;
  const stubbornClient = {
    closed: false,
    createSession: async () => "stubborn-sid",
    closeSession: async () => {},
    cancelTurn: () => { cancelInvoked += 1; /* intentionally ignore cancel! */ },
    _cleanupProc: () => { cleanupInvoked += 1; },
  };
  let enteredStubborn = null;
  const enteredStubbornP = new Promise((r) => { enteredStubborn = r; });
  const slowShadowP = runBackgroundPrompt(stubbornClient, async () => {
    enteredStubborn();
    // Never resolves on its own!
    return await new Promise(() => {});
  }, { skipBusy: true, sessionOptions: {}, shadowCancelGraceMs: 40 });
  await enteredStubbornP;
  const t0 = performance.now();
  const formalRes = await runBackgroundPrompt(stubbornClient, async () => ({ text: "formal-unblocked", requestSent: true }), {
    skipBusy: false,
    shadowCancelGraceMs: 40,
  });
  const waitMs = performance.now() - t0;
  const shadowRes = await slowShadowP;
  assert.equal(formalRes.text, "formal-unblocked", "R18-T07: formal task runs after bounded grace even when client ignores cancel");
  assert.ok(waitMs < 300, `R18-T07: formal task bounded wait (${waitMs.toFixed(1)}ms < 300ms)`);
  assert.ok(cancelInvoked >= 1, "R18-T07: cancelTurn invoked");
  assert.ok(cleanupInvoked >= 1, "R18-T07: unresponsive stateful worker recycled before yielding queue");
  assert.equal(shadowRes.aborted, true);
  assert.equal(shadowRes.preempted, true);
});

test("R19-T04: bounded formal preemption covers createSession, prompt, AND cleanupOldConversation without false provider usage", async () => {
  const { runBackgroundPrompt, backgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");

  // 1) Stall during createSession -> formal unblocks within grace, worker recycled, requestSent === false (NO usage billed!)
  let createRecycle = 0;
  let createEntered = null;
  const createEnteredP = new Promise((r) => { createEntered = r; });
  const createStallClient = {
    closed: false,
    createSession: () => {
      createEntered();
      return new Promise(() => {}); // hangs forever
    },
    closeSession: async () => {},
    _cleanupProc: () => { createRecycle += 1; },
  };
  const shadowCreateP = backgroundPrompt(createStallClient, null, "shadow create test", {
    cfg: { botQQ: "10000001" },
    model: "gemini-helium-low",
    timeoutMs: 10_000,
    source: "memory_fact_audit_shadow",
    chatKey: "shadow",
    sessionOptions: {},
    skipBusy: true,
    shadowCancelGraceMs: 25,
  });
  await createEnteredP;
  const tCreate = performance.now();
  const formalAfterCreate = await runBackgroundPrompt(createStallClient, async () => ({
    text: "formal-after-create",
    requestSent: true,
  }), { skipBusy: false, shadowCancelGraceMs: 25 });
  const createWaitMs = performance.now() - tCreate;
  const shadowCreateRes = await shadowCreateP;
  assert.equal(formalAfterCreate.text, "formal-after-create");
  assert.ok(createWaitMs < 250, `R19-T04 (createSession): formal wait bounded (${createWaitMs.toFixed(1)}ms < 250ms)`);
  assert.equal(createRecycle, 1, "R19-T04 (createSession): stateful worker recycled once before formal runs");
  assert.equal(shadowCreateRes.aborted, true);
  assert.equal(shadowCreateRes.preempted, true);
  assert.equal(shadowCreateRes.requestSent, false, "R19-T04 (createSession): preempted before prompt MUST have requestSent:false");

  // 2a) Stall during external cleanupOldConversation -> shadow ALWAYS defers external cleanup off-queue
  // so formal runs IMMEDIATELY with 0 unnecessary worker kills (P1-3)!
  let cleanupRecycle = 0;
  let cleanupCalledArgs = null;
  let cleanupEntered = null;
  const cleanupEnteredP = new Promise((r) => { cleanupEntered = r; });
  const cleanupStallClient = {
    closed: false,
    createSession: async () => "shadow-cleanup-sid",
    closeSession: async () => {},
    _cleanupProc: () => { cleanupRecycle += 1; },
  };
  const shadowCleanupP = runBackgroundPrompt(cleanupStallClient, async () => ({
    text: "shadow-done",
    requestSent: true,
  }), {
    skipBusy: true,
    sessionOptions: {},
    shadowCancelGraceMs: 25,
    cleanupOldConversation: (...args) => {
      cleanupCalledArgs = args;
      cleanupEntered();
      return new Promise(() => {}); // hangs forever off-queue!
    },
  });
  await cleanupEnteredP;
  const tCleanup = performance.now();
  const formalAfterCleanup = await runBackgroundPrompt(cleanupStallClient, async () => ({
    text: "formal-after-cleanup",
    requestSent: true,
  }), { skipBusy: false, shadowCancelGraceMs: 25 });
  const cleanupWaitMs = performance.now() - tCleanup;
  const shadowCleanupRes = await shadowCleanupP;
  assert.equal(formalAfterCleanup.text, "formal-after-cleanup");
  assert.ok(cleanupWaitMs < 100, `R19-T04 / P1-3 (external cleanup): formal unblocked immediately (${cleanupWaitMs.toFixed(1)}ms < 100ms)`);
  assert.equal(cleanupRecycle, 0, "P1-3 (external cleanup): healthy worker MUST NOT be killed by slow HTTP cleanup");
  assert.equal(cleanupCalledArgs?.[0], "shadow-cleanup-sid");
  assert.equal(cleanupCalledArgs?.[1]?.skipCloseSession, true, "P1-3: off-queue cleanup skips duplicate closeSession");
  assert.equal(shadowCleanupRes.text, "shadow-done");

  // 2b) Stall inside in-process client.closeSession -> formal arriving mid-closeSession unblocks within grace & recycles hung worker!
  let closeRecycle = 0;
  let closeEntered = null;
  const closeEnteredP = new Promise((r) => { closeEntered = r; });
  const closeStallClient = {
    closed: false,
    createSession: async () => "shadow-close-sid",
    closeSession: () => {
      closeEntered();
      return new Promise(() => {}); // in-process close hangs forever!
    },
    _cleanupProc: () => { closeRecycle += 1; },
  };
  const shadowCloseP = runBackgroundPrompt(closeStallClient, async () => ({
    text: "shadow-close-done",
    requestSent: true,
  }), {
    skipBusy: true,
    sessionOptions: {},
    shadowCancelGraceMs: 25,
  });
  await closeEnteredP;
  const tClose = performance.now();
  const formalAfterClose = await runBackgroundPrompt(closeStallClient, async () => ({
    text: "formal-after-close",
    requestSent: true,
  }), { skipBusy: false, shadowCancelGraceMs: 25 });
  const closeWaitMs = performance.now() - tClose;
  await shadowCloseP;
  assert.equal(formalAfterClose.text, "formal-after-close");
  assert.ok(closeWaitMs < 250, `R19-T04 (closeSession hang): formal wait bounded (${closeWaitMs.toFixed(1)}ms < 250ms)`);
  assert.equal(closeRecycle, 1, "R19-T04 (closeSession hang): hung stateful worker recycled before yielding queue");

  // 3) Cooperative cancel during prompt with slow cleanupOldConversation -> external cleanup deferred off-queue!
  let slowCleanupStarted = false;
  let releasePrompt = null;
  let promptEntered = null;
  const promptEnteredP = new Promise((r) => { promptEntered = r; });
  const coopClient = {
    closed: false,
    createSession: async () => "coop-sid",
    closeSession: async () => {},
    cancelTurn: () => { releasePrompt?.({ text: "", aborted: true, requestSent: true }); },
  };
  const shadowCoopP = runBackgroundPrompt(coopClient, async () => {
    promptEntered();
    return await new Promise((resolve) => { releasePrompt = resolve; });
  }, {
    skipBusy: true,
    sessionOptions: {},
    shadowCancelGraceMs: 200,
    cleanupOldConversation: () => {
      slowCleanupStarted = true;
      return new Promise(() => {}); // would block forever if awaited on queue!
    },
  });
  await promptEnteredP;
  const tCoop = performance.now();
  const formalCoop = await runBackgroundPrompt(coopClient, async () => ({
    text: "formal-fast-coop",
    requestSent: true,
  }), { skipBusy: false, shadowCancelGraceMs: 200 });
  const coopWaitMs = performance.now() - tCoop;
  await shadowCoopP;
  assert.equal(formalCoop.text, "formal-fast-coop");
  assert.ok(coopWaitMs < 100, `R19-T04 (deferred cleanup): formal ran immediately without waiting on HTTP cleanup (${coopWaitMs.toFixed(1)}ms < 100ms)`);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(slowCleanupStarted, true, "R19-T04 (deferred cleanup): external cleanup still triggered off-queue");
});

test("R20-T03 (P1-1): mixed oversized 61 exact_duplicate + 1 clause_subset packs cleanly with 0 zombie batches and 0 lost hub ops", () => {
  const day1 = Date.parse("2027-01-01T14:00:00+08:00");
  const day2 = Date.parse("2027-01-02T14:00:00+08:00");
  const mixedPool = [
    ...Array.from({ length: 61 }, (_, i) => mkMem(i + 1, "本人喜欢喝美式咖啡", {
      said_at: day1 + i * 1000,
      created_at: day1 + i * 1000,
    })),
    mkMem(62, "本人喜欢喝美式咖啡。平时不加糖", {
      said_at: day2,
      created_at: day2,
    }),
  ];
  const sel = selectVectorlessWeeklyAuditCandidates(mixedPool, { nowMs: day2, includeLexicalNear: false });
  const plan = packVectorlessAuditPlan(sel, 60);
  assert.equal(plan.incompleteBuckets.length, 0, "P1-1: mixed 61-dup + 1-superset bucket completes in Round 1");
  assert.equal(plan.uncoveredExecutableRelationCount, 0, "P1-1: ZERO uncovered executable relations");
  for (const b of plan.batches) {
    assert.ok(b.relations.length > 0, "P1-1: ZERO 0-relation zombie batches allowed");
    assert.ok(b.allowedPairs.size > 0, "P1-1: ZERO empty allowedPairs zombie batches allowed");
  }
  const packed = extractPackedBatchPairsAndEligibleOps(plan.batches);
  for (let id = 1; id <= 60; id++) {
    assert.ok(packed.ops.has(`supersede_dup:${id}->61`), `P1-1: duplicate #${id}->61 executable op preserved`);
  }
  assert.ok(packed.ops.has("supersede_subset:61->62"), "P1-1: superset #61->62 executable op preserved");
});

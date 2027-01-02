import test from "node:test";
import assert from "node:assert/strict";
import { bot, config, isolate, peer } from "./support/sandbox.mjs";

test("Batch B1: read-only shadow classifier handles placeholders, strict duplicates, negative guards, and revocation provenance without DB mutation", async (t) => {
  const { db, mem } = await isolate(t, { ownerQQ: "99999999", dryRun: true });
  const {
    createWeeklyMemoryAuditor,
    selectWeeklyAuditCandidates,
    packAuditBatches,
    classifyWeeklyAuditShadow,
    compareShadowWithApplied,
  } = await import("../sidecars/gateway/lib/weekly-audit.mjs");
  const { writeMemorySourceGroup, revokeLogRefs } = await import("../shared/memory-provenance.mjs");

  const scope = "group:123456";
  const sameDay1 = Date.UTC(2026, 9, 3, 2, 0);   // 2026-10-03 10:00 CST
  const sameDay2 = Date.UTC(2026, 9, 3, 3, 0);   // 2026-10-03 11:00 CST
  const otherDay = Date.UTC(2026, 9, 10, 2, 0);  // 2026-10-10 10:00 CST

  const base = {
    scope,
    subject: "远山",
    about_qq: peer,
    speaker_qq: peer,
    source: "rotation",
    tier: 2,
    importance: 5,
    status: "fact",
    memory_scope: "group",
    obsolete: 0,
    superseded_by: 0,
    compressed_into: 0,
    valid_from: "",
    valid_until: "",
    follow_up_at: 0,
    follow_up_done: 0,
    embeddingVec: [1, 0],
  };

  await t.test("pure unit matrix: explicit placeholders, lossless duplicates, and every Codex B2 negative case", async () => {
    const rows = [
      // 1) Explicit placeholder (eligible)
      { ...base, id: 101, content: "待补充", said_at: sameDay1, created_at: sameDay1 },
      // 2) Lossless duplicate pair (same day, exact same statement, same provenance state)
      { ...base, id: 102, content: "远山喜欢喝乌龙茶", said_at: sameDay1, created_at: sameDay1 },
      { ...base, id: 103, content: "远山喜欢喝乌龙茶", said_at: sameDay2, created_at: sameDay2 },
      // 3) Shared first sentence with conflict ("喜欢摄影。住杭州" vs "喜欢摄影。已经搬到上海") -> MUST SKIP
      { ...base, id: 104, content: "远山喜欢摄影。住杭州", said_at: sameDay1, created_at: sameDay1, embeddingVec: [0, 1] },
      { ...base, id: 105, content: "远山喜欢摄影。已经搬到上海", said_at: sameDay2, created_at: sameDay2, embeddingVec: [0, 1] },
      // 4) Same text on DIFFERENT Shanghai days (different occurrence / 场次) -> MUST SKIP
      { ...base, id: 106, content: "远山今天去爬山了", said_at: sameDay1, created_at: sameDay1, embeddingVec: [0.6, 0.8] },
      { ...base, id: 107, content: "远山今天去爬山了", said_at: otherDay, created_at: otherDay, embeddingVec: [0.6, 0.8] },
      // 5) Same text with DIFFERENT event_start_at -> MUST SKIP
      { ...base, id: 108, content: "远山要参加数学考试", said_at: sameDay1, created_at: sameDay1, event_start_at: sameDay1, event_status: "planned", embeddingVec: [-1, 0] },
      { ...base, id: 109, content: "远山要参加数学考试", said_at: sameDay2, created_at: sameDay2, event_start_at: otherDay, event_status: "planned", embeddingVec: [-1, 0] },
      // 6) Protected T0 / manual / active follow-up / revocation_fence -> MUST SKIP
      { ...base, id: 110, content: "...", tier: 0 },
      { ...base, id: 111, content: "placeholder", source: "manual" },
      { ...base, id: 112, content: "待补充", follow_up_at: sameDay2 + 86400_000, follow_up_done: 0 },
      { ...base, id: 113, content: "待补充", revocation_fence: sameDay2 },
    ];

    const pre = selectWeeklyAuditCandidates(rows, { simThreshold: 0.82 });
    const batches = packAuditBatches(pre, 60);
    assert.equal(batches.length, 1);
    // R17-1 & S2-P1-5: distinct-event pairs (108/109) and revocation-fenced row (113) are already
    // excluded upstream from candidate clusters & junk batches before reaching shadow!
    const upstreamClusterIds = new Set(pre.clusters.flatMap((c) => c.items.map((r) => r.id)));
    assert.equal(upstreamClusterIds.has(108), false, "R17-1: distinct event dates never cluster together");
    assert.equal(upstreamClusterIds.has(109), false, "R17-1: distinct event dates never cluster together");
    assert.equal(batches[0].items.some((r) => r.id === 113), false, "revocation_fence row excluded upstream");

    const shadow = classifyWeeklyAuditShadow(batches[0], { nowMs: sameDay2 });
    assert.deepEqual(shadow.placeholderIds, [101]);
    assert.deepEqual(shadow.duplicatePairs, [{ fromId: 102, keepId: 103, clusterId: batches[0].clusterById.get(102) }]);
    assert.equal(shadow.candidateCount, 2);
    // Because conflict / distinct-day pairs remain unresolved, batch CANNOT avoid cloud call
    assert.equal(shadow.batchFullyCoveredLocally, false);

    const skipById = new Map(shadow.skippedItems.map((s) => [s.id, s.reason]));
    assert.equal(skipById.get(104), "partial_overlap_or_conflict");
    assert.equal(skipById.get(106), "distinct_business_date");

    // Defense-in-depth: even if a synthetic batch directly contains 108/109/113, BOTH canReplace
    // and shadow's own distinct_event_metadata guard reject them!
    const syntheticDefenseBatch = {
      items: [rows[7], rows[8], rows[12]], // 108, 109, 113
      clusterById: new Map([[108, 0], [109, 0]]),
    };
    const defenseShadow = classifyWeeklyAuditShadow(syntheticDefenseBatch, { nowMs: sameDay2 });
    const defenseSkipById = new Map(defenseShadow.skippedItems.map((s) => [s.id, s.reason]));
    assert.ok(["distinct_event_metadata", "cannot_replace_order_or_bucket"].includes(defenseSkipById.get(108)));
    assert.ok(["revocation_fenced", "ineligible_may_audit"].includes(defenseSkipById.get(113)));
    const { classifyWeeklyAuditShadowBatch } = await import("../sidecars/gateway/lib/weekly-audit-shadow.mjs");
    const directEventShadow = classifyWeeklyAuditShadowBatch(syntheticDefenseBatch, {
      editable: new Map(syntheticDefenseBatch.items.map((r) => [r.id, r])),
      nowMs: sameDay2,
      mayAuditFn: () => true,
      canReplaceFn: () => true,
      factsFn: (s) => [String(s || "").trim()].filter(Boolean),
      evidenceTimeFn: (r) => Number(r.said_at || r.created_at || 0),
      tierDaysFn: () => 30,
      junkRe: /^(?:[.…]{2,}|placeholder|待补充)$/i,
    });
    const directSkipById = new Map(directEventShadow.skippedItems.map((s) => [s.id, s.reason]));
    assert.equal(directSkipById.get(108), "distinct_event_metadata");
    assert.equal(directSkipById.get(113), "revocation_fenced");

    // Privacy invariant: shadow output never stores raw content or quotes
    const serialized = JSON.stringify(shadow);
    assert.doesNotMatch(serialized, /乌龙茶|杭州|上海|爬山|数学考试|待补充/);
  });

  await t.test("real SQLite provenance guard: independent memory_source_refs surviving revocation separately are NEVER auto-merged", () => {
    const log1 = mem.appendChatLog({ chatKey: scope, senderId: peer, senderName: "远山", text: "我平时不吃香菜", messageId: "m1", botId: bot });
    const log2 = mem.appendChatLog({ chatKey: scope, senderId: peer, senderName: "远山", text: "我平时不吃香菜", messageId: "m2", botId: bot });
    assert.ok(log1 > 0 && log2 > 0 && log1 !== log2);

    const m1 = mem.saveMemory({ scope, subject: "远山", aboutQQ: peer, speakerQQ: peer, source: "rotation", tier: 2, content: "远山平时不吃香菜" });
    const m2 = mem.saveMemory({ scope, subject: "远山", aboutQQ: peer, speakerQQ: peer, source: "rotation", tier: 2, content: "远山平时不吃香菜" });
    // Bypass saveMemory exact-dedup by inserting second row with identical normalized text (simulating historical rows)
    const m2Id = m2.id === m1.id
      ? mem.saveMemory({ scope, subject: "远山", aboutQQ: peer, speakerQQ: peer, source: "rotation", tier: 2, content: "远山平时不吃香菜（临时占位）" }).id
      : m2.id;
    db.prepare("UPDATE memories SET content=?, said_at=?, source_log_id=?, source_version=1 WHERE id=?").run("远山平时不吃香菜", sameDay1, log1, m1.id);
    db.prepare("UPDATE memories SET content=?, said_at=?, source_log_id=?, source_version=1 WHERE id=?").run("远山平时不吃香菜", sameDay2, log2, m2Id);

    // Attach independent support groups to m1 (log1) and m2 (log2)
    assert.ok(writeMemorySourceGroup(db, { botId: bot, scope, memoryId: m1.id, sourceVersion: 1, refs: [{ logId: log1, role: "primary", speakerId: peer }] }).ok);
    assert.ok(writeMemorySourceGroup(db, { botId: bot, scope, memoryId: m2Id, sourceVersion: 1, refs: [{ logId: log2, role: "primary", speakerId: peer }] }).ok);

    // Snapshot state BEFORE shadow runs to verify zero DB mutation
    const readRows = () => db.prepare("SELECT id, obsolete, access_count, content, cue_label, source_version FROM memories WHERE id IN (?, ?) ORDER BY id").all(m1.id, m2Id);
    const beforeRows = readRows();

    const pairRows = db.prepare("SELECT * FROM accessible_facts WHERE id IN (?, ?)").all(m1.id, m2Id)
      .map((r) => ({ ...r, embeddingVec: [1, 0] }));
    const pre = selectWeeklyAuditCandidates(pairRows);
    const [batch] = packAuditBatches(pre, 60);
    const shadowIndependent = classifyWeeklyAuditShadow(batch, { db, nowMs: sameDay2 });
    assert.equal(shadowIndependent.duplicatePairs.length, 0, "independent provenance groups must NOT be auto-merged");
    assert.equal(shadowIndependent.skippedItems.some((s) => s.id === m1.id && s.reason === "independent_provenance_groups"), true);

    // Verify ZERO DB mutation occurred from shadow run
    assert.deepEqual(readRows(), beforeRows);

    // Revocation survival differential test:
    // Because m1 (log1) and m2Id (log2) have independent provenance groups, revoking log2 invalidates ONLY m2Id while m1 survives!
    db.exec("SAVEPOINT rev_diff_independent");
    const revInd = revokeLogRefs(db, { botId: bot, logIds: [log2], reason: "recalled" });
    assert.equal(revInd.invalidatedMemories, 1);
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(m2Id).obsolete, 1);
    assert.equal(db.prepare("SELECT obsolete FROM memories WHERE id=?").get(m1.id).obsolete, 0, "independent m1 must survive log2 revocation");
    db.exec("ROLLBACK TO rev_diff_independent");
    db.exec("RELEASE rev_diff_independent");

    // Now if m2Id ALSO carries m1's support group (so m1's groups are a subset of m2Id's) AND m2Id covers m1's source_log_id -> provably lossless!
    assert.ok(writeMemorySourceGroup(db, { botId: bot, scope, memoryId: m2Id, sourceVersion: 1, appendGroup: true, refs: [{ logId: log1, role: "primary", speakerId: peer }] }).ok);
    const shadowCovered = classifyWeeklyAuditShadow(batch, { db, nowMs: sameDay2 });
    assert.equal(shadowCovered.duplicatePairs.length, 1);
    assert.equal(shadowCovered.duplicatePairs[0].fromId, m1.id);
    assert.equal(shadowCovered.duplicatePairs[0].keepId, m2Id);
    assert.equal(shadowCovered.batchFullyCoveredLocally, true);

    // Prove revocation equivalence when covered: revoking log2 re-anchors m2Id to log1 (survives!) without losing the fact
    db.exec("SAVEPOINT rev_diff_covered");
    const revCov = revokeLogRefs(db, { botId: bot, logIds: [log2], reason: "recalled" });
    assert.equal(revCov.reanchored, 1);
    assert.equal(db.prepare("SELECT obsolete, source_log_id FROM memories WHERE id=?").get(m2Id).obsolete, 0);
    assert.equal(db.prepare("SELECT source_log_id FROM memories WHERE id=?").get(m2Id).source_log_id, log1);
    db.exec("ROLLBACK TO rev_diff_covered");
    db.exec("RELEASE rev_diff_covered");

    // Different cue_label or different source_version must ALSO block auto-merge
    db.prepare("UPDATE memories SET cue_label=? WHERE id=?").run("忌口", m1.id);
    const shadowCue = classifyWeeklyAuditShadow(batch, { db, nowMs: sameDay2 });
    assert.equal(shadowCue.duplicatePairs.length, 0);
    assert.equal(shadowCue.skippedItems.some((s) => s.id === m1.id && s.reason === "distinct_cue_label"), true);
    db.prepare("UPDATE memories SET cue_label='', source_version=2 WHERE id=?").run(m1.id);
    const shadowVer = classifyWeeklyAuditShadow(batch, { db, nowMs: sameDay2 });
    assert.equal(shadowVer.duplicatePairs.length, 0);
    assert.equal(shadowVer.skippedItems.some((s) => s.id === m1.id && s.reason === "distinct_source_version"), true);
    db.prepare("UPDATE memories SET source_version=1 WHERE id=?").run(m1.id);

    // Verify ZERO DB mutation occurred from shadow runs
    assert.deepEqual(readRows(), beforeRows);
  });

  await t.test("live weekly audit integration: shadow logs minimal diff vs ACTUAL applyAuditBatch commit without altering audit behavior", async () => {
    const common = { scope, subject: "远山", source: "rotation", tier: 2, aboutQQ: peer, speakerQQ: peer };
    const seeded = [];
    for (let i = 0; i < 22; i += 1) {
      seeded.push(mem.saveMemory({ ...common, content: `周审影子集成样本第${i}条` }).id);
    }
    const [junkId, dupOldId, dupNewId] = seeded;
    db.prepare("UPDATE memories SET content='待补充', said_at=? WHERE id=?").run(sameDay1, junkId);
    db.prepare("UPDATE memories SET content='远山周末常去书店', said_at=? WHERE id=?").run(sameDay1, dupOldId);
    db.prepare("UPDATE memories SET content='远山周末常去书店', said_at=? WHERE id=?").run(sameDay2, dupNewId);

    const logs = [];
    const auditor = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      log: (msg) => logs.push(String(msg)),
      cleanupOldConversation: async () => {},
      getAcpClient: () => ({
        createSession: async () => "shadow-audit-sess",
        prompt: async () => ({
          // Model proposes deleting junkId AND dupOldId AND an invalid non-duplicate seeded[5],
          // while omitting the earlier lossless duplicate m1 (leaving shadowOnly=1)
          text: JSON.stringify({ supersedeIds: [junkId, dupOldId, seeded[5]], updates: [] }),
        }),
      }),
    });

    const res = await auditor.runAuditNow({ ...config, ownerQQ: "99999999", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.superseded, 2, "existing applyAuditBatch keeps exact same commit behavior (rejects seeded[5])");
    assert.equal(res.updated, 0);

    const shadowLog = logs.find((l) => l.includes("[weekly-mem-audit][shadow]"));
    assert.ok(shadowLog, "shadow comparison log emitted with minimal counts");
    assert.match(shadowLog, /shadowCandidates=3 agreed=2 shadowOnly=1 appliedOnly=0 fullyCovered=false avoidableCall=false/);
    assert.doesNotMatch(shadowLog, /书店|待补充|远山|香菜/);

    // Verify compareShadowWithApplied explicitly distinguishes partial-batch, shadowOnly, and cloud suggestions
    const diff = compareShadowWithApplied(
      { batchSize: 10, placeholderIds: [junkId], duplicatePairs: [{ fromId: dupOldId, keepId: dupNewId, clusterId: 0 }], batchFullyCoveredLocally: false },
      { removedIds: [junkId, dupOldId], updatedIds: [] },
    );
    assert.deepEqual(diff.agreedRemovedIds, [junkId, dupOldId].sort((a, b) => a - b));
    assert.equal(diff.batchAvoidableCloudCall, false, "partial batch must NOT count as a saved cloud call");

    // Codex R9 B1: shadowOnlyIds > 0 OR permanentSuggestions > 0 MUST set batchAvoidableCloudCall=false
    const diffShadowOnly = compareShadowWithApplied(
      { batchSize: 2, placeholderIds: [], duplicatePairs: [{ fromId: dupOldId, keepId: dupNewId, clusterId: 0 }], batchFullyCoveredLocally: true },
      { removedIds: [], updatedIds: [], suggestionsCount: 0 },
    );
    assert.equal(diffShadowOnly.shadowOnlyIds.length, 1);
    assert.equal(diffShadowOnly.batchAvoidableCloudCall, false);

    const diffWithSuggestion = compareShadowWithApplied(
      { batchSize: 2, placeholderIds: [], duplicatePairs: [{ fromId: dupOldId, keepId: dupNewId, clusterId: 0 }], batchFullyCoveredLocally: true },
      { removedIds: [dupOldId], updatedIds: [], suggestionsCount: 1 },
    );
    assert.equal(diffWithSuggestion.batchAvoidableCloudCall, false);

    // Codex R9 B1: provenance read error MUST fail closed (never treat error as proven equivalent)
    const brokenDb = {
      prepare(sql) {
        if (String(sql).includes("PRAGMA table_info")) return { all: () => [{ name: "id" }] };
        throw new Error("simulated sqlite read failure");
      },
    };
    const fakeBatch = {
      items: [
        { ...base, id: 501, content: "远山常去图书馆", said_at: sameDay1, created_at: sameDay1 },
        { ...base, id: 502, content: "远山常去图书馆", said_at: sameDay2, created_at: sameDay2 },
      ],
      clusterById: new Map([[501, 0], [502, 0]]),
    };
    const failedShadow = classifyWeeklyAuditShadow(fakeBatch, { db: brokenDb, nowMs: sameDay2 });
    assert.equal(failedShadow.duplicatePairs.length, 0);
    assert.equal(failedShadow.skippedItems.some((s) => s.id === 501 && s.reason === "provenance_read_failed"), true);

    // Codex R9 B1: rolled-back commit (disabled during write) must NOT emit [weekly-mem-audit][shadow] log
    const rollbackLogs = [];
    const { saveConfig, loadConfig } = await import("../shared/config.mjs");
    const savedOwner = loadConfig().ownerQQ;
    const rbAuditor = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      log: (msg) => rollbackLogs.push(String(msg)),
      cleanupOldConversation: async () => {},
      getAcpClient: () => ({
        createSession: async () => "rollback-audit-sess",
        prompt: async () => {
          // Mutate ownerQQ right before applyAuditBatch so commit() aborts/rolls back
          saveConfig({ ...loadConfig(), ownerQQ: "77777777" });
          return { text: JSON.stringify({ supersedeIds: [seeded[4]], updates: [] }) };
        },
      }),
    });
    const rbRes = await rbAuditor.runAuditNow({ ...config, ownerQQ: savedOwner || "99999999", dryRun: true });
    saveConfig({ ...loadConfig(), ownerQQ: savedOwner });
    assert.equal(rbRes.ok, false);
    assert.equal(rollbackLogs.some((l) => l.includes("[weekly-mem-audit][shadow]")), false, "rolled-back commit must never log shadow diff");
  });
});

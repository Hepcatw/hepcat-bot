import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createServer, request as httpRequest } from "node:http";
import { isolate, bot, peer, root } from "./support/sandbox.mjs";

function localJson(url, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
    }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function assertNoLoneSurrogatesDeep(val, trail = "root") {
  if (typeof val === "string") {
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(val),
      false,
      `lone surrogate at ${trail}`,
    );
    return;
  }
  if (Array.isArray(val)) {
    val.forEach((v, i) => assertNoLoneSurrogatesDeep(v, `${trail}[${i}]`));
    return;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      assertNoLoneSurrogatesDeep(v, `${trail}.${k}`);
    }
  }
}

test("T07 & T08: strict structured timeSpec rejects invalid combos, unknown keys, non-integers, booleans/arrays, and out-of-range epochs without throwing", async () => {
  const { resolveStructuredTimeSpec } = await import("../shared/shanghai-time.mjs");
  const { MEMORY_READONLY_TOOLS, toOpenAiMemoryFunctionTools } = await import("../shared/memory-tool-schemas.mjs");
  const nowMs = Date.parse("2027-01-02T06:30:00+08:00");

  // Valid structured forms
  const isoEv = resolveStructuredTimeSpec({ date: "2027-01-01", partOfDay: "evening" }, nowMs);
  assert.equal(isoEv.ok, true);
  assert.equal(isoEv.dayKey, "2027-01-01");
  assert.equal(isoEv.startIso, "2027-01-01T18:00+08:00");
  assert.equal(isoEv.endIso, "2027-01-02T00:00+08:00");

  const isoSame = resolveStructuredTimeSpec({ date: "2027-01-01", dayPart: "evening", partOfDay: "evening" }, nowMs);
  assert.equal(isoSame.ok, true);
  assert.equal(isoSame.startMs, isoEv.startMs);

  const anchorStr = resolveStructuredTimeSpec({ anchorDate: "2026-12-29", unit: "day", offset: 5 }, nowMs);
  assert.equal(anchorStr.ok, true);
  assert.equal(anchorStr.dayKey, "2027-01-03");

  const weekMon = resolveStructuredTimeSpec({ unit: "week", offset: 0, weekday: 1 }, nowMs);
  assert.equal(weekMon.ok, true);
  assert.equal(weekMon.dayKey, "2026-12-28");

  const monthDay = resolveStructuredTimeSpec({ unit: "month", offset: 0, dayOfMonth: 15 }, nowMs);
  assert.equal(monthDay.ok, true);
  assert.equal(monthDay.dayKey, "2027-01-15");

  // T07: empty, conflicting, invalid unit combinations, and unknown keys
  assert.equal(resolveStructuredTimeSpec({}, nowMs).reason, "empty_time_spec");
  assert.equal(resolveStructuredTimeSpec({ dayPart: "evening" }, nowMs).reason, "empty_time_spec");
  assert.equal(resolveStructuredTimeSpec({ reference: "now" }, nowMs).reason, "empty_time_spec");
  assert.equal(resolveStructuredTimeSpec({ weekday: 1 }, nowMs).reason, "invalid_unit_combination");
  assert.equal(resolveStructuredTimeSpec({ unit: "day", weekday: 1 }, nowMs).reason, "invalid_unit_combination");
  assert.equal(resolveStructuredTimeSpec({ unit: "day", dayOfMonth: 29 }, nowMs).reason, "invalid_unit_combination");
  assert.equal(resolveStructuredTimeSpec({ unit: "week", dayOfMonth: 10 }, nowMs).reason, "invalid_unit_combination");
  assert.equal(resolveStructuredTimeSpec({ unit: "week", offset: 0, weekday: 1, dayOfMonth: 10 }, nowMs).reason, "conflicting_time_spec");
  assert.equal(resolveStructuredTimeSpec({ unit: "week", offset: 0, dayPart: "evening" }, nowMs).reason, "conflicting_time_spec");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-01-01", daypart: "evening" }, nowMs).reason, "unknown_time_spec_field");
  assert.equal(resolveStructuredTimeSpec({ date: "" }, nowMs).reason, "invalid_calendar_date");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-02-29" }, nowMs).reason, "invalid_calendar_date");
  assert.equal(resolveStructuredTimeSpec({ date: "昨天" }, nowMs).reason, "invalid_calendar_date");
  assert.equal(resolveStructuredTimeSpec({ date: 20270101 }, nowMs).reason, "invalid_calendar_date");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-01-01", year: 2027, month: 1, day: 1 }, nowMs).reason, "conflicting_time_spec");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-01-01", unit: "day", offset: -1 }, nowMs).reason, "conflicting_time_spec");
  assert.equal(resolveStructuredTimeSpec({ startMs: 1700000000000, endMs: 1700003600000, dayPart: "morning" }, nowMs).reason, "conflicting_time_spec");
  assert.equal(resolveStructuredTimeSpec({ reference: "now", anchorDate: "2027-01-01", unit: "day", offset: 0 }, nowMs).reason, "conflicting_time_spec");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-01-01", dayPart: "morning", partOfDay: "evening" }, nowMs).reason, "conflicting_day_part");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-01-01", dayPart: "morning", startHour: 9, endHour: 12 }, nowMs).reason, "conflicting_hour_window");
  assert.equal(resolveStructuredTimeSpec({ date: "2027-01-01", dayPart: "" }, nowMs).reason, "invalid_day_part");

  // T08: non-integer floats, booleans/arrays, and out-of-range safe integer epochs (zero thrown exceptions)
  assert.equal(resolveStructuredTimeSpec({ startMs: 1.7, endMs: 3.9 }, nowMs).reason, "invalid_epoch_range");
  assert.equal(resolveStructuredTimeSpec({ startMs: Number.MAX_SAFE_INTEGER - 10, endMs: Number.MAX_SAFE_INTEGER }, nowMs).reason, "epoch_out_of_range");
  assert.equal(resolveStructuredTimeSpec({ startMs: -99999999999999, endMs: -99999999990000 }, nowMs).reason, "epoch_out_of_range");
  assert.equal(resolveStructuredTimeSpec({ year: true, month: 1, day: 1 }, nowMs).reason, "invalid_calendar_date");
  assert.equal(resolveStructuredTimeSpec({ year: 2027, month: [1], day: 1 }, nowMs).reason, "invalid_calendar_date");
  assert.equal(resolveStructuredTimeSpec({ unit: "day", offset: true }, nowMs).reason, "invalid_offset");
  assert.equal(resolveStructuredTimeSpec({ unit: "day", offset: [1] }, nowMs).reason, "invalid_offset");
  assert.equal(resolveStructuredTimeSpec({ unit: "day", offset: 1.5 }, nowMs).reason, "invalid_offset");
  assert.equal(resolveStructuredTimeSpec({ anchorDate: { year: 2027, month: 1, day: 1, extra: 1 }, unit: "day", offset: 0 }, nowMs).reason, "invalid_anchor_date");

  // Shared schema matches runtime (additionalProperties: false, anchorDate anyOf string/object, composite pagination fields)
  for (const name of ["memory_query_by_date", "memory_query_event"]) {
    const tool = MEMORY_READONLY_TOOLS.find(t => t.name === name);
    assert.ok(tool, name);
    const ts = tool.inputSchema.properties.timeSpec;
    assert.equal(ts.additionalProperties, false);
    assert.ok(ts.properties.date);
    assert.ok(ts.properties.partOfDay);
    assert.ok(Array.isArray(ts.properties.anchorDate.anyOf));
  }
  const byDateTool = MEMORY_READONLY_TOOLS.find(t => t.name === "memory_query_by_date");
  assert.ok(byDateTool.inputSchema.properties.afterCreatedAt);
  assert.ok(byDateTool.inputSchema.properties.snapshotMaxLogId);
  const openaiTools = toOpenAiMemoryFunctionTools();
  assert.equal(openaiTools.length, 4);
  assert.ok(openaiTools.every(t => t.type === "function" && t.parameters?.type === "object"));
});

test("T01..T06, T09, T10: 6KB budget across all paths, composite cursor pagination, bucket reconciliation, bridge invalidation, and incomplete FTS signal", async t => {
  const owner = "99999999";
  const room = "group:123456";
  const target = "10000009";
  const { mem, db } = await isolate(t, {
    botQQ: bot,
    ownerQQ: owner,
    allowedGroups: ["123456", "234567", "345678", "456789"],
    dryRun: false,
  });

  const {
    MAX_TOOL_RESPONSE_BYTES,
    enforceToolPayloadBudget,
    queryPerson,
    queryByDate,
    queryEvent,
    queryEvidence,
  } = await import("../shared/memory-readonly-query.mjs");
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");

  const mkCtx = (overrides = {}) => ({
    db,
    botId: bot,
    chatKey: room,
    requesterId: peer,
    isOwner: false,
    ownerQQ: owner,
    ...overrides,
  });
  const utf8Len = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8");

  await t.test("T01 & T02: early returns (not_found, ambiguous, identity, error) and full payloads all stay <= 6000 B with preserved status", () => {
    // Huge personRef on not_found across person/date/event
    const hugeRef = "超长不存在用户名".repeat(900);
    const nfPerson = queryPerson(mkCtx(), { personRef: hugeRef });
    assert.equal(nfPerson.ok, true);
    assert.equal(nfPerson.status, "not_found");
    assert.ok(utf8Len(nfPerson) <= MAX_TOOL_RESPONSE_BYTES, `not_found person bytes=${utf8Len(nfPerson)}`);

    const nfDate = queryByDate(mkCtx(), { timeSpec: { date: "2027-01-01" }, personRef: hugeRef });
    assert.equal(nfDate.ok, true);
    assert.equal(nfDate.status, "not_found");
    assert.ok(utf8Len(nfDate) <= MAX_TOOL_RESPONSE_BYTES);

    const nfEvent = queryEvent(mkCtx(), { topicTerms: ["考试"], personRef: hugeRef });
    assert.equal(nfEvent.ok, true);
    assert.equal(nfEvent.status, "not_found");
    assert.ok(utf8Len(nfEvent) <= MAX_TOOL_RESPONSE_BYTES);

    // Ambiguous return with huge personRef & long names stays status='ambiguous' and <= 6000 B
    const longName = "重名测试成员" + "很长昵称".repeat(80);
    mem.appendChatLog({ chatKey: room, senderId: "20000001", senderName: longName + "A", botId: bot, text: "一号测试发言" });
    mem.appendChatLog({ chatKey: room, senderId: "20000002", senderName: longName + "B", botId: bot, text: "二号测试发言" });
    const amb = queryPerson(mkCtx(), { personRef: "重名测试成员" });
    assert.equal(amb.ok, true);
    assert.equal(amb.status, "ambiguous");
    assert.ok(amb.candidates.length >= 2);
    assert.ok(utf8Len(amb) <= MAX_TOOL_RESPONSE_BYTES);

    // Identity query with oversized profile fields preserves purpose='identity' and stays <= 6000 B
    mem.savePersonaPerson(target, {
      nickname: "超长测试群友V",
      alias: "老V,".repeat(400),
      relationship: "核心群友".repeat(300),
    });
    mem.appendChatLog({ chatKey: room, senderId: target, senderName: "超长测试群友V", botId: bot, text: "测试身份查询" });
    const idRes = queryPerson(mkCtx(), { personRef: target, purpose: "identity" });
    assert.equal(idRes.ok, true);
    assert.equal(idRes.status, "resolved");
    assert.equal(idRes.purpose, "identity");
    assert.ok(utf8Len(idRes) <= MAX_TOOL_RESPONSE_BYTES);

    // Impossible-to-compress synthetic payload returns explicit ok:false reason='response_too_large'
    const hugeUncompressible = {
      ok: true,
      customBlob: "Z".repeat(8000),
    };
    const fallback = enforceToolPayloadBudget("memory_query_event", hugeUncompressible, { maxBytes: 1024 });
    assert.equal(fallback.ok, false);
    assert.equal(fallback.reason, "response_too_large");
    assert.equal(fallback.budgetTrimmed, true);
    assert.ok(utf8Len(fallback) <= 1024);

    // Surrogate-safe emoji clipping verified on DECODED strings (not just JSON-escaped text)
    const emojiPayload = enforceToolPayloadBudget("memory_query_person", {
      ok: true,
      person: { userId: target, displayName: "🎉".repeat(20) },
      wikiCard: "🔥🚀🐱".repeat(1200),
      memories: [],
      relations: [],
      recentMessages: [],
    });
    const encoded = JSON.stringify(emojiPayload);
    assert.ok(Buffer.byteLength(encoded, "utf8") <= MAX_TOOL_RESPONSE_BYTES);
    assertNoLoneSurrogatesDeep(emojiPayload);
    assertNoLoneSurrogatesDeep(JSON.parse(encoded));
  });

  await t.test("T05 & T06: budget-trimmed queryByDate reconciles fullCoverage, coverage.note, and timeBuckets spanning full window", () => {
    const syntheticTimeline = Array.from({ length: 20 }, (_, i) => ({
      id: 100 + i,
      atIso: `2027-01-01T${String(18 + Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}+08:00`,
      senderId: target,
      senderName: "群友甲",
      text: `第${i + 1}条超长完整记录内容：${"讨论今晚聚餐地点改期与流体力学考试重点复习计划".repeat(5)}`,
      _prio: i === 0 || i === 19 ? 3 : 1,
    }));
    const synthetic = {
      ok: true,
      window: {
        startMs: Date.parse("2027-01-01T18:00:00+08:00"),
        endMs: Date.parse("2027-01-02T00:00:00+08:00"),
        startIso: "2027-01-01T18:00+08:00",
        endIso: "2027-01-02T00:00+08:00",
        dayKey: "2027-01-01",
        endDayKey: "2027-01-01",
        precision: "day_part",
      },
      memories: [],
      episodes: [],
      timeline: syntheticTimeline,
      coverage: {
        fullCoverage: true,
        scanTruncated: false,
        hasMore: false,
        textTruncated: false,
        budgetTrimmed: false,
        scannedVisibleMessages: 20,
        totalVisibleMessages: 20,
        totalIsLowerBound: false,
        sampledMessages: 20,
        activeSpeakers: 1,
        topSpeakers: [{ userId: target, name: "群友甲", count: 20 }],
        timeBuckets: [
          { startIso: "2027-01-01T18:00+08:00", endIso: "2027-01-01T19:00+08:00", totalCount: 4, sampledCount: 4, firstLogId: 100, lastLogId: 103 },
          { startIso: "2027-01-01T19:00+08:00", endIso: "2027-01-01T20:00+08:00", totalCount: 4, sampledCount: 4, firstLogId: 104, lastLogId: 107 },
          { startIso: "2027-01-01T20:00+08:00", endIso: "2027-01-01T21:00+08:00", totalCount: 4, sampledCount: 4, firstLogId: 108, lastLogId: 111 },
          { startIso: "2027-01-01T21:00+08:00", endIso: "2027-01-01T22:00+08:00", totalCount: 4, sampledCount: 4, firstLogId: 112, lastLogId: 115 },
          { startIso: "2027-01-01T22:00+08:00", endIso: "2027-01-01T23:00+08:00", totalCount: 4, sampledCount: 4, firstLogId: 116, lastLogId: 119 },
        ],
        snapshotMaxLogId: 119,
        note: "已返回该时间段全部可见消息。",
      },
    };
    // Force budget trimming with a tighter cap (2600 B) so timeline items MUST be dropped
    const trimmed = enforceToolPayloadBudget("memory_query_by_date", synthetic, { maxBytes: 2600 });
    assert.equal(trimmed.ok, true);
    assert.ok(utf8Len(trimmed) <= 2600);
    assert.equal(trimmed.coverage.budgetTrimmed, true);
    assert.ok(trimmed.timeline.length < 20, "must drop timeline items under tight budget");
    assert.equal(trimmed.coverage.fullCoverage, false, "dropped timeline must flip fullCoverage=false");
    assert.equal(trimmed.coverage.sampledMessages, trimmed.timeline.length);
    assert.doesNotMatch(trimmed.coverage.note, /已返回.*全部/, "note must never falsely claim full coverage");
    if (trimmed.coverage.timeBuckets.length > 0) {
      const bucketSampleSum = trimmed.coverage.timeBuckets.reduce((s, b) => s + b.sampledCount, 0);
      assert.equal(bucketSampleSum, trimmed.timeline.length, "sum(timeBuckets.sampledCount) must equal timeline.length");
      // Merging adjacent buckets preserves the late-evening end boundary (23:00) instead of slicing it off!
      assert.equal(trimmed.coverage.timeBuckets[0].startIso, "2027-01-01T18:00+08:00");
      assert.equal(trimmed.coverage.timeBuckets.at(-1).endIso, "2027-01-01T23:00+08:00");
    }
  });

  await t.test("T03 & T04: composite cursor (afterCreatedAt, afterLogId, snapshotMaxLogId) handles 6,001 out-of-order rows, same-ms ties, and mid-pagination appends with zero loss or duplication", () => {
    const insertLog = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible, reply_to_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, '')
    `);

    // Case A (T03): 6,001 rows on 2027-04-10 where the FIRST inserted row (lowest id!) has the LATEST created_at!
    const dayA = Date.parse("2027-04-10T08:00:00+08:00");
    let lateRowId = 0;
    db.exec("BEGIN");
    lateRowId = Number(insertLog.run(
      room,
      peer,
      "压轴同学",
      "ooo-late",
      "这条最晚时间的消息ID最小，绝不能被翻页漏掉！",
      dayA + 7000 * 1000,
      bot,
    ).lastInsertRowid);
    for (let i = 0; i < 6000; i++) {
      insertLog.run(room, "10000044", "普通群友", `ooo-${i}`, `顺序消息${i}`, dayA + i * 1000, bot);
    }
    db.exec("COMMIT");

    const p1 = queryByDate(mkCtx({ nowMs: dayA + 10_000_000 }), { timeSpec: { date: "2027-04-10" }, budget: 20 });
    assert.equal(p1.ok, true);
    assert.ok(utf8Len(p1) <= MAX_TOOL_RESPONSE_BYTES);
    assert.equal(p1.coverage.scanTruncated, true);
    assert.equal(p1.coverage.hasMore, true);
    assert.equal(p1.coverage.totalIsLowerBound, true);
    assert.ok(p1.coverage.nextAfterCreatedAt > 0 && p1.coverage.nextAfterLogId > 0);
    assert.ok(p1.coverage.nextAfterLogId > lateRowId, "last row of page 1 has larger id than lateRowId");

    // Append a brand-new row on 2027-04-10 AFTER page 1 snapshot; page 2 with snapshotMaxLogId MUST NOT include it
    const appendedAfterSnap = Number(insertLog.run(
      room,
      peer,
      "迟到新消息",
      "ooo-after-snap",
      "翻页后新插入的消息不应混入旧快照",
      dayA + 8000 * 1000,
      bot,
    ).lastInsertRowid);
    assert.ok(appendedAfterSnap > p1.coverage.snapshotMaxLogId);

    const p2 = queryByDate(mkCtx({ nowMs: dayA + 10_000_000 }), {
      timeSpec: { date: "2027-04-10" },
      afterCreatedAt: p1.coverage.nextAfterCreatedAt,
      afterLogId: p1.coverage.nextAfterLogId,
      snapshotMaxLogId: p1.coverage.snapshotMaxLogId,
      budget: 20,
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.coverage.scanTruncated, false);
    assert.equal(p2.coverage.scannedVisibleMessages, 1, "must find the exact 1 remaining low-ID late-timestamp row");
    assert.equal(p2.timeline.length, 1);
    assert.equal(p2.timeline[0].id, lateRowId);
    assert.match(p2.timeline[0].text, /绝不能被翻页漏掉/);

    // Case B (T04): 6,003 rows sharing the EXACT SAME millisecond timestamp across 2 pages -> 6000 + 3, zero dup/loss
    const dayB = Date.parse("2027-04-11T12:00:00+08:00");
    db.exec("BEGIN");
    for (let i = 0; i < 6003; i++) {
      insertLog.run(room, "10000044", "同毫秒测试", `tie-${i}`, `同毫秒消息内容${i}`, dayB, bot);
    }
    db.exec("COMMIT");

    const t1 = queryByDate(mkCtx({ nowMs: dayB + 10_000 }), { timeSpec: { date: "2027-04-11" }, budget: 20 });
    assert.equal(t1.coverage.scanTruncated, true);
    assert.equal(t1.coverage.scannedVisibleMessages, 6000);
    const t2 = queryByDate(mkCtx({ nowMs: dayB + 10_000 }), {
      timeSpec: { date: "2027-04-11" },
      afterCreatedAt: t1.coverage.nextAfterCreatedAt,
      afterLogId: t1.coverage.nextAfterLogId,
      snapshotMaxLogId: t1.coverage.snapshotMaxLogId,
      budget: 20,
    });
    assert.equal(t2.coverage.scanTruncated, false);
    assert.equal(t2.coverage.scannedVisibleMessages, 3);
    assert.equal(t2.timeline.length, 3);
    assert.ok(t2.timeline.every(r => r.id > t1.coverage.nextAfterLogId));
  });

  await t.test("T09: bridge enforces version invalidation before cache, fixed turn clock, requestCount/executionCount/cacheHitCount, and maxRequests ceiling", async () => {
    mem.appendChatLog({ chatKey: room, senderId: peer, senderName: "阿明", botId: bot, text: "晚上八点一起开黑打球" });
    const bridge = createMemoryToolBridge();
    const token = bridge.getOrCreateSessionToken(room);
    const fixedMidnightAnchor = Date.parse("2027-05-01T23:59:59+08:00");
    const turn = bridge.beginTurn({
      chatKey: room,
      botId: bot,
      requesterId: peer,
      isOwner: false,
      ownerQQ: owner,
      maxCalls: 3,
      maxRequests: 6,
      nowMs: fixedMidnightAnchor,
    });

    try {
      const r1 = bridge.dispatchToolCall(token, "memory_query_person", { personRef: peer, purpose: "identity", groupId: "999999" });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.ok, true);

      // Identical call hits cache (does NOT increment executionCount)
      const r2 = bridge.dispatchToolCall(token, "memory_query_person", { purpose: "identity", personRef: peer });
      assert.equal(r2.status, 200);
      assert.equal(r2.body.ok, true);

      // Fixed turn clock anchors relative 'today' consistently to 2027-05-01
      const d1 = bridge.dispatchToolCall(token, "memory_query_by_date", { timeSpec: { unit: "day", offset: 0 } });
      assert.equal(d1.body.ok, true);
      assert.equal(d1.body.window.dayKey, "2027-05-01");

      // 3rd identical call trips duplicate loop breaker
      const r3 = bridge.dispatchToolCall(token, "memory_query_person", { personRef: peer, purpose: "identity" });
      assert.equal(r3.body.ok, false);
      assert.equal(r3.body.reason, "duplicate_tool_call_limit");

      // 3rd distinct execution consumes final executionCount slot
      const r4 = bridge.dispatchToolCall(token, "memory_query_person", { personRef: peer, purpose: "intro" });
      assert.equal(r4.body.ok, true);

      // 4th distinct execution hits maxCalls=3
      const r5 = bridge.dispatchToolCall(token, "memory_query_evidence", { logIds: [1] });
      assert.equal(r5.body.ok, false);
      assert.equal(r5.body.reason, "turn_tool_budget_exceeded");

      // 7th total request hits maxRequests=6 hard ceiling even on a cache-eligible call
      const r6 = bridge.dispatchToolCall(token, "memory_query_by_date", { timeSpec: { unit: "day", offset: 0 } });
      assert.equal(r6.body.ok, false);
      assert.equal(r6.body.reason, "turn_request_budget_exceeded");

      // Mid-turn forget invalidates cached entry BEFORE cache lookup!
      mem.bumpForgetVersion();
      const stale = bridge.dispatchToolCall(token, "memory_query_person", { personRef: peer, purpose: "identity" });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.reason, "turn_revision_stale");

      const st = bridge.getStats();
      assert.equal(st.requestCount, 7);
      assert.equal(st.executionCount, 3);
      assert.equal(st.cacheHitCount, 1);
      assert.equal(st.duplicateBlocked, 1);
      assert.equal(st.budgetBlocked, 2);
      assert.ok(st.maxResponseBytes > 0 && st.maxResponseBytes <= MAX_TOOL_RESPONSE_BYTES);
    } finally {
      turn.end();
      await bridge.close();
    }
  });

  await t.test("T10: >4,000 unindexed historical logs honestly report ftsIncomplete on first pass and surface earliest clue once backfill completes", () => {
    const ftsRoom = "group:234567";
    const insertLog = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible, reply_to_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, '')
    `);
    const base = Date.parse("2026-10-01T10:00:00+08:00");
    db.exec("BEGIN");
    const earliestId = Number(insertLog.run(
      ftsRoom,
      peer,
      "考古群友",
      "fts-old-clue",
      "重要线索：超导磁悬浮答辩定在十月十八号下午两点",
      base,
      bot,
    ).lastInsertRowid);
    for (let i = 0; i < 4050; i++) {
      insertLog.run(ftsRoom, "10000044", "刷屏群友", `fts-pad-${i}`, `日常灌水记录编号${i}`, base + (i + 1) * 1000, bot);
    }
    db.exec("COMMIT");

    // 1st queryEvent backfills newest 4,000 logs -> earliestId is NOT indexed yet, MUST flag ftsIncomplete=true!
    const pass1 = queryEvent(mkCtx({ chatKey: ftsRoom }), { topicTerms: ["超导磁悬浮"] });
    assert.equal(pass1.ok, true);
    assert.equal(pass1.ftsIncomplete, true);
    assert.equal(pass1.logs.length, 0);
    assert.match(pass1.note, /分批补齐中/);

    // 2nd queryEvent backfills remaining 51 logs -> backfill completes, ftsIncomplete clears, earliest clue found!
    const pass2 = queryEvent(mkCtx({ chatKey: ftsRoom }), { topicTerms: ["超导磁悬浮"] });
    assert.equal(pass2.ok, true);
    assert.equal(pass2.ftsIncomplete, undefined);
    assert.ok(pass2.logs.some(l => l.id === earliestId), "earliest historical clue must be found once backfill completes");
    assert.ok(utf8Len(pass2) <= MAX_TOOL_RESPONSE_BYTES);
  });

  await t.test("T13 & T14: continuation pages never claim full window coverage, and 12,001 out-of-order + tied-ms rows paginate across 3 pages with zero loss/dup", () => {
    const pageRoom = "group:345678";
    const insertLog = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible, reply_to_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, '')
    `);

    // T13: 6,001 rows on 2027-06-01 -> page 2 returns remaining 1 row, MUST NOT claim fullCoverage or "全部"
    const day13 = Date.parse("2027-06-01T10:00:00+08:00");
    db.exec("BEGIN");
    for (let i = 0; i < 6001; i++) {
      insertLog.run(pageRoom, "10000044", "续页群友", `t13-${i}`, `续页验证消息第${i}条`, day13 + i * 1000, bot);
    }
    db.exec("COMMIT");

    const p1 = queryByDate(mkCtx({ chatKey: pageRoom, nowMs: day13 + 20_000_000 }), { timeSpec: { date: "2027-06-01" }, budget: 20 });
    assert.equal(p1.coverage.isContinuationPage, false);
    assert.equal(p1.coverage.scanTruncated, true);
    assert.equal(p1.coverage.fullCoverage, false);

    const p2 = queryByDate(mkCtx({ chatKey: pageRoom, nowMs: day13 + 20_000_000 }), {
      timeSpec: { date: "2027-06-01" },
      afterCreatedAt: p1.coverage.nextAfterCreatedAt,
      afterLogId: p1.coverage.nextAfterLogId,
      snapshotMaxLogId: p1.coverage.snapshotMaxLogId,
      budget: 20,
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.coverage.isContinuationPage, true);
    assert.equal(p2.coverage.pageFullCoverage, true);
    assert.equal(p2.coverage.fullCoverage, false, "continuation final page must NEVER claim fullCoverage=true");
    assert.equal(p2.coverage.hasMore, false);
    assert.equal(p2.coverage.windowTotalKnown, false);
    assert.equal(p2.coverage.scannedVisibleMessages, 1);
    assert.doesNotMatch(p2.coverage.note, /已返回该时间段全部/, "continuation page note must never claim full window coverage");
    assert.match(p2.coverage.note, /不能视为已阅读完整时间段/);

    // T14: 12,001 rows on 2027-06-02 mixing out-of-order latest row (lowest ID) + identical-ms ties across 3 pages
    const day14 = Date.parse("2027-06-02T08:00:00+08:00");
    let finalRowId = 0;
    db.exec("BEGIN");
    finalRowId = Number(insertLog.run(
      pageRoom,
      peer,
      "三页压轴",
      "t14-last",
      "第12001条最晚时间压轴消息",
      day14 + 20_000 * 1000,
      bot,
    ).lastInsertRowid);
    for (let i = 0; i < 6000; i++) {
      // First 6,000 include 500 tied-ms messages right across page 1/2 boundary
      const ts = i >= 5750 ? day14 + 6000 * 1000 : day14 + i * 1000;
      insertLog.run(pageRoom, "10000044", "三页群友", `t14-a-${i}`, `第一批消息${i}`, ts, bot);
    }
    for (let i = 0; i < 6000; i++) {
      const ts = i < 250 ? day14 + 6000 * 1000 : day14 + (6001 + i) * 1000;
      insertLog.run(pageRoom, "10000045", "三页群友乙", `t14-b-${i}`, `第二批消息${i}`, ts, bot);
    }
    db.exec("COMMIT");

    const q1 = queryByDate(mkCtx({ chatKey: pageRoom, nowMs: day14 + 30_000_000 }), { timeSpec: { date: "2027-06-02" }, budget: 20 });
    assert.equal(q1.coverage.scanTruncated, true);
    assert.equal(q1.coverage.scannedVisibleMessages, 6000);
    // Append new message mid-pagination; snapshotMaxLogId MUST keep it out of pages 2 & 3
    insertLog.run(pageRoom, peer, "中途插入", "t14-mid", "中途新消息", day14 + 25_000 * 1000, bot);

    const q2 = queryByDate(mkCtx({ chatKey: pageRoom, nowMs: day14 + 30_000_000 }), {
      timeSpec: { date: "2027-06-02" },
      afterCreatedAt: q1.coverage.nextAfterCreatedAt,
      afterLogId: q1.coverage.nextAfterLogId,
      snapshotMaxLogId: q1.coverage.snapshotMaxLogId,
      budget: 20,
    });
    assert.equal(q2.coverage.isContinuationPage, true);
    assert.equal(q2.coverage.scanTruncated, true);
    assert.equal(q2.coverage.fullCoverage, false);
    assert.equal(q2.coverage.scannedVisibleMessages, 6000);

    const q3 = queryByDate(mkCtx({ chatKey: pageRoom, nowMs: day14 + 30_000_000 }), {
      timeSpec: { date: "2027-06-02" },
      afterCreatedAt: q2.coverage.nextAfterCreatedAt,
      afterLogId: q2.coverage.nextAfterLogId,
      snapshotMaxLogId: q1.coverage.snapshotMaxLogId,
      budget: 20,
    });
    assert.equal(q3.coverage.isContinuationPage, true);
    assert.equal(q3.coverage.scanTruncated, false);
    assert.equal(q3.coverage.pageFullCoverage, true);
    assert.equal(q3.coverage.fullCoverage, false);
    assert.equal(q3.coverage.scannedVisibleMessages, 1);
    assert.equal(q3.timeline.length, 1);
    assert.equal(q3.timeline[0].id, finalRowId);
  });

  await t.test("T15..T18: real bridge does not cache ftsIncomplete results; 4,001 tokenless rows advance backfill; update/hide/restore/delete maintain FTS state cleanly", async () => {
    const emojiRoom = "group:456789";
    const insertLog = db.prepare(`
      INSERT INTO chat_log(chat_key, sender_id, sender_name, message_id, text, created_at, bot_id, is_bot, memory_visible, reply_to_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, '')
    `);
    const base = Date.parse("2026-11-01T10:00:00+08:00");
    let clueId = 0;
    let emojiEditableId = 0;
    db.exec("BEGIN");
    clueId = Number(insertLog.run(
      emojiRoom,
      peer,
      "早期同学",
      "t16-clue",
      "nuclearfusion reactor review scheduled Friday",
      base,
      bot,
    ).lastInsertRowid);
    for (let i = 0; i < 4001; i++) {
      const id = Number(insertLog.run(
        emojiRoom,
        "10000077",
        "😂🔥",
        `t16-emo-${i}`,
        "🎉😂✨...",
        base + (i + 1) * 1000,
        bot,
      ).lastInsertRowid);
      if (i === 0) emojiEditableId = id;
    }
    db.exec("COMMIT");

    // T15 & T16: Call via REAL bridge twice in the SAME turn -> 1st returns ftsIncomplete:true (NOT cached!),
    // 2nd advances past all 4,001 tokenless emoji rows and finds clueId with ftsIncomplete cleared!
    const bridge = createMemoryToolBridge();
    const token = bridge.getOrCreateSessionToken(emojiRoom);
    const turn = bridge.beginTurn({
      chatKey: emojiRoom,
      botId: bot,
      requesterId: peer,
      isOwner: false,
      ownerQQ: owner,
      maxCalls: 4,
      maxRequests: 8,
    });
    try {
      const b1 = bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["nuclearfusion"] });
      assert.equal(b1.status, 200);
      assert.equal(b1.body.ok, true);
      assert.equal(b1.body.ftsIncomplete, true);
      assert.equal(b1.body.logs.length, 0);

      const b2 = bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["nuclearfusion"] });
      assert.equal(b2.status, 200);
      assert.equal(b2.body.ok, true);
      assert.equal(b2.body.ftsIncomplete, undefined);
      assert.ok(b2.body.logs.some(l => l.id === clueId), "bridge must advance past 4,001 tokenless emoji rows and find earliest clue");

      // 3rd identical call NOW hits cache because complete result WAS cached!
      const b3 = bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["nuclearfusion"] });
      assert.equal(b3.status, 200);
      assert.ok(b3.body.logs.some(l => l.id === clueId));

      const st = bridge.getStats();
      assert.equal(st.executionCount, 2, "incomplete 1st + completing 2nd = 2 executions; 3rd hit cache");
      assert.equal(st.cacheHitCount, 1);
    } finally {
      turn.end();
      await bridge.close();
    }

    // T17: Updating a previously tokenless row to real text invalidates its empty map row and re-indexes it!
    const mapBefore = db.prepare("SELECT tokens FROM memory_fts_map WHERE source_kind='log' AND source_id=?").get(emojiEditableId);
    assert.equal(mapBefore?.tokens, "", "tokenless row recorded as processed with empty tokens");
    db.prepare("UPDATE chat_log SET text=? WHERE id=?").run("后来补录了低温超导实验记录", emojiEditableId);
    const mapAfterUpdate = db.prepare("SELECT COUNT(*) AS n FROM memory_fts_map WHERE source_kind='log' AND source_id=?").get(emojiEditableId);
    assert.equal(mapAfterUpdate.n, 0, "UPDATE trigger must clear stale tokenless map entry");
    const afterEditQuery = queryEvent(mkCtx({ chatKey: emojiRoom }), { topicTerms: ["低温超导"] });
    assert.equal(afterEditQuery.ok, true);
    assert.ok(afterEditQuery.logs.some(l => l.id === emojiEditableId), "updated row must be re-indexed and searchable");

    // T18: Hide -> clears map; restore -> re-processed; delete -> clears map cleanly
    const t18Id = Number(insertLog.run(emojiRoom, "10000077", "😂", "t18-emo", "🔥🔥🔥", base + 9_000_000, bot).lastInsertRowid);
    queryEvent(mkCtx({ chatKey: emojiRoom }), { topicTerms: ["低温超导"] });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_fts_map WHERE source_kind='log' AND source_id=?").get(t18Id).n, 1);
    db.prepare("UPDATE chat_log SET memory_visible=0 WHERE id=?").run(t18Id);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_fts_map WHERE source_kind='log' AND source_id=?").get(t18Id).n, 0, "hide clears tokenless map entry");
    db.prepare("UPDATE chat_log SET memory_visible=1, text=? WHERE id=?").run("恢复可见后的天体物理笔记", t18Id);
    const afterRestore = queryEvent(mkCtx({ chatKey: emojiRoom }), { topicTerms: ["天体物理"] });
    assert.ok(afterRestore.logs.some(l => l.id === t18Id), "restored row must be re-indexed cleanly");
    db.prepare("DELETE FROM chat_log WHERE id=?").run(t18Id);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_fts_map WHERE source_kind='log' AND source_id=?").get(t18Id).n, 0, "delete clears map entry");
  });

  await t.test("T19 & T20: single long item < 6KB still flags textTruncated=true, and same-minute timeBuckets have non-zero display span", () => {
    const tRoom = "group:345678";
    const sameMinBase = Date.parse("2027-07-07T19:00:10+08:00");
    const longText = "这是一条超过三百五十个字符的完整原始发言内容用于验证缩略标记。".repeat(14); // > 400 chars
    const longLogId = mem.appendChatLog({
      chatKey: tRoom,
      senderId: peer,
      senderName: "长文同学",
      messageId: "t19-long",
      botId: bot,
      text: longText,
    });
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(sameMinBase, longLogId);
    const secondId = mem.appendChatLog({
      chatKey: tRoom,
      senderId: peer,
      senderName: "长文同学",
      messageId: "t20-same-min",
      botId: bot,
      text: "同一分钟内的第二条简短消息",
    });
    db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(sameMinBase + 25_000, secondId);

    // T19: queryEvidence on single 400-char log is well below 6 KB yet MUST report textTruncated=true!
    const ev = queryEvidence(mkCtx({ chatKey: tRoom }), { logIds: [longLogId] });
    assert.equal(ev.ok, true);
    assert.ok(utf8Len(ev) < 2000, "total response well under 6 KB fast path");
    assert.equal(ev.textTruncated, true, "top-level textTruncated must reflect initial snippet clipping");
    assert.equal(ev.logs[0].textTruncated, true, "item-level textTruncated must mark clipped evidence");

    // T19b: queryEvent on that single long log (< 6 KB) also sets textTruncated=true
    const qEv = queryEvent(mkCtx({ chatKey: tRoom }), { topicTerms: ["缩略标记"] });
    assert.equal(qEv.ok, true);
    assert.equal(qEv.textTruncated, true);

    // T20: All messages inside 19:00:10..19:00:35 -> timeBucket has non-zero display span (endIso > startIso)
    const dRes = queryByDate(mkCtx({ chatKey: tRoom, nowMs: sameMinBase + 3600_000 }), { timeSpec: { date: "2027-07-07" } });
    assert.equal(dRes.ok, true);
    assert.equal(dRes.coverage.timeBuckets.length, 1);
    assert.ok(
      dRes.coverage.timeBuckets[0].endIso > dRes.coverage.timeBuckets[0].startIso,
      `same-minute bucket must not have zero-length display: ${JSON.stringify(dRes.coverage.timeBuckets[0])}`,
    );
  });
});

test("T11 & T12: tasks.mjs honors v5 vs legacy assoc scheduling, ml-daemon skips reranker pre-warm and records per-mode metrics", async t => {
  const tasksSrc = fs.readFileSync(path.join(root, "sidecars", "gateway", "lib", "tasks.mjs"), "utf8");
  const start = tasksSrc.indexOf("export function createScheduledTasks");
  assert.ok(start >= 0);

  const runTasksWithCfg = async (cfg) => {
    const events = [];
    const createTasks = vm.runInNewContext(tasksSrc.slice(start + 7) + "\ncreateScheduledTasks", {
      process: { cwd: () => "offline" },
      getCatWorkspaceDir: () => "offline",
      resolveModelId: () => "main",
      isTransientUpstreamReply: () => false,
      getForgetVersion: () => 0,
      loadConfig: () => cfg,
      getAppMeta: () => String(Date.now()),
      setAppMeta() {},
      syncPendingMemoryEmbeddings: async () => ({ synced: 3 }),
      runMemoryDistillCycle: async () => { events.push("distill"); return { results: [{ saved: 1 }] }; },
      buildMemoryAssoc: async () => { events.push("assoc"); return { ok: true }; },
      compilePersonWikiCards: async () => { events.push("wiki"); return { compiled: 1 }; },
      runMemoryMaintenanceCycle: async () => { events.push("maintenance"); return { ran: true, pruned: 0, compressed: 1 }; },
    });
    const tasks = createTasks({
      isAcpBackend: () => true,
      getAcpClient: () => ({}),
      getSelfId: () => bot,
      getLastDistillTickAt: () => 0,
      setLastDistillTickAt() {},
      log() {},
    });
    await tasks.checkMemoryDistillTick();
    return events;
  };

  // T11a: v5 mode skips auto assoc even when legacy assocEnabled:true, and never duplicates Wiki in same tick
  const v5Events = await runTasksWithCfg({
    dryRun: false, paused: false, mimicStyleEnabled: false,
    memoryDistillEnabled: true, memoryCompressEnabled: true, assocEnabled: true,
  });
  assert.deepEqual(v5Events, ["distill", "wiki", "maintenance"]);

  // T11b: legacy Push-RAG mode (memoryOnDemandTools: false) still runs assoc when assocEnabled:true
  const legacyEvents = await runTasksWithCfg({
    dryRun: false, paused: false, mimicStyleEnabled: false,
    memoryDistillEnabled: true, memoryCompressEnabled: false, memoryOnDemandTools: false, assocEnabled: true,
  });
  assert.deepEqual(legacyEvents, ["distill", "assoc", "wiki", "maintenance"]);

  // T12: ml-daemon startup pre-warm excludes warmReranker, conditionally warms warmVerifier (skipped in v5 cloud mode), and records attempts + per-mode counts/ms
  const mlSrc = fs.readFileSync(path.join(root, "shared", "ml-daemon.mjs"), "utf8");
  assert.doesNotMatch(mlSrc, /warmList\.push\(\s*warmReranker\s*\)|for\s*\(\s*const\s+warm\s+of\s*\[[^\]]*warmReranker/);
  assert.match(mlSrc, /warmList\.push\(\s*warmVerifier\s*\)/);

  const { createMlHandler } = await import("../shared/ml-daemon.mjs");
  const server = createServer(createMlHandler({
    rerank: async () => ({ ok: true, scores: [1.5] }),
    verify: async (body) => ({
      ok: true,
      passed: true,
      indices: [1],
      timing: { mode: body.audit ? `audit:${body.audit}` : "documents" },
    }),
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await localJson(`${base}/rerank`, "POST", { query: "测试", passages: ["候选"] })).ok, true);
  assert.equal((await localJson(`${base}/verify`, "POST", { audit: "write", query: "我下周考试", documents: ["下周考试"] })).ok, true);
  assert.equal((await localJson(`${base}/verify`, "POST", { audit: "wiki", query: "TA喜欢猫。", documents: ["喜欢猫"] })).ok, true);
  assert.equal((await localJson(`${base}/verify`, "POST", { audit: "revise", query: "考试改周五", documents: ["周三考试", "周五考试"] })).ok, true);
  assert.equal((await localJson(`${base}/verify`, "POST", { query: "她养猫吗", documents: ["养了一只橘猫"] })).ok, true);

  const health = await localJson(`${base}/health`, "GET");
  assert.ok(health.stats.rerankAttempts >= 1);
  assert.ok(health.stats.rerankCalls >= 1);
  assert.ok(health.stats.verify.attempts >= 4);
  assert.ok(health.stats.verify.byMode["audit:write"] >= 1);
  assert.ok(health.stats.verify.byMode["audit:wiki"] >= 1);
  assert.ok(health.stats.verify.byMode["audit:revise"] >= 1);
  assert.ok(health.stats.verify.byMode.documents >= 1);
  assert.equal(typeof health.stats.verify.byModeMs["audit:wiki"], "number");

  // gateway.mjs & memory.mjs gate warmMemoryIndex behind legacy non-v5 mode
  const gwSrc = fs.readFileSync(path.join(root, "sidecars", "gateway", "gateway.mjs"), "utf8");
  assert.match(gwSrc, /memoryOnDemandTools\s*===\s*false\)\s*warmMemoryIndex\(log\)/);
  const memSrc = fs.readFileSync(path.join(root, "shared", "memory.mjs"), "utf8");
  assert.match(memSrc, /memoryOnDemandTools\s*===\s*false\)\s*warmMemoryIndex\(undefined,\s*dbInstance\)/);
});

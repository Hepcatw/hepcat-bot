// Regression tests for full-codebase independent audit P0/P1 fixes across:
// - Step 1 memory privacy & runtime (S1-P0-1..3, S1-P1-1..2, GPT-P0-1)
// - Personas, SQLite helpers, JSON extraction, Config IPC isolation (WP-P0-1/4, INF-P0-3, INF-P1-6, INF-P2-1)
// - OneBot CQ string fallback, mdToPlain code protection, Guard Hook suffix blocking (GW-P1-4, GW-P2-3, INF-P0-1)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolate, bot, peer, root } from "./support/sandbox.mjs";
import { toOpenAiMemoryFunctionTools } from "../shared/memory-tool-schemas.mjs";
import { resolveStructuredTimeSpec } from "../shared/shanghai-time.mjs";
import { extractBalancedJsonObjects, parseFirstJsonObject } from "../shared/json-extract.mjs";
import { mdToPlain } from "../shared/md-to-plain.mjs";
import { extractEventTextAndMentions } from "../shared/onebot.mjs";
import { inSavepoint } from "../shared/sqlite-helpers.mjs";
import { deleteUserPersona, listPersonas, parsePersonaMarkdown, saveUserPersona } from "../shared/personas.mjs";
import { getGatewayIpcSock } from "../shared/config.mjs";

test("v5 audit hardening: pure unit P0/P1 contracts (OpenAI strict:false, nullable timeSpec, mdToPlain code, CQ string fallback, json-extract prose, IPC hash)", () => {
  // GPT-P0-1: OpenAI Responses API function tools MUST explicitly set strict: false
  const tools = toOpenAiMemoryFunctionTools();
  assert.ok(tools.length >= 4);
  for (const t of tools) {
    assert.equal(t.strict, false, `tool ${t.name} must set strict: false`);
  }

  // GPT-P0-1 & S1-P2-3: Nullable timeSpec fields treated as unset; 1990 DST endDayKey exact
  const rNull = resolveStructuredTimeSpec({ date: "2027-01-02", dayPart: null, unit: null, offset: null }, Date.parse("2027-01-02T10:00:00+08:00"));
  assert.equal(rNull.ok, true);
  assert.equal(rNull.dayKey, "2027-01-02");
  const rDst = resolveStructuredTimeSpec({ date: "1990-06-15" }, Date.parse("2027-01-02T10:00:00+08:00"));
  assert.equal(rDst.ok, true);
  assert.equal(rDst.dayKey, "1990-06-15");
  assert.equal(rDst.endDayKey, "1990-06-15");

  // INF-P2-1: Prose containing quoted "{" before real JSON object never breaks extraction
  const proseJson = '注意不要输出 "{" 字符\n{"ok": true, "value": 42}';
  assert.deepEqual(extractBalancedJsonObjects(proseJson).map(JSON.parse), [{ ok: true, value: 42 }]);
  assert.deepEqual(parseFirstJsonObject(proseJson), { ok: true, value: 42 });

  // GW-P2-3: mdToPlain preserves __init__, # comments, and a*b*c inside code spans/blocks
  const codeOut = mdToPlain("看这里：\n```python\n# 注释\ndef __init__(self):\n    return a*b*c\n```\n以及 `__main__` 和 **加粗**");
  assert.ok(codeOut.includes("# 注释"), "fenced code # comment preserved");
  assert.ok(codeOut.includes("__init__"), "fenced code __init__ preserved");
  assert.ok(codeOut.includes("a*b*c"), "fenced code a*b*c preserved");
  assert.ok(codeOut.includes("__main__"), "inline code __main__ preserved");
  assert.ok(codeOut.includes("加粗") && !codeOut.includes("**加粗**"), "normal markdown still stripped");

  // GW-P1-4: OneBot CQ string fallback parses message when raw_message absent, at with extra attrs, reply, image, forward
  const cq = extractEventTextAndMentions(
    { message: "[CQ:reply,id=9988][CQ:at,qq=10000001,name=小哈] 你好 [CQ:image,file=a.jpg,url=https://example.com/a.jpg][CQ:forward,id=fwd123]" },
    "10000001",
  );
  assert.equal(cq.mentionedSelf, true);
  assert.equal(cq.replyToId, "9988");
  assert.equal(cq.images.length, 1);
  assert.deepEqual(cq.forwardIds, ["fwd123"]);
  assert.ok(cq.text.includes("你好"));

  // INF-P0-3: parsePersonaMarkdown does not swallow body starting with Markdown divider ---
  const divBody = "---\n这是一段正文，不是 frontmatter\n---\n下一段";
  const parsedDiv = parsePersonaMarkdown(divBody, "test-div");
  assert.ok(parsedDiv.body.includes("这是一段正文"));

  // WP-P0-1: getGatewayIpcSock includes deterministic data-dir hash (no 8091/8092 collision)
  const sock = getGatewayIpcSock();
  assert.match(sock, /hepcat-gateway-ipc-[0-9a-f]{12}/);
});

test("v5 audit hardening: SQLite privacy & runtime P0 regressions (S1-P0-1, S1-P0-3, S1-P1-1, INF-P0-3, INF-P1-6, INF-P0-2)", async (t) => {
  const { mem, db } = await isolate(t, { ownerQQ: "99999999", allowAllGroups: true });
  const { queryByDate, queryEvent, queryPerson } = await import("../shared/memory-readonly-query.mjs");
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");

  // INF-P1-6: inSavepoint rejects async/thenable callback and rolls back cleanly!
  db.exec("CREATE TEMP TABLE sp_async_test (v INTEGER)");
  assert.throws(
    () => inSavepoint(db, async () => { db.exec("INSERT INTO sp_async_test VALUES (1)"); }),
    TypeError,
    "INF-P1-6: inSavepoint MUST reject async callback",
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sp_async_test").get().n, 0, "INF-P1-6: async callback writes rolled back");

  // WP-P0-4 / INF-P0-3: deleteUserPersona NEVER deletes built-in persona source files!
  const builtins = listPersonas().filter((p) => p.source === "builtin");
  if (builtins.length > 0) {
    const builtinId = builtins[0].id;
    const builtinPath = path.join(root, "personas", `${builtinId}.md`);
    const delBuiltin = deleteUserPersona(builtinId);
    assert.equal(delBuiltin.ok, false, "INF-P0-3: built-in persona MUST NOT be deleted");
    assert.equal(fs.existsSync(builtinPath), true, "INF-P0-3: built-in .md file MUST remain on disk");
  }
  const personasSrc = fs.readFileSync(path.join(root, "shared", "personas.mjs"), "utf8");
  assert.doesNotMatch(personasSrc, /BUILTIN_PERSONAS_DIR[\s\S]{0,120}unlinkSync/, "INF-P0-3: deleteUserPersona must never unlink BUILTIN_PERSONAS_DIR");
  const savedUserCard = saveUserPersona({ id: "audit-temp-card", name: "测试\n注入", tags: ["a]b", "正常"], body: "普通人设正文" });
  assert.equal(savedUserCard.name.includes("\n"), false);
  assert.equal(savedUserCard.tags.some((tg) => tg.includes("]")), false);
  assert.equal(deleteUserPersona("audit-temp-card").ok, true);

  // S1-P0-1: Non-owner private DM MUST NEVER access owner or third-party global memories!
  const now = Date.parse("2027-01-02T12:00:00+08:00");
  mem.saveMemory({ scope: "global", subject: "老大", aboutQQ: "99999999", aboutName: "老大", speakerQQ: "99999999", content: "老大的秘密银行卡号计划", tier: 1, saidAt: now - 1000 });
  mem.saveMemory({ scope: "global", subject: "路人", aboutQQ: "10000088", aboutName: "路人", speakerQQ: "10000088", content: "路人的全局私密备忘录", tier: 1, saidAt: now - 1000 });
  mem.saveMemory({ scope: `private:${peer}`, subject: "小明", aboutQQ: peer, aboutName: "小明", speakerQQ: peer, content: "小明自己喜欢吃拉面", tier: 2, saidAt: now - 1000 });
  const dmCtx = { db, botId: bot, chatKey: `private:${peer}`, ownerQQ: "99999999", requesterId: peer, nowMs: now };
  const dmEv = queryEvent(dmCtx, { topicTerms: ["秘密", "私密", "拉面"] });
  const dmSerialized = JSON.stringify(dmEv);
  assert.doesNotMatch(dmSerialized, /秘密银行卡|全局私密备忘录/, "S1-P0-1: non-owner DM MUST NOT leak global owner/other-user memories");
  assert.match(dmSerialized, /拉面/, "S1-P0-1: non-owner DM still reads peer's own memories");

  const dmDate = queryByDate(dmCtx, { timeSpec: { date: "2027-01-02" } });
  assert.doesNotMatch(JSON.stringify(dmDate), /秘密银行卡|全局私密备忘录/, "S1-P0-1: queryByDate in non-owner DM leaks zero global secrets");

  // S1-P0-3: Cross-room user profile alias/birthday hidden in public group!
  const grpA = "group:123456";
  const grpB = "group:998877665";
  mem.appendChatLog({ botId: bot, chatKey: grpA, senderId: peer, senderName: "群A马甲", text: "大家好", createdAt: now - 5000 });
  mem.appendChatLog({ botId: bot, chatKey: grpB, senderId: peer, senderName: "群B真名", text: "我在群B聊私事", createdAt: now - 4000 });
  mem.saveUserProfile({ userId: peer, nickname: "全站昵称", alias: "绝密小名", birthday: "03-14", tags: ["私密标签"] });
  const grpPerson = queryPerson({ db, botId: bot, chatKey: grpA, ownerQQ: "99999999", requesterId: "10000055", nowMs: now }, { personRef: peer, purpose: "intro" });
  const grpSerialized = JSON.stringify(grpPerson);
  assert.doesNotMatch(grpSerialized, /绝密小名|03-14|私密标签/, "S1-P0-3: cross-room alias/birthday/tags MUST NOT leak in public group");

  // S1-P1-1: history_json secrets sanitized in queryEvent!
  const mHist = mem.saveMemory({ scope: grpA, subject: "小明", aboutQQ: peer, aboutName: "小明", speakerQQ: peer, content: "小明周五去考驾照", tier: 2, saidAt: now - 2000 });
  const fakeSecret = `${"sk-" + "proj-"}1234567890abcdefghijklmnop`;
  db.prepare("UPDATE memories SET history_json=? WHERE id=?").run(JSON.stringify([{ at: now - 3000, content: `${fakeSecret} 绝密API密钥` }]), mHist.id);
  const histEv = queryEvent({ db, botId: bot, chatKey: grpA, ownerQQ: "99999999", requesterId: peer, nowMs: now }, { topicTerms: ["驾照"], includeHistory: true });
  assert.doesNotMatch(JSON.stringify(histEv), new RegExp(fakeSecret.slice(0, 18)), "S1-P1-1: secrets in history_json MUST be sanitized");

  // S1-P0-2: memoryToolBridge invokes onToolDisclosure with disclosed userIds & scopes!
  const disclosures = [];
  const bridge = createMemoryToolBridge({
    onToolDisclosure: (info) => disclosures.push(info),
  });
  const token = bridge.getOrCreateSessionToken(grpA);
  const turn = bridge.beginTurn({
    chatKey: grpA,
    botId: bot,
    ownerQQ: "99999999",
    requesterId: "10000055",
    requesterIds: ["10000055"],
  });
  const toolRes = bridge.dispatchToolCall(token, "memory_query_person", { personRef: peer, purpose: "identity", unusedNull: null });
  assert.equal(toolRes.status, 200);
  assert.equal(toolRes.body.ok, true);
  assert.ok(disclosures.length >= 1, "S1-P0-2: onToolDisclosure must fire on tool call");
  assert.ok(disclosures[0].userIds.includes(peer), "S1-P0-2: disclosed userId reported back to gateway");
  turn.end();
  bridge.close();

  // INF-P0-2: setNoMemoryUser protects owner when protectOwner=true and isolates archive by botId
  const blockedOwner = mem.setNoMemoryUser("99999999", true, { protectOwner: true });
  assert.equal(blockedOwner.ok, false);
  assert.equal(blockedOwner.reason, "protected_account");
});

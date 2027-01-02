import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { isolate, peer, bot, config } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

function promptSections(text) {
  const parts = String(text || "").split(/\n(?=\[[A-Z_]+\])/u);
  const pick = tag => parts.find(p => p.startsWith(tag)) || "";
  return {
    wiki: pick("[GROUP_WIKI]"),
    memories: pick("[MEMORIES]"),
    relations: pick("[RELATIONS]"),
  };
}

test("group-Wiki evidence authorization separates retrieval, verification, fallback and revocation", async t => {
  const modelKey = "wp2:2:" + "e".repeat(64);
  const vectorModule = new URL("../shared/local-vector.mjs", import.meta.url).href;
  const intentSource = new URL("../shared/memcore/intent.mjs", import.meta.url).href;
  const verifierSource = new URL("../shared/memcore/verifier.mjs", import.meta.url).href;
  const rerankerSource = new URL("../shared/memcore/reranker.mjs", import.meta.url).href;
  const state = {
    neural: false,
    embedCalls: 0,
    rerankFn: () => null,
    verifyFn: async () => null,
    introFn: async () => "none",
    embedFn: async () => new Float32Array([1, 0]),
  };
  globalThis.__authTestState = state;
  const vectorStub = "data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(vectorModule)};
    const modelKey = ${JSON.stringify(modelKey)};
    export function getLocalVectorStatus() { return { ready: true, dim: 2, modelKey }; }
    export async function getReadyVectorStatus() { return getLocalVectorStatus(); }
    export async function embedLocalText(s, options) {
      globalThis.__authTestState.embedCalls += 1;
      const vec = await globalThis.__authTestState.embedFn(s, options);
      if (vec && !Object.hasOwn(vec, "modelKey")) Object.defineProperty(vec, "modelKey", { value: modelKey });
      return vec;
    }
  `);
  const capStub = "data:text/javascript," + encodeURIComponent(`
    export const localNeural = false;
    export async function neuralAvailable() { return Boolean(globalThis.__authTestState.neural); }
  `);
  const rerankStub = "data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(rerankerSource)};
    export const rerankAvailable = false;
    export async function rerankLocalPairs(q, passages, opts) { return globalThis.__authTestState.rerankFn(q, passages, opts); }
  `);
  const verifyStub = "data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(verifierSource)};
    export const verifierAvailable = false;
    export function verifierRequired() { return Boolean(globalThis.__authTestState.neural); }
    export async function verifyLocalDocuments(...args) { return globalThis.__authTestState.verifyFn(...args); }
    export async function verifyLocalIntroIntent(...args) { return globalThis.__authTestState.introFn(...args); }
  `);
  const intentStub = "data:text/javascript," + encodeURIComponent(`
    export { buildIntroContinuationQuery } from ${JSON.stringify(intentSource)};
    export async function classifyIntroIntent(...args) { return globalThis.__authTestState.introFn(...args); }
  `);
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      const parent = ctx.parentURL || "";
      if (parent.startsWith("data:")) return next(specifier, ctx);
      if (specifier === "./local-vector.mjs" && parent.endsWith("/shared/memory.mjs")) {
        return { shortCircuit: true, url: vectorStub };
      }
      if (specifier.endsWith("/capabilities.mjs") || (specifier === "./capabilities.mjs" && parent.includes("/memcore/"))) {
        return { shortCircuit: true, url: capStub };
      }
      if (specifier.endsWith("/reranker.mjs") || (specifier === "./reranker.mjs" && parent.includes("/memcore/"))) {
        return { shortCircuit: true, url: rerankStub };
      }
      if (specifier.endsWith("/verifier.mjs") || (specifier === "./verifier.mjs" && parent.includes("/memcore/"))) {
        return { shortCircuit: true, url: verifyStub };
      }
      if (specifier.endsWith("/intent.mjs") && parent.endsWith("/context-prompt.mjs")) {
        return { shortCircuit: true, url: intentStub };
      }
      return next(specifier, ctx);
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.__authTestState; });

  const owner = "99999999", room = "group:123456", otherRoom = "group:234567", dm = "private:" + peer;
  const { mem, db } = await isolate(t, { ownerQQ: owner, allowPrivateNonOwner: true, assocEnabled: false });
  const { prepareGroupWiki, renderGroupWiki, allowGroupMemory } = await import("../shared/group-wiki.mjs");
  const bridge = await makeBridge();

  mem.appendChatLog({ senderId: peer, senderName: "青梨", chatKey: room, botId: bot, text: "嗨" });
  mem.savePersonaPerson(peer, { nickname: "青梨", alias: "阿梨", relationship: "同学" });
  const insert = db.prepare(`INSERT INTO memories(bot_id,scope,subject,about_qq,about_name,speaker_qq,content,status,source,
    created_at,said_at,embedding,embedding_model,embedding_dim) VALUES(?,?,?,?,?,?,?,'fact','panel',?,?,?,?,2)`);
  const addFact = (body, id, vec, { scope = room, uid = peer, subject = "青梨" } = {}) =>
    Number(insert.run(bot, scope, subject, uid, subject, uid, body, id, id, Buffer.from(Float32Array.from(vec).buffer), modelKey).lastInsertRowid);

  const targetId = addFact("曾在阳台培育紫藤花", 1, [1, 0]);
  for (let i = 0; i < 42; i++) addFact("周边散步记录" + i, i + 2, [0, 1]);
  const privateId = addFact("私人花圃养了山茶", 80, [1, 0], { scope: dm });
  addFact("别群花圃养了杜鹃", 81, [1, 0], { scope: otherRoom });
  const groupPublicId = Number(db.prepare(`INSERT INTO memories(bot_id,scope,subject,about_qq,memory_scope,content,status,source,
    created_at,said_at,embedding,embedding_model,embedding_dim) VALUES(?,?,?,'','group',?,'fact','panel',100,100,?,?,2)`)
    .run(bot, room, "群公告", "春分茶会改在杏花园举办", Buffer.from(Float32Array.from([0, 1]).buffer), modelKey).lastInsertRowid);
  mem.saveRelation({ chatKey: room, subjName: "青梨", subjQQ: peer, pred: "擅长", objName: "养紫藤花" });

  const askRoom = (text, opts = {}) => bridge(room, text, owner, {
    items: [{ senderId: owner, senderName: "群主", text, messageId: "m1" }],
    convId: null, includePersona: true, ...opts,
  });

  await t.test("offline mode blocks unverified unit-vector greetings and unseen identity phrasings while preserving lexical, DM and group-public recall", async () => {
    state.neural = false;
    state.embedFn = async () => new Float32Array([1, 0]);
    const unseenSocialAndIdentity = [
      "跟阿梨打个招呼",
      "替我向阿梨致意",
      "帮我问候一下阿梨",
      "阿梨是谁来着？",
      "请问阿梨到底是哪位呀？",
      "阿梨是哪位前辈",
      "阿梨",
    ];
    for (const q of unseenSocialAndIdentity) {
      const out = await askRoom(q);
      const sec = promptSections(out.text);
      assert.match(sec.wiki, /青梨\(10000009\)/, q);
      assert.doesNotMatch(out.text, /紫藤花|周边散步|私人花圃|别群花圃/, q);
      assert.equal(sec.memories, "", q);
      assert.equal(sec.relations, "", q);
      assert.deepEqual(out.seenMemIds, [], q);
      assert.equal(out.touchMeta, null, q);
    }
    // Lexical grounding works offline on both statements (no '?') and questions.
    for (const q of ["阿梨的紫藤花怎么样了", "听说阿梨的紫藤花开得很好"]) {
      const out = await askRoom(q);
      const sec = promptSections(out.text);
      assert.match(sec.wiki, /紫藤花/, q);
      assert.doesNotMatch(out.text, /周边散步|私人花圃|别群花圃/, q);
      assert.deepEqual(out.seenMemIds, [targetId], q);
      assert.deepEqual(out.touchMeta?.ids, [targetId], q);
    }
    // Private chat offline vector recall stays intact (not blocked by group-Wiki authorization).
    const dmOut = await bridge(dm, "蔓生绿植近况", peer, {
      items: [{ senderId: peer, senderName: "青梨", text: "蔓生绿植近况", messageId: "dm1" }],
      convId: null, includePersona: true,
    });
    assert.match(dmOut.text, /山茶/);
    assert.ok(dmOut.seenMemIds.includes(privateId));
    // Non-personal group announcements remain retrievable by offline vector similarity.
    state.embedFn = async () => new Float32Array([0, 1]);
    const pubOut = await askRoom("茶会地址在哪？");
    assert.match(pubOut.text, /杏花园/);
    assert.ok(pubOut.seenMemIds.includes(groupPublicId));
    state.embedFn = async () => new Float32Array([1, 0]);
  });

  await t.test("neural verifier-approved path recalls zero-lexical statements and questions; verifier-rejected blocks greetings and identity questions", async () => {
    state.neural = true;
    state.introFn = async () => "none";
    state.rerankFn = (_q, passages) => passages.map(p => p.includes("紫藤花") ? 3.2 : -4.0);
    state.verifyFn = async (_q, docs) => {
      const idx = docs.findIndex(d => d.includes("紫藤花"));
      return idx >= 0 ? [idx + 1] : [];
    };
    // Statement without '?' and paraphrased question both pass via verifier approval.
    for (const q of ["阿梨还在照料蔓生绿植", "阿梨还在照料蔓生绿植吗？"]) {
      const out = await askRoom(q);
      const sec = promptSections(out.text);
      assert.match(sec.wiki, /紫藤花/, q);
      assert.doesNotMatch(out.text, /周边散步|私人花圃|别群花圃/, q);
      assert.deepEqual(out.seenMemIds, [targetId], q);
      assert.deepEqual(out.touchMeta?.ids, [targetId], q);
    }
    // Verifier-rejected path returns [] -> identity header only, zero facts across all sections.
    state.verifyFn = async () => [];
    for (const q of ["替我向阿梨致意", "阿梨是谁来着？"]) {
      const out = await askRoom(q);
      const sec = promptSections(out.text);
      assert.match(sec.wiki, /青梨\(10000009\)/, q);
      assert.doesNotMatch(out.text, /紫藤花|周边散步/, q);
      assert.equal(sec.memories, "", q);
      assert.equal(sec.relations, "", q);
      assert.deepEqual(out.seenMemIds, [], q);
      assert.equal(out.touchMeta, null, q);
    }
  });

  await t.test("verifier-unavailable path distinguishes reranker-backed fallback vs dual-down fail-closed", async () => {
    state.neural = true;
    state.introFn = async () => "none";
    state.verifyFn = async () => null;
    // Subcase A: reranker online, greeting gets negative logit -> blocked.
    state.rerankFn = (_q, passages) => passages.map(() => -3.5);
    const greetOut = await askRoom("替我向阿梨致意");
    assert.doesNotMatch(greetOut.text, /紫藤花/);
    assert.deepEqual(greetOut.seenMemIds, []);
    // Subcase B: reranker online without verifier -> fails closed (reranker alone cannot authorize personal facts without lexical overlap).
    state.rerankFn = (_q, passages) => passages.map(p => p.includes("紫藤花") ? 3.1 : -3.5);
    const calOut = await askRoom("阿梨还在照料蔓生绿植");
    assert.doesNotMatch(promptSections(calOut.text).wiki, /紫藤花/);
    assert.deepEqual(calOut.seenMemIds, []);
    // Subcase C: BOTH reranker and verifier down (`ranked === null` on explicit questions) ->
    // fails closed on raw vecSim for group personal facts, while keeping strict lexical match grounded.
    state.rerankFn = () => null;
    const dualDownGreet = await askRoom("替我向阿梨致意");
    assert.doesNotMatch(dualDownGreet.text, /紫藤花/);
    assert.deepEqual(dualDownGreet.seenMemIds, []);
    const dualDownId = await askRoom("阿梨是谁来着？");
    assert.doesNotMatch(dualDownId.text, /紫藤花/);
    assert.deepEqual(dualDownId.seenMemIds, []);
    const dualDownLexQ = await askRoom("阿梨的紫藤花怎么样了？");
    assert.match(promptSections(dualDownLexQ.text).wiki, /紫藤花/);
    assert.deepEqual(dualDownLexQ.seenMemIds, [targetId]);
    // Subcase D: reranker online + verifier unavailable + recent episode update -> fails closed.
    mem.appendChatLog({ senderId: peer, senderName: "青梨", chatKey: room, botId: bot, text: "我现在住在南京" });
    state.rerankFn = (_q, passages) => passages.map(p => p.includes("紫藤花") ? 3.5 : -3.5);
    const recentFailClosed = await askRoom("阿梨还在照料蔓生绿植");
    assert.doesNotMatch(promptSections(recentFailClosed.text).wiki, /紫藤花/);
    assert.deepEqual(recentFailClosed.seenMemIds, []);
  });

  await t.test("verified-only rows without _semanticMatch are recognized by renderGroupWiki and allowGroupMemory", () => {
    const cfg = { ...config, ownerQQ: owner, botQQ: bot };
    const plan = prepareGroupWiki({
      db, cfg, selfId: bot, ownerQQ: owner, chatKey: room,
      items: [{ senderId: owner, senderName: "群主", text: "阿梨还在照料蔓生绿植" }],
      blocked: mem.getNoMemoryUserSet(),
    });
    const row = db.prepare("SELECT * FROM memories WHERE id=?").get(targetId);
    const verifiedOnly = { ...row, _vecSim: 0.55, _verified: true };
    const wiki = renderGroupWiki(plan, [verifiedOnly], null, { neuralCap: true });
    assert.deepEqual(wiki.ids, [targetId]);
    assert.match(wiki.text, /紫藤花/);
    assert.equal(allowGroupMemory(plan, renderGroupWiki(plan, [], null, { neuralCap: true }), verifiedOnly), true);
  });

  await t.test("explicit intro authorization, same-name collision, cross-account isolation and mid-flight revocation hold", async () => {
    // Explicit intro authorization via neural intro classifier (guarded by the live episode from previous subtest):
    // verifier-rejected intro releases header only; verifier-approved intro releases only approved fact(s).
    state.neural = true;
    state.introFn = async () => "subject";
    state.rerankFn = () => null;
    state.verifyFn = async () => [];
    const introRejected = await askRoom("讲讲阿梨这个人");
    assert.match(promptSections(introRejected.text).wiki, /青梨\(10000009\)/);
    assert.doesNotMatch(promptSections(introRejected.text).wiki, /周边散步记录|紫藤花/);
    state.verifyFn = async () => [1];
    const introApproved = await askRoom("讲讲阿梨这个人");
    assert.match(promptSections(introApproved.text).wiki, /青梨\(10000009\)/);
    assert.match(promptSections(introApproved.text).wiki, /周边散步记录/);
    // Cross-account isolation: another bot account never sees this bot's room roster/facts.
    const cfgOtherBot = { ...config, ownerQQ: owner, botQQ: "55555555" };
    const otherPlan = prepareGroupWiki({
      db, cfg: cfgOtherBot, selfId: "55555555", ownerQQ: owner, chatKey: room,
      items: [{ senderId: owner, senderName: "群主", text: "阿梨的紫藤花怎么样了" }],
      blocked: mem.getNoMemoryUserSet(),
    });
    assert.equal(renderGroupWiki(otherPlan).text, "");
    // Same-name collision blocks both identity header and facts even under neural approval.
    const twin = "10000077";
    mem.appendChatLog({ senderId: twin, senderName: "青梨", chatKey: room, botId: bot, text: "晚上好" });
    mem.savePersonaPerson(twin, { nickname: "青梨", alias: "阿梨" });
    state.introFn = async () => "none";
    state.rerankFn = (_q, passages) => passages.map(() => 4.0);
    state.verifyFn = async () => [1];
    const clashOut = await askRoom("阿梨的紫藤花怎么样了");
    const clashSec = promptSections(clashOut.text);
    assert.doesNotMatch(clashSec.wiki + clashSec.memories + clashSec.relations, /紫藤花/);
    assert.match(clashSec.wiki, /同名或近名别猜号/);
    assert.deepEqual(clashOut.seenMemIds, []);
    // Mid-flight revocation during async verification drops pending personal details.
    mem.setNoMemoryUser(twin, true);
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    state.verifyFn = async () => { entered.resolve(); await gate.promise; return [1]; };
    const pending = askRoom("阿梨还在照料蔓生绿植吗？");
    await entered.promise;
    mem.setNoMemoryUser(peer, true);
    gate.resolve();
    const revoked = await pending;
    assert.doesNotMatch(revoked.text, /\[GROUP_WIKI\]|紫藤花/);
    assert.deepEqual(revoked.seenMemIds, []);
    assert.deepEqual(revoked.seenProfiles, []);
    assert.equal(revoked.touchMeta, null);
  });
});

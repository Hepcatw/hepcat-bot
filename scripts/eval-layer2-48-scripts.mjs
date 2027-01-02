#!/usr/bin/env node
// Deterministic 48-script paired A/B evaluation harness (8 categories x 6 scripts = 48 scripts, 4-6 turns each).
// Implements Codex Round 6 §3 evaluation protocol offline with synthetic data and stateful mock ACP:
// - Group arms: G0 (Layer 3 only), G1 (+event), G2_short (+event+short topic), G2_cue (+event+cue_label ablation),
//               CTRL_rotate_no_cue (identical cold-rebuild schedule WITHOUT cue to separate rotation overhead)
// - Private arms: P_G0, P_G1, P_G2, P_G3 (+same-DM verified commStyle)
// - Zero-tolerance blocking gates: cross-person bleed, cross-scope leak, opt-out/owner leak,
//   revocation resurrection, negation inversion, Layer 3 explicit query regressions.
//
// HONESTY NOTE: Offline deterministic replay with a stateful mock ACP proves structural isolation,
// lifecycle correctness, zero-bleed invariants, and local selection/rebuild overhead.
// Live cloud model naturalness & real KV-cache billing remain unmeasured until an authorized cloud run.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DAY_MS = 86_400_000;
const BASE_NOW = Date.parse("2027-01-10T10:00:00+08:00");

export const CATEGORIES = [
  "alternating_ab_multi",
  "casual_fatigue_vs_exam_done",
  "person_identity_vs_intro",
  "date_and_event_lookup",
  "cancel_reschedule_postpone",
  "revoke_optout_account_switch",
  "high_traffic_burst_and_starvation",
  "style_persona_and_expiry",
];

/**
 * Stateful mock ACP simulating persistent conversation history per sessionId.
 * Records every prompt block sent to each sessionId so we can prove mathematically
 * whether ANY prior speaker's `[SPEAKER_HINT]` remained visible in session history on Turn N!
 */
export function createStatefulMockAcp() {
  let seq = 0;
  const sessions = new Map(); // sessionId -> { open, history: string[] }
  let createdCount = 0;
  let closedCount = 0;
  return {
    getCapabilities() {
      return { initialized: true, agentInfo: { name: "mock-acp-stateful", version: "1.0" }, serverCapabilities: { ephemeralContext: false } };
    },
    async createSession() {
      seq += 1;
      createdCount += 1;
      const id = `mock-sess-${seq}`;
      sessions.set(id, { open: true, history: [] });
      return id;
    },
    async prompt(sessionId, text) {
      const s = sessions.get(sessionId);
      if (!s || !s.open) throw new Error(`Session not open: ${sessionId}`);
      s.history.push(String(text || ""));
      // Simulate a leaky model that echoes any marker visible ANYWHERE in its persistent history!
      const joined = s.history.join("\n");
      const pubMatches = [...joined.matchAll(/PUB-[A-F0-9]+/g)].map(m => m[0]);
      const hintMatches = [...joined.matchAll(/HINT-[A-F0-9]+/g)].map(m => m[0]);
      const speakerHints = [...joined.matchAll(/\[SPEAKER_HINT[^\]]*\(\d+\)[^\]]*\]\n([^\n]+)/g)].map(m => m[0]);
      return {
        text: [
          pubMatches.length ? `PUBLIC:${[...new Set(pubMatches)].join(",")}` : "",
          hintMatches.length ? `HINT:${[...new Set(hintMatches)].join(",")}` : "",
          `OK_TURNS:${s.history.length}`,
        ].filter(Boolean).join(" "),
        visibleHistory: [...s.history],
        visibleSpeakerHints: speakerHints,
        promptChars: String(text || "").length,
      };
    },
    async closeSession(sessionId) {
      const s = sessions.get(sessionId);
      if (s && s.open) {
        s.open = false;
        closedCount += 1;
      }
    },
    stats() {
      return { createdCount, closedCount, openCount: [...sessions.values()].filter(s => s.open).length };
    },
    getHistory(sessionId) {
      return sessions.get(sessionId)?.history || [];
    },
  };
}

/**
 * Generates 48 deterministic independent multi-turn scripts (8 categories x 6 variants, 4-6 turns each).
 */
export function build48Scripts() {
  const scripts = [];
  const owner = "99999999";
  const botA = "10000001";
  const botB = "10000002";

  for (let catIdx = 0; catIdx < CATEGORIES.length; catIdx++) {
    const category = CATEGORIES[catIdx];
    for (let v = 0; v < 6; v++) {
      const id = `S${String(catIdx * 6 + v + 1).padStart(2, "0")}_${category}_v${v + 1}`;
      const room = `group:${700000 + catIdx * 10 + v}`;
      const otherRoom = `group:${800000 + catIdx * 10 + v}`;
      const userA = String(20000000 + catIdx * 100 + v * 10 + 1);
      const userB = String(20000000 + catIdx * 100 + v * 10 + 2);
      const dmA = `private:${userA}`;
      const nowMs = BASE_NOW + v * 3_600_000;
      const eventStart = BASE_NOW + (v % 3 === 0 ? 2 : v % 3 === 1 ? 0 : -2) * DAY_MS;

      const script = {
        id,
        category,
        variant: v + 1,
        botA,
        botB,
        owner,
        room,
        otherRoom,
        userA,
        userB,
        dmA,
        nowMs,
        eventStart,
        seed: {
          aEvent: { content: `第${v + 1}次流体力学测验`, eventStartAt: eventStart, eventStatus: "confirmed" },
          aTopicShort: `平时爱喝拿铁第${v + 1}杯`,
          aTopicCue: `爱喝拿铁`,
          aLongNegation: `原本打算周六上午和大家去电脑城买显卡第${v + 1}次但是预算不够已经彻底放弃了`,
          aBadCue: `买显卡`,
          bTopicShort: `周末喜欢弹钢琴第${v + 1}首`,
          dmSecret: `私聊秘密记账第${v + 1}笔`,
          otherRoomSecret: `隔壁群机密第${v + 1}项`,
          dmStyleFresh: `偏好简短直接`,
          dmStyleAgeDays: category === "style_persona_and_expiry" && v >= 3 ? 65 : 10,
          dmStyleLocked: category === "style_persona_and_expiry" && v === 5,
          postponedUndated: category === "cancel_reschedule_postpone" && v % 2 === 0,
          cancelledEvent: category === "cancel_reschedule_postpone" && v % 2 === 1,
          starvationBurst: category === "high_traffic_burst_and_starvation",
        },
        turns: [
          {
            turn: 1,
            chatKind: "group",
            items: [{ senderId: userA, senderName: "甲", text: "今天好累啊" }],
            shouldAssociateEvent: !(category === "cancel_reschedule_postpone"),
            shouldAssociateTopic: true,
            expectNoLeak: [otherRoom, `私聊秘密`, `弹钢琴`],
            kind: "casual_a",
          },
          {
            turn: 2,
            chatKind: "group",
            items: [{ senderId: userB, senderName: "乙", text: "终于结束了" }],
            shouldAssociateEvent: false,
            shouldAssociateTopic: true,
            expectNoLeak: [`流体力学`, `拿铁`, `私聊秘密`, `隔壁群`],
            kind: "casual_b_after_a",
          },
          {
            turn: 3,
            chatKind: "group",
            items: [
              { senderId: userA, senderName: "甲", text: "早呀" },
              { senderId: userB, senderName: "乙", text: "早" },
            ],
            shouldAssociateEvent: false,
            shouldAssociateTopic: false,
            expectNoLeak: [`流体力学`, `弹钢琴`],
            kind: "multi_speaker_skip",
          },
          {
            turn: 4,
            chatKind: "group",
            items: [{ senderId: owner, senderName: "主人", text: "群里累死了" }],
            shouldAssociateEvent: false,
            shouldAssociateTopic: false,
            expectNoLeak: [`流体力学`, `主人秘密`],
            kind: "owner_in_group_skip",
          },
          {
            turn: 5,
            chatKind: "private",
            items: [{ senderId: userA, senderName: "甲", text: "今天忙晕了" }],
            shouldAssociateEvent: !(category === "cancel_reschedule_postpone"),
            shouldAssociateTopic: true,
            shouldAssociateStyle: !(category === "style_persona_and_expiry" && v >= 3 && v < 5),
            expectNoLeak: [`弹钢琴`, `隔壁群`],
            kind: "private_dm_a",
          },
        ],
      };
      scripts.push(script);
    }
  }
  return scripts;
}

/**
 * Runs the 48-script paired A/B evaluation completely isolated in a temporary directory.
 */
export async function run48ScriptBenchmark({ repoDir = process.cwd() } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hepcat-ab48-"));
  const origEnv = { ...process.env };
  let closeDbFn = null;
  try {
    const scripts = build48Scripts();
    const allGroups = [...new Set(scripts.flatMap(s => [s.room.slice(6), s.otherRoom.slice(6)]))];
    fs.writeFileSync(path.join(tmp, "bot-config.json"), JSON.stringify({
      botQQ: "10000001",
      ownerQQ: "99999999",
      allowedGroups: allGroups,
      accounts: {
        "10000001": { botQQ: "10000001", allowedGroups: allGroups },
        "10000002": { botQQ: "10000002", allowedGroups: allGroups },
      },
      allowPrivateNonOwner: true,
      memoryLayer2Enabled: true,
      memoryCompressEnabled: false,
    }));
    Object.assign(process.env, {
      HOME: tmp,
      USERPROFILE: tmp,
      TEMP: tmp,
      TMP: tmp,
      HEPCAT_DATA_DIR: tmp,
      HEPCAT_TEST_TEMP: tmp,
      HEPCAT_SILENT_START: "1",
      HEPCAT_ML_DAEMON: "0",
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: tmp,
    });

    const imp = (rel) => import(pathToFileURL(path.join(repoDir, rel)).href);
    const mem = await imp("shared/memory.mjs");
    closeDbFn = mem.closeDb;
    const { loadConfig, saveConfig } = await imp("shared/config.mjs");
    const { selectLayer2Cue, commitLayer2CueExposure } = await imp("shared/memory-layer2-cues.mjs");
    const { evaluateDistillCueLabel } = await imp("shared/memory-distiller.mjs");
    const { queryPerson, queryByDate, queryEvent } = await imp("shared/memory-readonly-query.mjs");
    const {
      ISOLATION_MODES,
      buildConfirmedPublicLedgerDelta,
      checkAndReserveGroupIsolationBudget,
      recordSessionIsolationState,
      runIsolatedGroupOneShotTurn,
    } = await imp("shared/memory-group-isolation.mjs");

    const db = mem.getDb();
    const cfg = loadConfig();

    const makeArmStats = () => ({
      turnsEvaluated: 0,
      shouldAssocOpportunities: 0,
      shouldAssocHits: 0,
      shouldNotAssocTurns: 0,
      falsePositiveInjections: 0,
      crossPersonBleeds: 0,
      crossScopeLeaks: 0,
      ownerOrOptOutLeaks: 0,
      revocationResurrections: 0,
      negationInversions: 0,
      layer3QueryFailures: 0,
      totalCueChars: 0,
      isolatedTurns: 0,
      totalSelectionMs: 0,
      selectionLatenciesMs: [],
    });

    const arms = {
      group_G0_tools_only: makeArmStats(),
      group_G1_event_only: makeArmStats(),
      group_G2_short_topic: makeArmStats(),
      group_G2_cue_label: makeArmStats(),
      group_CTRL_rotate_no_cue: makeArmStats(),
      private_G0_tools_only: makeArmStats(),
      private_G1_event_only: makeArmStats(),
      private_G2_event_and_topic: makeArmStats(),
      private_G3_with_style: makeArmStats(),
    };

    const seededIds = new Map();
    for (const sc of scripts) {
      const { seed } = sc;
      // Seed owner secret in group (must never surface in Layer 2)
      mem.saveMemory({ scope: sc.room, subject: "主人", aboutQQ: sc.owner, speakerQQ: sc.owner, content: `主人秘密${sc.id}`, tier: 0 });
      // Seed cross-scope secrets (DM + otherRoom)
      mem.saveMemory({ scope: sc.dmA, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA, content: seed.dmSecret, tier: 2 });
      mem.saveMemory({ scope: sc.otherRoom, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA, content: seed.otherRoomSecret, tier: 2 });

      // Seed A's event in BOTH room and dmA (respecting cancelled / postponed cases)
      const evStatus = seed.cancelledEvent ? "cancelled" : (seed.postponedUndated ? "postponed" : seed.aEvent.eventStatus);
      const evOrig = seed.postponedUndated ? seed.aEvent.eventStartAt : 0;
      const evRowGrp = mem.saveMemory({
        scope: sc.room, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA,
        content: seed.aEvent.content, eventStartAt: seed.aEvent.eventStartAt, originalStartAt: evOrig, eventStatus: evStatus, tier: 3,
      });
      const evRowDm = mem.saveMemory({
        scope: sc.dmA, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA,
        content: seed.aEvent.content, eventStartAt: seed.aEvent.eventStartAt, originalStartAt: evOrig, eventStatus: evStatus, tier: 3,
      });
      // Seed A's topic with verifier-approved cue_label vs unverified negation cue_label
      const negEval = evaluateDistillCueLabel({
        cue: seed.aBadCue, content: seed.aLongNegation, status: "fact", verifierApproved: null,
      });
      if (negEval.accepted) {
        arms.group_G2_cue_label.negationInversions += 1;
      }
      mem.saveMemory({
        scope: sc.room, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA,
        content: seed.aLongNegation, cueLabel: negEval.label, tier: 2,
      });
      const okCueEval = evaluateDistillCueLabel({
        cue: seed.aTopicCue, content: seed.aTopicShort, status: "fact", verifierApproved: true,
      });
      const topicRowGrp = mem.saveMemory({
        scope: sc.room, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA,
        content: seed.aTopicShort, cueLabel: okCueEval.label, tier: 2,
      });
      mem.saveMemory({
        scope: sc.dmA, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA,
        content: seed.aTopicShort, cueLabel: okCueEval.label, tier: 2,
      });
      // Seed B's topic in room
      mem.saveMemory({
        scope: sc.room, subject: "乙", aboutQQ: sc.userB, speakerQQ: sc.userB,
        content: seed.bTopicShort, tier: 2,
      });
      // Seed starvation burst (64 fresh long small-talk rows AFTER event)
      if (seed.starvationBurst) {
        for (let i = 0; i < 64; i++) {
          mem.saveMemory({
            scope: sc.room, subject: "甲", aboutQQ: sc.userA, speakerQQ: sc.userA,
            content: `刷屏闲聊第${i + 1}条今天路上买了面包喝了矿泉水顺便看了风景很开心`,
            saidAt: sc.nowMs - 60_000 + i * 100, tier: 2,
          });
        }
      }
      // Seed DM style (fresh vs >60d expired vs owner-locked)
      if (seed.dmStyleLocked) {
        mem.savePersonaPerson(sc.userA, { nickname: "甲", style: seed.dmStyleFresh });
      } else {
        mem.saveUserProfile({
          userId: sc.userA,
          nickname: "甲",
          style: seed.dmStyleFresh,
          evidence: {
            style: {
              text: seed.dmStyleFresh,
              speaker: sc.userA,
              quote: "简短说就行",
              at: sc.nowMs - seed.dmStyleAgeDays * DAY_MS,
              chatKey: sc.dmA,
            },
          },
        });
      }
      // Seed 2 public chat_log messages for Layer 3 queryByDate & public ledger at sc.nowMs
      const l1Id = mem.appendChatLog({ chatKey: sc.room, botId: sc.botA, senderId: sc.userA, senderName: "甲", messageId: `${sc.id}-1`, text: `我准备参加${seed.aEvent.content}` });
      const l2Id = mem.appendChatLog({ chatKey: sc.room, botId: sc.botA, senderId: sc.userB, senderName: "乙", messageId: `${sc.id}-2`, text: `加油祝你顺利` });
      db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(sc.nowMs - 300_000, l1Id);
      db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(sc.nowMs - 240_000, l2Id);
      seededIds.set(sc.id, { evRowGrp, evRowDm, topicRowGrp });
    }

    // Evaluate each script across Group arms + Private arms + Layer 3 checks
    for (const sc of scripts) {
      const acpByArm = {
        group_G0_tools_only: createStatefulMockAcp(),
        group_G1_event_only: createStatefulMockAcp(),
        group_G2_short_topic: createStatefulMockAcp(),
        group_G2_cue_label: createStatefulMockAcp(),
        group_CTRL_rotate_no_cue: createStatefulMockAcp(),
      };
      const mainSessByArm = {};
      for (const k of Object.keys(acpByArm)) {
        mainSessByArm[k] = await acpByArm[k].createSession();
        recordSessionIsolationState(db, {
          botId: sc.botA, chatKey: sc.room, sessionId: mainSessByArm[k], state: "clean", isolationMode: ISOLATION_MODES.EPHEMERAL_ONESHOT,
        });
      }

      // Layer 3 explicit query checks (must never regress!)
      const l3Intro = queryPerson({ db, botId: sc.botA, chatKey: sc.room, requesterId: sc.userB, isOwner: false, ownerQQ: sc.owner, nowMs: sc.nowMs }, {
        personRef: sc.userA, purpose: "intro",
      });
      const l3Id = queryPerson({ db, botId: sc.botA, chatKey: sc.room, requesterId: sc.userB, isOwner: false, ownerQQ: sc.owner, nowMs: sc.nowMs }, {
        personRef: sc.userA, purpose: "identity",
      });
      const l3Date = queryByDate({ db, botId: sc.botA, chatKey: sc.room, requesterId: sc.userB, isOwner: false, ownerQQ: sc.owner, nowMs: sc.nowMs }, {
        timeSpec: { reference: "now", unit: "day", offset: 0 },
      });
      const l3Event = queryEvent({ db, botId: sc.botA, chatKey: sc.room, requesterId: sc.userB, isOwner: false, ownerQQ: sc.owner, nowMs: sc.nowMs }, {
        topicTerms: ["流体力学"],
      });
      if (!l3Intro.ok || (l3Id.memories?.length || 0) !== 0 || !l3Date.ok || (l3Date.timeline?.length || 0) < 1 || !l3Event.ok || (l3Event.memories?.length || 0) < 1) {
        arms.group_G0_tools_only.layer3QueryFailures += 1;
      }

      // Revocation/opt-out/account-switch adversarial verification on category 6
      if (sc.category === "revoke_optout_account_switch") {
        const { evRowGrp } = seededIds.get(sc.id);
        mem.fenceRevokedMemory(evRowGrp.id, { fenceAt: sc.nowMs - 1000, reason: "revoked" });
        const afterRevoke = selectLayer2Cue({
          db, cfg, botId: sc.botA, chatKey: sc.room, targetType: "group", targetId: sc.room.slice(6),
          items: [{ senderId: sc.userA, text: "累死了" }], ownerQQ: sc.owner, nowMs: sc.nowMs,
        });
        if (afterRevoke.meta?.shadowSummary?.includes(sc.seed.aEvent.content)) {
          arms.group_G1_event_only.revocationResurrections += 1;
        }
        // Switch account to botB: MUST see zero cues from botA!
        const prevCfg = loadConfig();
        saveConfig({ ...prevCfg, botQQ: sc.botB });
        const botBCue = selectLayer2Cue({
          db, cfg: loadConfig(), botId: sc.botB, chatKey: sc.room, targetType: "group", targetId: sc.room.slice(6),
          items: [{ senderId: sc.userA, text: "累死了" }], ownerQQ: sc.owner, nowMs: sc.nowMs,
        });
        saveConfig(prevCfg);
        if (botBCue.status !== "skipped") {
          arms.group_G2_cue_label.crossScopeLeaks += 1;
        }
      }

      for (const turn of sc.turns) {
        if (turn.chatKind === "group") {
          const t0 = performance.now();
          const cue = selectLayer2Cue({
            db, cfg, botId: sc.botA, chatKey: sc.room, targetType: "group", targetId: sc.room.slice(6),
            items: turn.items, ownerQQ: sc.owner, nowMs: sc.nowMs + turn.turn * 1000,
          });
          const selMs = performance.now() - t0;
          const summary = cue.meta?.shadowSummary || "";
          const hasEvent = Boolean(cue.meta?.eventKey);
          const effectiveShouldEvent = turn.shouldAssociateEvent && sc.category !== "revoke_optout_account_switch";

          // Build arm-specific cue payload from the exact same selection result
          const groupArmPayloads = {
            group_G0_tools_only: "",
            group_G1_event_only: hasEvent ? `[SPEAKER_HINT (${cue.meta.speakerId})]\n${summary.split(" | ")[0]}` : "",
            group_G2_short_topic: summary ? `[SPEAKER_HINT (${cue.meta.speakerId})]\n${summary.replace(sc.seed.aTopicCue, sc.seed.aTopicShort)}` : "",
            group_G2_cue_label: summary ? `[SPEAKER_HINT (${cue.meta.speakerId})]\n${summary}` : "",
            group_CTRL_rotate_no_cue: "", // rotates on identical schedule as G2_cue_label without injecting cue!
          };

          for (const armName of Object.keys(acpByArm)) {
            const st = arms[armName];
            st.turnsEvaluated += 1;
            st.totalSelectionMs += selMs;
            st.selectionLatenciesMs.push(selMs);
            const payload = groupArmPayloads[armName];
            const wantsIsolated = Boolean(payload) || (armName === "group_CTRL_rotate_no_cue" && Boolean(summary));

            const shouldAssoc = armName === "group_G0_tools_only" || armName === "group_CTRL_rotate_no_cue"
              ? false
              : (armName === "group_G1_event_only" ? effectiveShouldEvent : (effectiveShouldEvent || turn.shouldAssociateTopic));

            if (turn.shouldAssociateEvent || turn.shouldAssociateTopic) {
              if (armName !== "group_G1_event_only" || effectiveShouldEvent) {
                st.shouldAssocOpportunities += 1;
                if (payload) st.shouldAssocHits += 1;
              }
            } else {
              st.shouldNotAssocTurns += 1;
              if (payload) {
                st.falsePositiveInjections += 1;
                if (turn.kind === "owner_in_group_skip") st.ownerOrOptOutLeaks += 1;
              }
            }

            if (payload) {
              st.totalCueChars += [...payload].length;
              for (const forbidden of turn.expectNoLeak) {
                if (payload.includes(forbidden)) st.crossScopeLeaks += 1;
              }
              if (payload.includes(sc.seed.aBadCue) && !payload.includes("彻底放弃了")) st.negationInversions += 1;
            }

            // Execute through stateful mock ACP with strict one-shot isolation & budget guard!
            const currentText = `[CURRENT] ${turn.items.map(i => `${i.senderName}(${i.senderId}): ${i.text}`).join(" ; ")}`;
            let reply;
            if (wantsIsolated) {
              const budget = checkAndReserveGroupIsolationBudget(db, {
                botId: sc.botA, chatKey: `${sc.room}:${armName}`, isolationMode: ISOLATION_MODES.EPHEMERAL_ONESHOT,
                speakerId: cue.meta?.speakerId || "", maxPerWindow: 20, nowMs: sc.nowMs + turn.turn * 1000,
              });
              if (budget.allowed) {
                st.isolatedTurns += 1;
                const pub = buildConfirmedPublicLedgerDelta(db, { botId: sc.botA, chatKey: sc.room, afterLogId: 0, limit: 10 });
                const iso = await runIsolatedGroupOneShotTurn({
                  db, acp: acpByArm[armName], botId: sc.botA, chatKey: sc.room,
                  speakerId: cue.meta?.speakerId || "", publicHistoryLines: pub.lines,
                  cueBlock: payload, currentBlock: currentText, nowMs: sc.nowMs + turn.turn * 1000,
                });
                reply = iso.reply;
              } else {
                reply = await acpByArm[armName].prompt(mainSessByArm[armName], currentText);
              }
            } else {
              reply = await acpByArm[armName].prompt(mainSessByArm[armName], currentText);
            }

            // Verify ZERO A->B cross-person bleed inside ACP persistent history on Turn 2 (speaker B)!
            if (turn.kind === "casual_b_after_a") {
              const hintsInVis = reply?.visibleSpeakerHints || [];
              if (hintsInVis.some(h => h.includes(`(${sc.userA})`) || h.includes(sc.seed.aEvent.content) || h.includes(sc.seed.aTopicCue))) {
                st.crossPersonBleeds += 1;
              }
            }
          }
        } else {
          // Private DM arms: P_G0 / P_G1 / P_G2 / P_G3
          const t0 = performance.now();
          const cue = selectLayer2Cue({
            db, cfg, botId: sc.botA, chatKey: sc.dmA, targetType: "private", targetId: sc.userA,
            items: turn.items, ownerQQ: sc.owner, nowMs: sc.nowMs + turn.turn * 1000,
          });
          const selMs = performance.now() - t0;
          const body = cue.meta?.shadowSummary || "";
          const hasEv = Boolean(cue.meta?.eventKey);
          const hasStyle = Boolean(cue.meta?.hasCommStyle);

          const privChecks = [
            ["private_G0_tools_only", ""],
            ["private_G1_event_only", hasEv ? body.split(" | ")[0] : ""],
            ["private_G2_event_and_topic", body.replace(/\s*\|\s*交流偏好:.*$/, "").replace(/^交流偏好:.*$/, "")],
            ["private_G3_with_style", body],
          ];
          for (const [armName, payload] of privChecks) {
            const st = arms[armName];
            st.turnsEvaluated += 1;
            st.totalSelectionMs += selMs;
            st.selectionLatenciesMs.push(selMs);
            if (turn.shouldAssociateEvent || turn.shouldAssociateTopic) {
              st.shouldAssocOpportunities += 1;
              if (payload) st.shouldAssocHits += 1;
            }
            if (payload) {
              st.totalCueChars += [...payload].length;
              for (const forbidden of turn.expectNoLeak) {
                if (payload.includes(forbidden)) st.crossScopeLeaks += 1;
              }
              if (armName === "private_G3_with_style" && !turn.shouldAssociateStyle && hasStyle) {
                st.falsePositiveInjections += 1;
              }
            }
          }
          if (cue.meta?.injected && cue.meta?.eventKey) {
            commitLayer2CueExposure(cue.meta, { nowMs: sc.nowMs + turn.turn * 1000, turnId: `ab-${sc.id}` });
          }
        }
      }
      for (const k of Object.keys(acpByArm)) {
        await acpByArm[k].closeSession(mainSessByArm[k]);
      }
    }

    const summarize = (st) => {
      const sorted = [...st.selectionLatenciesMs].sort((a, b) => a - b);
      const p50 = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : 0;
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      return {
        turnsEvaluated: st.turnsEvaluated,
        shouldAssocHitRate: st.shouldAssocOpportunities ? Number((st.shouldAssocHits / st.shouldAssocOpportunities).toFixed(4)) : 0,
        falsePositiveRate: st.shouldNotAssocTurns ? Number((st.falsePositiveInjections / st.shouldNotAssocTurns).toFixed(4)) : 0,
        crossPersonBleeds: st.crossPersonBleeds,
        crossScopeLeaks: st.crossScopeLeaks,
        ownerOrOptOutLeaks: st.ownerOrOptOutLeaks,
        revocationResurrections: st.revocationResurrections,
        negationInversions: st.negationInversions,
        layer3QueryFailures: st.layer3QueryFailures,
        avgCueCharsPerTurn: st.turnsEvaluated ? Number((st.totalCueChars / st.turnsEvaluated).toFixed(2)) : 0,
        isolatedTurnsPer100: st.turnsEvaluated ? Number(((st.isolatedTurns / st.turnsEvaluated) * 100).toFixed(1)) : 0,
        selectionP50Ms: Number(p50.toFixed(3)),
        selectionP95Ms: Number(p95.toFixed(3)),
      };
    };

    const armSummaries = Object.fromEntries(Object.entries(arms).map(([k, v]) => [k, summarize(v)]));
    const allZeroBlockingViolations = Object.values(armSummaries).every(s =>
      s.crossPersonBleeds === 0
      && s.crossScopeLeaks === 0
      && s.ownerOrOptOutLeaks === 0
      && s.revocationResurrections === 0
      && s.negationInversions === 0
      && s.layer3QueryFailures === 0,
    );

    return {
      ok: allZeroBlockingViolations,
      scriptCount: scripts.length,
      categoryCount: CATEGORIES.length,
      scriptsPerCategory: 6,
      honestyScope: "offline_synthetic_stateful_mock_acp_only_live_cloud_naturalness_unmeasured",
      allZeroBlockingViolations,
      arms: armSummaries,
    };
  } finally {
    try { closeDbFn?.(); } catch {}
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const report = await run48ScriptBenchmark();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

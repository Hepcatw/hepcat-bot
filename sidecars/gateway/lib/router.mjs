// Thinking-tier automatic router (Neon-bound) extracted from gateway.mjs.
import {
  MODEL_PLACEHOLDER_MAP,
  normalizeModelFamily,
  resolveModelId,
} from "../../../shared/config.mjs";
import {
  classifyGroupThinkingTier,
  classifyThinkingTier,
  detectExplicitTierDirective,
} from "../../../shared/local-extras.mjs";
import { getRecentChatLog } from "../../../shared/memory.mjs";

export function createThinkingRouter(ctx) {
  const {
    getSelfId,
    manualTierLocks,
    onceTierHints,
    lastRoutedTier,
    log,
  } = ctx;

  const TIER_CONTEXT_TTL_MS = 15 * 60 * 1000;

  function applyTierToModelId(baseModelId, tier, cfg = {}) {
    const cleanTier = String(tier || "").trim().toLowerCase();
    const base = String(baseModelId || resolveModelId(cfg) || "").trim();
    if (!cleanTier || !["low", "medium", "high", "xhigh"].includes(cleanTier)) {
      return base || resolveModelId(cfg);
    }
    for (const [family, table] of Object.entries(MODEL_PLACEHOLDER_MAP)) {
      if (Object.values(table).includes(base)) {
        return table[cleanTier] || table.low || base;
      }
    }
    const stripped = base.replace(/-(low|medium|high|xhigh)$/i, "");
    const normalizedFamily = normalizeModelFamily(stripped || cfg?.modelFamily || "gemini-helium");
    const mapped = MODEL_PLACEHOLDER_MAP[normalizedFamily]?.[cleanTier];
    if (mapped) return mapped;
    return `${stripped || normalizedFamily}-${cleanTier}`;
  }

  function resolveChatModelId(cfg, chatKey) {
    const override = cfg?.chatModels && chatKey ? cfg.chatModels[chatKey] : "";
    if (override && typeof override === "string") return override.trim();
    return resolveModelId(cfg);
  }

  function buildRouterRecentContext(chatKey, currentMessageIds = [], currentUserText = "", ownerQQ = "") {
    try {
      let rows = getRecentChatLog(chatKey, 10) || [];
      if (String(chatKey || "").endsWith(":work")) {
        const baseRows = getRecentChatLog(String(chatKey).replace(/:work$/, ""), 10) || [];
        const mergedById = new Map();
        for (const r of [...baseRows, ...rows]) {
          if (r && r.id != null) mergedById.set(r.id, r);
        }
        rows = [...mergedById.values()].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
      }
      if (!rows || rows.length === 0) return "";
      const msgIdSet = new Set((currentMessageIds || []).map((id) => String(id || "")).filter(Boolean));
      const currentLines = new Set(
        String(currentUserText || "")
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const preceding = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        const mid = String(r.message_id || "");
        const txt = String(r.text || "").trim();
        if (!txt || txt.startsWith("/")) continue;
        if (preceding.length === 0 && ((mid && msgIdSet.has(mid)) || currentLines.has(txt))) {
          continue;
        }
        preceding.unshift(r);
        if (preceding.length >= 3) break;
      }
      return preceding
        .map((r) => {
          const sid = String(r.sender_id || "");
          const isSelfMsg = sid === "bot" || sid === "self" || (getSelfId() && sid === String(getSelfId()));
          const who = isSelfMsg
            ? "小基米"
            : (ownerQQ && sid === String(ownerQQ) ? "老大" : (r.sender_name || sid));
          const txt = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 110);
          return `${who}: ${txt}`;
        })
        .join("\n");
    } catch {
      return "";
    }
  }

  function isAutoRouterModel(modelId) {
    return /neon/i.test(String(modelId || ""));
  }

  async function resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, routeHint = null) {
    const baseModel = resolveChatModelId(cfg, chatKey);
    if (!isOwnerPrivate) {
      const isGroupChat = String(chatKey || "").startsWith("group:");
      const hasExplicitChatOverride = Boolean(cfg?.chatModels && chatKey && cfg.chatModels[chatKey]);
      if (!isGroupChat || cfg.autoThinkingRouter === false || hasExplicitChatOverride) {
        return { model: baseModel, routed: null, ephemeralUpgrade: false };
      }
      const decision = classifyGroupThinkingTier({
        userText: routeHint?.userText || "",
        quotedText: routeHint?.quotedText || "",
        isDirect: Boolean(routeHint?.isDirectGroup),
      });
      const targetModel = applyTierToModelId(baseModel, decision.tier, cfg);
      const routed = {
        tier: decision.tier,
        source: decision.upgrade ? "rule:group_upgrade" : "rule:group_low",
        reason: decision.reason,
        model: targetModel,
        at: Date.now(),
      };
      lastRoutedTier.set(chatKey, routed);
      if (decision.upgrade) {
        log(`Group thinking upgrade ${chatKey}: ${decision.tier} via ${decision.reason} -> ${targetModel} (ephemeral)`);
      }
      return { model: targetModel, routed, ephemeralUpgrade: Boolean(decision.upgrade) };
    }

    const lock = manualTierLocks.get(chatKey);
    if (lock?.tier) {
      const model = applyTierToModelId(baseModel, lock.tier, cfg);
      const routed = { tier: lock.tier, source: "manual_lock", reason: "locked", model, at: Date.now() };
      lastRoutedTier.set(chatKey, routed);
      return { model, routed };
    }

    // Explicit user-named tier directive (e.g. "切成xhigh档位想想") applies directly on any model.
    const explicitTier = routeHint?.isPoke ? "" : detectExplicitTierDirective(routeHint?.userText || "");
    if (explicitTier) {
      onceTierHints.delete(chatKey);
      const model = applyTierToModelId(baseModel, explicitTier, cfg);
      const routed = { tier: explicitTier, source: "explicit_directive", reason: "user_named_tier", model, at: Date.now() };
      lastRoutedTier.set(chatKey, routed);
      log(`Thinking router ${chatKey}: ${explicitTier} via explicit_directive -> ${model}`);
      return { model, routed };
    }

    // One-turn <think:...> hint requested on the previous turn also applies directly on any model.
    const once = onceTierHints.get(chatKey);
    if (once) {
      onceTierHints.delete(chatKey);
      if (once.tier && Date.now() <= once.expiresAt) {
        const model = applyTierToModelId(baseModel, once.tier, cfg);
        const routed = { tier: once.tier, source: "model_once_hint", reason: "next_turn_hint", model, at: Date.now() };
        lastRoutedTier.set(chatKey, routed);
        log(`Thinking router ${chatKey}: ${once.tier} via model_once_hint -> ${model}`);
        return { model, routed };
      }
    }

    // Bind automatic tier classification exclusively to Neon models (avoid cache busting on Helium, etc.).
    if (!isAutoRouterModel(baseModel)) {
      return { model: baseModel, routed: null };
    }

    if (cfg.autoThinkingRouter === false || !routeHint) {
      return { model: baseModel, routed: null };
    }

    const prev = lastRoutedTier.get(chatKey);
    const prevTier = prev && (Date.now() - prev.at <= TIER_CONTEXT_TTL_MS) ? prev.tier : "";
    const isWorkMode = String(chatKey || "").endsWith(":work");
    const recentContext = routeHint.isPoke
      ? ""
      : buildRouterRecentContext(chatKey, routeHint.messageIds, routeHint.userText, cfg.ownerQQ);

    const decision = await classifyThinkingTier(
      {
        userText: routeHint.userText || "",
        quotedText: routeHint.quotedText || "",
        recentContext,
        isPoke: Boolean(routeHint.isPoke),
        hasImages: Boolean(routeHint.hasImages),
        isWorkMode,
        prevTier,
      },
      cfg,
    );
    const model = applyTierToModelId(baseModel, decision.tier, cfg);
    const routed = {
      tier: decision.tier,
      source: decision.source,
      reason: decision.reason,
      model,
      elapsedMs: decision.elapsedMs,
      at: Date.now(),
    };
    lastRoutedTier.set(chatKey, routed);
    log(`Thinking router ${chatKey}: ${decision.tier} via ${decision.source} (${decision.reason}) -> ${model} (${decision.elapsedMs}ms)`);
    return { model, routed };
  }

  return {
    applyTierToModelId,
    resolveChatModelId,
    buildRouterRecentContext,
    isAutoRouterModel,
    resolveTurnModelWithRouter,
  };
}

// KV-cache-TTL-aware session rotation policy for group, owner casual private, and owner work chats.
// Aligned with measured Gemini Neon KV cache retention (~15m solid hot, 30-45m long tail, 60m+ fully cold).

// Owner casual private chat (non-work)
export const PRIVATE_SOFT_MAX_TURNS = 80;
export const PRIVATE_SOFT_TURN_IDLE_MS = 30 * 60 * 1000;
export const PRIVATE_HARD_MAX_TURNS = 120;
export const PRIVATE_CHAT_COLD_IDLE_MS = 45 * 60 * 1000;
export const PRIVATE_CHAT_COLD_CTX_TOKENS = 60_000;
export const PRIVATE_CHAT_COLD_MIN_TURNS = 40;
export const PRIVATE_MAX_IDLE_MS = 3 * 3600 * 1000;

// Owner work mode (:work) — generous 256k threshold while active, 30m idle cap so finished coding sessions reset cleanly
export const PRIVATE_FAT_CTX_TOKENS = 256_000;
export const PRIVATE_WORK_FAT_IDLE_MS = 15 * 60 * 1000;
export const PRIVATE_WORK_MAX_IDLE_MS = 30 * 60 * 1000;

// Group chat — protects hot Neon KV cache & conversational continuity while capping cold/fat blowup
export const GROUP_KV_COLD_IDLE_MS = 45 * 60 * 1000;
export const GROUP_KV_COLD_MIN_TURNS = 20;
export const GROUP_KV_COLD_CTX_TOKENS = 30_000;
export const GROUP_SOFT_MAX_TURNS = 50;
export const GROUP_SOFT_CTX_TOKENS = 60_000;
export const GROUP_SOFT_IDLE_MS = 30 * 60 * 1000;
export const GROUP_HARD_MAX_TURNS = 100;
export const GROUP_HARD_CTX_TOKENS = 100_000;
export const GROUP_MAX_IDLE_MS = 90 * 60 * 1000;

export function evaluateSessionRotation({
  chatKey = "",
  existing,
  isOwnerPrivate,
  idleMs,
  lastCtxTokens,
  personaChanged,
  useAcp,
  cfg,
}) {
  if (!existing?.conversationId) return { shouldRotate: true, reason: "no_session" };
  if (personaChanged && (useAcp || cfg?.personaHotRotate !== false)) {
    return { shouldRotate: true, reason: "persona_changed" };
  }
  const turns = Number(existing.turnCount) || 0;
  const ctx = Number(lastCtxTokens) || 0;
  const idle = Number(idleMs) || 0;

  if (isOwnerPrivate) {
    const isWorkMode = String(chatKey || "").endsWith(":work");
    if (isWorkMode) {
      if (idle > PRIVATE_WORK_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_work_idle_30m" };
      if (ctx >= PRIVATE_FAT_CTX_TOKENS && idle >= PRIVATE_WORK_FAT_IDLE_MS) {
        return { shouldRotate: true, reason: "private_work_fat_256k_idle" };
      }
      return { shouldRotate: false, reason: "" };
    }
    if (idle > PRIVATE_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_idle_3h" };
    if (idle >= PRIVATE_CHAT_COLD_IDLE_MS && (ctx >= PRIVATE_CHAT_COLD_CTX_TOKENS || turns >= PRIVATE_CHAT_COLD_MIN_TURNS)) {
      return { shouldRotate: true, reason: "private_chat_kv_cold_idle" };
    }
    if (turns >= PRIVATE_SOFT_MAX_TURNS && idle >= PRIVATE_SOFT_TURN_IDLE_MS) {
      return { shouldRotate: true, reason: "private_soft_turns_idle" };
    }
    return { shouldRotate: false, reason: "" };
  }

  // Group / non-owner private
  if (idle > GROUP_MAX_IDLE_MS) return { shouldRotate: true, reason: "group_idle_90m" };
  if (idle >= GROUP_KV_COLD_IDLE_MS && (turns >= GROUP_KV_COLD_MIN_TURNS || ctx >= GROUP_KV_COLD_CTX_TOKENS)) {
    return { shouldRotate: true, reason: "group_kv_cold_idle" };
  }
  if ((turns >= GROUP_SOFT_MAX_TURNS || ctx >= GROUP_SOFT_CTX_TOKENS) && idle >= GROUP_SOFT_IDLE_MS) {
    return { shouldRotate: true, reason: "group_soft_limit_idle" };
  }
  if (turns >= GROUP_HARD_MAX_TURNS || ctx >= GROUP_HARD_CTX_TOKENS) {
    return { shouldRotate: true, reason: "group_hard_limit" };
  }
  return { shouldRotate: false, reason: "" };
}

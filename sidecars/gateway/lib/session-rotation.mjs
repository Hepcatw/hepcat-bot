import { CHAT_IDLE_MIN_DEFAULT, normalizeChatIdleRotateMin } from "../../../shared/config.mjs";

// All ordinary conversations share one configurable idle deadline. The gateway
// also checks it on ingress in case Android suspended the wall-clock alarm.
export const CHAT_IDLE_MS = CHAT_IDLE_MIN_DEFAULT * 60_000;
export function resolveChatIdleMin(cfg) {
  return normalizeChatIdleRotateMin(cfg?.chatIdleRotateMin);
}
export function resolveChatIdleMs(cfg) {
  return resolveChatIdleMin(cfg) * 60_000;
}
export function chatIdleReason(chatKey, cfg) {
  const min = resolveChatIdleMin(cfg);
  if (/^group:\d{5,15}$/.test(chatKey)) return `group_idle_${min}m`;
  if (/^private:\d{5,15}$/.test(chatKey)) return `private_idle_${min}m`;
  return "";
}

// Existing owner warnings do not interrupt a long active task.
export const PRIVATE_HARD_MAX_TURNS = 120;

// Owner work mode (:work) — generous 256k threshold while active, 30m idle cap so finished coding sessions reset cleanly
export const PRIVATE_FAT_CTX_TOKENS = 256_000;
export const PRIVATE_WORK_FAT_IDLE_MS = 15 * 60 * 1000;
export const PRIVATE_WORK_MAX_IDLE_MS = 30 * 60 * 1000;

// Group and non-owner private sessions keep their original hard caps.
export const GROUP_HARD_MAX_TURNS = 100;
export const GROUP_HARD_CTX_TOKENS = 100_000;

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

  if (isOwnerPrivate && String(chatKey).endsWith(":work")) {
    if (idle > PRIVATE_WORK_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_work_idle_30m" };
    if (ctx >= PRIVATE_FAT_CTX_TOKENS && idle >= PRIVATE_WORK_FAT_IDLE_MS) {
      return { shouldRotate: true, reason: "private_work_fat_256k_idle" };
    }
    return { shouldRotate: false, reason: "" };
  }

  const reason = chatIdleReason(chatKey, cfg);
  if (reason && idle >= resolveChatIdleMs(cfg)) return { shouldRotate: true, reason };
  if (!isOwnerPrivate && (turns >= GROUP_HARD_MAX_TURNS || ctx >= GROUP_HARD_CTX_TOKENS)) {
    return { shouldRotate: true, reason: "group_hard_limit" };
  }
  return { shouldRotate: false, reason: "" };
}

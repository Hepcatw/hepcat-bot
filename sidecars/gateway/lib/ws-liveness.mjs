// Adaptive OneBot WebSocket liveness monitor with per-generation tracking,
// heartbeat-aware silence thresholds, Android Doze wall-clock wake handling,
// protocol-level `get_status` probe over the same WS socket, and single-flight reconnect.
//
// Invariants (Codex audit review):
// - Never drops a quiet group after 45s when OneBot heartbeat is not configured (default 180s).
// - When OneBot `meta_event` heartbeat `interval` is observed, derives threshold dynamically:
//   max(30s, interval * 2 + 15s).
// - On long silence or Android Doze wall-clock jump, probes with lightweight OneBot v11
//   `{ action: "get_status", params: {}, echo }` over the SAME WS before reconnecting.
// - Late frames/timeouts from superseded socket generations are strictly ignored.
// - Single-flight: at most one in-flight probe and one reconnect trigger per generation.

const DEFAULT_QUIET_SILENCE_MS = 180_000; // 3 minutes when no heartbeat is observed
const MIN_HEARTBEAT_SILENCE_MS = 30_000;
const HEARTBEAT_GRACE_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_DOZE_JUMP_MS = 20_000;
const DEFAULT_DOZE_MIN_SILENCE_MS = 15_000;

export function createWsLivenessMonitor({
  log = () => {},
  nowFn = () => Date.now(),
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (t) => clearTimeout(t),
  defaultQuietSilenceMs = DEFAULT_QUIET_SILENCE_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  dozeJumpMs = DEFAULT_DOZE_JUMP_MS,
  dozeMinSilenceMs = DEFAULT_DOZE_MIN_SILENCE_MS,
} = {}) {
  let currentGen = 0;
  let currentWs = null;
  let currentOnDead = null;
  let openedAt = 0;
  let lastActivityAt = 0;
  let heartbeatIntervalMs = 0;
  let probing = false;
  let probeEcho = "";
  let probeTimer = null;
  let probeDeadlineAt = 0;
  let probeSeq = 0;
  let deadTriggered = false;
  let lastTickAt = nowFn();

  let probeSentCount = 0;
  let probeSuccessCount = 0;
  let probeFailureCount = 0;

  function clearProbeTimer() {
    if (probeTimer) {
      clearTimeoutFn(probeTimer);
      probeTimer = null;
    }
    probing = false;
    probeEcho = "";
    probeDeadlineAt = 0;
  }

  function computeSilenceThresholdMs() {
    if (heartbeatIntervalMs > 0) {
      return Math.max(MIN_HEARTBEAT_SILENCE_MS, heartbeatIntervalMs * 2 + HEARTBEAT_GRACE_MS);
    }
    return defaultQuietSilenceMs;
  }

  function triggerDead(gen, reason) {
    if (gen !== currentGen || deadTriggered) return false;
    deadTriggered = true;
    clearProbeTimer();
    probeFailureCount += 1;
    const cb = currentOnDead;
    log(`OneBot WS liveness failed (gen=${gen}, reason=${reason}), triggering single-flight reconnect.`);
    if (typeof cb === "function") cb(gen, reason);
    return true;
  }

  function attach(ws, { onDead = null } = {}) {
    clearProbeTimer();
    currentGen += 1;
    currentWs = ws;
    currentOnDead = onDead;
    const now = nowFn();
    openedAt = 0;
    lastActivityAt = now;
    heartbeatIntervalMs = 0;
    deadTriggered = false;
    lastTickAt = now;
    return currentGen;
  }

  function onOpen(gen) {
    if (gen !== currentGen) return false;
    clearProbeTimer();
    const now = nowFn();
    openedAt = now;
    lastActivityAt = now;
    deadTriggered = false;
    lastTickAt = now;
    return true;
  }

  function onFrame(gen, evt) {
    if (gen !== currentGen || deadTriggered) {
      return { ignored: true, consumed: false };
    }
    const now = nowFn();
    lastActivityAt = now;

    // Observe OneBot v11 standard meta_event heartbeat interval for adaptive liveness threshold.
    if (evt && typeof evt === "object" && evt.post_type === "meta_event" && evt.meta_event_type === "heartbeat") {
      const iv = Number(evt.interval);
      if (Number.isFinite(iv) && iv >= 1000) {
        heartbeatIntervalMs = Math.min(300_000, Math.max(5_000, Math.trunc(iv)));
      }
    }

    const matchedProbe = Boolean(
      probing && probeEcho && evt && typeof evt === "object" && String(evt.echo || "") === probeEcho,
    );
    if (probing) {
      // ANY valid inbound frame on this generation (matching probe echo OR live message/heartbeat)
      // proves the WebSocket receive path is alive.
      clearProbeTimer();
      probeSuccessCount += 1;
    }

    return { ignored: false, consumed: matchedProbe };
  }

  function onClose(gen) {
    if (gen !== currentGen) return false;
    clearProbeTimer();
    currentWs = null;
    currentOnDead = null;
    return true;
  }

  function startProbe(gen, reason) {
    if (gen !== currentGen || !currentWs || deadTriggered || probing) {
      return { action: "noop", reason: "already_probing_or_inactive" };
    }
    if (currentWs.readyState !== 1) {
      return { action: "noop", reason: "not_open" };
    }
    if (typeof currentWs.send !== "function") {
      return { action: "noop", reason: "send_unsupported" };
    }
    const now = nowFn();
    probeSeq += 1;
    probeEcho = `hepcat_ws_probe_${gen}_${probeSeq}`;
    probing = true;
    probeDeadlineAt = now + probeTimeoutMs;
    probeSentCount += 1;

    try {
      currentWs.send(JSON.stringify({
        action: "get_status",
        params: {},
        echo: probeEcho,
      }));
    } catch (err) {
      triggerDead(gen, `probe send failed: ${err?.message || String(err)}`);
      return { action: "reconnecting", reason: "probe_send_failed" };
    }

    const timer = setTimeoutFn(() => {
      if (gen === currentGen && probing) {
        triggerDead(gen, `probe timeout (${reason})`);
      }
    }, probeTimeoutMs);
    if (typeof timer?.unref === "function") timer.unref();
    probeTimer = timer;

    return { action: "probe_sent", reason, echo: probeEcho };
  }

  function tick() {
    const now = nowFn();
    const wallGap = Math.max(0, now - lastTickAt);
    lastTickAt = now;

    if (!currentWs || currentWs.readyState !== 1 || deadTriggered) {
      return { action: "noop", reason: "not_open" };
    }
    if (probing) {
      // Wall-clock deadline check handles Android Doze where setTimeout may be suspended.
      if (probeDeadlineAt > 0 && now >= probeDeadlineAt) {
        triggerDead(currentGen, "probe wall-clock timeout");
        return { action: "reconnecting", reason: "probe_timeout" };
      }
      return { action: "probing" };
    }

    const silenceMs = Math.max(0, now - lastActivityAt);
    const thresholdMs = computeSilenceThresholdMs();
    const dozeWake = wallGap >= dozeJumpMs && silenceMs >= dozeMinSilenceMs;

    if (dozeWake) {
      return startProbe(currentGen, `doze_wake gap=${wallGap}ms silence=${silenceMs}ms`);
    }
    if (silenceMs >= thresholdMs) {
      return startProbe(currentGen, `silence=${silenceMs}ms threshold=${thresholdMs}ms`);
    }
    return { action: "ok", silenceMs, thresholdMs, heartbeatIntervalMs };
  }

  function getStats() {
    return {
      generation: currentGen,
      openedAt,
      lastActivityAt,
      heartbeatIntervalMs,
      silenceThresholdMs: computeSilenceThresholdMs(),
      probing,
      probeSentCount,
      probeSuccessCount,
      probeFailureCount,
    };
  }

  return {
    attach,
    onOpen,
    onFrame,
    onClose,
    tick,
    computeSilenceThresholdMs,
    getStats,
  };
}

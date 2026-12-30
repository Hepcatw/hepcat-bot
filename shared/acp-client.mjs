// Lightweight Agent Client Protocol (ACP) stdio JSON-RPC 2.0 client for `agy acp`.
// Maintains a long-lived `agy acp --stdio` subprocess with automatic reconnect,
// streaming `session/update` aggregation, and permission auto-handling.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 90000;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TURN_CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_INLINE_VIDEO_BYTES = 12 * 1024 * 1024;
export const MAX_INLINE_AUDIO_BYTES = 5 * 1024 * 1024;

function guessImageMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/jpeg";
}

function guessVideoMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".webm") return "video/webm";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".mkv") return "video/x-matroska";
  return "video/mp4";
}

function guessAudioMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".wav") return "audio/wav";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".aac") return "audio/aac";
  if (ext === ".ogg") return "audio/ogg";
  if (ext === ".opus") return "audio/opus";
  if (ext === ".flac") return "audio/flac";
  return "audio/mpeg";
}

async function buildImagePromptBlocks(images) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const blocks = [];
  for (const item of images) {
    const filePath = typeof item === "string" ? item : item?.path;
    if (!filePath) continue;
    try {
      const st = await fs.promises.stat(filePath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_INLINE_IMAGE_BYTES) continue;
      const buf = await fs.promises.readFile(filePath);
      blocks.push({
        type: "image",
        data: buf.toString("base64"),
        mimeType: guessImageMimeType(filePath),
      });
    } catch {}
  }
  return blocks;
}

async function buildVideoPromptBlocks(videos) {
  if (!Array.isArray(videos) || videos.length === 0) return [];
  const blocks = [];
  for (const item of videos) {
    const filePath = typeof item === "string" ? item : item?.path;
    if (!filePath) continue;
    try {
      const st = await fs.promises.stat(filePath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_INLINE_VIDEO_BYTES) continue;
      const buf = await fs.promises.readFile(filePath);
      blocks.push({
        type: "resource",
        resource: {
          uri: pathToFileURL(filePath).href,
          mimeType: guessVideoMimeType(filePath),
          blob: buf.toString("base64"),
        },
      });
    } catch {}
  }
  return blocks;
}

async function buildAudioPromptBlocks(audios) {
  if (!Array.isArray(audios) || audios.length === 0) return [];
  const blocks = [];
  for (const item of audios) {
    const filePath = typeof item === "string" ? item : item?.path;
    if (!filePath) continue;
    try {
      const st = await fs.promises.stat(filePath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_INLINE_AUDIO_BYTES) continue;
      const buf = await fs.promises.readFile(filePath);
      blocks.push({
        type: "resource",
        resource: {
          uri: pathToFileURL(filePath).href,
          mimeType: guessAudioMimeType(filePath),
          blob: buf.toString("base64"),
        },
      });
    } catch {}
  }
  return blocks;
}

function extractChunkText(params) {
  const upd = params?.update || params;
  if (!upd || typeof upd !== "object") return "";
  const kind = upd.sessionUpdate || upd.type || "";
  if (kind === "agent_message_chunk") {
    if (typeof upd.content === "string") return upd.content;
    if (upd.content && typeof upd.content.text === "string") return upd.content.text;
    if (Array.isArray(upd.content)) {
      return upd.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("");
    }
    if (typeof upd.text === "string") return upd.text;
    if (typeof upd.delta?.text === "string") return upd.delta.text;
  }
  return "";
}

function choosePermissionOption(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  if (options.length === 0) return { outcome: { outcome: "cancelled" } };
  const allowOpt = options.find((o) => o?.kind === "allow_once")
    || options.find((o) => o?.kind === "allow_always")
    || options.find((o) => String(o?.optionId || "").includes("allow"))
    || options[0];
  return {
    outcome: {
      outcome: "selected",
      optionId: allowOpt.optionId,
    },
  };
}

function normalizeAcpUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && Number.isFinite(Number(raw[k]))) {
        return Math.max(0, Math.round(Number(raw[k])));
      }
    }
    return 0;
  };
  const inputTokens = pick("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
  const cachedReadTokens = pick("cachedReadTokens", "cached_read_tokens", "cacheReadInputTokens", "cache_read_input_tokens");
  const cachedWriteTokens = pick("cachedWriteTokens", "cached_write_tokens", "cacheCreationInputTokens", "cache_creation_input_tokens");
  const outputTokens = pick("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
  const thoughtTokens = pick("thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens");
  const totalTokens = pick("totalTokens", "total_tokens") || (inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens + thoughtTokens);
  if (totalTokens <= 0) return null;
  return { inputTokens, cachedReadTokens, cachedWriteTokens, outputTokens, thoughtTokens, totalTokens };
}

export class AcpClient {
  constructor({
    bin = process.env.HEPCAT_AGY_BIN || "agy",
    agent = process.env.HEPCAT_ACP_AGENT || "hepcat-chat",
    cwd = process.cwd(),
    geminiDir = process.env.HEPCAT_ACP_GEMINI_DIR || "",
    appDataDir = process.env.HEPCAT_ACP_APP_DATA_DIR || "",
    addDirs = [],
    includeDefaultCustomizations = false,
    log = () => {},
    onActivity = null,
  } = {}) {
    this.bin = bin;
    this.agent = agent;
    this.cwd = cwd;
    this.geminiDir = geminiDir;
    this.appDataDir = appDataDir;
    this.addDirs = Array.isArray(addDirs) ? addDirs.filter(Boolean) : [];
    this.includeDefaultCustomizations = includeDefaultCustomizations;
    this.log = log;
    this.onActivity = onActivity;

    this.proc = null;
    this.closed = false;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.activeTurns = new Map();
    this.sessionModels = new Map();
    this.sessionOptions = new Map();
    this.nextModelRecoveryAt = 0;
    this.initPromise = null;
    this.initialized = false;
  }

  _buildArgs() {
    const args = ["acp", "--stdio", "--dangerously-skip-permissions"];
    if (this.agent) args.push("--agent", this.agent);
    if (!this.includeDefaultCustomizations) {
      args.push("--include-default-customizations=false");
    }
    if (this.geminiDir) args.push("--gemini-dir", this.geminiDir);
    if (this.appDataDir) args.push("--app-data-dir", this.appDataDir);
    for (const dir of this.addDirs) args.push("--add-dir", dir);
    return args;
  }

  async ensureReady() {
    if (this.closed) throw new Error("ACP client closed");
    if (this.initialized && this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    if (this.initPromise) return this.initPromise;

    this._cleanupProc("Replacing ACP worker");
    const init = (async () => {
      const args = this._buildArgs();
      this.log(`Starting ACP subprocess: ${this.bin} ${args.join(" ")}`);
      const proc = spawn(this.bin, args, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env },
      });
      this.proc = proc;

      proc.stdin.on("error", (err) => {
        if (this.proc !== proc) return;
        this.log(`ACP stdin error: ${err?.message || String(err)}`);
      });

      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        if (this.proc !== proc) return;
        const line = String(chunk || "").trim();
        if (line) this.log(`[acp stderr] ${line.slice(0, 300)}`);
      });

      proc.on("exit", (code, signal) => {
        if (this.proc !== proc) return;
        const reason = `ACP subprocess exited (code=${code}, signal=${signal})`;
        this.log(reason);
        this._cleanupProc(reason);
      });

      proc.on("error", (err) => {
        if (this.proc !== proc) return;
        this.log(`ACP subprocess error: ${err?.message || String(err)}`);
        this._cleanupProc(err);
      });

      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => {
        if (this.proc === proc) this._handleLine(line);
      });

      const res = await this._sendRequest("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "hepcat-bot", version: "1.5.0" },
        clientCapabilities: {},
      }, 20000);
      if (this.proc !== proc || this.closed) throw new Error("ACP worker changed during initialization");
      this.initialized = true;
      this.log(`ACP initialized: ${res?.agentInfo?.name || "unknown"} ${res?.agentInfo?.version || ""}`);
    })();
    this.initPromise = init;
    try {
      await init;
    } catch (err) {
      if (this.initPromise === init) this._cleanupProc(err);
      throw err;
    } finally {
      if (this.initPromise === init) this.initPromise = null;
    }
  }

  releaseIdleWorker() {
    if (this.initPromise || this.pending.size || this.activeTurns.size) return false;
    if (this.proc) {
      this.log(`Closing idle ACP worker (${this.agent})`);
      this._cleanupProc("ACP worker idle");
    }
    return true;
  }

  _cleanupProc(rejectReason = "ACP client closed") {
    const proc = this.proc;
    this.proc = null;
    this.initPromise = null;
    this.initialized = false;
    this.sessionModels.clear();
    this.sessionOptions.clear();
    const err = rejectReason instanceof Error ? rejectReason : new Error(rejectReason);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      if (p.idleTimer) clearTimeout(p.idleTimer);
      p.reject(err);
    }
    this.pending.clear();
    this.activeTurns.clear();
    try { this.rl?.close(); } catch {}
    this.rl = null;
    if (proc && !proc.killed && proc.exitCode === null && !proc.signalCode) {
      try { proc.kill(); } catch {}
    }
  }

  _writeJson(obj) {
    if (!this.proc?.stdin?.writable) {
      throw new Error("ACP stdin is not writable");
    }
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _sendRequest(method, params, timeoutMs = DEFAULT_TIMEOUT_MS, { idleTimeoutMs = 0, onTouchReady = null } = {}) {
    if (this.closed) return Promise.reject(new Error("ACP client closed"));
    this.onActivity?.();
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const entry = { resolve, reject, timer: null, idleTimer: null };
      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.timer = null;
        entry.idleTimer = null;
      };
      const failTimeout = (label, ms) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        reject(new Error(`ACP request timeout (${method}, ${label}=${ms}ms)`));
      };
      entry.timer = setTimeout(() => failTimeout("hard", timeoutMs), timeoutMs);
      const resetIdle = () => {
        if (!idleTimeoutMs || !this.pending.has(id)) return;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => failTimeout("idle", idleTimeoutMs), idleTimeoutMs);
      };
      this.pending.set(id, entry);
      if (idleTimeoutMs > 0) {
        resetIdle();
        if (typeof onTouchReady === "function") onTouchReady(resetIdle);
      }
      try {
        this._writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        cleanup();
        this.pending.delete(id);
        reject(err);
      }
    }).finally(() => {
      if (!this.closed) this.onActivity?.();
    });
  }

  _handleLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      if (msg.error) {
        entry.reject(new Error(`ACP error ${msg.error.code ?? ""}: ${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      if (msg.method === "session/request_permission") {
        try {
          this._writeJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: choosePermissionOption(msg.params),
          });
        } catch {}
      } else {
        try {
          this._writeJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
          });
        } catch {}
      }
      return;
    }

    if (msg.method === "session/update") {
      const sid = msg.params?.sessionId || msg.params?.session_id;
      const turn = sid ? this.activeTurns.get(sid) : null;
      if (!turn) return;
      turn.touch?.();
      const upd = msg.params?.update || msg.params;
      const kind = upd?.sessionUpdate || upd?.type || "";
      if (kind === "tool_call") {
        const callId = upd?.toolCallId || upd?.id || "";
        if (callId) {
          if (!turn.toolCallIds.has(callId)) {
            turn.toolCallIds.add(callId);
          }
        } else {
          turn.anonToolCalls += 1;
        }
        turn.sawToolSinceStep = true;
      } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        if (turn.sawToolSinceStep) {
          turn.llmSteps += 1;
          turn.sawToolSinceStep = false;
        }
      }
      const text = extractChunkText(msg.params);
      if (text && turn.bytes < MAX_TURN_CHUNK_BYTES) {
        turn.chunks.push(text);
        turn.bytes += Buffer.byteLength(text, "utf8");
      }
    }
  }

  cancelTurn(sessionId) {
    if (!this.initialized || !sessionId) return false;
    const turn = this.activeTurns.get(sessionId);
    if (!turn) return false;
    turn.cancelled = true;
    try {
      this._writeJson({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      });
      return true;
    } catch {
      return false;
    }
  }

  async ensureSessionModel(sessionId, model, { newSession = false, retry = true } = {}) {
    if (this.closed) throw new Error("ACP client closed");
    const proc = this.proc;
    const cleanModel = String(model || "").trim();
    if (!sessionId || !cleanModel) return { ok: true, effectiveModel: this.sessionModels.get(sessionId) || "" };
    if (this.sessionModels.get(sessionId) === cleanModel) return { ok: true, effectiveModel: cleanModel };
    const options = this.sessionOptions.get(sessionId);
    // A prompt normally follows session/new or session/load immediately.
    // Avoid a third attempt when a fresh worker also rejected this ID.
    if (options?.rejectedModel === cleanModel && options.retryAt > Date.now()) return options.failure;
    try {
      await this._sendRequest("session/set_model", { sessionId, modelId: cleanModel }, 10000);
      if (this.proc !== proc || this.closed) throw new Error("ACP worker changed during model selection");
      this.sessionModels.set(sessionId, cleanModel);
      if (options) delete options.rejectedModel;
      this.log(`ACP session ${sessionId} model set to ${cleanModel}`);
      return { ok: true, effectiveModel: cleanModel };
    } catch (err) {
      if (this.proc !== proc || this.closed) throw err;
      const msg = err?.message || String(err);
      if (/-32002|Session not found/i.test(msg)) {
        this.sessionModels.delete(sessionId);
        throw err;
      }
      this.log(`ACP session/set_model(${cleanModel}) failed: ${msg}`);
      const unknownModel = /unknown model id/i.test(msg);
      // Retry only selection, before any user prompt is submitted. Preserve
      // the original MCP scope. Never evict a worker serving another turn.
      if (unknownModel && options && retry && Date.now() >= this.nextModelRecoveryAt
          && !this.activeTurns.size && !this.pending.size && !this.initPromise) {
        this.nextModelRecoveryAt = Date.now() + 60_000;
        const { cwd, mcpServers } = options;
        this._cleanupProc("Refreshing ACP model list");
        const id = newSession
          ? await this.createSession({ cwd, mcpServers })
          : await this.loadSession({ sessionId, cwd, mcpServers });
        const result = await this.ensureSessionModel(id, cleanModel, { retry: false });
        return { ...result, sessionId: id };
      }
      const failure = { ok: false, effectiveModel: this.sessionModels.get(sessionId) || "", error: msg, unknownModel };
      if (unknownModel && options) Object.assign(options, { rejectedModel: cleanModel, retryAt: Date.now() + 5000, failure });
      return failure;
    }
  }

  async createSession({ cwd = this.cwd, mcpServers = [], model = "" } = {}) {
    await this.ensureReady();
    const proc = this.proc;
    const res = await this._sendRequest("session/new", {
      cwd,
      mcpServers,
    }, 30000);
    if (this.proc !== proc || this.closed) throw new Error("ACP worker changed during session creation");
    const sessionId = res?.sessionId || res?.session_id;
    if (!sessionId) {
      throw new Error(`ACP session/new returned no sessionId: ${JSON.stringify(res)}`);
    }
    if (res?.models?.currentModelId) {
      this.sessionModels.set(sessionId, String(res.models.currentModelId));
    }
    this.sessionOptions.set(sessionId, { cwd, mcpServers });
    if (model) {
      const sw = await this.ensureSessionModel(sessionId, model, { newSession: true });
      if (sw.sessionId) return sw.sessionId;
    }
    return sessionId;
  }

  async loadSession({ sessionId, cwd = this.cwd, mcpServers = [], model = "" } = {}) {
    await this.ensureReady();
    const proc = this.proc;
    const res = await this._sendRequest("session/load", {
      sessionId,
      cwd,
      mcpServers,
    }, 20000);
    if (this.proc !== proc || this.closed) throw new Error("ACP worker changed during session loading");
    this.sessionOptions.set(sessionId, { cwd, mcpServers });
    if (res?.models?.currentModelId) {
      this.sessionModels.set(sessionId, String(res.models.currentModelId));
    } else {
      this.sessionModels.delete(sessionId);
    }
    if (model) {
      await this.ensureSessionModel(sessionId, model);
    }
    return sessionId;
  }

  async prompt(sessionId, text, { timeoutMs = DEFAULT_TIMEOUT_MS, isAborted = null, isBackground = false, model = "", images = [], videos = [], audios = [] } = {}) {
    const aborted = () => ({ text: "", aborted: true, timedOut: false, alreadySentViaTool: false, usage: null });
    if (isAborted?.()) return aborted();
    const beforeSubmitError = err => Object.assign(new Error(err?.message || String(err), { cause: err }), { requestSent: false });
    let proc, effectiveModel, modelSwitchFailed = false;
    // A worker may reject several calls with the same Error on disconnect.
    // Only wrap this specific prompt when it demonstrably never left us.
    try {
      await this.ensureReady();
      if (isAborted?.()) return aborted();
      effectiveModel = this.sessionModels.get(sessionId) || model;
      if (model) {
        const sw = await this.ensureSessionModel(sessionId, model);
        modelSwitchFailed = sw?.ok === false;
        effectiveModel = sw?.effectiveModel || (modelSwitchFailed ? "" : model);
        if (modelSwitchFailed && isBackground) {
          return { text: "", modelSwitchFailed: true, effectiveModel, requestSent: false, usage: null };
        }
      }
      proc = this.proc;
      if (!proc || this.closed) throw new Error("ACP worker unavailable");
      if (isAborted?.()) return aborted();
    } catch (err) {
      throw beforeSubmitError(err);
    }
    const startedAt = Date.now();
    const turn = {
      chunks: [],
      bytes: 0,
      toolCallIds: new Set(),
      anonToolCalls: 0,
      llmSteps: 1,
      sawToolSinceStep: false,
      cancelled: false,
      touch: null,
    };
    this.activeTurns.set(sessionId, turn);
    let submitted = false;
    // Activity-based idle timeout so active long-running tool/streaming turns are not cut off prematurely,
    // while still enforcing a generous hard cap against truly wedged turns.
    // Short probes and maintenance requests have a real caller-supplied cap.
    // Preserve the activity-based grace period for ordinary and coding turns.
    const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.max(1, Math.trunc(Number(timeoutMs))) : DEFAULT_TIMEOUT_MS;
    const idleTimeoutMs = Math.min(budget, 180000);
    const hardTimeoutMs = isBackground || budget < DEFAULT_TIMEOUT_MS
      ? budget : Math.max(budget * 3, 15 * 60 * 1000);
    try {
      const [imgBlocks, vidBlocks, audBlocks] = await Promise.all([
        buildImagePromptBlocks(images),
        buildVideoPromptBlocks(videos),
        buildAudioPromptBlocks(audios),
      ]);
      const promptBlocks = [{ type: "text", text }, ...imgBlocks, ...vidBlocks, ...audBlocks];
      if (turn.cancelled || isAborted?.()) return aborted();
      if (this.proc !== proc || this.activeTurns.get(sessionId) !== turn) throw new Error("ACP worker changed before prompt");
      submitted = true;
      const res = await this._sendRequest("session/prompt", {
        sessionId,
        prompt: promptBlocks,
      }, hardTimeoutMs, {
        idleTimeoutMs,
        onTouchReady: (fn) => { turn.touch = fn; },
      });
      if (this.proc !== proc || this.activeTurns.get(sessionId) !== turn) throw new Error("ACP worker changed during prompt");
      const durationMs = Date.now() - startedAt;
      const toolCallCount = turn.toolCallIds.size + turn.anonToolCalls;
      const llmSteps = Math.max(turn.llmSteps, toolCallCount > 0 ? 2 : 1);
      const stopReason = String(res?.stopReason || res?.stop_reason || "").toLowerCase();
      if (turn.cancelled || (isAborted && isAborted()) || stopReason === "cancelled" || stopReason === "canceled") {
        return { text: "", aborted: true, timedOut: false, alreadySentViaTool: false, usage: normalizeAcpUsage(res?.usage), toolCallCount, llmSteps, durationMs, effectiveModel, modelSwitchFailed };
      }
      const streamed = turn.chunks.join("").trim();
      const fallback = typeof res?.text === "string" ? res.text.trim() : "";
      return {
        text: streamed || fallback,
        stopReason,
        aborted: false,
        timedOut: false,
        alreadySentViaTool: false,
        usage: normalizeAcpUsage(res?.usage),
        toolCallCount,
        llmSteps,
        durationMs,
        effectiveModel,
        modelSwitchFailed,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      if (turn.cancelled || (isAborted && isAborted())) {
        return { text: "", aborted: true, timedOut: false, truncated: false, alreadySentViaTool: false, usage: null, durationMs, effectiveModel, modelSwitchFailed };
      }
      if (!submitted) throw beforeSubmitError(err);
      if (String(err?.message || "").includes("timeout")) {
        const partial = turn.chunks.join("").trim();
        if (this.activeTurns.get(sessionId) === turn) this.cancelTurn(sessionId);
        // Deliver already-streamed content with an explicit truncation notice instead of silently pretending it finished.
        if (partial) {
          return {
            text: `${partial}\n\n[任务超时已中止，以上为已生成的部分内容]`,
            aborted: false,
            timedOut: false,
            truncated: true,
            alreadySentViaTool: false,
            usage: null,
            durationMs,
            effectiveModel,
            modelSwitchFailed,
          };
        }
        return { text: "", aborted: false, timedOut: true, truncated: false, alreadySentViaTool: false, usage: null, durationMs, effectiveModel, modelSwitchFailed };
      }
      throw err;
    } finally {
      if (this.activeTurns.get(sessionId) === turn) this.activeTurns.delete(sessionId);
    }
  }

  async closeSession(sessionId) {
    if (!sessionId) return;
    this.sessionModels.delete(sessionId);
    this.sessionOptions.delete(sessionId);
    if (!this.initialized) return;
    try {
      await this._sendRequest("session/close", { sessionId }, 5000);
    } catch {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._cleanupProc();
  }
}

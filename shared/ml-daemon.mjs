#!/usr/bin/env node
// Shared local ONNX ML daemon for Hepcat Bot & Hepcat GPT.
// Holds a single in-memory instance of:
//   1. Embedding model (bge-base-zh-v1.5 int8, 768-dim; fallback to bge-small-zh-v1.5)
//   2. Message completeness classifier (debouncer-small, 13MB)
// Serves all gateway & MCP processes over a local Unix Domain Socket so RAM is never duplicated.

import {validVerify,runVerify,verifierHealth,warmVerifier,stopVerifier,VERIFY_TIMEOUT_MS,verifyTimeoutFor} from "./memcore/verifier.mjs";
import {rerankHealth,runRerank,validBatch} from "./memcore/reranker.mjs";
import fs from "node:fs";
import { botTempDir, loadConfig } from "./config.mjs";
import { resolveLocalModelMeta, buildWordPieceTokenizer, loadEmbeddingModel, sharedModelsRoot as SHARED_MODELS_ROOT, pluginModelsDir as PLUGIN_MODELS_DIR } from "./model-paths.mjs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_ML_SOCK = process.env.HEPCAT_ML_SOCK || path.join(botTempDir(), "hepcat-ml.sock");

function resolveDebouncerModelInfo() {
  const candidates = [
    { dir: path.join(SHARED_MODELS_ROOT, "debouncer-small"), file: "model.onnx", name: "debouncer-small" },
    { dir: path.join(PLUGIN_MODELS_DIR, "debouncer-small"), file: "model.onnx", name: "debouncer-small" },
    { dir: path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "dsh-aurabot-qq", "data", "models", "debouncer-small"), file: "model.onnx", name: "debouncer-small" },
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c.dir, c.file)) && fs.existsSync(path.join(c.dir, "vocab.txt"))) {
      return c;
    }
  }
  return null;
}

let ortModule = null;
function getOrt() {
  if (ortModule) return ortModule;
  const resolvePaths = [
    path.resolve(__dirname, "..", "node_modules"),
    "/opt/hepcat-bot/node_modules",
    "/opt/hepcat-gpt/node_modules",
  ];
  for (const p of resolvePaths) {
    try {
      const resolved = require.resolve("onnxruntime-node", { paths: [p] });
      ortModule = require(resolved);
      return ortModule;
    } catch {}
  }
  ortModule = require("onnxruntime-node");
  return ortModule;
}

let embedInfo = resolveLocalModelMeta();
let embedSession = null;
let embedLoading = null;
let embedError = "";
let embedRetryAt = 0;

let debouncerInfo = resolveDebouncerModelInfo();
let debouncerSession = null;
let debouncerTokenizer = null;
let debouncerLoading = null;
let debouncerError = "";
let debouncerRetryAt = 0;

const startedAt = Date.now();
const VALID_TIMING_MODES = new Set(["documents", "intro", "introIntent", "audit:write", "audit:wiki", "audit:revise"]);
const TIMING_NUM_KEYS = ["docs", "promptBytes", "promptTokens", "warmWaitMs", "tokenizeMs", "completionMs", "tokensCached", "tokensEvaluated", "promptMs", "predictedMs", "predictedTokens"];
function sanitizeVerifyTiming(raw, queueWaitMs, runMs, at) {
  const out = { queueWaitMs, runMs, at };
  if (raw && typeof raw === "object") {
    if (typeof raw.mode === "string" && VALID_TIMING_MODES.has(raw.mode)) out.mode = raw.mode;
    for (const k of TIMING_NUM_KEYS) {
      if (raw[k] === null || Number.isFinite(raw[k])) out[k] = raw[k] === null ? null : Math.round(raw[k]);
    }
  }
  return out;
}
const stats = {
  embedCalls:0,
  embedTotalMs:0,
  completeCalls:0,
  rerankAttempts:0,
  rerankCalls:0,
  rerankTotalMs:0,
  startedAt,
  rejected:0,
  cancelled:0,
  verify: {
    attempts:0,
    completed:0,
    documentsTimeout:0,
    introIntentTimeout:0,
    auditTimeout:0,
    queueTimeout:0,
    bodyTimeout:0,
    clientAbort:0,
    rejected:0,
    byMode: {
      documents: 0,
      intro: 0,
      introIntent: 0,
      "audit:write": 0,
      "audit:wiki": 0,
      "audit:revise": 0,
      other: 0,
    },
    byModeMs: {
      documents: 0,
      intro: 0,
      introIntent: 0,
      "audit:write": 0,
      "audit:wiki": 0,
      "audit:revise": 0,
      other: 0,
    },
    lastTiming:null,
  },
};

async function ensureEmbedSession() {
  if (embedSession) return embedSession;
  if (embedLoading) return embedLoading;
  if (Date.now() < embedRetryAt) throw Error(embedError);
  embedLoading = (async () => {
    embedInfo = resolveLocalModelMeta();
    if (!embedInfo) throw Error("embedding model files not found");
    embedSession = await loadEmbeddingModel(embedInfo, getOrt());
    embedError = "";
    return embedSession;
  })().catch(err => {
    embedError = String(err.message || err);
    embedRetryAt = Date.now() + 30_000;
    throw err;
  }).finally(() => { embedLoading = null; });
  return embedLoading;
}

async function ensureDebouncerSession() {
  if (debouncerSession) return debouncerSession;
  if (debouncerLoading) return debouncerLoading;
  if (Date.now() < debouncerRetryAt) throw Error(debouncerError);
  debouncerLoading = (async () => {
    debouncerInfo = resolveDebouncerModelInfo();
    if (!debouncerInfo) throw new Error("debouncer-small model files not found");
    const ort = getOrt();
    debouncerTokenizer = buildWordPieceTokenizer(path.join(debouncerInfo.dir, "vocab.txt"), { embedding:false });
    debouncerSession = await ort.InferenceSession.create(path.join(debouncerInfo.dir, debouncerInfo.file), {
      intraOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    debouncerError = "";
    return debouncerSession;
  })().catch((err) => {
    debouncerError = String(err?.message || err);
    debouncerRetryAt = Date.now() + 30_000;
    debouncerLoading = null;
    throw err;
  });
  return debouncerLoading;
}

async function runComplete(clean, active) {
  const session = await ensureDebouncerSession();
  if (!active()) return null;
  const ort = getOrt();
  const tail60 = Array.from(clean).slice(-60).join("");
  const ids = debouncerTokenizer(tail60, 64);
  const toTensor = (arr) => new ort.Tensor("int64", BigInt64Array.from(arr, (v) => BigInt(v)), [1, arr.length]);
  const feeds = {
    input_ids: toTensor(ids),
    attention_mask: toTensor(ids.map(() => 1)),
  };
  if (session.inputNames.includes("token_type_ids")) {
    feeds.token_type_ids = toTensor(ids.map(() => 0));
  }
  const out = await session.run(feeds);
  const logits = out.logits?.data || out[Object.keys(out)[0]]?.data;
  if (!logits || logits.length < 2) return null;
  const wait = Number(logits[0]);
  const send = Number(logits[1]);
  const score = 1 / (1 + Math.exp(wait - send));
  return Number.isFinite(score) ? score : null;
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(Object.assign(Error("payload too large"), { status:413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (total > limitBytes) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!body || typeof body !== "object" || Array.isArray(body)) throw Error();
        resolve(body);
      } catch {
        reject(Object.assign(Error("invalid JSON body"), { status:400 }));
      }
    });
    req.on("aborted", () => reject(Error("client aborted")));
    req.on("error", reject);
  });
}

function canWrite(res) {
  return !res.destroyed && !res.closed && !res.writableEnded && !res.headersSent && !res.socket?.destroyed;
}

function sendJson(res, status, data) {
  if (!canWrite(res)) return;
  try {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  } catch {
    // The peer may have gone away between the writeability check and end().
    try { res.destroy(); } catch {}
  }
}

async function availableSocket(sockPath) {
  // A slow worker is still the owner. Only reclaim a refused connection
  // if the inode still matches the socket we probed, never a replacement.
  const previous = fs.lstatSync(sockPath,{throwIfNoEntry:false});
  if (!previous) return true;
  if (!previous.isSocket()) throw Error("ML endpoint is not a socket");
  const stale = await new Promise(resolve => {
    const req = http.request({socketPath:sockPath, path:"/health", method:"GET", timeout:1500},res=>{
      res.resume(); resolve(false);
    });
    req.on("error", err=>resolve(err.code === "ECONNREFUSED" || err.code === "ENOENT"));
    req.on("timeout", ()=>{resolve(false); req.destroy();});
    req.end();
  });
  if (!stale) return false;
  const current = fs.lstatSync(sockPath,{throwIfNoEntry:false});
  if (!current) return true;
  if (!current.isSocket() || current.dev !== previous.dev || current.ino !== previous.ino) return false;
  try { fs.unlinkSync(sockPath); } catch (err) {
    // A competing startup may have removed this same stale socket.
    if (err.code !== "ENOENT") throw err;
  }
  return true;
}

function healthSnapshot() {
  if (embedError && Date.now() >= embedRetryAt) ensureEmbedSession().catch(() => {});
  if (debouncerError && Date.now() >= debouncerRetryAt) ensureDebouncerSession().catch(() => {});
  return {
    ...rerankHealth(), ...verifierHealth(), ok:true, protocol:2, pid:process.pid, startedAt, sockPath:DEFAULT_ML_SOCK,
    embedModel:embedInfo?.name || "", embedDir:embedInfo?.dir || "",
    embedDim:embedSession?.dim || 0, embedModelKey:embedSession?.modelKey || "",
    embedLoaded:Boolean(embedSession), embedAvailable:Boolean(embedInfo), embedError,
    debouncerModel:debouncerInfo?.name || "", debouncerDir:debouncerInfo?.dir || "",
    debouncerLoaded:Boolean(debouncerSession), debouncerAvailable:Boolean(debouncerInfo), debouncerError,
    rssMB:Math.round(process.memoryUsage.rss() / (1024 * 1024) * 10) / 10,
    stats,
  };
}

// Count admitted requests before reading bodies. Each lane permits a single
// inference at a time. Aborted or overdue work is checked before every item.
// /verify separates foreground retrieval (high priority, cap 2) from background
// write/wiki/revise audits (low priority, cap 2) so batch jobs never starve live chat.
export function createMlHandler({ embed = ensureEmbedSession, complete = runComplete, rerank = runRerank, verify = runVerify, health = healthSnapshot } = {}) {
  const verifySched = { running:false, high:[], low:[], fgCount:0, bgCount:0, fgMax:2, bgMax:2 };
  const drainVerify = () => {
    if (verifySched.running) return;
    while (verifySched.high.length || verifySched.low.length) {
      const job = verifySched.high.length ? verifySched.high.shift() : verifySched.low.shift();
      job.cleanupAbort?.();
      if (!job.active()) {
        job.done();
        job.resolve(null);
        continue;
      }
      job.started = true;
      verifySched.running = true;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
        job.done();
        verifySched.running = false;
        drainVerify();
      });
      return;
    }
  };
  const lanes = {
    "/verify": { count:0, max:4, deadline:VERIFY_TIMEOUT_MS, tail:Promise.resolve() },
    "/rerank": { count:0, max:4, deadline:10000, tail:Promise.resolve() },
    "/embed": { count:0, max:12, deadline:5000, tail:Promise.resolve() },
    "/complete": { count:0, max:8, deadline:2500, tail:Promise.resolve() },
  };
  const snapshot = () => ({ ...health(), pendingVerify:lanes["/verify"].count, pendingRerank:lanes["/rerank"].count, pendingEmbed:lanes["/embed"].count, pendingComplete:lanes["/complete"].count });
  return async function handle(req, res) {
    // Do not turn an asynchronous stream error into an uncaught exception.
    res.on("error", () => {});
    req.on("error", () => {});
    const route = (req.url || "/").split("?")[0];
    let lane,inflight,timer,verifyMeta=null,controller=null;
    let deadlineExpired = false, cancellationCounted = false;
    const recordCancellation = (reason) => {
      if (cancellationCounted) return;
      cancellationCounted = true;
      stats.cancelled++;
      if (route === "/verify" && reason && Object.hasOwn(stats.verify, reason)) {
        stats.verify[reason]++;
      }
    };
    const verifyTimeoutReason = (meta) => {
      if (!meta) return "bodyTimeout";
      if (!meta.started) return "queueTimeout";
      if (meta.isAudit) return "auditTimeout";
      if (meta.introIntent) return "introIntentTimeout";
      return "documentsTimeout";
    };
    try {
      if (req.method === "GET" && route === "/health") return sendJson(res, 200, snapshot());
      if (req.method !== "POST" || !Object.hasOwn(lanes, route)) {
        req.resume();
        return sendJson(res, 404, { ok:false, error:"not_found" });
      }
      if (lanes[route].count >= lanes[route].max) {
        stats.rejected++;
        if (route === "/verify") stats.verify.rejected++;
        req.resume();
        return sendJson(res, 503, { ok:false, error:"ML queue full" });
      }
      lane = lanes[route];
      lane.count++;
      const reqStartedAt = Date.now();
      let until = reqStartedAt + lane.deadline;
      const active = () => !req.aborted && canWrite(res) && Date.now() < until;
      controller = new AbortController();
      res.once("close",()=>controller.abort());
      let deadline=new Promise(resolve=>{
        timer=setTimeout(()=>{deadlineExpired=true;controller.abort();resolve(null);},Math.max(0,until-Date.now()));
      });
      const body=await Promise.race([readJsonBody(req),deadline]);
      if (!body || !active()) {
        const isClientGone = req.aborted || !canWrite(res) || (controller.signal.aborted && !deadlineExpired);
        recordCancellation(isClientGone ? "clientAbort" : "bodyTimeout");
        res.setHeader("Connection","close");
        return sendJson(res,503,{ok:false,error:"ML deadline exceeded"});
      }
      const many = Array.isArray(body.texts);
      const texts = many ? body.texts : [body.text];
      const kind = body.kind ?? "passage";
      if (route === "/verify" ? !validVerify(body) : route === "/rerank" ? !validBatch(body) : (many && (route !== "/embed" || body.text !== undefined)) || !texts.length || texts.length > 64 ||
          !texts.every(t => typeof t === "string") || !["query","passage"].includes(kind)) {
        return sendJson(res, 400, { ok:false, error:"invalid ML request" });
      }
      let task;
      if (route === "/verify") {
        let auditMode = "local";
        try { auditMode = String(loadConfig()?.memoryAuditMode || "local").trim().toLowerCase(); } catch {}
        if (auditMode === "cloud") {
          return sendJson(res, 503, { ok: false, error: "verifier disabled in cloud mode" });
        }
        const isAudit = ["write", "wiki", "revise"].includes(body.audit);
        if (isAudit ? verifySched.bgCount >= verifySched.bgMax : verifySched.fgCount >= verifySched.fgMax) {
          stats.rejected++;
          stats.verify.rejected++;
          return sendJson(res, 503, { ok:false, error:"ML queue full" });
        }
        const targetDeadline = verifyTimeoutFor(body);
        if (isAudit) verifySched.bgCount++; else verifySched.fgCount++;
        if (targetDeadline !== lane.deadline) {
          clearTimeout(timer);
          until = Math.max(Date.now() + 1, reqStartedAt + targetDeadline);
          deadline = new Promise(resolve => {
            timer = setTimeout(() => { deadlineExpired = true; controller.abort(); resolve(null); }, Math.max(0, until - Date.now()));
          });
        }
        const queuedAt = Date.now();
        stats.verify.attempts++;
        verifyMeta = {
          isAudit,
          auditKind: isAudit ? String(body.audit) : "",
          introIntent: !isAudit && body.introIntent === true,
          queuedAt,
          startedAt: 0,
          started: false,
        };
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          if (isAudit) verifySched.bgCount--; else verifySched.fgCount--;
          lane.count--;
        };
        task = new Promise((resolve, reject) => {
          const queue = isAudit ? verifySched.low : verifySched.high;
          const job = {
            started: false,
            active,
            run: () => {
              verifyMeta.started = true;
              verifyMeta.startedAt = Date.now();
              return verify(body, active, until, controller.signal);
            },
            done: release,
            resolve,
            reject,
            cleanupAbort: null,
          };
          const onQueuedAbort = () => {
            if (job.started) return;
            const idx = queue.indexOf(job);
            if (idx >= 0) queue.splice(idx, 1);
            job.done();
            job.resolve(null);
          };
          job.cleanupAbort = () => controller.signal.removeEventListener("abort", onQueuedAbort);
          if (controller.signal.aborted) {
            onQueuedAbort();
            return;
          }
          controller.signal.addEventListener("abort", onQueuedAbort, { once: true });
          queue.push(job);
          drainVerify();
        });
        inflight = task.then(()=>{},()=>{});
      } else {
        if ((route === "/embed" || route === "/rerank")) {
          let embedDisabled = false;
          try { embedDisabled = loadConfig()?.memoryEmbeddingSyncEnabled === false; } catch {}
          if (embedDisabled) {
            return sendJson(res, 503, { ok: false, error: "embedding disabled by config" });
          }
        }
        task = lane.tail.then(async () => {
          if (!active()) return null;
          if (route === "/rerank") {
            stats.rerankAttempts++;
            const t0 = Date.now();
            const res = await rerank(body, active);
            stats.rerankTotalMs += Math.max(0, Date.now() - t0);
            if (res?.ok) stats.rerankCalls++;
            return res;
          }
          if (route === "/complete") {
            const text = texts[0].trim();
            const score = text ? await complete(text, active) : null;
            if (score != null) stats.completeCalls++;
            return { ok:true, model:debouncerInfo?.name || "", score };
          }
          const model = await embed();
          const vectors = [];
          for (const text of texts) {
            if (!active()) return null;
            const clean = text.trim();
            const t0 = Date.now();
            const vec = clean ? await model.run(clean, kind) : null;
            if (vec) {
              stats.embedCalls++;
              stats.embedTotalMs += Math.max(0, Date.now() - t0);
            }
            vectors.push(vec ? Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64") : null);
          }
          return {
            ok:true, model:model.meta.name, dim:model.dim, modelKey:model.modelKey,
            ...(many ? { vectors } : { vectorB64:vectors[0] }),
            health:body.includeHealth === true ? snapshot() : undefined,
          };
        });
        inflight=lane.tail=task.then(()=>{},()=>{}).finally(()=>{lane.count--;});
      }
      const result=await Promise.race([task,deadline]);
      if (!active() || !result) {
        const isClientGone = req.aborted || !canWrite(res) || (controller.signal.aborted && !deadlineExpired);
        recordCancellation(isClientGone ? "clientAbort" : verifyTimeoutReason(verifyMeta));
        return sendJson(res, 503, { ok:false, error:"ML deadline exceeded" });
      }
      if (verifyMeta) {
        stats.verify.completed++;
        const finishedAt = Date.now();
        const queueWaitMs = verifyMeta.startedAt ? Math.max(0, verifyMeta.startedAt - verifyMeta.queuedAt) : 0;
        const runMs = verifyMeta.startedAt ? Math.max(0, finishedAt - verifyMeta.startedAt) : 0;
        stats.verify.lastTiming = sanitizeVerifyTiming(result.timing, queueWaitMs, runMs, finishedAt);
        const modeKey = stats.verify.lastTiming.mode ||
          (verifyMeta.auditKind ? `audit:${verifyMeta.auditKind}` : verifyMeta.introIntent ? "introIntent" : "documents");
        if (Object.hasOwn(stats.verify.byMode, modeKey)) {
          stats.verify.byMode[modeKey]++;
          stats.verify.byModeMs[modeKey] += runMs;
        } else {
          stats.verify.byMode.other++;
          stats.verify.byModeMs.other += runMs;
        }
      }
      sendJson(res, 200, result);
    } catch (err) {
      const isClientGone = req.aborted || !canWrite(res) || err?.message === "client aborted" || (controller?.signal?.aborted && !deadlineExpired);
      const isTimeoutAbort = deadlineExpired || err?.name === "TimeoutError" || err?.name === "AbortError" || err?.code === "ABORT_ERR";
      if (isClientGone) {
        recordCancellation("clientAbort");
        return sendJson(res, 503, { ok:false, error:"ML client aborted" });
      }
      if (isTimeoutAbort) {
        recordCancellation(verifyTimeoutReason(verifyMeta));
        return sendJson(res, 503, { ok:false, error:"ML deadline exceeded" });
      }
      sendJson(res, err?.status || 500, { ok:false, error:String(err?.message || err) });
    } finally {
      clearTimeout(timer);
      if (lane && !inflight) lane.count--;
    }
  };
}

async function main() {
  const sockPath = DEFAULT_ML_SOCK;
  if (!await availableSocket(sockPath)) return;
  const server = http.createServer(createMlHandler());
  server.requestTimeout = 95000;
  server.headersTimeout = 8000;
  server.setTimeout(100000, socket => socket.destroy());
  server.maxConnections = 48;

  server.on("error", err => {
    // Another gateway may have won the race to bind while we were starting.
    if (err.code !== "EADDRINUSE") throw err;
  });
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    setImmediate(async()=>{
      // Do NOT pre-warm BGE reranker on startup: v5 on-demand queries do not use it,
      // and /rerank remains lazy-loaded on demand if a legacy caller invokes it.
      // Conditionally skip embed/verifier pre-warm when disabled by v5 cloud/vectorless config.
      let cfg = {};
      try { cfg = loadConfig() || {}; } catch {}
      const warmList = [];
      if (cfg.memoryEmbeddingSyncEnabled !== false) {
        warmList.push(ensureEmbedSession);
      }
      if (cfg.smartDebounceEnabled !== false) warmList.push(ensureDebouncerSession);
      if (String(cfg.memoryAuditMode || "local").trim().toLowerCase() !== "cloud") {
        warmList.push(warmVerifier);
      }
      for (const warm of warmList) {
        if (!server.listening) break;
        await warm().catch(()=>{});
      }
    });
  });

  const cleanup = () => {
    try { server.close(); } catch {}
    // Node removes its own Unix socket when the server closes.
    stopVerifier().catch(()=>{}).finally(()=>process.exit(0));
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error("[hepcat-ml-daemon] fatal:", err?.message || err);
    process.exit(1);
  });
}

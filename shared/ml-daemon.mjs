#!/usr/bin/env node
// Shared local ONNX ML daemon for Hepcat Bot & Hepcat GPT.
// Holds a single in-memory instance of:
//   1. Embedding model (bge-base-zh-v1.5 int8, 768-dim; fallback to bge-small-zh-v1.5)
//   2. Message completeness classifier (debouncer-small, 13MB)
// Serves all gateway & MCP processes over a local Unix Domain Socket so RAM is never duplicated.

import fs from "node:fs";
import { botTempDir } from "./config.mjs";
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
const stats = { embedCalls:0, completeCalls:0, startedAt, rejected:0, cancelled:0 };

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
    ok:true, protocol:2, pid:process.pid, startedAt, sockPath:DEFAULT_ML_SOCK,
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
export function createMlHandler({ embed = ensureEmbedSession, complete = runComplete, health = healthSnapshot } = {}) {
  const lanes = {
    "/embed": { count:0, max:12, deadline:5000, tail:Promise.resolve() },
    "/complete": { count:0, max:8, deadline:2500, tail:Promise.resolve() },
  };
  const snapshot = () => ({ ...health(), pendingEmbed:lanes["/embed"].count, pendingComplete:lanes["/complete"].count });
  return async function handle(req, res) {
    // Do not turn an asynchronous stream error into an uncaught exception.
    res.on("error", () => {});
    req.on("error", () => {});
    const route = (req.url || "/").split("?")[0];
    let lane;
    try {
      if (req.method === "GET" && route === "/health") return sendJson(res, 200, snapshot());
      if (req.method !== "POST" || !Object.hasOwn(lanes, route)) {
        req.resume();
        return sendJson(res, 404, { ok:false, error:"not_found" });
      }
      if (lanes[route].count >= lanes[route].max) {
        stats.rejected++;
        req.resume();
        return sendJson(res, 503, { ok:false, error:"ML queue full" });
      }
      lane = lanes[route];
      lane.count++;
      const until = Date.now() + lane.deadline;
      const active = () => !req.aborted && canWrite(res) && Date.now() < until;
      const body = await readJsonBody(req);
      const many = Array.isArray(body.texts);
      const texts = many ? body.texts : [body.text];
      const kind = body.kind ?? "passage";
      if ((many && (route !== "/embed" || body.text !== undefined)) || !texts.length || texts.length > 64 ||
          !texts.every(t => typeof t === "string") || !["query","passage"].includes(kind)) {
        return sendJson(res, 400, { ok:false, error:"invalid ML request" });
      }
      const task = lane.tail.then(async () => {
        if (!active()) return null;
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
          const vec = clean ? await model.run(clean, kind) : null;
          if (vec) stats.embedCalls++;
          vectors.push(vec ? Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64") : null);
        }
        return {
          ok:true, model:model.meta.name, dim:model.dim, modelKey:model.modelKey,
          ...(many ? { vectors } : { vectorB64:vectors[0] }),
          health:body.includeHealth === true ? snapshot() : undefined,
        };
      });
      lane.tail = task.then(() => {}, () => {});
      const result = await task;
      if (!active() || !result) {
        stats.cancelled++;
        return sendJson(res, 503, { ok:false, error:"ML deadline exceeded" });
      }
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.status || 500, { ok:false, error:String(err?.message || err) });
    } finally {
      if (lane) lane.count--;
    }
  };
}

async function main() {
  const sockPath = DEFAULT_ML_SOCK;
  if (!await availableSocket(sockPath)) return;
  const server = http.createServer(createMlHandler());
  server.requestTimeout = 6000;
  server.headersTimeout = 5000;
  server.setTimeout(7000, socket => socket.destroy());
  server.maxConnections = 48;

  server.on("error", err => {
    // Another gateway may have won the race to bind while we were starting.
    if (err.code !== "EADDRINUSE") throw err;
  });
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    // Pre-warm both lightweight sessions asynchronously so first request is instant
    ensureEmbedSession().catch(() => {});
    ensureDebouncerSession().catch(() => {});
  });

  const cleanup = () => {
    try { server.close(); } catch {}
    // Node removes its own Unix socket when the server closes.
    process.exit(0);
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

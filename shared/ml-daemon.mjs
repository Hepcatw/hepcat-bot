#!/usr/bin/env node
// Shared local ONNX ML daemon for Hepcat Bot & Hepcat GPT.
// Holds a single in-memory instance of:
//   1. Embedding model (bge-base-zh-v1.5 int8, 768-dim; fallback to bge-small-zh-v1.5)
//   2. Message completeness classifier (debouncer-small, 13MB)
// Serves all gateway & MCP processes over a local Unix Domain Socket so RAM is never duplicated.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MODELS_DIR = path.resolve(__dirname, "..", "models");

export const DEFAULT_ML_SOCK = process.env.HEPCAT_ML_SOCK || path.join(os.tmpdir(), "hepcat-ml.sock");
const SHARED_MODELS_ROOT = (process.env.HEPCAT_SHARED_MODELS_DIR || path.join(os.homedir(), ".hepcat-bot", "shared-models")).trim();

function buildWordPieceTokenizer(vocabPath) {
  const vocab = new Map();
  fs.readFileSync(vocabPath, "utf8")
    .split("\n")
    .forEach((w, i) => {
      const t = w.replace(/\r$/, "");
      if (t || i === 0) vocab.set(t, i);
    });
  const cls = vocab.get("[CLS]") ?? 101;
  const sep = vocab.get("[SEP]") ?? 102;
  const unk = vocab.get("[UNK]") ?? 100;

  function clean(s) {
    let out = "";
    for (const ch of String(s ?? "").normalize("NFD")) {
      if (/[\u0300-\u036f]/.test(ch)) continue;
      const c = ch.toLowerCase();
      if (/\s/.test(c)) out += " ";
      else if (/[\u4e00-\u9fff]/.test(c)) out += ` ${c} `;
      else if (/[\p{L}\p{N}]/u.test(c)) out += c;
      else out += ` ${c} `;
    }
    return out.replace(/\s+/g, " ").trim();
  }

  function pieces(tok) {
    if (vocab.has(tok)) return [vocab.get(tok)];
    const out = [];
    let start = 0;
    while (start < tok.length) {
      let end = tok.length;
      let hit = null;
      while (start < end) {
        const piece = (start > 0 ? "##" : "") + tok.slice(start, end);
        if (vocab.has(piece)) {
          hit = vocab.get(piece);
          break;
        }
        end -= 1;
      }
      if (hit == null) return [unk];
      out.push(hit);
      start = end;
    }
    return out;
  }

  return function encode(text, maxLen = 256) {
    const ids = [cls];
    for (const tok of clean(text).split(" ")) {
      if (!tok) continue;
      for (const id of pieces(tok)) {
        ids.push(id);
        if (ids.length >= maxLen - 1) break;
      }
      if (ids.length >= maxLen - 1) break;
    }
    ids.push(sep);
    return ids;
  };
}

function resolveEmbedModelInfo() {
  const candidates = [
    { dir: path.join(SHARED_MODELS_ROOT, "bge-base-zh-v1.5"), file: "model_int8.onnx", name: "bge-base-zh-v1.5-int8", expectedDim: 768 },
    { dir: path.join(SHARED_MODELS_ROOT, "bge-small-zh-v1.5"), file: "model_int8.onnx", name: "bge-small-zh-v1.5-int8", expectedDim: 512 },
    { dir: path.join(os.homedir(), ".hepcat-bot", "data", "models"), file: "model_int8.onnx", name: "bge-local-int8", expectedDim: 512 },
    { dir: PLUGIN_MODELS_DIR, file: "model_int8.onnx", name: "bge-small-zh-v1.5-int8", expectedDim: 512 },
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c.dir, c.file)) && fs.existsSync(path.join(c.dir, "vocab.txt"))) {
      return c;
    }
  }
  return null;
}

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

let embedInfo = resolveEmbedModelInfo();
let embedSession = null;
let embedTokenizer = null;
let embedLoading = null;
let embedDim = embedInfo?.expectedDim || 768;
let embedError = "";

let debouncerInfo = resolveDebouncerModelInfo();
let debouncerSession = null;
let debouncerTokenizer = null;
let debouncerLoading = null;
let debouncerError = "";

let embedQueue = Promise.resolve();
let debouncerQueue = Promise.resolve();
let stats = { embedCalls: 0, completeCalls: 0, startedAt: Date.now() };

async function ensureEmbedSession() {
  if (embedSession) return embedSession;
  if (embedLoading) return embedLoading;
  embedLoading = (async () => {
    embedInfo = resolveEmbedModelInfo();
    if (!embedInfo) throw new Error("embedding model files not found");
    const ort = getOrt();
    embedTokenizer = buildWordPieceTokenizer(path.join(embedInfo.dir, "vocab.txt"));
    embedSession = await ort.InferenceSession.create(path.join(embedInfo.dir, embedInfo.file), {
      intraOpNumThreads: 2,
      graphOptimizationLevel: "all",
    });
    embedError = "";
    return embedSession;
  })().catch((err) => {
    embedError = String(err?.message || err);
    embedLoading = null;
    throw err;
  });
  return embedLoading;
}

async function ensureDebouncerSession() {
  if (debouncerSession) return debouncerSession;
  if (debouncerLoading) return debouncerLoading;
  debouncerLoading = (async () => {
    debouncerInfo = resolveDebouncerModelInfo();
    if (!debouncerInfo) throw new Error("debouncer-small model files not found");
    const ort = getOrt();
    debouncerTokenizer = buildWordPieceTokenizer(path.join(debouncerInfo.dir, "vocab.txt"));
    debouncerSession = await ort.InferenceSession.create(path.join(debouncerInfo.dir, debouncerInfo.file), {
      intraOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    debouncerError = "";
    return debouncerSession;
  })().catch((err) => {
    debouncerError = String(err?.message || err);
    debouncerLoading = null;
    throw err;
  });
  return debouncerLoading;
}

function runEmbedSerialized(text) {
  const task = embedQueue.then(async () => {
    const clean = String(text || "").trim();
    if (!clean) return null;
    const session = await ensureEmbedSession();
    const ort = getOrt();
    const ids = embedTokenizer(clean, 256);
    const toTensor = (arr) => new ort.Tensor("int64", BigInt64Array.from(arr, (v) => BigInt(v)), [1, arr.length]);
    const feeds = {
      input_ids: toTensor(ids),
      attention_mask: toTensor(ids.map(() => 1)),
    };
    if (session.inputNames.includes("token_type_ids")) {
      feeds.token_type_ids = toTensor(ids.map(() => 0));
    }
    const out = await session.run(feeds);
    const first = out[Object.keys(out)[0]];
    const dims = Array.isArray(first.dims) ? first.dims : [];
    embedDim = Number(dims[dims.length - 1]) || embedDim;
    const rawData = first.data;
    const clsLen = Math.min(embedDim, rawData.length);
    const pooled = new Float32Array(embedDim);
    let norm = 0;
    for (let d = 0; d < clsLen; d++) {
      const val = rawData[d];
      pooled[d] = val;
      norm += val * val;
    }
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < clsLen; d++) pooled[d] /= norm;
    stats.embedCalls += 1;
    return pooled;
  });
  embedQueue = task.then(() => {}, () => {});
  return task;
}

function runCompleteSerialized(text) {
  const task = debouncerQueue.then(async () => {
    const clean = String(text || "").trim();
    if (!clean) return null;
    const session = await ensureDebouncerSession();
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
    stats.completeCalls += 1;
    return Number.isFinite(score) ? score : null;
  });
  debouncerQueue = task.then(() => {}, () => {});
  return task;
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function checkExistingDaemon(sockPath) {
  return new Promise((resolve) => {
    if (!fs.existsSync(sockPath)) {
      resolve(false);
      return;
    }
    const req = http.request({ socketPath: sockPath, path: "/health", method: "GET", timeout: 1000 }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          resolve(Boolean(parsed?.ok && parsed?.pid));
        } catch {
          resolve(false);
        }
      });
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.end();
  });
}

async function main() {
  const sockPath = DEFAULT_ML_SOCK;
  const force = process.argv.includes("--force");

  if (!force && await checkExistingDaemon(sockPath)) {
    process.exit(0);
  }
  try { fs.unlinkSync(sockPath); } catch {}

  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || "/").split("?")[0];
      if (req.method === "GET" && urlPath === "/health") {
        const rssMB = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          sockPath,
          embedModel: embedInfo?.name || "",
          embedDir: embedInfo?.dir || "",
          embedDim,
          embedLoaded: Boolean(embedSession),
          embedAvailable: Boolean(embedInfo),
          embedError,
          debouncerModel: debouncerInfo?.name || "",
          debouncerDir: debouncerInfo?.dir || "",
          debouncerLoaded: Boolean(debouncerSession),
          debouncerAvailable: Boolean(debouncerInfo),
          debouncerError,
          rssMB,
          stats,
        });
      }

      if (req.method === "POST" && urlPath === "/embed") {
        const body = await readJsonBody(req);
        if (Array.isArray(body.texts)) {
          const vectors = [];
          for (const t of body.texts.slice(0, 64)) {
            const vec = await runEmbedSerialized(t);
            vectors.push(vec ? Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64") : null);
          }
          return sendJson(res, 200, { ok: true, model: embedInfo?.name || "", dim: embedDim, vectors });
        }
        const vec = await runEmbedSerialized(body.text || "");
        if (!vec) return sendJson(res, 200, { ok: true, model: embedInfo?.name || "", dim: embedDim, vectorB64: null });
        const vectorB64 = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64");
        return sendJson(res, 200, { ok: true, model: embedInfo?.name || "", dim: embedDim, vectorB64 });
      }

      if (req.method === "POST" && urlPath === "/complete") {
        const body = await readJsonBody(req);
        const score = await runCompleteSerialized(body.text || "");
        return sendJson(res, 200, { ok: true, model: debouncerInfo?.name || "", score });
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    }
  });

  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    // Pre-warm both lightweight sessions asynchronously so first request is instant
    ensureEmbedSession().catch(() => {});
    ensureDebouncerSession().catch(() => {});
  });

  const cleanup = () => {
    try { server.close(); } catch {}
    try { fs.unlinkSync(sockPath); } catch {}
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

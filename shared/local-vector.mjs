// Shared local ML daemon client + local ONNX fallback for semantic embeddings
// (bge-base-zh-v1.5 int8 768-dim preferred, fallback bge-small-zh-v1.5 int8 512-dim).
// All Hepcat Bot & Hepcat GPT processes share one single ML daemon process over Unix socket
// so ONNX model weights are loaded only once in RAM.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { getDataDir } from "./config.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MODELS_DIR = path.resolve(__dirname, "..", "models");
const DAEMON_SCRIPT_PATH = path.resolve(__dirname, "ml-daemon.mjs");

export const SHARED_ML_SOCK = process.env.HEPCAT_ML_SOCK || path.join(os.tmpdir(), "hepcat-ml.sock");
const SHARED_MODELS_ROOT = (process.env.HEPCAT_SHARED_MODELS_DIR || path.join(os.homedir(), ".hepcat-bot", "shared-models")).trim();
const USE_SHARED_DAEMON = process.env.HEPCAT_ML_DAEMON !== "0";

let cachedModelMeta = null;
let cachedDim = 768;
let lastDaemonAttemptAt = 0;
let daemonSpawnPromise = null;
let cachedHealth = null;
let cachedHealthAt = 0;

function resolveLocalModelMeta() {
  const candidates = [
    { dir: path.join(SHARED_MODELS_ROOT, "bge-base-zh-v1.5"), name: "bge-base-zh-v1.5-int8", dim: 768 },
    { dir: path.join(SHARED_MODELS_ROOT, "bge-small-zh-v1.5"), name: "bge-small-zh-v1.5-int8", dim: 512 },
    { dir: path.join(getDataDir(), "models"), name: "bge-local-int8", dim: 512 },
    { dir: PLUGIN_MODELS_DIR, name: "bge-small-zh-v1.5-int8", dim: 512 },
  ];
  for (const c of candidates) {
    if (existsSync(path.join(c.dir, "model_int8.onnx")) && existsSync(path.join(c.dir, "vocab.txt"))) {
      return c;
    }
  }
  return null;
}

export function requestSharedMlDaemon(urlPath, payload = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const bodyStr = payload !== null ? JSON.stringify(payload) : null;
    const headers = bodyStr !== null
      ? { "content-type": "application/json", "content-length": Buffer.byteLength(bodyStr) }
      : {};
    const req = http.request(
      {
        socketPath: SHARED_ML_SOCK,
        path: urlPath,
        method: payload !== null ? "POST" : "GET",
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            if (res.statusCode >= 200 && res.statusCode < 300 && parsed.ok !== false) {
              resolve(parsed);
            } else {
              reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
            }
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("ml-daemon timeout"));
    });
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

export async function ensureSharedMlDaemon() {
  if (!USE_SHARED_DAEMON) return false;
  if (existsSync(SHARED_ML_SOCK)) {
    try {
      const h = await requestSharedMlDaemon("/health", null, 800);
      if (h?.ok) {
        cachedHealth = h;
        cachedHealthAt = Date.now();
        if (Number(h.embedDim) > 0) cachedDim = Number(h.embedDim);
        return true;
      }
    } catch {}
  }
  if (daemonSpawnPromise) return daemonSpawnPromise;
  const now = Date.now();
  if (now - lastDaemonAttemptAt < 10_000) return false;
  lastDaemonAttemptAt = now;

  daemonSpawnPromise = (async () => {
    try {
      const script = existsSync(DAEMON_SCRIPT_PATH)
        ? DAEMON_SCRIPT_PATH
        : "/opt/hepcat-bot/shared/ml-daemon.mjs";
      if (!existsSync(script)) return false;
      const child = spawn(process.execPath, [script], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env },
      });
      child.unref();
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 120));
        if (!existsSync(SHARED_ML_SOCK)) continue;
        try {
          const h = await requestSharedMlDaemon("/health", null, 500);
          if (h?.ok) {
            cachedHealth = h;
            cachedHealthAt = Date.now();
            if (Number(h.embedDim) > 0) cachedDim = Number(h.embedDim);
            return true;
          }
        } catch {}
      }
      return false;
    } catch {
      return false;
    } finally {
      daemonSpawnPromise = null;
    }
  })();
  return daemonSpawnPromise;
}

export async function getSharedMlHealth({ refresh = false } = {}) {
  if (!USE_SHARED_DAEMON) return null;
  if (!refresh && cachedHealth && Date.now() - cachedHealthAt < 5000) return cachedHealth;
  try {
    const h = await requestSharedMlDaemon("/health", null, 800);
    if (h?.ok) {
      cachedHealth = h;
      cachedHealthAt = Date.now();
      if (Number(h.embedDim) > 0) cachedDim = Number(h.embedDim);
      return h;
    }
  } catch {}
  return null;
}

// --- In-process fallback (used only when shared daemon is disabled or unreachable) ---
function buildTokenizer(vocabPath) {
  const vocab = new Map();
  readFileSync(vocabPath, "utf8")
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

let cachedTokenizer = null;
let cachedSession = null;
let loadingPromise = null;
let lastError = "";

export function getLocalVectorStatus() {
  const meta = resolveLocalModelMeta();
  cachedModelMeta = meta;
  if (meta?.dim && !cachedHealth?.embedDim) cachedDim = meta.dim;
  if (!meta) {
    return { ready: false, reason: "missing model_int8.onnx or vocab.txt", modelDir: "", modelName: "", dim: 0, sharedDaemon: false };
  }
  try {
    require.resolve("onnxruntime-node");
  } catch (err) {
    return { ready: false, reason: `onnxruntime-node not installed: ${err?.message || err}`, modelDir: meta.dir, modelName: meta.name, dim: cachedDim, sharedDaemon: false };
  }
  if (lastError && !cachedHealth?.ok) {
    return { ready: false, reason: lastError, modelDir: meta.dir, modelName: meta.name, dim: cachedDim, sharedDaemon: false };
  }
  return {
    ready: true,
    reason: "",
    modelDir: cachedHealth?.embedDir || meta.dir,
    modelName: cachedHealth?.embedModel || meta.name,
    dim: Number(cachedHealth?.embedDim) || cachedDim || meta.dim,
    sharedDaemon: Boolean(USE_SHARED_DAEMON && (cachedHealth?.ok || existsSync(SHARED_ML_SOCK))),
    daemonPid: cachedHealth?.pid || 0,
    daemonRssMB: cachedHealth?.rssMB || 0,
  };
}

async function ensureLocalSession() {
  if (cachedSession) return cachedSession;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    const meta = resolveLocalModelMeta();
    if (!meta) {
      lastError = "missing model_int8.onnx or vocab.txt";
      throw new Error(lastError);
    }
    let ort;
    try {
      ort = require("onnxruntime-node");
    } catch (err) {
      lastError = `onnxruntime-node load failed: ${err?.message || err}`;
      throw new Error(lastError);
    }
    if (!cachedTokenizer) {
      cachedTokenizer = buildTokenizer(path.join(meta.dir, "vocab.txt"));
    }
    const session = await ort.InferenceSession.create(path.join(meta.dir, "model_int8.onnx"), {
      intraOpNumThreads: 2,
      graphOptimizationLevel: "all",
    });
    session._ort = ort;
    cachedSession = session;
    lastError = "";
    return session;
  })().catch((err) => {
    loadingPromise = null;
    throw err;
  });
  return loadingPromise;
}

export async function embedLocalText(text) {
  const clean = String(text || "").trim();
  if (!clean) return null;

  if (USE_SHARED_DAEMON) {
    try {
      if (!existsSync(SHARED_ML_SOCK)) {
        await ensureSharedMlDaemon();
      }
      if (existsSync(SHARED_ML_SOCK)) {
        const resp = await requestSharedMlDaemon("/embed", { text: clean }, 5000);
        if (resp?.vectorB64) {
          if (Number(resp.dim) > 0) cachedDim = Number(resp.dim);
          const buf = Buffer.from(resp.vectorB64, "base64");
          return bufferToFloat32(buf);
        }
        return null;
      }
    } catch {
      // Try spawning once if socket was stale, otherwise fall back to local session
      const started = await ensureSharedMlDaemon();
      if (started) {
        try {
          const resp = await requestSharedMlDaemon("/embed", { text: clean }, 5000);
          if (resp?.vectorB64) {
            if (Number(resp.dim) > 0) cachedDim = Number(resp.dim);
            const buf = Buffer.from(resp.vectorB64, "base64");
            return bufferToFloat32(buf);
          }
          return null;
        } catch {}
      }
    }
  }

  const session = await ensureLocalSession();
  const ort = session._ort;
  const ids = cachedTokenizer(clean);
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
  cachedDim = Number(dims[dims.length - 1]) || cachedDim;

  const rawData = first.data;
  const clsLen = Math.min(cachedDim, rawData.length);
  const pooled = new Float32Array(cachedDim);
  let norm = 0;
  for (let d = 0; d < clsLen; d++) {
    const val = rawData[d];
    pooled[d] = val;
    norm += val * val;
  }
  norm = Math.sqrt(norm) || 1;
  for (let d = 0; d < clsLen; d++) pooled[d] /= norm;
  return pooled;
}

export function float32ToBuffer(vec) {
  if (!vec) return null;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function bufferToFloat32(buf) {
  if (!buf || buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteOffset % 4 === 0) {
    return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
  }
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

// Local CPU ONNX semantic embedding (bge-small-zh-v1.5 int8, 0 token, 0 API cost).
// Gracefully degrades to keyword FTS5 search if onnxruntime-node or model files are unavailable.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDataDir } from "./config.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MODELS_DIR = path.resolve(__dirname, "..", "models");

function resolveModelDir() {
  const candidates = [
    path.join(getDataDir(), "models"),
    PLUGIN_MODELS_DIR,
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "model_int8.onnx")) && existsSync(path.join(dir, "vocab.txt"))) {
      return dir;
    }
  }
  return null;
}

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
let cachedDim = 512;

export function getLocalVectorStatus() {
  const modelDir = resolveModelDir();
  if (!modelDir) {
    return { ready: false, reason: "missing model_int8.onnx or vocab.txt in data/models", modelDir: "" };
  }
  try {
    require.resolve("onnxruntime-node");
  } catch (err) {
    return { ready: false, reason: `onnxruntime-node not installed: ${err?.message || err}`, modelDir };
  }
  if (lastError) {
    return { ready: false, reason: lastError, modelDir };
  }
  return { ready: true, reason: "", modelDir, dim: cachedDim };
}

async function ensureSession() {
  if (cachedSession) return cachedSession;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    const modelDir = resolveModelDir();
    if (!modelDir) {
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
      cachedTokenizer = buildTokenizer(path.join(modelDir, "vocab.txt"));
    }
    const session = await ort.InferenceSession.create(path.join(modelDir, "model_int8.onnx"), {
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
  const session = await ensureSession();
  const ort = session._ort;
  const ids = cachedTokenizer(clean);
  const toTensor = (arr) => new ort.Tensor("int64", BigInt64Array.from(arr, (v) => BigInt(v)), [1, arr.length]);
  const out = await session.run({
    input_ids: toTensor(ids),
    attention_mask: toTensor(ids.map(() => 1)),
    token_type_ids: toTensor(ids.map(() => 0)),
  });
  const first = out[Object.keys(out)[0]];
  const dims = Array.isArray(first.dims) ? first.dims : [];
  cachedDim = Number(dims[dims.length - 1]) || 512;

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

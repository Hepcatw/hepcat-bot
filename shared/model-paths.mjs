// One search order for both the embedding client and the shared process.
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataDirPath } from "./config.mjs";

export const pluginModelsDir = fileURLToPath(new URL("../models/", import.meta.url));
export const sharedModelsRoot = (process.env.HEPCAT_SHARED_MODELS_DIR || path.join(os.homedir(), ".hepcat-bot", "shared-models")).trim();

export function resolveLocalModelMeta() {
  const candidates = [
    { dir: path.join(sharedModelsRoot, "bge-base-zh-v1.5"), name: "bge-base-zh-v1.5-int8", dim: 768 },
    { dir: path.join(sharedModelsRoot, "bge-small-zh-v1.5"), name: "bge-small-zh-v1.5-int8", dim: 512 },
    { dir: path.join(dataDirPath(), "models"), name: "bge-local-int8", dim: 512 },
    { dir: path.resolve(pluginModelsDir), name: "bge-small-zh-v1.5-int8", dim: 512 },
  ];
  return candidates.find(c => fs.existsSync(path.join(c.dir, "model_int8.onnx"))
    && fs.existsSync(path.join(c.dir, "vocab.txt"))) || null;
}

// Keep the classifier on its original vocabulary rules. Embeddings have a
// versioned tokenizer so previously stored rows can be upgraded gradually.
export function buildWordPieceTokenizer(vocabPath, { embedding = true } = {}) {
  const vocab = new Map();
  fs.readFileSync(vocabPath, "utf8").split(/\r?\n/).forEach((w, i) => {
    if (w || i === 0) vocab.set(w, i);
  });
  const cls = vocab.get("[CLS]") ?? 101;
  const sep = vocab.get("[SEP]") ?? 102;
  const unk = vocab.get("[UNK]") ?? 100;
  const splitCJK = embedding
    ? /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc]/u
    : /[\u4e00-\u9fff]/;

  function sliceCodePoints(str, maxPoints) {
    const s = String(str ?? "");
    if (s.length <= maxPoints) return s;
    let count = 0;
    let i = 0;
    while (i < s.length && count < maxPoints) {
      const cp = s.codePointAt(i);
      i += cp > 0xffff ? 2 : 1;
      count += 1;
    }
    return s.slice(0, i);
  }

  function clean(s) {
    let text = sliceCodePoints(s, 8192);
    if (embedding) text = text.normalize("NFKC");
    text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    // Recompose voiced kana after removing Latin accents.
    if (embedding) text = text.normalize("NFC");
    let out = "";
    for (const ch of text) {
      const c = ch.toLowerCase();
      if (/\s/.test(c)) out += " ";
      else if (splitCJK.test(c) || !/[\p{L}\p{N}]/u.test(c)) out += " " + c + " ";
      else out += c;
    }
    return out.trim().split(/\s+/);
  }

  function pieces(tok) {
    if (vocab.has(tok)) return [vocab.get(tok)];
    const chars = Array.from(tok);
    if (chars.length > 100) return [unk];
    const out = [];
    for (let start = 0; start < chars.length;) {
      let end = chars.length;
      while (end > start) {
        const id = vocab.get((start ? "##" : "") + chars.slice(start, end).join(""));
        if (id != null) {
          out.push(id);
          break;
        }
        end -= 1;
      }
      if (end === start) return [unk];
      start = end;
    }
    return out;
  }

  return function encode(text, maxLen = 256) {
    const ids = [cls];
    for (const tok of clean(text)) {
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

export function validEmbeddingDim(dim) {
  return Number.isInteger(dim) && dim > 0 && dim <= 4096;
}

export function validEmbeddingKey(key, dim) {
  return validEmbeddingDim(dim) && typeof key === "string" && key.startsWith("wp2:" + dim + ":")
    && /^wp2:\d{1,4}:[a-f0-9]{64}$/.test(key);
}

function fileStamp(filename) {
  const s = fs.statSync(filename, { bigint: true });
  if (!s.isFile() || !s.size) throw new Error("empty model or vocab");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

// Hash the bytes once per model load, without materializing a second copy
// of the weights. File paths and machine-specific mtimes are not identities.
export async function loadEmbeddingModel(meta, ort) {
  if (!meta) throw new Error("embedding model files not found");
  const files = ["model_int8.onnx", "vocab.txt"].map(f => path.join(meta.dir, f));
  const before = files.map(fileStamp);
  const prefix = /^bge-(?:(?:base|small)-zh-v1\.5|local)-int8$/.test(meta.name)
    ? "为这个句子生成表示以用于检索相关文章：" : "";
  const hash = createHash("sha256").update(JSON.stringify(["wp2", "cls-l2", 256, prefix]));
  for (const file of files) {
    const h = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) h.update(chunk);
    hash.update(h.digest());
  }
  const tokenize = buildWordPieceTokenizer(files[1]);
  const session = await ort.InferenceSession.create(files[0], {
    intraOpNumThreads: 2, graphOptimizationLevel: "all",
  });
  let dim = 0;
  async function run(text, kind = "passage") {
    const ids = tokenize((kind === "query" ? prefix : "") + text);
    const tensor = values => new ort.Tensor("int64", BigInt64Array.from(values, BigInt), [1, ids.length]);
    const feeds = { input_ids: tensor(ids), attention_mask: tensor(ids.map(() => 1)) };
    if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = tensor(ids.map(() => 0));
    const out = await session.run(feeds);
    const first = out[Object.keys(out)[0]];
    const n = first?.dims?.at(-1);
    if (!validEmbeddingDim(n) || (dim && dim !== n) || !(first?.data?.length >= n)) {
      throw new Error("embedding output dimensions changed or invalid");
    }
    const vec = new Float32Array(n);
    let norm = 0;
    for (let i = 0; i < n; i++) {
      vec[i] = first.data[i];
      norm += vec[i] ** 2;
    }
    if (!Number.isFinite(norm) || !norm) throw new Error("invalid embedding values");
    norm = Math.sqrt(norm);
    for (let i = 0; i < n; i++) vec[i] /= norm;
    return vec;
  }
  try {
    // Some custom exports have symbolic output metadata. Measure the actual
    // last dimension before allowing /health to advertise a usable model.
    dim = (await run("。")).length;
    if (files.some((file, i) => before[i] !== fileStamp(file))) throw new Error("model changed during loading");
    const modelKey = "wp2:" + dim + ":" + hash.digest("hex");
    return { meta, dim, modelKey, run };
  } catch (err) {
    await session.release?.();
    throw err;
  }
}

// Shared mode is exclusive. Fail closed to lexical recall on service failure.
// Only HEPCAT_ML_DAEMON=0 opts a process into loading its own ONNX session.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { botTempDir, loadConfig } from "./config.mjs";
import { resolveLocalModelMeta, loadEmbeddingModel, validEmbeddingDim, validEmbeddingKey } from "./model-paths.mjs";

const require = createRequire(import.meta.url);
const DAEMON_SCRIPT_PATH = fileURLToPath(new URL("./ml-daemon.mjs", import.meta.url));
export const SHARED_ML_SOCK = process.env.HEPCAT_ML_SOCK || path.join(botTempDir(), "hepcat-ml.sock");
const USE_SHARED_DAEMON = process.env.HEPCAT_ML_DAEMON !== "0";

const HEALTH_TTL_MS = 5000;
const EMBED_LOADING_TTL_MS = 250;
let cachedHealth = null;
let cachedHealthAt = 0;
let checkingHealth = null;
let lastHealthError = "";
let lastDaemonAttemptAt = -Infinity;
let daemonSpawnPromise = null;
let retryAfter = 0;

// The daemon can answer /health before its model finishes loading. Only this
// transient response gets a short, demand-driven refresh. All callers still
// share checkingHealth, and a successful /embed can make us ready sooner.
function loadingEmbedding(h) {
  return h?.embedAvailable === true && h.embedLoaded === false && !h.embedError;
}

function healthTtl() {
  return loadingEmbedding(cachedHealth) ? EMBED_LOADING_TTL_MS : HEALTH_TTL_MS;
}

function freshHealth() {
  const age = Date.now() - cachedHealthAt;
  return USE_SHARED_DAEMON && age >= 0 && age < healthTtl() ? cachedHealth : null;
}

export function requestSharedMlDaemon(urlPath, payload = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const body = payload !== null ? JSON.stringify(payload) : null;
    if (body && Buffer.byteLength(body) > 256 * 1024) throw Error("ML request too large");
    const headers = body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {};
    let req, timer, done = false;
    function finish(err, data) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(data);
    }
    function stop(err) {
      if (done) return;
      finish(err);
      req?.destroy?.();
    }
    const timeout = () => stop(Object.assign(Error("ML daemon timeout"), { code:"ETIMEDOUT" }));
    req = http.request({
      socketPath: SHARED_ML_SOCK, path: urlPath, method: body ? "POST" : "GET", headers, timeout: timeoutMs,
    }, res => {
      const chunks = [];
      let total = 0;
      res.on("error", stop);
      res.on("aborted", () => stop(Error("ML response aborted")));
      res.on("close", () => stop(Error("ML response closed early")));
      res.on("data", chunk => {
        if (done) return;
        total += chunk.length;
        if (total > 2 * 1024 * 1024) return stop(Error("ML response too large"));
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (done) return;
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode < 200 || res.statusCode >= 300 || data?.ok !== true) {
            throw Error(data?.error || "ML HTTP " + res.statusCode);
          }
          finish(null, data);
        } catch (err) { finish(err); }
      });
    });
    req.on("error", finish);
    req.on("timeout", timeout);
    timer = setTimeout(timeout, timeoutMs);
    try {
      if (body) req.write(body);
      req.end();
    } catch (err) { stop(err); }
  });
}

function cacheDaemonHealth(health, errorCode = "") {
  cachedHealth = health;
  cachedHealthAt = Date.now();
  lastHealthError = errorCode;
  return health;
}

export async function getSharedMlHealth({ refresh = false } = {}) {
  if (!USE_SHARED_DAEMON) return null;
  if (!refresh && freshHealth()) return cachedHealth;
  if (checkingHealth) return checkingHealth;
  const prior = cachedHealth;
  checkingHealth = requestSharedMlDaemon("/health", null, 800)
    .then(h => cachedHealth === prior ? cacheDaemonHealth(h) : freshHealth(),
      err => cachedHealth === prior ? cacheDaemonHealth(null, err.code || "failed") : freshHealth())
    .finally(() => { checkingHealth = null; });
  return checkingHealth;
}

export async function ensureSharedMlDaemon() {
  if (!USE_SHARED_DAEMON) return false;
  if (daemonSpawnPromise) return daemonSpawnPromise;
  daemonSpawnPromise = (async () => {
    if (existsSync(SHARED_ML_SOCK)) {
      if (await getSharedMlHealth({ refresh: true })) return true;
      // A timeout, busy response or malformed packet does not mean that
      // the listening worker has exited.
      if (!["ENOENT","ECONNREFUSED"].includes(lastHealthError)) return false;
    }
    cacheDaemonHealth(null);
    const now = Date.now();
    if (now - lastDaemonAttemptAt < 10_000 || !existsSync(DAEMON_SCRIPT_PATH)) return false;
    lastDaemonAttemptAt = now;
    let failed = false;
    const child = spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
      detached: true, stdio: "ignore", env: { ...process.env },
    });
    child.on("error", () => { failed = true; });
    child.unref();
    for (let i = 0; i < 25 && !failed; i++) {
      await new Promise(resolve => setTimeout(resolve, 120));
      if (existsSync(SHARED_ML_SOCK) && await getSharedMlHealth({ refresh:true })) return true;
      if (lastHealthError && !["ENOENT","ECONNREFUSED"].includes(lastHealthError)) break;
    }
    return false;
  })().catch(() => false).finally(() => { daemonSpawnPromise = null; });
  return daemonSpawnPromise;
}

let localModel = null;
let localLoading = null;
let localError = "";

async function ensureLocalSession() {
  if (USE_SHARED_DAEMON) throw Error("in-process ONNX disabled in shared mode");
  if (localModel) return localModel;
  if (!localLoading) {
    localLoading = Promise.resolve().then(() => {
      const meta = resolveLocalModelMeta();
      if (!meta) throw Error("missing model_int8.onnx or vocab.txt");
      return loadEmbeddingModel(meta, require("onnxruntime-node"));
    }).then(model => {
      localError = "";
      return localModel = model;
    }).catch(err => {
      localError = String(err.message || err);
      retryAfter = Date.now() + 30_000;
      throw err;
    }).finally(() => { localLoading = null; });
  }
  return localLoading;
}

function unavailable(reason, pending = false) {
  return { ready:false, reason, pending, sharedDaemon:false, daemonPid:0, daemonRssMB:0,
    modelDir:"", modelName:"", modelKey:"", dim:0 };
}

function isEmbeddingDisabledByConfig() {
  try { return loadConfig()?.memoryEmbeddingSyncEnabled === false; } catch { return false; }
}

export function getLocalVectorStatus() {
  if (isEmbeddingDisabledByConfig()) return unavailable("embedding disabled by config");
  if (Date.now() < retryAfter) return unavailable(localError || "ML temporarily unavailable");
  if (USE_SHARED_DAEMON) {
    const h = freshHealth();
    const age = Date.now() - cachedHealthAt;
    if (!h && lastHealthError && !["ENOENT","ECONNREFUSED"].includes(lastHealthError) && age >= 0 && age < 2000) {
      return unavailable("shared ML health check failed");
    }
    if (!h) {
      if (existsSync(SHARED_ML_SOCK) && (!cachedHealthAt || age < 0 || age >= healthTtl())) {
        void getSharedMlHealth();
      }
      return unavailable("checking shared ML service", true);
    }
    if (!h.embedAvailable || h.embedError) return unavailable(h.embedError || "embedding unavailable");
    if (h.embedLoaded === false || !validEmbeddingDim(h.embedDim)) {
      return unavailable("embedding not loaded", loadingEmbedding(h));
    }
    const key = h.protocol === 2 && h.embedLoaded === true && Number.isInteger(h.pid) && h.pid > 0
      && validEmbeddingKey(h.embedModelKey, h.embedDim) ? h.embedModelKey : "";
    return {
      ready: Boolean(key), reason:key ? "" : "unversioned ML daemon", sharedDaemon:true, daemonPid:h.pid,
      daemonRssMB:h.rssMB, modelDir:h.embedDir, modelName:h.embedModel, modelKey:key, dim:h.embedDim,
    };
  }
  if (!localModel) {
    if (!resolveLocalModelMeta()) return unavailable("missing model_int8.onnx or vocab.txt");
    return unavailable("local embedding not loaded", true);
  }
  return { ready:true, reason:"", modelDir:localModel.meta.dir, modelName:localModel.meta.name,
    dim:localModel.dim, modelKey:localModel.modelKey, sharedDaemon:false, daemonPid:0, daemonRssMB:0 };
}

export async function getReadyVectorStatus() {
  const status = getLocalVectorStatus();
  if (!status.pending) return status;
  if (USE_SHARED_DAEMON) {
    if (!existsSync(SHARED_ML_SOCK)) await ensureSharedMlDaemon();
    else if (!await getSharedMlHealth() && ["ENOENT","ECONNREFUSED"].includes(lastHealthError)) {
      await ensureSharedMlDaemon();
    }
  } else {
    try { await ensureLocalSession(); } catch {}
  }
  return getLocalVectorStatus();
}

function tagVector(vec, modelKey) {
  Object.defineProperty(vec, "modelKey", { value:modelKey });
  return vec;
}

function decodeVector(encoded, dim, key) {
  if (typeof encoded !== "string" || encoded.length !== Math.ceil(dim * 4 / 3) * 4) throw Error("invalid ML bytes");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length !== dim * 4 || bytes.toString("base64") !== encoded) throw Error("invalid ML vector length");
  const vec = bufferToFloat32(bytes);
  let norm = 0;
  for (const x of vec) norm += x * x;
  if (!Number.isFinite(norm) || (key && Math.abs(norm - 1) > 0.001)) throw Error("invalid ML vector norm");
  return tagVector(vec, key);
}

async function embedOnDaemon(batch, kind) {
  if (!existsSync(SHARED_ML_SOCK) && !await ensureSharedMlDaemon()) throw Error("ML unavailable");
  const payload = batch.length === 1 ? { text:batch[0].text } : { texts:batch.map(item => item.text) };
  let reply;
  try {
    reply = await requestSharedMlDaemon("/embed", { ...payload, kind, includeHealth:true }, 5200);
  } catch (err) {
    if (["ENOENT", "ECONNREFUSED"].includes(err?.code)) {
      cacheDaemonHealth(null, err.code);
      if (await ensureSharedMlDaemon()) {
        reply = await requestSharedMlDaemon("/embed", { ...payload, kind, includeHealth:true }, 5200);
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }
  const { dim, model, modelKey:key = "", health:h } = reply;
  const vectors = batch.length === 1 ? [reply.vectorB64] : reply.vectors;
  if (!validEmbeddingDim(dim) || !Array.isArray(vectors) || vectors.length !== batch.length
      || (key !== "" && !validEmbeddingKey(key, dim))) throw Error("invalid ML response");
  if (h) {
    if (h.ok !== true || !h.embedAvailable || h.embedError || h.embedLoaded === false ||
        (key && (h.protocol !== 2 || h.embedLoaded !== true || !Number.isInteger(h.pid) || h.pid <= 0)) ||
        (!key && h.protocol === 2) ||
        h.embedDim !== dim || h.embedModel !== model || (h.embedModelKey ?? "") !== key) {
      throw Error("inconsistent ML identity");
    }
  } else if (key) throw Error("missing ML health metadata");
  const result = vectors.map(v => decodeVector(v, dim, key));
  if (h) cacheDaemonHealth(h);
  else if (!freshHealth() || cachedHealth.embedModel !== model || cachedHealth.embedDim !== dim || cachedHealth.embedModelKey) {
    // Old workers had no per-batch health or identity. Never assign the
    // refreshed worker's key to an earlier unversioned response.
    await getSharedMlHealth({ refresh:true });
  }
  return result;
}

// Coalesce same-turn inserts into small batches. The database retains
// unscheduled rows for its existing backfill pass, including on overload.
const pending = [];
let draining = false;
const MAX_PENDING = 64;
const BATCH_SIZE = 8;

async function drain() {
  try {
    while (pending.length) {
      const kind = pending[0].kind;
      const batch = [];
      while (pending[0]?.kind === kind && batch.length < BATCH_SIZE) {
        const item = pending.shift();
        if (Date.now() - item.queuedAt > 5000) item.resolve(null);
        else batch.push(item);
      }
      if (!batch.length) continue;
      try {
        let vectors;
        if (USE_SHARED_DAEMON) vectors = await embedOnDaemon(batch, kind);
        else {
          const model = await ensureLocalSession();
          vectors = [];
          for (const item of batch) vectors.push(tagVector(await model.run(item.text, kind), model.modelKey));
        }
        batch.forEach((item, i) => item.resolve(vectors[i]));
      } catch (err) {
        const daemonUnavailable = !USE_SHARED_DAEMON
          || err?.message === "ML unavailable"
          || ["ENOENT", "ECONNREFUSED", "ETIMEDOUT"].includes(err?.code);
        if (USE_SHARED_DAEMON) cacheDaemonHealth(null, err?.code || "failed");
        if (daemonUnavailable) {
          retryAfter = Math.max(retryAfter, Date.now() + 2000);
          for (const item of [...batch, ...pending.splice(0)]) item.resolve(null);
        } else {
          for (const item of batch) item.resolve(null);
        }
      }
    }
  } finally { draining = false; }
}

export async function embedLocalText(text, { kind = "passage" } = {}) {
  if (isEmbeddingDisabledByConfig()) return null;
  const clean = String(text || "").trim().slice(0, 4096);
  if (!clean || Date.now() < retryAfter) return null;
  if (pending.length >= MAX_PENDING) {
    // Preserve an interactive query slot under a flood of background writes.
    if (kind !== "query" || pending.at(-1)?.kind !== "passage") return null;
    pending.pop().resolve(null);
  }
  return new Promise(resolve => {
    const item = { text:clean, kind:kind === "query" ? "query" : "passage", queuedAt:Date.now(), resolve };
    if (item.kind === "query") pending.unshift(item);
    else pending.push(item);
    if (!draining) {
      draining = true;
      queueMicrotask(drain);
    }
  });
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
  // Chime responses can outlive a daemon restart. A database vector has
  // already passed the SQL model filter and may arrive without a JS tag.
  if (a.modelKey === "" || b.modelKey === "" || (a.modelKey && b.modelKey && a.modelKey !== b.modelKey)) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return Number.isFinite(dot) ? dot : 0;
}

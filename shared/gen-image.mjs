#!/usr/bin/env node
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { checkTargetAllowed } from "./outbound.mjs";
import { loadConfig, resolveOneBotConnection } from "./config.mjs";
import { getMediaDir } from "./media.mjs";
import { getDrawStartStickerPath } from "./stickers.mjs";

const execFileAsync = promisify(execFile);
dns.setDefaultResultOrder("ipv4first");

const CONFIG_PATH = "/root/.hepcat-bot/data/image-gen.json";
export const DRAW_LOG_PATH = process.env.HEPCAT_DRAW_LOG || (process.platform === "win32" ? path.join(os.tmpdir(), "hepcat-draw.log") : "/tmp/hepcat-draw.log");
const MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CHAT_REF_IMAGES = 2;
const MAX_TOTAL_REF_IMAGES = 3;
const DRAW_PREFIX_RE = /^(ref\+img|img\+ref|both|ref|img)\|/i;
const BASE_IMAGE_HINT = "BASE IMAGE TO EDIT (CHAT 1). Use this image as the primary source for the edit.";
const EXTRA_CHAT_HINT = "ADDITIONAL CHAT REFERENCE (CHAT 2). Use only for details requested by the task. Do not blend its expression or composition into the base image by default.";
const CHARACTER_IDENTITY_HINT = "CHARACTER IDENTITY REFERENCE ONLY. Use the character's distinctive facial identity, hair color, hairstyle, cat ears, eye color and signature features. Do not copy the reference expression, gaze, pose, outfit, background or rendering style unless explicitly requested.";
const EXTRA_REF_HINT = "ADDITIONAL REFERENCE. Use only for details relevant to the requested edit.";
const DUAL_REF_EDIT_RULES = "Follow the requested edit. Unless explicitly requested otherwise, preserve the base image's composition, framing, background, clothing, visual style and text. When replacing an existing subject, transfer the character's identity while precisely matching the original subject's facial expression, emotional intensity, eyebrow angles, eyelid openness, gaze direction, mouth shape, head angle and body pose. Retain exaggerated or asymmetric expressions, including meme distortions. When adding a new character, preserve the existing scene. If the task explicitly assigns different roles to the chat images, follow those assignments.";

export function parseDrawSpec(rawSpec) {
  const trimmed = String(rawSpec || "").trim();
  const m = trimmed.match(DRAW_PREFIX_RE);
  const mode = m ? m[1].toLowerCase() : "";
  const useRef = mode === "ref" || mode === "ref+img" || mode === "img+ref" || mode === "both";
  const useImg = mode === "img" || mode === "ref+img" || mode === "img+ref" || mode === "both";
  const prompt = m ? trimmed.slice(m[0].length).trim() : trimmed;
  const check = prompt.replace(/[\s.…·\-_,，。!?！？]+/g, "");
  const isPlaceholder = !check || check.length < 2 || /^(英文画面描述|画面描述|描述|prompt|desc)$/i.test(check);
  return { useRef, useImg, prompt: isPlaceholder ? "" : prompt, isPlaceholder };
}

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return "";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  const hdr6 = buf.subarray(0, 6).toString("ascii");
  if (hdr6 === "GIF87a" || hdr6 === "GIF89a") return "image/gif";
  return "";
}

function readMagicHeader(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
  try {
    const head = Buffer.alloc(16);
    const n = fs.readSync(fd, head, 0, 16, 0);
    return head.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function isSafeChatRefImage(filePath, mediaRootDir = "", maxBytes = MAX_REF_IMAGE_BYTES) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  try {
    const rootDir = fs.realpathSync(mediaRootDir || getMediaDir());
    const lst = fs.lstatSync(raw);
    if (!lst.isFile() || lst.isSymbolicLink()) return "";
    const real = fs.realpathSync(raw);
    const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
    if (!real.startsWith(prefix)) return "";
    if (lst.size <= 0 || lst.size > maxBytes) return "";
    const mime = detectImageMime(readMagicHeader(real));
    return mime ? real : "";
  } catch {
    return "";
  }
}

export async function loadInlineRefImage(refPath, { maxBytes = MAX_REF_IMAGE_BYTES, ffmpegRunner = null } = {}) {
  const raw = String(refPath || "").trim();
  if (!raw) return null;
  let buf;
  try {
    const st = fs.statSync(raw);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    buf = fs.readFileSync(raw);
  } catch {
    return null;
  }
  const mime = detectImageMime(buf);
  if (!mime) return null;
  if (mime === "image/gif") {
    const tmpPng = path.join(os.tmpdir(), `hepcat-gifref-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.png`);
    try {
      const run = ffmpegRunner || ((args) => execFileAsync("ffmpeg", args, { timeout: 8000, windowsHide: true }));
      await run(["-y", "-protocol_whitelist", "file,pipe", "-i", raw, "-frames:v", "1", tmpPng]);
      const st = fs.statSync(tmpPng);
      if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
      const pngBuf = fs.readFileSync(tmpPng);
      if (detectImageMime(pngBuf) !== "image/png") return null;
      return { inlineData: { mimeType: "image/png", data: pngBuf.toString("base64") } };
    } catch {
      return null;
    } finally {
      try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng); } catch {}
    }
  }
  return { inlineData: { mimeType: mime, data: buf.toString("base64") } };
}

export async function buildGenerateImageParts(prompt, opts = {}) {
  const seen = new Set();
  const dedupKey = (p) => {
    try { return fs.realpathSync(p); } catch { return path.resolve(String(p || "")); }
  };
  const loaderOpts = { maxBytes: opts.maxRefBytes || MAX_REF_IMAGE_BYTES, ffmpegRunner: opts.ffmpegRunner || null };

  let selfPart = null;
  if (opts.selfRefImage && fs.existsSync(opts.selfRefImage)) {
    selfPart = await loadInlineRefImage(opts.selfRefImage, loaderOpts);
    if (selfPart) seen.add(dedupKey(opts.selfRefImage));
  }

  const chatParts = [];
  if (Array.isArray(opts.chatRefImages)) {
    for (const r of opts.chatRefImages) {
      if (chatParts.length >= MAX_CHAT_REF_IMAGES) break;
      if (!r || !fs.existsSync(r)) continue;
      const key = dedupKey(r);
      if (seen.has(key)) continue;
      const part = await loadInlineRefImage(r, loaderOpts);
      if (part) {
        seen.add(key);
        chatParts.push(part);
      }
    }
  }

  const legacyParts = [];
  const legacyList = [];
  if (Array.isArray(opts.refImages)) legacyList.push(...opts.refImages);
  if (opts.refImage) legacyList.push(opts.refImage);
  const totalSoFar = () => (selfPart ? 1 : 0) + chatParts.length + legacyParts.length;
  for (const r of legacyList) {
    if (totalSoFar() >= MAX_TOTAL_REF_IMAGES) break;
    if (!r || !fs.existsSync(r)) continue;
    const key = dedupKey(r);
    if (seen.has(key)) continue;
    const part = await loadInlineRefImage(r, loaderOpts);
    if (part) {
      seen.add(key);
      legacyParts.push(part);
    }
  }

  const reqParts = [];
  if (selfPart && chatParts.length > 0) {
    reqParts.push({ text: BASE_IMAGE_HINT });
    reqParts.push(chatParts[0]);
    for (const part of chatParts.slice(1)) {
      reqParts.push({ text: EXTRA_CHAT_HINT });
      reqParts.push(part);
    }
    reqParts.push({ text: CHARACTER_IDENTITY_HINT });
    reqParts.push(selfPart);
    for (const part of legacyParts) {
      reqParts.push({ text: EXTRA_REF_HINT });
      reqParts.push(part);
    }
    reqParts.push({ text: `EDIT TASK:\n${String(prompt)}\n\n${DUAL_REF_EDIT_RULES}` });
  } else {
    if (selfPart) reqParts.push(selfPart);
    reqParts.push(...chatParts);
    reqParts.push(...legacyParts);
    reqParts.push({ text: String(prompt) });
  }
  return reqParts;
}

export function loadImageGenConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Image gen config not found: ${CONFIG_PATH}`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

export async function generateImage(prompt, opts = {}) {
  const cfg = (opts.apiKey && opts.project) ? {} : loadImageGenConfig();
  const project = opts.project || cfg.project;
  const location = opts.location || cfg.location || "global";
  const model = opts.model || cfg.model || "gemini-2.5-flash-image";
  const apiKey = opts.apiKey || cfg.apiKey;
  if (!apiKey || !project) {
    throw new Error("Missing apiKey or project in image-gen.json");
  }

  const host = location === "global"
    ? "aiplatform.googleapis.com"
    : `${location}-aiplatform.googleapis.com`;
  const url = `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

  const reqParts = await buildGenerateImageParts(prompt, opts);
  const loadedInlineImages = reqParts.filter((p) => p?.inlineData).length;
  const dualRefMode = reqParts.some((p) => p?.text === BASE_IMAGE_HINT);

  const body = {
    contents: [{ role: "user", parts: reqParts }],
    generationConfig: {
      responseModalities: ["IMAGE"],
    },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Vertex AI image gen failed (${res.status})`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find((p) => p?.inlineData?.data);
  if (!imgPart) {
    throw new Error("No image returned by provider");
  }

  const mimeType = imgPart.inlineData.mimeType || "image/png";
  const ext = mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : mimeType.includes("webp") ? "webp" : "png";
  const buf = Buffer.from(imgPart.inlineData.data, "base64");

  const outDir = getMediaDir();
  const filePath = path.join(outDir, `gen-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`);
  fs.writeFileSync(filePath, buf);
  return { filePath, mimeType, bytes: buf.length, model, refCount: loadedInlineImages, dualRefMode };
}

function allowedRecipient(cfg, userId, groupId) {
  if (cfg?.dryRun !== false || cfg?.paused || !!groupId === !!userId) return false;
  const id = String(groupId || userId);
  return /^\d{5,15}$/.test(id) && checkTargetAllowed(cfg, groupId ? "group" : "private", id).ok;
}

export async function sendImageToQQ(filePath, { userId, groupId } = {}) {
  const cfg = loadConfig();
  if (!allowedRecipient(cfg, userId, groupId)) return { status: "skipped", reason: "outbound_disabled" };
  const conn = resolveOneBotConnection(cfg);
  const baseUrl = String(conn.httpUrl || "http://127.0.0.1:3002").replace(/\/+$/, "");
  const token = String(conn.httpToken || "");
  const b64 = fs.readFileSync(filePath).toString("base64");
  const endpoint = groupId ? `${baseUrl}/send_group_msg` : `${baseUrl}/send_private_msg`;
  const payload = groupId
    ? { group_id: Number(groupId), message: [{ type: "image", data: { file: `base64://${b64}` } }] }
    : { user_id: Number(userId), message: [{ type: "image", data: { file: `base64://${b64}` } }] };

  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`OneBot send failed (${res.status}): ${errBody.slice(0, 300)}`);
  }
  const json = await res.json();
  if (json.status !== "ok") {
    throw new Error(`OneBot send failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

export async function sendTextToQQ(text, { userId, groupId } = {}) {
  const cfg = loadConfig();
  if (!allowedRecipient(cfg, userId, groupId)) return { status: "skipped", reason: "outbound_disabled" };
  const conn = resolveOneBotConnection(cfg);
  const baseUrl = String(conn.httpUrl || "http://127.0.0.1:3002").replace(/\/+$/, "");
  const token = String(conn.httpToken || "");
  const endpoint = groupId ? `${baseUrl}/send_group_msg` : `${baseUrl}/send_private_msg`;
  const payload = groupId
    ? { group_id: Number(groupId), message: [{ type: "text", data: { text: String(text) } }] }
    : { user_id: Number(userId), message: [{ type: "text", data: { text: String(text) } }] };

  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`OneBot send text failed (${res.status}): ${errBody.slice(0, 300)}`);
  }
  const json = await res.json();
  if (json.status !== "ok") {
    throw new Error(`OneBot send text failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

function summarizeDrawError(err) {
  const raw = String(err?.message || err || "未知错误");
  if (/timeout|aborted/i.test(raw)) return "生图超时了，稍后再试试吧";
  if (/429|quota|RESOURCE_EXHAUSTED/i.test(raw)) return "生图额度暂时满了，稍后再试";
  if (/SAFETY|PROHIBITED|BLOCK|No image returned/i.test(raw)) return "这张图被安全过滤拦下来了，没吐出画面";
  return raw.length > 100 ? raw.slice(0, 100) + "…" : raw;
}

export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let help = false;
  let bg = false;
  let prompt = "";
  let userId = "";
  let groupId = "";
  let noStartSticker = false;
  let selfRefImage = "";
  const chatRefImages = [];
  const refImages = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfFlags && a === "--") { endOfFlags = true; continue; }
    if (!endOfFlags && (a === "--help" || a === "-h")) { help = true; continue; }
    if (!endOfFlags && a === "--bg") { bg = true; continue; }
    if (!endOfFlags && a === "--no-start-sticker") { noStartSticker = true; continue; }
    if (!endOfFlags && a === "--send-private") { userId = args[++i] || ""; continue; }
    if (!endOfFlags && a === "--send-group") { groupId = args[++i] || ""; continue; }
    if (!endOfFlags && a === "--self-ref") { const p = args[++i] || ""; if (p) selfRefImage = p; continue; }
    if (!endOfFlags && a === "--chat-ref") { const p = args[++i] || ""; if (p) chatRefImages.push(p); continue; }
    if (!endOfFlags && a === "--ref") { const p = args[++i] || ""; if (p) refImages.push(p); continue; }
    prompt = prompt ? `${prompt} ${a}` : a;
  }
  return { help, bg, prompt, userId, groupId, noStartSticker, selfRefImage, chatRefImages, refImages };
}

export function spawnDetachedDrawProcess(scriptPath, cliArgs = [], {
  logPath = DRAW_LOG_PATH,
  execPath = process.execPath,
  spawnFn = spawn,
  fsMod = fs,
  onError = null,
} = {}) {
  let logFd;
  try {
    logFd = fsMod.openSync(logPath, "a");
  } catch (err) {
    return { ok: false, stage: "log_open", error: err };
  }
  let child = null;
  try {
    child = spawnFn(execPath, [String(scriptPath), ...(Array.isArray(cliArgs) ? cliArgs : [])], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } catch (err) {
    try { if (typeof logFd === "number") fsMod.closeSync(logFd); } catch {}
    return { ok: false, stage: "spawn_sync", error: err };
  }
  // Parent closes its copy of logFd even if fd === 0; a closeSync failure after spawn
  // MUST NOT falsely report launch failure or trigger a duplicate draw.
  try { if (typeof logFd === "number") fsMod.closeSync(logFd); } catch {}
  if (typeof child?.on === "function") {
    child.on("error", (err) => {
      if (typeof onError === "function") onError(err);
    });
  }
  try { child?.unref?.(); } catch {}
  return { ok: true, pid: child?.pid || 0, child };
}

export function buildBgChildArgs(scriptPath, argv) {
  const args = Array.isArray(argv) ? argv : [];
  const childArgs = [String(scriptPath)];
  const valueFlags = new Set(["--send-private", "--send-group", "--self-ref", "--chat-ref", "--ref"]);
  let seenEnd = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!seenEnd && a === "--") {
      seenEnd = true;
      childArgs.push(a);
      continue;
    }
    if (!seenEnd && a === "--bg") continue;
    childArgs.push(a);
    if (!seenEnd && valueFlags.has(a) && i + 1 < args.length) {
      childArgs.push(args[++i]);
    }
  }
  return childArgs;
}

const isCliMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isCliMain) {
  const args = process.argv.slice(2);
  const parsed = parseCliArgs(args);
  if (parsed.help) {
    console.log("Usage: gen-image [--bg] [--no-start-sticker] [--self-ref <path>] [--chat-ref <path> ...] [--ref <imagePath> ...] [--send-private <qq>] [--send-group <group>] [--] <prompt>");
    process.exit(0);
  }
  const { prompt, userId, groupId, noStartSticker, selfRefImage, chatRefImages, refImages } = parsed;
  if (!prompt) {
    console.error("Usage: gen-image [--bg] [--no-start-sticker] [--self-ref <path>] [--chat-ref <path> ...] [--ref <imagePath> ...] [--send-private <qq>] [--send-group <group>] [--] <prompt>");
    process.exit(1);
  }
  if (parsed.bg) {
    const childArgs = buildBgChildArgs(fs.realpathSync(process.argv[1]), args);
    const launched = spawnDetachedDrawProcess(childArgs[0], childArgs.slice(1));
    if (!launched.ok) {
      console.error(`[${new Date().toISOString()}] DRAW_SPAWN_ERROR(${launched.stage}):`, launched.error?.message || String(launched.error));
      process.exit(1);
    }
    console.log(JSON.stringify({ status: "queued", pid: launched.pid }));
    process.exit(0);
  }
  try {
    if (userId || groupId) {
      const cfg = loadConfig();
      if (!allowedRecipient(cfg, userId, groupId)) {
        console.log("SKIPPED: outbound disabled");
        process.exit(0);
      }
    }
    if ((userId || groupId) && !noStartSticker) {
      const startSticker = getDrawStartStickerPath();
      if (startSticker && fs.existsSync(startSticker)) {
        await sendImageToQQ(startSticker, { userId, groupId }).catch((err) => {
          console.error(`[${new Date().toISOString()}] START_STICKER_ERROR:`, err?.message || String(err));
        });
      }
    }
    const result = await generateImage(prompt, { selfRefImage, chatRefImages, refImages });
    console.log(JSON.stringify(result));
    if (userId || groupId) {
      try {
        const sent = await sendImageToQQ(result.filePath, { userId, groupId });
        console.log(sent?.status === "skipped" ? "SKIPPED" : "SENT");
      } finally {
        try { if (result?.filePath && fs.existsSync(result.filePath)) fs.unlinkSync(result.filePath); } catch {}
      }
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] DRAW_ERROR:`, err?.message || String(err));
    if (userId || groupId) {
      await sendTextToQQ(`画图失败啦：${summarizeDrawError(err)}`, { userId, groupId }).catch((notifyErr) => {
        console.error(`[${new Date().toISOString()}] NOTIFY_ERROR:`, notifyErr?.message || String(notifyErr));
      });
    }
    process.exit(1);
  }
}

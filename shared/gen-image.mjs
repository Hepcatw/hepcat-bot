#!/usr/bin/env node
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { checkTargetAllowed } from "./outbound.mjs";
import { loadConfig, resolveOneBotConnection } from "./config.mjs";
import { getDrawStartStickerPath } from "./stickers.mjs";

dns.setDefaultResultOrder("ipv4first");

const CONFIG_PATH = "/root/.hepcat-bot/data/image-gen.json";
const OUT_DIR = "/tmp/hepcat-media";

export function loadImageGenConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Image gen config not found: ${CONFIG_PATH}`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

export async function generateImage(prompt, opts = {}) {
  const cfg = loadImageGenConfig();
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

  const reqParts = [];
  const refList = [];
  if (Array.isArray(opts.refImages)) {
    for (const r of opts.refImages) {
      if (r && fs.existsSync(r)) refList.push(r);
    }
  }
  if (opts.refImage && fs.existsSync(opts.refImage) && !refList.includes(opts.refImage)) {
    refList.push(opts.refImage);
  }
  for (const refPath of refList) {
    const refBuf = fs.readFileSync(refPath);
    const refExt = path.extname(refPath).toLowerCase();
    const refMime = refExt === ".png" ? "image/png" : refExt === ".webp" ? "image/webp" : "image/jpeg";
    reqParts.push({ inlineData: { mimeType: refMime, data: refBuf.toString("base64") } });
  }
  reqParts.push({ text: String(prompt) });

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

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const filePath = path.join(OUT_DIR, `gen-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`);
  fs.writeFileSync(filePath, buf);
  return { filePath, mimeType, bytes: buf.length, model };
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
  const json = await res.json();
  if (!res.ok || json.status !== "ok") {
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
  const json = await res.json();
  if (!res.ok || json.status !== "ok") {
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

if (process.argv[1] && import.meta.url === `file://${fs.realpathSync(process.argv[1])}`) {
  const args = process.argv.slice(2);
  if (args.includes("--bg")) {
    const childArgs = [fs.realpathSync(process.argv[1]), ...args.filter((a) => a !== "--bg")];
    const logFd = fs.openSync("/tmp/hepcat-draw.log", "a");
    let child;
    try {
      child = spawn(process.execPath, childArgs, { detached: true, stdio: ["ignore", logFd, logFd] });
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
    console.log(JSON.stringify({ status: "queued", pid: child.pid }));
    process.exit(0);
  }
  let prompt = "";
  let userId = "";
  let groupId = "";
  let noStartSticker = false;
  const refImages = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--help" || args[i] === "-h") {
      console.log("Usage: gen-image [--bg] [--no-start-sticker] <prompt> [--ref <imagePath> ...] [--send-private <qq>] [--send-group <group>]");
      process.exit(0);
    }
    else if (args[i] === "--no-start-sticker") { noStartSticker = true; }
    else if (args[i] === "--send-private") { userId = args[++i] || ""; }
    else if (args[i] === "--send-group") { groupId = args[++i] || ""; }
    else if (args[i] === "--ref") { const p = args[++i] || ""; if (p) refImages.push(p); }
    else { prompt = prompt ? `${prompt} ${args[i]}` : args[i]; }
  }
  if (!prompt) {
    console.error("Usage: gen-image [--bg] [--no-start-sticker] <prompt> [--ref <imagePath> ...] [--send-private <qq>] [--send-group <group>]");
    process.exit(1);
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
    const result = await generateImage(prompt, { refImages });
    console.log(JSON.stringify(result));
    if (userId || groupId) {
      const sent = await sendImageToQQ(result.filePath, { userId, groupId });
      console.log(sent?.status === "skipped" ? "SKIPPED" : "SENT");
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

#!/usr/bin/env node
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

dns.setDefaultResultOrder("ipv4first");

const CONFIG_PATH = "/root/.hepcat-bot/data/image-gen.json";
const BOT_CONFIG_PATH = "/root/.hepcat-bot/data/bot-config.json";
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
  const url = `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const reqParts = [];
  if (opts.refImage && fs.existsSync(opts.refImage)) {
    const refBuf = fs.readFileSync(opts.refImage);
    const refExt = path.extname(opts.refImage).toLowerCase();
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
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Vertex AI image gen failed (${res.status}): ${errText.slice(0, 400)}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find((p) => p?.inlineData?.data);
  if (!imgPart) {
    throw new Error(`No image returned: ${JSON.stringify(data).slice(0, 400)}`);
  }

  const mimeType = imgPart.inlineData.mimeType || "image/png";
  const ext = mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : mimeType.includes("webp") ? "webp" : "png";
  const buf = Buffer.from(imgPart.inlineData.data, "base64");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const filePath = path.join(OUT_DIR, `gen-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`);
  fs.writeFileSync(filePath, buf);
  return { filePath, mimeType, bytes: buf.length, model };
}

export async function sendImageToQQ(filePath, { userId, groupId } = {}) {
  const botCfg = JSON.parse(fs.readFileSync(BOT_CONFIG_PATH, "utf8"));
  const baseUrl = String(botCfg.onebotHttpUrl || "http://127.0.0.1:3002").replace(/\/+$/, "");
  const token = String(botCfg.onebotHttpToken || "");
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
    body: JSON.stringify(payload),
  });
  const json = await res.json();
  if (!res.ok || json.status !== "ok") {
    throw new Error(`OneBot send failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

if (process.argv[1] && import.meta.url === `file://${fs.realpathSync(process.argv[1])}`) {
  const args = process.argv.slice(2);
  if (args.includes("--bg")) {
    const childArgs = [fs.realpathSync(process.argv[1]), ...args.filter((a) => a !== "--bg")];
    const logFd = fs.openSync("/tmp/hepcat-draw.log", "a");
    const child = spawn(process.execPath, childArgs, { detached: true, stdio: ["ignore", logFd, logFd] });
    child.unref();
    fs.closeSync(logFd);
    console.log(JSON.stringify({ status: "queued", pid: child.pid }));
    process.exit(0);
  }
  let prompt = "";
  let userId = "";
  let groupId = "";
  let refImage = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--help" || args[i] === "-h") {
      console.log("Usage: gen-image [--bg] <prompt> [--ref <imagePath>] [--send-private <qq>] [--send-group <group>]");
      process.exit(0);
    }
    else if (args[i] === "--send-private") { userId = args[++i] || ""; }
    else if (args[i] === "--send-group") { groupId = args[++i] || ""; }
    else if (args[i] === "--ref") { refImage = args[++i] || ""; }
    else { prompt = prompt ? `${prompt} ${args[i]}` : args[i]; }
  }
  if (!prompt) {
    console.error("Usage: gen-image [--bg] <prompt> [--ref <imagePath>] [--send-private <qq>] [--send-group <group>]");
    process.exit(1);
  }
  const result = await generateImage(prompt, { refImage });
  console.log(JSON.stringify(result));
  if (userId || groupId) {
    const sent = await sendImageToQQ(result.filePath, { userId, groupId });
    console.log("SENT:", JSON.stringify(sent));
  }
}

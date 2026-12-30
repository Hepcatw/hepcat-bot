#!/usr/bin/env node
// Standalone local HTTP WebUI server for Hepcat Bot Control Panel (panel.html).
// Bridges panel.html's `app.callServerTool()` calls to `mcp/server.mjs` over stdio JSON-RPC.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { getDataDir } from "../shared/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const PANEL_HTML_PATH = path.join(__dirname, "panel.html");
const MCP_SERVER_PATH = path.join(PLUGIN_ROOT, "mcp", "server.mjs");

const HOST = (process.env.HEPCAT_WEB_HOST || "127.0.0.1").trim();
const PORT = Math.max(1024, Math.min(65535, Number(process.env.HEPCAT_WEB_PORT) || 8091));
const WEB_TOKEN = String(process.env.HEPCAT_WEB_TOKEN || "").trim();

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const h = String(hostHeader).trim().toLowerCase();
  const hostname = h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.split(":")[0];
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === HOST.toLowerCase()) {
    return true;
  }
  if (HOST === "0.0.0.0" || HOST === "::") {
    return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.)/.test(hostname) || /^\[?(?:fc|fd|fe80:)/i.test(hostname);
  }
  return false;
}

function isSameOriginRequest(req) {
  if (!isAllowedHostHeader(req.headers.host)) return false;
  const origin = String(req.headers.origin || "").trim();
  if (origin) {
    try {
      const o = new URL(origin);
      const reqHost = String(req.headers.host || "").trim().toLowerCase();
      if (reqHost && o.host.toLowerCase() !== reqHost) return false;
    } catch {
      return false;
    }
  }
  const referer = String(req.headers.referer || "").trim();
  if (!origin && referer) {
    try {
      const r = new URL(referer);
      const reqHost = String(req.headers.host || "").trim().toLowerCase();
      if (reqHost && r.host.toLowerCase() !== reqHost) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isAuthorizedRequest(req) {
  if (!WEB_TOKEN) return true;
  const auth = String(req.headers.authorization || "").trim();
  const headerTok = String(req.headers["x-hepcat-token"] || "").trim();
  return auth === `Bearer ${WEB_TOKEN}` || headerTok === WEB_TOKEN;
}

// Only the presence of authentication is rendered into the web client.
// No form submission, query parameters, cookies or persistent browser state.
const AUTH_GATE = `
<style>
  #webLogin { width:min(366px, calc(100vw - 32px)); border:1px solid var(--border-hi);
    border-radius:var(--radius); padding:24px; background:var(--panel); color:var(--text); }
  #webLogin::backdrop { background:var(--bg); }
  #webLogin h2 { font-size:18px; margin:0 0 10px; }
  #webLogin p { color:var(--muted); margin:0 0 16px; }
  #webLogin input, #webLogin button { display:block; width:100%; margin-top:8px; }
  #webLogin #webLoginError { color:var(--err); margin:6px 0; min-height:1.5em; }
</style>
<dialog id="webLogin" aria-labelledby="webLoginTitle">
  <h2 id="webLoginTitle">连接控制面板</h2>
  <p>令牌只在当前标签页中使用。刷新或关闭后需重新输入。</p>
  <label for="webAccessKey">面板访问令牌</label>
  <input id="webAccessKey" type="password" autocomplete="off" spellcheck="false"
         autocapitalize="off" aria-describedby="webLoginError" autofocus>
  <div id="webLoginError" role="status" aria-live="polite"></div>
  <button id="webLoginSubmit" type="button" class="btn primary">进入面板</button>
</dialog>
`;

// Serialized as part of the existing CSP-nonced module only for protected
// panels. Restrict credentials to these same-origin paths, forbid redirects.
function createPanelAccess() {
  const gate = document.getElementById("webLogin");
  const input = document.getElementById("webAccessKey");
  const submit = document.getElementById("webLoginSubmit");
  const status = document.getElementById("webLoginError");
  const avatarPath = /^\/api\/avatar\/(?:user|group)\/\d{5,15}$/;
  const pendingImages = new Map();
  let key = "", pending, unlock, leaving = false, generation = 0;

  function connect(message = "") {
    if (key) return Promise.resolve(true);
    if (!pending) {
      pending = new Promise(resolve => { unlock = resolve; });
      status.textContent = message;
      gate.showModal();
      input.focus();
    }
    return pending;
  }

  async function send(path, options, value) {
    if (path !== "/api/tool" && !avatarPath.test(path)) throw Error("不支持的面板请求");
    try {
      return await fetch(path, { ...options, mode: "same-origin", redirect: "error",
        credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { ...options.headers, Authorization: "Bearer " + value } });
    } catch {
      throw Error("无法连接面板，请检查网络或令牌格式");
    }
  }

  async function login() {
    if (submit.disabled || !pending || leaving) return;
    const candidate = input.value.trim();
    input.value = "";
    if (!candidate) {
      status.textContent = "请输入面板访问令牌";
      input.focus();
      return;
    }
    submit.disabled = input.disabled = true;
    status.textContent = "正在验证…";
    try {
      // Authentication probes must not execute any MCP operation.
      const result = await send("/api/tool", { method:"HEAD" }, candidate);
      if (leaving) return;
      if (result.status !== 204) {
        status.textContent = result.status === 403 ? "令牌无效，请重新输入" : "面板状态已变更，请刷新页面";
        return;
      }
      key = candidate;
      status.textContent = "";
      gate.close();
      pending = null;
      unlock(true);
    } catch {
      status.textContent = "无法连接面板，请检查网络或令牌格式";
    } finally {
      submit.disabled = input.disabled = false;
      if (!key && !leaving) input.focus();
    }
  }

  async function request(path, options = {}) {
    if (!key || leaving) throw Error("请先输入面板访问令牌");
    const current = generation;
    const result = await send(path, options, key);
    if (result.status === 403 && current === generation && !leaving) {
      key = "";
      generation++;
      pendingImages.clear();
      // Never replay a write after an authorization failure.
      connect("令牌失效，请重新登录后再执行操作");
    }
    if (current !== generation || leaving) throw Error("面板授权已失效");
    return result;
  }

  async function imageData(path) {
    const response = await request(path);
    if (!response.ok) throw Error("Avatar unavailable");
    const blob = await response.blob();
    if (!blob.type.startsWith("image/") || blob.size > 204800) throw Error("Invalid avatar");
    return new Promise((resolve,reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  function avatar(img, path) {
    if (typeof path !== "string" || !avatarPath.test(path)) return false;
    const current = generation;
    if (!pendingImages.has(path)) {
      pendingImages.set(path, imageData(path).finally(() => {
        if (current === generation) pendingImages.delete(path);
      }));
    }
    pendingImages.get(path).then(uri => {
      if (current === generation && !leaving) img.src = uri;
    }).catch(() => img.onerror?.());
    return true;
  }
  gate.addEventListener("cancel", e => e.preventDefault());
  submit.addEventListener("click", login);
  input.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); login(); }
  });
  window.addEventListener("pagehide", () => {
    leaving = true;
    generation++;
    key = input.value = "";
    pendingImages.clear();
  });
  window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
  return { connect, request, avatar };
}

const WEB_APP_SHIM = `
window.__HEPCAT_WEB_MODE__ = true;
${WEB_TOKEN ? `const panelAccess = (${createPanelAccess.toString()})();` : ""}
const __NO_INLINE_AVATAR_TOOLS__ = new Set([
  "qq_get_status",
  "qq_open_panel",
  "qq_persona_wall_overview",
  "qq_persona_wall_person",
  "qq_chat_history",
]);
class App {
  constructor() { this.onhostcontextchanged = null; }
  async connect() { return ${WEB_TOKEN ? "panelAccess.connect()" : "true"}; }
  ${WEB_TOKEN ? "setPanelAvatar(img, src) { return panelAccess.avatar(img, src); }" : ""}
  async callServerTool({ name, arguments: args = {} }) {
    const finalArgs = __NO_INLINE_AVATAR_TOOLS__.has(name) && args.includeAvatars === undefined
      ? { ...args, includeAvatars: false }
      : args;
    const resp = await ${WEB_TOKEN ? "panelAccess.request" : "fetch"}("/api/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, arguments: finalArgs }),
    });
    if (!resp.ok) {
      throw new Error("HTTP " + resp.status);
    }
    return await resp.json();
  }
}
function applyDocumentTheme() {}
function applyHostStyleVariables() {}
`;

function renderWebPanelHtml(nonce) {
  const raw = fs.readFileSync(PANEL_HTML_PATH, "utf8");
  const importPattern = /import\s*\{[\s\S]*?\}\s*from\s*['"]ext-apps-inline['"];?/;
  if (!importPattern.test(raw)) {
    throw new Error("Could not locate ext-apps-inline import in panel.html");
  }
  return raw.replace('<script type="module">', `${WEB_TOKEN ? AUTH_GATE : ""}<script type="module" nonce="${nonce}">`)
    .replace(importPattern, () => WEB_APP_SHIM);
}

class McpBridge {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
    this.closed = false;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Panel is stopping"));
    }
    this.pending.clear();
    const child = this.proc;
    if (!child || child.exitCode != null || child.signalCode != null) return;
    // Only manage this panel's own child, even if another panel has started.
    const stop = (signal) => {
      if (child.exitCode == null && child.signalCode == null) {
        try { child.kill(signal); } catch {}
      }
    };
    const terminate = setTimeout(() => stop("SIGTERM"), 750);
    const deadline = setTimeout(() => stop("SIGKILL"), 3000);
    terminate.unref();
    deadline.unref();
    child.once("exit", () => { clearTimeout(terminate); clearTimeout(deadline); });
    child.stdin.end();
  }

  async ensureStarted() {
    if (this.closed) throw new Error("Panel is stopping");
    if (this.readyPromise) return this.readyPromise;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    this.readyPromise = (async () => {
      const proc = spawn(process.execPath, [MCP_SERVER_PATH], {
        cwd: PLUGIN_ROOT,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HEPCAT_MCP_MODE: process.env.HEPCAT_MCP_MODE === "chat"
          ? "chat" : (WEB_TOKEN ? "authenticated-panel" : "panel") },
      });
      this.proc = proc;
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (d) => {
        const t = String(d || "").trim();
        if (t) console.error(`[web-panel mcp] ${t}`);
      });
      const releaseChild = (code) => {
        if (this.proc !== proc) return;
        this.proc = null;
        this.readyPromise = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server exited (${code})`));
        }
        this.pending.clear();
      };
      proc.once("exit", releaseChild);
      proc.once("error", () => releaseChild("spawn error"));
      proc.stdin.on("error", () => {
        if (this.closed || this.proc !== proc) return;
        try { proc.kill("SIGTERM"); } catch {}
      });
      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => {
        const t = line.trim();
        if (!t) return;
        let msg;
        try { msg = JSON.parse(t); } catch { return; }
        if (msg.id === undefined) return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || "MCP error"));
        else entry.resolve(msg.result);
      });
      await this.request("initialize", { protocolVersion: "2024-11-05" }, 10000);
    })();
    try {
      await this.readyPromise;
    } catch (err) {
      this.readyPromise = null;
      throw err;
    }
  }

  request(method, params, timeoutMs = 30000) {
    if (this.closed || !this.proc) return Promise.reject(new Error("MCP bridge unavailable"));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    await this.ensureStarted();
    const timeoutMs = (name === "qq_memory_distill_now" || name === "qq_memory_maintain" || name === "qq_memory_compile_wiki" || name === "qq_mimic_evolve") ? 180000 : 30000;
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }
}

const bridge = new McpBridge();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const AVATAR_TTL_MS = 24 * 3600 * 1000;

async function serveCachedAvatar(res, kind, rawId) {
  const id = String(rawId || "").trim();
  if (!/^\d{5,15}$/.test(id)) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Invalid ID");
    return;
  }
  const dir = path.join(getDataDir(), "avatars");
  const filePath = path.join(dir, kind === "group" ? `group_${id}.jpg` : `${id}.jpg`);
  const now = Date.now();
  try {
    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      if (st.size > 100 && now - st.mtimeMs < AVATAR_TTL_MS) {
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": WEB_TOKEN ? "private, no-store" : "public, max-age=86400",
        });
        res.end(buf);
        return;
      }
    }
  } catch {}

  const remoteUrl = kind === "group"
    ? `https://p.qlogo.cn/gh/${id}/${id}/100/`
    : `https://q1.qlogo.cn/g?b=qq&nk=${id}&s=100`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const upstream = await fetch(remoteUrl, { signal: ctrl.signal });
    if (!upstream.ok) {
      res.writeHead(404);
      res.end();
      return;
    }
    const arrBuf = await upstream.arrayBuffer();
    if (arrBuf.byteLength < 100 || arrBuf.byteLength > 200 * 1024) {
      res.writeHead(404);
      res.end();
      return;
    }
    const buf = Buffer.from(arrBuf);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, buf);
    } catch {}
    const ct = (upstream.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    res.writeHead(200, {
      "Content-Type": ct,
      "Cache-Control": WEB_TOKEN ? "private, no-store" : "public, max-age=86400",
    });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end();
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const nonce = randomBytes(18).toString("base64");
      const html = renderWebPanelHtml(nonce);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `script-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'${WEB_TOKEN ? "; frame-ancestors 'none'" : ""}`,
      });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Failed to render panel: ${err?.message || String(err)}`);
    }
    return;
  }

  if (req.method === "GET") {
    const userAvatarMatch = url.pathname.match(/^\/api\/avatar\/user\/(\d{5,15})$/);
    if (userAvatarMatch) {
      if (!isSameOriginRequest(req) || !isAuthorizedRequest(req)) {
        res.writeHead(403);
        res.end();
        return;
      }
      await serveCachedAvatar(res, "user", userAvatarMatch[1]);
      return;
    }
    const groupAvatarMatch = url.pathname.match(/^\/api\/avatar\/group\/(\d{5,15})$/);
    if (groupAvatarMatch) {
      if (!isSameOriginRequest(req) || !isAuthorizedRequest(req)) {
        res.writeHead(403);
        res.end();
        return;
      }
      await serveCachedAvatar(res, "group", groupAvatarMatch[1]);
      return;
    }
  }

  if (WEB_TOKEN && req.method === "HEAD" && url.pathname === "/api/tool") {
    const authorized = isSameOriginRequest(req) && isAuthorizedRequest(req);
    res.writeHead(authorized ? 204 : 403, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tool") {
    if (!isSameOriginRequest(req) || !isAuthorizedRequest(req)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: "Forbidden: cross-origin or unauthorized request" }] }));
      return;
    }
    try {
      const body = await readJsonBody(req);
      if (body?.name === "qq_group_admin" && !WEB_TOKEN) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: "Authenticated administration required." }] }));
        return;
      }
      const result = await bridge.callTool(String(body?.name || ""), body?.arguments || {});
      // Avoid sending duplicate JSON string in `content` when `structuredContent` is already present (cuts HTTP payload by ~50%)
      const wireResult = result && !result.isError && result.structuredContent && typeof result.structuredContent === "object"
        ? { structuredContent: result.structuredContent }
        : result;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(wireResult));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: err?.message || String(err) }] }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

function stopPanel() {
  if (bridge.closed) return;
  server.close();
  server.closeIdleConnections?.();
  bridge.close();
  setTimeout(() => server.closeAllConnections?.(), 2500).unref();
}
process.once("SIGTERM", stopPanel);
process.once("SIGINT", stopPanel);

server.listen(PORT, HOST, () => {
  console.log(`[hepcat-web-panel] Listening on http://${HOST}:${PORT}`);
});

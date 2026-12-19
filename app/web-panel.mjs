#!/usr/bin/env node
// Standalone local HTTP WebUI server for Hepcat Bot Control Panel (panel.html).
// Bridges panel.html's `app.callServerTool()` calls to `mcp/server.mjs` over stdio JSON-RPC.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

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

const WEB_APP_SHIM = `
class App {
  constructor() { this.onhostcontextchanged = null; }
  async connect() { return true; }
  async callServerTool({ name, arguments: args = {} }) {
    const resp = await fetch("/api/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, arguments: args }),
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

function renderWebPanelHtml() {
  const raw = fs.readFileSync(PANEL_HTML_PATH, "utf8");
  const importPattern = /import\s*\{[\s\S]*?\}\s*from\s*['"]ext-apps-inline['"];?/;
  if (!importPattern.test(raw)) {
    throw new Error("Could not locate ext-apps-inline import in panel.html");
  }
  return raw.replace(importPattern, () => WEB_APP_SHIM);
}

class McpBridge {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
  }

  async ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const proc = spawn(process.execPath, [MCP_SERVER_PATH], {
        cwd: PLUGIN_ROOT,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
      this.proc = proc;
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (d) => {
        const t = String(d || "").trim();
        if (t) console.error(`[web-panel mcp] ${t}`);
      });
      proc.on("exit", (code) => {
        this.proc = null;
        this.readyPromise = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server exited (${code})`));
        }
        this.pending.clear();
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
    return this.request("tools/call", { name, arguments: args }, 30000);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = renderWebPanelHtml();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Failed to render panel: ${err?.message || String(err)}`);
    }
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
      const result = await bridge.callTool(String(body?.name || ""), body?.arguments || {});
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: err?.message || String(err) }] }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, HOST, () => {
  console.log(`[hepcat-web-panel] Listening on http://${HOST}:${PORT}`);
});

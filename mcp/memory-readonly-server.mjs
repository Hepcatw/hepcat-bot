#!/usr/bin/env node
/**
 * Standalone Read-Only Memory MCP Server (`hepcat-memory`).
 *
 * Mounted by the gateway ONLY for authorized foreground chats when on-demand
 * memory tools are enabled. Exposes strictly 4 read-only query tools and ZERO
 * write, admin, messaging, or shell capabilities.
 *
 * All queries are forwarded over localhost HTTP to the gateway's active-turn
 * bridge (`HEPCAT_MEM_BRIDGE_URL` + per-session `HEPCAT_MEM_BRIDGE_TOKEN`).
 * The gateway injects and verifies `(botId, chatKey, requesterId, scope)`
 * against the active turn and executes on its own SQLite connection with
 * connection-level TEMP VIEW authorization.
 */
import readline from "node:readline";
import {
  MEMORY_READONLY_TOOLS as TOOLS,
  MEMORY_READONLY_TOOL_NAMES as TOOL_NAMES,
} from "../shared/memory-tool-schemas.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const BRIDGE_URL = String(process.env.HEPCAT_MEM_BRIDGE_URL || "").trim().replace(/\/+$/, "");
const BRIDGE_TOKEN = String(process.env.HEPCAT_MEM_BRIDGE_TOKEN || "").trim();

function send(msg) {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function callBridge(tool, args) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    return { ok: false, reason: "bridge_not_configured" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${BRIDGE_URL}/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ tool, args: args || {} }),
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, reason: `bridge_http_${res.status}` };
    }
  } catch (err) {
    return { ok: false, reason: err?.name === "AbortError" ? "bridge_timeout" : "bridge_unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

async function handleRequest(req) {
  const { id, method, params } = req || {};
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "hepcat-memory", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const name = String(params?.name || "");
    if (!TOOL_NAMES.has(name)) {
      const errObj = { ok: false, reason: "tool_not_permitted" };
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(errObj) }],
          structuredContent: errObj,
        },
      });
      return;
    }
    const data = await callBridge(name, params?.arguments || {});
    send({
      jsonrpc: "2.0",
      id,
      result: {
        isError: data?.ok === false,
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: data,
      },
    });
    return;
  }
  if (id !== undefined) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRequest(parsed).catch((err) => {
    if (parsed?.id !== undefined) {
      send({
        jsonrpc: "2.0",
        id: parsed.id,
        error: { code: -32603, message: err?.message || "Internal error" },
      });
    }
  });
});
rl.on("close", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createWsLivenessMonitor } from "../sidecars/gateway/lib/ws-liveness.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").replace(/\r\n/g, "\n");

function sliceBetween(src, start, end) {
  const i = src.indexOf(start);
  const j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, `Missing slice ${start} .. ${end}`);
  return src.slice(i, j);
}

test("WS liveness: quiet group stays alive past 45s, heartbeat adapts threshold, Doze probes before reconnect, single-flight & generation isolation", () => {
  let now = 1_000_000;
  const timers = new Map();
  let nextTid = 1;
  const mon = createWsLivenessMonitor({
    nowFn: () => now,
    setTimeoutFn: (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, at: now + ms, unref() {} });
      return id;
    },
    clearTimeoutFn: (id) => timers.delete(id),
    defaultQuietSilenceMs: 180_000,
    probeTimeoutMs: 10_000,
    dozeJumpMs: 20_000,
    dozeMinSilenceMs: 15_000,
  });

  const makeSocket = () => {
    const sent = [];
    return {
      readyState: 1,
      sent,
      send(raw) { sent.push(JSON.parse(raw)); },
    };
  };

  // 1) Quiet group without heartbeat MUST NOT disconnect or probe at 45s / 120s!
  const ws1 = makeSocket();
  const deadEvents = [];
  const g1 = mon.attach(ws1, { onDead: (g, reason) => deadEvents.push({ g, reason }) });
  mon.onOpen(g1);

  for (const stepMs of [15_000, 15_000, 15_000, 15_000, 15_000, 15_000]) {
    now += stepMs; // advances 90s in normal 15s steps (not Doze jump)
    const r = mon.tick();
    assert.equal(r.action, "ok");
  }
  assert.equal(ws1.sent.length, 0, "quiet group without heartbeat must not probe/reconnect at 45s-90s");
  assert.equal(deadEvents.length, 0);

  // At 180s total silence -> lightweight get_status probe is sent over the SAME WS!
  for (let i = 0; i < 6; i++) {
    now += 15_000;
    mon.tick();
  }
  assert.equal(ws1.sent.length, 1);
  assert.equal(ws1.sent[0].action, "get_status");
  assert.ok(String(ws1.sent[0].echo).startsWith("hepcat_ws_probe_"));

  // Matching echo response (even an error payload!) proves WS is alive and is consumed (not forwarded to business logic)
  const ack = mon.onFrame(g1, { status: "failed", retcode: 1404, echo: ws1.sent[0].echo });
  assert.equal(ack.consumed, true);
  assert.equal(timers.size, 0);
  assert.equal(deadEvents.length, 0);

  // 2) Heartbeat meta_event adapts threshold: interval=10000ms -> max(30s, 10s*2 + 15s) = 35s
  const hb = mon.onFrame(g1, { post_type: "meta_event", meta_event_type: "heartbeat", interval: 10_000 });
  assert.equal(hb.consumed, false);
  assert.equal(mon.computeSilenceThresholdMs(), 35_000);

  now += 15_000;
  assert.equal(mon.tick().action, "ok");
  now += 15_000; // 30s < 35s
  assert.equal(mon.tick().action, "ok");
  now += 6_000; // 36s >= 35s -> triggers single-flight probe!
  const p2 = mon.tick();
  assert.equal(p2.action, "probe_sent");
  // Repeated tick while probing does NOT stack a second probe!
  assert.equal(mon.tick().action, "probing");
  assert.equal(ws1.sent.length, 2);

  // Probe times out -> triggers single-flight onDead ONCE!
  now += 10_000;
  for (const [, t] of [...timers.entries()]) {
    if (now >= t.at) t.fn();
  }
  assert.equal(deadEvents.length, 1);
  assert.equal(deadEvents[0].g, g1);
  // Further ticks or late frames on dead gen 1 do nothing!
  assert.equal(mon.tick().action, "noop");
  assert.equal(mon.onFrame(g1, { post_type: "message", raw_message: "late" }).ignored, true);

  // 3) Android Doze wall-clock jump (+40s): probes first (does NOT blind-kill!), recovers if probe answered
  const ws2 = makeSocket();
  const g2 = mon.attach(ws2, { onDead: (g, reason) => deadEvents.push({ g, reason }) });
  mon.onOpen(g2);
  now += 40_000; // wall-clock Doze jump!
  const dozeTick = mon.tick();
  assert.equal(dozeTick.action, "probe_sent");
  assert.match(dozeTick.reason, /doze_wake/);
  assert.equal(deadEvents.length, 1, "Doze wake must probe first, not immediately kill");
  // Live chat frame arriving while probing also proves socket alive!
  const liveMsg = mon.onFrame(g2, { post_type: "message", message_id: "m1" });
  assert.equal(liveMsg.consumed, false);
  assert.equal(mon.getStats().probing, false);

  // 4) Superseded generation: gen 3 replaces gen 2 -> late gen 2 frames/close ignored completely
  const ws3 = makeSocket();
  const g3 = mon.attach(ws3, { onDead: (g, reason) => deadEvents.push({ g, reason }) });
  mon.onOpen(g3);
  assert.equal(mon.onFrame(g2, { post_type: "meta_event", meta_event_type: "heartbeat", interval: 5000 }).ignored, true);
  assert.equal(mon.onClose(g2), false);
  assert.equal(mon.getStats().generation, g3);
  assert.equal(mon.getStats().heartbeatIntervalMs, 0);
});

test("Deployment security baseline: intentional passwordless LAN access works while empty/external Host rejected, token mode rate-limits 429, and ADD_DIRS narrowed", async () => {
  const web = readRepo("app/web-panel.mjs");
  const html = readRepo("app/panel.html");
  const section = sliceBetween(web, "const HOST =", "class McpBridge")
    + sliceBetween(web, "const server = http.createServer", "function stopPanel()");

  const makePanel = (envVars) => {
    const calls = [];
    let handler;
    const env = {
      URL,
      process: { env: envVars },
      PANEL_HTML_PATH: "panel.html",
      fs: { readFileSync: () => html },
      randomBytes: () => Buffer.from("synthetic-nonce-18"),
      http: { createServer: (fn) => { handler = fn; } },
      readJsonBody: (req) => JSON.parse(req.body || "{}"),
      bridge: { async callTool(name, args) { calls.push([name, args]); return { structuredContent: { ok: true } }; } },
      serveCachedAvatar(res) { res.writeHead(200, {}); res.end("img"); },
    };
    vm.runInNewContext(section, env);
    const req = async (url, { method = "GET", headers = {}, body = "", remoteAddress = "192.168.1.50" } = {}) => {
      const h = {};
      for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
      let status = 0;
      let resHeaders = {};
      let resBody = "";
      await handler(
        { method, url, headers: h, body, socket: { remoteAddress } },
        { writeHead(code, hdrs) { status = code; resHeaders = hdrs || {}; }, end(data) { resBody = String(data || ""); } },
      );
      return { status, headers: resHeaders, body: resBody };
    };
    return { req, calls };
  };

  // 1) Intentional passwordless LAN mode (0.0.0.0, no token): allows private LAN host, blocks empty & external Host, blocks qq_group_admin!
  const lanOpen = makePanel({ HEPCAT_WEB_HOST: "0.0.0.0", HEPCAT_WEB_TOKEN: "" });
  assert.equal((await lanOpen.req("/api/tool", { method: "POST", headers: { host: "192.168.1.10:8091" }, body: '{"name":"qq_get_status"}' })).status, 200);
  assert.equal(lanOpen.calls.length, 1);
  assert.equal((await lanOpen.req("/api/tool", { method: "POST", headers: { host: "" }, body: '{"name":"qq_get_status"}' })).status, 403);
  assert.equal((await lanOpen.req("/api/tool", { method: "POST", headers: { host: "evil.example.com" }, body: '{"name":"qq_get_status"}' })).status, 403);
  assert.equal((await lanOpen.req("/api/tool", { method: "POST", headers: { host: "192.168.1.10:8091" }, body: '{"name":"qq_group_admin"}' })).status, 403);

  // 2) Tokenized mode: empty Host -> 403, valid LAN remote + token -> 204/200, wrong tokens -> 429 rate limit
  const { req, calls } = makePanel({ HEPCAT_WEB_HOST: "0.0.0.0", HEPCAT_WEB_TOKEN: "sec-token-9988" });

  // Empty/missing Host header MUST be rejected (403)!
  assert.equal((await req("/api/tool", { method: "HEAD", headers: { authorization: "Bearer sec-token-9988" } })).status, 403);
  assert.equal((await req("/api/tool", { method: "POST", headers: { host: "", authorization: "Bearer sec-token-9988" }, body: '{"name":"qq_get_status"}' })).status, 403);

  // Authorized remote LAN host with valid Bearer token succeeds + defensive headers present on HTML
  const home = await req("/", { headers: { host: "192.168.1.10:8091" } });
  assert.equal(home.status, 200);
  assert.equal(home.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(home.headers["Referrer-Policy"], "no-referrer");
  assert.equal(home.headers["X-Frame-Options"], "DENY");
  assert.equal((await req("/api/tool", { method: "HEAD", headers: { host: "192.168.1.10:8091", authorization: "Bearer sec-token-9988" } })).status, 204);
  assert.equal((await req("/api/tool", { method: "POST", headers: { host: "192.168.1.10:8091", authorization: "Bearer sec-token-9988" }, body: '{"name":"qq_get_status"}' })).status, 200);
  assert.equal(calls.length, 1);

  // Brute-force auth failures from attacker IP trigger 429 Too Many Requests after 10 attempts,
  // while another legitimate IP is NOT blocked!
  for (let i = 0; i < 10; i++) {
    const r = await req("/api/tool", { method: "HEAD", headers: { host: "192.168.1.10:8091", authorization: "Bearer wrong-" + i }, remoteAddress: "192.168.1.99" });
    assert.equal(r.status, 403);
  }
  const throttled = await req("/api/tool", { method: "HEAD", headers: { host: "192.168.1.10:8091", authorization: "Bearer sec-token-9988" }, remoteAddress: "192.168.1.99" });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers["Retry-After"], "60");
  // Other IP still works cleanly
  assert.equal((await req("/api/tool", { method: "HEAD", headers: { host: "192.168.1.10:8091", authorization: "Bearer sec-token-9988" }, remoteAddress: "192.168.1.51" })).status, 204);

  // 3) Startup scripts preserve LAN/loopback env-overridable defaults when root scripts exist
  const rootStartPanel = path.join(REPO_ROOT, "start-panel.sh");
  const rootStartAcp = path.join(REPO_ROOT, "start-acp.sh");
  if (fs.existsSync(rootStartPanel) && fs.existsSync(rootStartAcp)) {
    const startPanel = readRepo("start-panel.sh");
    const startAcp = readRepo("start-acp.sh");
    assert.match(startPanel, /HEPCAT_WEB_HOST="\$\{HEPCAT_WEB_HOST:-/);
    assert.match(startPanel, /web-panel\.token/);
    assert.match(startAcp, /HEPCAT_ACP_ADD_DIRS="\$\{HEPCAT_ACP_ADD_DIRS:-\/\}"/);
  } else {
    const mobileStartPanel = readRepo("mobile/start-panel.sh");
    assert.match(mobileStartPanel, /HEPCAT_WEB_HOST="\$\{HEPCAT_WEB_HOST:-/);
  }
});

test("guard-hook: allows v5 hepcat-memory readonly tools in restricted sessions, blocks newly sealed panel mutations in owner bridge, and protects credential filenames", () => {
  const guard = readRepo("hooks/guard-hook.mjs");
  const ctx = {
    process: { cwd: () => "/synthetic", platform: "linux" },
    path: path.posix,
    os: { homedir: () => "/root" },
    fs: { lstatSync() { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }, realpathSync: (p) => p },
    WORKSPACE_DIR_NORM: "/root/.gemini/antigravity/sidecar_data/hepcat-bot/cat-workspace",
    MEDIA_DIR_NORMS: ["/root/.hepcat-bot/data/media"],
    TEMP_MEDIA_DIR_NORM: "/tmp/hepcat-media",
    readPathKey: (v) => String(v).replace(/\\/g, "/"),
    readSessionMap: (fn) => fn === "owner-sessions.json" ? { owner: Date.now() } : { restricted: true },
  };
  const code = sliceBetween(guard, "const CHAT_READONLY_TOOLS", "function respond")
    + sliceBetween(guard, "function isOwnerConversation", "let convId =")
    + "function decide(convId, toolName, toolArgs) { try {\n"
    + sliceBetween(guard, "// Check restricted scope FIRST", "} catch {\n  respond({ decision: \"deny\", reason: \"Could not validate")
      .replaceAll("respond(", "return (")
    + "} catch { return {decision:'deny'}; } }";
  vm.runInNewContext(code, ctx);

  // Restricted (group / non-owner) allows the 4 v5 readonly memory tools ONLY on hepcat-memory (including ACP hashed per-session suffixes)!
  for (const t of ["memory_query_person", "memory_query_by_date", "memory_query_event", "memory_query_evidence"]) {
    assert.equal(ctx.decide("restricted", "mcp_hepcat-memory_" + t, {}).decision, "allow");
    assert.equal(ctx.decide("restricted", "mcp_hepcat-memory_0379199f_" + t, {}).decision, "allow");
    assert.equal(ctx.decide("restricted", "call_mcp_tool", { ServerName: "hepcat-memory", ToolName: t, Arguments: {} }).decision, "allow");
    assert.equal(ctx.decide("restricted", "call_mcp_tool", { ServerName: "hepcat-memory_0379199f", ToolName: t, Arguments: {} }).decision, "allow");
    assert.equal(ctx.decide("restricted", "call_mcp_tool", { ServerName: "hepcat", ToolName: t, Arguments: {} }).decision, "deny");
  }
  assert.equal(ctx.decide("restricted", "call_mcp_tool", { ServerName: "hepcat-memory_evil", ToolName: "memory_query_by_date", Arguments: {} }).decision, "deny");
  assert.equal(ctx.decide("restricted", "call_mcp_tool", { ServerName: "hepcat-memory_0379199f", ToolName: "qq_config_update", Arguments: {} }).decision, "deny");
  assert.equal(ctx.decide("restricted", "mcp_hepcat-memory_qq_config_update", {}).decision, "deny");

  // Restricted session MUST NEVER read credential files even inside cat-workspace!
  for (const cred of ["cookies.json", "biliup-cookies.json", "web-panel.token", "bot-config.json", "owner-sessions.json"]) {
    assert.equal(ctx.decide("restricted", "read_file", {
      path: `/root/.gemini/antigravity/sidecar_data/hepcat-bot/cat-workspace/${cred}`,
    }).decision, "deny");
  }
  // Legitimate workspace file in restricted session still allowed
  assert.equal(ctx.decide("restricted", "read_file", {
    path: "/root/.gemini/antigravity/sidecar_data/hepcat-bot/cat-workspace/notes.txt",
  }).decision, "allow");

  // Owner QQ bridge blocks newly sealed panel-only mutation tools while keeping owner work tools working
  for (const blocked of ["qq_memory_relation_delete", "qq_persona_wall_save", "qq_mimic_evolve", "qq_memory_save", "qq_profile_save", "qq_memory_forget_person"]) {
    assert.equal(ctx.decide("owner", "mcp_hepcat_" + blocked, {}).decision, "deny");
  }
  assert.equal(ctx.decide("owner", "mcp_hepcat-memory_memory_query_event", {}).decision, "allow");
  assert.equal(ctx.decide("owner", "read_file", { path: "/opt/hepcat-bot/package.json" }).decision, "allow");
});

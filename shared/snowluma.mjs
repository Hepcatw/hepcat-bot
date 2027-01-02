import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getLoginInfo } from "./onebot.mjs";

const execFileAsync = promisify(execFile);

export function resolveSnowLumaPaths(cfg = {}) {
  const rawInput = String(cfg.snowlumaConfigDir || cfg.snowlumaDir || "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .replace(/[\\/]+$/, "");
  let rootDir = String(cfg.snowlumaDir || "").trim().replace(/^["']+|["']+$/g, "").replace(/[\\/]+$/, "");
  let configDir = "";

  if (rawInput) {
    const base = path.basename(rawInput).toLowerCase();
    if (base === "config") {
      configDir = rawInput;
      if (!rootDir) rootDir = path.dirname(rawInput);
    } else if (fs.existsSync(path.join(rawInput, "config")) || fs.existsSync(path.join(rawInput, "index.mjs"))) {
      rootDir = rootDir || rawInput;
      configDir = path.join(rawInput, "config");
    } else {
      // Treat as SnowLuma root dir by default if it doesn't end with 'config'
      rootDir = rootDir || rawInput;
      configDir = path.join(rawInput, "config");
    }
  }

  return {
    rootDir,
    configDir,
    runtimeJsonPath: configDir ? path.join(configDir, "runtime.json") : "",
    onebotJsonPath: configDir ? path.join(configDir, "onebot.json") : "",
  };
}

function readJsonOrNull(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function listSnowLumaAccountConfigs(configDir) {
  if (!configDir || !fs.existsSync(configDir)) return [];
  const results = [];
  for (const ent of fs.readdirSync(configDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const m = ent.name.match(/^onebot_(\d+)\.json$/);
    if (m) {
      results.push({ qq: m[1], fileName: ent.name, path: path.join(configDir, ent.name) });
    }
  }
  return results;
}

export function extractEndpointsFromOneBotJson(obj) {
  if (!obj || typeof obj !== "object") return { http: null, ws: null };
  const httpSrv = Array.isArray(obj?.networks?.httpServers) ? obj.networks.httpServers[0] : null;
  const wsSrv = Array.isArray(obj?.networks?.wsServers) ? obj.networks.wsServers[0] : null;
  const normPath = (p) => (!p || p === "/" ? "" : (p.startsWith("/") ? p : `/${p}`));

  const http = httpSrv?.port
    ? {
        url: `http://${httpSrv.host || "127.0.0.1"}:${httpSrv.port}${normPath(httpSrv.path)}`,
        host: httpSrv.host || "127.0.0.1",
        port: Number(httpSrv.port),
        token: String(httpSrv.accessToken || ""),
      }
    : null;
  const ws = wsSrv?.port
    ? {
        url: `ws://${wsSrv.host || "127.0.0.1"}:${wsSrv.port}${normPath(wsSrv.path)}`,
        host: wsSrv.host || "127.0.0.1",
        port: Number(wsSrv.port),
        token: String(wsSrv.accessToken || ""),
      }
    : null;
  return { http, ws };
}

export async function inspectSnowLuma(cfg = {}) {
  const paths = resolveSnowLumaPaths(cfg);
  const installed = fs.existsSync(paths.rootDir) && fs.existsSync(paths.configDir);
  const runtimeCfg = readJsonOrNull(paths.runtimeJsonPath);
  const webuiHost = runtimeCfg?.webuiHost || "127.0.0.1";
  const webuiPort = Number(runtimeCfg?.webuiPort) || 5099;
  const webuiUrl = `http://${webuiHost}:${webuiPort}`;

  let webuiAlive = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(webuiUrl, { method: "GET", signal: controller.signal });
      webuiAlive = res.status < 500;
      await res.body?.cancel?.().catch(() => {});
    } finally {
      clearTimeout(timer);
    }
  } catch {
    webuiAlive = false;
  }

  const accountConfigs = listSnowLumaAccountConfigs(paths.configDir);
  const baseOneBot = readJsonOrNull(paths.onebotJsonPath);
  const preferredAccount = cfg?.botQQ
    ? accountConfigs.find((a) => a.qq === String(cfg.botQQ).trim())
    : null;
  const targetAccount = preferredAccount || accountConfigs[0] || null;
  const primaryAccount = targetAccount ? readJsonOrNull(targetAccount.path) : null;
  const effectiveOneBot = primaryAccount || baseOneBot;
  const endpoints = extractEndpointsFromOneBotJson(effectiveOneBot);

  let login = null;
  let onebotError = null;
  if (endpoints.http) {
    try {
      login = await getLoginInfo({ httpUrl: endpoints.http.url, httpToken: endpoints.http.token });
    } catch (err) {
      onebotError = err?.message || String(err);
    }
  }

  return {
    ok: true,
    installed,
    rootDir: paths.rootDir,
    configDir: paths.configDir,
    webuiUrl,
    webuiAlive,
    hasBaseOneBotConfig: Boolean(baseOneBot),
    accountConfigs: accountConfigs.map((a) => ({ qq: a.qq, fileName: a.fileName })),
    httpReady: Boolean(endpoints.http),
    wsReady: Boolean(endpoints.ws),
    httpUrl: endpoints.http?.url || null,
    wsUrl: endpoints.ws?.url || null,
    onebotConnected: Boolean(login),
    login,
    onebotError,
  };
}

function generateToken() {
  return crypto.randomBytes(24).toString("base64url");
}

export function autoConfigureSnowLuma(cfg = {}, options = {}) {
  const paths = resolveSnowLumaPaths(cfg);
  if (!fs.existsSync(paths.configDir)) {
    throw new Error(`SnowLuma config directory not found: ${paths.configDir}`);
  }

  const targetQQ = String(options.botQQ || "").trim();
  const targetPath = targetQQ && /^\d{5,12}$/.test(targetQQ)
    ? path.join(paths.configDir, `onebot_${targetQQ}.json`)
    : paths.onebotJsonPath;

  const existing = readJsonOrNull(targetPath) || readJsonOrNull(paths.onebotJsonPath) || {
    mode: "snapshot",
    networks: { httpServers: [], httpClients: [], wsServers: [], wsClients: [] },
    statusCommand: { enabled: true, swallow: false, cooldownSeconds: 5, trigger: "#sl" },
    historySync: { enabled: false },
    notifications: { channelIds: [] },
  };

  if (fs.existsSync(targetPath)) {
    const bakPath = `${targetPath}.bak-qqbot-${Date.now()}`;
    fs.copyFileSync(targetPath, bakPath);
  }

  const networks = existing.networks && typeof existing.networks === "object"
    ? { ...existing.networks }
    : { httpServers: [], httpClients: [], wsServers: [], wsClients: [] };

  const httpServers = Array.isArray(networks.httpServers) ? [...networks.httpServers] : [];
  if (httpServers.length === 0) {
    httpServers.push({
      name: "http-default",
      accessToken: generateToken(),
      messageFormat: "array",
      reportSelfMessage: false,
      host: "127.0.0.1",
      port: Number(options.httpPort) || 3000,
      path: "/",
      enableWebSocket: false,
      enableSse: false,
    });
  } else {
    httpServers[0] = {
      ...httpServers[0],
      host: httpServers[0].host || "127.0.0.1",
      port: Number(httpServers[0].port) || Number(options.httpPort) || 3000,
      messageFormat: "array",
      accessToken: httpServers[0].accessToken || generateToken(),
    };
  }

  const wsServers = Array.isArray(networks.wsServers) ? [...networks.wsServers] : [];
  if (wsServers.length === 0) {
    wsServers.push({
      name: "ws-default",
      accessToken: generateToken(),
      messageFormat: "array",
      reportSelfMessage: false,
      host: "127.0.0.1",
      port: Number(options.wsPort) || 3001,
      path: "/",
      role: "Universal",
    });
  } else {
    wsServers[0] = {
      ...wsServers[0],
      host: wsServers[0].host || "127.0.0.1",
      port: Number(wsServers[0].port) || Number(options.wsPort) || 3001,
      messageFormat: "array",
      role: "Universal",
      accessToken: wsServers[0].accessToken || generateToken(),
    };
  }

  const updated = {
    ...existing,
    mode: existing.mode || "snapshot",
    networks: {
      ...networks,
      httpServers,
      wsServers,
    },
  };

  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, targetPath);

  // Exclusive Hook mode: when a specific botQQ is selected, disable OneBot servers
  // on all other onebot_<otherQQ>.json (and base onebot.json) so other logged-in QQ accounts
  // can never hijack the same OneBot port.
  const disabledOthers = [];
  if (targetQQ && /^\d{5,15}$/.test(targetQQ) && options.exclusive !== false) {
    const otherFiles = [
      ...listSnowLumaAccountConfigs(paths.configDir).filter((a) => a.qq !== targetQQ).map((a) => a.path),
    ];
    if (fs.existsSync(paths.onebotJsonPath) && path.resolve(paths.onebotJsonPath) !== path.resolve(targetPath)) {
      otherFiles.push(paths.onebotJsonPath);
    }
    for (const otherPath of otherFiles) {
      try {
        const obj = readJsonOrNull(otherPath);
        if (!obj || typeof obj !== "object") continue;
        const hasServers = (Array.isArray(obj?.networks?.httpServers) && obj.networks.httpServers.length > 0)
          || (Array.isArray(obj?.networks?.wsServers) && obj.networks.wsServers.length > 0);
        if (!hasServers) continue;
        const bak = `${otherPath}.bak-exclusive-${Date.now()}`;
        fs.copyFileSync(otherPath, bak);
        const cleared = {
          ...obj,
          networks: {
            ...(obj.networks || {}),
            httpServers: [],
            wsServers: [],
          },
        };
        const t = `${otherPath}.tmp.${process.pid}`;
        fs.writeFileSync(t, `${JSON.stringify(cleared, null, 2)}\n`, "utf8");
        fs.renameSync(t, otherPath);
        disabledOthers.push(path.basename(otherPath));
      } catch {}
    }
  }

  const endpoints = extractEndpointsFromOneBotJson(updated);
  return {
    ok: true,
    targetPath,
    targetQQ: targetQQ || null,
    disabledOthers,
    httpUrl: endpoints.http?.url || null,
    wsUrl: endpoints.ws?.url || null,
  };
}

async function findSnowLumaPids(rootDir) {
  if (process.platform === "win32") {
    try {
      const entryHint = rootDir ? path.join(rootDir, "index.mjs") : "";
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'node.exe' -and ($_.CommandLine -like '*SnowLuma*index.mjs*' -or ($env:SL_ENTRY_HINT -and $_.CommandLine -like ('*' + $env:SL_ENTRY_HINT + '*'))) } | ForEach-Object { $_.ProcessId }",
        ],
        {
          timeout: 5000,
          windowsHide: true,
          env: { ...process.env, SL_ENTRY_HINT: entryHint },
        },
      );
      return String(stdout || "")
        .split(/\s+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
    } catch {
      return [];
    }
  }
  // Linux / Android chroot: inspect /proc directly (matches both `node /opt/snowluma/index.mjs` and `cd /opt/snowluma && node ./index.mjs`)
  const pids = [];
  const normRoot = rootDir ? path.resolve(rootDir).replace(/\/+$/, "").toLowerCase() : "";
  try {
    for (const ent of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      try {
        const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (!rawCmd) continue;
        const args = rawCmd.split("\0").filter(Boolean);
        if (args.length === 0) continue;
        const bin = path.basename(args[0]).toLowerCase();
        if (!bin.startsWith("node")) continue;
        const cmdJoined = args.join(" ").toLowerCase();
        const directHit = cmdJoined.includes("snowluma/index.mjs")
          || (normRoot && cmdJoined.includes(`${normRoot}/index.mjs`));
        if (directHit) {
          pids.push(pid);
          continue;
        }
        const hasIndexArg = args.some((a) => /(?:^|\/)index\.mjs$/i.test(a));
        if (hasIndexArg) {
          let cwd = "";
          try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`).replace(/\/+$/, "").toLowerCase(); } catch {}
          if ((normRoot && cwd === normRoot) || cwd.endsWith("/snowluma")) {
            pids.push(pid);
          }
        }
      } catch {}
    }
  } catch {}
  return pids;
}

export async function startSnowLuma(cfg = {}) {
  const paths = resolveSnowLumaPaths(cfg);
  if (!paths.rootDir || !paths.configDir) {
    throw new Error("未配置 SnowLuma 目录，请先在控制台「连接网关」页填写 SnowLuma 安装目录（例如 E:\\SnowLuma）。");
  }
  const consentPath = path.join(paths.configDir, "consent.json");
  if (!fs.existsSync(consentPath)) {
    throw new Error("未检测到 SnowLuma 协议同意记录 (consent.json)，请先手动打开一次 SnowLuma 并同意协议。");
  }
  const entryPath = path.join(paths.rootDir, "index.mjs");
  // SnowLuma 的 OneBot SQLite 需要 Node >=24；优先用它自带的 node，避免被宿主 node 版本拖垮
  const bundledNode = fs.existsSync(path.join(paths.rootDir, "node.exe"))
    ? path.join(paths.rootDir, "node.exe")
    : fs.existsSync(path.join(paths.rootDir, "node"))
      ? path.join(paths.rootDir, "node")
      : "";
  const nodeExe = bundledNode || process.execPath;
  if (!fs.existsSync(entryPath)) {
    throw new Error(`未找到 SnowLuma 入口文件: ${entryPath}`);
  }

  const existingPids = await findSnowLumaPids(paths.rootDir);
  if (existingPids.length === 0) {
    const logPath = path.join(paths.rootDir, "snowluma.log");
    if (process.platform === "win32") {
      // Use .NET ProcessStartInfo with CreateNoWindow=$true (CREATE_NO_WINDOW)
      // so Windows 11 Terminal / conhost never pops up a black console window.
      const psScript = [
        "$psi = New-Object System.Diagnostics.ProcessStartInfo",
        "$psi.FileName = $env:SL_NODE_EXE",
        "$psi.Arguments = '\"' + $env:SL_ENTRY + '\"'",
        "$psi.WorkingDirectory = $env:SL_ROOT",
        "$psi.UseShellExecute = $false",
        "$psi.CreateNoWindow = $true",
        "$psi.EnvironmentVariables['SNOWLUMA_HOOK_AUTOLOAD'] = '1'",
        "[System.Diagnostics.Process]::Start($psi) | Out-Null",
      ].join("; ");
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        timeout: 8000,
        windowsHide: true,
        env: {
          ...process.env,
          SL_NODE_EXE: nodeExe,
          SL_ENTRY: entryPath,
          SL_ROOT: paths.rootDir,
        },
      });
    } else {
      const outFd = fs.openSync(logPath, "a");
      try {
        const child = spawn(nodeExe, [entryPath], {
          cwd: paths.rootDir,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", outFd, outFd],
          env: { ...process.env, SNOWLUMA_HOOK_AUTOLOAD: "1" },
        });
        child.unref();
      } finally {
        fs.closeSync(outFd);
      }
    }
  }

  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const st = await inspectSnowLuma(cfg);
    if (st.webuiAlive) {
      return { ok: true, started: true, status: st };
    }
  }
  return { ok: true, started: true, status: await inspectSnowLuma(cfg) };
}

export async function stopSnowLuma(cfg = {}) {
  const paths = resolveSnowLumaPaths(cfg);
  const pids = await findSnowLumaPids(paths.rootDir);
  let stopped = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
      stopped += 1;
    } catch {}
  }
  await new Promise((r) => setTimeout(r, 400));
  return { ok: true, stoppedCount: stopped, status: await inspectSnowLuma(cfg) };
}

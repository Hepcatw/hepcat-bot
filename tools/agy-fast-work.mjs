// Stdio entry registered by the gateway only for the current owner's :work
// session. Keep the official agy-fast bundle unmodified. Check every tool call
// here as well as in PreToolUse, including commands nested inside apply_edits.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkAntiBrickGuard } from "../hooks/guard-hook.mjs";

const methods = ["batch_search", "quick_outline", "read_slices", "apply_edits", "run_checks"];
const bundle = fileURLToPath(new URL("./vendor/agy-fast-0.4.1.mjs", import.meta.url));
const sha256 = "4a51390a884f2f9fd9e676f34e35c5d112015d277d5a9058a21d593f2bd2baa9";
const base = process.cwd();
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function validated(message) {
  if (!object(message) || message.jsonrpc !== "2.0") return false;
  if (message.method !== "tools/call") return true;
  const { name, arguments: args } = message.params || {};
  if (message.id == null || !methods.includes(name) || !object(args)) return false;
  // Pin the CWD of writes before validation. Never let a subsequent MCP
  // roots/list response change the meaning of a checked relative path.
  if (name === "apply_edits" || name === "run_checks") {
    if (args.cwd != null && typeof args.cwd !== "string") return false;
    const raw = args.cwd?.trim() || ".";
    if (raw.includes("\0")) return false;
    args.cwd = raw === "~" ? os.homedir() :
      /^~[\\/]/.test(raw) ? path.resolve(os.homedir(),raw.slice(2)) : path.resolve(base,raw);
  }
  return checkAntiBrickGuard(name, args, true, base) === "";
}

async function writeLine(stream, line) {
  if (!stream.write(line + "\n")) await once(stream,"drain");
}

async function run() {
  if (!fs.lstatSync(bundle).isFile() ||
      createHash("sha256").update(fs.readFileSync(bundle)).digest("hex") !== sha256) {
    throw Error("agy-fast package integrity mismatch");
  }
  // No plugin installer, update service, startup snapshot or full output spill.
  // The local checks do not need the gateway's QQ and model credentials.
  const env = {};
  for (const key of [
    "PATH","HOME","TMPDIR","TMP","TEMP","USERPROFILE","SystemRoot","WINDIR",
    "APPDATA","LOCALAPPDATA","SystemDrive",
    "COMSPEC","PATHEXT","LANG","LC_ALL","TZ","TERM","SHELL",
    "JAVA_HOME","ANDROID_HOME","VIRTUAL_ENV","NVM_BIN","CARGO_HOME","GOPATH",
  ]) {
    if (process.env[key] && !/^(?:HEPCAT_|ANTIGRAVITY_)/i.test(key)) env[key] = process.env[key];
  }
  Object.assign(env, { AGY_FAST_ALLOW_OUTSIDE_CWD:"0", AGY_FAST_SPILL:"off", AGY_FAST_AUTO_UPDATE:"off" });
  const child = spawn(process.execPath,[bundle,"--tools",methods.join(",")],{
    env, cwd:base, stdio:["pipe","pipe","inherit"], windowsHide:true,
  });
  const input = createInterface({input:process.stdin,crlfDelay:Infinity});
  const output = createInterface({input:child.stdout,crlfDelay:Infinity});
  let stopping = false;
  let forceKillTimer = null;
  let eofGraceTimer = null;
  function clearTimers() {
    if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = null; }
    if (eofGraceTimer) { clearTimeout(eofGraceTimer); eofGraceTimer = null; }
  }
  function forceKillChildTree() {
    if (child.exitCode != null || child.signalCode) return;
    if (process.platform === "win32" && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => { try { child.kill("SIGKILL"); } catch {} });
        killer.unref?.();
        return;
      } catch {}
    }
    try { child.kill("SIGKILL"); } catch {}
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    input.close();
    process.stdin.pause();
    if (child.exitCode == null && !child.signalCode) {
      try { child.kill("SIGTERM"); } catch {}
      forceKillTimer = setTimeout(forceKillChildTree, 1500);
      forceKillTimer.unref?.();
    }
  }
  child.once("exit", clearTimers);
  for (const sig of ["SIGINT","SIGTERM"]) process.once(sig,stop);
  child.stdin.on("error",stop);
  process.stdout.on("error",stop);
  const finished = once(child,"close").then(([code])=>{
    clearTimers();
    if (code && !stopping) process.exitCode = 1;
    stop();
  });
  const relay = (async()=>{
    // Write a complete response per line so concurrent guard denials cannot
    // split the worker's JSON when a response spans multiple OS pipe reads.
    for await (const line of output) await writeLine(process.stdout,line);
  })();
  const forward = (async()=>{
    for await (const line of input) {
      if (stopping) break;
      if (!line.trim()) continue;
      let message, allowed = false;
      try {
        message = JSON.parse(line);
        allowed = validated(message);
      } catch {}
      if (allowed) {
        await writeLine(child.stdin,JSON.stringify(message));
      } else {
        await writeLine(process.stdout,JSON.stringify({
          jsonrpc:"2.0",id:message?.id ?? null,
          error:{code:-32602,message:"Work tool denied by system protection or invalid parameters."},
        }));
      }
    }
    child.stdin.end();
    if (child.exitCode == null && !child.signalCode && !eofGraceTimer) {
      eofGraceTimer = setTimeout(() => {
        eofGraceTimer = null;
        if (child.exitCode == null && !child.signalCode) {
          if (!stopping) stop();
          else forceKillChildTree();
        }
      }, 2000);
      eofGraceTimer.unref?.();
    }
  })();
  try { await Promise.all([finished,relay,forward]); } finally { stop(); }
}

run().catch(()=>{
  console.error("agy-fast work service could not continue.");
  process.exitCode = 1;
});

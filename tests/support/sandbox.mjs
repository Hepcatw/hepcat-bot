import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = fs.realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const HOST_TMPDIR = fs.realpathSync(os.tmpdir());
export const bot = "10000001", peer = "10000009";
export const config = {
  agentBackend:"acp", modelFamily:"gemini-4-carbon",
  onebotHttpUrl:"http://onebot.invalid", onebotWsUrl:"ws://onebot.invalid",
  botQQ:bot, allowedGroups:["123456","234567"], allowPrivateNonOwner:true,
  dryRun:true, crossSessionEnabled:false, openaiWebSearchEnabled:false,
  autoThinkingRouter:false, smartDebounceEnabled:false,
  maxGroupBatchItems:1, groupDebounceMs:500, privateDebounceMs:0,
  stickerStealEnabled:false, stickerSendProbability:0, splitReplies:false,
};
export function fixture(t, override = {}, beforeCleanup = null) {
  const tmpParent = fs.existsSync(HOST_TMPDIR) ? HOST_TMPDIR : fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(tmpParent, "hepcat-memory-test-"));
  fs.writeFileSync(path.join(base, ".fixture"), "Synthetic data only");
  fs.writeFileSync(path.join(base, "bot-config.json"), JSON.stringify({...config, ...override}));
  const env = Object.fromEntries(["SystemRoot","WINDIR","PATH","PATHEXT","COMSPEC","LANG","TZ"].filter(k => process.env[k]).map(k => [k,process.env[k]]));
  Object.assign(env, {
    HOME:base, USERPROFILE:base, TEMP:base, TMP:base, TMPDIR:base,
    HEPCAT_SILENT_START:"1", HEPCAT_TEST_TEMP:base, HEPCAT_BACKEND:"acp",
    ANTIGRAVITY_EXECUTABLE_DATA_DIR:base, HEPCAT_DATA_DIR:base,
    HEPCAT_IPC_SOCK:path.join(base,"fixture.sock"), HEPCAT_ML_DAEMON:"0",
    HEPCAT_ML_SOCK:path.join(base,"fixture-ml.sock"), HEPCAT_SHARED_MODELS_DIR:path.join(base,"empty-models"),
  });
  t.after(() => {
    beforeCleanup?.();
    const resolved = fs.realpathSync(base);
    assert.equal(path.dirname(resolved), tmpParent);
    assert.ok(path.basename(resolved).startsWith("hepcat-memory-test-"));
    assert.equal(fs.readFileSync(path.join(resolved, ".fixture"),"utf8"),"Synthetic data only");
    fs.rmSync(resolved, {recursive:true, force:true, maxRetries:3});
  });
  return {base, env};
}

export async function isolate(t, override, seed) {
  let db;
  const {base, env} = fixture(t, override, () => db?.close());
  Object.assign(process.env, env, { OPENAI_API_KEY:"offline" });
  os.homedir = () => base;
  globalThis.fetch = async () => { throw Error("Network disabled during tests"); };
  globalThis.WebSocket = class { constructor(){ throw Error("WebSocket disabled during tests"); } };
  if (seed) await seed(base);
  const mem = await import("../../shared/memory.mjs");
  db = mem.getDb();
  return { base, env, mem, db };
}

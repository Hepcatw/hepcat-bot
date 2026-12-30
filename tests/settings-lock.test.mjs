import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bot, fixture, root } from "./support/sandbox.mjs";
import { loadConfig, saveConfig, getConfigPath } from "../shared/config.mjs";
import { blockUser, unblockUser, listBlockedUsers, isBlockedUser, getBlockedUserEntry } from "../shared/safety-guard.mjs";

function settings(t, override) {
  const {base, env} = fixture(t, override);
  Object.assign(process.env,env);
  const child = source => promisify(execFile)(process.execPath,["--input-type=module","-e",`
    import { loadConfig, saveConfig, withSettingsLock } from "./shared/config.mjs";
    import { blockUser, listBlockedUsers, isBlockedUser } from "./shared/safety-guard.mjs";
    ${source}
  `], {cwd:root, env, timeout:20000});
  return {child, file:getConfigPath(), blocked:path.join(base,"blocked-users.json")};
}

test("stale writers preserve disjoint keys, per-group deltas, nested maps and account boundaries", async t => {
  const {child} = settings(t,{paused:false, memoryLeftGroups:["900001"],chatModels:{"group:123456":"old"}});
  const cfg = loadConfig();
  const late = loadConfig();
  await child(`
    const cfg = loadConfig();
    saveConfig({...cfg,paused:true, memoryLeftGroups:[...cfg.memoryLeftGroups,"900002"],
      allowedGroups:[...cfg.allowedGroups,"345678"], chatModels:{...cfg.chatModels,"group:234567":"second"}});
  `);
  const saved = saveConfig({...cfg,dryRun:false,memoryLeftGroups:["900003"],allowedGroups:["234567"],
    chatModels:{"group:123456":"first"}});
  assert.equal(saved.paused,true);
  assert.equal(saved.dryRun,false);
  assert.deepEqual(saved.allowedGroups,["234567","345678"]);
  assert.deepEqual(saved.memoryLeftGroups,["900002","900003"]);
  assert.deepEqual(saved.chatModels,{"group:234567":"second","group:123456":"first"});
  saved.allowedGroups.push("999999");
  assert.deepEqual(loadConfig().allowedGroups,["234567","345678"]);
  const other=saveConfig({...loadConfig(),botQQ:"10000002"});
  assert.deepEqual(other.memoryLeftGroups,[]);
  assert.deepEqual(other.allowedGroups,[]);
  assert.throws(()=>saveConfig({...late,allowedGroups:["123456"]}),/account changed/);
  assert.equal(loadConfig().botQQ,"10000002");
  saveConfig({...loadConfig(),memoryLeftGroups:["999999"]});
  const back=saveConfig({...loadConfig(),botQQ:bot});
  assert.deepEqual(back.memoryLeftGroups,["900002","900003"]);
  assert.deepEqual(back.accounts["10000002"].memoryLeftGroups,["999999"]);
});

test("separate processes serialize blocked users and increments, crashed owner releases lock", async t => {
  const {child,blocked} = settings(t);
  await assert.rejects(child("withSettingsLock(()=>process.exit(88))"),{code:88});
  await Promise.all([1,2,3,4].map(n=>child(`
    blockUser("70000${n}");
    for(let i=0;i<5;i++) blockUser("799999");
  `)));
  assert.equal(getBlockedUserEntry("799999").hits,20);
  assert.equal(listBlockedUsers().length,5);
  listBlockedUsers()[0].userId="stale";
  assert.ok(!listBlockedUsers().some(r=>r.userId==="stale"));
  assert.ok(unblockUser("700002"));
  assert.ok(!unblockUser("700002"));
  assert.equal(JSON.parse(fs.readFileSync(blocked,"utf8"))["799999"].hits,20);
});

test("invalid stores keep last good reads and reject overwrites, cold blacklist fails closed", async t => {
  const {child,file,blocked} = settings(t);
  const prior = loadConfig();
  blockUser("700001");
  for(const broken of ["{broken","[]","null",""]) {
    fs.writeFileSync(file,broken);
    fs.writeFileSync(blocked,broken);
    assert.equal(loadConfig().botQQ,prior.botQQ);
    assert.ok(isBlockedUser("700001"));
    assert.throws(()=>saveConfig({...prior,paused:true}),/refusing/);
    assert.throws(()=>blockUser("700099"),/refusing/);
    assert.throws(()=>unblockUser("700001"),/refusing/);
    assert.equal(fs.readFileSync(file,"utf8"),broken);
    assert.equal(fs.readFileSync(blocked,"utf8"),broken);
  }
  await child(`
    if (!isBlockedUser("700001")) throw Error("Unverified blacklist");
    let refused=false;
    try { listBlockedUsers(); } catch { refused=true; }
    if (!refused) throw Error("Should not return an empty list");
  `);
});

test("same-mtime atomic replacements invalidate both caches", t => {
  const {file,blocked} = settings(t,{paused:false});
  blockUser("700001");
  const fixed=new Date(1680000000000);
  for (const f of [file,blocked]) fs.utimesSync(f,fixed,fixed);
  assert.equal(loadConfig().paused,false);
  assert.ok(isBlockedUser("700001"));
  for (const [name, data] of [[file,{paused:true}],[blocked,{"700002":{userId:"700002"}}]]) {
    fs.writeFileSync(name+".pending",JSON.stringify(data));
    fs.utimesSync(name+".pending",fixed,fixed);
    fs.renameSync(name+".pending",name);
  }
  assert.equal(loadConfig().paused,true);
  assert.ok(isBlockedUser("700002"));
  assert.ok(!isBlockedUser("700001"));
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fixture, bot, config } from "./support/sandbox.mjs";
import { ACCOUNT_SCOPED_KEYS, DEFAULT_CONFIG, getConfigPath, loadConfig, saveConfig } from "../shared/config.mjs";

const panel = fs.readFileSync(new URL("../app/panel.html",import.meta.url),"utf8");
const server = fs.readFileSync(new URL("../mcp/server.mjs",import.meta.url),"utf8");
const fields = ["mimicUserQQ","mimicStyleEnabled","mimicYieldSeconds","workingMemoryTurns","episodicMemoryEnabled"];
const view = obj => Object.fromEntries(fields.map(k=>[k,obj[k]]));
const first = {mimicUserQQ:"10000099",mimicStyleEnabled:false,mimicYieldSeconds:93,
               workingMemoryTurns:27,episodicMemoryEnabled:false};

test("legacy threshold is retired without modifying disk or suppressing live promotion and local expiry", async t=>{
  const {env}=fixture(t,{memoryCrystallizeMinHitDays:4,memoryCompressEnabled:false,memoryTierGrowEnabled:true});
  Object.assign(process.env,env);
  const original=fs.readFileSync(getConfigPath());
  const cfg=loadConfig();
  assert.deepEqual(fs.readFileSync(getConfigPath()),original);
  for (const obj of [DEFAULT_CONFIG,cfg]) assert.ok(!Object.hasOwn(obj,"memoryCrystallizeMinHitDays"));
  assert.equal(cfg.memoryTierGrowEnabled,true);
  assert.equal(cfg.memoryCompressEnabled,false);
  assert.doesNotMatch(server,/memoryCrystallizeMinHitDays|crystallization/);
  assert.doesNotMatch(panel,/memoryCrystallizeMinHitDays|本地结晶所需|res\?\.crystallized/);
  assert.match(panel,/crystallized: '历史结晶'/);
  assert.match(panel,/关闭模型压缩后.*本地归档/);
  assert.match(panel,/id="memoryTierGrowEnabled"/);
  assert.match(server,/memoryTierGrowEnabled: \{ type: "boolean" \}/);
  saveConfig({...cfg, memoryTierGrowEnabled:false});
  assert.equal(loadConfig().memoryTierGrowEnabled,false);
  assert.ok(!Object.hasOwn(JSON.parse(fs.readFileSync(getConfigPath())),"memoryCrystallizeMinHitDays"));

  let click, message, refreshed=false;
  const button={addEventListener(type,fn){ assert.equal(type,"click"); click=fn; }};
  const start=panel.indexOf("$('memMaintainNowBtn')?.addEventListener");
  const end=panel.indexOf("$('memCompileWikiBtn')?.addEventListener",start);
  assert.ok(start>0&&end>start);
  vm.runInNewContext(panel.slice(start,end),{
    $:()=>button,toast:text=>{message=text;},refreshStatus:()=>{refreshed=true;},
    callTool:async(name,options)=>{
      assert.equal(name,"qq_memory_maintain");
      assert.equal(options.force,true);
      return {pruned:5,compressed:0,merged:0};
    }
  });
  await click();
  assert.match(message,/归档 5/);
  assert.doesNotMatch(message,/结晶/);
  assert.ok(refreshed&&!button.disabled);
});

test("account switches isolate the five mimic and memory settings even on the first save", t=>{
  const other="10000002";
  const gpt=config.agentBackend==="openai";
  const {env}=fixture(t,{...first,accounts:{
    [bot]:{allowedGroups:["123456"],preserve:true,...(gpt?{}:first)},
    [other]:{allowedGroups:["234567"]},
  }});
  Object.assign(process.env,env);
  for (const key of fields) assert.ok(ACCOUNT_SCOPED_KEYS.includes(key));
  const original=fs.readFileSync(getConfigPath());
  const cfg=loadConfig();
  assert.deepEqual(view(cfg),first);
  assert.deepEqual(fs.readFileSync(getConfigPath()),original);
  const second=saveConfig({...cfg,botQQ:other});
  assert.deepEqual(view(second),view(DEFAULT_CONFIG));
  assert.deepEqual(second.allowedGroups,["234567"]);
  assert.deepEqual(view(second.accounts[bot]),first);
  assert.equal(second.accounts[bot].preserve,true);
  const distinct={mimicUserQQ:"10000088",mimicStyleEnabled:true,mimicYieldSeconds:12,
                  workingMemoryTurns:0,episodicMemoryEnabled:true};
  saveConfig({...second,...distinct});
  saveConfig({...loadConfig(),botQQ:bot});
  assert.deepEqual(view(loadConfig()),first);
  assert.deepEqual(view(loadConfig().accounts[other]),distinct);
  saveConfig({...loadConfig(),botQQ:"10000003"});
  assert.deepEqual(view(loadConfig()),view(DEFAULT_CONFIG));
  saveConfig({...loadConfig(),botQQ:other});
  assert.deepEqual(view(loadConfig()),distinct);
});

test("an existing account value wins over stale global settings", t=>{
  const {env}=fixture(t,{...first,accounts:{[bot]:{...first,workingMemoryTurns:0,mimicUserQQ:"",mimicYieldSeconds:0}}});
  Object.assign(process.env,env);
  assert.deepEqual(view(loadConfig()),{...first,workingMemoryTurns:0,mimicUserQQ:"",mimicYieldSeconds:0});
});

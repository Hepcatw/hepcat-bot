import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../app/panel.html', import.meta.url), 'utf8');
const js = html.split('<script type="module">')[1].split('</script>')[0];
const gpt = html.includes('id="openaiCard"');
function part(begin, end) {
  const start = js.indexOf(begin);
  const stop = js.indexOf(end, start + begin.length);
  assert.ok(start >= 0 && stop > start, begin + ' ... ' + end);
  return js.slice(start, stop);
}

test('no dangling literal controls, obsolete actions or unsupported affinity instructions', () => {
  const markup = html.split('<script type="module">')[0];
  const ids = new Set(Array.from(markup.matchAll(/\bid="([\w-]+)"/g), m => m[1]));
  const generated = new Set(Array.from(js.matchAll(/\.id = '([\w-]+)'/g), m => m[1]));
  for (const [, id] of js.matchAll(/\$\('([\w-]+)'\)/g)) {
    assert.ok(ids.has(id) || generated.has(id), 'missing element ' + id);
  }
  for (const id of ['profileList','memImpList','groupAdminEnabled','swMaster','ovSlStartBtn','memSettingsMaintainBtn','catWsBanner']) {
    assert.ok(!ids.has(id),id);
  }
  for (const id of ['pwDetail','memSubTabPrivacy','noMemList','affinityEnabled','memoryTierGrowEnabled','assocRebuildBtn','chatIdleRotateMin','chatIdleRotateDescVal','chatIdleRotateBudgetVal']) {
    assert.ok(ids.has(id),id);
  }
  assert.equal(ids.has('mimicReview'),gpt);
  assert.equal(ids.has('mimicRollbackDeltaBtn'),gpt);
  assert.match(markup,gpt ? /空闲 30 分钟后/ : /空闲 10 分钟后/);
  assert.doesNotMatch(markup,/回复前注入渐进曲线标签|允许主人口头群管|插话和工作模式首轮/);
  assert.match(js,/await callTool\('qq_memory_save', \{[^}]*source: 'panel'/);
});

test('Wiki matches distinguish exact duplicates, paraphrases, different people and unknown history', () => {
  const ctx = {};
  vm.runInNewContext(part('function wikiKey(', 'function wikiSourceLabel('),ctx);
  const rows = [
    {id:11, content:'下午喜欢露营'},
    {id:12, content:'[2026-12-20] 周日去图书馆',displayText:'周日去图书馆'},
    {id:13, content:'周六去江边散步'},
  ];
  const match = (text,filter='',items=rows) => ctx.rankWikiSources(items,text,filter);
  const top = match('周日去图书馆。')[0];
  assert.equal(top.row.id,12);
  assert.ok(top.exact);
  assert.ok(!match('改到周日去图书馆。')[0].exact);
  assert.equal(match('','图书馆').length,1);
  assert.equal(match('','#13')[0].row.id,13);
  assert.equal(match('','没有这条').length,0);
  assert.equal(match('周日去图书馆','',[...rows,{...rows[1],id:19}]).filter(r=>r.exact).length,2);
  assert.equal(match('露营')[0].exact,false);
  assert.match(js,/sentence && compiled && matches\[0\]\?\.exact && !matches\[1\]\?\.exact/);
  assert.match(js,/旧卡没有保存来源记录/);
  assert.match(js,/expectedRevision: row.revision/);
  assert.match(js,/return d === pwDetailData && d.person.qq === pwSelectedQQ/);
});

test('group form preserves settings it does not edit and accepts a deliberately empty list', () => {
  const groupChimeOverridesDraft = {
    '123456': {followUpMaxReplies: 2,followUpWindowMs:45000,requireInterestOrOwner:true,probability:300},
    '123457': {followUpSameSpeakerOnly:true,chimeKeywordsOverride:'读书',coldSessionIdleMin:9},
    '123458': {probability:'',maxPerHour:null},
  };
  const input = {value:''};
  const ctx = {groupChimeOverridesDraft,$:() => input};
  vm.runInNewContext(part('function collectGroupChimeOverrides(', 'function renderGroupChimeOverrides(')
      + part('function readGroupSelection(', "$('allowedGroups')?.addEventListener('change'"),ctx);
  const result = JSON.parse(JSON.stringify(ctx.collectGroupChimeOverrides()));
  assert.deepEqual(result['123456'],{...groupChimeOverridesDraft['123456'],probability:100});
  assert.deepEqual(result['123457'],groupChimeOverridesDraft['123457']);
  assert.ok(!('123458' in result));
  assert.deepEqual([...ctx.readGroupSelection()],[]);
  input.value='123456，123457, 123456';
  assert.deepEqual([...ctx.readGroupSelection()],['123456','123457']);
  assert.doesNotMatch(part("$('saveWhitelistBtn')?.addEventListener", '// Sessions & Chat History'), /Array\.from\(selectedWhitelist\)|groupAdminEnabled/);
});

test('model save is separate from permissions, memory, debounce and proactive toggles', () => {
  const save = part("$('saveConfigBtn').addEventListener", "toast('配置已保存");
  assert.match(save,/botName:/);
  assert.doesNotMatch(save,/allowAllGroups|allowedGroups|groupChime|groupAdmin|workingMemory|recentContext|[dD]ebounce|proactiveEnabled|maxMemories/);
  assert.equal(save.includes('mimicUserQQ:'),gpt);
  if (gpt) assert.match(save,/backendMode === 'openai' \? \{\}/);
});

test('disabled compression hides its own parameters only and zero recall disables extra slots', () => {
  const data = {};
  function $(id) {
    return data[id] ||= {value:0,checked:false,closest:()=>({classList:{toggle(k,v){ assert.equal(k,'hidden'); data[id].hidden=v; }}})};
  }
  const ctx = {$};
  vm.runInNewContext(part('const dependentSettings =', 'function renderAurabotMemoryTabs('),ctx);
  $('assocEnabled').checked=true;
  $('assocExtraSlots').value=4;
  ctx.updateMemoryControlReadouts();
  assert.equal($('memoryCompressAfterDays').hidden,true);
  assert.notEqual($('memoryTierGrowEnabled').hidden,true);
  assert.match($('memRecallSummaryNote').textContent,/不追加联想/);
  $('memoryCompressEnabled').checked=true;
  $('maxMemoriesPerTurn').value=3;
  ctx.updateMemoryControlReadouts();
  assert.equal($('memoryCompressAfterDays').hidden,false);
  assert.match($('memRecallSummaryNote').textContent,/共 7 条/);
  assert.equal($('chatIdleRotateDescVal').textContent,'空闲 10 分钟后');
  assert.equal($('chatIdleRotateBudgetVal').textContent,'空闲 10 分钟后');
  $('chatIdleRotateMin').value=25;
  ctx.updateMemoryControlReadouts();
  assert.equal($('chatIdleRotateDescVal').textContent,'空闲 25 分钟后');
  assert.equal($('chatIdleRotateBudgetVal').textContent,'空闲 25 分钟后');
  $('chatIdleRotateMin').value=2000;
  ctx.updateMemoryControlReadouts();
  assert.equal($('chatIdleRotateDescVal').textContent,'空闲 1440 分钟后');
  assert.match(js,/chatIdleRotateMin:\s*Math\.max\(1,\s*Math\.min\(1440/);
});

test('recent, per-chat and per-model views all count read and write cache tokens once', () => {
  const ctx={};
  vm.runInNewContext(part('function tokenInputTotal(', 'function fmtTok('),ctx);
  assert.equal(ctx.tokenInputTotal({inputTokens:60,cachedReadTokens:38,cachedWriteTokens:2}),100);
  assert.equal(ctx.tokenInputTotal({inputTokens:60,cachedReadTokens:38}),98);
  for (const v of ['c','r','m']) assert.ok(js.includes('fmtTok(tokenInputTotal('+v+'))'));
  assert.match(js,/r\.isBackground \?.*后台.*: r\.isSilent/);
  assert.match(js,/data\.activeSessionCount \?\?/);
});

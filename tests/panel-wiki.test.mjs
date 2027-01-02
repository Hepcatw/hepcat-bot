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
  for (const id of [
    'profileList','memImpList','groupAdminEnabled','swMaster','ovSlStartBtn','memSettingsMaintainBtn','catWsBanner',
    'assocRebuildBtn','assocQuery','assocPreviewBtn','assocPreviewOut',
    'assocEnabled','assocExtraSlots','assocMinSim','assocHops','assocPerNode','assocHopDecay',
    'memSubTabSharing','memSubSharing','saveMemorySharingBtn','crossSessionEnabled','crossSessionMaxChars','crossSessionMaxHours',
    'memStatEmbed','memStatAssoc','memVectorWarnNote',
    'memoryEmbeddingSyncEnabled','assocAutoRebuild','weeklyAuditCandidateMode','weeklyAuditVectorlessShadow',
  ]) {
    assert.ok(!ids.has(id),id);
  }
  for (const id of [
    'pwDetail','memSubTabPrivacy','noMemList','affinityEnabled','memoryTierGrowEnabled',
    'memStatWiki','memStatLedger','memoryOnDemandTools','recallFilterBar',
    'chatIdleRotateMin','chatIdleRotateDescVal','chatIdleRotateBudgetVal',
  ]) {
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

test('disabled compression hides its own parameters only and v5 on-demand tools update recall summary', () => {
  const data = {};
  function $(id) {
    return data[id] ||= {value:0,checked:false,closest:()=>({classList:{toggle(k,v){ assert.equal(k,'hidden'); data[id].hidden=v; }}})};
  }
  const ctx = {$};
  vm.runInNewContext(part('const dependentSettings =', 'function renderAurabotMemoryTabs('),ctx);
  $('memoryOnDemandTools').checked=false;
  ctx.updateMemoryControlReadouts();
  assert.equal($('memoryCompressAfterDays').hidden,true);
  assert.notEqual($('memoryTierGrowEnabled').hidden,true);
  assert.match($('memRecallSummaryNote').textContent,/均已关闭/);
  $('memoryCompressEnabled').checked=true;
  $('maxMemoriesPerTurn').value=3;
  ctx.updateMemoryControlReadouts();
  assert.equal($('memoryCompressAfterDays').hidden,false);
  assert.match($('memRecallSummaryNote').textContent,/FTS5.*3 条/);
  $('memoryOnDemandTools').checked=true;
  ctx.updateMemoryControlReadouts();
  assert.match($('memRecallSummaryNote').textContent,/已启用 v5 按需记忆查询工具.*3 条/);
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

test('v5 memory trace cards, tool filter pills, debouncer status bar, and vectorless save payload work safely', async () => {
  assert.match(js, /inline:\s*'对话即时记'/);
  const mkNode = (tag = 'div') => {
    const classes = new Set();
    const listeners = {};
    const node = {
      tag,
      className: '',
      textContent: '',
      value: '',
      checked: true,
      style: {},
      attrs: {},
      children: [],
      set innerHTML(v) { this._html = v; this.children = []; this.textContent = ''; },
      get innerHTML() { return this._html || ''; },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(evt, fn) { listeners[evt] = fn; },
      click() { listeners.click?.(); },
      appendChild(c) { this.children.push(c); return c; },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains(c) { return classes.has(c); },
      },
    };
    return node;
  };
  const allText = (n) => {
    if (n.classList?.contains('hidden')) return '';
    return [n.textContent || '', ...(n.children || []).map(allText)].filter(Boolean).join(' ');
  };
  const els = {};
  const $ = (id) => (els[id] ||= mkNode());
  $('memoryAuditMode').value = 'cloud';
  const savedPayloads = [];
  const ctx = {
    $,
    document: { createElement: (t) => mkNode(t), querySelectorAll: () => [] },
    panelElement(tag, cls, txt) {
      const n = mkNode(tag);
      if (cls) {
        n.className = cls;
        for (const c of cls.split(/\s+/)) if (c) n.classList.add(c);
      }
      if (txt !== undefined) n.textContent = String(txt);
      return n;
    },
    getGroupLabelForId: (gid) => (gid === '123456' ? '星海茶话会' : ''),
    fmtTime: () => '01-02 12:00',
    state: {
      config: { memoryDistillDailyBatches: 30, smartDebounceEnabled: true },
      profiles: [{ user_id: '10009', nickname: '小明<img onerror=1>' }],
    },
    callTool: async (name, args) => { savedPayloads.push([name, args]); return { ok: true }; },
    refreshStatus: async () => {},
    toast: () => {},
  };
  vm.runInNewContext(
    part('function renderAurabotMemoryTabs(data)', 'function renderGroupedMemories(')
    + '\n'
    + part('async function saveMemorySettings()', "$('saveMemorySettingsBtn')"),
    ctx,
  );

  const v5Log = {
    id: 1,
    at: Date.parse('2027-01-02T11:22:33+08:00'),
    whereKey: 'group:123456',
    query: '[memory_query_person] 小明 · intro',
    hits: [
      {
        _meta: true,
        v: 5,
        entryType: 'tool',
        toolName: 'memory_query_person',
        args: { personRef: '小明<script>', purpose: 'intro' },
        ok: true,
        elapsedMs: 14,
        responseBytes: 1850,
        maxBytes: 6000,
        cacheHit: true,
        budgetTrimmed: true,
        ftsDegraded: true,
        delivered: false,
        counts: { wiki: 1, memories: 5 },
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: i === 0 ? 'wiki' : 'memory',
        id: i + 10,
        badge: i === 0 ? '人物Wiki' : `记忆#${i + 10}`,
        text: `第${i + 1}条命中摘要<b>安全文本</b>`,
        sub: '2027-01-02',
      })),
    ],
    shownIds: [11, 12],
  };
  const cueLog = {
    id: 2,
    at: Date.parse('2027-01-02T11:25:00+08:00'),
    whereKey: 'private:10009',
    query: '[layer2_cue] 近期事件',
    hits: [
      {
        _meta: true,
        v: 5,
        entryType: 'layer2_cue',
        toolName: 'layer2_cue',
        args: { speakerId: '10009', stage: 'upcoming' },
        ok: true,
        responseBytes: 64,
        maxBytes: 6000,
        delivered: true,
        counts: { cue: 1 },
      },
      { kind: 'cue', badge: '私聊线索', text: '近期事件: 流体力学考试', sub: '22 字' },
    ],
    shownIds: [],
  };

  ctx.renderAurabotMemoryTabs({
    config: { smartDebounceEnabled: true },
    memoryStats: { active: 18, permanent: 4, obsolete: 2, compressed: 1, wikiCardCount: 7, ledgerCount: 320, recallLogs: 2 },
    mlDaemon: { debouncerLoaded: true, debouncerAvailable: true, debouncerModel: 'debouncer-small', completeCalls: 9, rssMB: 42.5, pid: 1234 },
    recallLogs: [v5Log, cueLog],
    relations: [],
  });

  assert.equal($('memStatActive').textContent, '18');
  assert.match($('memStatActiveSub').textContent, /永久 4.*概括 1.*过时 2/);
  assert.equal($('memStatWiki').textContent, '7');
  assert.equal($('memStatLedger').textContent, '320');
  assert.equal($('memAssocCnt').textContent, '2');
  assert.match($('memMlDaemonBar').textContent, /智能防抖服务：debouncer-small 已加载 · 已判 9 次 · RSS 42\.5 MB/);

  // 6 filter pills rendered; 2 cards visible under 'all'
  assert.equal($('recallFilterBar').children.length, 6);
  assert.equal($('recallLogList').children.length, 2);
  const firstCardText = allText($('recallLogList').children[0]);
  assert.match(firstCardText, /群 星海茶话会 \(123456\)/);
  assert.match(firstCardText, /👤 人物查询/);
  assert.match(firstCardText, /⚡ 同轮缓存/);
  assert.match(firstCardText, /✂️ 预算裁剪/);
  assert.match(firstCardText, /⚠️ 索引降级/);
  assert.match(firstCardText, /🤫 查后未插话/);
  assert.match(firstCardText, /对象: 小明<script>/);
  assert.match(firstCardText, /目的: 人物介绍/);
  assert.match(firstCardText, /返回：人物Wiki 1 · 长期记忆 5/);
  assert.match(firstCardText, /第4条命中摘要/);
  assert.doesNotMatch(firstCardText, /第5条命中摘要/);

  // Click expand button -> shows all 6 items
  const expandBtn = $('recallLogList').children[0].children.at(-1);
  assert.match(expandBtn.textContent, /展开全部 6 条/);
  expandBtn.click();
  assert.match(allText($('recallLogList').children[0]), /第6条命中摘要/);

  // Filter by layer2_cue -> shows only private cue card with resolved nickname
  $('recallFilterBar').children[5].click();
  assert.equal($('recallLogList').children.length, 1);
  assert.match(allText($('recallLogList').children[0]), /私聊 小明<img onerror=1> \(10009\)/);

  // Save memory settings enforces vectorless defaults
  await ctx.saveMemorySettings();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0][0], 'qq_config_update');
  assert.equal(savedPayloads[0][1].assocEnabled, false);
  assert.equal(savedPayloads[0][1].assocExtraSlots, 0);
  assert.equal(savedPayloads[0][1].memoryAuditMode, 'cloud');
  assert.equal(savedPayloads[0][1].memoryEmbeddingSyncEnabled, false);
  assert.equal(savedPayloads[0][1].assocAutoRebuild, false);
  assert.equal(savedPayloads[0][1].weeklyAuditCandidateMode, 'vectorless');
  assert.equal(savedPayloads[0][1].weeklyAuditVectorlessShadow, false);
});

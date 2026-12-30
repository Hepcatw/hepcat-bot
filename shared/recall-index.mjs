// A local inverted index over Chinese bigrams, words and a small set of
// addressable attributes. SQLite remains the only store. The index can be
// rebuilt from active facts, including rows imported outside saveMemory().
import { tokenize, singleRecallTerm, stripLeadingMemoryTs, parseValidityDateToMs, rowMatchesWindow } from "./memory-v2-helpers.mjs";
import { inSavepoint, rowsOf } from "./sqlite-helpers.mjs";
import { accessEpoch } from "./memory-access.mjs";
import { involvesBlockedUser, scopePeer } from "./memory-privacy.mjs";

const attributes = [
  ["称呼", /称呼|叫[我他她]|喊[他她]|称[他她](?:为|作)|怎么叫|叫什么|喊我|喊什么|怎么喊|怎么称|如何叫|昵称|绰号|外号|别名|小名|叫啥|名字/],
  ["生日", /生日|生辰|诞辰|出生日期|几月几号生|哪天生|吹蜡烛|庆生/],
  ["居住地", /现居|常住|住在|住哪|住址|住的地方|在哪(?:里|儿)?住|在哪(?:里|儿)?生活|搬到|搬去了?|定居|常驻|所在城市|哪座城市|哪个城市|居住|落脚|安家|坐标/],
  ["籍贯", /籍贯|老家|家乡|故乡|哪(?:里|儿)人|出生地|来自哪|哪里出生|(?:打|从)哪(?:里|儿)?来|是[\u4e00-\u9fff]{2,6}人(?:[，。！, ]|$)|从小在.{1,10}长大/],
  ["职业", /职业|工作是|工作内容|干什么工作|什么工作|谋生|换了?份工作|从事|干什么的|做什么工作|做啥工作|做哪行|干哪行|哪一行|岗位|工程师|程序员|设计师|老师|医生|教师|会计|护士|律师/],
  ["学校", /学校|毕业于|毕业院校|大学|学院|本科|硕士|读研|读博|在哪(?:里|儿)?(?:读书|上学|念书|读的|念的)|母校|哪所|就读/],
  ["饮品", /茶饮|饮料|饮品|喝什么|喝啥|爱喝|喜欢喝|惯喝|常喝|想喝|点什么喝|喝哪|咖啡(?!馆|店|厅|屋|街)|奶茶(?!店|铺)|美式|拿铁|乌龙茶|绿茶|红茶|可乐|果汁|柠檬水/],
  ["口味", /口味|爱吃|喜欢吃|吃什么|吃啥|吃哪|好吃的|菜系|美食|最爱吃|吃辣|微辣|不辣|辣度|甜食|火锅|川菜|粤菜/],
  ["忌口", /忌口|不吃|不能吃|不碰|不喝|别放|不要放|不爱吃|不能碰|要避开|不喜欢吃|不能喝|不能点/],
  ["过敏", /过敏|过敏原|过敏源|不耐受/],
  ["兴趣", /爱好|兴趣|业余|空闲|闲暇|平时喜欢|有空.*做|休闲|消遣|喜欢做什么|爱干嘛|常干嘛|摄影|徒步|绘画|钓鱼|烘焙|攀岩|爬山|跑步/],
  ["宠物", /宠物|养了|养着|养的|养什么|养猫|养狗|猫咪|狗狗|毛孩子|铲屎官|猫叫|狗叫/],
  ["乐器", /乐器|吉他|贝斯|钢琴|小提琴|古筝|架子鼓|萨克斯|笛子/],
  ["游戏", /游戏|在玩|玩啥|玩什么|玩哪|打本|团本|开黑|开荒|开团|诛仙|王者荣耀/],
  ["时间", /时间|几点|哪(?:一)?[天晚日]|周几|星期几|礼拜几|什么时候|几号见|何时|几时|日期|(?:周|星期|礼拜)[一二三四五六日天末]|[一二两三四五六七八九十\d]+点|[0-2]?\d[:：]\d\d/],
  ["地点", /地点|碰头|哪(?:里|儿)见|在哪(?:里|儿)?.{0,4}(?:见|碰面|集合|会合|等)|见面.{0,4}哪|集合.{0,4}哪|在.{1,15}(?:见面|碰面|集合|会合|等你|等我)|(?:见面|集合)位置/],
  ["待办", /待办|还没|未完成|提醒|别忘了|还得|要记得|什么没做|剩下什么|还欠着|没(?:有)?(?:干|办|写|做|交|搞|弄)完|没处理/],
  ["语言", /语言|会说|方言|外语|英语|日语|法语|西班牙语/],
  ["颜色", /颜色|色系|什么色|哪种色|(?:红|蓝|绿|黑|白|紫|粉|黄|橙)色/],
  ["技术", /技术栈|编程|写代码|框架|开发语言|程序语言|python|javascript|typescript|rust|java\b/i],
  ["交通", /交通(?!大学|学院|工程)|出行|怎么去|坐什么车|怎么上班|通勤|代步|地铁|骑车|骑行|自行车|电瓶车|电动车|共享单车|开车|班车|公交|自驾/],
  ["公司", /公司|工作单位|企业|供职|入职|单位名称|就职于/],
  ["电影", /电影|影片|片名|电影院|影迷/],
  ["睡觉", /入睡|几点睡|睡觉|就寝|上床睡|睡着/],
  ["起床", /起床|起得早|早起|几点起|几点醒|醒来/],
];
export function fieldsIn(text) {
  const value = stripLeadingMemoryTs(String(text || ""));
  const fields = attributes.filter(([,re]) => re.test(value)).map(([key]) => key);
  for (const [name, ask, evidence] of details) {
    if (ask.test(value) || evidence.test(value)) fields.push(name);
  }
  // A question about someone's birthday is not a question about all dates.
  if (fields.length > 1 && /生日|生辰|出生|庆生/.test(value) && !/约|见面|开会/.test(value)) {
    return fields.filter(f => f !== "时间");
  }
  return fields;
}

// Use single-valued keys only for unambiguous assertions. Interests, tastes
// and named events may legitimately have several simultaneous answers.
export function singleFactKey(text) {
  const body = stripLeadingMemoryTs(text);
  if (/[?？]|以前|曾经|之前|去年|原来|听说|据说|可能|如果|假如|不是|朋友|同事|同学|(?:他|她)的|暂住|短期|临时|出差|以后打算|准备搬|想搬|计划搬/.test(body)) return "";
  if (/[。；;，,].{2,}/u.test(body)) return "";
  if (/(?:现居|常住|常驻|住在|定居|搬到|搬去了?|居住在)/.test(body)) return "居住地";
  if (/(?:生日|生辰|出生日期).{0,6}\d/.test(body)) return "生日";
  if (/(?:叫我|称呼我|我的昵称是|昵称改成|别名改成)/.test(body)) return "称呼";
  if (/(?:籍贯|老家|家乡)(?:是|在|为)/.test(body)) return "籍贯";
  return "";
}

// Generic attributes such as a name or a time must describe the same
// subject/action as in the question. Distinct clauses can ask for two facts.
const eventKinds = [
  /打本|团本|开荒|开团|打团|副本/, /见面|碰头|会合|集合|碰面/, /开会|会议|例会/,
  /吃饭|聚餐|晚餐|午餐/, /交稿|交方案|提交|截止/, /起床|早起|几点起|几点醒|醒来/,
  /入睡|几点睡|睡觉|就寝|睡着/, /入职|到岗|报到/, /毕业|入学|开学/,
  /上班|开工|打卡/, /下班|收工/, /开黑|组队/, /爬山|登山|徒步/, /航班|飞机|起飞/, /火车|动车|高铁/,
];
const namedEntities = [
  /宠物|猫|狗|仓鼠|兔子|毛孩子/, /公司|企业|单位/, /学校|大学|学院|母校/, /医院|诊所|医学院/,
  /游戏|角色|公会|战队/, /电影|影片/, /朋友|同事|同学|弟弟|哥哥|爸爸|妈妈|姐姐|妹妹/,
];

// A shared topic is insufficient when the question asks for a specific
// measurement, identifier or object. Apply these constraints to every source,
// including vector neighbours. A year of birth can support an age estimate.
const details = [
  ["年龄", /几岁|多大(?:年纪|了|$|[？?])|年龄/, /(?:岁|个月大|出生于?\s*\d{4}|(?:19|20)\d\d年.{0,10}(?:生|出生))/],
  ["出生年份", /哪(?:一)?年(?:出生|生的)|出生年份|生于哪年/, /(?:出生于?\s*(?:19|20)\d\d|(?:19|20)\d\d(?:年|[-./]).{0,12}(?:出生|生的))/],
  ["楼层", /几楼|几层|楼层|哪层/, /[一二三四五六七八九十百零两\d]+(?:楼|层)|底楼|顶层|顶楼/],
  ["楼栋", /哪(?:栋|幢)|几号楼/, /(?:号楼|栋|幢)/],
  ["身高", /身高|多高|多少厘米/, /身高|\d+(?:[.]\d+)?(?:米|厘米|cm)|一米[五六七八九\d]/i],
  ["体重", /体重|多重|多少斤/, /体重|公斤|千克|斤|\d+\s*kg/i],
  ["价格", /多少钱|价(?:格|钱)|花了多少/, /价格|价钱|块钱|元钱|\d+(?:元|块|万)|[¥￥$]\s*\d/],
  ["下班", /下班|收工/, /下班|收工/],
  ["数量", /(?:几|多少)(?:只|条|头|个|套|辆|台|次)/, /[一二三四五六七八九十百零两\d]+(?:只|条|头|个|套|辆|台|次)/],
  ["茶类", /(?:什么|哪种|哪款|啥)茶/, /茶(?!馆|楼|店|铺|艺|几|园|室|社)|乌龙|普洱|龙井|铁观音|毛尖|白毫银针|大红袍/],
  ["咖啡类", /(?:什么|哪种|哪款|啥)咖啡/, /咖啡(?!馆|店|厅|屋|街)|拿铁|美式|卡布奇诺|澳白|摩卡/],
];
const animalKinds = [/猫|喵星人/, /狗|犬|汪星人/, /仓鼠/, /兔子/];

function subjectMatcher(query, fields) {
  const event = fields.includes("时间") && eventKinds.find(re => re.test(query));
  const named = fields.includes("称呼") && namedEntities.find(re => re.test(query));
  const multiple = /[、，,和与及]|还有|分别是/.test(query) && fields.length>1;
  const required = multiple ? [] : details.filter(([,ask])=>ask.test(query)).map(([,,evidence])=>evidence);
  const animal = !multiple && animalKinds.find(re=>re.test(query));
  const count = !multiple && query.match(/(?:几|多少)([只条头个套辆台次])([\u4e00-\u9fff]{0,5})/);
  const counted = count ? count[2].replace(/[的呢呀嘛吗来着过了吧啊]+$/,"") : "";
  const object = !multiple && query.match(/(?:什么|哪(?:一)?[双件种款部把台辆本首]?|啥)(鞋|衣服|帽子|车|书|歌|乐器|手机|相机|电脑|品牌|牌子)(?:[呢啊呀吗了的？?。，, ]|$)/)?.[1];
  const personName = fields.includes("称呼") && !named && !multiple;
  return (row,hits) => {
    const body = stripLeadingMemoryTs(row.content);
    if (required.some(re => !re.test(body))) return false;
    if (animal && !animal.test(body)) return false;
    if (count && !body.includes(count[1])) return false;
    if (counted && !animal && !body.includes(counted)) return false;
    if (object && !body.includes(object)
      && !(object === "乐器" && hits.includes("乐器"))
      && !(object === "书" && /《.+》/.test(body))
      && !(object === "车" && hits.includes("交通"))) return false;
    if (personName && !/(?:叫|称呼|喊)[我他她]|(?:^|我的)(?:别名|外号|昵称)/.test(body)
      && namedEntities.some(re => re.test(body))) return false;
    if (named && !multiple && !(named.test(body) && /叫|名为|名字|昵称|取名|外号|名叫|称作/.test(body))) return false;
    if (event && !multiple && !event.test(body)) return false;
    if (fields.includes("兴趣") && !multiple && !hits.includes("兴趣")) return false;
    return true;
  };
}

function indexTerms(row) {
  const body = stripLeadingMemoryTs(row.content);
  const parts = [row.subject, row.about_name, body, row.tags].filter(Boolean).join(" ");
  // The separate namespace keeps single-character lookups exact without
  // changing bigram scores, token overlap or multi-character query cost.
  const chars = [...new Set(body)].filter(singleRecallTerm).map(c => "~" + c);
  return new Set([...tokenize(parts), ...fieldsIn(body).map(f => "#" + f), ...chars]);
}

export function installRecallIndex(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_terms (
      term TEXT NOT NULL, memory_id INTEGER NOT NULL, PRIMARY KEY(term,memory_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_terms_id ON memory_terms(memory_id);
    CREATE INDEX IF NOT EXISTS idx_person_facts ON memories(scope,about_qq,obsolete,status,said_at DESC);
    CREATE TABLE IF NOT EXISTS memory_index_pending (memory_id INTEGER PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS recall_insert AFTER INSERT ON memories WHEN new.obsolete=0
      BEGIN INSERT OR IGNORE INTO memory_index_pending VALUES(new.id); END;
    CREATE TRIGGER IF NOT EXISTS recall_change
      AFTER UPDATE OF content,subject,about_name,tags,obsolete ON memories
      BEGIN
        DELETE FROM memory_terms WHERE memory_id=old.id;
        INSERT OR IGNORE INTO memory_index_pending SELECT new.id WHERE new.obsolete=0;
      END;
    CREATE TRIGGER IF NOT EXISTS recall_delete AFTER DELETE ON memories
      BEGIN
        DELETE FROM memory_terms WHERE memory_id=old.id;
        DELETE FROM memory_index_pending WHERE memory_id=old.id;
      END;
  `);
  if (!db.prepare("SELECT 1 FROM app_meta WHERE key='recall_terms_v2'").get()) {
    inSavepoint(db, () => {
      db.exec(`INSERT OR IGNORE INTO memory_index_pending SELECT id FROM memories WHERE obsolete=0;
        INSERT OR IGNORE INTO app_meta(key,value) VALUES ('recall_terms_v2','1');`);
    });
  }
}

// A connection can skip a prefix only after it verified that every entry
// there was either indexed or temporarily inaccessible. The real queue
// keeps the original positive IDs, including after restart or rollback.
const pendingWalks = new WeakMap();
const firstPending = Number.MIN_SAFE_INTEGER;
function pendingWalk(db) {
  let state = pendingWalks.get(db);
  if (state) return state;
  state = {after:firstPending,epoch:null,version:null,readVersion:db.prepare("PRAGMA data_version")};
  // SQL from this connection can change an old, already deferred row
  // without changing data_version (including INSERT OR IGNORE on pending).
  // These TEMP triggers and the cursor disappear when the connection closes.
  db.function("recall_revisit",id=>{
    if (id <= state.after) state.after = id-1;
    return 0;
  });
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS recall_pending_revisit AFTER INSERT ON main.memory_index_pending
      BEGIN SELECT recall_revisit(new.memory_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS recall_eligibility_revisit
      AFTER UPDATE OF scope,about_qq,speaker_qq,quote,content,subject,about_name,tags,obsolete ON main.memories
      WHEN EXISTS (SELECT 1 FROM memory_index_pending WHERE memory_id=new.id)
      BEGIN SELECT recall_revisit(new.id); END;
  `);
  pendingWalks.set(db,state);
  return state;
}

function scannedThrough(state) {
  if (!state) return firstPending;
  const epoch = accessEpoch();
  const version = state.readVersion.get().data_version;
  // Also catch a change by a different process, including imports using
  // SQLite directly. A policy change can make the entire prefix eligible.
  if (epoch!==state.epoch || version!==state.version) {
    state.after = firstPending;
    state.epoch = epoch;
    state.version = version;
  }
  return state.after;
}

// Page *queue IDs* before filtering. A restricted prefix therefore costs at
// most one visit per record, and orphans don't require a separate full scan.
// Return the number examined, so the existing warmup yields after each page
// and continues past a page containing only restricted entries.
export function syncRecallIndex(db, maxBatches = 1) {
  const nested = db.isTransaction===true;
  // Creating a TEMP trigger in an outer transaction would let a rollback
  // remove it while the JS cursor survives. Delay installation until commit.
  const state = nested ? pendingWalks.get(db) : pendingWalk(db);
  const hasNext = db.prepare("SELECT 1 FROM memory_index_pending WHERE memory_id>? LIMIT 1");
  if (!hasNext.get(scannedThrough(state))) return 0;
  const batch = db.prepare(`SELECT p.memory_id,m.id,m.subject,m.about_name,m.content,m.tags,m.obsolete,
      CASE WHEN m.id IS NULL THEN EXISTS(
        SELECT 1 FROM memories a WHERE a.id=p.memory_id AND a.obsolete=0
      ) ELSE 0 END AS deferred
    FROM memory_index_pending p LEFT JOIN accessible_facts m ON m.id=p.memory_id
    WHERE p.memory_id>? ORDER BY p.memory_id LIMIT 128`);
  const write = db.prepare("INSERT OR IGNORE INTO memory_terms(term,memory_id) VALUES (?,?)");
  const done = db.prepare("DELETE FROM memory_index_pending WHERE memory_id=?");
  let count = 0, after;
  for (let i=0; i<maxBatches; i++) {
    const page = inSavepoint(db, () => {
      const rows = batch.all(after ?? scannedThrough(state));
      for (const row of rows) {
        if (row.deferred) continue;
        if (row.id!=null && !row.obsolete) for (const term of indexTerms(row)) write.run(term, row.id);
        done.run(row.memory_id);
      }
      return rows;
    });
    if (!page.length) break;
    after = page.at(-1).memory_id;
    // A containing transaction could still roll back these writes.
    if (!nested) {
      state.after = after;
      after = undefined;
    }
    count += page.length;
    if (page.length < 128) break;
  }
  return count;
}

// Rank across the full postings list. Only materialize a small number of
// eligible rows for BM25. If a page is filtered out (wrong room, out of date,
// opted out), keep walking rather than treating a page boundary as a cutoff.
export function indexedCandidates(db, {plan,scopes,query,columns,limit,excludeDiary,stats,onPending}) {
  // Reads must not wait for a writer. Merge the tail directly until short
  // background batches publish the equivalent postings. Compute IDF on the
  // accessible corpus for these scopes, not on the already matched page.
  const scopeSql = `m.scope IN (${scopes.map(()=>"?").join(",")}) AND m.obsolete=0
    AND m.superseded_by=0 AND coalesce(m.compressed_into,0)=0
    ${excludeDiary ? "AND m.source!='diary' AND m.subject!='空间日记'" : ""}`;
  const queryTerms = new Set(plan.terms);
  const tail = new Map();
  const pending = db.prepare(`SELECT ${columns} FROM memory_index_pending p CROSS JOIN accessible_facts m
    ON m.id=p.memory_id WHERE p.memory_id>? AND ${scopeSql}`);
  const df = new Map();
  if (stats) {
    stats.total = db.prepare("SELECT COUNT(*) n FROM accessible_facts m WHERE "+scopeSql).get(...scopes).n;
    const freq = db.prepare(`SELECT t.term,COUNT(*) n FROM memory_terms t
      CROSS JOIN accessible_facts m ON m.id=t.memory_id WHERE t.term IN (${plan.terms.map(()=>"?").join(",")})
        AND ${scopeSql} GROUP BY t.term`);
    for (const {term,n} of freq.all(...plan.terms,...scopes)) df.set(term,n);
    stats.df = df;
  }
  let hasPending=false;
  for (const row of rowsOf(pending,scannedThrough(pendingWalks.get(db)),...scopes)) {
    hasPending=true;
    let any=false;
    for (const term of indexTerms(row)) if (queryTerms.has(term)) {
      df.set(term,(df.get(term)||0)+1);
      any=true;
    }
    if (any && plan.eligible(row) && (!plan.isQuestion || plan.relevant(row,plan.signals(row)))) tail.set(row.id,row);
  }
  if (hasPending) onPending?.();
  const users = [...plan.users].slice(0,64);
  const userOrder = users.length ? `(m.about_qq IN (${users.map(()=>"?").join(",")})) DESC,` : "";
  // Drive the join from the term index. SQLite otherwise tends to read every
  // record in the room, even when searching for one rare name.
  const ids = rowsOf(db.prepare(`SELECT t.memory_id FROM memory_terms t
    CROSS JOIN accessible_facts m ON m.id=t.memory_id
    WHERE t.term IN (${plan.terms.map(()=>"?").join(",")})
      AND m.scope IN (${scopes.map(()=>"?").join(",")}) AND m.obsolete=0 AND m.superseded_by=0
      ${excludeDiary ? "AND m.source!='diary' AND m.subject!='空间日记'" : ""}
    GROUP BY t.memory_id
    ORDER BY (instr(m.content,?)>0) DESC,
      (length(m.about_name)>=2 AND instr(?,m.about_name)>0) DESC,
      ${userOrder} count(*) DESC,(m.tier=0) DESC,m.said_at DESC,m.id DESC`),
    ...plan.terms,...scopes,query,query,...users);
  const target = Math.max(96,limit*6);
  const rows = [];
  let page = [];
  const flush = () => {
    if (!page.length) return;
    const data = db.prepare(`SELECT ${columns} FROM memories WHERE id IN (${page.map(()=>"?").join(",")})`).all(...page);
    const byId = new Map(data.map(r=>[r.id,r]));
    for (const id of page) {
      const r = byId.get(id);
      if (!r || !plan.eligible(r)) continue;
      if (plan.isQuestion && !plan.relevant(r,plan.signals(r))) continue;
      tail.delete(id);
      rows.push(r);
    }
    page = [];
  };
  for (const {memory_id} of ids) {
    page.push(memory_id);
    if (page.length >= target) flush();
    if (rows.length >= target) break;
  }
  flush();
  return rows.concat([...tail.values()]);
}

export function recallPlan({query, participantIds=[], whereKey="", noMemSet, excludeSet, win, now, includeObsolete, excludeDiary}) {
  const users = new Set((Array.isArray(participantIds) ? participantIds : []).filter(Boolean).map(String));
  const fields = fieldsIn(query);
  const single = singleRecallTerm(query);
  const terms = single ? ["~" + single] : [...new Set([...fields.map(f=>"#"+f), ...tokenize(query)])].slice(0,128);
  const group = String(whereKey || "").startsWith("group:");
  const privatePeer = scopePeer(whereKey);
  const quantity = String(query).replace(/(?:了|过|有|这|那|前|近|每隔|再过|过了|好|十)几(?=[个只件次杯位条天周月年分钟小时本台辆块张瓶袋份场家种套])/gu,"");
  const isQuestion = /[?？]|哪|怎么|多少|什么|啥|几|还记得|是否|谁|何时|如何|多大|多高|多重|吗[呀啊呢。!！]*$/.test(quantity);
  const sameSubject = subjectMatcher(query,fields);
  const needsFact = isQuestion && fields.length && !/玩笑|玩梗|听说|传闻|据说|猜测/.test(query);
  const nameMentioned = row => [row.about_name, row.subject].some(n => n && n.length>=2 && query.includes(n));
  function eligible(row) {
    if (single && !stripLeadingMemoryTs(row.content).includes(single)) return false;
    const uid = String(row.about_qq || scopePeer(row.scope));
    if (involvesBlockedUser(row,noMemSet) || excludeSet.has(uid) || excludeSet.has(scopePeer(row.scope))) return false;
    if (group && row.scope !== whereKey && !(row.scope === "global" && !uid && !row.speaker_qq)) return false;
    if (privatePeer && row.scope !== whereKey && row.scope !== "global" && row.scope !== "user:"+privatePeer) return false;
    if (privatePeer && row.scope === "global" && uid && uid !== privatePeer) return false;
    if (users.size && uid && !users.has(uid) && !nameMentioned(row)) return false;
    if (excludeDiary && (row.source==="diary" || row.subject==="空间日记")) return false;
    if (!includeObsolete && (row.obsolete || row.superseded_by || row.compressed_into)) return false;
    if (needsFact && row.status && row.status !== "fact") return false;
    if (win && !rowMatchesWindow(row,win,now)) return false;
    if (!includeObsolete && !win) {
      const start = parseValidityDateToMs(row.valid_from,now,false);
      const end = parseValidityDateToMs(row.valid_until,now,true);
      if ((start && start>now) || (end && end<now)) return false;
    }
    return true;
  }
  function signals(row) {
    const present = fieldsIn(row.content);
    const hits = fields.filter(f=>present.includes(f));
    const named = nameMentioned(row);
    const target = String(row.about_qq || scopePeer(row.scope));
    const personal = users.has(target);
    const key = singleFactKey(row.content);
    return { hits, named, target, personal, key,
      bonus:(named ? 3 : 0) + (personal ? 1 : 0) + 4 * hits.length
        + (row.status === "fact" ? 0.5 : 0) + (key && hits.includes(key) ? 1 : 0) };
  }
  function relevant(row, sig) {
    if (!isQuestion) return true;
    if (!sameSubject(row,sig.hits)) return false;
    if (!fields.length) return true;
    if (!sig.hits.length) return false;
    if (fields.includes("地点") && !sig.hits.includes("地点") && !fields.includes("时间")) return false;
    if (fields.includes("忌口") && !fields.includes("过敏") && !sig.hits.includes("忌口")) return false;
    if (fields.includes("过敏") && !fields.includes("忌口") && !sig.hits.includes("过敏")) return false;
    if (fields.includes("时间") && !fields.includes("地点") && !fields.includes("兴趣") && !sig.hits.includes("时间")) return false;
    return true;
  }
  return { users, terms, fields, isQuestion, eligible, signals, relevant };
}

export function selectEvidence(rows, plan, limit, {historical = false} = {}) {
  const chosen = [];
  const subjects = new Set(), contents = new Set(), covered = new Set();
  const pending = [];
  const named = new Set(rows.filter(r => r._named && r._target).map(r=>r._target));
  const fresh = new Map();
  if (!historical) for (const r of rows) {
    if (!r._key || !r._target || r.status !== "fact") continue;
    const k = r._target + "/" + r._key;
    const before = fresh.get(k);
    const at = row => row.said_at || row.created_at || 0;
    if (!before || at(r)>at(before) || (at(r)===at(before) && r.id>before.id)) fresh.set(k,r);
  }
  for (const r of rows) {
    if (named.size && r._target && !named.has(r._target)) continue;
    const k = r._target + "/" + r._key;
    if (fresh.has(k) && fresh.get(k).id !== r.id) continue;
    const body = r._target + "/" + stripLeadingMemoryTs(r.content);
    if (contents.has(body)) continue;
    contents.add(body);
    const keys = (r._fields || []).map(f => (r._target || "") + "/" + f);
    if (plan.isQuestion && keys.length && keys.every(f => covered.has(f))) pending.push(r);
    else {
      chosen.push(r);
      for (const f of keys) covered.add(f);
      if (r._target) subjects.add(r._target);
    }
    if (chosen.length >= limit) break;
  }
  if (chosen.length < limit && pending.length) {
    for (const r of pending) {
      if (!historical && r._key && subjects.has(r._target)) continue;
      chosen.push(r);
      if (chosen.length >= limit) break;
    }
  }
  return chosen;
}

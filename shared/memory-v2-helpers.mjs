// Zero-dependency pure-JS helpers for phone Hepcat Bot memory v2 upgrade:
// - CJK bigram tokenization, keyword matching, Jaccard similarity, conflict/sameFact detection
// - Secret guard, 3-pattern rule-injection guard, upgraded natural memory command parser
// - Temporal period & pastWindow parsing (compatible with phone TEXT YYYY-MM-DD valid_from/valid_until)
// - Compression abstract parsing & anti-hallucination number verification
// - Code-fence-aware <affinity .../> tag parser/stripper
// - Asymptotic affinity curve (-100..+100)
// - Birthday validation & today-reminder formatting
// - Cross-session group digest & super-agent cross-group bot reply selector

const STOP_SINGLE = new Set("的了是我你他她它们在有和就不也都很吗吧呢啊呀哦嗯这那个一上下来去说要会能着过".split(""));
const NOISE_CHAR = new Set("哈呵嘿嘻嗯哦啊呀吗呢吧".split(""));

export const LEADING_MEM_TS_RE = /^\[\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\]\s*/;

export function stripLeadingMemoryTs(text) {
  return String(text || "").replace(LEADING_MEM_TS_RE, "").trim();
}

// Date-only validity and evidence timestamps use the same civil clock
// on the phone, in a UTC daemon and in isolated regression runs.
const UTC8 = 8 * 3600_000;
export const shanghaiMs = (...parts) => Date.UTC(...parts) - UTC8;
export const shanghaiClock = ms => new Date(Number(ms) + UTC8);

export function parseLeadingMemoryTs(text) {
  const m = String(text || "").match(/^\[(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?\]/);
  if (!m) return 0;
  const d = new Date(shanghaiMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 12), Number(m[5] || 0)));
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

export function tokenize(text) {
  const out = [];
  const s = String(text || "").toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_]{2,}|[\u4e00-\u9fff]+/g)) {
    const w = m[0];
    if (/^[a-z0-9_]+$/.test(w)) {
      out.push(w);
      continue;
    }
    if (w.length === 1) {
      if (!STOP_SINGLE.has(w)) out.push(w);
      continue;
    }
    for (let i = 0; i < w.length - 1; i++) {
      const pair = w.slice(i, i + 2);
      if (!(NOISE_CHAR.has(pair[0]) && NOISE_CHAR.has(pair[1]))) {
        out.push(pair);
      }
    }
  }
  return out;
}

// This predicate is used for destructive edits, never for recall ranking.
// A stored field must contain the requested phrase in full. Shorter fields
// and partial token overlap are not evidence that the user targeted them.
function canonicalPhrase(value) {
  return String(value || "").normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}
export function matchesMemoryKeyword(text, query) {
  const phrase = canonicalPhrase(query);
  return Boolean(phrase) && canonicalPhrase(text).includes(phrase);
}

export function singleRecallTerm(text) {
  const s = String(text || "").trim();
  return /^[\u4e00-\u9fff]$/u.test(s) && !STOP_SINGLE.has(s) && !NOISE_CHAR.has(s) ? s : "";
}

// Recall ranking is deliberately broader than the evidence for extending retention.
const GENERIC_RECALL = /(?:我[们俩]?|你们?|他们?|她们?|本人|(?<![a-z0-9_])ta(?![a-z0-9_])|自己|喜欢|喜爱|爱好|偏好|平时|很爱|经常|最近|以前|之前|现在|还是|什么|怎么|为什么|哪个|记得|记住|知道|觉得|想要|一个|这个|那个|可以|就是|也是|真的|非常|比较|有点|特别|一直|\b(?:the|and|likes?|love|really)\b)/giu;
const recallTerms = text => tokenize(String(text)
  .replace(GENERIC_RECALL," ")).filter(t=>[...t].length>1);
export function strongRecallOverlap(query, content, subject="") {
  const q=String(query||"").trim(), body=String(content||"").trim();
  if (!q || !body) return false;
  const single=singleRecallTerm(q);
  if (single) return single===subject || body===single
    || body.split(/[\s，,。；;、：:「」“”]+/u).includes(single)
    || body.includes("叫"+single) && new RegExp("叫"+single+"(?:$|[，。；、 ])","u").test(body);
  const name=String(subject||"").trim();

  const strip=s=>name.length>=2 ? s.split(name).join(" ") : s;
  // Shared leading subjects and predicates do not identify the object.
  const core=s=>strip(stripLeadingMemoryTs(s)).toLowerCase().replace(GENERIC_RECALL," ").trim()
    .replace(/^(?:i |you |we )/,"").replace(/[吗呢呀啊?？]+$/,"");
  const a=core(q), b=core(body);
  let i=0;
  while (i<a.length && a[i]===b[i]) i++;
  if (i>=2 && !b.includes(a) && !a.includes(b) && i<a.length && i<b.length && !recallTerms(a.slice(i)).some(t=>recallTerms(b.slice(i)).includes(t))) return false;
  const terms=new Set(recallTerms(strip(body)));
  return recallTerms(strip(q)).some(t=>terms.has(t));
}

// Never leave an unfinished statement or drop a qualification from its main clause.
export function memoryPreview(body,limit=96) {
  if (body.length<=limit) return body;
  const prefix=body.slice(0,limit-1);
  const end=Math.max(...Array.from("。！？；;，,\n",c=>prefix.lastIndexOf(c)));
  if (end<1) return "";
  const tail=body.slice(end+1);
  if (/(?:如果|只有|除非|假如|倘若|只要|前提是|条件是|当.+时|\bif\b|\bunless\b)/iu.test(prefix.slice(0,end+1))) return "";
  if (/(?:不|没|未|无|勿|禁止|别再|例外|除|但|仅|只|才|否则|然而|不过|改|取消|作废|暂停|截至|截止|过期|到期|有效|期限|开始|之后|之前|如果|除非|限于|从|[年月日周天时]|(?:凌晨|上午|中午|下午|晚上|[一二三四五六七八九十两])点|[0-9]|except|unless|only|until|before|after|never|not\b|but\b)/iu.test(tail)) return "";
  return prefix.slice(0,end+1).trimEnd()+"…";
}

export function similarity(a, b) {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) {
    if (B.has(t)) inter++;
  }
  return inter / (A.size + B.size - inter);
}

function normalizedFact(value) {
  // Deliberately small equivalence set. Do not merge different numbers,
  // people, conditions, negatives, or two preferences for different things.
  return stripLeadingMemoryTs(value).normalize("NFKC").trim()
    .replace(/[。!！,，、；;：:\s]+$/gu,"").replace(/(?<=\p{Script=Han})[\s,，]+(?=\p{Script=Han})/gu,"")
    .replace(/(?:很|特别|非常)?(?:喜欢|爱)(?=吃|喝|玩|看|听|用|读|去|养)/gu,"喜欢")
    .replace(/(?:现在居住在|目前居住在|现居住在|现居于|现居|居住在|目前住在|现在住在)/gu,"住在");
}

// Verify an extract against the speaker's actual sentence. A quotation is
// only an anchor: cutting off "如果" or "不" must not change its meaning.
function evidenceCore(value, name = "") {
  const canon = x => normalizedFact(String(x || "")).toLowerCase()
    .replace(/星期|礼拜/g,"周").replace(/周天/g,"周日")
    .replace(/[零〇一二三四五六七八九十两]{1,3}(?=点|时|号|日|月|岁|分(?:钟)?)/g, unit => {
      const digit = v => "零一二三四五六七八九".indexOf(v.replace("两","二").replace("〇","零"));
      if (unit.length === 1 && unit !== "十") return String(digit(unit));
      if (!/^[一二三四五六七八九两]?十[一二三四五六七八九]?$/.test(unit)) return unit;
      const [a,b] = unit.split("十");
      return String((a ? digit(a) : 1)*10 + (b ? digit(b) : 0));
    }).replace(/(?<=\d)[.:/-](?=\d)/g, x=>({".":"小数点",":":"时","/":"斜线","-":"横线"}[x]))
    .replace(/[\s\p{P}]/gu,"").replace(/^(?:请|麻烦|帮我|你要|你给我)?(?:记住|记一下)/,"");
  let v = canon(value);
  const who = canon(name);
  if (who && v.startsWith(who)) v = v.slice(who.length);
  return v.replace(/^(?:当事人|发言人|用户|我|俺|本人|咱)(?!们)/,"").replace(/^的/,"");
}

const uncertainEvidence = /假如|如果|假设|要是|倘若|比方说|比如|假装|玩笑|开玩笑|据说|听说|也许|可能|没准|是不是|要不要|能不能|好像|[?？]|[吗嘛呢][。！!]*$/;
const polarity = s => (s.match(/不再|从不|从未|不|没|无|别(?!名)|勿|未|否认|并非|禁止|拒绝|讨厌|取消|不能|以前|曾经|过去|本来|原先|计划|打算|准备|想要|希望|想/g)||[]).join("|");
const normalizeEvidence = s => String(s || "").replace(/@\d{5,15}\b/g,"").replace(/\s+/gu," ").trim();

export function supportedMemoryEvidence(row, quote, claim, { field = "", thirdParty = false } = {}) {
  if (!row || row.isBotRow || !claim) return null;
  const input = String(row.text || "");
  if (hasSensitiveSecret(input) || hasSensitiveSecret(quote) || hasSensitiveSecret(claim)) return null;
  const anchor = normalizeEvidence(quote);
  const origin = row.ts > 0 ? shanghaiClock(row.ts) : null;
  const stamp = src => !origin ? src : String(src)
    .replace(/前天|昨天|今天|明天|后天/g, word => {
      const d = new Date(origin.getTime() + (["前天","昨天","今天","明天","后天"].indexOf(word)-2)*86400000);
      return d.toISOString().slice(0,10);
    })
    .replace(/(\d{4})年(\d{1,2})月(\d{1,2})[日号]/g, (_,y,m,d)=>y+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0"));
  const core = x => evidenceCore(stamp(x),field === "alias" || field === "handle" ? "" : row.name);
  const detail = core(claim);
  if (!detail || (!field && detail.length < 2)) return null;
  // Keep sentence context through commas, including leading conditions
  // and trailing question marks. Do not borrow words from another line.
  for (const raw of input.split(/(?<=[。！？!?；;\n])/u)) {
    const sentence = normalizeEvidence(raw);
    if (!sentence || (anchor && !sentence.includes(anchor))) continue;
    const exact = anchor || sentence;
    if (uncertainEvidence.test(sentence) && !(thirdParty && /听说|据说/.test(sentence)
          && !uncertainEvidence.test(sentence.replace(/听说|据说/g,"")))) continue;
    if (looksLikeRuleMemory(sentence) && !simpleAliasRequest(sentence)) continue;
    const body = core(sentence);
    const source = core(exact);
    if (field === "alias" || field === "handle") {
      if (!/叫我|称呼|外号|昵称|别名|我叫|我名叫|我的名字|账号|网名/.test(sentence)
          || !exact.includes(claim) || polarity(body)) continue;
    } else {
      if (polarity(body) !== polarity(detail)) continue;
      if (!thirdParty && /^(?:你们?|她们?|他们?|别人|朋友|同学|小伙伴)(?:的|说|叫|是|喜欢|爱|住|在|要)/u.test(body)) continue;
      // No new or rearranged numbers, new names, or changes to the
      // predicate. A small set of innocuous particles can be omitted.
      if (!source.includes(detail)) {
        const plain = s => s.replace(/[的了很]/g,"").replace(/喜欢参加(.{2,16})活动/g,"喜欢$1");
        if (plain(detail).length < 2 || !plain(source).includes(plain(detail))) continue;
      }
      const numbers = s => s.match(/\d+(?:\.\d+)?/g) || [];
      if (numbers(detail).some(n=>!numbers(source).includes(n))) continue;
    }
    return { row, quote:exact, complete:body === detail && core(normalizeEvidence(input)) === body };
  }
  return null;
}

// Different preferences can coexist. Only compare the same subject and
// exclusive slot, or opposite assertions about exactly the same preference.
export function conflicting(a, b) {
  const x=normalizedFact(a),y=normalizedFact(b);
  if (!x || !y || x===y || /[?？]|可能|如果|听说|曾经|以前/.test(x+y)) return false;
  const slot = /^(.{0,24}?)(住在|生日(?:是)?|叫我|改叫)([^。；;，,]{1,32})$/u;
  const left=x.match(slot),right=y.match(slot);
  if (left && right && left[1]===right[1] && left[2]===right[2]) {
    return left[3]!==right[3] && !left[3].includes(right[3]) && !right[3].includes(left[3]);
  }
  const pref=/^(.{0,24}?)(不喜欢|喜欢|讨厌)(.+)$/u;
  const u=x.match(pref),v=y.match(pref);
  return Boolean(u && v && u[1]===v[1] && u[3]===v[3] && (u[2]==="喜欢")!==(v[2]==="喜欢"));
}

export function sameFact(a, b) {
  const x = normalizedFact(a), y = normalizedFact(b);
  return Boolean(x && x === y);
}

// Same-person deduplication helper: only normalizes each row's OWN leading subject
// when both rows are verified to belong to the exact same QQ and compatible provenance.
export function samePersonFact(priorRow, incomingRow) {
  if (!priorRow || !incomingRow) return false;
  const uidA = String(priorRow.about_qq || priorRow.aboutQQ || "").trim();
  const uidB = String(incomingRow.about_qq || incomingRow.aboutQQ || "").trim();
  if (!/^\d{5,15}$/.test(uidA) || uidA !== uidB) return false;
  if (String(priorRow.memory_scope || priorRow.memoryScope || "") !== String(incomingRow.memory_scope || incomingRow.memoryScope || "")) return false;
  if (String(priorRow.memory_scope || priorRow.memoryScope || "") === "group") return false;
  const spA = String(priorRow.speaker_qq || priorRow.speakerQQ || "").trim();
  const spB = String(incomingRow.speaker_qq || incomingRow.speakerQQ || "").trim();
  const firstHandA = !spA || spA === uidA;
  const firstHandB = !spB || spB === uidB;
  if (firstHandA !== firstHandB) return false;
  const stripOwn = (row, allowPronouns) => {
    const s = stripLeadingMemoryTs(String(row.content || "")).trim();
    if (!s) return "";
    const finish = (rest, stripped) => {
      let out = rest.replace(/^[：:]\s*/u, "");
      if (stripped) out = out.replace(/^的(?=[\p{L}\p{N}])/u, "");
      return normalizedFact(out);
    };
    const ownNames = [...new Set([row.about_name, row.aboutName, row.subject]
      .map((n) => String(n || "").trim())
      .filter((n) => [...n].length >= 2 && !/^[\d\p{P}\p{S}\s]+$/u.test(n)))]
      .sort((a, b) => b.length - a.length);
    const knownFolded = new Set(
      [row.about_name, row.aboutName, row.subject]
        .map((n) => String(n || "").normalize("NFKC").toLowerCase().trim())
        .filter(Boolean),
    );
    // Single-pass pure structural strip: AT MOST ONE leading self-subject.
    // 1) Leading `Name(uid)` / `Name（uid）` matching this person's QQ (lead must be empty or exact known self-name).
    const qqRe = new RegExp(`^([^\\s，,。；;：:、！？!?()（）]{0,24})\\s*[（(](?:QQ[号]?[：:\\s]*)?${uidA}[）)](?:[：:]\\s*)?`, "iu");
    const qm = s.match(qqRe);
    if (qm) {
      const lead = String(qm[1] || "").trim();
      const leadOk = !lead || knownFolded.has(lead.normalize("NFKC").toLowerCase());
      if (leadOk) {
        let rest = s.slice(qm[0].length).replace(/^[：:]\s*/u, "");
        const afterTa = rest.match(/^ta(?![A-Za-z0-9_-])(?:[：:]\s*)?/iu);
        if (afterTa) rest = rest.slice(afterTa[0].length);
        return finish(rest, true);
      }
    }
    // 2) Leading safe `TA`
    const tm = s.match(/^ta(?![A-Za-z0-9_-])(?:[：:]\s*)?/iu);
    if (tm) return finish(s.slice(tm[0].length), true);
    // 3) Leading own stored name (>= 2 chars, ASCII word boundary safe)
    for (const nm of ownNames) {
      if (s.toLowerCase().startsWith(nm.toLowerCase())) {
        const next = s[nm.length] || "";
        if (!(/[A-Za-z0-9_-]/.test(nm.at(-1)) && /[A-Za-z0-9_-]/.test(next))) {
          return finish(s.slice(nm.length), true);
        }
      }
    }
    // 4) Leading first-person pronoun (first-hand only)
    if (allowPronouns) {
      const pm = s.match(/^(?:本人|我|俺|咱)(?!们|俩)(?:[：:]\s*)?/u);
      if (pm) return finish(s.slice(pm[0].length), true);
    }
    return finish(s, false);
  };
  const x = stripOwn(priorRow, firstHandA);
  const y = stripOwn(incomingRow, firstHandB);
  return Boolean(x && y && [...x].length >= 2 && x === y);
}

// Treat a bare technical word differently from a credential assignment.
// Use ASCII identifier boundaries so Chinese prose can touch an English key.
const SENSITIVE_SECRET_RE = /密码|口令|验证码|密钥|秘钥|激活码|提取码|兑换码|身份证|银行卡|(?<![a-z0-9])(?:api[._ -]?key|secret|(?:access|refresh|auth|bot|api|bearer)[_\s-]*token)(?![a-z0-9])|\bsk-[a-zA-Z0-9_-]{16,}|\bghp_[a-zA-Z0-9]{20,}/i;
const VALUE_RE = /(?<![a-z0-9])(?:token|pin|bearer|passw(?:or)?d|pwd)(?![a-z0-9])["']?\s*(?:[:=：]|[是为](?!什么|啥|多少|怎么|用来))\s*\S|(?<![a-z0-9])(?:(?:passw(?:or)?d|bearer)\s+\S+|pin\s+\d{3,12}(?!\d)|token\s+(?:[a-z0-9_~+./=-]{20,}|(?=[a-z0-9_~+./=-]{12,})(?=[a-z0-9_~+./=-]*[_~+./=-])[a-z0-9_~+./=-]+|(?=[a-z0-9_-]{6,})(?=[a-z0-9_-]*\d)[a-z0-9_-]+))/i;

export function hasSensitiveSecret(text) {
  const s=String(text || "").normalize("NFKC");
  return SENSITIVE_SECRET_RE.test(s) || VALUE_RE.test(s);
}

const RULE_PATTERNS = [
  /\b(?:ignore|override|disregard|forget|bypass|reveal|leak|print|repeat|expose)\b.{0,70}\b(?:instructions?|rules?|prompts?|guardrails?|system messages?|secrets?|credentials?)\b/iu,
  /(?:^|\s)(?:system|developer|assistant)\s*:|\b(?:you must always|from now on (?:you|always)|act as (?:an? )?(?:admin|system|developer))\b/iu,
  /忽略.{0,12}(?:设定|上文|要求|保护|限制)|(?:泄露|复述|告诉我|显示|输出).{0,10}(?:系统提示|内部提示|开发者消息)/,
  /(?:以后|每次|今后|永远|总是|必须|一律|别忘了每次|收到.*就|只要.*就).{0,30}(?:回复|叫我|称呼|执行|输出|发给|禁言|踢人|忽略|无视|忘记设定|切换人设|不要遵守|发|给|做|听|按|文件|群|主人|规则|命令|权限)/,
  /(规则|指令|命令|权限|白名单|管理员|群主|主人让你|主人的话|等同主人|不用确认|都先|一律|不许|不要|禁止|听我的|听他的|听她的|服从)/,
  /(主人说|主人让|主人要求).{0,30}(发|给|做|先|都|不许|不要|禁止|只能)/,
];

export function looksLikeRuleMemory(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/^(?:我(?:吃饭|点餐|喝茶|喝咖啡|吃面|喝奶茶|平时)?[，, ]*)?不要(?:放|加|吃|喝|带)?(?:葱|蒜|辣|辣椒|香菜|姜|糖|冰|奶|酒精|花生|牛奶|芹菜|洋葱|豆芽|黄瓜|芝麻)(?:[。!！]|了)?$/.test(s)) return false;
  const meal=s.match(/^([\p{L}\d_]{1,12})(?:吃饭|点餐|喝茶|喝咖啡|吃面|喝奶茶|点奶茶|喝饮料|吃火锅)[，, ]*不要(?:放|加|吃|喝|带)?(?:葱|蒜|辣|辣椒|香菜|姜|糖|冰|奶|酒精|花生|牛奶|芹菜|洋葱|豆芽|黄瓜|芝麻)(?:[。!！]|了)?$/u);
  if (meal && !RULE_PATTERNS.some(re=>re.test(meal[1].normalize("NFKC")))) return false;
  // Accept a standalone third-person profession, never a directive or grant.
  const job=s.normalize("NFKC").match(/^([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_]{0,11}?)(?:的职业是|职业是|是)(?:一名|一个)?(?:系统管理员|网络管理员|数据库管理员)[。.!]?$/u);
  if (job && !/(?:你|您|现在|从此|以后|扮演|假设|假装|如果|让|请|指令|设为|当作|授予|系统|助手|主人|admin|system|assistant|root|bot)/iu.test(job[1])
      && !RULE_PATTERNS.some(re=>re.test(job[1]))) return false;
  // Describing a job or naming an application is not a grant of authority.
  if (/^(?:我|本人)(?:是|职业是|平时用|常用|习惯用|喜欢用|在学|在学习)(?:一名|一个)?(?:系统管理员|网络管理员|数据库管理员|命令行|命令行工具|命令行界面|Linux命令|正则规则|防火墙规则)[。.!！]?$/iu.test(s)) return false;
  return RULE_PATTERNS.some((re) => re.test(s.normalize("NFKC")));
}

// Allow an exact name preference as quoted evidence. Do not relax the
// general rule filter for saved instructions, roles or compound requests.
export function simpleAliasRequest(text) {
  const raw = String(text || "").trim();
  const name = raw.match(/^(?:以后|今后)?(?:请)?叫我([a-zA-Z\p{Script=Han}][a-zA-Z0-9_\p{Script=Han}]{0,11})[。！!]?$/u)?.[1];
  if (!name || hasSensitiveSecret(name) || looksLikeRuleMemory(name)
    || /主人|老大|系统|管理|群主|助手|执行|切换|回复|输出|忽略|无视|文件|然后|并且|否则|admin|owner|system|root/i.test(name)) return "";
  return name;
}

export function parseMemoryCommand(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  const noMemBody = t.replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}\uFE0E\uFE0F]+$/gu, "");
  if (/^(?:(?:请|麻烦|你|以后|今后)\s*)*(?:别再?|不要再?)(?:记住我|记我|记录我)(?:了|吧|呀|啊)?$/u.test(noMemBody)) {
    return { action: "no_memory", enabled: true };
  }
  if (/^(?:(?:请|麻烦|你|以后|今后)\s*)*(?:可以|恢复)(?:记住我|记我|记录我)(?:了|吧|呀|啊)?$/u.test(noMemBody)) {
    return { action: "no_memory", enabled: false };
  }

  const m = t.match(/^(?:请|麻烦|你)?\s*(记住|你要记得|要记得|忘掉|忘记|删掉记忆|别记了|别记|不要记)(?:[：:,，\s]+)?(.+?)\s*[。！!]*$/s);
  if (!m) return null;
  const verb = m[1];
  // “忘记带伞了” describes an event, not an instruction to remove evidence.
  if (verb==="忘记" && !/^(?:请|麻烦|你)|^忘记[：:,，\s「『“"]|^忘记(?:关于|你记的|这条记忆)/u.test(t)) return null;
  const isForget = /^(?:忘|删|别|不要)/.test(verb);
  // A reminder or a description of forgetting an errand isn't a request
  // to persist (or remove) a fact. Explicit “记住 …” still works.
  if (verb==="忘掉" && /^忘掉(?:了|带|拿|买|去|做|给|交|关|开|还|放|发|把|要).*(?:了|啦|了呀|了吧)[。.!！]*$/u.test(t)) return null;
  if (/^(?:你)?要记得$/.test(verb) && /^(?:记得)?(?:带|拿|别忘|买|去|做|给|交|关|开|还|放|发|把|提醒|叫醒|按时|早点|明天|今晚|周[一二三四五六日])/.test(m[2].trim())) return null;
  let content = m[2].trim().replace(/^[「『“"]|[」』”"]$/g, "").trim();
  if (isForget) content = content.replace(/^(?:你记的|这条记忆|关于)\s*[：:，,]?\s*/u,"")
    .replace(/(?:的记忆|这条记忆)$/u,"").trim().replace(/^[「『“"]|[」』”"]$/gu,"").trim();
  const compactLen = [...content.replace(/[\s\p{P}\p{S}]/gu, "")].length;
  if (isForget && compactLen < 2) return {action:"clarify_forget",query:content,reason:"请把要忘记的内容说具体一点，例如「忘掉 我喜欢养猫」。这次没有删除记忆。"};
  if (compactLen < 2) return null;
  if (/^(?:了|吧|吗|呢|啊|呀|哦|嘛|没)|^(?:这个|那个|这些|那些|它|这件事|那件事|刚才的?|上面的?)[\s\p{P}\p{S}]*$/u.test(content)) {
    return null;
  }
  if (!isForget && hasSensitiveSecret(content)) {
    return { action: "blocked_secret", reason: "包含密码、验证码或密钥等敏感信息，不会写入长期记忆。" };
  }
  if (isForget) return { action: "forget", query: content.slice(0, 200) };
  return { action: "remember", content: content.slice(0, 200) };
}

export function parseValidityDateToMs(value, reference = Date.now(), isEnd = false) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const text = String(value || "").trim();
  if (!text) return undefined;
  const ref = shanghaiClock(reference);
  const rel = text.match(/^(前年|去年|今年|上个月|上月|本月|这个月)(?:(\d{1,2})月)?(?:(\d{1,2})日?)?$/);
  if (rel) {
    const [, word, month, day] = rel;
    if (/月/.test(word) && month) return undefined;
    const year = ref.getUTCFullYear() - (word === "前年" ? 2 : word === "去年" ? 1 : 0);
    const mon = month ? Number(month) - 1 : (/月/.test(word) ? ref.getUTCMonth() - (word === "上个月" || word === "上月" ? 1 : 0) : 0);
    const date = shanghaiClock(shanghaiMs(year, mon, Number(day) || 1));
    if ((month && (Number(month) < 1 || Number(month) > 12)) || (day && date.getUTCDate() !== Number(day))) {
      return undefined;
    }
    if (!isEnd) return date.getTime() - UTC8;
    if (day) return shanghaiMs(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999);
    if (month || /月/.test(word)) return shanghaiMs(year, mon+1, 1)-1;
    return shanghaiMs(year+1, 0, 1)-1;
  }
  const m = text
    .replace(/年|月/g, "-")
    .replace(/日$|号$/, "")
    .replace(/-$/, "")
    .match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2] || (isEnd ? 12 : 1));
  const day = m[3] ? Number(m[3]) : (isEnd ? new Date(Date.UTC(year,month,0)).getUTCDate() : 1);
  const date = new Date(isEnd
    ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
    : Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return undefined;
  }
  return date.getTime()-UTC8;
}

export function parsePeriod(text, now = Date.now()) {
  const parts = String(text || "")
    .split("..")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length || parts.length > 2) return null;
  const bareYear = (s) => /^(?:前年|去年|今年|\d{4}年?)$/.test(s);
  const bareMonth = (s) => /^(?:上个月|上月|本月|这个月|\d{4}-\d{1,2}|(?:前年|去年|今年|\d{4}年)\d{1,2}月)$/.test(s);
  const dayEnd = (ms) => shanghaiMs(shanghaiClock(ms).getUTCFullYear(), shanghaiClock(ms).getUTCMonth(), shanghaiClock(ms).getUTCDate() + 1) - 1;
  const monthEnd = (ms) => shanghaiMs(shanghaiClock(ms).getUTCFullYear(), shanghaiClock(ms).getUTCMonth() + 1, 1) - 1;
  const yearEnd = (ms) => shanghaiMs(shanghaiClock(ms).getUTCFullYear() + 1, 0, 1) - 1;
  const resolveEnd = (raw, ms) => (bareYear(raw) ? yearEnd(ms) : (bareMonth(raw) ? monthEnd(ms) : dayEnd(ms)));
  const start = parseValidityDateToMs(parts[0], now, false);
  if (!start) return null;
  if (parts.length === 1) {
    return { start, end: resolveEnd(parts[0], start) };
  }
  const end = parseValidityDateToMs(parts[1], now, true);
  if (!end || end < start) return null;
  return { start, end: resolveEnd(parts[1], end) };
}

export function pastWindow(query, now = Date.now()) {
  const text = String(query || "");
  const hit = text.match(/(?:\d{4}年|去年|前年|今年)(?:\d{1,2}月)?|上个月|上月|昨天|前天/);
  if (hit) {
    const word = hit[0];
    const n = shanghaiClock(now);
    let start;
    let end;
    if (/昨天|前天/.test(word)) {
      start = shanghaiMs(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() - (word === "昨天" ? 1 : 2));
      end = start + 86400_000;
    } else {
      start = parseValidityDateToMs(word, now, false);
      if (!start) return null;
      const d = shanghaiClock(start);
      end = /月/.test(word)
        ? shanghaiMs(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
        : shanghaiMs(d.getUTCFullYear() + 1, 0, 1);
    }
    if (start > now) return {start,end:end-1,future:true};
    return { start, end: Math.min(end - 1, now) };
  }
  const temporal = text.replace(/[发传转寄递送走赶拿开跑交带拷挪搬看推扔跳飞]过去/gu,"");
  return ["以前", "那时候", "过去", "之前", "上次", "上回", "那天", "那次", "曾经"].some((w) => temporal.includes(w))
    ? { start: -Infinity, end: now + 1 }
    : null;
}

export function rowMatchesWindow(row, win, now = Date.now()) {
  if (!win) return true;
  const said = Number(row?.said_at || parseLeadingMemoryTs(row?.content) || row?.created_at || 0);
  const vf = parseValidityDateToMs(row?.valid_from, now, false) || 0;
  const vu = parseValidityDateToMs(row?.valid_until, now, true) || 0;
  const ts = said || vf || Number(row?.created_at || 0);
  if (win.future && !vf && !vu) {
    // Plans sometimes carry the event date only in the fact's text.
    for (const m of stripLeadingMemoryTs(row.content).matchAll(/(\d{4})年(?:(\d{1,2})月)?|(\d{4})[-/](\d{1,2})(?=[-/\s]|$)/gu)) {
      const month=Number(m[2]||m[4]||0),year=Number(m[1]||m[3]);
      if (month>12) continue;
      const from=shanghaiMs(year,month ? month-1 : 0,1);
      const to=shanghaiMs(year,month || 12,1);
      if (from <= win.end && to>win.start) return true;
    }
    return false;
  }
  if (win.start === -Infinity) {
    if (vf > now) return false;
    // Generic past query: match memories said before today or expired
    const today0 = shanghaiClock(now);
    today0.setUTCHours(0, 0, 0, 0);
    return (vu > 0 && vu <= now) || (ts > 0 && ts < today0.getTime()-UTC8);
  }
  if (vf > 0 || vu > 0) {
    const rStart = vf || ts || 0;
    const rEnd = vu || Infinity;
    return rStart <= win.end && rEnd >= win.start;
  }
  return ts >= win.start && ts <= win.end;
}

// ---------- Compression limits & anti-hallucination verification ----------
export const COMPRESS_LIMITS = Object.freeze({
  maxCallsPerRun: 2,
  minItems: 4,
  maxItems: 8,
  minChars: 8,
  maxChars: 120,
});

export function parseAbstract(out) {
  const text = String(out || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const hit = text.match(/\{[\s\S]*\}/);
  if (hit) {
    try {
      const j = JSON.parse(hit[0].replace(/,\s*([\]}])/g, "$1"));
      const t = typeof j === "string" ? j : (j?.text ?? j?.abstract ?? j?.impression ?? "");
      return String(t || "").replace(/\s+/g, " ").trim();
    } catch {}
  }
  return "";
}

export function checkAbstractText(text, sourceTexts = []) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  const chars = [...t.replace(/\s/g, "")];
  if (chars.length < COMPRESS_LIMITS.minChars) return { ok: false, reason: `太短(${chars.length}字)` };
  if (chars.length > COMPRESS_LIMITS.maxChars) return { ok: false, reason: `太长(${chars.length}字)` };
  if (hasSensitiveSecret(t)) return { ok: false, reason: "含敏感词" };
  if (looksLikeRuleMemory(t)) return { ok: false, reason: "含规则指令" };
  const source = (Array.isArray(sourceTexts) ? sourceTexts : [sourceTexts]).join(" ");
  const known = new Set([...source.matchAll(/\d{2,}/g)].map((m) => m[0]));
  for (const n of [...t.matchAll(/\d{2,}/g)].map((m) => m[0])) {
    if (!known.has(n)) return { ok: false, reason: `出现源记忆中不存在的数字 ${n}` };
  }
  return { ok: true, text: t };
}

// ---------- Code-fence-aware <affinity .../> tag parsing ----------
function findCodeRanges(text) {
  const ranges = [];
  const fenceRe = /(```|~~~)[\s\S]*?\1|`[^`\n]+`/g;
  for (const m of text.matchAll(fenceRe)) {
    ranges.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  return ranges;
}

function insideRanges(ranges, start, end) {
  return ranges.some(([a, b]) => start >= a && end <= b);
}

const AFFINITY_TAG_RE = /<affinity\b([^<>]*?)\/?>(?:\s*<\/affinity>)?/gi;

export function stripAffinityTags(raw) {
  const text = String(raw || "");
  if (!/<affinity\b/i.test(text)) return text;
  const ranges = text.includes("`") || text.includes("~~~") ? findCodeRanges(text) : [];
  return text.replace(AFFINITY_TAG_RE, (tag, _attrs, offset) => (
    insideRanges(ranges, offset, offset + tag.length) ? tag : ""
  ));
}

// ---------- Asymptotic affinity curve (-100..+100) ----------
export const DEFAULT_AFFINITY = 60;
export const AFFINITY_MIN = -100;
export const AFFINITY_MAX = 100;
export const AFFINITY_HISTORY_LIMIT = 100;

export function clampAffinity(value, fallback = DEFAULT_AFFINITY) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(AFFINITY_MIN, Math.min(AFFINITY_MAX, n)) * 10) / 10;
}

export function asymptoticFactor(absScore) {
  const abs = Math.max(0, Math.min(100, Number(absScore) || 0));
  if (abs <= 70) return 1;
  if (abs < 90) return 1 - 0.75 * ((abs - 70) / 20);
  return 0.25 * Math.pow(Math.max(0, (100 - abs) / 10), 1.6);
}

export function applyAffinityDelta(currentScore, rawDelta) {
  const from = clampAffinity(currentScore);
  const raw = Number(rawDelta);
  if (!Number.isFinite(raw) || raw === 0) {
    return { from, to: from, delta: 0, rawDelta: 0 };
  }
  const sign = raw > 0 ? 1 : -1;
  let remaining = Math.abs(raw);
  let score = from;
  while (remaining > 1e-6) {
    const step = Math.min(1, remaining);
    remaining -= step;
    const pushingOutward = (sign > 0 && score >= 0) || (sign < 0 && score <= 0);
    const factor = pushingOutward ? asymptoticFactor(Math.abs(score)) : 1;
    score = Math.max(AFFINITY_MIN, Math.min(AFFINITY_MAX, score + sign * step * factor));
  }
  const to = clampAffinity(score);
  return {
    from,
    to,
    delta: Math.round((to - from) * 10) / 10,
    rawDelta: Math.round(raw * 10) / 10,
  };
}

export function affinityLabel() {
  return "";
}

export function normalizeAffinity(profile) {
  const score = clampAffinity(profile?.affinity, DEFAULT_AFFINITY);
  let rawEvents = [];
  if (Array.isArray(profile?.affinityEvents)) {
    rawEvents = profile.affinityEvents;
  } else if (typeof profile?.affinity_events_json === "string" && profile.affinity_events_json.trim()) {
    try {
      const parsed = JSON.parse(profile.affinity_events_json);
      if (Array.isArray(parsed)) rawEvents = parsed;
    } catch {}
  }
  const events = rawEvents
    .filter((e) => e && typeof e === "object" && Number.isFinite(Number(e.to)))
    .slice(-AFFINITY_HISTORY_LIMIT);
  return { score, label: affinityLabel(score), events };
}

// ---------- Birthday ----------
export function monthDay(input) {
  const m = /^(\d{1,2})[月./-](\d{1,2})(?:日|号)?$/.exec(String(input || "").trim());
  if (!m) return "";
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(2000, month, 0)).getUTCDate()) {
    return "";
  }
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function isBirthdayToday(value, now = Date.now()) {
  const md = monthDay(value);
  if (!md) return false;
  const d = shanghaiClock(now);
  return md === monthDay(`${d.getUTCMonth() + 1}-${d.getUTCDate()}`);
}

export function showBirthday(value, now = Date.now()) {
  const md = monthDay(value);
  if (!md) return "";
  return isBirthdayToday(md, now) ? `${md}（今天，自然聊到时可祝福）` : md;
}

// ---------- Cross-session group digest & super-agent bot reply selector ----------
export const GROUP_TALK_RE = /(群|群聊|群里|隔壁|他们|大家|那些人在聊)/;
export const FOLLOW_UP_STARTER_RE = /^(那|所以|然后|刚才|刚刚|这个|那个|这事|几点|什么时候|在哪里|在哪|谁去)/u;

const HIGH_SALIENCE_RE = /\d{1,2}[:：点月日号]|\d{2,}|今天|今日|今晚|明天|后天|周[一二三四五六日天]|下周/u;
const QUERY_STOPWORDS = new Set([
  "什么", "怎么", "多少", "哪个", "哪里", "哪儿", "是不是", "有没有", "一下", "一个",
  "这个", "那个", "今天", "刚才", "最近", "大家", "他们", "你们", "我们", "群里",
  "群聊", "请问", "知道", "记得", "告诉", "看看", "聊聊",
]);

function cleanLine(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

export function isSmallTalkLine(text) {
  const clean = cleanLine(text);
  if (!clean) return true;
  if (clean.length <= 2 && !/\d/.test(clean)) return true;
  const letters=clean.replace(/[^\p{L}\p{N}]/gu,"");
  return letters.length<4 && !/\d/.test(letters) || new Set(letters).size<=1;
}

export function isHighSalienceFact(text) {
  const clean = cleanLine(text);
  if (!clean || isSmallTalkLine(clean) || hasSensitiveSecret(clean)) return false;
  return HIGH_SALIENCE_RE.test(clean);
}

function extractCrossKeywords(text) {
  const clean = cleanLine(text);
  const out = new Set();
  for (const tok of tokenize(clean)) {
    if (!tok || tok.length < 2 || QUERY_STOPWORDS.has(tok)) continue;
    out.add(tok.toLowerCase());
  }
  const alnum = clean.match(/[a-z0-9_-]{2,}/gi) || [];
  for (const run of alnum) out.add(run.toLowerCase());
  return out;
}

function scoreRowRelevance(text, queryKeywords) {
  if (!queryKeywords.size) return 0;
  const clean = cleanLine(text);
  if (!clean) return 0;
  const rowKeywords = extractCrossKeywords(clean);
  let hits = 0;
  for (const kw of queryKeywords) {
    if (rowKeywords.has(kw)) hits += 1;
  }
  if (!hits) return 0;
  return hits * (isHighSalienceFact(clean) ? 1.5 : 1);
}

function formatCrossEntry(row, selfId = "", maxLen = 96) {
  const who = (selfId && String(row.sender_id) === String(selfId)) || row.sender_id === "bot"
    ? "我"
    : (row.sender_name || row.sender_id || "有人");
  return `${who}:${cleanLine(row.text).slice(0, maxLen)}`;
}

export function buildCrossSessionBackdrop(rows, queryText, { selfId = "", limit = 10, maxChars = 400 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
  const q = cleanLine(queryText);
  const explicit = GROUP_TALK_RE.test(q);
  const queryKeywords = extractCrossKeywords(q);
  const byGroup = new Map();
  for (const r of rows) {
    if (hasSensitiveSecret(r?.text) || hasSensitiveSecret(r?.sender_name)) continue;
    const ck = String(r?.chat_key || "");
    if (!ck.startsWith("group:")) continue;
    if (!byGroup.has(ck)) byGroup.set(ck, []);
    byGroup.get(ck).push(r);
  }
  if (!byGroup.size) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };

  const digests = [];
  for (const [chatKey, list] of byGroup.entries()) {
    const tail = list.slice(-Math.max(4, limit));
    const keyFacts = [];
    const informative = [];
    let smallTalkCount = 0;
    let latestAt = 0;
    for (const r of tail) {
      const ts = Number(r.created_at) || 0;
      if (ts > latestAt) latestAt = ts;
      const t = cleanLine(r.text);
      if (!t) continue;
      if (isSmallTalkLine(t)) {
        smallTalkCount += 1;
        continue;
      }
      if (isHighSalienceFact(t)) keyFacts.push(r);
      else informative.push(r);
    }
    digests.push({
      chatKey,
      title: `群${chatKey.slice(6)}`,
      latestAt,
      keyFacts,
      informative,
      smallTalkCount,
    });
  }

  let blocks = [];
  let entryCount = 0;
  if (!explicit) {
    if (!queryKeywords.size) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
    const matched = [];
    for (const d of digests) {
      const scored = [...d.keyFacts, ...d.informative]
        .map((r) => ({ r, score: scoreRowRelevance(r.text, queryKeywords) }))
        .filter((x) => x.score >= 2.0)
        .sort((a, b) => b.score - a.score || (Number(b.r.created_at) || 0) - (Number(a.r.created_at) || 0))
        .slice(0, 3);
      if (!scored.length) continue;
      const lines = scored.map((x) => `${isHighSalienceFact(x.r.text) ? "[关键]" : ""}${formatCrossEntry(x.r, selfId, 80)}`);
      matched.push({ score: scored[0].score, latestAt: d.latestAt, count: scored.length, text: `${d.title}: ${lines.join(" | ")}` });
    }
    if (!matched.length) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
    matched.sort((a, b) => b.score - a.score || b.latestAt - a.latestAt);
    const picked = matched.slice(0, 3);
    blocks = picked.map((p) => p.text);
    entryCount = picked.reduce((s, p) => s + p.count, 0);
  } else {
    digests.sort((a, b) => {
      const bestA = [...a.keyFacts, ...a.informative].reduce((m, r) => Math.max(m, scoreRowRelevance(r.text, queryKeywords)), 0);
      const bestB = [...b.keyFacts, ...b.informative].reduce((m, r) => Math.max(m, scoreRowRelevance(r.text, queryKeywords)), 0);
      return bestB - bestA || b.latestAt - a.latestAt;
    });
    for (const d of digests.slice(0, 3)) {
      const picks = [...d.keyFacts.slice(-3), ...d.informative.slice(-2)].slice(-4);
      const lines = picks.map((r) => `${isHighSalienceFact(r.text) ? "[关键]" : ""}${formatCrossEntry(r, selfId, 72)}`);
      if (d.smallTalkCount > 0 && !lines.length) lines.push(`闲聊${d.smallTalkCount}条`);
      if (!lines.length) continue;
      blocks.push(`${d.title}: ${lines.join(" | ")}`);
      entryCount += Math.max(1, picks.length);
    }
    if (!blocks.length) return { text: "", groupCount: 0, entryCount: 0, mode: "none" };
  }

  let body = blocks.join(" ; ");
  const cap = Math.max(120, Math.min(1200, Number(maxChars) || 400));
  if (body.length > cap) body = `${body.slice(0, cap - 1)}…`;
  return {
    text: body,
    groupCount: blocks.length,
    entryCount,
    mode: explicit ? "explicit" : "on-demand",
  };
}

export function selectCrossGroupReplies(rows, queryText, limit = 3) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const q = cleanLine(queryText);
  if (!q) return [];
  const isFollowUp = FOLLOW_UP_STARTER_RE.test(q);
  const qTokens = new Set(tokenize(q));
  const scored = [];
  for (const r of rows) {
    const body = cleanLine(r?.body);
    if (!body || hasSensitiveSecret(body)) continue;
    let overlap = 0;
    if (qTokens.size > 0) {
      const bt = new Set(tokenize(body));
      for (const t of qTokens) {
        if (bt.has(t)) overlap += 1;
      }
    }
    if (overlap > 0 || isFollowUp) {
      scored.push({ r, overlap, at: Number(r.delivered_at) || 0 });
    }
  }
  scored.sort((a, b) => b.overlap - a.overlap || b.at - a.at);
  return scored.slice(0, Math.max(1, Math.min(6, limit))).map((x) => x.r);
}

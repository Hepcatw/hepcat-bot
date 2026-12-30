// Local routing only. The gateway passes in results of its existing hybrid
// search. This module cannot call a model, a vector service, or the database.
import { fieldsIn, singleFactKey } from "./recall-index.mjs";
import { stripLeadingMemoryTs, tokenize } from "./memory-v2-helpers.mjs";

const normalize = s => stripLeadingMemoryTs(String(s || "")).normalize("NFKC").toLowerCase().trim();
const compact = s => normalize(s).replace(/[\s\p{P}]+/gu,"");
const SOCIAL = /^(?:大家|你们|咱们|我们|你|我|他|她|这位|那位|今天|今晚|中午|早上|晚上|午饭|晚饭)?(?:早|早上好|早安|午安|晚安|你好|好|嗨|谢谢|多谢|收到|再见|拜拜|吃啥|吃什么|吃饭|打招呼|问好|来了|又来了|在|真厉害|笑死|哈哈+|嘿嘿+|干嘛|干啥|怎么了|怎么这么欠|又在背后说你坏话|又在说你坏话)[呢吗呀啊了吧啦哦喵]*$/u;
const FULL = /介绍(?:一下|下|他|她|这|那|给|介绍|$)|详细介绍|人物(?:档案|介绍|资料)|(?:对.{0,14})?(?:了解|知道|记得)(?:他|她|这人|这个人|的事|些|有|还有)?(?:多少|哪些|什么|啥)|(?:什么|啥|怎样|怎么样)样?的人|(?:聊聊|说说)(?:他|她|这人|这个人|那个人)?(?:的)?(?:经历|背景|情况|往事)|个人简介|完整(?:资料|档案|介绍)/u;
const RELATION = /关系|怎么认识|什么人|谁的|和谁|师[傅父]|徒弟|师徒|对象|恋人|夫妻|情侣|亲属|兄弟|姐妹|同事|同学|队友|搭档|朋友|搭子|亲戚/u;
const EXTRAS = [
  ["学校",/教育|学历|校友|读书|上学|念书|毕业|学的什么|学什么|念什么|什么专业|专业是|所学专业|空乘|空姐|空少|航空服务|院校/],
  ["人工智能",/人工智能|(?<![a-z0-9])ai(?![a-z0-9])|大模型|chatgpt|程序助手|语言模型/iu],
  ["职业",/做啥的|职业|上班|做哪一行|工作单位|供职|上什么班|在哪工作|做什么的/],
  ["兴趣",/喜欢玩|爱玩|常玩|经常玩|爱干什么|喜欢干|兴趣爱好/],
  ["联赛",/联赛|比赛|赛场|赛事|带队|带团|团长/],
  ["游戏",/副本|打团|打游戏|玩过|常玩|爱玩|喜欢玩/],
  ["关系", RELATION],
];
const WEAK = new Set("以前 之前 过去 后来 现在 最近 今天 明天 昨天 以后 当时 有人 原来 特别 非得 怎么 什么 多少 时候 哪里 哪个 为什么 在哪 是谁 你说 知道 记得 还记 了解 还在 这个 你怎 么不 他说 是他 那他 的话 这位 真的 他们 有个 有点 非常 叫我 我们 大家 一下 其实 又在 又来 来了 喜欢 那个 他的 她的 我的 你的 他是 她是 说过 事情 个人 关于 开始 经常 一起 还是 在用 用过 觉得 是不 不是 这样 前面 上次 群里 说说 怎么样".split(" "));
function topics(s) {
  const fields = new Set(fieldsIn(s));
  for (const [name,re] of EXTRAS) if (re.test(s)) fields.add(name);
  if (fields.size>1) {
    fields.delete("称呼");
    if (fields.size>1) fields.delete("时间");
  }
  return fields;
}
function terms(s) {
  return new Set(tokenize(s).filter(t=>t.length>=2 && !WEAK.has(t) && !/^\d+$/.test(t)));
}

export function wikiIntent(query,{focus=false,names=[]}={}) {
  let text = normalize(query).slice(0,800);
  for (const raw of [...names].sort((a,b)=>b.length-a.length)) {
    const name=normalize(raw);
    if (name) text=text.split(name).join(" ");
  }
  text=text.replace(/@\d{5,15}\b|\[[^\]]{0,500}\]/g," ").trim();
  const subject = focus || /我(?:的|自己|以前|原来|还|最|爱|喜欢|在|住|上|从|玩|经常|家|养|那个|什么时候)|咱俩|记得我/.test(text);
  const q=compact(text);
  const fields=topics(text);
  const intro = (subject || /介绍我/.test(text)) && FULL.test(q)
    && (!fields.size || /人物(?:档案|介绍|资料)|完整(?:资料|档案|介绍)/.test(q));
  // A person resolved by the room roster still gets a header on a "who"
  // question. Do not fetch their hobbies or history to answer a greeting.
  const light = !q || SOCIAL.test(q) || /^(?:那|你说|请问|所以|问问|问下|问一下|那你说)?(?:他|她|这位|那位|这个人|那个人)?(?:到底|究竟)?(?:是谁|是哪位|哪位|叫什么|叫啥|怎么称呼|怎么叫)[呢啊呀吗]*(?:来着)?[呢啊呀吗]*$/.test(q)
    || /(?:打个招呼|问声好|问个好|说声早安|聊两句|骂回去|怼回去|非得赖你|认错人)[呢啊呀吗]*$/.test(q);
  const cue = /还记得|哪[里儿个所]|什么|多少|怎么|谁的|什么时候|以前|之前|原来|上回|上次|最近|又在|又开始|还在|曾经|当时|平时|喜欢|爱好|经常|擅长|了吗|过吗|[?？]/.test(text);
  const words=terms(text);
  const active = !light && (intro || fields.size>0 || cue || words.size>0);
  return {text,fields,words,focus,active,intro,subject,cue,relation:!light && RELATION.test(text)};
}

const overlap=(a,b)=>[...a].filter(x=>b.has(x)).length;
export function matchTopic(intent,body,vecSim=0) {
  if (!intent?.active || !body) return 0;
  const s=normalize(body);
  const hits=overlap(intent.fields,topics(s));
  const words=overlap(intent.words,terms(s));
  if (intent.fields.has("过敏") && !/过敏|不耐受|过敏原/.test(s)) return 0;
  if (intent.fields.has("忌口") && !intent.fields.has("过敏") && !/忌口|不吃|不能吃|不喝|不能喝|不放|不喜欢吃|别放|不碰/.test(s)) return 0;
  if (intent.fields.has("人工智能") && !hits && !words) return 0;
  if (hits || words) return 5*hits+Math.min(4,words)+vecSim;
  // A strong local vector may recover a paraphrase when there is no
  // explicit attribute conflict. A bare name or greeting never suffices.
  return intent.cue && !intent.fields.size && vecSim>=0.76 ? vecSim : 0;
}

// Compare only statements about the same account. Keep dates, negation,
// uncertainty and different qualifiers intact, even if the topic overlaps.
function statement(text,names) {
  let s = compact(text);
  for (const name of names.map(compact).filter(Boolean).sort((a,b)=>b.length-a.length)) {
    if (s.startsWith(name)) { s=s.slice(name.length); break; }
  }
  return s.replace(/^(?:他|她|本人)(?=喜欢|常|是|爱|在|会|住|从|曾)/,"")
    .replace(/^喜欢玩(.+)$/,"爱玩$1").replace(/^经常玩(.+)$/,"常玩$1");
}
export function sameClaim(a,b,names=[]) {
  const x=statement(a,names), y=statement(b,names);
  return Boolean(x && y && x===y);
}

// Split a comma only between statements with clearly distinct subjects of
// discussion. Keep corrections, conditions, dates and their qualifiers together.
function factClauses(body) {
  if (/更正|改为|改成|纠正|以前.{0,32}现在|实际|但是|不过|并非|不是.{0,40}而是|如果|除非|尽管|虽然|只有.{0,20}才/.test(body)) return [body];
  return body.split(/[。；;\n]/u).map(s=>s.trim()).filter(Boolean).flatMap(sentence=>{
    const clauses=sentence.split(/[，,]/u).map(s=>s.trim());
    if (clauses.length<2 || clauses.some(s=>s.length<4)) return [sentence];
    const labels=clauses.map(topics);
    if (labels.some(s=>!s.size || s.has("时间") || s.has("称呼"))) return [sentence];
    if (labels.some((s,i)=>i>0 && overlap(s,labels[i-1]))) return [sentence];
    return clauses;
  });
}

// Score a small number of independent statements, not every line in a card.
// Prefer the latest version of single-valued facts. A covered top hit never
// causes a lower-ranking piece of trivia to be sent just to fill a quota.
export function rankFacts(facts,intent,scores,names) {
  const found=[], current=new Set();
  for (const fact of facts) {
    const key=singleFactKey(fact.body);
    if (key && current.has(key)) continue;
    if (key) current.add(key);
    const vec=scores.get(fact.id) || 0;
    const parts = factClauses(fact.body);
    const split = parts.length>1;
    for(const clause of parts) {
      const body=clause.replace(/[。；;]+$/u,"");
      if (!body || body.length>142) continue;
      const score=matchTopic(intent,body,split ? 0 : vec);
      if (score>0) found.push({body,id:fact.id,complete:!split,score});
    }
  }
  found.sort((a,b)=>b.score-a.score);
  const result=[];
  for(const f of found) {
    if(result.some(r=>sameClaim(f.body,r.body,names))) continue;
    if(result.length && f.score<Math.max(1,result[0].score*0.6)) continue;
    result.push(f);
    if (result.length>=2) break;
  }
  return result;
}

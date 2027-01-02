// Independent, deterministic evidence benchmark. No LLM calls, no external vector service.
// In each room six speakers have the same six attributes and different values.
// The oldest tenured fact is deliberately beyond the last 1,200 records.
export function recallCases(db, botId = "10000001") {
  const group = "group:123456";
  const at=Date.now();
  const people = [
    ["林舟","南昌","三月十五日","拿铁","白猫","摄影","南门"],
    ["阿鹿","重庆","四月三日","红茶","仓鼠","徒步","图书馆"],
    ["江月","青岛","五月十日","美式","金毛","绘画","东站"],
    ["小北","武汉","六月二十日","柠檬水","布偶猫","烘焙","广场"],
    ["星野","苏州","九月八日","绿茶","小狗","钓鱼","咖啡馆"],
    ["云溪","昆明","八月七日","乌龙茶","橘猫","摄影","北门"],
  ];
  const statements = [
    city=> "常驻" + city,
    birth=> "生日是" + birth,
    drink=> "最爱喝" + drink,
    pet=> "家里养了一只" + pet,
    hobby=> "业余爱好是" + hobby,
    place=> "见面地点定在" + place,
  ];
  const questions = [
    ["常驻哪里？","现在哪座城市生活？"],
    ["生日是几月？","哪天给他庆生？"],
    ["最爱喝啥？","平常要点哪种饮品？"],
    ["家里养了什么？","有哪种宠物？"],
    ["业余爱好有哪些？","平日都靠什么消遣？"],
    ["见面地点定在哪？","我们去哪儿碰头？"],
  ];
  const missing = ["他老家在哪儿？","读的是哪所大学？","他是做什么工作的？","最中意的颜色是什么？","平时如何通勤？","他对哪些东西过敏？"];
  const tests=[];
  const insert=db.prepare(`INSERT INTO memories
    (bot_id,scope,subject,content,created_at,last_accessed_at,tier,about_qq,about_name,status,valid_until,obsolete)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const use = (uid,name,body,options={})=>Number(insert.run(options.botId ?? botId,options.scope || group,name,body,
    options.at ?? at,options.at ?? at,options.tier ?? 2,uid,name,options.status || "fact",options.until || "",options.obsolete || 0).lastInsertRowid);
  db.exec("BEGIN");
  for (const [i,[name,...values]] of people.entries()) {
    const uid=String(70000001+i);
    const ids=values.map((v,k)=>use(uid,name,name+statements[k](v),{tier:k===0?0:2,...(i===0&&k===0?{at:at-5e10}:{})}));
    const add=(query,expected,kind)=>tests.push({query,expected,kind,uid,group});
    for(const [k,choices] of questions.entries()) {
      const paraphrase=(i+k)%2===1;
      add(name+choices[Number(paraphrase)],[ids[k]],paraphrase?"paraphrase":"literal");
    }
    add(name+"的常驻城市和生日是什么？",[ids[0],ids[1]],"multiple");
    for(let k=0;k<3;k++) add(name+"，"+missing[(i+k)%missing.length],[],"absent");
    use(uid,name,name+"常驻无效城",{until:"2020-03-01"});
    use(uid,name,name+"常驻猜测城",{status:"guess"});
    use(uid,name,name+"生日是别的日期",{obsolete:1});
    use(uid,name,name+"养了一只海豹",{scope:"private:"+uid});
  }
  for(let i=0;i<1350;i++) use("88888888","其他成员","房间里的棋谱编号"+i,{at:at-1000});
  db.exec("COMMIT");
  return tests;
}

export async function evaluateRecall(mem, tests) {
  const r={questions:tests.length,answerable:0,complete:0,paraphrase:0,paraphraseComplete:0,
    injected:0,wrongPerson:0,irrelevant:0,unanswerable:0,falsePositives:0,failures:[]};
  for(const test of tests) {
    const {query,expected,kind,uid,group}=test;
    const rows=await mem.searchMemoriesHybrid({
      query,allowedScopes:[group,"global"],participantIds:[uid],limit:16,whereKey:group,
      touch:false,excludeDiary:true,strictMatch:true,requireSemanticOrNonNameBm25:true,
    });
    const top=rows.slice(0,3);
    r.wrongPerson+=rows.filter(m=>m.about_qq && m.about_qq!==uid).length;
    const got=top.map(m=>m.id);
    r.injected+=got.length;
    r.irrelevant+=got.filter(id=>!expected.includes(id)).length;
    const all=expected.every(id=>got.includes(id));
    if (expected.length) {
      r.answerable++;
      if (all) r.complete++;
      if(kind==="paraphrase") {
        r.paraphrase++;
        if(all) r.paraphraseComplete++;
      }
    } else {
      r.unanswerable++;
      if(got.length) r.falsePositives++;
    }
    if(!all || got.some(id=>!expected.includes(id))) r.failures.push({query,expected,got});
  }
  return r;
}

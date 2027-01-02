// A separate stress suite: colloquial prompts, two facts per question, sparse
// lexical overlap, indirect questions and several superficially related distractors.
export function variedCases(db, botId = "10000001") {
  const uid="90000007",group="group:987654",at=Date.now();
  const put=db.prepare(`INSERT INTO memories
    (bot_id,scope,subject,content,created_at,last_accessed_at,tier,about_qq,about_name,source)
    VALUES (?,?,?,?,?,?,0,?,?,'command')`);
  const facts=[
    "陆遥老家在福建泉州","陆遥现在住在深圳南山","陆遥生日是十一月十二日",
    "陆遥是后端工程师","陆遥最爱喝桂花乌龙茶","陆遥不吃香菜",
    "陆遥对虾过敏","陆遥喜欢周末攀岩","陆遥养了两只小狗",
    "陆遥的外号是小风筝","陆遥上班坐地铁","陆遥毕业于西安交通大学",
    "陆遥周日晚上七点打本","陆遥见面地点定在市博物馆","陆遥最喜欢藏蓝色",
    "陆遥常用 Go 和 Python 开发","陆遥晚上十一点睡觉","陆遥待办是周五前交方案",
  ];
  const ids=facts.map((text,i)=>Number(put.run(botId,group,"陆遥",text,at-i,at-i,uid,"陆遥").lastInsertRowid));
  for (const f of facts) put.run(botId,group,"何川",f.replace("陆遥","何川"),at,at,"90000008","何川");
  const questions=[
    ["陆遥是哪儿人来着？",0],["陆遥现在在哪住？",1],["他过生日在几月？",2],
    ["他干哪行的呢",3],["给小陆带饮料选哪款？",4],["点菜时他不吃哪种配菜？",5],
    ["海鲜里他对什么过敏？",6],["他周末最爱干嘛？",7],["他家养的是什么动物？",8],
    ["大伙平时怎么喊他？",9],["他上班路上用哪种交通工具？",10],["他本科是在哪儿读的？",11],
    ["我们的团本约在星期几？",12],["跟陆遥在哪儿会合？",13],["他偏爱什么色系？",14],
    ["他会用什么编程语言？",15],["陆遥通常几点睡？",16],["还有哪个待办没处理？",17],
    ["陆遥的老家和现居地分别在哪？",0,1],["记得他有什么忌口和过敏吗？",5,6],
    ["他的职业和毕业学校呢？",3,11],["他家宠物和喜欢的颜色是什么？",8,14],
    ["陆遥的生日和外号还记得吗？",2,9],["他怎么通勤，平时爱喝啥？",10,4],
    ["他养的狗分别叫什么？"],["他的车是什么牌子的？"],["他去过几个国家？"],
    ["他弟弟是谁？"],["他上班的公司叫什么？"],["下次旅行准备去哪里？"],
    ["他有几套房？"],["陆遥最近体重多少？"],["他是几号入职的？"],
    ["他上次乘哪一班飞机？"],["他明天几点起床？"],["他最爱的电影是哪部？"],
  ];
  return questions.map(([query,...idx])=>({group,uid,query,expected:idx.map(i=>ids[i]),kind:idx.length>1?"multiple":idx.length?"paraphrase":"absent"}));
}

// Exploratory sample with less literal cues, distractors about similar events,
// negation and questions for which there is only a related fact, not an answer.
export function dialogueCases(db, botId = "10000001") {
  const uid="92000032", group="group:823456", at = Date.now();
  const put=db.prepare(`INSERT INTO memories
    (bot_id,scope,subject,content,created_at,last_accessed_at,tier,about_qq,about_name,source)
    VALUES (?,?,?,?,?,?,0,?,?,'command')`);
  const facts=[
    "川野的朋友一般叫他小松", "川野是杭州人，从小在那儿长大", "川野现居重庆渝北区",
    "川野换了份工作，在医院当药师", "川野每年 8 月 19 号过生日",
    "川野喝咖啡一般点冰美式，别加糖", "川野对坚果过敏", "川野不吃动物内脏",
    "川野养了一只猫，名字叫团子", "川野周三晚上九点开黑",
    "川野和大家周日早上八点集合爬山", "川野说集合地点是东湖公园的南门",
    "川野的项目汇报还没写完", "川野平时骑自行车去公司",
    "川野说最近在学木吉他", "川野把周一的例会改到了周二下午三点",
  ];
  const ids=facts.map((text,i)=>Number(put.run(botId,group,"川野",text,at-i,at-i,uid,"川野").lastInsertRowid));
  for (const text of facts) put.run(botId,group,"长风",text.replace("川野","长风"),at,at,"92000033","长风");
  const qs=[
    ["他平常让大家怎么叫他呀？",0], ["川野打哪儿来的？",1],
    ["他现在住的地方是哪个区？",2], ["他靠什么工作谋生？",3],
    ["给他订生日蛋糕该选哪天？",4], ["带杯咖啡给他买啥好？",5],
    ["点菜前问问他，对啥过敏来着？",6], ["川野明确说过什么菜不吃？",7],
    ["他家猫叫什么名字？",8], ["约好哪晚一起开黑来着？",9],
    ["爬山星期几出发集合？",10], ["碰面选在公园哪个门来着？",11],
    ["他手头还欠着什么活没干完？",12], ["川野上班路上靠什么代步？",13],
    ["川野最近学了啥乐器？",14], ["最后例会排到什么时候了？",15],
    ["他住在几楼？"], ["川野的手机号是多少？"], ["他养的猫多大了？"],
    ["他哪一年出生的？"], ["他喜欢喝什么茶？"], ["他什么时间下班？"],
    ["川野爬山时穿什么鞋？"], ["他上班的医院叫什么名字？"],
  ];
  return qs.map(([query,...wanted])=>({uid,group,query,kind:wanted.length?"paraphrase":"absent",
    expected:wanted.map(i=>ids[i])}));
}

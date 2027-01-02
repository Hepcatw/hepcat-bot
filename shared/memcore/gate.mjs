// Only message structure belongs here. The models decide relevance.
export function stripProtocol(text) {
  return text.replace(/\[(?:图片|视频|语音|文件|表情|商城表情|合并转发)(?:[:：=][^\]]*)?\]|\[(?:CQ:|at:|reply:|image:|msg=)[^\]]*\]|@\d{5,15}\b/gi," ");
}

export function analyzeQuery(input,wakeNames=[]) {
  let text=stripProtocol(String(input??"").slice(0,2048));
  for (const name of [...wakeNames].filter(Boolean).sort((a,b)=>b.length-a.length)) text=text.replaceAll(name," ");
  text=text.trim().replace(/^[，,、！!。\s]+/u,"");
  const mode=!/[\p{L}\p{N}]/u.test(text)?"SKIP":"ACTIVE";
  return {mode,text};
}

import {analyzeQuery} from "./gate.mjs";

export function turnIntent(items=[],cfg={}) {
  const names=[cfg?.botName,cfg?.botAliases].join(",").split(/[,，、|/\n]+/).map(s=>s.trim()).filter(Boolean);
  return analyzeQuery(items.map(i=>i.text||"").join(" "),names);
}

export function personQuestion(plan,query) {
  if (!plan?.intent?.active || plan.intent.intro || plan.focus?.size!==1) return null;
  const [uid]=plan.focus;
  if (!plan.people.has(uid) || !plan.targets.has(uid) || plan.avoid?.has(uid)) return null;
  const semanticQuery=plan.intent.text?.trim() || query;
  if (analyzeQuery(semanticQuery).mode!=="ACTIVE") return null;
  return {focusIds:[uid],semanticQuery};
}

export function relativeWinner(scores) {
  if (scores.length<4 || !scores.every(Number.isFinite)) return false;
  const [first,next]=[...scores].sort((a,b)=>b-a);
  return first>=0.4 && first-next>=0.15;
}

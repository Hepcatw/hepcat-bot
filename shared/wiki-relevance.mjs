import {analyzeQuery} from "./memcore/gate.mjs";
import {tokenize} from "./memcore/fts-index.mjs";
import {stripLeadingMemoryTs} from "./memory-v2-helpers.mjs";
import {normalizePersonClause} from "./memory-identity.mjs";

const normalize=s=>stripLeadingMemoryTs(s).normalize("NFKC").toLowerCase().trim();
const compact=s=>normalize(s).replace(/[\s\p{P}]+/gu,"");
const terms=s=>new Set(tokenize(s).filter(t=>t.length>=2));

export function wikiIntent(query,{focus=false,names=[]}={}) {
  const {text,mode}=analyzeQuery(normalize(query),names.map(normalize).filter(Boolean).sort((a,b)=>b.length-a.length));
  const subject=Boolean(focus);
  // Full introductions are authorized exclusively by the neural intro classifier via applyIntroDecision().
  const intro=false;
  const active=mode!=="SKIP";
  return {active,text,subject,focus:Boolean(focus),intro,words:terms(text)};
}

export function matchTopic(intent,body,vecSim=0,verified=false) {
  if (!intent?.active || !body) return 0;
  if (verified) return 5+(Number(vecSim)||0);
  const words=terms(normalize(body));
  return [...intent.words].filter(t=>words.has(t)).length;
}

function statement(text,names,uid="",avoidNames=null) {
  const norm=normalizePersonClause(text,{uid,names,allowPronouns:true,allowTA:true,avoidNames});
  if (norm) return norm;
  let s=compact(text);
  for (const name of names.map(compact).filter(Boolean).sort((a,b)=>b.length-a.length)) {
    if (s.startsWith(name)) { s=s.slice(name.length); break; }
  }
  return s.replace(/^(?:ta(?![a-z0-9_-])|他|她|本人)/i,"");
}
export function sameClaim(a,b,names=[],uid="",avoidNames=null) {
  const x=statement(a,names,uid,avoidNames),y=statement(b,names,uid,avoidNames);
  return Boolean(x && y && x===y);
}

export function rankFacts(facts,intent,scores,names) {
  const found=[];
  for (const fact of facts) {
    const vec=scores.get(fact.id) || 0;
    const parts=vec.verified?[fact.body]:fact.body.split(/[。；;，,\n]/u).map(s=>s.trim()).filter(Boolean);
    for (const body of parts) {
      if (!body || body.length>142) continue;
      const score=matchTopic(intent,body,parts.length>1?0:vec.sim??vec,parts.length===1 && Boolean(vec.verified));
      if (score>0) found.push({body,id:fact.id,complete:parts.length===1,score});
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

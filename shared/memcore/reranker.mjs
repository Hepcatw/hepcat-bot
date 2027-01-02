import os from "node:os";
import {existsSync} from "node:fs";
import {join} from "node:path";
import {createRequire} from "node:module";
import {sharedModelsRoot} from "../model-paths.mjs";
import {loadUnigramTokenizerAsync} from "./unigram-tokenizer.mjs";

const name="bge-reranker-base", dir=join(sharedModelsRoot,name);
const file=["model_int8.onnx","model_quantized.onnx"].map(f=>join(dir,f)).find(existsSync);
const json=join(dir,"tokenizer.json");
export const rerankAvailable=Boolean(file && existsSync(json));
let loading, cachedTokenizer, loaded=false, rerankRetryAt=0;
export function rerankHealth() {
  return {rerankAvailable,rerankLoaded:loaded,rerankModel:rerankAvailable?name:""};
}

const defaultThreads=Math.min(4,Math.max(2,Math.floor(os.cpus().length/2)));
async function load() {
  const ort=createRequire(import.meta.url)("onnxruntime-node");
  const tokenizer=cachedTokenizer??=await loadUnigramTokenizerAsync(json);
  const session=await ort.InferenceSession.create(file,{
    intraOpNumThreads:Math.min(16,Math.max(1,parseInt(process.env.HEPCAT_RERANK_THREADS,10)||defaultThreads)),
    interOpNumThreads:1,enableCpuMemArena:false
  });
  loaded=true;
  return {ort,session,tokenizer};
}

export function validBatch({query,queries,passages,maxLen=128}) {
  return typeof query==="string" && !!query.trim() && query.length<=4096 &&
    Array.isArray(passages) && passages.length>0 && passages.length<=24 &&
    passages.every(s=>typeof s==="string" && s.length<=4096) &&
    (!queries || (Array.isArray(queries) && queries.length===passages.length &&
      queries.every(s=>typeof s==="string" && s.length<=4096))) &&
    Number.isInteger(maxLen) && maxLen>=6 && maxLen<=512;
}

// Optional parallel queries let compound clauses share the same forward pass.
export async function runRerank({query,queries,passages,maxLen},active=()=>true) {
  if (!rerankAvailable || Date.now()<rerankRetryAt) throw Object.assign(Error("reranker unavailable"),{status:503});
  loading ??= load().catch(e=>{loading=null;rerankRetryAt=Date.now()+30000;throw e});
  const {ort,session,tokenizer}=await loading;
  if (!active()) return null;
  const rows=passages.map((p,i)=>tokenizer.pair(queries?.[i]??query,p,maxLen));
  const width=Math.max(...rows.map(r=>r.length));
  const shape=[rows.length,width], feeds={};
  for (const key of session.inputNames) {
    const data=new BigInt64Array(rows.length*width);
    if (key==="input_ids") data.fill(BigInt(tokenizer.padId));
    rows.forEach((row,i)=>row.forEach((id,j)=>{
      data[i*width+j]=key==="input_ids"?BigInt(id):key==="attention_mask"?1n:0n;
    }));
    feeds[key]=new ort.Tensor("int64",data,shape);
  }
  if (!active()) return null;
  const output=await session.run(feeds);
  const scores=Array.from(output[session.outputNames[0]].data);
  if (scores.length!==rows.length || !scores.every(Number.isFinite)) throw Error("invalid reranker output");
  return {ok:true,model:name,scores};
}

let tail=Promise.resolve();
export async function rerankLocalPairs(query,passages,{maxLen=128,queries}={}) {
  const body={query,passages,maxLen,queries};
  if ((!rerankAvailable && process.env.HEPCAT_ML_DAEMON==="0") || !validBatch(body)) return null;
  try {
    let reply;
    if (process.env.HEPCAT_ML_DAEMON==="0") {
      const until=Date.now()+10000;
      const task=tail.then(()=>Date.now()<until?runRerank(body,()=>Date.now()<until):null);
      tail=task.catch(()=>null);
      reply=await task;
    } else {
      const ml=await import("../local-vector.mjs");
      let health=await ml.getSharedMlHealth();
      if (!health && await ml.ensureSharedMlDaemon()) health=await ml.getSharedMlHealth();
      if (health?.rerankAvailable!==true) return null;
      reply=await ml.requestSharedMlDaemon("/rerank",body,10200);
    }
    return reply?.model===name && reply.scores?.length===passages.length &&
      reply.scores.every(Number.isFinite)?reply.scores:null;
  } catch { return null; }
}

export const warmReranker=()=>runRerank({query:"。",passages:["。"]});

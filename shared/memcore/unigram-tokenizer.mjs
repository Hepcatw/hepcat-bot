import {readFileSync} from "node:fs";
import {readFile} from "node:fs/promises";
import {Worker,workerData,parentPort} from "node:worker_threads";

// Parsing, sorting and trie construction are CPU-bound. Transfer the
// resulting typed arrays to the daemon without cloning the vocabulary.
if (workerData?.memcoreTokenizer && parentPort) {
  const data=build(await readFile(workerData.memcoreTokenizer,"utf8"));
  parentPort.postMessage(data,Object.values(data).filter(ArrayBuffer.isView).map(v=>v.buffer));
}

export function loadUnigramTokenizerAsync(file) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{memcoreTokenizer:file},execArgv:[]});
    worker.once("message",data=>resolve(tokenizer(data)));
    worker.once("error",reject);
    worker.once("exit",code=>reject(Error("tokenizer worker exited "+code)));
  });
}

// Sorted siblings occupy adjacent slots. Binary search keeps the large
// CJK root cheap without retaining hundreds of thousands of JS Maps.
export function loadUnigramTokenizer(file) {
  return tokenizer(build(readFileSync(file,"utf8")));
}
function build(source) {
  const {model:{vocab,unk_id=3}}=JSON.parse(source);
  const order = vocab.map((_,i)=>i).sort((a,b)=>vocab[a][0]<vocab[b][0]?-1:1);
  const capacity = vocab.reduce((n,[piece])=>n+piece.length,1);
  const chars = new Uint16Array(capacity);
  const first = new Uint32Array(capacity), end = new Uint32Array(capacity);
  const ids = new Int32Array(capacity).fill(-1);
  const scores = Float64Array.from(vocab, v=>v[1]);
  const unknown = scores.reduce((a,b)=>Math.min(a,b),0)-10;
  let size=1;
  function fill(node,lo,hi,depth) {
    if (vocab[order[lo]][0].length===depth) ids[node]=order[lo++];
    first[node]=size;
    for (let i=lo;i<hi;i++) {
      const c=vocab[order[i]][0].charCodeAt(depth);
      if (i===lo || chars[size-1]!==c) chars[size++]=c;
    }
    end[node]=size;
    for (let j=first[node];j<end[node];j++) {
      const start=lo;
      while (lo<hi && vocab[order[lo]][0].charCodeAt(depth)===chars[j]) lo++;
      fill(j,start,lo,depth+1);
    }
  }
  fill(0,0,order.length,0);
  return {chars,first,end,ids,scores,unknown,unk_id};
}

function tokenizer({chars,first,end,ids,scores,unknown,unk_id}) {
  function encode(text) {
    const result=[];
    for (const word of text.normalize("NFKC").replace(/[\u200b\ufeff]/g," ").split(/\s+/u)) {
      if (!word) continue;
      const s="▁"+word, n=s.length;
      const best=new Float64Array(n+1).fill(-Infinity);
      const prev=new Int32Array(n+1), token=new Int32Array(n+1);
      best[0]=0;
      for (let i=0;i<n;) {
        const next=i+(s.codePointAt(i)>65535?2:1);
        let node=0, single=false;
        for (let j=i;j<n;j++) {
          const c=s.charCodeAt(j);
          let l=first[node], r=end[node];
          while (l<r) {
            const m=(l+r)>>>1;
            if (chars[m]<c) l=m+1;
            else r=m;
          }
          if (l===end[node] || chars[l]!==c) break;
          node=l;
          const id=ids[node];
          if (id<0) continue;
          if (j+1===next) single=true;
          const value=best[i]+scores[id];
          if (value>best[j+1]) {
            best[j+1]=value;
            prev[j+1]=i;
            token[j+1]=id;
          }
        }
        if (!single && best[i]+unknown>best[next]) {
          best[next]=best[i]+unknown;
          prev[next]=i;
          token[next]=unk_id;
        }
        i=next;
      }
      const reversed=[];
      for (let i=n;i>0;i=prev[i]) {
        if (token[i]!==unk_id || reversed.at(-1)!==unk_id) reversed.push(token[i]);
      }
      result.push(...reversed.reverse());
    }
    return result;
  }
  function pair(query,passage,maxLen=192) {
    const budget=Math.min(512,Math.max(6,maxLen))-4;
    const b=encode(passage);
    const a=encode(query).slice(0,budget-Math.min(b.length,Math.ceil(budget/3)));
    return [0,...a,2,2,...b.slice(0,budget-a.length),2];
  }
  return {encode,pair,padId:1};
}

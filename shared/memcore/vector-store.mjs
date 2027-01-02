import {accessEpoch} from "../memory-access.mjs";
import {bufferToFloat32} from "../local-vector.mjs";
import {rowsOf} from "../sqlite-helpers.mjs";

const caches=new WeakMap(), budget=4*1024*1024;
function cacheFor(db,status) {
  const version=[accessEpoch(),db.prepare("PRAGMA data_version").get().data_version,
    db.prepare("SELECT version FROM memory_vector_revision").get().version,status.modelKey,status.dim].join("/");
  let cache=caches.get(db);
  if (cache?.version!==version) {
    cache={version,bytes:0,partitions:new Map(),queries:new Map()};
    caches.set(db,cache);
  }
  return cache;
}

export async function queryVector(db,status,text,embed) {
  const {queries}=cacheFor(db,status);
  const cached=queries.get(text);
  queries.delete(text);
  if (cached && cached.until>Date.now()) {
    queries.set(text,cached);
    return cached.vector;
  }
  const vector=await embed(text,{kind:"query"});
  if (vector && text.length<=2048) {
    queries.set(text,{vector,until:Date.now()+300000});
    if (queries.size>64) queries.delete(queries.keys().next().value);
  }
  return vector;
}

export function quantize(vector) {
  if (!ArrayBuffer.isView(vector) && !Array.isArray(vector)) vector = [...vector];
  let peak=0,norm=0;
  for (let i=0;i<vector.length;i++) {
    const v=vector[i];
    peak=Math.max(peak,Math.abs(v));
    norm+=v*v;
  }
  if (!norm || !Number.isFinite(norm)) return null;
  const q=new Int8Array(vector.length);
  for (let i=0;i<q.length;i++) q[i]=Math.round(vector[i]*127/peak);
  return {q,scale:peak/(127*Math.sqrt(norm))};
}
export function dot(query,{q,scale}) {
  let sum=0,i=0;
  for (;i+3<q.length;i+=4)
    sum+=query[i]*q[i]+query[i+1]*q[i+1]+query[i+2]*q[i+2]+query[i+3]*q[i+3];
  for (;i<q.length;i++) sum+=query[i]*q[i];
  return Math.min(1,sum*scale);
}

// Cache only identifiers and quantized data. Hydrate through the privacy
// view in descending score order so a revoked ID cannot supply a fact.
function* partition(db,cache,status,scope,includeObsolete) {
  const key=JSON.stringify([scope,includeObsolete]);
  const existing=cache.partitions.get(key);
  if (existing) {yield* existing.rows;return;}
  const stmt=db.prepare("SELECT id,embedding FROM accessible_facts WHERE scope=? "+
    (includeObsolete?"":"AND obsolete=0 AND superseded_by=0 AND coalesce(compressed_into,0)=0 ")+
    "AND embedding_model=? AND embedding_dim=? AND length(embedding)=?");
  let bytes=0;
  const rows=[];
  for (const row of rowsOf(stmt,scope,status.modelKey,status.dim,status.dim*4)) {
    const vec=quantize(bufferToFloat32(row.embedding));
    if (!vec) continue;
    const entry={id:row.id,...vec};
    bytes+=status.dim+128;
    if (bytes<=budget) rows.push(entry);
    yield entry;
  }
  if (bytes>budget || !bytes) return;
  while (cache.bytes+bytes>budget || cache.partitions.size>=64) {
    const oldest=cache.partitions.keys().next().value;
    cache.bytes-=cache.partitions.get(oldest).bytes;
    cache.partitions.delete(oldest);
  }
  cache.partitions.set(key,{rows,bytes});
  cache.bytes+=bytes;
}

export function* denseCandidates(db,scopes,status,includeObsolete,query,floor,columns,plan,similarities) {
  const cache=cacheFor(db,status), scores=new Map();
  const norm=Math.sqrt(query.reduce((sum,x)=>sum+x*x,0));
  if (!norm) return;
  const unit=query.map(v=>v/norm);
  for (const scope of new Set(scopes)) {
    for (const entry of partition(db,cache,status,scope,includeObsolete)) {
      const sim=dot(unit,entry);
      similarities?.set(entry.id,sim);
      if (sim>=floor) scores.set(entry.id,sim);
    }
  }
  const ids=[...scores.keys()].sort((a,b)=>scores.get(b)-scores.get(a));
  for (let i=0;i<ids.length;i+=48) {
    const page=ids.slice(i,i+48);
    const rows=db.prepare("SELECT "+columns+" FROM accessible_facts WHERE id IN ("+page.map(()=>"?")+")").all(...page);
    const byId=new Map(rows.map(r=>[r.id,r]));
    for (const id of page) {
      const row=byId.get(id);
      if (row && scopes.includes(row.scope) && plan.eligible(row)) yield [row,scores.get(id)];
    }
  }
}

export function installVectorRevision(db) {
  db.exec(`CREATE TEMP TABLE memory_vector_revision (version INTEGER NOT NULL);
    INSERT INTO memory_vector_revision VALUES(0);
    CREATE TEMP TRIGGER vector_insert AFTER INSERT ON main.memories
      WHEN NEW.embedding IS NOT NULL BEGIN UPDATE memory_vector_revision SET version=version+1; END;
    CREATE TEMP TRIGGER vector_update AFTER UPDATE OF bot_id,embedding,embedding_model,embedding_dim,
      valid_from,valid_until,superseded_by,compressed_into,quote,subject,about_name,obsolete,scope,about_qq,speaker_qq,source,content ON main.memories
      WHEN OLD.embedding IS NOT NULL OR NEW.embedding IS NOT NULL
      BEGIN UPDATE memory_vector_revision SET version=version+1; END;
    CREATE TEMP TRIGGER vector_delete AFTER DELETE ON main.memories
      WHEN OLD.embedding IS NOT NULL BEGIN UPDATE memory_vector_revision SET version=version+1; END;`);
}


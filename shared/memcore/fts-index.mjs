// Incremental postings over the accessible corpus.
import { stripLeadingMemoryTs } from "../memory-v2-helpers.mjs";
import { inSavepoint, readStatement, rowsOf } from "../sqlite-helpers.mjs";
import { accessEpoch, installIndexLifecycle } from "../memory-access.mjs";


export function singleRecallTerm(text) {
  const s=String(text??"").trim().replace(/[\p{P}\s]+$/gu,"");
  return /^\p{Script=Han}$/u.test(s)?s:"";
}

export function tokenize(text) {
  const terms=[];
  for (const [word] of String(text).toLowerCase().matchAll(/[a-z0-9_]+|\p{Script=Han}+/gu)) {
    if (/^[a-z0-9_]/.test(word)) terms.push(word);
    else {
      const chars=[...word];
      for (let i=1;i<chars.length;i++) terms.push(chars[i-1]+chars[i]);
    }
  }
  return terms;
}

const counts=new WeakMap();
export function corpusSize(db,scopeSql,scopes) {
  const read=()=>readStatement(db, "SELECT COUNT(*) n FROM accessible_facts m WHERE "+scopeSql).get(...scopes).n;
  // Never publish uncommitted counts. Rollback does not rewind total_changes.
  if (db.isTransaction) return read();
  const tag=[accessEpoch(),readStatement(db, "PRAGMA data_version").get().data_version,
    readStatement(db, "SELECT total_changes() n").get().n].join("/");
  let cache=counts.get(db);
  if (tag!==cache?.tag) {
    cache={tag,values:new Map()};
    counts.set(db,cache);
  }
  const key=JSON.stringify([scopeSql,scopes]);
  if (!cache.values.has(key)) {
    if (cache.values.size>=64) cache.values.delete(cache.values.keys().next().value);
    cache.values.set(key,read());
  }
  return cache.values.get(key);
}

function indexTerms(row) {
  const body = stripLeadingMemoryTs(row.content);
  const parts = [row.subject, row.about_name, body, row.tags].filter(Boolean).join(" ");
  // The separate namespace keeps single-character lookups exact without
  // changing bigram scores, token overlap or multi-character query cost.
  const chars = [...new Set(body)].filter(singleRecallTerm).map(c => "~" + c);
  return new Set([...tokenize(parts), ...chars]);
}

export function installRecallIndex(db) {
  installIndexLifecycle(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_terms (
      term TEXT NOT NULL, memory_id INTEGER NOT NULL, PRIMARY KEY(term,memory_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_terms_id ON memory_terms(memory_id);
    CREATE INDEX IF NOT EXISTS idx_person_facts ON memories(scope,about_qq,obsolete,status,said_at DESC);
    CREATE TABLE IF NOT EXISTS memory_index_pending (memory_id INTEGER PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS recall_insert AFTER INSERT ON memories WHEN new.obsolete=0
      BEGIN INSERT OR IGNORE INTO memory_index_pending VALUES(new.id); END;
    CREATE TRIGGER IF NOT EXISTS recall_change
      AFTER UPDATE OF content,subject,about_name,tags,obsolete ON memories
      BEGIN
        DELETE FROM memory_terms WHERE memory_id=old.id;
        INSERT OR IGNORE INTO memory_index_pending SELECT new.id WHERE new.obsolete=0;
      END;
    CREATE TRIGGER IF NOT EXISTS recall_delete AFTER DELETE ON memories
      BEGIN
        DELETE FROM memory_terms WHERE memory_id=old.id;
        DELETE FROM memory_index_pending WHERE memory_id=old.id;
      END;
  `);
  if (!db.prepare("SELECT 1 FROM app_meta WHERE key='recall_terms_v3'").get()) {
    inSavepoint(db, () => {
      db.exec(`DELETE FROM memory_terms;
        INSERT OR IGNORE INTO memory_index_pending SELECT id FROM pending_fact_ids;
        INSERT OR IGNORE INTO app_meta(key,value) VALUES ('recall_terms_v3','1');`);
    });
  }
}

// A connection can skip a prefix only after it verified that every entry
// there was either indexed or temporarily inaccessible. The real queue
// keeps the original positive IDs, including after restart or rollback.
const pendingWalks = new WeakMap();
const firstPending = Number.MIN_SAFE_INTEGER;
function pendingWalk(db) {
  let state = pendingWalks.get(db);
  if (state) return state;
  state = {after:firstPending,epoch:null,version:null,readVersion:readStatement(db, "PRAGMA data_version")};
  // SQL from this connection can change an old, already deferred row
  // without changing data_version (including INSERT OR IGNORE on pending).
  // These TEMP triggers and the cursor disappear when the connection closes.
  db.function("recall_revisit",id=>{
    if (id <= state.after) state.after = id-1;
    return 0;
  });
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS recall_pending_revisit AFTER INSERT ON main.memory_index_pending
      BEGIN SELECT recall_revisit(new.memory_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS recall_eligibility_revisit
      AFTER UPDATE OF bot_id,scope,about_qq,speaker_qq,quote,content,subject,about_name,tags,obsolete ON main.memories
      WHEN EXISTS (SELECT 1 FROM memory_index_pending WHERE memory_id=new.id)
      BEGIN SELECT recall_revisit(new.id); END;
  `);
  pendingWalks.set(db,state);
  return state;
}

function scannedThrough(state) {
  if (!state) return firstPending;
  const epoch = accessEpoch();
  const version = state.readVersion.get().data_version;
  // Also catch a change by a different process, including imports using
  // SQLite directly. A policy change can make the entire prefix eligible.
  if (epoch!==state.epoch || version!==state.version) {
    state.after = firstPending;
    state.epoch = epoch;
    state.version = version;
  }
  return state.after;
}

// Page *queue IDs* before filtering. A restricted prefix therefore costs at
// most one visit per record, and orphans don't require a separate full scan.
// Return the number examined, so the existing warmup yields after each page
// and continues past a page containing only restricted entries.
export function syncRecallIndex(db, maxBatches = 1) {
  const nested = db.isTransaction===true;
  // Creating a TEMP trigger in an outer transaction would let a rollback
  // remove it while the JS cursor survives. Delay installation until commit.
  const state = nested ? pendingWalks.get(db) : pendingWalk(db);
  const hasNext = readStatement(db, "SELECT 1 FROM memory_index_pending WHERE memory_id>? LIMIT 1");
  if (!hasNext.get(scannedThrough(state))) return 0;
  const batch = readStatement(db, `SELECT p.memory_id,m.id,m.subject,m.about_name,m.content,m.tags,m.obsolete,
      CASE WHEN m.id IS NULL THEN EXISTS(
        SELECT 1 FROM pending_fact_ids a WHERE a.id=p.memory_id
      ) ELSE 0 END AS deferred
    FROM memory_index_pending p LEFT JOIN accessible_facts m ON m.id=p.memory_id
    WHERE p.memory_id>? ORDER BY p.memory_id LIMIT 128`);
  const write = db.prepare("INSERT OR IGNORE INTO memory_terms(term,memory_id) VALUES (?,?)");
  const done = db.prepare("DELETE FROM memory_index_pending WHERE memory_id=?");
  let count = 0, after;
  for (let i=0; i<maxBatches; i++) {
    const page = inSavepoint(db, () => {
      const rows = batch.all(after ?? scannedThrough(state));
      for (const row of rows) {
        if (row.deferred) continue;
        if (row.id!=null && !row.obsolete) for (const term of indexTerms(row)) write.run(term, row.id);
        done.run(row.memory_id);
      }
      return rows;
    });
    if (!page.length) break;
    after = page.at(-1).memory_id;
    // A containing transaction could still roll back these writes.
    if (!nested) {
      state.after = after;
      after = undefined;
    }
    count += page.length;
    if (page.length < 128) break;
  }
  return count;
}

// Rank across the full postings list. Only materialize a small number of
// eligible rows for BM25. If a page is filtered out (wrong room, out of date,
// opted out), keep walking rather than treating a page boundary as a cutoff.
export function indexedCandidates(db, {plan,scopes,query,columns,limit,excludeDiary,stats,onPending}) {
  // Reads must not wait for a writer. Merge the tail directly until short
  // background batches publish the equivalent postings. Compute IDF on the
  // accessible corpus for these scopes, not on the already matched page.
  const scopeSql = `m.scope IN (${scopes.map(()=>"?").join(",")}) AND m.obsolete=0
    AND m.superseded_by=0 AND coalesce(m.compressed_into,0)=0
    ${excludeDiary ? "AND m.source!='diary' AND m.subject!='空间日记'" : ""}`;
  const queryTerms = new Set(plan.terms);
  const tail = new Map();
  const pending = db.prepare(`SELECT ${columns} FROM memory_index_pending p CROSS JOIN accessible_facts m
    ON m.id=p.memory_id WHERE p.memory_id>? AND ${scopeSql}`);
  const df = new Map();
  if (stats) {
    stats.total = corpusSize(db,scopeSql,scopes);
    const freq = readStatement(db, `SELECT t.term,COUNT(*) n FROM memory_terms t
      CROSS JOIN accessible_facts m ON m.id=t.memory_id WHERE t.term IN (${plan.terms.map(()=>"?").join(",")})
        AND ${scopeSql} GROUP BY t.term`);
    for (const {term,n} of freq.all(...plan.terms,...scopes)) df.set(term,n);
    stats.df = df;
  }
  let hasPending=false;
  for (const row of rowsOf(pending,scannedThrough(pendingWalks.get(db)),...scopes)) {
    hasPending=true;
    let any=false;
    for (const term of indexTerms(row)) if (queryTerms.has(term)) {
      df.set(term,(df.get(term)||0)+1);
      any=true;
    }
    if (any && plan.eligible(row)) tail.set(row.id,row);
  }
  if (hasPending) onPending?.();
  const users = [...plan.users].slice(0,64);
  const userOrder = users.length ? `(m.about_qq IN (${users.map(()=>"?").join(",")})) DESC,` : "";
  // Drive the join from the term index. SQLite otherwise tends to read every
  // record in the room, even when searching for one rare name.
  const ids = rowsOf(db.prepare(`SELECT t.memory_id FROM memory_terms t
    CROSS JOIN accessible_facts m ON m.id=t.memory_id
    WHERE t.term IN (${plan.terms.map(()=>"?").join(",")})
      AND m.scope IN (${scopes.map(()=>"?").join(",")}) AND m.obsolete=0 AND m.superseded_by=0
      ${excludeDiary ? "AND m.source!='diary' AND m.subject!='空间日记'" : ""}
    GROUP BY t.memory_id
    ORDER BY (instr(m.content,?)>0) DESC,
      (length(m.about_name)>=2 AND instr(?,m.about_name)>0) DESC,
      ${userOrder} count(*) DESC,(m.tier=0) DESC,m.said_at DESC,m.id DESC`),
    ...plan.terms,...scopes,query,query,...users);
  const target = Math.max(96,limit*6);
  const rows = [];
  let page = [];
  const flush = () => {
    if (!page.length) return;
    const data = readStatement(db, `SELECT ${columns} FROM accessible_facts WHERE id IN (${page.map(()=>"?").join(",")})`).all(...page);
    const byId = new Map(data.map(r=>[r.id,r]));
    for (const id of page) {
      const r = byId.get(id);
      if (!r || !plan.eligible(r)) continue;
      tail.delete(id);
      rows.push(r);
    }
    page = [];
  };
  for (const {memory_id} of ids) {
    page.push(memory_id);
    if (page.length >= target) flush();
    if (rows.length >= target) break;
  }
  flush();
  return rows.concat([...tail.values()]);
}


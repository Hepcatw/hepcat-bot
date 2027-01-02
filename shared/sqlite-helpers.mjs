let spSeq = 0;

// Operations must be synchronous. A savepoint can safely nest inside the caller's transaction.
export function inSavepoint(db, work) {
  // Take the writer lock before reading a snapshot. Inside another
  // transaction retain savepoint semantics, including on older Node builds.
  let outer = db.isTransaction !== true;
  if (outer) {
    try { db.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      // Older node:sqlite lacks isTransaction. A nested transaction is the
      // *only* error that permits a savepoint. Never swallow SQLITE_BUSY.
      if (db.isTransaction !== undefined || !/within a transaction/i.test(error?.message)) throw error;
      outer = false;
    }
  }
  const spName = outer ? "" : `sp_${++spSeq}`;
  if (!outer) db.exec(`SAVEPOINT ${spName}`);
  try {
    const result = work();
    if (result && typeof result.then === "function") {
      if (typeof result.catch === "function") result.catch(() => {});
      throw new TypeError("inSavepoint callback must be synchronous");
    }
    db.exec(outer ? "COMMIT" : `RELEASE SAVEPOINT ${spName}`);
    return result;
  } catch (err) {
    try {
      db.exec(outer ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`);
    } catch { /* SQLite may already have rolled back after an I/O error. */ }
    throw err;
  }
}

// Early node:sqlite versions expose all() but not iterate().
export function rowsOf(statement, ...params) {
  return typeof statement.iterate === "function" ? statement.iterate(...params) : statement.all(...params);
}

// Only for synchronous get/all reads. Keep iterators and writes private to
// their caller. Bind all user data on every execution, including after rollback.
const reads = new WeakMap();
export function readStatement(db, sql) {
  let pool = reads.get(db);
  if (!pool) {
    pool = new Map();
    reads.set(db, pool);
  }
  if (pool.has(sql)) {
    const hit = pool.get(sql);
    pool.delete(sql);
    pool.set(sql, hit);
    return hit;
  }
  const stmt = db.prepare(sql);
  // Limit the number of different IN-list lengths retained by one connection.
  if (pool.size >= 96) pool.delete(pool.keys().next().value);
  pool.set(sql, stmt);
  return stmt;
}

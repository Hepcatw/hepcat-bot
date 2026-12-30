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
  if (!outer) db.exec("SAVEPOINT memory_change");
  try {
    const result = work();
    db.exec(outer ? "COMMIT" : "RELEASE memory_change");
    return result;
  } catch (err) {
    try {
      db.exec(outer ? "ROLLBACK" : "ROLLBACK TO memory_change; RELEASE memory_change");
    } catch { /* SQLite may already have rolled back after an I/O error. */ }
    throw err;
  }
}

// Early node:sqlite versions expose all() but not iterate().
export function rowsOf(statement, ...params) {
  return typeof statement.iterate === "function" ? statement.iterate(...params) : statement.all(...params);
}

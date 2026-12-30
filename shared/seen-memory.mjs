// Process-local ACP state. A cold process rebuilds dialogue from the
// filtered ledger. Re-send a changed item on demand, without abandoning
// an otherwise healthy live conversation or re-sending the whole prefix.
const revisions = new Map();
export function refreshSeenMemory(id, turn, changes, memories, profiles, extras) {
  if (!id) return;
  const state = revisions.get(id) || { cursor:new Map(), lastRefresh:turn };
  if (turn - state.lastRefresh >= 24) {
    memories?.clear();
    state.lastRefresh = turn;
  }
  for (const [key,events] of changes) {
    if (!events.length) continue;
    const previous = state.cursor.get(key) || 0;
    if (events[0][0] > previous+1) {
      memories?.clear();
      profiles?.clear();
      extras?.clear();
    }
    for (const [n,mid,uid] of events) {
      if (n <= previous) continue;
      memories?.delete(mid);
      if (uid) profiles?.delete(uid);
    }
    state.cursor.set(key,events.at(-1)[0]);
  }
  revisions.set(id,state);
  if (revisions.size > 400) revisions.delete(revisions.keys().next().value);
}
export function forgetSeenMemory(id) { revisions.delete(id); }

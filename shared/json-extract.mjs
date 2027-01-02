// Pure local JSON object extraction helpers (no external model/API calls).

function scanBalancedJsonEnd(s, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function extractBalancedJsonObjects(input) {
  const s = String(input || "");
  const lastClose = s.lastIndexOf("}");
  if (lastClose === -1) return [];
  const out = [];
  let attempts = 0;
  for (let i = 0; i < lastClose; i += 1) {
    if (s[i] !== "{") continue;
    if (++attempts > 2000) break;
    const end = scanBalancedJsonEnd(s, i);
    if (end === -1) continue;
    const cand = s.slice(i, end + 1);
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(cand);
        i = end;
      }
    } catch {
      // Candidate starting at this '{' is not valid JSON (e.g. prose '{' before real JSON); try later '{' starts.
    }
  }
  return out;
}

export function parseFirstJsonObject(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  for (const cand of extractBalancedJsonObjects(text)) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

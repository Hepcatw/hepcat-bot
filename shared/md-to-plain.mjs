// Markdown-to-plain-text sanitizer for QQ chat messages:
// Convert Markdown to clean QQ plain text, split long messages safely,
// and truncate without breaking UTF-16 emoji surrogate pairs.

export function truncateText(value, max) {
  const s = String(value ?? "");
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 0;
  if (limit === 0) return "";
  if (s.length <= limit) return s;
  let cut = limit;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  if (cut <= 0) {
    const first = s.charCodeAt(0);
    const second = s.charCodeAt(1);
    cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
  }
  return s.slice(0, cut);
}

export function sanitizeSingleLine(value, max = 200) {
  const cleaned = String(value ?? "")
    .replace(/[\s\u00a0\u3000]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, "")
    .trim();
  return truncateText(cleaned, max);
}

export function mdToPlain(md) {
  let s = String(md ?? "");
  const codeSlots = [];
  let tokenPrefix = "\uE000HEPCATCODE";
  while (s.includes(tokenPrefix)) tokenPrefix += "X";
  const stashCode = (code) => {
    const idx = codeSlots.length;
    codeSlots.push(code);
    return `${tokenPrefix}${idx}\uE001`;
  };
  // Protect fenced code blocks -> strip fences, keep body verbatim
  s = s.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_, body) => stashCode(body.replace(/\n+$/, "")));
  // Protect inline code spans -> strip backticks, keep body verbatim
  s = s.replace(/`([^`\n]+)`/g, (_, body) => stashCode(body));
  // Images & links (bounded to prevent ReDoS)
  s = s.replace(/!\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g, (_, alt, url) => alt || url);
  s = s.replace(/\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g, "$1 ($2)");
  // Bold / italic / strikethrough
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "$1");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/\*(?!\s)([^*\n]*?[^\s*])\*/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  // Headings & blockquotes
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^>\s?/gm, "");
  // Unordered & ordered lists
  s = s.replace(/^\s*[-*+]\s+/gm, "• ");
  s = s.replace(/^\s*\d+\.\s+/gm, (m) => `${m.trim()} `);
  // Tables
  s = s
    .split("\n")
    .filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || !line.includes("|") || /\S/.test(line.replace(/[\s:|-]/g, "")))
    .join("\n");
  s = s.replace(/^\s*\|/gm, "").replace(/\|\s*$/gm, "");
  // Collapse extra blank lines
  s = s.replace(/\n{3,}/g, "\n\n");
  // Restore protected code text verbatim (function replacer keeps $&/$1 literal)
  if (codeSlots.length > 0) {
    const restoreRe = new RegExp(`${tokenPrefix}(\\d+)\uE001`, "g");
    s = s.replace(restoreRe, (_, idx) => codeSlots[Number(idx)] ?? "");
  }
  return s.trim();
}

export function splitForQQ(text, max = 3800) {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 3800;
  const parts = [];
  let rest = String(text ?? "");
  while (rest.length > safeMax) {
    let cut = rest.lastIndexOf("\n", safeMax - 1);
    let eat = 0;
    if (cut <= 0) {
      cut = safeMax;
    } else {
      eat = 1;
    }
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) {
      const first = rest.charCodeAt(0);
      const second = rest.charCodeAt(1);
      cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
      eat = 0;
    }
    parts.push(rest.slice(0, cut + eat));
    rest = rest.slice(cut + eat);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

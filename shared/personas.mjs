import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataDirPath } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_PERSONAS_DIR = path.resolve(__dirname, "..", "personas");

export function getUserPersonasDir() {
  const dir = path.join(dataDirPath(), "personas");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sanitizePersonaId(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "custom";
}

export function parsePersonaMarkdown(rawText, fallbackId = "default") {
  const text = String(rawText || "").replace(/\r\n/g, "\n");
  let name = fallbackId;
  let tags = [];
  let body = text.trim();

  const fmMatch = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const fmLines = fm.split("\n").map((l) => l.trim()).filter(Boolean);
    if (fmLines.length > 0 && fmLines.every((l) => /^[a-zA-Z0-9_-]+\s*:/.test(l))) {
      body = fmMatch[2].trim();
      const nameMatch = fm.match(/^name:\s*(.+)$/m);
      if (nameMatch) name = nameMatch[1].trim().replace(/^['"]|['"]$/g, "");
      const tagsMatch = fm.match(/^tags:\s*\[([^\]]*)\]/m);
      if (tagsMatch) {
        tags = tagsMatch[1]
          .split(",")
          .map((t) => t.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean);
      }
    }
  }
  return { id: fallbackId, name, tags, body, raw: text };
}

function readPersonas(wanted) {
  const cards = new Map();
  for (const [dir, source] of [[BUILTIN_PERSONAS_DIR, "builtin"], [getUserPersonasDir(), "user"]]) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      const id = ent.name.slice(0, -3);
      // A lookup needs the requested card, default and first readable card.
      // Always process overrides of those IDs, even in a later directory.
      if (wanted && cards.size && !cards.has(id) && id !== wanted && id !== "default") continue;
      try {
        const raw = fs.readFileSync(path.join(dir, ent.name), "utf8");
        cards.set(id, { ...parsePersonaMarkdown(raw, id), source });
      } catch {} // An unreadable user card leaves the built-in card in place.
    }
  }
  return cards;
}

export function listPersonas() {
  return [...readPersonas().values()];
}

export function getPersona(id = "default") {
  const cleanId = sanitizePersonaId(id);
  const cards = readPersonas(cleanId);
  return cards.get(cleanId) || cards.get("default") || cards.values().next().value || null;
}

export function deleteUserPersona(rawId) {
  const cleanId = sanitizePersonaId(rawId);
  const userPath = path.join(getUserPersonasDir(), `${cleanId}.md`);
  if (fs.existsSync(userPath)) {
    fs.unlinkSync(userPath);
    return { ok: true, id: cleanId, source: "user" };
  }
  const builtinPath = path.join(BUILTIN_PERSONAS_DIR, `${cleanId}.md`);
  if (fs.existsSync(builtinPath)) {
    return { ok: false, id: cleanId, error: "Built-in persona cannot be deleted" };
  }
  return { ok: false, id: cleanId, error: `Persona not found: ${cleanId}` };
}

export function saveUserPersona({ id, name, tags = [], body }) {
  const cleanId = sanitizePersonaId(id);
  const sanitizeMeta = (raw) => String(raw || "").replace(/[\r\n]+/g, " ").replace(/\]/g, "").trim();
  const cleanName = sanitizeMeta(name || cleanId) || cleanId;
  const cleanTags = (Array.isArray(tags) ? tags : String(tags || "").split(/[,，]/))
    .map((t) => sanitizeMeta(t).replace(/,/g, ""))
    .filter(Boolean);
  const cleanBody = String(body || "").trim();
  if (!cleanBody) {
    throw new Error("Persona content cannot be empty");
  }
  const md = [
    "---",
    `name: ${cleanName}`,
    `tags: [${cleanTags.join(", ")}]`,
    "---",
    "",
    cleanBody,
    "",
  ].join("\n");
  const dir = getUserPersonasDir();
  const filePath = path.join(dir, `${cleanId}.md`);
  const tmpPath = path.join(dir, `.${cleanId}.md.tmp.${randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, md, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return { ...parsePersonaMarkdown(md, cleanId), source: "user", filePath };
}

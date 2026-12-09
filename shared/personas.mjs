import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDataDir } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_PERSONAS_DIR = path.resolve(__dirname, "..", "personas");

export function getUserPersonasDir() {
  const dir = path.join(getDataDir(), "personas");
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
  return { id: fallbackId, name, tags, body, raw: text };
}

function readPersonasFromDir(dir, source) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
    const id = ent.name.slice(0, -3);
    try {
      const raw = fs.readFileSync(path.join(dir, ent.name), "utf8");
      const parsed = parsePersonaMarkdown(raw, id);
      out.push({ ...parsed, source });
    } catch {
      // Ignore unreadable persona file
    }
  }
  return out;
}

export function listPersonas() {
  const map = new Map();
  for (const p of readPersonasFromDir(BUILTIN_PERSONAS_DIR, "builtin")) {
    map.set(p.id, p);
  }
  for (const p of readPersonasFromDir(getUserPersonasDir(), "user")) {
    map.set(p.id, p);
  }
  return Array.from(map.values());
}

export function getPersona(id = "default") {
  const cleanId = sanitizePersonaId(id);
  const all = listPersonas();
  return all.find((p) => p.id === cleanId) || all.find((p) => p.id === "default") || all[0] || null;
}

export function deleteUserPersona(rawId) {
  const cleanId = sanitizePersonaId(rawId);
  for (const { dir, source } of [
    { dir: getUserPersonasDir(), source: "user" },
    { dir: BUILTIN_PERSONAS_DIR, source: "builtin" },
  ]) {
    const filePath = path.join(dir, `${cleanId}.md`);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return { ok: true, id: cleanId, source };
    }
  }
  return { ok: false, id: cleanId, error: `Persona not found: ${cleanId}` };
}

export function saveUserPersona({ id, name, tags = [], body }) {
  const cleanId = sanitizePersonaId(id);
  const cleanName = String(name || cleanId).trim() || cleanId;
  const cleanTags = Array.isArray(tags)
    ? tags.map((t) => String(t).trim()).filter(Boolean)
    : String(tags || "").split(/[,，]/).map((t) => t.trim()).filter(Boolean);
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
  const filePath = path.join(getUserPersonasDir(), `${cleanId}.md`);
  fs.writeFileSync(filePath, md, "utf8");
  return { ...parsePersonaMarkdown(md, cleanId), source: "user", filePath };
}

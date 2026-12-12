// Download inbound QQ images to local media cache so Antigravity can inspect them via read_file.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { callOneBotApi } from "./onebot.mjs";

const execFileAsync = promisify(execFile);
const MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_AGE_MS = 24 * 3600 * 1000; // 24 hours
const RESIZE_MAX_EDGE = 800;
const RESIZE_MIN_BYTES = 120 * 1024; // Only downscale files > 120 KB

async function downscaleImageIfLarge(filePath) {
  if (process.platform !== "win32") return filePath;
  try {
    const ext = path.extname(filePath).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".bmp"].includes(ext)) return filePath;
    const st = fs.statSync(filePath);
    if (st.size < RESIZE_MIN_BYTES) return filePath;

    const outPath = filePath.replace(/\.[^.]+$/, ".resized.jpg");
    const ps = [
      "Add-Type -AssemblyName System.Drawing;",
      "$src = $env:HEPCAT_IMG_SRC; $dst = $env:HEPCAT_IMG_DST; $max = [int]$env:HEPCAT_IMG_MAX;",
      "$img = [System.Drawing.Image]::FromFile($src);",
      "try {",
      "  $w = $img.Width; $h = $img.Height;",
      "  if ($w -le $max -and $h -le $max) { exit 2 }",
      "  if ($w -ge $h) { $nw = $max; $nh = [int][Math]::Round($h * ($max / $w)) } else { $nh = $max; $nw = [int][Math]::Round($w * ($max / $h)) }",
      "  $bmp = New-Object System.Drawing.Bitmap($nw, $nh);",
      "  try {",
      "    $g = [System.Drawing.Graphics]::FromImage($bmp);",
      "    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;",
      "    $g.DrawImage($img, 0, 0, $nw, $nh);",
      "    $g.Dispose();",
      "    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1;",
      "    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1);",
      "    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]82);",
      "    $bmp.Save($dst, $codec, $ep);",
      "  } finally { $bmp.Dispose() }",
      "} finally { $img.Dispose() }",
    ].join(" ");

    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: 6000,
      windowsHide: true,
      env: { ...process.env, HEPCAT_IMG_SRC: filePath, HEPCAT_IMG_DST: outPath, HEPCAT_IMG_MAX: String(RESIZE_MAX_EDGE) },
    });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0 && fs.statSync(outPath).size < st.size) {
      try { fs.unlinkSync(filePath); } catch {}
      return outPath;
    }
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
  } catch {
    // Exit code 2 (already <= 800px) or any error -> keep original untouched
  }
  return filePath;
}

export function getMediaDir() {
  // Store in OS temp dir (NOT under ~/.gemini/) so Antigravity's hardcoded
  // .gemini protection boundary never blocks read_file on downloaded QQ images.
  const dir = path.join(os.tmpdir(), "hepcat-media");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function pruneOldMedia(dir) {
  try {
    const now = Date.now();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const p = path.join(dir, ent.name);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > MAX_AGE_MS) fs.unlinkSync(p);
      } catch {}
    }
  } catch {}
}

function guessExt(contentType, urlOrFile) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("png")) return ".png";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  const m = String(urlOrFile || "").match(/\.(png|jpe?g|webp|gif)(?:$|\?)/i);
  if (m) return `.${m[1].toLowerCase().replace("jpeg", "jpg")}`;
  return ".jpg";
}

async function fetchImageToFile(url, destDir) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const arrBuf = await res.arrayBuffer();
    if (!arrBuf || arrBuf.byteLength === 0 || arrBuf.byteLength > MAX_BYTES) return null;
    const buf = Buffer.from(arrBuf);
    const hash = crypto.createHash("md5").update(buf).digest("hex").slice(0, 10);
    const ext = guessExt(res.headers.get("content-type"), url);
    const filePath = path.join(destDir, `img-${Date.now()}-${hash}${ext}`);
    fs.writeFileSync(filePath, buf);
    return await downscaleImageIfLarge(filePath);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadInboundImages(images, conn, maxCount = 3) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const dir = getMediaDir();
  pruneOldMedia(dir);
  const out = [];

  for (const img of images.slice(0, maxCount)) {
    let url = String(img?.url || "").trim();
    const file = String(img?.file || "").trim();

    // If local file path already exists on disk, copy it into media dir
    if (!url && file && fs.existsSync(file)) {
      try {
        const ext = guessExt("", file);
        const hash = crypto.createHash("md5").update(file + Date.now()).digest("hex").slice(0, 10);
        const dest = path.join(dir, `img-${Date.now()}-${hash}${ext}`);
        fs.copyFileSync(file, dest);
        const finalPath = await downscaleImageIfLarge(dest);
        out.push({ path: finalPath, summary: img?.summary || "" });
        continue;
      } catch {}
    }

    // Fallback: ask OneBot get_image if url is missing
    if (!url && file && conn) {
      try {
        const info = await callOneBotApi(conn, "get_image", { file }, 5000);
        if (info?.url && /^https?:\/\//i.test(info.url)) {
          url = info.url;
        } else if (info?.file && fs.existsSync(info.file)) {
          const ext = guessExt("", info.file);
          const hash = crypto.createHash("md5").update(info.file + Date.now()).digest("hex").slice(0, 10);
          const dest = path.join(dir, `img-${Date.now()}-${hash}${ext}`);
          fs.copyFileSync(info.file, dest);
          const finalPath = await downscaleImageIfLarge(dest);
          out.push({ path: finalPath, summary: img?.summary || "" });
          continue;
        }
      } catch {}
    }

    if (url && /^https?:\/\//i.test(url)) {
      const saved = await fetchImageToFile(url, dir);
      if (saved) out.push({ path: saved, summary: img?.summary || "" });
    }
  }
  return out;
}

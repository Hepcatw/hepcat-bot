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
const MAX_VIDEO_BYTES = 30 * 1024 * 1024; // 30 MB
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

function guessVideoExt(contentType, urlOrFile) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("webm")) return ".webm";
  if (ct.includes("quicktime") || ct.includes("mov")) return ".mov";
  if (ct.includes("x-matroska") || ct.includes("mkv")) return ".mkv";
  if (ct.includes("mp4")) return ".mp4";
  const m = String(urlOrFile || "").match(/\.(mp4|mov|webm|mkv|m4v|avi)(?:$|\?)/i);
  if (m) return `.${m[1].toLowerCase()}`;
  return ".mp4";
}

async function probeVideoDuration(filePath) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { timeout: 4000, windowsHide: true },
    );
    const sec = Number.parseFloat(String(stdout || "").trim());
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 10) / 10 : null;
  } catch {
    return null;
  }
}

async function fetchVideoToFile(url, destDir, maxBytes = MAX_VIDEO_BYTES, fallbackName = "") {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) return null;
    const cl = Number(res.headers.get("content-length") || 0);
    if (Number.isFinite(cl) && cl > maxBytes) return null;

    const chunks = [];
    let total = 0;
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    }
    if (total === 0) return null;
    const buf = Buffer.concat(chunks, total);
    const hash = crypto.createHash("md5").update(buf).digest("hex").slice(0, 10);
    const ext = guessVideoExt(res.headers.get("content-type"), fallbackName || url);
    const filePath = path.join(destDir, `vid-${Date.now()}-${hash}${ext}`);
    fs.writeFileSync(filePath, buf);
    return { path: filePath, sizeBytes: total };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadInboundVideos(videos, conn, { maxCount = 1, maxBytes = MAX_VIDEO_BYTES } = {}) {
  if (!Array.isArray(videos) || videos.length === 0) return [];
  const dir = getMediaDir();
  pruneOldMedia(dir);
  const out = [];

  for (const vid of videos.slice(0, maxCount)) {
    let url = String(vid?.url || "").trim();
    const file = String(vid?.file || "").trim();
    const localPath = String(vid?.path || "").trim();
    const fileName = path.basename(file || localPath || "") || "video.mp4";

    const tryCopyLocal = async (srcPath) => {
      if (!srcPath || !fs.existsSync(srcPath)) return null;
      const st = fs.statSync(srcPath);
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
      const ext = guessVideoExt("", srcPath);
      const hash = crypto.createHash("md5").update(srcPath + Date.now()).digest("hex").slice(0, 10);
      const dest = path.join(dir, `vid-${Date.now()}-${hash}${ext}`);
      fs.copyFileSync(srcPath, dest);
      const durationSec = await probeVideoDuration(dest);
      return { path: dest, fileName, sizeBytes: st.size, durationSec };
    };

    if (!url && localPath) {
      try {
        const copied = await tryCopyLocal(localPath);
        if (copied) {
          out.push(copied);
          continue;
        }
      } catch {}
    }

    if (!url && file && fs.existsSync(file)) {
      try {
        const copied = await tryCopyLocal(file);
        if (copied) {
          out.push(copied);
          continue;
        }
      } catch {}
    }

    if (!url && file && conn) {
      try {
        const info = await callOneBotApi(conn, "get_file", { file, file_id: file }, 5000);
        if (info?.url && /^https?:\/\//i.test(info.url)) {
          url = info.url;
        } else if (info?.file && fs.existsSync(info.file)) {
          const copied = await tryCopyLocal(info.file);
          if (copied) {
            out.push(copied);
            continue;
          }
        }
      } catch {}
    }

    if (url && /^https?:\/\//i.test(url)) {
      const saved = await fetchVideoToFile(url, dir, maxBytes, fileName);
      if (saved) {
        const durationSec = await probeVideoDuration(saved.path);
        out.push({ path: saved.path, fileName, sizeBytes: saved.sizeBytes, durationSec });
      }
    }
  }
  return out;
}

export async function extractVideoKeyframeGrid(videoPath, { durationSec = null } = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) return null;
  const dir = getMediaDir();
  const baseId = `vframe-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const dur = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
    ? Number(durationSec)
    : (await probeVideoDuration(videoPath)) || 0;

  const ratios = dur >= 2.5 ? [0.12, 0.38, 0.64, 0.88] : dur >= 0.8 ? [0.2, 0.75] : [0];
  const framePaths = [];

  try {
    for (let i = 0; i < ratios.length; i++) {
      const ts = dur > 0 ? Math.max(0, Math.min(dur - 0.05, dur * ratios[i])) : 0;
      const outFrame = path.join(dir, `${baseId}-${i}.jpg`);
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-ss", ts.toFixed(2),
          "-i", videoPath,
          "-frames:v", "1",
          "-vf", "scale='min(480,iw)':-2",
          "-q:v", "4",
          outFrame,
        ],
        { timeout: 8000, windowsHide: true },
      );
      if (fs.existsSync(outFrame) && fs.statSync(outFrame).size > 0) {
        framePaths.push(outFrame);
      }
    }

    if (framePaths.length === 0) return null;
    if (framePaths.length === 1) return framePaths[0];

    const gridPath = path.join(dir, `${baseId}-grid.jpg`);
    const tileLayout = framePaths.length >= 4 ? "2x2" : `${framePaths.length}x1`;
    const inputs = [];
    const filterParts = [];
    for (let i = 0; i < framePaths.length; i++) {
      inputs.push("-i", framePaths[i]);
      filterParts.push(`[${i}:v]scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:black[v${i}]`);
    }
    const concatRefs = framePaths.map((_, i) => `[v${i}]`).join("");
    const filter = `${filterParts.join(";")};${concatRefs}concat=n=${framePaths.length}:v=1:a=0,tile=${tileLayout}:margin=4:padding=4[out]`;

    await execFileAsync(
      "ffmpeg",
      ["-y", ...inputs, "-filter_complex", filter, "-map", "[out]", "-frames:v", "1", "-q:v", "3", gridPath],
      { timeout: 10000, windowsHide: true },
    );

    if (fs.existsSync(gridPath) && fs.statSync(gridPath).size > 0) {
      for (const fp of framePaths) {
        try { fs.unlinkSync(fp); } catch {}
      }
      return gridPath;
    }
    return framePaths[0];
  } catch {
    return framePaths[0] || null;
  }
}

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
const MAX_MEDIA_DIR_BYTES = 200 * 1024 * 1024; // 200 MB hard cap
const PRUNE_THROTTLE_MS = 5 * 60 * 1000;
const RESIZE_MAX_EDGE = 1024;
const RESIZE_MIN_BYTES = 120 * 1024; // Only downscale files > 120 KB
let lastMediaPruneAt = 0;

async function downscaleImageIfLarge(filePath) {
  try {
    const ext = path.extname(filePath).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".bmp", ".webp"].includes(ext)) return filePath;
    const st = fs.statSync(filePath);
    if (st.size < RESIZE_MIN_BYTES) return filePath;

    const outPath = filePath.replace(/\.[^.]+$/, ".resized.jpg");
    if (process.platform === "win32") {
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
    } else {
      try {
        await execFileAsync(
          "convert",
          [filePath, "-auto-orient", "-resize", `${RESIZE_MAX_EDGE}x${RESIZE_MAX_EDGE}>`, "-strip", "-quality", "82", outPath],
          { timeout: 8000 },
        );
      } catch {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-i", filePath, "-vf", `scale='min(${RESIZE_MAX_EDGE},iw)':'min(${RESIZE_MAX_EDGE},ih)':force_original_aspect_ratio=decrease`, "-frames:v", "1", "-q:v", "4", outPath],
          { timeout: 8000 },
        );
      }
    }
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0 && fs.statSync(outPath).size < st.size) {
      try { fs.unlinkSync(filePath); } catch {}
      return outPath;
    }
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
  } catch {
    // Already small or converter unavailable -> clean up any partial output & keep original untouched
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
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
  const now = Date.now();
  if (now - lastMediaPruneAt < PRUNE_THROTTLE_MS) return;
  lastMediaPruneAt = now;
  try {
    const entries = [];
    let totalBytes = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const p = path.join(dir, ent.name);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > MAX_AGE_MS) {
          fs.unlinkSync(p);
        } else {
          entries.push({ p, mtimeMs: st.mtimeMs, size: st.size });
          totalBytes += st.size;
        }
      } catch {}
    }
    if (totalBytes > MAX_MEDIA_DIR_BYTES) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const e of entries) {
        if (totalBytes <= MAX_MEDIA_DIR_BYTES * 0.8) break;
        try {
          fs.unlinkSync(e.p);
          totalBytes -= e.size;
        } catch {}
      }
    }
  } catch {}
}

async function streamResponseToTempFile(res, destDir, prefix, maxBytes, ext) {
  const cl = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(cl) && cl > maxBytes) return null;
  const tmpPath = path.join(destDir, `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.part`);
  const hash = crypto.createHash("md5");
  const ws = fs.createWriteStream(tmpPath);
  let writeErr = null;
  ws.on("error", (err) => { writeErr = err; });
  let total = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      if (writeErr) throw writeErr;
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error("EXCEEDS_MAX_BYTES");
        }
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        hash.update(buf);
        if (!ws.write(buf)) {
          await new Promise((resolve, reject) => {
            const onErr = (err) => { ws.off("drain", onDrain); reject(err); };
            const onDrain = () => { ws.off("error", onErr); resolve(); };
            ws.once("error", onErr);
            ws.once("drain", onDrain);
          });
        }
      }
    }
    if (writeErr) throw writeErr;
    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()));
    });
    if (total === 0) {
      try { fs.unlinkSync(tmpPath); } catch {}
      return null;
    }
    const digest = hash.digest("hex").slice(0, 10);
    const finalPath = path.join(destDir, `${prefix}-${Date.now()}-${digest}${ext}`);
    fs.renameSync(tmpPath, finalPath);
    return { path: finalPath, sizeBytes: total };
  } catch {
    try { ws.destroy(); } catch {}
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    return null;
  }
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
    if (!res.ok || !res.body) return null;
    const ext = guessExt(res.headers.get("content-type"), url);
    const saved = await streamResponseToTempFile(res, destDir, "img", MAX_BYTES, ext);
    if (!saved) return null;
    return await downscaleImageIfLarge(saved.path);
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

    // If local file path already exists on disk, copy it into media dir (respecting MAX_BYTES)
    if (!url && file && fs.existsSync(file)) {
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size === 0 || st.size > MAX_BYTES) continue;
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
          const st = fs.statSync(info.file);
          if (!st.isFile() || st.size === 0 || st.size > MAX_BYTES) continue;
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
    const ext = guessVideoExt(res.headers.get("content-type"), fallbackName || url);
    return await streamResponseToTempFile(res, destDir, "vid", maxBytes, ext);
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

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB
const SUPPORTED_AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac"]);

function guessAudioExt(contentType, urlOrFile) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mpeg") || ct.includes("mp3")) return ".mp3";
  if (ct.includes("wav")) return ".wav";
  if (ct.includes("mp4") || ct.includes("m4a")) return ".m4a";
  if (ct.includes("aac")) return ".aac";
  if (ct.includes("opus")) return ".opus";
  if (ct.includes("ogg")) return ".ogg";
  if (ct.includes("flac")) return ".flac";
  if (ct.includes("amr")) return ".amr";
  const m = String(urlOrFile || "").match(/\.(mp3|wav|m4a|aac|ogg|opus|flac|amr|silk|slk)(?:$|\?)/i);
  if (m) return `.${m[1].toLowerCase()}`;
  return ".mp3";
}

async function transcodeAudioToMp3IfNeeded(filePath, destDir, maxBytes = MAX_AUDIO_BYTES) {
  const ext = path.extname(filePath).toLowerCase();
  if (SUPPORTED_AUDIO_EXTS.has(ext)) {
    return filePath;
  }
  const hash = crypto.createHash("md5").update(filePath + Date.now()).digest("hex").slice(0, 10);
  const mp3Path = path.join(destDir, `aud-${Date.now()}-${hash}.mp3`);
  try {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", filePath, "-vn", "-acodec", "libmp3lame", "-q:a", "4", mp3Path],
      { timeout: 15000, windowsHide: true },
    );
    if (fs.existsSync(mp3Path)) {
      const st = fs.statSync(mp3Path);
      if (st.size > 0 && st.size <= maxBytes) {
        try { fs.unlinkSync(filePath); } catch {}
        return mp3Path;
      }
      try { fs.unlinkSync(mp3Path); } catch {}
    }
  } catch {
    try { if (fs.existsSync(mp3Path)) fs.unlinkSync(mp3Path); } catch {}
  }
  try { fs.unlinkSync(filePath); } catch {}
  return null;
}

async function fetchAudioToFile(url, destDir, maxBytes = MAX_AUDIO_BYTES, fallbackName = "") {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) return null;
    const ext = guessAudioExt(res.headers.get("content-type"), fallbackName || url);
    return await streamResponseToTempFile(res, destDir, "aud", maxBytes, ext);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadInboundAudios(audios, conn, { maxCount = 2, maxBytes = MAX_AUDIO_BYTES } = {}) {
  if (!Array.isArray(audios) || audios.length === 0) return [];
  const dir = getMediaDir();
  pruneOldMedia(dir);
  const out = [];

  const finalizeAudio = async (rawPath, fileName) => {
    if (!rawPath) return null;
    const finalPath = await transcodeAudioToMp3IfNeeded(rawPath, dir, maxBytes);
    if (!finalPath || !fs.existsSync(finalPath)) return null;
    const st = fs.statSync(finalPath);
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) {
      try { fs.unlinkSync(finalPath); } catch {}
      return null;
    }
    const durationSec = await probeVideoDuration(finalPath);
    return { path: finalPath, fileName, sizeBytes: st.size, durationSec };
  };

  const tryCopyLocal = async (srcPath, fileName) => {
    if (!srcPath || !fs.existsSync(srcPath)) return null;
    const st = fs.statSync(srcPath);
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
    const ext = guessAudioExt("", srcPath);
    const hash = crypto.createHash("md5").update(srcPath + Date.now()).digest("hex").slice(0, 10);
    const dest = path.join(dir, `aud-${Date.now()}-${hash}${ext}`);
    fs.copyFileSync(srcPath, dest);
    return finalizeAudio(dest, fileName);
  };

  for (const aud of audios.slice(0, maxCount)) {
    let url = String(aud?.url || "").trim();
    const file = String(aud?.file || "").trim();
    const localPath = String(aud?.path || "").trim();
    const fileName = path.basename(file || localPath || "") || "voice.mp3";

    // Prefer OneBot get_record (SnowLuma converts QQ voice/AMR directly to MP3 base64)
    if (file && conn) {
      try {
        const info = await callOneBotApi(conn, "get_record", { file, out_format: "mp3" }, 10000);
        const b64 = typeof info?.base64 === "string" ? info.base64.trim() : "";
        if (b64 && Math.floor((b64.length * 3) / 4) <= maxBytes) {
          const buf = Buffer.from(b64, "base64");
          if (buf.length > 0 && buf.length <= maxBytes) {
            const hash = crypto.createHash("md5").update(buf).digest("hex").slice(0, 10);
            const dest = path.join(dir, `aud-${Date.now()}-${hash}.mp3`);
            fs.writeFileSync(dest, buf);
            const done = await finalizeAudio(dest, fileName.replace(/\.(?:amr|silk|slk)$/i, ".mp3"));
            if (done) {
              out.push(done);
              continue;
            }
          }
        }
        if (info?.file && !/^https?:\/\//i.test(info.file) && fs.existsSync(info.file)) {
          const copied = await tryCopyLocal(info.file, fileName);
          if (copied) {
            out.push(copied);
            continue;
          }
        }
        if (!url && info?.url && /^https?:\/\//i.test(info.url)) {
          url = info.url;
        } else if (!url && info?.file && /^https?:\/\//i.test(info.file)) {
          url = info.file;
        }
      } catch {}
    }

    if (localPath) {
      try {
        const copied = await tryCopyLocal(localPath, fileName);
        if (copied) {
          out.push(copied);
          continue;
        }
      } catch {}
    }

    if (file && fs.existsSync(file)) {
      try {
        const copied = await tryCopyLocal(file, fileName);
        if (copied) {
          out.push(copied);
          continue;
        }
      } catch {}
    }

    if (url && /^https?:\/\//i.test(url)) {
      const saved = await fetchAudioToFile(url, dir, maxBytes, fileName);
      if (saved) {
        const done = await finalizeAudio(saved.path, fileName);
        if (done) out.push(done);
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

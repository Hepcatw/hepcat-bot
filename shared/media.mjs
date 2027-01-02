// Download inbound QQ images to local media cache so Antigravity can inspect them via read_file.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { botTempDir } from "./config.mjs";
import path from "node:path";
import { promisify } from "node:util";
import { callOneBotApi } from "./onebot.mjs";
import { pipeline } from "node:stream/promises";
import { imageExtension, limitMedia, oneBotMediaId, openMediaSource } from "./media-source.mjs";

const execFileAsync = promisify(execFile);
const MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB (matches AcpClient inline limit)
const MAX_VIDEO_BYTES = 30 * 1024 * 1024; // 30 MB
const MAX_AGE_MS = 24 * 3600 * 1000; // 24 hours
const MAX_MEDIA_DIR_BYTES = 200 * 1024 * 1024; // 200 MB hard cap
const PRUNE_THROTTLE_MS = 5 * 60 * 1000;
const RESIZE_MAX_EDGE = 1024;
const RESIZE_MIN_BYTES = 120 * 1024; // Only downscale files > 120 KB
let lastMediaPruneAt = 0;

async function downscaleImageIfLarge(filePath) {
  let outPath = "";
  try {
    const ext = path.extname(filePath).toLowerCase();
    const st = fs.statSync(filePath);
    const isOversized = st.size > MAX_INLINE_IMAGE_BYTES;
    if (ext === ".gif") {
      // Preserve normal animated GIFs <= 4 MB; for oversized 4-10 MB GIFs extract a scaled
      // JPEG preview frame so AcpClient does not silently drop them.
      if (!isOversized) return filePath;
      outPath = filePath.replace(/\.[^.]+$/, ".resized.jpg");
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-protocol_whitelist", "file,pipe", "-i", filePath, "-vf", `scale='min(${RESIZE_MAX_EDGE},iw)':'min(${RESIZE_MAX_EDGE},ih)':force_original_aspect_ratio=decrease`, "-frames:v", "1", "-q:v", "4", outPath],
          { timeout: 8000, windowsHide: true },
        );
      } catch {
        if (process.platform !== "win32") {
          await execFileAsync(
            "convert",
            [`${filePath}[0]`, "-auto-orient", "-resize", `${RESIZE_MAX_EDGE}x${RESIZE_MAX_EDGE}>`, "-strip", "-quality", "82", outPath],
            { timeout: 8000 },
          );
        }
      }
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0 && fs.statSync(outPath).size <= MAX_INLINE_IMAGE_BYTES) {
        try { fs.unlinkSync(filePath); } catch {}
        return outPath;
      }
      try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
      return filePath;
    }
    if (![".jpg", ".jpeg", ".png", ".bmp", ".webp"].includes(ext)) return filePath;
    if (st.size < RESIZE_MIN_BYTES) return filePath;

    outPath = filePath.replace(/\.[^.]+$/, ".resized.jpg");
    if (process.platform === "win32") {
      const ps = [
        "Add-Type -AssemblyName System.Drawing;",
        "$src = $env:HEPCAT_IMG_SRC; $dst = $env:HEPCAT_IMG_DST; $max = [int]$env:HEPCAT_IMG_MAX; $force = $env:HEPCAT_IMG_FORCE -eq '1';",
        "$img = [System.Drawing.Image]::FromFile($src);",
        "try {",
        "  $w = $img.Width; $h = $img.Height;",
        "  if (-not $force -and $w -le $max -and $h -le $max) { exit 2 }",
        "  if ($w -le $max -and $h -le $max) { $nw = $w; $nh = $h } elseif ($w -ge $h) { $nw = $max; $nh = [int][Math]::Round($h * ($max / $w)) } else { $nh = $max; $nw = [int][Math]::Round($w * ($max / $h)) }",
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
        env: { ...process.env, HEPCAT_IMG_SRC: filePath, HEPCAT_IMG_DST: outPath, HEPCAT_IMG_MAX: String(RESIZE_MAX_EDGE), HEPCAT_IMG_FORCE: isOversized ? "1" : "0" },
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
          ["-y", "-protocol_whitelist", "file,pipe", "-i", filePath, "-vf", `scale='min(${RESIZE_MAX_EDGE},iw)':'min(${RESIZE_MAX_EDGE},ih)':force_original_aspect_ratio=decrease`, "-frames:v", "1", "-q:v", "4", outPath],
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
    try { if (outPath && fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
  }
  return filePath;
}

export function getMediaDir() {
  // Store in OS temp dir (NOT under ~/.gemini/) so Antigravity's hardcoded
  // .gemini protection boundary never blocks read_file on downloaded QQ images.
  const dir = path.join(botTempDir(), "hepcat-media");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw Error("Invalid media directory");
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

function mediaStem(dir, kind) {
  return path.join(dir, `${kind}-${Date.now()}-${crypto.randomBytes(5).toString("hex")}`);
}

function checkHeader(kind, head, type, source) {
  if (kind === "img") return imageExtension(head);
  if (/^(?:text\/|application\/(?:json|xml|.*mpegurl))/i.test(type)) return "";
  // Only self-contained containers go to ffprobe/ffmpeg, never a playlist.
  const tag = head.toString("latin1");
  const boxes = /^(?:....(?:ftyp|moov|mdat|wide|free)|RIFF....(?:AVI |WAVE)|OggS|\x1aE\xdf\xa3)/s;
  if (boxes.test(tag)) return kind === "vid" ? guessVideoExt(type, source) : guessAudioExt(type, source);
  if (kind === "aud" && /^(?:ID3|\xff[\xe0-\xff]|fLaC|#!AMR|\x02?#!SILK)/.test(tag)) return guessAudioExt(type, source);
  return "";
}

async function saveSource(source, dir, kind, maxBytes, fallbackName = "") {
  const signal = AbortSignal.timeout(kind === "img" ? 15_000 : 30_000);
  const stem = mediaStem(dir, kind);
  const tmp = stem + ".part";
  let own = false;
  try {
    const { body, type } = await openMediaSource(source, maxBytes, signal);
    const sink = fs.createWriteStream(tmp, { flags: "wx", mode: 0o600 });
    sink.once("open", () => { own = true; });
    // pipeline waits for close, including errors reported on the final write.
    await pipeline(body, limitMedia(maxBytes), sink, { signal });
    const head = Buffer.alloc(16);
    const fd = fs.openSync(tmp, "r");
    let count;
    try { count = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
    const ext = checkHeader(kind, head.subarray(0, count), type, fallbackName || source);
    if (!ext) return null;
    fs.renameSync(tmp, stem + ext);
    own = false;
    return { path: stem + ext, sizeBytes: sink.bytesWritten };
  } catch {
    return null;
  } finally {
    if (own) { try { fs.unlinkSync(tmp); } catch {} }
  }
}

async function saveFirst(sources, ...args) {
  for (const source of new Set(sources)) {
    if (typeof source !== "string" || !source.trim() || oneBotMediaId(source)) continue;
    const saved = await saveSource(source, ...args);
    if (saved) return saved;
  }
  return null;
}

async function saveAttachment(item, conn, dir, kind, maxBytes, name) {
  const direct = await saveFirst([item?.url, item?.path, item?.file], dir, kind, maxBytes, name);
  if (direct || !conn || !oneBotMediaId(item?.file)) return direct;
  const file = item.file;
  try {
    const info = kind === "img"
      ? await callOneBotApi(conn, "get_image", { file }, 5000)
      : await callOneBotApi(conn, "get_file", { file, file_id: file }, 5000);
    return await saveFirst([info?.url, info?.file, info?.path], dir, kind, maxBytes, name);
  } catch { return null; }
}

export async function downloadInboundImages(images, conn, maxCount = 3) {
  if (!Array.isArray(images) || !images.length) return [];
  const dir = getMediaDir();
  pruneOldMedia(dir);
  const out = [];
  for (const img of images.slice(0, maxCount)) {
    const saved = await saveAttachment(img, conn, dir, "img", MAX_BYTES);
    if (saved) {
      const finalPath = await downscaleImageIfLarge(saved.path);
      let sizeBytes = saved.sizeBytes || 0;
      try { sizeBytes = fs.statSync(finalPath).size; } catch {}
      out.push({
        path: finalPath,
        sizeBytes,
        oversized: sizeBytes > MAX_INLINE_IMAGE_BYTES,
        summary: img?.summary || "",
        ...(img?._sourceMeta ? { sourceMeta: img._sourceMeta } : {}),
      });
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
        "-v", "error", "-protocol_whitelist", "file,pipe",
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

export async function downloadInboundVideos(videos, conn, { maxCount = 1, maxBytes = MAX_VIDEO_BYTES } = {}) {
  if (!Array.isArray(videos) || !videos.length) return [];
  const dir = getMediaDir();
  pruneOldMedia(dir);
  const out = [];
  for (const vid of videos.slice(0, maxCount)) {
    const fileName = path.basename(String(vid?.file || vid?.path || "")) || "video.mp4";
    const saved = await saveAttachment(vid, conn, dir, "vid", Math.min(maxBytes, MAX_VIDEO_BYTES), fileName);
    if (saved) out.push({ ...saved, fileName, durationSec: await probeVideoDuration(saved.path) });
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
  const mp3Path = mediaStem(destDir, "aud") + ".mp3";
  try {
    await execFileAsync(
      "ffmpeg",
      ["-n", "-protocol_whitelist", "file,pipe", "-i", filePath, "-vn", "-acodec", "libmp3lame", "-q:a", "4", mp3Path],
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

async function recordSource(file, conn, dir, maxBytes) {
  if (!conn || !oneBotMediaId(file)) return null;
  try {
    const info = await callOneBotApi(conn, "get_record", { file, out_format: "mp3" }, 10000);
    const b64 = typeof info?.base64 === "string" ? info.base64.trim() : "";
    if (b64 && b64.length <= Math.ceil(maxBytes / 3) * 4) {
      const buf = Buffer.from(b64, "base64");
      if (buf.length <= maxBytes && checkHeader("aud", buf.subarray(0, 16), "", "voice.mp3")) {
        const dest = mediaStem(dir, "aud") + ".mp3";
        fs.writeFileSync(dest, buf, { flag: "wx", mode: 0o600 });
        return { path: dest, converted: true };
      }
    }
    return await saveFirst([info?.url, info?.file, info?.path], dir, "aud", maxBytes);
  } catch { return null; }
}

export async function downloadInboundAudios(audios, conn, { maxCount = 2, maxBytes = MAX_AUDIO_BYTES } = {}) {
  if (!Array.isArray(audios) || !audios.length) return [];
  const dir = getMediaDir();
  pruneOldMedia(dir);
  const out = [];
  maxBytes = Math.min(MAX_AUDIO_BYTES, maxBytes);
  for (const aud of audios.slice(0, maxCount)) {
    let fileName = path.basename(String(aud?.file || aud?.path || "")) || "voice.mp3";
    const saved = await recordSource(aud?.file, conn, dir, maxBytes) ||
      await saveFirst([aud?.path, aud?.file, aud?.url], dir, "aud", maxBytes, fileName);
    if (!saved) continue;
    const finalPath = await transcodeAudioToMp3IfNeeded(saved.path, dir, maxBytes);
    if (!finalPath) continue;
    if (saved.converted) fileName = fileName.replace(/\.(?:amr|silk|slk)$/i, ".mp3");
    try {
      const sizeBytes = fs.statSync(finalPath).size;
      if (sizeBytes > 0 && sizeBytes <= maxBytes) {
        out.push({ path: finalPath, fileName, sizeBytes, durationSec: await probeVideoDuration(finalPath) });
      }
    } catch {}
  }
  return out;
}

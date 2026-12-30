// All inbound attachments and sticker imports share the same read limits.
// Only the configured OneBot API client is allowed to talk to a local bridge.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getDataDir, botTempDir } from "./config.mjs";

const blocked = new net.BlockList();
for (const [ip, bits] of [
  ["0.0.0.0",8], ["10.0.0.0",8], ["100.64.0.0",10], ["127.0.0.0",8],
  ["169.254.0.0",16], ["172.16.0.0",12], ["192.0.0.0",24], ["192.0.2.0",24],
  ["192.88.99.0",24], ["192.168.0.0",16], ["198.18.0.0",15], ["198.51.100.0",24],
  ["203.0.113.0",24], ["224.0.0.0",3],
]) blocked.addSubnet(ip, bits, "ipv4");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::",3,"ipv6");
for (const [ip,bits] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]]) {
  blocked.addSubnet(ip,bits,"ipv6");
}

export function isPublicMediaAddress(ip) {
  if (net.isIPv4(ip)) return !blocked.check(ip,"ipv4");
  return net.isIPv6(ip) && !ip.includes("%") && globalV6.check(ip,"ipv6") && !blocked.check(ip,"ipv6");
}

export function oneBotMediaId(id) {
  // The OneBot bridge accepts opaque media IDs, including NTQQ GUIDs and
  // bracketed duplicate names. Never pass it a path, URL or parent traversal.
  return typeof id === "string" && !id.includes("..") &&
    /^[\p{L}\p{N}_+=@{}()\[\]-][\p{L}\p{N}._+=@{}()\[\] -]{0,1023}$/u.test(id);
}

export function mediaUrl(raw) {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g,"").replace(/\.$/,"");
  if (!["https:","http:"].includes(url.protocol) || url.username || url.password || url.port ||
      !host || (net.isIP(host) ? !isPublicMediaAddress(host) : !host.includes(".") || /(?:^|\.)(?:localhost|local|internal)$/i.test(host))) {
    throw Error("Media URL not allowed");
  }
  return url;
}

// Supply the checked address directly to the connecting socket. No second
// resolution, proxy inheritance, pooled connection or automatic redirect.
function lookupPublic(host, options, done) {
  dns.lookup(host, {all:true}, (error, addresses) => {
    if (error) return done(error);
    const pick = addresses.find(x => x.family === 4 && isPublicMediaAddress(x.address))
      || addresses.find(x => isPublicMediaAddress(x.address));
    if (!pick) return done(Error("No public media address"));
    if (options.all) return done(null, [pick]);
    done(null, pick.address, pick.family);
  });
}

async function remoteStream(raw, max, signal) {
  let url = mediaUrl(raw);
  for (let i = 0; i <= 3; i++) {
    signal.throwIfAborted();
    const transport = url.protocol === "https:" ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = transport.get(url, {
        headers: { "User-Agent":"Mozilla/5.0", "Accept-Encoding":"identity" },
        agent: false, lookup:lookupPublic, autoSelectFamily:false, signal,
      }, resolve);
      req.once("error",reject);
    });
    const {statusCode:code,headers} = response;
    if ([301,302,303,307,308].includes(code) && headers.location) {
      response.destroy();
      url = mediaUrl(new URL(headers.location,url));
      continue;
    }
    if (code !== 200 || Number(headers["content-length"]) > max
        || (headers["content-encoding"] && headers["content-encoding"] !== "identity")) {
      response.destroy();
      throw Error("Media response rejected");
    }
    return {body:response, type:String(headers["content-type"] || "")};
  }
  throw Error("Too many media redirects");
}

function allowedLocalPath(raw) {
  if (/^file:/i.test(raw)) {
    const url = new URL(raw);
    if (url.hostname || url.search || url.hash) throw Error("Local media only");
    raw = fileURLToPath(url);
  }
  if (!path.isAbsolute(raw) || /^[\\/]{2}/.test(raw) || raw.includes("\0")) throw Error("Invalid media path");
  const candidate = path.resolve(raw);
  const roots = [
    path.join(botTempDir(),"hepcat-media"), path.join(getDataDir(),"media"), path.join(getDataDir(),"stickers"),
    fileURLToPath(new URL("../assets/stickers",import.meta.url)),
    fileURLToPath(new URL("../assets/special-stickers",import.meta.url)),
    ...(process.env.HEPCAT_MEDIA_ROOTS || "").split(path.delimiter).filter(p => path.isAbsolute(p) && path.resolve(p)!==path.parse(p).root),
  ];
  const within = (dir,file) => {
    const rel = path.relative(dir,file);
    return rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  };
  for (const root of roots) {
    if (!within(root,candidate)) continue;
    if (fs.lstatSync(root).isSymbolicLink() || fs.lstatSync(candidate).isSymbolicLink()) break;
    const real = fs.realpathSync(candidate);
    if (within(fs.realpathSync(root),real)) return real;
  }
  throw Error("Media outside approved directories");
}

export async function openMediaSource(raw, max, signal) {
  if (!Number.isSafeInteger(max) || max < 1) throw Error("Invalid media limit");
  const source = String(raw || "").trim();
  if (/^https?:\/\//i.test(source)) return remoteStream(source,max,signal);
  const filename = allowedLocalPath(source);
  const st = fs.lstatSync(filename);
  if (!st.isFile() || st.nlink !== 1 || !st.size || st.size > max) throw Error("Invalid media file");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const file = await fs.promises.open(filename,flags);
  try {
    const opened = await file.stat();
    if (opened.dev !== st.dev || opened.ino !== st.ino || opened.nlink !== 1 || opened.size !== st.size || !opened.isFile()) {
      throw Error("Media file changed");
    }
    signal.throwIfAborted();
    return {body:file.createReadStream({autoClose:true,signal,end:st.size-1}),type:""};
  } catch (err) {
    await file.close();
    throw err;
  }
}

export function limitMedia(max) {
  let size = 0;
  return new Transform({
    transform(chunk, _, done) {
      size += chunk.length;
      if (size > max) return done(Error("Media size limit exceeded"));
      done(null,chunk);
    },
    flush(done) { done(size ? null : Error("Empty media")); },
  });
}

export function imageExtension(b) {
  if (b.length < 10) return "";
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return ".jpg";
  if (b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return ".png";
  if (/^GIF8[79]a/.test(b.toString("latin1",0,6))) return ".gif";
  if (b.toString("latin1",0,4)==="RIFF" && b.toString("latin1",8,12)==="WEBP") return ".webp";
  return "";
}

export async function readStickerBytes(raw, max) {
  const signal = AbortSignal.timeout(15_000);
  const {body} = await openMediaSource(raw,max,signal);
  const chunks = [];
  await pipeline(body, limitMedia(max), new Writable({
    write(chunk, _, done) { chunks.push(chunk); done(); },
  }), {signal});
  const bytes = Buffer.concat(chunks);
  if (!imageExtension(bytes)) throw Error("Unsupported sticker format");
  return bytes;
}

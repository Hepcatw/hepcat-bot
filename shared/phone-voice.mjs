import { request } from 'node:http';

const maxBytes = 6 * 1024 * 1024;
const forbidden = /[<>\p{Cc}]|\[CQ:|[a-z][\w+.-]*:\/\/|www\.|(?:mailto|data|javascript):|\/\/[\w.-]+/iu;

function infer(body) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: process.env.HEPCAT_BV2_SOCKET || '/tmp/hepcat-bv2.sock',
      path: '/infer',
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
    });
    const timer = setTimeout(() => req.destroy(new Error('Inference timeout')), 25000);
    req.once('close', () => clearTimeout(timer));
    req.once('error', reject);
    req.once('response', res => {
      res.once('error', reject);
      res.once('aborted', () => reject(new Error('Incomplete WAV')));
      if (res.statusCode !== 200 || Number(res.headers['content-length']) > maxBytes) {
        res.destroy();
        return resolve(null);
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          return resolve(null);
        }
        chunks.push(chunk);
      });
      res.once('end', () => resolve(res.complete ? Buffer.concat(chunks) : null));
    });
    req.end(body);
  });
}

export async function phoneVoice(text, style = 'daily') {
  try {
    if (typeof text !== 'string' || !text.trim() || [...text].length > 80 ||
        forbidden.test(text) || style !== 'daily') return null;
    const buf = await infer(Buffer.from(JSON.stringify({ text, style, speed: 1.0 })));
    if (!buf || buf.length <= 44 || buf.toString('latin1', 0, 4) !== 'RIFF' ||
        buf.toString('latin1', 8, 12) !== 'WAVE' || buf.readUInt32LE(4) !== buf.length - 8) return null;
    return [{ type: 'record', data: { file: 'base64://' + buf.toString('base64') } }];
  } catch {
    return null;
  }
}

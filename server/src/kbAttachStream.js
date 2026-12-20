// 单发附件流式取回：经当前手桥接 /fs/raw GET 直接流到本地临时文件（任意大小、不经过内存拼接）。
import crypto from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

function rawUrl(ep, remotePath) {
  const u = new URL(ep.url);
  u.pathname = '/fs/raw';
  u.search = '';
  u.searchParams.set('path', remotePath);
  return u;
}

export async function streamHandAttachmentToTemp({
  endId,
  remotePath,
  size = 0,
  sha256Prefix = '',
  destDir,
  headBytes = 262144,
}) {
  const id = String(endId || '').toLowerCase();
  if (!id || !remotePath) return null;
  if (!/\.(html?|xhtml|docx?|rtf|wps|pdf|txt)$/i.test(String(remotePath))) return null;
  const mcp = await import('./mcpHands.js').catch(() => null);
  const ep = mcp?.getHandEndpoint?.(id);
  if (!ep?.url || !ep?.token) return null;
  // 旧桥接的 /fs/raw 接受任意绝对路径且无附件校验：仅对 1.3.0+/声明 fsRawContained 的桥接走流式取回
  const meta = mcp?.getHandBridgeMeta?.(id) || {};
  const { versionGte } = await import('./util.js');
  if (meta.fsRawContained !== true && !versionGte(meta.version, '1.3.0')) return null;
  let res;
  try {
    res = await fetch(rawUrl(ep, remotePath), {
      headers: { Authorization: `Bearer ${ep.token}` },
    });
  } catch {
    return null;
  }
  if (!res.ok || !res.body) {
    try {
      await res.body?.cancel?.();
    } catch {
      // ignore
    }
    return null;
  }
  const headerTotal = Number(res.headers.get('x-total-size') || res.headers.get('content-length') || 0);
  const expected = Number(size) > 0 ? Number(size) : 0;
  if (expected && headerTotal && headerTotal !== expected) {
    try {
      await res.body.cancel?.();
    } catch {
      // ignore
    }
    return null;
  }
  await fs.mkdir(destDir, { recursive: true });
  const tmp = path.join(
    destDir,
    `.import-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let headLen = 0;
  const headChunks = [];
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      if (headLen < headBytes) {
        const take = chunk.subarray(0, Math.min(chunk.length, headBytes - headLen));
        headChunks.push(take);
        headLen += take.length;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(tmp));
    if (expected && bytes !== expected) throw new Error(`size mismatch: ${bytes} != ${expected}`);
    const digest = hash.digest('hex');
    const prefix = String(sha256Prefix || '').toLowerCase();
    if (prefix && !digest.startsWith(prefix)) throw new Error('sha256 mismatch');
    return { tempPath: tmp, bytes, sha256: digest, head: Buffer.concat(headChunks) };
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
    return null;
  }
}

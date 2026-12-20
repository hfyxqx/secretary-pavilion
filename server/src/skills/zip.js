import { promises as fs } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 把一组文件打成标准 zip（UTF-8 文件名，尽量 deflate）。 */
export function buildZip(entries = []) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const ent of entries) {
    const name = String(ent?.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name) continue;
    const raw = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data ?? ''), 'utf8');
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 6 });
    const compressed = deflated.length < raw.length;
    const data = compressed ? deflated : raw;
    const method = compressed ? 8 : 0;
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

function decodeName(buf, utf8Flag) {
  if (utf8Flag) return buf.toString('utf8');
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

function assertSafeEntryName(raw) {
  const name = String(raw || '').replace(/\\/g, '/');
  if (!name || name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new Error(`zip 含非法路径: ${raw}`);
  const segs = name.split('/');
  if (segs.some((s) => s === '..' || s === '')) throw new Error(`zip 含非法路径: ${raw}`);
  return name;
}

function parseZipBuffer(buf, { maxEntries = 10000, maxTotalBytes = 500 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('不是有效的 zip 文件');
  const minPos = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到目录）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('暂不支持 ZIP64 超大压缩包');
  if (count > maxEntries) throw new Error(`zip 文件数过多（${count}）`);
  if (cdOffset + cdSize > buf.length) throw new Error('zip 目录损坏');
  const entries = [];
  let pos = cdOffset;
  let totalBytes = 0;
  for (let i = 0; i < count; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('zip 目录损坏');
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeName(nameBuf, (flags & 0x800) !== 0);
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue; // 目录项
    if (method !== 0 && method !== 8) throw new Error(`不支持的 zip 压缩方式 ${method}: ${name}`);
    const path = assertSafeEntryName(name);
    totalBytes += uncompSize;
    if (totalBytes > maxTotalBytes) throw new Error('zip 解压后过大');
    entries.push({ path, method, compSize, size: uncompSize, localOffset });
  }
  return entries;
}

function extractZipEntryBuffer(buf, entry, maxOutputLength = Infinity) {
  const pos = entry.localOffset;
  if (pos + 30 > buf.length || buf.readUInt32LE(pos) !== 0x04034b50) throw new Error(`zip 条目损坏: ${entry.path}`);
  const nameLen = buf.readUInt16LE(pos + 26);
  const extraLen = buf.readUInt16LE(pos + 28);
  const start = pos + 30 + nameLen + extraLen;
  if (start + entry.compSize > buf.length) throw new Error(`zip 条目数据越界: ${entry.path}`);
  const data = buf.subarray(start, start + entry.compSize);
  if (entry.method === 0) {
    if (data.length !== entry.size) throw new Error(`zip 条目大小与声明不符: ${entry.path}`);
    if (data.length > maxOutputLength) throw new Error('zip 解压后过大');
    return Buffer.from(data);
  }
  if (entry.method === 8) {
    if (entry.size > maxOutputLength) throw new Error('zip 解压后过大');
    let out;
    try {
      out = inflateRawSync(data, { maxOutputLength: Math.max(1, Math.min(entry.size, maxOutputLength)) });
    } catch (e) {
      throw new Error(`zip 条目解压失败（可能声明大小与实际不符）: ${entry.path}（${e.message}）`);
    }
    if (out.length !== entry.size) throw new Error(`zip 条目大小与声明不符: ${entry.path}`);
    return out;
  }
  throw new Error(`不支持的 zip 压缩方式 ${entry.method}`);
}

export function openZipBuffer(buf, limits) {
  const entries = parseZipBuffer(buf, limits);
  const maxTotalBytes = limits?.maxTotalBytes ?? 500 * 1024 * 1024;
  let actualTotal = 0;
  const map = new Map(entries.map((e) => [e.path, e]));
  const readEntry = (e) => {
    const remaining = maxTotalBytes - actualTotal;
    if (remaining <= 0) throw new Error('zip 解压后过大');
    const out = extractZipEntryBuffer(buf, e, Math.min(e.size, remaining));
    actualTotal += out.length;
    if (actualTotal > maxTotalBytes) throw new Error('zip 解压后过大');
    return out;
  };
  return {
    entries,
    has: (p) => map.has(p),
    getEntry: (p) => map.get(p) || null,
    read: (p) => {
      const e = map.get(p);
      if (!e) return null;
      return readEntry(e);
    },
    readAll: () => entries.map((e) => ({ path: e.path, size: e.size, data: readEntry(e) })),
    close: async () => {},
  };
}

async function readRange(fh, position, length) {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, position + off);
    if (!bytesRead) break;
    off += bytesRead;
  }
  return off === length ? buf : buf.subarray(0, off);
}

/** 从文件打开 zip（只读目录与按需读条目，不把整个大包读进内存）。 */
export async function openZipFile(filePath, limits) {
  const fh = await fs.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const size = st.size;
    if (size < 22) throw new Error('不是有效的 zip 文件');
    const tailLen = Math.min(size, 65557 + 22);
    const tail = await readRange(fh, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到目录）');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('暂不支持 ZIP64 超大压缩包');
    const maxEntries = limits?.maxEntries ?? 10000;
    const maxTotalBytes = limits?.maxTotalBytes ?? 500 * 1024 * 1024;
    if (count > maxEntries) throw new Error(`zip 文件数过多（${count}）`);
    const cd = await readRange(fh, cdOffset, cdSize);
    const entries = [];
    let pos = 0;
    let totalBytes = 0;
    for (let i = 0; i < count; i += 1) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw new Error('zip 目录损坏');
      const flags = cd.readUInt16LE(pos + 8);
      const method = cd.readUInt16LE(pos + 10);
      const compSize = cd.readUInt32LE(pos + 20);
      const uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const localOffset = cd.readUInt32LE(pos + 42);
      const nameBuf = cd.subarray(pos + 46, pos + 46 + nameLen);
      const name = decodeName(nameBuf, (flags & 0x800) !== 0);
      pos += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;
      if (method !== 0 && method !== 8) throw new Error(`不支持的 zip 压缩方式 ${method}: ${name}`);
      const pathName = assertSafeEntryName(name);
      totalBytes += uncompSize;
      if (totalBytes > maxTotalBytes) throw new Error('zip 解压后过大');
      entries.push({ path: pathName, method, compSize, size: uncompSize, localOffset });
    }
    const map = new Map(entries.map((e) => [e.path, e]));
    let closed = false;
    let actualTotal = 0;
    const readEntry = async (entry) => {
      const remaining = maxTotalBytes - actualTotal;
      if (remaining <= 0) throw new Error('zip 解压后过大');
      const local = await readRange(fh, entry.localOffset, 30);
      if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) throw new Error(`zip 条目损坏: ${entry.path}`);
      const nameLen = local.readUInt16LE(26);
      const extraLen = local.readUInt16LE(28);
      const dataStart = entry.localOffset + 30 + nameLen + extraLen;
      const data = await readRange(fh, dataStart, entry.compSize);
      if (data.length !== entry.compSize) throw new Error(`zip 条目数据越界: ${entry.path}`);
      if (entry.method === 0) {
        if (data.length !== entry.size) throw new Error(`zip 条目大小与声明不符: ${entry.path}`);
        if (data.length > remaining) throw new Error('zip 解压后过大');
        actualTotal += data.length;
        return Buffer.from(data);
      }
      if (entry.size > remaining) throw new Error('zip 解压后过大');
      let out;
      try {
        out = inflateRawSync(data, { maxOutputLength: Math.max(1, Math.min(entry.size, remaining)) });
      } catch (e) {
        throw new Error(`zip 条目解压失败（可能声明大小与实际不符）: ${entry.path}（${e.message}）`);
      }
      if (out.length !== entry.size) throw new Error(`zip 条目大小与声明不符: ${entry.path}`);
      actualTotal += out.length;
      if (actualTotal > maxTotalBytes) throw new Error('zip 解压后过大');
      return out;
    };
    return {
      entries,
      has: (p) => map.has(p),
      getEntry: (p) => map.get(p) || null,
      read: async (p) => {
        const e = map.get(p);
        if (!e) return null;
        return await readEntry(e);
      },
      readAll: async () => {
        const out = [];
        for (const e of entries) out.push({ path: e.path, size: e.size, data: await readEntry(e) });
        return out;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await fh.close().catch(() => {});
      },
    };
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
}

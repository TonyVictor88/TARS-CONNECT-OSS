/**
 * 零依赖 zip 解析 / 解压（§3.5 外部导入）
 *
 * 职责边界：
 *  - 仅用 Node 内置 `node:zlib` 的 `inflateRawSync`，自解析中央目录；
 *  - 支持 method 0(store) / 8(deflate)；不支持 zip64 / 加密包（遇之按 bad_zip 拒）；
 *  - 体积 / 条目数 / 解压总量三道闸在解析与落盘两个阶段各校一遍；
 *  - 条目名路径穿越（zip slip）在 resolve 归一化后做前缀比对，拒绝逃逸临时目录；
 *  - 本模块不读 plugins/ 既有插件、不 import 任何插件代码，布局/白名单/id 语义由 runtime 层判定。
 *
 * 安全闸落点（与 docs/plugin-contract.md §3.5 错误码一一对应）：
 *  - too_large       包体 / 解压总量 / 条目数超限；
 *  - bad_zip_entry   条目名非法（.. / 绝对路径 / 盘符 / UNC / 反斜杠 / resolve 逃逸）；
 *  - bad_zip         不是合法 zip（签名缺失 / 中央目录读不出 / CRC 不符 / 不支持的 method）。
 */
import { inflateRawSync } from 'node:zlib';
import { join, resolve, sep, basename } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';

/* ------------------------------------------------------------------ */
/* 类型                                                                 */
/* ------------------------------------------------------------------ */

/** 导入限额（由 config.ts 注入，便于单测构造短上限）。 */
export type ZipLimits = {
  maxBytes: number;
  maxUnzipped: number;
  maxEntries: number;
};

export type ZipErrorCode = 'bad_zip' | 'too_large' | 'bad_zip_entry';

/** 解析失败：code 对齐契约错误码；message 只含相对条目名/内部原因，绝不带绝对路径。 */
export class ZipError extends Error {
  readonly code: ZipErrorCode;
  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

export type ZipEntry = {
  /** 归档内相对名，统一用正斜杠分隔（目录条目以 '/' 结尾）。 */
  name: string;
  /** 压缩方式：0=store，8=deflate。 */
  method: 0 | 8;
  /** 中央目录记录的 CRC32（未校验前的期望值）。 */
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  /** 解压后的内容；目录条目为空 Buffer。 */
  data: Buffer;
  isDirectory: boolean;
};

/* ------------------------------------------------------------------ */
/* CRC32（标准以太网多项式 0xEDB88320，懒建表）                          */
/* ------------------------------------------------------------------ */

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(buf: Buffer): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ */
/* 二进制小工具（全部按小端读）                                          */
/* ------------------------------------------------------------------ */

function u16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off);
}

function u32(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off);
}

/** 文件名解码：bit 11 置位按 UTF-8，否则按 latin1（cp437 近似）；fatal 关闭，坏字节替换。 */
function decodeName(raw: Buffer, flags: number): string {
  if (flags & 0x0800) {
    return new TextDecoder('utf-8', { fatal: false }).decode(raw);
  }
  return new TextDecoder('latin1', { fatal: false }).decode(raw);
}

/* ------------------------------------------------------------------ */
/* 条目名安全判定（zip slip 防护）                                       */
/* ------------------------------------------------------------------ */

/**
 * 判定条目名是否为安全相对路径。
 * 拒绝：空名、绝对路径、盘符、UNC、反斜杠、`..` 分段、中间空分段（`a//b`）。
 * 注意：这里只做词法判定；落盘前还会再做一次 resolve 前缀比对（见 safeResolve）。
 */
export function isSafeRelativeName(name: string): boolean {
  if (name === '') return false;
  if (name.startsWith('/')) return false;
  if (name.includes('\\')) return false;
  // 盘符：X: 或 X:/（Windows）
  if (/^[A-Za-z]:/.test(name)) return false;
  // UNC：以 // 开头
  if (name.startsWith('//')) return false;
  const segs = name.split('/');
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (seg === '..') return false;
    if (seg === '.' ) return false;
    // 中间空分段（结尾 '/' 的目录条目除外，结尾空段单独放行）
    if (seg === '' && i !== segs.length - 1) return false;
  }
  return true;
}

/**
 * resolve 归一化后比对前缀：目标必须等于 baseDir，或位于 baseDir 之下（带分隔符边界）。
 * 比纯字符串 startsWith 稳：先 resolve 消除 `..` / 符号差异 / 重复分隔符，再比目录边界。
 * 逃逸返回 null。
 */
export function safeResolve(baseDir: string, name: string): string | null {
  const target = resolve(baseDir, name);
  if (target === baseDir) return target;
  if (target.startsWith(baseDir + sep)) return target;
  return null;
}

/* ------------------------------------------------------------------ */
/* EOCD / 中央目录解析                                                   */
/* ------------------------------------------------------------------ */

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/** 从 buf 尾部定位 EOCD record（注释最长 65535 字节）；找不到抛 bad_zip。 */
function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let off = buf.length - 22; off >= min; off -= 1) {
    if (u32(buf, off) === EOCD_SIG) return off;
  }
  throw new ZipError('bad_zip', 'EOCD record 未找到（不是合法 zip 或已损坏）');
}

/**
 * 解析整个 zip 并解压全部条目。
 *
 * 闸位：
 *  - 入口先校包体长度（maxBytes）；
 *  - 逐条校条目数（maxEntries）、单条/累计解压量（maxUnzipped）；
 *  - 每条解压后校 CRC32；method 仅接受 0 / 8。
 *
 * @throws ZipError  code ∈ bad_zip | too_large | bad_zip_entry
 */
export function readZipEntries(buf: Buffer, limits: ZipLimits): ZipEntry[] {
  if (buf.length > limits.maxBytes) {
    throw new ZipError('too_large', `包体 ${buf.length} 字节超过上限 ${limits.maxBytes}`);
  }
  if (buf.length < 22) {
    throw new ZipError('bad_zip', '缓冲区过短，不是合法 zip');
  }

  const eocd = findEocd(buf);
  const totalEntries = u16(buf, eocd + 10);
  const cdOffset = u32(buf, eocd + 16);
  const cdSize = u32(buf, eocd + 12);

  if (totalEntries === 0) {
    throw new ZipError('bad_zip', 'zip 内没有任何条目');
  }
  if (totalEntries > limits.maxEntries) {
    throw new ZipError('too_large', `条目数 ${totalEntries} 超过上限 ${limits.maxEntries}`);
  }
  // 中央目录范围必须落在缓冲区内（防越界读）
  if (cdOffset > buf.length || cdOffset + cdSize > buf.length) {
    throw new ZipError('bad_zip', '中央目录越出缓冲区范围');
  }

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  let unzippedTotal = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length) {
      throw new ZipError('bad_zip', '中央目录条目截断');
    }
    if (u32(buf, cursor) !== CD_SIG) {
      throw new ZipError('bad_zip', `中央目录第 ${i + 1} 条签名不符`);
    }
    const method = u16(buf, cursor + 10);
    const flags = u16(buf, cursor + 8);
    const crc = u32(buf, cursor + 16);
    const compSize = u32(buf, cursor + 20);
    const uncompSize = u32(buf, cursor + 24);
    const nameLen = u16(buf, cursor + 28);
    const extraLen = u16(buf, cursor + 30);
    const commentLen = u16(buf, cursor + 32);
    const localOffset = u32(buf, cursor + 42);

    if (method !== 0 && method !== 8) {
      throw new ZipError('bad_zip', `不支持的压缩 method=${method}（仅支持 0/8）`);
    }
    // zip64：大小字段为 0xffffffff 视为不支持
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('bad_zip', 'zip64 条目不支持');
    }

    const nameRaw = buf.slice(cursor + 46, cursor + 46 + nameLen);
    const name = decodeName(nameRaw, flags);

    if (!isSafeRelativeName(name)) {
      throw new ZipError('bad_zip_entry', `条目名非法：${name || '<空>'}`);
    }

    if (uncompSize > limits.maxUnzipped) {
      throw new ZipError('too_large', `单条目解压后 ${uncompSize} 字节超过上限 ${limits.maxUnzipped}`);
    }
    unzippedTotal += uncompSize;
    if (unzippedTotal > limits.maxUnzipped) {
      throw new ZipError('too_large', `解压总量 ${unzippedTotal} 字节超过上限 ${limits.maxUnzipped}`);
    }

    // 定位本地头数据段
    if (localOffset + 30 > buf.length) {
      throw new ZipError('bad_zip', `条目 ${name} 本地头越界`);
    }
    if (u32(buf, localOffset) !== LOCAL_SIG) {
      throw new ZipError('bad_zip', `条目 ${name} 本地头签名不符`);
    }
    const localNameLen = u16(buf, localOffset + 26);
    const localExtraLen = u16(buf, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new ZipError('bad_zip', `条目 ${name} 数据段越界`);
    }

    const rawData = buf.slice(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawData);
    } else {
      try {
        data = inflateRawSync(rawData);
      } catch (err) {
        throw new ZipError('bad_zip', `条目 ${name} 解压失败：${(err as Error).message || String(err)}`);
      }
    }

    if (data.length !== uncompSize) {
      throw new ZipError('bad_zip', `条目 ${name} 解压长度不符（期望 ${uncompSize}，实得 ${data.length}）`);
    }
    if (crc32(data) !== crc) {
      throw new ZipError('bad_zip', `条目 ${name} CRC32 校验不符`);
    }

    entries.push({
      name,
      method: method as 0 | 8,
      crc32: crc,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      data,
      isDirectory: name.endsWith('/'),
    });

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

/* ------------------------------------------------------------------ */
/* 安全落盘到临时目录                                                    */
/* ------------------------------------------------------------------ */

/**
 * 把条目写入 destDir（调用方保证 destDir 是新建的随机临时目录）。
 *  - 逐条目 resolve 前缀比对，逃逸即抛 bad_zip_entry；
 *  - 落盘过程中累计写入字节，二次校验 maxUnzipped；
 *  - 目录条目只建目录，不写文件。
 *
 * @throws ZipError
 */
export function materializeEntries(entries: ZipEntry[], destDir: string, limits: ZipLimits): number {
  let written = 0;
  for (const entry of entries) {
    if (entry.isDirectory) {
      const dirTarget = safeResolve(destDir, entry.name);
      if (!dirTarget) {
        throw new ZipError('bad_zip_entry', `目录条目逃逸：${entry.name}`);
      }
      mkdirSync(dirTarget, { recursive: true });
      continue;
    }

    const target = safeResolve(destDir, entry.name);
    if (!target) {
      throw new ZipError('bad_zip_entry', `条目逃逸出临时目录：${entry.name}`);
    }
    const parent = resolve(target, '..');
    mkdirSync(parent, { recursive: true });

    written += entry.data.length;
    if (written > limits.maxUnzipped) {
      throw new ZipError('too_large', `落盘总量 ${written} 字节超过上限 ${limits.maxUnzipped}`);
    }
    writeFileSync(target, entry.data);
  }
  return written;
}

/** 等待临时文件清理，避免 Windows 中文路径上的同步递归删除静默残留。 */
export async function cleanupDir(dir: string): Promise<boolean> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch (err) {
    console.warn('[plugins] 清理临时目录失败', basename(dir), (err as NodeJS.ErrnoException).code);
    return false;
  }
}

/** 取条目 basename（正斜杠分隔；用于白名单比对）。 */
export function entryBasename(name: string): string {
  return basename(name.replace(/\//g, sep));
}

/** 供内部拼路径（仅本模块受控使用，外部传入的名字已过 safeResolve）。 */
export function joinSafe(baseDir: string, name: string): string {
  return join(baseDir, name);
}

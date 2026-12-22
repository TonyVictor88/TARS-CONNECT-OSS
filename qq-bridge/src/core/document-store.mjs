// SPDX-License-Identifier: MIT
// Clean-room MIT implementation of a revision-checked per-session JSON DocumentStore.
// Written from scratch for TARS-CONNECT-OSS using only Node.js built-ins.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DOC_KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const DEFAULT_MAX_BYTES = 256 * 1024;

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function assertValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new Error('无效会话 ID：仅允许 1–64 个字母、数字、下划线或连字符');
  }
  return sessionId;
}

function assertValidKey(key) {
  if (typeof key !== 'string' || !DOC_KEY_RE.test(key)) {
    throw new Error('无效文档 key：需以小写字母开头，仅含小写字母、数字、下划线或连字符（1–64 位）');
  }
  return key;
}

function assertInsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('文档路径越界');
  }
}

async function assertNotSymlink(filePath) {
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new Error('拒绝读写符号链接文档');
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
}

export class DocumentStore {
  /**
   * @param {string} rootDir Base directory for persisted session documents.
   * @param {string} owner Namespace identifier isolating extensions.
   * @param {{ maxBytes?: number }} [options]
   */
  constructor(rootDir, owner, options = {}) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
      throw new Error('DocumentStore 需要非空 rootDir');
    }
    if (typeof owner !== 'string' || !owner.trim()) {
      throw new Error('DocumentStore 需要非空 owner');
    }
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error('DocumentStore maxBytes 必须为正整数');
    }
    this.rootDir = path.resolve(rootDir);
    this.ownerDir = sha256Hex(owner).slice(0, 20);
    this.maxBytes = maxBytes;
    this.queues = new Map();
  }

  #resolvePath(sessionId, key) {
    const safeSession = assertValidSessionId(sessionId);
    const safeKey = assertValidKey(key);
    const docPath = path.join(
      this.rootDir,
      'sessions',
      safeSession,
      'extensions',
      this.ownerDir,
      'documents',
      `${safeKey}.json`,
    );
    assertInsideRoot(this.rootDir, docPath);
    return docPath;
  }

  #enqueue(docPath, work) {
    const prev = this.queues.get(docPath) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    this.queues.set(docPath, next);
    void next.finally(() => {
      if (this.queues.get(docPath) === next) this.queues.delete(docPath);
    }).catch(() => {});
    return next;
  }

  async #readRaw(docPath) {
    await assertNotSymlink(docPath);
    try {
      return await fs.readFile(docPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async read(sessionId, key) {
    const docPath = this.#resolvePath(sessionId, key);
    const raw = await this.#readRaw(docPath);
    if (raw === null) return { revision: null, data: null };
    return {
      revision: sha256Hex(raw),
      data: JSON.parse(raw.toString('utf8')),
    };
  }

  async save(sessionId, { key, revision, data } = {}) {
    const docPath = this.#resolvePath(sessionId, key);
    if (revision !== null && (typeof revision !== 'string' || revision.length === 0)) {
      throw new Error('保存文档必须携带读取时的 revision，新文档使用 null');
    }
    const serialized = JSON.stringify(data, null, 2);
    if (serialized === undefined) {
      throw new Error('文档内容必须为可序列化 JSON 值');
    }
    const payload = Buffer.from(serialized + '\n', 'utf8');
    if (payload.length > this.maxBytes) {
      throw new Error(`文档超过大小上限（${payload.length} > ${this.maxBytes} 字节）`);
    }
    const nextRevision = sha256Hex(payload);

    return this.#enqueue(docPath, async () => {
      const currentRaw = await this.#readRaw(docPath);
      const currentRevision = currentRaw === null ? null : sha256Hex(currentRaw);
      if (currentRevision !== revision) {
        throw new Error(`文档版本冲突：期望 ${revision ?? 'null'}，当前 ${currentRevision ?? 'null'}，请重新读取后再保存`);
      }
      await fs.mkdir(path.dirname(docPath), { recursive: true });
      const tmpPath = `${docPath}.tmp-${randomUUID()}`;
      try {
        const handle = await fs.open(tmpPath, 'wx', 0o600);
        try {
          await handle.writeFile(payload);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(tmpPath, docPath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
      return { revision: nextRevision, data: JSON.parse(serialized) };
    });
  }
}

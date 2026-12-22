// SPDX-License-Identifier: MIT
// Clean-room MIT implementation of a revision-checked per-session JSON DocumentStore
// with cross-process exclusive file locking. Written from scratch using Node.js built-ins.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DOC_KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STALE_LOCK_MS = 15000;

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientAccessError(err) {
  return Boolean(err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES'));
}

function isPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // EPERM means the process exists under another user/privilege; only ESRCH means gone.
    return Boolean(err && err.code === 'ESRCH');
  }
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

async function renameWithRetry(src, dst) {
  const maxAttempts = 12;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(src, dst);
      return;
    } catch (err) {
      if (!isTransientAccessError(err) || attempt === maxAttempts) throw err;
      await sleep(5 + attempt * 5);
    }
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

async function readLockMeta(lockPath) {
  try {
    const st = await fs.lstat(lockPath);
    if (st.isSymbolicLink()) {
      throw new Error('拒绝使用符号链接锁文件');
    }
    const raw = await fs.readFile(lockPath, 'utf8');
    let meta = null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed;
      }
    } catch {
      meta = null;
    }
    return { mtimeMs: st.mtimeMs, raw, meta };
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function readLockMetaWithRetry(lockPath, maxAttempts = 8) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await readLockMeta(lockPath);
    } catch (err) {
      if (!isTransientAccessError(err) || attempt === maxAttempts) throw err;
      await sleep(5 + attempt * 5);
    }
  }
}

export class DocumentStore {
  /**
   * @param {string} rootDir Base directory for persisted session documents.
   * @param {string} owner Namespace identifier isolating extensions.
   * @param {{ maxBytes?: number, lockTimeoutMs?: number, staleLockMs?: number }} [options]
   */
  constructor(rootDir, owner, options = {}) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
      throw new Error('DocumentStore 需要非空 rootDir');
    }
    if (typeof owner !== 'string' || !owner.trim()) {
      throw new Error('DocumentStore 需要非空 owner');
    }
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error('DocumentStore maxBytes 必须为正整数');
    }
    if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) {
      throw new Error('DocumentStore lockTimeoutMs 必须为正整数');
    }
    if (!Number.isSafeInteger(staleLockMs) || staleLockMs < 1) {
      throw new Error('DocumentStore staleLockMs 必须为正整数');
    }
    this.rootDir = path.resolve(rootDir);
    this.ownerDir = sha256Hex(owner).slice(0, 20);
    this.maxBytes = maxBytes;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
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

  async #withFileLock(docPath, work) {
    await fs.mkdir(path.dirname(docPath), { recursive: true });
    const lockPath = `${docPath}.lock`;
    const token = randomUUID();
    const lockBody = JSON.stringify({
      pid: process.pid,
      token,
      createdAt: Date.now(),
    });
    const deadline = Date.now() + this.lockTimeoutMs;

    while (true) {
      let handle;
      try {
        handle = await fs.open(lockPath, 'wx', 0o600);
      } catch (err) {
        if (!err || (err.code !== 'EEXIST' && !isTransientAccessError(err))) {
          throw err;
        }
        if (err.code !== 'EEXIST') {
          const exists = await fs.lstat(lockPath).then(() => true, () => false);
          if (!exists) {
            if (Date.now() >= deadline) throw err;
            await sleep(5 + Math.floor(Math.random() * 20));
            continue;
          }
        }

        let info;
        try {
          info = await readLockMeta(lockPath);
        } catch (metaErr) {
          if (isTransientAccessError(metaErr)) {
            if (Date.now() >= deadline) throw metaErr;
            await sleep(5 + Math.floor(Math.random() * 20));
            continue;
          }
          throw metaErr;
        }

        if (info) {
          const ageMs = Date.now() - info.mtimeMs;
          const hasValidPid = info.meta && Number.isSafeInteger(info.meta.pid) && info.meta.pid > 0 && typeof info.meta.token === 'string';
          // V031-01: Never steal a lock owned by a live or unknown-status PID based on age alone.
          const reclaimDeadOwner = hasValidPid && isPidDead(info.meta.pid);
          // V031-02: Only reclaim empty/unparseable locks (e.g., hard crash mid-init) after staleLockMs.
          const reclaimAbandonedInit = !hasValidPid && ageMs > this.staleLockMs;

          if (reclaimDeadOwner || reclaimAbandonedInit) {
            try {
              const latest = await readLockMeta(lockPath);
              const latestAgeMs = latest ? Date.now() - latest.mtimeMs : 0;
              const stillMatches = latest && latest.raw === info.raw
                && (reclaimDeadOwner || latestAgeMs > this.staleLockMs);
              if (stillMatches) {
                await fs.unlink(lockPath).catch(() => {});
                continue;
              }
            } catch (reclaimErr) {
              if (isTransientAccessError(reclaimErr)) {
                if (Date.now() >= deadline) throw reclaimErr;
                await sleep(5 + Math.floor(Math.random() * 20));
                continue;
              }
              throw reclaimErr;
            }
          }
        }

        if (Date.now() >= deadline) {
          throw new Error('文档写入锁超时，请稍后重试');
        }
        await sleep(5 + Math.floor(Math.random() * 20));
        continue;
      }

      // V031-02: Guarantee cleanup if writing lock metadata fails after exclusive creation.
      try {
        await handle.writeFile(lockBody, 'utf8');
      } catch (initErr) {
        await handle.close().catch(() => {});
        await fs.unlink(lockPath).catch(() => {});
        throw initErr;
      }
      await handle.close();

      try {
        return await work(lockPath, token);
      } finally {
        const info = await readLockMetaWithRetry(lockPath).catch(() => null);
        if (info?.meta?.token === token) {
          await fs.unlink(lockPath).catch(() => {});
        }
      }
    }
  }

  async #readRaw(docPath) {
    await assertNotSymlink(docPath);
    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fs.readFile(docPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        if (!isTransientAccessError(err) || attempt === maxAttempts) throw err;
        await sleep(5 + attempt * 5);
      }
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

    return this.#enqueue(docPath, () => this.#withFileLock(docPath, async (lockPath, token) => {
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
        // V031-01: Verify we still own the lock immediately before committing the rename.
        const ownerInfo = await readLockMetaWithRetry(lockPath);
        if (ownerInfo?.meta?.token !== token) {
          throw new Error('文档写入锁已丢失，请重新读取后再保存');
        }
        await renameWithRetry(tmpPath, docPath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
      return { revision: nextRevision, data: JSON.parse(serialized) };
    }));
  }
}

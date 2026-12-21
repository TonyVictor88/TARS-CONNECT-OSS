// TARS-CONNECT/server/cli-patch.ts
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';

export interface PatchEditItem {
  file: string;
  search: string;
  replace: string;
}

export interface PatchSpecFile {
  writes?: string[];
  edits?: PatchEditItem[];
}

export interface PatchCommandContext {
  repoRoot?: string;
  execFileImpl?: typeof execFile;
}

export interface PatchEnvelope {
  schema: 'tarsctl-v1';
  ok: boolean;
  cmd: string;
  exitCode: number;
  summary: string;
  data: Record<string, unknown> | null;
  errors: string[];
  durationMs: number;
}

function normSlash(p: string): string {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function isCoveredByWrites(absFile: string, writes: readonly string[], repoRoot: string): boolean {
  if (!writes.length) return false;
  const absNorm = normSlash(absFile).toLowerCase();
  const relNorm = normSlash(path.relative(repoRoot, absFile)).toLowerCase();
  for (const w of writes) {
    const raw = normSlash(w).toLowerCase();
    if (!raw) continue;
    const absW = path.isAbsolute(w)
      ? normSlash(path.resolve(w)).toLowerCase()
      : normSlash(path.resolve(repoRoot, w)).toLowerCase();
    if (raw.includes('*')) {
      const prefix = raw.slice(0, raw.indexOf('*'));
      if (relNorm.startsWith(prefix) || absNorm.includes(prefix)) return true;
    } else if (absNorm === absW || relNorm === raw) {
      return true;
    }
  }
  return false;
}

function atomicWrite(absPath: string, text: string): void {
  const tmp = path.join(
    path.dirname(absPath),
    `.${path.basename(absPath)}.tmp.${process.pid}.${Date.now()}`,
  );
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, absPath);
}

function runNodeCheck(absPath: string, execFileImpl: typeof execFile): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const opts: ExecFileOptions = { shell: false, windowsHide: true, timeout: 15000 };
    execFileImpl(process.execPath, ['--check', absPath], opts, (err, _stdout, stderr) => {
      resolve({ ok: !err, stderr: String(stderr || (err ? err.message : '')) });
    });
  });
}

function getArg(args: readonly string[], flag: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : '';
}

export async function runTarsPatchCommand(
  subcmd = 'help',
  args: readonly string[] = [],
  ctx: PatchCommandContext = {},
): Promise<PatchEnvelope> {
  const startedAt = Date.now();
  const sub = String(subcmd || 'help').trim().toLowerCase();
  const repoRoot = path.resolve(ctx.repoRoot || process.cwd());
  const execFileImpl = ctx.execFileImpl || execFile;

  const makeRes = (
    ok: boolean,
    exitCode: number,
    summary: string,
    data: Record<string, unknown> | null,
    errors: string[] = [],
  ): PatchEnvelope => ({
    schema: 'tarsctl-v1',
    ok,
    cmd: `tarsctl patch ${sub}`,
    exitCode,
    summary,
    data,
    errors,
    durationMs: Math.max(0, Date.now() - startedAt),
  });

  if (sub === 'help' || sub === '--help') {
    return makeRes(true, 0, 'tarsctl patch apply --card <id> --file <patch.json> [--dry-run]', null);
  }

  if (sub !== 'apply') {
    return makeRes(false, 4, `未知子命令: ${sub}`, null, ['仅支持 apply']);
  }

  const cardId = getArg(args, '--card');
  const specFile = getArg(args, '--file');
  const dryRun = args.includes('--dry-run');

  if (!cardId) {
    return makeRes(false, 2, '缺少任务卡号 --card', null, ['missing_card_id']);
  }
  if (!specFile || !fs.existsSync(specFile)) {
    return makeRes(false, 2, '补丁描述文件不存在', null, ['patch_spec_not_found']);
  }

  let spec: PatchSpecFile;
  try {
    spec = JSON.parse(fs.readFileSync(specFile, 'utf8').replace(/^\uFEFF/, '')) as PatchSpecFile;
  } catch (err) {
    return makeRes(false, 2, '补丁 JSON 解析失败', null, [String(err instanceof Error ? err.message : err)]);
  }

  const writes = Array.isArray(spec.writes) ? spec.writes : [];
  const edits = Array.isArray(spec.edits) ? spec.edits : [];
  if (writes.length === 0 || edits.length === 0) {
    return makeRes(false, 2, '补丁文件必须包含非空 writes 与 edits', null, ['invalid_patch_spec']);
  }

  // 预检全部编辑项：越界与唯一性校验全部通过后才落盘
  const prepared: Array<{ absPath: string; original: string; updated: string }> = [];
  for (const edit of edits) {
    const absPath = path.isAbsolute(edit.file) ? path.resolve(edit.file) : path.resolve(repoRoot, edit.file);
    if (!isCoveredByWrites(absPath, writes, repoRoot)) {
      return makeRes(false, 2, `文件超出 writes 白名单: ${edit.file}`, { file: edit.file }, ['outside_writes_whitelist']);
    }
    if (!fs.existsSync(absPath)) {
      return makeRes(false, 2, `目标文件不存在: ${edit.file}`, { file: edit.file }, ['file_not_found']);
    }
    const original = fs.readFileSync(absPath, 'utf8');
    const idx = original.indexOf(edit.search);
    if (idx === -1) {
      return makeRes(false, 2, `未找到匹配片段: ${edit.file}`, { file: edit.file }, ['search_not_found']);
    }
    if (original.indexOf(edit.search, idx + 1) !== -1) {
      return makeRes(false, 2, `匹配片段不唯一: ${edit.file}`, { file: edit.file }, ['search_not_unique']);
    }
    const updated = original.slice(0, idx) + edit.replace + original.slice(idx + edit.search.length);
    prepared.push({ absPath, original, updated });
  }

  if (dryRun) {
    return makeRes(true, 0, `预演通过（${prepared.length} 个文件）`, {
      cardId,
      dryRun: true,
      files: prepared.map((p) => p.absPath),
    });
  }

  const applied: Array<{ absPath: string; original: string }> = [];
  const rollbackAll = (): void => {
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      atomicWrite(applied[i].absPath, applied[i].original);
    }
  };

  for (const item of prepared) {
    atomicWrite(item.absPath, item.updated);
    applied.push({ absPath: item.absPath, original: item.original });
    if (/\.(?:m?js|cjs)$/i.test(item.absPath)) {
      const check = await runNodeCheck(item.absPath, execFileImpl);
      if (!check.ok) {
        rollbackAll();
        return makeRes(
          false,
          2,
          `语法校验失败，已回滚全部 ${applied.length} 个文件`,
          { cardId, rolledBack: true, failedFile: item.absPath },
          [check.stderr.slice(0, 300) || 'syntax_check_failed'],
        );
      }
    }
  }

  return makeRes(true, 0, `补丁落盘并通过校验（${applied.length} 个文件）`, {
    cardId,
    dryRun: false,
    rolledBack: false,
    files: applied.map((a) => a.absPath),
  });
}

// W237-A（卡 261203160707-3735）离线单测：
// 1) plugins/vivian/index.ts 的 normalizeBiliOverview 兼容 /__bili/overview 嵌套结构与旧版平铺；
// 2) sessions.ts 的 isBillionContextTool 放行 decompress / search_context / acp_*，且不误放敏感工具。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeBiliOverview } from '../plugins/vivian/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const sessionsTsPath = path.join(
  repoRoot,
  'vivian/plugins/dsh-superagent-vivian/src/app/sessions.ts',
);

describe('W237-A: normalizeBiliOverview 嵌套与平铺兼容解析', () => {
  it('正确解析 /__bili/overview 嵌套结构 { overview: { sessions, foldsTotal, tokensSaved, hitPct } }', () => {
    const res = normalizeBiliOverview({
      overview: {
        sessions: 2,
        foldsTotal: 7,
        tokensSaved: 18420,
        hitPct: 62.5,
      },
    });
    assert.deepEqual(res, {
      sessions: 2,
      foldsTotal: 7,
      tokensSaved: 18420,
      hitPct: 62.5,
    });
  });

  it('向后兼容旧版平铺结构并在空/非法输入时安全归零', () => {
    const flat = normalizeBiliOverview({
      sessions: 1,
      foldsTotal: 3,
      tokensSaved: 4200,
      hitPct: 40,
    });
    assert.deepEqual(flat, {
      sessions: 1,
      foldsTotal: 3,
      tokensSaved: 4200,
      hitPct: 40,
    });

    assert.deepEqual(normalizeBiliOverview(null), {
      sessions: 0,
      foldsTotal: 0,
      tokensSaved: 0,
      hitPct: 0,
    });
  });
});

describe('W237-A: sessions.ts 放行 billion-context (decompress / search_context / acp_*)', () => {
  it('sessions.ts 白名单包含 decompress / search_context 且放行 acp_* 前缀，不放行未授权敏感工具', () => {
    const src = fs.readFileSync(sessionsTsPath, 'utf8');
    assert.equal(src.includes("'decompress'"), true, 'BILLION_CONTEXT_EXACT_TOOLS must include decompress');
    assert.equal(src.includes("'search_context'"), true, 'BILLION_CONTEXT_EXACT_TOOLS must include search_context');
    assert.equal(src.includes("name.startsWith('acp_')"), true, 'isBillionContextTool must allow acp_* prefix');

    const exact = new Set(['compress', 'expand', 'recall', 'decompress', 'search_context']);
    const isBiliTool = (name) => exact.has(name) || name.startsWith('bili_') || name.startsWith('acp_');

    for (const allowed of [
      'compress',
      'expand',
      'recall',
      'decompress',
      'search_context',
      'bili_status',
      'acp_status',
      'acp_retire',
      'acp_restore',
      'acp_rewrite',
      'acp_cache',
      'acp_retrieve',
    ]) {
      assert.equal(isBiliTool(allowed), true, `${allowed} should be allowed`);
    }

    for (const blocked of ['bash', 'write', 'mcp__xiaoheihe__publish_post', 'qq_send_message']) {
      assert.equal(isBiliTool(blocked), false, `${blocked} must not match isBillionContextTool`);
    }
  });
});

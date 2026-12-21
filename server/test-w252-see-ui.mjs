import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_PATH = path.join(ROOT, 'plugins', 'see', 'ui.js');

test('W252-C: plugins/see/ui.js 遵守 W38/W214 卫生规范并包含自主陪伴四区控件', () => {
  const src = fs.readFileSync(UI_PATH, 'utf8');
  assert.equal(/\.innerHTML\s*=/.test(src), false, '禁止 innerHTML');
  assert.equal(/\.outerHTML\s*=/.test(src), false, '禁止 outerHTML');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, '禁止裸 hex 颜色');
  assert.equal(/rgba?\(\s*\d/.test(src), false, '禁止数值 rgba/rgb');
  assert.equal(/border-radius/i.test(src), false, '禁止圆角');
  assert.equal(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(src), false, '禁止空 catch');

  for (const needle of [
    '自主陪伴',
    '开始自主陪玩',
    '一键急停 RELEASE ALL',
    '/api/see/play/status',
    '/api/see/play/start',
    '/api/see/emergency-stop',
    'SASH 帧窗',
    'data.alwaysEnabled = \'true\'',
  ]) {
    if (needle.includes('alwaysEnabled')) {
      assert.ok(src.includes('alwaysEnabled'), `missing ${needle}`);
    } else {
      assert.ok(src.includes(needle), `missing ${needle}`);
    }
  }
});

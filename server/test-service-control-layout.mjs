// W18 · 服务控制 A 方案分层卡片回归（卡 261123110028-37d5 / 线 L-261123-5577）
//
// 钉住四件事：
//   ① 宿主卡：TARS 面板 3210 渲染成 body 首张独立卡（.svc-host-card），卡内不放列头，
//      任何 readout-head 之前都不许出现行（杜绝「首行倒挂表头」）；
//   ② 分组卡：卡头直显 启动/停止/重启 + ⋯，⋯ 菜单含 编辑/上移/下移/删除；徽章显示 n/N up；
//   ③ 未分组服务分两张独立分区卡片：受控（可启停）与外部（只读探活），且不混放；
//   ④ 源码无 innerHTML / outerHTML / eval / new Function / document.write。
//
// 轻量 DOM mock：只实现 service-control / readout / blocks 真正用到的节点方法。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

let failures = 0;
let total = 0;
function test(name, run) {
  total += 1;
  try {
    run();
    console.log('PASS', name);
  } catch (error) {
    failures += 1;
    console.error('FAIL', name, '—', (error && error.stack) || error);
  }
}

/* ---------------- 轻量 DOM mock ---------------- */
class MockNode {
  constructor(tag, cls, text) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.className = cls || '';
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.style = {};
    this.textContent = text == null ? '' : String(text);
    this.title = '';
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.value = '';
    this.checked = false;
    const self = this;
    const parts = () => String(self.className || '').split(/\s+/).filter((c) => c);
    this.classList = {
      add: (...cs) => { const cur = parts(); cs.forEach((c) => { if (!cur.includes(c)) cur.push(c); }); self.className = cur.join(' '); },
      remove: (...cs) => { self.className = parts().filter((c) => !cs.includes(c)).join(' '); },
      toggle: (c, force) => {
        const has = parts().includes(c);
        const on = force == null ? !has : !!force;
        self.className = on
          ? (has ? parts() : parts().concat([c])).join(' ')
          : parts().filter((x) => x !== c).join(' ');
      },
      contains: (c) => parts().includes(c),
    };
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.detach(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.detach(child);
    const i = this.children.indexOf(ref);
    child.parentNode = this;
    if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
    return child;
  }
  detach(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
  }
  removeChild(child) { this.detach(child); return child; }
  remove() { if (this.parentNode) this.parentNode.detach(this); }
  replaceChildren(...nodes) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [];
    nodes.forEach((n) => this.appendChild(n));
  }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const arr = this.listeners[type];
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  focus() { /* noop */ }
  contains(other) {
    let n = other;
    while (n) { if (n === this) return true; n = n.parentNode; }
    return false;
  }
  closest(sel) {
    let n = this;
    const want = sel && sel.startsWith('.') ? sel.slice(1) : null;
    while (n) {
      if (want && String(n.className || '').split(/\s+/).includes(want)) return n;
      n = n.parentNode;
    }
    return null;
  }
}

const docListeners = {};
const documentStub = {
  head: new MockNode('head'),
  body: new MockNode('body'),
  getElementById: () => null,
  createElement: (tag) => new MockNode(tag),
  addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
  removeEventListener(type, fn) {
    const arr = docListeners[type];
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  },
};

globalThis.Node = MockNode;
globalThis.document = documentStub;

/* ---------------- fixtures ---------------- */
const acts = () => [
  { id: 'start', path: '/api/x/start' },
  { id: 'stop', path: '/api/x/stop' },
  { id: 'restart', path: '/api/x/restart' },
];
function mkSvc(id, label, over = {}) {
  return {
    id, label, ports: [3000], up: true, mode: 'resident', managed: true,
    ownerPlugin: id, tokenFamily: 'service', latencyMs: 8, actions: acts(), ...over,
  };
}
const SERVICES = [
  mkSvc('tars', 'TARS 面板', {
    ports: [3210], mode: 'resident', ownerPlugin: 'system', tokenFamily: 'system',
    includeInBatch: false, latencyMs: 3,
    actions: [
      { id: 'stop', path: '/api/system/tars/stop' },
      { id: 'restart', path: '/api/system/tars/restart' },
      { id: 'shutdown', path: '/api/system/tars/shutdown' },
    ],
  }),
  mkSvc('bridge', 'QQ 桥', { ports: [3000, 3001], ownerPlugin: 'bridge' }),
  mkSvc('snowluma', 'SnowLuma', { ports: [3000, 3001], ownerPlugin: 'snowluma' }),
  mkSvc('vivian', 'VIVIAN', { ports: [5099], ownerPlugin: 'vivian', tokenFamily: 'vivian', includeInBatch: false }),
  mkSvc('monitor', '监看端', { ports: [3150], up: false, mode: 'ondemand', latencyMs: null, ownerPlugin: 'monitor' }),
  mkSvc('tts', 'Breeze TTS 2', { ports: [9881], up: false, mode: 'ondemand', latencyMs: null, ownerPlugin: 'tts', tokenFamily: 'tts' }),
  { id: 'lmc', label: 'LMC 本地模型', ports: [8080], up: true, mode: 'external', managed: false, latencyMs: 5 },
  { id: 'box', label: '盒子 TARS', host: '192.168.3.81', ports: [3120], up: true, mode: 'external', managed: false, latencyMs: 31 },
];
const GROUPS = [{ id: 'g1', name: 'QQ-V', order: 0, members: ['bridge', 'snowluma', 'vivian'] }];
const AVAILABLE = ['bridge', 'snowluma', 'vivian', 'monitor', 'tts'];

const ctx = {
  ui: { el: (tag, cls, text) => new MockNode(tag, cls, text) },
  api: {
    get: async (path) => {
      if (path === '/api/system/services') return { ok: true, services: SERVICES };
      if (path === '/api/system/service-groups') return { ok: true, groups: GROUPS, available: AVAILABLE };
      return { ok: false, error: 'unexpected_path' };
    },
    post: async () => ({ ok: false, error: 'not_used_in_layout_test' }),
  },
  go: () => {},
};

/* ---------------- helpers ---------------- */
function walk(node, fn) {
  fn(node);
  (node.children || []).forEach((c) => walk(c, fn));
}
function findAll(root, pred) {
  const out = [];
  walk(root, (n) => { if (pred(n)) out.push(n); });
  return out;
}
function hasClass(node, cls) {
  return String(node && node.className || '').split(/\s+/).includes(cls);
}
function rowsOf(card) { return findAll(card, (n) => hasClass(n, 'readout-row')); }
function rowLabel(row) { return row.children[0] ? String(row.children[0].textContent) : ''; }

async function main() {
  const srcPath = fileURLToPath(new URL('../plugins/_shared/service-control.js', import.meta.url));
  const src = fs.readFileSync(srcPath, 'utf8');

  test('W18-0 源码无 HTML 注入 / eval 通道', () => {
    for (const bad of ['innerHTML', 'outerHTML', 'document.write(', 'document.writeln(', 'new Function(', 'eval(']) {
      assert.ok(!src.includes(bad), 'service-control.js 不许出现 ' + bad);
    }
  });

  const mod = await import(pathToFileURL(srcPath).href);
  const root = new MockNode('div');
  const state = mod.buildServiceControlBlock(ctx, root);
  try {
    await new Promise((r) => setTimeout(r, 40)); // 等首轮 refresh 落地

    const body = state.body;
    const kids = body.children;

    test('W18-1 宿主卡置顶且自成一条（不在任何列头之上、卡内无列头）', () => {
      assert.ok(kids.length >= 1, 'body 至少要有宿主卡');
      assert.ok(hasClass(kids[0], 'svc-host-card'), 'body 首元素必须是 .svc-host-card');
      const hostCard = kids[0];
      const tarsRows = rowsOf(hostCard);
      assert.equal(tarsRows.length, 1, '宿主卡内应恰好一行 tars');
      assert.equal(rowLabel(tarsRows[0]), 'TARS 面板');
      assert.equal(findAll(hostCard, (n) => hasClass(n, 'readout-head')).length, 0, '宿主卡不放列头');
      assert.ok(hostCard.children.some((c) => hasClass(c, 'svc-card-body')));

      for (const card of findAll(body, (n) => hasClass(n, 'svc-card'))) {
        for (const head of findAll(card, (n) => hasClass(n, 'readout-head'))) {
          const idx = head.parentNode.children.indexOf(head);
          const before = head.parentNode.children.slice(0, idx).filter((c) => hasClass(c, 'readout-row'));
          assert.equal(before.length, 0, '列头之前不许出现任何行（否则又是倒挂）');
        }
      }
    });

    test('W18-2 分组卡：卡头直显 3 个运维按钮 + ⋯，管理项收进菜单，徽章 3/3 up', () => {
      const body = state.body;
      const groupCard = findAll(body, (n) => hasClass(n, 'svc-group'))[0];
      assert.ok(groupCard, '应有 QQ-V 分组卡');
      const head = findAll(groupCard, (n) => hasClass(n, 'svc-card-head'))[0];
      assert.ok(head, '分组卡要有独立卡头');
      const btns = findAll(head, (n) => n.tagName === 'BUTTON' && !n.closest('.svc-menu-pop'));
      assert.deepEqual(btns.map((b) => b.textContent), ['启动', '停止', '重启', '⋯'], '卡头只露 3 运维按钮 + ⋯');
      const pop = findAll(head, (n) => hasClass(n, 'svc-menu-pop'))[0];
      assert.ok(pop, '⋯ 要有弹出菜单');
      assert.deepEqual(pop.children.map((c) => c.textContent), ['编辑', '上移', '下移', '删除']);
      assert.equal(pop.hidden, true, '菜单默认收起');
      const meta = findAll(head, (n) => hasClass(n, 'svc-card-meta'))[0];
      assert.equal(meta.textContent, '3/3 up', '汇总徽章按组内在线数');
      const led = findAll(head, (n) => hasClass(n, 'led'))[0];
      assert.ok(hasClass(led, 'state-ok') && hasClass(led, 'is-lit'), '全在线 → 点亮绿灯');
      /* 组内成员行落在卡体内，位于列头之下 */
      const bodyBox = findAll(groupCard, (n) => hasClass(n, 'svc-group-body'))[0];
      assert.ok(bodyBox.children[0] && hasClass(bodyBox.children[0], 'readout-head'), '卡体首元素是列头');
      const labels = rowsOf(groupCard).map(rowLabel);
      assert.deepEqual(labels, ['QQ 桥', 'SnowLuma', 'VIVIAN']);
    });

    test('W18-3 ⋯ 菜单点击展开、Esc 收起（单开互斥）', () => {
      const groupCard = findAll(state.body, (n) => hasClass(n, 'svc-group'))[0];
      const head = findAll(groupCard, (n) => hasClass(n, 'svc-card-head'))[0];
      const menuBtn = findAll(head, (n) => hasClass(n, 'svc-menu-btn'))[0];
      const pop = findAll(head, (n) => hasClass(n, 'svc-menu-pop'))[0];
      const click = menuBtn.listeners.click && menuBtn.listeners.click[0];
      assert.ok(typeof click === 'function', '⋯ 应有点击监听');
      click({ stopPropagation() {} });
      assert.equal(pop.hidden, false, '点 ⋯ 应展开');
      (docListeners.keydown || []).forEach((fn) => fn({ key: 'Escape' }));
      assert.equal(pop.hidden, true, 'Esc 应收起');
    });

    test('W18-4 未分组分两张独立分区卡：受控与外部只读不混放', () => {
      const body = state.body;
      const controlled = findAll(body, (n) => hasClass(n, 'svc-section--controlled'))[0];
      const external = findAll(body, (n) => hasClass(n, 'svc-section--external'))[0];
      assert.ok(controlled, '受控散落服务应有独立分区卡');
      assert.ok(external, '外部接入应有独立分区卡');

      const cLabels = rowsOf(controlled).map(rowLabel);
      const eLabels = rowsOf(external).map(rowLabel);
      assert.deepEqual(cLabels, ['监看端', 'Breeze TTS 2'], '受控卡只放可启停的散落服务');
      assert.deepEqual(eLabels, ['LMC 本地模型', '盒子 TARS'], '外部卡只放只读探活服务');
      assert.ok(!cLabels.includes('LMC 本地模型'), '外部服务不许混进受控卡');
      assert.ok(!eLabels.includes('监看端'), '受控服务不许混进外部卡');

      const exHead = findAll(external, (n) => hasClass(n, 'svc-card-head'))[0];
      assert.ok(findAll(exHead, (n) => n.textContent === '外部接入（只读探活）').length >= 1, '外部卡要有明确分区标题');
      assert.ok(findAll(exHead, (n) => n.textContent === '外部管理 · 只读').length >= 1, '外部卡要标只读探活');
      assert.ok(!hasClass(controlled, 'svc-host-card') && !hasClass(external, 'svc-host-card'));
    });

    test('W18-5 卡序：宿主 → 分组 → 受控分区 → 外部接入分区', () => {
      const kids = state.body.children;
      assert.equal(kids.length, 4, '当前夹具应正好四张卡');
      assert.ok(hasClass(kids[0], 'svc-host-card'));
      assert.ok(hasClass(kids[1], 'svc-group'));
      assert.ok(hasClass(kids[2], 'svc-section--controlled'));
      assert.ok(hasClass(kids[3], 'svc-section--external'));
    });
  } finally {
    mod.stopServiceControlPolling(root);
    documentStub.removeEventListener('keydown', () => {});
  }
}

await main();

console.log('');
if (failures > 0) {
  console.error('W18-SVC-LAYOUT 回归：' + failures + ' / ' + total + ' 项失败');
  process.exit(1);
}
console.log('W18-SVC-LAYOUT 回归全绿（' + total + ' 项）');

'use strict';

import { makeBlock } from '../_shared/blocks.js';
import { postWithWriteGate } from '../_shared/write-client.js';
import { createPollGuard } from '../_shared/poll-guard.js';

function optBtn(ui, cls, label) {
  const b = ui.el('span', cls ? `opt-btn ${cls}` : 'opt-btn', label);
  b.setAttribute('role', 'button');
  b.setAttribute('tabindex', '0');
  b.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      b.click();
    }
  });
  return b;
}

function setBtnDisabled(el, disabled) {
  if (!el) return;
  if (disabled) {
    el.setAttribute('aria-disabled', 'true');
  } else {
    el.removeAttribute('aria-disabled');
  }
}

function makeReadoutRow(ui, name, addr, state, stateTone, lat) {
  const row = ui.el('div', 'readout-row');
  row.appendChild(ui.el('span', 'ro-name', name));
  row.appendChild(ui.el('span', 'ro-addr', addr));
  const stEl = ui.el('span', stateTone ? `ro-state ${stateTone}` : 'ro-state', state);
  row.appendChild(stEl);
  row.appendChild(ui.el('span', 'ro-lat', lat));
  return row;
}

function buildPage(ctx, ui) {
  const root = ui.el('div', 'page-section');

  // 1. 总控与 Worker 状态块（使用标准 .readout 读数板）
  const toggleBtn = optBtn(ui, '', '启用中');
  const startBtn = optBtn(ui, 'is-primary', '启动');
  const stopBtn = optBtn(ui, 'is-danger', '停止');
  const restartBtn = optBtn(ui, 'is-warn', '重启');
  const { block: statusBlock, body: statusBody } = makeBlock(ui, 'WD 图签器', {
    sub: '本地 ONNX 二次元/梗图角色识别 · 按需热驻与空闲卸载',
    actions: [toggleBtn, startBtn, stopBtn, restartBtn],
  });

  const readoutWrap = ui.el('div', 'readout-wrap');
  const readoutBoard = ui.el('div', 'readout');
  const rHead = ui.el('div', 'readout-head');
  rHead.append(
    ui.el('span', 'ro-name', '模块'),
    ui.el('span', 'ro-addr', '详情'),
    ui.el('span', 'ro-state', '状态'),
    ui.el('span', 'ro-lat', '指标'),
  );
  const modelRowRo = makeReadoutRow(ui, '模型权重', '—', '检查中', '', '—');
  const workerRowRo = makeReadoutRow(ui, '推理进程', 'CPU', '待机', '', '—');
  const cacheRowRo = makeReadoutRow(ui, '图签缓存', 'sha256 + dHash', '就绪', '', '0 条');
  readoutBoard.append(rHead, modelRowRo, workerRowRo, cacheRowRo);
  readoutWrap.appendChild(readoutBoard);
  statusBody.appendChild(readoutWrap);
  root.appendChild(statusBlock);

  // 2. 模型与国内镜像下载块
  const downloadBtn = optBtn(ui, 'is-primary', '下载当前模型');
  const cancelBtn = optBtn(ui, 'is-ghost', '取消下载');
  const { block: modelBlock, body: modelBody } = makeBlock(ui, '模型与镜像下载', {
    sub: '默认 CPU 推理（零显存占用），支持 hf-mirror.com 一键拉取',
    actions: [downloadBtn, cancelBtn],
  });

  const modelRow = ui.el('div', 'action-row');
  const modelBtns = new Map();
  const modelChoices = [
    ['wd-swinv2-tagger-v3', 'SwinV2 v3（推荐）'],
    ['wd-convnext-tagger-v3', 'ConvNeXt v3（极速）'],
    ['wd-eva02-large-tagger-v3', 'EVA02 Large（高精）'],
  ];
  for (const [id, label] of modelChoices) {
    const mBtn = optBtn(ui, '', label);
    mBtn.dataset.modelId = id;
    modelBtns.set(id, mBtn);
    modelRow.appendChild(mBtn);
  }

  const deviceRow = ui.el('div', 'action-row');
  deviceRow.style.marginTop = '6px';
  const deviceBtns = new Map();
  for (const [dev, label] of [['cpu', 'CPU（推荐 · 0显存）'], ['auto', '自动 GPU/CPU'], ['cuda', 'CUDA 优先']]) {
    const dBtn = optBtn(ui, '', label);
    dBtn.dataset.device = dev;
    deviceBtns.set(dev, dBtn);
    deviceRow.appendChild(dBtn);
  }

  const dlStatus = ui.el('div', 'muted', '正在检查模型文件…');
  modelBody.append(modelRow, deviceRow, dlStatus);
  root.appendChild(modelBlock);

  // 3. 阈值与入站策略块（使用标准 .action-row + .tars-input）
  const saveCfgBtn = optBtn(ui, 'is-ghost', '保存参数');
  const { block: cfgBlock, body: cfgBody } = makeBlock(ui, '识别阈值与入站策略', {
    sub: '仅高置信度命中角色时附注 [本地图签参考]，不干扰普通截图',
    actions: [saveCfgBtn],
  });

  const makeInputRow = (labelText, type, attrs = {}) => {
    const row = ui.el('div', 'action-row');
    const lbl = ui.el('span', 'ro-name', labelText);
    const inp = ui.el('input', 'tars-input');
    inp.type = type;
    for (const [k, v] of Object.entries(attrs)) inp[k] = v;
    row.append(lbl, inp);
    return { row, inp };
  };

  const charRow = makeInputRow('角色置信度阈值 (0.30–0.95)', 'number', { min: '0.3', max: '0.95', step: '0.05' });
  const genRow = makeInputRow('特征标签阈值 (0.25–0.95)', 'number', { min: '0.25', max: '0.95', step: '0.05' });
  const maxGenRow = makeInputRow('特征标签上限 (10–30)', 'number', { min: '10', max: '30', step: '1' });
  const idleRow = makeInputRow('空闲自动卸载 (分钟)', 'number', { min: '1', max: '120', step: '1' });
  const mirrorRow = makeInputRow('HF 镜像地址', 'text', { placeholder: 'https://hf-mirror.com' });
  const cfgMsg = ui.el('div', 'muted', '');
  cfgBody.append(charRow.row, genRow.row, maxGenRow.row, idleRow.row, mirrorRow.row, cfgMsg);
  root.appendChild(cfgBlock);

  // 4. 试标测试台（隐藏原生 file input，走标准 .opt-btn 触发 + .readout 展示结果）
  const pickBtn = optBtn(ui, 'is-primary', '选择图片测试');
  const { block: testBlock, body: testBody } = makeBlock(ui, '试标测试台', {
    sub: '选择一张本地图片，立即测试本地图签输出（首次冷启自动拉起 Worker）',
    actions: [pickBtn],
  });

  const fileInput = ui.el('input', '');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.style.display = 'none';

  const testReadoutWrap = ui.el('div', 'readout-wrap');
  const testReadout = ui.el('div', 'readout');
  const testHead = ui.el('div', 'readout-head');
  testHead.append(
    ui.el('span', 'ro-name', '类别'),
    ui.el('span', 'ro-addr', '识别结果'),
    ui.el('span', 'ro-state', '状态'),
    ui.el('span', 'ro-lat', '耗时'),
  );
  const testCharRo = makeReadoutRow(ui, '角色 / 作品', '尚未测试图片', '待测', '', '—');
  const testGenRo = makeReadoutRow(ui, '画面特征', '—', '—', '', '—');
  testReadout.append(testHead, testCharRo, testGenRo);
  testReadoutWrap.appendChild(testReadout);

  const testDetailBox = ui.el('div', 'muted', '');
  testDetailBox.style.whiteSpace = 'normal';
  testDetailBox.style.wordBreak = 'break-word';
  testDetailBox.style.lineHeight = '1.65';
  testDetailBox.style.marginTop = '8px';
  testDetailBox.style.paddingTop = '8px';
  testDetailBox.style.borderTop = '1px solid var(--line)';
  const testDetailChar = ui.el('div', '', '角色 / 作品：尚未测试图片');
  const testDetailGen = ui.el('div', '', '画面特征：—');
  testDetailBox.append(testDetailChar, testDetailGen);

  testBody.append(fileInput, testReadoutWrap, testDetailBox);
  root.appendChild(testBlock);

  const st = {
    lastSig: '',
    data: null,
    inputsInitialized: false,
    poll: null,
  };
  root.__wdTaggerState = st;

  const postAction = async (url, action, body, el) => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'wd-tagger',
      family: 'wd-tagger',
      action,
      url,
      body,
      buttonEl: el,
      lockKey: `wd-tagger:${action}`,
      timeoutMs: 30_000,
    });
    if (!res.ok) {
      cfgMsg.textContent = res.error || '操作失败';
    }
    return res;
  };

  toggleBtn.addEventListener('click', async () => {
    if (!st.data) return;
    await postAction('/api/wd-tagger/config', 'config', { enabled: !st.data.enabled }, toggleBtn);
    await refresh(ctx, root, true);
  });

  startBtn.addEventListener('click', async () => {
    await postAction('/api/wd-tagger/warmup', 'warmup', {}, startBtn);
    await refresh(ctx, root, true);
  });

  stopBtn.addEventListener('click', async () => {
    await postAction('/api/wd-tagger/unload', 'unload', {}, stopBtn);
    await refresh(ctx, root, true);
  });

  restartBtn.addEventListener('click', async () => {
    await postAction('/api/wd-tagger/restart', 'restart', {}, restartBtn);
    await refresh(ctx, root, true);
  });

  for (const [id, mBtn] of modelBtns) {
    mBtn.addEventListener('click', async () => {
      await postAction('/api/wd-tagger/config', 'config', { modelId: id }, mBtn);
      await refresh(ctx, root, true);
    });
  }

  for (const [dev, dBtn] of deviceBtns) {
    dBtn.addEventListener('click', async () => {
      await postAction('/api/wd-tagger/config', 'config', { device: dev }, dBtn);
      await refresh(ctx, root, true);
    });
  }

  downloadBtn.addEventListener('click', async () => {
    const res = await postAction('/api/wd-tagger/download', 'download', {
      modelId: st.data?.modelId,
      hfMirror: mirrorRow.inp.value.trim(),
    }, downloadBtn);
    cfgMsg.textContent = res.ok ? '已开始后台下载，请稍候…' : `下载触发失败：${res.error || 'unknown'}`;
    await refresh(ctx, root, true);
  });

  cancelBtn.addEventListener('click', async () => {
    await postAction('/api/wd-tagger/download/cancel', 'download-cancel', {}, cancelBtn);
    await refresh(ctx, root, true);
  });

  saveCfgBtn.addEventListener('click', async () => {
    const res = await postAction('/api/wd-tagger/config', 'config', {
      characterThreshold: Number(charRow.inp.value),
      generalThreshold: Number(genRow.inp.value),
      maxGeneral: Number(maxGenRow.inp.value),
      idleUnloadMinutes: Number(idleRow.inp.value),
      hfMirror: mirrorRow.inp.value.trim(),
    }, saveCfgBtn);
    cfgMsg.textContent = res.ok ? '参数已保存' : `保存失败：${res.error || 'unknown'}`;
    await refresh(ctx, root, true);
  });

  pickBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    testCharRo.children[1].textContent = `${file.name} · 推理中…（首次冷启约 2–5 秒）`;
    testCharRo.children[2].textContent = '运行中';
    testCharRo.children[2].className = 'ro-state is-warn';
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const b64 = btoa(bin);
    const res = await postAction('/api/wd-tagger/tag', 'tag', {
      imageBase64: b64,
      waitIfCold: true,
    }, pickBtn);
    const payload = res.data || res;
    if (payload && payload.ok) {
      const charList = Array.isArray(payload.characters) ? payload.characters : [];
      const workList = Array.isArray(payload.copyrights) ? payload.copyrights : [];
      const genList = Array.isArray(payload.generals) ? payload.generals : [];
      const chars = charList.map((c) => `${c.name} (${Number(c.score).toFixed(2)})`).join(', ') || '未命中高置信度角色';
      const works = workList.map((w) => w.name).join(', ');
      const gens = genList.map((g) => `${g.name} (${Number(g.score).toFixed(2)})`).join(', ') || '—';
      testCharRo.children[1].textContent = `命中 ${charList.length} 角色${works ? ` / ${workList.length} 作品` : ''}`;
      testCharRo.children[2].textContent = payload.cached ? `命中缓存(${payload.cached})` : '推理完成';
      testCharRo.children[2].className = 'ro-state is-ok';
      testCharRo.children[3].textContent = payload.elapsedMs != null ? `${payload.elapsedMs} ms` : '0 ms';
      testGenRo.children[1].textContent = `共 ${genList.length} 个特征标签`;
      testGenRo.children[2].textContent = payload.rating || '—';
      testGenRo.children[3].textContent = payload.provider || '—';
      testDetailChar.textContent = works ? `角色 / 作品：${chars} ｜ 作品：${works}` : `角色 / 作品：${chars}`;
      testDetailGen.textContent = `画面特征 (${genList.length})：${gens}`;
    } else {
      const errText = `失败: ${payload?.reason || payload?.error || 'unknown'}`;
      testCharRo.children[1].textContent = errText;
      testCharRo.children[2].textContent = '异常';
      testCharRo.children[2].className = 'ro-state is-bad';
      testDetailChar.textContent = `角色 / 作品：${errText}`;
      testDetailGen.textContent = '画面特征：—';
    }
    await refresh(ctx, root, true);
  });

  st.refs = {
    toggleBtn,
    startBtn,
    stopBtn,
    restartBtn,
    downloadBtn,
    cancelBtn,
    modelBtns,
    deviceBtns,
    modelRowRo,
    workerRowRo,
    cacheRowRo,
    dlStatus,
    charInp: charRow.inp,
    genInp: genRow.inp,
    maxGenInp: maxGenRow.inp,
    idleInp: idleRow.inp,
    mirrorInp: mirrorRow.inp,
  };

  return root;
}

async function refresh(ctx, host, force = false) {
  const st = host && host.__wdTaggerState;
  if (!st || !st.refs) return;
  let data;
  try {
    data = await ctx.api.get('/api/wd-tagger/status');
  } catch (err) {
    st.refs.workerRowRo.children[1].textContent = `状态读取失败：${err && err.message ? err.message : 'network'}`;
    st.refs.workerRowRo.children[2].textContent = '离线';
    st.refs.workerRowRo.children[2].className = 'ro-state is-bad';
    return;
  }
  if (!data || !data.ok) return;
  st.data = data;

  const sig = JSON.stringify({
    e: data.enabled,
    m: data.modelId,
    r: data.ready,
    w: data.worker,
    d: data.download,
    c: data.cache,
    cfg: data.config,
  });
  if (!force && sig === st.lastSig) return;
  st.lastSig = sig;

  const r = st.refs;
  r.toggleBtn.textContent = data.enabled ? '已启用' : '已停用';
  r.toggleBtn.classList.toggle('is-active', Boolean(data.enabled));

  const mb = Math.round((data.files?.onnxBytes || 0) / 1048576);
  r.modelRowRo.children[1].textContent = data.modelId || '—';
  r.modelRowRo.children[2].textContent = data.ready ? '已就绪' : '未下载';
  r.modelRowRo.children[2].className = data.ready ? 'ro-state is-ok' : 'ro-state is-warn';
  r.modelRowRo.children[3].textContent = data.ready ? `${mb} MB` : '0 MB';

  const w = data.worker || {};
  r.workerRowRo.children[1].textContent = w.providerUsed || (data.config?.device || 'cpu').toUpperCase();
  r.workerRowRo.children[2].textContent = w.state === 'ready' ? '热驻中' : w.state === 'starting' ? '启动中' : w.state === 'error' ? '异常' : '空闲已卸载';
  r.workerRowRo.children[2].className = w.state === 'ready' ? 'ro-state is-ok' : w.state === 'error' ? 'ro-state is-bad' : 'ro-state';
  r.workerRowRo.children[3].textContent = w.pid ? `PID ${w.pid}` : '0 VRAM';

  const c = data.cache || {};
  r.cacheRowRo.children[2].textContent = `命中 ${c.hits || 0} / 未中 ${c.misses || 0}`;
  r.cacheRowRo.children[3].textContent = `${c.entries || 0} 条`;

  const workerReady = w.state === 'ready';
  setBtnDisabled(r.startBtn, workerReady || !data.ready);
  setBtnDisabled(r.stopBtn, !workerReady);
  setBtnDisabled(r.restartBtn, !data.ready);

  const modelsReady = data.modelsReady || {};
  const modelBaseNames = {
    'wd-swinv2-tagger-v3': 'SwinV2 v3（推荐）',
    'wd-convnext-tagger-v3': 'ConvNeXt v3（极速）',
    'wd-eva02-large-tagger-v3': 'EVA02 Large（高精）',
  };
  for (const [id, b] of r.modelBtns) {
    const readyTag = modelsReady[id] ? ' · 已就绪' : ' · 未下载';
    b.textContent = `${modelBaseNames[id] || id}${readyTag}`;
    b.classList.toggle('is-active', id === data.modelId);
  }
  const curDevice = data.config?.device || 'cpu';
  for (const [dev, b] of r.deviceBtns) {
    b.classList.toggle('is-active', dev === curDevice);
  }

  const dl = data.download || {};
  const downloading = dl.state === 'downloading';
  r.downloadBtn.textContent = data.ready ? '重新下载模型' : '下载当前模型';
  r.downloadBtn.classList.toggle('is-primary', !data.ready);
  r.downloadBtn.classList.toggle('is-ghost', Boolean(data.ready));
  setBtnDisabled(r.downloadBtn, downloading);
  r.cancelBtn.style.display = downloading ? '' : 'none';
  setBtnDisabled(r.cancelBtn, !downloading);

  if (downloading) {
    r.dlStatus.textContent = `正在下载 ${dl.file} (${dl.progressPct || 0}% · ${Math.round((dl.bytesDone || 0) / 1048576)}MB)`;
  } else if (dl.state === 'error') {
    r.dlStatus.textContent = `上次下载失败：${dl.error || 'unknown'}`;
  } else if (data.ready) {
    r.dlStatus.textContent = `已落盘 (${data.modelId} · ${mb} MB)`;
  } else {
    r.dlStatus.textContent = `尚未下载 ${data.modelId}，点击右上角「下载当前模型」通过镜像站拉取`;
  }

  if (!st.inputsInitialized && data.config) {
    st.inputsInitialized = true;
    r.charInp.value = String(data.config.characterThreshold ?? 0.65);
    r.genInp.value = String(data.config.generalThreshold ?? 0.45);
    r.maxGenInp.value = String(data.config.maxGeneral ?? 12);
    r.idleInp.value = String(data.config.idleUnloadMinutes ?? 10);
    r.mirrorInp.value = String(data.config.hfMirror ?? 'https://hf-mirror.com');
  }
}

export default {
  stage: 'P2',

  async render(ctx) {
    const root = buildPage(ctx, ctx.ui);
    await refresh(ctx, root, true);
    const st = root.__wdTaggerState;
    st.poll = createPollGuard({
      intervalMs: 4000,
      onTick: () => refresh(ctx, root, false),
    });
    st.poll.start();
    return root;
  },

  async update(ctx, host) {
    await refresh(ctx, host, false);
  },

  unmount(host) {
    const st = host && host.__wdTaggerState;
    if (st && st.poll) {
      st.poll.stop();
      st.poll = null;
    }
  },
};

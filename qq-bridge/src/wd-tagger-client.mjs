/**
 * W246-B：qq-bridge 侧轻量化 WD Tagger 客户端（1500ms 短超时 + 离线/冷启 100% 静默降级）。
 */

function sanitizeSingleLine(text, maxLen = 180) {
  return String(text ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function formatWdTaggerHint(tagResult, { includeGeneralOnly = false } = {}) {
  if (!tagResult || tagResult.ok !== true) return '';
  const chars = Array.isArray(tagResult.characters) ? tagResult.characters : [];
  const gens = Array.isArray(tagResult.generals)
    ? tagResult.generals.slice(0, includeGeneralOnly ? 6 : 4).map((g) => sanitizeSingleLine(g.name, 32)).filter(Boolean)
    : [];
  if (chars.length === 0 && (!includeGeneralOnly || gens.length === 0)) return '';

  const parts = [];
  if (chars.length > 0) {
    const charText = chars
      .slice(0, 2)
      .map((c) => `${sanitizeSingleLine(c.name, 48)} (${Number(c.score || 0).toFixed(2)})`)
      .join(', ');
    parts.push(`[本地图签参考] 疑似角色: ${charText}`);
    const works = Array.isArray(tagResult.copyrights)
      ? tagResult.copyrights.slice(0, 2).map((w) => sanitizeSingleLine(w.name, 48)).filter(Boolean)
      : [];
    if (works.length > 0) parts.push(`作品: ${works.join(', ')}`);
  } else {
    parts.push('[本地图签参考]');
  }
  if (gens.length > 0) parts.push(`特征: ${gens.join(', ')}`);
  return sanitizeSingleLine(`${parts.join(' | ')}（仅供参考，不覆盖你亲眼所见与图上文字）`, 220);
}

async function callWdTagger(payload, { fetchImpl, baseUrl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const tokResp = await fetchImpl(`${baseUrl}/api/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ pluginId: 'wd-tagger', family: 'wd-tagger', action: 'tag' }),
      signal: controller.signal,
    });
    if (!tokResp || !tokResp.ok) return null;
    const tokJson = await tokResp.json();
    if (!tokJson || !tokJson.token) return null;
    const resp = await fetchImpl(`${baseUrl}/api/wd-tagger/tag`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-tars-token': tokJson.token },
      body: JSON.stringify({ ...payload, waitIfCold: false }),
      signal: controller.signal,
    });
    if (!resp || !resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function annotateMessageImagesWithWdTagger(images, deps = {}) {
  const list = Array.isArray(images) ? images : [];
  if (list.length === 0) return list;
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const baseUrl = String(deps.baseUrl || process.env.TARS_BASE_URL || 'http://127.0.0.1:3210').replace(/\/+$/, '');
  const timeoutMs = Math.max(200, Number(deps.timeoutMs) || 1500);

  let taggedCount = 0;
  for (const img of list) {
    if (!img || typeof img !== 'object' || !img.data || img.kind === 'face') continue;
    if (taggedCount >= 2) break;
    taggedCount += 1;
    const data = await callWdTagger({ imageBase64: String(img.data) }, { fetchImpl, baseUrl, timeoutMs });
    const hint = formatWdTaggerHint(data, { includeGeneralOnly: true });
    if (hint) {
      img.text = img.text ? `${img.text} ${hint}` : hint;
    }
  }
  return list;
}

/**
 * 对入站已预落盘的图片附件调用 :3210/api/wd-tagger/tag（最多前 2 张，每张 1500ms 硬超时）。
 * 插件未启用/未下载/冷启中/超时一律静默返回 []，绝不阻塞 QQ 聊天热路径。
 */
export async function annotateInboundImagesWithWdTagger(attachments, deps = {}) {
  const list = Array.isArray(attachments) ? attachments : [];
  const imagePaths = list
    .filter((a) => a && a.kind === 'image' && typeof a.localPath === 'string' && a.localPath.trim())
    .map((a) => a.localPath.trim())
    .slice(0, 2);

  if (imagePaths.length === 0) return [];

  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const baseUrl = String(deps.baseUrl || process.env.TARS_BASE_URL || 'http://127.0.0.1:3210').replace(/\/+$/, '');
  const timeoutMs = Math.max(200, Number(deps.timeoutMs) || 1500);
  const hints = [];

  for (const imagePath of imagePaths) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const tokResp = await fetchImpl(`${baseUrl}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ pluginId: 'wd-tagger', family: 'wd-tagger', action: 'tag' }),
        signal: controller.signal,
      });
      if (!tokResp || !tokResp.ok) continue;
      const tokJson = await tokResp.json();
      if (!tokJson || !tokJson.token) continue;
      const resp = await fetchImpl(`${baseUrl}/api/wd-tagger/tag`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, 'x-tars-token': tokJson.token },
        body: JSON.stringify({ imagePath, waitIfCold: false }),
        signal: controller.signal,
      });
      if (!resp || !resp.ok) continue;
      const data = await resp.json();
      const hint = formatWdTaggerHint(data);
      if (hint) hints.push(hint);
    } catch {
      // 超时 / 网络失败 / 未就绪：100% 静默降级
    } finally {
      clearTimeout(timer);
    }
  }

  return hints;
}

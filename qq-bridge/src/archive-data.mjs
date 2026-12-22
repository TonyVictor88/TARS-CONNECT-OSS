// Shared by legacy bridge snapshots, old-archive downloads and restore.
// This covers structured credentials. Conversation data remains private.
import { SECRET_KEY_RE, redactAllValuesDeep } from './checkpoint.mjs';

const MASK = '[REDACTED]';
const secret = key => SECRET_KEY_RE.test(key)
  || /(?:token|password|secret|api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|credential|authorization|cookie)s?$/i.test(key)
    && !/(?:context|input|output|completion|prompt|total|max|reasoning|remaining|cached|budget|used)[-_]?tokens$/i.test(key);
const endpoint = /^(?:id|name|ownerQQ|account|endpoint|host|url|wsUrl|httpUrl|baseUrl|apiBase|apiUrl|serverUrl)$/i;
export const tokenMap = name => /(?:^|[/-])agent-tokens\.json$/i.test(name);

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, secret(k) && v != null && v !== '' ? MASK : redact(v)]));
}

export function parseJson(text, name) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error(name + ' 不是合法 JSON'); }
}

export function sanitized(text, name) {
  const data = parseJson(text, name);
  return JSON.stringify(tokenMap(name) ? redactAllValuesDeep(data) : redact(data), null, 2) + '\n';
}

// Drop session credentials, including plaintext in pre-redaction snapshots.
// The bridge issues fresh agent tokens when the sessions are loaded.
export function restoredState(value) {
  if (Array.isArray(value)) return value.map(restoredState);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !secret(key))
    .map(([key, item]) => [key, restoredState(item)]));
}

export function restoredConfig(saved, live) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('配置格式不兼容');
  function merge(node, current, sameParent) {
    if (Array.isArray(node)) return node.map((item, i) => merge(item, current?.[i], sameParent));
    if (!node || typeof node !== 'object') {
      if (node === MASK) throw new Error('配置中存在未识别的凭据占位符，请重新配置');
      return node;
    }
    const keys = new Set([...Object.keys(node), ...Object.keys(current ?? {})]);
    const same = sameParent && [...keys].every(k => !endpoint.test(k) || node[k] === current?.[k]);
    const entries = [];
    for (const key of keys) {
      if (secret(key)) {
        const local = current?.[key];
        if (local == null || local === '' || local === MASK) {
          if (node[key] != null && node[key] !== '') throw new Error('本机凭据缺失，请先配置后再恢复');
          if (Object.hasOwn(node, key)) entries.push([key, node[key]]);
        } else {
          if (!same) throw new Error('凭据对应端点或身份已更改，请手动核对');
          entries.push([key, local]);
        }
      } else if (Object.hasOwn(node, key)) {
        entries.push([key, merge(node[key], current?.[key], same)]);
      }
    }
    return Object.fromEntries(entries);
  }
  const result = merge(saved, live, true);
  function checkOrphans(local, restored) {
    if (!local || typeof local !== 'object') return;
    for (const [k, v] of Object.entries(local)) {
      if (secret(k)) {
        if (v != null && v !== '' && v !== MASK && restored?.[k] !== v) {
          throw new Error('恢复会移除本机凭据，请先核对配置结构');
        }
      } else checkOrphans(v, restored?.[k]);
    }
  }
  checkOrphans(live, result);
  return result;
}

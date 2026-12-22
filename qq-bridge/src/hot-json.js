// 零重启热读 JSON 工具：按 (mtimeMs, size) 缓存；
// 文件临时消失或写入中途 JSON 损坏时保留上一次合法值，绝不抛出打崩桥进程。
import fs from 'node:fs';

export function createHotJsonReader(filePath, normalize, fallback) {
  let lastMtimeMs = -1;
  let lastSize = -1;
  let lastGood = fallback;
  let hasLoadedGood = false;

  return () => {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
    if (st.mtimeMs === lastMtimeMs && st.size === lastSize) {
      return lastGood;
    }
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, '').trim() || 'null');
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
    try {
      lastGood = normalize(parsed);
      hasLoadedGood = true;
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
      return lastGood;
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
  };
}

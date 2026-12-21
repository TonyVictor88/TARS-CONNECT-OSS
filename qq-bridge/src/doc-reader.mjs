// 零依赖只读文档解析：PDF / XLSX / CSV / TSV / TXT / MD / JSON / LOG。
//
// 设计口径（给后续 W-TOOL-WIRE 直接 import）：
//   · 只用 Node 内置模块（node:fs / node:path / node:zlib），**不安装任何第三方包**；
//   · 只读：绝不写文件、绝不联网；
//   · 一切输出按 maxChars 截断、按 page / maxRows 分页，给模型一个「能看懂但不会炸上下文」的片段；
//   · 解析失败抛明确 Error（调用方回给模型看的应当是「为什么读不了」，不是堆栈）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const SUPPORTED_DOC_EXTS = new Set(['.pdf', '.xlsx', '.csv', '.tsv', '.txt', '.md', '.json', '.log']);

const DEFAULT_PAGE = 1;
const DEFAULT_MAX_ROWS = 60;
const DEFAULT_MAX_CHARS = 8000;
const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
const MIN_CHARS = 200;
const MAX_CHARS = 12000;
const MIN_ROWS = 1;
const MAX_ROWS = 100;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeOptions(options = {}) {
  const page = clampInt(options.page ?? DEFAULT_PAGE, 1, Number.MAX_SAFE_INTEGER, DEFAULT_PAGE);
  const sheet = String(options.sheet ?? '').trim();
  const maxRows = clampInt(options.maxRows ?? DEFAULT_MAX_ROWS, MIN_ROWS, MAX_ROWS, DEFAULT_MAX_ROWS);
  const maxChars = clampInt(options.maxChars ?? DEFAULT_MAX_CHARS, MIN_CHARS, MAX_CHARS, DEFAULT_MAX_CHARS);
  const maxFileBytes = Number.isFinite(Number(options.maxFileBytes)) && Number(options.maxFileBytes) > 0
    ? Number(options.maxFileBytes)
    : DEFAULT_MAX_FILE_BYTES;
  return { page, sheet, maxRows, maxChars, maxFileBytes };
}

/** 校验路径与文件本体；返回绝对路径。所有拒绝都带明确中文原因。 */
function validateFile(filePath, opts) {
  const raw = String(filePath ?? '');
  if (!raw.trim()) throw new Error('文件路径为空');
  if (raw.includes('\u0000')) throw new Error('文件路径包含 NUL 字节，已拒绝');
  const abs = path.resolve(raw.trim());
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    throw new Error(`文件不存在或无法访问：${abs}（${error?.code || error?.message || error}）`);
  }
  if (!stat.isFile()) throw new Error(`不是普通文件：${abs}`);
  const ext = path.extname(abs).toLowerCase();
  if (!SUPPORTED_DOC_EXTS.has(ext)) {
    throw new Error(`不支持的文档类型：${ext || '（无扩展名）'}（支持：${[...SUPPORTED_DOC_EXTS].join('、')}）`);
  }
  if (stat.size <= 0) throw new Error(`文件为空：${abs}`);
  if (stat.size > opts.maxFileBytes) {
    throw new Error(`文件过大：${stat.size} 字节，超过上限 ${opts.maxFileBytes} 字节`);
  }
  return abs;
}

function truncateText(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return { text: s, truncated: false };
  return { text: `${s.slice(0, maxChars)}\n…（已截断，原文 ${s.length} 字符）`, truncated: true };
}

// ── 纯文本（txt / md / json / log）─────────────────────────────────────────────

function readPlainText(buffer, opts) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const totalPages = Math.max(1, Math.ceil(text.length / opts.maxChars));
  const page = Math.min(Math.max(1, opts.page), totalPages);
  const start = (page - 1) * opts.maxChars;
  const slice = text.slice(start, start + opts.maxChars);
  return { page, totalPages, text: slice, truncated: totalPages > 1 };
}

// ── CSV / TSV（正确解析引号、内嵌分隔符/换行、"" 转义）──────────────────────────

export function parseDelimited(text, delimiter = ',') {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') { inQuotes = true; continue; }
    if (c === delimiter) { row.push(field); field = ''; continue; }
    if (c === '\r') {
      if (src[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  // 去掉尾部纯空行（文件末尾换行产生的空行）
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return rows;
}

function cellForTable(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function toMarkdownTable(rows, maxRows, page) {
  if (!rows.length) return { text: '', totalRows: 0, returnedRows: 0, page: 1, totalPages: 1 };
  const header = rows[0];
  const body = rows.slice(1);
  const totalRows = body.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / maxRows));
  const cur = Math.min(Math.max(1, page), totalPages);
  const start = (cur - 1) * maxRows;
  const pageRows = body.slice(start, start + maxRows);
  const width = Math.max(header.length, ...pageRows.map((r) => r.length), 1);
  const cols = Array.from({ length: width }, (_, i) => header[i] ?? '');
  const lines = [];
  lines.push(`| ${cols.map(cellForTable).join(' | ')} |`);
  lines.push(`| ${cols.map(() => '---').join(' | ')} |`);
  for (const r of pageRows) {
    lines.push(`| ${Array.from({ length: width }, (_, i) => cellForTable(r[i] ?? '')).join(' | ')} |`);
  }
  return { text: lines.join('\n'), totalRows, returnedRows: pageRows.length, page: cur, totalPages };
}

// ── XLSX：原生 ZIP + XML ───────────────────────────────────────────────────────

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function readZipEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP/XLSX（缺少 EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录损坏');
    }
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.set(name, { method, compSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipMember(buf, entries, name) {
  const entry = entries.get(name);
  if (!entry) return null;
  const off = entry.localOffset;
  if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error(`ZIP 成员 ${name} 本地头损坏`);
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const data = buf.subarray(dataStart, dataStart + entry.compSize);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) {
    try { return zlib.inflateRawSync(data); } catch (error) {
      throw new Error(`ZIP 成员 ${name} 解压失败（${error?.message ?? error}）`);
    }
  }
  throw new Error(`不支持的 ZIP 压缩方式：${entry.method}（${name}）`);
}

function xmlUnescape(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function readSharedStrings(xml) {
  if (!xml) return [];
  const items = [];
  const siRe = /<si[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml))) {
    const inner = m[1];
    const texts = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlUnescape(x[1]));
    items.push(texts.join(''));
  }
  return items;
}

function columnIndexFromRef(ref) {
  const letters = String(ref || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function resolveSheetTarget(target) {
  const t = String(target || '').replace(/\\/g, '/').trim();
  if (!t) return '';
  if (t.startsWith('/')) return t.slice(1);
  if (t.startsWith('xl/')) return t;
  return `xl/${t.replace(/^\.\//, '')}`;
}

function readWorkbookSheets(buf, entries) {
  const relsXml = readZipMember(buf, entries, 'xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship[^>]*>/g)) {
    const tag = m[0];
    const id = /\bId="([^"]+)"/.exec(tag)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
    if (id && target) relMap.set(id, resolveSheetTarget(target));
  }
  const workbookXml = readZipMember(buf, entries, 'xl/workbook.xml')?.toString('utf8') ?? '';
  const sheets = [];
  for (const m of workbookXml.matchAll(/<sheet[^>]*>/g)) {
    const tag = m[0];
    const name = xmlUnescape(/\bname="([^"]*)"/.exec(tag)?.[1] ?? '');
    const rid = /\br:id="([^"]+)"/.exec(tag)?.[1] || /\bid="([^"]+)"/.exec(tag)?.[1];
    const target = rid ? relMap.get(rid) : '';
    if (name) sheets.push({ name, target: target || '' });
  }
  if (!sheets.length) {
    const fallback = [...entries.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort((a, b) => Number(a.match(/sheet(\d+)/)[1]) - Number(b.match(/sheet(\d+)\.xml/)[1]));
    for (const [i, target] of fallback.entries()) sheets.push({ name: `Sheet${i + 1}`, target });
  }
  if (!sheets.length) throw new Error('XLSX 里没有找到任何工作表');
  for (const s of sheets) if (!s.target) s.target = 'xl/worksheets/sheet1.xml';
  return sheets;
}

function readSheetMatrix(xml, sharedStrings) {
  const rows = [];
  if (!xml) return rows;
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const cells = [];
    const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>|<c([^>]*)\/>/g;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1] ?? cm[3] ?? '';
      const inner = cm[2] ?? '';
      const ref = /\br="([A-Za-z]+[0-9]+)"/.exec(attrs)?.[1];
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] || '';
      if (!ref) continue;
      let value = '';
      if (type === 'inlineStr') {
        const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
        value = t ? xmlUnescape(t[1]) : '';
      } else {
        const v = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const raw = v ? xmlUnescape(v[1]) : '';
        if (type === 's') value = sharedStrings[Number(raw)] ?? '';
        else if (type === 'b') value = raw === '1' ? 'true' : 'false';
        else value = raw;
      }
      cells[columnIndexFromRef(ref)] = value;
    }
    rows.push(Array.from(cells, (v) => v ?? ''));
  }
  return rows;
}

function readXlsx(buffer, opts) {
  const entries = readZipEntries(buffer);
  const sharedStrings = readSharedStrings(readZipMember(buffer, entries, 'xl/sharedStrings.xml')?.toString('utf8'));
  const sheets = readWorkbookSheets(buffer, entries);
  const names = sheets.map((s) => s.name);
  let picked = sheets[0];
  if (opts.sheet) {
    picked = sheets.find((s) => s.name === opts.sheet);
    if (!picked) throw new Error(`找不到工作表「${opts.sheet}」（可用：${names.join('、')}）`);
  }
  const sheetXml = readZipMember(buffer, entries, picked.target)?.toString('utf8') ?? '';
  const matrix = readSheetMatrix(sheetXml, sharedStrings);
  if (!matrix.length) return { sheet: picked.name, sheets: names, totalRows: 0, returnedRows: 0, page: 1, totalPages: 1, text: '（该工作表为空）', truncated: false };
  const table = toMarkdownTable(matrix, opts.maxRows, opts.page);
  return { sheet: picked.name, sheets: names, ...table, truncated: table.totalPages > 1 };
}

// ── PDF：原生文本提取（FlateDecode / Tj / TJ / ' / "）──────────────────────────

function extractPdfStreams(buf) {
  const hay = buf.toString('latin1');
  const streams = [];
  let pos = 0;
  while (pos < hay.length) {
    const at = hay.indexOf('stream', pos);
    if (at < 0) break;
    // 排除 endstream 里的 "stream"
    if (hay.slice(Math.max(0, at - 3), at) === 'end') { pos = at + 6; continue; }
    let start = at + 6;
    if (hay[start] === '\r' && hay[start + 1] === '\n') start += 2;
    else if (hay[start] === '\n' || hay[start] === '\r') start += 1;
    const end = hay.indexOf('endstream', start);
    if (end < 0) break;
    const dict = hay.slice(Math.max(0, at - 400), at);
    let data = buf.subarray(start, end);
    // 去掉 endstream 前那个换行（PDF 允许 EOL 不属于流数据）
    if (data.length && data[data.length - 1] === 0x0a) data = data.subarray(0, data.length - 1);
    if (data.length && data[data.length - 1] === 0x0d) data = data.subarray(0, data.length - 1);
    if (/\/FlateDecode/.test(dict)) {
      try { data = zlib.inflateSync(data); } catch {
        try { data = zlib.inflateRawSync(data); } catch {
          try { data = zlib.inflateSync(buf.subarray(start, end)); } catch { data = null; }
        }
      }
    }
    if (data) streams.push(data);
    pos = end + 9;
  }
  return streams;
}

function decodePdfLiteral(raw) {
  // raw 是括号内的原始字节（latin1 视角）。先处理 PDF 转义，再按 BOM/编码解。
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c !== '\\') { out.push(c.charCodeAt(0)); continue; }
    const n = raw[i + 1];
    if (n === undefined) break;
    if (n === 'n') { out.push(0x0a); i += 1; continue; }
    if (n === 'r') { out.push(0x0d); i += 1; continue; }
    if (n === 't') { out.push(0x09); i += 1; continue; }
    if (n === 'b') { out.push(0x08); i += 1; continue; }
    if (n === 'f') { out.push(0x0c); i += 1; continue; }
    if (n === '(' || n === ')' || n === '\\') { out.push(n.charCodeAt(0)); i += 1; continue; }
    if (/[0-7]/.test(n)) {
      let oct = n;
      let k = 2;
      while (k <= 3 && /[0-7]/.test(raw[i + k] || '')) { oct += raw[i + k]; k += 1; }
      out.push(parseInt(oct, 8) & 0xff);
      i += k - 1;
      continue;
    }
    if (n === '\n') { i += 1; continue; }
    out.push(n.charCodeAt(0));
    i += 1;
  }
  return bytesToText(Uint8Array.from(out));
}

function bytesToText(bytes) {
  if (!bytes.length) return '';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (code === 0) continue;
      s += String.fromCharCode(code);
    }
    return s;
  }
  // 纯 ASCII
  if ([...bytes].every((b) => b >= 0x09 && b <= 0x7e)) return Buffer.from(bytes).toString('latin1');
  // 其余按 Windows-1252/PDFDocEncoding 近似（覆盖西欧文本）
  let s = '';
  for (const b of bytes) {
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e)) s += String.fromCharCode(b);
    else if (b >= 0xa0) s += String.fromCharCode(b);
  }
  return s;
}

function decodePdfHex(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  if (!clean.length) return '';
  const even = clean.length % 2 ? `${clean}0` : clean;
  const bytes = Uint8Array.from(even.match(/../g).map((h) => parseInt(h, 16)));
  return bytesToText(bytes);
}

function extractPdfTextFromStream(content) {
  const s = content.toString('latin1');
  const out = [];
  const blocks = [...s.matchAll(/BT([\s\S]*?)ET/g)].map((m) => m[1]);
  const source = blocks.length ? blocks : [s];
  for (const block of source) {
    const tokenRe = /\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]+>|\bTJ\b|\bTj\b|\bT\*\b|\bTd\b|\bTD\b|\b'|\b"/g;
    let m;
    let line = '';
    while ((m = tokenRe.exec(block))) {
      const token = m[0];
      if (token.startsWith('(')) line += decodePdfLiteral(token.slice(1, -1));
      else if (token.startsWith('<')) line += decodePdfHex(token.slice(1, -1));
      else if (token === 'TJ' || token === 'Tj') { /* 串已经拼好 */ }
      else if (token === 'Td' || token === 'TD' || token === 'T*' || token === "'" || token === '"') {
        if (line.trim()) out.push(line.trim());
        line = '';
      }
    }
    if (line.trim()) out.push(line.trim());
  }
  return out.join('\n');
}

function readPdf(buffer, opts) {
  const pageObjects = (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  const streams = extractPdfStreams(buffer);
  const texts = [];
  for (const stream of streams) {
    const text = extractPdfTextFromStream(stream);
    if (text.trim()) texts.push(text.trim());
  }
  const totalPages = Math.max(1, pageObjects || texts.length || 1);
  const page = Math.min(Math.max(1, opts.page), totalPages);
  if (!texts.length) {
    return {
      page, totalPages, text: `（未提取到可选中文本，可能是纯扫描/图片型 PDF）\n（共 ${totalPages} 页）`, truncated: false
    };
  }
  const perPage = Math.max(1, Math.ceil(texts.length / totalPages));
  const picked = texts.slice((page - 1) * perPage, page * perPage);
  const text = picked.length ? picked.join('\n\n') : texts.slice(0, 1).join('');
  return { page, totalPages, text, truncated: page < totalPages };
}

// ── 对外入口 ───────────────────────────────────────────────────────────────────

export async function readDocument(filePath, options = {}) {
  const opts = normalizeOptions(options);
  const abs = validateFile(filePath, opts);
  const ext = path.extname(abs).toLowerCase();
  const buffer = fs.readFileSync(abs);
  const base = { ok: true, path: abs, fileName: path.basename(abs), bytes: buffer.length };

  if (ext === '.csv' || ext === '.tsv') {
    const rows = parseDelimited(buffer.toString('utf8'), ext === '.tsv' ? '\t' : ',');
    const table = toMarkdownTable(rows, opts.maxRows, opts.page);
    const capped = truncateText(table.text, opts.maxChars);
    return { ...base, kind: ext === '.tsv' ? 'tsv' : 'csv', ...table, text: capped.text, truncated: table.truncated || capped.truncated };
  }

  if (ext === '.xlsx') {
    const sheet = readXlsx(buffer, opts);
    const capped = truncateText(sheet.text, opts.maxChars);
    return { ...base, kind: 'xlsx', ...sheet, text: capped.text, truncated: sheet.truncated || capped.truncated };
  }

  if (ext === '.pdf') {
    const pdf = readPdf(buffer, opts);
    const capped = truncateText(pdf.text, opts.maxChars);
    return { ...base, kind: 'pdf', ...pdf, text: capped.text, truncated: pdf.truncated || capped.truncated };
  }

  const plain = readPlainText(buffer, opts);
  const capped = truncateText(plain.text, opts.maxChars);
  return {
    ...base,
    kind: ext.replace(/^\./, ''),
    page: plain.page,
    totalPages: plain.totalPages,
    text: capped.text,
    truncated: plain.truncated || capped.truncated
  };
}

export default readDocument;

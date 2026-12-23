// SPDX-License-Identifier: MIT
// Self-hosted CPU ONNX sentence embedder (bge-small-zh-v1.5, 512d) with minimal WordPiece
// tokenizer, L2 normalization, lazy loading, and 5-minute idle session unload.
// Returns null gracefully whenever model weights or onnxruntime-node are unavailable.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export interface EmbedHealth {
  ready: boolean;
  mode: 'onnx_bge' | 'bm25_fallback';
  dim: number;
  modelDir: string;
  ortRoot: string;
  lastUsedAt: number | null;
}

interface TokenizerState {
  vocab: Record<string, number>;
  unkId: number;
  clsId: number;
  sepId: number;
  padId: number;
  maxChars: number;
}

interface OrtModule {
  Tensor: new (type: string, data: BigInt64Array, dims: number[]) => unknown;
  InferenceSession: {
    create: (modelPath: string, opts: { executionProviders: string[] }) => Promise<OrtSession>;
  };
}

interface OrtSession {
  inputNames?: string[];
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array; dims: number[] }>>;
  release?: () => Promise<void>;
}

const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const BGE_DIM = 512;
const MAX_TOKENS = 512;
const PUNCT_RE = /\p{P}/u;

function isCjk(cp: number): boolean {
  return (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0x20000 && cp <= 0x2a6df);
}

function normalizeBert(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0 || cp === 0xfffd) continue;
    if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      out += ' ';
      continue;
    }
    out += isCjk(cp) ? ` ${ch} ` : ch;
  }
  return out;
}

function preTokenize(text: string): string[] {
  const pieces: string[] = [];
  for (const chunk of normalizeBert(text).split(/\s+/)) {
    if (!chunk) continue;
    let buf = '';
    for (const ch of chunk) {
      if (PUNCT_RE.test(ch)) {
        if (buf) {
          pieces.push(buf);
          buf = '';
        }
        pieces.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) pieces.push(buf);
  }
  return pieces;
}

function wordPiece(piece: string, tok: TokenizerState): number[] {
  if (piece.length > tok.maxChars) return [tok.unkId];
  const ids: number[] = [];
  let start = 0;
  while (start < piece.length) {
    let end = piece.length;
    let found = -1;
    while (start < end) {
      const sub = start > 0 ? `##${piece.slice(start, end)}` : piece.slice(start, end);
      const id = tok.vocab[sub];
      if (id !== undefined) {
        found = id;
        break;
      }
      end -= 1;
    }
    if (found === -1) return [tok.unkId];
    ids.push(found);
    start = end;
  }
  return ids;
}

export function encodeWordPiece(text: string, tok: TokenizerState): { inputIds: BigInt64Array; attentionMask: BigInt64Array; tokenTypeIds: BigInt64Array } {
  const content: number[] = [];
  for (const piece of preTokenize(text)) {
    for (const id of wordPiece(piece, tok)) {
      if (content.length >= MAX_TOKENS - 2) break;
      content.push(id);
    }
    if (content.length >= MAX_TOKENS - 2) break;
  }
  const ids = [tok.clsId, ...content, tok.sepId];
  const len = ids.length;
  const inputIds = new BigInt64Array(len);
  const attentionMask = new BigInt64Array(len);
  const tokenTypeIds = new BigInt64Array(len);
  for (let i = 0; i < len; i += 1) {
    inputIds[i] = BigInt(ids[i]!);
    attentionMask[i] = 1n;
    tokenTypeIds[i] = 0n;
  }
  return { inputIds, attentionMask, tokenTypeIds };
}

function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i]! / norm;
  }
  return out;
}

function extractClsVector(tensor: { data: Float32Array; dims: number[] }): Float32Array | null {
  const dims = tensor.dims || [];
  if (dims.length === 2) {
    const dim = dims[1]!;
    return l2Normalize(tensor.data.slice(0, dim));
  }
  if (dims.length === 3) {
    // [batch=1, seq, hidden] -> CLS token at position 0.
    const dim = dims[2]!;
    return l2Normalize(tensor.data.slice(0, dim));
  }
  return null;
}

export class SelfHostedEmbedClient {
  private readonly modelDir: string;
  private readonly ortRoot: string;
  private ort: OrtModule | null = null;
  private session: OrtSession | null = null;
  private tokenizer: TokenizerState | null = null;
  private lastUsedAt: number | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(opts?: { modelDir?: string; ortRoot?: string }) {
    const vendorBase = path.resolve(process.cwd(), 'server', 'vendor', 'meow-memory');
    this.modelDir = opts?.modelDir || process.env.MEOW_MODEL_DIR || path.join(vendorBase, 'models', 'bge-small-zh-v1.5');
    this.ortRoot = opts?.ortRoot || process.env.MEOW_ORT_ROOT || path.join(vendorBase, 'node_modules');
  }

  public hasLocalAssets(): boolean {
    return (
      fs.existsSync(path.join(this.modelDir, 'model.onnx')) &&
      fs.existsSync(path.join(this.modelDir, 'tokenizer.json')) &&
      fs.existsSync(path.join(this.ortRoot, 'onnxruntime-node'))
    );
  }

  public getHealth(): EmbedHealth {
    const assetsOk = this.hasLocalAssets();
    return {
      ready: assetsOk,
      mode: assetsOk ? 'onnx_bge' : 'bm25_fallback',
      dim: BGE_DIM,
      modelDir: this.modelDir,
      ortRoot: this.ortRoot,
      lastUsedAt: this.lastUsedAt,
    };
  }

  public async embedOne(text: string): Promise<Float32Array | null> {
    const trimmed = String(text ?? '').trim();
    if (!trimmed || !this.hasLocalAssets()) return null;
    try {
      await this.ensureLoaded();
      if (!this.ort || !this.session || !this.tokenizer) return null;
      const enc = encodeWordPiece(trimmed, this.tokenizer);
      const len = enc.inputIds.length;
      const feeds: Record<string, unknown> = {
        input_ids: new this.ort.Tensor('int64', enc.inputIds, [1, len]),
        attention_mask: new this.ort.Tensor('int64', enc.attentionMask, [1, len]),
      };
      const names = this.session.inputNames;
      if (!names || names.includes('token_type_ids')) {
        feeds.token_type_ids = new this.ort.Tensor('int64', enc.tokenTypeIds, [1, len]);
      }
      const outputs = await this.session.run(feeds);
      this.touchIdleTimer();
      const firstKey = Object.keys(outputs)[0];
      if (!firstKey) return null;
      const out = outputs[firstKey];
      return out ? extractClsVector(out) : null;
    } catch {
      return null;
    }
  }

  public unload(): void {
    const s = this.session;
    this.session = null;
    if (s && typeof s.release === 'function') {
      void s.release().catch(() => {});
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.session && this.tokenizer && this.ort) return;
    if (!this.tokenizer) {
      const raw = JSON.parse(fs.readFileSync(path.join(this.modelDir, 'tokenizer.json'), 'utf8'));
      const vocab: Record<string, number> = { ...(raw.model?.vocab || {}) };
      for (const t of raw.added_tokens || []) {
        if (t && typeof t.content === 'string' && typeof t.id === 'number') {
          vocab[t.content] = t.id;
        }
      }
      const unkId = vocab[raw.model?.unk_token || '[UNK]'];
      const clsId = vocab['[CLS]'];
      const sepId = vocab['[SEP]'];
      const padId = vocab['[PAD]'] ?? 0;
      if (unkId === undefined || clsId === undefined || sepId === undefined) {
        throw new Error('tokenizer.json missing required special tokens');
      }
      this.tokenizer = { vocab, unkId, clsId, sepId, padId, maxChars: 100 };
    }
    if (!this.ort) {
      const req = createRequire(import.meta.url);
      this.ort = req(path.join(this.ortRoot, 'onnxruntime-node')) as OrtModule;
    }
    this.session = await this.ort.InferenceSession.create(path.join(this.modelDir, 'model.onnx'), {
      executionProviders: ['cpu'],
    });
  }

  private touchIdleTimer(): void {
    this.lastUsedAt = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unload(), IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
  }
}

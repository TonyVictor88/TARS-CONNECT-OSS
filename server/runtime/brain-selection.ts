// SPDX-License-Identifier: MIT
// Pure brain-selection persistence helper (zero server/HTTP/plugin-loader deps).
// Distinguishes first-run missing file (`ok: true, missing: true`) from
// corrupt/unreadable/invalid files (`ok: false`, fail-closed).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const BRAIN_SELECTION_FILE = path.join(REPO_ROOT, 'user-data', 'brain-selection.json');

export interface BrainSelectionState {
  schema: 'tars-brain-selection-v1';
  brainId: string;
  model?: string;
  updatedAt: number;
}

export interface BrainSelectionReadResult {
  ok: boolean;
  missing: boolean;
  error?: 'brain_selection_corrupt' | 'brain_selection_invalid' | 'brain_selection_unreadable';
  state: BrainSelectionState | null;
}

export function readBrainSelectionStrict(filePath = BRAIN_SELECTION_FILE): BrainSelectionReadResult {
  if (!fs.existsSync(filePath)) {
    return {
      ok: true,
      missing: true,
      state: { schema: 'tars-brain-selection-v1', brainId: 'openai-compat', updatedAt: 0 },
    };
  }
  let rawText = '';
  try {
    rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return { ok: false, missing: false, error: 'brain_selection_unreadable', state: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, missing: false, error: 'brain_selection_corrupt', state: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, missing: false, error: 'brain_selection_invalid', state: null };
  }
  const obj = parsed as Partial<BrainSelectionState>;
  const brainId = typeof obj.brainId === 'string' ? obj.brainId.trim() : '';
  if (!brainId) {
    return { ok: false, missing: false, error: 'brain_selection_invalid', state: null };
  }
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
  return {
    ok: true,
    missing: false,
    state: {
      schema: 'tars-brain-selection-v1',
      brainId,
      ...(model ? { model } : {}),
      updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Number(obj.updatedAt) : 0,
    },
  };
}

export function readBrainSelection(filePath = BRAIN_SELECTION_FILE): BrainSelectionState {
  const res = readBrainSelectionStrict(filePath);
  return res.state ?? { schema: 'tars-brain-selection-v1', brainId: 'openai-compat', updatedAt: 0 };
}

export function saveBrainSelectionAtomic(state: BrainSelectionState, filePath = BRAIN_SELECTION_FILE): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

// SPDX-License-Identifier: MIT
// Pure interruptible GUI macro action queue (zero global singletons, zero OS imports).
// Executes multi-step desktop sequences with pre-step generation (ESC x2 emergency stop),
// foreground HWND drift guard, and per-step expected visual-change abort checks.

export interface QueuedGuiAction {
  readonly id?: string;
  readonly kind: string;
  readonly params?: Record<string, unknown>;
  readonly expectedHwnd?: number;
  readonly expectChange?: boolean;
  readonly minDiffRatio?: number;
  readonly stopOnError?: boolean;
}

export interface GuiActionExecutionResult {
  readonly ok: boolean;
  readonly diffRatio?: number;
  readonly foregroundHwnd?: number;
  readonly error?: string;
}

export interface GuiActionQueueReport {
  readonly ok: boolean;
  readonly aborted: boolean;
  readonly abortReason: string | null;
  readonly generation: number;
  readonly completed: Array<{ index: number; kind: string; ok: boolean; diffRatio?: number }>;
  readonly skipped: number;
}

export const MAX_MACRO_STEPS = 16;

export function createInterruptibleActionQueue(deps: {
  getGeneration: () => number;
  getForegroundHwnd?: () => Promise<number | null> | number | null;
  executeStep: (action: QueuedGuiAction, index: number) => Promise<GuiActionExecutionResult>;
}) {
  return {
    async run(actions: readonly QueuedGuiAction[], startGeneration?: number): Promise<GuiActionQueueReport> {
      const steps = Array.isArray(actions) ? actions.slice(0, MAX_MACRO_STEPS) : [];
      const gen0 = startGeneration ?? deps.getGeneration();
      const completed: Array<{ index: number; kind: string; ok: boolean; diffRatio?: number }> = [];

      for (let i = 0; i < steps.length; i += 1) {
        // 1. Emergency stop / barge-in check before every single step
        if (deps.getGeneration() !== gen0) {
          return {
            ok: false,
            aborted: true,
            abortReason: 'emergency_stop_generation_changed',
            generation: deps.getGeneration(),
            completed,
            skipped: steps.length - i,
          };
        }

        const step = steps[i]!;
        // 2. Foreground window focus guard (prevents clicking wrong app mid-macro)
        if (typeof step.expectedHwnd === 'number' && step.expectedHwnd > 0 && deps.getForegroundHwnd) {
          const curHwnd = await deps.getForegroundHwnd();
          if (typeof curHwnd === 'number' && curHwnd > 0 && curHwnd !== step.expectedHwnd) {
            return {
              ok: false,
              aborted: true,
              abortReason: `foreground_hwnd_changed:${curHwnd}!=${step.expectedHwnd}`,
              generation: deps.getGeneration(),
              completed,
              skipped: steps.length - i,
            };
          }
        }

        const res = await deps.executeStep(step, i);
        completed.push({
          index: i,
          kind: step.kind,
          ok: res.ok,
          ...(typeof res.diffRatio === 'number' ? { diffRatio: res.diffRatio } : {}),
        });

        // Re-check generation immediately after step execution
        if (deps.getGeneration() !== gen0) {
          return {
            ok: false,
            aborted: true,
            abortReason: 'emergency_stop_generation_changed',
            generation: deps.getGeneration(),
            completed,
            skipped: steps.length - (i + 1),
          };
        }

        if (!res.ok && step.stopOnError !== false) {
          return {
            ok: false,
            aborted: true,
            abortReason: res.error || `step_${i}_failed`,
            generation: deps.getGeneration(),
            completed,
            skipped: steps.length - (i + 1),
          };
        }

        if (step.expectChange && typeof res.diffRatio === 'number') {
          const minDiff = typeof step.minDiffRatio === 'number' ? step.minDiffRatio : 0.002;
          if (res.diffRatio < minDiff) {
            return {
              ok: false,
              aborted: true,
              abortReason: `step_${i}_no_visual_change:${res.diffRatio.toFixed(4)}`,
              generation: deps.getGeneration(),
              completed,
              skipped: steps.length - (i + 1),
            };
          }
        }
      }

      return {
        ok: true,
        aborted: false,
        abortReason: null,
        generation: deps.getGeneration(),
        completed,
        skipped: 0,
      };
    },
  };
}

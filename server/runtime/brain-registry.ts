// SPDX-License-Identifier: MIT
// Instantiable pluggable BrainRegistry (zero global singletons).
// Plugins register new LLM/CLI brain providers via `registerBrains(registry)` without
// mutating the frozen 9-member PluginCtx contract.

import type {
  BrainProviderFactory,
  BrainProviderMeta,
  BrainSelection,
  BrainTurnRequest,
  BrainTurnResponse,
  IBrainRegistry,
  IBrainRuntime,
} from './brain-contract.ts';

const BRAIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function toMeta(factory: BrainProviderFactory): BrainProviderMeta {
  return {
    id: factory.id,
    label: factory.label,
    ...(factory.description ? { description: factory.description } : {}),
    tier: factory.tier,
    capabilities: { ...factory.capabilities },
    pluginId: factory.pluginId ?? null,
  };
}

export class BrainRegistry implements IBrainRegistry {
  private readonly providers = new Map<string, BrainProviderFactory>();
  private defaultBrainId: string;

  constructor(options: { defaultBrainId?: string } = {}) {
    this.defaultBrainId = options.defaultBrainId ?? 'openai-compat';
  }

  public setDefaultBrainId(id: string): void {
    const clean = String(id || '').trim();
    if (!BRAIN_ID_RE.test(clean)) {
      throw new Error(`Invalid brain id: ${clean}`);
    }
    this.defaultBrainId = clean;
  }

  public getDefaultBrainId(): string {
    return this.defaultBrainId;
  }

  public register(factory: BrainProviderFactory): () => void {
    const id = String(factory?.id || '').trim();
    if (!BRAIN_ID_RE.test(id)) {
      throw new Error(`Invalid brain provider id: ${String(factory?.id || '')}`);
    }
    if (!factory || typeof factory.create !== 'function') {
      throw new Error(`Brain provider ${id} must expose create(config)`);
    }
    const label = String(factory.label || id).trim();
    const pluginId = factory.pluginId ? String(factory.pluginId).trim() : null;
    const existing = this.providers.get(id);
    if (existing && (existing.pluginId ?? null) !== pluginId) {
      throw new Error(`Brain provider id already registered by another owner: ${id}`);
    }
    const stored: BrainProviderFactory = {
      ...factory,
      id,
      label,
      pluginId,
    };
    this.providers.set(id, stored);
    return () => {
      const current = this.providers.get(id);
      if (current === stored) this.providers.delete(id);
    };
  }

  public unregister(id: string): boolean {
    return this.providers.delete(String(id || '').trim());
  }

  public unregisterByPlugin(pluginId: string): number {
    const target = String(pluginId || '').trim();
    if (!target) return 0;
    let removed = 0;
    for (const [id, factory] of this.providers.entries()) {
      if (factory.pluginId === target) {
        this.providers.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  public list(): BrainProviderMeta[] {
    return [...this.providers.values()]
      .map(toMeta)
      .sort((a, b) => a.tier - b.tier || a.id.localeCompare(b.id));
  }

  public get(id: string): BrainProviderMeta | null {
    const found = this.providers.get(String(id || '').trim());
    return found ? toMeta(found) : null;
  }

  public resolve(selection: BrainSelection = {}): IBrainRuntime {
    const requested = String(selection.brainId || this.defaultBrainId || '').trim();
    const factory = this.providers.get(requested);
    if (!factory) {
      throw new Error(`Brain provider not registered: ${requested || '(empty)'}`);
    }
    return factory.create(selection.config);
  }

  public async health(
    id: string,
    config?: Record<string, unknown>,
  ): Promise<{ ok: boolean; id: string; detail: string }> {
    const clean = String(id || '').trim();
    const factory = this.providers.get(clean);
    if (!factory) {
      return { ok: false, id: clean, detail: 'brain_not_registered' };
    }
    try {
      const rt = factory.create(config);
      const res = await rt.health();
      return { ok: Boolean(res?.ok), id: clean, detail: String(res?.detail || '') };
    } catch (err) {
      return {
        ok: false,
        id: clean,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async dispatch(
    req: BrainTurnRequest,
    selection: BrainSelection = {},
  ): Promise<BrainTurnResponse> {
    const model = selection.model || req.model;
    const runtime = this.resolve(selection);
    return runtime.generate({ ...req, ...(model ? { model } : {}) });
  }

  /**
   * Returns a restricted view bound to a single pluginId so plugin-contributed brains
   * cannot spoof ownership or unregister other plugins' providers.
   */
  public createPluginScopedView(pluginId: string): Pick<IBrainRegistry, 'register' | 'list' | 'get'> & { unregister(id: string): boolean } {
    const owner = String(pluginId || '').trim();
    if (!owner) throw new Error('pluginId is required for scoped BrainRegistry view');
    return {
      register: (factory: BrainProviderFactory) => this.register({ ...factory, pluginId: owner }),
      unregister: (id: string) => {
        const clean = String(id || '').trim();
        const found = this.providers.get(clean);
        if (!found || found.pluginId !== owner) return false;
        return this.providers.delete(clean);
      },
      list: () => this.list(),
      get: (id: string) => this.get(id),
    };
  }
}

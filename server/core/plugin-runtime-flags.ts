/**
 * Host-owned runtime active flags for optional plugins.
 * Prevents split-brain module state when plugins are imported dynamically with cache-busting `?t=...`
 * and decouples server/index.ts from static imports into plugins/<id>/.
 */
const activeFlags = new Map<string, boolean>();

export function setPluginRuntimeFlag(pluginId: string, active: boolean): void {
  activeFlags.set(String(pluginId), Boolean(active));
}

export function isPluginRuntimeFlagActive(pluginId: string): boolean {
  return activeFlags.get(String(pluginId)) === true;
}

export function clearPluginRuntimeFlags(): void {
  activeFlags.clear();
}

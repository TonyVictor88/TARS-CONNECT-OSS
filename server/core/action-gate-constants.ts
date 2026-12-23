/**
 * Pure action-gate constants shared by server core routes and qq-bridge.
 * Decouples server/routes/gate.ts from static imports into qq-bridge/.
 */
export const EXPLICIT_CONSENT: readonly string[] = Object.freeze([
  'allowDesktop',
  'allowPhone',
  'allowVoice',
  'allowExternalFile',
]);

// SPDX-License-Identifier: MIT
// Second ultra-thin Entity-First channel adapter (generic Webhook / Telegram / Discord / Feishu / CLI).
// Proves `server/core/entity-bridge.ts` works identically across platforms with:
//   - Zero qq-bridge imports
//   - Zero duplicate allowlists (all authorization flows through GrantTable)
//   - Collision-proof `platform:accountId:kind:nativeId:gen` resource keys

import {
  DiscoveryRegistry,
  GrantTable,
  formatResourceKey,
  routeEventFastPath,
  sanitizePerceptionEvent,
  type BridgeAction,
  type FastPathRoute,
  type TrustDecision,
} from '../core/entity-bridge.ts';

export interface IncomingWebhookMessage {
  platform: string; // e.g. 'telegram' | 'discord' | 'feishu' | 'webhook'
  accountId: string;
  kind: 'group' | 'dm' | 'channel';
  nativeId: string;
  generation?: number;
  eventId: string;
  principal: string;
  action?: BridgeAction;
  audience: string;
  intent?: string;
  mentioned?: boolean;
  requiresCrossApp?: boolean;
  text?: string;
  nowMs?: number;
}

export interface WebhookDispatchResult {
  readonly resourceKey: string;
  readonly decision: TrustDecision;
  readonly route: FastPathRoute;
  readonly discoveryAccepted: boolean;
  /** Security invariant: unauthorized inputs never forward body text downstream. */
  readonly forwardedText: string | null;
}

export function createWebhookChannelAdapter(deps: {
  discovery?: DiscoveryRegistry;
  grants?: GrantTable;
  policyRev?: number;
  budgetRemaining?: number;
} = {}) {
  const discovery = deps.discovery ?? new DiscoveryRegistry();
  const grants = deps.grants ?? new GrantTable();

  function handleIncoming(msg: IncomingWebhookMessage): WebhookDispatchResult {
    const nowMs = msg.nowMs ?? Date.now();
    const resourceKey = formatResourceKey({
      platform: msg.platform,
      accountId: msg.accountId,
      kind: msg.kind,
      nativeId: msg.nativeId,
      generation: msg.generation ?? 0,
    });

    const sanitized = sanitizePerceptionEvent({
      id: msg.eventId,
      resource: resourceKey,
      kind: msg.mentioned ? 'mentioned' : 'changed',
      receivedAt: nowMs,
      expiresAt: nowMs + 60_000,
      // Explicitly omit text/body from PerceptionEvent to preserve metadata-only discovery.
    }, nowMs);

    const action: BridgeAction = msg.action ?? 'reply';
    const decision = grants.evaluate({
      id: `req-${msg.eventId}`,
      task: `task-${msg.eventId}`,
      principal: msg.principal,
      trigger: msg.eventId,
      view: msg.audience,
      need: { resource: resourceKey, action, audience: msg.audience },
      intent: msg.intent ?? 'channel_reply',
      policyRev: deps.policyRev ?? grants.currentPolicyRev,
      expiresAt: nowMs + 30_000,
    }, { nowMs });

    const authorized = decision.state === 'allow';
    let discoveryAccepted = false;
    if (!authorized && sanitized) {
      const rec = discovery.recordDiscovery(sanitized.resource, nowMs);
      discoveryAccepted = rec.state === 'pending';
    }

    const route = routeEventFastPath({
      kind: msg.mentioned ? 'mentioned' : 'changed',
      authorized,
      requiresCrossApp: msg.requiresCrossApp === true,
      budgetRemaining: deps.budgetRemaining ?? 10,
    });

    return {
      resourceKey,
      decision,
      route,
      discoveryAccepted,
      forwardedText: authorized ? String(msg.text ?? '') : null,
    };
  }

  return { handleIncoming, discovery, grants };
}

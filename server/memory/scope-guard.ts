export type MemoryScope = 'owner_private' | 'public' | `group:${string}`;

export interface CallerContext {
  channel: string;
  roomType: 'owner_console' | 'owner_private' | 'group' | 'public';
  groupId?: string;
  isOwner?: boolean;
}

const GROUP_SCOPE_RE = /^group:[A-Za-z0-9_-]+$/;

export function isValidMemoryScope(scope: string): scope is MemoryScope {
  return scope === 'owner_private' || scope === 'public' || GROUP_SCOPE_RE.test(scope);
}

export function resolveAllowedReadScopes(ctx: CallerContext): MemoryScope[] {
  if (ctx.roomType === 'owner_console' || (ctx.roomType === 'owner_private' && ctx.isOwner)) {
    const scopes: MemoryScope[] = ['owner_private', 'public'];
    if (ctx.groupId && isValidMemoryScope(`group:${ctx.groupId}`)) {
      scopes.push(`group:${ctx.groupId}` as MemoryScope);
    }
    return scopes;
  }
  if (ctx.roomType === 'group' && ctx.groupId) {
    const gScope = `group:${ctx.groupId}`;
    if (isValidMemoryScope(gScope)) return [gScope, 'public'];
  }
  return ['public'];
}

export function filterRowsByScope<T extends { scope: string }>(rows: T[], ctx: CallerContext): T[] {
  const allowed = new Set<string>(resolveAllowedReadScopes(ctx));
  return rows.filter((row) => allowed.has(row.scope));
}

export function assertCanWriteScope(scope: string, ctx: CallerContext): asserts scope is MemoryScope {
  if (!isValidMemoryScope(scope)) throw new Error(`Invalid memory scope: ${scope}`);
  if (scope === 'owner_private') {
    const allowed = ctx.roomType === 'owner_console' || (ctx.roomType === 'owner_private' && Boolean(ctx.isOwner));
    if (!allowed) throw new Error('Forbidden: cannot write to owner_private from non-owner context');
  }
  if (scope.startsWith('group:') && ctx.roomType === 'group' && scope !== `group:${ctx.groupId}`) {
    throw new Error('Forbidden: cross-group memory write denied');
  }
}

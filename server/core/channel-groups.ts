/**
 * Pure channel-group registry shared by server core routes.
 * Decouples server/routes/channel-groups.ts from static imports into qq-bridge/.
 */
export interface ChannelGroupDef {
  groupId: string;
  label: string;
  channels: string[];
  defaultTriage: string;
  allowProactive: boolean;
  priority: number;
}

export const DEFAULT_CHANNEL_GROUPS: Readonly<Record<string, ChannelGroupDef>> = Object.freeze({
  owner_direct: { groupId: 'owner_direct', label: '主人直连组', channels: ['console'], defaultTriage: 'FAST_DIRECT', allowProactive: true, priority: 100 },
  social_im: { groupId: 'social_im', label: '社交即时通讯组', channels: ['qq', 'wechat'], defaultTriage: 'THINK_ONE_MORE', allowProactive: true, priority: 70 },
  mobile_telecom: { groupId: 'mobile_telecom', label: '移动通信组', channels: ['sms', 'phone'], defaultTriage: 'FAST_DIRECT', allowProactive: false, priority: 80 },
  external_system: { groupId: 'external_system', label: '系统与外部通知组', channels: ['system_notif', 'webhook'], defaultTriage: 'THINK_ONE_MORE', allowProactive: false, priority: 40 },
});

export function createChannelGroupRegistry(customGroups: Record<string, Partial<ChannelGroupDef>> = {}) {
  const groups = new Map<string, ChannelGroupDef>();
  for (const [id, def] of Object.entries(DEFAULT_CHANNEL_GROUPS)) {
    groups.set(id, { ...def, channels: [...def.channels] });
  }
  for (const [id, def] of Object.entries(customGroups)) {
    groups.set(id, {
      groupId: id,
      label: def.label ?? id,
      channels: [...(def.channels ?? [])],
      defaultTriage: def.defaultTriage ?? 'THINK_ONE_MORE',
      allowProactive: Boolean(def.allowProactive),
      priority: typeof def.priority === 'number' ? def.priority : 50,
    });
  }

  function resolveChannelGroup(evt?: { channel?: string; isOwner?: boolean; roomType?: string }): ChannelGroupDef {
    const channel = String(evt?.channel || 'qq').toLowerCase();
    if (evt?.isOwner && (evt?.roomType === 'owner_private' || evt?.roomType === 'owner_console')) {
      return groups.get('owner_direct')!;
    }
    for (const group of groups.values()) {
      if (group.channels.includes(channel)) return group;
    }
    return groups.get('external_system')!;
  }

  function listGroups(): ChannelGroupDef[] {
    return Array.from(groups.values()).map((g) => ({ ...g, channels: [...g.channels] }));
  }

  function registerChannel(groupId: string, channelName: string): ChannelGroupDef {
    const g = groups.get(groupId);
    if (!g) throw new Error(`Unknown channel group: ${groupId}`);
    const norm = String(channelName).toLowerCase();
    if (!g.channels.includes(norm)) g.channels.push(norm);
    return { ...g, channels: [...g.channels] };
  }

  return { resolveChannelGroup, listGroups, registerChannel };
}

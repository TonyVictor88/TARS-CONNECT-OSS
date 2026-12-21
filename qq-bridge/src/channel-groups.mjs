export const DEFAULT_CHANNEL_GROUPS = Object.freeze({
  owner_direct: { groupId: 'owner_direct', label: '主人直连组', channels: ['console'], defaultTriage: 'FAST_DIRECT', allowProactive: true, priority: 100 },
  social_im: { groupId: 'social_im', label: '社交即时通讯组', channels: ['qq', 'wechat'], defaultTriage: 'THINK_ONE_MORE', allowProactive: true, priority: 70 },
  mobile_telecom: { groupId: 'mobile_telecom', label: '移动通信组', channels: ['sms', 'phone'], defaultTriage: 'FAST_DIRECT', allowProactive: false, priority: 80 },
  external_system: { groupId: 'external_system', label: '系统与外部通知组', channels: ['system_notif', 'webhook'], defaultTriage: 'THINK_ONE_MORE', allowProactive: false, priority: 40 },
});

export function createChannelGroupRegistry(customGroups = {}) {
  const groups = new Map();
  for (const [id, def] of Object.entries(DEFAULT_CHANNEL_GROUPS)) {
    groups.set(id, { ...def, channels: [...def.channels] });
  }
  for (const [id, def] of Object.entries(customGroups)) {
    groups.set(id, { ...def, groupId: id, channels: [...(def.channels || [])] });
  }

  function resolveChannelGroup(evt) {
    const channel = String(evt?.channel || 'qq').toLowerCase();
    if (evt?.isOwner && (evt?.roomType === 'owner_private' || evt?.roomType === 'owner_console')) {
      return groups.get('owner_direct');
    }
    for (const group of groups.values()) {
      if (group.channels.includes(channel)) return group;
    }
    return groups.get('external_system');
  }

  function listGroups() {
    return Array.from(groups.values()).map((g) => ({ ...g, channels: [...g.channels] }));
  }

  function registerChannel(groupId, channelName) {
    const g = groups.get(groupId);
    if (!g) throw new Error(`Unknown channel group: ${groupId}`);
    const norm = String(channelName).toLowerCase();
    if (!g.channels.includes(norm)) g.channels.push(norm);
    return { ...g, channels: [...g.channels] };
  }

  return { resolveChannelGroup, listGroups, registerChannel };
}

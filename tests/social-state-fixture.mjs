import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as rotation from '../qq-bridge/src/session-rotate.js';
import { loadBlock, section, source } from './source-fixture.mjs';

// Run the real rotation, allowlist serializer and rename in a temporary directory.
// No live sessions, transports, timers or user settings.
export function rotationFixture(dir, count = 10, { rows = 200, src = source('bridge.js') } = {}) {
  const file = path.join(dir, 'social-v2.json');
  const keys = Array.from({ length: count }, (_, i) => 'group:' + (100 + i));
  const conversations = new Map(keys.map(key => [key, {
    agentToken: 'test-' + key, rotateTurns: 12, lastReadThroughSeq: 36, lastUnreadSeq: 37,
    unread: [{ seq: 37, text: 'unread' }], wakeTimes: [], sendTimes: [],
    activeTopics: [{ text: 'keep' }, { text: '【会话轮转交接】old' }],
    recentMessages: Array.from({ length: rows }, (_, seq) => ({ seq, text: 'x'.repeat(100) })),
  }]));
  const state = { sessionPolicies: {}, sessions: {} };
  const stats = { writes: 0, renames: 0, bytes: 0, waits: [], errors: [], stopped: [], alarms: [] };
  const control = { active: true, fail: false };
  const noop = () => {};
  const maps = Object.fromEntries(('pending consoleTurns pendingWakeKeys collectors activeSessionEntryKey '
    + 'abortedLowPrioritySessions sessionModels modelAppliedSessions sessionModelOverrides sendToolSucceededSessions '
    + 'pendingSendToolCalls v2TurnStartAt turnLeaseNoted toolCallNames seenForwardIds').split(' ').map(k => [k, new Map()]));
  const block = [
    section(src, 'function renameWithRetry(', '// ── 面板对话'),
    section(src, 'function atomicWriteJson(', '// ── TTS 语音合成状态'),
    section(src, '  function rotationPersistFieldsV2(', '  // ═'),
    section(src, '  const HANDOFF_MEMORY_PREFIX', '  /**\n   * 记忆检索的归一化'),
    section(src, '  function clearSocialV2Timers(', '  function clearAllSocialV2Timers('),
    section(src, '  function retireSession(', '  function reconcileSessionPolicies('),
    section(src, '  function executeSessionRotationV2(', '  function forceRotateAllSocialV2Sessions('),
  ].join('\n');
  const api = loadBlock(block, '({ saveSocialV2State, executeSessionRotationV2, appendMemoryV2 })', {
    ...rotation, ...maps, state, socialV2: { conversations }, cfg: {}, path, crypto, SOCIAL_V2_FILE: file,
    fs: { ...fs, writeFileSync(f, s, opts) {
      stats.writes++; stats.bytes += Buffer.byteLength(s); fs.writeFileSync(f, s, opts);
    }, renameSync(from, to) {
      stats.renames++;
      if (control.fail || control.busy?.(stats.writes)) throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
      fs.renameSync(from, to);
    } },
    Atomics: { wait(a, b, c, ms) { stats.waits.push(ms); } },
    stateWriteAllowed: () => control.active, workingMemoryRingV2: () => [],
    currentAwarenessGear: 1, currentAwarenessGearPolicy: {}, currentAwarenessGearEpoch: 1,
    normalizeSelfWakeV2: x => x, normalizeLastFinishTurnV2: x => x, normalizePendingThoughtEntryV2: x => x,
    diaryPersistFieldsV2: () => ({}), serializableCatchphraseStatsV2: () => ({}), moodIsGlobal: () => false,
    log: (...args) => { if (String(args[0]).includes('失败')) stats.errors.push(args); },
    truncateText: (s, n) => s.slice(0, n), redactKnownTokensOnly: s => s, appendActivity: noop,
    aliasEnabled: () => keys.length > 1, reverseKeysFor: sid => keys.filter(k => state.sessions[k] === sid),
    getSocialV2State: k => conversations.get(k), formatMoodLineV2: () => '', readMoodV2: noop,
    markStaleSubagentBindingsForParent: noop, saveState: noop, stopRetiredSessionWork: s => stats.stopped.push(s),
    forgetConversationCaches: noop, forgetSessionTurns: noop, removeReverse: noop, clearTimeout: noop,
    cancelSocialTimers: noop, disarmPendingWakeLease: noop, clearSlangAndDeltaState: noop, rememberAgentToken: noop,
    social: { silentTurns: new Map(), exitingSessions: new Map() }, api: { events: {} },
    scheduleSelfWakeTimerV2: (k, alarm) => stats.alarms.push([k, alarm]),
  });
  function rotate() {
    for (const k of keys) state.sessions[k] = 'shared';
    return api.executeSessionRotationV2(keys[0], conversations.get(keys[0]), { reason: 'test', tokens: 70000 });
  }
  return { ...api, file, stats, control, rotate, state, keys, conversations };
}

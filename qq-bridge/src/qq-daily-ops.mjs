// SnowLuma / OneBot 日常 QQ 拓展操作纯逻辑核心（零全局单例 · 零外部依赖 · 显式依赖注入）
// 统一收敛 4 个紧凑域：group_notice / group_file / qzone / social_manage
// 目的：不向大模型提示词塞入 30+ 散装工具，同时把权限、风险分级、路径安全与参数映射集中校验。

import path from 'node:path';

/** 文件上传敏感路径拦截（防御把本机密钥/配置/系统文件误传进群或私聊）。 */
const BLOCKED_UPLOAD_RE = /(^|[\\/])(\.env(\.|$)|id_rsa|id_ed25519|config\.json$|credentials\.json$|secrets?\.json$|token(\.txt|\.json)?$|.*\.pem$|.*\.key$|.*\.pfx$)/i;
const BLOCKED_UPLOAD_DIR_RE = /^[a-z]:[\\/](windows|system32|program files|program files \(x86\))([\\/]|$)/i;

function posInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseKey(key) {
  const m = /^(group|private):(\d+)$/.exec(String(key ?? '').trim());
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { kind: m[1], id };
}

function reqStr(v, field, maxLen = 4000) {
  const s = String(v ?? '').trim();
  if (!s) return { ok: false, error: `${field} 不能为空` };
  if (s.length > maxLen) return { ok: false, error: `${field} 过长（上限 ${maxLen} 字符）` };
  return { ok: true, value: s };
}

function optStr(v, maxLen = 2000) {
  if (v === undefined || v === null) return '';
  return String(v).trim().slice(0, maxLen);
}

/**
 * 校验待上传文件引用（允许 http(s):// / base64:// 或安全的绝对本地路径）。
 * 若注入了 existsSync，可离线测试路径存在性。
 */
export function validateUploadFileRef(rawFile, { existsSync } = {}) {
  const s = String(rawFile ?? '').trim();
  if (!s) return { ok: false, error: 'file 不能为空' };
  if (/^(https?:\/\/|base64:\/\/)/i.test(s)) return { ok: true, value: s };
  const cleaned = s.replace(/^file:\/\//i, '');
  if (!path.isAbsolute(cleaned)) return { ok: false, error: '本地 file 必须是绝对路径（或 http(s):// / base64://）' };
  const norm = path.normalize(cleaned);
  if (BLOCKED_UPLOAD_DIR_RE.test(norm) || BLOCKED_UPLOAD_RE.test(norm)) {
    return { ok: false, error: '拒绝上传敏感文件或系统目录文件' };
  }
  if (typeof existsSync === 'function' && !existsSync(norm)) {
    return { ok: false, error: `本地文件不存在：${norm}` };
  }
  return { ok: true, value: norm };
}

/**
 * 所有已核验的 SnowLuma v2.1.1 日常 QQ 操作清单。
 * risk:
 *   'read'  — 只读查询，不拦群聊，不占写闸
 *   'write' — 一般互动写操作（走 allowSend / lockAll）
 *   'high'  — 高影响/管理/外发操作（走 allowSend / lockAll，默认仅限主人私聊触发或显式 confirmOwner:true）
 */
export const DAILY_OP_SPECS = Object.freeze({
  group_notice: Object.freeze({
    list: { onebot: '_get_group_notice', risk: 'read' },
    send: { onebot: '_send_group_notice', risk: 'high' },
    delete: { onebot: '_del_group_notice', risk: 'high' },
  }),
  group_file: Object.freeze({
    list_root: { onebot: 'get_group_root_files', risk: 'read' },
    list_folder: { onebot: 'get_group_files_by_folder', risk: 'read' },
    get_url: { onebot: 'get_group_file_url', risk: 'read' },
    get_private_url: { onebot: 'get_private_file_url', risk: 'read' },
    upload: { onebot: 'upload_group_file', risk: 'high' },
    upload_private: { onebot: 'upload_private_file', risk: 'high' },
    create_folder: { onebot: 'create_group_file_folder', risk: 'high' },
    rename: { onebot: 'rename_group_file', risk: 'high' },
    move: { onebot: 'move_group_file', risk: 'high' },
    delete: { onebot: 'delete_group_file', risk: 'high' },
    delete_folder: { onebot: 'delete_group_folder', risk: 'high' },
  }),
  qzone: Object.freeze({
    post: { onebot: 'send_qzone_msg', risk: 'high' },
    delete: { onebot: 'delete_qzone_msg', risk: 'high' },
    like: { onebot: 'like_qzone', risk: 'write' },
    unlike: { onebot: 'unlike_qzone', risk: 'write' },
    comment: { onebot: 'comment_qzone', risk: 'high' },
    ban: { onebot: 'set_qzone_ban', risk: 'high' },
  }),
  social_manage: Object.freeze({
    emoji_likes: { onebot: 'get_msg_emoji_likes', risk: 'read' },
    essence_list: { onebot: 'get_essence_msg_list', risk: 'read' },
    essence_set: { onebot: 'set_essence_msg', risk: 'high' },
    essence_del: { onebot: 'delete_essence_msg', risk: 'high' },
    todo_list: { onebot: 'get_group_todo_list', risk: 'read' },
    todo_set: { onebot: 'set_group_todo', risk: 'write' },
    todo_done: { onebot: 'complete_group_todo', risk: 'write' },
    todo_cancel: { onebot: 'cancel_group_todo', risk: 'write' },
    sign: { onebot: 'send_group_sign', risk: 'write' },
    like: { onebot: 'send_like', risk: 'write' },
    shut_list: { onebot: 'get_group_shut_list', risk: 'read' },
    system_msg: { onebot: 'get_group_system_msg', risk: 'read' },
    honor: { onebot: 'get_group_honor_info', risk: 'read' },
    card: { onebot: 'set_group_card', risk: 'high' },
    special_title: { onebot: 'set_group_special_title', risk: 'high' },
    ban: { onebot: 'set_group_ban', risk: 'high' },
    whole_ban: { onebot: 'set_group_whole_ban', risk: 'high' },
    kick: { onebot: 'set_group_kick', risk: 'high' },
    admin: { onebot: 'set_group_admin', risk: 'high' },
    group_name: { onebot: 'set_group_name', risk: 'high' },
    group_leave: { onebot: 'set_group_leave', risk: 'high' },
    friend_req: { onebot: 'set_friend_add_request', risk: 'high' },
    group_req: { onebot: 'set_group_add_request', risk: 'high' },
    friend_remark: { onebot: 'set_friend_remark', risk: 'high' },
    group_remark: { onebot: 'set_group_remark', risk: 'high' },
    longnick: { onebot: 'set_self_longnick', risk: 'high' },
    online_status: { onebot: 'set_online_status', risk: 'high' },
  }),
});

/**
 * 解析并校验一次日常 QQ 操作，返回可直接交给 bot.raw(onebotAction, onebotParams) 的描述。
 * 纯函数：不碰网络、不写日志。
 */
export function resolveDailyOp(domain, action, rawParams = {}, ctx = {}) {
  const dom = DAILY_OP_SPECS[String(domain ?? '').trim()];
  if (!dom) return { ok: false, status: 400, error: `未知操作域：${domain}` };
  const actName = String(action ?? '').trim();
  const spec = dom[actName];
  if (!spec) {
    return { ok: false, status: 400, error: `未知动作：${domain}.${actName}（可选：${Object.keys(dom).join(' / ')}）` };
  }
  const p = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {};
  const parsedKey = parseKey(ctx.key);
  if (!parsedKey) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };

  const ownerQQ = String(ctx.ownerQQ ?? '').trim();
  const isOwnerPrivate = parsedKey.kind === 'private' && !!ownerQQ && String(parsedKey.id) === ownerQQ;
  if (spec.risk === 'high' && !isOwnerPrivate && ctx.allowHighRiskFromGroup !== true) {
    return {
      ok: false,
      status: 403,
      error: `高影响操作「${domain}.${actName}」默认仅允许在主人私聊发起（防群聊越权/误操作）`,
    };
  }

  const groupId = posInt(p.groupId ?? p.group_id ?? (parsedKey.kind === 'group' ? parsedKey.id : undefined));
  const userId = posInt(p.userId ?? p.user_id ?? (parsedKey.kind === 'private' ? parsedKey.id : undefined));
  const needGroup = () => {
    if (!groupId) return { ok: false, status: 400, error: '需要有效群号 groupId' };
    return null;
  };
  const needUser = () => {
    if (!userId) return { ok: false, status: 400, error: '需要有效 QQ 号 userId' };
    return null;
  };
  const needMsg = () => {
    const mid = String(p.messageId ?? p.message_id ?? '').trim();
    if (!mid) return { ok: false, status: 400, error: 'messageId 不能为空' };
    return { value: /^\d+$/.test(mid) ? Number(mid) : mid };
  };

  let out = {};

  if (domain === 'group_notice') {
    const gErr = needGroup(); if (gErr) return gErr;
    if (actName === 'list') {
      out = { group_id: groupId };
    } else if (actName === 'send') {
      const c = reqStr(p.content, 'content', 2000);
      if (!c.ok) return { ok: false, status: 400, error: c.error };
      out = { group_id: groupId, content: c.value, pinned: p.pinned ? 1 : 0 };
      const img = optStr(p.image, 1000);
      if (img) out.image = img;
    } else if (actName === 'delete') {
      const fid = reqStr(p.noticeId ?? p.notice_id ?? p.fid, 'noticeId', 200);
      if (!fid.ok) return { ok: false, status: 400, error: fid.error };
      out = { group_id: groupId, notice_id: fid.value };
    }
  } else if (domain === 'group_file') {
    if (actName === 'upload_private') {
      const uErr = needUser(); if (uErr) return uErr;
      const f = validateUploadFileRef(p.file, { existsSync: ctx.existsSync });
      if (!f.ok) return { ok: false, status: 400, error: f.error };
      out = { user_id: userId, file: f.value, name: optStr(p.name, 200) || path.basename(f.value.replace(/^file:\/\//i, '')) };
    } else if (actName === 'get_private_url') {
      const fid = reqStr(p.fileId ?? p.file_id, 'fileId', 300);
      if (!fid.ok) return { ok: false, status: 400, error: fid.error };
      out = { file_id: fid.value, file_hash: optStr(p.fileHash ?? p.file_hash, 200) };
      if (userId) out.user_id = userId;
    } else {
      const gErr = needGroup(); if (gErr) return gErr;
      if (actName === 'list_root') {
        out = { group_id: groupId };
      } else if (actName === 'list_folder') {
        const fid = reqStr(p.folderId ?? p.folder_id, 'folderId', 300);
        if (!fid.ok) return { ok: false, status: 400, error: fid.error };
        out = { group_id: groupId, folder_id: fid.value };
      } else if (actName === 'get_url') {
        const fid = reqStr(p.fileId ?? p.file_id, 'fileId', 300);
        if (!fid.ok) return { ok: false, status: 400, error: fid.error };
        out = { group_id: groupId, file_id: fid.value };
        if (p.busid !== undefined) out.busid = Number(p.busid);
      } else if (actName === 'upload') {
        const f = validateUploadFileRef(p.file, { existsSync: ctx.existsSync });
        if (!f.ok) return { ok: false, status: 400, error: f.error };
        out = {
          group_id: groupId,
          file: f.value,
          name: optStr(p.name, 200) || path.basename(f.value.replace(/^file:\/\//i, '')),
          folder_id: optStr(p.folderId ?? p.folder_id ?? p.folder, 200) || '/',
        };
      } else if (actName === 'create_folder') {
        const name = reqStr(p.name, 'name', 120);
        if (!name.ok) return { ok: false, status: 400, error: name.error };
        out = { group_id: groupId, name: name.value, parent_id: optStr(p.parentId ?? p.parent_id, 200) || '/' };
      } else if (actName === 'rename') {
        const fid = reqStr(p.fileId ?? p.file_id, 'fileId', 300);
        const nn = reqStr(p.newName ?? p.new_name, 'newName', 200);
        if (!fid.ok) return { ok: false, status: 400, error: fid.error };
        if (!nn.ok) return { ok: false, status: 400, error: nn.error };
        out = {
          group_id: groupId,
          file_id: fid.value,
          current_parent_directory: optStr(p.parentDirectory ?? p.current_parent_directory, 200) || '/',
          new_name: nn.value,
        };
      } else if (actName === 'move') {
        const fid = reqStr(p.fileId ?? p.file_id, 'fileId', 300);
        const from = reqStr(p.parentDirectory ?? p.parent_directory, 'parentDirectory', 200);
        const to = reqStr(p.targetDirectory ?? p.target_directory, 'targetDirectory', 200);
        if (!fid.ok) return { ok: false, status: 400, error: fid.error };
        if (!from.ok) return { ok: false, status: 400, error: from.error };
        if (!to.ok) return { ok: false, status: 400, error: to.error };
        out = { group_id: groupId, file_id: fid.value, parent_directory: from.value, target_directory: to.value };
      } else if (actName === 'delete') {
        const fid = reqStr(p.fileId ?? p.file_id, 'fileId', 300);
        if (!fid.ok) return { ok: false, status: 400, error: fid.error };
        out = { group_id: groupId, file_id: fid.value };
      } else if (actName === 'delete_folder') {
        const fid = reqStr(p.folderId ?? p.folder_id, 'folderId', 300);
        if (!fid.ok) return { ok: false, status: 400, error: fid.error };
        out = { group_id: groupId, folder_id: fid.value };
      }
    }
  } else if (domain === 'qzone') {
    if (actName === 'post') {
      const c = reqStr(p.content, 'content', 3000);
      if (!c.ok) return { ok: false, status: 400, error: c.error };
      out = { content: c.value };
      if (Array.isArray(p.images) && p.images.length) out.images = p.images.slice(0, 9).map(String);
      const right = posInt(p.ugcRight ?? p.ugc_right);
      if (right && [1, 4, 16, 64].includes(right)) out.ugc_right = right;
    } else if (actName === 'delete') {
      const tid = reqStr(p.tid, 'tid', 200);
      if (!tid.ok) return { ok: false, status: 400, error: tid.error };
      out = { tid: tid.value };
    } else if (actName === 'like' || actName === 'unlike') {
      const tid = reqStr(p.tid, 'tid', 200);
      if (!tid.ok) return { ok: false, status: 400, error: tid.error };
      out = { tid: tid.value };
      const uin = posInt(p.targetUin ?? p.target_uin);
      if (uin) out.target_uin = uin;
      const t = Number(p.abstime);
      if (Number.isInteger(t) && t > 0) out.abstime = t;
    } else if (actName === 'comment') {
      const tid = reqStr(p.tid, 'tid', 200);
      const c = reqStr(p.content, 'content', 1000);
      if (!tid.ok) return { ok: false, status: 400, error: tid.error };
      if (!c.ok) return { ok: false, status: 400, error: c.error };
      out = { tid: tid.value, content: c.value };
      const uin = posInt(p.targetUin ?? p.target_uin);
      if (uin) out.target_uin = uin;
      if (Array.isArray(p.images) && p.images.length) out.images = p.images.slice(0, 4).map(String);
    } else if (actName === 'ban') {
      const uErr = needUser(); if (uErr) return uErr;
      out = { user_id: userId, enable: p.enable !== false };
    }
  } else if (domain === 'social_manage') {
    if (actName === 'emoji_likes' || actName === 'essence_set' || actName === 'essence_del') {
      const m = needMsg(); if (m.ok === false) return m;
      out = { message_id: m.value };
    } else if (actName === 'essence_list' || actName === 'todo_list' || actName === 'sign' || actName === 'shut_list') {
      const gErr = needGroup(); if (gErr) return gErr;
      out = { group_id: groupId };
    } else if (actName === 'todo_set' || actName === 'todo_done' || actName === 'todo_cancel') {
      const gErr = needGroup(); if (gErr) return gErr;
      const m = needMsg(); if (m.ok === false) return m;
      out = { group_id: groupId, message_id: m.value };
    } else if (actName === 'like') {
      const uErr = needUser(); if (uErr) return uErr;
      const times = Math.max(1, Math.min(10, Number(p.times) || 1));
      out = { user_id: userId, times };
    } else if (actName === 'system_msg') {
      out = groupId ? { group_id: groupId } : {};
    } else if (actName === 'honor') {
      const gErr = needGroup(); if (gErr) return gErr;
      out = { group_id: groupId, type: optStr(p.type, 40) || 'all' };
    } else if (actName === 'card') {
      const gErr = needGroup(); if (gErr) return gErr;
      const uErr = needUser(); if (uErr) return uErr;
      out = { group_id: groupId, user_id: userId, card: optStr(p.card, 60) };
    } else if (actName === 'special_title') {
      const gErr = needGroup(); if (gErr) return gErr;
      const uErr = needUser(); if (uErr) return uErr;
      out = { group_id: groupId, user_id: userId, special_title: optStr(p.specialTitle ?? p.special_title, 40) };
    } else if (actName === 'ban') {
      const gErr = needGroup(); if (gErr) return gErr;
      const uErr = needUser(); if (uErr) return uErr;
      const dur = Number(p.duration);
      out = { group_id: groupId, user_id: userId, duration: Number.isFinite(dur) ? Math.max(0, Math.min(30 * 86400, Math.round(dur))) : 600 };
    } else if (actName === 'whole_ban') {
      const gErr = needGroup(); if (gErr) return gErr;
      out = { group_id: groupId, enable: p.enable !== false };
    } else if (actName === 'kick') {
      const gErr = needGroup(); if (gErr) return gErr;
      const uErr = needUser(); if (uErr) return uErr;
      out = { group_id: groupId, user_id: userId, reject_add_request: p.rejectAddRequest === true || p.reject_add_request === true };
    } else if (actName === 'admin') {
      const gErr = needGroup(); if (gErr) return gErr;
      const uErr = needUser(); if (uErr) return uErr;
      out = { group_id: groupId, user_id: userId, enable: p.enable !== false };
    } else if (actName === 'group_name') {
      const gErr = needGroup(); if (gErr) return gErr;
      const n = reqStr(p.groupName ?? p.group_name ?? p.name, 'groupName', 80);
      if (!n.ok) return { ok: false, status: 400, error: n.error };
      out = { group_id: groupId, group_name: n.value };
    } else if (actName === 'group_leave') {
      const gErr = needGroup(); if (gErr) return gErr;
      out = { group_id: groupId };
    } else if (actName === 'friend_req') {
      const flag = reqStr(p.flag, 'flag', 300);
      if (!flag.ok) return { ok: false, status: 400, error: flag.error };
      out = { flag: flag.value, approve: p.approve !== false };
    } else if (actName === 'group_req') {
      const flag = reqStr(p.flag, 'flag', 300);
      if (!flag.ok) return { ok: false, status: 400, error: flag.error };
      out = {
        flag: flag.value,
        sub_type: optStr(p.subType ?? p.sub_type ?? p.type, 40) || 'add',
        approve: p.approve !== false,
        reason: optStr(p.reason, 200),
      };
    } else if (actName === 'friend_remark') {
      const uErr = needUser(); if (uErr) return uErr;
      out = { user_id: userId, remark: optStr(p.remark, 60) };
    } else if (actName === 'group_remark') {
      const gErr = needGroup(); if (gErr) return gErr;
      out = { group_id: groupId, remark: optStr(p.remark, 60) };
    } else if (actName === 'longnick') {
      out = { longNick: optStr(p.longNick ?? p.long_nick ?? p.text, 120) };
    } else if (actName === 'online_status') {
      const st = posInt(p.status);
      if (!st) return { ok: false, status: 400, error: 'status 必须是正整数在线状态码' };
      out = {
        status: st,
        ext_status: Math.max(0, Number(p.extStatus ?? p.ext_status) || 0),
        battery_status: Math.max(0, Math.min(100, Number(p.batteryStatus ?? p.battery_status ?? 100))),
      };
    }
  }

  return {
    ok: true,
    domain,
    action: actName,
    risk: spec.risk,
    onebotAction: spec.onebot,
    onebotParams: out,
    summary: `${domain}.${actName} -> ${spec.onebot}`,
  };
}

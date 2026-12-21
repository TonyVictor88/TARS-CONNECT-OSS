/**
 * W79-A · 安卓语音路由（纯函数，无 IO / 无凭据）
 *
 * 口径：
 *   1. 安卓包默认关闭语音：enabled !== true ⇒ disabled；
 *   2. 开启且 PC 在线 ⇒ PC Breeze TTS（PC 宿主默认 :9881 /v1/audio/speech 兼容接口）；
 *   3. PC 离线且 MiniMax 已配置 ⇒ minimax_web 兜底；
 *   4. 两者都不可用 ⇒ 降级为文字，绝不伪造音频。
 *
 * 本模块不包含任何 API key/token，也不引用端侧 MeloTTS / ONNX 小模型。
 */

export const DEFAULT_PC_BASE_URL = 'http://192.168.3.50:9881';
export const PC_SYNTH_PATH = '/v1/audio/speech';
export const MINIMAX_TTS_URL = 'https://api.minimax.chat/v1/t2a_v2';
export const ANDROID_VOICE_POLICY = Object.freeze({
  defaultEnabled: false,
  primary: 'pc_breeze',
  fallback: 'minimax_web',
  offlineDegradeToText: true
});

/** 只接受 http/https、无 userinfo 的绝对 URL；不把非法协议当可用后端。 */
export function normalizeBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, error: 'pc_base_url_empty' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'pc_base_url_invalid' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'pc_base_url_protocol' };
  }
  if (url.username || url.password) return { ok: false, error: 'pc_base_url_credentials' };
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return { ok: true, url: url.toString().replace(/\/+$/, '') };
}

function pcSynthUrl(baseUrl) {
  return `${baseUrl}${PC_SYNTH_PATH}`;
}

/**
 * 决定这一轮语音走哪个后端。
 * @param {{
 *   enabled?: boolean,
 *   pcOnline?: boolean,
 *   pcBaseUrl?: string,
 *   minimaxConfigured?: boolean,
 *   minimaxModel?: string,
 *   voiceId?: string
 * }} input
 */
export function resolveAndroidVoiceRoute(input = {}) {
  const enabled = input.enabled === true;
  const pcOnline = input.pcOnline === true;
  const minimaxConfigured = input.minimaxConfigured === true;
  if (!enabled) {
    return { mode: 'disabled', reason: 'voice_disabled_by_default' };
  }
  if (pcOnline) {
    const normalized = normalizeBaseUrl(input.pcBaseUrl);
    if (normalized.ok) {
      return {
        mode: 'pc_breeze',
        provider: 'pc_breeze',
        targetUrl: pcSynthUrl(normalized.url),
        degradeToText: false
      };
    }
    // PC 在线但地址非法：不能把坏 URL 当可用后端，继续看 MiniMax 兜底。
  }
  if (minimaxConfigured) {
    const model = String(input.minimaxModel ?? '').trim() || 'speech-02-turbo';
    const voiceId = String(input.voiceId ?? '').trim();
    return {
      mode: 'minimax_fallback',
      provider: 'minimax_web',
      targetUrl: MINIMAX_TTS_URL,
      model,
      ...(voiceId ? { voiceId } : {}),
      degradeToText: true
    };
  }
  return {
    mode: 'degrade_text',
    reason: pcOnline ? 'pc_base_url_invalid' : 'no_tts_backend_available',
    degradeToText: true
  };
}

/** 安卓配置模板用的默认值；单一真源，供 pack 脚本与测试共用。 */
export function buildAndroidVoiceDefaults(overrides = {}) {
  const policy = { ...ANDROID_VOICE_POLICY, ...(overrides.androidVoicePolicy || {}) };
  return {
    voice: {
      enabled: overrides.enabled === true,
      tts: {
        enabled: overrides.ttsEnabled === true,
        provider: 'pc_breeze',
        pcBaseUrl: String(overrides.pcBaseUrl ?? DEFAULT_PC_BASE_URL),
        minimaxConfigured: overrides.minimaxConfigured === true,
        minimaxModel: String(overrides.minimaxModel ?? ''),
        voiceId: String(overrides.voiceId ?? ''),
        degradeToText: true
      }
    },
    androidVoicePolicy: policy
  };
}

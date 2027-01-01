// SPDX-License-Identifier: MIT
'use strict';

(() => {
  const TOKEN_KEY = 'tars.satellite.token';
  const outer = document.getElementById('sat-outer');
  const inner = document.getElementById('sat-inner');
  const captionEl = document.getElementById('sat-caption');
  const pairBox = document.getElementById('sat-pair-box');
  const chatBox = document.getElementById('sat-chat-box');
  const nameInput = document.getElementById('sat-name');
  const codeInput = document.getElementById('sat-code');
  const btnPair = document.getElementById('sat-btn-pair');
  const statusEl = document.getElementById('sat-status');
  const msgInput = document.getElementById('sat-msg');
  const btnVoice = document.getElementById('sat-btn-voice');
  const btnSend = document.getElementById('sat-btn-send');
  const btnReset = document.getElementById('sat-btn-reset');
  const metaEl = document.getElementById('sat-chat-meta');

  let token = '';
  let es = null;
  let hbTimer = null;

  try {
    token = localStorage.getItem(TOKEN_KEY) || '';
  } catch (err) {
    void err;
  }

  function applyMood(mood) {
    const colorVar = mood === 'alert'
      ? 'var(--err)'
      : mood === 'thinking'
        ? 'var(--warn)'
        : mood === 'speaking' || mood === 'listening'
          ? 'var(--ok)'
          : 'var(--led)';
    if (outer) outer.setAttribute('stroke', colorVar);
    if (inner) inner.setAttribute('fill', colorVar);
  }

  function speakLocal(text) {
    try {
      if (!('speechSynthesis' in window) || !text) return;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      window.speechSynthesis.speak(u);
    } catch (err) {
      void err;
    }
  }

  function disconnect() {
    if (es) {
      es.close();
      es = null;
    }
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
  }

  function showConnected(label) {
    pairBox.hidden = true;
    chatBox.hidden = false;
    metaEl.textContent = label || '已连接家里主脑';
  }

  function showPairing(msg) {
    disconnect();
    pairBox.hidden = false;
    chatBox.hidden = true;
    if (msg) statusEl.textContent = msg;
  }

  async function sendHeartbeat() {
    if (!token || document.hidden) return;
    try {
      await fetch('/api/satellite/client', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({
          action: 'heartbeat',
          app: 'pwa',
          windowTitle: document.title,
        }),
      });
    } catch (err) {
      void err;
    }
  }

  function connectStream() {
    disconnect();
    if (!token) return;
    showConnected('正在建立事件流…');
    es = new EventSource('/api/satellite/events?satToken=' + encodeURIComponent(token));
    es.addEventListener('hud', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        applyMood(d.mood || 'idle');
        if (d.caption) captionEl.textContent = d.caption;
      } catch (err) {
        void err;
      }
    });
    es.addEventListener('reply', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.reply) {
          captionEl.textContent = d.reply;
          speakLocal(d.reply);
        }
      } catch (err) {
        void err;
      }
    });
    es.onopen = () => {
      metaEl.textContent = '在线 · 实时同步家里主脑';
      void sendHeartbeat();
    };
    es.onerror = () => {
      metaEl.textContent = '连接中断，正在重试…';
    };
    hbTimer = setInterval(() => {
      void sendHeartbeat();
    }, 30_000);
  }

  async function doPair() {
    const code = String(codeInput.value || '').trim();
    const name = String(nameInput.value || '').trim() || 'Web HUD';
    if (!/^\d{6}$/.test(code)) {
      statusEl.textContent = '请输入 6 位数字配对码。';
      return;
    }
    statusEl.textContent = '正在配对…';
    try {
      const r = await fetch('/api/satellite/client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'exchange', code, name, platform: 'pwa' }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok || !j.satToken) {
        statusEl.textContent = '配对失败: ' + (j.error || r.status);
        return;
      }
      token = j.satToken;
      try {
        localStorage.setItem(TOKEN_KEY, token);
      } catch (err) {
        void err;
      }
      captionEl.textContent = '已接入主脑，随时可以对话。';
      connectStream();
    } catch (err) {
      statusEl.textContent = '网络错误: ' + String(err && err.message ? err.message : err);
    }
  }

  async function sendChat() {
    const text = String(msgInput.value || '').trim();
    if (!text || !token) return;
    msgInput.value = '';
    applyMood('thinking');
    captionEl.textContent = '思考中…';
    try {
      const r = await fetch('/api/satellite/client', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ action: 'chat', text }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401) {
        token = '';
        try { localStorage.removeItem(TOKEN_KEY); } catch (err) { void err; }
        showPairing('令牌已失效，请重新配对。');
        return;
      }
      if (j.reply) {
        applyMood(j.ok ? 'speaking' : 'alert');
        captionEl.textContent = j.reply;
      }
    } catch (err) {
      applyMood('alert');
      captionEl.textContent = '发送失败: ' + String(err && err.message ? err.message : err);
    }
  }

  let activeRecorder = null;
  let voiceBusy = false;

  async function transcribeViaHost(wavBase64) {
    if (!token || !wavBase64) return null;
    const r = await fetch('/api/satellite/client', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify({ action: 'transcribe', audioBase64: wavBase64, lang: 'zh-Hans', beam: 1 }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j && j.ok) return j;
    return null;
  }

  function startBrowserSpeechFallback() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      metaEl.textContent = '当前环境不支持麦克风或 SpeechRecognition（局域网 HTTP 请改用 HTTPS/localhost）。';
      applyMood('idle');
      return;
    }
    const rec = new SR();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    applyMood('listening');
    metaEl.textContent = '正在用浏览器语音识别…';
    rec.onresult = (ev) => {
      const text = ev.results && ev.results[0] && ev.results[0][0] ? ev.results[0][0].transcript : '';
      if (text) {
        msgInput.value = text;
        void sendChat();
      }
    };
    rec.onerror = () => {
      applyMood('idle');
      metaEl.textContent = '浏览器语音识别失败。';
    };
    rec.start();
  }

  async function toggleVoice() {
    if (voiceBusy) return;
    if (activeRecorder) {
      voiceBusy = true;
      const rec = activeRecorder;
      activeRecorder = null;
      btnVoice.textContent = '识别中…';
      metaEl.textContent = 'TinyASR 本地转写中…';
      try {
        const tiny = window.TarsTinyAsr;
        if (tiny && tiny.isSupported()) {
          const out = await rec.stopAndTranscribe({ lang: 'zh-Hans', beam: 1 });
          if (out && out.text) {
            msgInput.value = out.text;
            metaEl.textContent = 'TinyASR WASM · ' + (out.elapsedMs || 0) + 'ms';
            await sendChat();
          } else {
            metaEl.textContent = '未检测到清晰语音。';
            applyMood('idle');
          }
        } else {
          const wav = await rec.stopAsWavBase64();
          const out = await transcribeViaHost(wav.wavBase64);
          if (out && out.text) {
            msgInput.value = out.text;
            metaEl.textContent = '主脑 TinyASR · ' + (out.elapsedMs || 0) + 'ms';
            await sendChat();
          } else {
            metaEl.textContent = '服务端语音转写失败。';
            applyMood('idle');
          }
        }
      } catch (err) {
        metaEl.textContent = '语音识别失败: ' + String(err && err.message ? err.message : err);
        applyMood('idle');
      } finally {
        btnVoice.textContent = '语音';
        voiceBusy = false;
      }
      return;
    }

    const tiny = window.TarsTinyAsr;
    if (tiny && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      voiceBusy = true;
      try {
        if (tiny.isSupported()) {
          metaEl.textContent = '正在准备 TinyASR 本地模型…';
          await tiny.load((msg) => { metaEl.textContent = msg; });
        }
        activeRecorder = await tiny.startRecorder();
        btnVoice.textContent = '停止';
        applyMood('listening');
        metaEl.textContent = tiny.isSupported()
          ? '录音中（TinyASR 本地 WASM），再点「停止」识别并发送'
          : '录音中（将由主脑 TinyASR 转写），再点「停止」';
        return;
      } catch (err) {
        metaEl.textContent = '本地录音不可用，尝试回退浏览器语音…';
        void err;
      } finally {
        voiceBusy = false;
      }
    }
    startBrowserSpeechFallback();
  }

  btnPair.addEventListener('click', () => void doPair());
  btnSend.addEventListener('click', () => void sendChat());
  btnVoice.addEventListener('click', () => void toggleVoice());
  btnReset.addEventListener('click', () => {
    token = '';
    try { localStorage.removeItem(TOKEN_KEY); } catch (err) { void err; }
    applyMood('idle');
    captionEl.textContent = '已解绑。';
    showPairing('请重新输入配对码接入。');
  });
  msgInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void sendChat();
  });

  if (token) connectStream();
})();

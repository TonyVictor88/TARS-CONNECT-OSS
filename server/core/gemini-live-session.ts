// SPDX-License-Identifier: MIT
// Native Gemini Live Interactions API (v1beta WebSocket) client for continuous 1 FPS
// desktop vision streaming + immediate text/voice barge-in + gated desktop tool calling.
// Zero external dependencies (uses Node 24 built-in fetch + WebSocket); fully injectable for unit tests.

export type GeminiLiveState = 'stopped' | 'connecting' | 'live' | 'error';

export interface GeminiLiveFunctionCall {
  readonly callId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface GeminiLiveStatusSnapshot {
  readonly state: GeminiLiveState;
  readonly running: boolean;
  readonly model: string;
  readonly interactionId: string | null;
  readonly framesSent: number;
  readonly turnsSent: number;
  readonly lastFrameAt: number | null;
  readonly lastActivityAt: number | null;
  readonly lastError: string | null;
}

export interface GeminiLiveSessionOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly systemInstruction: string;
  readonly language?: string;
  readonly voice?: string;
  readonly thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  readonly idleTimeoutMs?: number;
  readonly tools?: ReadonlyArray<Record<string, unknown>>;
  readonly fetchImpl?: typeof fetch;
  readonly WebSocketCtor?: typeof WebSocket;
  readonly onTranscriptDelta?: (delta: string, source: 'model' | 'user') => void;
  readonly onTurnComplete?: (fullText: string) => void;
  readonly onInterrupted?: () => void;
  readonly onFunctionCall?: (call: GeminiLiveFunctionCall) => void | Promise<void>;
  readonly onStatusChange?: (status: GeminiLiveStatusSnapshot) => void;
  readonly onError?: (err: string) => void;
}

const V1BETA_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const V1BETA_WS = 'wss://generativelanguage.googleapis.com/v1beta/interactions/live';

export function buildDesktopToolDeclaration(): Record<string, unknown> {
  return {
    type: 'function',
    name: 'desktop_action',
    description:
      'Execute a Windows desktop mouse or keyboard action on the currently streamed screen. ' +
      'Coordinates x and y are normalized [0.0, 1.0] relative to the streamed desktop image. ' +
      'Use kind="dclick" (double-click) to open desktop icons or files; kind="click" for normal buttons; ' +
      'kind="key" for shortcuts like space/enter/esc/f/m; kind="scroll" with delta; kind="type" with text.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['click', 'dclick', 'rclick', 'key', 'hotkey', 'scroll', 'type', 'drag', 'arc'],
        },
        x: { type: 'number', description: 'Normalized X coordinate in [0, 1]' },
        y: { type: 'number', description: 'Normalized Y coordinate in [0, 1]' },
        toX: { type: 'number', description: 'Drag target X in [0, 1]' },
        toY: { type: 'number', description: 'Drag target Y in [0, 1]' },
        cx: { type: 'number', description: 'Arc center X in [0, 1] for kind=arc (rotating wheels/dials)' },
        cy: { type: 'number', description: 'Arc center Y in [0, 1] for kind=arc' },
        radius: { type: 'number', description: 'Arc radius (fraction of screen height, e.g. 0.08)' },
        startDeg: { type: 'number', description: 'Start angle in degrees (0=right, 90=down, 180=left, -90=up)' },
        sweepDeg: { type: 'number', description: 'Sweep angle in degrees (+90=clockwise, -90=counter-clockwise)' },
        key: { type: 'string', description: 'Key name for kind=key (e.g. space, enter, esc)' },
        combo: { type: 'string', description: 'Hotkey combo for kind=hotkey (e.g. ctrl+l)' },
        delta: { type: 'number', description: 'Scroll delta (negative = down, positive = up)' },
        text: { type: 'string', description: 'Text to type for kind=type' },
        submit: { type: 'boolean', description: 'Press Enter after typing' },
        label: { type: 'string', description: 'Short human-readable label of the target element' },
      },
      required: ['kind'],
    },
  };
}

export function createGeminiLiveSession(opts: GeminiLiveSessionOptions) {
  const fetchFn = opts.fetchImpl ?? fetch;
  const WsCtor = opts.WebSocketCtor ?? WebSocket;
  const model = (opts.model || 'gemini-live-1').trim();
  const idleTimeoutMs = Math.max(30_000, Number(opts.idleTimeoutMs) || 180_000);

  let state: GeminiLiveState = 'stopped';
  let interactionId: string | null = null;
  let ws: WebSocket | null = null;
  let framesSent = 0;
  let turnsSent = 0;
  let lastFrameAt: number | null = null;
  let lastActivityAt: number | null = null;
  let lastError: string | null = null;
  let currentModelText = '';
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let startAbort: AbortController | null = null;
  let closing = false;

  function getStatus(): GeminiLiveStatusSnapshot {
    return {
      state,
      running: state === 'live' || state === 'connecting',
      model,
      interactionId,
      framesSent,
      turnsSent,
      lastFrameAt,
      lastActivityAt,
      lastError,
    };
  }

  function notifyStatus() {
    try {
      opts.onStatusChange?.(getStatus());
    } catch {
      /* listener error isolated */
    }
  }

  function sendJson(obj: Record<string, unknown>): boolean {
    if (!ws || ws.readyState !== 1 /* OPEN */) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function cleanupSocket() {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (ws) {
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ event_type: 'interaction.complete' }));
        }
        ws.close();
      } catch {
        /* ignore close errors */
      }
      ws = null;
    }
  }

  async function start(): Promise<{ ok: boolean; status: GeminiLiveStatusSnapshot; error?: string }> {
    if (state === 'live' || state === 'connecting') {
      return { ok: true, status: getStatus() };
    }
    if (!opts.apiKey || !opts.apiKey.trim()) {
      state = 'error';
      lastError = 'missing_gemini_api_key';
      notifyStatus();
      return { ok: false, status: getStatus(), error: lastError };
    }

    closing = false;
    state = 'connecting';
    lastError = null;
    framesSent = 0;
    turnsSent = 0;
    currentModelText = '';
    lastActivityAt = Date.now();
    const myAbort = new AbortController();
    startAbort = myAbort;
    const combineSignal = (ms: number): AbortSignal => {
      const timeoutSig = AbortSignal.timeout(ms);
      return typeof AbortSignal.any === 'function'
        ? AbortSignal.any([myAbort.signal, timeoutSig])
        : myAbort.signal;
    };
    const bailIfClosed = (): { ok: false; status: GeminiLiveStatusSnapshot; error: string } => {
      cleanupSocket();
      state = 'stopped';
      notifyStatus();
      return { ok: false, status: getStatus(), error: 'aborted_before_ready' };
    };
    notifyStatus();

    try {
      // Step 1: Create v1beta Live Interaction (store: false required)
      const createBody: Record<string, unknown> = {
        model,
        store: false,
        system_instruction: opts.systemInstruction,
        generation_config: {
          thinking_level: opts.thinkingLevel || 'low',
          speech_config: [{ voice: opts.voice || 'Fola', language: opts.language || 'zh-CN' }],
        },
      };
      if (opts.tools && opts.tools.length > 0) {
        createBody.tools = opts.tools;
      }

      const createResp = await fetchFn(`${V1BETA_BASE}/interactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': opts.apiKey.trim(),
        },
        body: JSON.stringify(createBody),
        signal: combineSignal(15_000),
      });
      if (closing) return bailIfClosed();
      if (!createResp.ok) {
        const errBody = await createResp.text().catch(() => '');
        throw new Error(`interactions_create_http_${createResp.status}:${errBody.slice(0, 180)}`);
      }
      const created = (await createResp.json()) as { id?: string };
      if (closing) return bailIfClosed();
      if (!created?.id) throw new Error('interactions_create_missing_id');
      interactionId = created.id;

      // Step 2: Mint interaction-scoped ephemeral auth token
      const tokResp = await fetchFn(`${V1BETA_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': opts.apiKey.trim(),
        },
        body: JSON.stringify({}),
        signal: combineSignal(10_000),
      });
      if (closing) return bailIfClosed();
      if (!tokResp.ok) {
        const errBody = await tokResp.text().catch(() => '');
        throw new Error(`auth_token_http_${tokResp.status}:${errBody.slice(0, 180)}`);
      }
      const tokJson = (await tokResp.json()) as { auth_token?: string };
      if (closing) return bailIfClosed();
      if (!tokJson?.auth_token) throw new Error('auth_token_missing');

      // Step 3: Open v1beta Live WebSocket and bind interaction
      const wsUrl = `${V1BETA_WS}?auth_token=${encodeURIComponent(tokJson.auth_token)}`;
      await new Promise<void>((resolve, reject) => {
        if (closing) {
          reject(new Error('aborted_before_ready'));
          return;
        }
        const socket = new WsCtor(wsUrl);
        ws = socket;
        let settled = false;
        const openTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error('live_ws_open_timeout'));
          }
        }, 12_000);

        socket.addEventListener('open', () => {
          clearTimeout(openTimer);
          if (closing || ws !== socket) {
            try { socket.close(); } catch { /* ignore */ }
            if (!settled) {
              settled = true;
              reject(new Error('aborted_before_ready'));
            }
            return;
          }
          sendJson({ event_type: 'interaction.connect', id: interactionId });
          state = 'live';
          lastActivityAt = Date.now();
          notifyStatus();
          if (!settled) {
            settled = true;
            resolve();
          }
        });

        socket.addEventListener('message', async (ev: MessageEvent) => {
          if (closing || ws !== socket) return;
          let raw = '';
          if (typeof ev.data === 'string') {
            raw = ev.data;
          } else if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
            raw = await ev.data.text().catch(() => '');
          } else if (ev.data instanceof ArrayBuffer) {
            raw = Buffer.from(ev.data).toString('utf8');
          } else if (ArrayBuffer.isView(ev.data)) {
            raw = Buffer.from(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).toString('utf8');
          }
          if (!raw || closing || ws !== socket) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            return;
          }
          const et = String(msg.event_type || '');
          if (et === 'output.transcript.delta') {
            const text = typeof msg.text === 'string' ? msg.text : '';
            const src = msg.source === 'user' ? 'user' : 'model';
            if (text) {
              if (src === 'model') currentModelText += text;
              opts.onTranscriptDelta?.(text, src);
            }
          } else if (et === 'interaction.status_update') {
            const st = String(msg.status || '');
            if (st === 'idle' && currentModelText.trim()) {
              const finalText = currentModelText.trim();
              currentModelText = '';
              opts.onTurnComplete?.(finalText);
            } else if (st === 'failed') {
              lastError = 'interaction_failed';
              opts.onError?.(lastError);
            }
          } else if (et === 'output.interrupted') {
            currentModelText = '';
            opts.onInterrupted?.();
          } else if (et === 'function_call') {
            const callId = String(msg.call_id || '');
            const name = String(msg.name || '');
            const args = (msg.arguments && typeof msg.arguments === 'object')
              ? (msg.arguments as Record<string, unknown>)
              : {};
            if (callId && name) {
              void opts.onFunctionCall?.({ callId, name, args });
            }
          } else if (et === 'error') {
            const errObj = msg.error as { code?: string; message?: string } | undefined;
            const errStr = String(errObj?.message || errObj?.code || 'live_error');
            lastError = errStr;
            opts.onError?.(errStr);
            notifyStatus();
          }
        });

        socket.addEventListener('error', () => {
          clearTimeout(openTimer);
          if (closing || ws !== socket) {
            if (!settled) {
              settled = true;
              reject(new Error('aborted_before_ready'));
            }
            return;
          }
          const errStr = 'live_ws_error';
          lastError = errStr;
          if (!settled) {
            settled = true;
            reject(new Error(errStr));
          } else if (!closing) {
            state = 'error';
            opts.onError?.(errStr);
            notifyStatus();
          }
        });

        socket.addEventListener('close', (ev: CloseEvent) => {
          clearTimeout(openTimer);
          if (ws === socket) ws = null;
          if (closing) return;
          const reason = ev && (ev.reason || ev.code) ? `ws_close_${ev.code || 0}${ev.reason ? ':' + String(ev.reason).slice(0, 120) : ''}` : null;
          if (state === 'live') {
            state = 'stopped';
            if (reason && !lastError) lastError = reason;
            notifyStatus();
          }
        });
      });

      if (closing) return bailIfClosed();
      if (startAbort === myAbort) startAbort = null;

      // Idle watchdog to prevent background token burn
      idleTimer = setInterval(() => {
        if (state !== 'live') return;
        const idleMs = Date.now() - (lastActivityAt || Date.now());
        if (idleMs >= idleTimeoutMs) {
          stop('idle_timeout');
        }
      }, 15_000);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();

      return { ok: true, status: getStatus() };
    } catch (err) {
      if (startAbort === myAbort) startAbort = null;
      cleanupSocket();
      if (closing) {
        state = 'stopped';
        notifyStatus();
        return { ok: false, status: getStatus(), error: 'aborted_before_ready' };
      }
      state = 'error';
      lastError = String((err as Error)?.message || err || 'live_start_failed');
      notifyStatus();
      return { ok: false, status: getStatus(), error: lastError };
    }
  }

  function stop(reason?: string): GeminiLiveStatusSnapshot {
    closing = true;
    if (startAbort) {
      try { startAbort.abort(); } catch { /* ignore */ }
      startAbort = null;
    }
    cleanupSocket();
    state = 'stopped';
    interactionId = null;
    currentModelText = '';
    if (reason) lastError = reason === 'manual' ? null : reason;
    notifyStatus();
    return getStatus();
  }

  function sendVideoFrame(jpegBase64: string): boolean {
    if (state !== 'live' || !jpegBase64) return false;
    const ok = sendJson({
      event_type: 'input.video.append',
      data: jpegBase64,
    });
    if (ok) {
      framesSent += 1;
      lastFrameAt = Date.now();
    }
    return ok;
  }

  function sendUserText(text: string, immediate = true): boolean {
    const clean = String(text || '').trim();
    if (state !== 'live' || !clean) return false;
    lastActivityAt = Date.now();
    currentModelText = '';
    const ok = sendJson({
      event_type: 'input',
      content: [{ type: 'text', text: clean }],
      mode: immediate ? 'immediate' : 'queue',
    });
    if (ok) turnsSent += 1;
    return ok;
  }

  function sendFunctionResult(callId: string, name: string, result: unknown, isError = false): boolean {
    if (state !== 'live') return false;
    lastActivityAt = Date.now();
    return sendJson({
      event_type: 'function_result',
      call_id: callId,
      name,
      is_error: isError,
      result: typeof result === 'string' ? result : JSON.stringify(result),
    });
  }

  return {
    start,
    stop,
    sendVideoFrame,
    sendUserText,
    sendFunctionResult,
    getStatus,
  };
}

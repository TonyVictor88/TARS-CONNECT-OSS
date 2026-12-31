#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Zero-dependency stdio MCP server exposing TARS Live HUD Eyes/Hands/Voice/Caption tools
// to any MCP-compatible agent harness (DSH, Claude Desktop, Codex, Cursor, etc.).
//
// Tools:
//   - hud_observe     : capture clean unobstructed window/screen JPEG (returns native MCP image) + UIA marks
//   - hud_act         : execute 1..6 chained mouse/keyboard/arc/drag/wait actions (respects control mode + action gate)
//   - hud_say         : speak + show live caption on TARS CAPTION immediately mid-loop
//   - hud_caption_pos : park TARS CAPTION in an unobtrusive corner (top-left/top-right/bottom-left/bottom-center/bottom-right/auto)

import readline from 'node:readline';

const TARS_ORIGIN = (process.env.TARS_ORIGIN || 'http://127.0.0.1:3210').replace(/\/+$/, '');
const SERVER_INFO = { name: 'tars-hud', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

async function mintToken(action) {
  const r = await fetch(`${TARS_ORIGIN}/api/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'see', family: 'see', action }),
    signal: AbortSignal.timeout(4000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) {
    throw new Error(`token_mint_failed(${action}): ${j.error || r.status}`);
  }
  return String(j.token);
}

async function postTars(path, action, body, timeoutMs = 25_000) {
  const token = await mintToken(action);
  const r = await fetch(`${TARS_ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tars-Token': token,
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({ ok: false, error: `http_${r.status}` }));
  if (!r.ok && j.ok !== false) j.ok = false;
  return j;
}

const TOOLS = [
  {
    name: 'hud_observe',
    description:
      'Capture a clean, high-resolution screenshot (1600px JPEG, HUD overlays excluded via WDA_EXCLUDEFROMCAPTURE) ' +
      'of the active game/application window (or full desktop when scope="screen"), overlaid with a 0.1-0.9 coordinate ruler, ' +
      'red crosshair for the previous click, and UIA clickable mark IDs. Returns a native image content block plus metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['active', 'window', 'screen', 'full'],
          description: 'Default "active" crops tightly to the foreground app/game window; use "screen" to see desktop icons.',
        },
        windowHint: {
          type: 'string',
          description: 'Optional substring of a target window title to focus/capture (e.g. "Monument Valley", "Chrome").',
        },
        region: {
          type: 'object',
          description: 'Optional normalized [0..1] sub-region {x, y, w, h} for native 1:1 zoomed inspection of small handles/buttons.',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            w: { type: 'number' },
            h: { type: 'number' },
          },
          required: ['x', 'y', 'w', 'h'],
        },
      },
    },
  },
  {
    name: 'hud_act',
    description:
      'Execute 1 to 6 chained mouse or keyboard desktop actions in ONE call (interruptible macro queue: aborts on ESCx2 generation bump, foreground HWND drift, or failed step; prefer batching predictable sequences like [click, wait(600), drag, wait(400), click] to cut round-trip latency!). ' +
      'returnFrame defaults to true so you receive an inline post-action screenshot and fresh frameId in the same response (saves an entire extra hud_observe turn!). Pass returnFrame=false only when you explicitly want to skip the screenshot. ' +
      'Coordinates x/y/cx/cy/toX/toY accept [0.0..1.0] floats or [0..1000] integer grids relative to frameId (or the latest full hud_observe image). ' +
      'Supports click, click_text (WinRT OCR word-span centering), dclick (open desktop icons), rclick, move, mark (by UIA id), arc (circular wheel/crank rotation), drag, key, hold_key, key_down, key_up, release_all, focus_window, hotkey (ctrl+l/c/v/z/s...), type (Unicode text), scroll, wait.',
    inputSchema: {
      type: 'object',
      properties: {
        returnFrame: {
          type: 'boolean',
          description: 'Defaults to true: captures and returns a post-action JPEG frame inline with a fresh frameId to skip the next hud_observe round-trip. Pass false to omit.',
        },
        frameId: {
          type: 'string',
          description: 'Optional immutable frameId returned by hud_observe / hud_ground to guarantee zero coordinate drift across zoomed or switched windows.',
        },
        coordSpace: {
          type: 'string',
          enum: ['norm', 'per1000', 'px'],
          description: 'Optional coordinate scale: "norm" [0..1] (auto-accepts 0..1000), "per1000" [0..1000] integer grid, or "px" image pixels.',
        },
        compact: {
          type: 'string',
          description: 'Optional ultra-short action batch syntax to save tokens (e.g. "click!512,340; wait!300; key!space" or "<<arc!420,550,80,0,90>>"). Used when actions array is omitted.',
        },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            properties: {
              kind: {
                type: 'string',
                enum: ['click', 'click_text', 'dclick', 'rclick', 'move', 'mark', 'arc', 'drag', 'key', 'hold_key', 'key_down', 'key_up', 'release_all', 'focus_window', 'hotkey', 'type', 'scroll', 'wait'],
              },
              x: { type: 'number', description: 'Normalized X [0..1] for click/dclick/rclick/drag start' },
              y: { type: 'number', description: 'Normalized Y [0..1] for click/dclick/rclick/drag start' },
              toX: { type: 'number', description: 'Normalized X [0..1] for drag end' },
              toY: { type: 'number', description: 'Normalized Y [0..1] for drag end' },
              id: { type: 'integer', description: 'UIA mark id for kind="mark"' },
              cx: { type: 'number', description: 'Arc center X [0..1] for kind="arc"' },
              cy: { type: 'number', description: 'Arc center Y [0..1] for kind="arc"' },
              radius: { type: 'number', description: 'Arc radius fraction of window height (e.g. 0.06)' },
              startDeg: { type: 'number', description: 'Start angle in degrees (0=right, 90=down, 180=left, -90=up)' },
              sweepDeg: { type: 'number', description: 'Sweep degrees (+90=clockwise, -90=counter-clockwise)' },
              key: { type: 'string', description: 'Single key name for kind="key"/"hold_key"/"key_down"/"key_up"' },
              combo: { type: 'string', description: 'Safe hotkey combo for kind="hotkey" (e.g. ctrl+l)' },
              text: { type: 'string', description: 'Text to type for kind="type" or visible label to click for kind="click_text"' },
              windowHint: { type: 'string', description: 'Window title substring for kind="focus_window"' },
              submit: { type: 'boolean', description: 'Press Enter after typing' },
              delta: { type: 'number', description: 'Scroll wheel delta (negative=down, positive=up)' },
              ms: { type: 'integer', description: 'Duration in milliseconds (50..2500) for kind="wait" or kind="hold_key"' },
              label: { type: 'string', description: 'Short human-readable label displayed beside virtual cursor' },
            },
            required: ['kind'],
          },
        },
      },
    },
  },
  {
    name: 'hud_say',
    description:
      'Immediately show a short spoken line in the user desktop caption bubble (TARS CAPTION) and speak it aloud via TTS. ' +
      'Use this during multi-step tasks so the user sees and hears your real-time thoughts without waiting for the whole turn to finish.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Short natural spoken Chinese/English line (1-2 concise sentences, no markdown).' },
        speak: { type: 'boolean', description: 'Whether to play TTS voice (default true).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'hud_caption_pos',
    description:
      'Move the user-facing TARS CAPTION bubble to an unobtrusive perimeter corner of the screen, and optionally adjust its font size (11-24) or hide/show visibility (never affects AI screenshots).',
    inputSchema: {
      type: 'object',
      properties: {
        anchor: {
          type: 'string',
          enum: ['auto', 'top-left', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'],
        },
        fontSize: {
          type: 'integer',
          minimum: 11,
          maximum: 24,
          description: 'Optional subtitle font size in px (11-24).',
        },
        visible: {
          type: 'boolean',
          description: 'Optional visibility toggle (false hides the caption bubble until your next message).',
        },
      },
      required: ['anchor'],
    },
  },
  {
    name: 'hud_annotate',
    description:
      'Draw a click-through visual annotation (circle, box, arrow, or highlight) on the user screen without touching the mouse. Works in both read-only companion mode and control mode.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['circle', 'box', 'arrow', 'highlight'] },
        x: { type: 'number', description: 'Normalized X [0..1] relative to last hud_observe' },
        y: { type: 'number', description: 'Normalized Y [0..1] relative to last hud_observe' },
        toX: { type: 'number', description: 'Arrow end X [0..1] for kind="arrow"' },
        toY: { type: 'number', description: 'Arrow end Y [0..1] for kind="arrow"' },
        w: { type: 'number', description: 'Optional box/circle width [0..1]' },
        h: { type: 'number', description: 'Optional box height [0..1]' },
        label: { type: 'string', description: 'Short label displayed beside the annotation' },
      },
      required: ['kind', 'x', 'y'],
    },
  },
  {
    name: 'hud_ground',
    description:
      'Dedicated visual grounding locator: finds the exact [0..1000] integer & [0..1] normalized center coordinates of a named UI/game element (e.g. "center dial upper-left handle", "gold button") and returns a bound frameId ready for hud_act. Supports external UI-TARS/Qwen-VL via TARS_HUD_GROUNDING_URL or falls back to the active online multimodal model.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Short precise visual description of the element to locate.' },
        windowHint: { type: 'string', description: 'Optional target window title substring.' },
        region: {
          type: 'object',
          description: 'Optional normalized [0..1] sub-region {x,y,w,h} to zoom before grounding.',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
          required: ['x', 'y', 'w', 'h'],
        },
      },
      required: ['target'],
    },
  },
  {
    name: 'hud_windows',
    description:
      'List all currently visible desktop application/game windows (title, foreground flag, bounds) so you can target any window with hud_observe(windowHint).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function handleToolCall(name, args) {
  if (name === 'hud_observe') {
    const res = await postTars('/api/see/hud/tool-observe', 'hud-utterance', {
      scope: typeof args?.scope === 'string' ? args.scope : 'active',
      windowHint: typeof args?.windowHint === 'string' ? args.windowHint : '',
      ...(args?.region && typeof args.region === 'object' ? { region: args.region } : {}),
    }, 15_000);
    if (!res.ok) {
      return { isError: true, content: [{ type: 'text', text: `hud_observe failed: ${res.error || 'unknown'}` }] };
    }
    const marksSummary = Array.isArray(res.marks) && res.marks.length > 0
      ? `\nClickable UIA marks:\n${res.marks.slice(0, 38).map((m) => `#${m.id} ${m.type}:${m.name}`).join('\n')}`
      : '\nNo UIA buttons detected (canvas/game/custom UI). Use normalized [0.0..1.0] coordinates from the 0.1-0.9 edge ruler.';
    const extra = [];
    if (res.elapsedSinceLastActionMs != null) extra.push(`elapsedMs=${res.elapsedSinceLastActionMs}`);
    if (Array.isArray(res.heldKeys) && res.heldKeys.length > 0) extra.push(`heldKeys=${res.heldKeys.join(',')}`);
    if (res.prefetched) extra.push('prefetched=true');
    const rectInfo = res.fullRect
      ? `fullRect=(${res.fullRect.left},${res.fullRect.top},${res.fullRect.width}x${res.fullRect.height})`
      : (res.rect ? `rect=(${res.rect.left},${res.rect.top},${res.rect.width}x${res.rect.height})` : '');
    const zoomBanner = res.isRegionZoom && res.region
      ? `ZOOMED_REGION(crop x=${res.region.x},y=${res.region.y},w=${res.region.w},h=${res.region.h}): ruler labels & ALL hud_act coordinates use the FULL window [0..1], NOT crop-relative.\n`
      : '';
    const frameTag = res.frameId ? `frameId=${res.frameId} ` : '';
    const meta =
      zoomBanner +
      frameTag +
      `mode=${res.mode} gateAllowed=${res.desktopGateAllowed} scope=${res.scope} ` +
      `window="${res.window?.title || ''}" size=${res.width}x${res.height}` +
      (rectInfo ? ` ${rectInfo}` : '') +
      ' coords=[0..1 or 0..1000]' +
      (extra.length ? ` ${extra.join(' ')}` : '') +
      (res.behaviorHint ? `\n${res.behaviorHint}` : '') +
      (res.pendingSupplements?.length ? `\nUser live supplements: ${res.pendingSupplements.join(' ; ')}` : '') +
      marksSummary;
    const content = [{ type: 'text', text: meta }];
    if (res.imageBase64) {
      content.push({ type: 'image', mimeType: res.mime || 'image/jpeg', data: res.imageBase64 });
    }
    return { content };
  }

  if (name === 'hud_act') {
    const actions = Array.isArray(args?.actions) ? args.actions.slice(0, 6) : [];
    const compact = typeof args?.compact === 'string' ? args.compact.trim() : '';
    if (actions.length === 0 && !compact) {
      return { isError: true, content: [{ type: 'text', text: 'hud_act requires non-empty actions array or compact string' }] };
    }
    const res = await postTars('/api/see/hud/tool-act', 'hud-mode', {
      ...(actions.length > 0 ? { actions } : {}),
      ...(compact ? { compact } : {}),
      returnFrame: args?.returnFrame !== false,
      ...(typeof args?.frameId === 'string' && args.frameId.trim() ? { frameId: args.frameId.trim() } : {}),
      ...(typeof args?.coordSpace === 'string' ? { coordSpace: args.coordSpace } : {}),
    }, 25_000);
    const postFrame = res.postFrame && res.postFrame.imageBase64 ? res.postFrame : null;
    const summaryObj = postFrame ? { ...res, postFrame: { frameId: postFrame.frameId, width: postFrame.width, height: postFrame.height } } : res;
    const content = [{ type: 'text', text: JSON.stringify(summaryObj) }];
    if (postFrame) {
      content.push({ type: 'image', mimeType: postFrame.mime || 'image/jpeg', data: postFrame.imageBase64 });
    }
    return {
      isError: res.ok === false,
      content,
    };
  }

  if (name === 'hud_ground') {
    const target = String(args?.target || '').trim();
    if (!target) {
      return { isError: true, content: [{ type: 'text', text: 'hud_ground requires non-empty target' }] };
    }
    const res = await postTars('/api/see/hud/tool-ground', 'hud-utterance', {
      target,
      ...(typeof args?.windowHint === 'string' && args.windowHint.trim() ? { windowHint: args.windowHint.trim() } : {}),
      ...(args?.region && typeof args.region === 'object' ? { region: args.region } : {}),
    }, 25_000);
    return {
      isError: res.ok === false,
      content: [{ type: 'text', text: JSON.stringify(res) }],
    };
  }

  if (name === 'hud_say') {
    const text = String(args?.text || '').trim();
    if (!text) {
      return { isError: true, content: [{ type: 'text', text: 'hud_say requires non-empty text' }] };
    }
    const res = await postTars('/api/see/hud/say', 'hud-say', {
      text: text.slice(0, 360),
      speak: args?.speak !== false,
    }, 10_000);
    return {
      isError: res.ok === false,
      content: [{ type: 'text', text: JSON.stringify({ ok: res.ok !== false, spoke: res.spoke, text }) }],
    };
  }

  if (name === 'hud_caption_pos') {
    const anchor = String(args?.anchor || 'auto').trim().toLowerCase();
    const res = await postTars('/api/see/hud/tool-caption-pos', 'hud-config', { anchor }, 6000);
    let styleRes = null;
    if (args?.fontSize !== undefined || typeof args?.visible === 'boolean') {
      styleRes = await postTars('/api/see/hud/tool-caption-style', 'hud-config', {
        ...(args?.fontSize !== undefined ? { fontSize: Number(args.fontSize) } : {}),
        ...(typeof args?.visible === 'boolean' ? { visible: args.visible } : {}),
      }, 6000);
    }
    return {
      isError: res.ok === false || (styleRes && styleRes.ok === false),
      content: [{ type: 'text', text: JSON.stringify(styleRes ? { ...res, style: styleRes } : res) }],
    };
  }

  if (name === 'hud_annotate') {
    const res = await postTars('/api/see/hud/tool-annotate', 'hud-config', args || {}, 6000);
    return {
      isError: res.ok === false,
      content: [{ type: 'text', text: JSON.stringify(res) }],
    };
  }

  if (name === 'hud_windows') {
    const res = await postTars('/api/see/hud/tool-windows', 'hud-utterance', {}, 6000);
    return {
      isError: res.ok === false,
      content: [{ type: 'text', text: JSON.stringify(res) }],
    };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

function sendMsg(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req.id;
  const method = req.method;
  if (id === undefined || id === null) {
    // Notification (e.g. notifications/initialized) — no response
    return;
  }
  try {
    if (method === 'initialize') {
      sendMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (method === 'ping') {
      sendMsg({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      sendMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const name = String(req.params?.name || '');
      const args = (req.params?.arguments && typeof req.params.arguments === 'object') ? req.params.arguments : {};
      const result = await handleToolCall(name, args);
      sendMsg({ jsonrpc: '2.0', id, result });
      return;
    }
    sendMsg({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendMsg({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
});

#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Zero-dependency stdio JSON-RPC 2.0 MCP server exposing core TARS capabilities
// (status, .tars-save slots/memory/snapshots, knowledge inspector, mood/timeline,
// bridge/handoff/guardian, and safety gate/supervisor) to any MCP client harness.

import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARS_ROOT = process.env.TARS_ROOT ? path.resolve(process.env.TARS_ROOT) : path.resolve(HERE, '../..');
const TARS_ORIGIN = (process.env.TARS_ORIGIN || 'http://127.0.0.1:3210').replace(/\/+$/, '');
const SERVER_INFO = { name: 'tars-core', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

async function fetchJson(pathname, opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 8000;
  try {
    const res = await fetch(`${TARS_ORIGIN}${pathname}`, {
      method: opts.method || 'GET',
      headers: opts.headers || (opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch (parseErr) {
      void parseErr;
      json = { ok: false, raw: text.slice(0, 500) };
    }
    if (!res.ok && json && typeof json === 'object' && json.ok !== false) {
      json.ok = false;
      json.httpStatus = res.status;
    }
    return json;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const TOOLS = [
  {
    name: 'tars_status_overview',
    description: 'Read unified TARS status: /api/overview, /api/health, and active .tars-save slot summary.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tars_save_manage',
    description: 'Manage .tars-save slots, semantic/BM25 memories (with factKey superseding), snapshots, and quarantine queue.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['slots', 'search', 'remember', 'snapshots', 'snapshot', 'restore', 'quarantine'],
        },
        slotId: { type: 'string' },
        query: { type: 'string' },
        topK: { type: 'number' },
        includeSuperseded: { type: 'boolean' },
        content: { type: 'string' },
        factKey: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        locked: { type: 'boolean' },
        scope: { type: 'string' },
        label: { type: 'string' },
        snapshotId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'tars_knowledge_ops',
    description: 'Inspect, search, check, or auto-repair the active slot knowledge base and unresolved memes (works online and offline).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['summary', 'search', 'unresolved', 'check', 'repair'],
        },
        slotId: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'tars_mood_and_timeline',
    description: 'Read current inner mood state, system timeline events, or passive screen observation timeline.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['mood', 'timeline', 'passive_timeline'],
        },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'tars_bridge_and_handoff',
    description: 'Read QQ/channel bridge switch status, dual-end handoff status, or guardian watchdog health.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['bridge', 'handoff', 'guardian'],
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'tars_safety_gate',
    description: 'Read action gate state, circuit breaker status, or safety supervisor snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['gate', 'supervisor'],
        },
      },
      required: ['action'],
    },
  },
];

async function handleToolCall(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  if (name === 'tars_status_overview') {
    const [overview, health, saves] = await Promise.all([
      fetchJson('/api/overview'),
      fetchJson('/api/health'),
      fetchJson('/api/saves/slots'),
    ]);
    return { ok: health?.ok !== false || overview?.ok !== false, overview, health, saves };
  }

  if (name === 'tars_save_manage') {
    const action = String(args.action || 'slots').trim();
    const slotId = args.slotId ? String(args.slotId).trim() : undefined;
    if (action === 'slots') {
      return fetchJson('/api/saves/slots');
    }
    if (action === 'search') {
      return fetchJson('/api/saves/search', {
        method: 'POST',
        body: {
          slotId,
          query: String(args.query || ''),
          topK: typeof args.topK === 'number' ? args.topK : 8,
          includeSuperseded: args.includeSuperseded === true,
        },
      });
    }
    if (action === 'remember') {
      return fetchJson('/api/saves/remember', {
        method: 'POST',
        body: {
          slotId,
          content: String(args.content || ''),
          factKey: typeof args.factKey === 'string' ? args.factKey : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
          locked: Boolean(args.locked),
          scope: typeof args.scope === 'string' ? args.scope : 'public',
          source: 'tars-core-mcp',
        },
      });
    }
    if (action === 'snapshots') {
      const qs = slotId ? `?slotId=${encodeURIComponent(slotId)}` : '';
      return fetchJson(`/api/saves/snapshots${qs}`);
    }
    if (action === 'snapshot') {
      return fetchJson('/api/saves/snapshots', {
        method: 'POST',
        body: { slotId, label: typeof args.label === 'string' ? args.label : 'mcp-snapshot' },
      });
    }
    if (action === 'restore') {
      return fetchJson('/api/saves/restore', {
        method: 'POST',
        body: { slotId, snapshotId: String(args.snapshotId || '') },
      });
    }
    if (action === 'quarantine') {
      const qs = slotId ? `?slotId=${encodeURIComponent(slotId)}` : '';
      return fetchJson(`/api/saves/quarantine${qs}`);
    }
    return { ok: false, error: `unknown_save_action:${action}` };
  }

  if (name === 'tars_knowledge_ops') {
    const action = String(args.action || 'summary').trim();
    if (action === 'summary') {
      return fetchJson('/api/knowledge');
    }
    const kbMod = await import('../core/knowledge-inspector.mjs');
    const slotId = args.slotId ? String(args.slotId).trim() : '';
    const kbOpts = slotId ? { slotId, force: true } : { force: true };
    if (action === 'search') {
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 15;
      return kbMod.searchActiveSlotKnowledge(TARS_ROOT, { ...kbOpts, query: String(args.query || ''), limit });
    }
    if (action === 'unresolved') {
      const snap = kbMod.loadSlotKnowledgeSnapshot(TARS_ROOT, kbOpts);
      const openItems = (snap.unresolved?.items || []).filter((it) => it && it.status === 'open');
      return { ok: true, slotId: snap.slotId, total: openItems.length, items: openItems };
    }
    if (action === 'check') {
      return kbMod.inspectActiveSlotKnowledge(TARS_ROOT, kbOpts);
    }
    if (action === 'repair') {
      const repair = kbMod.autoRepairSlotKnowledge(TARS_ROOT, { ...kbOpts, actor: 'tars-core-mcp' });
      const report = kbMod.inspectActiveSlotKnowledge(TARS_ROOT, kbOpts);
      return { ok: report.ok && repair.ok !== false, repair, report };
    }
    return { ok: false, error: `unknown_knowledge_action:${action}` };
  }

  if (name === 'tars_mood_and_timeline') {
    const action = String(args.action || 'mood').trim();
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 50;
    if (action === 'mood') return fetchJson('/api/mood');
    if (action === 'timeline') {
      const data = await fetchJson('/api/timeline');
      if (data && Array.isArray(data.items)) {
        return { ...data, items: data.items.slice(0, limit) };
      }
      return data;
    }
    if (action === 'passive_timeline') {
      const data = await fetchJson('/api/see/timeline');
      if (data && Array.isArray(data.items)) {
        return { ...data, items: data.items.slice(0, limit) };
      }
      return data;
    }
    return { ok: false, error: `unknown_mood_timeline_action:${action}` };
  }

  if (name === 'tars_bridge_and_handoff') {
    const action = String(args.action || 'handoff').trim();
    if (action === 'bridge') return fetchJson('/api/bridge/switch');
    if (action === 'handoff') return fetchJson('/api/handoff');
    if (action === 'guardian') return fetchJson('/api/watchdog/health');
    return { ok: false, error: `unknown_bridge_handoff_action:${action}` };
  }

  if (name === 'tars_safety_gate') {
    const action = String(args.action || 'gate').trim();
    if (action === 'gate') return fetchJson('/api/gate');
    if (action === 'supervisor') return fetchJson('/api/safety-supervisor/status');
    return { ok: false, error: `unknown_safety_action:${action}` };
  }

  return { ok: false, error: `unknown_tool:${name}` };
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    void err;
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;

  if (method === 'notifications/initialized' || method === 'initialized') {
    return;
  }
  if (method === 'ping') {
    if (id !== undefined) sendResult(id, {});
    return;
  }
  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
    return;
  }
  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    const toolName = String(params?.name || '');
    const toolArgs = params?.arguments || {};
    void handleToolCall(toolName, toolArgs)
      .then((data) => {
        const isError = Boolean(data && typeof data === 'object' && data.ok === false);
        sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError,
        });
      })
      .catch((err) => {
        sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }],
          isError: true,
        });
      });
    return;
  }
  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${String(method || '')}`);
  }
});

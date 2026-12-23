// SPDX-License-Identifier: MIT
// Lightweight zero-dependency JSON-RPC MCP handler over .tars-save (memory_search / memory_remember / save_snapshot).
// Enforces CallerContext scope isolation so external CLIs never bypass owner_private boundaries.

import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { CallerContext } from '../memory/scope-guard.ts';
import { TarsSaveBus } from '../memory/tars-save.ts';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFS = [
  {
    name: 'memory_search',
    description: 'Search scoped episodic memories in the active .tars-save slot.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        topK: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_remember',
    description: 'Store an episodic memory entry in the active .tars-save slot (scope-checked).',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        scope: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['content'],
    },
  },
  {
    name: 'save_snapshot',
    description: 'Create an integrity-checked S/L snapshot of the active .tars-save slot.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string' },
      },
    },
  },
];

export function createMcpMemoryDispatcher(options: {
  bus: TarsSaveBus;
  slotId: string;
  caller: CallerContext;
}) {
  const { bus, slotId, caller } = options;

  return async function handleRpc(msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const id = msg.id ?? null;
    if (msg.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'tars-save-mcp', version: '1.0.0' },
        },
      };
    }
    if (msg.method === 'notifications/initialized') return null;
    if (msg.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFS } };
    }
    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        let data: unknown;
        if (name === 'memory_search') {
          data = bus.search(slotId, {
            query: String(args.query ?? ''),
            topK: typeof args.topK === 'number' ? args.topK : 6,
            caller,
          });
        } else if (name === 'memory_remember') {
          data = bus.remember(slotId, {
            scope: String(args.scope ?? (caller.roomType === 'group' && caller.groupId ? `group:${caller.groupId}` : 'public')),
            content: String(args.content ?? ''),
            tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
            source: 'mcp',
            caller,
          });
        } else if (name === 'save_snapshot') {
          data = bus.createSnapshot(slotId, typeof args.label === 'string' ? args.label : 'mcp');
        } else {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          },
        };
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const savesRoot = process.env.TARS_SAVES_ROOT || './user-data/saves';
  const slotId = process.env.TARS_SAVE_SLOT || 'default';
  const bus = new TarsSaveBus(savesRoot);
  if (!bus.listSlots().some((s) => s.slotId === slotId)) {
    bus.createSlot({ slotId, agentName: process.env.TARS_AGENT_NAME || 'AI 伙伴' });
  }
  const dispatch = createMcpMemoryDispatcher({
    bus,
    slotId,
    caller: { channel: 'mcp', roomType: 'owner_console', isOwner: true },
  });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const resp = await dispatch(JSON.parse(trimmed) as JsonRpcRequest);
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'parse_error' },
      }) + '\n');
    }
  });
}

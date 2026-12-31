// SPDX-License-Identifier: MIT
// Pure, dependency-injected MCP-to-Plugin dynamic bridge.
// Wraps any standard stdio or HTTP JSON-RPC 2.0 MCP server as a governed TARS tool source
// with executable allowlisting, ActionGate circuit enforcement, and one-click plugin scaffolding.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export type McpTransportKind = 'stdio' | 'http';
export type McpToolRisk = 'read' | 'write' | 'exec' | 'network';
export type SafetyCircuitState = 'NORMAL' | 'CAUTIOUS' | 'ISOLATED';

export interface McpServerConfig {
  readonly id: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly enabled: boolean;
  readonly readOnlyOnly: boolean;
  readonly createdAt: number;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly risk: McpToolRisk;
}

export interface McpServerStatus {
  readonly config: McpServerConfig;
  readonly online: boolean;
  readonly tools: McpToolDescriptor[];
  readonly lastError: string | null;
  readonly lastProbeAt: number | null;
}

export interface McpRpcTransport {
  listTools(server: McpServerConfig): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>>;
  callTool(server: McpServerConfig, toolName: string, args: Record<string, unknown>): Promise<unknown>;
}

const ALLOWED_EXECUTABLES = new Set([
  'node',
  'npx',
  'uvx',
  'python',
  'python3',
  'deno',
  'bun',
]);

const SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const WRITE_TOOL_RE = /(?:write|create|update|delete|remove|rm|mkdir|move|rename|put|patch|insert|drop|modify|edit|save|append|upload|send|post)/i;
const EXEC_TOOL_RE = /(?:exec|run|shell|cmd|bash|powershell|pwsh|eval|spawn|kill|restart|install|script)/i;
const NETWORK_TOOL_RE = /(?:fetch|http|request|browse|navigate|click|scrape|download|search_web)/i;

export function isAllowedMcpCommand(command: string): { ok: boolean; reason?: string } {
  const clean = String(command ?? '').trim();
  if (!clean) return { ok: false, reason: 'empty_command' };
  const base = path.basename(clean).toLowerCase().replace(/\.exe$|\.cmd$|\.bat$/i, '');
  if (!ALLOWED_EXECUTABLES.has(base)) {
    return { ok: false, reason: `executable_not_allowlisted:${base}` };
  }
  return { ok: true };
}

export function classifyMcpToolRisk(name: string, description = ''): McpToolRisk {
  const combined = `${String(name ?? '')} ${String(description ?? '')}`;
  if (EXEC_TOOL_RE.test(combined)) return 'exec';
  if (WRITE_TOOL_RE.test(combined)) return 'write';
  if (NETWORK_TOOL_RE.test(combined)) return 'network';
  return 'read';
}

export function evaluateMcpActionGate(input: {
  server: McpServerConfig;
  toolRisk: McpToolRisk;
  circuit: SafetyCircuitState;
}): { allowed: boolean; reason?: string } {
  if (!input.server.enabled) return { allowed: false, reason: 'server_disabled' };
  if (input.circuit === 'ISOLATED') return { allowed: false, reason: 'circuit_isolated' };
  if (input.server.readOnlyOnly && input.toolRisk !== 'read') {
    return { allowed: false, reason: 'server_readonly_locked' };
  }
  if (input.circuit === 'CAUTIOUS' && (input.toolRisk === 'write' || input.toolRisk === 'exec')) {
    return { allowed: false, reason: 'circuit_cautious_blocks_mutation' };
  }
  return { allowed: true };
}

/**
 * Validate MCP HTTP endpoint (loopback or HTTPS only — blocks plaintext untrusted LAN exfiltration unless loopback).
 */
export function isSafeMcpHttpUrl(rawUrl: string): boolean {
  try {
    const u = new URL(String(rawUrl ?? '').trim());
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') {
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    }
    return false;
  } catch (err) {
    void err;
    return false;
  }
}

async function runStdioJsonRpc(
  server: McpServerConfig,
  requests: Array<{ method: string; params?: Record<string, unknown> }>,
  timeoutMs = 12_000,
): Promise<unknown[]> {
  const cmdCheck = isAllowedMcpCommand(server.command ?? '');
  if (!cmdCheck.ok) throw new Error(cmdCheck.reason || 'command_blocked');

  const safeArgs = Array.isArray(server.args) ? server.args.map(String) : [];
  if (safeArgs.some((a) => /(?:&&|\|\||;\s*rm\b|powershell\s+-enc)/i.test(a))) {
    throw new Error('unsafe_arg_rejected');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const responses = new Map<number, unknown>();
    let proc: ChildProcessWithoutNullStreams;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch (err) { void err; }
      reject(new Error('mcp_stdio_timeout'));
    }, timeoutMs);

    try {
      proc = spawn(server.command!, safeArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }

    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { proc.kill(); } catch (killErr) { void killErr; }
      if (err) reject(err);
      else resolve(requests.map((_r, idx) => responses.get(idx + 2)));
    };

    proc.on('error', (err) => done(err));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (typeof msg.id === 'number') {
              if (msg.error) {
                done(new Error(String(msg.error.message || 'mcp_rpc_error')));
                return;
              }
              responses.set(msg.id, msg.result);
              if (responses.size >= requests.length + 1) {
                done();
                return;
              }
            }
          } catch (parseErr) {
            void parseErr;
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    const initMsg = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'tars-mcp-bridge', version: '1.0.0' },
      },
    };
    proc.stdin.write(`${JSON.stringify(initMsg)}\n`);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    requests.forEach((req, idx) => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: idx + 2, method: req.method, params: req.params ?? {} })}\n`);
    });
  });
}

async function runHttpJsonRpc(
  server: McpServerConfig,
  method: string,
  params: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 12_000,
): Promise<unknown> {
  if (!server.url || !isSafeMcpHttpUrl(server.url)) {
    throw new Error('unsafe_or_missing_mcp_url');
  }
  const res = await fetchImpl(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`mcp_http_${res.status}`);
  const parsed = await res.json() as { result?: unknown; error?: { message?: string } };
  if (parsed?.error) throw new Error(String(parsed.error.message || 'mcp_rpc_error'));
  return parsed?.result;
}

export function createDefaultMcpTransport(fetchImpl: typeof fetch = fetch): McpRpcTransport {
  return {
    async listTools(server) {
      const result = server.transport === 'http'
        ? await runHttpJsonRpc(server, 'tools/list', {}, fetchImpl)
        : (await runStdioJsonRpc(server, [{ method: 'tools/list' }]))[0];
      const tools = (result as { tools?: unknown })?.tools;
      return Array.isArray(tools)
        ? tools
            .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
            .map((t) => ({
              name: String(t.name ?? ''),
              description: String(t.description ?? ''),
              inputSchema: (t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {}) as Record<string, unknown>,
            }))
            .filter((t) => t.name.length > 0)
        : [];
    },
    async callTool(server, toolName, args) {
      return server.transport === 'http'
        ? runHttpJsonRpc(server, 'tools/call', { name: toolName, arguments: args }, fetchImpl)
        : (await runStdioJsonRpc(server, [{ method: 'tools/call', params: { name: toolName, arguments: args } }]))[0];
    },
  };
}

/**
 * Pure scaffold generator turning an MCP server config into a compliant TARS plugin manifest + entry.
 */
export function buildExportedPluginFiles(server: McpServerConfig): {
  pluginId: string;
  manifestJson: string;
  entryTs: string;
} {
  const safeSlug = server.id.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 24);
  const pluginId = `mcp-${safeSlug}`;
  const manifest = {
    contract: 'v1',
    id: pluginId,
    name: server.name.slice(0, 12) || pluginId,
    version: '1.0.0',
    kind: 'local',
    origin: 'new',
    stage: 'now',
    order: 40,
    icon: 'layers',
    navCategory: 'adapters',
    topologyRole: 'actuator',
    composition: [server.transport === 'http' ? 'mcp-http' : 'mcp-stdio'],
    description: `由 MCP 生态桥自动生成的受控插件封装（${server.id}）`,
    deps: ['mcp-bridge'],
    featureIds: [],
    permissions: ['api:register:get', 'api:register:post'],
    routes: [
      { method: 'GET', path: `/api/${pluginId}/status`, readOnly: true },
      { method: 'POST', path: `/api/${pluginId}/call`, readOnly: false },
    ],
    actions: [],
  };
  const entryTs = [
    '// SPDX-License-Identifier: MIT',
    `// Auto-scaffolded wrapper for MCP server "${server.id}" via mcp-bridge.`,
    'export default {',
    '  async register(ctx) {',
    `    ctx.addRoute('GET', '/api/${pluginId}/status', async (_req, res) => {`,
    `      ctx.json(res, 200, { ok: true, wrappedServerId: ${JSON.stringify(server.id)}, delegate: '/api/mcp-bridge/status' });`,
    '    }, { readOnly: true });',
    `    ctx.addRoute('POST', '/api/${pluginId}/call', async (_req, res) => {`,
    `      ctx.json(res, 200, { ok: true, wrappedServerId: ${JSON.stringify(server.id)}, delegate: '/api/mcp-bridge/call' });`,
    '    }, { readOnly: false });',
    '  },',
    '};',
    '',
  ].join('\n');
  return {
    pluginId,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
    entryTs,
  };
}

export interface McpBridgeManager {
  listStatuses(): McpServerStatus[];
  addServer(input: Partial<McpServerConfig>): { ok: boolean; error?: string; server?: McpServerConfig };
  removeServer(id: string): boolean;
  toggleServer(id: string, patch: { enabled?: boolean; readOnlyOnly?: boolean }): McpServerConfig | null;
  probeServer(id: string): Promise<McpServerStatus | null>;
  callServerTool(input: {
    serverId: string;
    toolName: string;
    args?: Record<string, unknown>;
    circuit?: SafetyCircuitState;
  }): Promise<{ ok: boolean; error?: string; risk?: McpToolRisk; result?: unknown }>;
  exportPlugin(id: string, pluginsRoot: string): { ok: boolean; error?: string; pluginId?: string; dir?: string };
}

export function createMcpBridgeManager(opts: {
  storePath?: string;
  transport?: McpRpcTransport;
  now?: () => number;
} = {}): McpBridgeManager {
  const storePath = opts.storePath ? path.resolve(opts.storePath) : null;
  const transport = opts.transport ?? createDefaultMcpTransport();
  const nowFn = opts.now ?? (() => Date.now());

  let servers: McpServerConfig[] = [];
  const stateById = new Map<string, { online: boolean; tools: McpToolDescriptor[]; lastError: string | null; lastProbeAt: number | null }>();

  if (storePath && fs.existsSync(storePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')) as { servers?: McpServerConfig[] };
      if (Array.isArray(parsed?.servers)) {
        servers = parsed.servers.filter((s) => s && typeof s.id === 'string' && SERVER_ID_RE.test(s.id));
      }
    } catch (err) {
      void err;
    }
  }

  function persist(): void {
    if (!storePath) return;
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: 'tars-mcp-servers-v1', servers }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmp, storePath);
  }

  function statusFor(cfg: McpServerConfig): McpServerStatus {
    const st = stateById.get(cfg.id);
    return {
      config: { ...cfg, ...(cfg.args ? { args: [...cfg.args] } : {}) },
      online: st?.online ?? false,
      tools: st ? st.tools.map((t) => ({ ...t })) : [],
      lastError: st?.lastError ?? null,
      lastProbeAt: st?.lastProbeAt ?? null,
    };
  }

  return {
    listStatuses: () => servers.map(statusFor),

    addServer(input) {
      const id = String(input.id ?? '').trim().toLowerCase();
      if (!SERVER_ID_RE.test(id)) return { ok: false, error: 'invalid_server_id' };
      const transportKind: McpTransportKind = input.transport === 'http' ? 'http' : 'stdio';
      if (transportKind === 'stdio') {
        const chk = isAllowedMcpCommand(String(input.command ?? ''));
        if (!chk.ok) return { ok: false, error: chk.reason || 'command_not_allowed' };
      } else if (!isSafeMcpHttpUrl(String(input.url ?? ''))) {
        return { ok: false, error: 'unsafe_or_invalid_url' };
      }
      const next: McpServerConfig = {
        id,
        name: String(input.name ?? id).trim().slice(0, 48) || id,
        transport: transportKind,
        ...(transportKind === 'stdio'
          ? { command: String(input.command).trim(), args: Array.isArray(input.args) ? input.args.map(String) : [] }
          : { url: String(input.url).trim() }),
        enabled: input.enabled !== false,
        readOnlyOnly: input.readOnlyOnly !== false,
        createdAt: nowFn(),
      };
      const idx = servers.findIndex((s) => s.id === id);
      if (idx >= 0) servers[idx] = next;
      else servers.push(next);
      persist();
      return { ok: true, server: next };
    },

    removeServer(id) {
      const before = servers.length;
      servers = servers.filter((s) => s.id !== id);
      stateById.delete(id);
      if (servers.length !== before) {
        persist();
        return true;
      }
      return false;
    },

    toggleServer(id, patch) {
      const idx = servers.findIndex((s) => s.id === id);
      if (idx < 0) return null;
      const prev = servers[idx]!;
      const next: McpServerConfig = {
        ...prev,
        enabled: typeof patch.enabled === 'boolean' ? patch.enabled : prev.enabled,
        readOnlyOnly: typeof patch.readOnlyOnly === 'boolean' ? patch.readOnlyOnly : prev.readOnlyOnly,
      };
      servers[idx] = next;
      persist();
      return next;
    },

    async probeServer(id) {
      const cfg = servers.find((s) => s.id === id);
      if (!cfg) return null;
      const ts = nowFn();
      try {
        const rawTools = await transport.listTools(cfg);
        const tools: McpToolDescriptor[] = rawTools.map((t) => ({
          name: t.name,
          description: t.description ?? '',
          inputSchema: t.inputSchema ?? {},
          risk: classifyMcpToolRisk(t.name, t.description ?? ''),
        }));
        stateById.set(id, { online: true, tools, lastError: null, lastProbeAt: ts });
      } catch (err) {
        stateById.set(id, {
          online: false,
          tools: [],
          lastError: err instanceof Error ? err.message : String(err),
          lastProbeAt: ts,
        });
      }
      return statusFor(cfg);
    },

    async callServerTool(input) {
      const cfg = servers.find((s) => s.id === input.serverId);
      if (!cfg) return { ok: false, error: 'server_not_found' };
      const known = stateById.get(cfg.id)?.tools.find((t) => t.name === input.toolName);
      const risk = known?.risk ?? classifyMcpToolRisk(input.toolName, '');
      const gate = evaluateMcpActionGate({
        server: cfg,
        toolRisk: risk,
        circuit: input.circuit ?? 'NORMAL',
      });
      if (!gate.allowed) return { ok: false, error: gate.reason, risk };
      try {
        const result = await transport.callTool(cfg, input.toolName, input.args ?? {});
        return { ok: true, risk, result };
      } catch (err) {
        return {
          ok: false,
          risk,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    exportPlugin(id, pluginsRoot) {
      const cfg = servers.find((s) => s.id === id);
      if (!cfg) return { ok: false, error: 'server_not_found' };
      const files = buildExportedPluginFiles(cfg);
      const dir = path.join(path.resolve(pluginsRoot), files.pluginId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), files.manifestJson, 'utf8');
      fs.writeFileSync(path.join(dir, 'index.ts'), files.entryTs, 'utf8');
      return { ok: true, pluginId: files.pluginId, dir };
    },
  };
}

import { source, section, loadBlock } from './source-fixture.mjs';
import { randomUUID } from 'node:crypto';

// Drive the actual async iterator via a local EventTarget. No socket or auth.
export async function muxFixture({ skipAssistantChunks = true, src = source('dsh-client.js') } = {}) {
  let socket;
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    streams = {};
    constructor() { super(); socket = this; }
    send(s) { const v = JSON.parse(s); this.streams[v.endpoint] = v.streamId; }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    inject(endpoint, value) {
      const data = JSON.stringify({ type: 'item', streamId: this.streams[endpoint], value });
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  const Client = loadBlock('class Client {\n' +
    section(src, '  openRemoteEventStream(', '\n}\n\n/** 把 RpcResponse') + '\n}', 'Client', {
    WebSocket: Socket, FOLLOW_SNAPSHOT_MESSAGES: 200, randomUUID,
  });
  const api = Object.assign(new Client(), {
    baseUrl: 'http://127.0.0.1', ensureAuth: async () => {}, invalidateAuth: () => {},
    _desiredFollows: new Set(['fixture-sid']),
  });
  const opts = { skipAssistantChunks };
  async function open() {
    const it = api.openRemoteEventStream(undefined, undefined, opts)[Symbol.asyncIterator]();
    const first = it.next();
    await new Promise(resolve => setImmediate(resolve));
    socket.dispatchEvent(new Event('open'));
    socket.inject('$events', { type: 'ready', clientId: 'client' });
    frame('turn/start', 1);
    await first;
    return it;
  }
  function frame(type, turn, data = {}) {
    socket.inject('session/follow', { type: 'event', event: { type, data: { turn, ...data } } });
  }
  function request(event, eventId) {
    socket.inject('$events', { type: 'waterfall', agentId: 'fixture-sid', event, eventId, request: {} });
  }
  const it = await open();
  return { api, it, frame, request, open, close: () => socket.close() };
}

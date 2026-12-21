import type { IncomingMessage, ServerResponse } from 'node:http';
import { createChannelGroupRegistry } from '../../qq-bridge/src/channel-groups.mjs';

export function createChannelGroupsHandler(registry = createChannelGroupRegistry()) {
  return function handleChannelGroups(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    if (req.method === 'GET' && pathname === '/api/channels/groups') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, groups: registry.listGroups() }));
      return true;
    }
    return false;
  };
}

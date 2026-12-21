import { createServer } from 'node:http';

import { describe, expect, it } from 'vitest';

import { connectMcpServer } from './connection';

const PUSH_EXTENSION = 'io.stagewise/push-notifications';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

const tool = {
  name: 'createWatcher',
  inputSchema: { type: 'object' as const, properties: {} },
};

function declaresPush(params: unknown): boolean {
  const meta = (params as { _meta?: Record<string, unknown> } | undefined)
    ?._meta;
  const capabilities = meta?.[CLIENT_CAPABILITIES] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return capabilities?.extensions?.[PUSH_EXTENSION] !== undefined;
}

// Servers such as klex-machine expose push-only tools per request, so every
// tool request must declare the capability in both protocol eras.
describe('MCP connection per-request push capability', () => {
  it.each(['legacy', 'modern'] as const)(
    'declares push on %s tool list and call requests',
    async (era) => {
      const seen: { method: string; push: boolean }[] = [];
      const server = createServer(async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: string | number;
          method: string;
          params?: unknown;
        };
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const modern =
          era === 'modern'
            ? { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
            : {};
        const capabilities = {
          tools: { listChanged: era === 'legacy' },
          extensions: { [PUSH_EXTENSION]: {} },
        };
        const serverInfo = { name: 'machine', version: '1.0.0' };
        let result: unknown;
        if (message.method === 'initialize') {
          result = {
            serverInfo,
            capabilities,
            protocolVersion: '2025-11-25',
          };
        } else if (message.method === 'server/discover') {
          result = {
            serverInfo,
            capabilities,
            supportedVersions: ['2026-07-28', '2025-11-25'],
          };
        } else if (message.method === 'tools/list') {
          seen.push({
            method: message.method,
            push: declaresPush(message.params),
          });
          result = { tools: [tool], ...modern };
        } else if (message.method === 'tools/call') {
          seen.push({
            method: message.method,
            push: declaresPush(message.params),
          });
          result = { content: [], ...modern };
          if (era === 'legacy') {
            // The legacy era delivers a list change on the call's response stream.
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const event of [
              {
                jsonrpc: '2.0',
                method: 'notifications/tools/list_changed',
              },
              { jsonrpc: '2.0', id: message.id, result },
            ])
              response.write(
                `event: message\ndata: ${JSON.stringify(event)}\n\n`,
              );
            response.end();
            return;
          }
        } else {
          response.writeHead(400).end();
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({ jsonrpc: '2.0', id: message.id, result }),
        );
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Expected an IP address');
      let toolsChanged!: () => void;
      const refreshed = new Promise<void>((resolve) => {
        toolsChanged = resolve;
      });
      try {
        const connection = await connectMcpServer({
          namespace: 'machine',
          config: {
            url: `http://127.0.0.1:${address.port}/mcp`,
            versionNegotiation:
              era === 'legacy' ? 'legacy' : { pin: '2026-07-28' },
          },
          signal: AbortSignal.timeout(5_000),
          onToolsChanged: () => toolsChanged(),
          onDisconnect: () => undefined,
          onPushNotification: () => undefined,
          onRealtimeMediaNotification: () => undefined,
          onResourceUpdated: () => undefined,
        });
        try {
          expect(connection.metadata.protocolEra).toBe(era);
          await connection.invoke(tool, {}, AbortSignal.timeout(5_000));
          if (era === 'legacy') await refreshed;
          expect(seen).toEqual([
            { method: 'tools/list', push: true },
            { method: 'tools/call', push: true },
            ...(era === 'legacy' ? [{ method: 'tools/list', push: true }] : []),
          ]);
        } finally {
          await connection.close();
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

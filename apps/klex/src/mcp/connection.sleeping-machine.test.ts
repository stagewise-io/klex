import { createServer } from 'node:http';

import { expect, it } from 'vitest';

import { connectMcpServer } from './connection';

// Cloud's mcp-proxy answers `server/discover` for a sleeping machine with 503
// and serves the cached legacy handshake instead.
it('falls back to the legacy handshake when server/discover gets 503', async () => {
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number;
      method: string;
    };
    methods.push(message.method);
    if (message.method === 'server/discover') {
      response.writeHead(503).end('machine is sleeping');
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-11-25',
            serverInfo: { name: 'machine', version: '1.0.0' },
            capabilities: { tools: {} },
          }
        : message.method === 'tools/list'
          ? { tools: [] }
          : undefined;
    if (!result) {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  try {
    const connection = await connectMcpServer({
      namespace: 'machine',
      config: { url: `http://127.0.0.1:${address.port}/machines/m/mcp` },
      signal: AbortSignal.timeout(5_000),
      onToolsChanged: () => undefined,
      onDisconnect: () => undefined,
      onPushNotification: () => undefined,
      onRealtimeMediaNotification: () => undefined,
      onResourceUpdated: () => undefined,
    });
    try {
      expect(connection.metadata.protocolEra).toBe('legacy');
      expect(connection.skills).toBeUndefined();
      expect(methods.slice(0, 2)).toEqual(['server/discover', 'initialize']);
    } finally {
      await connection.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

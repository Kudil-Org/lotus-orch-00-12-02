// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { OrchRouter } from './http/router.js';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createOrchHttpServer(router: OrchRouter): Server {
  return createServer(async (req, res) => {
    const origin = req.headers.origin ?? '*';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, idempotency-key',
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const query: Record<string, string | undefined> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }

    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headers[k] = Array.isArray(v) ? v[0] : v;
    }

    const rawBody = await readBody(req);
    const result = await router.handle({
      method: req.method ?? 'GET',
      path: url.pathname,
      query,
      headers,
      rawBody,
    });

    res.writeHead(result.status, {
      ...result.headers,
      'access-control-allow-origin': origin,
    });
    res.end(result.body);
  });
}

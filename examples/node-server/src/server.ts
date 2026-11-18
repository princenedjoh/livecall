import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEVICE_ID_HEADER, type SignalMessage } from '@princenedjoh/livecall-core';
import {
  CallService,
  MemoryCallStore,
  MemoryDeviceRegistry,
  createCallsHandler,
  createTokenIssuer,
  type Actor,
  type Notifier,
} from '@princenedjoh/livecall-server';
import { WebSocketServer, type WebSocket } from 'ws';

export interface ExampleServerOptions {
  port?: number;
  livekit: { url: string; apiKey: string; apiSecret: string };
  /**
   * DEMO ONLY: the bearer token IS the user id. Replace with real authentication
   * (verify a session cookie / JWT and return that user's id, or null).
   */
  authenticate?(token: string): string | null;
  ringTimeoutMs?: number;
}

export interface RunningServer {
  server: Server;
  port: number;
  service: CallService;
  /** Severs every WebSocket without closing the server (a deploy, or a proxy idle timeout). */
  dropConnections(): void;
  close(): Promise<void>;
}

const bearer = (header: string | null | undefined) =>
  header?.startsWith('Bearer ') ? header.slice(7) : null;

export async function startServer(options: ExampleServerOptions): Promise<RunningServer> {
  const authenticateToken = options.authenticate ?? ((t: string) => t || null);

  // ---- realtime channel: one WebSocket per device ----
  const sockets = new Map<string, Set<WebSocket>>();
  const key = (user: string, device: string) => `${user}|${device}`;

  const notifier: Notifier = {
    async notify(userId, message, target) {
      for (const [k, set] of sockets) {
        const [user, device] = k.split('|') as [string, string];
        if (user !== userId) continue;
        if (target?.onlyDeviceId && device !== target.onlyDeviceId) continue;
        if (target?.excludeDeviceId && device === target.excludeDeviceId) continue;
        for (const ws of set) if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
      }
    },
  };

  const service = new CallService({
    store: new MemoryCallStore(),
    notifier,
    ringTimeoutMs: options.ringTimeoutMs,
    resolveParty: async (id) => ({ id, name: id }),
    onError: (e) => console.error('[livecall]', e),
  });

  // ---- HTTP: the call routes ----
  const handle = createCallsHandler({
    service,
    devices: new MemoryDeviceRegistry(),
    tokens: createTokenIssuer(options.livekit),
    authenticate: (req): Actor | null => {
      const userId = authenticateToken(bearer(req.headers.get('authorization')) ?? '');
      const deviceId = req.headers.get(DEVICE_ID_HEADER);
      return userId && deviceId ? { userId, deviceId } : null;
    },
    onError: (e) => console.error('[livecall]', e),
  });

  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`;
      const response = await handle(
        new Request(url, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: body.length > 0 ? new Uint8Array(body) : undefined,
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (e) {
      console.error('[livecall]', e);
      res.writeHead(500).end();
    }
  });

  // ---- WebSocket: /events?token=...&deviceId=... ----
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const userId = url.pathname === '/events' ? authenticateToken(url.searchParams.get('token') ?? '') : null;
    const deviceId = url.searchParams.get('deviceId');
    if (!userId || !deviceId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const k = key(userId, deviceId);
      if (!sockets.has(k)) sockets.set(k, new Set());
      sockets.get(k)!.add(ws);
      ws.on('close', () => sockets.get(k)?.delete(ws));
      ws.on('error', () => ws.close());
      // A device that connects late (woken by a push) must still learn about calls that are ringing.
      service
        .pendingInvites(userId)
        .then((invites: SignalMessage[]) => invites.forEach((m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m))))
        .catch((e) => console.error('[livecall]', e));
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    server,
    port,
    service,
    dropConnections() {
      for (const set of sockets.values()) for (const ws of set) ws.terminate();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const set of sockets.values()) for (const ws of set) ws.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

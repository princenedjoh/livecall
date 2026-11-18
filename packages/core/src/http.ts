import { CallError, errorMessage } from './errors';
import type { InviteParams, SignalingAdapter, SignalMessage } from './signaling';
import type { TransportConnectInfo } from './transport';

/** Header carrying a stable per-install id, so the server can tell a user's phone from their laptop. */
export const DEVICE_ID_HEADER = 'x-livecall-device-id';

export type HttpHeaders = Record<string, string>;

export interface HttpClientOptions {
  /** Where the server handler is mounted, e.g. `https://api.example.com/calls`. */
  baseUrl: string;
  /** Auth headers (Bearer token...). Called for every request so tokens can refresh. */
  getHeaders?(): HttpHeaders | Promise<HttpHeaders>;
  /** Stable id for this install/browser. Persist it (localStorage / AsyncStorage). */
  deviceId?: string;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
}

export interface HttpSignalingOptions extends HttpClientOptions {
  /**
   * Starts listening for messages the server pushes to this device and returns a stop function.
   * Use `websocketEvents()` or wire your own (SSE, Pusher, Ably, Firebase...).
   */
  events(onMessage: (message: SignalMessage) => void): () => void;
  /** Extra attempts for requests that failed to reach the server. Default 2. */
  retries?: number;
  /** Test seam. */
  sleep?(ms: number): Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function makeRequester(o: HttpClientOptions) {
  const base = o.baseUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const timeoutMs = o.timeoutMs ?? 10_000;

  return async function request(path: string, body?: unknown): Promise<any> {
    const headers: HttpHeaders = {
      'content-type': 'application/json',
      ...(o.deviceId ? { [DEVICE_ID_HEADER]: o.deviceId } : {}),
      ...(await o.getHeaders?.()),
    };
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: ctrl?.signal,
      });
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        // non-JSON error pages (proxies) are handled below
      }
      if (!res.ok) {
        throw new HttpStatusError(res.status, data?.message ?? data?.error ?? `HTTP ${res.status}`);
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/** Signaling over the server handler's HTTP routes, with events delivered by `options.events`. */
export function createHttpSignaling(options: HttpSignalingOptions): SignalingAdapter {
  const request = makeRequester(options);
  const retries = options.retries ?? 2;
  const sleep = options.sleep ?? defaultSleep;

  /** Retries only when the request never got an answer (network error / timeout), never on a 4xx/5xx. */
  async function send(path: string, body?: unknown): Promise<{ data: any; attempts: number }> {
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        return { data: await request(path, body), attempts: attempt };
      } catch (e) {
        if (e instanceof HttpStatusError || attempt > retries) throw e;
        await sleep(250 * 2 ** (attempt - 1));
      }
    }
  }

  const wrap = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      throw new CallError('signaling-failed', `${label}: ${errorMessage(e)}`, e);
    }
  };

  const id = (callId: string) => encodeURIComponent(callId);

  return {
    invite: (p: InviteParams) =>
      wrap('invite', async () => {
        try {
          await send('/invite', { to: p.to.id, media: p.media, callId: p.callId });
        } catch (e) {
          // If an earlier attempt reached the server but its reply was lost, the retry sees our own
          // callId already in use. That means the invite succeeded.
          if (e instanceof HttpStatusError && e.status === 409 && /already in use/.test(e.message)) {
            return;
          }
          throw e;
        }
      }),
    accept: (callId) => wrap('accept', () => send(`/${id(callId)}/accept`)),
    decline: (callId, reason) => wrap('decline', () => send(`/${id(callId)}/decline`, { reason })),
    cancel: (callId) => wrap('cancel', () => send(`/${id(callId)}/cancel`)),
    hangup: (callId) => wrap('hangup', () => send(`/${id(callId)}/hangup`)),
    subscribe: (handler) => options.events(handler),
  };
}

/** Builds the `getCredentials` function for `<CallProvider>` from the server's token route. */
export function createTokenFetcher(
  options: HttpClientOptions,
): (info: TransportConnectInfo) => Promise<{ url: string; token: string }> {
  const request = makeRequester(options);
  return async (info) => {
    const data = await request(`/${encodeURIComponent(info.callId)}/token`);
    if (!data?.url || !data?.token) throw new Error('Token response is missing url or token');
    return { url: data.url, token: data.token };
  };
}

// ---------------------------------------------------------------------------
// WebSocket event stream
// ---------------------------------------------------------------------------

export interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(): void;
}

export interface WebSocketEventsOptions {
  /** Resolve the URL each time (so an auth token in the query string can be fresh). */
  url: string | (() => string | Promise<string>);
  /** Default: the global WebSocket (browsers and React Native). */
  createSocket?(url: string): WebSocketLike;
  /** First retry delay; doubles up to `maxBackoffMs`, with jitter. Default 500ms. */
  initialBackoffMs?: number;
  /** Default 15s. */
  maxBackoffMs?: number;
  onStatus?(status: 'connecting' | 'open' | 'closed'): void;
  /** Called for a frame that was dropped because it was not a valid signal. */
  onInvalid?(data: unknown): void;
  random?(): number;
}

const SIGNAL_TYPES = new Set(['invite', 'accepted', 'declined', 'busy', 'cancelled', 'hangup', 'answered-elsewhere']);

/** Accepts only well-formed messages; anything else from the wire is dropped. */
export function parseSignalMessage(raw: unknown): SignalMessage | null {
  let v: any = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object' || !SIGNAL_TYPES.has(v.type) || typeof v.callId !== 'string' || !v.callId) {
    return null;
  }
  if (v.type === 'invite') {
    if (!v.from || typeof v.from.id !== 'string' || !v.from.id) return null;
    if (v.media !== 'audio' && v.media !== 'video') return null;
    if (v.expiresAt !== undefined && typeof v.expiresAt !== 'number') return null;
  }
  return v as SignalMessage;
}

/**
 * A reconnecting WebSocket event source for `createHttpSignaling({ events })`.
 * Each message must be a JSON `SignalMessage`.
 */
export function websocketEvents(options: WebSocketEventsOptions) {
  const initial = options.initialBackoffMs ?? 500;
  const max = options.maxBackoffMs ?? 15_000;
  const random = options.random ?? Math.random;
  const create =
    options.createSocket ??
    ((url: string) => new (globalThis as any).WebSocket(url) as WebSocketLike);

  return function events(onMessage: (m: SignalMessage) => void): () => void {
    let stopped = false;
    let socket: WebSocketLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;

    const scheduleReconnect = () => {
      if (stopped || timer) return;
      const delay = Math.min(max, initial * 2 ** failures) * (0.5 + random() / 2);
      failures++;
      timer = setTimeout(() => {
        timer = null;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (stopped) return;
      options.onStatus?.('connecting');
      let ws: WebSocketLike;
      try {
        const url = typeof options.url === 'function' ? await options.url() : options.url;
        if (stopped) return;
        ws = create(url);
      } catch {
        options.onStatus?.('closed');
        scheduleReconnect();
        return;
      }
      socket = ws;
      ws.onopen = () => {
        failures = 0;
        options.onStatus?.('open');
      };
      ws.onmessage = (ev) => {
        const m = parseSignalMessage(ev.data);
        if (m) onMessage(m);
        else options.onInvalid?.(ev.data);
      };
      const lost = () => {
        if (socket !== ws) return; // a newer socket already replaced this one
        socket = null;
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close(); // an 'error' may arrive without a 'close'
        } catch {
          // already closed
        }
        options.onStatus?.('closed');
        scheduleReconnect();
      };
      ws.onclose = lost;
      ws.onerror = lost;
    };

    void connect();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const ws = socket;
      socket = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close();
        } catch {
          // already closed
        }
      }
    };
  };
}

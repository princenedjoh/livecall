import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CallError,
  DEVICE_ID_HEADER,
  createHttpSignaling,
  createTokenFetcher,
  parseSignalMessage,
  websocketEvents,
  type SignalMessage,
  type WebSocketLike,
} from '../src';

const ok = (body: unknown = { ok: true }) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const fail = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('createHttpSignaling', () => {
  let fetchMock: ReturnType<typeof vi.fn<(url: string, init: any) => Promise<Response>>>;
  const sleep = vi.fn(async (_ms: number) => undefined);
  const make = (over: Record<string, unknown> = {}) =>
    createHttpSignaling({
      baseUrl: 'https://api.test/calls/',
      deviceId: 'dev-1',
      getHeaders: async () => ({ authorization: 'Bearer t0k' }),
      fetch: fetchMock as unknown as typeof fetch,
      events: () => () => undefined,
      sleep,
      ...over,
    });

  beforeEach(() => {
    fetchMock = vi.fn(async (_url: string, _init: any) => ok());
    sleep.mockClear();
  });

  it('posts each action to its route with auth and device headers', async () => {
    const s = make();
    await s.invite({ callId: 'c1', to: { id: 'bob' }, media: 'video', expiresAt: 1 });
    await s.accept('c1');
    await s.decline('c1', 'busy');
    await s.cancel('c1');
    await s.hangup('c1');
    const urls = fetchMock.mock.calls.map((c) => [c[0], JSON.parse(c[1].body)]);
    expect(urls).toEqual([
      ['https://api.test/calls/invite', { to: 'bob', media: 'video', callId: 'c1' }],
      ['https://api.test/calls/c1/accept', {}],
      ['https://api.test/calls/c1/decline', { reason: 'busy' }],
      ['https://api.test/calls/c1/cancel', {}],
      ['https://api.test/calls/c1/hangup', {}],
    ]);
    const headers = fetchMock.mock.calls[0]![1].headers;
    expect(headers).toMatchObject({ authorization: 'Bearer t0k', [DEVICE_ID_HEADER]: 'dev-1' });
  });

  it('url-encodes call ids', async () => {
    await make().accept('a/b c');
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.test/calls/a%2Fb%20c/accept');
  });

  it('asks for fresh headers on every request', async () => {
    let n = 0;
    const s = make({ getHeaders: async () => ({ authorization: `Bearer ${++n}` }) });
    await s.accept('c1');
    await s.accept('c1');
    expect(fetchMock.mock.calls.map((c) => c[1].headers.authorization)).toEqual(['Bearer 1', 'Bearer 2']);
  });

  it('retries network failures with backoff, then succeeds', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed')).mockRejectedValueOnce(new TypeError('x'));
    await make().hangup('c1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([250, 500]);
  });

  it('gives up after the retries and reports signaling-failed', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await expect(make({ retries: 1 }).hangup('c1')).rejects.toMatchObject({ code: 'signaling-failed' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry when the server answered with an error', async () => {
    fetchMock.mockResolvedValue(fail(403, { error: 'forbidden', message: 'Only the callee can accept' }));
    const err = await make().accept('c1').catch((e) => e);
    expect(err).toBeInstanceOf(CallError);
    expect(err.message).toContain('Only the callee can accept');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('survives a non-JSON error page from a proxy', async () => {
    fetchMock.mockResolvedValue(new Response('<html>Bad gateway</html>', { status: 502 }));
    await expect(make().accept('c1')).rejects.toMatchObject({ message: expect.stringContaining('HTTP 502') });
  });

  it('treats "callId already in use" after a retried invite as success', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('reply lost'))
      .mockResolvedValueOnce(fail(409, { error: 'conflict', message: 'That callId is already in use' }));
    await expect(make().invite({ callId: 'c1', to: { id: 'b' }, media: 'audio', expiresAt: 1 })).resolves.toBeUndefined();
  });

  it('but other conflicts (e.g. already in a call) still fail the invite', async () => {
    fetchMock.mockResolvedValue(fail(409, { error: 'conflict', message: 'You are already in a call' }));
    await expect(make().invite({ callId: 'c1', to: { id: 'b' }, media: 'audio', expiresAt: 1 })).rejects.toMatchObject({
      code: 'signaling-failed',
    });
  });

  it('times out a hung request', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(
        (_u: string, init: RequestInit) =>
          new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))),
      );
      const p = make({ timeoutMs: 1000, retries: 0 }).hangup('c1');
      const assertion = expect(p).rejects.toMatchObject({ code: 'signaling-failed' });
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('subscribe delegates to the event source and returns its unsubscribe', () => {
    const stop = vi.fn();
    const events = vi.fn(() => stop);
    const s = make({ events });
    const handler = vi.fn();
    const off = s.subscribe(handler);
    expect(events).toHaveBeenCalledWith(handler);
    off();
    expect(stop).toHaveBeenCalled();
  });
});

describe('createTokenFetcher', () => {
  it('returns url and token for the call', async () => {
    const fetchMock = vi.fn(async (_url: string) => ok({ url: 'wss://lk', token: 'jwt' }));
    const get = createTokenFetcher({ baseUrl: 'https://api.test/calls', deviceId: 'd', fetch: fetchMock as never });
    const creds = await get({ callId: 'c1', media: 'audio', direction: 'incoming', peer: { id: 'x' } });
    expect(creds).toEqual({ url: 'wss://lk', token: 'jwt' });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.test/calls/c1/token');
  });

  it('rejects when the response is incomplete or the server refuses', async () => {
    const info = { callId: 'c1', media: 'audio', direction: 'incoming', peer: { id: 'x' } } as const;
    const bad = createTokenFetcher({ baseUrl: 'https://a', fetch: (async () => ok({ url: 'x' })) as never });
    await expect(bad(info)).rejects.toThrow(/missing/);
    const denied = createTokenFetcher({ baseUrl: 'https://a', fetch: (async () => fail(403, { message: 'Not your call' })) as never });
    await expect(denied(info)).rejects.toThrow('Not your call');
  });
});

describe('parseSignalMessage', () => {
  it('accepts every valid message shape, as object or JSON string', () => {
    const msgs: SignalMessage[] = [
      { type: 'invite', callId: 'c', from: { id: 'a' }, media: 'audio', expiresAt: 5 },
      { type: 'accepted', callId: 'c' },
      { type: 'declined', callId: 'c' },
      { type: 'busy', callId: 'c' },
      { type: 'cancelled', callId: 'c' },
      { type: 'hangup', callId: 'c' },
      { type: 'answered-elsewhere', callId: 'c' },
    ];
    for (const m of msgs) {
      expect(parseSignalMessage(m)).toEqual(m);
      expect(parseSignalMessage(JSON.stringify(m))).toEqual(m);
    }
  });

  it('rejects anything malformed', () => {
    for (const bad of [
      null,
      undefined,
      42,
      'not json',
      '{"type":"invite"}',
      {},
      { type: 'nope', callId: 'c' },
      { type: 'hangup' },
      { type: 'hangup', callId: '' },
      { type: 'hangup', callId: 5 },
      { type: 'invite', callId: 'c', media: 'audio' },
      { type: 'invite', callId: 'c', from: { id: '' }, media: 'audio' },
      { type: 'invite', callId: 'c', from: { id: 'a' }, media: 'screen' },
      { type: 'invite', callId: 'c', from: { id: 'a' }, media: 'audio', expiresAt: 'soon' },
    ]) {
      expect(parseSignalMessage(bad)).toBeNull();
    }
  });
});

class FakeSocket implements WebSocketLike {
  static all: FakeSocket[] = [];
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.({});
  }
  receive(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
  drop() {
    this.onclose?.({});
  }
}

describe('websocketEvents', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
  });
  afterEach(() => vi.useRealTimers());

  const make = (extra = {}) =>
    websocketEvents({ url: 'wss://x/events', createSocket: (u) => new FakeSocket(u), random: () => 1, ...extra });
  const last = () => FakeSocket.all[FakeSocket.all.length - 1]!;

  it('delivers valid messages and drops (and reports) garbage', async () => {
    const onInvalid = vi.fn();
    const got: SignalMessage[] = [];
    make({ onInvalid })((m) => got.push(m));
    await vi.advanceTimersByTimeAsync(0);
    last().open();
    last().receive({ type: 'hangup', callId: 'c1' });
    last().receive('garbage');
    last().receive({ type: 'invite', callId: 'c2' });
    expect(got).toEqual([{ type: 'hangup', callId: 'c1' }]);
    expect(onInvalid).toHaveBeenCalledTimes(2);
  });

  it('reconnects after a drop with exponential backoff, and resets after success', async () => {
    const status: string[] = [];
    make({ onStatus: (s: string) => status.push(s) })(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(1);

    last().drop(); // never opened: backoff 500
    await vi.advanceTimersByTimeAsync(499);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(2);

    last().drop(); // second failure: 1000
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(3);

    last().open(); // success resets the backoff
    last().drop();
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.all).toHaveLength(4);
    expect(status).toContain('open');
  });

  it('caps the backoff', async () => {
    make({ maxBackoffMs: 2000 })(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 8; i++) {
      last().drop();
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(FakeSocket.all).toHaveLength(9);
  });

  it('an error without a close still reconnects, and the dead socket is closed', async () => {
    make()(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const first = last();
    first.onerror?.({});
    expect(first.closed).toBe(true);
    first.onclose?.({}); // a late close from the same socket must not double-schedule
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stopping closes the socket, cancels reconnects, and ignores late events', async () => {
    const got: SignalMessage[] = [];
    const stop = make()((m) => got.push(m));
    await vi.advanceTimersByTimeAsync(0);
    const s = last();
    stop();
    expect(s.closed).toBe(true);
    s.receive({ type: 'hangup', callId: 'c' });
    s.drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(got).toEqual([]);
  });

  it('stopping while a reconnect is pending cancels it', async () => {
    const stop = make()(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    last().drop();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('resolves the url fresh for every connection (rotating auth tokens)', async () => {
    let n = 0;
    make({ url: async () => `wss://x/events?token=${++n}` })(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    last().drop();
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.all.map((s) => s.url)).toEqual(['wss://x/events?token=1', 'wss://x/events?token=2']);
  });

  it('keeps retrying when resolving the url or creating the socket throws', async () => {
    let attempts = 0;
    make({
      url: async () => {
        if (++attempts < 3) throw new Error('token endpoint down');
        return 'wss://x';
      },
    })(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

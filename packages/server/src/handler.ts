import type { CallMedia } from '@princenedjoh/livecall-core';
import {
  CallServiceError,
  HTTP_STATUS,
  type Actor,
  type CallService,
} from './service';
import type { DeviceRegistry } from './push';
import type { TokenIssuer } from './token';

export interface CallsHandlerOptions {
  service: CallService;
  tokens: TokenIssuer;
  /**
   * Work out who is calling. Return null for unauthenticated requests (-> 401).
   * `deviceId` must be stable per install/browser (the client sends it; you validate it).
   */
  authenticate(request: Request): Promise<Actor | null> | Actor | null;
  /** Display name for the LiveKit participant. */
  displayName?(userId: string): Promise<string | undefined> | string | undefined;
  /** Enables `POST {base}/devices/register` and `/devices/unregister` for push tokens. */
  devices?: DeviceRegistry;
  /** Where the routes are mounted. Default `/calls`. */
  basePath?: string;
  onError?(error: unknown): void;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const MAX_BODY_BYTES = 8 * 1024;

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new CallServiceError('bad-request', 'Request body too large');
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new CallServiceError('bad-request', 'Body must be a JSON object');
}

/**
 * A Fetch-API handler (`Request -> Response`), so it drops into Next.js route handlers,
 * Hono, Cloudflare Workers, Deno, Bun, or Express via an adapter.
 *
 *   POST {base}/invite        { to, media, callId? }
 *   POST {base}/:id/accept
 *   POST {base}/:id/decline
 *   POST {base}/:id/cancel
 *   POST {base}/:id/hangup
 *   POST {base}/:id/token     -> { url, token }
 *   POST {base}/devices/register    { platform, voipToken?, fcmToken? }   (when `devices` is set)
 *   POST {base}/devices/unregister
 */
export function createCallsHandler(options: CallsHandlerOptions): (request: Request) => Promise<Response> {
  const base = (options.basePath ?? '/calls').replace(/\/+$/, '');
  const { service, tokens } = options;

  return async function handle(request) {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '');
      if (path !== base && !path.startsWith(`${base}/`)) return json({ error: 'not-found' }, 404);
      const parts = path.slice(base.length).split('/').filter(Boolean).map(decodeURIComponent);

      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'method-not-allowed' }), {
          status: 405,
          headers: { allow: 'POST', 'content-type': 'application/json' },
        });
      }

      const actor = await options.authenticate(request);
      if (!actor?.userId || !actor.deviceId) return json({ error: 'unauthorized' }, 401);

      if (parts.length === 1 && parts[0] === 'invite') {
        const body = await readJson(request);
        const result = await service.invite(actor, {
          to: String(body.to ?? ''),
          media: body.media as CallMedia,
          callId: body.callId === undefined ? undefined : String(body.callId),
        });
        return json(result);
      }

      if (parts.length === 2 && parts[0] === 'devices' && options.devices) {
        const body = await readJson(request);
        if (parts[1] === 'register') {
          const platform = body.platform;
          if (platform !== 'ios' && platform !== 'android' && platform !== 'web') {
            throw new CallServiceError('bad-request', '`platform` must be "ios", "android" or "web"');
          }
          const token = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 4096 ? v : undefined);
          await options.devices.register({
            userId: actor.userId,
            deviceId: actor.deviceId,
            platform,
            voipToken: token(body.voipToken),
            fcmToken: token(body.fcmToken),
          });
          return json({ ok: true });
        }
        if (parts[1] === 'unregister') {
          await options.devices.unregister(actor.userId, actor.deviceId);
          return json({ ok: true });
        }
      }

      if (parts.length === 2) {
        const [callId, action] = parts as [string, string];
        switch (action) {
          case 'accept':
            await service.accept(actor, callId);
            return json({ ok: true });
          case 'decline': {
            const body = await readJson(request);
            await service.decline(actor, callId, body.reason === 'busy' ? 'busy' : 'declined');
            return json({ ok: true });
          }
          case 'cancel':
            await service.cancel(actor, callId);
            return json({ ok: true });
          case 'hangup':
            await service.hangup(actor, callId);
            return json({ ok: true });
          case 'token': {
            const call = await service.authorizeJoin(actor, callId);
            const name = await options.displayName?.(actor.userId);
            const issued = await tokens.issue({
              callId,
              identity: actor.userId,
              name,
              media: call.media,
            });
            return json({ url: issued.url, token: issued.token });
          }
        }
      }
      return json({ error: 'not-found' }, 404);
    } catch (e) {
      if (e instanceof CallServiceError) return json({ error: e.code, message: e.message }, HTTP_STATUS[e.code]);
      options.onError?.(e);
      return json({ error: 'internal' }, 500);
    }
  };
}

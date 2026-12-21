import type { ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import path from 'node:path';
import { createLiveSessionStore, type LiveSessionStore } from '../../live/store.ts';
import {
  type LiveDeckSession,
  type LiveSessionEvent,
  type LiveSessionSnapshot,
  LIVE_SESSION_STATUSES,
  LIVE_SESSION_EVENT,
} from '../../live/types.ts';
import { isLoopbackRequest, validateMutationRequest } from '../../http/request-guard.ts';
import { SLIDE_ID_RE } from '../../editing/slide-ops.ts';
import { type ApiContext, BodyTooLargeError, json, readBody } from './context.ts';

const BODY_LIMIT = 64 * 1024;
const SESSION_ID_RE = /^live-[a-f0-9]{24}$/;


type LiveSessionPatch = Partial<Pick<
  LiveDeckSession,
  'title' | 'topic' | 'themeId' | 'status' | 'activeSlideId' | 'aiPaused' | 'listening' | 'frozenSlides'
>>;

function parsePatch(raw: unknown): LiveSessionPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if ('title' in body) {
    if (typeof body.title !== 'string') return null;
    patch.title = body.title;
  }
  if ('topic' in body) {
    if (body.topic !== null && typeof body.topic !== 'string') return null;
    patch.topic = body.topic;
  }
  if ('themeId' in body) {
    if (body.themeId !== null && typeof body.themeId !== 'string') return null;
    patch.themeId = body.themeId;
  }
  if ('status' in body) {
    if (typeof body.status !== 'string' || !(LIVE_SESSION_STATUSES as readonly string[]).includes(body.status)) return null;
    patch.status = body.status;
  }
  if ('activeSlideId' in body) {
    if (body.activeSlideId !== null && (typeof body.activeSlideId !== 'string' || !SLIDE_ID_RE.test(body.activeSlideId))) return null;
    patch.activeSlideId = body.activeSlideId;
  }
  if ('aiPaused' in body) {
    if (typeof body.aiPaused !== 'boolean') return null;
    patch.aiPaused = body.aiPaused;
  }
  if ('listening' in body) {
    if (typeof body.listening !== 'boolean') return null;
    patch.listening = body.listening;
  }
  if ('frozenSlides' in body) {
    if (!body.frozenSlides || typeof body.frozenSlides !== 'object' || Array.isArray(body.frozenSlides)) return null;
    const frozen: Record<string, boolean> = {};
    for (const [slideId, value] of Object.entries(body.frozenSlides as Record<string, unknown>)) {
      if (!SLIDE_ID_RE.test(slideId) || typeof value !== 'boolean') return null;
      frozen[slideId] = value;
    }
    patch.frozenSlides = frozen;
  }
  if (Object.keys(patch).length === 0) return null;
  return patch as LiveSessionPatch;
}

export type LiveSessionTransport = { close: () => Promise<void>; publishAgentEvent: (event: unknown) => void };

export function registerLiveSessionRoutes(server: ViteDevServer, ctx: ApiContext): LiveSessionTransport {
  const store: LiveSessionStore = createLiveSessionStore({
    file: path.join(ctx.userCwd, 'node_modules', '.open-slide', 'live-sessions.json'),
  });
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: BODY_LIMIT });
  const sockets = new Set<WebSocket>();
  const sseClients = new Set<ServerResponse>();
  const broadcast = (event: LiveSessionEvent & { rev: number }) => {
    const frame = JSON.stringify({ type: 'session.event', event: LIVE_SESSION_EVENT, data: event });
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(frame);
  };
  store.subscribe((event) => broadcast(event));
  const publishAgentEvent = (event: unknown) => {
    const payload = JSON.stringify({ type: 'agent.event', data: event });
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    for (const client of sseClients) client.write('event: open-slide:live-ai\ndata: ' + payload + '\n\n');
  };

  // Dedicated RFC 6455 endpoint, separate from Vite's HMR socket.
  const onUpgrade = (req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname !== '/__live/ws') return;
    const originGuard = validateMutationRequest(req);
    if (!isLoopbackRequest(req) || !originGuard.ok) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    websocketServer.handleUpgrade(req, socket, head, (client) => websocketServer.emit('connection', client, req));
  };
  server.httpServer?.on('upgrade', onUpgrade);
  websocketServer.on('connection', (client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (message.type === 'session.list') { client.send(JSON.stringify({ type: 'session.snapshot', sessions: store.list(), rev: store.rev() })); return; }
        if (message.type === 'session.get' && typeof message.sessionId === 'string') {
          const session = store.get(message.sessionId);
          client.send(JSON.stringify(session ? { type: 'session.snapshot', session, rev: store.rev() } : { type: 'session.error', requestId: message.requestId ?? null, code: 'not_found', sessionId: message.sessionId }));
          return;
        }
        if (message.type === 'session.update' && typeof message.sessionId === 'string') {
          const patch = parsePatch(message.patch);
          if (!patch) { client.send(JSON.stringify({ type: 'session.error', requestId: message.requestId ?? null, code: 'invalid_patch' })); return; }
          if (!store.get(message.sessionId)) { client.send(JSON.stringify({ type: 'session.error', code: 'not_found', sessionId: message.sessionId })); return; }
          const updated = store.update(message.sessionId, patch);
          client.send(JSON.stringify({ type: 'session.updated', requestId: message.requestId ?? null, session: updated, rev: store.rev() }));
        }
      } catch { client.send(JSON.stringify({ type: 'session.error', requestId: null, code: 'invalid_message' })); }
    });
  });
  let closed: Promise<void> | null = null;
  const close = () => {
    closed ??= (async () => {
      server.httpServer?.off('upgrade', onUpgrade);
      for (const client of sockets) client.close(1001, 'server shutting down');
      for (const client of sseClients) client.end();
      sseClients.clear();
      await new Promise<void>((resolve) => websocketServer.close(() => resolve()));
      await store.close();
    })();
    return closed;
  };
  const assertOpen = () => {
    if (closed) throw new Error('the dev server is shutting down');
  };

  server.middlewares.use('/__live', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const method = req.method ?? 'GET';
    const segments = url.pathname.split('/').filter(Boolean);
    if (!isLoopbackRequest(req)) return json(res, 404, { error: 'live sessions are local-only' });

    try {
      if (method === 'GET' && url.pathname === '/events') {
        const originGuard = validateMutationRequest(req);
        if (!originGuard.ok) return json(res, originGuard.status, { error: originGuard.error });
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': LiveCanvas AI event stream connected\n\n');
        sseClients.add(res);
        const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 20_000);
        res.on('close', () => { clearInterval(heartbeat); sseClients.delete(res); });
        return;
      }

      if (method === 'GET' && url.pathname === '/sessions') {
        res.setHeader('cache-control', 'no-store');
        return json(res, 200, { sessions: store.list(), rev: store.rev() });
      }

      if (method === 'POST' && url.pathname === '/sessions') {
        const guard = validateMutationRequest(req, { requireJsonBody: true });
        if (!guard.ok) return json(res, guard.status, { error: guard.error });
        const body = await readBody(req, BODY_LIMIT) as Record<string, unknown>;
        assertOpen();
        if (body.title !== undefined && typeof body.title !== 'string') return json(res, 400, { error: 'invalid title' });
        if (body.topic !== undefined && body.topic !== null && typeof body.topic !== 'string') return json(res, 400, { error: 'invalid topic' });
        if (body.themeId !== undefined && body.themeId !== null && typeof body.themeId !== 'string') return json(res, 400, { error: 'invalid themeId' });
        if (body.activeSlideId !== undefined && body.activeSlideId !== null && (typeof body.activeSlideId !== 'string' || !SLIDE_ID_RE.test(body.activeSlideId))) {
          return json(res, 400, { error: 'invalid activeSlideId' });
        }
        const session = store.create({
          title: body.title as string | undefined,
          topic: body.topic as string | null | undefined,
          themeId: body.themeId as string | null | undefined,
          activeSlideId: body.activeSlideId as string | null | undefined,
        });
        return json(res, 201, session);
      }

      if (segments[0] === 'sessions' && segments[1]) {
        const id = segments[1];
        if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: 'invalid session id' });
        const session = store.get(id);
        if (!session) return json(res, 404, { error: 'session not found' });

        if (method === 'GET' && segments.length === 2) {
          res.setHeader('cache-control', 'no-store');
          return json(res, 200, { ...session, rev: store.rev() } satisfies LiveSessionSnapshot<LiveDeckSession>);
        }
        if (method === 'PATCH' && segments.length === 2) {
          const guard = validateMutationRequest(req, { requireJsonBody: true });
          if (!guard.ok) return json(res, guard.status, { error: guard.error });
          const body = await readBody(req, BODY_LIMIT);
          assertOpen();
          const patch = parsePatch(body);
          if (!patch) return json(res, 400, { error: 'invalid or empty session update' });
          return json(res, 200, store.update(id, patch));
        }
        if (method === 'DELETE' && segments.length === 2) {
          const guard = validateMutationRequest(req);
          if (!guard.ok) return json(res, guard.status, { error: guard.error });
          assertOpen();
          store.remove(id);
          return json(res, 200, { ok: true });
        }
      }
      next();
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json(res, 413, { error: error.message });
      json(res, 500, { error: (error as Error).message ?? String(error) });
    }
  });

  return { close, publishAgentEvent };
}

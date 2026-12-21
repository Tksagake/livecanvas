import { randomUUID } from 'node:crypto';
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
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_AGENT_EVENT_HISTORY = 500;
const MAX_AGENT_EVENT_HISTORY_BYTES = 2 * 1024 * 1024;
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
    if (typeof body.title !== 'string' || body.title.length > 500) return null;
    patch.title = body.title;
  }
  if ('topic' in body) {
    if (body.topic !== null && (typeof body.topic !== 'string' || body.topic.length > 500)) return null;
    patch.topic = body.topic;
  }
  if ('themeId' in body) {
    if (body.themeId !== null && (typeof body.themeId !== 'string' || body.themeId.length > 120)) return null;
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
    const entries = Object.entries(body.frozenSlides as Record<string, unknown>);
    if (entries.length > 500) return null;
    const frozen: Record<string, boolean> = {};
    for (const [slideId, value] of entries) {
      if (!SLIDE_ID_RE.test(slideId) || typeof value !== 'boolean') return null;
      frozen[slideId] = value;
    }
    patch.frozenSlides = frozen;
  }
  if (Object.keys(patch).length === 0) return null;
  return patch as LiveSessionPatch;
}

function parseExpectedRevision(req: import('node:http').IncomingMessage): number | null | 'invalid' {
  const raw = req.headers['if-match'];
  if (raw === undefined) return null;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^"?\d+"?$/.test(value.trim())) return 'invalid';
  const revision = Number(value.replaceAll('"', '').trim());
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 'invalid';
}

export type LiveSessionTransport = { close: () => Promise<void>; publishAgentEvent: (event: unknown) => void };

export function registerLiveSessionRoutes(server: ViteDevServer, ctx: ApiContext): LiveSessionTransport {
  const store: LiveSessionStore = createLiveSessionStore({
    file: path.join(ctx.userCwd, 'node_modules', '.open-slide', 'live-sessions.json'),
  });
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: BODY_LIMIT });
  const sockets = new Set<WebSocket>();
  const sseClients = new Set<ServerResponse>();
  const agentEventHistory: Array<{ id: number; frame: string; bytes: number }> = [];
  let agentEventSequence = 0;
  const agentEventEpoch = randomUUID();
  let agentEventHistoryBytes = 0;

  const sendSocket = (client: WebSocket, payload: unknown) => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > MAX_BUFFERED_BYTES) {
      client.close(1013, 'client is not keeping up');
      return;
    }
    client.send(JSON.stringify(payload), (error) => {
      if (error) client.terminate();
    });
  };

  const broadcast = (event: LiveSessionEvent & { rev: number }) => {
    for (const client of sockets) sendSocket(client, {
      type: 'session.event',
      event: LIVE_SESSION_EVENT,
      data: event,
    });
  };
  store.subscribe(broadcast);

  const publishAgentEvent = (event: unknown) => {
    const id = ++agentEventSequence;
    const eventId = agentEventEpoch + ':' + id;
    const payload = { type: 'agent.event', id, eventId, data: event };
    const serialized = JSON.stringify(payload);
    const frame = 'id: ' + eventId + '\nevent: open-slide:live-ai\ndata: ' + serialized + '\n\n';
    const bytes = Buffer.byteLength(frame);
    agentEventHistory.push({ id, frame, bytes });
    agentEventHistoryBytes += bytes;
    while (agentEventHistory.length > MAX_AGENT_EVENT_HISTORY || agentEventHistoryBytes > MAX_AGENT_EVENT_HISTORY_BYTES) {
      const removed = agentEventHistory.shift();
      if (removed) agentEventHistoryBytes -= removed.bytes;
    }

    for (const client of sockets) sendSocket(client, payload);
    for (const client of sseClients) {
      if (client.destroyed || client.writableLength > MAX_BUFFERED_BYTES) {
        client.destroy();
        sseClients.delete(client);
        continue;
      }
      try {
        // A false return only means the writable buffer is full. Keep the
        // connection alive and let the bounded buffer check/heartbeat evict it
        // if the consumer remains slow.
        client.write(frame);
      } catch {
        client.destroy();
        sseClients.delete(client);
      }
    }
  };

  // Dedicated RFC 6455 endpoint, separate from Vite's HMR socket.
  const onUpgrade = (req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname !== '/__live/ws') return;
    const originGuard = validateMutationRequest(req);
    if (!isLoopbackRequest(req) || !originGuard.ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(req, socket, head, (client) => websocketServer.emit('connection', client, req));
  };
  server.httpServer?.on('upgrade', onUpgrade);

  websocketServer.on('connection', (client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => sockets.delete(client));
    client.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>;
        const requestId = typeof message.requestId === 'string' ? message.requestId : null;
        if (message.type === 'session.list') {
          sendSocket(client, { type: 'session.snapshot', requestId, sessions: store.list(), rev: store.rev() });
          return;
        }
        if (message.type === 'session.get') {
          if (typeof message.sessionId !== 'string' || !SESSION_ID_RE.test(message.sessionId)) {
            sendSocket(client, { type: 'session.error', requestId, code: 'invalid_session_id' });
            return;
          }
          const session = store.get(message.sessionId);
          sendSocket(client, session
            ? { type: 'session.snapshot', requestId, session, rev: store.rev() }
            : { type: 'session.error', requestId, code: 'not_found', sessionId: message.sessionId });
          return;
        }
        if (message.type === 'session.update') {
          if (typeof message.sessionId !== 'string' || !SESSION_ID_RE.test(message.sessionId)) {
            sendSocket(client, { type: 'session.error', requestId, code: 'invalid_session_id' });
            return;
          }
          const patch = parsePatch(message.patch);
          if (!patch) {
            sendSocket(client, { type: 'session.error', requestId, code: 'invalid_patch' });
            return;
          }
          const expectedRev = message.expectedRev;
          if (expectedRev !== undefined && (!Number.isSafeInteger(expectedRev) || expectedRev !== store.rev())) {
            sendSocket(client, { type: 'session.error', requestId, code: 'revision_conflict', rev: store.rev() });
            return;
          }
          if (!store.get(message.sessionId)) {
            sendSocket(client, { type: 'session.error', requestId, code: 'not_found', sessionId: message.sessionId });
            return;
          }
          const updated = store.update(message.sessionId, patch);
          sendSocket(client, { type: 'session.updated', requestId, session: updated, rev: store.rev() });
          return;
        }
        sendSocket(client, { type: 'session.error', requestId, code: 'unsupported_message' });
      } catch {
        sendSocket(client, { type: 'session.error', requestId: null, code: 'invalid_message' });
      }
    });
  });

  let closed: Promise<void> | null = null;
  const close = () => {
    closed ??= (async () => {
      server.httpServer?.off('upgrade', onUpgrade);
      for (const client of sseClients) client.end();
      sseClients.clear();
      const clients = [...sockets];
      for (const client of clients) client.close(1001, 'server shutting down');
      const closeServer = new Promise<void>((resolve) => websocketServer.close(() => resolve()));
      const forceClose = setTimeout(() => {
        for (const client of clients) if (client.readyState !== WebSocket.CLOSED) client.terminate();
      }, 1_000);
      forceClose.unref();
      await closeServer;
      clearTimeout(forceClose);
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
    const originGuard = validateMutationRequest(req);
    if (!originGuard.ok) return json(res, originGuard.status, { error: originGuard.error });

    try {
      if (method === 'GET' && url.pathname === '/events') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
        res.flushHeaders?.();
        res.write(': LiveCanvas AI event stream connected\n\n');
        sseClients.add(res);

        const rawLastEventId = req.headers['last-event-id'];
        const lastEventIdValue = Array.isArray(rawLastEventId) ? rawLastEventId[0] : rawLastEventId;
        if (lastEventIdValue !== undefined) {
          const parsedLastEventId = /^([a-f0-9-]+):(\d+)$/i.exec(lastEventIdValue);
          const lastEventEpoch = parsedLastEventId?.[1] ?? null;
          const lastEventSequence = parsedLastEventId ? Number(parsedLastEventId[2]) : null;
          const earliestAvailable = agentEventHistory[0]?.id ?? agentEventSequence + 1;
          if (lastEventEpoch !== agentEventEpoch
            || lastEventSequence === null
            || !Number.isSafeInteger(lastEventSequence)
            || lastEventSequence > agentEventSequence
            || lastEventSequence < earliestAvailable - 1) {
            const reset = JSON.stringify({
              type: 'agent.stream-reset',
              reason: 'replay-window-exceeded',
              latestEventId: agentEventSequence,
            });
            res.write('id: ' + agentEventEpoch + ':' + agentEventSequence + '\nevent: open-slide:live-ai-reset\ndata: ' + reset + '\n\n');
          } else {
            for (const item of agentEventHistory) {
              if (item.id > lastEventSequence) res.write(item.frame);
            }
          }
        }

        const heartbeat = setInterval(() => {
          if (res.destroyed || res.writableLength > MAX_BUFFERED_BYTES) {
            res.destroy();
            sseClients.delete(res);
            clearInterval(heartbeat);
            return;
          }
          try { res.write(': keep-alive\n\n'); }
          catch {
            res.destroy();
            sseClients.delete(res);
            clearInterval(heartbeat);
          }
        }, 20_000);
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
        const body = await readBody(req, BODY_LIMIT);
        assertOpen();
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'request body must be an object' });
        const input = body as Record<string, unknown>;
        if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 500)) return json(res, 400, { error: 'invalid title' });
        if (input.topic !== undefined && input.topic !== null && (typeof input.topic !== 'string' || input.topic.length > 500)) return json(res, 400, { error: 'invalid topic' });
        if (input.themeId !== undefined && input.themeId !== null && (typeof input.themeId !== 'string' || input.themeId.length > 120)) return json(res, 400, { error: 'invalid themeId' });
        if (input.activeSlideId !== undefined && input.activeSlideId !== null && (typeof input.activeSlideId !== 'string' || !SLIDE_ID_RE.test(input.activeSlideId))) {
          return json(res, 400, { error: 'invalid activeSlideId' });
        }
        const session = store.create({
          title: input.title as string | undefined,
          topic: input.topic as string | null | undefined,
          themeId: input.themeId as string | null | undefined,
          activeSlideId: input.activeSlideId as string | null | undefined,
        });
        return json(res, 201, { ...session, rev: store.rev() });
      }

      if (segments[0] === 'sessions' && segments[1]) {
        const id = segments[1];
        if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: 'invalid session id' });

        if (method === 'GET' && segments.length === 2) {
          const session = store.get(id);
          if (!session) return json(res, 404, { error: 'session not found' });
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
          const expectedRev = parseExpectedRevision(req);
          if (expectedRev === 'invalid') return json(res, 400, { error: 'invalid If-Match revision' });
          if (expectedRev !== null && expectedRev !== store.rev()) return json(res, 409, { error: 'session revision conflict', rev: store.rev() });
          if (!store.get(id)) return json(res, 404, { error: 'session not found' });
          const updated = store.update(id, patch);
          return json(res, 200, { ...updated, rev: store.rev() });
        }
        if (method === 'DELETE' && segments.length === 2) {
          const guard = validateMutationRequest(req);
          if (!guard.ok) return json(res, guard.status, { error: guard.error });
          assertOpen();
          const expectedRev = parseExpectedRevision(req);
          if (expectedRev === 'invalid') return json(res, 400, { error: 'invalid If-Match revision' });
          if (expectedRev !== null && expectedRev !== store.rev()) return json(res, 409, { error: 'session revision conflict', rev: store.rev() });
          if (!store.get(id)) return json(res, 404, { error: 'session not found' });
          store.remove(id);
          return json(res, 200, { ok: true, rev: store.rev() });
        }
      }
      next();
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json(res, 413, { error: error.message });
      if (error instanceof SyntaxError) return json(res, 400, { error: 'malformed JSON request body' });
      json(res, 500, { error: (error as Error).message ?? String(error) });
    }
  });

  return { close, publishAgentEvent };
}

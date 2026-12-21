import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { registerLiveSessionRoutes } from './live.ts';
import type { ApiContext } from './context.ts';
import type { ViteDevServer } from 'vite';

type Middleware = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: (error?: unknown) => void) => void;

async function startLiveServer() {
  const directory = await mkdtemp(path.join(tmpdir(), 'livecanvas-routes-'));
  let middleware: Middleware | null = null;
  const httpServer: Server = createHttpServer((req, res) => {
    const original = req.url ?? '/';
    if (!original.startsWith('/__live')) {
      res.statusCode = 404;
      res.end();
      return;
    }
    req.url = original.slice('/__live'.length) || '/';
    middleware?.(req, res, () => {
      res.statusCode = 404;
      res.end();
    });
  });
  const fakeVite = {
    httpServer,
    middlewares: {
      use: (_route: string, handler: Middleware) => { middleware = handler; },
    },
  } as unknown as ViteDevServer;
  const context: ApiContext = {
    userCwd: directory,
    slidesDir: 'slides',
    slidesRoot: path.join(directory, 'slides'),
    globalAssetsRoot: path.join(directory, 'assets'),
    manifestPath: path.join(directory, 'slides', '.folders.json'),
    coreVersion: 'test',
    agentEnabled: true,
  };
  const transport = registerLiveSessionRoutes(fakeVite, context);
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a TCP port');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    wsUrl: `ws://127.0.0.1:${address.port}/__live/ws`,
    transport,
    async close() {
      await transport.close();
      await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const servers: Array<Awaited<ReturnType<typeof startLiveServer>>> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('LiveCanvas HTTP and realtime transport', () => {
  it('creates, snapshots, updates and deletes sessions with revisioned responses', async () => {
    const server = await startLiveServer();
    servers.push(server);

    const createdResponse = await fetch(`${server.base}/__live/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Integration deck' }),
    });
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json() as { id: string; rev: number };
    expect(created.id).toMatch(/^live-[a-f0-9]{24}$/);
    expect(created.rev).toBe(1);

    const snapshotResponse = await fetch(`${server.base}/__live/sessions/${created.id}`);
    const snapshot = await snapshotResponse.json() as { title: string; rev: number };
    expect(snapshot).toMatchObject({ title: 'Integration deck', rev: 1 });

    const updateResponse = await fetch(`${server.base}/__live/sessions/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '1' },
      body: JSON.stringify({ frozenSlides: { opening: true } }),
    });
    expect(updateResponse.status).toBe(200);
    expect(await updateResponse.json()).toMatchObject({ frozenSlides: { opening: true }, rev: 2 });

    const staleResponse = await fetch(`${server.base}/__live/sessions/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '1' },
      body: JSON.stringify({ aiPaused: true }),
    });
    expect(staleResponse.status).toBe(409);

    const staleDelete = await fetch(`${server.base}/__live/sessions/${created.id}`, {
      method: 'DELETE',
      headers: { 'if-match': '1' },
    });
    expect(staleDelete.status).toBe(409);

    const deleteResponse = await fetch(`${server.base}/__live/sessions/${created.id}`, {
      method: 'DELETE',
      headers: { 'if-match': '2' },
    });
    expect(deleteResponse.status).toBe(200);
    expect(await deleteResponse.json()).toMatchObject({ ok: true, rev: 3 });
  });

  it('returns 400 for malformed JSON and non-object creation bodies', async () => {
    const server = await startLiveServer();
    servers.push(server);

    const malformed = await fetch(`${server.base}/__live/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(malformed.status).toBe(400);

    const primitive = await fetch(`${server.base}/__live/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    });
    expect(primitive.status).toBe(400);
  });

  it('broadcasts complete revisioned session state to WebSocket subscribers', async () => {
    const server = await startLiveServer();
    servers.push(server);
    const client = new WebSocket(server.wsUrl, { origin: server.base });
    await once(client, 'open');
    const firstFrame = once(client, 'message');
    client.send(JSON.stringify({ type: 'session.list', requestId: 'list-1' }));
    await firstFrame;

    const eventFramePromise = once(client, 'message');
    const createdResponse = await fetch(`${server.base}/__live/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Realtime deck' }),
    });
    const created = await createdResponse.json() as { id: string };
    const eventFrame = await eventFramePromise;
    const payload = JSON.parse(String(eventFrame[0])) as { type: string; data: { session: { frozenSlides: Record<string, boolean> }; rev: number } };
    expect(payload.type).toBe('session.event');
    expect(payload.data).toMatchObject({ rev: 1, session: { id: created.id, frozenSlides: {} } });

    const updateFrames: Array<Record<string, unknown>> = [];
    const updateFramesReady = new Promise<void>((resolve) => {
      const onMessage = (data: unknown) => {
        const frame = JSON.parse(String(data)) as Record<string, unknown>;
        if (frame.type !== 'session.event' && frame.type !== 'session.updated') return;
        updateFrames.push(frame);
        if (updateFrames.length === 2) {
          client.off('message', onMessage);
          resolve();
        }
      };
      client.on('message', onMessage);
    });
    client.send(JSON.stringify({
      type: 'session.update',
      requestId: 'update-1',
      sessionId: created.id,
      expectedRev: 1,
      patch: { frozenSlides: { opening: true } },
    }));
    await updateFramesReady;
    const updateEvent = updateFrames.find((frame) => frame.type === 'session.event') as { type: string; data: { rev: number; session: { frozenSlides: Record<string, boolean> } } };
    const updateResponse = updateFrames.find((frame) => frame.type === 'session.updated') as { type: string; requestId: string; rev: number };
    expect(updateEvent).toMatchObject({ type: 'session.event', data: { rev: 2, session: { frozenSlides: { opening: true } } } });
    expect(updateResponse).toMatchObject({ type: 'session.updated', requestId: 'update-1', rev: 2 });

    const closed = once(client, 'close');
    client.close();
    await closed;
  });

  it('fans incremental agent events out over SSE', async () => {
    const server = await startLiveServer();
    servers.push(server);
    const controller = new AbortController();
    const response = await fetch(`${server.base}/__live/events`, { signal: controller.signal });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const initial = await reader.read();
    expect(new TextDecoder().decode(initial.value)).toContain('LiveCanvas AI event stream connected');

    server.transport.publishAgentEvent({ type: 'text-delta', id: 't1', text: 'Hello' });
    const event = await reader.read();
    const frame = new TextDecoder().decode(event.value);
    expect(frame).toContain('event: open-slide:live-ai');
    expect(frame).toContain('"text":"Hello"');
    const epoch = frame.match(/^id: ([a-f0-9-]+):1/m)?.[1];
    expect(epoch).toBeTruthy();

    controller.abort();
    await reader.cancel().catch(() => {});

    const replayController = new AbortController();
    const replayResponse = await fetch(`${server.base}/__live/events`, {
      headers: { 'last-event-id': `${epoch}:0` },
      signal: replayController.signal,
    });
    const replayReader = replayResponse.body!.getReader();
    let replayFrame = '';
    while (!replayFrame.includes('event: open-slide:live-ai')) {
      const replay = await replayReader.read();
      if (replay.done) break;
      replayFrame += new TextDecoder().decode(replay.value);
    }
    expect(replayFrame).toContain(`id: ${epoch}:1`);
    expect(replayFrame).toContain('event: open-slide:live-ai');
    expect(replayFrame).toContain('"text":"Hello"');
    replayController.abort();
    await replayReader.cancel().catch(() => {});

    const resetController = new AbortController();
    const resetResponse = await fetch(`${server.base}/__live/events`, {
      headers: { 'last-event-id': `${epoch}:99` },
      signal: resetController.signal,
    });
    const resetReader = resetResponse.body!.getReader();
    let resetFrame = '';
    while (!resetFrame.includes('event: open-slide:live-ai-reset')) {
      const reset = await resetReader.read();
      if (reset.done) break;
      resetFrame += new TextDecoder().decode(reset.value);
    }
    expect(resetFrame).toContain('event: open-slide:live-ai-reset');
    expect(resetFrame).toContain('"reason":"replay-window-exceeded"');
    resetController.abort();
    await resetReader.cancel().catch(() => {});
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_SESSION_EVENT, type LiveDeckSession } from '../../../live/types';

type Cleanup = (() => void) | undefined;

const reactHarness = vi.hoisted(() => ({
  effects: [] as Array<() => Cleanup>,
}));

vi.mock('react', () => ({
  useEffect: (effect: () => Cleanup) => {
    reactHarness.effects.push(effect);
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(readonly url: URL | string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    this.onclose?.();
  }

  open() {
    this.onopen?.();
  }

  message(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

type FakeEventListener = (event: { data: string }) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, Set<FakeEventListener>>();
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: FakeEventListener) {
    const listeners = this.listeners.get(type) ?? new Set<FakeEventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, payload: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ data: JSON.stringify(payload) });
    }
  }
}

const mountedCleanups: Array<() => void> = [];
let fetchMock: ReturnType<typeof vi.fn>;

function mount<T>(hook: () => T) {
  reactHarness.effects.length = 0;
  const result = hook();
  const cleanups = reactHarness.effects.splice(0).map((effect) => effect());
  let active = true;
  const unmount = () => {
    if (!active) return;
    active = false;
    for (const cleanup of cleanups) {
      if (typeof cleanup === 'function') cleanup();
    }
  };
  mountedCleanups.push(unmount);
  return { result, unmount };
}

async function loadClient() {
  vi.resetModules();
  return await import('./use-live-session.ts');
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeSession(overrides: Partial<LiveDeckSession> = {}): LiveDeckSession {
  return {
    id: 'live-0123456789abcdef01234567',
    title: 'Deck',
    topic: null,
    themeId: null,
    status: 'live',
    activeSlideId: null,
    aiPaused: false,
    listening: false,
    frozenSlides: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushPromises() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('DEV', true);
  reactHarness.effects.length = 0;
  FakeWebSocket.instances.length = 0;
  FakeEventSource.instances.length = 0;
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
  vi.stubGlobal('window', { location: { href: 'http://127.0.0.1:5173/' } });
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('EventSource', FakeEventSource);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  for (const unmount of mountedCleanups.splice(0)) unmount();
  reactHarness.effects.length = 0;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Live Session browser lifecycle', () => {
  it('shares one stream between consumers and closes it after the last unmount', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ sessions: [], rev: 0 })));
    const first = mount(() => client.useLiveSessions());
    const second = mount(() => client.useLiveSessions());
    await flushPromises();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeEventSource.instances).toHaveLength(1);

    first.unmount();
    expect(FakeWebSocket.instances[0].closeCalls).toHaveLength(0);
    expect(FakeEventSource.instances[0].closed).toBe(false);

    second.unmount();
    expect(FakeWebSocket.instances[0].closeCalls).toHaveLength(1);
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it('reconnects and resynchronizes after a socket disconnect', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ sessions: [], rev: 0 })));
    const mounted = mount(() => client.useLiveSessions());
    await flushPromises();
    const first = FakeWebSocket.instances[0];

    first.open();
    expect(client.useLiveSessionState().transportStatus).toBe('connected');
    first.close();
    expect(client.useLiveSessionState().transportStatus).toBe('disconnected');

    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1];
    second.open();
    await flushPromises();

    expect(client.useLiveSessionState().transportStatus).toBe('connected');
    expect(second.sent.map((frame) => JSON.parse(frame).type)).toContain('session.list');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/__live/sessions').length).toBeGreaterThanOrEqual(2);
    mounted.unmount();
  });

  it('preserves the loaded session and active selection when a refresh fails', async () => {
    const client = await loadClient();
    const session = makeSession();
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({ ...session, rev: 1 })));
    await expect(client.loadLiveSession(session.id)).resolves.toMatchObject({ id: session.id });
    client.setActiveLiveSession(session.id);

    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('offline')));
    await expect(client.loadLiveSession(session.id)).resolves.toMatchObject({ id: session.id });

    expect(client.useLiveSessionState().activeId).toBe(session.id);
    expect(localStorage.getItem('open-slide:live-session')).toBe(session.id);
  });

  it('ignores stale session events after a newer revision', async () => {
    const client = await loadClient();
    const release = client.subscribeLiveAIEvents(() => {});
    const socket = FakeWebSocket.instances[0];
    const current = makeSession({ title: 'Current' });
    const event = (session: LiveDeckSession, rev: number) => ({
      type: 'session.event',
      event: LIVE_SESSION_EVENT,
      data: { type: 'session', session, rev },
    });

    socket.message(event(current, 2));
    socket.message(event(makeSession({ title: 'Stale' }), 1));

    expect(client.useLiveSessionState().full[current.id]?.title).toBe('Current');
    expect(client.useLiveSessionState().rev).toBe(2);
    release();
  });

  it('forwards AI events and makes subscription cleanup idempotent', async () => {
    const client = await loadClient();
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = client.subscribeLiveAIEvents(first);
    const releaseSecond = client.subscribeLiveAIEvents(second);
    const source = FakeEventSource.instances[0];

    source.emit('open-slide:live-ai', { type: 'agent.event', data: { type: 'delta', text: 'Hel' } });
    source.emit('open-slide:live-ai-reset', { reason: 'replay-window-exceeded' });
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);

    releaseFirst();
    expect(source.closed).toBe(false);
    releaseFirst();
    expect(source.closed).toBe(false);

    releaseSecond();
    expect(source.closed).toBe(true);
  });

  it('does not let an older snapshot overwrite a newer response for the same session', async () => {
    const client = await loadClient();
    const session = makeSession();
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    fetchMock
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);

    const firstLoad = client.loadLiveSession(session.id);
    const secondLoad = client.loadLiveSession(session.id);
    secondResponse.resolve(jsonResponse({ ...session, title: 'New', rev: 2 }));
    await expect(secondLoad).resolves.toMatchObject({ title: 'New' });

    firstResponse.resolve(jsonResponse({ ...session, title: 'Old', rev: 1 }));
    await firstLoad;

    expect(client.useLiveSessionState().full[session.id]?.title).toBe('New');
    expect(client.useLiveSessionState().rev).toBe(2);
  });

  it('ignores stale errors from an older session request', async () => {
    const client = await loadClient();
    const session = makeSession();
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    fetchMock
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);

    const firstLoad = client.loadLiveSession(session.id);
    const secondLoad = client.loadLiveSession(session.id);
    secondResponse.resolve(jsonResponse({ ...session, title: 'New', rev: 2 }));
    await expect(secondLoad).resolves.toMatchObject({ title: 'New' });

    firstResponse.resolve(jsonResponse({ error: 'not found' }, 404));
    await expect(firstLoad).resolves.toMatchObject({ title: 'New' });

    expect(client.useLiveSessionState().full[session.id]?.title).toBe('New');
    expect(client.useLiveSessionState().rev).toBe(2);
  });
});

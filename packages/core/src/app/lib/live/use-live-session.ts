import { useEffect, useSyncExternalStore } from 'react';
import {
  LIVE_SESSION_EVENT,
  LIVE_SLIDE_EVENT,
  liveSessionSummary,
  type LiveDeckSession,
  type LiveDeckSessionSummary,
  type LiveSessionEvent,
  type LiveSessionSnapshot,
  type LiveSlideClientEvent,
  type LiveSlideDocumentSnapshot,
} from '../../../live/types';
import type { SlidePatch } from '../../../slide-patch/types';

type State = {
  sessions: LiveDeckSessionSummary[];
  full: Record<string, LiveDeckSession>;
  loaded: boolean;
  activeId: string | null;
  rev: number;
  transportStatus: 'disconnected' | 'connecting' | 'connected';
};

const ACTIVE_KEY = 'open-slide:live-session';
const available = import.meta.env.DEV && typeof window !== 'undefined';

function readActiveId(): string | null {
  try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; }
}

let state: State = {
  sessions: [],
  full: {},
  loaded: false,
  activeId: readActiveId(),
  rev: 0,
  transportStatus: 'disconnected',
};
const listeners = new Set<() => void>();
let streaming = false;
let streamConsumers = 0;
let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let aiEventSource: EventSource | null = null;
const aiEventListeners = new Set<(event: unknown) => void>();
const slideEventListeners = new Set<(event: LiveSlideClientEvent) => void>();

export function subscribeLiveSlideEvents(listener: (event: LiveSlideClientEvent) => void) {
  slideEventListeners.add(listener);
  const release = retainStream();
  return () => {
    slideEventListeners.delete(listener);
    release();
  };
}

class LiveRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'LiveRequestError';
  }
}

export function subscribeLiveAIEvents(listener: (event: unknown) => void) {
  aiEventListeners.add(listener);
  const release = retainStream();
  return () => {
    aiEventListeners.delete(listener);
    release();
  };
}

function setState(patch: Partial<State> | ((prev: State) => Partial<State>)) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() { return state; }

export function useLiveSessionState(): State {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new LiveRequestError(body.error ?? `${init?.method ?? 'GET'} ${path} → ${response.status}`, response.status);
  }
  return response.json() as Promise<T>;
}

function json(method: string, body?: unknown, headers?: HeadersInit): RequestInit {
  return {
    method,
    ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json', ...Object.fromEntries(new Headers(headers).entries()) },
      body: JSON.stringify(body),
    }),
  };
}

export async function loadSlideDocument(slideId: string): Promise<LiveSlideDocumentSnapshot | null> {
  if (!available) return null;
  return request<LiveSlideDocumentSnapshot>(`/__live/slides/${encodeURIComponent(slideId)}`);
}

export async function applySlideDocumentPatch(
  slideId: string,
  patch: SlidePatch,
): Promise<LiveSlideDocumentSnapshot> {
  return request<LiveSlideDocumentSnapshot>(
    `/__live/slides/${encodeURIComponent(slideId)}/patches`,
    json('POST', { patch }),
  );
}

export async function undoSlideDocument(slideId: string): Promise<LiveSlideDocumentSnapshot> {
  return request<LiveSlideDocumentSnapshot>(
    `/__live/slides/${encodeURIComponent(slideId)}/undo`,
    { method: 'POST' },
  );
}

export async function redoSlideDocument(slideId: string): Promise<LiveSlideDocumentSnapshot> {
  return request<LiveSlideDocumentSnapshot>(
    `/__live/slides/${encodeURIComponent(slideId)}/redo`,
    { method: 'POST' },
  );
}

function upsert(list: LiveDeckSessionSummary[], session: LiveDeckSessionSummary) {
  return [session, ...list.filter((item) => item.id !== session.id)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function applyEvent(event: LiveSessionEvent & { rev?: number }) {
  if (event.rev !== undefined && event.rev <= state.rev) return;
  if (event.type === 'session') {
    setState((prev) => ({
      sessions: upsert(prev.sessions, liveSessionSummary(event.session)),
      full: { ...prev.full, [event.session.id]: event.session },
      rev: Math.max(prev.rev, event.rev ?? prev.rev),
    }));
  } else {
    const removedActiveSession = state.activeId === event.sessionId;
    setState((prev) => {
      const { [event.sessionId]: _removed, ...full } = prev.full;
      return {
        sessions: prev.sessions.filter((session) => session.id !== event.sessionId),
        full,
        activeId: prev.activeId === event.sessionId ? null : prev.activeId,
        rev: Math.max(prev.rev, event.rev ?? prev.rev),
      };
    });
    if (removedActiveSession) {
      try { localStorage.removeItem(ACTIVE_KEY); } catch {}
    }
  }
}

const recovering = new Set<(LiveSessionEvent & { rev?: number })[]>();
let snapshotSequence = 0;
const latestSnapshotRequests = new Map<string, number>();

function receive(event: LiveSessionEvent & { rev?: number }) {
  for (const missed of recovering) missed.push(event);
  applyEvent(event);
}

async function loadSnapshot<T>(
  path: string,
  apply: (snapshot: T) => void,
): Promise<T | null> {
  const sequence = ++snapshotSequence;
  const missed: (LiveSessionEvent & { rev?: number })[] = [];
  latestSnapshotRequests.set(path, sequence);
  recovering.add(missed);
  try {
    const { rev, ...snapshot } = await request<LiveSessionSnapshot<T>>(path);
    if (latestSnapshotRequests.get(path) !== sequence) return null;
    // Apply the snapshot, then replay every event that arrived while the
    // request was in flight. This also handles unrelated-session events
    // because the revision counter is shared by the whole store.
    apply(snapshot as T);
    setState({ rev });
    for (const event of missed) {
      if ((event.rev ?? 0) > rev) applyEvent(event);
    }
    return snapshot as T;
  } catch (error) {
    if (latestSnapshotRequests.get(path) !== sequence) return null;
    throw error;
  } finally {
    if (latestSnapshotRequests.get(path) === sequence) latestSnapshotRequests.delete(path);
    recovering.delete(missed);
  }
}

export async function loadLiveSessions(): Promise<void> {
  if (!available) return;
  try {
    await loadSnapshot<{ sessions: LiveDeckSessionSummary[] }>(
      '/__live/sessions',
      ({ sessions }) => setState({ sessions, loaded: true }),
    );
    if (state.activeId && !state.sessions.some((session) => session.id === state.activeId)) {
      setActiveLiveSession(null);
    }
  } catch {
    setState({ loaded: true });
  }
}

export async function loadLiveSession(id: string): Promise<LiveDeckSession | null> {
  if (!available) return null;
  try {
    await loadSnapshot<LiveDeckSession>(
      `/__live/sessions/${encodeURIComponent(id)}`,
      (session) => setState((prev) => ({ full: { ...prev.full, [id]: session } })),
    );
    return state.full[id] ?? null;
  } catch (error) {
    if (error instanceof LiveRequestError && error.status === 404) {
      setState((prev) => {
        const { [id]: _missing, ...full } = prev.full;
        return { full, sessions: prev.sessions.filter((item) => item.id !== id), activeId: prev.activeId === id ? null : prev.activeId };
      });
      if (state.activeId === null) {
        try { localStorage.removeItem(ACTIVE_KEY); } catch {}
      }
    }
    return state.full[id] ?? null;
  }
}

export async function createLiveSession(input: {
  title?: string;
  topic?: string | null;
  themeId?: string | null;
  activeSlideId?: string | null;
} = {}): Promise<LiveDeckSession> {
  const created = await request<LiveSessionSnapshot<LiveDeckSession>>('/__live/sessions', json('POST', input));
  const { rev, ...session } = created;
  if (rev >= state.rev) {
    setState((prev) => ({
      full: { ...prev.full, [session.id]: session },
      sessions: upsert(prev.sessions, liveSessionSummary(session)),
      loaded: true,
      rev,
    }));
  } else {
    void loadLiveSession(session.id);
  }
  setActiveLiveSession(session.id);
  return session;
}

export async function updateLiveSession(
  id: string,
  patch: Partial<Pick<LiveDeckSession,
    'title' | 'topic' | 'themeId' | 'status' | 'activeSlideId' | 'aiPaused' | 'listening' | 'frozenSlides'
  >>,
): Promise<LiveDeckSession> {
  let updated: LiveSessionSnapshot<LiveDeckSession>;
  try {
    updated = await request<LiveSessionSnapshot<LiveDeckSession>>(
      `/__live/sessions/${encodeURIComponent(id)}`,
      json('PATCH', patch, { 'if-match': String(state.rev) }),
    );
  } catch (error) {
    if (error instanceof LiveRequestError && error.status === 409) {
      await loadLiveSession(id);
      await loadLiveSessions();
    }
    throw error;
  }
  const { rev, ...session } = updated;
  if (rev >= state.rev) {
    setState((prev) => ({
      full: { ...prev.full, [id]: session },
      sessions: upsert(prev.sessions, liveSessionSummary(session)),
      rev,
    }));
  }
  return session;
}

export async function deleteLiveSession(id: string): Promise<void> {
  let result: { ok: true; rev: number };
  try {
    result = await request<{ ok: true; rev: number }>(
      `/__live/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE', headers: { 'if-match': String(state.rev) } },
    );
  } catch (error) {
    if (error instanceof LiveRequestError && error.status === 409) {
      await loadLiveSession(id);
      await loadLiveSessions();
    }
    throw error;
  }
  applyEvent({ type: 'session-removed', sessionId: id, rev: result.rev });
  if (result.rev < state.rev) resync();
}

export function setActiveLiveSession(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch {}
  setState({ activeId: id });
}

function resync() {
  void loadLiveSessions();
  for (const id of Object.keys(state.full)) void loadLiveSession(id);
  if (state.activeId && !state.full[state.activeId]) void loadLiveSession(state.activeId);
  for (const listener of slideEventListeners) listener({ type: 'resync' });
}

function connectSocket() {
  if (!streaming || typeof window === 'undefined') return;
  setState({ transportStatus: 'connecting' });
  const url = new URL('/__live/ws', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const client = new WebSocket(url);
  socket = client;
  client.onopen = () => {
    if (socket !== client) return;
    setState({ transportStatus: 'connected' });
    client.send(JSON.stringify({ type: 'session.list', requestId: `list-${Date.now()}` }));
    resync();
  };
  client.onmessage = (message) => {
    try {
      const payload = JSON.parse(String(message.data)) as Record<string, unknown>;
      if (payload.type === 'slide.event' && payload.event === LIVE_SLIDE_EVENT && payload.data) {
        for (const listener of slideEventListeners) listener(payload.data as LiveSlideClientEvent);
      } else if (payload.type === 'session.event' && payload.event === LIVE_SESSION_EVENT && payload.data) {
        receive(payload.data as LiveSessionEvent & { rev?: number });
      } else if (payload.type === 'session.snapshot' && typeof payload.rev === 'number' && payload.rev >= state.rev) {
        if (Array.isArray(payload.sessions)) {
          setState({ sessions: payload.sessions as LiveDeckSessionSummary[], loaded: true, rev: payload.rev });
        } else if (payload.session && typeof payload.session === 'object') {
          const session = payload.session as LiveDeckSession;
          setState((prev) => ({
            full: { ...prev.full, [session.id]: session },
            sessions: upsert(prev.sessions, liveSessionSummary(session)),
            rev: payload.rev as number,
          }));
        }
      }
    } catch { /* A later HTTP snapshot repairs malformed or missed state. */ }
  };
  client.onclose = () => {
    if (socket === client) socket = null;
    if (streaming) {
      setState({ transportStatus: 'disconnected' });
      if (reconnectTimer === null) reconnectTimer = setTimeout(() => { reconnectTimer = null; connectSocket(); }, 1000);
    }
  };
  client.onerror = () => client.close();
}

function syncStream(enabled: boolean) {
  if (enabled === streaming) return;
  streaming = enabled;
  if (enabled) {
    connectSocket();
    if (typeof EventSource !== 'undefined') {
      aiEventSource = new EventSource('/__live/events');
      const dispatchAIEvent = (event: Event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data) as unknown;
          for (const listener of aiEventListeners) listener(payload);
        } catch { /* Ignore malformed provider events. */ }
      };
      aiEventSource.addEventListener('open-slide:live-ai', dispatchAIEvent);
      aiEventSource.addEventListener('open-slide:live-ai-reset', dispatchAIEvent);
    }
  } else {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    socket?.close(1000, 'no active Live Deck subscribers');
    socket = null;
    aiEventSource?.close();
    aiEventSource = null;
    setState({ transportStatus: 'disconnected' });
  }
}

function retainStream() {
  streamConsumers += 1;
  if (streamConsumers === 1) syncStream(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    streamConsumers = Math.max(0, streamConsumers - 1);
    if (streamConsumers === 0) syncStream(false);
  };
}

export function useLiveSessions() {
  const current = useLiveSessionState();
  useEffect(() => {
    if (!available) return;
    const release = retainStream();
    if (!state.loaded) void loadLiveSessions();
    return release;
  }, []);
  return {
    sessions: current.sessions,
    loaded: current.loaded,
    activeId: current.activeId,
    transportStatus: current.transportStatus,
  };
}

export function useLiveSession(id: string | null): LiveDeckSession | null {
  const current = useLiveSessionState();
  const session = id ? current.full[id] ?? null : null;
  useEffect(() => {
    if (!available) return;
    const release = retainStream();
    if (id && !state.full[id]) void loadLiveSession(id);
    return release;
  }, [id]);
  return session;
}

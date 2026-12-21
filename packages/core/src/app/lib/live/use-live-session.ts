import { useEffect, useSyncExternalStore } from 'react';
import {
  LIVE_SESSION_EVENT,
  type LiveDeckSession,
  type LiveDeckSessionSummary,
  type LiveSessionEvent,
  type LiveSessionSnapshot,
} from '../../../live/types';

type State = {
  sessions: LiveDeckSessionSummary[];
  full: Record<string, LiveDeckSession>;
  loaded: boolean;
  activeId: string | null;
};

const ACTIVE_KEY = 'open-slide:live-session';
const available = import.meta.env.DEV && typeof window !== 'undefined';

function readActiveId(): string | null {
  try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; }
}

let state: State = { sessions: [], full: {}, loaded: false, activeId: readActiveId() };
const listeners = new Set<() => void>();
let streaming = false;
let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let aiEventSource: EventSource | null = null;
const aiEventListeners = new Set<(event: unknown) => void>();

export function subscribeLiveAIEvents(listener: (event: unknown) => void) {
  aiEventListeners.add(listener);
  return () => aiEventListeners.delete(listener);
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
    throw new Error(body.error ?? `${init?.method ?? 'GET'} ${path} → ${response.status}`);
  }
  return response.json() as Promise<T>;
}

function json(method: string, body?: unknown): RequestInit {
  return {
    method,
    ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

function upsert(list: LiveDeckSessionSummary[], session: LiveDeckSessionSummary) {
  return [session, ...list.filter((item) => item.id !== session.id)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function applyEvent(event: LiveSessionEvent & { rev?: number }) {
  if (event.type === 'session') {
    setState((prev) => {
      const current = prev.full[event.session.id];
      return {
        sessions: upsert(prev.sessions, event.session),
        full: current
          ? { ...prev.full, [event.session.id]: { ...current, ...event.session } }
          : prev.full,
      };
    });
  } else {
    const removedActiveSession = state.activeId === event.sessionId;
    setState((prev) => {
      const { [event.sessionId]: _removed, ...full } = prev.full;
      return {
        sessions: prev.sessions.filter((session) => session.id !== event.sessionId),
        full,
        activeId: prev.activeId === event.sessionId ? null : prev.activeId,
      };
    });
    if (removedActiveSession) {
      try { localStorage.removeItem(ACTIVE_KEY); } catch {}
    }
  }
}

const recovering = new Set<(LiveSessionEvent & { rev?: number })[]>();

function receive(event: LiveSessionEvent & { rev?: number }) {
  for (const missed of recovering) missed.push(event);
  applyEvent(event);
}

async function loadSnapshot<T>(
  path: string,
  apply: (snapshot: T) => void,
  affects: (event: LiveSessionEvent) => boolean,
): Promise<T> {
  const missed: (LiveSessionEvent & { rev?: number })[] = [];
  recovering.add(missed);
  try {
    const { rev, ...snapshot } = await request<LiveSessionSnapshot<T>>(path);
    apply(snapshot as T);
    for (const event of missed) {
      if ((event.rev ?? 0) > rev && affects(event)) applyEvent(event);
    }
    return snapshot as T;
  } finally {
    recovering.delete(missed);
  }
}

export async function loadLiveSessions(): Promise<void> {
  if (!available) return;
  try {
    await loadSnapshot<{ sessions: LiveDeckSessionSummary[] }>(
      '/__live/sessions',
      ({ sessions }) => setState({ sessions, loaded: true }),
      (event) => event.type === 'session' || event.type === 'session-removed',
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
    return await loadSnapshot<LiveDeckSession>(
      `/__live/sessions/${encodeURIComponent(id)}`,
      (session) => setState((prev) => ({ full: { ...prev.full, [id]: session } })),
      (event) => event.type === 'session'
        ? event.session.id === id
        : event.sessionId === id,
    );
  } catch {
    setState((prev) => {
      const { [id]: _missing, ...full } = prev.full;
      return { full, activeId: prev.activeId === id ? null : prev.activeId };
    });
    return null;
  }
}

export async function createLiveSession(input: {
  title?: string;
  topic?: string | null;
  themeId?: string | null;
  activeSlideId?: string | null;
} = {}): Promise<LiveDeckSession> {
  const session = await request<LiveDeckSession>('/__live/sessions', json('POST', input));
  setState((prev) => ({
    full: { ...prev.full, [session.id]: session },
    sessions: upsert(prev.sessions, session),
    loaded: true,
  }));
  setActiveLiveSession(session.id);
  return session;
}

export async function updateLiveSession(
  id: string,
  patch: Partial<Pick<LiveDeckSession,
    'title' | 'topic' | 'themeId' | 'status' | 'activeSlideId' | 'aiPaused' | 'listening' | 'frozenSlides'
  >>,
): Promise<LiveDeckSession> {
  const session = await request<LiveDeckSession>(
    `/__live/sessions/${encodeURIComponent(id)}`,
    json('PATCH', patch),
  );
  setState((prev) => ({
    full: { ...prev.full, [id]: session },
    sessions: upsert(prev.sessions, session),
  }));
  return session;
}

export async function deleteLiveSession(id: string): Promise<void> {
  await request(`/__live/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  applyEvent({ type: 'session-removed', sessionId: id });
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
}

function connectSocket() {
  if (!streaming || typeof window === 'undefined') return;
  const url = new URL('/__live/ws', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const client = new WebSocket(url);
  socket = client;
  client.onopen = () => {
    if (socket !== client) return;
    client.send(JSON.stringify({ type: 'session.list' }));
    resync();
  };
  client.onmessage = (message) => {
    try {
      const payload = JSON.parse(String(message.data)) as Record<string, unknown>;
      if (payload.type === 'session.event' && payload.event === LIVE_SESSION_EVENT && payload.data) {
        receive(payload.data as LiveSessionEvent & { rev?: number });
      } else if (payload.type === 'session.snapshot' && Array.isArray(payload.sessions)) {
        setState({ sessions: payload.sessions as LiveDeckSessionSummary[], loaded: true });
      }
    } catch { /* A later snapshot repairs malformed or missed state. */ }
  };
  client.onclose = () => {
    if (socket === client) socket = null;
    if (streaming && reconnectTimer === null) reconnectTimer = setTimeout(() => { reconnectTimer = null; connectSocket(); }, 1000);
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
      aiEventSource.addEventListener('open-slide:live-ai', (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data) as unknown;
          for (const listener of aiEventListeners) listener(payload);
        } catch { /* Ignore malformed provider events. */ }
      });
    }
  } else {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    socket?.close(1000, 'no active Live Deck subscribers');
    socket = null;
    aiEventSource?.close();
    aiEventSource = null;
  }
}

export function useLiveSessions() {
  const current = useLiveSessionState();
  useEffect(() => {
    if (!available || current.loaded) return;
    syncStream(true);
    void loadLiveSessions();
  }, [current.loaded]);
  return { sessions: current.sessions, loaded: current.loaded, activeId: current.activeId };
}

export function useLiveSession(id: string | null): LiveDeckSession | null {
  const current = useLiveSessionState();
  const session = id ? current.full[id] ?? null : null;
  useEffect(() => {
    if (available && id && !session) void loadLiveSession(id);
  }, [id, session]);
  return session;
}

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  type LiveDeckSession,
  type LiveDeckSessionSummary,
  type LiveSessionEvent,
  type LiveSessionStatus,
  liveSessionSummary,
} from './types.ts';

const SAVE_DEBOUNCE_MS = 100;
const MAX_SESSIONS = 50;
const TITLE_MAX = 100;

type PersistedShape = { version: 2; revision: number; sessions: LiveDeckSession[] };
type Listener = (event: LiveSessionEvent & { rev: number }) => void;

function newSessionId(): string {
  return `live-${randomBytes(12).toString('hex')}`;
}

function isLiveDeckSession(value: unknown): value is LiveDeckSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (!(typeof s.id === 'string' && typeof s.title === 'string'
    && (s.topic === null || typeof s.topic === 'string')
    && (s.themeId === null || typeof s.themeId === 'string')
    && (s.status === 'preparing' || s.status === 'live' || s.status === 'ended')
    && (s.activeSlideId === null || typeof s.activeSlideId === 'string')
    && typeof s.aiPaused === 'boolean' && typeof s.listening === 'boolean'
    && !!s.frozenSlides && typeof s.frozenSlides === 'object' && !Array.isArray(s.frozenSlides)
    && typeof s.createdAt === 'string' && typeof s.updatedAt === 'string')) return false;
  return Object.entries(s.frozenSlides as Record<string, unknown>).every(
    ([key, frozen]) => key.length > 0 && typeof frozen === 'boolean',
  );
}

function readPersisted(file: string): { sessions: LiveDeckSession[]; revision: number } {
  if (!existsSync(file)) return { sessions: [], revision: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`LiveCanvas session store is unreadable at ${file}; the original file was preserved. ${String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`LiveCanvas session store has an invalid root object at ${file}; the original file was preserved.`);
  }
  const value = parsed as Record<string, unknown>;
  if ((value.version !== 1 && value.version !== 2) || !Array.isArray(value.sessions)) {
    throw new Error(`LiveCanvas session store has an unsupported format at ${file}; the original file was preserved.`);
  }
  const persistedSessions = value.sessions as unknown[];
  if (!persistedSessions.every(isLiveDeckSession)) {
    throw new Error(`LiveCanvas session store contains invalid session data at ${file}; the original file was preserved.`);
  }
  const revision = value.version === 2 ? value.revision : 0;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error(`LiveCanvas session store has an invalid revision at ${file}; the original file was preserved.`);
  }
  return { sessions: persistedSessions as LiveDeckSession[], revision };
}

export type LiveSessionStore = ReturnType<typeof createLiveSessionStore>;

export function createLiveSessionStore(opts: { file: string | null }) {
  const sessions = new Map<string, LiveDeckSession>();
  const listeners = new Set<Listener>();
  let rev = 0;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let saving: Promise<void> = Promise.resolve();

  if (opts.file) {
    const persisted = readPersisted(opts.file);
    rev = persisted.revision;
    for (const session of persisted.sessions) sessions.set(session.id, session);
  }

  const emit = (event: LiveSessionEvent) => {
    const numbered = { ...event, rev: ++rev };
    for (const listener of listeners) listener(numbered);
  };

  const writeSnapshot = async (file: string, body: string) => {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  };

  const save = () => {
    if (!opts.file) return saving;
    const body = JSON.stringify({
      version: 2,
      revision: rev,
      sessions: [...sessions.values()],
    } satisfies PersistedShape);
    saving = saving.catch(() => {}).then(() => writeSnapshot(opts.file!, body));
    return saving;
  };

  const scheduleSave = () => {
    if (!opts.file || closed) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void save().catch((error) => console.error('[livecanvas] failed to persist live sessions:', error));
    }, SAVE_DEBOUNCE_MS);
  };

  const assertOpen = () => {
    if (closed) throw new Error('live session store is closed');
  };

  const touch = (session: LiveDeckSession) => {
    session.updatedAt = new Date().toISOString();
    emit({ type: 'session', session: { ...session, frozenSlides: { ...session.frozenSlides } } });
    scheduleSave();
  };

  function list(): LiveDeckSessionSummary[] {
    return [...sessions.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(liveSessionSummary);
  }

  function get(id: string): LiveDeckSession | null {
    const session = sessions.get(id);
    return session ? { ...session, frozenSlides: { ...session.frozenSlides } } : null;
  }

  function create(input: { title?: string; topic?: string | null; themeId?: string | null; activeSlideId?: string | null } = {}): LiveDeckSession {
    assertOpen();
    const now = new Date().toISOString();
    const title = input.title?.trim().slice(0, TITLE_MAX) || 'Untitled Live Deck';
    const session: LiveDeckSession = {
      id: newSessionId(),
      title,
      topic: input.topic?.trim().slice(0, 500) || null,
      themeId: input.themeId?.trim().slice(0, 120) || null,
      status: 'preparing',
      activeSlideId: input.activeSlideId ?? null,
      aiPaused: false,
      listening: false,
      frozenSlides: {},
      createdAt: now,
      updatedAt: now,
    };
    sessions.set(session.id, session);
    const ended = [...sessions.values()]
      .filter((s) => s.status === 'ended')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    while (sessions.size > MAX_SESSIONS && ended.length) {
      const stale = ended.shift()!;
      sessions.delete(stale.id);
      emit({ type: 'session-removed', sessionId: stale.id });
    }
    touch(session);
    return get(session.id)!;
  }

  function update(id: string, patch: {
    title?: string;
    topic?: string | null;
    themeId?: string | null;
    status?: LiveSessionStatus;
    activeSlideId?: string | null;
    aiPaused?: boolean;
    listening?: boolean;
    frozenSlides?: Record<string, boolean>;
  }): LiveDeckSession {
    assertOpen();
    const session = sessions.get(id);
    if (!session) throw new Error(`unknown live session: ${id}`);
    if (patch.title !== undefined) session.title = patch.title.trim().slice(0, TITLE_MAX) || 'Untitled Live Deck';
    if (patch.topic !== undefined) session.topic = patch.topic?.trim().slice(0, 500) || null;
    if (patch.themeId !== undefined) session.themeId = patch.themeId?.trim().slice(0, 120) || null;
    if (patch.status !== undefined) session.status = patch.status;
    if (patch.activeSlideId !== undefined) session.activeSlideId = patch.activeSlideId;
    if (patch.aiPaused !== undefined) session.aiPaused = patch.aiPaused;
    if (patch.listening !== undefined) session.listening = patch.listening;
    if (patch.frozenSlides !== undefined) session.frozenSlides = { ...patch.frozenSlides };
    touch(session);
    return get(id)!;
  }

  function remove(id: string): boolean {
    assertOpen();
    if (!sessions.delete(id)) return false;
    emit({ type: 'session-removed', sessionId: id });
    scheduleSave();
    return true;
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async function flush(): Promise<void> {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    await save();
  }

  async function close(): Promise<void> {
    if (closed) return saving;
    closed = true;
    await flush();
  }

  return { list, get, create, update, remove, subscribe, flush, close, rev: () => rev };
}

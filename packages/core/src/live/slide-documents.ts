import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  cloneSlideDocument,
  createSlideDocument,
  diffSlideRender,
  renderSlide,
  SlideHistory,
  type SlideHistorySnapshot,
  type SlidePatch,
  type SlidePatchErrorCode,
  validateSlideDocument,
} from '../slide-patch/index.ts';
import type { LiveSlideDocumentEvent, LiveSlideDocumentSnapshot } from './types.ts';

const SAVE_DEBOUNCE_MS = 100;
const MAX_HISTORY = 100;
const MAX_DOCUMENTS = 100;
const SLIDE_ID_RE = /^[a-z0-9_-]+$/i;
const PATCH_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

type PersistedShape = {
  version: 1;
  revision: number;
  documents: Array<{ slideId: string; history: SlideHistorySnapshot }>;
};

export type SlideDocumentMutationResult =
  | { ok: true; snapshot: LiveSlideDocumentSnapshot; duplicate: boolean }
  | { ok: false; error: { code: SlidePatchErrorCode; message: string } };

export type SlideDocumentStore = ReturnType<typeof createSlideDocumentStore>;
type SlideDocumentListener = (event: LiveSlideDocumentEvent & { rev: number }) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validSlideId(value: unknown): value is string {
  return typeof value === 'string' && SLIDE_ID_RE.test(value);
}

function readPersisted(file: string): PersistedShape {
  if (!existsSync(file)) return { version: 1, revision: 0, documents: [] };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed) || parsed.version !== 1) throw new Error('unsupported store format');
    if (!Number.isSafeInteger(parsed.revision) || (parsed.revision as number) < 0)
      throw new Error('invalid store revision');
    if (!Array.isArray(parsed.documents) || parsed.documents.length > MAX_DOCUMENTS)
      throw new Error('invalid document list');
    const slideIds = new Set<string>();
    for (const entry of parsed.documents) {
      if (!isRecord(entry) || !validSlideId(entry.slideId)) throw new Error('invalid slide id');
      if (slideIds.has(entry.slideId)) throw new Error('duplicate slide id');
      slideIds.add(entry.slideId);
      const history = entry.history;
      if (!isRecord(history) || !Array.isArray(history.past) || !Array.isArray(history.future))
        throw new Error('invalid history');
      if (history.past.length > MAX_HISTORY || history.future.length > MAX_HISTORY)
        throw new Error('history limit exceeded');
      if (!Array.isArray(history.seenPatchIds)) throw new Error('invalid patch history');
      const seen = new Set<string>();
      for (const patchId of history.seenPatchIds) {
        if (typeof patchId !== 'string' || !PATCH_ID_RE.test(patchId) || seen.has(patchId))
          throw new Error('invalid patch history');
        seen.add(patchId);
      }
      if (history.patchFingerprints !== undefined) {
        if (
          !isRecord(history.patchFingerprints) ||
          Object.entries(history.patchFingerprints).some(
            ([patchId, fingerprint]) => !PATCH_ID_RE.test(patchId) || typeof fingerprint !== 'string',
          )
        ) {
          throw new Error('invalid patch fingerprints');
        }
      }
      for (const document of [history.current, ...history.past, ...history.future]) {
        const error = validateSlideDocument(document);
        if (error) throw new Error(error);
        if ((document as { slideId: string }).slideId !== entry.slideId)
          throw new Error('document slide id mismatch');
      }
    }
    return parsed as unknown as PersistedShape;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `could not read slide documents at ${file}: ${message}. The original file was preserved.`,
    );
  }
}

export function createSlideDocumentStore(opts: { file: string | null }) {
  const histories = new Map<string, SlideHistory>();
  const listeners = new Set<SlideDocumentListener>();
  let rev = 0;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;

  if (opts.file) {
    const persisted = readPersisted(opts.file);
    rev = persisted.revision;
    for (const entry of persisted.documents) {
      histories.set(entry.slideId, SlideHistory.fromSnapshot(entry.history, MAX_HISTORY));
    }
  }

  const assertOpen = () => {
    if (closed) throw new Error('the slide document store is closed');
  };
  const assertSlideId = (slideId: string) => {
    if (!validSlideId(slideId)) throw new Error(`invalid slide id: ${slideId}`);
  };
  const emit = (event: LiveSlideDocumentEvent) => {
    const numbered = { ...event, rev: ++rev } as LiveSlideDocumentEvent & { rev: number };
    for (const listener of listeners) listener(numbered);
  };

  const snapshot = (history: SlideHistory): LiveSlideDocumentSnapshot => {
    const document = cloneSlideDocument(history.document);
    return {
      slideId: document.slideId,
      document,
      render: renderSlide(document),
      canUndo: history.canUndo(),
      canRedo: history.canRedo(),
      rev,
    };
  };

  const writeSnapshot = async (file: string, body: string) => {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  };

  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    const file = opts.file;
    if (!file) return saving;
    const body = JSON.stringify({
      version: 1,
      revision: rev,
      documents: [...histories].map(([slideId, history]) => ({
        slideId,
        history: history.snapshot(),
      })),
    } satisfies PersistedShape);
    saving = saving.catch(() => {}).then(() => writeSnapshot(file, body));
    return saving;
  };

  const scheduleSave = () => {
    if (!opts.file || closed) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void save().catch((error) => {
        console.error('[open-slide] failed to save slide documents:', error);
      });
    }, SAVE_DEBOUNCE_MS);
  };

  const ensureHistory = (slideId: string): SlideHistory => {
    assertOpen();
    assertSlideId(slideId);
    const existing = histories.get(slideId);
    if (existing) return existing;
    if (histories.size >= MAX_DOCUMENTS) throw new Error('slide document limit reached');
    const history = new SlideHistory(createSlideDocument(slideId), MAX_HISTORY);
    histories.set(slideId, history);
    const document = cloneSlideDocument(history.document);
    emit({
      type: 'document',
      slideId,
      document,
      render: renderSlide(document),
      diff: diffSlideRender(null, document),
      baseVersion: null,
      baseRev: null,
      canUndo: false,
      canRedo: false,
    });
    scheduleSave();
    return history;
  };

  function ensure(slideId: string): LiveSlideDocumentSnapshot {
    return snapshot(ensureHistory(slideId));
  }

  function get(slideId: string): LiveSlideDocumentSnapshot | null {
    const history = histories.get(slideId);
    return history ? snapshot(history) : null;
  }

  function list(): LiveSlideDocumentSnapshot[] {
    return [...histories.values()].map(snapshot);
  }

  function apply(slideId: string, patch: SlidePatch): SlideDocumentMutationResult {
    assertOpen();
    assertSlideId(slideId);
    const existing = histories.get(slideId);
    if (!existing && histories.size >= MAX_DOCUMENTS) throw new Error('slide document limit reached');
    const history = existing ?? new SlideHistory(createSlideDocument(slideId), MAX_HISTORY);
    const previous = history.document;
    const baseRev = rev;
    const result = history.commit(patch);
    if (!result.ok) return result;
    if (!existing) histories.set(slideId, history);
    if (result.duplicate) {
      if (!existing) scheduleSave();
      return { ok: true, snapshot: snapshot(history), duplicate: true };
    }
    const next = history.document;
    const document = cloneSlideDocument(next);
    emit({
      type: 'document',
      slideId,
      document,
      render: renderSlide(document),
      diff: diffSlideRender(previous, next),
      baseVersion: previous.version,
      baseRev,
      canUndo: history.canUndo(),
      canRedo: history.canRedo(),
    });
    scheduleSave();
    return { ok: true, snapshot: snapshot(history), duplicate: false };
  }

  function undo(slideId: string): LiveSlideDocumentSnapshot | null {
    assertOpen();
    assertSlideId(slideId);
    const history = histories.get(slideId);
    if (!history) return null;
    const previous = history.document;
    const baseRev = rev;
    const next = history.undo();
    if (!next) return null;
    const document = cloneSlideDocument(next);
    emit({
      type: 'document',
      slideId,
      document,
      render: renderSlide(document),
      diff: diffSlideRender(previous, next),
      baseVersion: previous.version,
      baseRev,
      canUndo: history.canUndo(),
      canRedo: history.canRedo(),
    });
    scheduleSave();
    return snapshot(history);
  }

  function redo(slideId: string): LiveSlideDocumentSnapshot | null {
    assertOpen();
    assertSlideId(slideId);
    const history = histories.get(slideId);
    if (!history) return null;
    const previous = history.document;
    const baseRev = rev;
    const next = history.redo();
    if (!next) return null;
    const document = cloneSlideDocument(next);
    emit({
      type: 'document',
      slideId,
      document,
      render: renderSlide(document),
      diff: diffSlideRender(previous, next),
      baseVersion: previous.version,
      baseRev,
      canUndo: history.canUndo(),
      canRedo: history.canRedo(),
    });
    scheduleSave();
    return snapshot(history);
  }

  function remove(slideId: string): boolean {
    assertOpen();
    assertSlideId(slideId);
    if (!histories.delete(slideId)) return false;
    emit({ type: 'document-removed', slideId });
    scheduleSave();
    return true;
  }

  function subscribe(listener: SlideDocumentListener): () => void {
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

  function close(): Promise<void> {
    closePromise ??= (async () => {
      const last = flush();
      closed = true;
      await last;
    })();
    return closePromise;
  }

  return {
    ensure,
    get,
    list,
    apply,
    undo,
    redo,
    remove,
    subscribe,
    flush,
    close,
    rev: () => rev,
  };
}

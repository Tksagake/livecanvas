import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveSlideDocumentSnapshot } from '../../../live/types';
import { applyRenderDiff } from '../../../slide-patch/index';
import type { SlidePatch } from '../../../slide-patch/types';
import {
  applySlideDocumentPatch,
  loadSlideDocument,
  redoSlideDocument,
  subscribeLiveSlideEvents,
  undoSlideDocument,
} from './use-live-session';

const available = import.meta.env.DEV && typeof window !== 'undefined';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useSlideDocument(slideId: string | null) {
  const [snapshot, setSnapshot] = useState<LiveSlideDocumentSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);

  const applySnapshot = useCallback((next: LiveSlideDocumentSnapshot) => {
    setSnapshot((current) => (!current || next.rev >= current.rev ? next : current));
  }, []);

  const load = useCallback(async (): Promise<LiveSlideDocumentSnapshot | null> => {
    if (!slideId || !available) {
      setSnapshot(null);
      setLoading(false);
      return null;
    }
    const currentSequence = ++sequence.current;
    setLoading(true);
    try {
      const next = await loadSlideDocument(slideId);
      if (next && sequence.current === currentSequence) applySnapshot(next);
      return next;
    } catch (cause) {
      if (sequence.current === currentSequence) setError(errorMessage(cause));
      return null;
    } finally {
      if (sequence.current === currentSequence) setLoading(false);
    }
  }, [slideId, applySnapshot]);

  useEffect(() => {
    sequence.current += 1;
    setSnapshot(null);
    setError(null);
    if (!slideId || !available) {
      setLoading(false);
      return;
    }

    const release = subscribeLiveSlideEvents((event) => {
      if (event.type === 'resync') {
        void load();
        return;
      }
      if (event.slideId !== slideId) return;
      if (event.type === 'error') {
        setError(event.error.message);
        return;
      }
      if (event.type === 'document-removed') {
        setSnapshot((current) => (current?.slideId === slideId ? null : current));
        return;
      }
      setSnapshot((current) => {
        if (current && event.rev !== undefined && event.rev <= current.rev) return current;
        let render = event.render;
        if (current && current.document.version === event.baseVersion) {
          try {
            render = applyRenderDiff(current.render, event.diff);
          } catch {
            // A full snapshot is authoritative if a diff cannot be applied.
          }
        }
        return {
          slideId: event.slideId,
          document: event.document,
          render,
          canUndo: event.canUndo,
          canRedo: event.canRedo,
          rev: event.rev ?? current?.rev ?? 0,
        };
      });
      setError(null);
    });
    void load();
    return () => {
      sequence.current += 1;
      release();
    };
  }, [slideId, load]);

  const applyPatch = useCallback(
    async (patch: SlidePatch): Promise<LiveSlideDocumentSnapshot> => {
      if (!slideId) throw new Error('missing slide id');
      try {
        const next = await applySlideDocumentPatch(slideId, patch);
        applySnapshot(next);
        setError(null);
        return next;
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      }
    },
    [slideId, applySnapshot],
  );

  const undo = useCallback(async (): Promise<LiveSlideDocumentSnapshot> => {
    if (!slideId) throw new Error('missing slide id');
    try {
      const next = await undoSlideDocument(slideId);
      applySnapshot(next);
      setError(null);
      return next;
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }, [slideId, applySnapshot]);

  const redo = useCallback(async (): Promise<LiveSlideDocumentSnapshot> => {
    if (!slideId) throw new Error('missing slide id');
    try {
      const next = await redoSlideDocument(slideId);
      applySnapshot(next);
      setError(null);
      return next;
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }, [slideId, applySnapshot]);

  return { snapshot, error, loading, applyPatch, undo, redo, reload: load };
}

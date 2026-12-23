import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveSlideDocumentSnapshot } from '../../../live/types';
import type { SlidePatch } from '../../../slide-patch/types';
import { applySlideDocumentChange, shouldApplySlideSnapshot } from './slide-document-state';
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
  const selectedSlide = useRef(slideId);
  selectedSlide.current = slideId;

  const applySnapshot = useCallback((next: LiveSlideDocumentSnapshot) => {
    if (selectedSlide.current !== next.slideId) return;
    setSnapshot((current) =>
      shouldApplySlideSnapshot(selectedSlide.current, current, next) ? next : current,
    );
  }, []);

  const load = useCallback(async (): Promise<LiveSlideDocumentSnapshot | null> => {
    if (!slideId || !available) {
      setSnapshot(null);
      setLoading(false);
      return null;
    }
    const currentSequence = ++sequence.current;
    const isCurrent = () =>
      sequence.current === currentSequence && selectedSlide.current === slideId;
    setLoading(true);
    try {
      const next = await loadSlideDocument(slideId);
      if (next && isCurrent()) applySnapshot(next);
      return next;
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause));
      return null;
    } finally {
      if (isCurrent()) setLoading(false);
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
        setSnapshot((current) => {
          if (current && event.rev !== undefined && event.rev <= current.rev) return current;
          return current?.slideId === slideId ? null : current;
        });
        return;
      }
      setSnapshot((current) => applySlideDocumentChange(current, event));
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
      const requestSequence = ++sequence.current;
      const isCurrent = () =>
        sequence.current === requestSequence && selectedSlide.current === slideId;
      setLoading(false);
      try {
        const next = await applySlideDocumentPatch(slideId, patch);
        if (isCurrent()) {
          applySnapshot(next);
          setError(null);
        }
        return next;
      } catch (cause) {
        if (isCurrent()) setError(errorMessage(cause));
        throw cause;
      }
    },
    [slideId, applySnapshot],
  );

  const undo = useCallback(async (): Promise<LiveSlideDocumentSnapshot> => {
    if (!slideId) throw new Error('missing slide id');
    const requestSequence = ++sequence.current;
    const isCurrent = () =>
      sequence.current === requestSequence && selectedSlide.current === slideId;
    setLoading(false);
    try {
      const next = await undoSlideDocument(slideId);
      if (isCurrent()) {
        applySnapshot(next);
        setError(null);
      }
      return next;
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause));
      throw cause;
    }
  }, [slideId, applySnapshot]);

  const redo = useCallback(async (): Promise<LiveSlideDocumentSnapshot> => {
    if (!slideId) throw new Error('missing slide id');
    const requestSequence = ++sequence.current;
    const isCurrent = () =>
      sequence.current === requestSequence && selectedSlide.current === slideId;
    setLoading(false);
    try {
      const next = await redoSlideDocument(slideId);
      if (isCurrent()) {
        applySnapshot(next);
        setError(null);
      }
      return next;
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause));
      throw cause;
    }
  }, [slideId, applySnapshot]);

  return { snapshot, error, loading, applyPatch, undo, redo, reload: load };
}

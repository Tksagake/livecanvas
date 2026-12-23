import type { LiveSlideDocumentEvent, LiveSlideDocumentSnapshot } from '../../../live/types';
import { applyRenderDiff } from '../../../slide-patch/index';

export type LiveSlideDocumentChange = Extract<LiveSlideDocumentEvent, { type: 'document' }>;

export function shouldApplySlideSnapshot(
  selectedSlideId: string | null,
  current: LiveSlideDocumentSnapshot | null,
  next: LiveSlideDocumentSnapshot,
): boolean {
  if (selectedSlideId !== next.slideId) return false;
  return !current || next.rev >= current.rev;
}

/** Reduce one document event without ever guessing across a revision gap. */
export function applySlideDocumentChange(
  current: LiveSlideDocumentSnapshot | null,
  event: LiveSlideDocumentChange,
): LiveSlideDocumentSnapshot {
  if (current && event.rev !== undefined && event.rev <= current.rev) return current;

  let render = event.render;
  if (current && event.baseRev === current.rev && current.document.version === event.baseVersion) {
    try {
      render = applyRenderDiff(current.render, event.diff);
    } catch {
      // The full event render is authoritative if a diff cannot be applied.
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
}

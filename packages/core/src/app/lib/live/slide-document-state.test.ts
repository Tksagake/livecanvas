import { describe, expect, it } from 'vitest';
import type { LiveSlideDocumentSnapshot } from '../../../live/types';
import {
  applySlidePatch,
  createSlideDocument,
  diffSlideRender,
  renderSlide,
  SLIDE_PATCH_PROTOCOL_VERSION,
  type SlideDocument,
  type SlidePatch,
} from '../../../slide-patch/index';
import { applySlideDocumentChange, shouldApplySlideSnapshot } from './slide-document-state';

function patch(patchId: string, text: string): SlidePatch {
  return {
    protocolVersion: SLIDE_PATCH_PROTOCOL_VERSION,
    patchId,
    baseVersion: 0,
    actor: 'ai',
    complete: true,
    operations: [
      {
        id: `operation-${patchId}`,
        kind: 'add',
        component: { id: `note-${patchId}`, kind: 'text', props: { text }, owner: 'ai' },
      },
    ],
  };
}

function nextDocument(document: SlideDocument, value: SlidePatch): SlideDocument {
  const result = applySlidePatch(document, value);
  if (!result.ok) throw new Error(result.error.message);
  return result.document;
}

function snapshot(document: SlideDocument, rev: number): LiveSlideDocumentSnapshot {
  return {
    slideId: document.slideId,
    document,
    render: renderSlide(document),
    canUndo: false,
    canRedo: false,
    rev,
  };
}

function change(
  previous: SlideDocument,
  next: SlideDocument,
  baseRev: number,
  rev: number,
): Parameters<typeof applySlideDocumentChange>[1] {
  return {
    type: 'document',
    slideId: next.slideId,
    document: next,
    render: renderSlide(next),
    diff: diffSlideRender(previous, next),
    baseVersion: previous.version,
    baseRev,
    canUndo: true,
    canRedo: false,
    rev,
  };
}

describe('slide document browser state', () => {
  it('applies a diff only from the exact base revision', () => {
    const initial = createSlideDocument('deck');
    const next = nextDocument(initial, patch('one', 'First'));
    const current = snapshot(initial, 4);
    const result = applySlideDocumentChange(current, change(initial, next, 4, 5));

    expect(result.render).toEqual(renderSlide(next));
    expect(result.rev).toBe(5);
  });

  it('uses the full render after a revision gap instead of a branch-mismatched diff', () => {
    const initial = createSlideDocument('deck');
    const next = nextDocument(initial, patch('one', 'Expected'));
    const other = nextDocument(initial, patch('two', 'Wrong branch'));
    const current = snapshot(initial, 4);
    const event = { ...change(initial, next, 5, 6), diff: diffSlideRender(initial, other) };

    expect(applySlideDocumentChange(current, event).render).toEqual(renderSlide(next));
  });

  it('ignores stale events and snapshots for another selected slide', () => {
    const initial = createSlideDocument('deck');
    const next = nextDocument(initial, patch('one', 'First'));
    const current = snapshot(initial, 4);
    const event = change(initial, next, 4, 4);

    expect(applySlideDocumentChange(current, event)).toBe(current);
    expect(shouldApplySlideSnapshot('deck', current, { ...current, slideId: 'other' })).toBe(false);
    expect(shouldApplySlideSnapshot('deck', current, { ...current, rev: 3 })).toBe(false);
    expect(shouldApplySlideSnapshot('deck', current, { ...current, rev: 5 })).toBe(true);
  });
});

import { applySlidePatch } from './protocol.ts';
import type { SlideDocument, SlidePatch, SlidePatchResult } from './types.ts';

export type SlideHistorySnapshot = {
  current: SlideDocument;
  past: SlideDocument[];
  future: SlideDocument[];
  seenPatchIds: string[];
};

export class SlideHistory {
  private past: SlideDocument[] = [];
  private future: SlideDocument[] = [];
  private seenPatchIds: Set<string>;

  constructor(
    private current: SlideDocument,
    private historyLimit = 100,
  ) {
    if (!Number.isSafeInteger(historyLimit) || historyLimit < 1)
      throw new Error('invalid history limit');
    this.seenPatchIds = new Set(current.appliedPatchIds);
  }

  get document(): SlideDocument {
    return this.current;
  }

  snapshot(): SlideHistorySnapshot {
    return {
      current: this.current,
      past: [...this.past],
      future: [...this.future],
      seenPatchIds: [...this.seenPatchIds],
    };
  }

  static fromSnapshot(snapshot: SlideHistorySnapshot, historyLimit = 100): SlideHistory {
    const history = new SlideHistory(snapshot.current, historyLimit);
    history.past = [...snapshot.past].slice(-historyLimit);
    history.future = [...snapshot.future];
    history.seenPatchIds = new Set(snapshot.seenPatchIds);
    for (const document of [snapshot.current, ...history.past, ...history.future]) {
      for (const patchId of document.appliedPatchIds) history.seenPatchIds.add(patchId);
    }
    return history;
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  commit(patch: SlidePatch): SlidePatchResult {
    if (this.seenPatchIds.has(patch.patchId))
      return { ok: true, document: this.current, duplicate: true };
    const result = applySlidePatch(this.current, patch);
    if (!result.ok) return result;
    this.seenPatchIds.add(patch.patchId);
    if (result.duplicate) return result;
    this.past.push(this.current);
    if (this.past.length > this.historyLimit) this.past.shift();
    this.current = result.document;
    this.future = [];
    return result;
  }

  undo(): SlideDocument | null {
    const previous = this.past.pop();
    if (!previous) return null;
    this.future.push(this.current);
    this.current = previous;
    return this.current;
  }

  redo(): SlideDocument | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(this.current);
    this.current = next;
    return this.current;
  }
}

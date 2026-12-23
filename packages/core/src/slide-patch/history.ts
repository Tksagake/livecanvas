import {
  applySlidePatch,
  slidePatchFingerprint,
  validateSlidePatch,
} from './protocol.ts';
import type { SlideDocument, SlidePatch, SlidePatchResult } from './types.ts';

export type SlideHistorySnapshot = {
  current: SlideDocument;
  past: SlideDocument[];
  future: SlideDocument[];
  seenPatchIds: string[];
  /** Fingerprints let replayed IDs reject changed payloads after a restart. */
  patchFingerprints?: Record<string, string>;
};

export class SlideHistory {
  private past: SlideDocument[] = [];
  private future: SlideDocument[] = [];
  private seenPatchIds: Set<string>;
  private patchFingerprints = new Map<string, string>();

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
      patchFingerprints: Object.fromEntries(this.patchFingerprints),
    };
  }

  static fromSnapshot(snapshot: SlideHistorySnapshot, historyLimit = 100): SlideHistory {
    const history = new SlideHistory(snapshot.current, historyLimit);
    history.past = [...snapshot.past].slice(-historyLimit);
    history.future = [...snapshot.future];
    history.seenPatchIds = new Set(snapshot.seenPatchIds);
    history.patchFingerprints = new Map(Object.entries(snapshot.patchFingerprints ?? {}));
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
    const validation = validateSlidePatch(patch);
    if (validation) return validation;
    const fingerprint = slidePatchFingerprint(patch);
    const knownFingerprint = this.patchFingerprints.get(patch.patchId);
    if (knownFingerprint !== undefined && knownFingerprint !== fingerprint) {
      return {
        ok: false,
        error: {
          code: 'invalid_patch',
          message: `patch id ${patch.patchId} was already used with different content`,
        },
      };
    }
    if (this.seenPatchIds.has(patch.patchId)) {
      if (knownFingerprint === undefined) {
        return {
          ok: false,
          error: {
            code: 'invalid_patch',
            message: `patch id ${patch.patchId} has no recorded fingerprint`,
          },
        };
      }
      return { ok: true, document: this.current, duplicate: true };
    }
    const result = applySlidePatch(this.current, patch);
    if (!result.ok) return result;
    this.seenPatchIds.add(patch.patchId);
    this.patchFingerprints.set(patch.patchId, fingerprint);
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

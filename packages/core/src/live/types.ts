import type {
  RenderDiff,
  RenderedSlide,
  SlideDocument,
} from '../slide-patch/types.ts';

export const LIVE_SESSION_STATUSES = ['preparing', 'live', 'ended'] as const;
export const LIVE_SESSION_EVENT = 'open-slide:live-session';

export type LiveSessionStatus = (typeof LIVE_SESSION_STATUSES)[number];

export type LiveDeckSession = {
  id: string;
  title: string;
  topic: string | null;
  themeId: string | null;
  status: LiveSessionStatus;
  activeSlideId: string | null;
  /** Global composition pause. Listening and context collection are independent. */
  aiPaused: boolean;
  /** Whether the presenter has explicitly enabled microphone capture. */
  listening: boolean;
  /** Per-slide freeze state; frozen slides remain protected while navigating. */
  frozenSlides: Record<string, boolean>;
  createdAt: string;
  updatedAt: string;
};

export type LiveDeckSessionSummary = Omit<LiveDeckSession, 'frozenSlides'>;

export type LiveSessionEvent =
  | { type: 'session'; session: LiveDeckSession }
  | { type: 'session-removed'; sessionId: string };

export type LiveSessionSnapshot<T> = T & { rev: number };

export function liveSessionSummary(session: LiveDeckSession): LiveDeckSessionSummary {
  const { frozenSlides: _frozenSlides, ...summary } = session;
  return summary;
}

export const LIVE_SLIDE_EVENT = 'open-slide:live-slide';

export type LiveSlideDocumentSnapshot = {
  slideId: string;
  document: SlideDocument;
  render: RenderedSlide;
  canUndo: boolean;
  canRedo: boolean;
  /** Revision of the shared slide-document store, not the document version. */
  rev: number;
};

export type LiveSlideDocumentEvent = (
  | {
      type: 'document';
      slideId: string;
      document: SlideDocument;
      render: RenderedSlide;
      diff: RenderDiff;
      /** Version of the document the diff was generated from. */
      baseVersion: number | null;
      /** Store revision of the snapshot the diff was generated from. */
      baseRev: number | null;
      canUndo: boolean;
      canRedo: boolean;
    }
  | { type: 'document-removed'; slideId: string }
) & { rev?: number };

export type LiveSlideDocumentError = {
  type: 'error';
  slideId: string;
  patchId?: string;
  error: { code: string; message: string };
  rev?: number;
};

export type LiveSlideClientEvent =
  | LiveSlideDocumentEvent
  | LiveSlideDocumentError
  | { type: 'resync' };

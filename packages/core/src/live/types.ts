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
  | { type: 'session'; session: LiveDeckSessionSummary }
  | { type: 'session-removed'; sessionId: string };

export type LiveSessionSnapshot<T> = T & { rev: number };

export function liveSessionSummary(session: LiveDeckSession): LiveDeckSessionSummary {
  const { frozenSlides: _frozenSlides, ...summary } = session;
  return summary;
}

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLiveSessionStore } from './store.ts';
import type { LiveSessionEvent } from './types.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'livecanvas-session-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createLiveSessionStore', () => {
  it('creates a preparing session with safe defaults and emits revisioned events', () => {
    const store = createLiveSessionStore({ file: null });
    const events: (LiveSessionEvent & { rev: number })[] = [];
    store.subscribe((event) => events.push(event));

    const session = store.create({ topic: 'Kenyan music', themeId: 'editorial' });
    expect(session).toMatchObject({
      title: 'Untitled Live Deck',
      topic: 'Kenyan music',
      themeId: 'editorial',
      status: 'preparing',
      activeSlideId: null,
      aiPaused: false,
      listening: false,
      frozenSlides: {},
    });
    expect(store.list()).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(['session']);
    expect(events[0].rev).toBe(1);
    expect(store.rev()).toBe(1);
  });

  it('updates presenter and slide state without exposing mutable freeze state in summaries', () => {
    const store = createLiveSessionStore({ file: null });
    const session = store.create();
    store.update(session.id, {
      status: 'live',
      activeSlideId: 'opening',
      aiPaused: true,
      listening: true,
      frozenSlides: { opening: true },
    });

    expect(store.get(session.id)).toMatchObject({
      status: 'live',
      activeSlideId: 'opening',
      aiPaused: true,
      listening: true,
      frozenSlides: { opening: true },
    });
    expect(store.list()[0]).not.toHaveProperty('frozenSlides');
  });

  it('persists and recovers sessions after store recreation', async () => {
    const file = path.join(dir, 'live-sessions.json');
    const store = createLiveSessionStore({ file });
    const session = store.create({ title: 'My talk', topic: 'Music education' });
    store.update(session.id, { status: 'live', activeSlideId: 'intro', frozenSlides: { intro: true } });
    await store.flush();

    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ version: 1 });

    const recovered = createLiveSessionStore({ file });
    expect(recovered.get(session.id)).toMatchObject({
      title: 'My talk',
      topic: 'Music education',
      status: 'live',
      activeSlideId: 'intro',
      frozenSlides: { intro: true },
    });
  });

  it('keeps the latest state when writes overlap', async () => {
    const file = path.join(dir, 'live-sessions.json');
    const store = createLiveSessionStore({ file });
    const session = store.create();
    const first = store.flush();
    store.update(session.id, { title: 'Latest title' });
    await Promise.all([first, store.flush(), store.flush()]);
    expect(createLiveSessionStore({ file }).get(session.id)?.title).toBe('Latest title');
  });

  it('removes sessions and emits a removal event', () => {
    const store = createLiveSessionStore({ file: null });
    const session = store.create();
    const events: (LiveSessionEvent & { rev: number })[] = [];
    store.subscribe((event) => events.push(event));
    expect(store.remove(session.id)).toBe(true);
    expect(store.remove(session.id)).toBe(false);
    expect(store.get(session.id)).toBeNull();
    expect(events[0]).toMatchObject({ type: 'session-removed', sessionId: session.id, rev: 2 });
  });

  it('closes without allowing later changes to overwrite the final snapshot', async () => {
    const file = path.join(dir, 'live-sessions.json');
    const store = createLiveSessionStore({ file });
    const session = store.create();
    await store.close();
    store.update(session.id, { title: 'After close' });
    await store.flush();
    expect(createLiveSessionStore({ file }).get(session.id)?.title).toBe('Untitled Live Deck');
  });
});

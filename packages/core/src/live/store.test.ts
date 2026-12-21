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
    expect(events[0]).toMatchObject({ type: 'session', session: { frozenSlides: {} } });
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

    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ version: 2, revision: 2 });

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
    expect(() => store.update(session.id, { title: 'After close' })).toThrow(/closed/);
    await store.flush();
    expect(createLiveSessionStore({ file }).get(session.id)?.title).toBe('Untitled Live Deck');
  });
});


describe('session revision recovery', () => {
  it('restores the event revision after restarting the store', async () => {
    const file = path.join(dir, 'revisioned-sessions.json');
    const first = createLiveSessionStore({ file });
    const session = first.create();
    first.update(session.id, { frozenSlides: { opening: true } });
    await first.flush();
    const previousRevision = first.rev();
    const recovered = createLiveSessionStore({ file });
    expect(recovered.rev()).toBe(previousRevision);
    recovered.update(session.id, { aiPaused: true });
    expect(recovered.rev()).toBe(previousRevision + 1);
    expect(recovered.get(session.id)?.frozenSlides).toEqual({ opening: true });
    await recovered.close();
    await first.close();
  });

  it('preserves and rejects malformed persisted data instead of silently starting empty', async () => {
    const file = path.join(dir, 'corrupt-sessions.json');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(file, '{not-json', 'utf8');
    expect(() => createLiveSessionStore({ file })).toThrow(/original file was preserved/);
    expect(await readFile(file, 'utf8')).toBe('{not-json');
  });

  it('surfaces persistence failures from flush and shutdown', async () => {
    const blockedParent = path.join(dir, 'not-a-directory');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(blockedParent, 'file');
    const store = createLiveSessionStore({ file: path.join(blockedParent, 'sessions.json') });
    store.create();
    await expect(store.flush()).rejects.toThrow();
    await expect(store.close()).rejects.toThrow();
  });

  it('returns defensive copies so callers cannot mutate stored freeze state', () => {
    const store = createLiveSessionStore({ file: null });
    const session = store.create();
    const external = store.get(session.id)!;
    external.frozenSlides.opening = true;
    expect(store.get(session.id)?.frozenSlides).toEqual({});
  });
});

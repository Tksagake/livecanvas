import { describe, expect, it } from 'vitest';
import {
  applyRenderDiff,
  applySlidePatch,
  type ContentOwner,
  createSlideDocument,
  diffSlideRender,
  renderSlide,
  SLIDE_PATCH_PROTOCOL_VERSION,
  type SlideComponent,
  type SlideDocument,
  SlideHistory,
  type SlidePatch,
  type SlidePatchOperation,
  type SlidePatchResult,
} from './index.ts';

let nextId = 0;

function id(prefix: string): string {
  nextId += 1;
  return `${prefix}-${nextId}`;
}

function text(
  componentId: string,
  owner: ContentOwner = 'presenter',
  value = componentId,
): SlideComponent {
  return { id: componentId, kind: 'text', props: { text: value }, owner };
}

function group(
  componentId: string,
  owner: ContentOwner = 'presenter',
  children: SlideComponent[] = [],
): SlideComponent {
  return { id: componentId, kind: 'group', props: {}, owner, children };
}

function makeDocument(children: SlideComponent[] = [text('title')]): SlideDocument {
  return createSlideDocument('deck', group('root', 'presenter', children));
}

function makePatch(
  document: SlideDocument,
  operations: SlidePatchOperation[],
  overrides: Partial<SlidePatch> = {},
): SlidePatch {
  return {
    protocolVersion: SLIDE_PATCH_PROTOCOL_VERSION,
    patchId: id('patch'),
    baseVersion: document.version,
    actor: 'ai',
    complete: true,
    operations,
    ...overrides,
  };
}

function unwrap(result: SlidePatchResult): SlideDocument {
  if (!result.ok) throw new Error(result.error.message);
  return result.document;
}

function snapshot(document: SlideDocument): SlideDocument {
  return JSON.parse(JSON.stringify(document)) as SlideDocument;
}

describe('SlidePatch protocol', () => {
  it('applies add, update, and reorder operations without mutating the input', () => {
    const document = makeDocument([text('title', 'presenter', 'Hello')]);
    const before = snapshot(document);
    const next = unwrap(
      applySlidePatch(
        document,
        makePatch(document, [
          { id: id('op'), kind: 'add', component: text('ai-note', 'ai', 'Draft'), index: 1 },
          { id: id('op'), kind: 'update', componentId: 'ai-note', props: { text: 'Ready' } },
          { id: id('op'), kind: 'reorder', componentId: 'ai-note', index: 0 },
        ]),
      ),
    );

    expect(next.version).toBe(1);
    expect(next.root.children?.map((component) => component.id)).toEqual(['ai-note', 'title']);
    expect(next.root.children?.[0].props.text).toBe('Ready');
    expect(document).toEqual(before);
  });

  it('rejects ownership violations and malformed AI operations atomically', () => {
    const document = makeDocument([text('title')]);
    const before = snapshot(document);
    const ownership = applySlidePatch(
      document,
      makePatch(document, [
        { id: id('op'), kind: 'update', componentId: 'title', props: { text: 'AI edit' } },
      ]),
    );
    expect(ownership).toMatchObject({ ok: false, error: { code: 'ownership_violation' } });

    const malformed = applySlidePatch(
      document,
      makePatch(document, [
        {
          id: id('op'),
          kind: 'add',
          component: { ...text('bad', 'ai'), props: { value: Number.NaN } },
        },
      ]),
    );
    expect(malformed).toMatchObject({ ok: false, error: { code: 'invalid_operation' } });

    const duplicate = applySlidePatch(
      document,
      makePatch(document, [
        { id: 'same-operation', kind: 'add', component: text('one', 'ai') },
        { id: 'same-operation', kind: 'add', component: text('two', 'ai') },
      ]),
    );
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'invalid_operation' } });
    expect(document).toEqual(before);
  });

  it('rejects AI structural changes to presenter-owned parents', () => {
    const document = createSlideDocument(
      'deck',
      group('root', 'presenter', [
        group('presenter-group', 'presenter', [text('ai-child', 'ai')]),
        group('ai-group', 'ai'),
      ]),
    );
    const before = snapshot(document);
    const removal = applySlidePatch(
      document,
      makePatch(document, [{ id: id('op'), kind: 'remove', componentId: 'ai-child' }]),
    );
    expect(removal).toMatchObject({ ok: false, error: { code: 'ownership_violation' } });

    const move = applySlidePatch(
      document,
      makePatch(document, [
        {
          id: id('op'),
          kind: 'reorder',
          componentId: 'ai-child',
          parentId: 'ai-group',
          index: 0,
        },
      ]),
    );
    expect(move).toMatchObject({ ok: false, error: { code: 'ownership_violation' } });
    expect(document).toEqual(before);
  });

  it('validates a supplied root before cloning it', () => {
    const malformed = {
      ...group('root'),
      children: null,
    } as unknown as SlideComponent;
    expect(() => createSlideDocument('deck', malformed)).toThrow('invalid children');
    expect(() =>
      createSlideDocument('deck', group('root', 'presenter', [
        { ...text('not-a-group'), children: [text('child')] },
      ])),
    ).toThrow('not a group');
  });

  it('handles version conflicts, duplicate patches, and incomplete output', () => {
    const document = makeDocument();
    const patch = makePatch(
      document,
      [{ id: id('op'), kind: 'add', component: text('ai-note', 'ai') }],
      { patchId: 'patch-once' },
    );
    const first = unwrap(applySlidePatch(document, patch));
    expect(first.version).toBe(1);

    const duplicate = applySlidePatch(first, patch);
    expect(duplicate).toMatchObject({ ok: true, duplicate: true });
    expect(duplicate.ok && duplicate.document.version).toBe(1);

    const stale = applySlidePatch(
      first,
      makePatch(first, [{ id: id('op'), kind: 'add', component: text('other', 'ai') }], {
        baseVersion: 0,
      }),
    );
    expect(stale).toMatchObject({ ok: false, error: { code: 'version_conflict' } });

    const incompletePatch = makePatch(
      first,
      [{ id: id('op'), kind: 'add', component: text('other', 'ai') }],
      { complete: false, patchId: 'incomplete-patch' },
    );
    expect(applySlidePatch(first, incompletePatch)).toMatchObject({
      ok: false,
      error: { code: 'incomplete_patch' },
    });
    expect(first.version).toBe(1);

    const completed = unwrap(applySlidePatch(first, { ...incompletePatch, complete: true }));
    expect(completed.version).toBe(2);
  });

  it('does not commit earlier operations when a later operation fails', () => {
    const document = makeDocument();
    const before = snapshot(document);
    const result = applySlidePatch(
      document,
      makePatch(document, [
        { id: id('op'), kind: 'add', component: text('valid', 'ai') },
        { id: id('op'), kind: 'remove', componentId: 'missing' },
      ]),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(document).toEqual(before);
  });

  it('supports nested moves and rejects cycles', () => {
    const document = createSlideDocument(
      'deck',
      group('root', 'presenter', [
        group('a', 'presenter', [group('nested'), text('a-text')]),
        group('b', 'presenter', [text('b-text')]),
      ]),
    );
    const moved = unwrap(
      applySlidePatch(
        document,
        makePatch(
          document,
          [{ id: id('op'), kind: 'reorder', componentId: 'a-text', parentId: 'b', index: 0 }],
          { actor: 'presenter' },
        ),
      ),
    );

    expect(moved.root.children?.[0].children?.map((component) => component.id)).toEqual(['nested']);
    expect(moved.root.children?.[1].children?.map((component) => component.id)).toEqual([
      'a-text',
      'b-text',
    ]);

    const cycle = applySlidePatch(
      moved,
      makePatch(
        moved,
        [{ id: id('op'), kind: 'reorder', componentId: 'a', parentId: 'nested', index: 0 }],
        { actor: 'presenter' },
      ),
    );
    expect(cycle).toMatchObject({ ok: false, error: { code: 'cycle' } });
  });

  it('rejects malformed operation entries without throwing', () => {
    const document = makeDocument();
    const patch = makePatch(document, []);
    const result = applySlidePatch(document, {
      ...patch,
      operations: [null],
    } as unknown as SlidePatch);
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_operation' } });
  });
});

describe('SlideHistory', () => {
  it('supports undo, redo, duplicate prevention, and branch invalidation', () => {
    const history = new SlideHistory(makeDocument());
    const first = makePatch(history.document, [
      { id: id('op'), kind: 'add', component: text('ai-note', 'ai') },
    ]);
    expect(history.commit(first).ok).toBe(true);
    expect(
      history.commit(
        makePatch(history.document, [
          { id: id('op'), kind: 'update', componentId: 'ai-note', props: { text: 'Updated' } },
        ]),
      ).ok,
    ).toBe(true);
    expect(history.document.version).toBe(2);

    expect(history.undo()?.version).toBe(1);
    expect(history.canRedo()).toBe(true);
    expect(history.redo()?.version).toBe(2);
    history.undo();

    history.commit(
      makePatch(history.document, [{ id: id('op'), kind: 'add', component: text('other', 'ai') }]),
    );
    expect(history.canRedo()).toBe(false);
    expect(history.commit(first)).toMatchObject({ ok: true, duplicate: true });
    expect(history.document.version).toBe(2);
  });

  it('validates replayed patches and rejects changed payloads with the same id', () => {
    const history = new SlideHistory(makeDocument());
    const first = makePatch(history.document, [
      { id: id('op'), kind: 'add', component: text('ai-note', 'ai') },
    ]);
    expect(history.commit(first).ok).toBe(true);

    expect(history.commit({ ...first, complete: false })).toMatchObject({
      ok: false,
      error: { code: 'incomplete_patch' },
    });
    const changed = makePatch(
      history.document,
      [{ id: id('op'), kind: 'add', component: text('different', 'ai') }],
      { patchId: first.patchId },
    );
    expect(history.commit(changed)).toMatchObject({
      ok: false,
      error: { code: 'invalid_patch' },
    });

    const malformed = applySlidePatch(history.document, {
      ...first,
      operations: [null],
    } as unknown as SlidePatch);
    expect(malformed).toMatchObject({ ok: false, error: { code: 'invalid_operation' } });
  });

  it('does not trust an unverifiable legacy duplicate without a fingerprint', () => {
    const history = new SlideHistory(makeDocument());
    const patch = makePatch(history.document, [
      { id: id('op'), kind: 'add', component: text('ai-note', 'ai') },
    ]);
    expect(history.commit(patch).ok).toBe(true);
    const { patchFingerprints: _fingerprints, ...legacySnapshot } = history.snapshot();
    const legacy = SlideHistory.fromSnapshot(legacySnapshot);

    expect(legacy.commit(patch)).toMatchObject({
      ok: false,
      error: { code: 'invalid_patch' },
    });
  });

  it('allows a corrected patch after an incomplete attempt with the same id', () => {
    const history = new SlideHistory(makeDocument());
    const patch = makePatch(history.document, [
      { id: id('op'), kind: 'add', component: text('ai-note', 'ai') },
    ]);
    expect(history.commit({ ...patch, complete: false })).toMatchObject({
      ok: false,
      error: { code: 'incomplete_patch' },
    });
    expect(history.commit(patch).ok).toBe(true);
  });

  it('does not commit incomplete patches to history', () => {
    const history = new SlideHistory(makeDocument());
    const before = history.document;
    const result = history.commit(
      makePatch(before, [{ id: id('op'), kind: 'remove', componentId: 'title' }], {
        complete: false,
      }),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'incomplete_patch' } });
    expect(history.document).toBe(before);
    expect(history.canUndo()).toBe(false);
  });
});

describe('Slide renderer', () => {
  it('renders immutable snapshots and diffs only changed component data', () => {
    const document = makeDocument([text('title', 'presenter', 'Hello')]);
    const rendered = renderSlide(document);
    rendered.root.children[0].props.text = 'Changed outside';
    expect(document.root.children?.[0].props.text).toBe('Hello');

    const next = unwrap(
      applySlidePatch(
        document,
        makePatch(
          document,
          [{ id: id('op'), kind: 'update', componentId: 'title', props: { text: 'Updated' } }],
          { actor: 'presenter' },
        ),
      ),
    );
    expect(diffSlideRender(document, next).instructions).toEqual([
      {
        type: 'upsert',
        component: { id: 'title', kind: 'text', props: { text: 'Updated' }, owner: 'presenter' },
      },
    ]);
  });

  it('emits minimal instructions for add, reorder, and remove', () => {
    const document = makeDocument([text('a'), text('b')]);
    const added = unwrap(
      applySlidePatch(
        document,
        makePatch(document, [{ id: id('op'), kind: 'add', component: text('c', 'ai') }]),
      ),
    );
    expect(diffSlideRender(document, added).instructions).toEqual([
      { type: 'upsert', component: { id: 'c', kind: 'text', props: { text: 'c' }, owner: 'ai' } },
      { type: 'reorder', parentId: 'root', childIds: ['a', 'b', 'c'] },
    ]);

    const reordered = unwrap(
      applySlidePatch(
        added,
        makePatch(added, [{ id: id('op'), kind: 'reorder', componentId: 'c', index: 0 }]),
      ),
    );
    expect(diffSlideRender(added, reordered).instructions).toEqual([
      { type: 'reorder', parentId: 'root', childIds: ['c', 'a', 'b'] },
    ]);

    const removed = unwrap(
      applySlidePatch(
        reordered,
        makePatch(reordered, [{ id: id('op'), kind: 'remove', componentId: 'a' }], {
          actor: 'presenter',
        }),
      ),
    );
    expect(diffSlideRender(reordered, removed).instructions).toEqual([
      { type: 'remove', componentId: 'a' },
      { type: 'reorder', parentId: 'root', childIds: ['c', 'b'] },
    ]);
  });

  it('moves components between parents without removing or recreating them', () => {
    const document = createSlideDocument(
      'deck',
      group('root', 'presenter', [
        group('a', 'presenter', [text('a-text')]),
        group('b', 'presenter', [text('b-text')]),
      ]),
    );
    const next = unwrap(
      applySlidePatch(
        document,
        makePatch(
          document,
          [{ id: id('op'), kind: 'reorder', componentId: 'a-text', parentId: 'b', index: 0 }],
          { actor: 'presenter' },
        ),
      ),
    );

    expect(diffSlideRender(document, next).instructions).toEqual([
      { type: 'reorder', parentId: 'a', childIds: [] },
      { type: 'reorder', parentId: 'b', childIds: ['a-text', 'b-text'] },
    ]);
  });

  it('applies diffs to reproduce the next rendered snapshot', () => {
    const document = createSlideDocument(
      'deck',
      group('root', 'presenter', [
        group('a', 'presenter', [text('a-text')]),
        group('b', 'presenter', [text('b-text')]),
      ]),
    );
    const added = unwrap(
      applySlidePatch(
        document,
        makePatch(document, [{ id: id('op'), kind: 'add', component: text('c', 'ai') }]),
      ),
    );
    const moved = unwrap(
      applySlidePatch(
        added,
        makePatch(
          added,
          [{ id: id('op'), kind: 'reorder', componentId: 'a-text', parentId: 'b', index: 0 }],
          { actor: 'presenter' },
        ),
      ),
    );
    const removed = unwrap(
      applySlidePatch(
        moved,
        makePatch(moved, [{ id: id('op'), kind: 'remove', componentId: 'c' }]),
      ),
    );

    expect(applyRenderDiff(renderSlide(document), diffSlideRender(document, added))).toEqual(
      renderSlide(added),
    );
    expect(applyRenderDiff(renderSlide(added), diffSlideRender(added, moved))).toEqual(
      renderSlide(moved),
    );
    expect(applyRenderDiff(renderSlide(moved), diffSlideRender(moved, removed))).toEqual(
      renderSlide(removed),
    );
  });
});

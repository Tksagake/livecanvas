import { describe, expect, it } from 'vitest';
import {
  createSlidePatchOutputParser,
  parseSlidePatchOutput,
  SLIDE_PATCH_CLOSE_TAG,
  SLIDE_PATCH_OPEN_TAG,
  type SlidePatchOutputError,
} from './output.ts';
import type { SlidePatch } from './types.ts';

const patch: SlidePatch = {
  protocolVersion: 1,
  patchId: 'patch-1',
  baseVersion: 0,
  actor: 'ai',
  complete: true,
  operations: [
    {
      id: 'operation-1',
      kind: 'add',
      component: { id: 'note', kind: 'text', props: { text: 'Hello' }, owner: 'ai' },
    },
  ],
};

function envelope(value: SlidePatch = patch): string {
  return JSON.stringify({ slideId: 'deck', patch: value });
}

describe('SlidePatch output parser', () => {
  it('extracts complete envelopes from prose and multiple blocks', () => {
    const patches: SlidePatch[] = [];
    const errors: SlidePatchOutputError[] = [];
    parseSlidePatchOutput(
      `Before ${SLIDE_PATCH_OPEN_TAG}${envelope()}${SLIDE_PATCH_CLOSE_TAG} middle ${SLIDE_PATCH_OPEN_TAG}${envelope({ ...patch, patchId: 'patch-2' })}${SLIDE_PATCH_CLOSE_TAG} after`,
      {
        onPatch: (_slideId, value) => patches.push(value),
        onError: (error) => errors.push(error),
      },
    );

    expect(patches.map((value) => value.patchId)).toEqual(['patch-1', 'patch-2']);
    expect(errors).toEqual([]);
  });

  it('handles tags and JSON split across arbitrary deltas', () => {
    const patches: SlidePatch[] = [];
    const parser = createSlidePatchOutputParser({
      onPatch: (_slideId, value) => patches.push(value),
      onError: (error) => {
        throw new Error(error.message);
      },
    });
    const text = `${SLIDE_PATCH_OPEN_TAG}${envelope()}${SLIDE_PATCH_CLOSE_TAG}`;
    for (const character of text) parser.push(character);
    parser.finish();

    expect(patches).toEqual([patch]);
  });

  it('reports interrupted output without emitting a partial patch', () => {
    const patches: SlidePatch[] = [];
    const errors: SlidePatchOutputError[] = [];
    const parser = createSlidePatchOutputParser({
      onPatch: (_slideId, value) => patches.push(value),
      onError: (error) => errors.push(error),
    });
    parser.push(`${SLIDE_PATCH_OPEN_TAG}{"slideId":"deck","patchId":"patch-1"`);
    parser.finish();

    expect(patches).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'interrupted', slideId: 'deck', patchId: 'patch-1' });
  });

  it('does not mistake a closing tag inside a JSON string for the end', () => {
    const patches: SlidePatch[] = [];
    const value = {
      ...patch,
      operations: [
        {
          id: 'operation-1',
          kind: 'update' as const,
          componentId: 'note',
          props: { text: SLIDE_PATCH_CLOSE_TAG },
        },
      ],
    };
    parseSlidePatchOutput(`${SLIDE_PATCH_OPEN_TAG}${envelope(value)}${SLIDE_PATCH_CLOSE_TAG}`, {
      onPatch: (_slideId, parsed) => patches.push(parsed),
      onError: (error) => {
        throw new Error(error.message);
      },
    });

    expect(patches).toEqual([value]);
  });

  it('reports malformed blocks and continues with later valid blocks', () => {
    const patches: SlidePatch[] = [];
    const errors: SlidePatchOutputError[] = [];
    parseSlidePatchOutput(
      `${SLIDE_PATCH_OPEN_TAG}{bad${SLIDE_PATCH_CLOSE_TAG}${SLIDE_PATCH_OPEN_TAG}${envelope()}${SLIDE_PATCH_CLOSE_TAG}`,
      {
        onPatch: (_slideId, value) => patches.push(value),
        onError: (error) => errors.push(error),
      },
    );

    expect(errors.map((error) => error.code)).toEqual(['malformed_json']);
    expect(patches).toEqual([patch]);
  });

  it('bounds buffered output', () => {
    const errors: SlidePatchOutputError[] = [];
    const parser = createSlidePatchOutputParser({
      onPatch: () => {},
      onError: (error) => errors.push(error),
    });
    parser.push(`${SLIDE_PATCH_OPEN_TAG}${'x'.repeat(256 * 1024 + 1)}`);

    expect(errors.map((error) => error.code)).toEqual(['too_large']);
  });
});

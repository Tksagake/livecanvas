import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SLIDE_PATCH_PROTOCOL_VERSION, type SlidePatch } from '../slide-patch/index.ts';
import { createSlideDocumentStore } from './slide-documents.ts';

const directories: string[] = [];

async function directory(): Promise<string> {
  const value = await mkdtemp(path.join(tmpdir(), 'open-slide-documents-'));
  directories.push(value);
  return value;
}

function patch(baseVersion: number, patchId = 'patch-1'): SlidePatch {
  return {
    protocolVersion: SLIDE_PATCH_PROTOCOL_VERSION,
    patchId,
    baseVersion,
    actor: 'ai',
    complete: true,
    operations: [
      {
        id: 'operation-1',
        kind: 'add',
        component: {
          id: 'ai-note',
          kind: 'text',
          props: { text: 'Draft' },
          owner: 'ai',
        },
      },
    ],
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('slide document store', () => {
  it('applies patches idempotently and persists revisions and history', async () => {
    const dir = await directory();
    const file = path.join(dir, 'documents.json');
    const store = createSlideDocumentStore({ file });
    expect(store.ensure('deck').document.version).toBe(0);

    const applied = store.apply('deck', patch(0));
    expect(applied).toMatchObject({ ok: true, duplicate: false });
    if (!applied.ok) throw new Error(applied.error.message);
    expect(applied.snapshot.document.version).toBe(1);
    expect(applied.snapshot.render.root.children?.[0].props.text).toBe('Draft');

    const duplicate = store.apply('deck', patch(0));
    expect(duplicate).toMatchObject({ ok: true, duplicate: true });
    expect(store.get('deck')?.document.version).toBe(1);
    expect(store.undo('deck')?.document.version).toBe(0);
    expect(store.redo('deck')?.document.version).toBe(1);
    await store.close();

    const restored = createSlideDocumentStore({ file });
    expect(restored.get('deck')?.document.version).toBe(1);
    expect(restored.get('deck')?.canUndo).toBe(true);
    expect(restored.redo('deck')).toBeNull();
    await restored.close();
  });

  it('rejects malformed persisted data without replacing the original file', async () => {
    const dir = await directory();
    const file = path.join(dir, 'documents.json');
    const original = JSON.stringify({ version: 1, revision: 0, documents: [{ slideId: 'deck' }] });
    await writeFile(file, original, 'utf8');

    expect(() => createSlideDocumentStore({ file })).toThrow('original file was preserved');
    expect(await readFile(file, 'utf8')).toBe(original);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderEvent, ProviderRunOptions } from '../provider.ts';
import { createGeminiProvider } from './gemini.ts';

const fixture = vi.hoisted(() => ({
  create: vi.fn(async () => ({
    async *[Symbol.asyncIterator]() {
      yield { event_type: 'interaction.created', interaction: { id: 'interaction-1' } };
      yield { event_type: 'step.start', step: { id: 'step-1', type: 'model_output' } };
      yield { event_type: 'step.delta', delta: { type: 'text', text: 'Hel' } };
      yield { event_type: 'step.delta', delta: { type: 'text', text: 'lo' } };
      yield {
        event_type: 'interaction.completed',
        interaction: { id: 'interaction-1', output_text: 'Hello', steps: [] },
      };
    },
  })),
}));

vi.mock('../detect.ts', () => ({
  importAgentPackage: async () => ({
    GoogleGenAI: class {
      interactions = { create: fixture.create };
      models = { list: async () => [] };
      constructor(_config: { apiKey: string }) {}
    },
  }),
}));

function options(events: ProviderEvent[]): ProviderRunOptions {
  return {
    cwd: process.cwd(),
    writableRoots: [],
    prompt: 'Say hello',
    systemPromptAppend: '',
    resume: null,
    resumeAt: null,
    model: 'gemini-3.8-flash',
    effort: null,
    permissionMode: 'supervised',
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    askUser: async () => null,
    requestPermission: async () => false,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  fixture.create.mockClear();
});

describe('Gemini Interactions streaming', () => {
  it('requests streaming mode and emits text deltas as they arrive', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key');
    const events: ProviderEvent[] = [];

    await createGeminiProvider().run(options(events));

    expect(fixture.create).toHaveBeenCalledWith(expect.objectContaining({ stream: true }));
    expect(events.filter((event) => event.type === 'text-delta').map((event) => event.type === 'text-delta' ? event.text : '')).toEqual(['Hel', 'lo']);
    expect(events.at(-1)?.type).toBe('result');
  });
});

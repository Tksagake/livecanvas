import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderEvent, ProviderRunOptions } from '../provider.ts';
import { createOpenRouterProvider } from './openrouter.ts';

function options(events: ProviderEvent[]): ProviderRunOptions {
  return {
    cwd: process.cwd(),
    writableRoots: [],
    prompt: 'Say hello',
    systemPromptAppend: '',
    resume: null,
    resumeAt: null,
    model: 'openrouter/free',
    effort: null,
    permissionMode: 'supervised',
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    askUser: async () => null,
    requestPermission: async () => false,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('OpenRouter streaming', () => {
  it('emits text deltas as SSE chunks arrive instead of waiting for the completed response', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    const encoder = new TextEncoder();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })));

    const events: ProviderEvent[] = [];
    await createOpenRouterProvider().run(options(events));

    expect(events.filter((event) => event.type === 'text-delta').map((event) => event.type === 'text-delta' ? event.text : '')).toEqual(['Hel', 'lo']);
    expect(events.at(-1)?.type).toBe('result');
    expect(events.findIndex((event) => event.type === 'text-delta')).toBeLessThan(events.findIndex((event) => event.type === 'result'));
  });

  it('assembles streamed tool-call arguments before invoking the tool', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    const chunks = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'list_files', arguments: '{"directory":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"."' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ];
    const encoder = new TextEncoder();
    const makeResponse = (items: unknown[]) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const item of items) controller.enqueue(encoder.encode(`data: ${JSON.stringify(item)}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(makeResponse(chunks))
      .mockResolvedValueOnce(makeResponse([{ choices: [{ delta: { content: 'Done' } }] }])));


    const events: ProviderEvent[] = [];
    await createOpenRouterProvider().run(options(events));
    expect(events.some((event) => event.type === 'tool-start' && event.name === 'list_files')).toBe(true);
    expect(events.some((event) => event.type === 'tool-end' && event.ok)).toBe(true);
  });
});

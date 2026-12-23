import fs from 'node:fs/promises';
import path from 'node:path';
import {
  type AgentProvider,
  clipDetail,
  isInsideRoots,
  parseQuestions,
  slidePatchFromToolArgs,
  type ProviderRunOptions,
} from '../provider.ts';
import type { AgentModelOption } from '../types.ts';

const KEY_FILE = 'openrouter-api-key';
const API = 'https://openrouter.ai/api/v1';

type OpenRouterModel = {
  id?: string;
  name?: string;
  description?: string;
  pricing?: { prompt?: string; completion?: string };
  supported_parameters?: string[];
};

type ChatMessage = Record<string, unknown>;
type ToolCall = {
  id: string;
  function: { name: string; arguments: string };
};

async function readApiKey(cwd: string): Promise<string | null> {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  try {
    return (await fs.readFile(path.join(cwd, 'node_modules', '.open-slide', KEY_FILE), 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

async function request<T>(apiKey: string, endpoint: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${apiKey}`);
  headers.set('Content-Type', 'application/json');
  headers.set('HTTP-Referer', 'http://localhost:5173');
  headers.set('X-Title', 'LiveCanvas');
  const response = await fetch(`${API}${endpoint}`, { ...init, headers });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: { message?: string } };
    throw new Error(body.error?.message || `OpenRouter request failed (${response.status}).`);
  }
  return response.json() as Promise<T>;
}

type StreamedChatResult = {
  message: { content: string | null; tool_calls: ToolCall[] };
  usage?: { cost?: number };
};

async function streamChatCompletion(
  apiKey: string,
  body: Record<string, unknown>,
  opts: ProviderRunOptions,
  step: number,
): Promise<StreamedChatResult> {
  const headers = new Headers({
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': 'http://localhost:5173',
    'X-Title': 'LiveCanvas',
  });
  const response = await fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
    signal: opts.signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: { message?: string } };
    throw new Error(error.error?.message || `OpenRouter streaming request failed (${response.status}).`);
  }
  if (!response.body) throw new Error('OpenRouter returned no streaming response body.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let textStarted = false;
  const textId = `openrouter-text-${Date.now()}-${step}`;
  const toolCalls = new Map<number, { id: string; function: { name: string; arguments: string } }>();
  let usage: { cost?: number } | undefined;
  let done = false;

  const consume = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') {
      if (data === '[DONE]') done = true;
      return;
    }
    let chunk: {
      choices?: Array<{
        delta?: {
          content?: string | Array<{ type?: string; text?: string }>;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: { cost?: number };
    };
    try { chunk = JSON.parse(data); } catch { return; }
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices?.[0]?.delta;
    const deltaContent = typeof delta?.content === 'string'
      ? delta.content
      : Array.isArray(delta?.content)
        ? delta.content.map((part) => part.text ?? '').join('')
        : '';
    if (deltaContent) {
      if (!textStarted) {
        opts.emit({ type: 'text-start', id: textId });
        textStarted = true;
      }
      content += deltaContent;
      opts.emit({ type: 'text-delta', id: textId, text: deltaContent });
    }
    for (const partial of delta?.tool_calls ?? []) {
      const index = partial.index ?? toolCalls.size;
      const existing = toolCalls.get(index) ?? {
        id: partial.id ?? `openrouter-tool-${step}-${index}`,
        function: { name: '', arguments: '' },
      };
      if (partial.id) existing.id = partial.id;
      if (partial.function?.name) existing.function.name += partial.function.name;
      if (partial.function?.arguments) existing.function.arguments += partial.function.arguments;
      toolCalls.set(index, existing);
    }
  };

  try {
    while (!done) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) consume(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer);
  } finally {
    reader.releaseLock();
  }

  if (textStarted) opts.emit({ type: 'text-end', id: textId, text: content });
  return {
    message: {
      content: content || null,
      tool_calls: [...toolCalls.values()],
    },
    usage,
  };
}

async function availableModels(cwd?: string): Promise<AgentModelOption[]> {
  const fallback = [{ id: 'openrouter/free', label: 'OpenRouter Free Router', efforts: [] }];
  if (!cwd) return fallback;
  const apiKey = await readApiKey(cwd);
  if (!apiKey) return fallback;
  try {
    const data = await request<{ data?: OpenRouterModel[] }>(apiKey, '/models');
    const models = (data.data ?? [])
      .filter((model) => {
        if (!model.id) return false;
        const free = model.id.endsWith(':free')
          || (Number(model.pricing?.prompt) === 0 && Number(model.pricing?.completion) === 0);
        return free && model.supported_parameters?.includes('tools') === true;
      })
      .map((model) => ({
        id: model.id!,
        label: model.name || model.id!,
        efforts: [],
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return models.length ? [fallback[0], ...models] : fallback;
  } catch {
    return fallback;
  }
}

function safePath(cwd: string, input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error('A file path is required.');
  const resolved = path.resolve(cwd, input);
  const relative = path.relative(cwd, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path must stay inside the project.');
  }
  return resolved;
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories in a project folder. Use "." for the project root.',
      parameters: {
        type: 'object',
        properties: { directory: { type: 'string' } },
        required: ['directory'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file from the project. Read project skills before authoring slides.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or replace a text file in the project. Only write slide source or project assets needed for the presentation.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_slide_document',
      description: 'Read the current structured LiveCanvas slide document snapshot, including its version and render tree.',
      parameters: {
        type: 'object',
        properties: { slideId: { type: 'string' } },
        required: ['slideId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'apply_slide_patch',
      description: 'Apply a validated structured SlidePatch to a LiveCanvas slide document. Use add, update, remove, or reorder operations for structured components.',
      parameters: {
        type: 'object',
        properties: {
          slideId: { type: 'string' },
          patch: {
            type: 'object',
            description: 'SlidePatch with protocolVersion 1, patchId, baseVersion, actor, complete, and operations.',
            required: ['protocolVersion', 'patchId', 'baseVersion', 'actor', 'complete', 'operations'],
          },
        },
        required: ['slideId', 'patch'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'AskUserQuestion',
      description: 'Ask the user structured questions and wait for their answers before continuing. Use this for required workflow decisions such as selecting a presentation theme.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                header: { type: 'string' },
                question: { type: 'string' },
                multiSelect: { type: 'boolean' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' },
                    },
                    required: ['label'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['question', 'options'],
              additionalProperties: false,
            },
          },
        },
        required: ['questions'],
        additionalProperties: false,
      },
    },
  },
];

async function runTool(
  name: string,
  args: Record<string, unknown>,
  opts: ProviderRunOptions,
): Promise<string> {
  if (name === 'AskUserQuestion') {
    const questions = parseQuestions(args);
    if (!questions.length) return 'No valid questions were supplied.';
    const answers = await opts.askUser(questions);
    return answers ? JSON.stringify({ answers }) : 'The user dismissed the questions. Continue only if safe to do so.';
  }
  if (name === 'list_files') {
    const dir = safePath(opts.cwd, args.directory ?? '.');
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.slice(0, 200).map((entry) => `${entry.isDirectory() ? '[dir]' : '[file]'} ${entry.name}`).join('\n');
  }
  if (name === 'read_file') {
    const file = safePath(opts.cwd, args.path);
    const content = await fs.readFile(file, 'utf8');
    return content.length > 50_000 ? `${content.slice(0, 50_000)}\n[truncated]` : content;
  }
  if (name === 'get_slide_document') {
    if (!opts.getSlideDocument) return 'Structured slide documents are not available in this session.';
    if (typeof args.slideId !== 'string' || !args.slideId) throw new Error('slideId is required.');
    return JSON.stringify(opts.getSlideDocument(args.slideId)) ?? 'null';
  }
  if (name === 'apply_slide_patch') {
    const { slideId, patch } = slidePatchFromToolArgs(args);
    opts.emit({ type: 'slide-patch', slideId, patch });
    return `Submitted SlidePatch ${patch.patchId} for ${slideId}. Validation result will be streamed.`;
  }
  if (name === 'write_file') {
    const file = safePath(opts.cwd, args.path);
    const allowed = isInsideRoots(opts.cwd, file, opts.writableRoots);
    if (!allowed || opts.permissionMode === 'supervised') {
      const approved = await opts.requestPermission({
        tool: 'write_file',
        title: 'Write presentation file',
        detail: clipDetail(path.relative(opts.cwd, file)),
      });
      if (!approved) return 'Write denied by the user.';
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, String(args.content ?? ''), 'utf8');
    return `Saved ${path.relative(opts.cwd, file)}`;
  }
  throw new Error(`Unsupported OpenRouter tool: ${name}`);
}

export function createOpenRouterProvider(): AgentProvider {
  return {
    id: 'openrouter',
    name: 'OpenRouter',
    sdkPackage: '',
    cliCommand: '',
    askInstruction: 'Use the AskUserQuestion tool whenever the create-slide skill requires user input. Never replace a required interactive question with an assumption.',
    canRewind: false,
    models: availableModels,
    async run(opts) {
      const apiKey = await readApiKey(opts.cwd);
      if (!apiKey) throw new Error('OpenRouter API key is missing. Add it in the OpenRouter connection card.');
      const model = opts.model || 'openrouter/free';
      const messages: ChatMessage[] = [
        { role: 'system', content: `${opts.systemPromptAppend}\n\nYou are the presentation authoring agent inside LiveCanvas. Work directly in the project files. Inspect relevant skills and examples before writing. Use AskUserQuestion for required interactive decisions. Use list_files and read_file to understand the project. Use write_file for TSX decks and get_slide_document plus apply_slide_patch for structured SlidePatch documents. Do not claim a file was changed unless write_file succeeded. Do not overwrite unrelated files.` },
        { role: 'user', content: opts.prompt },
      ];
      const started = Date.now();

      for (let step = 0; step < 16 && !opts.signal.aborted; step++) {
        const result = await streamChatCompletion(apiKey, {
          model,
          messages,
          tools,
          tool_choice: 'auto',
          parallel_tool_calls: false,
        }, opts, step);
        const message = result.message;
        const calls = message.tool_calls;
        messages.push({ role: 'assistant', content: message.content, ...(calls.length ? { tool_calls: calls } : {}) });

        if (!calls.length) break;

        for (const call of calls) {
          const id = call.id || `openrouter-tool-${step}`;
          const name = call.function?.name || 'tool';
          let args: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(call.function?.arguments || '{}');
            if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
          } catch {
            messages.push({ role: 'tool', tool_call_id: id, content: 'Invalid JSON tool arguments.' });
            continue;
          }
          opts.emit({
            type: 'tool-start',
            id,
            name,
            title: name === 'AskUserQuestion' ? 'Question' : name.replaceAll('_', ' '),
            detail: name === 'AskUserQuestion' ? null : clipDetail(args),
          });
          try {
            const output = await runTool(name, args, opts);
            messages.push({ role: 'tool', tool_call_id: id, content: output });
            opts.emit({ type: 'tool-end', id, ok: true });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            messages.push({ role: 'tool', tool_call_id: id, content: `Tool error: ${detail}` });
            opts.emit({ type: 'tool-end', id, ok: false });
          }
        }
      }

      if (!opts.signal.aborted) {
        opts.emit({ type: 'result', durationMs: Date.now() - started, costUsd: null });
      }
    },
  };
}

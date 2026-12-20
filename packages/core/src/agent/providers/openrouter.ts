import fs from 'node:fs/promises';
import path from 'node:path';
import {
  type AgentProvider,
  clipDetail,
  isInsideRoots,
  parseQuestions,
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
        return free && (!model.supported_parameters || model.supported_parameters.includes('tools'));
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
        { role: 'system', content: `${opts.systemPromptAppend}\n\nYou are the presentation authoring agent inside LiveCanvas. Work directly in the project files. Inspect relevant skills and examples before writing. Use AskUserQuestion for required interactive decisions. Use list_files and read_file to understand the project, then write_file to create or update the deck. Do not claim a file was changed unless write_file succeeded. Do not overwrite unrelated files.` },
        { role: 'user', content: opts.prompt },
      ];
      const started = Date.now();

      for (let step = 0; step < 16 && !opts.signal.aborted; step++) {
        const result = await request<{
          choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }>;
          usage?: { cost?: number };
        }>(apiKey, '/chat/completions', {
          method: 'POST',
          signal: opts.signal,
          body: JSON.stringify({
            model,
            messages,
            tools,
            tool_choice: 'auto',
            parallel_tool_calls: false,
          }),
        });
        const message = result.choices?.[0]?.message;
        if (!message) throw new Error('OpenRouter returned an empty assistant response.');
        const calls = message.tool_calls ?? [];
        messages.push({ role: 'assistant', content: message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });

        if (!calls.length) {
          const output = message.content ?? '';
          if (output) {
            const id = `openrouter-text-${Date.now()}-${step}`;
            opts.emit({ type: 'text-start', id });
            opts.emit({ type: 'text-delta', id, text: output });
            opts.emit({ type: 'text-end', id, text: output });
          }
          break;
        }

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

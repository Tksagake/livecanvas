import fs from 'node:fs/promises';
import path from 'node:path';
import { importAgentPackage } from '../detect.ts';
import {
  type AgentProvider,
  clipDetail,
  isInsideRoots,
  type ProviderRunOptions,
} from '../provider.ts';
import type { AgentEffort, AgentModelOption } from '../types.ts';

const SDK = '@google/genai';
const FALLBACK_MODELS: AgentModelOption[] = [
  { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', efforts: ['minimal', 'low', 'medium', 'high'] },
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', efforts: ['minimal', 'low', 'medium', 'high'] },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', efforts: ['minimal', 'low', 'medium', 'high'] },
];
const EFFORTS: AgentEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh'];

type GeminiStep = {
  id: string;
  type: string;
  name?: string;
  arguments?: Record<string, unknown>;
  text?: string;
  content?: Array<{ type?: string; text?: string }>;
};

type GeminiInteraction = {
  id: string;
  output_text?: string;
  steps?: GeminiStep[];
  status?: string;
};

type GeminiClient = {
  interactions: {
    create: (args: Record<string, unknown>) => Promise<GeminiInteraction>;
  };
  models: {
    list: () => Promise<AsyncIterable<{
      name?: string;
      displayName?: string;
      supportedActions?: string[];
    }>>;
  };
};

async function readApiKey(cwd: string): Promise<string | null> {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  try {
    return (await fs.readFile(path.join(cwd, 'node_modules', '.open-slide', 'gemini-api-key'), 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

async function loadClient(cwd: string): Promise<{ client: GeminiClient; apiKey: string }> {
  const apiKey = await readApiKey(cwd);
  if (!apiKey) throw new Error('Gemini API key is missing. Add it in the Gemini connection card.');
  const sdk = await importAgentPackage<{ GoogleGenAI: new (config: { apiKey: string }) => GeminiClient }>(cwd, SDK);
  if (!sdk || typeof sdk.GoogleGenAI !== 'function') {
    throw new Error('Gemini SDK is not installed. Install it from the Gemini connection card.');
  }
  return { client: new sdk.GoogleGenAI({ apiKey }), apiKey };
}

async function availableModels(cwd?: string): Promise<AgentModelOption[]> {
  if (!cwd) return FALLBACK_MODELS;
  try {
    const { client } = await loadClient(cwd);
    const models: AgentModelOption[] = [];
    const pager = await client.models.list();
    for await (const model of pager) {
      const id = model.name?.replace(/^models\//, '');
      if (!id || !id.startsWith('gemini-')) continue;
      if (model.supportedActions?.length && !model.supportedActions.includes('generateContent')) continue;
      if (/(embedding|image|audio|transcrib|tts|robotics|nano-banana|veo|lyria|live|computer-use)/i.test(id)) continue;
      models.push({
        id,
        label: model.displayName || id,
        efforts: EFFORTS.filter((effort) => effort !== 'xhigh' || /gemini-(helium|4-)/.test(id)),
      });
    }
    if (models.length) {
      const preferred = new Map(FALLBACK_MODELS.map((model, index) => [model.id, index]));
      return models.sort((a, b) => {
        const ai = preferred.get(a.id) ?? 100;
        const bi = preferred.get(b.id) ?? 100;
        return ai - bi || a.label.localeCompare(b.label);
      });
    }
  } catch {
    // Keep the known-current catalogue available if model discovery is unavailable.
  }
  return FALLBACK_MODELS;
}

function safePath(cwd: string, input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error('A file path is required.');
  const resolved = path.resolve(cwd, input);
  const relative = path.relative(cwd, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Path must stay inside the project.');
  return resolved;
}

const declarations = [
  {
    type: 'function',
    name: 'list_files',
    description: 'List files and directories in a project folder. Use "." for the project root.',
    parameters: { type: 'object', properties: { directory: { type: 'string' } }, required: ['directory'] },
  },
  {
    type: 'function',
    name: 'read_file',
    description: 'Read a text file from the project.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    type: 'function',
    name: 'write_file',
    description: 'Create or replace a text file in the project. Only write slide source or project assets needed for the presentation.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
];

async function runTool(
  name: string,
  args: Record<string, unknown>,
  opts: ProviderRunOptions,
): Promise<string> {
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
  throw new Error(`Unsupported Gemini tool: ${name}`);
}

export function createGeminiProvider(): AgentProvider {
  return {
    id: 'gemini',
    name: 'Gemini',
    sdkPackage: SDK,
    cliCommand: '',
    askInstruction: 'Use the available project file tools to create and edit the presentation. Do not claim a file was changed unless the write tool succeeded.',
    canRewind: false,
    models: availableModels,
    async run(opts) {
      const { client } = await loadClient(opts.cwd);
      const model = opts.model || 'gemini-helium';
      // Older Gemini sessions stored a local UUID, not a Google interaction ID.
      let previousInteractionId = opts.resume && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(opts.resume)
        ? opts.resume
        : null;
      const started = Date.now();
      let interaction: GeminiInteraction | null = null;
      let input: unknown = `${opts.systemPromptAppend}\n\n${opts.prompt}`;
      const thinkingLevel = opts.effort && opts.effort !== 'max'
        ? opts.effort.toUpperCase()
        : undefined;

      for (let stepIndex = 0; stepIndex < 12 && !opts.signal.aborted; stepIndex++) {
        const request: Record<string, unknown> = {
          model,
          input,
          tools: declarations,
          system_instruction: 'You are the presentation authoring agent inside LiveCanvas. Work directly in the project files. The project uses slides/<deck-id>/index.tsx. Inspect relevant skills and examples before writing. Prefer concise, polished, presentation-ready slides. Use list_files and read_file to understand the project, then write_file to create or update the deck. Do not overwrite unrelated files.',
        };
        if (thinkingLevel) request.generation_config = { thinking_level: thinkingLevel };
        if (previousInteractionId) request.previous_interaction_id = previousInteractionId;

        interaction = await client.interactions.create(request);
        previousInteractionId = interaction.id;
        opts.emit({ type: 'session-id', id: interaction.id });

        const calls = (interaction.steps ?? []).filter((item) => item.type === 'function_call');
        if (!calls.length) {
          const output = interaction.output_text
            || (interaction.steps ?? []).filter((item) => item.type === 'text').map((item) => item.text ?? item.content?.map((part) => part.text ?? '').join('') ?? '').join('');
          if (output) {
            const id = `gemini-text-${Date.now()}-${stepIndex}`;
            opts.emit({ type: 'text-start', id });
            opts.emit({ type: 'text-delta', id, text: output });
            opts.emit({ type: 'text-end', id, text: output });
          }
          break;
        }

        const results: Array<Record<string, unknown>> = [];
        for (const call of calls) {
          const id = call.id || `gemini-tool-${stepIndex}-${results.length}`;
          const args = call.arguments ?? {};
          opts.emit({ type: 'tool-start', id, name: call.name || 'tool', title: (call.name || 'tool').replaceAll('_', ' '), detail: clipDetail(args) });
          try {
            const result = await runTool(call.name || '', args, opts);
            results.push({ type: 'function_result', call_id: id, name: call.name, result });
            opts.emit({ type: 'tool-end', id, ok: true });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            results.push({ type: 'function_result', call_id: id, name: call.name, result: `Tool error: ${message}` });
            opts.emit({ type: 'tool-end', id, ok: false });
          }
        }
        input = results;
      }

      if (!opts.signal.aborted) {
        opts.emit({ type: 'result', durationMs: Date.now() - started, costUsd: null });
      }
    },
  };
}

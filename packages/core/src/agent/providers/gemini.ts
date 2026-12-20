import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { importAgentPackage } from '../detect.ts';
import {
  type AgentProvider,
  clipDetail,
  isInsideRoots,
  type ProviderRunOptions,
} from '../provider.ts';
import type { AgentModelOption } from '../types.ts';

const SDK = '@google/genai';
const MODELS: AgentModelOption[] = [
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', efforts: [] },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: [] },
  { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview', efforts: [] },
];

type GeminiClient = {
  models: {
    generateContent: (args: Record<string, unknown>) => Promise<{
      text?: string;
      functionCalls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
      candidates?: Array<{ content?: { parts?: Array<{ functionCall?: { id?: string; name: string; args?: Record<string, unknown> } }> } }>;
    }>;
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

function safePath(cwd: string, input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error('A file path is required.');
  const resolved = path.resolve(cwd, input);
  const relative = path.relative(cwd, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Path must stay inside the project.');
  return resolved;
}

const declarations = [
  {
    name: 'list_files',
    description: 'List files and directories in a project folder. Use "." for the project root.',
    parameters: { type: 'OBJECT', properties: { directory: { type: 'STRING' } }, required: ['directory'] },
  },
  {
    name: 'read_file',
    description: 'Read a text file from the project.',
    parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] },
  },
  {
    name: 'write_file',
    description: 'Create or replace a text file in the project. Only write slide source or project assets needed for the presentation.',
    parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, content: { type: 'STRING' } }, required: ['path', 'content'] },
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
    async models() {
      return MODELS;
    },
    async run(opts) {
      const apiKey = await readApiKey(opts.cwd);
      if (!apiKey) throw new Error('Gemini API key is missing. Add it in the Gemini connection card.');
      const sdk = await importAgentPackage<{ GoogleGenAI: new (config: { apiKey: string }) => GeminiClient }>(opts.cwd, SDK);
      if (!sdk || typeof sdk.GoogleGenAI !== 'function') throw new Error('Gemini SDK is not installed. Run pnpm install in the demo workspace.');
      const ai = new sdk.GoogleGenAI({ apiKey });
      const model = opts.model || MODELS[0].id;
      const sessionId = opts.resume || randomUUID();
      opts.emit({ type: 'session-id', id: sessionId });
      const sessionDirectory = path.join(opts.cwd, 'node_modules', '.open-slide', 'gemini-sessions');
      const sessionFile = path.join(sessionDirectory, `${sessionId}.json`);
      let contents: Array<Record<string, unknown>> = [];
      if (opts.resume) {
        try { contents = JSON.parse(await fs.readFile(sessionFile, 'utf8')) as Array<Record<string, unknown>>; } catch { contents = []; }
      }
      contents.push({ role: 'user', parts: [{ text: `${opts.systemPromptAppend}\n\n${opts.prompt}` }] });
      const started = Date.now();
      let counter = 0;
      let totalText = '';
      for (let step = 0; step < 12 && !opts.signal.aborted; step++) {
        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction: 'You are the presentation authoring agent inside LiveCanvas. Work directly in the project files. The project uses slides/<deck-id>/index.tsx. Inspect relevant skills and examples before writing. Prefer concise, polished, presentation-ready slides. Use list_files and read_file to understand the project, then write_file to create or update the deck. Do not overwrite unrelated files.',
            tools: [{ functionDeclarations: declarations }],
          },
        });
        const calls = response.functionCalls ?? response.candidates?.flatMap((c) => c.content?.parts?.flatMap((p) => p.functionCall ? [p.functionCall] : []) ?? []) ?? [];
        if (response.text) {
          const id = `gemini-text-${Date.now()}-${counter++}`;
          opts.emit({ type: 'text-start', id });
          opts.emit({ type: 'text-delta', id, text: response.text });
          opts.emit({ type: 'text-end', id, text: response.text });
          totalText += response.text;
        }
        if (!calls.length) break;
        contents.push({ role: 'model', parts: calls.map((call) => ({ functionCall: { name: call.name, args: call.args ?? {}, ...(call.id ? { id: call.id } : {}) } })) });
        const results = [];
        for (const call of calls) {
          const id = call.id ?? `gemini-tool-${counter++}`;
          opts.emit({ type: 'tool-start', id, name: call.name, title: call.name.replaceAll('_', ' '), detail: clipDetail(call.args) });
          try {
            const result = await runTool(call.name, call.args ?? {}, opts);
            results.push({ functionResponse: { name: call.name, response: { result }, ...(call.id ? { id: call.id } : {}) } });
            opts.emit({ type: 'tool-end', id, ok: true });
          } catch (error) {
            results.push({ functionResponse: { name: call.name, response: { error: error instanceof Error ? error.message : String(error) }, ...(call.id ? { id: call.id } : {}) } });
            opts.emit({ type: 'tool-end', id, ok: false });
          }
        }
        contents.push({ role: 'user', parts: results });
      }
      if (!opts.signal.aborted) {
        await fs.mkdir(sessionDirectory, { recursive: true });
        await fs.writeFile(sessionFile, JSON.stringify(contents), 'utf8');
        opts.emit({ type: 'result', durationMs: Date.now() - started, costUsd: null });
      }
    },
  };
}

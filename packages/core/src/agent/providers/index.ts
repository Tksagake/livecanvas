import type { AgentProvider } from '../provider.ts';
import type { AgentProviderId } from '../types.ts';
import { createClaudeProvider } from './claude.ts';
import { createCodexProvider } from './codex.ts';
import { createGeminiProvider } from './gemini.ts';
import { createOpenRouterProvider } from './openrouter.ts';

export function createProviders(): Record<AgentProviderId, AgentProvider> {
  return { claude: createClaudeProvider(), codex: createCodexProvider(), gemini: createGeminiProvider(), openrouter: createOpenRouterProvider() };
}

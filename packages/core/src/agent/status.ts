import { type PackageManager, runCommand } from '../vite/routes/update.ts';
import { commandVersion, findOnPath, resolveAgentPackage, versionAtLeast } from './detect.ts';
import type { AgentProvider } from './provider.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentProviderId, AgentProviderStatus, AgentStatus } from './types.ts';

async function hasOpenRouterKey(cwd: string): Promise<boolean> {\n  try { return Boolean((await fs.readFile(path.join(cwd, 'node_modules', '.open-slide', 'openrouter-api-key'), 'utf8')).trim()); } catch { return false; }\n}\n\nasync function hasGeminiKey(cwd: string): Promise<boolean> {
  try { return Boolean((await fs.readFile(path.join(cwd, 'node_modules', '.open-slide', 'gemini-api-key'), 'utf8')).trim()); } catch { return false; }
}

const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

async function providerStatus(
  userCwd: string,
  provider: AgentProvider,
): Promise<AgentProviderStatus> {
  const sdk = provider.sdkPackage ? resolveAgentPackage(userCwd, provider.sdkPackage) : null;
  const cliPath = provider.cliCommand ? findOnPath(provider.cliCommand) : null;
  const [cliVersion, models] = await Promise.all([
    cliPath ? commandVersion(cliPath) : null,
    provider.models(userCwd),
  ]);
  return {
    id: provider.id,
    name: provider.name,
    sdkPackage: provider.sdkPackage,
    sdkVersion: sdk?.version ?? null,
    cliCommand: provider.cliCommand,
    cliFound: cliPath !== null,
    cliVersion,
    ready: provider.id === 'openrouter'\n      ? Boolean(process.env.OPENROUTER_API_KEY) || await hasOpenRouterKey(userCwd)\n      : sdk !== null && (provider.id !== 'gemini' || (versionAtLeast(sdk.version, '3.0.0') && (Boolean(process.env.GEMINI_API_KEY) || await hasGeminiKey(userCwd)))),
    models,
  };
}

export async function agentStatus(
  userCwd: string,
  providers: Record<AgentProviderId, AgentProvider>,
  packageManager: PackageManager,
): Promise<AgentStatus> {
  const list = await Promise.all(
    Object.values(providers).map((provider) => providerStatus(userCwd, provider)),
  );
  return { enabled: true, packageManager, providers: list };
}

function installCommandFor(
  packageManager: PackageManager,
  pkg: string,
): { cmd: string; args: string[] } {
  switch (packageManager) {
    case 'pnpm':
      return { cmd: 'pnpm', args: ['add', '-D', pkg] };
    case 'yarn':
      return { cmd: 'yarn', args: ['add', '-D', pkg] };
    case 'bun':
      return { cmd: 'bun', args: ['add', '-d', pkg] };
    case 'npm':
      return { cmd: 'npm', args: ['install', '-D', pkg] };
  }
}

export function installSdk(
  packageManager: PackageManager,
  pkg: string,
  cwd: string,
): Promise<void> {
  return runCommand(installCommandFor(packageManager, pkg), cwd, INSTALL_TIMEOUT_MS);
}

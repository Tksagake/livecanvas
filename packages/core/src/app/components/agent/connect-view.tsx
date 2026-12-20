import { Check, Loader2, RotateCw, Terminal } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  installProvider,
  refreshStatus,
  useAgentState,
  useAgentStatus,
} from '@/lib/agent/use-agent';
import { format, useLocale } from '@/lib/use-locale';
import { cn } from '@/lib/utils';
import type { AgentProviderId, AgentProviderStatus } from '../../../agent/types';
import { ProviderLogo } from './provider-logo';

const CLI_INSTALL: Record<AgentProviderId, string> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  gemini: 'pnpm add -D @google/genai',
  openrouter: '',
};

function needsCli(p: AgentProviderStatus): boolean {
  return p.id !== 'gemini' && p.id !== 'openrouter' && !p.cliFound && !p.ready;
}

export function ConnectView() {
  const t = useLocale();
  const { status, loading, enabled } = useAgentStatus();
  const { installing, connectErrors } = useAgentState();
  const [checking, setChecking] = useState(false);
  const providers = status?.providers ?? [];
  const needCli = providers.length > 0 && providers.every(needsCli);
  const anyMissing = providers.some(needsCli);

  const checkAgain = async () => {
    setChecking(true);
    try {
      await refreshStatus();
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 px-4 py-5">
      <div>
        <span className="eyebrow">{t.agent.title}</span>
        <h2 className="mt-1.5 font-heading text-[15px] font-semibold tracking-tight">
          {needCli ? t.agent.needCliTitle : t.agent.connectTitle}
        </h2>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
          {needCli ? t.agent.needCliDescription : t.agent.connectDescription}
        </p>
      </div>

      {loading ? (
        <p className="text-[12px] text-muted-foreground">{t.agent.statusLoading}…</p>
      ) : !enabled ? (
        <p className="text-[12px] text-muted-foreground">{t.agent.disabled}</p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {providers.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              packageManager={status?.packageManager ?? 'npm'}
              installing={installing === provider.id}
              busy={installing !== null}
              error={connectErrors[provider.id]}
              onConnect={async () => {
                try {
                  await installProvider(provider.id);
                  toast.success(provider.id === 'gemini' ? 'Gemini SDK installed. Add your API key below.' : format(t.agent.toastConnected, { name: provider.name }));
                } catch (err) {
                  toast.error(format(t.agent.toastConnectFailed, { pkg: provider.sdkPackage }), {
                    description: err instanceof Error ? err.message : undefined,
                  });
                }
              }}
            />
          ))}
          {anyMissing && (
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              disabled={checking}
              onClick={checkAgain}
            >
              <RotateCw
                className={cn('size-3.5', checking && 'animate-spin motion-reduce:animate-none')}
                aria-hidden
              />
              {t.agent.checkAgain}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ProviderCard({
  provider,
  packageManager,
  installing,
  busy,
  error,
  onConnect,
}: {
  provider: AgentProviderStatus;
  packageManager: string;
  installing: boolean;
  busy: boolean;
  error: string | undefined;
  onConnect: () => void;
}) {
  const t = useLocale();
  const missing = needsCli(provider);
  const [apiKey, setApiKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const cliLabel = provider.cliFound
    ? provider.cliVersion
      ? format(t.agent.cliFound, { version: provider.cliVersion })
      : t.agent.cliFoundNoVersion
    : t.agent.cliMissing;

  return (
    <div className="rounded-[8px] border border-border bg-card p-3 shadow-edge">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 font-heading text-[13px] font-semibold tracking-tight">
            <ProviderLogo provider={provider.id} className="size-3.5 shrink-0" />
            {provider.name}
          </h3>
          {provider.id !== 'gemini' && provider.id !== 'openrouter' && <p
            className={cn(
              'mt-0.5 flex items-center gap-1 text-[11px]',
              provider.cliFound ? 'text-muted-foreground' : 'text-amber-600 dark:text-amber-400',
            )}
          >
            <Terminal className="size-3" aria-hidden />
            {cliLabel}
          </p>}
        </div>
        {provider.ready ? (
          <span className="inline-flex items-center gap-1 rounded-[5px] bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
            <Check className="size-3" aria-hidden />
            {t.agent.connected}
          </span>
        ) : installing ? (
          <span className="inline-flex items-center gap-1.5 px-1 text-[11.5px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
            {t.agent.connecting}
          </span>
        ) : missing || provider.id === 'openrouter' || (provider.id === 'gemini' && provider.sdkVersion !== null && provider.ready) ? null : (
          <Button
            size="sm"
            variant={error ? 'outline' : 'default'}
            disabled={busy}
            onClick={onConnect}
          >
            {error ? t.agent.retry : t.agent.connect}
          </Button>
        )}
      </div>
      {provider.id === 'openrouter' ? (
        <div className="mt-2.5 flex flex-col gap-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">Use an OpenRouter API key. It is stored locally on this computer and used only by the local server. Free models with tool-calling support are listed automatically.</p>
          <input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="sk-or-v1-…" aria-label="OpenRouter API key" className="h-8 w-full rounded-[5px] border border-border bg-background px-2 text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
          <Button size="sm" disabled={savingKey || !apiKey.trim()} onClick={async () => {
            setSavingKey(true);
            try {
              const response = await fetch('/__agent/openrouter-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey }) });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error ?? 'Could not save OpenRouter API key.');
              setApiKey('');
              await refreshStatus();
              toast.success('OpenRouter API key saved locally.');
            } catch (err) { toast.error(err instanceof Error ? err.message : String(err)); }
            finally { setSavingKey(false); }
          }}>{savingKey ? 'Saving…' : provider.ready ? 'Replace API key' : 'Save API key'}</Button>
          {provider.ready && <p className="text-[11px] text-emerald-600 dark:text-emerald-400">OpenRouter is connected. Free tool-capable models are available in the model picker.</p>}
        </div>
      ) : provider.id === 'gemini' ? (
        <div className="mt-2.5 flex flex-col gap-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">Use your Google AI Studio API key. It is stored locally on this computer and used only by the local server.</p>
          <input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="AIza… or AQ.…" aria-label="Gemini API key" className="h-8 w-full rounded-[5px] border border-border bg-background px-2 text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
          <Button size="sm" disabled={savingKey || !apiKey.trim()} onClick={async () => {
            setSavingKey(true);
            try {
              const response = await fetch('/__agent/gemini-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey }) });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error ?? 'Could not save Gemini API key.');
              setApiKey('');
              await refreshStatus();
              toast.success('Gemini API key saved locally.');
            } catch (err) { toast.error(err instanceof Error ? err.message : String(err)); }
            finally { setSavingKey(false); }
          }}>{savingKey ? 'Saving…' : provider.ready ? 'Replace API key' : 'Save API key'}</Button>
          {provider.ready && <p className="text-[11px] text-emerald-600 dark:text-emerald-400">Gemini is connected and ready.</p>}
          {!provider.sdkVersion && <p className="text-[11px] text-muted-foreground">Run pnpm install after pulling this branch to install the Gemini SDK.</p>}
        </div>
      ) : missing ? (
        <div className="mt-2.5 flex flex-col gap-1.5">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {format(t.agent.cliHint, { name: provider.name })}
          </p>
          <code className="block overflow-x-auto rounded-[5px] bg-muted px-2 py-1.5 font-mono text-[11px] whitespace-nowrap select-all">
            {CLI_INSTALL[provider.id]}
          </code>
        </div>
      ) : error && !installing ? (
        <p className="mt-2 line-clamp-3 text-[11px] leading-relaxed text-destructive">{error}</p>
      ) : (
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          {provider.ready
            ? `${provider.sdkPackage} v${provider.sdkVersion}`
            : format(t.agent.connectInstallHint, { pkg: provider.sdkPackage, pm: packageManager })}
        </p>
      )}
    </div>
  );
}

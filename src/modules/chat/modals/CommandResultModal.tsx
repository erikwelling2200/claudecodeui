import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  BadgeCheck,
  CircleHelp,
  Coins,
  Cpu,
  Gauge,
  KeyRound,
  Package,
  Plug,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Sparkles,
  TerminalSquare,
  Timer,
  Trash2,
  Loader2,
  X,
} from 'lucide-react';

import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import type {
  LLMProvider,
  McpProject,
  McpScope,
  ProviderMcpServer,
  ProviderModelActions,
  ProviderModelOption,
  ProviderModelsDefinition,CommandModalPayload,CostCommandData,HelpCommandData,McpCommandData,ModelCommandData,StatusCommandData
} from '@/shared/types';
import { api, readApiJson } from '@/shared/api';
import { isManagedMcpServer } from '@/shared/utils';
import { McpServerFormModal, useMcpServers } from '@/modules/mcp';
import ModelLibraryPanel from '@/modules/chat/modals/ModelLibraryPanel';

type CommandResultModalProps = {
  payload: CommandModalPayload | null;
  onClose: () => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  activeProvider: LLMProvider;
  activeProviderModel: string;
  currentSessionId: string | null;
  /** The chat's project, whose own MCP servers the `/mcp` window lists and adds to. */
  selectedProject: McpProject | null;
  onSelectProviderModel: (
    provider: LLMProvider,
    model: string,
    sessionId?: string | null,
  ) => Promise<{
    scope: 'default' | 'session';
    model: string;
  }>;
};

type CommandEntry = {
  name: string;
  description?: string;
  descriptionKey?: string;
  namespace?: string;
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
};

const FALLBACK_COMMANDS: CommandEntry[] = [
  { name: '/models', descriptionKey: 'chat:misc.fallbackCommands.models' },
  { name: '/cost', descriptionKey: 'chat:misc.fallbackCommands.cost' },
  { name: '/status', descriptionKey: 'chat:misc.fallbackCommands.status' },
  { name: '/mcp', descriptionKey: 'chat:misc.fallbackCommands.mcp' },
  { name: '/memory', descriptionKey: 'chat:misc.fallbackCommands.memory' },
  { name: '/config', descriptionKey: 'chat:misc.fallbackCommands.config' },
  { name: '/help', descriptionKey: 'chat:misc.fallbackCommands.help' },
];

const getProviderLabel = (provider: string | undefined, fallback = 'Unknown') => {
  if (!provider) {
    return fallback;
  }

  return PROVIDER_LABELS[provider] || provider;
};

const formatNumber = (value: number) => {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return value.toLocaleString();
};

function MetricCard({
  label,
  value,
  icon: Icon,
  tone = 'neutral',
  compact = false,
}: {
  label: string;
  value: string;
  icon: typeof Activity;
  tone?: 'neutral' | 'primary' | 'success';
  compact?: boolean;
}) {
  const toneClass =
    tone === 'primary'
      ? 'border-primary/35 bg-primary/10 text-primary'
      : tone === 'success'
        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300'
        : 'border-border/70 bg-background/75 text-muted-foreground';

  return (
    <div
      className={`group rounded-2xl border border-border/70 bg-background/75 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/25 hover:shadow-md ${
        compact ? 'p-3' : 'p-4'
      }`}
    >
      <div className={`inline-flex rounded-xl border ${compact ? 'mb-2 p-1.5' : 'mb-3 p-2'} ${toneClass}`}>
        <Icon className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
      </div>
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">{label}</p>
      <p className={`${compact ? 'mt-0.5 text-[13px]' : 'mt-1 text-sm'} break-all font-semibold text-foreground`}>{value}</p>
    </div>
  );
}

function SearchField({
  value,
  onChange,
  placeholder,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="h-10 rounded-xl border-border/70 bg-background/75 pl-9 pr-3 shadow-none focus-visible:ring-primary/40"
      />
    </div>
  );
}

function HelpContent({ data }: { data: HelpCommandData }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const commands = (Array.isArray(data.commands) && data.commands.length > 0
    ? data.commands
    : FALLBACK_COMMANDS) as CommandEntry[];

  const filteredCommands = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return commands;
    }

    return commands.filter((command) => {
      const haystack = `${command.name} ${command.description || ''} ${
        command.descriptionKey ? t(command.descriptionKey) : ''
      } ${command.namespace || ''}`.toLowerCase();
      return haystack.includes(normalized);
    });
  }, [commands, query, t]);

  return (
    <div className="grid h-full min-h-0 gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="flex min-h-0 flex-col gap-3">
        <SearchField value={query} onChange={setQuery} placeholder={t('chat:misc.filterCommands')} />

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pr-1">
          <div className="grid gap-2 sm:grid-cols-2">
            {filteredCommands.map((command, index) => (
              <div
                key={`${command.namespace || 'builtin'}-${command.name}`}
                className="settings-content-enter rounded-2xl border border-border/70 bg-background/75 p-3 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/30 hover:bg-muted/25"
                style={{ animationDelay: `${Math.min(index * 18, 160)}ms` }}
              >
                <div className="flex items-start justify-between gap-3">
                  <code className="rounded-lg border border-primary/20 bg-primary/10 px-2 py-1 text-xs font-semibold text-primary">
                    {command.name}
                  </code>
                  <Badge variant="secondary" className="shrink-0 text-[10px] capitalize">
                    {command.namespace || 'builtin'}
                  </Badge>
                </div>
                <p className="mt-3 text-sm leading-5 text-muted-foreground">
                  {command.description
                    || (command.descriptionKey ? t(command.descriptionKey) : t('chat:misc.noDescription'))}
                </p>
              </div>
            ))}
          </div>

          {filteredCommands.length === 0 && (
            <div className="rounded-2xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center text-sm text-muted-foreground">
              No commands match that filter.
            </div>
          )}
        </div>
      </div>

      <aside className="space-y-3">
        <div className="rounded-2xl border border-border/70 bg-muted/20 p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
            <TerminalSquare className="h-4 w-4 text-primary" />
            Syntax
          </div>
          <div className="space-y-2 text-sm text-muted-foreground">
            <p><code className="text-foreground">/command arg1 arg2</code></p>
            <p><code className="text-foreground">$ARGUMENTS</code> passes all args.</p>
            <p><code className="text-foreground">$1</code>, <code className="text-foreground">$2</code> pass positional args.</p>
            <p><code className="text-foreground">@file</code> includes file contents.</p>
          </div>
        </div>

        <div className="rounded-2xl border border-primary/25 bg-primary/10 p-4">
          <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground">
            <Sparkles className="h-4 w-4 text-primary" />
            Quick tip
          </div>
          <p className="text-sm leading-5 text-muted-foreground">
            Type <code className="text-foreground">/</code> in the composer to open the command palette, then use arrows and Enter to run a command.
          </p>
        </div>
      </aside>
    </div>
  );
}

function ModelsContent({
  data,
  providerModelCatalog,
  providerModelActions,
  activeProvider,
  activeProviderModel,
  currentSessionId,
  onSelectProviderModel,
}: {
  data: ModelCommandData;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  activeProvider: LLMProvider;
  activeProviderModel: string;
  currentSessionId: string | null;
  onSelectProviderModel: CommandResultModalProps['onSelectProviderModel'];
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [changingModel, setChangingModel] = useState<string | null>(null);
  const [pendingSessionModel, setPendingSessionModel] = useState<string | null>(null);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const [managingModels, setManagingModels] = useState(false);
  const currentProvider = (data?.current?.provider || 'claude') as LLMProvider;
  const currentModel = activeProvider === currentProvider
    ? activeProviderModel
    : pendingSessionModel ?? data?.current?.model ?? 'Unknown';
  const providerLabel = data?.current?.providerLabel || getProviderLabel(currentProvider);
  const liveDefinition = providerModelCatalog[currentProvider];
  const availableOptions = useMemo<ProviderModelOption[]>(() => {
    if (liveDefinition?.OPTIONS && liveDefinition.OPTIONS.length > 0) {
      return liveDefinition.OPTIONS;
    }

    if (Array.isArray(data?.availableOptions) && data.availableOptions.length > 0) {
      return data.availableOptions;
    }

    const availableModels = Array.isArray(data?.availableModels) ? data.availableModels : [];
    return availableModels.map((model) => ({ value: model, label: model }));
  }, [data, liveDefinition]);
  const filteredOptions = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return availableOptions;
    }

    return availableOptions.filter((option) => {
      const haystack = `${option.value} ${option.label || ''} ${option.description || ''}`.toLowerCase();
      return haystack.includes(normalized);
    });
  }, [availableOptions, query]);

  const hasConcreteSessionId = typeof currentSessionId === 'string' && currentSessionId.trim().length > 0;
  const showSearch = availableOptions.length > 6;

  const handleSelectModel = async (model: string) => {
    setChangingModel(model);
    try {
      const result = await onSelectProviderModel(currentProvider, model, currentSessionId);
      if (result.scope === 'session') {
        setPendingSessionModel(result.model);
        setSelectionNotice(`This session now uses ${result.model}.`);
        return;
      }

      setPendingSessionModel(null);
      setSelectionNotice(`Default ${providerLabel} model set to ${result.model}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : t('chat:misc.modelChangeFailed');
      setSelectionNotice(message);
    } finally {
      setChangingModel(null);
    }
  };

  if (managingModels) {
    return (
      <ModelLibraryPanel
        initialProvider={currentProvider}
        providerModelCatalog={providerModelCatalog}
        actions={providerModelActions}
        onDone={() => setManagingModels(false)}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-border/70 bg-muted/20 px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
            Active model · {providerLabel}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="break-all font-mono text-sm font-semibold text-foreground">{currentModel}</span>
            {pendingSessionModel && pendingSessionModel !== currentModel && (
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-emerald-500 dark:text-emerald-400">
                → {pendingSessionModel} next
              </span>
            )}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setManagingModels(true)}
          className="h-9 shrink-0 rounded-xl bg-background px-3 text-xs"
        >
          <Plus className="h-3.5 w-3.5" />
          Manage models
        </Button>
      </div>

      {showSearch && (
        <SearchField value={query} onChange={setQuery} placeholder={`Search ${providerLabel} models...`} />
      )}

      {filteredOptions.length > 0 ? (
        <div className="scrollbar-thin -mr-1 min-h-0 flex-1 overflow-y-auto pr-1">
          <div className="grid gap-2 md:grid-cols-2">
            {filteredOptions.map((option, index) => {
              const isCurrent = option.value === currentModel;
              const isPendingSelection = option.value === pendingSessionModel;
              const isChanging = option.value === changingModel;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => handleSelectModel(option.value)}
                  disabled={Boolean(changingModel)}
                  aria-label={`Select model ${option.value}`}
                  className={`settings-content-enter group flex min-h-16 flex-col rounded-2xl border p-3 text-left shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60 ${
                    isCurrent
                      ? 'border-primary/45 bg-primary/10'
                      : isPendingSelection
                        ? 'border-emerald-500/35 bg-emerald-500/10'
                        : 'border-border/70 bg-background/80 hover:border-primary/30 hover:bg-background'
                  }`}
                  style={{ animationDelay: `${Math.min(index * 14, 180)}ms` }}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="break-words text-sm font-semibold text-foreground">{option.label || option.value}</span>
                    <span className="flex shrink-0 items-center gap-2">
                      {option.isCustom && <Badge className="rounded-full px-2 py-0 text-[9px]">Custom</Badge>}
                      {isCurrent ? (
                        <BadgeCheck className="h-4 w-4 shrink-0 text-primary" />
                      ) : isChanging ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      ) : null}
                    </span>
                  </span>
                  {option.label !== option.value && (
                    <span className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{option.value}</span>
                  )}
                  {option.description && (
                    <span className="mt-1 text-xs leading-5 text-muted-foreground">{option.description}</span>
                  )}
                  {isCurrent && (
                    <span className="mt-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">Current selection</span>
                  )}
                  {isPendingSelection && !isCurrent && (
                    <span className="mt-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-emerald-500 dark:text-emerald-400">
                      Session model
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-border bg-background/60 px-4 py-10 text-center text-sm text-muted-foreground">
          No models match that search.
        </div>
      )}

      {/* Single quiet line of guidance / feedback */}
      <p className="shrink-0 text-[11px] leading-4 text-muted-foreground">
        {selectionNotice ? (
          <span className="text-foreground">{selectionNotice}</span>
        ) : hasConcreteSessionId ? (
          t('chat:misc.choiceSavedSession')
        ) : (
          t('chat:misc.choiceSavedDefault')
        )}
      </p>
    </div>
  );
}

function CostContent({ data }: { data: CostCommandData }) {
  const used = Number(data.tokenUsage?.used ?? 0);
  const total = Number(data.tokenUsage?.total ?? 0);
  const model = data.model || 'Unknown';
  const provider = getProviderLabel(data.provider, data.provider || 'Unknown');
  const hasBreakdown =
    typeof data.tokenBreakdown?.input === 'number' ||
    typeof data.tokenBreakdown?.output === 'number';
  const usageRows = [
    { label: 'Total tokens used', value: formatNumber(used), icon: Activity },
    ...(hasBreakdown
      ? [
          {
            label: 'Input tokens',
            value: formatNumber(Number(data.tokenBreakdown?.input ?? 0)),
            icon: TerminalSquare,
          },
          {
            label: 'Output tokens',
            value: formatNumber(Number(data.tokenBreakdown?.output ?? 0)),
            icon: Coins,
          },
        ]
      : [
          {
            label: 'Breakdown',
            value: 'Unavailable',
            icon: TerminalSquare,
          },
        ]),
    // Only when it is consistent with what was actually used. Claude reports
    // the window its model has once a turn completes, but until then (and for
    // providers that report none) it is the CONTEXT_WINDOW setting, which cannot
    // know whether a session runs a 200K or a 1M variant of the same model —
    // and a row reading "used 404,009 / window 160,000" is worse than no row.
    ...(total > used
      ? [{ label: 'Context window', value: formatNumber(total), icon: Gauge }]
      : []),
  ];

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-2xl border border-border/70 bg-background/75">
        {usageRows.map((row) => {
          const Icon = row.icon;

          return (
            <div
              key={row.label}
              className="flex items-center justify-between gap-4 border-b border-border/60 px-4 py-3 last:border-b-0"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="truncate text-sm font-medium text-foreground">{row.label}</span>
              </div>
              <span className="shrink-0 font-mono text-sm font-semibold text-foreground">{row.value}</span>
            </div>
          );
        })}
      </div>

      <div className="rounded-2xl border border-border/70 bg-muted/20 p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">Provider</p>
            <p className="mt-1 text-sm font-semibold text-foreground">{provider}</p>
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">Model</p>
            <p className="mt-1 break-all font-mono text-sm text-foreground">{model}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

function StatusContent({ data }: { data: StatusCommandData }) {
  const memoryRssMb = data.memoryUsage?.rssMb;
  const rows = [
    { label: 'Package', value: data.packageName || 'claude-code-ui', icon: Package },
    { label: 'Version', value: data.version || 'Unknown', icon: BadgeCheck, tone: 'success' as const },
    { label: 'Uptime', value: data.uptime || 'Unknown', icon: Timer },
    { label: 'Provider', value: getProviderLabel(data.provider, data.provider || 'Unknown'), icon: Server, tone: 'primary' as const },
    { label: 'Model', value: data.model || 'Unknown', icon: Cpu },
    { label: 'Node.js', value: data.nodeVersion || 'Unknown', icon: TerminalSquare },
    { label: 'Platform', value: data.platform || 'Unknown', icon: Activity },
    { label: 'Memory', value: typeof memoryRssMb === 'number' ? `${memoryRssMb} MB RSS` : 'Unknown', icon: Gauge },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between rounded-3xl border border-emerald-500/25 bg-emerald-500/10 p-4">
        <div className="flex items-center gap-3">
          <span className="relative flex h-3 w-3">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-3 w-3 rounded-full bg-emerald-500" />
          </span>
          <div>
            <p className="text-sm font-semibold text-foreground">Runtime online</p>
            <p className="text-xs text-muted-foreground">Process {data.pid ? `#${data.pid}` : 'status'} is responding.</p>
          </div>
        </div>
        <Badge className="rounded-full bg-emerald-500 text-white hover:bg-emerald-500">Healthy</Badge>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map((row) => (
          <MetricCard key={row.label} label={row.label} value={String(row.value)} icon={row.icon} tone={row.tone} />
        ))}
      </div>
    </div>
  );
}

/** One MCP server as the chat's live process reports it. Mirrors the server's LiveMcpServerStatus. */
type LiveMcpServerStatus = {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  error?: string;
  scope?: string;
  transport?: string;
  target?: string;
  serverVersion?: string;
  toolCount: number;
};

type SessionMcpStatusResponse = { data: { live: boolean; servers: LiveMcpServerStatus[] } };

const MCP_STATUS_CLASSES: Record<LiveMcpServerStatus['status'], string> = {
  connected: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
  failed: 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-300',
  'needs-auth': 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-300',
  pending: 'border-border/70 bg-muted text-muted-foreground',
  disabled: 'border-border/70 bg-muted text-muted-foreground',
};

// A server that is still connecting settles on its own; re-read until it has.
const MCP_PENDING_POLL_MS = 2000;

// Scopes every provider supports.
const MCP_ADD_SCOPES: McpScope[] = ['user', 'project'];

// Claude's own precedence when one name is configured in several scopes.
const MCP_SCOPE_PRECEDENCE: McpScope[] = ['local', 'project', 'user'];

/** The config entry behind a live server; undefined for servers that come from elsewhere, such as claude.ai connectors. */
const findConfiguredServer = (configured: ProviderMcpServer[], live: LiveMcpServerStatus): ProviderMcpServer | undefined => {
  const entries = configured.filter((entry) => entry.name === live.name);
  return entries.find((entry) => entry.scope === live.scope)
    ?? entries.sort((left, right) => MCP_SCOPE_PRECEDENCE.indexOf(left.scope) - MCP_SCOPE_PRECEDENCE.indexOf(right.scope))[0];
};

function McpContent({ data, selectedProject }: { data: McpCommandData; selectedProject: McpProject | null }) {
  const { t } = useTranslation();
  const provider = (data.provider || 'claude') as LLMProvider;
  const sessionId = data.sessionId || null;
  // The live process's server list; null until the first read lands.
  const [servers, setServers] = useState<LiveMcpServerStatus[] | null>(null);
  // False when no process holds the chat, so there is nothing to reconnect.
  const [live, setLive] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Servers with a reconnect in flight, so their buttons spin and stay disabled.
  const [reconnecting, setReconnecting] = useState<Set<string>>(() => new Set());
  // The last reconnect failure per server; the SDK's own status error is often empty after one.
  const [reconnectErrors, setReconnectErrors] = useState<Record<string, string>>({});

  const applyStatus = useCallback((body: SessionMcpStatusResponse) => {
    setLive(body.data.live);
    setServers(body.data.servers);
    setLoadError(null);
  }, []);

  const load = useCallback(async () => {
    if (!sessionId) {
      return;
    }
    try {
      applyStatus(await readApiJson<SessionMcpStatusResponse>(await api.providers.sessionMcpStatus(provider, sessionId)));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [applyStatus, provider, sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Servers whose sign-in page is open; polled until the process reports them past needs-auth.
  const [awaitingAuth, setAwaitingAuth] = useState<Set<string>>(() => new Set());
  // Redirect URLs pasted by hand, for a browser that cannot reach the process's localhost callback.
  const [callbackDrafts, setCallbackDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!servers || awaitingAuth.size === 0) {
      return;
    }
    const stillWaiting = new Set([...awaitingAuth].filter((name) => servers.some((server) => server.name === name && server.status === 'needs-auth')));
    if (stillWaiting.size !== awaitingAuth.size) {
      setAwaitingAuth(stillWaiting);
    }
  }, [awaitingAuth, servers]);

  const hasPending = Boolean(servers?.some((server) => server.status === 'pending')) || awaitingAuth.size > 0;
  useEffect(() => {
    if (!hasPending) {
      return undefined;
    }
    const timer = window.setTimeout(() => void load(), MCP_PENDING_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [hasPending, load, servers]);

  const reconnect = useCallback(async (serverName: string) => {
    if (!sessionId) {
      return;
    }
    setReconnecting((current) => new Set(current).add(serverName));
    setReconnectErrors(({ [serverName]: _cleared, ...rest }) => rest);
    try {
      applyStatus(await readApiJson<SessionMcpStatusResponse>(
        await api.providers.reconnectSessionMcpServer(provider, sessionId, serverName),
      ));
    } catch (error) {
      setReconnectErrors((current) => ({ ...current, [serverName]: error instanceof Error ? error.message : String(error) }));
      await load();
    } finally {
      setReconnecting((current) => {
        const next = new Set(current);
        next.delete(serverName);
        return next;
      });
    }
  }, [applyStatus, load, provider, sessionId]);

  const markBusy = useCallback((serverName: string, busy: boolean) => {
    setReconnecting((current) => {
      const next = new Set(current);
      if (busy) {
        next.add(serverName);
      } else {
        next.delete(serverName);
      }
      return next;
    });
  }, []);

  const authenticate = useCallback(async (serverName: string) => {
    if (!sessionId) {
      return;
    }
    // Opened before the request so the popup blocker still sees it as part of the click.
    const signInTab = window.open('', '_blank');
    markBusy(serverName, true);
    setReconnectErrors(({ [serverName]: _cleared, ...rest }) => rest);
    try {
      const body = await readApiJson<{ data: { authUrl?: string } }>(
        await api.providers.authenticateSessionMcpServer(provider, sessionId, serverName),
      );
      const authUrl = body.data.authUrl;
      if (authUrl) {
        if (signInTab) {
          signInTab.opener = null;
          signInTab.location.href = authUrl;
        } else {
          window.open(authUrl, '_blank', 'noopener');
        }
        setAwaitingAuth((current) => new Set(current).add(serverName));
      } else {
        signInTab?.close();
      }
      await load();
    } catch (error) {
      signInTab?.close();
      setReconnectErrors((current) => ({ ...current, [serverName]: error instanceof Error ? error.message : String(error) }));
    } finally {
      markBusy(serverName, false);
    }
  }, [load, markBusy, provider, sessionId]);

  const submitCallback = useCallback(async (serverName: string) => {
    const callbackUrl = callbackDrafts[serverName]?.trim();
    if (!sessionId || !callbackUrl) {
      return;
    }
    markBusy(serverName, true);
    setReconnectErrors(({ [serverName]: _cleared, ...rest }) => rest);
    try {
      applyStatus(await readApiJson<SessionMcpStatusResponse>(
        await api.providers.submitSessionMcpOAuthCallback(provider, sessionId, serverName, callbackUrl),
      ));
      setCallbackDrafts(({ [serverName]: _sent, ...rest }) => rest);
    } catch (error) {
      setReconnectErrors((current) => ({ ...current, [serverName]: error instanceof Error ? error.message : String(error) }));
    } finally {
      markBusy(serverName, false);
    }
  }, [applyStatus, callbackDrafts, markBusy, provider, sessionId]);

  const currentProjects = useMemo(() => (selectedProject ? [selectedProject] : []), [selectedProject]);
  const {
    servers: configuredServers,
    isLoading: isLoadingConfigured,
    loadError: configLoadError,
    deleteError,
    serverForm,
    openForm,
    closeForm,
    submitForm,
    deleteServer,
  } = useMcpServers({ selectedProvider: provider, currentProjects });
  // Servers removed from this window, with the scope they came from: the running process keeps them until it is replaced.
  const [removedScopes, setRemovedScopes] = useState<Record<string, McpScope>>({});

  const removeServer = useCallback(async (server: ProviderMcpServer) => {
    if (await deleteServer(server)) {
      setRemovedScopes((current) => ({ ...current, [server.name]: server.scope }));
    }
  }, [deleteServer]);

  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  // Typing anywhere in the window filters: a printable key pulls focus into the search field before it lands.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const input = searchRef.current;
      if (!input || document.querySelector('[data-escape-layer]') || event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      const active = document.activeElement;
      if (active === input || active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        return;
      }
      if (event.key === ' ' && active instanceof HTMLButtonElement) {
        return;
      }
      input.focus();
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  const filteredServers = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!servers || !normalized) {
      return servers ?? [];
    }
    return servers.filter((server) => (
      [server.name, server.status, t(`chat:misc.mcp.status.${server.status}`, { defaultValue: server.status }), server.scope, server.transport, server.target]
        .filter(Boolean).join(' ').toLowerCase().includes(normalized)
    ));
  }, [query, servers, t]);

  // Configured servers the process does not hold: just added, or every one when no process runs.
  const notStartedServers = useMemo(() => {
    const liveNames = new Set((servers ?? []).map((server) => server.name));
    return configuredServers.filter((server) => !liveNames.has(server.name));
  }, [configuredServers, servers]);
  const filteredNotStarted = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return notStartedServers.filter((server) => (
      [server.name, t('chat:misc.mcp.status.notStarted'), server.scope, server.transport, server.url, server.command, ...(server.args ?? [])]
        .filter(Boolean).join(' ').toLowerCase().includes(normalized)
    ));
  }, [notStartedServers, query, t]);

  const failedNames = (servers ?? []).filter((server) => server.status === 'failed').map((server) => server.name);
  const connectedCount = (servers ?? []).filter((server) => server.status === 'connected').length;

  const hasProcess = Boolean(sessionId) && live;
  const isLoadingServers = isLoadingConfigured || Boolean(sessionId && !servers && !loadError);
  const totalServers = (servers?.length ?? 0) + notStartedServers.length;
  const errorMessage = loadError || configLoadError;
  const summary = !sessionId
    ? t('chat:misc.mcp.noSession')
    : !live
      ? t('chat:misc.mcp.notLive')
      : servers && t('chat:misc.mcp.summary', { connected: connectedCount, total: servers.length });

  const renderRemoveButton = (server: ProviderMcpServer | undefined) => server && !isManagedMcpServer(server.name) && (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="shrink-0 rounded-xl text-red-600 hover:text-red-700"
      title={t('chat:misc.mcp.remove', { name: server.name })}
      aria-label={t('chat:misc.mcp.remove', { name: server.name })}
      onClick={() => void removeServer(server)}
    >
      <Trash2 className="h-3.5 w-3.5" />
    </Button>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {summary}
        </p>
        <div className="flex flex-wrap gap-2">
          {failedNames.length > 1 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-xl"
              onClick={() => failedNames.forEach((name) => void reconnect(name))}
            >
              <RotateCw className="mr-1.5 h-3.5 w-3.5" />
              {t('chat:misc.mcp.reconnectAll')}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" className="rounded-xl" onClick={() => void load()}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            {t('chat:misc.mcp.refresh')}
          </Button>
          <Button type="button" size="sm" className="rounded-xl" onClick={() => openForm()}>
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            {t('chat:misc.mcp.add')}
          </Button>
        </div>
      </div>

      {errorMessage && (
        <p className="text-sm text-red-600 dark:text-red-300">{t('chat:misc.mcp.loadFailed', { message: errorMessage })}</p>
      )}
      {deleteError && <p className="text-sm text-red-600 dark:text-red-300">{deleteError}</p>}

      {totalServers > 0 && (
        <SearchField value={query} onChange={setQuery} placeholder={t('chat:misc.mcp.filter')} inputRef={searchRef} />
      )}

      {totalServers === 0 ? (
        isLoadingServers
          ? <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          : !errorMessage && <p className="text-sm text-muted-foreground">{t('chat:misc.mcp.noServers')}</p>
      ) : filteredServers.length + filteredNotStarted.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('chat:misc.mcp.noMatch')}</p>
      ) : (
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pr-1">
          <div className="overflow-hidden rounded-2xl border border-border/70 bg-background/75">
            {filteredServers.map((server) => {
              const isReconnecting = reconnecting.has(server.name);
              const error = reconnectErrors[server.name] || (server.status === 'failed' ? server.error : undefined);
              const configured = findConfiguredServer(configuredServers, server);
              const removedScope = configured ? undefined : removedScopes[server.name];
              return (
                <div key={server.name} className="flex items-start justify-between gap-3 border-b border-border/60 px-4 py-3 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-all text-sm font-semibold text-foreground">{server.name}</span>
                      <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${MCP_STATUS_CLASSES[server.status] ?? MCP_STATUS_CLASSES.pending}`}>
                        {server.status === 'pending' && <Loader2 className="h-3 w-3 animate-spin" />}
                        {t(`chat:misc.mcp.status.${server.status}`, { defaultValue: server.status })}
                      </span>
                      {removedScope && (
                        <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${MCP_STATUS_CLASSES.disabled}`}>
                          {t('chat:misc.mcp.status.removed')}
                        </span>
                      )}
                      {server.status === 'connected' && (
                        <span className="text-xs text-muted-foreground">{t('chat:misc.mcp.tools', { count: server.toolCount })}</span>
                      )}
                    </div>
                    <p className="mt-1 break-all text-xs text-muted-foreground">
                      {[server.scope, server.transport, server.target].filter(Boolean).join(' · ')}
                    </p>
                    {removedScope && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t(removedScope === 'user' ? 'chat:misc.mcp.disconnectsNextMessage' : 'chat:misc.mcp.disconnectsNextStart')}
                      </p>
                    )}
                    {error && <p className="mt-1 break-words text-xs text-red-600 dark:text-red-300">{error}</p>}
                    {awaitingAuth.has(server.name) && (
                      <form
                        className="mt-2 flex gap-2"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void submitCallback(server.name);
                        }}
                      >
                        <Input
                          value={callbackDrafts[server.name] ?? ''}
                          onChange={(event) => setCallbackDrafts((current) => ({ ...current, [server.name]: event.target.value }))}
                          placeholder={t('chat:misc.mcp.callbackPlaceholder')}
                          className="h-8 rounded-lg text-xs"
                        />
                        <Button type="submit" variant="outline" size="sm" className="shrink-0 rounded-lg" disabled={isReconnecting || !callbackDrafts[server.name]?.trim()}>
                          {t('chat:misc.mcp.submitCallback')}
                        </Button>
                      </form>
                    )}
                  </div>
                  {removedScope ? null : server.status === 'needs-auth' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="shrink-0 rounded-xl"
                      disabled={isReconnecting}
                      onClick={() => void authenticate(server.name)}
                    >
                      {isReconnecting
                        ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        : <KeyRound className="mr-1.5 h-3.5 w-3.5" />}
                      {t('chat:misc.mcp.signIn')}
                    </Button>
                  ) : server.status !== 'disabled' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="shrink-0 rounded-xl"
                      disabled={isReconnecting}
                      onClick={() => void reconnect(server.name)}
                    >
                      {isReconnecting
                        ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        : <RotateCw className="mr-1.5 h-3.5 w-3.5" />}
                      {t('chat:misc.mcp.reconnect')}
                    </Button>
                  )}
                  {renderRemoveButton(configured)}
                </div>
              );
            })}
            {filteredNotStarted.map((server) => (
              <div key={`${server.scope}:${server.name}`} className="flex items-start justify-between gap-3 border-b border-border/60 px-4 py-3 last:border-b-0">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all text-sm font-semibold text-foreground">{server.name}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${MCP_STATUS_CLASSES.pending}`}>
                      {t('chat:misc.mcp.status.notStarted')}
                    </span>
                  </div>
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {[server.scope, server.transport, server.url || [server.command, ...(server.args ?? [])].join(' ')].filter(Boolean).join(' · ')}
                  </p>
                  {hasProcess && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(server.scope === 'user' ? 'chat:misc.mcp.connectsNextMessage' : 'chat:misc.mcp.connectsNextStart')}
                    </p>
                  )}
                </div>
                {renderRemoveButton(server)}
              </div>
            ))}
          </div>
        </div>
      )}

      {serverForm && (
        <McpServerFormModal
          provider={provider}
          editingServer={null}
          currentProjects={currentProjects}
          supportedScopes={MCP_ADD_SCOPES}
          onClose={closeForm}
          onSubmit={submitForm}
        />
      )}
    </div>
  );
}

/**
 * Rendered by chat's ChatInterface to present the result of a slash command
 * (help, model picker, cost, status or MCP servers) in a modal over the transcript.
 */
function CommandResultModal({
  payload,
  onClose,
  providerModelCatalog,
  providerModelActions,
  activeProvider,
  activeProviderModel,
  currentSessionId,
  selectedProject,
  onSelectProviderModel,
}: CommandResultModalProps) {
  const { t } = useTranslation();
  const isOpen = Boolean(payload);
  const kind = payload?.kind;
  const isModelsModal = kind === 'models';

  const modalMeta = {
    help: {
      eyebrow: t('chat:misc.modalMeta.helpEyebrow'),
      title: t('chat:misc.modalMeta.helpTitle'),
      subtitle: t('chat:misc.modalMeta.helpSubtitle'),
      icon: CircleHelp,
    },
    models: {
      eyebrow: t('chat:misc.modalMeta.modelsEyebrow'),
      title: t('chat:misc.modalMeta.modelsTitle'),
      subtitle: t('chat:misc.modalMeta.modelsSubtitle'),
      icon: Cpu,
    },
    cost: {
      eyebrow: t('chat:misc.modalMeta.costEyebrow'),
      title: t('chat:misc.modalMeta.costTitle'),
      subtitle: t('chat:misc.modalMeta.costSubtitle'),
      icon: Coins,
    },
    status: {
      eyebrow: t('chat:misc.modalMeta.statusEyebrow'),
      title: t('chat:misc.modalMeta.statusTitle'),
      subtitle: t('chat:misc.modalMeta.statusSubtitle'),
      icon: Activity,
    },
    mcp: {
      eyebrow: t('chat:misc.modalMeta.mcpEyebrow'),
      title: t('chat:misc.modalMeta.mcpTitle'),
      subtitle: '',
      icon: Plug,
    },
  } as const;

  const activeMeta = kind ? modalMeta[kind] : null;
  const HeaderIcon = activeMeta?.icon || Sparkles;

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[min(92dvh,48rem)] w-[calc(100vw-1rem)] max-w-5xl flex-col overflow-hidden rounded-3xl border-border/80 bg-popover/95 p-0 shadow-2xl backdrop-blur-xl sm:w-[min(94vw,64rem)]">
        <DialogTitle>{activeMeta?.title || t('chat:misc.modalMeta.commandResult')}</DialogTitle>

        <div
          className={`flex shrink-0 items-start justify-between gap-3 border-b border-border bg-popover ${
            isModelsModal ? 'px-4 py-3 sm:px-5 sm:py-4' : 'px-4 py-4 sm:px-6 sm:py-5'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-foreground ${
                isModelsModal ? 'h-9 w-9' : 'h-10 w-10'
              }`}
            >
              <HeaderIcon className={isModelsModal ? 'h-4 w-4' : 'h-5 w-5'} />
            </div>
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                {activeMeta?.eyebrow}
              </p>
              <p className="mt-0.5 text-lg font-semibold tracking-tight text-foreground sm:text-xl">
                {activeMeta?.title}
              </p>
              {activeMeta?.subtitle && (
                <p className="mt-0.5 max-w-2xl text-sm leading-5 text-muted-foreground">
                  {activeMeta.subtitle}
                </p>
              )}
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="h-8 w-8 shrink-0 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t('chat:misc.closeModal')}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="settings-content-enter min-h-0 flex-1 overflow-hidden px-4 py-4 sm:px-6 sm:py-5">
          {payload?.kind === 'help' && <HelpContent data={payload.data as HelpCommandData} />}
          {payload?.kind === 'models' && (
            <ModelsContent
              data={payload.data as ModelCommandData}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              activeProvider={activeProvider}
              activeProviderModel={activeProviderModel}
              currentSessionId={currentSessionId}
              onSelectProviderModel={onSelectProviderModel}
            />
          )}
          {payload?.kind === 'cost' && <CostContent data={payload.data as CostCommandData} />}
          {payload?.kind === 'status' && <StatusContent data={payload.data as StatusCommandData} />}
          {payload?.kind === 'mcp' && <McpContent data={payload.data as McpCommandData} selectedProject={selectedProject} />}
        </div>

        <div className="flex shrink-0 flex-col gap-3 border-t border-border/70 bg-muted/20 px-4 py-3 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-2">
            <Gauge className="h-3.5 w-3.5" />
            {t('chat:misc.escClosesModal')}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onClose} className="rounded-xl">
            {t('chat:misc.close')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Memoized: chat re-renders on every keystroke and this modal is closed for almost all of them. */
export default memo(CommandResultModal);

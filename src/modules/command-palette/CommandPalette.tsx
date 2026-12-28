import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogContent,
  DialogTitle,
  HighlightedSnippet,
  LLMProviderLogo,
} from '@/shared/ui';
import { api, readApiJson } from '@/shared/api';
import { useChatSearch } from '@/shared/hooks/useChatSearch';
import type { RecentConversationListItem } from '@/shared/types';
import { formatCompactAge } from '@/shared/utils';
import { OPEN_COMMAND_PALETTE_EVENT } from '@/modules/command-palette/openCommandPalette';

const RECENT_LIMIT = 8;
const RESULT_LIMIT = 30;

type PaletteRow = {
  sessionId: string;
  provider: RecentConversationListItem['provider'];
  sessionTitle: string;
  titleHighlight: { start: number; end: number } | null;
  projectDisplayName: string;
  lastActivity: string | null;
  isArchived: boolean;
  snippet: { snippet: string; highlights: Array<{ start: number; end: number }> } | null;
};

function useRecentChats(open: boolean): RecentConversationListItem[] {
  const [recent, setRecent] = React.useState<RecentConversationListItem[]>([]);
  React.useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const { data } = await readApiJson<{ data: { conversations: RecentConversationListItem[] } }>(
          await api.recentConversations({ limit: RECENT_LIMIT }),
        );
        if (!cancelled) {
          setRecent(data.conversations);
        }
      } catch (error) {
        console.error('[CommandPalette] Failed to load recent chats:', error);
      }
    })();
    return () => { cancelled = true; };
  }, [open]);
  return recent;
}

/**
 * Ctrl+K: finds any chat, visible or archived, in every project, by its title or a prompt typed into it.
 * With nothing typed it lists the most recent chats.
 */
function CommandPalette() {
  const { t } = useTranslation();
  const [open, setOpenState] = React.useState(false);
  const [search, setSearch] = React.useState('');
  // Every close clears the query, so the palette always opens on the recent chats.
  const setOpen = React.useCallback((next: boolean | ((previous: boolean) => boolean)) => {
    setOpenState((previous) => {
      const value = typeof next === 'function' ? next(previous) : next;
      if (!value) setSearch('');
      return value;
    });
  }, []);
  const navigate = useNavigate();

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCmdK = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k';
      if (!isCmdK) return;
      e.preventDefault();
      setOpen((prev) => !prev);
    };
    const handleOpen = () => setOpen(true);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, handleOpen);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, handleOpen);
    };
  }, [setOpen]);

  const recent = useRecentChats(open);
  const chatSearch = useChatSearch({ query: search, scope: 'all', source: 'palette', enabled: open, limit: RESULT_LIMIT });
  const shownResult = chatSearch.latestResult;
  const trimmed = search.trim().toLowerCase();

  const rows = React.useMemo<PaletteRow[]>(() => {
    if (shownResult) {
      return shownResult.sessions.map((hit) => ({
        sessionId: hit.sessionId,
        provider: hit.provider,
        sessionTitle: hit.sessionTitle,
        titleHighlight: hit.titleHighlight,
        projectDisplayName: hit.projectDisplayName,
        lastActivity: hit.lastActivity,
        isArchived: hit.isArchived || hit.isProjectArchived,
        snippet: hit.matches[0] ?? null,
      }));
    }
    // A one-letter query is too short for the server; it narrows the recent chats by title instead.
    return recent
      .filter((chat) => !trimmed || chat.sessionTitle.toLowerCase().includes(trimmed))
      .map((chat) => ({ ...chat, titleHighlight: null, isArchived: false, snippet: null }));
  }, [recent, shownResult, trimmed]);

  const currentTime = new Date();

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-xl overflow-hidden p-0">
        <DialogTitle>{t('commandPalette.title')}</DialogTitle>
        {/* The server already matched the rows; cmdk's own fuzzy filter would drop prompt-only hits. */}
        <Command label={t('commandPalette.title')} shouldFilter={false}>
          <CommandInput placeholder={t('commandPalette.searchChats')} value={search} onValueChange={setSearch} />
          <CommandList>
            {!chatSearch.isSearching && <CommandEmpty>{t('commandPalette.noResults')}</CommandEmpty>}
            {rows.length > 0 && (
              <CommandGroup heading={shownResult ? t('commandPalette.groupMatchingChats') : t('commandPalette.groupRecentChats')}>
                {rows.map((row) => (
                  <CommandItem
                    key={row.sessionId}
                    value={row.sessionId}
                    onSelect={() => {
                      setOpen(false);
                      navigate(`/session/${row.sessionId}`);
                    }}
                    className="items-start"
                  >
                    <LLMProviderLogo provider={row.provider} className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <HighlightedSnippet
                          snippet={row.sessionTitle}
                          highlights={row.titleHighlight ? [row.titleHighlight] : []}
                          className="truncate text-sm text-foreground"
                        />
                        {row.isArchived && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                            {t('commandPalette.archived')}
                          </span>
                        )}
                        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground">
                          {formatCompactAge(row.lastActivity, currentTime)}
                        </span>
                      </div>
                      <span className="truncate text-[11px] text-muted-foreground">{row.projectDisplayName}</span>
                      {row.snippet && (
                        <div className="mt-0.5 flex">
                          <HighlightedSnippet snippet={row.snippet.snippet} highlights={row.snippet.highlights} className="line-clamp-2" />
                        </div>
                      )}
                    </div>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
          {(chatSearch.isSearching || shownResult) && (
            <div className="flex items-center justify-end gap-1.5 border-t px-3 py-1.5 text-[11px] tabular-nums text-muted-foreground">
              {chatSearch.isSearching
                ? <Loader2 className="h-3 w-3 animate-spin" />
                : shownResult && (
                  <span title={`server ${shownResult.timing.totalMs} ms · round trip ${shownResult.roundTripMs} ms`}>
                    {t('commandPalette.chatCount', { count: shownResult.totalSessions })} · {shownResult.roundTripMs} ms
                  </span>
                )}
            </div>
          )}
        </Command>
      </DialogContent>
    </Dialog>
  );
}

export default React.memo(CommandPalette);

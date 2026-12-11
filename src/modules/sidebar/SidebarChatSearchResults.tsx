import { Folder, Search } from 'lucide-react';
import type { TFunction } from 'i18next';

import { HighlightedSnippet, LLMProviderLogo } from '@/shared/ui';
import type { ChatSearchHit, ChatSearchResult } from '@/shared/types';
import { formatCompactAge } from '@/shared/utils';

type SidebarChatSearchResultsProps = {
  result: ChatSearchResult | null;
  isSearching: boolean;
  currentTime: Date;
  onOpen: (projectId: string | null, sessionId: string, provider: string, messageTimestamp?: string | null, messageSnippet?: string | null) => void;
  t: TFunction;
};

type ProjectGroup = { key: string; projectDisplayName: string; hits: ChatSearchHit[] };

/** Groups the hits by project, in the order each project's most recent hit comes. */
function groupByProject(hits: ChatSearchHit[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const hit of hits) {
    const key = hit.projectId ?? hit.projectPath ?? hit.projectDisplayName;
    const group = groups.get(key) ?? { key, projectDisplayName: hit.projectDisplayName, hits: [] };
    group.hits.push(hit);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Rendered by SidebarContent for the Conversations tab while a search is typed: every visible chat whose title or prompts match. */
export default function SidebarChatSearchResults({ result, isSearching, currentTime, onOpen, t }: SidebarChatSearchResultsProps) {
  if (!result) {
    return isSearching ? (
      <div className="flex justify-center px-4 py-10">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" aria-label={t('search.searching')} />
      </div>
    ) : null;
  }

  if (result.sessions.length === 0) {
    return (
      <div className="px-4 py-12 text-center md:py-8">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-muted md:mb-3">
          <Search className="h-6 w-6 text-muted-foreground" />
        </div>
        <h3 className="mb-2 text-base font-medium text-foreground md:mb-1">{t('search.noResults')}</h3>
        <p className="text-[10px] tabular-nums text-muted-foreground/60">{result.timing.totalMs} ms</p>
      </div>
    );
  }

  return (
    <div className="space-y-3 px-2" aria-live="polite">
      <div className="flex items-center justify-between px-1 py-0.5 text-[10px] tabular-nums text-muted-foreground/70">
        <span>{t('search.chatCount', { count: result.totalSessions })}</span>
        <span title={`server ${result.timing.totalMs} ms · round trip ${result.roundTripMs} ms`}>{result.roundTripMs} ms</span>
      </div>

      {groupByProject(result.sessions).map((group) => (
        <div key={group.key} className="space-y-0.5">
          <div className="flex items-center gap-1.5 px-1 py-1">
            <Folder className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
            <span className="truncate text-xs font-normal text-foreground">{group.projectDisplayName}</span>
          </div>
          {group.hits.map((hit) => {
            const age = formatCompactAge(hit.lastActivity, currentTime);
            return (
              <button
                key={hit.sessionId}
                type="button"
                className="w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/50"
                onClick={() => onOpen(hit.projectId, hit.sessionId, hit.provider, hit.matches[0]?.timestamp, hit.matches[0]?.snippet)}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <LLMProviderLogo provider={hit.provider} className="h-3 w-3 flex-shrink-0" />
                  <HighlightedSnippet
                    snippet={hit.sessionTitle}
                    highlights={hit.titleHighlight ? [hit.titleHighlight] : []}
                    className="truncate text-xs leading-4 text-foreground"
                  />
                  {age && <time className="flex-shrink-0 text-[10px] tabular-nums text-muted-foreground/70" dateTime={hit.lastActivity ?? undefined}>{age}</time>}
                </div>
                {hit.matches.length > 0 && (
                  <div className="mt-1 space-y-1 pl-4">
                    {hit.matches.map((match, index) => (
                      <div key={match.messageUuid ?? index} className="flex">
                        <HighlightedSnippet snippet={match.snippet} highlights={match.highlights} />
                      </div>
                    ))}
                    {hit.promptMatchCount > hit.matches.length && (
                      <p className="text-[10px] text-muted-foreground/60">+{hit.promptMatchCount - hit.matches.length}</p>
                    )}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

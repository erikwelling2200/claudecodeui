import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { ChatSearchResult, ChatSearchScope } from '@/shared/types';

/** The server answers shorter queries with an error. */
export const MIN_CHAT_SEARCH_QUERY_LENGTH = 2;
const DEBOUNCE_MS = 200;
const MAX_RECORDED_SEARCHES = 100;

type RecordedSearch = {
  at: string;
  source: string;
  scope: ChatSearchScope;
  queryLength: number;
  resultCount: number;
  serverMs: number;
  roundTripMs: number;
};

/** The last chat searches this tab ran, for reading timings from the dev tools console. */
type WindowWithSearchMetrics = Window & { __chatSearchMetrics?: RecordedSearch[] };

function recordSearch(source: string, result: ChatSearchResult): void {
  const metricsWindow = window as WindowWithSearchMetrics;
  const recorded = metricsWindow.__chatSearchMetrics ?? (metricsWindow.__chatSearchMetrics = []);
  recorded.push({
    at: new Date().toISOString(),
    source,
    scope: result.scope,
    queryLength: result.query.length,
    resultCount: result.totalSessions,
    serverMs: result.timing.totalMs,
    roundTripMs: result.roundTripMs,
  });
  if (recorded.length > MAX_RECORDED_SEARCHES) {
    recorded.splice(0, recorded.length - MAX_RECORDED_SEARCHES);
  }
  console.debug(`[chat-search] ${source}/${result.scope}: ${result.totalSessions} chats, server ${result.timing.totalMs} ms, round trip ${result.roundTripMs} ms`);
}

type UseChatSearchArgs = {
  query: string;
  scope: ChatSearchScope;
  /** Which part of the UI searches, recorded with the timings. */
  source: string;
  enabled?: boolean;
  limit?: number;
};

/**
 * Searches chat titles and typed prompts on the server once the query has settled.
 * `result` belongs to the query it names, so a caller can tell a stale answer from the current one.
 */
export function useChatSearch({ query, scope, source, enabled = true, limit = 50 }: UseChatSearchArgs) {
  const [result, setResult] = useState<ChatSearchResult | null>(null);
  const [failedQuery, setFailedQuery] = useState<string | null>(null);
  const trimmed = query.trim();
  const active = enabled && trimmed.length >= MIN_CHAT_SEARCH_QUERY_LENGTH;

  // A search that ends (query cleared, tab left) drops its answer, so the next one never starts on stale results.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (!active) setResult(null);
  }

  useEffect(() => {
    if (!active) {
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      const started = performance.now();
      void (async () => {
        try {
          const response = await api.searchChats({ searchQuery: trimmed, scope, source, limit }, controller.signal);
          const { data } = await readApiJson<{ data: Omit<ChatSearchResult, 'roundTripMs'> }>(response);
          const next: ChatSearchResult = { ...data, roundTripMs: Math.round(performance.now() - started) };
          recordSearch(source, next);
          setResult(next);
          setFailedQuery(null);
        } catch (error) {
          if (controller.signal.aborted) {
            return;
          }
          console.error('[chat-search] Search failed:', error);
          setFailedQuery(trimmed);
        }
      })();
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, limit, scope, source, trimmed]);

  const current = active && result?.query === trimmed.toLowerCase() && result.scope === scope ? result : null;
  return {
    /** The answer for the current query, or null while it is pending (or the query is too short). */
    result: current,
    /** The last answer for this scope, kept while a newer query is pending so lists do not flash empty. */
    latestResult: active && result?.scope === scope ? result : null,
    isSearching: active && !current && failedQuery !== trimmed,
    hasFailed: active && failedQuery === trimmed,
  };
}

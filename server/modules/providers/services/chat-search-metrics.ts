/**
 * Timings of the last chat searches, kept in memory so `/search/chats/metrics`
 * can show how fast each search surface is without a log file to dig through.
 */

export type ChatSearchTiming = {
  /** Whole request, from reading the session rows to the sorted result. */
  totalMs: number;
  /** Bringing the prompt index up to date: one stat per transcript, plus reading what changed. */
  refreshMs: number;
  /** Scanning titles and indexed prompts for the query. */
  matchMs: number;
  sessionsSearched: number;
  promptsSearched: number;
  filesChecked: number;
  /** Transcripts read from the start: new to the index, or rewritten since. */
  filesParsed: number;
  /** Transcripts that grew since they were indexed; only the new lines were read. */
  filesAppended: number;
  bytesRead: number;
};

export type ChatSearchMetric = ChatSearchTiming & {
  at: string;
  source: string;
  scope: string;
  queryLength: number;
  resultCount: number;
};

type SourceSummary = {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
};

const MAX_ENTRIES = 200;
const entries: ChatSearchMetric[] = [];

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

export const chatSearchMetrics = {
  record(metric: ChatSearchMetric): void {
    entries.push(metric);
    if (entries.length > MAX_ENTRIES) {
      entries.splice(0, entries.length - MAX_ENTRIES);
    }
  },

  /** The recorded searches, newest first, with per-source percentiles of `totalMs`. */
  snapshot(): { summary: Record<string, SourceSummary>; recent: ChatSearchMetric[] } {
    const bySource = new Map<string, number[]>();
    for (const entry of entries) {
      const list = bySource.get(entry.source) ?? [];
      list.push(entry.totalMs);
      bySource.set(entry.source, list);
    }

    const summary: Record<string, SourceSummary> = {};
    for (const [source, timings] of bySource) {
      const sorted = [...timings].sort((left, right) => left - right);
      summary[source] = {
        count: sorted.length,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        maxMs: sorted[sorted.length - 1],
      };
    }

    return { summary, recent: [...entries].reverse() };
  },
};

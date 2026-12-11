/**
 * Times chat search against this machine's own database and transcripts: one cold search (empty index),
 * then warm searches per scope. Reads only; the running server is not involved.
 *
 *   npm run bench:chat-search -- [query ...]
 */
import '../server/load-env.js';

import { searchChats } from '@/modules/providers/services/chat-search.service.js';
import type { ChatSearchScope } from '@/modules/providers/services/chat-search.service.js';

const queries = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['search', 'unity', 'merge develop', 'xq'];
const scopes: ChatSearchScope[] = ['active', 'archived', 'all'];

function line(label: string, result: Awaited<ReturnType<typeof searchChats>>) {
  const { timing } = result;
  console.log(
    `${label.padEnd(34)} ${String(result.totalSessions).padStart(4)} chats  total ${String(timing.totalMs).padStart(7)} ms`
    + `  index ${String(timing.refreshMs).padStart(7)} ms  match ${String(timing.matchMs).padStart(6)} ms`
    + `  | ${timing.sessionsSearched} chats, ${timing.promptsSearched} prompts, ${timing.filesChecked} stat, `
    + `${timing.filesParsed} parsed, ${timing.filesAppended} appended, ${Math.round(timing.bytesRead / 1024)} KiB`,
  );
}

const cold = await searchChats({ query: queries[0], scope: 'all', limit: 100, source: 'bench' });
line(`cold  all   "${queries[0]}"`, cold);

for (const query of queries) {
  for (const scope of scopes) {
    // Past the freshness window, so every warm search also pays its stat pass, as a real one does.
    await new Promise((resolve) => setTimeout(resolve, 1600));
    line(`warm  ${scope.padEnd(8)} "${query}"`, await searchChats({ query, scope, limit: 100, source: 'bench' }));
  }
}

const burst = await searchChats({ query: queries[0], scope: 'all', limit: 100, source: 'bench' });
line(`burst all   "${queries[0]}" (no stat)`, burst);

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, RotateCcw, Trash2 } from 'lucide-react';

import { CommentComposer } from '@/modules/comments/CommentComposer';
import type { CommentThreadsApi } from '@/modules/comments/hooks/useCommentThreads';
import type { CommentThread } from '@/shared/types';
import { Button } from '@/shared/ui';

type CommentThreadListProps = Omit<CommentThreadsApi, 'createThread'> & {
  // Threads whose passage was found in the document; the rest show as outdated.
  anchoredIds: Set<number>;
  activeThreadId: number | null;
  onActivate: (threadId: number | null) => void;
};

function shortQuote(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
}

function ThreadCard({
  thread,
  isOutdated,
  isActive,
  onActivate,
  reply,
  setStatus,
  removeThread,
}: { thread: CommentThread; isOutdated: boolean; isActive: boolean } & Pick<CommentThreadListProps, 'onActivate' | 'reply' | 'setStatus' | 'removeThread'>) {
  const { t } = useTranslation('common');
  const isResolved = thread.status === 'resolved';

  return (
    <div
      className={`rounded-md border p-2 text-sm transition-colors ${isActive ? 'border-primary/60 bg-primary/5' : 'border-border/60'} ${isResolved ? 'opacity-70' : ''}`}
      onClick={() => onActivate(isActive ? null : thread.id)}
    >
      <div className="mb-1.5 flex items-start gap-2">
        <blockquote className="min-w-0 flex-1 border-l-2 border-primary/40 pl-2 text-xs italic text-muted-foreground">
          {shortQuote(thread.anchor.exact)}
          {isOutdated && (
            <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px] not-italic">{t('comments.outdated', { defaultValue: 'outdated' })}</span>
          )}
        </blockquote>
        <div className="flex shrink-0 gap-0.5" onClick={(event) => event.stopPropagation()}>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground"
            title={isResolved ? t('comments.reopen', { defaultValue: 'Reopen' }) : t('comments.resolve', { defaultValue: 'Resolve' })}
            onClick={() => void setStatus(thread.id, isResolved ? 'open' : 'resolved')}
          >
            {isResolved ? <RotateCcw /> : <Check />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground"
            title={t('comments.delete', { defaultValue: 'Delete' })}
            onClick={() => void removeThread(thread.id)}
          >
            <Trash2 />
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        {thread.messages.map((message) => (
          <div key={message.id}>
            <span className="text-xs font-semibold">
              {message.author === 'claude' ? 'Claude' : t('comments.you', { defaultValue: 'You' })}
            </span>
            <p className="whitespace-pre-wrap break-words text-sm">{message.body}</p>
          </div>
        ))}
      </div>

      {!isResolved && isActive && (
        <div className="mt-2" onClick={(event) => event.stopPropagation()}>
          <CommentComposer
            submitLabel={t('comments.reply', { defaultValue: 'Reply' })}
            onSubmit={(body) => reply(thread.id, body)}
          />
        </div>
      )}
    </div>
  );
}

/** Open threads of a document with their replies; resolved threads fold away under a count. */
export function CommentThreadList({ threads, anchoredIds, activeThreadId, onActivate, reply, setStatus, removeThread }: CommentThreadListProps) {
  const { t } = useTranslation('common');
  const [showResolved, setShowResolved] = useState(false);
  if (threads.length === 0) return null;

  const open = threads.filter((thread) => thread.status === 'open');
  const resolved = threads.filter((thread) => thread.status === 'resolved');
  const renderThread = (thread: CommentThread) => (
    <ThreadCard
      key={thread.id}
      thread={thread}
      isOutdated={!anchoredIds.has(thread.id)}
      isActive={thread.id === activeThreadId}
      onActivate={onActivate}
      reply={reply}
      setStatus={setStatus}
      removeThread={removeThread}
    />
  );

  return (
    <div className="flex flex-col gap-2">
      {open.map(renderThread)}
      {resolved.length > 0 && (
        <button
          type="button"
          className="self-start text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setShowResolved((value) => !value)}
        >
          {t('comments.resolvedCount', { count: resolved.length, defaultValue: '{{count}} resolved' })}
        </button>
      )}
      {showResolved && resolved.map(renderThread)}
    </div>
  );
}

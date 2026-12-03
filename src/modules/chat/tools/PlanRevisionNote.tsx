import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, PencilLine } from 'lucide-react';

import { cn } from '@/shared/utils';
import type { PlanRevisionRequest } from '@/modules/chat/utils/planReview';

type PlanRevisionNoteProps = {
  request: PlanRevisionRequest;
};

/**
 * Rendered by chat's MessageComponent in place of the error row when a plan was
 * sent back for revision: the user's reply in full, and the comments that went
 * with it one click away.
 */
export const PlanRevisionNote: React.FC<PlanRevisionNoteProps> = ({ request }) => {
  const { t } = useTranslation('chat');
  const [showComments, setShowComments] = useState(false);
  const hasComments = request.commentCount > 0;

  return (
    <div className="mt-2 overflow-hidden rounded-lg border border-border/60 bg-muted/30">
      <div
        role={hasComments ? 'button' : undefined}
        tabIndex={hasComments ? 0 : undefined}
        aria-expanded={hasComments ? showComments : undefined}
        onClick={() => hasComments && setShowComments((open) => !open)}
        onKeyDown={(event) => {
          if (hasComments && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            setShowComments((open) => !open);
          }
        }}
        className={cn('flex items-center gap-2 px-2.5 py-1.5 outline-none', hasComments && 'cursor-pointer focus-visible:ring-1 focus-visible:ring-ring')}
      >
        <ChevronRight
          className={cn(
            'h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-200',
            showComments && 'rotate-90',
            !hasComments && 'opacity-0',
          )}
        />
        <PencilLine className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
        <span className="text-xs font-medium text-foreground">
          {t('plan.revisionRequested', { defaultValue: 'Revision requested' })}
        </span>
        {hasComments && (
          <span className="text-xs text-muted-foreground">
            {t('plan.revisionComments', { count: request.commentCount, defaultValue: '{{count}} comments' })}
          </span>
        )}
      </div>

      {request.reply && (
        <p className="whitespace-pre-wrap break-words px-3 pb-2 text-sm text-foreground">{request.reply}</p>
      )}

      {showComments && (
        // Not a <pre>: the global `.chat-message pre` rules restyle it as a code block.
        <div className="whitespace-pre-wrap break-words border-t border-border/40 px-3 py-2 font-mono text-xs text-muted-foreground">
          {request.comments}
        </div>
      )}
    </div>
  );
};

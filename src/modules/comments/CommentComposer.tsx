import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/shared/ui';

type CommentComposerProps = {
  submitLabel: string;
  onSubmit: (body: string) => Promise<void>;
  onCancel?: () => void;
  autoFocus?: boolean;
};

/** Textarea for a new comment or a reply; Ctrl+Enter (⌘+Enter) submits, Escape cancels. */
export function CommentComposer({ submitLabel, onSubmit, onCancel, autoFocus = false }: CommentComposerProps) {
  const { t } = useTranslation('common');
  const [body, setBody] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const submit = async () => {
    const text = body.trim();
    if (!text || isSaving) return;
    setIsSaving(true);
    try {
      await onSubmit(text);
      setBody('');
    } finally {
      setIsSaving(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void submit();
    } else if (event.key === 'Escape' && onCancel) {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <textarea
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={handleKeyDown}
        autoFocus={autoFocus}
        rows={2}
        className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
      />
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onCancel}>
            {t('comments.cancel', { defaultValue: 'Cancel' })}
          </Button>
        )}
        <Button size="sm" className="h-7 px-2 text-xs" disabled={!body.trim() || isSaving} onClick={() => void submit()}>
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

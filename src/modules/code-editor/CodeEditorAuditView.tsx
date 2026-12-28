import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { MessageSquare, Send, SkipForward, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { CommentThreadList, SelectionCommentButton, isAwaitingClaude, useCommentHighlights, useCommentThreads } from '@/modules/comments';
import type { AuditDecision, AuditDocument, AuditFinding, CommentAnchor, CommentThread } from '@/shared/types';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';
import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';
import {
  buildDecisionsMessage,
  buildThreadMessage,
  getFindingCommentKey,
  groupBySeverity,
  hasUnsentDecision,
  parseAudit,
  updateFinding,
} from '@/modules/code-editor/utils/auditDocument';

// The comment target kind of a finding.
const AUDIT_COMMENT_TARGET = 'audit';

const COMMENT_SAVE_DELAY_MS = 800;

const SEVERITY_CLASS_NAMES: Record<string, string> = {
  critical: 'bg-red-600 text-white',
  high: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  low: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
};
const OTHER_SEVERITY_CLASS_NAME = 'bg-muted text-muted-foreground';

const DECISIONS: Array<{ value: Exclude<AuditDecision, null>; label: string; icon: LucideIcon; selectedClassName: string }> = [
  { value: 'skip', label: 'Skip', icon: SkipForward, selectedClassName: 'bg-gray-600 text-white dark:bg-gray-500' },
  { value: 'fix', label: 'Fix', icon: Wrench, selectedClassName: 'bg-green-600 text-white' },
  { value: 'comment', label: 'Comment', icon: MessageSquare, selectedClassName: 'bg-blue-600 text-white' },
];

const TEXTAREA_CLASS_NAME = 'w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground '
  + 'placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sendToChat = async (sessionId: string | undefined, message: string) => {
  if (!sessionId) throw new Error('This audit file names no chat ("sessionId") to send to.');
  const response = await api.chatTools.sendMessage(sessionId, message);
  // A server from before this route existed answers with Express' own HTML 404.
  if (response.status === 404 && !response.headers.get('content-type')?.includes('json')) {
    throw new Error('Restart the server first: the running one cannot send messages from an audit yet.');
  }
  await readApiJson(response);
};

function Markdown({ content }: { content: string }) {
  return (
    <div className="prose prose-sm max-w-none dark:prose-invert prose-p:my-1 prose-ul:my-1 prose-li:my-0.5">
      <MarkdownPreview content={content} />
    </div>
  );
}

function BulletSection({ label, items }: { label: string; items?: string[] }) {
  if (!items?.length) return null;
  return (
    <div>
      <h4 className="text-xs font-semibold text-muted-foreground">{label}</h4>
      <Markdown content={items.map((item) => `- ${item.replace(/\n/g, '\n  ')}`).join('\n')} />
    </div>
  );
}

type CommentFieldProps = {
  value: string;
  label: string;
  // Resolves false when the text did not reach the file; the field then keeps it.
  onSave: (value: string) => Promise<boolean>;
};

/** Saves itself shortly after typing stops, on blur and when it goes away. */
function CommentField({ value, label, onSave }: CommentFieldProps) {
  // The text typed but not yet in the file; null shows the file's own value, so outside changes come through.
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  const save = useCallback(async () => {
    window.clearTimeout(timerRef.current);
    const text = draftRef.current;
    if (text === null) return;
    if (!(await onSaveRef.current(text))) return;
    // Typing went on during the save: that text has its own save coming.
    if (draftRef.current === text) {
      draftRef.current = null;
      setDraft(null);
    }
  }, []);

  useEffect(() => () => void save(), [save]);

  return (
    <textarea
      value={draft ?? value}
      rows={2}
      aria-label={label}
      placeholder={label}
      className={TEXTAREA_CLASS_NAME}
      onChange={(event) => {
        draftRef.current = event.target.value;
        setDraft(event.target.value);
        window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => void save(), COMMENT_SAVE_DELAY_MS);
      }}
      onBlur={() => void save()}
    />
  );
}

type FindingCardProps = {
  finding: AuditFinding;
  onChange: (findingId: string, change: (finding: AuditFinding) => AuditFinding) => Promise<boolean>;
  // Passes a new comment or reply on to the chat that wrote the audit; rejects when it cannot be sent.
  onTell: (finding: AuditFinding, thread: Pick<CommentThread, 'id' | 'anchor'>, body: string) => Promise<void>;
  // Runs an action, shows why it failed, and tells whether it worked.
  run: (action: () => Promise<unknown>) => Promise<boolean>;
  commentKey: string;
  onOpenFile?: (file: string, line: number) => void;
};

function FindingCard({ finding, onChange, onTell, run, commentKey, onOpenFile }: FindingCardProps) {
  const { t } = useTranslation('codeEditor');
  const comments = useCommentThreads(AUDIT_COMMENT_TARGET, commentKey);
  const textRef = useRef<HTMLDivElement | null>(null);
  // The same element as state, because the highlights repaint when it mounts.
  const [textElement, setTextElement] = useState<HTMLDivElement | null>(null);
  const attachText = useCallback((element: HTMLDivElement | null) => {
    textRef.current = element;
    setTextElement(element);
  }, []);
  // The thread that is opened for replying and whose passage is marked stronger.
  const [activeThreadId, setActiveThreadId] = useState<number | null>(null);
  const { rangesById, threadAt } = useCommentHighlights(textElement, comments.threads, activeThreadId);

  // The question being typed; it becomes a thread once it is asked.
  const [question, setQuestion] = useState('');
  // Blocks asking the same question twice while it is on its way.
  const [isAsking, setIsAsking] = useState(false);

  /** Starts a thread and passes it on; one that cannot be sent is taken back, so nothing waits for an answer that never comes. */
  const startThread = async (anchor: CommentAnchor, body: string) => {
    const worked = await run(async () => {
      const thread = await comments.createThread(anchor, body);
      try {
        await onTell(finding, thread, body);
      } catch (error) {
        await comments.removeThread(thread.id);
        throw error;
      }
      setActiveThreadId(thread.id);
    });
    // The composers keep their text when the submit rejects.
    if (!worked) throw new Error('The comment was not sent');
  };

  const reply = async (threadId: number, body: string) => {
    const thread = comments.threads.find((entry) => entry.id === threadId)!;
    const worked = await run(async () => {
      await onTell(finding, thread, body);
      await comments.reply(threadId, body);
    });
    if (!worked) throw new Error('The reply was not sent');
  };

  const handleTextClick = (event: MouseEvent) => {
    if (event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false) return;
    const threadId = threadAt(event.clientX, event.clientY);
    if (threadId !== null) setActiveThreadId(threadId);
  };

  const ask = async () => {
    const text = question.trim();
    if (!text || isAsking) return;
    setIsAsking(true);
    try {
      await startThread({ exact: finding.title, prefix: '', suffix: '' }, text);
      setQuestion('');
    } catch {
      // Already shown by `run`; the question stays in the field.
    } finally {
      setIsAsking(false);
    }
  };

  const handleQuestionKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    void ask();
  };

  return (
    <section
      aria-label={finding.id}
      className={cn('rounded-lg border bg-card p-4 text-card-foreground', finding.decision ? 'border-border' : 'border-l-4 border-border border-l-amber-500')}
    >
      <div ref={attachText} onClick={handleTextClick}>
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <span className={cn('mt-0.5 rounded px-1.5 py-0.5 text-xs font-semibold', SEVERITY_CLASS_NAMES[finding.severity.toLowerCase()] ?? OTHER_SEVERITY_CLASS_NAME)}>
            {finding.id}
          </span>
          <h3 className="min-w-48 flex-1 text-sm font-semibold">{finding.title}</h3>
          <div role="group" aria-label={t('audit.decision', 'Decision')} className="flex overflow-hidden rounded-md border border-border">
            {DECISIONS.map(({ value, label, icon: Icon, selectedClassName }) => {
              const isSelected = finding.decision === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => void onChange(finding.id, (current) => ({ ...current, decision: isSelected ? null : value }))}
                  className={cn('flex items-center gap-1 px-2.5 py-1 text-xs font-medium transition-colors', isSelected ? selectedClassName : 'text-muted-foreground hover:bg-muted')}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t(`audit.decisions.${value}`, label)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-2 space-y-3">
          {finding.locations && finding.locations.length > 0 && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
              {finding.locations.map((location) => (
                <span key={`${location.file}:${location.line ?? ''}:${location.symbol ?? ''}`} className="font-mono">
                  <button
                    type="button"
                    title={location.file}
                    disabled={!onOpenFile}
                    onClick={() => onOpenFile?.(location.file, location.line ?? 1)}
                    className="text-blue-600 enabled:hover:underline dark:text-blue-400"
                  >
                    {location.file.split(/[\\/]/).pop()}{location.line ? `:${location.line}` : ''}
                  </button>
                  {location.symbol && <span className="ml-1 text-muted-foreground">{location.symbol}</span>}
                </span>
              ))}
            </div>
          )}
          {finding.summary && <Markdown content={finding.summary} />}
          <BulletSection label={t('audit.changes', 'Changes')} items={finding.changes} />
          <BulletSection label={t('audit.problems', "Why it's a problem")} items={finding.problems} />
          <BulletSection label={t('audit.steps', 'Suggestion')} items={finding.steps} />
          {finding.note && <Markdown content={finding.note} />}
        </div>
      </div>
      <SelectionCommentButton containerRef={textRef} onCreate={startThread} />

      <div className="mt-3 space-y-3">
        <CommentField
          value={finding.comment ?? ''}
          label={t('audit.comment', 'Comment')}
          onSave={(comment) => onChange(finding.id, (current) => ({ ...current, comment }))}
        />

        <div className="space-y-2 border-t border-border pt-3">
          <CommentThreadList
            threads={comments.threads}
            anchoredIds={new Set(rangesById.keys())}
            activeThreadId={activeThreadId}
            onActivate={setActiveThreadId}
            reply={reply}
            setStatus={comments.setStatus}
            removeThread={comments.removeThread}
          />
          {comments.threads.some(isAwaitingClaude) && (
            <p className="text-xs italic text-muted-foreground">{t('audit.waiting', 'Waiting for an answer')}</p>
          )}
          <div className="flex items-end gap-2">
            <textarea
              value={question}
              rows={1}
              aria-label={t('audit.question', 'Ask a question')}
              placeholder={t('audit.question', 'Ask a question')}
              className={TEXTAREA_CLASS_NAME}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={handleQuestionKeyDown}
            />
            <Button size="sm" variant="outline" disabled={!question.trim() || isAsking} onClick={() => void ask()}>
              {t('audit.ask', 'Ask')}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

type CodeEditorAuditViewProps = {
  content: string;
  filePath: string;
  hasUnsavedChanges: boolean;
  updateContent: (transform: (text: string) => string) => Promise<string>;
  onOpenLocation?: (filePath: string, line: number, character: number) => void;
};

/** Rendered by CodeEditor inside the code-editor module as the view of a `.audit` file; its controls save into the file and message the chat that wrote it. */
export default function CodeEditorAuditView({ content, filePath, hasUnsavedChanges, updateContent, onOpenLocation }: CodeEditorAuditViewProps) {
  const { t } = useTranslation('codeEditor');
  // Why the last save or send failed; cleared by the next one that works.
  const [actionError, setActionError] = useState<string | null>(null);
  // Blocks sending the same decisions twice while they are on their way.
  const [isSending, setIsSending] = useState(false);

  const { parsed, parseError } = useMemo((): { parsed: AuditDocument | null; parseError: string | null } => {
    try {
      return { parsed: parseAudit(content), parseError: null };
    } catch (error) {
      return { parsed: null, parseError: errorText(error) };
    }
  }, [content]);
  // An agent's edit can leave the file broken for a moment; the last good version stays up, with the text being typed in it.
  const [lastGood, setLastGood] = useState<AuditDocument | null>(parsed);
  if (parsed && parsed !== lastGood) setLastGood(parsed);
  const audit = parsed ?? lastGood;

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    try {
      await action();
      setActionError(null);
      return true;
    } catch (error) {
      setActionError(errorText(error));
      return false;
    }
  };

  const changeFinding = (findingId: string, change: (finding: AuditFinding) => AuditFinding) => (
    run(() => updateContent((text) => updateFinding(text, findingId, change)))
  );

  // The chat reads the file from disk, so what it is told about has to be there.
  const requireSaved = () => {
    if (hasUnsavedChanges) throw new Error('Save the file first (Ctrl+S).');
  };

  const tellChat = async (finding: AuditFinding, thread: Pick<CommentThread, 'id' | 'anchor'>, body: string) => {
    requireSaved();
    await sendToChat(audit?.sessionId, buildThreadMessage(filePath, finding, thread, body));
  };

  const sendDecisions = async () => {
    setIsSending(true);
    await run(async () => {
      requireSaved();
      // Queued behind a comment that is still being saved, so its text is in what gets sent.
      const saved = parseAudit(await updateContent((text) => text));
      const unsent = saved.findings.filter(hasUnsentDecision);
      await sendToChat(saved.sessionId, buildDecisionsMessage(filePath, unsent));
      await updateContent((text) => unsent.reduce((result, { id, decision = null, comment = '' }) => (
        updateFinding(result, id, (finding) => ({ ...finding, sent: { decision, comment } }))
      ), text));
    });
    setIsSending(false);
  };

  if (!audit) {
    // The document hook puts a failed load in the buffer as comment lines, its reason on the first.
    const loadError = /^\/\/ (Error loading file: .*)/.exec(content)?.[1];
    return (
      <div className="h-full overflow-y-auto bg-background p-6 text-sm text-foreground">
        <p className="font-medium">{t('audit.invalid', 'This audit file cannot be read')}</p>
        <p className="mt-1 text-muted-foreground">{loadError ?? parseError}</p>
      </div>
    );
  }

  const openFile = onOpenLocation && ((file: string, line: number) => {
    const isAbsolute = /^([a-zA-Z]:[\\/]|[\\/])/.test(file);
    onOpenLocation(isAbsolute || !audit.repo ? file : `${audit.repo.replace(/[\\/]+$/, '')}/${file}`, line, 0);
  });
  const undecidedCount = audit.findings.filter((finding) => !finding.decision).length;
  const unsentCount = audit.findings.filter(hasUnsentDecision).length;
  const problem = actionError ?? (parseError && `${t('audit.invalidNow', 'The file is not valid right now, showing the last good version')}: ${parseError}`);

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-8">
          <header className="space-y-2">
            <h1 className="text-lg font-semibold">{audit.title}</h1>
            {(audit.repo || audit.scope) && <p className="text-xs text-muted-foreground">{[audit.repo, audit.scope].filter(Boolean).join(' · ')}</p>}
            {audit.summary && <Markdown content={audit.summary} />}
            {audit.integrity && (
              <div>
                <h2 className="text-sm font-semibold">{t('audit.integrity', 'Integrity')}</h2>
                <Markdown content={audit.integrity} />
              </div>
            )}
          </header>
          {groupBySeverity(audit.findings).map((group) => (
            <div key={group.severity} className="space-y-3">
              <h2 className="text-sm font-semibold capitalize text-muted-foreground">{group.severity}</h2>
              {group.findings.map((finding) => (
                <FindingCard
                  key={finding.id}
                  finding={finding}
                  onChange={changeFinding}
                  onTell={tellChat}
                  run={run}
                  commentKey={getFindingCommentKey(filePath, finding.id)}
                  onOpenFile={openFile}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-2">
        <span className="text-xs text-muted-foreground">
          {t('audit.progress', '{{undecided}} of {{total}} undecided', { undecided: undecidedCount, total: audit.findings.length })}
        </span>
        {problem && <span role="alert" className="min-w-0 flex-1 text-xs text-red-600 dark:text-red-400">{problem}</span>}
        <Button size="sm" className="ml-auto" disabled={unsentCount === 0 || isSending} onClick={() => void sendDecisions()}>
          <Send className="mr-1.5 h-3.5 w-3.5" />
          {t('audit.send', 'Send decisions ({{decisions}})', { decisions: unsentCount })}
        </Button>
      </div>
    </div>
  );
}

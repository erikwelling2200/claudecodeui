import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { GitBranch, Loader2, PanelRightClose, PanelRightOpen, Unlock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SessionTasksSection, useSessionTasks } from '@/modules/session-tasks';
import { api, readApiJson } from '@/shared/api';
import { useSidebarWidth, type PanelWidthConfig } from '@/shared/hooks/useSidebarWidth';
import { ResizeHandle } from '@/shared/ui/ResizeHandle';
import type { SessionBranch, WorktreeLockInfo } from '@/shared/types';
import { getFolderName } from '@/shared/utils';

type WorktreeClaim = {
  unit: string;
  unitName: string;
  suffix: string;
  lock: WorktreeLockInfo;
};

type WorktreeClaimsSidebarProps = {
  sessionId: string | null;
  /** Rendered above the task list; the sidebar shows while this is set, even with no tasks or claims. */
  children?: ReactNode;
};

// Claims are taken by the chat's hooks and run out on their own, and branches change with each edit; nothing announces either, so both are polled.
const REFRESH_INTERVAL_MS = 15000;

const PANEL_WIDTH: PanelWidthConfig = { storageKey: 'session-sidebar-width', defaultWidth: 256, min: 200, max: 640 };
const CLOSED_STORAGE_KEY = 'session-sidebar-closed';

const readStoredClosed = (): boolean => {
  try {
    return window.localStorage.getItem(CLOSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

/**
 * Rendered by the project-workspace module beside the chat: what that module
 * passes in as children, the task list this chat is keeping, the worktrees
 * it holds with a release button each, and per repository the branch it last
 * edited or committed on, which stays after its locks are released.
 */
export function WorktreeClaimsSidebar({ sessionId, children }: WorktreeClaimsSidebarProps) {
  const { t } = useTranslation();
  const tasks = useSessionTasks(sessionId);
  // The chat's live claims, refreshed on an interval; empty hides the sidebar.
  const [claims, setClaims] = useState<WorktreeClaim[]>([]);
  const [branches, setBranches] = useState<SessionBranch[]>([]);
  // `unit + suffix` of the claim whose release request is in flight, to disable its button.
  const [releasingKey, setReleasingKey] = useState<string | null>(null);
  const { width, setWidth, resetWidth } = useSidebarWidth(PANEL_WIDTH);
  // Closing leaves a thin strip with a reopen button; one setting for every chat.
  const [closed, setClosedState] = useState<boolean>(readStoredClosed);

  const setClosed = useCallback((next: boolean) => {
    setClosedState(next);
    try {
      window.localStorage.setItem(CLOSED_STORAGE_KEY, String(next));
    } catch {
      // Storage unavailable: the panel just reopens on the next reload.
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!sessionId) {
      setClaims([]);
      setBranches([]);
      return;
    }
    try {
      const payload = await readApiJson<{ data: { claims: WorktreeClaim[] } }>(await api.worktreeClaims.claims(sessionId));
      setClaims(payload.data.claims);
    } catch (error) {
      // Without the find-worktree skill installed there are no claims to show.
      console.warn('Could not read worktree claims:', error);
      setClaims([]);
    }
    try {
      const payload = await readApiJson<{ data: { branches: SessionBranch[] } }>(await api.sessionBranches.list(sessionId));
      setBranches(payload.data.branches);
    } catch (error) {
      console.warn("Could not read the chat's branches:", error);
    }
  }, [sessionId]);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [refresh]);

  const release = useCallback(async (claim: WorktreeClaim) => {
    setReleasingKey(`${claim.unit}\u0000${claim.suffix}`);
    try {
      await readApiJson(await api.worktreeClaims.release(claim.unit, claim.suffix));
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      setReleasingKey(null);
      void refresh();
    }
  }, [refresh]);

  if (!children && claims.length === 0 && branches.length === 0 && tasks.length === 0) return null;

  if (closed) {
    return (
      <div className="hidden w-8 flex-shrink-0 flex-col items-center border-l border-border/60 bg-card/40 pt-2 lg:flex">
        <button
          type="button"
          onClick={() => setClosed(false)}
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          title={t('worktreeClaims.sidebar.open')}
          aria-label={t('worktreeClaims.sidebar.open')}
        >
          <PanelRightOpen className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div className="relative hidden flex-shrink-0 lg:flex" style={{ width }}>
      <ResizeHandle
        edge="left"
        width={width}
        min={PANEL_WIDTH.min}
        max={PANEL_WIDTH.max}
        onResize={setWidth}
        onReset={resetWidth}
        ariaLabel={t('worktreeClaims.sidebar.resize')}
      />
      <button
        type="button"
        onClick={() => setClosed(true)}
        className="absolute right-1 top-1 z-10 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        title={t('worktreeClaims.sidebar.close')}
        aria-label={t('worktreeClaims.sidebar.close')}
      >
        <PanelRightClose className="h-4 w-4" />
      </button>
      <aside className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto border-l border-border/60 bg-card/40 p-3">
        {children}
        {tasks.length > 0 && <SessionTasksSection tasks={tasks} />}
        {claims.length > 0 && (
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('worktreeClaims.sidebar.title')}
          </h2>
        )}
        {claims.map((claim) => {
          const key = `${claim.unit}\u0000${claim.suffix}`;
          return (
            <section key={key} className="rounded-md border border-border/60 bg-background p-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground" title={claim.unitName}>{claim.unitName}</div>
                  <div className="font-mono text-xs text-muted-foreground">{claim.suffix || 'main'}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void release(claim)}
                  disabled={releasingKey === key}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                  title={t('worktreeClaims.sidebar.release')}
                  aria-label={t('worktreeClaims.sidebar.release')}
                >
                  {releasingKey === key ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unlock className="h-4 w-4" />}
                </button>
              </div>
              {claim.lock.turnEndedAt && (
                <div className="mt-2 text-xs text-muted-foreground">
                  {t('worktreeClaims.sidebar.freeAt', { time: new Date(claim.lock.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })}
                </div>
              )}
            </section>
          );
        })}
        {branches.length > 0 && (
          <>
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('worktreeClaims.sidebar.lastEdits')}
            </h2>
            <ul className="space-y-1 rounded-md border border-border/60 bg-background p-2">
              {branches.map((entry) => (
                <li key={entry.repo} className="text-xs" title={entry.repo}>
                  <div className="truncate text-foreground">{getFolderName(entry.repo)}</div>
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <GitBranch className="h-3 w-3 flex-shrink-0" />
                    <span className="truncate font-mono">{entry.branch}</span>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </aside>
    </div>
  );
}

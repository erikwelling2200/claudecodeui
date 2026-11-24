import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { useState } from 'react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { PinnedConversationListItem, Project, RecentConversationListItem, SessionRowActions, SidebarProjectListProps } from '@/shared/types';
import { SessionPinsProvider } from '@/modules/sidebar/SessionPinsProvider';
import { useSessionPins } from '@/modules/sidebar/hooks/useSessionPins';
import SidebarContent from '@/modules/sidebar/SidebarContent';
import SidebarRecentConversations from '@/modules/sidebar/SidebarRecentConversations';

const mocks = vi.hoisted(() => ({
  load: vi.fn(), save: vi.fn(), compact: false,
}));
vi.mock('@/shared/api', () => ({
  api: { pinnedSessions: mocks.load, setSessionPinned: mocks.save },
}));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useSessionForkingProviders: () => new Set(['claude', 'codex']),
}));
vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({ useCompactSidebar: () => mocks.compact }));
vi.mock('@/modules/sidebar/SidebarHeader', () => ({ default: () => null }));
vi.mock('@/modules/sidebar/SidebarFooter', () => ({ default: () => null }));

const t = ((key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key) as TFunction;
const noop = () => {};
const EMPTY_PROJECTS: Project[] = [];
const NO_IDS: ReadonlySet<string> = new Set();
const NOW = new Date('2026-10-23T12:00:00Z');
const STAR = 'tooltips.addToFavorites';
const UNSTAR = 'tooltips.removeFromFavorites';
const conversation = (sessionId: string): PinnedConversationListItem => ({
  sessionId, provider: 'codex', projectId: 'project-1', projectDisplayName: 'Project one',
  sessionTitle: `Title ${sessionId}`, lastActivity: '2026-10-23T11:00:00Z', parentSessionId: null, threadParent: null,
});
const A = conversation('a'), B = conversation('b');
const PROJECTS: Project[] = [{
  projectId: 'project-1', fullPath: '/workspace/one', displayName: 'Project one',
  sessions: [{ id: 'a', summary: A.sessionTitle, __provider: 'codex' }, { id: 'b', summary: B.sessionTitle, __provider: 'codex' }],
  sessionMeta: { total: 2, hasMore: false },
}];
const actions: SessionRowActions = {
  activeRename: null, activeSessions: NO_IDS, backgroundSessionIds: NO_IDS, attentionSessionIds: NO_IDS, unreadSessionIds: NO_IDS,
  onRenameDraftChange: noop, onStartEditingSession: noop, onCancelEditingSession: noop,
  onSaveEditingSession: noop, onArchiveSessionNow: noop, onDeleteSession: noop,
};
const listProps: SidebarProjectListProps = {
  ...actions, projects: PROJECTS, filteredProjects: PROJECTS, selectedProject: null, selectedSession: null,
  isLoading: false, loadingProgress: null, isProjectExpanded: () => true,
  initialSessionsLoaded: new Set(['project-1']), currentTime: NOW, deletingProjects: new Set(),
  tasksEnabled: false, mcpServerStatus: null, getProjectSessions: (project) => (project.sessions ?? []).map((session) => ({ ...session, __provider: session.__provider ?? 'codex' })),
  onLoadMoreSessions: noop, loadingMoreProjects: new Set(), isProjectStarred: () => false,
  isProjectHidden: () => false, onToggleHiddenProject: noop,
  onToggleProject: noop, onProjectSelect: noop, onToggleStarProject: noop,
  onStartEditingProject: noop, onCancelEditingProject: noop, onSaveProjectName: noop, onEditProjectSettings: noop, onDeleteProject: noop,
  onSessionSelect: noop, onNewSession: noop, sessionSelection: null, onSetSessionSelection: noop,
  onToggleSessionSelected: noop, onCancelSessionSelection: noop, onDeleteSelectedSessions: noop,
  expandedThreadParentIds: NO_IDS, onSetThreadsExpanded: noop, t,
};
const contentProps = (mode: 'projects' | 'conversations'): ComponentProps<typeof SidebarContent> => ({
  isPWA: false, isMobile: false, isLoading: false, projects: PROJECTS, runningSessionsCount: 0,
  archivedProjects: [], archivedSessions: [], archivedSessionsCount: 0, isArchivedSessionsLoading: false,
  recentConversations: [A, B], recentConversationsTotal: 2, recentConversationsHasMore: false,
  isRecentConversationsLoading: false, isLoadingMoreRecentConversations: false, recentConversationsError: false,
  searchFilter: '', onSearchFilterChange: noop, onClearSearchFilter: noop, searchMode: mode,
  onSearchModeChange: noop, conversationResults: null, isSearching: false, searchProgress: null,
  onRestoreArchivedProject: noop, onLoadMoreRecentConversations: noop, onRetryRecentConversations: noop,
  onArchivedSessionClick: noop, onRestoreArchivedSession: noop, onDeleteArchivedSession: noop,
  onConversationResultClick: noop, onRefresh: noop, isRefreshing: false,
  hiddenProjectsCount: 0, showHiddenProjects: false, onToggleShowHiddenProjects: noop, onCreateProject: noop,
  onCollapseSidebar: noop, restartRequired: false, currentVersion: '1.37.4', onShowSettings: noop,
  projectListProps: listProps, t,
});
const response = (sessions: RecentConversationListItem[]) => ({ ok: true, json: async () => ({ data: { sessions } }) });
const wrapper = ({ children }: { children: ReactNode }) => <SessionPinsProvider projects={EMPTY_PROJECTS}>{children}</SessionPinsProvider>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

// Session titles in the order the rows render, within `container`.
const rowTitles = (container: HTMLElement = document.body) =>
  within(container).queryAllByText(/^(Title|Newest|Parent|Thread|Sibling|Current)/).map((element) => element.textContent);
const starMarkers = (container: HTMLElement = document.body) => within(container).queryAllByLabelText('projects.starred').length;

/** Opens a row's options menu and picks its star item, which must be enabled. */
async function toggleStarFromMenu(sessionTitle: string, label: string, container: HTMLElement = document.body) {
  fireEvent.click(within(container).getByRole('button', { name: `Session options for ${sessionTitle}` }));
  const item = await screen.findByRole('menuitem', { name: label });
  await waitFor(() => assert.equal(item.hasAttribute('disabled'), false));
  fireEvent.click(item);
}

beforeEach(() => {
  mocks.compact = false;
  mocks.load.mockReset().mockResolvedValue(response([A]));
  mocks.save.mockReset().mockResolvedValue(response([]));
});

test('Projects places pins first inside their own project; Conversations collects pins first without a heading or duplicates', async () => {
  mocks.load.mockResolvedValue(response([B]));
  const { rerender } = render(
    <SessionPinsProvider projects={PROJECTS}><SidebarContent {...contentProps('projects')} /></SessionPinsProvider>,
  );
  await waitFor(() => assert.equal(starMarkers(), 1));
  assert.equal(Boolean(screen.queryByTestId('pinned-sessions-section')), false);
  assert.deepEqual(rowTitles(), ['Title b', 'Title a']);

  rerender(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...contentProps('conversations')} /></SessionPinsProvider>);
  const pinned = screen.getByTestId('pinned-sessions-section');
  const recent = screen.getByTestId('recent-conversations-list');
  assert.ok(within(pinned).getByText('Title b'));
  assert.ok(within(pinned).getByText('Project one'));
  assert.equal(screen.getAllByText('Title b').length, 1);
  assert.ok(within(recent).getByText('Title a'));
  assert.ok(pinned.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(Boolean(screen.queryByText('Pinned sessions')), false);
});

test('unstarring from the Pinned section uses the server response and returns the session to the recent feed', async () => {
  const { rerender } = render(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...contentProps('conversations')} /></SessionPinsProvider>);
  await waitFor(() => assert.ok(screen.queryByTestId('pinned-sessions-section')));
  await toggleStarFromMenu('Title a', UNSTAR, screen.getByTestId('pinned-sessions-section'));
  await waitFor(() => assert.equal(Boolean(screen.queryByTestId('pinned-sessions-section')), false));
  assert.deepEqual(mocks.save.mock.calls.map(([id, pinned]) => [id, pinned]), [['a', false]]);
  assert.ok(within(screen.getByTestId('recent-conversations-list')).getByText('Title a'));
  rerender(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...contentProps('projects')} /></SessionPinsProvider>);
  assert.equal(Boolean(screen.queryByTestId('pinned-sessions-section')), false);
  assert.equal(starMarkers(), 0);
});

test('project pins remain scoped to their owner and include older pages without altering pagination', async () => {
  const c = { ...conversation('c'), projectId: 'project-2', projectDisplayName: 'Project two' };
  const older = conversation('older');
  const projects: Project[] = [
    { ...PROJECTS[0], sessionMeta: { total: 20, hasMore: true } },
    { projectId: 'project-2', fullPath: '/workspace/two', displayName: 'Project two', sessions: [
      { id: 'd', summary: 'Title d', __provider: 'codex' },
      { id: 'c', summary: c.sessionTitle, __provider: 'codex' },
    ], sessionMeta: { total: 2, hasMore: false } },
  ];
  mocks.load.mockResolvedValue(response([c, older, B]));
  const more = vi.fn();
  const props = contentProps('projects');
  props.projects = projects;
  props.projectListProps = { ...listProps, projects, filteredProjects: projects,
    initialSessionsLoaded: new Set(['project-1', 'project-2']), onLoadMoreSessions: more };
  render(<SessionPinsProvider projects={projects}><SidebarContent {...props} /></SessionPinsProvider>);
  await waitFor(() => assert.ok(screen.queryByText('Title older')));
  // Pinned rows come first and among them the most recently active one; the fixture's loaded rows carry no activity.
  assert.deepEqual(rowTitles(), ['Title older', 'Title b', 'Title a', 'Title c', 'Title d']);
  assert.equal(screen.getAllByText('Title c').length, 1);
  fireEvent.click(screen.getByRole('button', { name: /sessions\.loadMore|Load more/ }));
  assert.deepEqual(more.mock.calls, [['project-1']]);
});

test.each([false, true])('starring any chat of a thread family lifts the family, keeps threads under their parent and marks only explicit pins in compact=%s', async (compact) => {
  mocks.compact = compact;
  const projects: Project[] = [{ ...PROJECTS[0], sessions: [
    { id: 'newest', summary: 'Newest', __provider: 'codex', lastActivity: '2026-10-23T11:00:00Z' },
    { id: 'thread', summary: 'Thread', __provider: 'codex', lastActivity: '2026-10-23T10:00:00Z', parentSessionId: 'parent' },
    { id: 'parent', summary: 'Parent', __provider: 'codex', lastActivity: '2026-10-23T08:00:00Z' },
    { id: 'sibling', summary: 'Sibling', __provider: 'codex', lastActivity: '2026-10-23T07:00:00Z', parentSessionId: 'parent' },
  ] }];
  let savedPins: PinnedConversationListItem[] = [];
  mocks.load.mockResolvedValue(response([]));
  mocks.save.mockImplementation(async (id: string, pinned: boolean) => {
    savedPins = pinned ? [conversation(id), ...savedPins] : savedPins.filter((pin) => pin.sessionId !== id);
    return response(savedPins);
  });
  const props = contentProps('projects');
  props.projectListProps = { ...listProps, projects, filteredProjects: projects, expandedThreadParentIds: new Set(['parent']) };
  render(<SessionPinsProvider projects={projects}><SidebarContent {...props} /></SessionPinsProvider>);
  const family = ['Parent', 'Thread', 'Sibling'];
  assert.deepEqual(rowTitles(), ['Newest', ...family]);

  const toggle = async (title: string, label: string) => {
    if (!compact) {
      await toggleStarFromMenu(title, label);
      return;
    }
    fireEvent.click(screen.getByRole('button', { name: `Session options for ${title}` }));
    fireEvent.click(await screen.findByRole('button', { name: label }));
  };

  for (const title of family) {
    await toggle(title, STAR);
    await waitFor(() => assert.deepEqual(rowTitles(), [...family, 'Newest']));
    assert.equal(starMarkers(), 1);
    await toggle(title, UNSTAR);
    await waitFor(() => assert.deepEqual(rowTitles(), ['Newest', ...family]));
    assert.equal(starMarkers(), 0);
  }

  // Removing one of several pins in a family keeps the family lifted.
  await toggle('Parent', STAR);
  await waitFor(() => assert.equal(starMarkers(), 1));
  await toggle('Sibling', STAR);
  await waitFor(() => assert.equal(starMarkers(), 2));
  await toggle('Parent', UNSTAR);
  await waitFor(() => assert.equal(starMarkers(), 1));
  assert.deepEqual(rowTitles(), [...family, 'Newest']);
  await toggle('Sibling', UNSTAR);
  await waitFor(() => assert.deepEqual(rowTitles(), ['Newest', ...family]));
}, 15_000);

test('an off-page pinned thread brings its parent along and folds under it, and loaded rows stay authoritative', async () => {
  const projects: Project[] = [{ ...PROJECTS[0], sessions: [
    { id: 'newest', summary: 'Newest', __provider: 'codex', lastActivity: '2026-10-23T11:00:00Z' },
  ], sessionMeta: { total: 30, hasMore: true } }];
  const thread: PinnedConversationListItem = { ...conversation('thread'), sessionTitle: 'Thread', parentSessionId: 'parent',
    threadParent: { sessionId: 'parent', provider: 'codex', sessionTitle: 'Parent', lastActivity: '2026-10-23T08:00:00Z' } };
  mocks.load.mockResolvedValue(response([thread]));
  const props = contentProps('projects');
  const more = vi.fn();
  props.projectListProps = { ...listProps, projects, filteredProjects: projects, onLoadMoreSessions: more, expandedThreadParentIds: new Set(['parent']) };
  const { rerender } = render(<SessionPinsProvider projects={projects}><SidebarContent {...props} /></SessionPinsProvider>);
  await waitFor(() => assert.deepEqual(rowTitles(), ['Parent', 'Thread', 'Newest']));
  assert.equal(starMarkers(), 1);
  fireEvent.click(screen.getByRole('button', { name: /sessions\.loadMore|Load more/ }));
  assert.deepEqual(more.mock.calls, [['project-1']]);

  const loaded: Project[] = [{ ...projects[0], sessions: [
    ...projects[0].sessions!, { id: 'parent', summary: 'Current parent title', __provider: 'codex', lastActivity: '2026-10-23T08:00:00Z' },
  ] }];
  rerender(<SessionPinsProvider projects={projects}><SidebarContent {...props} projectListProps={{ ...props.projectListProps, projects: loaded, filteredProjects: loaded }} /></SessionPinsProvider>);
  assert.deepEqual(rowTitles(), ['Current parent title', 'Thread', 'Newest']);
});

test('renaming a pinned project row opens one editor in its project', async () => {
  function RenameHarness() {
    const [activeRename, setActiveRename] = useState<SessionRowActions['activeRename']>(null);
    const props = contentProps('projects');
    props.projectListProps = {
      ...listProps, activeRename,
      onStartEditingSession: (projectId, id, draft) => setActiveRename({ target: 'session', projectId, id, draft }),
    };
    return <SessionPinsProvider projects={PROJECTS}><SidebarContent {...props} /></SessionPinsProvider>;
  }
  render(<RenameHarness />);
  await waitFor(() => assert.equal(starMarkers(), 1));
  fireEvent.click(screen.getByRole('button', { name: 'Session options for Title a' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename session' }));
  assert.equal(screen.getAllByRole('textbox').length, 1);
});

test('the mobile options sheet stars a chat without selecting it', async () => {
  mocks.compact = true;
  const select = vi.fn();
  const props = contentProps('projects');
  props.projectListProps = { ...listProps, onSessionSelect: select };
  mocks.load.mockResolvedValue(response([]));
  mocks.save.mockResolvedValue(response([B]));
  render(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...props} /></SessionPinsProvider>);
  await waitFor(() => assert.ok(mocks.load.mock.calls.length > 0));
  fireEvent.click(screen.getByRole('button', { name: 'Session options for Title b' }));
  const starButton = await screen.findByRole("button", { name: STAR }); console.log("DBG", starButton.outerHTML.slice(0, 300)); fireEvent.click(starButton); await act(async () => {}); console.log("DBG save", JSON.stringify(mocks.save.mock.calls.map((c) => c.slice(0, 2))));
  await waitFor(() => assert.equal(starMarkers(), 1));
  assert.deepEqual(rowTitles(), ['Title b', 'Title a']);
  assert.equal(select.mock.calls.length, 0);
  assert.deepEqual(mocks.save.mock.calls.map(([id, pinned]) => [id, pinned]), [['b', true]]);
});

test('search and archived views do not show the Pinned section', async () => {
  const props = contentProps('conversations');
  const { rerender } = render(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...props} searchFilter="x" /></SessionPinsProvider>);
  await waitFor(() => assert.equal(mocks.load.mock.calls.length, 1));
  await act(async () => {});
  assert.equal(Boolean(screen.queryByTestId('pinned-sessions-section')), false);
  assert.ok(screen.getByText('Title a'), 'a one-character query must not hide pins when recents is still visible');
  rerender(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...props} searchMode="archived" /></SessionPinsProvider>);
  assert.equal(Boolean(screen.queryByTestId('pinned-sessions-section')), false);
});

test('pins outside the loaded recent page still render; loading older conversations keeps its pagination callback', async () => {
  const props = contentProps('conversations');
  props.recentConversations = [B];
  props.recentConversationsHasMore = true;
  const more = vi.fn();
  props.onLoadMoreRecentConversations = more;
  render(<SessionPinsProvider projects={EMPTY_PROJECTS}><SidebarContent {...props} /></SessionPinsProvider>);
  await waitFor(() => assert.ok(screen.queryByTestId('pinned-sessions-section')));
  assert.ok(screen.getByText('Title a'));
  fireEvent.click(screen.getByRole('button', { name: 'Load older conversations' }));
  assert.equal(more.mock.calls.length, 1);
});

test('an older in-flight refresh cannot reinsert a session after unpin', async () => {
  const { result } = renderHook(() => useSessionPins(), { wrapper });
  await waitFor(() => assert.equal(result.current?.ready, true));
  const stale = deferred<ReturnType<typeof response>>();
  mocks.load.mockReturnValueOnce(stale.promise);
  let oldRead!: Promise<void>;
  act(() => { oldRead = result.current!.refresh(); });
  await act(async () => { await result.current!.setPinned('a', false); });
  await act(async () => { stale.resolve(response([A])); await oldRead; });
  assert.deepEqual(result.current?.sessions, []);
});

test('a failed save keeps the original pin and exposes a retryable error', async () => {
  vi.spyOn(console, 'error').mockImplementation(noop);
  mocks.save.mockRejectedValue(new Error('offline'));
  const { result } = renderHook(() => useSessionPins(), { wrapper });
  await waitFor(() => assert.equal(result.current?.ready, true));
  await act(async () => { await result.current!.setPinned('a', false); });
  assert.equal(result.current?.pinnedIds.has('a'), true);
  assert.equal(result.current?.hasError, true);
  assert.equal(result.current?.pendingSessionId, null);
  await act(async () => { await result.current!.refresh(); });
  assert.equal(result.current?.hasError, false);
});

test('a failed initial load shows a retry control even with no pinned sessions', async () => {
  vi.spyOn(console, 'error').mockImplementation(noop);
  mocks.load.mockRejectedValueOnce(new Error('offline'));
  render(<SessionPinsProvider projects={PROJECTS}><SidebarContent {...contentProps('projects')} /></SessionPinsProvider>);
  await waitFor(() => assert.ok(screen.queryByRole('alert')));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => assert.equal(Boolean(screen.queryByRole('alert')), false));
  assert.equal(starMarkers(), 1);
  assert.equal(Boolean(screen.queryByTestId('pinned-sessions-section')), false);
});

test('double taps serialize mutations and a focus refresh picks up another device\'s pins', async () => {
  const { result } = renderHook(() => useSessionPins(), { wrapper });
  await waitFor(() => assert.equal(result.current?.ready, true));
  const save = deferred<ReturnType<typeof response>>();
  mocks.save.mockReturnValueOnce(save.promise);
  let first!: Promise<void>;
  act(() => { first = result.current!.setPinned('a', false); void result.current!.setPinned('a', false); });
  assert.equal(mocks.save.mock.calls.length, 1);
  assert.equal(result.current?.pendingSessionId, 'a');
  await act(async () => { save.resolve(response([])); await first; });
  mocks.load.mockResolvedValue(response([B]));
  fireEvent(window, new Event('focus'));
  await waitFor(() => assert.deepEqual(result.current?.sessions, [B]));
});

test('standalone recent rows retain their existing controls without a pin provider', async () => {
  render(<SidebarRecentConversations conversations={[A]} total={1} hasMore={false} isLoading={false}
    isLoadingMore={false} hasError={false} selectedSession={null} currentTime={NOW} sessionActions={actions}
    onConversationSelect={noop} onLoadMore={noop} onRetry={noop} t={t} />);
  assert.ok(screen.getByText('Title a'));
  fireEvent.click(screen.getByRole('button', { name: 'Session options for Title a' }));
  await screen.findByRole('menuitem', { name: 'Rename session' });
  assert.equal(Boolean(screen.queryByRole('menuitem', { name: STAR })), false);
});

test('Running does not reinsert ended off-page pins or include them in bulk selection', async () => {
  mocks.load.mockResolvedValue(response([B]));
  const runningProjects: Project[] = [{ ...PROJECTS[0], sessions: [PROJECTS[0].sessions![0]],
    sessionMeta: { total: 1, hasMore: false } }];
  const select = vi.fn();
  const props = contentProps('projects');
  props.searchMode = 'running';
  props.projectListProps = { ...listProps, filteredProjects: runningProjects,
    activeSessions: new Set(['a']), backgroundSessionIds: new Set(['a']),
    sessionSelection: { projectId: 'project-1', sessionIds: new Set() }, onSetSessionSelection: select };
  function PinReadiness() {
    return <span>{useSessionPins()?.ready ? 'pins ready' : 'pins loading'}</span>;
  }
  render(<SessionPinsProvider projects={PROJECTS}><PinReadiness /><SidebarContent {...props} /></SessionPinsProvider>);
  await screen.findByText('pins ready');
  assert.equal(Boolean(screen.queryByText('Title b')), false);
  assert.deepEqual(rowTitles(), ['Title a']);
  fireEvent.click(screen.getByRole('button', { name: 'sessions.selectAll' }));
  assert.deepEqual([...select.mock.calls[0][0].sessionIds], ['a']);
});

test('pins are not polled on a timer, and a focus refresh during a slow initial read is coalesced', async () => {
  vi.useFakeTimers();
  const read = deferred<ReturnType<typeof response>>();
  mocks.load.mockReturnValue(read.promise);
  const { result, unmount } = renderHook(() => useSessionPins(), { wrapper });
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent(window, new Event('focus'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    assert.equal(mocks.load.mock.calls.length, 1);
    await act(async () => { read.resolve(response([A])); });
    assert.equal(result.current?.ready, true);
    assert.deepEqual(result.current?.sessions, [A]);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    assert.equal(mocks.load.mock.calls.length, 1);
  } finally { unmount(); vi.useRealTimers(); }
});

test('a timed-out save clears pending state and permits a subsequent explicit save', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(noop);
  mocks.save.mockImplementationOnce((_id, _pinned, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')), { once: true });
  }));
  const { result, unmount } = renderHook(() => useSessionPins(), { wrapper });
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(result.current?.ready, true);
    let save!: Promise<void>;
    act(() => { save = result.current!.setPinned('a', false); });
    assert.equal(result.current?.pendingSessionId, 'a');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); await save; });
    assert.equal(result.current?.pendingSessionId, null);
    assert.equal(result.current?.hasError, true);
    assert.equal(result.current?.pinnedIds.has('a'), true);
    await act(async () => { await result.current!.setPinned('a', false); });
    assert.equal(result.current?.hasError, false);
    assert.equal(result.current?.pinnedIds.has('a'), false);
    assert.equal(mocks.save.mock.calls.length, 2);
  } finally { unmount(); vi.useRealTimers(); }
});

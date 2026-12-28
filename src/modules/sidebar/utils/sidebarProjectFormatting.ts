import type { TFunction } from 'i18next';

import type {
  ChatSearchHit,
  LLMProvider,
  Project,
  ProjectSession,
  ProjectSortOrder,
  SessionWithProvider,
  SettingsProject,
} from '@/shared/types';

// Presentation data the sidebar derives from a session before rendering its row.
type SessionViewModel = {
  isActive: boolean;
  sessionName: string;
  sessionTime: string;
  messageCount: number;
};

const getCreatedTimestamp = (session: SessionWithProvider): string => {
  return String(session.createdAt || session.created_at || '');
};

const getUpdatedTimestamp = (session: SessionWithProvider): string => {
  return String(session.lastActivity || '');
};

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : 'claude';
};

const getSessionDate = (session: SessionWithProvider): Date => {
  return new Date(getUpdatedTimestamp(session) || getCreatedTimestamp(session) || 0);
};

const getSessionName = (session: SessionWithProvider, t: TFunction): string => {
  return session.summary || session.name || t('projects.newSession');
};

const getSessionTime = (session: SessionWithProvider): string => {
  return getUpdatedTimestamp(session) || getCreatedTimestamp(session);
};

export const createSessionViewModel = (
  session: SessionWithProvider,
  currentTime: Date,
  t: TFunction,
): SessionViewModel => {
  const sessionDate = getSessionDate(session);
  const diffInMinutes = Math.floor((currentTime.getTime() - sessionDate.getTime()) / (1000 * 60));

  return {
    isActive: diffInMinutes < 10,
    sessionName: getSessionName(session, t),
    sessionTime: getSessionTime(session),
    messageCount: Number(session.messageCount || 0),
  };
};

/**
 * Cached against the project object, not its id.
 *
 * Every sidebar render asks for each project's sessions, and this builds a new
 * array of new session objects. Without the cache the array is a different
 * reference each time, which is enough on its own to defeat the memo boundary
 * on every project and session row. `useProjectsState` always replaces a
 * project rather than mutating it, so a stale entry is unreachable: a changed
 * project is a different key.
 */
const sortedSessionsByProject = new WeakMap<Project, SessionWithProvider[]>();

export const getAllSessions = (project: Project): SessionWithProvider[] => {
  const cached = sortedSessionsByProject.get(project);
  if (cached) {
    return cached;
  }

  const sessions = (project.sessions || []).map((session) => ({
    ...session,
    __provider: getSessionProvider(session),
  })).sort(
    (a, b) => getSessionDate(b).getTime() - getSessionDate(a).getTime(),
  );

  sortedSessionsByProject.set(project, sessions);
  return sessions;
};

// One top-level row of a session list and the threads folded under it.
type SessionThreadGroup = {
  session: SessionWithProvider;
  /** Newest activity first; empty for a session without loaded threads. */
  threads: SessionWithProvider[];
};

/**
 * Folds each thread under its parent, for the per-project list and the
 * Running tab. Only the sessions passed in count: a thread whose parent is not
 * among them (not loaded yet, deleted, archived, in another project, or not
 * running on the Running tab) stays a top-level row, so no session ever drops
 * out of the list. Threads are one level deep, so a session is only a parent
 * when it is itself top-level. Pinned groups come first, a group counting as
 * pinned when its chat or one of its threads is; within that, groups are
 * ordered newest first by their own or their threads' activity, whichever is
 * later. Where a pin sits in the pin list plays no part.
 */
export const groupSessionThreads = (sessions: SessionWithProvider[], pinnedIds: ReadonlySet<string> = new Set()): SessionThreadGroup[] => {
  const loadedIds = new Set(sessions.map((session) => session.id));
  const getLoadedParentId = (session: SessionWithProvider): string | null => {
    const parentId = session.parentSessionId;
    return parentId && parentId !== session.id && loadedIds.has(parentId) ? parentId : null;
  };
  // A parent that is itself a thread of a loaded session cannot hold threads.
  const topLevelIds = new Set(
    sessions.filter((session) => getLoadedParentId(session) === null).map((session) => session.id),
  );

  const threadsByParentId = new Map<string, SessionWithProvider[]>();
  const topLevel: SessionWithProvider[] = [];
  for (const session of sessions) {
    const parentId = getLoadedParentId(session);
    if (parentId && topLevelIds.has(parentId)) {
      const threads = threadsByParentId.get(parentId) ?? [];
      threads.push(session);
      threadsByParentId.set(parentId, threads);
    } else {
      topLevel.push(session);
    }
  }

  const groups = topLevel.map((session) => ({
    session,
    threads: (threadsByParentId.get(session.id) ?? []).sort(
      (a, b) => getSessionDate(b).getTime() - getSessionDate(a).getTime(),
    ),
  }));
  // A parent sits where its most recent thread's activity puts it, as the server pages it.
  const getGroupActivity = (group: SessionThreadGroup): number =>
    Math.max(getSessionDate(group.session).getTime(), ...group.threads.map((thread) => getSessionDate(thread).getTime()));
  const isGroupPinned = (group: SessionThreadGroup): boolean =>
    pinnedIds.has(group.session.id) || group.threads.some((thread) => pinnedIds.has(thread.id));
  return groups.sort((a, b) => Number(isGroupPinned(b)) - Number(isGroupPinned(a)) || getGroupActivity(b) - getGroupActivity(a));
};

const getProjectLastActivity = (project: Project): Date => {
  const sessions = getAllSessions(project);
  if (sessions.length === 0) {
    return new Date(0);
  }

  return sessions.reduce((latest, session) => {
    const sessionDate = getSessionDate(session);
    return sessionDate > latest ? sessionDate : latest;
  }, new Date(0));
};

export const sortProjects = (
  projects: Project[],
  projectSortOrder: ProjectSortOrder,
): Project[] => {
  const byName = [...projects];

  byName.sort((projectA, projectB) => {
    // Star order now comes from backend `projects.isStarred`.
    const aStarred = Boolean(projectA.isStarred);
    const bStarred = Boolean(projectB.isStarred);

    if (aStarred && !bStarred) {
      return -1;
    }

    if (!aStarred && bStarred) {
      return 1;
    }

    if (projectSortOrder === 'date') {
      return getProjectLastActivity(projectB).getTime() - getProjectLastActivity(projectA).getTime();
    }

    return (projectA.displayName || projectA.projectId).localeCompare(projectB.displayName || projectB.projectId);
  });

  return byName;
};

export type FilteredProjects = {
  projects: Project[];
  /** Projects kept only because some of their chats matched; they list just those chats and open by themselves. */
  chatMatchedProjectIds: Set<string>;
};

const sessionMatchesSearch = (session: ProjectSession, normalizedSearch: string): boolean =>
  [session.summary, session.name].some(
    (value) => typeof value === 'string' && value.toLowerCase().includes(normalizedSearch),
  );

/** A row for a chat the server found but the sidebar has not loaded yet (older than the loaded page). */
const sessionFromHit = (hit: ChatSearchHit): ProjectSession => ({
  id: hit.sessionId,
  summary: hit.sessionTitle,
  lastActivity: hit.lastActivity ?? undefined,
  updated_at: hit.lastActivity ?? undefined,
  created_at: hit.createdAt ?? undefined,
  provider: hit.provider,
  __provider: hit.provider,
  parentSessionId: hit.parentSessionId,
  __projectId: hit.projectId ?? undefined,
});

/**
 * Keeps the projects whose name or path matches, with all their chats, and the projects with matching chats, with
 * only those. A chat matches by its loaded title, or through `chatHits`: the server's title and typed-prompt search
 * over every chat, loaded or not.
 */
export const filterProjects = (projects: Project[], searchFilter: string, chatHits: ChatSearchHit[] = []): FilteredProjects => {
  const chatMatchedProjectIds = new Set<string>();
  const normalizedSearch = searchFilter.trim().toLowerCase();
  if (!normalizedSearch) {
    return { projects, chatMatchedProjectIds };
  }

  const hitsByProjectId = new Map<string, ChatSearchHit[]>();
  for (const hit of chatHits) {
    if (hit.projectId) {
      hitsByProjectId.set(hit.projectId, [...(hitsByProjectId.get(hit.projectId) ?? []), hit]);
    }
  }

  const matchedProjects = projects.reduce<Project[]>((acc, project) => {
    const displayName = (project.displayName || project.projectId).toLowerCase();
    // `project.path`/`fullPath` is the most useful search target now that the
    // folder-derived name is gone; fall back to displayName above.
    const searchPath = (project.path || project.fullPath || '').toLowerCase();
    if (displayName.includes(normalizedSearch) || searchPath.includes(normalizedSearch)) {
      acc.push(project);
      return acc;
    }

    const projectHits = hitsByProjectId.get(project.projectId) ?? [];
    const hitIds = new Set(projectHits.map((hit) => hit.sessionId));
    const loadedSessions = project.sessions ?? [];
    const loadedIds = new Set(loadedSessions.map((session) => String(session.id)));
    const matchingSessions = [
      ...loadedSessions.filter((session) => hitIds.has(String(session.id)) || sessionMatchesSearch(session, normalizedSearch)),
      ...projectHits.filter((hit) => !loadedIds.has(hit.sessionId)).map(sessionFromHit),
    ];
    if (matchingSessions.length === 0) {
      return acc;
    }

    chatMatchedProjectIds.add(project.projectId);
    acc.push({
      ...project,
      sessions: matchingSessions,
      sessionMeta: { ...project.sessionMeta, total: matchingSessions.length, hasMore: false },
    });
    return acc;
  }, []);

  return { projects: matchedProjects, chatMatchedProjectIds };
};

export const getTaskIndicatorStatus = (
  project: Project,
  mcpServerStatus: { hasMCPServer?: boolean; isConfigured?: boolean } | null,
) => {
  const projectConfigured = Boolean(project.taskmaster?.hasTaskmaster);
  const mcpConfigured = Boolean(mcpServerStatus?.hasMCPServer && mcpServerStatus?.isConfigured);

  if (projectConfigured && mcpConfigured) {
    return 'fully-configured';
  }

  if (projectConfigured) {
    return 'taskmaster-only';
  }

  if (mcpConfigured) {
    return 'mcp-only';
  }

  return 'not-configured';
};

export const normalizeProjectForSettings = (project: Project): SettingsProject => {
  const fallbackPath =
    typeof project.fullPath === 'string' && project.fullPath.length > 0
      ? project.fullPath
      : typeof project.path === 'string'
        ? project.path
        : '';

  // Legacy SettingsProject still expects a `name` field; use the projectId so
  // downstream consumers that rely on a stable identifier continue to work.
  return {
    name: project.projectId,
    displayName:
      typeof project.displayName === 'string' && project.displayName.trim().length > 0
        ? project.displayName
        : project.projectId,
    fullPath: fallbackPath,
    path:
      typeof project.path === 'string' && project.path.length > 0
        ? project.path
        : fallbackPath,
  };
};

/** Display names for the providers a session row can belong to. */
export const PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

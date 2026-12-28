export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
// claudeApiSpendDb: used by Usage to record and total what turns billed to the fallback API key cost.
export { claudeApiSpendDb } from '@/modules/database/repositories/claude-api-spend.db.js';
// claudeApiUsageDb: used by Usage to record each API-key response's tokens and price the minutes the organization's report lags behind.
export { claudeApiUsageDb } from '@/modules/database/repositories/claude-api-usage.db.js';
export type { ClaudeApiUsageRow } from '@/modules/database/repositories/claude-api-usage.db.js';
// commentsDb: used by Comments to keep review threads on plans and files.
export { commentsDb } from '@/modules/database/repositories/comments.db.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, File Tree, Agent, WebSocket, and notification modules to persist and resolve project records and their extra folders.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
// sessionBranchesDb: used by Session Branches to record and list the branch each chat last changed per repository.
export { sessionBranchesDb } from '@/modules/database/repositories/session-branches.db.js';
// sessionWorktreesDb: used by Worktree Claims to remember the worktree each chat works in.
export { sessionWorktreesDb } from '@/modules/database/repositories/session-worktrees.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus, ScheduledMessageTrigger } from './repositories/scheduled-messages.db.js';
